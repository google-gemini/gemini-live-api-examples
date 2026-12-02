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
	"testing"

	"google.golang.org/genai"
)

func TestBuildConnectConfig(t *testing.T) {
	cfg := buildConnectConfig(cliOptions{
		Model:         defaultModel,
		Voice:         "Fola",
		ThinkingLevel: "MINIMAL",
	})
	if len(cfg.ResponseModalities) != 1 || cfg.ResponseModalities[0] != genai.ModalityAudio {
		t.Fatalf("ResponseModalities = %v, want [AUDIO]", cfg.ResponseModalities)
	}
	if cfg.SpeechConfig == nil || cfg.SpeechConfig.VoiceConfig.PrebuiltVoiceConfig.VoiceName != "Fola" {
		t.Fatalf("VoiceName mismatch: %+v", cfg.SpeechConfig)
	}
	if cfg.ThinkingConfig != nil {
		t.Errorf("expected nil ThinkingConfig for MINIMAL, got %+v", cfg.ThinkingConfig)
	}

	deep := buildConnectConfig(cliOptions{
		Model:         defaultModel,
		Voice:         "Puck",
		ThinkingLevel: "medium",
	})
	if deep.ThinkingConfig == nil || deep.ThinkingConfig.ThinkingLevel != genai.ThinkingLevel("MEDIUM") {
		t.Errorf("ThinkingConfig = %+v, want MEDIUM", deep.ThinkingConfig)
	}
}

func TestPCMRingReadWriteClear(t *testing.T) {
	var r pcmRing
	r.Write([]byte{1, 2, 3, 4})
	dst := make([]byte, 6)
	r.ReadInto(dst)
	want := []byte{1, 2, 3, 4, 0, 0}
	for i := range want {
		if dst[i] != want[i] {
			t.Fatalf("dst[%d] = %d, want %d", i, dst[i], want[i])
		}
	}
	r.Write([]byte{9, 8, 7})
	r.Clear()
	r.ReadInto(dst[:3])
	for i := 0; i < 3; i++ {
		if dst[i] != 0 {
			t.Fatalf("expected silence after Clear, got %v", dst[:3])
		}
	}
}
