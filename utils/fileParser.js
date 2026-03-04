import * as XLSX from 'xlsx';
import fs from 'fs';
import path from 'path';

const PHONE_KEYWORDS = ['phone', 'hp', 'nomor', 'number', 'whatsapp', 'wa', 'telp', 'telepon', 'mobile', 'handphone', 'no_hp', 'no hp', 'nohp'];

function normalizePhone(p) {
  if (!p) return null;
  const c = p.toString().replace(/\D/g, '');
  if (c.length < 8 || c.length > 15) return null;
  if (c.startsWith('0')) return '62' + c.slice(1);
  if (!c.startsWith('62')) return '62' + c;
  return c;
}

function findPhoneColumn(headers) {
  for (const h of headers) {
    const lower = h.toLowerCase().replace(/[_\s-]/g, '');
    if (PHONE_KEYWORDS.some(k => lower.includes(k.replace(/[_\s]/g, '')))) return h;
  }
  return null;
}

export async function parseRecipientsFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  let rows = [];

  if (ext === '.csv') {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) throw new Error('File CSV kosong atau tidak valid');
    const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));
    for (let i = 1; i < lines.length; i++) {
      const vals = lines[i].split(',').map(v => v.trim().replace(/^"|"$/g, ''));
      const row = {};
      headers.forEach((h, j) => { row[h] = vals[j] || ''; });
      rows.push(row);
    }
  } else {
    const wb = XLSX.readFile(filePath);
    const ws = wb.Sheets[wb.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
  }

  if (!rows.length) throw new Error('File kosong');
  const headers = Object.keys(rows[0]);
  const phoneCol = findPhoneColumn(headers);

  const recipients = [];
  for (const row of rows) {
    let phone = null;
    if (phoneCol) {
      phone = normalizePhone(row[phoneCol]);
    } else {
      for (const val of Object.values(row)) {
        const n = normalizePhone(val);
        if (n) { phone = n; break; }
      }
    }
    if (phone) recipients.push({ phone, data: row });
  }

  if (!recipients.length) throw new Error('Tidak ada nomor valid ditemukan');

  return {
    recipients,
    columns: headers,
    total: recipients.length,
    phoneColumn: phoneCol,
  };
}
