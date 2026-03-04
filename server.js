import express from 'express';
import cors from 'cors';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { waManager } from './waManager.js';
import { blastManager } from './blastManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;

// Auto-create required directories
['uploads', 'sessions', 'logs'].forEach(dir => {
  fs.mkdirSync(path.join(__dirname, dir), { recursive: true });
});

// CORS - allow all origins for public access
app.use(cors({ origin: '*', methods: ['GET','POST','DELETE','PUT','OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'] }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'uploads')),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 16 * 1024 * 1024 } });

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.json({ status: 'ok', app: 'WA Blast Pro Backend', version: '1.0.0' }));
app.get('/api/health', (req, res) => res.json({ success: true, status: 'ok', timestamp: new Date().toISOString() }));

// ── Servers ───────────────────────────────────────────────────────────────────
app.get('/api/servers', (req, res) => res.json({ success: true, data: waManager.getAllServers() }));

app.post('/api/servers', async (req, res) => {
  const { phone, name } = req.body;
  if (!phone) return res.status(400).json({ success: false, message: 'Nomor telepon wajib diisi' });
  const clean = phone.toString().replace(/\D/g, '');
  if (clean.length < 9) return res.status(400).json({ success: false, message: 'Nomor tidak valid' });
  try {
    const server = await waManager.createServer(clean, name || clean);
    res.json({ success: true, data: server });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.get('/api/servers/:id/qr', async (req, res) => {
  try {
    const result = await waManager.getQRCode(req.params.id);
    res.json({ success: true, data: result });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/servers/:id/qr/refresh', async (req, res) => {
  try {
    const result = await waManager.refreshQR(req.params.id);
    res.json({ success: true, data: result });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.get('/api/servers/:id/status', (req, res) => {
  const s = waManager.getServer(req.params.id);
  if (!s) return res.status(404).json({ success: false, message: 'Server tidak ditemukan' });
  res.json({ success: true, data: { id: s.id, status: s.status, phone: s.phone, name: s.name } });
});

app.delete('/api/servers/:id', async (req, res) => {
  try { await waManager.removeServer(req.params.id); res.json({ success: true }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── Upload ────────────────────────────────────────────────────────────────────
app.post('/api/upload/attachment', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'File tidak ditemukan' });
  res.json({ success: true, data: {
    filename: req.file.filename,
    originalname: req.file.originalname,
    mimetype: req.file.mimetype,
    size: req.file.size,
    url: `/uploads/${req.file.filename}`
  }});
});

app.post('/api/upload/recipients', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'File tidak ditemukan' });
  try {
    const { parseRecipientsFile } = await import('./utils/fileParser.js');
    const result = await parseRecipientsFile(path.join(__dirname, 'uploads', req.file.filename));
    res.json({ success: true, data: result });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── Blast ─────────────────────────────────────────────────────────────────────
app.post('/api/blast/start', async (req, res) => {
  const { serverId, serverIds, recipients, message, attachmentPath, delayConfig, schedule } = req.body;
  const primaryId = (serverIds && serverIds[0]) || serverId;
  if (!primaryId) return res.status(400).json({ success: false, message: 'serverId wajib' });
  if (!recipients?.length) return res.status(400).json({ success: false, message: 'Penerima kosong' });
  if (!message && !attachmentPath) return res.status(400).json({ success: false, message: 'Pesan/lampiran wajib' });
  const server = waManager.getServer(primaryId);
  if (!server) return res.status(404).json({ success: false, message: 'Server tidak ditemukan' });
  if (server.status !== 'connected') return res.status(400).json({ success: false, message: 'Server belum terhubung. Scan QR dulu.' });
  try {
    const blastId = await blastManager.startBlast({
      serverId: primaryId,
      serverIds: serverIds || [primaryId],
      recipients, message, attachmentPath,
      delayConfig: delayConfig || { mode: 'auto', preset: 0 },
      schedule: schedule || { mode: 'now' }
    });
    res.json({ success: true, data: blastId });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/blast/:id/stop', (req, res) => {
  try { blastManager.stopBlast(req.params.id); res.json({ success: true }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.get('/api/blast/:id/results', (req, res) => {
  const r = blastManager.getResults(req.params.id);
  if (!r) return res.status(404).json({ success: false, message: 'Blast tidak ditemukan' });
  res.json({ success: true, data: r });
});

app.post('/api/blast/:id/refresh', async (req, res) => {
  try { const r = await blastManager.refreshMessageStatuses(req.params.id); res.json({ success: true, data: r }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.get('/api/blast', (req, res) => res.json({ success: true, data: blastManager.getAllBlasts() }));

app.use((err, req, res, next) => res.status(500).json({ success: false, message: err.message }));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n✅ WA Blast Pro Backend running on port ${PORT}`);
  console.log(`📋 Health: http://localhost:${PORT}/api/health\n`);
});
