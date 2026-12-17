import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { transaction, type Db } from '../db';
import { LoginGuard } from '../login-guard';
import { logShiftChange } from '../changelog';
import { refreshCover, syncUnpublished } from '../sync';
import { httpError, me, parse, requireAdmin, requireViewer } from '../http';
import { hashPassword, verifyPassword } from '../passwords';
import { getService, getUser, getUserRowByEmail, isLive, listPeriods, listServices, listUsers, setServiceHospitals, setUserAdminServices, setUserServices } from '../repo';

// Field rules without defaults, so partial updates (PATCH) only touch the
// fields actually sent. Creating applies the defaults.
const userFields = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  role: z.enum(['admin', 'surgeon', 'viewer']),
  fte: z.number().min(0).max(1.5),
  active: z.boolean(),
  takesCall: z.boolean(),
  phone: z.string().nullable().optional(),
  serviceIds: z.array(z.string()),
  /** Services whose weekday call this person manages. */
  adminServiceIds: z.array(z.string()),
  password: z.string().min(8),
  /** Must choose a new password at next sign-in. */
  mustChangePassword: z.boolean(),
  /** Services they can be put on by hand when needed (occasional cover); the optimizer never uses them there. */
  occasionalServiceIds: z.array(z.string()),
});
const userBody = userFields.extend({
  // Internal default (seed data, the first admin); accounts created in the console always must change it.
  mustChangePassword: userFields.shape.mustChangePassword.default(false),
  role: userFields.shape.role.default('surgeon'),
  fte: userFields.shape.fte.default(1),
  active: userFields.shape.active.default(true),
  takesCall: userFields.shape.takesCall.default(true),
  occasionalServiceIds: userFields.shape.occasionalServiceIds.default([]),
  serviceIds: userFields.shape.serviceIds.default([]),
  adminServiceIds: userFields.shape.adminServiceIds.default([]),
});
const userPatch = userFields.partial();

const serviceFields = z.object({
  name: z.string().min(1),
  shortName: z.string().trim().max(16),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  coversWeekdayDay: z.boolean(),
  coversWeekdayNight: z.boolean(),
  coversWeekend: z.boolean(),
  sort: z.number().int(),
  /** Hospitals this service covers; empty = all of them. */
  hospitalIds: z.array(z.string()),
  /** Weekend hours "HH:MM" (Friday start, Monday end); empty = 5pm and 7am. */
  weekendStart: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'Time must be HH:MM'),
  weekendEnd: z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d)?$/, 'Time must be HH:MM'),
});
const serviceBody = serviceFields.extend({
  hospitalIds: serviceFields.shape.hospitalIds.default([]),
  shortName: serviceFields.shape.shortName.default(''),
  color: serviceFields.shape.color.default('#2563eb'),
  coversWeekdayDay: serviceFields.shape.coversWeekdayDay.default(true),
  coversWeekdayNight: serviceFields.shape.coversWeekdayNight.default(true),
  coversWeekend: serviceFields.shape.coversWeekend.default(true),
  sort: serviceFields.shape.sort.default(0),
  weekendStart: serviceFields.shape.weekendStart.default(''),
  weekendEnd: serviceFields.shape.weekendEnd.default(''),
});
const servicePatch = serviceFields.partial();

export function newCalendarToken() {
  return randomBytes(24).toString('base64url');
}

