/**
 * Express API Server
 * REST endpoints for email validation & bulk sending
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { parse } = require('csv-parse/sync');
const XLSX = require('xlsx');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const { validateEmail, validateEmailBatch } = require('./emailValidator');
const { testSMTPConnection, testSendGridConnection, sendBulkEmails, dailyQuota, getSMTPPresets } = require('./mailer');
const campaignRoutes = require('./campaignRoutes');
const scheduler = require('./scheduler');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Middleware ────────────────────────────────────────────────────────────
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(__dirname));

// File upload config
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB max
});

// In-memory job store
const jobs = new Map();

// ─── Logging ───────────────────────────────────────────────────────────────
const logFile = path.join(__dirname, 'logs/activity.log');
fs.mkdirSync(path.dirname(logFile), { recursive: true });

function log(level, message, data = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...data
  };
  const line = JSON.stringify(entry) + '\n';
  fs.appendFileSync(logFile, line);
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[${level.toUpperCase()}] ${message}`, Object.keys(data).length ? data : '');
  }
}

// ─── Campaign Routes (2-lakh contact / 24-hour spread flow) ───────────────
app.use('/api/campaign', campaignRoutes);

// ─── API Routes ────────────────────────────────────────────────────────────

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    quota: dailyQuota.stats(),
    timestamp: new Date().toISOString()
  });
});

// ── Validate Single Email ──
app.post('/api/validate/single', async (req, res) => {
  try {
    const { email, checkSmtp = true, checkDisposable = true, checkRoleBased = false } = req.body;

    if (!email) {
      return res.status(400).json({ error: 'Email address is required' });
    }

    log('info', 'Validating single email', { email: email.substring(0, 50) });

    const result = await validateEmail(email, { checkSmtp, checkDisposable, checkRoleBased });

    log('info', 'Validation complete', {
      email: result.email,
      status: result.status,
      score: result.score
    });

    res.json(result);
  } catch (err) {
    log('error', 'Single validation error', { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ── Validate Multiple Emails (JSON body) ──
app.post('/api/validate/bulk', async (req, res) => {
  try {
    const { emails, checkSmtp = true, checkDisposable = true } = req.body;

    if (!emails || !Array.isArray(emails)) {
      return res.status(400).json({ error: 'emails array is required' });
    }

    if (emails.length > 500) {
      return res.status(400).json({ error: 'Max 500 emails per request. Use /api/validate/upload for larger batches.' });
    }

    const jobId = uuidv4();
    const job = {
      id: jobId,
      type: 'validation',
      status: 'running',
      total: emails.length,
      completed: 0,
      results: [],
      startTime: Date.now()
    };
    jobs.set(jobId, job);

    log('info', `Starting bulk validation job ${jobId}`, { count: emails.length });

    // Run async
    (async () => {
      try {
        const results = await validateEmailBatch(
          emails,
          { checkSmtp, checkDisposable, concurrency: 15 },
          (completed, total, result) => {
            job.completed = completed;
            job.results.push(result);
          }
        );

        job.status = 'completed';
        job.endTime = Date.now();
        job.summary = buildValidationSummary(results);

        log('info', `Validation job ${jobId} completed`, { total: results.length });
      } catch (err) {
        job.status = 'failed';
        job.error = err.message;
        log('error', `Validation job ${jobId} failed`, { error: err.message });
      }
    })();

    res.json({ jobId, message: `Validating ${emails.length} emails`, status: 'started' });
  } catch (err) {
    log('error', 'Bulk validation error', { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ── Upload CSV and Validate ──
app.post('/api/validate/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'File is required' });
    }

    let emails = [];
    const ext = path.extname(req.file.originalname).toLowerCase();

    if (ext === '.xlsx' || ext === '.xls') {
      const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

      if (rows.length > 0) {
        const keys = Object.keys(rows[0]);
        const emailCol = findEmailColumn(keys);
        const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

        for (const row of rows) {
          const directVal = String(row[emailCol] || '').trim();
          if (emailRegex.test(directVal)) {
            emails.push(directVal.match(emailRegex)[0]);
            continue;
          }
          for (const key of keys) {
            const val = String(row[key] || '').trim();
            if (emailRegex.test(val)) {
              emails.push(val.match(emailRegex)[0]);
              break;
            }
          }
        }
      }
    } else if (ext === '.csv') {
      try {
        const fileContent = req.file.buffer.toString('utf-8');
        const rows = parse(fileContent, {
          columns: true,
          skip_empty_lines: true,
          trim: true
        });
        const emailCol = findEmailColumn(rows[0] ? Object.keys(rows[0]) : []);
        emails = rows.map(r => r[emailCol] || r[Object.keys(r)[0]]).filter(Boolean);
        const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
        emails = emails.map(e => e.trim().toLowerCase()).filter(e => emailRegex.test(e));
      } catch (csvErr) {
        const fileContent = req.file.buffer.toString('utf-8');
        const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
        emails = fileContent.match(emailRegex) || [];
      }
    } else {
      const fileContent = req.file.buffer.toString('utf-8');
      const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
      emails = fileContent.match(emailRegex) || [];
    }

    // De-duplicate and clean
    emails = [...new Set(emails.map(e => e.trim().toLowerCase()))];

    if (emails.length === 0) {
      return res.status(400).json({ error: 'No valid email addresses found in file' });
    }

    if (emails.length > 5000) {
      return res.status(400).json({ error: `Too many emails. Max 5000, got ${emails.length}` });
    }

    const jobId = uuidv4();
    const job = {
      id: jobId,
      type: 'validation',
      status: 'running',
      total: emails.length,
      completed: 0,
      results: [],
      startTime: Date.now()
    };
    jobs.set(jobId, job);

    const checkSmtp = req.body.checkSmtp !== 'false';
    const checkDisposable = req.body.checkDisposable !== 'false';

    log('info', `Starting upload validation job ${jobId}`, { count: emails.length, file: req.file.originalname });

    (async () => {
      try {
        const results = await validateEmailBatch(
          emails,
          { checkSmtp, checkDisposable, concurrency: 15 },
          (completed, total, result) => {
            job.completed = completed;
            job.results.push(result);
          }
        );

        job.status = 'completed';
        job.endTime = Date.now();
        job.summary = buildValidationSummary(results);

        log('info', `Upload validation job ${jobId} completed`, { total: results.length });
      } catch (err) {
        job.status = 'failed';
        job.error = err.message;
        log('error', `Upload validation job ${jobId} failed`, { error: err.message });
      }
    })();

    res.json({
      jobId,
      message: `Processing ${emails.length} emails from ${req.file.originalname}`,
      status: 'started'
    });
  } catch (err) {
    log('error', 'Upload validation error', { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ── Get Job Status ──
app.get('/api/jobs/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  const response = {
    id: job.id,
    type: job.type,
    status: job.status,
    total: job.total,
    completed: job.completed,
    progress: Math.round((job.completed / job.total) * 100),
    elapsedMs: Date.now() - job.startTime,
    ...(job.status === 'completed' && { summary: job.summary, durationMs: job.endTime - job.startTime }),
    ...(job.status === 'failed' && { error: job.error }),
    ...(job.error && { error: job.error })
  };

  // Include results if completed
  if (job.status === 'completed') {
    response.results = job.results;
  }

  res.json(response);
});

// ── Download Job Results as CSV (Validation & Bulk Send) ──
app.get('/api/jobs/:jobId/download', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'completed') return res.status(400).json({ error: 'Job not completed yet' });

  const filter = req.query.filter;
  let results = job.results || [];

  if (job.type === 'bulk-send') {
    if (filter) results = results.filter(r => r.status === filter);
    const csv = buildBulkSendCSV(results);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="bulk-send-${filter || 'all'}-${job.id.slice(0, 8)}.csv"`);
    return res.send(csv);
  }

  // Else validation job:
  if (filter) results = results.filter(r => r.status === filter);
  const csv = buildCSV(results);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="validation-${filter || 'all'}-${job.id.slice(0, 8)}.csv"`);
  res.send(csv);
});

// ── SMTP: Get Presets ──
app.get('/api/smtp/presets', (req, res) => {
  res.json(getSMTPPresets());
});

// ── SMTP: Test Connection ──
app.post('/api/smtp/test', async (req, res) => {
  try {
    const { host, port, secure, user, pass, fromName, fromEmail, provider, apiKey, awsAccessKeyId, awsSecretAccessKey, awsRegion } = req.body;

    if (provider === 'sendgrid') {
      const keyToTest = apiKey || process.env.SENDGRID_API_KEY;
      if (!keyToTest || keyToTest === 'YOUR_SENDGRID_API_KEY_HERE') {
        return res.status(400).json({ error: 'SendGrid API key is required' });
      }
      log('info', 'Testing SendGrid connection');
      const result = await testSendGridConnection(keyToTest);
      log(result.success ? 'info' : 'warn', 'SendGrid test result', { success: result.success });
      return res.json(result);
    }

    if (provider === 'ses') {
      const keyId = awsAccessKeyId || process.env.AWS_ACCESS_KEY_ID;
      const secretKey = awsSecretAccessKey || process.env.AWS_SECRET_ACCESS_KEY;
      const region = awsRegion || process.env.AWS_REGION || 'us-east-1';

      if (!keyId || keyId === 'YOUR_AWS_ACCESS_KEY_ID_HERE') {
        return res.status(400).json({ error: 'AWS Access Key ID is required' });
      }
      if (!secretKey || secretKey === 'YOUR_AWS_SECRET_ACCESS_KEY_HERE') {
        return res.status(400).json({ error: 'AWS Secret Access Key is required' });
      }

      log('info', 'Testing AWS SES connection', { region });
      const result = await testSMTPConnection({
        provider: 'ses',
        awsAccessKeyId: keyId,
        awsSecretAccessKey: secretKey,
        awsRegion: region,
        fromName,
        fromEmail
      });
      log(result.success ? 'info' : 'warn', 'AWS SES test result', { success: result.success });
      return res.json(result);
    }

    if (!host || !user || !pass) {
      return res.status(400).json({ error: 'host, user, and pass are required' });
    }

    log('info', 'Testing SMTP connection', { host, port, user: user.substring(0, 20) });

    const result = await testSMTPConnection({ host, port, secure, user, pass, fromName, fromEmail });

    log(result.success ? 'info' : 'warn', 'SMTP test result', { success: result.success, host });

    res.json(result);
  } catch (err) {
    log('error', 'SMTP test error', { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ── Send Bulk Emails ──
app.post('/api/email/send-bulk', async (req, res) => {
  try {
    const { recipients, template, smtp } = req.body;

    // Determine provider: request body > env > default smtp
    const provider = (smtp?.provider || process.env.SEND_PROVIDER || 'smtp').toLowerCase();
    const useSendGrid = provider === 'sendgrid';

    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ error: 'recipients array is required' });
    }
    if (!template || !template.subject) {
      return res.status(400).json({ error: 'template with subject is required' });
    }

    // Validate provider credentials
    if (provider === 'smtp') {
      if (!smtp || !smtp.host || !smtp.user || !smtp.pass) {
        return res.status(400).json({ error: 'smtp config with host, user, and pass is required' });
      }
    } else if (provider === 'sendgrid') {
      const apiKey = smtp?.apiKey || process.env.SENDGRID_API_KEY;
      if (!apiKey || apiKey === 'YOUR_SENDGRID_API_KEY_HERE') {
        return res.status(400).json({ error: 'SendGrid API key is not set in .env and no API key was provided. Please add your SendGrid API key.' });
      }
    } else if (provider === 'ses') {
      const accessKeyId = smtp?.awsAccessKeyId || process.env.AWS_ACCESS_KEY_ID;
      const secretAccessKey = smtp?.awsSecretAccessKey || process.env.AWS_SECRET_ACCESS_KEY;
      if (!accessKeyId || accessKeyId === 'YOUR_AWS_ACCESS_KEY_ID_HERE') {
        return res.status(400).json({ error: 'AWS Access Key ID is not set in .env and no Access Key was provided.' });
      }
      if (!secretAccessKey || secretAccessKey === 'YOUR_AWS_SECRET_ACCESS_KEY_HERE') {
        return res.status(400).json({ error: 'AWS Secret Access Key is not set in .env and no Secret Key was provided.' });
      }
    }

    const jobId = uuidv4();
    const job = {
      id: jobId,
      type: 'bulk-send',
      status: 'running',
      total: recipients.length,
      sent: 0,
      failed: 0,
      results: [],
      startTime: Date.now()
    };
    jobs.set(jobId, job);

    log('info', `Starting bulk send job ${jobId}`, { count: recipients.length });

    (async () => {
      try {
        const result = await sendBulkEmails(
          recipients,
          template,
          smtp,
          ({ type, detail }) => {
            if (type === 'sent') job.sent++;
            else if (type === 'failed') job.failed++;
            job.completed = job.sent + job.failed;
            job.results.push(detail);
          }
        );

        job.status = 'completed';
        job.endTime = Date.now();
        job.summary = {
          total: result.total,
          sent: result.sent,
          failed: result.failed,
          durationMs: result.durationMs
        };

        log('info', `Bulk send job ${jobId} completed`, { sent: result.sent, failed: result.failed });
      } catch (err) {
        job.status = 'failed';
        job.error = err.message;
        log('error', `Bulk send job ${jobId} failed`, { error: err.message });
      }
    })();

    res.json({
      jobId,
      message: `Sending ${recipients.length} emails (3 concurrent)`,
      status: 'started',
      quota: dailyQuota.stats()
    });
  } catch (err) {
    log('error', 'Bulk send error', { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ── Quota Status ──
app.get('/api/quota', (req, res) => {
  res.json(dailyQuota.stats());
});

// ── Get Logs ──
app.get('/api/logs', (req, res) => {
  try {
    if (!fs.existsSync(logFile)) return res.json([]);
    const content = fs.readFileSync(logFile, 'utf-8');
    const lines = content.trim().split('\n').filter(Boolean);
    const logs = lines.slice(-200).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    res.json(logs.reverse());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Catch-all → serve UI ──
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ─── Helpers ───────────────────────────────────────────────────────────────
function buildValidationSummary(results) {
  return {
    total: results.length,
    valid: results.filter(r => r.status === 'valid').length,
    invalid: results.filter(r => r.status === 'invalid').length,
    risky: results.filter(r => r.status === 'risky').length,
    unknown: results.filter(r => r.status === 'unknown').length,
    averageScore: Math.round(results.reduce((s, r) => s + r.score, 0) / results.length),
    averageResponseMs: Math.round(results.reduce((s, r) => s + r.responseTimeMs, 0) / results.length)
  };
}

function buildCSV(results) {
  const headers = ['Email', 'Status', 'Score', 'Valid', 'Syntax', 'Domain', 'MX Records', 'Disposable', 'SMTP', 'Reason', 'Response Time (ms)', 'Validated At'];
  const rows = results.map(r => [
    r.email,
    r.status,
    r.score,
    r.valid ? 'Yes' : 'No',
    r.checks.syntax.passed ? 'Pass' : 'Fail',
    r.checks.domain.passed ? 'Pass' : 'Fail',
    (r.checks.domain.mxRecords || []).map(m => m.exchange).join('; '),
    r.checks.disposable.passed ? 'Clean' : 'Disposable',
    r.checks.smtp.passed ? 'Pass' : (r.checks.smtp.reason || 'N/A'),
    [r.checks.syntax.reason, r.checks.domain.reason, r.checks.smtp.reason].filter(x => x && !x.includes('passed') && !x.includes('Valid') && !x.includes('found') && !x.includes('Not a')).join('; ') || 'OK',
    r.responseTimeMs,
    r.validatedAt
  ].map(v => `"${String(v).replace(/"/g, '""')}"`));

  return [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
}

function buildBulkSendCSV(results) {
  const headers = ['Email', 'Status', 'Message ID / Error', 'Provider', 'Timestamp'];
  const rows = results.map(r => [
    r.email,
    r.status,
    r.messageId || r.error || '',
    r.provider,
    r.timestamp
  ].map(v => `"${String(v).replace(/"/g, '""')}"`));

  return [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
}

function findEmailColumn(columns) {
  const emailCols = ['email', 'email_address', 'emailaddress', 'e-mail', 'mail', 'Email', 'EMAIL'];
  for (const col of emailCols) {
    if (columns.includes(col)) return col;
  }
  return columns[0];
}

// Express custom error handler for file uploads/other errors
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  if (err) {
    return res.status(400).json({ error: err.message });
  }
  next();
});

// ─── Start Server ──────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🚀 Email Validator & Bulk Sender running at http://localhost:${PORT}`);
  console.log(`📧 Daily quota: ${dailyQuota.max} emails/day`);
  console.log(`⚡ Concurrent sends: ${process.env.CONCURRENT_EMAILS || 3}\n`);
  scheduler.resumeIfWasActive();
});

module.exports = app;
