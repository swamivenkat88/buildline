<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img alt="Buildline" src="docs/assets/logo-light.svg" width="520">
</picture>

**Install an AI software factory into any repo, for any coding agent.**

A spec-driven pipeline that agents follow from idea to merged PR: work routed by size,<br>
real quality gates, independent verification, a budget per feature, and a clear place for developers, designers and product managers.

[![node](https://img.shields.io/badge/node-%E2%89%A520.12-5d5a54)](#requirements)
[![license](https://img.shields.io/badge/license-MIT-5d5a54)](LICENSE)

**Works with** Claude Code · Cursor · Codex · Antigravity · Gemini CLI · GitHub Copilot · anything that reads `AGENTS.md`

```bash
npx github:swamivenkat88/buildline
```

[Quick start](#quick-start-5-minutes) · [The workflow](#the-workflow) · [Your agent](#set-it-up-for-your-agent) · [Mix agents](#mix-agents-and-models-per-station) · [Daily use](#daily-use) · [Budgets & cost](#budgets-and-cost) · [Dashboard](#the-dashboard) · [Concepts](#concepts-in-one-page) · [Troubleshooting](#troubleshooting)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-dark.png">
  <img alt="The Buildline dashboard: features moving through spec, design, plan, build, verify, review and ship" src="docs/assets/dashboard-light.png">
</picture>

> This is a fork of [julianoczkowski/buildline](https://github.com/julianoczkowski/buildline) that adds per-feature budgets and spend tracking, a Cost dashboard, a `change` type between fix and feature, full-route paths, and hooks and skills for Cursor, Codex and Antigravity. Run it straight from GitHub with `npx github:swamivenkat88/buildline`. Every command below that says `npx buildline` works the same way with `npx github:swamivenkat88/buildline`.

## Why

Coding agents can build most of a feature now, but only when the repo gives them three things most repos don't:

| | Without it | With Buildline |
|---|---|---|
| **A definition of done** | "Make saved carts work." | Requirements and Given/When/Then scenarios a person owns, locked while the agent builds. |
| **A way to check the work** | "It works on my end." | Your lint, types, tests and build as gates, plus a verifier that never saw the code being written. |
| **Memory between sessions** | Every chat starts from zero. | Specs, task lists with `passes` flags and progress logs on disk, so any session, in any tool, picks up where the last one stopped. |
| **A limit** | The bill arrives at the end of the month. | A budget per feature. Spend is booked as it happens; at the cap the feature stops until someone approves more. |

And it's sized to the change: a typo doesn't go through a six-document ceremony, and an epic gets split before anyone writes code.

## Quick start (5 minutes)

**1. Install into your repo.** Works in an empty folder or a ten-year-old monorepo. Nothing is written until you confirm.

```bash
cd your-repo
npx github:swamivenkat88/buildline init
```

It detects your stack and gates (lint, typecheck, test, build), asks which agents you use, how much they may do alone, and shows every file before writing. Non-interactive:

```bash
npx github:swamivenkat88/buildline init -y --agents claude,cursor,codex,antigravity --autonomy 2
```

**2. Map the codebase** (existing repo) or **set it up** (new one). In your agent:

| Claude Code | Cursor · Antigravity | Codex | Any other agent |
|---|---|---|---|
| `/buildline-onboard` | `/buildline-onboard` | `$buildline-onboard` | *"Follow `.buildline/stations/onboard.md`"* |

It fills `.buildline/context/` (product, architecture, design system) and checks the gates really run.

**3. Start your first piece of work.**

```text
/buildline-new Let users save carts for later
```

The intake sizes it (`fix`, `change`, `feature` or `epic`), opens `.buildline/features/001-…/` and tells you the next command. From then on, `/buildline` (or `$buildline` in Codex) always says where things stand and what's next.

**4. Watch it.**

```bash
npx buildline ui        # dashboard on http://127.0.0.1:4545: board, flow, cost, context
npx buildline watch     # the same picture in the terminal
npx buildline status    # one-shot board with spend per feature
```

**5. Check the install.**

```bash
npx buildline doctor
```

## The workflow

Every change moves through stations. Its **type** decides which ones it goes through, and the feature script refuses any shortcut a type isn't allowed.

```mermaid
flowchart TD
    idea(["idea or bug"]) --> intake{"intake<br/>sizes the change"}
    intake -->|fix| build
    intake -->|change| spec2["spec · PM"]
    intake -->|feature| spec["spec · PM"]
    intake -->|epic| split["spec, then split<br/>into child features"]
    spec --> design["design · designer + eng"] --> plan["plan · eng"]
    spec2 --> plan
    plan --> build["build · agent<br/>task by task behind the gates"]
    build --> verify["verify · independent agent"]
    verify --> review["review · agent + human"]
    review --> ship(["ship · a person merges"])
    verify -. failures become tasks .-> build
    review -. findings become tasks .-> build
    budget{{"budget cap<br/>blocks any station"}} -.-> build

    classDef gate fill:#fdf3d4,stroke:#e5a400,color:#1d1c1a
    class intake,budget gate
```

| Type | When | Stations | Approvals it needs |
|---|---|---|---|
| `fix` | A bug or small, well-understood change, ~1 file, no new UX | build → verify → review → ship | none before build |
| `change` | Several files, but no new UX and no architecture decision | spec → plan → build → verify → review → ship | spec, plan (by autonomy) |
| `feature` | New behaviour or UI, several modules, a product or design decision | spec → design → plan → build → verify → review → ship | spec, design, plan (by autonomy) |
| `epic` | More than one PR | spec, then split into child features | closes when every child is done or dropped |

Routing is enforced, not advisory:

- **A type can't enter a station it skips.** Moving a `change` into design is refused with the fix: re-size it.
- **Re-sizing sends work back.** `feature.mjs type <id> feature` on a change at plan returns it to design, the station it skipped.
- **Risky paths need the full route.** A `fix` or `change` whose plan or commits touch `routing.feature` paths (by default your `review.sensitive` paths) is refused at its next move until it's re-sized to `feature`.
- **Sensitive paths need a person.** Anything touching `review.sensitive` can't ship until someone approves the exact commit.
- **Review can send work back three times.** After that, a person decides whether to keep fixing or rethink.

Each feature is one folder: `.buildline/features/004-saved-carts/`

- `spec.md`: brief, requirements, acceptance scenarios, design, plan, verification, review. Aim for one screen.
- `feature.json`: status, type, approvals, tasks (each flips to `"passes": true` only on evidence), spend, history.
- `progress.md`: an append-only log, so the next session (human or agent, in any tool) knows what happened.

## Set it up for your agent

One install serves every agent: `AGENTS.md` carries the rules, `.buildline/stations/*.md` the playbooks, and `.buildline/bin/feature.mjs` records state and enforces approvals, routing and budgets for everyone. On top of that, each harness gets what it supports:

| | Claude Code | Cursor | Codex | Antigravity |
|---|---|---|---|---|
| **Install with** | `--agents claude` | `--agents cursor` | `--agents codex` | `--agents antigravity` |
| **Instructions** | `CLAUDE.md` → `AGENTS.md` | `.cursor/rules/buildline.mdc` + `AGENTS.md` | `AGENTS.md` | `AGENTS.md` |
| **Station commands** | `/buildline-*` skills | `/buildline-*` (`.agents/skills`) | `$buildline-*` (`.agents/skills`) | `/buildline-*` (`.agents/skills`) |
| **Hooks file** | `.claude/settings.json` | `.cursor/hooks.json` | `.codex/hooks.json` | `.agents/hooks.json` |
| **Spend recorded from** | the transcript's own USD cost, subagents included | tokens on each turn's `stop` | tokens on every model request | headless runs (`buildline step … --headless`) |
| **Guards** (acceptance lock, plan scope, locked tests, no hand edits to feature.json, budget) | yes | yes | yes, Codex 0.117+ with trusted hooks | yes, where Antigravity runs `PreToolUse` |
| **Subagents** (critic, verifier, reviewer…) | native | playbooks run them inline | playbooks run them inline | playbooks run them inline |
| **Live board** (working / waiting) | yes | yes | yes | from tool calls |

Hook files are merged next to your own entries, and `npx buildline remove` takes out only ours.

<details>
<summary><b>Per-harness notes</b></summary>

- **Claude Code.** Most complete: skills, subagents in clean contexts, hooks, `/goal` autopilot (`npx buildline run <id>`).
- **Cursor.** Hooks need a recent Cursor. Its hooks don't report subagent tokens, so leave some headroom in budgets. Headless: `models set review cursor` routes the review station to `cursor-agent -p`.
- **Codex.** Hooks arrived in 0.99, `PreToolUse` in 0.117. Codex loads project hooks only once you trust the project and approve each hook in `/hooks` (re-approve after `buildline update` changes them). On older Codex, rules and the feature script still apply; spend comes from headless runs. Codex reports no USD: add its models to `pricing`.
- **Antigravity.** Reads `AGENTS.md` and `.agents/skills`. Hooks carry no token counts, so spend is recorded from headless runs (`models set build antigravity` → `agy --mode auto --output-format json -p`), or reported with `feature.mjs usage`. Hook support is most reliable in the `agy` CLI.
- **Gemini CLI, Copilot, anything else.** `--agents gemini` adds a `GEMINI.md` import; every agent can follow `AGENTS.md` and the playbooks. Spend from headless Gemini runs is recorded too.

</details>

### Mix agents and models per station

Any station can run on Claude Code, Codex or Antigravity, each on the model you choose: Claude plans, Antigravity builds, Codex checks. Here is the whole loop from a terminal.

**1. Install and choose who runs what.** The wizard asks which agents you use (tick Claude Code, Codex, Antigravity), then *Which models should the stations use?* → *Choose for planning, building and checking*.

```bash
npx github:swamivenkat88/buildline init
# or without prompts:
npx github:swamivenkat88/buildline init -y \
  --agents claude,codex,antigravity \
  --models planning=opus,build=antigravity,checking=codex,default=sonnet
```

Change it any time:

```bash
npx buildline models                         # picker; Codex and Antigravity are always offered
npx buildline models set build antigravity   # one station (or antigravity:<model>)
npx buildline models set checking codex      # verify + review (or codex:<model>)
```

| Value | Runs on |
|---|---|
| `opus`, `sonnet`, `fable`, or a full id like `claude-opus-5-5` | Claude Code |
| `codex` or `codex:<model>` | Codex CLI (`codex exec`) |
| `antigravity` or `antigravity:<model>` | Antigravity CLI (`agy`) |
| `inherit`, or leave it out | whichever agent you typed the command in |

**2. Check it before spending anything.**

```bash
npx buildline models          # table: who runs each station
npx buildline models check    # Claude models: one tiny request each; Codex/agy: installed?
npx buildline doctor          # whole install, including CLIs you routed to but haven't installed
```

Open Claude Code in the repo once (`claude`) and accept the trust prompt. Until then it ignores the project's allowed commands and refuses handoffs.

**3. Start a piece of work**, in any agent or the terminal:

```text
/buildline-new Let users save carts for later
```

```bash
npx buildline new "Let users save carts for later" --type feature
```

**4. Run the stations.** Each station routes itself, whichever agent you type it in.

*From your agent:*

```text
/buildline-plan 001      # plan → opus: Claude switches to Opus for this command
/buildline-build 001     # build → antigravity: Claude runs `npx buildline step build 001 --headless`
/buildline-review 001    # review → codex: handed to Codex the same way
```

In Codex type `$buildline-build 001`. A station routed to Claude or Antigravity is handed off from Codex too, and Antigravity hands off the same way.

*From the terminal* (best for long stations: Claude Code's shell tool times out after 10 minutes):

```bash
npx buildline step build 001 --print      # show the exact command first
npx buildline step build 001 --headless   # agy --mode auto -p …, tokens booked to 001
npx buildline step verify 001 --headless  # claude -p "/buildline-verify 001" …
npx buildline step review 001 --headless  # codex exec --sandbox workspace-write …
npx buildline step plan 001               # without --headless: opens an interactive session
```

*Autopilot* (autonomy L3+): `npx buildline run 001` starts Claude Code and loops build → verify → review until ship. The loop starts on Claude; verify and review inside it still hand off to their own agents.

**5. Watch it.**

```bash
npx buildline ui       # http://127.0.0.1:4545: board, each station's model, live sessions, Cost tab
npx buildline watch    # the same in the terminal
npx buildline status   # one-shot board with spend per feature
```

Each board column shows the model it runs on. The Cost tab splits spend by station and by model, Claude, Codex and Antigravity side by side.

How headless runs are allowed to act: Claude uses `--permission-mode acceptEdits`, Codex `--sandbox workspace-write`, and Antigravity `--mode auto` (it may also run shell commands, so it can run the gates, `feature.mjs` and commit on its own). Codex and Antigravity report tokens, not dollars; the default `pricing` turns them into USD (see [Budgets and cost](#budgets-and-cost)). More in [docs/models.md](docs/models.md).

## Daily use

| You want to… | Claude Code / Cursor / Antigravity | Codex | Terminal |
|---|---|---|---|
| see where things stand | `/buildline` | `$buildline` | `npx buildline status` |
| start something | `/buildline-new <idea>` | `$buildline-new <idea>` | `npx buildline new "<title>" --type change` |
| write the spec | `/buildline-spec 4` | `$buildline-spec 4` | edit in `npx buildline ui` |
| design / plan | `/buildline-design 4`, `/buildline-plan 4` | `$buildline-design 4`, … | |
| build, verify, review | `/buildline-build 4`, `/buildline-verify 4`, `/buildline-review 4` | `$buildline-build 4`, … | `npx buildline step build 4 --headless` |
| run build → review unattended | `/buildline-autopilot 4` | `$buildline-autopilot 4` | `npx buildline run 4` (Claude Code `/goal`) |
| ship | `/buildline-ship 4` | `$buildline-ship 4` | |
| approve | the agent asks; say yes | same | `npx buildline approve 4 spec` or the dashboard |
| re-size | | | `node .buildline/bin/feature.mjs type 4 feature --note "needs a new screen"` |
| see spend | | | `node .buildline/bin/feature.mjs usage 4`, the Cost tab |

Agents in every harness record state through one script, so the history is real and approvals can't be skipped:

```bash
node .buildline/bin/feature.mjs                 # usage
node .buildline/bin/feature.mjs move 4 verify --note "5/5 tasks pass"
node .buildline/bin/feature.mjs task 4 T2 pass --note "npm test: 41 passed"
node .buildline/bin/feature.mjs block 4 "Which currency for refunds?"
node .buildline/bin/feature.mjs approve 4 plan --by "Ana"      # only when Ana said yes
node .buildline/bin/gates.mjs                   # all quality gates; exit 1 on failure
```

## Budgets and cost

Each feature gets a budget by type, in USD. `init` writes these defaults to `.buildline/buildline.json`; change them freely:

```jsonc
"budgets": { "fix": 5, "change": 15, "feature": 40 },
"pricing": {
  "codex":             { "input": 2,   "output": 10,  "cacheRead": 0.1 },
  "gpt-6.2-sol":       { "input": 2,   "output": 10,  "cacheRead": 0.1 },
  "gpt-5.3-codex":     { "input": 1.75, "output": 14, "cacheRead": 0.175 },
  "antigravity":       { "input": 1.5, "output": 7.5, "cacheRead": 0.075 },
  "gemini-4-hydrogen": { "input": 1.5, "output": 7.5, "cacheRead": 0.075 },
  "gemini":            { "input": 1.25, "output": 10, "cacheRead": 0.31 }
  // … plus the other GPT-6, GPT-5.x and Gemini 4 models
}
```

The defaults are standard API prices from [OpenAI](https://developers.openai.com/api/docs/pricing) and [Google](https://aistudio.google.com/docs/pricing) as of December 2026. `codex` and `antigravity` price runs on each CLI's default model, which are booked under those names (priced as `gpt-6.2-sol` and `gemini-4-hydrogen`). If you're on a subscription rather than API billing, treat these as an estimate of what the work would cost. `init` and `update` add `pricing` when your `buildline.json` has none and leave an existing one alone.

- **Spend is booked as it happens** to the feature a session works on, split by station and model. Claude Code reports USD itself. For tools that report only tokens (Codex, Cursor, Antigravity, Gemini), `pricing` turns tokens into USD: USD per million tokens, matched on part of the model name, longest match wins. Tokens with no price are counted separately and flagged, so a missing price shows up instead of silently reading $0.
- **At 80%** the card turns amber and the history notes it.
- **At the cap** the feature is blocked:
  - `move` refuses.
  - The hooks in all four harnesses refuse file edits and new subagents; reads and the feature script still work, so the agent can explain and ask.
  - The board shows *Approve more budget*.
- **A person raises it:** `npx buildline approve 4 budget` (or the dashboard button) sets the cap to what's spent plus another budget for its type. Use `--usd 80` to set a specific cap.
- **Report spend yourself** from any tool that isn't covered: `node .buildline/bin/feature.mjs usage 4 --model gpt-5 --input 120000 --output 8000 [--usd 0.23]`.
- **No budgets:** remove `budgets` from `buildline.json`, or leave a type out.

### Per-station limits

`limits` in `buildline.json` caps how a feature runs, not just what it spends. `init` writes these defaults; remove a key to drop that cap:

```json
"limits": {
  "moves":   { "fix": 12, "change": 16, "feature": 20 },
  "returns": { "verify": 3, "review": 3, "ship": 3 },
  "backTo":  { "design": 3, "build": 5 },
  "budgets": { "build": 20 },
  "subagents": { "total": 40, "perStation": 6, "reserve": 3,
                 "agents": { "buildline-verifier": 2, "buildline-reviewer": 2 } },
  "types": { "fix": { "backTo": { "build": 2 } } },
  "risky": { "backTo": { "design": 4 } }
}
```

| Key | Caps |
|---|---|
| `moves.<type>` | station moves a feature may make |
| `returns.<station>` | times that station may send work back (replaces `review.maxRounds`) |
| `backTo.<station>` | times work may be sent back to that station |
| `budgets.<station>` | USD a feature may spend at that station (warns at 80%) |
| `subagents` | subagents per feature: `total`, `perStation`, per agent name; with `reserve` moves or fewer left, only the verifier, reviewer and finding checker may start |
| `types.<type>` | any of the above for one type |
| `risky` | any of the above when the plan touches `review.sensitive` paths |

- **A move, return or USD cap** blocks the feature the same way a budget does: `move` refuses, the hooks refuse edits and subagents, and `approve <id> budget` raises each cap that was hit by its configured amount again (`--usd` sets the USD cap that was hit).
- **A subagent cap** refuses only the next subagent. Claude Code's hook counts each `Agent` call. Elsewhere, agents run `node .buildline/bin/feature.mjs spawn <id> <agent-name>` before starting one; it refuses or counts it.
- **Shared ceilings:** `BUILDLINE_LIMITS=/path/to/limits.json` merges a file with `budgets` and `limits` over the repo's, for an org-wide cap. It is never written into `buildline.json`.
- Installs from before this get the defaults on their next `buildline update` (or `init`). Until then only `review.maxRounds` applies.

Nothing extra lands in your repo: totals live in each `feature.json`, and the per-session bookkeeping sits in git-ignored `.buildline/sessions/`.

## The dashboard

`npx buildline ui` opens a local board for people who don't live in a terminal. It runs on `127.0.0.1` with no account, and only touches Buildline's markdown files.

- **Board:** every feature by station, with spend and what it's waiting on; read and edit specs, approve, move work along, copy the next command.
- **Flow:** where verify and review send work back, the root causes, and how long features wait on people.
- **Cost:** total spent and budgeted, features over or near their cap, each feature's spend against its budget (with the increase since the last refresh), and spend by station, model and type.
- **Context:** product, architecture and design notes, editable.

<img alt="The Cost tab: totals, spend per feature against its budget, and spend by station, model and type" src="docs/assets/cost-light.png">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/drawer-dark.png">
  <img alt="A feature open in the dashboard: approvals, next command and the spec" src="docs/assets/drawer-light.png">
</picture>

## Autonomy you can dial up

| Level | People approve | Agents do alone |
|---|---|---|
| **1 · Assist** | every station | nothing without a yes |
| **2 · Guided** *(default)* | spec, plan, merge | build, verify, review |
| **3 · Autopilot** | spec, merge | plan → review unattended |
| **4 · Dark factory** | merge | everything up to a ready PR |

At every level, people approve sensitive paths, over-budget spend and the merge. Start at 2; raise it as your gates and acceptance scenarios earn trust. Set it with `"autonomy"` in `buildline.json`.

## Concepts in one page

| Term | Meaning |
|---|---|
| **Station** | One step of the line (spec, design, plan, build, verify, review, ship). Each has a markdown playbook in `.buildline/stations/` that every agent follows. |
| **Type** | `fix`, `change`, `feature` or `epic`. Decides the stations a piece of work goes through. Re-size with `feature.mjs type`. |
| **Gate** | A command that must pass (`gates` in `buildline.json`): your lint, typecheck, tests, build. |
| **Acceptance scenario** | Given/When/Then in `spec.md`, owned by the spec owner and locked during build, verify and review. |
| **Task** | A small, verifiable step in `feature.json`, with the files it may touch. It passes only with evidence. |
| **Plan scope** | During build, an agent may edit only the files its tasks list, or add one with a reason. |
| **Approval** | A person's yes, recorded with who and when: spec, design, plan, sensitive (tied to a commit), budget (with the new cap). |
| **Sensitive paths** | `review.sensitive`: a person approves the exact commit before ship. |
| **Full-route paths** | `routing.feature`: work touching them must be a `feature`. Defaults to the sensitive paths. |
| **Budget** | USD a feature may spend, by type (`budgets`). Over it, the feature is blocked until approved. |
| **Cause** | When verify or review sends work back, where the problem started (spec, design, plan, process, code). `insights` adds them up. |
| **Drift** | Shipped specs and context files whose code changed since. `npx buildline drift`, `/buildline-drift`. |

## What gets installed

<details>
<summary>Plain markdown, JSON and three zero-dependency scripts. Your files stay yours.</summary>

```text
AGENTS.md                        + Buildline block: rules, pipeline, gates, budgets (read by every agent)
CLAUDE.md                        + import block                                  claude
.claude/skills/buildline-*/      12 skills: /buildline … /buildline-autopilot      claude
.claude/agents/buildline-*.md    9 subagents: critic, zoom-out, try-run, verifier, reviewer, …
.claude/settings.json            + hooks and gate permissions                    claude
.agents/skills/buildline-*/      the same 12 stations as portable skills         cursor, codex, antigravity
.cursor/rules/buildline.mdc      + .cursor/hooks.json                            cursor
.codex/hooks.json                                                                codex
.agents/hooks.json                                                               antigravity
GEMINI.md                        + import block                                  gemini
.github/workflows/buildline.yml  optional: gates on every PR + review against the spec
REVIEW.md                        what review cares about in this repo           yours
.buildline/
  buildline.json                 autonomy, gates, models, review, routing, budgets, pricing   yours
  principles.md                  the non-negotiables                            yours
  context/                       product · architecture · design system         yours
  stations/                      one playbook per station                       managed
  features/                      your work, one folder per change
  sessions/                      live sessions and spend bookkeeping            git-ignored
  bin/feature.mjs, gates.mjs, hook.mjs
```

`npx buildline update` refreshes managed files and keeps the ones you edited. `npx buildline remove` takes Buildline out and keeps your features, context and config.
</details>

## CLI

<details>
<summary><code>npx buildline</code> with no arguments opens an interactive menu. Every command:</summary>

```text
npx buildline                        interactive menu (offers setup if there's no factory yet)
npx buildline init [-y]              install  --agents claude,cursor,codex,antigravity,gemini,copilot --autonomy --models --ci --dry-run
npx buildline status                 the board in your terminal, with spend  --json
npx buildline new "<title>"          open a feature  --type fix|change|feature|epic
npx buildline approve <id> <stage>   record an approval (spec | design | plan | sensitive | budget)  --by --usd
npx buildline move <id> <station>    move a feature (refuses skipped stations, missing approvals, over budget)  --note --cause --force
npx buildline ui                     dashboard: board, flow, cost, context
npx buildline watch                  live view of the line in the terminal
npx buildline insights               spend, where work comes back and why, time waiting on people  --json
npx buildline drift                  shipped specs and context files whose code changed since
npx buildline step <station> [id]    open a station on its model; headless runs book their spend  --headless --model
npx buildline models                 choose models  set <station|phase> <model> · check
npx buildline run <id>               autopilot with Claude Code /goal  --headless
npx buildline gates                  run quality gates
npx buildline doctor                 check the setup
npx buildline update                 refresh managed files, keep your edits
npx buildline remove                 uninstall (keeps features and context)
```

Full reference: [docs/cli.md](docs/cli.md)
</details>

## Troubleshooting

| Symptom | Fix |
|---|---|
| `move` says *needs spec approval* | Autonomy ≤ 3 requires a person's yes: `npx buildline approve <id> spec`, or approve in the dashboard. |
| `move` says *doesn't go through design* | The type skips that station. If it really needs it: `feature.mjs type <id> feature --note "<why>"`. |
| `move` says *needs the full feature route* | The work touches `routing.feature` paths. Re-size to `feature`, or narrow `routing.feature` in `buildline.json`. |
| A feature is *Over budget* | Look at the Cost tab, then `npx buildline approve <id> budget` (or `--usd <cap>`) if it's worth going on. |
| Spend shows *unpriced tokens* | Add the model to `pricing` in `buildline.json` (USD per million tokens). |
| No spend recorded in Codex | Codex needs 0.117+, a trusted project and approved hooks (`/hooks`). Or run stations headless: `npx buildline step build <id> --headless`. |
| No spend recorded in Antigravity | Its hooks carry no tokens: route the station to `antigravity` and run it with `step --headless`, or report with `feature.mjs usage`. |
| Hooks did nothing in Cursor | Check `.cursor/hooks.json` lists `node .buildline/bin/hook.mjs …` entries and that `node` is on Cursor's PATH. |
| Anything else | `npx buildline doctor` checks Node, git, config, models, gates, hooks, managed files and features. |

## Docs

| | |
|---|---|
| [Getting started](docs/getting-started.md) | new and existing projects, upgrading |
| [Concepts](docs/concepts.md) | features, stations, gates, approvals, context, review |
| [Stations](docs/stations.md) | what each one does and produces |
| [Models per station](docs/models.md) | Claude models, Codex, Cursor, Antigravity and Gemini per station |
| [Autonomy & /goal](docs/autonomy.md) | levels 1–4 and unattended runs |
| [Customising](docs/customising.md) | what's yours, what's managed, how to extend |
| [CLI reference](docs/cli.md) | every command and option |
| [FAQ](docs/faq.md) | troubleshooting |
| [Changelog](CHANGELOG.md) | what changed, release by release |

## Upgrading

```bash
npx github:swamivenkat88/buildline update     # in your project; add --dry-run to preview
```

It shows every change first, refreshes playbooks, skills and hooks, **keeps files you've edited**, and never touches your context or features. In `buildline.json` it only adds the `budgets` and `limits` blocks when they are missing (carrying `review.maxRounds` over into `limits.returns.review`); every other setting, and any block you already have, stays as it is. `init` on a repo that already has Buildline does the same. Other new defaults (`routing`) you add yourself.

## Requirements

Node.js 20.12 or newer, and git. Use any of the agents above. Claude Code adds the most (subagents in clean contexts, `/goal`); the rest work through `AGENTS.md`, the playbooks, their own hooks and skills.

## License

MIT © Julian Oczkowski. Fork changes by its contributors under the same license.
