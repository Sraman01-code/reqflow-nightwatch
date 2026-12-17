import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Returns log(event, fields), which appends one timestamped JSON line to <dir>/<runId>.jsonl.
 * log.read(event) returns the lines of one kind, including those from before the run was killed.
 */
export function createRunLog(dir, runId) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${runId}.jsonl`);
  const log = (event, fields = {}) =>
    appendFileSync(path, `${JSON.stringify({ time: new Date().toISOString(), runId, event, ...fields })}\n`);
  const read = (event) =>
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.includes(`"event":"${event}"`))
      .map((line) => JSON.parse(line));
  return Object.assign(log, { path, runId, read });
}
