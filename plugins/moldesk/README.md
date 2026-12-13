# MoleculeDesk agent plugin

Seven skills, packaged for both Claude Code and Codex.

`moldesk` is the hub skill: it teaches a coding agent to install the `moldesk` CLI, check hardware compatibility, prepare inputs, run models, handle cloud runs with explicit cost approval, and fetch, analyze, inspect, highlight and compare protein structures. Its references hold the full CLI, model and cloud documentation.

The other six are task skills, one job each, that trigger on narrower requests and lean on the hub skill for detail:

| Skill | Job | Engines |
| --- | --- | --- |
| `moldesk-machine-check` | What can this machine run, and what an install costs | none (`doctor`, `list`, `describe`) |
| `moldesk-structure-report` | Fetch or read a structure: chains, sequences, sites, offline 3D report | none (`fetch`, `analyze`, `inspect`, `view`) |
| `moldesk-fold-check` | Predict a structure, then superpose it on an experimental one | Boltz-2 + US-align |
| `moldesk-ligand-affinity` | Complexes and predicted affinity across a ligand set, ranked | Boltz-2 |
| `moldesk-design-refold` | Sequence design, refold, compare with the input backbone | ProteinMPNN/LigandMPNN + Boltz-2 + US-align |
| `moldesk-dock-and-inspect` | Blind docking, then the residues lining each pose | DiffDock-L |

## Install

Claude Code:

```bash
claude plugin install moldesk --marketplace pooriyapfn/moldesk
```

On Claude Code older than 2.1.275: `claude plugin marketplace add pooriyapfn/moldesk`, then `claude plugin install moldesk@moldesk`.

Codex:

```bash
codex plugin marketplace add pooriyapfn/moldesk
```

Then enter `/plugins` in Codex and install `moldesk`.

Manual (any agent that reads `SKILL.md` folders): copy `skills/moldesk` into `~/.claude/skills/` (Claude Code) or `~/.agents/skills/` (Codex).

## Layout

```
plugins/moldesk/
  .claude-plugin/plugin.json   Claude Code plugin manifest
  .codex-plugin/plugin.json    Codex plugin manifest
  skills/moldesk/
    SKILL.md                   hub entry point: rules, core workflow, model picker, task-skill index
    agents/openai.yaml         Codex UI metadata
    references/                loaded on demand
      install.md               installer, MOLDESK_HOME, update, removal
      cli.md                   commands, flags, --json fields, exit codes (every CLI command must appear here)
      compatibility.md         doctor/list, platform matrix, alternatives
      models.md                inputs, params, examples for each model
      workflows.md             multi-step recipes, including fetch -> analyze -> predict -> compare
      cloud-runpod.md          quote, approval, cleanup (Boltz-2, ProteinMPNN, DiffDock-L, OpenDDE)
  skills/moldesk-machine-check/SKILL.md
  skills/moldesk-structure-report/SKILL.md
  skills/moldesk-fold-check/SKILL.md
  skills/moldesk-ligand-affinity/SKILL.md
  skills/moldesk-design-refold/SKILL.md
  skills/moldesk-dock-and-inspect/SKILL.md
```

Each task skill is a single `SKILL.md` with no references of its own, so it stays cheap to load. Keep the safety rules in them aligned with the hub skill's ground rules: ask before installs and downloads, never spend money or handle API keys, say when data leaves the machine, and report predictions as predictions.

Marketplace catalogs live at the repository root: `.claude-plugin/marketplace.json` (Claude Code) and `.agents/plugins/marketplace.json` (Codex).

## Maintaining

The skill describes real CLI behavior. When a change affects it, update the skill in the same pull request:

- a command, flag, `--json` field, or exit code changes → `references/cli.md`;
- a model is added, promoted, or changes platforms, inputs, or params → `SKILL.md` model table, `references/models.md`, `references/compatibility.md`;
- cloud execution is enabled for a model → `references/cloud-runpod.md` ("Current status").

Bump `version` in both `plugin.json` files when the skill changes, so installed copies update. Validate with:

```bash
claude plugin validate .
pnpm build && node scripts/check-skill-commands.mjs   # from the repository root
```

`scripts/check-skill-commands.mjs` reads every `moldesk` command and `--flag` in every skill's Markdown and checks it against the built CLI's `--help` (including subcommands), and requires the hub skill's `references/cli.md` to mention every CLI command. Task skills are checked for commands and flags only. CI runs it, so a renamed flag or a new command fails the build until the skill is updated.
