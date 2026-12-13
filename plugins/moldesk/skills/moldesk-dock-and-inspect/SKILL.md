---
name: moldesk-dock-and-inspect
description: Blind-dock a small molecule into a protein structure with DiffDock-L through the MoleculeDesk `moldesk` CLI, then read the ranked poses, list the residues lining each pose and view the complex offline. Use when the user wants to dock a ligand (SMILES, .sdf or .mol2) into a .pdb structure, asks where a molecule binds, wants ranked poses with confidence, or asks what a docking pose contacts. DiffDock-L needs Linux + NVIDIA CUDA.
---

# Dock a ligand, then look at the pose

DiffDock-L samples poses and scores them with a **confidence**, not an affinity. This skill docks, ranks, and then uses the structure commands to say what each pose sits against.

## Rules

1. Linux x64 + NVIDIA CUDA only. No macOS, no CPU path. Check before promising anything, and do not try to work around `RUNTIME_PLATFORM_UNSUPPORTED`.
2. Ask before the install (about 10 minutes) and before any download.
3. Confidence is not affinity. Never present a pose score as binding strength. For predicted affinity, use Boltz-2 (the `moldesk-ligand-affinity` skill).
4. Use the user's files or a structure they approved; say where the protein and the ligand came from.

## 1. Check the machine

```bash
moldesk --version        # missing: approval, then curl -fsSL https://moleculedesk.com/install.sh | sh
moldesk doctor --json    # nvidia must be present
moldesk list --json      # diffdock must be compatible
moldesk describe diffdock --json
```

On a Mac, stop here: explain that DiffDock-L needs CUDA, and offer Boltz-2 co-folding with an affinity property locally (`moldesk-ligand-affinity`) or a Linux GPU machine. On a rented GPU box, install MoleculeDesk onto the large disk with `MOLDESK_HOME` and export it for every command.

Install once, after approval:

```bash
moldesk install diffdock --json        # plan plus size estimates
moldesk install diffdock --yes --json  # after the user agrees
```

## 2. Prepare the protein

DiffDock-L needs a `.pdb` structure, not a sequence. Either the user's file, a public structure they approve, or a Boltz-2 prediction converted to PDB.

```bash
moldesk fetch pdb:3PTB --format pdb --output ./dock --json
moldesk analyze ./dock/3PTB.pdb --json
```

Check from `analyze`: which chains are protein, whether a ligand is already bound (it stays in the file unless the user strips it, which changes the result), and the `gaps[]`. Tell the user what is in the file before docking into it.

## 3. Write the job

```json
{
  "jobName": "trypsin-benzamidine",
  "proteinPath": "3PTB.pdb",
  "ligand": { "smiles": "NC(=N)c1ccccc1" }
}
```

`ligand` takes exactly one of `smiles` or `path` (a `.sdf`/`.mol2` relative to the job file). `jobName` is optional and allows letters, digits, `.`, `_`, `-`. Put the job JSON next to the protein, and say which SMILES or ligand file it points at.

## 4. Dock

```bash
moldesk run diffdock ./dock/job.json --output ./dock/results --json
```

Parameters: `samples_per_complex` (default 10), `inference_steps` (20), `batch_size` (10). A job takes roughly a minute on an A40; raise `samples_per_complex` only with the user's agreement, and say that it increases the run time proportionally.

Outputs: the top pose (`.sdf`), all ranked poses (`.sdf`) and `poses_summary.json` (rank, confidence, atom count), plus the HTML report. Exit `7` is a failed run, `5` not installed, `4` unsupported here.

## 5. Read and inspect the poses

Report from `poses_summary.json`: rank, confidence, and how tightly the top poses cluster — several poses in one site is a different story from poses scattered over the surface, and worth saying.

To describe the site, build a complex file of the protein plus the chosen pose (or use the complex the run wrote, if it did), then:

```bash
moldesk analyze ./dock/results/complex.pdb --json                    # confirm the ligand chain id
moldesk inspect ./dock/results/complex.pdb B --radius 5 --json       # protein residues lining the pose
moldesk view ./dock/results/complex.pdb --highlight B --open
```

Use the chain ids `analyze` reported; `SELECTOR_NO_MATCH` lists what exists in `details.available`, so pick from that list. The neighbours come back with the closest atom pair and its distance — that is the contact list to report. If the structure already held a native ligand, compare where the predicted pose sits relative to it and say whether they agree.

## 6. Report

Give the ranked poses with their confidences, the residues lining the top pose, the pose and summary paths, the run directory, the report path and how to open it, the parameters used, and the two limits: DiffDock-L scores poses rather than affinity, and a pose is a hypothesis to test, not a measured binding mode.
