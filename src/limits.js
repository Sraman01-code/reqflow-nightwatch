/**
 * Why no more pull requests may be opened for the target of `log` this night, or undefined. Read from the log, so it
 * also counts those from before a kill. The pull request of `branch` itself does not count.
 */
export function pullRequestLimit({ log, config }, branch) {
  const { maxPullRequestsPerNight, targetPullRequestLimit } = config;
  const isOwn = ({ repo }) => repo === log.context.repo;
  const opened = log.read("open_pr.finished").filter((entry) => entry.pr && !(isOwn(entry) && entry.pr.branch === branch));
  const count = (entries) => new Set(entries.map(({ pr }) => pr.url)).size;

  if (count(opened) >= maxPullRequestsPerNight) {
    return `The limit of ${maxPullRequestsPerNight} pull requests per night is reached`;
  }
  if (Number.isInteger(targetPullRequestLimit) && count(opened.filter(isOwn)) >= targetPullRequestLimit) {
    return `The limit of ${targetPullRequestLimit} pull requests per night for this target is reached`;
  }
  return undefined;
}
