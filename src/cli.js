import { join, relative } from "node:path";
import { loadConfig } from "./config.js";
import { runScout } from "./scout.js";

const rootDir = join(import.meta.dirname, "..");

try {
  const config = loadConfig(join(rootDir, "config.json"));
  if (process.argv.includes("--dry-run")) config.dryRun = true;
  printQueue(config, await runScout({ config, rootDir }));
} catch (error) {
  console.error(`Scout failed: ${error.message}`);
  process.exitCode = 1;
}

function printQueue(config, { runId, logPath, scans, items }) {
  console.log(`Scout ${runId}${config.dryRun ? " (dry run)" : ""}`);
  console.log(`Target: ${config.target}`);
  console.log(`Folders: ${scans.map(({ folder }) => folder).join(", ")}\n`);

  const rows = items.map((item) => [
    item.risk.toUpperCase(),
    item.folder,
    item.name,
    `${item.current ?? "?"} -> ${item.target ?? "newest in range"}`,
    item.security ? `security: ${item.security}` : "",
    item.status === "queued" ? "" : `${item.status}: ${item.reason}`,
  ]);
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  for (const row of rows) console.log(row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd());
  console.log(rows.length ? `\n${rows.length} in the queue.` : "Nothing in the queue.");

  for (const { folder, unfixable, errors } of scans) {
    for (const { name, severity } of unfixable) console.log(`No fix available: ${name} in ${folder} (${severity})`);
    for (const { command, message } of errors) console.log(`Check failed: ${command} in ${folder}: ${message}`);
  }
  console.log(`Log: ${relative(process.cwd(), logPath)}`);

  // An empty queue means nothing if the checks could not run.
  if (scans.every(({ errors }) => errors.some(({ command }) => command === "npm outdated"))) process.exitCode = 1;
}
