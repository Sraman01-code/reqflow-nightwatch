import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { githubRepo, loadConfig } from "./config.js";
import { runScout } from "./scout.js";

const rootDir = join(import.meta.dirname, "..");

try {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, config: { type: "string" } } });
  const config = loadConfig(values.config ? insideRoot(values.config) : join(rootDir, "config.json"));
  if (values["dry-run"]) config.dryRun = true;
  printQueue(config, await runScout({ config, rootDir }));
} catch (error) {
  console.error(`Nightwatch failed: ${error.message}`);
  if (error.report) printReport(error.report);
  process.exitCode = 1;
}

/** The real path of a file in the Nightwatch folder. Refuses any other, also through `..` or a symlink. */
function insideRoot(file) {
  const path = realpathSync(file);
  if (!path.startsWith(realpathSync(rootDir) + sep)) throw new Error("--config must be a file in the Nightwatch folder");
  return path;
}

function printReport({ markdown, html }) {
  console.log(`Report: ${relative(process.cwd(), markdown)} and ${relative(process.cwd(), html)}`);
}

function outcome({ status, branch, reason, pr }) {
  if (status === "planned") return "";
  if (status === "ready") return `ready for review: ${pr.url}`;
  return status === "fixed" ? `fixed: ${branch}` : `${status}: ${reason.split("\n")[0]}`;
}

function printQueue(config, { runId, logPath, scans, items, report }) {
  console.log(`Nightwatch ${runId}${config.dryRun ? " (dry run)" : ""}`);
  console.log(`Folders: ${scans.map(({ folder }) => folder).join(", ")}\n`);

  const rows = items.map((item) => [
    item.risk.toUpperCase(),
    item.folder,
    item.name,
    `${item.current ?? "?"} -> ${item.target ?? "newest in range"}`,
    item.security ? `security: ${item.security}` : "",
    outcome(item),
  ]);
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  for (const row of rows) console.log(row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd());
  console.log(rows.length ? `\n${rows.length} in the queue.` : "Nothing in the queue.");

  for (const { folder, unfixable, errors } of scans) {
    for (const { name, severity } of unfixable) console.log(`No fix available: ${name} in ${folder} (${severity})`);
    for (const { command, message } of errors) console.log(`Check failed: ${command} in ${folder}: ${message}`);
  }
  if (!githubRepo(config.target)) console.log("No pull requests: the target is not a GitHub URL.");
  if (!config.dryRun) console.log(`Branches are in: ${relative(process.cwd(), join(rootDir, "work", runId))}`);
  console.log(`Log: ${relative(process.cwd(), logPath)}`);
  if (report) printReport(report);

  // An empty queue means nothing if the checks could not run.
  if (scans.every(({ errors }) => errors.some(({ command }) => command === "npm outdated"))) process.exitCode = 1;
}
