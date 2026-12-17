import unittest
import numpy as np
from alignment import align, features, FPS


def music(seed=1, seconds=32):
    """Deterministic changes of chord, rhythm and timbre with pitched attacks."""
    rng = np.random.default_rng(seed)
    sr = 12000
    audio = np.zeros(sr * seconds, dtype=np.float32)
    for beat in range(2 * seconds):
        t = np.arange(sr // 2) / sr
        key = rng.integers(0, 24)
        chord = sum(np.sin(2 * np.pi * t * 130.81 * 2 ** ((key + n) / 12)) for n in [0, 4, 7])
        audio[beat * len(t):(beat + 1) * len(t)] = chord * np.exp(-t * rng.uniform(3, 10))
    return audio


class SyncTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.audio = music()
        cls.k = features(cls.audio, 12000)

    def test_recordings_with_different_intros(self):
        for delay in [0., 1.76, -2.12, 6.34]:
            with self.subTest(delay=delay):
                samples = round(abs(delay) * 12000)
                r = np.pad(self.audio, (samples, 0)) if delay >= 0 else self.audio[samples:]
                # Keep the same duration for small offsets to exercise the old shortcut.
                if abs(delay) < 3:
                    r = np.pad(r[:len(self.audio)], (0, max(0, len(self.audio) - len(r))))
                mapping = align(self.k, features(r, 12000), 32.)
                np.testing.assert_allclose(np.subtract(mapping['tref'], mapping['tk']), delay, atol=0.04)

    def test_tempo_change(self):
        # Same chords, with the second half played progressively later.
        times = np.arange(len(self.k[0])) / FPS
        target = times + 1.1 + np.maximum(0, times - 12) * 0.04
        idx = np.interp(np.arange(0, target[-1], 1/FPS), target, np.arange(len(times)))
        r = tuple(f[np.rint(idx).astype(int)] for f in self.k)
        m = align(self.k, r, 32.)
        self.assertEqual(m['method'], 'local-dtw-v1')
        self.assertTrue(np.all(np.diff(m['tref']) > 0))
        self.assertEqual(len(m['tk']), len(m['tref']))
        self.assertEqual(len(m['segments']), len(m['tk']) - 1)
        error = np.interp(times, m['tk'], m['tref']) - target
        self.assertLess(np.percentile(abs(error), 95), 0.1)

    def test_transposed_reference(self):
        chroma, flux = self.k
        m = align(self.k, (np.roll(chroma, 2, axis=1), flux), 32.)
        self.assertEqual(m['semitones'], -2)

    def test_no_shared_music(self):
        with self.assertRaises(ValueError):
            features(np.zeros(120000), 12000)
        with self.assertRaises(ValueError):
            align(self.k, features(music(5), 12000), 32.)

    def test_voiced_frames_and_rests(self):
        from preprocess_full import warp_pitch_to_karaoke
        warp = dict(tk=[0, .12], tref=[-.02, .10])
        _, pitch, _ = warp_pitch_to_karaoke(np.arange(4) / FPS, np.array([440, 0, 330, 220]),
                                             np.ones(4), warp, .12)
        np.testing.assert_equal(pitch, [0, 440, 0, 330, 220, 0])

    def test_refinement_uses_recorded_frequencies_and_voiced_indices(self):
        from refine_results import refine_results
        ref = dict(phrases_k=[dict(id=1, start=0., end=2.1)],
                   f0_ref_on_k=[dict(t=t, f0=f) for t, f in enumerate([220, 330, 440])])
        performance = dict(timestamps=[0, .5, 1., 2.], frequencies=[220, 0, 330, 440])
        result = refine_results(ref, performance)
        self.assertEqual(result['overall']['accuracy'], 1.)
        self.assertAlmostEqual(result['phrases'][0]['timing_offset'], 0.)

    def test_smoothing_does_not_cross_breaths(self):
        from preprocess_full import smooth_pitch
        notes = np.r_[np.full(15, 220.), np.zeros(12), np.full(16, 440.)]
        np.testing.assert_allclose(smooth_pitch(notes, (notes>0).astype(float)), notes)
