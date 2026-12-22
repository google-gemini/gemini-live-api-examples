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

import { LiveWebRTCClient, isDuplexModel } from "./webrtc-client.js";

const el = (id) => document.getElementById(id);

const modelSelect = el("model-select");
const thinkingSelect = el("thinking-select");
const voiceInput = el("voice-input");
const languageInput = el("language-input");
const systemInstructionInput = el("system-instruction");
const googleSearchToggle = el("google-search-toggle");
const clientToolsToggle = el("client-tools-toggle");
const cameraAtConnectToggle = el("camera-at-connect-toggle");
const duplexNotice = el("duplex-notice");
const duplexConsentCheckbox = el("duplex-consent-checkbox");

const connectBtn = el("connect-btn");
const disconnectBtn = el("disconnect-btn");
const muteBtn = el("mute-btn");
const cameraBtn = el("camera-btn");
const screenBtn = el("screen-btn");

const phaseBadge = el("phase-badge");
const interactionStatusEl = el("interaction-status");
const sessionMetaEl = el("session-meta");
const captionsStage = el("captions-stage");
const videoWrapper = el("video-wrapper");
const videoPreview = el("video-preview");
const textForm = el("text-form");
const textInput = el("text-input");
const sendTextBtn = el("send-text-btn");
const activityLog = el("activity-log");
const clearActivityBtn = el("clear-activity-btn");
const remoteAudio = el("remote-audio");

let currentPhase = "offline";
let activeVideoMode = "none";

function syncModelConstraints() {
  const duplex = isDuplexModel(modelSelect.value);
  duplexNotice.hidden = !duplex;

  const minimalOpt = thinkingSelect.querySelector('option[value="minimal"]');
  if (minimalOpt) {
    minimalOpt.disabled = duplex;
    minimalOpt.hidden = duplex;
  }
  if (duplex && thinkingSelect.value === "minimal") {
    thinkingSelect.value = "medium";
  } else if (!duplex && thinkingSelect.value === "medium" && currentPhase === "offline") {
    thinkingSelect.value = "low";
  }

  updateControls();
}

function updateControls() {
  const connected = currentPhase === "connected" || currentPhase === "reconnecting";
  const busy = currentPhase === "connecting";
  const duplex = isDuplexModel(modelSelect.value);
  const needsConsent = duplex && !duplexConsentCheckbox.checked;

  connectBtn.disabled = connected || busy || needsConsent;
  disconnectBtn.disabled = !connected;
  muteBtn.disabled = !connected;
  cameraBtn.disabled = !connected;
  screenBtn.disabled = !connected;

  modelSelect.disabled = connected || busy;
  thinkingSelect.disabled = connected || busy;
  voiceInput.disabled = connected || busy;
  languageInput.disabled = connected || busy;
  systemInstructionInput.disabled = connected || busy;
  googleSearchToggle.disabled = connected || busy;
  clientToolsToggle.disabled = connected || busy;
  cameraAtConnectToggle.disabled = connected || busy;

  const allowText = connected && !duplex;
  textInput.disabled = !allowText;
  sendTextBtn.disabled = !allowText;
  textInput.placeholder = duplex
    ? "Discrete text turns are not supported on gemini-live-duplex-1."
    : "Send a discrete text turn (gemini-live-1 only)...";

  cameraBtn.textContent =
    activeVideoMode === "native-camera" || activeVideoMode === "datachannel-camera"
      ? "Stop Camera"
      : "Camera (1 FPS)";
  screenBtn.textContent =
    activeVideoMode === "datachannel-screen"
      ? "Stop Screen Share"
      : "Screen Share (1 FPS)";
}

function renderCaptions(rows) {
  captionsStage.replaceChildren();
  if (!rows || rows.length === 0) {
    const p = document.createElement("p");
    p.className = "placeholder";
    p.textContent = "Connect and speak to see live rolling captions.";
    captionsStage.appendChild(p);
    return;
  }

  for (const row of rows) {
    const div = document.createElement("div");
    div.className = `caption-row ${row.source}`;

    const speaker = document.createElement("span");
    speaker.className = "caption-speaker";
    speaker.textContent = row.source === "user" ? "You:" : "Gemini:";

    const body = document.createElement("span");
    body.textContent = row.finalText;

    if (row.interimText) {
      const interim = document.createElement("span");
      interim.className = "caption-interim";
      interim.textContent = (row.finalText ? " " : "") + row.interimText;
      body.appendChild(interim);
    }

    div.append(speaker, body);
    captionsStage.appendChild(div);
  }
}

