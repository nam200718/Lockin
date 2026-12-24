import { MAX_ROOM_PARTICIPANTS, computeFocusProgress, normalizeRoomCode } from '../core/study-room.js';
import { createRealtimeClient } from '../core/supabase-realtime.js';
import { DEFAULT_STUN_SERVERS, createWebRtcMesh } from '../core/webrtc-mesh.js';

const VIDEO_CONSTRAINTS = {
  width: { ideal: 640 },
  height: { ideal: 480 },
  frameRate: { ideal: 20, max: 24 }
};

const $ = (id) => document.getElementById(id);

const els = {
  roomCode: $('room-code'),
  copyCodeBtn: $('copy-code-btn'),
  roomTopic: $('room-topic'),
  roomOccupancy: $('room-occupancy'),
  rtcStatusPill: $('rtc-status-pill'),
  toggleDrawerBtn: $('toggle-drawer-btn'),
  leaveRoomBtn: $('leave-room-btn'),

  roomError: $('room-error'),
  roomToast: $('room-toast'),
  roomCheerBanner: $('room-cheer-banner'),

  authGate: $('auth-gate'),
  openSidepanelBtn: $('open-sidepanel-btn'),
  videoGrid: $('video-grid'),

  roomDrawer: $('room-drawer'),
  drawerMembersCount: $('drawer-members-count'),
  drawerMembersList: $('drawer-members-list'),
  refreshRoomBtn: $('refresh-room-btn'),
  inviteFriendsList: $('invite-friends-list'),
  proofCaptionInput: $('proof-caption-input'),
  drawerSnapBtn: $('drawer-snap-btn'),
  proofFileInput: $('proof-file-input'),
  proofGallery: $('proof-gallery'),

  localFocusSummary: $('local-focus-summary'),
  micBtn: $('mic-btn'),
  camBtn: $('cam-btn'),
  screenBtn: $('screen-btn'),
  snapBtn: $('snap-btn'),
  cheerAllBtn: $('cheer-all-btn'),
  mediaHint: $('media-hint'),
  snapCanvas: $('snap-canvas')
};

let authState = null;
let roomSnapshot = null;
let friendsList = [];
let localPeerId = '';
let localCameraStream = null;
let localMicStream = null;
let screenStream = null;
let localStream = null;
let micEnabled = false;
let camEnabled = false;
let screenSharing = false;
let hasTurnRelay = false;
let realtimeClient = null;
let roomChannel = null;
let mesh = null;
let remotePeers = [];
let progressIntervalId = null;
let toastTimer = null;
let cheerTimer = null;
let localSessionState = null;
const tileNodes = new Map();

async function sendAction(type, payload = {}) {
  const res = await chrome.runtime.sendMessage({ type, payload });
  if (!res || !res.ok) {
    throw new Error(res?.error || 'Request failed.');
  }
  return res.data;
}

function showError(msg) {
  if (!msg) {
    els.roomError.classList.add('hidden');
    els.roomError.textContent = '';
    return;
  }
  els.roomError.textContent = msg;
  els.roomError.classList.remove('hidden');
}

function showToast(msg) {
  els.roomToast.textContent = msg;
  els.roomToast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.roomToast.classList.add('hidden'), 2600);
}

function flashCheer(msg) {
  els.roomCheerBanner.textContent = msg;
  els.roomCheerBanner.classList.remove('hidden');
  clearTimeout(cheerTimer);
  cheerTimer = setTimeout(() => els.roomCheerBanner.classList.add('hidden'), 2800);
}

function updateDockUi() {
  els.micBtn.textContent = micEnabled ? 'Mic On' : 'Mic Off';
  els.micBtn.classList.toggle('muted', !micEnabled);
  els.micBtn.classList.toggle('active', micEnabled);

  els.camBtn.textContent = camEnabled ? 'Cam On' : 'Cam Off';
  els.camBtn.classList.toggle('muted', !camEnabled && !screenSharing);
  els.camBtn.classList.toggle('active', camEnabled);

  els.screenBtn.textContent = screenSharing ? 'Stop Share' : 'Share Screen';
  els.screenBtn.classList.toggle('active', screenSharing);

  const localProg = computeFocusProgress(localSessionState);
  els.localFocusSummary.textContent =
    localProg.status === 'focusing'
      ? `Focus: ${localProg.progressPct}%`
      : localProg.status === 'break'
        ? `Break: ${localProg.progressPct}%`
        : 'Focus: Ready';
}

