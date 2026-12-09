---
name: moldesk-machine-check
description: Report which molecular AI models this machine can run, and what installing one costs in download size, disk and time, using the MoleculeDesk `moldesk` CLI. Use when the user asks whether their Mac, Linux box or GPU server can run Boltz-2, OpenDDE, DiffDock-L, BindCraft2, RFD4-Proteina, ProteinMPNN or LigandMPNN, what a model's parameters are, why a model is unsupported, or what to install first.
---

# Machine check for molecular AI models

Answer "what can I run here, and what will it cost me to install?" with facts from the CLI, never from memory. This skill reads the machine; it does not install models and does not run inference.

## 1. Make sure the CLI is there

```bash
moldesk --version
```

If the command is missing, tell the user the installer downloads and runs a script from moleculedesk.com, get a yes, then:

```bash
curl -fsSL https://moleculedesk.com/install.sh | sh
```

The command works in new shells only; in this one use `~/.moldesk/bin/moldesk`. On a rented GPU box whose home directory is small, install onto the big disk instead: `curl -fsSL https://moleculedesk.com/install.sh | MOLDESK_HOME=/workspace/.moldesk sh`, then export `MOLDESK_HOME` and `PATH` for every later command. Windows is not supported natively; use WSL2.

## 2. Read the hardware

```bash
moldesk doctor --json
```

Keys: `platform`, `arch`, `cpu`, `memory`, `disk`, `appleSilicon`, `hostPython`, `docker`, `nvidia`, plus `tools.ipsae`. Quote the real numbers. Do not infer CUDA from a GPU name.

## 3. Read the model matrix

```bash
moldesk list --json
```

Each entry has `manifest` (category, status `available|beta|planned`) and `compatibility` (`status`, `selectedRuntime`, `reasons[]` with `code`, `message`, `remediation`). A `*` in the text output means installed. Report per model: name, status, compatible or not, and when not, the reason's own message and remediation.

## 4. Price the install the user cares about

```bash
moldesk describe boltz --json
```

`describe` gives `parameters[]` (the exact `--param` names with types, ranges and `defaultsByPlatform`), `input.formats`, `outputs[]`, `runtimes[]`, `hardware`, `assets[]`, `license`, `cloud` (availability, minimum VRAM/RAM), `compatibility` and a one-line `verdict` for this machine. Use it instead of guessing parameters or sizes.

For the download and disk estimate, run the install **without** `--yes` and without approval:

```bash
moldesk install boltz --json
```

With no terminal this stops at `status: "confirmation-required"` and prints `estimatedDownloadBytes` and `estimatedDiskBytes` for large, unknown-size or destructive installs. Show those numbers to the user. Pass `--yes` only after they say yes, and only when installing is what they asked for.

## 5. Answer

Give the user a short table: model, what it is for, runs here or not, and the install cost. Then one recommendation of what to install first for their stated goal.

Typical shape of the answer:

- Apple Silicon: Boltz-2, OpenDDE, ProteinMPNN, LigandMPNN run; DiffDock-L, BindCraft2 and RFD4-Proteina need Linux + NVIDIA.
- Linux x64 + NVIDIA CUDA: everything `available` runs, subject to VRAM, RAM and disk in `doctor`.
- Verify each of those against `moldesk list --json` on the actual machine before saying it; the registry is the authority, not this list.

If a model is unsupported, offer the alternative from `reasons[].remediation`, or a cloud GPU as an option the user would have to pay for. Do not work around `RUNTIME_PLATFORM_UNSUPPORTED`, and do not pip-install a model by hand.
