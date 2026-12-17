import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Returns log(event, fields), which appends one timestamped JSON line to <dir>/<runId>.jsonl. */
export function createRunLog(dir, runId) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${runId}.jsonl`);
  const log = (event, fields = {}) =>
    appendFileSync(path, `${JSON.stringify({ time: new Date().toISOString(), runId, event, ...fields })}\n`);
  return Object.assign(log, { path });
}
