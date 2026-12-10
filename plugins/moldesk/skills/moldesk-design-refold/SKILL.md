---
name: moldesk-design-refold
description: Redesign the sequence of a protein backbone the user supplies with ProteinMPNN or LigandMPNN, refold the best designs with Boltz-2 and superpose them on the original backbone with US-align, all through the MoleculeDesk `moldesk` CLI. Use when the user wants sequences for their own scaffold, wants to know whether a designed sequence folds back to the intended backbone, or asks for a design-then-fold check of a structure they provide.
---

# Design, refold, compare

Three steps on the user's own backbone: a sequence designer (ProteinMPNN, or LigandMPNN when a ligand or partner chain should constrain the design), Boltz-2 to refold, US-align to measure how close the refold is to the input backbone. The output is a ranked table of computational candidates, nothing more.

## Rules

1. Work on a backbone the user supplies, or a public structure they approve (`moldesk fetch`, or `1UBQ` and `3PTB` as smoke tests). Say where the backbone came from.
2. Ask before each install and each download, and show the sizes the CLI prints.
3. These are computational candidates. Fold recovery in silico is not evidence that a sequence expresses, folds or functions, and nothing here screens a design for safety. Say that in the report, and say it plainly if the user's target or design is biologically sensitive.
4. Keep every design visible, including the ones that refold badly, with their scores.
5. `--param use_msa_server=true` (Boltz-2) sends sequences off the machine. Ask first.

## 1. Prepare

```bash
moldesk --version        # missing: approval, then curl -fsSL https://moleculedesk.com/install.sh | sh
moldesk doctor --json
moldesk list --json
moldesk describe proteinmpnn --json
moldesk describe boltz --json
```

ProteinMPNN and LigandMPNN run on Apple Silicon and Linux x64 with no GPU and a small install; Boltz-2 needs MPS or CUDA and is multi-GB. Install each once, after approval (`moldesk install <model> --json` first, then `--yes`). Use a folder the user chose, e.g. `./moldesk-work/design/`, and keep a `NOTES.md`.

## 2. Check the backbone

```bash
moldesk analyze ./design/scaffold.pdb --json
```

Confirm the chains, their types, the residue counts and any `gaps[]`. A backbone with large gaps will refold into something the comparison cannot interpret; tell the user before spending a Boltz run on it. If the PDB carries a ligand as HETATM records, or a partner chain that should shape the design, use LigandMPNN rather than ProteinMPNN.

## 3. Design sequences

```bash
moldesk run proteinmpnn ./design/scaffold.pdb --param num_seq_per_target=8 --output ./design/seqs --json
```

Parameters: `num_seq_per_target`, `sampling_temp` (a space-separated string such as `"0.1 0.2"`), `seed` (0 = random), `batch_size`, `ca_only`. Output is FASTA under `seqs/*.fa`.

LigandMPNN instead, when the ligand or partner matters:

```bash
moldesk run ligandmpnn ./design/scaffold.pdb --param batch_size=4 --param number_of_batches=2 --output ./design/seqs --json
```

Its total is `batch_size` × `number_of_batches`; parameters are `temperature`, `seed`, `batch_size`, `number_of_batches`.

Read the FASTA: the **first record is the native sequence** — skip it. Each designed record's header carries a score and sequence recovery; lower score is better. Pick the top few (three is a sensible default) and tell the user which, with their scores.

## 4. Refold each pick

One YAML per design:

```yaml
version: 1
sequences:
  - protein:
      id: A
      sequence: <designed sequence>
      msa: empty
```

```bash
moldesk run boltz ./design/refold/design1.yaml --output ./design/refold/design1 --json
```

Run one first, report the measured time, and get the user's agreement before refolding the rest. Record `confidence_score`, `ptm` and `complex_plddt` from the `id: "confidence"` output; the structure is `id: "structures"`. Boltz embeds ModelCIF pLDDT, so `moldesk analyze <refold.cif> --json` reports the prediction's own confidence.

A multi-chain scaffold needs one `protein:` entry per designed chain with the ids the designer used. Keep chain ids consistent with the input backbone so the comparison in step 5 matches like with like.

## 5. Compare each refold with the original backbone

```bash
moldesk install usalign --json        # always stops without --yes, whatever its size
moldesk install usalign --yes --json  # after approval
moldesk compare ./design/refold/design1/<model>.cif ./design/scaffold.pdb \
  --chain-a A --chain-b A --report ./design/refold/design1/overlay.html --json
```

The refold is A, the original backbone is the reference B. Record `tmScore.normalizedByB`, `rmsd`, `alignedLength` and `sequenceIdentity` (which will be low by design — that is the point). Use `--multimer` for a multi-chain scaffold. Each `--report` path must not exist.

Where a refold deviates, read `result.mapping[]` for the worst run of consecutive distances and `moldesk inspect` that range on the backbone to say what region it is.

## 6. Report

One table per design: design id, designer score, sequence recovery, refold pLDDT and `ptm`, TM-score and RMSD against the backbone, overlay path. Order by TM-score, keep the poor ones in the table, and list any design whose run failed with its exit code.

Close with: the commands and parameters, the run directories and `--output` folders, whether an MSA was used, and the limits — sequence recovery and in-silico refolding are weak evidence, Boltz-2 and the designers share training data biases, and no design here has been tested in a lab or screened for safety.
