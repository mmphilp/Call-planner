import { Redirect, router } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';
import { ApprovalCard } from '@/components/ApprovalCard';
import { MyCalendar, shiftsOnDay } from '@/components/MyCalendar';
import { Badge, Card, Chip, Empty, ErrorText, Screen, SectionHeader, T, useApi } from '@/components/ui';
import { api, inReview, type MyApproval, type MyShift, type Period, type ShiftKind } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { holidayMap, kindLabel, monthLabel, nowLocal, shiftSpan, longDate, todayStr } from '@/lib/format';
import { useTheme } from '@/lib/theme';

/** YYYY-MM, moved by whole months. */
function shiftMonth(month: string, delta: number) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

const KIND_FILTERS: { value: ShiftKind; label: string }[] = [
  { value: 'day', label: 'Days' },
  { value: 'night', label: 'Nights' },
  { value: 'weekend', label: 'Weekends' },
];

/** A tick box with its label; the whole thing is tappable. */
function Check({ label, checked, onPress }: { label: string; checked: boolean; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      hitSlop={8}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
    >
      <View
        style={{
          width: 20,
          height: 20,
          borderRadius: 4,
          borderWidth: 2,
          borderColor: checked ? t.accent : t.border,
          backgroundColor: checked ? t.accent : t.card,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {checked && <T size={13} bold style={{ color: t.accentText, lineHeight: 15 }}>✓</T>}
      </View>
      <T>{label}</T>
    </Pressable>
  );
}

export default function MyCallScreen() {
  const { user } = useAuth();
  const t = useTheme();
  const thisMonth = todayStr().slice(0, 7);
  // All your shifts, past and future, so the calendar and Past list can go back in time.
  const { data, error, refreshing, refresh, reload } = useApi(async () => {
    const [shifts, periods, approvals] = await Promise.all([
      api<MyShift[]>('GET', '/api/me/shifts'),
      api<Period[]>('GET', '/api/periods'),
      api<MyApproval[]>('GET', '/api/me/approvals'),
    ]);
    return { shifts, periods, approvals };
  });
  const [mode, setMode] = useState<'list' | 'past' | 'calendar'>('list');
  const [month, setMonth] = useState(thisMonth);
  const [day, setDay] = useState<string | null>(todayStr());
  // Which kinds of call to show (all of them unless unticked).
  const [kinds, setKinds] = useState<Set<ShiftKind>>(new Set(['day', 'night', 'weekend']));
  const toggleKind = (k: ShiftKind) => {
    const next = new Set(kinds);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setKinds(next);
  };
  const holidays = useMemo(() => holidayMap(data?.periods.flatMap((p) => p.calendarHolidays ?? [])), [data]);
  // View-only accounts have no call of their own.
  if (user?.role === 'viewer') return <Redirect href="/schedule" />;

  const everything = data?.shifts ?? [];
  const all = everything.filter((s) => kinds.has(s.kind));
  const filtered = kinds.size < 3;
  const shifts = all.filter((s) => s.end >= todayStr());
  // Past shifts, most recent first, by month.
  const past = all.filter((s) => s.end < todayStr()).reverse();
  const pastByMonth = new Map<string, MyShift[]>();
  for (const s of past) pastByMonth.set(monthLabel(s.date), [...(pastByMonth.get(monthLabel(s.date)) ?? []), s]);
  const months = [...all.flatMap((s) => [s.start.slice(0, 7), s.end.slice(0, 7)]), thisMonth].sort();
  const firstMonth = months[0];
  const lastMonth = months.at(-1)!;
  // "Next up" is only for a final (published) shift; proposed ones are listed like the rest.
  const next = shifts[0] && !shifts[0].proposed ? shifts[0] : undefined;
  const rest = next ? shifts.slice(1) : shifts;
  const byMonth = new Map<string, MyShift[]>();
  for (const s of rest) {
    const key = monthLabel(s.date);
    byMonth.set(key, [...(byMonth.get(key) ?? []), s]);
  }
  const weekends = shifts.filter((s) => s.kind === 'weekend').length;
  const proposed = shifts.some((s) => s.proposed);

  return (
    <Screen
      title="My Call"
      subtitle={user?.name}
      refreshing={refreshing}
      onRefresh={refresh}
    >
      <ErrorText message={error} />
      {/* Schedules out for review: approve your own call (surgeons who take call). */}
      {user?.takesCall &&
        data?.periods
          .filter((p) => inReview(p))
          .map((p) => (
            <ApprovalCard key={p.id} period={p} approval={data.approvals.find((a) => a.periodId === p.id)} onChange={reload} />
          ))}
      {proposed && (
        <T muted size={13}>
          Shifts marked Proposed aren’t final yet: tap one to flag a problem. Anything in the group schedule can be flagged from the
          Schedule tab.
        </T>
      )}
      {data && mode === 'list' && !shifts.length && !filtered && (
        <Empty title="No upcoming call" body="Your shifts appear here once the scheduler publishes the schedule." />
      )}
      {everything.length > 0 && (
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Chip label="Upcoming" selected={mode === 'list'} onPress={() => setMode('list')} />
          <Chip label="Past" selected={mode === 'past'} onPress={() => setMode('past')} />
          <Chip label="Calendar" selected={mode === 'calendar'} onPress={() => setMode('calendar')} />
        </View>
      )}
      {everything.length > 0 && (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 16 }}>
          <T muted size={13}>Show</T>
          {KIND_FILTERS.map((k) => (
            <Check key={k.value} label={k.label} checked={kinds.has(k.value)} onPress={() => toggleKind(k.value)} />
          ))}
        </View>
      )}
      {data && filtered && ((mode === 'list' && !shifts.length) || (mode === 'past' && !past.length)) && (
        <Empty
          title={kinds.size ? `No ${mode === 'list' ? 'upcoming' : 'past'} ${KIND_FILTERS.filter((k) => kinds.has(k.value)).map((k) => k.label.toLowerCase()).join(' or ')}` : 'Nothing ticked'}
          body="Tick Days, Nights or Weekends above to see more of your call."
        />
      )}
      {mode === 'calendar' && all.length > 0 && (
        <>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Pressable onPress={() => setMonth(shiftMonth(month, -1))} hitSlop={12} disabled={month <= firstMonth}>
              <T bold style={{ color: t.accent, opacity: month <= firstMonth ? 0.3 : 1 }}>‹ Prev</T>
            </Pressable>
            <T bold>{monthLabel(`${month}-01`)}</T>
            <Pressable onPress={() => setMonth(shiftMonth(month, 1))} hitSlop={12} disabled={month >= lastMonth}>
              <T bold style={{ color: t.accent, opacity: month >= lastMonth ? 0.3 : 1 }}>Next ›</T>
            </Pressable>
          </View>
          <MyCalendar month={month} shifts={all} selected={day} onSelect={setDay} holidays={holidays} />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12, justifyContent: 'center' }}>
            <T muted size={12}>D day · N night · W weekend/holiday</T>
            {all.some((s) => s.proposed) && <T muted size={12}>Outlined = proposed</T>}
            {[...holidays.keys()].some((d) => d.startsWith(month)) && (
              <T muted size={12}><T size={12} style={{ color: t.warn }}>★</T> Holiday</T>
            )}
          </View>
          {day && day.startsWith(month) && (
            <View style={{ gap: 8 }}>
              <SectionHeader>
                {longDate(day)}
                {day === todayStr() ? ' · Today' : ''}
                {holidays.has(day) ? ` · ★ ${holidays.get(day)}` : ''}
              </SectionHeader>
              {shiftsOnDay(all, day).length ? (
                shiftsOnDay(all, day).map((s) => <ShiftRow key={s.id} shift={s} />)
              ) : (
                <Card><T muted>You’re not on call.</T></Card>
              )}
            </View>
          )}
        </>
      )}
      {mode === 'list' && next && (
        <Pressable accessibilityRole="button" onPress={() => openShift(next)}>
        <Card style={{ backgroundColor: t.accent, borderColor: t.accent }}>
          <T size={13} bold style={{ color: t.accentText, opacity: 0.85 }}>
            NEXT UP
          </T>
          <T size={24} bold style={{ color: t.accentText, marginTop: 4 }}>
            {longDate(next.date)}
          </T>
          <T size={17} style={{ color: t.accentText, marginTop: 2 }}>
            {next.serviceName} · {kindLabel(next)}
          </T>
          <T style={{ color: t.accentText, opacity: 0.85, marginTop: 2 }}>{shiftSpan(next)}</T>
        </Card>
        </Pressable>
      )}
      {mode === 'list' && shifts.length > 0 && (
        <T muted>
          {shifts.length} upcoming shifts, including {weekends} weekend{weekends === 1 ? '' : 's'}
        </T>
      )}
      {mode === 'list' && [...byMonth].map(([month, items]) => (
        <View key={month} style={{ gap: 8 }}>
          <SectionHeader>{month}</SectionHeader>
          {items.map((s) => (
            <ShiftRow key={s.id} shift={s} />
          ))}
        </View>
      ))}
      {mode === 'past' && !past.length && !filtered && <Empty title="No past call yet" body="Shifts you’ve covered will show here." />}
      {mode === 'past' && past.length > 0 && (
        <T muted>
          {past.length} past shift{past.length === 1 ? '' : 's'}, including {past.filter((s) => s.kind === 'weekend').length} weekend
          {past.filter((s) => s.kind === 'weekend').length === 1 ? '' : 's'}
        </T>
      )}
      {mode === 'past' &&
        [...pastByMonth].map(([label, items]) => (
          <View key={label} style={{ gap: 8 }}>
            <SectionHeader>{label}</SectionHeader>
            {items.map((s) => (
              <ShiftRow key={s.id} shift={s} />
            ))}
          </View>
        ))}
    </Screen>
  );
}

