# jlc-eda-live — Model-Agnostic Agent Entry

This directory is a portable skill for **live inspection, rule audit, and guarded modification** of JLCPCB / EasyEDA Pro `.eprj3` schematic + PCB projects through the local JLCEDA Pro CLI. It is not tied to any LLM vendor, IDE, or agent tool protocol: any model that can run shell commands and read/write files can drive it.

## Canonical sources

- `SKILL.md` — full behavior contract (Chinese; loaded by Agent Skills capable clients such as TRAE, Claude Code, opencode).
- `node scripts/run.js --capabilities` — machine-readable manifest (JSON; English keys, bilingual descriptions): modes, flags with types/defaults/env, exit codes, artifacts, workflows, decision points, authorization matrix, `nextSteps` contract. Offline, exits 0, no project needed.
- `references/agent-protocol.md` — handoff / continuation protocol for non-Chinese and weaker models.
- `README.md` — install and usage.

## Minimum workflow for any model / agent

1. **Discover**: `node scripts/run.js --capabilities` (no EDA CLI required).
2. **Inspect**: `node scripts/run.js "<project>.eprj3" --mode inspect` → read `report.md` and `result.json`.
3. **Respect user intent**: only mutate when the user asked to modify; never escalate a read-only request into `--mode modify`.
4. **Continue deterministically**: execute `result.json.nextSteps[].command` / `.instruction` in order. `nextSteps: []` means done — summarize `report.md` to the user.
   - `kind=failure`: read `stage` / `message` / `report.md`, fix the cause, retry.
   - `kind=model-decision`: use the structured evidence inside the step (e.g. `pages[].candidates` for `--title-block-model-convention`, or `layout-manifest.json` → `jlc-eda-live/pcb-layout-plan/v1` → `--pcb-layout-plan`). The script still hard-validates the model's choice.
   - `kind=rerun`: run the provided command unchanged (e.g. next silk-collision iteration on a fresh snapshot).
   - `kind=explicit-authorization`: contains a flag/value that may only be used after the user explicitly requested or authorized that action.
5. **Explicit authorization required** for: `--pcb-copper-pour on`, `--pcb-routing-optimize auto`, `--pcb-layout-optimize auto|on` (both reserve a minimum share for interference-driven moves and select at most the per-run move cap within the shared suggestion budget; auto considers 180-degree rotation simplification for symmetric 2-pin components on non-pour nets plus interference-driven moves, while on selects from the full suggestion pool under the same rule, then stages batches so rotation-only moves are applied first via local reroute and translations keep affected copper lines within the local-reroute share <=60% of total lines, deferring the rest to the next round via `pcb-layout-deferred`), `--pcb-relayout native`, `--pcb-layout-plan <file>`, `--sch-layout-plan <file>`, `--pcb-board-fit auto`, `--pcb-thermal-via auto`, `--routing-acute-allowance N` when N>0 (relaxes the reroute acute-corner gate; default 0), and `--mode modify` when the user only asked for inspection.
6. **Read-only PCB structure checks**: snapshots parse `pcb/*.epcb2` into `pcb.structure`; rule `pcb_structure_stackup` reports actual copper layer count, stackup/via/manufacturing rules and explicit `missingParams`, adapting checks to the real layer count (never apply 2-layer rules to multilayer boards). It never modifies layer count, stackup, copper/dielectric thickness, impedance or current ratings; unresolved SI/PI/EMI/thermal items stay `manual` / `not_applicable` and must not be reported as verified.
7. **Never**: modify without real-time baseline re-validation and backup; prefill primitive IDs / coordinates / attributes without a live snapshot; change thresholds to fake zero collisions; treat `manual`/`unknown`/`blocked` as pass; edit the BOM automatically from BOM advice; treat legacy static skill results as evidence; claim success without fresh-session readback; claim DRC pass means SI/PI/EMI/thermal verification.

## Environment

- Node.js >= 18 (no third-party npm dependencies).
- JLCEDA Pro CLI installed; set `JLC_EDA_CLI` (also accepts `LCEDA_PRO_CLI` / `EASYEDA_PRO_CLI`) or pass `--cli <path-to-lceda-pro>`.
- Windows / macOS / Linux; commands work in PowerShell, cmd, bash, sh.
- Close the EDA client if it has the same project open before running mutating modes.

## Tests

```bash
npm test        # node test/test-title-block-geometry.cjs
npm run smoke   # node scripts/run.js --help
```
