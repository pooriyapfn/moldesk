---
name: moldesk-structure-report
description: Fetch a structure from the PDB, AlphaFold DB or UniProt and produce a written report plus an offline 3D view of it with the MoleculeDesk `moldesk` CLI — chains, sequences, missing residues, secondary structure, geometry, pLDDT, and the residues around a site of interest. Use when the user gives a PDB id, accession or a .pdb/.cif file and asks what is in it, what its chains or sequences are, which residues line a pocket or interface, or to look at it in 3D.
---

# Structure report

Turn a structure id or file into an honest written summary and one HTML file the user can open offline. No model inference, no GPU, no install beyond the CLI.

## 1. CLI present?

```bash
moldesk --version
```

Missing: say that the installer downloads and runs a script from moleculedesk.com, get a yes, then `curl -fsSL https://moleculedesk.com/install.sh | sh`. New shells get `moldesk`; in this one use `~/.moldesk/bin/moldesk`.

Work in a folder the user chose, for example `./moldesk-work/<task>/`.

## 2. Get the file

If the user gave a file, use it. If they gave an id, say what will be downloaded and from where, get a yes, then:

```bash
moldesk fetch pdb:1M17 --output ./work --json       # RCSB, CC0
moldesk fetch afdb:P00533 --output ./work --json    # AlphaFold DB model, CC BY 4.0
moldesk fetch uniprot:P00533 --output ./work --json # sequence FASTA, CC BY 4.0
```

Use `result.files[].path`. Tell the user `result.provenance.license`, and that AlphaFold DB and UniProt material must be attributed if they publish it. There is no search: `FETCH_NOT_FOUND` means the id is wrong, so ask instead of guessing. The cache lives in `~/.moldesk/cache/fetch`; `--refresh` downloads again.

## 3. Analyze

```bash
moldesk analyze ./work/1M17.cif --json
```

Report, from `result`:

- every chain's `authId`, `type` (`protein|dna|rna|ligand|water|other`) and `residueCount`;
- `sequence` (residues that have coordinates) versus `fullSequence` (the complete entity sequence). Use `fullSequence` whenever the sequence will be predicted or searched;
- `gaps[]` and `unobserved[]`: residues the experiment did not see. Say so rather than hiding them;
- `secondaryStructure` fractions and `secondaryStructure.source` (`file` or `computed`);
- `geometry`: centre of mass, radius of gyration, bounding box in Å;
- `confidence`. It is `null` with a `NO_CONFIDENCE_SOURCE` warning unless the file carries ModelCIF pLDDT, is a MoleculeDesk Boltz output, or the user states the B-factor column is pLDDT (`--bfactor-is-plddt`). Never pass that flag for an experimental structure, and never call an experimental B-factor a confidence score.

Quote every entry of `warnings[]` to the user, including `PREDICTED_STRUCTURE` on AlphaFold files.

Need the sequences as a file: `moldesk analyze ./work/1M17.cif --fasta ./work/1M17.fasta`. It never overwrites. To check a FASTA the user brought: `moldesk analyze --validate-fasta ./work/mine.fasta --json`.

## 4. Zoom in on the site they care about

```bash
moldesk inspect ./work/1M17.cif A:40-60 --radius 5 --json
```

Selectors use author ids: `A`, `A:45`, `A:40-60`, `A:52A` (an insertion code is exact). Add `--label` only when reading label ids. Each residue comes back with both id sets, secondary structure, pLDDT if known, heavy-atom count and `neighbors[]` (other residues with a heavy atom inside `--radius`, default 5 Å, at most 30) with the closest atom pair and its distance. Waters are never selected or listed.

`SELECTOR_NO_MATCH` exits 2 and lists what exists in `details.available`. Pick from that list; never invent residue numbers.

Use the chain and residue ids that step 3 reported, not ids from memory of the entry.

## 5. Show it

```bash
moldesk view ./work/1M17.cif --highlight A:40-60 --color '#ff5500' --open
moldesk view ./work/model.cif --color-by plddt --open     # needs a known pLDDT source
```

One self-contained HTML file (Mol*) that works with no network. `--highlight` repeats, `--color` takes one colour for all highlights or one per highlight, and `--output` must not exist. `--color-by plddt` fails with `PLDDT_UNAVAILABLE` when the file has no known pLDDT source; offer a ModelCIF or a MoleculeDesk Boltz structure instead. For a scripted scene use `--scene scene.json` on its own.

Tell the user the path and how to open it: `open <file>` on macOS, `xdg-open` on Linux.

## 6. Report

Lead with what the structure is and what it contains, then the caveats: unobserved residues, whether it is experimental or predicted, the licence, and every warning the CLI raised. Give the commands you ran and the paths you wrote, so the user can repeat them.