/** Proposed shifts can be flagged; published ones swapped or given away. */
function openShift(shift: MyShift) {
  router.push({ pathname: shift.proposed ? '/flag' : '/trade', params: { shiftId: shift.id, periodId: shift.periodId } });
}

function ShiftRow({ shift }: { shift: MyShift }) {
  const t = useTheme();
  // Tap a shift to offer it up or propose a swap (not once it's over).
  const over = shift.end <= nowLocal();
  return (
    <Pressable
      disabled={over}
      accessibilityRole="button"
      accessibilityHint={shift.proposed ? 'Flag a problem with this shift' : 'Swap or give away this shift'}
      onPress={() => openShift(shift)}
    >
    <Card style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
      <View style={{ width: 4, alignSelf: 'stretch', borderRadius: 2, backgroundColor: shift.color ?? t.accent }} />
      <View style={{ flex: 1, gap: 2 }}>
        <T bold>{longDate(shift.date)}</T>
        <T>
          {shift.serviceName} · {kindLabel(shift)}
        </T>
        <T muted size={13}>
          {shiftSpan(shift)}
        </T>
      </View>
      {shift.proposed && <Badge label="Proposed" />}
      {shift.changed && <Badge label="Updated" tone="ok" />}
      {shift.holiday && <Badge label={shift.holidayName ?? 'Holiday'} tone="warn" />}
      {!over && <T muted size={18}>›</T>}
    </Card>
    </Pressable>
  );
}
