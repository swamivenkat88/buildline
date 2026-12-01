#!/usr/bin/env node
// Agent hooks for the factory: Claude Code, Cursor, Codex and Antigravity. Managed by buildline.
//
//   node .buildline/bin/hook.mjs <mode> [--host claude|cursor|codex|antigravity]
//
// Each harness sends its own payload and reads a denial its own way; normalize() maps
// them onto one shape so every guard below works the same in all four.
//
//   session-start  prints a short factory briefing into the new session's context
//   pre            before each tool call: the guards below, plus a session heartbeat
//   guard          blocks edits to a spec's "## Acceptance" section while the
//                  feature is in build/verify/review, so agents can't move the goalposts,
//                  hand edits to feature.json (agents use .buildline/bin/feature.mjs), and
//                  changes to existing locked tests (review.lockedTests) while a
//                  feature is in build/verify/review: new test files are fine, and
//                  edits to files outside the plan while a feature is in build
//                  (each task lists its files; `feature.mjs scope <id> add` adds one)
//   prompt / post / notify / stop / session-end
//                  heartbeat: which session works on which feature and whether
//                  it is working, running something in the background, or
//                  waiting for a person, so `buildline watch` and the dashboard
//                  can show live work. Written to .buildline/sessions/ (git-ignored).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewConfig, globToRegex, planScope, inScope, budgetBlocker, spawnBlocker, recordSpawn, effectiveConfig, recordUsage } from './feature.mjs';

const root = process.env.CLAUDE_PROJECT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const featuresDir = path.join(root, '.buildline', 'features');
const mode = process.argv[2];
const hostAt = process.argv.indexOf('--host');
const host = hostAt > 0 ? process.argv[hostAt + 1] : 'claude';
const sessionsDir = path.join(root, '.buildline', 'sessions');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function features() {
  if (!fs.existsSync(featuresDir)) return [];
  return fs
    .readdirSync(featuresDir)
    .map((dir) => ({ dir, data: readJson(path.join(featuresDir, dir, 'feature.json')) }))
    .filter((f) => f.data);
}

function sessionStart() {
  const config = readJson(path.join(root, '.buildline', 'buildline.json')) || {};
  // Done and dropped features need nothing from a session.
  const active = features().filter((f) => !['done', 'dropped'].includes(f.data.status));
  const lines = [`[buildline] autonomy L${config.autonomy ?? 2}. Rules: AGENTS.md › Software factory. Type /buildline for status and next steps.`];
  for (const { dir, data } of active.slice(0, 8)) {
    const tasks = data.tasks || [];
    const done = tasks.filter((t) => t.passes).length;
    const progress = tasks.length ? ` · ${done}/${tasks.length} tasks` : '';
    const blocked = data.blocked ? ` · BLOCKED: ${data.blocked}` : '';
    lines.push(`  ${dir} · ${data.status}${progress}${blocked}`);
  }
  if (active.length > 8) lines.push(`  …and ${active.length - 8} more`);
  process.stdout.write(lines.join('\n') + '\n');
}

const acceptance = (text) => {
  const m = /^## Acceptance\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text || '');
  return m ? m[1].trim() : null;
};

// A denial each harness understands: Cursor and Antigravity read JSON on stdout, Claude Code and Codex exit 2 with the reason on stderr.
const deny = (msg) => {
  if (host === 'cursor') process.stdout.write(JSON.stringify({ permission: 'deny', user_message: msg, agent_message: msg }) + '\n');
  if (host === 'antigravity') process.stdout.write(JSON.stringify({ decision: 'deny', reason: msg }) + '\n');
  process.stderr.write(msg + '\n');
  process.exit(2);
};

const SHELL = /^(bash|shell|run_command|run_terminal_cmd|terminal|exec_command|local_shell)$/i;
const EDIT = /^(write|edit|multiedit|write_to_file|replace_file_content|multi_replace_file_content|search_replace|strreplace|edit_file|delete_file|apply_patch)$/i;

