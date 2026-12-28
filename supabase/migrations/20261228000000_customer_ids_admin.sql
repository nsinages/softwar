-- =============================================================================
-- N-Signage — migration 7: customer IDs and the admin role
--
-- ADDITIVE ONLY: no table is dropped, no data is deleted. Re-runnable. The website version
-- before this one keeps working after it is applied, so apply it BEFORE deploying the new code.
--
--   users.role      'customer' (default) or 'admin'. Only the 'system' context can change it.
--   customer_ids    one permanent ID per customer (NS-XXXX-XXXX), created by an admin. It creates
--                   exactly one account and later identifies the customer when they forget the
--                   password. Kept readable because admins must be able to look it up again.
-- Every existing account gets its own ID here.
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- Admin role
-- ---------------------------------------------------------------------------
alter table nsignage.users add column if not exists role text not null default 'customer';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'users_role_check') then
    alter table nsignage.users add constraint users_role_check check (role in ('customer', 'admin'));
  end if;
end $$;

-- A customer may update their own row (users_self_update), but never what they are allowed to do
create or replace function nsignage.users_guard() returns trigger
  language plpgsql set search_path = nsignage, pg_catalog
  as $$
begin
  if nsignage.ctx() in ('user', 'device') and (
       new.role is distinct from old.role
    or new.disabled is distinct from old.disabled
    or new.account_status is distinct from old.account_status) then
    raise exception 'role and status can only be changed by staff' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists users_guard on nsignage.users;
create trigger users_guard before update on nsignage.users for each row execute function nsignage.users_guard();

-- ---------------------------------------------------------------------------
-- Customer IDs
-- ---------------------------------------------------------------------------
create table if not exists nsignage.customer_ids (
  id               uuid primary key default gen_random_uuid(),
  code             text not null unique check (code ~ '^NS-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$'),
  label            text check (char_length(label) <= 80),                              -- customer name typed by the admin
  created_by       uuid references nsignage.users(id) on delete set null,
  created_at       timestamptz not null default now(),
  user_id          uuid unique references nsignage.users(id) on delete set null,       -- the one account it created
  used_at          timestamptz,                                                        -- once set, never usable for sign-up again
  cancelled_at     timestamptz,
  reset_hash       text unique check (reset_hash ~ '^[a-f0-9]{64}$'),                  -- SHA-256 of a password-reset token
  reset_expires_at timestamptz,
  check (user_id is null or used_at is not null),
  check (used_at is null or cancelled_at is null)
);
comment on table nsignage.customer_ids is 'Permanent customer IDs: one ID creates one account.';

grant select, insert, update, delete on nsignage.customer_ids to nsignage_api;
revoke truncate, references, trigger on nsignage.customer_ids from nsignage_api;
alter table nsignage.customer_ids enable row level security;
-- only the 'system' context (sign-up, password reset, admin): customers cannot read the table
drop policy if exists system_all on nsignage.customer_ids;
create policy system_all on nsignage.customer_ids to nsignage_api
  using (nsignage.ctx() = 'system') with check (nsignage.ctx() = 'system');

do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on nsignage.customer_ids from %I', r);
    end if;
  end loop;
end $$;

-- Random code: 8 characters x 5 bits. gen_random_uuid() is cryptographically random; bytes 6-9 are
-- skipped because they hold the fixed version/variant bits. No 0/O or 1/I in the alphabet.
create or replace function nsignage.new_customer_code() returns text
  language plpgsql volatile set search_path = pg_catalog
  as $$
declare
  b bytea := uuid_send(gen_random_uuid());
  a constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  s text := '';
  i int;
begin
  foreach i in array array[0, 1, 2, 3, 4, 5, 10, 11] loop
    s := s || substr(a, (get_byte(b, i) & 31) + 1, 1);
  end loop;
  return 'NS-' || left(s, 4) || '-' || right(s, 4);
end $$;

-- Give an ID to every customer account that has none (accounts from before customer IDs).
-- Runs with the caller's rights, so it does nothing outside the 'system' context.
create or replace function nsignage.assign_missing_customer_ids() returns integer
  language plpgsql volatile set search_path = nsignage, pg_catalog
  as $$
declare n int;
begin
  insert into customer_ids (code, label, user_id, used_at, created_at)
  select new_customer_code(), u.display_name, u.id, u.created_at, u.created_at
  from users u
  where u.role = 'customer' and not exists (select 1 from customer_ids c where c.user_id = u.id)
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function nsignage.new_customer_code(), nsignage.assign_missing_customer_ids() from public;
grant execute on function nsignage.new_customer_code(), nsignage.assign_missing_customer_ids() to nsignage_api;

select nsignage.assign_missing_customer_ids();

insert into nsignage.schema_migrations (version) values ('20261228000000_customer_ids_admin') on conflict do nothing;

commit;
