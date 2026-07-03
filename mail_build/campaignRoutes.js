/**
 * Campaign Routes
 * The "real campaign" flow for the 2-lakh-contact / 3000-per-day use case:
 *
 *   1. POST /api/campaign/upload        — upload the big Excel/CSV, validates everything,
 *                                          stores results persistently (survives restarts)
 *   2. GET  /api/campaign/status        — counts: total/valid/invalid/sent/pending
 *   3. GET  /api/campaign/validation-report — download Valid/Invalid Excel (for client confirmation)
 *   4. POST /api/campaign/start         — set the email template + provider, start the
 *                                          24-hour spread scheduler (skips already-sent automatically)
 *   5. POST /api/campaign/stop          — pause the scheduler
 *   6. GET  /api/campaign/send-report   — download full send log Excel (email, status, timing, skip reason)
 *   7. POST /api/campaign/run-slot-now  — manually trigger one send slot immediately (testing / "send now")
 */

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const { parse } = require('csv-parse/sync');

const { validateEmailBatch } = require('./emailValidator');
const campaign = require('./campaignManager');
const scheduler = require('./scheduler');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB — large enough for 2 lakh rows
});

// In-memory progress tracker for the long-running upload+validate job.
// (Validation results themselves are persisted via campaignManager, not here —
// this is just so the UI can show a progress bar while it's running.)
let uploadJobStatus = { status: 'idle', total: 0, processed: 0, startedAt: null, finishedAt: null, error: null };

function findEmailColumn(columns) {
  const candidates = ['email', 'email_address', 'emailaddress', 'e-mail', 'mail', 'Email', 'EMAIL', 'Email Address'];
  for (const col of candidates) {
    if (columns.includes(col)) return col;
  }
  return columns[0];
}

// Picks the single most useful reason out of the validator's nested checks
// object, so the exported Valid/Invalid sheet shows something meaningful
// instead of a blank cell.
function buildReadableReason(v) {
  if (!v.checks) return '';
  if (!v.checks.syntax.passed) return v.checks.syntax.reason || 'Invalid email format';
  if (!v.checks.disposable.passed) return v.checks.disposable.reason || 'Disposable email address';
  if (!v.checks.domain.passed) return v.checks.domain.reason || 'Domain has no valid mail servers (MX records)';
  if (v.status === 'unknown') return v.checks.domain.reason || 'Could not verify domain (DNS lookup failed)';
  if (v.checks.smtp && v.checks.smtp.reason && v.checks.smtp.reason !== 'SMTP verification successful') {
    return v.checks.smtp.reason;
  }
  if (!v.checks.roleBased.passed) return v.checks.roleBased.reason || 'Role-based address (e.g. info@, support@)';
  return v.status === 'valid' ? 'Passed all checks' : 'Passed checks';
}

