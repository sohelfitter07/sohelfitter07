# Lead tracker: follow-up screen + form security

Plain-language notes for the owner, plus the exact deploy order.

## What changed

### 1. The public form key is no longer a published fallback

Before, `backend/server.js` contained `super-secret-key-123` and the two
website forms sent it. Anyone reading the page source could post fake leads.

Now:

- The backend reads `CFR_FORM_KEY` from Render. **If it is missing, the form
  endpoint refuses every request (fail closed).**
- The website still sends a token in the `X-Form-Key` header. It is visible in
  page source, so treat it as an anti-spam/attribution tag, not a secret.
- `express-rate-limit` allows **10 submissions per IP per 10 minutes** on
  `/api/quote-request`. Normal traffic is about 5 a day.
- The form endpoint rejects browser requests from origins other than
  `https://canadianfitnessrepair.com` and
  `https://www.canadianfitnessrepair.com` (403).
- Server-side validation: required name/phone/email, max lengths, phone digit
  count 7-15, basic email shape, control characters stripped, unknown fields
  rejected, plus the existing hidden honeypot field.

Not changed: Firestore rules (public reads stay denied), formulas, pricing,
EmailJS, the Gmail webhook, or the admin/desktop endpoints.

### 2. Stale-lead view

- New sidebar page **Follow-ups** (bell icon, with a red count badge).
- Shows website enquiries still in `New Lead` or `Quote Requested`, oldest
  first. Anything 48 hours or older is listed by default; a checkbox reveals
  newer ones.
- Summary tiles: waiting 48h+, waiting 7 days+, total waiting.
- Each row has click-to-call, click-to-email, the original issue text, the
  received date, and a **Days waiting** pill (green < 2 days, amber 2-6 days,
  red 7+ days). **Open** launches the normal edit window.
- The main Appointments table also has a **Days waiting** column for waiting
  leads.
- Added a **Contacted** status: reached the customer but nothing is booked yet.
  Setting it removes the lead from Follow-ups without pretending it is a job.

`Quote Requested` is included alongside `New Lead` because the quote form is
the busiest enquiry path; showing only `New Lead` would hide most stale leads.

## Files touched

- `backend/server.js`
- `get-quote.html`
- `contactform.html`
- `appointment-tracker.html`
- `assets/js/appointment-tracker.js`
- `assets/css/appointment-tracker.css`
- `package.json`, `package-lock.json` (adds `express-rate-limit`)
- `LEAD-TRACKER-CHANGES.md` (this file)

No secrets were added. The form key is deliberately public and is not in any
`.env` file.

## Deploy checklist (order matters)

The backend now fails closed, so the Render variable must exist **before** the
new backend goes live.

1. **Render -> Environment**
   - Open <https://dashboard.render.com>, select `cfr-backend-1`.
   - Environment -> Add Environment Variable.
   - Key: `CFR_FORM_KEY`
   - Value: `cfr-form-2026-7c41ab9e` (the value already in the two HTML forms)
   - Save. The current running code ignores it, so nothing breaks yet.
   - If your desktop app still calls `/api/send-email`, also confirm `API_KEY`
     is set there. Admin email endpoints now fail closed without it.
2. **Push one commit** containing all files above (or press Manual Deploy in
   Render and let GitHub Pages publish the same commit).
3. **Wait ~2 minutes** for Render and GitHub Pages to finish.
4. **Smoke test**: open <https://canadianfitnessrepair.com/get-quote.html>,
   submit a real-looking test with the name `TEST - please delete`, and confirm
   Render logs show `[QUOTE LEAD]` and the row appears in the tracker.
5. Delete the test row from the tracker.

During the 1-2 minutes when Render has the new code but GitHub Pages still has
the old page, the database copy is skipped (401). The EmailJS email still
arrives, so no enquiry is lost. Pushing both at once keeps that window short.

## Acceptance tests

Run these from a terminal. `curl.exe` is built into Windows 10/11.

**1. Old key is rejected**

```powershell
curl.exe -i -X POST https://cfr-backend-1.onrender.com/api/quote-request `
  -H "Content-Type: application/json" `
  -H "Origin: https://canadianfitnessrepair.com" `
  -H "X-Form-Key: super-secret-key-123" `
  -d '{\"name\":\"Test\",\"phone\":\"9055551234\",\"email\":\"test@example.com\"}'
```

Expect `401 Unauthorized`.

**2. A real site submission still creates a row**

Use the form on the live site. Expect a Firestore row with status
`Quote Requested` (quote form) or `New Lead` (contact form), and
`[QUOTE LEAD]` / `[CONTACT LEAD]` in the Render log.

**3. Rapid submissions get 429**

Send 11 requests in a row with the correct key. The 11th returns
`429 Too Many Requests`. This blocks your IP for 10 minutes, so test from a
phone hotspot if needed.

**4. Foreign origin is blocked**

```powershell
curl.exe -i -X POST https://cfr-backend-1.onrender.com/api/quote-request `
  -H "Content-Type: application/json" `
  -H "Origin: https://evil.example" `
  -H "X-Form-Key: cfr-form-2026-7c41ab9e" `
  -d '{\"name\":\"Test\",\"phone\":\"9055551234\",\"email\":\"test@example.com\"}'
```

Expect `403 Origin not allowed`. Note: requests with no `Origin` header (curl,
server-to-server) still pass the origin check but must present the form key.

**5. Stale lead appears first**

In the tracker, change any `New Lead` / `Quote Requested` document's
`createdAt` to three days ago (Firebase console -> Firestore -> timestamp
field), then open **Follow-ups**. The lead appears at the top with an amber or
red **Days waiting** pill.

## Rotating the form key later

1. Generate a new value:

   ```powershell
   -join ((48..57) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
   ```

2. Replace `cfr-form-2026-7c41ab9e` in `get-quote.html` and `contactform.html`.
3. Update `CFR_FORM_KEY` in Render at the same time and deploy both together.
   Expect a short window where the database copy is skipped; EmailJS still
   emails you.

## Where a captcha would plug in

Add a `verifyTurnstile` middleware between `requireFormOrigin` and
`requireFormKey` in `backend/server.js`, and put the widget's token in the form
payload. Cloudflare Turnstile is free. It needs a site key (public) and a
secret key (Render env var), and the token field must be added to
`ALLOWED_LEAD_FIELDS`.

## Notes

- The daily stale-lead digest was **not** added. Firebase Cloud Functions
  require the paid Blaze plan; a free alternative is a GitHub Actions scheduled
  workflow that calls the existing Gmail service, which can be added later
  without changing this code.
- The strict origin guard applies to `/api/quote-request`. The global CORS list
  still includes the Tauri desktop origins because the desktop app calls
  `/api/send-email`. Say the word if you want the desktop app restricted too.
