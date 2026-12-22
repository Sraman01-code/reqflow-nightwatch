import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { githubRepo, LOCAL_GATE, TESTS_ONLY } from "./config.js";
import { LOCKFILES, updateTitle } from "./fixer.js";
import { githubCli, qualityGate } from "./gh.js";
import { CLOSED, REPLACED, UNFINISHED } from "./rejections.js";
import { AUTHOR_EMAIL, BASE } from "./work-repo.js";

const LABEL = "nightwatch";
export const NO_SONAR_LABEL = "no-sonar-gate";
const LABEL_COLORS = { [LABEL]: "5319e7", [NO_SONAR_LABEL]: "d93f0b", green: "0e8a16", yellow: "fbca04" };
const POLL_MS = 15_000;
const PR_FIELDS = "number,url,state,isDraft,isCrossRepository,headRefOid,labels";

/** What becomes of an item, by what is in its `gate.result`. */
const STATUS = {
  passed: "ready",
  unchecked: "draft", // no SonarQube check ran, so it is never marked as ready
  failed: "rejected",
  timeout: "rejected",
  error: "failed",
  held: "held", // no pull request, a human has to look
  exists: "already-open",
};

/**
 * The steps after Fixer's, for each item it committed (see fixerSteps). Once an item has a `gate` result
 * the steps in between pass it on, and `verdict` acts on it. None when the target is not on GitHub.
 * With the gate mode "tests-only" nothing asks SonarQube Cloud, and the pull request stays a draft.
 * With "local" nothing leaves this computer: see localGatekeeperSteps.
 */
