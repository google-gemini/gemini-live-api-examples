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

export const MAX_ROWS = 3;
export const SILENCE_SPLIT_MS = 900;
export const MAX_WORDS_PER_ROW = 13;

function normalizeSource(source) {
  return source === "user" ? "user" : "model";
}

function countWords(text) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function appendText(existing, incoming) {
  if (!existing) return incoming.trimStart();
  if (!incoming) return existing;
  const needsSpace =
    !/\s$/.test(existing) &&
    !/^\s/.test(incoming) &&
    !/^[,.;:!?'"\])]/.test(incoming);
  return needsSpace ? `${existing} ${incoming}` : `${existing}${incoming}`;
}

/**
 * 3-row Rolling Captions state machine keyed by `transcript_id` and `source`.
 * Keeps overlapping user backchannels and model speech legible on full-duplex
 * sessions without creating one-word chat bubbles per delta.
 */
export class RollingCaptionsManager {
  constructor() {
    this.rows = [];
    this.nextRowId = 1;
    this.activeRowByStream = new Map();
    this.streamSource = new Map();
  }

  getRows() {
    return this.rows;
  }

  clear() {
    this.rows = [];
    this.activeRowByStream.clear();
    this.streamSource.clear();
  }

  handleStart(event, now = Date.now()) {
    const source = normalizeSource(event.source);
    const transcriptId = event.transcript_id || `${source}-${this.nextRowId}`;
    this.streamSource.set(transcriptId, source);

    const reusable = this.findReusableRow(transcriptId, source, now, "");
    if (reusable) {
      reusable.finished = false;
      reusable.updatedAt = now;
      this.bindStreamToRow(transcriptId, reusable);
    }
    return this.rows;
  }

  handleDelta(event, now = Date.now()) {
    const rawText =
      typeof event.text === "string"
        ? event.text
        : typeof event.delta?.text === "string"
          ? event.delta.text
          : "";
    if (!rawText) return this.rows;

    const transcriptId =
      event.transcript_id || `stream-${normalizeSource(event.source)}`;
    const source =
      event.source !== undefined
        ? normalizeSource(event.source)
        : (this.streamSource.get(transcriptId) ?? "model");
    this.streamSource.set(transcriptId, source);

    if (event.transcription_type === "interim") {
      let row =
        this.findRowByStream(transcriptId) ||
        this.findReusableRow(transcriptId, source, now, rawText) ||
        this.createRow(transcriptId, source, now);
      row.interimText = rawText.trim();
      row.finished = false;
      row.updatedAt = now;
      this.bindStreamToRow(transcriptId, row);
      return this.rows;
    }

    const words = rawText.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return this.rows;

    let row =
      this.findReusableRow(transcriptId, source, now, rawText) ||
      this.createRow(transcriptId, source, now);
    row.interimText = "";
    row.finished = false;

    if (countWords(row.finalText) + words.length <= MAX_WORDS_PER_ROW) {
      row.finalText = appendText(row.finalText, rawText);
      row.updatedAt = now;
      this.bindStreamToRow(transcriptId, row);
      return this.rows;
    }

    const remaining = [...words];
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
      this.bindStreamToRow(transcriptId, current);
    }
    return this.rows;
  }

  handleStop(event, now = Date.now()) {
    const transcriptId = event.transcript_id;
    if (!transcriptId) return this.rows;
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

  handleInterrupted(now = Date.now()) {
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

  bindStreamToRow(transcriptId, row) {
    for (const [key, value] of this.activeRowByStream.entries()) {
      if (value === row.id && key !== transcriptId) {
        this.activeRowByStream.delete(key);
      }
    }
    row.transcriptId = transcriptId;
    this.activeRowByStream.set(transcriptId, row.id);
  }

  findRowByStream(transcriptId) {
    const rowId = this.activeRowByStream.get(transcriptId);
    if (rowId === undefined) return undefined;
    return this.rows.find((row) => row.id === rowId);
  }

  findReusableRow(transcriptId, source, now, incomingText) {
    const incomingWords = countWords(incomingText);
    const streamRow = this.findRowByStream(transcriptId);
    if (
      streamRow &&
      now - streamRow.updatedAt < SILENCE_SPLIT_MS &&
      countWords(streamRow.finalText) + incomingWords <= MAX_WORDS_PER_ROW
    ) {
      return streamRow;
    }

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

  createRow(transcriptId, source, now) {
    const row = {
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
          if (value === removed.id) this.activeRowByStream.delete(key);
        }
      }
    }
    this.activeRowByStream.set(transcriptId, row.id);
    return row;
  }
}
