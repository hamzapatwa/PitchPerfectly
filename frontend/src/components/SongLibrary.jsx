import React, { useEffect, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Heart,
  Mic2,
  Play,
  Search,
  Shuffle,
  UploadCloud,
  Music2,
  AudioLines,
} from 'lucide-react';
import { api, Cover, Dialog, time, title } from '../ui';

export function Upload({ close, added }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/songs/upload', new FormData(e.currentTarget));
      added();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  return (
    <Dialog heading="Add a song" close={() => !busy && close()}>
      <p>Pick two versions with the same arrangement. Leave the count-in and intros intact.</p>
      <form onSubmit={submit} className="stack">
        <label>
          Artist and title
          <input name="song_name" placeholder="Artist – Song title" maxLength={160} required />
        </label>
        <label className="drop">
          <UploadCloud /> Karaoke video · MP4 or WebM
          <input type="file" name="karaoke_video" accept=".mp4,.webm" required />
        </label>
        <label className="drop">
          <AudioLines /> Studio recording · MP3 or WAV
          <input type="file" name="original_audio" accept=".mp3,.wav" required />
        </label>
        <small>500 MB per file. Audio processing runs on your local server.</small>
        {error && <p role="alert">{error}</p>}
        <button disabled={busy} className="primary">
          {busy ? 'Uploading…' : 'Add and sync'}
        </button>
      </form>
    </Dialog>
  );
}

function Spotlight({ song, openSong, step, pending }) {
  const [track, artist] = title(song.name);
  return (
    <section className="spotlight">
      <div className="art" aria-hidden="true">
        <div className="record">
          <i />
        </div>
        <div className="sleeve">
          <Cover name={song.name} />
          <div className="imprint">
            <AudioLines /> PITCH PERFECTLY
          </div>
        </div>
      </div>
      <div className="spot-copy">
        <div className="eyebrow">
          <AudioLines size={17} />
          In rotation
        </div>
        <h1>{track}</h1>
        <div className="artist">{artist}</div>
        <div className="meta">
          <span>{time(song.duration)}</span>
          {song.tempo > 0 && <span>{Math.round(song.tempo)} BPM</span>}
          <span>{song.key}</span>
        </div>
        <div className="actions">
          <button className="paper" disabled={pending} onClick={() => openSong(song.id)}>
            <Mic2 />
            Sing now
          </button>
          <button
            className="glass"
            disabled={pending}
            onClick={() => openSong(song.id, 'practice')}
          >
            <Play size={16} />
            Practice
          </button>
        </div>
      </div>
      <div className="pager">
        <button aria-label="Previous song" onClick={() => step(-1)}>
          <ChevronLeft />
        </button>
        <button aria-label="Next song" onClick={() => step(1)}>
          <ChevronRight />
        </button>
      </div>
    </section>
  );
}

