-- =============================================================================
-- N-Signage — migration 5: WebRTC signaling for remote (different-network) uploads
--
-- Metadata only. NEVER media bytes, base64 media or file chunks: images and videos go
-- browser → Raspberry Pi over an encrypted WebRTC DataChannel (DTLS), never through the
-- website or the database. See docs/WEBRTC-REV4-CONTRACT.md.
--
-- ADDITIVE ONLY: two new tables, no change to any existing table, row, identity or credential.
-- Re-runnable. NOT applied automatically: run it in the Supabase SQL editor / `npm run db:setup`
-- only after review.
--
--   device_rtc     one row per Pi whose REV5 WebRTC service reported itself (protocol, version,
--                  last report), plus the "armed" hint (owner is on the Upload page).
--   rtc_sessions   one row per connection attempt: SDP offer/answer (cleared when the session
--                  ends), state, expiry, connection-type telemetry (candidate TYPES, never IPs).
--
-- Rollback: `drop table if exists nsignage.rtc_sessions, nsignage.device_rtc;` (nothing else
-- depends on them; the website ignores their absence while NSIGNAGE_P2P_ENABLED is off).
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- device_rtc: explicit WebRTC capability (never inferred from "online")
-- ---------------------------------------------------------------------------
create table if not exists nsignage.device_rtc (
  device_id       text primary key references nsignage.devices(id) on delete cascade,
  protocol        smallint not null check (protocol between 1 and 99),
  service_version text check (char_length(service_version) <= 20),
  state           text not null check (state in ('ready', 'unavailable')),
  reported_at     timestamptz not null default now(),
  armed_until     timestamptz,
  created_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- rtc_sessions: authenticated signaling (customer ↔ website ↔ Pi)
-- ---------------------------------------------------------------------------
create table if not exists nsignage.rtc_sessions (
  id                    uuid primary key default gen_random_uuid(),
  user_id               uuid not null references nsignage.users(id) on delete cascade,
  device_id             text not null references nsignage.devices(id) on delete cascade,
  operation             text not null default 'upload' check (operation in ('upload')),
  protocol              smallint not null default 1 check (protocol between 1 and 99),
  state                 text not null default 'offered'
                          check (state in ('offered', 'delivered', 'answered', 'connected', 'completed', 'failed', 'cancelled', 'expired')),
  offer_sdp             text check (char_length(offer_sdp) <= 16384),
  answer_sdp            text check (char_length(answer_sdp) <= 16384),
  proof_nonce           text check (proof_nonce ~ '^[A-Za-z0-9_-]{43}$'),     -- given to the Pi only
  proof_hash            text not null check (proof_hash ~ '^[a-f0-9]{64}$'), -- given to the browser
  max_file_bytes        bigint not null check (max_file_bytes > 0),
  max_files             integer not null check (max_files between 1 and 1000),
  failure_reason        text check (char_length(failure_reason) <= 40),
  local_candidate_type  text check (local_candidate_type in ('host', 'srflx', 'prflx', 'relay', 'unknown')),
  remote_candidate_type text check (remote_candidate_type in ('host', 'srflx', 'prflx', 'relay', 'unknown')),
  files_saved           integer check (files_saved >= 0),
  bytes_saved           bigint check (bytes_saved >= 0),
  created_at            timestamptz not null default now(),
  expires_at            timestamptz not null,                    -- the Pi must answer before this
  valid_until           timestamptz not null,                    -- the Pi closes the peer connection by this time at the latest
  delivered_at          timestamptz,
  answered_at           timestamptz,
  connected_at          timestamptz,
  ended_at              timestamptz,
  updated_at            timestamptz not null default now(),
  check (expires_at > created_at),
  check (valid_until >= expires_at)
);
create index if not exists rtc_sessions_device_open_idx on nsignage.rtc_sessions (device_id, created_at)
  where state in ('offered', 'delivered', 'answered', 'connected');
create index if not exists rtc_sessions_user_idx on nsignage.rtc_sessions (user_id, created_at desc);
create index if not exists rtc_sessions_cleanup_idx on nsignage.rtc_sessions (valid_until);

drop trigger if exists rtc_sessions_touch on nsignage.rtc_sessions;
create trigger rtc_sessions_touch before update on nsignage.rtc_sessions for each row execute function nsignage.touch_updated_at();

-- Session binding can never change after creation (customer, Pi, operation, proof, limits)
create or replace function nsignage.rtc_sessions_guard() returns trigger
  language plpgsql set search_path = nsignage, pg_catalog
  as $$
begin
  if new.id is distinct from old.id
     or new.user_id is distinct from old.user_id
     or new.device_id is distinct from old.device_id
     or new.operation is distinct from old.operation
     or new.proof_hash is distinct from old.proof_hash
     or new.max_file_bytes is distinct from old.max_file_bytes
     or new.max_files is distinct from old.max_files
     or new.created_at is distinct from old.created_at
     or new.expires_at is distinct from old.expires_at
     or new.valid_until is distinct from old.valid_until then
    raise exception 'an rtc session binding cannot change' using errcode = '42501';
  end if;
  -- signaling data may only be CLEARED by the other party (it is wiped when a session ends), never replaced
  if nsignage.ctx() = 'user' and ((new.answer_sdp is distinct from old.answer_sdp and new.answer_sdp is not null)
                                   or (new.offer_sdp is distinct from old.offer_sdp and new.offer_sdp is not null)
                                   or (new.proof_nonce is distinct from old.proof_nonce and new.proof_nonce is not null)) then
    raise exception 'a customer cannot change signaling data of an existing session' using errcode = '42501';
  end if;
  if nsignage.ctx() = 'device' and ((new.offer_sdp is distinct from old.offer_sdp and new.offer_sdp is not null)
                                     or (new.proof_nonce is distinct from old.proof_nonce and new.proof_nonce is not null)) then
    raise exception 'a device cannot change the offer or the session proof' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists rtc_sessions_guard on nsignage.rtc_sessions;
create trigger rtc_sessions_guard before update on nsignage.rtc_sessions for each row execute function nsignage.rtc_sessions_guard();

-- ---------------------------------------------------------------------------
-- Privileges + Row Level Security
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on nsignage.device_rtc, nsignage.rtc_sessions to nsignage_api;
revoke truncate, references, trigger on nsignage.device_rtc, nsignage.rtc_sessions from nsignage_api;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on nsignage.device_rtc, nsignage.rtc_sessions from %I', r);
    end if;
  end loop;
end $$;

alter table nsignage.device_rtc enable row level security;
alter table nsignage.rtc_sessions enable row level security;

drop policy if exists system_all on nsignage.device_rtc;
create policy system_all on nsignage.device_rtc to nsignage_api
  using (nsignage.ctx() = 'system') with check (nsignage.ctx() = 'system');
-- a Pi reports only its own capability row
drop policy if exists device_rtc_self on nsignage.device_rtc;
create policy device_rtc_self on nsignage.device_rtc for all to nsignage_api
  using (nsignage.ctx() = 'device' and device_id = nsignage.ctx_device())
  with check (nsignage.ctx() = 'device' and device_id = nsignage.ctx_device());
-- a customer reads the capability of Pis they own (arming is done in the 'system' context after the ownership check)
drop policy if exists device_rtc_owner_read on nsignage.device_rtc;
create policy device_rtc_owner_read on nsignage.device_rtc for select to nsignage_api
  using (nsignage.ctx() = 'user' and exists (select 1 from nsignage.devices d where d.id = device_id and d.owner_id = nsignage.ctx_user()));

drop policy if exists system_all on nsignage.rtc_sessions;
create policy system_all on nsignage.rtc_sessions to nsignage_api
  using (nsignage.ctx() = 'system') with check (nsignage.ctx() = 'system');
-- customers: only their own sessions, and only for Pis they own right now
drop policy if exists rtc_sessions_owner on nsignage.rtc_sessions;
create policy rtc_sessions_owner on nsignage.rtc_sessions for all to nsignage_api
  using (nsignage.ctx() = 'user' and user_id = nsignage.ctx_user())
  with check (
    nsignage.ctx() = 'user' and user_id = nsignage.ctx_user()
    and exists (select 1 from nsignage.devices d where d.id = device_id and d.owner_id = nsignage.ctx_user())
  );
-- a Pi: only sessions addressed to itself
drop policy if exists rtc_sessions_device on nsignage.rtc_sessions;
create policy rtc_sessions_device on nsignage.rtc_sessions for select to nsignage_api
  using (nsignage.ctx() = 'device' and device_id = nsignage.ctx_device());
drop policy if exists rtc_sessions_device_update on nsignage.rtc_sessions;
create policy rtc_sessions_device_update on nsignage.rtc_sessions for update to nsignage_api
  using (nsignage.ctx() = 'device' and device_id = nsignage.ctx_device())
  with check (device_id = nsignage.ctx_device());

commit;
