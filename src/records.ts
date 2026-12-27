// How each entity is read: one by its ID, or a range of them, as the schema's types have them.
import type { HandlerContext } from 'service-surfaces-host';
import type { Range } from './pages.ts';

export type Tx = HandlerContext['tx'];
export type Role = 'ADMIN' | 'MEMBER';
interface Row {
  id: string;
  position: string;
}
type Filter<T> = Range & { [K in keyof T]?: T[K] | null };

/** A payload with one declared error. The runner then undoes everything the handler wrote. */
export const refused = (__typename: string, message: string, fields: object = {}) => ({
  errors: [{ __typename, message, ...fields }],
});

export async function findGroups(tx: Tx, { id = null, after = '0', limit = 1 }: Range) {
  return tx<Row[]>`
    select id, position, version, name, person_id as person, service_tenant_id as "tenantId" from tenancy_group
    where (${id}::uuid is null or id = ${id}) and position > ${after}
    order by position limit ${limit}`;
}

export async function findServices(tx: Tx, { id = null, after = '0', limit = 1 }: Range) {
  return tx<Row[]>`
    select id, position, name, audience from service
    where (${id}::uuid is null or id = ${id}) and position > ${after}
    order by position limit ${limit}`;
}

export async function findServiceRoles(
  tx: Tx,
  { id = null, service = null, declared = null, after = '0', limit = 1 }: Filter<{ service: string; declared: boolean }>,
) {
  return tx<Row[]>`
    select id, position, service_id as service, name, declared from service_role
    where (${id}::uuid is null or id = ${id}) and (${service}::uuid is null or service_id = ${service})
      and (${declared}::boolean is null or declared = ${declared}) and position > ${after}
    order by position limit ${limit}`;
}

export async function findPeople(
  tx: Tx,
  { id = null, invitedByPerson = null, after = '0', limit = 1 }: Filter<{ invitedByPerson: string }>,
) {
  // @spec(entities.person.definitions.own-tenancy-group)
  return tx<Row[]>`
    select p.id, p.position, p.version, p.name, p.status, p.user_id as "userId", g.id as "ownTenancyGroup",
      p.invited_by_person_id as "invitedByPerson", p.invite_id as invite, p.created_at as "joinedAt"
    from person p
    join tenancy_group g on g.person_id = p.id
    where (${id}::uuid is null or p.id = ${id})
      and (${invitedByPerson}::uuid is null or p.invited_by_person_id = ${invitedByPerson})
      and p.position > ${after}
    order by p.position limit ${limit}`;
}

export async function findAddresses(tx: Tx, { id = null, person = null, after = '0', limit = 1 }: Filter<{ person: string }>) {
  return tx<Row[]>`
    select id, position, person_id as person, address, status from person_address
    where (${id}::uuid is null or id = ${id}) and (${person}::uuid is null or person_id = ${person}) and position > ${after}
    order by position limit ${limit}`;
}

/**
 * What comes before the first `|` of a subject, or before the second when it starts with `oauth2|`.
 *
 * @spec(entities.sign-in-method.properties.provider)
 */
export const providerOf = (subject: string): string => (/^(oauth2\|[^|]+)\|./su.exec(subject) ?? /^([^|]*)/.exec(subject))![1]!;

export async function findMethods(tx: Tx, { id = null, person = null, after = '0', limit = 1 }: Filter<{ person: string }>) {
  const found = await tx<(Row & { subject: string })[]>`
    select id, position, person_id as person, verified_address as "verifiedAddress", created_at as "addedAt", status, issuer, subject
    from sign_in_method
    where (${id}::uuid is null or id = ${id}) and (${person}::uuid is null or person_id = ${person}) and position > ${after}
    order by position limit ${limit}`;
  return found.map((method) => ({ ...method, provider: providerOf(method.subject) }));
}

export async function findMemberships(
  tx: Tx,
  { id = null, person = null, tenancyGroup = null, service = null, after = '0', limit = 1 }: Filter<{
    person: string;
    tenancyGroup: string;
    service: string;
  }>,
) {
  return tx<Row[]>`
    select id, position, person_id as person, tenancy_group_id as "tenancyGroup", service_id as service from membership
    where (${id}::uuid is null or id = ${id}) and (${person}::uuid is null or person_id = ${person})
      and (${tenancyGroup}::uuid is null or tenancy_group_id = ${tenancyGroup})
      and (${service}::uuid is null or service_id = ${service}) and position > ${after}
    order by position limit ${limit}`;
}

/** The names of the roles `r` in words, as a standing has them. Null when there are none. */
const roleNames = (tx: Tx) => tx`
  string_agg(r.name || case when r.declared then '' else ' (no longer declared)' end, ', ' order by r.name collate "C")`;

