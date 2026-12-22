/**
 * The sample repo that `npm run demo` works on: six real packages, pinned to old versions so there is real work.
 * Checked against the npm registry on 22 December 2026:
 * - patch: minimist 1.2.5 to 1.2.8 (critical security fix) and dayjs 1.11.0 to 1.11.23
 * - minor: semver 7.3.0 to 7.8.6 (high security fix) and ms 2.0.0 to 2.1.3
 * - major: uuid 8.3.2 to 14.0.3 passes the tests but is held for a human; chalk 4.1.2 to 6.0.1 fails them
 * The lockfile is fixed here, so every demo starts from the same versions.
 */

const resolved = (name, version) => `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;
const lockEntry = (name, version, integrity, more = {}) => [
  `node_modules/${name}`,
  { version, resolved: resolved(name, version), integrity, license: "MIT", ...more },
];

const DEPENDENCIES = { chalk: "4.1.2", dayjs: "1.11.0", minimist: "1.2.5", ms: "2.0.0", semver: "7.3.0", uuid: "8.3.2" };

const LOCK = {
  name: "nightwatch-demo-target",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": { name: "nightwatch-demo-target", version: "1.0.0", dependencies: DEPENDENCIES },
    ...Object.fromEntries([
      lockEntry(
        "ansi-styles",
        "4.3.0",
        "sha512-zbB9rCJAT1rbjiVDb2hqKFHNYLxgtk8NURxZ3IZwD3F6NtxbXZQCnnSi1Lkx+IDohdPlFp222wVALIheZJQSEg==",
        { dependencies: { "color-convert": "^2.0.1" }, engines: { node: ">=8" }, funding: { url: "https://github.com/chalk/ansi-styles?sponsor=1" } },
      ),
      lockEntry(
        "chalk",
        "4.1.2",
        "sha512-oKnbhFyRIXpUuez8iBMmyEa4nbj4IOQyuhc/wy9kY7/WVPcwIO9VA668Pu8RkO7+0G76SLROeyw9CpQ061i4mA==",
        {
          dependencies: { "ansi-styles": "^4.1.0", "supports-color": "^7.1.0" },
          engines: { node: ">=10" },
          funding: { url: "https://github.com/chalk/chalk?sponsor=1" },
        },
      ),
      lockEntry(
        "color-convert",
        "2.0.1",
        "sha512-RRECPsj7iu/xb5oKYcsFHSppFNnsj/52OVTRKb4zP5onXwVF3zVmmToNcOfGC+CRDpfK/U584fMg38ZHCaElKQ==",
        { dependencies: { "color-name": "~1.1.4" }, engines: { node: ">=7.0.0" } },
      ),
      lockEntry(
        "color-name",
        "1.1.4",
        "sha512-dOy+3AuW3a2wNbZHIuMZpTcgjGuLU/uBL/ubcZF9OXbDo8ff4O8yVp5Bf0efS8uEoYo5q4Fx7dY9OgQGXgAsQA==",
      ),
      lockEntry(
        "dayjs",
        "1.11.0",
        "sha512-JLC809s6Y948/FuCZPm5IX8rRhQwOiyMb2TfVVQEixG7P8Lm/gt5S7yoQZmC8x1UehI9Pb7sksEt4xx14m+7Ug==",
      ),
      lockEntry(
        "has-flag",
        "4.0.0",
        "sha512-EykJT/Q1KjTWctppgIAgfSO0tKVuZUjhgMr17kqTumMl6Afv3EISleU7qZUzoXDFTAHTDC4NOoG/ZxU3EvlMPQ==",
        { engines: { node: ">=8" } },
      ),
      lockEntry(
        "minimist",
        "1.2.5",
        "sha512-FM9nNUYrRBAELZQT3xeZQ7fmMOBg6nWNmJKTcgsJeaLstP/UODVpGsr5OhXhhXg6f+qtJ8uiZ+PUxkDWcgIXLw==",
      ),
      lockEntry(
        "ms",
        "2.0.0",
        "sha512-Tpp60P6IUJDTuOq/5Z8cdskzJujfwqfOTkrwIwj7IRISpnkJnT6SyJ4PCPnGMoFjC9ddhal5KVIYtAt97ix05A==",
      ),
      lockEntry(
        "semver",
        "7.3.0",
        "sha512-uyvgU/igkrMgNHwLgXvlpD9jEADbJhB0+JXSywoO47JgJ6c16iau9F9cjtc/E5o0PoqRYTiTIAPRKaYe84z6eQ==",
        { license: "ISC", bin: { semver: "bin/semver.js" }, engines: { node: ">=10" } },
      ),
      lockEntry(
        "supports-color",
        "7.2.0",
        "sha512-qpCAvRl9stuOHveKsn7HncJRvv501qIacKzQlO/+Lwxc9+0q2wLyv4Dfvt80/DPn2pqOBsJdDiogXGR9+OvwRw==",
        { dependencies: { "has-flag": "^4.0.0" }, engines: { node: ">=8" } },
      ),
      lockEntry(
        "uuid",
        "8.3.2",
        "sha512-+NYs2QeMWy+GWFOEm9xnn6HCDp0l7QBD7ml8zLUmJ+93Q5NF0NocErnwkTkXVFNiX3/fpC6afS8Dhb/gz7R7eg==",
        {
          deprecated:
            "uuid@10 and below is no longer supported.  For ESM codebases, update to uuid@latest.  For CommonJS codebases, use uuid@11 (but be aware this version will likely be deprecated in 2028).",
          bin: { uuid: "dist/bin/uuid" },
        },
      ),
    ]),
  },
};

const PACKAGE = {
  name: "nightwatch-demo-target",
  version: "1.0.0",
  private: true,
  description: "A sample repo with old packages, made by npm run demo",
  scripts: { test: 'node --test "test/*.test.js"' },
  dependencies: DEPENDENCIES,
};

const TEST = `const assert = require("node:assert/strict");
const { test } = require("node:test");

test("minimist reads flags", () => assert.equal(require("minimist")(["--port=8080"]).port, 8080));
test("dayjs formats dates", () => assert.equal(require("dayjs")("2026-12-24").format("DD/MM/YYYY"), "24/12/2026"));
test("semver compares versions", () => assert.ok(require("semver").gt("1.10.0", "1.9.0")));
test("ms reads durations", () => assert.equal(require("ms")("2m"), 120000));
test("chalk colours text", () => assert.equal(typeof require("chalk").green, "function"));
test("uuid makes ids", () => assert.match(require("uuid").v4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4/));
`;

/** The files of the sample repo, by path. */
export const DEMO_FILES = {
  "package.json": `${JSON.stringify(PACKAGE, null, 2)}\n`,
  "package-lock.json": `${JSON.stringify(LOCK, null, 2)}\n`,
  "test/app.test.js": TEST,
  ".gitignore": "node_modules/\n",
};
