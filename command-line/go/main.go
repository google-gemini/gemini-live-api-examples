// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package main

import (
	"context"
	"encoding/binary"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gen2brain/malgo"
	"google.golang.org/genai"
	"google.golang.org/genai/interactions/models/operations"
)

const (
	defaultModel      = "gemini-4-live"
	defaultVoice      = "Fola"
	sendSampleRate    = 16000
	receiveSampleRate = 24000
	channels          = 1
	// micBatchBytes matches command-line/python/main.py (1024 frames * 2 bytes = 64ms @ 16kHz).
	micBatchBytes = 1024 * 2
	// playbackPrebufferBytes holds ~100ms of 24kHz mono s16le PCM before
	// starting playback so an initial 2-byte chunk and network jitter do not
	// cause clicks or underruns.
	playbackPrebufferBytes = (receiveSampleRate * 2) / 10
)

type cliOptions struct {
	Model             string
	Voice             string
	ThinkingLevel     string
	ListVoices        bool
	Prompt            string
	PlayPrompt        bool
	SaveWAV           string
	MuteWhileSpeaking bool
	Debug             bool
}

func buildConnectConfig(opts cliOptions) *genai.LiveConnectConfig {
	cfg := &genai.LiveConnectConfig{
		ResponseModalities: []genai.Modality{genai.ModalityAudio},
		SystemInstruction: &genai.Content{
			Parts: []*genai.Part{
				genai.NewPartFromText("You are a helpful and friendly AI assistant. Keep your responses concise."),
			},
		},
		InputAudioTranscription:  &genai.AudioTranscriptionConfig{},
		OutputAudioTranscription: &genai.AudioTranscriptionConfig{},
	}
	if opts.Voice != "" {
		cfg.SpeechConfig = &genai.SpeechConfig{
			VoiceConfig: &genai.VoiceConfig{
				PrebuiltVoiceConfig: &genai.PrebuiltVoiceConfig{
					VoiceName: opts.Voice,
				},
			},
		}
	}
	lvl := strings.ToUpper(strings.TrimSpace(opts.ThinkingLevel))
	if lvl != "" && lvl != "MINIMAL" {
		cfg.ThinkingConfig = &genai.ThinkingConfig{
			ThinkingLevel: genai.ThinkingLevel(lvl),
		}
	}
	return cfg
}

func newGenAIClient(ctx context.Context) (*genai.Client, error) {
	apiKey := strings.TrimSpace(os.Getenv("GEMINI_API_KEY"))
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("GOOGLE_API_KEY"))
	}
	if apiKey == "" {
		return nil, fmt.Errorf("GEMINI_API_KEY environment variable is required")
	}
	return genai.NewClient(ctx, &genai.ClientConfig{
		APIKey:      apiKey,
		Backend:     genai.BackendGeminiAPI,
		HTTPOptions: genai.HTTPOptions{APIVersion: "v1beta"},
	})
}

func listPrebuiltVoices(ctx context.Context, client *genai.Client) error {
	pageSize := 50
	resp, err := client.Voices.List(ctx, operations.ListVoicesRequest{
		Type:     []string{"prebuilt"},
		PageSize: &pageSize,
	})
	if err != nil {
		return fmt.Errorf("listing voices: %w", err)
	}
	if resp == nil || resp.ListVoicesResponse == nil {
		fmt.Println("No voices returned.")
		return nil
	}
	voices := resp.ListVoicesResponse.Voices
	fmt.Printf("Found %d prebuilt voice(s) on page 1:\n", len(voices))
	for _, v := range voices {
		name := ""
		if v.ID != nil {
			name = *v.ID
		} else if v.DisplayName != nil {
			name = *v.DisplayName
		}
		var meta []string
		if v.LanguageCode != nil && *v.LanguageCode != "" {
			meta = append(meta, *v.LanguageCode)
		}
		if v.Gender != nil && *v.Gender != "" {
			meta = append(meta, *v.Gender)
		}
		if v.Accent != nil && *v.Accent != "" {
			meta = append(meta, *v.Accent)
		}
		if len(meta) > 0 {
			fmt.Printf("  - %s (%s)\n", name, strings.Join(meta, ", "))
		} else {
			fmt.Printf("  - %s\n", name)
		}
	}
	return nil
}

// pcmRing is a thread-safe byte FIFO for 24 kHz s16le speaker playback with
// optional jitter pre-buffering and immediate flush on barge-in (Interrupted).
type pcmRing struct {
	mu             sync.Mutex
	buf            []byte
	prebufferBytes int
	primed         bool
	underruns      int64
}

