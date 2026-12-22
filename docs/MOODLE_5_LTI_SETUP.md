# Moodle 5.0+ LTI 1.3 & Question Bank Sync Setup Guide

This guide connects your **Moodle 5.0+** LMS to the **CADT IDG Question Bank** for:

1. **LTI 1.3 Single Sign-On (SSO)** — Teachers and admins launch this app directly from a Moodle course without re-entering credentials, with automatic role mapping and `course_id` context.
2. **1-Click Push to Moodle 5.0+ (`mod_qbank`)** — Push QA-approved (`Ready`) questions directly into any `mod_qbank` Question Bank category in Moodle 5.0+.
3. **1-Click Pull from Moodle 5.0+** — Import existing questions from a Moodle 5.0+ `mod_qbank` category into **Drafts** here for Khmer spell-checking and QA review.

---

## Architecture Overview

| Layer | File(s) | Purpose |
| :--- | :--- | :--- |
| **Moodle 5.0+ Plugin** | `moodle-plugin/local_qbank_sync.zip` | Exposes 4 Moodle 5.0+ REST functions (`list_qbanks`, `list_categories`, `import_xml`, `export_xml`) using `mod_qbank` (`CONTEXT_MODULE`) and `qformat_xml`. |
| **Supabase Schema** | `supabase/migrations/20261222_moodle_lti_integration.sql` | Adds `lti_platforms`, `lti_nonces`, and `moodle_sync_logs` with strict Row Level Security. |
| **Edge Functions** | `supabase/functions/lti-login`, `lti-launch`, `moodle-qbank-sync` | Handles LTI 1.3 OIDC login, JWKS JWT verification, session handoff, and authenticated Moodle REST proxy (`MOODLE_WS_TOKEN` stays server-side). |
| **Angular Frontend** | `/lti/callback`, `MoodleSyncDialogComponent`, `MoodleSyncService` | Completes LTI SSO, remembers active Moodle course context, and provides the Push/Pull modal in both **Teacher** and **Admin** dashboards. |

---

## Environment Promotion Map

| Stage | Moodle 5.0+ Server | Supabase Target | How to Run / Deploy |
| :--- | :--- | :--- | :--- |
| **Local Dev** | `http://10.5.5.212` | Local Docker Supabase (`http://127.0.0.1:55321`) | Copy `supabase/.env.local.example` → `supabase/.env.local`, set `MOODLE_WS_TOKEN`, run `npm run functions:serve`. *(Cloud Supabase cannot reach LAN IP `10.5.5.212`.)* |
| **Staging** | `https://ns15.idg.edu.kh` | Staging Supabase Cloud | Set `MOODLE_BASE_URL="https://ns15.idg.edu.kh"` + staging `MOODLE_WS_TOKEN` via `npx supabase secrets set`. |
| **Live (IT Release)** | `https://elearning.idg.edu.kh` | Production Supabase Cloud | IT installs `local_qbank_sync.zip` on `elearning.idg.edu.kh`; set `MOODLE_BASE_URL="https://elearning.idg.edu.kh"` + production `MOODLE_WS_TOKEN`. |

---

## Step 1: Install `local_qbank_sync` in Moodle 5.0+

1. Log in to Moodle 5.0+ as a **Site Administrator**.
2. Go to **Site administration → Plugins → Install plugins**.
3. Upload `moodle-plugin/local_qbank_sync.zip` and complete the database upgrade prompt.

---

## Step 2: Enable Web Services & Generate `MOODLE_WS_TOKEN`

1. Go to **Site administration → Server → Web services → Overview**:
   - **Enable web services** → Save.
   - **Enable protocols** → Enable **REST protocol**.
2. Create (or choose) a dedicated Moodle service account (e.g. `qbank_sync_bot`) with a role that has:
   - `webservice/rest:use`
   - `moodle/question:add`, `moodle/question:viewall`, `moodle/question:editall`, `moodle/question:managecategory`
   - `moodle/course:view`
3. Go to **Site administration → Server → Web services → External services**:
   - Locate **IDG Question Bank Sync** (`idg_qbank_sync`).
   - Click **Authorised users** and add your service user.
4. Go to **Site administration → Server → Web services → Manage tokens**:
   - Click **Create token**, select your service user and **IDG Question Bank Sync**.
   - Copy the generated token — this is your `MOODLE_WS_TOKEN`.

---

## Step 3: Deploy Supabase Migration & Edge Functions

Apply the database migration and deploy the 3 Edge Functions to your Supabase project:

