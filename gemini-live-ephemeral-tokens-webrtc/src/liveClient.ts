import {
  GoogleGenAI,
  InteractionWebRTCTransport,
  type InteractionWebRTCConnection,
} from "@google/genai";
import {
  getDefaultThinkingLevel,
  isDuplexModel,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type LiveModelId,
  type ThinkingLevel,
} from "../shared/tools.js";
import {
  RollingCaptionsManager,
  type CaptionRow,
  type TranscriptEventPayload,
} from "./rollingCaptions.js";
import { executeClientTool, type StageTheme } from "./tools.js";
import {
  DataChannelVideoSender,
  type DataChannelVideoSource,
} from "./videoFrameSender.js";

export type ConnectionPhase =
  | "offline"
  | "connecting"
  | "connected"
  | "reconnecting";

export type ActiveVideoMode =
  | "none"
  | "native-camera"
  | "datachannel-camera"
  | "datachannel-screen";

export interface UsageSnapshot {
  model: LiveModelId;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  totalAudioSeconds?: number;
  totalAudioVideoSeconds?: number;
}

export interface ActivityEntry {
  kind: "system" | "user-text" | "tool-call" | "tool-result" | "error";
  label: string;
  detail: string;
  timestamp: Date;
}

export interface LiveClientCallbacks {
  onPhaseChange: (phase: ConnectionPhase, detail: string) => void;
  onCaptionsChange: (rows: readonly CaptionRow[]) => void;
  onActivity: (entry: ActivityEntry) => void;
  onInteractionStatus: (status: string) => void;
  onUsageUpdate: (usage: UsageSnapshot) => void;
  onSessionMeta: (meta: {
    interactionId: string;
    model: LiveModelId;
    thinkingLevel: ThinkingLevel;
    reconnectCount: number;
  }) => void;
  onVideoStateChange: (mode: ActiveVideoMode, stream: MediaStream | null) => void;
  onThemeChanged?: (theme: StageTheme) => void;
}

export interface ConnectLiveOptions extends CreateSessionRequest {
  audioElement: HTMLAudioElement;
  enableCameraAtConnect?: boolean;
  micDeviceId?: string;
  cameraDeviceId?: string;
}

interface UsageWirePayload {
  total_input_tokens?: unknown;
  input_tokens?: unknown;
  total_output_tokens?: unknown;
  output_tokens?: unknown;
  total_thought_tokens?: unknown;
  thinking_tokens?: unknown;
  thought_tokens?: unknown;
  total_tokens?: unknown;
  total_audio_seconds?: unknown;
  total_audio_video_seconds?: unknown;
  [key: string]: unknown;
}

interface ErrorWirePayload {
  message?: unknown;
  [key: string]: unknown;
}

