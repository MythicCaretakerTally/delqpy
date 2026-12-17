// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { RECOVERY_DIR } from "../config.ts";

// The path mirrors the R2 key, so anything left here can be uploaded later by walking the folder.
export async function saveToRecovery(key: string, content: string | Buffer, dir: string = RECOVERY_DIR): Promise<string> {
  const root = resolve(dir);
  const file = resolve(join(root, key));
  if (!file.startsWith(root + sep)) throw new Error(`recovery key escapes the recovery folder: ${key}`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}
