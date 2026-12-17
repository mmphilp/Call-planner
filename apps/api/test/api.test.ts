import { beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app';
import { dailyBackup } from '../src/backup';
import { createUser } from '../src/routes/people';

type App = Awaited<ReturnType<typeof buildApp>>['app'];

let app: App;
let adminToken: string;
let surgeonTokens: string[];

async function call(token: string | null, method: string, url: string, body?: unknown) {
  const res = await app.inject({
    method: method as any,
    url,
    payload: body as any,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: res.statusCode, body: res.headers['content-type']?.includes('json') ? res.json() : res.body };
}

async function login(email: string) {
  const res = await call(null, 'POST', '/api/auth/login', { email, password: 'password123' });
  return res.body.token as string;
}

beforeEach(async () => {
  const built = await buildApp({ jwtSecret: 'test' });
  app = built.app;
  createUser(built.db, { email: 'admin@x.org', name: 'Admin', role: 'admin', takesCall: false, password: 'password123' });
  adminToken = await login('admin@x.org');
  await call(adminToken, 'POST', '/api/services', { name: 'General', coversWeekdayDay: true, coversWeekdayNight: true, coversWeekend: true });
  await call(adminToken, 'POST', '/api/services', { name: 'Hand', coversWeekdayDay: true, coversWeekdayNight: false, coversWeekend: false });
  surgeonTokens = [];
  for (let i = 1; i <= 8; i++) {
    const { body: u } = await call(adminToken, 'POST', '/api/users', {
      email: `s${i}@x.org`,
      name: `Surgeon ${i}`,
      password: 'password123',
      serviceIds: i <= 4 ? ['general', 'hand'] : ['general'],
    });
    // New accounts must choose their own password first; skip that for these test surgeons.
    await call(adminToken, 'PATCH', `/api/users/${u.id}`, { mustChangePassword: false });
    surgeonTokens.push(await login(`s${i}@x.org`));
  }
});

describe('auth', () => {
  it('shows the support contact on the sign-in page without signing in', async () => {
    expect((await call(null, 'GET', '/api/info')).body).toMatchObject({ supportEmail: null, instanceLabel: null });
    const other = (await buildApp({ jwtSecret: 'test', supportEmail: 'help@x.org', instanceLabel: 'Test copy' })).app;
    expect((await other.inject({ url: '/api/info' })).json()).toMatchObject({ supportEmail: 'help@x.org', instanceLabel: 'Test copy' });
  });

  it('rejects bad passwords and missing tokens', async () => {
    expect((await call(null, 'POST', '/api/auth/login', { email: 's1@x.org', password: 'nope' })).status).toBe(401);
    expect((await call(null, 'GET', '/api/me')).status).toBe(401);
    const me = await call(surgeonTokens[0], 'GET', '/api/me');
    expect(me.body.name).toBe('Surgeon 1');
    expect(me.body.calendarPath).toMatch(/^\/cal\/.+\.ics$/);
  });

  it('locks out repeated wrong passwords but not a busy shared network', async () => {
    // Plenty of successful sign-ins from one address (a hospital network) are fine.
    for (let i = 0; i < 20; i++) expect(await login('s2@x.org')).toBeTruthy();
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await call(null, 'POST', '/api/auth/login', { email: 's1@x.org', password: 'wrong' })).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    // Other accounts on the same network can still sign in.
    expect(await login('s3@x.org')).toBeTruthy();
  });

  it('keeps admin endpoints away from surgeons', async () => {
    expect((await call(surgeonTokens[0], 'GET', '/api/users')).status).toBe(403);
    expect((await call(surgeonTokens[0], 'POST', '/api/periods', { year: 2027, half: 1 })).status).toBe(403);
  });
});

describe('password changes', () => {
  it('makes new accounts and reset passwords change at first sign-in, enforced by the server', async () => {
    const { body: u } = await call(adminToken, 'POST', '/api/users', { email: 'new@x.org', name: 'New Surgeon', password: 'temporary1' });
    expect(u.mustChangePassword).toBe(true);
    let token = (await call(null, 'POST', '/api/auth/login', { email: 'new@x.org', password: 'temporary1' })).body.token;
    // Only who-am-I and changing the password work until then.
    expect((await call(token, 'GET', '/api/me')).body.mustChangePassword).toBe(true);
    expect((await call(token, 'GET', '/api/periods')).status).toBe(403);
    expect((await call(token, 'POST', '/api/me/password', { current: 'wrong', next: 'mine-now-1' })).status).toBe(400);
    expect((await call(token, 'POST', '/api/me/password', { current: 'temporary1', next: 'temporary1' })).status).toBe(400);
    expect((await call(token, 'POST', '/api/me/password', { current: 'temporary1', next: 'short' })).status).toBe(400);
    const changed = await call(token, 'POST', '/api/me/password', { current: 'temporary1', next: 'mine-now-1' });
    expect(changed.body.mustChangePassword).toBe(false);
    expect((await call(token, 'GET', '/api/periods')).status).toBe(200);

    // An admin resetting someone's password makes it temporary again.
    await call(adminToken, 'PATCH', `/api/users/${u.id}`, { password: 'reset-pass-1' });
    token = (await call(null, 'POST', '/api/auth/login', { email: 'new@x.org', password: 'reset-pass-1' })).body.token;
    expect((await call(token, 'GET', '/api/periods')).status).toBe(403);

    // Flag everyone except yourself (e.g. after testing with shared passwords).
    expect((await call(surgeonTokens[0], 'POST', '/api/users/require-password-change')).status).toBe(403);
    const flagged = (await call(adminToken, 'POST', '/api/users/require-password-change')).body.flagged;
    expect(flagged).toBe(9); // 8 surgeons + the new one
    expect((await call(surgeonTokens[0], 'GET', '/api/periods')).status).toBe(403);
    expect((await call(adminToken, 'GET', '/api/periods')).status).toBe(200);
    // …or one person, and clear it again.
    await call(adminToken, 'PATCH', `/api/users/${u.id}`, { mustChangePassword: false });
    expect((await call(token, 'GET', '/api/periods')).status).toBe(200);
  });
});

describe('backups', () => {
  it('lets the overall admin download a full copy of the database', async () => {
    expect((await call(surgeonTokens[0], 'GET', '/api/backup')).status).toBe(403);
    const res = await app.inject({ url: '/api/backup', headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="call-planner-\d{4}-\d{2}-\d{2}\.db"/);
    expect(res.rawPayload.subarray(0, 15).toString()).toBe('SQLite format 3');
    // It's a working database with everyone in it.
    const file = join(mkdtempSync(join(tmpdir(), 'cp-')), 'copy.db');
    writeFileSync(file, res.rawPayload);
    const { DatabaseSync } = await import('node:sqlite');
    expect((new DatabaseSync(file).prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n).toBe(9);
  });

  it('keeps one backup a day and only the newest ones', async () => {
    const built = await buildApp({ jwtSecret: 'test' });
    const dir = mkdtempSync(join(tmpdir(), 'cp-backups-'));
    for (const d of ['2026-01-01', '2026-01-02', '2026-01-03']) writeFileSync(join(dir, `call-planner-${d}.db`), 'old');
    writeFileSync(join(dir, 'notes.txt'), 'leave me');
    expect(dailyBackup(built.db, dir, 2)).toMatch(/call-planner-\d{4}-\d{2}-\d{2}\.db$/);
    expect(dailyBackup(built.db, dir, 2)).toBeNull(); // already done today
    const left = readdirSync(dir).sort();
    expect(left).toHaveLength(3);
    expect(left).toContain('call-planner-2026-01-03.db');
    expect(left).toContain('notes.txt');
  });
});

describe('test copy', () => {
  it('loads a fresh copy of the live site’s data, in place', async () => {
    // The "live" site: the app built in beforeEach, listening on a real port.
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    try {
      const test = await buildApp({ jwtSecret: 'test-copy', instanceLabel: 'Test copy', liveUrl: `http://127.0.0.1:${port}` });
      createUser(test.db, { email: 'tester@x.org', name: 'Tester', role: 'admin', takesCall: false, password: 'password123' });
      const tok = (await test.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'tester@x.org', password: 'password123' } })).json().token;
      const copy = (payload: object) =>
        test.app.inject({ method: 'POST', url: '/api/test/copy-live', payload, headers: { authorization: `Bearer ${tok}` } });

      expect((await test.app.inject({ url: '/api/info' })).json().canCopyLive).toBe(true);
      expect((await copy({ email: 'admin@x.org', password: 'wrong' })).statusCode).toBe(400);
      expect((await copy({ email: 's1@x.org', password: 'password123' })).json().error).toMatch(/Live site: Admin access required/);
      const ok = (await copy({ email: 'admin@x.org', password: 'password123' })).json();
      expect(ok).toMatchObject({ ok: true, users: 9 });
      // The test copy now has the live users (and live passwords); its own account is gone.
      const users = test.db.prepare('SELECT email FROM users ORDER BY email').all().map((r: any) => r.email);
      expect(users).toContain('admin@x.org');
      expect(users).not.toContain('tester@x.org');
      expect((await test.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 's3@x.org', password: 'password123' } })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
    // Not available on the live site itself.
    const plain = (await buildApp({ jwtSecret: 'x' })).app;
    expect((await plain.inject({ url: '/api/info' })).json().canCopyLive).toBe(false);
  });
});

