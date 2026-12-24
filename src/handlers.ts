import { BadInputError, newId, type Handler, type HandlerContext } from 'service-surfaces-host';
import { codeHash, newCode } from './codes.ts';
import { page, type PageArgs } from './pages.ts';
import {
  findAccesses, findAccountCodes, findGroups, findInvites, findMemberships, findMethods, findPeople, findServices, type Role, type Tx,
} from './records.ts';
import { joinGroup, lockAddress, lockPerson, openService, refused, resolveSignIn, useSignInCode } from './sign-ins.ts';
import { comparedAddress, savedAudience, savedName } from './text-formats.ts';

const MOST_SERVICES = 100;
const UNIQUE_VIOLATION = '23505';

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
// @spec(schema.Query.signInMethod)
const signInMethod: ById = ({ args, tx }) => orNull(findMethods(tx, args));
// @spec(schema.Query.signInMethods)
const signInMethods: Handler<PageArgs & { person?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findMethods(tx, { person: args.person, ...range }));
// @spec(schema.Query.membership)
const membership: ById = ({ args, tx }) => orNull(findMemberships(tx, args));
// @spec(schema.Query.memberships)
const memberships: Handler<PageArgs & { person?: string | null; tenancyGroup?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findMemberships(tx, { person: args.person, tenancyGroup: args.tenancyGroup, ...range }));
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
// @spec(schema.Query.accountCode)
const accountCode: ById = ({ args, tx }) => orNull(findAccountCodes(tx, args));
// @spec(schema.Query.accountCodes)
const accountCodes: Handler<PageArgs & { person?: string | null; status?: string | null }> = ({ args, tx }) =>
  page(args, (range) => findAccountCodes(tx, { person: args.person, status: args.status, ...range }));

/** @spec(entities.service.identity) */
async function audienceTaken(tx: Tx, audience: string) {
  const [taken] = await tx`select id, name, audience from service where audience = ${audience}`;
  return refused('AudienceTaken', 'A service has this audience already.', { service: taken });
}

// @spec(schema.Mutation.addService)
const addService: Handler<{ name: string; audience: string }> = async ({ args, tx, caller }) => {
  const name = savedName(args.name);
  const audience = savedAudience(args.audience);
  const [added] = await tx`
    insert into service (tenant_id, id, name, audience) values (${caller.tenantId}, ${newId()}, ${name}, ${audience})
    on conflict (tenant_id, audience) do nothing returning id, name, audience`;
  return added === undefined ? audienceTaken(tx, audience) : { service: added };
};

// @spec(schema.Mutation.renameService)
const renameService: Handler<{ id: string; name: string }> = async ({ args, tx }) => {
  const [renamed] = await tx`
    update service set name = ${savedName(args.name)} where id = ${args.id} returning id, name, audience`;
  return renamed === undefined ? notFound('service') : { service: renamed };
};

// @spec(schema.Mutation.changeServiceAudience)
const changeServiceAudience: Handler<{ id: string; audience: string }> = async ({ args, tx }) => {
  const audience = savedAudience(args.audience);
  try {
    const [changed] = await tx.savepoint((inner) => inner`
      update service set audience = ${audience} where id = ${args.id} returning id, name, audience`);
    return changed === undefined ? notFound('service') : { service: changed };
  } catch (error) {
    if ((error as { code?: string }).code !== UNIQUE_VIOLATION) throw error;
    return audienceTaken(tx, audience);
  }
};

// @spec(schema.Mutation.createTenancyGroup)
// @spec(entities.tenancy-group.rules.own-id)
const createTenancyGroup: Handler<{ name: string; id?: string | null }> = async ({ args, tx, caller }) => {
  const [group] = await tx`
    insert into tenancy_group (tenant_id, id, name) values (${caller.tenantId}, ${args.id ?? newId()}, ${savedName(args.name)})
    on conflict (tenant_id, id) do nothing returning id, name`;
  return group === undefined ? refused('TenancyGroupIdTaken', 'A tenancy group has this ID already.') : { tenancyGroup: group };
};

