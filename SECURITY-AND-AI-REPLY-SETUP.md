# Security Hardening, Payment Correctness & AI Reply Drafting — Setup and Runbook

Last updated: 2026-12-22

This runbook covers the 2026-12-22 release:

- **Phase 1 — Security hotfix:** removed the shared desktop API key fallback,
  admin endpoints accept only Firebase admin ID tokens, deleted `/api/send-sms`
  and `/api/log`, made the Gmail webhook fail closed with Google Pub/Sub OIDC
  bearer-token verification plus a header-only `X-Webhook-Token` fallback,
  stopped logging raw customer email bodies/PII, and tightened request limits.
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
| `GMAIL_PUSH_AUDIENCE` | **Required for Pub/Sub OIDC** | Exact expected `aud` claim for Google Pub/Sub push tokens: `https://cfr-backend-1.onrender.com/api/gmail-webhook`. Must match the subscription's `--push-auth-token-audience` / Console **Audience** value exactly |
| `GMAIL_PUSH_SERVICE_ACCOUNT` | **Required for Pub/Sub OIDC** | Service-account email attached to the Pub/Sub push subscription (expected `email` claim), e.g. `cfr-gmail-push@<PROJECT_ID>.iam.gserviceaccount.com` |
| `GMAIL_WEBHOOK_TOKEN` | Optional (manual testing fallback) | High-entropy secret (for example `openssl rand -hex 32`) sent by manual callers in the `X-Webhook-Token` header. If unset, only valid Google Pub/Sub OIDC bearer tokens are accepted. Query-string tokens are always rejected |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Existing | Service-account JSON after rotation (or `FIREBASE_PROJECT_ID` + `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY`) |
| `EMAIL_USER` | Existing | Gmail mailbox used by `backend/services/gmailService.js` |
| `GMAIL_SENDER_NAME` | Existing | Display name for outbound Gmail |
| `GOOGLE_CLIENT_ID` | Existing | Gmail OAuth client id |
| `GOOGLE_CLIENT_SECRET` | Existing | Gmail OAuth client secret |
| `GOOGLE_REFRESH_TOKEN` | Existing | Gmail OAuth refresh token |
| `GEMINI_API_KEY` | **Required for AI** | Free Google AI Studio (Gemini API) key, server-side only. Without it (and without `GROQ_API_KEY`) AI routes return **503** `AI drafting is not configured on the server.` |
| `AI_PROVIDER` | Optional | `gemini` (default) tries Gemini first then Groq as fallback; `groq` tries Groq first then Gemini. Either provider is retried on timeouts/503, then the other provider is used automatically. Ignored for providers with no key |
| `GEMINI_MODEL` | Optional | Default `gemini-2.5-flash` (used for both text drafting and audio transcription) |
| `GROQ_API_KEY` | Optional | Secondary/fallback provider key from console.groq.com; used automatically when the primary provider fails or during retries, and enables Whisper transcription fallback |
| `GROQ_MODEL` | Optional | Default `llama-3.3-70b-versatile` |
| `GROQ_TRANSCRIBE_MODEL` | Optional | Default `whisper-large-v3-turbo` |
| `API_KEY` | **Delete/rotate** | Obsolete shared desktop key; no longer read by the backend |
| `EMAIL_API_KEY` | **Delete/rotate** | Obsolete previous shared key; no longer read by the backend |

`TWILIO_*` variables are not used by the backend anymore (`/api/send-sms` was
removed); remove them from Render if present.

The startup log prints a warning/error if `CFR_FORM_KEY` is missing, if both AI
keys are missing, or if Gmail webhook auth has neither a complete
`GMAIL_PUSH_AUDIENCE` + `GMAIL_PUSH_SERVICE_ACCOUNT` pair nor
`GMAIL_WEBHOOK_TOKEN` (or has only half of the OIDC pair). It never prints
values.

---

## 2. Rotate the exposed shared API keys (`API_KEY` / `EMAIL_API_KEY`)

