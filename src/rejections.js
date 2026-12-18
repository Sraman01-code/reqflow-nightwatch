import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { githubRepo } from "./config.js";
import { parseUpdateTitle } from "./fixer.js";
import { BRANCH_PREFIX } from "./work-repo.js";

/** How Nightwatch's own closing comments start. `importClosed` tells by them why a pull request was closed. */
export const CLOSED = "Closed by Nightwatch: ";
export const UNFINISHED = `${CLOSED}it could not finish this update.`;
export const REPLACED = "Replaced by a newer Nightwatch run.";

const PR_FIELDS = "number,url,title,state,headRefName,isCrossRepository,closedAt";
const MAX_PRS = "1000";

/**
 * The updates of `target` that were turned down, as { folder, name, version, reason, date }. Later runs skip
 * exactly those versions. One file holds the lists of all targets. A dry run never writes it.
 */
export function openRejections({ path, target, dryRun, log }) {
  const key = githubRepo(target)?.toLowerCase() ?? target;
  let all;
  const list = () => {
    all ??= readLists(path);
    return (all[key] ??= { clearedAt: null, items: [] });
  };
  const save = () => {
    if (dryRun) return;
    writeFileSync(`${path}.tmp`, `${JSON.stringify(all, null, 2)}\n`);
    renameSync(`${path}.tmp`, path); // in one go, so a kill cannot leave half a file
  };
  const find = ({ folder, name, target: version }) =>
    list().items.find((item) => item.folder === folder && item.name === name && item.version === version);

  return {
    /** Remembers an update. `reason` and `date` say why and when it was turned down. */
    add({ id, folder, name, target: version }, reason, date = new Date().toISOString()) {
      if (find({ folder, name, target: version })) return;
      const rejection = { folder, name, version, reason, date };
      list().items.push(rejection);
      save();
      log("rejection.saved", { id, ...rejection });
    },

    /** Empties the list. The date keeps pull requests closed before it from being imported again. */
    clear() {
      const removed = list().items.length;
      all[key] = { clearedAt: new Date().toISOString(), items: [] };
      save();
      log("rejections.cleared", { removed });
    },

    isBeforeClearing: (date) => Date.parse(date) <= Date.parse(list().clearedAt),

    /** What a turned-down item becomes, or undefined for any other. */
    skip(item) {
      const found = find(item);
      return found && { status: "skipped", reason: `Rejected on ${found.date.slice(0, 10)}: ${found.reason}` };
    },
  };
}

function readLists(path) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not valid JSON. Repair or delete it`);
  }
}

/**
 * Remembers the queue's updates whose pull request was closed on GitHub without merging. The ones Nightwatch
 * closed for its own reasons, to replace them or after an error, say nothing about the update and do not count.
 */
export async function importClosed({ gh, items, rejections, log }) {
  try {
    const prs = JSON.parse(await gh("pr", "list", "--state", "closed", "--limit", MAX_PRS, "--json", PR_FIELDS));
    for (const pr of prs) {
      const item = items.find((candidate) => isClosedUpdate(pr, candidate));
      if (!item || rejections.isBeforeClearing(pr.closedAt)) continue;
      const update = { ...item, target: parseUpdateTitle(pr.title).target };
      if (rejections.skip(update)) continue;
      const { comments } = JSON.parse(await gh("pr", "view", String(pr.number), "--json", "comments"));
      const own = comments.findLast(({ viewerDidAuthor, body }) => viewerDidAuthor && (body === REPLACED || body.startsWith(CLOSED)));
      if (own?.body === REPLACED || own?.body === UNFINISHED) continue;
      const why = own ? own.body.slice(CLOSED.length) : "Pull request closed without merging";
      rejections.add(update, `${why} (${pr.url})`, pr.closedAt);
    }
  } catch (error) {
    log("closed_prs.failed", { error: error.message });
  }
}

function isClosedUpdate({ state, title, headRefName, isCrossRepository }, { folder, name, target }) {
  if (state !== "CLOSED" || isCrossRepository) return false; // a merged one, or one from a stranger's fork
  const update = parseUpdateTitle(title);
  return (
    update?.name === name &&
    update.folder === folder &&
    (target === null || update.target === target) &&
    headRefName.startsWith(`${BRANCH_PREFIX}${name}-${update.target}`)
  );
}
