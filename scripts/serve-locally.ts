// Runs the service on this computer with nobody in it, a Postgres of its
// own and a stand-in for the sign-in, and prints how to call it.
// Everything it makes is gone once it stops.
import { once } from 'node:events';
import { startMembership } from '../test/support/membership.ts';
import { startPostgres } from '../test/support/postgres-server.ts';

const port = Number(process.env['PORT'] ?? 8080);
const postgres = await startPostgres();
const membership = await startMembership(postgres.owner, { mode: 'development', http1Port: port });
const aDay = 24 * 60 * 60;

console.log(`The membership service answers at ${membership.address}, and its admin page at ${membership.address}/admin

Tokens that work for this run only, for a day:

export OWNER_TOKEN=${await membership.token('owner', { expiresIn: aDay })}

export ACTION_TOKEN=${await membership.token('action', { expiresIn: aDay })}

Ctrl+C stops it.`);

await once(process, 'SIGINT');
await membership.close();
await postgres.stop();
process.exit();
