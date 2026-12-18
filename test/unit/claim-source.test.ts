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

import { sourcePlan } from "../../src/source-reply.js";
test("source requests use whole labels and distinguish statement and order projections", () => {
  assert.deepEqual(sourcePlan("How did we compare Ticket 9 and Ticket 90?"),{
    operation:"order",domain:"source_claims",operands:{left:'["Ticket 9"]',right:'["Ticket 90"]'}});
  assert.equal(sourcePlan("Which came first in our discussion, Bill 7 or Bill 8?")?.domain,"source_order");
  assert.equal(sourcePlan("When did we first discuss Section 22?")?.domain,"source_when");
  assert.equal(sourcePlan("What did we say about Chapter 8?")?.domain,"source_claims");
  assert.equal(sourcePlan("Calculate 9 plus 90"),undefined);
});

test("literal topic complements preserve Unicode and multiword identity", () => {
  assert.deepEqual(sourcePlan("When did we first discuss café pricing?")?.operands,
    {event:'["café pricing"]'});
  assert.deepEqual(sourcePlan("Which came first, our discussion of red apples or black tea?")?.operands,
    {left:'["red apples"]',right:'["black tea"]'});
  assert.equal(sourcePlan("We should discuss Chapter 7."), undefined);
});
