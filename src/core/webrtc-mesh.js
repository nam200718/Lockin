/**
 * Zero-dependency WebRTC P2P Mesh Controller for Lockin Study Rooms (max 6 total = 5 remote peers).
 * Implements MDN Perfect Negotiation with deterministic polite/impolite roles (no Host/Guest lock).
 */

export const DEFAULT_STUN_SERVERS = Object.freeze([
  Object.freeze({
    urls: Object.freeze([
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun.cloudflare.com:3478'
    ])
  })
]);

export function isPolitePeer(localPeerId, remotePeerId) {
  return String(localPeerId || '') < String(remotePeerId || '');
}

/**
 * Creates a WebRTC mesh coordinator wired to a broadcast signaling callback.
 * @param {object} config
 * @param {string} config.localPeerId
 * @param {string} config.localUserId
 * @param {string} config.localUsername
 * @param {Array<object>} [config.iceServers]
 * @param {(event: string, payload: object) => void} config.sendSignal
 * @param {number} [config.maxPeers=5]
 * @param {typeof RTCPeerConnection} [config.RTCPeerConnectionImpl]
 * @param {typeof MediaStream} [config.MediaStreamImpl]
 * @param {object} [config.callbacks]
 */
export function createWebRtcMesh({
  localPeerId,
  localUserId,
  localUsername,
  iceServers = DEFAULT_STUN_SERVERS,
  sendSignal,
  maxPeers = 5,
  RTCPeerConnectionImpl = globalThis.RTCPeerConnection,
  MediaStreamImpl = globalThis.MediaStream,
  callbacks = {}
} = {}) {
  const onPeerUpdate = typeof callbacks.onPeerUpdate === 'function' ? callbacks.onPeerUpdate : () => {};
  const onPeerRemoved = typeof callbacks.onPeerRemoved === 'function' ? callbacks.onPeerRemoved : () => {};
  const onPeerState = typeof callbacks.onPeerState === 'function' ? callbacks.onPeerState : () => {};
  const onError = typeof callbacks.onError === 'function' ? callbacks.onError : () => {};

  const peers = new Map();
  let localStream = null;
  let localMediaState = {
    videoEnabled: false,
    audioEnabled: false,
    screenSharing: false
  };
  let started = false;
  let destroyed = false;

  function serializePeers() {
    return Array.from(peers.values()).map((p) => ({
      peerId: p.peerId,
      userId: p.userId,
      username: p.username,
      stream: p.stream,
      connectionState: p.connectionState,
      videoEnabled: p.videoEnabled,
      audioEnabled: p.audioEnabled,
      screenSharing: p.screenSharing
    }));
  }

  function emitUpdate() {
    onPeerUpdate(serializePeers());
  }

  function safeSend(event, payload) {
    if (destroyed || typeof sendSignal !== 'function') return;
    try {
      sendSignal(event, payload);
    } catch (err) {
      onError(err?.message || 'Signaling send failed.');
    }
  }

  function broadcastHello(replyExpected = true) {
    safeSend('rtc_hello', {
      from: localPeerId,
      userId: localUserId,
      username: localUsername,
      videoEnabled: localMediaState.videoEnabled,
      audioEnabled: localMediaState.audioEnabled,
      screenSharing: localMediaState.screenSharing,
      replyExpected
    });
  }

  function serializeDescription(desc) {
    if (!desc) return null;
    return {
      type: desc.type,
      sdp: desc.sdp
    };
  }

  function serializeCandidate(cand) {
    if (!cand) return null;
    if (typeof cand.toJSON === 'function') return cand.toJSON();
    return {
      candidate: cand.candidate,
      sdpMid: cand.sdpMid,
      sdpMLineIndex: cand.sdpMLineIndex,
      usernameFragment: cand.usernameFragment
    };
  }

  async function makeOffer(peer, { iceRestart = false } = {}) {
    if (destroyed || !peer?.pc || peer.makingOffer) return;
    const pc = peer.pc;
    try {
      peer.makingOffer = true;
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (pc.signalingState !== 'stable' && !iceRestart) return;
      await pc.setLocalDescription(offer);
      safeSend('rtc_desc', {
        from: localPeerId,
        to: peer.peerId,
        description: serializeDescription(pc.localDescription || offer)
      });
    } catch (err) {
      onError(err?.message || 'Failed to create WebRTC offer.');
    } finally {
      peer.makingOffer = false;
    }
  }

  function attachLocalTracks(pc) {
    const audioTracks = localStream?.getAudioTracks?.() || [];
    const videoTracks = localStream?.getVideoTracks?.() || [];

    if (audioTracks.length > 0) {
      for (const track of audioTracks) {
        pc.addTrack(track, localStream);
      }
    } else if (typeof pc.addTransceiver === 'function') {
      try {
        pc.addTransceiver('audio', { direction: 'recvonly' });
      } catch {
        // Ignore transceiver fallback errors in older implementations
      }
    }

    if (videoTracks.length > 0) {
      for (const track of videoTracks) {
        pc.addTrack(track, localStream);
      }
    } else if (typeof pc.addTransceiver === 'function') {
      try {
        pc.addTransceiver('video', { direction: 'recvonly' });
      } catch {
        // Ignore transceiver fallback errors
      }
    }
  }

  function ensurePeer(peerId, meta = {}) {
    if (peers.has(peerId)) {
      const existing = peers.get(peerId);
      if (meta.userId) existing.userId = meta.userId;
      if (meta.username) existing.username = meta.username;
      if (typeof meta.videoEnabled === 'boolean') existing.videoEnabled = meta.videoEnabled;
      if (typeof meta.audioEnabled === 'boolean') existing.audioEnabled = meta.audioEnabled;
      if (typeof meta.screenSharing === 'boolean') existing.screenSharing = meta.screenSharing;
      return { peer: existing, created: false };
    }

    if (peers.size >= maxPeers) {
      return { peer: null, created: false, full: true };
    }

    if (typeof RTCPeerConnectionImpl !== 'function') {
      onError('WebRTC is unavailable in this browser.');
      return { peer: null, created: false };
    }

    const pc = new RTCPeerConnectionImpl({
      iceServers: Array.isArray(iceServers) && iceServers.length > 0 ? iceServers : DEFAULT_STUN_SERVERS
    });
    const remoteStream = typeof MediaStreamImpl === 'function' ? new MediaStreamImpl() : null;

    const peer = {
      peerId,
      userId: meta.userId || peerId,
      username: meta.username || 'Study Buddy',
      pc,
      stream: remoteStream,
      connectionState: 'new',
      videoEnabled: Boolean(meta.videoEnabled),
      audioEnabled: Boolean(meta.audioEnabled),
      screenSharing: Boolean(meta.screenSharing),
      polite: isPolitePeer(localPeerId, peerId),
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      pendingIceCandidates: [],
      iceRestartAttempted: false
    };

    peers.set(peerId, peer);

    pc.onicecandidate = (evt) => {
      if (!evt?.candidate) return;
      safeSend('rtc_ice', {
        from: localPeerId,
        to: peer.peerId,
        candidate: serializeCandidate(evt.candidate)
      });
    };

    pc.ontrack = (evt) => {
      if (evt?.streams?.[0]) {
        peer.stream = evt.streams[0];
      } else if (evt?.track && peer.stream && typeof peer.stream.addTrack === 'function') {
        const existingTracks = peer.stream.getTracks?.() || [];
        if (!existingTracks.includes(evt.track)) {
          peer.stream.addTrack(evt.track);
        }
      }
      emitUpdate();
    };

    pc.onconnectionstatechange = () => {
      peer.connectionState = pc.connectionState || 'new';
      onPeerState(peer.peerId, peer.connectionState);
      emitUpdate();
    };

    pc.oniceconnectionstatechange = () => {
      const iceState = pc.iceConnectionState;
      if (iceState === 'connected' || iceState === 'completed') {
        peer.iceRestartAttempted = false;
        peer.connectionState = 'connected';
        onPeerState(peer.peerId, 'connected');
        emitUpdate();
      } else if (iceState === 'failed') {
        peer.connectionState = 'failed';
        onPeerState(peer.peerId, 'failed');
        emitUpdate();
        if (!peer.iceRestartAttempted && !peer.polite) {
          peer.iceRestartAttempted = true;
          pc.restartIce?.();
          makeOffer(peer, { iceRestart: true });
        }
      } else if (iceState === 'disconnected') {
        peer.connectionState = 'disconnected';
        onPeerState(peer.peerId, 'disconnected');
        emitUpdate();
      }
    };

    attachLocalTracks(pc);
    emitUpdate();
    return { peer, created: true };
  }

  function removePeer(peerId) {
    const peer = peers.get(peerId);
    if (!peer) return;
    peers.delete(peerId);
    try {
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.onconnectionstatechange = null;
      peer.pc.oniceconnectionstatechange = null;
      peer.pc.close();
    } catch {
      // Ignore close errors
    }
    onPeerRemoved(peerId);
    emitUpdate();
  }

  async function flushPendingIce(peer) {
    const queued = peer.pendingIceCandidates.splice(0, peer.pendingIceCandidates.length);
    for (const cand of queued) {
      try {
        await peer.pc.addIceCandidate(cand);
      } catch {
        if (!peer.ignoreOffer) {
          // Ignore malformed candidate edge cases
        }
      }
    }
  }

  async function handleHello(payload) {
    const from = String(payload?.from || '');
    if (!from || from === localPeerId) return;

    const { peer, created, full } = ensurePeer(from, {
      userId: payload.userId,
      username: payload.username,
      videoEnabled: payload.videoEnabled,
      audioEnabled: payload.audioEnabled,
      screenSharing: payload.screenSharing
    });

    if (full) {
      onError('Room has reached the 6-participant WebRTC limit.');
      return;
    }
    if (!peer) return;

    emitUpdate();

    if (payload.replyExpected !== false) {
      broadcastHello(false);
    }

    if (created && !peer.polite) {
      await makeOffer(peer);
    }
  }

  async function handleDescription(payload) {
    const from = String(payload?.from || '');
    const to = String(payload?.to || '');
    const description = payload?.description;
    if (!from || from === localPeerId || to !== localPeerId || !description?.type) return;

    const { peer } = ensurePeer(from);
    if (!peer) return;
    const pc = peer.pc;

    const readyForOffer =
      !peer.makingOffer &&
      (pc.signalingState === 'stable' || peer.isSettingRemoteAnswerPending);
    const offerCollision = description.type === 'offer' && !readyForOffer;

    peer.ignoreOffer = !peer.polite && offerCollision;
    if (peer.ignoreOffer) return;

    try {
      peer.isSettingRemoteAnswerPending = description.type === 'answer';
      await pc.setRemoteDescription(description);
      peer.isSettingRemoteAnswerPending = false;
      await flushPendingIce(peer);

      if (description.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        safeSend('rtc_desc', {
          from: localPeerId,
          to: from,
          description: serializeDescription(pc.localDescription || answer)
        });
      }
    } catch (err) {
      peer.isSettingRemoteAnswerPending = false;
      onError(err?.message || 'WebRTC negotiation failed.');
    }
  }

  async function handleIce(payload) {
    const from = String(payload?.from || '');
    const to = String(payload?.to || '');
    const candidate = payload?.candidate;
    if (!from || from === localPeerId || to !== localPeerId || !candidate) return;

    const peer = peers.get(from);
    if (!peer) return;

    if (!peer.pc.remoteDescription) {
      peer.pendingIceCandidates.push(candidate);
      return;
    }

    try {
      await peer.pc.addIceCandidate(candidate);
    } catch (err) {
      if (!peer.ignoreOffer) {
        onError(err?.message || 'Failed to add ICE candidate.');
      }
    }
  }

  function handleMediaState(payload) {
    const from = String(payload?.from || '');
    if (!from || from === localPeerId) return;
    const peer = peers.get(from);
    if (!peer) return;

    if (typeof payload.videoEnabled === 'boolean') peer.videoEnabled = payload.videoEnabled;
    if (typeof payload.audioEnabled === 'boolean') peer.audioEnabled = payload.audioEnabled;
    if (typeof payload.screenSharing === 'boolean') peer.screenSharing = payload.screenSharing;
    emitUpdate();
  }

  async function replaceKindTrack(kind, newTrack, statePatch = {}) {
    if (destroyed) return;
    localMediaState = { ...localMediaState, ...statePatch };

    if (!localStream && newTrack && typeof MediaStreamImpl === 'function') {
      localStream = new MediaStreamImpl([newTrack]);
    } else if (localStream && typeof localStream.getTracks === 'function') {
      const existing = kind === 'video' ? localStream.getVideoTracks() : localStream.getAudioTracks();
      for (const oldTrack of existing) {
        if (oldTrack !== newTrack && typeof localStream.removeTrack === 'function') {
          localStream.removeTrack(oldTrack);
        }
      }
      if (newTrack && !existing.includes(newTrack) && typeof localStream.addTrack === 'function') {
        localStream.addTrack(newTrack);
      }
    }

    for (const peer of peers.values()) {
      const pc = peer.pc;
      const senders = pc.getSenders?.() || [];
      const sender = senders.find(
        (s) => s?.track?.kind === kind || s?.track === null
      );
      if (sender && typeof sender.replaceTrack === 'function') {
        try {
          await sender.replaceTrack(newTrack || null);
          continue;
        } catch {
          // Fall through to addTrack + renegotiation if needed
        }
      }
      if (newTrack && typeof pc.addTrack === 'function') {
        const transceivers = pc.getTransceivers?.() || [];
        const matchingTx = transceivers.find((tx) => tx?.receiver?.track?.kind === kind);
        if (matchingTx?.sender && typeof matchingTx.sender.replaceTrack === 'function') {
          try {
            matchingTx.direction = 'sendrecv';
            await matchingTx.sender.replaceTrack(newTrack);
          } catch {
            pc.addTrack(newTrack, localStream);
          }
        } else {
          pc.addTrack(newTrack, localStream);
        }
        if (!peer.polite) {
          await makeOffer(peer);
        } else {
          safeSend('rtc_hello', {
            from: localPeerId,
            userId: localUserId,
            username: localUsername,
            videoEnabled: localMediaState.videoEnabled,
            audioEnabled: localMediaState.audioEnabled,
            screenSharing: localMediaState.screenSharing,
            replyExpected: false
          });
        }
      }
    }

    safeSend('rtc_media_state', {
      from: localPeerId,
      ...localMediaState
    });
  }

  return {
    start(stream = null, initialMediaState = {}) {
      if (destroyed) return;
      localStream = stream || null;
      localMediaState = {
        videoEnabled: Boolean(initialMediaState.videoEnabled),
        audioEnabled: Boolean(initialMediaState.audioEnabled),
        screenSharing: Boolean(initialMediaState.screenSharing)
      };
      started = true;
      broadcastHello(true);
    },

    async handleSignal(event, payload) {
      if (destroyed || !started) return;
      if (event === 'rtc_hello') {
        await handleHello(payload);
      } else if (event === 'rtc_bye') {
        const from = String(payload?.from || '');
        if (from && from !== localPeerId) removePeer(from);
      } else if (event === 'rtc_desc') {
        await handleDescription(payload);
      } else if (event === 'rtc_ice') {
        await handleIce(payload);
      } else if (event === 'rtc_media_state') {
        handleMediaState(payload);
      }
    },

    setMediaState(patch = {}) {
      localMediaState = { ...localMediaState, ...patch };
      safeSend('rtc_media_state', {
        from: localPeerId,
        ...localMediaState
      });
    },

    async replaceVideoTrack(newTrack, opts = {}) {
      await replaceKindTrack('video', newTrack, {
        videoEnabled: opts.videoEnabled ?? Boolean(newTrack),
        screenSharing: Boolean(opts.screenSharing)
      });
    },

    async replaceAudioTrack(newTrack, opts = {}) {
      await replaceKindTrack('audio', newTrack, {
        audioEnabled: opts.audioEnabled ?? Boolean(newTrack)
      });
    },

    getLocalMediaState() {
      return { ...localMediaState };
    },

    getPeers() {
      return serializePeers();
    },

    destroy() {
      if (destroyed) return;
      safeSend('rtc_bye', { from: localPeerId });
      destroyed = true;
      for (const peerId of Array.from(peers.keys())) {
        removePeer(peerId);
      }
    }
  };
}
