import { parseStructure } from "../../../analysis/molstar-model.js";
import { readStructureInput } from "../../../analysis/structure-input.js";
import { MoldeskError } from "../../../errors.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";

/** Validate a protein-containing structure and copy it, verified, into the tool workspace. */
export async function executeImportStructure(context: ToolExecutionContext): Promise<ToolProducedResult> {
  const input = context.inputs["file"];
  if (!input || input.kind !== "file") throw new Error('Operation input "file" was not resolved.');
  const structure = readStructureInput(input.artifact.path);
  if (structure.sha256 !== input.artifact.sha256) {
    throw new MoldeskError({ code: "TOOL_INPUT_CHANGED", message: "Structure input hash changed.", remediation: "Plan the workflow again." });
  }
  const parsed = await parseStructure(structure);
  if (!parsed.chains.some((chain) => chain.residues.some((residue) => residue.kind === "protein"))) {
    throw new MoldeskError({
      code: "STRUCTURE_NO_PROTEIN",
      message: "Structure contains no protein chain.",
      remediation: "Import a PDB/mmCIF file with at least one protein chain.",
    });
  }
  const extension = structure.format === "mmcif" ? ".cif" : ".pdb";
  const relative = `structure${extension}`;
  await context.workspace.copyInput("file", relative);
  return { outputs: { structure: [{ path: relative }] } };
}
