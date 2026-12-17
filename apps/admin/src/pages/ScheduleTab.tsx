import { byLastName, dayOfWeek, requestCovers, eachDay, longDate, longSpan, MONTH_NAMES, weekStart, type Shift } from '@call-planner/core';
import { useMemo, useState } from 'react';
import { post, put, type RequestRow } from '../api';
import { useMe } from '../me';
import { usePersisted } from '../usePersisted';
import { CalendarView } from './CalendarView';
import { OptimizeOptions, type ScheduleOption } from './OptimizeOptions';
import { needsFilter, ServiceFilter, sortServices, useServiceFilter, visible, type ServiceFilterState } from './ServiceFilter';
import type { PeriodData } from './Period';

const LOCUM = '__locum__';

type ScheduledShift = PeriodData['schedule']['shifts'][number];


interface OptimizeSummary {
  unassignedShiftIds: string[];
  routineCount: number;
  weekCount?: number;
  coverCount?: number;
  violations: { type: string }[];
  requestOutcomes: { honored: boolean }[];
}

/** Does a request's date range touch this shift? (Ignores times; good enough for flags.) */
const touches = (r: RequestRow, s: Shift) => requestCovers(r, s);

interface Scope {
  key: string;
  label: string;
  serviceIds?: string[];
  kinds?: Shift['kind'][];
}

