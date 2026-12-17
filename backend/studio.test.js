import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { root } from './storage.js';

const ref = {
  duration: 5,
  tempo: 120,
  key: 'A',
  fps: 50,
  f0_ref_on_k: [{ t: 1, f0: 440, conf: 1 }],
};
async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pitch-test-'));
  const data = path.join(tmp, 'data');
  const worker = path.join(tmp, 'test.py');
  // Simulate separation once, then fail alignment until manually corrected.
  await fs.writeFile(
    worker,
    `#!/usr/bin/env python3
import sys, time, pathlib
d=pathlib.Path(sys.argv[sys.argv.index('--output-dir')+1])
if '--skip-separation' not in sys.argv:
    for name in ['accompaniment.wav','vocals.wav','stems.ready']:
        (d/name).touch()
    if (d/'original_audio.wav').read_text()=='slow':
        time.sleep(10)
if '--anchors' not in sys.argv:
    sys.exit('Weak musical match')
(d/'reference.json').write_text('${JSON.stringify(ref)}')
`,
    { mode: 0o755 },
  );
  let server, base;
  async function start(folder = data, args = [], quota = 0) {
    server = spawn(process.execPath, [...args, path.join(root, 'backend/server.js')], {
      env: {
        ...process.env,
        PITCH_DATA: folder,
        PORT: '0',
        PITCH_PYTHON: worker,
        PITCH_LIBRARY_MB: String(quota),
        HOST: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const [line] = await Promise.race([once(server.stdout, 'data'), once(server, 'exit')]);
    assert.ok(Buffer.isBuffer(line), 'Server failed to start');
    base = 'http://127.0.0.1:' + line.toString().trim().split(' ').at(-1);
  }
  async function stop() {
    if (server?.kill()) await once(server, 'exit');
  }
  t.after(async () => {
    await stop();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  async function request(url, body, status = 200, method = body ? 'POST' : 'GET') {
    const form = body instanceof FormData;
    const res = await fetch(base + url, {
      method,
      body: form ? body : JSON.stringify(body),
      headers: form ? {} : { 'Content-Type': 'application/json' },
    });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result).slice(0, 200));
    return result;
  }
  return { tmp, data, start, stop, request };
}
function upload(mode) {
  const form = new FormData();
  form.append('karaoke_video', new Blob(['video']), 'test.mp4');
  if (mode) form.append('original_audio', new Blob([mode]), 'track.wav');
  return form;
}
async function eventually(condition) {
  for (let i = 0; i < 150; i++) {
    if (await condition()) return;
    await wait(50);
  }
  assert.fail('Timed out waiting for worker');
}

test('restart after separation, retry, scoring isolation and read-only backup round trip', async (t) => {
  const { tmp, data, start, stop, request } = await fixture(t);
  await start();
  await request('/songs/upload', upload(), 400);
  assert.deepEqual(await request('/imports'), []);
  const { song_id } = await request('/songs/upload', upload('slow'), 202);
  const dir = path.join(data, 'songs', song_id);
  await eventually(() =>
    fs.stat(path.join(dir, 'stems.ready')).then(
      () => true,
      () => false,
    ),
  );
  await stop();
  await start();
  await eventually(async () => (await request('/imports'))[0]?.error === 'Weak musical match');
  const retry = '/imports/' + song_id + '/retry';
  await request(retry, { points: [] }, 400);
  const points = [
    { video: 0, studio: 0 },
    { video: 4, studio: 4 },
  ];
  await request(retry, { points });
  await request(retry, { points }, 409);
  await eventually(async () => (await request('/library')).length === 1);
  const { session_id } = await request('/sessions/start', { song_id, sync_id: 0, practice: true });
  const frames = [
    { t: 0, f0: 0 },
    { t: 1, f0: 440 },
    { t: 4.95, f0: 0 },
  ];
  const result = await request('/sessions/' + session_id + '/finish', { frames });
  assert.equal(result.complete, false);
  await request('/leaderboard/submit', { session_id, player_name: 'Test' }, 400);
  await request('/sessions/' + session_id + '/finish', { frames }, 409);
  assert.deepEqual(await request('/history'), []);
  const { song_id: other } = await request('/songs/upload', upload('fail'), 202);
  await eventually(async () => (await request('/imports'))[0]?.status === 'error');
  await request('/imports/' + other, undefined, 200, 'DELETE');
  assert.deepEqual(await fs.readdir(path.join(data, 'songs')), [song_id]);
  await stop();
  const copy = (op, src, dst) =>
    execFileSync('python3', [path.join(root, 'python/library.py'), op, src, dst]);
  const backup = path.join(tmp, 'backup'),
    restored = path.join(tmp, 'restored');
  await fs.chmod(dir, 0o555);
  await fs.chmod(path.join(data, 'karaoke.db'), 0o444);
  try {
    copy('backup', data, backup);
  } finally {
    await fs.chmod(dir, 0o755);
  }
  copy('restore', backup, restored);
  await fs.access(path.join(restored, 'songs', song_id), fs.constants.W_OK);
  await start(restored);
  assert.equal((await request('/library')).length, 1);
  assert.equal((await request('/library/' + song_id)).reference_data.duration, 5);
  assert.equal((await request('/sessions/' + session_id + '/results')).results.totals.total, 100);
  const { song_id: copyId } = await request('/library/' + song_id + '/reanalyze', {}, 202);
  await eventually(async () => (await request('/imports'))[0]?.error === 'Weak musical match');
  await request('/imports/' + copyId + '/retry', { points });
  await eventually(async () => (await request('/library')).length === 2);
  assert.equal((await request('/library/' + song_id)).name, 'test');
});
test('disk pressure declines an upload before creating a job', async (t) => {
  const { tmp, start, request } = await fixture(t);
  const mock = path.join(tmp, 'full.mjs');
  await fs.writeFile(
    mock,
    "import fs from 'node:fs/promises';fs.statfs=async()=>({bsize:4096,bavail:0})",
  );
  await start(undefined, ['--import', mock]);
  await request('/songs/upload', upload('fail'), 507);
  assert.deepEqual(await request('/imports'), []);
});
test('100-song cold start and cached summary listing', async (t) => {
  const { data, start, request } = await fixture(t);
  const contents = JSON.stringify({ ...ref, f0_ref_on_k: Array(6000).fill(ref.f0_ref_on_k[0]) });
  for (let i = 0; i < 100; i++) {
    const dir = path.join(data, 'songs', 'track' + i);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'karaoke_audio.wav'), 'test');
    await fs.writeFile(path.join(dir, 'reference.json'), contents);
  }
  const before = performance.now();
  await start();
  const started = performance.now();
  assert.equal((await request('/library')).length, 100);
  t.diagnostic(
    'Cold index ' +
      Math.round(started - before) +
      ' ms, first list ' +
      Math.round(performance.now() - started) +
      ' ms',
  );
  await fs.writeFile(path.join(data, 'songs', 'track0', 'reference.json'), 'corrupt');
  assert.equal((await request('/library')).length, 100);
});

test('the configured local library limit rolls back oversized imports', async (t) => {
  const { start, request } = await fixture(t);
  await start(undefined, [], 0.000001);
  await request('/songs/upload', upload('fail'), 507);
  assert.deepEqual(await request('/imports'), []);
});
