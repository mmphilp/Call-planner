import {
  periodLabel,
  type Assignment,
  type CallRequest,
  type Half,
  type Rules,
  type Service,
  type Shift,
  type ShiftKind,
  type Surgeon,
  byLastName,
} from '@call-planner/core';
import type { Db } from './db';
import { calendarHolidays, normalizeHolidays, type CalendarHoliday, type PeriodHoliday } from './holidays';

type Row = Record<string, any>;

export type Role = 'admin' | 'surgeon' | 'viewer';
export type PeriodStatus = 'draft' | 'open' | 'closed' | 'review' | 'published';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  fte: number;
  active: boolean;
  takesCall: boolean;
  phone: string | null;
  /** Services they cover: the optimizer schedules them here and they get a fair share. */
  serviceIds: string[];
  /** Services they can be put on by hand when needed; the optimizer never uses them there. */
  occasionalServiceIds: string[];
  /** Services whose weekday call this user manages (team admin). */
  adminServiceIds: string[];
  /** Must choose a new password before using the app (new account, or the admin set or reset it). */
  mustChangePassword: boolean;
  /** Occasional cover only (no services of their own, only occasional ones): no fair share. */
  occasional: boolean;
}

export interface Period {
  id: string;
  year: number;
  half: Half;
  label: string;
  startDate: string;
  endDate: string;
  status: PeriodStatus;
  requestDeadline: string | null;
  /** Observed holidays this schedule uses (date + name). */
  holidays: PeriodHoliday[];
  /** Holiday markers for calendars: actual dates, and observed days that differ. */
  calendarHolidays: CalendarHoliday[];
  rules: Partial<Rules>;
  publishedAt: string | null;
  /** Services published on their own before the whole schedule. */
  publishedServiceIds: string[];
  /** Services sent for review on their own (the whole schedule in review is status 'review'). */
  reviewServiceIds: string[];
}

export interface RequestRow extends CallRequest {
  periodId: string;
  userName: string;
  adminNote: string;
  createdAt: string;
  decidedAt: string | null;
}

function toUser(db: Db, r: Row): User {
  const services = db.prepare('SELECT service_id, occasional FROM user_services WHERE user_id = ?').all(r.id) as Row[];
  const serviceIds = services.filter((s) => !s.occasional).map((s) => s.service_id as string);
  const occasionalServiceIds = services.filter((s) => s.occasional).map((s) => s.service_id as string);
  const adminServiceIds = db
    .prepare('SELECT service_id FROM service_admins WHERE user_id = ?')
    .all(r.id)
    .map((s: Row) => s.service_id as string);
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    role: r.role,
    fte: r.fte,
    active: !!r.active,
    takesCall: !!r.takes_call,
    phone: r.phone ?? null,
    serviceIds,
    occasionalServiceIds,
    adminServiceIds,
    mustChangePassword: !!r.must_change_password,
    occasional: !serviceIds.length && occasionalServiceIds.length > 0,
  };
}

export function getUser(db: Db, id: string): User | undefined {
  const r = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
  return r && toUser(db, r);
}

export function getUserRowByEmail(db: Db, email: string): Row | undefined {
  return db.prepare('SELECT * FROM users WHERE email = ?').get(email) as Row | undefined;
}

export function listUsers(db: Db): User[] {
  // Surnames first: "Dr. Avery Chen" sorts under C.
  return (db.prepare('SELECT * FROM users').all() as Row[]).map((r) => toUser(db, r)).sort((a, b) => byLastName(a.name, b.name));
}

/** A surgeon's services, and the ones they only cover occasionally (a service is one or the other). */
export function setUserServices(db: Db, userId: string, serviceIds: string[], occasionalServiceIds: string[] = []) {
  db.prepare('DELETE FROM user_services WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT INTO user_services (user_id, service_id, occasional) VALUES (?, ?, ?)');
  const primary = new Set(serviceIds);
  for (const s of primary) ins.run(userId, s, 0);
  for (const s of new Set(occasionalServiceIds)) if (!primary.has(s)) ins.run(userId, s, 1);
}

export function setUserAdminServices(db: Db, userId: string, serviceIds: string[]) {
  db.prepare('DELETE FROM service_admins WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT INTO service_admins (user_id, service_id) VALUES (?, ?)');
  for (const s of new Set(serviceIds)) ins.run(userId, s);
}

export interface RoutineDay {
  serviceId: string;
  kind: 'day' | 'night';
  /** 1 = Monday … 5 = Friday */
  weekday: number;
  userId: string;
}

export function listRoutine(db: Db): RoutineDay[] {
  return (db.prepare('SELECT * FROM routine_days ORDER BY service_id, kind, weekday').all() as Row[]).map((r) => ({
    serviceId: r.service_id,
    kind: r.kind,
    weekday: r.weekday,
    userId: r.user_id,
  }));
}

