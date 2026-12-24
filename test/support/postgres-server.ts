import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';

const DATA = path.resolve(import.meta.dirname, '../../.data');

/** Reaches the server's own superuser, or a role that may make databases and logins but isn't one. */
export interface ServerRole {
  readonly port: number;
  readonly user: string;
  readonly password: string;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Starts or stops a server with Postgres's own tool. `embedded-postgres`
 * kills the server on Windows, which can leave one of its processes behind.
 */
async function pgCtl(...args: string[]): Promise<void> {
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const { pg_ctl } = (await import(`@embedded-postgres/${platform}-${process.arch}`)) as { pg_ctl: string };
  const child = spawn(pg_ctl, [...args, '--wait', '--silent'], { stdio: 'ignore', windowsHide: true });
  const [code] = (await once(child, 'exit')) as [number | null];
  if (code !== 0) throw new Error(`pg_ctl ${args[0]} ended with code ${code}.`);
}

/**
 * Starts a real Postgres of its own in a new folder. `owner` owns the
 * databases made with it and is no superuser, like the role a hosted
 * Postgres gives.
 */
export async function startPostgres(): Promise<{ owner: ServerRole; stop(): Promise<void> }> {
  mkdirSync(DATA, { recursive: true });
  const [admin, owner] = ['postgres', 'membership_owner'].map((user) => ({
    user,
    password: randomBytes(18).toString('hex'),
  })) as [Omit<ServerRole, 'port'>, Omit<ServerRole, 'port'>];
  const port = await freePort();
  const databaseDir = mkdtempSync(path.join(DATA, 'postgres-'));
  await new EmbeddedPostgres({
    databaseDir,
    ...admin,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
  }).initialise();
  await pgCtl('start', '-D', databaseDir, '-l', path.join(databaseDir, 'server.log'), '-o', `-p ${port} -c listen_addresses=127.0.0.1`);
  const sql = postgres({ host: '127.0.0.1', port, username: admin.user, password: admin.password, max: 1 });
  await sql.unsafe(`create role ${owner.user} login createdb createrole password '${owner.password}'`);
  await sql.end();
  const stop = async () => {
    await pgCtl('stop', '-D', databaseDir, '-m', 'fast');
    rmSync(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  return { owner: { port, ...owner }, stop };
}

const SERVER_VARIABLE = 'MEMBERSHIP_TEST_POSTGRES';

/** The server the test run started. */
export function testServer(): ServerRole {
  const server = process.env[SERVER_VARIABLE];
  if (server === undefined) throw new Error('Run the tests with `npm test`, which starts their Postgres.');
  return JSON.parse(server) as ServerRole;
}

let running: Awaited<ReturnType<typeof startPostgres>> | undefined;

/** Run by `node --test --test-global-setup`, before and after all the test files. */
export async function globalSetup(): Promise<void> {
  running = await startPostgres();
  process.env[SERVER_VARIABLE] = JSON.stringify(running.owner);
}

export async function globalTeardown(): Promise<void> {
  await running?.stop();
}
