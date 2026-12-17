import assert from 'node:assert/strict';
import test from 'node:test';
import { guideAt, pitchAt, syncGuide } from './timing.js';

const warp = { segments: [
  { tk_end: 10, a: 1, b: -3 },
  { tk_end: 20, a: 1.02, b: -3.2 }
] };

test('sparse pitch stays silent through rests and resumes on the video clock', () => {
  const ref = { fps: 50, f0_ref_on_k: [
    { t: 3, f0: 440, conf: 1 }, { t: 9, f0: 220, conf: .9 }
  ] };
  assert.equal(pitchAt(ref, 0), null);
  assert.equal(pitchAt(ref, 3.01).f0, 440);
  assert.equal(pitchAt(ref, 3.02), null);
  assert.equal(pitchAt(ref, 8.99), null);
  assert.equal(pitchAt(ref, 9).f0, 220);
});

test('legacy guide playback keeps the original clock', () => {
  assert.deepEqual(guideAt({ segments: [] }, 12), { time: 12, rate: 1 });
});

test('guide starts after the count-in, seeks, changes speed and stops at either end', () => {
  const audio = {
    duration: 14, currentTime: 0, paused: true,
    play() { this.paused = false; }, pause() { this.paused = true; }
  };
  syncGuide(audio, warp, 2, true);
  assert.ok(audio.paused);
  syncGuide(audio, warp, 3.5, true);
  assert.equal(audio.currentTime, .5);
  assert.equal(audio.paused, false);
  syncGuide(audio, warp, 15, true);
  assert.ok(Math.abs(audio.currentTime - 12.1) < 1e-8);
  assert.equal(audio.playbackRate, 1.02);
  syncGuide(audio, warp, 19, true);
  assert.ok(audio.paused);
  syncGuide(audio, warp, 8, true);
  assert.equal(audio.currentTime, 5);
  syncGuide(audio, warp, 8, false);
  assert.ok(audio.paused);
});

test('the mic processor emits each complete buffer and never invents a pitch for silence', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('../public/workers/pitch-processor.js', import.meta.url), 'utf8');
  const frames = [];
  let processor;
  runInNewContext(source, {
    sampleRate: 48000, currentTime: 0,
    AudioWorkletProcessor: class { port = { postMessage: data => frames.push(data) }; },
    registerProcessor: (_, Processor) => { processor = new Processor(); }
  });
  processor.process([[new Float32Array(2048)]]);
  processor.process([[Float32Array.from({ length: 2048 }, (_, i) => Math.sin(i * 2 * Math.PI * 440 / 48000))]]);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].frequency, 0);
  assert.ok(Math.abs(frames[1].frequency - 440) < 1);
});
