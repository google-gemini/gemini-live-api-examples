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

func TestParseClientTextFrame(t *testing.T) {
	tests := []struct {
		name      string
		raw       string
		wantOK    bool
		wantErr   bool
		wantText  string
		wantMIME  string
		wantBytes int
	}{
		{
			name:     "json_text_wrapper",
			raw:      `{"text":"Hello Gemini"}`,
			wantOK:   true,
			wantText: "Hello Gemini",
		},
		{
			name:      "json_image_frame_default_mime",
			raw:       `{"type":"image","data":"AQID"}`,
			wantOK:    true,
			wantMIME:  "image/jpeg",
			wantBytes: 3,
		},
		{
			name:      "json_image_frame_explicit_mime",
			raw:       `{"type":"image","mime_type":"image/png","data":"AQID"}`,
			wantOK:    true,
			wantMIME:  "image/png",
			wantBytes: 3,
		},
		{
			name:    "json_image_invalid_base64",
			raw:     `{"type":"image","data":"!!!"}`,
			wantErr: true,
		},
		{
			name:   "json_empty_object_ignored",
			raw:    `{}`,
			wantOK: false,
		},
		{
			name:     "plain_text_fallback",
			raw:      "Say hello in two words.",
			wantOK:   true,
			wantText: "Say hello in two words.",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			params, ok, err := parseClientTextFrame([]byte(tc.raw))
			if (err != nil) != tc.wantErr {
				t.Fatalf("parseClientTextFrame(%q) err = %v, wantErr = %v", tc.raw, err, tc.wantErr)
			}
			if ok != tc.wantOK {
				t.Fatalf("parseClientTextFrame(%q) ok = %v, want %v", tc.raw, ok, tc.wantOK)
			}
			if params.Text != tc.wantText {
				t.Errorf("parseClientTextFrame(%q).Text = %q, want %q", tc.raw, params.Text, tc.wantText)
			}
			if tc.wantMIME != "" {
				if params.Video == nil || params.Video.MIMEType != tc.wantMIME || len(params.Video.Data) != tc.wantBytes {
					t.Errorf("parseClientTextFrame(%q).Video = %+v, want mime=%q len=%d",
						tc.raw, params.Video, tc.wantMIME, tc.wantBytes)
				}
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
