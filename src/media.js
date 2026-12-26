// PCM16 mono. Bound startup latency without delivering a burst to Gemini's VAD.
export function createInputQueue(deliver, fail) {
  const frames = [];
  let ready = false, timer, stopped = false, bytes = 0;
  function pump() {
    if (!ready || stopped || timer || !frames.length) return;
    const frame = frames.shift();
    bytes -= frame.length;
    deliver(frame);
    // Catch up at 1.5x during startup, then follow the incoming media clock.
    if (frames.length) timer = setTimeout(() => {
      timer = null;
      pump();
    }, Math.max(1, frame.length / 48));
  }
  return {
    push(pcm) {
      if (stopped || !pcm.length || pcm.length % 2) return;
      if (bytes + pcm.length > 32000 * 10) return fail('Audio setup timed out');
      for (let i = 0; i < pcm.length; i += 1280) frames.push(pcm.subarray(i, i + 1280));
      bytes += pcm.length;
      pump();
    },
    start() { ready = true; pump(); },
    stop() { stopped = true; clearTimeout(timer); frames.length = 0; },
  };
}

// Limit sent-but-unplayed audio. Marks are unique even after clear, since a
// provider may acknowledge a mark for audio it discarded.
export function createPlayback({ send, mark, clear, onPlayed, onTimeout }) {
  let queue = [], due = 0, timer, fallback, seq = 0, pending = null;
  function pump() {
    if (timer || pending) return;
    while (queue.length) {
      // Keep ~240 ms of audio queued ahead at Twilio so timer jitter and
      // network hiccups do not leave gaps (heard as buffering/stutter).
      const wait = due - Date.now() - 240;
      if (wait > 0) {
        timer = setTimeout(() => { timer = null; pump(); }, wait);
        return;
      }
      const next = queue.shift();
      if (typeof next === 'string') {
        const name = 'turn-' + (++seq);
        pending = { name, kind: next };
        fallback = setTimeout(() => {
          onTimeout?.();
          acknowledge(name);
        }, Math.max(0, due - Date.now()) + 1600);
        mark(name);
        return;
      }
      due = Math.max(due, Date.now()) + next.length / 48;
      send(next);
    }
  }
  function acknowledge(name) {
    if (!pending || pending.name !== name) return;
    clearTimeout(fallback);
    const { kind } = pending;
    pending = null;
    due = 0;
    onPlayed(kind);
    pump();
  }
  function reset(interrupt = true) {
    clearTimeout(timer);
    clearTimeout(fallback);
    timer = pending = null;
    queue = [];
    due = 0;
    if (interrupt) clear();
  }
  return {
    audio(pcm) {
      for (let i = 0; i < pcm.length; i += 1920) queue.push(pcm.subarray(i, i + 1920));
      pump();
    },
    finish(kind) { queue.push(kind); pump(); },
    acknowledge, reset,
    get busy() { return Boolean(queue.length || pending || due > Date.now()); },
  };
}
