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
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	defaultAPIBaseURL        = "https://generativelanguage.googleapis.com/v1beta"
	defaultModel             = "gemini-live-1"
	duplexModel              = "gemini-live-duplex-1"
	defaultVoice             = "Fola"
	defaultLanguage          = "en-US"
	defaultSystemInstruction = "You are a helpful, concise voice partner. Keep spoken responses natural and direct."
	maxAPIResponseBytes      = 1 << 20 // 1 MiB
)

// CreateSessionRequest holds optional session overrides posted by the browser
// to POST /api/session.
type CreateSessionRequest struct {
	Model              string `json:"model,omitempty"`
	SystemInstruction  string `json:"systemInstruction,omitempty"`
	ThinkingLevel      string `json:"thinkingLevel,omitempty"`
	Voice              string `json:"voice,omitempty"`
	Language           string `json:"language,omitempty"`
	EnableGoogleSearch *bool  `json:"enableGoogleSearch,omitempty"`
	EnableClientTools  *bool  `json:"enableClientTools,omitempty"`
}

// CreateSessionResponse returns only the interaction ID and short-lived
// interaction-scoped ephemeral token to the browser. The master GEMINI_API_KEY
// never leaves the Go server.
type CreateSessionResponse struct {
	InteractionID string `json:"interactionId"`
	AuthToken     string `json:"authToken"`
	ExpiresAt     string `json:"expiresAt,omitempty"`
	Model         string `json:"model"`
	ThinkingLevel string `json:"thinkingLevel"`
	WebRTCURL     string `json:"webrtcUrl"`
}

type speechConfigEntry struct {
	Voice    string `json:"voice"`
	Language string `json:"language,omitempty"`
}

type generationConfig struct {
	ThinkingLevel string              `json:"thinking_level,omitempty"`
	SpeechConfig  []speechConfigEntry `json:"speech_config,omitempty"`
}

type toolDeclaration struct {
	Type        string      `json:"type"`
	Name        string      `json:"name,omitempty"`
	Description string      `json:"description,omitempty"`
	Parameters  *toolSchema `json:"parameters,omitempty"`
}

type toolSchema struct {
	Type       string                  `json:"type"`
	Properties map[string]toolProperty `json:"properties"`
	Required   []string                `json:"required,omitempty"`
}

type toolProperty struct {
	Type        string   `json:"type"`
	Description string   `json:"description"`
	Enum        []string `json:"enum,omitempty"`
}

type createInteractionPayload struct {
	Model             string            `json:"model"`
	Store             bool              `json:"store"`
	SystemInstruction string            `json:"system_instruction,omitempty"`
	Tools             []toolDeclaration `json:"tools,omitempty"`
	GenerationConfig  generationConfig  `json:"generation_config"`
}

type createInteractionResponse struct {
	ID string `json:"id"`
}

type createAuthTokenResponse struct {
	AuthToken string `json:"auth_token"`
	ExpiresAt string `json:"expires_at"`
}

type interactionsClient struct {
	apiKey       string
	baseURL      string
	defaultModel string
	httpClient   *http.Client
}

func newInteractionsClient(apiKey, baseURL, fallbackModel string, httpClient *http.Client) (*interactionsClient, error) {
	apiKey = strings.TrimSpace(apiKey)
	if apiKey == "" {
		return nil, errors.New("GEMINI_API_KEY is required")
	}
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		baseURL = defaultAPIBaseURL
	}
	fallbackModel = strings.TrimSpace(fallbackModel)
	if fallbackModel == "" {
		fallbackModel = defaultModel
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 20 * time.Second}
	}
	return &interactionsClient{
		apiKey:       apiKey,
		baseURL:      baseURL,
		defaultModel: fallbackModel,
		httpClient:   httpClient,
	}, nil
}

func isDuplexModel(model string) bool {
	return strings.Contains(strings.ToLower(strings.TrimSpace(model)), "duplex")
}

func normalizeModel(requested, fallback string) string {
	if trimmed := strings.TrimSpace(requested); trimmed != "" {
		return trimmed
	}
	if trimmed := strings.TrimSpace(fallback); trimmed != "" {
		return trimmed
	}
	return defaultModel
}

func normalizeThinkingLevel(model, requested string) string {
	lvl := strings.ToLower(strings.TrimSpace(requested))
	if isDuplexModel(model) {
		// gemini-live-duplex-1 rejects "minimal" with INVALID_ARGUMENT.
		switch lvl {
		case "low", "medium", "high":
			return lvl
		default:
			return "medium"
		}
	}
	switch lvl {
	case "minimal", "low", "medium", "high":
		return lvl
	default:
		return "low"
	}
}

