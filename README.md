# Gemini Live API Examples

The Live API enables low-latency, real-time voice and video interactions with
Gemini. It processes continuous streams of audio, video, or text to deliver
immediate, human-like spoken responses, creating a natural conversational
experience for your users.

![Live API Overview](https://www.gstatic.com/cloud-cms/995b16822e9fa0e87694e97e1da60e42.png)

[Try the Live API in Google AI Studio](https://aistudio.google.com/live)

## Example use cases

Live API can be used to build real-time voice and video agents for a
variety of industries, including:

*   **E-commerce and retail:** Shopping assistants that offer personalized
    recommendations and support agents that resolve customer issues.
*   **Gaming:** Interactive non-player characters (NPCs), in-game help
    assistants, and real-time translation of in-game content.
*   **Next-gen interfaces:** Voice- and video-enabled experiences in robotics,
    smart glasses, and vehicles.
*   **Healthcare:** Health companions for patient support and education.
*   **Financial services:** AI advisors for wealth management and investment
    guidance.
*   **Education:** AI mentors and learner companions that provide personalized
    instruction and feedback.

## Models & APIs

### Live Interactions API (Recommended — WebRTC & WebSocket)

All Live Interactions calls run on `v1beta` (`apiVersion: "v1beta"` / `api_version: "v1beta"`), require `store: false`, and require a **paid-tier `GEMINI_API_KEY`** (including in Google AI Studio) with concurrent active session caps of **10 / 25 / 50** across Paid Tiers 1 / 2 / 3. Learn more in the [Live Interactions API docs](https://aistudio.google.com/docs/live-api/live-interactions), the [Duplex 1 guide](https://aistudio.google.com/docs/live-api/duplex) ([Tuning Duplex behavior](https://aistudio.google.com/docs/live-api/duplex#tuning-duplex-behavior) · [Current limitations](https://aistudio.google.com/docs/live-api/duplex#limitations)), or [try it in Google AI Studio](https://aistudio.google.com/live).

*   **`gemini-live-1`** (Gemini Live 1): Turn-based conversational audio and video with barge-in, 70+ languages, 2,000+ expressive preset voices (default `Fola`), `thinking_level` (`minimal`, `low`, `medium`, `high`), discrete text turns (`session.send(text)`), `output.interrupted`, and per-turn `usage_update` token deltas. Supports both the Live Interactions API (WebRTC, WebSocket) and legacy `BidiGenerateContent` (WebSocket).
*   **`gemini-live-duplex-1`** (Gemini Live Duplex 1): Full-duplex overlapping audio-visual peer model that listens, sees 1 FPS camera/screen video, thinks, and speaks on one continuous timeline with natural backchannels and smooth barge-in. Optimized for English with preset voices (default `Fola` when `speech_config` is omitted, or pass `[{ voice: "Fola", language: "en-US" }]`). Performance, consistency, and voice quality in other languages may vary. For 70+ languages, use `gemini-live-1`. Supports `thinking_level` `low` / `medium` (default) / `high` (`minimal` is rejected), streams audio + 1 FPS video only (no discrete text turns), and is duration-billed (starting at \$0.09/min audio, \$0.105/min audio+video, plus thinking tokens). Do not use `gemini-live-duplex-1` in always-on applications—continuous audio/video capture can capture bystanders, so notify end users and obtain any consent required by law.

### Legacy `BidiGenerateContent` WebSocket Models

Kept in the repository for backwards compatibility and migration:

*   **`gemini-live-1`** (Gemini Live 1): Also supported over legacy `BidiGenerateContent` WebSockets with unified fast dialogue (`MINIMAL` `thinking_level`) and deeper background reasoning (`LOW`, `MEDIUM`, or `HIGH` `thinking_level`—uppercase required on `BidiGenerateContent`—with `server_content.interaction_status` `IN_PROGRESS` / `IDLE`). Requires a paid-tier API key.
*   **`gemini-4-live`**: Available for Free-tier projects or legacy `BidiGenerateContent` applications.
*   **`gemini-4-live-translate`** (Gemini 4 Live Translate): Real-time speech-to-speech streaming translation over `BidiGenerateContent` WebSockets using instant voice replication by default or preset voices (`type=["prebuilt"]`).

> [!IMPORTANT]
> Always configure Live API and Live Interactions clients with `v1beta`. `google-genai >= 3.7.0` and `@google/genai >= 3.7.0` work at runtime with untyped JS objects and Python dicts, while full TypeScript and typed Python Live Interactions schemas require the latest SDK release.

## Key features

Live API offers a comprehensive set of features for building
robust voice and video agents:

*   [**Live Interactions & Native WebRTC**](https://aistudio.google.com/docs/live-api/live-interactions):
    Stream audio, 1 FPS video, and DataChannel events directly from browsers using server-minted ephemeral tokens (`auth_tokens/...`) and `InteractionWebRTCTransport`.
*   [**Full-Duplex Audio-Visual Conversations**](https://aistudio.google.com/docs/live-api/duplex):
    Build natural overlapping voice + 1 FPS vision experiences with `gemini-live-duplex-1` and Rolling Captions.
*   [**Multilingual support**](https://ai.google.dev/gemini-api/docs/live-guide#supported-languages):
    Converse in 70+ supported languages with 2,000+ expressive preset voices on `gemini-live-1`.
*   [**Unified thinking**](https://ai.google.dev/gemini-api/docs/live-guide):
    Tune `thinking_level` between fast responses and deeper reasoning (lowercase on Live Interactions; uppercase on `BidiGenerateContent`).
*   [**Barge-in**](https://ai.google.dev/gemini-api/docs/live-guide#interruptions):
    Users can interrupt the model at any time for responsive interactions.
*   [**Tool use**](https://ai.google.dev/gemini-api/docs/live-tools):
    Integrates asynchronous function calling (`function_call` / `function_result`) and Google Search grounding (`{ type: "google_search" }`).
*   [**Audio transcriptions**](https://ai.google.dev/gemini-api/docs/live-guide#audio-transcription):
    Provides text transcripts of both user input and model output.

## Technical specifications

The following table outlines the technical specifications for the
Live API:

| Category          | Live Interactions API (Recommended)                                                                 | Legacy `BidiGenerateContent` API                                                            |
| :---------------- | :-------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------ |
| Models            | `gemini-live-1`, `gemini-live-duplex-1`                                                             | `gemini-live-1`, `gemini-4-live` (Free tier / legacy), `gemini-4-live-translate`            |
| Transport         | Native **WebRTC** (RTP audio/video + `"events"` DataChannel) or **WebSocket** (`v1beta`)            | Stateful WebSocket connection (WSS, `v1beta`)                                               |
| Browser Auth      | Server-created interaction (`store: false`) + ephemeral token (`interactions.authTokens.create`)    | Server-minted ephemeral token (`auth_tokens.create`) on `BidiGenerateContentConstrained`    |
| Input modalities  | RTP audio with AEC, RTP or 1 FPS DataChannel JPEG video (`<48 KiB`), discrete text (`gemini-live-1`) | Audio (16-bit PCM, 16kHz LE), images/video (JPEG <= 1FPS), text                             |
| Output modalities | Native WebRTC audio playback, overlapping transcripts (`transcript_id` + `source`), tool calls       | Audio (16-bit PCM, 24kHz LE), text                                                          |
| Session & Idle    | In-memory state up to 24 h active (expires after 1 h disconnected; lost on host task restart); idle streams suspend automatically and resume on input | Uniform 120-second client inactivity timeout across all models                              |

## Examples

### Live Interactions API (WebRTC — Recommended)

*   **[Ephemeral tokens & native WebRTC example (TypeScript / Vite / Node.js)](./gemini-live-ephemeral-tokens-webrtc/README.md)**: **Recommended browser starter.** Uses `@google/genai >= 3.7.0` with a Node.js backend that creates `store: false` live interactions and mints ephemeral tokens, paired with a browser `InteractionWebRTCTransport` client supporting `gemini-live-1` and `gemini-live-duplex-1`, 3-row Rolling Captions, camera & screen share, async client tools + Google Search, and seamless `interaction.requires_reconnection` handling.
*   **[Ephemeral tokens & native WebRTC example (Go / Vanilla JS)](./gemini-live-ephemeral-tokens-webrtc-go/README.md)**: Zero-dependency pure Go stdlib (`net/http`) token server with an embedded zero-build Vanilla JS `RTCPeerConnection` client supporting `gemini-live-1` and `gemini-live-duplex-1`, dual `"events"` DataChannels, 3-row Rolling Captions, 1 FPS video/screen share, async client tools + Google Search, and seamless reconnection.

### Legacy `BidiGenerateContent` WebSocket Examples (Backwards Compatibility)

*   **[Gen AI SDK Python example](./gemini-live-genai-python-sdk/README.md)**: Connect to the legacy `BidiGenerateContent` Live API using the Python Gen AI SDK (`google-genai`) and a FastAPI WebSocket backend.
*   **[Ephemeral tokens & raw WebSocket example](./gemini-live-ephemeral-tokens-websocket/README.md)**: Legacy raw `BidiGenerateContentConstrained` WebSocket protocol example with a vanilla JavaScript frontend and a Python token server.
*   **[Command-line Python example](./command-line/python/README.md)**: Minimal command-line app that streams microphone audio to `BidiGenerateContent` using Python.
*   **[Command-line Node.js example](./command-line/node/README.md)**: Minimal command-line app that streams microphone audio to `BidiGenerateContent` using Node.js (`@google/genai >= 3.7.0`).
*   **[Command-line Go example](./command-line/go/README.md)**: Minimal command-line app that streams microphone audio to `BidiGenerateContent` using Go (`google.golang.org/genai`).
*   **[Command-line Translation Python example](./command-line/python/README.md#real-time-audio-stream-translation)**: Command-line tool that streams a remote audio URL into Gemini 4 Live Translate (`gemini-4-live-translate`).
*   **[Broadcast Translation Web App (LiveKit)](https://github.com/google-gemini/gemini-live-translate-livekit)**: Production-ready multilingual broadcast app built with Next.js, LiveKit, and the Gemini Live API. *(Standalone repository)*

> [!TIP]
> Install the [Gemini Live API Dev](https://github.com/google-gemini/gemini-skills?tab=readme-ov-file#gemini-live-api-dev) skill for AI-assisted development with the Live API in your coding agents.

## Partner integrations

To streamline the development of real-time audio and video apps, you can use
a third-party integration that supports the Gemini Live
API over WebRTC or WebSockets.

*   [LiveKit](https://docs.livekit.io/agents/models/realtime/plugins/gemini/): Use the Gemini Live API with LiveKit Agents.
*   [Pipecat by Daily](https://docs.pipecat.ai/guides/features/gemini-live): Create a real-time AI chatbot using Gemini Live and Pipecat.
*   [Fishjam by Software Mansion](https://docs.fishjam.io/tutorials/gemini-live-integration): Create live video and audio streaming applications with Fishjam.
*   [Vision Agents by Stream](https://visionagents.ai/integrations/gemini): Build real-time voice and video AI applications with Vision Agents.
*   [Voximplant](https://voximplant.com/products/gemini-client): Connect inbound and outbound calls to Live API with Voximplant.
*   [Agent Development Kit (ADK)](https://google.github.io/adk-docs/streaming/): Create an agent and use the Agent Development Kit (ADK) Streaming to enable voice and video communication.
*   [Firebase AI SDK](https://firebase.google.com/docs/ai-logic/live-api?api=dev): Get started with the Gemini Live API using Firebase AI Logic.
