# CFR Admin updater and daily sync setup

## Daily Gmail reconciliation (GitHub Actions)

The workflow `.github/workflows/daily-gmail-reconciliation.yml` runs once a day at 11:15 UTC (6:15 AM Toronto in winter). It calls `POST /api/sync-missed-emails` with a scoped secret.

1. In Render for `cfr-backend-1`, add environment variable `SYNC_MISSED_EMAILS_SECRET` with a long random value.
2. In GitHub repository settings → Secrets and variables → Actions, add repository secret `SYNC_MISSED_EMAILS_SECRET` with the same value.
3. Optional: add repository variable `CFR_BACKEND_URL` if the backend URL changes. It defaults to `https://cfr-backend-1.onrender.com`.
4. Run the workflow once with **Actions → Daily Gmail Reconciliation → Run workflow**. Check the job summary for scanned / found / created / skipped / failed counts.

The manual **Settings → Sync missed emails** button still works with the signed-in admin session. If `SYNC_MISSED_EMAILS_SECRET` is not set, only signed-in admins can run the endpoint.

## Tauri desktop updater

The app uses `tauri-plugin-updater` with GitHub Releases and `tauri-plugin-single-instance`.

- Public key is in `admin-dashboard/src-tauri/tauri.conf.json` under `plugins.updater.pubkey`.
- Private key is on this machine at `/home/sohel_fitter/.config/cfr-admin-updater.key` (keep it secret; never commit it).
- Update manifest URL: `https://github.com/sohelfitter07/sohelfitter07/releases/latest/download/latest.json`.

### Publish a new desktop version

1. Raise `version` in `admin-dashboard/package.json`, `admin-dashboard/src-tauri/Cargo.toml`, and `admin-dashboard/src-tauri/tauri.conf.json`. Keep all three equal.
2. Build and sign from `admin-dashboard`:

   ```bash
   TAURI_SIGNING_PRIVATE_KEY=/home/sohel_fitter/.config/cfr-admin-updater.key \
   npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc
   ```

   The build writes the NSIS installer and its `.sig` file under `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`.

3. Create `latest.json` using the signature text from the `.sig` file:

   ```json
   {
     "version": "0.1.0",
     "notes": "Describe what changed.",
     "pub_date": "2026-12-24T00:00:00Z",
     "platforms": {
       "windows-x86_64": {
         "signature": "<contents of CFR Admin_<version>_x64-setup.exe.sig>",
         "url": "https://github.com/sohelfitter07/sohelfitter07/releases/download/v<version>/CFR.Admin_<version>_x64-setup.exe"
       }
     }
   }
   ```

4. Create a GitHub Release in `sohelfitter07/sohelfitter07` tagged `v<version>` and upload:
   - `CFR Admin_<version>_x64-setup.exe`
   - `CFR Admin_<version>_x64-setup.exe.sig`
   - `latest.json`

   `latest.json` must point at the uploaded installer URL and contain the signature from the `.sig` file. GitHub replaces spaces in uploaded asset names with dots, so check the final download URL in the release page.
5. Installed desktops check **Settings → Desktop app update → Check for updates**, download, install, and relaunch.

Keep the private key backed up. If it is lost, existing installs cannot verify new updates and users must reinstall manually.
