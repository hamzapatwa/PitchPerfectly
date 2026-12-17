#!/usr/bin/env python3
"""
Comprehensive offline preprocessing pipeline for karaoke video + original audio.

This script:
1. Extracts audio from karaoke video (instrumental with baked-in lyrics)
2. Separates vocals from original studio track (Demucs v4 with MPS)
3. Matches backing tracks using rhythm, harmony and local DTW
4. Extracts pitch contour with torch-crepe (MPS-optimized)
5. Warps reference pitch to karaoke timeline
6. Creates note bins and phrase segmentation
7. Generates comprehensive reference.json for runtime scoring

Usage:
    python preprocess_full.py \
        --song-id "my-song-123" \
        --karaoke-video /path/to/karaoke.mp4 \
        --original-audio /path/to/original.wav \
        --output-dir /songs/my-song-123 \
        --device mps
"""

import argparse
import json
import os
import sys
import warnings
import numpy as np
import torch
import torchcrepe
import librosa
import soundfile as sf
from scipy.ndimage import median_filter
from alignment import align, features

warnings.filterwarnings('ignore')


class PreprocessorConfig:
    """Configuration for preprocessing pipeline."""

    # Audio settings
    SAMPLE_RATE = 48000  # 48kHz for low-latency real-time processing
    HOP_LENGTH = 960     # Exactly 20 ms at both 48 kHz and CREPE’s 16 kHz

    # CREPE settings
    CREPE_MODEL = 'full'  # 'tiny', 'small', 'medium', 'large', 'full'
    CREPE_STEP_SIZE = 20  # 20ms for real-time compatibility

    # Note detection
    NOTE_TOLERANCE_CENTS = 40  # Tolerance for note bins
    MIN_NOTE_DURATION = 0.2    # Minimum note duration in seconds

    # Pitch confidence threshold
    PITCH_CONF_THRESHOLD = 0.3

    # Reference FPS (for dense array outputs)
    REF_FPS = 50  # 50 Hz = 20ms resolution


def extract_audio_from_video(video_path, output_path, sr=48000):
    """Extract audio from video file using av library."""
    import av

    print(f"📹 Extracting audio from video: {video_path}")

    container = av.open(video_path)
    if not container.streams.audio:
        container.close()
        raise ValueError("The karaoke video needs an audio track.")
    # Preserve delayed audio relative to the browser's media timeline.
    stream = container.streams.audio[0]
    audio_start = float((stream.start_time or 0) * stream.time_base)
    delay = round((audio_start - (container.start_time or 0) / av.time_base) * sr)

    # Resample to target sample rate
    resampler = av.audio.resampler.AudioResampler(
        format='s16',
        layout='mono',
        rate=sr
    )

    audio_data = []

    try:
        for frame in container.decode(audio=0):
            audio_data.extend(f.to_ndarray() for f in resampler.resample(frame))
        audio_data.extend(f.to_ndarray() for f in resampler.resample(None))
    finally:
        container.close()
    if not audio_data:
        raise ValueError("No audio could be decoded from the karaoke video.")
    audio = np.concatenate(audio_data, axis=1).flatten().astype(np.float32) / 32768
    if delay > 0:
        audio = np.pad(audio, (delay, 0))
    elif delay < 0:
        audio = audio[-delay:]

    sf.write(output_path, audio, sr)
    print(f"✅ Saved audio: {output_path}")

    return output_path


def separate_vocals(audio_path, output_dir, device='mps'):
    """Separate vocals using Demucs v4 with MPS."""
    from separate import separate_with_demucs

    print(f"🎤 Separating vocals from: {audio_path}")

    vocals_path, accompaniment_path = separate_with_demucs(
        audio_path,
        output_dir,
        device=device,
        model_name='htdemucs_ft'
    )

    return vocals_path, accompaniment_path


