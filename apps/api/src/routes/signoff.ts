import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { logStatus, snapshotOnPublish } from '../changelog';
import type { Db } from '../db';
import { canEditService, canView, httpError, me, parse } from '../http';
import { anyInReview, getPeriod, inReview, isLive, isVisible, listServices, listUsers, type Period, type User } from '../repo';

export interface ApprovalRow {
  period_id: string;
  kind: 'surgeon' | 'service';
  subject: string;
  approved_by: string | null;
  fingerprint: string;
  note: string;
  created_at: string;
}

const hash = (parts: string[]) => createHash('sha1').update(parts.join('\n')).digest('hex');

/** Older approvals: one fingerprint of every shift they're on in this period. */
export const legacyPrintOf = (db: Db, periodId: string, userId: string) =>
  hash(
    (
      db
        .prepare('SELECT s.id FROM assignments a JOIN shifts s ON s.id = a.shift_id WHERE s.period_id = ? AND a.user_id = ? ORDER BY s.id')
        .all(periodId, userId) as { id: string }[]
    ).map((r) => r.id),
  );
/**
 * What a surgeon's approval covers, per service they can see (out for
 * review or published): the shifts they're on in it. Services are sent for
 * review at different times, so each is approved (and goes stale) on its own.
 */
export const surgeonPrintsOf = (db: Db, p: Period, userId: string): Record<string, string> => {
  const user = listUsers(db).find((u) => u.id === userId);
  const rows = db
    .prepare('SELECT s.id, s.service_id FROM assignments a JOIN shifts s ON s.id = a.shift_id WHERE s.period_id = ? AND a.user_id = ? ORDER BY s.id')
    .all(p.id, userId) as { id: string; service_id: string }[];
  const ids = new Set([...(user?.serviceIds ?? []), ...rows.map((r) => r.service_id)]);
  const out: Record<string, string> = {};
  for (const sid of ids) {
    if (!isVisible(p, sid)) continue;
    out[sid] = hash(rows.filter((r) => r.service_id === sid).map((r) => r.id));
  }
  return out;
};
/** Is this approval still good for one service (or, with no service, for everything they can see)? */
export const approvedForOf = (db: Db, p: Period, row: ApprovalRow, current: Record<string, string>, serviceId?: string) => {
  if (!row.fingerprint.startsWith('{')) return row.fingerprint === legacyPrintOf(db, p.id, row.subject);
  const stored = JSON.parse(row.fingerprint) as Record<string, string>;
  const keys = serviceId ? [serviceId] : Object.keys(current);
  return keys.every((k) => stored[k] !== undefined && stored[k] === current[k]);
};
/** Did this approval cover the service at all (it was out for review then)? */
const covered = (row: ApprovalRow, serviceId: string) =>
  !row.fingerprint.startsWith('{') || (JSON.parse(row.fingerprint) as Record<string, string>)[serviceId] !== undefined;
/** What a service approval covers: who's on each of the service's shifts. */
export const servicePrintOf = (db: Db, periodId: string, serviceId: string) =>
  hash(
    (
      db
        .prepare(
          `SELECT s.id, COALESCE(a.user_id, '') AS u, COALESCE(s.covered_by, '') AS c FROM shifts s
           LEFT JOIN assignments a ON a.shift_id = s.id WHERE s.period_id = ? AND s.service_id = ? ORDER BY s.id`,
        )
        .all(periodId, serviceId) as { id: string; u: string; c: string }[]
    ).map((r) => `${r.id}=${r.u}|${r.c}`),
  );

/**
 * Per-service publishing and sign-offs.
 *
 * - A service's part of the schedule can be published on its own (team
 *   schedulers for their weekday teams; the overall admin for anything,
 *   including the weekend service). It's then final for surgeons, and
 *   re-optimizing leaves it alone.
 * - Surgeons approve their own schedule; service schedulers approve their
 *   service's. Each approval remembers what it approved, so a later change
 *   shows as "changed since approved".
 * - The overall admin (and view-only accounts) see every service and surgeon;
 *   a team scheduler sees their own services and the surgeons in them.
 */
