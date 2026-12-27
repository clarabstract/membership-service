import { createHash } from 'node:crypto';
import { BadInputError, newId, type Handler } from 'service-surfaces-host';
import { codeHash, newCode } from './codes.ts';
import { lockAccess, lockAddress, lockChosenIds, lockCodesLike, lockPerson, lockServices } from './locks.ts';
import { page, type PageArgs } from './pages.ts';
import {
  findAccesses, findAccountCodes, findAddresses, findGivenRoles, findGroups, findInvitedServices, findInvites, findMemberships, findMethods,
  findPeople, findServiceRoles, findServices, holderOf, inviteWaitingFor, refused, type Role, type Tx,
} from './records.ts';
import { insertGivenRole, insertMembership, openService, recordVerifiedAddress, resolveSignIn, useSignInCode } from './sign-ins.ts';
import { checkedAudience, checkedRoles, groupName, isOwnAudience, nameFromTenantId, requiredAddress, savedName } from './text-formats.ts';

const notFound = (what: string) => refused('NotFound', `No ${what} has this ID.`);

type ById = Handler<{ id: string }>;
const orNull = async (found: Promise<object[]>) => (await found)[0] ?? null;

// @spec(schema.Query.service)
const service: ById = ({ args, tx }) => orNull(findServices(tx, args));
// @spec(schema.Query.services)
const services: Handler<PageArgs> = ({ args, tx }) => page(args, (range) => findServices(tx, range));
// @spec(schema.Query.serviceRole)
const serviceRole: ById = ({ args, tx }) => orNull(findServiceRoles(tx, args));
// @spec(schema.Query.serviceRoles)
const serviceRoles: Handler<PageArgs & { service?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findServiceRoles(tx, { service: args.service, declared: true, ...range }));
// @spec(schema.Query.givenRole)
const givenRole: ById = ({ args, tx }) => orNull(findGivenRoles(tx, args));
// @spec(schema.Query.givenRoles)
const givenRoles: Handler<PageArgs & { person?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findGivenRoles(tx, { person: args.person, ...range }));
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
const memberships: Handler<PageArgs & { person?: string | null; tenancyGroup?: string | null; service?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findMemberships(tx, { person: args.person, tenancyGroup: args.tenancyGroup, service: args.service, ...range }));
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

/** The service with an audience, and the names of the roles it declares. */
async function findKnown(tx: Tx, audience: string) {
  const [known] = await tx<{ id: string; name: string; roles: string[] }[]>`
    select id, name, array(select r.name from service_role r where r.service_id = service.id and r.declared) as roles
    from service where audience = ${audience}`;
  return known;
}

// @spec(schema.Mutation.makeServiceKnown)
// @spec(entities.service.identity)
const makeServiceKnown: Handler<{ audience: string; name: string; roles: string[] }> = async ({ args, tx, caller }) => {
  const audience = checkedAudience(args.audience);
  if (isOwnAudience(audience)) throw new BadInputError("`audience` is this service's own.");
  const name = savedName(args.name);
  const roles = checkedRoles(args.roles);
  /** Refuses when there is nothing to change. Every sign-in asks, so it is found out before any lock. */
  const alreadyKnown = async () => {
    const known = await findKnown(tx, audience);
    if (known?.name !== name || known.roles.length !== roles.length || !known.roles.every((role) => roles.includes(role))) return undefined;
    return refused('ServiceAlreadyKnown', 'The service is known with this name and these roles.', {
      service: (await findServices(tx, { id: known.id }))[0],
    });
  };
  const already = await alreadyKnown();
  if (already !== undefined) return already;
  const [made] = await tx`
    insert into service (tenant_id, id, name, audience) values (${caller.tenantId}, ${newId()}, ${name}, ${audience})
    on conflict (tenant_id, audience) do nothing returning id`;
  const [service] = await tx<{ id: string }[]>`select id from service where audience = ${audience} for no key update`;
  const { id } = service!;
  // Again, because a call at the same moment may have done the same while this one waited.
  const meanwhile = made === undefined ? await alreadyKnown() : undefined;
  if (meanwhile !== undefined) return meanwhile;
  await tx`update service set name = ${name} where id = ${id} and name <> ${name}`;
  await tx`update service_role set declared = false where service_id = ${id} and declared and name <> all (${roles}::text[])`;
  // @spec(entities.service-role.identity)
  await tx`
    insert into service_role (tenant_id, id, service_id, name)
    select ${caller.tenantId}, r.id, ${id}, r.name
    from unnest(${roles.map(() => newId())}::uuid[], ${roles}::text[]) with ordinality as r (id, name, place) order by r.place
    on conflict (tenant_id, service_id, name) do update set declared = true where not service_role.declared`;
  return { service: (await findServices(tx, { id }))[0] };
};

