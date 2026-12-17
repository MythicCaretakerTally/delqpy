# quant-bot: notes for agents
README.md is human-owned and read-only for agents: read it first (rules). This file holds only context and gotchas the code cannot tell you. Keep it short. Never put plans here: give plans to the human in chat.

## What this is
An agent-driven quantitative trading system that will eventually be connected to the human's real portfolio, so security comes first.
- Producers (the data-agent in `../data-agent`: researchers that scrape the web and X) POST text reports to **ingress** (`ingress/`, a Cloudflare Worker whose Durable Object numbers and stores them for 7 days).
- **nexus** (`nexus/`, a Node process) is the core loop. It PULLS reports from ingress every 20 s and logs them. Agents, triggers and market-hours jobs come later.
- `ingress/UPLOAD-GUIDE.md` is the producer-side contract, written for the agent building the client in another repo. Keep it accurate whenever the upload contract changes.
- `../data-agent` is the reference for patterns (Slack pusher, ET market-hours scheduling, atomic state files). It is the human's live production service: read it, never modify it, never touch its processes.

## Decisions the human has made (do not re-litigate)
Security
- Nexus never accepts inbound connections. It only calls out.
- Report text is untrusted (scraped web and X text: prompt injection). No agent that reads raw report text may get trade authority.
- Ingress is a buffer, not the archive: producers keep their own permanent copies.
- Ingress is reachable only on the one production custom domain (attached in the Cloudflare dashboard): `workers_dev` and `preview_urls` stay false.
- Ingress auth fails closed. Upload secrets (`INGRESS_SECRET_ONE/TWO`) and read secrets (`INGRESS_READ_SECRET_ONE/TWO`) are separate sets, and no secret is bound to a source: any valid upload secret may upload any source. Accepted trade-off: a leaked upload secret can impersonate any source.
- The sources are `world`, `sentiment` and `grok-sentiment`. The name is "ingress", never "ingest".

Errors and logs (nexus)
- Every error goes through `pushError` to Slack. No console or file output for errors, except `pushError`'s own fallback when Slack itself fails.
- `pushLog` only prints to the console until a Slack log channel exists; then change that one function. Received report lines are data, not logs: never send them to Slack.

