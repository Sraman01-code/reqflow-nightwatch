import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { forTarget, githubRepo, loadConfig, LOCAL_GATE, repoName, TESTS_ONLY } from "./config.js";
import { runDemo } from "./demo.js";
import { runNight, withNightTimes } from "./night.js";
import { reportFromLog } from "./report.js";
import { runScout } from "./scout.js";

const rootDir = join(import.meta.dirname, "..");
const COMMANDS = { run: runOnce, night: runWholeNight, report: reportOnly, demo: runDemoNight };

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean" },
      config: { type: "string" },
      run: { type: "string" },
      start: { type: "string" },
      end: { type: "string" },
      reset: { type: "boolean" },
    },
  });
  const command = COMMANDS[positionals[0] ?? "run"];
  if (!command) throw new Error(`Unknown command. Use one of: ${Object.keys(COMMANDS).join(", ")}`);
  if (command !== runWholeNight && (values.start || values.end)) throw new Error("--start and --end are only for npm run night");
  if (command !== runDemoNight && values.reset) throw new Error("--reset is only for npm run demo");
  await command(values);
} catch (error) {
  fail(error);
}

function fail(error) {
  console.error(`Nightwatch failed: ${error.message}`);
  if (error.report) printReport(error.report);
  process.exitCode = 1;
}

function configFrom(values) {
  const config = loadConfig(values.config ? insideRoot(values.config) : join(rootDir, "config.json"));
  return values["dry-run"] ? { ...config, dryRun: true } : config;
}

/** One run for each target, one after the other. */
async function runOnce(values) {
  const config = configFrom(values);
  for (const target of config.targets) {
    if (config.targets.length > 1) console.log(`\n== ${repoName(target)}`);
    const targetConfig = forTarget(config, target);
    try {
      printQueue(targetConfig, await runScout({ config: targetConfig, rootDir }));
    } catch (error) {
      fail(error);
    }
  }
}

async function runWholeNight(values) {
  const say = (text) => console.log(`${new Date().toLocaleTimeString("en-GB")} ${text}`);
  const { cycles, logPath, report } = await runNight({ config: withNightTimes(configFrom(values), values), rootDir, say });
  say(`The night is over after ${cycles} cycles. Run the same command again for the next night`);
  console.log(`Log: ${relative(process.cwd(), logPath)}`);
  printReport(report);
}

async function runDemoNight({ reset }) {
  const say = (text) => console.log(`${new Date().toLocaleTimeString("en-GB")}  ${text}`);
  // While a command runs, processes.js stops it and exits. Otherwise this is the only listener, and exits itself.
  process.on("SIGINT", () => {
    console.log("\nStopped. Run npm run demo again, and it continues where it stopped.");
    if (process.listenerCount("SIGINT") === 1) process.exit(130);
  });
  await runDemo({ rootDir, reset, say });
}

function reportOnly({ run }) {
  if (!run) throw new Error("Name the run: npm run report -- --run <run-id>");
  printReport(reportFromLog({ rootDir, runId: run }));
}

/** The real path of a file in the Nightwatch folder. Refuses any other, also through `..` or a symlink. */
function insideRoot(file) {
  const path = realpathSync(file);
  if (!path.startsWith(realpathSync(rootDir) + sep)) throw new Error("--config must be a file in the Nightwatch folder");
  return path;
}

function printReport({ markdown, html, full }) {
  console.log(`Report: ${relative(process.cwd(), markdown)} and ${relative(process.cwd(), html)}`);
  if (full) console.log(`With the private targets, not for publishing: ${relative(process.cwd(), full.markdown)}`);
}

function outcome({ status, branch, reason, pr }) {
  if (status === "planned") return "";
  if (status === "ready") return `ready for review: ${pr.url}`;
  if (status === "draft") return `draft, no SonarQube check ran: ${pr.url}`;
  if (status === "logged") return "pull request logged, not opened (local gate)";
  return status === "fixed" ? `fixed: ${branch}` : `${status}: ${reason.split("\n")[0]}`;
}

function printQueue(config, { runId, logPath, scans, items, report }) {
  console.log(`Nightwatch ${runId}${config.dryRun ? " (dry run)" : ""}`);
  console.log(`Folders: ${scans.map(({ folder }) => folder).join(", ")}\n`);

  const rows = items.map((item) => [
    item.risk.toUpperCase(),
    item.folder,
    item.name,
    item.dev ? "dev" : "",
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
  if (config.private) console.log("Private target: its details are only in runs/private/");
  if (config.gate === LOCAL_GATE) console.log("Gate: local. Nothing is pushed, and pull requests are only logged.");
  else if (!githubRepo(config.target)) console.log("No pull requests: the target is not a GitHub URL.");
  else if (config.gate === TESTS_ONLY) console.log("Gate: tests-only. Pull requests stay drafts, no SonarQube check runs.");
  else console.log("Gate: sonarcloud");
  if (!config.dryRun) console.log(`Branches are in: ${relative(process.cwd(), join(rootDir, "work", runId))}`);
  console.log(`Log: ${relative(process.cwd(), logPath)}`);
  if (report) printReport(report);

  // An empty queue means nothing if the checks could not run.
  if (scans.every(({ errors }) => errors.some(({ command }) => command === "npm outdated"))) process.exitCode = 1;
}