/** Surgeons who take part in the call pool, in the optimizer's shape. */
/**
 * Everyone who can be on call, for checking a schedule. Fair shares come from
 * each surgeon's own services; occasional services only make hand-picked
 * shifts there allowed (and they count for the rules). Surgeons with only
 * occasional services have no fair share.
 */
export function callPool(db: Db): (Surgeon & { occasional: boolean; occasionalServiceIds: string[] })[] {
  return listUsers(db)
    .filter((u) => u.active && u.takesCall)
    .map((u) => ({
      id: u.id,
      name: u.name,
      fte: u.occasional ? 0 : u.fte,
      serviceIds: u.serviceIds,
      occasionalServiceIds: u.occasionalServiceIds,
      occasional: u.occasional,
    }));
}

/**
 * The call pool as the optimizer sees it: it only picks surgeons for their
 * own services. Shifts given to them by hand in an occasional service stay
 * theirs and count for rest rules.
 */
export function optimizerPool(db: Db): Surgeon[] {
  return callPool(db).map(({ occasional: _, ...u }) => u);
}

/** Is this assignment occasional cover (the surgeon only covers that service occasionally)? */
export function occasionalCheck(db: Db): (userId: string, serviceId: string) => boolean {
  const occ = new Map(listUsers(db).map((u) => [u.id, new Set(u.occasionalServiceIds)]));
  return (userId, serviceId) => !!occ.get(userId)?.has(serviceId);
}

export function toService(
  r: Row,
): Service & { sort: number; weekdayMode: 'shift' | 'week'; weekdayRules: boolean; backupServiceId: string | null } {
  return {
    id: r.id,
    name: r.name,
    shortName: r.short_name ?? '',
    color: r.color,
    coversWeekdayDay: !!r.covers_day,
    coversWeekdayNight: !!r.covers_night,
    coversWeekend: !!r.covers_weekend,
    weekdayMode: r.weekday_mode === 'week' ? 'week' : 'shift',
    weekdayRules: !!r.weekday_rules,
    backupServiceId: r.backup_service_id ?? null,
    weekendStart: r.weekend_start || undefined,
    weekendEnd: r.weekend_end || undefined,
    sort: r.sort,
  };
}

/** Which hospitals each service covers (services with none cover all). */
function hospitalsByService(db: Db) {
  const m = new Map<string, string[]>();
  for (const r of db.prepare('SELECT service_id, hospital_id FROM service_hospitals ORDER BY hospital_id').all() as Row[]) {
    m.set(r.service_id, [...(m.get(r.service_id) ?? []), r.hospital_id]);
  }
  return m;
}

export function listServices(db: Db) {
  const hospitals = hospitalsByService(db);
  return (db.prepare('SELECT * FROM services ORDER BY name COLLATE NOCASE').all() as Row[]).map((r) => ({
    ...toService(r),
    hospitalIds: hospitals.get(r.id) ?? [],
  }));
}

export function getService(db: Db, id: string) {
  return listServices(db).find((s) => s.id === id);
}

export function setServiceHospitals(db: Db, serviceId: string, hospitalIds: string[]) {
  db.prepare('DELETE FROM service_hospitals WHERE service_id = ?').run(serviceId);
  const ins = db.prepare('INSERT OR IGNORE INTO service_hospitals (service_id, hospital_id) VALUES (?, ?)');
  for (const h of hospitalIds) ins.run(serviceId, h);
}

export interface Hospital {
  id: string;
  name: string;
  shortName: string;
  sort: number;
}

export function listHospitals(db: Db): Hospital[] {
  return (db.prepare('SELECT * FROM hospitals ORDER BY sort, name').all() as Row[]).map((r) => ({
    id: r.id,
    name: r.name,
    shortName: r.short_name,
    sort: r.sort,
  }));
}

function toPeriod(r: Row): Period {
  return {
    id: r.id,
    year: r.year,
    half: r.half,
    label: periodLabel(r.start_date, r.end_date),
    startDate: r.start_date,
    endDate: r.end_date,
    status: r.status,
    requestDeadline: r.request_deadline ?? null,
    holidays: normalizeHolidays(JSON.parse(r.holidays_json)),
    calendarHolidays: calendarHolidays(r.start_date, r.end_date, normalizeHolidays(JSON.parse(r.holidays_json))),
    rules: JSON.parse(r.rules_json),
    publishedAt: r.published_at ?? null,
    publishedServiceIds: [],
    reviewServiceIds: [],
  };
}

/** Services published on their own ahead of the whole schedule. */
function withPublishedServices(db: Db, p: Period): Period {
  const rows = db.prepare('SELECT service_id FROM published_services WHERE period_id = ?').all(p.id) as { service_id: string }[];
  const review = db.prepare('SELECT service_id FROM review_services WHERE period_id = ?').all(p.id) as { service_id: string }[];
  return { ...p, publishedServiceIds: rows.map((r) => r.service_id), reviewServiceIds: review.map((r) => r.service_id) };
}

