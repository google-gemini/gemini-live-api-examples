import "./styles.css";
import {
  DEFAULT_THINKING_LEVEL,
  isDuplexModel,
  type LiveModelId,
  type ThinkingLevel,
} from "../shared/tools.js";
import {
  LiveWebRtcClient,
  type ActiveVideoMode,
  type ActivityEntry,
  type ConnectionPhase,
  type UsageSnapshot,
} from "./liveClient.js";
import type { CaptionRow } from "./rollingCaptions.js";

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element #${id}`);
  }
  return el as T;
}

const els = {
  sidebar: byId<HTMLElement>("sidebar"),
  sidebarBackdrop: byId<HTMLElement>("sidebarBackdrop"),
  sidebarToggleBtn: byId<HTMLButtonElement>("sidebarToggleBtn"),
  sidebarCloseBtn: byId<HTMLButtonElement>("sidebarCloseBtn"),
  sidebarBadge: byId<HTMLSpanElement>("sidebarBadge"),

  modelSelect: byId<HTMLSelectElement>("modelSelect"),
  modelHint: byId<HTMLParagraphElement>("modelHint"),
  customModelField: byId<HTMLDivElement>("customModelField"),
  customModelInput: byId<HTMLInputElement>("customModelInput"),
  duplexNotice: byId<HTMLDivElement>("duplexNotice"),
  duplexConsentCheckbox: byId<HTMLInputElement>("duplexConsentCheckbox"),
  thinkingLevelSelect: byId<HTMLSelectElement>("thinkingLevelSelect"),
  thinkingHint: byId<HTMLParagraphElement>("thinkingHint"),
  voiceSelect: byId<HTMLSelectElement>("voiceSelect"),
  languageSelect: byId<HTMLSelectElement>("languageSelect"),
  systemInstructionInput: byId<HTMLTextAreaElement>("systemInstructionInput"),
  enableGoogleSearch: byId<HTMLInputElement>("enableGoogleSearch"),
  enableClientTools: byId<HTMLInputElement>("enableClientTools"),

  micSelect: byId<HTMLSelectElement>("micSelect"),
  cameraSelect: byId<HTMLSelectElement>("cameraSelect"),
  startWithCamera: byId<HTMLInputElement>("startWithCamera"),
  volumeSlider: byId<HTMLInputElement>("volumeSlider"),
  volumeValue: byId<HTMLSpanElement>("volumeValue"),

  statusDot: byId<HTMLSpanElement>("statusDot"),
  connectionStatusText: byId<HTMLSpanElement>("connectionStatusText"),
  errorBanner: byId<HTMLDivElement>("errorBanner"),
  errorBannerText: byId<HTMLSpanElement>("errorBannerText"),
  errorDismissBtn: byId<HTMLButtonElement>("errorDismissBtn"),
  remoteAudio: byId<HTMLAudioElement>("remoteAudio"),

  connectBtn: byId<HTMLButtonElement>("connectBtn"),
  disconnectBtn: byId<HTMLButtonElement>("disconnectBtn"),
  muteBtn: byId<HTMLButtonElement>("muteBtn"),
  cameraBtn: byId<HTMLButtonElement>("cameraBtn"),
  screenBtn: byId<HTMLButtonElement>("screenBtn"),

  activeModelChip: byId<HTMLSpanElement>("activeModelChip"),
  interactionStatusChip: byId<HTMLSpanElement>("interactionStatusChip"),
  captionsWindow: byId<HTMLDivElement>("captionsWindow"),
  interactionIdValue: byId<HTMLElement>("interactionIdValue"),
  reconnectCountValue: byId<HTMLElement>("reconnectCountValue"),
  usageSummaryValue: byId<HTMLElement>("usageSummaryValue"),

  videoPreviewCard: byId<HTMLDivElement>("videoPreviewCard"),
  videoModeBadge: byId<HTMLSpanElement>("videoModeBadge"),
  localVideoPreview: byId<HTMLVideoElement>("localVideoPreview"),

  activityList: byId<HTMLUListElement>("activityList"),
  clearActivityBtn: byId<HTMLButtonElement>("clearActivityBtn"),

  textForm: byId<HTMLFormElement>("textForm"),
  textInput: byId<HTMLInputElement>("textInput"),
  sendTextBtn: byId<HTMLButtonElement>("sendTextBtn"),
  composerNote: byId<HTMLParagraphElement>("composerNote"),
};