function extractRowsFromFile(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  let rows = [];

  if (ext === '.xlsx' || ext === '.xls') {
    const workbook = XLSX.read(file.buffer, { type: 'buffer' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
  } else if (ext === '.csv') {
    const content = file.buffer.toString('utf-8');
    rows = parse(content, { columns: true, skip_empty_lines: true, trim: true });
  } else {
    throw new Error('Unsupported file type. Use .xlsx, .xls, or .csv');
  }

  if (rows.length === 0) return [];

  const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
  const keys = Object.keys(rows[0]);
  const emailCol = findEmailColumn(keys);

  const cleaned = [];
  const seen = new Set();

  for (const row of rows) {
    let email = String(row[emailCol] || '').trim().toLowerCase();

    // fallback: scan other columns if the detected column is empty/invalid
    if (!emailRegex.test(email)) {
      for (const key of keys) {
        const val = String(row[key] || '').trim().toLowerCase();
        if (emailRegex.test(val)) { email = val; break; }
      }
    }

    if (!emailRegex.test(email)) continue; // truly no email found in this row
    if (seen.has(email)) continue; // duplicate within this same upload — skip
    seen.add(email);

    cleaned.push({ email, meta: row });
  }

  return cleaned;
}

// ── 1. Upload + validate the big list ──
router.post('/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'File is required' });
    if (uploadJobStatus.status === 'running') {
      return res.status(409).json({ error: 'A validation job is already running. Check /api/campaign/status.' });
    }

    const rows = extractRowsFromFile(req.file);
    if (rows.length === 0) {
      return res.status(400).json({ error: 'No email addresses found in the file' });
    }

    uploadJobStatus = {
      status: 'running',
      total: rows.length,
      processed: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null
    };

    res.json({
      message: `Validating ${rows.length} unique emails from ${req.file.originalname}. This runs in the background — poll /api/campaign/status.`,
      total: rows.length
    });

    // Run validation in the background, in chunks, so we never hold
    // 2 lakh results in memory all at once before persisting.
    (async () => {
      const CHUNK = 2000;
      try {
        for (let i = 0; i < rows.length; i += CHUNK) {
          const chunk = rows.slice(i, i + CHUNK);
          const emails = chunk.map(r => r.email);

          const validated = await validateEmailBatch(
            emails,
            { checkSmtp: true, checkDisposable: true, concurrency: 20 },
            () => { uploadJobStatus.processed++; }
          );

          // re-attach the original row meta (name, etc.) to each validated result,
          // and flatten a human-readable reason from the nested checks (syntax/
          // disposable/domain/smtp) so it's clear in the exported sheet.
          const metaByEmail = new Map(chunk.map(r => [r.email, r.meta]));
          const merged = validated.map(v => ({
            ...v,
            reason: buildReadableReason(v),
            meta: metaByEmail.get(v.email) || {}
          }));

          campaign.upsertContacts(merged);
        }

        uploadJobStatus.status = 'completed';
        uploadJobStatus.finishedAt = new Date().toISOString();
      } catch (err) {
        uploadJobStatus.status = 'failed';
        uploadJobStatus.error = err.message;
      }
    })();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 2. Overall campaign status (counts) ──
router.get('/status', (req, res) => {
  res.json({
    upload: uploadJobStatus,
    contacts: campaign.countByStatus(),
    quota: campaign.getQuotaStatus(),
    schedulerActive: scheduler.isCampaignActive(),
    slotsPerDay: scheduler.SLOTS_PER_DAY,
    emailsPerSlot: scheduler.getEmailsPerSlot()
  });
});

// ── 3. Download Valid/Invalid Excel for client confirmation ──
router.get('/validation-report', (req, res) => {
  try {
    const filePath = campaign.exportValidationReport();
    res.download(filePath, 'valid_invalid_report.xlsx');
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 4. Start the campaign (sets template + provider, starts 24h spread scheduler) ──
router.post('/start', (req, res) => {
  try {
    const { template, provider } = req.body;
    if (!template || !template.subject || (!template.html && !template.body)) {
      return res.status(400).json({ error: 'template with subject and html/body is required' });
    }

    const counts = campaign.countByStatus();
    if (counts.valid === 0) {
      return res.status(400).json({ error: 'No valid contacts to send to. Upload and validate a list first.' });
    }

    scheduler.setActiveCampaign(template, provider || {});
    scheduler.startScheduler();

    res.json({
      message: `Campaign started. ${counts.pending} pending valid contacts will be sent in slots every ${process.env.SCHEDULE_SLOT_MINUTES || 10} minutes, spread across 24 hours, up to the daily limit.`,
      quota: campaign.getQuotaStatus(),
      pendingValidContacts: counts.pending
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 5. Stop the campaign ──
router.post('/stop', (req, res) => {
  scheduler.stopScheduler();
  scheduler.clearActiveCampaign();
  res.json({ message: 'Campaign stopped and cleared. No more emails will be sent until /start is called again.' });
});

// ── 6. Download full send report (email, status, timing, skip reason) ──
router.get('/send-report', (req, res) => {
  try {
    const filePath = campaign.exportSendReport();
    res.download(filePath, 'send_report.xlsx');
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 7. Manually trigger one slot right now (useful for testing) ──
router.post('/run-slot-now', async (req, res) => {
  try {
    const result = await scheduler.runSlot();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 8. Set / change the daily sending limit ──
router.post('/daily-limit', (req, res) => {
  const { limit } = req.body;
  if (!limit || limit < 1) return res.status(400).json({ error: 'Valid limit is required' });
  campaign.setDailyLimit(limit);
  res.json({ message: `Daily limit set to ${limit}`, quota: campaign.getQuotaStatus() });
});

module.exports = router;
