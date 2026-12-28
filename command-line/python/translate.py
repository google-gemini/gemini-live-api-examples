import array
import asyncio
import argparse
import pyaudio
from google import genai
from google.genai import types

# Audio Configuration
FORMAT = pyaudio.paInt16
CHANNELS = 1
SEND_SAMPLE_RATE = 16000
RECEIVE_SAMPLE_RATE = 24000
CHUNK_SIZE = 1600  # samples per chunk (100ms at 16kHz)

def adjust_volume(pcm_data: bytes, volume: float) -> bytes:
    """Scales raw PCM 16-bit signed samples by the volume factor."""
    if volume >= 1.0:
        return pcm_data
    if volume <= 0.0:
        return b'\x00' * len(pcm_data)
    
    samples = array.array('h', pcm_data)
    for i in range(len(samples)):
        samples[i] = int(samples[i] * volume)
    return samples.tobytes()

async def stream_audio_url(url: str, audio_queue: asyncio.Queue, original_playback_queue: asyncio.Queue = None, volume: float = 0.08):
    """Streams audio from an HTTP URL, decoding it via ffmpeg and putting raw PCM bytes into the audio_queue."""
    print(f"\n[Info] Starting audio stream via ffmpeg from: {url}")
    # Spawn ffmpeg to decode stream to raw PCM 16kHz mono 16-bit
    process = await asyncio.create_subprocess_exec(
        'ffmpeg',
        '-i', url,
        '-f', 's16le',
        '-acodec', 'pcm_s16le',
        '-ar', str(SEND_SAMPLE_RATE),
        '-ac', str(CHANNELS),
        '-',
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL
    )

    # 1600 samples * 2 bytes/sample (16-bit) = 3200 bytes
    chunk_size_bytes = CHUNK_SIZE * 2
    bytes_per_second = SEND_SAMPLE_RATE * 2
    start_time = asyncio.get_event_loop().time()
    bytes_sent = 0

    try:
        while not process.stdout.at_eof():
            try:
                data = await process.stdout.readexactly(chunk_size_bytes)
            except asyncio.IncompleteReadError as eof:
                # A pipe read can split a PCM16 sample. Keep the final short block at EOF.
                data = eof.partial
                if not data:
                    break
                if len(data) % 2:
                    raise ValueError("Incomplete PCM16 sample at the end of the ffmpeg stream") from eof
            
            await audio_queue.put(data)
            
            # Put quieted audio into original playback queue
            if original_playback_queue is not None and volume > 0.0:
                quiet_data = adjust_volume(data, volume)
                await original_playback_queue.put(quiet_data)
                
            bytes_sent += len(data)
            
            # Rate limit to exactly 1.0x real-time playback speed
            expected_elapsed = bytes_sent / bytes_per_second
            actual_elapsed = asyncio.get_event_loop().time() - start_time
            sleep_time = expected_elapsed - actual_elapsed
            if sleep_time > 0:
                await asyncio.sleep(sleep_time)
    except asyncio.CancelledError:
        pass
    finally:
        if process.returncode is None:
            try:
                process.terminate()
                await process.wait()
            except Exception:
                pass
        print("\n[Info] Audio stream finished.")

async def send_realtime(session, audio_queue: asyncio.Queue):
    """Sends audio from the input queue to the GenAI session."""
    try:
        while True:
            chunk = await audio_queue.get()
            await session.send_realtime_input(
                audio=types.Blob(
                    data=chunk,
                    mime_type=f"audio/pcm;rate={SEND_SAMPLE_RATE}"
                )
            )
            audio_queue.task_done()
    except asyncio.CancelledError:
        pass

async def receive_responses(session, audio_queue_output: asyncio.Queue):
    """Receives responses from Gemini, plays audio and prints transcripts."""
    try:
        async for response in session.receive():
            server_content = response.server_content
            if server_content:
                # Handle model audio turn data
                if server_content.model_turn:
                    for part in server_content.model_turn.parts:
                        if part.inline_data and isinstance(part.inline_data.data, bytes):
                            audio_queue_output.put_nowait(part.inline_data.data)
                
                # Print input (source) transcript
                if server_content.input_transcription and server_content.input_transcription.text:
                    lang = f" ({server_content.input_transcription.language_code})" if server_content.input_transcription.language_code else ""
                    print(f"\n[Source{lang}] {server_content.input_transcription.text}", flush=True)
                
                # Print output (translated) transcript
                if server_content.output_transcription and server_content.output_transcription.text:
                    lang = f" ({server_content.output_transcription.language_code})" if server_content.output_transcription.language_code else ""
                    print(f"[Translation{lang}] {server_content.output_transcription.text}", flush=True)
    except asyncio.CancelledError:
        pass
    except Exception as e:
        print(f"\n[Error] Receiving loop encountered error: {e}")

async def play_audio(audio_queue_output: asyncio.Queue):
    """Plays translated audio from the output queue."""
    pya = pyaudio.PyAudio()
    try:
        stream = await asyncio.to_thread(
            pya.open,
            format=FORMAT,
            channels=CHANNELS,
            rate=RECEIVE_SAMPLE_RATE,
            output=True,
        )
        while True:
            bytestream = await audio_queue_output.get()
            await asyncio.to_thread(stream.write, bytestream)
            audio_queue_output.task_done()
    except asyncio.CancelledError:
        pass
    finally:
        try:
            stream.stop_stream()
            stream.close()
        except Exception:
            pass
        pya.terminate()

