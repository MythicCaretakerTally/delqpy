# data-agent
Real-time market-moving world news and market reports from data-informed autonomous AI agent systems. AI can make mistakes. Not financial advice.
#### Market Data Agent
#### https://x.com/mDataAgent
#### https://mdataagent.com/
#### https://api.mdataagent.com/
# System Rules
- Keep code comments to a minimum, only when necessary. 
# Agents
- Every task keeps its next run time in `STATE/schedule.json` and the loop checks it every second. A gap always counts from when the previous run **ended**. A researcher that is overdue outside its hours (a restart at night or at the weekend) is not run: its next time is set instead and its last completed run stays as it was (`due` in `src/tasks.ts`, `researchDue` in `src/scheduling/marketSchedule.ts`). In timing test mode (see Commands) the times are kept in `STATE/schedule-test.json` instead.
- Each agent run times out after 30 minutes.
- Each agent run is a new opencode session. When the run ends the session is exported to R2 and then deleted (see Session exports). Agent memory is the files they maintain. 
- Both researchers sort what they find into two kinds of stock: `penny` (listed on NYSE, Nasdaq or NYSE American, under $5) and `regular` (every other listed stock, and ETFs), or `both` when an item matters to either. OTC stocks and cryptocurrencies are out of scope. Crypto events count only through the listed stocks they affect.
- Topics (`affects`), ledger sources (`covers`) and report items carry that tag, and the sentiment snapshot has one section for each kind.
- Both researchers may look up price and volume as context, to classify a ticker and to judge how far a move has run. It is never evidence of sentiment. The 15-minute report may pass it on with its as-of time, the 1-hour, pre-market and post-market reports (posted publicly) state no prices or volumes.
### Model
- Every agent has its own model and its own thinking level (opencode's `variant`, like `low`, `medium` or `high`), set in `src/config.ts` with ten flags, two for each agent: `ACTIVE_MODEL_GENERALIZED_WORLD_EVENT_RESEARCHER` and `THINKING_LEVEL_GENERALIZED_WORLD_EVENT_RESEARCHER`, and the same for `STOCK_MARKET_SENTIMENT_RESEARCHER`, `REPORT_WRITER_15_MINUTE`, `REPORT_WRITER_1_HOUR` and `X_BREAKING_POST_WRITER`. Today the two researchers are on `openai/gpt-5.6-luna` at `medium`, and the two report writers and the X breaking-post writer are on `opencode-go/claude-haiku-5-5` (Claude Haiku 5.5 through an OpenCode Go subscription, connected in opencode) at `high`. The 1-hour report writer was on `xai/grok-4.7` at `low` before (xAI, through the SuperGrok login in opencode), and `MODELS` still lists it. Its report is public, so check it for Markdown, links or domain names and prices after any model change.
- A model flag holds a key of `MODELS`, each entry giving the `provider/model` name as opencode writes it. A typo is a compile error, and so is an agent without its settings (`AGENT_MODELS` has to list every agent). A thinking level is plain text, and is checked at startup.
- It is switched by hand: change a flag and restart the service. Nothing switches by itself. A run that is already going finishes on the old model. Because the flags are per agent, one agent can move without the others: for example only the two researchers, which use the most.
- The service passes `--model` and `--variant` for each agent on every opencode run (`modelFor` in `src/config.ts`), so the agents in `opencode.json` carry no model of their own, and the prompts in `SYSTEM_PROMPTS/` are the same for every model.
- To add a model: add an entry to `MODELS`, make sure opencode has the provider connected (`opencode auth login`, and `opencode models <provider>` lists the names it offers), then point one agent's flag at it and try that agent first. The prompts were tuned on the default model, and another one may add Markdown, ignore the one-file rule or skip the one-line final answer.
- At startup the service asks opencode about each model in use, each one once. If any agent's model does not exist or its provider is not connected, the service does not start: it sends ONE error to Slack that lists every problem with the flag to fix (`startup: the service did not start. Fix these …`) and exits, because those runs would fail. If opencode itself cannot be asked (tried 3 times) it starts anyway and says so in one error. A thinking level the model does not offer is also a warning that names the agent's `THINKING_LEVEL_` flag, not a stop, because opencode does not refuse an unknown level. The check does not call the model, so it does not use any of your plan.
- Every start logs one line to the console and the log channel that groups the agents by what they run, like `Models: openai/gpt-5.6-luna (medium) for generalized-world-event-researcher and stock-market-sentiment-researcher; opencode-go/claude-haiku-5-5 (high) for report-writer-15-minute, report-writer-1-hour and x-breaking-post-writer`, so the last startup message says which model is writing the reports.
- A plan that is out of usage is not caught at startup. Runs fail with HTTP 429 `The usage limit has been reached` (an OpenAI Plus login has a 5-hour and a weekly window), and each failed run sends its own error. That is when to change the flags of the agents that use it and restart.
## Generalized World Event Researcher
#### Mission
- Discover and report worldwide news that could affect US-listed stocks, penny and regular. 
- Identify breaking news.
#### Schedule
| Day | Runs |
|---|---|
| Mon-Fri trading days | 06:40, 07:20, 09:05, then 13 min after each run ends until 16:00, then 17:15 and 18:22 |
| Early-close days (13:00) | same, with the session ending at 13:00 |
| Saturday, Sunday and NYSE holidays | none |

Nothing runs from about 18:27 until 06:40 the next trading day, or over a weekend or holiday: the research is for the trading day, and the tokens are not spent where no report would use them. Times are New York time, so they move with daylight saving. They are in `src/scheduling/marketSchedule.ts` (`nextResearcherRun`), shared with the sentiment researcher, which has an 11 minute session gap instead of 13.

Each fixed run is timed to finish before the report slot that reads it. The two runs before 07:50 feed the 07:15 and 07:35 reports (the second starts after the first report has read its research, so each report reads one run of each researcher), the 09:05 run feeds the 09:30 report, and the two evening runs feed the 18:20 and 18:35 reports. A normal day has about 31 world runs. The first run of a day follows the evening run of the last trading day, and the first message gives the time since the last completed run, so the prompt can search the whole night or weekend. The 45 minute breaking window does not change, so what happened while nothing ran is reported as ordinary news, never as breaking.
## Stock Market Sentiment Researcher
#### Mission 
- Discover, investigate, and aggregate current sentiment for US-listed stocks and ETFs, with focus on short term moves. About half of the research goes to penny stocks and half to regular stocks.
#### Schedule
| Day | Runs |
|---|---|
| Mon-Fri trading days | 06:40, 07:20, 09:05, then 11 min after each run ends until 16:00, then 17:15 and 18:22 |
| Early-close days (13:00) | same, with the session ending at 13:00 |
| Saturday, Sunday and NYSE holidays | none |

The same fixed runs as the World Event Researcher (see its Schedule), with an 11 minute gap in the session. A normal day has about 34 sentiment runs. Its first run of the day rebuilds the snapshot, and covers the whole night or weekend.
## X Breaking Post Writer
#### Mission
- Writes an X post from verified breaking news found by the Generalized World Event Researcher agent.
#### Trigger
- Runs after a Generalized World Event Researcher run, once for each `!!! BREAKING !!!` block in the new report.
## Report Writer
#### Mission
- Condense the latest Generalized World Event Researcher and Stock Market Sentiment Researcher reports into short reports written for trading agents.
- Information only, no recommendations. The research's own uncertainty is kept, so unverified claims stay unverified.
- Both reports are written in three parts, PENNY, REGULAR and BOTH, by the tag the research gave each item.
#### 15-Minute Report
- Runs at 07:15 and 07:35, then at :00, :15, :30 and :45 from 09:30 to 16:00 ET on trading days (13:00 on early-close days), and at 18:20 and 18:35: 31 reports a day. Saturdays, Sundays and holidays have none. The two reports before the open and the two in the evening each read the research of one run of each researcher (see the researchers' Schedule), so the 07:50 and 18:50 1-hour reports are written from two reports each. The slots are in `src/scheduling/marketSchedule.ts` (`reportMarks`), and a run that starts more than 10 minutes after its slot (for example after a restart) is skipped and waits for the next one.
- Written from the research reports waiting in `AGENTS/report_writer_15_minute/staging/` (the researchers copy theirs there) after its bookmark, at most 2 hours back. The code combines them into the first message, oldest first, as written. Nothing waiting, nothing written. The window in the header starts when the previous report was written, even when that is more than 2 hours back, because the first research run of the day covers the whole night or weekend.
- The agent summarizes the research into a plain text report and keeps all key data. There is no schema. It writes only the report itself, to the one file named in its first message, in its own workspace `AGENTS/report_writer_15_minute/workspace/`.
- The code adds the header (type, time written, window) and, at the end, the list of research used (their R2 keys). That text is the report.
- A copy of the report goes to the 1-hour writer's staging, then the report is archived in R2 as `reports/fifteen_minute/YYYY-MM-DD/HH-MM-SS.txt` (the time is the start of the run, UTC).
#### 1-Hour, Pre-Market and Post-Market Reports
One writer (`report-writer-1-hour`, one workspace, one staging area and bookmark) writes three report types. The slot decides which one (`hourlyReportKind` in `src/scheduling/marketSchedule.ts`): the 07:50 run is the **pre-market** report, the 18:50 run the **post-market** report, every other run a **1-hour** report. Each type has its own spec in `src/config.ts` (`REPORT_PRE_MARKET`, `REPORT_POST_MARKET`, `REPORT_1_HOUR`), so its own header (`PRE-MARKET REPORT`, ...), KV route and R2 folder. The pre-market and post-market reports are never published as 1-hour reports. The system prompt is the 1-hour one for all three.
- 1-hour reports run five past each hour from 10:05 to 16:05 on trading days (to 13:05 on early-close days), 7 a day, after the 15-minute report of that hour. The pre-market report runs at 07:50 ET and the post-market report at 18:50, once a day each. They cover the night and the time since the close, so their window is longer than an hour (up to 3 hours back), and each is written from the two 15-minute reports of its block (07:15 and 07:35, 18:20 and 18:35). The window of each report starts when the writer's previous report was written, whatever its type.
- Written from the 15-minute reports waiting in `AGENTS/report_writer_1_hour/staging/` after its own bookmark, at most 3 hours back. A high-level overview of the hour that keeps only what matters. Nothing waiting, nothing written.
- Same flow as the 15-minute report, with its own workspace and staging. Archived in R2 as `reports/one_hour/YYYY-MM-DD/HH-MM-SS.txt`, `reports/pre_market/…` or `reports/post_market/…`, by type. Nothing is written from it, so it has no next staging.
- Uploaded to KV first, then posted to X, then archived in R2. The KV text is the report as written, without the list of reports used. The X post is the same text with its links broken and the banner and disclaimer added. See Order of importance and X posting under Tasks.
#### Model
- Set separately from the researchers: today Claude Haiku 5.5 on OpenCode Go at high thinking (`ACTIVE_MODEL_REPORT_WRITER_15_MINUTE` and `THINKING_LEVEL_REPORT_WRITER_15_MINUTE` in `src/config.ts`, see Model).
- No tools except writing its report file: `opencode.json` lets each writer edit only its own workspace and denies everything else. The input is in the first message, so the writer reads nothing. It ends with one short line, because a run with no final text counts as failed.
- 5 minutes per run, because opencode retries silently when OpenAI is overloaded. If the run fails or leaves no usable file, the report is missed and one error goes to Slack. A writer that answers with the report instead of writing the file still gets its report published: when the file is missing or empty and the final reply holds a PENNY, REGULAR or BOTH title on a line of its own (and is at least 200 characters), the reply from the first title on is used, and the error still goes to Slack, saying so, so the misses stay counted. The bookmark stays and the input stays staged, so the next report covers the gap.
# Errors and logs
- Nothing is written to a file for either. Both go to Slack through one shared sender (`src/logging/slack.ts`), so they behave the same way.
- `pushError(message)` in `src/logging/errors.ts` takes every error. `pushLog(message)` in `src/logging/logs.ts` takes every log message. Each is a singleton.
- Both return at once and the caller carries on. Any number of calls can be in flight together, each with its own retries. No order is promised.
- Up to 5 attempts, waiting 2, 10, 30 and 90 seconds between them (`SLACK_RETRY_WAITS_MS`). If all fail, or the URL is missing, the message is printed to the console. The webhook URL is never printed.
- Messages are sent whole, with no length limit (Slack truncates anything over 40,000 characters itself). `&`, `<` and `>` are escaped so nothing pings anyone.
- On shutdown and at the end of the `report` and `x` commands `flushSlack()` waits up to 15 seconds for sends in progress.

| | Webhook in `.env` | Prefix | Repeats |
|---|---|---|---|
| `pushError` | `SLACK_SERVER_MESSENGER_URL` (shared with other apps) | `[ DATA-AGENT-ERROR ] : ` | The same message again within 5 minutes is not sent again. One message with the repeat count is sent when the window closes. |
| `pushLog` | `SLACK_DATA_AGENT_MESSENGER_URL` (this app's own channel) | none | Every message is sent. |

- A run interrupted by shutdown is not an error: it goes to the console only.
# Tasks
### Researcher flow
- The same flow wraps both researchers (`src/research/researchJob.ts`). Each has its own workspace, `AGENTS/<agent>/workspace/`, and the agent writes its report there.
- Before the agent starts the workspace is created if missing and emptied. The first message gives the exact report path, `<YYYY-MM-DD>_<HH-MM-SS>.txt` from the run's start time (UTC). The code names the file, so there is no guessing.
- After the agent finishes and its memory files are checked:
  1. The report must be exactly that file. If it is missing or empty, one error lists the files that are in the workspace and the flow stops there.
  2. A run that finished ok copies the report to `AGENTS/report_writer_15_minute/staging/<date>_<time>_<world|sentiment>.txt` and notes it in that area's index (see Staging). A failed run is not staged.
  3. A run that finished ok starts the upload to ingress (see Ingress) and carries on without waiting for it. A failed run is not sent.
  4. World researcher only: the report text is checked for `!!! BREAKING !!!` blocks, which go to the breaking ledger and on to X (see X posting). The ledger's `report` field holds the R2 key.
  5. The report is uploaded to R2 as `raw_data/<agent folder>/<date>/<HH-MM-SS>.txt`, in up to 5 attempts (waits 2, 10, 30 and 90 seconds). It counts as uploaded when R2 answers success with an ETag equal to the report's MD5. If every attempt fails, one error carries the whole report: `R2 upload failed: <error> | Key: <key> | Report: <report>`.
  6. After a confirmed R2 upload the workspace is emptied. After a failed one it is left, and the next run empties it.
  7. The flow waits for the ingress upload to settle. A failure is one error, sent as soon as the upload gives up, so a slow or failing ingress never holds back breaking news, R2 or the cleanup.
  8. The last step logs `<title> flow finished at <time>` to the log channel, with ` (run failed)` added when the run failed.
- A run interrupted by shutdown skips all of this and logs nothing.
- The R2 settings are the `CLOUDFLARE_R2_*` names in `.env` (`R2_ENV` in `src/config.ts`). The ingress settings are `QUANT_BOT_INGRESS_URL` (the full upload address) and `QUANT_BOT_INGRESS_SECRET` (`INGRESS_ENV`). The KV settings are `CLOUDFLARE_WORKER_URL` and `CLOUDFLARE_WORKER_UPLOAD_TOKEN` (see Worker and KV).
- The researchers do not read earlier reports. Their continuity is their three memory files and the time of the last completed run.
### Report writer flow
- The same flow wraps both writers (`src/reports/reportWriter.ts`). Each has its own workspace, staging folder, `staging-index.jsonl` and `bookmark.json` in `AGENTS/<writer>/`.
- Before the agent starts the workspace is emptied, then the staging folder is swept (see Staging). The first message gives the report path, `<YYYY-MM-DD>_<HH-MM-SS>.txt` from the run's start time (UTC), and the staged input combined into one text (60 KB at most, the oldest dropped first).
- Nothing staged: no agent run, and the flow logs `<title> flow finished at <time> (no new research)`.
- After the agent finishes:
  1. A failed run is one error and nothing else changes. The next run covers the gap.
  2. The report must be exactly the named file. If it is missing, empty or over 30 KB, one error says so and the flow stops there, with no fallback.
  3. The code composes the report: the header (type, time written, window), the agent's text, then the list of input reports (R2 keys).
  4. The report is uploaded to KV through the worker (see Worker and KV). KV is the first step on purpose, see Order of importance. A failure is one error, `KV upload failed: <error> | Type: <type> | Written: <time>`, with no report text, and nothing after it is skipped.
  5. 15-minute writer only: a copy goes to the 1-hour writer's staging as `<date>_<time>_fifteen_minute.txt` and is noted in its index.
  6. The 1-hour writer (1-hour, pre-market and post-market reports) and the 15-minute writer at its posted slots only: the report is posted to X (see X posting).
  7. The report is uploaded to R2 in up to 5 attempts, the same way as the researchers' reports. A failure is one error carrying the whole report.
  8. The bookmark moves and the input is deleted (see Staging). This happens even when the KV or R2 upload failed, because the report has already gone on through staging and X.
  9. After a confirmed R2 upload the workspace is emptied.
  10. The last step logs `<title> flow finished at <time>`, with ` (run failed)` added when the run failed.
- A run interrupted by shutdown skips all of this and logs nothing.
- Do not run `npm run report:15`, `report:1h`, `report:pre` or `report:post` while the service is running: the locks on staging only cover the service's own process.
### Ingress
- Each researcher's raw research (not the reports) is also sent to ingress, a private Cloudflare Worker with a numbered mailbox that the quant bot polls. The data agent only ever sends; nothing comes in. Ingress keeps a report for 7 days and is not the archive: R2 is. The code is `src/storage/ingress.ts`.
- One `POST` to `QUANT_BOT_INGRESS_URL` per run with the report text as the body (UTF-8, at most 64 KB, refused locally above that) and these headers: `Authorization: Bearer <secret>`, `Content-Type: text/plain; charset=utf-8`, `Idempotency-Key: <source>/<run start in UTC>` and `X-Report-Time: <run start>`. The sources are `world` and `sentiment` (`ingressSource` on each flow in `src/config.ts`). The key looks like `world/2026-11-03T11-40-00` and is built from the same run start that names the report file and the R2 object. The Grok bot's source, `grok-sentiment`, is not sent from here.
- Every attempt for a report sends the same key and the same bytes, so a retry after an answer that never arrived is stored once: ingress answers 201 with the new number the first time and 200 with the same number for a repeat.
- Up to 6 attempts, 15 seconds each, with random waits that grow from 1 second up to a 30 second cap. Only a network error, a timeout, 408, 429 or a 5xx is tried again. A 400, 401, 404, 405, 409, 413 or 415 would be refused every time, so it fails at once. A shutdown stops further retries.
- A failure never blocks or delays anything else. It sends one error: `ingress upload failed: <reason> | Source: <source> | Key: <key>`. The error carries neither the secret nor the report. The number ingress gave the report is on the console log: `<agent>: ingress stored <key> as seq <n>`.
- The secret is only sent over https (or to this machine in tests), redirects are not followed, and the secret is never logged.
### Order of importance
- After a report is composed, the steps run in this order: KV, then X (the 1-hour, pre-market and post-market reports and some 15-minute reports, see X posting), then R2. A failure in one never stops the ones after it.
- KV comes first because it is the only step with real-world consequences. The public API that will be built on KV is used by other bots, which make decisions from the data, so it has to arrive first. X is marketing and R2 is the archive, so neither is time-sensitive. A slow or failing KV upload (up to about 3.5 minutes of retries) delays X and R2, and that is accepted.
- Everything uploaded to KV is meant to be public, like what is posted to X. That is why KV gets the report without the list of research used (internal R2 keys) and without any R2 key.
### X posting
X is marketing: real customers use the API. Every post is made by `postToX` in `src/x/x.ts`, which breaks its links and adds the banner and the disclaimer (constants `X_BANNER` and `X_DISCLAIMER` in `src/config.ts`).
- Not scheduled. Breaking posts are part of the World Event Researcher flow, after the breaking blocks are recorded in `STATE/breaking-ledger.jsonl`. They come from any world run (06:40 to 18:22 on trading days), so one can come before the 07:50 pre-market post.
- What is posted: every breaking item (max 5 per run, `X_BREAKING_MAX_POSTS_PER_RUN`), every 1-hour report (7 a day), the pre-market and post-market reports, and the 15-minute reports at the session slots every 30 minutes from the open (09:30, 10:00, ... 16:00, 14 a day, `X_15_MINUTE_POST_EVERY_MINUTES`, `fifteenMinutePostDue` in `src/scheduling/marketSchedule.ts`). The 15-minute reports before the open and after the close (07:15, 07:35, 18:20, 18:35) are not posted, so the pre-market post is the first report post of the day and the post-market post the last. On early-close days the session slots end at 13:00. About 25 posts a day with breaking news. In `TIMING_TEST_MODE` 15-minute reports are not posted.
- Layout: a breaking post is the news, a blank line, the banner, and the disclaimer on the next line. Every other post (reports, `npm run x:post`) is the banner, a blank line, the text, a blank line, and the disclaimer. The news comes first in breaking posts because they are short and the news is what is read, and the banner comes first in long posts because X cuts them off in the timeline. The banner has no link, because the details are in the pinned post.
- Reports are posted as written, with no agent in between, after the KV upload and before the R2 upload. The 15-minute posts keep their price context. The 1-hour, pre-market and post-market prompts keep prices out (by instruction only).
- Length: the text itself is limited to `X_BREAKING_POST_LIMIT` (500 characters) for breaking posts and `X_MAX_POST_LENGTH` (24,000 characters, X allows 25,000) for the others, and the finished post, banner included, must also fit `X_MAX_POST_LENGTH`. A post over a limit is logged as an error and not posted.
- Links cost extra (a post with a URL is billed $0.20, one without $0.015), so `breakLinks` rewrites them before posting: a link with `http(s)://` or `www.` is removed, and a domain loses its ending (`Investing.com` becomes `Investing`, `finance.yahoo.com` becomes `yahoo`, `bbc.co.uk` becomes `bbc`). Endings that are also words (`it`, `is`, `news`, `live` ...) get the missing space put back instead (`said.It` becomes `said. It`). A name that is a domain (`C3.ai`) loses its ending too. The KV and API text is not changed. If a link is still left in the finished post it is rejected and logged. The endings are `DROP_ENDINGS` and `SPACE_ENDINGS` in `src/x/x.ts`.
- Nothing is retried. A post that succeeds is sent to the log channel as `x post (<type>) posted: <url>` and then the post, where `type` is `breaking`, `15-minute`, `1-hour`, `pre-market`, `post-market` or `manual`. A post that failed or was skipped is sent as an error.
### Staging
- Each report writer has a staging area in its own folder `AGENTS/<writer>/`: the `staging/` folder (not in git), `staging-index.jsonl` and `bookmark.json`. The researchers add to the 15-minute writer's area, and the 15-minute writer adds to the 1-hour writer's (`src/storage/staging.ts`).
- The index has one line for each waiting report, `{seq, time, agent, file, key}`: `time` is when it was staged and `key` its R2 key. `seq` starts at 1 and never repeats. A report is added by writing its file first and noting it in the index after.
- The bookmark, `{seq, at}`, is the last entry already used in a report and when that report was written. It starts as `{"seq": 0, "at": null}`. A missing or empty file counts as that. A damaged one is an error and the writer's runs fail until it is fixed.
- A writer uses everything after the bookmark that is within its lookback (2 hours, 3 hours for the 1-hour writer, which also writes the pre-market and post-market reports). Once the report is composed and has gone on, the bookmark moves first, then the used files are deleted by name and dropped from the index, so a crash cannot make a report use the same input twice. Reports staged while the writer was working are not touched.
- At the start of each run a sweep deletes what can never be used: entries already used (a crash left them), entries older than the lookback, and files in the folder that no entry notes (or leftover `.tmp` files) for longer than the lookback. They are all in R2.
- Everything that reads or changes one area runs one at a time inside the service.
### Session exports
- Every run of every agent (both researchers, both writers and the X Breaking Post Writer) is exported to R2 at `session_exports/<agent folder>/<date>/<time>.json`, with the run's start in UTC. The agent folders are `generalized_world_event_researcher`, `stock_market_sentiment_researcher`, `report_writer_15_minute`, `report_writer_1_hour` and `x_breaking_post_writer`. Failed runs are exported too.
- `opencode export` has to write to a file, so it writes to a temporary file in the OS temp folder, which is removed whatever happens. Nothing is saved in the project folder.
- The session is deleted from opencode only after R2 has confirmed the upload (5 attempts, ETag equal to the MD5). If the export or the upload fails, the session stays in opencode and one error goes to Slack with the key and the session id, so `opencode export <id>` can recover it. The error never carries the session itself.
- The export runs after the run's end time is taken, so it never changes the schedule. The run's own result (report, staging, log message) is handled once the export is done, so a slow upload delays it a little.
### Git sync
- The only state that exists nowhere else is kept in git by `src/storage/gitSync.ts`: the agents' memory files, the writers' `bookmark.json` and `staging-index.jsonl`, and `STATE/` (the breaking ledger and the schedule). Everything else is in R2, KV or Slack. The paths are `GIT_SYNC_PATHS` in `src/config.ts`: `AGENTS/generalized_world_event_researcher`, `AGENTS/stock_market_sentiment_researcher`, `AGENTS/report_writer_15_minute`, `AGENTS/report_writer_1_hour` and `STATE`. Workspace and staging folders are ignored by git, and `*.tmp` files (a half-written schedule) are never committed.
- It runs at the end of each researcher flow, and only when an hour has passed since the last round (`GIT_SYNC_INTERVAL_MS`), so about 24 commits a day. A round commits whatever changed in those paths as one commit by `data-bot` (`Auto-sync <time> (<n> files)`) and pushes it. Shutdown does one last round. It is off while `TIMING_TEST_MODE` is on.
- It works in the same checkout that is worked in by hand, so it only ever touches the listed paths (a commit by path leaves anything else you staged alone), and it waits when: another branch than `main` is checked out, git is busy (a rebase, merge or lock), or an agent that writes a path is running (its files could be half written), in which case that path goes in the next round, tried again after 10 minutes (`GIT_SYNC_RETRY_MS`).
- It never pushes commits that are not its own: if there are unpushed commits by anyone else, it commits but does not push, and the next round pushes once you have. A rejected push is never forced and never rebased, your files are left as they are, and the next round tries again.
- A failure is never allowed to fail a flow. A step that fails 3 times in a row, and then every 6th time, sends one error to Slack (`git sync: the push to origin has failed …`). Every git command has a 30 second timeout and cannot ask for a password. The push uses the credentials git already has, here the `gh` login. A folder that is not a git repository turns the sync off until restart, with one error.
### Agent memory limits
- Each agent keeps JSON memory files in `AGENTS/<agent>/`. After every run `src/research/budgets.ts` enforces their limits, set per agent in `src/config.ts`. The agent is told its limits and its current usage in the first message of each run.
- `lessons-learned.json`: 10 lessons, 3 KB. `source-ledger.json`: 30 sources, 10 KB, plus `ideas_to_try` (8). The oldest are pruned first. Each source carries `covers` (`penny`, `regular` or `both`); a value the code does not know is removed and counts as untagged.
- `pending-trending-topics.json` (World Event Researcher): 30 topics, 10 KB. Each topic carries `affects` (`penny`, `regular` or `both`), handled like `covers`. The code stamps `updated` itself: a topic with the same name and unchanged text keeps its time, a new or changed one gets the run's time. The topics changed longest ago are pruned first.
- `sentiment-rankings.json` (Sentiment Researcher): two sections, `penny` and `regular`, each limited on its own to 8 entries and 6 KB, so neither can crowd out the other. Within a section the weakest entries (lowest strength, then oldest `last`) are pruned first. The code also keeps a ticker in one section only, moves URLs out of `evidence` into `urls` (2 kept), cuts `evidence` to 200 characters and `market` to 120, and keeps `direction` (`bullish`, `bearish`, `contested`), `stage` (`emerging`, `heating_up`, `peaking`, `cooling`) and `flags` to their allowed values. An unknown direction becomes `contested` and an unknown stage `peaking`, the cautious reading.
- The first message of each run shows how many topics and sources carry each tag, how full each section is, and calls out a section with fewer than half the entries of the other.
- A file the agent leaves invalid is restored to its version from before the run. Anything pruned is discarded.
# Worker and KV
- `worker/` is a Cloudflare Worker (`market-data-agent`) served at `api.mdataagent.com`. It has locked upload routes (`/v1/upload/…`, used only by the data agent) and eight public read routes (`/v1/reports/…`).
- Routes, all `POST`: `/v1/upload/15-minute-report`, `/v1/upload/1-hour-report`, `/v1/upload/pre-market-report` and `/v1/upload/post-market-report` (a trailing slash is accepted). The agent sends `{ "writtenAt": "2026-01-31T14:05:09Z", "text": "..." }`, exactly those two fields. `text` is the report as posted to X: the header and body, without the list of research used.
- Locked down with a shared secret: `Authorization: Bearer <secret>`. The worker holds it as the secret `UPLOAD_TOKEN`, the agent as `CLOUDFLARE_WORKER_UPLOAD_TOKEN` in `.env`, next to `CLOUDFLARE_WORKER_URL` (`https://api.mdataagent.com`). Names are in `KV_ENV` in `src/config.ts`. Nothing else holds the secret and it is never printed or sent to Slack.
- Everything under `/v1/upload/` is authenticated first, so a caller without the secret cannot tell which routes exist: 401 with an empty body. Only then: 404 for an unknown route, 405 for any method but POST, 400 for a body that is not exactly `{ writtenAt, text }` (empty text, a `writtenAt` that is not a real time, in the future, or too old), 413 over 64 KB. A secret that is missing or shorter than 32 characters refuses every upload with 503, it never lets one through. Other paths are plain 404.
- Stored in the KV namespace `data-agent` (binding `REPORTS`): each report under `<type>:<writtenAt>` (history), with type `15-minute`, `1-hour`, `pre-market` or `post-market`, and the two newest of each type as `<type>:latest` and `<type>:previous`. Reading either of those is a single `get`, so the public API will not need to list keys. Every value is exactly `{ "writtenAt", "text" }`.
- The worker keeps the two newest reports: one newer than the latest pushes the latest down to previous, one between the two replaces the previous, one written at the same time as either replaces that one (so sending a report again is harmless), and an older one stays under its own history key only. The previous is written before the latest, so a retry after a failed upload repairs the state. A latest that is about to expire is not moved down, because KV refuses an expiration that close. That is about 3 KV writes per report.
- Every key is deleted 7 days after its own report was written (an absolute expiration, so an upload delay or being moved to previous does not extend it), `latest` and `previous` included. If the service stops for more than a week the latest disappears. Whoever reads it later should check `writtenAt` for freshness: a cycle with nothing new writes no report, so the latest can be older than 15 minutes.
- KV is eventually consistent: a write can take up to about a minute to be visible everywhere.
- The agent side is `src/storage/kv.ts`: up to 5 attempts (waits 2, 10, 30 and 90 seconds, 15 second timeout) for a network error, a timeout, a 5xx, 408 or 429. Any other refusal, like a wrong token or a rejected report, is not retried, because it would be refused every time. The address must be https (plain http only to this machine), and redirects are not followed.
- Deploys: Cloudflare builds the worker from `main` with root directory `/worker`, and only when a file under `worker/` changes (build watch paths `worker/*` in the dashboard, not in this repo). The secret is set once with `wrangler secret put UPLOAD_TOKEN` from `worker/` or in the dashboard under Variables & Secrets, and is not in git. Set both secrets before starting the service, or every report cycle sends a KV error.
- Locally: `cd worker && npx wrangler dev --var UPLOAD_TOKEN:<a throwaway of 32+ characters>` runs it with a simulated KV (kept in `worker/.wrangler/`, not in git). `npm run typecheck` checks the types. A `.dev.vars` file also works and is ignored by git.
### Public API
- Free and open to anyone: browsers, scripts and bots. No key, no login. Eight routes, all `GET` (`HEAD` and `OPTIONS` work too): `https://api.mdataagent.com/v1/reports/15-minute/latest`, `/15-minute/previous`, `/1-hour/latest`, `/1-hour/previous`, `/pre-market/latest`, `/pre-market/previous`, `/post-market/latest` and `/post-market/previous`. `latest` is the newest report of that type and `previous` the one before it.
- Each route is answered from one KV key (`<type>:latest` or `<type>:previous`). Nothing in the URL or the query string becomes a key, and there is no list call.
- The reply is JSON: `disclaimer`, `privacyPolicy`, `termsOfService` and `acceptableUsePolicy` (always `https://mdataagent.com/legal/disclaimer`, `/privacy`, `/terms` and `/use`), `writtenAt` (when the report was written, UTC, like `2026-11-01T03:11:33Z`) and `content` (the report exactly as stored, which is the text posted to X, without the list of research used). The policy links are constants in `worker/src/index.ts`.
- Check `writtenAt` for freshness. A cycle with nothing new writes no report, so `latest` can be hours old, about 12 hours old overnight (18:50 to 07:15 on trading days), and days old over a weekend or holiday. A route always serves whatever KV holds, test reports included, until a newer report replaces it.
- Errors: 404 `{"error":"no report yet"}` when the key is empty (`previous` before a second report, or after the 7-day expiry), 500 `{"error":"could not read the report"}` when KV fails or the stored value is damaged (never a 404, because that would say there is no report), 405 for other methods, 404 for every other path.
- Headers: `Access-Control-Allow-Origin: *` on every public reply, so any web page can call it, and `Cache-Control: public, max-age=30` on a report (errors are `no-store`). KV can lag up to about a minute behind an upload, so polling about once a minute is enough.
- Not built yet: rate limiting (on the Workers Free plan the 100,000 requests a day are shared with the report uploads, so heavy traffic could stop them, see the plan before launch), a history route, and the `/legal/privacy` page that the replies link to.
# Commands
#### Reports
- `npm run report:15`, `report:1h`, `report:pre` and `report:post` write one report now: the whole report writer flow, except the X post (the writer's `onSaved` is not set). `-- --dry` runs the agent and prints the report, and copies, uploads and uses up nothing, except that the agent's session is still exported to R2. Not while the service is running.
#### Timing test mode
- `TIMING_TEST_MODE` at the top of `src/config.ts`, false in production. When true, all four tasks run in fast succession: both researchers 5 min after each run ends, the 15-minute writer 7 min, the 1-hour writer 20 min (always as a 1-hour report, never pre-market or post-market, because there are no slots). The writers ignore their report slots, so they also run on weekends. The service prints a notice at startup and logs one to the log channel.
- The schedule is kept in `STATE/schedule-test.json` (not in git) instead of `STATE/schedule.json`, so the production times are never touched. A task with no entry in it is due at once. To delay one, write its `runAt`: the 1-hour writer should start only after two 15-minute reports exist.
- Everything else is real: R2 objects, Slack messages and X posts. Delete test posts from X by hand.
#### Run in Background
- `cd ~/code/data-agent && setsid nohup node src/index.ts >> ~/data-agent.log 2>&1 < /dev/null &`
- `kill $(pgrep -f '^node src/index.ts$')`
#### Deploy on Vercel
- `cd ~/code/data-agent`
- `npx vercel --prod`
#### Site (Vercel)
- `site/` is a Next.js app and the Vercel root directory.
- The home page is one markdown file, `site/content/index.md`, shown white on black under a header (name, a COPY button, the X link) and above a footer with the four legal links. Start its headings at `##`, because the page already has the one `#` heading (the build fails on a `#` heading outside a code block, and on an empty or missing file). Changing it needs a new deploy. It also documents the real report slots, API fields, errors and limits: when `src/scheduling/marketSchedule.ts` (slots), `worker/src/index.ts` (fields, errors, cache) or the rate limit changes, update the matching section of `index.md`.
- For agents the same content is served as raw markdown at `/index.md` (also at `/` for a request with `Accept: text/markdown`), as `/llms-full.txt`, and as a short index at `/llms.txt`, plus `robots.txt` and `sitemap.xml`. The COPY button copies exactly the `/index.md` text, which is the markdown file between a generated title block and a generated Legal section. Names, the summary sentence and the legal links are in `site/lib/siteContent.ts`.
- The page is built to WCAG 2.2 AA: landmarks and a skip link, one h1, visible focus, 44 px targets, 7:1 or better contrast, a spoken copy status, keyboard-reachable scrolling tables and code, no horizontal page scroll down to 320 px.
- Pushes to main never deploy it: `site/vercel.json` sets `git.deploymentEnabled` to false.
- Deploy by hand from `site/`: `npx vercel --prod`.
- Run it locally: `cd site && npm run dev`.
- The legal pages (`/legal/disclaimer`, `/legal/privacy`, `/legal/terms`, `/legal/use`) and their texts were removed from this repository when the project was archived; the links to them remain.
# TODO
### Breaking updates (`!!! UPDATE BREAKING !!!`)
Today only the original breaking story is flagged. Follow-up developments to an already flagged event are reported in the normal report body and are never flagged or posted.
Build a secondary system for updates:
- Its own marker, `!!! UPDATE BREAKING !!!`, with its own parsing. The current `isMarker` in `src/research/breaking.ts` deliberately does not match this marker, so it will not be mistaken for a normal breaking block.
- Its own ledger (for example `STATE/update-breaking-ledger.jsonl`), written by code like the breaking ledger.
- Its own checks in the researcher prompt: an update must name the original breaking ledger entry it follows, must itself have occurred within the last 45 minutes (the breaking window in the researcher prompt), and must be checked against earlier updates so the same update is not flagged twice.
- Its own X writer flow and prompt, so a post makes sense on its own for someone who never saw the original post. Consider a cap on updates per story.
- A decision on whether updates are logged to the console the same way as breaking news.
# Keep in Mind
### NYSE holidays
The holiday and early-close lists in `src/scheduling/marketSchedule.ts` cover 2026 and 2027. Extend them each year from the published NYSE calendar. After the last year listed every weekday counts as a trading day, so the researchers would run on holidays and the report writers would try to write reports.