export function signoffRoutes(app: FastifyInstance, db: Db) {
  const legacyPrint = (periodId: string, userId: string) => legacyPrintOf(db, periodId, userId);
  const surgeonPrints = (p: Period, userId: string) => surgeonPrintsOf(db, p, userId);
  const approvedFor = (p: Period, row: ApprovalRow, current: Record<string, string>, serviceId?: string) =>
    approvedForOf(db, p, row, current, serviceId);
  const servicePrint = (periodId: string, serviceId: string) => servicePrintOf(db, periodId, serviceId);

  const approval = (periodId: string, kind: 'surgeon' | 'service', subject: string) =>
    db.prepare('SELECT * FROM approvals WHERE period_id = ? AND kind = ? AND subject = ?').get(periodId, kind, subject) as ApprovalRow | undefined;

  const period = (req: FastifyRequest<{ Params: { id: string } }>) => {
    const p = getPeriod(db, req.params.id);
    if (!p || (p.status === 'draft' && !canView(me(req)))) throw httpError(404, 'Schedule period not found');
    return p;
  };

  /** Surgeons can sign off once they can see some of their schedule. */
  const surgeonCanSee = (p: Period) => p.status === 'published' || anyInReview(p) || p.publishedServiceIds.length > 0;
  /** Schedulers sign off and publish once the schedule is being built. */
  const building = (p: Period) => p.status === 'closed' || p.status === 'review';

  app.get<{ Params: { id: string } }>('/api/periods/:id/signoff', async (req) => {
    const user = me(req);
    const p = period(req);
    const seeAll = user.role === 'admin';
    if (!seeAll && !user.adminServiceIds.length) throw httpError(403, 'Not allowed');
    const names = new Map(listUsers(db).map((u) => [u.id, u.name]));
    // Occasional cover only needs to approve when they're actually on this schedule.
    const onSchedule = new Set(
      (db.prepare('SELECT DISTINCT a.user_id FROM assignments a JOIN shifts s ON s.id = a.shift_id WHERE s.period_id = ?').all(p.id) as {
        user_id: string;
      }[]).map((r) => r.user_id),
    );
    const surgeons = listUsers(db).filter((u) => u.active && u.takesCall && (!u.occasional || onSchedule.has(u.id)));
    const published = new Map(
      (db.prepare('SELECT * FROM published_services WHERE period_id = ?').all(p.id) as { service_id: string; published_at: string; published_by: string | null }[]).map(
        (r) => [r.service_id, r],
      ),
    );
    const services = listServices(db).filter(
      (s) => (seeAll || user.adminServiceIds.includes(s.id)) && db.prepare('SELECT 1 FROM shifts WHERE period_id = ? AND service_id = ? LIMIT 1').get(p.id, s.id),
    );
    const prints = new Map<string, Record<string, string>>();
    const printsOf = (id: string) => prints.get(id) ?? (prints.set(id, surgeonPrints(p, id)), prints.get(id)!);
    /** A surgeon's approval of one service: none until it covered that service. */
    const surgeonApproval = (id: string, serviceId: string) => {
      const a = approval(p.id, 'surgeon', id);
      if (!a || !covered(a, serviceId)) return null;
      return { at: a.created_at, note: a.note, current: approvedFor(p, a, printsOf(id), serviceId) };
    };
    const sent = new Map(
      (db.prepare('SELECT * FROM review_services WHERE period_id = ?').all(p.id) as { service_id: string; sent_at: string; sent_by: string | null }[]).map(
        (r) => [r.service_id, r],
      ),
    );
    return {
      status: p.status,
      services: services.map((s) => {
        const a = approval(p.id, 'service', s.id);
        const pub = published.get(s.id);
        const mayEdit = canEditService(user, s.id);
        return {
          id: s.id,
          name: s.name,
          color: s.color,
          coversWeekend: s.coversWeekend,
          published:
            p.status === 'published'
              ? { at: p.publishedAt, by: null, whole: true }
              : pub
                ? { at: pub.published_at, by: pub.published_by ? { id: pub.published_by, name: names.get(pub.published_by) ?? '' } : null, whole: false }
                : null,
          canPublish: mayEdit && building(p),
          // Out for review: with the whole schedule, or sent on its own.
          review: inReview(p, s.id)
            ? p.status === 'review'
              ? { whole: true, at: null, by: null }
              : {
                  whole: false,
                  at: sent.get(s.id)?.sent_at ?? null,
                  by: sent.get(s.id)?.sent_by ? { id: sent.get(s.id)!.sent_by!, name: names.get(sent.get(s.id)!.sent_by!) ?? '' } : null,
                }
            : null,
          canSendForReview: mayEdit && p.status === 'closed' && !isLive(p, s.id),
          approval: a
            ? {
                at: a.created_at,
                note: a.note,
                by: a.approved_by ? { id: a.approved_by, name: names.get(a.approved_by) ?? '' } : null,
                current: a.fingerprint === servicePrint(p.id, s.id),
              }
            : null,
          canApprove: mayEdit && (building(p) || p.status === 'published'),
          surgeons: surgeons
            .filter((u) => u.serviceIds.includes(s.id))
            .map((u) => ({ id: u.id, name: u.name, approval: surgeonApproval(u.id, s.id) })),
        };
      }),
    };
  });

  /** Send one service's part out for review on its own: its surgeons see it as proposed, and can flag and approve. */
  app.post<{ Params: { id: string; serviceId: string } }>('/api/periods/:id/services/:serviceId/review', async (req) => {
    const user = me(req);
    const p = period(req);
    if (!canEditService(user, req.params.serviceId)) throw httpError(403, 'You can only send your own team’s schedule');
    if (p.status === 'review') throw httpError(409, 'The whole schedule is already out for review');
    if (p.status !== 'closed') throw httpError(409, p.status === 'published' ? 'The whole schedule is already published' : 'Close requests before sending for review');
    if (isLive(p, req.params.serviceId)) throw httpError(409, 'Already published');
    if (!db.prepare('SELECT 1 FROM assignments a JOIN shifts s ON s.id = a.shift_id WHERE s.period_id = ? AND s.service_id = ? LIMIT 1').get(p.id, req.params.serviceId)) {
      throw httpError(409, 'Build this service’s schedule first');
    }
    const r = db
      .prepare('INSERT OR IGNORE INTO review_services (period_id, service_id, sent_at, sent_by) VALUES (?, ?, ?, ?)')
      .run(p.id, req.params.serviceId, new Date().toISOString(), user.id);
    if (r.changes) logStatus(db, p.id, user.id, 'review', req.params.serviceId);
    return getPeriod(db, p.id);
  });

  /**
   * Take one service back from review. If the whole schedule was out, the
   * other services stay out (each now sent on its own).
   */
  app.post<{ Params: { id: string; serviceId: string } }>('/api/periods/:id/services/:serviceId/withdraw-review', async (req) => {
    const user = me(req);
    const p = period(req);
    if (!canEditService(user, req.params.serviceId)) throw httpError(403, 'You can only withdraw your own team’s schedule');
    if (!inReview(p, req.params.serviceId)) throw httpError(409, 'This service isn’t out for review');
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      if (p.status === 'review') {
        const ins = db.prepare('INSERT OR IGNORE INTO review_services (period_id, service_id, sent_at, sent_by) VALUES (?, ?, ?, ?)');
        for (const s of listServices(db)) if (s.id !== req.params.serviceId && !isLive(p, s.id)) ins.run(p.id, s.id, now, user.id);
        db.prepare("UPDATE periods SET status = 'closed' WHERE id = ?").run(p.id);
      }
      db.prepare('DELETE FROM review_services WHERE period_id = ? AND service_id = ?').run(p.id, req.params.serviceId);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    logStatus(db, p.id, user.id, 'closed', req.params.serviceId);
    return getPeriod(db, p.id);
  });

  /** Publish one service's part of the schedule ahead of the rest. */
  app.post<{ Params: { id: string; serviceId: string } }>('/api/periods/:id/services/:serviceId/publish', async (req) => {
    const user = me(req);
    const p = period(req);
    if (!canEditService(user, req.params.serviceId)) throw httpError(403, 'You can only publish your own team’s schedule');
    if (!building(p)) throw httpError(409, p.status === 'published' ? 'The whole schedule is already published' : 'Close requests before publishing');
    if (!db.prepare('SELECT 1 FROM shifts WHERE period_id = ? AND service_id = ? LIMIT 1').get(p.id, req.params.serviceId)) {
      throw httpError(404, 'This service has no shifts in this schedule');
    }
    if (isLive(p, req.params.serviceId)) throw httpError(409, 'Already published');
    db.prepare('INSERT INTO published_services (period_id, service_id, published_at, published_by) VALUES (?, ?, ?, ?)').run(
      p.id,
      req.params.serviceId,
      new Date().toISOString(),
      user.id,
    );
    logStatus(db, p.id, user.id, 'published', req.params.serviceId);
    // Logs anything changed since this service was last published.
    snapshotOnPublish(db, p.id, user.id, [req.params.serviceId]);
    return getPeriod(db, p.id);
  });

  app.post<{ Params: { id: string; serviceId: string } }>('/api/periods/:id/services/:serviceId/unpublish', async (req) => {
    const user = me(req);
    const p = period(req);
    if (!canEditService(user, req.params.serviceId)) throw httpError(403, 'You can only unpublish your own team’s schedule');
    if (p.status === 'published') throw httpError(409, 'The whole schedule is published; unpublish it on the Overview tab');
    const r = db.prepare('DELETE FROM published_services WHERE period_id = ? AND service_id = ?').run(p.id, req.params.serviceId);
    if (r.changes) logStatus(db, p.id, user.id, 'closed', req.params.serviceId);
    return getPeriod(db, p.id);
  });

  const approvalBody = z.object({ kind: z.enum(['surgeon', 'service']), serviceId: z.string().optional(), note: z.string().trim().max(1000).default('') });

  /** Who may sign off what: surgeons their own schedule, schedulers their service. */
  const subjectFor = (user: User, p: Period, body: z.infer<typeof approvalBody>) => {
    if (body.kind === 'surgeon') {
      if (!user.takesCall || user.role === 'viewer') throw httpError(403, 'Only surgeons who take call approve their own schedule');
      if (!surgeonCanSee(p)) throw httpError(409, 'This schedule isn’t out for review yet');
      return { subject: user.id, print: JSON.stringify(surgeonPrints(p, user.id)) };
    }
    if (!body.serviceId) throw httpError(400, 'serviceId: required');
    if (!canEditService(user, body.serviceId)) throw httpError(403, 'You can only approve your own team’s schedule');
    if (!building(p) && p.status !== 'published') throw httpError(409, 'Close requests before approving');
    return { subject: body.serviceId, print: servicePrint(p.id, body.serviceId) };
  };

  app.post<{ Params: { id: string } }>('/api/periods/:id/approvals', async (req, reply) => {
    const user = me(req);
    const p = period(req);
    const body = parse(approvalBody, req.body);
    const { subject, print } = subjectFor(user, p, body);
    // Approving again replaces the earlier approval (e.g. after changes).
    db.prepare(
      `INSERT INTO approvals (period_id, kind, subject, approved_by, fingerprint, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (period_id, kind, subject) DO UPDATE SET approved_by = excluded.approved_by, fingerprint = excluded.fingerprint,
         note = excluded.note, created_at = excluded.created_at`,
    ).run(p.id, body.kind, subject, user.id, print, body.note, new Date().toISOString());
    reply.code(201);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/periods/:id/approvals/withdraw', async (req) => {
    const user = me(req);
    const p = period(req);
    const body = parse(approvalBody, req.body);
    // A surgeon's approval is final; they approve again if their shifts change.
    if (body.kind === 'surgeon') throw httpError(409, 'Once you’ve approved your schedule it can’t be withdrawn');
    const { subject } = subjectFor(user, p, body);
    db.prepare('DELETE FROM approvals WHERE period_id = ? AND kind = ? AND subject = ?').run(p.id, body.kind, subject);
    return { ok: true };
  });

  /**
   * Ask surgeons to review and approve again (e.g. after sending out a revised
   * schedule): clears their approvals so the approve card comes back in the
   * app. One surgeon, everyone in a service, or everyone. The overall admin
   * can reset anyone; a team scheduler, surgeons in their own services.
   */
  app.post<{ Params: { id: string } }>('/api/periods/:id/approvals/reset', async (req) => {
    const user = me(req);
    const p = period(req);
    const body = parse(z.object({ userId: z.string().optional(), serviceId: z.string().optional() }), req.body);
    const surgeons = listUsers(db).filter((u) => u.takesCall);
    // Surgeons this user may reset: everyone (admin), or those in a service they schedule.
    const mine = (u: User) => user.role === 'admin' || u.serviceIds.some((id) => user.adminServiceIds.includes(id));
    let targets: User[];
    if (body.userId) targets = surgeons.filter((u) => u.id === body.userId);
    else if (body.serviceId) {
      if (!canEditService(user, body.serviceId)) throw httpError(403, 'You can only reset your own team’s approvals');
      targets = surgeons.filter((u) => u.serviceIds.includes(body.serviceId!));
    } else {
      if (user.role !== 'admin') throw httpError(403, 'Only the overall admin can reset everyone');
      targets = surgeons;
    }
    if (targets.some((u) => !mine(u))) throw httpError(403, 'You can only reset surgeons on your own team');
    const del = db.prepare("DELETE FROM approvals WHERE period_id = ? AND kind = 'surgeon' AND subject = ?");
    let reset = 0;
    for (const u of targets) reset += Number(del.run(p.id, u.id).changes);
    return { reset };
  });

  /** Your own sign-offs, for the app. */
  app.get('/api/me/approvals', async (req) => {
    const user = me(req);
    const rows = db.prepare("SELECT * FROM approvals WHERE kind = 'surgeon' AND subject = ?").all(user.id) as unknown as ApprovalRow[];
    return rows.flatMap((a) => {
      const p = getPeriod(db, a.period_id);
      return p ? [{ periodId: a.period_id, at: a.created_at, note: a.note, current: approvedFor(p, a, surgeonPrints(p, user.id)) }] : [];
    });
  });
}
