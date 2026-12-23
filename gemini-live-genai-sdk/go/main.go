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
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/genai"
)

func resolveFrontendDir() string {
	if dir := strings.TrimSpace(os.Getenv("FRONTEND_DIR")); dir != "" {
		return dir
	}
	for _, candidate := range []string{filepath.Join("..", "frontend"), "frontend"} {
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate
		}
	}
	return filepath.Join("..", "frontend")
}

func newServerMux(client *genai.Client, opts sessionOptions) *http.ServeMux {
	var upgrader websocket.Upgrader
	frontendDir := resolveFrontendDir()

	mux := http.NewServeMux()
	mux.Handle("/static/", http.StripPrefix("/static/", http.FileServer(http.Dir(frontendDir))))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		http.ServeFile(w, r, filepath.Join(frontendDir, "index.html"))
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			slog.Warn("websocket upgrade failed", "err", err)
			return
		}
		slog.Info("websocket session connected", "model", opts.Model)
		if err := runLiveBridge(r.Context(), client, &safeWS{conn: conn}, opts); err != nil {
			slog.Info("websocket session closed", "err", err)
		}
	})
	return mux
}

func main() {
	apiKey := strings.TrimSpace(os.Getenv("GEMINI_API_KEY"))
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("GOOGLE_API_KEY"))
	}
	if apiKey == "" {
		slog.Error("GEMINI_API_KEY environment variable is required")
		os.Exit(1)
	}

	client, err := genai.NewClient(context.Background(), &genai.ClientConfig{
		APIKey:      apiKey,
		Backend:     genai.BackendGeminiAPI,
		HTTPOptions: genai.HTTPOptions{APIVersion: "v1beta"},
	})
	if err != nil {
		slog.Error("creating genai client failed", "err", err)
		os.Exit(1)
	}

	model := strings.TrimSpace(os.Getenv("MODEL"))
	if model == "" {
		model = defaultModel
	}
	voice := strings.TrimSpace(os.Getenv("VOICE"))
	if voice == "" {
		voice = defaultVoice
	}
	port := strings.TrimSpace(os.Getenv("PORT"))
	if port == "" {
		port = "8000"
	}

	opts := sessionOptions{
		Model:         model,
		Voice:         voice,
		ThinkingLevel: os.Getenv("THINKING_LEVEL"),
		SampleRate:    defaultSampleRate,
	}

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           newServerMux(client, opts),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	slog.Info("starting Gemini Live Go server", "addr", srv.Addr, "model", opts.Model, "voice", opts.Voice)
	if err := srv.ListenAndServe(); err != nil {
		slog.Error("server exited", "err", err)
		os.Exit(1)
	}
}
