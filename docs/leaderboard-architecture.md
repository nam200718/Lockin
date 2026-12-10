# Lockin Focus-Time Leaderboard Infrastructure Architecture

This document outlines the backend infrastructure, anti-cheat protocol, privacy guarantees, and scaling tiers required to add a global and group **Focus-Time Leaderboard** on top of Lockin's local-first extension and collectible Streak Badges (`src/core/badges.js`).

---

## 1. Design Principles & Privacy Boundary

1. **Zero Browsing Telemetry**: The leaderboard service only receives session timing metadata, focus minutes, streak counters, and signed achievement tokens. Visited URLs, page titles, classification verdicts, and To-Do task text **never** leave the browser.
2. **Local-First Resilience**: Focus blocking and local AI classification continue working 100% offline. If the leaderboard API is unreachable, completed sessions queue locally and sync asynchronously (or stay strictly local if leaderboard sync is disabled).
3. **Opt-In Participation**: Users choose an anonymous display handle (backed by their ECDSA P-256 device keypair) or optionally link an OAuth account via `chrome.identity` for multi-device aggregation.

---

## 2. Anti-Cheat & Session Trust Architecture

In a Chrome extension, trusting a raw client POST like `{ "addFocusMinutes": 120 }` allows anyone with DevTools to forge leaderboard scores. To prevent trivial spoofing while keeping infrastructure lightweight:

### A. Server-Attested Session Protocol (Recommended)
1. **Start Session (`POST /v1/sessions/start`)**:
   - Extension signs the request (`{ deviceId, mode, plannedFocusMinutes, startedAt }`) with its ECDSA P-256 private key.
   - Server verifies no overlapping active session exists for `userId`, issues a short-lived HMAC/JWT `sessionTicket`, and records `status = 'active'` with `startedAt`.
2. **Periodic Heartbeat (`POST /v1/sessions/heartbeat`, every 5 minutes)**:
   - Triggered by a `chrome.alarms` listener in `service-worker.js` while `isBlockingEnforced(session)` is true (skipping Pomodoro break windows).
   - Proves the browser profile remained open during the session and caps offline clock drift.
3. **Complete Session (`POST /v1/sessions/complete`)**:
   - Server checks `serverNow - serverStartedAt >= plannedFocusMinutes * 0.95` (for `single` mode) or `totalElapsed >= totalFocus + breaks` (for `pomodoro` mode), verifies heartbeat continuity, and enforces a realistic daily cap (e.g., max 16 focus hours per UTC/local day).
   - Server credits **only verified focus minutes** (excluding Pomodoro break minutes) to the database and leaderboard sorted sets, and can optionally co-sign a **Server-Attested Streak Token** (`LKN2`) for public badge verification.

### B. Optional Device Identity Keypair (for Leaderboard Auth)
- While Lockin's local Streak Badges (`1-day`, `3-day`, `7-day`, `14-day`, `30-day`, `100-day`) live cleanly in `chrome.storage.local` via `src/core/badges.js`, adding a networked leaderboard benefits from generating an ECDSA P-256 keypair in Web Crypto on registration (`POST /v1/devices/register`), uploading only `{ deviceId, publicKeyJwk, handle }` (`privateKeyJwk` never leaves `chrome.storage.local`).
- Every session start/heartbeat/completion request is signed with `privateKeyJwk` and verified server-side against `publicKeyJwk`, preventing impersonation of another user's `deviceId`.

---

## 3. Recommended Infrastructure Stack

| Layer | Recommended Option | Alternative | Role |
| :--- | :--- | :--- | :--- |
| **API / Compute** | **Cloudflare Workers** (or Supabase Edge Functions) | Fly.io / Cloud Run (Node/Go) | Stateless request verification, ECDSA signature checks, rate limiting |
| **Primary Database** | **Supabase Postgres** (or Neon Postgres) | Cloudflare D1 (SQLite) | Source of truth for users, devices, attested sessions, tokens, and groups |
| **Leaderboard Index** | **Upstash Redis** (Sorted Sets) | Postgres `MATERIALIZED VIEW` (<10k MAU) | Sub-millisecond `ZINCRBY`, `ZREVRANGE`, and `ZREVRANK` queries |
| **Auth (Optional)** | Device ECDSA Keypair (zero friction) | `chrome.identity` OAuth (Google) | Anonymous local handle vs cross-device profile merge |
| **Edge Cache** | Cloudflare Cache / KV (30–60s TTL) | In-memory worker cache | Absorbs popup-open read bursts for Top 50 boards |

