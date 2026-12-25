import { createHash } from 'node:crypto';
import { BadInputError, newId, type Handler } from 'service-surfaces-host';
import { codeHash, newCode } from './codes.ts';
import { lockAddress, lockCodesLike, lockGroup, lockPerson } from './locks.ts';
import { page, type PageArgs } from './pages.ts';
import {
  findAccesses, findAccountCodes, findAddresses, findGroups, findInvitedServices, findInvites, findMemberships, findMethods, findPeople,
  findServices, holderOf, inviteWaitingFor, refused, type Role, type Tx,
} from './records.ts';
import { joinGroup, openService, recordVerifiedAddress, resolveSignIn, useSignInCode } from './sign-ins.ts';
import { checkedAudience, requiredAddress, savedName } from './text-formats.ts';

const notFound = (what: string) => refused('NotFound', `No ${what} has this ID.`);

type ById = Handler<{ id: string }>;
const orNull = async (found: Promise<object[]>) => (await found)[0] ?? null;

// @spec(schema.Query.service)
const service: ById = ({ args, tx }) => orNull(findServices(tx, args));
// @spec(schema.Query.services)
const services: Handler<PageArgs> = ({ args, tx }) => page(args, (range) => findServices(tx, range));
// @spec(schema.Query.tenancyGroup)
const tenancyGroup: ById = ({ args, tx }) => orNull(findGroups(tx, args));
// @spec(schema.Query.tenancyGroups)
const tenancyGroups: Handler<PageArgs> = ({ args, tx }) => page(args, (range) => findGroups(tx, range));
// @spec(schema.Query.person)
const person: ById = ({ args, tx }) => orNull(findPeople(tx, args));
// @spec(schema.Query.people)
const people: Handler<PageArgs & { invitedByPerson?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findPeople(tx, { invitedByPerson: args.invitedByPerson, ...range }));
// @spec(schema.Query.personAddress)
const personAddress: ById = ({ args, tx }) => orNull(findAddresses(tx, args));
// @spec(schema.Query.personAddresses)
const personAddresses: Handler<PageArgs & { person?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findAddresses(tx, { person: args.person, ...range }));
// @spec(schema.Query.signInMethod)
const signInMethod: ById = ({ args, tx }) => orNull(findMethods(tx, args));
// @spec(schema.Query.signInMethods)
const signInMethods: Handler<PageArgs & { person?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findMethods(tx, { person: args.person, ...range }));
// @spec(schema.Query.membership)
const membership: ById = ({ args, tx }) => orNull(findMemberships(tx, args));
// @spec(schema.Query.memberships)
const memberships: Handler<PageArgs & { person?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findMemberships(tx, { person: args.person, ...range }));
// @spec(schema.Query.serviceAccess)
const serviceAccess: ById = ({ args, tx }) => orNull(findAccesses(tx, args));
// @spec(schema.Query.serviceAccesses)
const serviceAccesses: Handler<PageArgs & { person?: string | null; service?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findAccesses(tx, { person: args.person, service: args.service, ...range }));
// @spec(schema.Query.invite)
const invite: ById = ({ args, tx }) => orNull(findInvites(tx, args));
// @spec(schema.Query.invites)
const invites: Handler<PageArgs & { status?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findInvites(tx, { status: args.status, ...range }));
// @spec(schema.Query.invitedService)
const invitedService: ById = ({ args, tx }) => orNull(findInvitedServices(tx, args));
// @spec(schema.Query.invitedServices)
const invitedServices: Handler<PageArgs & { invite?: string | null; service?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findInvitedServices(tx, { invite: args.invite, service: args.service, ...range }));
// @spec(schema.Query.accountCode)
const accountCode: ById = ({ args, tx }) => orNull(findAccountCodes(tx, args));
// @spec(schema.Query.accountCodes)
const accountCodes: Handler<PageArgs & { person?: string | null; status?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findAccountCodes(tx, { person: args.person, status: args.status, ...range }));

