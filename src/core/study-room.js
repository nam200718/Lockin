/**
 * Pure helpers for Dual-Mode Study Together rooms (built-in WebRTC video + progress sync).
 */

import { getActivePhase, isBreakPhase, isSessionActive } from './session.js';

export const MAX_ROOM_PARTICIPANTS = 6;
export const TALKY_PREFIX = 'https://talky.io/Lockin-';
export const ROOM_CODE_REGEX = /^[A-Z0-9]{8}$/;

export const STUDY_TOPICS = Object.freeze([
  'General Focus',
  'Computer Science',
  'Math & Physics',
  'Language Learning',
  'Exam Prep',
  'Writing & Research',
  'Business & Econ',
  'Design & Creative'
]);

/**
 * Extracts and validates an 8-character uppercase room code from:
 * - raw code: "ABCDEFGH"
 * - prefixed code: "Lockin-ABCDEFGH"
 * - full Talky URL: "https://talky.io/Lockin-ABCDEFGH"
 * @param {string} raw
 * @returns {{ ok: boolean, roomCode: string, error: string }}
 */
export function normalizeRoomCode(raw) {
  let str = String(raw ?? '').trim();
  if (!str) {
    return { ok: false, roomCode: '', error: 'Enter an 8-character room code or Talky link.' };
  }

  const queryMatch = str.match(/[?&]room=([A-Za-z0-9]{8})(?:[&#]|$)/i);
  const urlMatch = str.match(/talky\.io\/(?:lockin-)?([A-Za-z0-9]{8})/i);
  if (queryMatch) {
    str = queryMatch[1];
  } else if (urlMatch) {
    str = urlMatch[1];
  } else {
    str = str.replace(/^lockin-/i, '');
  }

  const code = str.toUpperCase();
  if (!ROOM_CODE_REGEX.test(code)) {
    return {
      ok: false,
      roomCode: '',
      error: 'Room code must be 8 letters or numbers (e.g. ABCDEFGH).'
    };
  }
  return { ok: true, roomCode: code, error: '' };
}

/**
 * Builds the built-in Lockin WebRTC Video Room URL for a room code.
 * @param {string} roomCode
 * @param {string} [baseUrl='src/room/room.html']
 * @returns {string}
 */
export function buildLockinRoomUrl(roomCode, baseUrl = 'src/room/room.html') {
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized.ok) {
    throw new Error(normalized.error);
  }
  const sep = String(baseUrl).includes('?') ? '&' : '?';
  return `${baseUrl}${sep}room=${normalized.roomCode}`;
}

/**
 * Builds the direct Talky P2P video room link for a Lockin room code.
 * @param {string} roomCode
 * @returns {string}
 */
export function buildTalkyUrl(roomCode) {
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized.ok) {
    throw new Error(normalized.error);
  }
  return `${TALKY_PREFIX}${normalized.roomCode}`;
}

/**
 * Computes normalized focus progress percentage and status from a local Lockin session.
 * @param {object|null} session
 * @param {number} [now=Date.now()]
 * @returns {{ status: 'idle'|'focusing'|'break', progressPct: number, endsAt: number|null, mode: string|null }}
 */
export function computeFocusProgress(session, now = Date.now()) {
  if (!session || !isSessionActive(session, now)) {
    return { status: 'idle', progressPct: 0, endsAt: null, mode: null };
  }
  const phase = getActivePhase(session, now);
  if (!phase) {
    return { status: 'idle', progressPct: 0, endsAt: null, mode: null };
  }
  const durationMs = Math.max(1, phase.endsAt - phase.startsAt);
  const elapsedMs = Math.max(0, Math.min(durationMs, now - phase.startsAt));
  const progressPct = Math.round((elapsedMs / durationMs) * 100);
  return {
    status: isBreakPhase(phase) ? 'break' : 'focusing',
    progressPct,
    endsAt: phase.endsAt,
    mode: session.mode === 'pomodoro' ? 'pomodoro' : 'single'
  };
}
