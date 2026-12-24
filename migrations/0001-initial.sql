-- Every row is in the one "directory" tenant that this service's own callers
-- have, and tenant_id is that tenant everywhere. A tenancy_group_id is a
-- plain value here: the tenant ID that the other services use. The README
-- says more. `position` is where a row comes in the order rows were made.

-- @spec(entities.tenancy-group)
create table tenancy_group (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  -- The whole format of a name is checked by the code that saves it.
  name text not null check (char_length(name) between 1 and 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position)
);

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

-- @spec(entities.invite)
create table invite (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  -- @spec(entities.invite.properties.way-in)
  way_in text not null check (way_in in ('ADDRESS', 'CODE')),
  -- The awaited address, as comparedAddress in the code gives it, or the maker's words for who gets the code.
  intended_for text not null check (char_length(intended_for) between 1 and 254),
  -- @spec(entities.invite.rules.code-kept-as-hash)
  code_hash bytea check (octet_length(code_hash) = 32),
  tenancy_group_id uuid not null,
  -- The ID that the person it makes gets, when the owner chose one.
  new_person_id uuid,
  -- Whom it let in, and when. The person may be made in the same transaction, after this is written.
  used_by_person_id uuid,
  used_at timestamptz,
  lapses_at timestamptz not null default now() + interval '30 days',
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
  check ((status = 'USED') = (used_at is not null)),
  foreign key (tenant_id, tenancy_group_id) references tenancy_group (tenant_id, id)
);
-- @spec(entities.invite.identity)
create unique index invite_same_address on invite (tenant_id, intended_for)
  where way_in = 'ADDRESS' and status = 'WAITING';
-- @spec(entities.person.rules.own-id)
create unique index invite_same_new_person on invite (tenant_id, new_person_id) where status = 'WAITING';

-- @spec(entities.invite.definitions.services-opened)
create table invite_service (
  tenant_id uuid not null,
  id uuid not null,
  invite_id uuid not null,
  service_id uuid not null,
  -- @spec(entities.invite.definitions.services-as-admin)
  role text not null check (role in ('ADMIN', 'MEMBER')),
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, invite_id, service_id),
  foreign key (tenant_id, invite_id) references invite (tenant_id, id),
  foreign key (tenant_id, service_id) references service (tenant_id, id)
);

-- @spec(entities.person)
create table person (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  name text not null check (char_length(name) between 1 and 254),
  default_tenancy_group_id uuid,
  invite_id uuid not null,
  -- Null when the owner invited them directly, which is everyone while only the owner makes invites.
  -- @spec(entities.person.properties.invited-by-person)
  invited_by_person_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  foreign key (tenant_id, invite_id) references invite (tenant_id, id),
  foreign key (tenant_id, invited_by_person_id) references person (tenant_id, id)
);
create index person_invite on person (tenant_id, invite_id);
create index person_invited_by on person (tenant_id, invited_by_person_id);
alter table invite add foreign key (tenant_id, used_by_person_id) references person (tenant_id, id)
  deferrable initially deferred;

