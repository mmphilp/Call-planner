import { longDate, longSpan } from '@call-planner/core';
import { useState } from 'react';
import { get, patch, post, type Approval, type Flag, type SignoffService } from '../api';
import { useMe } from '../me';
import { useLoad } from '../useLoad';
import type { PeriodData } from './Period';
import { publishQuestion, servicesPublished } from './publish';

const KIND = { day: 'day call', night: 'night call', weekend: 'weekend' } as const;

const OUTCOME: Record<Flag['status'], { label: string; tone: string }> = {
  open: { label: 'Open', tone: 'pending' },
  fixed: { label: 'Fixed', tone: 'approved' },
  no_change: { label: 'No change', tone: '' },
  withdrawn: { label: 'Withdrawn', tone: '' },
};

/**
 * Flags surgeons sent on the proposed schedule. Fix the schedule on the
 * Schedule tab, then mark each flag fixed or explain why it stays.
 */
export function ReviewTab({ data, reload }: { data: PeriodData; reload: () => void }) {
  const p = data.schedule.period;
  const open = data.flags.filter((f) => f.status === 'open');
  const closed = data.flags.filter((f) => f.status !== 'open');

  return (
    <>
      <div className="card">
        <h2>Review &amp; sign-off</h2>
        <p className="muted small" style={{ marginBottom: 0 }}>
          {p.status === 'review'
            ? 'Surgeons can see the proposed schedule in the app, flag any assignment they think is wrong, and approve their own schedule. Fix flags on the Schedule tab, then mark each one below. Once everyone has approved, publish it. '
            : p.status === 'published'
              ? 'This schedule is published. Approvals and flags from review are below. '
              : 'Send each service for review when it’s ready (or all at once): its surgeons see it as proposed in the app, can flag assignments and approve their schedule. It isn’t final, and doesn’t go into calendars, until you publish. '}
          Once a service’s surgeons have all approved, publish it; it’s then final for them and re-optimizing leaves it alone.
        </p>
      </div>

      <Signoff data={data} reload={reload} />

      <div className="card">
        <h2>Open flags {open.length > 0 && <span className="badge pending">{open.length}</span>}</h2>
        {!open.length && <div className="muted">{p.status === 'review' ? 'Nothing flagged yet.' : 'None.'}</div>}
        {open.map((f) => (
          <FlagRow key={f.id} flag={f} reload={reload} />
        ))}
      </div>

      {closed.length > 0 && (
        <div className="card">
          <h2>Dealt with</h2>
          {closed.map((f) => (
            <FlagRow key={f.id} flag={f} reload={reload} />
          ))}
        </div>
      )}
    </>
  );
}

const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** One sign-off: approved (still current, or changed since), or not yet. */
function ApprovalText({ a, who }: { a: Approval | null; who?: string }) {
  if (!a) return <span className="muted">Not yet</span>;
  const by = who ?? a.by?.name;
  return a.current ? (
    <span title={a.note || undefined}>
      <span className="badge approved">Approved</span> <span className="small muted">{by ? `${by}, ` : ''}{shortDate(a.at)}</span>
    </span>
  ) : (
    <span title="The schedule changed after this was approved">
      <span className="badge pending">Changed since approved</span> <span className="small muted">{shortDate(a.at)}</span>
    </span>
  );
}

/**
 * Sending for review and publishing: the whole schedule goes out for review
 * here; once every surgeon has approved, it (or one service at a time) can be
 * published. Each service shows how many of its surgeons approved.
 */
