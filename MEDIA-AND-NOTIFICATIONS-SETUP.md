# Media Uploads & Push Notifications — Setup and Runbook

This document covers the appointment **Photos / Media** workflow, the **Social
Queue**, the offline upload queue, and **web/desktop push notifications** for
new website leads and customer replies. It lists the exact Firebase Console,
Vercel, Render, and desktop steps needed to turn the features on and keep them
secure.

## What was added

- **Photos / Media** section in the appointment edit modal and a **Media**
  action on every appointment row/card:
  - Camera capture, photo/video gallery picker, and short video picker.
  - On-device photo compression (Canvas JPEG, long edge ≤ 1920 px, quality
    floor 0.75, tries to land ≤ 400 KB) before anything is queued.
  - Videos are validated at ≤ 60 s and ≤ 50 MB and uploaded as-is with an
    explicit warning (browsers cannot transcode video).
  - Files go to Firebase Storage under `appointments/{appointmentId}/...`.
  - Metadata is stored on the appointment document in `media` (plus
    appointment-level `socialReady`, `socialReadyAt`, and `socialPosted` for
    Facebook / Google Business / Instagram).
  - Legacy `photos` URL arrays are merged into `media` on the next
    read/write and the old `photos` field is removed.
- **Offline queue** (IndexedDB database `cfr-media-queue`, store `items`):
  - Status labels: “Queued offline (X items)”, “Waiting for connection...”,
    “Uploading...”, “Synced”.
  - Flushes on `online`, app visibility/focus, startup, and retry backoff.
  - An item is deleted only after **both** the Storage upload and the
    Firestore metadata write are acknowledged.
  - The Storage path/download URL is persisted before the Firestore write, so
    a metadata retry does not re-upload the file. Media ids are deterministic,
    so the Firestore transaction is idempotent.
- **Social workflow**:
  - Tag each item Before / After / Reel / General, add a caption, and mark
    items (or all items) social ready.
  - Privacy reminder: avoid customer faces and house numbers.
  - **Social Queue** tab lists completed or scheduled-confirmed appointments
    with at least one social-ready media item.
  - **Share social-ready** uses the Web Share API with files where supported;
    otherwise downloads the files.
  - **Download all media** downloads every file for the appointment.
  - **Copy suggested caption** builds a caption from equipment, issue, and
    city/area (never the customer name or house number).
  - Posted checkboxes track Facebook / Google Business / Instagram.
- **Notifications**:
  - Backend sends FCM pushes (new lead + customer reply) to active tokens in
    Firestore `admin_devices`.
  - Mobile PWA / browser: Firebase Cloud Messaging for Web through the
    existing Serwist service worker (`/sw.js`). One-time “Enable
    Notifications” prompt; tokens refresh on visibility/online.
  - Desktop (Tauri): native Windows toast via `@tauri-apps/plugin-notification`
    plus a Firestore watcher for new leads/replies; clicking focuses the app
    and opens that appointment. The app now minimizes/closes to the tray so
    alerts keep arriving.
  - Deep link format: `/appointments/?appointment={appointmentId}`.

---

## Manual setup still required

The following cannot be done from the repository and must be completed in the
Firebase / Google Cloud Console (and then redeployed):

1. **Enable Cloud Storage for Firebase** for project `cfr-tracker` and create
   the default bucket `cfr-tracker.firebasestorage.app`.
2. **Generate a Web Push (VAPID) key pair** under Cloud Messaging and set
   `NEXT_PUBLIC_FIREBASE_VAPID_KEY` in Vercel Production + `.env.local`.
3. **Deploy the backend to Render** (or push the root repo so Render
   auto-deploys) and set its environment variables — see
   `SECURITY-AND-AI-REPLY-SETUP.md` for the current table (`GMAIL_PUSH_AUDIENCE`,
   `GMAIL_PUSH_SERVICE_ACCOUNT`, `GMAIL_WEBHOOK_TOKEN`, `CFR_FORM_KEY`, AI keys,
   and removing the obsolete `API_KEY` / `EMAIL_API_KEY`).
