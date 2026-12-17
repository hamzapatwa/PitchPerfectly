# PitchPerfectly revamp

The first goal is to let someone bring two untrimmed recordings, hear the guide on the right beat and trust the score. Keep the local React, Express, SQLite and Python stack. The biggest problems cross the boundaries between those components.

## 1. Put the song on one clock · implemented on this branch

The previous aligner stretched tracks with similar durations to match endpoints. Its other path averaged away the 12 pitch classes. It wrote a fixed quality of 0.85, empty segments and arrays on different grids. The scorer then indexed a sparse list of voiced frames by elapsed frame number. The microphone callback also captured the initial video time.

- Match the backing from the video against the separated studio accompaniment. Compare attacks and chord changes at 50 Hz. Accept a clear fixed lag after checking sections independently. Otherwise find an open-ended, monotonic path at 10 Hz and refine it locally at 50 Hz. Keep the original media intact.
- Store paired anchors and continuous segments in `warp_T`. Within a segment, studio seconds equal `a × video seconds + b`. A negative initial value delays the guide. A positive one skips a studio intro. Similarity and coverage are diagnostics, not probabilities.
- Apply the map once to target pitch during preprocessing and once to the separate guide audio during playback. Never warp the already mapped notes again. Timestamp lookup preserves rests. The manual slider applies the same fine adjustment to both.
- Use the library to add a pair, monitor progress, search, and preview the guide without enabling a mic. Old songs keep their existing timing. New uploads get separate IDs. On weak matches, the job stops with a message instead of inventing a score.

### Verification

Run from the repository root with dependencies installed.

```sh
python/.venv/bin/python -m unittest discover -s python -v
node --test frontend/src/timing.test.js
node --check backend/server.js
npm --prefix frontend run build
npm --prefix backend start
```

Open [the library](http://localhost:8080), choose **Add song** and upload an MP4 or WebM with backing audio plus an MP3 or WAV with lead vocals. Select the processed song, choose **Preview without mic**, enable **Play guide**, then play. Check a verse, a late chorus, pause/resume and a backward seek. Try headphones before adjusting the slider. The preview and a scored performance share the same player.

For a legacy track, upload the pair again under a distinct title to compare without replacing the existing reference. For a faster isolated comparison, copy the song folder to a scratch directory, then run this command with the copy's path and actual extensions. It reuses `vocals.wav` and `accompaniment.wav` and replaces generated analysis in that copy.

```sh
python/.venv/bin/python python/preprocess_full.py --song-id comparison \
  --karaoke-video "$copy/karaoke.mp4" --original-audio "$copy/original_audio.mp3" \
  --skip-separation --output-dir "$copy"
```

### Evidence and limits

- An isolated upload of an 18-second video excerpt and studio excerpt starting three seconds later returned a −3.04 s initial map. The source pair's measured offset was −0.04 s. A 42-second run with copied stems gave the same correction.
- A read-only survey of 14 local pairs of cached backing tracks returned maps for 13. This measures acceptance, not audible accuracy. The repeated stomp pattern in *We Will Rock You* did not give a reliable match. *Let It Go* matched after a one-semitone adjustment. *Dancing Queen* and *Country Roads* needed a changing offset.
- Large edits, reordered verses, sparse percussion and simultaneous transposition and tempo changes remain hard. Even a good full-song similarity can hide a wrong chorus. The matching thresholds need calibration on more recordings. In the embedded browser, MP4 and WebM clips with audio stalled at zero. The MP4 also stalled in the standalone browser player. A silent video copy advanced. Verify audible playback and real microphone timing in a desktop browser before release.

## 2. Validate sync and give singers a recovery path · next

Start with the playback stall. Compare the same H.264/AAC and VP9/Opus clips in a normal browser and the embedded preview. Record media errors, buffered ranges and the two playheads during a delayed start, a seek and a pause. Add a browser smoke test with a generated test track and no copyrighted fixtures in Git.

Build a small local benchmark with annotated intro, verse, chorus and outro beats. Include extra count-ins, hard cuts, half-beat ambiguity, unrelated recordings and tempo drift. Report timing error, false accepts and rejected pairs separately. Target median error below 50 ms and 95th percentile below 100 ms on accepted examples. Track the rejection rate alongside those numbers.

Add a two-point correction editor. Let the singer mark the same beat in both recordings near the beginning and end. Preview both anchors, save a versioned map, and allow rollback. Reuse the stems and raw pitch contour. Keep the old reference available until verification succeeds.

## 3. Make scores reproducible

Separate the pitch detector, score calculation and canvas renderer in `LiveHUD.jsx`. Use recorded frame timestamps and compensate for measured device latency independently from song sync. Weight by elapsed voiced time. Define explicit handling for rests, missed notes, octave choices, pauses and retries. Compare the current energy-heavy mix with a pitch-led model on the same performances before changing defaults.

**Exit check** — replay deterministic perfect, silent, flat, late and partial performances at multiple frame rates. Perfect singing should outrank each degraded sample. A silent singer should earn no points. Version scores so old leaderboard entries stay interpretable.

## 4. Make the product useful for practice

Use vocal breaths and beat boundaries for phrases, share those boundaries across results and refinement, and replace the placeholder on-beat percentage with a measured timing metric. Show the three phrases with the largest recoverable errors and let users jump directly to a short practice loop. Keep practice runs out of rankings.

**Exit check** — a keyboard-only user can choose a song, preview, sing, inspect an off-key phrase and retry it. Verify a narrow phone screen, large text, reduced motion and mic denial. Confirm that leaving any screen releases the mic.

## 5. Make imports and storage dependable

Replace the in-memory job tracker with a bounded worker queue, restart recovery, retry from cached stems and explicit cleanup of abandoned imports. Store summary metadata in SQLite so listing songs avoids parsing every pitch file. Add schema migrations and a backup/restore test before moving existing data. Separate local data, logs and generated builds from tracked source without deleting user files.

**Exit check** — kill the server mid-import, restart, retry and verify exactly one playable entry. Measure cold library load at 100 songs and peak memory for a five-minute upload. Test a read-only source folder and full disk.

## 6. Ship repeatably

Pin a tested Python and model dependency set. Run the synthetic sync, scorer, upload and browser tests in CI. Verify native and Docker setup from a clean checkout. Reconcile the older deployment scripts and README with the supported local workflow. Before any public hosting, add access controls, per-user storage limits, explicit data retention and a separate deployment review.

**Release gate** — complete a fresh install, import one untrimmed pair, preview, play a full scored session, reload results and restore a backup. Publish the benchmark results and known limitations alongside the release.
