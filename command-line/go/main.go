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
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"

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
)

type cliOptions struct {
	Model         string
	Voice         string
	ThinkingLevel string
	ListVoices    bool
	Prompt        string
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

// pcmRing is a thread-safe byte FIFO for 24 kHz s16le speaker playback that
// supports immediate flush on user barge-in (Interrupted).
type pcmRing struct {
	mu  sync.Mutex
	buf []byte
}

func (r *pcmRing) Write(p []byte) {
	r.mu.Lock()
	r.buf = append(r.buf, p...)
	r.mu.Unlock()
}

func (r *pcmRing) ReadInto(dst []byte) {
	r.mu.Lock()
	n := copy(dst, r.buf)
	if n > 0 {
		r.buf = r.buf[n:]
	}
	r.mu.Unlock()
	for i := n; i < len(dst); i++ {
		dst[i] = 0
	}
}

func (r *pcmRing) Clear() {
	r.mu.Lock()
	r.buf = r.buf[:0]
	r.mu.Unlock()
}

func runOneShotPrompt(ctx context.Context, client *genai.Client, opts cliOptions) error {
	session, err := client.Live.Connect(ctx, opts.Model, buildConnectConfig(opts))
	if err != nil {
		return fmt.Errorf("connecting to live model %q: %w", opts.Model, err)
	}
	defer func() { _ = session.Close() }()

	go func() {
		<-ctx.Done()
		_ = session.Close()
	}()

	if err := session.SendRealtimeInput(genai.LiveSendRealtimeInputParameters{
		Text: opts.Prompt,
	}); err != nil {
		return fmt.Errorf("send prompt: %w", err)
	}

	var audioBytes int
	sawInProgress := false
	for {
		msg, err := session.Receive()
		if err != nil {
			return fmt.Errorf("receive: %w", err)
		}
		sc := msg.ServerContent
		if sc == nil {
			continue
		}
		if sc.ModelTurn != nil {
			for _, part := range sc.ModelTurn.Parts {
				if part.InlineData != nil {
					audioBytes += len(part.InlineData.Data)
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
			fmt.Printf("\n[Done: received %d bytes of 24kHz PCM audio]\n", audioBytes)
			return nil
		}
	}
}

func runInteractiveAudio(ctx context.Context, client *genai.Client, opts cliOptions) error {
	session, err := client.Live.Connect(ctx, opts.Model, buildConnectConfig(opts))
	if err != nil {
		return fmt.Errorf("connecting to live model %q: %w", opts.Model, err)
	}
	defer func() { _ = session.Close() }()

	go func() {
		<-ctx.Done()
		_ = session.Close()
	}()

	audioCtx, err := malgo.InitContext(nil, malgo.ContextConfig{}, nil)
	if err != nil {
		return fmt.Errorf("init audio context: %w", err)
	}
	defer func() {
		_ = audioCtx.Uninit()
		audioCtx.Free()
	}()

	micCh := make(chan []byte, 8)
	var playback pcmRing

	// 16 kHz mono s16le microphone capture device.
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
			chunk := make([]byte, len(input))
			copy(chunk, input)
			select {
			case micCh <- chunk:
			default:
				// Drop oldest frame under backpressure to keep latency low.
			}
		},
	})
	if err != nil {
		return fmt.Errorf("init capture device: %w", err)
	}
	defer captureDev.Uninit()

	// 24 kHz mono s16le speaker playback device.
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
		return fmt.Errorf("init playback device: %w", err)
	}
	defer playDev.Uninit()

	if err := captureDev.Start(); err != nil {
		return fmt.Errorf("start capture: %w", err)
	}
	if err := playDev.Start(); err != nil {
		return fmt.Errorf("start playback: %w", err)
	}

	fmt.Printf("Connected to Gemini (%s, voice=%s). Start speaking! Press Ctrl+C to quit.\n", opts.Model, opts.Voice)

	// Send microphone audio upstream.
	go func() {
		for {
			select {
			case <-ctx.Done():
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
			return fmt.Errorf("receive: %w", err)
		}
		sc := msg.ServerContent
		if sc == nil {
			continue
		}
		if sc.Interrupted {
			playback.Clear()
		}
		if sc.ModelTurn != nil {
			for _, part := range sc.ModelTurn.Parts {
				if part.InlineData != nil && len(part.InlineData.Data) > 0 {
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
	flag.StringVar(&opts.Prompt, "prompt", "", "Send a single text prompt (headless mode, no microphone/speaker)")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := run(ctx, opts); err != nil {
		slog.Error("command failed", "err", err)
		os.Exit(1)
	}
}
