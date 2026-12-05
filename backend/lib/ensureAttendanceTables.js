const fs = require('fs');
const path = require('path');

async function ensureAttendanceTables(db) {
  const sqlPath = path.join(__dirname, '..', 'sql', 'attendance.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const statements = sql.split(/;\s*$/m).map(function (chunk) {
    return chunk.trim();
  }).filter(function (chunk) {
    return chunk && chunk.indexOf('--') !== 0;
  });

  for (var i = 0; i < statements.length; i++) {
    await db.query(statements[i]);
  }

  await db.query(`CREATE TABLE IF NOT EXISTS attendance_admin_remarks (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    attendance_id BIGINT UNSIGNED NOT NULL,
    admin_user_id INT NOT NULL,
    remark TEXT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_attendance_remark (attendance_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // CREATE TABLE IF NOT EXISTS does not upgrade an older installation.  Add
  // only missing columns so existing attendance data is preserved.
  const [columns] = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'attendance_records'`
  );
  const existing = new Set(columns.map(function (column) {
    return column.COLUMN_NAME;
  }));
  const required = {
    check_in_at: 'DATETIME NULL',
    check_out_at: 'DATETIME NULL',
    attendance_status: "VARCHAR(32) NOT NULL DEFAULT 'absent'",
    session_status: "VARCHAR(32) NOT NULL DEFAULT 'open'",
    check_in_method: 'VARCHAR(32) NULL',
    is_late: 'TINYINT(1) NOT NULL DEFAULT 0',
    working_minutes: 'INT UNSIGNED NOT NULL DEFAULT 0',
    clock_out_reason: 'TEXT NULL',
    tracking_stop_reason: 'TEXT NULL',
    admin_status_override: 'VARCHAR(16) NULL',
    admin_override_reason: 'TEXT NULL',
    admin_override_by: 'INT NULL',
    admin_override_at: 'DATETIME NULL',
    check_in_latitude: 'DECIMAL(10,7) NULL',
    check_in_longitude: 'DECIMAL(10,7) NULL',
    check_out_latitude: 'DECIMAL(10,7) NULL',
    check_out_longitude: 'DECIMAL(10,7) NULL',
    outstation_request_id: 'BIGINT UNSIGNED NULL',
    scheduled_shift_start: 'TIME NULL',
    scheduled_shift_end: 'TIME NULL',
    scheduled_late_after: 'TIME NULL',
    early_exit_minutes: 'INT UNSIGNED NOT NULL DEFAULT 0'
  };
  for (const [name, definition] of Object.entries(required)) {
    if (!existing.has(name)) {
      await db.query(`ALTER TABLE attendance_records ADD COLUMN \`${name}\` ${definition}`);
    }
  }

  const [breakColumns] = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'attendance_breaks'`
  );
  const breakExisting = new Set(breakColumns.map(function (column) {
    return column.COLUMN_NAME;
  }));
  const breakRequired = {
    exceeded_comment: 'TEXT NULL',
    exceeded_comment_at: 'DATETIME NULL'
  };
  for (const [name, definition] of Object.entries(breakRequired)) {
    if (!breakExisting.has(name)) {
      await db.query(`ALTER TABLE attendance_breaks ADD COLUMN \`${name}\` ${definition}`);
    }
  }

  const [permissionColumns] = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'attendance_permission_requests'`
  );
  const permissionExisting = new Set(permissionColumns.map(function (column) {
    return column.COLUMN_NAME;
  }));
  const permissionRequired = {
    permission_start_time: 'TIME NULL',
    permission_end_time: 'TIME NULL',
    salary_mode: 'VARCHAR(16) NULL',
    correction_kind: 'VARCHAR(48) NULL',
    corrected_check_in_time: 'TIME NULL',
    corrected_check_out_time: 'TIME NULL',
    outstation_location_name: 'VARCHAR(160) NULL',
    outstation_location_address: 'VARCHAR(500) NULL',
    outstation_from_date: 'DATE NULL',
    outstation_to_date: 'DATE NULL',
    approved_from_date: 'DATE NULL',
    approved_to_date: 'DATE NULL',
    rejection_reason: 'VARCHAR(500) NULL',
    cancelled_at: 'DATETIME NULL'
  };
  for (const [name, definition] of Object.entries(permissionRequired)) {
    if (!permissionExisting.has(name)) {
      await db.query(`ALTER TABLE attendance_permission_requests ADD COLUMN \`${name}\` ${definition}`);
    }
  }
}

module.exports = { ensureAttendanceTables: ensureAttendanceTables };
