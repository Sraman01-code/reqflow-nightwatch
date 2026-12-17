import { execFile } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { isGitUrl } from "./config.js";

const run = promisify(execFile);

/** Returns the repo's local path, cloning it into `cloneDir` first when the target is a git URL. */
export async function prepareRepo(target, cloneDir, gitPath) {
  if (!isGitUrl(target)) {
    if (!existsSync(target)) throw new Error(`Target repo not found: ${target}`);
    return target;
  }
  rmSync(cloneDir, { recursive: true, force: true }); // left half-done by a killed run
  await run(gitPath, ["clone", "--depth", "1", "--", target, cloneDir], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, // fail instead of waiting for a password all night
  });
  return cloneDir;
}

/** The package folders to scan, relative to the repo ("." is the root). */
export function findPackageFolders(repoDir, folders) {
  if (folders === "auto") return discover(repoDir, repoDir);
  return folders.map((folder) => {
    const path = relative(repoDir, resolve(repoDir, folder));
    if (path.startsWith("..") || isAbsolute(path)) throw new Error(`Folder is outside the target repo: ${folder}`);
    if (!existsSync(join(repoDir, path, "package.json"))) throw new Error(`No package.json in folder: ${folder}`);
    return path || ".";
  });
}

function discover(repoDir, dir) {
  const here = existsSync(join(dir, "package.json")) ? [relative(repoDir, dir) || "."] : [];
  const below = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith("."))
    .flatMap((entry) => discover(repoDir, join(dir, entry.name)));
  return [...here, ...below];
}
