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
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

//go:embed all:frontend
var frontendEmbed embed.FS

const (
	defaultPort            = "8000"
	maxSessionRequestBytes = 32 << 10 // 32 KiB
)

type sessionCreator interface {
	CreateLiveSession(ctx context.Context, req CreateSessionRequest) (CreateSessionResponse, error)
}

func newServerMux(creator sessionCreator, staticFS fs.FS) *http.ServeMux {
	mux := http.NewServeMux()

	mux.HandleFunc("POST /api/session", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, maxSessionRequestBytes)

		var req CreateSessionRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeJSONError(w, http.StatusBadRequest, "Invalid JSON request body.")
			return
		}

		session, err := creator.CreateLiveSession(r.Context(), req)
		if err != nil {
			slog.Error("failed to create live session", "err", err)
			writeJSONError(w, http.StatusBadGateway, err.Error())
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if err := json.NewEncoder(w).Encode(session); err != nil {
			slog.Warn("failed to encode session response", "err", err)
		}
	})

	mux.Handle("GET /", http.FileServer(http.FS(staticFS)))
	return mux
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func main() {
	apiKey := strings.TrimSpace(os.Getenv("GEMINI_API_KEY"))
	if apiKey == "" {
		slog.Error("GEMINI_API_KEY environment variable is required")
		os.Exit(1)
	}

	client, err := newInteractionsClient(
		apiKey,
		os.Getenv("GEMINI_API_BASE_URL"),
		os.Getenv("MODEL"),
		nil,
	)
	if err != nil {
		slog.Error("failed to initialize interactions client", "err", err)
		os.Exit(1)
	}

	staticFS, err := fs.Sub(frontendEmbed, "frontend")
	if err != nil {
		slog.Error("failed to load embedded frontend assets", "err", err)
		os.Exit(1)
	}

	port := strings.TrimSpace(os.Getenv("PORT"))
	if port == "" {
		port = defaultPort
	}

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           newServerMux(client, staticFS),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	slog.Info("Gemini Live Interactions (WebRTC) Go server listening",
		"url", "http://localhost:"+port,
		"default_model", client.defaultModel,
	)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		slog.Error("server exited with error", "err", err)
		os.Exit(1)
	}
}
