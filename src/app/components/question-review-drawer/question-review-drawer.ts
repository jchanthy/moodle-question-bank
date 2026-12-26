import { Component, EventEmitter, Input, OnChanges, Output, SimpleChanges, computed, inject, signal } from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DialogModule } from 'primeng/dialog';
import {
  QuestionQualityService,
  QualityGateReport,
  DiffToken,
  QUALITY_RUBRIC_CRITERIA
} from '../../services/question-quality.service';
import {
  QuestionCollaborationService,
  QuestionComment,
  QuestionReview,
  QuestionAuditLog,
  CommentAnchorType,
  CommentSeverity,
  ReviewDecision,
  ReviewStage
} from '../../services/question-collaboration.service';
import { KhmerSpellCheckService } from '../../services/khmer-spellcheck.service';
import { PreTestService, DistractorAnalysisResult } from '../../services/pre-test.service';
import { SupabaseService } from '../../services/supabase.service';
import { LoadingIconComponent } from '../loading-icon/loading-icon';
import { environment } from '../../../environments/environment';

export type ReviewDrawerTab = 'quality' | 'comments' | 'diff' | 'audit' | 'psychometrics';

@Component({
  selector: 'app-question-review-drawer',
  standalone: true,
  imports: [CommonModule, FormsModule, DialogModule, DatePipe, LoadingIconComponent],
  templateUrl: './question-review-drawer.html'
})
export class QuestionReviewDrawerComponent implements OnChanges {
  readonly testPoolEnabled = environment.features.testPool;
  private qualityService = inject(QuestionQualityService);
  private collabService = inject(QuestionCollaborationService);
  private spellService = inject(KhmerSpellCheckService);
  private preTestService = inject(PreTestService);
  private supabase = inject(SupabaseService);

  @Input() visible = false;
  @Output() visibleChange = new EventEmitter<boolean>();

  @Input() question: any | null = null;
  @Input() siblingQuestions: any[] = [];
  @Input() assignedReviewerCount = 1;
  @Input() reviewStage: ReviewStage = 'subject_peer';
  @Input() canReview = true;
  @Input() initialTab: ReviewDrawerTab = 'quality';

  @Output() statusChanged = new EventEmitter<{ questionId: string; newStatus: string; message: string }>();
  @Output() versionBranched = new EventEmitter<{ newQuestionId: string }>();
  @Output() commentsUpdated = new EventEmitter<{ questionId: string; openBlockers: number }>();

  activeTab = signal<ReviewDrawerTab>('quality');
  loadingData = signal(false);
  submittingReview = signal(false);
  postingComment = signal(false);
  branching = signal(false);

  // Collaborative State
  comments = signal<QuestionComment[]>([]);
  reviews = signal<QuestionReview[]>([]);
  auditLogs = signal<QuestionAuditLog[]>([]);
  versionFamily = signal<any[]>([]);
  distractorData = signal<DistractorAnalysisResult | null>(null);

  // Mobile question toggle
  showMobileQuestion = signal(false);

  // Selected "About" target in composer ('all' | 'stem' | 'feedback' | 'choice:<id>')
  selectedAboutTarget = signal<string>('all');

  // 1-to-5 Rubric rating state (5 criteria -> max 25 -> * 4 = 100%)
  readonly ratingCriteria = [
    { key: 'clarity', label: 'The words are clear' },
    { key: 'correct_key', label: 'The correct answer is right' },
    { key: 'distractors', label: 'The wrong answers look possible' },
    { key: 'level', label: 'The level is right for students' },
    { key: 'outcome', label: 'It matches the learning outcome' }
  ];
  rubricRatings = signal<number[]>([4, 4, 4, 4, 4]);

  rubricPercent = computed(() => {
    const sum = this.rubricRatings().reduce((a, b) => a + b, 0);
    return sum * 4;
  });

  // Comment composer state
  commentFilter = signal<'all' | 'open_blockers' | 'resolved'>('all');
  newCommentBody = signal('');
  newCommentAnchorType = signal<CommentAnchorType>('general');
  newCommentAnchorId = signal<string>('');
  newCommentSeverity = signal<CommentSeverity>('suggestion');
  replyingToCommentId = signal<string | null>(null);