// @spec(schema.Mutation.renameTenancyGroup)
const renameTenancyGroup: Handler<{ id: string; name: string }> = async ({ args, tx }) => {
  const name = groupName(args.name);
  if (name === undefined) {
    throw new BadInputError(
      "`name` has to be 1 to 40 letters, digits, spaces, hyphens, apostrophes and full stops, with no space at either end.",
    );
  }
  const [renamed] = await tx`update tenancy_group set name = ${name} where id = ${args.id} returning id`;
  return renamed === undefined ? notFound('tenancy group') : { tenancyGroup: (await findGroups(tx, { id: args.id }))[0] };
};

// @spec(schema.Mutation.changeTenantId)
// @spec(entities.tenancy-group.rules.chosen-id)
const changeTenantId: Handler<{ id: string; tenantId: string }> = async ({ args, tx, caller }) => {
  if (args.tenantId === caller.tenantId) throw new BadInputError('`tenantId` is the tenant that this service itself works in.');
  const [group] = await tx<{ name: string; tenantId: string }[]>`
    select name, service_tenant_id as "tenantId" from tenancy_group where id = ${args.id}`;
  if (group === undefined) return notFound('tenancy group');
  await lockChosenIds(tx);
  const [holder] = await tx<{ id: string }[]>`
    select id from tenancy_group where service_tenant_id = ${args.tenantId} and id <> ${args.id}`;
  if (holder !== undefined) {
    const [taker] = await findGroups(tx, { id: holder.id });
    return refused('TenantIdTaken', 'Another tenancy group has this tenant ID.', { tenancyGroup: taker });
  }
  // @spec(entities.tenancy-group.rules.first-name)
  const name = group.name === nameFromTenantId(group.tenantId) ? nameFromTenantId(args.tenantId) : group.name;
  await tx`update tenancy_group set service_tenant_id = ${args.tenantId}, name = ${name} where id = ${args.id}`;
  return { tenancyGroup: (await findGroups(tx, { id: args.id }))[0] };
};

/** @spec(entities.membership.rules.at-most-sixteen) */
const MOST_GROUPS = 16;

// @spec(schema.Mutation.putInTenancyGroup)
const putInTenancyGroup: Handler<{ person: string; tenancyGroup: string; service: string; worksThere: boolean }> = async ({
  args,
  tx,
  caller,
}) => {
  const { person: personId, tenancyGroup: tenancyGroupId, service: serviceId } = args;
  if ((await findPeople(tx, { id: personId })).length === 0) return notFound('person');
  const [group] = await tx<{ personId: string }[]>`select person_id as "personId" from tenancy_group where id = ${tenancyGroupId}`;
  if (group === undefined) return notFound('tenancy group');
  if ((await findServices(tx, { id: serviceId })).length === 0) return notFound('service');
  // @spec(entities.membership.rules.never-their-own)
  if (group.personId === personId) return refused('OwnTenancyGroup', "It is the person's own tenancy group, and they are always in it.");
  // @spec(entities.membership.rules.only-where-allowed)
  const access = await lockAccess(tx, personId, serviceId);
  if (access === undefined) return refused('ServiceNotAllowed', 'The person may not use this service. Let them in first.');
  // @spec(entities.membership.identity)
  const [already] = await findMemberships(tx, { person: personId, tenancyGroup: tenancyGroupId, service: serviceId });
  if (already !== undefined) return { membership: already };
  if ((await findMemberships(tx, { person: personId, service: serviceId, limit: MOST_GROUPS })).length + 1 >= MOST_GROUPS) {
    return refused('TooManyTenancyGroups', `The person is in ${MOST_GROUPS} tenancy groups for this service already, their own included.`);
  }
  const id = await insertMembership(tx, caller.tenantId, { personId, serviceId, tenancyGroupId });
  if (args.worksThere) await tx`update service_access set works_in_group_id = ${tenancyGroupId} where id = ${access.id}`;
  return { membership: (await findMemberships(tx, { id }))[0] };
};

