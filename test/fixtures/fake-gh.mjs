// Stands in for gh and GitHub. sandbox.js adds the #! line. FAKE_NPM_DIR holds:
//   github.json: the pull requests and labels, as { prs, labels }
//   gh.json, which says how to behave:
//     gate: { <branch>: [conclusions, one per request, the last one stays] }, null is "still running". Default: success
//     fail, killRun: ["pr create", ...]. The command is carried out first. killRun works once.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_NPM_DIR;
const args = process.argv.slice(2);
const command = args.slice(0, 2).join(" ");
const behaviour = readJson(join(dir, "gh.json"));
const github = readJson(join(dir, "github.json"));
const option = (name) => args[args.indexOf(name) + 1];
const git = (...gitArgs) => execFileSync("/usr/bin/git", gitArgs, { cwd: join(dir, "target"), encoding: "utf8" }).trim();
const current = () => github.prs.find(({ number }) => number === Number(args[2]));

const commands = {
  "pr list"() {
    const closed = args.includes("closed"); // which gh takes to include merged ones
    const isListed = ({ headRefName, state }) => (closed ? state !== "OPEN" : headRefName === option("--head"));
    return github.prs.filter(isListed).reverse();
  },
  "pr view"() {
    const pr = current();
    return { ...pr, comments: pr.comment ? [{ viewerDidAuthor: true, body: pr.comment }] : [] };
  },
  "pr create"() {
    const number = github.prs.length + 1;
    const headRefName = option("--head");
    const url = `https://github.com/test/target/pull/${number}`;
    const headRefOid = git("rev-parse", `refs/heads/${headRefName}`);
    const texts = { title: option("--title"), body: option("--body"), base: option("--base") };
    const isDraft = args.includes("--draft");
    const pr = { number, url, state: "OPEN", isDraft, isCrossRepository: false, headRefName, headRefOid, labels: [], ...texts };
    github.prs.push(pr);
    return url;
  },
  "pr ready": () => void (current().isDraft = false),
  "pr close": () => void Object.assign(current(), { state: "CLOSED", comment: option("--comment"), closedAt: new Date().toISOString() }),
  "pr edit"() {
    const names = option("--add-label").split(",");
    if (!names.every((name) => github.labels.includes(name))) exitWith("label not found");
    current().labels = names.map((name) => ({ name }));
  },
  "label create"() {
    if (github.labels.includes(args[2])) exitWith("already exists");
    github.labels.push(args[2]);
  },
};

const result = args[0] === "api" ? api(args[1]) : commands[command]();
writeFileSync(join(dir, "github.json"), JSON.stringify(github));
const name = args[0] === "api" ? "api" : command;
appendFileSync(join(dir, "gh-calls.txt"), `${name}\n`);
if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result));

if (behaviour.killRun?.includes(name) && !existsSync(join(dir, "gh-killed"))) {
  writeFileSync(join(dir, "gh-killed"), "");
  process.kill(process.ppid, "SIGKILL");
}
if (behaviour.fail?.includes(name)) exitWith(`${name} went wrong`);

function api(path) {
  const commit = /\/commits\/(\w+)/.exec(path)[1];
  if (!path.includes("/check-runs")) return { commit: { author: { email: git("log", "-1", "--format=%ae", commit) } } };
  const { headRefName } = github.prs.find(({ headRefOid }) => headRefOid === commit);
  const conclusions = behaviour.gate?.[headRefName] ?? ["success"];
  const asked = (github.asked ??= {});
  asked[headRefName] = (asked[headRefName] ?? 0) + 1;
  const conclusion = conclusions[Math.min(asked[headRefName], conclusions.length) - 1];
  return {
    check_runs: [
      { id: 2, app: { slug: "sonarqubecloud" }, status: conclusion ? "completed" : "in_progress", conclusion, output: { title: `Gate: ${conclusion}` } },
      { id: 3, app: { slug: "github-actions" }, status: "completed", conclusion: "success", output: { title: "Not the gate" } },
    ],
  };
}

function exitWith(message) {
  console.error(message);
  process.exit(1);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}
