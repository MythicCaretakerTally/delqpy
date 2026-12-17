// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { DurableObject } from "cloudflare:workers";

export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_REPORTS_PER_RESPONSE = 100;

export function formatUtcSeconds(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

export interface StoreRequest {
  idempotencyKey: string;
  source: string;
  reportTime: string;
  sha256: string;
  body: string;
}

export type StoreResult =
  | { status: "created"; seq: number }
  | { status: "duplicate"; seq: number }
  | { status: "conflict" };

export interface StoredReport {
  seq: number;
  source: string;
  idempotencyKey: string;
  reportTime: string;
  receivedAt: string;
  sha256: string;
  body: string;
}

export interface ListResult {
  epoch: string;
  head: number;
  oldest: number | null;
  hasMore: boolean;
  reports: StoredReport[];
}

type ReportRow = {
  seq: number;
  source: string;
  idem_key: string;
  report_time: string;
  received_at: number;
  sha256: string;
  body: string;
};

// One instance only (see index.ts): single-threaded, so sequence numbers are atomic and gapless.
export class ReportLog extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    // AUTOINCREMENT, not a bare INTEGER PRIMARY KEY: a plain rowid is reused after the highest row is deleted.
    sql.exec(`
      CREATE TABLE IF NOT EXISTS reports (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        idem_key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        report_time TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        body TEXT NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS reports_received_at ON reports (received_at)");
    sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    // Stable id for this log, returned by the read route so consumers can detect a reset.
    sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', ?)", crypto.randomUUID());
  }

  async store(request: StoreRequest): Promise<StoreResult> {
    // Arm before writing: if this throws, nothing was stored.
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + PRUNE_INTERVAL_MS);
    }

    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync((): StoreResult => {
      const existing = sql
        .exec<{ seq: number; sha256: string }>(
          "SELECT seq, sha256 FROM reports WHERE idem_key = ?",
          request.idempotencyKey,
        )
        .toArray();
      if (existing.length > 0) {
        const row = existing[0]!;
        return row.sha256 === request.sha256
          ? { status: "duplicate", seq: row.seq }
          : { status: "conflict" };
      }

      const inserted = sql
        .exec<{ seq: number }>(
          `INSERT INTO reports (idem_key, source, received_at, report_time, sha256, body)
           VALUES (?, ?, ?, ?, ?, ?)
           RETURNING seq`,
          request.idempotencyKey,
          request.source,
          Date.now(),
          request.reportTime,
          request.sha256,
          request.body,
        )
        .one();
      return { status: "created", seq: inserted.seq };
    });
  }

  list(after: number): ListResult {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<ReportRow>(
        `SELECT seq, source, idem_key, report_time, received_at, sha256, body
         FROM reports WHERE seq > ? ORDER BY seq LIMIT ?`,
        after,
        MAX_REPORTS_PER_RESPONSE + 1,
      )
      .toArray();
    const hasMore = rows.length > MAX_REPORTS_PER_RESPONSE;

    // sqlite_sequence survives pruning, so head never goes backwards (MAX(seq) would).
    const head = sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'reports'").toArray()[0]?.seq ?? 0;
    const oldest = sql.exec<{ oldest: number | null }>("SELECT MIN(seq) AS oldest FROM reports").one().oldest;
    const epoch = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'").one().value;

    return {
      epoch,
      head,
      oldest,
      hasMore,
      reports: rows.slice(0, MAX_REPORTS_PER_RESPONSE).map((row) => ({
        seq: row.seq,
        source: row.source,
        idempotencyKey: row.idem_key,
        reportTime: row.report_time,
        receivedAt: formatUtcSeconds(row.received_at),
        sha256: row.sha256,
        body: row.body,
      })),
    };
  }

  // Re-arms only while reports remain; store() re-arms it on the next upload.
  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM reports WHERE received_at < ?", Date.now() - RETENTION_MS);
    const remaining = sql.exec("SELECT 1 FROM reports LIMIT 1").toArray();
    if (remaining.length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + PRUNE_INTERVAL_MS);
    }
  }
}
