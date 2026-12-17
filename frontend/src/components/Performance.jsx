import React, { useEffect, useState } from 'react';
import { ArrowRight, Repeat2, Trophy, History, Mic2 } from 'lucide-react';
import { api, percent, date, time, title, Cover } from '../ui';

function useLoad(path) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!path) return;
    let done = false;
    setData(null);
    setError('');
    api(path)
      .then((value) => {
        if (!done) setData(value);
      })
      .catch((err) => {
        if (!done) setError(err.message);
      });
    return () => {
      done = true;
    };
  }, [path]);
  return [data, error];
}
function Empty({ loading, error, children }) {
  return (
    <div className="panel empty">
      {error ? <p role="alert">{error}</p> : loading ? 'Loading…' : children}
    </div>
  );
}

export function HistoryScreen({ results }) {
  const [rows, error] = useLoad('/history');
  return (
    <>
      <div className="section-head">
        <div className="eyebrow">
          <History />
          Saved locally
        </div>
        <h1>Performance history</h1>
      </div>
      {!rows?.length ? (
        <Empty loading={!rows} error={error}>
          Finish a performance to see your results here.
        </Empty>
      ) : (
        rows.map((s) => (
          <button className="take" key={s.id} onClick={() => results(s.id, s.name)}>
            <Cover name={s.name} />
            <div>
              <strong>{s.name}</strong>
              <small>
                {date(s.finished_at)} · {s.score_version === 'classic' ? 'Classic' : 'Pitch v3'}
              </small>
            </div>
            <b>{percent(s.total)}</b>
            <ArrowRight />
          </button>
        ))
      )}
    </>
  );
}
export function Leaderboard({ openSong }) {
  const [classic, setClassic] = useState(false);
  const [rows, error] = useLoad('/leaderboard?version=' + (classic ? 'classic' : 'pitch-v3'));
  return (
    <>
      <div className="section-head line">
        <div>
          <div className="eyebrow">
            <Trophy />
            Local rankings
          </div>
          <h1>Leaderboard</h1>
        </div>
        <div className="switch">
          <button aria-pressed={!classic} onClick={() => setClassic(false)}>
            Pitch v3
          </button>
          <button aria-pressed={classic} onClick={() => setClassic(true)}>
            Classic
          </button>
        </div>
      </div>
      {!rows?.length ? (
        <Empty loading={!rows} error={error}>
          No ranked performances yet. Save a name after a full take to enter.
        </Empty>
      ) : (
        rows.map((r, i) => (
          <button className="take" key={r.id} onClick={() => openSong(r.song_id)}>
            <b>{i === 0 ? <Trophy /> : '#' + (i + 1)}</b>
            <div>
              <strong>{r.player_name}</strong>
              <small>
                {r.song_name} · {date(r.played_at)}
              </small>
            </div>
            <b>{percent(r.total_score)}</b>
            <Mic2 />
          </button>
        ))
      )}
    </>
  );
}

function advice(p) {
  if (p.coverage < 65) return 'Try sustaining the whole line.';
  if (Math.abs(p.delayMs) > 90)
    return 'Come in ' + Math.abs(p.delayMs) + ' ms ' + (p.delayMs > 0 ? 'earlier.' : 'later.');
  if (Math.abs(p.meanCents) > 25)
    return (
      'You were ' +
      Math.abs(Math.round(p.meanCents)) +
      ' cents ' +
      (p.meanCents > 0 ? 'sharp.' : 'flat.')
    );
  return p.total >= 90 ? 'Strong phrase.' : 'Follow the pitch changes.';
}

