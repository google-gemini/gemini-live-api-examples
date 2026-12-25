# Gemini Live API – Gen AI SDK (Python & Go) + Vanilla JS

A demonstration of the legacy `BidiGenerateContent` Gemini Live API using the official Google Gen AI SDKs (**Python** `google-genai` or **Go** `google.golang.org/genai`) on the backend and a shared zero-build Vanilla JavaScript frontend.

## Quick Start

Choose either the **Python** or **Go** backend—both serve the exact same `frontend/` and `/ws` WebSocket protocol on [http://localhost:8000](http://localhost:8000).

### Option A: Python Backend (`python/`)

```bash
cd python

# Create a virtual environment and install dependencies
uv venv
source .venv/bin/activate
uv pip install -r requirements.txt

# Configure your API key and start the FastAPI server
export GEMINI_API_KEY="your-api-key"
uv run main.py
```

### Option B: Go Backend (`go/`)

```bash
cd go

export GEMINI_API_KEY="your-api-key"
go run .
```

### Open the Frontend

Open [http://localhost:8000](http://localhost:8000) in your browser and click **Connect**.

## Features

- **Official Google Gen AI SDKs**:
  - **Python**: `google-genai >= 3.2.0` (`http_options={"api_version": "v1beta"}`) with FastAPI WebSockets (plus optional Twilio phone call integration).
  - **Go**: `google.golang.org/genai` (`HTTPOptions{APIVersion: "v1beta"}`) with stdlib `net/http` and `gorilla/websocket`.
- **Real-time Streaming**: Bi-directional audio and video streaming with `gemini-live-1`.
- **Tool Use**: Demonstrates how to register and handle server-side tools (`NON_BLOCKING` by default on `gemini-live-1`).
- **Async Reasoning & Interaction Status**: Tracks `server_content.interaction_status` (`IN_PROGRESS`, `IDLE`) when `gemini-live-1` runs with background reasoning (`thinking_level` set to `LOW`, `MEDIUM`, or `HIGH`).
- **Shared Vanilla JS Frontend**: Lightweight zero-build frontend shared by both backends.

## Project Structure

```text
gemini-live-genai-sdk/
├── README.md
├── deployment_cloud_run.md
├── frontend/                   # Shared zero-build Vanilla JS frontend
│   ├── index.html              # User Interface
│   ├── main.js                 # Application logic
│   ├── gemini-client.js        # WebSocket client for /ws
│   ├── media-handler.js        # Audio/Video capture and playback
│   ├── pcm-processor.js        # AudioWorklet for PCM processing
│   └── style.css               # UI styles
├── python/                     # Python FastAPI backend
│   ├── main.py                 # FastAPI server, /ws, and optional Twilio endpoints
│   ├── gemini_live.py          # Gemini Live API wrapper using google-genai
│   ├── twilio_handler.py       # Optional Twilio Media Streams handler
│   ├── requirements.txt        # Python dependencies
│   ├── Dockerfile              # Build from gemini-live-genai-sdk/: docker build -f python/Dockerfile .
│   └── .env.example            # API key template
└── go/                         # Go net/http backend
    ├── main.go                 # HTTP server, shared frontend serving, and /ws upgrade
    ├── live.go                 # Gemini Live API bridge using google.golang.org/genai
    ├── main_test.go            # Unit tests + optional GEMINI_LIVE_SMOKE live smoke test
    ├── go.mod / go.sum         # Go module dependencies
    └── Dockerfile              # Build from gemini-live-genai-sdk/: docker build -f go/Dockerfile .
```

## Configuration

Set `GEMINI_API_KEY` in your shell environment (or in `python/.env` for the Python server):

```bash
export GEMINI_API_KEY="your-api-key"
```

Optional environment variables:
- `MODEL` — defaults to `gemini-live-1`
- `PORT` — defaults to `8000`
- `VOICE` (Go) — prebuilt voice name (defaults to `Fola`)
- `THINKING_LEVEL` (Go) — optional `MINIMAL`, `LOW`, `MEDIUM`, or `HIGH`
- `FRONTEND_DIR` — overrides the path to the shared `frontend/` directory

## Verification (Go)

```bash
cd go

# Unit tests
go test -v ./...

# End-to-end WebSocket smoke test against gemini-live-1 (uses quota)
GEMINI_LIVE_SMOKE=1 go test -run TestLiveWebSocketSmoke -v -count=1 ./...
```

## Interaction Status & Gemini Live 1 Capabilities

`gemini-live-1` unifies fast dialogue and deeper background reasoning on a single endpoint via `thinking_config=types.ThinkingConfig(thinking_level=...)`:

- **Fast default mode (`MINIMAL` or omitted)**: Lowest Time to First Audio, standard `turn_complete` lifecycle, supports both `NON_BLOCKING` (default) and explicit `BLOCKING` tools with function response scheduling (`SILENT`, `WHEN_IDLE`, `INTERRUPT`).
- **Background reasoning mode (`LOW`, `MEDIUM`, or `HIGH`)**: Requires `behavior="NON_BLOCKING"` on all function declarations (do not set `scheduling`). Monitor `server_content.interaction_status` instead of relying on `turn_complete` alone:
  - **`IN_PROGRESS`**: The server is actively processing user input, performing background reasoning, or waiting for asynchronous tool responses.
  - **`IDLE`**: The server has completed all background reasoning and tool calls. The session is ready for user input.

### Voices, Proactive Video, and Mid-Session Updates

- **Voices**: `gemini-live-1` supports the extended voice library (2,000+ preset voices; list with `client.voices.list(type_=["prebuilt"])`) via `speech_config.voice_config.prebuilt_voice_config.voice_name`, plus custom **Voice replication** (`voice_...` / `voicekey_...` in `speech_config.voice_config.voice`) for Paid Tier 3 projects, and optional `speech_config.language_code`. Designed voices are not supported on `gemini-live-1`.
- **Proactive Audio & Video**: Proactive audio is permanently enabled on `gemini-live-1` and cannot be disabled. To respond proactively to camera/screen frames, set `proactivity=types.ProactivityConfig(proactive_video=True)` and keep `realtime_input_config.turn_coverage` at its default (`TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO`) or `TURN_INCLUDES_ALL_INPUT`.
- **Mid-Session Context Updates**: Update instructions or tools on a live session without reconnecting using `await session.send_context_update(system_instruction=..., tools=...)` (note: invalidates the session prefix cache).

See [deployment_cloud_run.md](./deployment_cloud_run.md) for deploying either backend to Cloud Run.