function rebuildCombinedLocalStream() {
  const tracks = [];
  const audioTrack = localMicStream?.getAudioTracks?.()[0] || localStream?.getAudioTracks?.()[0] || null;
  const videoTrack = screenSharing
    ? screenStream?.getVideoTracks?.()[0]
    : localCameraStream?.getVideoTracks?.()[0];
  if (audioTrack) tracks.push(audioTrack);
  if (videoTrack) tracks.push(videoTrack);
  localStream = tracks.length > 0 ? new MediaStream(tracks) : null;
  return localStream;
}

async function acquireInitialMedia() {
  if (!navigator.mediaDevices?.getUserMedia) {
    els.mediaHint.textContent = 'Receive-only (no camera/mic API)';
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: VIDEO_CONSTRAINTS,
      audio: true
    });
    const audioTrack = stream.getAudioTracks()[0] || null;
    const videoTrack = stream.getVideoTracks()[0] || null;
    if (audioTrack) {
      audioTrack.enabled = false; // Default muted on join
      localMicStream = new MediaStream([audioTrack]);
    }
    if (videoTrack) {
      videoTrack.enabled = true;
      localCameraStream = new MediaStream([videoTrack]);
      camEnabled = true;
    }
    micEnabled = false;
    rebuildCombinedLocalStream();
    els.mediaHint.textContent = 'Mic starts muted';
    return;
  } catch {
    // Fallback to audio-only
  }

  try {
    const audioOnly = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    const audioTrack = audioOnly.getAudioTracks()[0] || null;
    if (audioTrack) {
      audioTrack.enabled = false;
      localMicStream = new MediaStream([audioTrack]);
    }
    camEnabled = false;
    micEnabled = false;
    rebuildCombinedLocalStream();
    els.mediaHint.textContent = 'Audio-only (camera unavailable)';
  } catch {
    camEnabled = false;
    micEnabled = false;
    localStream = null;
    els.mediaHint.textContent = 'Receive-only (media permission denied)';
  }
}

function getMemberMeta(userId) {
  const members = Array.isArray(roomSnapshot?.members) ? roomSnapshot.members : [];
  return members.find((m) => m.user_id === userId) || null;
}

function createTileElement(key, isLocal) {
  const tile = document.createElement('div');
  tile.className = 'video-tile';
  tile.dataset.peerKey = key;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  if (isLocal) {
    video.muted = true;
  }

  const fallback = document.createElement('div');
  fallback.className = 'avatar-fallback';
  const mono = document.createElement('div');
  mono.className = 'avatar-monogram';
  const avStatus = document.createElement('div');
  avStatus.className = 'avatar-status';
  fallback.append(mono, avStatus);

  const top = document.createElement('div');
  top.className = 'tile-top';
  const statusBadge = document.createElement('span');
  statusBadge.className = 'tile-badge';
  const connBadge = document.createElement('span');
  connBadge.className = 'tile-badge';
  top.append(statusBadge, connBadge);

  const bottom = document.createElement('div');
  bottom.className = 'tile-bottom';
  const metaRow = document.createElement('div');
  metaRow.className = 'tile-meta-row';
  const nameEl = document.createElement('span');
  nameEl.className = 'tile-name';
  const actions = document.createElement('div');
  actions.className = 'tile-actions';
  const cheerCount = document.createElement('span');
  cheerCount.className = 'tile-badge tabular';
  actions.appendChild(cheerCount);

  let cheerBtn = null;
  if (!isLocal) {
    cheerBtn = document.createElement('button');
    cheerBtn.type = 'button';
    cheerBtn.className = 'tile-cheer-btn';
    cheerBtn.textContent = 'Cheer';
    actions.appendChild(cheerBtn);
  }
  metaRow.append(nameEl, actions);

  const progressTrack = document.createElement('div');
  progressTrack.className = 'tile-progress-track';
  const progressFill = document.createElement('div');
  progressFill.className = 'tile-progress-fill';
  progressTrack.appendChild(progressFill);

  bottom.append(metaRow, progressTrack);
  tile.append(video, fallback, top, bottom);

  const refs = {
    tile,
    video,
    fallback,
    mono,
    avStatus,
    statusBadge,
    connBadge,
    nameEl,
    cheerCount,
    cheerBtn,
    progressFill,
    currentStream: null
  };
  tileNodes.set(key, refs);
  return refs;
}

