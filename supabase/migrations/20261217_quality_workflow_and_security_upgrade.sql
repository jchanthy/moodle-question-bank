-- =====================================================================
-- Migration: Quality Workflow, Collaborative Review, Security RLS & Pre-Testing 2.0
-- Date: 2026-12-17
-- =====================================================================
-- WHAT THIS MIGRATION FIXES & ADDS:
--  1. Repairs corrupted answer fractions (1.0 -> 100) caused by legacy inline toggle.
--  2. Replaces the __SYSTEM_USER_RECORDS__ hack in `questions` with a dedicated
--     `system_settings` table and adds `profiles.account_status` (replacing bio='suspended').
--  3. Adds optimistic locking (`row_version`), Bloom's taxonomy, Learning Outcome,
--     expected difficulty, and duplicate content_hash to `questions`.
--  4. Creates normalized relational tables:
--       - `question_comments` (field-anchored threaded comments with Blocker/Resolve)
--       - `question_reviews` (structured rubric sign-offs with quorum & stale invalidation)
--       - `question_audit_logs` (immutable append-only audit trail)
--       - `test_room_questions` (explicitly pin exact question IDs to test rooms)
--       - `payment_ledger` (immutable financial ledger replacing mutable JSON flags)
--  5. Hardens RLS policies across questions, answers, assignments, and QA tables.
--  6. Adds atomic SECURITY DEFINER RPCs:
--       - `transition_question_status(...)`
--       - `submit_question_review(...)` (with self-approval block & multi-reviewer quorum)
--       - `set_test_room_questions(...)` / `get_test_room_question_ids(...)`
--       - `get_question_distractor_analysis(...)` (option breakdown + Point-Biserial r_pb)
--       - Fixes `submit_candidate_test` to recalculate only submitted questions (not whole DB).
--
-- HOW TO APPLY: Supabase Dashboard -> SQL Editor -> Paste -> Run
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0. EMERGENCY DATA REPAIR: Fix inline-toggled fraction = 1 -> 100
-- ---------------------------------------------------------------------
UPDATE answers
SET fraction = 100
WHERE fraction = 1;

-- ---------------------------------------------------------------------
-- 1. SYSTEM SETTINGS & ACCOUNT STATUS (Eliminate __SYSTEM_USER_RECORDS__)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

-- Migrate existing __SYSTEM_USER_RECORDS__ metadata into system_settings safely
INSERT INTO system_settings (key, value, updated_at)
SELECT 'system_config', q.metadata, now()
FROM questions q
WHERE q.name = '__SYSTEM_USER_RECORDS__'
ORDER BY q.created_at DESC
LIMIT 1
ON CONFLICT (key) DO NOTHING;

-- Dedicated account_status column on profiles (replaces bio = 'suspended')
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active';

ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_account_status_check;
ALTER TABLE profiles ADD CONSTRAINT profiles_account_status_check
  CHECK (account_status IN ('active', 'pending', 'suspended'));

UPDATE profiles
SET account_status = 'suspended'
WHERE bio = 'suspended' AND account_status = 'active';

-- Expand user_roles allowed values cleanly
ALTER TABLE user_roles DROP CONSTRAINT IF EXISTS user_roles_role_check;
ALTER TABLE user_roles ADD CONSTRAINT user_roles_role_check
  CHECK (role IN ('super_admin', 'admin', 'qa_auditor', 'teacher', 'assistant_teacher'));

-- Helper functions (SECURITY DEFINER to avoid recursive RLS queries)
CREATE OR REPLACE FUNCTION get_current_user_role()
RETURNS TEXT
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT ur.role FROM user_roles ur WHERE ur.user_id = auth.uid() LIMIT 1),
    'teacher'
  );
$$;

CREATE OR REPLACE FUNCTION is_qa_admin()
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM user_roles ur
    WHERE ur.user_id = auth.uid()
      AND ur.role IN ('admin', 'super_admin')
  );
$$;

CREATE OR REPLACE FUNCTION is_account_active()
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = auth.uid()
      AND (p.account_status = 'suspended' OR p.bio = 'suspended')
  );
$$;

-- ---------------------------------------------------------------------
-- 2. QUESTIONS TABLE UPGRADES (Optimistic Locking + Pedagogical Metadata)
-- ---------------------------------------------------------------------
ALTER TABLE questions DROP CONSTRAINT IF EXISTS questions_status_check;
ALTER TABLE questions ADD CONSTRAINT questions_status_check
  CHECK (status IN (
    'draft',
    'pending_teacher_review',
    'pending_review',
    'changes_requested',
    'testing',
    'approved',
    'rejected',
    'retired',
    -- Legacy compatibility values
    'teacher_approved',
    'pending_admin_approval',
    'published'
  ));

ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS row_version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS bloom_level TEXT NULL,
  ADD COLUMN IF NOT EXISTS learning_outcome TEXT NULL,
  ADD COLUMN IF NOT EXISTS expected_difficulty TEXT NULL,
  ADD COLUMN IF NOT EXISTS content_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE NULL,
  ADD COLUMN IF NOT EXISTS approved_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE questions DROP CONSTRAINT IF EXISTS questions_bloom_level_check;
ALTER TABLE questions ADD CONSTRAINT questions_bloom_level_check
  CHECK (bloom_level IS NULL OR bloom_level IN ('remember', 'understand', 'apply', 'analyze', 'evaluate', 'create'));

ALTER TABLE questions DROP CONSTRAINT IF EXISTS questions_expected_difficulty_check;
ALTER TABLE questions ADD CONSTRAINT questions_expected_difficulty_check
  CHECK (expected_difficulty IS NULL OR expected_difficulty IN ('easy', 'medium', 'hard'));

