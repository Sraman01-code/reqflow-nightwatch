# reqflow-nightwatch

An overnight crew of AI agents that keeps [ReqFlow](https://reqflowapi.com)'s dependencies up to date while I sleep. Built for the WeMakeDevs **Night Shift** hackathon (Dec 17 to 23, 2026).

- Written with **Tirion** (Sonar's coding agent), with SonarQube Cloud checks
- Runs on **Omega** (Future AGI's framework for long-running agent teams)

> Status: Scout, Fixer, Gatekeeper and Reporter work. The agent code is being built with Tirion during the hackathon.

## The chore

ReqFlow has three parts (backend, frontend, desktop), each with its own `package.json`. Keeping all of them updated by hand is slow and easy to forget. Nightwatch does it overnight and only opens a pull request when the update is proven safe.

## The crew

| Agent | Job |
|---|---|
| **Scout** | Finds outdated and vulnerable packages in each part (`npm outdated`, `npm audit`) and builds the night's work queue. |
| **Fixer** | Takes one package at a time, updates it on its own branch, then runs the build and tests. |
| **Gatekeeper** | Opens a draft pull request once the build and tests pass, and waits for the SonarQube Cloud quality gate. If it passes, the pull request is marked ready for review. Otherwise it is closed, its branch is deleted and the reason is logged. |
| **Reporter** | An LLM agent that writes the morning report: what got updated, what failed and why, and what needs a human. Every fact and number comes from the run log. |

## Built to survive the night

- **One package update = one saved Omega step.** If the process is killed mid-run, it restarts from the last saved step and never redoes finished work (the pull-the-plug test).
- **Unattended 6h+ runs** on my Ubuntu server, from 23:00 to 07:00 by default, on Omega schedules.
- **Timestamped run log** for every run in [`runs/`](runs/), with a heartbeat every 4 minutes.
- **Target repos are set in config**, so it can point at any Node repos, not only ReqFlow.

## Run it

Requires Node.js 22.18+.

```sh
npm install
npm run scout   # dry run: scan the target, print the work queue, log what the agents would do
npm run fix     # one real run, when config.json has "dryRun": false
npm run night   # the whole night shift, also with "dryRun": false
npm run night -- --start now --end +60m   # a test night of one hour, starting now
npm run report -- --run <run-id>   # the report of a run that was killed and never continued
npm test
```

To use another config file, put it in this folder and add `-- --config <file>`.

Settings are in `config.json`:

| Key | Meaning |
|---|---|
| `target` | Repo path (relative to `config.json`) or git URL. A URL with a token or password in it is refused |
| `targets` | Instead of `target`: a list of them, each a string or `{ "target": "..." }` with its own `gate`, `private`, `maxPullRequestsPerNight` and `maxItemsPerCycle`. A night works through them one by one in every cycle |
| `gate` | Per target: `"sonarcloud"` (default) waits for the SonarQube Cloud quality gate. `"tests-only"` is for repos it cannot analyse: no SonarQube check runs, and pull requests stay drafts. With a single `target`, put it next to it |
| `night` | `start` and `end` in local time, and `cycleMinutes`. Default: `"23:00"`, `"07:00"` and 30 |
| `folders` | `"auto"` for every folder with a `package.json`, or a list such as `["backend", "frontend"]`, which every target must have |
| `private` | Per target: `true` keeps everything about it but counts out of `runs/*.jsonl` and `reports/`. Default: `false`. With a single `target`, put it next to it |
| `maxPullRequestsPerNight` | Most pull requests one run or night opens over all targets, including those it closes again. In a target: a lower limit for that one |
| `maxItemsPerCycle` | Most updates of one target that a night tries in one cycle. The rest waits for the next cycles. Default: 5, or set it per target |
| `timeBudgetMinutes` | For `npm run fix`: items not started within this time are deferred. A night has its end time instead |
| `stepTimeoutMinutes` | Time limit for each `install`, `build` and `test` of one update, for its quality `gate`, and for the model to write the `report`. Default: 15, 15, 30, 20 and 10 |
| `reporter.model` | `<provider>:<model>` for the report. Default: `ollama:qwen2.5:3b`. `null` writes a plain report without a model |
| `clearRejections` | `true` forgets the rejected updates once at the start of every run or night, so set it back to `false` afterwards. Default: `false` |
| `dryRun` | Look, but change nothing. `npm run scout` always sets this |
| `npmPath` | Optional absolute path to npm. Default: the npm next to the running Node |
| `gitPath` | Optional absolute path to git. Default: `/usr/bin/git` |
| `ghPath` | Absolute path to the GitHub CLI, needed for a GitHub target. Default: `/usr/bin/gh` |

Commands are never looked up on `PATH`. If npm, git or a needed gh is not at its path, the run stops with an error.

Dev dependencies are marked `dev` in the queue and the report.

Risk levels: **green** is a patch, **yellow** a minor, **red** a major (including security fixes that need one).

### The night shift

```sh
systemd-inhibit --what=sleep:idle:handle-lid-switch npm run night -- --config night.json
```

`systemd-inhibit` keeps the computer awake. Run it in `tmux`, so closing the terminal does not end the night.

Started before the start time, it waits. Started during the night, it joins at once. Then, until the end time:

- **Every `cycleMinutes`** it goes over all targets. Scout looks for newly published versions and advisories, and Gatekeeper looks again at the open `nightwatch/*` pull requests and logs which were merged, closed or got another quality gate result. It only records these, it does not act on them. Updates it already dealt with this night are not done again; one that failed to install or build gets one more try.
- **Every 4 minutes** it logs a heartbeat that says what it is doing.
- **A target that fails**, for example because GitHub is down, is logged and tried again in the next cycle.

At the end time no new update is started. The one in progress is finished first, which can take as long as its step timeouts. Then Reporter writes one report over the whole night.

Omega's durable-task schedules decide when cycles, heartbeats and the end are due. Omega has no timer of its own, so Nightwatch sets one for the next due moment. A cycle that takes longer than `cycleMinutes` is followed by the next one at once, and cycles missed while the computer was off are not made up for. Cycles never overlap.

Once the pull request limit is reached, Fixer stops working on that target's other updates, also on red ones. They are left for later and counted in the report.

`--start` takes `now` or a time such as `23:00`, and `--end` a time or a length such as `+60m` or `+8h`. They replace `night.start` and `night.end` of the config. If a night was killed, the same command continues it until its original end time.

### Private targets

`runs/*.jsonl` and `reports/` are meant to be published. For a target with `"private": true` they only have the name of each event, its time and counts, such as "Private target: 4 updates tested, 2 draft PRs opened". The target itself is called "private target". Reporter's model does not get to see more than that either.

The full log of every run is in `runs/private/`, with a full report if there were private targets. Git ignores that folder. `.omega/` and `work/` also have details, and are ignored too.

### What Fixer does

A real run clones the target's current commit into `work/<run-id>/` (a night into a numbered folder in there for each target). Your own checkout is never touched. For each queue item, Fixer:

1. creates the branch `nightwatch/<package>-<new-version>` (plus `-<folder>` if another folder's update has that name)
2. updates that one package with npm
3. runs the folder's `build` and `test` scripts, if it has them
4. commits `package.json` and the lockfile if everything passed, or deletes the branch and logs why not

The finished branches wait in `work/<run-id>/`. Delete that folder once you no longer need them.

A real run executes the updated packages' install scripts and the target's build and tests **with your user's permissions**. The log in `runs/` keeps the end of each command's output, so read it before you commit it. In `runs/*.jsonl` and `reports/` your home folder is written as `~`.

### What Gatekeeper does

It only works when `target` is a GitHub URL. Log in once with `gh auth login` and `gh auth setup-git`, and turn on SonarQube Cloud's automatic analysis for the repo. For each update Fixer committed, Gatekeeper:

1. pushes the branch. Only `nightwatch/*` branches can be pushed, never the default branch
2. opens a draft pull request with the versions, risk, security advisories and build and test results
3. waits for the SonarQube Cloud quality gate. Only an explicit pass counts
4. passed: marks it ready for review, with the labels `nightwatch` and the risk level
5. failed or timed out: closes it, deletes the remote branch and logs why

With `"gate": "tests-only"`, steps 3 to 5 are replaced: the pull request stays a **draft**, with the labels `nightwatch`, `no-sonar-gate` and the risk level, and is never marked ready for review. The pull request and the morning report both say that no SonarQube check ran.

Use `"sonarcloud"` only for repos that SonarQube Cloud really analyses. Without a result, every update times out, is closed and is remembered as rejected.

Red updates, and those past the limit, get a log entry but no pull request. An update that already has a pull request waiting for review is left alone, and the report lists it with its advisories. Branches with someone else's commits are never overwritten or deleted.

### Rejected updates are remembered

Nightwatch stores the package, folder, version, reason and date in `.omega/rejections.json` when:

- an update fails or times out in its tests
- a `nightwatch/*` pull request is closed without merging, by the quality gate, a gate timeout or a person. Scout asks GitHub for these at the start of each run

Later runs skip exactly that version in that folder, and show it in the queue with the reason. A newer version is tried as usual. Failed installs and builds, and pull requests Nightwatch closed because of its own errors, are tried again.

If the target's tests are broken before any update, every update fails them and is remembered. Fix the tests, then run once with `clearRejections`.

### What Reporter does

The last step of a real run writes `reports/<run-id>.md` and a standalone `reports/<run-id>.html`, from the public log `runs/<run-id>.jsonl` and nothing else. Our own code writes every fact, link and number. The model sees a short extract of the log and only words the paragraph under the summary, one sentence per update (at most 8, failures first).

Each sentence is checked against the log. It is replaced by a plain one if it names another package, tells the wrong outcome, contains a link or a number that is not in the log for that update, or brings up a subject the log does not mention for it, such as security or a crash. These checks cannot catch every wrong word, so the exact reason for each refusal is always in the report as well.

If the model fails, times out or writes nothing usable, the report is written without it and says why. A run that fails also leaves a report. A run that was killed has none until it is continued.

To use an API model, set `reporter.model` to, for example, `anthropic:claude-sonnet-4-6` or `openai:gpt-4o-mini`, and put the key in the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), never in the config. The extract, with package names and the end of test output, is then sent to that provider. Install scripts and tests run with the same environment, so use a key with a spending limit. For Ollama on another machine, set `OLLAMA_HOST`.

### If a run is killed

Run the same command again: it continues from the last finished step (branch, install, build, test, commit, push, pull request, gate or verdict) of the item it was on, or at the report, as long as the config is unchanged and the time budget has not run out. Otherwise a new run starts, and the next real run deletes the half-done branch. A draft pull request that was left open is replaced when a later run makes the same update.

A night continues as the same night: same log, same report. It keeps the settings it started with. Started again after the end time, it does no more work and only writes the report. To get a report without continuing, use `npm run report -- --run <run-id>`; it needs only the public log in `runs/`.

Only one run or night can be active at a time. The lock is released by the operating system when a run ends or is killed, so it never needs cleaning up.

## Other AI tools used

Tirion is the main coding tool for this project. Also used:

- **Claude**: set up this repo skeleton (README, license, package.json, folder layout) and helped plan the project. No agent logic was written with Claude.

## License

MIT
