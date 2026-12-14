const db = require('../config/db');
const staff = require('../lib/staffDirectory');
const policy = require('../lib/attendancePolicy');
const locationPolicy = require('../lib/attendanceLocationPolicy');
const autoClockoutService = require('../lib/autoClockout');
const clockOutReminder = require('../lib/clockOutReminder');
const calendar = require('../lib/calendarWorkingDays');
const weeklyOffTemplates = require('../lib/weeklyOffTemplates');
const payrollController = require('./hrmsPayrollController');
const messaging = require('../lib/messaging');

function ok(res, data, message) {
  message = message || 'OK';
  return res.json({ success: true, message: message, data: data });
}

function fail(res, status, message) {
  return res.status(status).json({ success: false, message: message });
}

function parseDateParam(value) {
  if (!value) return policy.todayIstDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return null;
  return String(value);
}

function sqlDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return year + '-' + month + '-' + day;
  }
  return String(value).slice(0, 10);
}

function employeeWorkingDay(date, resolver, overrides) {
  if (!weeklyOffTemplates.hasAssignmentForDate(resolver, date)) return calendar.isWorkingDay(date, resolver.forDate(date), overrides);
  const override = overrides.get(date);
  if (override === 'Holiday' || override === 'Weekly Off') return false;
  const [year, month, day] = date.split('-').map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return !resolver.forDate(date).has(weekday);
}

function sqlDateTime(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const date = sqlDate(value);
    const hh = String(value.getHours()).padStart(2, '0');
    const mm = String(value.getMinutes()).padStart(2, '0');
    const ss = String(value.getSeconds()).padStart(2, '0');
    return date + ' ' + hh + ':' + mm + ':' + ss;
  }
  return String(value).slice(0, 19).replace('T', ' ');
}

function parseMonthParam(value) {
  if (!value) return policy.todayIstDate().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(String(value))) return null;
  return String(value);
}

function shiftDurationMinutes(shiftStart, shiftEnd) {
  const toMinutes = function (value) {
    const parts = String(value || '').split(':').map(Number);
    return Number(parts[0] || 0) * 60 + Number(parts[1] || 0);
  };
  const start = toMinutes(shiftStart);
  let end = toMinutes(shiftEnd);
  if (end <= start) end += 24 * 60;
  return Math.max(0, end - start);
}

function workingDaysInMonth(month) {
  const parts = String(month).split('-').map(Number);
  const year = parts[0];
  const monthIndex = parts[1] - 1;
  const days = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  let count = 0;
  for (let day = 1; day <= days; day += 1) {
    if (new Date(Date.UTC(year, monthIndex, day)).getUTCDay() !== 0) count += 1;
  }
  return count;
}

function normalizeMethod(value) {
  const method = String(value || 'mobile').toLowerCase();
  if (method === 'wifi' || method === 'office_wifi') return 'wifi';
  if (method === 'manual') return 'manual';
  return 'mobile';
}

function requireAdmin(req, res, next) {
  const userType = String((req.user && req.user.userType) || '').toLowerCase();
  if (userType !== 'admin') {
    return fail(res, 403, 'Admin access required');
  }
  return next();
}

async function breakMinutes(attendanceId) {
  try {
    const [rows] = await db.query(
      "SELECT COALESCE(SUM(duration_minutes), 0) AS minutes FROM attendance_breaks WHERE attendance_id = ? AND status IN ('completed', 'auto_closed')",
      [attendanceId]
    );
    return Number(rows[0].minutes || 0);
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return 0;
    throw error;
  }
}

async function activeBreak(attendanceId) {
  const [rows] = await db.query(
    `SELECT id, started_at, exceeded_comment, exceeded_comment_at FROM attendance_breaks
     WHERE attendance_id = ? AND status = 'active'
     ORDER BY id DESC LIMIT 1`,
    [attendanceId]
  );
  return rows[0] || null;
}

async function recordAutomaticOvertime(employeeId, attendanceId, attendanceDate, workingMinutes) {
  await db.query(`CREATE TABLE IF NOT EXISTS hrms_overtime_entries (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, attendance_id BIGINT UNSIGNED NOT NULL,
    employee_user_id BIGINT UNSIGNED NOT NULL, attendance_date DATE NOT NULL,
    overtime_minutes INT UNSIGNED NOT NULL DEFAULT 0, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_overtime_attendance (attendance_id), KEY idx_overtime_employee_date (employee_user_id, attendance_date)
  )`);
  const [[profile]] = await db.query('SELECT gender, overtime_eligible FROM hrms_employee_profiles WHERE employee_user_id = ? LIMIT 1', [employeeId]);
  if (!profile || !Number(profile.overtime_eligible)) return;
  const schedules = await policy.getTimeSettings(db);
  const schedule = String(profile.gender).toLowerCase() === 'female' ? schedules.female : schedules.male;
  const requiredMinutes = shiftDurationMinutes(schedule.shiftStart, schedule.shiftEnd);
  const overtimeMinutes = Math.max(0, Number(workingMinutes || 0) - requiredMinutes);
  await db.query('INSERT INTO hrms_overtime_entries (attendance_id, employee_user_id, attendance_date, overtime_minutes) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE overtime_minutes = VALUES(overtime_minutes)', [attendanceId, employeeId, attendanceDate, overtimeMinutes]);
}

async function ensureOvertimeTable() {
  await db.query(`CREATE TABLE IF NOT EXISTS hrms_overtime_entries (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, attendance_id BIGINT UNSIGNED NOT NULL, employee_user_id BIGINT UNSIGNED NOT NULL, attendance_date DATE NOT NULL, overtime_minutes INT UNSIGNED NOT NULL DEFAULT 0, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE KEY uq_overtime_attendance (attendance_id), KEY idx_overtime_employee_date (employee_user_id, attendance_date))`);
}

async function myOvertime(req, res) {
  try {
    await ensureOvertimeTable();
    const [rows] = await db.query(`SELECT DATE_FORMAT(o.attendance_date, '%d %b %Y') AS date_str, DATE_FORMAT(o.attendance_date, '%a') AS day_str, DATE_FORMAT(a.check_out_at, '%h:%i %p') AS actual_out, o.overtime_minutes, CONCAT(FLOOR(o.overtime_minutes / 60), 'h ', LPAD(MOD(o.overtime_minutes, 60), 2, '0'), 'm') AS hours_minutes FROM hrms_overtime_entries o LEFT JOIN attendance_records a ON a.id = o.attendance_id WHERE o.employee_user_id = ? AND o.overtime_minutes > 0 ORDER BY o.attendance_date DESC`, [req.user.id]);
    const minutes = rows.reduce((total, row) => total + Number(row.overtime_minutes || 0), 0);
    return ok(res, { rows: rows, metrics: { total_year: `${Math.floor(minutes / 60)}h ${minutes % 60}m`, this_month_hours: `${Math.floor(minutes / 60)}h ${minutes % 60}m`, this_month_detail: `${rows.length} automatic session(s)` } });
  } catch (error) { return fail(res, 500, error.message); }
}

async function overtimeHistory(req, res) {
  try {
    await ensureOvertimeTable();
    const [rows] = await db.query(`SELECT DATE_FORMAT(attendance_date, '%Y-%m-%d') AS attendance_date, overtime_minutes FROM hrms_overtime_entries WHERE employee_user_id = ? AND overtime_minutes > 0 ORDER BY attendance_date DESC`, [Number(req.params.employeeId)]);
    return ok(res, rows);
  } catch (error) { return fail(res, 500, error.message); }
}

function timeSeconds(value) {
  const parts = String(value || '').split(':').map(Number);
  return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
}

// A dashboard/clock-out request may carry an overnight session into the next
// calendar day.  It must never revive an arbitrary historical open row: doing
// so inflates worked time and forces the employee to clock out old sessions.
const MAX_OVERNIGHT_CARRY_MINUTES = 24 * 60;

function previousCalendarDate(date) {
  const [year, month, day] = String(date).split('-').map(Number);
  const previous = new Date(Date.UTC(year, month - 1, day - 1));
  return [
    previous.getUTCFullYear(),
    String(previous.getUTCMonth() + 1).padStart(2, '0'),
    String(previous.getUTCDate()).padStart(2, '0')
  ].join('-');
}

