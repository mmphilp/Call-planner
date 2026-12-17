import { randomUUID } from 'node:crypto';
import {
  addDays,
  applyTeamRules,
  backupMap,
  coverFromBackup,
  DAY_NAMES,
  dayOfWeek,
  DEFAULT_RULES,
  evaluateSchedule,
  halfYearRange,
  longDate,
  optimizeSchedule,
  planWeeks,
  requestCovers,
  trackedHoliday,
  weekStart,
  type Assignment,
  type Half,
  type OptimizeResult,
  type Shift,
  type ShiftKind,
} from '@call-planner/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { transaction, type Db } from '../db';
import { splitPeriod } from '../split';
import { calendarHolidays, defaultHolidays, nameShifts, normalizeHolidays } from '../holidays';
import { changedShiftIds, holderOf, logShiftChange, logStatus, snapshotOnPublish } from '../changelog';
import { carryAdjust, evaluatePeriod, lastWeekends, yearCarry, regenerate as syncRegenerate, refreshCover as syncRefreshCover, shiftsOutOfDate } from '../sync';
import { canEditShift, canView, dateStr, httpError, me, parse, requireAdmin, requireScheduler, requireViewer } from '../http';
import {
  callPool,
  optimizerPool,
  getPeriod,
  listAssignments,
  listPeriods,
  listRequests,
  listRoutine,
  listServices,
  listShifts,
  poolShifts,
  listUsers,
  isLive,
  isVisible,
  LIVE_SQL,
  occasionalCheck,
  REVIEW_SQL,
  type Period,
  type User,
} from '../repo';

const rulesBody = z
  .object({
    minRestHours: z.number().min(0).max(48),
    preferredRestHours: z.number().min(0).max(48),
    maxNightsPerWeek: z.number().int().min(0).max(7),
    minWeekendsOffBetween: z.number().int().min(0).max(8),
    preferredSpacingDays: z.number().min(0).max(14),
    weights: z.record(z.string(), z.number().min(0)),
    kindWeights: z.record(z.string(), z.number().min(0)),
  })
  .partial();

// Holidays are { date: observed day, name }; bare dates are still accepted.
const holidayList = z.array(z.union([dateStr, z.object({ date: dateStr, name: z.string().trim().min(1).max(60) })]));

