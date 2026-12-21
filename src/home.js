import { homedir } from "node:os";

/** Writes the home folder as ~, for text that can be published: its path has the user's name in it. */
export function hideHome(text, home = homedir()) {
  if (home.length < 2) return text; // "/", or not known
  const pattern = home.replace(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`);
  return text.replace(new RegExp(String.raw`${pattern}(?![\w-])`, "g"), "~"); // not in /home/me2
}

/** The last `length` characters. Hides the home folder first, as a cut through its path would leave the name. */
export const publicTail = (text, length, home) => hideHome(text, home).slice(-length);
