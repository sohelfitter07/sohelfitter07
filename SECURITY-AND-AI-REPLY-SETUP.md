# Security Hardening, Payment Correctness & AI Reply Drafting — Setup and Runbook

Last updated: 2026-12-22

This runbook covers the 2026-12-22 release:

- **Phase 1 — Security hotfix:** removed the shared desktop API key fallback,
  admin endpoints accept only Firebase admin ID tokens, deleted `/api/send-sms`
  and `/api/log`, made the Gmail webhook fail closed with header-only
  authentication, stopped logging raw customer email bodies/PII, and tightened
  request limits.
- **Phase 2 — Financial correctness:** append-only payment ledger, transactional
  invoice number allocation, transactional/retry-safe communications, forward-only
  status guards, partial-payment invoice wording, recorded-amount receipts, and
  one centralized HST rate (`13%`).
- **H5 — Desktop hardening:** restrictive production CSP, no devtools feature in
  release builds, and a microphone-only WebView permission handler.
- **AI-assisted reply drafting + voice input:** admin-only backend routes that
  call Google Gemini (free tier) by default, with optional Groq fallback, plus
  composer tools in the PWA and desktop app. AI drafts are always inserted into
  the editable message box and are **never sent automatically**.

Related runbook: `MEDIA-AND-NOTIFICATIONS-SETUP.md` (storage, social queue, push
notifications, phone/desktop install).

---

## 1. Render environment variables (`cfr-backend-1`)

Render → **cfr-backend-1** → **Environment**. Do not paste secret values into
chat, commit them, or bake them into the PWA/desktop build.

| Variable | Required? | Value / purpose |
| --- | --- | --- |
| `ADMIN_APP_URL` | Existing | `https://admin-dashboard-chi-beryl-35.vercel.app` (push deep links + icons) |
| `DISABLE_ADMIN_PUSH` | Optional | Leave unset or `false`; set `true` only to mute pushes in an emergency |
| `CFR_FORM_KEY` | **Required** | Existing website form key, sent by the site as `X-Form-Key`; `/api/quote-request` fails closed (503) if unset |
| `GMAIL_WEBHOOK_TOKEN` | **Required for Gmail webhook** | New high-entropy secret (for example `openssl rand -hex 32`); callers must send it in the `X-Webhook-Token` header. `/api/gmail-webhook` returns **401** for every request while unset, and query-string tokens are rejected |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Existing | Service-account JSON after rotation (or `FIREBASE_PROJECT_ID` + `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY`) |
| `EMAIL_USER` | Existing | Gmail mailbox used by `backend/services/gmailService.js` |
| `GMAIL_SENDER_NAME` | Existing | Display name for outbound Gmail |
| `GOOGLE_CLIENT_ID` | Existing | Gmail OAuth client id |
| `GOOGLE_CLIENT_SECRET` | Existing | Gmail OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | Existing | Gmail OAuth refresh token |
| `GEMINI_API_KEY` | **Required for AI** | Free Google AI Studio (Gemini API) key, server-side only. Without it (and without `GROQ_API_KEY`) AI routes return **503** `AI drafting is not configured on the server.` |
| `AI_PROVIDER` | Optional | `gemini` (default) tries Gemini first then Groq as fallback; `groq` tries Groq first then Gemini. Ignored for providers with no key |
| `GEMINI_MODEL` | Optional | Default `gemini-2.5-flash` (used for both text drafting and audio transcription) |
| `GROQ_API_KEY` | Optional | Secondary/fallback provider key from console.groq.com; also enables Whisper transcription fallback |
| `GROQ_MODEL` | Optional | Default `llama-3.3-70b-versatile` |
| `GROQ_TRANSCRIBE_MODEL` | Optional | Default `whisper-large-v3-turbo` |
| `API_KEY` | **Delete/rotate** | Obsolete shared desktop key; no longer read by the backend |
| `EMAIL_API_KEY` | **Delete/rotate** | Obsolete previous shared key; no longer read by the backend |

`TWILIO_*` variables are not used by the backend anymore (`/api/send-sms` was
removed); remove them from Render if present.

The startup log prints a warning if `CFR_FORM_KEY`, `GMAIL_WEBHOOK_TOKEN`, or
both AI keys are missing. It never prints values.

---

## 2. Rotate the exposed shared API keys (`API_KEY` / `EMAIL_API_KEY`)

The previous desktop installer embedded a shared key and sent it as
`X-API-KEY`. That key is compromised by design and the backend no longer accepts
it. Rotate it in this order so the app keeps working:

