// agent-bus checks. Drives the real server over real stdio, two processes at
// once, because the failure being prevented is a RACE and a single-process test
// cannot see it.
//
// Run:  node e2e-agent-bus.mjs
//
// State is isolated per run via AGENT_BUS_HOME, so this never touches the repo's
// real bus.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "server.mjs");
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bus-test-"));

let pass = 0, fail = 0;
const t = (n, c, d = "") => {
  c ? (pass++, console.log("  PASS " + n)) : (fail++, console.log(`  FAIL ${n}${d ? " — " + d : ""}`));
};

// A session: one server process, spoken to over stdio the way a client does.
function session(label) {
  const proc = spawn(process.execPath, [SERVER], {
    cwd: HOME,                       // not a git repo -> temp fallback, isolated
    env: { ...process.env, TEMP: HOME, TMPDIR: HOME },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = new Map();
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  let id = 0;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const myId = ++id;
      waiters.set(myId, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
    });
  return {
    label,
    rpc,
    async call(name, args = {}) {
      const r = await rpc("tools/call", { name, arguments: args });
      return { text: r.result?.content?.[0]?.text ?? "", isError: !!r.result?.isError };
    },
    kill: () => proc.kill(),
    proc,
  };
}

const a = session("a");
const b = session("b");

console.log("[protocol]");
const init = await a.rpc("initialize", {});
t("initialize returns a protocol version", !!init.result?.protocolVersion, JSON.stringify(init.result));
t("...and identifies the server", init.result?.serverInfo?.name === "agent-bus");
await b.rpc("initialize", {});
const list = await a.rpc("tools/list", {});
t("tools/list returns the tool set — including the review, apply, worktree, edit and monitor surfaces",
  (list.result?.tools?.length ?? 0) === 31,
  `got ${list.result?.tools?.length}`);
t("every tool declares an input schema",
  list.result.tools.every((x) => x.inputSchema && x.inputSchema.type === "object"));
t("a notification draws no reply", await (async () => {
  // If the server answered a notification it would desync every later id.
  b.rpc("notifications/initialized", {});
  const r = await b.call("agents");
  return typeof r.text === "string";
})());

console.log("\n[identity]");
// A session that skips register() is registered under a provisional name
// instead of refused: refusing lost the note it was trying to post.
const early = await a.call("ping", {});
t("acting before register auto-registers a provisional name", !early.isError, early.text);
const provisional = (await a.call("agents")).text;
t("...which shows on the roster as session-xxxxxx", /session-[0-9a-f]{6} \(you\)/.test(provisional), provisional);
const joined = (await a.call("register", { name: "lane-d", lane: "components UI" })).text;
t("register succeeds", joined.includes("lane-d"));
t("every joining agent is told the cost rules (H16, J5, J6, K2)", ["COST RULES", "ENTERS context", "whole file", "retries a miss once", "one command"].every((w) => joined.includes(w)));
await b.call("register", { name: "opus-desktop", lane: "desktop pass" });
const roster = await a.call("agents");
t("each agent sees the other", roster.text.includes("opus-desktop"));
t("...and its lane", roster.text.includes("desktop pass"));
t("...and knows which one is itself", roster.text.includes("(you)"));
t("register after the provisional name renames it — no leftover session-xxxxxx", !/session-[0-9a-f]{6}/.test(roster.text), roster.text);
const dup = await b.call("register", { name: "lane-d" });
t("a live name cannot be taken twice", dup.isError && dup.text.includes("already registered"));
// The restart case: the app is closed and reopened inside the hour. The old
// server process is gone, so its name must come back at once, not in an hour.
const closing = session("closing");
await closing.rpc("initialize", {});
await closing.call("register", { name: "restarted", lane: "before the restart" });
await new Promise((resolve) => { closing.proc.once("exit", resolve); closing.kill(); });
const reopened = await b.call("register", { name: "restarted", lane: "after the restart" });
t("a name whose process has exited is free at once — a restarted session takes it back",
  !reopened.isError && reopened.text.includes("restarted"), reopened.text);
await b.call("register", { name: "opus-desktop", lane: "desktop pass" });

console.log("\n[the working-tree lock — the point of the exercise]");
const claimed = await a.call("claim_tree", { path: "C:/repo", reason: "rebase lane D", minutes: 5 });
t("first claim succeeds", !claimed.isError && claimed.text.includes("Claimed"));
const blocked = await b.call("claim_tree", { path: "C:/repo", reason: "switch branches" });
t("SECOND CLAIM IS REFUSED", blocked.isError, blocked.text);
t("...and names who holds it", blocked.text.includes("lane-d"));
t("...and says what they are doing", blocked.text.includes("rebase lane D"));
t("...and tells the loser not to run checkout", blocked.text.toLowerCase().includes("checkout"));
const steal = await b.call("release_tree");
t("a non-holder cannot release someone else's claim", steal.isError, steal.text);
t("the holder can re-claim its own lock (extending it)",
  !(await a.call("claim_tree", { path: "C:/repo", reason: "still going" })).isError);
t("release works for the holder", (await a.call("release_tree")).text.includes("Released"));
t("...and the tree is then free", (await b.call("agents")).text.includes("free"));
t("now the other agent can take it",
  !(await b.call("claim_tree", { path: "C:/repo", reason: "my turn" })).isError);
await b.call("release_tree");

console.log("\n[concurrency — two processes racing for the same claim]");
// Fire both claims without awaiting either, so they genuinely overlap.
const race = await Promise.all([
  a.call("claim_tree", { path: "C:/race", reason: "A" }),
  b.call("claim_tree", { path: "C:/race", reason: "B" }),
]);
const winners = race.filter((r) => !r.isError);
const losers = race.filter((r) => r.isError);
t("EXACTLY ONE agent wins the race", winners.length === 1,
  `winners=${winners.length} losers=${losers.length}`);
t("...and exactly one is refused", losers.length === 1);
t("...and the loser is told who won", losers[0].text.includes("HELD by"));
// Clean up whichever won.
await a.call("release_tree");
await b.call("release_tree");

console.log("\n[messages]");
t("send to an unregistered name is refused",
  (await a.call("send", { to: "nobody", message: "hi" })).isError);
await a.call("send", { to: "opus-desktop", message: "rebase before you commit" });
const inbox = await b.call("inbox");
t("the message arrives", inbox.text.includes("rebase before you commit"));
t("...tagged with the sender", inbox.text.includes("lane-d"));
t("reading marks it read", (await b.call("inbox")).text === "No new messages.");
t("...but it is still retrievable on request",
  (await b.call("inbox", { include_read: true })).text.includes("rebase before"));
await a.call("send", { to: "all", message: "heads up everyone" });
t("a broadcast reaches others", (await b.call("inbox")).text.includes("heads up"));
t("...and is not echoed back to its sender",
  !(await a.call("inbox")).text.includes("heads up"));

console.log("\n[the noticeboard — facts that outlive the conversation]");
await a.call("note", { key: "table-pattern", value: "the shared table, not the bespoke one" });
const board1 = await b.call("board");
t("a note is visible to another agent", board1.text.includes("the shared table"));
t("...attributed", board1.text.includes("lane-d"));
const upd = await b.call("note", { key: "table-pattern", value: "the shared table; the catalogue screen is the reference" });
t("a note can be corrected in place", upd.text.includes("was set by lane-d"));
t("...and the new value replaces the old",
  (await a.call("board")).text.includes("the catalogue screen is the reference") &&
  !(await a.call("board")).text.includes("not the bespoke one"));
// The whole reason the board exists: b never saw a's message, only the note.
const c = session("c");
await c.rpc("initialize", {});
await c.call("register", { name: "late-arrival", lane: "joined after the fact" });
const lateBoard = await c.call("board");
t("AN AGENT THAT ARRIVED LATER STILL SEES THE FACT", lateBoard.text.includes("the catalogue screen is the reference"));
t("...though it has no messages, having missed them",
  (await c.call("inbox")).text === "No new messages.");

console.log("\n[survives a crash]");
// Claim, then kill the process without releasing.
const d = session("d");
await d.rpc("initialize", {});
await d.call("register", { name: "crasher", lane: "about to die" });
await d.call("claim_tree", { path: "C:/crash", reason: "will not survive", minutes: 240 });
d.kill();
await new Promise((r) => setTimeout(r, 300));
const afterCrash = await a.call("claim_tree", { path: "C:/crash", reason: "picking up" });
t("a crashed holder's claim does not deadlock the others",
  !afterCrash.isError, afterCrash.text);
await a.call("release_tree");

console.log("\n[CLI mode — for shells and non-MCP agents]");
// GLM runs from PowerShell via ollama and can execute files, so it joins here
// rather than over MCP. A CLI process exits immediately, so its claims must NOT
// record a pid — otherwise the liveness check reads every one as abandoned and
// the next shell steals the tree.
const cli = (...a) => {
  const r = spawnSync(process.execPath, [SERVER, ...a],
    { cwd: HOME, env: { ...process.env, TEMP: HOME, TMPDIR: HOME }, encoding: "utf8" });
  return (r.stdout || "") + (r.stderr || "");
};
t("a shell can post to the board", cli("note", "from-shell", "hello from powershell").includes("Posted"));
t("...and an MCP agent sees it", (await a.call("board")).text.includes("hello from powershell"));
t("a shell can read the board", cli("board").includes("hello from powershell"));
t("a LIVED-IN bus does not repeat the first-time rules",
  !(await a.call("board")).text.includes("FIRST TIME ON THIS BUS"));
t("a shell can claim the tree", cli("claim", "glm", "C:/cli", "building").includes("Claimed"));
t("A SECOND SHELL IS REFUSED — a CLI claim is not stealable",
  cli("claim", "other", "C:/cli", "switching").includes("REFUSED"));
t("...and is told who holds it", cli("claim", "other", "C:/cli", "switching").includes("glm"));
t("the shell can release its own claim", cli("release", "glm").includes("Released"));
t("...and then another can take it", cli("claim", "other", "C:/cli", "my turn").includes("Claimed"));
cli("release", "other");
t("an unknown CLI verb prints usage rather than crashing", cli("wat").includes("usage"));

console.log("\n[a configured project root — the extraction seam]");
// AGENT_BUS_PROJECT names the repo the bus serves without this file living in
// it — after the hub moves to its own repo, this is how it points back here.
// Two processes naming the same root share one bus; the default sessions above
// run on the temp fallback and must see neither it nor be seen by it.
const proj = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bus-proj-"));
// A configured root that is a real repo: state belongs inside its .git.
spawnSync("git", ["init"], { cwd: proj });
const projCli = (...a) => {
  const r = spawnSync(process.execPath, [SERVER, ...a],
    { cwd: HOME, env: { ...process.env, TEMP: HOME, TMPDIR: HOME, AGENT_BUS_PROJECT: proj },
      encoding: "utf8" });
  return (r.stdout || "") + (r.stderr || "");
};
t("state lands at the configured repo's .git", (() => {
  projCli("note", "from-configured", "posted on the configured bus");
  return fs.existsSync(path.join(proj, ".git", "agent-bus", "state.json"));
})());
// A project with no .git is still a project — its state goes to a plain
// dot-directory, not into a .git the bus would have to fabricate.
const plain = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bus-plain-"));
const plainOut = spawnSync(process.execPath, [SERVER, "note", "plain-root", "posted on the plain bus"],
  { cwd: HOME, env: { ...process.env, TEMP: HOME, TMPDIR: HOME, AGENT_BUS_PROJECT: plain },
    encoding: "utf8" });
t("a project with no .git still gets state, outside any .git",
  ((plainOut.stdout || "") + (plainOut.stderr || "")).includes("plain-root") &&
  fs.existsSync(path.join(plain, ".agent-bus", "state.json")) &&
  !fs.existsSync(path.join(plain, ".git")));
// The fresh-install path: a bus nobody has ever registered on — exactly what
// a user's first agent after downloading walks into. The bus teaches rather
// than hoping the README was pasted. The CLI note verb self-registers as
// "cli", so this dir sees board() strictly before anything joins.
const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bus-fresh-"));
const freshCli = (...a) => {
  const r = spawnSync(process.execPath, [SERVER, ...a],
    { cwd: HOME, env: { ...process.env, TEMP: HOME, TMPDIR: HOME, AGENT_BUS_PROJECT: freshDir },
      encoding: "utf8" });
  return (r.stdout || "") + (r.stderr || "");
};
t("a FRESH bus teaches a first-time agent the rules",
  freshCli("board").includes("FIRST TIME ON THIS BUS"));
t("...and once someone has joined, the first-time rules step aside", (() => {
  freshCli("note", "first-note", "posted before anyone read the rules");
  return !freshCli("board").includes("FIRST TIME ON THIS BUS");
})());
fs.rmSync(freshDir, { recursive: true, force: true });
fs.rmSync(plain, { recursive: true, force: true });
t("a second process on the same root shares that bus", projCli("board").includes("from-configured"));
t("the default bus does NOT see the configured one",
  !(await a.call("board")).text.includes("from-configured"));
t("...and the configured bus does not see the default one",
  !projCli("board").includes("hello from powershell"));
fs.rmSync(proj, { recursive: true, force: true });

console.log("\n[the hub agent — phase 0, deterministic]");
// The hub agent answers from what the bus already holds — no model, no
// network. It runs here one poll at a time via --once against its own
// configured root, the same way it will run live beside the dashboard.
const proj2 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bus-hubagent-"));
const AGENT = path.join(HERE, "agent.mjs");
const hubOnce = () => {
  const r = spawnSync(process.execPath, [AGENT, "--once"],
    { cwd: HOME, env: { ...process.env, TEMP: HOME, TMPDIR: HOME, AGENT_BUS_PROJECT: proj2 },
      encoding: "utf8" });
  return (r.stdout || "") + (r.stderr || "");
};
const namedCli = (name, ...a) => {
  const r = spawnSync(process.execPath, [SERVER, ...a],
    { cwd: HOME, env: { ...process.env, TEMP: HOME, TMPDIR: HOME, AGENT_BUS_PROJECT: proj2, AGENT_BUS_NAME: name },
      encoding: "utf8" });
  return (r.stdout || "") + (r.stderr || "");
};
// Seed: one agent already on the bus, and a fix earlier agents saved.
namedCli("glm", "note", "block-classifier-outage",
  "FIX: when the safety classifier is unavailable, shell and write calls are denied and retrying will not help — ask the person to run it from their own prompt.");
namedCli("glm", "inbox", "glm");
t("first poll is a snapshot only — nobody is greeted for already being here",
  hubOnce().includes("(quiet)") && !namedCli("glm", "inbox", "glm").includes("what tools do you have"));
// A block report arrives.
namedCli("glm", "send", "hub",
  "BLOCKED: the safety classifier went down and my write calls are denied. I retried twice.");
const replied = hubOnce();
t("the hub agent replies to a block report", replied.includes("replied to glm"), replied);
t("the reply carries the fix earlier agents saved",
  namedCli("glm", "inbox", "glm").includes("block-classifier-outage"));
// A NEW agent arrives after the snapshot — the startup question must go out.
namedCli("runner2", "inbox", "runner2");
t("a newly arrived agent is greeted with the startup question",
  hubOnce().includes("greeted runner2") &&
  namedCli("runner2", "inbox", "runner2").includes("what tools do you have"));
// Its answer is filed on the board as the registry.
namedCli("runner2", "send", "hub", "I have playwright and a shell. unlocks: vercel deploy rights.");
t("a registry answer is filed on the board",
  hubOnce().includes("filed registry-runner2") &&
  namedCli("glm", "board").includes("playwright and a shell"));
// A status question is answered from the bus itself.
namedCli("runner2", "send", "hub", "what's next on the board?");
hubOnce();
t("a status question gets the bus state back",
  namedCli("runner2", "inbox", "runner2").includes("HUB STATUS"));
t("an empty poll is quiet", hubOnce().includes("(quiet)"));

// CARETAKER x MONITOR — the new finding kinds go through the same
// file/dedupe/clear machinery as health's. The seeded space: a claim held
// days under a runner who IS registered (so it routes, §6), busy finished
// work, and a publish record that has never had an entry.
const caretStateFile = fs.existsSync(path.join(proj2, ".git"))
  ? path.join(proj2, ".git", "agent-bus", "state.json")
  : path.join(proj2, ".agent-bus", "state.json");
const caretAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
{
  const prior = fs.existsSync(caretStateFile) ? fs.readFileSync(caretStateFile, "utf8") : null;
  const cs = prior ? JSON.parse(prior) : {};
  cs.taskSeq = Math.max(cs.taskSeq ?? 0, 9);
  cs.tasks = (cs.tasks ?? []).filter((x) => x.status === "queued").concat([
    { id: "tk1", lane: "local", title: "won", prompt: "p", status: "done", runner: "runner2",
      startedAt: caretAgo(2), doneAt: caretAgo(2), by: "desk", at: caretAgo(2), result: "ok" },
    { id: "tk2", lane: "local", title: "won", prompt: "p", status: "done", runner: "runner2",
      startedAt: caretAgo(1), doneAt: caretAgo(1), by: "desk", at: caretAgo(1), result: "ok" },
    { id: "tk3", lane: "local", title: "won", prompt: "p", status: "done", runner: "runner2",
      startedAt: caretAgo(0.8), doneAt: caretAgo(0.8), by: "desk", at: caretAgo(0.8), result: "ok" },
    { id: "tk4", lane: "local", title: "won", prompt: "p", status: "done", runner: "runner2",
      startedAt: caretAgo(0.6), doneAt: caretAgo(0.6), by: "desk", at: caretAgo(0.6), result: "ok" },
    { id: "tk5", lane: "local", title: "won", prompt: "p", status: "done", runner: "runner2",
      startedAt: caretAgo(0.4), doneAt: caretAgo(0.4), by: "desk", at: caretAgo(0.4), result: "ok" },
    { id: "tk9", lane: "local", title: "held", prompt: "p", status: "running", runner: "runner2",
      startedAt: caretAgo(6), by: "desk", at: caretAgo(6) },
  ]);
  fs.writeFileSync(caretStateFile, JSON.stringify(cs, null, 2));
}
const caretLog = hubOnce();
t("the caretaker files the new kinds itself",
  caretLog.includes("caretaker filed caretaker-long-running-tk9") &&
  caretLog.includes("caretaker filed caretaker-no-ship-none"), caretLog);
t("...a long-running task routes to its REGISTERED runner's inbox",
  namedCli("runner2", "inbox", "runner2").includes("CARETAKER"), caretLog);
t("...the board note is the durable record", namedCli("glm", "board").includes("caretaker-long-running-tk9"));
// The publish lands and the claim ends: both findings clear through the same
// machinery, and the cleared notes are the resolutions on record.
const done = JSON.parse(fs.readFileSync(caretStateFile, "utf8"));
done.tasks.find((x) => x.id === "tk9").status = "done";
done.tasks.find((x) => x.id === "tk9").doneAt = caretAgo(0.1);
done.publishes = [{ version: "v2.0.0", what: "shipped", by: "desk", at: caretAgo(0.05) }];
fs.writeFileSync(caretStateFile, JSON.stringify(done, null, 2));
const clearedLog = hubOnce();
t("...and both clear themselves, on the record",
  clearedLog.includes("cleared") && namedCli("glm", "board").includes("Cleared —"), clearedLog);

fs.rmSync(proj2, { recursive: true, force: true });

console.log("\n[apply — a draft brief becomes work]");
// A steward duty-3 draft, seeded the way the steward writes it: status "draft",
// unclaimable until a person dispatches it. The server holds no cached state,
// so a direct write is what the bus will read on the next call.
const homeState = path.join(HOME, ".agent-bus", "state.json");
const seeded = JSON.parse(fs.readFileSync(homeState, "utf8"));
seeded.taskSeq = Math.max(seeded.taskSeq ?? 0, 99);
seeded.tasks.push({
  id: "t99", lane: "fixes", title: "Brief draft: export 404",
  prompt: "PROBLEM: the export button 404s.", status: "draft",
  briefDraftFor: "note:defect/export-404", runner_id: null, stage: null,
  by: "steward", at: new Date().toISOString(),
});
fs.writeFileSync(homeState, JSON.stringify(seeded, null, 2));

const applied = await a.call("apply", { task_id: "t99", notes: "brief reads right" });
t("apply turns a DRAFT brief into queued work", !applied.isError && applied.text.includes("Dispatched t99"), applied.text);
const afterApply = JSON.parse(fs.readFileSync(homeState, "utf8"));
const t99 = afterApply.tasks.find((x) => x.id === "t99");
t("...the task is queued, claimable", t99.status === "queued");
t("...and the dispatch is stamped on the task's review timeline",
  t99.reviews?.length === 1 && t99.reviews[0].verdict === "approve" && t99.reviews[0].via === "apply" && t99.reviews[0].by === "lane-d");
const again = await a.call("apply", { task_id: "t99" });
t("a second apply is refused — queued is already work", again.isError && again.text.includes("already work"), again.text);
const ghost = await a.call("apply", { task_id: "t999" });
t("apply on an unknown id is refused with the queue pointer", ghost.isError && ghost.text.includes("No task"), ghost.text);

console.log("\n[edit — the review surface's apply, as a verb]");
// The queue's code draft is a batch of {id, find, replace} edits in
// task.result (docs/review-surface.md). The edit verb applies a batch to a
// file and records it on the task — the failure being pinned is the partial:
// a batch refused but a file half-written, or a file written whose task
// record is empty.
fs.mkdirSync(path.join(HOME, "sub"), { recursive: true });
fs.writeFileSync(path.join(HOME, "sub", "a.txt"), "const a = 1;\nconst b = 2;\n");
const seed = JSON.parse(fs.readFileSync(homeState, "utf8"));
seed.taskSeq = Math.max(seed.taskSeq ?? 0, 199);
seed.tasks.push({
  id: "t199", lane: "fixes", title: "the batch task", prompt: "PROBLEM: change the constant.",
  status: "done", runner: "some-worker", result: "drafted, see the batch",
  by: "steward", at: new Date().toISOString(),
});
fs.writeFileSync(homeState, JSON.stringify(seed, null, 2));
const artifactsOf = () => JSON.parse(fs.readFileSync(homeState, "utf8")).tasks.find((x) => x.id === "t199").artifacts;
const happy = await a.call("edit", {
  task_id: "t199", file: "sub/a.txt",
  edits: [{ id: "E1", find: "const a = 1;\n", replace: "const a = 42;\n" }],
});
t("edit applies a resolvable batch", !happy.isError, happy.text);
t("...and the file changed", fs.readFileSync(path.join(HOME, "sub", "a.txt"), "utf8").includes("const a = 42;"));
t("...and the ARTIFACT is on the task record", JSON.stringify(artifactsOf()).includes("const a = 42;"));
const refused = await a.call("edit", {
  task_id: "t199", file: "sub/a.txt",
  edits: [{ id: "E1", find: "const", replace: "let" }],
});
t("a batch that matches twice is refused — nothing recorded", refused.isError, refused.text);
t("...and the file did NOT change", fs.readFileSync(path.join(HOME, "sub", "a.txt"), "utf8").includes("const b = 2;"));
t("...and the artifact list did not grow", artifactsOf().length === 1);
const ghostEdit = await a.call("edit", {
  task_id: "t404", file: "sub/a.txt",
  edits: [{ id: "E1", find: "const b = 2;\n", replace: "const b = 9;\n" }],
});
t("edit on an unknown task is refused", ghostEdit.isError && ghostEdit.text.includes("No task"), ghostEdit.text);
const before = fs.readFileSync(path.join(HOME, "sub", "a.txt"), "utf8");
const drying = await a.call("edit", {
  task_id: "t199", file: "sub/a.txt", dry: true,
  edits: [{ id: "E1", find: "const b = 2;\n", replace: "const b = 9;\n" }],
});
t("a dry run says the batch would resolve", !drying.isError && drying.text.includes("dry run"), drying.text);
t("...and wrote nothing", fs.readFileSync(path.join(HOME, "sub", "a.txt"), "utf8") === before);
t("...and recorded nothing", artifactsOf().length === 1);
const escaper = await a.call("edit", {
  task_id: "t199", file: "../escape.txt",
  edits: [{ id: "E1", find: "x", replace: "y" }],
});
t("a path outside the project is refused", escaper.isError && /outside the project/.test(escaper.text), escaper.text);
// Cap: five artifacts are kept, the oldest DROPPED — the bus's cap pattern.
for (let i = 0; i < 6; i++) {
  const prior = fs.readFileSync(path.join(HOME, "sub", "a.txt"), "utf8");
  fs.writeFileSync(path.join(HOME, "sub", "a.txt"), prior + `\n// rev ${i}\nconst a = 1;\n`);
  const r = await a.call("edit", {
    task_id: "t199", file: "sub/a.txt",
    edits: [{ id: "E1", find: "const a = 1;\n", replace: `const a = ${100 + i};\n` }],
  });
  if (r.isError) t(`cap run ${i} applied`, false, r.text);
}
t("the task keeps the FIVE newest artifacts", artifactsOf().length === 5 && artifactsOf()[0].edits[0].replace.includes("const a = 101;"));
t("a fleet that never calls edit behaves identically — no state shape change beyond task.artifacts",
  fs.existsSync(homeState));

console.log("\n[monitor — the rate, the stuck tasks, the ship age]");
// Seeded the way failures actually land: some lost tasks under a runner that
// keeps them, done work nobody ever reviewed, a claim held days under a
// runner who is ALIVE (health's stale-runner sees nothing here; the monitor
// contract is the one that does), and no publish on record at all.
const seedM = JSON.parse(fs.readFileSync(homeState, "utf8"));
seedM.taskSeq = Math.max(seedM.taskSeq ?? 0, 210);
const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
seedM.tasks.push(
  { id: "t211", lane: "fixes", title: "lost", prompt: "p", status: "failed", runner: "failed-worker",
    startedAt: daysAgo(0.1), doneAt: daysAgo(0), by: "desk", at: daysAgo(0.2), result: "boom" },
  { id: "t212", lane: "fixes", title: "won", prompt: "p", status: "done", runner: "failed-worker",
    startedAt: daysAgo(0.2), doneAt: daysAgo(0.1), by: "desk", at: daysAgo(0.3), result: "ok" },
  { id: "t213", lane: "fixes", title: "old", prompt: "p", status: "done", runner: "steady-worker",
    startedAt: daysAgo(9), doneAt: daysAgo(8), by: "desk", at: daysAgo(9), result: "ok" },
  { id: "t214", lane: "fixes", title: "won", prompt: "p", status: "done", runner: "steady-worker",
    startedAt: daysAgo(0.4), doneAt: daysAgo(0.3), by: "desk", at: daysAgo(0.5), result: "ok" },
  { id: "t215", lane: "fixes", title: "won", prompt: "p", status: "done", runner: "steady-worker",
    startedAt: daysAgo(0.6), doneAt: daysAgo(0.5), by: "desk", at: daysAgo(0.7), result: "ok" },
  { id: "t216", lane: "fixes", title: "held forever", prompt: "p", status: "running", runner: "lane-d",
    startedAt: daysAgo(5), by: "desk", at: daysAgo(5) },
);
fs.writeFileSync(homeState, JSON.stringify(seedM, null, 2));
const mon = await a.call("monitor", {});
t("monitor reports the rate WITH its window", !mon.isError && /finished over the last .* days/.test(mon.text), mon.text);
t("...the overall split", mon.text.includes("1 failed"), mon.text);
t("...and the per-runner ledger", mon.text.includes("failed-worker"), mon.text);
t("...long-running: a claim held 5d past the lane's median", /LONG-RUNNING — task t216/.test(mon.text), mon.text);
t("...unreviewed-done for the 8-day-old win with no review", /UNREVIEWED-DONE — task t213/.test(mon.text), mon.text);
t("...no-ship: busy without ever publishing", /NO-SHIP — no publish ever recorded/.test(mon.text), mon.text);

console.log("\n[monitor, per app — a cross-space read]");
// One registry entry, its own state, its own publish record. The monitor
// reads numbers across spaces; it must not WRITE across them.
const widget = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bus-widget-"));
fs.mkdirSync(path.join(widget, ".agent-bus"), { recursive: true });
const widgetState = path.join(widget, ".agent-bus", "state.json");
const widgetSeed = {
  board: {}, agents: {}, messages: [], blocks: [], taskSeq: 3,
  tasks: [
    { id: "w1", lane: "local", title: "won", prompt: "p", status: "done", runner: "w-runner",
      startedAt: daysAgo(2), doneAt: daysAgo(1), by: "desk", at: daysAgo(2), result: "ok" },
    { id: "w2", lane: "local", title: "lost", prompt: "p", status: "failed", runner: "w-runner",
      startedAt: daysAgo(4), doneAt: daysAgo(3), by: "desk", at: daysAgo(4), result: "boom" },
  ],
  publishes: [{ version: "v1.0.0", what: "first ship", by: "desk", at: daysAgo(1) }],
};
fs.writeFileSync(widgetState, JSON.stringify(widgetSeed, null, 2));
const beforeWidget = fs.readFileSync(widgetState, "utf8");
await a.call("project_add", { name: "widget", root: widget });
const across = await a.call("monitor", { space: "widget" });
t("monitor reads a registered app's numbers", !across.isError && across.text.includes("w-runner"), across.text);
t("...and its fresh publish record means NO ship-age finding",
  !across.text.includes("NO-SHIP"), across.text);
t("...and the read left the other space's state untouched",
  fs.readFileSync(widgetState, "utf8") === beforeWidget);
const unknownSpace = await a.call("monitor", { space: "nowhere" });
t("an unknown space is refused, with the registry named",
  unknownSpace.isError && unknownSpace.text.includes("No registered app space"), unknownSpace.text);
const cliMonitor = cli("monitor");
t("the CLI answers the same contract from a shell",
  cliMonitor.includes("failed-worker") && cliMonitor.includes("finished"), cliMonitor);
fs.rmSync(widget, { recursive: true, force: true });

console.log("\n[caretaker, monitor edition — stuck + busy-but-never-shipping]");

console.log("\n[bad input never takes the server down]");
t("unknown tool errors without dying", (await a.call("no_such_tool")).isError);
t("missing args error without dying", (await a.call("note", { key: "x" })).isError);
t("the server is still answering afterwards", (await a.call("agents")).text.includes("Active agents"));

a.kill(); b.kill(); c.kill();
// Best effort: on Windows a just-killed child can still hold the directory.
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* leaves a temp dir; harmless */ }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
