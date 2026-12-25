// What the membership Action calls: who a sign-in to a service is, and the ways one gets in.
import { newId, type Handler, type HandlerContext } from 'service-surfaces-host';
import { codeHash } from './codes.ts';
import { lockAddress, lockPerson, lockSignIn } from './locks.ts';
import { holderOf, inviteWaitingFor, providerOf, refused, type Role, type Tx } from './records.ts';
import { checkedAudience, checkedIssuer, checkedSubject, comparedAddress, requiredAddress } from './text-formats.ts';

/** The provider of an email address and a password, for which only a message of ours verifies the address. */
const PASSWORD = 'auth0';
const GOOGLE = 'google-oauth2';

export interface SignInArgs {
  audience: string;
  issuer: string;
  subject: string;
  address?: string | null;
  providerVouches: boolean;
}

/** A sign-in to one service, locked so that nothing else changes who it is until the transaction ends. */
interface Attempt {
  readonly tx: Tx;
  readonly tenantId: string;
  readonly issuer: string;
  readonly subject: string;
  /** Undefined when it brought none. */
  readonly address: string | undefined;
  /** Whether the address is verified for this sign-in. */
  readonly isVerified: boolean;
  /** Whether it is a Google sign-in and Google vouches for the address. */
  readonly isVouchedByGoogle: boolean;
  /** Undefined when no service has the audience. */
  readonly serviceId: string | undefined;
  /** What the sign-in is a way in to, or undefined when it belongs to nobody. */
  method: { id: string; personId: string; status: 'ACTIVE' | 'ENDED' } | undefined;
}

const codeRefused = () => refused('CodeRefused', "This code can't be used.");

/** @spec(entities.person.rules.invited-only) */
async function inviteNeeded({ tx, method, address, isVerified }: Attempt) {
  const provider = method === undefined && address !== undefined && isVerified ? await providerForAddress(tx, address) : null;
  return refused('InviteNeeded', 'This sign-in needs an invite to use this service.', { existingAccountProvider: provider });
}

/** @spec(entities.person.rules.verified-first) */
const lacksVerifiedAddress = ({ method, isVerified }: Attempt) => method === undefined && !isVerified;
const verifiedAddressNeeded = () =>
  refused('VerifiedAddressNeeded', 'Verify the email address of this sign-in, then sign in again.');

/**
 * A provider that the person whose address it is signs in with, or null when it is nobody's.
 *
 * @spec(entities.person.definitions.provider-for-address)
 */
async function providerForAddress(tx: Tx, address: string): Promise<string | null> {
  const [first] = await tx<{ subject: string }[]>`
    select m.subject
    from person_address a
    join sign_in_method m on m.person_id = a.person_id and m.status = 'ACTIVE'
    where a.address = ${address} and a.status = 'HELD'
    order by (m.verified_address = a.address) desc, m.position limit 1`;
  return first === undefined ? null : providerOf(first.subject);
}

/** @spec(entities.address-verification.definitions.verified-address) */
async function isVerifiedFor(tx: Tx, issuer: string, subject: string, address: string, providerVouches: boolean): Promise<boolean> {
  if (providerVouches && providerOf(subject) !== PASSWORD) return true;
  const [verified] = await tx`
    select id from address_verification where issuer = ${issuer} and subject = ${subject} and address = ${address}`;
  return verified !== undefined;
}

/**
 * Whose a sign-in is, with its person locked. Only the sign-in itself says so, never its address.
 *
 * @spec(entities.person.identity)
 */
async function findMethod(tx: Tx, issuer: string, subject: string) {
  const find = async () => tx<NonNullable<Attempt['method']>[]>`
    select id, person_id as "personId", status from sign_in_method where issuer = ${issuer} and subject = ${subject}`;
  const [method] = await find();
  if (method === undefined) return undefined;
  await lockPerson(tx, method.personId);
  // Again, because it may have been ended while this waited for the lock.
  return (await find())[0];
}