// @spec(schema.Mutation.makeServiceKnown)
// @spec(entities.service.identity)
const makeServiceKnown: Handler<{ audience: string; name: string }> = async ({ args, tx, caller }) => {
  const [known] = await tx`
    insert into service (tenant_id, id, name, audience)
    values (${caller.tenantId}, ${newId()}, ${savedName(args.name)}, ${checkedAudience(args.audience)})
    on conflict (tenant_id, audience) do update set name = excluded.name returning id, name, audience`;
  return { service: known };
};

// @spec(schema.Mutation.createTenancyGroup)
// @spec(entities.tenancy-group.identity)
// @spec(entities.tenancy-group.rules.chosen-id)
const createTenancyGroup: Handler<{ name: string; id?: string | null }> = async ({ args, tx, caller }) => {
  const name = savedName(args.name);
  for (;;) {
    const [made] = await tx`
      insert into tenancy_group (tenant_id, id, name) values (${caller.tenantId}, ${args.id ?? newId()}, ${name})
      on conflict do nothing returning id, name`;
    if (made !== undefined) return { tenancyGroup: made };
    const [existing] = await findGroups(tx, {});
    if (existing !== undefined) return refused('TenancyGroupExists', 'There is a tenancy group already.', { tenancyGroup: existing });
    // It was removed between the statements, so there is room for one again.
  }
};

// @spec(schema.Mutation.renameTenancyGroup)
const renameTenancyGroup: Handler<{ id: string; name: string }> = async ({ args, tx }) => {
  const [group] = await tx`update tenancy_group set name = ${savedName(args.name)} where id = ${args.id} returning id, name`;
  return group === undefined ? notFound('tenancy group') : { tenancyGroup: group };
};

// @spec(schema.Mutation.removeTenancyGroup)
const removeTenancyGroup: ById = async ({ args, tx }) => {
  // Waits for whoever is making an invite, which holds the group by lockGroup.
  const [group] = await tx`select id from tenancy_group where id = ${args.id} for update`;
  if (group === undefined) return notFound('tenancy group');
  // @spec(entities.tenancy-group.rules.removed-only-unused)
  if ((await findInvites(tx, {})).length > 0) return refused('TenancyGroupUsed', 'An invite was made, so the tenancy group stays.');
  await tx`delete from tenancy_group where id = ${args.id}`;
  return { id: args.id };
};

interface OpenedService {
  service: string;
  role: Role;
}

/** @spec(entities.invited-service.rules.at-least-one) */
function checkServices(opened: OpenedService[]): void {
  if (opened.length === 0) throw new BadInputError('`services` has to name at least one service.');
  // @spec(entities.invited-service.identity)
  if (new Set(opened.map(({ service }) => service)).size < opened.length) throw new BadInputError('`services` names a service twice.');
}

/** The tenancy group that an invite is to let its person into, or why no invite can be made. */
async function groupForInvite(tx: Tx, opened: OpenedService[]): Promise<string | ReturnType<typeof refused>> {
  const known = await tx`select id from service where id = any(${opened.map(({ service }) => service)}::uuid[])`;
  if (known.length < opened.length) return notFound('service');
  // @spec(entities.invite.rules.group-first)
  return (await lockGroup(tx)) ?? refused('TenancyGroupNeeded', 'There is no tenancy group yet. Make one first.');
}

/** The database holds the same hash against the services that are saved for the invite. */
const servicesHash = (opened: OpenedService[]) =>
  createHash('sha256').update(opened.map(({ service }) => service).sort().join(',')).digest();

interface NewInvite {
  intendedFor: string;
  groupId: string;
  opened: OpenedService[];
  /** What lets the person in: a code, or the address with perhaps the ID that the person is to have. */
  way: { codeHash: Buffer; personId?: undefined } | { codeHash?: undefined; personId: string | null };
}