function updateTile(refs, { userId, username, stream, showVideo, mirrored, audioEnabled, screenOn, focusStatus, progressPct, cheers, connLabel, isLocal }) {
  refs.nameEl.textContent = `@${username}${isLocal ? ' (you)' : ''}`;
  refs.mono.textContent = String(username || '?').slice(0, 1);

  if (refs.currentStream !== stream) {
    refs.video.srcObject = stream || null;
    refs.currentStream = stream || null;
  }

  refs.video.classList.toggle('mirrored', Boolean(mirrored));
  refs.video.classList.toggle('hidden', !showVideo);
  refs.fallback.classList.toggle('hidden', Boolean(showVideo));
  refs.avStatus.textContent = screenOn ? 'Sharing screen' : showVideo ? '' : 'Camera off';

  const statusText =
    focusStatus === 'focusing'
      ? `Focusing · ${progressPct}%`
      : focusStatus === 'break'
        ? `Break · ${progressPct}%`
        : 'Ready';
  refs.statusBadge.textContent = statusText;
  refs.statusBadge.classList.toggle('accent', focusStatus === 'focusing');

  const flags = [];
  if (screenOn) flags.push('Screen');
  if (!audioEnabled) flags.push('Muted');
  if (connLabel) flags.push(connLabel);
  refs.connBadge.textContent = flags.join(' · ');
  refs.connBadge.classList.toggle('hidden', flags.length === 0);

  refs.cheerCount.textContent = `${cheers || 0} ★`;
  refs.progressFill.style.width = `${Math.max(0, Math.min(100, progressPct || 0))}%`;

  if (refs.cheerBtn && roomSnapshot?.room?.id) {
    refs.cheerBtn.onclick = async () => {
      try {
        await sendAction('STUDY_ROOM_CHEER', { roomId: roomSnapshot.room.id, targetUserId: userId });
        roomChannel?.broadcast('cheer', {
          fromUsername: authState.profile?.username || 'Buddy',
          targetUserId: userId
        });
        showToast(`Cheered @${username}!`);
        refreshSnapshot().catch(() => {});
      } catch (err) {
        showError(err.message);
      }
    };
  }
}

function renderVideoGrid() {
  if (!authState?.profile) return;

  const activeKeys = new Set();
  const myId = authState.profile.id;
  const myMember = getMemberMeta(myId);
  const localProg = computeFocusProgress(localSessionState);

  const localKey = 'local';
  activeKeys.add(localKey);
  const localRefs = tileNodes.get(localKey) || createTileElement(localKey, true);
  if (!localRefs.tile.parentNode) els.videoGrid.appendChild(localRefs.tile);
  updateTile(localRefs, {
    userId: myId,
    username: authState.profile.username,
    stream: localStream,
    showVideo: Boolean((camEnabled || screenSharing) && localStream?.getVideoTracks?.().length),
    mirrored: camEnabled && !screenSharing,
    audioEnabled: micEnabled,
    screenOn: screenSharing,
    focusStatus: localProg.status,
    progressPct: localProg.progressPct,
    cheers: myMember?.cheer_count || 0,
    connLabel: '',
    isLocal: true
  });

  for (const peer of remotePeers) {
    activeKeys.add(peer.peerId);
    const refs = tileNodes.get(peer.peerId) || createTileElement(peer.peerId, false);
    if (!refs.tile.parentNode) els.videoGrid.appendChild(refs.tile);
    const member = getMemberMeta(peer.userId);
    const hasLiveVideo =
      Boolean(peer.videoEnabled || peer.screenSharing) &&
      Boolean(peer.stream?.getVideoTracks?.().length);
    const connLabel =
      peer.connectionState === 'connected'
        ? ''
        : peer.connectionState === 'failed'
          ? 'NAT blocked'
          : peer.connectionState === 'disconnected'
            ? 'Reconnecting'
            : 'Connecting';
    updateTile(refs, {
      userId: peer.userId,
      username: member?.profile?.username || peer.username,
      stream: peer.stream,
      showVideo: hasLiveVideo,
      mirrored: false,
      audioEnabled: peer.audioEnabled,
      screenOn: peer.screenSharing,
      focusStatus: member?.focus_status || 'idle',
      progressPct: member?.focus_progress_pct || 0,
      cheers: member?.cheer_count || 0,
      connLabel,
      isLocal: false
    });
  }

  for (const [key, refs] of tileNodes.entries()) {
    if (!activeKeys.has(key)) {
      refs.tile.remove();
      refs.video.srcObject = null;
      tileNodes.delete(key);
    }
  }

  const count = Math.min(6, Math.max(1, activeKeys.size));
  els.videoGrid.dataset.count = String(count);
}