async function begin({ args, tx, caller }: HandlerContext<SignInArgs>): Promise<Attempt> {
  const audience = checkedAudience(args.audience);
  const issuer = checkedIssuer(args.issuer);
  const subject = checkedSubject(args.subject);
  const address = comparedAddress(args.address);
  await lockSignIn(tx, issuer, subject);
  if (address !== undefined) await lockAddress(tx, address);
  const [service] = await tx<{ id: string }[]>`select id from service where audience = ${audience}`;
  return {
    tx,
    tenantId: caller.tenantId,
    issuer,
    subject,
    address,
    isVerified: address !== undefined && (await isVerifiedFor(tx, issuer, subject, address, args.providerVouches)),
    // @spec(entities.invite.rules.google-only)
    isVouchedByGoogle: address !== undefined && args.providerVouches && providerOf(subject) === GOOGLE,
    serviceId: service?.id,
    method: await findMethod(tx, issuer, subject),
  };
}

/** Whether the owner ever let go of an address from a person, whoever has it now. */
async function wasLetGoFrom(tx: Tx, personId: string, address: string): Promise<boolean> {
  const [letGo] = await tx`
    select id from person_address where person_id = ${personId} and address = ${address} and status = 'LET_GO' limit 1`;
  return letGo !== undefined;
}

/** The person's role in the service signed in to, or undefined when they may not use it. */
async function roleAt({ tx, serviceId }: Attempt, personId: string): Promise<Role | undefined> {
  if (serviceId === undefined) return undefined;
  const [access] = await tx<{ role: Role }[]>`
    select role from service_access where person_id = ${personId} and service_id = ${serviceId}`;
  return access?.role;
}

/**
 * The tenancy groups a person works in through one service, and the default
 * among them. This is the one place that decides it. Today it is the group
 * there is, whichever service is asked about.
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

/**
 * Notes the verified address that a sign-in brought as it got a person in,
 * and makes it theirs when it is nobody's. An invite that still waits for it
 * is then withdrawn.
 *
 * @spec(entities.person-address.rules.verified-first)
 * @spec(entities.person-address.rules.stays)
 */
async function settleAddress({ tx, tenantId, address, isVerified }: Attempt, method: { id: string; personId: string }): Promise<void> {
  if (address === undefined || !isVerified) return;
  await tx`update sign_in_method set verified_address = ${address} where id = ${method.id} and verified_address <> ${address}`;
  const waiting = await inviteWaitingFor(tx, address);
  // That invite is for somebody else.
  // @spec(entities.invite.rules.not-for-last-holder)
  if (waiting !== undefined && (await wasLetGoFrom(tx, method.personId, address))) return;
  // @spec(entities.person-address.identity)
  const [claimed] = await tx`
    insert into person_address (tenant_id, id, person_id, address)
    values (${tenantId}, ${newId()}, ${method.personId}, ${address})
    on conflict (tenant_id, address) where status = 'HELD' do nothing returning id`;
  if (claimed === undefined || waiting === undefined) return;
  // @spec(entities.invite.rules.address-ends-waiting)
  // @spec(entities.invite.lifecycles.status.transitions.withdraw)
  await tx`update invite set status = 'WITHDRAWN' where id = ${waiting} and status = 'WAITING' and lapses_at > now()`;
}

/**
 * Who the sign-in is, or undefined when it may not use the service.
 *
 * @spec(entities.person.rules.invited-only)
 */
async function answer(attempt: Attempt) {
  const { tx, serviceId, method, address, isVerified } = attempt;
  if (serviceId === undefined || method?.status !== 'ACTIVE') return undefined;
  const { personId } = method;
  const role = await roleAt(attempt, personId);
  if (role === undefined) return undefined;
  const { groups, defaultId } = await groupsFor(tx, personId, serviceId);
  if (defaultId === undefined) return undefined;
  await settleAddress(attempt, method);
  return {
    signIn: { userId: personId, role, defaultTenancyGroupId: defaultId, tenancyGroups: groups },
    addressUnverified: address !== undefined && !isVerified,
  };
}

/**
 * Makes the sign-in, which belongs to nobody and has a verified address, a way in to a person's account.
 *
 * @spec(entities.sign-in-method.identity)
 */
async function addMethod(attempt: Attempt, personId: string): Promise<void> {
  const id = newId();
  await attempt.tx`
    insert into sign_in_method (tenant_id, id, person_id, issuer, subject, verified_address)
    values (${attempt.tenantId}, ${id}, ${personId}, ${attempt.issuer}, ${attempt.subject}, ${attempt.address!})`;
  attempt.method = { id, personId, status: 'ACTIVE' };
}