/** @spec(entities.service-access.properties.standing) */
export async function findAccesses(
  tx: Tx,
  { id = null, person = null, service = null, after = '0', limit = 1 }: Filter<{ person: string; service: string }>,
) {
  return tx<Row[]>`
    select a.id, a.position, a.version, a.person_id as person, a.service_id as service, a.role,
      lower(a.role) || coalesce(
        ', also ' || (
          select ${roleNames(tx)} from given_role g join service_role r on r.id = g.role_id
          where g.person_id = a.person_id and g.service_id = a.service_id
        ) || case a.role when 'ADMIN' then ' when a member' else '' end,
        '') as standing,
      coalesce(a.works_in_group_id, own.id) as "defaultTenancyGroup"
    from service_access a
    join tenancy_group own on own.person_id = a.person_id
    where (${id}::uuid is null or a.id = ${id}) and (${person}::uuid is null or a.person_id = ${person})
      and (${service}::uuid is null or a.service_id = ${service}) and a.position > ${after}
    order by a.position limit ${limit}`;
}

export async function findGivenRoles(tx: Tx, { id = null, person = null, after = '0', limit = 1 }: Filter<{ person: string }>) {
  return tx<Row[]>`
    select id, position, person_id as person, role_id as role from given_role
    where (${id}::uuid is null or id = ${id}) and (${person}::uuid is null or person_id = ${person}) and position > ${after}
    order by position limit ${limit}`;
}

/**
 * @spec(entities.invite.lifecycles.status.transitions.lapse)
 * @spec(entities.invite.definitions.services-opened)
 */
export async function findInvites(tx: Tx, { id = null, status = null, after = '0', limit = 1 }: Filter<{ status: string }>) {
  return tx<Row[]>`
    select * from (
      select id, position, intended_for as "intendedFor", way_in as "wayIn", tenancy_group_id as "tenancyGroup",
        case when status = 'WAITING' and lapses_at <= now() then 'LAPSED' else status end as status,
        array(select s.id from invited_service s where s.invite_id = invite.id order by s.position) as services,
        created_at as "madeAt", lapses_at as "lapsesAt",
        used_by_person_id as "usedBy", used_at as "usedAt"
      from invite
    ) i
    where (${id}::uuid is null or id = ${id}) and (${status}::text is null or status = ${status}) and position > ${after}
    order by position limit ${limit}`;
}

/**
 * @spec(entities.invited-service.properties.standing)
 * @spec(entities.invited-service.definitions.other-roles)
 */
export async function findInvitedServices(
  tx: Tx,
  { id = null, invite = null, service = null, after = '0', limit = 1 }: Filter<{ invite: string; service: string }>,
) {
  return tx<Row[]>`
    select i.id, i.position, i.invite_id as invite, i.service_id as service, i.role,
      lower(i.role) || coalesce(', also ' || (select ${roleNames(tx)} from service_role r where r.id = any (i.other_role_ids)), '') as standing,
      array(select r.id from service_role r where r.id = any (i.other_role_ids) order by r.name collate "C") as "otherRoles"
    from invited_service i
    where (${id}::uuid is null or i.id = ${id}) and (${invite}::uuid is null or i.invite_id = ${invite})
      and (${service}::uuid is null or i.service_id = ${service}) and i.position > ${after}
    order by i.position limit ${limit}`;
}

/** @spec(entities.account-code.lifecycles.status.transitions.lapse) */
export async function findAccountCodes(
  tx: Tx,
  { id = null, person = null, status = null, after = '0', limit = 1 }: Filter<{ person: string; status: string }>,
) {
  return tx<Row[]>`
    select * from (
      select id, position, person_id as person, created_at as "madeAt", lapses_at as "lapsesAt",
        case when status = 'WAITING' and lapses_at <= now() then 'LAPSED' else status end as status
      from account_code
    ) c
    where (${id}::uuid is null or id = ${id}) and (${person}::uuid is null or person = ${person})
      and (${status}::text is null or status = ${status}) and position > ${after}
    order by position limit ${limit}`;
}

/** Whose an address is, removed people included. */
export async function holderOf(tx: Tx, address: string): Promise<string | undefined> {
  const [holder] = await tx<{ personId: string }[]>`
    select person_id as "personId" from person_address where address = ${address} and status = 'HELD'`;
  return holder?.personId;
}

/** The invite that waits for an address. */
export async function inviteWaitingFor(tx: Tx, address: string): Promise<string | undefined> {
  const [invite] = await tx<{ id: string }[]>`
    select id from invite where way_in = 'ADDRESS' and intended_for = ${address} and status = 'WAITING' and lapses_at > now()`;
  return invite?.id;
}
