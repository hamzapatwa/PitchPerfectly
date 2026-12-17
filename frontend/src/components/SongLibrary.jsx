import React, { useCallback, useEffect, useState } from 'react';
import '../styles/library.css';

async function request(url, options) {
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Could not reach the library.');
  return result;
}

function durationLabel(duration) {
  if (!duration) return '—';
  return Math.floor(duration / 60) + ':' + String(Math.floor(duration % 60)).padStart(2, '0');
}

export default function SongLibrary({ onSongSelect, apiBase }) {
  const [songs, setSongs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [opening, setOpening] = useState(null);
  const [adding, setAdding] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [job, setJob] = useState(() => sessionStorage.getItem('processingSong'));
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const loadLibrary = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setSongs(await request(apiBase + '/library'));
    } catch (err) {
      setError('Could not load songs. Check the server and refresh.');
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  useEffect(() => { loadLibrary(); }, [loadLibrary]);

  useEffect(() => {
    if (!job) return;
    let disposed = false;
    let timer;
    const poll = async () => {
      try {
        const data = await request(apiBase + '/songs/' + job + '/status');
        if (disposed) return;
        if (data.status === 'complete' || data.status === 'error') {
          sessionStorage.removeItem('processingSong');
          setJob(null);
          if (data.status === 'error') {
            setError(data.error || 'Could not process this pair.');
            return;
          }
          setMessage('Song added. Select it to check the sync or start singing.');
          setQuery('');
          loadLibrary();
          return;
        }
        setProgress(Math.round(data.progress * 100));
        timer = setTimeout(poll, 2000);
      } catch (err) {
        if (disposed) return;
        setError('Lost contact with the processing job. Refresh to check the library.');
        sessionStorage.removeItem('processingSong');
        setJob(null);
      }
    };
    poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [job, apiBase, loadLibrary]);

  async function upload(event) {
    event.preventDefault();
    setUploading(true);
    setError('');
    setMessage('');
    try {
      const body = new FormData(event.currentTarget);
      const data = await request(apiBase + '/songs/upload', { method: 'POST', body });
      sessionStorage.setItem('processingSong', data.song_id);
      setProgress(0);
      setJob(data.song_id);
      setAdding(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setUploading(false);
    }
  }

  async function openSong(id) {
    setOpening(id);
    try {
      onSongSelect(await request(apiBase + '/library/' + id));
    } catch (err) {
      setError(err.message);
      setOpening(null);
    }
  }

  const filtered = songs.filter(song => song.name.toLowerCase().includes(query.trim().toLowerCase()));
  const stage = progress >= 95 ? 'Saving' : progress >= 70 ? 'Mapping vocals' :
    progress >= 60 ? 'Matching tracks' : progress >= 10 ? 'Separating vocals' : 'Reading video';

  return (
    <section className="collection" aria-label="Song library">
      <div className="collection-tools">
        <h2>Song library <small>{songs.length}</small></h2>
        <button onClick={loadLibrary} disabled={loading}>Refresh</button>
        <button className="primary" disabled={!!job || uploading} aria-expanded={adding}
          onClick={() => setAdding(!adding)}>{adding ? 'Cancel' : '+ Add song'}</button>
      </div>

      {adding && <form onSubmit={upload}>
        <p>Choose the same arrangement for both files. Leave the intros and count-ins intact.</p>
        <label>Song title<input name="song_name" required maxLength={150} placeholder="Artist – Title" /></label>
        <label>Karaoke video · MP4 or WebM<input name="karaoke_video" type="file" accept=".mp4,.webm" required /></label>
        <label>Original with vocals · MP3 or WAV<input name="original_audio" type="file" accept=".mp3,.wav" required /></label>
        <button className="primary" disabled={uploading}>{uploading ? 'Uploading…' : 'Upload and sync'}</button>
      </form>}

      {job && <div className="job" role="status">{stage} · {progress}%
        <progress aria-label="Song processing" max="100" value={progress} />
        You can sing another song while this runs.
      </div>}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      <input type="search" value={query} onChange={e => setQuery(e.target.value)}
        placeholder="Search by artist or title" aria-label="Search songs" />
      {loading ? <p role="status">Loading songs…</p> :
        !filtered.length ? <p>{songs.length ? 'No songs match your search.' : 'Add your first song to get started.'}</p> :
        <div className="track-list">
          {filtered.map((song, index) => (
            <button className="track" key={song.id} disabled={!!opening} onClick={() => openSong(song.id)}>
              <span className="number">{String(index + 1).padStart(2, '0')}</span>
              <span className="name">{song.name}
                <small>{[song.key, song.tempo && Math.round(song.tempo) + ' BPM',
                  song.auto_sync ? 'Auto sync' : 'Legacy sync'].filter(Boolean).join('  ·  ')}</small>
              </span>
              <span className="length">{durationLabel(song.duration)}</span>
              <span className="sing">{opening === song.id ? 'Loading…' : 'Sing →'}</span>
            </button>
          ))}
        </div>}
    </section>
  );
}
