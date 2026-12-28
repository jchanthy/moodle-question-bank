import { Injectable, inject } from '@angular/core';
import { SupabaseService } from './supabase.service';

export type CommentAnchorType = 'general' | 'stem' | 'choice' | 'feedback';
export type CommentSeverity = 'blocker' | 'suggestion' | 'note';
export type ReviewStage = 'teacher_verify' | 'subject_peer' | 'language_qa' | 'final_audit';
export type ReviewDecision = 'approved' | 'changes_requested' | 'rejected';

export interface QuestionComment {
  id: string;
  family_id: string;
  question_id: string;
  parent_comment_id: string | null;
  anchor_type: CommentAnchorType;
  anchor_id: string | null;
  anchor_label: string | null;
  author_id: string | null;
  author_name: string;
  author_role: string | null;
  body: string;
  severity: CommentSeverity;
  resolved_at: string | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  created_at: string;
  is_legacy?: boolean;
}

export interface QuestionReview {
  id: string;
  family_id: string;
  question_id: string;
  reviewer_id: string;
  reviewer_name: string;
  reviewer_role: string | null;
  review_stage: ReviewStage;
  decision: ReviewDecision;
  rubric_scores: Record<string, boolean>;
  summary: string | null;
  is_stale: boolean;
  reviewed_at: string;
}

export interface QuestionAuditLog {
  id: number | string;
  family_id: string;
  question_id: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_role: string | null;
  action: string;
  from_status: string | null;
  to_status: string | null;
  diff_json: any;
  reason: string | null;
  created_at: string;
}

export interface SubmitReviewResult {
  ok: boolean;
  new_status: string;
  quorum_met: boolean;
  approved_count: number;
  required_count: number;
  open_blockers: number;
  used_fallback?: boolean;
  error?: string;
}

@Injectable({
  providedIn: 'root'
})
export class QuestionCollaborationService {
  private supabase = inject(SupabaseService);

  private isMissingTableError(error: any): boolean {
    const msg = (error?.message || '').toLowerCase();
    const code = error?.code || '';
    return code === '42P01' || code === 'PGRST205' || code === '42883' || msg.includes('does not exist') || msg.includes('could not find the table') || msg.includes('could not find the function');
  }

