import type {
  ShiftKind,
  Assignment,
  CallRequest,
  Rules,
  Service,
  Shift,
  SurgeonStats,
  RequestOutcome,
  Violation,
} from '@call-planner/core';

export type Role = 'admin' | 'surgeon' | 'viewer';
export type PeriodStatus = 'draft' | 'open' | 'closed' | 'review' | 'published';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  fte: number;
  active: boolean;
  takesCall: boolean;
  phone: string | null;
  /** Services they cover: the optimizer schedules them here and they get a fair share. */
  serviceIds: string[];
  /** Services they can be put on by hand when needed; the optimizer never uses them there. */
  occasionalServiceIds: string[];
  /** Services whose weekday call this user manages (team admin). */
  adminServiceIds: string[];
  /** Must choose a new password before using the app or console. */
  mustChangePassword?: boolean;
  /** Only occasional services (none of their own): no fair share. */
  occasional?: boolean;
}

export interface Period {
  id: string;
  year: number;
  half: 1 | 2;
  label: string;
  startDate: string;
  endDate: string;
  status: PeriodStatus;
  requestDeadline: string | null;
  /** Holidays this schedule observes: the hospital's observed day and the holiday's name. */
  holidays: { date: string; name: string }[];
  rules: Partial<Rules>;
  publishedAt: string | null;
  /** Services published on their own ahead of the whole schedule. */
  publishedServiceIds: string[];
  /** Services sent for review on their own (the whole schedule in review is status 'review'). */
  reviewServiceIds?: string[];
}

export interface RequestRow extends CallRequest {
  periodId: string;
  userName: string;
  adminNote: string;
  createdAt: string;
}

export interface Schedule {
  period: Period;
  /** Holiday markers for calendars: actual dates, and observed days that differ. */
  calendarHolidays: { date: string; name: string; observed: boolean }[];
  /** The shifts no longer match the services' coverage (admins only). */
  shiftsOutOfDate?: boolean;
  services: (Service & { color: string; sort: number })[];
  /** coveredBy: covered from outside the call pool (e.g. a locum). */
  shifts: (Shift & { coveredBy?: string })[];
  /** source 'backup': filled automatically by the team's covering service. */
  assignments: (Assignment & { source?: 'backup' })[];
  people: { id: string; name: string }[];
  /** Shifts changed after the schedule was first published. */
  changedShiftIds?: string[];
}

/** A hospital the group covers. */
export interface Hospital {
  id: string;
  name: string;
  /** e.g. "TUH", used in filters and labels. */
  shortName: string;
  sort: number;
}

/** One entry in a schedule's change log (overall admin only). */
export interface ChangeEntry {
  id: string;
  at: string;
  by: { id: string; name: string } | null;
  action: 'shift' | 'status';
  /** How a shift changed: by hand, an approved swap, or while unpublished (found on republishing). */
  via: 'edit' | 'swap' | 'republish' | null;
  status: PeriodStatus | null;
  /** For a status event that applies to one service (published on its own). */
  service: { id: string; name: string } | null;
  shift: TradeShift | null;
  from: { user: { id: string; name: string } | null; cover: string | null } | null;
  to: { user: { id: string; name: string } | null; cover: string | null } | null;
  note: string;
}

/** A sign-off: who approved, when, and whether it still matches the schedule. */
export interface Approval {
  at: string;
  note: string;
  by?: { id: string; name: string } | null;
  /** False when the schedule changed after it was approved. */
  current: boolean;
}

/** One service's publish state and sign-offs (GET /api/periods/:id/signoff). */
export interface SignoffService {
  id: string;
  name: string;
  color: string;
  coversWeekend: boolean;
  published: { at: string | null; by: { id: string; name: string } | null; whole: boolean } | null;
  canPublish: boolean;
  /** Out for review: with the whole schedule, or sent on its own. */
  review: { whole: boolean; at: string | null; by: { id: string; name: string } | null } | null;
  canSendForReview: boolean;
  approval: Approval | null;
  canApprove: boolean;
  surgeons: { id: string; name: string; approval: Approval | null }[];
}

export interface TradeShift {
  id: string;
  serviceId: string;
  serviceName: string;
  kind: 'day' | 'night' | 'weekend';
  date: string;
  start: string;
  end: string;
}

/** A shift offer or swap between surgeons. */
export interface Trade {
  id: string;
  periodId: string;
  kind: 'offer' | 'swap';
  status: 'open' | 'proposed' | 'accepted' | 'approved' | 'declined' | 'cancelled' | 'rejected';
  note: string;
  adminNote: string;
  createdAt: string;
  decidedAt: string | null;
  shift?: TradeShift;
  theirShift?: TradeShift;
  from: { id: string; name: string };
  to: { id: string; name: string } | null;
  /** The signed-in admin may approve or reject it. */
  canDecide: boolean;
  /** Rule problems approving would add. */
  issues: string[];
}

/** A surgeon's flag on an assignment in a schedule out for review. */
export interface Flag {
  id: string;
  periodId: string;
  periodLabel: string;
  shift: TradeShift;
  from: { id: string; name: string };
  /** Who was on the shift when it was flagged, and who is on it now. */
  assignedThen: { id: string; name: string } | null;
  assignedNow: { id: string; name: string } | null;
  note: string;
  status: 'open' | 'fixed' | 'no_change' | 'withdrawn';
  adminNote: string;
  createdAt: string;
  resolvedAt: string | null;
  canResolve: boolean;
}

export interface Report {
  stats: SurgeonStats[];
  requestOutcomes: RequestOutcome[];
  violations: Violation[];
  /** Over (+) / under (−) fair share from this year's earlier schedules, per surgeon and kind; already in the targets. */
  carry?: Record<string, Record<ShiftKind, number>>;
}

const TOKEN_KEY = 'call-planner-token';

export const auth = {
  get token() {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  },
  set(token: string | null) {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* storage unavailable; stay signed in for this tab only */
    }
  },
};

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && path !== '/api/auth/login') {
    auth.set(null);
    location.href = import.meta.env.BASE_URL;
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  // Asked to choose a new password mid-session (e.g. the admin flagged everyone): reload to show that screen.
  if (res.status === 403 && (data as { error?: string })?.error === 'Please choose a new password first') location.reload();
  if (!res.ok) throw new Error((data as { error?: string })?.error ?? `Request failed (${res.status})`);
  return data as T;
}

export const get = <T,>(path: string) => api<T>('GET', path);
export const post = <T,>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const patch = <T,>(path: string, body: unknown) => api<T>('PATCH', path, body);
export const put = <T,>(path: string, body: unknown) => api<T>('PUT', path, body);
export const del = <T,>(path: string) => api<T>('DELETE', path);