describe('hospitals', () => {
  it('lets services cover particular hospitals, with weekend services taking over only at theirs', async () => {
    expect((await call(surgeonTokens[0], 'POST', '/api/hospitals', { name: 'Temple' })).status).toBe(403);
    const temple = (await call(adminToken, 'POST', '/api/hospitals', { name: 'Temple', shortName: 'TUH' })).body;
    const jeanes = (await call(adminToken, 'POST', '/api/hospitals', { name: 'Jeanes', shortName: 'JH' })).body;
    expect((await call(adminToken, 'POST', '/api/hospitals', { name: 'temple' })).status).toBe(409);
    expect((await call(surgeonTokens[0], 'GET', '/api/hospitals')).body.map((h: any) => h.name)).toEqual(['Jeanes', 'Temple']);

    // General (weekdays and weekends) only at Temple; a Jeanes team for weekdays.
    await call(adminToken, 'PATCH', '/api/services/general', { hospitalIds: [temple.id] });
    const jeanesTeam = (await call(adminToken, 'POST', '/api/services', {
      name: 'Colorectal Jeanes', coversWeekdayDay: true, coversWeekdayNight: true, coversWeekend: false, hospitalIds: [jeanes.id],
    })).body;
    expect(jeanesTeam.hospitalIds).toEqual([jeanes.id]);
    const services = (await call(adminToken, 'GET', '/api/services')).body;
    expect(services.find((x: any) => x.id === 'general').hospitalIds).toEqual([temple.id]);
    expect(services.find((x: any) => x.id === 'hand').hospitalIds).toEqual([]); // all hospitals

    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    const ids = new Set((await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.shifts.map((x: any) => x.id));
    // Friday night 2027-07-09: Temple's weekend service has it; Jeanes keeps its own.
    expect(ids.has('general:weekend:2027-07-09')).toBe(true);
    expect(ids.has('colorectal-jeanes:night:2027-07-09')).toBe(true);
    // Labor Day 2027-09-06: Jeanes team still on call; Hand (all hospitals, incl. Temple) isn't.
    expect(ids.has('colorectal-jeanes:day:2027-09-06')).toBe(true);
    expect(ids.has('hand:day:2027-09-06')).toBe(false);

    // Removing a hospital takes it off services and rebuilds unpublished schedules.
    await call(adminToken, 'DELETE', `/api/hospitals/${jeanes.id}`);
    expect((await call(adminToken, 'GET', '/api/services')).body.find((x: any) => x.id === 'colorectal-jeanes').hospitalIds).toEqual([]);
    const after = new Set((await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.shifts.map((x: any) => x.id));
    expect(after.has('colorectal-jeanes:night:2027-07-09')).toBe(false);
  });
});

describe('partial updates', () => {
  it('saves a service calendar label without touching anything else', async () => {
    const before = (await call(adminToken, 'GET', '/api/services')).body.find((s: any) => s.id === 'general');
    expect(before.shortName).toBe('');
    const after = (await call(adminToken, 'PATCH', '/api/services/general', { shortName: ' GS ' })).body;
    expect(after).toEqual({ ...before, shortName: 'GS' });
  });

  it('only changes the fields sent', async () => {
    const svc = await call(adminToken, 'PATCH', '/api/services/hand', { color: '#ff0000' });
    expect(svc.body).toMatchObject({ color: '#ff0000', coversWeekdayDay: true, coversWeekdayNight: false, coversWeekend: false });

    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const admin = users.find((u: any) => u.email === 'admin@x.org');
    const s1 = users.find((u: any) => u.email === 's1@x.org');
    await call(adminToken, 'PATCH', `/api/users/${s1.id}`, { fte: 0.5 });
    await call(adminToken, 'PATCH', `/api/users/${admin.id}`, { name: 'Renamed' });
    const after = (await call(adminToken, 'GET', '/api/users')).body;
    expect(after.find((u: any) => u.id === s1.id)).toMatchObject({ fte: 0.5, serviceIds: s1.serviceIds, role: 'surgeon' });
    expect(after.find((u: any) => u.id === admin.id)).toMatchObject({ name: 'Renamed', role: 'admin', takesCall: false });
  });
});

describe('locum cover', () => {
  it('leaves locum weekends out of the optimizer and fair shares', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    const { body: s8 } = await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`);
    const weekendId = 'general:weekend:2027-07-02';
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/${weekendId}`, { userId: s8.people[1].id });
    const cover = await call(adminToken, 'PUT', `/api/periods/${p.id}/shifts/${weekendId}/cover`, { coveredBy: 'Dr. Locum' });
    expect(cover.status).toBe(200);

    const opt = await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1 });
    expect(opt.body.unassignedShiftIds).toEqual([]);
    expect(opt.body.violations).toEqual([]);
    const weekendShare = opt.body.stats.reduce((t: number, s: any) => t + s.targets.weekend, 0);
    const weekends = s8.shifts.filter((s: any) => s.kind === 'weekend').length;
    expect(Math.round(weekendShare)).toBe(weekends - 1);

    const after = await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`);
    expect(after.body.shifts.find((s: any) => s.id === weekendId).coveredBy).toBe('Dr. Locum');
    expect(after.body.assignments.find((a: any) => a.shiftId === weekendId)).toBeUndefined();
    const csv = await call(adminToken, 'GET', `/api/periods/${p.id}/export.csv`);
    expect(csv.body).toContain('"Dr. Locum"');

    await call(adminToken, 'PUT', `/api/periods/${p.id}/shifts/${weekendId}/cover`, { coveredBy: null });
    const report = await call(adminToken, 'GET', `/api/periods/${p.id}/report`);
    expect(report.body.violations.map((v: any) => v.shiftIds[0])).toEqual([weekendId]);
  }, 30_000);
});

describe('team admins and routine days', () => {
  it('lets a team admin run their weekday call without touching weekends or other teams', async () => {
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const id = (email: string) => users.find((u: any) => u.email === email).id;
    const [s1, s2, s3] = ['s1@x.org', 's2@x.org', 's3@x.org'].map(id);
    // s1 manages the Hand team's weekday call.
    await call(adminToken, 'PATCH', `/api/users/${s1}`, { adminServiceIds: ['hand'] });
    const lead = surgeonTokens[0];

    expect((await call(lead, 'GET', '/api/users')).status).toBe(200);
    expect((await call(lead, 'PUT', '/api/routine', { serviceId: 'hand', kind: 'day', weekday: 1, userId: s2 })).status).toBe(200);
    expect((await call(lead, 'PUT', '/api/routine', { serviceId: 'hand', kind: 'day', weekday: 3, userId: s3 })).status).toBe(200);
    expect((await call(lead, 'PUT', '/api/routine', { serviceId: 'general', kind: 'day', weekday: 1, userId: s2 })).status).toBe(403);
    expect((await call(surgeonTokens[1], 'GET', '/api/routine')).status).toBe(403);

    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2, holidays: ['2027-09-06'] });
    const added = await call(adminToken, 'POST', '/api/requests', { periodId: p.id, userId: s2, type: 'unavailable', startDate: '2027-08-02', endDate: '2027-08-06' });
    // Requests the admin adds go into the list like any other, then get approved.
    expect(added.body).toMatchObject({ status: 'pending', userId: s2 });
    await call(adminToken, 'PATCH', `/api/requests/${added.body.id}`, { status: 'approved' });

    // Team admins can see drafts but not change the period itself or weekends.
    expect((await call(lead, 'GET', `/api/periods/${p.id}/schedule`)).status).toBe(200);
    expect((await call(lead, 'PATCH', `/api/periods/${p.id}`, { status: 'open' })).status).toBe(403);
    expect((await call(lead, 'PUT', `/api/periods/${p.id}/assignments/general:weekend:2027-07-02`, { userId: s1 })).status).toBe(403);
    expect((await call(lead, 'POST', `/api/periods/${p.id}/optimize`, { serviceIds: ['general'] })).status).toBe(403);

    const opt = await call(lead, 'POST', `/api/periods/${p.id}/optimize`, { seed: 2 });
    expect(opt.status).toBe(200);
    expect(opt.body.unassignedShiftIds).toEqual([]);
    const sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const who = new Map(sched.assignments.map((a: any) => [a.shiftId, a.userId]));
    const handDays = sched.shifts.filter((s: any) => s.serviceId === 'hand');
    expect(handDays.every((s: any) => who.has(s.id))).toBe(true);
    expect(sched.shifts.filter((s: any) => s.serviceId === 'general').some((s: any) => who.has(s.id))).toBe(false);
    const mondays = handDays.filter((s: any) => new Date(s.date).getUTCDay() === 1);
    for (const s of mondays) {
      if (s.date >= '2027-08-02' && s.date <= '2027-08-06') expect(who.get(s.id)).not.toBe(s2);
      else if (s.date !== '2027-09-06') expect(who.get(s.id)).toBe(s2);
    }
    expect(handDays.filter((s: any) => new Date(s.date).getUTCDay() === 3).every((s: any) => who.get(s.id) === s3)).toBe(true);

    // The overall admin then fills weekends only; the Hand team's days stay put.
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 3, kinds: ['weekend'] });
    const after = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const who2 = new Map(after.assignments.map((a: any) => [a.shiftId, a.userId]));
    expect(handDays.every((s: any) => who2.get(s.id) === who.get(s.id))).toBe(true);
    expect(after.shifts.filter((s: any) => s.kind === 'weekend').every((s: any) => who2.has(s.id))).toBe(true);
    expect(after.shifts.filter((s: any) => s.serviceId === 'general' && s.kind !== 'weekend').some((s: any) => who2.has(s.id))).toBe(false);

    // Then all weekdays at once: every weekday shift filled, weekends left as they were.
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 4, kinds: ['day', 'night'] })).status).toBe(200);
    const last = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const who3 = new Map(last.assignments.map((a: any) => [a.shiftId, a.userId]));
    const weekends = after.shifts.filter((s: any) => s.kind === 'weekend');
    expect(weekends.every((s: any) => who3.get(s.id) === who2.get(s.id))).toBe(true);
    expect(last.shifts.filter((s: any) => s.serviceId === 'general' && s.kind !== 'weekend' && !s.coveredBy).every((s: any) => who3.has(s.id))).toBe(true);
  }, 30_000);
});

describe('week-long teams', () => {
  it('gives each week of a week-mode team to one surgeon', async () => {
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const s1 = users.find((u: any) => u.email === 's1@x.org').id;
    await call(adminToken, 'PATCH', `/api/users/${s1}`, { adminServiceIds: ['hand'] });
    const lead = surgeonTokens[0];
    expect((await call(lead, 'PUT', '/api/routine/settings', { serviceId: 'general', weekdayMode: 'week' })).status).toBe(403);
    const set = await call(lead, 'PUT', '/api/routine/settings', { serviceId: 'hand', weekdayMode: 'week' });
    expect(set.body).toMatchObject({ id: 'hand', weekdayMode: 'week' });

    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    const opt = await call(lead, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1 });
    expect(opt.body.unassignedShiftIds).toEqual([]);
    expect(opt.body.weekCount).toBeGreaterThan(20);
    const sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const who = new Map(sched.assignments.map((a: any) => [a.shiftId, a.userId]));
    const owners = new Map<string, Set<string>>();
    for (const s of sched.shifts.filter((x: any) => x.serviceId === 'hand')) {
      const d = new Date(`${s.date}T00:00Z`);
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      const wk = d.toISOString().slice(0, 10);
      owners.set(wk, (owners.get(wk) ?? new Set()).add(who.get(s.id) as string));
    }
    expect([...owners.values()].every((o) => o.size === 1)).toBe(true);
  }, 30_000);
});

describe('cross-cover', () => {
  it('fills a one-person team’s gaps from the covering service and follows changes', async () => {
    await call(adminToken, 'POST', '/api/services', { name: 'Endo', coversWeekdayDay: true, coversWeekdayNight: false, coversWeekend: false });
    const kuo = (await call(adminToken, 'POST', '/api/users', { email: 'kuo@x.org', name: 'Kuo', password: 'password123', serviceIds: ['endo'] })).body;
    await call(adminToken, 'PUT', '/api/routine/settings', { serviceId: 'endo', weekdayMode: 'week', backupServiceId: 'general' });
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    const off = await call(adminToken, 'POST', '/api/requests', { periodId: p.id, userId: kuo.id, type: 'unavailable', startDate: '2027-08-09', endDate: '2027-08-20' });
    await call(adminToken, 'PATCH', `/api/requests/${off.body.id}`, { status: 'approved' });

    const opt = await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1 });
    expect(opt.body.unassignedShiftIds).toEqual([]);
    expect(opt.body.violations).toEqual([]);
    expect(opt.body.coverCount).toBe(10);

    const owner = async () => new Map((await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.assignments.map((a: any) => [a.shiftId, a]));
    let who = await owner();
    expect((who.get('endo:day:2027-08-12') as any).source).toBe('backup');
    expect((who.get('endo:day:2027-08-12') as any).userId).toBe((who.get('general:day:2027-08-12') as any).userId);
    expect((who.get('endo:day:2027-08-23') as any).userId).toBe(kuo.id);

    // Swap the covering service's surgeon that day: the cover moves with them.
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const other = users.find((u: any) => u.serviceIds.includes('general') && u.id !== (who.get('general:day:2027-08-12') as any).userId);
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/general:day:2027-08-12`, { userId: other.id });
    who = await owner();
    expect((who.get('endo:day:2027-08-12') as any).userId).toBe(other.id);
  }, 30_000);
});