async function eligibleOvernightRecord(employeeId, today, executor = db, lock = false) {
  const [[profile]] = await executor.query(
    'SELECT gender FROM hrms_employee_profiles WHERE employee_user_id = ? LIMIT 1',
    [employeeId]
  );
  const schedules = await policy.getTimeSettings(executor);
  const schedule = String(profile && profile.gender || '').toLowerCase() === 'female'
    ? schedules.female
    : schedules.male;

  // A normal day shift cannot be carried over into today.  A genuine overnight
  // schedule is the only case in which yesterday's row may be considered.
  if (!schedule || timeSeconds(schedule.shiftEnd) > timeSeconds(schedule.shiftStart)) {
    return null;
  }

  const yesterday = previousCalendarDate(today);
  const [rows] = await executor.query(
    `SELECT * FROM attendance_records
     WHERE employee_id = ?
       AND attendance_date = ?
       AND check_in_at IS NOT NULL
       AND check_out_at IS NULL
     ORDER BY id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [employeeId, yesterday]
  );
  const record = rows[0] || null;
  if (!record) return null;

  const ageMinutes = policy.minutesBetween(
    sqlDateTime(record.check_in_at),
    policy.nowIstDateTime()
  );
  return ageMinutes <= MAX_OVERNIGHT_CARRY_MINUTES ? record : null;
}

const PERMISSION_GRACE_SECONDS = 30 * 60;

// Attendance exceptions are resolved here, on the server, immediately before
// a Clock In is written.  The client only supplies its Clock In request; it
// cannot choose Present, Late, or Half Leave for itself.
async function approvedPermissionDecision(connection, employeeId, date, at, fullSchedule) {
  const [rows] = await connection.query(
    `SELECT permission_start_time, permission_end_time, salary_mode
     FROM attendance_permission_requests
     WHERE employee_id = ? AND request_date = ?
       AND request_type = 'permission' AND status = 'approved'
       AND permission_start_time IS NOT NULL AND permission_end_time IS NOT NULL
     ORDER BY reviewed_at DESC, id DESC`,
    [employeeId, date]
  );
  const clockInSeconds = timeSeconds(String(at).slice(11, 19));

  for (const row of rows) {
    const start = timeSeconds(row.permission_start_time);
    const end = timeSeconds(row.permission_end_time);
    const salaryMode = String(row.salary_mode || '').toLowerCase();

    // A later permission must never rewrite the normal morning late rule.
    if (clockInSeconds < start) continue;

    // A permission that occupies the first or second half of the workday
    // changes the effective schedule.  The actual values are selected later
    // from the employee's gender-specific Manage Time configuration.
    const shiftStart = timeSeconds(fullSchedule && fullSchedule.shiftStart || '09:30:00');
    let shiftEnd = timeSeconds(fullSchedule && fullSchedule.shiftEnd || '18:30:00');
    if (shiftEnd <= shiftStart) shiftEnd += 24 * 60 * 60;
    const midpoint = shiftStart + Math.round((shiftEnd - shiftStart) / 2);
    // Morning leave ends by the midpoint, so the employee works Evening.
    // Evening leave begins at/after the midpoint, so they work Morning.
    const half = end <= midpoint ? 'evening' : (start >= midpoint ? 'morning' : null);
    if (salaryMode === 'paid' && clockInSeconds <= end + PERMISSION_GRACE_SECONDS) {
      return { status: 'present', isLate: false, source: 'paid_permission', half };
    }
    if (salaryMode === 'unpaid' && clockInSeconds <= end + PERMISSION_GRACE_SECONDS) {
      return { status: 'half_leave', isLate: false, source: 'unpaid_permission', half };
    }
  }

  // Employee leave requests have a stored half-day direction.  It is kept
  // separate from short permission requests because it lasts for a payroll
  // half day and must select the opposite work window for check-in rules.
  // `half_day_session` is a newer column.  The fallback keeps attendance
  // usable during a rolling deployment, before an older database receives
  // the migration at server startup.
  let halfLeaves;
  try {
    [halfLeaves] = await connection.query(
      `SELECT policy_payroll_mode, half_day_session
         FROM employee_leaves
        WHERE employee_id = ? AND status = 'APPROVED'
          AND from_date <= ? AND to_date >= ?
          AND LOWER(duration_type) = 'half day'
        ORDER BY id DESC LIMIT 1`,
      [employeeId, date, date]
    );
  } catch (error) {
    if (error && error.code !== 'ER_BAD_FIELD_ERROR') throw error;
    [halfLeaves] = await connection.query(
      `SELECT policy_payroll_mode, NULL AS half_day_session
         FROM employee_leaves
        WHERE employee_id = ? AND status = 'APPROVED'
          AND from_date <= ? AND to_date >= ?
          AND LOWER(duration_type) = 'half day'
        ORDER BY id DESC LIMIT 1`,
      [employeeId, date, date]
    );
  }
  if (halfLeaves.length) {
    const row = halfLeaves[0];
    // Legacy half-day leaves did not record a direction. Default them to a
    // morning leave so they remain usable; all new requests must choose one.
    const leaveSession = String(row.half_day_session || 'morning').toLowerCase();
    const half = leaveSession === 'evening' ? 'morning' : 'evening';
    return {
      half,
      source: 'approved_half_leave',
      salaryMode: String(row.policy_payroll_mode || 'unpaid').toLowerCase(),
    };
  }
  return null;
}

async function lunchWindowFor(employeeId) {
  const [[row]] = await db.query(
    `SELECT s.labour_lunch_start, s.labour_lunch_end,
            s.employee_lunch_start, s.employee_lunch_end, p.employee_type
     FROM hrms_tracking_settings s
     LEFT JOIN hrms_employee_profiles p ON p.employee_user_id = ?
     WHERE s.id = 1`,
    [employeeId]
  );
  const labour = row && String(row.employee_type) === 'Labour';
  return {
    start: String(labour ? row && row.labour_lunch_start : row && row.employee_lunch_start || '12:30:00'),
    end: String(labour ? row && row.labour_lunch_end : row && row.employee_lunch_end || '13:00:00'),
  };
}

async function persistedWorkedMinutes(record) {
  const stored = Number(record && record.working_minutes || 0);
  if (!record || !record.check_in_at || !record.check_out_at || stored > 0) return stored;
  const completedBreakMinutes = await breakMinutes(record.id);
  return Math.max(0,
    policy.minutesBetween(sqlDateTime(record.check_in_at), sqlDateTime(record.check_out_at)) - completedBreakMinutes);
}

async function getRecord(employeeId, date, executor = db, lock = false) {
  const [rows] = await executor.query(
    'SELECT * FROM attendance_records WHERE employee_id = ? AND attendance_date = ? LIMIT 1' + (lock ? ' FOR UPDATE' : ''),
    [employeeId, date]
  );
  return rows[0] || null;
}

function dateAfter(date) {
  const [year, month, day] = String(date).split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

function leftBeforeScheduledEnd(record) {
  if (!record || !record.check_out_at || !record.scheduled_shift_end) {
    return policy.isEarlyExit(Number(record && record.working_minutes || 0));
  }
  const attendanceDate = sqlDate(record.attendance_date || record.check_in_at);
  if (!attendanceDate) return policy.isEarlyExit(Number(record.working_minutes || 0));
  const shiftStart = record.scheduled_shift_start || '00:00:00';
  const shiftEnd = String(record.scheduled_shift_end).slice(0, 8);
  const scheduledDate = timeSeconds(shiftEnd) <= timeSeconds(shiftStart)
    ? dateAfter(attendanceDate)
    : attendanceDate;
  const scheduledEnd = `${scheduledDate} ${shiftEnd}`;
  return sqlDateTime(record.check_out_at) < scheduledEnd;
}

// Attendance records store the effective shift selected at Clock In.  That
// makes this calculation stable even if an admin later changes Manage Time.
function earlyExitMinutes(record, checkOutAt) {
  if (!record || !record.scheduled_shift_end || !checkOutAt) return 0;
  const attendanceDate = sqlDate(record.attendance_date || record.check_in_at);
  if (!attendanceDate) return 0;
  const start = record.scheduled_shift_start || '00:00:00';
  const end = String(record.scheduled_shift_end).slice(0, 8);
  const scheduledDate = timeSeconds(end) <= timeSeconds(start) ? dateAfter(attendanceDate) : attendanceDate;
  const scheduledEnd = `${scheduledDate} ${end}`;
  return Math.max(0, policy.minutesBetween(checkOutAt, scheduledEnd));
}

function computeStatus(record) {
  if (!record || !record.check_in_at) {
    return record && record.attendance_status === 'on_leave' ? 'on_leave' : 'absent';
  }
  if (record.attendance_status === 'absent') return 'absent';
  if (record.attendance_status === 'half_leave') return 'half_leave';
  if (record.attendance_status === 'pending_outstation') return 'pending_outstation';
  // A late arrival has fewer worked minutes, but it is not an Early Exit if
  // the employee stayed until the configured shift end.
  if (record.check_out_at && leftBeforeScheduledEnd(record)) return 'early_exit';
  if (record.is_late) return 'late';
  return 'present';
}

function capitalize(value) {
  const text = String(value || '');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function clockLocation(body) {
  if (body?.latitude == null || body?.longitude == null ||
      body.latitude === '' || body.longitude === '') return [null, null];
  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [null, null];
  return [latitude, longitude];
}

function serializeRecord(row, person) {
  const worked = Number(row.working_minutes || 0);
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: person ? person.full_name : null,
    staffId: person ? person.staff_id : null,
    role: person ? person.role : null,
    date: sqlDate(row.attendance_date),
    checkIn: policy.formatDisplayTime(sqlDateTime(row.check_in_at)),
    checkOut: policy.formatDisplayTime(sqlDateTime(row.check_out_at)),
    checkInAt: sqlDateTime(row.check_in_at),
    checkOutAt: sqlDateTime(row.check_out_at),
    checkInLatitude: row.check_in_latitude,
    checkInLongitude: row.check_in_longitude,
    checkOutLatitude: row.check_out_latitude,
    checkOutLongitude: row.check_out_longitude,
    scheduledShiftStart: row.scheduled_shift_start || null,
    scheduledShiftEnd: row.scheduled_shift_end || null,
    clockOutReason: row.clock_out_reason || null,
    trackingStopReason: row.tracking_stop_reason || null,
    outstationRequestId: row.outstation_request_id || null,
    method: row.check_in_method,
    isLate: Boolean(Number(row.is_late)),
    workingMinutes: worked,
    status: policy.displayStatus({
      status: row.attendance_status,
      isLate: Number(row.is_late),
      checkInAt: row.check_in_at,
      checkOutAt: row.check_out_at
    })
  };
}

async function dashboard(req, res) {
  try {
    const date = parseDateParam(req.query.date);
    if (!date) return fail(res, 400, 'date must be YYYY-MM-DD');

    const employees = await staff.listActiveStaff(db);
    const totalEmployees = employees.length;
    const ids = employees.map(function (row) { return row.id; });

    const [records] = ids.length
      ? await db.query('SELECT * FROM attendance_records WHERE attendance_date = ? AND employee_id IN (?)', [date, ids])
      : [[]];

    const recordByEmployee = new Map(records.map(function (row) { return [row.employee_id, row]; }));

    const [approvedLeave] = ids.length
      ? await db.query(
        "SELECT employee_id FROM attendance_permission_requests WHERE request_date = ? AND status = 'approved' AND request_type IN ('leave', 'risk_leave') AND employee_id IN (?)",
        [date, ids]
      )
      : [[]];
    const onLeave = new Set(approvedLeave.map(function (row) { return row.employee_id; }));

    let presentToday = 0;
    let lateLogins = 0;
    let absent = 0;
    let wifi = 0;
    const byRole = new Map();

    employees.forEach(function (person) {
      const roleName = person.role || 'Unassigned';
      if (!byRole.has(roleName)) byRole.set(roleName, { name: roleName, total: 0, present: 0 });
      const bucket = byRole.get(roleName);
      bucket.total += 1;

      const record = recordByEmployee.get(person.id);
      const checkedIn = Boolean(record && record.check_in_at);
      const markedAbsent = Boolean(record && record.attendance_status === 'absent');
      const pendingOutstation = Boolean(record && record.attendance_status === 'pending_outstation');
      if (record && record.check_in_method === 'wifi') wifi += 1;
      if (checkedIn && Number(record.is_late) && !markedAbsent && !pendingOutstation) lateLogins += 1;
      if (markedAbsent) {
        absent += 1;
      } else if (pendingOutstation) {
        // Provisional outstation attendance does not count as present until approved.
      } else if (checkedIn && !Number(record.is_late)) {
        presentToday += 1;
        bucket.present += 1;
      } else if (checkedIn && Number(record.is_late)) {
        bucket.present += 1;
      } else if (!onLeave.has(person.id)) {
        absent += 1;
      }
    });

    const [pendingRows] = await db.query("SELECT COUNT(*) AS total FROM attendance_permission_requests WHERE status = 'pending'");
    const pendingRow = pendingRows[0];

    const weekDays = policy.weekdaysForDate(date);
    const weekly = [];
    for (var i = 0; i < weekDays.length; i++) {
      const day = weekDays[i];
      const [dayRows] = await db.query(
        'SELECT COUNT(DISTINCT CASE WHEN check_in_at IS NOT NULL THEN employee_id END) AS punched FROM attendance_records WHERE attendance_date = ?',
        [day]
      );
      const punched = Number(dayRows[0].punched || 0);
      weekly.push({
        day: policy.weekdayShort(day),
        date: day,
        presentPercent: totalEmployees ? Math.round((punched / totalEmployees) * 100) : 0
      });
    }

    const [activityPunches] = await db.query(
      'SELECT r.employee_id, s.' + staff.quote(staff.STAFF.name) + ' AS full_name, r.check_in_at, r.check_out_at, r.is_late, r.attendance_status, r.check_in_method FROM attendance_records r JOIN ' +
      staff.staffFrom() + ' s ON s.' + staff.quote(staff.STAFF.id) + ' = r.employee_id WHERE r.attendance_date = ? ORDER BY COALESCE(r.check_out_at, r.check_in_at) DESC LIMIT 20',
      [date]
    );

    const activity = [];
    activityPunches.forEach(function (row) {
      if (row.check_out_at) {
        activity.push({
          name: row.full_name,
          action: 'logged Out',
          time: policy.formatDisplayTime(row.check_out_at),
          status: 'Log Out'
        });
      }
      if (row.check_in_at) {
        const wifiLabel = row.check_in_method === 'wifi' ? ' (WIFI)' : '';
        const lateLabel = row.attendance_status === 'pending_outstation'
          ? ' (Pending Outstation)'
          : row.attendance_status === 'absent'
            ? ' (Absent)'
            : (Number(row.is_late) ? ' (Late)' : wifiLabel);
        activity.push({
          name: row.full_name,
          action: 'logged in' + lateLabel,
          time: policy.formatDisplayTime(row.check_in_at),
          status: 'Log In'
        });
      }
    });

    const [pendingPermissions] = await db.query(
      'SELECT p.id, p.request_type, p.request_date, p.status, p.reason, s.' + staff.quote(staff.STAFF.name) +
      ' AS full_name FROM attendance_permission_requests p JOIN ' + staff.staffFrom() +
      ' s ON s.' + staff.quote(staff.STAFF.id) + ' = p.employee_id ORDER BY p.created_at DESC LIMIT 20'
    );

    const [recentPermissions] = await db.query(
      'SELECT p.request_type, p.status, p.created_at, s.' + staff.quote(staff.STAFF.name) +
      ' AS full_name FROM attendance_permission_requests p JOIN ' + staff.staffFrom() +
      ' s ON s.' + staff.quote(staff.STAFF.id) + ' = p.employee_id ORDER BY p.created_at DESC LIMIT 8'
    );

    recentPermissions.forEach(function (row) {
      activity.push({
        name: row.full_name,
        action: 'requested ' + String(row.request_type).replace(/_/g, ' '),
        time: policy.formatDisplayTime(row.created_at),
        status: row.status === 'pending' ? 'Pending' : String(row.status)
      });
    });

    const departments = [];
    byRole.forEach(function (row) {
      departments.push({
        name: row.name,
        percentage: row.total ? Math.round((row.present / row.total) * 100) : 0
      });
    });

    return ok(res, {
      date: date,
      timezone: policy.TIME_ZONE,
      shift: {
        start: policy.SHIFT_START,
        end: policy.SHIFT_END,
        requiredHours: policy.REQUIRED_MINUTES / 60,
        lateAfter: policy.LATE_AFTER,
        absentAfter: policy.ABSENT_AFTER
      },
      metrics: {
        totalEmployees: totalEmployees,
        presentToday: presentToday,
        lateLogins: lateLogins,
        absent: absent,
        wifi: wifi,
        permissionPending: Number(pendingRow.total || 0)
      },
      weekly: weekly,
      departments: departments,
      activity: activity.slice(0, 12),
      pendingPermissions: pendingPermissions.map(function (row) {
        return {
          employee: row.full_name,
          type: String(row.request_type).replace(/_/g, ' '),
          date: row.request_date,
          status: capitalize(row.status)
        };
      }),
      log: records.map(function (row) {
        const person = employees.find(function (p) { return p.id === row.employee_id; });
        return serializeRecord(row, person);
      })
    });
  } catch (error) {
    console.error('GET /attendance/dashboard', error);
    return fail(res, 500, error.message);
  }
}

async function clockLogRemarks(req, res) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return fail(res, 400, 'Invalid attendance record');
  try {
    const [records] = await db.query('SELECT id FROM attendance_records WHERE id = ?', [id]);
    if (!records.length) return fail(res, 404, 'Attendance record not found');
    const [rows] = await db.query(
      'SELECT id, admin_user_id AS adminUserId, remark, created_at AS createdAt FROM attendance_admin_remarks WHERE attendance_id = ? ORDER BY created_at DESC, id DESC', [id]
    );
    return ok(res, rows);
  } catch (error) {
    console.error('GET clock log remarks', error);
    return fail(res, 500, 'Unable to load remarks');
  }
}

async function addClockLogRemark(req, res) {
  const id = Number(req.params.id);
  const remark = String(req.body?.remark || '').trim();
  if (!Number.isSafeInteger(id) || id <= 0) return fail(res, 400, 'Invalid attendance record');
  if (remark.length < 3 || remark.length > 1000) return fail(res, 400, 'Remark must contain 3 to 1000 characters');
  try {
    const [records] = await db.query('SELECT id FROM attendance_records WHERE id = ?', [id]);
    if (!records.length) return fail(res, 404, 'Attendance record not found');
    await db.query('INSERT INTO attendance_admin_remarks (attendance_id, admin_user_id, remark) VALUES (?, ?, ?)', [id, req.user.id, remark]);
    return ok(res, null, 'Remark added');
  } catch (error) {
    console.error('POST clock log remark', error);
    return fail(res, 500, 'Unable to save remark');
  }
}

async function clockLogs(req, res) {
  try {
    const view = req.query.view === 'day' ? 'day' : 'month';
    let start, end;
    if (view === 'day') {
      const date = parseDateParam(req.query.date);
      if (!date) return fail(res, 400, 'date must be YYYY-MM-DD');
      start = date;
      end = date;
    } else {
      const month = parseMonthParam(req.query.month);
      if (!month) return fail(res, 400, 'month must be YYYY-MM');
      const parts = month.split('-').map(Number);
      const daysInMonth = new Date(Date.UTC(parts[0], parts[1], 0)).getUTCDate();
      start = month + '-01';
      end = month + '-' + String(daysInMonth).padStart(2, '0');
    }

    const employees = await staff.listActiveStaff(db);
    const employeeIdFilter = req.query.employeeId ? Number(req.query.employeeId) : null;
    const scopedEmployees = employeeIdFilter
      ? employees.filter(function (person) { return person.id === employeeIdFilter; })
      : employees;
    const ids = scopedEmployees.map(function (person) { return person.id; });

    const [records] = ids.length
      ? await db.query(
          'SELECT * FROM attendance_records WHERE attendance_date BETWEEN ? AND ? AND employee_id IN (?) ORDER BY attendance_date DESC, check_in_at DESC',
          [start, end, ids]
        )
      : [[]];

    await ensureOvertimeTable();
    const [overtimeRows] = ids.length
      ? await db.query('SELECT employee_user_id, DATE_FORMAT(attendance_date, \'%Y-%m-%d\') AS attendance_date, overtime_minutes FROM hrms_overtime_entries WHERE attendance_date BETWEEN ? AND ? AND employee_user_id IN (?)', [start, end, ids])
      : [[]];
    const overtimeMap = new Map(overtimeRows.map((row) => [String(row.employee_user_id) + '|' + row.attendance_date, Number(row.overtime_minutes || 0)]));
    const items = records
      .filter(function (row) { return row.check_in_at; })
      .map(function (row) {
        const person = scopedEmployees.find(function (p) { return p.id === row.employee_id; });
        const item = serializeRecord(row, person);
        item.overtimeMinutes = overtimeMap.get(String(row.employee_id) + '|' + item.date) || 0;
        return item;
      });

    return ok(res, {
      view: view,
      start: start,
      end: end,
      employees: scopedEmployees.map(function (person) {
        return {
          id: person.id,
          employeeId: person.id,
          employeeName: person.full_name,
          staffId: person.staff_id,
          role: person.role
        };
      }),
      items: items
    });
  } catch (error) {
    console.error('GET /attendance/clock-logs', error);
    return fail(res, 500, error.message);
  }
}

async function ensureAdminCorrectionStorage() {
  const [columns] = await db.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'attendance_records'`);
  const names = new Set(columns.map((column) => column.COLUMN_NAME));
  const additions = {
    admin_status_override: 'VARCHAR(16) NULL',
    admin_override_reason: 'TEXT NULL',
    admin_override_by: 'INT NULL',
    admin_override_at: 'DATETIME NULL'
  };
  for (const [name, definition] of Object.entries(additions)) {
    if (!names.has(name)) await db.query(`ALTER TABLE attendance_records ADD COLUMN \`${name}\` ${definition}`);
  }
  await db.query(`CREATE TABLE IF NOT EXISTS attendance_admin_corrections (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    attendance_id BIGINT UNSIGNED NOT NULL, employee_id INT NOT NULL,
    attendance_date DATE NOT NULL, previous_status VARCHAR(32) NOT NULL,
    corrected_status VARCHAR(16) NOT NULL, reason TEXT NOT NULL,
    admin_id INT NOT NULL, created_at DATETIME NOT NULL,
    KEY admin_correction_employee_date (employee_id, attendance_date)
  )`);
}

function validIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const [year, month, day] = String(value).split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function correctionStatus(record) {
  if (record && record.admin_status_override) {
    return String(record.admin_status_override).toLowerCase() === 'present' ? 'Present' : 'Absent';
  }
  if (!record) return 'No record';
  return policy.displayStatus({ status: record.attendance_status, isLate: Number(record.is_late), checkInAt: record.check_in_at, checkOutAt: record.check_out_at });
}

async function correctionContext(employeeId, date, profile, resolver, overrides, executor = db, lock = false) {
  const [records] = await executor.query(
    `SELECT * FROM attendance_records WHERE employee_id = ? AND attendance_date = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [employeeId, date]
  );
  const record = records[0] || null;
  const override = overrides.get(date);
  const [leaveRows] = await executor.query(
    `SELECT l.id FROM employee_leaves l
     WHERE l.employee_id = ? AND l.status = 'APPROVED' AND ? BETWEEN l.from_date AND l.to_date LIMIT 1`,
    [employeeId, date]
  );
  const outsideEmployment = Boolean(profile.joining_date && date < sqlDate(profile.joining_date) && !record);
  const future = date > policy.todayIstDate();
  const holiday = override === 'Holiday';
  const weeklyOff = !holiday && !calendar.isEmployeeWorkingDay(date, resolver, overrides);
  const onLeave = leaveRows.length > 0;
  return {
    record, future, holiday, weeklyOff, onLeave, outsideEmployment,
    editable: !future && !holiday && !weeklyOff && !onLeave && !outsideEmployment,
  };
}

async function clockLogCalendar(req, res) {
  try {
    const employeeId = Number(req.query.employeeId);
    const month = parseMonthParam(req.query.month);
    if (!Number.isSafeInteger(employeeId) || employeeId <= 0) return fail(res, 400, 'A valid employeeId is required');
    if (!month) return fail(res, 400, 'month must be YYYY-MM');
    await ensureAdminCorrectionStorage();
    const person = await staff.findStaffById(db, employeeId);
    if (!person) return fail(res, 404, 'Employee not found');
    const [[profile]] = await db.query(`SELECT id, joining_date FROM hrms_employee_profiles WHERE employee_user_id = ? LIMIT 1`, [employeeId]);
    if (!profile) return fail(res, 404, 'Employee profile not found');
    const start = `${month}-01`;
    const [year, monthNumber] = month.split('-').map(Number);
    const end = `${month}-${String(new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()).padStart(2, '0')}`;
    const overrides = await calendar.overridesForPeriod(start, end);
    const resolver = await weeklyOffTemplates.offDaysForProfileByDate(db, Number(profile.id), start, end, [0]);
    const [requests] = await db.query(
      `SELECT id, request_type, request_date, permission_start_time, permission_end_time,
              correction_kind, reason, salary_mode, status, reviewed_by, reviewed_at, created_at
       FROM attendance_permission_requests
       WHERE employee_id = ? AND request_date >= ? AND request_date <= ?
       ORDER BY created_at DESC`,
      [employeeId, start, end]
    );
    // Payroll owns paid/unpaid and attendance-day classification.  Returning
    // its projection here prevents the clock-log calendar from independently
    // deriving a different status for the same employee and date.
    const projection = await payrollController.projectionForEmployee(
      employeeId,
      year,
      monthNumber,
      policy.todayIstDate()
    );
    const canonicalDays = projection && projection.dayStatuses && typeof projection.dayStatuses === 'object'
      ? projection.dayStatuses
      : {};
    const canonicalPaidUnits = projection && projection.paidUnitsByDate && typeof projection.paidUnitsByDate === 'object'
      ? projection.paidUnitsByDate
      : {};
    const days = [];
    for (let day = 1; day <= Number(end.slice(-2)); day += 1) {
      const date = `${month}-${String(day).padStart(2, '0')}`;
      const context = await correctionContext(employeeId, date, profile, resolver, overrides);
      let status = correctionStatus(context.record);
      if (context.future) status = 'Future';
      else if (context.outsideEmployment) status = 'Outside employment';
      else if (context.holiday) status = 'Holiday';
      else if (context.weeklyOff) status = 'Weekly Off';
      else if (context.onLeave) status = 'Leave';
      // The employee calendar treats a completed working day with no record
      // as Absent. Admin must show the exact same effective status instead
      // of hiding it as "No record".
      else if (status === 'No record' && date < policy.todayIstDate()) status = 'Absent';
      // Only working dates in the payroll period appear in canonicalDays, so
      // holiday, weekly-off and future protections above remain authoritative.
      if (canonicalDays[date]) status = canonicalDays[date];
      days.push({
        date, day, status, editable: context.editable, hasRecord: Boolean(context.record),
        checkIn: context.record ? policy.formatDisplayTime(sqlDateTime(context.record.check_in_at)) : null,
        checkOut: context.record ? policy.formatDisplayTime(sqlDateTime(context.record.check_out_at)) : null,
        adminReason: context.record && context.record.admin_override_reason || null,
        paidUnits: Number(canonicalPaidUnits[date] || 0),
      });
    }
    return ok(res, {
      employee: { id: employeeId, profileId: Number(profile.id), name: person.full_name, staffId: person.staff_id, role: person.role || null, isActive: Boolean(Number(person.is_active)) },
      month,
      projection,
      days,
      requests: requests.map((row) => ({
        id: Number(row.id), type: String(row.request_type || '').replace(/_/g, ' '), date: sqlDate(row.request_date),
        startTime: row.permission_start_time || null, endTime: row.permission_end_time || null,
        correctionKind: row.correction_kind || null, reason: row.reason || null, salaryMode: row.salary_mode || null,
        status: capitalize(row.status), reviewedBy: row.reviewed_by || null, reviewedAt: sqlDateTime(row.reviewed_at), createdAt: sqlDateTime(row.created_at)
      }))
    });
  } catch (error) {
    console.error('GET /attendance/clock-logs/calendar', error);
    return fail(res, 500, 'Unable to load the attendance calendar. Please try again.');
  }
}

async function correctClockLogStatus(req, res) {
  const employeeId = Number(req.body && req.body.employeeId);
  const date = String(req.body && req.body.date || '');
  const status = String(req.body && req.body.status || '').toLowerCase();
  const reason = String(req.body && req.body.reason || '').trim();
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) return fail(res, 400, 'A valid employee is required');
  if (!validIsoDate(date)) return fail(res, 400, 'Choose a valid attendance date');
  if (date > policy.todayIstDate()) return fail(res, 400, 'Future dates cannot be corrected');
  if (status !== 'present' && status !== 'absent') return fail(res, 400, 'Status must be Present or Absent');
  if (!reason || reason.length > 1000) return fail(res, 400, 'Enter an admin reason of up to 1,000 characters');
  let connection;
  try {
    await ensureAdminCorrectionStorage();
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [[profile]] = await connection.query(`SELECT id, joining_date, salary_type,
      flexible_cycle_start_day, flexible_cycle_end_day, flexible_cycle_start_date, flexible_cycle_end_date
      FROM hrms_employee_profiles WHERE employee_user_id = ? LIMIT 1`, [employeeId]);
    if (!profile) throw Object.assign(new Error('Employee not found'), { status: 404 });
    const month = date.slice(0, 7);
    const overrides = await calendar.overridesForPeriod(`${month}-01`, date);
    const resolver = await weeklyOffTemplates.offDaysForProfileByDate(db, Number(profile.id), `${month}-01`, date, [0]);
    const context = await correctionContext(employeeId, date, profile, resolver, overrides, connection, true);
    if (!context.editable) throw Object.assign(new Error('This date cannot be corrected here.'), { status: 409 });
    if (context.record && context.record.check_in_at && !context.record.check_out_at) {
      throw Object.assign(new Error('The employee has an active check-in for this date.'), { status: 409 });
    }
    const [paidRows] = await connection.query(`SELECT id FROM hrms_payroll_items
      WHERE employee_user_id = ? AND status = 'paid' AND ? BETWEEN period_start AND period_end LIMIT 1`, [employeeId, date]);
    if (paidRows.length) throw Object.assign(new Error('Payroll is already paid for this date. Reopen payroll first.'), { status: 409 });
    const previous = correctionStatus(context.record).toLowerCase();
    if (previous === status) throw Object.assign(new Error('Choose a status different from the current status.'), { status: 409 });
    let attendanceId = context.record && context.record.id;
    if (!attendanceId) {
      const [created] = await connection.query(`INSERT INTO attendance_records
        (employee_id, attendance_date, attendance_status, session_status, is_late, admin_status_override, admin_override_reason, admin_override_by, admin_override_at)
        VALUES (?, ?, ?, 'closed', 0, ?, ?, ?, ?)`,
        [employeeId, date, status, status, reason, req.user.id, policy.nowIstDateTime()]);
      attendanceId = created.insertId;
    } else {
      await connection.query(`UPDATE attendance_records SET attendance_status = ?, admin_status_override = ?,
        admin_override_reason = ?, admin_override_by = ?, admin_override_at = ?, session_status = 'closed', is_late = 0 WHERE id = ?`,
        [status, status, reason, req.user.id, policy.nowIstDateTime(), attendanceId]);
    }
    await connection.query(`INSERT INTO attendance_admin_corrections
      (attendance_id, employee_id, attendance_date, previous_status, corrected_status, reason, admin_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [attendanceId, employeeId, date, previous || 'no_record', status, reason, req.user.id, policy.nowIstDateTime()]);
    await connection.commit();
    let warning = null;
    try {
      const period = String(profile.salary_type || 'Standard') === 'Flexible'
        ? payrollController.flexiblePeriodContaining(profile, date)
        : null;
      const payrollMonth = period ? { year: period.year, month: period.month } : { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) };
      await payrollController.generatePayrollRun(payrollMonth.year, payrollMonth.month, policy.todayIstDate(), { profileIds: [Number(profile.id)] });
    } catch (_) {
      warning = 'Attendance saved, but payroll refresh failed. Regenerate the unpaid payroll before payment.';
    }
    return ok(res, { employeeId, date, status, reason, warning }, warning || 'Attendance status corrected');
  } catch (error) {
    if (connection) await connection.rollback();
    return fail(res, error.status || 500, error.status ? error.message : 'Unable to save attendance correction. Please try again.');
  } finally {
    if (connection) connection.release();
  }
}

async function attendanceDetails(req, res) {
  const employeeId = Number(req.query.employeeId);
  const date = parseDateParam(req.query.date);
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) return fail(res, 400, 'A valid employeeId is required');
  if (!date) return fail(res, 400, 'date must be YYYY-MM-DD');
  if (String(req.user && req.user.userType).toLowerCase() !== 'admin' && employeeId !== Number(req.user && req.user.id)) return fail(res, 403, 'You can view only your own attendance');
  try {
    const person = await staff.findStaffById(db, employeeId);
    if (!person) return fail(res, 404, 'Employee not found');
    const record = await getRecord(employeeId, date);
    if (!record) {
      return ok(res, { date, status: 'Absent', checkInAt: null, checkOutAt: null, workingMinutes: 0, breakMinutes: 0, breaks: [], employeeName: person.full_name, employeeId, staffId: person.staff_id, workMode: null, checkInLocation: null, checkOutLocation: null, record: null });
    }
    const [breakRows] = await db.query(
      `SELECT started_at, ended_at, duration_minutes, exceeded_comment
       FROM attendance_breaks WHERE attendance_id = ? ORDER BY started_at ASC`, [record.id]
    );
    const [[profile]] = await db.query(
      'SELECT work_mode FROM hrms_employee_profiles WHERE employee_user_id = ? LIMIT 1', [employeeId]
    );
    const workingMinutes = await persistedWorkedMinutes(record);
    const breakTotal = breakRows.reduce((total, item) => total + Number(item.duration_minutes || 0), 0);
    const location = (latitude, longitude) => latitude == null || longitude == null
      ? null : { latitude: Number(latitude), longitude: Number(longitude), accuracy: null };
    return ok(res, {
      date,
      status: correctionStatus(record),
      checkInAt: sqlDateTime(record.check_in_at),
      checkOutAt: sqlDateTime(record.check_out_at),
      workingMinutes,
      breakMinutes: breakTotal,
      breaks: breakRows.map((item) => ({
        startedAt: sqlDateTime(item.started_at), endedAt: sqlDateTime(item.ended_at),
        durationMinutes: Number(item.duration_minutes || 0), reason: item.exceeded_comment || null
      })),
      employeeName: person.full_name, employeeId, staffId: person.staff_id,
      workMode: profile && profile.work_mode || record.check_in_method || null,
      checkInLocation: location(record.check_in_latitude, record.check_in_longitude),
      checkOutLocation: location(record.check_out_latitude, record.check_out_longitude),
      adminCorrection: record.admin_status_override ? {
        status: record.admin_status_override,
        reason: record.admin_override_reason,
        correctedAt: sqlDateTime(record.admin_override_at)
      } : null
    });
  } catch (error) {
    console.error('GET /attendance/details', error);
    return fail(res, 500, 'Unable to load attendance details. Please try again.');
  }
}