def extract_pitch_torchcrepe(audio, sr, device='mps', model='full', hop_length=PreprocessorConfig.HOP_LENGTH):
    """
    Extract pitch using torch-crepe (MPS-optimized).

    Returns:
        - times: Time array
        - f0: Fundamental frequency in Hz
        - confidence: Pitch confidence
    """
    print(f"🎵 Extracting pitch with torch-crepe (device: {device})...")

    # Process audio in chunks to avoid memory issues
    chunk_length = 30 * sr  # 30 seconds per chunk
    all_times = []

    all_pitches = []
    all_periodicities = []

    torch_device = torch.device(device)

    for start_idx in range(0, len(audio), chunk_length):
        end_idx = min(start_idx + chunk_length, len(audio))
        chunk = audio[start_idx:end_idx]

        # Convert chunk to torch tensor
        audio_tensor = torch.tensor(chunk, dtype=torch.float32).unsqueeze(0)
        audio_tensor = audio_tensor.to(torch_device)

        # Predict pitch for this chunk
        with torch.no_grad():
            pitch, periodicity = torchcrepe.predict(
                audio_tensor,
                sr,
                hop_length=hop_length,
                fmin=50,
                fmax=1000,
                model=model,
                decoder=torchcrepe.decode.viterbi,
                device=torch_device,
                batch_size=256,
                return_periodicity=True
            )

        # CREPE pads the final frame. Never count a chunk boundary twice.
        offsets = np.arange(pitch.numel()) * hop_length
        inside = offsets < len(chunk)
        all_times.append((start_idx + offsets[inside]) / sr)
        all_pitches.append(pitch.cpu().numpy().flatten()[inside])
        all_periodicities.append(periodicity.cpu().numpy().flatten()[inside])

        print(f"  Processed chunk {start_idx//sr:.1f}s - {end_idx//sr:.1f}s")

    # Concatenate all chunks
    pitch = np.concatenate(all_pitches)
    confidence = np.concatenate(all_periodicities)

    times = np.concatenate(all_times)

    # Filter low confidence
    pitch[confidence < PreprocessorConfig.PITCH_CONF_THRESHOLD] = 0

    # Smooth pitch contour
    pitch = smooth_pitch(pitch, confidence)

    print(f"✅ Extracted {len(pitch)} pitch frames")

    return times, pitch, confidence


def smooth_pitch(f0, confidence, window_size=5):
    """Smooth pitch contour while preserving musical structure."""
    f0_smooth = f0.copy()

    # Only smooth voiced regions
    voiced = (confidence > PreprocessorConfig.PITCH_CONF_THRESHOLD) & (f0 > 0)

    if np.sum(voiced) < window_size:
        return f0_smooth

    # Filter each continuous note run independently. Joining all voiced
    # frames makes the next phrase bend the pitch before a breath.
    from scipy.signal import savgol_filter
    edges = np.flatnonzero(np.diff(np.r_[False, voiced, False]))
    for start, stop in edges.reshape(-1, 2):
        if stop-start < window_size:
            continue
        run = median_filter(f0[start:stop], size=window_size)
        if len(run) >= 11:
            run = savgol_filter(run, window_length=11, polyorder=3)
        f0_smooth[start:stop] = np.clip(run, 50, 1000)

    return f0_smooth


def warp_pitch_to_karaoke(times_ref, f0_ref, conf_ref, warp, duration_k):
    """Sample nearest pitch frames without interpolating across vocal rests."""
    grid = np.arange(0, duration_k, 1 / PreprocessorConfig.REF_FPS)
    times = np.interp(grid, warp['tk'], warp['tref'])
    valid = (times >= -1e-9) & (times <= times_ref[-1] + 1e-9)
    midpoints = (times_ref[:-1] + times_ref[1:]) / 2
    idx = np.searchsorted(midpoints, times)
    return grid, np.where(valid, f0_ref[idx], 0.), np.where(valid, conf_ref[idx], 0.)


def create_note_bins(times, f0, confidence, tolerance_cents=40):
    """
    Segment pitch contour into note bins with median f0 and tolerance.

    Note bins are used for discrete note scoring in real-time.
    """
    print("🎼 Creating note bins...")

    note_bins = []

    # Find voiced segments
    voiced = (f0 > 0) & (confidence > PreprocessorConfig.PITCH_CONF_THRESHOLD)

    # Segment into continuous regions
    segments = []
    in_segment = False
    start_idx = 0

    for i in range(len(voiced)):
        if voiced[i] and not in_segment:
            start_idx = i
            in_segment = True
        elif not voiced[i] and in_segment:
            segments.append((start_idx, i))
            in_segment = False

    if in_segment:
        segments.append((start_idx, len(voiced)))

    # Create note bins from segments
    for start_idx, end_idx in segments:
        duration = times[end_idx-1] - times[start_idx]

        if duration < PreprocessorConfig.MIN_NOTE_DURATION:
            continue

        # Median pitch for this segment
        segment_f0 = f0[start_idx:end_idx]
        segment_f0_voiced = segment_f0[segment_f0 > 0]

        if len(segment_f0_voiced) == 0:
            continue

        median_f0 = np.median(segment_f0_voiced)

        note_bins.append({
            'start': float(times[start_idx]),
            'end': float(times[end_idx-1]),
            'f0': float(median_f0),
            'tol_cents': tolerance_cents
        })

    print(f"✅ Created {len(note_bins)} note bins")

    return note_bins


