import test from "node:test";
import assert from "node:assert/strict";
import { normalizeKernelMessages } from "../../src/context-engine.js";
import { identifiers } from "../../src/mention-index.js";

test("only visible statements enter kernel recall", () => {
  const hidden = { type: "thinking", thinking: "unsupported statement" };
  const turns = normalizeKernelMessages([
    { role: "assistant", content: [hidden] },
    { role: "assistant", content: [hidden, {type: "text", text: "visible"}] },
  ]);
  assert.deepEqual(turns.map(m => m.content), ["visible"]);
});

test("subject joins are independent of wording, family and history",()=>{
  assert.deepEqual(identifiers("Specimen 3 alongside Specimen 30"),[["Specimen 3"],["Specimen 30"]]);
  assert.deepEqual(identifiers("30"),[]);
});

test("a final budget reduction keeps or drops the complete evidence group",async()=>{
  const {truncateSystemPromptAdditionToTokenBudget:trim}=await import("../../src/context-engine.js");
  const text="header\n<memory_evidence><source_records>"+"x".repeat(800)+"</source_records></memory_evidence>";
  assert.equal(trim(text,30),"header");
  assert.equal(trim(text,2048),text);
});
