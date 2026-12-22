import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { npmEnv } from "./commands.js";
import { hideHome } from "./home.js";
import { BASE, BRANCH_PREFIX } from "./work-repo.js";

const MAX_REASON = 1500; // characters of a failed command's output
export const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"];
const QUIET = ["--no-audit", "--no-fund"];

/**
 * The steps Scout runs for each queue item, in order, as { name: async (item) => item }. Each one is an
 * Omega checkpoint, and each can safely run again if it was cut off. An item that has a `status` is
 * decided, so the steps after that pass it on. No step throws: a failed Omega run could not be resumed.
 * `known(item)` returns the status of an update that needs no work. `limitReached()` says why no more pull requests
 * may be opened, if so: then testing the rest would be wasted work.
 */
export function fixerSteps({ config, repo, exec, log, deadline, rejections, known, limitReached }) {
  if (config.dryRun) return { plan: async (item) => planOnly(item, log) };

  const npm = (args, cwd, step, env = {}) =>
    exec(config.npmPath, args, {
      cwd,
      env: { ...npmEnv(), ...env },
      timeoutMs: config.stepTimeoutMinutes[step] * 60_000,
    });
  const mustPass = (command, { exitCode, timedOut, output }, onFailure = () => {}) => {
    if (!timedOut && exitCode === 0) return;
    const failure = timedOut ? `${command} timed out` : `${command} exited with ${exitCode}`;
    onFailure(failure);
    throw new Error(`${failure}\n${lastLines(output)}`.trim());
  };
  const runScript = (script, env, onFailure) => async (item) => {
    const dir = join(repo.dir, item.folder);
    let result = "no script";
    if (hasScript(dir, script)) {
      const done = await npm(["run", script], dir, script, env);
      mustPass(`npm run ${script}`, done, (failure) => onFailure?.(item, failure));
      result = "passed";
    }
    return { checks: { ...item.checks, [script]: result } };
  };

  const steps = {
    async branch(item) {
      if (log.now() >= deadline) return { status: "deferred", reason: "time budget used up" };
      const limit = limitReached();
      if (limit) return { status: "left", reason: limit };
      await repo.reset();
      const dir = join(repo.dir, item.folder);
      const target = item.target ?? (await newestInRange(item, dir));
      // The queue could not tell before the version was known.
      const outcome = item.target ? undefined : await known({ ...item, target });
      if (outcome) return { target, ...outcome };
      let branch = `${BRANCH_PREFIX}${item.name}-${target}`;
      // Another folder's update of the same package has that name already.
      if (await repo.hasBranch(branch)) branch += `-${item.folder.replace(/[^\w.-]+/g, "-").replace(/^\.$/, "root")}`;
      await repo.git(["checkout", "--quiet", "-b", branch]);
      return { target, branch };
    },

    async install(item) {
      await repo.git(["reset", "--quiet", "--hard", BASE]); // a cut-off install can leave half an update
      await repo.git(["clean", "-ffdxq"]);
      const dir = join(repo.dir, item.folder);
      const args = updateArgs(item, dir);
      mustPass(`npm ${args[0]}`, await npm(args, dir, "install"));
      if (!versionsOf(item.name, dir).includes(item.target)) {
        throw new Error(`npm did not install ${item.name} ${item.target}`);
      }
      // Only the update itself is staged here, so nothing the build or tests write can get into the commit.
      const manifest = join(item.folder, "package.json");
      const changed = (await repo.git(["diff", "--name-only", "-z"])).split("\0");
      const files = changed.filter((file) => file === manifest || LOCKFILES.includes(basename(file)));
      if (files.length === 0) throw new Error("npm changed neither package.json nor the lockfile");
      await repo.git(["add", "--", ...files]);
      return { files };
    },

    build: runScript("build"),
    // Some test runners wait for file changes without CI. A version that fails the tests is not tried again.
    test: runScript("test", { CI: "true" }, rejections.add),

    async commit(item) {
      const current = await repo.git(["symbolic-ref", "--short", "HEAD"]);
      if (current !== item.branch) throw new Error(`Expected to be on ${item.branch}, not ${current}`);
      // A run killed right after committing has done this already.
      if ((await repo.git(["rev-parse", "HEAD"])) === (await repo.git(["rev-parse", BASE]))) {
        await repo.git(["commit", "--quiet", "--no-gpg-sign", "-m", ...commitMessage(item)]);
      }
      return { status: "fixed", commit: await repo.git(["rev-parse", "HEAD"]) };
    },
  };

  /** Runs for every item, whatever happened to it. Deletes the branch unless it was committed. */
  const finish = async (item) => {
    const result = { ...item };
    try {
      const deleted = await repo.reset();
      if (deleted.length > 0) log("branch.deleted", { id: item.id, branches: deleted });
    } catch (error) {
      Object.assign(result, { status: "failed", reason: `${item.reason ?? ""} Clean-up failed: ${error.message}`.trim() });
    }
    log(`item.${result.status}`, result);
    return result;
  };

  return {
    ...Object.fromEntries(Object.entries(steps).map(([name, work]) => [name, recorded(name, work, log)])),
    finish,
  };

  /** Scout knows no version for some security fixes, only that the current range has one. Asks npm which. */
  async function newestInRange({ name }, dir) {
    const before = versionsOf(name, dir);
    const args = ["update", "--package-lock-only", "--ignore-scripts", ...QUIET, "--", name];
    mustPass("npm update", await npm(args, dir, "install"));
    const added = versionsOf(name, dir).filter((version) => !before.includes(version));
    await repo.reset();
    if (added.length === 0) throw new Error(`npm found no newer ${name} in the current range`);
    return added.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
  }
}

