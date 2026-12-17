import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

// Kept separate so the migration below can rebuild the table with it.
const USER_COLUMNS = `
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'surgeon', 'viewer')),
  fte REAL NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  takes_call INTEGER NOT NULL DEFAULT 1,
  phone TEXT,
  calendar_token TEXT NOT NULL UNIQUE,
  -- Set for new accounts and admin-set passwords: change it before anything else.
  must_change_password INTEGER NOT NULL DEFAULT 0
);`;

const SCHEMA = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS users (${USER_COLUMNS}

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- Short label for calendars (e.g. CRS); empty = worked out from the name.
  short_name TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#2563eb',
  covers_day INTEGER NOT NULL DEFAULT 1,
  covers_night INTEGER NOT NULL DEFAULT 1,
  covers_weekend INTEGER NOT NULL DEFAULT 1,
  -- 'shift': fill each weekday day/night separately; 'week': one surgeon per week.
  weekday_mode TEXT NOT NULL DEFAULT 'shift' CHECK (weekday_mode IN ('shift', 'week')),
  -- Apply rest / nights-per-week limits to this team's weekday call.
  weekday_rules INTEGER NOT NULL DEFAULT 1,
  -- When the team can't cover a weekday shift, this service's on-call surgeon does.
  backup_service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
  -- Weekend hours, "HH:MM": Friday start and Monday end (empty = 17:00 and 07:00).
  weekend_start TEXT NOT NULL DEFAULT '',
  weekend_end TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_services (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  -- 1: occasional cover only (put on by hand, never by the optimizer).
  occasional INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, service_id)
);

-- Surgeons who manage weekday call for a service (their team).
-- Hospitals the group covers. Each service lists the ones it covers
-- (none listed = all of them).
CREATE TABLE IF NOT EXISTS hospitals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  short_name TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS service_hospitals (
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  hospital_id TEXT NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE,
  PRIMARY KEY (service_id, hospital_id)
);

CREATE TABLE IF NOT EXISTS service_admins (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, service_id)
);

-- Standing weekday assignments, e.g. one surgeon always takes Monday day call.
CREATE TABLE IF NOT EXISTS routine_days (
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('day', 'night')),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 5),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (service_id, kind, weekday)
);

CREATE TABLE IF NOT EXISTS periods (
  id TEXT PRIMARY KEY,
  year INTEGER NOT NULL,
  half INTEGER NOT NULL CHECK (half IN (1, 2)),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  -- 'review': the proposed schedule is out for surgeons to check and flag problems.
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed', 'review', 'published')),
  request_deadline TEXT,
  holidays_json TEXT NOT NULL DEFAULT '[]',
  rules_json TEXT NOT NULL DEFAULT '{}',
  published_at TEXT
);

CREATE TABLE IF NOT EXISTS shifts (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL REFERENCES services(id),
  kind TEXT NOT NULL,
  date TEXT NOT NULL,
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  holiday INTEGER NOT NULL DEFAULT 0,
  -- Set when someone outside the call pool (e.g. a locum) covers this shift.
  covered_by TEXT
);
CREATE INDEX IF NOT EXISTS shifts_period ON shifts(period_id, start);

CREATE TABLE IF NOT EXISTS assignments (
  shift_id TEXT PRIMARY KEY REFERENCES shifts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  locked INTEGER NOT NULL DEFAULT 0,
  -- 'backup': filled automatically by a covering service (recomputed on changes).
  source TEXT
);
CREATE INDEX IF NOT EXISTS assignments_user ON assignments(user_id);

-- Shift swaps and giveaways on published schedules.
-- offer: from_user gives shift_id away (open → accepted when someone takes it).
-- swap:  from_user's shift_id for to_user's their_shift_id (proposed → accepted).
-- Accepted trades wait for an admin to approve (applied) or reject.
CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('offer', 'swap')),
  shift_id TEXT NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  from_user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user TEXT REFERENCES users(id) ON DELETE CASCADE,
  their_shift_id TEXT REFERENCES shifts(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('open', 'proposed', 'accepted', 'approved', 'declined', 'cancelled', 'rejected')),
  note TEXT NOT NULL DEFAULT '',
  admin_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS trades_period ON trades(period_id, status);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('unavailable', 'prefer_off', 'prefer_on')),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  shift_kinds TEXT NOT NULL DEFAULT '',
  start_time TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
  admin_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS requests_period ON requests(period_id, user_id);

