import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

export const time = (t) =>
  Math.floor((t || 0) / 60) + ':' + String(Math.floor((t || 0) % 60)).padStart(2, '0');
export const date = (value) =>
  new Date(value.replace(' ', 'T') + 'Z').toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
export const percent = (n) => Math.round(n || 0) + '%';
export function title(name = '') {
  const [artist, ...song] = name.split(/\s+[–—-]\s+/);
  return song.length ? [song.join(' – '), artist] : [artist, 'Local recording'];
}

export async function api(path, body, method) {
  const form = body instanceof FormData;
  const res = await fetch(path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: form ? {} : { 'Content-Type': 'application/json' },
    body: form ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data)
    throw new Error(data?.error || 'Cannot connect to PitchPerfectly. Please try again.');
  return data;
}
export function Dialog({ heading, close, children, wide = false }) {
  const dialog = useRef(null);
  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className={wide ? 'wide' : ''}
      aria-label={heading}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="line">
        <h2>{heading}</h2>
        <button className="icon" aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}

const palettes = [
  ['#fdd29d', '#ff776c', '#932f69', '#281634'],
  ['#abfaf0', '#3caeb5', '#34619c', '#17243e'],
  ['#ffe997', '#f29e46', '#b83e3a', '#3f1e38'],
  ['#f3d8ff', '#a789fd', '#7045b7', '#2a1750'],
  ['#ffe6e6', '#ed82bc', '#933cb0', '#291554'],
  ['#cef0b6', '#8ac597', '#247974', '#152643'],
];
// Original miniature print covers, keyed to the song so sorting keeps its artwork.
export function Cover({ name }) {
  const hash = [...name].reduce((s, c) => (s * 31 + c.charCodeAt(0)) >>> 0, 0);
  const [light, mid, deep, dark] = palettes[hash % palettes.length];
  const variant = Math.floor(hash / 9) % 4;
  const id = React.useId().replace(/:/g, '');
  return (
    <svg className="cover" viewBox="0 0 200 200" aria-hidden="true">
      <defs>
        <linearGradient id={id} x2=".25" y2="1">
          <stop stopColor={deep} />
          <stop offset=".62" stopColor={mid} />
          <stop offset="1" stopColor={light} />
        </linearGradient>
      </defs>
      <path fill={'url(#' + id + ')'} d="M0 0H200V200H0Z" />
      {variant === 0 && (
        <>
          <circle fill={light} cx="120" cy="78" r="52" />
          {[deep, dark].map((color, j) => (
            <path
              key={j}
              transform={'translate(' + -j * 35 + ' ' + j * 35 + ')'}
              fill={color}
              d="M0 100L36 69 78 109 106 94 159 127 203 86 260 135V210H0Z"
            />
          ))}
        </>
      )}
      {variant === 1 && (
        <g transform="rotate(-30 100 100)">
          {Array.from({ length: 14 }, (_, i) => (
            <ellipse
              key={i}
              cx={34 + i * 10}
              cy="100"
              rx="39"
              ry="83"
              fill="none"
              stroke={i < 7 ? light : dark}
              strokeWidth="4"
            />
          ))}
        </g>
      )}
      {variant === 2 && (
        <>
          <circle fill={light} cx="86" cy="72" r="54" />
          {Array.from({ length: 13 }, (_, i) => (
            <path
              key={i}
              transform={'translate(0 ' + i * 10 + ')'}
              fill="none"
              stroke={dark}
              strokeWidth="7"
              d="M-10 104Q39 70 91 100T210 95"
            />
          ))}
        </>
      )}
      {variant === 3 && (
        <g transform="rotate(20 100 100)">
          {Array.from({ length: 9 }, (_, i) => (
            <rect
              key={i}
              x={20 + i * 9}
              y={20 + i * 9}
              width={160 - i * 18}
              height={160 - i * 18}
              rx={i * 6}
              fill={i % 2 ? dark : light}
            />
          ))}
        </g>
      )}
    </svg>
  );
}
