#!/usr/bin/env node
// Feature state for the factory. Managed by buildline. Zero dependencies.
//
// Agents record progress through this script instead of editing feature.json by
// hand: it stamps real times, keeps history, and refuses moves that skip a human
// approval the autonomy level requires.
//
//   node .buildline/bin/feature.mjs new "<title>" [--type fix|change|feature|epic] [--parent <id>]
//   node .buildline/bin/feature.mjs spawn <id> <agent-name>   (before starting a subagent in a harness without hooks:
//                                   refuses when limits.subagents says no, else counts it)
//   node .buildline/bin/feature.mjs type <id> <fix|change|feature|epic> [--note "why"]
//                                   (re-size it; going up sends it back to the first station it skipped)
//   node .buildline/bin/feature.mjs show <id>
//   node .buildline/bin/feature.mjs move <id> <station> [--note "…"] [--cause spec|design|plan|process|code]
//                                   (--cause is required when verify or review sends work back)
//   node .buildline/bin/feature.mjs task <id> add "<title>" [--verify "…"] [--covers R1,A2] [--files "src/a.ts,src/a.test.ts"] [--parallel]
//   node .buildline/bin/feature.mjs task <id> <T1> files "src/a.ts,src/a.test.ts"   (before build; then use scope add)
//   node .buildline/bin/feature.mjs task <id> <T1> pass|fail [--note "what you ran and saw"]
//   node .buildline/bin/feature.mjs scope <id> [add <path>... --why "<reason>"]
//                                   (the files the plan lets build change; add one during build with a reason)
//   node .buildline/bin/feature.mjs log <id> "<note>"
//   node .buildline/bin/feature.mjs block <id> "<question or reason>"
//   node .buildline/bin/feature.mjs unblock <id> [--note "…"]
//   node .buildline/bin/feature.mjs approve <id> <spec|design|plan|sensitive|budget> --by "<name>" [--usd <new cap>]
//                                   (only when that person said yes)
//   node .buildline/bin/feature.mjs usage <id> [--model <m> --input N --output N --cache-read N --cache-write N --usd X]
//                                   (report what a session spent; with no numbers, print the feature's spend, budget,
//                                   station caps and returns against limits.returns)
//   node .buildline/bin/feature.mjs drop <id> "<why>" [--by "<name>"] [--branch <name>]         (only when a person said so)
//   node .buildline/bin/feature.mjs reopen <id> <station> [--note "…"]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STATIONS = ['new', 'spec', 'design', 'plan', 'build', 'verify', 'review', 'ship', 'done'];
export const TYPES = ['fix', 'change', 'feature', 'epic'];
// Stations a type doesn't go through. A fix starts at build; a change is a feature with no
// UX or architecture decisions, so it goes spec → plan. Moving into a skipped station is refused:
// re-size the feature instead (`type <id> feature`), so the route it took stays honest.
export const SKIPS = { fix: ['spec', 'design', 'plan'], change: ['design'], feature: [], epic: [] };
export const firstStation = (type) => STATIONS.find((s) => s !== 'new' && !(SKIPS[type] || []).includes(s));
const STAGES = ['spec', 'design', 'plan', 'sensitive', 'budget'];
const now = () => new Date().toISOString();

// ---- root cause of a return ---------------------------------------------------------
// When verify or review sends work back, say where the problem started. Over time this
// shows where the line leaks (`buildline insights`), so the fix goes where it belongs.
export const CAUSES = {
  spec: 'the spec was wrong, vague or missing a case',
  design: 'the design missed a state, an edge or a contract',
  plan: 'the plan left something out or ordered it badly',
  process: 'a gate, tool or check should have caught it earlier',
  code: 'the spec and design were right; the code was wrong',
};
/** A move backwards out of verify or review: work sent back, which needs a cause. */
export const isReturn = (from, to) => ['verify', 'review'].includes(from) && STATIONS.indexOf(to) >= 0 && STATIONS.indexOf(to) < STATIONS.indexOf(from);
/** Why `cause` isn't acceptable for a move from → to, or null. */
export function causeProblem(from, to, cause) {
  if (cause != null && cause !== true && !CAUSES[cause]) return `Unknown cause "${cause}". Use one of: ${Object.keys(CAUSES).join(', ')}.`;
  if (isReturn(from, to) && (cause == null || cause === true)) {
    return `Say where the problem started when ${from} sends work back: --cause ${Object.keys(CAUSES).join('|')}. ` + Object.entries(CAUSES).map(([k, v]) => `${k}: ${v}`).join('; ') + '.';
  }
  return null;
}

/** Approvals a feature needs before it may leave a station, by autonomy level. Skipped stations need none, so fixes need none. */
export function requiredApproval(station, autonomy, type) {
  if ((SKIPS[type] || []).includes(station)) return null;
  if (station === 'spec' && autonomy <= 3) return 'spec';
  if (station === 'design' && autonomy <= 1) return 'design';
  if (station === 'plan' && autonomy <= 2) return 'plan';
  return null;
}

// ---- dropped: decided not to do it ------------------------------------------------
// A terminal status beside done. It isn't a station: nothing moves into or out of it
// except through drop and reopen, so it is always a deliberate decision by a person.

export const DROPPED = 'dropped';
/** Done or dropped: nothing left in flight. */
export const isResolved = (f) => f?.status === 'done' || f?.status === DROPPED;
const pad = (id) => String(id ?? '').padStart(3, '0');
/** The features whose parent is `epic`, from a list of feature data. */
export const childrenOf = (epic, all) => all.filter((f) => f.parent != null && f.id !== epic.id && pad(f.parent) === pad(epic.id));

/** What an epic's children came to: { shipped, dropped, open } lists of features. */
export function epicSummary(epic, all) {
  const kids = childrenOf(epic, all);
  return { shipped: kids.filter((f) => f.status === 'done'), dropped: kids.filter((f) => f.status === DROPPED), open: kids.filter((f) => !isResolved(f)) };
}
const ids = (list) => list.map((f) => f.id).join(', ');
export const epicNote = ({ shipped, dropped }) => [shipped.length && `shipped ${ids(shipped)}`, dropped.length && `dropped ${ids(dropped)}`].filter(Boolean).join('; ') || 'no child features';

/** Mark feature data dropped. Shared by the script, the CLI and the dashboard. */
export function dropData(data, { reason, by = null, branch = null } = {}) {
  if (!String(reason ?? '').trim()) throw new Error('Say why it is dropped: drop <id> "<why>". Only drop a feature when a person decided so.');
  if (data.status === DROPPED) throw new Error(`${data.id} is already dropped (${data.dropped?.reason || 'no reason recorded'}).`);
  if (data.status === 'done') throw new Error(`${data.id} has shipped. It can't be dropped.`);
  const from = data.status;
  data.status = DROPPED;
  data.dropped = { reason: String(reason).trim(), by: by || null, at: now(), branch: branch || null };
  data.blocked = null;
  data.awaiting = null;
  record(data, DROPPED, `Dropped at ${from}${by ? ` by ${by}` : ''}: ${data.dropped.reason}${branch ? ` (work on ${branch})` : ''}`);
  return data;
}

