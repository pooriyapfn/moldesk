---
name: moldesk-ligand-affinity
description: Predict protein-ligand complex structures and binding affinity for a set of small molecules with Boltz-2 through the MoleculeDesk `moldesk` CLI, then rank them and inspect the predicted contacts. Use when the user has a protein sequence or structure plus one or more ligand SMILES and asks for a predicted complex, a predicted affinity or binder probability, a ranked comparison of candidate ligands, or which residues contact the ligand.
---

# Protein-ligand complex and affinity

Boltz-2 predicts the complex and, when asked, an affinity value and a binder probability. This skill runs one YAML per ligand and ranks the results. Predicted affinity is not a measurement; say so in every report.

## Rules

1. Ask before installing (Boltz-2 is a multi-GB install) and before any network step. Show the numbers the CLI prints.
2. `--param use_msa_server=true` sends the protein sequence to a public MSA server. Ask first; proprietary sequences may be off limits.
3. Do not invent inputs. Use the user's sequence and SMILES, a structure they fetched, or `examples/boltz/` from the repository, and say where each came from.
4. Report the affinity and binder probability as predictions, with the structure's confidence beside them, and state that experimental assays are required.

## 1. Prepare

```bash
moldesk --version        # missing: approval, then curl -fsSL https://moleculedesk.com/install.sh | sh
moldesk doctor --json
moldesk list --json      # boltz must be compatible: Apple Silicon (MPS) or Linux + NVIDIA
moldesk describe boltz --json   # the exact --param names, ranges and platform defaults
```

Install once, after approval:

```bash
moldesk install boltz --json        # prints the plan and size estimates
moldesk install boltz --yes --json  # after the user agrees
```

Work in a folder the user chose, e.g. `./moldesk-work/ligands/`, with a short `NOTES.md` of what you ran.

## 2. Get the protein sequence

From the user, or from a structure with their agreement:

```bash
moldesk fetch pdb:1M17 --output ./ligands --json
moldesk analyze ./ligands/1M17.cif --json      # use the chain's fullSequence
```

`fullSequence` includes residues with no coordinates; `sequence` does not. Use `fullSequence` for prediction unless the user wants only the modelled part, and say which you used.

## 3. One YAML per ligand

```yaml
version: 1
sequences:
  - protein:
      id: A
      sequence: <PROTEIN SEQUENCE>
      msa: empty
  - ligand:
      id: B
      smiles: 'CC(=O)Oc1ccccc1C(=O)O'
properties:
  - affinity:
      binder: B
```

Every protein chain needs `msa: empty` (offline, single-sequence, lower accuracy) or an MSA. The `affinity` property names the ligand chain. Write `./ligands/<name>.yaml` per candidate, with the ligand name in the file name, and tell the user which SMILES went into which file.

## 4. Run, one at a time

```bash
moldesk run boltz ./ligands/aspirin.yaml --output ./ligands/results/aspirin --json
```

Useful parameters (confirm against `describe`): `diffusion_samples`, `sampling_steps`, `recycling_steps`, `seed`, `accelerator`. Start with one ligand and the defaults to measure the time per run, tell the user that timing, and get their agreement before running the rest of the set.

From `--json`: `status`, `record.outputs[]` (`id: "structures"`, `"confidence"`, `"affinity"`), `record.artifacts[]` (the HTML report) and `command.cwd` (the run directory under `~/.moldesk/runs/`). Exit `7` is a failed run, `5` not installed, `4` unsupported here.

A failed ligand is a result: keep it in the table with its error, do not silently drop it.

## 5. Rank and inspect

Build one table across the set: ligand, SMILES, predicted affinity, binder probability, `confidence_score`, `ptm`/`iptm`, structure path, report path. Rank by the affinity field Boltz reports, and show the confidence next to it so a confident-looking number from a low-confidence complex is visible as such.

Then look at the best complexes:

```bash
moldesk analyze ./ligands/results/aspirin/<model>.cif --json          # chains: protein + ligand
moldesk inspect ./ligands/results/aspirin/<model>.cif B --radius 5 --json
moldesk view ./ligands/results/aspirin/<model>.cif --highlight B --open
```

`inspect` on the ligand chain lists the protein residues within the radius with their closest atom pairs — the predicted contacts. Use the chain ids `analyze` reported.

If the user has the experimental complex, superpose it: see the `moldesk-fold-check` skill (`moldesk install usalign`, then `moldesk compare`).

## 6. Report

Give the ranked table, the caveats (single-sequence mode if used, the confidence of each complex, that affinity is predicted and not measured and that ranking a congeneric series computationally does not replace an assay), the commands and parameters, the run directories, and the report paths with how to open them.

For blind docking of a ligand into a structure instead of co-folding, Boltz-2 is not the tool — use the `moldesk-dock-and-inspect` skill (DiffDock-L, Linux + NVIDIA only).