> **Small-scale shortcut (<5,000 MAU)**: You can omit Redis entirely and run purely on **Supabase Postgres** (indexed `focus_minutes_weekly` / `focus_minutes_daily` columns + a 60-second edge cache), adding Upstash Redis only when `ORDER BY` queries exceed ~20ms.

---

## 4. Data Model

### PostgreSQL Schema

```sql
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  handle TEXT NOT NULL UNIQUE,
  auth_subject TEXT UNIQUE, -- nullable; set only if user links OAuth
  timezone TEXT NOT NULL DEFAULT 'UTC',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE devices (
  device_id TEXT PRIMARY KEY, -- 16-char SHA-256 thumbprint from tokens.js
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key_jwk JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE focus_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  mode TEXT NOT NULL CHECK (mode IN ('single', 'pomodoro')),
  planned_focus_minutes INT NOT NULL,
  verified_focus_minutes INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'stopped_early', 'expired')),
  started_at TIMESTAMPTZ NOT NULL,
  last_heartbeat_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE TABLE streak_badges (
  badge_id TEXT NOT NULL, -- e.g. day-1, day-3, day-7, day-14, day-30, day-100
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  times_earned INT NOT NULL DEFAULT 1,
  first_unlocked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, badge_id)
);

CREATE TABLE leaderboard_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,
  owner_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE group_members (
  group_id UUID NOT NULL REFERENCES leaderboard_groups(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);
```

### Redis Sorted Sets (High-Scale Ranking)

- `lb:daily:YYYY-MM-DD` (score = verified focus minutes today, `EXPIRE` 48h)
- `lb:weekly:YYYY-Www` (score = verified focus minutes this ISO week, `EXPIRE` 14d)
- `lb:alltime` (score = cumulative verified focus minutes)
- `lb:streak` (score = current verified streak days)
- `lb:group:<groupId>:weekly:YYYY-Www` (group-scoped weekly rankings)

On session completion:
```text
ZINCRBY lb:daily:2026-12-10 <minutes> <userId>
ZINCRBY lb:weekly:2026-W50 <minutes> <userId>
ZINCRBY lb:alltime <minutes> <userId>
ZADD    lb:streak <currentStreak> <userId>
```

---

## 5. API Surface & Sync Pattern

Keep traffic minimal — **no WebSockets required**. Fetch leaderboard snapshots only when the user opens the Leaderboard/Activity view (cached at the edge for 30–60 seconds):

- `POST /v1/devices/register` — Register `deviceId`, `publicKeyJwk`, and chosen `handle`.
- `POST /v1/sessions/start` — Mint server-attested `sessionTicket`.
- `POST /v1/sessions/heartbeat` — Update `last_heartbeat_at`.
- `POST /v1/sessions/complete` — Validate elapsed time, update Postgres + Redis, optionally submit newly minted `LKN1` streak tokens.
- `GET /v1/leaderboard?window=daily|weekly|alltime|streak&groupId=...` — Returns Top 50 entries plus the caller's exact rank (`ZREVRANK`) and surrounding 2 neighbors.
- `POST /v1/groups` & `POST /v1/groups/join` — Create or join private friend/team boards via invite code.

---

## 6. Cost & Scaling Estimates

| Scale | Requests / Day | Recommended Tier | Estimated Monthly Cost |
| :--- | :--- | :--- | :--- |
| **MVP (<5k MAU)** | ~50k | Cloudflare Workers Free + Supabase Free (or D1) | **$0 / month** |
| **Growth (5k–50k MAU)** | ~500k | Cloudflare Workers Paid (\$5) + Supabase Pro (\$25) or D1 + Upstash Pay-as-you-go | **\$15–\$35 / month** |
| **Scale (50k–250k MAU)** | ~2.5M | Workers Paid + Managed Postgres + Upstash Redis + 30s Edge Cache | **\$50–\$100 / month** |

---

## 7. Phased Rollout Roadmap

1. **Phase 1 (Implemented Now)**: Local collectible Streak Badges (`1-day`, `3-day`, `7-day`, `14-day`, `30-day`, `100-day` in `src/core/badges.js`) with geometric SVG awards and progress tracking.
2. **Phase 2 (MVP Backend)**: Deploy Cloudflare Worker + D1/Postgres schema with `/v1/devices/register` (ECDSA P-256 device keypair), session attestation endpoints, and Top 50 weekly/all-time focus boards.
3. **Phase 3 (Social & Scaling)**: Add Upstash Redis sorted sets, private invite-code groups, and optional `chrome.identity` account linking.