const CUSTOM_MODEL_OPTION = "__custom__";

function isCustomModelSelected(): boolean {
  return els.modelSelect.value === CUSTOM_MODEL_OPTION;
}

function getSelectedModel(): LiveModelId {
  if (isCustomModelSelected()) {
    return els.customModelInput.value.trim();
  }
  return els.modelSelect.value;
}

function showError(message: string | null): void {
  if (!message) {
    els.errorBanner.hidden = true;
    els.errorBannerText.textContent = "";
    return;
  }
  els.errorBannerText.textContent = message;
  els.errorBanner.hidden = false;
}

function updateModelConstraints(): void {
  const isCustom = isCustomModelSelected();
  els.customModelField.hidden = !isCustom;

  const model = getSelectedModel();
  const isDuplex = isDuplexModel(model);

  els.duplexNotice.hidden = !isDuplex;
  els.activeModelChip.textContent = model || "custom model";

  // Disable "minimal" thinking_level on Duplex 1 (rejected with INVALID_ARGUMENT).
  const minimalOption = els.thinkingLevelSelect.querySelector<HTMLOptionElement>(
    'option[value="minimal"]',
  );
  if (minimalOption) {
    minimalOption.disabled = isDuplex;
  }

  if (isDuplex && els.thinkingLevelSelect.value === "minimal") {
    els.thinkingLevelSelect.value = DEFAULT_THINKING_LEVEL["gemini-live-duplex-1"];
  }

  if (isDuplex) {
    els.modelHint.textContent =
      "Optimized for English with preset voices (default Fola). Performance, consistency, and voice quality in other languages may vary. For 70+ languages, use gemini-live-1.";
    els.thinkingHint.textContent =
      "Duplex 1 supports low, medium (default), or high. minimal is rejected with INVALID_ARGUMENT.";
  } else if (isCustom) {
    els.modelHint.textContent =
      "Enter any Live Interactions-compatible model ID to pass directly to interactions.create().";
    els.thinkingHint.textContent =
      "Choose a thinking_level supported by your custom model ID.";
  } else {
    els.modelHint.textContent =
      "Turn-based conversational audio & video with barge-in, 70+ languages, discrete text turns, and per-turn token usage.";
    els.thinkingHint.textContent =
      "Use minimal for lowest latency, or low/medium/high for deeper reasoning.";
  }

  syncComposerState();
}

function syncComposerState(): void {
  const connected = liveClient.isConnected;
  const activeModel = connected ? liveClient.activeModel : getSelectedModel();
  const duplex = isDuplexModel(activeModel);
  const textAllowed = connected && !duplex;

  els.textInput.disabled = !textAllowed;
  els.sendTextBtn.disabled = !textAllowed;

  if (duplex) {
    els.textInput.placeholder =
      "Discrete text turns are disabled on Duplex models (audio + 1 FPS video only)";
    els.composerNote.textContent =
      "Duplex models do not accept discrete text turns (input). Speak naturally into your microphone.";
  } else if (connected) {
    els.textInput.placeholder = "Type a discrete text turn and press Enter...";
    els.composerNote.textContent =
      "Press Enter to send a discrete text turn via session.send(text).";
  } else {
    els.textInput.placeholder =
      "Connect to send discrete text turns...";
    els.composerNote.textContent =
      "Discrete text turns (session.send(text)) are supported on gemini-live-1 and disabled on gemini-live-duplex-1.";
  }
}

