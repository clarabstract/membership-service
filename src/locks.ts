// The locks that make calls at the same moment take turns, each held until its
// transaction ends.
//
// Every operation takes the ones it needs in this order, so that no two can wait
// for each other:
//
//   1. the sign-in       lockSignIn
//   2. its address       lockAddress, one at most
//   3. the person        lockPerson, one at most: their status, ways in, addresses and which services they may use
//   4. their access      lockAccess, one at most, or all of theirs as removePerson deletes them:
//                        what they are in one service, and which groups they are in there
//   5. services          lockServices: the roles they declare
//   6. a code's label and services, for whoever makes one   lockCodesLike
//   7. rows of invites by address, then of invite codes, then of account codes,
//      which the statements that change them lock
//   8. chosen IDs        lockChosenIds
//
// The command runner locks the record that an edit is of before the edit's
// handler runs. That is lock 3 for a person and lock 4 for an access, so such
// an edit takes none that comes earlier. Nobody waits for another lock while
// holding a tenancy group, but for lock 8.
//
// Locks 1, 2, 6 and 8 are advisory: what they hold may have no row yet. Statements
// after a lock see what was committed before it was given, because Postgres's
// READ COMMITTED takes a new snapshot for each statement.
import type { Role, Tx } from './records.ts';

/** The same sign-in arriving twice at once takes turns, so it can't become two people. */
export async function lockSignIn(tx: Tx, issuer: string, subject: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([issuer, subject])}, 0))`;
}

/**
 * Whoever brings, invites, verifies or lets go of an address takes turns.
 * So an address is never both somebody's and waited for by an invite.
 */
export async function lockAddress(tx: Tx, address: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${address}, 2))`;
}

/** Keeps a person as they are, and which services they may use. Says whether there is such a person. */
export async function lockPerson(tx: Tx, id: string): Promise<boolean> {
  return (await tx`select id from person where id = ${id} for update`).length > 0;
}

/** Keeps a person's access to a service, their other roles and their tenancy groups there. Gives its ID and role, if there is one. */
export async function lockAccess(tx: Tx, personId: string, serviceId: string): Promise<{ id: string; role: Role } | undefined> {
  const [access] = await tx<{ id: string; role: Role }[]>`
    select id, role from service_access where person_id = ${personId} and service_id = ${serviceId} for update`;
  return access;
}

/** Keeps which roles services declare. Says whether all of them are known. */
export async function lockServices(tx: Tx, ids: string[]): Promise<boolean> {
  return (await tx`select id from service where id = any (${ids}::uuid[]) order by id for share`).length === ids.length;
}

/** Whoever chooses a tenant ID or a user ID takes turns, so that who has one already can be said. */
export async function lockChosenIds(tx: Tx): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended('chosen IDs', 3))`;
}

/** The same code asked for twice at once takes turns, so that one of them is left. */
export async function lockCodesLike(tx: Tx, intendedFor: string, servicesHash: Buffer): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([intendedFor, servicesHash.toString('hex')])}, 1))`;
}
