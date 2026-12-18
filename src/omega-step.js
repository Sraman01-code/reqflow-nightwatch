import { tool } from "@future-agi/omega-core";

/** An Omega tool for one workflow step that runs our own code. */
export const step = (name, description, execute) =>
  tool({
    name,
    description,
    inputSchema: { type: "object" },
    annotations: { idempotent: true }, // lets Omega re-run a step that was cut off
    execute,
  });
