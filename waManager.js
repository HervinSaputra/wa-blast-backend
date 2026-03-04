import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
import qrcode from 'qrcode';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const logger = pino({ level: 'silent' });

const servers = new Map();
const messageStatusStore = new Map();

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

class WAManager {
  constructor() {
    this._restoreExistingSessions();
  }

  async _restoreExistingSessions() {
    try {
      const entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const parts = entry.name.split('_');
        if (parts.length < 2) continue;
        const [id, phone, ...nameParts] = parts;
        const name = nameParts.join('_') || phone;
        console.log(`[WA] Restoring: ${name} (${phone})`);
        try { await this._connectServer(id, phone, name); } catch (e) { console.error(`[WA] Restore failed:`, e.message); }
      }
    } catch (e) { console.error('[WA] Restore error:', e.message); }
  }

  getAllServers() {
    return Array.from(servers.values()).map(s => ({
      id: s.id, phone: s.phone, name: s.name, status: s.status, sent: s.sent || 0,
    }));
  }

  getServer(id) { return servers.get(id); }

  async createServer(phone, name) {
    for (const [, s] of servers) {
      if (s.phone === phone) throw new Error(`Nomor ${phone} sudah terdaftar`);
    }
    const id = uuidv4();
    await this._connectServer(id, phone, name);
    return { id, phone, name, status: 'connecting' };
  }

  async getQRCode(id) {
    const server = servers.get(id);
    if (!server) throw new Error('Server tidak ditemukan');
    if (server.status === 'connected') throw new Error('Server sudah terhubung');

    if (server.qrString) {
      const qrImage = await qrcode.toDataURL(server.qrString, { width: 300, margin: 2 });
      return { qrImage, status: server.status };
    }

    let waited = 0;
    while (!server.qrString && waited < 20000) {
      await new Promise(r => setTimeout(r, 500));
      waited += 500;
    }

    if (!server.qrString) {
      await this._connectServer(id, server.phone, server.name);
      waited = 0;
      while (!server.qrString && waited < 15000) {
        await new Promise(r => setTimeout(r, 500));
        waited += 500;
      }
    }

    if (!server.qrString) throw new Error('QR tidak muncul, coba hapus dan tambah server ulang');

    const qrImage = await qrcode.toDataURL(server.qrString, { width: 300, margin: 2 });
    return { qrImage, status: server.status };
  }

  async refreshQR(id) {
    const server = servers.get(id);
    if (!server) throw new Error('Server tidak ditemukan');
    if (server.status === 'connected') throw new Error('Server sudah terhubung');

    server.qrString = null;
    try { server.sock?.end(); } catch {}
    await new Promise(r => setTimeout(r, 1000));
    await this._connectServer(id, server.phone, server.name);

    let waited = 0;
    while (!server.qrString && waited < 20000) {
      await new Promise(r => setTimeout(r, 500));
      waited += 500;
    }

    if (!server.qrString) throw new Error('Gagal mendapatkan QR baru');
    const qrImage = await qrcode.toDataURL(server.qrString, { width: 300, margin: 2 });
    return { qrImage, status: server.status };
  }

  async removeServer(id) {
    const server = servers.get(id);
    if (!server) throw new Error('Server tidak ditemukan');
    try { server.sock?.end(); } catch {}
    const sp = this._sessionPath(id, server.phone, server.name);
    if (fs.existsSync(sp)) fs.rmSync(sp, { recursive: true, force: true });
    servers.delete(id);
  }

  async sendText(serverId, phone, text) {
    const s = this._getConnected(serverId);
    const sent = await s.sock.sendMessage(this._toJid(phone), { text });
    s.sent = (s.sent || 0) + 1;
    return sent.key.id;
  }

  async sendImage(serverId, phone, imagePath, caption = '') {
    const s = this._getConnected(serverId);
    const sent = await s.sock.sendMessage(this._toJid(phone), {
      image: fs.readFileSync(imagePath), caption,
    });
    s.sent = (s.sent || 0) + 1;
    return sent.key.id;
  }

  async sendDocument(serverId, phone, filePath, caption = '', filename = '') {
    const s = this._getConnected(serverId);
    const ext = path.extname(filePath).slice(1);
    const mimes = { pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', mp4: 'video/mp4', mp3: 'audio/mpeg' };
    const sent = await s.sock.sendMessage(this._toJid(phone), {
      document: fs.readFileSync(filePath),
      mimetype: mimes[ext] || 'application/octet-stream',
      fileName: filename || path.basename(filePath),
      caption,
    });
    s.sent = (s.sent || 0) + 1;
    return sent.key.id;
  }

  getMessageStatus(msgId) { return messageStatusStore.get(msgId) || null; }

  async _connectServer(id, phone, name) {
    const existing = servers.get(id);
    if (existing?.sock) { try { existing.sock.end(); } catch {} }

    const sp = this._sessionPath(id, phone, name);
    fs.mkdirSync(sp, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sp);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version, logger,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      printQRInTerminal: true,
      browser: ['WA Blast Pro', 'Chrome', '122.0.0'],
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 30000,
      keepAliveIntervalMs: 15000,
    });

    const serverObj = existing || { id, phone, name, sent: 0 };
    serverObj.sock = sock;
    serverObj.status = 'connecting';
    serverObj.qrString = null;
    servers.set(id, serverObj);

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) { serverObj.qrString = qr; serverObj.status = 'qr_ready'; console.log(`[QR] Ready for ${name}`); }
      if (connection === 'open') { serverObj.status = 'connected'; serverObj.qrString = null; console.log(`[WA] ✅ Connected: ${name} (${phone})`); }
      if (connection === 'close') {
        serverObj.qrString = null;
        const code = lastDisconnect?.error instanceof Boom ? lastDisconnect.error.output.statusCode : 0;
        const shouldReconnect = code !== DisconnectReason.loggedOut && code !== 401;
        console.log(`[WA] Disconnected: ${name}, code=${code}, reconnect=${shouldReconnect}`);
        if (shouldReconnect) {
          serverObj.status = 'reconnecting';
          setTimeout(() => this._connectServer(id, phone, name), 5000);
        } else {
          serverObj.status = 'disconnected';
          if (fs.existsSync(sp)) fs.rmSync(sp, { recursive: true, force: true });
          servers.delete(id);
        }
      }
    });

    sock.ev.on('message-receipt.update', (updates) => {
      for (const u of updates) {
        const msgId = u.key.id; if (!msgId) continue;
        const ex = messageStatusStore.get(msgId) || {};
        if (u.receipt.receiptTimestamp) ex.readStatus = 'delivered';
        if (u.receipt.readTimestamp) { ex.readStatus = 'read'; ex.readAt = new Date(u.receipt.readTimestamp * 1000).toISOString(); }
        messageStatusStore.set(msgId, ex);
      }
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        const quoted = msg.message?.extendedTextMessage?.contextInfo?.stanzaId;
        if (quoted && messageStatusStore.has(quoted)) {
          const ex = messageStatusStore.get(quoted);
          ex.readStatus = 'replied'; ex.repliedAt = new Date().toISOString();
          messageStatusStore.set(quoted, ex);
        }
      }
    });

    return serverObj;
  }

  _getConnected(serverId) {
    const s = servers.get(serverId);
    if (!s) throw new Error('Server tidak ditemukan');
    if (s.status !== 'connected') throw new Error(`Server ${s.name} belum terhubung`);
    return s;
  }

  _toJid(phone) {
    const c = phone.toString().replace(/\D/g, '');
    return `${c.startsWith('0') ? '62' + c.slice(1) : c}@s.whatsapp.net`;
  }

  _sessionPath(id, phone, name) {
    const safe = (name || phone).replace(/[^a-zA-Z0-9]/g, '_').slice(0, 20);
    return path.join(SESSIONS_DIR, `${id}_${phone}_${safe}`);
  }
}

export const waManager = new WAManager();