export function gatekeeperSteps({ config, repo, exec, log, rejections, limitReached }) {
  if (config.gate === LOCAL_GATE) return config.dryRun ? {} : localGatekeeperSteps({ repo, log, rejections });
  const github = githubRepo(config.target);
  if (!github) return {};
  if (config.dryRun) return { plan_pr: async (item) => planOnly(item, config, log) };

  const gh = githubCli({ config, repo, exec });

  /** Every pull request ever opened from this branch, newest first. A fork can have a branch of the same name. */
  const pullRequests = async (branch) => {
    const list = await gh("pr", "list", "--head", branch, "--state", "all", "--json", PR_FIELDS);
    return JSON.parse(list).filter(({ isCrossRepository }) => !isCrossRepository);
  };
  const pullRequestOf = async ({ branch, commit }) =>
    (await pullRequests(branch)).find(({ headRefOid }) => headRefOid === commit);

  const steps = {
    async push(item) {
      const { risk, branch, commit } = item;
      if (risk === "red") return decided("held", "Major update: a human has to decide");
      const limit = limitReached(branch); // Fixer stops before this, but this is where it really matters
      if (limit) return decided("held", limit);

      const remote = await repo.remoteCommit(branch);
      if (remote === commit) return {}; // a run killed right after pushing has done this already
      if (remote) {
        const earlier = (await pullRequests(branch)).find(({ state }) => state === "OPEN");
        if (earlier && !isUnjudged(earlier)) {
          const { number, url } = earlier;
          return { ...decided("exists", `Already open since an earlier run: ${url}`), pr: { number, url } };
        }
        await assertOwnCommit(remote);
        await withdraw({ branch, commit: remote, pr: earlier }, REPLACED);
      }
      await repo.push(branch, commit);
      return {};
    },

    async open_pr(item) {
      const existing = await pullRequestOf(item); // from before this run was killed
      const { number, url } = existing ?? (await openDraft(item));
      return { pr: { number, url, branch: item.branch, openedAt: log.now() } };
    },

    async gate({ commit, pr }) {
      if (config.gate === TESTS_ONLY) return decided("unchecked", `No SonarQube check ran: the gate of this target is "${TESTS_ONLY}"`);
      const minutes = config.stepTimeoutMinutes.gate;
      const giveUpAt = pr.openedAt + minutes * 60_000;
      for (;;) {
        const left = giveUpAt - log.now();
        const { conclusion, title } = await qualityGate({ gh, github, commit });
        if (conclusion === "success") return decided("passed", title);
        if (conclusion === "failure") return decided("failed", title);
        if (left <= 0) return decided("timeout", `No quality gate result within ${minutes} minutes (last seen: ${title})`);
        await sleep(Math.min(left, POLL_MS, (minutes * 60_000) / 20));
      }
    },
  };

  return {
    ...Object.fromEntries(Object.entries(steps).map(([name, work]) => [name, recorded(name, work, log)])),

    /** The last step. Makes the pull request ready for review, keeps it a draft, or takes it and its branch off GitHub. */
    async verdict(item) {
      if (item.status !== "fixed") return item;
      const { result, reason } = item.gate;
      const settled = { ...item, status: STATUS[result], reason };
      try {
        if (settled.status === "ready") await release(item);
        if (settled.status === "draft") await addLabels(item, [LABEL, NO_SONAR_LABEL, item.risk]);
        if (settled.status === "rejected") {
          await withdraw(item, `${CLOSED}${reason}`);
          rejections.add(item, `${reason} (${item.pr.url})`);
        }
        // The error itself can name local paths, so it stays in the log.
        if (settled.status === "failed") await withdraw(item, UNFINISHED);
      } catch (error) {
        Object.assign(settled, { status: "failed", reason: `${reason}. Then: ${error.message}` });
      }
      log(`item.${settled.status}`, settled);
      return settled;
    },
  };

  async function openDraft(item) {
    const content = ["--title", updateTitle(item), "--body", pullRequestBody(item, { runId: log.runId, gate: config.gate })];
    const target = ["--base", await repo.defaultBranch(), "--head", item.branch];
    const output = await gh("pr", "create", "--draft", ...target, ...content);
    const [url, number] = /https:\/\/\S+\/pull\/(\d+)/.exec(output) ?? [];
    if (!url) throw new Error("gh pr create printed no pull request link");
    return { number: Number(number), url };
  }

  async function release(item) {
    await assertOpen(item);
    await gh("pr", "ready", String(item.pr.number));
    await addLabels(item, [LABEL, item.risk]);
  }

  async function addLabels(item, labels) {
    await assertOpen(item);
    for (const label of labels) {
      // Fails when the label exists. Any other problem shows up when it is added.
      await gh("label", "create", label, "--color", LABEL_COLORS[label]).catch(() => {});
    }
    await gh("pr", "edit", String(item.pr.number), "--add-label", labels.join(","));
  }

  async function assertOpen({ commit, pr }) {
    if ((await stateOf(pr, commit)) !== "OPEN") throw new Error(`Someone else closed ${pr.url}`);
  }

  /** Closes the pull request, if there is one, and deletes the remote branch if it still is at `commit`. */
  async function withdraw({ branch, commit, pr }, comment) {
    const open = pr ?? (await pullRequestOf({ branch, commit }));
    if (open && (await stateOf(open, commit)) === "OPEN") {
      await gh("pr", "close", String(open.number), "--comment", comment);
    }
    await repo.deleteRemote(branch, commit);
  }

  /** OPEN, CLOSED or MERGED. Throws when the pull request no longer is at the commit Nightwatch tested. */
  async function stateOf({ number, url }, commit) {
    const { state, headRefOid } = JSON.parse(await gh("pr", "view", String(number), "--json", PR_FIELDS));
    if (headRefOid !== commit) throw new Error(`Someone else pushed to ${url}, so it was left alone`);
    return state;
  }

  async function assertOwnCommit(commit) {
    const { commit: details } = JSON.parse(await gh("api", `repos/${github}/commits/${commit}`));
    if (details.author.email !== AUTHOR_EMAIL) throw new Error("The branch exists on GitHub with someone else's commit");
  }
}

/**
 * Gatekeeper for the demo, which needs no GitHub account and no SonarQube. Nothing is pushed: the pull request it
 * would open is logged instead, after a local gate that checks the commit only changes package.json and the lockfile.
 * Fixer has already run the build and tests by then. Major updates are held, as always.
 */
