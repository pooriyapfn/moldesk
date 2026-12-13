import { MOLSTAR_VERSION } from "../analysis/molstar-model.js";
import { VERSION } from "../version.js";

/** Identity of the code that interprets a shape-2 plan: core plus its analysis dependency. */
export interface WorkflowImplementationIdentity {
  name: string;
  version: string;
  analysis: string;
}

/** The one definition used by planning and by drift verification. */
export function currentWorkflowImplementationIdentity(): WorkflowImplementationIdentity {
  return { name: "moldesk-core", version: VERSION, analysis: MOLSTAR_VERSION };
}
