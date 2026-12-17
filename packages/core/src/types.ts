import type { DateStr, LocalDateTime } from './dates';

/**
 * day     – weekday 07:00–17:00
 * night   – weekday 17:00–07:00 next morning (Mon–Thu)
 * weekend – Friday 17:00 – Monday 07:00 block
 */
export type ShiftKind = 'day' | 'night' | 'weekend';
export const SHIFT_KINDS: ShiftKind[] = ['day', 'night', 'weekend'];

export interface Service {
  id: string;
  name: string;
  /** Short label for calendars, e.g. "CRS" for Colorectal. Empty = worked out from the name. */
  shortName?: string;
  /**
   * Hospitals this service covers. Empty or missing = every hospital (and a
   * group with no hospitals set up). A weekend service only takes over the
   * Friday nights and holidays of weekday services at the same hospitals.
   */
  hospitalIds?: string[];
  color?: string;
  coversWeekdayDay: boolean;
  coversWeekdayNight: boolean;
  coversWeekend: boolean;
  /**
   * How the team covers weekdays: 'shift' fills each day/night separately;
   * 'week' gives one surgeon the whole Mon–Fri week where possible.
   */
  weekdayMode?: 'shift' | 'week';
  /** Apply rest / nights-per-week limits to this team's weekday call (default true; never in week mode). */
  weekdayRules?: boolean;
  /**
   * When nobody on this team can take a weekday shift, whoever is on call for
   * this other service at the same time covers it too.
   */
  backupServiceId?: string | null;
  /**
   * When this service's weekend starts on Friday and ends on Monday, "HH:MM"
   * (default 17:00 and 07:00). A holiday that stretches the weekend still
   * starts or ends it at 7am.
   */
  weekendStart?: string;
  weekendEnd?: string;
}

export interface Shift {
  id: string;
  serviceId: string;
  kind: ShiftKind;
  /** Calendar date the shift starts on. */
  date: DateStr;
  start: LocalDateTime;
  end: LocalDateTime;
  holiday?: boolean;
  /** Exempt from rest and nights-per-week rules (small teams, week-long call). */
  relaxed?: boolean;
  /** Holiday this shift covers, for display, e.g. "Christmas Eve & Christmas". */
  holidayName?: string;
  /** Each holiday this shift covers, for rotation, e.g. ["Christmas Eve", "Christmas"]. */
  holidayNames?: string[];
}

export interface Surgeon {
  id: string;
  name: string;
  /** Relative share of call; 1 = full share, 0.5 = half share. */
  fte: number;
  /** Services this surgeon covers: their call pools, which the optimizer schedules them in. */
  serviceIds: string[];
  /**
   * Services they can be put on by hand when needed (occasional cover). The
   * optimizer never schedules them there, and these give no fair share, but
   * shifts they take are allowed and count for the rules.
   */
  occasionalServiceIds?: string[];
}

export type RequestType = 'unavailable' | 'prefer_off' | 'prefer_on';
export type RequestStatus = 'pending' | 'approved' | 'denied';

export interface CallRequest {
  id: string;
  userId: string;
  type: RequestType;
  startDate: DateStr;
  endDate: DateStr;
  /** Restrict the request to certain shift kinds; empty/undefined = all. */
  shiftKinds?: ShiftKind[];
  /** "HH:MM": the request starts at this time on the start date (e.g. "17:00" = off from 5 PM); empty = the whole day. */
  startTime?: string;
  status: RequestStatus;
  note?: string;
}

export interface Assignment {
  shiftId: string;
  userId: string;
  locked?: boolean;
}

export interface Rules {
  /** Minimum hours off between two shifts for the same surgeon (never broken). */
  minRestHours: number;
  /**
   * Rest the optimizer aims for (soft). Only matters when set above
   * minRestHours: shorter rest is then allowed, but only where needed.
   */
  preferredRestHours: number;
  /** Max weekday night shifts per Mon–Sun week. */
  maxNightsPerWeek: number;
  /** Weekends off required between weekend blocks (1 = no back-to-back weekends). */
  minWeekendsOffBetween: number;
  /** Shifts closer than this many days apart are penalised (soft). */
  preferredSpacingDays: number;
  weights: {
    fairness: number;
    preferOff: number;
    preferOn: number;
    pendingUnavailable: number;
    spacing: number;
    holiday: number;
    /** Cost of each pair of shifts with less than preferredRestHours between them. */
    shortRest: number;
    /** Cost of giving someone a holiday they covered the last time it came round. */
    holidayRepeat: number;
    /**
     * Spreading each surgeon's weekends out: cost per pair of weekends closer
     * together than an even spread would put them (grows with the shortfall).
     */
    weekendSpread: number;
    /** Cost of the same surgeon taking a team's weekday call on two working days (or weeks) in a row. */
    alternate: number;
  };
  /** Relative burden of each kind when balancing workload. */
  kindWeights: Record<ShiftKind, number>;
}

export const DEFAULT_RULES: Rules = {
  minRestHours: 12,
  preferredRestHours: 12,
  maxNightsPerWeek: 2,
  minWeekendsOffBetween: 1,
  preferredSpacingDays: 3,
  weights: {
    fairness: 10,
    preferOff: 150,
    preferOn: 100,
    pendingUnavailable: 300,
    spacing: 4,
    holiday: 10,
    shortRest: 250,
    holidayRepeat: 150,
    weekendSpread: 6,
    alternate: 40,
  },
  kindWeights: { day: 1, night: 1.5, weekend: 3 },
};

export function mergeRules(partial?: Partial<Rules> | null): Rules {
  return {
    ...DEFAULT_RULES,
    ...partial,
    weights: { ...DEFAULT_RULES.weights, ...partial?.weights },
    kindWeights: { ...DEFAULT_RULES.kindWeights, ...partial?.kindWeights },
  };
}