// @spec(schema.Mutation.renameTenancyGroup)
const renameTenancyGroup: Handler<{ id: string; name: string }> = async ({ args, tx }) => {
  const [group] = await tx`update tenancy_group set name = ${savedName(args.name)} where id = ${args.id} returning id, name`;
  return group === undefined ? notFound('tenancy group') : { tenancyGroup: group };
};

const personIdTaken = () =>
  refused('PersonIdTaken', 'A person has this ID already, or an invite that still waits is to give it.');

interface InviteArgs {
  services: { service: string; role: Role }[];
  tenancyGroup?: string | null;
}

/** Withdraws the waiting code that a new one takes the place of, and gives its ID. */
async function endCodesLike(tx: Tx, intendedFor: string, tenancyGroupId: string, services: string[]): Promise<string | undefined> {
  // The same code asked for twice at once takes turns, so that one of them is left.
  await tx`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([intendedFor, tenancyGroupId])}, 1))`;
  const ended = await tx<{ id: string; status: string }[]>`
    update invite set status = case when lapses_at <= now() then 'LAPSED' else 'WITHDRAWN' end
    where way_in = 'CODE' and status = 'WAITING' and intended_for = ${intendedFor} and tenancy_group_id = ${tenancyGroupId}
      and array(select s.service_id from invite_service s where s.invite_id = invite.id order by s.service_id)
        = array(select id from unnest(${services}::uuid[]) id order by id)
    returning id, status`;
  return ended.find((invite) => invite.status === 'WITHDRAWN')?.id;
}

/** What lets the person in: a code, or an address with perhaps the ID that the person is to have. */
type WayIn = { codeHash: Buffer; personId?: undefined } | { codeHash?: undefined; personId: string | null };

/**
 * Makes an invite.
 *
 * @spec(entities.invite.identity)
 */
async function makeInvite({ args, tx, caller }: HandlerContext<InviteArgs>, intendedFor: string, way: WayIn) {
  const wayIn = way.codeHash === undefined ? 'ADDRESS' : 'CODE';
  const personId = way.personId ?? null;
  const ids = args.services.map((opened) => opened.service);
  if (ids.length === 0) throw new BadInputError('`services` has to name at least one service.');
  if (ids.length > MOST_SERVICES) throw new BadInputError(`\`services\` names more than ${MOST_SERVICES} services.`);
  if (new Set(ids).size < ids.length) throw new BadInputError('`services` names a service twice.');
  const known = await tx`select id from service where id = any(${ids}::uuid[])`;
  if (known.length < ids.length) return notFound('service');

  // @spec(entities.invite.rules.group-known)
  const named = args.tenancyGroup ?? null;
  const groups = await tx<{ id: string }[]>`select id from tenancy_group where ${named}::uuid is null or id = ${named} limit 2`;
  const [group] = groups;
  if (named !== null && group === undefined) return notFound('tenancy group');
  if (group === undefined) return refused('TenancyGroupNotNamed', 'There is no tenancy group yet. Make one first.');
  if (groups.length > 1) return refused('TenancyGroupNotNamed', 'There are several tenancy groups. Say which one in `tenancyGroup`.');

  let replaced: string | undefined;
  if (wayIn === 'CODE') replaced = await endCodesLike(tx, intendedFor, group.id, ids);
  else {
    // One that has lapsed no longer keeps its address or its person's ID.
    await tx`
      update invite set status = 'LAPSED'
      where way_in = 'ADDRESS' and (intended_for = ${intendedFor} or new_person_id = ${personId})
        and status = 'WAITING' and lapses_at <= now()`;
  }
  const id = newId();
  for (;;) {
    const [made] = await tx`
      insert into invite (tenant_id, id, way_in, intended_for, code_hash, tenancy_group_id, new_person_id)
      values (${caller.tenantId}, ${id}, ${wayIn}, ${intendedFor}, ${way.codeHash ?? null}, ${group.id}, ${personId})
      on conflict do nothing
      returning id`;
    if (made !== undefined) break;
    const [waiting] = await tx<{ id: string }[]>`
      select id from invite where way_in = 'ADDRESS' and intended_for = ${intendedFor} and status = 'WAITING'`;
    if (waiting !== undefined) {
      const [record] = await findInvites(tx, { id: waiting.id });
      return refused('AddressAlreadyWaiting', 'An invite for this address is still waiting.', { invite: record });
    }
    const [promised] = await tx`select id from invite where new_person_id = ${personId} and status = 'WAITING'`;
    if (promised !== undefined) return personIdTaken();
    // It ended between the statements, so the address or the ID is free again.
  }
  // Looked up only now: an invite that was to give this ID may have been used while the insert waited for it.
  // @spec(entities.person.rules.own-id)
  if (personId !== null && (await tx`select id from person where id = ${personId}`).length > 0) return personIdTaken();
  for (const opened of args.services) {
    await tx`
      insert into invite_service (tenant_id, id, invite_id, service_id, role)
      values (${caller.tenantId}, ${newId()}, ${id}, ${opened.service}, ${opened.role})`;
  }
  const [invite] = await findInvites(tx, { id });
  if (wayIn === 'ADDRESS') return { invite };
  return { invite, replacedInvite: replaced === undefined ? null : (await findInvites(tx, { id: replaced }))[0] };
}

