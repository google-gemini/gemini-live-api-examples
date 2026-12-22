# Gemini Live Interactions API — Ephemeral Tokens & Native WebRTC (Go)

Zero-dependency Go + zero-build Vanilla JS starter application for the **Gemini Live Interactions API** (`v1beta`), using server-minted ephemeral tokens (`auth_tokens/...`) and native browser `RTCPeerConnection` transport.

- [Live Interactions API Documentation](https://aistudio.google.com/docs/live-api/live-interactions)
- [Gemini Live Duplex 1 Guide](https://aistudio.google.com/docs/live-api/duplex) ([Tuning Duplex behavior](https://aistudio.google.com/docs/live-api/duplex#tuning-duplex-behavior) · [Current limitations](https://aistudio.google.com/docs/live-api/duplex#limitations))
- [Try Live API in Google AI Studio](https://aistudio.google.com/live)

> [!WARNING]
> **Continuous Capture & Always-On Notice (`gemini-live-duplex-1`)**: Do not use `gemini-live-duplex-1` in always-on applications. While connected, it continuously captures microphone audio and 1 FPS video, which can capture bystanders—always notify end users and obtain any consent required by law. Duplex 1 is duration-billed (starting at \$0.09/min audio, \$0.105/min audio+video at 1 FPS, plus thinking tokens), so always hang up cleanly via `interaction.complete`.

## Highlights

- **Pure Go stdlib backend (`net/http` + `embed`)**: Zero external Go dependencies and zero Node/Vite build step—compiles into a single static binary serving both `POST /api/session` and the embedded frontend.
- **Direct `v1beta` REST ephemeral token minting ([session.go](./session.go))**: Creates `store: false` Live Interactions (`POST /v1beta/interactions`) and mints short-lived interaction-scoped tokens (`POST /v1beta/interactions/{id}/auth_tokens`) while keeping `GEMINI_API_KEY` on the server.
- **Native Browser `RTCPeerConnection` ([frontend/webrtc-client.js](./frontend/webrtc-client.js))**:
  - Supports both **`gemini-live-1`** (turn-based, 70+ languages, discrete text turns) and **`gemini-live-duplex-1`** (full-duplex audio-visual peer, consent gate).
  - Handles Google `:webrtc`'s **dual `"events"` DataChannels** (client-opened outbound channel + server-opened inbound UTF-8 binary channel) and batched `{"events": [...]}` envelopes.
  - Normalizes `:webrtc` SDP answers (strips `ssltcp` candidates and synthesizes missing ICE foundations for strict RFC 8839 parsers).
  - Streams 1 FPS `<46 KiB` JPEG camera/screen frames over DataChannel (`input.video.append`), and stops/detaches native video tracks (`track.stop()` + `removeTrack`) to avoid black-frame audio+video billing on Duplex 1.
  - Implements **3-row Rolling Captions**, async client tools (`get_order_status`, `set_stage_theme`, `get_local_time`) + Google Search, seamless `interaction.requires_reconnection` with cumulative multi-leg usage tracking, and clean `interaction.complete` teardown.

## Prerequisites

- **Go 1.27+**
- A **paid-tier Gemini API key** (`GEMINI_API_KEY`) from [Google AI Studio](https://aistudio.google.com/apikey)

## Quick Start

```bash
cd gemini-live-ephemeral-tokens-webrtc-go

export GEMINI_API_KEY="your-api-key"
go run .
```

Open [http://localhost:8000](http://localhost:8000), pick **`gemini-live-1`** or **`gemini-live-duplex-1`**, and click **Connect WebRTC**.

## Verification

```bash
# Hermetic unit tests (no API key required)
go test -v ./...

# Live smoke test: creates a store:false interaction and mints an ephemeral auth_token
# for both gemini-live-1 and gemini-live-duplex-1 (requires paid-tier GEMINI_API_KEY)
GEMINI_LIVE_SMOKE=1 go test -run TestLiveInteractionsSessionSmoke -v -count=1 ./...
```

## Security Note

This starter follows the documented Live Interactions ephemeral-token flow (`POST /api/session` returns `{ interactionId, authToken }` so the browser negotiates `:webrtc` directly). Because `auth_token` is sent as a query parameter on the `:webrtc` SDP POST, production Go services that require stricter credential isolation or server-side token revocation can proxy the `POST /v1beta/interactions/{id}:webrtc` SDP exchange through the Go backend instead so the ephemeral token never leaves the server.

## Project Structure

```text
gemini-live-ephemeral-tokens-webrtc-go/
├── go.mod                      # Pure stdlib Go module (0 external dependencies)
├── main.go                     # HTTP server, embedded frontend, POST /api/session
├── session.go                  # v1beta Live Interactions & ephemeral auth_tokens client
├── session_test.go             # Unit tests + optional GEMINI_LIVE_SMOKE live test
├── Dockerfile                  # Hardened multi-stage static distroless container
├── .gcloudignore               # Cloud Run upload exclusions
├── .env.example                # Environment variable template
├── deployment_cloud_run.md     # Google Cloud Run deployment guide
└── frontend/
    ├── index.html              # Accessible WebRTC UI & Duplex 1 consent gate
    ├── style.css               # Responsive styles + set_stage_theme presets
    ├── main.js                 # UI controller & media bindings
    ├── webrtc-client.js        # Native RTCPeerConnection, SDP normalization & reconnect
    ├── rolling-captions.js     # 3-row Rolling Captions state machine
    ├── video-sender.js         # 1 FPS <46 KiB JPEG DataChannel sender
    └── tools.js                # Async browser tool implementations
```

See [deployment_cloud_run.md](./deployment_cloud_run.md) for deploying to Cloud Run.