4. **Rotate the exposed Firebase service-account key** in Google Cloud IAM and
   update Render. The old Vercel deployments that served the leaked file have
   already been deleted and the current deployment returns 404 (see
   “Security: exposed service account key” below).
5. **Set `GMAIL_PUSH_AUDIENCE`, `GMAIL_PUSH_SERVICE_ACCOUNT`, optional
   `GMAIL_WEBHOOK_TOKEN`, and `GEMINI_API_KEY`** in Render
   (`SECURITY-AND-AI-REPLY-SETUP.md` sections 1, 4, 5), and enable OIDC
   authentication on the Google Pub/Sub push subscription. The Gmail webhook
   fails closed (401) unless either a valid Google Pub/Sub OIDC bearer token or
   the `X-Webhook-Token` fallback header is presented; AI routes return 503
   until a Gemini (or optional Groq) key is configured.

---

### Current status (last checked 2026-12-22)

- PWA production is deployed from `admin-dashboard` commit `5c2bfe4`
  (`https://admin-dashboard-chi-beryl-35.vercel.app`; `/serviceAccountKey.json`
  returns 404). The build keeps `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` as
  `cfr-tracker.firebasestorage.app`, with the Geoapify and VAPID public keys
  inlined into the client bundles. No AI provider keys or shared admin API key
  are present in the exported client.
- Address autocomplete uses Geoapify (`NEXT_PUBLIC_GEOAPIFY_API_KEY`, set in
  Vercel Production and `.env.local`); Google Places API (New) is no longer
  used. Appointment and invoice address fields share the same component.
- `NEXT_PUBLIC_FIREBASE_VAPID_KEY` is set in Vercel Production and
  `admin-dashboard/.env.local`, and the current PWA deployment + desktop
  installer were rebuilt with it embedded. Cloud Messaging API (V1) must still
  be enabled in Google Cloud / Firebase Console for `getToken` to succeed.
- Firebase Storage default bucket is not created yet;
  `firebasestorage.googleapis.com` is disabled, and the local service account
  only has read/update permissions (`firebase.projects.get/update`,
  `storage.buckets.*`, `resourcemanager.projects.get`) — it does **not** have
  `serviceusage.services.enable`, `resourcemanager.projects.setIamPolicy`, or
  `iam.serviceAccountKeys.*`.
- Render backend runs the 2026-12-22 security + AI code from the latest root
  `origin/main` commit. Shared `X-API-KEY` admin auth, `/api/send-sms`, and
  `/api/log` are removed; `/api/gmail-webhook` accepts Google Pub/Sub OIDC
  bearer tokens (verified against Google's OAuth certs; requires
  `GMAIL_PUSH_AUDIENCE` + `GMAIL_PUSH_SERVICE_ACCOUNT`) or the manual
  `X-Webhook-Token` fallback; `/api/ai/draft-reply` and `/api/ai/transcribe`
  require Firebase admin ID tokens. Render env changes are listed in
  `SECURITY-AND-AI-REPLY-SETUP.md`.
- The rebuilt Windows installer (3,777,726 bytes, SHA-256
  `d9ac26b8206e5e56b0d0238ce17b682743afa1854b5e1296c86f688ecaed7e6a`) is on
  the Windows Desktop. It uses Firebase ID tokens (no hardcoded shared key),
  has a restrictive CSP with no release devtools, and embeds the current
  frontend build. The previous installer on the Desktop contained the old
  shared API key and must not be redistributed.

---

## 1. Firebase Console — enable Cloud Storage

Storage was never provisioned for this project (`firebasestorage.googleapis.com`
returned `SERVICE_DISABLED` and no GCS buckets existed when last checked).