function renderDrawer() {
  const room = roomSnapshot?.room;
  const members = Array.isArray(roomSnapshot?.members) ? roomSnapshot.members : [];
  if (room) {
    els.roomCode.textContent = room.room_code;
    els.roomTopic.textContent = room.topic;
    els.roomOccupancy.textContent = `${members.length} / ${room.max_participants || MAX_ROOM_PARTICIPANTS}`;
    els.drawerMembersCount.textContent = `${members.length} / ${room.max_participants || MAX_ROOM_PARTICIPANTS}`;
  }

  els.drawerMembersList.replaceChildren();
  for (const m of members) {
    const li = document.createElement('li');
    li.className = 'member-row';
    const top = document.createElement('div');
    top.className = 'member-row-top';
    const name = document.createElement('span');
    name.textContent = `@${m.profile?.username || 'member'}${m.user_id === authState?.profile?.id ? ' (you)' : ''}`;
    const pct = document.createElement('span');
    pct.className = 'tabular';
    pct.textContent = `${m.focus_progress_pct || 0}%`;
    top.append(name, pct);

    const sub = document.createElement('div');
    sub.className = 'member-row-sub tabular';
    sub.textContent = `${m.focus_status === 'focusing' ? 'Focusing' : m.focus_status === 'break' ? 'Break' : 'Ready'} · ${m.cheer_count || 0} cheers`;

    const track = document.createElement('div');
    track.className = 'progress-mini';
    const fill = document.createElement('div');
    fill.className = 'progress-mini-fill';
    fill.style.width = `${Math.max(0, Math.min(100, m.focus_progress_pct || 0))}%`;
    track.appendChild(fill);

    li.append(top, sub, track);
    els.drawerMembersList.appendChild(li);
  }

  // Invite friends
  const memberIds = new Set(members.map((m) => m.user_id));
  els.inviteFriendsList.replaceChildren();
  const invitable = friendsList.filter((f) => !memberIds.has(f.peer.id));
  if (invitable.length === 0) {
    const note = document.createElement('span');
    note.className = 'micro-note';
    note.textContent = 'No other friends available to invite.';
    els.inviteFriendsList.appendChild(note);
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
          showToast(`Invited @${f.peer.username}!`);
        } catch (err) {
          btn.disabled = false;
          showError(err.message);
        }
      });
      els.inviteFriendsList.appendChild(btn);
    }
  }

  // Study-Proof gallery
  els.proofGallery.replaceChildren();
  const proofs = Array.isArray(roomSnapshot?.proofs) ? roomSnapshot.proofs : [];
  if (proofs.length === 0) {
    const note = document.createElement('span');
    note.className = 'micro-note';
    note.textContent = 'No Study-Proof photos yet.';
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

function updateRtcStatusPill(text, mode = '') {
  els.rtcStatusPill.textContent = text;
  els.rtcStatusPill.classList.remove('live', 'warn');
  if (mode) els.rtcStatusPill.classList.add(mode);
}

async function refreshSnapshot() {
  const snap = await sendAction('STUDY_ROOM_SNAPSHOT');
  if (snap?.room) {
    roomSnapshot = snap;
    renderDrawer();
    renderVideoGrid();
  }
}

async function refreshFriends() {
  try {
    const data = await sendAction('FRIENDS_LIST');
    friendsList = Array.isArray(data?.friends) ? data.friends : [];
    renderDrawer();
  } catch {
    // Non-blocking
  }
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
  await refreshSnapshot();
}

async function snapFromCamera() {
  const localRefs = tileNodes.get('local');
  const videoEl = localRefs?.video;
  if (!videoEl || (!camEnabled && !screenSharing) || !videoEl.videoWidth) {
    showError('Turn on your camera or share your screen to snap a Study-Proof.');
    return;
  }
  try {
    showError('');
    const canvas = els.snapCanvas;
    canvas.width = videoEl.videoWidth || 640;
    canvas.height = videoEl.videoHeight || 480;
    canvas.getContext('2d').drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
    await uploadProofDataUrl(dataUrl, 'image/jpeg');
  } catch (err) {
    showError(err.message);
  }
}

async function toggleMic() {
  showError('');
  if (!localMicStream?.getAudioTracks?.().length) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const track = s.getAudioTracks()[0];
      if (!track) return;
      localMicStream = new MediaStream([track]);
      micEnabled = true;
      rebuildCombinedLocalStream();
      await mesh?.replaceAudioTrack(track, { audioEnabled: true });
      updateDockUi();
      renderVideoGrid();
    } catch (err) {
      showError(`Microphone unavailable: ${err.message}`);
    }
    return;
  }
  const track = localMicStream.getAudioTracks()[0];
  micEnabled = !micEnabled;
  track.enabled = micEnabled;
  mesh?.setMediaState({ audioEnabled: micEnabled });
  updateDockUi();
  renderVideoGrid();
}