The previous desktop installer embedded a shared key and sent it as
`X-API-KEY`. That key is compromised by design and the backend no longer accepts
it. Rotate it in this order so the app keeps working:

1. **Before deploying:** set `GMAIL_PUSH_AUDIENCE` and
   `GMAIL_PUSH_SERVICE_ACCOUNT` (for Google Pub/Sub OIDC), optionally
   `GMAIL_WEBHOOK_TOKEN` (manual fallback), and optionally `GEMINI_API_KEY` in
   Render. Keep the old `API_KEY` / `EMAIL_API_KEY` values in place only until
   the new backend and new desktop installer are live.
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

## 4. Gmail webhook authentication (Google Pub/Sub OIDC + manual token)

`POST /api/gmail-webhook` accepts either credential below and returns **401**
when neither is valid:

1. **Google Pub/Sub OIDC bearer token (production path):**
   `Authorization: Bearer <JWT>`.
   The backend verifies the RS256 signature against Google's public OAuth certs
   at `https://www.googleapis.com/oauth2/v3/certs` (cached per the response's
   `Cache-Control: max-age`; an unknown key ID triggers a rate-limited cert
   refresh for key rotation), then requires:
   - `iss` is `accounts.google.com` or `https://accounts.google.com`
   - `aud` exactly matches `GMAIL_PUSH_AUDIENCE`
   - `email` matches `GMAIL_PUSH_SERVICE_ACCOUNT` (case-insensitive exact)
   - `email_verified` is `true`
   - `alg` is `RS256`, `exp` is not expired (60 s clock skew allowed), and
     `nbf`/`iat` are not in the future
2. **Manual-testing fallback:** `X-Webhook-Token: <GMAIL_WEBHOOK_TOKEN>`
   (constant-time comparison). Only accepted when `GMAIL_WEBHOOK_TOKEN` is set.
   `?token=` in the URL is always rejected because query strings leak into
   proxy/Render logs.

If an OIDC env var is missing/incomplete, the signature is invalid, or Google's
certs cannot be fetched, OIDC fails closed with **401**. Authorization happens
before payload handling/logging, and logs contain only message/thread ids,
status, and non-sensitive error codes (for example `invalid-audience`,
`invalid-email`, `certs-unavailable`) — never bearer tokens, raw email bodies,
or customer PII.

### Render variables

In **Render → cfr-backend-1 → Environment**:

| Variable | Value |
| --- | --- |
| `GMAIL_PUSH_AUDIENCE` | `https://cfr-backend-1.onrender.com/api/gmail-webhook` |
| `GMAIL_PUSH_SERVICE_ACCOUNT` | `cfr-gmail-push@<PROJECT_ID>.iam.gserviceaccount.com` (the service account attached to the Pub/Sub subscription) |
| `GMAIL_WEBHOOK_TOKEN` | Optional manual-testing fallback; generate a new random value with `openssl rand -hex 32` (not the old API key). If unset, only OIDC tokens are accepted |

Save; Render redeploys the backend.

### Enable OIDC on the Pub/Sub push subscription — gcloud

Use the existing Gmail Pub/Sub push subscription (do not create a new topic or
change the Gmail watch). Replace `<PROJECT_ID>` and
`<your-gmail-push-subscription-id>` as needed:

