import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export const BASE = "refs/nightwatch/base"; // the commit every update starts from
export const BRANCH_PREFIX = "nightwatch/";
export const AUTHOR_EMAIL = "nightwatch@localhost";
const GIT_TIMEOUT_MS = 10 * 60_000;
const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0", // fail instead of waiting for a password all night
  GIT_AUTHOR_NAME: "Nightwatch",
  GIT_AUTHOR_EMAIL: AUTHOR_EMAIL,
  GIT_COMMITTER_NAME: "Nightwatch",
  GIT_COMMITTER_EMAIL: AUTHOR_EMAIL,
};

/**
 * Nightwatch's own clone of the target in `dir`. `exec` runs a command (see processes.js).
 * The target's git hooks are off: they look commands up on PATH and can change what gets committed.
 */
export function workRepo({ dir, gitPath, exec }) {
  const run = (args, cwd, location = []) =>
    exec(gitPath, ["-c", "core.hooksPath=/dev/null", ...location, ...args], {
      cwd,
      shownArgs: args, // keeps the log readable
      env: { ...process.env, ...GIT_ENV },
      timeoutMs: GIT_TIMEOUT_MS,
    });
  const check = (name, { exitCode, timedOut, stdout, output }) => {
    if (exitCode !== 0) throw new Error(`git ${name} ${timedOut ? "timed out" : "failed"}: ${output.trim()}`);
    return stdout.trim();
  };
  // Names the clone outright. Git would otherwise look for a repo in the parent folders, and find Nightwatch's own.
  const runHere = (args) => run(args, dir, [`--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`]);
  const git = async (args) => check(args[0], await runHere(args));
  const hasRef = async (ref) => (await runHere(["rev-parse", "--verify", "--quiet", ref])).exitCode === 0;

  const defaultBranch = async () =>
    (await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).replace(/^origin\//, "");
  const remoteCommit = async (branch) => {
    const ref = `refs/heads/${branch}`;
    const lines = (await git(["ls-remote", "origin", ref])).split("\n").map((line) => line.split("\t"));
    return lines.find(([, name]) => name === ref)?.[0];
  };
  /** Every write to the remote goes through here. */
  const assertMayPush = async (branch) => {
    if (!branch.startsWith(BRANCH_PREFIX)) throw new Error(`Refused to push to ${branch}: not a ${BRANCH_PREFIX}* branch`);
    if (branch === (await defaultBranch())) throw new Error(`Refused to push to ${branch}: it is the default branch`);
  };

  return {
    dir,
    git,
    defaultBranch,
    /** The commit a branch is at on the remote, or undefined when it is not there. */
    remoteCommit,

    /** Creates the branch on the remote. Fails if it is there already with another history. */
    async push(branch, commit) {
      await assertMayPush(branch);
      await git(["push", "--quiet", "origin", `${commit}:refs/heads/${branch}`]);
    },

    /** Deletes the branch on the remote, but only if it is at `commit`, so nobody else's work is lost. */
    async deleteRemote(branch, commit) {
      await assertMayPush(branch);
      if ((await remoteCommit(branch)) !== commit) return;
      const ref = `refs/heads/${branch}`;
      await git(["push", "--quiet", `--force-with-lease=${ref}:${commit}`, "origin", `:${ref}`]);
    },

    hasBranch: (branch) => hasRef(`refs/heads/${branch}`),

    async clone(target) {
      rmSync(dir, { recursive: true, force: true }); // left half-done by a killed run
      mkdirSync(dirname(dir), { recursive: true });
      check("clone", await run(["clone", "--depth", "1", "--", target, dir], dirname(dir)));
      await git(["update-ref", BASE, "HEAD"]);
    },

    /** Moves the base to the target's newest commit. Finished branches stay. */
    async refresh() {
      await this.reset();
      await git(["fetch", "--quiet", "--depth", "1", "origin", "HEAD"]);
      await git(["update-ref", BASE, "FETCH_HEAD"]);
      await this.reset();
    },

    /** False for a clone that was cut off, or is not there. */
    isComplete: async () => existsSync(join(dir, ".git")) && (await hasRef(BASE)),

    /** A git command that was killed leaves lock files that would block every later one. */
    removeGitLocks() {
      const gitDir = join(dir, ".git");
      if (!existsSync(gitDir)) return;
      for (const file of readdirSync(gitDir, { recursive: true })) {
        if (file.endsWith(".lock")) rmSync(join(gitDir, file), { force: true });
      }
    },

    /**
     * Back to a clean base commit. Also deletes every Nightwatch branch without a commit: committing is
     * the last thing an update does, so those are the failed and cut-off ones. Returns their names.
     */
    async reset() {
      await git(["checkout", "--quiet", "--force", "--detach", BASE]);
      await git(["clean", "-ffdxq"]);
      const format = "--format=%(refname:lstrip=2)";
      const list = await git(["for-each-ref", "--points-at", BASE, format, `refs/heads/${BRANCH_PREFIX}`]);
      const branches = list.split("\n").filter(Boolean);
      for (const branch of branches) await git(["branch", "--quiet", "-D", branch]);
      return branches;
    },
  };
}
