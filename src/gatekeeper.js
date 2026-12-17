import { setTimeout as sleep } from "node:timers/promises";
import { githubRepo } from "./config.js";
import { updateTitle } from "./fixer.js";
import { AUTHOR_EMAIL } from "./work-repo.js";

const LABEL = "nightwatch";
const LABEL_COLORS = { [LABEL]: "5319e7", green: "0e8a16", yellow: "fbca04" };
const SONAR_APP = "sonarqubecloud"; // the GitHub app behind the check. A check's name alone could be anyone's
const GH_TIMEOUT_MS = 2 * 60_000;
const POLL_MS = 15_000;
const PR_FIELDS = "number,url,state,isDraft,isCrossRepository,headRefOid,labels";

/** What becomes of an item, by what is in its `gate.result`. */
const STATUS = {
  passed: "ready",
  failed: "rejected",
  timeout: "rejected",
  error: "failed",
  held: "held", // no pull request, a human has to look
  exists: "already-open",
};

/**
 * The steps after Fixer's, for each item it committed (see fixerSteps). Once an item has a `gate` result
 * the steps in between pass it on, and `verdict` acts on it. None when the target is not on GitHub.
 */
export function gatekeeperSteps({ config, repo, exec, log }) {
  const github = githubRepo(config.target);
  if (!github) return {};
  if (config.dryRun) return { plan_pr: async (item) => planOnly(item, config, log) };

  const gh = async (...args) => {
    const { exitCode, timedOut, stdout, output } = await exec(config.ghPath, args, {
      cwd: repo.dir,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      timeoutMs: GH_TIMEOUT_MS,
    });
    const command = `gh ${args.slice(0, 2).join(" ")}`;
    if (timedOut) throw new Error(`${command} timed out`);
    if (exitCode !== 0) throw new Error(`${command} failed: ${output.trim().slice(-500)}`);
    return stdout.trim();
  };
  const onRepo = ["--repo", github];

  /** Every pull request ever opened from this branch, newest first. A fork can have a branch of the same name. */
  const pullRequests = async (branch) => {
    const list = await gh("pr", "list", ...onRepo, "--head", branch, "--state", "all", "--json", PR_FIELDS);
    return JSON.parse(list).filter(({ isCrossRepository }) => !isCrossRepository);
  };
  const pullRequestOf = async ({ branch, commit }) =>
    (await pullRequests(branch)).find(({ headRefOid }) => headRefOid === commit);

  const steps = {
    async push(item) {
      const { id, risk, branch, commit } = item;
      if (risk === "red") return decided("held", "Major update: a human has to decide");
      const opened = new Set(log.read("open_pr.finished").map((event) => event.id));
      opened.delete(id);
      if (opened.size >= config.maxPullRequestsPerNight) {
        return decided("held", `The limit of ${config.maxPullRequestsPerNight} pull requests per night is reached`);
      }

      const remote = await repo.remoteCommit(branch);
      if (remote === commit) return {}; // a run killed right after pushing has done this already
      if (remote) {
        const earlier = (await pullRequests(branch)).find(({ state }) => state === "OPEN");
        if (earlier && !isUnjudged(earlier)) return decided("exists", `Already open since an earlier run: ${earlier.url}`);
        await assertOwnCommit(remote);
        await withdraw({ branch, commit: remote, pr: earlier }, "Replaced by a newer Nightwatch run.");
      }
      await repo.push(branch, commit);
      return {};
    },

    async open_pr(item) {
      const existing = await pullRequestOf(item); // from before this run was killed
      const { number, url } = existing ?? (await openDraft(item));
      return { pr: { number, url, openedAt: Date.now() } };
    },

    async gate({ commit, pr }) {
      const minutes = config.stepTimeoutMinutes.gate;
      const giveUpAt = pr.openedAt + minutes * 60_000;
      for (;;) {
        const left = giveUpAt - Date.now();
        const { conclusion, title } = await sonarCheck(commit);
        if (conclusion === "success") return decided("passed", title);
        if (conclusion === "failure") return decided("failed", title);
        if (left <= 0) return decided("timeout", `No quality gate result within ${minutes} minutes (last seen: ${title})`);
        await sleep(Math.min(left, POLL_MS, (minutes * 60_000) / 20));
      }
    },
  };

  return {
    ...Object.fromEntries(Object.entries(steps).map(([name, work]) => [name, recorded(name, work, log)])),

    /** The last step. Makes the pull request ready for review, or takes it and its branch off GitHub again. */
    async verdict(item) {
      if (item.status !== "fixed") return item;
      const { result, reason } = item.gate;
      const settled = { ...item, status: STATUS[result], reason };
      try {
        if (settled.status === "ready") await release(item);
        if (settled.status === "rejected") await withdraw(item, `Closed by Nightwatch: ${reason}`);
        // The error itself can name local paths, so it stays in the log.
        if (settled.status === "failed") await withdraw(item, "Closed by Nightwatch: it could not finish this update.");
      } catch (error) {
        Object.assign(settled, { status: "failed", reason: `${reason}. Then: ${error.message}` });
      }
      log(`item.${settled.status}`, settled);
      return settled;
    },
  };

  async function openDraft(item) {
    const content = ["--title", updateTitle(item), "--body", pullRequestBody(item, log.runId)];
    const target = ["--base", await repo.defaultBranch(), "--head", item.branch];
    const output = await gh("pr", "create", ...onRepo, "--draft", ...target, ...content);
    const [url, number] = /https:\/\/\S+\/pull\/(\d+)/.exec(output) ?? [];
    if (!url) throw new Error("gh pr create printed no pull request link");
    return { number: Number(number), url };
  }

  /** The newest SonarQube Cloud check on a commit. A failed request counts as "no result yet". */
  async function sonarCheck(commit) {
    try {
      const { check_runs: checks } = JSON.parse(await gh("api", `repos/${github}/commits/${commit}/check-runs?per_page=100`));
      const [newest] = checks.filter(({ app }) => app?.slug === SONAR_APP).sort((a, b) => b.id - a.id);
      if (!newest) return { title: "no check" };
      return { conclusion: newest.conclusion, title: newest.output?.title ?? newest.status };
    } catch (error) {
      return { title: error.message };
    }
  }

  async function release({ commit, pr, risk }) {
    const number = String(pr.number);
    if ((await stateOf(pr, commit)) !== "OPEN") throw new Error(`Someone else closed ${pr.url}`);
    await gh("pr", "ready", number, ...onRepo);
    for (const label of [LABEL, risk]) {
      // Fails when the label exists. Any other problem shows up when it is added.
      await gh("label", "create", label, ...onRepo, "--color", LABEL_COLORS[label]).catch(() => {});
    }
    await gh("pr", "edit", number, ...onRepo, "--add-label", `${LABEL},${risk}`);
  }

  /** Closes the pull request, if there is one, and deletes the remote branch if it still is at `commit`. */
  async function withdraw({ branch, commit, pr }, comment) {
    const open = pr ?? (await pullRequestOf({ branch, commit }));
    if (open && (await stateOf(open, commit)) === "OPEN") {
      await gh("pr", "close", String(open.number), ...onRepo, "--comment", comment);
    }
    await repo.deleteRemote(branch, commit);
  }

  /** OPEN, CLOSED or MERGED. Throws when the pull request no longer is at the commit Nightwatch tested. */
  async function stateOf({ number, url }, commit) {
    const { state, headRefOid } = JSON.parse(await gh("pr", "view", String(number), ...onRepo, "--json", PR_FIELDS));
    if (headRefOid !== commit) throw new Error(`Someone else pushed to ${url}, so it was left alone`);
    return state;
  }

  async function assertOwnCommit(commit) {
    const { commit: details } = JSON.parse(await gh("api", `repos/${github}/commits/${commit}`));
    if (details.author.email !== AUTHOR_EMAIL) throw new Error("The branch exists on GitHub with someone else's commit");
  }
}

