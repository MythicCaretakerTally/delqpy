// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config.ts";
import type { FlowFolders } from "../config.ts";
import { pushError } from "../logging/errors.ts";

export const isoSeconds = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");

/** Starts every error message of a flow. */
export const errorScope = (flow: FlowFolders) => `${flow.scope} (${flow.task.name})`;

/** The run's start time in UTC, as the date and time parts every name is built from. */
export function stamp(startedAt: Date): { date: string; time: string } {
  const iso = startedAt.toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 19).replaceAll(":", "-") };
}

/** The one file the agent is told to write its report to. The code names it, so the flow never has to guess. */
export function reportFile(flow: FlowFolders, startedAt: Date): string {
  const { date, time } = stamp(startedAt);
  return path.join(flow.workspace, `${date}_${time}.txt`);
}

/** Where the report is archived in R2. */
export function reportKey(flow: FlowFolders, startedAt: Date): string {
  const { date, time } = stamp(startedAt);
  return `${flow.r2Prefix}/${date}/${time}.txt`;
}

/** Line for the agent's first message. */
export function describeReportFile(flow: FlowFolders, startedAt: Date): string {
  return `Report file (write your report to exactly this path, inside your workspace): ${path.relative(ROOT, reportFile(flow, startedAt))}`;
}

/** Makes sure the workspace exists and deletes everything inside it. Refuses any folder that is not named workspace. */
async function emptyFolder(dir: string): Promise<void> {
  if (path.basename(dir) !== "workspace") throw new Error(`refusing to empty ${dir}: it is not a workspace folder`);
  await mkdir(dir, { recursive: true });
  for (const entry of await readdir(dir)) await rm(path.join(dir, entry), { recursive: true, force: true });
}

/** Run before the agent starts, so the workspace is empty whatever the last run left behind. Never throws. */
export async function emptyWorkspace(flow: FlowFolders): Promise<void> {
  try {
    await emptyFolder(flow.workspace);
  } catch (err) {
    pushError(`${errorScope(flow)}: could not empty the workspace: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function listFiles(dir: string): Promise<string> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    if (entries.length === 0) return "none";
    const names = entries.slice(0, 30).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    return names.join(", ") + (entries.length > 30 ? `, and ${entries.length - 30} more` : "");
  } catch {
    return "the workspace could not be read";
  }
}

const REPORT_PART_TITLE = /^[ \t]*(PENNY|REGULAR|BOTH)[ \t]*:?[ \t]*$/m;

/**
 * The report in a writer's final reply, for a writer that answered with the report instead of writing the file. Only a reply that is long enough and has a part title
 * (PENNY, REGULAR or BOTH) on a line of its own counts, and anything before the first title is dropped, since the report starts with one.
 */
function reportFromReply(reply: string): string | undefined {
  const title = REPORT_PART_TITLE.exec(reply);
  if (!title) return undefined;
  const report = reply.slice(title.index).trim();
  return report.length >= 200 ? report : undefined;
}

/**
 * The report text, or undefined after sending one error saying why there is none. A report writer passes its final reply as `reply`: when the file is missing or empty
 * and the reply is the report itself, the reply is used, and the error still goes out, saying so, so the misses stay counted.
 */
export async function readReport(flow: FlowFolders, file: string, reply?: string): Promise<string | undefined> {
  const rel = path.relative(ROOT, file);
  let text: string | undefined;
  let problem = "";
  try {
    text = await readFile(file, "utf8");
    if (!text.trim()) {
      text = undefined;
      problem = `report file is empty: ${rel}`;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    problem = `report file not found: expected ${rel}; files in the workspace: ${await listFiles(flow.workspace)}`;
  }
  if (text !== undefined) return text;

  const fromReply = reply === undefined ? undefined : reportFromReply(reply);
  pushError(`${errorScope(flow)}: ${problem}${fromReply ? "; the report was taken from the writer's reply instead" : ""}`);
  return fromReply;
}