describe('service coverage changes', () => {
  it('rebuilds unpublished schedules and flags published ones', async () => {
    const { body: open } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 1 });
    const { body: pub } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'PATCH', `/api/periods/${pub.id}`, { status: 'published' });

    // A shared weekend-only service never gets weekday shifts.
    await call(adminToken, 'POST', '/api/services', { name: 'Specialty Coverage', coversWeekdayDay: false, coversWeekdayNight: false, coversWeekend: true });
    let sched = (await call(adminToken, 'GET', `/api/periods/${open.id}/schedule`)).body;
    expect(sched.shifts.filter((s: any) => s.serviceId === 'specialty-coverage').every((s: any) => s.kind === 'weekend')).toBe(true);
    expect(sched.shifts.some((s: any) => s.serviceId === 'specialty-coverage')).toBe(true);

    // Turning off General's weekday nights takes effect without a manual rebuild.
    await call(adminToken, 'PATCH', '/api/services/general', { coversWeekdayNight: false });
    sched = (await call(adminToken, 'GET', `/api/periods/${open.id}/schedule`)).body;
    expect(sched.shifts.some((s: any) => s.serviceId === 'general' && s.kind === 'night')).toBe(false);
    expect(sched.shiftsOutOfDate).toBe(false);

    // The published schedule is left alone but flagged.
    const published = (await call(adminToken, 'GET', `/api/periods/${pub.id}/schedule`)).body;
    expect(published.shifts.some((s: any) => s.serviceId === 'general' && s.kind === 'night')).toBe(true);
    expect(published.shiftsOutOfDate).toBe(true);
  }, 30_000);
});

describe('holidays', () => {
  it('pre-fills observed holidays, names them, and rotates them year to year', async () => {
    const { body: y1 } = await call(adminToken, 'POST', '/api/periods', { year: 2026, half: 2 });
    expect(y1.holidays.map((h: any) => `${h.name} ${h.date}`)).toEqual([
      'Fourth of July 2026-07-03',
      'Labor Day 2026-09-07',
      'Thanksgiving 2026-11-26',
      'Christmas Eve 2026-12-24',
      'Christmas 2026-12-25',
    ]);
    // The hospital observes the Fourth on Monday the 6th this year.
    const moved = y1.holidays.map((h: any) => (h.name === 'Fourth of July' ? { ...h, date: '2026-07-06' } : h));
    await call(adminToken, 'PATCH', `/api/periods/${y1.id}`, { holidays: moved });
    const sched = (await call(adminToken, 'GET', `/api/periods/${y1.id}/schedule`)).body;
    expect(sched.calendarHolidays).toContainEqual({ date: '2026-07-04', name: 'Fourth of July', observed: false });
    expect(sched.calendarHolidays).toContainEqual({ date: '2026-07-06', name: 'Fourth of July', observed: true });
    // Weekend block stretched to Tuesday 7am and named.
    const w = sched.shifts.find((s: any) => s.id === 'general:weekend:2026-07-03');
    expect(w).toMatchObject({ end: '2026-07-07T07:00', holidayName: 'Fourth of July' });

    await call(adminToken, 'POST', `/api/periods/${y1.id}/optimize`, { seed: 1, kinds: ['weekend'] });
    const history = (await call(adminToken, 'GET', '/api/holidays/history')).body;
    const xmas26 = history.find((o: any) => o.name === 'Christmas' && o.date === '2026-12-25');
    const hadIt = xmas26.covers.find((c: any) => c.kind === 'weekend').userId;
    expect(hadIt).toBeTruthy();
    // Christmas Eve and Christmas are one block from 7am Christmas Eve, tracked as one holiday.
    const sched2 = (await call(adminToken, 'GET', `/api/periods/${y1.id}/schedule`)).body;
    expect(sched2.shifts.find((s: any) => s.id === 'general:weekend:2026-12-25')).toMatchObject({
      start: '2026-12-24T07:00',
      holidayName: 'Christmas Eve & Christmas',
    });
    expect(xmas26.label).toBe('Christmas Eve & Christmas');
    expect(history.some((o: any) => o.name === 'Christmas Eve')).toBe(false);
    expect(xmas26.covers.filter((c: any) => c.kind === 'weekend')).toHaveLength(1);

    // Next year: whoever had the Christmas weekend is rotated off it.
    const { body: y2 } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    for (const seed of [1, 2, 3]) {
      await call(adminToken, 'POST', `/api/periods/${y2.id}/optimize`, { seed, kinds: ['weekend'] });
      const h2 = (await call(adminToken, 'GET', '/api/holidays/history')).body;
      const xmas27 = h2.find((o: any) => o.name === 'Christmas' && o.date === '2027-12-24');
      expect(xmas27.covers.find((c: any) => c.kind === 'weekend').userId).not.toBe(hadIt);
    }
  }, 60_000);
});