export function Results({ id, title: name, result, openSong, board, history }) {
  const [data, error] = useLoad(result ? null : '/sessions/' + id + '/results');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [refined, setRefined] = useState(null);
  const [submitted, setSubmitted] = useState(false);
  const info = result || data;
  if (!info?.results) return <Empty loading error={error} />;
  const { totals, perPhrase = [], badges = [], complete, version } = info.results;
  const classic = !version || version === 'classic';
  const highlights = classic
    ? []
    : [...perPhrase]
        .sort((a, b) => (100 - b.total) * b.seconds - (100 - a.total) * a.seconds)
        .slice(0, 3);
  const analysis = refined || info.refined;
  async function perform(path, body, done) {
    setBusy(true);
    setMessage('');
    try {
      done(await api(path, body));
    } catch (err) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (
      !window.confirm(
        'Permanently delete this take, its pitch measurements and its leaderboard entry?',
      )
    )
      return;
    setBusy(true);
    try {
      await api('/sessions/' + id, {}, 'DELETE');
      history();
    } catch (err) {
      setMessage(err.message);
      setBusy(false);
    }
  }
  return (
    <>
      <div className="section-head line">
        <div>
          <div className="eyebrow">
            {classic ? 'Classic' : complete ? 'Full performance' : 'Partial take'} · Results
          </div>
          <h1>{title(name)[0]}</h1>
          <p>{title(name)[1]}</p>
        </div>
        <button onClick={() => openSong(info.song_id)}>
          <Mic2 />
          Sing again
        </button>
      </div>
      <div className="panel scorecard">
        <div className="ring" style={{ '--score': percent(totals.total) }}>
          <strong>{percent(totals.total)}</strong>
        </div>
        <div className="breakdown">
          {Object.entries(
            classic
              ? { Pitch: totals.pitch, Energy: totals.energy }
              : { Pitch: totals.pitch, Timing: totals.rhythm, Coverage: totals.coverage },
          ).map(([key, value]) => (
            <div key={key}>
              <span>{key}</span>
              <progress value={value || 0} max="100" />
              <b>{percent(value)}</b>
            </div>
          ))}
          <small>{badges.map((b) => b.name || b).join(' · ')}</small>
        </div>
      </div>
      {message && <p role="alert">{message}</p>}
      {complete &&
        (submitted || info.submitted ? (
          <button className="primary" onClick={board}>
            View leaderboard
          </button>
        ) : (
          <form
            className="actions rank"
            onSubmit={(e) => {
              e.preventDefault();
              perform(
                '/leaderboard/submit',
                { session_id: id, player_name: e.target.player.value },
                () => setSubmitted(true),
              );
            }}
          >
            <input
              name="player"
              aria-label="Player name"
              placeholder="Your name"
              required
              maxLength={40}
            />
            <button className="primary" disabled={busy}>
              <Trophy />
              Add to leaderboard
            </button>
          </form>
        ))}
      {!!highlights.length && (
        <>
          <h2>Focus phrases</h2>
          <p>Practice where you can recover the most points.</p>
          <div className="focus-grid">
            {highlights.map((p) => (
              <button key={p.id} className="panel focus" onClick={() => openSong(info.song_id, p)}>
                <small>
                  Phrase {p.id} · {time(p.start)} – {time(p.end)}
                </small>
                <strong>{percent(p.total)}</strong>
                <p>{advice(p)}</p>
                <span className="actions">
                  <Repeat2 />
                  Practice loop
                </span>
              </button>
            ))}
          </div>
          <details className="panel">
            <summary>All phrases and timing</summary>
            {!analysis && (
              <button
                disabled={busy}
                onClick={() => perform('/sessions/' + id + '/refine', {}, setRefined)}
              >
                {busy ? 'Analyzing…' : 'Analyze timing in detail'}
              </button>
            )}
            {perPhrase.map((p, i) => (
              <button className="take" key={p.id} onClick={() => openSong(info.song_id, p)}>
                <span>{time(p.start)}</span>
                <div>
                  Phrase {p.id}
                  <small>
                    {p.delayMs == null ? 'No entrance matched' : p.delayMs + ' ms entrance offset'}
                    {analysis?.phrases?.[i] &&
                      ' · ' +
                        percent(100 * analysis.phrases[i].on_beat_pct) +
                        ' of aligned frames within 100 ms'}
                  </small>
                </div>
                <b>{percent(p.total)}</b>
                <Repeat2 />
              </button>
            ))}
          </details>
        </>
      )}
      {!classic && (
        <button className="muted plain" disabled={busy} onClick={remove}>
          Delete this take
        </button>
      )}
    </>
  );
}
