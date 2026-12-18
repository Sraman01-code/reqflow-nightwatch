import { githubRepo } from "./config.js";

const GH_TIMEOUT_MS = 2 * 60_000;

/** Returns gh(...args), which runs the GitHub CLI on the target's repo and returns what it prints, or throws. */
export function githubCli({ config, repo, exec }) {
  const onRepo = ["--repo", githubRepo(config.target)];
  return async (group, action, ...args) => {
    const command = `gh ${group} ${action}`;
    const all = group === "api" ? [group, action, ...args] : [group, action, ...args, ...onRepo];
    const { exitCode, timedOut, stdout, output } = await exec(config.ghPath, all, {
      cwd: repo.dir,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      timeoutMs: GH_TIMEOUT_MS,
    });
    if (timedOut) throw new Error(`${command} timed out`);
    if (exitCode !== 0) throw new Error(`${command} failed: ${output.trim().slice(-500)}`);
    return stdout.trim();
  };
}
