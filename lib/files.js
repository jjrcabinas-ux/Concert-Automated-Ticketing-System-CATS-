// Pictures: posters, logos, payment QR codes, buyers' payment screenshots and expense receipts.
// They live in the database, so one backup file has everything.
const crypto = require('node:crypto');
const { q, now, UserError } = require('./db');

const MAX_BYTES = 4 * 1024 * 1024;
const PUBLIC_KINDS = ['poster', 'logo', 'payqr'];

// Trust the file's own first bytes, not the name or type the browser claims.
function imageType(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function saveImage(data, kind, by) {
  if (!Buffer.isBuffer(data) || !data.length) throw new UserError('No picture was received. Please choose it again.');
  const mime = imageType(data);
  if (!mime) throw new UserError('Use a JPG, PNG or WebP picture. A screenshot works well.');
  if (data.length > MAX_BYTES) throw new UserError('That picture is too large. Use one under 4 MB.');
  const token = crypto.randomBytes(12).toString('hex');
  const r = q('INSERT INTO files (token, kind, mime, size, data, created_at, created_by) VALUES (?,?,?,?,?,?,?)')
    .run(token, kind, mime, data.length, data, now(), by.username);
  return { id: Number(r.lastInsertRowid), token };
}
const fileByToken = (token) => q('SELECT * FROM files WHERE token = ?').get(token);
const fileInfo = (id) => id ? q('SELECT id, token, kind, mime, size, created_at FROM files WHERE id = ?').get(id) : undefined;

// The id a form sent back, only if it is a picture of the right kind.
function pickedFile(id, kind) {
  const f = fileInfo(parseInt(id, 10));
  return f && f.kind === kind ? f.id : null;
}

// Pictures chosen in a form that was never saved are cleared after a day.
const dropUnused = () => q(`DELETE FROM files WHERE created_at < ? AND id NOT IN (
    SELECT poster_id FROM events WHERE poster_id IS NOT NULL
    UNION SELECT proof_file FROM orders WHERE proof_file IS NOT NULL
    UNION SELECT file_id FROM expenses WHERE file_id IS NOT NULL
    UNION SELECT file_id FROM income WHERE file_id IS NOT NULL
    UNION SELECT CAST(value AS INTEGER) FROM settings WHERE key IN ('logo_id','transfer_qr_id') AND value <> '')`)
  .run(new Date(Date.now() - 86400e3).toISOString()).changes;

module.exports = { saveImage, fileByToken, fileInfo, pickedFile, dropUnused, MAX_BYTES, PUBLIC_KINDS };