async function myHistory(req, res) {
  try {
    const month = parseMonthParam(req.query.month);
    if (!month) return fail(res, 400, 'month must be YYYY-MM');
    const employeeId = req.user.id;
    const start = month + '-01';

    const [rows] = await db.query(
      'SELECT * FROM attendance_records WHERE employee_id = ? AND attendance_date >= ? AND attendance_date < DATE_ADD(?, INTERVAL 1 MONTH) ORDER BY attendance_date DESC',
      [employeeId, start, start]
    );

    let present = 0;
    let absentCount = 0;
    let late = 0;
    let earlyExit = 0;

    const calendarData = {};
    const records = rows.map(function (row) {
      const item = serializeRecord(row);
      if (item.status === 'Present') present += 1;
      if (item.status === 'Absent') absentCount += 1;
      if (item.status === 'Late') late += 1;
      if (item.status === 'Early Exit') earlyExit += 1;

      calendarData[item.date] = {
        status: item.status,
        checkIn: item.checkIn,
        checkOut: item.checkOut,
        isLate: item.isLate,
        workingMinutes: item.workingMinutes
      };

      return item;
    });

    const [permissions] = await db.query(
      'SELECT * FROM attendance_permission_requests WHERE employee_id = ? AND request_date >= ? AND request_date < DATE_ADD(?, INTERVAL 1 MONTH) ORDER BY created_at DESC',
      [employeeId, start, start]
    );

    return ok(res, {
      month: month,
      summary: { present: present, absent: absentCount, late: late, earlyExit: earlyExit },
      calendarData: calendarData,
      records: records,
      requests: permissions.map(function (row) {
        return {
          id: row.id,
          type: String(row.request_type).replace(/_/g, ' '),
          date: row.request_date,
          reason: row.reason,
          salary_mode: row.salary_mode || null,
          status: capitalize(row.status)
        };
      })
    });
  } catch (error) {
    console.error('GET /attendance/me', error);
    return fail(res, 500, error.message);
  }
}

