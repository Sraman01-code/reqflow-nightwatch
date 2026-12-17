import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const GIT = "/usr/bin/git";
const RUN_SCOUT = join(import.meta.dirname, "run-scout.js");

/** The `npm outdated` entry of a package at 1.0.0 with a newer version. */
export const newer = (version) => ({ current: "1.0.0", wanted: version, latest: version });

/**
 * A temporary Nightwatch folder next to a target repo with `folders`, and a stand-in npm that behaves as
 * `npm` says (see fake-npm.mjs). Every package in `npm.outdated` is a dependency at 1.0.0.
 */
export function sandbox(t, npm, { folders = ["backend", "frontend"], changes = {} } = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), "nightwatch-"));
  const path = (...parts) => join(rootDir, ...parts);
  t.after(() => {
    if (existsSync(path("killed-by"))) stop(Number(readFileSync(path("killed-by"), "utf8")));
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const target = path("target");
  const git = (dir, ...args) => execFileSync(GIT, args, { cwd: dir, encoding: "utf8" }).trim();

  for (const folder of folders) {
    const names = Object.keys(npm.outdated?.[folder] ?? {});
    const manifest = {
      scripts: { build: "build", test: "test" },
      dependencies: Object.fromEntries(names.map((name) => [name, "^1.0.0"])),
    };
    const packages = Object.fromEntries(names.map((name) => [`node_modules/${name}`, { version: "1.0.0" }]));
    mkdirSync(join(target, folder), { recursive: true });
    writeFileSync(join(target, folder, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(target, folder, "package-lock.json"), JSON.stringify({ packages }));
  }
  writeFileSync(join(target, ".gitignore"), "node_modules/\n");
  git(target, "init", "--quiet", "--initial-branch=main");
  git(target, "add", ".");
  git(target, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init");

  const npmPath = path("fake-npm.mjs");
  writeFileSync(npmPath, readFileSync(join(import.meta.dirname, "fake-npm.mjs")), { mode: 0o755 });
  const behave = (behaviour) => writeFileSync(path("npm.json"), JSON.stringify(behaviour));
  behave(npm);

  const config = {
    target,
    folders: "auto",
    maxPullRequestsPerNight: 5,
    timeBudgetMinutes: 60,
    stepTimeoutMinutes: { install: 1, build: 1, test: 1 },
    dryRun: false,
    npmPath,
    gitPath: GIT,
    ...changes,
  };
  const command = (changed) => [
    process.execPath,
    ["--disable-warning=ExperimentalWarning", RUN_SCOUT, rootDir, JSON.stringify({ ...config, ...changed })],
    {
      encoding: "utf8",
      // Nothing is on PATH, so a command run by its bare name fails.
      env: { ...process.env, PATH: path("empty"), OMEGA_HOME: path("omega-home"), FAKE_NPM_DIR: rootDir },
    },
  ];
  const names = (dir) => (existsSync(path(dir)) ? readdirSync(path(dir)).sort() : []);
  const lines = (file) => (existsSync(path(file)) ? readFileSync(path(file), "utf8").trim().split("\n") : []);

  return {
    path,
    git,
    target,
    behave,
    /** Runs Nightwatch to its end, or until it is killed. */
    run: (changed) => spawnSync(...command(changed)),
    /** Starts Nightwatch and returns the process. */
    start: (changed) => spawn(...command(changed)),
    runs: () => names("runs"),
    npmCalls: () => lines("npm-calls.txt"),
    events: () => names("runs").flatMap((file) => lines(join("runs", file)).map((line) => JSON.parse(line))),
    /** The clone of the newest run, and the Nightwatch branches in it. */
    clone: () => path("work", names("work").at(-1)),
    branches: (dir) => git(dir, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/nightwatch/").split("\n").filter(Boolean),
  };
}

function stop(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already stopped by the run that continued.
  }
}

/** The result a finished run printed. */
export function resultOf({ status, stdout, stderr }) {
  if (status !== 0) throw new Error(`Nightwatch exited with ${status}: ${stderr}`);
  return JSON.parse(stdout);
}