describe('review before publishing', () => {
  it('shows surgeons the proposed schedule and lets them flag assignments', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1 });

    // Not out for review yet: surgeons see no assignments and can't flag.
    expect((await call(surgeonTokens[0], 'GET', `/api/periods/${p.id}/schedule`)).body.assignments).toHaveLength(0);
    const sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const someone = sched.assignments.find((a: any) => a.userId !== undefined);
    expect((await call(surgeonTokens[0], 'POST', '/api/flags', { shiftId: someone.shiftId, note: 'x' })).status).toBe(409);

    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'review' });
    expect((await call(surgeonTokens[0], 'GET', `/api/periods/${p.id}/schedule`)).body.assignments.length).toBe(sched.assignments.length);
    const mine = (await call(surgeonTokens[0], 'GET', '/api/me/shifts?from=2027-07-01')).body;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((s: any) => s.proposed)).toBe(true);
    // Proposed shifts aren't in calendar feeds yet.
    const me0 = (await call(surgeonTokens[0], 'GET', '/api/me')).body;
    expect((await app.inject({ url: me0.calendarPath })).body).not.toContain('BEGIN:VEVENT');

    // Flag anyone's assignment, with a note.
    const weekend = sched.assignments.find((a: any) => a.shiftId.includes(':weekend:'));
    const f = await call(surgeonTokens[0], 'POST', '/api/flags', { shiftId: weekend.shiftId, note: 'I’m away that weekend' });
    expect(f.status).toBe(201);
    expect(f.body).toMatchObject({ status: 'open', note: 'I’m away that weekend', assignedThen: { id: weekend.userId } });
    expect((await call(surgeonTokens[0], 'POST', '/api/flags', { shiftId: weekend.shiftId, note: 'again' })).status).toBe(409);
    expect((await call(surgeonTokens[0], 'POST', '/api/flags', { shiftId: weekend.shiftId, note: '  ' })).status).toBe(400);

    // Others don't see it; the admin does, and resolves it.
    expect((await call(surgeonTokens[1], 'GET', '/api/flags')).body).toHaveLength(0);
    const all = (await call(adminToken, 'GET', `/api/flags?periodId=${p.id}&all=1`)).body;
    expect(all).toHaveLength(1);
    expect(all[0].canResolve).toBe(true);
    expect((await call(surgeonTokens[1], 'POST', `/api/flags/${all[0].id}/resolve`, { outcome: 'fixed' })).status).toBe(403);
    const done = await call(adminToken, 'POST', `/api/flags/${all[0].id}/resolve`, { outcome: 'no_change', adminNote: 'Request came in late' });
    expect(done.body).toMatchObject({ status: 'no_change', adminNote: 'Request came in late', canResolve: false });
    expect((await call(surgeonTokens[0], 'GET', '/api/flags')).body[0].status).toBe('no_change');

    // A second flag, withdrawn by the surgeon.
    const day = sched.assignments.find((a: any) => a.shiftId.includes(':day:'));
    const g = (await call(surgeonTokens[2], 'POST', '/api/flags', { shiftId: day.shiftId, note: 'Wrong person?' })).body;
    expect((await call(surgeonTokens[1], 'POST', `/api/flags/${g.id}/withdraw`)).status).toBe(404);
    expect((await call(surgeonTokens[2], 'POST', `/api/flags/${g.id}/withdraw`)).body.status).toBe('withdrawn');

    // The admin can still change the schedule while it's in review, then publish.
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 2, kinds: ['weekend'] })).status).toBe(200);
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });
    expect((await call(surgeonTokens[0], 'GET', '/api/me/shifts?from=2027-07-01')).body.every((s: any) => !s.proposed)).toBe(true);
    expect((await call(surgeonTokens[0], 'POST', '/api/flags', { shiftId: day.shiftId, note: 'late' })).status).toBe(409);
  }, 60_000);
});

describe('changes after publishing', () => {
  it('allows one-shift edits on a published schedule, marks them and logs them for the admin', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1 });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });
    const sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(sched.changedShiftIds).toEqual([]);
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const id = (email: string) => users.find((u: any) => u.email === email).id;

    // Bulk changes still need unpublishing.
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 2 })).status).toBe(409);
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/assignments/clear`, {})).status).toBe(409);

    // A single weekend shift: moved to someone else, live right away.
    const wk = sched.assignments.find((a: any) => a.shiftId.includes(':weekend:'));
    const other = users.find((u: any) => u.role === 'surgeon' && u.id !== wk.userId).id;
    const url = `/api/periods/${p.id}/assignments/${encodeURIComponent(wk.shiftId)}`;
    expect((await call(surgeonTokens[0], 'PUT', url, { userId: other })).status).toBe(403);
    expect((await call(adminToken, 'PUT', url, { userId: other })).status).toBe(200);
    const after = (await call(surgeonTokens[0], 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(after.assignments.find((a: any) => a.shiftId === wk.shiftId).userId).toBe(other);
    expect(after.changedShiftIds).toEqual([wk.shiftId]);
    // Setting the same person again isn't a change.
    await call(adminToken, 'PUT', url, { userId: other });

    // A team admin can fix their team's weekday shift on a published schedule too.
    await call(adminToken, 'PATCH', `/api/users/${id('s2@x.org')}`, { adminServiceIds: ['hand'] });
    const hand = sched.assignments.find((a: any) => a.shiftId.startsWith('hand:day:'));
    const handUrl = `/api/periods/${p.id}/shifts/${encodeURIComponent(hand.shiftId)}/cover`;
    expect((await call(surgeonTokens[1], 'PUT', handUrl, { coveredBy: 'Locum' })).status).toBe(200);

    // The log: overall admin only, newest first.
    expect((await call(surgeonTokens[1], 'GET', `/api/periods/${p.id}/changes`)).status).toBe(403);
    let log = (await call(adminToken, 'GET', `/api/periods/${p.id}/changes`)).body;
    expect(log.map((e: any) => (e.action === 'status' ? `status ${e.status}` : `${e.via} ${e.shift.id}`))).toEqual([
      `edit ${hand.shiftId}`,
      `edit ${wk.shiftId}`,
      'status published',
      'status closed',
    ]);
    expect(log[0]).toMatchObject({ by: { name: 'Surgeon 2' }, from: { user: { id: hand.userId }, cover: null }, to: { user: null, cover: 'Locum' } });
    expect(log[1]).toMatchObject({ by: { name: 'Admin' }, from: { user: { id: wk.userId } }, to: { user: { id: other } } });

    // Changed while unpublished: logged when it's published again.
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' });
    const day = sched.assignments.find((a: any) => a.shiftId.startsWith('general:day:'));
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/${encodeURIComponent(day.shiftId)}`, { userId: null });
    expect((await call(adminToken, 'GET', `/api/periods/${p.id}/changes`)).body).toHaveLength(5);
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });
    log = (await call(adminToken, 'GET', `/api/periods/${p.id}/changes`)).body;
    const republished = log.filter((e: any) => e.via === 'republish');
    expect(republished.map((e: any) => e.shift.id)).toContain(day.shiftId);
    expect(republished.find((e: any) => e.shift.id === day.shiftId).to.user).toBeNull();

    // Surgeons see their changed shifts marked.
    const mine = (await call(adminToken, 'POST', '/api/auth/login', { email: users.find((u: any) => u.id === other).email, password: 'password123' })).body.token;
    const shifts = (await call(mine, 'GET', '/api/me/shifts?from=2027-07-01')).body;
    expect(shifts.find((s: any) => s.id === wk.shiftId).changed).toBe(true);
    expect(shifts.filter((s: any) => s.id !== wk.shiftId).every((s: any) => !s.changed)).toBe(true);
  }, 60_000);
});

