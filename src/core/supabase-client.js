/**
 * Zero-dependency Supabase client for Lockin Phase 2 (Auth, PostgREST, RPC, Storage, Edge Functions).
 * Uses only the public project URL and publishable key.
 */

import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './leaderboard-config.js';

const TOKEN_REFRESH_SKEW_SEC = 90;

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

async function parseJsonSafe(res) {
  const text = await res.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function extractErrorMessage(data, fallback) {
  if (!data) return fallback;
  return String(
    data.error_description ||
    data.msg ||
    data.message ||
    data.error ||
    data.hint ||
    fallback
  );
}

/**
 * @param {object} [opts]
 * @param {string} [opts.supabaseUrl]
 * @param {string} [opts.publishableKey]
 * @param {typeof fetch} [opts.fetchFn]
 * @param {() => Promise<object|null>} [opts.getSession]
 * @param {(session: object|null) => Promise<void>} [opts.setSession]
 */
export function createSupabaseClient({
  supabaseUrl = SUPABASE_URL,
  publishableKey = SUPABASE_PUBLISHABLE_KEY,
  fetchFn = globalThis.fetch,
  getSession = async () => null,
  setSession = async () => {}
} = {}) {
  const baseUrl = trimSlash(supabaseUrl);
  let refreshPromise = null;

  function ensureFetch() {
    if (typeof fetchFn !== 'function') {
      throw new Error('Fetch API is unavailable.');
    }
    return fetchFn;
  }

  function baseHeaders({ accessToken = null, contentType = 'application/json', extra = {} } = {}) {
    const headers = {
      apikey: publishableKey,
      ...extra
    };
    if (contentType) {
      headers['Content-Type'] = contentType;
    }
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    return headers;
  }

  async function refreshSession(current) {
    if (!current?.refresh_token) return null;
    if (refreshPromise) return refreshPromise;

    refreshPromise = (async () => {
      try {
        const res = await ensureFetch()(`${baseUrl}/auth/v1/token?grant_type=refresh_token`, {
          method: 'POST',
          headers: baseHeaders(),
          body: JSON.stringify({ refresh_token: current.refresh_token })
        });
        const data = await parseJsonSafe(res);
        if (!res.ok || !data?.access_token || !data?.refresh_token) {
          await setSession(null);
          return null;
        }
        const nextSession = {
          access_token: data.access_token,
          refresh_token: data.refresh_token,
          expires_at: data.expires_at ?? Math.floor(Date.now() / 1000) + (data.expires_in ?? 3600),
          expires_in: data.expires_in ?? 3600,
          token_type: data.token_type || 'bearer',
          profile: current.profile || null,
          contact: current.contact || null
        };
        await setSession(nextSession);
        return nextSession;
      } finally {
        refreshPromise = null;
      }
    })();

    return refreshPromise;
  }

  async function getValidAccessToken({ required = true } = {}) {
    const current = await getSession();
    if (!current?.access_token) {
      if (required) throw new Error('Please sign in to use this feature.');
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = Number(current.expires_at || 0);
    if (expiresAt > 0 && expiresAt - nowSec <= TOKEN_REFRESH_SKEW_SEC) {
      const refreshed = await refreshSession(current);
      if (!refreshed?.access_token) {
        if (required) throw new Error('Session expired. Please sign in again.');
        return null;
      }
      return refreshed.access_token;
    }
    return current.access_token;
  }

  async function callEdgeFunction(fnName, body = {}, { useAuth = false } = {}) {
    const accessToken = useAuth ? await getValidAccessToken({ required: false }) : null;
    const res = await ensureFetch()(`${baseUrl}/functions/v1/${fnName}`, {
      method: 'POST',
      headers: baseHeaders({ accessToken }),
      body: JSON.stringify(body)
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      throw new Error(extractErrorMessage(data, `Request failed (${res.status}).`));
    }
    return data;
  }

  async function rest(path, { method = 'GET', body = undefined, prefer = '', auth = true } = {}) {
    const token = await getValidAccessToken({ required: auth });
    const extra = prefer ? { Prefer: prefer } : {};
    const res = await ensureFetch()(`${baseUrl}/rest/v1/${path}`, {
      method,
      headers: baseHeaders({
        accessToken: token,
        contentType: body !== undefined ? 'application/json' : null,
        extra
      }),
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (res.status === 204) return null;
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      throw new Error(extractErrorMessage(data, `Database request failed (${res.status}).`));
    }
    return data;
  }

  async function rpc(fnName, params = {}) {
    return await rest(`rpc/${fnName}`, { method: 'POST', body: params, auth: true });
  }

  async function uploadStudyProof({ roomCode, userId, fileName, bytes, contentType = 'image/jpeg' }) {
    const token = await getValidAccessToken({ required: true });
    const safeFile = String(fileName || `proof_${Date.now()}.jpg`).replace(/[^A-Za-z0-9._-]/g, '_');
    const storagePath = `${String(roomCode).toUpperCase()}/${userId}/${safeFile}`;
    const res = await ensureFetch()(`${baseUrl}/storage/v1/object/study-proofs/${storagePath}`, {
      method: 'POST',
      headers: baseHeaders({
        accessToken: token,
        contentType,
        extra: { 'x-upsert': 'false' }
      }),
      body: bytes
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      throw new Error(extractErrorMessage(data, `Upload failed (${res.status}).`));
    }
    return { path: storagePath, data };
  }

  async function createSignedProofUrl(storagePath, expiresIn = 1800) {
    const token = await getValidAccessToken({ required: true });
    const res = await ensureFetch()(`${baseUrl}/storage/v1/object/sign/study-proofs/${storagePath}`, {
      method: 'POST',
      headers: baseHeaders({ accessToken: token }),
      body: JSON.stringify({ expiresIn })
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data?.signedURL) {
      return null;
    }
    const rel = String(data.signedURL);
    if (/^https?:\/\//i.test(rel)) return rel;
    return `${baseUrl}/storage/v1${rel.startsWith('/') ? rel : `/${rel}`}`;
  }

  return {
    baseUrl,
    publishableKey,
    getValidAccessToken,
    refreshSession,
    callEdgeFunction,
    rest,
    rpc,
    uploadStudyProof,
    createSignedProofUrl,

    // --- Auth & Account ---
    async signup({ username, password, contactHandle = '', contactType = 'other' }) {
      const data = await callEdgeFunction('auth-username', {
        action: 'signup',
        username,
        password,
        contactHandle,
        contactType
      });
      if (!data?.session?.access_token) {
        throw new Error(data?.error || 'Sign up succeeded, please sign in.');
      }
      const fullSession = {
        ...data.session,
        profile: data.profile || null,
        contact: data.contact || null
      };
      await setSession(fullSession);
      return fullSession;
    },

    async login({ username, password }) {
      const data = await callEdgeFunction('auth-username', {
        action: 'login',
        username,
        password
      });
      if (!data?.session?.access_token) {
        throw new Error(data?.error || 'Invalid username or password.');
      }
      const fullSession = {
        ...data.session,
        profile: data.profile || null,
        contact: data.contact || null
      };
      await setSession(fullSession);
      return fullSession;
    },

    async logout() {
      const current = await getSession();
      if (current?.access_token) {
        try {
          await ensureFetch()(`${baseUrl}/auth/v1/logout`, {
            method: 'POST',
            headers: baseHeaders({ accessToken: current.access_token })
          });
        } catch {
          // Always clear local session on logout
        }
      }
      await setSession(null);
    },

    async getMyProfile() {
      const current = await getSession();
      const uid = current?.profile?.id;
      if (!uid) return null;
      const rows = await rest(`profiles?id=eq.${encodeURIComponent(uid)}&select=*`);
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },

    async getMyContact() {
      const current = await getSession();
      const uid = current?.profile?.id;
      if (!uid) return null;
      const rows = await rest(`user_contacts?user_id=eq.${encodeURIComponent(uid)}&select=contact_handle,contact_type,updated_at`);
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },

    async upsertMyContact({ userId, contactHandle, contactType }) {
      const rows = await rest('user_contacts?on_conflict=user_id', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: {
          user_id: userId,
          contact_handle: contactHandle,
          contact_type: contactType,
          updated_at: new Date().toISOString()
        }
      });
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },

    async updatePresence({ userId, status, focusStartedAt = null, focusEndsAt = null, focusMode = null, leaderboardDeviceId = undefined }) {
      const patch = {
        presence_status: status,
        current_focus_started_at: focusStartedAt,
        current_focus_ends_at: focusEndsAt,
        current_focus_mode: focusMode,
        last_seen_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      if (leaderboardDeviceId !== undefined) {
        patch.leaderboard_device_id = leaderboardDeviceId;
      }
      await rest(`profiles?id=eq.${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        body: patch
      });
    },

    // --- Friends ---
    async searchProfiles(query) {
      const q = String(query || '').trim().replace(/[%*,()]/g, '');
      if (!q) return [];
      const upper = q.toUpperCase();
      const encoded = encodeURIComponent(q);
      const filter = /^LK[A-Z0-9]{2,6}$/.test(upper)
        ? `or=(short_code.eq.${encodeURIComponent(upper)},username.ilike.*${encoded}*)`
        : `or=(username.ilike.*${encoded}*,short_code.ilike.*${encodeURIComponent(upper)}*)`;
      return await rest(
        `profiles?${filter}&select=id,username,short_code,presence_status,current_focus_ends_at,last_seen_at&limit=12`
      );
    },

    async listFriendships(myId) {
      const rows = await rest(
        `friendships?or=(requester_id.eq.${encodeURIComponent(myId)},addressee_id.eq.${encodeURIComponent(myId)})&select=id,requester_id,addressee_id,status,created_at,requester:profiles!friendships_requester_id_fkey(id,username,short_code,presence_status,current_focus_ends_at,last_seen_at),addressee:profiles!friendships_addressee_id_fkey(id,username,short_code,presence_status,current_focus_ends_at,last_seen_at)&order=updated_at.desc`
      );
      return Array.isArray(rows) ? rows : [];
    },

    async sendFriendRequest(myId, targetUserId) {
      const rows = await rest('friendships', {
        method: 'POST',
        prefer: 'return=representation',
        body: { requester_id: myId, addressee_id: targetUserId, status: 'pending' }
      });
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },

    async respondFriendRequest(friendshipId, decision) {
      const rows = await rest(`friendships?id=eq.${encodeURIComponent(friendshipId)}`, {
        method: 'PATCH',
        prefer: 'return=representation',
        body: { status: decision, updated_at: new Date().toISOString() }
      });
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },

    async deleteFriendship(friendshipId) {
      await rest(`friendships?id=eq.${encodeURIComponent(friendshipId)}`, { method: 'DELETE' });
    },

    // --- Study Rooms ---
    async createStudyRoom(topic, visibility = 'friends') {
      return await rpc('create_study_room', { p_topic: topic, p_visibility: visibility });
    },

    async joinStudyRoomByCode(roomCode) {
      return await rpc('join_study_room_by_code', { p_room_code: roomCode });
    },

    async matchRandomStudyRoom(topic = 'Any') {
      return await rpc('match_random_study_room', { p_topic: topic });
    },

    async leaveStudyRoom(roomId) {
      return await rpc('leave_study_room', { p_room_id: roomId });
    },

    async getStudyRoomSnapshot(roomId) {
      const [rooms, members, events] = await Promise.all([
        rest(`study_rooms?id=eq.${encodeURIComponent(roomId)}&select=*`),
        rest(
          `study_room_members?room_id=eq.${encodeURIComponent(roomId)}&left_at=is.null&select=room_id,user_id,joined_at,focus_progress_pct,focus_status,cheer_count,profile:profiles(id,username,short_code,presence_status,current_focus_ends_at)`
        ),
        rest(
          `study_room_events?room_id=eq.${encodeURIComponent(roomId)}&select=id,room_id,user_id,event_type,target_user_id,proof_storage_path,proof_caption,created_at,author:profiles!study_room_events_user_id_fkey(username)&order=created_at.desc&limit=24`
        )
      ]);
      const room = Array.isArray(rooms) && rooms[0] ? rooms[0] : null;
      const safeEvents = Array.isArray(events) ? events : [];
      const proofs = await Promise.all(
        safeEvents
          .filter((e) => e.event_type === 'study_proof' && e.proof_storage_path)
          .slice(0, 12)
          .map(async (e) => ({
            ...e,
            signedUrl: await createSignedProofUrl(e.proof_storage_path, 1800)
          }))
      );
      return {
        room,
        members: Array.isArray(members) ? members : [],
        cheers: safeEvents.filter((e) => e.event_type === 'cheer').slice(0, 10),
        proofs
      };
    },

    async syncRoomProgress({ roomId, userId, focusStatus, focusProgressPct }) {
      await rest(
        `study_room_members?room_id=eq.${encodeURIComponent(roomId)}&user_id=eq.${encodeURIComponent(userId)}`,
        {
          method: 'PATCH',
          body: {
            focus_status: focusStatus,
            focus_progress_pct: Math.max(0, Math.min(100, Math.round(Number(focusProgressPct) || 0)))
          }
        }
      );
    },

    async inviteFriendToRoom({ roomId, inviterId, inviteeId }) {
      const rows = await rest('study_room_invites', {
        method: 'POST',
        prefer: 'return=representation',
        body: { room_id: roomId, inviter_id: inviterId, invitee_id: inviteeId, status: 'pending' }
      });
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },

    async listPendingRoomInvites(myId) {
      const rows = await rest(
        `study_room_invites?invitee_id=eq.${encodeURIComponent(myId)}&status=eq.pending&select=id,room_id,inviter_id,status,created_at,inviter:profiles!study_room_invites_inviter_id_fkey(username),room:study_rooms(id,room_code,topic,visibility,status)&order=created_at.desc`
      );
      return Array.isArray(rows) ? rows.filter((r) => r.room?.status === 'open') : [];
    },

    async acceptStudyRoomInvite(inviteId) {
      return await rpc('accept_study_room_invite', { p_invite_id: inviteId });
    },

    async declineStudyRoomInvite(inviteId) {
      await rest(`study_room_invites?id=eq.${encodeURIComponent(inviteId)}`, {
        method: 'PATCH',
        body: { status: 'declined' }
      });
    },

    async cheerRoomMember(roomId, targetUserId = null) {
      return await rpc('cheer_room_member', {
        p_room_id: roomId,
        p_target_user_id: targetUserId
      });
    },

    async recordStudyProofEvent({ roomId, userId, storagePath, caption = '' }) {
      const cleanCaption = String(caption || '').trim().slice(0, 80) || null;
      const rows = await rest('study_room_events', {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          room_id: roomId,
          user_id: userId,
          event_type: 'study_proof',
          proof_storage_path: storagePath,
          proof_caption: cleanCaption
        }
      });
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    },

    // --- Offline Meetups ---
    async listOfflineMeetups() {
      const [meetups, requests, hostContacts, reqContacts] = await Promise.all([
        rest(
          'offline_meetups?status=in.(open,full)&select=id,host_id,subject,location_text,start_time,end_time,max_seats,visibility,status,created_at,host:profiles!offline_meetups_host_id_fkey(id,username,short_code)&order=start_time.asc&limit=40'
        ),
        rest(
          'offline_meetup_requests?select=id,meetup_id,requester_id,status,created_at,requester:profiles!offline_meetup_requests_requester_id_fkey(id,username,short_code)&order=created_at.desc&limit=100'
        ),
        rest('offline_meetup_contacts?select=meetup_id,host_id,contact_handle,contact_type'),
        rest('offline_meetup_request_contacts?select=request_id,requester_id,contact_handle,contact_type')
      ]);

      return {
        meetups: Array.isArray(meetups) ? meetups : [],
        requests: Array.isArray(requests) ? requests : [],
        hostContacts: Array.isArray(hostContacts) ? hostContacts : [],
        requesterContacts: Array.isArray(reqContacts) ? reqContacts : []
      };
    },

    async createOfflineMeetup({ subject, locationText, startTime, endTime, maxSeats, visibility, contactHandle, contactType }) {
      return await rpc('create_offline_meetup', {
        p_subject: subject,
        p_location_text: locationText,
        p_start_time: startTime,
        p_end_time: endTime,
        p_max_seats: maxSeats,
        p_visibility: visibility,
        p_contact_handle: contactHandle,
        p_contact_type: contactType
      });
    },

    async cancelOfflineMeetup(meetupId) {
      await rest(`offline_meetups?id=eq.${encodeURIComponent(meetupId)}`, {
        method: 'PATCH',
        body: { status: 'cancelled', updated_at: new Date().toISOString() }
      });
    },

    async requestOfflineMeetup({ meetupId, contactHandle, contactType }) {
      return await rpc('request_offline_meetup', {
        p_meetup_id: meetupId,
        p_contact_handle: contactHandle,
        p_contact_type: contactType
      });
    },

    async respondOfflineMeetupRequest(requestId, decision) {
      return await rpc('respond_offline_meetup_request', {
        p_request_id: requestId,
        p_decision: decision
      });
    },

    // --- WebRTC ICE / TURN Config ---
    async getRtcIceConfig() {
      return await callEdgeFunction('rtc-ice-config', {}, { useAuth: true });
    },

    // --- On-Demand Activity Analysis ---
    async runActivityAnalysis(anonymizedPayload) {
      return await callEdgeFunction('activity-analysis', anonymizedPayload, { useAuth: false });
    }
  };
}
