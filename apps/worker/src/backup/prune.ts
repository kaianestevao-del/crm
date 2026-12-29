import fs from "fs/promises";
import path from "path";

// Two dumps a day, so this is a week. They share the volume with patient media: without a limit
// they filled it up, and uploads started failing.
export const BACKUPS_TO_KEEP = 14;

// Deletes all but the newest `keep` dumps. The timestamp in the name sorts chronologically.
export async function pruneBackups(dir: string, keep = BACKUPS_TO_KEEP) {
  const dumps = (await fs.readdir(dir)).filter((f) => /^backup-.*\.sql\.gz$/.test(f)).sort();
  const old = dumps.slice(0, Math.max(0, dumps.length - keep));
  for (const file of old) await fs.unlink(path.join(dir, file));
  return old.length;
}
