import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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
 * Postgres's own tool, which starts and stops the server here.
 * `embedded-postgres` kills the server on Windows, which can leave one of
 * its processes behind.
 */
async function pgCtlPath(): Promise<string> {
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const { pg_ctl } = (await import(`@embedded-postgres/${platform}-${process.arch}`)) as { pg_ctl: string };
  return pg_ctl;
}

/** Whether a process is running. One that this account may not ask about is. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0); // Sends nothing.
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Stops the server in a folder, if one runs there, and deletes the folder.
 * Nothing here is awaited: with `--test-force-exit` Node doesn't wait for a
 * teardown, and whatever is still to come after an `await` never happens.
 */
function remove(pgCtl: string, databaseDir: string, mode: 'fast' | 'immediate'): void {
  const pidFile = path.join(databaseDir, 'postmaster.pid');
  if (existsSync(pidFile)) {
    const pid = parseInt(readFileSync(pidFile, 'utf8'), 10);
    const { status, error } = spawnSync(pgCtl, ['stop', '-D', databaseDir, '-m', mode, '--wait', '--silent'], { stdio: 'ignore', windowsHide: true });
    // Of a server that was killed, only the file is left, and there is nothing to stop.
    if (status !== 0 && isRunning(pid)) throw new Error(`pg_ctl stop ended with code ${status}.`, { cause: error });
  }
  rmSync(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** Clears up after runs that were killed. A run's process ID is in its folder's name, and one that still goes is left alone. */
function removeEarlierRuns(pgCtl: string): void {
  for (const name of readdirSync(DATA)) {
    const pid = Number(/^postgres-(\d+)-/.exec(name)?.[1]);
    if (!pid || isRunning(pid)) continue;
    try {
      remove(pgCtl, path.join(DATA, name), 'immediate');
    } catch (error) {
      console.error(`An earlier test run's Postgres is still in ${name}:`, error); // No reason to fail this run.
    }
  }
}

/**
 * Starts a real Postgres of its own in a new folder. `owner` owns the
 * databases made with it and is no superuser, like the role a hosted
 * Postgres gives.
 */
export async function startPostgres(): Promise<{ owner: ServerRole; stop(): void }> {
  mkdirSync(DATA, { recursive: true });
  const pgCtl = await pgCtlPath();
  removeEarlierRuns(pgCtl);
  const [admin, owner] = ['postgres', 'membership_owner'].map((user) => ({
    user,
    password: randomBytes(18).toString('hex'),
  })) as [Omit<ServerRole, 'port'>, Omit<ServerRole, 'port'>];
  const port = await freePort();
  const databaseDir = mkdtempSync(path.join(DATA, `postgres-${process.pid}-`));
  await new EmbeddedPostgres({
    databaseDir,
    ...admin,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
  }).initialise();
  const options = `-p ${port} -c listen_addresses=127.0.0.1`;
  const start = ['start', '-D', databaseDir, '-l', path.join(databaseDir, 'server.log'), '-o', options, '--wait', '--silent'];
  const [code] = (await once(spawn(pgCtl, start, { stdio: 'ignore', windowsHide: true }), 'exit')) as [number | null];
  if (code !== 0) throw new Error(`pg_ctl start ended with code ${code}.`);
  const sql = postgres({ host: '127.0.0.1', port, username: admin.user, password: admin.password, max: 1 });
  await sql.unsafe(`create role ${owner.user} login createdb createrole password '${owner.password}'`);
  await sql.end();
  return { owner: { port, ...owner }, stop: () => remove(pgCtl, databaseDir, 'fast') };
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

export function globalTeardown(): void {
  running?.stop();
}
