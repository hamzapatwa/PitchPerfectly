// Pitch timestamps are already on the video clock. Silence has no array entry.
export function pitchAt(reference, time) {
  const notes = reference?.f0_ref_on_k;
  if (!notes?.length || !Number.isFinite(time) || time < 0) return null;
  let left = 0, right = notes.length;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (notes[mid].t <= time + 1e-9) left = mid + 1;
    else right = mid;
  }
  const note = notes[left - 1];
  return note && time - note.t < 1 / (reference.fps || 50) - 1e-9 &&
    note.conf >= (reference.config?.pitch_conf_threshold ?? 0.3) ? note : null;
}

// Original guide audio still runs on the studio clock. Legacy references have
// empty segments and incompatible grid lengths, so preserve their old playback.
export function guideAt(warp, time) {
  const segments = warp?.segments;
  if (!segments?.length) return { time, rate: 1 };
  const segment = segments.find(s => time < s.tk_end) ?? segments.at(-1);
  return { time: segment.a * time + segment.b, rate: segment.a };
}

export function syncGuide(audio, warp, time, playing) {
  const target = guideAt(warp, time);
  if (!playing || time < 0 || target.time < 0 || target.time >= audio.duration) {
    if (!audio.paused) audio.pause();
    return;
  }
  const drift = target.time - audio.currentTime;
  if (audio.paused || Math.abs(drift) > 0.1) audio.currentTime = target.time;
  const correction = Math.abs(drift) < 0.1 ? Math.max(-0.03, Math.min(0.03, drift * 0.5)) : 0;
  const rate = Math.round((target.rate + correction) * 1000) / 1000;
  if (audio.playbackRate !== rate) audio.playbackRate = rate;
  if (audio.paused) return audio.play();
}