/** Saves an invite and gives its ID, or undefined when another that waits is to give the same person's ID. */
async function insertInvite(tx: Tx, tenantId: string, { intendedFor, groupId, opened, way }: NewInvite): Promise<string | undefined> {
  const id = newId();
  // @spec(entities.person.rules.own-id)
  const [made] = await tx`
    insert into invite (tenant_id, id, way_in, intended_for, code_hash, services_hash, tenancy_group_id, new_person_id)
    values (${tenantId}, ${id}, ${way.codeHash === undefined ? 'ADDRESS' : 'CODE'}, ${intendedFor}, ${way.codeHash ?? null},
      ${servicesHash(opened)}, ${groupId}, ${way.personId ?? null})
    on conflict (tenant_id, new_person_id) where status = 'WAITING' do nothing returning id`;
  if (made === undefined) return undefined;
  for (const { service, role } of opened) {
    await tx`
      insert into invited_service (tenant_id, id, invite_id, service_id, role) values (${tenantId}, ${newId()}, ${id}, ${service}, ${role})`;
  }
  return id;
}

// @spec(schema.Mutation.addPersonByAddress)
const addPersonByAddress: Handler<{ address: string; services: OpenedService[]; personId?: string | null }> = async ({ args, tx, caller }) => {
  const address = requiredAddress(args.address);
  const personId = args.personId ?? null;
  checkServices(args.services);
  await lockAddress(tx, address);
  const groupId = await groupForInvite(tx, args.services);
  if (typeof groupId !== 'string') return groupId;
  // @spec(entities.invite.identity)
  const waiting = await inviteWaitingFor(tx, address);
  if (waiting !== undefined) {
    const [record] = await findInvites(tx, { id: waiting });
    return refused('AddressAlreadyWaiting', 'An invite for this address is still waiting.', { invite: record });
  }
  // @spec(entities.person-address.rules.no-invite-while-held)
  const holder = await holderOf(tx, address);
  if (holder !== undefined) {
    const [taker] = await findPeople(tx, { id: holder });
    return refused('AddressTaken', "This address is a person's already.", { person: taker });
  }
  // One that has lapsed no longer keeps its address or its person's ID.
  await tx`
    update invite set status = 'LAPSED' where id in (
      select id from invite
      where way_in = 'ADDRESS' and (intended_for = ${address} or new_person_id = ${personId}) and status = 'WAITING' and lapses_at <= now()
      order by id for update)`;
  const id = await insertInvite(tx, caller.tenantId, { intendedFor: address, groupId, opened: args.services, way: { personId } });
  // Whether a person has the ID is looked up only now: an invite that was to give it may have been used while the insert waited for it.
  // @spec(entities.person.rules.own-id)
  if (id === undefined || (personId !== null && (await findPeople(tx, { id: personId })).length > 0)) {
    return refused('PersonIdTaken', 'A person has this ID already, or an invite that still waits is to give it.');
  }
  return { invite: (await findInvites(tx, { id }))[0] };
};

// @spec(schema.Mutation.createInviteCode)
const createInviteCode: Handler<{ intendedFor: string; services: OpenedService[] }> = async ({ args, tx, caller }) => {
  const intendedFor = savedName(args.intendedFor, 'intendedFor');
  checkServices(args.services);
  const groupId = await groupForInvite(tx, args.services);
  if (typeof groupId !== 'string') return groupId;
  // The new one takes the place of one that waits.
  // @spec(entities.invite.identity)
  // @spec(entities.invite.lifecycles.status.transitions.withdraw)
  const sameServices = servicesHash(args.services);
  await lockCodesLike(tx, intendedFor, sameServices);
  const [ended] = await tx<{ id: string; status: string }[]>`
    update invite set status = case when lapses_at <= now() then 'LAPSED' else 'WITHDRAWN' end
    where way_in = 'CODE' and status = 'WAITING' and intended_for = ${intendedFor} and services_hash = ${sameServices}
    returning id, status`;
  const code = newCode();
  const id = (await insertInvite(tx, caller.tenantId, { intendedFor, groupId, opened: args.services, way: { codeHash: codeHash(code)! } }))!;
  return {
    invite: (await findInvites(tx, { id }))[0],
    replacedInvite: ended?.status === 'WITHDRAWN' ? (await findInvites(tx, { id: ended.id }))[0] : null,
    code,
  };
};

