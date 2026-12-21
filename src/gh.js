import { githubRepo } from "./config.js";
import { publicTail } from "./home.js";

const GH_TIMEOUT_MS = 2 * 60_000;
const SONAR_APP = "sonarqubecloud"; // the GitHub app behind the check. A check's name alone could be anyone's

/** The newest SonarQube Cloud check on a commit, as { conclusion, title }. A failed request counts as "no result yet". */
export async function qualityGate({ gh, github, commit }) {
  try {
    const { check_runs: checks } = JSON.parse(await gh("api", `repos/${github}/commits/${commit}/check-runs?per_page=100`));
    const [newest] = checks.filter(({ app }) => app?.slug === SONAR_APP).sort((a, b) => b.id - a.id);
    if (!newest) return { title: "no check" };
    return { conclusion: newest.conclusion, title: newest.output?.title ?? newest.status };
  } catch (error) {
    return { title: error.message };
  }
}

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
    if (exitCode !== 0) throw new Error(`${command} failed: ${publicTail(output.trim(), 500)}`);
    return stdout.trim();
  };
}
