/**
 * Campaign Manager
 * Handles: persistent contact store, validation results, sent-tracking,
 * daily quota / 24-hour spread scheduling, and Excel report generation.
 *
 * Storage: simple JSON files under /data — no external DB needed.
 * Safe for up to ~2-3 lakh contacts. If this grows much further, swap
 * the JSON file for SQLite (better-sqlite3) using the same function
 * signatures below.
 */

const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');

const DATA_DIR = path.join(__dirname, 'data');
const EXPORTS_DIR = path.join(__dirname, 'exports');
const CONTACTS_FILE = path.join(DATA_DIR, 'contacts.json');
const SEND_LOG_FILE = path.join(DATA_DIR, 'send_log.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(EXPORTS_DIR, { recursive: true });

// ─── Low-level JSON persistence helpers ───────────────────────────────────
function readJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf-8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    console.error(`Failed to read ${file}:`, err.message);
    return fallback;
  }
}

function writeJSONAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

// ─── Contacts store ────────────────────────────────────────────────────────
// contacts.json shape: { [email]: { email, status: 'valid'|'invalid'|'risky'|'unknown',
//                                    reason, sendStatus: 'pending'|'sent'|'failed'|'skipped',
//                                    sentAt, attempts, lastError, addedAt, meta:{...row data} } }

function loadContacts() {
  return readJSON(CONTACTS_FILE, {});
}

function saveContacts(contacts) {
  writeJSONAtomic(CONTACTS_FILE, contacts);
}

/**
 * Merge a freshly-validated batch into the persistent contact store.
 * Existing contacts are NOT reset to pending — only new ones are added.
 * This is what makes "skip already processed / already sent" work.
 */
function upsertContacts(validatedRows) {
  const contacts = loadContacts();
  let added = 0, updated = 0;

  for (const row of validatedRows) {
    const email = row.email.toLowerCase().trim();
    if (contacts[email]) {
      // Already known — refresh validation status but keep send history intact
      contacts[email].status = row.status;
      contacts[email].reason = row.reason;
      contacts[email].score = row.score;
      updated++;
    } else {
      contacts[email] = {
        email,
        status: row.status,       // valid | invalid | risky | unknown
        reason: row.reason || '',
        score: row.score || 0,
        sendStatus: 'pending',     // pending | sent | failed | skipped
        sentAt: null,
        attempts: 0,
        lastError: null,
        addedAt: new Date().toISOString(),
        meta: row.meta || {}
      };
      added++;
    }
  }

  saveContacts(contacts);
  return { added, updated, total: Object.keys(contacts).length };
}

/**
 * Get the next batch of contacts eligible to send today.
 * Eligible = status is 'valid' AND sendStatus is 'pending' (never sent, never skipped).
 */
function getNextBatch(limit) {
  const contacts = loadContacts();
  const eligible = Object.values(contacts).filter(
    c => c.status === 'valid' && c.sendStatus === 'pending'
  );
  return eligible.slice(0, limit);
}

function countByStatus() {
  const contacts = loadContacts();
  const all = Object.values(contacts);
  return {
    total: all.length,
    valid: all.filter(c => c.status === 'valid').length,
    invalid: all.filter(c => c.status === 'invalid').length,
    risky: all.filter(c => c.status === 'risky').length,
    unknown: all.filter(c => c.status === 'unknown').length,
    sent: all.filter(c => c.sendStatus === 'sent').length,
    pending: all.filter(c => c.status === 'valid' && c.sendStatus === 'pending').length,
    failed: all.filter(c => c.sendStatus === 'failed').length,
    skipped: all.filter(c => c.sendStatus === 'skipped').length
  };
}

/**
 * Mark a contact's outcome after a send attempt, and append to the send log.
 */
function recordSendResult(email, outcome) {
  // outcome: { sendStatus: 'sent'|'failed'|'skipped', error?, messageId?, reason? }
  const contacts = loadContacts();
  const key = email.toLowerCase().trim();
  if (!contacts[key]) return;

  contacts[key].sendStatus = outcome.sendStatus;
  contacts[key].lastError = outcome.error || null;
  if (outcome.sendStatus === 'sent') {
    contacts[key].sentAt = new Date().toISOString();
  }
  contacts[key].attempts = (contacts[key].attempts || 0) + 1;
  saveContacts(contacts);

  appendSendLog({
    email: key,
    status: outcome.sendStatus,
    reason: outcome.reason || outcome.error || '',
    messageId: outcome.messageId || '',
    timestamp: new Date().toISOString()
  });
}