1. **Before deploying:** set `GMAIL_WEBHOOK_TOKEN` (and optionally
   `GEMINI_API_KEY`) in Render. Keep the old `API_KEY` / `EMAIL_API_KEY` values
   in place only until the new backend and new desktop installer are live.
2. **Deploy the new backend** (push root repo to `main`, or Render → Manual
   Deploy → Deploy latest commit). Confirm the new routes are live (section 4).
3. **Deploy the new PWA** to Vercel and **install the new Windows installer**
   on every desktop that runs CFR Admin (section 3). The new desktop build signs
   in through Firebase and sends `Authorization: Bearer <Firebase ID token>` on
   `/api/send-email`, `/api/test-push`, `/api/sync-missed-emails`, and the AI
   routes. Old installers will receive `401 Sign in required.` — that is
   expected and is why the old key must be treated as burned.
4. **Delete `API_KEY` and `EMAIL_API_KEY` from Render → Environment** and save
   (Render redeploys). Because the backend ignores them, deleting them mostly
   prevents accidental reuse and removes stale secrets; the real protection is
   that the code no longer checks `X-API-KEY` at all.
5. **Rotate anything else that shared those values** (password managers, notes,
   scripts, shell history). Do not reuse them for `GMAIL_WEBHOOK_TOKEN` or
   `CFR_FORM_KEY`.
6. **Check Render logs** after deploy: no raw keys, prompt text, or customer
   email bodies should appear. AI provider failures log only
   `{ task, provider, status, code }`.

Legacy key rejection checks (the `<old-key>` placeholder is the old secret):

```bash
# Admin routes now require a Bearer token, not X-API-KEY.
# Expect 401 for every admin route:
for path in send-email test-push sync-missed-emails ai/draft-reply ai/transcribe; do
  printf '%s -> ' "$path"
  curl -s -o /dev/null -w '%{http_code}\n' -X POST \
    "https://cfr-backend-1.onrender.com/api/$path" \
    -H 'Content-Type: application/json' \
    -H 'X-API-KEY: <old-key>' \
    -d '{}'
done

# Removed routes. Expect 404:
curl -s -o /dev/null -w 'send-sms -> %{http_code}\n' -X POST \
  https://cfr-backend-1.onrender.com/api/send-sms \
  -H 'Content-Type: application/json' -d '{}'
curl -s -o /dev/null -w 'log -> %{http_code}\n' -X POST \
  https://cfr-backend-1.onrender.com/api/log \
  -H 'Content-Type: application/json' -d '{}'
```

Repo/desktop checks (already covered by `npm run test:helpers`):

```bash
cd admin-dashboard
# No shared key or AI provider secrets in client source or exported PWA:
grep -rIl -e 'super-secret-key-123' -e 'BACKEND_API_KEY' -e 'X-API-KEY' \
  -e 'GEMINI_API_KEY' -e 'GROQ_API_KEY' out lib app components
# Expect no output.
```

---

## 3. Deploy PWA (Vercel) and rebuild the Windows installer

### PWA

```bash
cd admin-dashboard
npm run test:helpers
npm run typecheck
npm run build
npx vercel --prod --yes
```

Verify:

- `https://admin-dashboard-chi-beryl-35.vercel.app/` loads and signs in.
- `/serviceAccountKey.json` returns **404**.
- The deployed JS contains no `GEMINI_API_KEY`, `GROQ_API_KEY`,
  `X-API-KEY`, or the old shared key.

### Desktop (Windows Tauri)

Built with:

```bash
cd admin-dashboard
npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc
cp "src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/CFR Admin_0.1.0_x64-setup.exe" \
  "/mnt/c/Users/Sohel Fitter/Desktop/"
```

Installer copied to the Desktop: `CFR Admin_0.1.0_x64-setup.exe`
(size 3,777,726 bytes, SHA-256
`d9ac26b8206e5e56b0d0238ce17b682743afa1854b5e1296c86f688ecaed7e6a`).
The old installer contained the hardcoded shared key; do not redistribute it.

---

## 4. Gmail webhook (`GMAIL_WEBHOOK_TOKEN`)

`POST /api/gmail-webhook` now:

- Rejects every request with **401** if `GMAIL_WEBHOOK_TOKEN` is unset (fail
  closed).
- Accepts the token **only** in the `X-Webhook-Token` request header
  (constant-time comparison). `?token=` in the URL is rejected because query
  strings end up in proxy/Render logs.
- Authorizes **before** parsing/logging the payload, and logs only message/thread
  ids, status, and error codes — never email bodies or customer PII.

Set the Render variable (a new random value, not the old API key):

```bash
openssl rand -hex 32
```

Then paste it as `GMAIL_WEBHOOK_TOKEN` in Render → Environment and save.

