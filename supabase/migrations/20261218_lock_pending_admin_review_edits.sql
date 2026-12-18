-- =====================================================================
-- Migration: Lock Questions & Answers During Admin Review / Pre-Testing
-- Date: 2026-12-18
-- Rules enforced:
--   1. Admin / Super Admin: can edit any non-approved question.
--   2. Author (Teacher / Assistant Teacher):
--      - Editable: draft, rejected, changes_requested
--      - Locked (read-only): pending_teacher_review, pending_review,
--        assigned, testing, approved
--      - Allowed transition while locked: Withdraw to 'draft' from
--        pending_review / pending_teacher_review / assigned (without
--        mutating content in the same UPDATE).
--   3. Senior Teacher / QA Auditor (non-author):
--      - Can edit/review TA submissions in pending_teacher_review.
--      - Read-only once in pending_review (Admin Review) or testing.
-- =====================================================================

-- 1. Enforce status-lock & withdraw-only guard in BEFORE UPDATE trigger
CREATE OR REPLACE FUNCTION public.trg_questions_before_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_uid UUID := (SELECT auth.uid());
  v_is_admin BOOLEAN := public.is_qa_admin();
  v_role TEXT := public.get_current_user_role();
  v_is_owner BOOLEAN := (OLD.created_by = v_uid);
  v_content_changed BOOLEAN := (
    (NEW.name IS DISTINCT FROM OLD.name)
    OR (NEW.question_text IS DISTINCT FROM OLD.question_text)
    OR (NEW.general_feedback IS DISTINCT FROM OLD.general_feedback)
    OR (NEW.qtype IS DISTINCT FROM OLD.qtype)
    OR (NEW.category_id IS DISTINCT FROM OLD.category_id)
    OR (NEW.default_grade IS DISTINCT FROM OLD.default_grade)
    OR (NEW.penalty IS DISTINCT FROM OLD.penalty)
    OR (NEW.metadata IS DISTINCT FROM OLD.metadata)
  );
BEGIN
  -- Enforce workflow locks for non-admin users (skip for service-role / internal RPCs where auth.uid() IS NULL)
  IF v_uid IS NOT NULL AND NOT v_is_admin THEN
    IF OLD.status IN ('approved', 'testing') THEN
      RAISE EXCEPTION 'Question is locked in status "%" and cannot be edited by non-admins.', OLD.status
        USING ERRCODE = '42501';
    END IF;

    IF OLD.status IN ('pending_review', 'assigned') THEN
      -- Owner may ONLY withdraw back to draft without altering content
      IF NOT (v_is_owner AND NEW.status = 'draft' AND NOT v_content_changed) THEN
        RAISE EXCEPTION 'Question is locked while in Admin Review. Withdraw to draft first to edit.'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    IF OLD.status = 'pending_teacher_review' THEN
      IF v_is_owner THEN
        -- Authoring TA/Teacher may ONLY withdraw back to draft without altering content
        IF NOT (NEW.status = 'draft' AND NOT v_content_changed) THEN
          RAISE EXCEPTION 'Question is locked while in Teacher Review. Withdraw to draft first to edit.'
            USING ERRCODE = '42501';
        END IF;
      ELSIF v_role NOT IN ('teacher', 'qa_auditor') THEN
        RAISE EXCEPTION 'Only Senior Teachers or Admins can edit questions in Teacher Review.'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  NEW.row_version := COALESCE(OLD.row_version, 1) + 1;
  NEW.updated_at := now();

  -- If content actually changed, invalidate prior approvals on this version
  IF (NEW.question_text IS DISTINCT FROM OLD.question_text)
     OR (NEW.name IS DISTINCT FROM OLD.name)
     OR (NEW.qtype IS DISTINCT FROM OLD.qtype) THEN
    UPDATE public.question_reviews
    SET is_stale = true
    WHERE question_id = NEW.id AND is_stale = false;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS questions_before_update_guard ON public.questions;
CREATE TRIGGER questions_before_update_guard
  BEFORE UPDATE ON public.questions
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_questions_before_update();