```bash
export PROJECT_ID="cfr-tracker"
export SUBSCRIPTION_ID="<your-gmail-push-subscription-id>"
export PUSH_ENDPOINT="https://cfr-backend-1.onrender.com/api/gmail-webhook"
export PUSH_SA="cfr-gmail-push@${PROJECT_ID}.iam.gserviceaccount.com"
export PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
export PUBSUB_AGENT="service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com"
gcloud config set project "$PROJECT_ID"

# 1. Find the existing Gmail push subscription and confirm its topic/endpoint.
gcloud pubsub subscriptions list --format='table(name, pushConfig.pushEndpoint)'

# 2. Create the push-auth service account. Skip if reusing an existing account;
#    in that case set PUSH_SA to that account's email instead.
gcloud iam service-accounts create cfr-gmail-push \
  --display-name="CFR Gmail Pub/Sub push"

# 3. Allow Pub/Sub's service agent to mint OIDC tokens for the push-auth account.
gcloud iam service-accounts add-iam-policy-binding "$PUSH_SA" \
  --member="serviceAccount:${PUBSUB_AGENT}" \
  --role="roles/iam.serviceAccountTokenCreator"

# 4. Only if updating the subscription fails with a permission/actAs error,
#    grant your own account Service Account User on the push-auth account:
# gcloud iam service-accounts add-iam-policy-binding "$PUSH_SA" \
#   --member="user:$(gcloud config get-value account)" \
#   --role="roles/iam.serviceAccountUser"

# 5. Enable authenticated push on the existing subscription. Specify all push
#    flags together (endpoint, auth service account, audience).
gcloud pubsub subscriptions update "$SUBSCRIPTION_ID" \
  --push-endpoint="$PUSH_ENDPOINT" \
  --push-auth-service-account="$PUSH_SA" \
  --push-auth-token-audience="$PUSH_ENDPOINT"

# 6. Confirm the resulting pushConfig.
gcloud pubsub subscriptions describe "$SUBSCRIPTION_ID" \
  --format='yaml(pushConfig)'
```

The description from step 6 should contain:

```yaml
pushConfig:
  oidcToken:
    audience: https://cfr-backend-1.onrender.com/api/gmail-webhook
    serviceAccountEmail: cfr-gmail-push@cfr-tracker.iam.gserviceaccount.com
  pushEndpoint: https://cfr-backend-1.onrender.com/api/gmail-webhook
```

### Enable OIDC on the Pub/Sub push subscription — Cloud Console

1. Open **Pub/Sub → Subscriptions**:
   <https://console.cloud.google.com/cloudpubsub/subscription> and select the
   existing Gmail push subscription.
2. If you need a new push-auth service account: **IAM & Admin → Service
   Accounts → Create service account**, name it `cfr-gmail-push`, click
   **Create and continue → Done** (no project roles are required), then copy
   its email (`cfr-gmail-push@<PROJECT_ID>.iam.gserviceaccount.com`).
3. Grant Pub/Sub's service agent permission to mint tokens for that account:
   **IAM & Admin → Service Accounts → `cfr-gmail-push` → Permissions → Grant
   access**. Set the new principal to
   `service-<PROJECT_NUMBER>@gcp-sa-pubsub.iam.gserviceaccount.com` and the
   role to **Service Account Token Creator** (`roles/iam.serviceAccountTokenCreator`),
   then save. Alternatively grant that role to the same principal on the
   project's **IAM** page.
4. Return to the subscription and click **Edit**. Under **Delivery type** keep
   **Push**, set **Endpoint URL** to
   `https://cfr-backend-1.onrender.com/api/gmail-webhook`, check **Enable
   authentication**, select `cfr-gmail-push@<PROJECT_ID>.iam.gserviceaccount.com`
   as the **Service account**, and enter
   `https://cfr-backend-1.onrender.com/api/gmail-webhook` in **Audience**
   (this must match Render `GMAIL_PUSH_AUDIENCE` exactly; leaving Audience
   blank defaults it to the push URL, which also works if the URL matches
   exactly). Click **Update/Save**.
5. If saving fails with a permission denied / `actAs` error, grant your own
   Google account **Service Account User** on the push-auth service account
   (or `iam.serviceAccounts.actAs`) and retry.

### Verify the webhook

