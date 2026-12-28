import { Component, inject, signal, computed, effect, OnInit, OnDestroy, HostListener, ElementRef, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule, ReactiveFormsModule, FormBuilder, Validators, FormArray, FormGroup } from '@angular/forms';
import { SupabaseService } from '../services/supabase.service';
import { ImportExportService, normalizeSpecialGlyphs } from '../services/import-export.service';
import { Router, ActivatedRoute, RouterModule } from '@angular/router';
import { NotificationService } from '../services/notification.service';
import { KhmerSpellCheckService, SpellCheckToken, SpellCheckReport, SophatTerm } from '../services/khmer-spellcheck.service';
import { QuestionQualityService, QualityGateReport, BLOOM_LEVELS } from '../services/question-quality.service';
import { QuestionCollaborationService } from '../services/question-collaboration.service';
import { MoodleSyncService } from '../services/moodle-sync.service';
import { debounceTime } from 'rxjs/operators';
import { Subscription } from 'rxjs';

import { AutoComplete } from 'primeng/autocomplete';
import { SelectModule } from 'primeng/select';
import { LoadingIconComponent } from '../components/loading-icon/loading-icon';
import { environment } from '../../environments/environment';

@Component({
  selector: 'app-question-form',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule, RouterModule, AutoComplete, SelectModule, LoadingIconComponent],
  templateUrl: './question-form.html',
  styleUrl: './question-form.css'
})
export class QuestionFormComponent implements OnInit, OnDestroy {
  private fb = inject(FormBuilder);
  public supabase = inject(SupabaseService);
  private importExport = inject(ImportExportService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  public notificationService = inject(NotificationService);
  public spellCheckService = inject(KhmerSpellCheckService);
  public qualityService = inject(QuestionQualityService);
  private collabService = inject(QuestionCollaborationService);
  private moodleSync = inject(MoodleSyncService);
  readonly bloomLevels = BLOOM_LEVELS;
  loadedRowVersion = signal<number | null>(null);
  loadedUpdatedAt = signal<string | null>(null);
  loadedMetadata = signal<Record<string, any>>({});
  linkedMoodleTarget = computed(() => this.moodleSync.getLinkedMoodleTarget(this.loadedMetadata()));
  savingMoodleUpdate = signal(false);
  private lastSavedTargetId: string | null = null;

  loading = signal(false);
  uploading = signal(false);
  isDragging = signal(false);
  imagePreview = signal<string | null>(null);
  get isAdmin(): boolean {
    const role = this.supabase.currentUserRole();
    return role === 'admin' || role === 'super_admin';
  }

  get isAssistant(): boolean {
    return this.supabase.currentUserRole() === 'assistant_teacher';
  }

  get isTeacher(): boolean {
    return this.supabase.currentUserRole() === 'teacher';
  }
  
  get isAssignedReviewer(): boolean {
    const user = this.supabase.currentUser();
    if (!user) return false;
    
    const meta = this.questionMetadata();
    
    // Check primary assignment
    if (meta?.assigned_to_id === user.id) return true;
    
    // Check multi-reviewer list
    if (Array.isArray(meta?.assigned_reviewers)) {
      return meta.assigned_reviewers.some((r: any) => r.id === user.id);
    }
    
    return false;
  }

  get displayStatus(): string {
    const status = this.questionForm.get('status')?.value;
    if (status === 'approved') return 'Ready';
    return status ? status.replace(/_/g, ' ').charAt(0).toUpperCase() + status.slice(1).replace(/_/g, ' ') : '';
  }

  withdrawing = signal(false);

  get canWithdrawToDraft(): boolean {
    if (!this.editMode() || !this.questionId()) return false;
    const status = this.questionForm.get('status')?.value;
    const user = this.supabase.currentUser();
    const authorId = this.questionAuthorId();
    const isAuthor = !!user && (
      authorId === user.id ||
      (!!user.email && (this.questionMetadata()?.author_email || '').toLowerCase() === user.email.toLowerCase())
    );
    return isAuthor && (status === 'pending_review' || status === 'pending_teacher_review' || status === 'assigned');
  }

  async withdrawToDraft() {
    const qId = this.questionId();
    if (!qId || !this.canWithdrawToDraft) return;
    this.withdrawing.set(true);
    try {
      const { error } = await this.supabase.db
        .from('questions')
        .update({ status: 'draft', updated_at: new Date().toISOString() })
        .eq('id', qId);

      if (error) {
        this.showToast('Failed to withdraw: ' + error.message, 'error');
        return;
      }

      this.questionForm.get('status')?.setValue('draft', { emitEvent: false });
      this.isLocked.set(false);
      this.questionForm.enable({ emitEvent: false });
      this.showToast('Withdrawn to Draft — you can now edit and resubmit.', 'success');
    } finally {
      this.withdrawing.set(false);
    }
  }

  get lockReason(): string {
    const status = this.questionForm.get('status')?.value;
    const authorId = this.questionAuthorId();
    const user = this.supabase.currentUser();
    const isAuthor = authorId === user?.id;

    if (status === 'draft' && !isAuthor) {
      return 'This is a private draft belonging to the question author and cannot be edited.';
    }
    if (status === 'pending_review' || status === 'assigned') {
      return isAuthor
        ? 'Submitted for Admin Review (read-only). Click "Withdraw to Draft" to make changes and resubmit.'
        : 'Currently in Admin Review — only Admins can edit questions at this stage.';
    }
    if (status === 'pending_teacher_review') {
      return 'Submitted for Teacher Review (read-only). Click "Withdraw to Draft" to make changes.';
    }
    if (status === 'testing') {
      return environment.features.testPool
        ? 'Currently in the Pre-Testing Pool for live calibration — only Admins can edit.'
        : 'Currently locked for Admin review — only Admins can edit.';
    }
    if (status === 'approved') {
      return 'This question is Approved (Ready) and frozen. Create a Draft v+1 from QA Review to revise it.';
    }
    return 'This question is currently locked for editing.';
  }

  showToast(message: string, type: 'success' | 'error' | 'info' = 'success') {
    this.notification.set({ message, type });
    setTimeout(() => this.notification.set(null), 4000);
  }

  get currentTeacher(): string {
    return this.supabase.currentUserName;
  }

  editMode = signal(false);
  isLocked = signal(false);
  questionAuthorId = signal<string | null>(null);
  availableVersions = signal<any[]>([]); // To store all versions of this question family
  showImageUpload = signal(false);
  activeDraggingIndex = signal<number | null>(null);
  selectedDropPinIndex = signal<number | null>(null);
  designerImgDims = signal<{ w: number; h: number }>({ w: 0, h: 0 });
  previewDdImageZones = signal<Record<number, string>>({});
  previewDraggingDdImage = signal<string | null>(null);
  previewDdwtosSlots = signal<Record<number, string>>({});
  previewDraggingDdwtos = signal<string | null>(null);
  previewMatchPicks = signal<Record<number, string>>({});
  previewShortText = signal<string>('');
  isPreviewMode = signal(false);
  studentPlacement = signal<Record<number, { x: number, y: number } | null>>({});
  questionId = signal<string | null>(null);
  versions = signal<any[]>([]);
  notification = signal<{ message: string, type: 'success' | 'error' | 'info' } | null>(null);
  formCategories = signal<{ id: string; name: string; depth: number; fullPath: string }[]>([]);
  showNewCategory = signal(false);
  newCategoryName = signal('');
  newCategoryParent = signal<string | null>(null);
  newCategoryIsGlobal = signal(false);
  creatingCategory = signal(false);
  questionMetadata = signal<any>({});
  
  // Difficulty Level Selection Mapped to Tags (Easy = L1, Medium = L2, Hard = L3)
  difficulty = signal<string>('');

  // --- REDESIGNED 3-STEP WIZARD STATE ---
  showHeaderMenu = signal(false);
  showProfileMenu = signal(false);
  wizardStep = signal<1 | 2 | 3>(1);

  async signOut() {
    this.showHeaderMenu.set(false);
    this.showProfileMenu.set(false);
    await this.supabase.db.auth.signOut();
    this.router.navigate(['/auth']);
  }
  customScoresMode = signal(false);
  expandedAnswerFeedback = signal<Set<number>>(new Set());
  formTick = signal(0);
  spellCheckNotice = signal<string | null>(null);
  submitErrorMessage = signal<string | null>(null);

  readonly customFractionChoices = [
    { label: '100% (Correct)', value: 100 },
    { label: '50%', value: 50 },
    { label: '33.33333%', value: 33.33333 },
    { label: '25%', value: 25 },
    { label: '20%', value: 20 },
    { label: '0% (Wrong)', value: 0 },
    { label: '−25% (Penalty)', value: -25 },
    { label: '−33.33333% (Penalty)', value: -33.33333 },
    { label: '−50% (Penalty)', value: -50 },
    { label: '−100% (Penalty)', value: -100 }
  ];

  private bumpFormTick() {
    this.formTick.update(v => v + 1);
  }

  private stripWizardHtml(html: any): string {
    return String(html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  }

  wizardChecklist = computed(() => {
    this.formTick();
    const raw = this.questionForm.getRawValue();
    const qtype = raw.qtype || 'multichoice';
    const hasQuestion = this.stripWizardHtml(raw.question_text).length > 0;
    const hasCategory = !!raw.category_id;

    const answers = (raw.answers || []) as any[];
    let hasAnswers = true;
    let hasCorrect = true;

    if (qtype === 'multichoice') {
      const filled = answers.filter(a => this.stripWizardHtml(a?.answer_text).length > 0 || !!a?.image_url);
      hasAnswers = filled.length >= 2;
      const sum = answers
        .filter(a => Number(a?.fraction || 0) > 0)
        .reduce((acc, a) => acc + Number(a?.fraction || 0), 0);
      hasCorrect = sum >= 99.5;
    } else if (qtype === 'truefalse') {
      hasAnswers = true;
      hasCorrect = answers.some(a => Number(a?.fraction || 0) > 0);
    } else if (qtype === 'shortanswer' || qtype === 'numerical') {
      hasAnswers = answers.some(a => this.stripWizardHtml(a?.answer_text).length > 0);
      hasCorrect = answers.some(a => Number(a?.fraction || 0) > 0 && this.stripWizardHtml(a?.answer_text).length > 0);
    } else if (qtype === 'match' || qtype === 'matching') {
      const pairs = answers.filter(a => this.stripWizardHtml(a?.match_subquestion).length > 0 && this.stripWizardHtml(a?.match_answer).length > 0);
      hasAnswers = pairs.length >= 2;
      hasCorrect = pairs.length >= 2;
    } else if (qtype === 'essay') {
      hasAnswers = true;
      hasCorrect = true;
    }

    return [
      { key: 'question', step: 1 as const, done: hasQuestion, label: 'Write the question' },
      { key: 'category', step: 1 as const, done: hasCategory, label: 'Choose a category' },
      { key: 'answers', step: 2 as const, done: hasAnswers, label: 'Write the answers' },
      { key: 'correct', step: 2 as const, done: hasCorrect, label: 'Mark the correct answer' }
    ];
  });

  wizardTips = computed(() => {
    this.formTick();
    const raw = this.questionForm.getRawValue();
    return [
      {
        key: 'feedback',
        step: 3 as const,
        done: this.stripWizardHtml(raw.general_feedback).length > 0,
        label: 'Explain the correct answer, so students learn from it'
      },
      {
        key: 'bloom',
        step: 3 as const,
        done: !!raw.bloom_level,
        label: 'Choose the thinking level'
      }
    ];
  });

  wizardStep1TodoCount = computed(() =>
    this.wizardChecklist().filter(item => item.step === 1 && !item.done).length
  );

  wizardStep2TodoCount = computed(() =>
    this.wizardChecklist().filter(item => item.step === 2 && !item.done).length
  );

  wizardFixCount = computed(() =>
    this.wizardChecklist().filter(item => !item.done).length
  );

  setWizardStep(step: 1 | 2 | 3) {
    this.wizardStep.set(step);
    this.isPreviewMode.set(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  setSingleAnswerMode(isSingle: boolean) {
    this.questionForm.get('single')?.setValue(isSingle);
    if (isSingle) {
      let keptFirst = false;
      this.answers.controls.forEach(ctrl => {
        const val = Number(ctrl.get('fraction')?.value || 0);
        if (val > 0 && !keptFirst) {
          ctrl.get('fraction')?.setValue(100, { emitEvent: false });
          keptFirst = true;
        } else if (val > 0) {
          ctrl.get('fraction')?.setValue(0, { emitEvent: false });
        }
      });
    } else {
      this.autoBalanceGrades(true);
    }
    this.bumpFormTick();
  }

  toggleAnswerFeedbackBox(index: number) {
    const next = new Set(this.expandedAnswerFeedback());
    if (next.has(index)) {
      next.delete(index);
    } else {
      next.add(index);
    }
    this.expandedAnswerFeedback.set(next);
  }

  isAnswerFeedbackOpen(index: number): boolean {
    if (this.expandedAnswerFeedback().has(index)) return true;
    const val = this.answers.at(index)?.get('feedback')?.value;
    return !!(val && String(val).trim().length > 0);
  }

  formatAnswerScoreLabel(index: number): string {
    const fraction = Number(this.answers.at(index)?.get('fraction')?.value || 0);
    if (fraction > 0) {
      const formatted = Number.isInteger(fraction) ? String(fraction) : String(Number(fraction.toFixed(2)));
      return `Correct, ${formatted}%`;
    }
    if (fraction < 0) {
      const abs = Math.abs(fraction);
      const formatted = Number.isInteger(abs) ? String(abs) : String(Number(abs.toFixed(2)));
      return `Wrong, \u2212${formatted}%`;
    }
    return 'Wrong';
  }

  showSpellPanel = signal(false);

  spellErrorItems = computed(() => {
    const items: {
      id: string;
      location: string;
      answerIndex: number | null;
      word: string;
      before: string;
      after: string;
      startIndex: number;
      endIndex: number;
      suggestions: string[];
    }[] = [];

    const qText = String(this.questionForm.get('question_text')?.value || '');
    const qReport = this.spellCheckReport();
    if (qReport) {
      for (const t of qReport.tokens) {
        if (!t.isValid && t.isKhmer && t.text.trim().length > 0) {
          const bStart = Math.max(0, t.startIndex - 18);
          const aEnd = Math.min(qText.length, t.endIndex + 22);
          items.push({
            id: `q_${t.startIndex}_${t.text}`,
            location: 'Question',
            answerIndex: null,
            word: t.text,
            before: (bStart > 0 ? '…' : '') + qText.slice(bStart, t.startIndex),
            after: qText.slice(t.endIndex, aEnd) + (aEnd < qText.length ? '…' : ''),
            startIndex: t.startIndex,
            endIndex: t.endIndex,
            suggestions: this.spellCheckService.getSuggestions(t.text, 4),
          });
        }
      }
    }

    const ansReports = this.answerSpellReports();
    ansReports.forEach((rep, idx) => {
      if (!rep) return;
      const aText = String(this.answers.at(idx)?.get('answer_text')?.value || '');
      for (const t of rep.tokens) {
        if (!t.isValid && t.isKhmer && t.text.trim().length > 0) {
          const bStart = Math.max(0, t.startIndex - 18);
          const aEnd = Math.min(aText.length, t.endIndex + 22);
          items.push({
            id: `a${idx}_${t.startIndex}_${t.text}`,
            location: `Answer ${idx + 1}`,
            answerIndex: idx,
            word: t.text,
            before: (bStart > 0 ? '…' : '') + aText.slice(bStart, t.startIndex),
            after: aText.slice(t.endIndex, aEnd) + (aEnd < aText.length ? '…' : ''),
            startIndex: t.startIndex,
            endIndex: t.endIndex,
            suggestions: this.spellCheckService.getSuggestions(t.text, 4),
          });
        }
      }
    });

    return items;
  });

  hasAnswerSpellErrors(index: number): boolean {
    const rep = this.answerSpellReports()[index];
    return !!(rep && rep.errorCount > 0);
  }

  getSpellHighlightTokens(report: SpellCheckReport | null): SpellCheckToken[] {
    return report?.tokens || [];
  }

  jumpToSpellError(answerIndex: number | null) {
    this.setWizardStep(answerIndex === null ? 1 : 2);
  }

  syncWizardSpellScroll(event: Event, key: 'q' | number) {
    const el = event.target as HTMLElement;
    const parent = el?.parentElement;
    if (!parent) return;
    const backdrop = parent.querySelector('.qf-spell-backdrop') as HTMLElement | null;
    if (!backdrop) return;
    if (key === 'q') {
      backdrop.scrollTop = el.scrollTop;
    } else {
      backdrop.scrollLeft = el.scrollLeft;
    }
  }

  applySpellFixItem(item: { answerIndex: number | null; word: string; startIndex: number; endIndex: number }, replacement: string) {
    if (item.answerIndex === null) {
      const ctrl = this.questionForm.get('question_text');
      const current = String(ctrl?.value || '');
      const updated = current.slice(0, item.startIndex) === current.slice(0, item.startIndex) && current.slice(item.startIndex, item.endIndex) === item.word
        ? current.slice(0, item.startIndex) + replacement + current.slice(item.endIndex)
        : current.replace(item.word, replacement);
      ctrl?.setValue(updated);
    } else {
      const ctrl = this.answers.at(item.answerIndex)?.get('answer_text');
      const current = String(ctrl?.value || '');
      const updated = current.slice(item.startIndex, item.endIndex) === item.word
        ? current.slice(0, item.startIndex) + replacement + current.slice(item.endIndex)
        : current.replace(item.word, replacement);
      ctrl?.setValue(updated);
    }
    this.runSpellCheck();
    const remaining = this.spellCheckErrorsCount();
    this.spellCheckNotice.set(
      remaining === 0
        ? 'All Khmer spelling errors fixed.'
        : `Found ${remaining} possible Khmer spelling ${remaining === 1 ? 'error' : 'errors'}.`
    );
  }

  keepSpellWord(word: string) {
    this.spellCheckService.addToCustomDictionary(word);
    this.runSpellCheck();
    const remaining = this.spellCheckErrorsCount();
    this.spellCheckNotice.set(
      remaining === 0
        ? 'No Khmer spelling errors found.'
        : `Found ${remaining} possible Khmer spelling ${remaining === 1 ? 'error' : 'errors'}.`
    );
  }

  triggerKhmerSpellCheck() {
    this.spellCheckActive.set(true);
    this.runSpellCheck();
    this.showSpellPanel.set(true);
    const total = this.spellCheckErrorsCount();
    if (total === 0) {
      this.spellCheckNotice.set('No Khmer spelling errors found.');
      this.showToast('No Khmer spelling errors found.', 'success');
    } else {
      this.spellCheckNotice.set(`Found ${total} possible Khmer spelling ${total === 1 ? 'error' : 'errors'}.`);
    }
  }

  ensureQuestionNameBeforeSave() {
    const nameCtrl = this.questionForm.get('name');
    const qText = this.stripWizardHtml(this.questionForm.get('question_text')?.value);
    if (nameCtrl && !String(nameCtrl.value || '').trim() && qText) {
      nameCtrl.setValue(qText.slice(0, 80), { emitEvent: false });
    }
  }
  
  // Preview Testing State
  studentSelectedAnswers = signal<number[]>([]);
  studentTextAnswer = signal<string>('');
  studentMatchAnswers = signal<Record<number, string>>({});
  previewMatchChoices = signal<string[]>([]);
  studentGapfillAnswers = signal<Record<number, string>>({});
  previewGapfillChoices = signal<string[]>([]);
  parsedGapfillSegments = signal<{ type: 'text' | 'gap'; content: string; gapIndex?: number; gapNumber?: number }[]>([]);
  previewResult = signal<{ isCorrect: boolean; feedback: string; grade: number } | null>(null);

  // Khmer Spell Check State
  spellCheckActive = signal(true);
  spellCheckReport = signal<SpellCheckReport | null>(null);
  answerSpellReports = signal<(SpellCheckReport | null)[]>([]);
  activeSuggestion = signal<{ token: SpellCheckToken; x: number; y: number; suggestions: string[]; answerIndex?: number; answerField?: string; cursorPos?: number } | null>(null);
  private lastActiveTextarea: HTMLTextAreaElement | null = null;
  private lastTextareaCaretPos: number | null = null;
  activeSelectionLookup = signal<{
    word: string;
    isValid: boolean;
    suggestions: string[];
    subWords: string[];
    definition: string | null;
    sophatTerm?: SophatTerm | null;
    sophatUrl?: string;
    url: string;
    x: number;
    y: number;
    placeAbove: boolean;
    activeTab: 'all' | 'spelling' | 'meaning';
  } | null>(null);
  questionSpellErrorsCount = computed(() => this.spellCheckReport()?.errorCount || 0);
  answersSpellErrorsCount = computed(() => this.answerSpellReports().reduce((acc, r) => acc + (r?.errorCount || 0), 0));
  spellCheckErrorsCount = computed(() => this.questionSpellErrorsCount() + this.answersSpellErrorsCount());

  @HostListener('document:mousedown', ['$event'])
  onDocumentMouseDown(event: MouseEvent) {
    const target = event.target as HTMLElement;
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') && event.detail === 1) {
      const el = target as HTMLTextAreaElement | HTMLInputElement;
      setTimeout(() => {
        this.lastTextareaCaretPos = el.selectionStart ?? null;
      }, 0);
    }
  }

  @HostListener('document:mouseup', ['$event'])
  onDocumentMouseUp(event?: MouseEvent) {
    const target = event?.target as HTMLElement;
    if (target?.closest('.dict-lookup-popup') || target?.closest('.spell-suggestion-popup')) {
      return;
    }
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') && event?.detail === 1) {
      const el = target as HTMLTextAreaElement | HTMLInputElement;
      if (el.selectionStart === el.selectionEnd) {
        this.lastTextareaCaretPos = el.selectionStart ?? null;
      }
    }
  }

  @HostListener('document:dblclick', ['$event'])
  onDocumentDoubleClick(_event: MouseEvent) {
    // Dictionary lookup popup on double-click disabled
  }

  closeSelectionLookup(event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    this.activeSelectionLookup.set(null);
  }

  selectSubWordInLookup(subWord: string, event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    const curr = this.activeSelectionLookup();
    if (!curr) return;
    const cleanWord = this.spellCheckService.cleanKhmer(subWord) || subWord.trim();
    const isValid = this.spellCheckService.isWordValid(cleanWord, true);
    const suggestions = !isValid ? this.spellCheckService.getSuggestions(cleanWord, 4) : [];
    const definition = this.spellCheckService.getDefinition(cleanWord);
    const url = this.spellCheckService.getDictionaryUrl(cleanWord);

    this.activeSelectionLookup.set({
      ...curr,
      word: cleanWord,
      isValid,
      suggestions,
      definition,
      url
    });
  }

  addWordToDictionaryFromLookup(word: string, event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    this.spellCheckService.addToCustomDictionary(word);
    this.runSpellCheck();
    const curr = this.activeSelectionLookup();
    if (curr) {
      this.activeSelectionLookup.set({
        ...curr,
        isValid: true,
        suggestions: []
      });
    }
    this.showToast(`បានបញ្ចូលពាក្យ «${word}» ទៅក្នុងវចនានុក្រមដោយជោគជ័យ`, 'success');
  }

  copyWordText(text: string, event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    navigator.clipboard.writeText(text).then(() => {
      this.showToast(`បានចម្លង «${text}»`, 'info');
    }).catch(() => {});
  }

  applySuggestionFromLookup(sug: string, event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    const curr = this.activeSelectionLookup();
    if (!curr) return;
    const word = curr.word;

    const currentQ = this.questionForm.get('question_text')?.value || '';
    if (currentQ.includes(word)) {
      this.spellUndoHistory.push(currentQ);
      this.questionForm.patchValue({ question_text: currentQ.split(word).join(sug) });
      this.runSpellCheck();
      this.showToast(`បានកែ «${word}» ➔ «${sug}»`, 'success');
      this.activeSelectionLookup.set(null);
      return;
    }

    const answersArray = this.questionForm.get('answers') as FormArray;
    if (answersArray) {
      for (let i = 0; i < answersArray.length; i++) {
        const val = answersArray.at(i).get('answer_text')?.value || '';
        if (val.includes(word)) {
          answersArray.at(i).patchValue({ answer_text: val.split(word).join(sug) });
          this.runSpellCheck();
          this.showToast(`បានកែ «${word}» ➔ «${sug}»`, 'success');
          this.activeSelectionLookup.set(null);
          return;
        }
      }
    }

    this.copyWordText(sug);
  }

  private openDictionaryLookupPopup(cleanWord: string, rect: { left: number; top: number; bottom: number; width: number; height: number }) {
    if (!cleanWord || cleanWord.length === 0) return;

    const isValid = this.spellCheckService.isWordValid(cleanWord, true);
    const suggestions = !isValid ? this.spellCheckService.getSuggestions(cleanWord, 4) : [];
    const definition = this.spellCheckService.getDefinition(cleanWord);
    const url = this.spellCheckService.getDictionaryUrl(cleanWord);
    const sophatTerm = this.spellCheckService.findSophatTerm(cleanWord);
    const sophatUrl = this.spellCheckService.getSophatUrl(sophatTerm?.slug || cleanWord);

    let subWords: string[] = [];
    if (cleanWord.length > 4) {
      const segReport = this.spellCheckService.checkText(cleanWord);
      const tokens = segReport.tokens.filter(t => t.isKhmer && t.text.length > 1);
      if (tokens.length > 1) {
        subWords = tokens.map(t => t.text);
      }
    }

    const popupWidth = 350;
    let x = rect.left + (rect.width / 2) - (popupWidth / 2);
    x = Math.max(16, Math.min(x, window.innerWidth - popupWidth - 16));

    const placeAbove = rect.top > 250;
    const y = placeAbove ? (rect.top - 8) : (rect.bottom + 8);

    this.activeSelectionLookup.set({
      word: cleanWord,
      isValid: isValid || !!sophatTerm,
      suggestions,
      subWords,
      definition,
      sophatTerm,
      sophatUrl,
      url,
      x,
      y,
      placeAbove,
      activeTab: 'all'
    });

    if (!this.spellCheckService.isDefinitionsLoaded()) {
      this.spellCheckService.loadDefinitions().then(() => {
        const active = this.activeSelectionLookup();
        if (active && active.word === cleanWord && !active.definition) {
          const def = this.spellCheckService.getDefinition(cleanWord);
          if (def) {
            this.activeSelectionLookup.set({ ...active, definition: def });
          }
        }
      });
    }
  }

  handleTextSelection(event?: MouseEvent, isDoubleClick = false) {
    const activeEl = document.activeElement as HTMLElement | null;
    const targetEl = (event?.target as HTMLElement | null) || activeEl;
    const isTextareaOrInput = !!(
      (targetEl && (targetEl.tagName === 'TEXTAREA' || targetEl.tagName === 'INPUT')) ||
      (activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT'))
    );

    if (isTextareaOrInput) {
      if (!isDoubleClick) return;
      const inputEl = ((targetEl && (targetEl.tagName === 'TEXTAREA' || targetEl.tagName === 'INPUT'))
        ? targetEl
        : activeEl) as HTMLTextAreaElement | HTMLInputElement;
      if (!inputEl) return;

      const fullText = inputEl.value || '';
      const selStart = inputEl.selectionStart ?? 0;
      const selEnd = inputEl.selectionEnd ?? 0;
      const caretPos = (this.lastTextareaCaretPos !== null && this.lastTextareaCaretPos >= selStart && this.lastTextareaCaretPos <= selEnd)
        ? this.lastTextareaCaretPos
        : selStart;

      let chosenWord = fullText.substring(selStart, selEnd).trim();

      if (fullText && (/[\u1780-\u17FF]/.test(chosenWord) || !chosenWord || chosenWord.length > 25)) {
        const report = this.spellCheckService.checkText(fullText);
        const token = report.tokens.find(
          t => caretPos >= t.startIndex && caretPos < t.endIndex && /[\u1780-\u17FF\w]/.test(t.text)
        ) || report.tokens.find(
          t => caretPos >= t.startIndex && caretPos <= t.endIndex && /[\u1780-\u17FF\w]/.test(t.text)
        );
        if (token) {
          chosenWord = token.text.trim();
          try {
            inputEl.setSelectionRange(token.startIndex, token.endIndex);
          } catch {}
        }
      }

      if (!chosenWord || chosenWord.length > 50 || !/[\u1780-\u17FF\w]/.test(chosenWord)) {
        return;
      }

      const cleanWord = chosenWord
        .replace(/^[^\u1780-\u17FF\w]+|[^\u1780-\u17FF\w]+$/g, '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim();
      if (!cleanWord) return;

      this.activeSuggestion.set(null);
      const clientX = event?.clientX ?? (inputEl.getBoundingClientRect().left + 100);
      const clientY = event?.clientY ?? (inputEl.getBoundingClientRect().top + 24);
      this.openDictionaryLookupPopup(cleanWord, {
        left: clientX - 20,
        top: clientY - 12,
        bottom: clientY + 12,
        width: 40,
        height: 24
      });
      return;
    }

    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      return;
    }

    let raw = selection.toString().trim();

    if (isDoubleClick && event && (/[\u1780-\u17FF]/.test(raw) && raw.length > 10)) {
      try {
        const caretRange: Range | null = (document as any).caretRangeFromPoint
          ? (document as any).caretRangeFromPoint(event.clientX, event.clientY)
          : null;
        if (caretRange && caretRange.startContainer && caretRange.startContainer.nodeType === Node.TEXT_NODE) {
          const textNode = caretRange.startContainer as Text;
          const nodeText = textNode.textContent || '';
          const offset = caretRange.startOffset;
          if (nodeText && /[\u1780-\u17FF]/.test(nodeText)) {
            const report = this.spellCheckService.checkText(nodeText);
            const token = report.tokens.find(
              t => offset >= t.startIndex && offset <= t.endIndex && /[\u1780-\u17FF\w]/.test(t.text)
            );
            if (token && token.text.trim()) {
              raw = token.text.trim();
              const wordRange = document.createRange();
              wordRange.setStart(textNode, token.startIndex);
              wordRange.setEnd(textNode, token.endIndex);
              selection.removeAllRanges();
              selection.addRange(wordRange);
            }
          }
        }
      } catch {}
    }

    if (!raw || raw.length > 50 || !/[\u1780-\u17FF\w]/.test(raw)) {
      return;
    }

    const cleanWord = raw
      .replace(/^[^\u1780-\u17FF\w]+|[^\u1780-\u17FF\w]+$/g, '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .trim();

    if (!cleanWord || cleanWord.length === 0) {
      return;
    }

    try {
      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        return;
      }

      this.openDictionaryLookupPopup(cleanWord, rect);
    } catch {}
  }

  questionTypes = [
    { value: 'multichoice', label: 'Multiple Choice', icon: 'pi pi-list', info: 'Best for standard MCQ. Support single or multiple correct answers.' },
    { value: 'truefalse', label: 'True/False', icon: 'pi pi-check-circle', info: 'Simple binary choice. Always has two options: True and False.' },
    { value: 'shortanswer', label: 'Short Answer', icon: 'pi pi-pencil', info: 'Student types a phrase. You can specify multiple correct variations.' },
    { value: 'numerical', label: 'Numerical', icon: 'pi pi-percentage', info: 'For math answers. Allows for a small margin of error (tolerance).' },
    { value: 'essay', label: 'Essay', icon: 'pi pi-align-left', info: 'Long-form text response. Requires manual grading by the teacher.' },
    { value: 'match', label: 'Matching', icon: 'pi pi-sort-alt', info: 'Match sub-questions with corresponding correct answers.' },
    { value: 'ddwtos', label: 'Drag and Drop into Text', icon: 'pi pi-file-edit', info: 'Missing words in text are filled by dragging options into boxes.' },
    { value: 'gapselect', label: 'Select Missing Words', icon: 'pi pi-list-italic', info: 'Students fill in missing words by selecting them from a dropdown menu.' },
    { value: 'ddimageortext', label: 'Drag and Drop onto Image', icon: 'pi pi-image', info: 'Interactive! Drag text labels onto specific zones on a background image.' },
    { value: 'ddmarker', label: 'Drag Matching', icon: 'pi pi-map-marker', info: 'Markers are placed onto a background image. Good for anatomy or maps.' },
    { value: 'ordering', label: 'Ordering', icon: 'pi pi-sort-numeric-down', info: 'Student must arrange a list of items in the correct sequence.' },
    { value: 'coderunner', label: 'CodeRunner', icon: 'pi pi-code', info: 'For programming questions. Supports multiple languages and test cases.' },
    { value: 'multianswer', label: 'Embedded Answers (Cloze)', icon: 'pi pi-th-large', info: 'Complex question type with embedded multiple choice, short answer, or numerical responses.' },
    { value: 'calculated', label: 'Calculated', icon: 'pi pi-calculator', info: 'Math questions where numbers are randomly generated from a dataset.' },
    { value: 'calculatedmulti', label: 'Calc. Multichoice', icon: 'pi pi-table', info: 'Calculated question presented as multiple choice options.' },
    { value: 'calculatedsimple', label: 'Calc. Simple', icon: 'pi pi-cog', info: 'Easier way to create calculated questions without full datasets.' },
    { value: 'multichoiceanswernone', label: 'All-or-Nothing MCQ', icon: 'pi pi-exclamation-circle', info: 'Multiple Choice where full credit is given ONLY if all correct options are chosen.' },
    { value: 'gapfill', label: 'Gap Fill', icon: 'pi pi-plus-circle', info: 'Missing words in text are defined with bracketed syntax e.g. [cat]. Supports decoy answers.' }
  ];

  moodleAdvice = {
    multichoice: 'Check "Single Answer" if only one is correct. Ensure the correct one is 100% and others are 0% (or negative if you want to penalize wrong choices).',
    truefalse: 'Assign 100% to the correct option. Moodle will handle the simple binary layout automatically.',
    shortanswer: 'Provide common variations (e.g. "USA", "United States"). Set the most correct ones to 100%. Use "*" as a wildcard if needed.',
    numerical: 'Specify the "Tolerance" (error margin). For example, if answer is 10 and tolerance is 0.1, then 9.9 to 10.1 is accepted.',
    essay: 'General feedback is very important here to help students understand what you expect in their response.',
    match: 'Create pairs. For each answer box, provide a "Question" (on the left) and its "Match" (on the right). Moodle will shuffle them.',
    ddwtos: 'Use [[1]], [[2]], etc. in your question text to define where the draggable boxes should be dropped.',
    gapselect: 'Similar to Drag into Text, but uses dropdown menus. Define gaps using [[1]], [[2]], etc. in the question text.',
    ddimageortext: 'Upload a background image first. Then define your labels and drag them on the image to set their "home" coordinates.',
    ddmarker: 'Similar to Drag onto Image, but students place markers on target areas. Define drop zones with shapes (circles, rectangles, polygons).',
    ordering: 'List the items in the correct sequence. Moodle will randomize them for the student.',
    coderunner: 'Define the test cases (Input/Expected Output) carefully. Choose the right "Type" for the programming language being used.',
    multianswer: 'Use specific syntax like {1:MC:A~B~C} or {1:SA:Ans} directly inside the question text for embedded sub-questions.',
    calculated: 'Use wildcards like {x} and {y}. Moodle will substitute them with random values during the quiz.',
    calculatedmulti: 'Calculated question logic combined with multiple choice format. Use {x} in answer options too.',
    calculatedsimple: 'The easiest way to create math questions with random variables without full dataset management.',
    multichoiceanswernone: 'Ensure all correct options are marked. Students get 0 if they miss even one correct choice or pick a wrong one.',
    gapfill: 'Enter text with bracketed gaps (e.g. "The [cat] sat on the [mat]."). Decoy distractors can be defined in the answers fields.'
  };

  // Standard Moodle penalty values
  moodlePenaltyOptions = [
    { label: '0%',       value: 0 },
    { label: '10%',      value: 0.1 },
    { label: '20%',      value: 0.2 },
    { label: '25%',      value: 0.25 },
    { label: '33.333%',  value: 0.3333333 },
    { label: '50%',      value: 0.5 },
    { label: '66.667%',  value: 0.6666667 },
    { label: '100%',     value: 1 },
  ];

  // Standard Moodle fraction values for answer grading
  moodleFractionOptions = [
    { label: 'None (0%)',    value: 0 },
    { label: '10%',          value: 10 },
    { label: '16.667%',      value: 16.66667 },
    { label: '20%',          value: 20 },
    { label: '25%',          value: 25 },
    { label: '33.333%',      value: 33.33333 },
    { label: '40%',          value: 40 },
    { label: '50%',          value: 50 },
    { label: '60%',          value: 60 },
    { label: '66.667%',      value: 66.66667 },
    { label: '75%',          value: 75 },
    { label: '80%',          value: 80 },
    { label: '83.333%',      value: 83.33333 },
    { label: '90%',          value: 90 },
    { label: '100%',         value: 100 },
    // Negative (penalty) fractions
    { label: '-100%',        value: -100 },
    { label: '-83.333%',     value: -83.33333 },
    { label: '-75%',         value: -75 },
    { label: '-66.667%',     value: -66.66667 },
    { label: '-60%',         value: -60 },
    { label: '-50%',         value: -50 },
    { label: '-40%',         value: -40 },
    { label: '-33.333%',     value: -33.33333 },
    { label: '-25%',         value: -25 },
    { label: '-20%',         value: -20 },
    { label: '-16.667%',     value: -16.66667 },
    { label: '-10%',         value: -10 },
  ];

  /** Whether the current question type is True/False */
  get isTrueFalse(): boolean {
    return this.questionForm.get('qtype')?.value === 'truefalse';
  }

  // Tag Suggestions Logic
  allSuggestedTags = ['exam', 'quiz', 'final', 'homework', 'midterm', 'math', 'science', 'khmer', 'english', 'ict', 'urgent', 'revision'];
  filteredTags = signal<string[]>([]);

  filterTags(event: any) {
    const query = event.query.toLowerCase().trim();
    let filtered = this.allSuggestedTags.filter(tag => tag.toLowerCase().includes(query));
    
    // Always include the current query as the first option if it's not empty
    // and not already in the filtered list. This allows pressing Enter to add a new tag.
    if (query && !filtered.includes(query)) {
      filtered = [query, ...filtered];
    }
    
    this.filteredTags.set(filtered);
  }

  onTagInputKeydown(event: KeyboardEvent) {
    const inputEl = event.target as HTMLInputElement;
    if (event.key === 'Enter' || event.key === ',') {
      const value = inputEl.value?.trim().toLowerCase();
      if (value) {
        event.preventDefault();
        const currentTags = (this.questionForm.get('tags')?.value || []) as string[];
        if (!currentTags.includes(value)) {
          this.questionForm.patchValue({
            tags: [...currentTags, value]
          });
        }
        inputEl.value = ''; // clear input text
        this.filteredTags.set([]); // clear suggestions
      }
    }
  }

  async loadExistingTags() {
    try {
      // Dynamically fetch tags already in use across the system from master table
      const { data } = await this.supabase.db
        .from('tags')
        .select('name');

      if (data) {
        const tagSet = new Set(this.allSuggestedTags);
        data.forEach((t: any) => {
          if (t.name) tagSet.add(t.name.toLowerCase());
        });
        this.allSuggestedTags = Array.from(tagSet).sort();
      }
    } catch (err) {
      console.error('Tag loading error:', err);
    }
  }

  getSelectedTypeInfo() {
    const value = this.questionForm.get('qtype')?.value;
    const info = this.questionTypes.find(t => t.value === value);
    const advice = (this.moodleAdvice as any)[value || ''] || '';
    return info ? { ...info, advice } : null;
  }

  // Define the form
  questionForm = this.fb.group({
    name: ['', Validators.required],
    question_text: ['', Validators.required],
    qtype: ['multichoice', Validators.required],
    default_grade: [1.0, [Validators.required, Validators.min(0)]],
    // Penalty uses standard Moodle discrete values (stored as 0–1 decimal)
    penalty: [0.3333333, [Validators.required, Validators.min(0), Validators.max(1)]],
    general_feedback: [''],
    // Metadata
    single: [true],
    shuffleanswers: [true],
    answernumbering: ['abc'],
    image_url: [''],
    version: [1],
    status: ['draft'],
    parent_id: [null],
    category_id: [null as string | null],
    tags: [[] as string[]],
    // Pedagogical / Quality Blueprint Metadata
    bloom_level: [''],
    learning_outcome: [''],
    expected_difficulty: [''],
    // Combined Feedback (Moodle compliance)
    correct_feedback: [''],
    partially_correct_feedback: [''],
    incorrect_feedback: [''],
    show_num_correct: [true],
    // Gap Fill fields (metadata)
    gapfill_mode: ['dragdrop'],
    gapfill_delimiters: ['[]'],
    gapfill_casesensitive: [false],
    gapfill_fixedgapsize: [true],
    // Answers array
    answers: this.fb.array([
      this.createAnswer(0),
      this.createAnswer(0),
      this.createAnswer(0),
      this.createAnswer(0)
    ])
  });

  constructor() {
    effect(() => {
      if (this.spellCheckService.isLoaded() && this.spellCheckActive()) {
        this.runSpellCheck();
      }
    });
  }

  ngOnInit() {
    this.dictReplacementSub = this.spellCheckService.replacement$.subscribe(({ typo, replacement }) => {
      this.applyReplacementFromDict(typo, replacement);
    });

    // Keep wizard checklist & tips reactive to all form edits
    this.questionForm.valueChanges.subscribe(() => this.bumpFormTick());
    this.questionForm.statusChanges.subscribe(() => this.bumpFormTick());

    // Instantly scroll window to top when opening the form page
    window.scrollTo({ top: 0 });

    this.route.paramMap.subscribe(params => {
      const id = params.get('id');
      if (id && id !== this.questionId()) {
        this.editMode.set(true);
        this.questionId.set(id);
        this.loadQuestionData(id);
      }
    });

    const id = this.route.snapshot.paramMap.get('id');
    if (id && !this.questionId()) {
      this.editMode.set(true);
      this.questionId.set(id);
      this.loadQuestionData(id);
    }
    const categoryId = this.route.snapshot.queryParamMap.get('category_id');
    if (categoryId && !id) {
      this.questionForm.patchValue({ category_id: categoryId });
    }

    this.loadFormCategories();
    this.loadExistingTags();

    this.questionForm.get('qtype')?.valueChanges.subscribe(type => {
      this.handleTypeChange(type);
    });

    // Preselect question type when coming from the Question Type Guide (?qtype=...)
    const presetType = this.route.snapshot.queryParamMap.get('qtype');
    if (presetType && !id && this.questionTypes.some(t => t.value === presetType)) {
      this.questionForm.patchValue({ qtype: presetType });
    }

    // Listen for Single vs Multiple mode changes
    this.questionForm.get('single')?.valueChanges.subscribe(singleVal => {
      const isSingle = singleVal !== false;
      if (isSingle) {
        let foundCorrect = false;
        this.answers.controls.forEach(ctrl => {
          const val = Number(ctrl.get('fraction')?.value);
          if (val > 0 && !foundCorrect) {
            ctrl.get('fraction')?.setValue(100, { emitEvent: false });
            ctrl.get('isCorrect')?.setValue(true, { emitEvent: false });
            foundCorrect = true;
          } else {
            ctrl.get('fraction')?.setValue(0, { emitEvent: false });
            ctrl.get('isCorrect')?.setValue(false, { emitEvent: false });
          }
        });
      }
    });

    // Listen for tags changes to update difficulty dropdown signal reactively
    this.questionForm.get('tags')?.valueChanges.subscribe((tags: string[] | null) => {
      const normalized = (tags || []).map(t => typeof t === 'string' ? t.toLowerCase() : '');
      if (normalized.includes('l1')) {
        this.difficulty.set('L1');
      } else if (normalized.includes('l2')) {
        this.difficulty.set('L2');
      } else if (normalized.includes('l3')) {
        this.difficulty.set('L3');
      } else {
        this.difficulty.set('');
      }
    });

    // Auto-update spell check with 250ms debounce for buttery-smooth typing
    this.questionForm.get('question_text')?.valueChanges.pipe(
      debounceTime(250)
    ).subscribe(() => {
      if (this.spellCheckActive()) {
        this.runQuestionTextSpellCheck();
      }
    });

    this.answers.valueChanges.pipe(
      debounceTime(250)
    ).subscribe(() => {
      if (this.spellCheckActive()) {
        this.runAnswersSpellCheck();
      }
    });
  }

  toggleSpellCheck() {
    const next = !this.spellCheckActive();
    this.spellCheckActive.set(next);
    if (next) {
      this.runSpellCheck();
    } else {
      this.activeSuggestion.set(null);
    }
  }

  runQuestionTextSpellCheck() {
    const text = this.questionForm.get('question_text')?.value || '';
    const report = this.spellCheckService.checkText(text);
    this.spellCheckReport.set(report);
  }

  runAnswersSpellCheck() {
    const ansReports: (SpellCheckReport | null)[] = [];
    for (let i = 0; i < this.answers.length; i++) {
      const ansCtrl = this.answers.at(i);
      const ansText = ansCtrl.get('answer_text')?.value || ansCtrl.get('match_answer')?.value || '';
      ansReports.push(ansText ? this.spellCheckService.checkText(ansText) : null);
    }
    this.answerSpellReports.set(ansReports);
  }

  runSpellCheck() {
    this.runQuestionTextSpellCheck();
    this.runAnswersSpellCheck();
  }

  getAnswerSpellReport(index: number): SpellCheckReport | null {
    const reports = this.answerSpellReports();
    return reports[index] || null;
  }

  getAnswersTotalErrors(): number {
    const reports = this.answerSpellReports();
    return reports.reduce((acc, r) => acc + (r?.errorCount || 0), 0);
  }

  hasAnswerContent(index: number): boolean {
    const ctrl = this.answers.at(index);
    if (!ctrl) return false;
    const txt = ctrl.get('answer_text')?.value || ctrl.get('match_answer')?.value || '';
    return typeof txt === 'string' && txt.trim().length > 0;
  }

  syncAnswerBackdropScroll(event: Event, index: number) {
    if (this.activeSuggestion()) {
      this.closeSuggestionMenu();
    }
    const textarea = event.target as HTMLTextAreaElement;
    const parent = textarea.parentElement;
    if (parent) {
      const backdrop = parent.querySelector('.answer-backdrop') as HTMLElement;
      if (backdrop) {
        backdrop.scrollTop = textarea.scrollTop;
      }
    }
  }

  getAnswerInvalidTokens(index: number): SpellCheckToken[] {
    const report = this.getAnswerSpellReport(index);
    if (!report) return [];
    const seen = new Set<string>();
    const res: SpellCheckToken[] = [];
    for (const t of report.tokens) {
      if (!t.isValid && t.isKhmer && !seen.has(t.text)) {
        seen.add(t.text);
        res.push(t);
      }
    }
    return res;
  }

  onWordAction(token: SpellCheckToken, event: MouseEvent) {
    if (token.isValid || !token.isKhmer) return;
    event.preventDefault();
    event.stopPropagation();

    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const suggestions = this.spellCheckService.getSuggestions(token.text);
    const popupWidth = 288;
    let x = rect.left;
    if (x + popupWidth > window.innerWidth - 20) {
      x = Math.max(10, window.innerWidth - popupWidth - 20);
    }
    x += window.scrollX;
    const y = rect.bottom + window.scrollY + 6;

    this.activeSuggestion.set({
        token,
        x,
        y,
        suggestions
      });
  }

  onAnswerWordAction(answerIndex: number, token: SpellCheckToken, event: MouseEvent, field: string = 'answer_text') {
    if (token.isValid || !token.isKhmer) return;
    event.preventDefault();
    event.stopPropagation();

    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const suggestions = this.spellCheckService.getSuggestions(token.text);
    const popupWidth = 288;
    let x = rect.left;
    if (x + popupWidth > window.innerWidth - 20) {
      x = Math.max(10, window.innerWidth - popupWidth - 20);
    }
    x += window.scrollX;
    const y = rect.bottom + window.scrollY + 6;

    this.activeSuggestion.set({
      token,
      answerIndex,
      answerField: field,
      x,
      y,
      suggestions
    });
  }

  onAnswerEditorClick(event: MouseEvent, answerIndex: number, field: string = 'answer_text') {
    if (event.detail >= 2) return;
    if (!this.spellCheckActive()) return;
    const input = event.target as HTMLInputElement;
    const pos = input.selectionStart || 0;
    this.lastTextareaCaretPos = input.selectionStart ?? null;

    const report = this.getAnswerSpellReport(answerIndex);
    const token = report?.tokens.find(
      t => !t.isValid && t.isKhmer && (
        (pos >= t.startIndex && pos <= t.endIndex) ||
        (pos === t.startIndex - 1 && pos >= 0)
      )
    );

    if (token) {
      // Do not prevent default so caret and typing are never blocked
      event.stopPropagation();
      const suggestions = this.spellCheckService.getSuggestions(token.text);
      const popupWidth = 288;
      let x = event.clientX + 30;
      if (x + popupWidth > window.innerWidth - 20) {
        if (event.clientX - popupWidth - 15 > 0) {
          x = event.clientX - popupWidth - 15;
        } else {
          x = Math.max(10, window.innerWidth - popupWidth - 20);
        }
      }
      x += window.scrollX;
      const y = event.clientY + window.scrollY + 20;

      this.activeSuggestion.set({
        token,
        answerIndex,
        answerField: field,
        x,
        y,
        suggestions
      });
    } else {
      this.activeSuggestion.set(null);
    }
  }

  onAnswerEditorContextMenu(event: MouseEvent, answerIndex: number, field: string = 'answer_text') {
    if (!this.spellCheckActive()) return;
    const input = event.target as HTMLInputElement;
    const pos = input.selectionStart || 0;

    const report = this.getAnswerSpellReport(answerIndex);
    const token = report?.tokens.find(
      t => !t.isValid && t.isKhmer && (
        (pos >= t.startIndex && pos <= t.endIndex) ||
        (pos === t.startIndex - 1 && pos >= 0)
      )
    );

    if (token) {
      event.preventDefault();
      event.stopPropagation();
      const suggestions = this.spellCheckService.getSuggestions(token.text);
      const popupWidth = 288;
      let x = event.clientX + 30;
      if (x + popupWidth > window.innerWidth - 20) {
        if (event.clientX - popupWidth - 15 > 0) {
          x = event.clientX - popupWidth - 15;
        } else {
          x = Math.max(10, window.innerWidth - popupWidth - 20);
        }
      }
      x += window.scrollX;
      const y = event.clientY + window.scrollY + 20;

      this.activeSuggestion.set({
        token,
        answerIndex,
        answerField: field,
        x,
        y,
        suggestions
      });
    }
  }

  applyAnswerSpellSuggestion(answerIndex: number, token: SpellCheckToken, suggestion: string, field: string = 'answer_text') {
    const control = this.answers.at(answerIndex).get(field);
    if (!control) return;
    const current = control.value || '';
    this.spellUndoHistory.push(current);
    let newText = current;
    if (current.substring(token.startIndex, token.endIndex) === token.text) {
      newText = current.substring(0, token.startIndex) + suggestion + current.substring(token.endIndex);
    } else {
      const idx = current.indexOf(token.text);
      if (idx !== -1) {
        newText = current.substring(0, idx) + suggestion + current.substring(idx + token.text.length);
      } else {
        newText = current.replace(token.text, suggestion);
      }
    }
    control.patchValue(newText);
    this.activeSuggestion.set(null);
    this.runSpellCheck();
  }

  quickFixAnswerToken(answerIndex: number, token: SpellCheckToken, suggestion: string, field: string = 'answer_text') {
    this.applyAnswerSpellSuggestion(answerIndex, token, suggestion, field);
  }

  applySuggestion(token: SpellCheckToken, suggestion: string) {
    const active = this.activeSuggestion();
    if (active && active.answerIndex !== undefined) {
      this.applyAnswerSpellSuggestion(active.answerIndex, token, suggestion, active.answerField || 'answer_text');
    } else {
      this.applySpellSuggestion(token, suggestion);
    }
  }

  spellUndoHistory: string[] = [];

  applySpellSuggestion(token: SpellCheckToken, suggestion: string) {
    const currentText = this.questionForm.get('question_text')?.value || '';
    this.spellUndoHistory.push(currentText);
    let newText = currentText;
    if (currentText.substring(token.startIndex, token.endIndex) === token.text) {
      newText = currentText.substring(0, token.startIndex) + suggestion + currentText.substring(token.endIndex);
    } else {
      const idx = currentText.indexOf(token.text);
      if (idx !== -1) {
        newText = currentText.substring(0, idx) + suggestion + currentText.substring(idx + token.text.length);
      } else {
        newText = currentText.replace(token.text, suggestion);
      }
    }

    this.questionForm.patchValue({ question_text: newText });
    this.activeSuggestion.set(null);
    this.runSpellCheck();
  }

  undoSpellCorrection() {
    if (this.spellUndoHistory.length > 0) {
      const prev = this.spellUndoHistory.pop()!;
      this.questionForm.patchValue({ question_text: prev });
      this.activeSuggestion.set(null);
      this.runSpellCheck();
    }
  }

  addWordToDictionary(token: SpellCheckToken) {
    this.spellCheckService.addToCustomDictionary(token.text);
    this.activeSuggestion.set(null);
    this.runSpellCheck();
  }

  ignoreSpellWord(token: SpellCheckToken) {
    this.spellCheckService.ignoreWord(token.text);
    this.activeSuggestion.set(null);
    this.runSpellCheck();
  }

  closeSuggestionMenu(event?: Event) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    const active = this.activeSuggestion();
    this.activeSuggestion.set(null);
    const textarea = this.lastActiveTextarea;
    if (textarea && active?.token) {
      setTimeout(() => {
        try {
          textarea.focus();
          const pos = (active.cursorPos !== undefined && active.cursorPos >= active.token.startIndex && active.cursorPos <= active.token.endIndex)
            ? active.cursorPos
            : active.token.endIndex;
          textarea.setSelectionRange(pos, pos);
        } catch (e) {}
      }, 0);
    }
  }

  getWordDefinition(word: string): string | null {
    return this.spellCheckService.getDefinition(word);
  }

  lastLookupTypo: string = '';
  private dictReplacementSub?: Subscription;

  ngOnDestroy() {
    this.dictReplacementSub?.unsubscribe();
  }

  getKhmerDictUrl(word: string, typo?: string): string {
    const qText = this.questionForm.get('question_text')?.value || '';
    const activeTypo = typo || this.activeSuggestion()?.token?.text || this.lastLookupTypo || '';
    return this.spellCheckService.getDictionaryUrl(word, qText, activeTypo);
  }

  openKhmerDict(wordOrUrl: string, event?: Event, typo?: string): void {
    const qText = this.questionForm.get('question_text')?.value || '';
    const activeTypo = typo || this.activeSuggestion()?.token?.text || '';
    if (activeTypo) {
      this.lastLookupTypo = activeTypo;
    }
    this.spellCheckService.openDictionary(wordOrUrl, event, qText, activeTypo);
  }

  applyReplacementFromDict(typo: string, replacement: string) {
    if (!replacement) return;
    const cleanTypo = typo?.trim() || '';
    const cleanRepl = replacement.trim();

    // 1. If active suggestion matches or is open
    const active = this.activeSuggestion();
    if (active && (!cleanTypo || active.token.text === cleanTypo)) {
      this.applySuggestion(active.token, cleanRepl);
      this.focusActiveTextarea();
      return;
    }

    // 2. Question text control
    const currentQ = this.questionForm.get('question_text')?.value || '';
    if (cleanTypo && currentQ.includes(cleanTypo)) {
      this.spellUndoHistory.push(currentQ);
      const newText = currentQ.split(cleanTypo).join(cleanRepl);
      this.questionForm.patchValue({ question_text: newText });
      this.activeSuggestion.set(null);
      this.runSpellCheck();
      this.focusActiveTextarea();
      return;
    }

    // 3. Choices / Answers FormArray
    const answersArray = this.questionForm.get('answers') as FormArray;
    if (answersArray && cleanTypo) {
      for (let i = 0; i < answersArray.length; i++) {
        const val = answersArray.at(i).get('answer_text')?.value || '';
        if (val.includes(cleanTypo)) {
          const updated = val.split(cleanTypo).join(cleanRepl);
          answersArray.at(i).patchValue({ answer_text: updated });
          this.activeSuggestion.set(null);
          this.runSpellCheck();
          this.focusActiveTextarea();
          return;
        }
      }
    }
  }

  private focusActiveTextarea() {
    setTimeout(() => {
      if (this.lastActiveTextarea) {
        try {
          this.lastActiveTextarea.focus();
        } catch (e) {}
      }
    }, 60);
  }

  onEditorClick(event: MouseEvent) {
    if (!this.spellCheckActive()) return;
    const textarea = event.target as HTMLTextAreaElement;
    this.lastActiveTextarea = textarea;
    if (event.detail >= 2) return;
    const pos = textarea.selectionStart;
    this.lastTextareaCaretPos = pos ?? null;

    const token = this.spellCheckReport()?.tokens.find(
      t => !t.isValid && t.isKhmer && (
        (pos >= t.startIndex && pos <= t.endIndex) ||
        (pos === t.startIndex - 1 && pos >= 0)
      )
    );

    if (token) {
      event.preventDefault();
      event.stopPropagation();
      const suggestions = this.spellCheckService.getSuggestions(token.text);
      const popupWidth = 288;
      let x = event.clientX + 30;
      if (x + popupWidth > window.innerWidth - 20) {
        if (event.clientX - popupWidth - 15 > 0) {
          x = event.clientX - popupWidth - 15;
        } else {
          x = Math.max(10, window.innerWidth - popupWidth - 20);
        }
      }
      x += window.scrollX;
      const y = event.clientY + window.scrollY + 20;

      this.activeSuggestion.set({
        token,
        x,
        y,
        suggestions,
        cursorPos: pos
      });
    } else {
      this.activeSuggestion.set(null);
    }
  }

  onEditorContextMenu(event: MouseEvent) {
    if (!this.spellCheckActive()) return;
    const textarea = event.target as HTMLTextAreaElement;
    const pos = textarea.selectionStart;

    const token = this.spellCheckReport()?.tokens.find(
      t => !t.isValid && t.isKhmer && (
        (pos >= t.startIndex && pos <= t.endIndex) ||
        (pos === t.startIndex - 1 && pos >= 0)
      )
    );

    if (token) {
      event.preventDefault();
      event.stopPropagation();
      const suggestions = this.spellCheckService.getSuggestions(token.text);
      const popupWidth = 288;
      let x = event.clientX + 30;
      if (x + popupWidth > window.innerWidth - 20) {
        if (event.clientX - popupWidth - 15 > 0) {
          x = event.clientX - popupWidth - 15;
        } else {
          x = Math.max(10, window.innerWidth - popupWidth - 20);
        }
      }
      x += window.scrollX;
      const y = event.clientY + window.scrollY + 20;

      this.activeSuggestion.set({
        token,
        x,
        y,
        suggestions
      });
    }
  }

  @ViewChild('formBackdropRef') formBackdropRef?: ElementRef<HTMLDivElement>;

  syncBackdropScroll(event: Event) {
    if (this.activeSuggestion()) {
      this.closeSuggestionMenu();
    }
    if (this.formBackdropRef?.nativeElement) {
      this.formBackdropRef.nativeElement.scrollTop = (event.target as HTMLElement).scrollTop;
    }
  }

  getInvalidTokens(): SpellCheckToken[] {
    const tokens = this.spellCheckReport()?.tokens || [];
    const seen = new Set<string>();
    const res: SpellCheckToken[] = [];
    for (const t of tokens) {
      if (!t.isValid && t.isKhmer && !seen.has(t.text)) {
        seen.add(t.text);
        res.push(t);
      }
    }
    return res;
  }

  getPrimarySuggestion(word: string): string | null {
    const sugs = this.spellCheckService.getSuggestions(word, 1);
    return sugs.length > 0 ? sugs[0] : null;
  }

  quickFixToken(token: SpellCheckToken, suggestion: string) {
    this.applySpellSuggestion(token, suggestion);
  }

  @HostListener('window:scroll')
  onWindowScroll() {
    if (this.activeSuggestion()) {
      this.closeSuggestionMenu();
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent) {
    const target = event.target as HTMLElement;
    if (this.activeSuggestion()) {
      if (!target.closest('.spell-suggestion-popup') && !target.closest('textarea') && !target.closest('.misspelled-word')) {
        this.closeSuggestionMenu();
      }
    }
    if (this.activeSelectionLookup()) {
      if (!target.closest('.dict-lookup-popup')) {
        this.activeSelectionLookup.set(null);
      }
    }
  }

  setDifficulty(level: string) {
    this.difficulty.set(level);
    
    // Get current tags from the form control
    const currentTags: string[] = this.questionForm.get('tags')?.value || [];
    
    // Filter out existing L1, L2, L3 tags (case insensitive)
    const cleanedTags = currentTags.filter(t => typeof t === 'string' && t.toLowerCase() !== 'l1' && t.toLowerCase() !== 'l2' && t.toLowerCase() !== 'l3');
    
    // Add the new level tag if selected
    if (level) {
      cleanedTags.push(level.toLowerCase());
    }
    
    // Patch back to form
    this.questionForm.patchValue({ tags: cleanedTags });
  }

  async loadQuestionData(id: string) {
    this.loading.set(true);
    try {
      const { data: question, error: qError } = await this.supabase.db
        .from('questions')
        .select('*')
        .eq('id', id)
        .single();

      if (qError) throw qError;

      // Fetch other versions in this family
      const parentId = question.parent_id || id;
      const { data: rawVersions } = await this.supabase.db
        .from('questions')
        .select('id, version, status, created_at')
        .or(`id.eq.${parentId},parent_id.eq.${parentId}`)
        .order('version', { ascending: false });

      // Deduplicate by version number (keep the latest record for each version)
      const versionMap = new Map<number, any>();
      (rawVersions || []).forEach(v => {
        if (!versionMap.has(v.version)) {
          versionMap.set(v.version, v);
        }
      });
      const uniqueVersions = Array.from(versionMap.values());
      
      this.availableVersions.set(uniqueVersions);
      this.versions.set(uniqueVersions); 
      this.questionId.set(id);
      this.loadedRowVersion.set(question.row_version ?? null);
      this.loadedUpdatedAt.set(question.updated_at ?? null);
      this.loadedMetadata.set(question.metadata || {});

      const { data: answers, error: aError } = await this.supabase.db
        .from('answers')
        .select('*')
        .eq('question_id', id);

      if (aError) throw aError;

      // Fetch relational tags and merge with metadata.tags for dual-sync support
      let dbTags: string[] = [];
      try {
        const { data: qTagsData } = await this.supabase.db
          .from('question_tags')
          .select('tags(name)')
          .eq('question_id', id);
        if (qTagsData) {
          dbTags = qTagsData.map((qt: any) => {
            const t = qt.tags;
            return Array.isArray(t) ? t[0]?.name : t?.name;
          }).filter(Boolean);
        }
      } catch (e) {
        console.warn('Failed to query relational tags:', e);
      }
      // Normalize tags: split any comma-joined strings (e.g. saved with old separator="," bug)
      const normalizeTagArray = (arr: string[]): string[] =>
        arr.flatMap(t => typeof t === 'string' ? t.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : []);

      const rawMetaTags = question.metadata?.tags || [];
      const rawDbTags = dbTags;
      const mergedTags = Array.from(new Set([...normalizeTagArray(rawMetaTags), ...normalizeTagArray(rawDbTags)]));

      this.questionForm.patchValue({
        name: question.name,
        question_text: this.importExport.cleanHtml(question.question_text),
        qtype: question.qtype,
        general_feedback: this.importExport.cleanHtml(question.general_feedback),
        default_grade: question.default_grade,
        penalty: question.penalty,
        status: question.status,
        version: question.version || 1,
        parent_id: question.parent_id,
        category_id: question.category_id || null,
        single: question.metadata?.single !== undefined ? question.metadata.single : true,
        shuffleanswers: question.metadata?.shuffleanswers !== undefined ? question.metadata.shuffleanswers : true,
        answernumbering: question.metadata?.answernumbering || 'abc',
        correct_feedback: question.metadata?.correct_feedback !== undefined ? question.metadata.correct_feedback : 'Your answer is correct.',
        partially_correct_feedback: question.metadata?.partially_correct_feedback !== undefined ? question.metadata.partially_correct_feedback : 'Your answer is partially correct.',
        incorrect_feedback: question.metadata?.incorrect_feedback !== undefined ? question.metadata.incorrect_feedback : 'Your answer is incorrect.',
        show_num_correct: question.metadata?.show_num_correct !== undefined ? question.metadata.show_num_correct : true,
        tags: mergedTags,
        bloom_level: question.bloom_level || question.metadata?.bloom_level || '',
        learning_outcome: question.learning_outcome || question.metadata?.learning_outcome || '',
        expected_difficulty: question.expected_difficulty || question.metadata?.expected_difficulty || '',
        gapfill_mode: question.metadata?.gapfill_mode || 'dragdrop',
        gapfill_delimiters: question.metadata?.gapfill_delimiters || '[]',
        gapfill_casesensitive: question.metadata?.gapfill_casesensitive !== undefined ? question.metadata.gapfill_casesensitive : false,
        gapfill_fixedgapsize: question.metadata?.gapfill_fixedgapsize !== undefined ? question.metadata.gapfill_fixedgapsize : true
      }, { emitEvent: false });

      // Determine difficulty level on load
      const diffTag = mergedTags.find(t => typeof t === 'string' && (t === 'l1' || t === 'l2' || t === 'l3'));
      if (diffTag) {
        this.difficulty.set(diffTag.toUpperCase());
      } else {
        this.difficulty.set('');
      }

      // History is already handled and synced above

      // Handle metadata/image
      this.questionMetadata.set(question.metadata || {});
      
      const authorId = question.metadata?.author_id || question.created_by;
      this.questionAuthorId.set(authorId);
      
      // Review Lock Logic (matches Teacher Dashboard canEditQuestion matrix)
      const user = this.supabase.currentUser();
      const isAuthor = !!user && (
        authorId === user.id ||
        question.created_by === user.id ||
        (!!user.email && (question.metadata?.author_email || '').toLowerCase() === user.email.toLowerCase())
      );
      const status = question.status;
      const role = this.supabase.currentUserRole();

      // Lock conditions:
      // 1. Approved (Ready): frozen for non-admins
      // 2. Admin Review (pending_review / assigned) & Pre-Testing (testing): locked for ALL non-admins
      // 3. Teacher Review (pending_teacher_review): locked for author & TAs; editable by Senior Teacher reviewer or Admin
      // 4. Draft: private to author (unless Admin)
      const shouldLock = !this.isAdmin && (
        status === 'approved' ||
        status === 'pending_review' ||
        status === 'assigned' ||
        status === 'testing' ||
        (status === 'pending_teacher_review' && (isAuthor || role !== 'teacher')) ||
        (status === 'draft' && !isAuthor)
      );

      this.isLocked.set(shouldLock);

      if (question.metadata?.image_url) {
        this.imagePreview.set(question.metadata.image_url);
        this.questionForm.patchValue({ image_url: question.metadata.image_url });
      }

      // Populate answers
      const answersArray = this.answers;
      answersArray.clear();
      answers.forEach((ans: any) => {
        const { text, imageUrl } = this.parseAnswerTextAndImage(ans.answer_text);
        let subQ = '';
        let matchA = '';
        if (question.qtype === 'match' || question.qtype === 'matching') {
          const sepIdx = text.lastIndexOf(' | ');
          if (sepIdx !== -1) {
            subQ = text.slice(0, sepIdx);
            matchA = text.slice(sepIdx + 3);
          } else {
            subQ = '';
            matchA = text;
          }
        }
        let markerShape = 'circle';
        let markerCoords = '';
        let markerInfinite = true;
        if (question.qtype === 'ddmarker') {
          const feedbackText = ans.feedback || '';
          const parts = feedbackText.split(' | ');
          if (parts.length > 0) markerShape = parts[0];
          if (parts.length > 1) markerCoords = parts[1];
          if (parts.length > 2) markerInfinite = parts[2] !== 'false';
        }
        const group = this.fb.group({
          answer_text: [this.importExport.cleanHtml(text)],
          match_subquestion: [subQ],
          match_answer: [matchA],
          marker_shape: [markerShape],
          marker_coords: [markerCoords],
          marker_infinite: [markerInfinite],
          fraction: [ans.fraction, Validators.required],
          isCorrect: [ans.fraction > 0],
          feedback: [this.importExport.cleanHtml(ans.feedback || '')],
          image_url: [imageUrl],
          uploading: [false],
          x: [ans.x || 50],
          y: [ans.y || 50]
        });

        this.setupAnswerGroup(group);
        answersArray.push(group);
      });

      // Apply lock/unlock AFTER all answer FormGroups are populated so answer inputs are also disabled
      if (this.isLocked()) {
        this.questionForm.disable({ emitEvent: false });
      } else {
        this.questionForm.enable({ emitEvent: false });
      }

      if (this.spellCheckActive()) {
        this.runSpellCheck();
      }

      // Reload categories now that category_id is set, so any assigned (non-owned) category
      // gets fetched and added to the dropdown (fixes imported question category visibility).
      await this.loadFormCategories();

    } catch (err: any) {
      console.error('Load error:', err);
    } finally {
      this.loading.set(false);
    }
  }

  async loadFormCategories() {
    let user = this.supabase.currentUser();
    if (!user) {
      try {
        const { data: { session } } = await this.supabase.auth.getSession();
        if (session?.user) {
          this.supabase.currentUser.set(session.user);
          user = session.user;
        }
      } catch (e) {
        console.warn('loadFormCategories: Failed to get session:', e);
      }
    }
    const role = this.supabase.currentUserRole();
    if (!user) return;

    const { data, error } = await this.supabase.db
      .from('question_categories')
      .select('*')
      .order('sort_order', { ascending: true });

    if (error || !data) return;

    const byId = new Map<string, any>();
    data.forEach(c => byId.set(c.id, c));

    const collectBranch = (rootId: string, out: Set<string>) => {
      out.add(rootId);
      const stack = [rootId];
      while (stack.length > 0) {
        const curr = stack.pop()!;
        for (const c of data) {
          if (c.parent_id === curr && !out.has(c.id)) {
            out.add(c.id);
            stack.push(c.id);
          }
        }
      }
    };

    const currentCategoryId = this.questionForm.get('category_id')?.value;

    // Resolve teacher's specialization from currentUserProfile (or profiles table fallback)
    let specIds: string[] = this.supabase.currentUserProfile()?.specialization || [];
    if (role !== 'admin' && role !== 'super_admin' && specIds.length === 0) {
      try {
        const { data: profile } = await this.supabase.db
          .from('profiles')
          .select('specialization')
          .eq('id', user.id)
          .maybeSingle();
        if (profile?.specialization?.length) {
          specIds = profile.specialization;
        }
      } catch {}
    }

    // Admins/Super Admins see all categories; Teachers follow specialization (if set) or own + Global
    let filteredData = data;
    if (role !== 'admin' && role !== 'super_admin') {
      const allowedIds = new Set<string>();
      if (specIds.length > 0) {
        specIds.forEach(specId => collectBranch(specId, allowedIds));
        data.filter(c => c.created_by === user!.id).forEach(c => collectBranch(c.id, allowedIds));
      } else {
        data.filter(c => !!c.is_global || c.created_by === user!.id).forEach(c => collectBranch(c.id, allowedIds));
      }
      if (currentCategoryId) {
        allowedIds.add(currentCategoryId);
      }
      // Keep ancestors so sub-categories render under their parent
      const withAncestors = new Set<string>(allowedIds);
      for (const id of allowedIds) {
        let curr = byId.get(id);
        const seen = new Set<string>([id]);
        while (curr?.parent_id && byId.has(curr.parent_id) && !seen.has(curr.parent_id)) {
          seen.add(curr.parent_id);
          withAncestors.add(curr.parent_id);
          curr = byId.get(curr.parent_id);
        }
      }
      filteredData = data.filter(c => withAncestors.has(c.id));
    }

    // Build flat hierarchy
    const map = new Map<string, any>();
    filteredData.forEach(c => map.set(c.id, { ...c, children: [] }));
    const roots: any[] = [];
    filteredData.forEach(c => {
      if (c.parent_id && map.has(c.parent_id)) {
        map.get(c.parent_id).children.push(map.get(c.id));
      } else {
        roots.push(map.get(c.id));
      }
    });

    const flatten = (cats: any[], depth = 0, parentPath = ''): { id: string; name: string; depth: number; fullPath: string }[] => {
      let result: { id: string; name: string; depth: number; fullPath: string }[] = [];
      cats.forEach(c => {
        const cleanName = String(c.name || '').trim();
        const fullPath = parentPath ? `${parentPath} / ${cleanName}` : cleanName;
        result.push({ id: c.id, name: cleanName, depth, fullPath });
        if (c.children?.length) result = result.concat(flatten(c.children, depth + 1, fullPath));
      });
      return result;
    };

    let flatList = flatten(roots);

    // BUGFIX: If the question already has a category assigned (e.g. from import)
    // that wasn't included above, fetch and display it.
    if (currentCategoryId && !flatList.some(c => c.id === currentCategoryId)) {
      try {
        const { data: extraCat } = await this.supabase.db
          .from('question_categories')
          .select('id, name')
          .eq('id', currentCategoryId)
          .single();
        if (extraCat) {
          flatList = [{ id: extraCat.id, name: extraCat.name + ' (assigned)', depth: 0, fullPath: extraCat.name + ' (assigned)' }, ...flatList];
        }
      } catch (e) {
        console.warn('Could not fetch assigned category:', e);
      }
    }

    this.formCategories.set(flatList);

    // Re-sync the selected category_id once options are populated so the <select> DOM binds the sub-category
    if (currentCategoryId) {
      this.questionForm.get('category_id')?.setValue(currentCategoryId, { emitEvent: false });
    }
  }

  async createCategory() {
    const name = this.newCategoryName().trim();
    if (!name) return;

    this.creatingCategory.set(true);
    try {
      // Get the max sort_order to place the new category at the end
      const { data: existing } = await this.supabase.db
        .from('question_categories')
        .select('sort_order')
        .order('sort_order', { ascending: false })
        .limit(1);

      const nextOrder = (existing?.[0]?.sort_order || 0) + 1;

      const { data: newCat, error } = await this.supabase.db
        .from('question_categories')
        .insert({
          name: name,
          parent_id: this.newCategoryParent() || null,
          sort_order: nextOrder,
          created_by: this.supabase.currentUser()?.id,
          is_global: this.newCategoryIsGlobal() && this.supabase.currentUserRole() === 'admin'
        })
        .select()
        .single();

      if (error) throw error;

      // Refresh category list
      await this.loadFormCategories();

      // Auto-select the newly created category
      this.questionForm.patchValue({ category_id: newCat.id });

      // Reset the inline form
      this.newCategoryName.set('');
      this.newCategoryParent.set(null);
      this.showNewCategory.set(false);

      this.showToast('Category "' + name + '" created!', 'success');
    } catch (err: any) {
      this.showToast('Error creating category: ' + err.message, 'error');
    } finally {
      this.creatingCategory.set(false);
    }
  }

  onDragOver(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);
  }

  async onDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);

    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      await this.processFile(files[0]);
    }
  }

  async onFileSelected(event: any) {
    const file = event.target.files[0];
    if (file) await this.processFile(file);
  }

  private async processFile(file: File) {
    this.uploading.set(true);
    try {
      // 1. Optimize Image
      const optimizedFile = await this.optimizeImage(file);
      
      // 2. Upload to Supabase Storage (using .db for the client)
      const fileName = `${Date.now()}_${file.name.replace(/\s+/g, '_')}`;
      const { data, error } = await this.supabase.db.storage
        .from('question-images')
        .upload(fileName, optimizedFile);

      if (error) throw error;

      // 3. Get Public URL
      const { data: { publicUrl } } = this.supabase.db.storage
        .from('question-images')
        .getPublicUrl(fileName);

      this.questionForm.patchValue({ image_url: publicUrl });
      this.imagePreview.set(publicUrl);
    } catch (err: any) {
      console.error('Upload error:', err);
      alert('Failed to upload image: ' + err.message);
    } finally {
      this.uploading.set(false);
    }
  }

  private optimizeImage(file: File): Promise<Blob> {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = (e: any) => {
        const img = new Image();
        img.src = e.target.result;
        img.onload = () => {
          const canvas = document.createElement('canvas');
          let width = img.width;
          let height = img.height;

          const MAX_WIDTH = 1200;
          if (width > MAX_WIDTH) {
            height *= MAX_WIDTH / width;
            width = MAX_WIDTH;
          }

          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx?.drawImage(img, 0, 0, width, height);

          canvas.toBlob((blob) => {
            resolve(blob as Blob);
          }, 'image/jpeg', 0.7);
        };
      };
    });
  }

  handleTypeChange(type: string | null) {
    this.showImageUpload.set(false);
    while (this.answers.length) {
      this.answers.removeAt(0);
    }

    if (type === 'truefalse') {
      this.answers.push(this.fb.group({ answer_text: ['True', Validators.required], fraction: [100, Validators.required], feedback: [''] }));
      this.answers.push(this.fb.group({ answer_text: ['False', Validators.required], fraction: [0, Validators.required], feedback: [''] }));
    } else if (type === 'ddimageortext' || type === 'ordering' || type === 'match' || type === 'ddmarker') {
      this.answers.push(this.createAnswer(0));
      this.answers.push(this.createAnswer(0));
      this.answers.push(this.createAnswer(0));
    } else if (type === 'essay' || type === 'coderunner') {
      // Empty
    } else {
      this.answers.push(this.createAnswer(0));
      this.answers.push(this.createAnswer(0));
      this.answers.push(this.createAnswer(0));
      this.answers.push(this.createAnswer(0));
    }
  }

  get answers() {
    return this.questionForm.get('answers') as FormArray;
  }

  get isReady() {
    return this.questionForm.get('status')?.value === 'approved';
  }

  get isNewVersion() {
    const v = this.questionForm.get('version')?.value;
    return v && Number(v) > 1;
  }

  createAnswer(fraction = 0) {
    const group = this.fb.group({
      answer_text: [''],
      match_subquestion: [''],
      match_answer: [''],
      marker_shape: ['circle'],
      marker_coords: [''],
      marker_infinite: [true],
      fraction: [fraction, Validators.required],
      isCorrect: [fraction > 0],
      feedback: [''],
      image_url: [''],
      uploading: [false],
      x: [50],
      y: [50]
    });

    this.setupAnswerGroup(group);
    return group;
  }

  setupAnswerGroup(group: FormGroup) {
    group.get('fraction')?.valueChanges.subscribe((val: any) => {
      const qtype = this.questionForm.get('qtype')?.value;
      const isSingle = this.questionForm.get('single')?.value !== false;
      const numVal = Number(val);
      
      group.get('isCorrect')?.setValue(numVal > 0, { emitEvent: false });

      if (qtype === 'multichoice' && isSingle && numVal > 0) {
        this.answers.controls.forEach(ctrl => {
          if (ctrl !== group) {
            ctrl.get('fraction')?.setValue(0, { emitEvent: false });
            ctrl.get('isCorrect')?.setValue(false, { emitEvent: false });
          }
        });
      }
    });
  }

  parseAnswerTextAndImage(html: string): { text: string, imageUrl: string } {
    if (!html) return { text: '', imageUrl: '' };
    const imgRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/i;
    const match = html.match(imgRegex);
    if (match && match[1]) {
      const imageUrl = match[1];
      const text = html.replace(imgRegex, '').trim();
      return { text, imageUrl };
    }
    return { text: html, imageUrl: '' };
  }

  async uploadAnswerImage(index: number, event: any) {
    const file = event.target.files?.[0];
    if (!file) return;

    const group = this.answers.at(index) as FormGroup;
    group.get('uploading')?.setValue(true);

    try {
      const optimizedFile = await this.optimizeImage(file);
      
      const fileName = `${Date.now()}_ans_${index}_${file.name.replace(/\s+/g, '_')}`;
      const { data, error } = await this.supabase.db.storage
        .from('question-images')
        .upload(fileName, optimizedFile);

      if (error) throw error;

      const { data: { publicUrl } } = this.supabase.db.storage
        .from('question-images')
        .getPublicUrl(fileName);

      group.get('image_url')?.setValue(publicUrl);
    } catch (err: any) {
      console.error('Answer image upload error:', err);
      alert('Failed to upload answer image: ' + err.message);
    } finally {
      group.get('uploading')?.setValue(false);
    }
  }

  removeAnswerImage(index: number) {
    const group = this.answers.at(index) as FormGroup;
    group.get('image_url')?.setValue('');
  }

  compareFractions(o1: any, o2: any): boolean {
    if (Number(o1) > 0 && Number(o2) > 0) return true;
    return Number(o1) === Number(o2);
  }

  getTrueFalseCorrectAnswer(): string {
    if (this.answers.length < 2) return 'True';
    const firstAnsFraction = Number(this.answers.at(0)?.get('fraction')?.value || 0);
    return firstAnsFraction > 0 ? 'True' : 'False';
  }

  setTrueFalseCorrectAnswer(value: string) {
    if (this.answers.length >= 2) {
      if (value === 'True') {
        this.answers.at(0).get('fraction')?.setValue(100);
        this.answers.at(1).get('fraction')?.setValue(0);
      } else {
        this.answers.at(0).get('fraction')?.setValue(0);
        this.answers.at(1).get('fraction')?.setValue(100);
      }
    }
  }

  isAnswerCorrect(index: number): boolean {
    const fraction = this.answers.at(index).get('fraction')?.value;
    return Number(fraction) > 0;
  }

  toggleAnswerCorrect(index: number) {
    const isSingle = this.questionForm.get('single')?.value !== false;
    const isCurrentlyCorrect = this.isAnswerCorrect(index);
    
    if (isSingle) {
      // For single answer, we force only ONE to be 100%, all others to 0%
      this.answers.controls.forEach((control, i) => {
        // If it was already correct, clicking it unmarks it. 
        // If it was not correct, clicking it marks it and unmarks all others.
        control.get('fraction')?.setValue(i === index && !isCurrentlyCorrect ? 100 : 0, { emitEvent: false });
      });
    } else {
      // For multiple answers, we toggle and then auto-balance the percentages
      const control = this.answers.at(index).get('fraction');
      control?.setValue(isCurrentlyCorrect ? 0 : 100);
      this.autoBalanceGrades(true);
    }
    this.bumpFormTick();
  }

  autoBalanceGrades(silent = false) {
    const qtype = this.questionForm.get('qtype')?.value;
    const isSingle = this.questionForm.get('single')?.value !== false;
    const answers = this.answers.controls;
    
    // For single choice, only one can be correct
    if (isSingle) {
      return; 
    }

    const correctAnswers = answers.filter(a => Number(a.get('fraction')?.value) > 0);
    
    if (correctAnswers.length === 0) {
      if (!silent) this.showToast('Please mark at least one answer as correct.', 'info');
      return;
    }

    const rawShare = 100 / correctAnswers.length;
    // Snap to the nearest Moodle-allowed fraction so DB and XML are always compatible
    const snappedShare = this.snapToMoodleFraction(rawShare);

    answers.forEach(a => {
      if (Number(a.get('fraction')?.value) > 0) {
        a.get('fraction')?.setValue(snappedShare, { emitEvent: false });
      }
    });

    if (!silent) {
      this.showToast(`Grades balanced! Each correct answer is now ${snappedShare}%.`);
    }
  }

  /** Moodle allowed fractions (0-100 percentage scale) */
  private readonly MOODLE_ALLOWED_FRACTIONS = [
    -100, -83.33333, -75, -66.66667, -60, -50,
    -40, -33.33333, -25, -20, -16.66667, -10,
    0,
    10, 16.66667, 20, 25, 33.33333, 40, 50,
    60, 66.66667, 75, 80, 83.33333, 90, 100
  ];

  /** Snap any raw fraction value to the nearest Moodle-allowed fraction */
  private snapToMoodleFraction(raw: number): number {
    if (this.MOODLE_ALLOWED_FRACTIONS.includes(raw)) return raw;
    let best = this.MOODLE_ALLOWED_FRACTIONS[0];
    let bestDist = Math.abs(raw - best);
    for (const allowed of this.MOODLE_ALLOWED_FRACTIONS) {
      const dist = Math.abs(raw - allowed);
      if (dist < bestDist) { bestDist = dist; best = allowed; }
    }
    return best;
  }

  resetAllPreviewState() {
    this.studentSelectedAnswers.set([]);
    this.previewDdImageZones.set({});
    this.previewDraggingDdImage.set(null);
    this.previewDdwtosSlots.set({});
    this.previewDraggingDdwtos.set(null);
    this.previewMatchPicks.set({});
    this.previewShortText.set('');
    this.previewResult.set(null);
  }

  private previewDdwtosCache: { raw: string; segments: Array<{ type: 'text'; text: string } | { type: 'slot'; slotNo: number }> } | null = null;
  private previewMatchOptsCache: { key: string; options: string[] } | null = null;

  trackByIdx(index: number): number {
    return index;
  }

  getPreviewDdwtosSegments(): Array<{ type: 'text'; text: string } | { type: 'slot'; slotNo: number }> {
    const raw = String(this.questionForm.get('question_text')?.value || '');
    if (this.previewDdwtosCache && this.previewDdwtosCache.raw === raw) {
      return this.previewDdwtosCache.segments;
    }
    const segments: Array<{ type: 'text'; text: string } | { type: 'slot'; slotNo: number }> = [];
    const regex = /\[\[(\d+)\]\]/g;
    let lastIdx = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(raw)) !== null) {
      if (match.index > lastIdx) segments.push({ type: 'text', text: raw.slice(lastIdx, match.index) });
      segments.push({ type: 'slot', slotNo: parseInt(match[1], 10) });
      lastIdx = regex.lastIndex;
    }
    if (lastIdx < raw.length) segments.push({ type: 'text', text: raw.slice(lastIdx) });
    this.previewDdwtosCache = { raw, segments };
    return segments;
  }

  getPreviewDdwtosExpected(slotNo: number): string {
    return String(this.answers.at(slotNo - 1)?.get('answer_text')?.value || '').trim();
  }

  isPreviewDdwtosPlaced(word: string): boolean {
    return Object.values(this.previewDdwtosSlots()).includes(word);
  }

  onPreviewDdwtosDragStart(word: string, evt: DragEvent) {
    this.previewDraggingDdwtos.set(word);
    evt.dataTransfer?.setData('text/plain', word);
  }

  onPreviewDdwtosDrop(slotNo: number, evt: DragEvent) {
    evt.preventDefault();
    const word = evt.dataTransfer?.getData('text/plain') || this.previewDraggingDdwtos();
    this.previewDraggingDdwtos.set(null);
    if (!word) return;
    this.previewResult.set(null);
    this.previewDdwtosSlots.set({ ...this.previewDdwtosSlots(), [slotNo]: word });
  }

  placePreviewDdwtosWord(word: string) {
    this.previewResult.set(null);
    const slots = this.getPreviewDdwtosSegments().filter((s): s is { type: 'slot'; slotNo: number } => s.type === 'slot');
    const cur = this.previewDdwtosSlots();
    const empty = slots.find(s => !cur[s.slotNo]);
    if (!empty) return;
    this.previewDdwtosSlots.set({ ...cur, [empty.slotNo]: word });
  }

  clearPreviewDdwtosSlot(slotNo: number) {
    this.previewResult.set(null);
    const next = { ...this.previewDdwtosSlots() };
    delete next[slotNo];
    this.previewDdwtosSlots.set(next);
  }

  isPreviewDdImagePlaced(label: string): boolean {
    return Object.values(this.previewDdImageZones()).includes(label);
  }

  onPreviewDdImageDragStart(label: string, evt: DragEvent) {
    this.previewDraggingDdImage.set(label);
    evt.dataTransfer?.setData('text/plain', label);
  }

  onPreviewDdImageDrop(zoneIdx: number, evt: DragEvent) {
    evt.preventDefault();
    const label = evt.dataTransfer?.getData('text/plain') || this.previewDraggingDdImage();
    this.previewDraggingDdImage.set(null);
    if (!label) return;
    this.previewResult.set(null);
    this.previewDdImageZones.set({ ...this.previewDdImageZones(), [zoneIdx]: label });
  }

  placePreviewDdImageLabel(label: string) {
    this.previewResult.set(null);
    const cur = this.previewDdImageZones();
    for (let i = 0; i < this.answers.length; i++) {
      if (!cur[i]) {
        this.previewDdImageZones.set({ ...cur, [i]: label });
        return;
      }
    }
  }

  clearPreviewDdImageZone(zoneIdx: number) {
    this.previewResult.set(null);
    const next = { ...this.previewDdImageZones() };
    delete next[zoneIdx];
    this.previewDdImageZones.set(next);
  }

  getPreviewMatchOptions(): string[] {
    const rawVals: string[] = [];
    for (let i = 0; i < this.answers.length; i++) {
      rawVals.push(String(this.answers.at(i).get('match_answer')?.value || '').trim());
    }
    const key = rawVals.join('\u0000');
    if (this.previewMatchOptsCache && this.previewMatchOptsCache.key === key) {
      return this.previewMatchOptsCache.options;
    }
    const seen = new Set<string>();
    const opts: string[] = [];
    for (const val of rawVals) {
      if (val && !seen.has(val)) {
        seen.add(val);
        opts.push(val);
      }
    }
    this.previewMatchOptsCache = { key, options: opts };
    return opts;
  }

  setPreviewMatchPick(idx: number, val: string) {
    this.previewResult.set(null);
    this.previewMatchPicks.set({ ...this.previewMatchPicks(), [idx]: val || '' });
  }

  hasAnyPreviewInput(): boolean {
    const qtype = this.questionForm.get('qtype')?.value;
    if (qtype === 'ddimageortext' || qtype === 'ddmarker') {
      return Object.values(this.previewDdImageZones()).some(Boolean);
    }
    if (qtype === 'ddwtos' || qtype === 'gapselect') {
      return Object.values(this.previewDdwtosSlots()).some(Boolean);
    }
    if (qtype === 'match' || qtype === 'matching') {
      return Object.values(this.previewMatchPicks()).some(Boolean);
    }
    if (qtype === 'shortanswer' || qtype === 'numerical') {
      return this.previewShortText().trim().length > 0;
    }
    return this.studentSelectedAnswers().length > 0;
  }

  checkWizardPreviewAnswer() {
    const qtype = this.questionForm.get('qtype')?.value;
    if (qtype === 'multichoice' || qtype === 'truefalse') {
      this.checkPreviewAnswer();
      return;
    }
    if (qtype === 'ddimageortext' || qtype === 'ddmarker') {
      const total = this.answers.length;
      if (total === 0) return;
      const placed = this.previewDdImageZones();
      let correct = 0;
      for (let i = 0; i < total; i++) {
        const expected = String(this.answers.at(i).get('answer_text')?.value || '').trim();
        if ((placed[i] || '').trim() === expected) correct++;
      }
      const grade = Math.round((correct / total) * 100);
      this.previewResult.set({
        isCorrect: grade >= 99,
        grade,
        feedback: grade >= 99 ? 'Perfect! All items are placed correctly.' : `${correct} of ${total} placed correctly.`
      });
      return;
    }
    if (qtype === 'ddwtos' || qtype === 'gapselect') {
      const slots = this.getPreviewDdwtosSegments().filter((s): s is { type: 'slot'; slotNo: number } => s.type === 'slot');
      if (slots.length === 0) return;
      const placed = this.previewDdwtosSlots();
      let correct = 0;
      for (const s of slots) {
        if ((placed[s.slotNo] || '').trim() === this.getPreviewDdwtosExpected(s.slotNo)) correct++;
      }
      const grade = Math.round((correct / slots.length) * 100);
      this.previewResult.set({
        isCorrect: grade >= 99,
        grade,
        feedback: grade >= 99 ? 'Correct!' : `${correct} of ${slots.length} blanks correct.`
      });
      return;
    }
    if (qtype === 'match' || qtype === 'matching') {
      const picks = this.previewMatchPicks();
      let total = 0;
      let correct = 0;
      for (let i = 0; i < this.answers.length; i++) {
        const subQ = String(this.answers.at(i).get('match_subquestion')?.value || '').trim();
        const ans = String(this.answers.at(i).get('match_answer')?.value || '').trim();
        if (!subQ) continue;
        total++;
        if ((picks[i] || '') === ans) correct++;
      }
      if (total === 0) return;
      const grade = Math.round((correct / total) * 100);
      this.previewResult.set({
        isCorrect: grade >= 99,
        grade,
        feedback: grade >= 99 ? 'All matches correct!' : `${correct} of ${total} matches correct.`
      });
      return;
    }
    if (qtype === 'shortanswer' || qtype === 'numerical') {
      const typed = this.previewShortText().trim().toLowerCase();
      let best = 0;
      for (let i = 0; i < this.answers.length; i++) {
        const expected = String(this.answers.at(i).get('answer_text')?.value || '').trim().toLowerCase();
        const frac = Number(this.answers.at(i).get('fraction')?.value || 0);
        if (expected && typed === expected && frac > best) best = frac;
      }
      this.previewResult.set({
        isCorrect: best >= 99,
        grade: Math.round(best),
        feedback: best >= 99 ? 'Correct!' : best > 0 ? 'Partially correct.' : 'Incorrect answer.'
      });
    }
  }

  onDesignerImgLoad(evt: Event) {
    const img = evt.target as HTMLImageElement | null;
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    this.designerImgDims.set({ w: img.naturalWidth, h: img.naturalHeight });
  }

  getDesignerPinLeftPct(index: number): number {
    const x = Number(this.answers.at(index)?.get('x')?.value ?? 0);
    const dims = this.designerImgDims();
    const hasPixelDrops = Array.isArray(this.questionMetadata()?.ddimageortext_drops) || x > 100 || Number(this.answers.at(index)?.get('y')?.value ?? 0) > 100;
    const pct = (hasPixelDrops || dims.w > 0) && dims.w > 0 && x > 0
      ? (x <= 100 && !hasPixelDrops ? x : (x / dims.w) * 100)
      : (x || 20 + ((index * 22) % 60));
    return Math.max(4, Math.min(96, pct));
  }

  getDesignerPinTopPct(index: number): number {
    const y = Number(this.answers.at(index)?.get('y')?.value ?? 0);
    const dims = this.designerImgDims();
    const hasPixelDrops = Array.isArray(this.questionMetadata()?.ddimageortext_drops) || Number(this.answers.at(index)?.get('x')?.value ?? 0) > 100 || y > 100;
    const pct = (hasPixelDrops || dims.h > 0) && dims.h > 0 && y > 0
      ? (y <= 100 && !hasPixelDrops ? y : (y / dims.h) * 100)
      : (y || 50);
    return Math.max(6, Math.min(94, pct));
  }

  getMarkerCenterCoords(index: number): { x: number; y: number } {
    const raw = String(this.answers.at(index)?.get('marker_coords')?.value || '').trim();
    if (raw) {
      const firstPair = raw.split(';')[0] || '';
      const parts = firstPair.split(',').map(n => parseFloat(n.trim()));
      if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        return { x: parts[0], y: parts[1] };
      }
    }
    const x = Number(this.answers.at(index)?.get('x')?.value ?? 0);
    const y = Number(this.answers.at(index)?.get('y')?.value ?? 0);
    return { x, y };
  }

  getDesignerMarkerLeftPct(index: number): number {
    const { x, y } = this.getMarkerCenterCoords(index);
    const dims = this.designerImgDims();
    const usesPixels = dims.w > 0 && (x > 100 || y > 100 || String(this.answers.at(index)?.get('marker_coords')?.value || '').includes(';'));
    const pct = usesPixels && dims.w > 0 && x > 0
      ? (x / dims.w) * 100
      : (x || 20 + ((index * 24) % 60));
    return Math.max(4, Math.min(96, pct));
  }

  getDesignerMarkerTopPct(index: number): number {
    const { x, y } = this.getMarkerCenterCoords(index);
    const dims = this.designerImgDims();
    const usesPixels = dims.h > 0 && (x > 100 || y > 100 || String(this.answers.at(index)?.get('marker_coords')?.value || '').includes(';'));
    const pct = usesPixels && dims.h > 0 && y > 0
      ? (y / dims.h) * 100
      : (y || 50);
    return Math.max(6, Math.min(94, pct));
  }

  private updateDesignerMarkerPosition(index: number, finalX: number, finalY: number) {
    const answer = this.answers.at(index);
    if (!answer) return;
    const shape = String(answer.get('marker_shape')?.value || 'circle');
    const prevCoords = String(answer.get('marker_coords')?.value || '');
    const rest = prevCoords.includes(';') ? prevCoords.split(';').slice(1).join(';') : (shape === 'rectangle' ? '80,40' : '25');
    const newCoords = `${finalX},${finalY};${rest}`;
    answer.patchValue({
      x: finalX,
      y: finalY,
      marker_coords: newCoords
    });
  }

  onDesignerImageClick(event: MouseEvent) {
    if (this.isLocked()) return;
    const targetIdx = this.selectedDropPinIndex();
    if (targetIdx === null || targetIdx < 0 || targetIdx >= this.answers.length) return;
    const img = document.querySelector('#previewImg') as HTMLImageElement;
    if (!img) return;
    const rect = img.getBoundingClientRect();
    const pctX = Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100));
    const pctY = Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100));
    const dims = this.designerImgDims();
    const natW = dims.w || img.naturalWidth || 0;
    const natH = dims.h || img.naturalHeight || 0;
    const finalX = natW > 0 ? Math.round((pctX / 100) * natW) : Math.round(pctX);
    const finalY = natH > 0 ? Math.round((pctY / 100) * natH) : Math.round(pctY);
    if (this.questionForm.get('qtype')?.value === 'ddmarker') {
      this.updateDesignerMarkerPosition(targetIdx, finalX, finalY);
    } else {
      this.answers.at(targetIdx).patchValue({ x: finalX, y: finalY });
    }
  }

  // Start dragging a marker
  startDragging(index: number, event: MouseEvent) {
    if (!this.isPreviewMode() && this.isLocked()) return;
    event.preventDefault();
    event.stopPropagation();
    this.selectedDropPinIndex.set(index);
    this.activeDraggingIndex.set(index);
  }

  @HostListener('window:mousemove', ['$event'])
  onMouseMove(event: MouseEvent) {
    const index = this.activeDraggingIndex();
    if (index === null) return;

    const img = document.querySelector('#previewImg') as HTMLImageElement;
    if (!img) return;

    const rect = img.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 100;
    const y = ((event.clientY - rect.top) / rect.height) * 100;

    const boundedX = Math.max(0, Math.min(100, x));
    const boundedY = Math.max(0, Math.min(100, y));

    if (this.isPreviewMode()) {
      // Update student preview state
      const finalX = Math.round(boundedX * 100) / 100;
      const finalY = Math.round(boundedY * 100) / 100;
      this.studentPlacement.update(prev => ({
        ...prev,
        [index]: { x: finalX, y: finalY }
      }));
    } else {
      // Update form state (Designer mode) in exact image pixels for Moodle 5.0+ accuracy
      const dims = this.designerImgDims();
      const natW = dims.w || img.naturalWidth || 0;
      const natH = dims.h || img.naturalHeight || 0;
      const finalX = natW > 0 ? Math.round((boundedX / 100) * natW) : Math.round(boundedX);
      const finalY = natH > 0 ? Math.round((boundedY / 100) * natH) : Math.round(boundedY);
      if (this.questionForm.get('qtype')?.value === 'ddmarker') {
        this.updateDesignerMarkerPosition(index, finalX, finalY);
      } else {
        const answer = this.answers.at(index);
        answer.patchValue({
          x: finalX,
          y: finalY
        });
      }
    }
  }

  @HostListener('window:mouseup')
  stopDragging() {
    this.activeDraggingIndex.set(null);
  }

  togglePreview() {
    if (!this.isPreviewMode()) {
      const questionText = this.questionForm.get('question_text')?.value;
      const qtype = this.questionForm.get('qtype')?.value;
      const isMatch = qtype === 'match';
      const isGapfill = qtype === 'gapfill' || qtype === 'ddwtos' || qtype === 'gapselect';
      
      let hasAnswers = this.answers.controls.some(a => {
        if (isMatch) {
          return a.get('match_answer')?.value?.trim() !== '';
        }
        return a.get('answer_text')?.value?.trim() !== '';
      });
      
      if (isGapfill) {
        const segments = this.getParsedGapfillSegments();
        const hasGaps = segments.some(s => s.type === 'gap');
        if (!hasGaps) {
          const hint = (qtype === 'ddwtos' || qtype === 'gapselect')
            ? 'Please include at least one gap marker (e.g. [[1]], [[2]]) in your question text.'
            : 'Please include at least one gap (e.g. [gap]) in the question text.';
          this.showToast(hint, 'error');
          return;
        }
        hasAnswers = true;
      }
      
      if (!questionText?.trim() || !hasAnswers) {
        this.showToast('Please enter the question text and at least one answer before previewing.', 'error');
        return;
      }
      
      if (isGapfill) {
        // Cache segments and choices once
        const segments = this.getParsedGapfillSegments();
        this.parsedGapfillSegments.set(segments);
        
        const choices = this.getGapfillChoices();
        this.previewGapfillChoices.set(choices.sort(() => Math.random() - 0.5));
        this.studentGapfillAnswers.set({});
      }
      
      this.previewMatchChoices.set(this.getMatchAnswersList());
    }
    this.isPreviewMode.set(!this.isPreviewMode());
    this.resetPreview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  resetPreview() {
    this.previewResult.set(null);
    this.studentSelectedAnswers.set([]);
    this.studentTextAnswer.set('');
    this.studentPlacement.set({});
    this.studentMatchAnswers.set({});
    this.studentGapfillAnswers.set({});
    this.selectedGapfillChoiceForPlacement = null;
    this.draggedGapfillChoice = null;
  }

  parseGapNumber(raw: string): number {
    if (!raw) return NaN;
    const stripped = raw.replace(/<[^>]*>/g, '').trim();
    // Convert Khmer digits U+17E0..U+17E9 to Arabic digits 0..9
    const normalized = stripped.replace(/[\u17E0-\u17E9]/g, ch => String(ch.charCodeAt(0) - 0x17E0));
    const num = parseInt(normalized, 10);
    return isNaN(num) ? NaN : num;
  }

  cleanKhmerAndWhitespace(str: string): string {
    if (!str) return '';
    return str
      .replace(/<[^>]*>/g, '') // remove HTML tags
      .replace(/&nbsp;/gi, ' ') // convert &nbsp; to space
      .replace(/[\u200B-\u200D\uFEFF]/g, '') // remove zero-width spaces and invisible joiners
      .replace(/\s+/g, ' ') // collapse multiple whitespace
      .trim();
  }

  isStudentAnswerMatching(studentAns: string, opt: string, caseSensitive = false): boolean {
    if (!studentAns || !opt) return false;
    const cleanStudent = this.cleanKhmerAndWhitespace(studentAns);
    const cleanOpt = this.cleanKhmerAndWhitespace(opt);
    if (caseSensitive) {
      return cleanStudent === cleanOpt;
    }
    return cleanStudent.toLowerCase() === cleanOpt.toLowerCase();
  }

  getCorrectOptionsForGap(seg: { type: 'text' | 'gap'; content: string; gapIndex?: number; gapNumber?: number }): string[] {
    const rawContent = (seg.content || '').trim();
    const answersList = this.answers.value || [];
    const correctOptions: string[] = [];

    // 1. Try numeric reference (e.g. [[1]], [[2]], [[១]], [[២]], [1], [១])
    const num = this.parseGapNumber(rawContent);
    if (!isNaN(num) && num >= 1 && num <= answersList.length) {
      const choiceText = (answersList[num - 1]?.answer_text || '').trim();
      if (choiceText) {
        correctOptions.push(choiceText);
      }
    }

    // 2. Try raw text inside brackets (e.g. [[cat]], [cat|kitten], [បញ្ចូលទិន្នន័យ])
    if (isNaN(num)) {
      const parts = rawContent.split('|').map(p => p.trim()).filter(Boolean);
      correctOptions.push(...parts);
    }

    // 3. Check if rawContent matches any answer_text in answersList
    answersList.forEach((ans: any) => {
      const ansText = (ans.answer_text || '').trim();
      if (ansText && this.isStudentAnswerMatching(ansText, rawContent)) {
        if (!correctOptions.includes(ansText)) {
          correctOptions.push(ansText);
        }
      }
    });

    // 4. Fallback: if correctOptions is still empty, include rawContent
    if (correctOptions.length === 0 && rawContent) {
      correctOptions.push(rawContent);
    }

    return correctOptions;
  }

  isGapCorrect(seg: { type: 'text' | 'gap'; content: string; gapIndex?: number; gapNumber?: number }): boolean {
    if (!this.previewResult() || seg.gapIndex === undefined) return false;
    const studentAns = (this.studentGapfillAnswers()[seg.gapIndex] || '').trim();
    if (!studentAns) return false;
    const caseSensitive = this.questionForm.get('gapfill_casesensitive')?.value === true;
    const correctOptions = this.getCorrectOptionsForGap(seg);

    return correctOptions.some(opt => this.isStudentAnswerMatching(studentAns, opt, caseSensitive));
  }

  getMatchAnswersList(): string[] {
    const answers = this.answers.value || [];
    const list: string[] = answers
      .map((a: any) => a.match_answer || '')
      .filter((v: string) => v.trim() !== '');
    return (Array.from(new Set(list)) as string[]).sort(() => Math.random() - 0.5); // Shuffle for the student
  }

  updateStudentMatchAnswer(index: number, value: string) {
    this.studentMatchAnswers.update(prev => ({
      ...prev,
      [index]: value
    }));
  }

  // Gapfill Helpers
  escapeRegex(str: string): string {
    return str.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
  }

  getParsedGapfillSegments(): { type: 'text' | 'gap'; content: string; gapIndex?: number; gapNumber?: number }[] {
    const text = this.questionForm.get('question_text')?.value || '';
    const qtype = this.questionForm.get('qtype')?.value;
    
    let regex: RegExp;
    if (qtype === 'ddwtos' || qtype === 'gapselect') {
      // Matches [[1]], [[2]], [[១]], [[text]], or [1], [១], [text]
      regex = /\[\[(.*?)\]\]|\[(.*?)\]/g;
    } else {
      const delimiters = this.questionForm.get('gapfill_delimiters')?.value || '[]';
      if (delimiters === '[]') {
        regex = /\[\[(.*?)\]\]|\[(.*?)\]/g;
      } else {
        let startChar = delimiters[0] || '[';
        let endChar = delimiters[1] || startChar;
        const startEsc = this.escapeRegex(startChar);
        const endEsc = this.escapeRegex(endChar);
        regex = new RegExp(`${startEsc}(.*?)${endEsc}`, 'g');
      }
    }

    const segments: { type: 'text' | 'gap'; content: string; gapIndex?: number; gapNumber?: number }[] = [];
    let lastIndex = 0;
    let gapIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(text)) !== null) {
      if (match.index === regex.lastIndex) {
        regex.lastIndex++;
      }
      const plainText = text.substring(lastIndex, match.index);
      if (plainText) {
        segments.push({ type: 'text', content: plainText });
      }
      const rawContent = (match[1] !== undefined ? match[1] : match[2]) || '';
      const num = this.parseGapNumber(rawContent);
      segments.push({
        type: 'gap',
        content: rawContent,
        gapIndex: gapIndex++,
        gapNumber: !isNaN(num) ? num : (gapIndex)
      });
      lastIndex = regex.lastIndex;
    }
    const remainingText = text.substring(lastIndex);
    if (remainingText) {
      segments.push({ type: 'text', content: remainingText });
    }
    return segments;
  }

  getGapfillChoices(): string[] {
    const qtype = this.questionForm.get('qtype')?.value;
    const segments = this.getParsedGapfillSegments();
    const answersList = (this.answers.value || [])
      .map((a: any) => (a.answer_text || '').trim())
      .filter((v: string) => v.length > 0);

    const namedGaps: string[] = [];
    segments.forEach(s => {
      if (s.type === 'gap') {
        const num = this.parseGapNumber(s.content);
        if (isNaN(num)) {
          s.content.split('|').forEach(part => {
            const trimmed = part.trim();
            if (trimmed) namedGaps.push(trimmed);
          });
        }
      }
    });

    const all = Array.from(new Set([...answersList, ...namedGaps]));
    return all.length > 0 ? all : ['Choice 1', 'Choice 2'];
  }

  // Interactive Placement for Gap Fill
  draggedGapfillChoice: string | null = null;
  selectedGapfillChoiceForPlacement: string | null = null;

  onGapfillDragStart(choice: string) {
    if (this.previewResult()) return;
    this.draggedGapfillChoice = choice;
  }

  onGapfillDrop(gapIndex: number, event: DragEvent) {
    event.preventDefault();
    if (this.previewResult()) return;
    if (this.draggedGapfillChoice) {
      this.studentGapfillAnswers.update(prev => ({
        ...prev,
        [gapIndex]: this.draggedGapfillChoice!
      }));
      this.draggedGapfillChoice = null;
    }
  }

  allowGapfillDrop(event: DragEvent) {
    event.preventDefault();
  }

  selectGapfillChoice(choice: string) {
    if (this.previewResult()) return;
    this.selectedGapfillChoiceForPlacement = this.selectedGapfillChoiceForPlacement === choice ? null : choice;
  }

  placeGapfillChoice(gapIndex: number) {
    if (this.previewResult()) return;
    if (this.selectedGapfillChoiceForPlacement) {
      this.studentGapfillAnswers.update(prev => ({
        ...prev,
        [gapIndex]: this.selectedGapfillChoiceForPlacement!
      }));
      this.selectedGapfillChoiceForPlacement = null;
    } else {
      // Click again to clear/return the choice to the bank
      this.studentGapfillAnswers.update(prev => {
        const copy = { ...prev };
        delete copy[gapIndex];
        return copy;
      });
    }
  }

  updateGapfillTextAnswer(gapIndex: number, event: Event) {
    if (this.previewResult()) return;
    const value = (event.target as HTMLInputElement).value;
    this.studentGapfillAnswers.update(prev => ({
      ...prev,
      [gapIndex]: value
    }));
  }

  updateGapfillDropdownAnswer(gapIndex: number, value: string) {
    if (this.previewResult()) return;
    this.studentGapfillAnswers.update(prev => ({
      ...prev,
      [gapIndex]: value
    }));
  }

  getSvgPolygonPoints(coordsStr: string): string {
    if (!coordsStr) return '';
    return coordsStr.replace(/;/g, ' ');
  }

  checkPreviewAnswer() {
    const qtype = this.questionForm.get('qtype')?.value;
    const answers = this.answers.value;
    let isCorrect = false;
    let feedback = '';
    let grade = 0;

    if (['multichoice', 'truefalse', 'multichoiceanswernone'].includes(qtype!)) {
      const selectedIndices = this.studentSelectedAnswers();
      const isSingle = this.questionForm.get('single')?.value !== false;
      
      if (selectedIndices.length > 0) {
        if (isSingle) {
          const selected = answers[selectedIndices[0]];
          grade = selected.fraction;
          isCorrect = grade === 100;
          
          const correctFb = this.questionForm.get('correct_feedback')?.value || 'Your answer is correct.';
          const incorrectFb = this.questionForm.get('incorrect_feedback')?.value || 'Your answer is incorrect.';
          
          feedback = isCorrect ? correctFb : incorrectFb;
          if (selected.feedback) {
            feedback += '\n\n' + selected.feedback;
          }
        } else {
          // Sum up fractions for multiple answers
          grade = selectedIndices.reduce((acc, idx) => acc + (answers[idx].fraction || 0), 0);
          isCorrect = grade >= 99;
          const isPartiallyCorrect = grade > 0 && grade < 99;
          
          const correctFb = this.questionForm.get('correct_feedback')?.value || 'Your answer is correct.';
          const partiallyCorrectFb = this.questionForm.get('partially_correct_feedback')?.value || 'Your answer is partially correct.';
          const incorrectFb = this.questionForm.get('incorrect_feedback')?.value || 'Your answer is incorrect.';
          
          if (isCorrect) {
            feedback = correctFb;
          } else if (isPartiallyCorrect) {
            feedback = partiallyCorrectFb;
            if (this.questionForm.get('show_num_correct')?.value !== false) {
              const totalCorrectCount = answers.filter((a: any) => a.fraction > 0).length;
              const selectedCorrectCount = selectedIndices.filter(idx => answers[idx].fraction > 0).length;
              feedback += `\nYou selected ${selectedCorrectCount} of ${totalCorrectCount} correct options.`;
            }
          } else {
            feedback = incorrectFb;
          }
          
          // Add specific feedback for each selected answer
          const feedbacks = selectedIndices
            .map(idx => answers[idx].feedback)
            .filter(f => !!f);
          if (feedbacks.length > 0) {
            feedback += '\n\n' + feedbacks.join('\n');
          }
        }
      }
    } else if (['shortanswer', 'numerical'].includes(qtype!)) {
      const response = this.studentTextAnswer().trim().toLowerCase();
      const match = answers.find((a: any) => a.answer_text.trim().toLowerCase() === response);
      if (match) {
        grade = match.fraction;
        isCorrect = grade === 100;
        feedback = match.feedback || (isCorrect ? 'Correct!' : 'Partial credit.');
      } else {
        isCorrect = false;
        feedback = 'Incorrect answer.';
      }
    } else if (qtype === 'ddimageortext') {
      const placements = this.studentPlacement();
      const numTotal = answers.length;
      let numCorrect = 0;
      
      answers.forEach((ans: any, i: number) => {
        const studentPos = placements[i];
        if (studentPos) {
          // Check if student position is close to target position (within 8% range)
          const dist = Math.sqrt(Math.pow(studentPos.x - ans.x, 2) + Math.pow(studentPos.y - ans.y, 2));
          if (dist < 8) {
            numCorrect++;
          }
        }
      });
      
      grade = Math.round((numCorrect / numTotal) * 100);
      isCorrect = grade >= 99;
      feedback = isCorrect ? 'Perfect! All labels are in the correct spots.' : `You got ${numCorrect} out of ${numTotal} labels correct (${grade}%).`;
    } else if (qtype === 'match') {
      const selections = this.studentMatchAnswers();
      let totalQuestions = 0;
      let correctCount = 0;

      answers.forEach((ans: any, idx: number) => {
        if (ans.match_subquestion && ans.match_subquestion.trim() !== '') {
          totalQuestions++;
          const selected = selections[idx];
          if (selected === ans.match_answer) {
            correctCount++;
          }
        }
      });

      if (totalQuestions > 0) {
        grade = Math.round((correctCount / totalQuestions) * 100);
        isCorrect = grade === 100;
        feedback = isCorrect 
          ? 'Correct! All matches are correct.' 
          : `You got ${correctCount} out of ${totalQuestions} matches correct (${grade}%).`;
      } else {
        grade = 100;
        isCorrect = true;
        feedback = 'No matches to grade.';
      }
    } else if (qtype === 'ddmarker') {
      const placements = this.studentPlacement();
      let numCorrect = 0;
      let totalTargets = 0;

      answers.forEach((ans: any, i: number) => {
        if (!ans.answer_text?.trim()) return;
        totalTargets++;
        const studentPos = placements[i];

        if (studentPos) {
          const feedbackText = ans.feedback || '';
          const parts = feedbackText.split(' | ');
          const shape = parts[0] || 'circle';
          const coordsStr = parts[1] || '';

          if (shape === 'circle') {
            const coordParts = coordsStr.split(';');
            const centerParts = coordParts[0]?.split(',');
            const cx = parseFloat(centerParts?.[0] || '50');
            const cy = parseFloat(centerParts?.[1] || '50');
            const r = parseFloat(coordParts[1] || '10');

            const dist = Math.sqrt(Math.pow(studentPos.x - cx, 2) + Math.pow(studentPos.y - cy, 2));
            if (dist <= r) {
              numCorrect++;
            }
          } else if (shape === 'rectangle') {
            const coordParts = coordsStr.split(';');
            const posParts = coordParts[0]?.split(',');
            const sizeParts = coordParts[1]?.split(',');
            const rx = parseFloat(posParts?.[0] || '0');
            const ry = parseFloat(posParts?.[1] || '0');
            const rw = parseFloat(sizeParts?.[0] || '100');
            const rh = parseFloat(sizeParts?.[1] || '100');

            if (studentPos.x >= rx && studentPos.x <= (rx + rw) &&
                studentPos.y >= ry && studentPos.y <= (ry + rh)) {
              numCorrect++;
            }
          } else if (shape === 'polygon') {
            const coordParts = coordsStr.split(';');
            let minX = 100, maxX = 0, minY = 100, maxY = 0;
            coordParts.forEach((pt: string) => {
              const xy = pt.split(',');
              const px = parseFloat(xy[0]);
              const py = parseFloat(xy[1]);
              if (!isNaN(px) && !isNaN(py)) {
                if (px < minX) minX = px;
                if (px > maxX) maxX = px;
                if (py < minY) minY = py;
                if (py > maxY) maxY = py;
              }
            });
            if (studentPos.x >= minX && studentPos.x <= maxX &&
                studentPos.y >= minY && studentPos.y <= maxY) {
              numCorrect++;
            }
          }
        }
      });

      if (totalTargets > 0) {
        grade = Math.round((numCorrect / totalTargets) * 100);
        isCorrect = grade >= 99;
        feedback = isCorrect 
          ? 'Perfect! All markers are in their target drop zones.' 
          : `You got ${numCorrect} out of ${totalTargets} markers correct (${grade}%).`;
      } else {
        grade = 100;
        isCorrect = true;
        feedback = 'No markers to grade.';
      }
    } else if (qtype === 'gapfill' || qtype === 'ddwtos' || qtype === 'gapselect') {
      const segments = this.getParsedGapfillSegments();
      const gapSegments = segments.filter(s => s.type === 'gap');
      const studentAnswers = this.studentGapfillAnswers();
      const caseSensitive = this.questionForm.get('gapfill_casesensitive')?.value === true;
      
      let correctCount = 0;
      const totalGaps = gapSegments.length;
      
      gapSegments.forEach(seg => {
        const studentAns = (studentAnswers[seg.gapIndex!] || '').trim();
        const correctOptions = this.getCorrectOptionsForGap(seg);
        const isMatch = correctOptions.some(opt => this.isStudentAnswerMatching(studentAns, opt, caseSensitive));
        
        if (isMatch) {
          correctCount++;
        }
      });
      
      if (totalGaps > 0) {
        grade = Math.round((correctCount / totalGaps) * 100);
        isCorrect = grade === 100;
        feedback = isCorrect 
          ? 'Correct! All text gaps are placed correctly.' 
          : `You got ${correctCount} out of ${totalGaps} items correct (${grade}%).`;
      } else {
        grade = 100;
        isCorrect = true;
        feedback = 'No items to grade.';
      }
    }

    this.previewResult.set({ 
      isCorrect, 
      feedback: feedback + (this.questionForm.get('general_feedback')?.value ? '\n\n' + this.questionForm.get('general_feedback')?.value : ''),
      grade 
    });
  }

  removeImage() {
    if (confirm('Are you sure you want to remove the image? This will clear the draggable background.')) {
      this.imagePreview.set(null);
      this.questionForm.patchValue({ image_url: '' });
      this.showImageUpload.set(false);
    }
  }

  toggleStudentAnswer(index: number) {
    if (this.previewResult()) return;
    
    const isSingle = this.questionForm.get('single')?.value !== false;
    const current = this.studentSelectedAnswers();
    
    if (isSingle) {
      this.studentSelectedAnswers.set([index]);
    } else {
      if (current.includes(index)) {
        this.studentSelectedAnswers.set(current.filter(i => i !== index));
      } else {
        this.studentSelectedAnswers.set([...current, index]);
      }
    }
  }

  addAnswer() {
    this.answers.push(this.createAnswer(0));
    this.bumpFormTick();
  }

  removeAnswer(index: number) {
    if (this.answers.length > 2) {
      this.answers.removeAt(index);
      this.bumpFormTick();
    }
  }

  async onFormSubmit() {
    this.ensureQuestionNameBeforeSave();
    const isAssistant = this.supabase.currentUserRole() === 'assistant_teacher';
    const targetStatus = isAssistant ? 'pending_teacher_review' : 'pending_review';
    if (this.isReady) {
      // If ready, we branch into a new version
      await this.saveQuestion(targetStatus, false);
    } else {
      // If already a draft or pending, just update it to target status
      await this.submitForReview();
    }
  }

  async saveDraft() {
    this.ensureQuestionNameBeforeSave();
    await this.saveQuestion('draft', false);
  }

  async saveAndContinueEditing() {
    const currentStatus = this.questionForm.get('status')?.value;
    // Keep same status when continuing editing; default to 'draft' for new questions
    const status = (currentStatus === 'approved' || currentStatus === 'rejected') ? 'draft' : (currentStatus || 'draft');
    await this.saveQuestion(status as any, true);
  }

  async saveExistingQuestion() {
    const currentStatus = this.questionForm.get('status')?.value || 'draft';
    await this.saveQuestion(currentStatus as any, false);
  }

  getLiveQualityReport(): QualityGateReport {
    const val: any = this.questionForm.getRawValue();
    return this.qualityService.evaluateQuestionQuality({
      question: {
        id: this.questionId() || undefined,
        parent_id: val.parent_id || null,
        name: val.name,
        question_text: val.question_text,
        general_feedback: val.general_feedback,
        qtype: val.qtype,
        category_id: val.category_id,
        bloom_level: val.bloom_level || null,
        metadata: {
          single: val.single,
          bloom_level: val.bloom_level || null
        }
      },
      answers: (val.answers || []).map((a: any) => ({
        answer_text: a.answer_text || a.match_subquestion || '',
        fraction: Number(a.fraction || 0),
        feedback: a.feedback
      })),
      spellReport: this.spellCheckReport()
    });
  }

  async submitForReview() {
    this.submitErrorMessage.set(null);
    // If multiple answers have positive fractions, ensure single=false so multi-answer questions pass the 100% gate
    const rawAnswers = (this.questionForm.get('answers')?.value || []) as any[];
    const positiveCount = rawAnswers.filter(a => Number(a?.fraction || 0) > 0).length;
    if (this.questionForm.get('qtype')?.value === 'multichoice' && positiveCount > 1 && this.questionForm.get('single')?.value !== false) {
      this.questionForm.get('single')?.setValue(false, { emitEvent: false });
    }

    const report = this.getLiveQualityReport();
    if (!report.passed) {
      const msg = `Pre-Flight Gate Blocked: ${report.blockers[0].title}`;
      this.submitErrorMessage.set(msg);
      this.showToast(msg, 'error');
      return;
    }
    const isAssistant = this.supabase.currentUserRole() === 'assistant_teacher';
    const targetStatus = isAssistant ? 'pending_teacher_review' : 'pending_review';
    await this.saveQuestion(targetStatus, false);
  }

  async markAsReady() {
    await this.saveQuestion('approved', false, {
      approved_at: new Date().toISOString(),
      approved_by: this.supabase.currentUserName || 'Admin',
      approved_by_id: this.supabase.currentUser()?.id || null
    });
  }

  async saveAndApprove() {
    if (this.loading() || this.savingMoodleUpdate()) return;
    this.submitErrorMessage.set(null);
    this.ensureQuestionNameBeforeSave();
    await this.saveQuestion('approved', false, {
      approved_at: new Date().toISOString(),
      approved_by: this.supabase.currentUserName || 'Admin',
      approved_by_id: this.supabase.currentUser()?.id || null
    });
  }

  async saveApproveAndUpdateMoodle() {
    const target = this.linkedMoodleTarget();
    if (!target || this.loading() || this.savingMoodleUpdate()) return;
    this.submitErrorMessage.set(null);
    this.ensureQuestionNameBeforeSave();

    this.savingMoodleUpdate.set(true);
    try {
      const ok = await this.saveQuestion(
        'approved',
        false,
        {
          approved_at: new Date().toISOString(),
          approved_by: this.supabase.currentUserName || 'Admin',
          approved_by_id: this.supabase.currentUser()?.id || null
        },
        false,
        true
      );
      if (!ok || !this.lastSavedTargetId) return;

      const savedId = this.lastSavedTargetId;
      const [{ data: savedQ }, { data: savedAnswers }] = await Promise.all([
        this.supabase.db.from('questions').select('*').eq('id', savedId).single(),
        this.supabase.db.from('answers').select('*').eq('question_id', savedId),
      ]);
      if (!savedQ) throw new Error('Could not reload approved question for Moodle sync.');

      const fullQ = { ...savedQ, answers: savedAnswers || [] };
      const answersMap = new Map<string, any[]>();
      answersMap.set(savedQ.id, savedAnswers || []);
      const xml = this.importExport.exportMoodleXML([fullQ], answersMap, this.formCategories());

      const pushRes = await this.moodleSync.pushItems({
        courseid: target.courseId,
        cmid: target.cmid,
        categoryid: target.categoryId,
        localCategoryId: savedQ.category_id || null,
        items: [{ id: savedQ.id, name: savedQ.name || savedQ.id, xml }],
      });

      if (!pushRes.succeeded?.length) {
        const failReason = pushRes.failed?.[0]?.reason || 'Moodle did not accept the updated question.';
        throw new Error(failReason);
      }

      const nowIso = new Date().toISOString();
      const updatedMeta = {
        ...(savedQ.metadata || {}),
        moodle_released_at: nowIso,
        moodle_released_course_id: target.courseId,
        moodle_released_cmid: target.cmid,
        moodle_released_category_id: target.categoryId,
        moodle_synced_hash: this.moodleSync.computeQuestionFingerprint(fullQ),
      };
      await this.supabase.db
        .from('questions')
        .update({ metadata: updatedMeta })
        .eq('id', savedId);

      this.showToast('Saved, approved, and updated in Moodle!', 'success');
      sessionStorage.setItem('last_edited_question_id', savedId);
      this.router.navigate([this.isAdmin ? '/admin' : '/teacher']);
    } catch (err: any) {
      this.showToast('Approved locally, but Moodle update failed: ' + (err?.message || err), 'error');
    } finally {
      this.savingMoodleUpdate.set(false);
    }
  }

  onVersionChange(event: Event) {
    const target = event.target as HTMLSelectElement;
    const newId = target.value;
    if (newId && newId !== this.questionId()) {
      this.router.navigate(['/teacher/edit-question', newId]).then(() => {
        this.loadQuestionData(newId);
      });
    }
  }

  private async saveQuestion(
    status: 'draft' | 'pending_review' | 'approved' | 'rejected' | 'pending_teacher_review', 
    continueEditing: boolean = false, 
    extraMetadata: any = {},
    forceInPlace: boolean = false,
    skipNavigate: boolean = false
  ): Promise<boolean> {
    if (this.questionForm.invalid) return false;
    this.loading.set(true);
    try {
      let user = this.supabase.currentUser();
      if (!user) {
        try {
          const { data: { session } } = await this.supabase.auth.getSession();
          if (session?.user) {
            this.supabase.currentUser.set(session.user);
            user = session.user;
          }
        } catch (e) {
          console.warn('saveQuestion: Failed to get session:', e);
        }
      }
      if (!user) throw new Error('User not authenticated');

      const formValue: any = this.questionForm.getRawValue();
      const currentStatus = this.questionForm.get('status')?.value;
      const questionId = this.questionId();
      let targetId: string;

      let currentMetadata: any = {};
      let originalCreator = user.id;
      let dbCreator = user.id;

      if (this.editMode()) {
        const { data: qRecord } = await this.supabase.db
          .from('questions')
          .select('metadata, created_by, updated_at')
          .eq('id', questionId!)
          .single();

        // Optimistic Concurrency Check: prevent silent overwrite if another teacher edited concurrently
        if (
          !forceInPlace &&
          this.loadedUpdatedAt() &&
          qRecord?.updated_at &&
          qRecord.updated_at !== this.loadedUpdatedAt() &&
          currentStatus !== 'approved' &&
          currentStatus !== 'rejected'
        ) {
          this.showToast(
            'Concurrency conflict: another user modified this question while you were editing. Reload the page to avoid overwriting their changes.',
            'error'
          );
          return false;
        }

        currentMetadata = qRecord?.metadata || {};
        dbCreator = qRecord?.created_by || user.id;
        // Prioritize author_id from metadata, then fallback to database created_by
        originalCreator = currentMetadata.author_id || dbCreator || user.id;

        // EMERGENCY RECOVERY: If current creator is an admin but metadata has a teacher's email, 
        // try to recover the original teacher's ID from the profiles table.
        if (this.isAdmin && currentMetadata.author_email && currentMetadata.author_email !== user.email) {
          const { data: profile } = await this.supabase.db
            .from('profiles')
            .select('id')
            .eq('email', currentMetadata.author_email)
            .single();
          
          if (profile?.id) {
            console.log('Recovering original author ID from email:', currentMetadata.author_email);
            originalCreator = profile.id;
          }
        }
      }

      // Shared content fields used for both inserts and updates
      const sharedData = {
        name: formValue.name,
        question_text: normalizeSpecialGlyphs(formValue.question_text),
        general_feedback: formValue.general_feedback,
        // Preserve decimal precision for Moodle XML compatibility
        default_grade: Number(formValue.default_grade) || 1,
        penalty: Number(formValue.penalty) ?? 0.3333333,
        qtype: formValue.qtype,
        category_id: formValue.category_id || null,
        metadata: {
          ...currentMetadata,
          ...extraMetadata,
          single: formValue.single,
          shuffleanswers: formValue.shuffleanswers,
          answernumbering: formValue.answernumbering,
          image_url: formValue.image_url,
          tags: formValue.tags || [],
          bloom_level: formValue.bloom_level || null,
          learning_outcome: formValue.learning_outcome || null,
          expected_difficulty: formValue.expected_difficulty || null,
          content_hash: this.qualityService.computeContentHash(formValue.question_text, formValue.answers || []),
          // Combined Feedback fields (Moodle compliance)
          correct_feedback: formValue.correct_feedback || '',
          partially_correct_feedback: formValue.partially_correct_feedback || '',
          incorrect_feedback: formValue.incorrect_feedback || '',
          show_num_correct: formValue.show_num_correct !== false,
          gapfill_mode: formValue.gapfill_mode || 'dragdrop',
          gapfill_delimiters: formValue.gapfill_delimiters || '[]',
          gapfill_casesensitive: formValue.gapfill_casesensitive === true,
          gapfill_fixedgapsize: formValue.gapfill_fixedgapsize === true,
          ...(formValue.qtype === 'ddimageortext' ? {
            ddimageortext_drops: (formValue.answers || []).map((a: any, idx: number) => {
              const prev = Array.isArray(currentMetadata.ddimageortext_drops) ? currentMetadata.ddimageortext_drops[idx] : null;
              return {
                draggroup: prev?.draggroup ?? 1,
                infinite: prev?.infinite ?? false,
                xleft: Math.round(Number(a.x) || 0),
                ytop: Math.round(Number(a.y) || 0),
                hasDrop: true,
              };
            })
          } : {}),
          // Ownership tracking
          author_id: currentMetadata.author_id || originalCreator,
          author_name: currentMetadata.author_name || this.currentTeacher,
          author_email: currentMetadata.author_email || (currentMetadata.author_id ? '' : user.email),
          modified_by: this.currentTeacher,
          modified_by_email: user.email,
          modified_at: new Date().toISOString()
        }
      };

      // INSERT payloads include created_by so RLS INSERT policy is satisfied.
      // UPDATE payloads must NOT include created_by — Supabase RLS WITH CHECK blocks
      // any UPDATE that tries to write to the created_by column.
      const insertData = { ...sharedData, created_by: user.id };
      const updateData = { ...sharedData }; // no created_by

      // BRANCHING LOGIC:
      const forceNewVersion = !forceInPlace && this.editMode() && (
        currentStatus === 'approved' || 
        currentStatus === 'rejected' ||
        (!this.isAdmin && (originalCreator !== user.id || dbCreator !== user.id))
      );

      // Defer locking status ('pending_review' / 'pending_teacher_review') until AFTER
      // answers are written so hardened_answers_insert_policy RLS is satisfied.
      const deferReviewLock =
        !this.isAdmin && (status === 'pending_review' || status === 'pending_teacher_review');
      const writeStatus = deferReviewLock ? 'draft' : status;

      if (forceNewVersion) {
        const parentId = formValue.parent_id || questionId;
        
        // Find the maximum version in this family to ensure we always increment
        const { data: latestRecords } = await this.supabase.db
          .from('questions')
          .select('version')
          .or(`id.eq.${parentId},parent_id.eq.${parentId}`)
          .order('version', { ascending: false })
          .limit(1);

        const maxVersion = latestRecords?.[0]?.version || formValue.version || 1;
        const nextVersion = maxVersion + 1;
        
        console.log('Creating NEW VERSION based on max:', nextVersion);
        
        const { data: newQ, error: nError } = await this.supabase.db
          .from('questions')
          .insert({
            ...insertData,
            status: writeStatus,
            version: nextVersion,
            parent_id: parentId
          })
          .select()
          .single();

        if (nError) throw nError;
        targetId = newQ.id;

        // 1b. Soft-delete the OLD version so it doesn't clutter the active dashboard
        // Immutability Guard: NEVER soft-delete an already-Approved production version
        // when branching a new draft revision (v stays live in Ready while v+1 undergoes QA!)
        if (currentStatus !== 'approved') {
          try {
            await this.supabase.db
              .from('questions')
              .update({ deleted_at: new Date().toISOString() })
              .eq('id', questionId!);
          } catch (delErr) {
            console.warn('Could not soft-delete old version (RLS):', delErr);
          }
        }
      } else if (this.editMode()) {
        console.log('Regular Update: Updating existing record ID:', questionId);
        // Regular in-place update for drafts / pending questions.
        // created_by is intentionally excluded from updateData to satisfy RLS WITH CHECK.
        const { data: uData, error: uError } = await this.supabase.db
          .from('questions')
          .update({ ...updateData, status: writeStatus })
          .eq('id', questionId)
          .select();

        if (uError) throw uError;
        if (!uData || uData.length === 0) {
          console.warn('Direct update returned 0 rows (RLS restriction). Branching to new version...');
          const parentId = formValue.parent_id || questionId;
          const { data: latestRecords } = await this.supabase.db
            .from('questions')
            .select('version')
            .or(`id.eq.${parentId},parent_id.eq.${parentId}`)
            .order('version', { ascending: false })
            .limit(1);

          const maxVersion = latestRecords?.[0]?.version || formValue.version || 1;
          const nextVersion = maxVersion + 1;

          const { data: newQ, error: nError } = await this.supabase.db
            .from('questions')
            .insert({
              ...insertData,
              status: writeStatus,
              version: nextVersion,
              parent_id: parentId
            })
            .select()
            .single();

          if (nError) throw nError;
          targetId = newQ.id;
        } else {
          targetId = questionId!;
          // Refresh answers
          await this.supabase.db.from('answers').delete().eq('question_id', targetId);
        }
      } else {
        // Brand new question — use insertData which includes created_by
        const { data: newQ, error: iError } = await this.supabase.db
          .from('questions')
          .insert({
            ...insertData,
            status: writeStatus,
            version: 1
          })
          .select()
          .single();

        if (iError) throw iError;
        targetId = newQ.id;
      }

      // 2. Save Answers
      const answersToInsert = (formValue.answers as any[])?.map(ans => {
        let finalText = ans.answer_text || '';
        if (formValue.qtype === 'match' || formValue.qtype === 'matching') {
          let subText = ans.match_subquestion || '';
          if (ans.image_url) {
            subText = `${subText} <img src="${ans.image_url}" style="max-height: 120px; display: block; margin-top: 8px;" />`;
          }
          finalText = `${subText} | ${ans.match_answer || ''}`;
        } else {
          if (ans.image_url) {
            finalText = `${finalText} <img src="${ans.image_url}" style="max-height: 120px; display: block; margin-top: 8px;" />`;
          }
        }
        let feedbackVal = ans.feedback || '';
        if (formValue.qtype === 'ddmarker') {
          feedbackVal = `${ans.marker_shape || 'circle'} | ${ans.marker_coords || ''} | ${ans.marker_infinite ?? true}`;
        }
        return {
          question_id: targetId,
          answer_text: normalizeSpecialGlyphs(finalText),
          // Preserve decimal fraction precision (e.g. 33.33333 for 3-answer questions)
          // Use ?? to safely preserve explicit 0 fractions (e.g. False answer in TF)
          fraction: Number(ans.fraction) != null ? parseFloat(Number(ans.fraction).toFixed(5)) : 0,
          feedback: feedbackVal,
          x: Math.round(Number(ans.x) || 0),
          y: Math.round(Number(ans.y) || 0)
        };
      });

      if (answersToInsert?.length) {
        const { error: ansError } = await this.supabase.db.from('answers').insert(answersToInsert);
        if (ansError) throw ansError;
      }

      // Now that answers are safely inserted, transition status to pending_review / pending_teacher_review
      if (deferReviewLock) {
        const { error: lockErr } = await this.supabase.db
          .from('questions')
          .update({ status })
          .eq('id', targetId);
        if (lockErr) throw lockErr;
      }

      // Normalize tags before syncing: split comma-joined strings and deduplicate
      const rawTags: string[] = formValue.tags || [];
      const cleanedTags = Array.from(new Set(
        rawTags.flatMap((t: string) =>
          typeof t === 'string' ? t.split(',').map((s: string) => s.trim().toLowerCase()).filter(Boolean) : []
        )
      ));
      // Sync tags in the tags and question_tags relational tables
      await this.supabase.syncQuestionTags(targetId, cleanedTags);
      // Also update metadata tags to match cleaned array
      if (sharedData.metadata) {
        sharedData.metadata.tags = cleanedTags;
      }

      // 3. Sync Assignments Table if this was a review action
      this.lastSavedTargetId = targetId;
      if (status === 'approved') {
        try {
          await this.collabService.logAuditEvent({
            familyId: formValue.parent_id || targetId,
            questionId: targetId,
            action: 'status_approved',
            fromStatus: currentStatus || 'draft',
            toStatus: 'approved',
          });
        } catch (auditErr) {
          console.warn('Approval audit log failed:', auditErr);
        }
      }
      if (status === 'approved' || status === 'rejected') {
        try {
          await this.supabase.db
            .from('assignments')
            .update({ 
              status: status === 'approved' ? 'completed' : 'rejected',
              completed_at: status === 'approved' ? new Date().toISOString() : null
            })
            .eq('question_id', questionId)
            .eq('assigned_to_id', user.id)
            .is('completed_at', null);
        } catch (e) {
          console.warn('Assignments sync failed:', e);
        }
      }

      // 3b. Notify admins when a teacher submits a question for review
      if (status === 'pending_review' && !this.isAdmin) {
        try {
          const creatorName = this.supabase.currentUserName || user.email || 'A teacher';
          const title = forceNewVersion ? 'New Question Version' : 'Question Submitted for Review';
          
          let message = `${creatorName} submitted "${formValue.name}" for review.`;
          // Defer locking status ('pending_review' / 'pending_teacher_review') until AFTER
      // answers are written so hardened_answers_insert_policy RLS is satisfied.
      const deferReviewLock =
        !this.isAdmin && (status === 'pending_review' || status === 'pending_teacher_review');
      const writeStatus = deferReviewLock ? 'draft' : status;

      if (forceNewVersion) {
            const nextVersionVal = (formValue.version ? Number(formValue.version) + 1 : 2);
            message = `${creatorName} created a new version (v${nextVersionVal}) of "${formValue.name}"`;
          }

          await this.notificationService.notifyAdmins(
            'submitted_for_review',
            title,
            message,
            { question_id: targetId, author_name: creatorName }
          );
        } catch (nErr) {
          console.error('Failed to notify admins:', nErr);
        }
      }

      // 3c. Notify teachers when an assistant teacher submits a question for teacher review
      if (status === 'pending_teacher_review') {
        try {
          const creatorName = this.supabase.currentUserName || user.email || 'An assistant';
          const title = forceNewVersion ? 'New Assistant Submission' : 'Question Submitted for Teacher Review';
          
          let message = `${creatorName} submitted "${formValue.name}" for peer review.`;
          if (forceNewVersion) {
            const nextVersionVal = (formValue.version ? Number(formValue.version) + 1 : 2);
            message = `${creatorName} created a new version (v${nextVersionVal}) of "${formValue.name}"`;
          }

          await this.notificationService.notifyTeachers(
            'submitted_for_teacher_review',
            title,
            message,
            { question_id: targetId, author_name: creatorName }
          );
        } catch (nErr) {
          console.error('Failed to notify teachers:', nErr);
        }
      }

      // 4. Show success toast
      if (!skipNavigate) {
        if (continueEditing) {
          this.showToast('Changes saved. You can continue editing.', 'success');
        } else if (status === 'approved') {
          this.showToast('Question saved and approved!', 'success');
        } else if (status !== 'rejected') {
          this.showToast(status === 'pending_review' ? 'Question submitted for review!' : 'Changes saved!');
        }
      }

      // 4. Navigation logic
      if (skipNavigate) {
        return true;
      }
      if (continueEditing) {
        // Stay on the form — navigate to new ID if branched, otherwise just reload
        if (targetId !== questionId) {
          this.editMode.set(true);
          this.questionId.set(targetId);
          this.router.navigate(['/teacher/edit-question', targetId]).then(() => {
            this.loadQuestionData(targetId);
          });
        } else {
          this.loadQuestionData(targetId);
        }
      } else {
        // Navigate back to the dashboard
        if (targetId) {
          sessionStorage.setItem('last_edited_question_id', targetId);
        }
        this.router.navigate([this.isAdmin ? '/admin' : '/teacher']);
      }
      return true;
    } catch (err: any) {
      console.error(err);
      this.showToast('Error saving: ' + err.message, 'error');
      return false;
    } finally {
      this.loading.set(false);
    }
  }

  onSubmit() {
    if (this.isReady) {
      this.saveQuestion('approved', false);
    } else if (this.questionForm.get('status')?.value === 'draft' || this.questionForm.get('status')?.value === 'rejected') {
      this.submitForReview();
    } else {
      this.saveExistingQuestion();
    }
  }

  cancel() {
    const id = this.questionId();
    if (id) {
      sessionStorage.setItem('last_edited_question_id', id);
    }
    this.router.navigate([this.isAdmin ? '/admin' : '/teacher']);
  }

  switchVersion(id: string) {
    this.router.navigate(['/teacher/edit-question', id]).then(() => {
      this.loadQuestionData(id);
    });
  }

  async approveQuestion() {
    if ((!this.isAdmin && !this.isAssignedReviewer) || !this.questionId()) return;
    
    const extraMetadata = {
      reviewed_by: this.supabase.currentUserName,
      reviewed_at: new Date().toISOString(),
      review_status: 'approved'
    };

    const isOwner = this.supabase.currentUser()?.id === this.questionAuthorId();
    const success = await this.saveQuestion('approved', false, extraMetadata, isOwner);
    if (success) {
      this.showToast('Question approved successfully!');
    }
  }

  async rejectQuestion() {
    if ((!this.isAdmin && !this.isAssignedReviewer) || !this.questionId()) return;
    const reason = prompt('Reason for rejection:');
    if (reason === null) return;

    const trimmedReason = reason.trim() || 'Rejected by reviewer.';
    const newComment = {
      user: this.supabase.currentUserName,
      text: trimmedReason,
      date: new Date().toISOString()
    };

    const currentComments = this.questionMetadata()?.comments || [];
    const extraMetadata = {
      rejection_reason: trimmedReason,
      rejected_by: this.supabase.currentUserName,
      rejected_at: new Date().toISOString(),
      comments: [...currentComments, newComment]
    };

    const isOwner = this.supabase.currentUser()?.id === this.questionAuthorId();
    const success = await this.saveQuestion('rejected', false, extraMetadata, isOwner);
    if (success) {
      this.showToast('Question rejected with feedback.');
      // Retract active review notifications
      await this.notificationService.retractReviewNotifications(this.questionId()!);
    }
  }

  async teacherApproveToAdmin() {
    if (this.supabase.currentUserRole() !== 'teacher' || !this.questionId()) return;

    const extraMetadata = {
      reviewed_by: this.supabase.currentUserName,
      reviewed_at: new Date().toISOString(),
      review_status: 'approved_by_teacher'
    };

    const isOwner = this.supabase.currentUser()?.id === this.questionAuthorId();
    // Save as 'pending_review' which represents submitting to admin review
    const success = await this.saveQuestion('pending_review', false, extraMetadata, isOwner);
    if (success) {
      this.showToast('Question approved and submitted to Admin!');
      
      // Notify the original creator (assistant teacher)
      const creatorId = this.questionMetadata()?.author_id;
      if (creatorId) {
        try {
          await this.notificationService.createNotification(
            creatorId,
            'teacher_approved',
            'Question Approved by Teacher',
            `Your question "${this.questionForm.get('name')?.value}" was approved by ${this.supabase.currentUserName} and submitted to Admin.`,
            { question_id: this.questionId() }
          );
        } catch (err) {
          console.error('Failed to notify assistant:', err);
        }
      }
    }
  }

  async teacherRejectToDraft() {
    if (this.supabase.currentUserRole() !== 'teacher' || !this.questionId()) return;
    const reason = prompt('Feedback / Reason for rejection:');
    if (reason === null) return;

    const trimmedReason = reason.trim() || 'Returned to draft by teacher.';
    const newComment = {
      user: this.supabase.currentUserName,
      text: trimmedReason,
      date: new Date().toISOString()
    };

    const currentComments = this.questionMetadata()?.comments || [];
    const extraMetadata = {
      rejection_reason: trimmedReason,
      rejected_by: this.supabase.currentUserName,
      rejected_at: new Date().toISOString(),
      comments: [...currentComments, newComment]
    };

    const isOwner = this.supabase.currentUser()?.id === this.questionAuthorId();
    // Save as 'draft'
    const success = await this.saveQuestion('draft', false, extraMetadata, isOwner);
    if (success) {
      this.showToast('Question returned to draft with feedback.');
      
      // Retract active review notifications
      await this.notificationService.retractReviewNotifications(this.questionId()!);

      // Notify the original creator (assistant teacher)
      const creatorId = this.questionMetadata()?.author_id;
      if (creatorId) {
        try {
          await this.notificationService.createNotification(
            creatorId,
            'teacher_rejected',
            'Question Returned by Teacher',
            `Your question "${this.questionForm.get('name')?.value}" was returned to draft: "${trimmedReason}"`,
            { question_id: this.questionId(), reason: trimmedReason }
          );
        } catch (err) {
          console.error('Failed to notify assistant:', err);
        }
      }
    }
  }

  newCommentText = '';

  async addFormComment() {
    const text = this.newCommentText.trim();
    if (!text || !this.questionId()) return;

    this.loading.set(true);
    try {
      const parentId = this.questionForm.get('parent_id')?.value || this.questionId()!;
      const res = await this.collabService.addComment({
        questionId: this.questionId()!,
        familyId: parentId,
        body: text,
        anchorType: 'general',
        severity: 'note',
        currentMetadata: this.questionMetadata()
      });

      if (!res.ok) throw new Error(res.error || 'Could not add comment');

      const currentMeta = this.questionMetadata() || {};
      const updatedComments = [
        ...(currentMeta.comments || []),
        { user: this.supabase.currentUserName, text, date: new Date().toISOString() }
      ];
      this.questionMetadata.set({ ...currentMeta, comments: updatedComments });
      this.newCommentText = '';
      this.showToast('Comment added successfully!', 'success');
    } catch (err: any) {
      this.showToast('Error adding comment: ' + err.message, 'error');
    } finally {
      this.loading.set(false);
    }
  }
}