function renderCaptions(rows: readonly CaptionRow[]): void {
  els.captionsWindow.replaceChildren();

  if (rows.length === 0) {
    const empty = document.createElement("div");
    empty.className = "captions-empty";

    const title = document.createElement("p");
    title.className = "empty-title";
    title.textContent = liveClient.isConnected
      ? "Listening..."
      : "Native WebRTC Live Session";

    const copy = document.createElement("p");
    copy.className = "empty-copy";
    copy.textContent = liveClient.isConnected
      ? "Start speaking to see overlapping user and Gemini transcripts in the 3-row Rolling Captions window."
      : "Click Connect WebRTC to mint an ephemeral token on the server (store: false) and talk directly with Gemini over WebRTC.";

    empty.append(title, copy);
    els.captionsWindow.append(empty);
    return;
  }

  for (const row of rows) {
    const rowEl = document.createElement("div");
    rowEl.className = "caption-row";

    const badge = document.createElement("span");
    badge.className = `caption-speaker source-${row.source}`;
    badge.textContent = row.source === "user" ? "YOU" : "GEMINI";

    const textEl = document.createElement("div");
    textEl.className = "caption-text";

    if (row.finalText) {
      const finalSpan = document.createElement("span");
      finalSpan.textContent = row.finalText;
      textEl.append(finalSpan);
    }

    if (row.interimText) {
      if (row.finalText) {
        textEl.append(document.createTextNode(" "));
      }
      const interimSpan = document.createElement("span");
      interimSpan.className = "caption-interim";
      interimSpan.textContent = row.interimText;
      textEl.append(interimSpan);
    }

    rowEl.append(badge, textEl);
    els.captionsWindow.append(rowEl);
  }
}

function appendActivity(entry: ActivityEntry): void {
  const item = document.createElement("li");
  item.className = `activity-item activity-${entry.kind}`;

  const tag = document.createElement("span");
  tag.className = "activity-tag";
  tag.textContent = entry.label;

  const text = document.createElement("span");
  text.className = "activity-text";
  text.textContent = entry.detail;

  item.append(tag, text);
  els.activityList.append(item);
  els.activityList.scrollTop = els.activityList.scrollHeight;
}

function formatUsage(usage: UsageSnapshot): string {
  const parts: string[] = [];

  if (usage.totalAudioSeconds !== undefined) {
    parts.push(`audio ${usage.totalAudioSeconds.toFixed(1)}s`);
  }
  if (usage.totalAudioVideoSeconds !== undefined) {
    parts.push(`audio+video ${usage.totalAudioVideoSeconds.toFixed(1)}s`);
  }
  if (usage.inputTokens !== undefined) {
    parts.push(`in ${usage.inputTokens} tok`);
  }
  if (usage.outputTokens !== undefined) {
    parts.push(`out ${usage.outputTokens} tok`);
  }
  if (usage.thoughtTokens !== undefined) {
    parts.push(`thinking ${usage.thoughtTokens} tok`);
  }
  if (usage.totalTokens !== undefined && parts.length === 0) {
    parts.push(`total ${usage.totalTokens} tok`);
  }

  if (parts.length === 0) {
    return isDuplexModel(usage.model)
      ? "Awaiting status_update cumulative duration..."
      : "Awaiting per-turn usage_update...";
  }
  return parts.join(" · ");
}

function updatePhaseUI(phase: ConnectionPhase, detail: string): void {
  els.connectionStatusText.textContent = detail;

  els.statusDot.classList.remove("online", "pending");
  if (phase === "connected") {
    els.statusDot.classList.add("online");
    els.sidebarBadge.textContent = "Live";
    els.sidebarBadge.className = "badge badge-online";
  } else if (phase === "connecting" || phase === "reconnecting") {
    els.statusDot.classList.add("pending");
    els.sidebarBadge.textContent =
      phase === "reconnecting" ? "Reconnecting" : "Connecting";
    els.sidebarBadge.className = "badge badge-pending";
  } else {
    els.sidebarBadge.textContent = "Offline";
    els.sidebarBadge.className = "badge badge-offline";
  }

  const isOnline = phase === "connected" || phase === "reconnecting";
  const isBusy = phase === "connecting";

  els.connectBtn.hidden = isOnline;
  els.connectBtn.disabled = isBusy;
  els.disconnectBtn.hidden = !isOnline;

  els.muteBtn.disabled = !isOnline;
  els.cameraBtn.disabled = !isOnline;
  els.screenBtn.disabled = !isOnline;

  // Lock pre-connect configuration controls while a session is active.
  els.modelSelect.disabled = isOnline || isBusy;
  els.customModelInput.disabled = isOnline || isBusy;
  els.thinkingLevelSelect.disabled = isOnline || isBusy;
  els.voiceSelect.disabled = isOnline || isBusy;
  els.languageSelect.disabled = isOnline || isBusy;
  els.systemInstructionInput.disabled = isOnline || isBusy;
  els.enableGoogleSearch.disabled = isOnline || isBusy;
  els.enableClientTools.disabled = isOnline || isBusy;
  els.startWithCamera.disabled = isOnline || isBusy;

  if (!isOnline) {
    els.muteBtn.setAttribute("aria-pressed", "false");
    els.muteBtn.textContent = "Mute Mic";
  }

  syncComposerState();
}

