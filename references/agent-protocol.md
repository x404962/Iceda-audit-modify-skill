# Agent Protocol — Model-Agnostic Compatibility Contract

本文件是 `jlc-eda-live` 的跨模型 / 跨 Agent 契约（英文为主，中英混排）。目标：**任意大模型或 Agent 框架**（TRAE、Claude Code、Codex、Cursor、Gemini CLI、opencode、自研 Agent 等）只要具备“执行 shell 命令 + 读写文件”能力，就能按同一套结构化契约使用本技能，而不依赖特定供应商的工具协议或提示词格式。

Canonical behavior remains [SKILL.md](../SKILL.md); this file defines the *machine-facing* handoff so that models do not need to infer loop control from prose.

---

## 1. Loading surfaces

| Surface | File | Consumers |
| --- | --- | --- |
| Agent Skills (SKILL.md + YAML frontmatter) | `SKILL.md` | TRAE, Claude Code, opencode, and any client implementing the Agent Skills convention |
| Generic agent instructions | `AGENTS.md` (repo root) | Codex CLI, Cursor, opencode, Gemini CLI (pointed to it), custom agents |
| Machine-readable manifest | `node scripts/run.js --capabilities` | Any model/agent, especially context-limited or non-Chinese models |
| Human docs | `README.md` | Engineers installing or reviewing the skill |

The only executable entrypoint is `scripts/run.js`. No other script is required to drive a workflow.

---

## 2. Discovery: `--capabilities`

```bash
node scripts/run.js --capabilities
```

Offline, needs no project and no EDA CLI, exits `0`. Output schema: `jlc-eda-live/capabilities/1`.

Top-level keys:

| Key | Meaning |
| --- | --- |
| `protocol` | Skill format, canonical docs, model-agnostic flag |
| `invocation` | Command shape, flag syntax, default mode, self-description commands |
| `runtime` | Node >= 18, external EDA CLI + env vars, supported platforms |
| `modes[]` | `inspect` / `preflight` / `modify` / `apply` with `mutatesProject` |
| `flags[]` | Every accepted flag: `name`, `kind`, `values` / `min` / `max`, `default`, `env`, bilingual `description`. Same source as the runtime `RUN_FLAGS` whitelist. |
| `exitCodes` | `0` success, `1` runtime/audit/apply failure, `2` usage error |
| `artifacts` | Default run dir and per-file schema names |
| `nextSteps` | Structure and semantics of `result.json.nextSteps` |
| `authorization` | `defaultSafe`, `requiresExplicitUserAuthorization`, `never` |
| `workflows[]` | Ready-made command templates per intent |
| `decisionPoints[]` | The finite set of places where a model must choose, with evidence paths |

Any agent should treat this manifest as the source of truth for flags and defaults instead of guessing.

---

## 3. Run outputs

Each run writes to a fixed directory (`--out <dir>`, otherwise `<os.tmpdir>/jlc-eda-live/runs/<projectName>/<mode>/`):

- `report.md` — evidence-backed Markdown report (human-facing).
- `result.json` — schema `jlc-eda-live/run/1`: `ok`, `mode`, `stage`, `failures[]`, `artifacts`, `summaries`, `readback`, `flagAdjustments[]` (explicit flags/env values that were conservatively normalized/clamped), **`nextSteps`**.
- Stage JSONs: `before-snapshot.json`, `before-audit.json`, `plan.json`, `layout-manifest.json`, `pcb-layout-suggestion.json`, `bom-quote.json`, `apply-result.json`, `after-snapshot.json`, `after-audit.json`, `readback.json`, `preflight.json`, `before-fingerprint.json`, `after-fingerprint.json`.

The same `nextSteps` array is mirrored in the stdout summary JSON printed by `run.js`.

---

## 4. `result.json.nextSteps` contract

`nextSteps` is an array. **`[]` means there is no scripted continuation left** — review `report.md` and summarize to the user.

Common fields on every step:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Stable identifier for the continuation task |
| `kind` | enum | `failure`, `model-decision`, `rerun`, `explicit-authorization`, `suggestion` |
| `requiresUserAuthorization` | boolean | If `true`, do NOT execute until the user explicitly asks/authorizes |
| `requiresModelDecision` | boolean | If `true`, the model must choose using the structured evidence in the step |
| `instruction` | string | What to do, in plain language |
| `command` | string? | Ready-to-run command when applicable |
| `reportPath` | string? | Attached when a report exists |

### Step kinds

