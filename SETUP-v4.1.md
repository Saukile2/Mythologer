# Mythologer v4.1

Deploy `index.html`, `sw.js`, `manifest.json` (unchanged) to GitHub Pages and `server.js` to Render.
No new npm packages. The database upgrades itself on first start (two new nullable columns, so nothing is lost and nothing needs migrating by hand).
Footer label is `v4.1`, service worker cache is `mythologer-static-v4-1`.

## What's new in 4.1

### 1. App-wide themes (Appearance)
- Open it from the 🎨 button in the header or **Appearance** in the user menu. It also works logged out (saved on that device).
- **Reading theme** (whole app): Deep Ink, Soft Slate, Warm Parchment, Crisp Paper.
- **The Lounge** has its own choice: *Same as the app*, or any of the four. The Lounge's quick 🎨 Theme tray offers the same choices.
- Saved on the member's account, so it follows them to every device. The saved look is applied before the page paints, so there is no dark flash on light themes.

### Why the themes can no longer fight each other
Before, a dark Lounge on a light app kept inheriting the app's dark text colour, so messages were nearly invisible. Now:
- Every theme defines **one complete set of colour tokens** (background, panels, text, muted, accent, borders, hover, bubbles, error/ok, and so on).
- The same sets are applied in two **separate scopes**: the page (`<html data-look>`) and the Lounge (`.lounge[data-look]`). Inside the Lounge, only the Lounge's own tokens apply.
- About 70 hard-coded colours in the stylesheet were converted to tokens (including the user menu, popovers, toasts, chips, status pills, scrollbars, and the pastel debate/theory tags).
- The chapter reader keeps its own separate Parchment/Day/Night switch, as before.
- Checked automatically: all **4 app themes x 5 Lounge options** (20 combinations) pass a text-contrast scan, and ten other pages were scanned in all four app themes.

### 2. Fixed: user menu overlapping the Lounge
The header now sits above everything, and the Lounge is its own isolated layer, so its buttons can't poke through the dropdown. The menu's text is also theme-aware (it was invisible on light themes).

### 3. Fixed: phone browser view hugging the screen edges
The logo/header had zero side padding on narrow screens. The browser view now has 18px side margins (14px on very small phones), more bottom space, and no sideways scroll. The installed-app (PWA) spacing is untouched: its rules still take priority.

### Also kept from 3.10
Email recovery (Gmail API, optional), whole-book reviews, and the Lounge icebreaker toggle all still work. Re-test results are unchanged. The Google setup steps and environment variables are the same as before (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GMAIL_SENDER`, `RECOVERY_ENC_KEY`, optional `GOOGLE_DRIVE_MIRROR=1`). Publish the Google consent screen ("In production") or the token expires after 7 days. Recovery stays off until those variables exist.

### Notes
- Members who picked a Lounge theme in 3.10 start on "Same as the app" again (the old column is ignored). This is a one-time reset, and it was needed so "follow the app" can be the default.
- I rebuilt the Appearance panel from your screenshots on top of the 3.10 files. If your own build has other changes I couldn't see in those pictures, send it and I'll diff and merge them in.

---

# Google setup for email recovery (optional)

Until you add the variables below, recovery stays **off** and the app says so. Nothing breaks.
Mail goes through the Gmail API over HTTPS, because Render's free tier blocks SMTP ports.

## Step A: Google Cloud project (about 10 minutes)
1. Go to https://console.cloud.google.com and create a project (e.g. "Mythologer").
2. **APIs & Services > Library**: enable **Gmail API**. Also enable **Google Drive API** only if you want the Drive mirror.
3. **APIs & Services > OAuth consent screen**: User type **External**, fill in the app name and your email, and add yourself as a **Test user**.
4. **Important:** finish by clicking **Publish app** ("In production"). In "Testing" mode Google expires the refresh token after 7 days and recovery emails silently stop.
5. **Credentials > Create credentials > OAuth client ID**, type **Web application**. Under *Authorized redirect URIs* add `https://developers.google.com/oauthplayground`. Copy the **Client ID** and **Client secret**.

## Step B: Get the refresh token (OAuth Playground)
1. Open https://developers.google.com/oauthplayground
2. Click the gear icon, tick **Use your own OAuth credentials**, and paste the Client ID and secret.
3. In Step 1, enter these scopes in the "Input your own scopes" box:
   - `https://www.googleapis.com/auth/gmail.send`
   - `https://www.googleapis.com/auth/drive.appdata` *(only if you want the Drive mirror)*
4. Click **Authorize APIs** and sign in with the Gmail account that will send the mail. Accept the "unverified" screen via Advanced > Continue.
5. Step 2: **Exchange authorization code for tokens**, and copy the **Refresh token**.

Use a dedicated Gmail (e.g. `mythologer.noreply@gmail.com`). Gmail allows about 500 sends per day, which is plenty here.

## Step C: Render environment variables
| Variable | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | from Step A |
| `GOOGLE_CLIENT_SECRET` | from Step A |
| `GOOGLE_REFRESH_TOKEN` | from Step B |
| `GMAIL_SENDER` | the Gmail address you authorized |
| `RECOVERY_ENC_KEY` | a long random string (24+ chars), e.g. from `openssl rand -hex 32`. **Save it somewhere safe**: if it's lost or changed, saved recovery emails can't be decrypted and members must re-add them. |
| `GOOGLE_DRIVE_MIRROR` | `1` to enable the encrypted Drive mirror (optional) |
| `APP_URL` | optional; defaults to `https://saukile2.github.io/Mythologer/` (link target in emails) |

Redeploy. The Render logs should show `Email recovery: ON via Gmail API`.

## How recovery behaves
- Profile > **Recovery email**: the member enters an email plus their current password and gets a confirmation link (60 minutes, single use). It only activates once the link is opened.
- Log in > **Forgot your password?**: always shows the same message, so nobody can learn which usernames exist. If the account has a confirmed email, it sends a reset link (random 256-bit token, only its hash is stored, 30 minutes, single use, 2-minute cooldown). A "your password was changed" notice follows, and old logins are signed out.
- Emails are stored AES-256-GCM encrypted. Passwords are only ever bcrypt hashes.
- The **admin account is excluded**: its password comes from `ADMIN_PASSWORD` on Render.
- **Drive mirror** (optional): an encrypted `mythologer-recovery.enc` is kept in the hidden app-data folder of the same Google account. A manual refresh is `POST /api/admin/recovery/mirror` with your admin token. There is no automatic restore yet.

## Quick checks
- Render logs show `Email recovery: ON`.
- Profile > Recovery email > your address > the email arrives.
- If sending fails, the logs show `Gmail send failed:` or `Google sign-in failed:` with Google's reason (usually the consent screen was left in Testing mode).