// @spec(schema.Mutation.removeFromTenancyGroup)
const removeFromTenancyGroup: ById = async ({ args, tx }) => {
  const [found] = await tx<{ personId: string; serviceId: string }[]>`
    select person_id as "personId", service_id as "serviceId" from membership where id = ${args.id}`;
  if (found === undefined) return notFound('place in a tenancy group');
  await lockAccess(tx, found.personId, found.serviceId);
  // Where they work there, the database makes it their own again.
  // @spec(entities.service-access.rules.works-where-they-are)
  const [removed] = await tx`delete from membership where id = ${args.id} returning id`;
  return removed === undefined ? notFound('place in a tenancy group') : { id: args.id };
};

// @spec(schema.Mutation.changeDefaultTenancyGroup)
// @spec(entities.service-access.rules.works-where-they-are)
const changeDefaultTenancyGroup: Handler<{ id: string; tenancyGroup: string }> = async ({ args, tx }) => {
  const [access] = await tx<{ personId: string; serviceId: string }[]>`
    select person_id as "personId", service_id as "serviceId" from service_access where id = ${args.id}`;
  if (access === undefined) return notFound('service access');
  const [group] = await tx<{ personId: string }[]>`select person_id as "personId" from tenancy_group where id = ${args.tenancyGroup}`;
  if (group === undefined) return notFound('tenancy group');
  const isOwn = group.personId === access.personId;
  if (!isOwn && (await findMemberships(tx, { person: access.personId, tenancyGroup: args.tenancyGroup, service: access.serviceId })).length === 0) {
    return refused('NotInTenancyGroup', "The person isn't in this tenancy group for this service. Put them in it first.");
  }
  await tx`update service_access set works_in_group_id = ${isOwn ? null : args.tenancyGroup} where id = ${args.id}`;
  return { serviceAccess: (await findAccesses(tx, { id: args.id }))[0] };
};

interface OpenedService {
  service: string;
  role: Role;
  otherRoles: string[];
}

/** @spec(entities.invited-service.rules.at-least-one) */
function checkServices(opened: OpenedService[]): void {
  if (opened.length === 0) throw new BadInputError('`services` has to name at least one service.');
  // @spec(entities.invited-service.identity)
  if (new Set(opened.map(({ service }) => service)).size < opened.length) throw new BadInputError('`services` names a service twice.');
  // @spec(entities.invited-service.rules.roles-from-the-list)
  for (const { role, otherRoles } of opened) {
    if (new Set(otherRoles).size < otherRoles.length) throw new BadInputError('`otherRoles` names a role twice.');
    if (role === 'ADMIN' && otherRoles.length > 0) throw new BadInputError('`otherRoles` is for members: an admin has every role.');
  }
}

const roleNotDeclared = (role: object) => refused('RoleNotDeclared', "The service doesn't declare this role.", { role });

/** Why no invite can be made for these services and this tenancy group, or undefined when one can. */
async function refuseInvite(tx: Tx, opened: OpenedService[], tenancyGroupId: string | null) {
  if (!(await lockServices(tx, opened.map(({ service }) => service)))) return notFound('service');
  if (tenancyGroupId !== null && (await findGroups(tx, { id: tenancyGroupId })).length === 0) return notFound('tenancy group');
  const picked = opened.flatMap(({ service, otherRoles }) => otherRoles.map((id) => ({ service, id })));
  const roles = await tx<{ id: string; service: string; declared: boolean }[]>`
    select id, service_id as service, declared from service_role where id = any (${picked.map(({ id }) => id)}::uuid[])`;
  const byId = new Map(roles.map((role) => [role.id, role]));
  if (picked.some(({ id }) => !byId.has(id))) return notFound('role');
  // @spec(entities.invited-service.rules.roles-from-the-list)
  const other = picked.find(({ id, service }) => !byId.get(id)!.declared || byId.get(id)!.service !== service);
  return other === undefined ? undefined : roleNotDeclared((await findServiceRoles(tx, { id: other.id }))[0]!);
}

/** The database holds the same hash against the services that are saved for the invite. */
const servicesHash = (opened: OpenedService[]) =>
  createHash('sha256').update(opened.map(({ service }) => service).sort().join(',')).digest();

interface NewInvite {
  intendedFor: string;
  tenancyGroupId: string | null;
  opened: OpenedService[];
  /** Left out for an invite by address. */
  codeHash?: Buffer;
}