export default function SongLibrary({ revision, openSong, setModal, pending }) {
  const [songs, setSongs] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('Recent');
  const [liked, setLiked] = useState(() => JSON.parse(localStorage.getItem('pitch-likes') || '[]'));
  const [favorites, setFavorites] = useState(false);
  const [current, setCurrent] = useState(0);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let done = false,
      timer;
    async function load() {
      try {
        const [tasks, library] = await Promise.all([api('/imports'), api('/library')]);
        if (done) return;
        setSongs(library);
        setJobs(tasks);
        setError('');
        if (tasks.some((j) => ['uploading', 'processing', 'pending'].includes(j.status)))
          timer = setTimeout(load, 1800);
      } catch (err) {
        if (!done) setError(err.message);
      }
    }
    load();
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [revision, refresh]);
  function favorite(id) {
    const list = liked.includes(id) ? liked.filter((x) => x !== id) : [...liked, id];
    setLiked(list);
    localStorage.setItem('pitch-likes', JSON.stringify(list));
  }
  async function jobAction(id, remove) {
    if (remove && !window.confirm('Remove this unfinished import and its uploaded files?')) return;
    try {
      await api('/imports/' + id + (remove ? '' : '/retry'), {}, remove ? 'DELETE' : 'POST');
      setRefresh((n) => n + 1);
    } catch (err) {
      setError(err.message);
    }
  }
  const filtered = (songs || []).filter(
    (s) =>
      (!favorites || liked.includes(s.id)) &&
      s.name.toLowerCase().includes(search.toLowerCase().trim()),
  );
  if (sort === 'Title') filtered.sort((a, b) => title(a.name)[0].localeCompare(title(b.name)[0]));
  if (sort === 'Tempo') filtered.sort((a, b) => a.tempo - b.tempo);
  if (sort === 'Best score') filtered.sort((a, b) => (b.best || 0) - (a.best || 0));
  return (
    <>
      {error && (
        <p role="alert">
          {error} <button onClick={() => setRefresh((n) => n + 1)}>Retry</button>
        </p>
      )}
      {jobs.map((job) => (
        <section key={job.id} className="panel job line">
          <div>
            <strong>{job.name}</strong>
            <p role="status">
              {job.error || job.status + ' · ' + Math.round(job.progress * 100) + '%'}
            </p>
            {!job.error && <progress value={job.progress} max={1} />}
          </div>
          <div className="actions">
            {job.status === 'error' && (
              <>
                <button onClick={() => setModal({ name: 'sync', job })}>Match beats</button>
                <button onClick={() => jobAction(job.id, false)}>Retry</button>
              </>
            )}
            {['pending', 'error', 'discarding'].includes(job.status) && (
              <button onClick={() => jobAction(job.id, true)}>Remove</button>
            )}
          </div>
        </section>
      ))}
      {!!songs?.length && (
        <Spotlight
          song={songs[current % songs.length]}
          step={(dir) => setCurrent((current + dir + songs.length) % songs.length)}
          {...{ openSong, pending }}
        />
      )}
      <div className="line toolbar">
        <h2>
          Your library <span className="count">{filtered.length}</span>
        </h2>
        <div className="actions">
          <label className="search">
            <Search size={17} />
            <input
              type="search"
              placeholder="Search songs or artists"
              aria-label="Search songs or artists"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <button
            title="Favorites"
            aria-label="Favorites"
            aria-pressed={favorites}
            className="square"
            onClick={() => setFavorites(!favorites)}
          >
            <Heart size={18} fill={favorites ? 'currentColor' : 'none'} />
          </button>
          <label className="sort">
            <ArrowDownWideNarrow size={17} />
            <select aria-label="Sort songs" value={sort} onChange={(e) => setSort(e.target.value)}>
              {['Recent', 'Title', 'Tempo', 'Best score'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <button
            className="square"
            disabled={!filtered.length || pending}
            title="Random song"
            aria-label="Random song"
            onClick={() => openSong(filtered[Math.floor(Math.random() * filtered.length)].id)}
          >
            <Shuffle size={17} />
          </button>
        </div>
      </div>
      {!songs && !error && <p>Opening your library…</p>}
      {songs && !filtered.length && (
        <section className="panel empty">
          <Music2 />
          <h2>{songs.length ? 'No matching songs' : 'Your first song awaits'}</h2>
          {songs.length ? (
            <button
              onClick={() => {
                setFavorites(false);
                setSearch('');
              }}
            >
              Clear filters
            </button>
          ) : (
            <button className="primary" onClick={() => setModal({ name: 'upload' })}>
              Add a song
            </button>
          )}
        </section>
      )}
      {!!filtered.length && (
        <div className="songs">
          <div className="track labels">
            <span>#</span>
            <span>Song</span>
            <span>Key</span>
            <span>Tempo</span>
            <span>Best</span>
            <Clock3 size={15} />
          </div>
          {filtered.map((s, i) => {
            const [song, artist] = title(s.name),
              like = liked.includes(s.id);
            return (
              <div className="track" key={s.id}>
                <span className="idx">{String(i + 1).padStart(2, '0')}</span>
                <button
                  className="track-name plain"
                  disabled={pending}
                  onClick={() => openSong(s.id)}
                >
                  <Cover name={s.name} />
                  <div>
                    <strong>{song}</strong>
                    <small>
                      {artist}
                      {s.audio_only ? ' · Audio only' : ''}
                    </small>
                  </div>
                </button>
                <span className="key">{s.key || '—'}</span>
                <span className="tempo">{s.tempo ? Math.round(s.tempo) + ' BPM' : '—'}</span>
                <span className="best">{s.best == null ? '—' : Math.round(s.best) + '%'}</span>
                <span className="length">{time(s.duration)}</span>
                <button
                  className="icon"
                  aria-label={'Favorite ' + song}
                  aria-pressed={like}
                  onClick={() => favorite(s.id)}
                >
                  <Heart fill={like ? 'currentColor' : 'none'} />
                </button>
                <button
                  className="go"
                  disabled={pending}
                  aria-label={'Open ' + song}
                  onClick={() => openSong(s.id)}
                >
                  <ArrowUpRight size={18} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