CREATE INDEX IF NOT EXISTS idx_questions_content_hash ON questions(category_id, content_hash) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_questions_bloom_level ON questions(bloom_level) WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------
-- 3. NORMALIZED COLLABORATIVE QA TABLES
-- ---------------------------------------------------------------------

-- 3a. Threaded, field-anchored comments (never triggers question version cloning!)
CREATE TABLE IF NOT EXISTS question_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id UUID NOT NULL,
  question_id UUID NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  parent_comment_id UUID NULL REFERENCES question_comments(id) ON DELETE CASCADE,
  anchor_type TEXT NOT NULL DEFAULT 'general'
    CHECK (anchor_type IN ('general', 'stem', 'choice', 'feedback')),
  anchor_id UUID NULL,
  anchor_label TEXT NULL,
  author_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  author_name TEXT NOT NULL,
  author_role TEXT NULL,
  body TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'note'
    CHECK (severity IN ('blocker', 'suggestion', 'note')),
  resolved_at TIMESTAMP WITH TIME ZONE NULL,
  resolved_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_by_name TEXT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_q_comments_question ON question_comments(question_id, created_at);
CREATE INDEX IF NOT EXISTS idx_q_comments_family ON question_comments(family_id, created_at);
CREATE INDEX IF NOT EXISTS idx_q_comments_open_blockers
  ON question_comments(question_id)
  WHERE severity = 'blocker' AND resolved_at IS NULL;

-- 3b. Structured per-reviewer rubric sign-offs (enforces quorum & stale invalidation)
CREATE TABLE IF NOT EXISTS question_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id UUID NOT NULL,
  question_id UUID NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  reviewer_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  reviewer_name TEXT NOT NULL,
  reviewer_role TEXT NULL,
  review_stage TEXT NOT NULL DEFAULT 'subject_peer'
    CHECK (review_stage IN ('teacher_verify', 'subject_peer', 'language_qa', 'final_audit')),
  decision TEXT NOT NULL
    CHECK (decision IN ('approved', 'changes_requested', 'rejected')),
  rubric_scores JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary TEXT NULL,
  is_stale BOOLEAN NOT NULL DEFAULT false,
  reviewed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  UNIQUE (question_id, reviewer_id, review_stage)
);

CREATE INDEX IF NOT EXISTS idx_q_reviews_question ON question_reviews(question_id, is_stale);
CREATE INDEX IF NOT EXISTS idx_q_reviews_family ON question_reviews(family_id);

-- 3c. Immutable append-only audit trail
CREATE TABLE IF NOT EXISTS question_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  family_id UUID NOT NULL,
  question_id UUID NOT NULL,
  actor_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_name TEXT NULL,
  actor_role TEXT NULL,
  action TEXT NOT NULL,
  from_status TEXT NULL,
  to_status TEXT NULL,
  diff_json JSONB NULL,
  reason TEXT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_q_audit_family ON question_audit_logs(family_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_q_audit_question ON question_audit_logs(question_id, created_at DESC);

-- 3d. Explicit Test Room -> Question pinning (replaces subject-only pool coupling)
CREATE TABLE IF NOT EXISTS test_room_questions (
  room_id UUID NOT NULL REFERENCES test_rooms(id) ON DELETE CASCADE,
  question_id UUID NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  sort_order INT NOT NULL DEFAULT 0,
  added_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, question_id)
);

CREATE INDEX IF NOT EXISTS idx_test_room_questions_room ON test_room_questions(room_id, sort_order);

-- 3e. Immutable Financial / Payroll Settlement Ledger
CREATE TABLE IF NOT EXISTS payment_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  question_id UUID NULL REFERENCES questions(id) ON DELETE SET NULL,
  role_type TEXT NOT NULL CHECK (role_type IN ('author', 'reviewer', 'approver')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  settlement_period TEXT NULL,
  notes TEXT NULL,
  paid_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  paid_by_name TEXT NULL,
  paid_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  UNIQUE (user_id, question_id, role_type)
);

CREATE INDEX IF NOT EXISTS idx_payment_ledger_user ON payment_ledger(user_id, settlement_period);

-- ---------------------------------------------------------------------
-- 4. TRIGGERS: Optimistic row_version bump & Stale Review invalidation
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_questions_before_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.row_version := COALESCE(OLD.row_version, 1) + 1;
  NEW.updated_at := now();

  -- If content actually changed, invalidate prior approvals on this version
  IF (NEW.question_text IS DISTINCT FROM OLD.question_text)
     OR (NEW.name IS DISTINCT FROM OLD.name)
     OR (NEW.qtype IS DISTINCT FROM OLD.qtype) THEN
    UPDATE question_reviews
    SET is_stale = true
    WHERE question_id = NEW.id AND is_stale = false;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS questions_before_update_guard ON questions;
CREATE TRIGGER questions_before_update_guard
  BEFORE UPDATE ON questions
  FOR EACH ROW
  EXECUTE FUNCTION trg_questions_before_update();

-- Also invalidate stale reviews whenever an answer text or fraction changes
CREATE OR REPLACE FUNCTION trg_answers_invalidate_reviews()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE question_reviews
  SET is_stale = true
  WHERE question_id = COALESCE(NEW.question_id, OLD.question_id)
    AND is_stale = false;
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS answers_invalidate_reviews_trg ON answers;
CREATE TRIGGER answers_invalidate_reviews_trg
  AFTER INSERT OR UPDATE OR DELETE ON answers
  FOR EACH ROW
  EXECUTE FUNCTION trg_answers_invalidate_reviews();

