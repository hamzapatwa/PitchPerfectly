import express from 'express';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import { root, openStore, check, directory, indexSongs, readBase, songDetail } from './storage.js';
import { installImports, python } from './imports.js';
import { VERSION, score, validateFrames, retime } from '../shared/music.mjs';

const app = express();
const store = await openStore();
const { get, all, run } = store;
const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
app.use(express.json({ limit: '10mb' }));
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname) ||
    (origin && origin !== 'http://' + req.get('host') && origin !== 'https://' + req.get('host'))
  ) {
    return res.status(403).json({ error: 'Open the local PitchPerfectly app.' });
  }
  next();
});
app.use(express.static(path.join(root, 'frontend/dist')));
await indexSongs(store);
const stopImports = await installImports(app, store, route);
app.get('/health', (_req, res) => res.json({ ok: true }));

app.get(
  '/library',
  route(async (req, res) => {
    const rows = await all(
      `SELECT id,name,duration,tempo,key,created_at AS uploaded_at,summary,
    (SELECT points FROM sync_versions WHERE song_id=songs.id ORDER BY id DESC LIMIT 1) AS correction,
    (SELECT max(l.total_score) FROM leaderboard l JOIN sessions s ON s.id=l.session_id
     WHERE s.song_id=songs.id AND s.score_version=?) AS best
    FROM songs WHERE preprocessing_status='complete' AND summary IS NOT NULL ORDER BY created_at DESC,rowid DESC`,
      [VERSION],
    );
    res.json(
      rows.map(({ summary, correction, ...row }) => ({
        ...row,
        ...JSON.parse(summary),
        corrected: !!correction,
      })),
    );
  }),
);
app.get(
  '/library/:id',
  route(async (req, res) => res.json(await songDetail(store, req.params.id))),
);
app.post(
  '/library/:id/sync',
  route(async (req, res) => {
    const { id } = req.params;
    const { points, version } = req.body;
    const current = await songDetail(store, id);
    const change =
      version === undefined
        ? points
        : version === 0
          ? null
          : current.versions.find((v) => v.id === version)?.points;
    check(change || (change === null && Number.isInteger(version)), 'Choose a valid revision.');
    if (change) {
      try {
        retime(await readBase(id), change);
      } catch (err) {
        check(false, err.message);
      }
    }
    check(
      await run(
        `INSERT INTO sync_versions(song_id,points) SELECT ?,?
    WHERE COALESCE((SELECT max(id) FROM sync_versions WHERE song_id=?),0)=?`,
        [id, change ? JSON.stringify(change) : null, id, req.body.sync_id],
      ),
      'Timing changed. Reopen this song.',
      409,
    );
    res.json(await songDetail(store, id));
  }),
);
for (const [type, files] of [
  [
    'audio',
    ['vocals.wav', 'guide.wav', 'original_audio.mp3', 'original_audio.wav', 'accompaniment.wav'],
  ],
  ['video', ['karaoke.mp4', 'karaoke.webm', 'karaoke_audio.wav']],
]) {
  app.get(
    '/' + type + '/:id/:file',
    route(async (req, res) => {
      check(files.includes(req.params.file), 'Unknown media.', 404);
      res.sendFile(req.params.file, { root: directory(req.params.id) });
    }),
  );
}
app.get(
  '/sources/:id',
  route(async (req, res) => {
    const dir = directory(req.params.id);
    const files = await fs.readdir(dir);
    const video =
      files.find((f) => /^karaoke\.(mp4|webm)$/.test(f)) ||
      files.find((f) => f === 'karaoke_audio.wav');
    const original =
      files.find((f) => /^original_audio\.(wav|mp3)$/.test(f)) ||
      files.find((f) => f === 'accompaniment.wav');
    check(video && original, 'The original pair is unavailable.', 404);
    res.json({
      video: '/video/' + encodeURIComponent(req.params.id) + '/' + video,
      studio: '/audio/' + encodeURIComponent(req.params.id) + '/' + original,
    });
  }),
);

