import { Component, inject, signal, computed, OnInit, OnDestroy, effect, untracked, HostListener, ElementRef, ViewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule, NgIf, NgFor, DatePipe } from '@angular/common';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { SupabaseService } from '../services/supabase.service';
import { ImportExportService, ParsedQuestion, normalizeSpecialGlyphs } from '../services/import-export.service';
import { Router, RouterModule } from '@angular/router';
import { Subject, Subscription, debounceTime, distinctUntilChanged } from 'rxjs';
import { NotificationService } from '../services/notification.service';
import { SelectModule } from 'primeng/select';
import { TableModule } from 'primeng/table';
import { DialogModule } from 'primeng/dialog';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { PaginatorModule } from 'primeng/paginator';
import { DrawerModule } from 'primeng/drawer';
import { ButtonModule } from 'primeng/button';
import { MatIcon } from '@angular/material/icon';
import { MatButton } from '@angular/material/button';
import { MatTooltip } from '@angular/material/tooltip';
import { KhmerSpellCheckService, SpellCheckToken, SpellCheckReport, SophatTerm } from '../services/khmer-spellcheck.service';
import { QuestionQualityService } from '../services/question-quality.service';
import { QuestionCollaborationService, ReviewStage } from '../services/question-collaboration.service';
import { QuestionReviewDrawerComponent, ReviewDrawerTab } from '../components/question-review-drawer/question-review-drawer';
import { MoodleSyncDialogComponent } from '../components/moodle-sync-dialog/moodle-sync-dialog';
import { MoodleSyncService } from '../services/moodle-sync.service';
import { LoadingIconComponent } from '../components/loading-icon/loading-icon';
import { environment } from '../../environments/environment';

export interface Question {
  id: string;
  name: string;
  question_text: string;
  general_feedback?: string;
  qtype: string;
  version: number;
  status: string;
  created_at: string;
  updated_at?: string;
  deleted_at?: string | null;
  parent_id: string | null;
  created_by: string;
  metadata?: {
    author_id?: string;
    author_name?: string;
    author_email?: string;
    modified_by?: string;
    modified_by_email?: string;
    modified_at?: string;
    image_url?: string;
    assigned_to_id?: string;
    assigned_to_name?: string;
    assigned_reviewers?: { id: string, name: string }[];
    paid_at?: string;
    comments?: {
      user: string;
      text: string;
      date: string;
    }[];
    tags?: string[];
  };
  history?: Question[];
  allVersions?: Question[];
  showHistory?: boolean;
  isEditingName?: boolean;
  category_id?: string | null;
  id_number?: string | null;
  assignment_completed_at?: string | null;
  penalty?: number;
  default_grade?: number;
  answers?: any[];
  sequenceNumber?: number;
}

export interface Category {
  id: string;
  name: string;
  description?: string;
  parent_id: string | null;
  created_by: string;
  created_at: string;
  sort_order: number;
  is_global: boolean;
  question_count?: number;
  children?: Category[];
  isEditing?: boolean;
  depth: number;
}

@Component({
  selector: 'app-teacher-dashboard',
  standalone: true,
  imports: [
    CommonModule, RouterModule, FormsModule, ReactiveFormsModule,
    SelectModule, TableModule, DialogModule, 
    ToastModule, PaginatorModule, DrawerModule, ButtonModule,
    MatIcon, QuestionReviewDrawerComponent, MoodleSyncDialogComponent, LoadingIconComponent
  ],
  providers: [MessageService],
  templateUrl: './teacher-dashboard.html',
  styleUrl: './teacher-dashboard.css'
})
export class TeacherDashboardComponent implements OnInit, OnDestroy {
  supabaseService = inject(SupabaseService);
  importExportService = inject(ImportExportService);
  router = inject(Router);
  messageService = inject(MessageService);
  notificationService = inject(NotificationService);
  elementRef = inject(ElementRef);
  spellCheckService = inject(KhmerSpellCheckService);
  qualityService = inject(QuestionQualityService);
  collabService = inject(QuestionCollaborationService);
  moodleSyncService = inject(MoodleSyncService);
  Math = Math;

  // Moodle 5.0+ LTI & Question Bank Sync Modal
  showMoodleSyncDialog = signal(false);

  readyQuestionsForMoodleSync = computed(() => {
    const filteredApproved = this.filteredQuestions().filter(q => q.status === 'approved');
    if (filteredApproved.length > 0) return filteredApproved;
    return this.allQuestions().filter(q => q.status === 'approved');
  });

  readonly UNCATEGORIZED_FILTER_ID = '__uncategorized__';
  readonly NEW_CATEGORY_SENTINEL = '__new_category__';

  private buildCategoryFullPath(cat: Category, byId: Map<string, Category>): string {
    const parts: string[] = [];
    let curr: Category | undefined = cat;
    const seen = new Set<string>();
    while (curr && !seen.has(curr.id)) {
      seen.add(curr.id);
      parts.unshift(this.formatCategoryName(curr.name));
      curr = curr.parent_id ? byId.get(curr.parent_id) : undefined;
    }
    return parts.join(' / ');
  }

  moodleSyncLocalCategories = computed(() => {
    const all = this.categories();
    const byId = new Map<string, Category>(all.map(c => [c.id, c]));
    return this.roleScopedFlatCategories().map(c => ({
      id: c.id,
      name: this.buildCategoryFullPath(c, byId)
    }));
  });

  async onMoodleSyncCompleted(evt: { direction: 'push' | 'pull'; count: number }) {
    if (evt.direction === 'pull') {
      this.showToast(`Pulled ${evt.count} question(s) from Moodle into Drafts.`, 'success');
      await Promise.all([
        this.loadMyQuestions(),
        this.loadCategories()
      ]);
    } else {
      this.showToast(`Pushed ${evt.count} Ready question(s) to Moodle.`, 'success');
    }
  }

  openingDraftId = signal<string | null>(null);
  updatingMoodleQuestionId = signal<string | null>(null);

  async editOrBranchQuestion(q: Question) {
    if (!q?.id || this.openingDraftId()) return;
    if (q.status === 'draft' || q.status === 'rejected') {
      this.router.navigate(['/teacher/edit-question', q.id]);
      return;
    }
    this.openingDraftId.set(q.id);
    try {
      const res = await this.collabService.getOrCreateEditableDraft(q);
      if (!res.ok || !res.draftId) {
        this.showToast(res.error || 'Could not open editable draft.', 'error');
        return;
      }
      this.router.navigate(['/teacher/edit-question', res.draftId]);
    } catch (err: any) {
      this.showToast(err?.message || 'Could not open editable draft.', 'error');
    } finally {
      this.openingDraftId.set(null);
    }
  }

  canQuickUpdateInMoodle(q: Question | null | undefined): boolean {
    return this.moodleSyncService.needsMoodleUpdate(q);
  }

  getMoodleDestinationLabel(q: Question | null | undefined): string {
    const target = this.moodleSyncService.getLinkedMoodleTarget(q?.metadata);
    if (!target) return '';
    if (target.courseName) return target.courseName;
    if (target.categoryName) return target.categoryName;
    return target.courseId ? `Course #${target.courseId} (category #${target.categoryId})` : `Category #${target.categoryId}`;
  }

  async quickUpdateQuestionInMoodle(q: Question) {
    const target = this.moodleSyncService.getLinkedMoodleTarget(q?.metadata);
    if (!target || this.updatingMoodleQuestionId()) return;

    this.updatingMoodleQuestionId.set(q.id);
    try {
      const answersMap = new Map<string, any[]>();
      answersMap.set(q.id, q.answers || []);
      const xml = this.importExportService.exportMoodleXML([q], answersMap, this.categories());
      const res = await this.moodleSyncService.pushItems({
        courseid: target.courseId,
        cmid: target.cmid,
        categoryid: target.categoryId,
        localCategoryId: q.category_id || null,
        items: [{ id: q.id, name: this.teacherStripHtml(q.question_text || q.name) || q.id, xml }],
      });
      if (!res.succeeded?.length) {
        throw new Error(res.failed?.[0]?.reason || 'Moodle did not accept the update.');
      }

      const nowIso = new Date().toISOString();
      const updatedMeta = {
        ...(q.metadata || {}),
        moodle_released_at: nowIso,
        moodle_released_course_id: target.courseId,
        moodle_released_cmid: target.cmid,
        moodle_released_category_id: target.categoryId,
        moodle_synced_hash: this.moodleSyncService.computeQuestionFingerprint(q),
      };
      await this.supabaseService.db
        .from('questions')
        .update({ metadata: updatedMeta })
        .eq('id', q.id);

      this.allQuestions.update(list =>
        list.map(item => (item.id === q.id ? { ...item, metadata: updatedMeta } : item))
      );
      this.showToast('Updated in Moodle!', 'success');
    } catch (err: any) {
      this.showToast(err?.message || 'Could not update in Moodle.', 'error');
    } finally {
      this.updatingMoodleQuestionId.set(null);
    }
  }

  async onOpenExistingFromMoodleSync(evt: { id: string; status: string }) {
    this.showMoodleSyncDialog.set(false);
    if (evt.status === 'draft' || evt.status === 'rejected') {
      this.router.navigate(['/teacher/edit-question', evt.id]);
      return;
    }
    const found =
      this.allQuestions().find(q => q.id === evt.id) ||
      this.allQuestions().find(q => q.parent_id === evt.id);
    if (found && found.status === 'approved') {
      await this.editOrBranchQuestion(found);
      return;
    }
    if (found) {
      if (found.status === 'pending_review' || found.status === 'testing') {
        this.switchTeacherTab('review');
      } else if (found.status === 'rejected') {
        this.switchTeacherTab('fix');
      } else {
        this.switchTeacherTab('draft');
      }
      this.openTeacherQuestion(found);
      return;
    }
    this.router.navigate(['/teacher/edit-question', evt.id]);
  }

  // Collaborative QA Review & Comments Drawer State
  showReviewDrawer = signal(false);
  activeReviewQuestion = signal<Question | null>(null);
  reviewDrawerTab = signal<ReviewDrawerTab>('quality');

  openReviewDrawer(q: Question, tab: ReviewDrawerTab = 'quality') {
    this.activeReviewQuestion.set(q);
    this.reviewDrawerTab.set(tab);
    this.showReviewDrawer.set(true);
  }

  getReviewStageForQuestion(q: Question | null): ReviewStage {
    if (!q) return 'subject_peer';
    if (q.status === 'pending_teacher_review') return 'teacher_verify';
    const role = this.supabaseService.currentUserRole();
    if (role === 'admin' || role === 'super_admin') return 'final_audit';
    if (role === 'qa_auditor') return 'language_qa';
    return 'subject_peer';
  }

  canReviewQuestion(q: Question | null): boolean {
    if (!q) return false;
    const role = this.supabaseService.currentUserRole();
    if (role === 'assistant_teacher') return false;
    return ['teacher', 'qa_auditor', 'admin', 'super_admin'].includes(role || '');
  }

  getReviewerQuorumCount(q: Question | null): number {
    if (!q) return 1;
    const assigned = q.metadata?.assigned_reviewers?.length || 0;
    return Math.max(1, assigned);
  }

  async onReviewDrawerStatusChanged(evt: { questionId: string; newStatus: string; message: string }) {
    this.showToast(evt.message, 'success');
    await Promise.all([
      this.loadMyQuestions(),
      this.loadAssignedQuestions(),
      this.loadAssistantSubmissions()
    ]);
  }

  async onReviewDrawerBranched(evt: { newQuestionId: string }) {
    this.showReviewDrawer.set(false);
    this.showToast('Created new Draft revision — opening editor.', 'success');
    this.router.navigate(['/teacher/edit-question', evt.newQuestionId]);
  }

  // Inline Khmer spell check state
  spellCheckActive = signal(true);
  spellCheckReport = signal<SpellCheckReport | null>(null);
  choiceSpellReport = signal<SpellCheckReport | null>(null);
  activeSpellSuggestion = signal<{ token: SpellCheckToken; x: number; y: number; suggestions: string[]; isChoice?: boolean; side?: 'left' | 'right'; cursorPos?: number } | null>(null);
  private lastActiveTextarea: HTMLTextAreaElement | null = null;
  dismissedSpellWord: string | null = null;

  // Draggable popup support
  isDraggingPopup = false;
  dragStartX = 0;
  dragStartY = 0;
  popupStartX = 0;
  popupStartY = 0;

  startDragPopup(event: MouseEvent) {
    if ((event.target as HTMLElement).tagName === 'BUTTON') return;
    this.isDraggingPopup = true;
    this.dragStartX = event.clientX;
    this.dragStartY = event.clientY;
    const current = this.activeSpellSuggestion();
    if (current) {
      this.popupStartX = current.x;
      this.popupStartY = current.y;
    }
    event.preventDefault();
  }

  @HostListener('document:mousemove', ['$event'])
  onDragPopup(event: MouseEvent) {
    if (!this.isDraggingPopup) return;
    const dx = event.clientX - this.dragStartX;
    const dy = event.clientY - this.dragStartY;
    const current = this.activeSpellSuggestion();
    if (current) {
      this.activeSpellSuggestion.set({
        ...current,
        x: Math.max(0, this.popupStartX + dx),
        y: Math.max(0, this.popupStartY + dy)
      });
    }
  }

  private clickEditTimer: any = null;
  private lastTextareaCaretPos: number | null = null;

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
    this.isDraggingPopup = false;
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