async function toggleCam() {
  showError('');
  if (!camEnabled && !localCameraStream?.getVideoTracks?.().length) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: VIDEO_CONSTRAINTS, audio: false });
      const track = s.getVideoTracks()[0];
      if (!track) return;
      localCameraStream = new MediaStream([track]);
      camEnabled = true;
      if (!screenSharing) {
        rebuildCombinedLocalStream();
        await mesh?.replaceVideoTrack(track, { videoEnabled: true, screenSharing: false });
      }
      updateDockUi();
      renderVideoGrid();
    } catch (err) {
      showError(`Camera unavailable: ${err.message}`);
    }
    return;
  }
  const track = localCameraStream?.getVideoTracks?.()[0];
  if (!track) return;
  camEnabled = !camEnabled;
  track.enabled = camEnabled;
  if (!screenSharing) {
    rebuildCombinedLocalStream();
    mesh?.setMediaState({ videoEnabled: camEnabled, screenSharing: false });
  }
  updateDockUi();
  renderVideoGrid();
}

async function stopScreenShare() {
  if (screenStream) {
    for (const t of screenStream.getTracks()) t.stop();
    screenStream = null;
  }
  screenSharing = false;
  const camTrack = camEnabled ? localCameraStream?.getVideoTracks?.()[0] || null : null;
  rebuildCombinedLocalStream();
  await mesh?.replaceVideoTrack(camTrack, { videoEnabled: Boolean(camTrack), screenSharing: false });
  updateDockUi();
  renderVideoGrid();
}

async function toggleScreenShare() {
  showError('');
  if (screenSharing) {
    await stopScreenShare();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const screenTrack = stream.getVideoTracks()[0];
    if (!screenTrack) return;
    screenStream = stream;
    screenSharing = true;
    screenTrack.onended = () => {
      stopScreenShare().catch(() => {});
    };
    rebuildCombinedLocalStream();
    await mesh?.replaceVideoTrack(screenTrack, { videoEnabled: true, screenSharing: true });
    updateDockUi();
    renderVideoGrid();
  } catch (err) {
    if (err?.name !== 'NotAllowedError') {
      showError(`Screen share failed: ${err.message}`);
    }
  }
}

