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

import { RollingCaptionsManager } from "./rolling-captions.js";
import { executeClientTool } from "./tools.js";
import { DataChannelVideoSender } from "./video-sender.js";

const utf8Decoder = new TextDecoder("utf-8");
const ICE_GATHER_TIMEOUT_MS = 4000;
const COMPLETE_DRAIN_TIMEOUT_MS = 1200;
const MAX_DC_BUFFERED_BYTES = 256 * 1024;

export function isDuplexModel(model) {
  return String(model || "").toLowerCase().includes("duplex");
}

/**
 * Normalizes :webrtc SDP answers for strict RFC 8839 parsers:
 * strips non-standard `ssltcp` candidates, synthesizes missing foundations,
 * and canonicalizes CRLF line endings.
 */
export function normalizeAnswerSdp(sdp) {
  const lines = String(sdp || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (i === lines.length - 1 && line === "") continue;
    if (line.startsWith("a=candidate:")) {
      const after = line.slice("a=candidate:".length);
      const trimmed = after.trim();
      const parts = trimmed.split(/\s+/);
      const transportNoFoundation = parts[1]?.toLowerCase();
      const transportWithFoundation = parts[2]?.toLowerCase();
      if (
        transportNoFoundation === "ssltcp" ||
        transportWithFoundation === "ssltcp"
      ) {
        continue;
      }
      if (
        after.startsWith(" ") &&
        (transportNoFoundation === "udp" || transportNoFoundation === "tcp")
      ) {
        line = `a=candidate:f${i} ${trimmed}`;
      }
    }
    out.push(line);
  }
  return out.length > 0 ? `${out.join("\r\n")}\r\n` : "";
}

async function decodeDataChannelPayload(data) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return utf8Decoder.decode(data);
  if (ArrayBuffer.isView(data)) {
    return utf8Decoder.decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return await data.text();
  }
  return String(data);
}

function waitForIceGathering(pc, timeoutMs = ICE_GATHER_TIMEOUT_MS) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(done, timeoutMs);
    function done() {
      window.clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onStateChange);
      resolve();
    }
    function onStateChange() {
      if (pc.iceGatheringState === "complete") done();
    }
    pc.addEventListener("icegatheringstatechange", onStateChange);
  });
}

function emptyUsage() {
  return {
    audioSeconds: 0,
    audioVideoSeconds: 0,
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
  };
}