func newPCMRing(prebufferBytes int) *pcmRing {
	return &pcmRing{prebufferBytes: prebufferBytes}
}

func (r *pcmRing) Write(p []byte) {
	if len(p) == 0 {
		return
	}
	r.mu.Lock()
	r.buf = append(r.buf, p...)
	if !r.primed && len(r.buf) >= r.prebufferBytes {
		r.primed = true
	}
	r.mu.Unlock()
}

// Flush marks the current turn complete so any tail shorter than prebufferBytes
// still plays out cleanly.
func (r *pcmRing) Flush() {
	r.mu.Lock()
	if len(r.buf) > 0 {
		r.primed = true
	}
	r.mu.Unlock()
}

func (r *pcmRing) ReadInto(dst []byte) {
	r.mu.Lock()
	if !r.primed || len(r.buf) == 0 {
		if r.primed && len(r.buf) == 0 {
			r.primed = false
			r.underruns++
		}
		r.mu.Unlock()
		clear(dst)
		return
	}
	n := copy(dst, r.buf)
	if n == len(r.buf) {
		r.buf = r.buf[:0]
	} else {
		r.buf = r.buf[n:]
	}
	r.mu.Unlock()
	if n < len(dst) {
		clear(dst[n:])
	}
}

func (r *pcmRing) Clear() {
	r.mu.Lock()
	r.buf = r.buf[:0]
	r.primed = false
	r.mu.Unlock()
}

func (r *pcmRing) BufferedBytes() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.buf)
}

func (r *pcmRing) Underruns() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.underruns
}

func writeWAVFile(path string, pcm []byte, sampleRate int) error {
	f, err := os.Create(path)
	if err != nil {
		return fmt.Errorf("creating wav %q: %w", path, err)
	}
	defer func() { _ = f.Close() }()

	dataSize := uint32(len(pcm))
	byteRate := uint32(sampleRate * channels * 2)
	blockAlign := uint16(channels * 2)

	var hdr [44]byte
	copy(hdr[0:4], "RIFF")
	binary.LittleEndian.PutUint32(hdr[4:8], 36+dataSize)
	copy(hdr[8:12], "WAVE")
	copy(hdr[12:16], "fmt ")
	binary.LittleEndian.PutUint32(hdr[16:20], 16)
	binary.LittleEndian.PutUint16(hdr[20:22], 1) // PCM
	binary.LittleEndian.PutUint16(hdr[22:24], channels)
	binary.LittleEndian.PutUint32(hdr[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(hdr[28:32], byteRate)
	binary.LittleEndian.PutUint16(hdr[32:34], blockAlign)
	binary.LittleEndian.PutUint16(hdr[34:36], 16)
	copy(hdr[36:40], "data")
	binary.LittleEndian.PutUint32(hdr[40:44], dataSize)

	if _, err := f.Write(hdr[:]); err != nil {
		return fmt.Errorf("writing wav header %q: %w", path, err)
	}
	if _, err := f.Write(pcm); err != nil {
		return fmt.Errorf("writing wav data %q: %w", path, err)
	}
	return nil
}

func playPCMBytes(ctx context.Context, pcm []byte) error {
	audioCtx, err := malgo.InitContext(nil, malgo.ContextConfig{}, nil)
	if err != nil {
		return fmt.Errorf("initializing audio context: %w", err)
	}
	defer func() {
		_ = audioCtx.Uninit()
		audioCtx.Free()
	}()

	playback := newPCMRing(0)
	playback.Write(pcm)
	playback.Flush()

	playCfg := malgo.DefaultDeviceConfig(malgo.Playback)
	playCfg.Playback.Format = malgo.FormatS16
	playCfg.Playback.Channels = channels
	playCfg.SampleRate = receiveSampleRate
	playCfg.Alsa.NoMMap = 1

	playDev, err := malgo.InitDevice(audioCtx.Context, playCfg, malgo.DeviceCallbacks{
		Data: func(output, _ []byte, _ uint32) {
			playback.ReadInto(output)
		},
	})
	if err != nil {
		return fmt.Errorf("initializing playback device: %w", err)
	}
	defer playDev.Uninit()

	if err := playDev.Start(); err != nil {
		return fmt.Errorf("starting playback: %w", err)
	}

	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			if playback.BufferedBytes() == 0 {
				time.Sleep(50 * time.Millisecond)
				return nil
			}
		}
	}
}

