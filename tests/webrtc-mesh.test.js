import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebRtcMesh, isPolitePeer } from '../src/core/webrtc-mesh.js';

class MockMediaStream {
  constructor(tracks = []) {
    this._tracks = [...tracks];
  }
  getTracks() { return [...this._tracks]; }
  getVideoTracks() { return this._tracks.filter((t) => t.kind === 'video'); }
  getAudioTracks() { return this._tracks.filter((t) => t.kind === 'audio'); }
  addTrack(track) { this._tracks.push(track); }
  removeTrack(track) { this._tracks = this._tracks.filter((t) => t !== track); }
}

class MockRTCPeerConnection {
  static instances = [];
  constructor(config) {
    this.config = config;
    this.signalingState = 'stable';
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.localDescription = null;
    this.remoteDescription = null;
    this.addedCandidates = [];
    this.transceivers = [];
    this.senders = [];
    this.closed = false;
    this.onicecandidate = null;
    this.ontrack = null;
    this.onconnectionstatechange = null;
    this.oniceconnectionstatechange = null;
    MockRTCPeerConnection.instances.push(this);
  }
  addTrack(track) {
    const sender = {
      track,
      replacedWith: null,
      async replaceTrack(next) {
        this.track = next;
        this.replacedWith = next;
      }
    };
    this.senders.push(sender);
    return sender;
  }
  addTransceiver(kind, init) {
    const tx = {
      direction: init?.direction || 'recvonly',
      receiver: { track: { kind } },
      sender: {
        track: null,
        async replaceTrack(next) { this.track = next; }
      }
    };
    this.transceivers.push(tx);
    return tx;
  }
  getTransceivers() { return this.transceivers; }
  getSenders() { return this.senders; }
  async createOffer() { return { type: 'offer', sdp: 'mock-offer-sdp' }; }
  async createAnswer() { return { type: 'answer', sdp: 'mock-answer-sdp' }; }
  async setLocalDescription(desc) {
    this.localDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async addIceCandidate(cand) { this.addedCandidates.push(cand); }
  restartIce() {}
  close() { this.closed = true; }
}

test('isPolitePeer orders deterministically with no Host/Guest lock', () => {
  assert.equal(isPolitePeer('a_1', 'b_1'), true);
  assert.equal(isPolitePeer('b_1', 'a_1'), false);
});

test('webrtc-mesh discovers peers, resolves glare via Perfect Negotiation, queues early ICE, and replaces tracks', async () => {
  MockRTCPeerConnection.instances = [];
  const signals = [];
  const errors = [];
  const removed = [];

  const camTrack = { id: 'v1', kind: 'video', enabled: true };
  const micTrack = { id: 'a1', kind: 'audio', enabled: false };
  const localStream = new MockMediaStream([camTrack, micTrack]);

  // "peer_b" > "peer_a", so peer_b is impolite and sends initial offer
  const mesh = createWebRtcMesh({
    localPeerId: 'peer_b',
    localUserId: 'u_b',
    localUsername: 'bob',
    sendSignal: (event, payload) => signals.push({ event, payload }),
    RTCPeerConnectionImpl: MockRTCPeerConnection,
    MediaStreamImpl: MockMediaStream,
    callbacks: {
      onError: (m) => errors.push(m),
      onPeerRemoved: (id) => removed.push(id)
    }
  });

  mesh.start(localStream, { videoEnabled: true, audioEnabled: false, screenSharing: false });
  assert.equal(signals[0].event, 'rtc_hello');

  // Receive hello from polite peer_a -> impolite peer_b creates offer
  await mesh.handleSignal('rtc_hello', {
    from: 'peer_a',
    userId: 'u_a',
    username: 'alice',
    videoEnabled: true,
    audioEnabled: false,
    replyExpected: true
  });

  const pc = MockRTCPeerConnection.instances[0];
  assert.ok(pc);
  assert.equal(pc.localDescription?.type, 'offer');
  assert.ok(signals.some((s) => s.event === 'rtc_desc' && s.payload.description.type === 'offer' && s.payload.to === 'peer_a'));

  // Queue early ICE candidate before remoteDescription is set
  await mesh.handleSignal('rtc_ice', {
    from: 'peer_a',
    to: 'peer_b',
    candidate: { candidate: 'early-cand' }
  });
  assert.equal(pc.addedCandidates.length, 0);

  // Impolite peer_b ignores colliding incoming offer while have-local-offer
  await mesh.handleSignal('rtc_desc', {
    from: 'peer_a',
    to: 'peer_b',
    description: { type: 'offer', sdp: 'colliding-offer' }
  });
  assert.equal(pc.remoteDescription, null);

  // Receive answer -> flushes queued ICE candidate
  await mesh.handleSignal('rtc_desc', {
    from: 'peer_a',
    to: 'peer_b',
    description: { type: 'answer', sdp: 'alice-answer' }
  });
  assert.equal(pc.addedCandidates.length, 1);
  assert.equal(pc.addedCandidates[0].candidate, 'early-cand');

  // Replace video track for screen sharing without tearing down peer connection
  const screenTrack = { id: 's1', kind: 'video', enabled: true };
  await mesh.replaceVideoTrack(screenTrack, { screenSharing: true, videoEnabled: true });
  assert.equal(pc.senders[0].replacedWith, null);
  assert.equal(pc.senders[1].replacedWith, screenTrack);
  assert.ok(signals.some((s) => s.event === 'rtc_media_state' && s.payload.screenSharing === true));

  // Enforce maxPeers = 5 (6 total)
  for (let i = 1; i <= 5; i++) {
    await mesh.handleSignal('rtc_hello', { from: `peer_x${i}`, userId: `ux${i}`, username: `u${i}`, replyExpected: false });
  }
  assert.equal(mesh.getPeers().length, 5);
  assert.ok(errors.some((e) => e.includes('6-participant')));

  // Bye cleans up peer
  await mesh.handleSignal('rtc_bye', { from: 'peer_a' });
  assert.equal(pc.closed, true);
  assert.ok(removed.includes('peer_a'));

  mesh.destroy();
  assert.equal(mesh.getPeers().length, 0);
});

test('webrtc-mesh supports receive-only mode when local stream is null', async () => {
  MockRTCPeerConnection.instances = [];
  const mesh = createWebRtcMesh({
    localPeerId: 'peer_a',
    localUserId: 'u_a',
    localUsername: 'alice',
    sendSignal: () => {},
    RTCPeerConnectionImpl: MockRTCPeerConnection,
    MediaStreamImpl: MockMediaStream
  });

  mesh.start(null, { videoEnabled: false, audioEnabled: false });
  await mesh.handleSignal('rtc_hello', {
    from: 'peer_b',
    userId: 'u_b',
    username: 'bob',
    videoEnabled: true,
    replyExpected: false
  });
  const pc = MockRTCPeerConnection.instances[0];
  assert.equal(pc.transceivers.length, 2);
  assert.equal(pc.transceivers[0].direction, 'recvonly');
  assert.equal(pc.transceivers[1].direction, 'recvonly');
  mesh.destroy();
});
