// Janela escondida: captura o ecrã e envia-o por WebRTC ao telemóvel.
let pc = null;
let stream = null;
let current = null;

function stop() {
  if (pc) { try { pc.close(); } catch {} pc = null; }
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  current = null;
}

function waitForIce(peer, ms) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    peer.addEventListener('icegatheringstatechange', () => {
      if (peer.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
    });
  });
}

window.bridge.onStop(stop);

window.bridge.onStart(async ({ sessionId, sdp, sourceId, iceServers }) => {
  stop();
  current = sessionId;
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: sourceId,
            maxWidth: 1920, maxHeight: 1200, maxFrameRate: 30,
          },
        },
      });
    } catch (e) {
      // Alternativa moderna (o processo principal escolhe o ecrã automaticamente).
      console.warn('getUserMedia desktop falhou, a tentar getDisplayMedia', e);
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30, width: { max: 1920 } }, audio: false });
    }
    const track = stream.getVideoTracks()[0];
    track.contentHint = 'detail'; // texto nítido > fluidez

    pc = new RTCPeerConnection({ iceServers });
    const mine = pc;

    pc.ondatachannel = (e) => {
      e.channel.onmessage = (m) => { if (pc === mine) window.bridge.input(m.data); };
    };

    pc.onconnectionstatechange = () => {
      if (pc !== mine) return;
      const s = pc.connectionState;
      if (s === 'connected') window.bridge.state({ sessionId, status: 'connected' });
      else if (s === 'failed' || s === 'closed') window.bridge.state({ sessionId, status: s });
      else if (s === 'disconnected') window.bridge.state({ sessionId, status: 'instável' });
    };

    await pc.setRemoteDescription({ type: 'offer', sdp });
    const sender = pc.addTrack(track, stream);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    try {
      const p = sender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = 6_000_000;
      p.encodings[0].maxFramerate = 30;
      p.degradationPreference = 'maintain-resolution';
      await sender.setParameters(p);
    } catch (e) { console.warn('setParameters', e); }

    await waitForIce(pc, 4000);
    if (current !== sessionId) return;
    window.bridge.answer({ sessionId, sdp: pc.localDescription.sdp });
  } catch (e) {
    console.error(e);
    window.bridge.state({ sessionId, status: 'failed' });
    stop();
  }
});