/** Saves an invite and gives its ID. */
async function insertInvite(tx: Tx, tenantId: string, { intendedFor, tenancyGroupId, opened, codeHash }: NewInvite): Promise<string> {
  const id = newId();
  // @spec(entities.invite.properties.lapses-at)
  const days = codeHash !== undefined && tenancyGroupId !== null ? 7 : 30;
  await tx`
    insert into invite (tenant_id, id, way_in, intended_for, code_hash, services_hash, tenancy_group_id, lapses_at)
    values (${tenantId}, ${id}, ${codeHash === undefined ? 'ADDRESS' : 'CODE'}, ${intendedFor}, ${codeHash ?? null},
      ${servicesHash(opened)}, ${tenancyGroupId}, now() + make_interval(hours => ${days * 24}))`;
  for (const { service, role, otherRoles } of opened) {
    await tx`
      insert into invited_service (tenant_id, id, invite_id, service_id, role, other_role_ids)
      values (${tenantId}, ${newId()}, ${id}, ${service}, ${role}, ${otherRoles}::uuid[])`;
  }
  return id;
}

// @spec(schema.Mutation.addPersonByAddress)
const addPersonByAddress: Handler<{ address: string; services: OpenedService[]; tenancyGroup?: string | null }> = async ({ args, tx, caller }) => {
  const address = requiredAddress(args.address);
  const tenancyGroupId = args.tenancyGroup ?? null;
  checkServices(args.services);
  await lockAddress(tx, address);
  const refusal = await refuseInvite(tx, args.services, tenancyGroupId);
  if (refusal !== undefined) return refusal;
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
  // One that has lapsed no longer keeps its address.
  await tx`
    update invite set status = 'LAPSED'
    where way_in = 'ADDRESS' and intended_for = ${address} and status = 'WAITING' and lapses_at <= now()`;
  const id = await insertInvite(tx, caller.tenantId, { intendedFor: address, tenancyGroupId, opened: args.services });
  return { invite: (await findInvites(tx, { id }))[0] };
};

