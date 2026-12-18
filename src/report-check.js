import { isUnchecked } from "./report-facts.js";

/**
 * Checks the sentences of the Reporter agent against the log. A small model mixes things up: it gives one package
 * the problem of another, or turns a failed test into a security issue. A sentence is only used when it is about
 * the right package, tells its real outcome, and brings up nothing that the facts of that update do not mention.
 */

const MAX_LENGTH = 300;
const NUMBER_WORDS =
  /\b(?:zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozens?|hundreds?|thousands?|once|twice|thrice|percent)\b/i;

/** Subjects a sentence may only bring up when the facts of its update do too. */
const SUBJECTS = {
  security: /secur|vulnerab|critical|severe|exploit|malicious/i,
  "a crash": /crash|interrupt|cut off|killed|resum|abort/i,
  "a timeout": /time[ds]?[ -]?out|too long|slow/i,
  "the quality gate": /\bgate\b|sonar/i,
  tests: /\btest(?:s|ed|ing)?\b/i,
  "a build": /\bbuil(?:d|ds|t|ding)\b|compil/i,
  "a breaking change": /breaking|incompatib|deprecat/i,
  "a major version": /\bmajor\b/i,
  "the network": /network|registry|connection|download/i,
  "a merge": /\bmerge/i,
};

/** What a sentence has to say, and may not say, about an update with this outcome. */
const OUTCOMES = {
  good: { never: /fail|refus|reject|broke|error|unsuccess/i },
  refused: { needs: /fail|refus|reject|error|exited|timed out|not pass|did not|could not/i, never: /(?<!un)success|succeeded|\bready\b|approved|\bsafe/i },
  unchecked: { needs: /\bno sonarqube check\b/i, never: /fail|refus|reject|broke|error|\bready\b|\bgate\b|approved/i },
  held: { needs: /hold|held|human|decid|decision|wait|review|limit/i, never: /fail|refus|reject|broke|error/i },
};
export function outcomeOf(update) {
  if (isUnchecked(update)) return "unchecked";
  return { rejected: "refused", failed: "refused", held: "held" }[update.status] ?? "good";
}

/** Says what is wrong with a sentence about `update`, or returns undefined. `facts` is what the model was told. */
export function problemWith(text, update, facts, updates) {
  if (!text) return "an empty sentence";
  if (text.length > MAX_LENGTH) return "a sentence that is too long";
  if (/https?:|www\./i.test(text)) return "a link";
  if (!mentions(text, update.name)) return "a sentence that does not name its package";
  const other = updates.find(({ name }) => name !== update.name && mentions(text, name));
  if (other) return `the package ${other.name} in a sentence about ${update.name}`;

  const own = [update.name, update.current, update.target].filter(Boolean).sort((a, b) => b.length - a.length);
  const rest = own.reduce((left, word) => left.replace(wordPattern(word), " "), text).replace(/non-zero/gi, " ");
  const number = NUMBER_WORDS.exec(rest)?.[0] ?? numbersIn(rest).find((found) => !numbersIn(facts).includes(found));
  if (number) return `the number "${number}"`;

  const subject = Object.keys(SUBJECTS).find((name) => SUBJECTS[name].test(rest) && !SUBJECTS[name].test(facts));
  if (subject) return `${subject}, which the log does not mention for ${update.name}`;
  const { needs, never } = OUTCOMES[outcomeOf(update)];
  if (needs && !needs.test(rest)) return `no word about what became of ${update.name}`;
  if (never.test(rest)) return `the wrong outcome for ${update.name}`;
  return undefined;
}

const mentions = (text, word) => wordPattern(word).test(text);
const numbersIn = (text) => text.match(/\d+(?:\.\d+)*/g) ?? [];

/** Matches a package name or version, but not as a part of a longer one. */
function wordPattern(word) {
  const escaped = word.replace(/[\\^$.*+?()[\]{}|/-]/g, String.raw`\$&`);
  return new RegExp(String.raw`(?<![\w@/.-])${escaped}(?![\w/-]|\.\w)`, "g");
}
