// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import type { DatabaseSync } from "node:sqlite";

export interface IncomingReport {
  seq: number;
  source: string;
  idempotencyKey: string;
  reportTime: string;
  receivedAt: string;
  sha256: string;
  body: string;
}

export interface StoredReport extends IncomingReport {
  id: number;
  epoch: string;
  storedAt: string;
}

export interface InsertResult {
  inserted: number;
  duplicates: number;
  conflicts: number[];
}

export interface ReportStore {
  insertMany(epoch: string, reports: readonly IncomingReport[]): InsertResult;
  latest(options?: { source?: string; limit?: number }): StoredReport[];
  count(source?: string): number;
}

interface Row {
  id: number;
  epoch: string;
  seq: number;
  source: string;
  idempotency_key: string;
  report_time: string;
  received_at: string;
  sha256: string;
  body: string;
  stored_at: string;
}

const toStored = (row: Row): StoredReport => ({
  id: row.id,
  epoch: row.epoch,
  seq: row.seq,
  source: row.source,
  idempotencyKey: row.idempotency_key,
  reportTime: row.report_time,
  receivedAt: row.received_at,
  sha256: row.sha256,
  body: row.body,
  storedAt: row.stored_at,
});

export function createReportStore(db: DatabaseSync): ReportStore {
  const insert = db.prepare(
    `INSERT INTO reports (epoch, seq, source, idempotency_key, report_time, received_at, sha256, body, stored_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (epoch, seq) DO NOTHING`,
  );
  const existing = db.prepare("SELECT sha256 FROM reports WHERE epoch = ? AND seq = ?");
  const latestAll = db.prepare("SELECT * FROM reports ORDER BY id DESC LIMIT ?");
  const latestBySource = db.prepare("SELECT * FROM reports WHERE source = ? ORDER BY id DESC LIMIT ?");
  const countAll = db.prepare("SELECT count(*) AS n FROM reports");
  const countBySource = db.prepare("SELECT count(*) AS n FROM reports WHERE source = ?");

  return {
    // All or nothing. A report already stored (same epoch and seq) is left alone; one stored with a different hash is reported as a conflict.
    insertMany(epoch: string, reports: readonly IncomingReport[]): InsertResult {
      const result: InsertResult = { inserted: 0, duplicates: 0, conflicts: [] };
      db.exec("BEGIN IMMEDIATE");
      try {
        const storedAt = new Date().toISOString();
        for (const report of reports) {
          const written = insert.run(
            epoch,
            report.seq,
            report.source,
            report.idempotencyKey,
            report.reportTime,
            report.receivedAt,
            report.sha256,
            report.body,
            storedAt,
          );
          if (written.changes === 1) {
            result.inserted += 1;
            continue;
          }
          result.duplicates += 1;
          const stored = existing.get(epoch, report.seq) as { sha256: string } | undefined;
          if (stored !== undefined && stored.sha256 !== report.sha256) result.conflicts.push(report.seq);
        }
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // The transaction is already gone.
        }
        throw error;
      }
    },

    latest(options: { source?: string; limit?: number } = {}): StoredReport[] {
      const limit = options.limit ?? 100;
      const rows = (options.source === undefined ? latestAll.all(limit) : latestBySource.all(options.source, limit)) as unknown as Row[];
      return rows.map(toStored);
    },

    count(source?: string): number {
      const row = (source === undefined ? countAll.get() : countBySource.get(source)) as { n: number };
      return row.n;
    },
  };
}
