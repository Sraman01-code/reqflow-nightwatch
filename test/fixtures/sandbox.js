import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const GIT = "/usr/bin/git";
const RUN_SCOUT = join(import.meta.dirname, "run-scout.js");
const RUN_NIGHT = join(import.meta.dirname, "run-night.js");
const RUN_DEMO = join(import.meta.dirname, "run-demo.js");

/** The `npm outdated` entry of a package at 1.0.0 with a newer version. */
export const newer = (version) => ({ current: "1.0.0", wanted: version, latest: version });

/**
 * A temporary Nightwatch folder next to a target repo with `folders`, and a stand-in npm that behaves as
 * `npm` says (see fake-npm.mjs). Every package in `npm.outdated` is a dependency at 1.0.0, or a dev dependency when
 * it is listed under "<folder>-dev".
 * With `gh` the target counts as a GitHub repo, and a stand-in gh behaves as `gh` says (see fake-gh.mjs).
 */
export function sandbox(t, npm, { folders = ["backend", "frontend"], changes = {}, gh } = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), "nightwatch-"));
  const path = (...parts) => join(rootDir, ...parts);
  t.after(() => {
    if (existsSync(path("killed-by"))) stop(Number(readFileSync(path("killed-by"), "utf8")));
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const target = path("target");
  const git = (dir, ...args) => execFileSync(GIT, args, { cwd: dir, encoding: "utf8" }).trim();

  const makeRepo = (dir, inFolders) => {
    for (const folder of inFolders) {
      const [names, devNames] = [folder, `${folder}-dev`].map((key) => Object.keys(npm.outdated?.[key] ?? {}));
      const ranges = (list) => Object.fromEntries(list.map((name) => [name, "^1.0.0"]));
      const manifest = {
        scripts: { build: "build", test: "test" },
        dependencies: ranges(names),
        ...(devNames.length > 0 && { devDependencies: ranges(devNames) }),
      };
      const packages = Object.fromEntries([
        ...names.map((name) => [`node_modules/${name}`, { version: "1.0.0" }]),
        ...devNames.map((name) => [`node_modules/${name}`, { version: "1.0.0", dev: true }]),
      ]);
      mkdirSync(join(dir, folder), { recursive: true });
      writeFileSync(join(dir, folder, "package.json"), JSON.stringify(manifest));
      writeFileSync(join(dir, folder, "package-lock.json"), JSON.stringify({ packages }));
    }
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    git(dir, "init", "--quiet", "--initial-branch=main");
    git(dir, "add", ".");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init");
    return dir;
  };
  makeRepo(target, folders);

  const npmPath = path("fake-npm.mjs");
  writeFileSync(npmPath, readFileSync(join(import.meta.dirname, "fake-npm.mjs")), { mode: 0o755 });
  const behave = (behaviour) => writeFileSync(path("npm.json"), JSON.stringify(behaviour));
  behave(npm);

  const config = {
    target,
    folders: "auto",
    maxPullRequestsPerNight: 5,
    timeBudgetMinutes: 60,
    stepTimeoutMinutes: { install: 1, build: 1, test: 1, gate: 1, report: 1 },
    dryRun: false,
    clearRejections: false,
    reporter: { model: null },
    npmPath,
    gitPath: GIT,
    ghPath: null,
    ...(gh && fakeGitHub(path, gh)),
    ...changes,
  };
  const command = (changed, env) => [
    process.execPath,
    ["--disable-warning=ExperimentalWarning", RUN_SCOUT, rootDir, JSON.stringify({ ...config, ...changed })],
    {
      encoding: "utf8",
      // Nothing is on PATH, so a command run by its bare name fails.
      env: { ...process.env, PATH: path("empty"), OMEGA_HOME: path("omega-home"), FAKE_NPM_DIR: rootDir, ...env },
    },
  ];
  const names = (dir) => (existsSync(path(dir)) ? readdirSync(path(dir)).sort() : []);
  const runs = () => names("runs").filter((file) => file.endsWith(".jsonl")); // without the folder private/
  const lines = (file) => (existsSync(path(file)) ? readFileSync(path(file), "utf8").trim().split("\n") : []);

  return {
    path,
    git,
    target,
    /** Makes another target repo with these folders and returns its path. */
    makeRepo: (name, inFolders) => makeRepo(path(name), inFolders),
    behave,
    /** Runs Nightwatch to its end, or until it is killed. */
    run: (changed) => spawnSync(...command(changed)),
    /** Runs a night from 23:00 to 07:00 UTC on a fake clock (see run-night.js), to its end or until it is killed. */
    night(plan, changed) {
      const { target: only, ...rest } = config;
      const night = { start: "23:00", end: "07:00", cycleMinutes: 30 };
      const [node, args, options] = command({}, { TZ: "UTC" });
      const settings = JSON.stringify({ ...rest, targets: [only], night, ...changed });
      return spawnSync(node, [args[0], RUN_NIGHT, rootDir, settings, JSON.stringify(plan)], options);
    },
    /** Runs `npm run demo` in this folder on a fake clock (see run-demo.js), to its end or until it is killed. */
    demo(plan) {
      const [node, args, options] = command({}, { TZ: "UTC" });
      return spawnSync(node, [args[0], RUN_DEMO, rootDir, JSON.stringify({ npmPath, gitPath: GIT, ...plan })], options);
    },
    /** Starts Nightwatch and returns the process. */
    start: (changed, env) => spawn(...command(changed, env)),
    /** Like `run`, but lets the test do something meanwhile. `onStart` gets the process. */
    async runAside(changed, env, onStart = () => {}) {
      const child = spawn(...command(changed, env));
      const output = { stdout: "", stderr: "" };
      for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => (output[name] += text));
      onStart(child);
      const [status, signal] = await once(child, "close");
      return { status, signal, ...output };
    },
    /** The newest report, as { markdown, html }. */
    report() {
      const files = names("reports").slice(-2);
      const read = (type) => readFileSync(path("reports", files.find((file) => file.endsWith(type))), "utf8");
      return { markdown: read(".md"), html: read(".html") };
    },
    reports: () => names("reports"),
    rejections: () => Object.values(JSON.parse(readFileSync(path(".omega", "rejections.json"), "utf8"))).flatMap(({ items }) => items),
    runs,
    npmCalls: () => lines("npm-calls.txt"),
    ghCalls: () => lines("gh-calls.txt"),
    /** What each `git push` was asked to push. */
    pushes: () => lines("git-pushes.txt"),
    github: () => JSON.parse(readFileSync(path("github.json"), "utf8")),
    /** Changes pull request `number`, as a person on GitHub would. */
    changePr(number, fields) {
      const github = JSON.parse(readFileSync(path("github.json"), "utf8"));
      Object.assign(github.prs.find((pr) => pr.number === number), fields);
      writeFileSync(path("github.json"), JSON.stringify(github));
    },
    events: () => runs().flatMap((file) => lines(join("runs", file)).map((line) => JSON.parse(line))),
    /** The clone of the newest run, and the Nightwatch branches in it. */
    clone: () => path("work", names("work").at(-1)),
    branches: (dir) => git(dir, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/nightwatch/").split("\n").filter(Boolean),
  };
}

/** Config for a target on GitHub. git really runs, but reaches the local target under the GitHub URL. */
function fakeGitHub(path, behaviour) {
  const target = "https://github.com/test/target";
  const gitPath = path("fake-git");
  const killed = path("git-killed");
  const kill = behaviour.killRun?.includes("push") ? `[ -e ${killed} ] || { : > ${killed}; kill -9 $PPID; }` : ":";
  const script = `#!/bin/sh
${GIT} -c "url.file://${path("target")}.insteadOf=${target}" "$@" || exit
case " $* " in *" push "*)
  for last; do :; done
  echo "$last" >> ${path("git-pushes.txt")}
  ${kill} ;;
esac
`;
  writeFileSync(gitPath, script, { mode: 0o755 });

  const ghPath = path("fake-gh.mjs");
  const source = readFileSync(join(import.meta.dirname, "fake-gh.mjs"), "utf8");
  writeFileSync(ghPath, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  writeFileSync(path("gh.json"), JSON.stringify(behaviour));
  writeFileSync(path("github.json"), JSON.stringify({ prs: behaviour.prs ?? [], labels: ["green"] }));
  return { target, gitPath, ghPath };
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