  onQuestionTextClick(q: Question, event: MouseEvent) {
    if (!this.canEditQuestion(q)) return;
    if (event.detail >= 2) {
      if (this.clickEditTimer) {
        clearTimeout(this.clickEditTimer);
        this.clickEditTimer = null;
      }
      return;
    }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return;
    }
    if (this.clickEditTimer) {
      clearTimeout(this.clickEditTimer);
    }
    this.clickEditTimer = setTimeout(() => {
      this.clickEditTimer = null;
      const curSel = window.getSelection();
      if (curSel && !curSel.isCollapsed && curSel.toString().trim().length > 0) {
        return;
      }
      if (this.activeSelectionLookup()) {
        return;
      }
      this.startEditingText(q);
    }, 220);
  }

  onChoiceTextClick(ans: any, event: MouseEvent, q?: Question) {
    const parentQ = q || this.findQuestionAndChoiceById(ans?.id)?.question;
    if (parentQ && !this.canEditQuestion(parentQ)) return;
    if (event.detail >= 2) {
      if (this.clickEditTimer) {
        clearTimeout(this.clickEditTimer);
        this.clickEditTimer = null;
      }
      return;
    }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return;
    }
    if (this.clickEditTimer) {
      clearTimeout(this.clickEditTimer);
    }
    this.clickEditTimer = setTimeout(() => {
      this.clickEditTimer = null;
      const curSel = window.getSelection();
      if (curSel && !curSel.isCollapsed && curSel.toString().trim().length > 0) {
        return;
      }
      if (this.activeSelectionLookup()) {
        return;
      }
      this.startEditingChoice(ans);
    }, 220);
  }

  togglePopupSide(event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    const current = this.activeSpellSuggestion();
    if (!current) return;
    const popupWidth = 350;
    let container: HTMLElement | null = null;
    if (current.isChoice) {
      container = document.querySelector('.choice-edit-box') as HTMLElement;
    } else {
      container = document.querySelector('.question-edit-box') as HTMLElement;
    }
    const containerWidth = (container && container.clientWidth > 0) ? container.clientWidth : 750;
    
    // Explicitly toggle between 'left' and 'right' side
    const nextSide: 'left' | 'right' = current.side === 'left' ? 'right' : 'left';
    let newX = 16;
    if (nextSide === 'right') {
      newX = Math.max(16, containerWidth - popupWidth - (current.isChoice ? 8 : 16));
    } else {
      newX = current.isChoice ? 8 : 16;
    }

    this.activeSpellSuggestion.set({
      ...current,
      side: nextSide,
      x: newX
    });
  }
  spellCheckErrorsCount = computed(() => this.spellCheckReport()?.errorCount || 0);
  choiceSpellErrorsCount = computed(() => this.choiceSpellReport()?.errorCount || 0);
  spellCheckVersion = signal(0);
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

  @HostListener('document:dblclick', ['$event'])
  onDocumentDoubleClick(event: MouseEvent) {
    if (this.clickEditTimer) {
      clearTimeout(this.clickEditTimer);
      this.clickEditTimer = null;
    }
  }

  closeSelectionLookup(event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    this.activeSelectionLookup.set(null);
  }

  setLookupTab(tab: 'all' | 'spelling' | 'meaning', event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    const curr = this.activeSelectionLookup();
    if (curr) {
      this.activeSelectionLookup.set({ ...curr, activeTab: tab });
    }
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
    this.invalidateQuestionSpellCache();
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

    if (this.editingTextQuestionId()) {
      this.editingTextValue = this.editingTextValue.split(word).join(sug);
      this.runInlineSpellCheck();
      this.showToast(`បានកែ «${word}» ➔ «${sug}»`, 'success');
      this.activeSelectionLookup.set(null);
      return;
    }

    if (this.editingChoiceId()) {
      this.editingChoiceText = this.editingChoiceText.split(word).join(sug);
      this.runChoiceSpellCheck();
      this.showToast(`បានកែ «${word}» ➔ «${sug}»`, 'success');
      this.activeSelectionLookup.set(null);
      return;
    }

    // Otherwise copy to clipboard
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

    // Segment compound phrase into subwords if any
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

    // If definitions dictionary is still fetching in background, auto-fill once loaded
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

    // If inside a textarea or input: only trigger on double-click (not on normal mouseup while typing/dragging)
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

      // If double-clicked on Khmer text (which often selects the whole unspaced sentence), extract the exact segmented word at caretPos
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

      this.activeSpellSuggestion.set(null);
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

    // On double-click over normal DOM text: if browser selected a long unspaced Khmer phrase, isolate the exact Khmer word under the cursor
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

    if (!raw || raw.length > 50) {
      return;
    }

    // Must contain Khmer character or alphanumeric word
    if (!/[\u1780-\u17FF\w]/.test(raw)) {
      return;
    }

    // Strip wrapping punctuation/quotes/brackets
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
    } catch {
      // Ignore selection errors
    }
  }

  getWordDefinition(word: string): string | null {
    return this.spellCheckService.getDefinition(word);
  }

  lastLookupTypo: string = '';
  private dictReplacementSub?: Subscription;

  getKhmerDictUrl(word: string, question?: Question, typo?: string): string {
    const qText = this.editingTextValue || question?.question_text || '';
    const activeTypo = typo || this.activeSpellSuggestion()?.token?.text || this.lastLookupTypo || '';
    return this.spellCheckService.getDictionaryUrl(word, qText, activeTypo);
  }

  openKhmerDict(wordOrUrl: string, event?: Event, question?: Question, typo?: string): void {
    const qText = this.editingTextValue || question?.question_text || '';
    const activeTypo = typo || this.activeSpellSuggestion()?.token?.text || '';
    if (activeTypo) {
      this.lastLookupTypo = activeTypo;
    }
    this.spellCheckService.openDictionary(wordOrUrl, event, qText, activeTypo);
  }

  myQuestions = signal<Question[]>([]);
  assignedQuestions = signal<Question[]>([]);
  assistantSubmissions = signal<Question[]>([]);
  allQuestions = signal<Question[]>([]);
  loading = signal(true);
  showComments = signal(false);
  selectedQuestion = signal<Question | null>(null);
  @ViewChild('notificationContainer') notificationContainer?: ElementRef;
  @ViewChild('headerMenuContainer') headerMenuContainer?: ElementRef;
  @ViewChild('profileMenuContainer') profileMenuContainer?: ElementRef;
  
  showNotifications = signal(false);
  showHeaderMenu = signal(false);
  showProfileMenu = signal(false);
  showAllNotifications = signal(false);
  allNotificationsFilter = signal<'all' | 'unread'>('all');
  dropdownFilter = signal<'all' | 'unread'>('unread');

  openAllNotifications() {
    this.showNotifications.set(false);
    this.notificationService.loadAllNotificationsArchive();
    this.showAllNotifications.set(true);
  }

  async onNotificationClick(n: any) {
    // 1. Mark notification as read
    await this.notificationService.markAsRead(n.id);
    
    // 2. Close notification dropdown and archive panel
    this.showNotifications.set(false);
    this.showAllNotifications.set(false);
    
    // 3. Navigate directly to the related question edit/view page if it exists
    if (n.metadata?.question_id) {
      this.router.navigate(['/teacher/edit-question', n.metadata.question_id]);
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent) {
    if (this.notificationContainer) {
      const clickedInside = this.notificationContainer.nativeElement.contains(event.target);
      if (!clickedInside) {
        this.showNotifications.set(false);
      }
    }
    if (this.headerMenuContainer) {
      const clickedInsideMenu = this.headerMenuContainer.nativeElement.contains(event.target);
      if (!clickedInsideMenu) {
        this.showHeaderMenu.set(false);
      }
    }
    if (this.profileMenuContainer) {
      const clickedInsideProfile = this.profileMenuContainer.nativeElement.contains(event.target);
      if (!clickedInsideProfile) {
        this.showProfileMenu.set(false);
      }
    }
    if (this.openActionMenuQuestionId()) {
      const target = event.target as HTMLElement;
      if (!target.closest('.question-action-menu')) {
        this.openActionMenuQuestionId.set(null);
      }
    }
    if (this.activeSpellSuggestion()) {
      const target = event.target as HTMLElement;
      if (!target.closest('.spell-suggestion-popup') && !target.closest('.spell-trigger-chip') && !target.closest('.inline-edit-textarea') && !target.closest('.inline-edit-choice-textarea')) {
        this.activeSpellSuggestion.set(null);
      }
    }
    if (this.activeSelectionLookup()) {
      const target = event.target as HTMLElement;
      if (!target.closest('.dict-lookup-popup')) {
        this.activeSelectionLookup.set(null);
      }
    }

    // Auto-save inline question text when clicking outside the edit box
    const editingQId = this.editingTextQuestionId();
    if (editingQId && !this.savingInline()) {
      const target = event.target as HTMLElement;
      if (
        !target.closest('.question-edit-box') &&
        !target.closest('.spell-suggestion-popup') &&
        !target.closest('.dict-lookup-popup')
      ) {
        const q = this.filteredQuestions().find(item => item.id === editingQId);
        if (q) {
          this.autoSaveOrCloseQuestionText(q);
        } else {
          this.editingTextQuestionId.set(null);
        }
      }
    }

    // Auto-save inline choice text when clicking outside the edit box
    const editingCId = this.editingChoiceId();
    if (editingCId && !this.savingInline()) {
      const target = event.target as HTMLElement;
      if (
        !target.closest('.choice-edit-box') &&
        !target.closest('.spell-suggestion-popup') &&
        !target.closest('.dict-lookup-popup')
      ) {
        const match = this.findQuestionAndChoiceById(editingCId);
        if (match) {
          this.autoSaveOrCloseChoiceText(match.ans, match.question);
        } else {
          this.editingChoiceId.set(null);
        }
      }
    }
  }

  private findQuestionAndChoiceById(choiceId: string): { question: Question; ans: any } | null {
    for (const q of this.filteredQuestions()) {
      const ans = q.answers?.find((a: any) => a.id === choiceId);
      if (ans) return { question: q, ans };
    }
    return null;
  }

  private autoSaveOrCloseQuestionText(q: Question) {
    const trimmed = (this.editingTextValue || '').trim();
    if (!trimmed) {
      this.editingTextQuestionId.set(null);
      return;
    }
    const original = q.question_text || '';
    let candidate = normalizeSpecialGlyphs(trimmed);
    if (original.toLowerCase().startsWith('<p>') && original.toLowerCase().endsWith('</p>')) {
      candidate = `<p>${candidate}</p>`;
    }
    if (candidate === original) {
      this.editingTextQuestionId.set(null);
      return;
    }
    this.saveInlineText(q);
  }

  private autoSaveOrCloseChoiceText(ans: any, q: Question) {
    const trimmed = (this.editingChoiceText || '').trim();
    if (!trimmed) {
      this.editingChoiceId.set(null);
      return;
    }
    const original = ans.answer_text || '';
    let candidate = normalizeSpecialGlyphs(trimmed);
    if (original.toLowerCase().startsWith('<p>') && original.toLowerCase().endsWith('</p>')) {
      candidate = `<p>${candidate}</p>`;
    }
    if (candidate === original) {
      this.editingChoiceId.set(null);
      return;
    }
    this.saveChoiceText(ans, q);
  }

  @HostListener('document:keydown', ['$event'])
  handleKeyboardShortcut(event: KeyboardEvent) {
    const activeEl = document.activeElement;
    const isEditing = activeEl && (
      activeEl.tagName === 'INPUT' || 
      activeEl.tagName === 'TEXTAREA' || 
      activeEl.tagName === 'SELECT' || 
      activeEl.getAttribute('contenteditable') === 'true'
    );

    // Trigger on '/' key (when not editing) or Ctrl+K / Cmd+K
    if (
      (event.key === '/' && !isEditing) || 
      ((event.ctrlKey || event.metaKey) && event.key?.toLowerCase() === 'k')
    ) {
      event.preventDefault();
      this.paletteQuery.set('');
      // Release/clear any active keyword search filters instantly
      this.filterKeyword.set('');
      this.debouncedKeyword.set('');
      this.keywordSubject.next(''); // Keep RxJS stream synchronized instantly
      this.showCommandPalette.set(true);
      
      // Auto focus palette input
      setTimeout(() => {
        const el = document.getElementById('palette-search-input');
        if (el) el.focus();
      }, 50);
    }

    // ArrowLeft / ArrowRight pagination shortcuts when not typing in an input or modal
    const isModalOpen =
      this.showCommandPalette() ||
      this.showImportModal() ||
      this.showCategoryPanel() ||
      this.showComments() ||
      this.showReviewDrawer() ||
      !!this.categoryToDelete();

    if (!isEditing && !isModalOpen && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.key === 'ArrowRight' && this.safeCurrentPage() < this.totalPages()) {
        event.preventDefault();
        this.onPageChange(this.safeCurrentPage() + 1, false);
        return;
      }
      if (event.key === 'ArrowLeft' && this.safeCurrentPage() > 1) {
        event.preventDefault();
        this.onPageChange(this.safeCurrentPage() - 1, false);
        return;
      }
    }

    // Close on Escape or cancel inline edit / clear search text filter
    if (event.key === 'Escape') {
      if (this.editingTextQuestionId()) {
        this.editingTextQuestionId.set(null);
        this.activeSpellSuggestion.set(null);
        return;
      }
      if (this.editingChoiceId()) {
        this.editingChoiceId.set(null);
        this.activeSpellSuggestion.set(null);
        return;
      }
      if (this.showCommandPalette()) {
        this.showCommandPalette.set(false);
      } else {
        this.filterKeyword.set('');
        this.debouncedKeyword.set('');
        this.keywordSubject.next('');
        this.currentPage.set(1);
        if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) {
          (activeEl as HTMLElement).blur();
        }
      }
    }
  }

  // Headroom-style auto-hide navbar: hides on scroll down to maximize question space, reveals on scroll up
  isNavbarHidden = signal(false);
  private lastScrollY = 0;
  private ignoreNavbarScrollUntil = 0;

  @HostListener('window:scroll')
  onNavbarScroll() {
    const currentY = window.scrollY || document.documentElement.scrollTop || 0;
    if (Date.now() < this.ignoreNavbarScrollUntil) {
      this.lastScrollY = currentY;
      return;
    }
    if (currentY < 80 || this.showNotifications()) {
      this.isNavbarHidden.set(false);
      this.lastScrollY = currentY;
      return;
    }
    const delta = currentY - this.lastScrollY;
    if (delta > 8) {
      this.isNavbarHidden.set(true);
      this.lastScrollY = currentY;
    } else if (delta < -6) {
      this.isNavbarHidden.set(false);
      this.lastScrollY = currentY;
    }
  }

  executeCommand() {
    const query = this.paletteQuery().trim().toLowerCase();
    if (!query) return;

    // 1. Check if it's a page navigation command (starts with 'p' or 'page' followed by a number)
    const pageMatch = query.match(/^(?:p|page)\s*(\d+)$/i);
    if (pageMatch) {
      const pageNum = parseInt(pageMatch[1], 10);
      const totalPages = Math.ceil(this.filteredQuestions().length / this.pageSize());
      if (pageNum >= 1 && pageNum <= totalPages) {
        this.currentPage.set(pageNum);
        // Scroll smoothly to the top of the window so they see the top of the new page's list
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        this.showToast(`Invalid page. Max page is ${totalPages}`, 'error');
      }
      this.showCommandPalette.set(false);
      return;
    }

    // 2. Check if it's a question number jump command (starts with 'q', '#', 'no', or just a raw number)
    const qNumMatch = query.match(/^(?:q|#|no\s*|no\.\s*)?(\d+)$/i);
    if (qNumMatch) {
      const qNum = parseInt(qNumMatch[1], 10);
      const list = this.filteredQuestions();
      const matchingIndex = list.findIndex(q => q.sequenceNumber === qNum);
      if (matchingIndex !== -1) {
        const targetQ = list[matchingIndex];
        // Set values instantly for zero-delay scroll positioning
        this.filterKeyword.set(`#${qNum}`);
        this.debouncedKeyword.set(`#${qNum}`);
        this.keywordSubject.next(`#${qNum}`); // Keep RxJS stream synchronized instantly
        this.currentPage.set(1);
        this.scrollToQuestion(targetQ.id);
        
        this.showToast(`Found Question #${qNum}`, 'success');
      } else {
        this.showToast(`Question #${qNum} not found in this view`, 'error');
      }
      this.showCommandPalette.set(false);
      return;
    }

    // Otherwise, treat it as general keyword search (this one can be debounced normally)
    this.filterKeyword.set(this.paletteQuery());
    this.keywordSubject.next(this.paletteQuery());
    this.currentPage.set(1);
    this.showToast(`Searching for "${this.paletteQuery()}"`, 'info');
    this.showCommandPalette.set(false);
  }

  scrollToQuestion(qId: string) {
    this.lastEditedId.set(qId);
    
    // We execute scrolling twice to ensure perfect centering regardless of rendering or layout delays!
    const performScroll = () => {
      const el = document.getElementById('question-card-' + qId);
      if (el) {
        el.scrollIntoView({ behavior: 'auto', block: 'center' });
      }
    };

    // First snappy jump
    setTimeout(performScroll, 100);
    // Second deep centering check to account for asynchronous template reflows/choices loading
    setTimeout(performScroll, 450);

    // Clear highlight after 3 seconds
    setTimeout(() => {
      if (this.lastEditedId() === qId) {
        this.lastEditedId.set(null);
        sessionStorage.removeItem('last_edited_question_id');
      }
    }, 3000);
  }

  selectPaletteMatch(q: Question) {
    this.showCommandPalette.set(false);
    
    // Resolve page
    const list = this.filteredQuestions();
    const idx = list.findIndex(item => item.id === q.id);
    if (idx !== -1) {
      this.currentPage.set(Math.floor(idx / this.pageSize()) + 1);
      this.scrollToQuestion(q.id);
    }
  }

  newCommentText = '';
  currentView = signal<'my' | 'assigned' | 'archive' | 'assistant_submissions'>('my');

  // --- REDESIGNED TEACHER WORKSPACE STATE (Teacher.dc.html) ---
  teacherTab = signal<'draft' | 'review' | 'ready' | 'fix' | 'helper' | 'peer' | 'old'>('draft');
  teacherOpenId = signal<string | null>(null);
  teacherStudentView = signal(false);
  teacherStudentPicked = signal<Set<number>>(new Set());
  teacherStudentMatchPicks = signal<Record<number, string>>({});
  teacherStudentDdwtosSlots = signal<Record<number, string>>({});
  teacherDraggingDdwtosWord = signal<string | null>(null);
  teacherStudentDdImageZones = signal<Record<number, string>>({});
  teacherDraggingDdImageItem = signal<string | null>(null);
  ddImageDims = signal<Record<string, { w: number; h: number }>>({});
  teacherStudentChecked = signal(false);

  resetTeacherStudentTry() {
    this.teacherStudentPicked.set(new Set());
    this.teacherStudentMatchPicks.set({});
    this.teacherStudentDdwtosSlots.set({});
    this.teacherDraggingDdwtosWord.set(null);
    this.teacherStudentDdImageZones.set({});
    this.teacherDraggingDdImageItem.set(null);
    this.teacherStudentChecked.set(false);
  }

  onDdImageLoaded(qId: string, evt: Event) {
    const img = evt.target as HTMLImageElement | null;
    if (!img || !img.naturalWidth || !img.naturalHeight) return;
    this.ddImageDims.set({
      ...this.ddImageDims(),
      [qId]: { w: img.naturalWidth, h: img.naturalHeight }
    });
  }

  private ddImageZonesCache = new WeakMap<Question, { answersRef: any; metaRef: any; zones: Array<{ idx: number; label: string; rawHtml: string; x: number; y: number }> }>();
  private ddwtosSegmentsCache = new WeakMap<Question, { raw: string; segments: Array<{ type: 'text'; text: string } | { type: 'slot'; slotNo: number }> }>();
  private matchPairsCache = new WeakMap<Question, { answersRef: any; pairs: Array<{ idx: number; promptHtml: string; answerText: string; isDistractor: boolean }>; options: string[] }>();

  trackByIdx(index: number): number {
    return index;
  }

  trackByMatchPair(_index: number, pair: { idx: number }): number {
    return pair.idx;
  }

  trackByDdImageZone(_index: number, zone: { idx: number }): number {
    return zone.idx;
  }

  getDdImageDropZones(q: Question | null | undefined): Array<{ idx: number; label: string; rawHtml: string; x: number; y: number }> {
    if (!q) return [];
    const answers = q.answers || [];
    const cached = this.ddImageZonesCache.get(q);
    if (cached && cached.answersRef === answers && cached.metaRef === q.metadata) {
      return cached.zones;
    }
    const savedDrops: any[] = Array.isArray((q?.metadata as any)?.ddimageortext_drops)
      ? (q!.metadata as any).ddimageortext_drops
      : [];
    const zones: Array<{ idx: number; label: string; rawHtml: string; x: number; y: number }> = [];
    answers.forEach((ans: any, idx: number) => {
      if (q?.qtype === 'ddmarker') {
        const fbParts = String(ans?.feedback || '').split(' | ');
        const coordsStr = (fbParts[1] || '').trim();
        let mx = Number(ans?.x || 0);
        let my = Number(ans?.y || 0);
        if (coordsStr) {
          const firstPair = coordsStr.split(';')[0] || '';
          const xy = firstPair.split(',').map((n: string) => parseFloat(n.trim()));
          if (xy.length >= 2 && !isNaN(xy[0]) && !isNaN(xy[1])) {
            mx = xy[0];
            my = xy[1];
          }
        }
        zones.push({
          idx,
          label: this.teacherStripHtml(ans?.answer_text || '').trim(),
          rawHtml: String(ans?.answer_text || ''),
          x: mx || (20 + ((idx * 24) % 60)),
          y: my || 50,
        });
        return;
      }
      const saved = savedDrops[idx];
      const hasDrop = saved ? saved.hasDrop !== false : (Number(ans?.fraction ?? 100) > 0 || Number(ans?.x || 0) > 0 || Number(ans?.y || 0) > 0);
      if (!hasDrop) return;
      zones.push({
        idx,
        label: this.teacherStripHtml(ans?.answer_text || '').trim(),
        rawHtml: String(ans?.answer_text || ''),
        x: Number(saved?.xleft ?? ans?.x ?? 0),
        y: Number(saved?.ytop ?? ans?.y ?? 0),
      });
    });
    this.ddImageZonesCache.set(q, { answersRef: answers, metaRef: q.metadata, zones });
    return zones;
  }

  getDdImageZoneLeftPct(q: Question, zone: { x: number; y: number }): number {
    const dims = this.ddImageDims()[q.id];
    const usesPixels = Array.isArray((q.metadata as any)?.ddimageortext_drops) || zone.x > 100 || zone.y > 100;
    const pct = usesPixels && dims?.w ? (zone.x / dims.w) * 100 : zone.x;
    return Math.max(8, Math.min(92, pct || 50));
  }

  getDdImageZoneTopPct(q: Question, zone: { x: number; y: number }): number {
    const dims = this.ddImageDims()[q.id];
    const usesPixels = Array.isArray((q.metadata as any)?.ddimageortext_drops) || zone.x > 100 || zone.y > 100;
    const pct = usesPixels && dims?.h ? (zone.y / dims.h) * 100 : zone.y;
    return Math.max(10, Math.min(90, pct || 50));
  }

  isTeacherDdImageItemPlaced(label: string): boolean {
    return Object.values(this.teacherStudentDdImageZones()).includes(label);
  }

  onTeacherDdImageDragStart(label: string, evt: DragEvent) {
    this.teacherDraggingDdImageItem.set(label);
    evt.dataTransfer?.setData('text/plain', label);
  }

  onTeacherDdImageDrop(zoneIdx: number, evt: DragEvent) {
    evt.preventDefault();
    const label = evt.dataTransfer?.getData('text/plain') || this.teacherDraggingDdImageItem();
    this.teacherDraggingDdImageItem.set(null);
    if (!label) return;
    this.teacherStudentChecked.set(false);
    this.teacherStudentDdImageZones.set({
      ...this.teacherStudentDdImageZones(),
      [zoneIdx]: label
    });
  }

  placeTeacherDdImageItem(q: Question, label: string) {
    this.teacherStudentChecked.set(false);
    const zones = this.getDdImageDropZones(q);
    const current = this.teacherStudentDdImageZones();
    const emptyZone = zones.find(z => !current[z.idx]);
    if (!emptyZone) return;
    this.teacherStudentDdImageZones.set({
      ...current,
      [emptyZone.idx]: label
    });
  }

  clearTeacherDdImageZone(zoneIdx: number) {
    this.teacherStudentChecked.set(false);
    const next = { ...this.teacherStudentDdImageZones() };
    delete next[zoneIdx];
    this.teacherStudentDdImageZones.set(next);
  }

  getDdwtosSegments(q: Question | null | undefined): Array<{ type: 'text'; text: string } | { type: 'slot'; slotNo: number }> {
    if (!q) return [];
    const raw = this.teacherStripHtml(q.question_text || q.name || '');
    const cached = this.ddwtosSegmentsCache.get(q);
    if (cached && cached.raw === raw) {
      return cached.segments;
    }
    const segments: Array<{ type: 'text'; text: string } | { type: 'slot'; slotNo: number }> = [];
    const regex = /\[\[(\d+)\]\]/g;
    let lastIdx = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(raw)) !== null) {
      if (match.index > lastIdx) {
        segments.push({ type: 'text', text: raw.slice(lastIdx, match.index) });
      }
      segments.push({ type: 'slot', slotNo: parseInt(match[1], 10) });
      lastIdx = regex.lastIndex;
    }
    if (lastIdx < raw.length) {
      segments.push({ type: 'text', text: raw.slice(lastIdx) });
    }
    this.ddwtosSegmentsCache.set(q, { raw, segments });
    return segments;
  }

  getDdwtosSlotExpectedText(q: Question | null | undefined, slotNo: number): string {
    const ans = (q?.answers || [])[slotNo - 1];
    return this.teacherStripHtml(ans?.answer_text || '').trim();
  }

  isDdwtosWordPlaced(word: string): boolean {
    return Object.values(this.teacherStudentDdwtosSlots()).includes(word);
  }

  onTeacherDdwtosDragStart(word: string, evt: DragEvent) {
    this.teacherDraggingDdwtosWord.set(word);
    evt.dataTransfer?.setData('text/plain', word);
  }

  onTeacherDdwtosDrop(slotNo: number, evt: DragEvent) {
    evt.preventDefault();
    const word = evt.dataTransfer?.getData('text/plain') || this.teacherDraggingDdwtosWord();
    this.teacherDraggingDdwtosWord.set(null);
    if (!word) return;
    this.teacherStudentChecked.set(false);
    this.teacherStudentDdwtosSlots.set({
      ...this.teacherStudentDdwtosSlots(),
      [slotNo]: word
    });
  }

  placeTeacherDdwtosWord(q: Question, word: string) {
    this.teacherStudentChecked.set(false);
    const slots = this.getDdwtosSegments(q).filter((s): s is { type: 'slot'; slotNo: number } => s.type === 'slot');
    const current = this.teacherStudentDdwtosSlots();
    const emptySlot = slots.find(s => !current[s.slotNo]);
    if (!emptySlot) return;
    this.teacherStudentDdwtosSlots.set({
      ...current,
      [emptySlot.slotNo]: word
    });
  }

  clearTeacherDdwtosSlot(slotNo: number) {
    this.teacherStudentChecked.set(false);
    const next = { ...this.teacherStudentDdwtosSlots() };
    delete next[slotNo];
    this.teacherStudentDdwtosSlots.set(next);
  }

  private computeMatchCache(q: Question): { answersRef: any; pairs: Array<{ idx: number; promptHtml: string; answerText: string; isDistractor: boolean }>; options: string[] } {
    const answers = q.answers || [];
    const cached = this.matchPairsCache.get(q);
    if (cached && cached.answersRef === answers) {
      return cached;
    }
    const pairs = answers.map((ans: any, idx: number) => {
      const raw = String(ans?.answer_text || '');
      const sepIdx = raw.lastIndexOf(' | ');
      if (sepIdx !== -1) {
        const promptHtml = raw.slice(0, sepIdx).trim();
        const answerText = raw.slice(sepIdx + 3).trim();
        return { idx, promptHtml, answerText, isDistractor: !promptHtml };
      }
      return { idx, promptHtml: '', answerText: raw.trim(), isDistractor: true };
    });
    const seen = new Set<string>();
    const options: string[] = [];
    for (const p of pairs) {
      if (p.answerText && !seen.has(p.answerText)) {
        seen.add(p.answerText);
        options.push(p.answerText);
      }
    }
    const entry = { answersRef: answers, pairs, options };
    this.matchPairsCache.set(q, entry);
    return entry;
  }

  getMatchPairs(q: Question | null | undefined): Array<{ idx: number; promptHtml: string; answerText: string; isDistractor: boolean }> {
    if (!q) return [];
    return this.computeMatchCache(q).pairs;
  }

  getMatchDropdownOptions(q: Question | null | undefined): string[] {
    if (!q) return [];
    return this.computeMatchCache(q).options;
  }

  setTeacherStudentMatchPick(idx: number, val: string) {
    this.teacherStudentChecked.set(false);
    this.teacherStudentMatchPicks.set({
      ...this.teacherStudentMatchPicks(),
      [idx]: val || ''
    });
  }

  hasTeacherStudentInput(q: Question): boolean {
    if (q.qtype === 'match' || q.qtype === 'matching') {
      const picks = this.teacherStudentMatchPicks();
      return Object.values(picks).some(v => !!v);
    }
    if (q.qtype === 'ddwtos' || q.qtype === 'gapselect') {
      const slots = this.teacherStudentDdwtosSlots();
      return Object.values(slots).some(v => !!v);
    }
    if (q.qtype === 'ddimageortext' || q.qtype === 'ddmarker') {
      const zones = this.teacherStudentDdImageZones();
      return Object.values(zones).some(v => !!v);
    }
    return this.teacherStudentPicked().size > 0;
  }

  isTeacherMultiAnswer(q: Question): boolean {
    if (q.qtype === 'truefalse') return false;
    const singleVal = (q as any).single ?? (q.metadata as any)?.['single'];
    if (q.qtype === 'multichoice' && singleVal === false) return true;
    return (q.answers || []).filter((a: any) => Number(a?.fraction || 0) > 0).length > 1;
  }

  toggleTeacherStudentChoice(q: Question, idx: number) {
    if (!this.teacherStudentView()) return;
    this.teacherStudentChecked.set(false);
    const next = new Set(this.teacherStudentPicked());
    if (this.isTeacherMultiAnswer(q)) {
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
    } else {
      next.clear();
      next.add(idx);
    }
    this.teacherStudentPicked.set(next);
  }

  getTeacherStudentScore(q: Question): number {
    if (q.qtype === 'ddimageortext' || q.qtype === 'ddmarker') {
      const zones = this.getDdImageDropZones(q);
      if (zones.length === 0) return 0;
      const placed = this.teacherStudentDdImageZones();
      let correct = 0;
      for (const z of zones) {
        if ((placed[z.idx] || '').trim() === z.label) correct++;
      }
      return Math.round((correct / zones.length) * 100);
    }
    if (q.qtype === 'ddwtos' || q.qtype === 'gapselect') {
      const slots = this.getDdwtosSegments(q).filter((s): s is { type: 'slot'; slotNo: number } => s.type === 'slot');
      if (slots.length === 0) return 0;
      const placed = this.teacherStudentDdwtosSlots();
      let correct = 0;
      for (const s of slots) {
        if ((placed[s.slotNo] || '').trim() === this.getDdwtosSlotExpectedText(q, s.slotNo)) {
          correct++;
        }
      }
      return Math.round((correct / slots.length) * 100);
    }
    if (q.qtype === 'match' || q.qtype === 'matching') {
      const pairs = this.getMatchPairs(q).filter(p => !p.isDistractor);
      if (pairs.length === 0) return 0;
      const picks = this.teacherStudentMatchPicks();
      let correct = 0;
      for (const p of pairs) {
        if ((picks[p.idx] || '') === p.answerText) correct++;
      }
      return Math.round((correct / pairs.length) * 100);
    }
    const answers = q.answers || [];
    let total = 0;
    for (const idx of this.teacherStudentPicked()) {
      total += this.teacherNormalizeFraction(answers[idx]?.fraction, answers);
    }
    return Math.max(0, Math.min(100, Math.round(total * 100) / 100));
  }
  teacherSearch = signal('');
  teacherFilterType = signal('');
  teacherFilterCategory = signal('');
  teacherProblemsOnly = signal(false);
  teacherMoreFilters = signal(false);
  teacherDateFrom = signal('');
  teacherDateTo = signal('');
  teacherSortOrder = signal<'newest' | 'oldest'>('newest');
  teacherActionBusy = signal(false);
  teacherBanner = signal<{
    message: string;
    undoQuestionId: string | null;
    undoQuestionIds?: string[];
    previousStatus: Question['status'] | null;
    previousDeletedAt?: string | null;
  } | null>(null);

  readonly teacherPageSizeOptions = [5, 10, 20, 50, 100];
  teacherPage = signal<number>(1);
  teacherPageSize = signal<number>(
    (() => {
      try {
        const saved = typeof localStorage !== 'undefined' ? Number(localStorage.getItem('teacher_list_page_size')) : NaN;
        return [5, 10, 20, 50, 100].includes(saved) ? saved : 10;
      } catch {
        return 10;
      }
    })()
  );

  teacherCategoryOptions = computed(() => {
    const all = this.categories();
    const byId = new Map<string, Category>(all.map(c => [c.id, c]));

    const items: { id: string; fullPath: string; label: string; depth: number }[] = [];
    const seenIds = new Set<string>();

    for (const c of this.roleScopedFlatCategories()) {
      seenIds.add(c.id);
      items.push({
        id: c.id,
        fullPath: this.buildCategoryFullPath(c, byId),
        label: this.formatCategoryName(c.name),
        depth: c.depth,
      });
    }

    // Also include any category that actually contains the teacher's visible questions
    // so questions pulled from Moodle or assigned in non-owned categories can always be filtered
    const visibleQuestions = [
      ...this.teacherBaseList(),
      ...this.teacherLatestMyQuestions(),
      ...this.assignedQuestions(),
      ...this.assistantSubmissions(),
    ];
    let hasUncategorized = false;
    const extraCats: { id: string; fullPath: string; label: string; depth: number }[] = [];

    for (const q of visibleQuestions) {
      if (!q.category_id) {
        hasUncategorized = true;
        continue;
      }
      if (!seenIds.has(q.category_id)) {
        const cat = byId.get(q.category_id);
        if (cat) {
          seenIds.add(cat.id);
          extraCats.push({
            id: cat.id,
            fullPath: this.buildCategoryFullPath(cat, byId),
            label: this.formatCategoryName(cat.name),
            depth: 0,
          });
        }
      }
    }

    extraCats.sort((a, b) => a.fullPath.localeCompare(b.fullPath, undefined, { numeric: true }));

    const result: { id: string; fullPath: string; label: string; depth: number }[] = [
      { id: '', fullPath: 'All categories', label: 'All categories', depth: 0 },
    ];
    if (hasUncategorized) {
      result.push({
        id: this.UNCATEGORIZED_FILTER_ID,
        fullPath: 'Uncategorized',
        label: 'Uncategorized',
        depth: 0,
      });
    }
    return [...result, ...items, ...extraCats];
  });

  /** Categories available as destinations when moving teacher questions (own + global/assigned only — never other teachers' private categories) */
  teacherMovableCategoryOptions = computed(() => {
    const all = this.categories();
    const byId = new Map<string, Category>(all.map(c => [c.id, c]));
    return this.roleScopedFlatCategories().map(c => ({
      id: c.id,
      fullPath: this.buildCategoryFullPath(c, byId),
      label: this.formatCategoryName(c.name),
    }));
  });

  /** If all selected questions in the bulk list share one category (or all are uncategorized), returns it so the Move dropdown excludes it */
  teacherBulkCommonCategoryId = computed<string | undefined>(() => {
    const sel = this.teacherSelectedIds();
    if (sel.size === 0) return undefined;
    const byId = new Map<string, Question>(this.teacherBaseList().map(q => [q.id, q]));
    let common: string | undefined = undefined;
    let first = true;
    for (const id of sel) {
      const q = byId.get(id);
      if (!q) continue;
      const val = q.category_id || this.UNCATEGORIZED_FILTER_ID;
      if (first) {
        common = val;
        first = false;
      } else if (common !== val) {
        return undefined;
      }
    }
    return common;
  });

  teacherBulkMoveOptions = computed(() => {
    const common = this.teacherBulkCommonCategoryId();
    if (!common || common === this.UNCATEGORIZED_FILTER_ID) {
      return this.teacherMovableCategoryOptions();
    }
    return this.teacherMovableCategoryOptions().filter(c => c.id !== common);
  });

  getTeacherMoveOptionsExcluding(currentCatId: string | null | undefined) {
    if (!currentCatId) return this.teacherMovableCategoryOptions();
    return this.teacherMovableCategoryOptions().filter(c => c.id !== currentCatId);
  }

  // Teacher list bulk-move & single-question move state
  teacherSelectedIds = signal<Set<string>>(new Set());
  teacherBulkMoveTarget = signal<string>('');
  teacherBulkNewCatName = signal('');
  teacherBulkNewCatParentId = signal<string | null>(null);
  teacherMovingCategory = signal(false);

  // Quick inline move from a table row
  teacherRowMoveId = signal<string | null>(null);
  teacherRowMoveTarget = signal<string>('');
  teacherRowNewCatName = signal('');

  // Quick move in single question detail view
  teacherDetailMoveTarget = signal<string>('');
  teacherDetailNewCatName = signal('');

  getTeacherCategoryFullPath(catId: string | null | undefined): string {
    if (!catId) return 'Uncategorized';
    const found = this.teacherCategoryOptions().find(o => o.id === catId);
    if (found) return found.fullPath;
    return this.getCategoryNameById(catId) || 'Uncategorized';
  }

  /** Latest version per question family for authored questions */
  teacherLatestMyQuestions = computed<Question[]>(() => {
    const familyMap = new Map<string, Question>();
    for (const q of this.allQuestions()) {
      if (q.deleted_at) continue;
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    }
    return Array.from(familyMap.values());
  });

  teacherCounts = computed(() => {
    const mine = this.teacherLatestMyQuestions();
    return {
      draft: mine.filter(q => q.status === 'draft').length,
      review: mine.filter(q => q.status === 'pending_review' || q.status === 'testing').length,
      ready: mine.filter(q => q.status === 'approved').length,
      fix: mine.filter(q => q.status === 'rejected').length,
      helper: this.assistantSubmissions().length,
      peer: this.assignedQuestions().filter(q => !q.assignment_completed_at).length,
      old: this.allQuestions().filter(q => !!q.deleted_at).length
    };
  });

  teacherBaseList = computed<Question[]>(() => {
    const tab = this.teacherTab();
    if (tab === 'helper') return this.assistantSubmissions();
    if (tab === 'peer') return this.assignedQuestions();
    if (tab === 'old') return this.allQuestions().filter(q => !!q.deleted_at);
    const mine = this.teacherLatestMyQuestions();
    if (tab === 'draft') return mine.filter(q => q.status === 'draft');
    if (tab === 'review') return mine.filter(q => q.status === 'pending_review' || q.status === 'testing');
    if (tab === 'ready') return mine.filter(q => q.status === 'approved');
    if (tab === 'fix') return mine.filter(q => q.status === 'rejected');
    return mine;
  });

  teacherFilteredList = computed<Question[]>(() => {
    let list = [...this.teacherBaseList()];
    const qStr = this.teacherSearch().trim().toLowerCase();
    const fType = this.teacherFilterType();
    const fCat = this.teacherFilterCategory();
    const probOnly = this.teacherProblemsOnly();
    const fromDate = this.teacherDateFrom();
    const toDate = this.teacherDateTo();

    if (qStr) {
      list = list.filter(q => {
        const text = this.teacherStripHtml(q.question_text || q.name).toLowerCase();
        const ans = (q.answers || []).map((a: any) => this.teacherStripHtml(a.answer_text)).join(' ').toLowerCase();
        return text.includes(qStr) || ans.includes(qStr);
      });
    }
    if (fType) {
      list = list.filter(q => q.qtype === fType);
    }
    if (fCat === this.UNCATEGORIZED_FILTER_ID) {
      list = list.filter(q => !q.category_id);
    } else if (fCat) {
      const branchIds = this.getCategoryBranchIds(fCat);
      list = list.filter(q => !!q.category_id && branchIds.has(q.category_id));
    }
    if (probOnly) {
      list = list.filter(q => this.getTeacherChecks(q).some(c => !c.good));
    }
    if (fromDate) {
      const fromTs = new Date(fromDate).getTime();
      list = list.filter(q => new Date(q.updated_at || q.created_at).getTime() >= fromTs);
    }
    if (toDate) {
      const toTs = new Date(toDate).getTime() + 86400000 - 1;
      list = list.filter(q => new Date(q.updated_at || q.created_at).getTime() <= toTs);
    }

    const order = this.teacherSortOrder();
    list.sort((a, b) => {
      const ta = new Date(a.updated_at || a.created_at).getTime();
      const tb = new Date(b.updated_at || b.created_at).getTime();
      return order === 'newest' ? tb - ta : ta - tb;
    });
    return list;
  });

  teacherTotalPages = computed(() =>
    Math.max(1, Math.ceil(this.teacherFilteredList().length / this.teacherPageSize()))
  );

  teacherSafePage = computed(() =>
    Math.min(Math.max(1, this.teacherPage()), this.teacherTotalPages())
  );

  teacherStartIndex = computed(() =>
    (this.teacherSafePage() - 1) * this.teacherPageSize()
  );

  teacherEndIndex = computed(() =>
    Math.min(this.teacherStartIndex() + this.teacherPageSize(), this.teacherFilteredList().length)
  );

  teacherPaginatedList = computed<Question[]>(() => {
    const start = this.teacherStartIndex();
    return this.teacherFilteredList().slice(start, start + this.teacherPageSize());
  });

  teacherPageNumbers = computed<(number | '...')[]>(() => {
    const total = this.teacherTotalPages();
    const cur = this.teacherSafePage();
    if (total <= 7) {
      return Array.from({ length: total }, (_, i) => i + 1);
    }
    const pages: (number | '...')[] = [1];
    if (cur > 3) pages.push('...');
    const start = Math.max(2, cur - 1);
    const end = Math.min(total - 1, cur + 1);
    for (let p = start; p <= end; p++) pages.push(p);
    if (cur < total - 2) pages.push('...');
    pages.push(total);
    return pages;
  });

  teacherOpenQuestion = computed<Question | null>(() => {
    const id = this.teacherOpenId();
    if (!id) return null;
    return this.teacherFilteredList().find(q => q.id === id)
      || this.teacherBaseList().find(q => q.id === id)
      || null;
  });

  teacherOpenIndex = computed(() => {
    const cur = this.teacherOpenQuestion();
    if (!cur) return -1;
    return this.teacherFilteredList().findIndex(q => q.id === cur.id);
  });

  teacherOpenChecks = computed(() => {
    const cur = this.teacherOpenQuestion();
    return cur ? this.getTeacherChecks(cur) : [];
  });

  teacherOpenProblemCount = computed(() =>
    this.teacherOpenChecks().filter(c => !c.good).length
  );

  teacherStripHtml(html: string | undefined | null): string {
    return (html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  }

  teacherNormalizeFraction(raw: any, allAnswers?: any[]): number {
    const n = Number(raw || 0);
    if (!Number.isFinite(n) || n === 0) return 0;
    const maxAbs = Math.max(
      Math.abs(n),
      ...(allAnswers || []).map(a => Math.abs(Number(a?.fraction || 0)))
    );
    return maxAbs <= 1.001 ? n * 100 : n;
  }

  teacherFormatChoiceStatus(ans: any, allAnswers?: any[]): string {
    const pct = this.teacherNormalizeFraction(ans?.fraction, allAnswers);
    if (pct > 0) {
      const formatted = Number.isInteger(pct) ? String(pct) : String(Number(pct.toFixed(5)));
      return `Correct, ${formatted}%`;
    }
    if (pct < 0) {
      const abs = Math.abs(pct);
      const formatted = Number.isInteger(abs) ? String(abs) : String(Number(abs.toFixed(2)));
      return `Wrong, \u2212${formatted}%`;
    }
    return 'Wrong';
  }

  teacherQuestionTypeLabel(qtype: string): string {
    const map: Record<string, string> = {
      multichoice: 'Multiple choice',
      truefalse: 'True/False',
      shortanswer: 'Short answer',
      essay: 'Essay',
      match: 'Matching',
      matching: 'Matching',
      numerical: 'Numerical',
      cloze: 'Cloze',
      multianswer: 'Embedded answers (Cloze)',
      ddwtos: 'Drag and drop into text',
      ddimageortext: 'Drag and drop onto image',
      ddmarker: 'Drag and drop markers',
      gapselect: 'Select missing words',
      gapfill: 'Gapfill'
    };
    return map[qtype] || qtype;
  }

  teacherGetSpellErrors(q: Question): number {
    if (!this.spellCheckService.isLoaded()) return 0;
    let errors = this.spellCheckService.checkText(this.teacherStripHtml(q.question_text)).errorCount;
    for (const a of q.answers || []) {
      if (a.answer_text) {
        errors += this.spellCheckService.checkText(this.teacherStripHtml(a.answer_text)).errorCount;
      }
    }
    return errors;
  }

  private teacherSpellHtmlCache = new Map<string, string>();

  teacherHighlightSpellHtml(html: string | undefined): string {
    if (!html) return '';
    if (!this.spellCheckService.isLoaded()) return html;
    if (!/[\u1780-\u17FF]/.test(html)) return html;

    const cached = this.teacherSpellHtmlCache.get(html);
    if (cached !== undefined) return cached;

    const parts = html.split(/(<[^>]*>)/g);
    const result = parts.map(part => {
      if (part.startsWith('<') && part.endsWith('>')) return part;
      if (!part.trim() || !/[\u1780-\u17FF]/.test(part)) return part;
      const report = this.spellCheckService.checkText(part);
      if (report.errorCount === 0) return part;
      return report.tokens.map(token => {
        if (!token.isValid && token.isKhmer && token.text.trim().length > 0) {
          return `<span class="rr-spell-bad" title="Possible spelling error">${token.text}</span>`;
        }
        return token.text;
      }).join('');
    }).join('');

    if (this.teacherSpellHtmlCache.size > 500) {
      this.teacherSpellHtmlCache.clear();
    }
    this.teacherSpellHtmlCache.set(html, result);
    return result;
  }

  getTeacherChecks(q: Question): { good: boolean; tag: string; text: string }[] {
    const titlePlain = this.teacherStripHtml(q.question_text || q.name);
    const answers = q.answers || [];
    const isAnswerFilled = (a: any): boolean => {
      const raw = String(a?.answer_text || '');
      return this.teacherStripHtml(raw).length > 0 || /<img\s/i.test(raw);
    };
    const needsAnswers = q.qtype !== 'essay' && q.qtype !== 'description';
    const hasInlineCloze = (q.qtype === 'cloze' || q.qtype === 'multianswer') && /\{\d*:[A-Z_]+:[^}]+\}/i.test(q.question_text || '');
    const emptyAnswerCount = answers.filter((a: any) => !isAnswerFilled(a)).length;
    const missingAllAnswers = needsAnswers && !hasInlineCloze && answers.length === 0;
    const hasEmptyAnswer = missingAllAnswers || (needsAnswers && emptyAnswerCount > 0);
    const contentOk = !!titlePlain && !hasEmptyAnswer;

    const spellErrors = this.teacherGetSpellErrors(q);
    const positiveAnswers = answers.filter((a: any) => Number(a?.fraction || 0) > 0 && isAnswerFilled(a));
    const sumPct = positiveAnswers.reduce(
      (acc: number, a: any) => acc + this.teacherNormalizeFraction(a?.fraction, answers),
      0
    );
    const needsScore = ['multichoice', 'truefalse', 'shortanswer', 'numerical', 'cloze', 'multianswer'].includes(q.qtype) && !hasInlineCloze;
    const scoreFull = !needsScore || (positiveAnswers.length > 0 && sumPct >= 99.5);

    const manyCorrect = positiveAnswers.length > 1;
    const lowerTitle = titlePlain.toLowerCase();
    const saidMultiple = !manyCorrect ||
      lowerTitle.includes('ចម្លើយលើសពីមួយ') ||
      lowerTitle.includes('លើសពីមួយ') ||
      lowerTitle.includes('ច្រើនជាងមួយ') ||
      lowerTitle.includes('ចម្លើយទាំងឡាយ') ||
      lowerTitle.includes('ចម្លើយទាំងអស់') ||
      lowerTitle.includes('ទាំងអស់ដែលត្រឹមត្រូវ') ||
      lowerTitle.includes('more than one') ||
      lowerTitle.includes('multiple') ||
      lowerTitle.includes('select all') ||
      lowerTitle.includes('choose all');

    const hasCat = !!q.category_id;

    const checks: { good: boolean; text: string }[] = [
      {
        good: contentOk,
        text: contentOk
          ? 'Question and answers are written'
          : (!titlePlain
              ? 'Write the question text'
              : missingAllAnswers
                ? 'No answers added — add at least one answer'
                : `${emptyAnswerCount} ${emptyAnswerCount === 1 ? 'answer is' : 'answers are'} empty — fill in or remove blank choices`)
      },
      {
        good: spellErrors === 0,
        text: spellErrors === 0
          ? 'No spelling errors found'
          : `${spellErrors} spelling ${spellErrors === 1 ? 'error' : 'errors'}, marked in the question`
      },
      {
        good: scoreFull,
        text: scoreFull
          ? (needsScore ? 'Correct answers add up to 100%' : 'Answer structure looks good')
          : (!positiveAnswers.length
              ? 'No correct answer marked — tick at least one correct answer'
              : `Correct answers add up to ${Math.round(sumPct)}%. Moodle needs at least 100%`)
      }
    ];

    if (q.qtype === 'multichoice' && positiveAnswers.length > 0) {
      checks.push({
        good: saidMultiple,
        text: manyCorrect
          ? (saidMultiple
              ? 'Tells students to choose more than one answer'
              : `Has ${positiveAnswers.length} correct answers, but does not tell students`)
          : 'Students choose one answer'
      });
    }

    checks.push({
      good: hasCat,
      text: hasCat ? 'Has a category' : 'Choose a category'
    });

    return checks.map(item => ({ ...item, tag: item.good ? 'OK' : 'Fix' }));
  }

  getTeacherRowCheckBadge(q: Question): { label: string; isFix: boolean } {
    if (this.teacherTab() === 'review') {
      const assigned = (q.metadata as any)?.assigned_reviewers?.length || (q.metadata as any)?.assigned_to_name;
      return { label: assigned ? 'Teacher' : 'Admin', isFix: false };
    }
    const bad = this.getTeacherChecks(q).filter(c => !c.good).length;
    return bad > 0 ? { label: `${bad} to fix`, isFix: true } : { label: 'OK', isFix: false };
  }

  getTeacherListMeta(): { title: string; note: string; lastCol: string } {
    const tab = this.teacherTab();
    const counts = this.teacherCounts();
    switch (tab) {
      case 'draft':
        return { title: 'Drafts', note: 'Click a question to read it, change it or send it for review.', lastCol: 'Check' };
      case 'review':
        return { title: 'In review', note: 'Another teacher checks your question first, then an admin. You do not need to do anything now.', lastCol: 'Now with' };
      case 'ready':
        return { title: 'Ready', note: 'These questions are approved. They are locked, so nobody can change them by mistake.', lastCol: 'Check' };
      case 'fix':
        return {
          title: 'Sent back to fix',
          note: counts.fix ? 'The reviewer asked you to change these questions. Fix them, then send them again.' : 'Nothing to fix.',
          lastCol: 'Check'
        };
      case 'helper':
        return {
          title: 'From my assistant',
          note: counts.helper ? 'Your assistant wrote these questions. Check them, then add them to your drafts.' : 'No new questions from your assistant.',
          lastCol: 'Check'
        };
      case 'peer':
        return {
          title: 'For me to review',
          note: counts.peer ? 'Click a question to inspect it and submit your QA review.' : 'No questions are waiting for your review.',
          lastCol: 'Check'
        };
      case 'old':
      default:
        return {
          title: 'Archive',
          note: counts.old ? 'Questions you do not use now.' : 'No archived questions.',
          lastCol: 'Check'
        };
    }
  }

  switchTeacherTab(tab: 'draft' | 'review' | 'ready' | 'fix' | 'helper' | 'peer' | 'old') {
    this.teacherTab.set(tab);
    this.teacherOpenId.set(null);
    this.teacherStudentView.set(false);
    this.teacherBanner.set(null);
    this.teacherPage.set(1);
    this.teacherSearch.set('');
    this.teacherFilterType.set('');
    this.teacherFilterCategory.set('');
    this.teacherProblemsOnly.set(false);
    this.teacherSelectedIds.set(new Set());
    this.teacherRowMoveId.set(null);

    // Keep underlying loader in sync for archive / assigned / assistant views
    if (tab === 'old') {
      this.currentView.set('archive');
    } else if (tab === 'peer') {
      this.currentView.set('assigned');
    } else if (tab === 'helper') {
      this.currentView.set('assistant_submissions');
    } else {
      this.currentView.set('my');
    }
  }

  openFirstFixQuestion() {
    this.switchTeacherTab('fix');
    const first = this.teacherBaseList()[0];
    if (first) this.openTeacherQuestion(first);
  }

  openTeacherQuestion(q: Question) {
    this.teacherOpenId.set(q.id);
    this.teacherStudentView.set(false);
    this.resetTeacherStudentTry();
    this.teacherBanner.set(null);
    this.teacherDetailMoveTarget.set('');
    this.teacherDetailNewCatName.set('');
  }

  stepTeacherOpenQuestion(delta: number) {
    const list = this.teacherFilteredList();
    if (list.length <= 1) return;
    const idx = this.teacherOpenIndex();
    if (idx < 0) return;
    const nextIdx = (idx + delta + list.length) % list.length;
    const nextQ = list[nextIdx];
    this.teacherOpenId.set(nextQ.id);
    this.teacherStudentView.set(false);
    this.resetTeacherStudentTry();
    this.teacherDetailMoveTarget.set('');
    this.teacherDetailNewCatName.set('');
  }

  // ---- Teacher List Selection & Category Move Helpers ----
  isCategoryInMovableOptions(catId: string | null | undefined): boolean {
    if (!catId) return true;
    return this.teacherMovableCategoryOptions().some(c => c.id === catId);
  }

  toggleTeacherRowSelect(id: string) {
    const next = new Set(this.teacherSelectedIds());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.teacherSelectedIds.set(next);
  }

  isTeacherPageSelected(): boolean {
    const page = this.teacherPaginatedList();
    if (page.length === 0) return false;
    const sel = this.teacherSelectedIds();
    return page.every(q => sel.has(q.id));
  }

  toggleTeacherSelectPage() {
    const page = this.teacherPaginatedList();
    const next = new Set(this.teacherSelectedIds());
    const allSelected = page.length > 0 && page.every(q => next.has(q.id));
    for (const q of page) {
      if (allSelected) next.delete(q.id);
      else next.add(q.id);
    }
    this.teacherSelectedIds.set(next);
  }

  selectAllTeacherFiltered() {
    this.teacherSelectedIds.set(new Set(this.teacherFilteredList().map(q => q.id)));
  }

  clearTeacherSelection() {
    this.teacherSelectedIds.set(new Set());
    this.teacherBulkMoveTarget.set('');
    this.teacherBulkNewCatName.set('');
    this.teacherBulkNewCatParentId.set(null);
  }

  startTeacherRowMove(q: Question) {
    this.teacherRowMoveId.set(q.id);
    this.teacherRowMoveTarget.set('');
    this.teacherRowNewCatName.set('');
  }

  cancelTeacherRowMove() {
    this.teacherRowMoveId.set(null);
    this.teacherRowMoveTarget.set('');
    this.teacherRowNewCatName.set('');
  }

  canBulkMoveTeacherQuestions(): boolean {
    if (this.teacherMovingCategory() || this.teacherSelectedIds().size === 0) return false;
    const target = this.teacherBulkMoveTarget();
    if (!target) return false;
    const common = this.teacherBulkCommonCategoryId();
    if (common && target === common) return false;
    if (target === this.NEW_CATEGORY_SENTINEL) {
      return !!this.teacherBulkNewCatName().trim();
    }
    return true;
  }

  async bulkMoveSelectedTeacherQuestions() {
    if (!this.canBulkMoveTeacherQuestions()) return;
    const ids = Array.from(this.teacherSelectedIds());
    await this.executeTeacherMoveCategory(
      ids,
      this.teacherBulkMoveTarget(),
      this.teacherBulkNewCatName(),
      this.teacherBulkNewCatParentId()
    );
    this.clearTeacherSelection();
  }

  async saveTeacherRowMove(q: Question) {
    if (this.teacherMovingCategory()) return;
    const target = this.teacherRowMoveTarget();
    if (!target) return;
    if (target === this.NEW_CATEGORY_SENTINEL && !this.teacherRowNewCatName().trim()) return;
    await this.executeTeacherMoveCategory([q.id], target, this.teacherRowNewCatName(), null);
    this.cancelTeacherRowMove();
  }

  async saveTeacherDetailMove(cur: Question) {
    if (this.teacherMovingCategory()) return;
    const target = this.teacherDetailMoveTarget();
    if (!target) return;
    if (target === this.NEW_CATEGORY_SENTINEL && !this.teacherDetailNewCatName().trim()) return;
    await this.executeTeacherMoveCategory([cur.id], target, this.teacherDetailNewCatName(), null);
    this.teacherDetailMoveTarget.set('');
    this.teacherDetailNewCatName.set('');
  }

  private async executeTeacherMoveCategory(
    questionIds: string[],
    targetValue: string,
    newCatName?: string,
    newCatParentId?: string | null
  ): Promise<string | null> {
    if (questionIds.length === 0) return null;
    const user = this.supabaseService.currentUser();
    if (!user) return null;

    this.teacherMovingCategory.set(true);
    try {
      let finalCatId: string | null = null;
      let targetLabel = 'Uncategorized';

      if (targetValue === this.NEW_CATEGORY_SENTINEL) {
        const cleanName = (newCatName || '').trim();
        if (!cleanName) throw new Error('Enter a category name.');
        const { data: created, error: createErr } = await this.supabaseService.db
          .from('question_categories')
          .insert({
            name: cleanName,
            parent_id: newCatParentId || null,
            is_global: false,
            description: '',
            created_by: user.id,
          })
          .select('id, name')
          .single();
        if (createErr || !created) {
          throw new Error(createErr?.message || 'Could not create category.');
        }
        finalCatId = created.id;
        targetLabel = cleanName;
      } else if (targetValue && targetValue !== this.UNCATEGORIZED_FILTER_ID) {
        finalCatId = targetValue;
        targetLabel = this.getTeacherCategoryFullPath(finalCatId);
      }

      const { error: updErr } = await this.supabaseService.db
        .from('questions')
        .update({ category_id: finalCatId })
        .in('id', questionIds);
      if (updErr) throw updErr;

      await Promise.all([this.loadMyQuestions(), this.loadCategories()]);

      const n = questionIds.length;
      const msg = `Moved ${n} ${n === 1 ? 'question' : 'questions'} to “${targetLabel}”.`;
      this.teacherBanner.set({ message: msg, undoQuestionId: null, previousStatus: null });
      this.showToast(msg, 'success');
      return finalCatId;
    } catch (err: any) {
      this.showToast(err?.message || 'Could not move questions.', 'error');
      return null;
    } finally {
      this.teacherMovingCategory.set(false);
    }
  }

  onTeacherPageSizeChange(rawSize: number | string) {
    const size = Number(rawSize);
    if (!this.teacherPageSizeOptions.includes(size)) return;
    const oldStart = this.teacherStartIndex();
    this.teacherPageSize.set(size);
    this.teacherPage.set(Math.floor(oldStart / size) + 1);
    try {
      localStorage.setItem('teacher_list_page_size', String(size));
    } catch {}
  }

  goToTeacherPage(page: number | '...') {
    if (typeof page !== 'number') return;
    this.teacherPage.set(Math.min(Math.max(1, page), this.teacherTotalPages()));
    const el = document.getElementById('teacher-table-top');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async teacherUpdateQuestionStatus(q: Question, targetStatus: Question['status'], bannerMessage: string) {
    if (this.teacherActionBusy()) return;
    this.teacherActionBusy.set(true);
    const prevStatus = q.status;
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ status: targetStatus, updated_at: new Date().toISOString() })
        .eq('id', q.id);
      if (error) throw error;

      this.allQuestions.update(items =>
        items.map(item => item.id === q.id ? { ...item, status: targetStatus } : item)
      );
      this.teacherOpenId.set(null);
      this.teacherBanner.set({
        message: bannerMessage,
        undoQuestionId: q.id,
        previousStatus: prevStatus,
        previousDeletedAt: q.deleted_at || null
      });
    } catch (err: any) {
      this.showToast(err?.message || 'Could not update question status.', 'error');
    } finally {
      this.teacherActionBusy.set(false);
    }
  }

  async teacherArchiveQuestion(q: Question) {
    if (this.teacherActionBusy()) return;
    this.teacherActionBusy.set(true);
    try {
      const nowIso = new Date().toISOString();
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ deleted_at: nowIso })
        .eq('id', q.id);
      if (error) throw error;

      this.allQuestions.update(items =>
        items.map(item => item.id === q.id ? { ...item, deleted_at: nowIso } : item)
      );
      this.teacherOpenId.set(null);
      this.teacherBanner.set({
        message: 'Question moved to the archive.',
        undoQuestionId: q.id,
        previousStatus: q.status,
        previousDeletedAt: null
      });
    } catch (err: any) {
      this.showToast(err?.message || 'Could not archive question.', 'error');
    } finally {
      this.teacherActionBusy.set(false);
    }
  }

  async teacherRestoreQuestion(q: Question) {
    if (this.teacherActionBusy()) return;
    this.teacherActionBusy.set(true);
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ deleted_at: null, status: 'draft' })
        .eq('id', q.id);
      if (error) throw error;

      this.allQuestions.update(items =>
        items.map(item => item.id === q.id ? { ...item, deleted_at: null, status: 'draft' } : item)
      );
      this.teacherOpenId.set(null);
      this.teacherBanner.set({
        message: 'Question moved back to your drafts.',
        undoQuestionId: null,
        previousStatus: null
      });
    } catch (err: any) {
      this.showToast(err?.message || 'Could not restore question.', 'error');
    } finally {
      this.teacherActionBusy.set(false);
    }
  }

  canPermanentlyDeleteQuestion(q: Question | null | undefined): boolean {
    if (!q || !q.deleted_at) return false;
    const user = this.supabaseService.currentUser();
    const role = this.supabaseService.currentUserRole();
    const isAdmin = role === 'admin' || role === 'super_admin';
    const isOwner = !!user && (q.created_by === user.id || q.metadata?.author_id === user.id);
    if (!isOwner && !isAdmin) return false;
    // Protect approved, pending, testing, paid, or Moodle-released questions
    if (q.status !== 'draft' && q.status !== 'rejected') return false;
    const meta: any = q.metadata || {};
    if (meta.paid_at || meta.moodle_synced_at || meta.moodle_export_course_id) return false;
    return true;
  }

  teacherSelectedPermanentDeleteCount = computed(() => {
    const ids = this.teacherSelectedIds();
    if (ids.size === 0) return 0;
    return this.teacherFilteredList().filter(q => ids.has(q.id) && this.canPermanentlyDeleteQuestion(q)).length;
  });

  async bulkArchiveSelectedTeacherQuestions() {
    if (this.teacherActionBusy()) return;
    const ids = Array.from(this.teacherSelectedIds()).filter(id =>
      this.teacherFilteredList().some(q => q.id === id && !q.deleted_at)
    );
    if (ids.length === 0) return;

    this.teacherActionBusy.set(true);
    try {
      const nowIso = new Date().toISOString();
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ deleted_at: nowIso })
        .in('id', ids);
      if (error) throw error;

      const idSet = new Set(ids);
      this.allQuestions.update(items =>
        items.map(item => idSet.has(item.id) ? { ...item, deleted_at: nowIso } : item)
      );
      this.clearTeacherSelection();
      this.teacherBanner.set({
        message: `${ids.length} ${ids.length === 1 ? 'question' : 'questions'} moved to the archive. Moodle is not changed.`,
        undoQuestionId: null,
        undoQuestionIds: ids,
        previousStatus: null,
        previousDeletedAt: null
      });
    } catch (err: any) {
      this.showToast(err?.message || 'Could not archive selected questions.', 'error');
    } finally {
      this.teacherActionBusy.set(false);
    }
  }

  async bulkRestoreSelectedTeacherQuestions() {
    if (this.teacherActionBusy()) return;
    const ids = Array.from(this.teacherSelectedIds()).filter(id =>
      this.teacherFilteredList().some(q => q.id === id && !!q.deleted_at)
    );
    if (ids.length === 0) return;

    this.teacherActionBusy.set(true);
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ deleted_at: null, status: 'draft' })
        .in('id', ids);
      if (error) throw error;

      const idSet = new Set(ids);
      this.allQuestions.update(items =>
        items.map(item => idSet.has(item.id) ? { ...item, deleted_at: null, status: 'draft' } : item)
      );
      this.clearTeacherSelection();
      this.teacherBanner.set({
        message: `${ids.length} ${ids.length === 1 ? 'question' : 'questions'} moved back to your drafts.`,
        undoQuestionId: null,
        previousStatus: null
      });
    } catch (err: any) {
      this.showToast(err?.message || 'Could not restore selected questions.', 'error');
    } finally {
      this.teacherActionBusy.set(false);
    }
  }

  async teacherDeleteQuestionPermanently(q: Question) {
    if (this.teacherActionBusy() || !this.canPermanentlyDeleteQuestion(q)) return;
    const ok = window.confirm(
      'Delete this archived draft permanently?\n\nThis cannot be undone. Questions already in Moodle will not be affected.'
    );
    if (!ok) return;

    this.teacherActionBusy.set(true);
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .delete()
        .eq('id', q.id);
      if (error) throw error;

      this.allQuestions.update(items => items.filter(item => item.id !== q.id));
      if (this.teacherOpenId() === q.id) {
        this.teacherOpenId.set(null);
      }
      this.teacherSelectedIds.update(prev => {
        if (!prev.has(q.id)) return prev;
        const next = new Set(prev);
        next.delete(q.id);
        return next;
      });
      this.teacherBanner.set({
        message: 'Archived draft deleted permanently.',
        undoQuestionId: null,
        previousStatus: null
      });
    } catch (err: any) {
      this.showToast(err?.message || 'Could not permanently delete question.', 'error');
    } finally {
      this.teacherActionBusy.set(false);
    }
  }

  async bulkDeleteSelectedTeacherQuestions() {
    if (this.teacherActionBusy()) return;
    const eligible = this.teacherFilteredList().filter(
      q => this.teacherSelectedIds().has(q.id) && this.canPermanentlyDeleteQuestion(q)
    );
    if (eligible.length === 0) return;

    const ok = window.confirm(
      `Delete ${eligible.length} archived draft ${eligible.length === 1 ? 'question' : 'questions'} permanently?\n\nThis cannot be undone. Questions already in Moodle will not be affected.`
    );
    if (!ok) return;

    this.teacherActionBusy.set(true);
    try {
      const ids = eligible.map(q => q.id);
      const { error } = await this.supabaseService.db
        .from('questions')
        .delete()
        .in('id', ids);
      if (error) throw error;

      const idSet = new Set(ids);
      this.allQuestions.update(items => items.filter(item => !idSet.has(item.id)));
      this.clearTeacherSelection();
      this.teacherBanner.set({
        message: `${ids.length} archived draft ${ids.length === 1 ? 'question' : 'questions'} deleted permanently.`,
        undoQuestionId: null,
        previousStatus: null
      });
    } catch (err: any) {
      this.showToast(err?.message || 'Could not delete selected questions.', 'error');
    } finally {
      this.teacherActionBusy.set(false);
    }
  }

  async undoTeacherAction() {
    const b = this.teacherBanner();
    const bulkIds = b?.undoQuestionIds?.length ? b.undoQuestionIds : null;
    if (!b || (!b.undoQuestionId && !bulkIds) || this.teacherActionBusy()) return;
    this.teacherActionBusy.set(true);
    try {
      if (bulkIds) {
        const patch: Record<string, any> = { deleted_at: b.previousDeletedAt ?? null };
        if (b.previousStatus) patch['status'] = b.previousStatus;
        const { error } = await this.supabaseService.db
          .from('questions')
          .update(patch)
          .in('id', bulkIds);
        if (error) throw error;

        const idSet = new Set(bulkIds);
        this.allQuestions.update(items =>
          items.map(item =>
            idSet.has(item.id)
              ? {
                  ...item,
                  ...(b.previousStatus ? { status: b.previousStatus } : {}),
                  deleted_at: b.previousDeletedAt ?? null
                }
              : item
          )
        );
      } else if (b.undoQuestionId && b.previousStatus) {
        const { error } = await this.supabaseService.db
          .from('questions')
          .update({
            status: b.previousStatus,
            deleted_at: b.previousDeletedAt ?? null
          })
          .eq('id', b.undoQuestionId);
        if (error) throw error;

        this.allQuestions.update(items =>
          items.map(item =>
            item.id === b.undoQuestionId
              ? { ...item, status: b.previousStatus!, deleted_at: b.previousDeletedAt ?? null }
              : item
          )
        );
      }
      this.teacherBanner.set(null);
    } catch (err: any) {
      this.showToast(err?.message || 'Undo failed.', 'error');
    } finally {
      this.teacherActionBusy.set(false);
    }
  }
  
  // Filters
  filterHidden = signal(false);
  filterMisspelledOnly = signal(false);
  filterType = signal<string>('');
  filterDateFrom = signal<string>('');
  filterDateTo = signal<string>('');
  filterStatus = signal<string>('');
  filterKeyword = signal<string>('');
  
  // Debouncing filters
  debouncedKeyword = signal<string>('');
  private keywordSubject = new Subject<string>();

  sortField = signal<'created_at' | 'updated_at' | 'name'>('updated_at');
  sortOrder = signal<'asc' | 'desc'>('desc');
  activeMenuId = signal<string | null>(null);
  totalCount = signal(0);

  hasActiveFilters = computed(() => {
    return !!(
      this.filterKeyword() ||
      this.filterType() ||
      this.filterStatus() ||
      this.filterDateFrom() ||
      this.filterDateTo() ||
      this.filterHidden() ||
      this.filterMisspelledOnly() ||
      this.selectedCategoryId()
    );
  });

  typeLabels: Record<string, { label: string; icon: string; description: string }> = {
    'multichoice': { 
      label: 'Multiple Choice', icon: '🔘', 
      description: 'Standard question with one or more correct answers chosen from a list.' 
    },
    'truefalse': { 
      label: 'True/False', icon: '✅', 
      description: 'Simple two-choice question for validating facts or statements.' 
    },
    'shortanswer': { 
      label: 'Short Answer', icon: '✏️', 
      description: 'Accepts a single word or short phrase. Can be case-sensitive.' 
    },
    'numerical': { 
      label: 'Numerical', icon: '🔢', 
      description: 'Specifically for math answers. Supports tolerances and units.' 
    },
    'essay': { 
      label: 'Essay', icon: '📝', 
      description: 'Long-form text response. Requires manual grading by the teacher.' 
    },
    'match': { 
      label: 'Matching', icon: '🔗', 
      description: 'Students must match a list of sub-questions with a list of answers.' 
    },
    'calculated': { 
      label: 'Calculated', icon: '🧮', 
      description: 'Math questions where numbers are randomly generated from a dataset.' 
    },
    'calculatedmulti': { 
      label: 'Calc. Multichoice', icon: '🧮', 
      description: 'Calculated question presented as multiple choice options.' 
    },
    'calculatedsimple': { 
      label: 'Calc. Simple', icon: '🧮', 
      description: 'Easier way to create calculated questions without full datasets.' 
    },
    'ddwtos': { 
      label: 'Drag into Text', icon: '📋', 
      description: 'Missing words in a text passage are filled by dragging "pills" into gaps.' 
    },
    'ddimageortext': { 
      label: 'Drag onto Image', icon: '🖼️', 
      description: 'Drag images or text labels onto predefined drop zones on a background image.' 
    },
    'ddmarker': { 
      label: 'Drag Matching', icon: '📌', 
      description: 'Markers are placed onto a background image. Good for anatomy or maps.' 
    },
    'ordering': { 
      label: 'Ordering', icon: '↕️', 
      description: 'Students must arrange items in the correct logical or chronological sequence.' 
    },
    'coderunner': { 
      label: 'CodeRunner', icon: '💻', 
      description: 'Programming questions where code is automatically executed and tested.' 
    },
    'gapselect': {
      label: 'Select Missing Words', icon: '🔠',
      description: 'Students fill in missing words by selecting them from a dropdown menu.'
    },
    'multianswer': {
      label: 'Embedded Answers (Cloze)', icon: '🧩',
      description: 'Complex question type with embedded multiple choice, short answer, or numerical responses.'
    },
    'random': {
      label: 'Random Question', icon: '🎲',
      description: 'A placeholder for a random question selected from a specific category.'
    },
    'multichoiceanswernone': {
      label: 'All-or-Nothing MCQ', icon: '❗',
      description: 'Multiple Choice where full credit is given ONLY if all correct options are chosen.'
    },
    'gapfill': { 
      label: 'Gap Fill', icon: '📝', 
      description: 'Fill-in-the-blank style questions. Words inside brackets [like this] become gaps. Supports drag-drop, dropdown, or text input.' 
    }
  };

  availableQtypes = computed(() => {
    return Object.keys(this.typeLabels).sort();
  });

  // Selection & Unified Pagination (Default: 1 question per screen, persisted)
  selectedIds = signal<Set<string>>(new Set());
  readonly itemsPerPageOptions = [1, 5, 10, 20, 50];
  currentPage = signal(1);
  pageSize = signal<number>(
    (() => {
      try {
        const saved = typeof localStorage !== 'undefined' ? Number(localStorage.getItem('teacher_questions_page_size')) : NaN;
        return [1, 5, 10, 20, 50].includes(saved) ? saved : 1;
      } catch {
        return 1;
      }
    })()
  );
  lastEditedId = signal<string | null>(null);
  showCommandPalette = signal(false);
  paletteQuery = signal('');
  paletteMatches = computed(() => {
    const query = this.paletteQuery().trim().toLowerCase();
    if (!query || query.startsWith('p') || query.startsWith('page')) return [];

    const list = this.filteredQuestions();
    return list.filter(q => {
      const nameMatch = q.name?.toLowerCase().includes(query);
      const textMatch = q.question_text?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase().includes(query);
      const seqMatch = q.sequenceNumber?.toString() === query.replace(/#|no\.|no/g, '');
      return nameMatch || textMatch || seqMatch;
    }).slice(0, 5);
  });
  notification = signal<{ message: string, type: 'success' | 'error' | 'info' } | null>(null);

  // Categories
  categories = signal<Category[]>([]);
  selectedCategoryId = signal<string | null>(null);
  showCategoryPanel = signal(false);
  showTypeHelp = signal(false);
  newCategoryName = '';
  newCategoryDescription = '';
  newCategoryParent: string | null = null;
  newCategoryIsGlobal = false;
  editingCategory = signal<Category | null>(null);

  // Inline editing signals
  editingTextQuestionId = signal<string | null>(null);
  editingTextValue = '';
  savingInline = signal(false);
  editingChoiceId = signal<string | null>(null);
  editingChoiceText = '';

  // Category Deletion Modal
  categoryToDelete = signal<Category | null>(null);
  deleteMoveToCategoryId = signal<string | null>(null);

  // Bulk Actions
  bulkTargetCategoryId = signal<string>('');
  bulkTargetParentCategoryId = signal<string>('');
  bulkTargetSubCategoryId = signal<string>('');

  // Import / Export
  showImportModal = signal(false);
  importFormat = signal<'moodle_xml' | 'gift' | 'aiken' | 'word_docx'>('moodle_xml');
  importTargetCategoryId = signal<string | null>(null);
  importNewCategoryName = signal<string>('');
  importText = '';
  importPreview = signal<ParsedQuestion[]>([]);
  importError = signal<string | null>(null);
  importedGIFTText = signal<string>('');
  importLoading = signal(false);
  importLogs = signal<string[]>([]);
  importFileBuffer: ArrayBuffer | null = null;

  // Computed properties for template
  baseFilteredQuestionsBeforeCategory = computed(() => {
    const authored = this.allQuestions();
    const assigned = this.assignedQuestions();
    const assistant = this.assistantSubmissions();
    
    // Combine authored, assigned, and assistant questions, deduplicate by ID
    const combinedMap = new Map<string, Question>();
    authored.forEach(q => combinedMap.set(q.id, q));
    assigned.forEach(q => combinedMap.set(q.id, q));
    assistant.forEach(q => combinedMap.set(q.id, q));
    const allQs = Array.from(combinedMap.values());

    const view = this.currentView();
    const user = this.supabaseService.currentUser();
    if (!user) return [];

    // 1. Filter for latest versions in family
    const familyMap = new Map<string, Question>();
    allQs.forEach(q => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });

    // 2. Populate allVersions and create result array
    let result = Array.from(familyMap.values()).map(q => {
      const familyId = q.parent_id || q.id;
      return {
        ...q,
        allVersions: allQs.filter(v => (v.parent_id || v.id) === familyId)
                         .sort((a, b) => b.version - a.version)
      };
    });

    // 3. Filter by View
    if (view === 'assigned') {
      const assigned = this.assignedQuestions();
      result = result.filter(q => {
        const familyId = q.parent_id || q.id;
        return assigned.some(aq => {
          const aqFamilyId = aq.parent_id || aq.id;
          return aq.id === q.id || aqFamilyId === familyId;
        });
      });
    } else if (view === 'assistant_submissions') {
      const assistant = this.assistantSubmissions();
      result = result.filter(q => {
        const familyId = q.parent_id || q.id;
        return q.status === 'pending_teacher_review' && assistant.some(aq => {
          const aqFamilyId = aq.parent_id || aq.id;
          return aq.id === q.id || aqFamilyId === familyId;
        });
      });
    } else if (view === 'archive') {
      // Archive is different - it shows deleted questions. 
      // Only show soft-deleted questions owned by the current user to prevent other users' archived items from leaking.
      result = result.filter(q => q.deleted_at !== null && this.isMyAuthoredQuestion(q, user));
    } else {
      // 'my' view: Author is me (matches created_by, metadata.author_id, author_email, or profile full_name)
      result = result.filter(q => this.isMyAuthoredQuestion(q, user));
    }

    // Sort the view questions so their sequence number matches the visual sort order
    result = [...result].sort((a, b) => {
      const dateA = new Date(a.updated_at || a.created_at).getTime();
      const dateB = new Date(b.updated_at || b.created_at).getTime();
      return this.sortOrder() === 'asc' ? dateA - dateB : dateB - dateA;
    });

    // Add sequence number (1-based index) to each question
    result = result.map((q, idx) => ({
      ...q,
      sequenceNumber: idx + 1
    }));

    // 4. Apply search and UI filters (BEFORE category filter, so category counts match the exact visible list)
    const kw = this.debouncedKeyword()?.toLowerCase()?.trim();
    const status = this.filterStatus();
    const type = this.filterType();
    const dateFrom = this.filterDateFrom() ? new Date(this.filterDateFrom()).getTime() : null;
    const dateTo = this.filterDateTo() ? new Date(this.filterDateTo()).getTime() : null;

    return result.filter(q => {
      // Keyword filter
      if (kw) {
        const nameMatch = q.name?.toLowerCase().includes(kw);
        // Strip HTML tags from question_text before matching so plain-text searches work
        const plainText = q.question_text?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
        const textMatch = plainText?.includes(kw);
        const idMatch = q.id_number?.toLowerCase().includes(kw);
        
        // Sequence number match (e.g. if keyword is "45", "no. 45", "no45", or "#45")
        const parsedSeq = parseInt(kw.replace(/no\.|no|#| /g, ''), 10);
        const seqMatch = !isNaN(parsedSeq) && q.sequenceNumber === parsedSeq;

        if (!nameMatch && !textMatch && !idMatch && !seqMatch) return false;
      }

      // Status filter
      if (status && q.status !== status) return false;

      // Type filter
      if (type && q.qtype !== type) return false;

      // Date range filter
      if (dateFrom || dateTo) {
        const updated = new Date(q.updated_at || q.created_at).getTime();
        if (dateFrom && updated < dateFrom) return false;
        if (dateTo && updated > dateTo) return false;
      }

      return true;
    });
  });

  // Questions matching all active filters (including Misspelled) BEFORE applying selectedCategoryId
  // Used as the single source of truth for category badge counts so clicking any category shows the exact count listed.
  questionsBeforeCategoryFilter = computed(() => {
    const base = this.baseFilteredQuestionsBeforeCategory();
    if (!this.filterMisspelledOnly() || !this.spellCheckService.isLoaded()) {
      return base;
    }
    const editingQId = this.editingTextQuestionId();
    const editingCId = this.editingChoiceId();
    return base.filter(q => {
      if (editingQId === q.id) return true;
      if (editingCId && q.answers?.some((a: any) => a.id === editingCId)) return true;
      return this.getQuestionTotalSpellErrorCount(q) > 0;
    });
  });

  baseFilteredQuestions = computed(() => {
    const list = this.baseFilteredQuestionsBeforeCategory();
    const catId = this.selectedCategoryId();
    if (!catId) return list;
    const branchIds = this.getCategoryBranchIds(catId);
    return list.filter(q => !!q.category_id && branchIds.has(q.category_id));
  });

  misspelledQuestionsCount = computed(() => {
    this.spellCheckVersion();
    if (!this.spellCheckService.isLoaded()) return 0;
    const base = this.baseFilteredQuestions();
    let count = 0;
    for (const q of base) {
      if (this.getQuestionTotalSpellErrorCount(q) > 0) {
        count++;
      }
    }
    return count;
  });

  filteredQuestions = computed(() => {
    const base = this.baseFilteredQuestions();
    if (!this.filterMisspelledOnly()) {
      return base;
    }
    if (!this.spellCheckService.isLoaded()) {
      return base;
    }
    const editingQId = this.editingTextQuestionId();
    const editingCId = this.editingChoiceId();
    return base.filter(q => {
      if (editingQId === q.id) return true;
      if (editingCId && q.answers?.some((a: any) => a.id === editingCId)) return true;
      return this.getQuestionTotalSpellErrorCount(q) > 0;
    });
  });

  totalPages = computed(() => {
    const total = this.filteredQuestions().length;
    const size = Math.max(1, this.pageSize());
    return Math.max(1, Math.ceil(total / size));
  });

  safeCurrentPage = computed(() => {
    return Math.max(1, Math.min(this.currentPage(), this.totalPages()));
  });

  paginatedQuestions = computed(() => {
    const all = this.filteredQuestions();
    if (all.length === 0) return [];
    const size = Math.max(1, this.pageSize());
    const start = (this.safeCurrentPage() - 1) * size;
    return all.slice(start, start + size);
  });

  displayedQuestions = this.paginatedQuestions;

  onPageChange(page: number, scrollToListTop = false) {
    const clamped = Math.max(1, Math.min(Number(page) || 1, this.totalPages()));
    this.currentPage.set(clamped);
    if (scrollToListTop) {
      // Keep navbar hidden during programmatic page-change scroll so the full question box stays visible
      this.isNavbarHidden.set(true);
      this.ignoreNavbarScrollUntil = Date.now() + 750;
      setTimeout(() => {
        const el = document.getElementById('question-list-top');
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 20);
    }
  }

  onPageSizeChange(size: number) {
    const nextSize = Math.max(1, Number(size) || 1);
    this.pageSize.set(nextSize);
    this.currentPage.set(1);
    try {
      localStorage.setItem('teacher_questions_page_size', String(nextSize));
    } catch {}
  }

  isDuplicateTitle(question: Question): boolean {
    if (!question?.name || !question?.question_text) return false;
    const normName = question.name.replace(/\s+/g, ' ').trim().toLowerCase();
    const normText = question.question_text
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    return normName === normText || normText.startsWith(normName);
  }

  getCategoryNameById(catId: string | null | undefined): string {
    if (!catId) return '';
    const cat = this.categories().find(c => c.id === catId);
    return cat ? this.formatCategoryName(cat.name) : '';
  }
  
  categoryOptions = computed(() => {
    const cat = this.categoryToDelete();
    if (!cat) return [];
    
    // Get all descendant IDs of cat.id to prevent circular movement
    const descendants = new Set<string>();
    const getDescendants = (parentId: string) => {
      this.categories()
        .filter(c => c.parent_id === parentId)
        .forEach(c => {
          descendants.add(c.id);
          getDescendants(c.id);
        });
    };
    getDescendants(cat.id);
    
    // Filter out the category itself and its descendants
    return this.categories()
      .filter(c => c.id !== cat.id && !descendants.has(c.id))
      .map(c => ({ label: c.name, value: c.id }));
  });

  pendingAssignmentsCount = computed(() => {
    return this.assignedQuestions().filter(q => !q.assignment_completed_at).length;
  });

  dashboardStats = computed(() => {
    const user = this.supabaseService.currentUser();
    const authored = this.allQuestions();
    const assigned = this.assignedQuestions();
    const assistant = this.assistantSubmissions();
    const view = this.currentView();
    const catId = this.selectedCategoryId();
    
    // Combine and deduplicate
    const combinedMap = new Map<string, Question>();
    authored.forEach(q => combinedMap.set(q.id, q));
    assigned.forEach(q => combinedMap.set(q.id, q));
    assistant.forEach(q => combinedMap.set(q.id, q));
    let list = Array.from(combinedMap.values());

    // Filter by Category if selected (includes nested subcategories)
    const branchIds = catId ? this.getCategoryBranchIds(catId) : null;
    if (branchIds) {
      list = list.filter(q => !!q.category_id && branchIds.has(q.category_id));
    }

    // Filter by active View to keep stat cards 100% synchronized with the question list below
    if (view === 'assigned') {
      const assignedIds = new Set(assigned.map(q => q.id));
      list = list.filter(q => assignedIds.has(q.id));
    } else if (view === 'assistant_submissions') {
      const assistantIds = new Set(assistant.map(q => q.id));
      list = list.filter(q => assistantIds.has(q.id));
    } else if (view === 'archive') {
      list = list.filter(q => q.deleted_at !== null && user && (q.created_by === user.id || q.metadata?.author_id === user.id));
    } else {
      // 'my' view: only questions authored by the current teacher
      if (user) {
        list = list.filter(q => q.created_by === user.id || q.metadata?.author_id === user.id);
      }
    }

    // Filter for latest versions in family just like filteredQuestions() does
    const familyMap = new Map<string, Question>();
    list.forEach(q => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });

    const latestList = Array.from(familyMap.values());
    const role = this.supabaseService.currentUserRole();
    const assignedPending = this.assignedQuestions().filter(q => !q.assignment_completed_at && (!branchIds || (!!q.category_id && branchIds.has(q.category_id)))).length;
    const assistantPending = this.assistantSubmissions().filter(q => !branchIds || (!!q.category_id && branchIds.has(q.category_id))).length;

    return {
      total: latestList.length,
      draft: latestList.filter(q => q.status === 'draft').length,
      pendingTeacher: latestList.filter(q => q.status === 'pending_teacher_review').length,
      pendingAdmin: latestList.filter(q => q.status === 'pending_review').length,
      ready: latestList.filter(q => q.status === 'approved').length,
      rejected: latestList.filter(q => q.status === 'rejected').length,
      assignedPending,
      assistantPending,
      role
    };
  });

  earningsStats = computed(() => {
    const user = this.supabaseService.currentUser();
    if (!user) return { authoredEarnings: 0, reviewsEarnings: 0, totalEarnings: 0, readyQuestionsCount: 0, completedReviewsCount: 0 };
    
    const authored = this.allQuestions().filter(q => q.created_by === user.id || q.metadata?.author_id === user.id);
    const familyMap = new Map<string, Question>();
    authored.forEach(q => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });
    const uniqueAuthored = Array.from(familyMap.values());
    const approvedAuthored = uniqueAuthored.filter(q => q.status === 'approved');
    
    const assigned = this.assignedQuestions();
    const completedReviews = assigned.filter(q => q.status === 'approved' || q.status === 'rejected');

    const authoredEarnings = approvedAuthored.reduce((sum, q) => sum + this.supabaseService.calculateQuestionPayout(q.qtype, true, false, 'approved'), 0);
    const reviewsEarnings = completedReviews.reduce((sum, q) => sum + this.supabaseService.calculateQuestionPayout(q.qtype, false, true, 'approved'), 0);
    const totalEarnings = Math.round((authoredEarnings + reviewsEarnings) * 100) / 100;

    return {
      authoredEarnings,
      reviewsEarnings,
      totalEarnings,
      readyQuestionsCount: approvedAuthored.length,
      completedReviewsCount: completedReviews.length
    };
  });

  pendingAssistantSubmissionsCount = computed(() => {
    return this.assistantSubmissions().length;
  });

  constructor() {
    // Restore dashboard state from sessionStorage before registering effects
    this.loadDashboardState();

    // Setup debouncing for search keyword
    this.keywordSubject.pipe(
      debounceTime(400),
      distinctUntilChanged(),
      takeUntilDestroyed()
    ).subscribe(val => {
      // Use untracked to prevent this update from triggering other effects prematurely
      untracked(() => {
        this.debouncedKeyword.set(val);
        this.currentPage.set(1);
      });
    });

    // Effect to auto-save filters and current page state to sessionStorage
    effect(() => {
      const state = {
        currentView: this.currentView(),
        currentPage: this.currentPage(),
        pageSize: this.pageSize(),
        filterHidden: this.filterHidden(),
        filterMisspelledOnly: this.filterMisspelledOnly(),
        filterType: this.filterType(),
        filterDateFrom: this.filterDateFrom(),
        filterDateTo: this.filterDateTo(),
        filterStatus: this.filterStatus(),
        filterKeyword: this.filterKeyword(),
        selectedCategoryId: this.selectedCategoryId(),
        sortField: this.sortField(),
        sortOrder: this.sortOrder()
      };
      sessionStorage.setItem('teacher_dashboard_state', JSON.stringify(state));
    });

    // Main data loading effect
    // We explicitly list dependencies to be clear about what triggers a reload
    effect(() => {
      const user = this.supabaseService.currentUser();
      if (!user) return;

      // Dependency tracking (selectedCategoryId is filtered locally for instant switching & accurate counts)
      this.currentView();
      this.filterType();
      this.filterStatus();
      this.filterHidden();
      this.filterDateFrom();
      this.filterDateTo();
      this.sortField();
      this.sortOrder();

      // Execute side-effect untracked to prevent infinite loops
      untracked(() => {
        const kw = this.debouncedKeyword();
        const isSeqQuery = kw && /^(?:#|q|no\s*|no\.\s*)\d+$/i.test(kw.trim());
        
        // If it is a sequence number query, do NOT call loadMyQuestions
        // because sequence number filtering is handled 100% locally in the computed filteredQuestions signal!
        if (!isSeqQuery) {
          this.loadMyQuestions();
        }
      });
    });

    // Separate effect for categories - only depends on login state and role
    effect(() => {
      const user = this.supabaseService.currentUser();
      const role = this.supabaseService.currentUserRole();
      if (user) {
        untracked(() => this.loadCategories());
      }
    });

    // Automatically redirect admin users to their correct workspace
    effect(() => {
      const role = this.supabaseService.currentUserRole();
      if (role === 'admin') {
        untracked(() => {
          this.router.navigate(['/admin']);
        });
      }
    });

    // Re-check spelling when dictionary finishes loading
    effect(() => {
      if (this.spellCheckService.isLoaded() && this.spellCheckActive()) {
        if (this.editingTextQuestionId()) {
          this.runInlineSpellCheck();
        }
        if (this.editingChoiceId()) {
          this.runChoiceSpellCheck();
        }
      }
    });
  }

  loadDashboardState() {
    const saved = sessionStorage.getItem('teacher_dashboard_state');
    if (saved) {
      try {
        const state = JSON.parse(saved);
        if (state.currentView) this.currentView.set(state.currentView);
        if (state.currentPage) this.currentPage.set(state.currentPage);
        if (state.pageSize) this.pageSize.set(state.pageSize);
        if (state.filterHidden !== undefined) this.filterHidden.set(state.filterHidden);
        if (state.filterMisspelledOnly !== undefined) this.filterMisspelledOnly.set(state.filterMisspelledOnly);
        if (state.filterType !== undefined) this.filterType.set(state.filterType);
        if (state.filterDateFrom !== undefined) this.filterDateFrom.set(state.filterDateFrom);
        if (state.filterDateTo !== undefined) this.filterDateTo.set(state.filterDateTo);
        if (state.filterStatus !== undefined) this.filterStatus.set(state.filterStatus);
        if (state.filterKeyword !== undefined) {
          this.filterKeyword.set(state.filterKeyword);
          this.debouncedKeyword.set(state.filterKeyword);
        }
        if (state.selectedCategoryId !== undefined) this.selectedCategoryId.set(state.selectedCategoryId);
        if (state.sortField) this.sortField.set(state.sortField);
        if (state.sortOrder) this.sortOrder.set(state.sortOrder);
      } catch (e) {
        console.error('Error loading dashboard state', e);
      }
    }
  }

  async ngOnInit() {
    this.dictReplacementSub = this.spellCheckService.replacement$.subscribe(({ typo, replacement }) => {
      this.applyReplacementFromDict(typo, replacement);
    });

    this.notificationService.loadNotifications();
    this.supabaseService.getCompensationSettings();

    // Ensure session and currentUser are resolved immediately
    let user = this.supabaseService.currentUser();
    if (!user) {
      try {
        const { data: { session } } = await this.supabaseService.auth.getSession();
        if (session?.user) {
          this.supabaseService.currentUser.set(session.user);
          user = session.user;
        }
      } catch (e) {
        console.warn('ngOnInit: Failed to fetch session:', e);
      }
    }

    if (user) {
      await Promise.all([
        this.loadCategories(),
        this.loadMyQuestions()
      ]);
    } else {
      this.loading.set(false);
    }
  }

  onKeywordChange(value: string) {
    this.filterKeyword.set(value);
    this.keywordSubject.next(value);
  }

  isAssignedToMe(q: Question): boolean {
    const familyId = q.parent_id || q.id;
    return this.assignedQuestions().some(aq => {
      const aqFamilyId = aq.parent_id || aq.id;
      return aq.id === q.id || aqFamilyId === familyId;
    });
  }

  myQuestionsCount = signal(0);
  myCategoryCounts = signal<Map<string, number>>(new Map());

  private buildMyAuthorOrFilter(user: { id: string; email?: string | null }): string {
    const parts: string[] = [
      `created_by.eq.${user.id}`,
      `metadata->>author_id.eq.${user.id}`
    ];
    const email = (user.email || '').trim();
    if (email) {
      parts.push(`metadata->>author_email.ilike.${email}`);
    }
    const profileName = (this.supabaseService.currentUserProfile()?.full_name || '').trim();
    const emailPrefix = email ? email.split('@')[0].trim() : '';
    const candidateNames = Array.from(new Set([profileName, emailPrefix].filter(n => n && n.length >= 2)));
    for (const name of candidateNames) {
      // Escape commas/parens in PostgREST .or() filter values
      if (!/[(),]/.test(name)) {
        parts.push(`metadata->>author_name.ilike.${name}`);
      }
    }
    return parts.join(',');
  }

  private isMyAuthoredQuestion(q: Question, user: { id: string; email?: string | null }): boolean {
    if (q.created_by === user.id || q.metadata?.author_id === user.id) return true;

    const userEmail = (user.email || '').trim().toLowerCase();
    const authorEmail = (q.metadata?.author_email || '').trim().toLowerCase();
    if (userEmail && authorEmail && authorEmail === userEmail) return true;

    const authorName = (q.metadata?.author_name || '').trim().toLowerCase();
    if (authorName) {
      const profileName = (this.supabaseService.currentUserProfile()?.full_name || '').trim().toLowerCase();
      const emailPrefix = userEmail ? userEmail.split('@')[0].trim() : '';
      if ((profileName && authorName === profileName) || (emailPrefix && authorName === emailPrefix)) {
        return true;
      }
    }
    return false;
  }

  async loadMyQuestionsCount() {
    const user = this.supabaseService.currentUser();
    if (!user) return;
    try {
      const { count } = await this.supabaseService.db
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .is('deleted_at', null)
        .or(this.buildMyAuthorOrFilter(user));
      
      this.myQuestionsCount.set(count || 0);
    } catch (err) {
      console.error('Failed to load my questions count:', err);
    }
    this.loadMyCategoryCounts();
  }

  async loadMyCategoryCounts() {
    const user = this.supabaseService.currentUser();
    if (!user) return;
    try {
      const { data, error } = await this.supabaseService.db
        .from('questions')
        .select('id, parent_id, version, category_id')
        .is('deleted_at', null)
        .or(this.buildMyAuthorOrFilter(user));

      if (!error && data) {
        // Deduplicate by version family so counts match the exact questions displayed
        const familyMap = new Map<string, any>();
        for (const q of data as any[]) {
          const familyId = q.parent_id || q.id;
          const existing = familyMap.get(familyId);
          if (!existing || (q.version || 1) > (existing.version || 1)) {
            familyMap.set(familyId, q);
          }
        }
        const counts = new Map<string, number>();
        familyMap.forEach((q: any) => {
          if (q.category_id) {
            counts.set(q.category_id, (counts.get(q.category_id) || 0) + 1);
          }
        });
        this.myCategoryCounts.set(counts);
      }
    } catch (err) {
      console.error('Failed to load my category counts:', err);
    }
  }

  sanitizeQuestionGlyphs(q: Question): Question {
    if (!q) return q;
    if (q.question_text) {
      q.question_text = normalizeSpecialGlyphs(q.question_text);
    }
    if (q.name) {
      q.name = normalizeSpecialGlyphs(q.name);
    }
    if (q.answers && Array.isArray(q.answers)) {
      q.answers = q.answers.map((a: any) => ({
        ...a,
        answer_text: normalizeSpecialGlyphs(a.answer_text)
      }));
    }
    return q;
  }

  async loadMyQuestions() {
    let user = this.supabaseService.currentUser();
    if (!user) {
      try {
        const { data: { session } } = await this.supabaseService.auth.getSession();
        if (session?.user) {
          this.supabaseService.currentUser.set(session.user);
          user = session.user;
        }
      } catch (e) {
        console.warn('loadMyQuestions: Failed to get session:', e);
      }
    }

    if (!user) {
      untracked(() => this.loading.set(false));
      return;
    }

    // Use untracked for state changes to avoid triggering recursive effects
    untracked(() => this.loading.set(true));

    try {
      // Badge count is now handled by computed myQuestionsCount signal

      const buildMyQuery = () => {
        let q = this.supabaseService.db
          .from('questions')
          .select('*, answers(*)')
          .or(this.buildMyAuthorOrFilter(user!));

        if (this.currentView() === 'archive') {
          q = q.not('deleted_at', 'is', null);
        } else if (!this.filterHidden()) {
          q = q.is('deleted_at', null);
        }

        if (this.filterType()) {
          q = q.eq('qtype', this.filterType());
        }
        if (this.filterStatus()) {
          q = q.eq('status', this.filterStatus());
        }
        if (this.filterDateFrom()) {
          q = q.gte('updated_at', this.filterDateFrom());
        }
        if (this.filterDateTo()) {
          q = q.lte('updated_at', this.filterDateTo());
        }

        return q
          .order(this.sortField(), { ascending: this.sortOrder() === 'asc' })
          .order('id', { ascending: true });
      };

      // Fetch all matching authored questions in 1,000-row batches (bypasses PostgREST 1,000-row cap
      // and keeps all categories in memory so category counts always match visible questions 100%)
      const data: Question[] = [];
      let batchFrom = 0;
      const batchSize = 1000;
      while (true) {
        const { data: batch, error } = await buildMyQuery().range(batchFrom, batchFrom + batchSize - 1);
        if (error) throw error;
        const rows = (batch as Question[]) || [];
        data.push(...rows);
        if (rows.length < batchSize) break;
        batchFrom += batchSize;
      }
      const count = data.length;

      // Fetch the rest of the datasets concurrently BEFORE updating signals and resolving page
      const [assignedQs, assistantQs] = await Promise.all([
        this.fetchAssignedQuestionsData(),
        this.fetchAssistantSubmissionsData()
      ]);

      untracked(() => {
        const questions = (data as Question[])
          .filter(q => q.name !== '__SYSTEM_USER_RECORDS__')
          .map(q => this.sanitizeQuestionGlyphs(q));
        
        // Update all related signals in the exact same synchronous block to batch updates and prevent double flashing/renders!
        this.allQuestions.set(questions);
        this.myQuestions.set(questions); // Keep for legacy if needed
        this.assignedQuestions.set(assignedQs);
        this.assistantSubmissions.set(assistantQs);
        this.totalCount.set(count || 0);
        this.loadMyQuestionsCount();

        // Resolve page synchronously BEFORE loader hides to prevent page-jump flashing
        const lastId = sessionStorage.getItem('last_edited_question_id');
        if (lastId) {
          const list = this.filteredQuestions();
          const matchingIndex = list.findIndex(q => {
            if (q.id === lastId) return true;
            if (q.allVersions?.some(v => v.id === lastId)) return true;
            return false;
          });

          if (matchingIndex !== -1) {
            const targetPage = Math.floor(matchingIndex / this.pageSize()) + 1;
            this.currentPage.set(targetPage);
            this.scrollToQuestion(lastId);
          }
        }
      });

    } catch (err: any) {
      this.showToast(err.message, 'error');
    } finally {
      untracked(() => this.loading.set(false));
    }
  }

  async loadAssignedQuestions() {
    const data = await this.fetchAssignedQuestionsData();
    untracked(() => this.assignedQuestions.set(data));
  }

  async fetchAssignedQuestionsData(): Promise<Question[]> {
    const user = this.supabaseService.currentUser();
    if (!user) return [];

    const { data: assignments } = await this.supabaseService.db
      .from('assignments')
      .select('question_id, completed_at')
      .eq('assigned_to_id', user.id);

    if (assignments && assignments.length > 0) {
      const ids = assignments.map(a => a.question_id);
      const { data: qs } = await this.supabaseService.db
        .from('questions')
        .select('*, answers(*)')
        .in('id', ids)
        .is('deleted_at', null);
      
      const questionsWithMeta = (qs as any[] || []).map(q => {
        const assignment = assignments.find(a => a.question_id === q.id);
        return this.sanitizeQuestionGlyphs({
          ...q,
          assignment_completed_at: assignment?.completed_at
        });
      });

      return questionsWithMeta;
    } else {
      return [];
    }
  }

  async loadAssistantSubmissions() {
    const data = await this.fetchAssistantSubmissionsData();
    untracked(() => this.assistantSubmissions.set(data));
  }

  async fetchAssistantSubmissionsData(): Promise<Question[]> {
    const role = this.supabaseService.currentUserRole();
    if (role !== 'teacher') {
      return [];
    }

    try {
      let query = this.supabaseService.db
        .from('questions')
        .select('*, answers(*)')
        .eq('status', 'pending_teacher_review')
        .is('deleted_at', null);

      // Filter by teacher's subject specialization/categories
      const user = this.supabaseService.currentUser();
      if (user) {
        const { data: profile } = await this.supabaseService.db
          .from('profiles')
          .select('specialization')
          .eq('id', user.id)
          .maybeSingle();

        if (profile && profile.specialization && profile.specialization.length > 0) {
          const specIds = profile.specialization;
          const allowedIds = new Set<string>();

          // Helper to recursively collect all child categories
          const collectIds = (parentId: string) => {
            allowedIds.add(parentId);
            this.categories()
              .filter(c => c.parent_id === parentId)
              .forEach(c => collectIds(c.id));
          };
          specIds.forEach((id: string) => collectIds(id));


          if (allowedIds.size > 0) {
            query = query.in('category_id', Array.from(allowedIds));
          }
        }
      }

      const { data, error } = await query;


      if (!error && data) {
        let filteredQuestions = data as Question[];
        
        if (data.length > 0) {
          const questionIds = data.map((q: any) => q.id);
          const parentIds = data.map((q: any) => q.parent_id).filter(Boolean);
          const allFamilyIds = [...new Set([...questionIds, ...parentIds])];

          // Fetch any newer versions of these questions in the database
          const { data: newerVersions } = await this.supabaseService.db
            .from('questions')
            .select('parent_id, version')
            .in('parent_id', allFamilyIds);


          filteredQuestions = (data as Question[]).filter((q: any) => {
            const familyId = q.parent_id || q.id;
            // Filter out if there is a version in newerVersions with parent_id = familyId and version > q.version
            const hasNewer = newerVersions?.some((nv: any) => nv.parent_id === familyId && nv.version > q.version);
            return !hasNewer;
          });
        }

        return filteredQuestions.map(q => this.sanitizeQuestionGlyphs(q));
      }
    } catch (err) {
      console.error('Error loading assistant submissions:', err);
    }
    return [];
  }

  async loadCategories() {
    let user = this.supabaseService.currentUser();
    if (!user) {
      try {
        const { data: { session } } = await this.supabaseService.auth.getSession();
        if (session?.user) {
          this.supabaseService.currentUser.set(session.user);
          user = session.user;
        }
      } catch (e) {
        console.warn('loadCategories: Failed to get session:', e);
      }
    }
    const role = this.supabaseService.currentUserRole();
    if (!user) return;

    let query = this.supabaseService.db
      .from('question_categories')
      .select('*, questions(count)')
      .is('questions.deleted_at', null)
      .order('sort_order', { ascending: true });

    // Best Practice: Assistant teachers only see their own or global categories to reduce clutter.
    // Teachers and admins see all categories to fully collaborate on peer reviews and submissions.
    if (role === 'assistant_teacher') {
      query = query.or(`created_by.eq.${user.id},is_global.eq.true`);
    }

    const { data, error } = await query;

    if (error) {
      console.error('Supabase Category Error:', error); // Log the detailed error
      this.showToast('Error loading categories: ' + error.message, 'error');
      return;
    }

    const catsWithCount = (data as any[]).map(c => ({
      ...c,
      question_count: c.questions?.[0]?.count || 0,
      depth: 0
    }));

    untracked(() => {
      this.categories.set(catsWithCount);
      const currentCatId = this.selectedCategoryId();
      if (currentCatId && !catsWithCount.some((c: any) => c.id === currentCatId)) {
        this.selectedCategoryId.set(null);
      }
    });
    this.loadMyCategoryCounts();
  }

  flatCategories = computed(() => {
    const all = this.categories();
    const idSet = new Set(all.map(c => c.id));
    const flat: Category[] = [];
    const visited = new Set<string>();

    const build = (parentId: string | null, depth: number) => {
      const children = all.filter(c => {
        if (visited.has(c.id)) return false;
        if (parentId === null) {
          // Include top-level categories AND any orphaned categories whose parent is missing
          return !c.parent_id || !idSet.has(c.parent_id);
        }
        return c.parent_id === parentId;
      });
      children.forEach(c => {
        visited.add(c.id);
        flat.push({ ...c, depth });
        build(c.id, depth + 1);
      });
    };

    build(null, 0);
    return flat;
  });

  getCategoryBranchIds(catId: string): Set<string> {
    const ids = new Set<string>([catId]);
    const all = this.categories();
    const collect = (parentId: string) => {
      for (const c of all) {
        if (c.parent_id === parentId && !ids.has(c.id)) {
          ids.add(c.id);
          collect(c.id);
        }
      }
    };
    collect(catId);
    return ids;
  }

  canManageCategory(cat: Category): boolean {
    const user = this.supabaseService.currentUser();
    const role = this.supabaseService.currentUserRole();
    if (!user) return false;
    if (role === 'admin' || role === 'super_admin') return true;
    return cat.created_by === user.id;
  }

  canSetGlobalCategory(): boolean {
    const role = this.supabaseService.currentUserRole();
    return role === 'admin' || role === 'super_admin' || role === 'teacher';
  }

  async toggleCategoryGlobal(cat: Category) {
    if (!this.canSetGlobalCategory()) return;
    const nextGlobal = !cat.is_global;
    const { data, error } = await this.supabaseService.db
      .from('question_categories')
      .update({ is_global: nextGlobal })
      .eq('id', cat.id)
      .select();

    if (error) {
      this.showToast('Failed to update global status: ' + error.message, 'error');
    } else if (!data || data.length === 0) {
      this.showToast('You do not have permission to change this category.', 'error');
    } else {
      this.showToast(nextGlobal ? 'Category set to Global' : 'Category set to Private', 'success');
      this.loadCategories();
    }
  }

  // Deduplicated latest-version questions for the currently active view (used for accurate category counts)
  activeViewLatestQuestions = computed(() => {
    const user = this.supabaseService.currentUser();
    const view = this.currentView();
    let list: Question[] = [];

    if (view === 'assigned') {
      list = this.assignedQuestions();
    } else if (view === 'assistant_submissions') {
      list = this.assistantSubmissions();
    } else if (view === 'archive') {
      list = this.allQuestions().filter(
        q => q.deleted_at !== null && (!user || q.created_by === user.id || q.metadata?.author_id === user.id)
      );
    } else {
      list = this.allQuestions().filter(
        q => q.deleted_at === null && (!user || q.created_by === user.id || q.metadata?.author_id === user.id)
      );
    }

    const familyMap = new Map<string, Question>();
    for (const q of list) {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    }
    return Array.from(familyMap.values());
  });

  activeViewTotalCount = computed(() => {
    return this.questionsBeforeCategoryFilter().length;
  });

  // Per-category counts computed directly from the exact active filtered question list
  // (rolled up into parent categories), guaranteeing the badge count always equals visible questions
  activeViewCategoryCounts = computed(() => {
    const directCounts = new Map<string, number>();
    for (const q of this.questionsBeforeCategoryFilter()) {
      if (q.category_id) {
        directCounts.set(q.category_id, (directCounts.get(q.category_id) || 0) + 1);
      }
    }

    const rolledUp = new Map<string, number>();
    for (const cat of this.categories()) {
      const branchIds = this.getCategoryBranchIds(cat.id);
      let total = 0;
      for (const id of branchIds) {
        total += directCounts.get(id) || 0;
      }
      rolledUp.set(cat.id, total);
    }
    return rolledUp;
  });

  // Searchable dropdown options for the redesigned Category Filter bar
  categoryFilterOptions = computed(() => {
    const counts = this.activeViewCategoryCounts();
    const items: Array<{ id: string | null; label: string; searchLabel: string; count: number; depth: number; isGlobal: boolean }> = [
      {
        id: null,
        label: 'All Categories',
        searchLabel: 'All Categories',
        count: this.activeViewTotalCount(),
        depth: 0,
        isGlobal: false
      }
    ];
    for (const cat of this.visibleCategories()) {
      const formatted = this.formatCategoryName(cat.name);
      items.push({
        id: cat.id,
        label: formatted,
        searchLabel: `${formatted} ${cat.is_global ? 'global' : ''}`,
        count: counts.get(cat.id) || 0,
        depth: cat.depth,
        isGlobal: !!cat.is_global
      });
    }
    return items;
  });

  // Single source of truth for categories aligned with the logged-in user's role & specialization:
  // - admin / super_admin: all categories
  // - teacher / assistant_teacher WITH specialization assigned: their assigned root categories (+ global/own sub-categories) and own categories
  // - teacher / assistant_teacher WITHOUT specialization: their own categories + Global categories
  // Never leaks another teacher's private (non-global) sub-categories under a global/assigned root.
  roleScopedCategories = computed(() => {
    const allCats = this.categories();
    const role = this.supabaseService.currentUserRole();
    if (role === 'admin' || role === 'super_admin') {
      return allCats;
    }

    const userId = this.supabaseService.currentUser()?.id;
    const specIds: string[] = this.supabaseService.currentUserProfile()?.specialization || [];
    const byId = new Map(allCats.map(c => [c.id, c]));

    const allowedIds = new Set<string>();
    const isOwnOrGlobal = (cat: Category | undefined): boolean =>
      !!cat && (!!cat.is_global || (!!userId && cat.created_by === userId));

    if (specIds.length > 0) {
      // Include every assigned specialization root and any global/own sub-categories under it
      for (const specId of specIds) {
        if (byId.has(specId)) allowedIds.add(specId);
        this.getCategoryBranchIds(specId).forEach(id => {
          if (id === specId || isOwnOrGlobal(byId.get(id))) {
            allowedIds.add(id);
          }
        });
      }
      // Also include any category created by this teacher and its own/global sub-categories
      if (userId) {
        for (const c of allCats) {
          if (c.created_by === userId) {
            this.getCategoryBranchIds(c.id).forEach(id => {
              if (id === c.id || isOwnOrGlobal(byId.get(id))) {
                allowedIds.add(id);
              }
            });
          }
        }
      }
    } else {
      // No specialization restriction: allow own categories and Global categories only
      // (never pull in another teacher's private sub-category under a global root)
      for (const c of allCats) {
        if (isOwnOrGlobal(c)) {
          allowedIds.add(c.id);
        }
      }
    }

    // Keep ancestors of any allowed category so the parent -> sub-category hierarchy stays intact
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

    return allCats.filter(c => withAncestors.has(c.id));
  });

  roleScopedFlatCategories = computed(() => {
    const allowedIds = new Set(this.roleScopedCategories().map(c => c.id));
    return this.flatCategories().filter(c => allowedIds.has(c.id));
  });

  // Role-aligned categories allowed as destinations when moving questions
  movableCategories = computed(() => this.roleScopedCategories());

  // Top-level categories for the "Move to category" picker (role-scoped, shows allowed sub-category count)
  moveParentCategoryOptions = computed(() => {
    const allowedCats = this.movableCategories();
    const idSet = new Set(allowedCats.map(c => c.id));
    const topLevel = allowedCats.filter(c => !c.parent_id || !idSet.has(c.parent_id));

    const countAllowedDescendants = (rootId: string): number => {
      const seen = new Set<string>([rootId]);
      const stack = [rootId];
      while (stack.length > 0) {
        const curr = stack.pop()!;
        for (const c of allowedCats) {
          if (c.parent_id === curr && !seen.has(c.id)) {
            seen.add(c.id);
            stack.push(c.id);
          }
        }
      }
      return Math.max(0, seen.size - 1);
    };

    return topLevel.map(cat => {
      const label = this.formatCategoryName(cat.name);
      return {
        id: cat.id,
        label,
        searchLabel: `${label} ${cat.is_global ? 'global' : ''}`,
        subCount: countAllowedDescendants(cat.id),
        isGlobal: !!cat.is_global
      };
    });
  });

  // Sub-categories under the chosen parent category in the "Move to category" picker (role-scoped)
  moveSubCategoryOptions = computed(() => {
    const parentId = this.bulkTargetParentCategoryId();
    if (!parentId) return [];

    const allowedCats = this.movableCategories();
    const byId = new Map(allowedCats.map(c => [c.id, c]));
    const flatSubs: Array<{
      id: string;
      label: string;
      searchLabel: string;
      depth: number;
      isGlobal: boolean;
    }> = [];
    const visited = new Set<string>([parentId]);

    const walk = (currParentId: string, depth: number, prefix: string[]) => {
      const children = allowedCats.filter(c => c.parent_id === currParentId && !visited.has(c.id));
      for (const child of children) {
        visited.add(child.id);
        const label = this.formatCategoryName(child.name);
        const pathParts = [...prefix, label];
        flatSubs.push({
          id: child.id,
          label,
          searchLabel: pathParts.join(' / '),
          depth,
          isGlobal: !!child.is_global
        });
        walk(child.id, depth + 1, pathParts);
      }
    };

    walk(parentId, 0, []);

    if (flatSubs.length === 0) return [];

    const parentCat = byId.get(parentId);
    const parentLabel = parentCat ? this.formatCategoryName(parentCat.name) : 'Parent';
    return [
      {
        id: '',
        label: `Parent only (${parentLabel})`,
        searchLabel: `Parent only ${parentLabel}`,
        depth: 0,
        isGlobal: false
      },
      ...flatSubs
    ];
  });

  onBulkMoveParentChange(parentId: string | null) {
    const id = parentId || '';
    this.bulkTargetParentCategoryId.set(id);
    this.bulkTargetSubCategoryId.set('');
    this.bulkTargetCategoryId.set(id);
  }

  onBulkMoveSubChange(subId: string | null) {
    const id = subId || '';
    this.bulkTargetSubCategoryId.set(id);
    this.bulkTargetCategoryId.set(id || this.bulkTargetParentCategoryId());
  }

  // Hierarchical options for the "Move to category..." bulk action dropdown (shows full parent > sub-category path)
  moveCategoryOptions = computed(() => {
    const allCats = this.categories();
    const byId = new Map(allCats.map(c => [c.id, c]));

    const getAncestorNames = (cat: { parent_id?: string | null }): string[] => {
      const parents: string[] = [];
      let currParentId = cat.parent_id;
      const seen = new Set<string>();
      while (currParentId && byId.has(currParentId) && !seen.has(currParentId)) {
        seen.add(currParentId);
        const parent = byId.get(currParentId)!;
        parents.unshift(this.formatCategoryName(parent.name));
        currParentId = parent.parent_id;
      }
      return parents;
    };

    return this.flatCategories().map(cat => {
      const label = this.formatCategoryName(cat.name);
      const parents = getAncestorNames(cat);
      const parentPath = parents.join(' / ');
      const fullPath = parentPath ? `${parentPath} / ${label}` : label;
      return {
        id: cat.id,
        label,
        parentPath,
        fullPath,
        searchLabel: `${fullPath} ${cat.is_global ? 'global' : ''}`,
        depth: cat.depth,
        isGlobal: !!cat.is_global
      };
    });
  });

  selectedCategoryPath = computed(() => {
    const selectedId = this.selectedCategoryId();
    if (!selectedId) return [];
    const byId = new Map(this.categories().map(c => [c.id, c]));
    const path: Category[] = [];
    const seen = new Set<string>();
    let curr = byId.get(selectedId);
    while (curr && !seen.has(curr.id)) {
      seen.add(curr.id);
      path.unshift(curr);
      curr = curr.parent_id ? byId.get(curr.parent_id) : undefined;
    }
    return path;
  });

  selectedCategoryChildren = computed(() => {
    const selectedId = this.selectedCategoryId();
    if (!selectedId) return [];
    const counts = this.activeViewCategoryCounts();
    const hideEmpty = this.hideEmptyCategories();
    const allowedIds = new Set(this.roleScopedCategories().map(c => c.id));
    return this.categories().filter(
      c =>
        c.parent_id === selectedId &&
        (allowedIds.has(c.id) || (counts.get(c.id) || 0) > 0) &&
        (!hideEmpty || (counts.get(c.id) || 0) > 0)
    );
  });

  // Default to true so teachers only see categories containing questions they actually hold
  hideEmptyCategories = signal<boolean>(
    typeof localStorage === 'undefined' || localStorage.getItem('teacher_hide_empty_categories_v2') !== 'false'
  );

  emptyCategoryCount = computed(() => {
    const counts = this.activeViewCategoryCounts();
    return this.roleScopedFlatCategories().filter(c => (counts.get(c.id) || 0) === 0).length;
  });

  visibleCategories = computed(() => {
    const counts = this.activeViewCategoryCounts();
    const selectedId = this.selectedCategoryId();
    const role = this.supabaseService.currentUserRole();

    let list: Category[];
    if (role === 'admin' || role === 'super_admin') {
      list = this.flatCategories();
    } else {
      const allowedIds = new Set(this.roleScopedCategories().map(c => c.id));
      // Show role/specialization-scoped categories PLUS any category where this user actually has questions in the active view
      list = this.flatCategories().filter(
        c => allowedIds.has(c.id) || (counts.get(c.id) || 0) > 0 || c.id === selectedId
      );
    }

    if (!this.hideEmptyCategories()) return list;
    return list.filter(c => (counts.get(c.id) || 0) > 0 || c.id === selectedId);
  });

  toggleHideEmptyCategories() {
    const newVal = !this.hideEmptyCategories();
    this.hideEmptyCategories.set(newVal);
    try {
      localStorage.setItem('teacher_hide_empty_categories_v2', String(newVal));
    } catch (e) {}
  }

  selectCategory(id: string | null) {
    this.selectedCategoryId.set(id);
    this.currentPage.set(1);
  }

  selectParentCategoryForNew(catId: string | null) {
    this.newCategoryParent = this.newCategoryParent === catId ? null : catId;
  }

  formatCategoryName(raw: string | null | undefined): string {
    if (!raw) return '';
    const minorWords = new Set([
      'a', 'an', 'the', 'and', 'but', 'or', 'nor', 'for', 'so', 'yet',
      'at', 'by', 'from', 'in', 'into', 'of', 'on', 'onto', 'per', 'to', 'up', 'via', 'with', 'as'
    ]);
    const words = raw.trim().replace(/\s+/g, ' ').split(' ');
    return words
      .map((word, idx) => {
        if (!word) return word;
        // Preserve ALL-CAPS acronyms (e.g. CADT, IDG, AI, SQL)
        if (/^[A-Z0-9]{2,}$/.test(word)) return word;
        const lower = word.toLowerCase();
        const isEdge = idx === 0 || idx === words.length - 1;
        if (!isEdge && minorWords.has(lower)) {
          return lower;
        }
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      })
      .join(' ');
  }

  async addCategory() {
    if (!this.newCategoryName.trim()) return;
    const user = this.supabaseService.currentUser();
    if (!user) return;
    const formattedName = this.formatCategoryName(this.newCategoryName);

    const { error } = await this.supabaseService.db
      .from('question_categories')
      .insert({
        name: formattedName,
        description: this.newCategoryDescription,
        parent_id: this.newCategoryParent,
        created_by: user.id,
        is_global: this.newCategoryIsGlobal && this.canSetGlobalCategory(),
        sort_order: this.categories().length
      });

    if (error) {
      this.showToast(error.message, 'error');
    } else {
      this.showToast('Category created', 'success');
      this.newCategoryName = '';
      this.newCategoryDescription = '';
      this.newCategoryParent = null;
      this.newCategoryIsGlobal = false;
      this.loadCategories();
    }
  }

  startEditCategory(cat: Category) {
    this.editingCategory.set({ ...cat });
  }

  updateEditingCategoryName(name: string) {
    const current = this.editingCategory();
    if (current) {
      this.editingCategory.set({ ...current, name });
    }
  }

  cancelEditCategory() {
    this.editingCategory.set(null);
  }

  async saveCategoryName() {
    const current = this.editingCategory();
    if (!current || !current.name.trim()) {
      this.cancelEditCategory();
      return;
    }

    const formattedName = this.formatCategoryName(current.name);
    const original = this.categories().find(c => c.id === current.id);
    if (original && original.name.trim() === formattedName) {
      this.cancelEditCategory();
      return;
    }

    const { data, error } = await this.supabaseService.db
      .from('question_categories')
      .update({ name: formattedName })
      .eq('id', current.id)
      .select();

    if (error) {
      this.showToast('Failed to rename category: ' + error.message, 'error');
    } else if (!data || data.length === 0) {
      this.showToast('Failed to rename category. You may not have permission.', 'error');
    } else {
      this.showToast('Category renamed successfully', 'success');
      this.loadCategories();
    }
    this.cancelEditCategory();
  }

  async initiateDeleteCategory(catId: string) {
    const cat = this.categories().find(c => c.id === catId);
    if (!cat) return;

    // Check if there are child categories
    const childCats = this.categories().filter(c => c.parent_id === cat.id);

    if (cat.question_count === 0 && childCats.length === 0) {
      if (confirm(`Are you sure you want to delete category "${cat.name}"?`)) {
        // Nullify any hidden questions (e.g., soft-deleted or drafts) to avoid foreign key violations
        await this.supabaseService.db
          .from('questions')
          .update({ category_id: null })
          .eq('category_id', cat.id);

        const { error } = await this.supabaseService.db
          .from('question_categories')
          .delete()
          .eq('id', cat.id);

        if (error) {
          this.showToast('Failed to delete category: ' + error.message, 'error');
        } else {
          this.showToast('Category deleted successfully', 'success');
          this.loadCategories();
        }
      }
    } else {
      // Not empty, show the move & delete dialog
      this.deleteMoveToCategoryId.set(null);
      this.categoryToDelete.set(cat);
    }
  }

  cancelDeleteCategory() {
    this.categoryToDelete.set(null);
  }

  async confirmDeleteCategory() {
    const cat = this.categoryToDelete();
    if (!cat) return;

    if (this.deleteMoveToCategoryId()) {
      // Move all questions in this category (including active and soft-deleted ones)
      const { error: moveError } = await this.supabaseService.db
        .from('questions')
        .update({ category_id: this.deleteMoveToCategoryId() })
        .eq('category_id', cat.id);
      
      if (moveError) {
        console.error('Move Questions Error:', moveError);
        this.showToast('Failed to move questions: ' + moveError.message, 'error');
        return;
      }
    } else {
      // Fallback: nullify category_id of lingering questions
      await this.supabaseService.db
        .from('questions')
        .update({ category_id: null })
        .eq('category_id', cat.id);
    }

    // Re-parent any child categories before deleting this category so they don't become orphaned or trigger FK errors
    const fallbackParentId = this.deleteMoveToCategoryId() || cat.parent_id || null;
    await this.supabaseService.db
      .from('question_categories')
      .update({ parent_id: fallbackParentId })
      .eq('parent_id', cat.id);

    const { error } = await this.supabaseService.db
      .from('question_categories')
      .delete()
      .eq('id', cat.id);

    if (error) {
      this.showToast('Failed to delete category: ' + error.message, 'error');
    } else {
      this.showToast('Category deleted successfully', 'success');
      if (this.selectedCategoryId() === cat.id) {
        this.selectedCategoryId.set(null);
      }
      this.categoryToDelete.set(null);
      await this.loadCategories();
      await this.loadMyQuestions();
    }
  }

  async duplicateQuestion(question: Question) {
    this.loading.set(true);
    try {
      const user = this.supabaseService.currentUser();
      if (!user) {
        this.showToast('You must be logged in to duplicate questions', 'error');
        this.loading.set(false);
        return;
      }

      // 1. Prepare duplicated question data
      const newQuestionData = {
        name: `${question.name || 'Question'} (Copy)`,
        question_text: question.question_text,
        general_feedback: question.general_feedback,
        qtype: question.qtype,
        version: 1,
        status: 'draft',
        parent_id: null,
        created_by: user.id,
        category_id: question.category_id,
        penalty: question.penalty,
        default_grade: question.default_grade,
        metadata: {
          ...(question.metadata || {}),
          author_id: user.id,
          author_name: user.user_metadata?.['full_name'] || user.email?.split('@')[0] || 'Teacher',
          author_email: user.email,
          comments: [],
          paid_at: null,
          assigned_to_id: null,
          assigned_to_name: null,
          assigned_reviewers: []
        }
      };

      // 2. Insert the new question
      const { data: newQ, error: qError } = await this.supabaseService.db
        .from('questions')
        .insert(newQuestionData)
        .select()
        .single();

      if (qError) throw qError;

      // 3. Duplicate answers if any exist
      if (question.answers && question.answers.length > 0) {
        const answersToInsert = question.answers.map(ans => ({
          question_id: newQ.id,
          answer_text: ans.answer_text,
          fraction: ans.fraction,
          feedback: ans.feedback,
          x: ans.x,
          y: ans.y
        }));

        const { error: ansError } = await this.supabaseService.db
          .from('answers')
          .insert(answersToInsert);

        if (ansError) throw ansError;
      }

      // 4. Duplicate tags if they exist
      const tags = question.metadata?.tags || [];
      if (tags.length > 0) {
        await this.supabaseService.syncQuestionTags(newQ.id, tags);
      }

      this.showToast('Question duplicated successfully. Opening editor...', 'success');
      
      // Set dashboard view states so returning displays the copy correctly
      this.currentView.set('my');
      this.currentPage.set(1);
      this.filterStatus.set('');
      
      // Navigate straight to the edit page
      this.router.navigate(['/teacher/edit-question', newQ.id]);
    } catch (err: any) {
      console.error('Duplication Error:', err);
      this.showToast('Failed to duplicate question: ' + err.message, 'error');
    } finally {
      this.loading.set(false);
    }
  }

  async deleteQuestion(id: string, name?: string) {
    if (!confirm(`Are you sure you want to delete "${name || 'this question'}"?`)) return;

    // Check current status before attempting delete
    const { data: qData } = await this.supabaseService.db
      .from('questions')
      .select('status, created_by')
      .eq('id', id)
      .maybeSingle();

    const currentUser = this.supabaseService.currentUser();

    // Block: question is not owned by this user at all
    if (qData && qData.created_by !== currentUser?.id) {
      this.showToast(
        'Cannot delete this question',
        'error',
        'This question was created by another user. You can only delete questions you created yourself.'
      );
      return;
    }

    // If the question is in pending_teacher_review, we must recall it first (reset to draft)
    // so that RLS allows the creator to update/delete it.
    if (qData?.status === 'pending_teacher_review') {
      const { data: recallData, error: recallErr } = await this.supabaseService.db
        .from('questions')
        .update({ status: 'draft' })
        .eq('id', id)
        .select();

      if (recallErr || !recallData || recallData.length === 0) {
        this.showToast(
          'Cannot delete: question is under review',
          'error',
          'This question has been submitted for teacher review and could not be recalled. Ask your teacher to return it to draft, or wait for the review to complete.'
        );
        return;
      }
      // Retract notifications
      await this.notificationService.retractReviewNotifications(id);
    }

    const { data: uData, error } = await this.supabaseService.db
      .from('questions')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id)
      .select();

    if (error) {
      this.showToast('Delete failed', 'error', error.message);
    } else if (!uData || uData.length === 0) {
      this.showToast(
        'Delete failed',
        'error',
        'The system could not delete this question. It may be in a status that prevents deletion (e.g. approved or under admin review).'
      );
    } else {
      this.showToast('Question moved to trash', 'success');
      this.loadMyQuestions();
      this.loadCategories();
    }
  }

  async restoreQuestion(id: string, name?: string) {
    if (!confirm(`Are you sure you want to restore "${name || 'this question'}"?`)) return;

    const { data: uData, error } = await this.supabaseService.db
      .from('questions')
      .update({ deleted_at: null })
      .eq('id', id)
      .select();

    if (error) {
      this.showToast(error.message, 'error');
    } else if (!uData || uData.length === 0) {
      this.showToast('Restore failed. You may not have permission to restore this question.', 'error');
    } else {
      this.showToast('Question restored successfully', 'success');
      this.loadMyQuestions();
      this.loadCategories();
    }
  }

  async purgeQuestion(questionOrId: Question | string, name?: string) {
    let id: string;
    let displayName: string;
    let parentId: string | null = null;

    if (typeof questionOrId === 'string') {
      id = questionOrId;
      displayName = name || 'this question';
      
      // Fetch the question to get its parent_id
      const { data: qData } = await this.supabaseService.db
        .from('questions')
        .select('id, parent_id, name')
        .eq('id', id)
        .maybeSingle();
      
      if (qData) {
        parentId = qData.parent_id;
        displayName = qData.name || displayName;
      }
    } else {
      id = questionOrId.id;
      displayName = questionOrId.name;
      parentId = questionOrId.parent_id;
    }

    if (!confirm(`Are you sure you want to PERMANENTLY delete "${displayName}" and all its versions? This action cannot be undone.`)) return;

    const familyId = parentId || id;

    // Fetch all versions in this family from the database to delete them in correct order
    const { data: familyVersions, error: fetchErr } = await this.supabaseService.db
      .from('questions')
      .select('id, parent_id, version, status, created_by')
      .or(`parent_id.eq.${familyId},id.eq.${familyId}`);

    if (fetchErr) {
      this.showToast(`Failed to fetch question versions: ${fetchErr.message}`, 'error');
      return;
    }

    if (!familyVersions || familyVersions.length === 0) {
      // If none found in DB, just try to delete the ID itself in case of RLS view restrictions
      const { error: delErr } = await this.supabaseService.db
        .from('questions')
        .delete()
        .eq('id', id);
      if (delErr) {
        this.showToast(delErr.message, 'error');
      } else {
        this.showToast('Question permanently deleted', 'success');
        this.loadMyQuestions();
        this.loadCategories();
      }
      return;
    }

    // Recall any versions in pending_teacher_review owned by the current user
    // (RLS blocks DELETE on submitted questions — must reset to draft first)
    const currentUser = this.supabaseService.currentUser();
    for (const ver of familyVersions) {
      if (ver.status === 'pending_teacher_review' && ver.created_by === currentUser?.id) {
        await this.supabaseService.db
          .from('questions')
          .update({ status: 'draft' })
          .eq('id', ver.id);
        await this.notificationService.retractReviewNotifications(ver.id);
      }
    }

    // Sort descending by version (highest version first, parent version v1 last)
    const sortedVersions = [...familyVersions].sort((a, b) => b.version - a.version);

    let succeededCount = 0;
    let skippedCount = 0;
    let failedErrors: string[] = [];

    for (const ver of sortedVersions) {
      // Skip versions not owned by the current user — they belong to a reviewer who branched
      if (ver.created_by !== currentUser?.id) {
        skippedCount++;
        continue;
      }

      // 1. Delete associated answers
      await this.supabaseService.db
        .from('answers')
        .delete()
        .eq('question_id', ver.id);

      // 2. Delete associated assignments
      await this.supabaseService.db
        .from('assignments')
        .delete()
        .eq('question_id', ver.id);

      // 3. Delete notifications
      await this.supabaseService.db
        .from('notifications')
        .delete()
        .eq('metadata->>question_id', ver.id);

      // 4. Delete the question version itself
      const { data, error: delErr } = await this.supabaseService.db
        .from('questions')
        .delete()
        .eq('id', ver.id)
        .select();

      if (delErr) {
        failedErrors.push(`v${ver.version}: ${delErr.message}`);
      } else if (data && data.length > 0) {
        succeededCount++;
      } else {
        failedErrors.push(`v${ver.version}: No permission to delete this version.`);
      }
    }

    if (failedErrors.length > 0) {
      if (succeededCount > 0) {
        this.showToast(
          `Partially deleted (${succeededCount} of ${succeededCount + failedErrors.length} versions)`,
          'info',
          'Some versions were reviewed by another teacher and cannot be removed. Your original version has been deleted.'
        );
      } else {
        this.showToast(
          'Cannot permanently delete this question',
          'error',
          failedErrors[0] + ' The question may have been reviewed and a new version created by someone else. Try moving it to trash instead.'
        );
      }
    } else if (succeededCount === 0 && skippedCount > 0) {
      this.showToast(
        'Cannot delete: not your question',
        'error',
        'All versions of this question are owned by another user (e.g. a teacher who reviewed it). You do not have permission to permanently delete them.'
      );
    } else {
      this.showToast('Question permanently deleted', 'success');
    }

    this.loadMyQuestions();
    this.loadCategories();
  }

  async withdrawFromReview(q: Question) {
    const { data: uData, error } = await this.supabaseService.db
      .from('questions')
      .update({ status: 'draft' })
      .eq('id', q.id)
      .select();

    if (error) {
      this.showToast(error.message, 'error');
    } else if (!uData || uData.length === 0) {
      this.showToast('Withdraw failed. You may not have permission to modify this question.', 'error');
    } else {
      q.status = 'draft';
      this.showToast('Withdrawn to Draft — you can now edit and resubmit.', 'success');

      // Keep the withdrawn question visible right on screen instead of letting it disappear under the old status filter
      sessionStorage.setItem('last_edited_question_id', q.id);
      if (this.currentView() !== 'my') {
        this.currentView.set('my');
      }
      if (
        this.filterStatus() === 'pending_review' ||
        this.filterStatus() === 'pending_teacher_review' ||
        this.filterStatus() === 'assigned'
      ) {
        this.filterStatus.set('draft');
      }

      // Retract/Delete the active review notifications from database
      await this.notificationService.retractReviewNotifications(q.id);

      await this.loadMyQuestions();
      this.loadAssignedQuestions();
      this.loadAssistantSubmissions();
    }
  }

  async updateQuestionName(q: Question, newName: string) {
    if (!newName.trim() || newName === q.name) {
      q.isEditingName = false;
      return;
    }

    const { data: uData, error } = await this.supabaseService.db
      .from('questions')
      .update({ name: newName.trim() })
      .eq('id', q.id)
      .select();

    if (error) {
      this.showToast(error.message, 'error');
    } else if (!uData || uData.length === 0) {
      this.showToast('Name update failed. You may not have permission to modify this question.', 'error');
    } else {
      q.name = newName.trim();
      this.showToast('Name updated', 'success');
    }
    q.isEditingName = false;
  }

  // Undo history stack for spell correction
  spellUndoHistory: string[] = [];

  canEditQuestion(q: Question | null | undefined): boolean {
    if (!q) return false;
    const role = this.supabaseService.currentUserRole();
    const user = this.supabaseService.currentUser();
    const status = q.status;

    // Approved (Ready) questions are always frozen; use Draft v+1 workflow
    if (status === 'approved') return false;

    // Admins & Super Admins can edit any non-approved question
    if (role === 'admin' || role === 'super_admin') return true;

    // Once in Admin Review or Pre-Testing Pool, only Admin can edit
    if (status === 'pending_review' || status === 'testing' || status === 'assigned') {
      return false;
    }

    const isAuthor = !!user && this.isMyAuthoredQuestion(q, user);

    // During Teacher Review: author is locked (must Withdraw to edit), Senior Teacher reviewer can edit TA submissions
    if (status === 'pending_teacher_review') {
      return role === 'teacher' && !isAuthor;
    }

    // Draft / Rejected / Changes Requested: editable by author
    if (status === 'draft' || status === 'rejected' || status === 'changes_requested') {
      return isAuthor;
    }

    return false;
  }

  openActionMenuQuestionId = signal<string | null>(null);

  toggleQuestionActionMenu(questionId: string, event: MouseEvent) {
    event.stopPropagation();
    this.openActionMenuQuestionId.set(this.openActionMenuQuestionId() === questionId ? null : questionId);
  }

  canSubmitToReview(q: Question | null | undefined): boolean {
    if (!q) return false;
    const role = this.supabaseService.currentUserRole();
    const user = this.supabaseService.currentUser();
    const isAuthor = !!user && this.isMyAuthoredQuestion(q, user);

    if (q.status === 'draft' || q.status === 'rejected' || q.status === 'changes_requested') {
      return isAuthor || role === 'admin' || role === 'super_admin';
    }
    if (q.status === 'pending_teacher_review') {
      return (role === 'teacher' && !isAuthor) || role === 'admin' || role === 'super_admin';
    }
    return false;
  }

  getSubmitTargetStatus(q: Question): 'pending_review' | 'pending_teacher_review' {
    const role = this.supabaseService.currentUserRole();
    if (role === 'assistant_teacher' && (q.status === 'draft' || q.status === 'rejected' || q.status === 'changes_requested')) {
      return 'pending_teacher_review';
    }
    return 'pending_review';
  }

  getSubmitButtonLabel(q: Question): string {
    if (q.status === 'pending_teacher_review') {
      return 'Approve & Submit to Admin';
    }
    if (this.supabaseService.currentUserRole() === 'assistant_teacher') {
      return 'Submit to Teacher Review';
    }
    return 'Submit to Admin Review';
  }

  canWithdrawQuestion(q: Question | null | undefined): boolean {
    if (!q) return false;
    const user = this.supabaseService.currentUser();
    if (!user) return false;
    const isAuthor = this.isMyAuthoredQuestion(q, user);
    return isAuthor && (q.status === 'pending_review' || q.status === 'pending_teacher_review' || q.status === 'assigned');
  }

  getEditLockMessage(q: Question | null | undefined): string {
    if (!q) return '';
    if (q.status === 'pending_review') return 'Locked in Admin Review — click Withdraw to return to Draft and edit';
    if (q.status === 'pending_teacher_review') return 'Locked in Teacher Review — click Withdraw to return to Draft and edit';
    if (q.status === 'testing') {
      return environment.features.testPool
        ? 'Locked in Pre-Testing Pool (Admin calibration)'
        : 'Locked for Admin review';
    }
    if (q.status === 'approved') return 'Frozen (Ready) — use QA Review to create Draft v+1';
    return 'Read-only';
  }

  startEditingText(q: Question) {
    if (!this.canEditQuestion(q)) return;
    // Auto-save any open choice edit before switching to question text edit
    const openChoiceId = this.editingChoiceId();
    if (openChoiceId && !this.savingInline()) {
      const match = this.findQuestionAndChoiceById(openChoiceId);
      if (match) {
        this.autoSaveOrCloseChoiceText(match.ans, match.question);
      } else {
        this.editingChoiceId.set(null);
      }
    }

    this.editingTextQuestionId.set(q.id);
    let text = q.question_text || '';
    if (text.toLowerCase().startsWith('<p>') && text.toLowerCase().endsWith('</p>')) {
      text = text.substring(3, text.length - 4);
    }
    this.editingTextValue = normalizeSpecialGlyphs(text);
    this.spellUndoHistory = [];
    if (this.spellCheckActive()) {
      this.runInlineSpellCheck();
    }

    // Immediately focus textarea so user can type right away without clicking a second time
    setTimeout(() => {
      const ta = document.querySelector('.question-edit-box textarea.inline-edit-textarea') as HTMLTextAreaElement | null;
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      }
    }, 0);
  }

  toggleInlineSpellCheck() {
    const next = !this.spellCheckActive();
    this.spellCheckActive.set(next);
    if (next) {
      this.runInlineSpellCheck();
    } else {
      this.activeSpellSuggestion.set(null);
    }
  }

  private inlineSpellDebounceTimer: any = null;
  onEditingTextChange(val: string) {
    this.editingTextValue = normalizeSpecialGlyphs(val);
    if (this.activeSpellSuggestion()) {
      this.activeSpellSuggestion.set(null);
    }
    if (this.spellCheckActive()) {
      clearTimeout(this.inlineSpellDebounceTimer);
      this.inlineSpellDebounceTimer = setTimeout(() => {
        this.runInlineSpellCheck();
      }, 250);
    }
  }

  runInlineSpellCheck() {
    const report = this.spellCheckService.checkText(this.editingTextValue);
    this.spellCheckReport.set(report);
  }

  onSpellWordAction(token: SpellCheckToken, event: MouseEvent) {
    if (token.isValid || !token.isKhmer) return;
    event.preventDefault();
    event.stopPropagation();

    const target = event.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const container = (target.closest('.question-edit-box') || target.closest('.flex.flex-col.gap-2.mt-1.relative') || target.parentElement) as HTMLElement;
    const containerRect = container ? container.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const suggestions = this.spellCheckService.getSuggestions(token.text);
    const popupWidth = 350;
    
    // Position on the right side so it never covers chips or text
    const x = Math.max(16, containerRect.width - popupWidth - 16);
    let y = rect.bottom - containerRect.top + 6;
    const spaceBelow = window.innerHeight - rect.bottom;
    if (spaceBelow < 280 && rect.top > 300) {
      y = Math.max(0, rect.top - containerRect.top - 250);
    }

    this.activeSpellSuggestion.set({
      token,
      x,
      y,
      suggestions
    });
  }

  isQuestionActive(question: Question): boolean {
    if (this.editingTextQuestionId() === question.id) return true;
    const choiceId = this.editingChoiceId();
    if (choiceId && question.answers && question.answers.some((a: any) => a.id === choiceId)) {
      return true;
    }
    return false;
  }

  getEditingQuestion(): Question | undefined {
    const id = this.editingTextQuestionId();
    if (!id) return undefined;
    return this.allQuestions().find(item => item.id === id) ||
           this.myQuestions().find(item => item.id === id) ||
           this.assignedQuestions().find(item => item.id === id) ||
           this.assistantSubmissions().find(item => item.id === id);
  }

  getEditingChoiceQuestion(): Question | undefined {
    const choiceId = this.editingChoiceId();
    if (!choiceId) return undefined;
    const findIn = (list: Question[]) => list.find(q => q.answers?.some((a: any) => a.id === choiceId));
    return findIn(this.allQuestions()) || findIn(this.myQuestions()) || findIn(this.assignedQuestions()) || findIn(this.assistantSubmissions());
  }

  getEditingChoiceAnswer(q?: Question): any {
    const choiceId = this.editingChoiceId();
    if (!choiceId || !q || !q.answers) return undefined;
    return q.answers.find((a: any) => a.id === choiceId);
  }

  private autoSaveChoiceDebounceTimer: any = null;
  private autoSaveQuestionDebounceTimer: any = null;

  autoSaveQuestionInMemory(q: Question) {
    if (!this.editingTextValue.trim()) return;
    let finalValue = normalizeSpecialGlyphs(this.editingTextValue.trim());
    const original = q.question_text || '';
    if (original.toLowerCase().startsWith('<p>') && original.toLowerCase().endsWith('</p>')) {
      finalValue = `<p>${finalValue}</p>`;
    }
    q.question_text = finalValue;
    this.invalidateQuestionSpellCache(q.id);

    clearTimeout(this.autoSaveQuestionDebounceTimer);
    this.autoSaveQuestionDebounceTimer = setTimeout(async () => {
      try {
        await this.persistQuestionText(q, finalValue);
      } catch (err) {
        console.error('Failed to auto-save question:', err);
      }
    }, 400);
  }

  async persistQuestionText(q: Question, finalValue: string): Promise<boolean> {
    try {
      // 1. Try direct update first with .select() to verify actual rows affected
      const { data: updData, error: updError } = await this.supabaseService.db
        .from('questions')
        .update({ question_text: finalValue, updated_at: new Date().toISOString() })
        .eq('id', q.id)
        .select();

      if (!updError && updData && updData.length > 0) {
        return true;
      }

      // 2. If direct update returned 0 rows (Supabase RLS UPDATE policy restriction for non-owned questions),
      // seamlessly branch into a new version owned by the current teacher!
      let user = this.supabaseService.currentUser();
      if (!user) {
        try {
          const { data: { session } } = await this.supabaseService.auth.getSession();
          if (session?.user) {
            this.supabaseService.currentUser.set(session.user);
            user = session.user;
          }
        } catch (e) {
          console.warn('persistQuestionText: Failed to resolve session:', e);
        }
      }
      if (!user) {
        console.error('persistQuestionText: No authenticated user found');
        return false;
      }

      if (!updError && (!updData || updData.length === 0)) {
        console.warn('Direct update returned 0 rows (RLS restriction). Branching question into new version...');
        const parentId = q.parent_id || q.id;

        const { data: latestRecords } = await this.supabaseService.db
          .from('questions')
          .select('version')
          .or(`id.eq.${parentId},parent_id.eq.${parentId}`)
          .order('version', { ascending: false })
          .limit(1);

        const nextVersion = (latestRecords?.[0]?.version || q.version || 1) + 1;

        const { data: newQ, error: insError } = await this.supabaseService.db
          .from('questions')
          .insert({
            name: q.name,
            question_text: finalValue,
            general_feedback: q.general_feedback,
            default_grade: q.default_grade || 1,
            penalty: q.penalty ?? 0.3333333,
            qtype: q.qtype,
            category_id: q.category_id || null,
            status: q.status || 'draft',
            version: nextVersion,
            parent_id: parentId,
            created_by: user.id,
            metadata: {
              ...(q.metadata || {}),
              author_id: user.id,
              author_name: this.supabaseService.currentUserName,
              modified_by: this.supabaseService.currentUserName,
              modified_at: new Date().toISOString()
            }
          })
          .select()
          .single();

        if (insError || !newQ) {
          console.error('Failed to create new version of question:', insError);
          return false;
        }

        // Copy answers to new question version
        if (q.answers && q.answers.length > 0) {
          const answersToInsert = q.answers.map((a: any) => ({
            question_id: newQ.id,
            answer_text: a.answer_text,
            fraction: a.fraction ?? 0,
            feedback: a.feedback ?? '',
            x: a.x ?? 50,
            y: a.y ?? 50
          }));
          await this.supabaseService.db.from('answers').insert(answersToInsert);
        }

        const oldId = q.id;
        q.id = newQ.id;
        q.version = nextVersion;
        q.parent_id = parentId;
        q.created_by = user.id;

        const updater = (list: Question[]) => list.map(item => item.id === oldId ? { 
          ...item, 
          id: newQ.id, 
          version: nextVersion, 
          question_text: finalValue, 
          created_by: user.id, 
          parent_id: parentId 
        } : item);
        this.allQuestions.set(updater(this.allQuestions()));
        this.myQuestions.set(updater(this.myQuestions()));
        this.assignedQuestions.set(updater(this.assignedQuestions()));
        this.assistantSubmissions.set(updater(this.assistantSubmissions()));

        return true;
      }

      return false;
    } catch (err) {
      console.error('Error persisting question text:', err);
      return false;
    }
  }

  async persistChoiceText(ans: any, finalValue: string, q?: Question): Promise<boolean> {
    try {
      const targetQuestionId = ans.question_id || q?.id;
      // 1. Try direct update first with .select() to verify rows actually modified
      const { data: updData, error: updError } = await this.supabaseService.db
        .from('answers')
        .update({ answer_text: finalValue })
        .eq('id', ans.id)
        .select();

      if (!updError && updData && updData.length > 0) {
        return true;
      }

      // 2. If update returned 0 rows (Supabase RLS UPDATE policy restriction on answers),
      // seamlessly fallback to delete + insert (which is 100% permitted by RLS)
      await this.supabaseService.db.from('answers').delete().eq('id', ans.id);
      const { data: insData, error: insError } = await this.supabaseService.db.from('answers').insert({
        id: ans.id,
        question_id: targetQuestionId,
        answer_text: finalValue,
        fraction: ans.fraction ?? 0,
        feedback: ans.feedback ?? null,
        ...(ans.x !== undefined ? { x: ans.x } : {}),
        ...(ans.y !== undefined ? { y: ans.y } : {})
      }).select();

      if (insError) {
        console.error('Failed to persist choice via fallback insert:', insError);
        return false;
      }
      return !!(insData && insData.length > 0);
    } catch (err) {
      console.error('Error persisting choice text:', err);
      return false;
    }
  }

  autoSaveChoiceInMemory(ans: any, q: Question) {
    if (!this.editingChoiceText.trim()) return;
    let finalValue = normalizeSpecialGlyphs(this.editingChoiceText.trim());
    const original = ans.answer_text || '';
    if (original.toLowerCase().startsWith('<p>') && original.toLowerCase().endsWith('</p>')) {
      finalValue = `<p>${finalValue}</p>`;
    }
    ans.answer_text = finalValue;
    this.invalidateQuestionSpellCache(q.id);

    clearTimeout(this.autoSaveChoiceDebounceTimer);
    this.autoSaveChoiceDebounceTimer = setTimeout(async () => {
      await this.persistChoiceText(ans, finalValue, q);
    }, 400);
  }

  async applySpellSuggestion(token: SpellCheckToken, suggestion: string, q?: Question, ans?: any) {
    const active = this.activeSpellSuggestion();
    if (active && active.isChoice) {
      await this.applyChoiceSpellSuggestion(token, suggestion, ans, q);
      return;
    }
    const current = this.editingTextValue || '';
    this.spellUndoHistory.push(current);

    // Robust word replacement: verify token bounds match token text, otherwise locate accurately
    let replaced = current;
    if (current.substring(token.startIndex, token.endIndex) === token.text) {
      replaced = current.substring(0, token.startIndex) + suggestion + current.substring(token.endIndex);
    } else {
      const idx = current.indexOf(token.text);
      if (idx !== -1) {
        replaced = current.substring(0, idx) + suggestion + current.substring(idx + token.text.length);
      } else {
        replaced = current.replace(token.text, suggestion);
      }
    }

    this.editingTextValue = replaced;
    this.activeSpellSuggestion.set(null);
    this.invalidateQuestionSpellCache(this.editingTextQuestionId() || undefined);
    this.runInlineSpellCheck();

    // Instant optimistic update with background persistence
    const targetQ = q || this.getEditingQuestion();
    if (targetQ) {
      this.autoSaveQuestionInMemory(targetQ);
      let finalVal = normalizeSpecialGlyphs(this.editingTextValue.trim());
      const orig = targetQ.question_text || '';
      if (orig.toLowerCase().startsWith('<p>') && orig.toLowerCase().endsWith('</p>')) {
        finalVal = `<p>${finalVal}</p>`;
      }
      targetQ.question_text = finalVal;
      await this.persistQuestionText(targetQ, finalVal);
    }
  }

  undoSpellCorrection() {
    if (this.spellUndoHistory.length > 0) {
      this.editingTextValue = this.spellUndoHistory.pop()!;
      this.activeSpellSuggestion.set(null);
      this.runInlineSpellCheck();
      this.showToast('បានត្រឡប់ពាក្យដើមវិញ (Undone)', 'info');
    }
  }

  addWordToDictionary(token: SpellCheckToken) {
    this.spellCheckService.addToCustomDictionary(token.text);
    this.activeSpellSuggestion.set(null);
    this.runInlineSpellCheck();
    if (this.editingChoiceId()) {
      this.runChoiceSpellCheck();
    }
    this.invalidateQuestionSpellCache();
    this.showToast(`បានបន្ថែម «${token.text}» ទៅក្នុងវចនានុក្រម`, 'success');
  }

  ignoreSpellWord(token: SpellCheckToken) {
    this.spellCheckService.ignoreWord(token.text);
    this.activeSpellSuggestion.set(null);
    this.runInlineSpellCheck();
    if (this.editingChoiceId()) {
      this.runChoiceSpellCheck();
    }
    this.invalidateQuestionSpellCache();
    this.showToast(`បានរំលងពាក្យ «${token.text}» (Ignored)`, 'info');
  }

  ngOnDestroy() {
    this.dictReplacementSub?.unsubscribe();
  }

  async applyReplacementFromDict(typo: string, replacement: string) {
    if (!replacement) return;
    const cleanTypo = typo?.trim() || '';
    const cleanRepl = replacement.trim();

    // 1. If active spell suggestion matches or is open
    const active = this.activeSpellSuggestion();
    if (active && (!cleanTypo || active.token.text === cleanTypo)) {
      if (active.isChoice) {
        await this.applyChoiceSpellSuggestion(active.token, cleanRepl);
      } else {
        await this.applySpellSuggestion(active.token, cleanRepl);
      }
      this.focusActiveTextarea();
      this.showToast(`✨ បានកែតម្រូវ «${active.token.text}» ➔ «${cleanRepl}» ដោយជោគជ័យ!`, 'success');
      return;
    }

    // 2. If editing question text inline
    if (this.editingTextQuestionId()) {
      const current = this.editingTextValue || '';
      if (cleanTypo && current.includes(cleanTypo)) {
        this.spellUndoHistory.push(current);
        this.editingTextValue = current.split(cleanTypo).join(cleanRepl);
        this.activeSpellSuggestion.set(null);
        this.invalidateQuestionSpellCache(this.editingTextQuestionId() || undefined);
        this.runInlineSpellCheck();

        const targetQ = this.getEditingQuestion();
        if (targetQ) {
          this.autoSaveQuestionInMemory(targetQ);
          let finalVal = normalizeSpecialGlyphs(this.editingTextValue.trim());
          const orig = targetQ.question_text || '';
          if (orig.toLowerCase().startsWith('<p>') && orig.toLowerCase().endsWith('</p>')) {
            finalVal = `<p>${finalVal}</p>`;
          }
          targetQ.question_text = finalVal;
          await this.persistQuestionText(targetQ, finalVal);
        }
        this.focusActiveTextarea();
        this.showToast(`✨ បានកែតម្រូវ «${cleanTypo}» ➔ «${cleanRepl}» ដោយជោគជ័យ!`, 'success');
        return;
      }
    }

    // 3. If editing choice text inline
    if (this.editingChoiceId()) {
      const current = this.editingChoiceText || '';
      if (cleanTypo && current.includes(cleanTypo)) {
        this.spellUndoHistory.push(current);
        this.editingChoiceText = current.split(cleanTypo).join(cleanRepl);
        this.activeSpellSuggestion.set(null);
        this.runChoiceSpellCheck();

        const targetQ = this.getEditingChoiceQuestion();
        const targetAns = this.getEditingChoiceAnswer(targetQ);
        if (targetAns) {
          let finalVal = normalizeSpecialGlyphs(this.editingChoiceText.trim());
          const orig = targetAns.answer_text || '';
          if (orig.toLowerCase().startsWith('<p>') && orig.toLowerCase().endsWith('</p>')) {
            finalVal = `<p>${finalVal}</p>`;
          }
          targetAns.answer_text = finalVal;
          if (targetQ) {
            this.autoSaveChoiceInMemory(targetAns, targetQ);
            this.invalidateQuestionSpellCache(targetQ.id);
            await this.persistChoiceText(targetAns, finalVal, targetQ);
          }
        }
        this.focusActiveTextarea();
        this.showToast(`✨ បានកែតម្រូវ «${cleanTypo}» ➔ «${cleanRepl}» ដោយជោគជ័យ!`, 'success');
        return;
      }
    }

    // 4. If selected question exists and contains typo
    const selQ = this.selectedQuestion();
    if (selQ && cleanTypo && (selQ.question_text || '').includes(cleanTypo)) {
      const orig = selQ.question_text || '';
      const updated = orig.split(cleanTypo).join(cleanRepl);
      selQ.question_text = updated;
      await this.persistQuestionText(selQ, updated);
      this.showToast(`✨ បានកែតម្រូវ «${cleanTypo}» ➔ «${cleanRepl}» ដោយជោគជ័យ!`, 'success');
      return;
    }
  }

  private focusActiveTextarea() {
    setTimeout(() => {
      const textarea = this.lastActiveTextarea
        || (document.querySelector('.inline-edit-textarea') as HTMLTextAreaElement)
        || (document.querySelector('.inline-edit-choice-textarea') as HTMLTextAreaElement);
      if (textarea) {
        try {
          textarea.focus();
        } catch (e) {}
      }
    }, 60);
  }

    onEditorClick(event: MouseEvent) {
    if (event.detail >= 2) return;
    if (!this.spellCheckActive()) return;
    const textarea = event.target as HTMLTextAreaElement;
    this.lastActiveTextarea = textarea;
    setTimeout(() => {
      const pos = textarea.selectionStart;
      this.lastTextareaCaretPos = pos ?? null;
      const token = this.spellCheckReport()?.tokens.find(
        t => !t.isValid && t.isKhmer && (
          (pos >= t.startIndex && pos <= t.endIndex) ||
          (pos === t.startIndex - 1 && pos >= 0)
        )
      );

      if (token && this.dismissedSpellWord === token.text) {
        return;
      }

      if (!token || (this.dismissedSpellWord && token.text !== this.dismissedSpellWord)) {
        this.dismissedSpellWord = null;
      }

      if (token) {
        // Safe Aside Positioning: Docked to right side, NEVER blocks caret or typing
        const suggestions = this.spellCheckService.getSuggestions(token.text);
        const popupWidth = 350;
        const container = (textarea.closest('.question-edit-box') || textarea.closest('.flex.flex-col.gap-2.mt-1.relative') || textarea.parentElement?.parentElement) as HTMLElement;
        const containerRect = container ? container.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

        let side: 'left' | 'right' = 'right';
        let x = 16;
        if (containerRect.width >= 350) {
          x = Math.max(16, containerRect.width - popupWidth - 16);
        }

        const textareaRect = textarea.getBoundingClientRect();
        const textareaTopInContainer = textareaRect.top - containerRect.top;
        const textareaBottomInContainer = textareaRect.bottom - containerRect.top;
        let y = textareaTopInContainer;
        if (containerRect.width < 700) {
          y = textareaBottomInContainer + 8;
        }

        this.activeSpellSuggestion.set({
          token,
          side,
          x,
          y,
          suggestions,
          cursorPos: pos
        });
      } else {
        if (this.activeSpellSuggestion()) {
          this.activeSpellSuggestion.set(null);
        }
      }
    }, 0);
  }

  onEditorContextMenu(event: MouseEvent) {
    this.dismissedSpellWord = null;
    if (!this.spellCheckActive()) return;
    const textarea = event.target as HTMLTextAreaElement;
    this.lastActiveTextarea = textarea;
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
      const popupWidth = 350;
      const container = (textarea.closest('.question-edit-box') || textarea.closest('.flex.flex-col.gap-2.mt-1.relative') || textarea.parentElement?.parentElement) as HTMLElement;
      const containerRect = container ? container.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      const textareaRect = textarea.getBoundingClientRect();
      const clickXInContainer = event.clientX - containerRect.left;

      // Smart Aside Positioning:
      const side: 'left' | 'right' = clickXInContainer < containerRect.width * 0.6 ? 'right' : 'left';
      let x = 16;
      if (side === 'right') {
        x = Math.max(16, containerRect.width - popupWidth - 16);
      } else {
        x = 16;
      }

      const textareaTopInContainer = textareaRect.top - containerRect.top;
      const clickYInContainer = event.clientY - containerRect.top;
      let y = Math.max(textareaTopInContainer, clickYInContainer - 25);
      const spaceBelow = window.innerHeight - event.clientY;
      if (spaceBelow < 280 && event.clientY > 300) {
        y = Math.max(0, clickYInContainer - 250);
      }

      this.activeSpellSuggestion.set({
        token,
        side,
        x,
        y,
        suggestions
      });
    }
  }

  @ViewChild('backdropRef') backdropRef?: ElementRef<HTMLDivElement>;

  syncBackdropScroll(event: Event) {
    if (this.activeSpellSuggestion()) {
      this.closeSpellSuggestion();
    }
    if (this.backdropRef?.nativeElement) {
      this.backdropRef.nativeElement.scrollTop = (event.target as HTMLElement).scrollTop;
    }
  }

  getInvalidTokens(): SpellCheckToken[] {
    const tokens = this.spellCheckReport()?.tokens || [];
    const seen = new Set<string>();
    const res: SpellCheckToken[] = [];
    for (const t of tokens) {
      if (!t.isValid && t.isKhmer && !seen.has(t.text)) {
        seen.add(t.text);
        if (!t.suggestions) {
          t.suggestions = this.spellCheckService.getSuggestions(t.text, 5);
          t.primarySuggestion = t.suggestions.length > 0 ? t.suggestions[0] : null;
        }
        res.push(t);
      }
    }
    return res;
  }

  getPrimarySuggestion(word: string): string | null {
    const sugs = this.spellCheckService.getSuggestions(word, 1);
    return sugs.length > 0 ? sugs[0] : null;
  }

  async quickFixToken(token: SpellCheckToken, suggestion: string, q?: Question) {
    await this.applySpellSuggestion(token, suggestion, q);
  }

      closeSpellSuggestion(event?: Event) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    const active = this.activeSpellSuggestion();
    if (active?.token) {
      this.dismissedSpellWord = active.token.text;
    }
    this.activeSpellSuggestion.set(null);

    const textarea = this.lastActiveTextarea
      || (document.querySelector('.inline-edit-textarea') as HTMLTextAreaElement)
      || (document.querySelector('.inline-edit-choice-textarea') as HTMLTextAreaElement);

    if (textarea && active?.token) {
      const pos = (active.cursorPos !== undefined && active.cursorPos >= active.token.startIndex && active.cursorPos <= active.token.endIndex)
        ? active.cursorPos
        : active.token.endIndex;

      const applyFocus = () => {
        try {
          textarea.focus();
          textarea.setSelectionRange(pos, pos);
        } catch (e) {}
      };

      applyFocus();
      setTimeout(applyFocus, 20);
      setTimeout(applyFocus, 80);
      setTimeout(applyFocus, 180);
    }
  }

  getTextareaRows(text: string, defaultRows: number = 4): number {
    if (!text) return defaultRows;
    const lines = text.split('\n').length;
    const wrappedLines = Math.ceil(text.length / 50);
    return Math.max(lines, wrappedLines, defaultRows);
  }

  async saveInlineText(q: Question) {
    if (!this.editingTextValue.trim()) return;
    if (q.status === 'approved') {
      this.showToast('Approved questions are frozen. Open QA Review → Create Draft v+1 to edit.', 'info');
      this.editingTextQuestionId.set(null);
      this.openReviewDrawer(q, 'quality');
      return;
    }
    this.savingInline.set(true);
    try {
      let finalValue = normalizeSpecialGlyphs(this.editingTextValue.trim());
      const original = q.question_text || '';
      if (original.toLowerCase().startsWith('<p>') && original.toLowerCase().endsWith('</p>')) {
        finalValue = `<p>${finalValue}</p>`;
      }

      const ok = await this.persistQuestionText(q, finalValue);
      if (!ok) {
        throw new Error('Failed to save question text to database. Please check permissions.');
      }

      await this.collabService.logAuditEvent({
        familyId: q.parent_id || q.id,
        questionId: q.id,
        action: 'inline_stem_edited',
        fromStatus: q.status,
        toStatus: q.status,
        diffJson: { before: original, after: finalValue }
      });

      // Update question in-place directly on object
      q.question_text = finalValue;
      this.invalidateQuestionSpellCache(q.id);

      // Update in memory state across all collections
      const updater = (list: Question[]) => list.map(item => item.id === q.id ? { ...item, question_text: finalValue } : item);
      this.allQuestions.set(updater(this.allQuestions()));
      this.myQuestions.set(updater(this.myQuestions()));
      this.assignedQuestions.set(updater(this.assignedQuestions()));
      this.assistantSubmissions.set(updater(this.assistantSubmissions()));

      this.showToast('Question text updated successfully', 'success');
      this.editingTextQuestionId.set(null);
    } catch (e: any) {
      this.showToast(e.message || 'Error updating question text', 'error');
    } finally {
      this.savingInline.set(false);
    }
  }

  startEditingChoice(ans: any) {
    const matchQ = this.findQuestionAndChoiceById(ans?.id)?.question;
    if (matchQ && !this.canEditQuestion(matchQ)) return;
    // Auto-save any open question text or other choice edit before switching
    const openQId = this.editingTextQuestionId();
    if (openQId && !this.savingInline()) {
      const q = this.filteredQuestions().find(item => item.id === openQId);
      if (q) {
        this.autoSaveOrCloseQuestionText(q);
      } else {
        this.editingTextQuestionId.set(null);
      }
    }
    const openChoiceId = this.editingChoiceId();
    if (openChoiceId && openChoiceId !== ans.id && !this.savingInline()) {
      const match = this.findQuestionAndChoiceById(openChoiceId);
      if (match) {
        this.autoSaveOrCloseChoiceText(match.ans, match.question);
      }
    }

    this.editingChoiceId.set(ans.id);
    let text = ans.answer_text || '';
    if (text.toLowerCase().startsWith('<p>') && text.toLowerCase().endsWith('</p>')) {
      text = text.substring(3, text.length - 4);
    }
    this.editingChoiceText = normalizeSpecialGlyphs(text);
    if (this.spellCheckActive()) {
      this.runChoiceSpellCheck();
    }

    // Immediately focus choice textarea so user can type right away without clicking a second time
    setTimeout(() => {
      const ta = document.querySelector('.choice-edit-box textarea.inline-edit-choice-textarea') as HTMLTextAreaElement | null;
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      }
    }, 0);
  }

  runChoiceSpellCheck() {
    const report = this.spellCheckService.checkText(this.editingChoiceText);
    this.choiceSpellReport.set(report);
  }

  private choiceSpellDebounceTimer: any = null;
  onEditingChoiceTextChange(val: string) {
    this.editingChoiceText = normalizeSpecialGlyphs(val);
    this.dismissedSpellWord = null;
    if (this.activeSpellSuggestion()) {
      this.activeSpellSuggestion.set(null);
    }
    if (this.spellCheckActive()) {
      clearTimeout(this.choiceSpellDebounceTimer);
      this.choiceSpellDebounceTimer = setTimeout(() => {
        this.runChoiceSpellCheck();
      }, 250);
    }
  }

  getChoiceInvalidTokens(): SpellCheckToken[] {
    const tokens = this.choiceSpellReport()?.tokens || [];
    const seen = new Set<string>();
    const res: SpellCheckToken[] = [];
    for (const t of tokens) {
      if (!t.isValid && t.isKhmer && !seen.has(t.text)) {
        seen.add(t.text);
        if (!t.suggestions) {
          t.suggestions = this.spellCheckService.getSuggestions(t.text, 5);
          t.primarySuggestion = t.suggestions.length > 0 ? t.suggestions[0] : null;
        }
        res.push(t);
      }
    }
    return res;
  }

  async applyChoiceSpellSuggestion(token: SpellCheckToken, suggestion: string, ans?: any, q?: Question) {
    const targetQ = q || this.getEditingChoiceQuestion();
    const targetAns = ans || this.getEditingChoiceAnswer(targetQ);
    if (!targetAns) return;

    let current = (this.editingChoiceId() === targetAns.id && this.editingChoiceText)
      ? this.editingChoiceText
      : (targetAns.answer_text || '');

    let hasParagraph = false;
    if (current.toLowerCase().startsWith('<p>') && current.toLowerCase().endsWith('</p>')) {
      hasParagraph = true;
      current = current.substring(3, current.length - 4);
    }

    this.spellUndoHistory.push(current);

    // Robust replacement: verify token bounds, fallback to indexOf or exact replace
    let replaced = current;
    if (current.substring(token.startIndex, token.endIndex) === token.text) {
      replaced = current.substring(0, token.startIndex) + suggestion + current.substring(token.endIndex);
    } else {
      const idx = current.indexOf(token.text);
      if (idx !== -1) {
        replaced = current.substring(0, idx) + suggestion + current.substring(idx + token.text.length);
      } else {
        replaced = current.replace(token.text, suggestion);
      }
    }

    if (this.editingChoiceId() === targetAns.id) {
      this.editingChoiceText = replaced;
      this.runChoiceSpellCheck();
    }
    this.activeSpellSuggestion.set(null);

    let finalVal = normalizeSpecialGlyphs(replaced.trim());
    if (hasParagraph) {
      finalVal = `<p>${finalVal}</p>`;
    }

    targetAns.answer_text = finalVal;
    if (targetQ) {
      this.autoSaveChoiceInMemory(targetAns, targetQ);
      this.invalidateQuestionSpellCache(targetQ.id);
    }
    await this.persistChoiceText(targetAns, finalVal, targetQ);
    this.showToast(`បានកែតម្រូវ «${token.text}» ➔ «${suggestion}»`, 'success');
  }

  async quickFixChoiceToken(token: SpellCheckToken, suggestion: string, ans?: any, q?: Question) {
    await this.applyChoiceSpellSuggestion(token, suggestion, ans, q);
  }

  onChoiceWordAction(token: SpellCheckToken, event: MouseEvent) {
    this.dismissedSpellWord = null;
    if (token.isValid || !token.isKhmer) return;
    event.preventDefault();
    event.stopPropagation();

    const target = event.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const container = (target.closest('.choice-edit-box') || target.closest('.flex.flex-col.gap-1.5.mt-0.5.relative') || target.parentElement) as HTMLElement;
    const containerRect = container ? container.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const suggestions = this.spellCheckService.getSuggestions(token.text);
    const popupWidth = 350;

    let x = 8;
    if (containerRect.width >= 320) {
      x = Math.max(8, containerRect.width - popupWidth - 8);
    }
    let y = rect.bottom - containerRect.top + 6;
    const spaceBelow = window.innerHeight - rect.bottom;
    if (spaceBelow < 280 && rect.top > 300) {
      y = Math.max(-240, rect.top - containerRect.top - 250);
    }

    this.activeSpellSuggestion.set({
      token,
      isChoice: true,
      x,
      y,
      suggestions
    });
  }

    onChoiceEditorClick(event: MouseEvent) {
    if (event.detail >= 2) return;
    if (!this.spellCheckActive()) return;
    const textarea = event.target as HTMLTextAreaElement;
    this.lastActiveTextarea = textarea;
    setTimeout(() => {
      const pos = textarea.selectionStart;
      this.lastTextareaCaretPos = pos ?? null;
      const token = this.choiceSpellReport()?.tokens.find(
        t => !t.isValid && t.isKhmer && (
          (pos >= t.startIndex && pos <= t.endIndex) ||
          (pos === t.startIndex - 1 && pos >= 0)
        )
      );

      if (token && this.dismissedSpellWord === token.text) {
        return;
      }

      if (!token || (this.dismissedSpellWord && token.text !== this.dismissedSpellWord)) {
        this.dismissedSpellWord = null;
      }

      if (token) {
        const suggestions = this.spellCheckService.getSuggestions(token.text);
        const popupWidth = 350;
        const container = (textarea.closest('.choice-edit-box') || textarea.closest('.flex.flex-col.gap-1.5.mt-0.5.relative') || textarea.parentElement?.parentElement) as HTMLElement;
        const containerRect = container ? container.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

        let side: 'left' | 'right' = 'right';
        let x = 8;
        if (containerRect.width >= 320) {
          x = Math.max(8, containerRect.width - popupWidth - 8);
        }

        const textareaRect = textarea.getBoundingClientRect();
        const textareaTopInContainer = textareaRect.top - containerRect.top;
        const textareaBottomInContainer = textareaRect.bottom - containerRect.top;
        let y = textareaTopInContainer;
        if (containerRect.width < 700) {
          y = textareaBottomInContainer + 4;
        }

        this.activeSpellSuggestion.set({
          token,
          isChoice: true,
          side,
          x,
          y,
          suggestions,
          cursorPos: pos
        });
      } else {
        if (this.activeSpellSuggestion()) {
          this.activeSpellSuggestion.set(null);
        }
      }
    }, 0);
  }

  onChoiceEditorContextMenu(event: MouseEvent) {
    this.dismissedSpellWord = null;
    if (!this.spellCheckActive()) return;
    const textarea = event.target as HTMLTextAreaElement;
    this.lastActiveTextarea = textarea;
    const pos = textarea.selectionStart;

    const token = this.choiceSpellReport()?.tokens.find(
      t => !t.isValid && t.isKhmer && (
        (pos >= t.startIndex && pos <= t.endIndex) ||
        (pos === t.startIndex - 1 && pos >= 0)
      )
    );

    if (token) {
      event.preventDefault();
      event.stopPropagation();
      const suggestions = this.spellCheckService.getSuggestions(token.text);
      const popupWidth = 350;
      const container = (textarea.closest('.choice-edit-box') || textarea.closest('.flex.flex-col.gap-1.5.mt-0.5.relative') || textarea.parentElement?.parentElement) as HTMLElement;
      const containerRect = container ? container.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      const textareaRect = textarea.getBoundingClientRect();
      const clickXInContainer = event.clientX - containerRect.left;

      let side: 'left' | 'right' = 'right';
      let x = 8;
      if (containerRect.width >= 320) {
        if (clickXInContainer < containerRect.width * 0.5) {
          side = 'right';
          x = Math.max(8, containerRect.width - popupWidth - 8);
        } else {
          side = 'left';
          x = 8;
        }
      }

      const textareaTopInContainer = textareaRect.top - containerRect.top;
      const textareaBottomInContainer = textareaRect.bottom - containerRect.top;
      let y = textareaTopInContainer;
      if (containerRect.width < 340) {
        y = textareaBottomInContainer + 4;
      } else {
        const spaceBelow = window.innerHeight - event.clientY;
        if (spaceBelow < 280 && event.clientY > 300) {
          y = Math.max(-240, textareaTopInContainer - 250);
        } else {
          y = textareaTopInContainer;
        }
      }

      this.activeSpellSuggestion.set({
        token,
        isChoice: true,
        side,
        x,
        y,
        suggestions
      });
    }
  }

  // Cache for question text spell check to avoid re-evaluating on every frame
  private questionTextSpellCache = new Map<string, { errorCount: number; invalidTokens: SpellCheckToken[] }>();
  private choiceSpellCache = new Map<string, { errorCount: number; invalidTokens: SpellCheckToken[] }>();
  private highlightedHtmlCache = new Map<string, string>();

  private invalidateQuestionSpellCache(qId?: string) {
    if (qId) {
      for (const k of this.questionTextSpellCache.keys()) {
        if (k.startsWith(qId + '_')) {
          this.questionTextSpellCache.delete(k);
        }
      }
      for (const k of this.questionChoicesSpellCache.keys()) {
        if (k.startsWith(qId)) {
          this.questionChoicesSpellCache.delete(k);
        }
      }
      this.choiceSpellCache.clear();
      this.highlightedHtmlCache.clear();
    } else {
      this.questionTextSpellCache.clear();
      this.questionChoicesSpellCache.clear();
      this.choiceSpellCache.clear();
      this.highlightedHtmlCache.clear();
    }
    this.spellCheckVersion.update(v => v + 1);
  }

  getHighlightedSpellHtml(html: string | undefined): string {
    this.spellCheckVersion();
    if (!html) return '';
    if (!this.spellCheckActive() || !this.spellCheckService.isLoaded()) {
      return html;
    }
    const cached = this.highlightedHtmlCache.get(html);
    if (cached !== undefined) return cached;

    // Process each text node between HTML tags using checkText to prevent substring-matching bugs
    // (e.g. replacing 'រ' inside 'ប្រភេទ' or 'ប្រវត្តិរូប' which breaks coeng subscripts)
    const parts = html.split(/(<[^>]*>)/g);
    const result = parts.map(part => {
      if (part.startsWith('<') && part.endsWith('>')) {
        return part;
      }
      if (!part.trim()) return part;

      const report = this.spellCheckService.checkText(part);
      if (report.errorCount === 0) return part;

      return report.tokens.map(token => {
        if (!token.isValid && token.isKhmer && token.text.trim().length > 0) {
          return `<mark class="bg-rose-200/85 text-rose-900 underline decoration-wavy decoration-rose-600 decoration-2 rounded px-0.5 font-extrabold" title="ពាក្យសង្ស័យខុសអក្ខរាវិរុទ្ធ">${token.text}</mark>`;
        }
        return token.text;
      }).join('');
    }).join('');

    this.highlightedHtmlCache.set(html, result);
    return result;
  }

  getQuestionTextSpellReport(q: Question): { errorCount: number; invalidTokens: SpellCheckToken[] } {
    this.spellCheckVersion(); // reactive signal dependency
    if (!this.spellCheckActive() || !q.question_text || !this.spellCheckService.isLoaded()) {
      return { errorCount: 0, invalidTokens: [] };
    }
    const key = `${q.id}_${q.question_text}`;
    const cached = this.questionTextSpellCache.get(key);
    if (cached) return cached;

    let txt = q.question_text.replace(/<[^>]*>/g, ' ');
    const report = this.spellCheckService.checkText(txt);
    const seen = new Set<string>();
    const invalidTokens: SpellCheckToken[] = [];
    for (const t of report.tokens) {
      if (!t.isValid && t.isKhmer && !seen.has(t.text)) {
        seen.add(t.text);
        const sugs = this.spellCheckService.getSuggestions(t.text, 5);
        t.suggestions = sugs;
        t.primarySuggestion = sugs.length > 0 ? sugs[0] : null;
        invalidTokens.push(t);
      }
    }
    const result = {
      errorCount: invalidTokens.length,
      invalidTokens
    };
    this.questionTextSpellCache.set(key, result);
    return result;
  }

  getQuestionTextErrorCount(q: Question): number {
    if (this.editingTextQuestionId() === q.id) {
      return this.spellCheckErrorsCount();
    }
    return this.getQuestionTextSpellReport(q).errorCount;
  }

  getQuestionTotalSpellErrorCount(q: Question): number {
    return this.getQuestionTextErrorCount(q) + this.getQuestionChoicesErrorCount(q);
  }

  getQuestionTextInvalidTokens(q: Question): SpellCheckToken[] {
    if (this.editingTextQuestionId() === q.id) {
      return this.getInvalidTokens();
    }
    return this.getQuestionTextSpellReport(q).invalidTokens;
  }

  startEditingAndOpenSuggestion(q: Question, token: SpellCheckToken, event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.startEditingText(q);
    setTimeout(() => {
      const suggestions = this.spellCheckService.getSuggestions(token.text);
      const container = document.querySelector('.question-edit-box') as HTMLElement;
      const containerWidth = container ? container.clientWidth : 750;
      const popupWidth = 350;
      const x = Math.max(16, containerWidth - popupWidth - 16);
      this.activeSpellSuggestion.set({
        token,
        x,
        y: 42,
        suggestions
      });
    }, 60);
  }

  async quickFixTokenDirectly(q: Question, token: SpellCheckToken, suggestion: string) {
    let current = q.question_text || '';
    let hasParagraph = false;
    if (current.toLowerCase().startsWith('<p>') && current.toLowerCase().endsWith('</p>')) {
      hasParagraph = true;
      current = current.substring(3, current.length - 4);
    }

    // Robust replacement: verify token bounds, fallback to indexOf or exact replace
    let replaced = current;
    if (current.substring(token.startIndex, token.endIndex) === token.text) {
      replaced = current.substring(0, token.startIndex) + suggestion + current.substring(token.endIndex);
    } else {
      const idx = current.indexOf(token.text);
      if (idx !== -1) {
        replaced = current.substring(0, idx) + suggestion + current.substring(idx + token.text.length);
      } else {
        replaced = current.replace(token.text, suggestion);
      }
    }

    this.savingInline.set(true);
    try {
      let finalValue = normalizeSpecialGlyphs(replaced.trim());
      if (hasParagraph) {
        finalValue = `<p>${finalValue}</p>`;
      }

      const ok = await this.persistQuestionText(q, finalValue);
      if (!ok) {
        throw new Error('Failed to save question to database. Please check permissions.');
      }

      q.question_text = finalValue;
      const updater = (list: Question[]) => list.map(item => item.id === q.id ? { ...item, question_text: finalValue } : item);
      this.allQuestions.set(updater(this.allQuestions()));
      this.myQuestions.set(updater(this.myQuestions()));
      this.assignedQuestions.set(updater(this.assignedQuestions()));
      this.assistantSubmissions.set(updater(this.assistantSubmissions()));

      this.invalidateQuestionSpellCache(q.id);
      this.showToast(`បានកែតម្រូវ «${token.text}» ➔ «${suggestion}»`, 'success');
    } catch (e: any) {
      this.showToast(e.message || 'Error updating question', 'error');
    } finally {
      this.savingInline.set(false);
    }
  }

  private questionChoicesSpellCache = new Map<string, number>();

  getChoiceSpellReport(ans: any): { errorCount: number; invalidTokens: SpellCheckToken[] } {
    this.spellCheckVersion();
    if (!this.spellCheckActive() || !ans?.answer_text || !this.spellCheckService.isLoaded()) {
      return { errorCount: 0, invalidTokens: [] };
    }
    const key = `${ans.id}_${ans.answer_text}`;
    const cached = this.choiceSpellCache.get(key);
    if (cached) return cached;

    let txt = String(ans.answer_text).replace(/<[^>]*>/g, ' ');
    txt = normalizeSpecialGlyphs(txt);
    const report = this.spellCheckService.checkText(txt);
    const seen = new Set<string>();
    const invalidTokens: SpellCheckToken[] = [];
    for (const t of report.tokens) {
      if (!t.isValid && t.isKhmer && !seen.has(t.text)) {
        seen.add(t.text);
        const sugs = this.spellCheckService.getSuggestions(t.text, 5);
        t.suggestions = sugs;
        t.primarySuggestion = sugs.length > 0 ? sugs[0] : null;
        invalidTokens.push(t);
      }
    }
    const result = {
      errorCount: invalidTokens.length,
      invalidTokens
    };
    this.choiceSpellCache.set(key, result);
    return result;
  }

  getChoiceErrorCount(ans: any): number {
    if (this.editingChoiceId() === ans.id) {
      return this.choiceSpellErrorsCount();
    }
    return this.getChoiceSpellReport(ans).errorCount;
  }

  getChoiceInvalidTokensForAnswer(ans: any): SpellCheckToken[] {
    if (this.editingChoiceId() === ans.id) {
      return this.getChoiceInvalidTokens();
    }
    return this.getChoiceSpellReport(ans).invalidTokens;
  }

  startEditingChoiceAndOpenSuggestion(ans: any, token: SpellCheckToken, event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.startEditingChoice(ans);
    setTimeout(() => {
      const suggestions = this.spellCheckService.getSuggestions(token.text);
      const container = document.querySelector('.choice-edit-box') as HTMLElement;
      const containerWidth = container ? container.clientWidth : 450;
      const popupWidth = 350;
      const x = Math.max(8, containerWidth - popupWidth - 8);
      this.activeSpellSuggestion.set({
        token,
        isChoice: true,
        x,
        y: 36,
        suggestions
      });
    }, 60);
  }

  getQuestionChoicesErrorCount(q: Question): number {
    this.spellCheckVersion(); // reactive signal dependency
    if (!this.spellCheckActive() || !q.answers || !this.spellCheckService.isLoaded()) return 0;

    const activeChoiceId = this.editingChoiceId();
    const isThisQuestionBeingEdited = activeChoiceId ? q.answers.some((a: any) => a.id === activeChoiceId) : false;

    if (isThisQuestionBeingEdited) {
      let total = 0;
      for (const ans of q.answers) {
        total += this.getChoiceErrorCount(ans);
      }
      return total;
    }

    const key = `${q.id}_${(q.answers || []).map((a: any) => a.answer_text).join('|')}`;
    const cached = this.questionChoicesSpellCache.get(key);
    if (cached !== undefined) return cached;

    let total = 0;
    for (const ans of q.answers) {
      total += this.getChoiceErrorCount(ans);
    }
    this.questionChoicesSpellCache.set(key, total);
    return total;
  }

  async saveChoiceText(ans: any, q: Question) {
    if (!this.editingChoiceText.trim()) return;
    if (q.status === 'approved') {
      this.showToast('Approved questions are frozen. Open QA Review → Create Draft v+1 to edit choices.', 'info');
      this.editingChoiceId.set(null);
      this.openReviewDrawer(q, 'quality');
      return;
    }
    this.savingInline.set(true);
    try {
      let finalValue = normalizeSpecialGlyphs(this.editingChoiceText.trim());
      const original = ans.answer_text || '';
      if (original.toLowerCase().startsWith('<p>') && original.toLowerCase().endsWith('</p>')) {
        finalValue = `<p>${finalValue}</p>`;
      }

      const ok = await this.persistChoiceText(ans, finalValue, q);
      if (!ok) {
        throw new Error('Failed to save choice to database. Please check permissions.');
      }

      await this.collabService.logAuditEvent({
        familyId: q.parent_id || q.id,
        questionId: q.id,
        action: 'inline_choice_edited',
        fromStatus: q.status,
        toStatus: q.status,
        diffJson: { answer_id: ans.id, before: original, after: finalValue }
      });

      // Update in memory state
      ans.answer_text = finalValue;
      this.invalidateQuestionSpellCache(q.id);
      const choiceUpdater = (list: Question[]) => list.map(item => {
        if (item.id === q.id && item.answers) {
          const updatedAnswers = item.answers.map((a: any) => {
            if (a.id === ans.id) {
              return { ...a, answer_text: finalValue };
            }
            return a;
          });
          return { ...item, answers: updatedAnswers };
        }
        return item;
      });

      this.allQuestions.set(choiceUpdater(this.allQuestions()));
      this.myQuestions.set(choiceUpdater(this.myQuestions()));
      this.assignedQuestions.set(choiceUpdater(this.assignedQuestions()));
      this.assistantSubmissions.set(choiceUpdater(this.assistantSubmissions()));
      this.choiceSpellReport.set(null);
      this.editingChoiceId.set(null);
      this.showToast('Choice text updated successfully', 'success');
    } catch (e: any) {
      this.showToast(e.message, 'error');
    } finally {
      this.savingInline.set(false);
    }
  }

  async toggleChoiceCorrect(ans: any, q: Question) {
    if (!this.canEditQuestion(q)) {
      if (q.status === 'approved') {
        this.showToast('Approved questions are frozen. Open QA Review → Create Draft v+1 to change answer keys.', 'info');
        this.openReviewDrawer(q, 'quality');
      } else {
        this.showToast(this.getEditLockMessage(q), 'info');
      }
      return;
    }

    const isSingle = (q.metadata as any)?.single !== false;
    const allChoices = q.answers || [ans];
    // Fix critical 1.0 -> 100 Moodle percentage scale bug & enforce single/multi sum = 100%
    const fractionMap = this.qualityService.computeToggledFractions(allChoices, ans.id, isSingle);
    const nextTargetFraction = fractionMap.get(ans.id) ?? (Number(ans.fraction) > 0 ? 0 : 100);

    try {
      for (const a of allChoices) {
        const nextFrac = fractionMap.get(a.id);
        if (nextFrac === undefined || Number(a.fraction) === nextFrac) continue;

        let success = false;
        const { data: upd, error } = await this.supabaseService.db
          .from('answers')
          .update({ fraction: nextFrac })
          .eq('id', a.id)
          .select();

        if (!error && upd && upd.length > 0) {
          success = true;
        } else {
          await this.supabaseService.db.from('answers').delete().eq('id', a.id);
          const { data: ins, error: insErr } = await this.supabaseService.db.from('answers').insert({
            id: a.id,
            question_id: a.question_id || q.id,
            answer_text: a.answer_text,
            fraction: nextFrac,
            feedback: a.feedback ?? null
          }).select();
          if (!insErr && ins && ins.length > 0) {
            success = true;
          }
        }

        if (!success) {
          throw new Error('Could not update choice status in database');
        }
        a.fraction = nextFrac;
      }

      await this.collabService.logAuditEvent({
        familyId: q.parent_id || q.id,
        questionId: q.id,
        action: 'inline_answer_key_toggled',
        fromStatus: q.status,
        toStatus: q.status,
        diffJson: { answer_id: ans.id, new_fraction: nextTargetFraction }
      });

      const choiceUpdater = (list: Question[]) => list.map(item => {
        if (item.id === q.id && item.answers) {
          const updatedAnswers = item.answers.map((a: any) => {
            const nextFrac = fractionMap.get(a.id);
            return nextFrac !== undefined ? { ...a, fraction: nextFrac } : a;
          });
          return { ...item, answers: updatedAnswers };
        }
        return item;
      });

      this.allQuestions.set(choiceUpdater(this.allQuestions()));
      this.myQuestions.set(choiceUpdater(this.myQuestions()));
      this.assignedQuestions.set(choiceUpdater(this.assignedQuestions()));
      this.assistantSubmissions.set(choiceUpdater(this.assistantSubmissions()));

      this.showToast(
        nextTargetFraction > 0
          ? `Choice marked as correct (${nextTargetFraction}%)`
          : 'Choice marked as incorrect (0%)',
        'success'
      );
    } catch (e: any) {
      this.showToast(e.message, 'error');
    }
  }

  onBlurText() {
    // Kept for backward compatibility, no automatic closing to prevent losing unsaved edits
  }

  onBlurChoice() {
    // Kept for backward compatibility, no automatic closing to prevent losing unsaved edits
  }

  onTextKeyDown(event: any, q: Question) {
    if (event.key === 'Enter') {
      if (!event.shiftKey) {
        event.preventDefault();
        this.saveInlineText(q);
      }
    }
  }

  onChoiceKeyDown(event: any, ans: any, q: Question) {
    if (event.key === 'Enter') {
      if (!event.shiftKey) {
        event.preventDefault();
        this.saveChoiceText(ans, q);
      }
    }
  }

  async updateQuestionStatus(q: Question, statusOrEvent: any) {
    const status = typeof statusOrEvent === 'string' ? statusOrEvent : statusOrEvent.target.value;
    const user = this.supabaseService.currentUser();
    const originalStatus = q.status;

    // Route peer approvals / rejections through the structured QA Review Drawer
    // to enforce Separation of Duties, Pre-Flight Quality Gate, Rubric & Multi-Reviewer Quorum!
    const isPeerDecision = (status === 'approved' || status === 'rejected' || (status === 'draft' && originalStatus === 'pending_teacher_review'));
    if (isPeerDecision && this.canReviewQuestion(q)) {
      this.openReviewDrawer(q, 'quality');
      this.loadMyQuestions();
      this.loadAssignedQuestions();
      this.loadAssistantSubmissions();
      return;
    }

    // Run Pre-Flight Quality Gate when submitting a draft for review
    if (status === 'pending_review' || status === 'pending_teacher_review') {
      const report = this.qualityService.evaluateQuestionQuality({
        question: q,
        answers: q.answers || [],
        siblingQuestions: this.allQuestions()
      });
      if (!report.passed) {
        this.showToast(`Cannot submit: ${report.blockers[0].title}. Check QA Review for details.`, 'error');
        this.openReviewDrawer(q, 'quality');
        this.loadMyQuestions();
        return;
      }
    }

    let commentText = '';
    let updatedMetadata = q.metadata || {};

    if (status === 'draft' && originalStatus === 'pending_teacher_review') {
      const comment = prompt('Please enter feedback/comments for returning this question to the assistant:');
      if (comment === null) {
        // User cancelled, reset dropdown
        this.loadMyQuestions();
        this.loadAssignedQuestions();
        this.loadAssistantSubmissions();
        return;
      }
      commentText = comment.trim();
      const newComment = {
        user: this.supabaseService.currentUserName,
        text: commentText || 'Returned to draft by teacher.',
        date: new Date().toISOString()
      };
      updatedMetadata = {
        ...updatedMetadata,
        comments: [...(updatedMetadata.comments || []), newComment]
      };
    } else if (status === 'rejected') {
      const comment = prompt('Please enter feedback/comments for rejecting this question:');
      if (comment === null) {
        // User cancelled, reset dropdown
        this.loadMyQuestions();
        this.loadAssignedQuestions();
        this.loadAssistantSubmissions();
        return;
      }
      commentText = comment.trim();
      const newComment = {
        user: this.supabaseService.currentUserName,
        text: commentText || 'Question rejected.',
        date: new Date().toISOString()
      };
      updatedMetadata = {
        ...updatedMetadata,
        comments: [...(updatedMetadata.comments || []), newComment]
      };
    }

    let targetId = q.id;
    let nextVersion = q.version;
    let newQInserted = false;

    // Check if we need to create a new version (Version Branching)
    const isOwner = user && (q.created_by === user.id || q.metadata?.author_id === user.id);
    const forceNewVersion = !isOwner;

    if (forceNewVersion && user) {
      const parentId = q.parent_id || q.id;
      
      // Find the maximum version in this family to ensure we always increment
      const { data: latestRecords } = await this.supabaseService.db
        .from('questions')
        .select('version')
        .or(`id.eq.${parentId},parent_id.eq.${parentId}`)
        .order('version', { ascending: false })
        .limit(1);

      const maxVersion = latestRecords?.[0]?.version || q.version || 1;
      nextVersion = maxVersion + 1;
      
      // Prepare metadata for new version
      const currentMetadata = q.metadata || {};
      const newMetadata = {
        ...currentMetadata,
        ...updatedMetadata,
        author_id: currentMetadata.author_id || q.created_by,
        author_name: currentMetadata.author_name || (q as any).author_name || '',
        author_email: currentMetadata.author_email || (q as any).author_email || '',
        modified_by: this.supabaseService.currentUserName,
        modified_by_email: user.email,
        modified_at: new Date().toISOString()
      };

      // Insert new version
      const { data: newQ, error: nError } = await this.supabaseService.db
        .from('questions')
        .insert({
          name: q.name,
          question_text: q.question_text,
          general_feedback: q.general_feedback || null,
          qtype: q.qtype,
          version: nextVersion,
          status: status,
          parent_id: parentId,
          created_by: user.id,
          category_id: q.category_id || null,
          penalty: q.penalty !== undefined ? q.penalty : null,
          default_grade: q.default_grade !== undefined ? q.default_grade : 1,
          metadata: newMetadata
        })
        .select()
        .single();

      if (nError) {
        this.showToast(nError.message, 'error');
        this.loadMyQuestions();
        this.loadAssignedQuestions();
        this.loadAssistantSubmissions();
        return;
      }

      targetId = newQ.id;
      newQInserted = true;
      updatedMetadata = newMetadata;

      // Copy answers of the old question to the new question
      const { data: answersData } = await this.supabaseService.db
        .from('answers')
        .select('*')
        .eq('question_id', q.id);

      if (answersData && answersData.length > 0) {
        const answersToInsert = answersData.map(ans => ({
          question_id: targetId,
          answer_text: ans.answer_text,
          fraction: ans.fraction,
          feedback: ans.feedback,
          x: ans.x,
          y: ans.y
        }));
        const { error: ansError } = await this.supabaseService.db
          .from('answers')
          .insert(answersToInsert);
        if (ansError) {
          console.error('Error copying answers for new version:', ansError.message);
        }
      }
    } else {
      // Regular in-place update for owner
      const { data: uData, error } = await this.supabaseService.db
        .from('questions')
        .update({ status, metadata: updatedMetadata })
        .eq('id', q.id)
        .select();

      if (error) {
        this.showToast(error.message, 'error');
        this.loadMyQuestions();
        this.loadAssignedQuestions();
        this.loadAssistantSubmissions();
        return;
      } else if (!uData || uData.length === 0) {
        this.showToast('Update failed. You may not have permission to modify this question.', 'error');
        this.loadMyQuestions();
        this.loadAssignedQuestions();
        this.loadAssistantSubmissions();
        return;
      }
    }

    // Common logic for UI and signal updates
    const completedAt = (status === 'approved' || status === 'rejected') ? new Date().toISOString() : q.assignment_completed_at;
    
    // Create the updated representation object for reactive signals
    const updatedQuestionObj: Question = {
      ...q,
      id: targetId,
      version: nextVersion,
      status: status,
      metadata: updatedMetadata,
      assignment_completed_at: completedAt,
      created_by: user ? user.id : q.created_by
    };

    if (status === 'approved' || status === 'rejected') {
      updatedQuestionObj.assignment_completed_at = completedAt;
    }

    this.showToast('Status updated', 'success');

    // Update all source signals synchronously to guarantee instant UI updates & Angular Signal reactivity
    this.allQuestions.update(list => 
      list.map(item => item.id === q.id ? updatedQuestionObj : item)
    );
    this.myQuestions.update(list => 
      list.map(item => item.id === q.id ? updatedQuestionObj : item)
    );
    this.assignedQuestions.update(list => 
      list.map(item => item.id === q.id ? updatedQuestionObj : item)
    );
    this.assistantSubmissions.update(list => 
      list.filter(item => item.id !== q.id || status === 'pending_teacher_review')
    );

    // If updated back to draft or rejected, retract active review notifications
    if (status === 'draft' || status === 'rejected') {
      await this.notificationService.retractReviewNotifications(q.id);
    }

    // Notify teachers when assistant teacher submits for teacher review
    if (status === 'pending_teacher_review') {
      this.notificationService.notifyTeachers(
        'submitted_for_teacher_review',
        'Question Submitted for Teacher Review',
        `${this.supabaseService.currentUserName} submitted "${q.name}" for teacher review.`,
        { question_id: targetId, author_name: this.supabaseService.currentUserName }
      );
    }

    // Notify admins when teacher submits for review
    if (status === 'pending_review') {
      this.notificationService.notifyAdmins(
        'submitted_for_review',
        'Question Submitted for Review',
        `${this.supabaseService.currentUserName} submitted "${q.name}" for review.`,
        { question_id: targetId, author_name: this.supabaseService.currentUserName }
      );

      if (originalStatus === 'pending_teacher_review' && q.metadata?.author_id) {
        this.notificationService.createNotification(
          q.metadata.author_id,
          'teacher_approved',
          'Question Approved by Teacher',
          `Your question "${q.name}" was approved and submitted to admins by ${this.supabaseService.currentUserName}.`,
          { question_id: targetId }
        );
      }
    }

    // Notify assistant if teacher rejected & returned to draft
    if (status === 'draft' && originalStatus === 'pending_teacher_review' && q.metadata?.author_id) {
      this.notificationService.createNotification(
        q.metadata.author_id,
        'teacher_rejected',
        'Question Returned to Draft',
        `Your question "${q.name}" was returned to draft by ${this.supabaseService.currentUserName}: ${commentText || 'Returned to draft.'}`,
        { question_id: targetId }
      );
    }

    // If it's a final review status (approved/rejected), mark the assignment as completed
    if (user && (status === 'approved' || status === 'rejected')) {
      await this.supabaseService.db
        .from('assignments')
        .update({ completed_at: new Date().toISOString() })
        .eq('question_id', q.id)
        .eq('assigned_to_id', user.id)
        .is('completed_at', null);
      
      // Automatically clear (mark read) the task notification for this teacher
      this.notificationService.markReviewNotificationsAsRead(q.id, user.id);
    }
    
    this.loadMyQuestions();
    this.loadAssignedQuestions();
    this.loadAssistantSubmissions();
  }

  async switchVersion(q: Question, versionId: string) {
    if (!versionId || versionId === q.id) return;
    this.router.navigate(['/teacher/edit-question', versionId]);
  }

  openComments(q: Question) {
    // Open the upgraded Threaded, Field-Anchored Comments tab directly (zero version cloning!)
    this.openReviewDrawer(q, 'comments');
  }

  closeComments() {
    this.showComments.set(false);
    this.selectedQuestion.set(null);
  }

  async addComment(qParam?: Question) {
    const q = qParam || this.selectedQuestion();
    if (!q || !this.newCommentText.trim()) return;

    const res = await this.collabService.addComment({
      questionId: q.id,
      familyId: q.parent_id || q.id,
      body: this.newCommentText,
      anchorType: 'general',
      severity: 'note',
      currentMetadata: q.metadata
    });

    if (!res.ok) {
      this.showToast(res.error || 'Could not post comment', 'error');
      return;
    }

    this.newCommentText = '';
    this.showToast('Comment posted', 'success');
    this.loadMyQuestions();
    this.loadAssignedQuestions();
    this.loadAssistantSubmissions();
  }



  // --- REDESIGNED MANAGE CATEGORIES MODAL STATE (Categories.dc.html) ---
  catDlgView = signal<'list' | 'form' | 'del'>('list');
  catDlgMsg = signal<string>('');
  catDlgBusy = signal<boolean>(false);
  catDlgEditId = signal<string | null>(null);
  catDlgName = signal<string>('');
  catDlgParentId = signal<string>('');
  catDlgIsGlobal = signal<boolean>(false);
  catDlgDesc = signal<string>('');
  catDlgDeleteTargetId = signal<string>('');
  catDlgSearch = signal<string>('');

  /** All categories shown in Manage Categories: role-scoped + any read-only categories containing this teacher's questions */
  catDlgAllCategories = computed(() => {
    const scoped = this.roleScopedFlatCategories();
    const scopedIds = new Set(scoped.map(c => c.id));
    const allFlat = this.flatCategories();
    const byId = new Map(allFlat.map(c => [c.id, c]));

    const visibleQuestions = [
      ...this.teacherBaseList(),
      ...this.teacherLatestMyQuestions(),
      ...this.assignedQuestions(),
      ...this.assistantSubmissions(),
    ];

    const extraIds = new Set<string>();
    for (const q of visibleQuestions) {
      if (q.category_id && !scopedIds.has(q.category_id) && byId.has(q.category_id)) {
        extraIds.add(q.category_id);
        let curr = byId.get(q.category_id);
        const seen = new Set<string>([q.category_id]);
        while (curr?.parent_id && byId.has(curr.parent_id) && !seen.has(curr.parent_id)) {
          seen.add(curr.parent_id);
          if (!scopedIds.has(curr.parent_id)) {
            extraIds.add(curr.parent_id);
          }
          curr = byId.get(curr.parent_id);
        }
      }
    }

    if (extraIds.size === 0) return scoped;
    const combinedIds = new Set<string>([...scopedIds, ...extraIds]);
    return allFlat.filter(c => combinedIds.has(c.id));
  });

  getCatDlgOwnershipLabel(cat: Category): string {
    if (cat.is_global) return 'For all teachers';
    const userId = this.supabaseService.currentUser()?.id;
    if (userId && cat.created_by === userId) return 'Only for me';
    return "Other teacher's category (read-only)";
  }

  catDlgFilteredCategories = computed(() => {
    const all = this.catDlgAllCategories();
    const q = this.catDlgSearch().trim().toLowerCase();
    if (!q) return all;

    const byId = new Map(all.map(c => [c.id, c]));
    const matchedIds = new Set<string>();

    for (const cat of all) {
      const name = this.formatCategoryName(cat.name).toLowerCase();
      if (name.includes(q)) {
        matchedIds.add(cat.id);
        // Include ancestors so hierarchy stays clear
        let curr: any = cat;
        const seen = new Set<string>();
        while (curr?.parent_id && byId.has(curr.parent_id) && !seen.has(curr.parent_id)) {
          seen.add(curr.parent_id);
          matchedIds.add(curr.parent_id);
          curr = byId.get(curr.parent_id);
        }
      }
    }

    // Also include direct/nested children of matched parents
    for (const cat of all) {
      let curr: any = cat;
      const seen = new Set<string>();
      while (curr?.parent_id && !seen.has(curr.parent_id)) {
        seen.add(curr.parent_id);
        if (matchedIds.has(curr.parent_id)) {
          matchedIds.add(cat.id);
          break;
        }
        curr = byId.get(curr.parent_id);
      }
    }

    return all.filter(c => matchedIds.has(c.id));
  });

  openCategoryManager() {
    this.catDlgView.set('list');
    this.catDlgMsg.set('');
    this.catDlgEditId.set(null);
    this.catDlgSearch.set('');
    this.showCategoryPanel.set(true);
  }

  closeCategoryManager() {
    if (this.catDlgBusy()) return;
    this.showCategoryPanel.set(false);
    this.catDlgView.set('list');
    this.catDlgMsg.set('');
    this.catDlgSearch.set('');
  }

  openAddCategoryForm() {
    this.catDlgEditId.set(null);
    this.catDlgName.set('');
    this.catDlgParentId.set('');
    this.catDlgIsGlobal.set(false);
    this.catDlgDesc.set('');
    this.catDlgMsg.set('');
    this.catDlgView.set('form');
  }

  openEditCategoryForm(cat: Category) {
    this.catDlgEditId.set(cat.id);
    this.catDlgName.set(this.formatCategoryName(cat.name));
    this.catDlgParentId.set(cat.parent_id || '');
    this.catDlgIsGlobal.set(!!cat.is_global);
    this.catDlgDesc.set(cat.description || '');
    this.catDlgMsg.set('');
    this.catDlgView.set('form');
  }

  openDeleteCategoryView(cat: Category) {
    this.catDlgEditId.set(cat.id);
    this.catDlgDeleteTargetId.set('');
    this.catDlgMsg.set('');
    this.catDlgView.set('del');
  }

  catDlgHeading = computed(() => {
    const v = this.catDlgView();
    if (v === 'list') return 'Categories';
    if (v === 'del') return 'Delete a category';
    return this.catDlgEditId() ? 'Change a category' : 'Add a category';
  });

  catDlgTopLevelOptions = computed(() => {
    const editId = this.catDlgEditId();
    return this.roleScopedFlatCategories().filter(c => !c.parent_id && c.id !== editId);
  });

  catDlgCanMove = computed(() => {
    const editId = this.catDlgEditId();
    if (!editId) return true;
    return !this.categories().some(c => c.parent_id === editId);
  });

  catDlgHasDuplicateName = computed(() => {
    const name = this.catDlgName().trim().toLowerCase();
    if (!name) return false;
    const parent = this.catDlgParentId() || null;
    const editId = this.catDlgEditId();
    return this.roleScopedFlatCategories().some(
      c => c.id !== editId && (c.parent_id || null) === parent && this.formatCategoryName(c.name).trim().toLowerCase() === name
    );
  });

  catDlgCanSave = computed(() =>
    !this.catDlgBusy() && this.catDlgName().trim().length > 0 && !this.catDlgHasDuplicateName()
  );

  catDlgFormHelp = computed(() => {
    if (!this.catDlgName().trim()) return 'Write a name first.';
    if (this.catDlgHasDuplicateName()) return 'Use another name.';
    return '';
  });

  catDlgDeletingCategory = computed<Category | null>(() => {
    const id = this.catDlgEditId();
    if (this.catDlgView() !== 'del' || !id) return null;
    return this.roleScopedFlatCategories().find(c => c.id === id) || null;
  });

  catDlgDeletingChildCount = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d) return 0;
    return this.categories().filter(c => c.parent_id === d.id).length;
  });

  catDlgDeletingQuestionCount = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d) return 0;
    return this.activeViewCategoryCounts().get(d.id) || 0;
  });

  catDlgMoveDestinations = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d) return [];
    const byId = new Map(this.categories().map(c => [c.id, c]));
    return this.roleScopedFlatCategories()
      .filter(c => c.id !== d.id)
      .map(c => {
        const parent = c.parent_id ? byId.get(c.parent_id) : null;
        const label = parent
          ? `${this.formatCategoryName(parent.name)} > ${this.formatCategoryName(c.name)}`
          : this.formatCategoryName(c.name);
        return { id: c.id, label };
      });
  });

  catDlgCanConfirmDelete = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d || this.catDlgBusy()) return false;
    if (this.catDlgDeletingChildCount() > 0) return false;
    if (this.catDlgDeletingQuestionCount() > 0 && !this.catDlgDeleteTargetId()) return false;
    return true;
  });

  catDlgDeleteText = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d) return '';
    const name = this.formatCategoryName(d.name);
    const kids = this.catDlgDeletingChildCount();
    if (kids > 0) {
      return `“${name}” has ${kids} ${kids === 1 ? 'category' : 'categories'} inside. Move or delete ${kids === 1 ? 'it' : 'them'} first.`;
    }
    const qCount = this.catDlgDeletingQuestionCount();
    if (qCount > 0) {
      return `“${name}” has ${qCount} ${qCount === 1 ? 'question' : 'questions'}. The questions will not be deleted. Choose where to move ${qCount === 1 ? 'it' : 'them'}.`;
    }
    return `“${name}” is empty. Do you want to delete it?`;
  });

  catDlgDeleteHelp = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d || this.catDlgDeletingChildCount() > 0) return '';
    if (this.catDlgDeletingQuestionCount() > 0 && !this.catDlgDeleteTargetId()) {
      return 'Choose a category first.';
    }
    return 'You cannot undo this.';
  });

  async saveCategoryDialogForm() {
    if (!this.catDlgCanSave()) return;
    const user = this.supabaseService.currentUser();
    if (!user) return;

    this.catDlgBusy.set(true);
    const name = this.catDlgName().trim();
    const parentId = this.catDlgParentId() || null;
    const isGlobal = this.canSetGlobalCategory() ? this.catDlgIsGlobal() : false;
    const description = this.catDlgDesc().trim();
    const editId = this.catDlgEditId();

    try {
      if (editId) {
        const { data: updatedRows, error } = await this.supabaseService.db
          .from('question_categories')
          .update({
            name,
            parent_id: parentId,
            is_global: isGlobal,
            description,
          })
          .eq('id', editId)
          .select('id, is_global');
        if (error) throw error;
        if (!updatedRows || updatedRows.length === 0) {
          throw new Error('Could not update this category. You may not have permission to change it.');
        }
        await this.loadCategories();
        this.catDlgView.set('list');
        this.catDlgEditId.set(null);
        this.catDlgMsg.set(`“${name}” saved.`);
      } else {
        const { error } = await this.supabaseService.db
          .from('question_categories')
          .insert({
            name,
            parent_id: parentId,
            is_global: isGlobal,
            description,
            created_by: user.id,
          });
        if (error) throw error;
        await this.loadCategories();
        this.catDlgView.set('list');
        this.catDlgMsg.set(`“${name}” added.`);
      }
    } catch (err: any) {
      this.showToast(err?.message || 'Could not save category.', 'error');
    } finally {
      this.catDlgBusy.set(false);
    }
  }

  async confirmDeleteCategoryDialog() {
    const d = this.catDlgDeletingCategory();
    if (!d || !this.catDlgCanConfirmDelete()) return;

    this.catDlgBusy.set(true);
    const name = this.formatCategoryName(d.name);
    const qCount = this.catDlgDeletingQuestionCount();
    const moveToId = this.catDlgDeleteTargetId();

    try {
      if (qCount > 0 && moveToId) {
        const { error: moveErr } = await this.supabaseService.db
          .from('questions')
          .update({ category_id: moveToId })
          .eq('category_id', d.id);
        if (moveErr) throw moveErr;
      }

      const { error: delErr } = await this.supabaseService.db
        .from('question_categories')
        .delete()
        .eq('id', d.id);
      if (delErr) throw delErr;

      await Promise.all([this.loadCategories(), this.loadMyQuestions()]);
      this.catDlgView.set('list');
      this.catDlgEditId.set(null);
      this.catDlgDeleteTargetId.set('');
      this.catDlgMsg.set(
        `“${name}” deleted.` + (qCount > 0 ? ` ${qCount} ${qCount === 1 ? 'question' : 'questions'} moved.` : '')
      );
    } catch (err: any) {
      this.showToast(err?.message || 'Could not delete category.', 'error');
    } finally {
      this.catDlgBusy.set(false);
    }
  }

  // --- 3-STEP IMPORT QUESTIONS WIZARD STATE ---
  importStep = signal<1 | 2 | 3>(1);
  importDragOver = signal(false);
  importFileName = signal<string | null>(null);

  openImportView() {
    this.resetImport();
    this.importStep.set(1);
    this.importFileName.set(null);
    this.showImportModal.set(true);
    window.scrollTo({ top: 0 });
  }

  closeImportView() {
    this.showImportModal.set(false);
    this.importStep.set(1);
    this.importDragOver.set(false);
  }

  getImportFormatLabel(): string {
    switch (this.importFormat()) {
      case 'moodle_xml': return 'Moodle XML';
      case 'gift': return 'GIFT';
      case 'aiken': return 'Aiken';
      case 'word_docx': return 'Word (.docx)';
      default: return 'Auto-detected';
    }
  }

  onImportDragOver(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.importDragOver.set(true);
  }

  onImportDragLeave(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.importDragOver.set(false);
  }

  async onImportDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.importDragOver.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    this.importFileName.set(file.name);
    await this.onFileSelected({ target: { files: [file] } });
  }

  async onWizardImportFileSelected(event: any, element: HTMLInputElement) {
    const file = event.target?.files?.[0];
    if (file) this.importFileName.set(file.name);
    await this.onImportFileSelected(event, element);
  }

  autoDetectAndCheckPastedText() {
    const raw = (this.importText || '').trim();
    if (!raw) {
      this.importError.set('Paste some questions or choose a file first.');
      return;
    }

    // Auto-detect format from pasted text
    if (raw.includes('<quiz') || raw.includes('<question')) {
      this.importFormat.set('moodle_xml');
    } else if (/ANSWER\s*:/i.test(raw) && /^[A-Z][\.\)]\s+/m.test(raw)) {
      this.importFormat.set('aiken');
    } else if (/\{[\s\S]*[=~][\s\S]*\}/.test(raw) || raw.includes('::')) {
      this.importFormat.set('gift');
    } else {
      // Fallback: try smart/aiken/gift and pick the one with most parsed questions
      const giftQs = this.importExportService.parseGIFT(raw);
      const aikenQs = this.importExportService.parseAiken(raw);
      const smartQs = this.importExportService.parseSmart(raw);
      if (giftQs.length >= aikenQs.length && giftQs.length >= smartQs.length && giftQs.length > 0) {
        this.importFormat.set('gift');
      } else if (aikenQs.length >= smartQs.length && aikenQs.length > 0) {
        this.importFormat.set('aiken');
      } else {
        this.importFormat.set('gift');
      }
    }

    this.parseImportPreview();
    if (this.importPreview().length > 0) {
      this.importStep.set(2);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  loadImportExample(format: 'moodle_xml' | 'gift' | 'aiken') {
    this.importFormat.set(format);
    this.importFileName.set(null);
    if (format === 'moodle_xml') {
      this.importText = `<?xml version="1.0" encoding="UTF-8"?>
<quiz>
  <question type="multichoice">
    <name><text>Digital governance basics</text></name>
    <questiontext format="html"><text><![CDATA[<p>What is the main goal of digital governance?</p>]]></text></questiontext>
    <single>true</single>
    <answer fraction="100"><text>Deliver transparent and efficient public services</text></answer>
    <answer fraction="0"><text>Replace all public institutions with social media</text></answer>
    <answer fraction="0"><text>Eliminate cybersecurity standards</text></answer>
  </question>
</quiz>`;
    } else if (format === 'gift') {
      this.importText = `::HTTPS Encryption:: HTTPS encrypts data in transit between a web browser and the server. {TRUE}

::Prompt Engineering:: What helps make an AI prompt clearer? {
  =Providing clear context and constraints
  ~Using vague one-word instructions
  ~Omitting the desired output format
}`;
    } else {
      this.importText = `Which protocol secures web traffic between a browser and a server?
A. HTTP
B. HTTPS
C. FTP
D. Telnet
ANSWER: B`;
    }
    this.parseImportPreview();
    if (this.importPreview().length > 0) {
      this.importStep.set(2);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  fileInputElement: HTMLInputElement | null = null;

  resetImport() {
    this.importText = '';
    this.importPreview.set([]);
    this.importError.set(null);
    this.importFileBuffer = null;
    this.importLogs.set([]);
    this.importedGIFTText.set('');
    if (this.fileInputElement) {
      this.fileInputElement.value = '';
    }
  }

  async onImportFileSelected(event: any, element: HTMLInputElement) {
    this.fileInputElement = element;
    await this.onFileSelected(event);
  }

  async onFileSelected(event: any) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (e: any) => {
      this.importFileBuffer = e.target.result;
      
      if (file.name.endsWith('.xml')) {
        this.importFormat.set('moodle_xml');
        this.importText = new TextDecoder().decode(this.importFileBuffer!);
        this.parseImportPreview();
      } else if (file.name.endsWith('.docx')) {
        this.importFormat.set('word_docx');
        this.importLoading.set(true);
        try {
          const docxText = await this.importExportService.extractDocxText(this.importFileBuffer!);
          const giftText = this.importExportService.convertRawTextToGIFT(docxText);
          this.importedGIFTText.set(giftText);
          
          const questions = this.importExportService.parseGIFT(giftText);
          this.importPreview.set(questions);
          if (questions.length === 0) {
            this.importError.set('No questions matching the system structure were found. Please verify your Word file format.');
            this.showToast('No valid questions detected in Word file. Check formatting.', 'error');
          } else {
            this.importError.set(null);
            this.importStep.set(2);
          }
        } catch (err) {
          this.importError.set('Failed to parse Word file');
          this.showToast('Failed to parse Word file', 'error');
        } finally {
          this.importLoading.set(false);
        }
      } else {
        if (file.name.endsWith('.gift')) {
          this.importFormat.set('gift');
        } else if (file.name.endsWith('.aiken')) {
          this.importFormat.set('aiken');
        }
        this.importText = new TextDecoder().decode(this.importFileBuffer!);
        this.importedGIFTText.set(this.importText); // Populate for raw GIFT download if GIFT uploaded
        this.parseImportPreview();
      }
    };
    reader.readAsArrayBuffer(file);
  }

  downloadConvertedGIFT() {
    const text = this.importedGIFTText();
    if (text) {
      this.importExportService.downloadFile(text, 'converted_questions.gift', 'text/plain;charset=utf-8');
      this.showToast('Downloaded GIFT file successfully.', 'success');
    }
  }

  copyConvertedGIFT() {
    const text = this.importedGIFTText();
    if (text) {
      navigator.clipboard.writeText(text);
      this.showToast('GIFT format copied to clipboard!', 'success');
    }
  }

  parseImportPreview() {
    if (!this.importText) return;
    try {
      let questions: ParsedQuestion[] = [];
      if (this.importFormat() === 'moodle_xml') {
        questions = this.importExportService.parseMoodleXML(this.importText);
      } else if (this.importFormat() === 'gift') {
        const giftQs = this.importExportService.parseGIFT(this.importText);
        const smartQs = this.importExportService.parseSmart(this.importText);
        questions = giftQs.length >= smartQs.length ? giftQs : smartQs;
      } else if (this.importFormat() === 'aiken') {
        const aikenQs = this.importExportService.parseAiken(this.importText);
        const smartQs = this.importExportService.parseSmart(this.importText);
        questions = smartQs.length >= aikenQs.length ? smartQs : aikenQs;
      }
      this.importPreview.set(questions);
      if (questions.length === 0) {
        this.importError.set('No questions matching the system structure were found. Please check your file content format.');
        this.showToast('No valid questions detected. Check formatting.', 'error');
      } else {
        this.importError.set(null);
        this.importStep.set(2);
      }
    } catch (err: any) {
      this.importError.set(err.message || 'Failed to parse import data');
      this.showToast(err.message || 'Failed to parse import data', 'error');
    }
  }

  async confirmImport() {
    const questions = this.importPreview();
    if (questions.length === 0) return;

    this.importLoading.set(true);
    let successCount = 0;
    const user = this.supabaseService.currentUser();
    if (!user) return;

    let targetCategoryId: string | null = this.importTargetCategoryId() || null;

    // Only use selectedCategoryId if it belongs to this user's role-scoped categories
    // (never silently fall back to flatCategories()[0] from another user)
    const allowedCatIds = new Set(this.roleScopedFlatCategories().map(c => c.id));
    if (targetCategoryId && !allowedCatIds.has(targetCategoryId)) {
      targetCategoryId = null;
    }
    if (!targetCategoryId) {
      const selCat = this.selectedCategoryId();
      if (selCat && allowedCatIds.has(selCat)) {
        targetCategoryId = selCat;
      }
    }

    // Create a new category first if the user filled in the "Or create a new category" input box
    const newCatName = this.importNewCategoryName()?.trim();
    if (newCatName) {
      try {
        const { data: newCat, error: catErr } = await this.supabaseService.db
          .from('question_categories')
          .insert({
            name: newCatName,
            is_global: false,
            created_by: user.id,
            sort_order: this.categories().length
          })
          .select()
          .single();

        if (catErr) throw catErr;
        
        targetCategoryId = newCat.id;
        await this.loadCategories();
      } catch (err: any) {
        console.error('Failed to create category during import:', err);
        this.showToast('Failed to create new category: ' + (err.message || err), 'error');
        this.importLoading.set(false);
        return;
      }
    }

    const CHUNK_SIZE = 25;
    for (let i = 0; i < questions.length; i += CHUNK_SIZE) {
      const chunk = questions.slice(i, i + CHUNK_SIZE);
      const questionsPayload = chunk.map(q => ({
        name: q.name,
        question_text: q.question_text,
        qtype: q.qtype,
        status: 'draft',
        created_by: user.id,
        category_id: targetCategoryId,
        metadata: {
          author_id: user.id,
          author_name: this.supabaseService.currentUserName,
          author_email: user.email,
          tags: q.metadata?.['tags'] || []
        }
      }));

      try {
        const { data: insertedQuestions, error: qErr } = await this.supabaseService.db
          .from('questions')
          .insert(questionsPayload)
          .select('id, name');

        if (qErr) {
          console.error('Batch questions insert error:', qErr);
          continue;
        }

        if (insertedQuestions && insertedQuestions.length > 0) {
          const allAnswersToInsert: any[] = [];
          const tagSyncPromises: Promise<any>[] = [];

          insertedQuestions.forEach((newQ, idx) => {
            const origQ = chunk[idx];
            if (origQ && origQ.answers && origQ.answers.length > 0) {
              origQ.answers.forEach(a => {
                allAnswersToInsert.push({
                  question_id: newQ.id,
                  answer_text: a.answer_text,
                  fraction: a.fraction,
                  feedback: a.feedback
                });
              });
            }

            const importTags = origQ?.metadata?.['tags'] || [];
            if (importTags.length > 0) {
              tagSyncPromises.push(this.supabaseService.syncQuestionTags(newQ.id, importTags));
            }
          });

          if (allAnswersToInsert.length > 0) {
            await this.supabaseService.db.from('answers').insert(allAnswersToInsert);
          }
          if (tagSyncPromises.length > 0) {
            await Promise.allSettled(tagSyncPromises);
          }

          successCount += insertedQuestions.length;
        }
      } catch (err: any) {
        console.error('Batch import chunk error:', err);
      }
    }

    this.showToast(`Imported ${successCount} questions`, 'success');
    this.importLoading.set(false);
    this.showImportModal.set(false);
    this.resetImport();
    await Promise.all([this.loadMyQuestions(), this.loadCategories()]);
  }

  showToast(message: string, type: 'success' | 'error' | 'info' = 'success', detail?: string) {
    // Use PrimeNG MessageService for rich toasts (supports summary + detail)
    const severityMap = { success: 'success', error: 'error', info: 'info' };
    this.messageService.add({
      severity: severityMap[type],
      summary: message,
      detail: detail,
      life: type === 'error' ? 6000 : 4000,
    });
    // Also keep the legacy signal for any template bindings
    this.notification.set({ message, type });
    setTimeout(() => this.notification.set(null), type === 'error' ? 6000 : 4000);
  }

  toggleSelection(id: string) {
    const next = new Set(this.selectedIds());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.selectedIds.set(next);
  }

  toggleSelectAll(event: any) {
    if (event.target.checked) {
      this.selectedIds.set(new Set(this.filteredQuestions().map(q => q.id)));
    } else {
      this.selectedIds.set(new Set());
    }
  }

  isPageSelected() {
    const page = this.paginatedQuestions();
    return page.length > 0 && page.every(q => this.selectedIds().has(q.id));
  }

  toggleSelectPage() {
    const page = this.paginatedQuestions();
    const current = new Set(this.selectedIds());
    const allOnPage = page.length > 0 && page.every(q => current.has(q.id));
    if (allOnPage) {
      page.forEach(q => current.delete(q.id));
    } else {
      page.forEach(q => current.add(q.id));
    }
    this.selectedIds.set(current);
  }

  loadAllQuestionsToView() {
    const totalPages = Math.ceil(this.filteredQuestions().length / this.pageSize());
    this.currentPage.set(Math.max(1, totalPages));
  }

  isAllSelected() {
    return this.filteredQuestions().length > 0 && this.selectedIds().size === this.filteredQuestions().length;
  }

  clearSelection() {
    this.selectedIds.set(new Set());
  }

  setPage(page: number) {
    const total = Math.ceil(this.totalCount() / this.pageSize());
    if (page >= 1 && (total === 0 || page <= total)) {
      if (this.currentPage() !== page) {
        this.currentPage.set(page);
      }
    }
  }

  updatePageSize(size: number) {
    if (this.pageSize() !== size) {
      this.pageSize.set(size);
      this.currentPage.set(1);
    }
  }

  async signOut() {
    await this.supabaseService.auth.signOut();
    this.router.navigate(['/auth']);
  }

  async clearFilters() {
    this.filterKeyword.set('');
    this.debouncedKeyword.set('');
    this.keywordSubject.next('');
    this.filterType.set('');
    this.filterStatus.set('');
    this.filterDateFrom.set('');
    this.filterDateTo.set('');
    this.filterHidden.set(false);
    this.filterMisspelledOnly.set(false);
    this.selectedCategoryId.set(null);
    this.currentPage.set(1);
  }

  toggleHiddenFilter() {
    this.filterHidden.set(!this.filterHidden());
    this.currentPage.set(1);
  }

  toggleMisspelledFilter() {
    const next = !this.filterMisspelledOnly();
    this.filterMisspelledOnly.set(next);
    if (next && !this.spellCheckActive()) {
      this.spellCheckActive.set(true);
    }
    this.currentPage.set(1);
  }

  async selectAllQuestions() {
    // Always select exactly what is visible on screen — no separate DB query
    // This prevents count mismatches between visible rows and selected IDs
    const visibleIds = this.filteredQuestions().map(q => q.id);
    this.selectedIds.set(new Set(visibleIds));
    this.showToast(`Selected all ${visibleIds.length} questions`, 'success');
  }

  async moveSelectedQuestions(categoryId: string) {
    if (!categoryId) return;
    const ids = Array.from(this.selectedIds());
    if (ids.length === 0) return;

    this.loading.set(true);
    try {
      const { data: updatedRows, error } = await this.supabaseService.db
        .from('questions')
        .update({ category_id: categoryId, updated_at: new Date().toISOString() })
        .in('id', ids)
        .select('id');

      if (error) {
        this.showToast('Failed to move questions: ' + error.message, 'error');
        return;
      }

      const movedCount = updatedRows?.length || 0;
      if (movedCount === 0) {
        this.showToast(
          'Could not move selected question(s). Submitted or approved questions cannot be moved by teachers — recall to draft or ask an admin.',
          'error'
        );
        return;
      }

      if (movedCount < ids.length) {
        this.showToast(
          `Moved ${movedCount} of ${ids.length} questions (${ids.length - movedCount} submitted/approved question(s) could not be moved).`,
          'info'
        );
      } else {
        this.showToast(`Moved ${movedCount} question${movedCount === 1 ? '' : 's'}`, 'success');
      }

      this.bulkTargetCategoryId.set('');
      this.bulkTargetParentCategoryId.set('');
      this.bulkTargetSubCategoryId.set('');
      this.clearSelection();
      await Promise.all([
        this.loadMyQuestions(),
        this.loadMyQuestionsCount(),
        this.loadCategories()
      ]);
    } finally {
      this.loading.set(false);
    }
  }

  async bulkDeleteQuestions() {
    const ids = Array.from(this.selectedIds());
    if (!confirm(`Are you sure you want to delete ${ids.length} questions?`)) return;

    let succeeded = 0;
    let failed = 0;
    const reasons: string[] = [];

    for (const id of ids) {
      // If question is pending_teacher_review, recall it first so RLS allows the update
      const { data: qData } = await this.supabaseService.db
        .from('questions')
        .select('status, created_by')
        .eq('id', id)
        .maybeSingle();

      const currentUser = this.supabaseService.currentUser();
      if (qData && qData.created_by !== currentUser?.id) {
        failed++;
        reasons.push('One or more questions were created by another user.');
        continue;
      }

      if (qData?.status === 'pending_teacher_review') {
        const { data: recallData } = await this.supabaseService.db
          .from('questions')
          .update({ status: 'draft' })
          .eq('id', id)
          .select();
        if (recallData && recallData.length > 0) {
          await this.notificationService.retractReviewNotifications(id);
        } else {
          failed++;
          reasons.push('A question is under review and could not be recalled.');
          continue;
        }
      }

      const { data } = await this.supabaseService.db
        .from('questions')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', id)
        .select();

      if (data && data.length > 0) {
        succeeded++;
      } else {
        failed++;
        reasons.push('A question could not be moved to trash (permission denied).');
      }
    }

    if (succeeded > 0) {
      this.showToast(`Moved ${succeeded} question(s) to trash`, 'success');
    }
    if (failed > 0) {
      const uniqueReasons = [...new Set(reasons)];
      this.showToast(
        `${failed} question(s) could not be deleted`,
        'error',
        uniqueReasons.join(' ') || 'Check that you own all selected questions and none are under review.'
      );
    }
    this.clearSelection();
    this.loadMyQuestions();
    this.loadCategories();
  }

  async bulkPurgeQuestions() {
    const ids = Array.from(this.selectedIds());
    if (ids.length === 0) return;

    if (!confirm(`Are you sure you want to PERMANENTLY delete ${ids.length} selected questions? This action cannot be undone.`)) return;

    untracked(() => this.loading.set(true));

    const currentUser = this.supabaseService.currentUser();
    // Track which family IDs we've already processed to avoid double-deleting
    const processedFamilies = new Set<string>();

    try {
      let totalSucceeded = 0;
      let totalFailed = 0;

      for (const id of ids) {
        // Fetch family versions (include status + created_by for permission checks)
        const { data: qData } = await this.supabaseService.db
          .from('questions')
          .select('id, parent_id')
          .eq('id', id)
          .maybeSingle();

        const familyId = qData ? (qData.parent_id || qData.id) : id;

        // Skip if we already processed this family
        if (processedFamilies.has(familyId)) continue;
        processedFamilies.add(familyId);

        const { data: familyVersions } = await this.supabaseService.db
          .from('questions')
          .select('id, parent_id, version, status, created_by')
          .or(`parent_id.eq.${familyId},id.eq.${familyId}`);

        if (familyVersions && familyVersions.length > 0) {
          // First pass: recall any pending versions we own
          for (const ver of familyVersions) {
            if (ver.status === 'pending_teacher_review' && ver.created_by === currentUser?.id) {
              await this.supabaseService.db
                .from('questions')
                .update({ status: 'draft' })
                .eq('id', ver.id);
              await this.notificationService.retractReviewNotifications(ver.id);
            }
          }

          // Second pass: delete only versions we own (skip reviewer-branched copies)
          const sortedVersions = [...familyVersions]
            .filter(ver => ver.created_by === currentUser?.id)
            .sort((a, b) => b.version - a.version);

          let familySucceeded = false;

          for (const ver of sortedVersions) {
            await this.supabaseService.db.from('answers').delete().eq('question_id', ver.id);
            await this.supabaseService.db.from('assignments').delete().eq('question_id', ver.id);
            await this.supabaseService.db.from('notifications').delete().eq('metadata->>question_id', ver.id);

            const { data, error } = await this.supabaseService.db
              .from('questions')
              .delete()
              .eq('id', ver.id)
              .select();

            if (!error && data && data.length > 0) {
              familySucceeded = true;
            }
          }

          if (familySucceeded) {
            totalSucceeded++;
          } else {
            totalFailed++;
          }
        } else {
          totalFailed++;
        }
      }

      if (totalSucceeded > 0) {
        this.showToast(`Permanently deleted ${totalSucceeded} question(s)`, 'success');
      }
      if (totalFailed > 0) {
        this.showToast(
          `${totalFailed} question(s) could not be deleted`,
          'error',
          'Some questions belong to other users or all their versions are owned by a reviewer. Only your own question versions can be permanently removed.'
        );
      }

      this.clearSelection();
      this.loadMyQuestions();
      this.loadCategories();
    } catch (err: any) {
      this.showToast(`Error during bulk purge: ${err.message || err}`, 'error');
    } finally {
      untracked(() => this.loading.set(false));
    }
  }
}
