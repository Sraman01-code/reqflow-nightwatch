const RISKS = ["green", "yellow", "red"];
const SEVERITIES = ["info", "low", "moderate", "high", "critical"];

/** The worst severity in a list of advisories, or null. */
export const worstOf = (advisories = []) =>
  advisories.map(({ severity }) => severity).sort((a, b) => SEVERITIES.indexOf(b) - SEVERITIES.indexOf(a))[0] ?? null;

/** "major", "minor" or "patch", or null when `to` is not a newer registry version than `from`. */
export function bumpType(from, to) {
  const [a, b] = [from, to].map((version) => /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "")?.slice(1).map(Number));
  if (!a || !b) return null;
  const changed = a.findIndex((part, i) => part !== b[i]);
  if (changed === -1) return from.includes("-") && !to.includes("-") ? "patch" : null; // 2.0.0-rc.1 to 2.0.0
  return b[changed] > a[changed] ? ["major", "minor", "patch"][changed] : null;
}

/** green = patch, yellow = minor, red = major, including a security fix that needs a major bump. */
export function riskOf(bump) {
  return { patch: "green", minor: "yellow", major: "red" }[bump];
}

/** Turns folder scans into one item per package per folder: lowest risk first, security fixes first within a risk. */
export function buildQueue(scans) {
  return scans
    .flatMap(folderItems)
    .sort(
      (a, b) =>
        RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk) ||
        SEVERITIES.indexOf(b.security) - SEVERITIES.indexOf(a.security) ||
        a.id.localeCompare(b.id),
    );
}

function folderItems({ folder, outdated, fixes }) {
  const items = new Map();
  const add = (name, fields) => items.set(name, { id: `${folder}:${name}`, folder, name, ...fields });

  for (const { name, current, latest, dev = false } of outdated) {
    const bump = bumpType(current, latest);
    if (bump) add(name, { dev, current, target: latest, bump, risk: riskOf(bump), security: null });
  }

  // A security fix replaces the plain update: it goes to the version npm names, not all the way to latest.
  for (const fix of fixes) {
    const known = outdated.find(({ name }) => name === fix.name);
    const current = fix.current ?? known?.current ?? null;
    const target = fix.target ?? known?.wanted ?? null;
    // A fix within the current range can have no known target version. It is at most a minor bump.
    const bump = fix.major ? "major" : (bumpType(current, target) ?? "minor");

    const earlier = items.get(fix.name);
    const severities = [earlier?.security, fix.severity].map((severity) => SEVERITIES.indexOf(severity));
    const security = SEVERITIES[Math.max(...severities)];
    const all = [...(earlier?.advisories ?? []), ...(fix.advisories ?? [])];
    const advisories = [...new Map(all.map((advisory) => [advisory.url ?? advisory.title, advisory])).values()];
    if (earlier?.security && RISKS.indexOf(earlier.risk) >= RISKS.indexOf(riskOf(bump))) {
      add(fix.name, { ...earlier, security, advisories });
    } else {
      add(fix.name, { dev: fix.dev ?? false, current, target, bump, risk: riskOf(bump), security, advisories });
    }
  }
  return [...items.values()];
}
