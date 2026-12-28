-- =============================================================================
-- N-Signage — migration 8: customer IDs typed by the admin
--
-- No data is changed. Re-runnable. Website versions before this one keep working after it.
--   customer_ids.code   any 6-24 letters and numbers, in groups joined by "-" (stored in capitals).
--                       Two IDs that differ only in their dashes count as the same ID.
-- new_customer_code() stays for accounts that get an ID without an admin (old accounts, staff script).
-- =============================================================================

begin;

alter table nsignage.customer_ids drop constraint if exists customer_ids_code_check;
alter table nsignage.customer_ids add constraint customer_ids_code_check check (
  code ~ '^[A-Z0-9]+(-[A-Z0-9]+)*$' and char_length(code) <= 24 and char_length(replace(code, '-', '')) >= 6
);
create unique index if not exists customer_ids_plain_idx on nsignage.customer_ids (replace(code, '-', ''));

insert into nsignage.schema_migrations (version) values ('20261229000000_manual_customer_ids') on conflict do nothing;

commit;
