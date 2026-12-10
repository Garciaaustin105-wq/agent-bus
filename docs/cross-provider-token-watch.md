# Docs: cross-provider token watch

Brainstorm #4: *the savings counter reads Claude transcripts only; GLM/Codex/
other CLI transcripts are on disk and uncounted.*

Measured on this machine before the spec (the rule: no provider invented from
a format guessed at):

- **GLM** — run through Claude Code with a redirected base URL, so its
  transcripts land in `~/.claude/projects/<root-slug>/*.jsonl` in the SAME
  shape the watch already scans. Not a separate store; nothing to add. The
  uncounted transcript is not GLM.
- **Codex** — `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (plus
  `~/.codex/archived_sessions/`). A different shape, real per-turn usage, and
  24 rollouts here that every panel currently ignores.
- **Cline / others** — this machine has no Cline transcripts (its dir holds
  logs and config only). They stay out of scope until a store with real usage
  data exists to test against; the shape below is open for one more adapter,
  not for speculative ones.

## What the Codex rollout carries

Every line is JSON with a top-level `type`:

- `session_meta` — first line, once: `{ payload: { cwd, model_provider,
  originator, cli_version, … } }`. The `cwd` is the cross-provider answer to
  the per-app attribution problem Claude solves with directory slugs: a
  rollout belongs to the project whose cwd it carries.
- `event_msg` / `payload.type = "token_count"` — per turn:
  `payload.info.last_token_usage = { input_tokens, cached_input_tokens,
  cache_write_input_tokens, output_tokens, reasoning_output_tokens }` and
  `payload.info.total_token_usage = { …, total_tokens }` (cumulative).
  Measured: early token_count lines in a live rollout carry ZERO `last`
  usage with a growing `total`; later ones carry both. The mapping must be a
  rule about BOTH, not an assumption about one.
- No compaction LABELS anywhere — the compaction marker Claude writes has no
  Codex equivalent. Which is fine: token-watch.mjs's `measuredBaseline` and
  `compactionSavings` already handle unlabeled transcripts with the
  double-gated curve-drop inference (ratio AND absolute floor), gated,
  never assumed.

## The contract addition — `scanCodexTranscript(text)` (token-watch.mjs)

Pure like `scanTranscript` (takes CONTENTS, never paths; A2). Returns the
SAME scan shape — `{ turns, read, write, input, output, curve, compactions,
byTool, images, texts, files }` — so `watch`, `baselineFrom`, `assess` and
`compactionSavings` work on it unmodified. That is the whole point of reusing
the contract rather than writing a second one: the provider difference ends
at the scanner.

Per `token_count` line, in order:

- `ctx = last.input + last.cached + last.cache_write`
- if `ctx > 0` — a turn: `turns++`, `curve.push(ctx)`, and the buckets
  (`read` += cached, `write` += cache_write, `input` += last.input,
  `output` += last.output + last.reasoning_output).
- if `ctx == 0` — the measured zero-`last` shape: the turn's cost is the
  cumulative DELTA. `delta = total.total_tokens - priorTotal`; if
  `delta > 0` a turn is counted and curve gets the delta, else the line is
  not a turn. No line is forgotten silently — this file's rule.
- No `byTool`/`files` detail: the rollout does not carry per-tool results in
  an addressable shape, and D4 says never to mix exact usage with
  length-approximations. The Codex scan reports exact context numbers only,
  and the panels that rank offenders simply exclude it (they are Claude
  panels, and say so).

## Discovery + attribution — sessions.mjs

`readSessions({ root })` keeps its Claude behavior EXACTLY and adds a Codex
pass:

1. List `~/.codex/sessions/**/rollout-*.jsonl` and
   `~/.codex/archived_sessions/*.jsonl`.
2. For each file, read the FIRST line only (the `session_meta`) and match its
   `cwd` against the project root — case-folded on Windows, exact elsewhere
   (measured: this machine carries both `C:\Windows\system32` and
   `C:\Windows\System32` as cwds; they are one project).
3. A matching rollout becomes a row with the same fields Claude rows have
   (`id` from the filename, `idle` from mtime, `scan`), plus
   `provider: "codex"`. Claude rows carry `provider: "claude"`.
4. The same per-dir TTL cache pattern applies: one cache keyed by file,
   mtime+size as the key.

No rollouts for a project is a fact, not an error (D3) — the row list just
gains nothing, exactly as "no Claude transcripts" already reads.

## Renders (hub)

- The sessions list shows the provider on each row (`codex` chip), because a
  counter that does not say WHERE its numbers come from becomes a number
  nobody trusts.
- Per-space token panels gain a per-provider row: `claude N re-read` on one
  line, `codex N re-read` on another, never summed into one blended number —
  the two tools bill differently (cache ratios, reasoning tokens), and a
  blended total would be the fake-precision mistake this repo's rulebook
  exists to prevent.
- The savings headline stays COMPACTION-ONLY and per-provider: compaction
  savings computed from a mixed `scans` list may not present as one number;
  each provider's savings stand on its own line with its own baseline.

## Security / boundary

Read-only over `~/.codex` (the same trust level as reading `~/.claude`: this
machine's own transcripts, local render, no network). First-line-only reads
for attribution keep the discovery cheap; full reads happen once per file per
TTL, exactly like Claude transcripts. Nothing is uploaded, and lesson-sharing
stays scrubbed and human-gated for every provider.

## Non-goals

- No Cline/other adapters until a real transcript store exists on disk to
  write the harness fixtures FROM.
- No blending across providers anywhere a number is shown.
- No change to `scanTranscript` (Claude's shape is frozen; the hub's
  existing panels regress against it).

## Verify

- token-watch-harness additions: a synthetic Codex fixture (meta + zero-last
  token_counts + real ones) → shape compatibility, curve points, delta
  fallback, output incl. reasoning bucket; baseline from curve-drop
  inference; compactionSavings from the same fixture.
- hub-http additions: a seeded Codex row renders with its provider chip and
  its own per-provider line; the blended-total absence is pinned (the
  claude+codex sum is never rendered as a single "re-read" number).
- README totals move. No e2e change (stdio surface untouched).

## Acceptance

1. The watch's totals and the sessions list include this machine's 24 Codex
   rollouts (measured: several carry ~100k–240k contexts), attributed to the
   project by `session_meta.cwd`.
2. Every Codex-derived number on the hub is labelled provider `codex`, and
   nothing blends it with Claude's numbers.
3. Gate stays green, 20 suites; token-watch-harness grows its fixture set.
## Measured again, 2026-12-10 (when the scanner was finished)

53 rollouts, 335 usage lines with a split, on this machine:

- `total_tokens == input_tokens + output_tokens` on every line. So
  `cached_input_tokens` and `cache_write_input_tokens` are parts of
  `input_tokens`, and `reasoning_output_tokens` is part of `output_tokens`.
  The first draft added them on top and nearly doubled the context curve
  (cached was non-zero on 332 of 335 lines). The context of a turn is
  `input_tokens`.
- 5 lines repeat `last_token_usage` while the cumulative does not move: a
  repeated event, not a turn. Skipped.
- 42 of the 53 rollouts (Codex Desktop) carry ONE usage line with every field
  zero except `total_tokens`. That total is exact and billed, so it is kept as
  `unsplit`: it counts toward a session's burned tokens, but joins no bucket,
  turn or curve (D4), and so never feeds the baseline or compaction maths.
- A rollout whose `cwd` is inside the project (`<root>/.claude/worktrees/…`)
  is the project's, the same rule the Claude side uses.

Check: every rollout's counted tokens equal its own final `total_tokens`
(40,215,821 of 40,215,821).
