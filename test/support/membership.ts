import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { OPERATION_RUN_TABLE_SQL } from 'graphql-command-runner';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { startService, type RunningService, type ServiceSettings } from 'service-surfaces-host';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
// The setup's own code, so that the service meets the database a deploy gives it. These files are not its public API.
import { pendingMigrations, readMigrationFiles } from 'service-deployment-setup/dist/database/migration-files.js';
import { ServiceDatabase } from 'service-deployment-setup/dist/database/service-database.js';
import { service } from '../../src/index.ts';
import type { ServerRole } from './postgres-server.ts';

export const PACKAGE_FOLDER = path.resolve(import.meta.dirname, '../..');

export interface MembershipDatabase {
  /** For the service's own login, which the wall holds. */
  readonly url: string;
  /** As the role that owns the tables. */
  readonly owner: Sql;
}

/** A new database, set up by the deployment setup's own steps: migrations, key table, login, its settings and rights. */
export async function createDatabase(server: ServerRole): Promise<MembershipDatabase> {
  const { port, user, password } = server;
  // `prepare` as the setup has it: it clears the session after each migration, prepared statements included.
  const connect = (database: string) =>
    postgres({ host: '127.0.0.1', port, database, username: user, password, max: 1, prepare: false, onnotice: () => {} });
  const name = `membership_${randomBytes(6).toString('hex')}`;
  const maintenance = connect('postgres');
  await maintenance.unsafe(`create database ${name}`);
  await maintenance.end();

  const owner = connect(name);
  const login = `${name}_service`;
  const loginPassword = randomBytes(18).toString('hex');
  const setup = new ServiceDatabase(owner, { login, schemas: ['public'] });
  await setup.prepareRecord();
  await setup.migrate(pendingMigrations(await readMigrationFiles(PACKAGE_FOLDER), await setup.appliedMigrations()));
  await setup.requireSchemas();
  await setup.makeKeyTable();
  await setup.setLoginPassword(loginPassword);
  await setup.setLoginSettings();
  await setup.setRights();
  await setup.checkRights();
  // The setup doesn't make the runner's record of who ran what yet, so this does.
  await owner.unsafe(`${OPERATION_RUN_TABLE_SQL}; grant insert on operation_run to ${login}`);
  return { url: `postgresql://${login}:${loginPassword}@127.0.0.1:${port}/${name}?sslmode=disable`, owner };
}

/** The one tenant this service's own callers have. */
export const DIRECTORY = '01jdq8m2k4t9v6x3c5b7n0p2r5';
const DIRECTORY_UUID = uuid(DIRECTORY);