func buildSessionTools(enableGoogleSearch, enableClientTools bool) []toolDeclaration {
	var tools []toolDeclaration
	if enableGoogleSearch {
		tools = append(tools, toolDeclaration{Type: "google_search"})
	}
	if enableClientTools {
		tools = append(tools,
			toolDeclaration{
				Type:        "function",
				Name:        "get_order_status",
				Description: "Asynchronously looks up a customer order status by order ID (e.g. ORD-1234). Returns shipping status, items, and delivery ETA.",
				Parameters: &toolSchema{
					Type: "object",
					Properties: map[string]toolProperty{
						"order_id": {
							Type:        "string",
							Description: "The order identifier, such as 'ORD-1234'.",
						},
					},
					Required: []string{"order_id"},
				},
			},
			toolDeclaration{
				Type:        "function",
				Name:        "set_stage_theme",
				Description: "Updates the visual accent color theme of the user's live workspace page.",
				Parameters: &toolSchema{
					Type: "object",
					Properties: map[string]toolProperty{
						"theme": {
							Type:        "string",
							Description: "The theme preset to apply to the workspace.",
							Enum:        []string{"slate", "cobalt", "emerald", "amber", "rose"},
						},
					},
					Required: []string{"theme"},
				},
			},
			toolDeclaration{
				Type:        "function",
				Name:        "get_local_time",
				Description: "Returns the user's current local date, time, and browser time zone.",
				Parameters: &toolSchema{
					Type:       "object",
					Properties: map[string]toolProperty{},
				},
			},
		)
	}
	return tools
}

func (c *interactionsClient) buildCreatePayload(req CreateSessionRequest) (createInteractionPayload, string, string) {
	model := normalizeModel(req.Model, c.defaultModel)
	thinkingLevel := normalizeThinkingLevel(model, req.ThinkingLevel)

	sysInstr := strings.TrimSpace(req.SystemInstruction)
	if sysInstr == "" {
		sysInstr = defaultSystemInstruction
	}

	language := strings.TrimSpace(req.Language)
	if language == "" {
		language = defaultLanguage
	}

	voice := strings.TrimSpace(req.Voice)
	if voice == "" || strings.EqualFold(voice, "default") {
		voice = defaultVoice
	}

	enableSearch := true
	if req.EnableGoogleSearch != nil {
		enableSearch = *req.EnableGoogleSearch
	}
	enableClientTools := true
	if req.EnableClientTools != nil {
		enableClientTools = *req.EnableClientTools
	}

	// speech_config must be an array of objects when provided.
	// On Duplex 1, omitting speech_config uses the default voice Fola;
	// on gemini-live-1 and other models, explicitly pass Fola by default.
	var speech []speechConfigEntry
	if !isDuplexModel(model) || voice != defaultVoice {
		speech = []speechConfigEntry{{Voice: voice, Language: language}}
	}

	payload := createInteractionPayload{
		Model:             model,
		Store:             false, // Required for Live Interactions sessions.
		SystemInstruction: sysInstr,
		Tools:             buildSessionTools(enableSearch, enableClientTools),
		GenerationConfig: generationConfig{
			ThinkingLevel: thinkingLevel,
			SpeechConfig:  speech,
		},
	}
	return payload, model, thinkingLevel
}

// CreateLiveSession creates a store:false Live Interaction on v1beta and mints
// an interaction-scoped ephemeral auth_token for the browser WebRTC client.
func (c *interactionsClient) CreateLiveSession(ctx context.Context, req CreateSessionRequest) (CreateSessionResponse, error) {
	payload, model, thinkingLevel := c.buildCreatePayload(req)

	var created createInteractionResponse
	if err := c.postJSON(ctx, c.baseURL+"/interactions", payload, &created); err != nil {
		return CreateSessionResponse{}, fmt.Errorf("create live interaction: %w", err)
	}
	if strings.TrimSpace(created.ID) == "" {
		return CreateSessionResponse{}, errors.New("create live interaction: response missing id")
	}

	tokenURL := c.baseURL + "/interactions/" + url.PathEscape(created.ID) + "/auth_tokens"
	var tokenResp createAuthTokenResponse
	if err := c.postJSON(ctx, tokenURL, struct{}{}, &tokenResp); err != nil {
		return CreateSessionResponse{}, fmt.Errorf("mint ephemeral auth token: %w", err)
	}
	if strings.TrimSpace(tokenResp.AuthToken) == "" {
		return CreateSessionResponse{}, errors.New("mint ephemeral auth token: response missing auth_token")
	}

	return CreateSessionResponse{
		InteractionID: created.ID,
		AuthToken:     tokenResp.AuthToken,
		ExpiresAt:     tokenResp.ExpiresAt,
		Model:         model,
		ThinkingLevel: thinkingLevel,
		WebRTCURL:     c.baseURL + "/interactions/" + url.PathEscape(created.ID) + ":webrtc",
	}, nil
}

func (c *interactionsClient) postJSON(ctx context.Context, endpoint string, body any, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return fmt.Errorf("marshal request: %w", err)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("x-goog-api-key", c.apiKey)

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return fmt.Errorf("send request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxAPIResponseBytes))
	if err != nil {
		return fmt.Errorf("read response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		detail := strings.TrimSpace(string(respBytes))
		if len(detail) > 400 {
			detail = detail[:400] + "..."
		}
		return fmt.Errorf("API returned HTTP %d: %s", resp.StatusCode, detail)
	}
	if err := json.Unmarshal(respBytes, out); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	return nil
}