function updateVideoUI(mode: ActiveVideoMode, stream: MediaStream | null): void {
  const cameraActive =
    mode === "native-camera" || mode === "datachannel-camera";
  const screenActive = mode === "datachannel-screen";

  els.cameraBtn.setAttribute("aria-pressed", String(cameraActive));
  els.cameraBtn.textContent = cameraActive ? "Stop Camera" : "Camera On";

  els.screenBtn.setAttribute("aria-pressed", String(screenActive));
  els.screenBtn.textContent = screenActive ? "Stop Screen" : "Share Screen";

  if (mode === "none" || !stream) {
    els.videoPreviewCard.hidden = true;
    els.localVideoPreview.srcObject = null;
    return;
  }

  els.localVideoPreview.srcObject = stream;
  els.videoPreviewCard.hidden = false;

  if (mode === "native-camera") {
    els.videoModeBadge.textContent = "Camera · WebRTC RTP";
  } else if (mode === "datachannel-camera") {
    els.videoModeBadge.textContent = "Camera · DataChannel 1 FPS JPEG";
  } else {
    els.videoModeBadge.textContent = "Screen · DataChannel 1 FPS JPEG";
  }
}

const liveClient = new LiveWebRtcClient({
  onPhaseChange: updatePhaseUI,
  onCaptionsChange: renderCaptions,
  onActivity: appendActivity,
  onInteractionStatus: (status) => {
    els.interactionStatusChip.textContent = status;
  },
  onUsageUpdate: (usage) => {
    els.usageSummaryValue.textContent = formatUsage(usage);
  },
  onSessionMeta: (meta) => {
    els.interactionIdValue.textContent = meta.interactionId;
    els.activeModelChip.textContent = `${meta.model} · ${meta.thinkingLevel}`;
    els.reconnectCountValue.textContent = String(meta.reconnectCount);
  },
  onVideoStateChange: updateVideoUI,
});

async function populateMediaDevices(): Promise<void> {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const prevMic = els.micSelect.value;
    const prevCam = els.cameraSelect.value;

    els.micSelect.innerHTML = '<option value="">Default Microphone</option>';
    els.cameraSelect.innerHTML = '<option value="">Default Camera</option>';

    for (const device of devices) {
      if (device.kind === "audioinput") {
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent =
          device.label || `Microphone (${device.deviceId.slice(0, 8)})`;
        els.micSelect.append(option);
      } else if (device.kind === "videoinput") {
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent =
          device.label || `Camera (${device.deviceId.slice(0, 8)})`;
        els.cameraSelect.append(option);
      }
    }

    if (prevMic) els.micSelect.value = prevMic;
    if (prevCam) els.cameraSelect.value = prevCam;
  } catch (error) {
    console.warn("Unable to enumerate media devices:", error);
  }
}

function applyVolume(): void {
  const pct = Number(els.volumeSlider.value);
  els.remoteAudio.volume = Math.max(0, Math.min(1, pct / 100));
  els.volumeValue.textContent = `${pct}%`;
}

const drawerMediaQuery = window.matchMedia("(max-width: 1040px)");

function syncSidebarStateForViewport(): void {
  if (drawerMediaQuery.matches) {
    const isOpen = els.sidebar.classList.contains("open");
    els.sidebarBackdrop.hidden = !isOpen;
    els.sidebarToggleBtn.setAttribute("aria-expanded", String(isOpen));
  } else {
    els.sidebar.classList.remove("open");
    els.sidebarBackdrop.hidden = true;
    const collapsed = els.sidebar.classList.contains("collapsed");
    els.sidebarToggleBtn.setAttribute("aria-expanded", String(!collapsed));
  }
}

function closeDrawer(): void {
  if (!drawerMediaQuery.matches) return;
  els.sidebar.classList.remove("open");
  els.sidebarBackdrop.hidden = true;
  els.sidebarToggleBtn.setAttribute("aria-expanded", "false");
}

