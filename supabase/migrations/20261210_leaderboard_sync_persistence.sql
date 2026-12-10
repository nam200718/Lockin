-- Idempotent client session IDs for durable leaderboard synchronization

alter table public.leaderboard_sessions
  add column if not exists client_session_id text;

create unique index if not exists idx_lb_sessions_profile_client_id
  on public.leaderboard_sessions (profile_id, client_session_id)
  where client_session_id is not null;
