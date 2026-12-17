import { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;

/**
 * Lets one run at a time past this point, and returns a function that lets the next one in.
 * The lock is an open SQLite transaction, so the OS drops it when the process dies, even by SIGKILL:
 * a killed run leaves nothing stale behind. The file itself stays and means nothing.
 */
export function acquireRunLock(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if (error.errcode === SQLITE_BUSY) throw new Error("Another Nightwatch run is active. Wait for it or stop it first");
    throw error;
  }
  return () => db.close();
}