function cleanupAll() {
  if (progressIntervalId) {
    clearInterval(progressIntervalId);
    progressIntervalId = null;
  }
  mesh?.destroy();
  mesh = null;
  if (roomChannel) {
    roomChannel.leave();
    roomChannel = null;
  }
  if (realtimeClient) {
    realtimeClient.disconnect();
    realtimeClient = null;
  }
  for (const s of [localCameraStream, localMicStream, screenStream]) {
    if (s) {
      for (const t of s.getTracks()) t.stop();
    }
  }
  localCameraStream = null;
  localMicStream = null;
  screenStream = null;
  localStream = null;
}

function connectRealtimeAndMesh(iceConfig) {
  const room = roomSnapshot.room;
  const iceServers = Array.isArray(iceConfig?.iceServers) && iceConfig.iceServers.length > 0
    ? iceConfig.iceServers
    : DEFAULT_STUN_SERVERS;
  hasTurnRelay = Boolean(iceConfig?.hasTurn);

  realtimeClient = createRealtimeClient({
    accessToken: authState.accessToken,
    onStatus: (status) => {
      if (status === 'connected') {
        updateRtcStatusPill(hasTurnRelay ? 'Relay ready' : 'P2P Direct', 'live');
      } else if (status === 'error' || status === 'closed') {
        updateRtcStatusPill('Reconnecting', 'warn');
      } else {
        updateRtcStatusPill('Connecting', '');
      }
    }
  });

  roomChannel = realtimeClient.channel(`study_room:${room.room_code}`, {
    isPrivate: true,
    presenceKey: localPeerId,
    postgresChanges: [
      { event: '*', schema: 'public', table: 'study_room_members', filter: `room_id=eq.${room.id}` },
      { event: 'INSERT', schema: 'public', table: 'study_room_events', filter: `room_id=eq.${room.id}` }
    ]
  });

  mesh = createWebRtcMesh({
    localPeerId,
    localUserId: authState.profile.id,
    localUsername: authState.profile.username,
    iceServers,
    maxPeers: MAX_ROOM_PARTICIPANTS - 1,
    sendSignal: (event, payload) => {
      roomChannel?.broadcast(event, payload);
    },
    callbacks: {
      onPeerUpdate: (peers) => {
        remotePeers = peers;
        renderVideoGrid();
      },
      onPeerState: (_peerId, state) => {
        if (state === 'failed' && !hasTurnRelay) {
          showError('A peer could not connect over direct P2P (strict Wi-Fi/NAT). Configure TURN secrets in rtc-ice-config for campus/corporate networks.');
        }
      },
      onError: (msg) => {
        if (msg) showError(msg);
      }
    }
  });

  for (const sigEvent of ['rtc_hello', 'rtc_bye', 'rtc_desc', 'rtc_ice', 'rtc_media_state']) {
    roomChannel.on(`broadcast:${sigEvent}`, (payload) => {
      mesh?.handleSignal(sigEvent, payload);
    });
  }

  roomChannel.on('broadcast:cheer', (payload) => {
    const from = payload?.fromUsername || 'A buddy';
    flashCheer(`${from} sent a cheer!`);
    refreshSnapshot().catch(() => {});
  });

  roomChannel.on('broadcast:proof', () => {
    refreshSnapshot().catch(() => {});
  });

  roomChannel.on('postgres_changes', () => {
    refreshSnapshot().catch(() => {});
  });

  roomChannel.on('subscribed', () => {
    roomChannel.track({
      user_id: authState.profile.id,
      username: authState.profile.username,
      online_at: new Date().toISOString()
    });
    mesh?.start(localStream, {
      videoEnabled: camEnabled,
      audioEnabled: micEnabled,
      screenSharing
    });
  });

  roomChannel.subscribe();
}

// --- Event Listeners ---
els.copyCodeBtn.addEventListener('click', async () => {
  const code = roomSnapshot?.room?.room_code;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    showToast(`Copied room code: ${code}`);
  } catch {
    showError('Could not copy room code.');
  }
});

els.toggleDrawerBtn.addEventListener('click', () => {
  els.roomDrawer.classList.toggle('hidden');
});