func runOneShotPrompt(ctx context.Context, client *genai.Client, opts cliOptions) error {
	session, err := client.Live.Connect(ctx, opts.Model, buildConnectConfig(opts))
	if err != nil {
		return fmt.Errorf("connecting to live model %q: %w", opts.Model, err)
	}
	defer func() { _ = session.Close() }()

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = session.Close()
		case <-done:
		}
	}()

	if err := session.SendRealtimeInput(genai.LiveSendRealtimeInputParameters{
		Text: opts.Prompt,
	}); err != nil {
		return fmt.Errorf("sending prompt: %w", err)
	}

	var pcm []byte
	sawInProgress := false
	for {
		msg, err := session.Receive()
		if err != nil {
			return fmt.Errorf("receiving response: %w", err)
		}
		sc := msg.ServerContent
		if sc == nil {
			continue
		}
		if sc.ModelTurn != nil {
			for _, part := range sc.ModelTurn.Parts {
				if part.InlineData != nil && len(part.InlineData.Data) > 0 {
					pcm = append(pcm, part.InlineData.Data...)
				}
			}
		}
		if sc.OutputTranscription != nil && sc.OutputTranscription.Text != "" {
			fmt.Print(sc.OutputTranscription.Text)
		}
		if sc.InteractionStatus == "IN_PROGRESS" {
			sawInProgress = true
		}
		if sc.InteractionStatus == "IDLE" || (sc.TurnComplete && !sawInProgress) {
			fmt.Printf("\n[Done: received %d bytes (%.2fs) of 24kHz PCM audio]\n",
				len(pcm), float64(len(pcm))/float64(receiveSampleRate*2))
			break
		}
	}

	if opts.SaveWAV != "" {
		if err := writeWAVFile(opts.SaveWAV, pcm, receiveSampleRate); err != nil {
			return err
		}
		fmt.Printf("[Saved WAV to %s]\n", opts.SaveWAV)
	}
	if opts.PlayPrompt && len(pcm) > 0 {
		return playPCMBytes(ctx, pcm)
	}
	return nil
}

func runInteractiveAudio(ctx context.Context, client *genai.Client, opts cliOptions) error {
	session, err := client.Live.Connect(ctx, opts.Model, buildConnectConfig(opts))
	if err != nil {
		return fmt.Errorf("connecting to live model %q: %w", opts.Model, err)
	}
	defer func() { _ = session.Close() }()

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = session.Close()
		case <-done:
		}
	}()

	audioCtx, err := malgo.InitContext(nil, malgo.ContextConfig{}, nil)
	if err != nil {
		return fmt.Errorf("initializing audio context: %w", err)
	}
	defer func() {
		_ = audioCtx.Uninit()
		audioCtx.Free()
	}()

	micCh := make(chan []byte, 4)
	playback := newPCMRing(playbackPrebufferBytes)
	var modelSpeaking atomic.Bool

	// Batch mic frames to micBatchBytes (64ms @ 16kHz) before sending over WS.
	var micAccumMu sync.Mutex
	micAccum := make([]byte, 0, micBatchBytes*2)

	captureCfg := malgo.DefaultDeviceConfig(malgo.Capture)
	captureCfg.Capture.Format = malgo.FormatS16
	captureCfg.Capture.Channels = channels
	captureCfg.SampleRate = sendSampleRate
	captureCfg.Alsa.NoMMap = 1

	captureDev, err := malgo.InitDevice(audioCtx.Context, captureCfg, malgo.DeviceCallbacks{
		Data: func(_, input []byte, _ uint32) {
			if len(input) == 0 {
				return
			}
			if opts.MuteWhileSpeaking && (modelSpeaking.Load() || playback.BufferedBytes() > 0) {
				return
			}
			micAccumMu.Lock()
			micAccum = append(micAccum, input...)
			for len(micAccum) >= micBatchBytes {
				chunk := make([]byte, micBatchBytes)
				copy(chunk, micAccum[:micBatchBytes])
				copy(micAccum, micAccum[micBatchBytes:])
				micAccum = micAccum[:len(micAccum)-micBatchBytes]
				select {
				case micCh <- chunk:
				default:
				}
			}
			micAccumMu.Unlock()
		},
	})
	if err != nil {
		return fmt.Errorf("initializing capture device: %w", err)
	}
	defer captureDev.Uninit()

	playCfg := malgo.DefaultDeviceConfig(malgo.Playback)
	playCfg.Playback.Format = malgo.FormatS16
	playCfg.Playback.Channels = channels
	playCfg.SampleRate = receiveSampleRate
	playCfg.Alsa.NoMMap = 1

	playDev, err := malgo.InitDevice(audioCtx.Context, playCfg, malgo.DeviceCallbacks{
		Data: func(output, _ []byte, _ uint32) {
			playback.ReadInto(output)
		},
	})
	if err != nil {
		return fmt.Errorf("initializing playback device: %w", err)
	}
	defer playDev.Uninit()

	if err := captureDev.Start(); err != nil {
		return fmt.Errorf("starting capture: %w", err)
	}
	if err := playDev.Start(); err != nil {
		return fmt.Errorf("starting playback: %w", err)
	}

	fmt.Printf("Connected to Gemini (%s, voice=%s). Start speaking! Press Ctrl+C to quit.\n", opts.Model, opts.Voice)
	if opts.Debug {
		slog.Info("audio devices started",
			"captureRate", captureDev.SampleRate(),
			"playbackRate", playDev.SampleRate(),
			"prebufferBytes", playbackPrebufferBytes,
			"muteWhileSpeaking", opts.MuteWhileSpeaking)
	}

	// Send microphone audio upstream.
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-done:
				return
			case chunk := <-micCh:
				if err := session.SendRealtimeInput(genai.LiveSendRealtimeInputParameters{
					Audio: &genai.Blob{
						MIMEType: fmt.Sprintf("audio/pcm;rate=%d", sendSampleRate),
						Data:     chunk,
					},
				}); err != nil {
					if ctx.Err() == nil {
						slog.Warn("sending microphone audio failed", "err", err)
					}
					return
				}
			}
		}
	}()

	// Receive model audio and transcripts downstream.
	lastWasInput := false
	for {
		msg, err := session.Receive()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("receiving response: %w", err)
		}
		sc := msg.ServerContent
		if sc == nil {
			continue
		}
		if sc.Interrupted {
			playback.Clear()
			modelSpeaking.Store(false)
			if opts.Debug {
				slog.Info("turn interrupted (playback buffer cleared)")
			} else {
				fmt.Print(" [interrupted]\n")
			}
		}
		if sc.ModelTurn != nil {
			for _, part := range sc.ModelTurn.Parts {
				if part.InlineData != nil && len(part.InlineData.Data) > 0 {
					modelSpeaking.Store(true)
					playback.Write(part.InlineData.Data)
				}
			}
		}
		if sc.OutputTranscription != nil && sc.OutputTranscription.Text != "" {
			if lastWasInput {
				fmt.Println()
				lastWasInput = false
			}
			fmt.Print(sc.OutputTranscription.Text)
		}
		if sc.InputTranscription != nil && sc.InputTranscription.Text != "" {
			if !lastWasInput {
				fmt.Println()
				lastWasInput = true
			}
			fmt.Printf("\033[3m%s\033[0m", sc.InputTranscription.Text)
		}
		if sc.TurnComplete {
			playback.Flush()
			modelSpeaking.Store(false)
			if opts.Debug {
				slog.Info("turn complete", "bufferedBytes", playback.BufferedBytes(), "underruns", playback.Underruns())
			}
			fmt.Println()
		}
	}
}

