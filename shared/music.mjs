// All times are seconds. This module is shared by the live preview and server.
export const VERSION = 'pitch-v3';
export function cents(hz, target, octave = true) {
  const raw = 1200 * Math.log2(hz / target);
  return octave ? raw - Math.round(raw / 1200) * 1200 : raw;
}

export function manualMap(points, duration) {
  if (
    !Array.isArray(points) ||
    points.length !== 2 ||
    points.some((p) => ![p?.video, p?.studio].every((t) => Number.isFinite(t) && t >= 0))
  ) {
    throw new Error('Mark both beats in each track.');
  }
  const [first, last] = points;
  const distance = last.video - first.video;
  const a = (last.studio - first.studio) / distance;
  const b = first.studio - first.video * a;
  if (distance < 2 || last.video > duration + 0.1 || a < 0.75 || a > 1.25) {
    throw new Error(
      'Choose matching beats at least two seconds apart, in order, at similar tempos.',
    );
  }
  return {
    method: 'manual-v1',
    points,
    tk: [0, duration],
    tref: [b, a * duration + b],
    quality: 0,
    segments: [{ tk_start: 0, tk_end: duration, a, b, quality: 0 }],
  };
}

// Reproject from immutable studio pitches. Legacy tracks only have the previous
// mapped contour, so recover its approximate source times once from the base map.
export function retime(ref, points) {
  if (!points) return ref;
  const warp = manualMap(points, ref.duration);
  const { a, b } = warp.segments[0];
  const original = ref.warp_T;
  const source =
    ref.studio_pitch ||
    ref.f0_ref_on_k.map((note) => {
      const segment = original?.segments?.find((s) => note.t < s.tk_end);
      const t = segment
        ? segment.a * note.t + segment.b
        : original?.tref?.length
          ? (note.t * original.tref.at(-1)) / ref.duration
          : note.t;
      return { ...note, t };
    });
  const notes = [];
  const fps = ref.fps || 50;
  let index = 0;
  for (let frame = 0; frame < ref.duration * fps; frame++) {
    const t = frame / fps,
      target = a * t + b;
    while (index + 1 < source.length && source[index + 1].t <= target + 0.5 / fps) index++;
    if (source[index] && Math.abs(source[index].t - target) <= 0.51 / fps)
      notes.push({ ...source[index], t });
  }
  if (!notes.length) throw new Error('No reference vocals overlap these beats.');
  return {
    ...ref,
    warp_T: { ...warp, semitones: original?.semitones || 0 },
    f0_ref_on_k: notes,
    note_bins: [],
    phrases_k: phrases(notes, ref.beats_k, ref.duration),
  };
}

export function phrases(notes, beats = [], duration) {
  if (!notes.length) return [];
  const list = [];
  let begin = notes[0].t;
  let prev = begin;
  function close(end) {
    list.push({ id: list.length + 1, start: begin, end: Math.min(duration, end) });
  }
  for (const { t } of notes) {
    const gap = t - prev;
    // Prefer a beat inside a breath. Split uninterrupted singing on a beat.
    if ((gap > 0.42 && prev - begin >= 1.97) || gap > 1.6 || t - begin >= 10) {
      const beat = beats.find((b) => b > prev && b <= t);
      if (gap > 0.42 || beat !== undefined || t - begin >= 12) {
        close(beat ?? Math.min(prev + 0.02, t));
        begin = t;
      }
    }
    prev = t;
  }
  close(prev + 0.02);
  return list;
}

function entrances(frames) {
  const starts = [];
  let prev = -Infinity;
  for (const frame of frames) {
    if (!frame.f0) continue;
    if (frame.t - prev > 0.18) starts.push(frame.t);
    prev = frame.t;
  }
  return starts;
}

function timingMatches(targets, sung) {
  const matched = new Map();
  const actual = entrances(sung);
  let i = 0;
  for (const t of entrances(targets)) {
    while (i < actual.length && actual[i] < t - 0.32) i++;
    if (i === actual.length || actual[i] > t + 0.32) continue;
    if (Math.abs(actual[i + 1] - t) < Math.abs(actual[i] - t)) i++;
    matched.set(t, actual[i++] - t);
  }
  return matched;
}

