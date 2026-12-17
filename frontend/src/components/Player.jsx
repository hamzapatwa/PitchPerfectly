import React, { useRef, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Mic2,
  Play,
  Pause,
  Square,
  Repeat2,
  SlidersHorizontal,
  Volume2,
  RefreshCw,
} from 'lucide-react';
import { score, cents } from '../../../shared/music.mjs';
import { pitchAt, syncGuide } from '../timing';
import { listen } from './Microphone';
import PitchLane, { noteName } from './PitchLane';
import { api, Cover, percent, time, title } from '../ui';

export default function Player({
  song,
  phrase,
  prefs,
  results,
  back,
  setModal,
  active,
  setActive,
}) {
  const ref = song.reference_data;
  const [name, artist] = title(song.name);
  const [loop, setLoop] = useState(phrase === 'practice' ? ref.phrases_k[0] : phrase);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [guide, setGuide] = useState(false);
  const [volume, setVolume] = useState(0.65);
  const [position, setPosition] = useState(0);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState(null);
  const [busy, setBusy] = useState(false);
  const [latency, setLatency] = useState(null);
  const [diagnostics, setDiagnostics] = useState(null);
  const video = useRef(null),
    audio = useRef(null),
    frames = useRef([]),
    run = useRef(null),
    alive = useRef(true);
  const pending = useRef(null);
  const opening = useRef(null);
  const alert = useRef(null);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);
  useEffect(() => {
    if (active) video.current?.closest('.stage')?.scrollIntoView({ block: 'start' });
  }, [active]);
  const start = loop ? Math.max(0, loop.start - 1.5) : 0;
  const end = loop ? Math.min(ref.duration, loop.end + 0.35) : ref.duration;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      opening.current?.abort();
      run.current?.close();
      run.current = null;
    };
  }, []);
  useEffect(() => {
    video.current.volume = volume;
  }, [volume]);
  useEffect(() => {
    const v = video.current,
      a = audio.current;
    let callback,
      timer,
      disposed = false;
    let lastTime = v.currentTime,
      advanced = performance.now(),
      retried = false;
    function sync() {
      if (disposed) return;
      setPosition(v.currentTime);
      if (a)
        syncGuide(
          a,
          ref.warp_T,
          v.currentTime,
          guide && !v.paused && !v.seeking && v.readyState >= 2,
        )?.catch((err) => {
          if (!disposed && err.name !== 'AbortError') {
            setGuide(false);
            setError('Guide audio unavailable. Try Play guide again.');
          }
        });
      if (loop && !v.paused && !v.seeking && v.currentTime >= end) repeat();
    }
    function repeat() {
      if (run.current) {
        setFeedback(
          score(ref, frames.current, { ...prefs, start: loop.start, end: loop.end }).totals,
        );
        frames.current = [];
      }
      v.currentTime = start;
      if (v.paused) v.play().catch(fail);
    }
    function tick() {
      sync();
      if (!v.paused)
        callback =
          !song.audio_only && v.requestVideoFrameCallback
            ? v.requestVideoFrameCallback(tick)
            : requestAnimationFrame(tick);
    }
    function cancel() {
      if (callback != null) {
        if (!song.audio_only && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(callback);
        else cancelAnimationFrame(callback);
      }
    }
    function play() {
      cancel();
      setPlaying(true);
      tick();
    }
    function pause() {
      cancel();
      setPlaying(false);
      a?.pause();
    }
    function ended() {
      if (loop) repeat();
      else if (run.current) finish();
    }
    function sample() {
      // A decoder can report "playing" with a full buffer and a frozen
      // clock. Re-seek once, then release the microphone and explain.
      if (v.paused || v.currentTime !== lastTime) {
        lastTime = v.currentTime;
        advanced = performance.now();
        retried = false;
      } else if (performance.now() - advanced > 8000) {
        fail(
          new Error(
            'Playback stalled. Check your audio output or reopen this page in a desktop browser.',
          ),
        );
      } else if (
        !retried &&
        !v.seeking &&
        v.readyState >= 2 &&
        performance.now() - advanced > 2000
      ) {
        retried = true;
        v.currentTime = lastTime;
      }
      const last = v.buffered.length;
      setDiagnostics({
        buffer: last ? v.buffered.end(last) : 0,
        video: v.currentTime,
        guide: a?.currentTime,
        code: v.error?.code,
      });
      if (run.current && !v.paused && !loop) {
        setFeedback(
          score(ref, frames.current, { ...prefs, end: Math.max(0, v.currentTime - 0.15) }).totals,
        );
      }
    }
    const events = { playing: play, pause, waiting: pause, ended, timeupdate: sync, seeked: sync };
    for (const [key, fn] of Object.entries(events)) v.addEventListener(key, fn);
    timer = setInterval(sample, 400);
    if (!v.paused) play();
    else sync();
    return () => {
      disposed = true;
      cancel();
      clearInterval(timer);
      a?.pause();
      for (const [key, fn] of Object.entries(events)) v.removeEventListener(key, fn);
    };
  }, [loop, guide, prefs, ref, song.audio_only]);

  function fail(err) {
    if (!alive.current) return;
    opening.current?.abort();
    opening.current = null;
    run.current?.close();
    run.current = null;
    video.current.pause();
    audio.current?.pause();
    setActive(false);
    setBusy(false);
    setError(err.message || String(err));
  }
  async function sing() {
    const v = video.current;
    v.pause();
    v.currentTime = start;
    setBusy(true);
    setActive(true);
    setError('');
    setGuide(false);
    setFeedback(null);
    frames.current = [];
    pending.current = null;
    const controller = new AbortController();
    opening.current = controller;
    let close;
    try {
      close = await listen(
        (f) => {
          if (!run.current || v.paused || v.seeking || v.readyState < 2) return;
          const delay = prefs.latency ?? f.latency;
          const t = v.currentTime - f.age - delay / 1000;
          if (t < start || t > end || t <= (frames.current.at(-1)?.t ?? -1)) return;
          const f0 =
            f.confidence > 0.6 && f.rms > 0.003 && f.frequency >= 50 && f.frequency <= 1200
              ? f.frequency
              : 0;
          frames.current.push({ t, f0 });
          setLatency(delay);
        },
        fail,
        controller.signal,
      );
      if (controller.signal.aborted) return close();
      const session = loop
        ? null
        : await api('/sessions/start', { song_id: song.id, sync_id: song.sync_id });
      if (controller.signal.aborted) return close();
      run.current = { close, id: session?.session_id };
      await v.play();
      if (controller.signal.aborted) return;
      opening.current = null;
      setBusy(false);
    } catch (err) {
      close?.();
      if (!controller.signal.aborted) fail(err);
    }
  }
  async function save() {
    setBusy(true);
    try {
      const { id, frames: take, octave } = pending.current;
      const result = await api('/sessions/' + id + '/finish', { frames: take, octave });
      if (alive.current) results(id, song.name, { results: result, song_id: song.id });
    } catch (err) {
      fail(err);
    }
  }
  function finish() {
    const session = run.current;
    if (!session) return;
    run.current = null;
    session.close();
    video.current.pause();
    if (loop) {
      setActive(false);
      return;
    }
    if (!frames.current.length)
      return fail(new Error('No microphone frames received. Check the mic before trying again.'));
    pending.current = { id: session.id, frames: frames.current, octave: prefs.octave };
    save();
  }
  function choose(p) {
    video.current.pause();
    setLoop(p);
    video.current.currentTime = p ? Math.max(0, p.start - 1.5) : 0;
    setFeedback(null);
    frames.current = [];
    setError('');
  }
  const note = pitchAt(ref, position);
  const sample = frames.current.at(-1);
  const hz = sample?.f0 && Math.abs(sample.t - position) < 0.7 ? sample.f0 : 0;
  const diff = note && hz ? Math.round(cents(hz, note.f0, prefs.octave)) : null;
  return (
    <section className={active ? 'player live' : 'player'}>
      <button className="plain muted" disabled={active} onClick={back}>
        <ArrowLeft />
        Library
      </button>
      <div className="line section-head">
        <div>
          <h1>{name}</h1>
          <p>
            {artist} · {ref.key} · {Math.round(ref.tempo)} BPM
          </p>
        </div>
        <button
          disabled={active || busy}
          onClick={() => {
            video.current.pause();
            setModal({ name: 'sync', song });
          }}
        >
          <SlidersHorizontal />
          Edit sync
        </button>
      </div>
      {error && (
        <p ref={alert} tabIndex={-1} role="alert">
          {error} {pending.current && <button onClick={save}>Retry save</button>}
        </p>
      )}
      <div className="stage">
        <div className="panel transport">
          <div className="screen">
            {song.audio_only && (
              <div className="audio-art">
                <Cover name={song.name} />
                <small>Audio only</small>
              </div>
            )}
            <video
              ref={video}
              playsInline
              preload="auto"
              src={song.karaoke_video}
              onLoadedMetadata={(e) => {
                setReady(true);
                e.currentTarget.currentTime = start;
              }}
              onError={() =>
                fail(new Error('Video unavailable. Check the file and browser codec support.'))
              }
            />
          </div>
          {song.reference_vocals && (
            <audio ref={audio} preload="auto" src={song.reference_vocals} />
          )}
          <div className="line scrub">
            {time(position)}
            <input
              type="range"
              aria-label="Song position"
              disabled={active || !ready}
              min={start}
              max={end}
              step=".01"
              value={position}
              onChange={(e) => {
                video.current.currentTime = +e.target.value;
                setPosition(+e.target.value);
              }}
            />
            {time(end)}
          </div>
          <div className="line">
            <div className="actions">
              <button
                disabled={!ready || busy}
                aria-label={playing ? 'Pause' : 'Play'}
                onClick={() => (playing ? video.current.pause() : video.current.play().catch(fail))}
              >
                {playing ? <Pause /> : <Play />}
              </button>
              {song.reference_vocals && (
                <button
                  disabled={active && !loop}
                  aria-pressed={guide}
                  onClick={() => setGuide(!guide)}
                >
                  {guide ? 'Mute guide' : 'Play guide'}
                </button>
              )}
            </div>
            <label className="volume">
              <Volume2 />
              <input
                type="range"
                aria-label="Backing volume"
                min="0"
                max="1"
                step=".01"
                value={volume}
                onChange={(e) => setVolume(+e.target.value)}
              />
            </label>
          </div>
          <details>
            <summary>Playback details</summary>
            <p>
              {ref.warp_T?.method || 'Legacy sync'} · Mic {latency ?? prefs.latency ?? 'auto'}{' '}
              {latency != null ? 'ms' : ''}
            </p>
            {diagnostics && (
              <small>
                Video {diagnostics.video.toFixed(2)}s · Guide {diagnostics.guide?.toFixed(2) ?? '—'}
                s · Buffered {diagnostics.buffer.toFixed(1)}s · Media error{' '}
                {diagnostics.code ?? 'none'}
              </small>
            )}
          </details>
        </div>
        <aside className="panel stack">
          <div className="switch">
            <button disabled={active} aria-pressed={!loop} onClick={() => choose(null)}>
              Performance
            </button>
            <button
              disabled={active || !ref.phrases_k.length}
              aria-pressed={!!loop}
              onClick={() => choose(ref.phrases_k[0])}
            >
              <Repeat2 />
              Practice
            </button>
          </div>
          {loop && (
            <label>
              Loop phrase
              <select
                value={loop.id}
                disabled={active}
                onChange={(e) => choose(ref.phrases_k.find((p) => p.id === +e.target.value))}
              >
                {ref.phrases_k.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id} · {time(p.start)} – {time(p.end)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div>
            <div className="eyebrow">{loop ? 'Last loop' : 'Live score'}</div>
            <div className="big-score">{feedback?.seconds ? percent(feedback.total) : '—'}</div>
            <small>
              {loop
                ? 'Repeats with a short lead-in. Practice stays off the leaderboard.'
                : 'Sing from the start. Only full takes qualify for ranking.'}
            </small>
          </div>
          <div className="pitch">
            <div className="line">
              <strong>Pitch guide</strong>
              <span>
                Target <b>{noteName(note?.f0)}</b> · You <b>{noteName(hz)}</b>{' '}
                {diff != null && '· ' + (diff > 0 ? '+' : '') + diff + ' cents'}
              </span>
            </div>
            <PitchLane reference={ref} position={position} frames={frames} octave={prefs.octave} />
            <small>Purple target · Green in tune · Peach off pitch</small>
          </div>
          {busy && opening.current ? (
            <button onClick={() => fail(new Error('Microphone setup canceled.'))}>
              Cancel mic setup
            </button>
          ) : (
            <button
              className="primary big"
              disabled={busy || !ready}
              onClick={active ? finish : sing}
            >
              {busy ? (
                'Working…'
              ) : active ? (
                <>
                  <Square />
                  {loop ? 'Stop practice' : 'Finish take'}
                </>
              ) : (
                <>
                  <Mic2 />
                  {loop ? 'Practice with mic' : 'Start performance'}
                </>
              )}
            </button>
          )}
          <button
            className="plain muted"
            disabled={active}
            onClick={() => {
              video.current.pause();
              setModal({ name: 'settings' });
            }}
          >
            <RefreshCw size={15} />
            Test mic and adjust delay
          </button>
        </aside>
      </div>
    </section>
  );
}
