# Nightwatch

**An overnight AI agent crew that keeps your dependencies up to date and only opens PRs it can prove are safe.**

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=Sraman01-code_reqflow-nightwatch&metric=alert_status)](https://sonarcloud.io/project/overview?id=Sraman01-code_reqflow-nightwatch)

"Prove" means something specific here: the update installs, your build and tests pass, and SonarQube Cloud's quality gate passes. Only then is a pull request marked ready for review. Nothing is ever merged for you.

Built for the WeMakeDevs **Night Shift** hackathon, written with **Tirion**, running on **Omega**. I made it for my own product, [ReqFlow](https://reqflowapi.com), but it works on any npm repo on GitHub.

## Results from a real night

Run `2026-12-20T18-33-40-580Z`, unattended, on three repos. Every number below comes from the [run log](runs/2026-12-20T18-33-40-580Z.jsonl) and the [morning report](reports/2026-12-20T18-33-40-580Z.md).

| | |
|---|---|
| Total time | **7 h 26 min** |
| Cycles finished | **15**, one every 30 min |
| Heartbeats | **112**, longest gap **4 min** |
| Crashes | **0** |
| PRs ready for review | **6**, all passed SonarQube Cloud |
| Draft PRs on a private repo | **9**, no details in the public log or report |
| Major updates held for a human | **3**, even though their tests passed |

**The 6 PRs on [nightwatch-legacy-api](https://github.com/Sraman01-code/nightwatch-legacy-api)**, a demo API I pinned to old versions on purpose:

| PR | Update | Risk | Worst advisory it fixes |
|---|---|---|---|
| [#1](https://github.com/Sraman01-code/nightwatch-legacy-api/pull/1) | cors 2.8.5 → 2.8.6 | green | none |
| [#2](https://github.com/Sraman01-code/nightwatch-legacy-api/pull/2) | dayjs 1.11.0 → 1.11.23 | green | none |
| [#3](https://github.com/Sraman01-code/nightwatch-legacy-api/pull/3) | express 4.17.1 → 4.22.3 | yellow | high |
| [#4](https://github.com/Sraman01-code/nightwatch-legacy-api/pull/4) | joi 17.6.0 → 17.13.9 | yellow | high |
| [#5](https://github.com/Sraman01-code/nightwatch-legacy-api/pull/5) | lodash 4.17.20 → 4.18.1 | yellow | high |
| [#6](https://github.com/Sraman01-code/nightwatch-legacy-api/pull/6) | morgan 1.10.0 → 1.12.1 | yellow | moderate |

**What it didn't do:**

- **Held:** jsonwebtoken 9.0.3, uuid 14.0.3 and helmet 9.0.0. They passed their tests, but a major update is a human's decision.
- **Refused:** serve-static, because npm found no newer version in the allowed range.
- **Skipped:** chalk 6.0.1, because it had failed its tests on an earlier run.

**Reading the night honestly:** the limit of 15 PRs was reached in cycle 2. The other 13 cycles rescanned every repo and rechecked the open PRs, but opened nothing new.

The committed files were edited twice after the night, without changing any result: my home folder is now `~` in the log ([618f046](https://github.com/Sraman01-code/reqflow-nightwatch/commit/618f046)), and one security header changed in the HTML report ([d36e045](https://github.com/Sraman01-code/reqflow-nightwatch/commit/d36e045)).

## The crew

| Agent | What it does | What it hands on |
|---|---|---|
| **Scout** | Runs `npm outdated` and `npm audit` in every package folder and gives each update a risk level | A queue, lowest risk first |
| **Fixer** | Works in its own clone. One update, one branch: install, build, test, commit | A committed branch, or the reason it failed |
| **Gatekeeper** | Pushes the branch, opens a draft PR and waits for the SonarQube Cloud quality gate | A PR ready for review, or a closed one with the reason |
| **Reporter** | Writes the morning report from the public run log alone | Markdown and standalone HTML in `reports/` |

**Only Reporter uses an LLM**, a local one by default. Scout, Fixer and Gatekeeper are plain code, on purpose: whether an update is safe should not depend on a model's opinion.

```mermaid
flowchart TD
    clock["Omega schedules: cycles, heartbeats, end of night"] --> scout
    subgraph cycle["Every cycle, for each repo in turn"]
        scout["Scout: npm outdated + npm audit"] -->|"queue, lowest risk first"| fixer["Fixer: branch, install, build, test, commit"]
        fixer -->|"committed branch"| gate["Gatekeeper: push, draft PR, quality gate"]
    end
    fixer -->|"failed"| dropped["Branch deleted, reason logged"]
    gate -->|"gate passed"| ready["PR ready for review"]
    gate -->|"gate failed or timed out"| closed["PR closed, branch deleted"]
    gate -->|"repo without SonarQube"| draft["PR stays a draft"]
    gate -->|"major update"| human["No PR, held for a human"]
    cycle --> log[("Run log")]
    log -->|"at the end of the night"| reporter["Reporter: facts from the log, wording from the model"]
    reporter --> report["Morning report"]
```

**How they hand off on Omega:** each repo in each cycle is one Omega workflow. An update travels through Fixer's and Gatekeeper's steps as a small JSON item, and each step adds its result. Omega saves a checkpoint after every step. Reporter is an Omega agent in a last workflow of its own.

## Why you can trust it

- **Risk levels:** green is a patch, yellow a minor, red a major. Red never gets a PR, even if every test passes.
- **It never touches `main`:** it works in its own clone, can only push `nightwatch/*` branches, and refuses the default branch. It never merges, and never overwrites a branch with someone else's commits.
- **PR limits:** one for the whole night, plus an optional one per repo. Once a limit is reached, Fixer stops testing too.
- **Rejection memory:** a version that failed its tests, or whose PR was closed without merging, is skipped from then on. A newer version gets a fresh chance.
- **Private repos stay private:** the public log and report only get event names, times and counts. In the real night, that was 1,332 log lines about the private repo. The details go to `runs/private/`, which Git ignores.
- **Absolute command paths:** `npm`, `git` and `gh` are never looked up on `PATH`, so a planted file cannot take their place.
- **The model is fact-checked:** in an early trial, the local model turned a failed test into a "critical security issue". So code now writes every fact and number, and each sentence from the model is checked against the log. If it names the wrong package, outcome, number or subject, a plain sentence replaces it. That made-up security issue is now [a test case](test/report-check.test.js).

## Pull the plug

The real night had no crash, so try it yourself. It takes about 4 minutes and needs Linux, Node.js 22.18 or newer, Git, and internet access for the npm registry. No GitHub account, SonarQube or Ollama.

```sh
git clone https://github.com/Sraman01-code/reqflow-nightwatch
cd reqflow-nightwatch
npm install
npm run demo
```

`npm run demo` makes a sample repo with six old packages in `demo/`, which Git ignores, and runs a real night of 3 minutes on it: real npm, real Git, real tests, one cycle a minute. Nothing is pushed: Gatekeeper uses a local gate and only logs the pull request it would open. You see every step and every checkpoint as it is saved:

```text
08:42:31  Night 2026-12-22T03-12-31-424Z: 22 Dec 2026, 08:42 to 22 Dec 2026, 08:45
08:42:32  scout      scanned .: 6 outdated, 3 security fixes
08:42:32               checkpoint 5 saved
08:42:32  scout      queue: 2 to work on now, 4 left for later cycles
08:42:32               checkpoint 6 saved
08:42:32  fixer      minimist 1.2.8: branch done (0.0 s)
08:42:32               checkpoint 7 saved
08:42:32  fixer      minimist 1.2.8: install...
```

**1. Pull the plug** while it runs, in either way:

- press **Ctrl+C**, or
- in a second terminal, in the same folder: `kill -9 $(cat demo/demo.pid)`

**2. Run `npm run demo` again.** Its first line after the intro says where it goes on, and how much it won't do again:

```text
08:42:34  Resuming night 2026-12-22T03-12-31-424Z from the install step of minimist 1.2.8, skipping 4 finished steps (7 checkpoints saved)
08:42:34  heartbeat  waiting for the next cycle at 08:42:34
08:42:34  Cycle 1, continued
08:42:34  fixer      minimist 1.2.8: install...
08:42:34  fixer      minimist 1.2.8: install done (0.5 s)
08:42:34               checkpoint 8 saved
```

The checkpoint count goes on from where it stopped. If you killed it between two cycles, it says so: `from the wait after cycle 1`.

**3. Wait for the end.** The night keeps its original end time. Then it prints the morning report's path and summary, and checks that no work was done twice:

```text
08:45:31  Morning report: demo/reports/2026-12-22T03-12-31-424Z.md and demo/reports/2026-12-22T03-12-31-424Z.html
08:45:31  0 pull requests ready for review, 4 pull requests logged but not opened (demo), 1 update refused, 0 skipped, 2 things for a human to look at. The run was cut off and resumed 2 times.
08:45:31  Steps that ran twice: 1 (the install step of minimist), cut off by 2 kills. Every other step ran once.
```

What the night does with the six packages: `minimist`, `dayjs`, `semver` and `ms` pass and get a logged pull request, `uuid` 14 passes its tests but is held for a human because it is a major update, and `chalk` 6 fails the tests and is refused and remembered.

The report's last section, "Crashes and resumes", names the step it was cut off in. Kill and restart as often as you like. If you restart after the end time, it goes straight to the report.

**Good to know:**

- Each update takes about a second, so most of the 3 minutes is waiting for the next cycle. A kill then resumes "from the wait after cycle 1", with no step repeated. To cut off a step, kill it in the first seconds of a cycle.
- After a `kill -9`, your shell prints `Killed`. Ctrl+C prints `Stopped.` and how to continue.
- When the night is over, `npm run demo` only shows where the report is. To watch it again from the start: `npm run demo -- --reset`.

**How it works:** each update passes through these steps, and Omega saves a checkpoint after each one:

`branch → install → build → test → commit → clean up → push → open PR → quality gate → verdict`

A restarted night reads its checkpoints, skips every finished step and repeats only the one that was cut off. Steps are safe to repeat: Fixer starts a cut-off install from a clean copy, and before it opens a PR, Gatekeeper looks for the one it may already have opened. A command a killed run left behind, such as a half-done `npm install`, is stopped first.

The same is tested on a full 8-hour night with a fake clock, killed in the middle of an update, in about 10 seconds:

```sh
node --test --test-name-pattern="full 8-hour night" test/night.test.js
```

## Quick start

You need Linux, Node.js 22.18 or newer, and Git. For GitHub repos you also need the [GitHub CLI](https://cli.github.com). [Ollama](https://ollama.com) is optional: without it, the report is written in plain sentences.

```sh
git clone https://github.com/Sraman01-code/reqflow-nightwatch
cd reqflow-nightwatch
npm install
npm run scout                      # safe first look: scans this repo, changes nothing
```

Then set up your own repos:

```sh
gh auth login && gh auth setup-git
ollama pull qwen2.5:3b             # optional
cp night.example.json night.json   # then fill in your repos, and the path that `which gh` prints
```

There are no secrets in the config: GitHub access comes from your `gh` login, and a URL with a token in it is refused. Use `"sonarcloud"` only for repos you have imported into SonarQube Cloud, and `"tests-only"` for the rest.

| Command | What it does |
|---|---|
| `npm run scout -- --config night.json` | Dry run: prints the queue, changes nothing |
| `npm run fix -- --config night.json` | One real pass over every repo |
| `npm run night -- --config night.json` | The whole night, 23:00 to 07:00 by default |
| `npm run night -- --config night.json --start now --end +60m` | A one-hour night, starting now |
| `npm run report -- --run <run-id>` | Rebuilds a report from the log alone |
| `npm run demo` | A 3-minute night on a sample repo in `demo/`, see [Pull the plug](#pull-the-plug). `-- --reset` starts it again |
| `npm test` | All tests, without network access |

For a real night, run it in `tmux` and keep the computer awake:

```sh
systemd-inhibit --what=sleep:idle:handle-lid-switch npm run night -- --config night.json
```

> **Real runs execute code.** Install scripts, builds and tests run with your user's permissions. Read a log before you publish it.

<details>
<summary><b>All settings</b></summary>

Without `--config`, commands use `config.json`. Another config file has to be in this folder.

| Key | Meaning |
|---|---|
| `target` | One repo: a path, relative to the config file, or a Git URL |
| `targets` | Or a list of them. Each is a string, or an object with `target` and its own `gate`, `private`, `maxPullRequestsPerNight` and `maxItemsPerCycle` |
| `gate` | `"sonarcloud"` (default) waits for the quality gate. With `"tests-only"` no SonarQube check runs, and PRs stay drafts labelled `no-sonar-gate` |
| `private` | `true` keeps everything but counts out of the public log and report. Default: `false` |
| `night` | `start` and `end` in local time, and `cycleMinutes`. Default: `"23:00"`, `"07:00"` and 30. `--start` and `--end` replace the times |
| `folders` | `"auto"` for every folder with a `package.json`, or a list that every repo must have |
| `maxPullRequestsPerNight` | Most PRs in one night over all repos, including those it closes again |
| `maxItemsPerCycle` | Most updates of one repo that a night tries in one cycle. Default: 5 |
| `timeBudgetMinutes` | For `npm run fix`: updates not started by then are left out. Required, but a night uses its end time instead |
| `stepTimeoutMinutes` | Limits for `install`, `build`, `test`, `gate` and `report`. Default: 15, 15, 30, 20 and 10 |
| `reporter.model` | `<provider>:<model>`. Default: `ollama:qwen2.5:3b`. `null` uses no model |
| `clearRejections` | `true` forgets all rejected versions when a run starts. Set it back afterwards |
| `dryRun` | Look, but change nothing |
| `npmPath`, `gitPath`, `ghPath` | Absolute paths. Default: the npm next to the running Node, `/usr/bin/git` and `/usr/bin/gh` |

For an API model, set `reporter.model` to, for example, `anthropic:claude-sonnet-4-6`, and put the key in the environment, never in the config. The provider then sees package names and the end of failed test output from your public repos, but nothing about private ones. I have only tested this with Ollama.

</details>

## How Tirion and SonarQube were used

**Tirion**, Sonar's coding agent, wrote the agent code and its tests, from the first Scout to the night shift. I set the goals and reviewed the results.

**SonarQube Cloud** has two jobs here. It is part of the product, as the gate each PR has to pass. It also checks this repo: the quality gate is [green on `main`](https://sonarcloud.io/project/overview?id=Sraman01-code_reqflow-nightwatch).

Real problems it caught in our own code:

| What Sonar found | What we changed |
|---|---|
| [S4036](https://rules.sonarsource.com/javascript/RSPEC-4036/): `npm` was looked up on `PATH`. Gate failed | `npm` and `git`, and later `gh`, only run by absolute path ([8dfbbc6](https://github.com/Sraman01-code/reqflow-nightwatch/commit/8dfbbc6)) |
| S8786: a slow, backtracking regex that ran on model output | Replaced with a plain text search ([0ba7546](https://github.com/Sraman01-code/reqflow-nightwatch/commit/0ba7546)) |
| S9383: errors in scheduled jobs were not handled. Gate failed | The night now stops with an error and can be continued ([503db06](https://github.com/Sraman01-code/reqflow-nightwatch/commit/503db06)) |
| S7039: the HTML report allowed any inline style. Gate failed | Only its own style sheet is allowed, by hash ([d36e045](https://github.com/Sraman01-code/reqflow-nightwatch/commit/d36e045)) |

## Known limits

- **"Safe" is only as good as your tests.** An update that breaks something no test covers can still pass.
- **One full night so far.** Nothing crashed during it, so resuming is proven by tests and trials, not by that night.
- **It doesn't read your own CI.** A PR can be ready for review while another check on it fails.
- **PRs are tested one by one, not together.** They all start from the same commit, so merging one can cause a lockfile conflict in the next.
- **No sandbox.** Updated packages run their install scripts as your user.
- **`tests-only` PRs get no SonarQube check.** They stay drafts and say so.
- **Broken tests look like bad updates.** If your tests already fail, every update is rejected until you fix them and run once with `clearRejections`.
- **The local model adds little.** In the real night it worded 1 of the 8 summary sentences; code wrote the rest. That one was clumsy but passed the check, which catches wrong facts, not bad writing.
- **Narrow scope:** npm only, PRs on GitHub only, the default branch only, and only tested on Linux.

## Other AI tools used

- **Claude:** planning and the repo skeleton.
- **Claude Code:** server setup only, no agent code.

## License

MIT
