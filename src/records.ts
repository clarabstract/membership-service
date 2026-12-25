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

export async function findPeople(
  tx: Tx,
  { id = null, invitedByPerson = null, after = '0', limit = 1 }: Filter<{ invitedByPerson: string }>,
) {
  return tx<Row[]>`
    select id, position, name, default_tenancy_group_id as "defaultTenancyGroup",
      invited_by_person_id as "invitedByPerson", invite_id as invite, created_at as "joinedAt"
    from person
    where (${id}::uuid is null or id = ${id})
      and (${invitedByPerson}::uuid is null or invited_by_person_id = ${invitedByPerson})
      and position > ${after}
    order by position limit ${limit}`;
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

export async function findMemberships(tx: Tx, { id = null, person = null, after = '0', limit = 1 }: Filter<{ person: string }>) {
  return tx<Row[]>`
    select id, position, person_id as person, tenancy_group_id as "tenancyGroup" from membership
    where (${id}::uuid is null or id = ${id}) and (${person}::uuid is null or person_id = ${person}) and position > ${after}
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
 * @spec(entities.invite.lifecycles.status.transitions.lapse)
 * @spec(entities.invite.definitions.services-opened)
 */
export async function findInvites(tx: Tx, { id = null, status = null, after = '0', limit = 1 }: Filter<{ status: string }>) {
  return tx<Row[]>`
    select * from (
      select id, position, intended_for as "intendedFor", way_in as "wayIn", new_person_id as "personId",
        case when status = 'WAITING' and lapses_at <= now() then 'LAPSED' else status end as status,
        array(select s.id from invited_service s where s.invite_id = invite.id order by s.position) as services,
        created_at as "madeAt", lapses_at as "lapsesAt",
        used_by_person_id as "usedBy", used_at as "usedAt"
      from invite
    ) i
    where (${id}::uuid is null or id = ${id}) and (${status}::text is null or status = ${status}) and position > ${after}
    order by position limit ${limit}`;
}

export async function findInvitedServices(
  tx: Tx,
  { id = null, invite = null, service = null, after = '0', limit = 1 }: Filter<{ invite: string; service: string }>,
) {
  return tx<Row[]>`
    select id, position, invite_id as invite, service_id as service, role from invited_service
    where (${id}::uuid is null or id = ${id}) and (${invite}::uuid is null or invite_id = ${invite})
      and (${service}::uuid is null or service_id = ${service}) and position > ${after}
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