  /**
   * Loads relational threaded comments + merges any legacy metadata.comments without duplicates.
   */
  async loadComments(questionId: string, familyId: string, legacyComments: any[] = []): Promise<QuestionComment[]> {
    const relational: QuestionComment[] = [];
    try {
      const { data, error } = await this.supabase.db
        .from('question_comments')
        .select('*')
        .or(`question_id.eq.${questionId},family_id.eq.${familyId}`)
        .order('created_at', { ascending: true });

      if (!error && data) {
        relational.push(...(data as QuestionComment[]));
      }
    } catch {
      // Fall back silently to legacy comments if table not yet migrated
    }

    const legacyMapped: QuestionComment[] = (legacyComments || []).map((c, idx) => ({
      id: `legacy-${questionId}-${idx}`,
      family_id: familyId,
      question_id: questionId,
      parent_comment_id: null,
      anchor_type: (c.anchor_type || 'general') as CommentAnchorType,
      anchor_id: c.anchor_id || null,
      anchor_label: c.anchor_label || null,
      author_id: c.author_id || null,
      author_name: c.user || c.author_name || 'Reviewer',
      author_role: c.author_role || null,
      body: c.text || c.body || '',
      severity: (c.severity || 'note') as CommentSeverity,
      resolved_at: c.resolved_at || null,
      resolved_by: c.resolved_by || null,
      resolved_by_name: c.resolved_by_name || null,
      created_at: c.date || c.created_at || new Date().toISOString(),
      is_legacy: true
    }));

    // Avoid duplicating entries if already persisted relationally
    const existingKeys = new Set(relational.map(r => `${r.author_name}::${r.body.trim()}`));
    const uniqueLegacy = legacyMapped.filter(l => l.body.trim() && !existingKeys.has(`${l.author_name}::${l.body.trim()}`));

    return [...uniqueLegacy, ...relational].sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    );
  }

  /**
   * Adds a threaded, field-anchored comment WITHOUT ever cloning a new question version!
   */
  async addComment(params: {
    questionId: string;
    familyId: string;
    body: string;
    anchorType?: CommentAnchorType;
    anchorId?: string | null;
    anchorLabel?: string | null;
    severity?: CommentSeverity;
    parentCommentId?: string | null;
    currentMetadata?: any;
  }): Promise<{ ok: boolean; comment?: QuestionComment; error?: string; usedFallback?: boolean }> {
    const user = this.supabase.currentUser();
    if (!user) return { ok: false, error: 'Not authenticated' };

    const trimmed = params.body.trim();
    if (!trimmed) return { ok: false, error: 'Comment cannot be empty' };

    const authorName = this.supabase.currentUserName;
    const authorRole = this.supabase.currentUserRole();

    const payload = {
      family_id: params.familyId,
      question_id: params.questionId,
      parent_comment_id: params.parentCommentId || null,
      anchor_type: params.anchorType || 'general',
      anchor_id: params.anchorId || null,
      anchor_label: params.anchorLabel || null,
      author_id: user.id,
      author_name: authorName,
      author_role: authorRole,
      body: trimmed,
      severity: params.severity || 'note'
    };

    const { data, error } = await this.supabase.db
      .from('question_comments')
      .insert(payload)
      .select()
      .single();

    if (!error && data) {
      await this.logAuditEvent({
        familyId: params.familyId,
        questionId: params.questionId,
        action: 'comment_added',
        reason: `[${payload.severity}] (${payload.anchor_type}) ${trimmed.slice(0, 120)}`
      });
      return { ok: true, comment: data as QuestionComment };
    }

    // Graceful fallback if SQL migration 20261217 hasn't been applied yet:
    // Update metadata.comments IN-PLACE (never clone question version!)
    if (this.isMissingTableError(error)) {
      const { data: freshQ } = await this.supabase.db
        .from('questions')
        .select('metadata')
        .eq('id', params.questionId)
        .single();

      const freshMeta = freshQ?.metadata || params.currentMetadata || {};
      const nowIso = new Date().toISOString();
      const legacyEntry = {
        user: authorName,
        author_id: user.id,
        author_role: authorRole,
        text: trimmed,
        date: nowIso,
        anchor_type: payload.anchor_type,
        anchor_id: payload.anchor_id,
        anchor_label: payload.anchor_label,
        severity: payload.severity,
        resolved_at: null
      };

      const { error: updErr } = await this.supabase.db
        .from('questions')
        .update({
          metadata: {
            ...freshMeta,
            comments: [...(freshMeta.comments || []), legacyEntry]
          }
        })
        .eq('id', params.questionId);

      if (updErr) {
        return { ok: false, error: updErr.message };
      }

      return {
        ok: true,
        usedFallback: true,
        comment: {
          id: `legacy-${params.questionId}-${(freshMeta.comments || []).length}`,
          ...payload,
          resolved_at: null,
          resolved_by: null,
          resolved_by_name: null,
          created_at: nowIso,
          is_legacy: true
        }
      };
    }

    return { ok: false, error: error?.message || 'Could not post comment' };
  }

  async setCommentResolved(
    comment: QuestionComment,
    resolved: boolean
  ): Promise<{ ok: boolean; error?: string }> {
    const user = this.supabase.currentUser();
    if (!user) return { ok: false, error: 'Not authenticated' };

    const nowIso = resolved ? new Date().toISOString() : null;
    const resolverName = resolved ? this.supabase.currentUserName : null;

    if (comment.is_legacy) {
      // Update inside metadata.comments array for legacy entries
      const { data: qRow, error: fetchErr } = await this.supabase.db
        .from('questions')
        .select('metadata')
        .eq('id', comment.question_id)
        .single();
      if (fetchErr || !qRow) return { ok: false, error: fetchErr?.message || 'Question not found' };

      const comments = (qRow.metadata?.comments || []).map((c: any) => {
        if ((c.text || c.body) === comment.body && (c.date || c.created_at) === comment.created_at) {
          return { ...c, resolved_at: nowIso, resolved_by: resolved ? user.id : null, resolved_by_name: resolverName };
        }
        return c;
      });

      const { error: updErr } = await this.supabase.db
        .from('questions')
        .update({ metadata: { ...(qRow.metadata || {}), comments } })
        .eq('id', comment.question_id);

      return updErr ? { ok: false, error: updErr.message } : { ok: true };
    }

    const { error } = await this.supabase.db
      .from('question_comments')
      .update({
        resolved_at: nowIso,
        resolved_by: resolved ? user.id : null,
        resolved_by_name: resolverName
      })
      .eq('id', comment.id);

    if (error) return { ok: false, error: error.message };

    await this.logAuditEvent({
      familyId: comment.family_id,
      questionId: comment.question_id,
      action: resolved ? 'comment_resolved' : 'comment_reopened',
      reason: comment.body.slice(0, 120)
    });

    return { ok: true };
  }

  /**
   * Loads structured rubric reviews for a question version
   */
  async loadReviews(questionId: string, legacyMetadata?: any): Promise<QuestionReview[]> {
    try {
      const { data, error } = await this.supabase.db
        .from('question_reviews')
        .select('*')
        .eq('question_id', questionId)
        .order('reviewed_at', { ascending: false });

      if (!error && data) {
        return data as QuestionReview[];
      }
    } catch {
      // fallback below
    }

    // Fallback to metadata.reviews if table doesn't exist yet
    if (Array.isArray(legacyMetadata?.reviews)) {
      return legacyMetadata.reviews as QuestionReview[];
    }
    return [];
  }

  /**
   * Submits a structured quality rubric review with Separation of Duties & Multi-Reviewer Quorum.
   */
  async submitReview(params: {
    questionId: string;
    familyId: string;
    authorId: string | null;
    currentStatus: string;
    decision: ReviewDecision;
    rubricScores: Record<string, boolean>;
    summary: string;
    reviewStage: ReviewStage;
    assignedReviewerCount: number;
    openBlockerComments: number;
  }): Promise<SubmitReviewResult> {
    const user = this.supabase.currentUser();
    const role = this.supabase.currentUserRole();
    if (!user) {
      return { ok: false, new_status: params.currentStatus, quorum_met: false, approved_count: 0, required_count: 1, open_blockers: params.openBlockerComments, error: 'Not authenticated' };
    }

    // Client-side Separation of Duties guard (also enforced server-side in RPC)
    const isAdminFinal = (role === 'admin' || role === 'super_admin') && params.reviewStage === 'final_audit';
    if (params.authorId && params.authorId === user.id && !isAdminFinal) {
      return {
        ok: false,
        new_status: params.currentStatus,
        quorum_met: false,
        approved_count: 0,
        required_count: Math.max(1, params.assignedReviewerCount),
        open_blockers: params.openBlockerComments,
        error: 'Separation of duties: you cannot approve or formally review your own question.'
      };
    }

    // 1. Try atomic server-side RPC first
    const { data, error } = await this.supabase.db.rpc('submit_question_review', {
      p_question_id: params.questionId,
      p_decision: params.decision,
      p_rubric_scores: params.rubricScores,
      p_summary: params.summary || null,
      p_review_stage: params.reviewStage
    });

    if (!error && data) {
      return data as SubmitReviewResult;
    }

    // If RPC rejected due to business rule (e.g. self-approval), bubble that error!
    if (error && !this.isMissingTableError(error)) {
      return {
        ok: false,
        new_status: params.currentStatus,
        quorum_met: false,
        approved_count: 0,
        required_count: Math.max(1, params.assignedReviewerCount),
        open_blockers: params.openBlockerComments,
        error: error.message
      };
    }

    // 2. Graceful fallback if SQL migration hasn't been executed yet:
    // Persist review record in questions.metadata.reviews and enforce quorum locally!
    const { data: qRow, error: qErr } = await this.supabase.db
      .from('questions')
      .select('status, metadata')
      .eq('id', params.questionId)
      .single();

    if (qErr || !qRow) {
      return {
        ok: false,
        new_status: params.currentStatus,
        quorum_met: false,
        approved_count: 0,
        required_count: 1,
        open_blockers: params.openBlockerComments,
        error: qErr?.message || 'Question not found'
      };
    }

    const nowIso = new Date().toISOString();
    const existingReviews: QuestionReview[] = Array.isArray(qRow.metadata?.reviews) ? qRow.metadata.reviews : [];
    const newReview: QuestionReview = {
      id: `rev-${Date.now()}`,
      family_id: params.familyId,
      question_id: params.questionId,
      reviewer_id: user.id,
      reviewer_name: this.supabase.currentUserName,
      reviewer_role: role,
      review_stage: params.reviewStage,
      decision: params.decision,
      rubric_scores: params.rubricScores,
      summary: params.summary || null,
      is_stale: false,
      reviewed_at: nowIso
    };

    const filteredReviews = existingReviews.filter(
      r => !(r.reviewer_id === user.id && r.review_stage === params.reviewStage)
    );
    const updatedReviews = [newReview, ...filteredReviews];

    const approvedReviewerIds = new Set(
      updatedReviews.filter(r => r.decision === 'approved' && !r.is_stale).map(r => r.reviewer_id)
    );
    const requiredCount = Math.max(1, params.assignedReviewerCount);
    let nextStatus = qRow.status;
    let quorumMet = false;

    if (params.decision === 'changes_requested') {
      nextStatus = qRow.status === 'pending_teacher_review' ? 'draft' : 'rejected';
    } else if (params.decision === 'rejected') {
      nextStatus = 'rejected';
    } else if (params.decision === 'approved') {
      if (params.openBlockerComments > 0) {
        quorumMet = false;
      } else if (params.reviewStage === 'teacher_verify' && qRow.status === 'pending_teacher_review') {
        nextStatus = 'pending_review';
        quorumMet = true;
      } else if (isAdminFinal || approvedReviewerIds.size >= requiredCount) {
        nextStatus = 'approved';
        quorumMet = true;
      }
    }

    const updatedMeta: any = {
      ...(qRow.metadata || {}),
      reviews: updatedReviews,
      reviewed_by: this.supabase.currentUserName,
      reviewed_at: nowIso
    };
    if (nextStatus === 'approved') {
      updatedMeta.approved_at = nowIso;
      updatedMeta.approved_by = this.supabase.currentUserName || 'Admin';
      updatedMeta.approved_by_id = user.id;
    }
    if (params.summary && (params.decision === 'changes_requested' || params.decision === 'rejected')) {
      updatedMeta.rejection_reason = params.summary;
      updatedMeta.rejected_by = this.supabase.currentUserName;
      updatedMeta.rejected_at = nowIso;
    }

    const { error: updErr } = await this.supabase.db
      .from('questions')
      .update({ status: nextStatus, metadata: updatedMeta })
      .eq('id', params.questionId);

    if (updErr) {
      return {
        ok: false,
        new_status: params.currentStatus,
        quorum_met: false,
        approved_count: approvedReviewerIds.size,
        required_count: requiredCount,
        open_blockers: params.openBlockerComments,
        error: updErr.message
      };
    }

    // Complete this reviewer's assignment
    await this.supabase.db
      .from('assignments')
      .update({
        status: params.decision === 'approved' ? 'completed' : 'rejected',
        completed_at: nowIso
      })
      .eq('question_id', params.questionId)
      .eq('assigned_to_id', user.id);

    return {
      ok: true,
      new_status: nextStatus,
      quorum_met: quorumMet,
      approved_count: approvedReviewerIds.size,
      required_count: requiredCount,
      open_blockers: params.openBlockerComments,
      used_fallback: true
    };
  }

  /**
   * Loads immutable audit log entries for a question family
   */
  async loadAuditLogs(familyId: string): Promise<QuestionAuditLog[]> {
    try {
      const { data, error } = await this.supabase.db
        .from('question_audit_logs')
        .select('*')
        .eq('family_id', familyId)
        .order('created_at', { ascending: false })
        .limit(100);

      if (!error && data) {
        return data as QuestionAuditLog[];
      }
    } catch {
      // table not migrated yet
    }
    return [];
  }

  /**
   * Writes an append-only audit event (gracefully no-ops if table not yet created)
   */
  async logAuditEvent(params: {
    familyId: string;
    questionId: string;
    action: string;
    fromStatus?: string | null;
    toStatus?: string | null;
    diffJson?: any;
    reason?: string | null;
  }): Promise<void> {
    try {
      const user = this.supabase.currentUser();
      await this.supabase.db.from('question_audit_logs').insert({
        family_id: params.familyId,
        question_id: params.questionId,
        actor_id: user?.id || null,
        actor_name: this.supabase.currentUserName,
        actor_role: this.supabase.currentUserRole(),
        action: params.action,
        from_status: params.fromStatus ?? null,
        to_status: params.toStatus ?? null,
        diff_json: params.diffJson ?? null,
        reason: params.reason ?? null
      });
    } catch {
      // Safe no-op if migration not applied yet
    }
  }

  /**
   * Loads all versions in a question family (with answers) for side-by-side Diff view
   */
  async loadVersionFamily(familyId: string): Promise<any[]> {
    const { data, error } = await this.supabase.db
      .from('questions')
      .select('*, answers(*)')
      .or(`id.eq.${familyId},parent_id.eq.${familyId}`)
      .is('deleted_at', null)
      .order('version', { ascending: false });

    if (error || !data) return [];
    return data;
  }

  /**
   * Creates a clean new Draft version (v+1) from a frozen Approved or Testing question
   * so production items and psychometric records are NEVER mutated in-place.
   */
  async branchNewDraftVersion(sourceQuestion: any, reason: string = 'Created draft revision from released question'): Promise<{ ok: boolean; newQuestion?: any; error?: string }> {
    const user = this.supabase.currentUser();
    if (!user) return { ok: false, error: 'Not authenticated' };

    const familyId = sourceQuestion.parent_id || sourceQuestion.id;

    // Find max version across family
    const { data: latest } = await this.supabase.db
      .from('questions')
      .select('version')
      .or(`id.eq.${familyId},parent_id.eq.${familyId}`)
      .order('version', { ascending: false })
      .limit(1);

    const nextVersion = (latest?.[0]?.version || sourceQuestion.version || 1) + 1;
    const nowIso = new Date().toISOString();

    const sourceMeta = sourceQuestion.metadata || {};
    const newMeta: Record<string, any> = {
      ...sourceMeta,
      author_id: sourceMeta.author_id || sourceQuestion.created_by,
      author_name: sourceMeta.author_name || '',
      branched_from_id: sourceQuestion.id,
      branched_from_version: sourceQuestion.version || 1,
      modified_by: this.supabase.currentUserName,
      modified_by_email: user.email,
      modified_at: nowIso,
      reviews: [] // New version starts with clean review state
    };
    // Preserve moodle_id_number & moodle_question_id so Moodle updates in place,
    // but clear sync/release markers so the new version is always recognized as needing release.
    delete newMeta['moodle_synced_hash'];
    delete newMeta['moodle_released_at'];
    delete newMeta['moodle_released_exam'];
    delete newMeta['approved_at'];
    delete newMeta['approved_by'];
    delete newMeta['approved_by_id'];

    const { data: created, error: insErr } = await this.supabase.db
      .from('questions')
      .insert({
        name: sourceQuestion.name,
        question_text: sourceQuestion.question_text,
        general_feedback: sourceQuestion.general_feedback || null,
        qtype: sourceQuestion.qtype,
        version: nextVersion,
        status: 'draft',
        parent_id: familyId,
        created_by: user.id,
        category_id: sourceQuestion.category_id || null,
        penalty: sourceQuestion.penalty ?? 0.3333333,
        default_grade: sourceQuestion.default_grade ?? 1,
        metadata: newMeta
      })
      .select()
      .single();

    if (insErr || !created) {
      return { ok: false, error: insErr?.message || 'Failed to branch new version' };
    }

    // Clone answers (fixing any corrupted fraction=1 on the fly)
    const { data: answers } = await this.supabase.db
      .from('answers')
      .select('*')
      .eq('question_id', sourceQuestion.id);

    if (answers && answers.length > 0) {
      const clonedAnswers = answers.map((a: any) => ({
        question_id: created.id,
        answer_text: a.answer_text,
        fraction: Number(a.fraction) === 1 ? 100 : a.fraction,
        feedback: a.feedback,
        x: a.x,
        y: a.y
      }));
      await this.supabase.db.from('answers').insert(clonedAnswers);
    }

    await this.logAuditEvent({
      familyId,
      questionId: created.id,
      action: 'version_branched',
      fromStatus: sourceQuestion.status,
      toStatus: 'draft',
      diffJson: { from_version: sourceQuestion.version || 1, to_version: nextVersion },
      reason
    });

    return { ok: true, newQuestion: created };
  }

  /**
   * 1-click Edit helper: returns an existing editable Draft/Rejected version in the same family
   * (avoiding duplicate v3/v4 drafts), or branches a new Draft v+1 preserving Moodle linkage.
   */
  async getOrCreateEditableDraft(
    sourceQuestion: any,
    reason = 'Opened for editing'
  ): Promise<{ ok: boolean; draftId?: string; reused?: boolean; error?: string }> {
    if (!sourceQuestion?.id) return { ok: false, error: 'Invalid question' };

    if (sourceQuestion.status === 'draft' || sourceQuestion.status === 'rejected') {
      return { ok: true, draftId: String(sourceQuestion.id), reused: true };
    }

    const familyId = sourceQuestion.parent_id || sourceQuestion.id;
    const { data: existingDrafts } = await this.supabase.db
      .from('questions')
      .select('id, version, status')
      .or(`id.eq.${familyId},parent_id.eq.${familyId}`)
      .is('deleted_at', null)
      .in('status', ['draft', 'rejected'])
      .order('version', { ascending: false })
      .limit(1);

    if (existingDrafts && existingDrafts.length > 0 && existingDrafts[0]?.id) {
      return { ok: true, draftId: String(existingDrafts[0].id), reused: true };
    }

    const res = await this.branchNewDraftVersion(sourceQuestion, reason);
    if (!res.ok || !res.newQuestion?.id) {
      return { ok: false, error: res.error || 'Could not create editable draft' };
    }
    return { ok: true, draftId: String(res.newQuestion.id), reused: false };
  }
}