| id | kind | Trigger | What the agent does |
| --- | --- | --- | --- |
| `resolve-failure` | `failure` | Any failure (`ok=false`) | Read `stage`, `message`, `report.md`; fix cause; retry. Never bypass gates. |
| `title-block-convention-selection` | `model-decision` | A schematic page's `titleBlockGeometry.status` is `manual`/`blocked` and in-page candidates exist | Inspect `pages[].candidates[]` (convention, box, deviation), pick ONE in-page convention, rerun with `--title-block-model-convention <convention>`. Script re-validates bounds/fingerprint/template/placement. |
| `continue-silk-iteration` | `rerun` | `plan.skipped` has `silk-residual-deferred-next-run` | Run `command` unchanged; repeat until `deferredCount` disappears. Each round uses a fresh snapshot; default 1 move/run with DRC=0 gate. |
| `dense-layout-decision` | `model-decision` (also requires user authorization) | `plan.skipped` has `silk-residual-dense-layout` | Read `layout-manifest.json`, write `jlc-eda-live/pcb-layout-plan/v1`, rerun with `--pcb-layout-plan <file>`; or ask user to authorize `--pcb-relayout native`; or accept documented residual. |
| `copper-pour-enable` | `explicit-authorization` | `plan.copperPourAdvice.mode=advise` and `ready=true` | Only after user authorization run `command` (`--pcb-copper-pour on ...`). |
| `routing-optimize-enable` | `explicit-authorization` | `plan.routingBeautify.mode=advise` and `candidateCount>0` | Only after user authorization run `command` (`--pcb-routing-optimize auto`). |
| `layout-optimize-enable` | `explicit-authorization` | `plan.pcbLayoutAdvice.mode=advise` and `suggestionCount>0` (includes `kind:'rotation'` 180° simplification advice) | Only after user authorization use `--pcb-layout-optimize auto|on`, or feed `pcb-layout-suggestion.json` via `--pcb-layout-plan`. |
| `board-fit-enable` | `explicit-authorization` | `plan.boardFitAdvice.mode=advise` and `ready=true` | Only after user authorization run `command` (`--pcb-board-fit auto`); review `newBounds`, `cornerRadius`, `poursToRebuild` and blockers first. |
| `thermal-via-enable` | `explicit-authorization` | `plan.thermalViaAdvice.mode=advise` and `ready=true` | Only after user authorization run `command` (`--pcb-thermal-via auto`); review candidate pads, via grid and `--thermal-vias-per-pad`. |
| `guarded-modify-available` | `suggestion` | `inspect` run with error/warning findings | Only if the user asks to fix, run the guarded modify command. |
| `execute-guarded-modify` | `rerun` | `preflight` run with `preflight.json.readyForRealExecution=true` | Following user intent, run the guarded modify command; safety gates still apply. |

Deterministic fields on decision steps (examples):

- title-block step: `flag`, `values[]`, `pages[{ schematicName, pageName, status, failureReasons, candidates[{ convention, box, deviation }] }]`
- dense-layout step: `manifestPath`, `layoutPlanSchema`, `designators[]`, `options[{ id, requiresUserAuthorization, description, flag? }]`
- advice steps: `flag`, `value`/`values[]`, `candidateCount` / `suggestionCount`, `suggestionPath`

---

## 5. Multi-round loop (pseudocode, model/agent agnostic)

```text
result = run(command)
while result.ok and len(result.nextSteps) > 0:
    step = result.nextSteps[0]
    if step.requiresUserAuthorization and not user_authorized(step):
        stop and ask the user, quoting step.instruction and step.command
    if step.kind == "model-decision" and step.id == "title-block-convention-selection":
        pick = choose_one_candidate(step.pages)         # use box/deviation evidence
        result = run(step.command.replace("<convention>", pick))
    elif step.kind == "model-decision" and step.id == "dense-layout-decision":
        plan = build_pcb_layout_plan(step.manifestPath) # schema jlc-eda-live/pcb-layout-plan/v1
        write(plan); result = run(step.command.replace("<pcb-layout-plan.json>", plan_path))
    elif step.kind == "rerun":
        result = run(step.command)
    else:
        break
summarize(report.md, result)                        # never claim success without readback evidence
```

Guardrails for loops: honor `--silk-moves-per-run`/`--routing-rewrites-per-run`/`--layout-moves-max` limits; never flip advise-only flags without authorization; re-read the report after every round.

