import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isGitUrl } from "./config.js";

/**
 * Returns the folder to scan. A dry run reads a local target in place. Otherwise the target is cloned
 * into `repo`, so Fixer updates the very commit Scout scanned and never touches the target itself.
 * A later cycle of the same night only fetches what is new.
 */
export async function prepareRepo({ target, dryRun }, repo) {
  const isLocal = !isGitUrl(target);
  if (isLocal && !existsSync(target)) throw new Error(`Target repo not found: ${target}`);
  if (isLocal && dryRun) return target;
  if (await repo.isComplete()) await repo.refresh();
  else await repo.clone(target);
  return repo.dir;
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
    .filter((entry) => !existsSync(join(dir, entry.name, ".git"))) // another repo, such as a clone in work/
    .flatMap((entry) => discover(repoDir, join(dir, entry.name)));
  return [...here, ...below];
}