/** Put dropped feature data back on the line at `station`. Approvals and tasks stay as they were. */
export function reopenData(data, station, note) {
  if (data.status !== DROPPED) throw new Error(`${data.id} isn't dropped (it's at ${data.status}). Use move to change station.`);
  const usable = STATIONS.filter((s) => !['new', 'done'].includes(s));
  if (!usable.includes(station)) throw new Error(`Reopen at one of: ${usable.join(', ')}.`);
  const was = data.dropped?.reason;
  data.status = station;
  data.dropped = null;
  record(data, station, note ? `Reopened at ${station}: ${note}` : `Reopened at ${station}${was ? ` (was dropped: ${was})` : ''}`);
  return data;
}

/**
 * Why moving `feature` to `to` isn't allowed yet, or null. Moving back is always allowed.
 * `all` (every feature's data) lets an epic close once its children are done or dropped.
 */
export function moveBlocker(feature, to, autonomy, all = null) {
  if (feature.status === DROPPED) return `${feature.id} is dropped (${feature.dropped?.reason || 'no reason recorded'}). To work on it again, run node .buildline/bin/feature.mjs reopen ${feature.id} <station>.`;
  if (to === DROPPED) return `To drop ${feature.id}, run node .buildline/bin/feature.mjs drop ${feature.id} "<why>", and only when a person decided so.`;
  const from = STATIONS.indexOf(feature.status);
  const target = STATIONS.indexOf(to);
  if (target < 0) return `Unknown station "${to}". Use one of: ${STATIONS.join(', ')}.`;
  if ((SKIPS[feature.type] || []).includes(to)) {
    const up = to === 'design' ? 'feature' : 'change';
    return `A ${feature.type} doesn't go through ${to}. If it needs one, it is bigger than a ${feature.type}: re-size it with node .buildline/bin/feature.mjs type ${feature.id} ${up} --note "<why>".`;
  }
  // An epic is an index: it closes when nothing under it is left in flight. Its children carry the approvals.
  if (feature.type === 'epic' && to === 'done' && all) {
    const { open } = epicSummary(feature, all);
    return open.length ? `${feature.id} still has child features in flight: ${open.map((f) => `${f.id} (${f.status})`).join(', ')}. An epic closes once each child is done or dropped.` : null;
  }
  for (let i = Math.max(from, 0); i < target; i++) {
    const stage = requiredApproval(STATIONS[i], autonomy, feature.type);
    if (stage && !feature.approvals?.[stage]) {
      return (
        `${feature.id} needs ${stage} approval before it can leave "${STATIONS[i]}" (autonomy L${autonomy}). ` +
        `Ask the person: "Approve the ${stage}?". If they say yes in this conversation, record it with ` +
        `node .buildline/bin/feature.mjs approve ${feature.id} ${stage} --by "<their name>". ` +
        `They can also approve in npx buildline ui or npx buildline watch. Leave the status where it is until then.`
      );
    }
  }
  return null;
}

// ---- review guardrails ------------------------------------------------------------
// Paths that always need a person, whatever the autonomy level, and how many times
// review may send a feature back to build before a person decides how to go on.

export const DEFAULT_SENSITIVE = ['.github/workflows/**', '.gitlab-ci.yml'];
export const DEFAULT_MAX_ROUNDS = 3;

export function reviewConfig(config) {
  const r = config?.review || {};
  return {
    sensitive: Array.isArray(r.sensitive) ? r.sensitive : DEFAULT_SENSITIVE,
    maxRounds: r.maxRounds ?? DEFAULT_MAX_ROUNDS,
    // Tests a person owns (acceptance tests, contract tests): agents can add files here but not change existing ones mid-build.
    lockedTests: Array.isArray(r.lockedTests) ? r.lockedTests : [],
    // While a feature is in build, agents may only edit the files its tasks list (plus scope additions).
    planScope: r.planScope !== false,
  };
}

// ---- plan scope -------------------------------------------------------------------
// The plan names every file each task creates, changes or deletes. During build those
// files, plus any added with a reason (`scope add`), are the only ones an agent may edit.