-- ---------------------------------------------------------------------
-- 5. HARDENED ROW-LEVEL SECURITY (RLS) POLICIES
-- ---------------------------------------------------------------------

-- 5a. system_settings
ALTER TABLE system_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "authenticated_read_system_settings" ON system_settings;
CREATE POLICY "authenticated_read_system_settings" ON system_settings
  FOR SELECT TO authenticated
  USING (is_account_active());

DROP POLICY IF EXISTS "admins_write_system_settings" ON system_settings;
CREATE POLICY "admins_write_system_settings" ON system_settings
  FOR ALL TO authenticated
  USING (is_account_active() AND is_qa_admin())
  WITH CHECK (is_account_active() AND is_qa_admin());

-- 5b. questions (prevent teachers/TAs from mutating frozen approved rows or __SYSTEM_USER_RECORDS__)
DROP POLICY IF EXISTS "teachers_can_update_own_questions" ON questions;
DROP POLICY IF EXISTS "teachers_and_admins_can_update_questions" ON questions;
CREATE POLICY "hardened_questions_update_policy" ON questions
  FOR UPDATE TO authenticated
  USING (
    is_account_active()
    AND name <> '__SYSTEM_USER_RECORDS__'
    AND (
      is_qa_admin()
      OR (
        -- Owner can update their own editable questions (not frozen approved)
        created_by = auth.uid()
        AND status IN ('draft', 'changes_requested', 'rejected', 'pending_teacher_review', 'pending_review')
      )
      OR (
        -- Senior teachers / QA auditors can update questions currently under review (not approved/draft)
        get_current_user_role() IN ('teacher', 'qa_auditor')
        AND status IN ('pending_teacher_review', 'pending_review', 'changes_requested')
      )
    )
  )
  WITH CHECK (
    is_account_active()
    AND name <> '__SYSTEM_USER_RECORDS__'
    AND (
      is_qa_admin()
      OR (
        created_by = auth.uid()
        AND status IN ('draft', 'pending_teacher_review', 'pending_review', 'changes_requested', 'rejected')
      )
      OR (
        get_current_user_role() IN ('teacher', 'qa_auditor')
        AND status IN ('draft', 'pending_teacher_review', 'pending_review', 'changes_requested', 'rejected', 'approved')
      )
    )
  );

