/**
 * The steward with no model (problem/steward-dormant-no-model, draft t22).
 *
 * Every steward duty asks a model for a reply and then PARSES it with a strict
 * parser in steward.mjs. These deciders produce that same reply from plain
 * rules, so an install with no runner gets triage, first-passes, briefs and
 * rule proposals instead of a dormant steward — and everything downstream
 * (the parsers, the filing, the human-verdict gate) is untouched.
 *
 * They are deliberately modest. Each one says in its own output that it was
 * decided by rules, not read by a model (C2: report what was measured, never
 * dress a keyword match up as a judgement). A runner, when one exists, still
 * takes precedence: the hub only reaches for these when findRunner fails.
 *
 * Pure: no I/O, no clock, no state. Each returns the raw TEXT the matching
 * parse* function expects.
 */

const RULES_TAG = "(rules, no model)";

const oneLine = (s, max) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

// The first one or two sentences — a brief's PROBLEM line, a reason.
function lead(text, max = 400) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  const m = t.match(/^(.+?[.!?])(\s+.+?[.!?])?(\s|$)/);
  return oneLine(m ? m[1] + (m[2] ?? "") : t, max);
}

// ── duty 1: triage ──────────────────────────────────────────────────────────

// Order matters: a report that says it is already fixed is knowledge, not a
// fix task, whatever its key; a failed task is always a defect.
// Notes on this bus lead with the outcome ("FIXED: …", "FIX 2026-09-13 …",
// "RESOLVED 2026-09-13 (…)"), so only the opening words are trusted.
const RESOLVED = /^\W*(fix|fixed|resolved|shipped|done|decided|user decision|user ruling)\b/i;
const ROUTING = /\b(runner|routing|route[sd]?|ollama|qwen|gpt-oss|glm|lm studio|llama\.cpp|vllm|num_predict|predict budget)\b/i;
const LESSON = /\b(lesson|learned|miss|should have|next time|rule [A-Z]\d+)\b/i;

export function triageDecision(report) {
  const value = String(report?.value ?? "");
  const key = String(report?.key ?? "");
  let kind;
  let why;
  if (report?.source === "failed-task" || report?.source === "task") {
    kind = "defect";
    why = "a task that failed is a defect";
  } else if (RESOLVED.test(value)) {
    kind = "lesson";
    why = "the report opens by saying it is already fixed or decided";
  } else if (ROUTING.test(value) && !key.startsWith("defect/")) {
    kind = "routing-fact";
    why = "the report is about which runner or model gets the work";
  } else if (LESSON.test(value) && !key.startsWith("defect/")) {
    kind = "lesson";
    why = "the report describes a mistake whose fix is knowledge";
  } else {
    kind = "defect";
    why = key.startsWith("defect/") ? "filed under defect/" : "a reported problem with no sign it is fixed";
  }
  return JSON.stringify({ kind, duplicateOf: null, reason: `${why} ${RULES_TAG}` });
}

// ── duty 2: review first-pass ───────────────────────────────────────────────

