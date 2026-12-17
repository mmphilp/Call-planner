import { addDays, longDate, longDateRange, mergeRules, periodLabel, standardHolidays, type Rules } from '@call-planner/core';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { del, get, patch, post, type Flag, type Period, type Report, type RequestRow, type Schedule, type User, type Trade } from '../api';
import { useMe } from '../me';
import { usePersisted } from '../usePersisted';
import { useLoad } from '../useLoad';
import { ChangesTab } from './ChangesTab';
import { FairnessTab } from './FairnessTab';
import { statusLabel } from './Periods';
import { servicesPublished } from './publish';
import { RequestsTab } from './RequestsTab';
import { ReviewTab } from './ReviewTab';
import { ScheduleTab } from './ScheduleTab';
import { SwapsTab } from './SwapsTab';

export interface PeriodData {
  schedule: Schedule;
  requests: RequestRow[];
  report: Report;
  users: User[];
  trades: Trade[];
  flags: Flag[];
}

type Tab = 'overview' | 'requests' | 'schedule' | 'review' | 'swaps' | 'changes' | 'fairness' | 'rules';

export function PeriodPage() {
  const { id } = useParams();
  const { isSuper } = useMe();
  const defaultTab: Tab = isSuper ? 'overview' : 'schedule';
  // The tab you were on is remembered for each schedule.
  const [tab, setTab] = usePersisted<Tab>(`tab:${id}`, defaultTab, (v) => typeof v === 'string');
  const { data, error, reload } = useLoad<PeriodData>(
    async () => {
      const [schedule, requests, report, users, trades, flags] = await Promise.all([
        get<Schedule>(`/api/periods/${id}/schedule`),
        get<RequestRow[]>(`/api/requests?periodId=${id}&all=1`),
        get<Report>(`/api/periods/${id}/report`),
        get<User[]>('/api/users'),
        get<Trade[]>(`/api/trades?periodId=${id}&all=1`),
        get<Flag[]>(`/api/flags?periodId=${id}&all=1`),
      ]);
      return { schedule, requests, report, users, trades, flags };
    },
    [id],
  );

  if (error) return <div className="alert error">{error}</div>;
  if (!data) return <div className="muted">Loading…</div>;
  const p = data.schedule.period;
  const pending = data.requests.filter((r) => r.status === 'pending').length;
  const swapsWaiting = data.trades.filter((t) => t.status === 'accepted' && t.canDecide).length;
  const openFlags = data.flags.filter((f) => f.status === 'open').length;

  const tabs = (
          [
            ['overview', 'Overview'],
            ['requests', `Requests${pending ? ` (${pending})` : ''}`],
            ['schedule', 'Schedule'],
            ['review', `Review & sign-off${openFlags ? ` (${openFlags})` : ''}`],
            ['swaps', `Swaps${swapsWaiting ? ` (${swapsWaiting})` : ''}`],
            ['changes', 'Changes'],
            ['fairness', 'Fairness'],
            ['rules', 'Rules'],
          ] as [Tab, string][]
        )
          // Team admins work on their weekday schedule; period setup stays with the overall admin.
          .filter(([t]) => isSuper || t === 'requests' || t === 'schedule' || t === 'review' || t === 'swaps' || t === 'fairness')
          // Review & sign-off appears once the schedule is being built.
          .filter(([t]) => t !== 'review' || (p.status !== 'draft' && p.status !== 'open'))
          // The change log is for the overall admin, once the schedule has been published.
          .filter(([t]) => t !== 'changes' || (isSuper && p.status !== 'draft' && p.status !== 'open'));
  // A remembered tab that isn't shown here (e.g. Review before the schedule is built) falls back to the default.
  const shownTab = tabs.some(([t]) => t === tab) ? tab : defaultTab;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="small">
            <Link to="/periods">Schedules</Link> /
          </div>
          <h1>
            {p.label} <span className={`badge ${p.status}`}>{statusLabel(p)}</span>
          </h1>
        </div>
        <div className="row">
          <a className="btn" href={`/api/periods/${p.id}/export.csv`} onClick={downloadCsv(p, 'list')} title="One row per shift: date, service, call, hours and surgeon">
            Export CSV
          </a>
          <a className="btn" href={`/api/periods/${p.id}/export.csv?layout=grid`} onClick={downloadCsv(p, 'grid')} title="One row per day, a column for each service's call">
            Export CSV by date
          </a>
        </div>
      </div>
      {isSuper && data.schedule.shiftsOutOfDate && <OutOfDate period={p} reload={reload} />}
      <div className="tabs">
        {tabs.map(([t, label]) => (
          <button key={t} className={shownTab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {label}
          </button>
        ))}
      </div>
      {shownTab === 'overview' && <Overview data={data} reload={reload} goTo={setTab} />}
      {shownTab === 'requests' && <RequestsTab data={data} reload={reload} />}
      {shownTab === 'schedule' && <ScheduleTab data={data} reload={reload} />}
      {shownTab === 'review' && <ReviewTab data={data} reload={reload} />}
      {shownTab === 'changes' && isSuper && <ChangesTab periodId={p.id} />}
      {shownTab === 'swaps' && <SwapsTab data={data} reload={reload} />}
      {shownTab === 'fairness' && <FairnessTab data={data} />}
      {shownTab === 'rules' && <RulesTab period={p} reload={reload} />}
    </>
  );
}

