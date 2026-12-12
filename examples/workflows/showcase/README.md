# MoleculeDesk workflow showcases

The five numbered YAML entry points use the `moldesk.ai/v1alpha2` workflow language. Bind local input files explicitly when planning. Review each plan with `moldesk workflow approve <plan-id>` in a terminal, pass the returned ID to `moldesk workflow run <approval-id>`, and use `moldesk workflow artifacts <run-id> --json` to identify verified outputs.

| Workflow | Input | Handoff and outputs |
| --- | --- | --- |
| [01 Structure to FASTA](01-structure-to-fasta.yaml) | `structure`, a local PDB or mmCIF | Imports the structure, analyzes its chains and coordinate coverage, extracts FASTA, and validates the FASTA. |
| [02 Predict a fold](02-predict-fold.yaml) | `job`, a Boltz job, such as the full EGFR kinase domain sequence | Pass the selected prediction and the experimental file as `prediction` and `reference` to [compare-fold](stages/compare-fold.yaml). It aligns chain A and produces the interactive overlay and metrics. |
| [03 Model a protein–ligand complex](03-model-ligand.yaml) | `job`, an OpenDDE JSON file with a relative `FILE_` ligand reference | Pass the selected mmCIF as `structure` to [export-ligand-png](stages/export-ligand-png.yaml). It analyzes the complex and writes a 1200 × 900 PNG through local Chrome or Chromium. |
| [04 Design ten sequences](04-design-ten.yaml) | `backbone`, a single-chain PDB with chain A | Select a sampled record from the ProteinMPNN FASTA. Use that sequence in a Boltz job for workflow 02 and pass the selected fold and original backbone to the comparison stage. |
| [05 Screen a pMHC candidate](05-pmhc-campaign.yaml) | `mutant`, `wild_type`, and `peptide_free`, three Boltz YAML jobs with the same candidate | Run once per selected candidate. Use supplied candidates or first run [design-pMHC](stages/design-pmhc.yaml) with a BindCraft2 campaign file on Linux CUDA. The three steps produce condition-tagged prediction collections. |

The handoffs are explicit because the workflow language currently requires scalar inputs to come from a collection that guarantees exactly one item. The campaign definition takes one candidate at a time. Batch dispatch, merging candidate reports, and ranking measured assay results require an external driver or additional workflow operations. Model confidence values are computational evidence. Measured binding and challenge ranking are separate assay results.

Example planning command from the repository root

```sh
moldesk workflow plan examples/workflows/showcase/01-structure-to-fasta.yaml \
  --input structure=packages/visualizer/test/fixtures/1CRN.cif --json
```
