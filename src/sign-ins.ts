// What the membership Action calls: who a sign-in to a service is, and the ways one gets in.
import { newId, type Handler, type HandlerContext } from 'service-surfaces-host';
import { codeHash } from './codes.ts';
import { providerOf, type Role, type Tx } from './records.ts';
import { checkedId, comparedAddress } from './text-formats.ts';

export interface SignInArgs {
  audience: string;
  issuer: string;
  subject: string;
  email?: string | null;
  verifiedEmail?: string | null;
}

/** A sign-in to one service, locked so that nothing else changes who it is until the transaction ends. */
interface Attempt {
  readonly tx: Tx;
  readonly tenantId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly email: string | undefined;
  readonly verifiedEmail: string | undefined;
  /** Undefined when no service has the audience. */
  readonly serviceId: string | undefined;
  /** What the sign-in is a way in to, or undefined when it belongs to nobody. */
  method: { id: string; personId: string; status: 'ACTIVE' | 'ENDED' } | undefined;
}

interface TakenInvite {
  id: string;
  intendedFor: string;
  tenancyGroupId: string;
  /** Whom it lets in: the sign-in's person, or the one to make. */
  personId: string;
}

/** A payload with one declared error. The runner then undoes everything the handler wrote. */
export const refused = (__typename: string, message: string, fields: object = {}) => ({
  errors: [{ __typename, message, ...fields }],
});
const codeRefused = () => refused('CodeRefused', "This code can't be used.");

/** @spec(entities.person.rules.invited-only) */
async function inviteNeeded({ tx, method, verifiedEmail }: Attempt) {
  const existing = method === undefined ? await accountInUseWith(tx, verifiedEmail) : undefined;
  return refused('InviteNeeded', 'This sign-in needs an invite to use this service.', {
    existingAccountProvider: existing === undefined ? null : providerOf(existing.subject),
  });
}

/** @spec(entities.person.rules.vouched-address) */
const verifiedAddressNeeded = () =>
  refused('VerifiedAddressNeeded', 'Verify the email address of this sign-in, then sign in again.');
const isUnvouched = ({ method, verifiedEmail }: Attempt) => method === undefined && verifiedEmail === undefined;

/** Locks a person, so that their ways in, groups and services stay as they are until the transaction ends. */
export async function lockPerson(tx: Tx, id: string): Promise<boolean> {
  return (await tx`select id from person where id = ${id} for update`).length > 0;
}