function localGatekeeperSteps({ repo, log, rejections }) {
  const steps = {
    async push({ risk }) {
      if (risk === "red") return decided("held", "Major update: a human has to decide");
      return { pushed: false }; // the demo keeps everything on this computer
    },

    async open_pr(item) {
      const title = updateTitle(item);
      const body = pullRequestBody(item, { runId: log.runId, gate: LOCAL_GATE });
      log("pr.would_open", { id: item.id, branch: item.branch, title, body });
      return { pr: { number: null, url: null, branch: item.branch, title, logged: true } };
    },

    async gate({ folder, commit }) {
      const changed = (await repo.git(["diff", "--name-only", "-z", BASE, commit])).split("\0").filter(Boolean);
      const isUpdate = (file) => file === join(folder, "package.json") || LOCKFILES.includes(basename(file));
      const other = changed.filter((file) => !isUpdate(file));
      if (changed.length === 0) return decided("failed", "Local gate: the commit changes nothing");
      if (other.length > 0) return decided("failed", `Local gate: the commit also changes ${other.join(", ")}`);
      return decided("local", "Local gate passed: only package.json and the lockfile changed, after the build and tests passed");
    },
  };
  const STATUSES = { local: "logged", held: "held", failed: "rejected", error: "failed" };
  return {
    ...Object.fromEntries(Object.entries(steps).map(([name, work]) => [name, recorded(name, work, log)])),
    async verdict(item) {
      if (item.status !== "fixed") return item;
      const { result, reason } = item.gate;
      const settled = { ...item, status: STATUSES[result], reason };
      if (settled.status === "rejected") rejections.add(item, reason);
      log(`item.${settled.status}`, settled);
      return settled;
    },
  };
}

const decided = (result, reason) => ({ gate: { result, reason } });

/** Left behind by a killed run that was not continued. One that Gatekeeper finished is not a draft, or has the label. */
export const isUnjudged = ({ isDraft, labels }) => isDraft && !labels.some(({ name }) => name === LABEL);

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

function planOnly(item, { maxPullRequestsPerNight, gate }, log) {
  if (item.status !== "planned") return item;
  const verdict =
    gate === TESTS_ONLY
      ? [`leave it a draft with the labels ${LABEL}, ${NO_SONAR_LABEL} and ${item.risk}: no SonarQube check runs`]
      : [
          "wait for the SonarQube Cloud quality gate",
          `mark it ready with the labels ${LABEL} and ${item.risk} if the gate passes, close it and delete the branch if not`,
        ];
  const would =
    item.risk === "red"
      ? ["open no pull request: a human has to decide on a major update"]
      : [`push the branch and open a draft pull request, if fewer than ${maxPullRequestsPerNight} were opened`, ...verdict];
  log("pull_request.planned", { id: item.id, would });
  return item;
}

function pullRequestBody({ name, folder, current, target, bump, risk, advisories = [], checks, dev }, { runId, gate }) {
  const isChecked = gate !== TESTS_ONLY;
  const warning = [
    "> [!WARNING]",
    "> **No SonarQube check ran on this pull request.** Only the build and tests below were run, if the package has any.",
    "> It stays a draft: review the update yourself before you merge it.",
    "",
  ];
  const rows = [
    ["Package", `\`${name}\` in \`${folder === "." ? "the repo root" : folder}\``],
    ...(dev ? [["Used for", "development only"]] : []),
    ["Old version", current ?? "unknown"],
    ["New version", target],
    ["Risk", `${risk} (${bump})`],
    ["Build", checks.build],
    ["Tests", checks.test],
    ...(isChecked ? [] : [["SonarQube", "**not checked**"]]),
    ...(gate === LOCAL_GATE ? [["Quality gate", "local check only (demo)"]] : []),
    ["Nightwatch run", runId],
  ];
  const fixed = advisories.map(({ severity, title, url }) => `- ${plain(severity)}: ${plain(title)} ${plain(url)}`.trim());
  return [
    ...(isChecked ? [] : warning),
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
