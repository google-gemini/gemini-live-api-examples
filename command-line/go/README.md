# Gemini Live API – Command Line (Go)

A minimal Go command-line app that streams microphone audio to **Gemini 4 Live** (`gemini-4-live`) using the official [`google.golang.org/genai`](https://pkg.go.dev/google.golang.org/genai) SDK (`v1beta`) and plays back the response in real time.

> **Note:** Use headphones. This app uses the system default audio input and output, which may not include echo cancellation. To prevent the model from interrupting itself, use headphones.

## Setup

1. Install **Go 1.27+** (with a C compiler available for `malgo` / miniaudio; no external PortAudio install required).

2. Export your Gemini API key:
   ```bash
   export GEMINI_API_KEY="your-api-key"
   ```

## Run

```bash
go run .
```

You should see **"Connected to Gemini (gemini-4-live, voice=Fola). Start speaking!"** — talk into your mic and you'll hear the model reply with live transcripts printed to the terminal. Press `Ctrl+C` to stop.

### Useful Flags

```bash
# List prebuilt voices from the extended Gemini 4 Live voice library
go run . --list-voices

# Choose a different voice or enable background reasoning (LOW, MEDIUM, HIGH)
go run . --voice Puck --thinking LOW

# Headless one-shot text prompt (add --play to hear it or --save-wav out.wav to inspect)
go run . --prompt "Say hello in three words." --play --save-wav /tmp/reply.wav

# Using laptop speakers without headphones (mutes mic while Gemini speaks to prevent echo barge-in)
go run . --mute-while-speaking --debug
```
