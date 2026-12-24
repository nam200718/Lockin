import { CONTACT_TYPE_LABELS, validateContactHandle } from '../core/contact-validator.js';
import { MAX_ROOM_PARTICIPANTS, STUDY_TOPICS, buildLockinRoomUrl } from '../core/study-room.js';
import { createRealtimeClient } from '../core/supabase-realtime.js';

let authState = { signedIn: false, profile: null, contact: null, accessToken: null };
let activeTab = 'study';
let activeStudyMode = 'online';
let activeOfflineFilter = 'open';
let authMode = 'login';
let analysisWindowDays = 14;
let roomSnapshot = null;
let roomInvites = [];
let friendsData = { friends: [], incoming: [], outgoing: [] };
let offlineData = { meetups: [], requests: [], hostContacts: [], requesterContacts: [] };
let latestAnalysis = null;
let realtimeClient = null;
let roomChannel = null;
let webcamStream = null;
let hasHistoryPermission = false;
let toastTimer = null;

const $ = (id) => document.getElementById(id);

const els = {
  hubRealtimeDot: $('hub-realtime-dot'),
  hubAccountPill: $('hub-account-pill'),
  hubTabs: $('hub-tabs'),
  hubBanner: $('hub-banner'),
  hubToast: $('hub-toast'),

  tabStudy: $('tab-study'),
  tabFriends: $('tab-friends'),
  tabInsights: $('tab-insights'),
  tabAccount: $('tab-account'),

  studyAuthGate: $('study-auth-gate'),
  studyGotoAuthBtn: $('study-goto-auth-btn'),
  studyAuthedContent: $('study-authed-content'),
  studyModeSwitch: $('study-mode-switch'),
  onlinePanel: $('online-panel'),
  offlinePanel: $('offline-panel'),

  roomInvitesBox: $('room-invites-box'),
  roomInvitesCount: $('room-invites-count'),
  roomInvitesList: $('room-invites-list'),
  onlineLobby: $('online-lobby'),
  randomTopicSelect: $('random-topic-select'),
  randomMatchBtn: $('random-match-btn'),
  createTopicSelect: $('create-topic-select'),
  createVisSelect: $('create-vis-select'),
  createRoomBtn: $('create-room-btn'),
  joinCodeForm: $('join-code-form'),
  joinCodeInput: $('join-code-input'),

  onlineActiveRoom: $('online-active-room'),
  activeRoomCode: $('active-room-code'),
  copyRoomCodeBtn: $('copy-room-code-btn'),
  activeRoomTopic: $('active-room-topic'),
  activeRoomOccupancy: $('active-room-occupancy'),
  openVideoRoomBtn: $('open-video-room-btn'),
  cheerAllBtn: $('cheer-all-btn'),
  liveCheerFlash: $('live-cheer-flash'),
  roomMembersList: $('room-members-list'),
  refreshRoomBtn: $('refresh-room-btn'),
  roomInviteFriendsList: $('room-invite-friends-list'),
  proofCaptionInput: $('proof-caption-input'),
  proofFileInput: $('proof-file-input'),
  openWebcamBtn: $('open-webcam-btn'),
  webcamBox: $('webcam-box'),
  webcamVideo: $('webcam-video'),
  webcamCanvas: $('webcam-canvas'),
  captureWebcamBtn: $('capture-webcam-btn'),
  cancelWebcamBtn: $('cancel-webcam-btn'),
  proofGallery: $('proof-gallery'),
  leaveRoomBtn: $('leave-room-btn'),

  createMeetupDetails: $('create-meetup-details'),
  createMeetupForm: $('create-meetup-form'),
  meetupSubject: $('meetup-subject'),
  meetupLocation: $('meetup-location'),
  meetupStart: $('meetup-start'),
  meetupEnd: $('meetup-end'),
  meetupSeats: $('meetup-seats'),
  meetupVisibility: $('meetup-visibility'),
  meetupContact: $('meetup-contact'),
  meetupContactHint: $('meetup-contact-hint'),
  offlineFilterSwitch: $('offline-filter-switch'),
  offlineList: $('offline-list'),

  friendsAuthGate: $('friends-auth-gate'),
  friendsGotoAuthBtn: $('friends-goto-auth-btn'),
  friendsAuthedContent: $('friends-authed-content'),
  friendSearchForm: $('friend-search-form'),
  friendSearchInput: $('friend-search-input'),
  friendSearchResults: $('friend-search-results'),
  friendIncomingBox: $('friend-incoming-box'),
  friendIncomingCount: $('friend-incoming-count'),
  friendIncomingList: $('friend-incoming-list'),
  refreshFriendsBtn: $('refresh-friends-btn'),
  friendsList: $('friends-list'),
  friendOutgoingBox: $('friend-outgoing-box'),
  friendOutgoingList: $('friend-outgoing-list'),

  analysisWindowSwitch: $('analysis-window-switch'),
  runAnalysisBtn: $('run-analysis-btn'),
  analysisResults: $('analysis-results'),
  analysisSourcePill: $('analysis-source-pill'),
  analysisSummaryText: $('analysis-summary-text'),
  analysisMetricsLine: $('analysis-metrics-line'),
  analysisHourlyChart: $('analysis-hourly-chart'),
  analysisWindowsList: $('analysis-windows-list'),
  analysisSuggestionsList: $('analysis-suggestions-list'),
  applyAnalysisBlocksBtn: $('apply-analysis-blocks-btn'),
  analysisTipsList: $('analysis-tips-list'),

  accountSignedOut: $('account-signed-out'),
  authModeSwitch: $('auth-mode-switch'),
  authForm: $('auth-form'),
  authUsername: $('auth-username'),
  authPassword: $('auth-password'),
  authContactGroup: $('auth-contact-group'),
  authContact: $('auth-contact'),
  authContactHint: $('auth-contact-hint'),
  authSubmitBtn: $('auth-submit-btn'),

  accountSignedIn: $('account-signed-in'),
  profileUsername: $('profile-username'),
  profileShortCode: $('profile-short-code'),
  copyShortCodeBtn: $('copy-short-code-btn'),
  profileLbBadge: $('profile-lb-badge'),
  contactUpdateForm: $('contact-update-form'),
  savedContactType: $('saved-contact-type'),
  profileContactInput: $('profile-contact-input'),
  profileContactHint: $('profile-contact-hint'),
  signOutBtn: $('sign-out-btn')
};

async function sendAction(type, payload = {}) {
  const res = await chrome.runtime.sendMessage({ type, payload });
  if (!res || !res.ok) {
    throw new Error(res?.error || 'Request failed.');
  }
  return res.data;
}

function showError(msg) {
  if (!msg) {
    els.hubBanner.classList.add('hidden');
    els.hubBanner.textContent = '';
    return;
  }
  els.hubBanner.textContent = msg;
  els.hubBanner.classList.remove('hidden');
}

