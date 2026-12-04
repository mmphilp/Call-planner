import { longDate } from '@call-planner/core';
import { useState } from 'react';
import { post } from '../api';
import type { PeriodData } from './Period';

export interface ScheduleOption {
  rank: number;
  cost: number;
  assignments: { shiftId: string; userId: string }[];
  changedFromBest: number;
  unassigned: number;
  requests: { honored: number; total: number };
  weekends: { minGapWeeks: number; avgGapWeeks: number; spread: number } | null;
  longestRun: number;
}

type Shift = PeriodData['schedule']['shifts'][number];

/**
 * Side-by-side candidate schedules from the optimizer: what each means for
 * time off, weekend spacing and balance, with each surgeon's weekends.
 * Nothing changes until one is picked.
 */
export function OptimizeOptions({
  data,
  options,
  scopeBody,
  onDone,
  onCancel,
}: {
  data: PeriodData;
  options: ScheduleOption[];
  scopeBody: { serviceIds?: string[]; kinds?: string[] };
  onDone: () => void;
  onCancel: () => void;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shiftById = new Map(data.schedule.shifts.map((s) => [s.id, s]));
  const nameOf = new Map(data.users.map((u) => [u.id, u.name]));

  const apply = async (o: ScheduleOption) => {
    setBusy(true);
    setError(null);
    try {
      await post(`/api/periods/${data.schedule.period.id}/optimize/apply`, { ...scopeBody, assignments: o.assignments });
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  /** Each surgeon's weekends (Fridays) in an option, with the closest gap. */
  const weekendsBy = (o: ScheduleOption) => {
    const m = new Map<string, string[]>();
    for (const a of o.assignments) {
      const s = shiftById.get(a.shiftId) as Shift | undefined;
      if (s?.kind === 'weekend' && new Date(`${s.date}T12:00Z`).getUTCDay() === 5) m.set(a.userId, [...(m.get(a.userId) ?? []), s.date]);
    }
    return [...m]
      .map(([u, dates]) => {
        dates.sort();
        const gaps = dates.slice(1).map((d, i) => Math.round((Date.parse(d) - Date.parse(dates[i])) / 6048e5));
        return { u, name: nameOf.get(u) ?? '?', dates, min: gaps.length ? Math.min(...gaps) : null };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  };
  const best = (pick: (o: ScheduleOption) => number | undefined, high: boolean) => {
    const vals = options.map(pick).filter((v): v is number => v !== undefined);
    return vals.length ? (high ? Math.max(...vals) : Math.min(...vals)) : undefined;
  };
  const bestHonored = best((o) => o.requests.honored, true);
  const bestMinGap = best((o) => o.weekends?.minGapWeeks, true);
  const bestSpread = best((o) => o.weekends?.spread, false);
  const bestRun = best((o) => o.longestRun || undefined, false);
  const mark = (good: boolean) => (good && options.length > 1 ? 'opt-best' : '');

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>Pick a schedule</h3>
        <button className="link" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
      <p className="muted small">
        Each option keeps locked shifts and approved time off. Nothing changes until you pick one. Best value in each row is
        highlighted.
      </p>
      {error && <div className="alert error">{error}</div>}
      <div className="opt-grid" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
        {options.map((o) => (
          <div key={o.rank} className="opt-card">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <b>Option {o.rank}</b>
              {o.rank === 1 ? <span className="badge ok">Best overall</span> : <span className="small muted">{o.changedFromBest} shifts differ</span>}
            </div>
            <dl className="opt-metrics">
              <dt>Time-off requests kept</dt>
              <dd className={mark(o.requests.honored === bestHonored)}>
                {o.requests.total ? `${o.requests.honored} of ${o.requests.total}` : 'None in scope'}
              </dd>
              {o.weekends && (
                <>
                  <dt>Closest weekends for anyone</dt>
                  <dd className={mark(o.weekends.minGapWeeks === bestMinGap)}>{o.weekends.minGapWeeks} weeks apart</dd>
                  <dt>Average time between weekends</dt>
                  <dd>{o.weekends.avgGapWeeks} weeks</dd>
                  <dt>Weekend balance</dt>
                  <dd className={mark(o.weekends.spread === bestSpread)}>
                    {o.weekends.spread < 1 ? 'Even' : `Within ${o.weekends.spread} of fair share`}
                  </dd>
                </>
              )}
              {o.longestRun > 0 && (
                <>
                  <dt>Longest run on one team’s weekday call</dt>
                  <dd className={mark(o.longestRun === bestRun)}>{o.longestRun} day{o.longestRun > 1 ? 's' : ''} in a row</dd>
                </>
              )}
              {o.unassigned > 0 && (
                <>
                  <dt>Left open</dt>
                  <dd className="bad-text">{o.unassigned} shifts</dd>
                </>
              )}
            </dl>
            <div className="row">
              <button className="primary" disabled={busy} onClick={() => apply(o)}>{busy ? 'Saving…' : 'Use this one'}</button>
              {o.weekends && (
                <button className="link" onClick={() => setOpen(open === o.rank ? null : o.rank)}>
                  {open === o.rank ? 'Hide weekends' : 'Show weekends'}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      {open !== null && (
        <table className="small" style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th>Option {open}</th>
              <th>Weekends</th>
              <th>Closest</th>
            </tr>
          </thead>
          <tbody>
            {weekendsBy(options.find((o) => o.rank === open)!).map((r) => (
              <tr key={r.u}>
                <td>{r.name}</td>
                <td>{r.dates.map((d) => longDate(d, { weekday: false })).join(' · ')}</td>
                <td>{r.min === null ? '—' : `${r.min} wk`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
