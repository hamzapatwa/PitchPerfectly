/**
 * AudioWorklet processor with pitch detection and energy analysis.
 *
 * This processor handles:
 * 1. Microphone input capture
 * 2. Real-time pitch estimation (YIN algorithm)
 * 3. RMS level for gating
 */

class PitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    // Pitch detection settings
    this.bufferSize = 2048;
    this.buffer = new Float32Array(this.bufferSize);
    this.bufferIndex = 0;

    // YIN algorithm parameters
    this.yinThreshold = 0.15;
    this.minFreq = 65; // C2
    this.maxFreq = 1000; // ~C6

    this.yinBuffer = new Float32Array(this.bufferSize / 2);
  }

  /**
   * YIN pitch detection algorithm
   * Fast and accurate fundamental frequency estimation.
   */
  estimatePitch(buffer, sampleRate) {
    const bufferSize = buffer.length;
    const halfBufferSize = Math.floor(bufferSize / 2);

    // Calculate autocorrelation difference function
    const yinBuffer = this.yinBuffer;

    // Difference function
    for (let tau = 0; tau < halfBufferSize; tau++) {
      let sum = 0;
      for (let i = 0; i < halfBufferSize; i++) {
        const delta = buffer[i] - buffer[i + tau];
        sum += delta * delta;
      }
      yinBuffer[tau] = sum;
    }

    // Cumulative mean normalized difference
    yinBuffer[0] = 1;
    let runningSum = 0;

    for (let tau = 1; tau < halfBufferSize; tau++) {
      runningSum += yinBuffer[tau];
      yinBuffer[tau] = runningSum ? (yinBuffer[tau] * tau) / runningSum : 1;
    }

    // Find absolute threshold
    const minTau = Math.floor(sampleRate / this.maxFreq);
    const maxTau = Math.floor(sampleRate / this.minFreq);

    let tau = minTau;
    let bestTau = -1;

    // Search for first valley below threshold
    while (tau < maxTau) {
      if (yinBuffer[tau] < this.yinThreshold) {
        // Find local minimum
        while (tau + 1 < maxTau && yinBuffer[tau + 1] < yinBuffer[tau]) {
          tau++;
        }
        bestTau = tau;
        break;
      }
      tau++;
    }

    if (bestTau === -1) {
      // No clear pitch found
      return { frequency: 0, confidence: 0 };
    }

    // Parabolic interpolation for sub-sample accuracy
    let betterTau = bestTau;
    if (bestTau > 0 && bestTau < halfBufferSize - 1) {
      const s0 = yinBuffer[bestTau - 1];
      const s1 = yinBuffer[bestTau];
      const s2 = yinBuffer[bestTau + 1];
      betterTau = bestTau + (s2 - s0) / (2 * (2 * s1 - s2 - s0));
    }

    const frequency = sampleRate / betterTau;
    const confidence = 1 - yinBuffer[bestTau];

    return { frequency, confidence };
  }

  /**
   * Calculate RMS energy
   */
  calculateRMS(buffer) {
    let sum = 0;
    for (let i = 0; i < buffer.length; i++) {
      sum += buffer[i] * buffer[i];
    }
    return Math.sqrt(sum / buffer.length);
  }

  /**
   * Process audio samples
   */
  process(inputs, outputs, parameters) {
    const micInput = inputs[0];

    if (!micInput || micInput.length === 0) {
      return true;
    }

    const micChannel = micInput[0];

    // Process each sample
    for (let i = 0; i < micChannel.length; i++) {
      const micSample = micChannel[i];

      // Add to pitch detection buffer
      this.buffer[this.bufferIndex] = micSample;
      this.bufferIndex++;

      // Process when buffer is full
      if (this.bufferIndex >= this.bufferSize) {
        this.bufferIndex = 0;
        // Calculate pitch
        const pitchResult = this.estimatePitch(this.buffer, sampleRate);

        // Send data to main thread
        this.port.postMessage({
          type: 'audio-data',
          frequency: pitchResult.frequency,
          confidence: pitchResult.confidence,
          rms: this.calculateRMS(this.buffer),
          timestamp: currentTime + (i + 1 - this.bufferSize / 2) / sampleRate,
        });
      }
    }

    return true;
  }
}

registerProcessor('pitch-processor', PitchProcessor);
