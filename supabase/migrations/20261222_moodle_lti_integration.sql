-- =====================================================================
-- Migration: Moodle 5.0+ LTI 1.3 Platforms, Nonces & Question Bank Sync Logs
-- Date: 2026-12-22
-- =====================================================================

-- 1. Registered Moodle 5.0+ LTI 1.3 Platforms (Admin-managed)
CREATE TABLE IF NOT EXISTS public.lti_platforms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  deployment_id TEXT NULL,
  auth_login_url TEXT NOT NULL,
  jwks_url TEXT NOT NULL,
  moodle_base_url TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (issuer, client_id)
);

-- 2. Short-Lived LTI 1.3 OIDC State & Nonce Store (Replay Protection, Service-Role Only)
CREATE TABLE IF NOT EXISTS public.lti_nonces (
  state TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  platform_id UUID NOT NULL REFERENCES public.lti_platforms(id) ON DELETE CASCADE,
  target_link_uri TEXT NULL,
  consumed_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_lti_nonces_expires ON public.lti_nonces(expires_at);

-- 3. Immutable Audit Log for Moodle Question Bank Push / Pull Operations
CREATE TABLE IF NOT EXISTS public.moodle_sync_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  user_email TEXT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('push', 'pull')),
  moodle_course_id INT NOT NULL,
  moodle_cmid INT NOT NULL,
  moodle_category_id INT NOT NULL,
  moodle_category_name TEXT NULL,
  local_category_id UUID NULL REFERENCES public.question_categories(id) ON DELETE SET NULL,
  question_count INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('success', 'error')),
  error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_moodle_sync_logs_user ON public.moodle_sync_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_moodle_sync_logs_course ON public.moodle_sync_logs(moodle_course_id, created_at DESC);

-- 4. Enable RLS on all new tables
ALTER TABLE public.lti_platforms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lti_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moodle_sync_logs ENABLE ROW LEVEL SECURITY;

-- 5. RLS Policies (Following Supabase security best practices)
-- lti_platforms: Admins/Super Admins manage; no public/student access
DROP POLICY IF EXISTS "admins_manage_lti_platforms" ON public.lti_platforms;
CREATE POLICY "admins_manage_lti_platforms" ON public.lti_platforms
  FOR ALL TO authenticated
  USING (public.is_account_active() AND public.is_qa_admin())
  WITH CHECK (public.is_account_active() AND public.is_qa_admin());

-- lti_nonces: Service-role only (no authenticated/anon policies; RLS denies all client access)

-- moodle_sync_logs: Users can view their own sync history; Admins can view all; inserts via Edge Function (service role)
DROP POLICY IF EXISTS "users_read_own_moodle_sync_logs" ON public.moodle_sync_logs;
CREATE POLICY "users_read_own_moodle_sync_logs" ON public.moodle_sync_logs
  FOR SELECT TO authenticated
  USING (
    public.is_account_active()
    AND (public.is_qa_admin() OR user_id = (SELECT auth.uid()))
  );
