"""Match instrumental recordings on a common clock without fixing either endpoint."""

import numpy as np
from scipy.ndimage import gaussian_filter1d, median_filter
from scipy.signal import correlate, resample_poly

FPS = 50
STRIDE = 5  # Search at 10 Hz, then refine at 50 Hz.


def features(audio, sr):
    """Pitch-class distribution and transient strength, insensitive to mix volume."""
    import librosa

    y = resample_poly(audio, 12000, sr).astype(np.float32)
    if len(y) < 3 * 12000 or not np.isfinite(y).all() or np.max(abs(y)) < 1e-6:
        raise ValueError("Sync needs at least three seconds of audible music in both tracks.")
    y /= np.max(abs(y))
    spectrum = np.abs(librosa.stft(y, n_fft=2048, hop_length=12000 // FPS))
    active = np.linalg.norm(spectrum, axis=0) > np.max(spectrum) * 0.003
    chroma = librosa.feature.chroma_stft(S=spectrum, sr=12000, n_fft=2048,
                                         tuning=0, norm=None)
    # Remove sustained colour of each mix, then compare direction, not volume.
    chroma -= chroma.mean(axis=0)
    chroma /= np.maximum(np.linalg.norm(chroma, axis=0), 1e-6)
    chroma[:, ~active] = 0
    chroma -= chroma.mean(axis=1, keepdims=True)
    chroma /= np.maximum(np.linalg.norm(chroma, axis=0), 1e-6)
    chroma[:, ~active] = 0
    flux = np.maximum(np.diff(np.log1p(spectrum), prepend=0, axis=1), 0).sum(axis=0)
    flux -= gaussian_filter1d(flux, FPS // 2)
    flux = np.clip(flux / max(flux.std(), 1e-6), -2, 3)
    return chroma.T.copy(), flux


def _path(k, r):
    """Local DTW. A match can start and stop anywhere, including after a count-in.

    Store only two score rows and one byte of traceback per cell. Skips cost
    extra and always advance both clocks, discouraging jumps to another chorus.
    """
    if len(k) * len(r) > 100_000_000:
        raise ValueError("Track pair too long for automatic sync. Use shorter recordings.")
    trace = np.zeros((len(k), len(r)), dtype=np.uint8)
    prev = older = np.zeros(len(r) + 2, dtype=np.float32)
    best = 0
    end = None
    for i, frame in enumerate(k):
        choices = np.stack((prev[1:-1], prev[:-2] - 0.75, older[1:-1] - 0.75))
        score = np.zeros_like(prev)
        score[2:] = np.maximum(0, choices.max(axis=0) + r @ frame - 0.22)
        trace[i] = np.where(score[2:] > 0, choices.argmax(axis=0) + 1, 0)
        j = score.argmax()
        if score[j] > best:
            best, end = score[j], (i, j - 2)
        older, prev = prev, score

    if end is None:
        raise ValueError("No matching music detected.")
    i, j = end
    path = []
    while i >= 0 and j >= 0 and trace[i, j]:
        path.append((i, j))
        step = trace[i, j]
        i -= 2 if step == 3 else 1
        j -= 2 if step == 2 else 1
    return np.array(path[::-1]).T * STRIDE


def _steady_match(k, r, k_flux, r_flux):
    """Look for a single offset supported by both rhythm and chord changes."""
    rhythm = correlate(r_flux, k_flux, method="fft")
    rhythm /= max(np.linalg.norm(r_flux) * np.linalg.norm(k_flux), 1e-6)
    # Evaluate all keys at the strongest rhythmic candidate. Also check the
    # unshifted harmonic peak for music with soft attacks.
    harmonic = sum(correlate(a, b, method="fft") for a, b in zip(r.T, k.T))
    harmonic /= min(len(k), len(r))
    score = 0.55 * rhythm + 0.45 * harmonic
    peak = np.argmax(score)
    shift = 0
    if rhythm.max() > 0.4:
        lag = int(rhythm.argmax()) - len(k) + 1
        left, right = k[max(0, -lag):], r[max(0, lag):]
        n = min(len(left), len(right))
        cross = left[:n].T @ right[:n] / n
        keys = [np.trace(np.roll(cross, i, axis=1)) for i in range(-6, 6)]
        if max(keys) > max(0.35, keys[6] + 0.15):
            shift = int(np.argmax(keys)) - 6
            r = np.roll(r, shift, axis=1)
            harmonic = sum(correlate(a, b, method="fft") for a, b in zip(r.T, k.T))
            harmonic /= min(len(k), len(r))
            score = 0.55 * rhythm + 0.45 * harmonic
            peak = np.argmax(score)
    distinct = score[peak] - score[abs(np.arange(len(score)) - peak) > 12].max()
    if score[peak] > 0.42 and distinct > 0.035 and harmonic[peak] > 0.2:
        lag = int(peak) - len(k) + 1
        # A strong common intro can hide tempo drift later. Verify the lag
        # independently across the song before committing to a constant rate.
        left, right = k[max(0, -lag):], r[max(0, lag):]
        n = min(len(left), len(right))
        sections = np.array_split(np.arange(n), min(6, max(1, n // (4 * FPS))))
        for i in sections:
            match = np.einsum('ij,ij->', left[i], right[i]) / len(i)
            # A cut can align the entire outro perfectly while the opening
            # matches a different verse. Look beyond the local tempo window
            # only when a section disagrees with the proposed offset.
            if match < .3 and len(i) >= 3 * FPS:
                other = sum(correlate(a, b, mode="valid", method="fft")
                            for a, b in zip(k.T, right[i].T)) / len(i)
                if other.max() > .65 and abs(other.argmax() - (i[0] + max(0, -lag))) > FPS:
                    raise ValueError("Different edits detected. Choose recordings with the same arrangement.")
            for delta in range(-FPS, FPS + 1, 5):
                if not delta:
                    continue
                local = i[(i + delta >= 0) & (i + delta < n)]
                if len(local) < len(i) / 2:
                    continue
                alternate = np.einsum('ij,ij->', left[local], right[local + delta]) / len(local)
                if alternate > match + 0.15:
                    return None
        return lag / FPS, float(np.clip(score[peak], 0, 1)), shift
    return None


def align(karaoke, reference, duration):
    """Produce continuous piecewise-linear map t_reference = a*t_video + b."""
    k, k_flux = karaoke
    r, r_flux = reference
    steady = _steady_match(k, r, k_flux, r_flux)
    if steady:
        lag, quality, shift = steady
        coverage = (min(len(k), len(r) - lag * FPS) - max(0, -lag * FPS)) / min(len(k), len(r))
        return dict(method="correlation-v1", tk=[0., duration], tref=[lag, duration + lag],
                    segments=[dict(tk_start=0., tk_end=duration, a=1., b=lag, quality=quality)],
                    quality=quality, coverage=float(coverage), semitones=shift)

    x, y = _path(gaussian_filter1d(k, 2, axis=0)[::STRIDE],
                 gaussian_filter1d(r, 2, axis=0)[::STRIDE])
    if len(x) < 20:
        raise ValueError("Too little shared music to align these tracks.")

    # Estimate local lag around the coarse path using a six-second neighbourhood.
    # Searching a fraction of a beat limits false locks on repeated drum hits.
    anchors = np.linspace(x[0], x[-1], max(2, round((x[-1] - x[0]) / (3 * FPS)) + 1))
    lag = np.interp(anchors, x, y - x)
    offsets = np.arange(-10, 11)
    for i, center in enumerate(anchors):
        idx = np.arange(max(x[0], int(center) - 150), min(x[-1], int(center) + 150))
        target = np.rint(np.interp(idx, x, y)).astype(int)[:, None] + offsets
        valid = (target >= 0) & (target < len(r))
        target = np.clip(target, 0, len(r) - 1)
        harmonic = np.einsum('ij,ikj->ik', k[idx], r[target])
        attacks = k_flux[idx, None] * r_flux[target]
        scores = ((harmonic + 0.18 * attacks) * valid).mean(axis=0)
        lag[i] += offsets[np.argmax(scores - 0.00025 * offsets**2)]

    lag = median_filter(lag, size=3, mode='nearest')
    lag = gaussian_filter1d(lag, 0.7, mode='nearest')
    t = np.unique(np.r_[0, anchors / FPS, duration])
    t = t[t <= duration]
    mapped = t + np.interp(t * FPS, anchors, lag) / FPS
    # Extend the edge offset through intros/outros. Negative and past-end
    # reference positions remain out of range instead of repeating an edge note.
    slopes = np.diff(mapped) / np.diff(t)
    if np.any((slopes < 0.75) | (slopes > 1.25)):
        raise ValueError("Tempo or arrangement changes too much for reliable sync.")

    idx = np.arange(x[0], x[-1] + 1)
    ref_idx = np.rint(np.interp(idx / FPS, t, mapped) * FPS).astype(int)
    valid = (ref_idx >= 0) & (ref_idx < len(r))
    similarity = np.einsum('ij,ij->i', k[idx[valid]], r[ref_idx[valid]])
    coverage = min(1., len(similarity) / min(len(k), len(r)))
    quality = float(np.clip(similarity.mean() * coverage, 0, 1))
    if not np.isfinite(quality) or quality < 0.22:
        raise ValueError("Weak musical match. Check that both files use the same song, key and arrangement.")
    segments = []
    positions = idx[valid] / FPS
    for i, a in enumerate(slopes):
        local = similarity[(positions >= t[i]) & (positions < t[i+1])]
        segments.append(dict(tk_start=float(t[i]), tk_end=float(t[i+1]),
                             a=float(a), b=float(mapped[i] - a * t[i]),
                             quality=float(np.clip(local.mean(), 0, 1)) if len(local) else 0.))
    return dict(method="local-dtw-v1", tk=t.tolist(), tref=mapped.tolist(),
                segments=segments, quality=quality, coverage=float(coverage))
