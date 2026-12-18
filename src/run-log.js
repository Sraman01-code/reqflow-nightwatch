import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Returns log(event, fields), which appends one timestamped JSON line to <dir>/<runId>.jsonl.
 * log.all() returns every line so far, including those from before the run was killed, and
 * log.read(event) the ones of one kind.
 */
export function createRunLog(dir, runId) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${runId}.jsonl`);
  const log = (event, fields = {}) =>
    appendFileSync(path, `${JSON.stringify({ time: new Date().toISOString(), runId, event, ...fields })}\n`);
  const all = () => readFileSync(path, "utf8").split("\n").filter(Boolean).map(parseLine);
  const read = (event) => all().filter((line) => line.event === event);
  return Object.assign(log, { path, runId, all, read });
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return { event: "log.unreadable" }; // cut off by a power failure
  }
}
