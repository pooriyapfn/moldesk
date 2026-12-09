# Open-source model roadmap

Candidate models MoleculeDesk could add, ordered by priority. Researched 2026-12-09.

Already integrated (not repeated below): Boltz-2, OpenDDE, ProteinMPNN, LigandMPNN,
DiffDock-L, RFD4-Proteina, BindCraft2.

## How this list is ordered

1. **Demand first.** Models users already ask for, or that the README promises, outrank
   newer models nobody has asked for yet.
2. **Then maturity, which usually means an earlier release.** An older model has pinned
   releases, a stable CLI, published benchmarks and a user base that has already hit the
   install problems. Where two candidates are otherwise equal, the one released earlier
   wins.
3. **Then integration cost** under the contract in [adding-a-model.md](./adding-a-model.md):
   a pip-installable package with an immutable source pin, checksum-pinnable weights and a
   non-interactive CLI is cheap; a model that downloads weights into `$HOME` on first run,
   needs a conda env, or needs a database download is expensive.
4. **Licensing is a gate, not a tiebreaker.** Only genuinely open-source code *and* weights
   go in the tiers below. Gated and source-available models are listed separately at the
   end, and MoleculeDesk must not call them open source.

Every license, date and link below needs re-verification against upstream at the moment an
adapter is written — several of these projects changed their weight licensing mid-2026, and
the `verify` notes mark the claims I could not confirm from a primary source.

## Priority list

| # | Model | Task | Released | License (code / weights) | Platforms | Effort |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | ColabFold + AlphaFold2 | Structure prediction | 2021–2022 | Apache-2.0 / CC-BY-4.0 | Mac, Linux CUDA | High |
| 2 | Chai-1 | All-atom co-folding | Sep 2024 | Apache-2.0 / Apache-2.0 | Linux CUDA | Low |
| 3 | BoltzGen | Universal binder design | Oct 2025 | MIT / MIT | Linux CUDA | Medium |
| 4 | RFdiffusion | Backbone and binder design | 2023 | BSD / BSD | Linux CUDA | Medium |
| 5 | ESM-2 | Protein embeddings, variant scoring | 2022–2023 | MIT / MIT | Mac, Linux, CPU | Low |
| 6 | Protenix-v1 | AF3-style co-folding | Feb 2026 | Apache-2.0 / Apache-2.0 | Linux CUDA | Low |
| 7 | OpenFold3 | AF3 reproduction | Oct 2025 preview | Apache-2.0 / Apache-2.0 | Linux CUDA | Medium |
| 8 | Uni-Mol Docking V2 | Pocket-conditioned docking | May 2024 | MIT / MIT | Linux CUDA | Medium |
| 9 | AutoDock Vina + GNINA | Classical and CNN docking | 2021 / 2025 | Apache-2.0 / GPL-ish, verify | Mac, Linux, CPU | Medium |
| 10 | ESMFold2 + ESMC | MSA-free prediction and design | May 2026 | MIT / MIT, verify | Linux CUDA | High |
| 11 | IntelliFold-2 | Co-folding | 2026 | open, Pro variant gated, verify | Linux CUDA | Low |
| 12 | RFantibody | Antibody and nanobody design | 2025 | BSD, verify | Linux CUDA | High |
| 13 | ABodyBuilder3 | Antibody structure | 2024 | verify | Mac, Linux | Low |
| 14 | RFdiffusion3 | All-atom design | Dec 2025 | verify before any work | Linux CUDA, MPS inference | High |
| 15 | MMseqs2 (local MSA) | Infrastructure, not a model | 2017– | MIT | Mac, Linux, CPU | High |

### Tier 1 — the README already promises these

