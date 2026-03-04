import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { waManager } from './waManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const blasts = new Map();

function spinText(t) {
  return t.replace(/\{([^{}]+)\}/g, (_, g) => {
    const o = g.split('|');
    return o[Math.floor(Math.random() * o.length)];
  });
}

function substituteVars(text, data) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, key) => data[key] || '');
}

function processMessage(template, recipientData) {
  let msg = spinText(template);
  msg = substituteVars(msg, recipientData || {});
  return msg;
}

function calcDelay(delayConfig) {
  const presets = [
    { msgs: 10, mins: 30 }, { msgs: 10, mins: 60 }, { msgs: 10, mins: 120 },
    { msgs: 5, mins: 30 }, { msgs: 20, mins: 60 },
  ];
  if (delayConfig.mode === 'auto') {
    const p = presets[delayConfig.preset || 0];
    const baseSecs = (p.mins * 60) / p.msgs;
    const jitter = baseSecs * 0.3;
    return (baseSecs + (Math.random() * jitter * 2 - jitter)) * 1000;
  } else {
    const min = parseInt(delayConfig.minDelay || 30);
    const max = parseInt(delayConfig.maxDelay || 120);
    return (min + Math.random() * (max - min)) * 1000;
  }
}

class BlastManager {
  getAllBlasts() {
    return Array.from(blasts.values()).map(b => ({
      id: b.id, status: b.status, total: b.recipients.length,
      sent: b.results.filter(r => r.sendStatus === 'sent').length,
    }));
  }

  getResults(id) {
    const b = blasts.get(id);
    if (!b) return null;
    return {
      id: b.id, status: b.status,
      total: b.recipients.length,
      sent: b.results.filter(r => r.sendStatus === 'sent').length,
      read: b.results.filter(r => r.readStatus === 'read' || r.readStatus === 'replied').length,
      replied: b.results.filter(r => r.readStatus === 'replied').length,
      failed: b.results.filter(r => r.sendStatus === 'failed').length,
      results: b.results,
    };
  }

  async refreshMessageStatuses(id) {
    const b = blasts.get(id);
    if (!b) throw new Error('Blast tidak ditemukan');
    for (const result of b.results) {
      if (result.messageId) {
        const status = waManager.getMessageStatus(result.messageId);
        if (status?.readStatus) result.readStatus = status.readStatus;
      }
    }
    return this.getResults(id);
  }

  stopBlast(id) {
    const b = blasts.get(id);
    if (!b) throw new Error('Blast tidak ditemukan');
    b.stopped = true;
    b.status = 'stopped';
  }

  async startBlast({ serverId, serverIds, recipients, message, attachmentPath, delayConfig, schedule }) {
    const id = uuidv4();
    const allServerIds = serverIds || [serverId];

    const blast = {
      id, serverId, serverIds: allServerIds,
      recipients, message, attachmentPath, delayConfig, schedule,
      status: 'pending', stopped: false,
      results: recipients.map((r, i) => ({
        id: `${id}-${i}`, phone: r.phone,
        name: r.data?.Nama || r.data?.nama || r.data?.Name || '',
        serverName: '',
        sendStatus: 'pending', readStatus: null, error: null, messageId: null,
      })),
    };

    blasts.set(id, blast);

    // Handle scheduling
    if (schedule?.mode === 'scheduled' && schedule.date && schedule.time) {
      const sendAt = new Date(`${schedule.date}T${schedule.time}`);
      const now = new Date();
      const delay = sendAt - now;
      if (delay > 0) {
        blast.status = 'scheduled';
        setTimeout(() => this._runBlast(blast), delay);
        return id;
      }
    }

    // Run immediately in background
    setImmediate(() => this._runBlast(blast));
    return id;
  }

  async _runBlast(blast) {
    blast.status = 'running';
    const { recipients, message, attachmentPath, delayConfig, serverIds } = blast;
    let serverIndex = 0;

    for (let i = 0; i < recipients.length; i++) {
      if (blast.stopped) break;

      const result = blast.results[i];
      const recipient = recipients[i];
      const currentServerId = serverIds[serverIndex % serverIds.length];
      serverIndex++;

      const server = waManager.getServer(currentServerId);
      result.serverName = server?.name || currentServerId;
      result.sendStatus = 'sending';

      try {
        const processedMsg = processMessage(message || '', recipient.data || {});
        let msgId;

        if (attachmentPath) {
          const fullPath = path.join(__dirname, attachmentPath);
          if (fs.existsSync(fullPath)) {
            const ext = path.extname(fullPath).toLowerCase();
            const imageExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
            if (imageExts.includes(ext)) {
              msgId = await waManager.sendImage(currentServerId, recipient.phone, fullPath, processedMsg);
            } else {
              msgId = await waManager.sendDocument(currentServerId, recipient.phone, fullPath, processedMsg);
            }
          } else {
            msgId = await waManager.sendText(currentServerId, recipient.phone, processedMsg);
          }
        } else {
          msgId = await waManager.sendText(currentServerId, recipient.phone, processedMsg);
        }

        result.sendStatus = 'sent';
        result.messageId = msgId;
        result.sentAt = new Date().toISOString();
        console.log(`[BLAST] ✓ Sent to ${recipient.phone} via ${server?.name}`);

      } catch (err) {
        result.sendStatus = 'failed';
        result.error = err.message;
        console.error(`[BLAST] ✗ Failed to ${recipient.phone}:`, err.message);
      }

      // Delay between messages (skip last)
      if (i < recipients.length - 1 && !blast.stopped) {
        const delay = calcDelay(delayConfig);
        console.log(`[BLAST] Waiting ${(delay/1000).toFixed(1)}s before next...`);
        await new Promise(r => setTimeout(r, delay));
      }
    }

    blast.status = blast.stopped ? 'stopped' : 'completed';
    console.log(`[BLAST] ${blast.status}: ${blast.results.filter(r => r.sendStatus === 'sent').length}/${recipients.length} sent`);
  }
}

export const blastManager = new BlastManager();
