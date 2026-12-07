import { useState } from 'react';
import { post } from '../api';
import type { PeriodData } from './Period';

export interface ScheduleOption {
  rank: number;
  cost: number;
  assignments: { shiftId: string; userId: string }[];
  /** The whole schedule with this option in place (including cross-cover), for previewing. */
  preview: { shiftId: string; userId: string; locked?: boolean; source?: 'backup' }[];
  changedFromBest: number;
  unassigned: number;
  requests: { honored: number; total: number };
  weekends: { minGapWeeks: number; avgGapWeeks: number; spread: number } | null;
  longestRun: number;
  longestWeekRun: number;
  /** Shifts changed by hand while previewing (the numbers above are from before). */
  edited?: number;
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
  previewing,
  onPreview,
}: {
  data: PeriodData;
  options: ScheduleOption[];
  scopeBody: { serviceIds?: string[]; kinds?: string[] };
  onDone: () => void;
  onCancel: () => void;
  previewing: number | null;
  onPreview: (rank: number | null) => void;
}) {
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

  const best = (pick: (o: ScheduleOption) => number | undefined, high: boolean) => {
    const vals = options.map(pick).filter((v): v is number => v !== undefined);
    return vals.length ? (high ? Math.max(...vals) : Math.min(...vals)) : undefined;
  };
  const bestHonored = best((o) => o.requests.honored, true);
  const bestMinGap = best((o) => o.weekends?.minGapWeeks, true);
  const bestSpread = best((o) => o.weekends?.spread, false);
  const bestRun = best((o) => o.longestRun || undefined, false);
  const bestWeekRun = best((o) => o.longestWeekRun || undefined, false);
  const mark = (good: boolean) => (good && options.length > 1 ? 'opt-best' : '');

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>Pick a schedule</h3>
        <button className="link" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
      <p className="muted small">
        Each option keeps locked shifts, occasional cover and approved time off. Nothing changes until you pick one. The best
        value in each row is ticked.
      </p>
      {error && <div className="alert error">{error}</div>}
      <div className="opt-grid" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
        {options.map((o) => (
          <div key={o.rank} className="opt-card">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <b>Option {o.rank}</b>
              {o.edited ? (
                <span className="badge warn" title="Changed by hand while previewing; the numbers are from before your changes">
                  {o.edited} change{o.edited === 1 ? '' : 's'} by hand
                </span>
              ) : o.rank === 1 ? (
                <span className="badge ok">Best overall</span>
              ) : (
                <span className="small muted">{o.changedFromBest} shifts differ</span>
              )}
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
                  <dt>Most days in a row on one team’s weekday call</dt>
                  <dd className={mark(o.longestRun === bestRun)}>{o.longestRun} day{o.longestRun > 1 ? 's' : ''}</dd>
                </>
              )}
              {o.longestWeekRun > 0 && (
                <>
                  <dt>Most weeks in a row (week-long teams)</dt>
                  <dd className={mark(o.longestWeekRun === bestWeekRun)}>{o.longestWeekRun} week{o.longestWeekRun > 1 ? 's' : ''}</dd>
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
              <button className={previewing === o.rank ? 'active-toggle' : ''} onClick={() => onPreview(previewing === o.rank ? null : o.rank)}>
                {previewing === o.rank ? 'Previewing ✓' : 'Preview'}
              </button>
            </div>
          </div>
        ))}
      </div>
      <p className="muted small" style={{ marginBottom: 0 }}>
        <b>Preview</b> shows an option in the calendar and tables below, with each surgeon’s weekends and closest gap. You can change its
        shifts there by hand before you use it. Nothing is saved until <b>Use this one</b>.
      </p>
    </div>
  );
}
