import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { npmEnv } from "./commands.js";

const NPM_TIMEOUT_MS = 5 * 60_000;

/** Runs both npm checks in one folder. A check that fails is reported in `errors`, never as "nothing found". */
export async function scanFolder(folder, dir, { exec, npmPath }) {
  const errors = [];
  const check = (command, where = dir, name = `npm ${command}`) =>
    npmJson(exec, npmPath, command, where).catch((error) => {
      errors.push({ command: name, message: error.message });
      return {};
    });
  const { dependencies = {}, devDependencies = {} } = readManifest(dir);
  const devOnly = Object.entries(devDependencies).filter(([name]) => !(name in dependencies));
  const outdated = {
    ...(await withDevProject(dir, devOnly, (devDir) => check("outdated", devDir, "npm outdated for dev dependencies"))),
    ...(await check("outdated")),
  };
  const audit = await check("audit");
  const packages = lockedPackages(dir);
  const locked = (name) => packages[`node_modules/${name}`]?.version;
  /** Also true for a package that only dev dependencies need. */
  const isDev = (name) => devOnly.some(([devName]) => devName === name) || packages[`node_modules/${name}`]?.dev === true;

  return {
    folder,
    errors,
    outdated: Object.entries(outdated).map(([name, value]) => {
      const entry = [value].flat()[0]; // npm gives a list when several workspaces use the package
      // A fresh clone has no node_modules, so npm leaves `current` out: prefer the lockfile.
      return {
        name,
        current: locked(name) ?? entry.current ?? entry.wanted ?? null,
        wanted: entry.wanted ?? null,
        latest: entry.latest ?? null,
        dev: isDev(name),
      };
    }),
    ...readAudit(audit, { locked, isDev }),
  };
}

/**
 * `npm outdated` leaves out dev dependencies that are not installed, and a fresh clone has nothing installed. So this
 * lists them as normal dependencies of an empty project, for npm to look at there. Only those from the registry:
 * a file, git or aliased one could be mistaken for a registry package of the same name.
 */
async function withDevProject(dir, devDependencies, work) {
  const fromRegistry = devDependencies.filter(([, range]) => !/[:/]/.test(range));
  if (fromRegistry.length === 0) return {};
  const parent = mkdtempSync(join(tmpdir(), "nightwatch-dev-"));
  const devDir = join(parent, `${basename(dir)}-dev`);
  try {
    mkdirSync(devDir);
    writeFileSync(join(devDir, "package.json"), JSON.stringify({ private: true, dependencies: Object.fromEntries(fromRegistry) }));
    if (existsSync(join(dir, ".npmrc"))) copyFileSync(join(dir, ".npmrc"), join(devDir, ".npmrc")); // can name another registry
    return await work(devDir);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

/**
 * `fixAvailable` is false (no fix), true (a newer version fits the current range),
 * or the direct dependency to bump: { name, version, isSemVerMajor }.
 */
function readAudit({ vulnerabilities = {} }, { locked, isDev }) {
  const fixes = [];
  const unfixable = [];
  /** What is wrong with a package, also when that is only a problem in one of its dependencies. */
  const advisoriesOf = (name, seen = new Set()) => {
    if (seen.has(name)) return [];
    seen.add(name);
    return (vulnerabilities[name]?.via ?? []).flatMap((cause) =>
      typeof cause === "string"
        ? advisoriesOf(cause, seen)
        : [{ severity: cause.severity, title: cause.title, url: cause.url }],
    );
  };
  for (const { name, severity, via, fixAvailable } of Object.values(vulnerabilities)) {
    if (!fixAvailable) {
      unfixable.push({ name, severity });
    } else if (fixAvailable === true) {
      // Only affected through another package, which has its own entry.
      if (via.every((cause) => typeof cause === "string")) continue;
      const advisories = advisoriesOf(name);
      fixes.push({ name, severity, advisories, current: locked(name) ?? null, target: null, major: false, dev: isDev(name) });
    } else {
      const { name: bumped, version: target, isSemVerMajor: major } = fixAvailable;
      const advisories = advisoriesOf(name);
      fixes.push({ name: bumped, severity, advisories, current: locked(bumped) ?? null, target, major, dev: isDev(bumped) });
    }
  }
  return { fixes, unfixable };
}

function lockedPackages(dir) {
  const path = join(dir, "package-lock.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")).packages ?? {}) : {};
}

function readManifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return {}; // npm says what is wrong with it
  }
}

/** Both commands exit 1 when they find something, so the JSON decides what is an error, not the exit code. */
async function npmJson(exec, npmPath, command, cwd) {
  const options = { cwd, env: npmEnv(), timeoutMs: NPM_TIMEOUT_MS };
  const { exitCode, timedOut, stdout, output } = await exec(npmPath, [command, "--json"], options);
  if (timedOut) throw new Error("timed out");
  let json;
  try {
    json = JSON.parse(stdout.trim() || (exitCode === 0 ? "{}" : ""));
  } catch {
    throw new Error(output.trim().split("\n")[0] || `exited with ${exitCode} and printed no JSON`);
  }
  if (json.error?.summary !== undefined) {
    throw new Error(json.error.summary || json.message || json.error.code || "npm failed");
  }
  return json;
}