export function createUser(db: Db, input: z.input<typeof userBody>) {
  const u = userBody.parse(input);
  const id = randomUUID();
  transaction(db, () => {
    db.prepare(
      `INSERT INTO users (id, email, name, password_hash, role, fte, active, takes_call, phone, calendar_token, must_change_password)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      u.email,
      u.name,
      hashPassword(u.password),
      u.role,
      u.fte,
      u.active ? 1 : 0,
      u.takesCall ? 1 : 0,
      u.phone ?? null,
      newCalendarToken(),
      u.mustChangePassword ? 1 : 0,
    );
    setUserServices(db, id, u.serviceIds, u.occasionalServiceIds);
    setUserAdminServices(db, id, u.adminServiceIds);
  });
  return getUser(db, id)!;
}

export function peopleRoutes(app: FastifyInstance, db: Db) {
  const guard = new LoginGuard();

  app.post('/api/auth/login', { config: { public: true } }, async (req) => {
    const { email, password } = parse(z.object({ email: z.string(), password: z.string() }), req.body);
    const wait = guard.blockedFor(req.ip, email.trim());
    if (wait) throw httpError(429, `Too many wrong passwords. Try again in ${wait} minute${wait === 1 ? '' : 's'}.`);
    const row = getUserRowByEmail(db, email.trim());
    if (!row || !row.active || !verifyPassword(password, row.password_hash)) {
      guard.recordFailure(req.ip, email.trim());
      throw httpError(401, 'Incorrect email or password');
    }
    guard.recordSuccess(req.ip, email.trim());
    const token = app.jwt.sign({ sub: row.id }, { expiresIn: '30d' });
    return { token, user: getUser(db, row.id) };
  });

  app.get('/api/me', async (req) => {
    const row = db.prepare('SELECT calendar_token FROM users WHERE id = ?').get(me(req).id) as {
      calendar_token: string;
    };
    return { ...me(req), calendarPath: `/cal/${row.calendar_token}.ics` };
  });

  /** Change your own password (also clears "must change password"). */
  app.post('/api/me/password', async (req) => {
    const body = parse(
      z.object({ current: z.string(), next: z.string().min(8, 'New password: at least 8 characters') }),
      req.body,
    );
    const row = getUserRowByEmail(db, me(req).email)!;
    if (!verifyPassword(body.current, row.password_hash)) throw httpError(400, 'Current password is wrong');
    if (body.current === body.next) throw httpError(400, 'Choose a new password, different from the current one');
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(hashPassword(body.next), row.id);
    return getUser(db, row.id);
  });

  /** Make everyone (except you) choose a new password at their next sign-in. */
  app.post('/api/users/require-password-change', async (req) => {
    requireAdmin(req);
    const r = db.prepare('UPDATE users SET must_change_password = 1 WHERE id != ? AND active = 1').run(me(req).id);
    return { flagged: Number(r.changes) };
  });

  // Team admins need the roster to fill their team's shifts.
  app.get('/api/users', async (req) => {
    requireViewer(req);
    return listUsers(db);
  });

  app.post('/api/users', async (req, reply) => {
    requireAdmin(req);
    const body = parse(userBody, req.body);
    if (getUserRowByEmail(db, body.email)) throw httpError(409, 'A user with that email already exists');
    reply.code(201);
    // The admin picked a temporary password, so the person chooses their own at first sign-in.
    return createUser(db, { ...body, mustChangePassword: true });
  });

  app.patch<{ Params: { id: string } }>('/api/users/:id', async (req) => {
    requireAdmin(req);
    const existing = getUser(db, req.params.id);
    if (!existing) throw httpError(404, 'User not found');
    const body = parse(userPatch, req.body);
    if (req.params.id === me(req).id && (body.role === 'surgeon' || body.active === false)) {
      throw httpError(400, 'You cannot remove your own admin access');
    }
    transaction(db, () => {
      const cols: Record<string, unknown> = {
        email: body.email,
        name: body.name,
        role: body.role,
        fte: body.fte,
        active: body.active === undefined ? undefined : body.active ? 1 : 0,
        takes_call: body.takesCall === undefined ? undefined : body.takesCall ? 1 : 0,
        phone: body.phone,
        password_hash: body.password ? hashPassword(body.password) : undefined,
        // A password the admin set for someone else is temporary; it can also be flagged directly.
        must_change_password:
          body.mustChangePassword !== undefined
            ? +body.mustChangePassword
            : body.password && req.params.id !== me(req).id
              ? 1
              : undefined,
      };
      for (const [col, val] of Object.entries(cols)) {
        if (val !== undefined) db.prepare(`UPDATE users SET ${col} = ? WHERE id = ?`).run(val as any, req.params.id);
      }
      if (body.serviceIds || body.occasionalServiceIds) {
        setUserServices(db, req.params.id, body.serviceIds ?? existing.serviceIds, body.occasionalServiceIds ?? existing.occasionalServiceIds);
      }
      if (body.adminServiceIds) setUserAdminServices(db, req.params.id, body.adminServiceIds);
    });
    return getUser(db, req.params.id);
  });

  /**
   * Remove someone. If they're still on shifts, the first try reports how
   * many (409) and `?force=1` removes them anyway, leaving those shifts open;
   * changes to published shifts go in the change log. You can't delete yourself.
   */
  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>('/api/users/:id', async (req, reply) => {
    requireAdmin(req);
    const user = getUser(db, req.params.id);
    if (!user) throw httpError(404, 'User not found');
    if (user.id === me(req).id) throw httpError(400, 'You can’t delete your own account');
    const shifts = db
      .prepare(
        `SELECT s.id, s.service_id, p.id AS period_id FROM assignments a JOIN shifts s ON s.id = a.shift_id
         JOIN periods p ON p.id = s.period_id WHERE a.user_id = ?`,
      )
      .all(user.id) as { id: string; service_id: string; period_id: string }[];
    const periods = new Map(listPeriods(db).map((p) => [p.id, p]));
    const live = shifts.filter((s) => isLive(periods.get(s.period_id)!, s.service_id));
    if (shifts.length && req.query.force !== '1') {
      reply.code(409);
      return {
        error: `${user.name} is on ${shifts.length} shift${shifts.length === 1 ? '' : 's'}`,
        shiftCount: shifts.length,
        publishedCount: live.length,
      };
    }
    transaction(db, () => {
      for (const s of live) {
        logShiftChange(db, { shiftId: s.id, byUserId: me(req).id, via: 'edit', from: { userId: user.id, cover: null }, to: { userId: null, cover: null }, note: `${user.name} removed` });
      }
      db.prepare('DELETE FROM assignments WHERE user_id = ?').run(user.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    });
    for (const periodId of new Set(shifts.map((s) => s.period_id))) refreshCover(db, periodId);
    return { ok: true, openedShifts: shifts.length };
  });

  app.get('/api/services', async () => listServices(db));

  app.post('/api/services', async (req, reply) => {
    requireAdmin(req);
    const s = parse(serviceBody, req.body);
    const id = s.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || randomUUID();
    if (db.prepare('SELECT 1 FROM services WHERE id = ?').get(id)) throw httpError(409, 'Service already exists');
    db.prepare(
      `INSERT INTO services (id, name, short_name, color, covers_day, covers_night, covers_weekend, weekend_start, weekend_end, sort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, s.name, s.shortName, s.color, +s.coversWeekdayDay, +s.coversWeekdayNight, +s.coversWeekend, s.weekendStart, s.weekendEnd, s.sort);
    setServiceHospitals(db, id, s.hospitalIds);
    syncUnpublished(db);
    reply.code(201);
    return getService(db, id);
  });

  app.patch<{ Params: { id: string } }>('/api/services/:id', async (req) => {
    requireAdmin(req);
    const s = parse(servicePatch, req.body);
    const cols: Record<string, unknown> = {
      name: s.name,
      short_name: s.shortName,
      color: s.color,
      covers_day: s.coversWeekdayDay === undefined ? undefined : +s.coversWeekdayDay,
      covers_night: s.coversWeekdayNight === undefined ? undefined : +s.coversWeekdayNight,
      covers_weekend: s.coversWeekend === undefined ? undefined : +s.coversWeekend,
      weekend_start: s.weekendStart,
      weekend_end: s.weekendEnd,
      sort: s.sort,
    };
    for (const [col, val] of Object.entries(cols)) {
      if (val !== undefined) db.prepare(`UPDATE services SET ${col} = ? WHERE id = ?`).run(val as any, req.params.id);
    }
    const row = db.prepare('SELECT * FROM services WHERE id = ?').get(req.params.id);
    if (!row) throw httpError(404, 'Service not found');
    if (s.hospitalIds) setServiceHospitals(db, req.params.id, s.hospitalIds);
    // Coverage (and hospital) changes take effect on every unpublished schedule right away:
    // which hospitals a weekend service covers decides whose Friday nights and holidays it takes.
    if (
      s.coversWeekdayDay !== undefined || s.coversWeekdayNight !== undefined || s.coversWeekend !== undefined || s.hospitalIds ||
      s.weekendStart !== undefined || s.weekendEnd !== undefined
    ) {
      syncUnpublished(db);
    }
    return getService(db, req.params.id);
  });

  /**
   * Remove a service. Its empty shift slots in unpublished schedules go with
   * it. If anyone is on its shifts there, the first try says how many (409)
   * and `?force=1` deletes anyway. A service in a published schedule can't be
   * deleted (that would rewrite the published schedule); stop using it by
   * unticking its coverage instead.
   */
  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>('/api/services/:id', async (req) => {
    requireAdmin(req);
    const service = getService(db, req.params.id);
    if (!service) throw httpError(404, 'Service not found');
    const periods = listPeriods(db);
    const label = new Map(periods.map((p) => [p.id, p.label]));
    const live = periods.filter((p) => isLive(p, service.id) && db.prepare('SELECT 1 FROM shifts WHERE period_id = ? AND service_id = ? LIMIT 1').get(p.id, service.id));
    if (live.length) {
      throw httpError(
        409,
        `${service.name} is in the published schedule ${live.map((p) => p.label).join(', ')}, so deleting it would change that schedule. To stop using it, untick its coverage (Weekday day, Weekday night, Weekend): it’s then left out of schedules that aren’t published.`,
      );
    }
    const filled = db
      .prepare(
        `SELECT s.period_id, COUNT(*) AS n FROM shifts s LEFT JOIN assignments a ON a.shift_id = s.id AND a.source IS NOT 'backup'
         WHERE s.service_id = ? AND (a.user_id IS NOT NULL OR s.covered_by IS NOT NULL) GROUP BY s.period_id`,
      )
      .all(service.id) as { period_id: string; n: number }[];
    if (filled.length && req.query.force !== '1') {
      const n = filled.reduce((t, r) => t + Number(r.n), 0);
      throw httpError(
        409,
        `${n} ${service.name} shift${n === 1 ? ' has' : 's have'} someone on ${n === 1 ? 'it' : 'them'} (${filled.map((r) => label.get(r.period_id)).join(', ')})`,
      );
    }
    transaction(db, () => {
      db.prepare('DELETE FROM shifts WHERE service_id = ?').run(service.id);
      db.prepare('DELETE FROM services WHERE id = ?').run(service.id);
    });
    syncUnpublished(db);
    return { ok: true };
  });
}
