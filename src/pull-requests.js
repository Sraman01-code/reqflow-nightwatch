import { TESTS_ONLY } from "./config.js";
import { isUnjudged, NO_SONAR_LABEL } from "./gatekeeper.js";
import { qualityGate } from "./gh.js";
import { isUpdateOf } from "./rejections.js";
import { BRANCH_PREFIX } from "./work-repo.js";

const FIELDS = "number,url,title,state,isDraft,headRefName,headRefOid,isCrossRepository,labels,closedAt";
const MAX_PRS = "1000";
const RISK_LABELS = ["green", "yellow"];

/**
 * The nightwatch/* pull requests of a GitHub target. They are read from GitHub once, when first needed.
 * `gateMode` is the target's "gate" setting. SonarQube Cloud is not asked about a "tests-only" target.
 */
export function nightwatchPullRequests({ gh, github, log, gateMode }) {
  let listed;
  /** All of them, newest first, or null when GitHub could not be asked. */
  const list = () => (listed ??= ask());

  async function ask() {
    try {
      const all = JSON.parse(await gh("pr", "list", "--state", "all", "--limit", MAX_PRS, "--json", FIELDS));
      // A stranger's fork can have a branch of the same name.
      return all.filter(({ isCrossRepository, headRefName }) => !isCrossRepository && headRefName.startsWith(BRANCH_PREFIX));
    } catch (error) {
      log("pull_requests.failed", { error: error.message });
      return null;
    }
  }

  return {
    list,

    /** What an item becomes when its pull request already waits for review, or undefined. */
    async waitingFor(item) {
      const pr = (await list())?.find((candidate) => isWaiting(candidate) && isUpdateOf(candidate, item));
      if (!pr) return undefined;
      const { number, url } = pr;
      return { status: "already-open", reason: `Already open since an earlier run: ${url}`, pr: { number, url } };
    },

    /** Logs how every open pull request is doing, and what changed since this run last looked. */
    async check() {
      const seen = lastSeen(log);
      const prs = ((await list()) ?? []).filter((pr) => (seen.has(pr.url) ? seen.get(pr.url).state === "OPEN" : isWaiting(pr)));
      for (const pr of prs) {
        const { number, url, title, state, labels } = pr;
        const before = seen.get(url);
        const about = { number, url, title };
        const names = labels.map(({ name }) => name);
        const isAsked = state === "OPEN" && gateMode !== TESTS_ONLY;
        const { conclusion } = isAsked ? await qualityGate({ gh, github, commit: pr.headRefOid }) : {};
        const unasked = names.includes(NO_SONAR_LABEL) ? TESTS_ONLY : null;
        const gate = conclusion ?? before?.gate ?? unasked; // no answer is no change

        if (state !== "OPEN") log("pr.changed", { ...about, change: state.toLowerCase() });
        else if (before?.gate && gate !== before.gate) log("pr.changed", { ...about, change: "gate", from: before.gate, to: gate });
        const risk = names.find((name) => RISK_LABELS.includes(name)) ?? null;
        const advisories = before?.advisories ?? (await advisoriesOf(number));
        log("pr.checked", { ...about, state, gate, risk, advisories });
      }
      return { checked: prs.length };
    },
  };

  async function advisoriesOf(number) {
    try {
      return advisoriesIn(JSON.parse(await gh("pr", "view", String(number), "--json", "body")).body);
    } catch (error) {
      log("pull_requests.failed", { error: error.message });
      return [];
    }
  }
}

const isWaiting = (pr) => pr.state === "OPEN" && !isUnjudged(pr);

/** How this run last saw each pull request of the target, by URL. Read from the log, so it survives a kill. */
function lastSeen(log) {
  const seen = new Map();
  for (const { event, repo, pr, url, state, gate, advisories } of log.all()) {
    if (repo !== log.context.repo) continue;
    if (event === "item.ready") seen.set(pr.url, { state: "OPEN", gate: "success", advisories: advisories ?? [] });
    if (event === "item.draft") seen.set(pr.url, { state: "OPEN", gate: TESTS_ONLY, advisories: advisories ?? [] });
    if (event === "pr.checked") seen.set(url, { state, gate, advisories });
  }
  return seen;
}

/** Reads back the advisories that Gatekeeper wrote in a pull request, as lines of "- <severity>: <title> <url>". */
export function advisoriesIn(body = "") {
  const [, section = ""] = body.split("### Security advisories");
  return section
    .split("\n")
    .filter((line) => line.startsWith("- ") && line.includes(": "))
    .map((line) => {
      const text = line.trim();
      const colon = text.indexOf(": ");
      const lastWord = text.slice(text.lastIndexOf(" ") + 1);
      const url = lastWord.startsWith("https://") ? lastWord : undefined;
      const title = text.slice(colon + 2, url ? text.length - url.length : undefined).trim();
      return { severity: text.slice(2, colon), title, url };
    });
}
