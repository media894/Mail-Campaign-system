/**
 * Daily Send Scheduler
 * Spreads the daily quota (default 3000) evenly across 24 hours so emails
 * trickle out instead of bursting — this is what keeps deliverability high
 * and avoids spam-folder placement / provider throttling.
 *
 * Strategy: every SLOT_MINUTES, send a small slice of the daily quota.
 * 24 hours / SLOT_MINUTES = number of slots/day.
 * emails per slot = dailyLimit / number of slots.
 *
 * Example: dailyLimit=3000, SLOT_MINUTES=10 → 144 slots/day → ~21 emails/slot.
 */

const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const campaign = require('./campaignManager');
const { sendSingleViaProvider } = require('./mailer');

const SLOT_MINUTES = parseInt(process.env.SCHEDULE_SLOT_MINUTES) || 10;
const SLOTS_PER_DAY = Math.floor((24 * 60) / SLOT_MINUTES);

const ACTIVE_CAMPAIGN_FILE = path.join(__dirname, 'data', 'active_campaign.json');

let activeTemplate = null;  // { subject, html, text, replyTo }
let activeProviderConfig = null; // smtp/sendgrid/ses config
let schedulerTask = null;
let isSending = false; // simple lock to avoid overlapping slot runs

// Restore the active campaign (template + provider) from disk on boot,
// so a server restart doesn't silently kill a campaign mid-flight.
function restoreActiveCampaignFromDisk() {
  try {
    if (fs.existsSync(ACTIVE_CAMPAIGN_FILE)) {
      const saved = JSON.parse(fs.readFileSync(ACTIVE_CAMPAIGN_FILE, 'utf-8'));
      activeTemplate = saved.template || null;
      activeProviderConfig = saved.provider || null;
    }
  } catch (err) {
    console.error('Failed to restore active campaign:', err.message);
  }
}
restoreActiveCampaignFromDisk();

function persistActiveCampaign() {
  fs.mkdirSync(path.dirname(ACTIVE_CAMPAIGN_FILE), { recursive: true });
  fs.writeFileSync(ACTIVE_CAMPAIGN_FILE, JSON.stringify({
    template: activeTemplate,
    provider: activeProviderConfig
  }));
}

function getEmailsPerSlot() {
  const { dailyLimit } = campaign.getQuotaStatus();
  return Math.max(1, Math.ceil(dailyLimit / SLOTS_PER_DAY));
}

/**
 * Start the always-on cron job. Call this once when the server boots
 * AND whenever the client sets/changes the active campaign template.
 */
function startScheduler() {
  if (schedulerTask) return; // already running

  const cronExpr = `*/${SLOT_MINUTES} * * * *`; // every SLOT_MINUTES

  schedulerTask = cron.schedule(cronExpr, async () => {
    await runSlot();
  });

  console.log(`Scheduler started: sending in slots every ${SLOT_MINUTES} min (${SLOTS_PER_DAY} slots/day, ~${getEmailsPerSlot()} emails/slot)`);
}

function stopScheduler() {
  if (schedulerTask) {
    schedulerTask.stop();
    schedulerTask = null;
  }
}

function clearActiveCampaign() {
  activeTemplate = null;
  activeProviderConfig = null;
  try {
    if (fs.existsSync(ACTIVE_CAMPAIGN_FILE)) fs.unlinkSync(ACTIVE_CAMPAIGN_FILE);
  } catch (err) {
    console.error('Failed to clear active campaign file:', err.message);
  }
}

function setActiveCampaign(template, providerConfig) {
  activeTemplate = template;
  activeProviderConfig = providerConfig;
  persistActiveCampaign();
}

function isCampaignActive() {
  return !!activeTemplate;
}

// Call this once at server boot. If a campaign was running before a restart
// (template was saved to disk), automatically resume the scheduler so the
// 24-hour spread doesn't silently stop.
function resumeIfWasActive() {
  if (activeTemplate) {
    startScheduler();
    console.log('Resumed previously active campaign after restart.');
  }
}

/**
 * Runs one slot: pick the next small batch of pending valid contacts,
 * send them one-by-one with a short stagger, record results.
 * This is also exposed so the API can trigger an immediate slot manually
 * (useful for testing or "send now" button).
 */
async function runSlot() {
  if (isSending) return { skipped: true, reason: 'previous slot still running' };
  if (!activeTemplate) return { skipped: true, reason: 'no active campaign template set' };
  if (!campaign.canSendMore()) return { skipped: true, reason: 'daily quota reached' };

  isSending = true;
  const slotSize = getEmailsPerSlot();
  const batch = campaign.getNextBatch(slotSize);

  if (batch.length === 0) {
    isSending = false;
    return { skipped: true, reason: 'no pending valid contacts left' };
  }

  // Stagger sends evenly across the slot window so even a single slot
  // doesn't burst all at once.
  const gapMs = Math.floor((SLOT_MINUTES * 60 * 1000) / Math.max(batch.length, 1));

  const results = { sent: 0, failed: 0 };

  for (const contact of batch) {
    if (!campaign.canSendMore()) break;

    try {
      const sendResult = await sendSingleViaProvider(
        {
          to: contact.email,
          subject: activeTemplate.subject,
          html: activeTemplate.html || activeTemplate.body,
          text: activeTemplate.text,
          replyTo: activeTemplate.replyTo
        },
        activeProviderConfig
      );

      campaign.recordSendResult(contact.email, {
        sendStatus: 'sent',
        messageId: sendResult.messageId || sendResult.response || 'ok'
      });
      campaign.incrementSentToday();
      results.sent++;
    } catch (err) {
      campaign.recordSendResult(contact.email, {
        sendStatus: 'failed',
        error: err.message
      });
      results.failed++;
    }

    // stagger
    await new Promise(r => setTimeout(r, gapMs));
  }

  isSending = false;
  return { skipped: false, ...results, slotSize: batch.length };
}

module.exports = {
  startScheduler,
  stopScheduler,
  setActiveCampaign,
  clearActiveCampaign,
  isCampaignActive,
  resumeIfWasActive,
  runSlot,
  getEmailsPerSlot,
  SLOTS_PER_DAY
};
