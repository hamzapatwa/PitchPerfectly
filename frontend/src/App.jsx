import React, { useEffect, useState } from 'react';
import { Library, History, Trophy, Plus, AudioLines, SlidersHorizontal } from 'lucide-react';
import SongLibrary, { Upload } from './components/SongLibrary';
import Player from './components/Player';
import { HistoryScreen, Leaderboard, Results } from './components/Performance';
import { Settings } from './components/Microphone';
import SyncEditor from './components/SyncEditor';
import { api } from './ui';

const nav = [
  ['Library', Library],
  ['History', History],
  ['Leaderboard', Trophy],
];
export default function App() {
  const [page, setPage] = useState({ name: 'Library' });
  const [modal, setModal] = useState(null);
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [prefs, setPrefs] = useState(() =>
    JSON.parse(localStorage.getItem('pitch-prefs') || '{"octave":true,"latency":null}'),
  );
  const [active, setActive] = useState(false);
  const refresh = () => setRevision((n) => n + 1);
  const close = () => setModal(null);
  const navigate = (dest) => {
    setError('');
    setPage(dest);
    setActive(false);
    window.scrollTo(0, 0);
  };
  async function openSong(id, phrase = null) {
    setPending(true);
    try {
      const song = await api('/library/' + encodeURIComponent(id));
      navigate({ name: 'Player', song, phrase });
    } catch (err) {
      setError(err.message);
    } finally {
      setPending(false);
    }
  }
  function results(id, name, result) {
    navigate({ name: 'Results', id, title: name, result });
  }
  useEffect(() => {
    document.title = page.name + ' · PitchPerfectly';
  }, [page.name]);
  return (
    <>
      <header>
        <div className="shell top">
          <button
            className="logo plain"
            disabled={active || pending}
            onClick={() => navigate({ name: 'Library' })}
          >
            <span>
              <AudioLines size={25} strokeWidth={2.6} />
            </span>
            PitchPerfectly
          </button>
          <nav aria-label="Main">
            {nav.map(([label, Icon]) => (
              <button
                key={label}
                disabled={active || pending}
                aria-current={label === page.name ? 'page' : undefined}
                onClick={() => navigate({ name: label })}
              >
                <Icon size={17} />
                {label}
              </button>
            ))}
          </nav>
          <div className="actions">
            <button
              className="icon"
              title="Mic and scoring"
              aria-label="Mic and scoring"
              disabled={active}
              onClick={() => setModal({ name: 'settings' })}
            >
              <SlidersHorizontal size={19} />
            </button>
            <button
              className="primary"
              disabled={active}
              onClick={() => setModal({ name: 'upload' })}
            >
              <Plus size={18} />
              Add song
            </button>
          </div>
        </div>
      </header>
      <main className="shell" aria-busy={pending}>
        {error && <p role="alert">{error}</p>}
        {pending && (
          <div className="toast" role="status">
            Loading track…
          </div>
        )}
        {page.name === 'Library' && <SongLibrary {...{ revision, openSong, setModal, pending }} />}
        {page.name === 'Player' && (
          <Player
            key={page.song.id + '-' + page.song.sync_id}
            {...page}
            {...{ prefs, results, setModal, active, setActive }}
            back={() => navigate({ name: 'Library' })}
          />
        )}
        {page.name === 'History' && <HistoryScreen results={results} />}
        {page.name === 'Leaderboard' && (
          <>
            {page.take && <button onClick={() => navigate(page.take)}>Back to results</button>}
            <Leaderboard openSong={openSong} />
          </>
        )}
        {page.name === 'Results' && (
          <Results
            {...page}
            openSong={openSong}
            history={() => navigate({ name: 'History' })}
            board={() =>
              navigate({
                name: 'Leaderboard',
                take: { name: 'Results', title: page.title, id: page.id },
              })
            }
          />
        )}
      </main>
      {modal?.name === 'settings' && (
        <Settings
          {...{ prefs, close }}
          save={(value) => {
            localStorage.setItem('pitch-prefs', JSON.stringify(value));
            setPrefs(value);
            close();
          }}
        />
      )}
      {modal?.name === 'upload' && (
        <Upload
          close={close}
          added={() => {
            close();
            refresh();
            navigate({ name: 'Library' });
          }}
        />
      )}
      {modal?.name === 'sync' && (
        <SyncEditor
          {...modal}
          close={close}
          saved={(song) => {
            close();
            refresh();
            navigate(song ? { name: 'Player', song } : { name: 'Library' });
          }}
        />
      )}
    </>
  );
}
