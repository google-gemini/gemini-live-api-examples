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
	"testing"

	"google.golang.org/genai"
)

func TestBuildConnectConfig(t *testing.T) {
	tests := []struct {
		name              string
		opts              cliOptions
		wantVoice         string
		wantThinkingLevel genai.ThinkingLevel
	}{
		{
			name:              "minimal_omits_thinking_config",
			opts:              cliOptions{Model: defaultModel, Voice: "Fola", ThinkingLevel: "MINIMAL"},
			wantVoice:         "Fola",
			wantThinkingLevel: "",
		},
		{
			name:              "medium_sets_uppercase_thinking_level",
			opts:              cliOptions{Model: defaultModel, Voice: "Puck", ThinkingLevel: "medium"},
			wantVoice:         "Puck",
			wantThinkingLevel: genai.ThinkingLevel("MEDIUM"),
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := buildConnectConfig(tc.opts)
			if len(cfg.ResponseModalities) != 1 || cfg.ResponseModalities[0] != genai.ModalityAudio {
				t.Fatalf("buildConnectConfig(%+v).ResponseModalities = %v, want [%q]",
					tc.opts, cfg.ResponseModalities, genai.ModalityAudio)
			}
			gotVoice := ""
			if cfg.SpeechConfig != nil && cfg.SpeechConfig.VoiceConfig != nil && cfg.SpeechConfig.VoiceConfig.PrebuiltVoiceConfig != nil {
				gotVoice = cfg.SpeechConfig.VoiceConfig.PrebuiltVoiceConfig.VoiceName
			}
			if gotVoice != tc.wantVoice {
				t.Errorf("buildConnectConfig(%+v).VoiceName = %q, want %q", tc.opts, gotVoice, tc.wantVoice)
			}
			var gotThinking genai.ThinkingLevel
			if cfg.ThinkingConfig != nil {
				gotThinking = cfg.ThinkingConfig.ThinkingLevel
			}
			if gotThinking != tc.wantThinkingLevel {
				t.Errorf("buildConnectConfig(%+v).ThinkingLevel = %q, want %q",
					tc.opts, gotThinking, tc.wantThinkingLevel)
			}
		})
	}
}

func TestPCMRing_ReadWriteClear(t *testing.T) {
	ring := newPCMRing(4)
	// Below prebuffer threshold: ReadInto yields silence until primed.
	ring.Write([]byte{1, 2})
	pre := make([]byte, 2)
	ring.ReadInto(pre)
	if !bytes.Equal(pre, []byte{0, 0}) {
		t.Errorf("pcmRing.ReadInto(len=2) before prebuffer reached = %v, want [0 0]", pre)
	}

	// Writing 2 more bytes reaches prebuffer=4 and primes playback.
	ring.Write([]byte{3, 4})
	got := make([]byte, 6)
	ring.ReadInto(got)
	want := []byte{1, 2, 3, 4, 0, 0}
	if !bytes.Equal(got, want) {
		t.Errorf("pcmRing.ReadInto(len=6) after Write([1 2 3 4]) = %v, want %v", got, want)
	}

	ring.Write([]byte{9, 8, 7, 6})
	ring.Clear()
	gotAfterClear := make([]byte, 3)
	ring.ReadInto(gotAfterClear)
	wantSilence := []byte{0, 0, 0}
	if !bytes.Equal(gotAfterClear, wantSilence) {
		t.Errorf("pcmRing.ReadInto(len=3) after Clear() = %v, want %v", gotAfterClear, wantSilence)
	}
}
