import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';

const tmp = path.join(os.tmpdir(), 'studio-e2e-' + crypto.randomUUID());
const tone = path.join(tmp, 'tone.wav');
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args]);
test.use({
  screenshot: process.env.PITCH_TEST_LIBRARY ? 'off' : 'only-on-failure',
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--use-file-for-fake-audio-capture=' + tone,
    ],
  },
});
let server, base;
test.beforeAll(async () => {
  await fs.mkdir(tmp);
  if (process.env.PITCH_TEST_LIBRARY) {
    execFileSync('python3', [
      '../python/library.py',
      'backup',
      process.env.PITCH_TEST_LIBRARY,
      path.join(tmp, 'copy'),
    ]);
    execFileSync('python3', [
      '../python/library.py',
      'restore',
      path.join(tmp, 'copy'),
      path.join(tmp, 'restored'),
    ]);
  }
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=8:sample_rate=48000', tone);
  for (const ext of ['webm', 'mp4']) {
    const folder = path.join(tmp, 'songs', ext);
    await fs.mkdir(folder, { recursive: true });
    const codecs =
      ext === 'webm' ? ['-c:v', 'libvpx', '-c:a', 'libopus'] : ['-c:v', 'libx264', '-c:a', 'aac'];
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'color=c=purple:s=320x180:d=6',
      '-i',
      tone,
      '-shortest',
      ...codecs,
      path.join(folder, 'karaoke.' + ext),
    );
    for (const name of ['vocals.wav', 'original_audio.wav'])
      await fs.copyFile(tone, path.join(folder, name));
    const notes = Array.from({ length: 240 }, (_, i) => ({
      t: 1 + i / 50,
      f0: 440,
      conf: 1,
    })).filter((n) => n.t < 3.1 || n.t > 3.8);
    await fs.writeFile(
      path.join(folder, 'reference.json'),
      JSON.stringify({
        duration: 6,
        fps: 50,
        key: 'A major',
        tempo: 120,
        f0_ref_on_k: notes,
        beats_k: [3.5],
        warp_T: { method: 'test', segments: [{ a: 1, b: -1, tk_end: 6 }] },
      }),
    );
  }
  const data = process.env.PITCH_TEST_LIBRARY ? path.join(tmp, 'restored') : tmp;
  server = spawn(process.execPath, ['../backend/server.js'], {
    env: { ...process.env, PORT: '0', PITCH_DATA: data },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [info] = await once(server.stdout, 'data');
  base = 'http://127.0.0.1:' + info.toString().trim().split(' ').at(-1);
});
test.afterAll(async () => {
  if (server?.kill()) await once(server, 'exit');
  await fs.rm(tmp, { recursive: true, force: true });
});
const btn = (page, name) => page.getByRole('button', { name, exact: true });
if (process.env.PITCH_TEST_LIBRARY) {
  test('restored short import, playback, performance and timing analysis', async ({ page }) => {
    test.setTimeout(180000);
    await page.goto(base);
    await btn(page, 'Sing now').click();
    await btn(page, 'Play guide').click();
    await btn(page, 'Play').click();
    await expect
      .poll(() => page.locator('audio').evaluate((a) => a.currentTime), { timeout: 20000 })
      .toBeGreaterThan(0.5);
    await btn(page, 'Pause').click();
    await btn(page, 'Start performance').click();
    await expect(page.getByText('Focus phrases')).toBeVisible({ timeout: 60000 });
    await expect(btn(page, 'Add to leaderboard')).toBeVisible();
    await page.reload();
    await btn(page, 'History').click();
    await page.locator('.take').first().click();
    await page.getByText('All phrases and timing').click();
    await btn(page, 'Analyze timing in detail').click();
    await expect(page.getByText(/aligned frames within/).first()).toBeVisible({ timeout: 60000 });
  });
}
async function open(page, ext = 'webm') {
  await page.goto(base);
  await btn(page, 'Open ' + ext).press('Enter');
  await expect(btn(page, 'Play')).toBeEnabled();
}
for (const ext of ['webm', 'mp4'])
  test(ext + ' delayed guide, pause, seek and resume', async ({ page }) => {
    // Chromium distributions without proprietary codecs still exercise WebM.
    test.skip(
      ext === 'mp4' &&
        !(await page.evaluate(() =>
          document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E, mp4a.40.2"'),
        )),
      'Browser lacks H.264/AAC',
    );
    await open(page, ext);
    await btn(page, 'Play guide').click();
    await btn(page, 'Play').click();
    const clocks = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('video,audio')].map((el) => ({
          time: el.currentTime,
          paused: el.paused,
          error: el.error?.code,
          buffered: el.buffered.length,
        })),
      );
    expect((await clocks())[1].paused).toBe(true);
    await expect
      .poll(async () => (await clocks())[1].time, { timeout: 12000, intervals: [100, 200] })
      .toBeGreaterThan(0.25);
    const [v, a] = await clocks();
    console.log(ext, v, a);
    expect(Math.abs(v.time - a.time - 1)).toBeLessThan(0.15);
    await btn(page, 'Pause').click();
    await expect.poll(async () => (await clocks())[1].paused).toBe(true);
    await page.getByLabel('Song position').fill('3.7');
    await btn(page, 'Play').click();
    await expect.poll(async () => (await clocks())[1].time).toBeGreaterThan(2.65);
  });