export function validateFrames(frames, duration) {
  if (!Array.isArray(frames) || !frames.length || frames.length > 120 * (duration + 1))
    return false;
  return frames.every(
    (s, i) =>
      Number.isFinite(s?.t) &&
      s.t >= 0 &&
      s.t <= duration + 0.5 &&
      (!i || s.t > frames[i - 1].t) &&
      Number.isFinite(s.f0) &&
      (s.f0 === 0 || (s.f0 >= 50 && s.f0 <= 1200)),
  );
}

// One vote per voiced reference tick, independent of worklet or display rate.
// Missing microphone frames are misses. Rests never contribute to the denominator.
export function score(ref, frames, { octave = true, start = 0, end = ref.duration } = {}) {
  const targets = ref.f0_ref_on_k.filter((n) => n.t >= start && n.t < end && n.f0 && n.conf >= 0.3);
  const hits = timingMatches(targets, frames);
  const starts = new Set(entrances(targets));
  let i = 0;
  const ticks = targets.map((note) => {
    while (i + 1 < frames.length && frames[i + 1].t < note.t) i++;
    let sample = frames[i];
    if (frames[i + 1] && frames[i + 1].t - note.t < note.t - sample.t) sample = frames[i + 1];
    const voiced = sample?.f0 && Math.abs(sample.t - note.t) <= 0.065;
    const error = voiced ? cents(sample.f0, note.f0, octave) : null;
    // Full credit within 20 cents. Half credit near a semitone.
    const pitch = voiced ? 100 * Math.exp(-((Math.max(0, Math.abs(error) - 20) / 95) ** 2)) : 0;
    return { t: note.t, pitch, error };
  });
  function summarize(section) {
    let pitch = 0,
      covered = 0,
      rhythm = 0,
      count = 0,
      onTime = 0,
      error = 0,
      delay = 0,
      matched = 0;
    for (const tick of section) {
      pitch += tick.pitch;
      if (tick.error !== null) {
        covered++;
        error += tick.error;
      }
      if (!starts.has(tick.t)) continue;
      count++;
      const delta = hits.get(tick.t);
      if (delta === undefined) continue;
      matched++;
      delay += delta;
      if (Math.abs(delta) <= 0.1) onTime++;
      rhythm += 100 * Math.max(0, 1 - Math.max(0, Math.abs(delta) - 0.045) / 0.25);
    }
    const n = section.length || 1;
    const coverage = (100 * covered) / n;
    pitch /= n;
    rhythm = count ? rhythm / count : coverage;
    const total = covered ? 0.75 * pitch + 0.15 * rhythm + 0.1 * coverage : 0;
    return {
      total,
      pitch,
      rhythm,
      coverage,
      meanCents: covered ? error / covered : null,
      delayMs: matched ? Math.round((1000 * delay) / matched) : null,
      onBeat: count ? (100 * onTime) / count : null,
      seconds: section.length / (ref.fps || 50),
    };
  }
  const totals = summarize(ticks);
  const perPhrase = [];
  let cursor = 0;
  for (const phrase of ref.phrases_k || []) {
    while (cursor < ticks.length && ticks[cursor].t < phrase.start) cursor++;
    const left = cursor;
    while (cursor < ticks.length && ticks[cursor].t < phrase.end) cursor++;
    if (cursor > left) perPhrase.push({ ...phrase, ...summarize(ticks.slice(left, cursor)) });
  }
  const badges = [];
  if (totals.pitch >= 90) badges.push({ name: 'Pitch perfect' });
  if (totals.coverage >= 95) badges.push({ name: 'Full voice' });
  if (totals.onBeat >= 90 && totals.coverage >= 75) badges.push({ name: 'Right on time' });
  return {
    version: VERSION,
    octave,
    totals,
    perPhrase,
    badges,
    performance_data: { timestamps: frames.map((f) => f.t), frequencies: frames.map((f) => f.f0) },
  };
}
