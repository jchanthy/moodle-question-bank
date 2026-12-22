-- =====================================================================
-- Baseline Schema Migration for Local / Fresh Supabase Environments
-- Creates core tables, indexes, base RLS policies, and storage buckets
-- required before subsequent incremental migrations (20260924..present).
-- Safe to run on fresh databases (uses IF NOT EXISTS everywhere).
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Profiles
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name TEXT,
  email TEXT,
  bio TEXT,
  department TEXT,
  phone TEXT,
  specialization TEXT[] NOT NULL DEFAULT '{}'::text[],
  is_public BOOLEAN NOT NULL DEFAULT true,
  avatar_url TEXT,
  avatar_scale NUMERIC NOT NULL DEFAULT 1,
  avatar_pos_x NUMERIC NOT NULL DEFAULT 50,
  avatar_pos_y NUMERIC NOT NULL DEFAULT 50,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. User Roles
CREATE TABLE IF NOT EXISTS public.user_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE UNIQUE,
  role TEXT NOT NULL DEFAULT 'teacher',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Question Categories (Hierarchical)
CREATE TABLE IF NOT EXISTS public.question_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  description TEXT,
  parent_id UUID NULL REFERENCES public.question_categories(id) ON DELETE SET NULL,
  sort_order INT NOT NULL DEFAULT 0,
  is_global BOOLEAN NOT NULL DEFAULT false,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_question_categories_parent ON public.question_categories(parent_id);
CREATE INDEX IF NOT EXISTS idx_question_categories_created_by ON public.question_categories(created_by);

-- 4. Questions
CREATE TABLE IF NOT EXISTS public.questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  question_text TEXT NOT NULL,
  general_feedback TEXT,
  default_grade NUMERIC NOT NULL DEFAULT 1,
  penalty NUMERIC NOT NULL DEFAULT 0.3333333,
  qtype TEXT NOT NULL DEFAULT 'multichoice',
  status TEXT NOT NULL DEFAULT 'draft',
  version INT NOT NULL DEFAULT 1,
  parent_id UUID NULL REFERENCES public.questions(id) ON DELETE SET NULL,
  category_id UUID NULL REFERENCES public.question_categories(id) ON DELETE SET NULL,
  id_number TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_questions_category ON public.questions(category_id);
CREATE INDEX IF NOT EXISTS idx_questions_created_by ON public.questions(created_by);
CREATE INDEX IF NOT EXISTS idx_questions_parent ON public.questions(parent_id);
CREATE INDEX IF NOT EXISTS idx_questions_deleted_at ON public.questions(deleted_at);

-- 5. Answers
CREATE TABLE IF NOT EXISTS public.answers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id UUID NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  answer_text TEXT NOT NULL,
  fraction NUMERIC NOT NULL DEFAULT 0,
  feedback TEXT,
  x NUMERIC,
  y NUMERIC,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_answers_question ON public.answers(question_id);

-- 6. Assignments (Peer Reviews)
CREATE TABLE IF NOT EXISTS public.assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id UUID NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  assigned_to_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  assigned_by_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_assignments_question ON public.assignments(question_id);
CREATE INDEX IF NOT EXISTS idx_assignments_assignee ON public.assignments(assigned_to_id);

-- 7. Notifications
CREATE TABLE IF NOT EXISTS public.notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT false,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user ON public.notifications(user_id, is_read);

-- 8. Tags & Question Tags
CREATE TABLE IF NOT EXISTS public.tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.question_tags (
  question_id UUID NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  tag_id UUID NOT NULL REFERENCES public.tags(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (question_id, tag_id)
);

-- 9. Enable RLS on all core tables
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_tags ENABLE ROW LEVEL SECURITY;

-- 10. Base RLS Policies (Hardened further by subsequent migrations)
DROP POLICY IF EXISTS "authenticated_read_profiles" ON public.profiles;
CREATE POLICY "authenticated_read_profiles" ON public.profiles
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "users_upsert_own_profile" ON public.profiles;
CREATE POLICY "users_upsert_own_profile" ON public.profiles
  FOR ALL TO authenticated
  USING (id = (SELECT auth.uid()))
  WITH CHECK (id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "authenticated_read_user_roles" ON public.user_roles;
CREATE POLICY "authenticated_read_user_roles" ON public.user_roles
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_read_categories" ON public.question_categories;
CREATE POLICY "authenticated_read_categories" ON public.question_categories
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_write_categories" ON public.question_categories;
CREATE POLICY "authenticated_write_categories" ON public.question_categories
  FOR ALL TO authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "authenticated_select_questions" ON public.questions;
CREATE POLICY "authenticated_select_questions" ON public.questions
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_insert_questions" ON public.questions;
CREATE POLICY "authenticated_insert_questions" ON public.questions
  FOR INSERT TO authenticated
  WITH CHECK (created_by = (SELECT auth.uid()));

DROP POLICY IF EXISTS "authenticated_delete_questions" ON public.questions;
CREATE POLICY "authenticated_delete_questions" ON public.questions
  FOR DELETE TO authenticated
  USING (created_by = (SELECT auth.uid()));

DROP POLICY IF EXISTS "authenticated_select_answers" ON public.answers;
CREATE POLICY "authenticated_select_answers" ON public.answers
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "authenticated_manage_notifications" ON public.notifications;
CREATE POLICY "authenticated_manage_notifications" ON public.notifications
  FOR ALL TO authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "authenticated_manage_tags" ON public.tags;
CREATE POLICY "authenticated_manage_tags" ON public.tags
  FOR ALL TO authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "authenticated_manage_question_tags" ON public.question_tags;
CREATE POLICY "authenticated_manage_question_tags" ON public.question_tags
  FOR ALL TO authenticated
  USING (true)
  WITH CHECK (true);

-- 11. Storage Buckets for Avatars & Question Images
INSERT INTO storage.buckets (id, name, public)
VALUES
  ('avatars', 'avatars', true),
  ('question-images', 'question-images', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "public_read_media_buckets" ON storage.objects;
CREATE POLICY "public_read_media_buckets" ON storage.objects
  FOR SELECT TO public
  USING (bucket_id IN ('avatars', 'question-images'));

DROP POLICY IF EXISTS "authenticated_write_media_buckets" ON storage.objects;
CREATE POLICY "authenticated_write_media_buckets" ON storage.objects
  FOR ALL TO authenticated
  USING (bucket_id IN ('avatars', 'question-images'))
  WITH CHECK (bucket_id IN ('avatars', 'question-images'));