function showToast(msg) {
  els.hubToast.textContent = msg;
  els.hubToast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.hubToast.classList.add('hidden'), 2600);
}

async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label}: ${text}`);
  } catch {
    showError('Could not copy to clipboard.');
  }
}

function formatHour(h) {
  return `${String(((h % 24) + 24) % 24).padStart(2, '0')}:00`;
}

function formatLocalDateTimeInput(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatPresenceLabel(peer) {
  if (!peer) return 'Offline';
  const s = peer.presence_status || 'offline';
  if (s === 'focusing') {
    const endsMs = peer.current_focus_ends_at ? Date.parse(peer.current_focus_ends_at) : 0;
    const mins = endsMs > Date.now() ? Math.ceil((endsMs - Date.now()) / 60_000) : 0;
    return mins > 0 ? `Focusing · ${mins}m left` : 'Focusing';
  }
  if (s === 'in_room') return 'In Study Room';
  if (s === 'online') return 'Online';
  return 'Offline';
}

function populateTopicSelects() {
  els.randomTopicSelect.replaceChildren();
  const anyOpt = document.createElement('option');
  anyOpt.value = 'Any';
  anyOpt.textContent = 'Any topic';
  els.randomTopicSelect.appendChild(anyOpt);

  els.createTopicSelect.replaceChildren();
  for (const topic of STUDY_TOPICS) {
    const o1 = document.createElement('option');
    o1.value = topic;
    o1.textContent = topic;
    els.randomTopicSelect.appendChild(o1);

    const o2 = document.createElement('option');
    o2.value = topic;
    o2.textContent = topic;
    els.createTopicSelect.appendChild(o2);
  }
}

function switchTab(tab) {
  const allowed = ['study', 'friends', 'insights', 'account'];
  activeTab = allowed.includes(tab) ? tab : 'study';
  for (const btn of els.hubTabs.querySelectorAll('.seg-item')) {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  }
  els.tabStudy.classList.toggle('hidden', activeTab !== 'study');
  els.tabFriends.classList.toggle('hidden', activeTab !== 'friends');
  els.tabInsights.classList.toggle('hidden', activeTab !== 'insights');
  els.tabAccount.classList.toggle('hidden', activeTab !== 'account');
  showError('');

  if (authState.signedIn) {
    if (activeTab === 'friends') loadFriends().catch((e) => showError(e.message));
    if (activeTab === 'study' && activeStudyMode === 'offline') loadOfflineMeetups().catch((e) => showError(e.message));
    if (activeTab === 'study' && activeStudyMode === 'online') loadRoomInvites().catch(() => {});
  }
}

function switchStudyMode(mode) {
  activeStudyMode = mode === 'offline' ? 'offline' : 'online';
  for (const btn of els.studyModeSwitch.querySelectorAll('.seg-item')) {
    btn.classList.toggle('active', btn.dataset.studyMode === activeStudyMode);
  }
  els.onlinePanel.classList.toggle('hidden', activeStudyMode !== 'online');
  els.offlinePanel.classList.toggle('hidden', activeStudyMode !== 'offline');
  if (authState.signedIn && activeStudyMode === 'offline') {
    loadOfflineMeetups().catch((e) => showError(e.message));
  }
}

function updateContactHint(inputEl, hintEl, { optional = false } = {}) {
  const raw = inputEl.value.trim();
  if (!raw) {
    hintEl.className = 'micro-note';
    hintEl.textContent = optional
      ? 'Hidden by default. Only unlocked when both sides accept an offline meetup.'
      : 'Required: phone, email, zalo.me, fb.com, m.me, t.me, or "Zalo: 0912345678".';
    return;
  }
  const check = validateContactHandle(raw);
  if (check.ok) {
    hintEl.className = 'micro-note ok';
    hintEl.textContent = `Valid ${check.label} contact detected.`;
  } else {
    hintEl.className = 'micro-note err';
    hintEl.textContent = check.error;
  }
}

// --- Realtime Connection ---
function teardownRealtime() {
  if (roomChannel) {
    roomChannel.leave();
    roomChannel = null;
  }
  if (realtimeClient) {
    realtimeClient.disconnect();
    realtimeClient = null;
  }
  els.hubRealtimeDot.classList.add('hidden');
  els.hubRealtimeDot.classList.remove('live');
}

function connectRealtimeForRoom(room) {
  teardownRealtime();
  if (!authState.signedIn || !authState.accessToken || !room?.room_code) return;

  els.hubRealtimeDot.classList.remove('hidden');
  realtimeClient = createRealtimeClient({
    accessToken: authState.accessToken,
    onStatus: (status) => {
      const isLive = status === 'connected';
      els.hubRealtimeDot.classList.toggle('live', isLive);
      els.hubRealtimeDot.title = isLive ? 'Realtime connected' : `Realtime: ${status}`;
    }
  });

  roomChannel = realtimeClient.channel(`study_room:${room.room_code}`, {
    isPrivate: true,
    presenceKey: authState.profile.id,
    postgresChanges: [
      { event: '*', schema: 'public', table: 'study_room_members', filter: `room_id=eq.${room.id}` },
      { event: 'INSERT', schema: 'public', table: 'study_room_events', filter: `room_id=eq.${room.id}` }
    ]
  });

  roomChannel.on('subscribed', () => {
    roomChannel.track({
      user_id: authState.profile.id,
      username: authState.profile.username,
      online_at: new Date().toISOString()
    });
  });

  roomChannel.on('broadcast:cheer', (payload) => {
    const from = payload?.fromUsername || 'A buddy';
    flashCheer(`${from} sent a cheer!`);
    refreshActiveRoomSnapshot().catch(() => {});
  });

  roomChannel.on('broadcast:proof', () => {
    refreshActiveRoomSnapshot().catch(() => {});
  });

  roomChannel.on('postgres_changes', () => {
    refreshActiveRoomSnapshot().catch(() => {});
  });

  roomChannel.subscribe();
}

function flashCheer(text) {
  els.liveCheerFlash.textContent = text;
  els.liveCheerFlash.classList.remove('hidden');
  setTimeout(() => els.liveCheerFlash.classList.add('hidden'), 3200);
}

// --- Rendering ---
function renderAuthSections() {
  const signedIn = Boolean(authState.signedIn && authState.profile);
  els.hubAccountPill.textContent = signedIn ? `@${authState.profile.username}` : 'Sign in';

  els.studyAuthGate.classList.toggle('hidden', signedIn);
  els.studyAuthedContent.classList.toggle('hidden', !signedIn);
  els.friendsAuthGate.classList.toggle('hidden', signedIn);
  els.friendsAuthedContent.classList.toggle('hidden', !signedIn);

  els.accountSignedOut.classList.toggle('hidden', signedIn);
  els.accountSignedIn.classList.toggle('hidden', !signedIn);

  if (signedIn) {
    els.profileUsername.textContent = `@${authState.profile.username}`;
    els.profileShortCode.textContent = authState.profile.short_code || 'LK------';
    const saved = authState.contact?.contact_handle || '';
    els.profileContactInput.value = saved;
    const typeLabel = CONTACT_TYPE_LABELS[authState.contact?.contact_type] || 'Hidden';
    els.savedContactType.textContent = saved ? `${typeLabel} · Hidden` : 'Not set';
    if (!els.meetupContact.value && saved) {
      els.meetupContact.value = saved;
      updateContactHint(els.meetupContact, els.meetupContactHint);
    }
  }
}

function renderRoomInvites() {
  els.roomInvitesList.replaceChildren();
  els.roomInvitesCount.textContent = String(roomInvites.length);
  els.roomInvitesBox.classList.toggle('hidden', roomInvites.length === 0);

  for (const inv of roomInvites) {
    const li = document.createElement('li');
    li.className = 'list-row';
    const main = document.createElement('div');
    main.className = 'list-row-main';
    const title = document.createElement('div');
    title.className = 'row-title';
    title.textContent = `@${inv.inviter?.username || 'Friend'} invited you`;
    const sub = document.createElement('div');
    sub.className = 'row-sub';
    sub.textContent = `${inv.room?.topic || 'Study Room'} · ${inv.room?.room_code || ''}`;
    main.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const accBtn = document.createElement('button');
    accBtn.type = 'button';
    accBtn.className = 'btn btn-primary btn-xs';
    accBtn.textContent = 'Accept';
    accBtn.addEventListener('click', async () => {
      try {
        showError('');
        roomSnapshot = await sendAction('STUDY_ROOM_RESPOND_INVITE', { inviteId: inv.id, decision: 'accepted' });
        roomInvites = roomInvites.filter((x) => x.id !== inv.id);
        renderRoomInvites();
        renderActiveRoom();
        connectRealtimeForRoom(roomSnapshot?.room);
      } catch (err) {
        showError(err.message);
      }
    });
    const decBtn = document.createElement('button');
    decBtn.type = 'button';
    decBtn.className = 'btn btn-ghost btn-xs';
    decBtn.textContent = 'Decline';
    decBtn.addEventListener('click', async () => {
      try {
        await sendAction('STUDY_ROOM_RESPOND_INVITE', { inviteId: inv.id, decision: 'declined' });
        roomInvites = roomInvites.filter((x) => x.id !== inv.id);
        renderRoomInvites();
      } catch (err) {
        showError(err.message);
      }
    });
    actions.append(accBtn, decBtn);
    li.append(main, actions);
    els.roomInvitesList.appendChild(li);
  }
}

function renderActiveRoom() {
  const room = roomSnapshot?.room || null;
  els.onlineLobby.classList.toggle('hidden', Boolean(room));
  els.onlineActiveRoom.classList.toggle('hidden', !room);
  if (!room) {
    stopWebcam();
    return;
  }

  const members = Array.isArray(roomSnapshot.members) ? roomSnapshot.members : [];
  els.activeRoomCode.textContent = room.room_code;
  els.activeRoomTopic.textContent = `${room.topic} · ${room.visibility === 'random' ? 'Random Match' : 'Friends / Code'}`;
  els.activeRoomOccupancy.textContent = `${members.length} / ${room.max_participants || MAX_ROOM_PARTICIPANTS}`;

  els.roomMembersList.replaceChildren();
  for (const m of members) {
    const li = document.createElement('li');
    li.className = 'list-row';
    const main = document.createElement('div');
    main.className = 'list-row-main';
    const isMe = m.user_id === authState.profile?.id;
    const title = document.createElement('div');
    title.className = 'row-title';
    title.textContent = `@${m.profile?.username || 'member'}${isMe ? ' (you)' : ''}`;

    const sub = document.createElement('div');
    sub.className = 'row-sub tabular';
    const statusLabel = m.focus_status === 'focusing' ? 'Focusing' : m.focus_status === 'break' ? 'Break' : 'Ready';
    sub.textContent = `${statusLabel} · ${m.focus_progress_pct || 0}% · ${m.cheer_count || 0} cheers`;

    const bar = document.createElement('div');
    bar.className = 'progress-mini';
    const fill = document.createElement('div');
    fill.className = 'progress-mini-fill';
    fill.style.width = `${Math.max(0, Math.min(100, m.focus_progress_pct || 0))}%`;
    bar.appendChild(fill);

    main.append(title, sub, bar);

    if (!isMe) {
      const cheerBtn = document.createElement('button');
      cheerBtn.type = 'button';
      cheerBtn.className = 'btn btn-secondary btn-xs';
      cheerBtn.textContent = 'Cheer';
      cheerBtn.addEventListener('click', async () => {
        try {
          await sendAction('STUDY_ROOM_CHEER', { roomId: room.id, targetUserId: m.user_id });
          roomChannel?.broadcast('cheer', {
            fromUsername: authState.profile?.username || 'Buddy',
            targetUserId: m.user_id
          });
          showToast(`Cheered @${m.profile?.username || 'buddy'}!`);
          refreshActiveRoomSnapshot().catch(() => {});
        } catch (err) {
          showError(err.message);
        }
      });
      li.append(main, cheerBtn);
    } else {
      li.append(main);
    }
    els.roomMembersList.appendChild(li);
  }

  // Invite friends buttons (available to ALL room members)
  const memberIds = new Set(members.map((m) => m.user_id));
  els.roomInviteFriendsList.replaceChildren();
  const invitable = (friendsData.friends || []).filter((f) => !memberIds.has(f.peer.id));
  if (invitable.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'micro-note';
    empty.textContent = 'No other friends available to invite right now.';
    els.roomInviteFriendsList.appendChild(empty);
  } else {
    for (const f of invitable) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary btn-xs';
      btn.textContent = `Invite @${f.peer.username}`;
      btn.addEventListener('click', async () => {
        try {
          btn.disabled = true;
          await sendAction('STUDY_ROOM_INVITE_FRIEND', { roomId: room.id, inviteeId: f.peer.id });
          btn.textContent = `Invited @${f.peer.username}`;
          showToast(`Invited @${f.peer.username} to ${room.room_code}.`);
        } catch (err) {
          btn.disabled = false;
          showError(err.message);
        }
      });
      els.roomInviteFriendsList.appendChild(btn);
    }
  }

  // Study-Proof gallery
  els.proofGallery.replaceChildren();
  const proofs = Array.isArray(roomSnapshot.proofs) ? roomSnapshot.proofs : [];
  if (proofs.length === 0) {
    const note = document.createElement('span');
    note.className = 'micro-note';
    note.textContent = 'No Study-Proof photos yet. Share your desk or completed task!';
    els.proofGallery.appendChild(note);
  } else {
    for (const p of proofs) {
      if (!p.signedUrl) continue;
      const card = document.createElement('div');
      card.className = 'proof-card';
      const img = document.createElement('img');
      img.src = p.signedUrl;
      img.alt = p.proof_caption || 'Study proof';
      const meta = document.createElement('div');
      meta.className = 'proof-meta';
      const strong = document.createElement('strong');
      strong.textContent = `@${p.author?.username || 'member'}`;
      meta.appendChild(strong);
      if (p.proof_caption) {
        meta.appendChild(document.createTextNode(` · ${p.proof_caption}`));
      }
      card.append(img, meta);
      els.proofGallery.appendChild(card);
    }
  }
}

function renderFriends() {
  const { friends, incoming, outgoing } = friendsData;

  els.friendIncomingList.replaceChildren();
  els.friendIncomingCount.textContent = String(incoming.length);
  els.friendIncomingBox.classList.toggle('hidden', incoming.length === 0);
  for (const item of incoming) {
    const li = document.createElement('li');
    li.className = 'list-row';
    const main = document.createElement('div');
    main.className = 'list-row-main';
    const t = document.createElement('div');
    t.className = 'row-title';
    t.textContent = `@${item.peer.username}`;
    const s = document.createElement('div');
    s.className = 'row-sub tabular';
    s.textContent = item.peer.short_code;
    main.append(t, s);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const acc = document.createElement('button');
    acc.type = 'button';
    acc.className = 'btn btn-primary btn-xs';
    acc.textContent = 'Accept';
    acc.addEventListener('click', async () => {
      try {
        await sendAction('FRIENDS_RESPOND', { friendshipId: item.friendshipId, decision: 'accepted' });
        await loadFriends();
      } catch (err) {
        showError(err.message);
      }
    });
    const dec = document.createElement('button');
    dec.type = 'button';
    dec.className = 'btn btn-ghost btn-xs';
    dec.textContent = 'Decline';
    dec.addEventListener('click', async () => {
      try {
        await sendAction('FRIENDS_RESPOND', { friendshipId: item.friendshipId, decision: 'declined' });
        await loadFriends();
      } catch (err) {
        showError(err.message);
      }
    });
    actions.append(acc, dec);
    li.append(main, actions);
    els.friendIncomingList.appendChild(li);
  }

  els.friendsList.replaceChildren();
  if (friends.length === 0) {
    const li = document.createElement('li');
    li.className = 'micro-note';
    li.textContent = 'No study buddies yet. Search by username or Friend ID above.';
    els.friendsList.appendChild(li);
  } else {
    for (const item of friends) {
      const li = document.createElement('li');
      li.className = 'list-row';
      const main = document.createElement('div');
      main.className = 'list-row-main';
      const title = document.createElement('div');
      title.className = 'row-title';
      const dot = document.createElement('span');
      dot.className = `presence-dot ${item.peer.presence_status || 'offline'}`;
      title.append(dot, document.createTextNode(`@${item.peer.username}`));
      const sub = document.createElement('div');
      sub.className = 'row-sub tabular';
      sub.textContent = formatPresenceLabel(item.peer);
      main.append(title, sub);

      const actions = document.createElement('div');
      actions.className = 'row-actions';
      const matchBtn = document.createElement('button');
      matchBtn.type = 'button';
      matchBtn.className = 'btn btn-primary btn-xs';
      matchBtn.textContent = roomSnapshot?.room ? 'Invite' : 'Match';
      matchBtn.addEventListener('click', async () => {
        try {
          showError('');
          if (!roomSnapshot?.room) {
            roomSnapshot = await sendAction('STUDY_ROOM_CREATE', {
              topic: 'General Focus',
              visibility: 'friends'
            });
            connectRealtimeForRoom(roomSnapshot?.room);
          }
          await sendAction('STUDY_ROOM_INVITE_FRIEND', {
            roomId: roomSnapshot.room.id,
            inviteeId: item.peer.id
          });
          showToast(`Invited @${item.peer.username} to ${roomSnapshot.room.room_code}!`);
          switchTab('study');
          switchStudyMode('online');
          renderActiveRoom();
        } catch (err) {
          showError(err.message);
        }
      });
      const remBtn = document.createElement('button');
      remBtn.type = 'button';
      remBtn.className = 'btn btn-ghost btn-xs';
      remBtn.textContent = 'Remove';
      remBtn.addEventListener('click', async () => {
        try {
          await sendAction('FRIENDS_REMOVE', { friendshipId: item.friendshipId });
          await loadFriends();
        } catch (err) {
          showError(err.message);
        }
      });
      actions.append(matchBtn, remBtn);
      li.append(main, actions);
      els.friendsList.appendChild(li);
    }
  }

  els.friendOutgoingList.replaceChildren();
  els.friendOutgoingBox.classList.toggle('hidden', outgoing.length === 0);
  for (const item of outgoing) {
    const li = document.createElement('li');
    li.className = 'list-row';
    const main = document.createElement('div');
    main.className = 'list-row-main';
    const t = document.createElement('div');
    t.className = 'row-title';
    t.textContent = `@${item.peer.username}`;
    const s = document.createElement('div');
    s.className = 'row-sub';
    s.textContent = 'Pending approval';
    main.append(t, s);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost btn-xs';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', async () => {
      try {
        await sendAction('FRIENDS_REMOVE', { friendshipId: item.friendshipId });
        await loadFriends();
      } catch (err) {
        showError(err.message);
      }
    });
    li.append(main, cancelBtn);
    els.friendOutgoingList.appendChild(li);
  }
}

function renderOfflineMeetups() {
  const myId = authState.profile?.id;
  const { meetups, requests, hostContacts, requesterContacts } = offlineData;
  const hostContactByMeetup = new Map(hostContacts.map((c) => [c.meetup_id, c]));
  const reqContactByReqId = new Map(requesterContacts.map((c) => [c.request_id, c]));

  const filtered = meetups.filter((m) => {
    const isHost = m.host_id === myId;
    const myReq = requests.find((r) => r.meetup_id === m.id && r.requester_id === myId);
    if (activeOfflineFilter === 'mine') {
      return isHost || Boolean(myReq);
    }
    return m.status === 'open' || m.status === 'full';
  });

  els.offlineList.replaceChildren();
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'section-box micro-note';
    empty.textContent = activeOfflineFilter === 'mine'
      ? 'You have no hosted meetups or join requests yet.'
      : 'No open offline study meetups right now. Create the first one above!';
    els.offlineList.appendChild(empty);
    return;
  }

  for (const m of filtered) {
    const card = document.createElement('div');
    card.className = 'meetup-card';

    const mReqs = requests.filter((r) => r.meetup_id === m.id);
    const acceptedCount = mReqs.filter((r) => r.status === 'accepted').length;
    const isHost = m.host_id === myId;
    const myReq = mReqs.find((r) => r.requester_id === myId);

    const head = document.createElement('div');
    head.className = 'section-head';
    const title = document.createElement('h3');
    title.textContent = m.subject;
    const badge = document.createElement('span');
    badge.className = `pill ${m.status === 'full' ? 'warn' : 'accent'} tabular`;
    badge.textContent = isHost
      ? `${acceptedCount}/${m.max_seats} seats · ${m.visibility}`
      : `${m.status === 'full' ? 'Full' : `${m.max_seats} seats`} · ${m.visibility}`;
    head.append(title, badge);

    const meta = document.createElement('div');
    meta.className = 'meetup-meta';
    const startStr = new Date(m.start_time).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const endStr = new Date(m.end_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    meta.textContent = `Host: @${m.host?.username || 'user'} · ${m.location_text} · ${startStr}–${endStr}`;

    card.append(head, meta);

    if (isHost) {
      const hc = hostContactByMeetup.get(m.id);
      if (hc) {
        const ownC = document.createElement('div');
        ownC.className = 'micro-note';
        ownC.textContent = `Your contact (hidden until Accept): ${hc.contact_handle}`;
        card.appendChild(ownC);
      }
      if (mReqs.length === 0) {
        const noReq = document.createElement('div');
        noReq.className = 'micro-note';
        noReq.textContent = 'No join requests yet.';
        card.appendChild(noReq);
      } else {
        const reqList = document.createElement('ul');
        reqList.className = 'clean-list';
        for (const r of mReqs) {
          const li = document.createElement('li');
          li.className = 'list-row';
          const rm = document.createElement('div');
          rm.className = 'list-row-main';
          const rt = document.createElement('div');
          rt.className = 'row-title';
          rt.textContent = `@${r.requester?.username || 'student'} · ${r.status}`;
          rm.appendChild(rt);

          if (r.status === 'accepted') {
            const rc = reqContactByReqId.get(r.id);
            if (rc) {
              const box = document.createElement('div');
              box.className = 'contact-unlock-box';
              const span = document.createElement('span');
              span.textContent = `${CONTACT_TYPE_LABELS[rc.contact_type] || 'Contact'}: ${rc.contact_handle}`;
              const cp = document.createElement('button');
              cp.type = 'button';
              cp.className = 'btn btn-ghost btn-xs';
              cp.textContent = 'Copy';
              cp.addEventListener('click', () => copyText(rc.contact_handle, 'Contact copied'));
              box.append(span, cp);
              rm.appendChild(box);
            }
          } else if (r.status === 'pending') {
            const lockNote = document.createElement('div');
            lockNote.className = 'micro-note';
            lockNote.textContent = 'Contact locked until you accept.';
            rm.appendChild(lockNote);
          }

          li.appendChild(rm);
          if (r.status === 'pending') {
            const act = document.createElement('div');
            act.className = 'row-actions';
            const acc = document.createElement('button');
            acc.type = 'button';
            acc.className = 'btn btn-primary btn-xs';
            acc.textContent = 'Accept';
            acc.addEventListener('click', async () => {
              try {
                await sendAction('OFFLINE_RESPOND_REQUEST', { requestId: r.id, decision: 'accepted' });
                showToast('Accepted! Contact handles are now unlocked for both sides.');
                await loadOfflineMeetups();
              } catch (err) {
                showError(err.message);
              }
            });
            const dec = document.createElement('button');
            dec.type = 'button';
            dec.className = 'btn btn-ghost btn-xs';
            dec.textContent = 'Decline';
            dec.addEventListener('click', async () => {
              try {
                await sendAction('OFFLINE_RESPOND_REQUEST', { requestId: r.id, decision: 'declined' });
                await loadOfflineMeetups();
              } catch (err) {
                showError(err.message);
              }
            });
            act.append(acc, dec);
            li.appendChild(act);
          }
          reqList.appendChild(li);
        }
        card.appendChild(reqList);
      }

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-danger-outline btn-xs';
      cancelBtn.textContent = 'Cancel Meetup';
      cancelBtn.addEventListener('click', async () => {
        try {
          await sendAction('OFFLINE_CANCEL', { meetupId: m.id });
          await loadOfflineMeetups();
        } catch (err) {
          showError(err.message);
        }
      });
      card.appendChild(cancelBtn);
    } else if (myReq) {
      const statusRow = document.createElement('div');
      statusRow.className = 'micro-note';
      statusRow.textContent = `Your request status: ${myReq.status}`;
      card.appendChild(statusRow);

      if (myReq.status === 'accepted') {
        const hc = hostContactByMeetup.get(m.id);
        if (hc) {
          const box = document.createElement('div');
          box.className = 'contact-unlock-box';
          const span = document.createElement('span');
          span.textContent = `Host ${CONTACT_TYPE_LABELS[hc.contact_type] || 'Contact'}: ${hc.contact_handle}`;
          const cp = document.createElement('button');
          cp.type = 'button';
          cp.className = 'btn btn-ghost btn-xs';
          cp.textContent = 'Copy';
          cp.addEventListener('click', () => copyText(hc.contact_handle, 'Contact copied'));
          box.append(span, cp);
          card.appendChild(box);
        }
      }
    } else if (m.status === 'open') {
      const reqForm = document.createElement('form');
      reqForm.className = 'stack-sm';
      const cInput = document.createElement('input');
      cInput.type = 'text';
      cInput.className = 'field-input';
      cInput.maxLength = 200;
      cInput.placeholder = 'Your Contact Handle (hidden until Host accepts)';
      cInput.value = authState.contact?.contact_handle || '';
      const reqBtn = document.createElement('button');
      reqBtn.type = 'submit';
      reqBtn.className = 'btn btn-primary btn-xs';
      reqBtn.textContent = 'Send Request';
      reqForm.append(cInput, reqBtn);
      reqForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          showError('');
          const check = validateContactHandle(cInput.value);
          if (!check.ok) throw new Error(check.error);
          await sendAction('OFFLINE_REQUEST', { meetupId: m.id, contactHandle: check.normalized });
          showToast('Request sent! Host contact unlocks after they accept.');
          await loadOfflineMeetups();
        } catch (err) {
          showError(err.message);
        }
      });
      card.appendChild(reqForm);
    }

    els.offlineList.appendChild(card);
  }
}

function renderActivityAnalysis(record) {
  if (!record?.analysis) {
    els.analysisResults.classList.add('hidden');
    return;
  }
  const { analysis, localMetrics, hourlyProfile = [], source, model } = record;
  els.analysisResults.classList.remove('hidden');

  els.analysisSourcePill.textContent = source === 'ai' ? `AI${model ? ` · ${model.split('/')[1] || model}` : ''}` : 'Local summary';
  els.analysisSummaryText.textContent = analysis.summary || '';
  if (localMetrics) {
    els.analysisMetricsLine.textContent =
      `Last ${localMetrics.windowDays}d · ${localMetrics.totalVisits} visits · ${localMetrics.distractionVisits} distraction · ${localMetrics.dualUseVisits} dual-use · ${localMetrics.workVisits} work`;
  }

  // 24-hour stacked bar chart
  els.analysisHourlyChart.replaceChildren();
  const maxTotal = Math.max(
    1,
    ...hourlyProfile.map((h) => (h.distractionVisits || 0) + (h.dualUseVisits || 0) + (h.workVisits || 0))
  );
  for (let hr = 0; hr < 24; hr++) {
    const h = hourlyProfile.find((x) => x.hour === hr) || { distractionVisits: 0, dualUseVisits: 0, workVisits: 0 };
    const col = document.createElement('div');
    col.className = 'hour-col';
    col.title = `${formatHour(hr)} — ${h.distractionVisits} distraction, ${h.dualUseVisits} dual-use, ${h.workVisits} work`;

    const mkBar = (count, cls) => {
      if (!count) return;
      const b = document.createElement('div');
      b.className = cls;
      b.style.height = `${Math.max(3, Math.round((count / maxTotal) * 72))}px`;
      col.appendChild(b);
    };
    mkBar(h.distractionVisits, 'hour-bar-dist');
    mkBar(h.dualUseVisits, 'hour-bar-dual');
    mkBar(h.workVisits, 'hour-bar-work');
    els.analysisHourlyChart.appendChild(col);
  }

  // Vulnerable windows
  els.analysisWindowsList.replaceChildren();
  const windows = Array.isArray(analysis.vulnerableWindows) ? analysis.vulnerableWindows : [];
  if (windows.length === 0) {
    const li = document.createElement('li');
    li.className = 'micro-note';
    li.textContent = 'No major distraction windows detected.';
    els.analysisWindowsList.appendChild(li);
  } else {
    for (const w of windows) {
      const li = document.createElement('li');
      li.className = 'list-row';
      const main = document.createElement('div');
      main.className = 'list-row-main';
      const title = document.createElement('div');
      title.className = 'row-title tabular';
      title.textContent = `${w.label} (${formatHour(w.startHour)}–${formatHour(w.endHour)})`;
      const sub = document.createElement('div');
      sub.className = 'row-sub';
      sub.textContent = w.reason + (w.topDomains?.length ? ` [${w.topDomains.join(', ')}]` : '');
      main.append(title, sub);
      const pill = document.createElement('span');
      pill.className = `pill ${w.riskLevel === 'high' ? 'danger' : w.riskLevel === 'medium' ? 'warn' : ''}`;
      pill.textContent = w.riskLevel;
      li.append(main, pill);
      els.analysisWindowsList.appendChild(li);
    }
  }

  // Top-K Blocklist Suggestions
  els.analysisSuggestionsList.replaceChildren();
  const suggestions = Array.isArray(analysis.blocklistSuggestions) ? analysis.blocklistSuggestions : [];
  if (suggestions.length === 0) {
    const note = document.createElement('div');
    note.className = 'micro-note';
    note.textContent = 'All top distraction domains are already blocked!';
    els.analysisSuggestionsList.appendChild(note);
    els.applyAnalysisBlocksBtn.disabled = true;
  } else {
    els.applyAnalysisBlocksBtn.disabled = false;
    for (const s of suggestions) {
      const row = document.createElement('label');
      row.className = 'suggestion-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = s.domain;
      cb.checked = s.priority === 'high' || s.priority === 'medium';

      const main = document.createElement('div');
      main.className = 'list-row-main';
      const title = document.createElement('div');
      title.className = 'row-title';
      title.textContent = `${s.domain} · ${s.peakWindow || 'Varied'}`;
      const sub = document.createElement('div');
      sub.className = 'row-sub';
      sub.textContent = s.reason;
      main.append(title, sub);

      row.append(cb, main);
      els.analysisSuggestionsList.appendChild(row);
    }
  }

  // Habit Tips
  els.analysisTipsList.replaceChildren();
  for (const tip of analysis.habitTips || []) {
    const li = document.createElement('li');
    li.textContent = tip;
    els.analysisTipsList.appendChild(li);
  }
}

// --- Data Loaders ---
async function loadFriends() {
  if (!authState.signedIn) return;
  friendsData = await sendAction('FRIENDS_LIST');
  renderFriends();
  if (roomSnapshot?.room) renderActiveRoom();
}

async function loadRoomInvites() {
  if (!authState.signedIn) return;
  roomInvites = await sendAction('STUDY_ROOM_LIST_INVITES');
  renderRoomInvites();
}

async function refreshActiveRoomSnapshot() {
  if (!authState.signedIn) return;
  const snap = await sendAction('STUDY_ROOM_SNAPSHOT');
  if (!snap?.room) {
    roomSnapshot = null;
    teardownRealtime();
  } else {
    roomSnapshot = snap;
  }
  renderActiveRoom();
}

async function loadOfflineMeetups() {
  if (!authState.signedIn) return;
  offlineData = await sendAction('OFFLINE_LIST');
  renderOfflineMeetups();
}

// --- Webcam Study-Proof ---
function stopWebcam() {
  if (webcamStream) {
    for (const track of webcamStream.getTracks()) track.stop();
    webcamStream = null;
  }
  els.webcamVideo.srcObject = null;
  els.webcamBox.classList.add('hidden');
}

async function uploadProofDataUrl(dataUrl, contentType) {
  const caption = els.proofCaptionInput.value.trim().slice(0, 80);
  const res = await sendAction('STUDY_ROOM_UPLOAD_PROOF', {
    base64Data: dataUrl,
    contentType,
    caption
  });
  els.proofCaptionInput.value = '';
  roomChannel?.broadcast('proof', { id: res?.event?.id });
  showToast('Study-Proof shared!');
  await refreshActiveRoomSnapshot();
}

// --- Event Listeners ---
els.hubTabs.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (btn?.dataset.tab) switchTab(btn.dataset.tab);
});

els.hubAccountPill.addEventListener('click', () => switchTab('account'));
els.studyGotoAuthBtn.addEventListener('click', () => switchTab('account'));
els.friendsGotoAuthBtn.addEventListener('click', () => switchTab('account'));

els.studyModeSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (btn?.dataset.studyMode) switchStudyMode(btn.dataset.studyMode);
});

els.offlineFilterSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (!btn) return;
  activeOfflineFilter = btn.dataset.offlineFilter === 'mine' ? 'mine' : 'open';
  for (const b of els.offlineFilterSwitch.querySelectorAll('.seg-item')) {
    b.classList.toggle('active', b === btn);
  }
  renderOfflineMeetups();
});

els.authModeSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (!btn) return;
  authMode = btn.dataset.authMode === 'signup' ? 'signup' : 'login';
  for (const b of els.authModeSwitch.querySelectorAll('.seg-item')) {
    b.classList.toggle('active', b === btn);
  }
  els.authContactGroup.classList.toggle('hidden', authMode !== 'signup');
  els.authSubmitBtn.textContent = authMode === 'signup' ? 'Create Account' : 'Sign In';
});

els.authContact.addEventListener('input', () => updateContactHint(els.authContact, els.authContactHint, { optional: true }));
els.profileContactInput.addEventListener('input', () => updateContactHint(els.profileContactInput, els.profileContactHint, { optional: true }));
els.meetupContact.addEventListener('input', () => updateContactHint(els.meetupContact, els.meetupContactHint));

els.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  els.authSubmitBtn.disabled = true;
  try {
    const username = els.authUsername.value.trim();
    const password = els.authPassword.value;
    if (authMode === 'signup') {
      authState = await sendAction('AUTH_SIGNUP', {
        username,
        password,
        contactHandle: els.authContact.value.trim()
      });
      showToast(`Welcome, @${authState.profile.username}!`);
    } else {
      authState = await sendAction('AUTH_LOGIN', { username, password });
      showToast(`Signed in as @${authState.profile.username}`);
    }
    els.authPassword.value = '';
    renderAuthSections();
    await Promise.all([loadFriends(), loadRoomInvites(), refreshActiveRoomSnapshot()]);
    if (roomSnapshot?.room) connectRealtimeForRoom(roomSnapshot.room);
    switchTab('study');
  } catch (err) {
    showError(err.message);
  } finally {
    els.authSubmitBtn.disabled = false;
  }
});

els.copyShortCodeBtn.addEventListener('click', () => {
  if (authState.profile?.short_code) copyText(authState.profile.short_code, 'Friend ID copied');
});

els.contactUpdateForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  try {
    const res = await sendAction('AUTH_UPDATE_CONTACT', {
      contactHandle: els.profileContactInput.value.trim()
    });
    authState.contact = res.contact;
    els.savedContactType.textContent = `${res.label || 'Saved'} · Hidden`;
    showToast('Protected contact updated.');
  } catch (err) {
    showError(err.message);
  }
});

els.signOutBtn.addEventListener('click', async () => {
  try {
    teardownRealtime();
    stopWebcam();
    authState = await sendAction('AUTH_LOGOUT');
    roomSnapshot = null;
    roomInvites = [];
    friendsData = { friends: [], incoming: [], outgoing: [] };
    renderAuthSections();
    renderActiveRoom();
    renderRoomInvites();
    showToast('Signed out.');
  } catch (err) {
    showError(err.message);
  }
});

// Study Room actions
els.randomMatchBtn.addEventListener('click', async () => {
  showError('');
  els.randomMatchBtn.disabled = true;
  try {
    roomSnapshot = await sendAction('STUDY_ROOM_RANDOM_MATCH', {
      topic: els.randomTopicSelect.value || 'Any'
    });
    showToast(roomSnapshot.matchedExisting ? 'Matched into an open room!' : 'Created a fresh room — waiting for buddies!');
    renderActiveRoom();
    connectRealtimeForRoom(roomSnapshot.room);
  } catch (err) {
    showError(err.message);
  } finally {
    els.randomMatchBtn.disabled = false;
  }
});

els.createRoomBtn.addEventListener('click', async () => {
  showError('');
  els.createRoomBtn.disabled = true;
  try {
    roomSnapshot = await sendAction('STUDY_ROOM_CREATE', {
      topic: els.createTopicSelect.value || 'General Focus',
      visibility: els.createVisSelect.value
    });
    renderActiveRoom();
    connectRealtimeForRoom(roomSnapshot.room);
    showToast(`Room ${roomSnapshot.room.room_code} created!`);
  } catch (err) {
    showError(err.message);
  } finally {
    els.createRoomBtn.disabled = false;
  }
});

els.joinCodeForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  try {
    roomSnapshot = await sendAction('STUDY_ROOM_JOIN_CODE', {
      roomCode: els.joinCodeInput.value.trim()
    });
    els.joinCodeInput.value = '';
    renderActiveRoom();
    connectRealtimeForRoom(roomSnapshot.room);
    showToast(`Joined ${roomSnapshot.room.room_code}!`);
  } catch (err) {
    showError(err.message);
  }
});

els.copyRoomCodeBtn.addEventListener('click', () => {
  if (roomSnapshot?.room?.room_code) copyText(roomSnapshot.room.room_code, 'Room code copied');
});

els.openVideoRoomBtn.addEventListener('click', async () => {
  if (!roomSnapshot?.room?.room_code) return;
  const baseUrl = chrome.runtime.getURL('src/room/room.html');
  const url = buildLockinRoomUrl(roomSnapshot.room.room_code, baseUrl);
  try {
    const existing = await chrome.tabs.query({ url: `${baseUrl}*` });
    const match = existing.find((t) => String(t.url || '').includes(`room=${roomSnapshot.room.room_code}`));
    if (match?.id) {
      await chrome.tabs.update(match.id, { active: true });
      if (match.windowId) await chrome.windows?.update?.(match.windowId, { focused: true });
      return;
    }
  } catch {
    // Fallback to creating a new tab
  }
  chrome.tabs.create({ url });
});

els.cheerAllBtn.addEventListener('click', async () => {
  if (!roomSnapshot?.room?.id) return;
  try {
    await sendAction('STUDY_ROOM_CHEER', { roomId: roomSnapshot.room.id, targetUserId: null });
    roomChannel?.broadcast('cheer', { fromUsername: authState.profile?.username || 'Buddy', all: true });
    flashCheer('You cheered the whole room!');
    refreshActiveRoomSnapshot().catch(() => {});
  } catch (err) {
    showError(err.message);
  }
});

els.refreshRoomBtn.addEventListener('click', () => {
  Promise.all([refreshActiveRoomSnapshot(), loadFriends()]).catch((e) => showError(e.message));
});

els.leaveRoomBtn.addEventListener('click', async () => {
  try {
    await sendAction('STUDY_ROOM_LEAVE', { roomId: roomSnapshot?.room?.id });
    roomSnapshot = null;
    teardownRealtime();
    renderActiveRoom();
    showToast('Left study room.');
  } catch (err) {
    showError(err.message);
  }
});

els.proofFileInput.addEventListener('change', async () => {
  const file = els.proofFileInput.files?.[0];
  els.proofFileInput.value = '';
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) {
    showError('Please pick an image smaller than 2 MB.');
    return;
  }
  try {
    showError('');
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        await uploadProofDataUrl(String(reader.result || ''), file.type || 'image/jpeg');
      } catch (err) {
        showError(err.message);
      }
    };
    reader.readAsDataURL(file);
  } catch (err) {
    showError(err.message);
  }
});

els.openWebcamBtn.addEventListener('click', async () => {
  try {
    showError('');
    webcamStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
    els.webcamVideo.srcObject = webcamStream;
    els.webcamBox.classList.remove('hidden');
  } catch (err) {
    showError(`Camera unavailable: ${err.message}`);
  }
});

els.cancelWebcamBtn.addEventListener('click', stopWebcam);

els.captureWebcamBtn.addEventListener('click', async () => {
  if (!webcamStream) return;
  try {
    const video = els.webcamVideo;
    const canvas = els.webcamCanvas;
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    stopWebcam();
    await uploadProofDataUrl(dataUrl, 'image/jpeg');
  } catch (err) {
    showError(err.message);
  }
});

// Offline Meetup actions
els.createMeetupForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  try {
    const check = validateContactHandle(els.meetupContact.value);
    if (!check.ok) throw new Error(check.error);
    await sendAction('OFFLINE_CREATE', {
      subject: els.meetupSubject.value.trim(),
      locationText: els.meetupLocation.value.trim(),
      startTime: new Date(els.meetupStart.value).toISOString(),
      endTime: new Date(els.meetupEnd.value).toISOString(),
      maxSeats: Number(els.meetupSeats.value),
      visibility: els.meetupVisibility.value,
      contactHandle: check.normalized
    });
    els.meetupSubject.value = '';
    els.meetupLocation.value = '';
    els.createMeetupDetails.open = false;
    showToast('Offline meetup published! Contact stays hidden until Accept.');
    await loadOfflineMeetups();
  } catch (err) {
    showError(err.message);
  }
});

// Friend search & refresh
els.friendSearchForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  const q = els.friendSearchInput.value.trim();
  if (!q) return;
  try {
    const results = await sendAction('FRIENDS_SEARCH', { query: q });
    els.friendSearchResults.replaceChildren();
    if (!results.length) {
      const li = document.createElement('li');
      li.className = 'micro-note';
      li.textContent = 'No users found matching that username or ID.';
      els.friendSearchResults.appendChild(li);
      return;
    }
    const existingIds = new Set([
      ...friendsData.friends.map((x) => x.peer.id),
      ...friendsData.incoming.map((x) => x.peer.id),
      ...friendsData.outgoing.map((x) => x.peer.id)
    ]);
    for (const user of results) {
      const li = document.createElement('li');
      li.className = 'list-row';
      const main = document.createElement('div');
      main.className = 'list-row-main';
      const t = document.createElement('div');
      t.className = 'row-title';
      t.textContent = `@${user.username}`;
      const s = document.createElement('div');
      s.className = 'row-sub tabular';
      s.textContent = user.short_code;
      main.append(t, s);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary btn-xs';
      if (existingIds.has(user.id)) {
        btn.textContent = 'Added';
        btn.disabled = true;
      } else {
        btn.textContent = 'Add';
        btn.addEventListener('click', async () => {
          try {
            btn.disabled = true;
            await sendAction('FRIENDS_REQUEST', { targetUserId: user.id });
            btn.textContent = 'Sent';
            await loadFriends();
          } catch (err) {
            btn.disabled = false;
            showError(err.message);
          }
        });
      }
      li.append(main, btn);
      els.friendSearchResults.appendChild(li);
    }
  } catch (err) {
    showError(err.message);
  }
});

els.refreshFriendsBtn.addEventListener('click', () => loadFriends().catch((e) => showError(e.message)));

// On-Demand Chrome Activity Analysis
els.analysisWindowSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (!btn) return;
  analysisWindowDays = Number(btn.dataset.days) || 14;
  for (const b of els.analysisWindowSwitch.querySelectorAll('.seg-item')) {
    b.classList.toggle('active', b === btn);
  }
});

els.runAnalysisBtn.addEventListener('click', async () => {
  showError('');
  const origLabel = els.runAnalysisBtn.textContent;
  els.runAnalysisBtn.disabled = true;
  try {
    // Must be the first awaited call inside click handler to preserve user gesture!
    let granted = hasHistoryPermission;
    if (!granted && globalThis.chrome?.permissions?.request) {
      granted = await chrome.permissions.request({ permissions: ['history'] });
      hasHistoryPermission = Boolean(granted);
    }
    if (!granted) {
      showError('History permission is needed to analyze your local Chrome activity.');
      return;
    }
    els.runAnalysisBtn.textContent = 'Analyzing anonymized summary...';
    latestAnalysis = await sendAction('RUN_ACTIVITY_ANALYSIS', { windowDays: analysisWindowDays });
    renderActivityAnalysis(latestAnalysis);
  } catch (err) {
    showError(err.message);
  } finally {
    els.runAnalysisBtn.disabled = false;
    els.runAnalysisBtn.textContent = origLabel;
  }
});

els.applyAnalysisBlocksBtn.addEventListener('click', async () => {
  const selected = Array.from(els.analysisSuggestionsList.querySelectorAll('input[type="checkbox"]:checked'))
    .map((el) => el.value);
  if (selected.length === 0) {
    showError('Select at least one domain to add to your blocklist.');
    return;
  }
  try {
    showError('');
    const res = await sendAction('APPLY_DISTRACTION_SUGGESTIONS', { domains: selected });
    showToast(`Added ${res.addedDomains?.length || 0} site(s) to your Always-Block list.`);
  } catch (err) {
    showError(err.message);
  }
});

// Cleanup camera/socket on panel close
window.addEventListener('beforeunload', () => {
  stopWebcam();
  teardownRealtime();
});

async function init() {
  populateTopicSelects();
  const now = Date.now();
  els.meetupStart.value = formatLocalDateTimeInput(now + 2 * 3600_000);
  els.meetupEnd.value = formatLocalDateTimeInput(now + 4 * 3600_000);

  if (globalThis.chrome?.permissions?.contains) {
    hasHistoryPermission = Boolean(await chrome.permissions.contains({ permissions: ['history'] }).catch(() => false));
  }

  let initialTab = 'study';
  try {
    const sess = await chrome.storage?.session?.get?.('lockin_sidepanel_tab');
    if (sess?.lockin_sidepanel_tab) {
      initialTab = sess.lockin_sidepanel_tab;
      await chrome.storage.session.remove('lockin_sidepanel_tab');
    }
  } catch {
    // Ignore session storage errors
  }

  try {
    const state = await sendAction('GET_STATE');
    if (state?.activityAnalysis) {
      latestAnalysis = state.activityAnalysis;
      renderActivityAnalysis(latestAnalysis);
    }
    authState = await sendAction('AUTH_GET_STATE');
    renderAuthSections();

    if (authState.signedIn) {
      await Promise.all([
        loadFriends().catch(() => {}),
        loadRoomInvites().catch(() => {}),
        refreshActiveRoomSnapshot().catch(() => {})
      ]);
      if (roomSnapshot?.room) {
        connectRealtimeForRoom(roomSnapshot.room);
      }
    }
  } catch (err) {
    showError(err.message);
  }

  switchTab(initialTab);
}

init();