/** Shifts no longer match the services (e.g. a service's weekday/weekend coverage changed). */
function OutOfDate({ period, reload }: { period: Period; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fix = async () => {
    const published = period.status === 'published';
    if (published && !confirm('Unpublish this schedule, rebuild its shifts from the current services, and leave it ready to review and republish?')) return;
    setBusy(true);
    setError(null);
    try {
      if (published) await patch(`/api/periods/${period.id}`, { status: 'closed' });
      await post(`/api/periods/${period.id}/generate`);
      reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="alert error">
      <b>This schedule’s shifts don’t match your current service settings.</b> A service’s coverage changed (for example,
      weekday boxes ticked on a weekend-only service), so some shifts here shouldn’t exist or are missing.{' '}
      <button className="primary" disabled={busy} onClick={fix} style={{ marginLeft: 6 }}>
        {period.status === 'published' ? 'Unpublish and rebuild shifts' : 'Rebuild shifts'}
      </button>
      {period.status === 'published' && (
        <div className="small" style={{ marginTop: 6 }}>
          Assignments on shifts that still exist are kept. Review the Schedule tab (re-optimize if needed), then publish again.
        </div>
      )}
      {error && <div className="small">{error}</div>}
    </div>
  );
}

/** The CSV endpoint needs the auth header, so fetch it rather than following the link. */
function downloadCsv(p: Period, layout: 'list' | 'grid') {
  return async (e: React.MouseEvent) => {
    e.preventDefault();
    const csv = await get<string>(`/api/periods/${p.id}/export.csv${layout === 'grid' ? '?layout=grid' : ''}`);
    // Keep the byte-order mark (reading the response drops it) so Excel shows names and dashes correctly.
    const url = URL.createObjectURL(new Blob([csv.startsWith('\ufeff') ? csv : `\ufeff${csv}`], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    const name = p.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    a.download = `call-schedule-${name}${layout === 'grid' ? '-by-date' : ''}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };
}

const STEPS: { status: Period['status']; title: string; hint: string }[] = [
  { status: 'draft', title: '1. Set up', hint: 'Add holidays and check services' },
  { status: 'open', title: '2. Take requests', hint: 'Surgeons submit requests in the app' },
  { status: 'closed', title: '3. Build schedule', hint: 'Review requests, optimize, adjust' },
  { status: 'review', title: '4. Review', hint: 'Surgeons check and approve it' },
  { status: 'published', title: '5. Published', hint: 'Once everyone approves: final' },
];

function Overview({ data, reload, goTo }: { data: PeriodData; reload: () => void; goTo: (t: Tab) => void }) {
  const p = data.schedule.period;
  const { isSuper } = useMe();
  const [error, setError] = useState<string | null>(null);
  const idx = STEPS.findIndex((s) => s.status === p.status);
  const assigned = data.schedule.assignments.length;
  const total = data.schedule.shifts.filter((s) => !s.coveredBy).length;
  const pending = data.requests.filter((r) => r.status === 'pending').length;
  const ruleBreaks = data.report.violations.filter((v) => v.type !== 'unassigned').length;
  const openFlags = data.flags.filter((f) => f.status === 'open').length;
  const svc = servicesPublished(data);
  // Some services already published on their own: step 5 is partly done.
  const partial = p.status !== 'published' && svc.published.length > 0;

  const run = (fn: () => Promise<unknown>) => async () => {
    setError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const setStatus = (status: Period['status']) => run(() => patch(`/api/periods/${p.id}`, { status }));
  const navigate = useNavigate();
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** Delete the whole schedule. An empty draft needs one OK; anything further along needs "yes" typed. */
  const removePeriod = async () => {
    const live = p.status === 'published' || p.publishedServiceIds.length > 0;
    if (p.status === 'draft' && !assigned) {
      if (!confirm(`Delete ${p.label}? This can’t be undone.`)) return;
    } else {
      const typed = prompt(
        `Delete ${p.label} and everything in it (${assigned} assignments, ${data.requests.length} requests)?${live ? ' It’s published, so it also disappears from surgeons’ apps and calendars.' : ''} This can’t be undone.\n\nType yes to delete it.`,
      );
      if (typed === null) return;
      if (typed.trim().toLowerCase() !== 'yes') return setDeleteError('You didn’t type yes, so nothing was deleted.');
    }
    setDeleteError(null);
    try {
      await del(`/api/periods/${p.id}${live ? '?force=1' : ''}`);
      navigate('/');
    } catch (e) {
      setDeleteError((e as Error).message);
    }
  };
  const setHolidays = (holidays: Period['holidays']) => run(() => patch(`/api/periods/${p.id}`, { holidays }))();

  return (
    <>
      {error && <div className="alert error">{error}</div>}
      <div className="card">
        <div className="stepper">
          {STEPS.map((s, i) => {
            const part = partial && s.status === 'published';
            return (
              <div
                key={s.status}
                className={`step ${i < idx ? 'done' : ''} ${i === idx ? 'current' : ''} ${part ? 'partial' : ''}`}
                title={part ? `Published on their own: ${svc.published.map((x) => x.name).join(', ')}` : undefined}
              >
                <div>{s.title}{part && ' (partly)'}</div>
                <div className="small">{part ? `${svc.published.length} of ${svc.total} services published` : s.hint}</div>
              </div>
            );
          })}
        </div>
        <div className="row" style={{ marginTop: 14 }}>
          {p.status === 'draft' && <button className="primary" onClick={setStatus('open')}>Open for requests</button>}
          {p.status === 'open' && <button className="primary" onClick={setStatus('closed')}>Close requests &amp; start scheduling</button>}
          {p.status === 'closed' && (
            <>
              <button className="primary" disabled={assigned === 0} onClick={() => goTo('review')}>
                Next: send for review →
              </button>
              <button onClick={setStatus('open')}>Reopen requests</button>
            </>
          )}
          {p.status === 'review' && (
            <button className="primary" onClick={() => goTo('review')}>
              Review &amp; sign-off{openFlags ? ` (${openFlags} open flag${openFlags === 1 ? '' : 's'})` : ''} →
            </button>
          )}
          {p.status === 'published' && (
            <>
              <button onClick={() => goTo('schedule')}>Change a shift</button>
              <button
                onClick={() =>
                  confirm('Unpublish? Surgeons won’t see this schedule, and it leaves their calendars, until you publish again. To change a single shift, you don’t need to unpublish.') &&
                  setStatus('closed')()
                }
              >
                Unpublish for bigger changes
              </button>
              <span className="muted small">Single shifts can be changed on the Schedule tab while published; changes are logged.</span>
            </>
          )}

        </div>
      </div>

      <div className="grid2">
        <div className="card">
          <h2>Status</h2>
          <table>
            <tbody>
              {p.status !== 'published' && (p.publishedServiceIds?.length ?? 0) > 0 && (
                <tr>
                  <td>Services published on their own</td>
                  <td className="num">
                    <button className="link" onClick={() => goTo('review')}>
                      {data.schedule.services.filter((s) => p.publishedServiceIds.includes(s.id)).map((s) => s.name).join(', ')}
                    </button>
                  </td>
                </tr>
              )}
              <tr><td>Shifts filled</td><td className="num">{assigned} / {total}</td></tr>
              <tr><td>Pending requests</td><td className="num">{pending ? <button className="link" onClick={() => goTo('requests')}>{pending}</button> : 0}</td></tr>
              {(p.status === 'review' || data.flags.length > 0) && (
                <tr>
                  <td>Open flags from surgeons</td>
                  <td className="num">
                    {openFlags ? <button className="link" onClick={() => goTo('review')}>{openFlags}</button> : <span className="badge ok">None</span>}
                  </td>
                </tr>
              )}
              <tr><td>Rule problems</td><td className="num">{ruleBreaks ? <span className="badge bad">{ruleBreaks}</span> : <span className="badge ok">None</span>}</td></tr>
              <tr><td>Dates</td><td className="num">{longDateRange(p.startDate, p.endDate, { year: true })}</td></tr>
            </tbody>
          </table>
        </div>
        <div className="card">
          <h2>Request deadline</h2>
          <p className="muted small">Surgeons can submit requests in the app until this date while the period is taking requests.</p>
          <input
            type="date"
            value={p.requestDeadline ?? ''}
            onChange={(e) => run(() => patch(`/api/periods/${p.id}`, { requestDeadline: e.target.value || null }))()}
          />
        </div>
      </div>

      <div className="card">
        <h2>Holidays</h2>
        <p className="muted small">
          Set the day the hospital observes each holiday. On an observed day only the weekend service is on call; the teams have
          none. A Friday holiday starts that weekend at 7am Friday, a Monday one ends it at 7am Tuesday, Thanksgiving runs through
          the Friday after, and any other weekday holiday is covered 7am to 7am. A holiday marked <b>Not observed</b> is a normal
          working day. The actual dates show on every calendar either way.
        </p>
        <HolidayEditor period={p} onSave={setHolidays} />
        <div className="row" style={{ marginTop: 12 }}>
          <span className="spacer" style={{ flex: 1 }} />
          <button
            disabled={p.status === 'published'}
            title="Run after adding or changing services"
            onClick={run(() => post(`/api/periods/${p.id}/generate`))}
          >
            Rebuild shifts from services
          </button>
        </div>
      </div>

      {isSuper && <SplitCard period={p} onDone={reload} />}

      <div className="card">
        <h2>Delete this schedule</h2>
        <p className="muted small">
          Removes {p.label} completely: its shifts and assignments, requests, flags, approvals and change log. This can’t be undone
          {p.status === 'published' || p.publishedServiceIds.length ? ', and it disappears from surgeons’ apps and calendars' : ''}.
        </p>
        {deleteError && <div className="alert error">{deleteError}</div>}
        <button className="danger" onClick={removePeriod}>Delete {p.label}</button>
      </div>
    </>
  );
}

/** The group's holidays with the hospital's observed day for each, plus any extra holidays. */
function HolidayEditor({ period: p, onSave }: { period: Period; onSave: (h: Period['holidays']) => void }) {
  const [extra, setExtra] = useState({ name: '', date: '' });
  const locked = p.status === 'published';
  const years = [Number(p.startDate.slice(0, 4)), Number(p.endDate.slice(0, 4))].filter((y, i, a) => a.indexOf(y) === i);
  const standard = years
    .flatMap(standardHolidays)
    .filter((h) => (h.date >= p.startDate && h.date <= p.endDate) || (h.observed >= p.startDate && h.observed <= p.endDate));
  const isStandard = (h: { name: string; date: string }) =>
    standard.some((s) => s.name === h.name && Math.abs(Date.parse(s.date) - Date.parse(h.date)) < 7 * 86_400_000);
  const others = p.holidays.filter((h) => !isStandard(h));

  const setObserved = (name: string, actual: string, date: string | null) => {
    const rest = p.holidays.filter((h) => !(h.name === name && isStandard(h) && Math.abs(Date.parse(actual) - Date.parse(h.date)) < 7 * 86_400_000));
    onSave(date ? [...rest, { name, date }] : rest);
  };

  return (
    <>
      <table>
        <thead>
          <tr>
            <th>Holiday</th>
            <th>Date</th>
            <th>Observed by the hospital</th>
          </tr>
        </thead>
        <tbody>
          {standard.map((h) => {
            const entry = p.holidays.find(
              (x) => x.name === h.name && Math.abs(Date.parse(x.date) - Date.parse(h.date)) < 7 * 86_400_000,
            );
            return (
              <tr key={`${h.name}${h.date}`}>
                <td>{h.name}</td>
                <td>{longDate(h.date, { year: true })}</td>
                <td>
                  {entry ? (
                    <div className="row">
                      <span className="badge approved">Observed</span>
                      <input
                        type="date"
                        value={entry.date}
                        min={p.startDate}
                        max={p.endDate}
                        disabled={locked}
                        onChange={(e) => e.target.value.length === 10 && setObserved(h.name, h.date, e.target.value)}
                      />
                      <span className="small muted">{longDate(entry.date)}</span>
                      <button className="link" disabled={locked} onClick={() => setObserved(h.name, h.date, null)}>
                        Don’t observe
                      </button>
                    </div>
                  ) : (
                    <div className="row">
                      <span className="badge denied">Not observed</span>
                      <button
                        disabled={locked}
                        onClick={() => setObserved(h.name, h.date, h.observed >= p.startDate && h.observed <= p.endDate ? h.observed : h.date)}
                      >
                        Observe on {longDate(h.observed)}
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            );
          })}
          {others.map((h) => (
            <tr key={`${h.name}${h.date}`}>
              <td>{h.name}</td>
              <td className="muted">—</td>
              <td>
                <div className="row">
                  <span>{longDate(h.date, { year: true })}</span>
                  <button className="link" disabled={locked} onClick={() => onSave(p.holidays.filter((x) => x !== h))}>
                    Remove
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row" style={{ marginTop: 10 }}>
        <input placeholder="Another day off, e.g. New Year’s Eve" value={extra.name} onChange={(e) => setExtra({ ...extra, name: e.target.value })} />
        <input type="date" min={p.startDate} max={p.endDate} value={extra.date} onChange={(e) => setExtra({ ...extra, date: e.target.value })} />
        <button
          disabled={!extra.name.trim() || !extra.date || locked}
          onClick={() => {
            onSave([...p.holidays, { name: extra.name.trim(), date: extra.date }]);
            setExtra({ name: '', date: '' });
          }}
        >
          Add holiday
        </button>
      </div>
    </>
  );
}

function RulesTab({ period, reload }: { period: Period; reload: () => void }) {
  const [rules, setRules] = useState<Rules>(mergeRules(period.rules));
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const locked = period.status === 'published';

  const num = (label: string, hint: string, value: number, onChange: (n: number) => void, step = 1) => (
    <label className="field">
      {label}
      <input type="number" step={step} min={0} value={value} disabled={locked} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="small">{hint}</span>
    </label>
  );

  const save = async () => {
    try {
      await patch(`/api/periods/${period.id}`, { rules });
      setMsg({ ok: true, text: 'Saved. Re-run the optimizer to apply the new rules.' });
      reload();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  return (
    <>
      {msg && <div className={`alert ${msg.ok ? 'ok' : 'error'}`}>{msg.text}</div>}
      <div className="grid2">
        <div className="card">
          <h2>Hard rules</h2>
          <p className="muted small">The optimizer never breaks these. It leaves a shift open if no one fits.</p>
          <div className="form-grid">
            {num('Minimum rest between shifts (hours)', '12 = no day shift right after a night', rules.minRestHours, (v) => setRules({ ...rules, minRestHours: v }))}
            {num('Preferred rest (hours)', 'Set minimum lower to allow back-to-back shifts only when needed', rules.preferredRestHours, (v) => setRules({ ...rules, preferredRestHours: v }))}
            {num('Max weekday nights per week', 'Mon–Thu night shifts', rules.maxNightsPerWeek, (v) => setRules({ ...rules, maxNightsPerWeek: v }))}
            {num('Weekends off between weekend blocks', '1 = never back-to-back weekends', rules.minWeekendsOffBetween, (v) => setRules({ ...rules, minWeekendsOffBetween: v }))}
            {num('Preferred days between shifts', 'Shifts closer than this are discouraged', rules.preferredSpacingDays, (v) => setRules({ ...rules, preferredSpacingDays: v }))}
          </div>
        </div>
        <div className="card">
          <h2>Priorities</h2>
          <p className="muted small">Higher numbers matter more when the optimizer has to trade things off.</p>
          <div className="form-grid">
            {num('Even workload', 'Equal call per FTE', rules.weights.fairness, (v) => setRules({ ...rules, weights: { ...rules.weights, fairness: v } }))}
            {num('Even holidays', 'Spread holiday call', rules.weights.holiday, (v) => setRules({ ...rules, weights: { ...rules.weights, holiday: v } }))}
            {num('"Prefer off" requests', '', rules.weights.preferOff, (v) => setRules({ ...rules, weights: { ...rules.weights, preferOff: v } }))}
            {num('"Prefer on" requests', '', rules.weights.preferOn, (v) => setRules({ ...rules, weights: { ...rules.weights, preferOn: v } }))}
            {num('Unapproved time off', 'Pending "unavailable" requests', rules.weights.pendingUnavailable, (v) => setRules({ ...rules, weights: { ...rules.weights, pendingUnavailable: v } }))}
            {num('Spacing', 'Avoid clustered shifts', rules.weights.spacing, (v) => setRules({ ...rules, weights: { ...rules.weights, spacing: v } }))}
            {num('Rest', 'Avoid back-to-back shifts', rules.weights.shortRest, (v) => setRules({ ...rules, weights: { ...rules.weights, shortRest: v } }))}
            {num('Spread weekends', 'Space each surgeon’s weekends evenly apart', rules.weights.weekendSpread, (v) => setRules({ ...rules, weights: { ...rules.weights, weekendSpread: v } }))}
            {num('Take turns', 'Same team’s weekday call not on back-to-back days or weeks', rules.weights.alternate, (v) => setRules({ ...rules, weights: { ...rules.weights, alternate: v } }))}
          </div>
          <h2 style={{ marginTop: 16 }}>How strictly to balance each shift type</h2>
          <div className="form-grid">
            {num('Weekday day', '', rules.kindWeights.day, (v) => setRules({ ...rules, kindWeights: { ...rules.kindWeights, day: v } }), 0.5)}
            {num('Weekday night', '', rules.kindWeights.night, (v) => setRules({ ...rules, kindWeights: { ...rules.kindWeights, night: v } }), 0.5)}
            {num('Weekend block', '', rules.kindWeights.weekend, (v) => setRules({ ...rules, kindWeights: { ...rules.kindWeights, weekend: v } }), 0.5)}
          </div>
        </div>
      </div>
      <div className="row">
        <button className="primary" disabled={locked} onClick={save}>Save rules</button>
        <button disabled={locked} onClick={() => setRules(mergeRules({}))}>Reset to defaults</button>
      </div>
    </>
  );
}

/**
 * Release part of a schedule: split it at a date (e.g. May 1) into two
 * schedules, so the first part can go out for review and be published while
 * the rest is still being worked on.
 */
function SplitCard({ period: p, onDone }: { period: Period; onDone: () => void }) {
  // The first of each month after the schedule starts.
  const months: string[] = [];
  for (let d = addDays(p.startDate, 1); d <= p.endDate; d = addDays(d, 1)) if (d.endsWith('-01')) months.push(d);
  const [at, setAt] = useState(months.at(-2) ?? months.at(-1) ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = at > p.startDate && at <= p.endDate;
  const firstLabel = valid ? periodLabel(p.startDate, addDays(at, -1)) : '';
  const secondLabel = valid ? periodLabel(at, p.endDate) : '';

  const split = async () => {
    if (!confirm(`Split ${p.label} into ${firstLabel} and ${secondLabel}?\n\nEach becomes its own schedule, with its shifts, assignments and requests. You can then send ${firstLabel} for review and publish it on its own.`)) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/periods/${p.id}/split`, { date: at });
      setBusy(false);
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  if (!months.length && p.startDate === p.endDate) return null;
  return (
    <div className="card">
      <h2>Release part of this schedule</h2>
      <p className="muted small">
        To send out or publish only the first months (say January–April), split the schedule at a date. You get two schedules, each with its own
        shifts, assignments and requests; review, approvals and publishing then work on each separately. Who’s on call doesn’t change,
        approvals stay as they were, and the fairness numbers for the later part count the earlier one.
      </p>
      {error && <div className="alert error">{error}</div>}
      <div className="row">
        <label className="row small">
          New schedule starts
          <select value={months.includes(at) ? at : ''} onChange={(e) => setAt(e.target.value)}>
            {months.map((d) => <option key={d} value={d}>{longDate(d, { weekday: false })}</option>)}
            <option value="">Another date…</option>
          </select>
          {!months.includes(at) || months.length === 0 ? (
            <input type="date" min={addDays(p.startDate, 1)} max={p.endDate} value={at} onChange={(e) => setAt(e.target.value)} />
          ) : null}
        </label>
        <button className="primary" disabled={!valid || busy} onClick={split}>
          {busy ? 'Splitting…' : valid ? `Split into ${firstLabel} and ${secondLabel}` : 'Split'}
        </button>
      </div>
    </div>
  );
}
