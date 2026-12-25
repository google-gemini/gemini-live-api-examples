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
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/fstest"
)

func boolPtr(v bool) *bool { return &v }

func TestNormalizeThinkingLevel(t *testing.T) {
	tests := []struct {
		name      string
		model     string
		requested string
		want      string
	}{
		{name: "live_default", model: "gemini-live-1", requested: "", want: "low"},
		{name: "live_minimal", model: "gemini-live-1", requested: "MINIMAL", want: "minimal"},
		{name: "live_high", model: "gemini-live-1", requested: "high", want: "high"},
		{name: "duplex_default", model: "gemini-live-duplex-1", requested: "", want: "medium"},
		{name: "duplex_rejects_minimal", model: "gemini-live-duplex-1", requested: "minimal", want: "medium"},
		{name: "duplex_allows_low", model: "gemini-live-duplex-1", requested: "LOW", want: "low"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := normalizeThinkingLevel(tc.model, tc.requested); got != tc.want {
				t.Errorf("normalizeThinkingLevel(%q, %q) = %q, want %q", tc.model, tc.requested, got, tc.want)
			}
		})
	}
}

func TestBuildCreatePayload(t *testing.T) {
	client, err := newInteractionsClient("test-key", defaultAPIBaseURL, "", nil)
	if err != nil {
		t.Fatalf("newInteractionsClient() failed: %v", err)
	}

	t.Run("live_1_defaults", func(t *testing.T) {
		payload, model, thinking := client.buildCreatePayload(CreateSessionRequest{})
		if model != "gemini-live-1" {
			t.Errorf("model = %q, want gemini-live-1", model)
		}
		if thinking != "low" {
			t.Errorf("thinking = %q, want low", thinking)
		}
		if payload.Store {
			t.Errorf("payload.Store = true, want false")
		}
		if len(payload.GenerationConfig.SpeechConfig) != 1 || payload.GenerationConfig.SpeechConfig[0].Voice != "Fola" {
			t.Errorf("SpeechConfig = %+v, want [{Voice:Fola Language:en-US}]", payload.GenerationConfig.SpeechConfig)
		}
		if len(payload.Tools) != 4 {
			t.Errorf("len(Tools) = %d, want 4 (google_search + 3 client tools)", len(payload.Tools))
		}
	})

	t.Run("duplex_1_default_voice_omits_speech_config", func(t *testing.T) {
		payload, model, thinking := client.buildCreatePayload(CreateSessionRequest{
			Model:              "gemini-live-duplex-1",
			ThinkingLevel:      "minimal",
			EnableGoogleSearch: boolPtr(false),
			EnableClientTools:  boolPtr(false),
		})
		if model != "gemini-live-duplex-1" {
			t.Errorf("model = %q, want gemini-live-duplex-1", model)
		}
		if thinking != "medium" {
			t.Errorf("thinking = %q, want medium", thinking)
		}
		if len(payload.GenerationConfig.SpeechConfig) != 0 {
			t.Errorf("SpeechConfig = %+v, want empty on Duplex 1 with default Fola", payload.GenerationConfig.SpeechConfig)
		}
		if len(payload.Tools) != 0 {
			t.Errorf("len(Tools) = %d, want 0", len(payload.Tools))
		}
	})

	t.Run("duplex_1_explicit_voice_passes_array", func(t *testing.T) {
		payload, _, _ := client.buildCreatePayload(CreateSessionRequest{
			Model:    "gemini-live-duplex-1",
			Voice:    "Puck",
			Language: "en-US",
		})
		if len(payload.GenerationConfig.SpeechConfig) != 1 || payload.GenerationConfig.SpeechConfig[0].Voice != "Puck" {
			t.Errorf("SpeechConfig = %+v, want [{Voice:Puck Language:en-US}]", payload.GenerationConfig.SpeechConfig)
		}
	})
}