test('full mic take, score, history, rankings and phrase practice', async ({ page }) => {
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (options) =>
      (window.currentStream = await original(options));
  });
  await open(page);
  await btn(page, 'Start performance').press('Enter');
  await expect(btn(page, 'Finish take')).toBeVisible();
  await expect(page.getByText('Focus phrases')).toBeVisible({ timeout: 12000 });
  expect(await page.evaluate(() => window.currentStream.active)).toBe(false);
  const total = parseInt(await page.locator('.ring strong').innerText());
  console.log('Fake microphone take', total);
  expect(total).toBeGreaterThan(70);
  await page.getByLabel('Player name').fill('Singer');
  await btn(page, 'Add to leaderboard').press('Enter');
  await btn(page, 'View leaderboard').click();
  await expect(page.getByText('Singer')).toBeVisible();
  await btn(page, 'Back to results').click();
  await expect(btn(page, 'View leaderboard')).toBeVisible();
  await page.reload();
  await btn(page, 'History').click();
  await page.locator('.take').first().press('Enter');
  await page.locator('.focus').first().press('Enter');
  await btn(page, 'Practice with mic').press('Enter');
  await expect(page.locator('.big-score')).toContainText('%', { timeout: 10000 });
  await btn(page, 'Stop practice').click();
  expect(await page.evaluate(() => window.currentStream.active)).toBe(false);
  await btn(page, 'History').click();
  await expect(page.locator('.take')).toHaveCount(1);
  await page.locator('.take').first().click();
  page.once('dialog', (dialog) => dialog.accept());
  await btn(page, 'Delete this take').click();
  await expect(page.getByText('Finish a performance to see your results here.')).toBeVisible();
  await btn(page, 'Leaderboard').click();
  await expect(page.getByText(/No ranked performances/)).toBeVisible();
});
test('a pending mic prompt can be cancelled', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => new Promise(() => {});
  });
  await open(page);
  await btn(page, 'Start performance').click();
  await btn(page, 'Cancel mic setup').click();
  await page.getByRole('navigation').getByText('Library').click();
  await expect(btn(page, 'Sing now')).toBeVisible();
});
test('manual corrections and rollback', async ({ page }) => {
  await open(page);
  await btn(page, 'Edit sync').click();
  const fields = page.getByRole('spinbutton');
  for (const [i, value] of ['1', '0.5', '5', '4.5'].entries()) await fields.nth(i).fill(value);
  await btn(page, 'Save timing').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByText('Playback details').click();
  await expect(page.getByText(/manual-v1/)).toBeVisible();
  await btn(page, 'Edit sync').click();
  await page.getByText('Timing history').click();
  await btn(page, 'Restore original').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
test('mobile layout, mic denial, reduced motion, readable text', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException('Denied', 'NotAllowedError');
    };
  });
  await page.goto(base);
  await expect(btn(page, 'Sing now')).toBeVisible();
  await page.addStyleTag({ content: 'html:root{font-size:19px}' });
  const overflow = () =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await btn(page, 'Sing now').click();
  await btn(page, 'Start performance').click();
  await expect(page.getByRole('alert')).toContainText('Microphone blocked');
  expect(await overflow()).toBeLessThanOrEqual(0);
});
