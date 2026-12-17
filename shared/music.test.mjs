import test from 'node:test';
import assert from 'node:assert/strict';
import { score, phrases, retime, manualMap, validateFrames } from './music.mjs';

const target = (t) => (t >= 1 && t < 3 ? 220 : t >= 4 && t < 7 ? 330 : 0);
function take(rate, play = target) {
  return Array.from({ length: 8 * rate }, (_, i) => ({ t: i / rate, f0: play(i / rate), conf: 1 }));
}
const notes = take(50).filter((n) => n.f0);
const ref = {
  fps: 50,
  duration: 8,
  beats_k: [3.5],
  f0_ref_on_k: notes,
  phrases_k: phrases(notes, [3.5], 8),
};
test('voiced duration gives consistent results across sample rates', () => {
  for (const rate of [20, 25, 50, 100]) {
    const get = (fn) => score(ref, take(rate, fn)).totals;
    const ideal = get(target);
    assert.ok(ideal.total > 98);
    assert.equal(get(() => 0).total, 0);
    assert.ok(get((t) => target(t) * 0.94).total < 65);
    assert.ok(get((t) => target(t - 0.22)).total < 90);
    assert.ok(get((t) => (t < 3 ? target(t) : 0)).total < 45);
    assert.equal(get((t) => target(t) * 2).total, ideal.total);
    assert.ok(
      score(
        ref,
        take(rate, (t) => target(t) * 2),
        { octave: false },
      ).totals.total < 30,
    );
    assert.equal(get((t) => target(t - 0.22)).onBeat, 0);
  }
});
test('phrase breaks and correction respect breaths, rollback and ordering', () => {
  assert.equal(ref.phrases_k[0].end, 3.5);
  const points = [
    { video: 1, studio: 0 },
    { video: 6, studio: 5 },
  ];
  const mapped = retime(ref, points);
  assert.equal(mapped.f0_ref_on_k[0].t, 2);
  assert.equal(ref.f0_ref_on_k[0].t, 1);
  assert.throws(() => manualMap(points.reverse(), 8));
  assert.equal(validateFrames(take(25).reverse(), 8), false);
});