/** Is this service's part of the schedule final (whole schedule published, or the service on its own)? */
export const isLive = (p: Period, serviceId: string) => p.status === 'published' || p.publishedServiceIds.includes(serviceId);

/** Is this service's part out for review (proposed: surgeons see it, can flag and approve), and not yet published? */
export const inReview = (p: Period, serviceId: string) =>
  !isLive(p, serviceId) && (p.status === 'review' || p.reviewServiceIds.includes(serviceId));

/** Can surgeons see this service's part of the schedule (proposed or final)? */
export const isVisible = (p: Period, serviceId: string) => isLive(p, serviceId) || inReview(p, serviceId);

/** Is any of this schedule out for review? */
export const anyInReview = (p: Period) => p.status === 'review' || p.reviewServiceIds.some((id) => !isLive(p, id));

/** SQL: shift `s` (in period `p`) is out for review, wholly or by its service. */
export const REVIEW_SQL = `(p.status = 'review' OR EXISTS (SELECT 1 FROM review_services rs WHERE rs.period_id = s.period_id AND rs.service_id = s.service_id))`;

/** SQL: shift `s` (in period `p`) is published, wholly or by its service. */
export const LIVE_SQL = `(p.status = 'published' OR EXISTS (SELECT 1 FROM published_services ps WHERE ps.period_id = s.period_id AND ps.service_id = s.service_id))`;

export function getPeriod(db: Db, id: string): Period | undefined {
  const r = db.prepare('SELECT * FROM periods WHERE id = ?').get(id) as Row | undefined;
  return r && withPublishedServices(db, toPeriod(r));
}

export function listPeriods(db: Db): Period[] {
  return (db.prepare('SELECT * FROM periods ORDER BY year DESC, half DESC').all() as Row[]).map((r) => withPublishedServices(db, toPeriod(r)));
}

/** A shift plus who covers it from outside the call pool, if anyone. */
export type ScheduledShift = Shift & { coveredBy?: string };

export function listShifts(db: Db, periodId: string): ScheduledShift[] {
  return (db.prepare('SELECT * FROM shifts WHERE period_id = ? ORDER BY start').all(periodId) as Row[]).map(
    (r) => ({
      id: r.id,
      serviceId: r.service_id,
      kind: r.kind as ShiftKind,
      date: r.date,
      start: r.start,
      end: r.end,
      holiday: r.holiday ? true : undefined,
      coveredBy: r.covered_by ?? undefined,
    }),
  );
}

/** Shifts the call pool must fill: everything not covered by a locum. */
export function poolShifts(db: Db, periodId: string): Shift[] {
  return listShifts(db, periodId)
    .filter((s) => !s.coveredBy)
    .map(({ coveredBy: _, ...s }) => s);
}

export type StoredAssignment = Assignment & { source?: 'backup' };

export function listAssignments(db: Db, periodId: string): StoredAssignment[] {
  return (
    db
      .prepare(
        `SELECT a.* FROM assignments a JOIN shifts s ON s.id = a.shift_id
         WHERE s.period_id = ? ORDER BY s.start`,
      )
      .all(periodId) as Row[]
  ).map((r) => ({
    shiftId: r.shift_id,
    userId: r.user_id,
    locked: !!r.locked,
    ...(r.source === 'backup' ? { source: 'backup' as const } : {}),
  }));
}

function toRequest(r: Row): RequestRow {
  return {
    id: r.id,
    periodId: r.period_id,
    userId: r.user_id,
    userName: r.user_name,
    type: r.type,
    startDate: r.start_date,
    endDate: r.end_date,
    shiftKinds: r.shift_kinds ? (r.shift_kinds.split(',') as ShiftKind[]) : [],
    startTime: r.start_time || undefined,
    note: r.note,
    status: r.status,
    adminNote: r.admin_note,
    createdAt: r.created_at,
    decidedAt: r.decided_at ?? null,
  };
}

export function listRequests(db: Db, filter: { periodId?: string; userId?: string }): RequestRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.periodId) {
    where.push('r.period_id = ?');
    args.push(filter.periodId);
  }
  if (filter.userId) {
    where.push('r.user_id = ?');
    args.push(filter.userId);
  }
  const sql = `SELECT r.*, u.name AS user_name FROM requests r JOIN users u ON u.id = r.user_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.start_date, u.name`;
  return (db.prepare(sql).all(...args) as Row[]).map(toRequest);
}

export function getRequest(db: Db, id: string): RequestRow | undefined {
  const r = db
    .prepare('SELECT r.*, u.name AS user_name FROM requests r JOIN users u ON u.id = r.user_id WHERE r.id = ?')
    .get(id) as Row | undefined;
  return r && toRequest(r);
}
