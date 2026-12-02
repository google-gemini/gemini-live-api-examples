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
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/genai"
)

func TestBuildLiveConfig(t *testing.T) {
	cfg := buildLiveConfig(sessionOptions{
		Model:         defaultModel,
		Voice:         "Fola",
		ThinkingLevel: "LOW",
	})
	if cfg.SpeechConfig.VoiceConfig.PrebuiltVoiceConfig.VoiceName != "Fola" {
		t.Fatalf("VoiceName = %q, want Fola", cfg.SpeechConfig.VoiceConfig.PrebuiltVoiceConfig.VoiceName)
	}
	if cfg.ThinkingConfig == nil || cfg.ThinkingConfig.ThinkingLevel != genai.ThinkingLevel("LOW") {
		t.Fatalf("ThinkingConfig = %+v, want LOW", cfg.ThinkingConfig)
	}
	if cfg.RealtimeInputConfig.TurnCoverage != genai.TurnCoverageTurnIncludesAudioActivityAndAllVideo {
		t.Errorf("TurnCoverage = %q, want TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO", cfg.RealtimeInputConfig.TurnCoverage)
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
	client, err := genai.NewClient(context.Background(), &genai.ClientConfig{
		APIKey:      apiKey,
		Backend:     genai.BackendGeminiAPI,
		HTTPOptions: genai.HTTPOptions{APIVersion: "v1beta"},
	})
	if err != nil {
		t.Fatalf("genai.NewClient: %v", err)
	}

	srv := httptest.NewServer(newServerMux(client, sessionOptions{
		Model: defaultModel,
		Voice: defaultVoice,
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", wsURL, err)
	}
	defer func() { _ = conn.Close() }()

	if err := conn.WriteMessage(websocket.TextMessage, []byte("Say hello in two words.")); err != nil {
		t.Fatalf("write prompt: %v", err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	var audioBytes int
	for {
		msgType, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read (audioBytes=%d): %v", audioBytes, err)
		}
		if msgType == websocket.BinaryMessage {
			audioBytes += len(data)
		} else if msgType == websocket.TextMessage && strings.Contains(string(data), `"turn_complete"`) {
			break
		}
	}
	if audioBytes == 0 {
		t.Fatal("expected non-zero PCM audio bytes")
	}
}