/** An ID as the database has it: from its form on the wire, which is Crockford's base32 of the same 128 bits. */
export function uuid(id: string): string {
  return [...id]
    .reduce((bits, digit) => bits * 32n + BigInt('0123456789abcdefghjkmnpqrstvwxyz'.indexOf(digit)), 0n)
    .toString(16).padStart(32, '0').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

/** The form on the wire of an ID as the database has it. */
export function wire(id: string): string {
  let bits = BigInt(`0x${id.replaceAll('-', '')}`);
  return Array.from({ length: 26 }, () => {
    const digit = '0123456789abcdefghjkmnpqrstvwxyz'[Number(bits & 31n)]!;
    bits >>= 5n;
    return digit;
  }).reverse().join('');
}

const SCOPES = ['membership:read', 'membership:write', 'membership:admin'];
/** The owner signed in on the admin page, the Action's credential, and somebody else. */
export const CALLERS = {
  owner: { userId: '01jdq8m2k4t9v6x3c5b7n0p2r4', roles: ['CHAT', 'OWNER'] },
  action: { userId: '01jdq8m2k4t9v6x3c5b7n0p2r6', roles: ['SCRIPT'] },
  other: { userId: '01jdq8m2k4t9v6x3c5b7n0p2r7', roles: ['CHAT'] },
} as const;
export type CallerName = keyof typeof CALLERS;

/** How a call ended: `result`, or the `type` of the declared error, or the framework's code for any other refusal. */
export interface Answer {
  result?: any;
  code?: number;
  message?: string;
  error?: any;
}

export interface RunningMembership {
  readonly running: RunningService;
  readonly issuer: LocalIssuer;
  readonly database: MembershipDatabase;
  readonly address: string;
  token(caller: CallerName, options?: { expiresIn?: number; scopes?: string[] }): Promise<string>;
  /** Calls an operation over JSON-RPC, as the membership Action does. */
  call(caller: CallerName, operation: string, args?: object): Promise<Answer>;
  /**
   * The owner's edit over GraphQL, as the admin page sends it: how it was refused, by code or by the declared error's name, or
   * undefined when it worked. JSON-RPC can't be asked this: jsonrpc-surface still answers an outdated edit as an unexpected error.
   */
  editRefusal(operation: string, args: object): Promise<string | undefined>;
  /** Runs SQL in the directory tenant as the service's own login. */
  asLogin<T>(work: (tx: TransactionSql) => Promise<T>): Promise<T>;
  /** Moves the end of an invite or an account code to now, which only the tables' owner can. */
  lapse(table: 'invite' | 'account_code', id: string): Promise<void>;
  close(): Promise<void>;
}

/** The whole service on a port of this computer, taking tokens from an issuer of its own. */
export async function startMembership(
  server: ServerRole,
  settings: Pick<ServiceSettings, 'http1Port' | 'logger'> & { mode?: 'test' | 'development' } = {},
): Promise<RunningMembership> {
  const mode = settings.mode ?? 'test';
  const database = await createDatabase(server);
  const issuer = await startLocalIssuer({ mode });
  const publicAddress = `http://127.0.0.1:${settings.http1Port ?? 8080}`;
  // As a deploy sets it, for what the service itself reads.
  process.env['PUBLIC_ADDRESS'] = publicAddress;
  const running = await startService(service, {
    databaseUrl: database.url,
    directDatabaseUrl: database.url,
    publicAddress,
    trustedIssuers: [issuer.trustedIssuer],
    http1Port: 0,
    ...settings,
    mode,
  });
  const address = `http://127.0.0.1:${running.http1Port}`;
  const loginSql = postgres(database.url, { max: 2, onnotice: () => {} });
  const token = (caller: CallerName, { expiresIn = 300, scopes = SCOPES }: { expiresIn?: number; scopes?: string[] } = {}) =>
    issuer.issueToken({
      audience: `${publicAddress}/mcp`,
      userId: CALLERS[caller].userId,
      tenants: { [DIRECTORY]: CALLERS[caller].roles },
      defaultTenant: DIRECTORY,
      scopes,
      expiresIn,
    });
  return {
    running,
    issuer,
    database,
    address,
    token,
    async editRefusal(operation, args) {
      const answer = await fetch(`${address}/graphql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await token('owner')}` },
        body: JSON.stringify({ variables: args, extensions: { persistedQuery: { version: 1, sha256Hash: `admin-ui:${operation}` } } }),
      });
      const { data, errors } = (await answer.json()) as any;
      return errors?.[0].extensions.code ?? data[operation].errors[0]?.__typename;
    },
    async call(caller, operation, args = {}) {
      const response = await fetch(`${address}/jsonrpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await token(caller)}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: operation, params: args }),
      });
      const { result, error } = (await response.json()) as { result?: any; error?: { code: number; message: string; data?: any } };
      return error === undefined ? { result } : { code: error.code, message: error.message, error: error.data?.errors?.[0] };
    },
    asLogin: (work) =>
      loginSql.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', ${DIRECTORY_UUID}, true)`;
        return work(tx);
      }) as Promise<any>,
    async lapse(table, id) {
      await database.owner.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', ${DIRECTORY_UUID}, true)`;
        await tx.unsafe(`alter table ${table} disable trigger kept_columns`);
        await tx`update ${tx(table)} set lapses_at = now() where id = ${uuid(id)}`;
        await tx.unsafe(`alter table ${table} enable trigger kept_columns`);
      });
    },
    async close() {
      await running.close();
      await issuer.close();
      await loginSql.end();
      await database.owner.end();
    },
  };
}
