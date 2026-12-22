import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hideHome } from "./home.js";

const ROUTINE = new Set(["heartbeat", "checkpoint", "command"]);

/** All that the public log says about an event of a private target, besides its name: numbers and yes or no. */
const PUBLIC_COUNTS = new Set(["items", "skipped", "handledBefore", "left", "exitCode", "timedOut", "ms"]);

const countsIn = (fields) =>
  Object.fromEntries(
    Object.entries(fields).filter(([name, value]) => PUBLIC_COUNTS.has(name) && (typeof value === "number" || typeof value === "boolean")),
  );

/** Where the full log and the full report of a run are. Git ignores this folder. */
export const fullLogPath = (runsDir, runId) => join(runsDir, "private", `${runId}.jsonl`);

/**
 * Returns log(event, fields), which appends one timestamped JSON line to two files. <dir>/private/<runId>.jsonl gets
 * everything. <dir>/<runId>.jsonl can be published: of private targets it only gets the event and its counts, unless
 * `publicFields` says what to write there. The home folder is ~ in all of its lines.
 * - log.child(context) adds the fields in `context` to every line. With `private: <alias>` (a private target) or
 *   `cleanup: <alias>` (clones that may be of one) the public line has that alias instead of the context
 * - log.all() returns every full line so far, including those from before the run was killed
 * - log.public() returns the public ones
 * - log.read(event) returns the full ones of one kind
 * - log.last() returns the last { event, id } of this process that was not routine, fit for the public log
 * - log.now() is the clock that stamps the lines, so everything in a run goes by the same time
 * `onLine(line)` gets each full line after it was written, to show progress.
 */
export function createRunLog(dir, runId, now = Date.now, onLine = () => {}) {
  const path = join(dir, `${runId}.jsonl`);
  const fullPath = fullLogPath(dir, runId);
  mkdirSync(dirname(fullPath), { recursive: true });
  if (existsSync(path) && !existsSync(fullPath)) copyFileSync(path, fullPath);
  // A power cut can leave half a line. Without this the next line would be lost with it.
  for (const file of [path, fullPath]) {
    if (existsSync(file) && !readFileSync(file, "utf8").endsWith("\n")) appendFileSync(file, "\n");
  }

  const all = () => readRunLog(fullPath);
  const read = (event) => all().filter((line) => line.event === event);
  let last = null;
  const withContext = (context) => {
    const alias = context.private ?? context.cleanup;
    const publicContext = alias ? { repo: alias, cycle: context.cycle, redacted: true } : context;
    const log = (event, fields = {}, publicFields = alias ? countsIn(fields) : fields) => {
      const head = { time: new Date(now()).toISOString(), runId, event };
      const line = { ...head, ...context, ...fields };
      appendFileSync(fullPath, `${JSON.stringify(line)}\n`);
      appendFileSync(path, `${hideHome(JSON.stringify({ ...head, ...publicContext, ...publicFields }))}\n`);
      onLine(line);
      if (!ROUTINE.has(event)) last = { event, id: alias ? undefined : fields.id };
    };
    const child = (more) => withContext({ ...context, ...more });
    return Object.assign(log, { path, runId, now, context, all, read, child, public: () => readPublicLog(path), last: () => last });
  };
  return withContext({});
}

const parseLog = (text) => text.split("\n").filter(Boolean).map(parseLine);
export const readRunLog = (path) => parseLog(readFileSync(path, "utf8"));
/** For a report that can be published. Logs from before the home folder was hidden can still have it. */
export const readPublicLog = (path) => parseLog(hideHome(readFileSync(path, "utf8")));

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return { event: "log.unreadable" }; // cut off by a power failure
  }
}