function appendSendLog(entry) {
  const log = readJSON(SEND_LOG_FILE, []);
  log.push(entry);
  writeJSONAtomic(SEND_LOG_FILE, log);
}

function getSendLog() {
  return readJSON(SEND_LOG_FILE, []);
}

// ─── Scheduler state (24-hour spread tracking) ────────────────────────────
// state.json shape: { dailyLimit, sentToday, dayKey (YYYY-MM-DD), scheduleStartedAt }

function loadState() {
  return readJSON(STATE_FILE, {
    dailyLimit: parseInt(process.env.MAX_EMAILS_PER_DAY) || 3000,
    sentToday: 0,
    dayKey: null,
    isRunning: false
  });
}

function saveState(state) {
  writeJSONAtomic(STATE_FILE, state);
}

function todayKey() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

/**
 * Call before sending each contact. Resets the daily counter automatically
 * when the day rolls over (no manual reset needed at midnight).
 */
function canSendMore() {
  const state = loadState();
  const key = todayKey();
  if (state.dayKey !== key) {
    state.dayKey = key;
    state.sentToday = 0;
    saveState(state);
  }
  return state.sentToday < state.dailyLimit;
}

function incrementSentToday() {
  const state = loadState();
  const key = todayKey();
  if (state.dayKey !== key) {
    state.dayKey = key;
    state.sentToday = 0;
  }
  state.sentToday += 1;
  saveState(state);
  return state.sentToday;
}

function getQuotaStatus() {
  const state = loadState();
  const key = todayKey();
  const sentToday = state.dayKey === key ? state.sentToday : 0;
  return {
    dailyLimit: state.dailyLimit,
    sentToday,
    remainingToday: Math.max(0, state.dailyLimit - sentToday),
    dayKey: key
  };
}

function setDailyLimit(limit) {
  const state = loadState();
  state.dailyLimit = limit;
  saveState(state);
}

// ─── Excel export helpers ─────────────────────────────────────────────────

/**
 * Build the valid/invalid review workbook for the client to confirm.
 * Returns the file path.
 */
function exportValidationReport() {
  const contacts = Object.values(loadContacts());

  const validRows = contacts
    .filter(c => c.status === 'valid')
    .map(c => ({ Email: c.email, Status: c.status, Score: c.score, Reason: c.reason }));

  const invalidRows = contacts
    .filter(c => c.status !== 'valid')
    .map(c => ({ Email: c.email, Status: c.status, Score: c.score, Reason: c.reason }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(validRows), 'Valid');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(invalidRows), 'Invalid');

  const summary = [{
    'Total Uploaded': contacts.length,
    'Valid': validRows.length,
    'Invalid + Risky + Unknown': invalidRows.length,
    'Generated At': new Date().toISOString()
  }];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summary), 'Summary');

  const filePath = path.join(EXPORTS_DIR, `validation_report_${Date.now()}.xlsx`);
  XLSX.writeFile(wb, filePath);
  return filePath;
}

/**
 * Build the full send report: every send attempt with email, status,
 * timing, and skip/fail reason — what gets handed to the client.
 */
function exportSendReport() {
  const log = getSendLog();

  const rows = log.map(entry => ({
    Email: entry.email,
    Status: entry.status,           // sent | failed | skipped
    'Reason / Message ID': entry.reason || entry.messageId || '',
    Timestamp: entry.timestamp
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Send Log');

  const counts = countByStatus();
  const summary = [{
    'Total Contacts': counts.total,
    'Valid (eligible)': counts.valid,
    'Invalid (skipped)': counts.invalid + counts.risky + counts.unknown,
    'Sent So Far': counts.sent,
    'Pending (not yet sent)': counts.pending,
    'Failed': counts.failed,
    'Generated At': new Date().toISOString()
  }];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summary), 'Summary');

  const filePath = path.join(EXPORTS_DIR, `send_report_${Date.now()}.xlsx`);
  XLSX.writeFile(wb, filePath);
  return filePath;
}

module.exports = {
  upsertContacts,
  getNextBatch,
  countByStatus,
  recordSendResult,
  getSendLog,
  canSendMore,
  incrementSentToday,
  getQuotaStatus,
  setDailyLimit,
  exportValidationReport,
  exportSendReport,
  loadContacts
};