def detect_beats_and_downbeats(audio, sr, hop_length=1024):
    """Extract beats and downbeats for rhythm scoring."""
    print("🥁 Detecting beats and downbeats...")

    # Beat tracking
    tempo, beat_frames = librosa.beat.beat_track(
        y=audio,
        sr=sr,
        hop_length=hop_length,
        trim=False
    )

    beats = librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop_length)

    # Estimate downbeats (every 4th beat typically)
    # This is a simplification; more sophisticated methods can be used
    downbeats = beats[::4]

    print(f"✅ Found {len(beats)} beats, {len(downbeats)} downbeats")
    tempo = np.asarray(tempo).item()
    print(f"   Tempo: {tempo:.1f} BPM")

    return beats.tolist(), downbeats.tolist(), float(tempo)


def detect_phrases(audio, sr, beats, hop_length=1024):
    """Detect musical phrases using onset strength and structure."""
    print("📝 Detecting phrases...")

    # Onset strength envelope
    onset_env = librosa.onset.onset_strength(
        y=audio,
        sr=sr,
        hop_length=hop_length,
        aggregate=np.median
    )

    # Detect onsets
    onsets = librosa.onset.onset_detect(
        onset_envelope=onset_env,
        sr=sr,
        hop_length=hop_length,
        units='time',
        delta=0.3,
        wait=2.0  # Minimum 2 seconds between phrase boundaries
    )

    # Create phrases from onsets
    phrases = []

    for i in range(len(onsets) - 1):
        start = onsets[i]
        end = onsets[i + 1]

        if end - start > 2.0:  # Minimum phrase length
            phrases.append({
                'id': i + 1,
                'start': float(start),
                'end': float(end)
            })

    # Add final phrase
    if len(onsets) > 0:
        duration = len(audio) / sr
        if duration - onsets[-1] > 2.0:
            phrases.append({
                'id': len(phrases) + 1,
                'start': float(onsets[-1]),
                'end': float(duration)
            })

    print(f"✅ Detected {len(phrases)} phrases")

    return phrases


def calculate_loudness_profile(audio, sr, hop_length=1024):
    """Calculate LUFS-style loudness profile for energy scoring."""
    print("📊 Calculating loudness profile...")

    # RMS energy
    rms = librosa.feature.rms(y=audio, hop_length=hop_length)[0]

    # Convert to dB
    rms_db = librosa.amplitude_to_db(rms, ref=np.max)

    # Create time array
    times = librosa.frames_to_time(np.arange(len(rms_db)), sr=sr, hop_length=hop_length)

    # Smooth
    from scipy.signal import savgol_filter
    rms_smooth = savgol_filter(rms_db, window_length=21, polyorder=3)

    # Create loudness profile
    loudness = [
        {'t': float(t), 'LUFS': float(lufs)}
        for t, lufs in zip(times, rms_smooth)
    ]

    print(f"✅ Calculated loudness profile: {len(loudness)} frames")

    return loudness


def detect_key(audio, sr):
    """Detect musical key using chroma features."""
    print("🎹 Detecting musical key...")

    # Extract chroma
    chroma = librosa.feature.chroma_cqt(y=audio, sr=sr)
    chroma_mean = np.mean(chroma, axis=1)

    # Krumhansl-Schmuckler key profiles
    major_profile = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
    minor_profile = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

    major_profile /= np.sum(major_profile)
    minor_profile /= np.sum(minor_profile)

    # Test all keys
    correlations = []
    for shift in range(12):
        chroma_shifted = np.roll(chroma_mean, shift)

        major_corr = np.corrcoef(chroma_shifted, major_profile)[0, 1]
        minor_corr = np.corrcoef(chroma_shifted, minor_profile)[0, 1]

        correlations.append(('major', shift, major_corr))
        correlations.append(('minor', shift, minor_corr))

    # Find best match
    best = max(correlations, key=lambda x: x[2])
    mode, shift, confidence = best

    key_names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
    key = f"{key_names[-shift % 12]} {mode}"

    print(f"✅ Detected key: {key} (confidence: {confidence:.2f})")

    return key


