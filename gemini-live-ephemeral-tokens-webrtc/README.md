# Gemini Live Interactions API — Ephemeral Tokens & Native WebRTC

Browser starter application for the **Gemini Live Interactions API** using server-minted ephemeral tokens (`auth_tokens/...`) and native **WebRTC** transport via the official `@google/genai` SDK (`>= 3.7.0`).

- [Live Interactions API Documentation](https://aistudio.google.com/docs/live-api/live-interactions)
- [Gemini Live Duplex 1 Guide](https://aistudio.google.com/docs/live-api/duplex) ([Tuning Duplex behavior](https://aistudio.google.com/docs/live-api/duplex#tuning-duplex-behavior) · [Current limitations](https://aistudio.google.com/docs/live-api/duplex#limitations))
- [Try Live API in Google AI Studio](https://aistudio.google.com/live)

> [!WARNING]
> **Continuous Capture & Always-On Notice (`gemini-live-duplex-1`)**: Do not use `gemini-live-duplex-1` in always-on applications. While connected, it continuously captures microphone audio and 1 FPS video, which can capture bystanders—always notify end users and obtain any consent required by law. Duplex 1 is duration-billed (starting at \$0.09/min audio, \$0.105/min audio+video at 1 FPS, plus thinking tokens), so always hang up cleanly via `session.complete()`.

## Supported Models

Both `gemini-live-1` and `gemini-live-duplex-1` require a **paid-tier Gemini API key** (including in Google AI Studio) and enforce concurrent active session caps of **10 / 25 / 50** across Paid Tiers 1 / 2 / 3.

| Model | Highlights |
| :--- | :--- |
| **`gemini-live-1`** | Turn-based conversational audio & video with barge-in, 70+ languages, 2,000+ preset voices (default `Fola`), discrete text turns (`session.send(text)`), `thinking_level` (`minimal`, `low`, `medium`, `high`), `output.interrupted`, and per-turn `usage_update` token deltas. |
| **`gemini-live-duplex-1`** | Full-duplex overlapping audio-visual peer model on one continuous timeline (natural backchannels and smooth barge-in). Optimized for English with preset voices (default `Fola` when `speech_config` is omitted, or pass `[{ voice: "Fola", language: "en-US" }]`). Performance, consistency, and voice quality in other languages may vary. For 70+ languages, use `gemini-live-1`. `thinking_level`: `low`, `medium` (default), `high` (`minimal` is rejected). Streaming audio + 1 FPS video only (no discrete text turns). Reports cumulative usage (`total_audio_seconds`, `total_audio_video_seconds`, thinking tokens) on `interaction.status_update` and terminal events. |

## Prerequisites

- **Node.js 20+**
- A **paid-tier Gemini API key** (`GEMINI_API_KEY`) from [Google AI Studio](https://aistudio.google.com/apikey)
- **`@google/genai >= 3.7.0`** (`google-genai >= 3.7.0` / `@google/genai >= 3.7.0` work at runtime with untyped JS objects and Python dicts; full TypeScript and typed Python Live Interactions schemas require the latest SDK release)

## Quick Start

```bash
cd gemini-live-ephemeral-tokens-webrtc

# 1. Install dependencies
npm install

# 2. Configure your paid-tier Gemini API key (never exposed to the browser)
cp .env.example .env
# Edit .env and set GEMINI_API_KEY=your_api_key_here

# 3. Run in development mode (Vite + built-in /api/session middleware)
npm run dev
```

Open [http://localhost:5173](http://localhost:5173), pick **`gemini-live-1`** or **`gemini-live-duplex-1`**, and click **Connect WebRTC**.

### Production Build & Express Server

```bash
npm run build
npm start
# Serves dist/ and POST /api/session on http://localhost:3000
```

### Alternative Backend: Zero-Dependency Go Token Server (`server-go/`)

A pure Go stdlib (`net/http`, 0 external dependencies) token server is included under [`server-go/`](./server-go/) and serves the exact same `POST /api/session` contract and shared Vite frontend:

```bash
# Option 1: Production static serving (after `npm run build`)
cd server-go
export GEMINI_API_KEY="your_api_key_here"
go run .
# Serves ../dist and POST /api/session on http://localhost:3000

# Option 2: Vite hot-reload dev proxy -> Go backend
# Terminal 1 (from server-go/):
PORT=3000 GEMINI_API_KEY="your_api_key_here" go run .
# Terminal 2 (from gemini-live-ephemeral-tokens-webrtc/):
VITE_API_PROXY=http://localhost:3000 npm run dev
```

You can also run Go unit tests (`cd server-go && go test -v ./...`), the live token smoke test (`GEMINI_LIVE_SMOKE=1 go test -run TestLiveInteractionsSessionSmoke -v -count=1 ./...`), or build a single distroless container combining the Vite build and Go binary (`docker build -f server-go/Dockerfile -t gemini-live-webrtc-go .`).

## Architecture & Key Patterns

1. **Server-Side Ephemeral Token Minting ([server/session.ts](./server/session.ts))**:
   - Uses `new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, apiVersion: "v1beta" })`.
   - Creates the live interaction with `store: false`, `api_version: "v1beta"`, `generation_config.speech_config` formatted as an array (`[{ voice, language }]`), and `{ type: "google_search" }` + async client function declarations.
   - Mints an interaction-scoped ephemeral token via `serverAi.interactions.authTokens.create(interaction.id, { api_version: "v1beta" })` and returns only `{ interactionId, authToken }` to the browser.
2. **Browser WebRTC Transport ([src/liveClient.ts](./src/liveClient.ts))**:
   - Connects directly via `InteractionWebRTCTransport({ mediaStream, audioElement })` and `clientAi.interactions.connect(interactionId, { transport, api_version: "v1beta" }, { timeout_ms: 30_000 })`.
   - Requests `{ echoCancellation: true, noiseSuppression: true, autoGainControl: true }` on `getUserMedia` and uses `session.transport.setAudioEnabled(!muted)` for RTP soft-mute (never sends `input.audio.*` over the DataChannel).
3. **Video & Screen Share ([src/videoFrameSender.ts](./src/videoFrameSender.ts))**:
   - Stopping a native WebRTC camera track stops and removes the track (`track.stop()` + `removeTrack`) instead of muting it (avoiding black-frame streaming and audio+video billing on Duplex 1).
   - Turning camera or screen share on mid-call streams 1 FPS JPEGs under 48 KiB via the `"events"` DataChannel (`{ event_type: "input.video.append", mime_type: "image/jpeg", data }`).
4. **3-Row Rolling Captions ([src/rollingCaptions.ts](./src/rollingCaptions.ts))**:
   - Tracks concurrent streams by `transcript_id` and `source` (`"user"` / `"model"`) across `output.transcript.start`, `output.transcript.delta` (dimming `interim` text), and `output.transcript.stop` with `MAX_ROWS = 3`, `SILENCE_SPLIT_MS = 900`, and `MAX_WORDS_PER_ROW = 13`.
5. **Async Client Tools ([src/tools.ts](./src/tools.ts))**:
   - Handles `function_call` events asynchronously (`get_order_status`, `set_stage_theme`, `get_local_time`) and replies with `function_result` alongside `{ type: "google_search" }`.
6. **Session Lifetime, Idle Behavior & Seamless Reconnection**:
   - In-memory Live Interactions session state lasts up to **24 hours** from creation while active, expires after **1 hour** with no connected client, and does not survive host task restarts.
   - Idle model streams suspend automatically and resume on new client input. *(If you build a direct WebSocket client for `gemini-live-duplex-1` instead of WebRTC, keep streaming audio—such as zero-PCM frames via `input.audio.append` every 100 ms–500 ms and never `input.audio.stop` while active—because stopping audio stalls full-duplex inference.)*
   - Handles `interaction.requires_reconnection` by keeping local `MediaStream` tracks alive, calling `session.detach()`, and reconnecting on the same `interactionId` with the existing unexpired `authToken`.
   - Always calls `await session.complete()` on user hang-up and safely ignores unrecognized `step.*` events.

## Project Structure

```text
gemini-live-ephemeral-tokens-webrtc/
├── index.html               # Accessible WebRTC workstation UI
├── package.json             # @google/genai ^3.7.0, Vite, TypeScript, Express
├── tsconfig.json            # Strict TypeScript config
├── vite.config.ts           # Vite dev server + POST /api/session middleware
├── server.ts                # Production Express server (dist/ + POST /api/session)
├── .env.example             # GEMINI_API_KEY template
├── shared/
│   └── tools.ts             # Shared model constraints & tool declarations
├── server/
│   └── session.ts           # Server-side interactions.create + authTokens.create (Node.js)
├── server-go/
│   ├── go.mod               # Pure Go stdlib token server (0 external dependencies)
│   ├── main.go              # Serves ../dist (SPA fallback) + POST /api/session
│   ├── session.go           # v1beta REST interactions + auth_tokens client
│   ├── session_test.go      # Unit tests + optional GEMINI_LIVE_SMOKE live test
│   └── Dockerfile           # Multi-stage Node (Vite dist/) + Go distroless image
└── src/
    ├── main.ts              # UI bindings, model switching & Duplex 1 consent gate
    ├── liveClient.ts        # InteractionWebRTCTransport client & reconnect loop
    ├── rollingCaptions.ts   # 3-row Rolling Captions state machine
    ├── videoFrameSender.ts  # 1 FPS <48 KiB JPEG DataChannel sender
    ├── tools.ts             # Async browser tool implementations
    └── styles.css           # Responsive light/dark-stage UI styles
```