app.post(
  '/sessions/start',
  route(async (req, res) => {
    const { song_id, practice, sync_id } = req.body;
    const song = await songDetail(store, song_id);
    check(sync_id === song.sync_id, 'Song timing changed. Reopen the song.', 409);
    const id = randomUUID();
    await run('INSERT INTO sessions(id,song_id,score_version,sync_id,practice) VALUES(?,?,?,?,?)', [
      id,
      song_id,
      VERSION,
      song.sync_id,
      practice ? 1 : 0,
    ]);
    res.json({ session_id: id });
  }),
);
async function session(id) {
  const s = await get('SELECT * FROM sessions WHERE id=?', [id]);
  check(s, 'Unknown performance.', 404);
  return s;
}
app.post(
  '/sessions/:id/finish',
  route(async (req, res) => {
    const s = await session(req.params.id);
    check(!s.finished_at && s.score_version === VERSION, 'Performance already closed.', 409);
    const { frames, octave } = req.body;
    const { reference_data: ref } = await songDetail(store, s.song_id, s.sync_id);
    check(validateFrames(frames, ref.duration), 'No valid microphone data was captured.');
    const result = score(ref, frames, { octave: octave !== false });
    result.complete = !s.practice && frames[0].t < 1 && frames.at(-1).t >= ref.duration - 0.65;
    check(
      await run(
        'UPDATE sessions SET finished_at=CURRENT_TIMESTAMP,results=?,total=? WHERE id=? AND finished_at IS NULL',
        [JSON.stringify(result), result.totals.total, s.id],
      ),
      'Already saved.',
      409,
    );
    res.json(result);
  }),
);
app.get(
  '/history',
  route(async (req, res) => {
    res.json(
      await all(`SELECT s.id,s.song_id,so.name,s.finished_at,s.score_version,
    s.total FROM sessions s JOIN songs so ON s.song_id=so.id
    WHERE s.finished_at IS NOT NULL AND s.practice=0 ORDER BY s.finished_at DESC LIMIT 100`),
    );
  }),
);
app.get(
  '/sessions/:id/results',
  route(async (req, res) => {
    const s = await session(req.params.id);
    const submitted = !!(await get('SELECT id FROM leaderboard WHERE session_id=?', [s.id]));
    res.json({
      song_id: s.song_id,
      version: s.score_version,
      results: JSON.parse(s.results),
      refined: JSON.parse(s.refined_results),
      submitted,
    });
  }),
);
app.delete(
  '/sessions/:id',
  route(async (req, res) => {
    const s = await session(req.params.id);
    check(
      s.finished_at && s.score_version === VERSION,
      'Only finished Pitch v3 takes can be removed.',
    );
    store.db.exec('BEGIN IMMEDIATE');
    try {
      run('DELETE FROM leaderboard WHERE session_id=?', [s.id]);
      run('DELETE FROM sessions WHERE id=?', [s.id]);
      store.db.exec('COMMIT');
    } catch (err) {
      store.db.exec('ROLLBACK');
      throw err;
    }
    res.json({ ok: true });
  }),
);
app.post(
  '/sessions/:id/refine',
  route(async (req, res) => {
    const s = await session(req.params.id);
    check(s.results, 'Finish the performance first.');
    if (s.refined_results) return res.json(JSON.parse(s.refined_results));
    const { reference_data } = await songDetail(store, s.song_id, s.sync_id);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pitch-refine-'));
    try {
      const ref = path.join(dir, 'reference.json'),
        perf = path.join(dir, 'take.json'),
        output = path.join(dir, 'result.json');
      await fs.writeFile(ref, JSON.stringify(reference_data));
      await fs.writeFile(perf, JSON.stringify(JSON.parse(s.results).performance_data));
      await promisify(execFile)(
        python,
        [
          path.join(root, 'python/refine_results.py'),
          '--reference',
          ref,
          '--performance',
          perf,
          '--output',
          output,
        ],
        { timeout: 120000 },
      );
      const result = await fs.readFile(output, 'utf8');
      const parsed = JSON.parse(result);
      await run('UPDATE sessions SET refined_results=? WHERE id=?', [result, s.id]);
      res.json(parsed);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }),
);
app.post(
  '/leaderboard/submit',
  route(async (req, res) => {
    const s = await session(req.body.session_id);
    const name = String(req.body.player_name || '').trim();
    const result = JSON.parse(s.results);
    check(name && name.length <= 40, 'Enter a name up to 40 characters.');
    check(
      !s.practice && result?.complete && s.score_version === VERSION,
      'Only full performances can be ranked.',
    );
    const { total, pitch, rhythm, coverage } = result.totals;
    check(
      await run(
        `INSERT INTO leaderboard(session_id,player_name,total_score,pitch_score,rhythm_score,energy_score,coverage_score,badges)
    SELECT ?,?,?,?,?,0,?,? WHERE NOT EXISTS(SELECT 1 FROM leaderboard WHERE session_id=?)`,
        [s.id, name, total, pitch, rhythm, coverage, JSON.stringify(result.badges), s.id],
      ),
      'Performance already ranked.',
      409,
    );
    res.json({ ok: true });
  }),
);
app.get(
  '/leaderboard',
  route(async (req, res) => {
    const rows = await all(
      `SELECT l.*,s.song_id,s.score_version,so.name AS song_name FROM leaderboard l
    JOIN sessions s ON l.session_id=s.id JOIN songs so ON s.song_id=so.id
    WHERE s.score_version=? ORDER BY total_score DESC LIMIT 100`,
      [req.query.version === 'classic' ? 'classic' : VERSION],
    );
    res.json(rows.map((row) => ({ ...row, badges: JSON.parse(row.badges || '[]') })));
  }),
);
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const full = err.code === 'ENOSPC' || err.code === 'SQLITE_FULL' || err.errcode === 13;
  if (!err.status) console.error(err);
  res
    .status(full ? 507 : err.status || 500)
    .json({
      error: full
        ? 'Storage is full. Free space and retry.'
        : err.status
          ? err.message
          : 'Could not complete the request. Check the server log.',
    });
});
const server = app.listen(Number(process.env.PORT || 8081), process.env.HOST || '127.0.0.1', () => {
  console.log('PitchPerfectly listening on ' + server.address().port);
});
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    stopImports();
    server.close();
  });
