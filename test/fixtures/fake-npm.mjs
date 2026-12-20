#!/usr/bin/env node
// Stands in for npm so the tests need no network. FAKE_NPM_DIR holds npm.json, which says how to behave:
//   outdated, audit: { <folder>: <JSON to print> }. Scout asks about dev dependencies in a folder <folder>-dev
//   newest: { <package>: <version that `npm update` finds> }
//   fail, hang, killRun: ["<command> <folder or package>"]. killRun works once, then hangs as a leftover would.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const dir = process.env.FAKE_NPM_DIR;
const killedFile = join(dir, "killed-by");
const behaviour = readJson(join(dir, "npm.json"));
const args = process.argv.slice(2);
const [command] = args;

if (command === "outdated" || command === "audit") {
  const folder = basename(process.cwd());
  step(`${command} ${folder}`);
  console.log(JSON.stringify(behaviour[command]?.[folder] ?? {}));
  process.exitCode = 1;
} else if (command === "run") {
  const script = args[1];
  step(`${script} ${readFileSync("node_modules/updated", "utf8")}`);
  writeFileSync(`${script}-output.txt`, "must not be committed");
} else {
  const lockOnly = args.includes("--package-lock-only");
  const [name, version = behaviour.newest?.[name]] = args.at(-1).split("@");
  const lock = readJson("package-lock.json");
  lock.packages[`node_modules/${name}`] = { version };
  writeJson("package-lock.json", lock);
  step(`${lockOnly ? "resolve" : command} ${name}`); // stopping here leaves half an update
  if (command === "install") {
    const manifest = readJson("package.json");
    const group = manifest.devDependencies?.[name] ? "devDependencies" : "dependencies";
    manifest[group][name] = `^${version}`;
    writeJson("package.json", manifest);
  }
  if (!lockOnly) {
    mkdirSync("node_modules", { recursive: true });
    writeFileSync("node_modules/updated", name);
  }
}

function step(name) {
  appendFileSync(join(dir, "npm-calls.txt"), `${name}\n`);
  if (behaviour.killRun?.includes(name) && !existsSync(killedFile)) {
    writeFileSync(killedFile, String(process.pid));
    process.kill(process.ppid, "SIGKILL");
    sleepForever();
  }
  if (behaviour.hang?.includes(name)) sleepForever();
  if (behaviour.fail?.includes(name)) {
    console.error(`${name} went wrong`);
    process.exit(1);
  }
}

function sleepForever() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeJson(file, json) {
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}