  // Rubric state
  readonly rubricCriteria = QUALITY_RUBRIC_CRITERIA;
  rubricChecks = signal<Record<string, boolean>>({});
  reviewSummary = signal('');
  feedbackBanner = signal<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Diff version selectors
  diffLeftVersionId = signal<string>('');
  diffRightVersionId = signal<string>('');

  // Computed metrics
  openCommentsCount = computed(() =>
    this.comments().filter(c => !c.resolved_at).length
  );

  resolvedCommentsCount = computed(() =>
    this.comments().filter(c => !!c.resolved_at).length
  );

  openBlockerCount = computed(() =>
    this.comments().filter(c => c.severity === 'blocker' && !c.resolved_at).length
  );

  severityHelpText = computed(() => {
    const sev = this.newCommentSeverity();
    if (sev === 'blocker') return 'The question should not be approved until this is solved.';
    if (sev === 'suggestion') return 'A good idea, but the teacher can decide.';
    return 'Only information. Nothing needs to change.';
  });

  footerStatusText = computed(() => {
    const must = this.openBlockerCount();
    if (must > 0) {
      return `${must} ${must === 1 ? 'comment' : 'comments'} must be fixed before you approve.`;
    }
    const open = this.openCommentsCount();
    if (open > 0) {
      return `${open} open ${open === 1 ? 'comment' : 'comments'}. Nothing must be fixed.`;
    }
    return 'All comments are solved.';
  });

  aboutOptions = computed(() => {
    const q = this.question;
    const opts: Array<{ value: string; label: string }> = [
      { value: 'all', label: 'The whole question' },
      { value: 'stem', label: 'Question text' }
    ];
    const answers = q?.answers || [];
    answers.forEach((a: any, idx: number) => {
      opts.push({ value: `choice:${a.id || idx}`, label: `Answer ${idx + 1}` });
    });
    opts.push({ value: 'feedback', label: 'General feedback' });
    return opts;
  });

  automaticCheckItems = computed(() => {
    const report = this.qualityReport();
    const items: Array<{ ok: boolean; text: string }> = [];
    report.blockers.forEach(b => items.push({ ok: false, text: b.detail || b.title }));
    report.warnings.forEach(w => items.push({ ok: false, text: w.detail || w.title }));
    if (items.length === 0) {
      items.push({ ok: true, text: 'No spelling errors found' });
      items.push({ ok: true, text: 'Correct answers add up to 100%' });
      items.push({ ok: true, text: 'Question structure looks complete' });
      items.push({ ok: true, text: 'Ready for exam review' });
    } else {
      if (!report.blockers.some(b => (b.title + b.detail).toLowerCase().includes('spell'))) {
        items.push({ ok: true, text: 'No spelling errors found' });
      }
      if (!report.blockers.some(b => (b.title + b.detail).toLowerCase().includes('100%') || (b.title + b.detail).toLowerCase().includes('fraction'))) {
        items.push({ ok: true, text: 'Correct answers add up to 100%' });
      }
    }
    return items;
  });