**1. ColabFold + AlphaFold2.** The README's own FAQ says "AlphaFold, ColabFold and Chai
support is planned", and the model table lists all three as 🔜. AlphaFold2 is still the
reference people compare against, and ColabFold ([sokrypton/ColabFold](https://github.com/sokrypton/ColabFold),
MIT) is how most people actually run it: AF2 code is Apache-2.0 and the DeepMind parameters
are CC-BY-4.0, so both are redistributable-by-link under MoleculeDesk's rules.
*Why it is hard:* ColabFold either calls the public MSA server (a network dependency and a
courtesy quota, not something to point a package manager's default at) or needs local
databases in the hundreds of gigabytes. The honest v1 is "ColabFold with an explicit,
opt-in `--msa-server` flag plus a documented local-database path", which also gives
Boltz-2 a non-`use_msa_server` route. Start here, but scope it to the server path.

**2. Chai-1.** [chaidiscovery/chai-lab](https://github.com/chaidiscovery/chai-lab),
Apache-2.0 for **both code and weights**, which the README states explicitly and which
makes it one of the cleanest licenses in this space. `pip install chai_lab==0.6.1`, a
documented CLI, Linux + a bfloat16-capable CUDA GPU (A100/H100/L40S recommended, 4090
reported working). Closest analogue to the already-shipped Boltz-2 adapter, so most of the
install, asset and output-collection machinery is reusable. This is the highest
value-per-day item on the list.
*Watch:* only Chai-**1** is open. Chai-2 and Chai-3 are partner-only (see the gated
section), so docs must not blur the version numbers.

**3. BoltzGen.** [HannesStark/boltzgen](https://github.com/HannesStark/boltzgen), MIT for
code, weights and data, released Oct 2025 by the Boltz group at MIT
([announcement](https://jclinic.mit.edu/boltzgen/)). Designs binders against proteins,
small molecules, nucleic acids and more, with protocols for peptide, antibody and nanobody
formats, and it ships the whole design → inverse-folding → refold → affinity → filter
pipeline. Same lineage as the Boltz-2 adapter already in the tree, and it covers the
binder-design use case the project is already marketing with RFD4-Proteina and BindCraft2.
*Watch:* first run pulls ~6 GB of Boltz weights plus ~33 GB of ESMFold2 weights into
`~/.cache`, which violates rule 3 of the adapter contract — the adapter has to point both
caches at installation-scoped paths and verify digests. No tagged releases yet (266 commits
on `main` as of Dec 2026), so the pin is a bare commit and will need re-pinning often.

**4. RFdiffusion.** [RosettaCommons/RFdiffusion](https://github.com/RosettaCommons/RFdiffusion),
BSD, Nature 2023. The most widely cited de novo design model, and the natural partner for
the ProteinMPNN adapter that already exists. Cheaper to run than RFD4-Proteina and far
better documented, so it is the design model most users will expect to find.
*Watch:* upstream is conda/Docker-first with SE(3)-transformer dependencies; expect real
work to get a reproducible `uv` environment.

### Tier 2 — strong value, modest effort

**5. ESM-2.** [facebookresearch/esm](https://github.com/facebookresearch/esm), MIT,
2022–2023, archived upstream (so the pin never moves — an advantage here). Not a structure
model: embeddings, pseudo-likelihood variant scoring and mutation effects. The small
checkpoints run on CPU and Apple Silicon in seconds, which makes this the only item on the
list that strengthens `moldesk analyze`/`compare` rather than adding another GPU model, and
the only one that works on every machine `moldesk doctor` supports.

**6. Protenix-v1.** [bytedance/Protenix](https://github.com/bytedance/Protenix), **v1 only**:
code and v1 weights are Apache-2.0, released 2026-02-05, ~368M parameters, `pip install protenix`.
AF3-style protein/RNA/ligand complexes with contact and pocket constraints, which is a
capability neither Boltz-2 nor OpenDDE exposes as cleanly.
*Watch:* Protenix-**v2** (Apr 2026) weights are explicitly proprietary and
non-redistributable. The manifest must pin the v1 release and the adapter must not silently
resolve to a newer package version.

**7. OpenFold3.** [aqlaboratory/openfold-3](https://github.com/aqlaboratory/openfold-3),
Apache-2.0 code, preview Oct 2025, `pip install openfold3` then `setup_openfold`. A
consortium-backed AF3 reproduction with a low-memory mode for small GPUs.
*Watch:* the Hugging Face weights repo asks you to agree to share contact information
before download, which is not something a package manager can do unattended — the adapter
needs a documented token/manual-download path, or it stays `planned`. Upstream also calls
it a research preview, so `beta` is the ceiling.

**8. Uni-Mol Docking V2.** [deepmodeling/Uni-Mol](https://github.com/deepmodeling/Uni-Mol),
MIT, May 2024, weights released with the model. Pocket-conditioned pose prediction, so it
complements rather than duplicates DiffDock-L's blind docking, and it is the other model
people cite when they say "AI docking".
*Watch:* lives in a subfolder of a monorepo with no single pip entry point for the docking
model; the pin is a monorepo commit.

**9. AutoDock Vina and GNINA 1.3.** Vina (Apache-2.0) and
[gnina](https://github.com/gnina/gnina) ([paper](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC11874439/))
are the baselines every docking result gets compared against, they run on CPU, and Vina
works on Apple Silicon — which would give Mac users a docking path for the first time.
*Watch:* these are compiled C++ binaries, not Python packages, so they need a new runtime
kind (prebuilt-binary or Docker) in the registry. Verify GNINA's exact license before
shipping it; it is not MIT.

### Tier 3 — promising, but verify first

**10. ESMFold2 + ESMC.** [Biohub/esm](https://github.com/Biohub/esm) (`pip install esm`),
announced 2026-05-27, MIT per the repo README. MSA-free prediction that reportedly leads
protein–protein and antibody–antigen benchmarks, plus an openly released binder-design
system with published wet-lab hit rates on EGFR, PD-L1 and CTLA-4 — the same targets this
project's guides use.
*Why not higher:* ~33 GB of weights, a CUDA 13 driver requirement, and seven months of
history. Strategically the most interesting model on the list; wait for it to settle, or
pick it up as part of BoltzGen, which already depends on it.

**11. IntelliFold-2.** `pip install intellifold`, open weights with a server-only "Pro"
variant held back. A cheap second opinion next to Boltz-2 if the license and the weight
provenance check out.

**12. RFantibody and 13. ABodyBuilder3.** Antibody-specific design and structure. Antibody
work is where the commercial interest is, and RFD4-Proteina already claims antibody design,
so these are the comparison points. Both need license verification before any work —
antibody tooling is where non-commercial clauses hide.

**14. RFdiffusion3.** Released 2025-12-03 via
[RosettaCommons/foundry](https://github.com/RosettaCommons/foundry) (`pip install "rc-foundry[all]"`,
`foundry install base-models`), ~10× faster than RFdiffusion2, all-atom, and notable here
because **it supports Apple Silicon MPS inference in float32** — the only design model on
this list that could run on a Mac.
*Blocker:* IPD calls it open source but names no license, and I could not read
`foundry/LICENSE.md` directly. Read that file first. If it is BSD like its predecessors,
this jumps to tier 1 on the MPS story alone; the Baker Lab's own installers have also used
non-commercial terms in the past, so do not assume.

**15. MMseqs2.** Not a model, but the thing that makes MSA-dependent models usable
offline. Only worth building after ColabFold lands, and only as an explicit opt-in given
the database sizes.

## Gated, source-available or closed — do not list as open source

| Model | Status |
| --- | --- |
| AlphaFold 3 | Apache-2.0 code, but weights are non-commercial and require a DeepMind agreement; outputs may not train other models. |
| Chai-2, Chai-3 | Proprietary, partner-only. Only Chai-1 is open. |
| Protenix-v2 | Proprietary weights, no redistribution without written consent. |
| BoltzMol-1, BoltzProt-1 | API products from Boltz PBC, no open checkpoints (Jun 2026). |
| IsoDDE | Isomorphic Labs, no release planned. |
| OpenFold3 weights | Apache-2.0, but download is behind a contact-information click-through. Open license, non-automatable access. |
| BindCraft2 | Already integrated, source-available with a hosting restriction. Keep describing it that way. |

## Suggested first three PRs

1. **Chai-1** — reuses the Boltz-2 adapter shape, Apache-2.0 on both code and weights,
   closes a README promise.
2. **ESM-2** — small, CPU/MPS-friendly, makes the analysis commands more useful without
   another multi-gigabyte GPU install.
3. **BoltzGen** — the headline binder-design capability, MIT throughout, same upstream
   family as Boltz-2.

Each of these follows [adding-a-model.md](./adding-a-model.md): a manifest with an immutable
source pin, a thin adapter plus unit tests, checksum-pinned assets under
MoleculeDesk-managed paths, a `models/<name>/README.md` recording verification evidence, and
`status: planned` until an install and a run are verified on real hardware.
