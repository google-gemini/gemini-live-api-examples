# Gemini Live API - Python SDK & Vanilla JS

A demonstration of the Gemini Live API using the [Google Gen AI Python SDK](https://github.com/googleapis/python-genai) for the backend and vanilla JavaScript for the frontend. This example shows how to build a real-time multimodal application with a robust Python backend handling the API connection.

## Quick Start

### 1. Backend Setup

Install dependencies and start the FastAPI server using `uv`:

```bash
# Create a virtual environment and install dependencies
uv venv
source .venv/bin/activate
uv pip install -r requirements.txt

# Start the server
uv run main.py
```

### 2. Frontend

Open your browser and navigate to:

[http://localhost:8000](http://localhost:8000)

## Features

- **Google Gen AI SDK**: Uses the official Python SDK (`google-genai >= 3.2.0`) configured with `http_options={"api_version": "v1beta"}` for the Live API.
- **FastAPI Backend**: Robust, async-ready web server handling WebSocket connections.
- **Real-time Streaming**: Bi-directional audio and video streaming with `gemini-4-live`.
- **Tool Use**: Demonstrates how to register and handle server-side tools (`NON_BLOCKING` by default on `gemini-4-live`).
- **Async Reasoning & Interaction Status**: Tracks `server_content.interaction_status` (`IN_PROGRESS`, `IDLE`) when `gemini-4-live` runs with background reasoning (`thinking_level` set to `LOW`, `MEDIUM`, or `HIGH`).
- **Vanilla JS Frontend**: Lightweight frontend with no build steps or framework dependencies.

## Project Structure

```
/
├── main.py             # FastAPI server & WebSocket endpoint
├── gemini_live.py      # Gemini Live API wrapper using Gen AI SDK
├── requirements.txt    # Python dependencies
└── frontend/
    ├── index.html      # User Interface
    ├── main.js         # Application logic
    ├── gemini-client.js # WebSocket client for backend communication
    ├── media-handler.js # Audio/Video capture and playback
    └── pcm-processor.js # AudioWorklet for PCM processing
```

## Configuration

You can configure the application by setting environment variables or by using a `.env` file.

**Important:** You must set the `GEMINI_API_KEY` to your Google AI Studio API key.

1.  Create a `.env` file in the root directory.
2.  Add your API key:

```env
GEMINI_API_KEY=your_api_key_here
```

Alternatively, you can set it in your shell:

```bash
export GEMINI_API_KEY=your_api_key_here
```

## Core Components

### Backend (`gemini_live.py`)

The `GeminiLive` class wraps the `genai.Client` to manage the session:

```python
# Connects using the SDK
async with self.client.aio.live.connect(model=self.model, config=config) as session:
    # Manages input/output queues
    await asyncio.gather(
        send_audio(),
        send_video(),
        receive_responses()
    )
```

### Frontend (`gemini-client.js`)

The frontend communicates with the FastAPI backend via WebSockets, sending base64-encoded media chunks and receiving audio responses.

## Interaction Status & Gemini 4 Live Capabilities

`gemini-4-live` unifies fast dialogue and deeper background reasoning on a single endpoint via `thinking_config=types.ThinkingConfig(thinking_level=...)`:

- **Fast default mode (`MINIMAL` or omitted)**: Lowest Time to First Audio, standard `turn_complete` lifecycle, supports both `NON_BLOCKING` (default) and explicit `BLOCKING` tools with function response scheduling (`SILENT`, `WHEN_IDLE`, `INTERRUPT`).
- **Background reasoning mode (`LOW`, `MEDIUM`, or `HIGH`)**: Requires `behavior="NON_BLOCKING"` on all function declarations (do not set `scheduling`). Monitor `server_content.interaction_status` instead of relying on `turn_complete` alone:
  - **`IN_PROGRESS`**: The server is actively processing user input, performing background reasoning, or waiting for asynchronous tool responses.
  - **`IDLE`**: The server has completed all background reasoning and tool calls. The session is ready for user input.

### Voices, Proactive Video, and Mid-Session Updates

- **Voices**: `gemini-4-live` supports the extended voice library (2,000+ preset voices; list with `client.voices.list(type_=["prebuilt"])`) via `speech_config.voice_config.prebuilt_voice_config.voice_name`, plus custom **Voice replication** (`voice_...` / `voicekey_...` in `speech_config.voice_config.voice`) for Paid Tier 3 projects, and optional `speech_config.language_code`. Designed voices are not supported on `gemini-4-live`.
- **Proactive Audio & Video**: Proactive audio is permanently enabled on `gemini-4-live` and cannot be disabled. To respond proactively to camera/screen frames, set `proactivity=types.ProactivityConfig(proactive_video=True)` and keep `realtime_input_config.turn_coverage` at its default (`TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO`) or `TURN_INCLUDES_ALL_INPUT`.
- **Mid-Session Context Updates**: Update instructions or tools on a live session without reconnecting using `await session.send_context_update(system_instruction=..., tools=...)` (note: invalidates the session prefix cache).