/** Lets a person use a service. One they may use already is left as it is, with its role. */
export async function openService(tx: Tx, tenantId: string, personId: string, serviceId: string, role: Role): Promise<void> {
  // @spec(entities.service-access.identity)
  await tx`
    insert into service_access (tenant_id, id, person_id, service_id, role)
    values (${tenantId}, ${newId()}, ${personId}, ${serviceId}, ${role})
    on conflict (tenant_id, person_id, service_id) do nothing`;
}

/**
 * Puts a person in the tenancy group, which is then their default.
 *
 * @spec(entities.person.rules.in-the-group)
 */
export async function joinGroup(tx: Tx, tenantId: string, personId: string, tenancyGroupId: string): Promise<void> {
  // @spec(entities.membership.identity)
  await tx`
    insert into membership (tenant_id, id, person_id, tenancy_group_id)
    values (${tenantId}, ${newId()}, ${personId}, ${tenancyGroupId})
    on conflict (tenant_id, person_id, tenancy_group_id) do nothing`;
  await tx`
    update person set default_tenancy_group_id = ${tenancyGroupId}
    where id = ${personId} and default_tenancy_group_id is null`;
}

/** Whether an invite opens the service signed in to. */
async function opensService({ tx, serviceId }: Attempt, inviteId: string): Promise<boolean> {
  if (serviceId === undefined) return false;
  return (await tx`select id from invited_service where invite_id = ${inviteId} and service_id = ${serviceId}`).length > 0;
}

/**
 * Uses an invite for the sign-in, which becomes a person first when it
 * belongs to nobody, and opens its services to that person. Gives false when
 * the invite no longer waits: of several sign-ins using one, the database
 * lets one.
 */
async function useInvite(attempt: Attempt, inviteId: string): Promise<boolean> {
  const { tx, tenantId, method } = attempt;
  const [used] = await tx<{ intendedFor: string; tenancyGroupId: string; personId: string }[]>`
    update invite set status = 'USED', used_at = now(),
      used_by_person_id = coalesce(${method?.personId ?? null}::uuid, new_person_id, ${newId()})
    where id = ${inviteId} and status = 'WAITING' and lapses_at > now()
    returning intended_for as "intendedFor", tenancy_group_id as "tenancyGroupId", used_by_person_id as "personId"`;
  if (used === undefined) return false;
  const { personId } = used;
  if (method === undefined) {
    // @spec(entities.person.rules.invitation-kept)
    // @spec(entities.person.rules.own-id)
    await tx`insert into person (tenant_id, id, name, invite_id) values (${tenantId}, ${personId}, ${used.intendedFor}, ${inviteId})`;
    await addMethod(attempt, personId);
  }
  await joinGroup(tx, tenantId, personId, used.tenancyGroupId);
  const opened = await tx<{ serviceId: string; role: Role }[]>`
    select service_id as "serviceId", role from invited_service where invite_id = ${inviteId} order by position`;
  for (const { serviceId, role } of opened) await openService(tx, tenantId, personId, serviceId, role);
  return true;
}

/** The invite by address that waits for the sign-in's address and that it could use, whichever services it opens. */
async function usableAddressInvite({ tx, address, isVouchedByGoogle, method }: Attempt): Promise<string | undefined> {
  // @spec(entities.invite.rules.google-only)
  if (address === undefined || !isVouchedByGoogle) return undefined;
  if (method !== undefined) {
    if (method.status === 'ENDED') return undefined;
    // @spec(entities.invite.rules.readmits-nobody)
    const [letIn] = await tx`select id from membership where person_id = ${method.personId}`;
    if (letIn === undefined) return undefined;
    // @spec(entities.invite.rules.not-for-last-holder)
    if (await wasLetGoFrom(tx, method.personId, address)) return undefined;
  }
  return inviteWaitingFor(tx, address);
}

/**
 * Does all that `resolveSignIn` does. Gives undefined when that doesn't let
 * the sign-in in, and has then changed nothing.
 */
async function resolve(attempt: Attempt) {
  const { method } = attempt;
  const invite = await usableAddressInvite(attempt);
  if (invite !== undefined) {
    const getsIn = (await opensService(attempt, invite)) || (method !== undefined && (await roleAt(attempt, method.personId)) !== undefined);
    if (getsIn) await useInvite(attempt, invite);
  }
  return answer(attempt);
}