function toggleSidebar(): void {
  if (drawerMediaQuery.matches) {
    const opening = !els.sidebar.classList.contains("open");
    els.sidebar.classList.toggle("open", opening);
    els.sidebarBackdrop.hidden = !opening;
    els.sidebarToggleBtn.setAttribute("aria-expanded", String(opening));
  } else {
    const collapsed = els.sidebar.classList.toggle("collapsed");
    els.sidebarToggleBtn.setAttribute("aria-expanded", String(!collapsed));
  }
}

els.sidebarToggleBtn.addEventListener("click", toggleSidebar);
els.sidebarCloseBtn.addEventListener("click", toggleSidebar);
els.sidebarBackdrop.addEventListener("click", closeDrawer);
els.errorDismissBtn.addEventListener("click", () => showError(null));
drawerMediaQuery.addEventListener("change", syncSidebarStateForViewport);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && els.sidebar.classList.contains("open")) {
    closeDrawer();
    els.sidebarToggleBtn.focus();
  }
});

els.modelSelect.addEventListener("change", () => {
  showError(null);
  updateModelConstraints();
  if (isCustomModelSelected()) {
    els.customModelInput.focus();
  }
});

els.customModelInput.addEventListener("input", () => {
  showError(null);
  updateModelConstraints();
});

els.volumeSlider.addEventListener("input", applyVolume);

els.connectBtn.addEventListener("click", async () => {
  showError(null);
  const model = getSelectedModel();

  if (!model) {
    showError("Please enter a custom model ID before connecting.");
    els.customModelInput.focus();
    return;
  }

  if (isDuplexModel(model) && !els.duplexConsentCheckbox.checked) {
    showError(
      "Please acknowledge the Gemini Live Duplex 1 continuous audio/video capture notice before connecting.",
    );
    els.duplexConsentCheckbox.focus();
    return;
  }

  try {
    await liveClient.connect({
      model,
      thinkingLevel: els.thinkingLevelSelect.value as ThinkingLevel,
      voice: els.voiceSelect.value,
      language: els.languageSelect.value,
      systemInstruction: els.systemInstructionInput.value,
      enableGoogleSearch: els.enableGoogleSearch.checked,
      enableClientTools: els.enableClientTools.checked,
      audioElement: els.remoteAudio,
      enableCameraAtConnect: els.startWithCamera.checked,
      micDeviceId: els.micSelect.value || undefined,
      cameraDeviceId: els.cameraSelect.value || undefined,
    });
    // Re-enumerate devices now that permissions were granted so human-readable labels appear.
    await populateMediaDevices();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showError(message);
    appendActivity({
      kind: "error",
      label: "Connect Failed",
      detail: message,
      timestamp: new Date(),
    });
  }
});

els.disconnectBtn.addEventListener("click", async () => {
  showError(null);
  await liveClient.stop();
});

els.muteBtn.addEventListener("click", () => {
  const nextMuted = liveClient.setMuted(!liveClient.muted);
  els.muteBtn.setAttribute("aria-pressed", String(nextMuted));
  els.muteBtn.textContent = nextMuted ? "Unmute Mic" : "Mute Mic";
});

els.cameraBtn.addEventListener("click", async () => {
  showError(null);
  try {
    await liveClient.toggleCamera(els.cameraSelect.value || undefined);
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  }
});

els.screenBtn.addEventListener("click", async () => {
  showError(null);
  try {
    await liveClient.toggleScreenShare();
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  }
});

// IME-safe Enter-to-submit handling for single-line text input.
els.textInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    els.textForm.requestSubmit();
  }
});

els.textForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError(null);
  const text = els.textInput.value.trim();
  if (!text) return;

  try {
    await liveClient.sendText(text);
    els.textInput.value = "";
  } catch (error) {
    showError(error instanceof Error ? error.message : String(error));
  }
});

els.clearActivityBtn.addEventListener("click", () => {
  els.activityList.replaceChildren();
});

window.addEventListener("beforeunload", () => {
  if (liveClient.isConnected) {
    void liveClient.stop();
  }
});

// Initial UI setup
syncSidebarStateForViewport();
applyVolume();
updateModelConstraints();
renderCaptions([]);
void populateMediaDevices();