interface LiveWireEvent extends TranscriptEventPayload {
  event_type?: string;
  status?: unknown;
  usage?: unknown;
  error?: unknown;
  message?: unknown;
  call_id?: unknown;
  name?: unknown;
  arguments?: unknown;
  args?: unknown;
  [key: string]: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractUsage(
  model: LiveModelId,
  payload: unknown,
  current: UsageSnapshot,
): UsageSnapshot | null {
  const usage = asRecord(payload) as UsageWirePayload | undefined;
  if (!usage) return null;

  const next: UsageSnapshot = { ...current, model };
  let changed = false;

  const totalInput = asNumber(usage.total_input_tokens ?? usage.input_tokens);
  const totalOutput = asNumber(usage.total_output_tokens ?? usage.output_tokens);
  const totalThought = asNumber(
    usage.total_thought_tokens ?? usage.thinking_tokens ?? usage.thought_tokens,
  );
  const totalTokens = asNumber(usage.total_tokens);
  const totalAudioSeconds = asNumber(usage.total_audio_seconds);
  const totalAudioVideoSeconds = asNumber(usage.total_audio_video_seconds);

  if (totalInput !== undefined) {
    next.inputTokens = totalInput;
    changed = true;
  }
  if (totalOutput !== undefined) {
    next.outputTokens = totalOutput;
    changed = true;
  }
  if (totalThought !== undefined) {
    next.thoughtTokens = totalThought;
    changed = true;
  }
  if (totalTokens !== undefined) {
    next.totalTokens = totalTokens;
    changed = true;
  }
  if (totalAudioSeconds !== undefined) {
    next.totalAudioSeconds = totalAudioSeconds;
    changed = true;
  }
  if (totalAudioVideoSeconds !== undefined) {
    next.totalAudioVideoSeconds = totalAudioVideoSeconds;
    changed = true;
  }

  return changed ? next : null;
}

/**
 * Browser WebRTC client for the Gemini Live Interactions API (`@google/genai >= 3.7.0`).
 *
 * Implements:
 * - Server-minted ephemeral tokens (`POST /api/session`) with `store: false`
 * - Native `InteractionWebRTCTransport` with AEC microphone + RTP soft-mute
 * - Proper native video track stop (`track.stop()` + `removeTrack`) and mid-call
 *   1 FPS JPEG DataChannel streaming (`input.video.append` < 48 KiB)
 * - 3-row Rolling Captions keyed by `transcript_id` and `source`
 * - Non-blocking async `function_call` -> `function_result` execution
 * - Seamless client-driven reconnection on `interaction.requires_reconnection`
 */
export class LiveWebRtcClient {
  private readonly callbacks: LiveClientCallbacks;
  private readonly captions = new RollingCaptionsManager();

  private clientAi: GoogleGenAI | null = null;
  private session: InteractionWebRTCConnection | null = null;
  private transport: InteractionWebRTCTransport | null = null;
  private mediaStream: MediaStream | null = null;
  private audioElement: HTMLAudioElement | null = null;
  private dataChannelVideo: DataChannelVideoSender | null = null;
  private videoRequestId = 0;

  private interactionId = "";
  private model: LiveModelId = "gemini-live-1";
  private thinkingLevel: ThinkingLevel = "low";
  private reconnectCount = 0;
  private isMuted = false;
  private isClosing = false;
  private activeVideoMode: ActiveVideoMode = "none";
  private usage: UsageSnapshot = { model: "gemini-live-1" };

  constructor(callbacks: LiveClientCallbacks) {
    this.callbacks = callbacks;
  }

  get isConnected(): boolean {
    return this.session !== null && !this.isClosing;
  }

  get activeModel(): LiveModelId {
    return this.model;
  }

  get muted(): boolean {
    return this.isMuted;
  }

  get videoMode(): ActiveVideoMode {
    return this.activeVideoMode;
  }