// steward.mjs's mechanicalConcern has already ruled out an empty result and a
// repetition loop before this runs. These are the other failures a draft can
// show on its face: the runner's own truncation marker, an unclosed code
// fence, a body cut off mid-word.
export function reviewDecision(signal) {
  const result = String(signal?.result ?? "");
  const trimmed = result.trimEnd();
  if (/^\s*\[no final answer/i.test(result)) {
    return JSON.stringify({ verdict: "concerns", reason: `the runner stopped before a final answer ${RULES_TAG}.` });
  }
  if (((result.match(/```/g) ?? []).length) % 2 === 1) {
    return JSON.stringify({ verdict: "concerns", reason: `a code block is opened and never closed: the draft is probably truncated ${RULES_TAG}.` });
  }
  if (trimmed.length > 400 && /[A-Za-z0-9_,(\[{]$/.test(trimmed) && !/[.!?)}\]`'"]$/.test(trimmed)) {
    return JSON.stringify({ verdict: "concerns", reason: `the draft ends mid-line: probably truncated ${RULES_TAG}.` });
  }
  return JSON.stringify({
    verdict: "pass",
    reason: `mechanical checks only (not empty, no loop, no truncation marks); nobody has read it against the brief ${RULES_TAG}.`,
  });
}

// ── duty 3: brief drafting ──────────────────────────────────────────────────

// Things a runner can act on, lifted verbatim from the report.
function contextOf(text) {
  const t = String(text ?? "");
  const files = [...new Set(t.match(/[\w./-]+\.(?:mjs|cjs|js|ts|tsx|json|md|html|css|py|cmd|ps1|yaml|yml)\b/g) ?? [])].slice(0, 8);
  const code = [...new Set((t.match(/`[^`\n]{2,80}`/g) ?? []).map((s) => s.slice(1, -1)))].slice(0, 6);
  const commits = [...new Set(t.match(/\b[0-9a-f]{7,12}\b/g) ?? [])].filter((h) => /[a-f]/.test(h) && /\d/.test(h)).slice(0, 6);
  const lines = [];
  if (files.length) lines.push(`Files named: ${files.join(", ")}.`);
  if (code.length) lines.push(`Named in the report: ${code.join(" | ")}.`);
  if (commits.length) lines.push(`Commits named: ${commits.join(", ")}.`);
  return lines.length ? lines.join("\n") : "The report names no files, commands or commits.";
}

export function briefDecision(signal) {
  const value = String(signal?.value ?? "");
  const claimed = value.match(/CLAIMED:\s*(.+?)(?=\s+TRUE:|$)/s)?.[1];
  const truth = value.match(/TRUE:\s*(.+?)(?=\s+(?:CAUGHT BY|FIX|SCOPE):|$)/s)?.[1];
  const must = [
    `- The behaviour the report "${oneLine(signal?.key, 80)}" describes no longer happens, shown by a test that fails before the fix and passes after it (E1).`,
    truth ? `- What is actually true after the fix matches: ${oneLine(truth, 300)}` : null,
    claimed ? `- The claim "${oneLine(claimed, 200)}" is either made true or no longer made.` : null,
    "- The full test suite (npm test) still passes.",
  ].filter(Boolean);
  return [
    `PROBLEM: ${lead(value) || oneLine(signal?.title, 200)}`,
    "",
    "MUST PRODUCE:",
    ...must,
    "",
    "DO NOT:",
    "- Change behaviour the report does not mention.",
    "- Delete or rewrite anything on the board or in the state file.",
    "- Skip or weaken an existing test to make the suite pass.",
    "",
    "CONTEXT:",
    contextOf(value),
    `Drafted from the report's own words by rules, not a model: read it in full before approving. Full report: board key ${oneLine(signal?.key, 120)}.`,
  ].join("\n");
}

// ── duty 4: rule promotion ──────────────────────────────────────────────────

// A miss reported three times is a check nobody wrote down. Without a model
// the honest rule is the check itself: the claim that kept being wrong, what
// was true, and "verify before you say it again". Filed under E (verification)
// with the next free number; the maintainer renumbers and rewords.
export function promotionDecision(signal, existingRuleIds = []) {
  const value = String(signal?.value ?? "");
  const claimed = oneLine(value.match(/CLAIMED:\s*(.+?)(?=\s+TRUE:|$)/s)?.[1] ?? "", 240);
  const truth = oneLine(value.match(/TRUE:\s*(.+?)(?=\s+(?:CAUGHT BY|FIX|SCOPE):|$)/s)?.[1] ?? "", 400);
  const used = existingRuleIds
    .filter((id) => /^E\d+$/.test(id))
    .map((id) => Number(id.slice(1)));
  const id = `E${(used.length ? Math.max(...used) : 0) + 1}`;
  const title = claimed
    ? `Check before claiming: ${oneLine(claimed, 70)}`
    : `Check before repeating: ${oneLine(signal?.key, 70)}`;
  const body = [
    `This miss has been reported ${Number(signal?.seen ?? 3)} times, so recalling the answer is not enough.`,
    claimed ? `What kept being claimed: ${claimed}` : `What kept going wrong: ${lead(value, 240)}`,
    truth ? `What was true: ${truth}` : null,
    "Before stating this again, check it against the code or the running system, the same turn.",
  ].filter(Boolean);
  return JSON.stringify({
    rule: [`### ${id}. ${title}`, ...body].join("\n"),
    reason: `the same miss reached the three-report threshold; rule drafted from the miss's own CLAIMED/TRUE words ${RULES_TAG}.`,
    source: signal?.key ?? null,
  });
}

// The set the steward ticks take as `decide`.
export const stewardRules = {
  triage: triageDecision,
  review: reviewDecision,
  brief: briefDecision,
  promotion: promotionDecision,
};