/** Normalized, de-duplicated holiday list for storage. */
const storeHolidays = (raw: z.infer<typeof holidayList>) => {
  const seen = new Set<string>();
  return JSON.stringify(
    normalizeHolidays(raw).filter((h) => {
      const k = `${h.date}|${h.name}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }),
  );
};

const periodPatch = z.object({
  status: z.enum(['draft', 'open', 'closed', 'review', 'published']).optional(),
  requestDeadline: dateStr.nullable().optional(),
  holidays: holidayList.optional(),
  rules: rulesBody.optional(),
});

interface HolidayOccurrence {
  /** The holiday as tracked for rotation, e.g. "Christmas". */
  name: string;
  /** How to show it, e.g. "Christmas Eve & Christmas". */
  label: string;
  /** The observed day. */
  date: string;
  periodId: string;
  periodLabel: string;
  status: Period['status'];
  covers: {
    shiftId: string;
    serviceId: string;
    kind: ShiftKind;
    userId: string | null;
    coveredBy: string | null;
    crossCover: boolean;
  }[];
}

/** SQL: the assignment isn't occasional cover (a surgeon in a service they only cover occasionally; only changed by hand). */
const NOT_OCCASIONAL = `NOT EXISTS (
  SELECT 1 FROM user_services us JOIN shifts sh ON sh.id = assignments.shift_id
  WHERE us.user_id = assignments.user_id AND us.service_id = sh.service_id AND us.occasional = 1)`;

export function periodRoutes(app: FastifyInstance, db: Db) {
  /** Load a period the current user is allowed to see. */
  const visiblePeriod = (req: FastifyRequest, id: string): Period => {
    const p = getPeriod(db, id);
    if (!p || (p.status === 'draft' && !canView(me(req)))) throw httpError(404, 'Schedule period not found');
    return p;
  };

  /**
   * A period the current user may change: unpublished, or published for
   * one-shift edits (which go live and are logged). By default only the
   * overall admin may change it.
   */
  const editablePeriod = (req: FastifyRequest, id: string, opts: { teamAdmins?: boolean; published?: boolean } = {}): Period => {
    if (opts.teamAdmins) requireScheduler(req);
    else requireAdmin(req);
    const p = visiblePeriod(req, id);
    if (p.status === 'published' && !opts.published) throw httpError(409, 'Unpublish the schedule before changing it');
    return p;
  };

  const regenerate = (p: Period) => syncRegenerate(db, p);
  const refreshCover = (periodId: string) => syncRefreshCover(db, periodId);

  /** Every holiday in every schedule, with who covered it (for the rotation page and the optimizer). */
  const holidayCoverage = () =>
    listPeriods(db).flatMap((period) => {
      const owner = new Map(listAssignments(db, period.id).map((a) => [a.shiftId, a]));
      const byHoliday = new Map<string, HolidayOccurrence>();
      for (const s of nameShifts(listShifts(db, period.id), period.holidays)) {
        const a = owner.get(s.id);
        for (const name of s.holidayNames ?? []) {
        // Christmas Eve and Christmas are tracked together, dated on Christmas when it's observed.
        const group = period.holidays.filter((x) => trackedHoliday(x.name) === name);
        const h = group.find((x) => x.name === name) ?? group[0];
        const key = `${name}|${h.date}`;
        if (!byHoliday.has(key)) {
          const label = [...new Set(group.map((x) => x.name))].join(' & ');
          byHoliday.set(key, { name, label, date: h.date, periodId: period.id, periodLabel: period.label, status: period.status, covers: [] });
        }
        byHoliday.get(key)!.covers.push({
          shiftId: s.id,
          serviceId: s.serviceId,
          kind: s.kind,
          userId: a?.userId ?? null,
          coveredBy: s.coveredBy ?? null,
          crossCover: a?.source === 'backup',
        });
        }
      }
      return [...byHoliday.values()];
    });

  /** userId → holidays they covered the last time each came round before this schedule. */
  const lastHolidayCover = (p: Period): Record<string, string[]> => {
    const latest = new Map<string, HolidayOccurrence>();
    for (const o of holidayCoverage()) {
      if (o.date >= p.startDate) continue;
      if (!latest.has(o.name) || latest.get(o.name)!.date < o.date) latest.set(o.name, o);
    }
    const out: Record<string, string[]> = {};
    for (const o of latest.values()) {
      for (const c of o.covers) if (c.userId) (out[c.userId] ??= []).includes(o.name) || out[c.userId].push(o.name);
    }
    return out;
  };

  app.get('/api/holidays/history', async (req) => {
    requireViewer(req);
    return holidayCoverage().sort((a, b) => a.date.localeCompare(b.date));
  });

  app.get('/api/rules/defaults', async () => DEFAULT_RULES);

  app.get('/api/periods', async (req) => {
    const all = listPeriods(db);
    return canView(me(req)) ? all : all.filter((p) => p.status !== 'draft');
  });

  app.post('/api/periods', async (req, reply) => {
    requireAdmin(req);
    const body = parse(
      z.object({
        year: z.number().int().min(2000).max(2100),
        half: z.union([z.literal(1), z.literal(2)]),
        requestDeadline: dateStr.nullable().optional(),
        holidays: holidayList.optional(),
      }),
      req.body,
    );
    if (db.prepare('SELECT 1 FROM periods WHERE year = ? AND half = ?').get(body.year, body.half)) {
      throw httpError(409, 'That half-year already exists');
    }
    const { start, end } = halfYearRange(body.year, body.half as Half);
    const id = randomUUID();
    db.prepare(
      `INSERT INTO periods (id, year, half, start_date, end_date, request_deadline, holidays_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      body.year,
      body.half,
      start,
      end,
      body.requestDeadline ?? null,
      // New schedules start with the group's holidays on their usual observed days.
      body.holidays ? storeHolidays(body.holidays) : JSON.stringify(defaultHolidays(start, end)),
    );
    const p = getPeriod(db, id)!;
    regenerate(p);
    reply.code(201);
    return p;
  });

  app.get<{ Params: { id: string } }>('/api/periods/:id', async (req) => visiblePeriod(req, req.params.id));

  /**
   * Split a schedule at a date (e.g. May 1: January–April and May–June) so
   * part of it can be released on its own. Overall admin only.
   */
  app.post<{ Params: { id: string } }>('/api/periods/:id/split', async (req) => {
    requireAdmin(req);
    const p = visiblePeriod(req, req.params.id);
    const { date } = parse(z.object({ date: dateStr }), req.body);
    if (date <= p.startDate || date > p.endDate) {
      throw httpError(400, `Pick a date after ${longDate(p.startDate)} and no later than ${longDate(p.endDate)}`);
    }
    return splitPeriod(db, p, date);
  });

  app.patch<{ Params: { id: string } }>('/api/periods/:id', async (req) => {
    requireAdmin(req);
    const p = visiblePeriod(req, req.params.id);
    const body = parse(periodPatch, req.body);
    if (p.status === 'published' && (body.holidays || body.rules) && body.status !== 'closed') {
      throw httpError(409, 'Unpublish the schedule before changing it');
    }
    // Changing holidays rebuilds shifts, which would change services already published.
    if (body.holidays && p.publishedServiceIds.length) {
      throw httpError(409, 'Some services are published; unpublish them before changing holidays');
    }
    const statusChanged = !!body.status && body.status !== p.status;
    transaction(db, () => {
      if (body.status) {
        db.prepare('UPDATE periods SET status = ?, published_at = ? WHERE id = ?').run(
          body.status,
          body.status === 'published' ? new Date().toISOString() : null,
          p.id,
        );
      }
      if (body.requestDeadline !== undefined) {
        db.prepare('UPDATE periods SET request_deadline = ? WHERE id = ?').run(body.requestDeadline, p.id);
      }
      if (body.holidays) {
        db.prepare('UPDATE periods SET holidays_json = ? WHERE id = ?').run(storeHolidays(body.holidays), p.id);
      }
      if (body.rules) db.prepare('UPDATE periods SET rules_json = ? WHERE id = ?').run(JSON.stringify(body.rules), p.id);
    });
    const updated = getPeriod(db, p.id)!;
    if (body.holidays) regenerate(updated);
    if (statusChanged) {
      logStatus(db, p.id, me(req).id, body.status!);
      // Publishing logs anything changed while it was unpublished. Services
      // already published on their own were logged live, so skip those.
      if (body.status === 'published') {
        const rest = listServices(db).map((s) => s.id).filter((id) => !p.publishedServiceIds.includes(id));
        snapshotOnPublish(db, p.id, me(req).id, p.publishedServiceIds.length ? rest : undefined);
      }
      // Unpublishing the whole schedule unpublishes every service too.
      if (p.status === 'published') db.prepare('DELETE FROM published_services WHERE period_id = ?').run(p.id);
      // Out of review (withdrawn, reopened or published): services sent on their own go back too.
      if (body.status !== 'review') db.prepare('DELETE FROM review_services WHERE period_id = ?').run(p.id);
    }
    return getPeriod(db, p.id)!;
  });

  /**
   * Delete a whole schedule with everything in it (shifts, assignments,
   * requests, flags, approvals, change log). A published one (wholly or by
   * service) needs `?force=1`: it disappears from surgeons' apps and calendars.
   */
  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>('/api/periods/:id', async (req) => {
    requireAdmin(req);
    const p = visiblePeriod(req, req.params.id);
    if ((p.status === 'published' || p.publishedServiceIds.length) && req.query.force !== '1') {
      throw httpError(409, 'This schedule is published; deleting it removes it from surgeons’ apps and calendars');
    }
    db.prepare('DELETE FROM periods WHERE id = ?').run(p.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/periods/:id/generate', async (req) => {
    const p = editablePeriod(req, req.params.id);
    if (p.publishedServiceIds.length) throw httpError(409, 'Some services are published; unpublish them before rebuilding shifts');
    return { shiftCount: regenerate(p) };
  });

  app.get<{ Params: { id: string } }>('/api/periods/:id/schedule', async (req) => {
    const p = visiblePeriod(req, req.params.id);
    const isAdmin = canView(me(req));
    const people = listUsers(db).map((u) => ({ id: u.id, name: u.name, phone: u.phone }));
    // Surgeons see the services out for review (proposed) or published.
    const whole = isAdmin || p.status === 'published' || p.status === 'review';
    const shifts = listShifts(db, p.id).filter((s) => whole || isVisible(p, s.serviceId));
    const liveShift = new Set(shifts.map((s) => s.id));
    return {
      period: p,
      // Admins are warned when the shifts no longer match the services.
      shiftsOutOfDate: isAdmin ? shiftsOutOfDate(db, p) : undefined,
      services: listServices(db),
      shifts: nameShifts(shifts, p.holidays),
      calendarHolidays: calendarHolidays(p.startDate, p.endDate, p.holidays),
      // Shifts changed after the schedule was first published.
      changedShiftIds: changedShiftIds(db, p.id),
      // Surgeons see assignments once the schedule is out for review (proposed) or published.
      assignments: whole ? listAssignments(db, p.id) : listAssignments(db, p.id).filter((a) => liveShift.has(a.shiftId)),
      people,
    };
  });

  const report = (p: Period) => evaluatePeriod(db, p);

  app.get<{ Params: { id: string } }>('/api/periods/:id/report', async (req) => {
    requireViewer(req);
    return report(visiblePeriod(req, req.params.id));
  });

  const scopeBody = z.object({
    serviceIds: z.array(z.string()).optional(),
    kinds: z.array(z.enum(['day', 'night', 'weekend'])).optional(),
  });

  /**
   * Which shifts a request may touch. The overall admin can pick any
   * services/kinds (default: everything); a team admin only gets weekday
   * shifts of their own services.
   */
  const scopeFor = (user: User, body: z.infer<typeof scopeBody>) => {
    let serviceIds = body.serviceIds ?? (user.role === 'admin' ? listServices(db).map((s) => s.id) : user.adminServiceIds);
    let kinds: ShiftKind[] = body.kinds ?? ['day', 'night', 'weekend'];
    if (user.role !== 'admin') {
      if (serviceIds.some((id) => !user.adminServiceIds.includes(id))) {
        throw httpError(403, 'You can only schedule your own team');
      }
      kinds = kinds.filter((k) => k !== 'weekend');
    }
    const services = new Set(serviceIds);
    const kindSet = new Set(kinds);
    return (s: { serviceId: string; kind: ShiftKind }) => services.has(s.serviceId) && kindSet.has(s.kind);
  };

  /** Routine weekday assignments that apply to these shifts (skipping holidays and time off). */
  const routineFor = (shifts: Shift[], periodId: string, poolIds: Set<string>): Assignment[] => {
    const weekly = new Set(listServices(db).filter((s) => s.weekdayMode === 'week').map((s) => s.id));
    const routine = new Map(
      listRoutine(db)
        .filter((r) => !weekly.has(r.serviceId))
        .map((r) => [`${r.serviceId}|${r.kind}|${r.weekday}`, r.userId]),
    );
    if (!routine.size) return [];
    const eligible = new Map(callPool(db).map((u) => [u.id, new Set(u.serviceIds)]));
    const away = listRequests(db, { periodId }).filter((r) => r.type === 'unavailable' && r.status !== 'denied');
    const out: Assignment[] = [];
    for (const s of shifts) {
      if (s.kind === 'weekend' || s.holiday) continue;
      const userId = routine.get(`${s.serviceId}|${s.kind}|${dayOfWeek(s.date)}`);
      if (!userId || !poolIds.has(userId) || !eligible.get(userId)?.has(s.serviceId)) continue;
      if (away.some((r) => r.userId === userId && requestCovers(r, s))) continue;
      out.push({ shiftId: s.id, userId, locked: true });
    }
    return out;
  };

  /**
   * Work out a schedule for the shifts in scope without saving it. Everything
   * outside the scope (and locked shifts in it) stays as it is.
   */
  const planFor = (req: FastifyRequest, p: Period, body: z.infer<typeof scopeBody>) => {
    // Services already published on their own are left as they are.
    const scopeOf = scopeFor(me(req), body);
    const inScope = (s: { serviceId: string; kind: ShiftKind }) => scopeOf(s) && !isLive(p, s.serviceId);
    const pool = optimizerPool(db);
    const inPool = new Set(pool.map((u) => u.id));
    // Occasional cover is only ever put on by hand: keep those shifts as they are.
    const isOccasional = occasionalCheck(db);

    const services = listServices(db);
    const all = nameShifts(applyTeamRules(poolShifts(db, p.id), services), p.holidays);
    const requests = listRequests(db, { periodId: p.id });
    // Cross-cover is recomputed afterwards, so leave it out of the plan.
    const current = listAssignments(db, p.id).filter((a) => inPool.has(a.userId) && a.source !== 'backup');
    const byShift = new Map(current.map((a) => [a.shiftId, a]));
    const shiftById = new Map(all.map((s) => [s.id, s]));
    const scoped = all.filter(inScope);
    const scopedIds = new Set(scoped.map((s) => s.id));
    // Shifts outside the scope keep their current assignee (and still count
    // for rest rules and fairness); unfilled ones there are left alone.
    const fixed = current.filter((a) => shiftById.has(a.shiftId) && !scopedIds.has(a.shiftId));
    const occasionalCover = (a: { shiftId: string; userId: string } | undefined) =>
      !!a && isOccasional(a.userId, shiftById.get(a.shiftId)?.serviceId ?? '');
    const lockedInScope = current.filter((a) => (a.locked || occasionalCover(a)) && scopedIds.has(a.shiftId));
    const open = scoped.filter((s) => !byShift.get(s.id)?.locked && !occasionalCover(byShift.get(s.id)));
    const fixedIds = new Set(fixed.map((a) => a.shiftId));
    const common = {
      surgeons: pool,
      requests,
      rules: p.rules,
      holidayHistory: lastHolidayCover(p),
      // Even out the calendar year, and space weekends from the last schedule's.
      targetAdjust: carryAdjust(yearCarry(db, p)),
      lastWeekend: lastWeekends(db, p),
    };

    const run = (seed: number) => {
      // Week-long teams first: whole weeks to one surgeon where possible.
      const weeks = planWeeks({ ...common, shifts: open, services, seed });
      const weekIds = new Set(weeks.map((a) => a.shiftId));
      const routine = routineFor(open.filter((s) => !weekIds.has(s.id)), p.id, inPool);
      const result = optimizeSchedule({
        ...common,
        shifts: all.filter((s) => inScope(s) || fixedIds.has(s.id)),
        locked: [...fixed.map((a) => ({ ...a, locked: true })), ...lockedInScope, ...weeks, ...routine],
        backups: backupMap(services),
        seed,
      });
      // Week and routine picks are stored unlocked, so they're re-planned next time.
      const replanned = new Set([...routine, ...weeks].map((a) => a.shiftId));
      const toSave = result.assignments.filter((a) => scopedIds.has(a.shiftId) && (!a.locked || replanned.has(a.shiftId)));
      const weekCount = new Set(
        weeks.map((a) => {
          const s = shiftById.get(a.shiftId)!;
          return `${s.serviceId}|${weekStart(s.date)}`;
        }),
      ).size;
      return { seed, result, toSave, routineCount: routine.length, weekCount };
    };
    /** The whole schedule a run gives, as it would be saved: its picks plus cross-cover. */
    const preview = (result: OptimizeResult) => {
      const cover = coverFromBackup(all, result.assignments, services);
      return [
        ...result.assignments.map(({ shiftId, userId }) => ({ shiftId, userId, locked: byShift.get(shiftId)?.locked || undefined })),
        ...cover.map(({ shiftId, userId }) => ({ shiftId, userId, source: 'backup' as const })),
      ];
    };
    return { run, preview, scoped, scopedIds, shiftById, requests, inPool, services, pool };
  };

  /** Replace the unlocked assignments in scope with these. */
  const savePlan = (p: Period, scopedIds: Set<string>, assignments: { shiftId: string; userId: string }[]) => {
    transaction(db, () => {
      // Occasional cover stays: it was put on by hand.
      const del = db.prepare(`DELETE FROM assignments WHERE shift_id = ? AND locked = 0 AND ${NOT_OCCASIONAL}`);
      for (const id of scopedIds) del.run(id);
      const ins = db.prepare('INSERT OR IGNORE INTO assignments (shift_id, user_id, locked) VALUES (?, ?, 0)');
      for (const a of assignments) if (scopedIds.has(a.shiftId)) ins.run(a.shiftId, a.userId);
    });
    refreshCover(p.id);
    const filled = new Set(listAssignments(db, p.id).map((a) => a.shiftId));
    return {
      unassignedShiftIds: [...scopedIds].filter((id) => !filled.has(id)),
      coverCount: listAssignments(db, p.id).filter((a) => a.source === 'backup' && scopedIds.has(a.shiftId)).length,
    };
  };

  app.post<{ Params: { id: string } }>('/api/periods/:id/optimize', async (req) => {
    const p = editablePeriod(req, req.params.id, { teamAdmins: true });
    const body = parse(scopeBody.extend({ seed: z.number().int().optional() }), req.body);
    const plan = planFor(req, p, body);
    const out = plan.run(body.seed ?? Math.floor(Math.random() * 1e9));
    const saved = savePlan(p, plan.scopedIds, out.toSave);
    return { ...report(p), ...saved, routineCount: out.routineCount, weekCount: out.weekCount, cost: out.result.cost };
  });

  /**
   * Several candidate schedules for the same scope, best first, with what
   * each means for time off, weekend spacing and balance. Nothing is saved:
   * pick one with /optimize/apply.
   */
  app.post<{ Params: { id: string } }>('/api/periods/:id/optimize/options', async (req) => {
    const p = editablePeriod(req, req.params.id, { teamAdmins: true });
    const body = parse(scopeBody.extend({ count: z.number().int().min(1).max(5).optional() }), req.body);
    const plan = planFor(req, p, body);
    const want = body.count ?? 3;
    const base = Math.floor(Math.random() * 1e9);
    const runs = Array.from({ length: want + 2 }, (_, k) => plan.run(base + k * 7919)).sort((a, b) => a.result.cost - b.result.cost);
    // Keep options that differ: a run that changes few shifts from a kept one is skipped.
    const kept: typeof runs = [];
    const differs = (a: (typeof runs)[number], b: (typeof runs)[number]) => {
      const mine = new Map(a.toSave.map((x) => [x.shiftId, x.userId]));
      return b.toSave.filter((x) => mine.get(x.shiftId) !== x.userId).length;
    };
    const minDiff = Math.max(2, Math.round(plan.scoped.length * 0.03));
    for (const r of runs) if (kept.length < want && kept.every((k) => differs(k, r) >= minDiff)) kept.push(r);
    for (const r of runs) if (kept.length < want && !kept.includes(r)) kept.push(r);

    const scopedWeekends = plan.scoped.some((s) => s.kind === 'weekend');
    return {
      options: kept.map((r, k) => {
        const preview = plan.preview(r.result);
        const filled = new Set(preview.map((a) => a.shiftId));
        return {
          rank: k + 1,
          cost: r.result.cost,
          assignments: r.toSave.map(({ shiftId, userId }) => ({ shiftId, userId })),
          // The whole schedule with this option in place, for previewing it.
          preview,
          changedFromBest: k === 0 ? 0 : differs(kept[0], r),
          unassigned: plan.scoped.filter((s) => !filled.has(s.id)).length,
          ...optionMetrics(r.result, plan, scopedWeekends),
        };
      }),
    };
  });

  app.post<{ Params: { id: string } }>('/api/periods/:id/optimize/apply', async (req) => {
    const p = editablePeriod(req, req.params.id, { teamAdmins: true });
    const body = parse(
      scopeBody.extend({ assignments: z.array(z.object({ shiftId: z.string(), userId: z.string() })).max(20_000) }),
      req.body,
    );
    const plan = planFor(req, p, body);
    const locked = new Set(listAssignments(db, p.id).filter((a) => a.locked).map((a) => a.shiftId));
    const ok = body.assignments.filter((a) => plan.scopedIds.has(a.shiftId) && !locked.has(a.shiftId) && plan.inPool.has(a.userId));
    return { ...report(p), ...savePlan(p, plan.scopedIds, ok) };
  });

  /** What a candidate schedule means for people: time off kept, weekend spacing, balance, runs on one team. */
  const optionMetrics = (
    result: OptimizeResult,
    plan: ReturnType<typeof planFor>,
    scopedWeekends: boolean,
  ) => {
    const inScope = new Set(plan.scoped.map((s) => s.id));
    // Time off: requests touching a shift in scope.
    const relevant = plan.requests.filter((r) => r.status !== 'denied' && plan.scoped.some((s) => requestCovers(r, s)));
    const outcome = new Map(result.requestOutcomes.map((o) => [o.requestId, o]));
    const honored = relevant.filter((r) => outcome.get(r.id)?.honored).length;

    // Weekend gaps, in weeks, for everyone with two or more weekends.
    const byUser = new Map<string, string[]>();
    for (const a of result.assignments) {
      const s = plan.shiftById.get(a.shiftId);
      if (s?.kind === 'weekend' && dayOfWeek(s.date) === 5) byUser.set(a.userId, [...(byUser.get(a.userId) ?? []), s.date]);
    }
    const gaps: number[] = [];
    for (const dates of byUser.values()) {
      dates.sort();
      for (let i = 1; i < dates.length; i++) gaps.push(Math.round((Date.parse(dates[i]) - Date.parse(dates[i - 1])) / 6048e5));
    }
    const dev = result.stats.filter((st) => st.targets.weekend > 0).map((st) => st.counts.weekend - st.targets.weekend);

    // Longest run of one surgeon on a team's weekday call: working day to
    // working day, or week to week for week-long teams. Teams with only one
    // surgeon who can take the call are left out (they can't take turns).
    const teamSize = new Map<string, number>();
    for (const u of plan.pool) for (const id of u.serviceIds) teamSize.set(id, (teamSize.get(id) ?? 0) + 1);
    const weekly = new Set(plan.services.filter((sv) => sv.weekdayMode === 'week').map((sv) => sv.id));
    let longestRun = 0;
    let longestWeekRun = 0;
    const seq = new Map<string, { slot: string; userId: string }[]>();
    for (const a of result.assignments) {
      const s = plan.shiftById.get(a.shiftId);
      if (!s || s.kind === 'weekend' || !inScope.has(s.id) || (teamSize.get(s.serviceId) ?? 0) < 2) continue;
      const k = weekly.has(s.serviceId) ? `${s.serviceId}|week` : `${s.serviceId}|${s.kind}`;
      const list = seq.get(k) ?? [];
      seq.set(k, list);
      const slot = weekly.has(s.serviceId) ? weekStart(s.date) : s.date;
      // A week-long team's week counts once, by whoever has its first day.
      if (!list.some((x) => x.slot === slot)) list.push({ slot, userId: a.userId });
    }
    for (const [k, list] of seq) {
      list.sort((a, b) => a.slot.localeCompare(b.slot));
      let run = 0;
      list.forEach((x, i) => {
        run = i > 0 && list[i - 1].userId === x.userId ? run + 1 : 1;
        if (k.endsWith('|week')) longestWeekRun = Math.max(longestWeekRun, run);
        else longestRun = Math.max(longestRun, run);
      });
    }
    return {
      requests: { honored, total: relevant.length },
      weekends: scopedWeekends && gaps.length
        ? {
            minGapWeeks: Math.min(...gaps),
            avgGapWeeks: Math.round((gaps.reduce((a, b) => a + b, 0) / gaps.length) * 10) / 10,
            spread: dev.length ? Math.round((Math.max(...dev) - Math.min(...dev)) * 10) / 10 : 0,
          }
        : null,
      longestRun,
      longestWeekRun,
    };
  };

  /** Look up a shift in this period that the current user may edit. */
  const editableShift = (req: FastifyRequest, periodId: string, shiftId: string) => {
    const shift = db.prepare('SELECT service_id, kind FROM shifts WHERE id = ? AND period_id = ?').get(shiftId, periodId) as
      | { service_id: string; kind: string }
      | undefined;
    if (!shift) throw httpError(404, 'Shift not found');
    if (!canEditShift(me(req), { serviceId: shift.service_id, kind: shift.kind })) {
      throw httpError(403, 'Only the overall admin can change this shift');
    }
    return shift;
  };

  app.put<{ Params: { id: string; shiftId: string } }>('/api/periods/:id/assignments/:shiftId', async (req) => {
    // One shift at a time works on a published schedule too; it goes live and is logged.
    const p = editablePeriod(req, req.params.id, { teamAdmins: true, published: true });
    const body = parse(z.object({ userId: z.string().nullable(), locked: z.boolean().optional() }), req.body);
    const shift = editableShift(req, p.id, req.params.shiftId);
    const before = holderOf(db, req.params.shiftId);
    if (body.userId === null) {
      db.prepare('DELETE FROM assignments WHERE shift_id = ?').run(req.params.shiftId);
    } else {
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(body.userId)) throw httpError(400, 'Unknown user');
      // A hand-picked assignment is locked by default so re-optimizing keeps it.
      db.prepare(
        `INSERT INTO assignments (shift_id, user_id, locked) VALUES (?, ?, ?)
         ON CONFLICT (shift_id) DO UPDATE SET user_id = excluded.user_id, locked = excluded.locked, source = NULL`,
      ).run(req.params.shiftId, body.userId, body.locked === false ? 0 : 1);
    }
    // Live (published) shifts: the change is logged.
    if (isLive(p, shift.service_id)) {
      logShiftChange(db, { shiftId: req.params.shiftId, byUserId: me(req).id, via: 'edit', from: before, to: holderOf(db, req.params.shiftId) });
    }
    refreshCover(p.id);
    return { ok: true };
  });

  /** Mark a shift as covered from outside the call pool (e.g. a locum), or clear it. */
  app.put<{ Params: { id: string; shiftId: string } }>('/api/periods/:id/shifts/:shiftId/cover', async (req) => {
    const p = editablePeriod(req, req.params.id, { teamAdmins: true, published: true });
    const { coveredBy } = parse(z.object({ coveredBy: z.string().trim().min(1).max(100).nullable() }), req.body);
    const shift = editableShift(req, p.id, req.params.shiftId);
    const before = holderOf(db, req.params.shiftId);
    transaction(db, () => {
      db.prepare('UPDATE shifts SET covered_by = ? WHERE id = ?').run(coveredBy, req.params.shiftId);
      if (coveredBy) db.prepare('DELETE FROM assignments WHERE shift_id = ?').run(req.params.shiftId);
    });
    // Live (published) shifts: the change is logged.
    if (isLive(p, shift.service_id)) {
      logShiftChange(db, { shiftId: req.params.shiftId, byUserId: me(req).id, via: 'edit', from: before, to: holderOf(db, req.params.shiftId) });
    }
    refreshCover(p.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/periods/:id/assignments/clear', async (req) => {
    const p = editablePeriod(req, req.params.id, { teamAdmins: true });
    const body = parse(scopeBody.extend({ includeLocked: z.boolean().default(false) }), req.body);
    const scopeOf = scopeFor(me(req), body);
    const inScope = (s: { serviceId: string; kind: ShiftKind }) => scopeOf(s) && !isLive(p, s.serviceId);
    const del = db.prepare(`DELETE FROM assignments WHERE shift_id = ? ${body.includeLocked ? '' : `AND locked = 0 AND ${NOT_OCCASIONAL}`}`);
    transaction(db, () => {
      for (const s of listShifts(db, p.id)) if (inScope(s)) del.run(s.id);
    });
    refreshCover(p.id);
    return { ok: true };
  });

  /**
   * The schedule as a spreadsheet. `layout=list` (default): one row per
   * shift with who's on it. `layout=grid`: one row per day, a column per
   * service and kind of call (weekends shown on every day they cover).
   * Starts with a byte-order mark so Excel reads names and dashes correctly.
   */
  app.get<{ Params: { id: string }; Querystring: { layout?: string } }>('/api/periods/:id/export.csv', async (req, reply) => {
    requireViewer(req);
    const p = visiblePeriod(req, req.params.id);
    const services = new Map(listServices(db).map((s) => [s.id, s]));
    const names = new Map(listUsers(db).map((u) => [u.id, u.name]));
    const owner = new Map(listAssignments(db, p.id).map((a) => [a.shiftId, a.userId]));
    const shifts = nameShifts(listShifts(db, p.id), p.holidays);
    const KIND = { day: 'Day', night: 'Night', weekend: 'Weekend' } as const;
    const KIND_ORDER = { day: 0, night: 1, weekend: 2 } as const;
    const who = (s: (typeof shifts)[number]) => {
      if (s.coveredBy) return /locum/i.test(s.coveredBy) ? s.coveredBy : `${s.coveredBy} (locum)`;
      const u = owner.get(s.id);
      return u ? names.get(u) ?? '' : '';
    };
    const serviceName = (id: string) => services.get(id)?.name ?? id;
    const callName = (s: (typeof shifts)[number]) =>
      s.kind === 'weekend' && dayOfWeek(s.date) !== 5 ? `Holiday${s.holidayName ? ` (${s.holidayName})` : ''}` :
      `${KIND[s.kind]}${s.holidayName ? ` (${s.holidayName})` : ''}`;
    // "2027-01-08 17:00": spreadsheets read this as a date and time.
    const when = (t: string) => t.replace('T', ' ');
    const rows: string[][] = [];
    if (req.query.layout === 'grid') {
      const columns = [...new Set(shifts.map((s) => `${s.serviceId}|${s.kind === 'weekend' ? 'weekend' : s.kind}`))]
        .map((k) => k.split('|') as [string, ShiftKind])
        .sort((a, b) => serviceName(a[0]).localeCompare(serviceName(b[0])) || KIND_ORDER[a[1]] - KIND_ORDER[b[1]]);
      rows.push(['Date', 'Day', ...columns.map(([sid, kind]) => `${serviceName(sid)} - ${KIND[kind]}`)]);
      const cell = new Map<string, string>();
      for (const s of shifts) {
        const name = who(s) || '(open)';
        // Weekends and holiday blocks: on each day they cover.
        const last = s.kind === 'weekend' ? addDays(s.end.slice(0, 10), -1) : s.date;
        for (let d = s.date; d <= last; d = addDays(d, 1)) cell.set(`${d}|${s.serviceId}|${s.kind}`, name);
      }
      for (let d = p.startDate; d <= p.endDate; d = addDays(d, 1)) {
        rows.push([d, DAY_NAMES[dayOfWeek(d)], ...columns.map(([sid, kind]) => cell.get(`${d}|${sid}|${kind}`) ?? '')]);
      }
    } else {
      rows.push(['Date', 'Day', 'Service', 'Call', 'Starts', 'Ends', 'Surgeon']);
      const sorted = [...shifts].sort(
        (a, b) => a.date.localeCompare(b.date) || serviceName(a.serviceId).localeCompare(serviceName(b.serviceId)) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind],
      );
      for (const s of sorted) {
        rows.push([s.date, DAY_NAMES[dayOfWeek(s.date)], serviceName(s.serviceId), callName(s), when(s.start), when(s.end), who(s) || '(open)']);
      }
    }
    const csv = '\ufeff' + rows.map((r) => r.map((c) => `"${c.replaceAll('"', '""')}"`).join(',')).join('\r\n') + '\r\n';
    const file = p.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="call-schedule-${file}${req.query.layout === 'grid' ? '-by-date' : ''}.csv"`);
    return csv;
  });

  /** Everything changed on a schedule after it was published, newest first. Overall admin only. */
  app.get<{ Params: { id: string } }>('/api/periods/:id/changes', async (req) => {
    requireAdmin(req);
    const p = visiblePeriod(req, req.params.id);
    const names = new Map(listUsers(db).map((u) => [u.id, u.name]));
    const services = new Map(listServices(db).map((s) => [s.id, s.name]));
    const person = (id: string | null) => (id ? { id, name: names.get(id) ?? 'Removed user' } : null);
    const rows = db.prepare('SELECT * FROM change_log WHERE period_id = ? ORDER BY at DESC').all(p.id) as any[];
    return rows.map((r) => ({
      id: r.id,
      at: r.at,
      by: person(r.by_user_id),
      action: r.action as 'shift' | 'status',
      via: r.via as 'edit' | 'swap' | 'republish' | null,
      status: r.status as Period['status'] | null,
      // The service a status event applies to (a service published on its own).
      service: r.action === 'status' && r.service_id ? { id: r.service_id, name: services.get(r.service_id) ?? r.service_id } : null,
      shift: r.shift_id
        ? { id: r.shift_id, serviceId: r.service_id, serviceName: services.get(r.service_id) ?? r.service_id, kind: r.kind, date: r.date, start: r.start, end: r.end }
        : null,
      from: r.action === 'shift' ? { user: person(r.from_user_id), cover: r.from_cover } : null,
      to: r.action === 'shift' ? { user: person(r.to_user_id), cover: r.to_cover } : null,
      note: r.note,
    }));
  });

  /** The signed-in surgeon's own shifts in published schedules, and proposed ones out for review. */
  app.get('/api/me/shifts', async (req) => {
    const q = parse(z.object({ from: dateStr.optional() }), req.query);
    const services = new Map(listServices(db).map((s) => [s.id, s]));
    const rows = db
      .prepare(
        `SELECT s.*, p.status AS period_status, ${LIVE_SQL} AS live FROM assignments a
         JOIN shifts s ON s.id = a.shift_id
         JOIN periods p ON p.id = s.period_id
         WHERE a.user_id = ? AND (${REVIEW_SQL} OR ${LIVE_SQL}) AND s.end >= ?
         ORDER BY s.start`,
      )
      .all(me(req).id, q.from ?? '0000') as any[];
    const periodHolidays = new Map(listPeriods(db).map((p) => [p.id, p.holidays]));
    const changed = new Set(
      (db.prepare("SELECT DISTINCT shift_id FROM change_log WHERE action = 'shift' AND shift_id IS NOT NULL").all() as { shift_id: string }[]).map(
        (r) => r.shift_id,
      ),
    );
    return rows.map((r) => ({
      holidayName: nameShifts<Shift>(
        [{ id: r.id, serviceId: r.service_id, kind: r.kind, date: r.date, start: r.start, end: r.end }],
        periodHolidays.get(r.period_id) ?? [],
      )[0].holidayName,
      id: r.id,
      periodId: r.period_id,
      serviceId: r.service_id,
      serviceName: services.get(r.service_id)?.name ?? r.service_id,
      color: services.get(r.service_id)?.color,
      kind: r.kind,
      date: r.date,
      start: r.start,
      end: r.end,
      holiday: !!r.holiday,
      // Out for review: not final, and can be flagged rather than traded.
      proposed: !r.live,
      // Changed after the schedule was published (swap, or the scheduler moved it).
      changed: changed.has(r.id),
    }));
  });
}
