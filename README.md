# reqflow-nightwatch

An overnight crew of AI agents that keeps [ReqFlow](https://reqflowapi.com)'s dependencies up to date while I sleep. Built for the WeMakeDevs **Night Shift** hackathon (Dec 17 to 23, 2026).

- Written with **Tirion** (Sonar's coding agent), with SonarQube Cloud checks
- Runs on **Omega** (Future AGI's framework for long-running agent teams)

> Status: skeleton. The agent code is being built with Tirion during the hackathon.

## The chore

ReqFlow has three parts (backend, frontend, desktop), each with its own `package.json`. Keeping all of them updated by hand is slow and easy to forget. Nightwatch does it overnight and only opens a pull request when the update is proven safe.

## The crew

| Agent | Job |
|---|---|
| **Scout** | Finds outdated and vulnerable packages in each part (`npm outdated`, `npm audit`) and builds the night's work queue. |
| **Fixer** | Takes one package at a time, updates it on its own branch, then runs the build and tests. |
| **Gatekeeper** | Runs the SonarQube check. Opens a pull request only if the build, the tests and SonarQube all pass. Otherwise it rolls the change back and writes down why. |
| **Reporter** | Writes the morning report: what got updated, what failed and why, and what needs a human. |

## Built to survive the night

- **One package update = one saved Omega step.** If the process is killed mid-run, it restarts from the last saved step and never redoes finished work (the pull-the-plug test).
- **Unattended 6h+ runs** on my Ubuntu server.
- **Timestamped run log** for every run in [`runs/`](runs/).
- **Target repo is set in config**, so it can point at any Node repo, not only ReqFlow.

## Run it

Requires Node.js 22.18+.

```sh
npm install
npm run scout   # dry run: scan the target, print the work queue, log what Fixer would do
npm run fix     # the real run, when config.json has "dryRun": false
npm test
```

Scout and Fixer are built so far. To use another config file, put it in this folder and add `-- --config <file>`.

Settings are in `config.json`:

| Key | Meaning |
|---|---|
| `target` | Repo path (relative to `config.json`) or git URL. A URL with a token or password in it is refused |
| `folders` | `"auto"` for every folder with a `package.json`, or a list such as `["backend", "frontend"]` |
| `maxPullRequestsPerNight` | Pull request limit (takes effect once Gatekeeper exists) |
| `timeBudgetMinutes` | Items not started within this time are deferred |
| `stepTimeoutMinutes` | Time limit for each `install`, `build` and `test` of one update. Default: 15, 15 and 30 |
| `dryRun` | Look, but change nothing. `npm run scout` always sets this |
| `npmPath` | Optional absolute path to npm. Default: the npm next to the running Node |
| `gitPath` | Optional absolute path to git. Default: `/usr/bin/git` |

Commands are never looked up on `PATH`. If npm or git is not at its path, the run stops with an error.

Risk levels: **green** is a patch, **yellow** a minor, **red** a major (including security fixes that need one).

### What Fixer does

A real run clones the target's current commit into `work/<run-id>/`. Your own checkout is never touched, and nothing is pushed. For each queue item, Fixer:

1. creates the branch `nightwatch/<package>-<new-version>` (plus `-<folder>` if another folder's update has that name)
2. updates that one package with npm
3. runs the folder's `build` and `test` scripts, if it has them
4. commits `package.json` and the lockfile if everything passed, or deletes the branch and logs why not

The finished branches wait in `work/<run-id>/`. Delete that folder once you no longer need them.

A real run executes the updated packages' install scripts and the target's build and tests **with your user's permissions**. The log in `runs/` keeps the end of each command's output, so read it before you commit it.

### If a run is killed

Run the same command again: it continues from the last finished step (branch, install, build, test or commit) of the item it was on, as long as the config is unchanged and the time budget has not run out. Otherwise a new run starts, and the next real run deletes the half-done branch.

Only one run can be active at a time. The lock is released by the operating system when a run ends or is killed, so it never needs cleaning up.

## Other AI tools used

Tirion is the main coding tool for this project. Also used:

- **Claude**: set up this repo skeleton (README, license, package.json, folder layout) and helped plan the project. No agent logic was written with Claude.

## License

MIT
