// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { X_MAX_POST_LENGTH } from "../config.ts";
import { flushSlack } from "../logging/slack.ts";
import { checkX, postToX } from "./x.ts";

const [command, ...rest] = process.argv.slice(2);

if (command === "check") {
  const result = await checkX();
  console.log(result.ok ? `credentials ok: @${result.username} (id ${result.id})` : `check failed: ${result.error}`);
  await flushSlack();
  process.exit(result.ok ? 0 : 1);
} else if (command === "post") {
  const result = await postToX(rest.join(" "), { limit: X_MAX_POST_LENGTH, type: "manual" });
  console.log(JSON.stringify(result, null, 2));
  await flushSlack();
  process.exit(result.ok ? 0 : 1);
} else {
  console.error('usage: npm run x:check | npm run x:post -- "text"');
  process.exit(2);
}
