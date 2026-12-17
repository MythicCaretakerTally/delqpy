> 📈 **free trading signals — daily picks** — [subscribe here](https://194-242-56-10.sslip.io/m/gh)

# data-agent

Autonomous AI research agents that watched US stock-market sentiment and market-moving world events, and stored what they found in a SQLite database.

> **Status: archived.** This project is finished and is no longer maintained or running. It is published as-is for reference. Nothing here is financial advice.

## What it did

A long-running Node.js service (`data-agent/`) scheduled several agents through the trading day (US Eastern, weekdays):

- **Stock market sentiment researcher**: an [opencode](https://opencode.ai) agent that searched the open web for short-term sentiment on US-listed penny and regular stocks and wrote a ranked JSON report (`schemas/sentiment-rankings.schema.json`).
- **Generalized world event researcher**: an opencode agent that tracked verifiable real-world news and scheduled events that could move US stocks, with pending, current, resolved, unverified and breaking sections (`schemas/trending-topics.schema.json`).
- **Stock / world-event associator**: a tool-less agent that linked stocks to world events that affect them without naming them (sectors, commodities, regions).
- **Coinbase symbol checker**: a Claude Code session, limited to one read-only Coinbase tool, that checked whether each new ticker was tradable.

Code, not agents, validated every report, kept the history in SQLite (`data-agent-db/schema.sql`), added company, exchange and sector data from the public Nasdaq symbol directory, cleaned up stale stocks, backed the database up to Cloudflare R2, and archived each run and its agent session to R2. Errors and logs went to Slack.

`archive/` holds the earlier version of the system: report writers, a public report API (Cloudflare Worker), a Next.js site, posting to X, and a separate ingress/"nexus" service. It is kept for reference only.

## Layout

| Path | Contents |
|---|---|
| `data-agent/src/` | The service: scheduler, agent cycle, database, R2 and Slack clients, Coinbase checker, symbol lists |
| `data-agent/system-prompts/` | Agent system prompts |
| `data-agent/schemas/` | JSON schemas for the agents' output files |
| `data-agent/opencode.json` | Agent definitions and tool permissions |
| `data-agent/tests/` | Node test runner tests |
| `data-agent-db/schema.sql` | The database schema |
| `README-AGENT.md` | Detailed design notes written for coding agents |
| `archive/` | The previous system (not maintained) |

## Running it

Requirements: Node.js 26 or later, the [opencode](https://opencode.ai) CLI with access to the models in `data-agent/opencode.json`, and, for the Coinbase check, the Claude Code CLI with the Coinbase MCP connector signed in.

```sh
cp .env.example .env        # fill in Slack and R2 settings
cd data-agent
npm install
npm test                    # type-check and tests; never reads .env
npm run once                # one sentiment research cycle now
npm run once -- world       # one world research cycle now
npm start                   # the scheduled service
```

## License

[MIT](LICENSE)


---

### 📡 Daily signals

- free trading signals — daily picks → https://194-242-56-10.sslip.io/m/gh
- [Get the picks →](https://194-242-56-10.sslip.io/m/gh)
