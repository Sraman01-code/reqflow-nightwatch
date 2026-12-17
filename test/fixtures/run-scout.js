// Runs Scout in its own process so a test can kill it: node run-scout.js <rootDir> <config JSON> [package to die on]
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { runScout } from "../../src/scout.js";

const [rootDir, config, dieOn] = process.argv.slice(2);

const result = await runScout({
  rootDir,
  config: JSON.parse(config),
  handleItem: async ({ name }) => {
    appendFileSync(join(rootDir, "handled.txt"), `${name}\n`);
    if (name === dieOn) process.kill(process.pid, "SIGKILL");
    if (name === "broken") throw new Error("boom");
  },
});
console.log(JSON.stringify(result));