def build_reference_json(
    song_id,
    karaoke_audio,
    vocals_ref,
    warp,
    sr,
    device='mps'
):
    """Build comprehensive reference.json for runtime scoring."""

    print("\n" + "="*60)
    print("Building reference.json")
    print("="*60)

    duration_k = len(karaoke_audio) / sr

    # Extract pitch from reference vocals
    times_ref, f0_ref, conf_ref = extract_pitch_torchcrepe(
        vocals_ref,
        sr,
        device=device,
        hop_length=PreprocessorConfig.HOP_LENGTH
    )

    f0_ref *= 2 ** (warp.get("semitones", 0) / 12)

    # Warp reference pitch to karaoke timeline
    times_k, f0_warped, conf_warped = warp_pitch_to_karaoke(
        times_ref,
        f0_ref,
        conf_ref,
        warp,
        duration_k
    )

    # Create note bins
    note_bins = create_note_bins(
        times_k,
        f0_warped,
        conf_warped,
        tolerance_cents=PreprocessorConfig.NOTE_TOLERANCE_CENTS
    )

    # Detect beats and downbeats on karaoke audio
    beats_k, downbeats_k, tempo = detect_beats_and_downbeats(
        karaoke_audio,
        sr,
        hop_length=PreprocessorConfig.HOP_LENGTH
    )

    # Detect phrases on karaoke audio
    phrases_k = detect_phrases(
        karaoke_audio,
        sr,
        beats_k,
        hop_length=PreprocessorConfig.HOP_LENGTH
    )

    # Calculate loudness profile from reference vocals
    loudness_ref = calculate_loudness_profile(
        vocals_ref,
        sr,
        hop_length=PreprocessorConfig.HOP_LENGTH
    )

    # Detect key
    key = detect_key(karaoke_audio, sr)

    # Build reference JSON
    reference = {
        'version': '2.0',
        'song_id': song_id,
        'fps': PreprocessorConfig.REF_FPS,
        'duration': float(duration_k),
        'sample_rate': sr,
        'hop_length': PreprocessorConfig.HOP_LENGTH,

        # Karaoke timeline features
        'beats_k': beats_k,
        'downbeats_k': downbeats_k,
        'tempo': tempo,
        'phrases_k': phrases_k,
        'key': key,

        # Alignment mapping
        'warp_T': warp,
        'studio_pitch': [
            {'t': float(t), 'f0': float(hz), 'conf': float(conf)}
            for t, hz, conf in zip(times_ref, f0_ref, conf_ref) if hz > 0
        ],

        # Warped reference pitch on karaoke timeline
        'f0_ref_on_k': [
            {'t': float(t), 'f0': float(f0), 'conf': float(conf)}
            for t, f0, conf in zip(times_k, f0_warped, conf_warped)
            if f0 > 0  # Only include voiced frames
        ],

        # Note bins for discrete scoring
        'note_bins': note_bins,

        # Loudness reference
        'loudness_ref': loudness_ref,

        # Configuration
        'config': {
            'pitch_conf_threshold': PreprocessorConfig.PITCH_CONF_THRESHOLD,
            'note_tolerance_cents': PreprocessorConfig.NOTE_TOLERANCE_CENTS,
            'min_note_duration': PreprocessorConfig.MIN_NOTE_DURATION
        }
    }

    return reference