Automation-closed-loop notes: `kind:"rerun"` steps (including `continue-silk-iteration`, `continue-routing-optimize`, `continue-layout-optimization`, `continue-designator-align`, `continue-board-fit`) are safe to execute automatically without extra user confirmation; their commands already preserve explicit authorizations and per-run caps. Stop the loop and report evidence when `nextSteps` is empty, a failure occurs, or the previous apply reported `rolledBack=true` (the script suppresses auto-continuation reruns in that case). Only `requiresUserAuthorization=true` or `requiresModelDecision=true` steps pause for caller/user judgment; keep the final summary concise (key changes, gates/readback, residuals, next command).

---

## 6. Authorization matrix

| Action | Default | Requires explicit user authorization |
| --- | --- | --- |
| `--mode inspect` | read-only | no |
| `--mode preflight` | read-only | no |
| `--mode modify` (default flags) | guarded modify, high-impact optimizations stay `advise` | only if the user asked read-only |
| `--pcb-copper-pour on` | `advise` | **yes** |
| `--pcb-routing-optimize auto` | `advise` | **yes** |
| `--pcb-layout-optimize auto\|on` | `advise` | **yes** |
| `--routing-acute-allowance N` (N>0) | `0` | **yes** (放宽重布锐角门禁为基线+N；仅在用户明确要求放宽锐角限制时使用，写入动作参数/回读证据，DRC=0 与回滚不放宽) |
| `--pcb-board-fit auto` | `advise` | **yes** |
| `--pcb-thermal-via auto` | `advise` | **yes** |
| `--pcb-relayout native` | `auto` (提示) | **yes** |
| `--pcb-layout-plan <file>` / `--sch-layout-plan <file>` | off | **yes** |
| BOM recommendations (`bom-quote.json`) | advice-only | **yes** to apply anywhere (never auto-edit BOM) |

Never rules: no mutation without live baseline + backup; no prefilled primitive IDs/coords/attributes; no threshold tampering to fake zero collisions; `manual`/`unknown`/`blocked` are not pass; legacy static skill output is not evidence.

---

## 7. Structured handoff schemas

| Schema | Producer | Consumer |
| --- | --- | --- |
| `jlc-eda-live/capabilities/1` | `run.js --capabilities` | any model/agent |
| `jlc-eda-live/run/1` | `result.json` / stdout summary | any model/agent (`nextSteps`) |
| `jlc-eda-live/snapshot/1` | `before-snapshot.json`, `after-snapshot.json` | audits, title-block candidate evidence |
| `jlc-eda-live/audit/1` | `before-audit.json`, `after-audit.json` | reports, planning |
| `jlc-eda-live/plan/1` | `plan.json` | `--mode apply --plan ... --baseline ...` |
| `jlc-eda-live/layout-manifest/v1` | `layout-manifest.json` | model → `pcb-layout-plan/v1` |
| `jlc-eda-live/pcb-layout-plan/v1` | model output or `pcb-layout-suggestion.json` | `--pcb-layout-plan` |
| `jlc-eda-live/sch-layout-plan/v1` | model output | `--sch-layout-plan` |
| `jlc-eda-live/apply/1` | `apply-result.json` | readback evidence |
| `jlc-eda-live/bom-quote/v1` | `bom-quote.json` | report, engineer review |

All coordinates in PCB handoff files are **mil**; schematic layout uses schematic coordinate units (1 unit = 10 mil, 100 mil grid = 10 units).

---

## 8. Environment & portability

- Node.js >= 18, zero npm dependencies (`package.json` has no `dependencies`).
- EDA CLI lookup: `--cli <path>` → `JLC_EDA_CLI` → `LCEDA_PRO_CLI` → `EASYEDA_PRO_CLI` → common Windows install dirs → `PATH` names (`lceda-pro`, `easyeda-pro`, `easyeda`, `lceda`) → common macOS/Linux locations.
- Shell: commands work unchanged in PowerShell, cmd, bash and sh; quote project paths that contain spaces.
- Before mutating: close the same project in the EDA client if it is open (Source channel / worker contention).
- Exit codes: `0` success, `1` runtime/audit/apply failure, `2` usage error (unknown flag / invalid `--mode`, rejected before any snapshot or modification).

---

## 9. Language guidance for other models

If the calling model is not comfortable with Chinese:

1. Run `node scripts/run.js --capabilities` and use its JSON (English keys, bilingual descriptions).
2. Read `AGENTS.md` for the minimal rules.
3. Use `result.json.nextSteps[].instruction` as the continuation control flow; all required values are in structured fields, not only in `report.md`.
4. `report.md` and `SKILL.md` remain Chinese by design; do not translate safety conclusions into softer claims.
