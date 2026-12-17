import { byLastName, requestDates, timeOfDay, type ShiftKind } from '@call-planner/core';
import { useEffect, useRef, useState } from 'react';
import { del, patch, post, put, type RequestRow } from '../api';
import { useMe } from '../me';
import { usePersisted } from '../usePersisted';
import type { PeriodData } from './Period';
import { RequestsCalendar } from './RequestsCalendar';

export const TYPE_LABEL: Record<RequestRow['type'], string> = {
  unavailable: 'Unavailable',
  prefer_off: 'Prefer off',
  prefer_on: 'Prefer on',
};

type SortKey = 'surgeon' | 'dates';
const SORT_KEY = 'call-planner-requests-sort';

const KIND_LABEL: Record<ShiftKind, string> = { day: 'Days', night: 'Nights', weekend: 'Weekends' };

export function RequestsTab({ data, reload }: { data: PeriodData; reload: () => void }) {
  const p = data.schedule.period;
  const { isSuper } = useMe();
  const [filter, setFilter] = usePersisted<'all' | RequestRow['status']>('requests-filter', 'pending', (v) => ['all', 'pending', 'approved', 'denied'].includes(v as string));
  const [view, setView] = usePersisted<'list' | 'calendar'>('requests-view', 'list', (v) => v === 'list' || v === 'calendar');
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<RequestRow | null>(null);
  const outcomes = new Map(data.report.requestOutcomes.map((o) => [o.requestId, o]));
  const [sort, setSort] = useState<{ by: SortKey; desc: boolean }>(() => {
    try {
      return JSON.parse(localStorage.getItem(SORT_KEY) ?? '') as { by: SortKey; desc: boolean };
    } catch {
      return { by: 'dates', desc: false };
    }
  });
  const sortBy = (by: SortKey) => {
    const next = { by, desc: sort.by === by ? !sort.desc : false };
    setSort(next);
    try {
      localStorage.setItem(SORT_KEY, JSON.stringify(next));
    } catch {
      /* not remembered */
    }
  };
  const byDates = (a: RequestRow, b: RequestRow) =>
    a.startDate.localeCompare(b.startDate) || (a.startTime ?? '').localeCompare(b.startTime ?? '') || a.endDate.localeCompare(b.endDate);
  const rows = data.requests
    .filter((r) => filter === 'all' || r.status === filter)
    .sort((a, b) => {
      const c = sort.by === 'surgeon' ? byLastName(a.userName, b.userName) || byDates(a, b) : byDates(a, b) || byLastName(a.userName, b.userName);
      return sort.desc ? -c : c;
    });
  const header = (by: SortKey, label: string) => (
    <th>
      <button className="link sort-head" onClick={() => sortBy(by)} title={`Sort by ${label.toLowerCase()}`}>
        {label} <span className={sort.by === by ? '' : 'muted'}>{sort.by === by ? (sort.desc ? '▼' : '▲') : '↕'}</span>
      </button>
    </th>
  );

  const act = (fn: () => Promise<unknown>) => async () => {
    setError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const decide = (r: RequestRow, status: RequestRow['status']) => act(() => patch(`/api/requests/${r.id}`, { status }));

  return (
    <>
      {error && <div className="alert error">{error}</div>}
      <div className="tabs" style={{ marginBottom: 12 }}>
        <button className={view === 'list' ? 'active' : ''} onClick={() => setView('list')}>List</button>
        <button className={view === 'calendar' ? 'active' : ''} onClick={() => setView('calendar')}>Calendar</button>
      </div>
      {view === 'calendar' && (
        <div className="card">
          <RequestsCalendar data={data} canDecide={isSuper} decide={(r, status) => decide(r, status)()} onEdit={isSuper ? setEditing : undefined} />
        </div>
      )}
      {view === 'list' && <div className="card">
        <p className="muted small" style={{ marginTop: 0 }}>
          <b>Approved “unavailable”</b> requests are never scheduled. Pending ones, and all “prefer” requests, are honored whenever the
          schedule allows.
        </p>
        <div className="row" style={{ marginBottom: 12 }}>
          {(['pending', 'approved', 'denied', 'all'] as const).map((f) => (
            <button key={f} className={filter === f ? 'primary' : ''} onClick={() => setFilter(f)}>
              {f[0].toUpperCase() + f.slice(1)} ({f === 'all' ? data.requests.length : data.requests.filter((r) => r.status === f).length})
            </button>
          ))}
        </div>
        <table>
          <thead>
            <tr>
              {header('surgeon', 'Surgeon')}
              <th>Type</th>
              {header('dates', 'Dates')}
              <th>Applies to</th>
              <th>Note</th>
              <th>Status</th>
              <th>In schedule</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const o = outcomes.get(r.id);
              return (
                <tr key={r.id}>
                  <td>{r.userName}</td>
                  <td>{TYPE_LABEL[r.type]}</td>
                  <td>{requestDates(r)}</td>
                  <td>{r.shiftKinds?.length ? r.shiftKinds.map((k) => KIND_LABEL[k]).join(', ') : 'All call'}</td>
                  <td className="small">{r.note}</td>
                  <td><span className={`badge ${r.status}`}>{r.status}</span></td>
                  <td>
                    {o && data.schedule.assignments.length > 0 ? (
                      o.honored ? <span className="badge ok">Honored</span> : <span className="badge bad" title={o.conflictingShiftIds.join('\n')}>Not met</span>
                    ) : <span className="muted">—</span>}
                  </td>
                  <td>
                    {isSuper && <div className="row" style={{ flexWrap: 'nowrap' }}>
                      {r.status !== 'approved' && <button onClick={decide(r, 'approved')}>Approve</button>}
                      {r.status !== 'denied' && <button onClick={decide(r, 'denied')}>Deny</button>}
                      <button className="link" onClick={() => setEditing(r)}>Edit</button>
                      <button className="link danger" onClick={() => confirm('Delete this request?') && act(() => del(`/api/requests/${r.id}`))()}>Delete</button>
                    </div>}
                  </td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={8} className="muted">No {filter === 'all' ? '' : filter} requests.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>}
      {isSuper && (
        <RequestForm
          key={editing?.id ?? 'new'}
          data={data}
          editing={editing}
          onDone={() => {
            setEditing(null);
            reload();
          }}
          onCancel={() => setEditing(null)}
          periodStart={p.startDate}
          periodEnd={p.endDate}
          periodId={p.id}
        />
      )}
    </>
  );
}

const KINDS: ShiftKind[] = ['day', 'night', 'weekend'];

/** Add a request for a surgeon, or change one (type, dates, start time, which call, note). */
function RequestForm({ data, editing, onDone, onCancel, periodId, periodStart, periodEnd }: {
  data: PeriodData;
  editing: RequestRow | null;
  onDone: () => void;
  onCancel: () => void;
  periodId: string;
  periodStart: string;
  periodEnd: string;
}) {
  const pool = data.users.filter((u) => u.active && (u.takesCall || u.id === editing?.userId));
  const blank = { userId: '', type: 'unavailable' as RequestRow['type'], startDate: '', endDate: '', startTime: '', shiftKinds: [] as ShiftKind[], note: '' };
  const [form, setForm] = useState(
    editing
      ? { userId: editing.userId, type: editing.type, startDate: editing.startDate, endDate: editing.endDate, startTime: editing.startTime ?? '', shiftKinds: editing.shiftKinds ?? [], note: editing.note ?? '' }
      : blank,
  );
  const [error, setError] = useState<string | null>(null);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (editing) card.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [editing]);
  // Requests may run into the first weekend of the next schedule.
  const lastDay = new Date(Date.parse(`${periodEnd}T00:00:00Z`) + 3 * 864e5).toISOString().slice(0, 10);

  const submit = async () => {
    setError(null);
    const body = { ...form, endDate: form.endDate || form.startDate };
    try {
      if (editing) {
        const { userId: _, ...changes } = body;
        await put(`/api/requests/${editing.id}`, changes);
      } else {
        await post('/api/requests', { ...body, periodId });
        setForm({ ...blank, userId: form.userId, type: form.type });
      }
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const toggleKind = (k: ShiftKind) =>
    setForm({ ...form, shiftKinds: form.shiftKinds.includes(k) ? form.shiftKinds.filter((x) => x !== k) : [...form.shiftKinds, k] });

  return (
    <div className="card" ref={card} style={editing ? { outline: '2px solid var(--accent)' } : undefined}>
      <h2>{editing ? `Change ${editing.userName}’s request` : 'Add a request for a surgeon'}</h2>
      <p className="muted small">
        {editing
          ? `It stays ${editing.status}. The schedule isn’t changed until you optimize again.`
          : 'For time off you already know about (vacation, conferences). It goes into the list above as pending, like a request from the app; approve it there once you’ve checked coverage.'}
      </p>
      {error && <div className="alert error">{error}</div>}
      <div className="row">
        <select value={form.userId} disabled={!!editing} onChange={(e) => setForm({ ...form, userId: e.target.value })}>
          <option value="">Surgeon…</option>
          {pool.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as RequestRow['type'] })}>
          {Object.entries(TYPE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <input type="date" min={periodStart} max={lastDay} value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
        <label className="row small muted" title="Leave empty for the whole first day. 17:00 means off from 5 PM, so a day shift that day can still be scheduled.">
          from
          <input type="time" step={1800} value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} style={{ width: 110 }} />
          {form.startTime ? (
            <button type="button" className="link" onClick={() => setForm({ ...form, startTime: '' })}>whole day</button>
          ) : (
            <button type="button" className="link" onClick={() => setForm({ ...form, startTime: '17:00' })}>5 PM</button>
          )}
        </label>
        <span className="muted">to</span>
        <input type="date" min={form.startDate || periodStart} max={lastDay} value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} />
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <span className="small muted">Applies to</span>
        {KINDS.map((k) => (
          <label key={k} className="row small">
            <input type="checkbox" checked={form.shiftKinds.includes(k)} onChange={() => toggleKind(k)} />
            {KIND_LABEL[k]}
          </label>
        ))}
        <span className="small muted">{form.shiftKinds.length ? '' : '(none ticked = all call)'}</span>
        <input placeholder="Note" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} style={{ flex: 1 }} />
        <button className="primary" disabled={!form.userId || !form.startDate} onClick={submit}>{editing ? 'Save changes' : 'Add'}</button>
        {editing && <button onClick={onCancel}>Cancel</button>}
      </div>
      {form.startTime && form.startDate && (
        <p className="small muted" style={{ marginBottom: 0 }}>
          {requestDates({ ...form, endDate: form.endDate || form.startDate })}: shifts that end by {timeOfDay(`${form.startDate}T${form.startTime}`)} on the first day (like a day shift) can still be scheduled.
        </p>
      )}
    </div>
  );
}
