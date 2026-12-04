-- =============================================================================
-- N-Signage — migration 4: per-device display orientation + used-storage report
--
-- ADDITIVE ONLY: no table is dropped, no data is deleted. Re-runnable.
--   devices.display_orientation   the customer's choice ('landscape' | 'portrait'), sent to the Pi on sync.
--                                 The Pi's player fits every image/video into a 16:9 or 9:16 area at
--                                 playback time (media files are never modified or duplicated).
--   devices.reported_orientation  the orientation the Pi says it has saved (null = not reported yet,
--                                 e.g. an agent without the 'orientation' capability).
--   devices.storage_used_bytes    "used" exactly as the Pi's filesystem reports it (statvfs, like df).
--                                 Total minus free is NOT used: free excludes root-reserved blocks.
-- =============================================================================

begin;

alter table nsignage.devices add column if not exists display_orientation text not null default 'landscape';
alter table nsignage.devices add column if not exists reported_orientation text;
alter table nsignage.devices add column if not exists storage_used_bytes bigint;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'devices_display_orientation_check') then
    alter table nsignage.devices add constraint devices_display_orientation_check
      check (display_orientation in ('landscape', 'portrait'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'devices_reported_orientation_check') then
    alter table nsignage.devices add constraint devices_reported_orientation_check
      check (reported_orientation is null or reported_orientation in ('landscape', 'portrait'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'devices_storage_used_bytes_check') then
    alter table nsignage.devices add constraint devices_storage_used_bytes_check
      check (storage_used_bytes is null or (storage_used_bytes >= 0
             and (storage_total_bytes is null or storage_used_bytes <= storage_total_bytes)));
  end if;
end $$;

-- Column guard: as migration 2, plus
--   - a customer may set display_orientation (verified and saved records), but never what the Pi reports;
--   - a Pi reports reported_orientation/storage, but can never change the customer's display_orientation.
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
    raise exception 'customers can only change the name, location and orientation of a verified display' using errcode = '42501';
  end if;
  if nsignage.ctx() = 'device' and (
       new.nickname is distinct from old.nickname
    or new.location is distinct from old.location
    or new.secret_hash is distinct from old.secret_hash
    or new.display_orientation is distinct from old.display_orientation) then
    raise exception 'a device cannot change its owner metadata, orientation setting or secret' using errcode = '42501';
  end if;
  return new;
end $$;

commit;
