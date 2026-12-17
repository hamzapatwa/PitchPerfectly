import express from 'express';
import multer from 'multer';
import { createServer } from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import sqlite3 from 'sqlite3';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { createInterface } from 'node:readline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Find the Python executable to use for preprocessing
 * Tries venv first, then falls back to system python3
 */
async function findPythonExecutable() {
  const venvPython = path.join(__dirname, '../python/.venv/bin/python');
  const venvPython3 = path.join(__dirname, '../python/.venv/bin/python3');

  // Check if venv Python exists
  try {
    await fs.access(venvPython);
    return venvPython;
  } catch {
    try {
      await fs.access(venvPython3);
      return venvPython3;
    } catch {
      // Fallback to system python3
      return 'python3';
    }
  }
}

const app = express();

// Enable CORS for all routes
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');

  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
  } else {
    next();
  }
});

app.use(express.json({ limit: '10mb' }));

// Configure static file serving with proper MIME types
app.use(express.static(path.join(__dirname, '../frontend/dist'), {
  setHeaders: (res, path) => {
    if (path.endsWith('.js')) {
      res.setHeader('Content-Type', 'application/javascript');
    } else if (path.endsWith('.jsx')) {
      res.setHeader('Content-Type', 'application/javascript');
    } else if (path.endsWith('.mjs')) {
      res.setHeader('Content-Type', 'application/javascript');
    }
  }
}));

const songsDir = path.join(__dirname, '../songs');
await fs.mkdir(songsDir, { recursive: true });

const mediaTypes = {
  karaoke_video: { stem: 'karaoke', extensions: ['.mp4', '.webm'] },
  original_audio: { stem: 'original_audio', extensions: ['.mp3', '.wav'] }
};
const uploadPair = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, req.songDir),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, mediaTypes[file.fieldname].stem + ext);
    }
  }),
  limits: { files: 2, fileSize: 500 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const type = mediaTypes[file.fieldname];
    const valid = type?.extensions?.includes(path.extname(file.originalname).toLowerCase());
    cb(valid ? null : new Error('Use an MP4 or WebM video and an MP3 or WAV recording.'), valid);
  }
}).fields(Object.keys(mediaTypes).map(name => ({ name, maxCount: 1 })));

/**
 * Derive a reasonable song name from request body or uploaded filenames.
 */
function deriveSongName(req) {
  const body = req.body || {};
  const directName =
    body.song_name ||
    body.songName ||
    body.name ||
    body.title ||
    body.track_name ||
    body.trackName;

  if (directName && directName.trim()) {
    return directName.trim();
  }

  const files = Object.values(req.files).flat();
  const preferredFile =
    files.find(f => f.fieldname === 'karaoke_video') ||
    files.find(f => f.fieldname === 'original_audio') ||
    files[0];

  if (preferredFile?.originalname) {
    const basename = path.basename(preferredFile.originalname, path.extname(preferredFile.originalname));
    const normalized = basename
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (normalized) {
      // Simple title case so filenames like "call_me_maybe" become "Call Me Maybe"
      return normalized.replace(/\b\w/g, (char) => char.toUpperCase());
    }
  }

  return 'Untitled Song';
}

// Initialize SQLite database (always use the backend-local file)
const db = new sqlite3.Database(path.join(__dirname, 'karaoke.db'));

