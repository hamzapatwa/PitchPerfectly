"""Offline calibration on deterministic audio with known musical landmarks."""
import json
import numpy as np
from alignment import features, align
from test_alignment import music


def evaluate():
    sr = 12000
    base = music()
    k = features(base, sr)
    labels = {'intro': 2, 'verse': 9, 'chorus': 19, 'outro': 29}
    cases = {
        'same': (base, lambda t: t),
        'count in': (np.pad(base, (sr*3, 0)), lambda t: t+3),
        'half beat': (np.pad(base, (sr//4, 0)), lambda t: t+.25),
        'cut intro': (base[sr:], lambda t: t-1),
        'unrelated': (music(11), None),
        'different arrangement': (np.concatenate([base[:8*sr], base[18*sr:]]), None)
    }
    # Stretch the gaps between attacks while retaining the chord pitches.
    drift = np.concatenate([np.pad(chunk, (0, 0 if i < 24 else 240))
                            for i, chunk in enumerate(np.split(base, 64))])
    cases['tempo change'] = (drift, lambda t: t+max(t-12, 0)*.04)
    errors, rejected, false_accepts = [], [], []
    for name, (recording, expected) in cases.items():
        try:
            m = align(k, features(recording, sr), 32)
        except ValueError:
            if expected:
                rejected.append(name)
            continue
        if not expected:
            false_accepts.append(name)
            continue
        offsets = {label: round(float(1000*(np.interp(t, m['tk'], m['tref'])-expected(t))), 2)
                   for label, t in labels.items()}
        print(name, offsets)
        errors.extend(map(abs, offsets.values()))
    print(json.dumps(dict(median_ms=float(np.median(errors)), p95_ms=float(np.percentile(errors,95)),
                          rejected_matches=rejected, false_accepts=false_accepts)))
    if rejected or false_accepts or np.median(errors)>=50 or np.percentile(errors,95)>=100:
        raise SystemExit(1)


if __name__ == '__main__':
    evaluate()