-- @spec(entities.sign-in-method)
create table sign_in_method (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  person_id uuid not null,
  issuer text not null check (char_length(issuer) between 1 and 500),
  subject text not null check (char_length(subject) between 1 and 500),
  -- The last one the provider vouched for. Information only: person_address says whose an address is.
  verified_address text not null check (char_length(verified_address) <= 254),
  -- @spec(entities.sign-in-method.lifecycles.status)
  status text not null default 'ACTIVE' check (status in ('ACTIVE', 'ENDED', 'RELEASED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  unique (tenant_id, person_id, id),
  foreign key (tenant_id, person_id) references person (tenant_id, id)
);

-- @spec(entities.sign-in-method.identity)
create unique index sign_in_method_same_sign_in on sign_in_method (tenant_id, issuer, subject) where status <> 'RELEASED';
create index sign_in_method_person on sign_in_method (tenant_id, person_id);

-- @spec(entities.person.definitions.addresses)
create table person_address (
  tenant_id uuid not null,
  id uuid not null,
  -- As comparedAddress in the code gives it, like invite.intended_for.
  address text not null check (char_length(address) <= 254),
  person_id uuid not null,
  -- The way to sign in that brought it first.
  sign_in_method_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  -- @spec(entities.person.rules.own-addresses)
  constraint person_address_one_person unique (tenant_id, address),
  foreign key (tenant_id, person_id, sign_in_method_id) references sign_in_method (tenant_id, person_id, id)
);
create index person_address_person on person_address (tenant_id, person_id);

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

-- @spec(entities.membership)
create table membership (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  person_id uuid not null,
  tenancy_group_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.membership.identity)
  unique (tenant_id, person_id, tenancy_group_id),
  foreign key (tenant_id, person_id) references person (tenant_id, id),
  foreign key (tenant_id, tenancy_group_id) references tenancy_group (tenant_id, id)
);
create index membership_group on membership (tenant_id, tenancy_group_id);
-- @spec(entities.person.rules.default-is-own)
alter table person add foreign key (tenant_id, id, default_tenancy_group_id)
  references membership (tenant_id, person_id, tenancy_group_id);

-- @spec(entities.service-access)
create table service_access (
  tenant_id uuid not null,
  id uuid not null,
  position bigint generated always as identity,
  person_id uuid not null,
  service_id uuid not null,
  -- @spec(entities.service-access.properties.role)
  role text not null check (role in ('ADMIN', 'MEMBER')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, position),
  -- @spec(entities.service-access.identity)
  unique (tenant_id, person_id, service_id),
  foreign key (tenant_id, person_id) references person (tenant_id, id),
  foreign key (tenant_id, service_id) references service (tenant_id, id)
);
create index service_access_service on service_access (tenant_id, service_id);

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

-- An address is let go only once a released way to sign in brought it and none that is still the person's does.
-- @spec(entities.person.rules.own-addresses)
create function refuse_loss_unless_released() returns trigger language plpgsql as $$
begin
  if exists (
    select from sign_in_method m
    where m.person_id = old.person_id and m.status <> 'RELEASED'
      and (m.id = old.sign_in_method_id or m.verified_address = old.address)
  ) then
    raise exception 'This row of % is kept as it is.', tg_table_name using errcode = 'restrict_violation';
  end if;
  return old;
end
$$;

create function set_updated_at() returns trigger language plpgsql as $$
begin
  -- Always later than the last change, also when the clock has been set back since.
  new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 microsecond');
  return new;
end
$$;

create trigger kept_rows before delete on person for each row execute function refuse_loss();
create trigger kept_table before truncate on person for each statement execute function refuse_loss();
create trigger kept_columns before update on person
  for each row execute function allow_changes_only_to('name', 'default_tenancy_group_id', 'updated_at');
create trigger kept_rows before delete on invite for each row execute function refuse_loss();
create trigger kept_table before truncate on invite for each statement execute function refuse_loss();
create trigger kept_columns before update on invite
  for each row execute function allow_changes_only_to('used_by_person_id', 'used_at', 'status', 'updated_at');
create trigger kept_rows before delete on invite_service for each row execute function refuse_loss();
create trigger kept_table before truncate on invite_service for each statement execute function refuse_loss();
create trigger kept_columns before update on invite_service
  for each row execute function refuse_loss();
create trigger kept_rows before delete on sign_in_method for each row execute function refuse_loss();
create trigger kept_table before truncate on sign_in_method for each statement execute function refuse_loss();
create trigger kept_columns before update on sign_in_method
  for each row execute function allow_changes_only_to('verified_address', 'status', 'updated_at');
create trigger kept_rows before delete on person_address for each row execute function refuse_loss_unless_released();
create trigger kept_table before truncate on person_address for each statement execute function refuse_loss();
create trigger kept_columns before update on person_address
  for each row execute function refuse_loss();
create trigger kept_rows before delete on account_code for each row execute function refuse_loss();
create trigger kept_table before truncate on account_code for each statement execute function refuse_loss();
create trigger kept_columns before update on account_code
  for each row execute function allow_changes_only_to('status', 'updated_at');
-- An invite or an account code that has ended stays as it ended, and so does a released way to sign in.
create trigger kept_ended before update on invite
  for each row when (old.status <> 'WAITING') execute function refuse_loss();
create trigger kept_ended before update on account_code
  for each row when (old.status <> 'WAITING') execute function refuse_loss();
create trigger kept_ended before update on sign_in_method
  for each row when (old.status = 'RELEASED') execute function refuse_loss();

create trigger updated_at before update on tenancy_group
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on service
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on person
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on invite
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on sign_in_method
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on account_code
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on membership
  for each row when (old.* is distinct from new.*) execute function set_updated_at();
create trigger updated_at before update on service_access
  for each row when (old.* is distinct from new.*) execute function set_updated_at();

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

alter table invite_service enable row level security;
alter table invite_service force row level security;
create policy tenant_wall on invite_service as restrictive
  using (tenant_id = current_setting('app.tenant_id')::uuid);
create policy every_row_inside on invite_service using (true);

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
