import React, { useEffect, useRef } from 'react';
import { cents } from '../../../shared/music.mjs';
import { pitchAt } from '../timing';

export function noteName(hz) {
  if (!hz) return '—';
  const midi = Math.round(69 + 12 * Math.log2(hz / 440));
  return (
    ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][midi % 12] +
    (Math.floor(midi / 12) - 1)
  );
}
export default function PitchLane({ reference, position, frames, octave }) {
  const canvas = useRef(null);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el.getContext('2d');
    const width = el.clientWidth,
      height = el.clientHeight,
      scale = window.devicePixelRatio || 1;
    if (el.width !== Math.round(width * scale) || el.height !== Math.round(height * scale)) {
      el.width = Math.round(width * scale);
      el.height = Math.round(height * scale);
    }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const x = (t) => width * (0.35 + (t - position) / 6);
    const y = (hz) => height * (0.95 - (0.9 * Math.log2(hz / 50)) / Math.log2(24));
    ctx.lineWidth = 1;
    for (const hz of [110, 220, 440]) {
      ctx.strokeStyle = '#383642';
      ctx.beginPath();
      ctx.moveTo(30, y(hz));
      ctx.lineTo(width, y(hz));
      ctx.stroke();
      ctx.fillStyle = '#aca9bd';
      ctx.fillText(noteName(hz), 5, y(hz) + 4);
    }
    ctx.lineCap = 'round';
    const notes = reference.f0_ref_on_k;
    ctx.strokeStyle = '#b39aff';
    ctx.lineWidth = 6;
    ctx.beginPath();
    for (const n of notes) {
      if (n.t < position - 2.2) continue;
      if (n.t > position + 4) break;
      ctx.moveTo(x(n.t), y(n.f0));
      ctx.lineTo(x(n.t + 1 / reference.fps), y(n.f0));
    }
    ctx.stroke();
    for (const f of frames.current.slice(-160)) {
      if (!f.f0 || f.t < position - 2.2) continue;
      const target = pitchAt(reference, f.t)?.f0;
      const diff = target ? cents(f.f0, target, octave) : 0;
      const freq = target ? target * 2 ** (diff / 1200) : f.f0;
      ctx.fillStyle = Math.abs(diff) < 50 ? '#6de6c2' : '#ffa580';
      ctx.beginPath();
      ctx.arc(x(f.t), y(freq), 3, 0, 2 * Math.PI);
      ctx.fill();
    }
    ctx.fillStyle = '#ffffffaa';
    ctx.fillRect(x(position), 0, 1.5, height);
  }, [position, reference, frames, octave]);
  return (
    <canvas
      ref={canvas}
      aria-label="Upcoming notes in purple and your sung pitch"
      className="lane"
    />
  );
}
