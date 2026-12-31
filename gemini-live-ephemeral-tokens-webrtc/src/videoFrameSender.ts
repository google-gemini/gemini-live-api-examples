const FRAME_INTERVAL_MS = 1000; // Strict 1 FPS (faster frames are dropped silently)
const MAX_CAMERA_WIDTH = 640;
const MAX_CAMERA_HEIGHT = 360;
const MAX_SCREEN_WIDTH = 1024;
const MAX_SCREEN_HEIGHT = 576;
// Keep raw JPEG bytes safely below ~48 KiB so JSON wrapping stays under 64 KiB SCTP limit.
const MAX_RAW_JPEG_BYTES = 46 * 1024;
const MIN_JPEG_QUALITY = 0.28;
const MAX_JPEG_QUALITY = 0.85;
const QUALITY_BINARY_SEARCH_STEPS = 4;
// Lightweight thumbnail diffing skips redundant static frames while keeping periodic keyframes.
const DIFF_THUMB_WIDTH = 64;
const DIFF_THUMB_HEIGHT = 36;
const DEFAULT_DIFF_THRESHOLD = 1.5; // mean abs luminance delta (0..255)
const DEFAULT_KEYFRAME_INTERVAL_MS = 10_000;

export type DataChannelVideoSource = "camera" | "screen";

export interface VideoFrameSenderOptions {
  source: DataChannelVideoSource;
  stream: MediaStream;
  sendFrame: (jpegBase64: string) => Promise<void>;
  onEnded?: () => void;
  onError?: (error: Error) => void;
  /** Skip encoding/sending unchanged frames (default: true for screen, false for camera). */
  skipUnchangedFrames?: boolean;
  /** Mean absolute luma delta (0..255) below which a frame is considered unchanged. */
  diffThreshold?: number;
  /** Force a periodic keyframe even when static (ms). */
  keyframeIntervalMs?: number;
  /** Optional telemetry callback invoked when a duplicate static frame is skipped. */
  onFrameSkipped?: (meanAbsDiff: number) => void;
}

function estimateBase64Bytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * Streams 1 FPS JPEG frames over the WebRTC `"events"` DataChannel using
 * `input.video.append`. Used when enabling camera or screen sharing mid-call
 * after an audio-only WebRTC connection (which negotiates a recvonly video
 * transceiver without renegotiation).
 */
export class DataChannelVideoSender {
  readonly source: DataChannelVideoSource;
  readonly stream: MediaStream;

  private readonly sendFrame: (jpegBase64: string) => Promise<void>;
  private readonly onEnded?: () => void;
  private readonly onError?: (error: Error) => void;
  private readonly skipUnchangedFrames: boolean;
  private readonly diffThreshold: number;
  private readonly keyframeIntervalMs: number;
  private readonly onFrameSkipped?: (meanAbsDiff: number) => void;

  private videoEl: HTMLVideoElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private diffCanvas: HTMLCanvasElement;
  private diffCtx: CanvasRenderingContext2D | null;
  private prevLuma: Uint8Array | null = null;
  private lastSentAtMs = 0;
  private timerId: number | null = null;
  private sending = false;
  private stopped = false;

  constructor(options: VideoFrameSenderOptions) {
    this.source = options.source;
    this.stream = options.stream;
    this.sendFrame = options.sendFrame;
    this.onEnded = options.onEnded;
    this.onError = options.onError;
    this.skipUnchangedFrames =
      options.skipUnchangedFrames ?? options.source === "screen";
    this.diffThreshold = options.diffThreshold ?? DEFAULT_DIFF_THRESHOLD;
    this.keyframeIntervalMs =
      options.keyframeIntervalMs ?? DEFAULT_KEYFRAME_INTERVAL_MS;
    this.onFrameSkipped = options.onFrameSkipped;

    this.videoEl = document.createElement("video");
    this.videoEl.srcObject = this.stream;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;

    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d");

    this.diffCanvas = document.createElement("canvas");
    this.diffCanvas.width = DIFF_THUMB_WIDTH;
    this.diffCanvas.height = DIFF_THUMB_HEIGHT;
    this.diffCtx = this.diffCanvas.getContext("2d", {
      willReadFrequently: true,
    });

    for (const track of this.stream.getVideoTracks()) {
      track.addEventListener("ended", this.handleTrackEnded);
    }
  }

  async start(): Promise<void> {
    await this.videoEl.play().catch(() => {
      // Some browsers resolve play once first frame is available.
    });

    if (this.stopped) return;

    // Capture an initial frame once metadata is ready, then tick every 1000ms (1 FPS).
    void this.captureAndSend();
    this.timerId = window.setInterval(() => {
      void this.captureAndSend();
    }, FRAME_INTERVAL_MS);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;

    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }

