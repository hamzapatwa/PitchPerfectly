import { syncGuide } from '../timing.js';
import React, { useState, useEffect, useRef, useCallback } from 'react';

/**
 * Video-based karaoke player with requestVideoFrameCallback for precise timing.
 *
 * Plays MP4/WebM karaoke videos with baked-in lyrics.
 * Uses requestVideoFrameCallback for frame-accurate timing (better than timeupdate).
 * Provides timebase for LiveHUD synchronization.
 */

const VideoKaraokePlayer = ({
  songData,
  apiBase,
  onTimeUpdate,
  onStartSession,
  isSessionActive,
  onSessionToggle
}) => {
  const videoRef = useRef(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.7);
  const [videoReady, setVideoReady] = useState(false);
  const [starting, setStarting] = useState(false);
  const audioRef = useRef(null);
  const [vocalsEnabled, setVocalsEnabled] = useState(false);
  const [guideError, setGuideError] = useState('');
  const [mediaError, setMediaError] = useState('');
  const [videoOffset, setVideoOffset] = useState(0);
  const warp = songData?.reference_data?.warp_T;

  // Video source URL
  const videoSrc = songData?.karaoke_video
    ? `${apiBase}${songData.karaoke_video.startsWith('/') ? '' : '/'}${songData.karaoke_video}`
    : null;

  // Reference vocals URL (optional)
  const vocalsSrc = songData?.reference_vocals
    ? `${apiBase}${songData.reference_vocals.startsWith('/') ? '' : '/'}${songData.reference_vocals}`
    : null;

  // Exactly one callback chain, including when switching the guide or seeking.
  useEffect(() => {
    const video = videoRef.current;
    const audio = audioRef.current;
    if (!video) return;
    let frame;
    let disposed = false;
    const update = () => {
      const time = video.currentTime;
      setCurrentTime(time);
      onTimeUpdate(time + videoOffset);
      if (!audio) return;
      const playing = vocalsEnabled && !video.paused && !video.seeking && video.readyState >= 2;
      syncGuide(audio, warp, time + videoOffset, playing)?.catch(error => {
        if (!disposed && error.name !== 'AbortError') {
          setVocalsEnabled(false);
          setGuideError('Guide vocals could not play. Try enabling them again.');
        }
      });
    };
    const tick = () => {
      update();
      if (!video.paused && !video.ended) {
        frame = video.requestVideoFrameCallback?.(tick) ?? requestAnimationFrame(tick);
      }
    };
    const cancel = () => {
      if (frame == null) return;
      if (video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frame);
      else cancelAnimationFrame(frame);
      frame = null;
    };
    const start = () => {
      cancel();
      setIsPlaying(true);
      tick();
    };
    const stop = () => {
      cancel();
      setIsPlaying(false);
      audio?.pause();
    };
    video.addEventListener('playing', start);
    video.addEventListener('pause', stop);
    video.addEventListener('waiting', stop);
    // Browsers can suspend frame callbacks in a hidden or occluded tab.
    video.addEventListener('timeupdate', update);
    video.addEventListener('seeked', update);
    audio?.addEventListener('loadedmetadata', update);
    if (!video.paused) start();
    else update();
    return () => {
      disposed = true;
      cancel();
      video.removeEventListener('playing', start);
      video.removeEventListener('pause', stop);
      video.removeEventListener('waiting', stop);
      video.removeEventListener('timeupdate', update);
      video.removeEventListener('seeked', update);
      audio?.removeEventListener('loadedmetadata', update);
      audio?.pause();
    };
  }, [onTimeUpdate, vocalsEnabled, videoOffset, warp]);

  /**
   * Set video volume
   */
  useEffect(() => {
    if (videoRef.current && videoReady) {
      videoRef.current.volume = volume;
      console.log('Volume updated to:', volume);
    }
  }, [volume, videoReady]);

  /**
   * Play/Pause toggle
   */
  const togglePlayPause = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;

    try {
      if (video.paused) {
        // Ensure video is not muted
        if (video.muted) {
          console.warn('Video was muted, unmuting...');
          video.muted = false;
        }
        await video.play();
        console.log('Video play started successfully');
      } else {
        video.pause();
        console.log('Video paused');
      }
    } catch (error) {
      console.error('Video play/pause error:', error);
      alert(`Video playback error: ${error.message}`);
    }
  }, []);

  /**
   * Start/Stop session
   */
  const handleSessionToggle = async () => {
    if (!isSessionActive) {
      // Start session
      if (starting) return;
      setStarting(true);
      try {
        if (await onStartSession?.() === false) return;
      } finally {
        setStarting(false);
      }

      if (onSessionToggle) {
        onSessionToggle(true);
      }

      // Auto-play video when session starts
      if (videoRef.current && videoRef.current.paused) {
        try {
          // Ensure video is not muted before playing
          if (videoRef.current.muted) {
            console.warn('Video was muted on session start, unmuting...');
            videoRef.current.muted = false;
          }
          await videoRef.current.play();
          console.log('Auto-play started for session');
        } catch (error) {
          console.error('Auto-play failed:', error);
          alert(`Auto-play failed: ${error.message}. Please click play manually.`);
        }
      }
    } else {
      // Stop session
      if (onSessionToggle) {
        onSessionToggle(false);
      }

      // Pause video
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }

      // Pause vocals if playing
      if (audioRef.current && !audioRef.current.paused) {
        audioRef.current.pause();
      }
    }
  };

  /**
   * Format time as MM:SS
   */
  const formatTime = (seconds) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  if (!songData) {
    return (
      <div className="video-karaoke-player">
        <div className="no-song">
          <p>No song selected</p>
        </div>
      </div>
    );
  }

  return (
    <div className="video-karaoke-player">
      {/* Video Display */}
      <div className="video-container">
        <video
          ref={videoRef}
          onError={e => {
            setVideoReady(false);
            audioRef.current?.pause();
            if (isSessionActive) onSessionToggle(false);
            setMediaError(e.currentTarget.error?.code === 2
              ? 'The video stopped loading. Check the connection and reopen the song.'
              : 'This browser could not play the video. Try an MP4 encoded with H.264 and AAC.');
          }}
          onLoadedMetadata={e => {
            setDuration(e.currentTarget.duration);
            setVideoReady(true);
          }}
          onEnded={() => isSessionActive && onSessionToggle(false)}
          className="karaoke-video"
          src={videoSrc}
          crossOrigin="anonymous"
          playsInline
          preload="auto"
        >
          Your browser does not support the video tag.
        </video>

        {/* Overlay Controls (show on hover) */}
        <div className="video-overlay">
          <button
            className="play-pause-overlay"
            onClick={togglePlayPause}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? '⏸️' : '▶️'}
          </button>
        </div>
      </div>

      {/* Playback Controls */}
      <div className="playback-controls">
        {/* Progress Bar */}
        <div className="progress-section">
          <span className="time-display">{formatTime(currentTime)}</span>

          <input type="range" aria-label="Song position" min="0" max={duration}
            step="0.01" value={currentTime} style={{ flex: 1, minWidth: 0 }}
            onChange={e => { videoRef.current.currentTime = Number(e.target.value); }} />

          <span className="time-display">{formatTime(duration)}</span>
        </div>

        {/* Control Buttons */}
        <div className="control-buttons">
          <button
            className="control-btn"
            onClick={togglePlayPause}
            disabled={!videoReady}
          >
            {isPlaying ? '⏸️ PAUSE' : '▶️ PLAY'}
          </button>

          <button
            className={`control-btn ${isSessionActive ? 'active' : ''}`}
            onClick={handleSessionToggle}
            disabled={!videoReady || starting}
          >
            {isSessionActive ? '⏹️ STOP SESSION' : '🎤 START SESSION'}
          </button>

          <div className="volume-control">
            <span className="volume-icon">🔊</span>
            <input
              type="range"
              aria-label="Volume"
              min="0"
              max="1"
              step="0.01"
              value={volume}
              onChange={(e) => setVolume(parseFloat(e.target.value))}
              className="volume-slider"
            />
          </div>

          <div className="sync-control">
            <span className="sync-icon" title="Video/Vocals Sync Offset">⏱️</span>
            <span className="sync-label">{videoOffset > 0 ? '+' : ''}{videoOffset.toFixed(2)}s</span>
            <input
              type="range"
              aria-label="Fine tune sync in seconds"
              min="-3"
              max="3"
              step="0.05"
              value={videoOffset}
              onChange={(e) => setVideoOffset(parseFloat(e.target.value))}
              className="sync-slider"
            />
          </div>

          {vocalsSrc && (
            <button
              className={`control-btn ${vocalsEnabled ? 'active' : ''}`}
              onClick={() => {
                setGuideError('');
                setVocalsEnabled(enabled => !enabled);
              }}
              disabled={!videoReady}
            >
              {vocalsEnabled ? 'Mute guide' : 'Play guide'}
            </button>
          )}
        </div>

        {mediaError && <p role="alert">{mediaError}</p>}
        {guideError && <p role="alert">{guideError}</p>}
        {/* Song Info */}
        <div className="song-info">
          <h3>{songData.name || songData.song_name || songData.title || 'Untitled Song'}</h3>
          <div className="song-metadata">
            {warp?.method && <span className="metadata-item">
              Auto sync · {warp.tref[0].toFixed(2)}s at start
              {warp.semitones ? ` · ${warp.semitones} semitones` : ''}
            </span>}
            {songData.reference_data?.tempo && (
              <span className="metadata-item">
                ♩ {Math.round(songData.reference_data.tempo)} BPM
              </span>
            )}
            {songData.reference_data?.key && (
              <span className="metadata-item">
                🎹 {songData.reference_data.key}
              </span>
            )}
            {songData.reference_data?.duration && (
              <span className="metadata-item">
                ⏱️ {Math.floor(songData.reference_data.duration / 60)}:
                {String(Math.floor(songData.reference_data.duration % 60)).padStart(2, '0')}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Hidden audio element for reference vocals */}
      {vocalsSrc && (
        <audio ref={audioRef} src={vocalsSrc} crossOrigin="anonymous" />
      )}
    </div>
  );
};

export default VideoKaraokePlayer;

