import { randomUUID } from 'node:crypto';
import { addDays } from '@call-planner/core';
import { transaction, type Db } from './db';
import { getPeriod, type Period } from './repo';
import { approvedForOf, servicePrintOf, surgeonPrintsOf, type ApprovalRow } from './routes/signoff';
import { refreshCover } from './sync';

/**
 * Split a schedule in two at a date, e.g. January–June into January–April
 * and May–June, so the first part can be sent for review and published on
 * its own. Shifts starting on or after the date (with who's on them, flags,
 * swaps and change-log entries) move to the new schedule. Requests go with
 * the dates they cover; one that spans the split is in both. Review and
 * publishing state is copied, and approvals that were current stay current
 * in both parts. Fairness carries over: the later part counts the earlier
 * one as earlier in the year.
 */
export function splitPeriod(db: Db, p: Period, at: string): { first: Period; second: Period } {
  const secondId = randomUUID();
  // Which approvals were up to date before the split (per service, for surgeons).
  const approvals = db.prepare('SELECT * FROM approvals WHERE period_id = ?').all(p.id) as unknown as ApprovalRow[];
  const wasCurrent = new Map<ApprovalRow, Set<string> | boolean>();
  for (const row of approvals) {
    if (row.kind === 'service') {
      wasCurrent.set(row, row.fingerprint === servicePrintOf(db, p.id, row.subject));
    } else {
      const current = surgeonPrintsOf(db, p, row.subject);
      wasCurrent.set(row, new Set(Object.keys(current).filter((k) => approvedForOf(db, p, row, current, k))));
    }
  }

  transaction(db, () => {
    db.prepare(
      `INSERT INTO periods (id, year, half, start_date, end_date, status, request_deadline, holidays_json, rules_json, published_at)
       SELECT ?, year, half, ?, end_date, status, request_deadline, holidays_json, rules_json, published_at FROM periods WHERE id = ?`,
    ).run(secondId, at, p.id);
    db.prepare('UPDATE periods SET end_date = ? WHERE id = ?').run(addDays(at, -1), p.id);

    // Shifts (and who's on them) belong to the part they start in.
    db.prepare('UPDATE shifts SET period_id = ? WHERE period_id = ? AND date >= ?').run(secondId, p.id, at);
    const moved = `SELECT id FROM shifts WHERE period_id = ?`;
    for (const table of ['flags', 'trades']) {
      db.prepare(`UPDATE ${table} SET period_id = ? WHERE period_id = ? AND shift_id IN (${moved})`).run(secondId, p.id, secondId);
    }
    db.prepare(`UPDATE publish_snapshot SET period_id = ? WHERE period_id = ? AND shift_id IN (${moved})`).run(secondId, p.id, secondId);
    db.prepare("UPDATE change_log SET period_id = ? WHERE period_id = ? AND action = 'shift' AND date >= ?").run(secondId, p.id, at);

    // Requests: wholly after the split move; ones spanning it are copied.
    db.prepare('UPDATE requests SET period_id = ? WHERE period_id = ? AND start_date >= ?').run(secondId, p.id, at);
    const spanning = db.prepare('SELECT id FROM requests WHERE period_id = ? AND end_date >= ?').all(p.id, at) as { id: string }[];
    for (const r of spanning) {
      db.prepare(
        `INSERT INTO requests (id, period_id, user_id, type, start_date, end_date, shift_kinds, start_time, note, status, admin_note, created_at, decided_at)
         SELECT ?, ?, user_id, type, start_date, end_date, shift_kinds, start_time, note, status, admin_note, created_at, decided_at
         FROM requests WHERE id = ?`,
      ).run(randomUUID(), secondId, r.id);
    }

    // Services sent for review or published on their own: the same in both parts.
    for (const table of ['published_services', 'review_services']) {
      const cols = table === 'published_services' ? 'service_id, published_at, published_by' : 'service_id, sent_at, sent_by';
      db.prepare(`INSERT INTO ${table} (period_id, ${cols}) SELECT ?, ${cols} FROM ${table} WHERE period_id = ?`).run(secondId, p.id);
    }
  });

  const first = getPeriod(db, p.id)!;
  const second = getPeriod(db, secondId)!;

  // Approvals: what was approved and unchanged stays approved in both parts.
  transaction(db, () => {
    const upsert = db.prepare(
      `INSERT INTO approvals (period_id, kind, subject, approved_by, fingerprint, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (period_id, kind, subject) DO UPDATE SET fingerprint = excluded.fingerprint`,
    );
    for (const row of approvals) {
      const current = wasCurrent.get(row)!;
      for (const part of [first, second]) {
        let print: string;
        if (row.kind === 'service') {
          print = current ? servicePrintOf(db, part.id, row.subject) : 'changed-before-split';
        } else {
          const now = surgeonPrintsOf(db, part, row.subject);
          const good = current as Set<string>;
          // Only the services the approval covered (sent for review at the time).
          const covered = row.fingerprint.startsWith('{') ? Object.keys(JSON.parse(row.fingerprint)) : Object.keys(now);
          print = JSON.stringify(
            Object.fromEntries(Object.keys(now).filter((k) => covered.includes(k)).map((k) => [k, good.has(k) ? now[k] : 'changed-before-split'])),
          );
        }
        upsert.run(part.id, row.kind, row.subject, row.approved_by, print, row.note, row.created_at);
      }
    }
  });

  refreshCover(db, first.id);
  refreshCover(db, second.id);
  return { first, second };
}
