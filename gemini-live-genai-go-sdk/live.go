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
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/genai"
)

const (
	defaultModel      = "gemini-4-live"
	defaultVoice      = "Fola"
	defaultSampleRate = 16000
)

type sessionOptions struct {
	Model         string
	Voice         string
	ThinkingLevel string
	SampleRate    int
}

func buildLiveConfig(opts sessionOptions) *genai.LiveConnectConfig {
	voice := opts.Voice
	if voice == "" {
		voice = defaultVoice
	}
	cfg := &genai.LiveConnectConfig{
		ResponseModalities: []genai.Modality{genai.ModalityAudio},
		SpeechConfig: &genai.SpeechConfig{
			VoiceConfig: &genai.VoiceConfig{
				PrebuiltVoiceConfig: &genai.PrebuiltVoiceConfig{
					VoiceName: voice,
				},
			},
		},
		SystemInstruction: &genai.Content{
			Parts: []*genai.Part{
				genai.NewPartFromText(
					"You are a helpful AI assistant. Keep your responses concise. " +
						"You can see the user's camera or screen which is shared as realtime input images with you.",
				),
			},
		},
		InputAudioTranscription:  &genai.AudioTranscriptionConfig{},
		OutputAudioTranscription: &genai.AudioTranscriptionConfig{},
		RealtimeInputConfig: &genai.RealtimeInputConfig{
			TurnCoverage: genai.TurnCoverageTurnIncludesAudioActivityAndAllVideo,
		},
		Tools: []*genai.Tool{
			{
				FunctionDeclarations: []*genai.FunctionDeclaration{
					{
						Name:        "get_current_time",
						Description: "Returns the current UTC timestamp.",
						Behavior:    genai.BehaviorNonBlocking,
						Parameters: &genai.Schema{
							Type: genai.TypeObject,
						},
					},
				},
			},
		},
	}

	lvl := strings.ToUpper(strings.TrimSpace(opts.ThinkingLevel))
	if lvl != "" && lvl != "MINIMAL" {
		cfg.ThinkingConfig = &genai.ThinkingConfig{
			ThinkingLevel: genai.ThinkingLevel(lvl),
		}
	}
	return cfg
}

// safeWS serializes writes to a browser WebSocket connection.
type safeWS struct {
	mu   sync.Mutex
	conn *websocket.Conn
}

func (s *safeWS) WriteBinary(data []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conn.WriteMessage(websocket.BinaryMessage, data)
}

func (s *safeWS) WriteJSON(v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conn.WriteJSON(v)
}

func (s *safeWS) Close() error {
	return s.conn.Close()
}

type clientPayload struct {
	Type     string `json:"type"`
	MIMEType string `json:"mime_type"`
	Data     string `json:"data"`
	Text     string `json:"text"`
}

func parseClientTextFrame(data []byte) (genai.LiveSendRealtimeInputParameters, bool, error) {
	var payload clientPayload
	if err := json.Unmarshal(data, &payload); err == nil {
		if payload.Type == "image" && payload.Data != "" {
			raw, decErr := base64.StdEncoding.DecodeString(payload.Data)
			if decErr != nil {
				return genai.LiveSendRealtimeInputParameters{}, false, fmt.Errorf("decoding image frame: %w", decErr)
			}
			mimeType := payload.MIMEType
			if mimeType == "" {
				mimeType = "image/jpeg"
			}
			return genai.LiveSendRealtimeInputParameters{
				Video: &genai.Blob{MIMEType: mimeType, Data: raw},
			}, true, nil
		}
		if payload.Text != "" {
			return genai.LiveSendRealtimeInputParameters{Text: payload.Text}, true, nil
		}
		return genai.LiveSendRealtimeInputParameters{}, false, nil
	}
	return genai.LiveSendRealtimeInputParameters{Text: string(data)}, true, nil
}

