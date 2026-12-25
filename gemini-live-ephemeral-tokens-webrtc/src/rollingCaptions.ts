export type CaptionSource = "user" | "model";

export interface CaptionRow {
  id: number;
  transcriptId: string;
  source: CaptionSource;
  finalText: string;
  interimText: string;
  updatedAt: number;
  finished: boolean;
}

export interface TranscriptEventPayload {
  transcript_id?: string;
  source?: string;
  text?: string;
  transcription_type?: string;
  delta?: {
    text?: string;
  };
}

export const MAX_ROWS = 3;
export const SILENCE_SPLIT_MS = 900;
export const MAX_WORDS_PER_ROW = 13;

function normalizeSource(source?: string): CaptionSource {
  return source === "user" ? "user" : "model";
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function appendText(existing: string, incoming: string): string {
  if (!existing) return incoming.trimStart();
  if (!incoming) return existing;
  // Preserve natural spacing when deltas omit leading/trailing whitespace.
  const needsSpace =
    !/\s$/.test(existing) &&
    !/^\s/.test(incoming) &&
    !/^[,.;:!?'"\])]/.test(incoming);
  return needsSpace ? `${existing} ${incoming}` : `${existing}${incoming}`;
}

/**
 * 3-row Rolling Captions manager keyed by `transcript_id` and `source`.
 * Keeps concurrent user backchannels and model speech readable on full-duplex
 * sessions without creating one-word chat bubbles per delta.
 */
export class RollingCaptionsManager {
  private rows: CaptionRow[] = [];
  private nextRowId = 1;
  private activeRowByStream = new Map<string, number>();
  private streamSource = new Map<string, CaptionSource>();

  getRows(): readonly CaptionRow[] {
    return this.rows;
  }

  clear(): void {
    this.rows = [];
    this.activeRowByStream.clear();
    this.streamSource.clear();
  }

  handleStart(event: TranscriptEventPayload, now = Date.now()): readonly CaptionRow[] {
    const source = normalizeSource(event.source);
    const transcriptId = event.transcript_id || `${source}-${this.nextRowId}`;
    this.streamSource.set(transcriptId, source);

    const reusable = this.findReusableRow(transcriptId, source, now, "");
    if (reusable) {
      reusable.transcriptId = transcriptId;
      reusable.finished = false;
      reusable.updatedAt = now;
      this.activeRowByStream.set(transcriptId, reusable.id);
    }
    return this.rows;
  }

  handleDelta(event: TranscriptEventPayload, now = Date.now()): readonly CaptionRow[] {
    const rawText =
      typeof event.text === "string"
        ? event.text
        : typeof event.delta?.text === "string"
          ? event.delta.text
          : "";
    if (!rawText) {
      return this.rows;
    }

    const transcriptId =
      event.transcript_id ||
      `stream-${normalizeSource(event.source)}`;
    const source =
      event.source !== undefined
        ? normalizeSource(event.source)
        : (this.streamSource.get(transcriptId) ?? "model");
    this.streamSource.set(transcriptId, source);

    const isInterim = event.transcription_type === "interim";

    if (isInterim) {
      let row = this.findRowByStream(transcriptId);
      if (!row) {
        row = this.findReusableRow(transcriptId, source, now, rawText);
      }
      if (!row) {
        row = this.createRow(transcriptId, source, now);
      }
      row.interimText = rawText.trim();
      row.updatedAt = now;
      this.activeRowByStream.set(transcriptId, row.id);
      return this.rows;
    }

    // Finalized delta: split onto a fresh row after a silence gap or word budget overflow.
    const words = rawText.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      return this.rows;
    }

    const previous = this.findRowByStream(transcriptId);
    // An interim-only row can take the first part of the final delta, even
    // when the rest needs to wrap. Avoid leaving an empty speaker badge.
    let row = previous && !previous.finalText
      ? previous
      : this.findReusableRow(transcriptId, source, now, rawText);
    if (previous && previous !== row) {
      previous.interimText = "";
      previous.finished = true;
    }
    if (!row) {
      row = this.createRow(transcriptId, source, now);
    }

    row.interimText = "";
    const existingWords = countWords(row.finalText);

    if (existingWords + words.length <= MAX_WORDS_PER_ROW) {
      row.finalText = appendText(row.finalText, rawText);
      row.updatedAt = now;
      this.activeRowByStream.set(transcriptId, row.id);
      return this.rows;
    }

    // Pack up to MAX_WORDS_PER_ROW per row while overflowing long deltas cleanly.
    let remaining = [...words];
    let current = row;

    while (remaining.length > 0) {
      const available = MAX_WORDS_PER_ROW - countWords(current.finalText);
      if (available <= 0) {
        current.finished = true;
        current = this.createRow(transcriptId, source, now);
        continue;
      }
      const slice = remaining.splice(0, available);
      current.finalText = appendText(current.finalText, slice.join(" "));
      current.updatedAt = now;
      this.activeRowByStream.set(transcriptId, current.id);
    }

    return this.rows;
  }

  handleStop(event: TranscriptEventPayload, now = Date.now()): readonly CaptionRow[] {
    const transcriptId = event.transcript_id;
    if (!transcriptId) {
      return this.rows;
    }
    const row = this.findRowByStream(transcriptId);
    if (row) {
      row.interimText = "";
      row.finished = true;
      row.updatedAt = now;
    }
    this.activeRowByStream.delete(transcriptId);
    this.streamSource.delete(transcriptId);
    return this.rows;
  }

  handleInterrupted(now = Date.now()): readonly CaptionRow[] {
    for (const row of this.rows) {
      if (row.source === "model" && !row.finished) {
        row.interimText = "";
        row.finished = true;
        row.updatedAt = now;
      }
    }
    for (const [transcriptId, source] of this.streamSource.entries()) {
      if (source === "model") {
        this.activeRowByStream.delete(transcriptId);
      }
    }
    return this.rows;
  }

  private findRowByStream(transcriptId: string): CaptionRow | undefined {
    const rowId = this.activeRowByStream.get(transcriptId);
    if (rowId === undefined) return undefined;
    return this.rows.find((row) => row.id === rowId);
  }

  private findReusableRow(
    transcriptId: string,
    source: CaptionSource,
    now: number,
    incomingText: string,
  ): CaptionRow | undefined {
    const streamRow = this.findRowByStream(transcriptId);
    const incomingWords = countWords(incomingText);

    if (streamRow) {
      const withinSilence = now - streamRow.updatedAt < SILENCE_SPLIT_MS;
      const withinWords =
        countWords(streamRow.finalText) + incomingWords <= MAX_WORDS_PER_ROW;
      if (withinSilence && withinWords) {
        return streamRow;
      }
    }

    // Also allow continuing the most recent row from the same speaker if they
    // resumed speaking within SILENCE_SPLIT_MS and there is room on the row.
    const latestRow = this.rows[this.rows.length - 1];
    if (
      latestRow &&
      latestRow.source === source &&
      now - latestRow.updatedAt < SILENCE_SPLIT_MS &&
      countWords(latestRow.finalText) + incomingWords <= MAX_WORDS_PER_ROW
    ) {
      return latestRow;
    }

    return undefined;
  }

  private createRow(
    transcriptId: string,
    source: CaptionSource,
    now: number,
  ): CaptionRow {
    const row: CaptionRow = {
      id: this.nextRowId++,
      transcriptId,
      source,
      finalText: "",
      interimText: "",
      updatedAt: now,
      finished: false,
    };
    this.rows.push(row);
    while (this.rows.length > MAX_ROWS) {
      const removed = this.rows.shift();
      if (removed) {
        for (const [key, value] of this.activeRowByStream.entries()) {
          if (value === removed.id) {
            this.activeRowByStream.delete(key);
          }
        }
      }
    }
    this.activeRowByStream.set(transcriptId, row.id);
    return row;
  }
}
