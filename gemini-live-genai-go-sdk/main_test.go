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
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/genai"
)

func TestBuildLiveConfig(t *testing.T) {
	tests := []struct {
		name              string
		opts              sessionOptions
		wantVoice         string
		wantThinkingLevel genai.ThinkingLevel
	}{
		{
			name:              "defaults_voice_and_omits_minimal_thinking",
			opts:              sessionOptions{Model: defaultModel, ThinkingLevel: "MINIMAL"},
			wantVoice:         defaultVoice,
			wantThinkingLevel: "",
		},
		{
			name:              "explicit_voice_and_low_thinking",
			opts:              sessionOptions{Model: defaultModel, Voice: "Puck", ThinkingLevel: "low"},
			wantVoice:         "Puck",
			wantThinkingLevel: genai.ThinkingLevel("LOW"),
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := buildLiveConfig(tc.opts)
			gotVoice := cfg.SpeechConfig.VoiceConfig.PrebuiltVoiceConfig.VoiceName
			if gotVoice != tc.wantVoice {
				t.Errorf("buildLiveConfig(%+v).VoiceName = %q, want %q", tc.opts, gotVoice, tc.wantVoice)
			}
			var gotThinking genai.ThinkingLevel
			if cfg.ThinkingConfig != nil {
				gotThinking = cfg.ThinkingConfig.ThinkingLevel
			}
			if gotThinking != tc.wantThinkingLevel {
				t.Errorf("buildLiveConfig(%+v).ThinkingLevel = %q, want %q", tc.opts, gotThinking, tc.wantThinkingLevel)
			}
			wantCov := genai.TurnCoverageTurnIncludesAudioActivityAndAllVideo
			if cfg.RealtimeInputConfig.TurnCoverage != wantCov {
				t.Errorf("buildLiveConfig(%+v).TurnCoverage = %q, want %q",
					tc.opts, cfg.RealtimeInputConfig.TurnCoverage, wantCov)
			}
		})
	}
}

func TestLiveWebSocketSmoke(t *testing.T) {
	if os.Getenv("GEMINI_LIVE_SMOKE") != "1" {
		t.Skip("set GEMINI_LIVE_SMOKE=1 to run end-to-end WebSocket smoke test against gemini-4-live")
	}
	apiKey := strings.TrimSpace(os.Getenv("GEMINI_API_KEY"))
	if apiKey == "" {
		t.Fatal("GEMINI_API_KEY is required")
	}
	client, err := genai.NewClient(t.Context(), &genai.ClientConfig{
		APIKey:      apiKey,
		Backend:     genai.BackendGeminiAPI,
		HTTPOptions: genai.HTTPOptions{APIVersion: "v1beta"},
	})
	if err != nil {
		t.Fatalf("genai.NewClient(BackendGeminiAPI) failed: %v", err)
	}

	srv := httptest.NewServer(newServerMux(client, sessionOptions{
		Model: defaultModel,
		Voice: defaultVoice,
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("websocket.Dial(%q) failed: %v", wsURL, err)
	}
	defer func() { _ = conn.Close() }()

	if err := conn.WriteMessage(websocket.TextMessage, []byte("Say hello in two words.")); err != nil {
		t.Fatalf("conn.WriteMessage(prompt) failed: %v", err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	var audioBytes int
	for {
		msgType, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("conn.ReadMessage() after %d audio bytes failed: %v", audioBytes, err)
		}
		if msgType == websocket.BinaryMessage {
			audioBytes += len(data)
		} else if msgType == websocket.TextMessage && strings.Contains(string(data), `"turn_complete"`) {
			break
		}
	}
	if audioBytes == 0 {
		t.Fatal("TestLiveWebSocketSmoke() received 0 PCM audio bytes, want > 0")
	}
}