-- A surgeon's note that an assignment in a proposed schedule may be wrong.
CREATE TABLE IF NOT EXISTS flags (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  shift_id TEXT NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Who was on the shift when it was flagged.
  assigned_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fixed', 'no_change', 'withdrawn')),
  admin_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS flags_period ON flags(period_id, status);

-- Who changed what after a schedule was published (and publish/unpublish
-- events). Shift details are copied so entries stay readable if the shift is
-- later rebuilt away. Only the overall admin sees this.
CREATE TABLE IF NOT EXISTS change_log (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  -- 'shift': an assignment or locum changed; 'status': published, unpublished, sent for review…
  action TEXT NOT NULL CHECK (action IN ('shift', 'status')),
  -- How a shift change happened: 'edit' (by hand), 'swap' (approved trade), 'republish' (changed while unpublished).
  via TEXT,
  shift_id TEXT,
  service_id TEXT,
  kind TEXT,
  date TEXT,
  start TEXT,
  end TEXT,
  from_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  to_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  from_cover TEXT,
  to_cover TEXT,
  status TEXT,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS change_log_period ON change_log(period_id, at);

-- Services published ahead of the whole schedule: final for surgeons
-- (calendars, swaps), left alone by re-optimizing, edits logged.
CREATE TABLE IF NOT EXISTS published_services (
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  published_at TEXT NOT NULL,
  published_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (period_id, service_id)
);

-- Services sent for review on their own, before the whole schedule: their
-- surgeons see them as proposed, can flag and approve. (When the whole
-- schedule is in review, the period's status says so instead.)
CREATE TABLE IF NOT EXISTS review_services (
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  sent_at TEXT NOT NULL,
  sent_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (period_id, service_id)
);

-- Sign-offs: a surgeon approving their own schedule ('surgeon', subject = user
-- id) or a service scheduler approving their service ('service', subject =
-- service id). The fingerprint is of the assignments approved, so a later
-- change shows as "changed since approved".
CREATE TABLE IF NOT EXISTS approvals (
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('surgeon', 'service')),
  subject TEXT NOT NULL,
  approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  fingerprint TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (period_id, kind, subject)
);

-- Each schedule's assignments as last published, to log what changed while
-- it was unpublished when it's published again.
CREATE TABLE IF NOT EXISTS publish_snapshot (
  period_id TEXT NOT NULL REFERENCES periods(id) ON DELETE CASCADE,
  shift_id TEXT NOT NULL,
  user_id TEXT,
  covered_by TEXT,
  PRIMARY KEY (period_id, shift_id)
);
`;

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Bring databases created by older versions up to the current schema. */
function migrate(db: Db) {
  // The 'viewer' role was added later; SQLite can't change a CHECK in place, so rebuild users.
  const usersSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get() as { sql: string }).sql;
  if (!usersSql.includes("'viewer'")) {
    db.exec('PRAGMA foreign_keys = OFF');
    transaction(db, () => {
      db.exec(`CREATE TABLE users_new (${USER_COLUMNS}`);
      db.exec(
        `INSERT INTO users_new (id, email, name, password_hash, role, fte, active, takes_call, phone, calendar_token)
         SELECT id, email, name, password_hash, role, fte, active, takes_call, phone, calendar_token FROM users`,
      );
      db.exec('DROP TABLE users');
      db.exec('ALTER TABLE users_new RENAME TO users');
    });
    db.exec('PRAGMA foreign_keys = ON');
  }
  // The 'review' status was added later; rebuild periods the same way.
  const periodsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'periods'").get() as { sql: string }).sql;
  if (!periodsSql.includes("'review'")) {
    db.exec('PRAGMA foreign_keys = OFF');
    transaction(db, () => {
      db.exec(
        periodsSql
          .replace(/^CREATE TABLE\s+"?periods"?/, 'CREATE TABLE periods_new')
          .replace("'closed', 'published'", "'closed', 'review', 'published'"),
      );
      db.exec('INSERT INTO periods_new SELECT * FROM periods');
      db.exec('DROP TABLE periods');
      db.exec('ALTER TABLE periods_new RENAME TO periods');
    });
    db.exec('PRAGMA foreign_keys = ON');
  }
  // Schedules can be split (e.g. Jan–Apr and May–Jun), so a half-year can hold more than one.
  const periodsNow = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'periods'").get() as { sql: string }).sql;
  if (/UNIQUE\s*\(year, half\)/.test(periodsNow)) {
    db.exec('PRAGMA foreign_keys = OFF');
    transaction(db, () => {
      db.exec(periodsNow.replace(/^CREATE TABLE\s+"?periods"?/, 'CREATE TABLE periods_new').replace(/,\s*UNIQUE\s*\(year, half\)/, ''));
      db.exec('INSERT INTO periods_new SELECT * FROM periods');
      db.exec('DROP TABLE periods');
      db.exec('ALTER TABLE periods_new RENAME TO periods');
    });
    db.exec('PRAGMA foreign_keys = ON');
  }
  const userCols = (db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((c) => c.name);
  if (!userCols.includes('must_change_password')) {
    db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
  }
  const requestCols = (db.prepare('PRAGMA table_info(requests)').all() as { name: string }[]).map((c) => c.name);
  if (!requestCols.includes('start_time')) db.exec(`ALTER TABLE requests ADD COLUMN start_time TEXT NOT NULL DEFAULT ''`);
  if (!userCols.includes('occasional')) db.exec('ALTER TABLE users ADD COLUMN occasional INTEGER NOT NULL DEFAULT 0');
  // Occasional cover is now per service: a surgeon marked "occasional cover
  // only" becomes occasional in every service they had. (users.occasional is no longer used.)
  const userServiceCols = (db.prepare('PRAGMA table_info(user_services)').all() as { name: string }[]).map((c) => c.name);
  if (!userServiceCols.includes('occasional')) {
    db.exec('ALTER TABLE user_services ADD COLUMN occasional INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE user_services SET occasional = 1 WHERE user_id IN (SELECT id FROM users WHERE occasional = 1)');
  }
  const shiftCols = (db.prepare('PRAGMA table_info(shifts)').all() as { name: string }[]).map((c) => c.name);
  if (!shiftCols.includes('covered_by')) db.exec('ALTER TABLE shifts ADD COLUMN covered_by TEXT');
  const serviceCols = (db.prepare('PRAGMA table_info(services)').all() as { name: string }[]).map((c) => c.name);
  if (!serviceCols.includes('weekday_mode')) {
    db.exec(`ALTER TABLE services ADD COLUMN weekday_mode TEXT NOT NULL DEFAULT 'shift' CHECK (weekday_mode IN ('shift', 'week'))`);
  }
  if (!serviceCols.includes('weekday_rules')) db.exec('ALTER TABLE services ADD COLUMN weekday_rules INTEGER NOT NULL DEFAULT 1');
  if (!serviceCols.includes('weekend_start')) db.exec(`ALTER TABLE services ADD COLUMN weekend_start TEXT NOT NULL DEFAULT ''`);
  if (!serviceCols.includes('weekend_end')) db.exec(`ALTER TABLE services ADD COLUMN weekend_end TEXT NOT NULL DEFAULT ''`);
  if (!serviceCols.includes('backup_service_id')) db.exec('ALTER TABLE services ADD COLUMN backup_service_id TEXT');
  if (!serviceCols.includes('short_name')) db.exec(`ALTER TABLE services ADD COLUMN short_name TEXT NOT NULL DEFAULT ''`);
  const assignmentCols = (db.prepare('PRAGMA table_info(assignments)').all() as { name: string }[]).map((c) => c.name);
  if (!assignmentCols.includes('source')) db.exec('ALTER TABLE assignments ADD COLUMN source TEXT');
  // Schedules published before the change log existed: remember them as published now.
  db.exec(`
    INSERT OR IGNORE INTO publish_snapshot (period_id, shift_id, user_id, covered_by)
    SELECT s.period_id, s.id, a.user_id, s.covered_by
    FROM shifts s JOIN periods p ON p.id = s.period_id LEFT JOIN assignments a ON a.shift_id = s.id
    WHERE p.status = 'published' AND NOT EXISTS (SELECT 1 FROM publish_snapshot x WHERE x.period_id = p.id)`);
}

export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
