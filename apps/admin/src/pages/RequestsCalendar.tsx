import { addDays, byLastName, DAY_NAMES, dayOfWeek, eachDay, longDate, MONTH_NAMES, requestDates, type ShiftKind } from '@call-planner/core';
import { useState } from 'react';
import type { RequestRow } from '../api';
import { usePersisted } from '../usePersisted';
import type { PeriodData } from './Period';
import { sortServices } from './ServiceFilter';

const TYPE_LABEL: Record<RequestRow['type'], string> = { unavailable: 'Unavailable', prefer_off: 'Prefer off', prefer_on: 'Would like call' };
const KIND_LABEL: Record<ShiftKind, string> = { day: 'days', night: 'nights', weekend: 'weekends' };
const STATUSES: RequestRow['status'][] = ['pending', 'approved', 'denied'];

/**
 * Month calendar of requests, for deciding which time off can be approved:
 * each request shows on every day it covers, and each day shows how many
 * surgeons are still available (everyone, or one service's team) once
 * pending and approved "unavailable" requests are taken out.
 */
export function RequestsCalendar({
  data,
  canDecide,
  decide,
  onEdit,
}: {
  data: PeriodData;
  canDecide: boolean;
  decide: (r: RequestRow, status: RequestRow['status']) => void;
  onEdit?: (r: RequestRow) => void;
}) {
  const p = data.schedule.period;
  const months = [...new Set(eachDay(p.startDate, p.endDate).map((d) => d.slice(0, 7)))];
  // Open on the first month with a pending request, else the first month.
  const [month, setMonth] = usePersisted(
    `requests-month:${p.id}`,
    () => {
      const firstPending = data.requests.filter((r) => r.status === 'pending').map((r) => r.startDate).sort()[0];
      const m = firstPending?.slice(0, 7);
      return m && months.includes(m) ? m : months[0];
    },
    (v) => typeof v === 'string' && months.includes(v),
  );
  const [serviceId, setServiceId] = usePersisted('requests-calendar-service', '', (v) => typeof v === 'string');
  const [show, setShow] = useState<Set<RequestRow['status']>>(new Set(['pending', 'approved']));
  const [warnBelow, setWarnBelow] = useState(2);
  const [selected, setSelected] = useState<string | null>(null);

  const services = sortServices(data.schedule.services.filter((s) => data.schedule.shifts.some((x) => x.serviceId === s.id)));
  const pool = data.users.filter((u) => u.active && u.takesCall && !u.occasional && (!serviceId || u.serviceIds.includes(serviceId)));
  const inPool = new Set(pool.map((u) => u.id));
  const requests = data.requests.filter((r) => inPool.has(r.userId));
  const shown = requests.filter((r) => show.has(r.status));
  const on = (r: RequestRow, d: string) => r.startDate <= d && d <= r.endDate;
  /** Surgeons in scope with no pending/approved "unavailable" request on this day. */
  const available = (d: string) =>
    pool.length - new Set(requests.filter((r) => r.type === 'unavailable' && r.status !== 'denied' && on(r, d)).map((r) => r.userId)).size;
  const holidays = new Map(data.schedule.calendarHolidays.map((h) => [h.date, h.name]));
  const sel = data.requests.find((r) => r.id === selected);

  const first = `${month}-01`;
  const cells: (string | null)[] = Array(dayOfWeek(first)).fill(null); // Sunday-first
  for (let d = first; d.startsWith(month); d = addDays(d, 1)) cells.push(d);
  while (cells.length % 7) cells.push(null);
  const pendingIn = (m: string) => requests.filter((r) => r.status === 'pending' && r.startDate.slice(0, 7) <= m && r.endDate.slice(0, 7) >= m).length;

  return (
    <div className="calendar">
      <div className="tabs" style={{ marginBottom: 8 }}>
        {months.map((m) => (
          <button key={m} className={m === month ? 'active' : ''} onClick={() => setMonth(m)}>
            {MONTH_NAMES[Number(m.slice(5)) - 1]}
            {pendingIn(m) > 0 && <span className="badge pending" style={{ marginLeft: 6 }}>{pendingIn(m)}</span>}
          </button>
        ))}
      </div>
      <div className="row small" style={{ marginBottom: 8, gap: 16 }}>
        <label className="row" style={{ gap: 6 }}>
          Coverage for
          <select value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
            <option value="">Everyone who takes call</option>
            {services.map((s) => <option key={s.id} value={s.id}>{s.name} team</option>)}
          </select>
        </label>
        <span className="row" style={{ gap: 10 }}>
          Show
          {STATUSES.map((st) => (
            <label key={st} className="check">
              <input
                type="checkbox"
                checked={show.has(st)}
                onChange={(e) => {
                  const next = new Set(show);
                  if (e.target.checked) next.add(st);
                  else next.delete(st);
                  setShow(next);
                }}
              />
              {st[0].toUpperCase() + st.slice(1)}
            </label>
          ))}
        </span>
        <label className="row" style={{ gap: 6 }}>
          Flag days with fewer than
          <input type="number" min={0} max={99} value={warnBelow} onChange={(e) => setWarnBelow(Number(e.target.value))} style={{ width: 56 }} />
          available
        </label>
      </div>
      <div className="row small" style={{ marginBottom: 8, gap: 12 }}>
        <span className="req-chip unavailable">Unavailable</span>
        <span className="req-chip prefer_off">Prefer off</span>
        <span className="req-chip prefer_on">Would like call</span>
        <span className="muted">Outlined = pending · filled = approved · struck through = denied</span>
      </div>

      <div className="cal-grid">
        {DAY_NAMES.map((d) => <div key={d} className="cal-head">{d}</div>)}
        {cells.map((d, i) => {
          if (!d) return <div key={i} className="cal-cell empty" />;
          const inPeriod = d >= p.startDate && d <= p.endDate;
          const today = shown.filter((r) => on(r, d)).sort((a, b) => byLastName(a.userName, b.userName));
          const avail = available(d);
          return (
            <div key={d} className={`cal-cell ${dayOfWeek(d) % 6 === 0 ? 'wknd' : ''} ${holidays.has(d) ? 'holiday' : ''}`}>
              <div className="row" style={{ justifyContent: 'space-between', gap: 4, flexWrap: 'nowrap' }}>
                <span className="cal-date">{Number(d.slice(8))}</span>
                {inPeriod && (
                  <span
                    className={`badge ${avail < warnBelow ? 'bad' : 'ok'}`}
                    title={`${avail} of ${pool.length} ${serviceId ? 'on this team' : 'surgeons'} have no pending or approved time off`}
                    style={{ fontSize: 11 }}
                  >
                    {avail}/{pool.length}
                  </span>
                )}
              </div>
              {holidays.has(d) && <span className="cal-holiday">★ {holidays.get(d)}</span>}
              {today.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className={`req-chip ${r.type} ${r.status} ${selected === r.id ? 'sel' : ''}`}
                  title={`${r.userName}: ${TYPE_LABEL[r.type]} (${r.status}), ${requestDates(r)}${r.note ? ` — ${r.note}` : ''}`}
                  onClick={() => setSelected(selected === r.id ? null : r.id)}
                >
                  {r.userName.replace(/^Dr\.?\s+/, '')}
                  {r.shiftKinds?.length ? <span className="small"> ({r.shiftKinds.map((k) => KIND_LABEL[k]).join(', ')})</span> : null}
                </button>
              ))}
            </div>
          );
        })}
      </div>

      {sel && (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div>
              <b>{sel.userName}</b> · {TYPE_LABEL[sel.type]} · {requestDates(sel)}
              {sel.shiftKinds?.length ? ` · only ${sel.shiftKinds.map((k) => KIND_LABEL[k]).join(' and ')}` : ''}{' '}
              <span className={`badge ${sel.status}`}>{sel.status}</span>
              {sel.note && <div className="small muted">“{sel.note}”</div>}
              {sel.type === 'unavailable' && (
                <div className="small muted" style={{ marginTop: 4 }}>
                  Fewest available while they’re off:{' '}
                  {(() => {
                    const days = eachDay(sel.startDate, sel.endDate).filter((d) => d >= p.startDate && d <= p.endDate);
                    if (!days.length) return '—';
                    const worst = days.reduce((w, d) => (available(d) < available(w) ? d : w), days[0]);
                    return `${available(worst)} of ${pool.length} on ${longDate(worst)}`;
                  })()}
                </div>
              )}
            </div>
            {canDecide && (
              <div className="row" style={{ flexWrap: 'nowrap' }}>
                {sel.status !== 'approved' && <button className="primary" onClick={() => decide(sel, 'approved')}>Approve</button>}
                {sel.status !== 'denied' && <button onClick={() => decide(sel, 'denied')}>Deny</button>}
                {sel.status !== 'pending' && <button className="link" onClick={() => decide(sel, 'pending')}>Back to pending</button>}
                {onEdit && <button className="link" onClick={() => onEdit(sel)}>Edit</button>}
              </div>
            )}
          </div>
        </div>
      )}
      <p className="muted small">
        The number on each day is how many {serviceId ? 'of that team' : 'surgeons who take call'} have no pending or approved
        “unavailable” request then. Click a name to see the request{canDecide ? ' and approve or deny it' : ''}.
      </p>
    </div>
  );
}
