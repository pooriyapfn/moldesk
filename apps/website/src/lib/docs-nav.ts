export type DocStatus = "beta" | "planned" | "soon";

export type DocNavItem = {
  title: string;
  slug: string;
  status?: DocStatus;
};

export type DocNavSection = {
  title: string;
  items: DocNavItem[];
};

export const docsNav: DocNavSection[] = [
  {
    title: "Get started",
    items: [
      { title: "Overview", slug: "" },
      { title: "Installation", slug: "installation" },
      { title: "CLI usage", slug: "cli-usage" },
      { title: "Agent skills", slug: "agent-skills" },
    ],
  },
  {
    title: "Concepts",
    items: [
      { title: "Architecture", slug: "architecture" },
      { title: "Model compatibility & registry", slug: "model-compatibility" },
      { title: "Benchmarks: speed & cost", slug: "benchmarks" },
    ],
  },
  {
    title: "Models",
    items: [
      { title: "Boltz-2", slug: "models/boltz" },
      { title: "DiffDock-L", slug: "models/diffdock" },
      { title: "BindCraft2", slug: "models/bindcraft2", status: "beta" },
      { title: "RFD4-Proteina", slug: "models/rfd4-proteina" },
      { title: "OpenDDE Preview", slug: "models/opendde" },
      { title: "ProteinMPNN", slug: "models/proteinmpnn" },
      { title: "LigandMPNN", slug: "models/ligandmpnn" },
      { title: "AlphaFold", slug: "models/alphafold", status: "soon" },
      { title: "ColabFold", slug: "models/colabfold", status: "soon" },
      { title: "Chai", slug: "models/chai", status: "soon" },
    ],
  },
  {
    title: "Guides",
    items: [
      { title: "Run Boltz-2 locally", slug: "guides/run-boltz-locally" },
      { title: "Build your first workflow", slug: "guides/workflows-and-studio" },
      { title: "Molecular AI on Apple Silicon", slug: "guides/apple-silicon" },
      {
        title: "Runpod cloud execution",
        slug: "guides/runpod-cloud-execution",
      },
      {
        title: "Design a PD-L1 binder",
        slug: "guides/design-pd-l1-binder-rfd4-proteina",
      },
    ],
  },
  {
    title: "Help",
    items: [{ title: "Troubleshooting & FAQ", slug: "troubleshooting" }],
  },
];

export function flattenDocsNav(): DocNavItem[] {
  return docsNav.flatMap((section) => section.items);
}