function Signoff({ data, reload }: { data: PeriodData; reload: () => void }) {
  const p = data.schedule.period;
  const signoff = useLoad(
    () => get<{ services: SignoffService[] }>(`/api/periods/${p.id}/signoff`),
    [p.id, p.status, data.schedule.assignments.length, p.publishedServiceIds.join()],
  );
  const [error, setError] = useState<string | null>(null);
  const { isSuper } = useMe();
  if (signoff.error || !signoff.data) return signoff.error ? null : <div className="muted">Loading…</div>;
  if (p.status === 'draft' || p.status === 'open') return null;

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      signoff.reload();
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const services = signoff.data.services;
  const approved = (u: SignoffService['surgeons'][number]) => !!u.approval?.current;
  const out = services.filter((s) => s.review && !s.published);
  const unsent = services.filter((s) => !s.review && !s.published);
  // Everyone in the services out for review, once each (a surgeon can be on
  // several), and whether they've approved all of those.
  const people = new Map<string, { name: string; ok: boolean }>();
  for (const s of out) {
    for (const u of s.surgeons) {
      const prev = people.get(u.id);
      people.set(u.id, { name: u.name, ok: (prev?.ok ?? true) && approved(u) });
    }
  }
  const everyone = [...people.values()];
  const waiting = everyone.filter((u) => !u.ok);
  const allApproved = everyone.length > 0 && waiting.length === 0;
  const waitingText = (list: { name: string }[]) =>
    list.length <= 6 ? list.map((u) => u.name).join(', ') : `${list.slice(0, 5).map((u) => u.name).join(', ')} and ${list.length - 5} more`;

  const sendAll = () =>
    confirm(
      `Send ${out.length ? 'the rest of the schedule' : 'the whole schedule'} to surgeons for review?\n\nThey’ll see it in the app as proposed, can flag assignments and approve their own schedule. It won’t go into their calendars until you publish.`,
    ) && act(() => patch(`/api/periods/${p.id}`, { status: 'review' }));
  const sendOne = (s: SignoffService) =>
    confirm(
      `Send ${s.name} for review?\n\nIts surgeons see it in the app as proposed, can flag assignments and approve. It won’t go into their calendars until you publish it.`,
    ) && act(() => post(`/api/periods/${p.id}/services/${s.id}/review`));
  const withdrawOne = (s: SignoffService) =>
    confirm(`Take ${s.name} back from review? Its surgeons will no longer see it.`) &&
    act(() => post(`/api/periods/${p.id}/services/${s.id}/withdraw-review`));
  const withdrawReview = () =>
    confirm('Take the proposed schedule back? Surgeons will no longer see it.') && act(() => patch(`/api/periods/${p.id}`, { status: 'closed' }));
  const publishAll = (anyway: boolean) =>
    confirm(
      anyway && waiting.length
        ? `Not everyone has approved yet (waiting for ${waitingText(waiting)}).\n\n${publishQuestion(data)}`
        : anyway && unsent.length
          ? `${unsent.map((x) => x.name).join(', ')} ${unsent.length === 1 ? 'hasn’t' : 'haven’t'} been sent for review.\n\n${publishQuestion(data)}`
        : publishQuestion(data),
    ) && act(() => patch(`/api/periods/${p.id}`, { status: 'published' }));
  const publish = (s: SignoffService) => {
    const notYet = s.surgeons.filter((u) => !approved(u));
    return (
      confirm(
        `${notYet.length ? `Not everyone on ${s.name} has approved (waiting for ${waitingText(notYet)}).\n\n` : ''}Publish ${s.name}’s schedule now?\n\nIts surgeons see it as final in the app and their calendars, and can swap shifts. Re-optimizing leaves it alone. The rest of the schedule stays as it is.`,
      ) && act(() => post(`/api/periods/${p.id}/services/${s.id}/publish`))
    );
  };
  const unpublish = (s: SignoffService) =>
    confirm(`Unpublish ${s.name}? Its surgeons see it as proposed (or not at all) again, and it leaves their calendars.`) &&
    act(() => post(`/api/periods/${p.id}/services/${s.id}/unpublish`));
  // Ask surgeons to review and approve again: their approve card comes back in the app.
  const reset = (body: { userId?: string; serviceId?: string }, question: string) =>
    confirm(`${question}\n\nThey’ll see “Please check your schedule” in the app again and can re-approve.`) &&
    act(() => post(`/api/periods/${p.id}/approvals/reset`, body));
  const anyApproved = services.some((s) => s.surgeons.some((u) => u.approval));
  const svc = servicesPublished(data);
  const rest = svc.published.length > 0 && p.status !== 'published';

  return (
    <div className="card" style={{ padding: 0 }}>
      {isSuper && p.status !== 'published' && (
        <div className="review-bar">
          <div style={{ flex: 1 }}>
            {!out.length ? (
              <>
                <b>Ready for surgeons to check?</b>
                <div className="small muted">
                  {data.schedule.assignments.length
                    ? 'Send each service for review when it’s ready, or all of them at once. Nothing is final until you publish.'
                    : 'Build the schedule on the Schedule tab first.'}
                </div>
              </>
            ) : (
              <>
                <b>
                  {allApproved
                    ? `Everyone has approved${unsent.length ? ' what’s out for review' : ''}`
                    : `${everyone.length - waiting.length} of ${everyone.length} surgeons have approved`}
                </b>
                <div className="small muted">
                  {out.length} of {out.length + unsent.length} unpublished services out for review.{' '}
                  {allApproved ? 'Publish each one below when you’re ready.' : `Waiting for ${waitingText(waiting)}.`}
                </div>
              </>
            )}
          </div>
          {unsent.length > 0 && (
            <button className={out.length ? '' : 'primary'} disabled={!data.schedule.assignments.length} onClick={sendAll}>
              {out.length ? `Send the other ${unsent.length} for review` : 'Send all for review'}
            </button>
          )}
          {allApproved && !unsent.length ? (
            <button className="primary" onClick={() => publishAll(false)}>
              {rest ? 'Publish the rest' : 'Publish all'}
            </button>
          ) : (
            <button className="link" disabled={!data.schedule.assignments.length} onClick={() => publishAll(true)}>
              {out.length ? 'Publish all anyway' : 'Publish without review'}
            </button>
          )}
          {anyApproved && out.length > 0 && <button onClick={() => reset({}, 'Ask every surgeon to review and approve again?')}>Ask everyone to approve again</button>}
          {p.status === 'review' && <button className="link" onClick={withdrawReview}>Withdraw all from review</button>}
        </div>
      )}
      {error && <div className="alert error" style={{ margin: 12 }}>{error}</div>}
      <table>
        <thead>
          <tr>
            <th>Service</th>
            <th>Review</th>
            <th>Surgeons approved</th>
            <th>Published</th>
          </tr>
        </thead>
        <tbody>
          {services.map((s) => {
            const ok = s.surgeons.filter(approved).length;
            const stale = s.surgeons.filter((u) => u.approval && !u.approval.current).length;
            const ready = s.surgeons.length > 0 && ok === s.surgeons.length;
            return (
              <tr key={s.id} className="change-row">
                <td>
                  <span className="svc-dot" style={{ background: s.color }} />
                  <b>{s.name}</b>
                  {s.coversWeekend && <div className="small muted">Weekends</div>}
                </td>
                <td>
                  {s.published ? (
                    <span className="muted">—</span>
                  ) : s.review ? (
                    <>
                      <span className="badge review">Out for review</span>{' '}
                      <span className="small muted">
                        {s.review.whole ? 'with the whole schedule' : `${s.review.by?.name ?? ''}${s.review.at ? `, ${shortDate(s.review.at)}` : ''}`}
                      </span>
                      {s.canPublish && (
                        <div className="small" style={{ marginTop: 4 }}>
                          <button className="link danger" onClick={() => withdrawOne(s)}>Withdraw</button>
                        </div>
                      )}
                    </>
                  ) : s.canSendForReview ? (
                    <button onClick={() => sendOne(s)}>Send for review</button>
                  ) : (
                    <span className="muted">Not sent</span>
                  )}
                </td>
                <td>
                  {!s.review && !s.published ? (
                    <span className="muted">—</span>
                  ) : (
                  <>
                  <details>
                    <summary>
                      {ready ? <span className="badge approved">All {ok}</span> : `${ok} of ${s.surgeons.length}`}
                      {stale > 0 && <span className="badge pending" style={{ marginLeft: 6 }}>{stale} changed since</span>}
                    </summary>
                    <table className="small" style={{ marginTop: 6 }}>
                      <tbody>
                        {s.surgeons.map((u) => (
                          <tr key={u.id}>
                            <td>{u.name}</td>
                            <td><ApprovalText a={u.approval} who="" /></td>
                            <td>
                              {s.canApprove && u.approval && (
                                <button className="link" onClick={() => reset({ userId: u.id }, `Ask ${u.name} to review and approve again?`)}>
                                  Reset
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </details>
                  {s.canApprove && s.surgeons.some((u) => u.approval) && (
                    <div className="small" style={{ marginTop: 4 }}>
                      <button
                        className="link"
                        onClick={() => reset({ serviceId: s.id }, `Ask everyone on ${s.name} to review and approve again?`)}
                      >
                        Reset approvals
                      </button>
                    </div>
                  )}
                  </>
                  )}
                </td>
                <td>
                  {s.published ? (
                    <>
                      <span className="badge published">Published</span>{' '}
                      <span className="small muted">
                        {s.published.whole ? 'with the whole schedule' : `${s.published.by?.name ?? ''}${s.published.at ? `, ${shortDate(s.published.at)}` : ''}`}
                      </span>
                      {s.canPublish && !s.published.whole && (
                        <div className="small" style={{ marginTop: 4 }}>
                          <button className="link danger" onClick={() => unpublish(s)}>Unpublish</button>
                        </div>
                      )}
                    </>
                  ) : !s.canPublish ? (
                    <span className="muted">Not yet</span>
                  ) : s.review && ready ? (
                    <button className="primary" onClick={() => publish(s)}>Publish {s.name}</button>
                  ) : (
                    <span className="small muted">
                      {s.review ? 'Waiting for approvals · ' : ''}
                      <button className="link" onClick={() => publish(s)}>{s.review ? 'publish anyway' : 'publish without review'}</button>
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function FlagRow({ flag: f, reload }: { flag: Flag; reload: () => void }) {
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const changed = f.assignedNow?.id !== f.assignedThen?.id;

  const resolve = async (outcome: 'fixed' | 'no_change') => {
    setBusy(true);
    setError(null);
    try {
      await post(`/api/flags/${f.id}/resolve`, { outcome, adminNote: note });
      reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flag-card">
      <div>
        <div>
          <b>{f.shift.serviceName}</b> {KIND[f.shift.kind]}, {longDate(f.shift.date)}
          {f.shift.kind === 'weekend' && <span className="small muted"> ({longSpan(f.shift.start, f.shift.end)})</span>}
        </div>
        <div className="small">
          On call: <b>{f.assignedThen?.name ?? 'nobody'}</b>
          {changed && (
            <>
              {' '}→ now <b>{f.assignedNow?.name ?? 'nobody'}</b>
            </>
          )}
        </div>
        <div style={{ marginTop: 4 }}>
          <b>{f.from.name}</b>: “{f.note}”
        </div>
        {f.adminNote && <div className="small muted">Your reply: {f.adminNote}</div>}
        {f.canResolve && (
          <div style={{ marginTop: 6 }}>
            <textarea placeholder="Reply to the surgeon (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        )}
        {error && <div className="alert error small">{error}</div>}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end' }}>
        <span className={`badge ${OUTCOME[f.status].tone}`}>{OUTCOME[f.status].label}</span>
        {f.canResolve && (
          <>
            <button className="primary" disabled={busy} onClick={() => resolve('fixed')}>
              Mark fixed
            </button>
            <button disabled={busy} onClick={() => resolve('no_change')}>
              No change needed
            </button>
          </>
        )}
        {f.status === 'open' && !f.canResolve && <span className="small muted">{f.shift.kind === 'weekend' ? 'Overall admin resolves' : 'Team admin resolves'}</span>}
      </div>
    </div>
  );
}