/** Paths an apply_patch (Codex) touches. */
const patchFiles = (v) => [...JSON.stringify(v ?? '').matchAll(/\*\*\* (?:Add|Update|Delete) File: ([^\\"]+)/g)].map((m) => m[1].trim());

/**
 * One payload shape for every harness: { session_id, prompt, tool_name, tool_input, files, transcript_path, model }.
 * Tool names become Claude Code's (Bash, Read, Write, Edit) so the guards need no host checks.
 */
function normalize(input, from = host) {
  if (from === 'claude') return input;
  const out = { ...input };
  let name = '';
  let ti = {};
  if (from === 'antigravity') {
    name = String(input.toolCall?.name || '');
    const a = input.toolCall?.args || {};
    ti = { command: a.CommandLine ?? a.command, file_path: a.TargetFile ?? a.AbsolutePath ?? a.file_path ?? a.path };
    Object.assign(out, { session_id: input.conversationId, transcript_path: input.transcriptPath, model: input.modelName });
  } else {
    name = String(input.tool_name || '');
    const raw = input.tool_input || {};
    ti = { ...raw, command: input.command ?? (Array.isArray(raw.command) ? raw.command.join(' ') : raw.command ?? raw.cmd), file_path: raw.file_path ?? raw.path ?? raw.target_file ?? raw.filePath };
    if (from === 'cursor') Object.assign(out, { session_id: input.conversation_id ?? input.session_id, model: input.model_id || input.model });
    if (from === 'cursor' && input.command != null && !name) name = 'Bash'; // beforeShellExecution
  }
  const files = /apply_patch/i.test(name) ? patchFiles(input.tool_input ?? input.toolCall) : [];
  if (SHELL.test(name) || (from === 'codex' && name === 'Bash')) out.tool_name = 'Bash';
  else if (/^(read|read_file|view_file)$/i.test(name)) out.tool_name = 'Read';
  else if (/^(write|write_to_file)$/i.test(name)) out.tool_name = 'Write';
  else if (EDIT.test(name)) out.tool_name = 'Edit';
  else out.tool_name = name;
  // Only Claude Code sends the edit itself; elsewhere an edit is known by its file alone.
  out.tool_input = out.tool_name === 'Bash' ? { command: ti.command } : { file_path: ti.file_path || files[0] };
  out.files = files.length > 1 ? files : [];
  return out;
}

function guard(input) {
  const tool = input.tool_name;
  const ti = input.tool_input || {};
  const file = ti.file_path ? path.resolve(root, ti.file_path) : null;
  const viaScript = 'Use node .buildline/bin/feature.mjs instead (move, task, log, block, approve); run it with no arguments for usage. It records real times and checks approvals.';
  if (file && file.startsWith(featuresDir + path.sep) && path.basename(file) === 'feature.json' && fs.existsSync(file)) {
    deny(`buildline guard: don't edit ${path.relative(root, file)} by hand. ${viaScript}`);
  }
  if (tool === 'Bash' && /feature\.json/.test(ti.command || '') && !/feature\.mjs/.test(ti.command || '') && /(>|sed\s+-i|writeFile|json\.dump|\btee\b|perl\s+-[a-z]*i)/.test(ti.command || '')) {
    deny(`buildline guard: don't write feature.json from the shell. ${viaScript}`);
  }
  lockedTests(tool, ti, file);
  overBudget(tool, ti, input.session_id);
  outsidePlan(tool, file, input.session_id);
  if (!file || !file.startsWith(featuresDir + path.sep) || path.basename(file) !== 'spec.md') return;

  const feature = readJson(path.join(path.dirname(file), 'feature.json'));
  if (!feature || !['build', 'verify', 'review'].includes(feature.status)) return;

  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  let after = before;
  if (tool === 'Write') after = ti.content ?? '';
  else if (tool === 'Edit') after = before.replace(ti.old_string ?? '', ti.new_string ?? '');
  else if (Array.isArray(ti.edits)) for (const e of ti.edits) after = after.replace(e.old_string ?? '', e.new_string ?? '');

  // An acceptance section still holding the template's TODO may be filled in (fixes start at build).
  const unfilled = /\bTODO\b/.test(acceptance(before) ?? 'TODO');
  if (!unfilled && acceptance(before) !== acceptance(after)) {
    deny(
      `buildline guard: "## Acceptance" in ${path.relative(root, file)} is locked while the feature is in "${feature.status}". ` +
        'If a scenario is wrong, stop and ask the spec owner; they can change it at the spec station.',
    );
  }
}

/**
 * Tests a person owns (review.lockedTests globs, e.g. tests/acceptance/**) can't be
 * changed or deleted by an agent while any feature is being built, verified or
 * reviewed, so a failing test gets fixed in the code, not in the test. Adding new
 * files there is fine. The shell check is best effort: it looks for a locked path
 * next to a command that writes or deletes.
 */
function lockedTests(tool, ti, file) {
  const globs = reviewConfig(readJson(path.join(root, '.buildline', 'buildline.json'))).lockedTests;
  if (!globs.length) return;
  const busy = features().find((f) => ['build', 'verify', 'review'].includes(f.data.status));
  if (!busy) return;
  const res = globs.map(globToRegex);
  const locked = (p) => {
    const abs = path.resolve(root, p);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    return !rel.startsWith('..') && fs.existsSync(abs) && res.some((re) => re.test(rel)) ? rel : null;
  };
  const why = (rel) =>
    `buildline guard: ${rel} is a locked test (review.lockedTests in .buildline/buildline.json) and ${busy.data.id} is in "${busy.data.status}". ` +
    'Make the code pass it rather than changing the test. If the test itself is wrong, stop and ask the person who owns it. New test files are fine.';
  if (file && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const rel = locked(file);
    if (rel) deny(why(rel));
  }
  if (tool !== 'Bash') return;
  // Per command segment: a redirect's target, or every path in a segment that writes or deletes.
  const writes = /(^|\s)(rm|mv|cp|truncate|tee|unlink)\s|sed\s+(-[a-zA-Z]*\s+)*-i|perl\s+-[a-z]*i|git\s+(rm|checkout|restore)\b|writeFile|unlinkSync|rmSync/;
  for (const seg of String(ti.command || '').split(/;|&&|\|\||\||\n/)) {
    const targets = [...seg.matchAll(/(?:^|[^0-9&>])>>?\s*([^\s;|&<>]+)/g)].map((m) => m[1]);
    if (writes.test(seg)) targets.push(...seg.split(/[\s'"`()<>,]+/));
    for (const word of targets) {
      const rel = word && /\.\w+$|\//.test(word) ? locked(word) : null;
      if (rel) deny(why(rel));
    }
  }
}

/**
 * A feature over a budget or limit is blocked until a person approves more. Until then the
 * session working on it can't edit files or start subagents; it can still read, run
 * commands and use feature.mjs to block and ask. A subagent that may start is counted
 * against limits.subagents (total, per station, per agent name).
 */
function overBudget(tool, ti, sessionId) {
  if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task'].includes(tool)) return;
  const file = ti.file_path ? path.relative(root, path.resolve(root, ti.file_path)).split(path.sep).join('/') : '';
  if (file.startsWith('.buildline/')) return;
  const mine = readJson(path.join(sessionsDir, `${String(sessionId || '').replace(/[^\w-]/g, '')}.json`))?.feature;
  const feature = mine && features().find((f) => f.data.id === mine);
  if (!feature || ['done', 'dropped'].includes(feature.data.status)) return;
  const config = effectiveConfig(readJson(path.join(root, '.buildline', 'buildline.json')) || {});
  const subagent = ['Agent', 'Task'].includes(tool);
  const agent = ti.subagent_type || 'general-purpose';
  const why = subagent ? spawnBlocker(feature.data, config, agent) : budgetBlocker(feature.data, config);
  if (why) deny(`buildline guard: ${why}`);
  if (subagent) recordSpawn(root, feature.data.id, agent);
}

/**
 * While a feature is in build, an agent may only edit the files its plan names: each
 * task's `files`, plus anything added with `feature.mjs scope <id> add <path> --why`.
 * The feature is the one this session works on, or the only one in build. A plan that
 * lists no files isn't enforced. Factory files under .buildline/ are always fine.
 * Editor tools only: shell commands also write logs, caches and lockfiles.
 */
function outsidePlan(tool, file, sessionId) {
  if (!file || !['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) return;
  const rel = path.relative(root, file).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.startsWith('.buildline/') || rel.startsWith('.git/')) return;
  if (!reviewConfig(readJson(path.join(root, '.buildline', 'buildline.json'))).planScope) return;
  const building = features().filter((f) => f.data.status === 'build');
  if (!building.length) return;
  const mine = readJson(path.join(sessionsDir, `${String(sessionId || '').replace(/[^\w-]/g, '')}.json`))?.feature;
  const feature = mine ? building.find((f) => f.data.id === mine || f.dir.startsWith(`${mine}-`)) : building.length === 1 ? building[0] : null;
  if (!feature) return;
  const scope = planScope(feature.data);
  if (!scope.length || inScope(scope, rel)) return;
  const id = feature.data.id;
  deny(
    `buildline guard: ${rel} isn't in ${id}'s plan. While ${id} is in build, edit only the files its tasks list ` +
      `(node .buildline/bin/feature.mjs scope ${id} prints them). If this file really needs to change for this feature, add it with a reason: ` +
      `node .buildline/bin/feature.mjs scope ${id} add ${rel} --why "<why the plan missed it>". The reviewer reads every addition. ` +
      'If it is unrelated, note it in progress.md under "Noticed" instead.',
  );
}

// ---- heartbeat -------------------------------------------------------------------

/** The feature a prompt or tool call is about, e.g. "/buildline-build 3" or a path under features/003-…. */
function featureRef(text) {
  const s = String(text || '');
  const m =
    /\.buildline\/features\/(\d{3,})-/.exec(s) ||
    /feature\.mjs\s+(?:move|task|log|block|unblock|approve|show)\s+(\d{1,4})\b/.exec(s) ||
    /[/$]buildline(?:-[a-z]+)?\s+(\d{1,4})\b/.exec(s) ||
    /buildline\s+(?:step\s+[a-z]+|run|approve|move)\s+(\d{1,4})\b/.exec(s);
  return m ? m[1].padStart(3, '0') : null;
}

/** A prompt in a line. Background tasks finishing arrive as <task-notification> prompts: show their summary. */
function promptDetail(prompt) {
  const done = /^\s*<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/.exec(prompt);
  return done ? oneLine(done[1], 90) : oneLine(prompt, 60);
}

/** A feature.mjs command that changes a feature's state, e.g. "feature.mjs task 3 T1 pass". */
function actedOn(command) {
  const m = /feature\.mjs\s+(?:move|task|log|block|unblock|approve|drop|reopen)\s+(\d{1,4})\b/.exec(String(command || ''));
  return m ? m[1].padStart(3, '0') : null;
}

function isDone(id) {
  const dir = fs.existsSync(featuresDir) ? fs.readdirSync(featuresDir).find((d) => d.startsWith(`${id}-`)) : null;
  return dir ? ['done', 'dropped'].includes(readJson(path.join(featuresDir, dir, 'feature.json'))?.status) : false;
}

function detail(input) {
  const ti = input.tool_input || {};
  if (ti.file_path) return path.basename(ti.file_path);
  if (ti.command) {
    // Short and readable: drop heredoc bodies and the long feature folder paths.
    const cmd = String(ti.command).split(/<<|\n/)[0].replace(/\.buildline\/features\/[^/\s]+\//g, '').replace(/\s+/g, ' ').trim();
    return cmd.length > 48 ? cmd.slice(0, 47) + '…' : cmd;
  }
  if (ti.pattern) return String(ti.pattern).slice(0, 40);
  if (ti.description) return String(ti.description).slice(0, 60);
  return '';
}

// Tools that stop the turn to ask the person something.
const ASKS = ['AskUserQuestion', 'ExitPlanMode'];

const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** What a session left running when its turn ended: background shells, subagents, scheduled checks. */
function stillRunning(input) {
  const tasks = (Array.isArray(input.background_tasks) ? input.background_tasks : [])
    .filter((t) => !t.status || t.status === 'running')
    .map((t) => (t.type === 'shell' ? detail({ tool_input: { command: t.command || t.description } }) : `agent: ${oneLine(t.description, 40)}`));
  const crons = (Array.isArray(input.session_crons) ? input.session_crons : []).map((c) => `scheduled: ${oneLine(c.prompt || c.cron || c.schedule || 'check', 36)}`);
  return [...tasks, ...crons];
}

/** The end of the agent's last message (its last paragraph, or last sentence when that's long): what it's waiting for. */
function lastWords(message) {
  const para = oneLine(String(message || '').trim().split(/\n\s*\n/).pop(), 1000);
  if (para.length <= 90) return para || null;
  return oneLine(/[^.!?]+[.!?]*\s*$/.exec(para)?.[0] || para, 140);
}

/** The last thing the agent said ends with a question: it wants an answer even if work runs on. */
const asks = (message) => /\?\s*$/.test(String(message || '').replace(/[`*_)\]\s]+$/, ''));

const quietParent = (prev) => prev.state === 'background' || prev.state === 'waiting';

/** What a session is doing after this event: working, background (turn over, tasks still running) or waiting on a person. */
function nextState(prev, input, event) {
  const tool = input.tool_name;
  const fromSubagent = Boolean(input.agent_id);
  if (event === 'stop') {
    const running = stillRunning(input);
    const said = lastWords(input.last_assistant_message);
    if (running.length && !asks(input.last_assistant_message)) return { state: 'background', waitingFor: null, background: running, said };
    return { state: 'waiting', waitingFor: 'reply', background: running, said };
  }
  // A background subagent working on its own doesn't make the session busy again,
  // nor does it answer a question the session is waiting on.
  if (fromSubagent && quietParent(prev)) return {};
  if (event === 'notify') return { state: 'waiting', waitingFor: prev.waitingFor === 'question' ? 'question' : 'permission', said: prev.waitingFor === 'question' ? prev.said : oneLine(input.message, 140) };
  if (event === 'tool' && ASKS.includes(tool)) {
    const q = input.tool_input?.questions?.[0]?.question || (tool === 'ExitPlanMode' ? 'Approve the plan?' : 'A question');
    return { state: 'waiting', waitingFor: 'question', said: oneLine(q, 140), inTool: true };
  }
  return { state: 'working', waitingFor: null, background: [], said: null, inTool: event === 'tool' };
}

function heartbeat(input, event) {
  const id = String(input.session_id || '').replace(/[^\w-]/g, '');
  if (!id) return;
  fs.mkdirSync(sessionsDir, { recursive: true });
  const ignore = path.join(sessionsDir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
  const file = path.join(sessionsDir, `${id}.json`);
  if (event === 'end') return fs.rmSync(file, { force: true });
  const at = new Date().toISOString();
  const prev = readJson(file) || { id, startedAt: at };
  const prompt = input.prompt || '';
  const station = /[/$]buildline-([a-z]+)/.exec(prompt)?.[1];
  const ti = input.tool_input || {};
  // A session stays on the feature it was started for; reading another feature's files doesn't move it,
  // recording progress on one does. It lets go once its feature is done or the conversation is cleared,
  // so a reopened session doesn't keep flagging a finished feature.
  const bound = prev.feature && !isDone(prev.feature) && !(event === 'start' && input.source === 'clear') ? prev.feature : null;
  const feature = featureRef(prompt) || actedOn(ti.command) || bound || featureRef(ti.file_path) || featureRef(ti.command) || featureRef(ti.prompt) || null;
  const next = {
    ...prev,
    feature,
    station: station || (feature === prev.feature ? prev.station : null) || null,
    model: input.model?.id || input.model || prev.model || null,
    ...nextState(prev, input, event),
    lastAt: at,
    ...(event === 'tool' && !(input.agent_id && quietParent(prev)) ? { tool: input.tool_name, detail: detail(input) } : {}),
    ...(event === 'prompt' ? { tool: null, detail: promptDetail(prompt) } : {}),
  };
  // When the session entered its current state, so the views can say "working 4m", "waiting 12m".
  next.since = next.state === prev.state && prev.since ? prev.since : at;
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
  if (event === 'tool' && feature) {
    // A short live activity feed for the views; trimmed so it never grows large.
    const feed = path.join(sessionsDir, 'activity.jsonl');
    fs.appendFileSync(feed, JSON.stringify({ at, session: id.slice(0, 8), feature, tool: input.tool_name, detail: next.detail }) + '\n');
    if (fs.statSync(feed).size > 200_000) fs.writeFileSync(feed, fs.readFileSync(feed, 'utf8').split('\n').slice(-500).join('\n'));
  }
}

// ---- spend -----------------------------------------------------------------------
// Claude Code keeps a running cost for the session in its transcript (a "cost-state"
// line: totalCostUSD and per-model tokens, subagents included). At the end of each turn
// the new spend since the last look is booked to the session's feature, at its station.
// The last look is kept in the session file, so nothing new is written to the repo.

/** The newest cost-state in a transcript, reading only its tail when that's enough. */
function lastCostState(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    for (const span of [256 * 1024, size]) {
      const len = Math.min(span, size);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"cost-state"')) continue;
        try {
          const o = JSON.parse(lines[i]);
          if (o.type === 'cost-state' && o.modelUsage) return o;
        } catch {}
      }
      if (len === size) break;
    }
  } catch {
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
  return null;
}

/** Per-model spend between two cost-states: [{ model, usd, input, output, cacheRead, cacheWrite }]. */
function costDelta(prev, cur) {
  // A new process (startTime changed) or a total that went down starts counting from zero.
  const fresh = !prev || (prev.startTime && cur.startTime && prev.startTime !== cur.startTime);
  const rows = [];
  for (const [model, u] of Object.entries(cur.modelUsage || {})) {
    const p = (!fresh && prev.modelUsage?.[model]) || {};
    const d = (k) => Math.max(0, (Number(u[k]) || 0) - (Number(p[k]) || 0));
    const reset = (Number(u.costUSD) || 0) < (Number(p.costUSD) || 0);
    const pick = (k) => (reset ? Number(u[k]) || 0 : d(k));
    const row = { model, usd: pick('costUSD'), input: pick('inputTokens'), output: pick('outputTokens'), cacheRead: pick('cacheReadInputTokens'), cacheWrite: pick('cacheCreationInputTokens') };
    if (row.usd > 0 || row.input || row.output) rows.push(row);
  }
  return rows;
}

/** Book usage rows to the feature the session works on. Spend from a session with no feature isn't booked. */
function bookRows(session, rows) {
  if (!rows.length || !session?.feature || isDone(session.feature)) return;
  for (const row of rows) {
    const { crossed, data } = recordUsage(root, session.feature, row);
    // Say it in the session, so the agent stops and asks.
    if (crossed === 'over') process.stderr.write(`buildline: ${data.id} is over budget (${data.blocked}). Stop work on it and ask the person to approve more.\n`);
  }
}

const sessionFile = (input) => {
  const id = String(input.session_id || '').replace(/[^\w-]/g, '');
  return id ? path.join(sessionsDir, `${id}.json`) : null;
};
const n = (v) => Math.max(0, Number(v) || 0);

/**
 * Spend since the last look, by harness:
 *   claude       the transcript's running cost-state (USD from Claude Code, subagents included)
 *   cursor       tokens on the stop payload (one user turn; Cursor reports no USD and no subagents)
 *   codex        token_usage on each PostModelRequest (no USD: priced from buildline.json)
 *   antigravity  hooks carry no usage; `buildline step --headless` records it from the CLI's output
 */
function bookSpend(input) {
  const file = sessionFile(input);
  const session = file && readJson(file);
  if (!session) return;
  if (host === 'cursor') {
    if (input.input_tokens == null && input.output_tokens == null) return;
    const cacheRead = n(input.cache_read_tokens);
    const cacheWrite = n(input.cache_write_tokens);
    return bookRows(session, [{ model: input.model_id || input.model || 'cursor', input: Math.max(0, n(input.input_tokens) - cacheRead - cacheWrite), output: n(input.output_tokens), cacheRead, cacheWrite }]);
  }
  if (host === 'codex') {
    const u = input.token_usage;
    if (!u) return;
    const cacheRead = n(u.cached_input_tokens);
    return bookRows(session, [{ model: input.model || 'codex', input: Math.max(0, n(u.input_tokens) - cacheRead), output: n(u.output_tokens), cacheRead, cacheWrite: n(u.cache_write_input_tokens) }]);
  }
  if (host !== 'claude' || !input.transcript_path) return;
  const cur = lastCostState(input.transcript_path);
  if (!cur) return;
  const rows = costDelta(session.cost || null, cur);
  // Always move the baseline on, so spend from before the session picked a feature isn't booked to it later.
  session.cost = { startTime: cur.startTime || null, modelUsage: cur.modelUsage };
  fs.writeFileSync(file, JSON.stringify(session, null, 2) + '\n');
  bookRows(session, rows);
}

let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  let input = {};
  try {
    input = normalize(raw ? JSON.parse(raw) : {});
  } catch {}
  // An apply_patch that touches several files is checked file by file.
  const each = (fn) => (input.files?.length ? input.files.forEach((f) => fn({ ...input, tool_input: { file_path: f } })) : fn(input));
  try {
    // Spend is booked before the heartbeat ends a session (it removes the session file) and after a stop.
    if (mode === 'session-end') bookSpend(input);
    if (mode === 'session-start') sessionStart(), heartbeat(input, 'start');
    else if (mode === 'guard') each(guard);
    else if (mode === 'pre') heartbeat(input, 'tool'), each(guard);
    else if (mode === 'prompt') heartbeat(input, 'prompt');
    else if (mode === 'post') heartbeat(input, 'post');
    else if (mode === 'notify') heartbeat(input, 'notify');
    else if (mode === 'stop') heartbeat(input, 'stop'), bookSpend(input);
    else if (mode === 'model') bookSpend(input);
    else if (mode === 'session-end') heartbeat(input, 'end');
    // Cursor treats a pre-tool hook with no answer as a failure; Antigravity reads silence as "ask as usual".
    if (host === 'cursor' && mode === 'pre') process.stdout.write('{"permission":"allow"}\n');
    if (host === 'cursor' && mode === 'prompt') process.stdout.write('{"continue":true}\n');
  } catch (err) {
    // A broken hook must never break the session.
    process.stderr.write(`buildline hook error: ${err.message}\n`);
  }
});
if (process.stdin.isTTY) process.stdin.emit('end');
