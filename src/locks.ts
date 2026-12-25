// The locks that make calls at the same moment take turns, each held until its
// transaction ends.
//
// Every operation takes the ones it needs in this order, so that no two can wait
// for each other:
//
//   1. the sign-in       lockSignIn
//   2. its address       lockAddress, one at most
//   3. the person        lockPerson, one at most
//   4. the tenancy group lockGroup
//   5. a code's label and services, for whoever makes one   lockCodesLike
//   6. rows of invites by address, then of invite codes, then of account codes,
//      which the statements that change them lock
//
// Locks 1, 2 and 5 are advisory: what they hold may have no row yet. Statements
// after a lock see what was committed before it was given, because Postgres's
// READ COMMITTED takes a new snapshot for each statement.
import type { Tx } from './records.ts';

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

/** Keeps a person's ways in, group and services as they are. Says whether there is such a person. */
export async function lockPerson(tx: Tx, id: string): Promise<boolean> {
  return (await tx`select id from person where id = ${id} for update`).length > 0;
}

/** Keeps the tenancy group from being removed, and gives its ID, or undefined when there is none. */
export async function lockGroup(tx: Tx): Promise<string | undefined> {
  const [group] = await tx<{ id: string }[]>`select id from tenancy_group for key share`;
  return group?.id;
}

/** The same code asked for twice at once takes turns, so that one of them is left. */
export async function lockCodesLike(tx: Tx, intendedFor: string, servicesHash: Buffer): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([intendedFor, servicesHash.toString('hex')])}, 1))`;
}
