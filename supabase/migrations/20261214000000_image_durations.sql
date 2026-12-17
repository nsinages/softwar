-- =============================================================================
-- N-Signage — migration 5: per-image display time
--
-- ADDITIVE ONLY: no table is dropped, no data is deleted. Re-runnable.
--   devices.image_durations   the customer's choice per image file: { "<file name>": seconds (1-3600) }.
--                             Images not listed use the player's default (10 s). Sent to the Pi on
--                             sync; the Pi's player shows each image for that long.
-- =============================================================================

begin;

alter table nsignage.devices add column if not exists image_durations jsonb not null default '{}'::jsonb;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'devices_image_durations_check') then
    alter table nsignage.devices add constraint devices_image_durations_check
      check (jsonb_typeof(image_durations) = 'object' and pg_column_size(image_durations) < 65536);
  end if;
end $$;

-- Column guard: as migration 4, plus a Pi can never change the customer's image_durations.
create or replace function nsignage.devices_guard() returns trigger
  language plpgsql set search_path = nsignage, pg_catalog
  as $$
begin
  if nsignage.ctx() = 'system' then
    return new;
  end if;
  if new.id is distinct from old.id
     or new.owner_id is distinct from old.owner_id
     or new.added_at is distinct from old.added_at
     or new.added_via is distinct from old.added_via
     or new.registration is distinct from old.registration then
    raise exception 'device ownership can only change through claim/unlink' using errcode = '42501';
  end if;
  if nsignage.ctx() = 'user' and (
       new.secret_hash is distinct from old.secret_hash
    or new.pi_username is distinct from old.pi_username
    or new.media is distinct from old.media
    or new.last_seen_at is distinct from old.last_seen_at
    or new.capabilities is distinct from old.capabilities
    or new.reported_orientation is distinct from old.reported_orientation
    or new.storage_used_bytes is distinct from old.storage_used_bytes
    or new.storage_free_bytes is distinct from old.storage_free_bytes
    or new.storage_total_bytes is distinct from old.storage_total_bytes
    or (old.registration = 'verified' and (new.hostname is distinct from old.hostname
                                            or new.local_ip is distinct from old.local_ip
                                            or new.device_model is distinct from old.device_model))) then
    raise exception 'customers can only change the name, location and display settings of a verified display' using errcode = '42501';
  end if;
  if nsignage.ctx() = 'device' and (
       new.nickname is distinct from old.nickname
    or new.location is distinct from old.location
    or new.secret_hash is distinct from old.secret_hash
    or new.display_orientation is distinct from old.display_orientation
    or new.image_durations is distinct from old.image_durations) then
    raise exception 'a device cannot change its owner metadata, display settings or secret' using errcode = '42501';
  end if;
  return new;
end $$;

commit;