// Create tables (updated schema)
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS songs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    preprocessing_status TEXT DEFAULT 'pending',
    preprocessing_progress REAL DEFAULT 0,
    preprocessing_error TEXT,
    duration REAL,
    tempo REAL,
    key TEXT
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    song_id TEXT NOT NULL,
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME,
    results TEXT,
    refined_results TEXT,
    FOREIGN KEY (song_id) REFERENCES songs (id)
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS leaderboard (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    player_name TEXT NOT NULL,
    total_score REAL NOT NULL,
    pitch_score REAL NOT NULL,
    rhythm_score REAL NOT NULL,
    energy_score REAL NOT NULL,
    badges TEXT,
    played_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (session_id) REFERENCES sessions (id)
  )`);
});

// In-memory preprocessing queue
const preprocessingQueue = new Map();

/**
 * Upload karaoke video and original audio for preprocessing
 *
 * POST /songs/upload
 * Body: multipart/form-data
 *   - song_name: string
 *   - karaoke_video: file (MP4/WebM)
 *   - original_audio: file (WAV/MP3)
 */
app.post('/songs/upload', async (req, res) => {
  const songId = uuidv4();
  const songDir = path.join(songsDir, songId);
  try {
    await fs.mkdir(songDir);
    req.songDir = songDir;
    try {
      await new Promise((resolve, reject) => {
        uploadPair(req, res, err => err ? reject(err) : resolve());
      });
      if (!req.files?.karaoke_video || !req.files?.original_audio) {
        throw new Error('Choose both a karaoke video and an original recording.');
      }
    } catch (error) {
      await fs.rm(songDir, { recursive: true, force: true });
      return res.status(400).json({ error: error.message });
    }
    const songName = deriveSongName(req);

    // Insert into database
    await new Promise((resolve, reject) => {
      db.run(
        'INSERT INTO songs (id, name) VALUES (?, ?)',
        [songId, songName],
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    // Start preprocessing in background
    startPreprocessing(songId, songDir);

    res.json({
      song_id: songId,
      message: 'Upload successful. Preprocessing started.',
      status: 'processing'
    });

  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Start preprocessing pipeline
 */
async function startPreprocessing(songId, songDir) {
  console.log(`Starting preprocessing for song: ${songId}`);

  const job = {
    songId,
    songDir,
    status: 'running',
    progress: 0,
    startedAt: Date.now()
  };

  preprocessingQueue.set(songId, job);

  // Update database status
  db.run(
    'UPDATE songs SET preprocessing_status = ? WHERE id = ?',
    ['processing', songId]
  );

  try {
    // Run preprocessing script
    const pythonScript = path.join(__dirname, '../python/preprocess_full.py');
    const files = await fs.readdir(songDir);
    const karaokeVideo = files.find(f => f.startsWith('karaoke.'));
    const originalAudio = files.find(f => f.startsWith('original_audio.'));
    if (!karaokeVideo || !originalAudio) throw new Error('Missing song files.');

    const args = [
      '-u', pythonScript, '--song-id', songId,
      '--karaoke-video', path.join(songDir, karaokeVideo),
      '--original-audio', path.join(songDir, originalAudio),
      '--output-dir', songDir, '--device', 'auto'
    ];
    const child = spawn(await findPythonExecutable(), args);
    let stderr = '';
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-4096); });
    createInterface({ input: child.stdout }).on('line', line => {
      console.log(`[${songId}] ${line}`);
      const progress = line.match(/^Progress (\d+)%/);
      if (!progress) return;
      job.progress = Number(progress[1]) / 100;
      db.run('UPDATE songs SET preprocessing_progress = ? WHERE id = ?', [job.progress, songId]);
    });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code !== 0) throw new Error(stderr.trim().split('\n').at(-1) || 'Preprocessing stopped.');

    const reference = JSON.parse(await fs.readFile(path.join(songDir, 'reference.json'), 'utf8'));
    await new Promise((resolve, reject) => {
      db.run(`UPDATE songs SET preprocessing_status = 'complete', preprocessing_progress = 1,
              duration = ?, tempo = ?, key = ? WHERE id = ?`,
        [reference.duration, reference.tempo, reference.key, songId],
        err => err ? reject(err) : resolve());
    });
    job.status = 'complete';
    job.progress = 1;
  } catch (error) {
    console.error(`Preprocessing error for ${songId}:`, error);
    job.status = 'error';
    db.run('UPDATE songs SET preprocessing_status = ?, preprocessing_error = ? WHERE id = ?',
      ['error', error.message, songId]);
  }
}

/**
 * Get preprocessing status
 * GET /songs/:id/status
 */
app.get('/songs/:id/status', (req, res) => {
  const songId = req.params.id;

  db.get(
    'SELECT preprocessing_status, preprocessing_progress, preprocessing_error FROM songs WHERE id = ?',
    [songId],
    (err, row) => {
      if (err || !row) {
        return res.status(404).json({ error: 'Song not found' });
      }

      const job = preprocessingQueue.get(songId);

      res.json({
        status: row.preprocessing_status,
        progress: row.preprocessing_progress,
        error: row.preprocessing_error,
        processing_time: job ? (Date.now() - job.startedAt) / 1000 : null
      });
    }
  );
});

// Removed duplicate /songs endpoint - use /library instead

/**
 * Helper: Check if file exists
 */
async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Helper: Load song data with assets validation
 */
async function loadSongData(songId, dbRow = null) {
  const refPath = path.join(songsDir, songId, 'reference.json');
  const video = await fileExists(path.join(songsDir, songId, 'karaoke.mp4'))
    ? 'karaoke.mp4' : 'karaoke.webm';
  const videoPath = path.join(songsDir, songId, video);

  // Validate required assets
  if (!(await fileExists(refPath)) || !(await fileExists(videoPath))) {
    return null;
  }

  // Load reference data
  let referenceData = null;
  try {
    referenceData = JSON.parse(await fs.readFile(refPath, 'utf8'));
  } catch (error) {
    console.error(`Failed to parse reference for ${songId}:`, error);
    return null;
  }

  const warp = referenceData.warp_T;
  const vocals = warp?.semitones ? 'guide.wav' : 'vocals.wav';
  const hasVocals = await fileExists(path.join(songsDir, songId, vocals));

  return {
    id: songId,
    name: dbRow?.name || songId,
    duration: dbRow?.duration || referenceData?.duration || null,
    tempo: dbRow?.tempo || referenceData?.tempo || null,
    key: dbRow?.key || referenceData?.key || null,
    uploaded_at: dbRow?.created_at || null,
    auto_sync: Boolean(warp?.method),
    karaoke_video: `/video/${songId}/${video}`,
    reference_vocals: hasVocals ? `/audio/${songId}/${vocals}` : null,
    reference_data: referenceData
  };
}

/**
 * Get library (simplified song list for frontend)
 * GET /library
 */
app.get('/library', async (req, res) => {
  try {
    // Get all complete songs from DB
    const rows = await new Promise((resolve, reject) => {
      db.all(
        'SELECT * FROM songs WHERE preprocessing_status = ? ORDER BY created_at DESC',
        ['complete'],
        (err, rows) => err ? reject(err) : resolve(rows)
      );
    });

    const songs = [];
    const included = new Set();

    // Load DB songs with asset validation
    for (const row of rows) {
      const songData = await loadSongData(row.id, row);
      if (songData) {
        delete songData.reference_data; // Don't include full reference in list
        songs.push(songData);
        included.add(row.id);
      } else {
        console.warn(`Skipping incomplete song ${row.id}: missing assets`);
      }
    }

    // Scan filesystem for songs not in DB
    const entries = await fs.readdir(songsDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory() || included.has(entry.name)) continue;

      const songData = await loadSongData(entry.name);
      if (songData) {
        delete songData.reference_data;
        songs.push(songData);
        included.add(entry.name);
      }
    }

    res.json(songs);
  } catch (error) {
    console.error('Library error:', error);
    res.status(500).json({ error: 'Failed to load library' });
  }
});

/**
 * Get single song details
 * GET /library/:id
 */
app.get('/library/:id', async (req, res) => {
  const songId = req.params.id;

  try {
    // Try to get from DB first
    const row = await new Promise((resolve, reject) => {
      db.get(
        'SELECT * FROM songs WHERE id = ? AND preprocessing_status = ?',
        [songId, 'complete'],
        (err, row) => err ? reject(err) : resolve(row)
      );
    }).catch(() => null);

    // Load song data (works with or without DB row)
    const songData = await loadSongData(songId, row);

    if (!songData) {
      return res.status(404).json({ error: 'Song not found or incomplete' });
    }

    res.json(songData);
  } catch (error) {
    console.error(`Failed to load song ${songId}:`, error);
    res.status(500).json({ error: 'Failed to load song data' });
  }
});

// Removed duplicate /songs/:id endpoint - use /library/:id instead

/**
 * Express handles byte ranges, HEAD and media types for seeking.
 */
for (const [route, names] of [
  ['audio', ['vocals.wav', 'guide.wav']],
  ['video', ['karaoke.mp4', 'karaoke.webm']]
]) {
  app.get('/' + route + '/:song_id/:filename', (req, res) => {
    const { song_id, filename } = req.params;
    if (!names.includes(filename)) return res.sendStatus(404);
    res.sendFile(song_id + '/' + filename, { root: songsDir, dotfiles: 'deny' });
  });
}

/**
 * Start session
 * POST /sessions/start
 */
app.post('/sessions/start', (req, res) => {
  const { song_id } = req.body;
  console.log('Starting session for song_id:', song_id);

  if (!song_id) {
    console.error('Missing song_id in request');
    return res.status(400).json({ error: 'Missing song_id in request' });
  }

  const sessionId = uuidv4();

  db.run(
    'INSERT INTO sessions (id, song_id) VALUES (?, ?)',
    [sessionId, song_id],
    (err) => {
      if (err) {
        console.error('Database error creating session:', err);
        return res.status(500).json({ error: 'Failed to create session', details: err.message });
      }
      console.log('Session created:', sessionId);
      res.json({ session_id: sessionId });
    }
  );
});

/**
 * Finish session and save results
 * POST /sessions/:id/finish
 */
app.post('/sessions/:id/finish', (req, res) => {
  const sessionId = req.params.id;
  const results = req.body;

  db.run(
    'UPDATE sessions SET finished_at = CURRENT_TIMESTAMP, results = ? WHERE id = ?',
    [JSON.stringify(results), sessionId],
    (err) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to save results' });
      }
      res.json({ ok: true });
    }
  );
});

/**
 * Refine session results using phrase-local DTW
 * POST /sessions/:id/refine
 */
app.post('/sessions/:id/refine', async (req, res) => {
  const sessionId = req.params.id;

  try {
    // Get session data
    const session = await new Promise((resolve, reject) => {
      db.get('SELECT * FROM sessions WHERE id = ?', [sessionId], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });

    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // Get song data
    const song = await new Promise((resolve, reject) => {
      db.get('SELECT * FROM songs WHERE id = ?', [session.song_id], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });

    // Paths
    const referencePath = path.join(__dirname, '../songs', song.id, 'reference.json');
    const performancePath = path.join(__dirname, '../sessions', sessionId, 'performance.json');
    const refinedPath = path.join(__dirname, '../sessions', sessionId, 'refined.json');

    // Create session directory
    await fs.mkdir(path.join(__dirname, '../sessions', sessionId), { recursive: true });

    // Save performance data
    const results = JSON.parse(session.results);
    await fs.writeFile(performancePath, JSON.stringify(results.performance_data));

    // Run refinement script
    const pythonScript = path.join(__dirname, '../python/refine_results.py');
    // Find the Python executable (venv or system fallback)
    const pythonExecutable = await findPythonExecutable();
    console.log(`Using Python for refinement: ${pythonExecutable}`);
    const process = spawn(pythonExecutable, [
      pythonScript,
      '--reference', referencePath,
      '--performance', performancePath,
      '--output', refinedPath
    ]);

    let stdout = '';
    let stderr = '';

    process.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    process.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    process.on('close', async (code) => {
      if (code === 0) {
        // Load refined results
        const refinedData = JSON.parse(await fs.readFile(refinedPath, 'utf8'));

        // Update database
        db.run(
          'UPDATE sessions SET refined_results = ? WHERE id = ?',
          [JSON.stringify(refinedData), sessionId],
          (err) => {
            if (err) {
              return res.status(500).json({ error: 'Failed to save refined results' });
            }

            res.json({
              ok: true,
              refined: refinedData
            });
          }
        );
      } else {
        res.status(500).json({ error: 'Refinement failed', stderr });
      }
    });

  } catch (error) {
    console.error('Refinement error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get session results
 * GET /sessions/:id/results
 */
app.get('/sessions/:id/results', (req, res) => {
  const sessionId = req.params.id;

  db.get(
    'SELECT results, refined_results FROM sessions WHERE id = ?',
    [sessionId],
    (err, row) => {
      if (err || !row) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const results = JSON.parse(row.results || '{}');
      const refined = row.refined_results ? JSON.parse(row.refined_results) : null;

      res.json({
        results,
        refined
      });
    }
  );
});

/**
 * Submit to leaderboard
 * POST /leaderboard/submit
 */
app.post('/leaderboard/submit', (req, res) => {
  const { session_id, player_name, scores, badges } = req.body;

  db.run(
    `INSERT INTO leaderboard (session_id, player_name, total_score, pitch_score, rhythm_score, energy_score, badges)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      session_id,
      player_name,
      scores.total,
      scores.pitch,
      scores.rhythm || 0, // Default to 0 if not provided (rhythm scoring removed)
      scores.energy,
      JSON.stringify(badges)
    ],
    function(err) {
      if (err) {
        return res.status(500).json({ error: 'Failed to submit to leaderboard' });
      }
      res.json({ ok: true, rank: this.lastID });
    }
  );
});