// @spec(schema.Mutation.withdrawInvite)
// @spec(entities.invite.lifecycles.status.transitions.withdraw)
const withdrawInvite: ById = async ({ args, tx }) => {
  const [withdrawn] = await tx`
    update invite set status = 'WITHDRAWN' where id = ${args.id} and status = 'WAITING' and lapses_at > now() returning id`;
  const [record] = await findInvites(tx, args);
  if (record === undefined) return notFound('invite');
  if (withdrawn === undefined) return refused('InviteNotWaiting', 'The invite no longer waits.', { invite: record });
  return { invite: record };
};

// @spec(schema.Mutation.createAccountCode)
const createAccountCode: Handler<{ person: string }> = async ({ args, tx, caller }) => {
  if (!(await lockPerson(tx, args.person))) return notFound('person');
  // @spec(entities.account-code.identity)
  // @spec(entities.account-code.lifecycles.status.transitions.withdraw)
  await tx`
    update account_code set status = case when lapses_at <= now() then 'LAPSED' else 'WITHDRAWN' end
    where person_id = ${args.person} and status = 'WAITING'`;
  const code = newCode();
  const id = newId();
  await tx`
    insert into account_code (tenant_id, id, person_id, code_hash)
    values (${caller.tenantId}, ${id}, ${args.person}, ${codeHash(code)!})`;
  return { accountCode: (await findAccountCodes(tx, { id }))[0], code };
};

// @spec(schema.Mutation.withdrawAccountCode)
// @spec(entities.account-code.lifecycles.status.transitions.withdraw)
const withdrawAccountCode: ById = async ({ args, tx }) => {
  const [withdrawn] = await tx`
    update account_code set status = 'WITHDRAWN' where id = ${args.id} and status = 'WAITING' and lapses_at > now() returning id`;
  const [record] = await findAccountCodes(tx, args);
  if (record === undefined) return notFound('account code');
  if (withdrawn === undefined) return refused('AccountCodeNotWaiting', 'The code no longer waits.', { accountCode: record });
  return { accountCode: record };
};

// @spec(schema.Mutation.endSignInMethod)
// @spec(entities.sign-in-method.lifecycles.status.transitions.end)
const endSignInMethod: ById = async ({ args, tx }) => {
  const [found] = await tx<{ personId: string }[]>`select person_id as "personId" from sign_in_method where id = ${args.id}`;
  if (found === undefined) return notFound('way to sign in');
  await lockPerson(tx, found.personId);
  const active = await tx<{ id: string }[]>`select id from sign_in_method where person_id = ${found.personId} and status = 'ACTIVE'`;
  if (!active.some(({ id }) => id === args.id)) {
    const [record] = await findMethods(tx, args);
    return refused('SignInMethodEnded', 'The way to sign in was taken off already.', { signInMethod: record });
  }
  // @spec(entities.person.rules.keeps-a-way-in)
  if (active.length === 1) return refused('LastSignInMethod', "It is the person's last active way to sign in.");
  await tx`update sign_in_method set status = 'ENDED' where id = ${args.id}`;
  return { signInMethod: (await findMethods(tx, args))[0] };
};

// @spec(schema.Mutation.releaseAddress)
// @spec(entities.person-address.lifecycles.status.transitions.let-go)
const releaseAddress: ById = async ({ args, tx }) => {
  const [found] = await tx<{ personId: string; address: string }[]>`
    select person_id as "personId", address from person_address where id = ${args.id}`;
  if (found === undefined) return notFound('address');
  const { personId, address } = found;
  await lockAddress(tx, address);
  await lockPerson(tx, personId);
  const [held] = await tx`select id from person_address where id = ${args.id} and status = 'HELD'`;
  if (held === undefined) {
    const [record] = await findAddresses(tx, args);
    return refused('AddressLetGo', 'The address was let go of already.', { personAddress: record });
  }
  // @spec(entities.person-address.rules.let-go-when-removed)
  if ((await findMemberships(tx, { person: personId })).length > 0) {
    return refused('PersonNotRemoved', "The person isn't removed, so their addresses stay theirs.");
  }
  await tx`update person_address set status = 'LET_GO' where id = ${args.id}`;
  await tx`
    delete from address_verification v using sign_in_method m
    where v.address = ${address} and m.person_id = ${personId} and m.issuer = v.issuer and m.subject = v.subject`;
  return { personAddress: (await findAddresses(tx, args))[0] };
};

