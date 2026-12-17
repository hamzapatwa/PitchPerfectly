import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { phrases, retime } from '../shared/music.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const data = path.resolve(process.env.PITCH_DATA || path.join(root, '.pitch-data'));
export const songs = path.join(data, 'songs');
export const database = path.join(data, 'karaoke.db');
export const validId = (id) => typeof id === 'string' && /^[\w -]{1,150}$/.test(id);
export const exists = (file) =>
  fs.access(file).then(
    () => true,
    () => false,
  );
export function check(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status });
}
export function directory(id) {
  check(validId(id), 'Unknown song.', 404);
  return path.join(songs, id);
}

export async function openStore() {
  await fs.mkdir(songs, { recursive: true });
  const db = new DatabaseSync(database);
  db.exec('PRAGMA busy_timeout=5000');
  const bind = (args) => args.map((v) => v ?? null);
  const all = (sql, args = []) => db.prepare(sql).all(...bind(args));
  const get = (sql, args = []) => db.prepare(sql).get(...bind(args));
  const run = (sql, args = []) => db.prepare(sql).run(...bind(args)).changes;
  const exec = (sql) => db.exec(sql);
  // Advance through transactional migrations, including original unversioned libraries.
  const version = (await get('PRAGMA user_version')).user_version;
  check(version <= 3, 'Newer database detected. Upgrade PitchPerfectly before starting.');
  if (!version) {
    try {
      await exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS songs (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          preprocessing_status TEXT DEFAULT 'pending', preprocessing_progress REAL DEFAULT 0,
          preprocessing_error TEXT, duration REAL, tempo REAL, key TEXT);
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, song_id TEXT NOT NULL, started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          finished_at DATETIME, results TEXT, refined_results TEXT);
        CREATE TABLE IF NOT EXISTS leaderboard (
          id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, player_name TEXT NOT NULL,
          total_score REAL NOT NULL, pitch_score REAL NOT NULL, rhythm_score REAL NOT NULL,
          energy_score REAL NOT NULL, badges TEXT, played_at DATETIME DEFAULT CURRENT_TIMESTAMP);
        ALTER TABLE songs ADD COLUMN summary TEXT;
        ALTER TABLE songs ADD COLUMN manual TEXT;
        ALTER TABLE songs ADD COLUMN managed INTEGER DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN score_version TEXT DEFAULT 'classic';
        ALTER TABLE sessions ADD COLUMN sync_id INTEGER DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN practice INTEGER DEFAULT 0;
        CREATE TABLE sync_versions (id INTEGER PRIMARY KEY, song_id TEXT NOT NULL,
          points TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
        CREATE INDEX sync_song ON sync_versions(song_id,id);
        CREATE INDEX IF NOT EXISTS idx_songs_status ON songs(preprocessing_status);
        CREATE INDEX IF NOT EXISTS idx_sessions_song_id ON sessions(song_id);
        PRAGMA user_version=1; COMMIT;`);
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }
  if (version < 2) {
    await exec(`BEGIN IMMEDIATE;
      ALTER TABLE leaderboard ADD COLUMN coverage_score REAL;
      UPDATE leaderboard SET coverage_score=energy_score,energy_score=0
        WHERE session_id IN (SELECT id FROM sessions WHERE score_version='pitch-v3');
      PRAGMA user_version=2; COMMIT;`);
  }
  if (version < 3) {
    exec(`BEGIN IMMEDIATE;
      ALTER TABLE sessions ADD COLUMN total REAL;
      UPDATE sessions SET total=json_extract(results,'$.totals.total') WHERE json_valid(results);
      CREATE INDEX session_history ON sessions(practice,finished_at);
      CREATE INDEX leaderboard_session ON leaderboard(session_id);
      PRAGMA user_version=3; COMMIT;`);
  }
  return { db, all, get, run };
}

export async function readBase(id) {
  const ref = JSON.parse(await fs.readFile(path.join(directory(id), 'reference.json'), 'utf8'));
  check(
    ref.duration > 0 && ref.f0_ref_on_k?.some(isTarget),
    'No usable vocal targets in this recording.',
    422,
  );
  return ref;
}

function isTarget(n) {
  return n.f0 >= 50 && n.f0 <= 1200 && n.conf >= 0.3;
}

export async function publish(store, id, name) {
  const dir = directory(id);
  const video = (await exists(path.join(dir, 'karaoke.mp4')))
    ? 'karaoke.mp4'
    : (await exists(path.join(dir, 'karaoke.webm')))
      ? 'karaoke.webm'
      : 'karaoke_audio.wav';
  check(await exists(path.join(dir, video)), 'Karaoke video missing.', 404);
  const ref = await readBase(id);
  const voice = ref.warp_T?.semitones ? 'guide.wav' : 'vocals.wav';
  const summary = {
    audio_only: video === 'karaoke_audio.wav',
    karaoke_video: '/video/' + encodeURIComponent(id) + '/' + video,
    reference_vocals: (await exists(path.join(dir, voice)))
      ? '/audio/' + encodeURIComponent(id) + '/' + voice
      : null,
    auto_sync: Boolean(ref.warp_T?.method),
    method: ref.warp_T?.method,
  };
  await store.run(
    `INSERT INTO songs(id,name,preprocessing_status,preprocessing_progress,duration,tempo,key,summary)
    VALUES(?,?,'complete',1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    preprocessing_status='complete', preprocessing_progress=1, preprocessing_error=NULL,
    duration=excluded.duration, tempo=excluded.tempo, key=excluded.key, summary=excluded.summary`,
    [id, name || id, ref.duration, ref.tempo, ref.key, JSON.stringify(summary)],
  );
}

export async function indexSongs(store) {
  const rows = new Map((await store.all('SELECT * FROM songs')).map((row) => [row.id, row]));
  for (const entry of await fs.readdir(songs, { withFileTypes: true })) {
    const id = entry.name,
      row = rows.get(id);
    if (
      !entry.isDirectory() ||
      !validId(id) ||
      row?.summary ||
      (row?.managed && row.preprocessing_status !== 'complete')
    )
      continue;
    try {
      await publish(store, id, row?.name);
    } catch (err) {
      console.warn('Skipped incomplete song', id, err.message);
    }
  }
}

export async function songDetail(store, id, version) {
  const row = await store.get(
    "SELECT * FROM songs WHERE id=? AND preprocessing_status='complete' AND summary IS NOT NULL",
    [id],
  );
  check(row, 'Song missing or still processing.', 404);
  const versions = await store.all(
    'SELECT id,points,created_at FROM sync_versions WHERE song_id=? ORDER BY id DESC',
    [id],
  );
  const selected = version === undefined ? versions[0] : versions.find((v) => v.id === version);
  const ref = retime(await readBase(id), JSON.parse(selected?.points || 'null'));
  ref.f0_ref_on_k = ref.f0_ref_on_k.filter(isTarget);
  check(ref.f0_ref_on_k.length, 'No usable vocal targets in the selected interval.', 422);
  ref.phrases_k = phrases(ref.f0_ref_on_k, ref.beats_k, ref.duration);
  delete ref.studio_pitch;
  delete ref.loudness_ref;
  return {
    id,
    name: row.name,
    ...JSON.parse(row.summary),
    reference_data: ref,
    sync_id: selected?.id || 0,
    versions: versions.map((v) => ({ ...v, points: JSON.parse(v.points) })),
  };
}
