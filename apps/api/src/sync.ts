import {
  addDays,
  applyTeamRules,
  backupMap,
  coverFromBackup,
  evaluateSchedule,
  generateShifts,
  SHIFT_KINDS,
  type Assignment,
  type ShiftKind,
} from '@call-planner/core';
import { transaction, type Db } from './db';
import { bridgeDays } from './holidays';
import { callPool, listAssignments, listPeriods, listRequests, listServices, listShifts, poolShifts, type Period } from './repo';

function expectedShifts(db: Db, p: Period) {
  // Start a week early so a long weekend that begins before this schedule
  // (and runs into it) is seen, then keep the shifts that start in it.
  return generateShifts({
    start: addDays(p.startDate, -7),
    end: p.endDate,
    services: listServices(db),
    holidays: p.holidays.map((h) => h.date),
    bridgeDays: bridgeDays(p.holidays),
  }).filter((s) => s.date >= p.startDate);
}

/**
 * Make a period's shifts match the current services and holidays. Shifts
 * that still exist keep their assignments; removed ones take theirs along.
 */
export function regenerate(db: Db, p: Period): number {
  const shifts = expectedShifts(db, p);
  transaction(db, () => {
    const keep = new Set(shifts.map((s) => s.id));
    const del = db.prepare('DELETE FROM shifts WHERE id = ?');
    for (const s of listShifts(db, p.id)) if (!keep.has(s.id)) del.run(s.id);
    const upsert = db.prepare(
      `INSERT INTO shifts (id, period_id, service_id, kind, date, start, end, holiday)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET start = excluded.start, end = excluded.end, holiday = excluded.holiday`,
    );
    for (const s of shifts) upsert.run(s.id, p.id, s.serviceId, s.kind, s.date, s.start, s.end, s.holiday ? 1 : 0);
  });
  refreshCover(db, p.id);
  return shifts.length;
}

/** True when the period's shifts no longer match the services' coverage, holidays or hours. */
export function shiftsOutOfDate(db: Db, p: Period): boolean {
  const expected = new Map(expectedShifts(db, p).map((s) => [s.id, `${s.start}|${s.end}`]));
  const current = listShifts(db, p.id);
  return current.length !== expected.size || current.some((s) => expected.get(s.id) !== `${s.start}|${s.end}`);
}

/**
 * Re-apply cross-cover: unfilled weekday shifts of a team with a covering
 * service go to whoever is on that service's matching shift. Run after
 * anything that changes assignments, so cover follows the latest schedule.
 */
export function refreshCover(db: Db, periodId: string) {
  transaction(db, () => {
    db.prepare(
      "DELETE FROM assignments WHERE source = 'backup' AND shift_id IN (SELECT id FROM shifts WHERE period_id = ?)",
    ).run(periodId);
    const services = listServices(db);
    if (!services.some((s) => s.backupServiceId)) return;
    const ins = db.prepare("INSERT OR IGNORE INTO assignments (shift_id, user_id, locked, source) VALUES (?, ?, 0, 'backup')");
    for (const a of coverFromBackup(poolShifts(db, periodId), listAssignments(db, periodId), services)) {
      ins.run(a.shiftId, a.userId);
    }
  });
}

/**
 * After services change, bring every unpublished schedule up to date.
 * Published schedules are left as they are (the admin console flags them).
 */
export function syncUnpublished(db: Db) {
  // Leave schedules with published parts alone (the admin console flags them).
  for (const p of listPeriods(db)) if (p.status !== 'published' && !p.publishedServiceIds.length) regenerate(db, p);
}

export type Carry = Record<string, Record<ShiftKind, number>>;

/**
 * Calendar-year balance: for each surgeon, how many shifts of each kind they
 * did over (+) or under (−) their fair share in this year's earlier schedules
 * (e.g. January–June when this is July–December).
 */
export function yearCarry(db: Db, p: Period): Carry {
  const earlier = listPeriods(db).filter((q) => q.id !== p.id && q.year === p.year && q.endDate < p.startDate);
  const out: Carry = {};
  if (!earlier.length) return out;
  const services = listServices(db);
  const surgeons = callPool(db);
  // Occasional cover has no fair share, so nothing to even out.
  const occasional = new Set(surgeons.filter((u) => u.occasional).map((u) => u.id));
  for (const q of earlier) {
    // Only shifts someone took count: a schedule not filled in yet (or
    // locum-covered shifts) shouldn't count as everyone being under.
    const assignments = listAssignments(db, q.id);
    const taken = new Set(assignments.map((a) => a.shiftId));
    const { stats } = evaluateSchedule({
      backups: backupMap(services),
      shifts: applyTeamRules(poolShifts(db, q.id), services).filter((s) => taken.has(s.id)),
      surgeons,
      requests: listRequests(db, { periodId: q.id }),
      rules: q.rules,
      assignments,
    });
    for (const st of stats) {
      if (occasional.has(st.userId)) continue;
      const c = (out[st.userId] ??= { day: 0, night: 0, weekend: 0 });
      for (const k of SHIFT_KINDS) c[k] += st.counts[k] - st.targets[k];
    }
  }
  for (const c of Object.values(out)) for (const k of SHIFT_KINDS) c[k] = Math.round(c[k] * 10) / 10;
  return out;
}

/** Fair-share adjustment that evens out the year: take back what was over, give back what was under. */
export function carryAdjust(carry: Carry): Record<string, Record<ShiftKind, number>> {
  return Object.fromEntries(
    Object.entries(carry).map(([u, c]) => [u, { day: -c.day, night: -c.night, weekend: -c.weekend }]),
  );
}

/** Each surgeon's last weekend (Friday) in the ten weeks before this schedule starts, for spacing weekends out. */
export function lastWeekends(db: Db, p: Period): Record<string, string> {
  const rows = db
    .prepare(
      `SELECT a.user_id AS userId, MAX(s.date) AS date FROM assignments a JOIN shifts s ON s.id = a.shift_id
       WHERE s.kind = 'weekend' AND strftime('%w', s.date) = '5' AND s.date < ? AND s.date >= ?
       GROUP BY a.user_id`,
    )
    .all(p.startDate, addDays(p.startDate, -70)) as { userId: string; date: string }[];
  return Object.fromEntries(rows.map((r) => [r.userId, r.date]));
}

/** Rule check, fairness and request outcomes for a period (optionally with different assignments). */
export function evaluatePeriod(db: Db, p: Period, assignments: Assignment[] = listAssignments(db, p.id)) {
  const services = listServices(db);
  const carry = yearCarry(db, p);
  return {
    ...evaluateSchedule({
      backups: backupMap(services),
      shifts: applyTeamRules(poolShifts(db, p.id), services),
      surgeons: callPool(db),
      requests: listRequests(db, { periodId: p.id }),
      rules: p.rules,
      assignments,
      targetAdjust: carryAdjust(carry),
    }),
    /** Over (+) / under (−) fair share from this year's earlier schedules; already counted in the targets. */
    carry,
  };
}