function appendActivity(entry) {
  const li = document.createElement("li");
  li.className = `activity-item ${entry.kind}`;

  const head = document.createElement("div");
  head.className = "activity-head";

  const label = document.createElement("span");
  label.textContent = entry.label;

  const time = document.createElement("span");
  time.className = "activity-time";
  time.textContent = entry.timestamp.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const detail = document.createElement("div");
  detail.className = "activity-detail";
  detail.textContent = entry.detail;

  head.append(label, time);
  li.append(head, detail);
  activityLog.prepend(li);
}

const client = new LiveWebRTCClient({
  onPhaseChange(phase, detail) {
    currentPhase = phase;
    phaseBadge.className = `badge badge-${phase}`;
    phaseBadge.textContent = detail || phase;
    if (phase === "offline") {
      muteBtn.textContent = "Mute Mic";
      sessionMetaEl.textContent = "Not connected";
    }
    updateControls();
  },
  onInteractionStatus(status) {
    interactionStatusEl.textContent = status;
  },
  onSessionMeta(meta) {
    const suffix = meta.reconnectCount > 0 ? ` · reconnect #${meta.reconnectCount}` : "";
    sessionMetaEl.textContent = `${meta.model} · ${meta.thinkingLevel}${suffix}`;
  },
  onCaptionsChange(rows) {
    renderCaptions(rows);
  },
  onVideoStateChange(mode, stream) {
    activeVideoMode = mode;
    if (stream && mode !== "none") {
      videoPreview.srcObject = stream;
      videoWrapper.hidden = false;
    } else {
      videoPreview.srcObject = null;
      videoWrapper.hidden = true;
    }
    updateControls();
  },
  onUsageUpdate(usage) {
    el("usage-audio").textContent = `${usage.audioSeconds.toFixed(1)}s`;
    el("usage-av").textContent = `${usage.audioVideoSeconds.toFixed(1)}s`;
    el("usage-in").textContent = String(usage.inputTokens);
    el("usage-out").textContent = String(usage.outputTokens);
    el("usage-thought").textContent = String(usage.thoughtTokens);
  },
  onActivity(entry) {
    appendActivity(entry);
  },
  onThemeChanged(theme) {
    appendActivity({
      kind: "system",
      label: "Theme Updated",
      detail: `Applied "${theme}" accent theme.`,
      timestamp: new Date(),
    });
  },
});

modelSelect.addEventListener("change", syncModelConstraints);
duplexConsentCheckbox.addEventListener("change", updateControls);

connectBtn.addEventListener("click", async () => {
  try {
    await client.start({
      model: modelSelect.value,
      thinkingLevel: thinkingSelect.value,
      voice: voiceInput.value.trim(),
      language: languageInput.value.trim(),
      systemInstruction: systemInstructionInput.value.trim(),
      enableGoogleSearch: googleSearchToggle.checked,
      enableClientTools: clientToolsToggle.checked,
      enableCameraAtConnect: cameraAtConnectToggle.checked,
      audioElement: remoteAudio,
    });
  } catch (error) {
    appendActivity({
      kind: "error",
      label: "Connection Failed",
      detail: error instanceof Error ? error.message : String(error),
      timestamp: new Date(),
    });
  }
});

disconnectBtn.addEventListener("click", () => {
  void client.stop();
});

muteBtn.addEventListener("click", () => {
  const muted = client.setMuted(!client.isMuted);
  muteBtn.textContent = muted ? "Unmute Mic" : "Mute Mic";
});

cameraBtn.addEventListener("click", async () => {
  try {
    await client.toggleCamera();
  } catch (error) {
    appendActivity({
      kind: "error",
      label: "Camera Error",
      detail: error instanceof Error ? error.message : String(error),
      timestamp: new Date(),
    });
  }
});

screenBtn.addEventListener("click", async () => {
  try {
    await client.toggleScreenShare();
  } catch (error) {
    appendActivity({
      kind: "error",
      label: "Screen Share Error",
      detail: error instanceof Error ? error.message : String(error),
      timestamp: new Date(),
    });
  }
});

textForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = textInput.value.trim();
  if (!value) return;
  try {
    client.sendText(value);
    textInput.value = "";
  } catch (error) {
    appendActivity({
      kind: "error",
      label: "Text Turn Error",
      detail: error instanceof Error ? error.message : String(error),
      timestamp: new Date(),
    });
  }
});

clearActivityBtn.addEventListener("click", () => {
  activityLog.replaceChildren();
});

window.addEventListener("beforeunload", () => {
  if (currentPhase === "connected" || currentPhase === "reconnecting") {
    client.sendEvent({ event_type: "interaction.complete" });
  }
});

syncModelConstraints();
