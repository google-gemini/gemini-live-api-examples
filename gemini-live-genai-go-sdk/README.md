# Gemini Live API – Gen AI Go SDK Web Example

A minimal, zero-build-frontend multimodal web application built with **Go** (`net/http` + [`google.golang.org/genai`](https://pkg.go.dev/google.golang.org/genai) + `gorilla/websocket`) and **Gemini 4 Live** (`gemini-4-live`, `v1beta`).

## Features

- **Official Go Gen AI SDK (`google.golang.org/genai >= v1.79.1`)** configured with `HTTPOptions{APIVersion: "v1beta"}`.
- **Real-time Bidirectional Streaming:** 16 kHz PCM microphone input, camera/screen JPEG frames (`TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO`), and 24 kHz PCM audio playback with instant barge-in interruption handling.
- **Unified Thinking & `interaction_status`:** Optional `THINKING_LEVEL` (`MINIMAL`, `LOW`, `MEDIUM`, `HIGH`) with `serverContent.interactionStatus` (`IN_PROGRESS` / `IDLE`) forwarded to the browser.
- **`NON_BLOCKING` Function Calling:** Includes a sample `get_current_time` server tool.
- **Zero-Build Vanilla JS Frontend:** Shares the same lightweight `/ws` protocol and `frontend/` assets as the Python SDK example.

## Quick Start

```bash
export GEMINI_API_KEY="your-api-key"
go run .
```

Open [http://localhost:8000](http://localhost:8000) in your browser and click **Connect**.

## Verification

```bash
# Unit tests
go test -v ./...

# End-to-end WebSocket smoke test against gemini-4-live (uses quota)
GEMINI_LIVE_SMOKE=1 go test -run TestLiveWebSocketSmoke -v -count=1 ./...
```

See [deployment_cloud_run.md](./deployment_cloud_run.md) for deploying to Cloud Run.