async def play_original_audio(original_playback_queue: asyncio.Queue):
    """Plays quieted original background audio from the queue."""
    pya = pyaudio.PyAudio()
    try:
        stream = await asyncio.to_thread(
            pya.open,
            format=FORMAT,
            channels=CHANNELS,
            rate=SEND_SAMPLE_RATE,  # 16000Hz (original audio rate)
            output=True,
        )
        while True:
            bytestream = await original_playback_queue.get()
            await asyncio.to_thread(stream.write, bytestream)
            original_playback_queue.task_done()
    except asyncio.CancelledError:
        pass
    finally:
        try:
            stream.stop_stream()
            stream.close()
        except Exception:
            pass
        pya.terminate()

def list_prebuilt_voices(client: genai.Client, language_code: str | None = None):
    """Lists preset voices from the extended voice library (filtered to prebuilt)."""
    kwargs = {"type_": ["prebuilt"], "page_size": 50}
    if language_code:
        kwargs["language_code"] = [language_code]
    response = client.voices.list(**kwargs)
    voices = response.voices or []
    print(f"Found {len(voices)} preset voice(s) (showing up to 50):")
    for v in voices:
        details = ", ".join(filter(None, [v.language_code, v.gender, v.accent]))
        suffix = f" ({details})" if details else ""
        print(f"  - {v.id or v.display_name}{suffix}")


async def run(
    url: str,
    target_lang: str,
    original_volume: float = 0.08,
    system_instruction: str | None = None,
    voice: str | None = None,
    echo_target_language: bool = True,
):
    # Initialize Google GenAI Client (v1beta required for Live API and Voices API)
    client = genai.Client(http_options={"api_version": "v1beta"})

    # Configure live connection with translation settings.
    # By default, speech_config is omitted to use instant voice replication
    # (mirroring each speaker's tone, pacing, and pitch).
    # Pass --voice to optionally select a preset voice from the extended library
    # (custom Voices API voices are not supported on gemini-4-live-translate).
    config_kwargs = {
        "response_modalities": [types.Modality.AUDIO],
        "translation_config": types.TranslationConfig(
            echo_target_language=echo_target_language,
            target_language_code=target_lang,
        ),
        "input_audio_transcription": types.AudioTranscriptionConfig(),
        "output_audio_transcription": types.AudioTranscriptionConfig(),
    }
    if system_instruction:
        config_kwargs["system_instruction"] = types.Content(
            parts=[types.Part(text=system_instruction)]
        )
    if voice:
        config_kwargs["speech_config"] = types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(
                    voice_name=voice
                )
            )
        )

    config = types.LiveConnectConfig(**config_kwargs)

    audio_queue_input = asyncio.Queue(maxsize=10)
    audio_queue_output = asyncio.Queue()
    original_playback_queue = asyncio.Queue()

    model = "gemini-4-live-translate"
    print(f"[Info] Connecting to Gemini Live ({model})...")
    
    try:
        async with client.aio.live.connect(model=model, config=config) as session:
            print("[Info] Connected successfully. Ready to stream!")
            async with asyncio.TaskGroup() as tg:
                stream_task = tg.create_task(
                    stream_audio_url(url, audio_queue_input, original_playback_queue, original_volume)
                )
                send_task = tg.create_task(send_realtime(session, audio_queue_input))
                receive_task = tg.create_task(receive_responses(session, audio_queue_output))
                play_task = tg.create_task(play_audio(audio_queue_output))
                play_original_task = tg.create_task(play_original_audio(original_playback_queue))
                
                # Wait for the audio stream to finish reading
                await stream_task
                
                # Wait for all buffered input chunks to be sent to Gemini
                await audio_queue_input.join()
                send_task.cancel()
                
                # Wait for original playback to finish
                await original_playback_queue.join()
                play_original_task.cancel()
                
                # Give Gemini a few seconds to finish translating and speaking the final chunks
                await asyncio.sleep(4.0)
                receive_task.cancel()
                play_task.cancel()
                
    except Exception as e:
        print(f"[Error] Live session error: {e}")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Stream audio URL to Gemini Live Translate CLI")
    parser.add_argument("--url", default="https://storage.googleapis.com/generativeai-downloads/gemini-cookbook/audio/gemini-live-translate-sample.wav", help="Audio URL to stream (default: https://storage.googleapis.com/generativeai-downloads/gemini-cookbook/audio/gemini-live-translate-sample.wav)")
    parser.add_argument("--target", default="es", help="Target translation language code (default: es)")
    parser.add_argument("--original-volume", type=float, default=0.08, help="Volume of original background audio (0.0 to 1.0, default: 0.08)")
    parser.add_argument("--system-instruction", default=None, help="Optional setup-time system instruction for glossaries or formality")
    parser.add_argument("--voice", default=None, help="Optional preset voice name from the extended voice library (omit for default instant voice replication)")
    parser.add_argument("--no-echo-target-language", action="store_true", help="Do not echo input speech that is already in the target language")
    parser.add_argument("--list-voices", action="store_true", help="List available prebuilt preset voices and exit")
    args = parser.parse_args()

    if args.list_voices:
        client = genai.Client(http_options={"api_version": "v1beta"})
        list_prebuilt_voices(client)
        raise SystemExit(0)

    try:
        asyncio.run(
            run(
                args.url,
                args.target,
                args.original_volume,
                system_instruction=args.system_instruction,
                voice=args.voice,
                echo_target_language=not args.no_echo_target_language,
            )
        )
    except KeyboardInterrupt:
        print("\n[Info] Interrupted by user. Exiting...")