    for (const track of this.stream.getTracks()) {
      track.removeEventListener("ended", this.handleTrackEnded);
      track.stop();
    }

    this.videoEl.srcObject = null;
    this.prevLuma = null;
    this.lastSentAtMs = 0;
  }

  private readonly handleTrackEnded = (): void => {
    if (this.stopped) return;
    this.stop();
    this.onEnded?.();
  };

  private computeFrameLuma(): Uint8Array | null {
    if (!this.diffCtx) return null;
    this.diffCtx.drawImage(
      this.videoEl,
      0,
      0,
      DIFF_THUMB_WIDTH,
      DIFF_THUMB_HEIGHT,
    );
    const { data } = this.diffCtx.getImageData(
      0,
      0,
      DIFF_THUMB_WIDTH,
      DIFF_THUMB_HEIGHT,
    );
    const luma = new Uint8Array(DIFF_THUMB_WIDTH * DIFF_THUMB_HEIGHT);
    for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
      // Fast integer Rec.601 luma approximation
      luma[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }
    return luma;
  }

  private meanAbsDiff(a: Uint8Array, b: Uint8Array): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      sum += Math.abs(a[i] - b[i]);
    }
    return sum / a.length;
  }

  private encodeAtQuality(quality: number): string | null {
    const dataUrl = this.canvas.toDataURL("image/jpeg", quality);
    const commaIndex = dataUrl.indexOf(",");
    if (commaIndex === -1) return null;
    return dataUrl.slice(commaIndex + 1);
  }

  private encodeUnderLimit(sourceWidth: number, sourceHeight: number): string | null {
    if (!this.ctx || sourceWidth === 0 || sourceHeight === 0) {
      return null;
    }

    const maxW = this.source === "screen" ? MAX_SCREEN_WIDTH : MAX_CAMERA_WIDTH;
    const maxH = this.source === "screen" ? MAX_SCREEN_HEIGHT : MAX_CAMERA_HEIGHT;
    let scale = Math.min(1, maxW / sourceWidth, maxH / sourceHeight);

    for (let attempt = 0; attempt < 3; attempt++) {
      const width = Math.max(160, Math.round(sourceWidth * scale));
      const height = Math.max(90, Math.round(sourceHeight * scale));

      this.canvas.width = width;
      this.canvas.height = height;
      this.ctx.drawImage(this.videoEl, 0, 0, width, height);

      // Binary search for highest JPEG quality that stays under MAX_RAW_JPEG_BYTES.
      let low = MIN_JPEG_QUALITY;
      let high = MAX_JPEG_QUALITY;
      let bestBase64: string | null = null;

      for (let step = 0; step < QUALITY_BINARY_SEARCH_STEPS; step++) {
        const mid = (low + high) / 2;
        const base64 = this.encodeAtQuality(mid);
        if (!base64) continue;
        if (estimateBase64Bytes(base64) <= MAX_RAW_JPEG_BYTES) {
          bestBase64 = base64;
          low = mid;
        } else {
          high = mid;
        }
      }

      if (bestBase64) {
        return bestBase64;
      }

      // Check minimum quality before downscaling dimensions further.
      const minBase64 = this.encodeAtQuality(MIN_JPEG_QUALITY);
      if (minBase64 && estimateBase64Bytes(minBase64) <= MAX_RAW_JPEG_BYTES) {
        return minBase64;
      }

      // Reduce dimensions if high-detail screen share still exceeded ~46 KiB.
      scale *= 0.72;
    }

    return null;
  }

  private async captureAndSend(): Promise<void> {
    if (this.stopped || this.sending) return;
    if (this.videoEl.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;

    const now = Date.now();
    let currentLuma: Uint8Array | null = null;
    if (this.skipUnchangedFrames) {
      currentLuma = this.computeFrameLuma();
      const keyframeDue =
        this.lastSentAtMs === 0 ||
        now - this.lastSentAtMs >= this.keyframeIntervalMs;
      if (currentLuma && this.prevLuma && !keyframeDue) {
        const diff = this.meanAbsDiff(currentLuma, this.prevLuma);
        if (diff < this.diffThreshold) {
          this.onFrameSkipped?.(diff);
          return;
        }
      }
    }

    const jpegBase64 = this.encodeUnderLimit(
      this.videoEl.videoWidth,
      this.videoEl.videoHeight,
    );
    if (!jpegBase64) return;

    this.sending = true;
    try {
      await this.sendFrame(jpegBase64);
      this.lastSentAtMs = now;
      if (currentLuma) {
        this.prevLuma = currentLuma;
      }
    } catch (error) {
      if (!this.stopped) {
        this.onError?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    } finally {
      this.sending = false;
    }
  }
}
