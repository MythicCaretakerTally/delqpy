import { REPORT_15_MINUTE, REPORT_1_HOUR, REPORT_POST_MARKET, REPORT_PRE_MARKET } from "../config.ts";
import { flushSlack } from "../logging/slack.ts";
import type { ReportSpec } from "../config.ts";
import { writeReport } from "./reportWriter.ts";

const [command, ...rest] = process.argv.slice(2);
const abort = new AbortController();
process.on("SIGINT", () => abort.abort());

const specs: Record<string, ReportSpec> = { "15-minute": REPORT_15_MINUTE, "1-hour": REPORT_1_HOUR, "pre-market": REPORT_PRE_MARKET, "post-market": REPORT_POST_MARKET };
const spec = command === "report" ? specs[rest[0]] : undefined;

if (spec) {
  const result = await writeReport(spec, abort.signal, { dry: rest.includes("--dry") });
  console.log(result.status === "ok" ? result.text : `report ${result.status}, the error was sent to Slack`);
  await flushSlack();
  process.exit(result.status === "ok" ? 0 : 1);
} else {
  console.error("usage: npm run report:15 [-- --dry] | npm run report:1h [-- --dry] | npm run report:pre [-- --dry] | npm run report:post [-- --dry]");
  process.exit(2);
}