func runLiveBridge(ctx context.Context, client *genai.Client, ws *safeWS, opts sessionOptions) error {
	if opts.Model == "" {
		opts.Model = defaultModel
	}
	if opts.SampleRate <= 0 {
		opts.SampleRate = defaultSampleRate
	}

	session, err := client.Live.Connect(ctx, opts.Model, buildLiveConfig(opts))
	if err != nil {
		return fmt.Errorf("connecting to live model %q: %w", opts.Model, err)
	}

	var closeOnce sync.Once
	shutdown := func() {
		closeOnce.Do(func() {
			_ = session.Close()
			_ = ws.Close()
		})
	}
	defer shutdown()

	done := make(chan struct{})
	defer close(done)

	go func() {
		select {
		case <-ctx.Done():
			shutdown()
		case <-done:
		}
	}()

	var sendMu sync.Mutex
	errCh := make(chan error, 2)

	// Browser -> Gemini Live
	go func() {
		for {
			msgType, data, err := ws.conn.ReadMessage()
			if err != nil {
				errCh <- err
				return
			}
			var sendErr error
			if msgType == websocket.BinaryMessage {
				sendMu.Lock()
				sendErr = session.SendRealtimeInput(genai.LiveSendRealtimeInputParameters{
					Audio: &genai.Blob{
						MIMEType: fmt.Sprintf("audio/pcm;rate=%d", opts.SampleRate),
						Data:     data,
					},
				})
				sendMu.Unlock()
			} else if msgType == websocket.TextMessage {
				params, ok, parseErr := parseClientTextFrame(data)
				if parseErr != nil {
					slog.Warn("ignoring invalid client text frame", "err", parseErr)
					continue
				}
				if !ok {
					continue
				}
				sendMu.Lock()
				sendErr = session.SendRealtimeInput(params)
				sendMu.Unlock()
			}
			if sendErr != nil {
				errCh <- fmt.Errorf("send upstream: %w", sendErr)
				return
			}
		}
	}()

	// Gemini Live -> Browser
	go func() {
		for {
			msg, err := session.Receive()
			if err != nil {
				errCh <- err
				return
			}

			if sc := msg.ServerContent; sc != nil {
				if sc.ModelTurn != nil {
					for _, part := range sc.ModelTurn.Parts {
						if part.InlineData != nil && len(part.InlineData.Data) > 0 {
							if err := ws.WriteBinary(part.InlineData.Data); err != nil {
								errCh <- err
								return
							}
						}
					}
				}
				if sc.InputTranscription != nil && sc.InputTranscription.Text != "" {
					if err := ws.WriteJSON(map[string]any{"type": "user", "text": sc.InputTranscription.Text}); err != nil {
						errCh <- err
						return
					}
				}
				if sc.OutputTranscription != nil && sc.OutputTranscription.Text != "" {
					if err := ws.WriteJSON(map[string]any{"type": "gemini", "text": sc.OutputTranscription.Text}); err != nil {
						errCh <- err
						return
					}
				}
				if sc.InteractionStatus != "" {
					if err := ws.WriteJSON(map[string]any{"type": "interaction_status", "status": string(sc.InteractionStatus)}); err != nil {
						errCh <- err
						return
					}
				}
				if sc.TurnComplete {
					if err := ws.WriteJSON(map[string]any{"type": "turn_complete"}); err != nil {
						errCh <- err
						return
					}
				}
				if sc.Interrupted {
					if err := ws.WriteJSON(map[string]any{"type": "interrupted"}); err != nil {
						errCh <- err
						return
					}
				}
			}

			if tc := msg.ToolCall; tc != nil && len(tc.FunctionCalls) > 0 {
				var responses []*genai.FunctionResponse
				for _, fc := range tc.FunctionCalls {
					result := executeTool(fc.Name, fc.Args)
					responses = append(responses, &genai.FunctionResponse{
						ID:       fc.ID,
						Name:     fc.Name,
						Response: map[string]any{"result": result},
					})
				}
				sendMu.Lock()
				sendErr := session.SendToolResponse(genai.LiveSendToolResponseParameters{
					FunctionResponses: responses,
				})
				sendMu.Unlock()
				if sendErr != nil {
					errCh <- fmt.Errorf("send tool response: %w", sendErr)
					return
				}
			}
		}
	}()

	err = <-errCh
	shutdown()
	return err
}

func executeTool(name string, _ map[string]any) any {
	switch name {
	case "get_current_time":
		return time.Now().UTC().Format(time.RFC3339)
	default:
		return fmt.Sprintf("unknown tool %q", name)
	}
}