func run(ctx context.Context, opts cliOptions) error {
	client, err := newGenAIClient(ctx)
	if err != nil {
		return err
	}
	if opts.ListVoices {
		return listPrebuiltVoices(ctx, client)
	}
	if opts.Prompt != "" {
		return runOneShotPrompt(ctx, client, opts)
	}
	if err := runInteractiveAudio(ctx, client, opts); err != nil {
		return err
	}
	fmt.Println("\nConnection closed.")
	return nil
}

func main() {
	envModel := strings.TrimSpace(os.Getenv("MODEL"))
	if envModel == "" {
		envModel = defaultModel
	}

	var opts cliOptions
	flag.StringVar(&opts.Model, "model", envModel, "Gemini Live model ID")
	flag.StringVar(&opts.Voice, "voice", defaultVoice, "Prebuilt voice name from the extended voice library")
	flag.StringVar(&opts.ThinkingLevel, "thinking", "MINIMAL", "Thinking level: MINIMAL (default), LOW, MEDIUM, HIGH")
	flag.BoolVar(&opts.ListVoices, "list-voices", false, "List available prebuilt voices and exit")
	flag.StringVar(&opts.Prompt, "prompt", "", "Send a single text prompt (headless mode unless --play is set)")
	flag.BoolVar(&opts.PlayPrompt, "play", false, "Play the received audio through speakers when using --prompt")
	flag.StringVar(&opts.SaveWAV, "save-wav", "", "Save received 24kHz PCM audio to a WAV file when using --prompt")
	flag.BoolVar(&opts.MuteWhileSpeaking, "mute-while-speaking", false, "Pause microphone capture while the model is speaking (helps on speakers without headphones)")
	flag.BoolVar(&opts.Debug, "debug", false, "Log audio device rates, interruptions, and buffer underruns")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := run(ctx, opts); err != nil {
		slog.Error("command failed", "err", err)
		os.Exit(1)
	}
}
