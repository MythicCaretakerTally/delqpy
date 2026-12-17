// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { readFileSync } from "node:fs";
import { DB_FILE, DB_SCHEMA_FILE } from "../config.ts";
import { parseRankings } from "../sentiment/rankings.ts";
import type { JsonObject } from "../sentiment/rankings.ts";
import { openDatabase } from "./database.ts";
import { applySentimentReport } from "./sentiment.ts";
import { applyWorldReport } from "./world.ts";

// npm run db:load -- <report files>: stores the given reports, oldest first, the way the service does after a run.
// A file with a signals list is a sentiment-rankings.json, a file with a pending list is a trending-topics.json; both kinds can be mixed.
// created_at and updated_at use each report's own time, so a backfill reads like the live history. It prints its result because that is its purpose.
const files = process.argv.slice(2);
if (!files.length) {
  process.stderr.write("usage: npm run db:load -- <sentiment-rankings.json or trending-topics.json files>\n");
  process.exit(1);
}

type Kind = "sentiment" | "world";
const kindOf = (report: JsonObject): Kind | undefined => (Array.isArray(report.signals) ? "sentiment" : Array.isArray(report.pending) ? "world" : undefined);

const reports = files.map((file) => {
  const text = readFileSync(file, "utf8");
  const report = parseRankings(text);
  const kind = report ? kindOf(report) : undefined;
  if (!report || !kind || typeof report.as_of !== "string") {
    process.stderr.write(`${file} is not a sentiment or world report\n`);
    process.exit(1);
  }
  return { file, text, kind, asOf: report.as_of, runId: String(report.run_id) };
});
reports.sort((a, b) => a.asOf.localeCompare(b.asOf) || a.kind.localeCompare(b.kind) || a.runId.localeCompare(b.runId));

const db = openDatabase(DB_FILE, DB_SCHEMA_FILE);
const total = { sentiment: 0, world: 0, skipped: 0, newStocks: 0, updatedStocks: 0, pointers: 0, heldSkipped: 0, unsupportedSkipped: 0 };
for (const report of reports) {
  const now = new Date(report.asOf);
  if (report.kind === "sentiment") {
    const result = applySentimentReport(db, report.text, now);
    if (result.skipped) total.skipped++;
    else total.sentiment++;
    total.newStocks += result.newStocks;
    total.updatedStocks += result.updatedStocks;
    total.heldSkipped += result.heldSkipped;
    total.unsupportedSkipped += result.unsupportedSkipped;
  } else {
    const result = applyWorldReport(db, report.text, now);
    if (result.skipped) total.skipped++;
    else total.world++;
    total.newStocks += result.newStocks;
    total.pointers += result.pointersUpdated;
    total.unsupportedSkipped += result.unsupportedSkipped;
  }
}
const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
process.stdout.write(
  `loaded ${total.sentiment} sentiment and ${total.world} world runs (${total.skipped} already stored): ${total.newStocks} new stocks, ${total.updatedStocks} updated, ${total.pointers} world pointers, ${total.heldSkipped} held skipped, ${total.unsupportedSkipped} unsupported skipped | database now has ${count("sentiment")} sentiment runs, ${count("world")} world runs and ${count("stocks")} stocks\n`,
);
db.close();
