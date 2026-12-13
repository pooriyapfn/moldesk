---
name: moldesk-fold-check
description: Predict a protein structure with Boltz-2 and check it against an experimental structure with MoleculeDesk — fetch, analyze, predict, superpose with US-align (TM-score, RMSD) and inspect where the two disagree. Use when the user wants to know how well a structure prediction matches a known PDB entry, to validate a predicted model, to compare two structures they already have, or to reproduce a fold-accuracy check end to end.
---

# Fold check: predict, then compare

Two engines in one run: Boltz-2 for the prediction and US-align for the superposition. The question this answers is "does the prediction reproduce the known fold, and where does it not?"

## Rules

1. Ask before each download (`moldesk fetch`), each install (`moldesk install …`) and each long run. Show sizes and rough timings first.
2. `--param use_msa_server=true` sends the sequence to a public MSA server. Tell the user before using it; proprietary sequences may not be allowed to leave the machine.
3. A prediction is a prediction. Report confidence, say single-sequence mode is less accurate, and say that computational agreement is not experimental validation.
4. Never invent scores, residue numbers or timings. Everything comes from `--json` output.

## 1. CLI and machine

```bash
moldesk --version      # missing: approval, then curl -fsSL https://moleculedesk.com/install.sh | sh
moldesk doctor --json
moldesk list --json
```

Boltz-2 needs Apple Silicon (MPS) or Linux x64 + NVIDIA; CPU works but is slow. Confirm it is `compatible` before promising a run. Work in a folder the user picked, e.g. `./moldesk-work/foldcheck/`.

## 2. Reference structure and the sequence to predict

```bash
moldesk fetch pdb:1M17 --output ./foldcheck --json
moldesk analyze ./foldcheck/1M17.cif --json
```

Take the `result.chains[]` entry you want (`type: "protein"`) and read **`fullSequence`**, not `sequence`: `sequence` is only the residues with coordinates, so predicting it would silently splice across a gap. Note `gaps[]` and `unobserved[]` — those residues cannot be compared later. Note ligands and waters in the entry that the prediction will not contain. Prefer a domain over a full-length protein when the user's goal allows it; it is far cheaper.

If the user brought both structures already, skip to step 5.

## 3. Install Boltz-2 once, with approval

```bash
moldesk install boltz --json        # no --yes: prints the plan, estimatedDownloadBytes, estimatedDiskBytes
moldesk install boltz --yes --json  # only after the user agrees to those numbers
```

## 4. Predict

Write the YAML next to the files (one chain shown; `msa: empty` is offline single-sequence mode):

```yaml
version: 1
sequences:
  - protein:
      id: A
      sequence: <fullSequence from step 2>
      msa: empty
```

```bash
moldesk run boltz ./foldcheck/target.yaml --output ./foldcheck/prediction --json
```

In `record.outputs[]`, the structure is `id: "structures"` and the confidence JSON is `id: "confidence"`. Report `confidence_score`, `ptm`, `iptm` and `complex_plddt` from that JSON. Boltz writes ModelCIF pLDDT into the structure, so `moldesk analyze <prediction.cif> --json` reports `confidence` from the file itself. Exit codes: `0` success, `7` run failed, `8` cancelled, `5` not installed, `4` unsupported here. Long runs belong in the background if your environment allows it; tell the user what to expect.

Low confidence: offer a rerun with more `diffusion_samples`, and `--param use_msa_server=true` after explaining that the sequence leaves the machine.

## 5. Superpose

US-align is a one-off build from pinned source (~263 KB, compiled with the user's C++ compiler into `~/.moldesk/tools`). It always stops without `--yes`:

```bash
moldesk install usalign --json        # shows the plan
moldesk install usalign --yes --json  # after approval
```

```bash
moldesk compare ./foldcheck/prediction/<model>.cif ./foldcheck/1M17.cif \
  --chain-a A --chain-b A --report ./foldcheck/overlay.html --json
```

Put the prediction first (A) and the reference second (B). Report `tmScore.normalizedByB` (normalised by the experimental structure), `rmsd` over `alignedLength`, `sequenceIdentity` and `lengths`. A TM-score above roughly 0.5 means the same fold — a rule of thumb, not a verdict. Use `--multimer` for all polymer chains at once, and `--deviation-threshold` to change the 2 Å highlight cut-off. The report overlays both structures, charts per-residue deviation and highlights what is above the threshold; the file must not exist beforehand.

`USALIGN_NOT_INSTALLED` or `USALIGN_DAMAGED`: install or `--reinstall`, with approval. There is no fallback aligner. `COMPILER_NOT_FOUND`: ask the user to install a C++ compiler (`xcode-select --install` on macOS); do not install one yourself. `CHAIN_DEFAULTED` warns that a file had several chains and the first was used — pass the chains explicitly instead.

## 6. Explain the disagreement

`result.mapping[]` holds the aligned pairs in order, each with `distance` in Å after superposition. Find the longest run of consecutive high-distance pairs, read the reference residue numbers from `mapping[].b.authSeqId`, then:

```bash
moldesk inspect ./foldcheck/1M17.cif A:<first>-<last> --radius 5 --json
moldesk view ./foldcheck/1M17.cif --highlight A:<first>-<last> --open
```

Say what sits around that region (loop near a gap, ligand-binding site, crystal contact) from the neighbours the CLI lists, and check whether the region overlaps the `gaps[]`/`unobserved[]` from step 2 — deviation at a modelled-versus-missing boundary is an artefact, not an error of the prediction.

## 7. Report

One table: TM-score, RMSD, aligned length, sequence identity, prediction pLDDT and Boltz's own confidence. Then the commands and parameters used, the run directory and `--output` folder, the overlay path and how to open it, whether an MSA was used, and the plain statement that a prediction matching a crystal structure computationally is still not experimental validation.

The repository ships this flow as a script: `examples/egfr-end-to-end/` (EGFR kinase domain, `pdb:1M17`).