const decided = (result, reason) => ({ gate: { result, reason } });

/** Left behind by a killed run that was not continued. One that passed the gate is not a draft, or has the label. */
const isUnjudged = ({ isDraft, labels }) => isDraft && !labels.some(({ name }) => name === LABEL);

/** Never throws: a failed Omega run could not be resumed. An error goes to `verdict`, which cleans up. */
const recorded = (name, work, log) => async (item) => {
  if (item.status !== "fixed" || item.gate) return item;
  log(`${name}.started`, { id: item.id });
  try {
    const done = await work(item);
    log(`${name}.finished`, { id: item.id, ...done });
    return { ...item, ...done };
  } catch (error) {
    log(`${name}.failed`, { id: item.id, error: error.message });
    return { ...item, ...decided("error", error.message) };
  }
};

function planOnly(item, { maxPullRequestsPerNight }, log) {
  const would =
    item.risk === "red"
      ? ["open no pull request: a human has to decide on a major update"]
      : [
          `push the branch and open a draft pull request, if fewer than ${maxPullRequestsPerNight} were opened`,
          "wait for the SonarQube Cloud quality gate",
          `mark it ready with the labels ${LABEL} and ${item.risk} if the gate passes, close it and delete the branch if not`,
        ];
  log("pull_request.planned", { id: item.id, would });
  return item;
}

function pullRequestBody({ name, folder, current, target, bump, risk, advisories = [], checks }, runId) {
  const rows = [
    ["Package", `\`${name}\` in \`${folder === "." ? "the repo root" : folder}\``],
    ["Old version", current ?? "unknown"],
    ["New version", target],
    ["Risk", `${risk} (${bump})`],
    ["Build", checks.build],
    ["Tests", checks.test],
    ["Nightwatch run", runId],
  ];
  const fixed = advisories.map(({ severity, title, url }) => `- ${plain(severity)}: ${plain(title)} ${plain(url)}`.trim());
  return [
    "| Update | |",
    "|---|---|",
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
    "",
    "### Security advisories",
    ...(fixed.length > 0 ? fixed : ["None known for the old version."]),
  ].join("\n");
}

/** Advisory text comes from the registry: no markup, no mentions, one line. */
const plain = (text = "") => text.replace(/[\r\n`<>[\]@|*]/g, " ").trim();
