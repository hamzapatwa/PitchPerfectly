import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import multer from 'multer';
import { check, root, songs, directory, exists, publish } from './storage.js';
import { manualMap } from '../shared/music.mjs';

export const python =
  process.env.PITCH_PYTHON ||
  ((await exists(path.join(root, 'python/.venv/bin/python')))
    ? path.join(root, 'python/.venv/bin/python')
    : 'python3');
const media = {
  karaoke_video: { stem: 'karaoke', extensions: ['.mp4', '.webm'] },
  original_audio: { stem: 'original_audio', extensions: ['.mp3', '.wav'] },
};
const receive = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, req.folder),
    filename: (req, file, cb) =>
      cb(null, media[file.fieldname].stem + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { files: 2, fileSize: 500 * 1024 * 1024, fields: 8 },
  fileFilter: (req, file, cb) => {
    const ok = media[file.fieldname]?.extensions?.includes(
      path.extname(file.originalname).toLowerCase(),
    );
    cb(ok ? null : new Error('Choose MP4 or WebM video and MP3 or WAV audio.'), ok);
  },
}).fields(Object.keys(media).map((name) => ({ name, maxCount: 1 })));

export async function installImports(app, store, route) {
  const { run, get, all } = store;
  const maxBytes = Number(process.env.PITCH_LIBRARY_MB || 0) * 1024 * 1024;
  check(
    Number.isFinite(maxBytes) && maxBytes >= 0,
    'PITCH_LIBRARY_MB must be a nonnegative number.',
  );
  async function checkQuota() {
    if (!maxBytes) return;
    let bytes = 0;
    for (const entry of await fs.readdir(songs, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const stat = await fs.stat(path.join(entry.parentPath, entry.name)).catch((err) => {
        if (err.code !== 'ENOENT') throw err;
      });
      bytes += stat?.size || 0;
      check(bytes <= maxBytes, 'This library has reached its configured storage limit.', 507);
    }
  }
  let worker,
    busy = false,
    stopping = false;
  // A single local worker bounds Demucs memory. SQLite owns the pending work.
  async function processJob(job) {
    const id = job.id,
      folder = directory(id);
    const files = await fs.readdir(folder);
    const cached = ['stems.ready', 'vocals.wav', 'accompaniment.wav'].every((f) =>
      files.includes(f),
    );
    const video =
      files.find((f) => /^karaoke\.(mp4|webm)$/.test(f)) ||
      files.find((f) => f === 'karaoke_audio.wav');
    const original =
      files.find((f) => /^original_audio\.(mp3|wav)$/.test(f)) || (cached && 'accompaniment.wav');
    check(video && original, 'Incomplete upload. Remove it and add both files again.');
    const args = [
      '-u',
      path.join(root, 'python/preprocess_full.py'),
      '--song-id',
      id,
      '--karaoke-video',
      path.join(folder, video),
      '--original-audio',
      path.join(folder, original),
      '--output-dir',
      folder,
      '--device',
      process.env.DEVICE || 'auto',
    ];
    if (cached) args.push('--skip-separation');
    if (job.manual) args.push('--anchors', job.manual);
    worker = spawn(python, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let error = '';
    worker.stderr.on('data', (chunk) => {
      error = (error + chunk).slice(-4096);
    });
    createInterface({ input: worker.stdout }).on('line', (line) => {
      const match = line.match(/^Progress (\d+)%/);
      if (match) {
        try {
          run(
            "UPDATE songs SET preprocessing_progress=? WHERE id=? AND preprocessing_status='processing'",
            [Number(match[1]) / 100, id],
          );
        } catch (err) {
          console.error(err);
        }
      }
    });
    const code = await new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('close', resolve);
    });
    if (code !== 0) throw new Error(error.trim().split('\n').at(-1) || 'Import interrupted.');
    await publish(store, id, job.name);
  }
  async function pump() {
    if (busy || stopping) return;
    busy = true;
    try {
      while (!stopping) {
        const job = await get(
          "SELECT * FROM songs WHERE preprocessing_status='pending' AND managed=1 ORDER BY rowid LIMIT 1",
        );
        if (!job) break;
        if (
          !(await run(
            "UPDATE songs SET preprocessing_status='processing' WHERE id=? AND preprocessing_status='pending'",
            [job.id],
          ))
        )
          continue;
        try {
          await processJob(job);
        } catch (err) {
          await run('UPDATE songs SET preprocessing_status=?,preprocessing_error=? WHERE id=?', [
            stopping ? 'pending' : 'error',
            err.message,
            job.id,
          ]);
        } finally {
          worker = null;
        }
      }
    } catch (err) {
      console.error('Import queue', err);
    } finally {
      busy = false;
    }
  }
  await run(
    "UPDATE songs SET preprocessing_status='pending',preprocessing_progress=0 WHERE managed=1 AND preprocessing_status='processing'",
  );
  await run(
    "UPDATE songs SET preprocessing_status='error',preprocessing_error='Incomplete upload' WHERE managed=1 AND preprocessing_status='uploading'",
  );
  const timer = setInterval(pump, 3000);
  timer.unref();
  pump();

  async function enqueue(res, prepare) {
    const id = randomUUID();
    await checkQuota();
    const { bavail, bsize } = await fs.statfs(songs);
    check(bavail * bsize > 256 * 1024 * 1024, 'Free at least 256 MB before importing.', 507);
    check(
      await run(
        `INSERT INTO songs(id,name,managed,preprocessing_status)
      SELECT ?,'Uploading',1,'uploading' WHERE (SELECT count(*) FROM songs WHERE managed=1
      AND preprocessing_status IN ('pending','processing','uploading'))<8`,
        [id],
      ),
      'Import queue full. Try again later.',
      429,
    );
    const folder = directory(id);
    try {
      await fs.mkdir(folder);
      const name = await prepare(folder);
      await checkQuota();
      await run("UPDATE songs SET name=?,preprocessing_status='pending' WHERE id=?", [name, id]);
    } catch (err) {
      await fs.rm(folder, { recursive: true, force: true });
      await run("DELETE FROM songs WHERE id=? AND preprocessing_status='uploading'", [id]);
      throw err;
    }
    res.status(202).json({ song_id: id, status: 'pending' });
    pump();
  }
  app.post(
    '/songs/upload',
    route((req, res) =>
      enqueue(res, async (folder) => {
        req.folder = folder;
        await new Promise((resolve, reject) =>
          receive(req, res, (err) =>
            err ? reject(Object.assign(err, { status: 400 })) : resolve(),
          ),
        );
        check(
          req.files?.karaoke_video && req.files?.original_audio,
          'Choose both a karaoke video and an original recording.',
        );
        const file = req.files.karaoke_video[0].originalname;
        return (
          String(req.body.song_name || req.body.title || '')
            .trim()
            .slice(0, 160) || path.parse(file).name
        );
      }),
    ),
  );
  app.post(
    '/library/:id/reanalyze',
    route(async (req, res) => {
      const source = directory(req.params.id);
      const row = await get(
        "SELECT name FROM songs WHERE id=? AND preprocessing_status='complete'",
        [req.params.id],
      );
      check(row, 'Song unavailable.', 404);
      const files = await fs.readdir(source);
      const video =
        files.find((f) => /^karaoke\.(mp4|webm)$/.test(f)) ||
        files.find((f) => f === 'karaoke_audio.wav');
      const original = files.find((f) => /^original_audio\.(mp3|wav)$/.test(f));
      const stems = ['vocals.wav', 'accompaniment.wav'];
      const cached = stems.every((f) => files.includes(f));
      check(
        video && (cached || original),
        'No studio recording or separated tracks. Add the original pair again.',
      );
      await enqueue(res, async (folder) => {
        for (const file of [video, original, ...(cached ? stems : [])].filter(Boolean)) {
          await fs.copyFile(
            path.join(source, file),
            path.join(folder, file),
            fs.constants.COPYFILE_FICLONE,
          );
        }
        if (cached) await fs.writeFile(path.join(folder, 'stems.ready'), 'cached');
        return row.name + ' (resynced)';
      });
    }),
  );
  const columns =
    'id,name,preprocessing_status AS status,preprocessing_progress AS progress,preprocessing_error AS error';
  app.get(
    '/imports',
    route(async (req, res) => {
      res.json(
        await all(
          `SELECT ${columns} FROM songs WHERE managed=1 AND preprocessing_status!='complete' ORDER BY rowid`,
        ),
      );
    }),
  );
  app.get(
    '/songs/:id/status',
    route(async (req, res) => {
      const row = await get(`SELECT ${columns} FROM songs WHERE id=?`, [req.params.id]);
      check(row, 'Unknown import.', 404);
      res.json(row);
    }),
  );
  app.post(
    '/imports/:id/retry',
    route(async (req, res) => {
      const points = req.body?.points;
      if (points) {
        try {
          manualMap(points, Infinity);
        } catch (err) {
          check(false, err.message);
        }
      }
      check(
        await run(
          `UPDATE songs SET preprocessing_status='pending',preprocessing_progress=0,preprocessing_error=NULL,manual=?
      WHERE id=? AND managed=1 AND preprocessing_status='error'
      AND (SELECT count(*) FROM songs WHERE managed=1 AND preprocessing_status IN ('pending','processing','uploading'))<8`,
          [points ? JSON.stringify(points) : null, req.params.id],
        ),
        'Import unavailable or queue full.',
        409,
      );
      res.json({ ok: true });
      pump();
    }),
  );
  app.delete(
    '/imports/:id',
    route(async (req, res) => {
      const id = req.params.id,
        folder = directory(id);
      check(
        await run(
          "UPDATE songs SET preprocessing_status='discarding' WHERE id=? AND managed=1 AND preprocessing_status IN ('error','pending','discarding')",
          [id],
        ),
        'Only queued or failed imports can be removed.',
        409,
      );
      await fs.rm(folder, { recursive: true, force: true });
      await run('DELETE FROM songs WHERE id=?', [id]);
      res.json({ ok: true });
    }),
  );
  return () => {
    stopping = true;
    clearInterval(timer);
    worker?.kill();
  };
}
