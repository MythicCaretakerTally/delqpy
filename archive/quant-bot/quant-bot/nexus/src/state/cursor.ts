// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface CursorState {
  epoch: string;
  cursor: number;
}

export type CursorLoad =
  | { status: "missing" }
  | ({ status: "ok" } & CursorState)
  | { status: "corrupt"; reason: string };

export interface CursorStore {
  load(): Promise<CursorLoad>;
  save(state: CursorState): Promise<void>;
}

export function createCursorStore(file: string): CursorStore {
  // Updates run one at a time: two saves at once would write the same temp file.
  let queue: Promise<unknown> = Promise.resolve();

  async function write(state: CursorState): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    const body = { epoch: state.epoch, cursor: state.cursor, updatedAt: new Date().toISOString() };
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`);
    await rename(temp, file);
  }

  return {
    async load(): Promise<CursorLoad> {
      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return { status: "missing" };
        return { status: "corrupt", reason: `unreadable (${code ?? (error instanceof Error ? error.name : "error")})` };
      }

      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        return { status: "corrupt", reason: "not valid JSON" };
      }
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        return { status: "corrupt", reason: "not a JSON object" };
      }
      const { epoch, cursor } = data as { epoch?: unknown; cursor?: unknown };
      if (typeof epoch !== "string" || epoch === "") return { status: "corrupt", reason: "epoch is missing or empty" };
      if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0) {
        return { status: "corrupt", reason: "cursor is not a non-negative integer" };
      }
      return { status: "ok", epoch, cursor };
    },

    save(state: CursorState): Promise<void> {
      const done = queue.then(() => write(state));
      queue = done.catch(() => undefined);
      return done;
    },
  };
}