// @spec(schema.Mutation.addPersonByAddress)
const addPersonByAddress: Handler<InviteArgs & { address: string; personId?: string | null }> = async (context) => {
  const address = comparedAddress(context.args.address);
  if (address === undefined) throw new BadInputError("`address` isn't an email address.");
  // @spec(entities.person.rules.own-addresses)
  const { tx } = context;
  await lockAddress(tx, address);
  const [owner] = await tx<{ id: string }[]>`select person_id as id from person_address where address = ${address}`;
  if (owner !== undefined) {
    const [person] = await findPeople(tx, { id: owner.id });
    return refused('AddressTaken', "This address is a person's already.", { person });
  }
  return makeInvite(context, address, { personId: context.args.personId ?? null });
};

// @spec(schema.Mutation.createInviteCode)
const createInviteCode: Handler<InviteArgs & { intendedFor: string }> = async (context) => {
  const code = newCode();
  const made = await makeInvite(context, savedName(context.args.intendedFor, 'intendedFor'), { codeHash: codeHash(code)! });
  return 'errors' in made ? made : { ...made, code };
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

/**
 * A way to sign in, with its person locked, and whether it is the last active one they have.
 *
 * @spec(entities.person.rules.keeps-a-way-in)
 */
async function lockMethod(tx: Tx, id: string) {
  const [found] = await tx<{ personId: string }[]>`select person_id as "personId" from sign_in_method where id = ${id}`;
  if (found === undefined) return undefined;
  await lockPerson(tx, found.personId);
  const [method] = await tx<{ personId: string; status: string; isLast: boolean }[]>`
    select person_id as "personId", status, status = 'ACTIVE' and not exists (
      select from sign_in_method o where o.person_id = m.person_id and o.id <> m.id and o.status = 'ACTIVE') as "isLast"
    from sign_in_method m where id = ${id}`;
  return method;
}
const lastSignInMethod = () => refused('LastSignInMethod', "It is the person's last active way to sign in.");

// @spec(schema.Mutation.endSignInMethod)
// @spec(entities.sign-in-method.lifecycles.status.transitions.end)
const endSignInMethod: ById = async ({ args, tx }) => {
  const method = await lockMethod(tx, args.id);
  if (method === undefined) return notFound('way to sign in');
  if (method.status === 'RELEASED') {
    const [released] = await findMethods(tx, args);
    return refused('SignInMethodReleased', 'The way to sign in was released.', { signInMethod: released });
  }
  if (method.isLast) return lastSignInMethod();
  await tx`update sign_in_method set status = 'ENDED' where id = ${args.id} and status = 'ACTIVE'`;
  return { signInMethod: (await findMethods(tx, args))[0] };
};

// @spec(schema.Mutation.releaseSignInMethod)
// @spec(entities.sign-in-method.lifecycles.status.transitions.release)
const releaseSignInMethod: ById = async ({ args, tx }) => {
  const method = await lockMethod(tx, args.id);
  if (method === undefined) return notFound('way to sign in');
  if (method.isLast) {
    const [group] = await tx`select id from membership where person_id = ${method.personId} limit 1`;
    if (group !== undefined) return lastSignInMethod();
  }
  await tx`update sign_in_method set status = 'RELEASED' where id = ${args.id} and status <> 'RELEASED'`;
  // Those that only released ways to sign in brought. The database refuses to let go of any other.
  await tx`
    delete from person_address a
    where a.person_id = ${method.personId} and not exists (
      select from sign_in_method m
      where m.person_id = a.person_id and m.status <> 'RELEASED'
        and (m.id = a.sign_in_method_id or m.verified_address = a.address))`;
  return { signInMethod: (await findMethods(tx, args))[0] };
};

// @spec(schema.Mutation.renamePerson)
const renamePerson: Handler<{ id: string; name: string }> = async ({ args, tx }) => {
  const [renamed] = await tx`update person set name = ${savedName(args.name)} where id = ${args.id} returning id`;
  return renamed === undefined ? notFound('person') : { person: (await findPeople(tx, { id: args.id }))[0] };
};

// @spec(schema.Mutation.addMember)
const addMember: Handler<{ person: string; tenancyGroup: string }> = async ({ args, tx, caller }) => {
  if (!(await lockPerson(tx, args.person))) return notFound('person');
  if ((await findGroups(tx, { id: args.tenancyGroup })).length === 0) return notFound('tenancy group');
  await joinGroup(tx, caller.tenantId, args.person, args.tenancyGroup);
  return { membership: (await findMemberships(tx, { person: args.person, tenancyGroup: args.tenancyGroup }))[0] };
};

// @spec(schema.Mutation.removeMember)
const removeMember: ById = async ({ args, tx }) => {
  const [found] = await tx<{ personId: string }[]>`select person_id as "personId" from membership where id = ${args.id}`;
  if (found === undefined) return notFound('membership');
  await lockPerson(tx, found.personId);
  // @spec(entities.person.rules.default-is-own)
  await tx`
    update person set default_tenancy_group_id = (
      select tenancy_group_id from membership where person_id = ${found.personId} and id <> ${args.id} order by position limit 1)
    where id = ${found.personId}
      and default_tenancy_group_id = (select tenancy_group_id from membership where id = ${args.id})`;
  const [removed] = await tx`delete from membership where id = ${args.id} returning id`;
  return removed === undefined ? notFound('membership') : { id: args.id };
};

// @spec(schema.Mutation.allowService)
const allowService: Handler<{ person: string; service: string; role: Role }> = async ({ args, tx, caller }) => {
  if (!(await lockPerson(tx, args.person))) return notFound('person');
  if ((await findServices(tx, { id: args.service })).length === 0) return notFound('service');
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
  const [removed] = await tx`delete from service_access where id = ${args.id} returning id`;
  return removed === undefined ? notFound('service access') : { id: args.id };
};

// @spec(schema.Mutation.removePerson)
const removePerson: ById = async ({ args, tx }) => {
  if (!(await lockPerson(tx, args.id))) return notFound('person');
  await tx`update person set default_tenancy_group_id = null where id = ${args.id}`;
  await tx`delete from membership where person_id = ${args.id}`;
  await tx`delete from service_access where person_id = ${args.id}`;
  // @spec(entities.person.rules.removal-ends-waiting)
  await tx`
    update invite set status = 'WITHDRAWN'
    where way_in = 'ADDRESS' and status = 'WAITING' and lapses_at > now()
      and intended_for in (select address from person_address where person_id = ${args.id})`;
  await tx`
    update account_code set status = 'WITHDRAWN'
    where person_id = ${args.id} and status = 'WAITING' and lapses_at > now()`;
  return { person: (await findPeople(tx, args))[0] };
};

export const handlers = {
  service, services, tenancyGroup, tenancyGroups, person, people, signInMethod, signInMethods, membership, memberships,
  serviceAccess, serviceAccesses, invite, invites, accountCode, accountCodes,
  addService, renameService, changeServiceAudience, createTenancyGroup, renameTenancyGroup, addPersonByAddress, createInviteCode, withdrawInvite,
  createAccountCode, withdrawAccountCode, endSignInMethod, releaseSignInMethod, renamePerson, addMember, removeMember, allowService, changeServiceRole,
  removeServiceAccess, removePerson, resolveSignIn, useSignInCode,
};
