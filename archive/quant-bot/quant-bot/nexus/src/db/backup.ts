// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { backup, type DatabaseSync } from "node:sqlite";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const TEMP_PREFIX = "nexus-backup-";
const TEMP_SUFFIX = ".tmp";

export interface Snapshot {
  path: string;
  size: number;
  sha256: string;
  md5: string;
  sourceBytes: number;
}

export interface DatabaseBackup {
  marker(): number;
  snapshot(dir: string, stamp: string, signal: AbortSignal): Promise<Snapshot>;
}

// Deletes what an earlier run left behind. Only files this module names are touched.
export async function removeTempFiles(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(TEMP_PREFIX) && name.endsWith(TEMP_SUFFIX)) await rm(path.join(dir, name), { force: true });
  }
}

export function createDatabaseBackup(db: DatabaseSync): DatabaseBackup {
  return {
    // Changes whenever this connection writes anything, so an unchanged marker means there is nothing new to back up.
    marker(): number {
      return (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    },

    // A consistent copy made while nexus keeps running (it steps through the pages between event loop turns), then
    // gzipped. Both files are private to this user. On success the caller removes the gzipped file; on failure nothing is left.
    async snapshot(dir: string, stamp: string, signal: AbortSignal): Promise<Snapshot> {
      const raw = path.join(dir, `${TEMP_PREFIX}${stamp}.db${TEMP_SUFFIX}`);
      const gz = path.join(dir, `${TEMP_PREFIX}${stamp}.db.gz${TEMP_SUFFIX}`);
      await writeFile(raw, "", { flag: "wx", mode: 0o600 });
      try {
        await backup(db, raw);
        const sourceBytes = (await stat(raw)).size;
        const sha = createHash("sha256");
        const md5 = createHash("md5");
        let size = 0;
        const tap = new Transform({
          transform(chunk: Buffer, _encoding, done): void {
            sha.update(chunk);
            md5.update(chunk);
            size += chunk.length;
            done(null, chunk);
          },
        });
        await pipeline(createReadStream(raw), createGzip(), tap, createWriteStream(gz, { flags: "wx", mode: 0o600 }), { signal });
        return { path: gz, size, sha256: sha.digest("hex"), md5: md5.digest("hex"), sourceBytes };
      } catch (error) {
        await rm(gz, { force: true });
        throw error;
      } finally {
        await rm(raw, { force: true });
      }
    },
  };
}