/** Makes whoever claims or invites the same address take turns, until the transaction ends. */
export async function lockAddress(tx: Tx, address: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${address}, 2))`;
}

async function findMethod(tx: Tx, issuer: string, subject: string) {
  const find = async () => tx<NonNullable<Attempt['method']>[]>`
    select id, person_id as "personId", status from sign_in_method
    where issuer = ${issuer} and subject = ${subject} and status <> 'RELEASED'`;
  const [method] = await find();
  if (method === undefined) return undefined;
  await lockPerson(tx, method.personId);
  // Again, because it may have been ended while this waited for the lock.
  return (await find())[0];
}

async function begin({ args, tx, caller }: HandlerContext<SignInArgs>): Promise<Attempt> {
  const audience = checkedId(args.audience, 'audience');
  const issuer = checkedId(args.issuer, 'issuer');
  const subject = checkedId(args.subject, 'subject');
  // The same sign-in arriving twice at once takes turns, so it can't become two people.
  await tx`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([issuer, subject])}, 0))`;
  const email = comparedAddress(args.email);
  const verifiedEmail = comparedAddress(args.verifiedEmail);
  // Before any person or invite is locked, and in one order, so that two sign-ins can't wait for each other.
  for (const address of [...new Set([email, verifiedEmail])].sort()) if (address !== undefined) await lockAddress(tx, address);
  const [service] = await tx<{ id: string }[]>`select id from service where audience = ${audience}`;
  return {
    tx,
    tenantId: caller.tenantId,
    issuer,
    subject,
    email,
    verifiedEmail,
    serviceId: service?.id,
    method: await findMethod(tx, issuer, subject),
  };
}

/** Whose an address is, removed people included. */
async function ownerOf(tx: Tx, address: string | undefined): Promise<string | undefined> {
  if (address === undefined) return undefined;
  const [owner] = await tx<{ personId: string }[]>`select person_id as "personId" from person_address where address = ${address}`;
  return owner?.personId;
}

/** Whose an address is when they are in a tenancy group and an active way to sign in brought it, with that one's subject. */
async function accountInUseWith(tx: Tx, address: string | undefined) {
  if (address === undefined) return undefined;
  const [found] = await tx<{ personId: string; subject: string }[]>`
    select m.person_id as "personId", m.subject
    from person_address a
    join sign_in_method m on m.person_id = a.person_id and (m.id = a.sign_in_method_id or m.verified_address = a.address)
    where a.address = ${address} and m.status = 'ACTIVE'
      and exists (select from membership g where g.person_id = a.person_id)
    order by (m.id = a.sign_in_method_id) desc, m.position limit 1`;
  return found;
}

/**
 * Notes the address a sign-in brought, and makes it the person's unless it
 * is another's. Gives whether it is theirs. An invite that waits for it
 * could make nobody a person any more, so it ends.
 *
 * @spec(entities.person.rules.own-addresses)
 * @spec(entities.invite.rules.address-ends-waiting)
 */
async function claimAddress({ tx, tenantId, verifiedEmail, method }: Attempt): Promise<boolean> {
  if (verifiedEmail === undefined || method === undefined) return true;
  await tx`
    update sign_in_method set verified_address = ${verifiedEmail}
    where id = ${method.id} and verified_address is distinct from ${verifiedEmail}`;
  // The database keeps an address to one person.
  const [claimed] = await tx`
    insert into person_address (tenant_id, id, address, person_id, sign_in_method_id)
    values (${tenantId}, ${newId()}, ${verifiedEmail}, ${method.personId}, ${method.id})
    on conflict (tenant_id, address) do nothing returning id`;
  if (claimed !== undefined) {
    await tx`
      update invite set status = 'WITHDRAWN'
      where way_in = 'ADDRESS' and intended_for = ${verifiedEmail} and status = 'WAITING' and lapses_at > now()`;
  }
  return (await ownerOf(tx, verifiedEmail)) === method.personId;
}

/**
 * The tenancy groups a person works in through one service, and the default
 * among them. This is the one place that decides it. Today it is every group
 * the person is in, whichever service is asked about.
 */
async function groupsFor(tx: Tx, personId: string, _serviceId: string) {
  const groups = await tx<{ tenancyGroupId: string; name: string; isDefault: boolean }[]>`
    select g.id as "tenancyGroupId", g.name, g.id = p.default_tenancy_group_id as "isDefault"
    from membership m
    join tenancy_group g on g.id = m.tenancy_group_id
    join person p on p.id = m.person_id
    where m.person_id = ${personId} order by m.position`;
  return { groups, defaultId: groups.find((group) => group.isDefault)?.tenancyGroupId };
}

/** Who the sign-in is, or undefined when it may not use the service. */
async function answer(attempt: Attempt) {
  const { tx, serviceId, method } = attempt;
  if (serviceId === undefined || method?.status !== 'ACTIVE') return undefined;
  const { personId } = method;
  const [access] = await tx<{ role: Role }[]>`
    select role from service_access where person_id = ${personId} and service_id = ${serviceId}`;
  if (access === undefined) return undefined;
  const { groups, defaultId } = await groupsFor(tx, personId, serviceId);
  if (defaultId === undefined) return undefined;
  await claimAddress(attempt);
  return { signIn: { userId: personId, role: access.role, defaultTenancyGroupId: defaultId, tenancyGroups: groups } };
}

/** Only for a sign-in that some provider vouches for an address of. */
async function addMethod(attempt: Attempt, personId: string): Promise<void> {
  const id = newId();
  await attempt.tx`
    insert into sign_in_method (tenant_id, id, person_id, issuer, subject, verified_address)
    values (${attempt.tenantId}, ${id}, ${personId}, ${attempt.issuer}, ${attempt.subject}, ${attempt.verifiedEmail!})`;
  attempt.method = { id, personId, status: 'ACTIVE' };
}

/** Lets a person use a service. One they may use already is left as it is, with its role. */
export async function openService(tx: Tx, tenantId: string, personId: string, serviceId: string, role: Role): Promise<void> {
  await tx`
    insert into service_access (tenant_id, id, person_id, service_id, role)
    values (${tenantId}, ${newId()}, ${personId}, ${serviceId}, ${role})
    on conflict (tenant_id, person_id, service_id) do nothing`;
}

/**
 * Puts a person in a tenancy group, which is their default when it is their only one.
 *
 * @spec(entities.person.rules.default-is-own)
 */
export async function joinGroup(tx: Tx, tenantId: string, personId: string, tenancyGroupId: string): Promise<void> {
  await tx`
    insert into membership (tenant_id, id, person_id, tenancy_group_id)
    values (${tenantId}, ${newId()}, ${personId}, ${tenancyGroupId})
    on conflict (tenant_id, person_id, tenancy_group_id) do nothing`;
  await tx`
    update person set default_tenancy_group_id = ${tenancyGroupId}
    where id = ${personId} and default_tenancy_group_id is null`;
}

/**
 * Gives the sign-in what an invite just taken for it opens, and answers. It
 * becomes a person first when it belongs to nobody. If the address it brings
 * turns out to be somebody's, it is refused, which undoes everything.
 *
 * @spec(entities.person.rules.invitation-kept)
 */
async function applyInvite(attempt: Attempt, invite: TakenInvite) {
  const { tx, tenantId } = attempt;
  if (attempt.method === undefined) {
    await tx`
      insert into person (tenant_id, id, name, invite_id)
      values (${tenantId}, ${invite.personId}, ${invite.intendedFor}, ${invite.id})`;
    await addMethod(attempt, invite.personId);
    if (!(await claimAddress(attempt))) return inviteNeeded({ ...attempt, method: undefined });
  }
  const { personId } = invite;
  await joinGroup(tx, tenantId, personId, invite.tenancyGroupId);
  const opened = await tx<{ serviceId: string; role: Role }[]>`
    select service_id as "serviceId", role from invite_service where invite_id = ${invite.id} order by id`;
  for (const { serviceId, role } of opened) await openService(tx, tenantId, personId, serviceId, role);
  return (await answer(attempt)) ?? inviteNeeded(attempt);
}

/**
 * Takes the invite that waits for the sign-in's address, if that lets the
 * sign-in in. Of several sign-ins taking one, the database lets one.
 *
 * @spec(entities.invite.rules.readmits-nobody)
 * @spec(entities.invite.lifecycles.status.transitions.accept-address)
 */
async function takeAddress({ tx, email, serviceId, method }: Attempt): Promise<TakenInvite | undefined> {
  if (email === undefined || serviceId === undefined) return undefined;
  if (method !== undefined) {
    const [group] = await tx`select id from membership where person_id = ${method.personId} limit 1`;
    if (group === undefined) return undefined;
  }
  const [taken] = await tx<TakenInvite[]>`
    update invite set status = 'USED', used_at = now(), used_by_person_id = coalesce(${method?.personId ?? null}::uuid, new_person_id, ${newId()})
    where way_in = 'ADDRESS' and intended_for = ${email} and status = 'WAITING' and lapses_at > now()
      and (exists (select from invite_service s where s.invite_id = invite.id and s.service_id = ${serviceId})
        or exists (select from service_access a where a.person_id = ${method?.personId ?? null}::uuid and a.service_id = ${serviceId}))
    returning id, intended_for as "intendedFor", tenancy_group_id as "tenancyGroupId", used_by_person_id as "personId"`;
  return taken;
}

/** @spec(entities.invite.lifecycles.status.transitions.use-code) */
async function takeCode({ tx, serviceId, method }: Attempt, hash: Buffer): Promise<TakenInvite | undefined> {
  if (serviceId === undefined) return undefined;
  const [taken] = await tx<TakenInvite[]>`
    update invite set status = 'USED', used_at = now(), used_by_person_id = coalesce(${method?.personId ?? null}::uuid, new_person_id, ${newId()})
    where code_hash = ${hash} and status = 'WAITING' and lapses_at > now()
      and exists (select from invite_service s where s.invite_id = invite.id and s.service_id = ${serviceId})
    returning id, intended_for as "intendedFor", tenancy_group_id as "tenancyGroupId", used_by_person_id as "personId"`;
  return taken;
}

/** Whether the sign-in belongs to nobody and brings an address that is somebody's, so that it may not become a person. */
async function hasSomeonesAddress({ tx, method, email, verifiedEmail }: Attempt): Promise<boolean> {
  if (method !== undefined) return false;
  return (await ownerOf(tx, verifiedEmail)) !== undefined || (await ownerOf(tx, email)) !== undefined;
}

/** Does all that `resolveSignIn` does, and gives undefined when that doesn't let the sign-in in. */
async function resolve(attempt: Attempt) {
  if (attempt.method?.status !== 'ENDED' && !(await hasSomeonesAddress(attempt))) {
    const invite = await takeAddress(attempt);
    if (invite !== undefined) return applyInvite(attempt, invite);
  }
  return answer(attempt);
}

/**
 * Makes the sign-in a way in to the account a code was made for. Gives
 * undefined when the code was made for no account.
 *
 * @spec(entities.account-code.lifecycles.status.transitions.use)
 * @spec(entities.account-code.rules.only-a-new-way)
 * @spec(entities.sign-in-method.rules.added-by-code)
 */
async function useAccountCode(attempt: Attempt, hash: Buffer) {
  const { tx, method, verifiedEmail } = attempt;
  const [code] = await tx<{ id: string; personId: string }[]>`
    select id, person_id as "personId" from account_code where code_hash = ${hash}`;
  if (code === undefined) return undefined;
  const { id, personId } = code;
  if (method !== undefined && (method.status === 'ACTIVE' || method.personId !== personId)) return codeRefused();
  const owner = await ownerOf(tx, verifiedEmail);
  if (owner !== undefined && owner !== personId) return codeRefused();
  await lockPerson(tx, personId);
  const [taken] = await tx`
    update account_code set status = 'USED' where id = ${id} and status = 'WAITING' and lapses_at > now() returning id`;
  if (taken === undefined) return codeRefused();
  if (method === undefined) await addMethod(attempt, personId);
  else {
    // @spec(entities.sign-in-method.lifecycles.status.transitions.put-back)
    await tx`update sign_in_method set status = 'ACTIVE' where id = ${method.id}`;
    attempt.method = { ...method, status: 'ACTIVE' };
  }
  if (!(await claimAddress(attempt))) return codeRefused();
  return (await answer(attempt)) ?? codeRefused();
}

// @spec(schema.Mutation.resolveSignIn)
export const resolveSignIn: Handler<SignInArgs> = async (context) => {
  const attempt = await begin(context);
  if (isUnvouched(attempt)) return verifiedAddressNeeded();
  return (await resolve(attempt)) ?? inviteNeeded(attempt);
};

// @spec(schema.Mutation.useSignInCode)
export const useSignInCode: Handler<SignInArgs & { code: string }> = async (context) => {
  const attempt = await begin(context);
  if (isUnvouched(attempt)) return verifiedAddressNeeded();
  const already = await resolve(attempt);
  if (already !== undefined) return already;

  const hash = codeHash(context.args.code);
  if (hash === undefined) return codeRefused();
  const byAccountCode = await useAccountCode(attempt, hash);
  if (byAccountCode !== undefined) return byAccountCode;

  if (attempt.method?.status === 'ENDED') return codeRefused();
  const wouldBeSecond = await hasSomeonesAddress(attempt);
  const invite = await takeCode(attempt, hash);
  if (invite === undefined) return codeRefused();
  // The refusal undoes the taking, so the code still waits. It tells that the code is good, which the contract accepts.
  return wouldBeSecond ? inviteNeeded(attempt) : applyInvite(attempt, invite);
};
