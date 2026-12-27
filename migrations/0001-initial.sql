-- Every row is in the one "directory" tenant that this service's own callers
-- have, and tenant_id is that tenant everywhere. The tenant ID and the user ID
-- that the other services use are plain values here: service_tenant_id of a
-- tenancy group and user_id of a person. The README says more.
--
-- `position` is where a row comes in the order rows were made. `version` is
-- counted up by the database with every change, and the command runner refuses
-- an edit that was based on another one.

-- An index entry holds at most 2704 bytes. An issuer and a subject can be 1500
-- each, so the unique indexes below have the SHA-256 of each, one by one, and
-- two pairs never look the same. An audience, an address or a label fits as it is.
-- Immutable, though convert_to isn't marked so: UTF8 here never means anything else.
create function text_hash(value text) returns bytea language sql immutable strict parallel safe
  return sha256(convert_to(value, 'UTF8'));

-- @spec(entities.service)
create table service (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  name text not null check (char_length(name) between 1 and 64),
  audience text not null check (char_length(audience) between 1 and 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.service.identity)
  constraint service_same_audience unique (tenant_id, audience)
);

-- @spec(entities.service-role)
create table service_role (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  service_id uuid not null,
  -- @spec(entities.service-role.properties.name)
  name text not null check (name ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$' and name <> 'CHAT'),
  -- Whether it was in the last list of roles the Action gave for the service.
  -- @spec(entities.service-role.properties.declared)
  declared boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.service-role.identity)
  constraint service_role_same unique (tenant_id, service_id, name),
  -- What given_role refers to, so that a role is given only in its own service.
  unique (tenant_id, service_id, id),
  foreign key (tenant_id, service_id) references service (tenant_id, id)
);

-- @spec(entities.invite)
create table invite (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  -- @spec(entities.invite.properties.way-in)
  way_in text not null check (way_in in ('ADDRESS', 'CODE')),
  -- The address, as comparedAddress in the code gives it, or the owner's label for who gets the code.
  intended_for text not null check (char_length(intended_for) between 1 and 254),
  -- @spec(entities.invite.rules.code-kept-as-hash)
  code_hash bytea check (octet_length(code_hash) = 32),
  -- SHA-256 of the sorted IDs of the services it opens, which tells two codes for the same services.
  -- refuse_other_services holds it to the rows of invited_service.
  services_hash bytea not null check (octet_length(services_hash) = 32),
  -- Somebody's tenancy group that its person is put in besides their own. Null when it names none.
  -- @spec(entities.invite.properties.tenancy-group)
  tenancy_group_id uuid,
  -- Whom it let in, and when. The person may be made in the same transaction, after this is written.
  used_by_person_id uuid,
  used_at timestamptz,
  -- @spec(entities.invite.properties.lapses-at)
  lapses_at timestamptz not null,
  -- A waiting row past lapses_at has lapsed too, whether or not this says so yet.
  -- @spec(entities.invite.lifecycles.status)
  -- @spec(entities.invite.lifecycles.status.transitions.lapse)
  status text not null default 'WAITING' check (status in ('WAITING', 'USED', 'WITHDRAWN', 'LAPSED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  unique (tenant_id, code_hash),
  check ((way_in = 'CODE') = (code_hash is not null)),
  check ((status = 'USED') = (used_by_person_id is not null)),
  check ((status = 'USED') = (used_at is not null))
);
-- @spec(entities.invite.identity)
create unique index invite_same_address on invite (tenant_id, intended_for)
  where way_in = 'ADDRESS' and status = 'WAITING';
-- @spec(entities.invite.identity)
create unique index invite_same_code on invite (tenant_id, intended_for, services_hash)
  where way_in = 'CODE' and status = 'WAITING';
create index invite_group on invite (tenant_id, tenancy_group_id);

-- @spec(entities.invited-service)
create table invited_service (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  invite_id uuid not null,
  service_id uuid not null,
  -- @spec(entities.invited-service.properties.role)
  role text not null default 'MEMBER' check (role in ('ADMIN', 'MEMBER')),
  -- Rows of service_role. A list, because it is kept as it is from the start, like the rest of the row.
  -- refuse_other_roles holds it to roles of this service.
  -- @spec(entities.invited-service.definitions.other-roles)
  other_role_ids uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.invited-service.rules.roles-from-the-list)
  check (role = 'MEMBER' or other_role_ids = '{}'),
  -- @spec(entities.invited-service.identity)
  constraint invited_service_same unique (tenant_id, invite_id, service_id),
  foreign key (tenant_id, invite_id) references invite (tenant_id, id),
  foreign key (tenant_id, service_id) references service (tenant_id, id)
);
create index invited_service_service on invited_service (tenant_id, service_id);

-- @spec(entities.person)
create table person (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  version integer not null default 1,
  -- What tokens and services know them by.
  -- @spec(entities.person.properties.user-id)
  user_id uuid not null,
  name text not null check (char_length(name) between 1 and 254),
  -- @spec(entities.person.lifecycles.status)
  status text not null default 'LET_IN' check (status in ('LET_IN', 'REMOVED')),
  invite_id uuid not null,
  -- Null when the owner invited them directly, which is everyone while only the owner makes invites.
  -- @spec(entities.person.properties.invited-by-person)
  invited_by_person_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.person.rules.own-id)
  constraint person_same_user_id unique (tenant_id, user_id),
  -- What service_access refers to.
  unique (tenant_id, id, status),
  foreign key (tenant_id, invite_id) references invite (tenant_id, id),
  foreign key (tenant_id, invited_by_person_id) references person (tenant_id, id)
);
create index person_invite on person (tenant_id, invite_id);
create index person_invited_by on person (tenant_id, invited_by_person_id);
-- @spec(entities.invite)
alter table invite add foreign key (tenant_id, used_by_person_id) references person (tenant_id, id)
  deferrable initially deferred;

