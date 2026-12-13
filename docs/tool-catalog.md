# Tool catalog

MoleculeDesk registers **22 tool contracts**. A tool is a CPU or local-process operation with a
shared serializable contract (see [Operation contracts](operation-contracts.md)) and a compiled
integration (see [Generic tool integrations](generic-tool-integrations.md)). The seven native model
contracts are separate and are not counted here.

List and inspect them without running anything:

```sh
moldesk tools list --json
moldesk tools describe moldesk/structure-png@1 --json
```

Run one on local files (the same runner workflows use):

```sh
moldesk tools run moldesk/metric-radius-of-gyration@1 --input structure=1CRN.pdb --output ./run
```

Every file input is copied into a managed directory and hashed before the tool sees it. Every output
is a verified file collection. New tools write a `moldesk.tool-report` JSON file (stable shape, no
run paths or timestamps) validated against the tool's own schema. The two historical tools keep their
original formats.

## Catalog

`S` = structure file (`.pdb .ent .cif .mmcif`), `J` = JSON, `F` = FASTA. Cache: **content** means
workflow results are reused for identical inputs, parameters and implementation; **off** means every
run executes.

| ID | Inputs | Parameters | Outputs | Needs | Effects | Cache |
|---|---|---|---|---|---|---|
| `moldesk/import-structure@1` | file | — | structure | — | none | content |
| `moldesk/structure-analysis@1` | structure (protein) | — | report (legacy envelope) | — | none | content |
| `moldesk/structure-analysis@2` | structure S | `bfactor_is_plddt` | report | — | none | off |
| `moldesk/structure-inspect@1` | structure S | `selector` (required), `radius`=5 (0–30), `label`, `bfactor_is_plddt` | report | — | none | off |
| `moldesk/structure-compare@1` | a S, b S | `chain_a`, `chain_b`, `multimer` | report | usalign | none | off |
| `moldesk/comparison-report@1` | a S, b S | `chain_a`, `chain_b`, `multimer`, `deviation_threshold`=2 | html, report | usalign, viewer-bundle | none | off |
| `moldesk/interface-score@1` | structure (mmCIF), pae (`.npz`), confidence J, plddt (`.npz`, optional) | `target_chain`, `binder_chain` (required, distinct), `pae_cutoff`=15, `distance_cutoff`=15 | report, artifacts (0..n) | ipsae | none | off |
| `moldesk/extract-fasta@1` | structure S | — | sequences (`.fa`), report | — | none | off |
| `moldesk/validate-fasta@1` | sequences F | — | report | — | none | off |
| `moldesk/assay-ranking@1` | measurements F | `direction` | report | — | none | off |
| `moldesk/structure-report@1` | structure, scene J (optional) | `color_by`=chain, `label`, `bfactor_is_plddt` | html, report | viewer-bundle | none | off |
| `moldesk/structure-png@1` | structure, scene J (optional) | `width`=1600, `height`=1200 (128–4096), `representation`, `color_by`, `background`, `show_ligands`, `show_water`, `bfactor_is_plddt` | image (`.png`), report | chromium, viewer-bundle | none | off |
| `moldesk/fetch-pdb@1` | — | `id` (required), `format`=mmcif, `refresh` | structure, provenance, report | — | **public read** | off |
| `moldesk/fetch-afdb@1` | — | `id` (required), `format`=mmcif, `refresh` | structure, provenance, report | — | **public read** | off |
| `moldesk/fetch-uniprot@1` | — | `id` (required), `refresh` | sequences (`.fasta`), provenance, report | — | **public read** | off |
| `moldesk/metric-radius-of-gyration@1` | structure S | — | report | — | none | content |
| `moldesk/metric-center-of-mass@1` | structure S | — | report | — | none | content |
| `moldesk/metric-bounding-box@1` | structure S | — | report | — | none | content |
| `moldesk/metric-confidence@1` | structure S | `bfactor_is_plddt` | report | — | none | content |
| `moldesk/metric-secondary-structure@1` | structure S | — | report | — | none | content |
| `moldesk/metric-chain-summary@1` | structure S | — | report | — | none | content |
| `moldesk/metric-sequence-gaps@1` | structure S | — | report | — | none | content |