**Caller requirement:** the caller must send `X-Webhook-Token: <token>`.
A direct Google Cloud Pub/Sub push subscription cannot attach arbitrary custom
headers, so if the existing Pub/Sub subscription currently pushes straight to
`/api/gmail-webhook` (previously open or using `?token=`), it will start
receiving 401s. Put a small authenticated relay in front (for example a Cloud
Function/Run service triggered by Pub/Sub that forwards the request to Render
with the `X-Webhook-Token` header), or configure whatever relay already calls
this endpoint to include the header. Redeploy/repoint the subscription and test:

```bash
# No token -> 401
curl -s -o /dev/null -w 'no-header -> %{http_code}\n' -X POST \
  https://cfr-backend-1.onrender.com/api/gmail-webhook \
  -H 'Content-Type: application/json' -d '{}'

# Query token -> 401 (rejected)
curl -s -o /dev/null -w 'query-token -> %{http_code}\n' -X POST \
  'https://cfr-backend-1.onrender.com/api/gmail-webhook?token=wrong' \
  -H 'Content-Type: application/json' -d '{}'

# Header token -> 200 (empty Pub/Sub payload is ignored)
curl -s -o /dev/null -w 'header -> %{http_code}\n' -X POST \
  https://cfr-backend-1.onrender.com/api/gmail-webhook \
  -H 'Content-Type: application/json' \
  -H "X-Webhook-Token: $GMAIL_WEBHOOK_TOKEN" \
  -d '{}'
```

---

## 5. Free Gemini API key (default AI provider)

1. Sign in at **Google AI Studio**: <https://aistudio.google.com/apikey>
   with the Google account that owns (or can access) the `cfr-tracker`
   project.
2. Click **Create API key** (or **Get API key** → **Create API key**).
3. Choose the existing Google Cloud project (for example `cfr-tracker`) or
   create a new project when prompted, then click **Create**.
4. Copy the key once shown. Do **not** put it in `admin-dashboard/.env.local`,
   Vercel, the repository, or a chat message — it belongs only in Render.
   If you lose it, delete it in AI Studio and create a new one.
5. In **Render** → `cfr-backend-1` → **Environment**, add:
   - `GEMINI_API_KEY` = the copied key
   - optionally `GEMINI_MODEL=gemini-2.5-flash` (default if unset)
   - optionally `AI_PROVIDER=gemini` (default if unset; setting `groq` flips
     the order to Groq-first)
   Save; Render redeploys the backend.
6. Check Gemini's free-tier rate limits in AI Studio if drafts start failing;
   the backend also rate-limits `/api/ai/*` to 60 requests per 15 minutes per
   IP and returns `429 Too many AI requests. Please wait a few minutes and try
   again.` when exceeded.
7. Verify a draft (must be signed in to the PWA/desktop as an admin): open an
   appointment with a customer message, choose a preset, click
   **✨ Draft with AI**. The Render log shows no prompts or keys; failures log
   only task/provider/status/code. Unauthenticated requests return **401**.

### Optional Groq fallback

1. Go to <https://console.groq.com/keys>, sign in, and create an API key.
2. Add `GROQ_API_KEY` in Render (optionally `GROQ_MODEL`,
   `GROQ_TRANSCRIBE_MODEL`).
3. With both keys present and `AI_PROVIDER` unset/`gemini`, Gemini is tried
   first and Groq is used only if Gemini fails. Set `AI_PROVIDER=groq` to make
   Groq primary. Without both keys, whichever key is configured is used; with
   neither, AI routes return `503` and the manual templates still work.

---

## 6. AI feature behavior and limits

- Endpoints (admin Firebase ID token required, verified + `admin: true` claim):
  - `POST /api/ai/draft-reply` → `{ draft, provider }`
  - `POST /api/ai/transcribe` → `{ transcript, provider }` (audio ≤ 8 MB
    decoded; used by the desktop WebView2 and non-Web-Speech fallback)
- Request body for drafting: `customerName`, `equipment`, `issue`, `status`,
  `offeredDate`, `offeredTimeWindow`, `serviceFee`, `channel` (`email`/`sms`),
  `customerMessage`, `threadContextSnippet`, `voiceInstruction?`, `preset`
  (`reply`, `offer_dates`, `confirm`, `reschedule`, `followup`,
  `payment_reminder`). Unknown fields are rejected; lengths are capped client
  and server side.
- System prompt rules include the $150 / $160 Niagara Falls service fee unless
  a fee is provided, parts quoted separately, parts-only warranty (30 days
  belts/rollers, 4 weeks electronics, no labor warranty, none if no parts
  replaced), customer must test while the technician is on site, payment due
  on completion on site by cash/e-Transfer only, never invent/confirm
  unapproved dates, prompt-injection guard, and the exact sign-off
  `Thank you, Canadian Fitness Repair`. SMS drafts are stripped of markdown
  asterisks/headings.
