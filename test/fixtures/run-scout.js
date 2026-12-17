// Runs Nightwatch in its own process so a test can kill it: node run-scout.js <rootDir> <config JSON>
import { runScout } from "../../src/scout.js";

const [rootDir, config] = process.argv.slice(2);
console.log(JSON.stringify(await runScout({ rootDir, config: JSON.parse(config) })));