```bash
# 1. Push schema migration
npx supabase db push

# 2. Set Edge Function secrets (never expose MOODLE_WS_TOKEN in Angular!)
npx supabase secrets set \
  MOODLE_BASE_URL="https://moodle.your-domain.edu.kh" \
  MOODLE_WS_TOKEN="YOUR_GENERATED_MOODLE_REST_TOKEN" \
  APP_BASE_URL="https://your-question-bank.vercel.app"

# 3. Deploy Edge Functions
# lti-login and lti-launch are called by Moodle's browser redirect (no Supabase JWT yet)
npx supabase functions deploy lti-login --no-verify-jwt
npx supabase functions deploy lti-launch --no-verify-jwt
# moodle-qbank-sync requires a signed-in Supabase user JWT
npx supabase functions deploy moodle-qbank-sync
```

> **Note on local testing:** Locally, `npx supabase db reset --yes` applies `20261222_moodle_lti_integration.sql` automatically on your local Docker Postgres (`127.0.0.1:55321`).

---

## Step 4: Register the External Tool (LTI 1.3) in Moodle 5.0+

1. In Moodle 5.0+, go to **Site administration → Plugins → Activity modules → External tool → Manage tools**.
2. Click **configure a tool manually** and enter:
   - **Tool name**: `CADT Question Bank`
   - **Tool URL**: `https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/lti-launch`
   - **LTI version**: `LTI 1.3`
   - **Public key type**: `RSA key` (or leave default if only using OIDC SSO launch)
   - **Initiate login URL**: `https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/lti-login`
   - **Redirection URI(s)**: `https://<YOUR_PROJECT_REF>.supabase.co/functions/v1/lti-launch`
   - **Default launch container**: `New window` (recommended for full-screen editing and cookie reliability)
   - **Privacy**:
     - Share launcher's name with tool: **Always**
     - Share launcher's email with tool: **Always**
3. Save the tool, then click the **Tool configuration details** (magnifying glass) icon on the newly created card and copy:
   - **Platform ID** (`issuer`)
   - **Client ID** (`client_id`)
   - **Deployment ID** (`deployment_id`)
   - **Authentication request URL** (`auth_login_url`)
   - **Public keyset URL** (`jwks_url`)

4. Register that Moodle platform inside Supabase (`public.lti_platforms`) via SQL Editor:

```sql
INSERT INTO public.lti_platforms (
  name,
  issuer,
  client_id,
  deployment_id,
  auth_login_url,
  jwks_url,
  moodle_base_url,
  is_active
) VALUES (
  'CADT Moodle 5.0 Production',
  'https://moodle.your-domain.edu.kh',
  'YOUR_CLIENT_ID',
  'YOUR_DEPLOYMENT_ID',
  'https://moodle.your-domain.edu.kh/mod/lti/auth.php',
  'https://moodle.your-domain.edu.kh/mod/lti/certs.php',
  'https://moodle.your-domain.edu.kh',
  true
);
```

---

## Step 5: Using the Integration

### Launching from Moodle 5.0+
- Add **CADT Question Bank** as an External Tool activity inside any Moodle 5.0+ course (or show it in the Activity Chooser).
- Clicking the activity launches LTI 1.3 SSO → creates/matches the user in Supabase with their Moodle role (`Instructor` → `teacher`, `Administrator` → `admin`) → redirects to `/teacher` or `/admin` with the Moodle **Course ID** pre-loaded.

### Pushing Ready Questions to Moodle 5.0+
1. Open the **Admin Dashboard (Ready tab)** or **Teacher Dashboard** and click **Moodle 5.0+**.
2. Confirm the **Moodle Course ID** (auto-filled when launched via LTI 1.3) and click **Load Banks**.
3. Select the target Moodle 5.0+ **`mod_qbank`** Question Bank activity and target **Category**.
4. Click **Push to Moodle**. Only `approved` (`Ready`) questions are allowed — this is enforced both in the UI and server-side in `moodle-qbank-sync`.

### Pulling Questions from Moodle 5.0+ into Drafts
1. In the same **Moodle 5.0+ Question Bank Sync** modal, switch to **↓ Pull from Moodle**.
2. Choose the Moodle Course, `mod_qbank` activity, source Moodle Category, and target local Category.
3. Click **Pull into Drafts**. Imported questions are created with `status = 'draft'` so they go through the normal QA & Khmer spell-check workflow before publishing.

---

## Security & Audit Trail

- **No secrets in browser**: `MOODLE_WS_TOKEN` and `SUPABASE_SERVICE_ROLE_KEY` live exclusively in Supabase Edge Function secrets.
- **Replay protection**: Every LTI 1.3 login stores a single-use `state` + `nonce` in `public.lti_nonces` with a 10-minute TTL.
- **QA gate**: `moodle-qbank-sync` re-verifies in Postgres that every pushed question has `status = 'approved'` and `deleted_at IS NULL`.
- **Audit logs**: Every push and pull records the user, direction, Moodle course/cmid/category, question count, and outcome in `public.moodle_sync_logs`.