All parameters arrive as strings in workflow YAML and are coerced with the contract's descriptors.
Unknown parameters fail. Cross-parameter rules (`nonempty`, `distinct`, `exclusive-minimum`,
`forbids-when`) are evaluated during metadata-only validation, before any dependency is resolved.

## Scientific behavior worth knowing

- **Confidence is declared-only.** New tools take pLDDT from embedded ModelCIF metrics or the explicit
  `bfactor_is_plddt: "true"` flag. They never look for a `run.json` in parent directories or read
  neighbouring confidence files. (`structure-analysis@1` and the existing CLI commands keep their
  historical discovery.) A missing source stays `null` with a warning; nothing is invented.
- **Metrics reuse the analyzer.** The seven `metric-*` tools project values from the existing
  analysis (heavy, non-water atoms; atomic-mass weighting; model 0; angstrom). Secondary-structure
  fractions are over classified residues; chain summaries report *modeled* residue counts; sequence gaps
  are numbering jumps and unobserved-residue annotations, which mean different things and are not
  proven deletions.
- **Comparison** superposes B onto A with the verified US-align (TM-score normalised by each
  structure, RMSD in angstrom). `multimer: "true"` cannot be combined with `chain_a`/`chain_b`.
  The comparison report recomputes the comparison itself and never opens another step's JSON.
- **ipSAE** scores a *modeled* interface; it is not a measured affinity. The three files are a
  user-declared association (`association: "explicit-inputs"`); nothing is discovered next to them.
  Exactly two protein chains are supported. Native Boltz output collections are many-valued and cannot
  feed these scalar inputs, so pass the prediction files you chose.
- **Scene files** (reports and PNG) are declared JSON inputs. They may add highlights but cannot name a
  structure; the effective `color_by`, `label` and `bfactor_is_plddt` parameters always win over
  scene-global settings.
- **Fetch tools read public data at execution time.** The source host, URL grammar and format are fixed
  in code. Planning and approval do no network I/O; approval shows the source, identifier and format,
  and states that output bytes and hashes are not known until the step runs. Each fresh run records what
  was retrieved (hash, source version, retrieval time, license). The cache for fetched data is private to
  the run.
- **PNG export** uses the same offline Mol* renderer as the HTML reports, in your locally installed
  Chrome/Chromium through `playwright-core`. The image is the molecular viewport at exactly the
  requested pixel size, with a real alpha channel when `background: transparent`. Rendering has no
  network access. Pixels are not guaranteed identical across browsers, platforms or GPUs, so results are
  never cached.

## Dependencies

| ID | What it binds | If missing |
|---|---|---|
| `usalign` | the receipt-verified managed US-align executable | `moldesk install usalign` |
| `ipsae` | the verified managed ipSAE environment, pinned script and validation scripts | `moldesk install ipsae` |
| `viewer-bundle` | the digest-verified Mol* report assets and PNG renderer | reinstall MoleculeDesk |
| `chromium` | an existing local Chrome/Chromium executable, hashed | install Chrome or set `MOLDESK_CHROMIUM_PATH` to its absolute path |

Chromium is found only from an explicit trusted option, `MOLDESK_CHROMIUM_PATH`, then fixed system
locations (macOS `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`; Linux
`/usr/bin/google-chrome`, `/usr/bin/chromium`, `/usr/bin/chromium-browser`). MoleculeDesk never
downloads a browser, never uses `PATH`, and never takes an executable path from a workflow.

## Collections and scalar inputs

Output collections with `minItems = maxItems = 1` (such as `report`, `html`, `image`) bind to scalar
inputs. Many-valued collections do not, and the workflow language has no collection selection, fan-out,
reducer or branching. Examples in `examples/workflows/tool-*.yaml` use explicit file inputs where a
selection would otherwise be needed.
