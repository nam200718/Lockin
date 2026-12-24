-- Lockin Phase 2: Accounts, Protected Contacts, Friends, Dual-Mode Study Rooms,
-- Offline Meetups, Private Study-Proof Storage, and Realtime Authorization.

-- 1. Private helper schema (not exposed via PostgREST)
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated, service_role;

-- 2. Core user profiles (NO contact handle stored here!)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null check (username ~ '^[A-Za-z0-9_]{3,24}$'),
  username_lower text generated always as (lower(username)) stored unique,
  short_code text not null unique check (short_code ~ '^LK[A-Z0-9]{6}$'),
  presence_status text not null default 'offline'
    check (presence_status in ('offline', 'online', 'focusing', 'in_room')),
  current_focus_started_at timestamptz,
  current_focus_ends_at timestamptz,
  current_focus_mode text check (current_focus_mode is null or current_focus_mode in ('single', 'pomodoro')),
  leaderboard_device_id text unique,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_profiles_presence on public.profiles (presence_status, last_seen_at desc);

-- 3. Protected default contact handle (hidden by default; unlocked only on accepted meetup)
create table if not exists public.user_contacts (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  contact_handle text not null default '' check (char_length(contact_handle) <= 200),
  contact_type text not null default 'other'
    check (contact_type in ('phone', 'zalo', 'messenger', 'facebook', 'email', 'telegram', 'discord', 'instagram', 'other')),
  updated_at timestamptz not null default now()
);

-- 4. Friendships
create table if not exists public.friendships (
  id uuid primary key default gen_random_uuid(),
  requester_id uuid not null references public.profiles(id) on delete cascade,
  addressee_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (requester_id <> addressee_id)
);

create unique index if not exists idx_friendships_pair
  on public.friendships (least(requester_id, addressee_id), greatest(requester_id, addressee_id));
create index if not exists idx_friendships_requester_status
  on public.friendships (requester_id, status);
create index if not exists idx_friendships_addressee_status
  on public.friendships (addressee_id, status);