async function employeeDashboard(req, res) {
  try {
    const employeeId = req.user.id;
    const date = policy.todayIstDate();
    const month = parseMonthParam(req.query.month);
    if (!month) return fail(res, 400, 'month must be YYYY-MM');
    const [monthYear, monthNumber] = month.split('-').map(Number);
    const monthEndDate = `${month}-${String(new Date(Date.UTC(monthYear, monthNumber, 0)).getUTCDate()).padStart(2, '0')}`;

    const people = await staff.listActiveStaff(db);
    const person = people.find(function (item) {
      return String(item.id) === String(employeeId);
    });
    if (!person) return fail(res, 403, 'Employee account is not active');
    const [profileRows] = await db.query('SELECT id, work_mode FROM hrms_employee_profiles WHERE employee_user_id = ?', [employeeId]);

    let record = await getRecord(employeeId, date);
    // Only a recent yesterday record belonging to a genuine overnight shift
    // may carry into today. Historical open rows are intentionally ignored.
    if (!record) {
      record = await eligibleOvernightRecord(employeeId, date);
    }
    const checkedIn = Boolean(record && record.check_in_at && !record.check_out_at);
    const checkedOut = Boolean(record && record.check_out_at);
    await ensureReclockRequestColumns();
    const [reclockRows] = checkedOut
      ? await db.query(
          `SELECT id, status, reclocked_at FROM attendance_permission_requests
           WHERE employee_id = ? AND request_date = ? AND request_type = 'reclock_in'
           ORDER BY created_at DESC LIMIT 1`,
          [employeeId, date]
        )
      : [[]];
    const latestReclockRequest = reclockRows[0] || null;
    const currentBreak = checkedIn ? await activeBreak(record.id) : null;
    const [completedBreakRows] = record && record.check_in_at
      ? await db.query(
          `SELECT id FROM attendance_breaks
           WHERE attendance_id = ? AND status IN ('completed', 'auto_closed')
           ORDER BY id DESC LIMIT 1`,
          [record.id]
        )
      : [[]];
    const lunchWindow = await lunchWindowFor(employeeId);
    const activeBreakMinutes = currentBreak
      ? Math.max(0, policy.minutesBetween(sqlDateTime(currentBreak.started_at), policy.nowIstDateTime()))
      : 0;
    const breakCommentRequired = Boolean(currentBreak) &&
      timeSeconds(policy.partsInZone().time) >= timeSeconds(lunchWindow.end) &&
      !String(currentBreak.exceeded_comment || '').trim();

    const [monthRows] = await db.query(
      `SELECT id, employee_id, attendance_date, check_in_at, check_out_at, is_late, attendance_status, admin_status_override
       FROM attendance_records
       WHERE employee_id = ?
         AND attendance_date >= ?
         AND attendance_date <= LAST_DAY(?)
       ORDER BY attendance_date ASC`,
      [employeeId, month + '-01', month + '-01']
    );

    let presentDays = monthRows.filter(function (row) {
      return Boolean(row.check_in_at) && String(row.attendance_status) !== 'absent';
    }).length;

    let lateDays = monthRows.filter(function (row) {
      return Boolean(Number(row.is_late)) && String(row.attendance_status) !== 'absent';
    }).length;

    let absentDays = monthRows.filter(function (row) {
      return String(row.attendance_status) === 'absent';
    }).length;

    const timeSettings = await policy.getTimeSettings(db);
    const dailyTargetMinutes = shiftDurationMinutes(timeSettings.shiftStart, timeSettings.shiftEnd);
    const [policyRows] = await db.query('SELECT weekly_off_days FROM hrms_payroll_policy WHERE id = 1').catch(() => [[]]);
    let globalWeeklyOffDays = [0];
    try { globalWeeklyOffDays = JSON.parse((policyRows[0] && policyRows[0].weekly_off_days) || '[0]').map(Number); } catch (_) {}
    const profileId = profileRows[0] && Number(profileRows[0].id);
    const weeklyResolver = profileId
      ? await weeklyOffTemplates.offDaysForProfileByDate(db, profileId, month + '-01', monthEndDate, globalWeeklyOffDays)
      : { forDate: () => new Set(globalWeeklyOffDays) };
    const monthlyOverrides = await calendar.overridesForPeriod(month + '-01', monthEndDate);
    let monthlyWorkingDays = 0;
    for (let day = 1; day <= new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate(); day += 1) {
      const workDate = month + '-' + String(day).padStart(2, '0');
      if (employeeWorkingDay(workDate, weeklyResolver, monthlyOverrides)) monthlyWorkingDays += 1;
    }
    const targetMinutes = dailyTargetMinutes * monthlyWorkingDays;
    const completedMinutes = await Promise.all(monthRows.map(persistedWorkedMinutes));
    let actualMinutes = completedMinutes.reduce(function (sum, minutes) {
      return sum + minutes;
    }, 0);

    // Keep a date-keyed representation as well as the list. Older employee
    // clients use the keyed form, while newer ones use month_records.
    const calendarData = {};
    const monthRecords = monthRows.map(function (row) {
      const item = {
        id: row.id,
        work_date: sqlDate(row.attendance_date),
        clock_in_at: row.check_in_at ? sqlDateTime(row.check_in_at) : null,
        clock_out_at: row.check_out_at ? sqlDateTime(row.check_out_at) : null,
        is_late: Boolean(Number(row.is_late)),
        // An admin correction is the final status for both portals. It can
        // intentionally exist without a fabricated clock-in timestamp.
        attendance_status: row.admin_status_override || row.attendance_status || (row.check_in_at ? 'present' : 'absent'),
        admin_status_override: row.admin_status_override || null,
      };
      calendarData[item.work_date] = item;
      return item;
    });

    // Admin calendar holidays are shared data, unlike the former browser-only
    // calendar setting. They override an empty attendance day for employees.
    await db.query(`CREATE TABLE IF NOT EXISTS hrms_calendar_overrides (
      calendar_date DATE NOT NULL PRIMARY KEY,
      status ENUM('Working Day', 'Weekly Off', 'Holiday') NOT NULL,
      scope VARCHAR(40) NOT NULL DEFAULT 'All Employees',
      reason VARCHAR(255) NOT NULL,
      updated_by INT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);
    const [calendarOverrides] = await db.query(
      `SELECT DATE_FORMAT(calendar_date, '%Y-%m-%d') AS work_date, status
       FROM hrms_calendar_overrides
       WHERE calendar_date >= ? AND calendar_date <= LAST_DAY(?)`,
      [month + '-01', month + '-01']
    );
    calendarOverrides.forEach(function (override) {
      if (override.status === 'Holiday' && !calendarData[override.work_date]) {
        calendarData[override.work_date] = {
          work_date: override.work_date,
          status: 'holiday',
          attendance_status: 'holiday',
          is_late: false,
          clock_in_at: null,
          check_in_at: null,
        };
      }
    });
    // The employee calendar must use the same effective-dated template as
    // payroll.  A real attendance row wins; otherwise weekly offs are shown
    // explicitly so a browser-side Sunday assumption cannot override it.
    const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
    for (let day = 1; day <= monthEnd; day += 1) {
      const workDate = month + '-' + String(day).padStart(2, '0');
      if (!employeeWorkingDay(workDate, weeklyResolver, monthlyOverrides)) {
        const isHoliday = monthlyOverrides.get(workDate) === 'Holiday';
        const status = isHoliday ? 'holiday' : 'weekly_off';
        calendarData[workDate] = { work_date: workDate, status, attendance_status: status, is_late: false, clock_in_at: null, check_in_at: null };
      } else if (!calendarData[workDate] && workDate < date) {
        // A completed working day without a clock record is an absence. Keep
        // it in the employee calendar so the mobile view matches admin.
        const item = {
          work_date: workDate,
          status: 'absent',
          attendance_status: 'absent',
          is_late: false,
          clock_in_at: null,
          check_in_at: null,
        };
        calendarData[workDate] = item;
        monthRecords.push(item);
      }
    }
    // The Flutter calendar reads month_records before calendarData.  Mark a
    // record that falls on the employee's configured off day as OFF there as
    // well, so it cannot visually override the template in the employee app.
    monthRecords.forEach(function (item) {
      if (!employeeWorkingDay(item.work_date, weeklyResolver, monthlyOverrides)) {
        item.attendance_status = monthlyOverrides.get(item.work_date) === 'Holiday' ? 'holiday' : 'weekly_off';
        item.is_late = false;
      }
    });
    const [approvedOneDayLeaves] = await db.query(
      `SELECT DATE_FORMAT(l.from_date, '%Y-%m-%d') AS work_date, l.leave_type
       FROM employee_leaves l
       LEFT JOIN hrms_leave_approval_links link ON link.leave_id = l.id
       LEFT JOIN attendance_permission_requests approval ON approval.id = link.approval_request_id
       WHERE l.employee_id = ? AND l.status = 'APPROVED'
         AND from_date = to_date AND LOWER(duration_type) = 'full day'
         AND l.from_date >= ? AND l.from_date <= LAST_DAY(?)`,
      [employeeId, month + '-01', month + '-01']
    );
    approvedOneDayLeaves.forEach(function (leave) {
      const workDate = leave.work_date;
      // Weekly offs and holidays never become a leave attendance day.
      if (!employeeWorkingDay(workDate, weeklyResolver, monthlyOverrides)) return;
      let item = calendarData[workDate];
      if (!item) {
        item = { work_date: workDate, clock_in_at: null, clock_out_at: null, is_late: false };
        calendarData[workDate] = item;
        monthRecords.push(item);
      }
      // This is a response-only leave status. It does not create or
      // alter an attendance_records row, so any real clock details remain safe.
      item.attendance_status = ({
        'Earned Leave': 'earned_leave', 'Casual Leave': 'casual_leave',
        'Sick Leave': 'sick_leave', 'Optional Holiday': 'optional_holiday',
      }[leave.leave_type] || 'on_leave');
      item.is_late = false;
    });
    const [regularizations] = await db.query(
      `SELECT DATE_FORMAT(request_date, '%Y-%m-%d') AS work_date, salary_mode
       FROM attendance_permission_requests
       WHERE employee_id = ? AND request_type = 'attendance_regularization'
         AND status = 'approved' AND request_date >= ? AND request_date <= LAST_DAY(?)`,
      [employeeId, month + '-01', month + '-01']
    );
    regularizations.forEach(function (request) {
      if (!employeeWorkingDay(request.work_date, weeklyResolver, monthlyOverrides)) return;
      let item = calendarData[request.work_date];
      if (!item) {
        item = { work_date: request.work_date, clock_in_at: null, clock_out_at: null, is_late: false };
        calendarData[request.work_date] = item;
        monthRecords.push(item);
      }
      item.attendance_status = String(request.salary_mode).toLowerCase() === 'paid' ? 'present' : 'attendance_regularization';
      item.regularization = true;
      item.approved_regularization = String(request.salary_mode).toLowerCase() === 'paid';
      item.is_late = false;
    });
    presentDays = monthRecords.filter((item) => (Boolean(item.clock_in_at) || item.approved_regularization || String(item.admin_status_override).toLowerCase() === 'present') && item.attendance_status !== 'weekly_off' && item.attendance_status !== 'holiday' && item.attendance_status !== 'absent').length;
    lateDays = monthRecords.filter((item) => Boolean(item.is_late) && item.attendance_status !== 'weekly_off' && item.attendance_status !== 'holiday' && item.attendance_status !== 'absent').length;
    absentDays = monthRecords.filter((item) => item.attendance_status === 'absent').length;

    let workedSeconds = Number(record && record.working_minutes || 0) * 60;
    if (checkedIn) {
      const completedBreakMinutes = await breakMinutes(record.id);
      const liveMinutes = Math.max(0,
        policy.minutesBetween(sqlDateTime(record.check_in_at), policy.nowIstDateTime()) - completedBreakMinutes);
      workedSeconds = liveMinutes * 60;
      if (month === date.slice(0, 7)) actualMinutes += liveMinutes;
    }

    return ok(res, {
      employee: { id: person.id, name: person.full_name, staff_id: person.staff_id, role: person.role || null },
      work_mode: profileRows[0] && profileRows[0].work_mode || null,
      date: date,
      status: checkedIn ? 'checked_in' : (checkedOut ? 'checked_out' : 'not_checked_in'),
      session: record && record.check_in_at ? {
        id: record.id,
        work_date: sqlDate(record.attendance_date),
        punch_in: sqlDateTime(record.check_in_at),
        punch_out: sqlDateTime(record.check_out_at),
        clock_in_at: sqlDateTime(record.check_in_at),
        clock_out_at: sqlDateTime(record.check_out_at),
        attendance_status: record.attendance_status,
        worked_seconds: workedSeconds,
        is_late: Boolean(Number(record.is_late))
      } : null,
      actions: {
        can_clock_in: !record || !record.check_in_at ||
          (checkedOut && latestReclockRequest &&
            latestReclockRequest.status === 'approved' && !latestReclockRequest.reclocked_at),
        can_clock_out: checkedIn,
        can_reclock_in_request: checkedOut &&
          (!latestReclockRequest ||
            latestReclockRequest.status === 'rejected' ||
            Boolean(latestReclockRequest.reclocked_at))
      },
      reclock_in_request: latestReclockRequest ? {
        id: latestReclockRequest.id,
        status: capitalize(latestReclockRequest.status),
        reclocked_at: sqlDateTime(latestReclockRequest.reclocked_at)
      } : null,
      active_break: currentBreak ? {
        id: currentBreak.id,
        started_at: sqlDateTime(currentBreak.started_at),
        lunch_start: lunchWindow.start,
        lunch_end: lunchWindow.end,
        elapsed_minutes: activeBreakMinutes,
        comment_required: breakCommentRequired
      } : null,
      break_completed: completedBreakRows.length > 0,
      month_overview: {
        month: month,
        present_days: presentDays,
        absent_days: absentDays,
        late_days: lateDays,
        work_time: {
          actual_minutes: actualMinutes,
          target_minutes: targetMinutes,
          daily_target_minutes: dailyTargetMinutes,
          working_days: monthlyWorkingDays,
          overtime_minutes: Math.max(0, actualMinutes - targetMinutes),
          remaining_minutes: Math.max(0, targetMinutes - actualMinutes),
          shift_start: timeSettings.shiftStart,
          shift_end: timeSettings.shiftEnd,
          is_live: checkedIn && month === date.slice(0, 7)
        }
      },
      month_records: monthRecords,
      calendarData: calendarData
    });
  } catch (error) {
    console.error('GET /attendance/dashboard (employee)', error);
    return fail(res, 500, error.message);
  }
}

async function checkInPolicy(req, res) {
  try {
    const rules = await locationPolicy.getCheckInPolicy(db, req.user && req.user.id);
    return ok(res, {
      workMode: rules.workMode,
      requiresLocation: rules.requiresLocation,
      radiusMeters: rules.radiusMeters
    });
  } catch (error) {
    if (error instanceof locationPolicy.LocationPolicyError) return fail(res, error.status, error.message);
    console.error('GET /attendance/check-in-policy', error);
    return fail(res, 500, 'Unable to load Clock In location policy. Please try again.');
  }
}

async function checkIn(req, res) {
  let connection;
  try {
    if (!req.user || !req.user.id) return fail(res, 401, 'Unauthorized');
    const employeeId = req.user.id;
    const date = policy.todayIstDate();
    const at = policy.nowIstDateTime();
    const method = normalizeMethod((req.body && (req.body.method || req.body.check_in_method)));
    // Gender is used only to select the late-arrival schedule. Older live
    // databases created before this optional profile field must still allow
    // employees to check in while the normal startup migration catches up.
    let profile;
    try {
      [[profile]] = await db.query(
        'SELECT gender FROM hrms_employee_profiles WHERE employee_user_id = ? LIMIT 1',
        [employeeId]
      );
    } catch (profileError) {
      if (profileError.code !== 'ER_BAD_FIELD_ERROR') throw profileError;
      [[profile]] = await db.query(
        'SELECT employee_user_id FROM hrms_employee_profiles WHERE employee_user_id = ? LIMIT 1',
        [employeeId]
      );
    }
    const gender = profile && profile.gender ? profile.gender : 'Male';
    const timeSettings = await policy.getTimeSettings(db);
    const fullShift = String(gender).toLowerCase() === 'female' ? timeSettings.female : timeSettings.male;
    let shift = fullShift;
    let late = policy.isLateCheckIn(at, gender);
    let absent = policy.isAbsentCheckIn(at, gender);
    await ensureReclockRequestColumns();
    await ensureOutstationColumns();
    connection = await db.getConnection();
    await connection.beginTransaction();
    const rules = await locationPolicy.getCheckInPolicy(connection, employeeId, true);
    const [outstationApprovals] = await connection.query(
      `SELECT id FROM attendance_permission_requests
       WHERE employee_id = ? AND request_type = 'outstation_check_in'
         AND status = 'approved' AND cancelled_at IS NULL
         AND approved_from_date <= ? AND approved_to_date >= ? LIMIT 1`,
      [employeeId, date, date]
    );
    const hasOutstationApproval = outstationApprovals.length > 0;
    const [pendingOutstationRequests] = await connection.query(
      `SELECT id FROM attendance_permission_requests
       WHERE employee_id = ? AND request_type = 'outstation_check_in'
         AND status = 'pending' AND cancelled_at IS NULL
         AND outstation_from_date <= ? AND outstation_to_date >= ?
       ORDER BY created_at DESC LIMIT 1`,
      [employeeId, date, date]
    );
    const pendingOutstationRequestId = pendingOutstationRequests[0]
      ? Number(pendingOutstationRequests[0].id)
      : null;
    let isPendingOutstationCheckIn = false;
    let hasActiveFieldTracking = false;
    if (rules.workMode === 'Hybrid' || rules.workMode === 'Field') {
      const [tracking] = await connection.query(
        'SELECT id FROM hrms_field_tracking_sessions WHERE employee_user_id = ? AND is_active = 1 ORDER BY id DESC LIMIT 1',
        [employeeId]
      );
      hasActiveFieldTracking = tracking.length > 0;
      if (!tracking.length && rules.workMode === 'Field') {
        throw new locationPolicy.LocationPolicyError(403, 'Start live tracking before clocking in as a Field employee.');
      }
      if (rules.workMode === 'Hybrid' && !hasOutstationApproval) {
        try {
          locationPolicy.validateCheckIn(rules, req.body || {});
        } catch (error) {
          if (error instanceof locationPolicy.LocationPolicyError) {
            if (pendingOutstationRequestId) {
              isPendingOutstationCheckIn = true;
            } else {
              throw new locationPolicy.LocationPolicyError(403, 'You are outside all office locations. Submit an Outstation Check In request to check in here.');
            }
          } else {
            throw error;
          }
        }
      }
    }
    if (!['Hybrid', 'Field'].includes(rules.workMode)) {
      locationPolicy.validateCheckIn(rules, req.body || {});
    }
    const existing = await getRecord(employeeId, date, connection, true);
    let approvedReclock = false;
    if (existing && existing.check_in_at) {
      const [approvedRequests] = existing.check_out_at
        ? await connection.query(
            `SELECT id FROM attendance_permission_requests
             WHERE employee_id = ? AND request_date = ?
               AND request_type = 'reclock_in' AND status = 'approved'
               AND reclocked_at IS NULL
             ORDER BY reviewed_at DESC LIMIT 1`,
            [employeeId, date]
          )
        : [[]];
      approvedReclock = approvedRequests.length > 0;
      if (!approvedReclock) {
        throw new locationPolicy.LocationPolicyError(409, 'Already checked in today');
      }
    }

    const permissionDecision = await approvedPermissionDecision(
      connection,
      employeeId,
      date,
      at,
      fullShift
    );
    if (permissionDecision && permissionDecision.half) {
      shift = fullShift[permissionDecision.half];
      late = policy.isLateCheckIn(at, gender, permissionDecision.half);
      absent = policy.isAbsentCheckIn(at, gender, permissionDecision.half);
    }
    let status = absent ? 'absent' : (late ? 'late' : 'present');
    if (permissionDecision) {
      if (permissionDecision.source === 'approved_half_leave') {
        // The selected work half is still assessed against its own late and
        // absent rules. A paid half leave only pays the leave half; missing
        // the remaining scheduled half is still an absence.
        if (absent) status = 'absent';
        else if (permissionDecision.salaryMode === 'unpaid') status = 'half_leave';
      } else {
        status = permissionDecision.status;
        late = permissionDecision.isLate;
        absent = false;
      }
    }
    if (isPendingOutstationCheckIn) {
      status = 'pending_outstation';
    }
    if (approvedReclock) {
      // Preserve the original check-in time. The employee resumes the same
      // workday and the duration is calculated from that original timestamp.
      await connection.query(
        `UPDATE attendance_records
         SET check_out_at = NULL, check_out_latitude = NULL, check_out_longitude = NULL, working_minutes = 0, session_status = 'active'
         WHERE id = ?`,
        [existing.id]
      );
      await connection.query(
        `UPDATE attendance_permission_requests
         SET reclocked_at = ?
         WHERE employee_id = ? AND request_date = ?
           AND request_type = 'reclock_in' AND status = 'approved'
           AND reclocked_at IS NULL`,
        [at, employeeId, date]
      );
    } else if (existing) {
      await connection.query(
        "UPDATE attendance_records SET check_in_at = ?, check_in_method = ?, is_late = ?, attendance_status = ?, outstation_request_id = ?, session_status = 'active' WHERE id = ?",
        [at, method, late ? 1 : 0, status, isPendingOutstationCheckIn ? pendingOutstationRequestId : null, existing.id]
      );
    } else {
      await connection.query(
        "INSERT INTO attendance_records (employee_id, attendance_date, check_in_at, check_in_method, is_late, attendance_status, outstation_request_id, session_status) VALUES (?, ?, ?, ?, ?, ?, ?, 'active')",
        [employeeId, date, at, method, late ? 1 : 0, status, isPendingOutstationCheckIn ? pendingOutstationRequestId : null]
      );
    }

    if (!approvedReclock) {
      const [latitude, longitude] = clockLocation(req.body);
      await connection.query(
        'UPDATE attendance_records SET check_in_latitude = ?, check_in_longitude = ?, scheduled_shift_start = ?, scheduled_shift_end = ?, scheduled_late_after = ? WHERE employee_id = ? AND attendance_date = ?',
        [latitude, longitude, shift.shiftStart, shift.shiftEnd, shift.lateAfter, employeeId, date]
      );
    }

    if (rules.requiresLocation) {
      // A Hybrid employee keeps the assigned Hybrid work mode in their
      // profile, but their current live location must remain Field while a
      // field-tracking session is active.  Previously Clock In overwrote that
      // temporary status with "hybrid", which removed the employee from the
      // admin Field section despite tracking still being active.
      const currentLocationStatus = hasActiveFieldTracking ? 'field' : rules.workMode.toLowerCase();
      await connection.query(
        `INSERT INTO hrms_employee_location_status (employee_user_id, status)
         VALUES (?, ?)
         ON DUPLICATE KEY UPDATE status = VALUES(status), updated_at = CURRENT_TIMESTAMP`,
        [employeeId, currentLocationStatus]
      );
    }
    const record = await getRecord(employeeId, date, connection);
    await connection.commit();
    // Attendance is the input to the payroll ledger. Refreshing the unpaid
    // period here keeps admin and employee salary views in sync immediately.
    try { await payrollController.refreshUnpaidForEmployee(employeeId, date); } catch (error) { console.error('Payroll refresh after check-in failed:', error.message); }
    const serialized = serializeRecord(record);
    const person = await staff.findStaffById(db, employeeId);
    const lateMinutes = late ? Math.max(0, Math.floor((policy.timeToSeconds(String(at).slice(11)) - policy.timeToSeconds(shift.lateAfter)) / 60)) : 0;
    const checkInBody = late
      ? `${person && person.full_name || 'Employee'} checked in at ${String(at).slice(11, 16)} — ${lateMinutes} min late.`
      : `${person && person.full_name || 'Employee'} checked in at ${String(at).slice(11, 16)}.`;
    const cards = await messaging.createAttendanceSystemCards(db, {
      employeeId, attendanceDate: date, eventType: late ? 'late_check_in' : 'check_in', eventKey: `check-in-record:${record.id}`,
      body: checkInBody, payload: { attendanceId: record.id, checkInAt: at, isLate: late, lateMinutes }
    });
    const io = req.app.get('io');
    await messaging.emitMessages(io, db, cards);
    return ok(res, serialized, 'Checked in');
  } catch (error) {
    if (connection) await connection.rollback();
    if (error instanceof locationPolicy.LocationPolicyError) return fail(res, error.status, error.message);
    console.error('POST /attendance/check-in', error);
    return fail(res, 500, 'Unable to save Clock In. Please try again.');
  } finally {
    if (connection) connection.release();
  }
}

async function checkOut(req, res) {
  try {
    const employeeId = req.user.id;
    const date = policy.todayIstDate();
    const at = policy.nowIstDateTime();
    const reason = String((req.body && req.body.reason) || '').trim();
    if (reason.length < 3 || reason.length > 1000) {
      return fail(res, 400, 'Enter a clock out reason between 3 and 1000 characters.');
    }
    let record = await getRecord(employeeId, date);
    if (!record) {
      record = await eligibleOvernightRecord(employeeId, date);
    }
    if (!record || !record.check_in_at) return fail(res, 409, 'Check in before checking out');
    if (record.check_out_at) return fail(res, 409, 'Already checked out today');

    await db.query(
      `UPDATE attendance_breaks
       SET ended_at = ?, duration_minutes = GREATEST(0, TIMESTAMPDIFF(MINUTE, started_at, ?)), status = 'auto_closed'
       WHERE attendance_id = ? AND status = 'active'`,
      [at, at, record.id]
    );
    const breaks = await breakMinutes(record.id);
    const rawMinutes = policy.minutesBetween(sqlDateTime(record.check_in_at), at);
    const workingMinutes = Math.max(0, rawMinutes - breaks);
    const status = computeStatus({
      check_in_at: record.check_in_at,
      check_out_at: at,
      working_minutes: workingMinutes,
      is_late: record.is_late,
      attendance_status: record.attendance_status,
      attendance_date: record.attendance_date,
      scheduled_shift_start: record.scheduled_shift_start,
      scheduled_shift_end: record.scheduled_shift_end
    });

    const [latitude, longitude] = clockLocation(req.body);
    const earlyMinutes = earlyExitMinutes(record, at);
    await db.query(
      "UPDATE attendance_records SET check_out_at = ?, working_minutes = ?, early_exit_minutes = ?, attendance_status = ?, session_status = 'completed', clock_out_reason = ?, tracking_stop_reason = ?, check_out_latitude = ?, check_out_longitude = ? WHERE id = ?",
      [at, workingMinutes, earlyMinutes, status, reason, reason, latitude, longitude, record.id]
    );
    await recordAutomaticOvertime(employeeId, record.id, sqlDate(record.attendance_date), workingMinutes);

    const reminderEventId = Number(req.body && req.body.reminderEventId);
    if (Number.isInteger(reminderEventId) && reminderEventId > 0) {
      await db.query(
        `UPDATE hrms_clock_out_reminder_events
         SET event_status = 'responded', response = 'clock_out_now', responded_at = ?
         WHERE id = ? AND employee_user_id = ? AND attendance_id = ? AND event_status = 'pending'`,
        [at, reminderEventId, employeeId, record.id]
      );
    }

    await db.query(
      `UPDATE hrms_field_tracking_sessions
       SET is_active = 0,
           stopped_at = ?,
           stop_reason = ?
       WHERE employee_user_id = ?
         AND is_active = 1`,
      [at, reason, employeeId]
    );

    const updated = await getRecord(employeeId, sqlDate(record.attendance_date));
    try { await payrollController.refreshUnpaidForEmployee(employeeId, sqlDate(record.attendance_date)); } catch (error) { console.error('Payroll refresh after check-out failed:', error.message); }
    const person = await staff.findStaffById(db, employeeId);
    const cards = await messaging.createAttendanceSystemCards(db, {
      employeeId, attendanceDate: sqlDate(record.attendance_date), eventType: 'check_out', eventKey: `check-out-record:${record.id}`,
      body: `${person && person.full_name || 'Employee'} checked out at ${String(at).slice(11, 16)}.`,
      payload: { attendanceId: record.id, checkOutAt: at, workingMinutes }
    });
    const io = req.app.get('io');
    await messaging.emitMessages(io, db, cards);
    return ok(res, serializeRecord(updated), 'Checked out');
  } catch (error) {
    console.error('POST /attendance/check-out', error);
    return fail(res, 500, error.message);
  }
}

async function clockOutReminderStatus(req, res) {
  try {
    const status = await clockOutReminder.statusForEmployee(db, req.user.id, new Date(), true);
    return ok(res, status, 'Clock-out reminder status loaded.');
  } catch (error) {
    console.error('GET /attendance/clock-out-reminder', { employeeId: req.user && req.user.id, error: error.message });
    return fail(res, error.status || 500, error.status ? error.message : 'Unable to load clock-out reminder status.');
  }
}

async function clockOutReminderResponse(req, res) {
  try {
    const employeeId = req.user.id;
    const action = String(req.body && req.body.action || '').trim();
    const eventId = Number(req.body && req.body.eventId);
    if (!['still_working', 'clock_out_now', 'snooze'].includes(action) || !Number.isInteger(eventId) || eventId < 1) {
      return fail(res, 400, 'A valid reminder action and event ID are required.');
    }
    const [events] = await db.query(
      `SELECT e.*, a.check_out_at FROM hrms_clock_out_reminder_events e
       INNER JOIN attendance_records a ON a.id = e.attendance_id
       WHERE e.id = ? AND e.employee_user_id = ? LIMIT 1`, [eventId, employeeId]);
    const event = events[0];
    if (!event) return fail(res, 404, 'Clock-out reminder was not found.');
    if (event.check_out_at) return fail(res, 409, 'You are already checked out.');
    if (event.event_status !== 'pending') return fail(res, 409, 'This clock-out reminder has already been handled.');

    if (action === 'clock_out_now') {
      req.body = { reason: 'Clock-out reminder confirmation', reminderEventId: eventId };
      return checkOut(req, res);
    }
    if (action === 'snooze') {
      const [settingsRows] = await db.query('SELECT auto_clock_out_snooze_minutes FROM hrms_tracking_settings WHERE id = 1');
      const minutes = Number(settingsRows[0] && settingsRows[0].auto_clock_out_snooze_minutes || 15);
      await db.query(
        `UPDATE hrms_clock_out_reminder_events
         SET event_status = 'responded', response = 'snooze', responded_at = CURRENT_TIMESTAMP,
             snoozed_until = DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? MINUTE)
         WHERE id = ? AND event_status = 'pending'`, [minutes, eventId]);
      return ok(res, { eventId, snoozedMinutes: minutes }, 'Clock-out reminder snoozed.');
    }
    await db.query(
      `UPDATE hrms_clock_out_reminder_events
       SET event_status = 'responded', response = 'still_working', responded_at = CURRENT_TIMESTAMP
       WHERE id = ? AND event_status = 'pending'`, [eventId]);
    return ok(res, { eventId }, 'Your work session remains active.');
  } catch (error) {
    console.error('POST /attendance/clock-out-reminder/response', { employeeId: req.user && req.user.id, error: error.message });
    return fail(res, error.status || 500, error.status ? error.message : 'Unable to save clock-out reminder response.');
  }
}

async function startBreak(req, res) {
  try {
    const record = await getRecord(req.user.id, policy.todayIstDate());
    if (!record || !record.check_in_at || record.check_out_at) {
      return fail(res, 409, 'Clock in before starting a break.');
    }
    const existing = await activeBreak(record.id);
    if (existing) return fail(res, 409, 'A break is already active.');
    const [completed] = await db.query(
      `SELECT id FROM attendance_breaks
       WHERE attendance_id = ? AND status IN ('completed', 'auto_closed')
       LIMIT 1`,
      [record.id]
    );
    if (completed.length) return fail(res, 409, 'Today\'s break is already completed.');
    const startedAt = policy.nowIstDateTime();
    const lunchWindow = await lunchWindowFor(req.user.id);
    const currentTime = policy.partsInZone().time;
    if (timeSeconds(currentTime) < timeSeconds(lunchWindow.start) ||
        timeSeconds(currentTime) >= timeSeconds(lunchWindow.end)) {
      return fail(res, 409, `Lunch is available from ${lunchWindow.start.slice(0, 5)} to ${lunchWindow.end.slice(0, 5)}.`);
    }
    const [result] = await db.query(
      `INSERT INTO attendance_breaks (attendance_id, started_at, status)
       VALUES (?, ?, 'active')`,
      [record.id, startedAt]
    );
    return ok(res, { id: result.insertId, started_at: startedAt }, 'Break started.');
  } catch (error) {
    console.error('POST /attendance/break-in', error);
    return fail(res, 500, 'Unable to start break.');
  }
}

async function endBreak(req, res) {
  try {
    const record = await getRecord(req.user.id, policy.todayIstDate());
    if (!record || !record.check_in_at || record.check_out_at) {
      return fail(res, 409, 'There is no active attendance session.');
    }
    const current = await activeBreak(record.id);
    if (!current) return fail(res, 409, 'There is no active break.');
    const endedAt = policy.nowIstDateTime();
    const minutes = Math.max(0, policy.minutesBetween(sqlDateTime(current.started_at), endedAt));
    await db.query(
      `UPDATE attendance_breaks
       SET ended_at = ?, duration_minutes = ?, status = 'completed'
       WHERE id = ? AND status = 'active'`,
      [endedAt, minutes, current.id]
    );
    return ok(res, { id: current.id, ended_at: endedAt, duration_minutes: minutes }, 'Break ended.');
  } catch (error) {
    console.error('POST /attendance/break-out', error);
    return fail(res, 500, 'Unable to end break.');
  }
}

async function submitExceededBreakComment(req, res) {
  try {
    const comment = String((req.body && req.body.comment) || '').trim();
    if (comment.length < 3 || comment.length > 1000) {
      return fail(res, 400, 'Enter a break reason between 3 and 1000 characters.');
    }
    const record = await getRecord(req.user.id, policy.todayIstDate());
    if (!record || !record.check_in_at || record.check_out_at) {
      return fail(res, 409, 'There is no active attendance session.');
    }
    const current = await activeBreak(record.id);
    if (!current) return fail(res, 409, 'There is no active break.');
    const lunchWindow = await lunchWindowFor(req.user.id);
    if (timeSeconds(policy.partsInZone().time) < timeSeconds(lunchWindow.end)) {
      return fail(res, 409, 'The fixed lunch end time has not been reached.');
    }
    await db.query(
      `UPDATE attendance_breaks
       SET exceeded_comment = ?, exceeded_comment_at = ?
       WHERE id = ? AND status = 'active'`,
      [comment, policy.nowIstDateTime(), current.id]
    );
    return ok(res, { break_id: current.id }, 'Your break explanation was sent to Admin.');
  } catch (error) {
    console.error('POST /attendance/break-exceeded-comment', error);
    return fail(res, 500, 'Unable to submit your break explanation.');
  }
}

async function heartbeat(req, res) {
  try {
    const employeeId = req.user.id;
    const record = await getRecord(employeeId, policy.todayIstDate());
    if (!record || !record.check_in_at || record.check_out_at) {
      return fail(res, 409, 'There is no active work session.');
    }
    const completedBreakMinutes = await breakMinutes(record.id);
    const workingMinutes = Math.max(0,
      policy.minutesBetween(sqlDateTime(record.check_in_at), policy.nowIstDateTime()) - completedBreakMinutes);
    await db.query(
      "UPDATE attendance_records SET working_minutes = ? WHERE id = ? AND check_out_at IS NULL",
      [workingMinutes, record.id]
    );
    let autoClockout = null;
    if (req.body && req.body.latitude != null) {
      try {
        autoClockout = await autoClockoutService.evaluate(db, employeeId, req.body);
      } catch (error) {
        console.error('Auto clock-out check paused:', error.message);
        autoClockout = { unavailable: true, message: 'Auto clock-out verification is temporarily unavailable.' };
      }
    }
    return ok(res, { attendance_id: record.id, working_minutes: workingMinutes, autoClockout });
  } catch (error) {
    console.error('POST /attendance/heartbeat', error);
    return fail(res, 500, 'Unable to save current work time.');
  }
}

async function autoClockoutResponse(req, res) {
  try {
    const action = String(req.body && req.body.action || '').trim();
    const result = await autoClockoutService.respond(db, req.user.id, action);
    if (!result.ok) return fail(res, 409, result.message);
    return ok(res, result, 'Auto clock-out warning updated.');
  } catch (error) {
    console.error('POST /attendance/auto-clockout-response', error);
    return fail(res, 500, 'Unable to update auto clock-out warning.');
  }
}

async function myPermissions(req, res) {
  try {
    const [rows] = await db.query(
      'SELECT * FROM attendance_permission_requests WHERE employee_id = ? ORDER BY created_at DESC LIMIT 50',
      [req.user.id]
    );
    return ok(res, rows.map(function (row) {
      return {
        id: row.id,
        type: String(row.request_type).replace(/_/g, ' '),
        date: row.request_date,
        start_time: row.permission_start_time || null,
        end_time: row.permission_end_time || null,
        reason: row.reason,
        salary_mode: row.salary_mode || null,
        status: capitalize(row.status)
      };
    }));
  } catch (error) {
    console.error('GET /attendance/permissions/mine', error);
    return fail(res, 500, error.message);
  }
}

async function ensurePermissionTimeColumns() {
  const [startColumns] = await db.query("SHOW COLUMNS FROM attendance_permission_requests LIKE 'permission_start_time'");
  if (!startColumns.length) {
    await db.query('ALTER TABLE attendance_permission_requests ADD COLUMN permission_start_time TIME NULL AFTER request_date');
  }
  const [endColumns] = await db.query("SHOW COLUMNS FROM attendance_permission_requests LIKE 'permission_end_time'");
  if (!endColumns.length) {
    await db.query('ALTER TABLE attendance_permission_requests ADD COLUMN permission_end_time TIME NULL AFTER permission_start_time');
  }
  const [correctionColumns] = await db.query("SHOW COLUMNS FROM attendance_permission_requests LIKE 'correction_kind'");
  if (!correctionColumns.length) {
    await db.query('ALTER TABLE attendance_permission_requests ADD COLUMN correction_kind VARCHAR(48) NULL AFTER salary_mode');
  }
  const [checkInColumns] = await db.query("SHOW COLUMNS FROM attendance_permission_requests LIKE 'corrected_check_in_time'");
  if (!checkInColumns.length) {
    await db.query('ALTER TABLE attendance_permission_requests ADD COLUMN corrected_check_in_time TIME NULL AFTER correction_kind');
  }
  const [checkOutColumns] = await db.query("SHOW COLUMNS FROM attendance_permission_requests LIKE 'corrected_check_out_time'");
  if (!checkOutColumns.length) {
    await db.query('ALTER TABLE attendance_permission_requests ADD COLUMN corrected_check_out_time TIME NULL AFTER corrected_check_in_time');
  }
}

async function ensureOutstationColumns() {
  const columns = [
    ['outstation_location_name', 'VARCHAR(160) NULL'],
    ['outstation_location_address', 'VARCHAR(500) NULL'],
    ['outstation_from_date', 'DATE NULL'],
    ['outstation_to_date', 'DATE NULL'],
    ['approved_from_date', 'DATE NULL'],
    ['approved_to_date', 'DATE NULL'],
    ['rejection_reason', 'VARCHAR(500) NULL'],
    ['cancelled_at', 'DATETIME NULL'],
    ['outstation_client_site_name', 'VARCHAR(160) NULL'],
    ['outstation_latitude', 'DECIMAL(10,7) NULL'],
    ['outstation_longitude', 'DECIMAL(10,7) NULL'],
  ];
  for (const [name, definition] of columns) {
    const [existing] = await db.query("SHOW COLUMNS FROM attendance_permission_requests LIKE '" + name + "'");
    if (!existing.length) await db.query('ALTER TABLE attendance_permission_requests ADD COLUMN `' + name + '` ' + definition);
  }
  const [attendanceColumn] = await db.query("SHOW COLUMNS FROM attendance_records LIKE 'outstation_request_id'");
  if (!attendanceColumn.length) {
    await db.query('ALTER TABLE attendance_records ADD COLUMN outstation_request_id BIGINT UNSIGNED NULL');
  }
  await db.query(`CREATE TABLE IF NOT EXISTS outstation_request_events (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    request_id BIGINT UNSIGNED NOT NULL,
    event_type VARCHAR(40) NOT NULL,
    event_note VARCHAR(500) NULL,
    actor_id BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL,
    KEY idx_outstation_request_events_request (request_id, created_at)
  )`);
}

async function addOutstationEvent(requestId, eventType, note, actorId) {
  await db.query('INSERT INTO outstation_request_events (request_id, event_type, event_note, actor_id, created_at) VALUES (?, ?, ?, ?, ?)', [requestId, eventType, note || null, actorId || null, policy.nowIstDateTime()]);
}

function validDateRange(from, to) {
  return /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && from <= to;
}

async function createOutstationRequest(req, res) {
  try {
    await ensureOutstationColumns();
    const body = req.body || {};
    const name = String(body.locationName || '').trim();
    const siteName = String(body.clientSiteName || '').trim();
    const reason = String(body.reason || '').trim();
    const from = String(body.fromDate || '').trim();
    const to = String(body.toDate || '').trim();
    const latitude = Number(body.latitude); const longitude = Number(body.longitude);
    if (!name || name.length > 160 || !siteName || siteName.length > 160) return fail(res, 400, 'Enter the outstation work location and client/site name.');
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return fail(res, 400, 'Select the outstation location on the map.');
    if (reason.length < 3 || reason.length > 500) return fail(res, 400, 'Enter a reason between 3 and 500 characters.');
    if (!validDateRange(from, to) || to < policy.todayIstDate()) return fail(res, 400, 'Choose a valid outstation date range.');
    const [[profile]] = await db.query('SELECT work_mode FROM hrms_employee_profiles WHERE employee_user_id = ? LIMIT 1', [req.user.id]);
    if (!profile || profile.work_mode !== 'Hybrid') return fail(res, 403, 'Outstation Check In requests are available only to Hybrid employees.');
    const [overlap] = await db.query(
      `SELECT id FROM attendance_permission_requests
       WHERE employee_id = ? AND request_type = 'outstation_check_in'
         AND status IN ('pending','approved') AND cancelled_at IS NULL
         AND COALESCE(approved_from_date, outstation_from_date) <= ?
         AND COALESCE(approved_to_date, outstation_to_date) >= ? LIMIT 1`,
      [req.user.id, to, from]
    );
    if (overlap.length) return fail(res, 409, 'An outstation request already overlaps these dates.');
    const [result] = await db.query(
      `INSERT INTO attendance_permission_requests
       (employee_id, request_type, request_date, reason, status, outstation_location_name, outstation_client_site_name, outstation_latitude, outstation_longitude, outstation_location_address, outstation_from_date, outstation_to_date)
       VALUES (?, 'outstation_check_in', ?, ?, 'pending', ?, ?, ?, ?, NULL, ?, ?)`,
      [req.user.id, from, reason, name, siteName, latitude, longitude, from, to]
    );
    await addOutstationEvent(result.insertId, 'requested', 'Outstation request submitted', req.user.id);
    return ok(res, { id: result.insertId, status: 'Pending' }, 'Outstation Check In request sent to Admin.');
  } catch (error) { console.error('POST /attendance/outstation-requests', error); return fail(res, 500, 'Unable to submit outstation request.'); }
}

async function myOutstationRequests(req, res) {
  try {
    await ensureOutstationColumns();
    await payrollController.ensureDailyPayrollStorage();
    const [rows] = await db.query(`SELECT p.id, p.outstation_location_name, p.outstation_location_address, p.outstation_client_site_name,
      p.outstation_latitude, p.outstation_longitude, p.reason, p.status,
      DATE_FORMAT(outstation_from_date, '%Y-%m-%d') AS fromDate, DATE_FORMAT(outstation_to_date, '%Y-%m-%d') AS toDate,
      DATE_FORMAT(approved_from_date, '%Y-%m-%d') AS approvedFromDate, DATE_FORMAT(approved_to_date, '%Y-%m-%d') AS approvedToDate,
      rejection_reason AS rejectionReason, cancelled_at AS cancelledAt, DATE_FORMAT(p.created_at, '%Y-%m-%d %H:%i') AS createdAt,
      (SELECT COUNT(*) FROM attendance_records ar WHERE ar.outstation_request_id = p.id AND ar.check_in_at IS NOT NULL) AS checkedInDays,
      (SELECT COUNT(*) FROM attendance_records ar WHERE ar.outstation_request_id = p.id AND ar.attendance_status = 'pending_outstation') AS pendingSalaryDays,
      (SELECT COALESCE(MAX(pd.daily_salary), 0) FROM attendance_records ar LEFT JOIN hrms_payroll_daily_entries pd ON pd.employee_user_id = ar.employee_id AND pd.attendance_date = ar.attendance_date WHERE ar.outstation_request_id = p.id AND ar.attendance_status = 'pending_outstation') AS perDaySalary,
      (SELECT COALESCE(SUM(pd.daily_salary), 0) FROM attendance_records ar LEFT JOIN hrms_payroll_daily_entries pd ON pd.employee_user_id = ar.employee_id AND pd.attendance_date = ar.attendance_date WHERE ar.outstation_request_id = p.id AND ar.attendance_status = 'pending_outstation') AS pendingSalaryAmount
      FROM attendance_permission_requests p
      WHERE p.employee_id = ? AND p.request_type = 'outstation_check_in' ORDER BY p.created_at DESC`, [req.user.id]);
    for (const row of rows) {
      const [events] = await db.query(`SELECT event_type AS type, event_note AS note, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS at FROM outstation_request_events WHERE request_id = ? ORDER BY created_at ASC`, [row.id]);
      row.events = events;
      row.salaryStatus = Number(row.pendingSalaryDays || 0) > 0 ? 'Pending Salary' : (String(row.status).toLowerCase() === 'approved' ? 'Paid on check-in days' : 'Not eligible');
      row.perDaySalary = Math.round(Number(row.perDaySalary || 0) * 100) / 100;
      row.pendingSalaryAmount = Math.round(Number(row.pendingSalaryAmount || 0) * 100) / 100;
      if (String(row.status).toLowerCase() === 'approved' && row.approvedFromDate && row.approvedToDate && (row.approvedFromDate !== row.fromDate || row.approvedToDate !== row.toDate)) row.displayStatus = 'Partially Approved';
    }
    const pendingItems = rows.filter((row) => Number(row.pendingSalaryDays || 0) > 0);
    const summary = {
      pendingSalaryAmount: Math.round(pendingItems.reduce((total, row) => total + Number(row.pendingSalaryAmount || 0), 0) * 100) / 100,
      pendingCheckInDays: pendingItems.reduce((total, row) => total + Number(row.pendingSalaryDays || 0), 0),
      pendingRequests: pendingItems.length,
    };
    return ok(res, { items: rows, summary });
  } catch (error) { return fail(res, 500, 'Unable to load outstation requests.'); }
}

async function updateOutstationRequest(req, res) {
  try {
    await ensureOutstationColumns();
    const body = req.body || {};
    const name = String(body.locationName || '').trim();
    const siteName = String(body.clientSiteName || '').trim();
    const reason = String(body.reason || '').trim();
    const from = String(body.fromDate || '').trim();
    const to = String(body.toDate || '').trim();
    const latitude = Number(body.latitude); const longitude = Number(body.longitude);
    if (!name || !siteName || reason.length < 3 || !validDateRange(from, to) || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return fail(res, 400, 'Enter valid outstation request details and a map location.');
    if (from <= policy.todayIstDate()) return fail(res, 400, 'Outstation requests can be edited only before the start date.');
    const [result] = await db.query(`UPDATE attendance_permission_requests SET outstation_location_name = ?, outstation_client_site_name = ?, outstation_latitude = ?, outstation_longitude = ?, reason = ?, outstation_from_date = ?, outstation_to_date = ?, request_date = ?
      WHERE id = ? AND employee_id = ? AND request_type = 'outstation_check_in' AND status = 'pending' AND cancelled_at IS NULL AND outstation_from_date > ?`,
      [name, siteName, latitude, longitude, reason, from, to, from, Number(req.params.id), req.user.id, policy.todayIstDate()]);
    if (!result.affectedRows) return fail(res, 409, 'This pending request can no longer be edited.');
    await addOutstationEvent(Number(req.params.id), 'edited', 'Request details updated by employee', req.user.id);
    return ok(res, null, 'Outstation request updated.');
  } catch (_) { return fail(res, 500, 'Unable to update outstation request.'); }
}

async function cancelOutstationRequest(req, res) {
  try {
    await ensureOutstationColumns();
    const id = Number(req.params.id);
    const [result] = await db.query(`UPDATE attendance_permission_requests SET cancelled_at = ?, status = 'cancelled', rejection_reason = 'Cancelled by employee'
      WHERE id = ? AND employee_id = ? AND request_type = 'outstation_check_in' AND status = 'pending' AND cancelled_at IS NULL AND outstation_from_date > ?`, [policy.nowIstDateTime(), id, req.user.id, policy.todayIstDate()]);
    if (!result.affectedRows) return fail(res, 404, 'Pending outstation request not found.');
    await db.query(`UPDATE attendance_records SET attendance_status = 'absent' WHERE employee_id = ? AND outstation_request_id = ? AND attendance_status = 'pending_outstation'`, [req.user.id, id]);
    const [dates] = await db.query(`SELECT DATE_FORMAT(attendance_date, '%Y-%m-%d') AS date FROM attendance_records WHERE employee_id = ? AND outstation_request_id = ?`, [req.user.id, id]);
    for (const row of dates) {
      try { await payrollController.refreshUnpaidForEmployee(req.user.id, row.date); } catch (error) { console.error('Payroll refresh after outstation cancellation failed:', error.message); }
    }
    await addOutstationEvent(id, 'cancelled', 'Request cancelled by employee; provisional check-ins marked absent', req.user.id);
    return ok(res, null, 'Outstation request cancelled.');
  } catch (error) { return fail(res, 500, 'Unable to cancel outstation request.'); }
}

async function createPermission(req, res) {
  try {
    const type = String((req.body && (req.body.type || req.body.request_type)) || '').toLowerCase().replace(/\s+/g, '_');
    const allowed = { leave: 1, late_entry: 1, early_exit: 1, risk_leave: 1, permission: 1, attendance_regularization: 1 };
    if (!allowed[type]) return fail(res, 400, 'Invalid request type');
    const date = parseDateParam(req.body && (req.body.date || req.body.request_date));
    if (!date) return fail(res, 400, 'date must be YYYY-MM-DD');
    if (type === 'attendance_regularization' && date >= policy.todayIstDate()) {
      return fail(res, 400, 'Attendance regularization is available only for a past working day');
    }
    if (type === 'attendance_regularization') {
      const overrides = await calendar.overridesForPeriod(date, date);
      if (!calendar.isWorkingDay(date, new Set([0]), overrides)) {
        return fail(res, 400, 'Attendance regularization cannot be requested for a holiday or weekly off');
      }
    }
    const reason = String((req.body && req.body.reason) || '').trim();
    const startTime = String((req.body && req.body.start_time) || '').trim();
    const endTime = String((req.body && req.body.end_time) || '').trim();
    const correctionKind = String((req.body && req.body.correction_kind) || '').trim().toLowerCase();
    const correctedCheckIn = String((req.body && req.body.corrected_check_in) || '').trim();
    const correctedCheckOut = String((req.body && req.body.corrected_check_out) || '').trim();
    if (type === 'permission' && (!/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime) || startTime >= endTime)) {
      return fail(res, 400, 'Permission start and end times are required, and the end time must be later');
    }
    if (type === 'attendance_regularization' && (reason.length < 3 || reason.length > 350)) {
      return fail(res, 400, 'Enter a reason between 3 and 350 characters');
    }
    if (type === 'attendance_regularization') {
      const allowedCorrectionKinds = ['incorrect_automatic_absence', 'missing_check_in', 'missing_check_out', 'incorrect_time'];
      if (!allowedCorrectionKinds.includes(correctionKind)) return fail(res, 400, 'Choose a valid correction type');
      const needsCheckIn = correctionKind === 'missing_check_in' || correctionKind === 'incorrect_time';
      const needsCheckOut = correctionKind === 'missing_check_out' || correctionKind === 'incorrect_time';
      if ((needsCheckIn && !/^\d{2}:\d{2}$/.test(correctedCheckIn)) ||
          (needsCheckOut && !/^\d{2}:\d{2}$/.test(correctedCheckOut))) {
        return fail(res, 400, 'Enter the requested corrected time in HH:MM format');
      }
      if (correctedCheckIn && correctedCheckOut && correctedCheckOut <= correctedCheckIn) {
        return fail(res, 400, 'Corrected check-out must be after check-in');
      }
    }
    if (type === 'attendance_regularization') {
      const [existing] = await db.query(
        `SELECT id FROM attendance_permission_requests
         WHERE employee_id = ? AND request_date = ? AND request_type = ? AND status = 'pending'`,
        [req.user.id, date, type]
      );
      if (existing.length) return fail(res, 409, 'An attendance regularization request is already pending for this date');
    }

    await ensurePermissionTimeColumns();

    const [result] = await db.query(
      "INSERT INTO attendance_permission_requests (employee_id, request_type, request_date, permission_start_time, permission_end_time, correction_kind, corrected_check_in_time, corrected_check_out_time, reason, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
      [req.user.id, type, date, type === 'permission' ? startTime + ':00' : null, type === 'permission' ? endTime + ':00' : null, type === 'attendance_regularization' ? correctionKind : null, type === 'attendance_regularization' && correctedCheckIn ? correctedCheckIn + ':00' : null, type === 'attendance_regularization' && correctedCheckOut ? correctedCheckOut + ':00' : null, reason || null]
    );
    return ok(res, { id: result.insertId, type: type, date: date, correction_kind: correctionKind || null, corrected_check_in: correctedCheckIn || null, corrected_check_out: correctedCheckOut || null, reason: reason, status: 'Pending' }, 'Request submitted');
  } catch (error) {
    console.error('POST /attendance/permissions', error);
    return fail(res, 500, error.message);
  }
}

async function ensureCorrectionTable() {
  await db.query(`CREATE TABLE IF NOT EXISTS attendance_correction_requests (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, employee_id INT NOT NULL,
    attendance_date DATE NOT NULL, correction_type VARCHAR(64) NOT NULL,
    corrected_check_in TIME NULL, corrected_check_out TIME NULL, corrected_location JSON NULL,
    reason TEXT NOT NULL, attachment_path VARCHAR(500) NULL, original_values JSON NULL,
    status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
    rejection_reason TEXT NULL, requested_at DATETIME NOT NULL, requested_by INT NOT NULL,
    reviewed_at DATETIME NULL, reviewed_by INT NULL, KEY correction_employee_date (employee_id, attendance_date)
  )`);
}
async function correctionRequestStatus(req, res) {
  try { await ensureCorrectionTable(); const date = parseDateParam(req.query.date); if (!date) return fail(res, 400, 'date must be YYYY-MM-DD');
    const employeeId = Number(req.query.employeeId || req.user.id); const isAdmin = String(req.user.userType).toLowerCase() === 'admin';
    if (!isAdmin && employeeId !== req.user.id) return fail(res, 403, 'You can view only your own corrections');
    const record = await getRecord(employeeId, date);
    const [rows] = await db.query('SELECT id, correction_type, status, reason, requested_at, rejection_reason FROM attendance_correction_requests WHERE employee_id = ? AND attendance_date = ? ORDER BY requested_at DESC', [employeeId, date]);
    return ok(res, { record: record ? serializeRecord(record, await staff.findStaffById(db, employeeId)) : null, requests: rows });
  } catch (error) { return fail(res, 500, 'Unable to load correction details. Please try again.'); }
}
async function createCorrection(req, res) {
  try { await ensureCorrectionTable(); const body = req.body || {}; const date = parseDateParam(body.attendanceDate); const type = String(body.correctionType || '').trim(); const reason = String(body.reason || '').trim();
    const allowed = ['incorrect_automatic_absence','missing_check_in','missing_check_out','incorrect_check_in_time','incorrect_check_out_time','incorrect_work_location','other'];
    if (!date || date >= policy.todayIstDate()) return fail(res, 400, 'Choose a valid past attendance date'); if (!allowed.includes(type)) return fail(res, 400, 'Choose a correction type'); if (reason.length < 3) return fail(res, 400, 'Enter a reason of at least 3 characters');
    const inTime = String(body.correctedCheckIn || ''); const outTime = String(body.correctedCheckOut || ''); const needsIn = type === 'missing_check_in' || type === 'incorrect_check_in_time'; const needsOut = type === 'missing_check_out' || type === 'incorrect_check_out_time';
    if ((needsIn && !/^\d{2}:\d{2}$/.test(inTime)) || (needsOut && !/^\d{2}:\d{2}$/.test(outTime))) return fail(res, 400, 'Enter a valid corrected time in HH:MM format'); if (inTime && outTime && outTime < inTime) return fail(res, 400, 'Corrected check-out cannot be earlier than check-in');
    const [pending] = await db.query("SELECT id FROM attendance_correction_requests WHERE employee_id=? AND attendance_date=? AND correction_type=? AND status='pending'", [req.user.id, date, type]); if (pending.length) return fail(res, 409, 'A pending request for this correction already exists');
    const record = await getRecord(req.user.id, date); const original = record ? { checkInAt: sqlDateTime(record.check_in_at), checkOutAt: sqlDateTime(record.check_out_at), status: record.attendance_status } : null;
    const [result] = await db.query('INSERT INTO attendance_correction_requests (employee_id,attendance_date,correction_type,corrected_check_in,corrected_check_out,corrected_location,reason,attachment_path,original_values,status,requested_at,requested_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [req.user.id,date,type,inTime || null,outTime || null,body.correctedLocation ? JSON.stringify(body.correctedLocation) : null,reason,body.attachment || null,JSON.stringify(original),'pending',policy.nowIstDateTime(),req.user.id]);
    return ok(res, { id: result.insertId, status: 'Pending' }, 'Correction request submitted');
  } catch (error) { return fail(res, 500, 'Unable to submit correction request. Please retry.'); }
}

// A completed same-day attendance session can be reopened only after an Admin
// approves this request.  The saved timestamps are included in the request
// reason so the existing Approvals screen can show the full context without a
// second approval UI or a schema change.
async function createReclockInRequest(req, res) {
  try {
    const employeeId = req.user.id;
    const date = policy.todayIstDate();
    const reason = String((req.body && req.body.reason) || '').trim();
    if (reason.length < 3 || reason.length > 350) {
      return fail(res, 400, 'Enter a reason between 3 and 350 characters.');
    }
    await ensureReclockRequestColumns();
    const record = await getRecord(employeeId, date);
    if (!record || !record.check_in_at || !record.check_out_at) {
      return fail(res, 409, 'A completed Clock Out is required before requesting another Clock In.');
    }
    const [pending] = await db.query(
      `SELECT id FROM attendance_permission_requests
       WHERE employee_id = ? AND request_date = ? AND request_type = 'reclock_in' AND status = 'pending'
       LIMIT 1`,
      [employeeId, date]
    );
    if (pending.length) return fail(res, 409, 'Your Clock In request is already awaiting Admin approval.');

    const details = [
      reason,
      '',
      'Original Clock In: ' + sqlDateTime(record.check_in_at),
      'Original Clock Out: ' + sqlDateTime(record.check_out_at),
      'Attendance date: ' + date
    ].join('\n');
    const [result] = await db.query(
      `INSERT INTO attendance_permission_requests
       (employee_id, request_type, request_date, reason, status)
       VALUES (?, 'reclock_in', ?, ?, 'pending')`,
      [employeeId, date, details]
    );
    return ok(res, { id: result.insertId, date: date, status: 'Pending' }, 'Clock In request sent to Admin.');
  } catch (error) {
    console.error('POST /attendance/reclock-in-request', error);
    return fail(res, 500, 'Unable to send Clock In request. Please try again.');
  }
}

async function ensureReclockRequestColumns(connection) {
  const client = connection || db;
  const [columns] = await client.query(
    "SHOW COLUMNS FROM attendance_permission_requests LIKE 'reclocked_at'"
  );
  if (!columns.length) {
    await client.query(
      'ALTER TABLE attendance_permission_requests ADD COLUMN reclocked_at DATETIME NULL AFTER reviewed_at'
    );
  }
}

async function adminPermissions(req, res) {
  try {
    const status = String(req.query.status || '').toLowerCase();
    const params = [];
    let where = '1=1';
    if (status && status !== 'all') {
      where += ' AND p.status = ?';
      params.push(status);
    }
    const [rows] = await db.query(
      'SELECT p.*, s.' + staff.quote(staff.STAFF.name) + ' AS full_name FROM attendance_permission_requests p JOIN ' +
      staff.staffFrom() + ' s ON s.' + staff.quote(staff.STAFF.id) + ' = p.employee_id WHERE ' + where +
      ' ORDER BY p.created_at DESC LIMIT 100',
      params
    );
    return ok(res, rows.map(function (row) {
      return {
        id: row.id,
        employee: row.full_name,
        type: String(row.request_type).replace(/_/g, ' '),
        date: row.request_date,
        reason: row.reason,
        status: capitalize(row.status)
      };
    }));
  } catch (error) {
    console.error('GET /attendance/permissions', error);
    return fail(res, 500, error.message);
  }
}

async function reviewPermission(req, res) {
  try {
    const id = Number(req.params.id);
    const status = String((req.body && req.body.status) || '').toLowerCase();
    const salaryMode = String((req.body && req.body.salaryMode) || '').toLowerCase();
    if (status !== 'approved' && status !== 'rejected') return fail(res, 400, 'status must be approved or rejected');
    const at = policy.nowIstDateTime();
    const [[request]] = await db.query(
      "SELECT request_type, employee_id, request_date, permission_start_time, permission_end_time FROM attendance_permission_requests WHERE id = ? AND status = 'pending'",
      [id]
    );
    if (!request) return fail(res, 404, 'Pending request not found');
    if (status === 'approved' && request.request_type === 'permission' &&
        salaryMode !== 'paid' && salaryMode !== 'unpaid') {
      return fail(res, 400, 'Choose paid or unpaid permission before approving');
    }
    const [result] = await db.query(
      "UPDATE attendance_permission_requests SET status = ?, salary_mode = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'",
      [status, request.request_type === 'permission' && status === 'approved' ? salaryMode : null, req.user.id, at, id]
    );
    if (!result.affectedRows) return fail(res, 404, 'Pending request not found');
    const conversationId = await messaging.directConversation(db, request.employee_id, req.user.id);
    const window = request.permission_start_time && request.permission_end_time
      ? ` (${String(request.permission_start_time).slice(0, 5)}–${String(request.permission_end_time).slice(0, 5)})` : '';
    const decision = status === 'approved' ? `approved${request.request_type === 'permission' ? ` as ${salaryMode} permission` : ''}` : 'rejected';
    const messageId = await messaging.addMessage(db, { conversationId, kind: 'system', eventType: 'permission_decision', body: `Your ${String(request.request_type).replace(/_/g, ' ')} request for ${request.request_date} was ${decision}${window}.`, payload: { requestId: id, status, salaryMode: salaryMode || null } });
    const io = req.app.get('io'); const message = await messaging.messageFor(db, messageId);
    await messaging.emitMessages(io, db, [message]);
    return ok(res, { id: id, status: capitalize(status) }, 'Request updated');
  } catch (error) {
    console.error('PATCH /attendance/permissions/:id', error);
    return fail(res, 500, error.message);
  }
}

async function exportCsv(req, res) {
  try {
    const date = parseDateParam(req.query.date);
    if (!date) return fail(res, 400, 'date must be YYYY-MM-DD');
    const employees = await staff.listActiveStaff(db);
    const [records] = await db.query('SELECT * FROM attendance_records WHERE attendance_date = ?', [date]);
    const byId = new Map(records.map(function (row) { return [row.employee_id, row]; }));
    const lines = ['Employee,Staff ID,Role,Check In,Check Out,Method,Status,Working Minutes'];
    employees.forEach(function (person) {
      const row = byId.get(person.id);
      const item = row ? serializeRecord(row, person) : {
        checkIn: '-', checkOut: '-', method: '', status: 'Absent', workingMinutes: 0
      };
      const cols = [person.full_name, person.staff_id, person.role, item.checkIn, item.checkOut, item.method || '', item.status, item.workingMinutes];
      lines.push(cols.map(function (value) {
        return '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"';
      }).join(','));
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="attendance-' + date + '.csv"');
    return res.send(lines.join('\n'));
  } catch (error) {
    console.error('GET /attendance/export', error);
    return fail(res, 500, error.message);
  }
}

async function myExport(req, res) {
  try {
    const month = parseMonthParam(req.query.month);
    if (!month) return fail(res, 400, 'month must be YYYY-MM');
    const [rows] = await db.query(
      'SELECT * FROM attendance_records WHERE employee_id = ? AND attendance_date >= ? AND attendance_date < DATE_ADD(?, INTERVAL 1 MONTH) ORDER BY attendance_date ASC',
      [req.user.id, month + '-01', month + '-01']
    );
    const lines = ['Date,Check In,Check Out,Status'];
    rows.forEach(function (row) {
      const item = serializeRecord(row);
      lines.push([item.date, item.checkIn, item.checkOut, item.status].join(','));
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="my-attendance-' + month + '.csv"');
    return res.send(lines.join('\n'));
  } catch (error) {
    console.error('GET /attendance/me/export', error);
    return fail(res, 500, error.message);
  }
}

module.exports = {
  requireAdmin: requireAdmin,
  dashboard: dashboard,
  clockLogs: clockLogs,
  clockLogCalendar: clockLogCalendar,
  correctClockLogStatus: correctClockLogStatus,
  attendanceDetails: attendanceDetails,
  clockLogRemarks: clockLogRemarks,
  addClockLogRemark: addClockLogRemark,
  myOvertime: myOvertime,
  overtimeHistory: overtimeHistory,
  employeeDashboard: employeeDashboard,
  myHistory: myHistory,
  checkInPolicy: checkInPolicy,
  checkIn: checkIn,
  checkOut: checkOut,
  clockOutReminderStatus: clockOutReminderStatus,
  clockOutReminderResponse: clockOutReminderResponse,
  startBreak: startBreak,
  endBreak: endBreak,
  submitExceededBreakComment: submitExceededBreakComment,
  heartbeat: heartbeat,
  autoClockoutResponse: autoClockoutResponse,
  myPermissions: myPermissions,
  createPermission: createPermission,
  correctionRequestStatus: correctionRequestStatus,
  createCorrection: createCorrection,
  createReclockInRequest: createReclockInRequest,
  createOutstationRequest: createOutstationRequest,
  myOutstationRequests: myOutstationRequests,
  updateOutstationRequest: updateOutstationRequest,
  cancelOutstationRequest: cancelOutstationRequest,
  adminPermissions: adminPermissions,
  reviewPermission: reviewPermission,
  exportCsv: exportCsv,
  myExport: myExport
};
