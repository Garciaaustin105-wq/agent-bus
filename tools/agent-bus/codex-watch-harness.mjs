/**
 * Codex rollouts in the token watch (docs/cross-provider-token-watch.md).
 *
 * The scanner is checked against the usage shape measured on real rollouts
 * (2026-12-10, 53 files / 335 usage lines): total_tokens == input_tokens +
 * output_tokens, so cached and cache-write tokens are PARTS of input and
 * reasoning is PART of output. The attribution is checked against a fixture
 * ~/.codex via AGENT_BUS_CODEX_DIR, set BEFORE sessions.mjs is imported (it
 * resolves the dir once at import) — never the real store (E3).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bus-codex-"));
const CODEX = path.join(TMP, ".codex", "sessions");
process.env.AGENT_BUS_CODEX_DIR = CODEX;

const { scanCodexTranscript, watch } = await import("./token-watch.mjs");
const { codexFilesFor, codexFileRoots, readSessions } = await import("./sessions.mjs");

let pass = 0;
let fail = 0;
const check = async (label, fn) => {
  try {
    await fn();
    pass++;
    console.log(`ok  [${label}]`);
  } catch (err) {
    fail++;
    console.log(`FAIL [${label}] ${err.message}`);
  }
};

// One usage line in the measured shape.
const usage = (last, total) =>
  JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: total } } });
const u = (input, cached, output, reasoning = 0) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: reasoning,
  total_tokens: input + output,
});
const meta = (cwd) => JSON.stringify({ type: "session_meta", payload: { cwd, model_provider: "openai", originator: "codex_cli" } });

await check("cached tokens are part of input, reasoning part of output — nothing counted twice", () => {
  const s = scanCodexTranscript([
    meta("C:/p"),
    usage(u(10_000, 8_000, 500, 200), u(10_000, 8_000, 500, 200)),
    usage(u(12_000, 9_000, 300, 100), u(22_000, 17_000, 800, 300)),
  ].join("\n"));
  assert.equal(s.turns, 2);
  assert.deepEqual(s.curve, [10_000, 12_000], "the context is input_tokens, not input + cached");
  assert.equal(s.read, 17_000);
  assert.equal(s.input, 22_000 - 17_000, "uncached input is input minus cached");
  assert.equal(s.output, 800, "reasoning is already inside output_tokens");
  assert.equal(s.read + s.write + s.input + s.output, 22_000 + 800, "the buckets add up to total_tokens");
});

await check("a repeated event (cumulative unchanged) is not a second turn", () => {
  const s = scanCodexTranscript([
    usage(u(10_000, 0, 100), u(10_000, 0, 100)),
    usage(u(10_000, 0, 100), u(10_000, 0, 100)),
    usage(u(11_000, 0, 50), u(21_000, 0, 150)),
  ].join("\n"));
  assert.equal(s.turns, 2);
});

await check("a zero-last line takes its turn from the cumulative delta, field by field", () => {
  const zero = u(0, 0, 0);
  const s = scanCodexTranscript([
    usage(zero, u(5_000, 1_000, 100)), // first line: no prior — nothing to infer from
    usage(zero, u(13_000, 4_000, 300)), // delta: 8000 in, 3000 cached, 200 out
  ].join("\n"));
  assert.equal(s.turns, 1, "the first zero line with no prior is skipped, never guessed");
  assert.deepEqual(s.curve, [8_000]);
  assert.equal(s.read, 3_000);
  assert.equal(s.output, 200);
});

await check("the cumulative is tracked across filled lines, so a later zero line is not inflated", () => {
  const s = scanCodexTranscript([
    usage(u(10_000, 0, 100), u(10_000, 0, 100)),
    usage(u(12_000, 0, 100), u(22_000, 0, 200)),
    usage(u(0, 0, 0), u(35_000, 0, 300)), // delta 13000 in from 22000, not from the start
  ].join("\n"));
  assert.equal(s.turns, 3);
  assert.deepEqual(s.curve, [10_000, 12_000, 13_000]);
});

await check("junk and a half-written tail are skipped, and the scan feeds watch() unmodified", () => {
  const s = scanCodexTranscript([meta("C:/p"), "not json", usage(u(9_000, 0, 10), u(9_000, 0, 10)), '{"type":"event_msg","pay'].join("\n"));
  assert.equal(s.turns, 1);
  const w = watch([{ id: "abc", idle: 0, scan: s, provider: "codex" }]);
  assert.equal(w.rows.length, 1);
});

await check("a total-only rollout (every field zero but total_tokens) is counted, outside the buckets", () => {
  const zeroWith = (total) => ({ ...u(0, 0, 0), total_tokens: total });
  const s = scanCodexTranscript([meta("C:/p"), usage(zeroWith(0), zeroWith(21_127))].join("\n"));
  assert.equal(s.unsplit, 21_127, "the exact total is kept");
  assert.equal(s.turns, 0, "no split, so no turn and no curve point (D4)");
  assert.equal(s.read + s.write + s.input + s.output, 0);
  const two = scanCodexTranscript([usage(zeroWith(0), zeroWith(1_000)), usage(zeroWith(0), zeroWith(4_000))].join("\n"));
  assert.equal(two.unsplit, 4_000, "successive totals count their deltas, not the sum of cumulatives");
});

// ── attribution ─────────────────────────────────────────────────────────────

const ROOT = path.join(TMP, "proj");
const write = (rel, cwd) => {
  const file = path.join(CODEX, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [meta(cwd), usage(u(10_000, 2_000, 100), u(10_000, 2_000, 100))].join("\n"));
  return file;
};
const inRoot = write("2026/12/10/rollout-aaaaaaaa.jsonl", ROOT);
const inWorktree = write("2026/12/10/rollout-bbbbbbbb.jsonl", path.join(ROOT, ".claude", "worktrees", "w1"));
const sibling = write("2026/12/10/rollout-cccccccc.jsonl", ROOT + "-2");
const noMeta = path.join(CODEX, "2026", "12", "10", "rollout-dddddddd.jsonl");
fs.writeFileSync(noMeta, usage(u(1, 0, 1), u(1, 0, 1)));
const archived = path.join(TMP, ".codex", "archived_sessions", "rollout-eeeeeeee.jsonl");
fs.mkdirSync(path.dirname(archived), { recursive: true });
fs.writeFileSync(archived, [meta(ROOT), usage(u(10_000, 0, 1), u(10_000, 0, 1))].join("\n"));
const totalOnly = write("2026/12/10/rollout-ffffffff.jsonl", ROOT);
fs.writeFileSync(totalOnly, [meta(ROOT), usage({ ...u(0, 0, 0), total_tokens: 0 }, { ...u(0, 0, 0), total_tokens: 7_777 })].join("\n"));

await check("a rollout belongs to the project its session_meta cwd names", () => {
  assert.equal(path.resolve(codexFileRoots(inRoot).cwd), path.resolve(ROOT));
  assert.equal(codexFileRoots(noMeta), null, "no meta line: not claimed by guesswork");
});

await check("the project, its worktrees and the archive count; a sibling folder does not", () => {
  const files = codexFilesFor(ROOT).map((f) => path.basename(f)).sort();
  assert.deepEqual(files, ["rollout-aaaaaaaa.jsonl", "rollout-bbbbbbbb.jsonl", "rollout-eeeeeeee.jsonl", "rollout-ffffffff.jsonl"]);
  assert.ok(!files.includes(path.basename(sibling)));
});

if (process.platform === "win32") {
  await check("Windows: the cwd match ignores case (System32 vs system32 is one folder)", () => {
    const files = codexFilesFor(ROOT.toUpperCase());
    assert.equal(files.length, 4);
  });
}

await check("readSessions carries Codex rows tagged codex for a project with no Claude transcripts", () => {
  const r = readSessions({ root: ROOT, force: true });
  const codex = (r.rows ?? []).filter((x) => x.provider === "codex");
  assert.equal(codex.length, 4, JSON.stringify(r.rows?.map((x) => x.id)));
  const only = codex.find((x) => x.scan.unsplit === 7_777);
  assert.ok(only, "the total-only session has a row");
  assert.equal(only.assessment.level, "ok", "assessed on its empty curve, never flagged");
  assert.equal(r.totals.turns, 3, "and it adds no turns to the totals");
  assert.equal(r.missing, true, "the Claude side is still reported missing beside the Codex rows");
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\ncodex-watch-harness: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
