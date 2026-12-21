import { transcribe } from './dictation-audio.js';

// The worklet emits 100 ms of mono PCM16 per frame. Its last, possibly
// shorter frame belongs only to the complete recording sent on Stop.
const INTERVAL = 25;
const PAUSE = 5;
const MAX_FRAMES = 100;

function audible(frame) {
  let energy = 0;
  for (const sample of frame) energy += sample * sample;
  return energy > frame.length * 160 ** 2; // roughly -46 dBFS
}

// Companion accepts one WAV at a time. Grow a short phrase so Whisper can
// revise earlier words. At a pause or the window limit, keep the displayed
// phrase as a prefix and start the next one. Never queue outdated snapshots.
export function createOfflinePreview(target, signal, show) {
  if (!target.local) throw new Error('Expected Companion');
  let frames = [], prefix = '', displayed = '';
  let voiced = 0, quiet = 0, elapsed = 0, cooldown = 0;
  let dirty = false, stopped = false, pending;
  const previews = new AbortController();
  const previewSignal = AbortSignal.any([signal, previews.signal]);

  async function update(clip, seal) {
    const start = performance.now();
    // If even a short clip takes this long, leave this recording to the
    // final pass. Keep the session signal independent of preview timeouts.
    const timeout = setTimeout(() => previews.abort(), 8000);
    try {
      const text = await transcribe(target, clip, previewSignal);
      if (stopped || previewSignal.aborted) return;
      displayed = (prefix ? prefix + ' ' + text : text).slice(-4096);
      if (seal) prefix = displayed;
      show(displayed);
      // Spend at most about half the time decoding on a slower machine.
      cooldown = Math.ceil((performance.now() - start) * 2 / 100);
    } catch {
      // Empty text, a busy engine or a failed preview never ends recording.
      cooldown = 50;
    } finally {
      clearTimeout(timeout);
      pending = null;
    }
  }

  function send(frame) {
    if (stopped || previewSignal.aborted) return;
    ++elapsed;
    if (audible(frame)) {
      ++voiced;
      quiet = 0;
      dirty = true;
    } else {
      ++quiet;
    }
    if (quiet <= PAUSE || !voiced) frames.push(frame);
    // Keep a little leading audio for soft consonants, not minutes of silence.
    if (frames.length > (voiced ? MAX_FRAMES : 2)) frames.shift();
    if (pending || !voiced) return;
    const pause = quiet >= PAUSE;
    // If speech ended exactly on a periodic update, the last answer already
    // covers this phrase. Don't decode it again or attach the next word to it.
    if (pause && !dirty) {
      prefix = displayed;
      frames = [];
      voiced = quiet = 0;
      return;
    }
    if (!dirty || voiced < 4 || elapsed < cooldown) return;
    if (pause ? elapsed < 10 : Math.min(elapsed, frames.length) < INTERVAL) return;

    // Start a new phrase if another revision at this pace would clip the
    // beginning of the one on screen.
    const seal = pause || frames.length + Math.max(INTERVAL, cooldown) > MAX_FRAMES;
    pending = update(frames.slice(), seal);
    dirty = false;
    elapsed = 0;
    if (seal) {
      frames = [];
      voiced = quiet = 0;
    }
  }

  async function finish(recording) {
    stopped = true;
    if (pending) {
      // Let a nearly complete decode release Companion's single worker.
      // Cancelling it immediately can force a cold model reload.
      const timeout = setTimeout(() => previews.abort(), 1500);
      try { await pending; } finally { clearTimeout(timeout); }
    }
    // After cancellation the worker may still be winding down. Only a 409
    // means the full recording was refused before transcription began.
    for (const delay of [150, 350, 700, 0]) {
      signal.throwIfAborted();
      try {
        return await transcribe(target, recording, signal);
      } catch (error) {
        if (error.status !== 409 || !delay) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  return { send, finish };
}
