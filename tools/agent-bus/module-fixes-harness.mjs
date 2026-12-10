#!/usr/bin/env node
// Regressions for the 2026-12-10 bug review of the bus's pure modules. Each
// check is the exact input that was shown to go wrong, run against the fixed
// function. Nothing here touches disk or a real bus.
import assert from "node:assert/strict";
import { applyEdits } from "./edits.mjs";
import { assertLoopback } from "./discover.mjs";
import { buildLesson } from "./lessons.mjs";
import { pruneBlocks } from "./blockers.mjs";
import { recommendRunner, pickForRole } from "./routing.mjs";
import { parseJudgeScore, pruneSuggestions } from "./bench.mjs";
import { classify, statusAnswer } from "./agent.mjs";
import { checkHealth } from "./health.mjs";

let pass = 0;
const fails = [];
function check(label, fn) {
  try {
    fn();
    pass++;
    console.log(`ok  [${label}]`);
  } catch (err) {
    fails.push(label);
    console.log(`FAIL [${label}] ${err.message}`);
  }
}

check("an empty find is refused, not an endless loop", () => {
  const r = applyEdits("abc", [{ id: "E1", find: "", replace: "X" }]);
  assert.equal(r.ok, false);
  assert.match(r.problems[0].why, /empty/);
  assert.equal(r.text, "abc");
});

check("the loopback check reads the WHOLE host", () => {
  for (const h of ["127.0.0.1", "127.1.2.3", "localhost", "::1", "[::1]"]) assertLoopback(h);
  for (const h of ["127.0.0.1.evil.com", "127.evil.com", "127.0.0.1@evil.com", "evil.com", "127.0.0.256"]) {
    assert.throws(() => assertLoopback(h), /refusing/, h);
  }
});

check("a path straddling the halfway cut is still scrubbed", () => {
  const value = "Failure in C:\\Users\\bobsmith\\secretproj\\src\\a.js when run";
  const l = buildLesson("k", { value }, "secretproj");
  const both = l.problem + l.fix;
  assert.ok(!both.includes("bobsmith"), both);
  assert.ok(!both.includes("secretproj"), both);
});

check("an email straddling the cut is still scrubbed", () => {
  const value = "x".repeat(20) + " contact bob.smith@acme-corp.com about it " + "y".repeat(10);
  const l = buildLesson("k", { value }, null);
  assert.ok(!(l.problem + l.fix).includes("acme-co"), l.problem + "|" + l.fix);
});

check("the block log holds its 100 ceiling however many are open", () => {
  const mk = (n, status) => Array.from({ length: n }, (_, i) => ({ id: `${status}${i}`, status }));
  assert.equal(pruneBlocks([...mk(100, "open"), ...mk(50, "resolved")]).length, 100);
  const over = pruneBlocks([...mk(105, "open"), ...mk(50, "resolved")]);
  assert.equal(over.length, 100);
  assert.ok(!over.some((b) => b.id === "open0"), "the oldest opens go first");
  assert.equal(pruneBlocks([...mk(10, "open"), ...mk(80, "resolved")]).length, 60, "50 resolved + 10 open");
});

check("an empty answer scores as a miss when recommending a runner", () => {
  const runners = [
    { id: "empt", enabled: true },
    { id: "good", enabled: true },
  ];
  const history = [
    ...Array.from({ length: 10 }, () => ({ runner: "empt", status: "done", empty: true })),
    // 6 done, 4 failed, interleaved so no failure streak excludes it
    ...["done", "failed", "done", "failed", "done", "failed", "done", "failed", "done", "done"].map(
      (status) => ({ runner: "good", status }),
    ),
  ];
  const rec = recommendRunner({ prompt: "p" }, runners, history);
  assert.equal(rec?.id ?? rec?.runner ?? rec, "good", JSON.stringify(rec));
});

check("an even sample's median averages the two middle times", () => {
  const R = [{ id: "r", enabled: true }];
  const h = [1000, 2000, 90000, 100000].map((ms) => ({ runner: "r", status: "done", ms, chars: 10 }));
  const p = pickForRole("quick", { prompt: "p" }, R, h);
  const c = p.considered.find((x) => x.id === "r");
  assert.match(c.why, /46 s|46s|46\b/, c.why);
});

check("judge scores keep their decimals", () => {
  assert.equal(parseJudgeScore("SCORE: 8.5 — fine"), 8.5);
  assert.equal(parseJudgeScore("SCORE: 7.9/10"), 7.9);
  assert.equal(parseJudgeScore("SCORE: 9 — ok"), 9);
  assert.equal(parseJudgeScore("SCORE: 11"), null);
});

check("the delete suggestion states the loser's speed as a fraction of the winner's", () => {
  const out = pruneSuggestions([
    { id: "win", quality: 9, speed: 100 },
    { id: "lose", quality: 5, speed: 50 },
  ]);
  assert.match(out[0].reason, /only 0\.5× the winner's speed/, out[0].reason);
});

check("a curly apostrophe still reads as a block report", () => {
  assert.equal(classify("I can\u2019t push, the tree is claimed"), "block");
  assert.equal(classify("I can\u00b4t reach the hub"), "block");
});

check('"download" and "downstream" are not block reports; "is down" is', () => {
  assert.equal(classify("download the file and thanks"), "other");
  assert.equal(classify("downstream looks fine"), "other");
  assert.equal(classify("the api is down"), "block");
});

check("a missing timestamp reads as unknown, not ~500000h ago", () => {
  const out = statusAnswer({ agents: { old: { lane: "x" } }, board: {}, tasks: [] });
  assert.doesNotMatch(out, /\d{4,}h ago/, out);
});

check("health flags records that have no timestamp instead of skipping them", () => {
  const f = checkHealth({
    agents: {},
    tasks: [
      { id: "t1", status: "running", runner: "gone" },
      { id: "t2", status: "queued", lane: "local" },
      { id: "t3", status: "draft" },
    ],
    board: { h: { kind: "handoff", by: "a", value: "v" } },
    blocks: [{ id: "b1", status: "open", by: "a", what: "w" }],
  });
  const kinds = f.map((x) => `${x.kind}:${x.subject}`).sort();
  assert.deepEqual(kinds, [
    "draft-pending:t3",
    "open-block:b1",
    "queued-backlog:t2",
    "stale-runner:t1",
    "untaken-handoff:h",
  ]);
  for (const x of f) assert.match(x.detail, /no readable timestamp/, x.detail);
});

console.log(`\n${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