describe('per-service publishing and sign-offs', () => {
  it('publishes a service on its own and tracks surgeon and scheduler approvals', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1 });
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const id = (email: string) => users.find((u: any) => u.email === email).id;
    // s2 schedules Hand (s1–s4 cover Hand and General; s5–s8 only General).
    await call(adminToken, 'PATCH', `/api/users/${id('s2@x.org')}`, { adminServiceIds: ['hand'] });
    const [s1, s2, , , s5] = surgeonTokens;

    // The team scheduler publishes Hand ahead of everything else; not General.
    expect((await call(s2, 'POST', `/api/periods/${p.id}/services/general/publish`)).status).toBe(403);
    expect((await call(s5, 'POST', `/api/periods/${p.id}/services/hand/publish`)).status).toBe(403);
    expect((await call(s2, 'POST', `/api/periods/${p.id}/services/hand/publish`)).body.publishedServiceIds).toEqual(['hand']);

    // Surgeons see just Hand so far, as final: in My Call and their calendar.
    const seen = (await call(s5, 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(new Set(seen.shifts.map((x: any) => x.serviceId))).toEqual(new Set(['hand']));
    expect(seen.assignments.length).toBe(seen.shifts.length);
    const mine = (await call(s1, 'GET', '/api/me/shifts?from=2027-07-01')).body;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((x: any) => x.serviceId === 'hand' && !x.proposed)).toBe(true);
    const me1 = (await call(s1, 'GET', '/api/me')).body;
    expect((await app.inject({ url: me1.calendarPath })).body).toContain('Hand');

    // Re-optimizing everything leaves the published service alone.
    const handBefore = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.assignments
      .filter((a: any) => a.shiftId.startsWith('hand:')).map((a: any) => `${a.shiftId}=${a.userId}`).sort();
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 7 });
    const sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(sched.assignments.filter((a: any) => a.shiftId.startsWith('hand:')).map((a: any) => `${a.shiftId}=${a.userId}`).sort()).toEqual(handBefore);
    // Holidays and rebuilds would change published shifts, so they're blocked.
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/generate`)).status).toBe(409);

    // Out for review: General is proposed and can be flagged; Hand is final.
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'review' });
    const inReview = (await call(s1, 'GET', '/api/me/shifts?from=2027-07-01')).body;
    expect(inReview.some((x: any) => x.serviceId === 'general' && x.proposed)).toBe(true);
    expect(inReview.filter((x: any) => x.serviceId === 'hand').every((x: any) => !x.proposed)).toBe(true);
    const handShift = sched.assignments.find((a: any) => a.shiftId.startsWith('hand:')).shiftId;
    expect((await call(s1, 'POST', '/api/flags', { shiftId: handShift, note: 'x' })).status).toBe(409);

    // Surgeons approve their own schedule; it shows as changed if their shifts move.
    expect((await call(s1, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'surgeon', note: 'Looks good' })).status).toBe(201);
    expect((await call(s1, 'GET', '/api/me/approvals')).body).toMatchObject([{ periodId: p.id, note: 'Looks good', current: true }]);
    // A surgeon's approval can't be taken back.
    expect((await call(s1, 'POST', `/api/periods/${p.id}/approvals/withdraw`, { kind: 'surgeon' })).status).toBe(409);
    expect((await call(s1, 'GET', '/api/me/approvals')).body).toHaveLength(1);
    // …but schedulers can ask for it again: one surgeon, a service, or (admin) everyone.
    expect((await call(s5, 'POST', `/api/periods/${p.id}/approvals/reset`, { userId: id('s1@x.org') })).status).toBe(403);
    expect((await call(s2, 'POST', `/api/periods/${p.id}/approvals/reset`, {})).status).toBe(403);
    expect((await call(s2, 'POST', `/api/periods/${p.id}/approvals/reset`, { serviceId: 'general' })).status).toBe(403);
    expect((await call(s2, 'POST', `/api/periods/${p.id}/approvals/reset`, { userId: id('s1@x.org') })).body.reset).toBe(1);
    expect((await call(s1, 'GET', '/api/me/approvals')).body).toHaveLength(0);
    await call(s1, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'surgeon', note: 'Looks good' });
    await call(s5, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'surgeon' });
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/approvals/reset`, { serviceId: 'hand' })).body.reset).toBe(1);
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/approvals/reset`, {})).body.reset).toBe(1);
    await call(s1, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'surgeon', note: 'Looks good' });
    const s1General = sched.assignments.find((a: any) => a.userId === id('s1@x.org') && a.shiftId.startsWith('general:'));
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/${encodeURIComponent(s1General.shiftId)}`, { userId: id('s8@x.org') });
    expect((await call(s1, 'GET', '/api/me/approvals')).body[0].current).toBe(false);

    // Schedulers approve their own service; the admin any.
    expect((await call(s2, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'service', serviceId: 'general' })).status).toBe(403);
    expect((await call(s2, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'service', serviceId: 'hand' })).status).toBe(201);
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'service', serviceId: 'general' })).status).toBe(201);

    // Who sees what: the team scheduler sees Hand and its surgeons; the admin everything; surgeons nothing.
    expect((await call(s5, 'GET', `/api/periods/${p.id}/signoff`)).status).toBe(403);
    const team = (await call(s2, 'GET', `/api/periods/${p.id}/signoff`)).body;
    expect(team.services.map((x: any) => x.id)).toEqual(['hand']);
    expect(team.services[0]).toMatchObject({ published: { by: { name: 'Surgeon 2' } }, approval: { by: { name: 'Surgeon 2' }, current: true }, canPublish: true });
    expect(team.services[0].surgeons.map((x: any) => x.name)).toEqual(['Surgeon 1', 'Surgeon 2', 'Surgeon 3', 'Surgeon 4']);
    // Surgeon 1's General shift moved: their General approval is out of date, Hand's still good.
    expect(team.services[0].surgeons[0].approval).toMatchObject({ current: true, note: 'Looks good' });
    const all = (await call(adminToken, 'GET', `/api/periods/${p.id}/signoff`)).body;
    expect(all.services.find((x: any) => x.id === 'general').surgeons[0].approval).toMatchObject({ current: false });
    expect(all.services.map((x: any) => x.id).sort()).toEqual(['general', 'hand']);
    expect(all.services.find((x: any) => x.id === 'general')).toMatchObject({ published: null, approval: { current: true } });
    expect(all.services.find((x: any) => x.id === 'general').surgeons).toHaveLength(8);

    // A later change to General shows the admin's approval as out of date.
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/${encodeURIComponent(s1General.shiftId)}`, { userId: id('s7@x.org') });
    expect((await call(adminToken, 'GET', `/api/periods/${p.id}/signoff`)).body.services.find((x: any) => x.id === 'general').approval.current).toBe(false);

    // Unpublishing a service puts it back into review; publishing everything logs both.
    await call(s2, 'POST', `/api/periods/${p.id}/services/hand/unpublish`);
    expect((await call(s1, 'POST', '/api/flags', { shiftId: handShift, note: 'Wrong?' })).status).toBe(201);
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });
    const log = (await call(adminToken, 'GET', `/api/periods/${p.id}/changes`)).body.filter((e: any) => e.action === 'status');
    expect(log.map((e: any) => `${e.status}${e.service ? ` ${e.service.id}` : ''}`)).toEqual([
      'published',
      'closed hand',
      'review',
      'published hand',
      'closed',
    ]);
  }, 60_000);
});

describe('viewer role and shift trades', () => {
  it('gives a view-only account the app’s view, not the admin side, and lets it change nothing', async () => {
    const { body: assistant } = await call(adminToken, 'POST', '/api/users', { email: 'assistant@x.org', name: 'Assistant', role: 'viewer', takesCall: false, password: 'password123' });
    await call(adminToken, 'PATCH', `/api/users/${assistant.id}`, { mustChangePassword: false });
    const viewer = await login('assistant@x.org');
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1, kinds: ['weekend'] });

    // Drafts and admin data are hidden, as for a surgeon…
    expect((await call(viewer, 'GET', '/api/periods')).body.map((x: any) => x.id)).not.toContain(p.id);
    for (const url of [`/api/periods/${p.id}/report`, '/api/users', '/api/holidays/history', `/api/periods/${p.id}/export.csv`, `/api/periods/${p.id}/signoff`]) {
      expect([403, 404]).toContain((await call(viewer, 'GET', url)).status);
    }
    // …published schedules are visible…
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });
    expect((await call(viewer, 'GET', `/api/periods/${p.id}/schedule`)).body.assignments.length).toBeGreaterThan(0);
    // …but nothing can be changed.
    const shift = 'general:weekend:2027-07-09';
    expect((await call(viewer, 'PUT', `/api/periods/${p.id}/assignments/${shift}`, { userId: null })).status).toBe(403);
    expect((await call(viewer, 'POST', `/api/periods/${p.id}/optimize`, {})).status).toBe(403);
    expect((await call(viewer, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' })).status).toBe(403);
    expect((await call(viewer, 'POST', '/api/requests', { periodId: p.id, type: 'unavailable', startDate: '2027-08-02', endDate: '2027-08-03' })).status).toBe(403);
  });

  it('deletes people, asking first if they still have shifts', async () => {
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const admin = users.find((u: any) => u.role === 'admin');
    expect((await call(adminToken, 'DELETE', `/api/users/${admin.id}`)).status).toBe(400);
    const { body: extra } = await call(adminToken, 'POST', '/api/users', { email: 'test@x.org', name: 'Test Person', password: 'password123' });
    expect((await call(surgeonTokens[0], 'DELETE', `/api/users/${extra.id}`)).status).toBe(403);
    expect((await call(adminToken, 'DELETE', `/api/users/${extra.id}`)).body).toMatchObject({ ok: true, openedShifts: 0 });
    expect((await call(adminToken, 'GET', '/api/users')).body.some((u: any) => u.id === extra.id)).toBe(false);

    // Someone on a published schedule: reported first, then removed with their shifts left open and logged.
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1, kinds: ['weekend'] });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });
    const s8 = users.find((u: any) => u.email === 's8@x.org');
    const theirs = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.assignments.filter((a: any) => a.userId === s8.id);
    expect(theirs.length).toBeGreaterThan(0);
    const first = await call(adminToken, 'DELETE', `/api/users/${s8.id}`);
    expect(first.status).toBe(409);
    expect(first.body).toMatchObject({ shiftCount: theirs.length, publishedCount: theirs.length });
    expect((await call(adminToken, 'DELETE', `/api/users/${s8.id}?force=1`)).body.openedShifts).toBe(theirs.length);
    const after = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(after.assignments.some((a: any) => a.userId === s8.id)).toBe(false);
    const log = (await call(adminToken, 'GET', `/api/periods/${p.id}/changes`)).body.filter((e: any) => e.action === 'shift');
    expect(log).toHaveLength(theirs.length);
    expect(log[0]).toMatchObject({ note: 'Surgeon 8 removed', to: { user: null } });
  });

  it('offers, swaps, and admin approval', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1, kinds: ['weekend'] });
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const tokenOf = (id: string) => surgeonTokens[Number(users.find((u: any) => u.id === id).email.match(/s(\d)@/)[1]) - 1];
    const owner = async () =>
      new Map<string, string>((await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.assignments.map((a: any) => [a.shiftId, a.userId]));
    let who = await owner();
    const w1 = 'general:weekend:2027-07-09';
    const a = who.get(w1) as string;

    // Not published yet: no trading.
    expect((await call(tokenOf(a), 'POST', '/api/trades', { shiftId: w1, kind: 'offer' })).status).toBe(409);
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });

    // Offer: someone else who covers General takes it.
    const offer = (await call(tokenOf(a), 'POST', '/api/trades', { shiftId: w1, kind: 'offer', note: 'Family wedding' })).body;
    expect(offer.status).toBe('open');
    expect((await call(tokenOf(a), 'POST', '/api/trades', { shiftId: w1, kind: 'offer' })).status).toBe(409); // already offered
    const c = users.find((u: any) => u.serviceIds.includes('general') && u.id !== a && u.role === 'surgeon').id;
    const seen = (await call(tokenOf(c), 'GET', '/api/trades')).body;
    expect(seen.map((t: any) => t.id)).toContain(offer.id);
    expect((await call(tokenOf(c), 'POST', `/api/trades/${offer.id}/take`, {})).body.status).toBe('accepted');

    // A team admin can't approve a weekend; the overall admin can.
    await call(adminToken, 'PATCH', `/api/users/${users.find((u: any) => u.email === 's8@x.org').id}`, { adminServiceIds: ['general'] });
    expect((await call(surgeonTokens[7], 'POST', `/api/trades/${offer.id}/approve`, {})).status).toBe(403);
    const pending = (await call(adminToken, 'GET', `/api/trades?periodId=${p.id}&all=1`)).body.find((t: any) => t.id === offer.id);
    expect(pending.canDecide).toBe(true);
    expect(Array.isArray(pending.issues)).toBe(true);
    expect((await call(adminToken, 'POST', `/api/trades/${offer.id}/approve`, {})).body.status).toBe('approved');
    who = await owner();
    expect(who.get(w1)).toBe(c);

    // Swap: c swaps that weekend for someone else's, who declines then accepts a new proposal.
    const w2 = [...who.entries()].find(([id, u]) => id.includes(':weekend:') && id > 'general:weekend:2027-09' && u !== c && u !== a)![0] as string;
    const b = who.get(w2) as string;
    const swap = (await call(tokenOf(c), 'POST', '/api/trades', { shiftId: w1, kind: 'swap', theirShiftId: w2 })).body;
    expect(swap).toMatchObject({ status: 'proposed', to: { id: b } });
    expect((await call(tokenOf(b), 'POST', `/api/trades/${swap.id}/decline`, {})).body.status).toBe('declined');
    const swap2 = (await call(tokenOf(c), 'POST', '/api/trades', { shiftId: w1, kind: 'swap', theirShiftId: w2, note: 'Please?' })).body;
    expect((await call(tokenOf(a), 'POST', `/api/trades/${swap2.id}/accept`, {})).status).toBe(409); // not theirs to accept
    expect((await call(tokenOf(b), 'POST', `/api/trades/${swap2.id}/accept`, {})).body.status).toBe('accepted');
    expect((await call(adminToken, 'POST', `/api/trades/${swap2.id}/approve`, {})).body.status).toBe('approved');
    who = await owner();
    expect([who.get(w1), who.get(w2)]).toEqual([b, c]);

    // Approved trades are in the admin's change log and mark the shifts as changed.
    const log = (await call(adminToken, 'GET', `/api/periods/${p.id}/changes`)).body.filter((e: any) => e.via === 'swap');
    expect(log.map((e: any) => [e.shift.id, e.from.user.id, e.to.user.id])).toEqual([
      [w2, b, c],
      [w1, c, b],
      [w1, a, c],
    ]);
    expect(log[0].note).toBe('Please?');
    expect((await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.changedShiftIds.sort()).toEqual([w1, w2].sort());
  }, 30_000);
});

describe('full scheduling workflow', () => {
  it('collects requests, optimizes, edits, publishes and shares the schedule', async () => {
    const created = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2, holidays: ['2027-09-06'] });
    expect(created.status).toBe(201);
    const periodId = created.body.id;
    expect(created.body.label).toBe('July–December 2027');

    // Draft periods are hidden from surgeons.
    expect((await call(surgeonTokens[0], 'GET', '/api/periods')).body).toEqual([]);
    const req = { periodId, type: 'unavailable', startDate: '2027-08-02', endDate: '2027-08-13', note: 'Vacation' };
    expect((await call(surgeonTokens[0], 'POST', '/api/requests', req)).status).toBe(404);

    await call(adminToken, 'PATCH', `/api/periods/${periodId}`, { status: 'open' });
    const filed = await call(surgeonTokens[0], 'POST', '/api/requests', req);
    expect(filed.status).toBe(201);
    expect(filed.body.status).toBe('pending');
    await call(surgeonTokens[1], 'POST', '/api/requests', {
      periodId,
      type: 'prefer_on',
      startDate: '2027-09-03',
      endDate: '2027-09-07',
      shiftKinds: ['weekend'],
    });
    const bad = await call(surgeonTokens[1], 'POST', '/api/requests', { ...req, startDate: '2028-03-01', endDate: '2028-03-02' });
    expect(bad.status).toBe(400);

    // A surgeon can change their own pending request (here: off from 5 PM on the first day).
    const changed = await call(surgeonTokens[1], 'POST', '/api/requests', { ...req, startDate: '2027-10-01', endDate: '2027-10-03' });
    const edit = { type: 'unavailable', startDate: '2027-10-01', endDate: '2027-10-03', startTime: '17:00', note: 'Away' };
    expect((await call(surgeonTokens[0], 'PUT', `/api/requests/${changed.body.id}`, edit)).status).toBe(404);
    expect((await call(surgeonTokens[1], 'PUT', `/api/requests/${changed.body.id}`, { ...edit, startTime: '5pm' })).status).toBe(400);
    const edited = await call(surgeonTokens[1], 'PUT', `/api/requests/${changed.body.id}`, edit);
    expect(edited.body).toMatchObject({ startTime: '17:00', note: 'Away', status: 'pending' });
    // The admin can change it after deciding, and the decision stays.
    await call(adminToken, 'PATCH', `/api/requests/${changed.body.id}`, { status: 'approved' });
    expect((await call(surgeonTokens[1], 'PUT', `/api/requests/${changed.body.id}`, edit)).status).toBe(409);
    const byAdmin = await call(adminToken, 'PUT', `/api/requests/${changed.body.id}`, { ...edit, startTime: '' });
    expect(byAdmin.body.status).toBe('approved');
    expect(byAdmin.body.startTime).toBeUndefined();
    await call(adminToken, 'DELETE', `/api/requests/${changed.body.id}`);

    // Surgeons only see their own requests; admins see all.
    expect((await call(surgeonTokens[1], 'GET', `/api/requests?periodId=${periodId}`)).body).toHaveLength(1);
    expect((await call(adminToken, 'GET', `/api/requests?periodId=${periodId}&all=1`)).body).toHaveLength(2);
    expect((await call(surgeonTokens[1], 'GET', `/api/requests?periodId=${periodId}&all=1`)).body).toHaveLength(1);

    await call(adminToken, 'PATCH', `/api/requests/${filed.body.id}`, { status: 'approved' });
    await call(adminToken, 'PATCH', `/api/periods/${periodId}`, { status: 'closed' });
    expect((await call(surgeonTokens[2], 'POST', '/api/requests', req)).status).toBe(409);

    // Hand-pick one weekend, then let the optimizer fill the rest around it.
    const sched = await call(adminToken, 'GET', `/api/periods/${periodId}/schedule`);
    const labourDay = sched.body.shifts.find((s: any) => s.id === 'general:weekend:2027-09-03');
    expect(labourDay.end).toBe('2027-09-07T07:00');
    const s8 = sched.body.people.find((p: any) => p.name === 'Surgeon 8');
    await call(adminToken, 'PUT', `/api/periods/${periodId}/assignments/general:weekend:2027-07-02`, { userId: s8.id });

    const opt = await call(adminToken, 'POST', `/api/periods/${periodId}/optimize`, { seed: 4 });
    expect(opt.status).toBe(200);
    expect(opt.body.unassignedShiftIds).toEqual([]);
    expect(opt.body.violations).toEqual([]);
    expect(opt.body.requestOutcomes.every((o: any) => o.honored)).toBe(true);

    const after = await call(adminToken, 'GET', `/api/periods/${periodId}/schedule`);
    expect(after.body.assignments).toHaveLength(after.body.shifts.length);
    expect(after.body.assignments.find((a: any) => a.shiftId === 'general:weekend:2027-07-02')).toMatchObject({
      userId: s8.id,
      locked: true,
    });

    // Not visible to surgeons until published.
    expect((await call(surgeonTokens[0], 'GET', `/api/periods/${periodId}/schedule`)).body.assignments).toEqual([]);
    expect((await call(surgeonTokens[7], 'GET', '/api/me/shifts')).body).toEqual([]);

    await call(adminToken, 'PATCH', `/api/periods/${periodId}`, { status: 'published' });
    const mine = await call(surgeonTokens[7], 'GET', '/api/me/shifts');
    expect(mine.body[0]).toMatchObject({ id: 'general:weekend:2027-07-02', serviceName: 'General', kind: 'weekend' });

    // Published schedules are frozen until unpublished.
    expect((await call(adminToken, 'POST', `/api/periods/${periodId}/optimize`, {})).status).toBe(409);

    const csv = await call(adminToken, 'GET', `/api/periods/${periodId}/export.csv`);
    // Excel-friendly: byte-order mark, readable times, and who's on call.
    const lines = csv.body.split('\r\n');
    expect(lines[0]).toBe('\ufeff"Date","Day","Service","Call","Starts","Ends","Surgeon"');
    expect(lines.filter((l: string) => l.includes('"Weekend"')).every((l: string) => !l.endsWith('"(open)"'))).toBe(true);
    expect(lines.find((l: string) => l.startsWith('"2027-07-02"') && l.includes('"Weekend"'))).toMatch(/"2027-07-02 17:00","2027-07-05 07:00","Surgeon 8"$/);
    const grid = (await call(adminToken, 'GET', `/api/periods/${periodId}/export.csv?layout=grid`)).body.split('\r\n');
    expect(grid[0]).toContain('"General - Weekend"');
    // Saturday shows who has the weekend.
    expect(grid.find((l: string) => l.startsWith('"2027-07-03"'))).toContain('"Surgeon 8"');

    const me = await call(surgeonTokens[7], 'GET', '/api/me');
    const ics = await call(null, 'GET', me.body.calendarPath);
    expect(ics.status).toBe(200);
    expect(ics.body).toContain('BEGIN:VEVENT');
    expect(ics.body).toContain('DTSTART:20270702T170000');
    expect((await call(null, 'GET', '/cal/not-a-token.ics')).status).toBe(404);
  }, 30_000);

  it('reports rule breaks from manual edits', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 1 });
    const { body: sched } = await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`);
    const u = sched.people.find((x: any) => x.name === 'Surgeon 5');
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/general:day:2027-01-04`, { userId: u.id });
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/general:night:2027-01-04`, { userId: u.id });
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/hand:day:2027-01-05`, { userId: u.id });
    const report = await call(adminToken, 'GET', `/api/periods/${p.id}/report`);
    const types = new Set(report.body.violations.map((v: any) => v.type));
    expect(types).toEqual(new Set(['rest', 'ineligible', 'unassigned']));
  });
});

describe('schedule options and the calendar year', () => {
  it('offers three different schedules and saves only the one picked', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 1 });
    const res = await call(adminToken, 'POST', `/api/periods/${p.id}/optimize/options`, { kinds: ['weekend'] });
    expect(res.status).toBe(200);
    const { options } = res.body;
    expect(options).toHaveLength(3);
    expect(options[0].cost).toBeLessThanOrEqual(options[1].cost);
    expect(options[1].changedFromBest).toBeGreaterThan(0);
    expect(options[0].weekends.minGapWeeks).toBeGreaterThanOrEqual(4);
    expect(options[0].requests).toEqual({ honored: 0, total: 0 });
    // Nothing saved yet.
    expect((await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.assignments).toEqual([]);

    const pick = options[1];
    const applied = await call(adminToken, 'POST', `/api/periods/${p.id}/optimize/apply`, { kinds: ['weekend'], assignments: pick.assignments });
    expect(applied.status).toBe(200);
    expect(applied.body.unassignedShiftIds).toEqual([]);
    const sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const who = new Map(sched.assignments.map((a: any) => [a.shiftId, a.userId]));
    expect(pick.assignments.every((a: any) => who.get(a.shiftId) === a.userId)).toBe(true);
    // Only weekends were in scope.
    expect(sched.assignments.every((a: any) => a.shiftId.includes(':weekend:'))).toBe(true);
  }, 60_000);

  it('carries January–June imbalance into July–December', async () => {
    const { body: h1 } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 1 });
    const { body: h2 } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    const sched = (await call(adminToken, 'GET', `/api/periods/${h1.id}/schedule`)).body;
    const s1 = sched.people.find((x: any) => x.name === 'Surgeon 1').id;
    // Surgeon 1 takes the first six weekends of the year by hand.
    for (const s of sched.shifts.filter((x: any) => x.kind === 'weekend').slice(0, 12).filter((_: any, i: number) => i % 2 === 0)) {
      await call(adminToken, 'PUT', `/api/periods/${h1.id}/assignments/${s.id}`, { userId: s1 });
    }
    const rep = (await call(adminToken, 'GET', `/api/periods/${h2.id}/report`)).body;
    expect(rep.carry[s1].weekend).toBeGreaterThan(2);
    const st = rep.stats.find((x: any) => x.userId === s1);
    const other = rep.stats.find((x: any) => x.userId !== s1);
    expect(st.targets.weekend).toBeLessThan(other.targets.weekend);
  }, 30_000);
});

describe('occasional cover', () => {
  it('keeps hand-picked occasional cover and never schedules them otherwise', async () => {
    const { body: occ } = await call(adminToken, 'POST', '/api/users', {
      email: 'locum@x.org',
      name: 'Occasional Olive',
      password: 'password123',
      occasionalServiceIds: ['general'],
    });
    expect(occ).toMatchObject({ occasional: true, serviceIds: [], occasionalServiceIds: ['general'] });
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    const mine = 'general:weekend:2027-07-09';
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/${mine}`, { userId: occ.id, locked: false });

    const opt = await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 2, kinds: ['weekend'] });
    expect(opt.body.unassignedShiftIds).toEqual([]);
    const sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const theirs = sched.assignments.filter((a: any) => a.userId === occ.id).map((a: any) => a.shiftId);
    expect(theirs).toEqual([mine]);
    // No fair share for them.
    expect(opt.body.stats.find((s: any) => s.userId === occ.id).targets.weekend).toBe(0);

    // Options show the whole schedule with them in it; clearing leaves them too.
    const { options } = (await call(adminToken, 'POST', `/api/periods/${p.id}/optimize/options`, { kinds: ['weekend'], count: 2 })).body;
    expect(options[0].preview.find((a: any) => a.shiftId === mine).userId).toBe(occ.id);
    expect(options[0].preview.length).toBeGreaterThanOrEqual(options[0].assignments.length);
    await call(adminToken, 'POST', `/api/periods/${p.id}/assignments/clear`, { kinds: ['weekend'] });
    const after = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(after.assignments.map((a: any) => a.shiftId)).toEqual([mine]);
  }, 60_000);

  it('schedules a surgeon in their own services and only by hand in their occasional ones', async () => {
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    // Surgeon 5 covers General; make Hand occasional for them.
    const s5 = users.find((u: any) => u.email === 's5@x.org');
    expect(s5.serviceIds).toEqual(['general']);
    const patched = (await call(adminToken, 'PATCH', `/api/users/${s5.id}`, { occasionalServiceIds: ['hand', 'general'] })).body;
    // A service is one or the other: General stays theirs.
    expect(patched).toMatchObject({ serviceIds: ['general'], occasionalServiceIds: ['hand'], occasional: false });

    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    const handDay = 'hand:day:2027-07-07';
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/${handDay}`, { userId: s5.id, locked: false });
    const opt = await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 2 });
    expect(opt.body.violations.filter((v: any) => v.type === 'ineligible')).toEqual([]);
    const sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const theirs = sched.assignments.filter((a: any) => a.userId === s5.id).map((a: any) => a.shiftId);
    // Still scheduled in General with a fair share there; in Hand only the shift put on by hand.
    expect(theirs.filter((id: string) => id.startsWith('hand:'))).toEqual([handDay]);
    expect(theirs.filter((id: string) => id.startsWith('general:')).length).toBeGreaterThan(5);
    expect(opt.body.stats.find((x: any) => x.userId === s5.id).targets.weekend).toBeGreaterThan(0);
    // Clearing Hand's weekdays leaves the occasional shift.
    await call(adminToken, 'POST', `/api/periods/${p.id}/assignments/clear`, { serviceIds: ['hand'], kinds: ['day', 'night'] });
    const after = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(after.assignments.filter((a: any) => a.shiftId.startsWith('hand:')).map((a: any) => a.shiftId)).toEqual([handDay]);
  }, 60_000);
});

describe('sending services for review separately', () => {
  it('sends, approves and publishes one service at a time', async () => {
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const id = (email: string) => users.find((u: any) => u.email === email).id;
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 3 });
    const [s1, s5] = [surgeonTokens[0], surgeonTokens[4]];

    // Hand goes out on its own: Surgeon 1 (Hand + General) sees Hand only; Surgeon 5 (General only) sees nothing.
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/services/hand/review`)).body.reviewServiceIds).toEqual(['hand']);
    const seen = (await call(s1, 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(new Set(seen.shifts.map((x: any) => x.serviceId))).toEqual(new Set(['hand']));
    expect((await call(s5, 'GET', '/api/me/shifts')).body).toEqual([]);
    const mine = (await call(s1, 'GET', '/api/me/shifts')).body;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((x: any) => x.serviceId === 'hand' && x.proposed)).toBe(true);

    // Flags only on Hand.
    const handShift = seen.assignments.find((a: any) => a.userId === id('s1@x.org')).shiftId;
    expect((await call(s1, 'POST', '/api/flags', { shiftId: handShift, note: 'Hmm' })).status).toBe(201);
    const generalShift = 'general:day:2027-07-06';
    expect((await call(s1, 'POST', '/api/flags', { shiftId: generalShift, note: 'Hmm' })).status).toBe(409);

    // Surgeon 1 approves Hand; General isn't covered until it goes out.
    await call(s1, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'surgeon' });
    let so = (await call(adminToken, 'GET', `/api/periods/${p.id}/signoff`)).body;
    const svc = (sid: string) => so.services.find((x: any) => x.id === sid);
    const s1In = (sid: string) => svc(sid).surgeons.find((u: any) => u.id === id('s1@x.org')).approval;
    expect(svc('hand').review).toMatchObject({ whole: false });
    expect(svc('general')).toMatchObject({ review: null, canSendForReview: true });
    expect(s1In('hand')).toMatchObject({ current: true });
    expect(s1In('general')).toBeNull();

    // General goes out later: Surgeon 1 needs to approve again for General, Hand stays approved.
    await call(adminToken, 'POST', `/api/periods/${p.id}/services/general/review`);
    so = (await call(adminToken, 'GET', `/api/periods/${p.id}/signoff`)).body;
    expect(s1In('hand')).toMatchObject({ current: true });
    expect(s1In('general')).toBeNull();
    expect((await call(s1, 'GET', '/api/me/approvals')).body[0].current).toBe(false);
    await call(s1, 'POST', `/api/periods/${p.id}/approvals`, { kind: 'surgeon' });
    expect((await call(s1, 'GET', '/api/me/approvals')).body[0].current).toBe(true);

    // Withdraw Hand; publish General on its own.
    await call(adminToken, 'POST', `/api/periods/${p.id}/services/hand/withdraw-review`);
    expect((await call(s1, 'POST', '/api/flags', { shiftId: handShift, note: 'Again' })).status).toBe(409);
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/services/general/publish`)).body.publishedServiceIds).toEqual(['general']);

    // Send all, then withdraw one: the rest stay out on their own.
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'review' });
    const back = (await call(adminToken, 'POST', `/api/periods/${p.id}/services/hand/withdraw-review`)).body;
    expect(back.status).toBe('closed');
    expect(back.reviewServiceIds).not.toContain('hand');
  }, 30_000);
});

describe('deleting a service', () => {
  it('deletes a service with only empty shifts, asks first when people are on it, refuses when published', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    // Empty slots only: deletes straight away.
    expect((await call(adminToken, 'DELETE', '/api/services/hand')).status).toBe(200);
    let sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    expect(sched.shifts.some((s: any) => s.serviceId === 'hand')).toBe(false);

    const { body: v } = await call(adminToken, 'POST', '/api/services', { name: 'Vascular', coversWeekdayDay: true, coversWeekdayNight: false, coversWeekend: false });
    const users = (await call(adminToken, 'GET', '/api/users')).body;
    const s1 = users.find((u: any) => u.email === 's1@x.org');
    await call(adminToken, 'PATCH', `/api/users/${s1.id}`, { serviceIds: [...s1.serviceIds, v.id] });
    sched = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    const shift = sched.shifts.find((s: any) => s.serviceId === v.id);
    await call(adminToken, 'PUT', `/api/periods/${p.id}/assignments/${shift.id}`, { userId: s1.id });
    const first = await call(adminToken, 'DELETE', `/api/services/${v.id}`);
    expect(first.status).toBe(409);
    expect(first.body.error).toMatch(/^1 Vascular shift has someone on it \(July–December 2027\)/);

    // Published: refused even with force.
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });
    expect((await call(adminToken, 'DELETE', `/api/services/${v.id}?force=1`)).body.error).toMatch(/published schedule/);
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' });
    expect((await call(adminToken, 'DELETE', `/api/services/${v.id}?force=1`)).status).toBe(200);
  }, 30_000);
});

describe('deleting a schedule', () => {
  it('deletes any schedule; a published one needs force; only the admin', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2027, half: 2 });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'open' });
    await call(surgeonTokens[0], 'POST', '/api/requests', { periodId: p.id, type: 'unavailable', startDate: '2027-08-02', endDate: '2027-08-03' });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1, kinds: ['weekend'] });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'published' });

    expect((await call(surgeonTokens[0], 'DELETE', `/api/periods/${p.id}?force=1`)).status).toBe(403);
    expect((await call(adminToken, 'DELETE', `/api/periods/${p.id}`)).status).toBe(409);
    expect((await call(adminToken, 'DELETE', `/api/periods/${p.id}?force=1`)).status).toBe(200);
    expect((await call(adminToken, 'GET', '/api/periods')).body).toEqual([]);
    expect((await call(surgeonTokens[0], 'GET', '/api/me/shifts')).body).toEqual([]);
    expect((await call(adminToken, 'GET', `/api/requests?periodId=${p.id}&all=1`)).body).toEqual([]);
  }, 30_000);
});

describe('releasing part of a schedule', () => {
  it('splits January–June at May 1 so January–April can be published on its own', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2028, half: 1 });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'open' });
    // One request before the split, one across it.
    await call(surgeonTokens[0], 'POST', '/api/requests', { periodId: p.id, type: 'unavailable', startDate: '2028-02-07', endDate: '2028-02-09' });
    await call(surgeonTokens[1], 'POST', '/api/requests', { periodId: p.id, type: 'prefer_off', startDate: '2028-04-28', endDate: '2028-05-02' });
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'closed' });
    await call(adminToken, 'POST', `/api/periods/${p.id}/optimize`, { seed: 1 });
    const before = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body;
    await call(adminToken, 'PATCH', `/api/periods/${p.id}`, { status: 'review' });
    expect((await call(surgeonTokens[2], 'POST', `/api/periods/${p.id}/approvals`, { kind: 'surgeon' })).status).toBe(201);

    expect((await call(surgeonTokens[0], 'POST', `/api/periods/${p.id}/split`, { date: '2028-05-01' })).status).toBe(403);
    expect((await call(adminToken, 'POST', `/api/periods/${p.id}/split`, { date: '2028-01-01' })).status).toBe(400);
    const split = await call(adminToken, 'POST', `/api/periods/${p.id}/split`, { date: '2028-05-01' });
    expect(split.status).toBe(200);
    const { first, second } = split.body;
    expect([first.label, second.label]).toEqual(['January–April 2028', 'May–June 2028']);
    expect([first.endDate, second.startDate, second.status]).toEqual(['2028-04-30', '2028-05-01', 'review']);

    // Every shift and who's on it, each in the part it starts in.
    const a = (await call(adminToken, 'GET', `/api/periods/${first.id}/schedule`)).body;
    const b = (await call(adminToken, 'GET', `/api/periods/${second.id}/schedule`)).body;
    expect(a.shifts.every((s: any) => s.date < '2028-05-01')).toBe(true);
    expect(b.shifts.every((s: any) => s.date >= '2028-05-01')).toBe(true);
    expect(a.shifts.length + b.shifts.length).toBe(before.shifts.length);
    expect(a.assignments.length + b.assignments.length).toBe(before.assignments.length);
    // The request across the split is in both; the other stays with January–April.
    const reqs = async (id: string) => (await call(adminToken, 'GET', `/api/requests?periodId=${id}&all=1`)).body.map((r: any) => r.startDate);
    expect((await reqs(first.id)).sort()).toEqual(['2028-02-07', '2028-04-28']);
    expect(await reqs(second.id)).toEqual(['2028-04-28']);
    // The approval stays current in both parts.
    const approvals = (await call(surgeonTokens[2], 'GET', '/api/me/approvals')).body;
    expect(approvals.map((x: any) => [x.periodId, x.current]).sort()).toEqual([[first.id, true], [second.id, true]].sort());

    // Publish January–April only: surgeons see it as final, May–June still proposed.
    await call(adminToken, 'PATCH', `/api/periods/${first.id}`, { status: 'published' });
    const mine = (await call(surgeonTokens[2], 'GET', '/api/me/shifts')).body;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((s: any) => s.proposed === s.date >= '2028-05-01')).toBe(true);
    // Fairness for May–June counts January–April as earlier in the year.
    expect((await call(adminToken, 'GET', `/api/periods/${second.id}/report`)).body.carry).toBeTruthy();
  }, 30_000);

  it('uses a weekend service’s own hours', async () => {
    const { body: p } = await call(adminToken, 'POST', '/api/periods', { year: 2028, half: 1 });
    expect((await call(adminToken, 'PATCH', '/api/services/general', { weekendStart: '6pm' })).status).toBe(400);
    await call(adminToken, 'PATCH', '/api/services/general', { weekendStart: '18:00', weekendEnd: '06:00' });
    const shifts = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.shifts;
    const fri = shifts.find((s: any) => s.id === 'general:weekend:2028-01-07');
    expect([fri.start, fri.end]).toEqual(['2028-01-07T18:00', '2028-01-10T06:00']);
    // Back to the usual 5pm–7am.
    await call(adminToken, 'PATCH', '/api/services/general', { weekendStart: '', weekendEnd: '' });
    const again = (await call(adminToken, 'GET', `/api/periods/${p.id}/schedule`)).body.shifts.find((s: any) => s.id === 'general:weekend:2028-01-07');
    expect([again.start, again.end]).toEqual(['2028-01-07T17:00', '2028-01-10T07:00']);
  });
});