function asNumber(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Native browser RTCPeerConnection client for the Gemini Live Interactions API
 * (`v1beta`). Fetches an ephemeral token from the Go backend (`POST /api/session`)
 * and connects directly to Google's `:webrtc` endpoint with zero JS build tools.
 */
export class LiveWebRTCClient {
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.captions = new RollingCaptionsManager();

    this.pc = null;
    this.clientDc = null;
    this.serverDc = null;
    this.audioElement = null;
    this.mediaStream = null;
    this.videoSender = null;
    this.activeVideoMode = "none";

    this.interactionId = "";
    this.authToken = "";
    this.webrtcUrl = "";
    this.model = "gemini-live-1";
    this.thinkingLevel = "low";
    this.reconnectCount = 0;
    this.isMuted = false;
    this.isClosing = false;
    this.reconnecting = false;

    this.committedUsage = emptyUsage();
    this.legUsage = emptyUsage();
    this.completionResolve = null;
    this.inboxChain = Promise.resolve();
  }

  async start(options) {
    if (this.pc) {
      throw new Error("A live session is already active.");
    }
    this.isClosing = false;
    this.reconnecting = false;
    this.isMuted = false;
    this.reconnectCount = 0;
    this.committedUsage = emptyUsage();
    this.legUsage = emptyUsage();
    this.captions.clear();
    this.callbacks.onCaptionsChange(this.captions.getRows());
    this.audioElement = options.audioElement;

    this.callbacks.onPhaseChange("connecting", "Requesting microphone...");
    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: options.enableCameraAtConnect
        ? { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 1, max: 1 } }
        : false,
    });

    this.callbacks.onPhaseChange("connecting", "Minting ephemeral token via Go server...");
    let sessionResp;
    try {
      const res = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: options.model,
          thinkingLevel: options.thinkingLevel,
          voice: options.voice,
          language: options.language,
          systemInstruction: options.systemInstruction,
          enableGoogleSearch: options.enableGoogleSearch,
          enableClientTools: options.enableClientTools,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `POST /api/session failed (HTTP ${res.status})`);
      }
      sessionResp = data;
    } catch (error) {
      this.releaseAllMedia();
      this.callbacks.onPhaseChange("offline", "Token minting failed");
      throw error;
    }

    this.interactionId = sessionResp.interactionId;
    this.authToken = sessionResp.authToken;
    this.webrtcUrl =
      sessionResp.webrtcUrl ||
      `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(this.interactionId)}:webrtc`;
    this.model = sessionResp.model || options.model || "gemini-live-1";
    this.thinkingLevel = sessionResp.thinkingLevel || options.thinkingLevel || "low";

    this.callbacks.onSessionMeta({
      interactionId: this.interactionId,
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      reconnectCount: this.reconnectCount,
    });

    this.callbacks.onPhaseChange("connecting", "Negotiating WebRTC SDP...");
    try {
      await this.establishWebRtcLeg();
    } catch (error) {
      this.releaseAllMedia();
      this.callbacks.onPhaseChange("offline", "WebRTC handshake failed");
      throw error;
    }

    if (this.mediaStream.getVideoTracks().length > 0) {
      this.activeVideoMode = "native-camera";
      this.callbacks.onVideoStateChange("native-camera", this.mediaStream);
    } else {
      this.activeVideoMode = "none";
      this.callbacks.onVideoStateChange("none", null);
    }

    this.callbacks.onPhaseChange("connected", `Connected (${this.model})`);
    this.callbacks.onInteractionStatus("connected");
    this.emitActivity(
      "system",
      "Connected",
      `Native WebRTC established for ${this.model} (thinking_level=${this.thinkingLevel}).`,
    );
  }

  async establishWebRtcLeg() {
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });

    // Attach microphone (and optional initial camera) RTP tracks.
    for (const track of this.mediaStream.getTracks()) {
      track.enabled = track.kind === "audio" ? !this.isMuted : true;
      pc.addTrack(track, this.mediaStream);
    }

    // Play remote model audio track directly through the HTMLAudioElement.
    pc.addEventListener("track", (event) => {
      if (!this.audioElement) return;
      const stream = event.streams[0] || new MediaStream([event.track]);
      this.audioElement.srcObject = stream;
      void this.audioElement.play().catch(() => {
        // Autoplay policy is satisfied by the Connect click user gesture.
      });
    });

    // Client-initiated "events" DataChannel (id=0) for outbound JSON control frames.
    const clientDc = pc.createDataChannel("events");
    clientDc.addEventListener("message", (event) => this.enqueueIncoming(event.data));

    // Server-initiated "events" DataChannel (id=1): Google's :webrtc server sends
    // transcripts, tool calls, usage, and lifecycle events as UTF-8 binary frames here.
    pc.addEventListener("datachannel", (event) => {
      if (event.channel.label === "events") {
        this.serverDc = event.channel;
        event.channel.addEventListener("message", (msg) =>
          this.enqueueIncoming(msg.data),
        );
      }
    });

    pc.addEventListener("connectionstatechange", () => {
      if (this.isClosing || this.reconnecting || this.pc !== pc) return;
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.emitActivity(
          "error",
          "WebRTC Disconnected",
          `Peer connection entered state "${pc.connectionState}".`,
        );
        void this.cleanupLocal("Session closed");
      }
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const url = new URL(this.webrtcUrl);
    url.searchParams.set("auth_token", this.authToken);

    const sdpRes = await fetch(url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ offer_sdp: pc.localDescription.sdp }),
    });
    if (!sdpRes.ok) {
      pc.close();
      const detail = (await sdpRes.text().catch(() => "")).slice(0, 300);
      throw new Error(`:webrtc SDP exchange failed (HTTP ${sdpRes.status}): ${detail}`);
    }
    const sdpJson = await sdpRes.json();
    const rawAnswer = sdpJson.answer_sdp || sdpJson.answerSdp;
    if (!rawAnswer) {
      pc.close();
      throw new Error(":webrtc response did not include answer_sdp.");
    }

    await pc.setRemoteDescription({
      type: "answer",
      sdp: normalizeAnswerSdp(rawAnswer),
    });

    // Wait briefly for the outbound "events" DataChannel to open.
    if (clientDc.readyState !== "open") {
      await new Promise((resolve) => {
        const timer = window.setTimeout(resolve, 3000);
        clientDc.addEventListener(
          "open",
          () => {
            window.clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }

    this.pc = pc;
    this.clientDc = clientDc;
  }

  sendEvent(payload) {
    if (!this.clientDc || this.clientDc.readyState !== "open") return false;
    if (this.clientDc.bufferedAmount > MAX_DC_BUFFERED_BYTES) return false;
    this.clientDc.send(JSON.stringify(payload));
    return true;
  }

  /**
   * Soft-mutes microphone over RTP without renegotiating WebRTC.
   * Never sends `input.audio.*` events on the DataChannel.
   */
  setMuted(muted) {
    this.isMuted = Boolean(muted);
    if (this.mediaStream) {
      for (const track of this.mediaStream.getAudioTracks()) {
        track.enabled = !this.isMuted;
      }
    }
    this.emitActivity(
      "system",
      this.isMuted ? "Mic Muted" : "Mic Unmuted",
      this.isMuted
        ? "RTP audio track disabled (track.enabled = false)."
        : "RTP audio track active.",
    );
    return this.isMuted;
  }

  /**
   * Sends a discrete text turn over the "events" DataChannel (gemini-live-1 only).
   */
  sendText(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return;
    if (isDuplexModel(this.model)) {
      throw new Error(
        `${this.model} streams audio and 1 FPS video only; discrete text turns are not supported.`,
      );
    }
    const ok = this.sendEvent({
      event_type: "input",
      content: [{ type: "text", text: trimmed }],
    });
    if (!ok) {
      throw new Error("WebRTC events DataChannel is not open.");
    }
    this.emitActivity("user-text", "You (Text)", trimmed);
  }

  async toggleCamera() {
    if (!this.pc) throw new Error("Connect to a live session first.");
    if (
      this.activeVideoMode === "native-camera" ||
      this.activeVideoMode === "datachannel-camera"
    ) {
      this.stopAllVideo();
      this.emitActivity("system", "Camera Off", "Stopped and detached video track.");
      return;
    }

    this.stopAllVideo();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 1 } },
      audio: false,
    });
    await this.startDataChannelVideo("camera", stream);
    this.emitActivity(
      "system",
      "Camera On",
      "Streaming 1 FPS JPEGs (<46 KiB) over DataChannel via input.video.append.",
    );
  }

  async toggleScreenShare() {
    if (!this.pc) throw new Error("Connect to a live session first.");
    if (this.activeVideoMode === "datachannel-screen") {
      this.stopAllVideo();
      this.emitActivity("system", "Screen Share Off", "Stopped screen capture.");
      return;
    }

    this.stopAllVideo();
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 1 },
      audio: false,
    });
    await this.startDataChannelVideo("screen", stream);
    this.emitActivity(
      "system",
      "Screen Share On",
      "Streaming 1 FPS screen JPEGs (<46 KiB) over DataChannel via input.video.append.",
    );
  }

  async startDataChannelVideo(source, stream) {
    this.videoSender = new DataChannelVideoSender({
      source,
      stream,
      sendFrame: async (jpegBase64) => {
        this.sendEvent({
          event_type: "input.video.append",
          mime_type: "image/jpeg",
          data: jpegBase64,
        });
      },
      onEnded: () => {
        this.videoSender = null;
        this.activeVideoMode = "none";
        this.callbacks.onVideoStateChange("none", null);
        this.emitActivity("system", "Video Ended", "Capture track ended by browser.");
      },
      onError: (err) => {
        this.emitActivity("error", "Video Send Error", err.message);
      },
    });
    this.activeVideoMode =
      source === "camera" ? "datachannel-camera" : "datachannel-screen";
    this.callbacks.onVideoStateChange(this.activeVideoMode, stream);
    await this.videoSender.start();
  }

  /**
   * Stops DataChannel video and detaches any native WebRTC video track via
   * track.stop() + removeTrack so Duplex 1 drops back from audio+video billing.
   */
  stopAllVideo() {
    if (this.videoSender) {
      this.videoSender.stop();
      this.videoSender = null;
    }
    if (this.pc) {
      for (const sender of this.pc.getSenders()) {
        if (sender.track && sender.track.kind === "video") {
          sender.track.stop();
          try {
            this.pc.removeTrack(sender);
          } catch {
            void sender.replaceTrack(null).catch(() => {});
          }
        }
      }
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getVideoTracks()) {
        track.stop();
        this.mediaStream.removeTrack(track);
      }
    }
    this.activeVideoMode = "none";
    this.callbacks.onVideoStateChange("none", null);
  }

  /**
   * Ends the interaction cleanly via `interaction.complete` (essential for
   * duration-billed Duplex 1 sessions) and releases all local media devices.
   */
  async stop() {
    if (this.isClosing) return;
    this.isClosing = true;

    this.stopAllVideo();
    if (this.clientDc && this.clientDc.readyState === "open") {
      const drained = new Promise((resolve) => {
        this.completionResolve = resolve;
        window.setTimeout(resolve, COMPLETE_DRAIN_TIMEOUT_MS);
      });
      this.sendEvent({ event_type: "interaction.complete" });
      await drained;
      this.completionResolve = null;
    }

    await this.cleanupLocal("Disconnected");
    this.emitActivity(
      "system",
      "Session Ended",
      "Sent interaction.complete and released media tracks.",
    );
  }

  async cleanupLocal(detail) {
    this.isClosing = true;
    this.stopAllVideo();
    this.closePeer();
    this.releaseAllMedia();
    this.callbacks.onPhaseChange("offline", detail);
    this.callbacks.onInteractionStatus("disconnected");
  }

  closePeer() {
    try {
      this.clientDc?.close();
    } catch {
      // ignore
    }
    try {
      this.serverDc?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.clientDc = null;
    this.serverDc = null;
    this.pc = null;
  }

  releaseAllMedia() {
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }
    if (this.audioElement) {
      this.audioElement.srcObject = null;
    }
  }

  enqueueIncoming(data) {
    this.inboxChain = this.inboxChain.then(async () => {
      try {
        const text = await decodeDataChannelPayload(data);
        const parsed = JSON.parse(text);
        const events = Array.isArray(parsed?.events) ? parsed.events : [parsed];
        for (const ev of events) {
          if (ev && typeof ev === "object") {
            this.handleWireEvent(ev);
          }
        }
      } catch (err) {
        console.warn("Failed to decode DataChannel payload:", err);
      }
    });
  }

  handleWireEvent(event) {
    const eventType = event.event_type;
    if (!eventType) return;

    switch (eventType) {
      case "output.transcript.start":
        this.callbacks.onCaptionsChange(this.captions.handleStart(event));
        break;
      case "output.transcript.delta":
        this.callbacks.onCaptionsChange(this.captions.handleDelta(event));
        break;
      case "output.transcript.stop":
        this.callbacks.onCaptionsChange(this.captions.handleStop(event));
        break;
      case "output.interrupted":
        if (!isDuplexModel(this.model)) {
          this.callbacks.onCaptionsChange(this.captions.handleInterrupted());
          this.emitActivity("system", "Interrupted", "Model turn interrupted by user speech.");
        }
        break;
      case "interaction.status_update":
        if (typeof event.status === "string") {
          this.callbacks.onInteractionStatus(event.status);
        }
        if (event.usage) this.updateUsage(event.usage);
        break;
      case "usage_update":
      case "usage":
        this.updateUsage(event.usage || event);
        break;
      case "function_call":
        void this.handleFunctionCall(event);
        break;
      case "interaction.requires_reconnection":
        void this.warmReconnect();
        break;
      case "interaction.completed":
      case "interaction.cancelled":
      case "interaction.canceled":
        if (event.usage) this.updateUsage(event.usage);
        this.completionResolve?.();
        if (!this.isClosing) {
          this.emitActivity(
            "system",
            "Interaction Ended",
            `Server sent terminal event ${eventType}.`,
          );
          void this.cleanupLocal("Session ended");
        }
        break;
      case "error": {
        const msg =
          event.error?.message || event.message || JSON.stringify(event);
        this.emitActivity("error", "Server Error", String(msg));
        break;
      }
      // Safely ignore step.* and informational wrappers.
      case "step.start":
      case "step.delta":
      case "step.stop":
      case "interaction.created":
      case "interaction.connected":
      case "output.audio.start":
      default:
        break;
    }
  }

  updateUsage(raw) {
    if (!raw || typeof raw !== "object") return;
    const isDelta = !isDuplexModel(this.model) && raw.total_audio_seconds === undefined;

    const audioSec = asNumber(raw.total_audio_seconds);
    const avSec = asNumber(raw.total_audio_video_seconds);
    const inTok = asNumber(raw.total_input_tokens) ?? asNumber(raw.input_tokens);
    const outTok = asNumber(raw.total_output_tokens) ?? asNumber(raw.output_tokens);
    const thTok =
      asNumber(raw.total_thought_tokens) ??
      asNumber(raw.thinking_tokens) ??
      asNumber(raw.thought_tokens);
    const totTok = asNumber(raw.total_tokens);

    if (audioSec !== undefined) this.legUsage.audioSeconds = audioSec;
    if (avSec !== undefined) this.legUsage.audioVideoSeconds = avSec;
    if (inTok !== undefined) {
      this.legUsage.inputTokens = isDelta ? this.legUsage.inputTokens + inTok : inTok;
    }
    if (outTok !== undefined) {
      this.legUsage.outputTokens = isDelta ? this.legUsage.outputTokens + outTok : outTok;
    }
    if (thTok !== undefined) {
      this.legUsage.thoughtTokens = isDelta ? this.legUsage.thoughtTokens + thTok : thTok;
    }
    if (totTok !== undefined) {
      this.legUsage.totalTokens = isDelta ? this.legUsage.totalTokens + totTok : totTok;
    }

    this.callbacks.onUsageUpdate({
      model: this.model,
      audioSeconds: this.committedUsage.audioSeconds + this.legUsage.audioSeconds,
      audioVideoSeconds:
        this.committedUsage.audioVideoSeconds + this.legUsage.audioVideoSeconds,
      inputTokens: this.committedUsage.inputTokens + this.legUsage.inputTokens,
      outputTokens: this.committedUsage.outputTokens + this.legUsage.outputTokens,
      thoughtTokens: this.committedUsage.thoughtTokens + this.legUsage.thoughtTokens,
      totalTokens: this.committedUsage.totalTokens + this.legUsage.totalTokens,
    });
  }

  async warmReconnect() {
    if (this.isClosing || this.reconnecting) return;
    this.reconnecting = true;
    this.reconnectCount += 1;

    // Commit current leg usage before counters reset on the new WebRTC leg.
    this.committedUsage.audioSeconds += this.legUsage.audioSeconds;
    this.committedUsage.audioVideoSeconds += this.legUsage.audioVideoSeconds;
    this.committedUsage.inputTokens += this.legUsage.inputTokens;
    this.committedUsage.outputTokens += this.legUsage.outputTokens;
    this.committedUsage.thoughtTokens += this.legUsage.thoughtTokens;
    this.committedUsage.totalTokens += this.legUsage.totalTokens;
    this.legUsage = emptyUsage();

    this.callbacks.onPhaseChange(
      "reconnecting",
      `Reconnecting WebRTC leg (#${this.reconnectCount})...`,
    );
    this.callbacks.onSessionMeta({
      interactionId: this.interactionId,
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      reconnectCount: this.reconnectCount,
    });
    this.emitActivity(
      "system",
      "Reconnecting",
      "Received interaction.requires_reconnection; detaching and negotiating a fresh :webrtc leg with local mic kept alive.",
    );

    try {
      this.sendEvent({ event_type: "interaction.disconnect" });
      this.closePeer();
      await this.establishWebRtcLeg();
      this.callbacks.onPhaseChange("connected", `Connected (${this.model})`);
      this.emitActivity(
        "system",
        "Reconnected",
        `Resumed interaction ${this.interactionId} seamlessly.`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.emitActivity("error", "Reconnect Failed", msg);
      await this.cleanupLocal("Reconnect failed");
    } finally {
      this.reconnecting = false;
    }
  }

  async handleFunctionCall(event) {
    const callId = typeof event.call_id === "string" ? event.call_id : "";
    const name = typeof event.name === "string" ? event.name : "";
    const args =
      event.arguments && typeof event.arguments === "object"
        ? event.arguments
        : event.args && typeof event.args === "object"
          ? event.args
          : {};
    if (!callId || !name) return;

    this.emitActivity("tool-call", `Tool Call: ${name}`, JSON.stringify(args));
    try {
      const result = await executeClientTool(name, args, {
        onThemeChanged: this.callbacks.onThemeChanged,
      });
      this.emitActivity("tool-result", `Tool Result: ${name}`, JSON.stringify(result));
      if (!this.isClosing) {
        this.sendEvent({
          event_type: "function_result",
          call_id: callId,
          name,
          is_error: false,
          result,
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.emitActivity("error", `Tool Error: ${name}`, msg);
      if (!this.isClosing) {
        this.sendEvent({
          event_type: "function_result",
          call_id: callId,
          name,
          is_error: true,
          result: { error: msg },
        });
      }
    }
  }

  emitActivity(kind, label, detail) {
    this.callbacks.onActivity({ kind, label, detail, timestamp: new Date() });
  }
}
