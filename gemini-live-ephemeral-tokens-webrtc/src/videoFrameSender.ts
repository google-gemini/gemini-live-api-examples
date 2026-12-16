const FRAME_INTERVAL_MS = 1000; // Strict 1 FPS (faster frames are dropped silently)
const MAX_WIDTH = 640;
const MAX_HEIGHT = 360;
// Keep raw JPEG bytes safely below ~48 KiB so JSON wrapping stays under 64 KiB SCTP limit.
const MAX_RAW_JPEG_BYTES = 46 * 1024;
const JPEG_QUALITIES = [0.72, 0.58, 0.45, 0.32] as const;

export type DataChannelVideoSource = "camera" | "screen";

export interface VideoFrameSenderOptions {
  source: DataChannelVideoSource;
  stream: MediaStream;
  sendFrame: (jpegBase64: string) => Promise<void>;
  onEnded?: () => void;
  onError?: (error: Error) => void;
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

  private videoEl: HTMLVideoElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private timerId: number | null = null;
  private sending = false;
  private stopped = false;

  constructor(options: VideoFrameSenderOptions) {
    this.source = options.source;
    this.stream = options.stream;
    this.sendFrame = options.sendFrame;
    this.onEnded = options.onEnded;
    this.onError = options.onError;

    this.videoEl = document.createElement("video");
    this.videoEl.srcObject = this.stream;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;

    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d");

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
  }

  private readonly handleTrackEnded = (): void => {
    if (this.stopped) return;
    this.stop();
    this.onEnded?.();
  };

  private encodeUnderLimit(sourceWidth: number, sourceHeight: number): string | null {
    if (!this.ctx || sourceWidth === 0 || sourceHeight === 0) {
      return null;
    }

    let scale = Math.min(1, MAX_WIDTH / sourceWidth, MAX_HEIGHT / sourceHeight);

    for (let attempt = 0; attempt < 2; attempt++) {
      const width = Math.max(160, Math.round(sourceWidth * scale));
      const height = Math.max(90, Math.round(sourceHeight * scale));

      this.canvas.width = width;
      this.canvas.height = height;
      this.ctx.drawImage(this.videoEl, 0, 0, width, height);

      for (const quality of JPEG_QUALITIES) {
        const dataUrl = this.canvas.toDataURL("image/jpeg", quality);
        const commaIndex = dataUrl.indexOf(",");
        if (commaIndex === -1) continue;
        const base64 = dataUrl.slice(commaIndex + 1);
        if (estimateBase64Bytes(base64) <= MAX_RAW_JPEG_BYTES) {
          return base64;
        }
      }

      // Reduce dimensions if high-detail screen share still exceeded ~46 KiB.
      scale *= 0.72;
    }

    return null;
  }

  private async captureAndSend(): Promise<void> {
    if (this.stopped || this.sending) return;
    if (this.videoEl.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;

    const jpegBase64 = this.encodeUnderLimit(
      this.videoEl.videoWidth,
      this.videoEl.videoHeight,
    );
    if (!jpegBase64) return;

    this.sending = true;
    try {
      await this.sendFrame(jpegBase64);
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