export function ScheduleTab({ data, reload }: { data: PeriodData; reload: () => void }) {
  const { schedule, requests, report, users } = data;
  const p = schedule.period;
  const { me, isSuper, isViewer, canEditShift } = useMe();
  // Bulk changes (optimize, clear) need an unpublished schedule; single shifts
  // can be changed any time, going live straight away on a published one.
  const published = p.status === 'published';
  const editable = !published;
  const changed = useMemo(() => new Set(schedule.changedShiftIds ?? []), [schedule.changedShiftIds]);
  // Services published on their own: final, left alone by optimize and clear.
  const liveServices = new Set(p.publishedServiceIds ?? []);
  /** On a published schedule (or service), check before a change goes live. */
  const goLive = (what: string, serviceId?: string) =>
    !(published || (serviceId && liveServices.has(serviceId))) ||
    confirm(`${what}\n\nThis is published, so the change goes live in the app and calendars straight away, and is recorded in the change log.`);
  // Month, view, scope and highlight are remembered for each schedule, so coming back shows the same thing.
  const [month, setMonth] = usePersisted(`schedule-month:${p.id}`, Number(p.startDate.slice(5, 7)) - 1, (v) => typeof v === 'number');
  const [highlight, setHighlight] = usePersisted(`schedule-highlight:${p.id}`, '', (v) => typeof v === 'string');
  const [busy, setBusy] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<OptimizeSummary | null>(null);
  const [options, setOptions] = useState<{ list: ScheduleOption[]; body: { serviceIds?: string[]; kinds?: string[] } } | null>(null);
  // An option being previewed: the views below show it instead of the saved schedule (read-only).
  const [previewRank, setPreviewRank] = useState<number | null>(null);
  const previewOpt = options?.list.find((o) => o.rank === previewRank) ?? null;
  const assignments = previewOpt ? previewOpt.preview : schedule.assignments;
  const shown: PeriodData = previewOpt ? { ...data, schedule: { ...schedule, assignments } } : data;
  /** Shifts the previewed option decides (its scope, not locked): these can be changed by hand before using it. */
  const inOptionScope = (s: ScheduledShift) =>
    !!options &&
    canEditShift(s) &&
    (!options.body.serviceIds || options.body.serviceIds.includes(s.serviceId)) &&
    (!options.body.kinds || options.body.kinds.includes(s.kind)) &&
    !schedule.assignments.find((a) => a.shiftId === s.id)?.locked;
  /** Change one shift in the previewed option (nothing is saved until "Use this one"). */
  const editOption = (shiftId: string, userId: string | null) =>
    setOptions((o) =>
      o && {
        ...o,
        list: o.list.map((x) => {
          if (x.rank !== previewRank) return x;
          const swap = <T extends { shiftId: string }>(list: T[], add: T) => [...list.filter((a) => a.shiftId !== shiftId), ...(userId ? [add] : [])];
          return {
            ...x,
            edited: (x.edited ?? 0) + 1,
            assignments: swap(x.assignments, { shiftId, userId: userId ?? '' }),
            preview: swap(x.preview, { shiftId, userId: userId ?? '' }),
          };
        }),
      },
    );
  // What "optimize" and "clear" act on: the overall admin can pick any part;
  // team admins only their own teams' weekdays.
  const weekdayServices = schedule.services.filter(
    (s) => (s.coversWeekdayDay || s.coversWeekdayNight) && (isSuper || me.adminServiceIds.includes(s.id)),
  );
  const hasWeekendShifts = schedule.shifts.some((s) => s.kind === 'weekend');
  const scopes: Scope[] = [
    ...(isSuper ? [{ key: 'all', label: 'Everything' }] : weekdayServices.length > 1 ? [{ key: 'all', label: 'All my teams’ weekdays' }] : []),
    ...(isSuper && hasWeekendShifts ? [{ key: 'weekends', label: 'Weekends only', kinds: ['weekend' as const] }] : []),
    ...(isSuper && weekdayServices.length > 0 && hasWeekendShifts
      ? [{ key: 'weekdays', label: 'All weekdays (no weekends)', kinds: ['day' as const, 'night' as const] }]
      : []),
    ...weekdayServices.map((s) => ({ key: s.id, label: `${s.name} weekdays`, serviceIds: [s.id], kinds: ['day' as const, 'night' as const] })),
  ];
  const [scopeKey, setScopeKey] = usePersisted(`schedule-scope:${p.id}`, scopes[0]?.key ?? 'all', (v) => typeof v === 'string');
  const scope = scopes.find((x) => x.key === scopeKey) ?? scopes[0];
  const inScope = (s: ScheduledShift) =>
    canEditShift(s) && (!scope?.serviceIds || scope.serviceIds.includes(s.serviceId)) && (!scope?.kinds || scope.kinds.includes(s.kind));
  const scopeBody = { serviceIds: scope?.serviceIds, kinds: scope?.kinds };
  // Comparing options is for weekend call only, so it shows with Everything or Weekends only, not a weekday team.
  const canCompare = isSuper && hasWeekendShifts && (scope?.key === 'all' || scope?.key === 'weekends');
  const poolCount = schedule.shifts.filter((s) => !s.coveredBy && inScope(s)).length;
  const locumCount = schedule.shifts.filter((s) => s.coveredBy && inScope(s)).length;
  const hasWeekday = schedule.shifts.some((s) => s.kind !== 'weekend');
  const hasWeekend = schedule.shifts.some((s) => s.kind === 'weekend');
  // Once a schedule has assignments, open on the calendar overview.
  const [view, setView] = usePersisted<'calendar' | 'weekdays' | 'weekends'>(
    `schedule-view:${p.id}`,
    schedule.assignments.length ? 'calendar' : hasWeekday ? 'weekdays' : 'weekends',
    (v) => v === 'calendar' || (v === 'weekdays' && hasWeekday) || (v === 'weekends' && hasWeekend),
  );

  const shiftById = useMemo(() => new Map(schedule.shifts.map((s) => [s.id, s])), [schedule.shifts]);
  const owner = useMemo(() => new Map(assignments.map((a) => [a.shiftId, a])), [assignments]);
  const problems = useMemo(() => {
    const m = new Map<string, string[]>();
    // Rule checks are for the saved schedule, not a preview.
    if (previewOpt) return m;
    for (const v of report.violations) {
      if (v.type === 'unassigned') continue;
      for (const id of v.shiftIds) m.set(id, [...(m.get(id) ?? []), v.message]);
    }
    return m;
  }, [report.violations, previewOpt]);
  const pool = users.filter((u) => u.active && u.takesCall);
  const nameOf = new Map(users.map((u) => [u.id, u.name]));

  const months = [...new Set(eachDay(p.startDate, p.endDate).map((d) => Number(d.slice(5, 7)) - 1))];
  const monthPrefix = `${p.year}-${String(month + 1).padStart(2, '0')}`;
  const weekdays = eachDay(p.startDate, p.endDate).filter((d) => d.startsWith(monthPrefix) && dayOfWeek(d) % 6 !== 0);
  // One service filter shared by the Calendar, Weekdays and Weekends views.
  const filter = useServiceFilter();
  // Team admins see just their own teams in the weekday grid.
  const gridServices = sortServices(
    schedule.services.filter(
      (s) => (s.coversWeekdayDay || s.coversWeekdayNight) && (isSuper || isViewer || me.adminServiceIds.includes(s.id)),
    ),
  );
  const services = visible(gridServices, filter);

  const optimize = async () => {
    const scoped = schedule.assignments.filter((a) => {
      const s = shiftById.get(a.shiftId);
      return s && inScope(s);
    });
    const lockedCount = scoped.filter((a) => a.locked).length;
    if (scoped.length > lockedCount &&
      !confirm(`Re-optimize ${scope?.label.toLowerCase()}? ${lockedCount} locked assignment(s) will be kept; nothing outside this is changed.`)) return;
    setBusy(true);
    setError(null);
    try {
      setSummary(await post<OptimizeSummary>(`/api/periods/${p.id}/optimize`, scopeBody));
      reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** Work out three different schedules to compare; nothing is saved until one is picked. */
  const compare = async () => {
    setBusy(true);
    setComparing(true);
    setError(null);
    setSummary(null);
    try {
      // Options are for weekend call only.
      const body = { kinds: ['weekend'] };
      const res = await post<{ options: ScheduleOption[] }>(`/api/periods/${p.id}/optimize/options`, body);
      setOptions({ list: res.options, body });
      setPreviewRank(null);
      setView('weekends');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setComparing(false);
    }
  };

  const assign = async (shiftId: string, userId: string | null, locked?: boolean) => {
    // Locking doesn't change who's on call, so it needs no check.
    if (locked === undefined) {
      const s = shiftById.get(shiftId);
      const who = userId ? nameOf.get(userId) : 'nobody';
      if (s && !goLive(`Put ${who} on ${longDate(s.date)}?`, s.serviceId)) return reload();
    }
    setError(null);
    try {
      await put(`/api/periods/${p.id}/assignments/${encodeURIComponent(shiftId)}`, { userId, locked });
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const setCover = async (shiftId: string, coveredBy: string | null) => {
    if (!goLive(coveredBy ? `Mark this shift as covered by ${coveredBy}?` : 'Remove the locum cover?', shiftById.get(shiftId)?.serviceId)) return;
    setError(null);
    try {
      await put(`/api/periods/${p.id}/shifts/${encodeURIComponent(shiftId)}/cover`, { coveredBy });
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const cell = (shift: ScheduledShift | undefined, absorbedLabel: string) => {
    if (!shift) return <span className="muted small">{absorbedLabel}</span>;
    if (shift.coveredBy) {
      return (
        <div className="cell locum" title="Covered from outside the call pool; the optimizer skips this shift">
          <span className="badge">{/locum/i.test(shift.coveredBy) ? shift.coveredBy : `Locum: ${shift.coveredBy}`}</span>
          {canEditShift(shift) && !isViewer && (
            <button className="link" title="Remove locum cover" onClick={() => setCover(shift.id, null)}>×</button>
          )}
        </div>
      );
    }
    const a = owner.get(shift.id);
    const issues = problems.get(shift.id);
    // While previewing an option, its own shifts can be changed (in the option, not saved).
    const canEdit = canEditShift(shift) && !isViewer && (!previewOpt || inOptionScope(shift));
    const eligible = pool.filter((u) => u.serviceIds.includes(shift.serviceId));
    // Surgeons who only cover this service occasionally: put on by hand.
    const occasional = pool.filter((u) => !u.serviceIds.includes(shift.serviceId) && u.occasionalServiceIds?.includes(shift.serviceId));
    const flag = (uid: string) => {
      const rs = requests.filter((r) => r.userId === uid && r.status !== 'denied' && touches(r, shift));
      if (rs.some((r) => r.type === 'unavailable' && r.status === 'approved')) return ' — OFF';
      if (rs.some((r) => r.type !== 'prefer_on')) return ' — prefers off';
      if (rs.some((r) => r.type === 'prefer_on')) return ' — wants this';
      return '';
    };
    const flagged = data.flags.filter((f) => f.status === 'open' && f.shift.id === shift.id);
    const classes = ['cell', shift.kind === 'weekend' && 'weekend', issues && 'violation', !a && 'empty', a?.source === 'backup' && 'cover', flagged.length && 'flagged', changed.has(shift.id) && 'changed']
      .filter(Boolean)
      .join(' ');
    return (
      <div
        className={classes}
        title={
          [...(issues ?? []), ...flagged.map((f) => `Flagged by ${f.from.name}: ${f.note}`), ...(changed.has(shift.id) ? ['Changed since publishing'] : [])].join('\n') ||
          (shift.kind === 'weekend' ? longSpan(shift.start, shift.end) : undefined)
        }
      >
        <select
          value={a?.userId ?? ''}
          disabled={!canEdit}
          style={highlight && a?.userId === highlight ? { fontWeight: 700, outline: '2px solid var(--accent)' } : undefined}
          onChange={(e) => {
            if (previewOpt) return editOption(shift.id, e.target.value || null);
            if (e.target.value !== LOCUM) return assign(shift.id, e.target.value || null);
            const who = prompt('Who is covering this shift? (e.g. locum’s name)', 'Locum');
            if (who?.trim()) setCover(shift.id, who.trim());
            else e.target.value = a?.userId ?? '';
          }}
        >
          <option value="">{shift.kind === 'weekend' ? '— weekend —' : '—'}</option>
          {a && !eligible.some((u) => u.id === a.userId) && !occasional.some((u) => u.id === a.userId) && (
            <option value={a.userId}>{nameOf.get(a.userId)} {a.source === 'backup' ? '(cross-cover)' : '(not eligible)'}</option>
          )}
          {eligible.map((u) => <option key={u.id} value={u.id}>{u.name}{flag(u.id)}</option>)}
          {occasional.length > 0 && (
            <optgroup label="Occasional cover">
              {occasional.map((u) => <option key={u.id} value={u.id}>{u.name}{flag(u.id)}</option>)}
            </optgroup>
          )}
          {!previewOpt && <option value={LOCUM}>Locum / outside cover…</option>}
        </select>
        {a && !previewOpt && (
          <button
            className={`lock ${a.locked ? 'on' : ''}`}
            disabled={!canEdit}
            title={a.locked ? 'Locked: the optimizer keeps this. Click to unlock.' : 'Lock so the optimizer keeps this'}
            onClick={() => assign(shift.id, a.userId, !a.locked)}
          >
            {a.locked ? '🔒' : '🔓'}
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      {error && <div className="alert error">{error}</div>}
      <div className="card">
        <div className="row">
          {scopes.length > 1 && (
            <select value={scopeKey} onChange={(e) => setScopeKey(e.target.value)} aria-label="What to optimize">
              {scopes.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
            </select>
          )}
          {scopes.length > 0 && (
            <button className="primary" disabled={!editable || busy || !scope} onClick={optimize}>
              {busy ? 'Optimizing…' : `Optimize ${scopes.length === 1 && scope ? scope.label.toLowerCase() : ''}`.trim()}
            </button>
          )}
          {canCompare && (
            <button disabled={!editable || busy} onClick={compare} title="Work out three different weekend schedules and pick one">
              {comparing ? 'Working out options…' : 'Compare 3 weekend options'}
            </button>
          )}
          {comparing && <span className="muted small">This runs the optimizer several times and can take 10–20 seconds.</span>}
          {isViewer && <span className="muted small">View only</span>}
          {editable && schedule.assignments.length > 0 && scope && (
            <button
              onClick={() =>
                confirm(`Clear unlocked assignments for ${scope.label.toLowerCase()}?`) &&
                post(`/api/periods/${p.id}/assignments/clear`, scopeBody).then(reload)
              }
            >
              Clear unlocked
            </button>
          )}
          <span style={{ flex: 1 }} />
          <label className="row small muted">
            Highlight
            <select value={highlight} onChange={(e) => setHighlight(e.target.value)}>
              <option value="">Nobody</option>
              {pool.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </label>
        </div>
        {!published && liveServices.size > 0 && (
          <p className="muted small">
            Published on their own: <b>{schedule.services.filter((s) => liveServices.has(s.id)).map((s) => s.name).join(', ')}</b>. Optimize and
            Clear leave them alone; single-shift changes to them go live and are logged.
          </p>
        )}
        {published && (
          <p className="muted small">
            This schedule is published. You can still change a single shift: it goes live straight away and is recorded in the change
            log. Changed shifts are marked <span className="changed-mark">✎</span>. To re-optimize or clear, unpublish it on the Overview tab.
          </p>
        )}
        {summary && (
          <div
            className={`alert ${summary.unassignedShiftIds.length ? 'error' : summary.violations.some((v) => v.type !== 'unassigned') ? 'warn' : 'ok'}`}
            style={{ marginTop: 12, marginBottom: 0 }}
          >
            Optimized: {poolCount - summary.unassignedShiftIds.length} of {poolCount} shifts filled
            {locumCount > 0 && ` (plus ${locumCount} covered by locums)`},{' '}
            {summary.requestOutcomes.filter((o) => o.honored).length} of {summary.requestOutcomes.length} requests honored
            {!!summary.weekCount && `, ${summary.weekCount} team-weeks given to one surgeon`}
            {!!summary.coverCount && `, ${summary.coverCount} shifts cross-covered by another team`}
            {summary.routineCount > 0 && `, ${summary.routineCount} routine days applied`}.
            {summary.unassignedShiftIds.length > 0 && ' Some shifts could not be filled without breaking a rule. Fill them by hand or relax a rule.'}
            {(() => {
              const n = summary.violations.filter((v) => v.type !== 'unassigned').length;
              return n > 0 ? ` ${n} rule problem${n === 1 ? "" : "s"} in the schedule (red outlines; hover for details).` : '';
            })()}
          </div>
        )}
        <p className="muted small" style={{ marginBottom: 0 }}>
          Picking someone by hand locks that assignment, so re-optimizing works around it. Red outlines break a rule; hover for details.
        </p>
      </div>

      {options && (
        <OptimizeOptions
          data={data}
          options={options.list}
          scopeBody={options.body}
          previewing={previewRank}
          onPreview={(rank) => {
            setPreviewRank(rank);
            // Weekend-only options are easiest to judge on the Weekends view.
            if (rank !== null && options.body.kinds?.every((k) => k === 'weekend') && hasWeekend) setView('weekends');
          }}
          onCancel={() => {
            setOptions(null);
            setPreviewRank(null);
          }}
          onDone={() => {
            setOptions(null);
            setPreviewRank(null);
            reload();
          }}
        />
      )}
      {previewOpt && (
        <div className="alert warn preview-bar">
          <span>
            <b>Previewing option {previewOpt.rank}</b>
            {previewOpt.edited ? ` with ${previewOpt.edited} change${previewOpt.edited === 1 ? '' : 's'} by hand` : ''} — not saved. You can change
            its shifts below; <b>Use this one</b> saves it with your changes.
          </span>
          <button className="link" onClick={() => setPreviewRank(null)}>Show the saved schedule</button>
        </div>
      )}

      <div className="row no-print" style={{ marginBottom: 8 }}>
        <button className={view === 'calendar' ? 'primary' : ''} onClick={() => setView('calendar')}>Calendar</button>
        {hasWeekday && <button className={view === 'weekdays' ? 'primary' : ''} onClick={() => setView('weekdays')}>Weekdays</button>}
        {hasWeekend && <button className={view === 'weekends' ? 'primary' : ''} onClick={() => setView('weekends')}>Weekends</button>}
      </div>

      {view === 'calendar' && <CalendarView data={shown} highlight={highlight} filter={filter} />}

      {view === 'weekends' && (
        <WeekendTable data={shown} cell={cell} shiftById={shiftById} owner={owner} highlight={highlight} filter={filter} />
      )}

      {view === 'weekdays' && (
      <>
      {needsFilter(gridServices, filter) && <ServiceFilter services={gridServices} filter={filter} />}
      <div className="tabs" style={{ marginBottom: 8 }}>
        {months.map((m) => (
          <button key={m} className={m === month ? 'active' : ''} onClick={() => setMonth(m)}>{MONTH_NAMES[m]}</button>
        ))}
      </div>

      <div className="sched-wrap">
        <table className="sched">
          <thead>
            <tr>
              <th>Date</th>
              {services.map((s) => (
                <th key={s.id} colSpan={(s.coversWeekdayDay ? 1 : 0) + (s.coversWeekdayNight || s.coversWeekend ? 1 : 0)}>
                  <span className="svc-dot" style={{ background: s.color }} />
                  {s.name}
                </th>
              ))}
            </tr>
            <tr>
              <th />
              {services.flatMap((s) => [
                s.coversWeekdayDay && <th key={`${s.id}d`}>Day 7a–5p</th>,
                (s.coversWeekdayNight || s.coversWeekend) && <th key={`${s.id}n`}>Night 5p–7a / Weekend</th>,
              ])}
            </tr>
          </thead>
          <tbody>
            {weekdays.map((d) => {
              const dow = dayOfWeek(d);
              // Call a weekend or holiday block takes over from the teams.
              const blockAt = (time: string) =>
                schedule.shifts.find((x) => x.kind === 'weekend' && x.start <= `${d}T${time}` && x.end > `${d}T${time}`);
              const taken = (time: string) => (blockAt(time)?.holiday ? 'holiday' : 'weekend');
              // A mid-week holiday block shows on the day it starts. Weekend blocks show on Friday.
              const holidayBlock = (sid: string) =>
                schedule.shifts.find(
                  (x) => x.serviceId === sid && x.kind === 'weekend' && x.start.slice(0, 10) === d && dayOfWeek(x.date) !== 5,
                );
              const marks = schedule.calendarHolidays.filter((h) => h.date === d);
              return (
                <tr key={d} className={`${weekStart(d) === d ? 'week-start' : ''} ${marks.length ? 'holiday' : ''}`}>
                  <td className="date">
                    {longDate(d)}
                    {marks.map((h) => (
                      <div key={h.name} className="small">
                        ★ {h.name}
                        {h.observed && ' (observed)'}
                      </div>
                    ))}
                  </td>
                  {services.flatMap((s) => [
                    s.coversWeekdayDay && <td key={`${s.id}d`}>{cell(shiftById.get(`${s.id}:day:${d}`), taken('12:00'))}</td>,
                    (s.coversWeekdayNight || s.coversWeekend) && (
                      <td key={`${s.id}n`}>
                        {dow === 5 && s.coversWeekend
                          ? cell(shiftById.get(`${s.id}:weekend:${d}`), '')
                          : s.coversWeekend && holidayBlock(s.id)
                            ? cell(holidayBlock(s.id), '')
                            : cell(shiftById.get(`${s.id}:night:${d}`), s.coversWeekdayNight ? taken('20:00') : '')}
                      </td>
                    ),
                  ])}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      </>
      )}
    </>
  );
}

/** Every weekend block in the period on one page: who's on, who's away. */
function WeekendTable({
  data,
  cell,
  shiftById,
  owner,
  highlight,
  filter,
}: {
  data: PeriodData;
  cell: (shift: ScheduledShift | undefined, absorbedLabel: string) => React.ReactNode;
  shiftById: Map<string, ScheduledShift>;
  owner: Map<string, { userId: string }>;
  highlight: string;
  filter: ServiceFilterState;
}) {
  const { schedule, requests, users } = data;
  const allServices = sortServices(schedule.services.filter((s) => s.coversWeekend));
  const services = visible(allServices, filter);
  const weekends = schedule.shifts.filter((s) => s.kind === 'weekend');
  const fridays = [...new Set(weekends.map((s) => s.date))].sort();
  const nameOf = new Map(users.map((u) => [u.id, u.name]));
  const pool = users.filter((u) => u.active && u.takesCall && allServices.some((s) => u.serviceIds.includes(s.id)));

  pool.sort((a, b) => byLastName(a.name, b.name));
  const counts = new Map(pool.map((u) => [u.id, 0]));
  // Each surgeon's real weekends (Fridays), for the closest gap between two.
  const fridaysOf = new Map<string, string[]>();
  for (const s of weekends) {
    const a = owner.get(s.id);
    if (!a) continue;
    counts.set(a.userId, (counts.get(a.userId) ?? 0) + 1);
    if (dayOfWeek(s.date) === 5) fridaysOf.set(a.userId, [...(fridaysOf.get(a.userId) ?? []), s.date]);
  }
  const closest = (u: string) => {
    const d = [...new Set(fridaysOf.get(u) ?? [])].sort();
    const gaps = d.slice(1).map((x, i) => Math.round((Date.parse(x) - Date.parse(d[i])) / 6048e5));
    return gaps.length ? Math.min(...gaps) : null;
  };

  const awayLabels = (shift: Shift) => {
    const out: { text: string; strong: boolean }[] = [];
    for (const r of requests) {
      if (r.status === 'denied' || !touches(r, shift)) continue;
      const n = nameOf.get(r.userId) ?? r.userName;
      if (r.type === 'unavailable') out.push({ text: r.status === 'approved' ? n : `${n} (pending)`, strong: r.status === 'approved' });
      else if (r.type === 'prefer_off') out.push({ text: `${n} (prefers off)`, strong: false });
      else out.push({ text: `${n} wants it`, strong: false });
    }
    return out;
  };

  return (
    <>
      {needsFilter(allServices, filter) && <ServiceFilter services={allServices} filter={filter} />}
      <details className="card breakdown" open style={{ padding: 0 }}>
        <summary>Weekends by surgeon</summary>
        <table className="small">
          <thead>
            <tr>
              <th>Surgeon</th>
              <th className="num">Weekends</th>
              <th>Dates</th>
              <th className="num">Closest</th>
            </tr>
          </thead>
          <tbody>
            {pool.map((u) => {
              const gap = closest(u.id);
              const dates = [...new Set(fridaysOf.get(u.id) ?? [])].sort();
              return (
                <tr key={u.id} style={highlight === u.id ? { outline: '2px solid var(--accent)' } : undefined}>
                  <td>{u.name}</td>
                  <td className="num">{counts.get(u.id)}</td>
                  <td>{dates.map((d) => longDate(d, { weekday: false })).join(' · ') || <span className="muted">—</span>}</td>
                  <td className={`num ${gap !== null && gap < 2 ? 'bad-text' : ''}`} title={gap !== null && gap < 2 ? 'Back-to-back weekends' : undefined}>
                    {gap === null ? '—' : `${gap} wk`}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </details>
      <div className="sched-wrap">
        <table className="sched">
          <thead>
            <tr>
              <th>Weekend / holiday</th>
              <th>Hours</th>
              {services.map((s) => (
                <th key={s.id}>
                  <span className="svc-dot" style={{ background: s.color }} />
                  {s.name}
                </th>
              ))}
              <th>Away / requests</th>
            </tr>
          </thead>
          <tbody>
            {fridays.map((fri) => {
              const shifts = services.map((s) => shiftById.get(`${s.id}:weekend:${fri}`));
              const any = allServices.map((s) => shiftById.get(`${s.id}:weekend:${fri}`)).find(Boolean)!;
              const away = awayLabels(any);
              return (
                <tr key={fri} className={any.holiday ? 'holiday' : ''}>
                  <td className="date">
                    {longDate(fri)}
                    {any.holidayName && <div className="small">★ {any.holidayName}</div>}
                  </td>
                  <td className="small muted" style={{ whiteSpace: 'normal', minWidth: 220 }}>
                    {longSpan(any.start, any.end)}
                  </td>
                  {shifts.map((s, i) => <td key={services[i].id}>{cell(s, '—')}</td>)}
                  <td className="small" style={{ whiteSpace: 'normal' }}>
                    {away.length ? away.map((a, i) => (
                      <span key={i} className={a.strong ? '' : 'muted'}>{i > 0 && ', '}{a.text}</span>
                    )) : <span className="muted">—</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
