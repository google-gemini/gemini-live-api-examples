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

const FRAME_INTERVAL_MS = 1000; // Strict 1 FPS for Live Interactions video.
const MAX_WIDTH = 640;
const MAX_HEIGHT = 360;
// Keep raw JPEG bytes safely under ~46 KiB so JSON wrapping stays under the 64 KiB SCTP limit.
const MAX_RAW_JPEG_BYTES = 46 * 1024;
const JPEG_QUALITIES = [0.72, 0.58, 0.45, 0.32];

function estimateBase64Bytes(base64) {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * Streams 1 FPS JPEG frames over the WebRTC `"events"` DataChannel via
 * `input.video.append`, allowing camera or screen sharing to be toggled mid-call
 * without renegotiating SDP.
 */
export class DataChannelVideoSender {
  constructor({ source, stream, sendFrame, onEnded, onError }) {
    this.source = source;
    this.stream = stream;
    this.sendFrame = sendFrame;
    this.onEnded = onEnded;
    this.onError = onError;

    this.videoEl = document.createElement("video");
    this.videoEl.srcObject = stream;
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;

    this.canvas = document.createElement("canvas");
    this.ctx = this.canvas.getContext("2d");

    this.timerId = null;
    this.sending = false;
    this.stopped = false;

    this.handleTrackEnded = () => {
      if (this.stopped) return;
      this.stop();
      this.onEnded?.();
    };

    for (const track of this.stream.getVideoTracks()) {
      track.addEventListener("ended", this.handleTrackEnded);
    }
  }

  async start() {
    await this.videoEl.play().catch(() => {
      // Some browsers resolve play() once the first frame arrives.
    });
    if (this.stopped) return;

    void this.captureAndSend();
    this.timerId = window.setInterval(() => {
      void this.captureAndSend();
    }, FRAME_INTERVAL_MS);
  }

  stop() {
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

  encodeUnderLimit(sourceWidth, sourceHeight) {
    if (!this.ctx || sourceWidth === 0 || sourceHeight === 0) return null;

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
      scale *= 0.72;
    }
    return null;
  }

  async captureAndSend() {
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
        this.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      this.sending = false;
    }
  }
}
