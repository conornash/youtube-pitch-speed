# YouTube Pitch & Speed HQ (Personal Chrome Extension)

High-fidelity real-time speed (`0.25×–2.00×`) and key shift (`±12` semitones, `±50` cents) for YouTube.

## Why It Sounds Cleaner Than Transpose (`transpose.video`)

- **No legacy WSOLA:** Transpose's free pitch/speed engine uses SoundTouchJS (time-domain WSOLA), which introduces metallic grain-repeat echo on sustained notes and vocal/guitar smearing.
- **Dual spectral WASM engines (switchable live):**
  - **Rubber Band Library v3 (`R3 / Finer`, default):** Multi-resolution 3-band phase vocoder with stereo phase-locking (`ChannelsTogether`), `0.03–0.22` cents measured pitch accuracy, crisp transients, and `~53 ms` latency.
  - **Signalsmith Stretch 1.3.2 (`presetDefault`):** Frequency-domain stretcher with `46–51 dB` tonal SNR and `0.01–0.33` semitone formant tracking (~`120 ms` latency).
- **One-pass rule (zero double-stretching):** Sets `<video>.preservesPitch = false` and `<video>.playbackRate = speed` so Chrome performs a plain resample with zero WSOLA artifacts, then runs a single spectral pass at pitch ratio `2^(semitones/12) / speed` with exact formant-scale calibration (`1 / targetPitchRatio` for R3; `-12·log2(speed)` with compensation for Signalsmith).
- **Direct float32 PCM tap:** Connects directly to YouTube's `<video>` via `MediaElementAudioSourceNode` at native hardware sample rate (`48 kHz`), avoiding `tabCapture` WebRTC/MediaStream resampling and keeping `0 ms` bit-exact dry bypass when inactive.
- **Transparent lookahead peak limiter (`-0.3 dBFS`, `5 ms` lookahead):** Catches phase-vocoder inter-harmonic peak overshoots (`+1` to `+3 dBFS`) without digital clipping while staying at unity gain (`1.0`) below ceiling.

## Build & Install (Unpacked in Chrome)

```bash
npm install
npm run build
npm test
npm run bench
```

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select `~/Documents/youtube-pitch-speed/dist`.
4. Open (or refresh) any `https://www.youtube.com/watch?v=...` video and click the toolbar icon.

## Optional Keyboard Shortcuts

Assign global hotkeys at `chrome://extensions/shortcuts` (pitch ±1 st, speed ±5%, toggle bypass). When the popup is open, `↑`/`↓` adjusts key, `[`/`]` adjusts speed, and `0` resets.
