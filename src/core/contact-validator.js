/**
 * Pure validator & platform detector for protected Contact Handles.
 * Supports Phone (VN & E.164), Zalo, Messenger, Facebook, Email, Telegram, Discord, Instagram.
 */

export const CONTACT_TYPE_LABELS = Object.freeze({
  phone: 'Phone',
  zalo: 'Zalo',
  messenger: 'Messenger',
  facebook: 'Facebook',
  email: 'Email',
  telegram: 'Telegram',
  discord: 'Discord',
  instagram: 'Instagram',
  other: 'Contact'
});

const PLACEHOLDERS = new Set([
  'none',
  'n/a',
  'na',
  'nil',
  'null',
  'test',
  'testing',
  'asdf',
  'qwerty',
  '1234',
  '12345',
  '123456',
  '12345678',
  '0000000000',
  'xxx',
  'no',
  'nope',
  'unknown',
  'tbd'
]);

const EMAIL_REGEX = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}$/;
const UNSAFE_SCHEME_REGEX = /^(javascript|data|vbscript|file|blob):/i;
const URL_LIKE_REGEX = /^(?:https?:\/\/)?(?:www\.|m\.)?([a-z0-9.-]+\.[a-z]{2,})(\/.*)?$/i;
const PHONE_CLEAN_REGEX = /^\+?[\d\s().-]{8,22}$/;
const HANDLE_TOKEN_REGEX = /^@?[A-Za-z0-9._-]{3,40}$/;

function isRepeatedDigits(digits) {
  return /^(\d)\1{6,}$/.test(digits);
}

/**
 * Validates and classifies a user-entered Contact Handle.
 * @param {string} rawInput
 * @returns {{ ok: boolean, normalized: string, type: string, label: string, error: string }}
 */