const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim().replace(/^\.\//, '')).filter(Boolean);

/** Every path or glob the feature's plan lets build touch. Empty when the plan lists no files. */
export function planScope(data) {
  const fromTasks = (data?.tasks || []).flatMap((t) => list(t.files));
  const added = (data?.scope || []).map((s) => s.path);
  return [...new Set([...fromTasks, ...added])];
}

/** Is repo-relative `rel` inside `scope`? Plain entries match exactly (or a folder ending in /); globs match as globs. */
export function inScope(scope, rel) {
  return scope.some((p) => p === rel || (/[*?]/.test(p) || p.endsWith('/') ? scopeRegex(p).test(rel) : false));
}

// Unlike globToRegex, a bare pattern ("*.md", "docs/") matches at the repo root only: plans name exact places.
// Write "**/*.md" to match at any depth.
const scopeRegex = (p) => (p.startsWith('**') ? globToRegex(p) : new RegExp(globToRegex(p).source.replace(/^\^\(\?:\.\*\\?\/\)\?/, '^')));

export function addScope(root, ref, paths, why) {
  const add = list(paths);
  if (!add.length) throw new Error('Name the file(s) to add, e.g. scope 004 add src/lib/money.ts --why "rounding lives here"');
  if (!why || why === true) throw new Error('Say why the plan missed it: --why "<reason>". The reviewer reads every addition.');
  const f = load(root, ref);
  const have = planScope(f.data);
  const fresh = add.filter((p) => !have.includes(p));
  const at = now();
  f.data.scope = [...(f.data.scope || []), ...fresh.map((p) => ({ path: p, why, at, station: f.data.status }))];
  if (fresh.length) record(f.data, f.data.status, `Scope: added ${fresh.join(', ')}: ${why}`);
  save(f);
  return fresh;
}

/** `src/**`, `*.yml`, `billing/` style globs to a RegExp over repo-relative paths. */
export function globToRegex(glob) {
  let g = String(glob).trim().replace(/^\.\//, '');
  if (!g.replace(/\/$/, '').includes('/')) g = '**/' + g; // like .gitignore: a bare name matches at any depth
  if (g.endsWith('/')) g += '**';
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export const matchSensitive = (files, globs) => {
  const res = globs.map(globToRegex);
  return files.filter((f) => res.some((re) => re.test(f)));
};

const git = (root, args) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};
export const headCommit = (root) => git(root, ['rev-parse', 'HEAD']);

/** Files a feature changed: its tagged commits (`[004/T1]`), or else its branch against the default branch. */
export function changedFiles(root, id) {
  if (!headCommit(root)) return [];
  let out = git(root, ['log', '--name-only', '--format=', '-E', `--grep=\\[${id}[]/]`]);
  if (!out) {
    const base = ['origin/HEAD', 'main', 'master'].map((b) => git(root, ['merge-base', 'HEAD', b])).find(Boolean);
    out = (base && base !== headCommit(root) && git(root, ['diff', '--name-only', `${base}...HEAD`])) || '';
  }
  return [...new Set(out.split('\n').map((l) => l.trim()).filter(Boolean))];
}

/**
 * Why `feature` can't move on to ship yet because it touches sensitive paths, or null.
 * The approval covers one commit: new commits after it need a fresh one.
 */
export function sensitiveBlocker(root, feature, to, config) {
  const from = STATIONS.indexOf(feature.status);
  if (STATIONS.indexOf(to) < STATIONS.indexOf('ship') || from >= STATIONS.indexOf('ship')) return null;
  const hits = matchSensitive(changedFiles(root, feature.id), reviewConfig(config).sensitive);
  if (!hits.length) return null;
  const head = headCommit(root);
  if (feature.approvals?.sensitive?.commit === head) return null;
  const files = hits.slice(0, 5).join(', ') + (hits.length > 5 ? ` and ${hits.length - 5} more` : '');
  const again = feature.approvals?.sensitive ? ' There are new commits since the last approval.' : '';
  return `Touches sensitive paths (${files}), so a person approves it before ship.${again}`;
}

// ---- route by size -----------------------------------------------------------------
// Work that touches paths needing the full route (`routing.feature`, by default the
// sensitive paths) can't go the short way as a fix or a change.

const LIGHT = ['fix', 'change'];
export const fullRouteGlobs = (config) => (Array.isArray(config?.routing?.feature) ? config.routing.feature : reviewConfig(config).sensitive);

/** The files that make a fix or change too small for its work, or [] when it fits. */
export function routeHits(root, data, config, type = data.type) {
  if (!LIGHT.includes(type)) return [];
  const files = [...new Set([...planScope(data).filter((p) => !/[*?]/.test(p)), ...changedFiles(root, data.id)])];
  return matchSensitive(files, fullRouteGlobs(config));
}

/** Why `data` can't move forward to `to` as a fix or change, or null. */
export function routeBlocker(root, data, to, config) {
  if (STATIONS.indexOf(to) <= STATIONS.indexOf(data.status) || to === 'done') return null;
  const hits = routeHits(root, data, config);
  if (!hits.length) return null;
  const files = hits.slice(0, 5).join(', ') + (hits.length > 5 ? ` and ${hits.length - 5} more` : '');
  return `${data.id} is a ${data.type} but touches ${files}, which needs the full feature route (routing.feature in buildline.json). ` +
    `Re-size it: node .buildline/bin/feature.mjs type ${data.id} feature --note "<why>". It goes back to the first station it skipped.`;
}

// ---- budgets and limits ------------------------------------------------------------
// Every cap a feature runs under, in buildline.json:
//   budgets.<type>             USD a feature may spend           { "fix": 5, "change": 15, "feature": 40 }
//   limits.budgets.<station>   USD a feature may spend at a station                 { "build": 20 }
//   limits.moves.<type>        station moves a feature may make   { "fix": 12, "feature": 20 }
//   limits.returns.<station>   times a station may send work back { "verify": 3, "review": 3, "ship": 3 }
//   limits.backTo.<station>    times work may be sent back to it  { "design": 3, "build": 5 }
//   limits.subagents           subagents per feature: total, perStation, agents.<name>, and
//                              reserve (with that few moves left, only required checks may run)
//   limits.types.<type>        any of the above for one type      { "fix": { "backTo": { "build": 2 } } }
//   limits.risky               any of the above when the plan touches sensitive paths
// BUILDLINE_LIMITS=/path/to.json merges a shared file (an org's ceilings) over budgets and limits.
// At 80% of a USD cap the views warn. At any cap the feature is blocked until a person approves
// more (`approve <id> budget`), which raises each cap that was hit. A subagent cap denies the next
// subagent instead. Without a `limits` block only `review.maxRounds` (review returns, default 3) applies.

export const BUDGET_WARN = 0.8;
export const DEFAULT_LIMITS = {
  moves: { fix: 12, change: 16, feature: 20 },
  returns: { verify: 3, review: 3, ship: 3 },
  backTo: { design: 3, build: 5 },
  budgets: {},
  subagents: {
    total: 40,
    perStation: 6,
    reserve: 3,
    agents: { 'buildline-spec-critic': 2, 'buildline-zoom-out': 2, 'buildline-try-run': 2, 'buildline-verifier': 2, 'buildline-reviewer': 2 },
  },
  types: { fix: { backTo: { build: 2 } } },
  risky: { backTo: { design: 4 } },
};
// The checks a station can't do without, so `reserve` never stops them.
const REQUIRED_AGENTS = ['buildline-verifier', 'buildline-reviewer', 'buildline-finding-checker'];

const positive = (v) => (v != null && v !== '' && v !== true && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const merge = (a, b) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v;
  return out;
};
const at = (obj, keys) => keys.reduce((o, k) => (o == null ? o : o[k]), obj);

let sharedCache = null;
/** buildline.json with BUILDLINE_LIMITS (a shared JSON file) merged over its budgets and limits. Never written back. */
export function effectiveConfig(config) {
  const file = process.env.BUILDLINE_LIMITS;
  if (!file) return config || {};
  try {
    if (sharedCache?.file !== file) sharedCache = { file, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
    const shared = sharedCache.data;
    const out = { ...config };
    if (isObj(shared.budgets)) out.budgets = merge(config?.budgets || {}, shared.budgets);
    if (isObj(shared.limits)) out.limits = merge(config?.limits || {}, shared.limits);
    return out;
  } catch {
    return config || {};
  }
}

/** The limits one feature runs under: the base, then its type's, then `risky` when its plan touches sensitive paths. */
export function limitsFor(data, config) {
  config = effectiveConfig(config);
  const l = config?.limits;
  const maxRounds = positive(reviewConfig(config).maxRounds);
  if (!isObj(l)) return maxRounds ? { returns: { review: maxRounds } } : {};
  const { types, risky, ...base } = l;
  let out = merge(base, isObj(types) ? types[data?.type] || {} : {});
  const plan = planScope(data || {}).filter((p) => !/[*?]/.test(p));
  if (isObj(risky) && plan.length && matchSensitive(plan, reviewConfig(config).sensitive).length) out = merge(out, risky);
  if (out.returns?.review == null && maxRounds) out = merge(out, { returns: { review: maxRounds } });
  return out;
}

/** The USD cap for one station, raised by a budget approval, or null. */
export function stationCap(data, config, station) {
  return positive(data?.approvals?.budget?.stations?.[station]) ?? positive(limitsFor(data, config).budgets?.[station]);
}

/**
 * Every count cap and where the feature stands: [{ key, label, used, cap, base, hit }].
 * `key` is the approval path (moves, returns.review, subagents.agents.buildline-verifier, …),
 * `base` the configured cap an approval adds on top of what's used.
 */
export function countsOf(data, config) {
  const lim = limitsFor(data, config);
  const m = data?.metrics || {};
  const raised = data?.approvals?.budget || {};
  const rows = [];
  const add = (key, label, used, base) => {
    const cap = positive(at(raised, key.split('.'))) ?? positive(base);
    if (cap != null) rows.push({ key, label, used, cap, base: positive(base) || cap, hit: used >= cap });
  };
  add('moves', 'station moves', m.moves || 0, lim.moves?.[data?.type]);
  for (const [s, cap] of Object.entries(lim.returns || {})) add(`returns.${s}`, `${s} sent work back`, m.returns?.[s] || 0, cap);
  for (const [s, cap] of Object.entries(lim.backTo || {})) add(`backTo.${s}`, `work sent back to ${s}`, m.backTo?.[s] || 0, cap);
  const sub = m.subagents || {};
  const s = lim.subagents || {};
  add('subagents.total', 'subagents', sub.total || 0, s.total);
  if (data?.status) add(`subagents.perStation.${data.status}`, `subagents at ${data.status}`, sub.byStation?.[data.status] || 0, s.perStation);
  for (const [a, cap] of Object.entries(s.agents || {})) add(`subagents.agents.${a}`, `${a} runs`, sub.byAgent?.[a] || 0, cap);
  return rows;
}

/** Count caps that stop the feature (moves, returns, back-to). Subagent caps only deny the next subagent. */
const stopping = (rows) => rows.filter((r) => r.hit && !r.key.startsWith('subagents.'));

/**
 * Budget state for a feature: { cap, spent, ratio, warn, over, featureOver, station, counts,
 * limited, stopped, unpriced }. cap is the feature's USD cap (null when none applies); station
 * is the USD cap at its current station; counts are the count caps (countsOf). `over` says a USD
 * cap is hit, `limited` a count cap, `stopped` either: the feature can't go on without a person.
 */
export function budgetOf(data, config) {
  config = effectiveConfig(config);
  const cap = positive(data?.approvals?.budget?.usd) ?? positive(config?.budgets?.[data?.type]);
  const spent = Number(data?.usage?.usd) || 0;
  const ratio = cap ? spent / cap : 0;
  const name = data?.status;
  const sCap = stationCap(data, config, name);
  const sSpent = Number(data?.usage?.byStation?.[name]?.usd) || 0;
  const station = sCap == null ? null : { name, cap: sCap, spent: sSpent, ratio: sSpent / sCap, warn: sSpent / sCap >= BUDGET_WARN, over: sSpent >= sCap };
  const featureOver = cap != null && spent >= cap;
  const over = featureOver || Boolean(station?.over);
  const counts = countsOf(data, config);
  const limited = stopping(counts).length > 0;
  return {
    cap, spent, ratio, featureOver, station, counts, over, limited,
    stopped: over || limited,
    warn: (cap != null && ratio >= BUDGET_WARN) || Boolean(station?.warn),
    unpriced: data?.usage?.unpriced || 0,
  };
}

const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;

/** What stopped a feature, in a line: its USD cap, its station's, and any count cap it reached. */
export function overText(data, b) {
  const parts = [];
  if (b.featureOver) parts.push(`${data.id} has spent ${usd(b.spent)} of its ${usd(b.cap)} budget`);
  if (b.station?.over) parts.push(`${parts.length ? 'and' : `${data.id} has spent`} ${usd(b.station.spent)} at ${b.station.name}, over that station's ${usd(b.station.cap)} cap (limits.budgets.${b.station.name})`);
  for (const r of stopping(b.counts || [])) parts.push(`${parts.length ? 'and' : `${data.id}:`} ${r.label} ${r.used} of ${r.cap} (limits.${r.key.replace(/^moves$/, `moves.${data.type}`)})`);
  return parts.join(' ');
}

/** Why `data` can't move on because a budget or limit is reached, or null. Moving to done is always fine. */
export function budgetBlocker(data, config, to = null) {
  const b = budgetOf(data, config);
  if (!b.stopped || to === 'done') return null;
  return `${overText(data, b)}. Ask the person: "Approve more budget for ${data.id}?". ` +
    `If they say yes in this conversation, record it with node .buildline/bin/feature.mjs approve ${data.id} budget --by "<their name>" [--usd <new cap>]. ` +
    'They can also approve in npx buildline ui. Stop work on it until then.';
}

/** Why the next subagent (`agent`) may not start on this feature, or null. */
export function spawnBlocker(data, config, agent) {
  if (!data || isResolved(data)) return null;
  const stop = budgetBlocker(data, config);
  if (stop) return stop;
  const name = String(agent || 'subagent');
  const counts = countsOf(data, config);
  const hit = counts.find((r) => r.hit && (r.key === 'subagents.total' || r.key === `subagents.perStation.${data.status}` || r.key === `subagents.agents.${name}`));
  const ask = `Ask the person whether to run more; on a yes, record it with node .buildline/bin/feature.mjs approve ${data.id} budget --by "<their name>".`;
  if (hit) return `${data.id}: ${hit.label} ${hit.used} of ${hit.cap} (limits.${hit.key}), so ${name} doesn't start. ${ask}`;
  const reserve = positive(limitsFor(data, config).subagents?.reserve);
  const moves = counts.find((r) => r.key === 'moves');
  if (reserve && moves && moves.cap - moves.used <= reserve && !REQUIRED_AGENTS.includes(name)) {
    return `${data.id} has ${moves.cap - moves.used} station moves left (limits.subagents.reserve: ${reserve}), so only the required checks (${REQUIRED_AGENTS.join(', ')}) may start; ${name} doesn't. ${ask}`;
  }
  return null;
}

const cents = (n) => Number(n.toFixed(2));

/**
 * The caps a budget approval sets, on top of earlier ones: { usd, stations, moves, returns,
 * backTo, subagents }. Each cap that is hit gets its configured amount again on top of what's
 * used. The feature's USD cap is raised when it is hit, or when nothing is (approving ahead).
 * `--usd` sets the USD cap that was hit (the feature's when both are).
 */
function raisedCaps(data, config, asked) {
  const n = Number(asked);
  if (asked != null && asked !== true && !(n > 0)) throw new Error('--usd must be a positive number (the new cap in USD).');
  config = effectiveConfig(config);
  const b = budgetOf(data, config);
  const out = structuredClone(data?.approvals?.budget || {});
  delete out.by;
  delete out.at;
  const st = b.station;
  if (st?.over) (out.stations ??= {})[st.name] = n > 0 && !b.featureOver ? n : cents(st.spent + (positive(limitsFor(data, config).budgets?.[st.name]) || st.cap));
  const counted = b.counts.filter((r) => r.hit);
  for (const r of counted) {
    const keys = r.key.split('.');
    let o = out;
    for (const k of keys.slice(0, -1)) o = o[k] = isObj(o[k]) ? o[k] : {};
    o[keys.at(-1)] = r.used + r.base;
  }
  if (b.featureOver || (!st?.over && !counted.length)) out.usd = n > 0 ? n : cents(b.spent + (positive(config?.budgets?.[data.type]) || b.cap || 0));
  return out;
}

/** Count a station change on feature data (mutates): moves, returns from `from`, work sent back to `to`. */
export function countMove(data, from, to) {
  const i = STATIONS.indexOf(from);
  const j = STATIONS.indexOf(to);
  if (i < 0 || j < 0 || from === to) return false;
  const m = (data.metrics = { ...data.metrics });
  m.moves = (m.moves || 0) + 1;
  const back = j < i && to !== 'new';
  if (back) {
    m.returns = { ...m.returns, [from]: (m.returns?.[from] || 0) + 1 };
    m.backTo = { ...m.backTo, [to]: (m.backTo?.[to] || 0) + 1 };
  }
  return back;
}

/** Record that a subagent started on a feature (by agent name and station). Returns the data. */
export function recordSpawn(root, ref, agent) {
  const f = load(root, ref);
  const name = String(agent || 'subagent');
  const sub = (f.data.metrics = { ...f.data.metrics }).subagents = { total: 0, byStation: {}, byAgent: {}, ...f.data.metrics?.subagents };
  sub.total += 1;
  sub.byStation = { ...sub.byStation, [f.data.status]: (sub.byStation?.[f.data.status] || 0) + 1 };
  sub.byAgent = { ...sub.byAgent, [name]: (sub.byAgent?.[name] || 0) + 1 };
  save(f);
  return f.data;
}

/** How many returns `station` may make before a person decides, or null for no limit. */
export function returnLimit(config, station, data = null) {
  return positive(limitsFor(data, config).returns?.[station]);
}

// ---- usage -------------------------------------------------------------------------
// What sessions spent on a feature, from any harness: the Claude Code hook reads the
// transcript's own cost, `buildline step --headless` reads Codex and Gemini output, and
// anything else reports it with `usage <id> --model … --input … --output …`. Totals live
// in feature.json; nothing else is written. USD comes from the tool when it reports it,
// else from `pricing` in buildline.json (USD per million tokens, matched on part of the
// model name: { "gpt-5": { "input": 1.25, "output": 10, "cacheRead": 0.125 } }).

const TOKENS = ['input', 'output', 'cacheRead', 'cacheWrite'];

/** USD for `tokens` on `model` from config.pricing, or null when the model has no price. */
export function priceOf(config, model, tokens) {
  const table = config?.pricing || {};
  const m = String(model || '').toLowerCase();
  const key = Object.keys(table).filter((k) => m.includes(k.toLowerCase())).sort((a, b) => b.length - a.length)[0];
  if (!key) return null;
  const r = table[key];
  return TOKENS.reduce((sum, k) => sum + ((Number(tokens[k]) || 0) * (Number(r[k]) || 0)) / 1e6, 0);
}

/** Add one usage report to feature data (mutates). Returns the USD added, or null when unpriced. */
export function addUsage(data, row, config) {
  const tokens = Object.fromEntries(TOKENS.map((k) => [k, Math.max(0, Math.round(Number(row[k]) || 0))]));
  const given = row.usd != null && row.usd !== true && Number.isFinite(Number(row.usd)) ? Math.max(0, Number(row.usd)) : null;
  const cost = given ?? priceOf(config, row.model, tokens);
  const count = tokens.input + tokens.output;
  const u = (data.usage ??= { usd: 0, tokens: Object.fromEntries(TOKENS.map((k) => [k, 0])), unpriced: 0, byStation: {}, byModel: {} });
  for (const k of TOKENS) u.tokens[k] = (u.tokens[k] || 0) + tokens[k];
  if (cost == null) u.unpriced = (u.unpriced || 0) + count;
  const add = (bucket, key) => {
    const b = (bucket[key] ??= { usd: 0, tokens: 0 });
    b.usd = Number((b.usd + (cost || 0)).toFixed(6));
    b.tokens += count;
    if (cost == null) b.unpriced = (b.unpriced || 0) + count;
  };
  add((u.byStation ??= {}), row.station || data.status);
  add((u.byModel ??= {}), row.model || 'unknown');
  u.usd = Number(((u.usd || 0) + (cost || 0)).toFixed(6));
  u.updated = now();
  return cost;
}

/**
 * Record usage on a feature and apply its budget: warn once at 80%, block at the cap.
 * Returns { data, budget, crossed } where crossed is 'warn' | 'over' | null.
 */
export function recordUsage(root, ref, row) {
  const f = load(root, ref);
  const config = configOf(root);
  const before = budgetOf(f.data, config);
  addUsage(f.data, row, config);
  const after = budgetOf(f.data, config);
  let crossed = null;
  if (after.over && !before.over) {
    crossed = 'over';
    blockOverBudget(f.data, after);
  } else if (after.warn && !before.warn) {
    crossed = 'warn';
    const at = after.station?.warn && !before.station?.warn ? after.station : null;
    record(f.data, f.data.status, at ? `Budget: ${Math.round(at.ratio * 100)}% of the ${at.name} cap used (${usd(at.spent)} of ${usd(at.cap)})` : `Budget: ${Math.round(after.ratio * 100)}% used (${usd(after.spent)} of ${usd(after.cap)})`);
  }
  save(f);
  return { data: f.data, budget: after, crossed };
}

/** Mark feature data blocked because a budget cap is hit (mutates). */
function blockOverBudget(data, b) {
  const text = overText(data, b);
  if (!data.blocked && !isResolved(data)) Object.assign(data, { blocked: `Over budget: ${text.replace(/^\d+:? (has )?/, '')}. Approve more?`, awaiting: 'budget' });
  record(data, data.status, `Budget: ${text}`);
}

/** Change a feature's type. Going up to a type that doesn't skip a station it skipped sends it back there. */
export function retype(root, ref, type, { note } = {}) {
  if (!TYPES.includes(type)) throw new Error(`Type must be one of: ${TYPES.join(', ')}`);
  const f = load(root, ref);
  const from = f.data.type;
  if (from === type) return f.data;
  if (f.data.status === DROPPED || f.data.status === 'done') throw new Error(`${f.data.id} is ${f.data.status}; its type stays as it was.`);
  const hits = routeHits(root, f.data, configOf(root), type);
  if (hits.length) throw new Error(`${f.data.id} touches ${hits.slice(0, 5).join(', ')}, which needs the full feature route, so it can't be a ${type}.`);
  f.data.type = type;
  const cur = STATIONS.indexOf(f.data.status);
  // The first station the old type skipped, the new one doesn't, and the feature is already past.
  const back = STATIONS.find((s, i) => i < cur && (SKIPS[from] || []).includes(s) && !(SKIPS[type] || []).includes(s));
  const text = `Re-sized from ${from} to ${type}${note && note !== true ? `: ${note}` : ''}`;
  if (back) {
    const was = f.data.status;
    f.data.status = back;
    record(f.data, back, `${text}. Back to ${back}, which a ${from} skipped`, { from: was });
  } else record(f.data, f.data.status, text);
  save(f);
  return f.data;
}

export function featuresDir(root) {
  return path.join(root, '.buildline', 'features');
}

export function findFeatureDir(root, ref) {
  const dir = featuresDir(root);
  if (!fs.existsSync(dir)) return null;
  const r = String(ref ?? '').toLowerCase();
  const dirs = fs.readdirSync(dir).filter((d) => /^\d{3,}-/.test(d) && fs.existsSync(path.join(dir, d, 'feature.json')));
  const hit = dirs.find((d) => d.split('-')[0] === r.padStart(3, '0')) || dirs.find((d) => d === r) || dirs.find((d) => d.includes(r));
  return hit ? path.join(dir, hit) : null;
}

export function load(root, ref) {
  const dir = findFeatureDir(root, ref);
  if (!dir) throw new Error(`No feature "${ref}" in .buildline/features.`);
  return { dir, data: JSON.parse(fs.readFileSync(path.join(dir, 'feature.json'), 'utf8')) };
}

/** Every feature's data, for epic checks. */
export function loadAll(root) {
  const dir = featuresDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).flatMap((d) => {
    try {
      return /^\d{3,}-/.test(d) ? [JSON.parse(fs.readFileSync(path.join(dir, d, 'feature.json'), 'utf8'))] : [];
    } catch {
      return [];
    }
  });
}

export function save({ dir, data }) {
  data.updated = now();
  fs.writeFileSync(path.join(dir, 'feature.json'), JSON.stringify(data, null, 2) + '\n');
}

const configOf = (root) => {
  try {
    return effectiveConfig(JSON.parse(fs.readFileSync(path.join(root, '.buildline', 'buildline.json'), 'utf8')));
  } catch {
    return effectiveConfig({});
  }
};
const autonomyOf = (root) => configOf(root).autonomy ?? 2;
const record = (data, station, note, extra = {}) => (data.history = [...(data.history || []), { at: now(), station, note, ...extra }]);

/** Count a cause on the feature. Shared with the CLI and the dashboard. */
export function countCause(data, cause) {
  if (!cause || cause === true) return;
  const causes = { ...data.metrics?.causes, [cause]: (data.metrics?.causes?.[cause] || 0) + 1 };
  data.metrics = { ...data.metrics, causes };
}

export function move(root, ref, to, { note, force = false, cause = null } = {}) {
  const f = load(root, ref);
  // An unknown cause is always refused; a missing one only without --force.
  const missing = cause == null || cause === true;
  const bad = causeProblem(f.data.status, to, cause);
  if (bad && !(force && missing)) throw new Error(bad);
  // Even --force can't move a dropped feature: reopening it is a decision of its own.
  const blocker = f.data.status === DROPPED || to === DROPPED || !force ? moveBlocker(f.data, to, autonomyOf(root), f.data.type === 'epic' ? loadAll(root) : null) : null;
  if (blocker) throw new Error(blocker);
  const config = configOf(root);
  const limit = force ? null : budgetBlocker(f.data, config, to) || routeBlocker(root, f.data, to, config);
  if (limit) throw new Error(limit);
  const sensitive = force ? null : sensitiveBlocker(root, f.data, to, config);
  if (sensitive) {
    f.data.blocked = sensitive;
    f.data.awaiting = 'sensitive';
    record(f.data, f.data.status, `Blocked: ${sensitive}`);
    save(f);
    throw new Error(
      `${sensitive} Ask the person to look at those files and approve. If they say yes in this conversation, record it with ` +
        `node .buildline/bin/feature.mjs approve ${f.data.id} sensitive --by "<their name>". They can also approve in npx buildline ui or watch.`,
    );
  }
  const from = f.data.status;
  if (['verify', 'review'].includes(from) && to === 'build') f.data.metrics = { ...f.data.metrics, reworks: (f.data.metrics?.reworks || 0) + 1 };
  if (from === 'review' && to === 'build') f.data.metrics = { ...f.data.metrics, reviewRounds: (f.data.metrics?.reviewRounds || 0) + 1 };
  if (to === 'done') f.data.metrics = { ...f.data.metrics, shippedAt: now() };
  countMove(f.data, from, to);
  const why = cause && cause !== true ? cause : null;
  countCause(f.data, why);
  f.data.status = to;
  f.data.blocked = null;
  f.data.awaiting = null;
  const closing = f.data.type === 'epic' && to === 'done' ? `Closed: ${epicNote(epicSummary(f.data, loadAll(root)))}` : null;
  record(f.data, to, [note || `Moved from ${from} to ${to}`, why && `Cause: ${why}`, closing].filter(Boolean).join('. '), { from, ...(why ? { cause: why } : {}) });
  // A count cap this move reached (moves, returns from `from`, work sent back to `to`) hands the feature to a person.
  const reached = stopping(countsOf(f.data, config)).filter((r) => r.key === 'moves' || r.key === `returns.${from}` || r.key === `backTo.${to}`);
  if (reached.length) {
    const r = reached.find((x) => x.key === `returns.${from}`) || reached[0];
    const why = r.key === `returns.${from}`
      ? `${from[0].toUpperCase() + from.slice(1)} has sent this back ${r.used} times (limits.returns.${from}: ${r.cap}). Keep fixing, or step back and rethink the approach?`
      : `${r.label}: ${r.used} of ${r.cap} (limits.${r.key === 'moves' ? `moves.${f.data.type}` : r.key}). Keep going, or step back and rethink the approach?`;
    Object.assign(f.data, { blocked: why, awaiting: 'budget' });
    record(f.data, to, `Blocked: ${why}`);
  }
  // Arriving at a station whose cap is already spent (work sent back to build, say) blocks at once.
  const arrived = budgetOf(f.data, config);
  if (arrived.station?.over && !f.data.blocked) blockOverBudget(f.data, arrived);
  save(f);
  return f.data;
}

/**
 * An approval record. A sensitive-path approval is tied to the commit the person saw; a
 * budget approval carries the new cap (`usd`, or another type budget on top of what's spent).
 */
export function approval(root, stage, by, data = null, usdCap = null) {
  if (stage === 'budget') return { by, at: now(), ...raisedCaps(data, configOf(root), usdCap) };
  return { by, at: now(), ...(stage === 'sensitive' ? { commit: headCommit(root) } : {}) };
}

/** "cap $82.00, build $40.00, moves 30, returns.review 6" for a budget approval. */
export function capsText(a) {
  const flat = [];
  const walk = (o, pre) => Object.entries(o || {}).forEach(([k, v]) => (isObj(v) ? walk(v, `${pre}${k}.`) : flat.push([`${pre}${k}`, v])));
  walk(a, '');
  return flat
    .filter(([k]) => !['by', 'at'].includes(k))
    .map(([k, v]) => (k === 'usd' ? `cap ${usd(v)}` : k.startsWith('stations.') ? `${k.slice(9)} ${usd(v)}` : `${k} ${v}`))
    .join(', ');
}

/** Clear the block an approval answers (sensitive paths, budget). */
export const clearAnswered = (data, stage) => {
  if (['sensitive', 'budget'].includes(stage) && data.awaiting === stage) Object.assign(data, { blocked: null, awaiting: null });
};

export function approve(root, ref, stage, by, { usd: usdCap = null } = {}) {
  if (!STAGES.includes(stage)) throw new Error(`Approval stage must be one of: ${STAGES.join(', ')}`);
  if (!by) throw new Error('Say who approved: --by "<name>". Only record an approval the person gave you.');
  const f = load(root, ref);
  f.data.approvals = { ...f.data.approvals, [stage]: approval(root, stage, by, f.data, usdCap) };
  clearAnswered(f.data, stage);
  record(f.data, stage, `${stage} approved by ${by}${stage === 'budget' ? ` (${capsText(f.data.approvals.budget)})` : ''}`);
  save(f);
  return f.data;
}

export function addTask(root, ref, title, { verify, covers, parallel, files } = {}) {
  if (!title) throw new Error('A task needs a title.');
  const f = load(root, ref);
  const tasks = f.data.tasks || [];
  const n = tasks.reduce((m, t) => Math.max(m, parseInt(String(t.id).replace(/\D/g, ''), 10) || 0), 0) + 1;
  const task = { id: `T${n}`, title, ...(covers ? { covers: String(covers).split(',').map((s) => s.trim()).filter(Boolean) } : {}), ...(verify ? { verify } : {}), ...(files && files !== true ? { files: list(files) } : {}), ...(parallel ? { parallel: true } : {}), passes: false, notes: '' };
  f.data.tasks = [...tasks, task];
  save(f);
  return task;
}

export function setTask(root, ref, id, passes, note) {
  const f = load(root, ref);
  const task = (f.data.tasks || []).find((t) => String(t.id).toLowerCase() === String(id).toLowerCase());
  if (!task) throw new Error(`${f.data.id} has no task ${id}. Tasks: ${(f.data.tasks || []).map((t) => t.id).join(', ') || 'none yet'}.`);
  task.passes = passes;
  if (note) task.notes = note;
  record(f.data, f.data.status, `${task.id} ${passes ? 'passes' : 'fails'}${note ? `: ${note}` : ''}`);
  save(f);
  return task;
}

/** Set a task's files while planning. Once build starts, additions go through addScope so they carry a reason. */
export function setTaskFiles(root, ref, id, files) {
  const f = load(root, ref);
  if (['build', 'verify', 'review', 'ship', 'done'].includes(f.data.status)) {
    throw new Error(`${f.data.id} is in "${f.data.status}": add files with scope ${f.data.id} add <path> --why "<reason>" so the reviewer sees why.`);
  }
  const task = (f.data.tasks || []).find((t) => String(t.id).toLowerCase() === String(id).toLowerCase());
  if (!task) throw new Error(`${f.data.id} has no task ${id}. Tasks: ${(f.data.tasks || []).map((t) => t.id).join(', ') || 'none yet'}.`);
  task.files = list(files);
  save(f);
  return task;
}

export function log(root, ref, note) {
  if (!note) throw new Error('Nothing to log.');
  const f = load(root, ref);
  record(f.data, f.data.status, note);
  save(f);
}

export function block(root, ref, reason) {
  if (!reason) throw new Error('Say what you need: block <id> "<question or reason>".');
  const f = load(root, ref);
  if (f.data.status === DROPPED) throw new Error(`${f.data.id} is dropped, so nobody owes it an answer. Reopen it first if work is starting again.`);
  f.data.blocked = reason;
  record(f.data, f.data.status, `Blocked: ${reason}`);
  save(f);
}

export function unblock(root, ref, note) {
  const f = load(root, ref);
  f.data.blocked = null;
  f.data.awaiting = null;
  record(f.data, f.data.status, note ? `Unblocked: ${note}` : 'Unblocked');
  save(f);
}

export function drop(root, ref, reason, { by, branch } = {}) {
  const f = load(root, ref);
  dropData(f.data, { reason, by: by || git(root, ['config', 'user.name']) || null, branch });
  save(f);
  return f.data;
}

export function reopen(root, ref, station, note) {
  const f = load(root, ref);
  reopenData(f.data, station, note);
  save(f);
  return f.data;
}

const slugify = (title) =>
  title.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).slice(0, 5).join('-') || 'feature';

export function create(root, title, { type = 'feature', parent = null, owner = null, templates } = {}) {
  if (!title?.trim()) throw new Error('A feature needs a title.');
  if (!TYPES.includes(type)) throw new Error(`Type must be one of: ${TYPES.join(', ')}`);
  const base = featuresDir(root);
  fs.mkdirSync(base, { recursive: true });
  const next = fs.readdirSync(base).reduce((m, d) => Math.max(m, /^\d{3,}-/.test(d) ? parseInt(d, 10) : 0), 0) + 1;
  const id = String(next).padStart(3, '0');
  const slug = slugify(title);
  const dir = path.join(base, `${id}-${slug}`);
  fs.mkdirSync(dir, { recursive: true });
  const at = now();
  const data = {
    id, slug, title: title.trim(), type, status: firstStation(type), owner, parent, blocked: null,
    approvals: {}, tasks: [], metrics: { reworks: 0, createdAt: at, shippedAt: null },
    history: [{ at, station: 'new', note: `Opened as ${type}` }], created: at, updated: at,
  };
  fs.writeFileSync(path.join(dir, 'feature.json'), JSON.stringify(data, null, 2) + '\n');
  const vars = { id, title: data.title, type, date: at.slice(0, 10) };
  for (const name of ['spec.md', 'progress.md']) {
    const local = path.join(root, '.buildline', 'templates', name);
    const source = fs.existsSync(local) ? local : templates && path.join(templates, name);
    const text = source && fs.existsSync(source) ? fs.readFileSync(source, 'utf8') : `# ${data.title}\n`;
    fs.writeFileSync(path.join(dir, name), text.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? vars[k] : m)));
  }
  return { ...data, dir };
}