// @spec(schema.Mutation.createInviteCode)
const createInviteCode: Handler<{ intendedFor: string; services: OpenedService[]; tenancyGroup?: string | null }> = async ({ args, tx, caller }) => {
  const intendedFor = savedName(args.intendedFor, 'intendedFor');
  checkServices(args.services);
  const tenancyGroupId = args.tenancyGroup ?? null;
  const refusal = await refuseInvite(tx, args.services, tenancyGroupId);
  if (refusal !== undefined) return refusal;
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
  const id = await insertInvite(tx, caller.tenantId, { intendedFor, tenancyGroupId, opened: args.services, codeHash: codeHash(code)! });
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
  const [letIn] = await tx`select id from person where id = ${personId} and status = 'LET_IN'`;
  if (letIn !== undefined) {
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

// @spec(schema.Mutation.changeUserId)
// @spec(entities.person.rules.own-id)
const changeUserId: Handler<{ id: string; userId: string }> = async ({ args, tx }) => {
  if ((await findPeople(tx, { id: args.id })).length === 0) return notFound('person');
  await lockChosenIds(tx);
  const [holder] = await tx<{ id: string }[]>`select id from person where user_id = ${args.userId} and id <> ${args.id}`;
  if (holder !== undefined) {
    const [taker] = await findPeople(tx, { id: holder.id });
    return refused('UserIdTaken', 'Another person has this user ID.', { person: taker });
  }
  await tx`update person set user_id = ${args.userId} where id = ${args.id}`;
  return { person: (await findPeople(tx, { id: args.id }))[0] };
};

// @spec(schema.Mutation.allowService)
const allowService: Handler<{ person: string; service: string; role: Role }> = async ({ args, tx, caller }) => {
  if (!(await lockPerson(tx, args.person))) return notFound('person');
  if ((await findServices(tx, { id: args.service })).length === 0) return notFound('service');
  // @spec(entities.person.lifecycles.status.transitions.let-back-in)
  await tx`update person set status = 'LET_IN' where id = ${args.person} and status = 'REMOVED'`;
  await openService(tx, caller.tenantId, args.person, { serviceId: args.service, role: args.role });
  return { serviceAccess: (await findAccesses(tx, { person: args.person, service: args.service }))[0] };
};

// @spec(schema.Mutation.changeServiceRole)
const changeServiceRole: Handler<{ id: string; role: Role }> = async ({ args, tx }) => {
  const [changed] = await tx`update service_access set role = ${args.role} where id = ${args.id} returning id`;
  return changed === undefined ? notFound('service access') : { serviceAccess: (await findAccesses(tx, { id: args.id }))[0] };
};

// @spec(schema.Mutation.giveRole)
const giveRole: Handler<{ serviceAccess: string; role: string }> = async ({ args, tx, caller }) => {
  const [found] = await tx<{ personId: string; serviceId: string }[]>`
    select person_id as "personId", service_id as "serviceId" from service_access where id = ${args.serviceAccess}`;
  if (found === undefined) return notFound('service access');
  const { personId, serviceId } = found;
  const access = await lockAccess(tx, personId, serviceId);
  if (access?.id !== args.serviceAccess) return notFound('service access');
  // So that the service doesn't stop declaring the role meanwhile.
  await lockServices(tx, [serviceId]);
  const [role] = await tx<{ serviceId: string; declared: boolean }[]>`
    select service_id as "serviceId", declared from service_role where id = ${args.role}`;
  if (role === undefined) return notFound('role');
  // @spec(entities.given-role.rules.members-only)
  if (access.role === 'ADMIN') {
    const [record] = await findAccesses(tx, { id: access.id });
    return refused('AlreadyAdmin', 'The person is an admin of this service, who has every role it declares.', { serviceAccess: record });
  }
  // @spec(entities.given-role.rules.picked-from-the-list)
  if (role.serviceId !== serviceId || !role.declared) return roleNotDeclared((await findServiceRoles(tx, { id: args.role }))[0]!);
  await insertGivenRole(tx, caller.tenantId, { personId, serviceId, roleId: args.role });
  const [given] = await tx<{ id: string }[]>`select id from given_role where person_id = ${personId} and role_id = ${args.role}`;
  return { givenRole: (await findGivenRoles(tx, { id: given!.id }))[0] };
};

// @spec(schema.Mutation.takeRoleAway)
const takeRoleAway: ById = async ({ args, tx }) => {
  const [taken] = await tx`delete from given_role where id = ${args.id} returning id`;
  return taken === undefined ? notFound('given role') : { id: args.id };
};

// The other roles and the memberships there go with the access, by the database's foreign keys.
// @spec(entities.given-role.rules.ends-with-access)
// @spec(entities.membership.rules.only-where-allowed)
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
  // @spec(entities.person.lifecycles.status.transitions.remove)
  await tx`update person set status = 'REMOVED' where id = ${args.id} and status = 'LET_IN'`;
  // Locked first, in the order that locks.ts gives. No invite should wait for an address that is held, so that part is only to be sure.
  // @spec(entities.person.rules.removal-ends-waiting)
  // @spec(entities.invite.lifecycles.status.transitions.withdraw)
  await tx`
    update invite set status = 'WITHDRAWN' where id in (
      select id from invite
      where status = 'WAITING' and lapses_at > now() and (
        tenancy_group_id = (select id from tenancy_group where person_id = ${args.id})
        or (way_in = 'ADDRESS' and intended_for in (select address from person_address where person_id = ${args.id} and status = 'HELD'))
      )
      order by way_in, id for update)`;
  // @spec(entities.account-code.lifecycles.status.transitions.withdraw)
  await tx`
    update account_code set status = 'WITHDRAWN'
    where person_id = ${args.id} and status = 'WAITING' and lapses_at > now()`;
  return { person: (await findPeople(tx, args))[0] };
};

export const handlers = {
  service, services, serviceRole, serviceRoles, givenRole, givenRoles, tenancyGroup, tenancyGroups, person, people, personAddress,
  personAddresses, signInMethod, signInMethods, membership, memberships, serviceAccess, serviceAccesses, invite, invites, invitedService,
  invitedServices, accountCode, accountCodes, makeServiceKnown, renameTenancyGroup, changeTenantId, putInTenancyGroup,
  removeFromTenancyGroup, changeDefaultTenancyGroup, addPersonByAddress, createInviteCode, withdrawInvite, createAccountCode,
  withdrawAccountCode, endSignInMethod, releaseAddress, renamePerson, changeUserId, allowService, changeServiceRole, giveRole, takeRoleAway,
  removeServiceAccess, removePerson, resolveSignIn, useSignInCode, recordVerifiedAddress,
};
