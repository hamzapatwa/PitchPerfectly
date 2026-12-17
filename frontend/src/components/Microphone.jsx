import React, { useEffect, useState } from 'react';
import { Mic, MicOff } from 'lucide-react';
import { Dialog } from '../ui';

export async function listen(onFrame, onError, signal) {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new Error('Open the app on localhost or HTTPS to use a microphone.');
  const context = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
  let stream, node;
  function close() {
    signal?.removeEventListener('abort', close);
    if (node) {
      node.port.onmessage = null;
      node.disconnect();
    }
    stream?.getTracks().forEach((t) => t.stop());
    if (context.state !== 'closed') context.close().catch(() => {});
  }
  signal?.addEventListener('abort', close, { once: true });
  try {
    await context.resume();
    await context.audioWorklet.addModule('/workers/pitch-processor.js');
    signal?.throwIfAborted();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
    signal?.throwIfAborted();
    const track = stream.getAudioTracks()[0];
    const latency = Math.round(
      1000 *
        ((track.getSettings().latency || 0) +
          (context.outputLatency || 0) +
          (context.baseLatency || 0)),
    );
    node = new AudioWorkletNode(context, 'pitch-processor', { numberOfOutputs: 0 });
    track.onended = node.onprocessorerror = () => {
      close();
      onError('Microphone disconnected. Reconnect and try again.');
    };
    node.port.onmessage = ({ data }) =>
      onFrame({ ...data, age: Math.max(0, context.currentTime - data.timestamp), latency });
    context.createMediaStreamSource(stream).connect(node);
    return close;
  } catch (err) {
    close();
    throw new Error(
      err.name === 'NotAllowedError'
        ? 'Microphone blocked. Allow microphone access in your browser and retry.'
        : err.message,
    );
  }
}

export function Settings({ prefs, save, close }) {
  const [value, setValue] = useState(prefs);
  const [listening, setListening] = useState(false);
  const [frame, setFrame] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!listening) return;
    const controller = new AbortController();
    let done = false;
    const fail = (msg) => {
      if (!done) {
        setError(msg);
        setListening(false);
      }
    };
    listen(setFrame, fail, controller.signal).catch((err) => fail(err.message));
    return () => {
      done = true;
      controller.abort();
    };
  }, [listening]);
  return (
    <Dialog heading="Mic and scoring" close={close}>
      <div className="stack">
        <p>
          Use headphones to keep the backing track out of your score. We save pitch measurements,
          never microphone audio.
        </p>
        <button
          onClick={() => {
            setError('');
            setListening(!listening);
          }}
        >
          {listening ? <MicOff /> : <Mic />}
          {listening ? 'Stop test' : 'Test microphone'}
        </button>
        {listening && (
          <>
            <meter
              aria-label="Mic level"
              min={0}
              max={1}
              value={Math.min(1, (frame?.rms || 0) * 8)}
            />
            <small>
              {frame
                ? Math.round(frame.frequency) + ' Hz · ' + frame.latency + ' ms reported latency'
                : 'Waiting for microphone…'}
            </small>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <label>
          Mic delay · {value.latency == null ? 'Automatic' : value.latency + ' ms'}
          <input
            type="range"
            min="-100"
            max="500"
            step="5"
            value={value.latency ?? frame?.latency ?? 0}
            onChange={(e) => setValue({ ...value, latency: +e.target.value })}
          />
        </label>
        <small>
          Automatic uses available browser input and output delays. Increase this if you
          consistently register late. Song timing is separate.
        </small>
        <button onClick={() => setValue({ ...value, latency: null })}>Use automatic delay</button>
        <label className="check">
          <input
            type="checkbox"
            checked={value.octave}
            onChange={(e) => setValue({ ...value, octave: e.target.checked })}
          />
          Allow any octave
        </label>
        <small>
          75% pitch accuracy · 15% vocal entrances · 10% coverage. Rests are free. Missed notes
          count against your score.
        </small>
        <button className="primary" onClick={() => save(value)}>
          Save settings
        </button>
      </div>
    </Dialog>
  );
}