els.leaveRoomBtn.addEventListener('click', async () => {
  try {
    const roomId = roomSnapshot?.room?.id;
    cleanupAll();
    if (roomId) await sendAction('STUDY_ROOM_LEAVE', { roomId });
  } catch {
    // Proceed to close tab
  }
  window.close();
});

els.openSidepanelBtn.addEventListener('click', async () => {
  try {
    const win = await chrome.windows?.getCurrent?.();
    if (globalThis.chrome?.sidePanel?.open && win?.id) {
      await chrome.sidePanel.open({ windowId: win.id });
    }
  } catch {
    // Fallback ignored
  }
});

els.micBtn.addEventListener('click', toggleMic);
els.camBtn.addEventListener('click', toggleCam);
els.screenBtn.addEventListener('click', toggleScreenShare);
els.snapBtn.addEventListener('click', snapFromCamera);
els.drawerSnapBtn.addEventListener('click', snapFromCamera);

els.cheerAllBtn.addEventListener('click', async () => {
  if (!roomSnapshot?.room?.id) return;
  try {
    await sendAction('STUDY_ROOM_CHEER', { roomId: roomSnapshot.room.id, targetUserId: null });
    roomChannel?.broadcast('cheer', { fromUsername: authState.profile?.username || 'Buddy', all: true });
    flashCheer('You cheered the whole room!');
    refreshSnapshot().catch(() => {});
  } catch (err) {
    showError(err.message);
  }
});

els.refreshRoomBtn.addEventListener('click', () => {
  Promise.all([refreshSnapshot(), refreshFriends()]).catch((e) => showError(e.message));
});

els.proofFileInput.addEventListener('change', () => {
  const file = els.proofFileInput.files?.[0];
  els.proofFileInput.value = '';
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) {
    showError('Please select an image smaller than 2 MB.');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    uploadProofDataUrl(String(reader.result || ''), file.type || 'image/jpeg').catch((e) => showError(e.message));
  };
  reader.readAsDataURL(file);
});

if (globalThis.chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.lockin_session) return;
    localSessionState = changes.lockin_session.newValue || null;
    updateDockUi();
    renderVideoGrid();
    sendAction('STUDY_ROOM_SYNC_PROGRESS').catch(() => {});
  });
}

window.addEventListener('beforeunload', cleanupAll);

async function init() {
  try {
    const uiState = await sendAction('GET_STATE');
    localSessionState = uiState?.session || null;

    authState = await sendAction('AUTH_GET_STATE');
    if (!authState?.signedIn || !authState?.profile?.id) {
      els.authGate.classList.remove('hidden');
      els.videoGrid.classList.add('hidden');
      updateRtcStatusPill('Signed out', 'warn');
      return;
    }

    localPeerId = `${authState.profile.id}_${Math.random().toString(36).slice(2, 7)}`;

    const params = new URLSearchParams(location.search);
    const requestedRoom = params.get('room');
    if (requestedRoom) {
      const parsed = normalizeRoomCode(requestedRoom);
      if (!parsed.ok) {
        showError(parsed.error);
      } else {
        roomSnapshot = await sendAction('STUDY_ROOM_JOIN_CODE', { roomCode: parsed.roomCode });
      }
    }
    if (!roomSnapshot?.room) {
      roomSnapshot = await sendAction('STUDY_ROOM_SNAPSHOT');
    }
    if (!roomSnapshot?.room) {
      showError('No active study room found. Create or join a room from the Lockin Study Hub.');
      updateRtcStatusPill('No room', 'warn');
      return;
    }

    document.title = `Room ${roomSnapshot.room.room_code} · Lockin`;
    renderDrawer();
    await acquireInitialMedia();
    updateDockUi();
    renderVideoGrid();

    const [iceConfig] = await Promise.all([
      sendAction('RTC_GET_ICE_CONFIG'),
      refreshFriends()
    ]);

    connectRealtimeAndMesh(iceConfig);

    progressIntervalId = setInterval(() => {
      updateDockUi();
      renderVideoGrid();
      sendAction('STUDY_ROOM_SYNC_PROGRESS').catch(() => {});
    }, 30_000);
  } catch (err) {
    showError(err.message);
    updateRtcStatusPill('Error', 'warn');
  }
}

init();
