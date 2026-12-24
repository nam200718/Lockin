/**
 * Zero-dependency Supabase Realtime client using Phoenix Protocol v1.0.0 WebSockets.
 * Supports Broadcast, Presence (state + diff merge), Postgres Changes, heartbeat, and reconnect.
 */

import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './leaderboard-config.js';

function toRealtimeWsUrl(supabaseUrl, publishableKey) {
  const base = String(supabaseUrl || '').replace(/\/+$/, '');
  const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${wsBase}/realtime/v1/websocket?apikey=${encodeURIComponent(publishableKey)}&vsn=1.0.0`;
}

/**
 * Merges Phoenix presence_state / presence_diff maps into a flat list of metas.
 * @param {Record<string, { metas?: object[] }>} state
 */
export function flattenPresenceState(state) {
  const result = [];
  for (const [key, entry] of Object.entries(state || {})) {
    const metas = Array.isArray(entry?.metas) ? entry.metas : [];
    for (const meta of metas) {
      result.push({ key, ...meta });
    }
  }
  return result;
}

export function createRealtimeClient({
  supabaseUrl = SUPABASE_URL,
  publishableKey = SUPABASE_PUBLISHABLE_KEY,
  accessToken = null,
  WebSocketImpl = globalThis.WebSocket,
  heartbeatMs = 25_000,
  reconnectBaseMs = 1_500,
  onStatus = () => {}
} = {}) {
  let ws = null;
  let refCounter = 1;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let manuallyClosed = false;
  let currentToken = accessToken;

  const channels = new Map();

  function nextRef() {
    return String(refCounter++);
  }

  function sendRaw(frame) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(frame));
      return true;
    }
    return false;
  }

  function sendJoin(ch) {
    const joinRef = nextRef();
    ch.joinRef = joinRef;
    const config = {
      broadcast: { ack: false, self: false },
      presence: ch.presenceKey ? { enabled: true, key: ch.presenceKey } : { enabled: false },
      postgres_changes: ch.postgresChanges || [],
      private: Boolean(ch.isPrivate)
    };
    const payload = { config };
    if (currentToken) {
      payload.access_token = currentToken;
    }
    sendRaw({
      topic: ch.topic,
      event: 'phx_join',
      payload,
      ref: joinRef,
      join_ref: joinRef
    });
  }

  function applyPresenceDiff(ch, diff) {
    const next = { ...ch.presenceState };
    for (const [key, entry] of Object.entries(diff?.leaves || {})) {
      const leaveRefs = new Set((entry?.metas || []).map((m) => m.phx_ref));
      const existing = next[key]?.metas || [];
      const kept = existing.filter((m) => !leaveRefs.has(m.phx_ref));
      if (kept.length === 0) delete next[key];
      else next[key] = { metas: kept };
    }
    for (const [key, entry] of Object.entries(diff?.joins || {})) {
      next[key] = { metas: Array.isArray(entry?.metas) ? entry.metas : [] };
    }
    ch.presenceState = next;
    ch.emit('presence_sync', flattenPresenceState(ch.presenceState));
  }

  function handleMessage(rawData) {
    let msg;
    try {
      msg = JSON.parse(String(rawData));
    } catch {
      return;
    }
    const { topic, event, payload } = msg;
    if (!topic) return;

    const ch = channels.get(topic);
    if (!ch) return;

    if (event === 'phx_reply') {
      if (payload?.status === 'ok') {
        ch.joined = true;
        ch.emit('subscribed', payload.response || {});
        if (ch.pendingPresenceTrack) {
          ch.track(ch.pendingPresenceTrack);
        }
      } else {
        ch.joined = false;
        ch.emit('error', payload?.response || { message: 'Channel join rejected' });
      }
      return;
    }

    if (event === 'broadcast') {
      ch.emit(`broadcast:${payload?.event || ''}`, payload?.payload ?? payload);
      ch.emit('broadcast', payload);
      return;
    }

    if (event === 'presence_state') {
      ch.presenceState = payload && typeof payload === 'object' ? payload : {};
      ch.emit('presence_sync', flattenPresenceState(ch.presenceState));
      return;
    }

    if (event === 'presence_diff') {
      applyPresenceDiff(ch, payload);
      return;
    }

    if (event === 'postgres_changes') {
      ch.emit('postgres_changes', payload?.data || payload);
      return;
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
      sendRaw({
        topic: 'phoenix',
        event: 'heartbeat',
        payload: {},
        ref: nextRef()
      });
    }, heartbeatMs);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function scheduleReconnect() {
    if (manuallyClosed || reconnectTimer) return;
    const delay = Math.min(20_000, reconnectBaseMs * Math.pow(2, reconnectAttempts));
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (manuallyClosed) return;
    if (typeof WebSocketImpl !== 'function') {
      onStatus('unavailable');
      return;
    }
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
      return;
    }

    onStatus('connecting');
    const url = toRealtimeWsUrl(supabaseUrl, publishableKey);
    const socket = new WebSocketImpl(url);
    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      reconnectAttempts = 0;
      onStatus('connected');
      startHeartbeat();
      for (const ch of channels.values()) {
        sendJoin(ch);
      }
    };

    socket.onmessage = (evt) => {
      if (ws !== socket) return;
      handleMessage(evt.data);
    };

    socket.onerror = () => {
      if (ws !== socket) return;
      onStatus('error');
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      stopHeartbeat();
      for (const ch of channels.values()) {
        ch.joined = false;
      }
      onStatus('closed');
      if (!manuallyClosed) {
        scheduleReconnect();
      }
    };
  }

  function setAccessToken(nextToken) {
    currentToken = nextToken || null;
    if (!currentToken) return;
    for (const ch of channels.values()) {
      sendRaw({
        topic: ch.topic,
        event: 'access_token',
        payload: { access_token: currentToken },
        ref: nextRef(),
        join_ref: ch.joinRef
      });
    }
  }

  function channel(topicName, { isPrivate = false, presenceKey = null, postgresChanges = [] } = {}) {
    const topic = topicName.startsWith('realtime:') ? topicName : `realtime:${topicName}`;
    if (channels.has(topic)) {
      return channels.get(topic);
    }

    const listeners = new Map();
    const ch = {
      topic,
      isPrivate,
      presenceKey,
      postgresChanges,
      joinRef: null,
      joined: false,
      presenceState: {},
      pendingPresenceTrack: null,

      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(fn);
        return ch;
      },

      emit(event, data) {
        const set = listeners.get(event);
        if (!set) return;
        for (const fn of set) {
          try {
            fn(data);
          } catch {
            // Keep dispatch resilient
          }
        }
      },

      subscribe() {
        channels.set(topic, ch);
        if (ws && ws.readyState === 1) {
          sendJoin(ch);
        } else {
          connect();
        }
        return ch;
      },

      track(payload) {
        ch.pendingPresenceTrack = payload;
        if (!ch.joined) return false;
        return sendRaw({
          topic: ch.topic,
          event: 'presence',
          payload: { type: 'presence', event: 'track', payload },
          ref: nextRef(),
          join_ref: ch.joinRef
        });
      },

      broadcast(event, payload = {}) {
        return sendRaw({
          topic: ch.topic,
          event: 'broadcast',
          payload: { type: 'broadcast', event, payload },
          ref: nextRef(),
          join_ref: ch.joinRef
        });
      },

      leave() {
        channels.delete(topic);
        if (ch.joined) {
          sendRaw({
            topic: ch.topic,
            event: 'phx_leave',
            payload: {},
            ref: nextRef(),
            join_ref: ch.joinRef
          });
        }
        ch.joined = false;
      }
    };

    channels.set(topic, ch);
    return ch;
  }

  function disconnect() {
    manuallyClosed = true;
    stopHeartbeat();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    for (const ch of channels.values()) {
      ch.joined = false;
    }
    channels.clear();
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
      ws = null;
    }
    onStatus('closed');
  }

  return {
    connect,
    disconnect,
    channel,
    setAccessToken
  };
}
