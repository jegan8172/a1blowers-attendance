const crypto = require('crypto');

function encryptionKey() {
  const material = String(
    process.env.EMPLOYEE_PASSWORD_ENCRYPTION_KEY || process.env.JWT_SECRET || ''
  );
  if (!material) throw new Error('Employee password encryption key is not configured');
  return crypto.createHash('sha256').update(material).digest();
}

function encryptPassword(password) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(password), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

function decryptPassword(payload) {
  const [version, ivValue, tagValue, encryptedValue] = String(payload || '').split('.');
  if (version !== 'v1' || !ivValue || !tagValue || !encryptedValue) {
    throw new Error('Password is not available until the employee changes it');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivValue, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagValue, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedValue, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

async function ensurePasswordViewSchema(db) {
  const [columns] = await db.query("SHOW COLUMNS FROM employee_users LIKE 'admin_password_ciphertext'");
  if (!columns.length) {
    await db.query('ALTER TABLE employee_users ADD COLUMN admin_password_ciphertext TEXT NULL');
  }
  await db.query(`CREATE TABLE IF NOT EXISTS hrms_password_view_audit (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    employee_user_id BIGINT UNSIGNED NOT NULL,
    viewed_by BIGINT UNSIGNED NOT NULL,
    viewed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY password_view_employee (employee_user_id, viewed_at),
    KEY password_view_admin (viewed_by, viewed_at)
  )`);
}

module.exports = { encryptPassword, decryptPassword, ensurePasswordViewSchema };
