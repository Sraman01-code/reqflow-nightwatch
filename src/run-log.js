import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTINE = new Set(["heartbeat", "checkpoint", "command"]);

/**
 * Returns log(event, fields), which appends one timestamped JSON line to <dir>/<runId>.jsonl.
 * - log.all() returns every line so far, including those from before the run was killed
 * - log.read(event) returns the ones of one kind
 * - log.last() returns the last { event, id } of this process that was not routine
 * - log.child(context) adds the fields in `context` to every line it writes
 * - log.now() is the clock that stamps the lines, so everything in a run goes by the same time
 */
export function createRunLog(dir, runId, now = Date.now) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${runId}.jsonl`);
  // A power cut can leave half a line. Without this the next line would be lost with it.
  if (existsSync(path) && !readFileSync(path, "utf8").endsWith("\n")) appendFileSync(path, "\n");

  const all = () => readRunLog(path);
  const read = (event) => all().filter((line) => line.event === event);
  let last = null;
  const withContext = (context) => {
    const log = (event, fields = {}) => {
      const time = new Date(now()).toISOString();
      appendFileSync(path, `${JSON.stringify({ time, runId, event, ...context, ...fields })}\n`);
      if (!ROUTINE.has(event)) last = { event, id: fields.id };
    };
    const child = (more) => withContext({ ...context, ...more });
    return Object.assign(log, { path, runId, now, context, all, read, child, last: () => last });
  };
  return withContext({});
}

export const readRunLog = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean).map(parseLine);

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return { event: "log.unreadable" }; // cut off by a power failure
  }
}