/** Uses an invite code for the sign-in, if it may. */
async function useInviteCode(attempt: Attempt, hash: Buffer): Promise<boolean> {
  const { tx, address, method } = attempt;
  if (method?.status === 'ENDED') return false;
  if (method === undefined && (await holderOf(tx, address!)) !== undefined) return false;
  const [code] = await tx<{ id: string }[]>`select id from invite where code_hash = ${hash} and status = 'WAITING' and lapses_at > now()`;
  if (code === undefined || !(await opensService(attempt, code.id))) return false;
  // As if just before the code: a new person is the one that this invite makes, and its roles come first.
  // @spec(entities.invite.rules.address-ends-waiting)
  const byAddress = await usableAddressInvite(attempt);
  if (byAddress !== undefined) await useInvite(attempt, byAddress);
  return useInvite(attempt, code.id);
}

/**
 * Makes the sign-in a way in to the account that an account code is for, if it may.
 *
 * @spec(entities.account-code.rules.only-a-new-way)
 * @spec(entities.sign-in-method.rules.added-by-code)
 */
async function useAccountCode(attempt: Attempt, hash: Buffer): Promise<boolean> {
  const { tx, method } = attempt;
  const address = attempt.address!;
  if (method !== undefined) return false;
  const [code] = await tx<{ id: string; personId: string }[]>`
    select id, person_id as "personId" from account_code where code_hash = ${hash}`;
  if (code === undefined) return false;
  const { id, personId } = code;
  await lockPerson(tx, personId);
  const holder = await holderOf(tx, address);
  if (holder !== undefined && holder !== personId) return false;
  // @spec(entities.invite.rules.not-for-last-holder)
  if ((await inviteWaitingFor(tx, address)) !== undefined && (await wasLetGoFrom(tx, personId, address))) return false;
  const [used] = await tx`
    update account_code set status = 'USED' where id = ${id} and status = 'WAITING' and lapses_at > now() returning id`;
  if (used === undefined) return false;
  await addMethod(attempt, personId);
  return true;
}

// @spec(schema.Mutation.resolveSignIn)
// @spec(entities.invite.lifecycles.status.transitions.accept-address)
export const resolveSignIn: Handler<SignInArgs> = async (context) => {
  const attempt = await begin(context);
  if (lacksVerifiedAddress(attempt)) return verifiedAddressNeeded();
  return (await resolve(attempt)) ?? inviteNeeded(attempt);
};

// @spec(schema.Mutation.useSignInCode)
// @spec(entities.invite.lifecycles.status.transitions.accept-address)
// @spec(entities.invite.lifecycles.status.transitions.use-code)
// @spec(entities.account-code.lifecycles.status.transitions.use)
export const useSignInCode: Handler<SignInArgs & { code: string }> = async (context) => {
  const attempt = await begin(context);
  if (lacksVerifiedAddress(attempt)) return verifiedAddressNeeded();
  const already = await resolve(attempt);
  if (already !== undefined) return already;
  const hash = codeHash(context.args.code);
  if (hash === undefined) return codeRefused();
  const isUsed = (await useInviteCode(attempt, hash)) || (await useAccountCode(attempt, hash));
  // A refusal undoes the use of the code, so it still waits.
  return (isUsed ? await answer(attempt) : undefined) ?? codeRefused();
};

// @spec(schema.Mutation.recordVerifiedAddress)
// @spec(entities.address-verification.identity)
export const recordVerifiedAddress: Handler<Pick<SignInArgs, 'issuer' | 'subject'> & { address: string }> = async ({ args, tx, caller }) => {
  const issuer = checkedIssuer(args.issuer);
  const subject = checkedSubject(args.subject);
  const address = requiredAddress(args.address);
  await lockAddress(tx, address);
  await tx`
    insert into address_verification (tenant_id, id, issuer, subject, address)
    values (${caller.tenantId}, ${newId()}, ${issuer}, ${subject}, ${address})
    on conflict (tenant_id, text_hash(issuer), text_hash(subject), address) do nothing`;
  const [addressVerification] = await tx`
    select id, issuer, subject, address, created_at as "verifiedAt" from address_verification
    where issuer = ${issuer} and subject = ${subject} and address = ${address}`;
  return { addressVerification };
};