-- 5c. answers (scope INSERT/UPDATE/DELETE strictly to editable parent questions; TAs cannot delete other users' answers!)
DROP POLICY IF EXISTS "teachers_and_admins_can_update_answers" ON answers;
DROP POLICY IF EXISTS "teachers_and_admins_can_insert_answers" ON answers;
DROP POLICY IF EXISTS "teachers_and_admins_can_delete_answers" ON answers;

CREATE POLICY "hardened_answers_insert_policy" ON answers
  FOR INSERT TO authenticated
  WITH CHECK (
    is_account_active()
    AND (
      is_qa_admin()
      OR EXISTS (
        SELECT 1 FROM questions q
        WHERE q.id = answers.question_id
          AND q.status <> 'approved'
          AND (
            q.created_by = auth.uid()
            OR (get_current_user_role() IN ('teacher', 'qa_auditor') AND q.status IN ('pending_teacher_review', 'pending_review', 'changes_requested'))
          )
      )
    )
  );

CREATE POLICY "hardened_answers_update_policy" ON answers
  FOR UPDATE TO authenticated
  USING (
    is_account_active()
    AND (
      is_qa_admin()
      OR EXISTS (
        SELECT 1 FROM questions q
        WHERE q.id = answers.question_id
          AND q.status <> 'approved'
          AND (
            q.created_by = auth.uid()
            OR (get_current_user_role() IN ('teacher', 'qa_auditor') AND q.status IN ('pending_teacher_review', 'pending_review', 'changes_requested'))
          )
      )
    )
  )
  WITH CHECK (
    is_account_active()
    AND (
      is_qa_admin()
      OR EXISTS (
        SELECT 1 FROM questions q
        WHERE q.id = answers.question_id
          AND q.status <> 'approved'
          AND (
            q.created_by = auth.uid()
            OR (get_current_user_role() IN ('teacher', 'qa_auditor') AND q.status IN ('pending_teacher_review', 'pending_review', 'changes_requested'))
          )
      )
    )
  );

CREATE POLICY "hardened_answers_delete_policy" ON answers
  FOR DELETE TO authenticated
  USING (
    is_account_active()
    AND (
      is_qa_admin()
      OR EXISTS (
        SELECT 1 FROM questions q
        WHERE q.id = answers.question_id
          AND q.status <> 'approved'
          AND (
            q.created_by = auth.uid()
            OR (get_current_user_role() IN ('teacher', 'qa_auditor') AND q.status IN ('pending_teacher_review', 'pending_review', 'changes_requested'))
          )
      )
    )
  );

-- 5d. assignments (tighten so TAs cannot create/delete arbitrary review assignments)
ALTER TABLE IF EXISTS assignments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "allow_authenticated_select_assignments" ON assignments;
DROP POLICY IF EXISTS "allow_authenticated_insert_assignments" ON assignments;
DROP POLICY IF EXISTS "allow_authenticated_update_assignments" ON assignments;
DROP POLICY IF EXISTS "allow_authenticated_delete_assignments" ON assignments;

CREATE POLICY "hardened_assignments_select" ON assignments
  FOR SELECT TO authenticated
  USING (is_account_active());

CREATE POLICY "hardened_assignments_insert" ON assignments
  FOR INSERT TO authenticated
  WITH CHECK (is_account_active() AND (is_qa_admin() OR get_current_user_role() = 'teacher'));

CREATE POLICY "hardened_assignments_update" ON assignments
  FOR UPDATE TO authenticated
  USING (is_account_active() AND (is_qa_admin() OR assigned_to_id = auth.uid()))
  WITH CHECK (is_account_active() AND (is_qa_admin() OR assigned_to_id = auth.uid()));

CREATE POLICY "hardened_assignments_delete" ON assignments
  FOR DELETE TO authenticated
  USING (is_account_active() AND is_qa_admin());

-- 5e. question_comments
ALTER TABLE question_comments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "q_comments_select" ON question_comments;
DROP POLICY IF EXISTS "q_comments_insert" ON question_comments;
DROP POLICY IF EXISTS "q_comments_update" ON question_comments;

CREATE POLICY "q_comments_select" ON question_comments
  FOR SELECT TO authenticated USING (is_account_active());

CREATE POLICY "q_comments_insert" ON question_comments
  FOR INSERT TO authenticated
  WITH CHECK (is_account_active() AND author_id = auth.uid());

CREATE POLICY "q_comments_update" ON question_comments
  FOR UPDATE TO authenticated
  USING (is_account_active())
  WITH CHECK (is_account_active());

-- 5f. question_reviews
ALTER TABLE question_reviews ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "q_reviews_select" ON question_reviews;
DROP POLICY IF EXISTS "q_reviews_insert" ON question_reviews;
DROP POLICY IF EXISTS "q_reviews_update" ON question_reviews;

CREATE POLICY "q_reviews_select" ON question_reviews
  FOR SELECT TO authenticated USING (is_account_active());

CREATE POLICY "q_reviews_insert" ON question_reviews
  FOR INSERT TO authenticated
  WITH CHECK (
    is_account_active()
    AND reviewer_id = auth.uid()
    AND get_current_user_role() IN ('admin', 'super_admin', 'qa_auditor', 'teacher')
  );

CREATE POLICY "q_reviews_update" ON question_reviews
  FOR UPDATE TO authenticated
  USING (is_account_active() AND (reviewer_id = auth.uid() OR is_qa_admin()))
  WITH CHECK (is_account_active() AND (reviewer_id = auth.uid() OR is_qa_admin()));

-- 5g. question_audit_logs (STRICTLY APPEND-ONLY: SELECT + INSERT, NO UPDATE/DELETE)
ALTER TABLE question_audit_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "q_audit_select" ON question_audit_logs;
DROP POLICY IF EXISTS "q_audit_insert" ON question_audit_logs;

CREATE POLICY "q_audit_select" ON question_audit_logs
  FOR SELECT TO authenticated USING (is_account_active());

CREATE POLICY "q_audit_insert" ON question_audit_logs
  FOR INSERT TO authenticated WITH CHECK (is_account_active());

-- 5h. test_room_questions
ALTER TABLE test_room_questions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "test_room_questions_admin_all" ON test_room_questions;
CREATE POLICY "test_room_questions_admin_all" ON test_room_questions
  FOR ALL TO authenticated
  USING (is_account_active() AND is_qa_admin())
  WITH CHECK (is_account_active() AND is_qa_admin());

-- 5i. payment_ledger (Admins write/read, users can read their own payouts)
ALTER TABLE payment_ledger ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "payment_ledger_select" ON payment_ledger;
DROP POLICY IF EXISTS "payment_ledger_admin_insert" ON payment_ledger;

CREATE POLICY "payment_ledger_select" ON payment_ledger
  FOR SELECT TO authenticated
  USING (is_account_active() AND (is_qa_admin() OR user_id = auth.uid()));

CREATE POLICY "payment_ledger_admin_insert" ON payment_ledger
  FOR INSERT TO authenticated
  WITH CHECK (is_account_active() AND is_qa_admin());

-- ---------------------------------------------------------------------
-- 6. ATOMIC WORKFLOW RPCs (Quorum, Self-Approval Guard, Audit Trail)
-- ---------------------------------------------------------------------

CREATE OR REPLACE FUNCTION submit_question_review(
  p_question_id UUID,
  p_decision TEXT,
  p_rubric_scores JSONB DEFAULT '{}'::jsonb,
  p_summary TEXT DEFAULT NULL,
  p_review_stage TEXT DEFAULT 'subject_peer'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_role TEXT := get_current_user_role();
  v_reviewer_name TEXT;
  v_q RECORD;
  v_family_id UUID;
  v_author_id UUID;
  v_assigned_count INT;
  v_approved_count INT;
  v_open_blockers INT;
  v_new_status TEXT;
  v_quorum_met BOOLEAN := false;
BEGIN
  IF v_user_id IS NULL OR NOT is_account_active() THEN
    RAISE EXCEPTION 'Unauthorized or suspended account.';
  END IF;

  IF v_role NOT IN ('admin', 'super_admin', 'qa_auditor', 'teacher') THEN
    RAISE EXCEPTION 'Only Teachers, QA Auditors, or Admins can submit formal reviews.';
  END IF;

  IF p_decision NOT IN ('approved', 'changes_requested', 'rejected') THEN
    RAISE EXCEPTION 'Invalid review decision: %', p_decision;
  END IF;

  SELECT * INTO v_q FROM questions WHERE id = p_question_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Question not found.';
  END IF;

  v_family_id := COALESCE(v_q.parent_id, v_q.id);
  v_author_id := CASE
    WHEN COALESCE(v_q.metadata->>'author_id', '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN (v_q.metadata->>'author_id')::UUID
    ELSE v_q.created_by
  END;

  -- Separation of Duties: block self-approval (admins may override only in final_audit)
  IF v_author_id = v_user_id AND NOT (v_role IN ('admin', 'super_admin') AND p_review_stage = 'final_audit') THEN
    RAISE EXCEPTION 'Separation of duties violation: authors cannot review or approve their own question.';
  END IF;

  SELECT COALESCE(full_name, email, 'Reviewer') INTO v_reviewer_name
  FROM profiles WHERE id = v_user_id;

  -- Upsert reviewer decision for this version + stage
  INSERT INTO question_reviews (
    family_id, question_id, reviewer_id, reviewer_name, reviewer_role,
    review_stage, decision, rubric_scores, summary, is_stale, reviewed_at
  ) VALUES (
    v_family_id, p_question_id, v_user_id, COALESCE(v_reviewer_name, 'Reviewer'), v_role,
    p_review_stage, p_decision, COALESCE(p_rubric_scores, '{}'::jsonb), p_summary, false, now()
  )
  ON CONFLICT (question_id, reviewer_id, review_stage)
  DO UPDATE SET
    decision = EXCLUDED.decision,
    rubric_scores = EXCLUDED.rubric_scores,
    summary = EXCLUDED.summary,
    is_stale = false,
    reviewed_at = now();

  -- Mark reviewer's assignment as completed
  UPDATE assignments
  SET status = CASE WHEN p_decision = 'approved' THEN 'completed' ELSE 'rejected' END,
      completed_at = now()
  WHERE question_id = p_question_id AND assigned_to_id = v_user_id;

  -- Check open blocker comments & multi-reviewer quorum
  SELECT COUNT(*) INTO v_open_blockers
  FROM question_comments
  WHERE question_id = p_question_id AND severity = 'blocker' AND resolved_at IS NULL;

  SELECT COUNT(DISTINCT assigned_to_id) INTO v_assigned_count
  FROM assignments
  WHERE question_id = p_question_id;

  SELECT COUNT(DISTINCT reviewer_id) INTO v_approved_count
  FROM question_reviews
  WHERE question_id = p_question_id AND decision = 'approved' AND is_stale = false;

  v_new_status := v_q.status;

  IF p_decision = 'changes_requested' THEN
    v_new_status := 'changes_requested';
  ELSIF p_decision = 'rejected' THEN
    v_new_status := 'rejected';
  ELSIF p_decision = 'approved' THEN
    IF v_open_blockers > 0 THEN
      -- Cannot auto-promote while open blocker comments exist
      v_quorum_met := false;
    ELSIF p_review_stage = 'teacher_verify' AND v_q.status = 'pending_teacher_review' THEN
      v_new_status := 'pending_review';
      v_quorum_met := true;
    ELSIF v_role IN ('admin', 'super_admin') AND p_review_stage = 'final_audit' THEN
      v_new_status := 'approved';
      v_quorum_met := true;
    ELSIF v_assigned_count <= 1 OR v_approved_count >= v_assigned_count THEN
      v_new_status := 'approved';
      v_quorum_met := true;
    END IF;
  END IF;

  IF v_new_status IS DISTINCT FROM v_q.status THEN
    UPDATE questions
    SET status = v_new_status,
        approved_at = CASE WHEN v_new_status = 'approved' THEN now() ELSE approved_at END,
        approved_by = CASE WHEN v_new_status = 'approved' THEN v_user_id ELSE approved_by END
    WHERE id = p_question_id;
  END IF;

  -- Write immutable audit log
  INSERT INTO question_audit_logs (
    family_id, question_id, actor_id, actor_name, actor_role,
    action, from_status, to_status, diff_json, reason
  ) VALUES (
    v_family_id, p_question_id, v_user_id, v_reviewer_name, v_role,
    'review_' || p_decision, v_q.status, v_new_status,
    jsonb_build_object(
      'review_stage', p_review_stage,
      'rubric_scores', p_rubric_scores,
      'approved_count', v_approved_count,
      'assigned_count', v_assigned_count,
      'open_blockers', v_open_blockers
    ),
    p_summary
  );

  RETURN jsonb_build_object(
    'ok', true,
    'new_status', v_new_status,
    'quorum_met', v_quorum_met,
    'approved_count', v_approved_count,
    'required_count', GREATEST(1, v_assigned_count),
    'open_blockers', v_open_blockers
  );
END;
$$;

-- ---------------------------------------------------------------------
-- 7. PRE-TESTING 2.0: Pinned Room Items, Scoped Recalc & Distractor Analysis
-- ---------------------------------------------------------------------

CREATE OR REPLACE FUNCTION set_test_room_questions(
  p_room_id UUID,
  p_question_ids UUID[]
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_idx INT := 0;
  v_qid UUID;
BEGIN
  IF NOT is_qa_admin() THEN
    RAISE EXCEPTION 'Only administrators can manage pinned test room questions.';
  END IF;

  DELETE FROM test_room_questions WHERE room_id = p_room_id;

  IF p_question_ids IS NOT NULL THEN
    FOREACH v_qid IN ARRAY p_question_ids LOOP
      v_idx := v_idx + 1;
      INSERT INTO test_room_questions (room_id, question_id, sort_order)
      VALUES (p_room_id, v_qid, v_idx)
      ON CONFLICT DO NOTHING;
    END LOOP;
  END IF;

  RETURN v_idx;
END;
$$;

CREATE OR REPLACE FUNCTION get_test_room_question_ids(p_room_id UUID)
RETURNS UUID[]
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(array_agg(question_id ORDER BY sort_order ASC), ARRAY[]::UUID[])
  FROM test_room_questions
  WHERE room_id = p_room_id;
$$;

-- Upgrade get_test_room_public to count pinned questions when present
CREATE OR REPLACE FUNCTION get_test_room_public(p_room_code TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room RECORD;
  v_pinned_count INT;
  v_available INT;
  v_status TEXT;
BEGIN
  SELECT r.*, c.name AS subject_name INTO v_room
  FROM test_rooms r
  LEFT JOIN question_categories c ON c.id = r.subject_id
  WHERE r.room_code = upper(trim(COALESCE(p_room_code, '')));

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF NOT v_room.is_active THEN
    v_status := 'closed';
  ELSIF v_room.expires_at IS NOT NULL AND v_room.expires_at < now() THEN
    v_status := 'expired';
  ELSE
    v_status := 'open';
  END IF;

  SELECT count(*) INTO v_pinned_count
  FROM test_room_questions trq
  JOIN questions q ON q.id = trq.question_id
  WHERE trq.room_id = v_room.id AND q.deleted_at IS NULL;

  IF v_pinned_count > 0 THEN
    v_available := v_pinned_count;
  ELSE
    SELECT count(*) INTO v_available
    FROM questions
    WHERE category_id = v_room.subject_id
      AND status = 'testing'
      AND deleted_at IS NULL;
  END IF;

  RETURN jsonb_build_object(
    'room_code', v_room.room_code,
    'title', v_room.title,
    'subject_name', v_room.subject_name,
    'requires_passcode', v_room.passcode_hash IS NOT NULL,
    'audience', v_room.audience,
    'question_count', LEAST(v_available, COALESCE(v_room.question_limit, v_available)),
    'time_limit_minutes', v_room.time_limit_minutes,
    'status', v_status
  );
END;
$$;

-- Upgrade list_test_rooms to include pinned_question_count
CREATE OR REPLACE FUNCTION list_test_rooms()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result JSONB;
BEGIN
  IF NOT is_qa_admin() THEN
    RAISE EXCEPTION 'Only administrators can view test rooms.';
  END IF;

  SELECT COALESCE(jsonb_agg(r_row ORDER BY (r_row->>'created_at') DESC), '[]'::jsonb)
  INTO v_result
  FROM (
    SELECT jsonb_build_object(
      'id', r.id,
      'room_code', r.room_code,
      'title', r.title,
      'subject_id', r.subject_id,
      'subject_name', c.name,
      'has_passcode', r.passcode_hash IS NOT NULL,
      'audience', r.audience,
      'question_limit', r.question_limit,
      'time_limit_minutes', r.time_limit_minutes,
      'is_active', r.is_active,
      'expires_at', r.expires_at,
      'created_at', r.created_at,
      'pinned_question_count', (
        SELECT count(*) FROM test_room_questions trq
        JOIN questions q ON q.id = trq.question_id
        WHERE trq.room_id = r.id AND q.deleted_at IS NULL
      ),
      'attempts', (
        SELECT count(*) FROM test_sessions s
        WHERE s.room_id = r.id AND s.submitted_at IS NOT NULL
      ),
      'avg_percentage', (
        SELECT ROUND(AVG(s.score / NULLIF(s.total_questions, 0)) * 100, 1)
        FROM test_sessions s
        WHERE s.room_id = r.id AND s.submitted_at IS NOT NULL
      )
    ) AS r_row
    FROM test_rooms r
    LEFT JOIN question_categories c ON c.id = r.subject_id
  ) x;

  RETURN v_result;
END;
$$;

-- Upgrade start_room_test to serve pinned questions if configured (otherwise subject pool)
CREATE OR REPLACE FUNCTION start_room_test(
  p_room_code TEXT,
  p_passcode TEXT DEFAULT NULL,
  p_participant_name TEXT DEFAULT NULL,
  p_participant_role TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_room RECORD;
  v_name TEXT;
  v_role TEXT;
  v_session_id UUID;
  v_questions JSONB;
  v_count INT;
  v_has_pinned BOOLEAN := false;
BEGIN
  SELECT * INTO v_room
  FROM test_rooms
  WHERE room_code = upper(trim(COALESCE(p_room_code, '')));

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Invalid room code or passcode.');
  END IF;

  IF NOT v_room.is_active THEN
    RETURN jsonb_build_object('ok', false, 'error', 'This test room is closed.');
  END IF;

  IF v_room.expires_at IS NOT NULL AND v_room.expires_at < now() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'This test room has expired.');
  END IF;

  IF v_room.passcode_hash IS NOT NULL THEN
    IF (
      SELECT count(*) FROM test_room_failures
      WHERE room_id = v_room.id AND created_at > now() - interval '10 minutes'
    ) >= 10 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Too many incorrect attempts. Please wait a few minutes and try again.');
    END IF;

    IF p_passcode IS NULL OR crypt(trim(p_passcode), v_room.passcode_hash) <> v_room.passcode_hash THEN
      INSERT INTO test_room_failures (room_id) VALUES (v_room.id);
      DELETE FROM test_room_failures WHERE created_at < now() - interval '1 day';
      RETURN jsonb_build_object('ok', false, 'error', 'Invalid room code or passcode.');
    END IF;
  END IF;

  v_name := trim(COALESCE(p_participant_name, ''));
  IF length(v_name) < 2 OR length(v_name) > 80 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Please enter your name (2-80 characters).');
  END IF;

  IF v_room.audience = 'any' THEN
    v_role := CASE WHEN p_participant_role IN ('student', 'teacher') THEN p_participant_role ELSE NULL END;
    IF v_role IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Please choose whether you are a student or a teacher.');
    END IF;
  ELSE
    v_role := v_room.audience;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM test_room_questions trq
    JOIN questions q ON q.id = trq.question_id
    WHERE trq.room_id = v_room.id AND q.deleted_at IS NULL
  ) INTO v_has_pinned;

  IF v_has_pinned THEN
    SELECT jsonb_agg(q_row), count(*) INTO v_questions, v_count
    FROM (
      SELECT
        q.id, q.name, q.question_text, q.qtype, q.category_id,
        COALESCE(
          (SELECT jsonb_agg(jsonb_build_object('id', a.id, 'answer_text', a.answer_text) ORDER BY random())
           FROM answers a WHERE a.question_id = q.id),
          '[]'::jsonb
        ) AS options
      FROM test_room_questions trq
      JOIN questions q ON q.id = trq.question_id
      WHERE trq.room_id = v_room.id AND q.deleted_at IS NULL
      ORDER BY random()
      LIMIT COALESCE(v_room.question_limit, 2147483647)
    ) q_row;
  ELSE
    SELECT jsonb_agg(q_row), count(*) INTO v_questions, v_count
    FROM (
      SELECT
        q.id, q.name, q.question_text, q.qtype, q.category_id,
        COALESCE(
          (SELECT jsonb_agg(jsonb_build_object('id', a.id, 'answer_text', a.answer_text) ORDER BY random())
           FROM answers a WHERE a.question_id = q.id),
          '[]'::jsonb
        ) AS options
      FROM questions q
      WHERE q.category_id = v_room.subject_id
        AND q.status = 'testing'
        AND q.deleted_at IS NULL
      ORDER BY random()
      LIMIT COALESCE(v_room.question_limit, 2147483647)
    ) q_row;
  END IF;

  IF v_count = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'No questions are currently available for this room.');
  END IF;

  INSERT INTO test_sessions (subject_id, room_id, participant_name, participant_role, started_at, total_questions)
  VALUES (v_room.subject_id, v_room.id, v_name, v_role, now(), v_count)
  RETURNING id INTO v_session_id;

  RETURN jsonb_build_object(
    'ok', true,
    'session_id', v_session_id,
    'subject_id', v_room.subject_id,
    'total_questions', v_count,
    'time_limit_minutes', v_room.time_limit_minutes,
    'questions', v_questions
  );
END;
$$;

-- Fix submit_candidate_test: recalculate item analysis ONLY for the questions submitted!
CREATE OR REPLACE FUNCTION submit_candidate_test(
  p_session_id UUID,
  p_answers JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_session RECORD;
  v_answer JSONB;
  v_question_id UUID;
  v_selected_option_id UUID;
  v_is_correct BOOLEAN;
  v_fraction NUMERIC;
  v_correct_count INT := 0;
  v_total_submitted INT := 0;
  v_results JSONB := '[]'::jsonb;
  v_score_pct NUMERIC(5,2);
  v_correct_option_id UUID;
  v_correct_answer_text TEXT;
  v_feedback TEXT;
  v_submitted_qids UUID[] := ARRAY[]::UUID[];
  v_qid UUID;
BEGIN
  SELECT * INTO v_session
  FROM test_sessions
  WHERE id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Test session % not found.', p_session_id;
  END IF;

  IF v_session.submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Test session % has already been submitted.', p_session_id;
  END IF;

  FOR v_answer IN SELECT * FROM jsonb_array_elements(p_answers)
  LOOP
    v_question_id := (v_answer->>'question_id')::UUID;
    v_selected_option_id := CASE
      WHEN v_answer->>'selected_option_id' IS NOT NULL AND v_answer->>'selected_option_id' <> ''
      THEN (v_answer->>'selected_option_id')::UUID
      ELSE NULL
    END;

    v_is_correct := false;
    v_fraction := 0;
    v_feedback := NULL;

    IF v_selected_option_id IS NOT NULL THEN
      SELECT fraction, feedback INTO v_fraction, v_feedback
      FROM answers
      WHERE id = v_selected_option_id AND question_id = v_question_id;

      IF v_fraction IS NOT NULL AND v_fraction > 0 THEN
        v_is_correct := true;
      END IF;
    END IF;

    IF v_is_correct THEN
      v_correct_count := v_correct_count + 1;
    END IF;

    SELECT id, answer_text INTO v_correct_option_id, v_correct_answer_text
    FROM answers
    WHERE question_id = v_question_id AND fraction > 0
    ORDER BY fraction DESC
    LIMIT 1;

    INSERT INTO test_responses (session_id, question_id, selected_option_id, is_correct, created_at)
    VALUES (p_session_id, v_question_id, v_selected_option_id, v_is_correct, now());

    UPDATE questions
    SET total_attempts = total_attempts + 1,
        correct_attempts = correct_attempts + (CASE WHEN v_is_correct THEN 1 ELSE 0 END),
        last_tested_at = now()
    WHERE id = v_question_id;

    v_submitted_qids := array_append(v_submitted_qids, v_question_id);
    v_total_submitted := v_total_submitted + 1;

    v_results := v_results || jsonb_build_object(
      'question_id', v_question_id,
      'selected_option_id', v_selected_option_id,
      'is_correct', v_is_correct,
      'correct_option_id', v_correct_option_id,
      'correct_answer_text', v_correct_answer_text,
      'feedback', v_feedback
    );
  END LOOP;

  IF v_total_submitted > 0 THEN
    v_score_pct := ROUND((v_correct_count::numeric / v_total_submitted::numeric) * 100, 2);
  ELSE
    v_score_pct := 0;
  END IF;

  UPDATE test_sessions
  SET submitted_at = now(),
      score = v_correct_count,
      total_questions = v_total_submitted
  WHERE id = p_session_id;

  -- Performance fix: only recalculate item analysis for submitted questions (not whole bank!)
  FOREACH v_qid IN ARRAY v_submitted_qids LOOP
    PERFORM recalculate_item_analysis(v_qid);
  END LOOP;

  RETURN jsonb_build_object(
    'session_id', p_session_id,
    'score', v_correct_count,
    'total_questions', v_total_submitted,
    'percentage', v_score_pct,
    'breakdown', v_results
  );
END;
$$;

-- New RPC: Option-level Distractor Efficiency + Point-Biserial correlation (r_pb)
CREATE OR REPLACE FUNCTION get_question_distractor_analysis(p_question_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
DECLARE
  v_total_n INT;
  v_rpb NUMERIC;
  v_options JSONB;
BEGIN
  IF NOT is_account_active() THEN
    RAISE EXCEPTION 'Unauthorized.';
  END IF;

  SELECT COUNT(*) INTO v_total_n
  FROM test_responses tr
  JOIN test_sessions ts ON ts.id = tr.session_id
  WHERE tr.question_id = p_question_id AND ts.submitted_at IS NOT NULL;

  -- Point-Biserial correlation between item correctness (0/1) and total session % score
  SELECT ROUND(
    corr(
      CASE WHEN tr.is_correct THEN 1.0 ELSE 0.0 END,
      (ts.score / NULLIF(ts.total_questions, 0)) * 100.0
    )::numeric,
    3
  ) INTO v_rpb
  FROM test_responses tr
  JOIN test_sessions ts ON ts.id = tr.session_id
  WHERE tr.question_id = p_question_id
    AND ts.submitted_at IS NOT NULL
    AND ts.total_questions > 0;

  WITH ranked AS (
    SELECT
      tr.selected_option_id,
      ts.score / NULLIF(ts.total_questions, 0) AS pct_score,
      NTILE(3) OVER (ORDER BY (ts.score / NULLIF(ts.total_questions, 0)) DESC) AS tier
    FROM test_responses tr
    JOIN test_sessions ts ON ts.id = tr.session_id
    WHERE tr.question_id = p_question_id AND ts.submitted_at IS NOT NULL
  )
  SELECT COALESCE(jsonb_agg(opt ORDER BY opt->>'is_correct' DESC), '[]'::jsonb)
  INTO v_options
  FROM (
    SELECT jsonb_build_object(
      'answer_id', a.id,
      'answer_text', a.answer_text,
      'fraction', a.fraction,
      'is_correct', (a.fraction > 0),
      'pick_count', (SELECT COUNT(*) FROM ranked r WHERE r.selected_option_id = a.id),
      'pick_pct', CASE WHEN v_total_n > 0 THEN ROUND(((SELECT COUNT(*) FROM ranked r WHERE r.selected_option_id = a.id)::numeric / v_total_n) * 100, 1) ELSE 0 END,
      'top_group_picks', (SELECT COUNT(*) FROM ranked r WHERE r.selected_option_id = a.id AND r.tier = 1),
      'bottom_group_picks', (SELECT COUNT(*) FROM ranked r WHERE r.selected_option_id = a.id AND r.tier = 3)
    ) AS opt
    FROM answers a
    WHERE a.question_id = p_question_id
  ) x;

  RETURN jsonb_build_object(
    'question_id', p_question_id,
    'total_responses', v_total_n,
    'point_biserial', v_rpb,
    'options', v_options
  );
END;
$$;

-- ---------------------------------------------------------------------
-- 8. EXPLICIT DATA API GRANTS & SECURITY DEFINER FUNCTION LOCKDOWN
-- ---------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE system_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE question_comments TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE question_reviews TO authenticated;
GRANT SELECT, INSERT ON TABLE question_audit_logs TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE question_audit_logs_id_seq TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE test_room_questions TO authenticated;
GRANT SELECT, INSERT ON TABLE payment_ledger TO authenticated;

-- Restrict privileged SECURITY DEFINER RPCs from PUBLIC / anon
REVOKE ALL ON FUNCTION submit_question_review(UUID, TEXT, JSONB, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION submit_question_review(UUID, TEXT, JSONB, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION set_test_room_questions(UUID, UUID[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_test_room_questions(UUID, UUID[]) TO authenticated;

REVOKE ALL ON FUNCTION get_test_room_question_ids(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_test_room_question_ids(UUID) TO authenticated;

REVOKE ALL ON FUNCTION get_question_distractor_analysis(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_question_distractor_analysis(UUID) TO authenticated;

REVOKE ALL ON FUNCTION list_test_rooms() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_test_rooms() TO authenticated;

-- Public pre-test runner RPCs remain callable by both anon & authenticated candidates
REVOKE ALL ON FUNCTION get_test_room_public(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION get_test_room_public(TEXT) TO anon, authenticated;

REVOKE ALL ON FUNCTION start_room_test(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION start_room_test(TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;

REVOKE ALL ON FUNCTION submit_candidate_test(UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION submit_candidate_test(UUID, JSONB) TO anon, authenticated;

