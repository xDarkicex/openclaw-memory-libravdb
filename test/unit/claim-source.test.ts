import test from "node:test";
import assert from "node:assert/strict";
import { normalizeKernelMessages } from "../../src/context-engine.js";
import { discussionPlan } from "../../src/mention-index.js";

test("only visible statements enter kernel recall", () => {
  const hidden = { type: "thinking", thinking: "unsupported statement" };
  const turns = normalizeKernelMessages([
    { role: "assistant", content: [hidden] },
    { role: "assistant", content: [hidden, {type: "text", text: "visible"}] },
  ]);
  assert.deepEqual(turns.map(m => m.content), ["visible"]);
});

test("preflight and follow-up plans use the current question without forecasting", () => {
  const first = "When did we first discuss Proposition 17? Give a quote.";
  assert.deepEqual(discussionPlan(first, []).groups, [["Proposition 17"]]);
  assert.deepEqual(discussionPlan("Contrast Proposition 170 and Proposition 17?", [first]).groups,
    [["Proposition 170"], ["Proposition 17"]]);
  assert.deepEqual(discussionPlan("Contrast 17 and 170?", [first]).groups, []);
});