function planOnly(item, log) {
  if (item.status) {
    log(`item.${item.status}`, item);
    return item;
  }
  const version = item.target ?? "<newest in range>";
  const would = [
    `create branch ${BRANCH_PREFIX}${item.name}-${version}`,
    `update ${item.name} to ${version} in ${item.folder}`,
    "run the build and test scripts, if there are any",
    "commit if they pass, delete the branch if not",
  ];
  const result = { ...item, status: "planned" };
  log("item.planned", { ...result, would });
  return result;
}

/** The end of a command's output, in whole lines. */
function lastLines(output) {
  const text = hideHome(output.trim()); // before the cut, see home.js
  if (text.length <= MAX_REASON) return text;
  const end = text.slice(-MAX_REASON);
  return end.slice(end.indexOf("\n") + 1);
}

const recorded = (name, work, log) => async (item) => {
  if (item.status) return item;
  log(`${name}.started`, { id: item.id });
  try {
    const done = await work(item);
    log(`${name}.finished`, { id: item.id, ...done });
    return { ...item, ...done };
  } catch (error) {
    log(`${name}.failed`, { id: item.id, error: error.message });
    return { ...item, status: "failed", reason: error.message };
  }
};

/** A direct dependency gets the exact version, written the way package.json had it: pinned, ~ or ^. */
function updateArgs({ name, target }, dir) {
  const manifest = readManifest(dir);
  const groups = ["dependencies", "devDependencies", "optionalDependencies"];
  const range = groups.map((group) => manifest[group]?.[name]).find(Boolean);
  // Installing a dependency of a dependency by name would add it to package.json.
  if (range === undefined) return ["update", ...QUIET, "--", name];
  const style = [`--save-exact=${/^\d+\.\d+\.\d+/.test(range)}`, `--save-prefix=${range.startsWith("~") ? "~" : "^"}`];
  return ["install", ...QUIET, ...style, "--", `${name}@${target}`];
}

/** The versions of a package in the nearest lockfile (a workspace's is in a parent folder), else in node_modules. */
function versionsOf(name, dir) {
  for (let folder = dir; ; folder = dirname(folder)) {
    const path = LOCKFILES.map((file) => join(folder, file)).find((file) => existsSync(file));
    if (path) {
      const packages = Object.entries(JSON.parse(readFileSync(path, "utf8")).packages ?? {});
      const copies = packages.filter(([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`));
      return [...new Set(copies.map(([, { version }]) => version))];
    }
    if (existsSync(join(folder, ".git")) || folder === dirname(folder)) break;
  }
  const installed = join(dir, "node_modules", name);
  return existsSync(join(installed, "package.json")) ? [readManifest(installed).version] : [];
}

function hasScript(dir, name) {
  const script = readManifest(dir).scripts?.[name];
  return Boolean(script) && !script.includes("no test specified"); // what `npm init` writes
}

const readManifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

/** The first line of the commit, and the title of the pull request. */
export function updateTitle({ name, current, target, folder }) {
  const where = folder === "." ? "" : ` in ${folder}`;
  return `Update ${name} from ${current ?? "an older version"} to ${target}${where}`;
}

/** The { name, target, folder } in such a title, or undefined for another title. */
export function parseUpdateTitle(title = "") {
  const [, name, target, folder = "."] = /^Update (\S+) from .+? to (\S+)(?: in (.+))?$/.exec(title) ?? [];
  return name && { name, target, folder };
}

function commitMessage(item) {
  const { risk, security, checks, dev } = item;
  const details = [
    `Risk: ${risk}`,
    dev ? "Dev dependency" : "",
    security ? `Security fix: ${security}` : "",
    `Build: ${checks.build}`,
    `Tests: ${checks.test}`,
  ];
  return [updateTitle(item), "-m", details.filter(Boolean).join("\n")];
}