func TestCreateLiveSessionAndHTTPHandler(t *testing.T) {
	var sawCreate, sawToken bool
	fakeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if gotKey := r.Header.Get("x-goog-api-key"); gotKey != "secret-api-key" {
			t.Errorf("x-goog-api-key = %q, want secret-api-key", gotKey)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1beta/interactions":
			sawCreate = true
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatalf("decode create body: %v", err)
			}
			if body["store"] != false {
				t.Errorf("store = %v, want false", body["store"])
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"int_abc123"}`))
		case "/v1beta/interactions/int_abc123/auth_tokens":
			sawToken = true
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"auth_token":"auth_tokens/tok_xyz","expires_at":"2026-12-22T19:00:00Z"}`))
		default:
			t.Errorf("unexpected API path: %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer fakeAPI.Close()

	client, err := newInteractionsClient("secret-api-key", fakeAPI.URL+"/v1beta", "", fakeAPI.Client())
	if err != nil {
		t.Fatalf("newInteractionsClient() failed: %v", err)
	}

	staticFS := fstest.MapFS{
		"index.html":    {Data: []byte("<!doctype html><title>spa</title>")},
		"assets/app.js": {Data: []byte("console.log('ok');")},
	}
	srv := httptest.NewServer(newServerMux(client, staticFS))
	defer srv.Close()

	resp, err := srv.Client().Post(
		srv.URL+"/api/session",
		"application/json",
		bytes.NewBufferString(`{"model":"gemini-live-duplex-1","thinkingLevel":"high"}`),
	)
	if err != nil {
		t.Fatalf("POST /api/session failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("POST /api/session status = %d, body = %s", resp.StatusCode, string(raw))
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}

	var got CreateSessionResponse
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decode session response: %v", err)
	}
	if !sawCreate || !sawToken {
		t.Fatalf("expected both /interactions and /auth_tokens calls, got create=%v token=%v", sawCreate, sawToken)
	}
	if got.InteractionID != "int_abc123" || got.AuthToken != "auth_tokens/tok_xyz" {
		t.Errorf("unexpected response: %+v", got)
	}
	if got.Model != "gemini-live-duplex-1" || got.ThinkingLevel != "high" {
		t.Errorf("got model=%q thinking=%q, want gemini-live-duplex-1/high", got.Model, got.ThinkingLevel)
	}

	// Verify static asset serving and SPA fallback.
	spaResp, err := srv.Client().Get(srv.URL + "/some/client/route")
	if err != nil {
		t.Fatalf("GET /some/client/route failed: %v", err)
	}
	defer func() { _ = spaResp.Body.Close() }()
	spaBody, _ := io.ReadAll(spaResp.Body)
	if spaResp.StatusCode != http.StatusOK || !strings.Contains(string(spaBody), "<title>spa</title>") {
		t.Errorf("SPA fallback status=%d body=%q", spaResp.StatusCode, string(spaBody))
	}
}

func TestSessionHandlerInvalidJSON(t *testing.T) {
	client, err := newInteractionsClient("test-key", defaultAPIBaseURL, "", nil)
	if err != nil {
		t.Fatalf("newInteractionsClient() failed: %v", err)
	}
	srv := httptest.NewServer(newServerMux(client, fstest.MapFS{}))
	defer srv.Close()

	resp, err := srv.Client().Post(srv.URL+"/api/session", "application/json", strings.NewReader("{bad"))
	if err != nil {
		t.Fatalf("POST /api/session failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", resp.StatusCode)
	}
}

func TestLiveInteractionsSessionSmoke(t *testing.T) {
	if os.Getenv("GEMINI_LIVE_SMOKE") != "1" {
		t.Skip("set GEMINI_LIVE_SMOKE=1 to run live interaction + ephemeral token smoke test")
	}
	apiKey := strings.TrimSpace(os.Getenv("GEMINI_API_KEY"))
	if apiKey == "" {
		t.Fatal("GEMINI_API_KEY is required")
	}
	client, err := newInteractionsClient(apiKey, "", "", nil)
	if err != nil {
		t.Fatalf("newInteractionsClient() failed: %v", err)
	}

	for _, model := range []string{"gemini-live-1", "gemini-live-duplex-1"} {
		t.Run(model, func(t *testing.T) {
			sess, err := client.CreateLiveSession(t.Context(), CreateSessionRequest{Model: model})
			if err != nil {
				t.Fatalf("CreateLiveSession(%q) failed: %v", model, err)
			}
			if sess.InteractionID == "" || !strings.HasPrefix(sess.AuthToken, "auth_tokens/") {
				t.Fatalf("unexpected session response: %+v", sess)
			}
			t.Logf("minted session model=%s interactionId=%s expiresAt=%s", sess.Model, sess.InteractionID, sess.ExpiresAt)
		})
	}
}
