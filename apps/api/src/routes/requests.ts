import { randomUUID } from 'node:crypto';
import { addDays } from '@call-planner/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db';
import { canView, dateStr, httpError, me, parse, requireAdmin } from '../http';
import { getPeriod, getRequest, listRequests } from '../repo';

const fields = {
  type: z.enum(['unavailable', 'prefer_off', 'prefer_on']),
  startDate: dateStr,
  endDate: dateStr,
  shiftKinds: z.array(z.enum(['day', 'night', 'weekend'])).default([]),
  /** Starts at this time on the first day ("17:00" = from 5 PM); empty = the whole day. */
  startTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:MM')
    .or(z.literal(''))
    .default(''),
  note: z.string().max(500).default(''),
};
const datesInOrder = (r: { startDate: string; endDate: string }) => r.startDate <= r.endDate;
const orderError = { message: 'End date must be on or after start date', path: ['endDate'] };

const requestBody = z
  .object({
    periodId: z.string(),
    ...fields,
    /** Admins may file a request on someone's behalf. */
    userId: z.string().optional(),
  })
  .refine(datesInOrder, orderError);
const editBody = z.object(fields).refine(datesInOrder, orderError);

export function requestRoutes(app: FastifyInstance, db: Db) {
  const today = () => new Date().toISOString().slice(0, 10);

  const assertOpenFor = (periodId: string, isAdmin: boolean) => {
    const p = getPeriod(db, periodId);
    if (!p || (p.status === 'draft' && !isAdmin)) throw httpError(404, 'Schedule period not found');
    if (isAdmin) return p;
    if (p.status !== 'open') throw httpError(409, 'Requests are closed for this period');
    if (p.requestDeadline && today() > p.requestDeadline) throw httpError(409, 'The request deadline has passed');
    return p;
  };

  // Allow a request to run into the first weekend of the next period.
  const checkDates = (p: { startDate: string; endDate: string; label: string }, body: { startDate: string; endDate: string }) => {
    if (body.endDate < p.startDate || body.startDate > addDays(p.endDate, 3)) {
      throw httpError(400, `Dates must fall within ${p.label}`);
    }
  };

  app.get('/api/requests', async (req) => {
    const q = parse(z.object({ periodId: z.string().optional(), all: z.enum(['1']).optional() }), req.query);
    const user = me(req);
    // Your own requests by default (the app); schedulers, including team
    // admins (read-only), can ask for everyone's with ?all=1.
    const everyone = q.all === '1' && canView(user);
    return listRequests(db, { periodId: q.periodId, userId: everyone ? undefined : user.id });
  });

  app.post('/api/requests', async (req, reply) => {
    const user = me(req);
    const isAdmin = user.role === 'admin';
    if (user.role === 'viewer') throw httpError(403, 'View-only accounts can’t send requests');
    const body = parse(requestBody, req.body);
    const p = assertOpenFor(body.periodId, isAdmin);
    checkDates(p, body);
    const userId = isAdmin && body.userId ? body.userId : user.id;
    const id = randomUUID();
    const now = new Date().toISOString();
    // Every request starts pending, including ones the admin adds for a
    // surgeon: they're approved or denied with the rest, after reviewing coverage.
    const status = 'pending';
    db.prepare(
      `INSERT INTO requests (id, period_id, user_id, type, start_date, end_date, shift_kinds, start_time, note, status, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      p.id,
      userId,
      body.type,
      body.startDate,
      body.endDate,
      body.shiftKinds.join(','),
      body.startTime,
      body.note,
      status,
      now,
      null, // decided when approved or denied
    );
    reply.code(201);
    return getRequest(db, id);
  });

  app.patch<{ Params: { id: string } }>('/api/requests/:id', async (req) => {
    requireAdmin(req);
    const r = getRequest(db, req.params.id);
    if (!r) throw httpError(404, 'Request not found');
    const body = parse(
      z.object({ status: z.enum(['pending', 'approved', 'denied']), adminNote: z.string().max(500).optional() }),
      req.body,
    );
    db.prepare('UPDATE requests SET status = ?, admin_note = COALESCE(?, admin_note), decided_at = ? WHERE id = ?').run(
      body.status,
      body.adminNote ?? null,
      body.status === 'pending' ? null : new Date().toISOString(),
      r.id,
    );
    return getRequest(db, r.id);
  });

  /**
   * Change a request's type, dates, start time, shift kinds or note. The admin
   * can edit any request and its status stays as it was; a surgeon can edit
   * their own while it's pending and requests are open.
   */
  app.put<{ Params: { id: string } }>('/api/requests/:id', async (req) => {
    const user = me(req);
    const r = getRequest(db, req.params.id);
    if (!r || (user.role !== 'admin' && r.userId !== user.id)) throw httpError(404, 'Request not found');
    const isAdmin = user.role === 'admin';
    if (!isAdmin && r.status !== 'pending') throw httpError(409, 'Only pending requests can be changed');
    const p = assertOpenFor(r.periodId, isAdmin);
    const body = parse(editBody, req.body);
    checkDates(p, body);
    db.prepare(
      'UPDATE requests SET type = ?, start_date = ?, end_date = ?, shift_kinds = ?, start_time = ?, note = ? WHERE id = ?',
    ).run(body.type, body.startDate, body.endDate, body.shiftKinds.join(','), body.startTime, body.note, r.id);
    return getRequest(db, r.id);
  });

  app.delete<{ Params: { id: string } }>('/api/requests/:id', async (req) => {
    const user = me(req);
    const r = getRequest(db, req.params.id);
    if (!r || (user.role !== 'admin' && r.userId !== user.id)) throw httpError(404, 'Request not found');
    if (user.role !== 'admin') {
      if (r.status !== 'pending') throw httpError(409, 'Only pending requests can be withdrawn');
      assertOpenFor(r.periodId, false);
    }
    db.prepare('DELETE FROM requests WHERE id = ?').run(r.id);
    return { ok: true };
  });
}
