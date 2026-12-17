import React, { useEffect, useState, useRef } from 'react';
import { Play, Undo2 } from 'lucide-react';
import { api, Dialog, date } from '../ui';
import { manualMap } from '../../../shared/music.mjs';

export default function SyncEditor({ song, job, close, saved }) {
  const id = encodeURIComponent((song || job).id);
  const [sources, setSources] = useState(null);
  const [points, setPoints] = useState(
    song?.reference_data.warp_T?.points || [
      { video: '', studio: '' },
      { video: '', studio: '' },
    ],
  );
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const video = useRef(null),
    studio = useRef(null),
    stop = useRef(null);
  useEffect(() => {
    api('/sources/' + id)
      .then(setSources)
      .catch((e) => setError(e.message));
    return () => clearTimeout(stop.current);
  }, [id]);
  function update(index, key, value) {
    setPoints(
      points.map((p, i) => (i === index ? { ...p, [key]: value === '' ? '' : +value } : p)),
    );
  }
  function pause() {
    clearTimeout(stop.current);
    video.current?.pause();
    studio.current?.pause();
  }
  function validate() {
    const map = manualMap(points, duration);
    if (points[1].studio > studio.current.duration + 0.1)
      throw new Error('The second beat is beyond the recording.');
    return map.segments[0];
  }
  async function preview(point) {
    pause();
    try {
      const { a, b } = validate();
      const t = Math.max(0, point.video - 1, -b / a);
      video.current.currentTime = t;
      studio.current.currentTime = a * t + b;
      studio.current.playbackRate = a;
      studio.current.volume = 0.55;
      await Promise.all([video.current.play(), studio.current.play()]);
      stop.current = setTimeout(pause, 4000);
    } catch (err) {
      pause();
      setError(err.message);
    }
  }
  async function save(version) {
    pause();
    setBusy(true);
    setError('');
    try {
      if (version === undefined) validate();
      if (job) {
        await api('/imports/' + id + '/retry', { points });
        saved();
      } else {
        saved(await api('/library/' + id + '/sync', { points, version, sync_id: song.sync_id }));
      }
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  async function reanalyze() {
    if (
      !window.confirm(
        'Create a new copy with automatic timing and pitch analysis? This uses additional disk space. Your current song and scores will stay available.',
      )
    )
      return;
    pause();
    setBusy(true);
    setError('');
    try {
      await api('/library/' + id + '/reanalyze', {});
      saved();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  return (
    <Dialog wide heading="Match two beats" close={close}>
      {song && (
        <button disabled={busy} onClick={reanalyze}>
          Auto-sync a new copy
        </button>
      )}
      <p>
        Pause on the same distinct beat in each recording and mark it below. Repeat near the end.
        Preview both matches before saving.
      </p>
      {error && <p role="alert">{error}</p>}
      {sources && (
        <>
          <div className="pair">
            <label>
              Karaoke video
              <video
                controls
                playsInline
                ref={video}
                src={sources.video}
                onLoadedMetadata={(e) => setDuration(e.target.duration)}
              />
            </label>
            <label>
              Studio recording
              <audio controls ref={studio} src={sources.studio} />
            </label>
          </div>
          {points.map((p, i) => (
            <div key={i} className="anchors">
              <strong>{i ? 'Late beat' : 'Early beat'}</strong>
              {['video', 'studio'].map((key) => (
                <label key={key}>
                  {key} · seconds
                  <input
                    value={p[key]}
                    type="number"
                    step=".01"
                    min="0"
                    onChange={(e) => update(i, key, e.target.value)}
                  />
                  <button
                    onClick={() =>
                      update(
                        i,
                        key,
                        (key === 'video' ? video : studio).current.currentTime.toFixed(3),
                      )
                    }
                  >
                    Mark {key}
                  </button>
                </label>
              ))}
              <button
                aria-label={'Preview ' + (i ? 'late' : 'early') + ' beat'}
                onClick={() => preview(p)}
              >
                <Play />
                Preview
              </button>
            </div>
          ))}
          <div className="line">
            <button onClick={pause}>Pause both</button>
            <button className="primary" disabled={busy} onClick={() => save()}>
              {job ? 'Retry with these beats' : 'Save timing'}
            </button>
          </div>
        </>
      )}
      {!!song?.versions.length && (
        <details>
          <summary>Timing history</summary>
          <button disabled={busy} onClick={() => save(0)}>
            <Undo2 />
            Restore original
          </button>
          {song.versions.slice(1).map((v) => (
            <button disabled={busy} key={v.id} onClick={() => save(v.id)}>
              Restore #{v.id} · {date(v.created_at)}
            </button>
          ))}
        </details>
      )}
    </Dialog>
  );
}