```bash
# No auth -> 401
curl -s -o /dev/null -w 'no-auth -> %{http_code}\n' -X POST \
  https://cfr-backend-1.onrender.com/api/gmail-webhook \
  -H 'Content-Type: application/json' -d '{}'

# Query token -> 401 (always rejected)
curl -s -o /dev/null -w 'query-token -> %{http_code}\n' -X POST \
  'https://cfr-backend-1.onrender.com/api/gmail-webhook?token=wrong' \
  -H 'Content-Type: application/json' -d '{}'

# Manual fallback token -> 200 (empty payload is ignored)
curl -s -o /dev/null -w 'header-token -> %{http_code}\n' -X POST \
  https://cfr-backend-1.onrender.com/api/gmail-webhook \
  -H 'Content-Type: application/json' \
  -H "X-Webhook-Token: $GMAIL_WEBHOOK_TOKEN" \
  -d '{}'

# OIDC bearer -> 200 (manual end-to-end check). Requires permission to
# impersonate the push-auth service account (for example Token Creator), and
# --include-email is required so the email/email_verified claims are present.
OIDC_TOKEN="$(gcloud auth print-identity-token \
  --impersonate-service-account="cfr-gmail-push@cfr-tracker.iam.gserviceaccount.com" \
  --audiences="https://cfr-backend-1.onrender.com/api/gmail-webhook" \
  --include-email)"
curl -s -o /dev/null -w 'oidc -> %{http_code}\n' -X POST \
  https://cfr-backend-1.onrender.com/api/gmail-webhook \
  -H "Authorization: Bearer $OIDC_TOKEN" \
  -H 'Content-Type: application/json' -d '{}'
```

Finally send a test email to the monitored Gmail mailbox and confirm Render logs
show `[GMAIL WEBHOOK] Notification received` and the reply/lead is processed. If
Pub/Sub deliveries get 401, check the Render log's parenthesized failure reason
against the subscription's audience and service account (they must match
`GMAIL_PUSH_AUDIENCE` and `GMAIL_PUSH_SERVICE_ACCOUNT`), and confirm the Pub/Sub
service agent has **Service Account Token Creator**.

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
   only task/provider/status/code (plus `attempt`/`retryInMs` when retrying).
   Unauthenticated requests return **401**.

### Optional Groq fallback

1. Go to <https://console.groq.com/keys>, sign in, and create an API key.
2. Add `GROQ_API_KEY` in Render (optionally `GROQ_MODEL`,
   `GROQ_TRANSCRIBE_MODEL`).
3. With both keys present and `AI_PROVIDER` unset/`gemini`, Gemini is tried
   first and Groq is used automatically after Gemini exhausts its retries
   (or fails with a non-retryable error). Set `AI_PROVIDER=groq` to make Groq
   primary. Without both keys, whichever key is configured is used; with
   neither, AI routes return `503` and the manual templates still work.

---

## 6. AI feature behavior and limits

- Endpoints (admin Firebase ID token required, verified + `admin: true` claim):
  - `POST /api/ai/draft-reply` → `{ draft, provider }`
  - `POST /api/ai/transcribe` → `{ transcript, provider }` (audio ≤ 8 MB
    decoded; used by the desktop WebView2 and non-WebSpeech fallback)
- Provider reliability: each provider request has a 30 s timeout (45 s for
  audio transcription). `TimeoutError`/network timeout and HTTP `503`
  responses are retried up to 3 times with 1 s / 2 s / 4 s backoff. If the
  primary still fails, the other configured provider is tried automatically
  (Gemini → Groq by default; Groq → Gemini when `AI_PROVIDER=groq`). If all
  configured providers fail, the route returns `502` with a generic message
  and logs only task/provider/status/code plus retry metadata. `/api/health`
  reports `features.aiProviderRetries: true`.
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
- [ ] `/api/gmail-webhook` returns 401 with no auth, a wrong `X-Webhook-Token`,
      `?token=`, or an invalid OIDC bearer; a valid `X-Webhook-Token` or
      Google-signed Pub/Sub OIDC bearer (`aud`/`email` matching Render) returns
      200 for an empty payload, a real test reply is stored, and Render logs
      show only ids/status/reason codes.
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