-- @spec(entities.tenancy-group)
create table tenancy_group (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  version integer not null default 1,
  person_id uuid not null,
  -- What tokens and services know it by. Never the tenant this service itself works in.
  -- @spec(entities.tenancy-group.properties.tenant-id)
  -- @spec(entities.tenancy-group.rules.chosen-id)
  service_tenant_id uuid not null check (service_tenant_id <> tenant_id),
  -- The whole format of a name is checked by the code that saves it.
  name text not null check (char_length(name) between 1 and 40),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.tenancy-group.identity)
  constraint tenancy_group_one_each unique (tenant_id, person_id),
  -- @spec(entities.tenancy-group.rules.chosen-id)
  constraint tenancy_group_same_tenant_id unique (tenant_id, service_tenant_id),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);
-- With the one above, neither is there without the other. The two are made in one transaction.
-- @spec(entities.tenancy-group.rules.made-with-its-person)
alter table person add foreign key (tenant_id, id) references tenancy_group (tenant_id, person_id)
  deferrable initially deferred;
-- @spec(entities.invite.properties.tenancy-group)
alter table invite add foreign key (tenant_id, tenancy_group_id) references tenancy_group (tenant_id, id);

-- @spec(entities.sign-in-method)
create table sign_in_method (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  person_id uuid not null,
  issuer text not null check (char_length(issuer) between 1 and 500),
  subject text not null check (char_length(subject) between 1 and 500),
  -- The last verified one it brought. Information only: person_address says whose an address is.
  verified_address text not null check (char_length(verified_address) between 1 and 254),
  -- @spec(entities.sign-in-method.lifecycles.status)
  status text not null default 'ACTIVE' check (status in ('ACTIVE', 'ENDED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);
-- An ended one counts too, so a sign-in is one person's for good.
-- @spec(entities.sign-in-method.identity)
-- @spec(entities.person.identity)
create unique index sign_in_method_same_sign_in on sign_in_method (tenant_id, text_hash(issuer), text_hash(subject));
-- Finds a sign-in: the queries compare the subject itself, not its hash.
create index sign_in_method_subject on sign_in_method (tenant_id, subject);
create index sign_in_method_person on sign_in_method (tenant_id, person_id);

-- @spec(entities.person-address)
create table person_address (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  person_id uuid not null,
  -- As comparedAddress in the code gives it, like invite.intended_for.
  address text not null check (char_length(address) between 3 and 254),
  -- @spec(entities.person-address.lifecycles.status)
  status text not null default 'HELD' check (status in ('HELD', 'LET_GO')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);
-- @spec(entities.person-address.identity)
create unique index person_address_one_holder on person_address (tenant_id, address) where status = 'HELD';
create index person_address_person on person_address (tenant_id, person_id, address);

-- @spec(entities.address-verification)
create table address_verification (
  tenant_id uuid not null,
  id uuid not null,
  issuer text not null check (char_length(issuer) between 1 and 500),
  subject text not null check (char_length(subject) between 1 and 500),
  address text not null check (char_length(address) between 3 and 254),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id)
);
-- @spec(entities.address-verification.identity)
create unique index address_verification_same on address_verification (tenant_id, text_hash(issuer), text_hash(subject), address);
create index address_verification_address on address_verification (tenant_id, address);

-- @spec(entities.account-code)
create table account_code (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  person_id uuid not null,
  -- @spec(entities.account-code.rules.kept-as-hash)
  code_hash bytea not null check (octet_length(code_hash) = 32),
  lapses_at timestamptz not null default now() + interval '1 day',
  -- As in invite.
  -- @spec(entities.account-code.lifecycles.status)
  -- @spec(entities.account-code.lifecycles.status.transitions.lapse)
  status text not null default 'WAITING' check (status in ('WAITING', 'USED', 'WITHDRAWN', 'LAPSED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  unique (tenant_id, code_hash),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);
-- @spec(entities.account-code.identity)
create unique index account_code_one_waiting on account_code (tenant_id, person_id) where status = 'WAITING';

-- @spec(entities.service-access)
create table service_access (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  version integer not null default 1,
  person_id uuid not null,
  -- Always this, so that nobody is removed and may still use a service.
  -- @spec(entities.person.lifecycles.status)
  person_status text not null default 'LET_IN' check (person_status = 'LET_IN'),
  service_id uuid not null,
  -- @spec(entities.service-access.properties.role)
  role text not null default 'MEMBER' check (role in ('ADMIN', 'MEMBER')),
  -- Somebody else's tenancy group that they work in there. Null means their own.
  -- @spec(entities.service-access.properties.default-tenancy-group)
  works_in_group_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.service-access.identity)
  unique (tenant_id, person_id, service_id),
  foreign key (tenant_id, person_id, person_status) references person (tenant_id, id, status),
  foreign key (tenant_id, service_id) references service (tenant_id, id)
);
create index service_access_service on service_access (tenant_id, service_id);

-- A person's place in somebody else's tenancy group, for one service. It goes with their access to that service.
-- @spec(entities.membership)
create table membership (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  person_id uuid not null,
  tenancy_group_id uuid not null,
  service_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.membership.identity)
  unique (tenant_id, person_id, service_id, tenancy_group_id),
  foreign key (tenant_id, tenancy_group_id) references tenancy_group (tenant_id, id),
  -- @spec(entities.membership.rules.only-where-allowed)
  foreign key (tenant_id, person_id, service_id) references service_access (tenant_id, person_id, service_id) on delete cascade
);
create index membership_group on membership (tenant_id, tenancy_group_id);
create index membership_service on membership (tenant_id, service_id);
-- Taken out of the group they work in, they work in their own at the same moment.
-- @spec(entities.service-access.rules.works-where-they-are)
alter table service_access add foreign key (tenant_id, person_id, service_id, works_in_group_id)
  references membership (tenant_id, person_id, service_id, tenancy_group_id) on delete set null (works_in_group_id);

-- @spec(entities.given-role)
create table given_role (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  person_id uuid not null,
  service_id uuid not null,
  role_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.given-role.identity)
  unique (tenant_id, person_id, role_id),
  foreign key (tenant_id, service_id, role_id) references service_role (tenant_id, service_id, id),
  -- @spec(entities.given-role.rules.ends-with-access)
  foreign key (tenant_id, person_id, service_id) references service_access (tenant_id, person_id, service_id) on delete cascade
);
create index given_role_access on given_role (tenant_id, person_id, service_id);

-- What must never be lost is held here, so that no operation can lose it by
-- mistake. The service's login doesn't own the tables, so it can't switch
-- these triggers off.
-- @spec(entities.person.rules.invitation-kept)
-- @spec(entities.invite.rules.kept)
create function refuse_loss() returns trigger language plpgsql as $$
begin
  raise exception 'This row of % is kept as it is.', tg_table_name using errcode = 'restrict_violation';
end
$$;

-- Its arguments are the columns that may change.
create function allow_changes_only_to() returns trigger language plpgsql as $$
begin
  if (to_jsonb(old) - tg_argv::text[]) is distinct from (to_jsonb(new) - tg_argv::text[]) then
    raise exception 'Only these columns of % may change: %.', tg_table_name, array_to_string(tg_argv, ', ')
      using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

-- Run at the end of the transaction, once an invite and the services it opens are all there.
-- @spec(entities.invited-service.rules.at-least-one)
create function refuse_other_services() returns trigger language plpgsql as $$
declare
  changed uuid;
begin
  if tg_table_name = 'invite' then changed := new.id; else changed := new.invite_id; end if;
  if (select services_hash from invite where id = changed) is distinct from
     (select sha256(convert_to(string_agg(service_id::text, ',' order by service_id), 'UTF8'))
      from invited_service where invite_id = changed) then
    raise exception 'An invite opens at least one service, all of them named when it is made.' using errcode = 'restrict_violation';
  end if;
  return null;
end
$$;

-- @spec(entities.invited-service.rules.roles-from-the-list)
create function refuse_other_roles() returns trigger language plpgsql as $$
begin
  if (select count(*) from service_role where service_id = new.service_id and id = any (new.other_role_ids)) <> cardinality(new.other_role_ids) then
    raise exception 'An invite gives each role once, and only roles of the service it opens.' using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

-- @spec(entities.membership.rules.never-their-own)
create function refuse_own_group() returns trigger language plpgsql as $$
begin
  if exists (select from tenancy_group g where g.id = new.tenancy_group_id and g.person_id = new.person_id) then
    raise exception 'Everyone is in their own tenancy group without a membership.' using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

-- @spec(entities.person-address.rules.let-go-when-removed)
create function refuse_letting_go_unless_removed() returns trigger language plpgsql as $$
begin
  if exists (select from person p where p.id = old.person_id and p.status <> 'REMOVED') then
    raise exception 'The person of this address is not removed.' using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;

-- A verification goes only with an address that was let go of from the person whose sign-in it is for.
-- @spec(entities.address-verification)
create function refuse_loss_unless_let_go() returns trigger language plpgsql as $$
begin
  if not exists (
    select from sign_in_method m
    join person_address a on a.person_id = m.person_id
    where m.issuer = old.issuer and m.subject = old.subject and a.address = old.address and a.status = 'LET_GO'
  ) then
    raise exception 'This row of % is kept as it is.', tg_table_name using errcode = 'restrict_violation';
  end if;
  return old;
end
$$;

-- @spec(entities.tenancy-group.rules.made-with-its-person)
create trigger kept_rows before delete on tenancy_group for each row execute function refuse_loss();
-- @spec(entities.tenancy-group.rules.made-with-its-person)
create trigger kept_table before truncate on tenancy_group for each statement execute function refuse_loss();
-- @spec(entities.tenancy-group)
create trigger kept_columns before update on tenancy_group
  for each row execute function allow_changes_only_to('name', 'service_tenant_id', 'updated_at');

-- @spec(entities.service)
create trigger kept_rows before delete on service for each row execute function refuse_loss();
-- @spec(entities.service)
create trigger kept_table before truncate on service for each statement execute function refuse_loss();
-- @spec(entities.service)
create trigger kept_columns before update on service
  for each row execute function allow_changes_only_to('name', 'updated_at');

-- @spec(entities.service-role)
create trigger kept_rows before delete on service_role for each row execute function refuse_loss();
-- @spec(entities.service-role)
create trigger kept_table before truncate on service_role for each statement execute function refuse_loss();
-- @spec(entities.service-role)
create trigger kept_columns before update on service_role
  for each row execute function allow_changes_only_to('declared', 'updated_at');

-- @spec(entities.person.rules.invitation-kept)
create trigger kept_rows before delete on person for each row execute function refuse_loss();
-- @spec(entities.person.rules.invitation-kept)
create trigger kept_table before truncate on person for each statement execute function refuse_loss();
-- @spec(entities.person.rules.invitation-kept)
create trigger kept_columns before update on person
  for each row execute function allow_changes_only_to('name', 'user_id', 'status', 'updated_at');

-- @spec(entities.invite.rules.kept)
create trigger kept_rows before delete on invite for each row execute function refuse_loss();
-- @spec(entities.invite.rules.kept)
create trigger kept_table before truncate on invite for each statement execute function refuse_loss();
-- @spec(entities.invite.rules.kept)
create trigger kept_columns before update on invite
  for each row execute function allow_changes_only_to('used_by_person_id', 'used_at', 'status', 'updated_at');
-- @spec(entities.invite.rules.kept)
create trigger kept_ended before update on invite
  for each row when (old.status <> 'WAITING') execute function refuse_loss();

-- @spec(entities.invited-service.rules.at-least-one)
create constraint trigger same_services after insert on invite
  deferrable initially deferred for each row execute function refuse_other_services();
-- @spec(entities.invited-service.rules.at-least-one)
create constraint trigger same_services after insert on invited_service
  deferrable initially deferred for each row execute function refuse_other_services();
-- @spec(entities.invited-service.rules.at-least-one)
create trigger kept_rows before delete on invited_service for each row execute function refuse_loss();
-- @spec(entities.invited-service.rules.at-least-one)
create trigger kept_table before truncate on invited_service for each statement execute function refuse_loss();
-- @spec(entities.invited-service.rules.at-least-one)
create trigger kept_columns before update on invited_service for each row execute function refuse_loss();
-- @spec(entities.invited-service.rules.roles-from-the-list)
create trigger own_roles before insert on invited_service for each row execute function refuse_other_roles();

-- @spec(entities.sign-in-method.identity)
create trigger kept_rows before delete on sign_in_method for each row execute function refuse_loss();
-- @spec(entities.sign-in-method.identity)
create trigger kept_table before truncate on sign_in_method for each statement execute function refuse_loss();
-- @spec(entities.sign-in-method.identity)
create trigger kept_columns before update on sign_in_method
  for each row execute function allow_changes_only_to('verified_address', 'status', 'updated_at');
-- @spec(entities.sign-in-method.lifecycles.status)
create trigger kept_ended before update on sign_in_method
  for each row when (old.status <> 'ACTIVE') execute function refuse_loss();

-- @spec(entities.person-address.rules.stays)
create trigger kept_rows before delete on person_address for each row execute function refuse_loss();
-- @spec(entities.person-address.rules.stays)
create trigger kept_table before truncate on person_address for each statement execute function refuse_loss();
-- @spec(entities.person-address.rules.stays)
create trigger kept_columns before update on person_address
  for each row execute function allow_changes_only_to('status', 'updated_at');
-- @spec(entities.person-address.lifecycles.status)
create trigger kept_ended before update on person_address
  for each row when (old.status <> 'HELD') execute function refuse_loss();
-- @spec(entities.person-address.rules.let-go-when-removed)
create trigger only_when_removed before update on person_address
  for each row when (new.status = 'LET_GO') execute function refuse_letting_go_unless_removed();

-- @spec(entities.address-verification)
create trigger kept_rows before delete on address_verification for each row execute function refuse_loss_unless_let_go();
-- @spec(entities.address-verification)
create trigger kept_table before truncate on address_verification for each statement execute function refuse_loss();
-- @spec(entities.address-verification)
create trigger kept_columns before update on address_verification for each row execute function refuse_loss();

-- @spec(entities.account-code)
create trigger kept_rows before delete on account_code for each row execute function refuse_loss();
-- @spec(entities.account-code)
create trigger kept_table before truncate on account_code for each statement execute function refuse_loss();
-- @spec(entities.account-code)
create trigger kept_columns before update on account_code
  for each row execute function allow_changes_only_to('status', 'updated_at');
-- @spec(entities.account-code.lifecycles.status)
create trigger kept_ended before update on account_code
  for each row when (old.status <> 'WAITING') execute function refuse_loss();

-- @spec(entities.service-access)
create trigger kept_columns before update on service_access
  for each row execute function allow_changes_only_to('role', 'works_in_group_id', 'updated_at');
-- @spec(entities.membership)
create trigger kept_columns before update on membership for each row execute function refuse_loss();
-- @spec(entities.membership.rules.never-their-own)
create trigger never_their_own before insert on membership for each row execute function refuse_own_group();
-- @spec(entities.given-role)
create trigger kept_columns before update on given_role for each row execute function refuse_loss();

create function set_updated_at() returns trigger language plpgsql as $$
begin
  -- Always later than the last change, also when the clock has been set back since.
  new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 microsecond');
  return new;
end
$$;

create trigger updated_at before update on tenancy_group
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on service_role
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on service
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on person
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on invite
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on invited_service
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on sign_in_method
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on person_address
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on address_verification
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on account_code
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on service_access
  for each row when (old.* is distinct from new.*) execute function set_updated_at();

create function count_version() returns trigger language plpgsql as $$
begin
  new.version := old.version + 1;
  return new;
end
$$;

-- After kept_columns, which lets no statement set a version itself: triggers run in the order of their names.
create trigger version before update on tenancy_group
  for each row when (old.* is distinct from new.*) execute function count_version();
create trigger version before update on person
  for each row when (old.* is distinct from new.*) execute function count_version();
create trigger version before update on service_access
  for each row when (old.* is distinct from new.*) execute function count_version();

alter table tenancy_group enable row level security;
alter table tenancy_group force row level security;
create policy tenant_wall on tenancy_group as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on tenancy_group using (true);

alter table service enable row level security;
alter table service force row level security;
create policy tenant_wall on service as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on service using (true);

alter table invite enable row level security;
alter table invite force row level security;
create policy tenant_wall on invite as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on invite using (true);

alter table invited_service enable row level security;
alter table invited_service force row level security;
create policy tenant_wall on invited_service as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on invited_service using (true);

alter table person enable row level security;
alter table person force row level security;
create policy tenant_wall on person as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on person using (true);

alter table sign_in_method enable row level security;
alter table sign_in_method force row level security;
create policy tenant_wall on sign_in_method as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on sign_in_method using (true);

alter table person_address enable row level security;
alter table person_address force row level security;
create policy tenant_wall on person_address as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on person_address using (true);

alter table address_verification enable row level security;
alter table address_verification force row level security;
create policy tenant_wall on address_verification as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on address_verification using (true);

alter table account_code enable row level security;
alter table account_code force row level security;
create policy tenant_wall on account_code as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on account_code using (true);

alter table membership enable row level security;
alter table membership force row level security;
create policy tenant_wall on membership as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on membership using (true);

alter table service_access enable row level security;
alter table service_access force row level security;
create policy tenant_wall on service_access as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on service_access using (true);

alter table service_role enable row level security;
alter table service_role force row level security;
create policy tenant_wall on service_role as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on service_role using (true);

alter table given_role enable row level security;
alter table given_role force row level security;
create policy tenant_wall on given_role as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on given_role using (true);
