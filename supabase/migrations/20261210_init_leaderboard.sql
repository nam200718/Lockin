-- Lockin Zero-Leak Leaderboard Schema
-- Both tables lock down all direct anon/authenticated PostgREST access.
-- All reads and writes go exclusively through the ECDSA-authenticated Edge Function.

create table if not exists public.leaderboard_profiles (
  id uuid primary key default gen_random_uuid(),
  device_id text not null unique,
  public_key_jwk jsonb not null,
  handle text not null check (handle ~ '^[A-Za-z0-9_]{3,24}$'),
  handle_lower text generated always as (lower(handle)) stored unique,
  total_focus_minutes integer not null default 0 check (total_focus_minutes >= 0),
  current_streak integer not null default 0 check (current_streak >= 0),
  longest_streak integer not null default 0 check (longest_streak >= 0),
  badge_count integer not null default 0 check (badge_count >= 0 and badge_count <= 6),
  last_completed_date date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.leaderboard_sessions (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.leaderboard_profiles(id) on delete cascade,
  mode text not null check (mode in ('single', 'pomodoro')),
  planned_focus_minutes integer not null check (planned_focus_minutes between 5 and 720),
  verified_focus_minutes integer not null default 0 check (verified_focus_minutes >= 0 and verified_focus_minutes <= 720),
  status text not null check (status in ('active', 'completed', 'stopped_early', 'abandoned')),
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  completed_date date
);

-- Indexes for fast ranking and active/completed session lookups
create index if not exists idx_lb_sessions_profile_status
  on public.leaderboard_sessions (profile_id, status);

create index if not exists idx_lb_sessions_completed_date
  on public.leaderboard_sessions (completed_date, profile_id)
  where status = 'completed';

create index if not exists idx_lb_profiles_focus_rank
  on public.leaderboard_profiles (total_focus_minutes desc, current_streak desc);

-- Defense in depth: enable & force RLS with zero anon/authenticated policies, and revoke direct table privileges
alter table public.leaderboard_profiles enable row level security;
alter table public.leaderboard_profiles force row level security;
alter table public.leaderboard_sessions enable row level security;
alter table public.leaderboard_sessions force row level security;

revoke all on table public.leaderboard_profiles, public.leaderboard_sessions from public, anon, authenticated;
grant select, insert, update, delete on table public.leaderboard_profiles, public.leaderboard_sessions to service_role;
