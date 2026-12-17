import { accessSync, constants, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";

const NODE_DIR = dirname(process.execPath);

/** Used when config.json names no path. Commands are never looked up on PATH, which could run a planted file. */
const DEFAULT_PATHS = {
  npm: join(NODE_DIR, "npm"), // the npm that ships with the running Node
  git: "/usr/bin/git",
  gh: "/usr/bin/gh",
};

/**
 * Returns the absolute path to run `name` ("npm", "git" or "gh") with, or throws. `override` is config.json's `<name>Path`.
 * The errors name the setting but do not repeat its value: config values stay out of terminal output and logs.
 */
export function resolveCommand(name, override) {
  const path = override ?? DEFAULT_PATHS[name];
  const setting = `"${name}Path"`;
  if (typeof path !== "string" || !isAbsolute(path)) {
    throw new Error(`${setting} must be an absolute path`);
  }
  if (!isExecutableFile(path)) {
    throw new Error(`${setting} is not an executable file. Set it to the absolute path of ${name} (default: ${DEFAULT_PATHS[name]})`);
  }
  return path;
}

/** npm is a script that starts with `#!/usr/bin/env node`, so this makes that find the running Node first. */
export const npmEnv = () => ({ ...process.env, PATH: [NODE_DIR, process.env.PATH].filter(Boolean).join(delimiter) });

function isExecutableFile(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