Behaviour
- Jobs run on their own interval, are never awaited by the loop, and run one at a time. Each has a required time limit (`ingress-data`: 30 s).
- A corrupt cursor file stops the job and alerts, because silently replaying days of reports could be worse. The human deletes the file to accept a replay. With no file, the first start replays what ingress still holds. (The cursor file is state, not an error log, so writing it is fine.)
- `run.sh` flags (`-d`, `-b`, `-s`) are the human's spec: keep them and extend in the same style.
- `src/` stays organized in feature folders; `nexus/tests/` stays flat.
- `nexus/state/` is tracked in git, on purpose: if the cursor is lost nexus would replay days of reports. The running nexus commits and pushes ONLY `nexus/state` to `main` every 10 minutes as `nexus-bot` (its `git-sync` job, modelled on the data-agent's git sync), and once more at shutdown. A push rejected because the remote is ahead is an error for the human; nexus never pulls or rebases. Everything in `state/` is committed except `*.tmp`, so never put secrets or a raw database file there.
- Persistence is SQLite (Node's built-in `node:sqlite`), one file: `nexus/data/nexus.db`, gitignored, deliberately NOT under `state/`. Every report ingress returns goes in whole (one `reports` table with a `source` column), with `(epoch, seq)` unique; the SHA-256 is verified first. Full retention: no cleanup. A database that fails its startup check stops nexus (exit 1). Reports fetched before the database existed (seq 1..50) are only in the R2 archive. The stock-data schema and how the file moves between machines are not decided yet.

Told to us, not built yet
- Direction: each watched stock becomes its own data record (the set of watched stocks grows and shrinks, driven by agents and data). Agents change it only through writer APIs (e.g. `modifyPrice(stock, price)`), never directly. Buying through Tradier stays deterministic: it happens only when the agents have populated every required field and the price hits their buy-at.
- Market-hours jobs (e.g. every 10 s, Monday to Friday, 06:00 to 17:00 ET) and triggers ("if X happens during a job, trigger an agent"). Use `America/New_York`, never a fixed offset. The data-agent's `src/scheduling/marketSchedule.ts` already handles DST, holidays and early closes; its holiday list needs extending every year.
- A Slack log channel, and a service manager with restart plus a heartbeat (alerts come from the process itself, so a dead process says nothing).

## Hard rules (learned from real incidents)
- **Never kill a process by name or pattern** (`pgrep -f`, `pkill`, `killall`). The human runs real services here, and the data-agent's command line is exactly `node src/index.ts`, the same as nexus. An agent's test once matched it, sent it SIGINT and left it stopped. Only signal a PID you started yourself (`cmd & pid=$!`; NOT `(cd x && cmd & echo $!)`, which gives the wrapper's PID) and check `readlink /proc/<pid>/cwd` first. On this machine node's process name is `MainThread`, so name filters also miss processes, and `wrangler dev` respawns `workerd` until its parent is stopped. Bound every wait.
- **Never create, change, move, delete or read `nexus/.env`, `ingress/.dev.vars` or any other secret file.** Checking that it exists and when it changed is fine. Tests that need settings use a scratch copy of the project in the scratchpad with its own `.env`, or `--var`.
- Backup: the `db-backup` job (hourly, `src/jobs/db-backup.ts`) uploads a gzipped consistent snapshot of `nexus.db` (`backup()`, never a copy of the live WAL file) to R2 as `nexus-db/<UTC date>/nexus-<UTC timestamp>.db.gz`, and skips a run when nothing was stored since the last one. R2 is never cleaned up (the human's decision). Settings: `CLOUDFLARE_R2_ENDPOINT`, `_NAME`, `_ACCESS_KEY`, `_SECRET_ACCESS_KEY` in `nexus/.env`, a token scoped to the quant-bot bucket only (same names as data-agent, separate token). Signing is hand-written SigV4 in `src/storage/r2.ts`, no SDK. The job is only started for the default data folder, so tests and scratch copies never reach R2; agents have no R2 credentials and cannot test against the real bucket. Under `./run.sh -d` every `src/` change restarts nexus on the real `.env` and so uploads a backup.
- Run nexus tests with `npm test`, never `node --test` directly: the script sets `NEXUS_ENV_FILE`, `NEXUS_STATE_DIR` and `NEXUS_DATA_DIR` so no test can reach real Slack or write the real state or database.
- Never deploy (agents have no Cloudflare credentials). Never stage or commit (README.md). The one exception is the human's decision that the running nexus's `git-sync` job commits `nexus/state`; never run git against the real repository to test it (tests use temporary repos, and the job only starts when the state folder is the real default).

## Gotchas
- The Write tool turns a typed backslash-u-2028 escape into a raw U+2028 character, which breaks regex literals. Use `String.fromCharCode`.
- nexus runs TypeScript directly (no build, no `dist/`): relative imports end in `.ts`, type-only imports use `type`, no `enum` or `namespace`. `npm run typecheck` enforces it; Node does not type-check.
- nexus reads its settings through `loadEnv()` (process environment first, then `.env`) at the moment it uses them, so editing `.env` applies without a restart. There is no `--env-file`.
- `npm install` writes `^` ranges: use `--save-exact` (ingress has an `.npmrc` for it, nexus does not) and check `package.json`.
- Workers Builds installs devDependencies in an environment that holds the Cloudflare deploy token: keep ingress devDependencies minimal. `@cloudflare/vitest-pool-workers` is deprecated; use `@cloudflare/vitest-plugin`, which isolates storage per test file, not per test.
- Bump ingress's `compatibility_date` deliberately: it changes runtime behaviour.

## Before you report work done
`npm run typecheck` and `npm test` pass, versions are exact-pinned, nothing is staged. For logic that matters, break it on purpose and confirm a test fails. Live checks use only a fake Slack, a local ingress, a fake S3 for R2 and a scratch copy of nexus.


---

📡 Signals: [free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