-- 5. Online study rooms (Talky link: https://talky.io/Lockin-<room_code>, max 6)
create table if not exists public.study_rooms (
  id uuid primary key default gen_random_uuid(),
  room_code text not null unique check (room_code ~ '^[A-Z0-9]{8}$'),
  topic text not null check (char_length(topic) between 1 and 60),
  visibility text not null default 'friends' check (visibility in ('random', 'friends')),
  max_participants integer not null default 6 check (max_participants between 2 and 6),
  created_by uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'open' check (status in ('open', 'closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_study_rooms_match
  on public.study_rooms (visibility, status, topic);
create index if not exists idx_study_rooms_created_by
  on public.study_rooms (created_by);

-- 6. Study room members
create table if not exists public.study_room_members (
  room_id uuid not null references public.study_rooms(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  focus_progress_pct integer not null default 0 check (focus_progress_pct between 0 and 100),
  focus_status text not null default 'idle' check (focus_status in ('idle', 'focusing', 'break')),
  cheer_count integer not null default 0 check (cheer_count >= 0),
  primary key (room_id, user_id)
);

create index if not exists idx_study_room_members_user_id
  on public.study_room_members (user_id);
create index if not exists idx_study_room_members_active_room
  on public.study_room_members (room_id)
  where left_at is null;

-- 7. Study room invites
create table if not exists public.study_room_invites (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.study_rooms(id) on delete cascade,
  inviter_id uuid not null references public.profiles(id) on delete cascade,
  invitee_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'expired')),
  created_at timestamptz not null default now(),
  check (inviter_id <> invitee_id)
);

create index if not exists idx_study_room_invites_invitee_status
  on public.study_room_invites (invitee_id, status);
create index if not exists idx_study_room_invites_room_id
  on public.study_room_invites (room_id);
create index if not exists idx_study_room_invites_inviter_id
  on public.study_room_invites (inviter_id);

-- 8. Study room events (Zero In-App Chat enforced by CHECK constraint)
create table if not exists public.study_room_events (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.study_rooms(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  event_type text not null check (event_type in ('cheer', 'study_proof')),
  target_user_id uuid references public.profiles(id) on delete set null,
  proof_storage_path text,
  proof_caption text check (proof_caption is null or char_length(proof_caption) <= 80),
  created_at timestamptz not null default now(),
  check (
    (event_type = 'cheer' and proof_storage_path is null and proof_caption is null)
    or (event_type = 'study_proof' and proof_storage_path is not null)
  )
);

create index if not exists idx_study_room_events_room_created
  on public.study_room_events (room_id, created_at desc);
create index if not exists idx_study_room_events_user_id
  on public.study_room_events (user_id);
create index if not exists idx_study_room_events_target_user_id
  on public.study_room_events (target_user_id)
  where target_user_id is not null;

-- 9. Offline meetups (NO contact handle stored on card table!)
create table if not exists public.offline_meetups (
  id uuid primary key default gen_random_uuid(),
  host_id uuid not null references public.profiles(id) on delete cascade,
  subject text not null check (char_length(subject) between 2 and 80),
  location_text text not null check (char_length(location_text) between 2 and 140),
  start_time timestamptz not null,
  end_time timestamptz not null,
  max_seats integer not null check (max_seats between 1 and 10),
  visibility text not null default 'public' check (visibility in ('public', 'friends')),
  status text not null default 'open' check (status in ('open', 'full', 'cancelled', 'completed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_time > start_time)
);

create index if not exists idx_offline_meetups_host_id
  on public.offline_meetups (host_id);
create index if not exists idx_offline_meetups_browse
  on public.offline_meetups (status, visibility, start_time);

-- 10. Offline meetup join requests
create table if not exists public.offline_meetup_requests (
  id uuid primary key default gen_random_uuid(),
  meetup_id uuid not null references public.offline_meetups(id) on delete cascade,
  requester_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (meetup_id, requester_id)
);

create index if not exists idx_offline_meetup_requests_meetup_status
  on public.offline_meetup_requests (meetup_id, status);
create index if not exists idx_offline_meetup_requests_requester_status
  on public.offline_meetup_requests (requester_id, status);

-- 11. Host contact handle for an offline meetup (hidden until request accepted)
create table if not exists public.offline_meetup_contacts (
  meetup_id uuid primary key references public.offline_meetups(id) on delete cascade,
  host_id uuid not null references public.profiles(id) on delete cascade,
  contact_handle text not null check (char_length(contact_handle) between 3 and 200),
  contact_type text not null
    check (contact_type in ('phone', 'zalo', 'messenger', 'facebook', 'email', 'telegram', 'discord', 'instagram', 'other'))
);

create index if not exists idx_offline_meetup_contacts_host_id
  on public.offline_meetup_contacts (host_id);

-- 12. Requester contact handle for an offline meetup (hidden from host until accepted)
create table if not exists public.offline_meetup_request_contacts (
  request_id uuid primary key references public.offline_meetup_requests(id) on delete cascade,
  requester_id uuid not null references public.profiles(id) on delete cascade,
  contact_handle text not null check (char_length(contact_handle) between 3 and 200),
  contact_type text not null
    check (contact_type in ('phone', 'zalo', 'messenger', 'facebook', 'email', 'telegram', 'discord', 'instagram', 'other'))
);

create index if not exists idx_offline_meetup_request_contacts_requester_id
  on public.offline_meetup_request_contacts (requester_id);

-- 13. Link existing Phase 1 leaderboard profiles to Phase 2 auth accounts
alter table public.leaderboard_profiles
  add column if not exists auth_user_id uuid unique references auth.users(id) on delete set null;

-- 14. Private SECURITY DEFINER RLS helpers (avoid recursive policy evaluation)
create or replace function private.are_friends(user_a uuid, user_b uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.friendships f
    where f.status = 'accepted'
      and (
        (f.requester_id = user_a and f.addressee_id = user_b)
        or (f.requester_id = user_b and f.addressee_id = user_a)
      )
      and (user_a = (select auth.uid()) or user_b = (select auth.uid()))
  );
$$;

create or replace function private.is_study_room_member(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.study_room_members m
    where m.room_id = p_room_id
      and m.user_id = (select auth.uid())
      and m.left_at is null
  );
$$;

create or replace function private.is_study_room_member_by_code(p_room_code text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.study_rooms r
    join public.study_room_members m on m.room_id = r.id
    where r.room_code = upper(coalesce(p_room_code, ''))
      and r.status = 'open'
      and m.user_id = (select auth.uid())
      and m.left_at is null
  );
$$;

create or replace function private.is_meetup_host(p_meetup_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.offline_meetups m
    where m.id = p_meetup_id
      and m.host_id = (select auth.uid())
  );
$$;

revoke all on function private.are_friends(uuid, uuid) from public, anon;
revoke all on function private.is_study_room_member(uuid) from public, anon;
revoke all on function private.is_study_room_member_by_code(text) from public, anon;
revoke all on function private.is_meetup_host(uuid) from public, anon;

grant execute on function private.are_friends(uuid, uuid) to authenticated;
grant execute on function private.is_study_room_member(uuid) to authenticated;
grant execute on function private.is_study_room_member_by_code(text) to authenticated;
grant execute on function private.is_meetup_host(uuid) to authenticated;

-- Also add non-recursive helper for invite visibility on study_rooms
create or replace function private.has_pending_room_invite(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.study_room_invites i
    where i.room_id = p_room_id
      and i.invitee_id = (select auth.uid())
      and i.status = 'pending'
  );
$$;

revoke all on function private.has_pending_room_invite(uuid) from public, anon;
grant execute on function private.has_pending_room_invite(uuid) to authenticated;

create or replace function private.has_meetup_request(p_meetup_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.offline_meetup_requests r
    where r.meetup_id = p_meetup_id
      and r.requester_id = (select auth.uid())
  );
$$;

revoke all on function private.has_meetup_request(uuid) from public, anon;
grant execute on function private.has_meetup_request(uuid) to authenticated;

-- 15. Enable and FORCE RLS on all new public tables
alter table public.profiles enable row level security;
alter table public.profiles force row level security;
alter table public.user_contacts enable row level security;
alter table public.user_contacts force row level security;
alter table public.friendships enable row level security;
alter table public.friendships force row level security;
alter table public.study_rooms enable row level security;
alter table public.study_rooms force row level security;
alter table public.study_room_members enable row level security;
alter table public.study_room_members force row level security;
alter table public.study_room_invites enable row level security;
alter table public.study_room_invites force row level security;
alter table public.study_room_events enable row level security;
alter table public.study_room_events force row level security;
alter table public.offline_meetups enable row level security;
alter table public.offline_meetups force row level security;
alter table public.offline_meetup_requests enable row level security;
alter table public.offline_meetup_requests force row level security;
alter table public.offline_meetup_contacts enable row level security;
alter table public.offline_meetup_contacts force row level security;
alter table public.offline_meetup_request_contacts enable row level security;
alter table public.offline_meetup_request_contacts force row level security;

-- 16. Least-privilege table grants (no anon access to any social table)
revoke all on table
  public.profiles,
  public.user_contacts,
  public.friendships,
  public.study_rooms,
  public.study_room_members,
  public.study_room_invites,
  public.study_room_events,
  public.offline_meetups,
  public.offline_meetup_requests,
  public.offline_meetup_contacts,
  public.offline_meetup_request_contacts
from public, anon;

grant select, insert, update on table public.profiles to authenticated;
grant select, insert, update, delete on table public.user_contacts to authenticated;
grant select, insert, update, delete on table public.friendships to authenticated;
grant select, insert, update on table public.study_rooms to authenticated;
grant select, insert, update, delete on table public.study_room_members to authenticated;
grant select, insert, update on table public.study_room_invites to authenticated;
grant select, insert on table public.study_room_events to authenticated;
grant select, insert, update, delete on table public.offline_meetups to authenticated;
grant select, insert, update on table public.offline_meetup_requests to authenticated;
grant select, insert, update on table public.offline_meetup_contacts to authenticated;
grant select, insert, update on table public.offline_meetup_request_contacts to authenticated;

grant select, insert, update, delete on table
  public.profiles,
  public.user_contacts,
  public.friendships,
  public.study_rooms,
  public.study_room_members,
  public.study_room_invites,
  public.study_room_events,
  public.offline_meetups,
  public.offline_meetup_requests,
  public.offline_meetup_contacts,
  public.offline_meetup_request_contacts
to service_role;

-- 17. RLS Policies

-- profiles
create policy "profiles_select_authenticated"
  on public.profiles for select
  to authenticated
  using (true);

create policy "profiles_insert_own"
  on public.profiles for insert
  to authenticated
  with check ((select auth.uid()) = id);

create policy "profiles_update_own"
  on public.profiles for update
  to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

-- user_contacts (strictly locked unless self or accepted offline meetup pair)
create policy "user_contacts_select_self_or_accepted_meetup"
  on public.user_contacts for select
  to authenticated
  using (
    (select auth.uid()) = user_id
    or exists (
      select 1
      from public.offline_meetup_requests r
      join public.offline_meetups m on m.id = r.meetup_id
      where r.status = 'accepted'
        and (
          (m.host_id = (select auth.uid()) and r.requester_id = user_contacts.user_id)
          or (r.requester_id = (select auth.uid()) and m.host_id = user_contacts.user_id)
        )
    )
  );

create policy "user_contacts_insert_own"
  on public.user_contacts for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "user_contacts_update_own"
  on public.user_contacts for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "user_contacts_delete_own"
  on public.user_contacts for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- friendships
create policy "friendships_select_own"
  on public.friendships for select
  to authenticated
  using (requester_id = (select auth.uid()) or addressee_id = (select auth.uid()));

create policy "friendships_insert_requester"
  on public.friendships for insert
  to authenticated
  with check (requester_id = (select auth.uid()) and status = 'pending');

create policy "friendships_update_addressee"
  on public.friendships for update
  to authenticated
  using (addressee_id = (select auth.uid()) and status = 'pending')
  with check (addressee_id = (select auth.uid()) and status in ('accepted', 'declined'));

create policy "friendships_delete_own"
  on public.friendships for delete
  to authenticated
  using (requester_id = (select auth.uid()) or addressee_id = (select auth.uid()));

-- study_rooms
create policy "study_rooms_select_allowed"
  on public.study_rooms for select
  to authenticated
  using (
    (status = 'open' and visibility = 'random')
    or created_by = (select auth.uid())
    or (select private.is_study_room_member(id))
    or (select private.has_pending_room_invite(id))
  );

create policy "study_rooms_insert_creator"
  on public.study_rooms for insert
  to authenticated
  with check (created_by = (select auth.uid()));

create policy "study_rooms_update_member"
  on public.study_rooms for update
  to authenticated
  using ((select private.is_study_room_member(id)))
  with check ((select private.is_study_room_member(id)));

-- study_room_members
create policy "study_room_members_select_room"
  on public.study_room_members for select
  to authenticated
  using (
    user_id = (select auth.uid())
    or (select private.is_study_room_member(room_id))
  );

create policy "study_room_members_insert_self"
  on public.study_room_members for insert
  to authenticated
  with check (user_id = (select auth.uid()));

create policy "study_room_members_update_self"
  on public.study_room_members for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy "study_room_members_delete_self"
  on public.study_room_members for delete
  to authenticated
  using (user_id = (select auth.uid()));

-- study_room_invites
create policy "study_room_invites_select_party"
  on public.study_room_invites for select
  to authenticated
  using (inviter_id = (select auth.uid()) or invitee_id = (select auth.uid()));

create policy "study_room_invites_insert_member"
  on public.study_room_invites for insert
  to authenticated
  with check (
    inviter_id = (select auth.uid())
    and status = 'pending'
    and (select private.is_study_room_member(room_id))
  );

create policy "study_room_invites_update_invitee"
  on public.study_room_invites for update
  to authenticated
  using (invitee_id = (select auth.uid()) and status = 'pending')
  with check (invitee_id = (select auth.uid()) and status in ('accepted', 'declined'));

-- study_room_events (cheers & study-proof photos only)
create policy "study_room_events_select_member"
  on public.study_room_events for select
  to authenticated
  using ((select private.is_study_room_member(room_id)));

create policy "study_room_events_insert_member"
  on public.study_room_events for insert
  to authenticated
  with check (
    user_id = (select auth.uid())
    and (select private.is_study_room_member(room_id))
  );

-- offline_meetups
create policy "offline_meetups_select_visible"
  on public.offline_meetups for select
  to authenticated
  using (
    host_id = (select auth.uid())
    or (
      status in ('open', 'full')
      and (
        visibility = 'public'
        or (select private.are_friends(host_id, (select auth.uid())))
      )
    )
    or (select private.has_meetup_request(id))
  );

create policy "offline_meetups_insert_host"
  on public.offline_meetups for insert
  to authenticated
  with check (host_id = (select auth.uid()));

create policy "offline_meetups_update_host"
  on public.offline_meetups for update
  to authenticated
  using (host_id = (select auth.uid()))
  with check (host_id = (select auth.uid()));

create policy "offline_meetups_delete_host"
  on public.offline_meetups for delete
  to authenticated
  using (host_id = (select auth.uid()));

-- offline_meetup_requests
create policy "offline_meetup_requests_select_party"
  on public.offline_meetup_requests for select
  to authenticated
  using (
    requester_id = (select auth.uid())
    or (select private.is_meetup_host(meetup_id))
  );

create policy "offline_meetup_requests_insert_requester"
  on public.offline_meetup_requests for insert
  to authenticated
  with check (
    requester_id = (select auth.uid())
    and status = 'pending'
    and not (select private.is_meetup_host(meetup_id))
  );

create policy "offline_meetup_requests_update_party"
  on public.offline_meetup_requests for update
  to authenticated
  using (
    (select private.is_meetup_host(meetup_id))
    or requester_id = (select auth.uid())
  )
  with check (
    ((select private.is_meetup_host(meetup_id)) and status in ('accepted', 'declined'))
    or (requester_id = (select auth.uid()) and status = 'cancelled')
  );

-- offline_meetup_contacts (strictly hidden until requester's request is accepted)
create policy "offline_meetup_contacts_select_unlocked"
  on public.offline_meetup_contacts for select
  to authenticated
  using (
    host_id = (select auth.uid())
    or exists (
      select 1
      from public.offline_meetup_requests r
      where r.meetup_id = offline_meetup_contacts.meetup_id
        and r.requester_id = (select auth.uid())
        and r.status = 'accepted'
    )
  );

create policy "offline_meetup_contacts_insert_host"
  on public.offline_meetup_contacts for insert
  to authenticated
  with check (
    host_id = (select auth.uid())
    and (select private.is_meetup_host(meetup_id))
  );

create policy "offline_meetup_contacts_update_host"
  on public.offline_meetup_contacts for update
  to authenticated
  using (host_id = (select auth.uid()))
  with check (host_id = (select auth.uid()) and (select private.is_meetup_host(meetup_id)));

-- offline_meetup_request_contacts (strictly hidden from host until accepted)
create policy "offline_meetup_request_contacts_select_unlocked"
  on public.offline_meetup_request_contacts for select
  to authenticated
  using (
    requester_id = (select auth.uid())
    or exists (
      select 1
      from public.offline_meetup_requests r
      join public.offline_meetups m on m.id = r.meetup_id
      where r.id = offline_meetup_request_contacts.request_id
        and m.host_id = (select auth.uid())
        and r.status = 'accepted'
    )
  );

create policy "offline_meetup_request_contacts_insert_requester"
  on public.offline_meetup_request_contacts for insert
  to authenticated
  with check (requester_id = (select auth.uid()));

create policy "offline_meetup_request_contacts_update_requester"
  on public.offline_meetup_request_contacts for update
  to authenticated
  using (requester_id = (select auth.uid()))
  with check (requester_id = (select auth.uid()));

-- 18. Helper to generate unique 8-character room code (no ambiguous 0/O/1/I)
create or replace function private.generate_room_code()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code text;
  v_i int;
begin
  for v_attempt in 1..20 loop
    v_code := '';
    for v_i in 1..8 loop
      v_code := v_code || substr(v_chars, 1 + floor(random() * length(v_chars))::int, 1);
    end loop;
    if not exists (select 1 from public.study_rooms where room_code = v_code) then
      return v_code;
    end if;
  end loop;
  raise exception 'Could not allocate unique room code';
end;
$$;

revoke all on function private.generate_room_code() from public, anon, authenticated;

-- 19. Transactional RPC Functions in public
create or replace function public.create_study_room(
  p_topic text,
  p_visibility text default 'friends'
)
returns public.study_rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_topic text := left(btrim(coalesce(p_topic, '')), 60);
  v_vis text := case when p_visibility = 'random' then 'random' else 'friends' end;
  v_code text;
  v_room public.study_rooms;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;
  if char_length(v_topic) < 1 then
    v_topic := 'General Focus';
  end if;

  v_code := private.generate_room_code();

  insert into public.study_rooms (room_code, topic, visibility, max_participants, created_by, status)
  values (v_code, v_topic, v_vis, 6, v_uid, 'open')
  returning * into v_room;

  insert into public.study_room_members (room_id, user_id, joined_at, left_at, focus_status, focus_progress_pct)
  values (v_room.id, v_uid, now(), null, 'idle', 0)
  on conflict (room_id, user_id) do update
    set joined_at = now(), left_at = null;

  update public.profiles
    set presence_status = 'in_room', last_seen_at = now(), updated_at = now()
    where id = v_uid;

  return v_room;
end;
$$;

create or replace function public.join_study_room_by_code(p_room_code text)
returns public.study_rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_code text := upper(btrim(coalesce(p_room_code, '')));
  v_room public.study_rooms;
  v_active_count int;
  v_already_member boolean;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;
  if v_code !~ '^[A-Z0-9]{8}$' then
    raise exception 'Invalid room code format';
  end if;

  select * into v_room
  from public.study_rooms
  where room_code = v_code and status = 'open'
  for update;

  if not found then
    raise exception 'Room not found or already closed';
  end if;

  select exists (
    select 1 from public.study_room_members
    where room_id = v_room.id and user_id = v_uid and left_at is null
  ) into v_already_member;

  if not v_already_member then
    select count(*) into v_active_count
    from public.study_room_members
    where room_id = v_room.id and left_at is null;

    if v_active_count >= v_room.max_participants then
      raise exception 'Room is full (max % participants)', v_room.max_participants;
    end if;
  end if;

  insert into public.study_room_members (room_id, user_id, joined_at, left_at, focus_status, focus_progress_pct)
  values (v_room.id, v_uid, now(), null, 'idle', 0)
  on conflict (room_id, user_id) do update
    set joined_at = now(), left_at = null;

  update public.profiles
    set presence_status = 'in_room', last_seen_at = now(), updated_at = now()
    where id = v_uid;

  return v_room;
end;
$$;

create or replace function public.match_random_study_room(p_topic text default 'Any')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_topic text := left(btrim(coalesce(p_topic, 'Any')), 60);
  v_room public.study_rooms;
  v_matched boolean := false;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;
  if v_topic = '' then
    v_topic := 'Any';
  end if;

  select r.* into v_room
  from public.study_rooms r
  where r.visibility = 'random'
    and r.status = 'open'
    and (
      lower(v_topic) = 'any'
      or lower(r.topic) = lower(v_topic)
    )
    and (
      select count(*) from public.study_room_members m
      where m.room_id = r.id and m.left_at is null
    ) < r.max_participants
  order by (
    select count(*) from public.study_room_members m
    where m.room_id = r.id and m.left_at is null
  ) desc, r.created_at asc
  limit 1
  for update skip locked;

  if found then
    v_matched := true;
    insert into public.study_room_members (room_id, user_id, joined_at, left_at, focus_status, focus_progress_pct)
    values (v_room.id, v_uid, now(), null, 'idle', 0)
    on conflict (room_id, user_id) do update
      set joined_at = now(), left_at = null;

    update public.profiles
      set presence_status = 'in_room', last_seen_at = now(), updated_at = now()
      where id = v_uid;
  else
    v_room := public.create_study_room(
      case when lower(v_topic) = 'any' then 'General Focus' else v_topic end,
      'random'
    );
  end if;

  return jsonb_build_object(
    'id', v_room.id,
    'room_code', v_room.room_code,
    'topic', v_room.topic,
    'visibility', v_room.visibility,
    'max_participants', v_room.max_participants,
    'created_by', v_room.created_by,
    'status', v_room.status,
    'matched_existing', v_matched
  );
end;
$$;

create or replace function public.leave_study_room(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_remaining int;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  update public.study_room_members
    set left_at = now()
    where room_id = p_room_id and user_id = v_uid and left_at is null;

  select count(*) into v_remaining
  from public.study_room_members
  where room_id = p_room_id and left_at is null;

  if v_remaining = 0 then
    update public.study_rooms
      set status = 'closed', updated_at = now()
      where id = p_room_id;
  end if;

  update public.profiles
    set presence_status = 'online', last_seen_at = now(), updated_at = now()
    where id = v_uid and presence_status = 'in_room';

  return jsonb_build_object('ok', true, 'remaining', v_remaining);
end;
$$;

create or replace function public.accept_study_room_invite(p_invite_id uuid)
returns public.study_rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_inv public.study_room_invites;
  v_room public.study_rooms;
  v_active_count int;
  v_already_member boolean;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select * into v_inv
  from public.study_room_invites
  where id = p_invite_id and invitee_id = v_uid and status = 'pending'
  for update;

  if not found then
    raise exception 'Invite not found or already handled';
  end if;

  select * into v_room
  from public.study_rooms
  where id = v_inv.room_id and status = 'open'
  for update;

  if not found then
    update public.study_room_invites set status = 'expired' where id = p_invite_id;
    raise exception 'Room is no longer open';
  end if;

  select exists (
    select 1 from public.study_room_members
    where room_id = v_room.id and user_id = v_uid and left_at is null
  ) into v_already_member;

  if not v_already_member then
    select count(*) into v_active_count
    from public.study_room_members
    where room_id = v_room.id and left_at is null;

    if v_active_count >= v_room.max_participants then
      raise exception 'Room is full (max % participants)', v_room.max_participants;
    end if;
  end if;

  insert into public.study_room_members (room_id, user_id, joined_at, left_at, focus_status, focus_progress_pct)
  values (v_room.id, v_uid, now(), null, 'idle', 0)
  on conflict (room_id, user_id) do update
    set joined_at = now(), left_at = null;

  update public.study_room_invites
    set status = 'accepted'
    where id = p_invite_id;

  update public.profiles
    set presence_status = 'in_room', last_seen_at = now(), updated_at = now()
    where id = v_uid;

  return v_room;
end;
$$;

create or replace function public.cheer_room_member(
  p_room_id uuid,
  p_target_user_id uuid default null
)
returns public.study_room_events
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_event public.study_room_events;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;
  if not private.is_study_room_member(p_room_id) then
    raise exception 'You are not an active member of this room';
  end if;

  insert into public.study_room_events (room_id, user_id, event_type, target_user_id, proof_storage_path, proof_caption)
  values (p_room_id, v_uid, 'cheer', p_target_user_id, null, null)
  returning * into v_event;

  if p_target_user_id is not null then
    update public.study_room_members
      set cheer_count = cheer_count + 1
      where room_id = p_room_id and user_id = p_target_user_id and left_at is null;
  else
    update public.study_room_members
      set cheer_count = cheer_count + 1
      where room_id = p_room_id and user_id <> v_uid and left_at is null;
  end if;

  return v_event;
end;
$$;

create or replace function public.create_offline_meetup(
  p_subject text,
  p_location_text text,
  p_start_time timestamptz,
  p_end_time timestamptz,
  p_max_seats int,
  p_visibility text,
  p_contact_handle text,
  p_contact_type text
)
returns public.offline_meetups
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_meetup public.offline_meetups;
  v_vis text := case when p_visibility = 'friends' then 'friends' else 'public' end;
  v_contact text := btrim(coalesce(p_contact_handle, ''));
  v_type text := coalesce(nullif(btrim(p_contact_type), ''), 'other');
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;
  if char_length(v_contact) < 3 then
    raise exception 'A valid contact handle is required to host an offline meetup';
  end if;
  if v_type not in ('phone', 'zalo', 'messenger', 'facebook', 'email', 'telegram', 'discord', 'instagram', 'other') then
    v_type := 'other';
  end if;

  insert into public.offline_meetups (
    host_id, subject, location_text, start_time, end_time, max_seats, visibility, status
  )
  values (
    v_uid,
    left(btrim(coalesce(p_subject, '')), 80),
    left(btrim(coalesce(p_location_text, '')), 140),
    p_start_time,
    p_end_time,
    greatest(1, least(10, coalesce(p_max_seats, 2))),
    v_vis,
    'open'
  )
  returning * into v_meetup;

  insert into public.offline_meetup_contacts (meetup_id, host_id, contact_handle, contact_type)
  values (v_meetup.id, v_uid, left(v_contact, 200), v_type);

  return v_meetup;
end;
$$;

create or replace function public.request_offline_meetup(
  p_meetup_id uuid,
  p_contact_handle text,
  p_contact_type text
)
returns public.offline_meetup_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_meetup public.offline_meetups;
  v_req public.offline_meetup_requests;
  v_contact text := btrim(coalesce(p_contact_handle, ''));
  v_type text := coalesce(nullif(btrim(p_contact_type), ''), 'other');
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;
  if char_length(v_contact) < 3 then
    raise exception 'A valid contact handle is required to request joining';
  end if;
  if v_type not in ('phone', 'zalo', 'messenger', 'facebook', 'email', 'telegram', 'discord', 'instagram', 'other') then
    v_type := 'other';
  end if;

  select * into v_meetup
  from public.offline_meetups
  where id = p_meetup_id;

  if not found or v_meetup.status <> 'open' then
    raise exception 'Meetup is not open for requests';
  end if;
  if v_meetup.host_id = v_uid then
    raise exception 'You cannot request to join your own meetup';
  end if;
  if v_meetup.visibility = 'friends' and not private.are_friends(v_meetup.host_id, v_uid) then
    raise exception 'This meetup is visible to friends only';
  end if;

  insert into public.offline_meetup_requests (meetup_id, requester_id, status)
  values (p_meetup_id, v_uid, 'pending')
  on conflict (meetup_id, requester_id) do update
    set status = case when offline_meetup_requests.status = 'cancelled' then 'pending' else offline_meetup_requests.status end,
        updated_at = now()
  returning * into v_req;

  insert into public.offline_meetup_request_contacts (request_id, requester_id, contact_handle, contact_type)
  values (v_req.id, v_uid, left(v_contact, 200), v_type)
  on conflict (request_id) do update
    set contact_handle = excluded.contact_handle,
        contact_type = excluded.contact_type;

  return v_req;
end;
$$;

create or replace function public.respond_offline_meetup_request(
  p_request_id uuid,
  p_decision text
)
returns public.offline_meetup_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_req public.offline_meetup_requests;
  v_meetup public.offline_meetups;
  v_accepted_count int;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;
  if p_decision not in ('accepted', 'declined') then
    raise exception 'Decision must be accepted or declined';
  end if;

  select * into v_req
  from public.offline_meetup_requests
  where id = p_request_id
  for update;

  if not found then
    raise exception 'Request not found';
  end if;

  select * into v_meetup
  from public.offline_meetups
  where id = v_req.meetup_id
  for update;

  if not found or v_meetup.host_id <> v_uid then
    raise exception 'Only the meetup host can respond to requests';
  end if;
  if v_req.status <> 'pending' then
    raise exception 'Request has already been handled';
  end if;

  if p_decision = 'accepted' then
    select count(*) into v_accepted_count
    from public.offline_meetup_requests
    where meetup_id = v_meetup.id and status = 'accepted';

    if v_accepted_count >= v_meetup.max_seats then
      raise exception 'Meetup has no remaining seats';
    end if;
  end if;

  update public.offline_meetup_requests
    set status = p_decision, updated_at = now()
    where id = p_request_id
    returning * into v_req;

  if p_decision = 'accepted' and (v_accepted_count + 1) >= v_meetup.max_seats then
    update public.offline_meetups
      set status = 'full', updated_at = now()
      where id = v_meetup.id;
  end if;

  return v_req;
end;
$$;

revoke all on function
  public.create_study_room(text, text),
  public.join_study_room_by_code(text),
  public.match_random_study_room(text),
  public.leave_study_room(uuid),
  public.accept_study_room_invite(uuid),
  public.cheer_room_member(uuid, uuid),
  public.create_offline_meetup(text, text, timestamptz, timestamptz, int, text, text, text),
  public.request_offline_meetup(uuid, text, text),
  public.respond_offline_meetup_request(uuid, text)
from public, anon;

grant execute on function
  public.create_study_room(text, text),
  public.join_study_room_by_code(text),
  public.match_random_study_room(text),
  public.leave_study_room(uuid),
  public.accept_study_room_invite(uuid),
  public.cheer_room_member(uuid, uuid),
  public.create_offline_meetup(text, text, timestamptz, timestamptz, int, text, text, text),
  public.request_offline_meetup(uuid, text, text),
  public.respond_offline_meetup_request(uuid, text)
to authenticated;

-- 20. Private Storage bucket for Study-Proof photos
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'study-proofs',
  'study-proofs',
  false,
  2097152,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 2097152,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

-- Path convention: <ROOM_CODE>/<USER_ID>/<FILENAME>
create policy "study_proofs_insert_room_member"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'study-proofs'
    and (storage.foldername(name))[2] = (select auth.uid())::text
    and (select private.is_study_room_member_by_code((storage.foldername(name))[1]))
  );

create policy "study_proofs_select_room_member"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'study-proofs'
    and (select private.is_study_room_member_by_code((storage.foldername(name))[1]))
  );

create policy "study_proofs_delete_own"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'study-proofs'
    and (storage.foldername(name))[2] = (select auth.uid())::text
  );

-- 21. Realtime Broadcast/Presence authorization on realtime.messages
-- (Do NOT run ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY.)
create policy "study_room_realtime_select"
  on realtime.messages for select
  to authenticated
  using (
    realtime.messages.extension in ('broadcast', 'presence')
    and (select realtime.topic()) like 'study_room:%'
    and (select private.is_study_room_member_by_code(split_part((select realtime.topic()), ':', 2)))
  );

create policy "study_room_realtime_insert"
  on realtime.messages for insert
  to authenticated
  with check (
    realtime.messages.extension in ('broadcast', 'presence')
    and (select realtime.topic()) like 'study_room:%'
    and (select private.is_study_room_member_by_code(split_part((select realtime.topic()), ':', 2)))
  );

-- 22. Add Phase 2 tables to supabase_realtime publication for Postgres Changes
do $$
declare
  v_tbl text;
begin
  foreach v_tbl in array array[
    'friendships',
    'study_room_invites',
    'study_room_members',
    'study_room_events',
    'offline_meetup_requests'
  ] loop
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = v_tbl
    ) then
      execute format('alter publication supabase_realtime add table public.%I', v_tbl);
    end if;
  end loop;
end $$;
