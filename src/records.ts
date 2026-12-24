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

export async function findGroups(tx: Tx, { id = null, after = '0', limit = 1 }: Range) {
  return tx<Row[]>`
    select id, position, name from tenancy_group
    where (${id}::uuid is null or id = ${id}) and position > ${after}
    order by position limit ${limit}`;
}

export async function findServices(tx: Tx, { id = null, after = '0', limit = 1 }: Range) {
  return tx<Row[]>`
    select id, position, name, audience from service
    where (${id}::uuid is null or id = ${id}) and position > ${after}
    order by position limit ${limit}`;
}

/** @spec(entities.person.definitions.addresses) */
export async function findPeople(
  tx: Tx,
  { id = null, invitedByPerson = null, after = '0', limit = 1 }: Filter<{ invitedByPerson: string }>,
) {
  return tx<Row[]>`
    select p.id, p.position, p.name, p.default_tenancy_group_id as "defaultTenancyGroup",
      p.invited_by_person_id as "invitedByPerson", p.invite_id as invite, p.created_at as "joinedAt",
      array(select a.address from person_address a where a.person_id = p.id order by a.id) as addresses
    from person p
    where (${id}::uuid is null or p.id = ${id})
      and (${invitedByPerson}::uuid is null or p.invited_by_person_id = ${invitedByPerson})
      and p.position > ${after}
    order by p.position limit ${limit}`;
}

/**
 * The provider is what comes before the first `|` of a subject. One without a `|` might be anything, so none is shown for it.
 *
 * @spec(entities.sign-in-method.properties.provider)
 */
export const providerOf = (subject: string): string | null => /^([^|]+)\|/.exec(subject)?.[1] ?? null;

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
  { id = null, person = null, tenancyGroup = null, after = '0', limit = 1 }: Filter<{ person: string; tenancyGroup: string }>,
) {
  return tx<Row[]>`
    select id, position, person_id as person, tenancy_group_id as "tenancyGroup" from membership
    where (${id}::uuid is null or id = ${id}) and (${person}::uuid is null or person_id = ${person})
      and (${tenancyGroup}::uuid is null or tenancy_group_id = ${tenancyGroup}) and position > ${after}
    order by position limit ${limit}`;
}

export async function findAccesses(
  tx: Tx,
  { id = null, person = null, service = null, after = '0', limit = 1 }: Filter<{ person: string; service: string }>,
) {
  return tx<Row[]>`
    select id, position, person_id as person, service_id as service, role from service_access
    where (${id}::uuid is null or id = ${id}) and (${person}::uuid is null or person_id = ${person})
      and (${service}::uuid is null or service_id = ${service}) and position > ${after}
    order by position limit ${limit}`;
}

/**
 * @spec(entities.invite.definitions.services-opened)
 * @spec(entities.invite.definitions.services-as-admin)
 * @spec(entities.invite.lifecycles.status.transitions.lapse)
 */
export async function findInvites(tx: Tx, { id = null, status = null, after = '0', limit = 1 }: Filter<{ status: string }>) {
  return tx<Row[]>`
    select * from (
      select id, position, intended_for as "intendedFor", way_in as "wayIn", tenancy_group_id as "tenancyGroup", new_person_id as "personId",
        case when status = 'WAITING' and lapses_at <= now() then 'LAPSED' else status end as status,
        array(select s.service_id from invite_service s where s.invite_id = invite.id order by s.id) as services,
        array(select s.service_id from invite_service s where s.invite_id = invite.id and s.role = 'ADMIN' order by s.id) as "adminServices",
        created_at as "madeAt", lapses_at as "lapsesAt",
        used_by_person_id as "usedBy", used_at as "usedAt"
      from invite
    ) i
    where (${id}::uuid is null or id = ${id}) and (${status}::text is null or status = ${status}) and position > ${after}
    order by position limit ${limit}`;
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