// ---- command line --------------------------------------------------------------

function parse(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      opts[key] = val;
    } else pos.push(a);
  }
  return { pos, opts };
}

function summary(d) {
  const tasks = d.tasks || [];
  if (d.status === DROPPED) return `${d.id} ${d.title} · dropped: ${d.dropped?.reason || ''}`;
  return `${d.id} ${d.title} · ${d.status}${d.blocked ? ` · BLOCKED: ${d.blocked}` : ''} · ${tasks.filter((t) => t.passes).length}/${tasks.length} tasks`;
}

function main(argv) {
  const root = process.env.BUILDLINE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const { pos, opts } = parse(argv);
  const [cmd, ref, ...rest] = pos;
  switch (cmd) {
    case 'new': {
      const f = create(root, [ref, ...rest].join(' '), { type: opts.type, parent: opts.parent, owner: opts.owner });
      return console.log(`✔ created ${path.relative(root, f.dir)} · status ${f.status}`);
    }
    case 'show':
      return console.log(JSON.stringify(load(root, ref).data, null, 2));
    case 'move':
      return console.log('✔ ' + summary(move(root, ref, rest[0], { note: opts.note, force: !!opts.force, cause: opts.cause ?? null })));
    case 'approve':
      return console.log('✔ ' + summary(approve(root, ref, rest[0], opts.by, { usd: opts.usd ?? null })));
    case 'spawn': {
      const d = load(root, ref).data;
      const why = spawnBlocker(d, configOf(root), rest[0]);
      if (why) throw new Error(why);
      recordSpawn(root, ref, rest[0]);
      return console.log(`✔ ${rest[0] || 'subagent'} counted on ${d.id}`);
    }
    case 'type':
      return console.log('✔ ' + summary(retype(root, ref, rest[0], { note: opts.note })) + ` · type ${load(root, ref).data.type}`);
    case 'usage': {
      const config = configOf(root);
      const numbers = ['input', 'output', 'cache-read', 'cache-write', 'usd'].some((k) => opts[k] != null);
      if (numbers) {
        const { budget, crossed } = recordUsage(root, ref, { model: opts.model === true ? null : opts.model, station: opts.station === true ? null : opts.station, input: opts.input, output: opts.output, cacheRead: opts['cache-read'], cacheWrite: opts['cache-write'], usd: opts.usd ?? null });
        const cap = budget.cap != null ? ` of ${usd(budget.cap)}` : '';
        console.log(`✔ recorded · ${load(root, ref).data.id} has spent ${usd(budget.spent)}${cap}`);
        if (crossed === 'over') console.log('✘ ' + budgetBlocker(load(root, ref).data, config));
        else if (crossed === 'warn') console.log(`! ${Math.round(budget.ratio * 100)}% of the budget used.`);
        return;
      }
      const d = load(root, ref).data;
      const b = budgetOf(d, config);
      const u = d.usage || {};
      console.log(`${d.id} ${d.title} · ${d.type} · spent ${usd(b.spent)}${b.cap != null ? ` of ${usd(b.cap)} (${Math.round(b.ratio * 100)}%)` : ' (no budget)'}${b.unpriced ? ` · ${b.unpriced} tokens unpriced` : ''}`);
      const stations = [...new Set([...Object.keys(u.byStation || {}), ...Object.keys(config.limits?.budgets || {})])].filter((s) => STATIONS.includes(s));
      for (const s of stations) {
        const v = u.byStation?.[s] || { usd: 0, tokens: 0 };
        const cap = stationCap(d, config, s);
        console.log(`  station ${s.padEnd(24)}${usd(v.usd).padStart(10)}${cap != null ? ` of ${usd(cap)}` : ''}  ${v.tokens} tokens`);
      }
      for (const [k, v] of Object.entries(u.byModel || {})) console.log(`  model   ${k.padEnd(24)}${usd(v.usd).padStart(10)}  ${v.tokens} tokens`);
      const sent = Object.entries(d.metrics?.returns || {});
      for (const r of budgetOf(d, config).counts.filter((x) => !x.key.startsWith('returns.'))) console.log(`  limit   ${r.label.padEnd(36)}${String(r.used).padStart(4)} of ${r.cap}${r.hit ? '  ← reached' : ''}`);
      if (sent.length) console.log(`  returns ${sent.map(([s, n]) => `${s} ${n}${returnLimit(config, s, d) ? ` of ${returnLimit(config, s, d)}` : ''}`).join(' · ')}`);
      return;
    }
    case 'task': {
      if (rest[0] === 'add') {
        const t = addTask(root, ref, rest.slice(1).join(' '), opts);
        return console.log(`✔ ${t.id} added: ${t.title}`);
      }
      const [id, verdict] = rest;
      if (verdict === 'files') {
        const t = setTaskFiles(root, ref, id, rest.slice(2).join(','));
        return console.log(`✔ ${t.id} files: ${t.files.join(', ') || 'none'}`);
      }
      if (!['pass', 'fail'].includes(verdict)) throw new Error('Usage: task <id> <T1> pass|fail [--note "…"]');
      const t = setTask(root, ref, id, verdict === 'pass', opts.note);
      return console.log(`✔ ${t.id} ${t.passes ? 'passes' : 'fails'} · ${summary(load(root, ref).data)}`);
    }
    case 'scope': {
      if (rest[0] === 'add') {
        const added = addScope(root, ref, rest.slice(1), opts.why);
        return console.log(added.length ? `✔ added to ${ref}'s scope: ${added.join(', ')}` : '✔ already in scope');
      }
      const scope = planScope(load(root, ref).data);
      return console.log(scope.length ? scope.join('\n') : `${ref}'s plan lists no files, so build may edit any file.`);
    }
    case 'log':
      log(root, ref, rest.join(' '));
      return console.log('✔ logged');
    case 'block':
      block(root, ref, rest.join(' '));
      return console.log(`✔ ${ref} marked blocked. Tell the person what you need; run unblock when they answer.`);
    case 'drop': {
      const by = opts.by === true ? null : opts.by;
      const branch = opts.branch === true ? null : opts.branch;
      return console.log('✔ ' + summary(drop(root, ref, rest.join(' '), { by, branch })));
    }
    case 'reopen':
      return console.log('✔ ' + summary(reopen(root, ref, rest[0], opts.note === true ? null : opts.note)));
    case 'unblock':
      unblock(root, ref, opts.note);
      return console.log(`✔ ${ref} unblocked`);
    default:
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1).filter((l, i, a) => a.slice(0, i + 1).every((x) => x.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      if (cmd) process.exitCode = 1;
  }
}

const invoked = () => {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};
if (process.argv[1] && invoked()) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`✘ ${err.message}`);
    process.exitCode = 1;
  }
}