- UI: next to the editable message composer (communication history modal email
  + SMS, send-message modal, SMS modal) there is a preset selector,
  **✨ Draft with AI** / **✨ Draft SMS with AI**, and **🎤 Mic**.
  - Browser/Web Speech: “Speak instructions → AI drafts reply” or
    “Dictate straight into message”; shows `Listening…` / `Tap to stop`,
    live transcript, stops after ~5 s silence or 60 s max, and cancels on modal
    close.
  - Desktop WebView2 (no Web Speech): records a short clip with `MediaRecorder`
    (silence auto-stop), sends it to `/api/ai/transcribe`, then runs the same
    draft flow.
  - Existing text in the box prompts **Replace existing / Append to existing /
    Cancel** before inserting.
  - Manual templates remain unchanged and work offline / without AI keys.
- Voice keys never reach the browser or desktop: only the Render backend
  reads `GEMINI_API_KEY` / `GROQ_API_KEY`. The desktop CSP allows
  `connect-src` to Firebase/Google, `https://cfr-backend-1.onrender.com`, and
  Geoapify only; production has no `unsafe-eval`, and the `devtools` feature is
  not compiled into release builds.

---

## 7. Manual test checklist

Run these after Render + Vercel + desktop deployment are complete.

### AI drafting (PWA and desktop)

- [ ] Sign in as an admin and open an appointment with an inbound email.
- [ ] For each preset (General Reply, Offer Alternative Dates, Confirm
      Appointment, Reschedule, Follow-Up, Payment Reminder), click
      **✨ Draft with AI** and confirm a sensible editable draft is inserted
      and nothing is sent.
- [ ] **Offer Alternative Dates / Reschedule** reference real open calendar
      slots from the Calendar logic, not invented dates.
- [ ] With text already in the message box, draft again and confirm the
      **Replace existing / Append to existing / Cancel** controls work.
- [ ] Manual templates still populate the composer and can be sent with AI
      unconfigured/offline.
- [ ] Email subject remains the locked `Re:` subject and Gmail threading works
      when actually sending a reviewed message.
- [ ] **SMS flows** (Send Message modal with phone-only customer, SMS modal,
      communication history SMS tab): button reads **✨ Draft SMS with AI**;
      output is short plain text with no `*`/markdown artifacts; sending still
      uses the existing SMS workflow.

### Voice input

- [ ] In Chrome/Edge PWA, tap **🎤 Mic**: a clean microphone permission prompt
      appears once; while speaking, `Listening…` and `Tap to stop` are visible
      with a live transcript preview.
- [ ] Stop manually and via ~5 s silence; confirm the transcript is sent as
      `voiceInstruction` and a draft appears in the editable box.
- [ ] Switch voice action to **Dictate straight into message** and confirm the
      transcript is appended to the message box.
- [ ] Deny microphone permission and confirm a clear denied message; on a
      browser without Web Speech, confirm unsupported/fallback messaging.
- [ ] Close the modal while listening and confirm recording/recognition stops
      and the microphone indicator turns off.
- [ ] In the Windows desktop app, tap **🎤 Mic**: WebView2 should record a
      short clip via `MediaRecorder` (no Web Speech), transcribe through
      Render (Gemini or Groq Whisper), and produce/append the draft.

### Security and financial checks

- [ ] `POST /api/ai/draft-reply` and `/api/transcribe` return 401 without a
      Bearer token (and 401 with the old `X-API-KEY`); a non-admin or
      unverified admin token returns 403.
- [ ] `/api/send-sms` and `/api/log` return 404.
- [ ] `/api/gmail-webhook` returns 401 without `X-Webhook-Token` or with
      `?token=`; with the header and a test reply, the reply is stored and
      Render logs show only ids/status.
- [ ] Old desktop installer/key no longer works against admin endpoints;
      new installer signs in and sends email/push/AI successfully.
- [ ] Record a partial payment, then a second payment: invoice PDF/email show
      `Payments received` and `Balance due` while partial, and exact
      `Amount paid` once Paid. Marking Unpaid appends a reversal (no erasure).
- [ ] Two different invoices created concurrently get unique sequential
      numbers (`CFR-YYYY-0001`, `CFR-YYYY-0002`); reopening an invoice reuses
      its stored number.
- [ ] Release desktop app cannot open devtools and loads under the restrictive
      CSP (sign-in, Gmail, Firebase, maps/autocomplete, AI, mic/recording).