export function validateContactHandle(rawInput) {
  const normalized = String(rawInput ?? '').trim().replace(/\s+/g, ' ');
  if (!normalized) {
    return {
      ok: false,
      normalized: '',
      type: 'other',
      label: '',
      error: 'Please enter a contact handle (Phone, Zalo, Messenger, Facebook, Email, etc.).'
    };
  }
  if (normalized.length > 200) {
    return {
      ok: false,
      normalized,
      type: 'other',
      label: '',
      error: 'Contact handle must be 200 characters or fewer.'
    };
  }
  if (normalized.length < 3) {
    return {
      ok: false,
      normalized,
      type: 'other',
      label: '',
      error: 'Contact handle is too short.'
    };
  }
  if (UNSAFE_SCHEME_REGEX.test(normalized)) {
    return {
      ok: false,
      normalized,
      type: 'other',
      label: '',
      error: 'Unsafe link scheme is not allowed.'
    };
  }

  const lower = normalized.toLowerCase();
  if (PLACEHOLDERS.has(lower)) {
    return {
      ok: false,
      normalized,
      type: 'other',
      label: '',
      error: 'Please enter a real contact handle instead of a placeholder.'
    };
  }

  // Email
  if (EMAIL_REGEX.test(normalized)) {
    return { ok: true, normalized: normalized.toLowerCase(), type: 'email', label: CONTACT_TYPE_LABELS.email, error: '' };
  }

  // Explicit platform prefixes e.g. "zalo: 0912345678", "telegram: @alice", "discord: alice#1234", "ig: @alice"
  const prefixMatch = normalized.match(/^(zalo|fb|facebook|messenger|msg|tg|telegram|discord|ig|instagram|phone|sdt|tel)\s*[:\-]\s*(.+)$/i);
  if (prefixMatch) {
    const rawPrefix = prefixMatch[1].toLowerCase();
    const value = prefixMatch[2].trim();
    if (!value || value.length < 3 || PLACEHOLDERS.has(value.toLowerCase())) {
      return {
        ok: false,
        normalized,
        type: 'other',
        label: '',
        error: 'Please enter a valid contact value after the platform label.'
      };
    }

    if (rawPrefix === 'zalo') {
      const digits = value.replace(/\D/g, '');
      if ((PHONE_CLEAN_REGEX.test(value) && digits.length >= 9 && digits.length <= 15 && !isRepeatedDigits(digits)) || /^https?:\/\/zalo\.me\//i.test(value) || HANDLE_TOKEN_REGEX.test(value)) {
        return { ok: true, normalized, type: 'zalo', label: CONTACT_TYPE_LABELS.zalo, error: '' };
      }
      return { ok: false, normalized, type: 'zalo', label: '', error: 'Enter a valid Zalo phone number or zalo.me link.' };
    }
    if (rawPrefix === 'phone' || rawPrefix === 'sdt' || rawPrefix === 'tel') {
      const digits = value.replace(/\D/g, '');
      if (PHONE_CLEAN_REGEX.test(value) && digits.length >= 8 && digits.length <= 15 && !isRepeatedDigits(digits)) {
        return { ok: true, normalized: value, type: 'phone', label: CONTACT_TYPE_LABELS.phone, error: '' };
      }
      return { ok: false, normalized, type: 'phone', label: '', error: 'Enter a valid phone number (8–15 digits).' };
    }
    if (rawPrefix === 'fb' || rawPrefix === 'facebook') {
      return { ok: true, normalized, type: 'facebook', label: CONTACT_TYPE_LABELS.facebook, error: '' };
    }
    if (rawPrefix === 'messenger' || rawPrefix === 'msg') {
      return { ok: true, normalized, type: 'messenger', label: CONTACT_TYPE_LABELS.messenger, error: '' };
    }
    if (rawPrefix === 'tg' || rawPrefix === 'telegram') {
      return { ok: true, normalized, type: 'telegram', label: CONTACT_TYPE_LABELS.telegram, error: '' };
    }
    if (rawPrefix === 'discord') {
      if (/^[A-Za-z0-9._#-]{3,40}$/.test(value) || /discord\.(gg|com)\//i.test(value)) {
        return { ok: true, normalized, type: 'discord', label: CONTACT_TYPE_LABELS.discord, error: '' };
      }
      return { ok: false, normalized, type: 'discord', label: '', error: 'Enter a valid Discord username or invite link.' };
    }
    if (rawPrefix === 'ig' || rawPrefix === 'instagram') {
      return { ok: true, normalized, type: 'instagram', label: CONTACT_TYPE_LABELS.instagram, error: '' };
    }
  }

  // Known social URLs (with or without https://)
  const urlMatch = normalized.match(URL_LIKE_REGEX);
  if (urlMatch) {
    const host = urlMatch[1].toLowerCase();
    const path = String(urlMatch[2] || '').trim();
    if (host === 'zalo.me' && path.length > 1) {
      return { ok: true, normalized, type: 'zalo', label: CONTACT_TYPE_LABELS.zalo, error: '' };
    }
    if ((host === 'm.me' || host === 'messenger.com') && path.length > 1) {
      return { ok: true, normalized, type: 'messenger', label: CONTACT_TYPE_LABELS.messenger, error: '' };
    }
    if ((host === 'facebook.com' || host === 'fb.com') && path.length > 1) {
      return { ok: true, normalized, type: 'facebook', label: CONTACT_TYPE_LABELS.facebook, error: '' };
    }
    if ((host === 't.me' || host === 'telegram.me') && path.length > 1) {
      return { ok: true, normalized, type: 'telegram', label: CONTACT_TYPE_LABELS.telegram, error: '' };
    }
    if ((host === 'discord.gg' || host === 'discord.com') && path.length > 1) {
      return { ok: true, normalized, type: 'discord', label: CONTACT_TYPE_LABELS.discord, error: '' };
    }
    if (host === 'instagram.com' && path.length > 1) {
      return { ok: true, normalized, type: 'instagram', label: CONTACT_TYPE_LABELS.instagram, error: '' };
    }
    if (/^https?:\/\//i.test(normalized) && path.length > 1) {
      return { ok: true, normalized, type: 'other', label: CONTACT_TYPE_LABELS.other, error: '' };
    }
  }

  // Standalone phone number (Vietnam 0x/+84 or international E.164 8-15 digits)
  if (PHONE_CLEAN_REGEX.test(normalized)) {
    const digits = normalized.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15 && !isRepeatedDigits(digits)) {
      return { ok: true, normalized, type: 'phone', label: CONTACT_TYPE_LABELS.phone, error: '' };
    }
    return {
      ok: false,
      normalized,
      type: 'phone',
      label: '',
      error: 'Enter a valid phone number (8–15 digits).'
    };
  }

  // Reject vague single words without platform prefix / URL / phone / email / @handle
  if (/^@[A-Za-z0-9._-]{3,32}$/.test(normalized)) {
    return { ok: true, normalized, type: 'other', label: CONTACT_TYPE_LABELS.other, error: '' };
  }

  return {
    ok: false,
    normalized,
    type: 'other',
    label: '',
    error: 'Use a phone number, email, social link (zalo.me, fb.com, m.me, t.me), or prefix like "Zalo: 0912345678".'
  };
}