-- 2. Harden questions UPDATE policy (remove non-admin reviewer edits during pending_review)
DROP POLICY IF EXISTS "hardened_questions_update_policy" ON public.questions;
CREATE POLICY "hardened_questions_update_policy" ON public.questions
  FOR UPDATE TO authenticated
  USING (
    public.is_account_active()
    AND name <> '__SYSTEM_USER_RECORDS__'
    AND (
      public.is_qa_admin()
      OR (
        -- Owner can edit draft/rejected/changes_requested, or withdraw from pending_teacher_review/pending_review/assigned
        created_by = (SELECT auth.uid())
        AND status IN ('draft', 'changes_requested', 'rejected', 'pending_teacher_review', 'pending_review', 'assigned')
      )
      OR (
        -- Senior teachers / QA auditors can edit TA submissions during Teacher Review (not Admin Review)
        public.get_current_user_role() IN ('teacher', 'qa_auditor')
        AND created_by <> (SELECT auth.uid())
        AND status IN ('pending_teacher_review', 'changes_requested')
      )
    )
  )
  WITH CHECK (
    public.is_account_active()
    AND name <> '__SYSTEM_USER_RECORDS__'
    AND (
      public.is_qa_admin()
      OR (
        created_by = (SELECT auth.uid())
        AND status IN ('draft', 'pending_teacher_review', 'pending_review', 'changes_requested', 'rejected')
      )
      OR (
        public.get_current_user_role() IN ('teacher', 'qa_auditor')
        AND created_by <> (SELECT auth.uid())
        AND status IN ('draft', 'pending_teacher_review', 'pending_review', 'changes_requested', 'rejected')
      )
    )
  );

-- 3. Harden answers INSERT / UPDATE / DELETE policies (block non-admin answer edits during pending_review / testing / approved)
DROP POLICY IF EXISTS "hardened_answers_insert_policy" ON public.answers;
CREATE POLICY "hardened_answers_insert_policy" ON public.answers
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_account_active()
    AND (
      public.is_qa_admin()
      OR EXISTS (
        SELECT 1 FROM public.questions q
        WHERE q.id = answers.question_id
          AND (
            (q.created_by = (SELECT auth.uid()) AND q.status IN ('draft', 'rejected', 'changes_requested'))
            OR (
              public.get_current_user_role() IN ('teacher', 'qa_auditor')
              AND q.created_by <> (SELECT auth.uid())
              AND q.status = 'pending_teacher_review'
            )
          )
      )
    )
  );

DROP POLICY IF EXISTS "hardened_answers_update_policy" ON public.answers;
CREATE POLICY "hardened_answers_update_policy" ON public.answers
  FOR UPDATE TO authenticated
  USING (
    public.is_account_active()
    AND (
      public.is_qa_admin()
      OR EXISTS (
        SELECT 1 FROM public.questions q
        WHERE q.id = answers.question_id
          AND (
            (q.created_by = (SELECT auth.uid()) AND q.status IN ('draft', 'rejected', 'changes_requested'))
            OR (
              public.get_current_user_role() IN ('teacher', 'qa_auditor')
              AND q.created_by <> (SELECT auth.uid())
              AND q.status = 'pending_teacher_review'
            )
          )
      )
    )
  )
  WITH CHECK (
    public.is_account_active()
    AND (
      public.is_qa_admin()
      OR EXISTS (
        SELECT 1 FROM public.questions q
        WHERE q.id = answers.question_id
          AND (
            (q.created_by = (SELECT auth.uid()) AND q.status IN ('draft', 'rejected', 'changes_requested'))
            OR (
              public.get_current_user_role() IN ('teacher', 'qa_auditor')
              AND q.created_by <> (SELECT auth.uid())
              AND q.status = 'pending_teacher_review'
            )
          )
      )
    )
  );

DROP POLICY IF EXISTS "hardened_answers_delete_policy" ON public.answers;
CREATE POLICY "hardened_answers_delete_policy" ON public.answers
  FOR DELETE TO authenticated
  USING (
    public.is_account_active()
    AND (
      public.is_qa_admin()
      OR EXISTS (
        SELECT 1 FROM public.questions q
        WHERE q.id = answers.question_id
          AND (
            (q.created_by = (SELECT auth.uid()) AND q.status IN ('draft', 'rejected', 'changes_requested'))
            OR (
              public.get_current_user_role() IN ('teacher', 'qa_auditor')
              AND q.created_by <> (SELECT auth.uid())
              AND q.status = 'pending_teacher_review'
            )
          )
      )
    )
  );