// @spec(schema.Mutation.renamePerson)
const renamePerson: Handler<{ id: string; name: string }> = async ({ args, tx }) => {
  const [renamed] = await tx`update person set name = ${savedName(args.name)} where id = ${args.id} returning id`;
  return renamed === undefined ? notFound('person') : { person: (await findPeople(tx, { id: args.id }))[0] };
};

// @spec(schema.Mutation.allowService)
const allowService: Handler<{ person: string; service: string; role: Role }> = async ({ args, tx, caller }) => {
  if (!(await lockPerson(tx, args.person))) return notFound('person');
  if ((await findServices(tx, { id: args.service })).length === 0) return notFound('service');
  // There is one: an invite let the person in, and the group stays from then on.
  await joinGroup(tx, caller.tenantId, args.person, (await lockGroup(tx))!);
  await openService(tx, caller.tenantId, args.person, args.service, args.role);
  return { serviceAccess: (await findAccesses(tx, { person: args.person, service: args.service }))[0] };
};

// @spec(schema.Mutation.changeServiceRole)
const changeServiceRole: Handler<{ id: string; role: Role }> = async ({ args, tx }) => {
  const [changed] = await tx`update service_access set role = ${args.role} where id = ${args.id} returning id`;
  return changed === undefined ? notFound('service access') : { serviceAccess: (await findAccesses(tx, { id: args.id }))[0] };
};

// @spec(schema.Mutation.removeServiceAccess)
const removeServiceAccess: ById = async ({ args, tx }) => {
  const [found] = await tx<{ personId: string }[]>`select person_id as "personId" from service_access where id = ${args.id}`;
  if (found === undefined) return notFound('service access');
  await lockPerson(tx, found.personId);
  const [removed] = await tx`delete from service_access where id = ${args.id} returning id`;
  return removed === undefined ? notFound('service access') : { id: args.id };
};

// @spec(schema.Mutation.removePerson)
const removePerson: ById = async ({ args, tx }) => {
  if (!(await lockPerson(tx, args.id))) return notFound('person');
  await tx`delete from service_access where person_id = ${args.id}`;
  // @spec(entities.person.rules.in-the-group)
  await tx`update person set default_tenancy_group_id = null where id = ${args.id} and default_tenancy_group_id is not null`;
  await tx`delete from membership where person_id = ${args.id}`;
  // @spec(entities.person.rules.removal-ends-waiting)
  // @spec(entities.invite.lifecycles.status.transitions.withdraw)
  await tx`
    update invite set status = 'WITHDRAWN'
    where way_in = 'ADDRESS' and status = 'WAITING' and lapses_at > now()
      and intended_for in (select address from person_address where person_id = ${args.id} and status = 'HELD')`;
  // @spec(entities.account-code.lifecycles.status.transitions.withdraw)
  await tx`
    update account_code set status = 'WITHDRAWN'
    where person_id = ${args.id} and status = 'WAITING' and lapses_at > now()`;
  return { person: (await findPeople(tx, args))[0] };
};

export const handlers = {
  service, services, tenancyGroup, tenancyGroups, person, people, personAddress, personAddresses, signInMethod, signInMethods,
  membership, memberships, serviceAccess, serviceAccesses, invite, invites, invitedService, invitedServices, accountCode, accountCodes,
  makeServiceKnown, createTenancyGroup, renameTenancyGroup, removeTenancyGroup, addPersonByAddress, createInviteCode, withdrawInvite,
  createAccountCode, withdrawAccountCode, endSignInMethod, releaseAddress, renamePerson, allowService, changeServiceRole, removeServiceAccess,
  removePerson, resolveSignIn, useSignInCode, recordVerifiedAddress,
};