/**
 * Get leaderboard
 * GET /leaderboard
 */
app.get('/leaderboard', (req, res) => {
  const limit = parseInt(req.query.limit) || 10;

  db.all(
    `SELECT l.*, s.song_id, so.name as song_name
     FROM leaderboard l
     INNER JOIN sessions s ON l.session_id = s.id
     INNER JOIN songs so ON s.song_id = so.id
     ORDER BY l.total_score DESC
     LIMIT ?`,
    [limit],
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to fetch leaderboard' });
      }

      const leaderboard = rows.map(row => ({
        ...row,
        badges: JSON.parse(row.badges || '[]')
      }));

      res.json(leaderboard);
    }
  );
});

// Cleanup old preprocessing jobs
setInterval(() => {
  const now = Date.now();
  for (const [jobId, job] of preprocessingQueue.entries()) {
    if (job.status === 'complete' || job.status === 'error') {
      if (now - job.startedAt > 3600000) {  // 1 hour
        preprocessingQueue.delete(jobId);
      }
    }
  }
}, 300000);  // Every 5 minutes

const PORT = process.env.PORT || 8080;
const server = createServer(app);

server.listen(PORT, () => {
  console.log(`🎤 Karaoke Arcade Server v2 running on port ${PORT}`);
  console.log(`   - Upload videos: POST /songs/upload`);
  console.log(`   - Check status: GET /songs/:id/status`);
  console.log(`   - Start session: POST /sessions/start`);
  console.log(`   - Refine results: POST /sessions/:id/refine`);
});