  historyTimeline = computed(() => {
    const versions = this.versionFamily();
    const logs = this.auditLogs();
    const events: Array<{ title: string; by: string; what?: string; was?: string; now?: string }> = [];

    // Version diffs (newest first)
    for (let i = 0; i < versions.length; i++) {
      const curr = versions[i];
      const prev = versions[i + 1];
      const who = curr.metadata?.modified_by || curr.metadata?.author_name || 'Teacher';
      const when = curr.updated_at || curr.created_at;
      const dateStr = when ? new Date(when).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
      const byLine = dateStr ? `${who}, ${dateStr}` : who;

      if (prev) {
        const prevText = this.getPlain(prev.question_text);
        const currText = this.getPlain(curr.question_text);
        if (prevText !== currText) {
          events.push({
            title: `Version ${curr.version || versions.length - i}`,
            by: byLine,
            what: 'Question text',
            was: prevText,
            now: currText
          });
          continue;
        }
      }
      events.push({
        title: `Version ${curr.version || versions.length - i}`,
        by: i === versions.length - 1 ? `Written by ${byLine}` : byLine
      });
    }

    // Add recent audit logs if no versions or as extra context
    if (events.length === 0) {
      logs.forEach(log => {
        const dateStr = log.created_at ? new Date(log.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
        events.push({
          title: log.action.replace(/_/g, ' '),
          by: `${log.actor_name || 'User'}${dateStr ? ', ' + dateStr : ''}`
        });
      });
    }

    return events;
  });

  filteredComments = computed(() => {
    const filter = this.commentFilter();
    const list = this.comments();
    if (filter === 'open_blockers') {
      return list.filter(c => c.severity === 'blocker' && !c.resolved_at);
    }
    if (filter === 'resolved') {
      return list.filter(c => !!c.resolved_at);
    }
    return list;
  });

  topLevelComments = computed(() =>
    this.filteredComments().filter(c => !c.parent_comment_id)
  );

  getReplies(parentId: string): QuestionComment[] {
    return this.comments().filter(c => c.parent_comment_id === parentId);
  }

  qualityReport = computed<QualityGateReport>(() => {
    const q = this.question;
    if (!q) {
      return { score: 0, passed: false, blockers: [], warnings: [] };
    }
    const plainText = this.qualityService.stripHtml(q.question_text);
    const spellReport = this.spellService.isLoaded() ? this.spellService.checkText(plainText) : null;
    return this.qualityService.evaluateQuestionQuality({
      question: q,
      answers: q.answers || [],
      spellReport,
      openBlockerComments: this.openBlockerCount(),
      siblingQuestions: this.siblingQuestions || []
    });
  });

  isCurrentUserAuthor = computed(() => {
    const uid = this.supabase.currentUser()?.id;
    const q = this.question;
    if (!uid || !q) return false;
    const authorId = q.metadata?.author_id || q.created_by;
    return authorId === uid;
  });

  isAdminFinalAudit = computed(() => {
    const role = this.supabase.currentUserRole();
    return (role === 'admin' || role === 'super_admin') && this.reviewStage === 'final_audit';
  });

  canSelfApproveBlocked = computed(() =>
    this.isCurrentUserAuthor() && !this.isAdminFinalAudit()
  );

  requiredRubricMet = computed(() => {
    const checks = this.rubricChecks();
    return this.rubricCriteria.filter(c => c.required).every(c => !!checks[c.key]);
  });

  activeApprovalsCount = computed(() =>
    new Set(this.reviews().filter(r => r.decision === 'approved' && !r.is_stale).map(r => r.reviewer_id)).size
  );

  staleReviewsCount = computed(() =>
    this.reviews().filter(r => r.is_stale).length
  );

  diffLeftVersion = computed(() =>
    this.versionFamily().find(v => v.id === this.diffLeftVersionId()) || null
  );

  diffRightVersion = computed(() =>
    this.versionFamily().find(v => v.id === this.diffRightVersionId()) || null
  );

  stemDiffTokens = computed<DiffToken[]>(() => {
    const left = this.diffLeftVersion();
    const right = this.diffRightVersion();
    if (!left || !right) return [];
    return this.qualityService.computeWordDiff(left.question_text, right.question_text);
  });

  feedbackDiffTokens = computed<DiffToken[]>(() => {
    const left = this.diffLeftVersion();
    const right = this.diffRightVersion();
    if (!left || !right) return [];
    return this.qualityService.computeWordDiff(left.general_feedback, right.general_feedback);
  });

  ngOnChanges(changes: SimpleChanges) {
    if ((changes['visible'] || changes['question']) && this.visible && this.question) {
      let tab: ReviewDrawerTab = this.initialTab === 'audit' ? 'diff' : (this.initialTab || 'comments');
      if (tab === 'psychometrics' && !this.testPoolEnabled) {
        tab = 'quality';
      }
      this.activeTab.set(tab);
      this.showMobileQuestion.set(false);
      this.selectedAboutTarget.set('all');
      this.newCommentAnchorType.set('general');
      this.newCommentAnchorId.set('');
      this.newCommentSeverity.set('suggestion');
      this.feedbackBanner.set(null);
      this.resetRubric();
      this.loadAllPanelData();
    }
  }

  onHide() {
    this.visible = false;
    this.visibleChange.emit(false);
  }

  setAboutTarget(value: string) {
    this.selectedAboutTarget.set(value);
    if (value === 'all') {
      this.newCommentAnchorType.set('general');
      this.newCommentAnchorId.set('');
    } else if (value === 'stem') {
      this.newCommentAnchorType.set('stem');
      this.newCommentAnchorId.set('');
    } else if (value === 'feedback') {
      this.newCommentAnchorType.set('feedback');
      this.newCommentAnchorId.set('');
    } else if (value.startsWith('choice:')) {
      this.newCommentAnchorType.set('choice');
      this.newCommentAnchorId.set(value.slice('choice:'.length));
    }
  }

  focusCommentPart(target: string) {
    this.activeTab.set('comments');
    this.setAboutTarget(target);
    this.showMobileQuestion.set(false);
  }

  getOpenCommentCountForPart(target: string): number {
    const open = this.comments().filter(c => !c.resolved_at);
    if (target === 'stem') {
      return open.filter(c => c.anchor_type === 'stem').length;
    }
    if (target.startsWith('choice:')) {
      const id = target.slice('choice:'.length);
      return open.filter(c => c.anchor_type === 'choice' && String(c.anchor_id || '') === id).length;
    }
    return 0;
  }

  setRubricRating(index: number, mark: number) {
    this.rubricRatings.update(arr => arr.map((v, i) => (i === index ? mark : v)));
  }

  getQuestionStatusLabel(): string {
    const status = this.question?.status;
    if (status === 'pending_review') return 'waiting for review';
    if (status === 'approved') return 'ready for release';
    if (status === 'released') return 'in Moodle';
    if (status === 'rejected') return 'sent back';
    if (status === 'testing') return 'in test pool';
    return 'draft';
  }

  getQuestionTypeLabel(): string {
    const qtype = this.question?.qtype;
    if (qtype === 'multichoice') return 'Multiple choice';
    if (qtype === 'truefalse') return 'True or false';
    if (qtype === 'shortanswer') return 'Short answer';
    if (qtype === 'essay') return 'Essay';
    if (qtype === 'match' || qtype === 'matching') return 'Matching';
    return qtype || 'Question';
  }

  getAuthorDisplayName(): string {
    return this.question?.metadata?.author_name || this.question?.metadata?.author_email || 'Teacher';
  }

  formatAnswerStatus(ans: any): string {
    const frac = Number(ans?.fraction || 0);
    if (frac > 0) {
      const pct = Number((frac * 100).toFixed(5));
      return `Correct, ${pct}%`;
    }
    if (frac < 0) {
      const pct = Number((frac * 100).toFixed(5));
      return `Wrong, ${pct}%`;
    }
    return 'Wrong';
  }

  formatCommentPlace(c: QuestionComment): string {
    if (c.anchor_type === 'stem') return 'Question text';
    if (c.anchor_type === 'feedback') return 'General feedback';
    if (c.anchor_type === 'choice') {
      if (c.anchor_label) return c.anchor_label;
      const answers = this.question?.answers || [];
      const idx = answers.findIndex((a: any, i: number) => String(a.id || i) === String(c.anchor_id || ''));
      return idx >= 0 ? `Answer ${idx + 1}` : 'Answer choice';
    }
    return 'The whole question';
  }

  formatCommentKind(c: QuestionComment): string {
    if (c.resolved_at) return 'Solved';
    if (c.severity === 'blocker') return 'Must fix';
    if (c.severity === 'suggestion') return 'Suggestion';
    return 'Note';
  }

  getDistractorTip(opt: { is_correct: boolean; pick_count: number; pick_pct: number }, totalN: number): string {
    if (totalN === 0) return '';
    if (!opt.is_correct && opt.pick_count === 0) {
      return 'Nobody chose this wrong answer. It may be too easy to see. Write one that looks more possible.';
    }
    if (opt.is_correct && opt.pick_pct < 50) {
      return 'Less than half of the people chose this correct answer. Check that it is clear.';
    }
    return '';
  }

  private resetRubric() {
    const init: Record<string, boolean> = {};
    this.rubricCriteria.forEach(c => (init[c.key] = false));
    this.rubricChecks.set(init);
    this.reviewSummary.set('');
  }

  toggleRubric(key: string) {
    this.rubricChecks.update(prev => ({ ...prev, [key]: !prev[key] }));
  }

  async loadAllPanelData() {
    const q = this.question;
    if (!q) return;

    this.loadingData.set(true);
    const familyId = q.parent_id || q.id;
    try {
      const [comments, reviews, auditLogs, versions, distractor] = await Promise.all([
        this.collabService.loadComments(q.id, familyId, q.metadata?.comments || []),
        this.collabService.loadReviews(q.id, q.metadata),
        this.collabService.loadAuditLogs(familyId),
        this.collabService.loadVersionFamily(familyId),
        this.testPoolEnabled
          ? this.preTestService.getDistractorAnalysis(q.id)
          : Promise.resolve(null)
      ]);

      this.comments.set(comments);
      this.reviews.set(reviews);
      this.auditLogs.set(auditLogs);
      this.versionFamily.set(versions);
      this.distractorData.set(distractor);

      // Default Diff selection: compare current version (right) vs previous version (left)
      if (versions.length >= 2) {
        this.diffRightVersionId.set(versions[0].id);
        this.diffLeftVersionId.set(versions[1].id);
      } else if (versions.length === 1) {
        this.diffRightVersionId.set(versions[0].id);
        this.diffLeftVersionId.set(versions[0].id);
      }

      // Restore current user's previous rubric checks if they already reviewed this version
      const uid = this.supabase.currentUser()?.id;
      const myPrev = reviews.find(r => r.reviewer_id === uid && !r.is_stale);
      if (myPrev?.rubric_scores) {
        this.rubricChecks.set({ ...this.rubricChecks(), ...myPrev.rubric_scores });
        this.reviewSummary.set(myPrev.summary || '');
      }
    } finally {
      this.loadingData.set(false);
    }
  }

  async postComment() {
    const q = this.question;
    const body = this.newCommentBody().trim();
    if (!q || !body) return;

    this.postingComment.set(true);
    this.feedbackBanner.set(null);
    try {
      const anchorType = this.newCommentAnchorType();
      let anchorId: string | null = null;
      let anchorLabel: string | null = null;

      if (anchorType === 'choice' && this.newCommentAnchorId()) {
        anchorId = this.newCommentAnchorId();
        const ansIdx = (q.answers || []).findIndex((a: any) => a.id === anchorId);
        if (ansIdx !== -1) {
          const letter = String.fromCharCode(65 + ansIdx);
          const snippet = this.qualityService.stripHtml(q.answers[ansIdx].answer_text).slice(0, 35);
          anchorLabel = `Choice ${letter}: ${snippet}`;
        }
      } else if (anchorType === 'stem') {
        anchorLabel = 'Question Stem';
      } else if (anchorType === 'feedback') {
        anchorLabel = 'General Feedback';
      }

      const res = await this.collabService.addComment({
        questionId: q.id,
        familyId: q.parent_id || q.id,
        body,
        anchorType,
        anchorId,
        anchorLabel,
        severity: this.newCommentSeverity(),
        parentCommentId: this.replyingToCommentId(),
        currentMetadata: q.metadata
      });

      if (!res.ok) {
        this.feedbackBanner.set({ type: 'error', text: res.error || 'Failed to add comment.' });
        return;
      }

      this.newCommentBody.set('');
      this.selectedAboutTarget.set('all');
      this.newCommentAnchorType.set('general');
      this.newCommentAnchorId.set('');
      this.newCommentSeverity.set('suggestion');
      this.commentFilter.set('all');
      this.replyingToCommentId.set(null);
      await this.loadAllPanelData();
      this.commentsUpdated.emit({ questionId: q.id, openBlockers: this.openBlockerCount() });
    } finally {
      this.postingComment.set(false);
    }
  }

  async toggleResolveComment(c: QuestionComment) {
    const nextResolved = !c.resolved_at;
    const res = await this.collabService.setCommentResolved(c, nextResolved);
    if (!res.ok) {
      this.feedbackBanner.set({ type: 'error', text: res.error || 'Could not update comment status.' });
      return;
    }
    await this.loadAllPanelData();
    if (this.question) {
      this.commentsUpdated.emit({ questionId: this.question.id, openBlockers: this.openBlockerCount() });
    }
  }

  async submitDecision(decision: ReviewDecision) {
    const q = this.question;
    if (!q) return;

    this.feedbackBanner.set(null);

    if (decision === 'approved') {
      if (!this.qualityReport().passed) {
        this.feedbackBanner.set({
          type: 'error',
          text: `Cannot approve while ${this.qualityReport().blockers.length} pre-flight blocker(s) remain unresolved.`
        });
        return;
      }
      if (!this.requiredRubricMet()) {
        this.feedbackBanner.set({
          type: 'error',
          text: 'Please verify all required Quality Rubric criteria before approving.'
        });
        return;
      }
    }

    if ((decision === 'changes_requested' || decision === 'rejected') && !this.reviewSummary().trim()) {
      this.feedbackBanner.set({
        type: 'error',
        text: 'Please enter clear actionable feedback explaining what needs to be improved.'
      });
      return;
    }

    this.submittingReview.set(true);
    try {
      const res = await this.collabService.submitReview({
        questionId: q.id,
        familyId: q.parent_id || q.id,
        authorId: q.metadata?.author_id || q.created_by || null,
        currentStatus: q.status,
        decision,
        rubricScores: this.rubricChecks(),
        summary: this.reviewSummary().trim(),
        reviewStage: this.reviewStage,
        assignedReviewerCount: Math.max(1, this.assignedReviewerCount),
        openBlockerComments: this.openBlockerCount()
      });

      if (!res.ok) {
        this.feedbackBanner.set({ type: 'error', text: res.error || 'Review submission failed.' });
        return;
      }

      // If reviewer requested changes/rejected, also attach a blocker comment so author can track & resolve it
      if ((decision === 'changes_requested' || decision === 'rejected') && this.reviewSummary().trim()) {
        await this.collabService.addComment({
          questionId: q.id,
          familyId: q.parent_id || q.id,
          body: this.reviewSummary().trim(),
          anchorType: 'general',
          severity: 'blocker',
          currentMetadata: q.metadata
        });
      }

      let msg = '';
      if (decision === 'approved' && !res.quorum_met) {
        msg = `Your approval is recorded (${res.approved_count}/${res.required_count} reviewers). Waiting for remaining reviewers to complete quorum.`;
      } else if (decision === 'approved') {
        msg = `Quality quorum met! Question promoted to "${res.new_status === 'approved' ? 'Ready' : res.new_status}".`;
      } else if (decision === 'changes_requested') {
        msg = 'Changes requested with structured feedback. Returned to author for revision.';
      } else {
        msg = 'Question rejected with recorded audit feedback.';
      }

      this.feedbackBanner.set({ type: 'success', text: msg });
      await this.loadAllPanelData();
      this.statusChanged.emit({ questionId: q.id, newStatus: res.new_status, message: msg });
    } finally {
      this.submittingReview.set(false);
    }
  }

  async createDraftRevision() {
    const q = this.question;
    if (!q) return;
    this.branching.set(true);
    this.feedbackBanner.set(null);
    try {
      const res = await this.collabService.branchNewDraftVersion(q);
      if (!res.ok || !res.newQuestion) {
        this.feedbackBanner.set({ type: 'error', text: res.error || 'Could not create new draft version.' });
        return;
      }
      this.feedbackBanner.set({
        type: 'success',
        text: `Created Draft v${res.newQuestion.version}. Original Released v${q.version} remains frozen in production.`
      });
      this.versionBranched.emit({ newQuestionId: res.newQuestion.id });
    } finally {
      this.branching.set(false);
    }
  }

  getChoiceLetter(idx: number): string {
    return String.fromCharCode(65 + idx);
  }

  getPlain(html: string | null | undefined): string {
    return this.qualityService.stripHtml(html);
  }

  getDistractorFlag(opt: { is_correct: boolean; pick_pct: number; top_group_picks: number; bottom_group_picks: number }, totalN: number): { label: string; css: string } | null {
    if (totalN < 5) return null;
    if (!opt.is_correct && opt.pick_pct < 5) {
      return { label: 'Non-functioning (<5%)', css: 'bg-amber-100 text-amber-800 border-amber-300' };
    }
    if (!opt.is_correct && opt.top_group_picks > opt.bottom_group_picks && opt.top_group_picks >= 2) {
      return { label: 'Misleading (Top > Bottom)', css: 'bg-rose-100 text-rose-800 border-rose-300' };
    }
    if (opt.is_correct && opt.bottom_group_picks > opt.top_group_picks) {
      return { label: 'Possible Miskey!', css: 'bg-rose-600 text-white border-rose-700' };
    }
    return null;
  }
}