def main():
    parser = argparse.ArgumentParser(
        description='Comprehensive karaoke preprocessing pipeline'
    )
    parser.add_argument('--song-id', required=True, help='Song ID')
    parser.add_argument('--karaoke-video', required=True, help='Path to karaoke video (MP4/WebM)')
    parser.add_argument('--original-audio', required=True, help='Path to original studio audio')
    parser.add_argument('--output-dir', required=True, help='Output directory for song assets')
    parser.add_argument('--device', default='auto', choices=['auto', 'mps', 'cuda', 'cpu'])
    parser.add_argument('--skip-separation', action='store_true', help='Skip vocal separation (use existing)')

    parser.add_argument('--anchors', type=json.loads, help='Two matched video and studio times')
    args = parser.parse_args()

    # Create output directory
    os.makedirs(args.output_dir, exist_ok=True)

    # Determine device
    if args.device == 'auto':
        if torch.backends.mps.is_available():
            device = 'mps'
        elif torch.cuda.is_available():
            device = 'cuda'
        else:
            device = 'cpu'
    else:
        device = args.device

    print(f"\n{'='*60}")
    print(f"Karaoke Preprocessing Pipeline")
    print(f"{'='*60}")
    print(f"Song ID: {args.song_id}")
    print(f"Device: {device}")
    print(f"{'='*60}\n")

    sr = PreprocessorConfig.SAMPLE_RATE

    # Step 1: Extract karaoke audio from video
    karaoke_audio_path = os.path.join(args.output_dir, 'karaoke_audio.wav')

    print("Progress 5%")
    if os.path.abspath(args.karaoke_video) != os.path.abspath(karaoke_audio_path):
        extract_audio_from_video(args.karaoke_video, karaoke_audio_path, sr=sr)

    # Load karaoke audio
    karaoke_audio, _ = librosa.load(karaoke_audio_path, sr=sr, mono=True)

    # Step 2: Separate vocals from original
    vocals_path = os.path.join(args.output_dir, 'vocals.wav')
    accompaniment_path = os.path.join(args.output_dir, 'accompaniment.wav')

    print("Progress 10%")
    marker = os.path.join(args.output_dir, 'stems.ready')
    if not args.skip_separation:
        if os.path.exists(marker):
            os.unlink(marker)
        vocals_path, accompaniment_path = separate_vocals(
            args.original_audio,
            args.output_dir,
            device=device
        )
        with open(marker, 'w') as ready:
            ready.write('htdemucs_ft')
    else:
        print(f"✅ Using existing vocals: {vocals_path}")

    # Load vocals and accompaniment
    vocals_ref, _ = librosa.load(vocals_path, sr=sr, mono=True)
    accompaniment_ref, _ = librosa.load(accompaniment_path, sr=sr, mono=True)

    print("Progress 60%")
    duration = len(karaoke_audio) / sr
    if args.anchors:
        first, last = args.anchors
        distance = last['video'] - first['video']
        if distance < 2 or last['video'] > duration + .1 or last['studio'] > len(vocals_ref) / sr + .1:
            raise ValueError("Choose two beats inside both tracks.")
        a = (last['studio'] - first['studio']) / distance
        if not .75 <= a <= 1.25:
            raise ValueError("Select matching beats with similar tempos.")
        b = first['studio'] - a * first['video']
        warp = dict(method='manual-v1', points=args.anchors, tk=[0, duration], tref=[b, a*duration+b],
                    segments=[dict(tk_start=0, tk_end=duration, a=a, b=b, quality=0)], quality=0)
    else:
        warp = align(features(karaoke_audio, sr), features(accompaniment_ref, sr), duration)
        print(f"Matched {warp['coverage']:.0%} of the shorter track")
    if warp.get('semitones'):
        guide = librosa.effects.pitch_shift(vocals_ref, sr=sr, n_steps=warp['semitones'])
        sf.write(os.path.join(args.output_dir, 'guide.wav'), guide, sr)
    print("Progress 70%")
    reference = build_reference_json(
        args.song_id, karaoke_audio, vocals_ref, warp, sr, device=device
    )
    print("Progress 95%")

    # Save reference JSON
    reference_path = os.path.join(args.output_dir, 'reference.json')
    with open(reference_path + '.tmp', 'w') as f:
        json.dump(reference, f, allow_nan=False)
    os.replace(reference_path + '.tmp', reference_path)

    print(f"\n{'='*60}")
    print(f"✅ Preprocessing complete!")
    print(f"{'='*60}")
    print(f"Reference: {reference_path}")
    print(f"Duration: {reference['duration']:.2f}s")
    print(f"Tempo: {reference['tempo']:.1f} BPM")
    print(f"Key: {reference['key']}")
    print(f"Beats: {len(reference['beats_k'])}")
    print(f"Phrases: {len(reference['phrases_k'])}")
    print(f"Note bins: {len(reference['note_bins'])}")
    print(f"Alignment quality: {reference['warp_T']['quality']:.3f}")
    print(f"{'='*60}\n")

    return 0


if __name__ == '__main__':
    sys.exit(main())

