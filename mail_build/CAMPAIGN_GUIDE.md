# Bulk Mail Campaign — Setup & Usage Guide

This adds a full "2 lakh contacts, 3000/day, spread across 24 hours" campaign
system on top of the existing validator/sender. New files:

- `campaignManager.js` — persistent contact store (JSON files in `/data`),
  sent-tracking, daily quota, Excel report generation
- `scheduler.js` — 24-hour spread cron scheduler, auto-resumes after restart
- `campaignRoutes.js` — new `/api/campaign/*` endpoints

Nothing in the existing single/bulk validation or quick-send endpoints was
removed — this is additive.

## 1. Install & configure

```bash
npm install
```

Edit `.env`:
- `SEND_PROVIDER` — `sendgrid`, `smtp`, or `ses`
- Fill in the matching credentials block (SendGrid API key, or SMTP/SES creds)
- `MAX_EMAILS_PER_DAY=3000` (already set)
- `SCHEDULE_SLOT_MINUTES=10` — how often the scheduler wakes up to send a
  small batch. 10 min → 144 slots/day → ~21 emails/slot for 3000/day.
  Lower = smoother spread, higher = fewer cron wakeups.

Start the server:
```bash
npm start
```

## 2. Workflow

### Step 1 — Upload the 2 lakh list
```
POST /api/campaign/upload
form-data: file = your .xlsx/.csv
```
Runs validation in the background (chunks of 2000 at a time so it never
loads the whole list into memory at once). Poll progress:
```
GET /api/campaign/status
```

### Step 2 — Download Valid/Invalid sheet, send to client for confirmation
```
GET /api/campaign/validation-report
```
Downloads an Excel file with 3 tabs: `Valid`, `Invalid`, `Summary`. Each row
has Email, Status, Score, and a plain-English Reason (disposable, bad MX,
invalid format, etc.) — this is what you hand to the client to confirm
before sending.

### Step 3 — Start the campaign
```
POST /api/campaign/start
{
  "template": { "subject": "...", "html": "<p>...</p>", "replyTo": "..." },
  "provider": { "provider": "sendgrid" }   // omit to use .env defaults
}
```
Once started, the scheduler automatically:
- Sends only to contacts marked `valid` (skips invalid/risky/unknown)
- Skips anyone already marked `sent` (so re-running upload with the same
  list, or restarting the server, never double-sends)
- Spreads sends evenly across 24 hours in small slots
- Stops automatically once the daily limit (3000) is hit, resumes the next day
- Survives server restarts — the active campaign is saved to disk and
  auto-resumes on boot

### Step 4 — Check progress anytime
```
GET /api/campaign/status
```

### Step 5 — Download the send report (for the client)
```
GET /api/campaign/send-report
```
Excel with every send attempt: Email, Status (sent/failed/skipped), Reason
or Message ID, Timestamp. Plus a Summary tab with totals.

### Stop the campaign
```
POST /api/campaign/stop
```
Clears the active template — no more sends until you `/start` again.

### Manually trigger one slot (for testing)
```
POST /api/campaign/run-slot-now
```

### Change the daily limit
```
POST /api/campaign/daily-limit
{ "limit": 3000 }
```

## 3. Re-uploading the list later (next batch of contacts)

Just `POST /api/campaign/upload` again with a new file. Contacts already in
the store are NOT reset — their `sendStatus` (sent/pending) is preserved.
Only genuinely new emails are added as `pending`. This is what makes it safe
to upload an updated/larger list mid-campaign without re-sending to anyone.

## 4. Important notes

- **Domain authentication (SPF/DKIM/DMARC)** must be set up with your
  provider (SendGrid/SES) or a large share of 3000/day will land in spam
  regardless of how well-spread the sends are. This is a DNS-level setup on
  your sending domain, not something the app can do for you.
- **SendGrid free tier is 100/day** — not enough for 3000/day. You'll need
  a paid plan, or Amazon SES (pay-per-use, very cheap — about $0.10 per
  1,000 emails).
- The JSON file store under `/data` comfortably handles 2-3 lakh contacts.
  If you scale well beyond that, consider swapping `campaignManager.js`'s
  storage for SQLite — the function signatures are designed to make that a
  drop-in swap later.