1. Open the [Firebase Console](https://console.firebase.google.com/) →
   project **cfr-tracker** → **Build → Storage**.
2. Click **Get started**. Choose **Start in production mode** (rules are
   deployed below).
3. Pick a bucket location. **`nam5` (US multi-region)** matches the existing
   Firestore database location, which keeps latency low. This cannot be changed
   later.
4. Confirm the default bucket name is **`cfr-tracker.firebasestorage.app`**.
   (Older projects use `.appspot.com`; the stale value
   `cfr-tracker.appspot.com` must not be used.)
5. Open the **Rules** tab, paste the rules below, and click **Publish**.

```rules
rules_version = '2';

// Canadian Fitness Repair — Firebase Storage security rules
//
// Default deny. Only signed-in admins (custom claim `admin == true`) may read,
// upload, replace, or delete appointment media under
// `appointments/{appointmentId}/...`. Uploads are capped at 55 MB and must be
// images or videos (the app compresses photos and limits videos to 50 MB).

service firebase.storage {
  match /b/{bucket}/o {
    function isAdmin() {
      return request.auth != null
        && request.auth.token.admin == true;
    }

    match /appointments/{appointmentId}/{fileName} {
      allow read, delete: if isAdmin();

      allow create, update: if isAdmin()
        && request.resource.size > 0
        && request.resource.size < 55 * 1024 * 1024
        && (
          request.resource.contentType.matches('image/.*')
          || request.resource.contentType.matches('video/.*')
        );
    }

    // Deny everything else by default.
    match /{allPaths=**} {
      allow read, write: if false;
    }
  }
}
```

The repository root also contains this file as `storage.rules`.

### Storage CORS (required for browser/WebView uploads & downloads)

Download URLs and resumable uploads from the PWA and the Tauri WebView need
CORS on the bucket. Create `cors.json`:

```json
[
  {
    "origin": [
      "https://admin-dashboard-chi-beryl-35.vercel.app",
      "http://localhost:3000",
      "http://tauri.localhost",
      "https://tauri.localhost",
      "tauri://localhost"
    ],
    "method": ["GET", "HEAD", "POST", "PUT", "DELETE"],
    "responseHeader": [
      "Content-Type",
      "Content-Range",
      "Content-Length",
      "ETag",
      "Authorization",
      "x-goog-resumable",
      "x-goog-upload-*"
    ],
    "maxAgeSeconds": 3600
  }
]
```

Apply it with one of:

```bash
gcloud storage buckets update gs://cfr-tracker.firebasestorage.app --cors-file=cors.json
# or
gsutil cors set cors.json gs://cfr-tracker.firebasestorage.app
```

### Point the apps at the new bucket

Set this in `admin-dashboard/.env.local` **and** Vercel → Project
`cfr14/admin-dashboard` → Settings → Environment Variables (Production):

```text
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=cfr-tracker.firebasestorage.app
```

Then rebuild/redeploy the PWA and the desktop app (Next.js inlines
`NEXT_PUBLIC_*` vars at build time).

---

## 2. Firebase Console — Cloud Messaging & VAPID key

1. Open [Google Cloud Console → APIs & Services](https://console.cloud.google.com/apis/library)
   for project **cfr-tracker** and make sure **Firebase Cloud Messaging API
   (V1)** is enabled (`fcm.googleapis.com`). The Firebase Console → Project
   settings → **Cloud Messaging** page shows a “Firebase Cloud Messaging API
   (V1)” status card with an Enable button if it is off.
2. In Firebase Console → **Project settings → Cloud Messaging → Web Push
   certificates (Web configuration)**, click **Generate key pair**.
3. Copy the public key (starts with `B...`) and set it as:

```text
NEXT_PUBLIC_FIREBASE_VAPID_KEY=<generated public key>
```

   in `admin-dashboard/.env.local` and in Vercel → Environment Variables
   (Production; add Preview too if you use preview deployments).
4. Redeploy the PWA (`npm run build` locally and `vercel --prod`; or push to
   the Vercel-connected repo) and rebuild the desktop app.
5. The backend uses the existing Firebase Admin service account to send
   messages; it does **not** need the VAPID key.

The service worker at `/sw.js` (built from `app/sw.ts`) handles `push` and
`notificationclick` directly; no separate `firebase-messaging-sw.js` is needed.

---

## 3. Firestore rules

`firestore.rules` adds owner-scoped rules for the FCM device registry. This
release has already been deployed to project `cfr-tracker`; redeploy it if the
rules are ever changed (`firebase deploy --only firestore:rules` or paste the
full file in Firebase Console → Firestore → Rules → Publish):

```rules
match /admin_devices/{deviceId} {
  allow read, delete: if isAdmin()
    && resource.data.uid == request.auth.uid;

  allow create: if isAdmin()
    && request.resource.data.uid == request.auth.uid
    && request.resource.data.active == true;

  allow update: if isAdmin()
    && resource.data.uid == request.auth.uid
    && request.resource.data.uid == request.auth.uid;
}
```

Device document model: collection `admin_devices`, document id
`${uid}_${browserDeviceId}`, fields `uid`, `email`, `fcmToken`, `platform`,
`userAgent`, `active`, `createdAt`, `updatedAt`, `lastSeenAt`. Tokens are
written only for signed-in admins, refreshed on visibility/online, and marked
inactive on sign-out. The backend reads all active tokens, skips or deactivates
devices whose owner is no longer an admin or whose last check-in is older than
60 days, and deletes tokens FCM reports as unregistered/invalid.

---

## 4. Vercel (PWA)

Project: `cfr14/admin-dashboard` → `https://admin-dashboard-chi-beryl-35.vercel.app`

Required Production environment variables:

| Variable | Value / purpose |
| --- | --- |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | Existing web app config |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | Existing web app config |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | `cfr-tracker` |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | Existing web app config |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | **`cfr-tracker.firebasestorage.app`** (updated) |
| `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID` | Existing sender id (optional) |
| `NEXT_PUBLIC_FIREBASE_VAPID_KEY` | **New public key from Cloud Messaging** |
| `NEXT_PUBLIC_GEOAPIFY_API_KEY` | Geoapify Address Autocomplete key (optional; manual entry works without it; keep this Vercel Production env var and in `.env.local` for desktop builds) |
| `NEXT_PUBLIC_GOOGLE_CLIENT_ID` / `NEXT_PUBLIC_GOOGLE_CLIENT_SECRET` | Only needed for desktop Gmail OAuth builds |

Deploy: `cd admin-dashboard && npm run build && npx vercel --prod --yes`
(or connect the repository). Verify:

- `https://admin-dashboard-chi-beryl-35.vercel.app/serviceAccountKey.json`
  returns **404**.
- `https://admin-dashboard-chi-beryl-35.vercel.app/sw.js` is served and
  contains the `cfr-notification` push handler.

---

## 5. Render backend

Service: `cfr-backend-1` → `https://cfr-backend-1.onrender.com` (root repo
`sohelfitter07/sohelfitter07`, `backend/server.js`).

Environment variables (Render → service → Environment) — see
`SECURITY-AND-AI-REPLY-SETUP.md` for the full table and rotation order:

| Variable | Value / purpose |
| --- | --- |
| `ADMIN_APP_URL` | `https://admin-dashboard-chi-beryl-35.vercel.app` (used for push deep links + icons) |
| `DISABLE_ADMIN_PUSH` | Leave unset or `false`. Set `true` only to mute pushes in an emergency. |
| `CFR_FORM_KEY` | Existing website form key, sent as `X-Form-Key` |
| `GMAIL_PUSH_AUDIENCE` | Exact expected `aud` claim for Google Pub/Sub OIDC push tokens: `https://cfr-backend-1.onrender.com/api/gmail-webhook` (must match the subscription's audience) |
| `GMAIL_PUSH_SERVICE_ACCOUNT` | Push-auth service-account email expected in the OIDC `email` claim, e.g. `cfr-gmail-push@<PROJECT_ID>.iam.gserviceaccount.com` |
| `GMAIL_WEBHOOK_TOKEN` | Optional manual-testing fallback header `X-Webhook-Token`; `/api/gmail-webhook` fails closed (401) when neither OIDC nor fallback is valid, and always rejects query-string tokens and bad OIDC tokens |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | New service-account JSON after rotation (or `FIREBASE_PROJECT_ID` + `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY`) |
| Gmail OAuth variables | Existing `EMAIL_USER`, `GMAIL_SENDER_NAME`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` used by `backend/services/gmailService.js` |
| `GEMINI_API_KEY` | Free Google AI Studio key (server-only); required for AI drafting/transcription unless `GROQ_API_KEY` is set |
| `AI_PROVIDER`, `GEMINI_MODEL`, `GROQ_API_KEY`, `GROQ_MODEL`, `GROQ_TRANSCRIBE_MODEL` | Optional AI tuning / fallback; provider calls time out at 30 s (45 s audio), retry 1 s / 2 s / 4 s on timeouts or 503, then automatically fall back to the other configured provider (see `SECURITY-AND-AI-REPLY-SETUP.md`) |

Remove the obsolete `API_KEY` / `EMAIL_API_KEY` variables after the new backend,
PWA, and desktop installer are live.

Deploy the root repo to Render (auto-deploy on push to `main`, or Render
dashboard → Manual Deploy → Deploy latest commit). Verify:

```bash
curl -s https://cfr-backend-1.onrender.com/api/health
```

`POST /api/test-push` accepts **only** a Firebase admin ID token
(`Authorization: Bearer <token>`); the shared `X-API-KEY` fallback was removed.
From a signed-in admin session in the app's browser devtools you can copy the
fresh ID token (`await firebase.auth().currentUser.getIdToken()` in the app
context) or simply use the app's test action:

```bash
curl -s -X POST https://cfr-backend-1.onrender.com/api/test-push \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ADMIN_ID_TOKEN" \
  -d '{"title":"Test notification","body":"Push is working.","appointmentId":""}'
```

Expected: `{"success":true,"devices":<n>,"sent":<n>,"failed":0,"skipped":false}`.
Push triggers:

- `POST /api/quote-request` → new website lead after the appointment is
  created (title “New quote request” or “New contact request”).
- `POST /api/gmail-webhook` → matched customer reply stored in the
  appointment's communication history (title “Customer replied to quote”).
- `POST /api/sync-missed-emails` → newly created lead from missed-email sync.

---

## 6. Security: exposed service-account key

The file `serviceAccountKey.json` was accidentally present in
`admin-dashboard/public/` and `out/` and was publicly served at
`https://admin-dashboard-chi-beryl-35.vercel.app/serviceAccountKey.json`
(key id `539737dc401769c642e78b1d3bf97ed6495622e5`, service account
`firebase-adminsdk-fbsvc@cfr-tracker.iam.gserviceaccount.com`).

Status and remaining steps:

1. **Done:** the file was removed from `public/` and `out/`, `.vercelignore`
   ignores `serviceAccountKey.json` and `*.Zone.Identifier`, and the current
   production deployment
   (`dpl_4KumkeJ7UqJryY8jTWmCKPNANv1C` →
   `https://admin-dashboard-chi-beryl-35.vercel.app`) returns **404** for
   `/serviceAccountKey.json` and `/public/serviceAccountKey.json`.
2. **Done:** all 23 old Vercel deployments built while the file existed were
   removed; only the current production deployment remains. The modern CLI
   syntax is `vercel remove <deployment-id> --confirm-name <deployment-id> --safe`.
   Check with `vercel ls` if older deployments are ever restored or recreated.
3. **Still required — rotate the key** in Google Cloud Console → IAM & Admin →
   Service Accounts → `firebase-adminsdk-fbsvc@cfr-tracker.iam.gserviceaccount.com`
   → Keys → create a replacement key first, then delete key
   `539737dc401769c642e78b1d3bf97ed6495622e5`. The current service account does
   not have `iam.serviceAccountKeys.*` or `serviceusage.services.enable`
   permissions, so this cannot be done from the local key.
4. **Still required:** update Render's `FIREBASE_SERVICE_ACCOUNT_JSON` /
   `FIREBASE_*` variables with the new key, redeploy Render, and confirm the
   old key can no longer obtain an OAuth token.
5. Keep the local working copy `admin-dashboard/serviceAccountKey.json`
   out of Git (root `.gitignore` already ignores it). Replace it with the
   new key, or delete it from machines that do not need admin scripts.

---

## 7. Phone and desktop refresh / reinstall

### Phone (PWA)

1. Open the PWA from the home screen (or
   `https://admin-dashboard-chi-beryl-35.vercel.app` in the browser).
2. Refresh/reopen once or twice so the new service worker takes control
   (`skipWaiting` + `clientsClaim`). If it still shows old code, close all
   tabs, reopen, or clear site data and reinstall.
3. **iPhone**: web push requires iOS 16.4+ and the app added to the Home
   Screen (Safari → Share → Add to Home Screen). Open the installed icon,
   sign in, and tap **Enable Notifications** in the prompt (or Settings →
   Notifications). The Settings page also shows the Home Screen reminder.
4. **Android/Chrome**: open the installed PWA, sign in, tap **Enable
   Notifications** when prompted (must be a user tap).

### Desktop (Windows Tauri app)

1. Install the rebuilt `CFR Admin_0.1.0_x64-setup.exe` over the existing
   install (the installer on the Desktop is updated).
2. Launch **CFR Admin**, sign in, open **Settings** and click **Enable
   Notifications** (or accept the one-time prompt).
3. Keep the app running; closing/minimizing hides it to the system tray so
   the Firestore watcher stays active. Left-click the tray icon to reopen.
   Use the tray menu → **Quit** to exit completely.
4. Windows Focus Assist / notification settings must allow CFR Admin toasts.

---

## 8. Manual verification checklist

- [ ] Upload a large photo from the gallery: observe a JPEG ≤ 1920 px long
      edge and roughly ≤ 400 KB; appears in the appointment and Storage.
- [ ] Upload a video > 60 s or > 50 MB: rejected with a clear message; a
      short video uploads with any warning shown.
- [ ] Go offline, add a photo: status shows “Queued offline (1 item)”, survives
      reload; reconnect → “Uploading...” → “Synced” and metadata appears.
- [ ] Mark an item Social Ready with tag/caption; **Social Queue** tab lists
      the completed/scheduled appointment.
- [ ] Suggested caption uses equipment, issue, and city only; no customer
      name or house number.
- [ ] On the phone: Share social-ready opens the system share sheet (or falls
      back to download); Download all media saves the files.
- [ ] Desktop: Download all media saves each file; Share falls back cleanly.
- [ ] Toggle posted checkboxes and confirm they persist after reload.
- [ ] Store a device in `admin_devices`, run `POST /api/test-push`, and
      confirm the notification appears; tapping opens the appointment.
- [ ] Submit a test website quote/contact lead: push arrives with customer
      name, equipment, and issue.
- [ ] Reply from a matched customer email: push arrives titled “Customer
      replied to quote”; tapping opens the appointment.
- [ ] AI drafting and voice tests: run the checklist in
      `SECURITY-AND-AI-REPLY-SETUP.md` section 7 (all presets, SMS drafts,
      browser + desktop voice, review-before-send, manual templates, partial
      payments, invoice numbering, legacy key rejection).
