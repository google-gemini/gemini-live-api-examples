import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_WORDS_PER_ROW,
  RollingCaptionsManager,
  SILENCE_SPLIT_MS,
} from "../src/rollingCaptions";

const model = { transcript_id: "m", source: "model" };
const interim = { ...model, transcription_type: "interim", text: "draft" };

test("a final delta that exceeds the word budget retires the old interim", () => {
  const captions = new RollingCaptionsManager();
  const full = Array(MAX_WORDS_PER_ROW).fill("word").join(" ");
  captions.handleDelta({ ...model, text: full }, 0);
  captions.handleDelta(interim, 10);
  captions.handleDelta({ ...model, text: "corrected" }, 20);
  const rows = captions.handleStop(model, 30);
  assert.deepEqual(rows.map((row) => [row.finalText, row.interimText]), [
    [full, ""],
    ["corrected", ""],
  ]);
  assert.ok(rows.every((row) => row.finished));
});

test("a silence split clears only the matching transcript's draft", () => {
  const captions = new RollingCaptionsManager();
  captions.handleDelta({ ...model, text: "first" }, 0);
  captions.handleDelta(interim, 10);
  captions.handleDelta({ ...interim, transcript_id: "u", source: "user", text: "yes" }, 20);
  const rows = captions.handleDelta({ ...model, text: "next" }, 10 + SILENCE_SPLIT_MS);
  assert.deepEqual(rows.map((row) => [row.finalText, row.interimText]), [
    ["first", ""],
    ["", "yes"],
    ["next", ""],
  ]);
});

test("a long final replaces an interim-only row without leaving a blank row", () => {
  const captions = new RollingCaptionsManager();
  captions.handleDelta(interim, 0);
  const words = Array(MAX_WORDS_PER_ROW + 1).fill("word");
  const rows = captions.handleDelta({ ...model, text: words.join(" ") }, 100);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.finalText && !row.interimText));
  assert.equal(rows.map((row) => row.finalText).join(" "), words.join(" "));
});