  async connect(options: ConnectLiveOptions): Promise<void> {
    if (this.session) {
      await this.stop();
    }

    this.isClosing = false;
    this.isMuted = false;
    this.reconnectCount = 0;
    this.captions.clear();
    this.callbacks.onCaptionsChange([]);
    this.audioElement = options.audioElement;

    this.callbacks.onPhaseChange("connecting", "Creating live interaction & ephemeral token...");

    const sessionRes = await fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: options.model,
        systemInstruction: options.systemInstruction,
        thinkingLevel: options.thinkingLevel,
        voice: options.voice,
        language: options.language,
        enableGoogleSearch: options.enableGoogleSearch,
        enableClientTools: options.enableClientTools,
      } satisfies CreateSessionRequest),
    });

    const payload = (await sessionRes.json()) as Partial<CreateSessionResponse> & {
      error?: string;
    };
    if (!sessionRes.ok || !payload.interactionId || !payload.authToken) {
      this.callbacks.onPhaseChange("offline", "Failed to create session");
      throw new Error(
        payload.error || `Session endpoint returned HTTP ${sessionRes.status}`,
      );
    }

    this.interactionId = payload.interactionId;
    this.model = payload.model ?? options.model ?? "gemini-live-1";
    this.thinkingLevel =
      payload.thinkingLevel ??
      options.thinkingLevel ??
      getDefaultThinkingLevel(this.model);
    this.usage = { model: this.model };

    this.callbacks.onSessionMeta({
      interactionId: this.interactionId,
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      reconnectCount: 0,
    });
    this.callbacks.onUsageUpdate(this.usage);

    this.callbacks.onPhaseChange("connecting", "Requesting microphone / media access...");

    try {
      // Always enable echoCancellation, noiseSuppression, and autoGainControl
      // so open-mic speakers do not feed model playback back into user speech detection.
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        ...(options.micDeviceId
          ? { deviceId: { exact: options.micDeviceId } }
          : {}),
      };

      const videoConstraints: boolean | MediaTrackConstraints =
        options.enableCameraAtConnect
          ? {
              width: 640,
              height: 360,
              frameRate: 1,
              ...(options.cameraDeviceId
                ? { deviceId: { exact: options.cameraDeviceId } }
                : {}),
            }
          : false;

      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: videoConstraints,
      });
    } catch (error) {
      this.callbacks.onPhaseChange("offline", "Media permission denied");
      throw error;
    }

    // Use only the short-lived interaction-scoped ephemeral token in the browser.
    this.clientAi = new GoogleGenAI({
      apiKey: payload.authToken,
      apiVersion: "v1beta",
    });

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
    this.emitActivity(
      "system",
      "Connected",
      `WebRTC session established for ${this.model} (thinking_level=${this.thinkingLevel}).`,
    );

    // Run continuous receive + client-driven reconnection loop in the background.
    void this.runReceiveLoop();
  }

  /**
   * Soft-mutes microphone cleanly over RTP without renegotiating WebRTC.
   * Never sends `input.audio.*` events over the WebRTC DataChannel.
   */
  setMuted(muted: boolean): boolean {
    this.isMuted = muted;
    if (this.session) {
      this.session.transport.setAudioEnabled(!muted);
    }
    this.emitActivity(
      "system",
      muted ? "Mic Muted" : "Mic Unmuted",
      muted
        ? "RTP audio muted via session.transport.setAudioEnabled(false)."
        : "RTP audio active via session.transport.setAudioEnabled(true).",
    );
    return this.isMuted;
  }

  /**
   * Sends a discrete text turn. Supported on `gemini-live-1` only.
   */
  async sendText(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;

    if (isDuplexModel(this.model)) {
      throw new Error(
        `${this.model} streams audio and 1 FPS video only; discrete text turns are not supported.`,
      );
    }

    if (!this.session) {
      throw new Error("Connect to a live session before sending text.");
    }

    this.emitActivity("user-text", "You (Text)", trimmed);
    await this.session.send(trimmed);
  }

  /**
   * Toggles camera video on or off:
   * - Stopping native WebRTC video stops & removes the track (never mutes it to black frames).
   * - Starting camera mid-call streams 1 FPS JPEGs (<48 KiB) via DataChannel `input.video.append`.
   */
  async toggleCamera(cameraDeviceId?: string): Promise<void> {
    if (!this.session) {
      throw new Error("Connect to a live session first.");
    }

    if (
      this.activeVideoMode === "native-camera" ||
      this.activeVideoMode === "datachannel-camera"
    ) {
      this.stopAllVideo();
      this.emitActivity(
        "system",
        "Camera Off",
        "Video track stopped and removed so no black frames are transmitted.",
      );
      return;
    }

    this.stopAllVideo();
    const requestId = this.videoRequestId;

    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: 640,
        height: 360,
        frameRate: 1,
        ...(cameraDeviceId ? { deviceId: { exact: cameraDeviceId } } : {}),
      },
      audio: false,
    });

    if (!(await this.startDataChannelVideo("camera", stream, requestId))) return;
    this.emitActivity(
      "system",
      "Camera On",
      "Streaming 1 FPS JPEGs (<48 KiB) over DataChannel via input.video.append.",
    );
  }

  /**
   * Toggles screen sharing on or off via 1 FPS DataChannel JPEGs (`input.video.append`).
   */
  async toggleScreenShare(): Promise<void> {
    if (!this.session) {
      throw new Error("Connect to a live session first.");
    }

    if (this.activeVideoMode === "datachannel-screen") {
      this.stopAllVideo();
      this.emitActivity("system", "Screen Share Off", "Stopped screen capture.");
      return;
    }

    this.stopAllVideo();
    const requestId = this.videoRequestId;

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 1 },
      audio: false,
    });

    if (!(await this.startDataChannelVideo("screen", stream, requestId))) return;
    this.emitActivity(
      "system",
      "Screen Share On",
      "Streaming 1 FPS screen JPEGs (<48 KiB) over DataChannel via input.video.append.",
    );
  }

  /**
   * Cleanly ends the interaction on the server via `session.complete()`
   * (essential for duration billing on Duplex 1) and releases all media devices.
   */
  async stop(): Promise<void> {
    if (this.isClosing) return;
    this.isClosing = true;

    this.stopDataChannelVideo();

    const activeSession = this.session;
    this.session = null;
    this.transport = null;

    try {
      if (activeSession) {
        await activeSession.complete();
      }
    } catch (error) {
      console.warn("Error completing live interaction:", error);
    } finally {
      this.releaseAllMedia();
      this.activeVideoMode = "none";
      this.callbacks.onVideoStateChange("none", null);
      this.callbacks.onPhaseChange("offline", "Disconnected");
      this.callbacks.onInteractionStatus("disconnected");
      this.emitActivity("system", "Session Ended", "Called session.complete() and released media tracks.");
    }
  }

  private async establishWebRtcLeg(): Promise<void> {
    if (!this.clientAi || !this.mediaStream || !this.audioElement) {
      throw new Error("Missing client or media stream for WebRTC connection.");
    }

    const transport = new InteractionWebRTCTransport({
      mediaStream: this.mediaStream,
      audioElement: this.audioElement,
    });

    const session = await this.clientAi.interactions.connect(
      this.interactionId,
      { transport, api_version: "v1beta" },
      { timeout_ms: 30_000 },
    );

    if (this.isMuted) {
      session.transport.setAudioEnabled(false);
    }

    this.transport = transport;
    this.session = session;
  }

  private async runReceiveLoop(): Promise<void> {
    while (!this.isClosing && this.session) {
      const currentSession = this.session;
      let shouldReconnect = false;
      let terminalReached = false;

      try {
        for await (const rawEvent of currentSession.receive()) {
          if (this.isClosing) break;
          const event = rawEvent as unknown as LiveWireEvent;
          const outcome = this.handleWireEvent(event);
          if (outcome === "reconnect") {
            shouldReconnect = true;
            break;
          }
          if (outcome === "terminal") {
            terminalReached = true;
            break;
          }
        }
      } catch (error) {
        if (this.isClosing) break;
        const message = error instanceof Error ? error.message : String(error);
        this.emitActivity("error", "Stream Error", message);
        break;
      }

      if (this.isClosing || terminalReached) {
        break;
      }

      if (shouldReconnect) {
        // Keep local MediaStream tracks alive, detach cleanly, and reconnect on the
        // same active interactionId with the existing unexpired authToken.
        this.reconnectCount += 1;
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
          "Received interaction.requires_reconnection; detaching and performing a fresh :webrtc SDP handshake with MediaStream kept alive.",
        );

        try {
          currentSession.detach();
          await this.establishWebRtcLeg();
          this.callbacks.onPhaseChange("connected", `Connected (${this.model})`);
          this.emitActivity(
            "system",
            "Reconnected",
            `Resumed active interaction ${this.interactionId} seamlessly.`,
          );
          continue;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.emitActivity(
            "error",
            "Reconnect Failed",
            `Unable to resume interaction: ${message}`,
          );
          break;
        }
      }

      // Stream ended without reconnect request or user stop.
      break;
    }

    if (!this.isClosing) {
      this.isClosing = true;
      this.stopDataChannelVideo();
      this.session = null;
      this.transport = null;
      this.releaseAllMedia();
      this.activeVideoMode = "none";
      this.callbacks.onVideoStateChange("none", null);
      this.callbacks.onPhaseChange("offline", "Session closed");
    }
  }

  private handleWireEvent(
    event: LiveWireEvent,
  ): "continue" | "reconnect" | "terminal" {
    const eventType = event.event_type;
    if (!eventType) {
      return "continue";
    }

    switch (eventType) {
      case "output.transcript.start": {
        const rows = this.captions.handleStart(event as TranscriptEventPayload);
        this.callbacks.onCaptionsChange(rows);
        return "continue";
      }

      case "output.transcript.delta": {
        const rows = this.captions.handleDelta(event as TranscriptEventPayload);
        this.callbacks.onCaptionsChange(rows);
        return "continue";
      }

      case "output.transcript.stop": {
        const rows = this.captions.handleStop(event as TranscriptEventPayload);
        this.callbacks.onCaptionsChange(rows);
        return "continue";
      }

      case "output.interrupted": {
        const rows = this.captions.handleInterrupted();
        this.callbacks.onCaptionsChange(rows);
        this.emitActivity("system", "Interrupted", "Model turn interrupted by user speech.");
        return "continue";
      }

      case "interaction.status_update": {
        if (typeof event.status === "string") {
          this.callbacks.onInteractionStatus(event.status);
        }
        const updatedUsage = extractUsage(this.model, event.usage, this.usage);
        if (updatedUsage) {
          this.usage = updatedUsage;
          this.callbacks.onUsageUpdate(this.usage);
        }
        return "continue";
      }

      case "usage_update": {
        const usagePayload = event.usage ?? event;
        const updatedUsage = extractUsage(this.model, usagePayload, this.usage);
        if (updatedUsage) {
          this.usage = updatedUsage;
          this.callbacks.onUsageUpdate(this.usage);
        }
        return "continue";
      }

      case "function_call": {
        void this.handleFunctionCall(event);
        return "continue";
      }

      case "interaction.requires_reconnection": {
        return "reconnect";
      }

      case "interaction.completed":
      case "interaction.cancelled":
      case "interaction.canceled": {
        const updatedUsage = extractUsage(this.model, event.usage, this.usage);
        if (updatedUsage) {
          this.usage = updatedUsage;
          this.callbacks.onUsageUpdate(this.usage);
        }
        const label =
          eventType === "interaction.completed"
            ? "Interaction Completed"
            : "Interaction Cancelled";
        this.callbacks.onInteractionStatus(
          eventType === "interaction.completed" ? "completed" : "cancelled",
        );
        this.emitActivity("system", label, `Server sent terminal event ${eventType}.`);
        return "terminal";
      }

      case "error": {
        const errObj = asRecord(event.error) as ErrorWirePayload | undefined;
        const message =
          (typeof errObj?.message === "string" && errObj.message) ||
          (typeof event.message === "string" && event.message) ||
          JSON.stringify(event);
        this.emitActivity("error", "Server Error", message);
        return "continue";
      }

      // Safely ignore unrecognized or non-model step.* events (sessions can echo
      // user input/video frames or empty wrappers).
      case "step.start":
      case "step.delta":
      case "step.stop":
      case "interaction.created":
      case "interaction.connected":
      default:
        return "continue";
    }
  }

  private async handleFunctionCall(event: LiveWireEvent): Promise<void> {
    const callId = typeof event.call_id === "string" ? event.call_id : "";
    const name = typeof event.name === "string" ? event.name : "";
    const rawArgs = event.arguments ?? event.args;
    const args = asRecord(rawArgs) ?? {};

    if (!callId || !name) {
      return;
    }

    this.emitActivity(
      "tool-call",
      `Tool Call: ${name}`,
      JSON.stringify(args),
    );

    try {
      const result = await executeClientTool(name, args, {
        onThemeChanged: this.callbacks.onThemeChanged,
      });

      this.emitActivity(
        "tool-result",
        `Tool Result: ${name}`,
        JSON.stringify(result),
      );

      if (this.session && !this.isClosing) {
        await this.session.send({
          event_type: "function_result",
          call_id: callId,
          name,
          is_error: false,
          result,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitActivity("error", `Tool Error: ${name}`, message);

      if (this.session && !this.isClosing) {
        await this.session.send({
          event_type: "function_result",
          call_id: callId,
          name,
          is_error: true,
          result: { error: message },
        });
      }
    }
  }

  private async startDataChannelVideo(
    source: DataChannelVideoSource,
    stream: MediaStream,
    requestId: number,
  ): Promise<boolean> {
    // Permission can arrive after disconnect or after a newer source was selected.
    if (requestId !== this.videoRequestId || !this.isConnected) {
      for (const track of stream.getTracks()) track.stop();
      return false;
    }

    const sender = new DataChannelVideoSender({
      source,
      stream,
      sendFrame: async (jpegBase64) => {
        if (!this.session || this.isClosing) return;
        await this.session.send({
          event_type: "input.video.append",
          mime_type: "image/jpeg",
          data: jpegBase64,
        });
      },
      onEnded: () => {
        if (this.dataChannelVideo === sender) {
          this.dataChannelVideo = null;
          this.activeVideoMode = "none";
          this.callbacks.onVideoStateChange("none", null);
          this.emitActivity(
            "system",
            source === "screen" ? "Screen Share Ended" : "Camera Ended",
            "Browser capture track ended.",
          );
        }
      },
      onError: (error) => {
        this.emitActivity("error", "Video Frame Error", error.message);
      },
    });

    this.dataChannelVideo = sender;
    this.activeVideoMode =
      source === "screen" ? "datachannel-screen" : "datachannel-camera";
    this.callbacks.onVideoStateChange(this.activeVideoMode, stream);
    await sender.start();
    return this.dataChannelVideo === sender;
  }

  private stopNativeVideoTrack(): void {
    if (!this.mediaStream) return;

    const videoTracks = this.mediaStream.getVideoTracks();
    if (videoTracks.length === 0) return;

    // Remove video sender(s) from the RTCPeerConnection and stop/remove tracks
    // rather than setting track.enabled = false (which keeps sending 1 FPS black frames).
    const pc = this.transport?.peerConnection as RTCPeerConnection | undefined;
    if (pc && typeof pc.getSenders === "function") {
      for (const sender of pc.getSenders()) {
        if (sender.track && sender.track.kind === "video") {
          try {
            pc.removeTrack(sender);
          } catch {
            // Peer connection may already be closed.
          }
        }
      }
    }

    for (const track of videoTracks) {
      track.stop();
      this.mediaStream.removeTrack(track);
    }
  }

  private stopDataChannelVideo(): void {
    this.videoRequestId++;
    if (this.dataChannelVideo) {
      this.dataChannelVideo.stop();
      this.dataChannelVideo = null;
    }
  }

  private stopAllVideo(): void {
    this.stopNativeVideoTrack();
    this.stopDataChannelVideo();
    this.activeVideoMode = "none";
    this.callbacks.onVideoStateChange("none", null);
  }

  private releaseAllMedia(): void {
    this.stopDataChannelVideo();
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

  private emitActivity(
    kind: ActivityEntry["kind"],
    label: string,
    detail: string,
  ): void {
    this.callbacks.onActivity({
      kind,
      label,
      detail,
      timestamp: new Date(),
    });
  }
}
