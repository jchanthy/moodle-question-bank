import { Component, inject, signal, computed, OnInit, OnDestroy, effect, untracked, HostListener, ElementRef, ViewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule, NgIf, NgFor, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SupabaseService, DEFAULT_COMPENSATION_SETTINGS, CompensationSettings } from '../services/supabase.service';
import { ImportExportService, ParsedQuestion, normalizeSpecialGlyphs } from '../services/import-export.service';
import { Router, RouterModule } from '@angular/router';
import { Subject, Subscription, debounceTime, distinctUntilChanged, firstValueFrom } from 'rxjs';
import { NotificationService } from '../services/notification.service';
import { AutoCompleteModule } from 'primeng/autocomplete';
import { ToastModule } from 'primeng/toast';
import { PaginatorModule } from 'primeng/paginator';
import { MessageService } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { SelectModule } from 'primeng/select';
import { MatIcon } from '@angular/material/icon';
import { MatButton } from '@angular/material/button';
import { MatTooltip } from '@angular/material/tooltip';
import { createClient } from '@supabase/supabase-js';
import { environment } from '../../environments/environment';
import { PreTestService, TestRoomAdminItem, RoomParticipantResult } from '../services/pre-test.service';
import { KhmerSpellCheckService, SpellCheckToken, SpellCheckReport, SophatTerm } from '../services/khmer-spellcheck.service';
import { QuestionQualityService } from '../services/question-quality.service';
import { QuestionCollaborationService } from '../services/question-collaboration.service';
import { QuestionReviewDrawerComponent, ReviewDrawerTab } from '../components/question-review-drawer/question-review-drawer';
import { MoodleSyncDialogComponent } from '../components/moodle-sync-dialog/moodle-sync-dialog';
import { MoodleSyncService } from '../services/moodle-sync.service';
import { LoadingIconComponent } from '../components/loading-icon/loading-icon';

interface Question {
  id: string;
  name: string;
  question_text: string;
  qtype: string;
  status: 'draft' | 'pending_review' | 'approved' | 'rejected' | 'testing';
  total_attempts?: number;
  correct_attempts?: number;
  difficulty_index?: number | null;
  discrimination_index?: number | null;
  last_tested_at?: string | null;
  version: number;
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
    approved_at?: string;
    approved_by?: string;
    approved_by_id?: string | null;
    paid_at?: string;
    paid_by?: string;
    settlement_period?: string;
    settlement_notes?: string;
    comments?: { user: string; text: string; date: string }[];
    tags?: string[];
    [key: string]: any;
  };
  created_at: string;
  updated_at?: string;
  approved_at?: string | null;
  approved_by?: string | null;
  created_by: string;
  category_id: string | null;
  parent_id: string | null;
  deleted_at?: string | null;
  id_number?: string | null;
  answers?: any[];
  sequenceNumber?: number;
}

interface Teacher {
  id: string;
  name: string;
  email?: string;
  role?: string;
}

interface TypeCount {
  type: string;
  count: number;
  label: string;
  icon: string;
}

interface Category {
  id: string;
  name: string;
  description?: string;
  parent_id: string | null;
  created_by: string;
  is_global: boolean;
  sort_order: number;
}

@Component({
  selector: 'app-admin-dashboard',
  standalone: true,
  imports: [
    CommonModule, RouterModule, FormsModule,
    AutoCompleteModule, ToastModule, PaginatorModule, ButtonModule,
    DialogModule, SelectModule, MatIcon, QuestionReviewDrawerComponent, MoodleSyncDialogComponent, LoadingIconComponent
  ],
  providers: [MessageService],
  templateUrl: './admin-dashboard.html',
  styleUrl: './admin-dashboard.css'
})
export class AdminDashboardComponent implements OnInit, OnDestroy {
  supabaseService = inject(SupabaseService);
  router = inject(Router);
  messageService = inject(MessageService);
  qualityService = inject(QuestionQualityService);
  collabService = inject(QuestionCollaborationService);
  moodleSyncService = inject(MoodleSyncService);

  showMoodleSyncDialog = signal(false);

  readyQuestionsForMoodleSync = computed(() =>
    this.allQuestions().filter(q => q.status === 'approved')
  );

  onMoodleSyncCompleted(evt: { direction: 'push' | 'pull'; count: number }) {
    if (evt.count > 0) {
      this.loadAllQuestionsData();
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
        this.messageService.add({
          severity: 'error',
          summary: 'Could not open draft',
          detail: res.error || 'Unable to create editable draft.'
        });
        return;
      }
      this.router.navigate(['/teacher/edit-question', res.draftId]);
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Could not open draft',
        detail: err?.message || 'Unable to create editable draft.'
      });
    } finally {
      this.openingDraftId.set(null);
    }
  }

  canQuickUpdateInMoodle(q: Question | null | undefined): boolean {
    return this.moodleSyncService.needsMoodleUpdate(q);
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
        items: [{ id: q.id, name: this.stripHtmlTags(q.question_text || q.name) || q.id, xml }],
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
      this.messageService.add({
        severity: 'success',
        summary: 'Updated in Moodle',
        detail: 'Question updated in place in its linked Moodle category.'
      });
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Moodle update failed',
        detail: err?.message || 'Could not update question in Moodle.'
      });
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
      this.openReviewDrawer(found, 'diff');
      return;
    }
    this.router.navigate(['/teacher/edit-question', evt.id]);
  }

  // Collaborative QA Review & Audit Drawer State
  showReviewDrawer = signal(false);
  activeReviewQuestion = signal<Question | null>(null);
  reviewDrawerTab = signal<ReviewDrawerTab>('quality');
  pendingRoomPinnedQuestionIds = signal<string[]>([]);

  isQuestionFrozen(q: Question | null | undefined): boolean {
    return q?.status === 'approved';
  }

  getAssignedReviewerCount(questionId: string): number {
    const count = new Set(
      this.allAssignments()
        .filter(a => a.question_id === questionId)
        .map(a => a.assigned_to_id)
    ).size;
    return Math.max(1, count);
  }

  openReviewDrawer(q: Question, tab: ReviewDrawerTab = 'quality') {
    this.activeReviewQuestion.set(q);
    this.reviewDrawerTab.set(tab);
    this.showReviewDrawer.set(true);
  }

  async onReviewDrawerStatusChanged(evt: { questionId: string; newStatus: string; message: string }) {
    this.showToast(evt.message, 'success');
    await this.loadAllQuestionsData();
    this.loadQuestionTypeCounts();
    const updated = this.allQuestions().find(item => item.id === evt.questionId) || null;
    if (updated) this.activeReviewQuestion.set(updated);
  }

  async onReviewDrawerBranched(evt: { newQuestionId: string }) {
    this.showReviewDrawer.set(false);
    this.showToast('Created new Draft revision — opening editor.', 'success');
    await this.loadAllQuestionsData();
    this.router.navigate(['/teacher/edit-question', evt.newQuestionId]);
  }
  notificationService = inject(NotificationService);
  preTestService = inject(PreTestService);
  elementRef = inject(ElementRef);
  spellCheckService = inject(KhmerSpellCheckService);

  // Khmer Spell Check State
  spellCheckActive = signal(true);
  spellCheckReport = signal<SpellCheckReport | null>(null);
  choiceSpellReport = signal<SpellCheckReport | null>(null);
  activeSpellSuggestion = signal<{ token: SpellCheckToken; x: number; y: number; suggestions: string[]; isChoice?: boolean; side?: 'left' | 'right'; cursorPos?: number } | null>(null);
  private lastActiveTextarea: HTMLTextAreaElement | null = null;
  dismissedSpellWord: string | null = null;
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

  // Draggable popup support
  isDraggingPopup = false;
  dragStartX = 0;
  dragStartY = 0;
  popupStartX = 0;
  popupStartY = 0;

  spellUndoHistory: string[] = [];
  choiceSpellUndoHistory: string[] = [];
  questionSpellCache = new Map<string, { count: number; report: SpellCheckReport }>();
  autoFixAllInProgress = signal(false);

  spellCheckErrorsCount = computed(() => this.spellCheckReport()?.errorCount || 0);
  choiceSpellErrorsCount = computed(() => this.choiceSpellReport()?.errorCount || 0);
  
  @ViewChild('notificationContainer') notificationContainer?: ElementRef;
  @ViewChild('qaToolsContainer') qaToolsContainer?: ElementRef;
  @ViewChild('headerMenuContainer') headerMenuContainer?: ElementRef;
  @ViewChild('profileMenuContainer') profileMenuContainer?: ElementRef;
  
  showNotifications = signal(false);
  showQaToolsMenu = signal(false);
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
    if (this.qaToolsContainer) {
      const clickedInsideQa = this.qaToolsContainer.nativeElement.contains(event.target);
      if (!clickedInsideQa) {
        this.showQaToolsMenu.set(false);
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
        !target.closest('.inline-edit-textarea') &&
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
        !target.closest('.inline-edit-choice-textarea') &&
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
  onDocumentMouseUp(event: MouseEvent) {
    const target = event.target as HTMLElement;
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
  onDocumentDoubleClick(event: MouseEvent) {
    if (this.clickEditTimer) {
      clearTimeout(this.clickEditTimer);
      this.clickEditTimer = null;
    }
  }

  onQuestionTextClick(q: Question, event: MouseEvent) {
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

  onChoiceTextClick(ans: any, event: MouseEvent) {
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

    if (!/[\u1780-\u17FF\w]/.test(raw)) {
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
    } catch {
      // Ignore selection errors
    }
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
      
      // Clear standard search fields instantly
      this.filterSearch.set('');
      this.debouncedSearch.set('');
      this.searchSubject.next('');
      
      this.showCommandPalette.set(true);
      
      // Auto focus palette input
      setTimeout(() => {
        const el = document.getElementById('palette-search-input');
        if (el) el.focus();
      }, 50);
    }

    // ArrowLeft / ArrowRight pagination shortcuts on Question Bank view
    const isModalOpen =
      this.showCommandPalette() ||
      this.showReviewDrawer() ||
      this.showNotifications() ||
      this.showQaToolsMenu();

    if (this.currentView() === 'questions' && !isEditing && !isModalOpen && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.key === 'ArrowRight' && this.safeCurrentPage() < this.totalPages()) {
        event.preventDefault();
        this.onAdminPageChange(this.safeCurrentPage() + 1, true);
        return;
      }
      if (event.key === 'ArrowLeft' && this.safeCurrentPage() > 1) {
        event.preventDefault();
        this.onAdminPageChange(this.safeCurrentPage() - 1, true);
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
        this.filterSearch.set('');
        this.debouncedSearch.set('');
        this.searchSubject.next('');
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

  @HostListener('window:scroll', [])
  onWindowScroll() {
    const currentY = window.scrollY || document.documentElement.scrollTop || 0;
    if (Date.now() < this.ignoreNavbarScrollUntil) {
      this.lastScrollY = currentY;
      return;
    }
    if (currentY < 80 || this.showNotifications() || this.showQaToolsMenu()) {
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
        this.onAdminPageChange(pageNum, true);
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
        
        // Apply filter keyword search specifically to that question number
        this.filterSearch.set(`#${qNum}`);
        this.debouncedSearch.set(`#${qNum}`);
        this.searchSubject.next(`#${qNum}`);
        this.currentPage.set(1);
        this.scrollToQuestion(targetQ.id);
        
        this.showToast(`Found Question #${qNum}`, 'success');
      } else {
        this.showToast(`Question #${qNum} not found in this view`, 'error');
      }
      this.showCommandPalette.set(false);
      return;
    }

    // Otherwise, treat it as general keyword search
    this.filterSearch.set(this.paletteQuery());
    this.debouncedSearch.set(this.paletteQuery());
    this.searchSubject.next(this.paletteQuery());
    this.currentPage.set(1);
    this.showToast(`Searching for "${this.paletteQuery()}"`, 'info');
    this.showCommandPalette.set(false);
  }

  scrollToQuestion(qId: string) {
    this.lastEditedId.set(qId);
    this.isNavbarHidden.set(true);
    this.ignoreNavbarScrollUntil = Date.now() + 900;

    // Align the top of the chosen question card cleanly into view so its header & question text are always visible
    const performScroll = (behavior: ScrollBehavior) => {
      const el = document.getElementById('question-card-' + qId);
      if (el) {
        el.scrollIntoView({ behavior, block: 'start' });
      }
    };

    // First smooth scroll once Angular renders the target page
    setTimeout(() => performScroll('smooth'), 60);
    // Second snap check after any async images/choices settle
    setTimeout(() => {
      this.ignoreNavbarScrollUntil = Date.now() + 500;
      performScroll('auto');
    }, 420);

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

  importExportService = inject(ImportExportService);
  today = new Date();

  // Raw data (unfiltered)
  allPendingQuestions = signal<Question[]>([]);
  allApprovedQuestions = signal<Question[]>([]);
  allRejectedQuestions = signal<Question[]>([]);
  allDraftQuestions = signal<Question[]>([]);
  allQuestions = signal<Question[]>([]);
  allAssignments = signal<{question_id: string, assigned_to_id: string}[]>([]);

  loading = signal(true);
  questionTypeCounts = signal<TypeCount[]>([]);
  totalQuestions = signal(0);
  // Question Types summary dialog (moved out of the main page to reduce clutter)
  showTypeSummaryModal = signal(false);
  /** Top question types shown as compact chips in the summary strip */
  topQuestionTypes = computed(() => this.questionTypeCounts().slice(0, 4));
  /** Active qtype filter info (for showing the active chip in the summary strip) */
  activeQtypeInfo = computed(() => {
    const t = this.filterQtype();
    return t ? this.questionTypeCounts().find(tc => tc.type === t) || null : null;
  });
  // Tabs (extended with 'moodle' for Step 3: In Moodle)
  readonly testPoolEnabled = environment.features.testPool;
  activeTab = signal<'pending' | 'approved' | 'moodle' | 'rejected' | 'draft' | 'testing'>(
    (() => {
      const saved = sessionStorage.getItem('admin_active_tab') as any;
      if (saved === 'testing' && !environment.features.testPool) return 'pending';
      return saved || 'pending';
    })()
  );

  // --- REDESIGNED REVIEW & RELEASE WORKFLOW STATE ---
  reviewStudentView = signal(false);
  adminStudentPicked = signal<Set<number>>(new Set());
  adminStudentMatchPicks = signal<Record<number, string>>({});
  adminStudentDdwtosSlots = signal<Record<number, string>>({});
  adminDraggingDdwtosWord = signal<string | null>(null);
  adminStudentDdImageZones = signal<Record<number, string>>({});
  adminDraggingDdImageItem = signal<string | null>(null);
  ddImageDims = signal<Record<string, { w: number; h: number }>>({});
  adminStudentChecked = signal(false);

  resetAdminStudentTry() {
    this.adminStudentPicked.set(new Set());
    this.adminStudentMatchPicks.set({});
    this.adminStudentDdwtosSlots.set({});
    this.adminDraggingDdwtosWord.set(null);
    this.adminStudentDdImageZones.set({});
    this.adminDraggingDdImageItem.set(null);
    this.adminStudentChecked.set(false);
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
          label: this.stripHtmlTags(ans?.answer_text || '').trim(),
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
        label: this.stripHtmlTags(ans?.answer_text || '').trim(),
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

  isAdminDdImageItemPlaced(label: string): boolean {
    return Object.values(this.adminStudentDdImageZones()).includes(label);
  }

  onAdminDdImageDragStart(label: string, evt: DragEvent) {
    this.adminDraggingDdImageItem.set(label);
    evt.dataTransfer?.setData('text/plain', label);
  }

  onAdminDdImageDrop(zoneIdx: number, evt: DragEvent) {
    evt.preventDefault();
    const label = evt.dataTransfer?.getData('text/plain') || this.adminDraggingDdImageItem();
    this.adminDraggingDdImageItem.set(null);
    if (!label) return;
    this.adminStudentChecked.set(false);
    this.adminStudentDdImageZones.set({
      ...this.adminStudentDdImageZones(),
      [zoneIdx]: label
    });
  }

  placeAdminDdImageItem(q: Question, label: string) {
    this.adminStudentChecked.set(false);
    const zones = this.getDdImageDropZones(q);
    const current = this.adminStudentDdImageZones();
    const emptyZone = zones.find(z => !current[z.idx]);
    if (!emptyZone) return;
    this.adminStudentDdImageZones.set({
      ...current,
      [emptyZone.idx]: label
    });
  }

  clearAdminDdImageZone(zoneIdx: number) {
    this.adminStudentChecked.set(false);
    const next = { ...this.adminStudentDdImageZones() };
    delete next[zoneIdx];
    this.adminStudentDdImageZones.set(next);
  }

  getDdwtosSegments(q: Question | null | undefined): Array<{ type: 'text'; text: string } | { type: 'slot'; slotNo: number }> {
    if (!q) return [];
    const raw = this.stripHtmlTags(q.question_text || q.name || '');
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
    return this.stripHtmlTags(ans?.answer_text || '').trim();
  }

  isDdwtosWordPlaced(word: string): boolean {
    return Object.values(this.adminStudentDdwtosSlots()).includes(word);
  }

  onAdminDdwtosDragStart(word: string, evt: DragEvent) {
    this.adminDraggingDdwtosWord.set(word);
    evt.dataTransfer?.setData('text/plain', word);
  }

  onAdminDdwtosDrop(slotNo: number, evt: DragEvent) {
    evt.preventDefault();
    const word = evt.dataTransfer?.getData('text/plain') || this.adminDraggingDdwtosWord();
    this.adminDraggingDdwtosWord.set(null);
    if (!word) return;
    this.adminStudentChecked.set(false);
    this.adminStudentDdwtosSlots.set({
      ...this.adminStudentDdwtosSlots(),
      [slotNo]: word
    });
  }

  placeAdminDdwtosWord(q: Question, word: string) {
    this.adminStudentChecked.set(false);
    const slots = this.getDdwtosSegments(q).filter((s): s is { type: 'slot'; slotNo: number } => s.type === 'slot');
    const current = this.adminStudentDdwtosSlots();
    const emptySlot = slots.find(s => !current[s.slotNo]);
    if (!emptySlot) return;
    this.adminStudentDdwtosSlots.set({
      ...current,
      [emptySlot.slotNo]: word
    });
  }

  clearAdminDdwtosSlot(slotNo: number) {
    this.adminStudentChecked.set(false);
    const next = { ...this.adminStudentDdwtosSlots() };
    delete next[slotNo];
    this.adminStudentDdwtosSlots.set(next);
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

  setAdminStudentMatchPick(idx: number, val: string) {
    this.adminStudentChecked.set(false);
    this.adminStudentMatchPicks.set({
      ...this.adminStudentMatchPicks(),
      [idx]: val || ''
    });
  }

  hasAdminStudentInput(q: Question): boolean {
    if (q.qtype === 'match' || q.qtype === 'matching') {
      const picks = this.adminStudentMatchPicks();
      return Object.values(picks).some(v => !!v);
    }
    if (q.qtype === 'ddwtos' || q.qtype === 'gapselect') {
      const slots = this.adminStudentDdwtosSlots();
      return Object.values(slots).some(v => !!v);
    }
    if (q.qtype === 'ddimageortext' || q.qtype === 'ddmarker') {
      const zones = this.adminStudentDdImageZones();
      return Object.values(zones).some(v => !!v);
    }
    return this.adminStudentPicked().size > 0;
  }

  isAdminMultiAnswer(q: Question): boolean {
    if (q.qtype === 'truefalse') return false;
    const singleVal = (q as any).single ?? (q.metadata as any)?.['single'];
    if (q.qtype === 'multichoice' && singleVal === false) return true;
    return (q.answers || []).filter((a: any) => Number(a?.fraction || 0) > 0).length > 1;
  }

  toggleAdminStudentChoice(q: Question, idx: number) {
    if (!this.reviewStudentView()) return;
    this.adminStudentChecked.set(false);
    const next = new Set(this.adminStudentPicked());
    if (this.isAdminMultiAnswer(q)) {
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
    } else {
      next.clear();
      next.add(idx);
    }
    this.adminStudentPicked.set(next);
  }

  getAdminStudentScore(q: Question): number {
    if (q.qtype === 'ddimageortext' || q.qtype === 'ddmarker') {
      const zones = this.getDdImageDropZones(q);
      if (zones.length === 0) return 0;
      const placed = this.adminStudentDdImageZones();
      let correct = 0;
      for (const z of zones) {
        if ((placed[z.idx] || '').trim() === z.label) correct++;
      }
      return Math.round((correct / zones.length) * 100);
    }
    if (q.qtype === 'ddwtos' || q.qtype === 'gapselect') {
      const slots = this.getDdwtosSegments(q).filter((s): s is { type: 'slot'; slotNo: number } => s.type === 'slot');
      if (slots.length === 0) return 0;
      const placed = this.adminStudentDdwtosSlots();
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
      const picks = this.adminStudentMatchPicks();
      let correct = 0;
      for (const p of pairs) {
        if ((picks[p.idx] || '') === p.answerText) correct++;
      }
      return Math.round((correct / pairs.length) * 100);
    }
    const answers = q.answers || [];
    let total = 0;
    for (const idx of this.adminStudentPicked()) {
      total += this.normalizeFractionPercent(answers[idx]?.fraction, answers);
    }
    return Math.max(0, Math.min(100, Math.round(total * 100) / 100));
  }
  reviewProblemsOnly = signal(false);
  reviewCurrentId = signal<string | null>(sessionStorage.getItem('admin_review_current_id'));
  reviewSendingBack = signal(false);
  reviewBackReasons = signal<Record<string, boolean>>({});
  readonly reviewBackReasonNames = ['Unclear wording', 'Wrong answer key', 'Spelling', 'Scores', 'Other'];
  reviewBackNote = signal('');
  reviewActionBusy = signal(false);
  reviewActionBanner = signal<{
    message: string;
    undoQuestionId: string | null;
    previousStatus: Question['status'] | null;
    previousMetadata?: any;
  } | null>(null);

  releaseSkippedIds = signal<Set<string>>(new Set());
  releaseSelectedExam = signal<string>('');
  releaseExamOptions = signal<{ value: string; label: string; courseId?: number }[]>([]);
  releaseLoadingExams = signal(false);
  releaseMoodleCmid = signal<number>(0);
  releaseMoodleCategories = signal<{ id: number; name: string; fullPath?: string; depth?: number; questioncount: number }[]>([]);
  releaseSelectedCategoryId = signal<number>(0);
  releaseLoadingCategories = signal(false);
  releaseBusy = signal(false);
  showPretestRoomsPanel = signal(false);

  /** Latest version per question family (unfiltered by status) */
  latestQuestions = computed(() => {
    const familyMap = new Map<string, Question>();
    for (const q of this.allQuestions()) {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    }
    return Array.from(familyMap.values());
  });

  isReleasedToMoodle(q: Question): boolean {
    return q.status === 'approved' && !!(q.metadata?.['moodle_released_exam'] || q.metadata?.['moodle_synced_at']);
  }

  /** Step 1: Pending review queue with teacher, category, and "only with problems" filters */
  reviewQueue = computed(() => {
    let list = this.latestQuestions().filter(q => q.status === 'pending_review');
    if (this.filterTeacher()) {
      const teacher = this.filterTeacher();
      list = list.filter(q => this.matchesTeacherFilter(q, teacher));
    }
    if (this.filterCategory()) {
      const branchIds = this.getCategoryBranchIds(this.filterCategory());
      list = list.filter(q => !!q.category_id && branchIds.has(q.category_id));
    }
    if (this.reviewProblemsOnly()) {
      list = list.filter(q => this.getReviewChecks(q).some(c => !c.good));
    }
    return list;
  });

  /** Active question in Step 1 */
  currentReviewQuestion = computed<Question | null>(() => {
    const list = this.reviewQueue();
    if (list.length === 0) return null;
    const curId = this.reviewCurrentId();
    if (curId) {
      const found = list.find(q => q.id === curId);
      if (found) return found;
    }
    return list[0];
  });

  currentReviewIndex = computed(() => {
    const list = this.reviewQueue();
    const cur = this.currentReviewQuestion();
    if (!cur) return 0;
    const idx = list.findIndex(q => q.id === cur.id);
    return idx >= 0 ? idx : 0;
  });

  currentReviewChecks = computed(() => {
    const q = this.currentReviewQuestion();
    return q ? this.getReviewChecks(q) : [];
  });

  currentReviewProblemCount = computed(() =>
    this.currentReviewChecks().filter(c => !c.good).length
  );

  /** Step 2: Approved questions ready to release to Moodle */
  releaseFilterSearch = signal<string>('');
  releaseFilterTeacher = signal<string>('');
  releaseFilterQtype = signal<string>('');
  releaseFilterCategory = signal<string>('');

  readyToReleaseQuestions = computed(() =>
    this.latestQuestions().filter(q => q.status === 'approved' && !this.isReleasedToMoodle(q))
  );

  releaseAvailableQtypes = computed<string[]>(() => {
    const types = new Set<string>();
    for (const q of this.readyToReleaseQuestions()) {
      if (q.qtype) types.add(q.qtype);
    }
    return Array.from(types).sort((a, b) =>
      this.getQuestionTypeDisplay(a).localeCompare(this.getQuestionTypeDisplay(b))
    );
  });

  filteredReadyToReleaseQuestions = computed(() => {
    let list = this.readyToReleaseQuestions();
    const qText = this.releaseFilterSearch().trim().toLowerCase();
    if (qText) {
      list = list.filter(q =>
        this.stripHtmlTags(q.question_text || q.name || '').toLowerCase().includes(qText) ||
        (q.name || '').toLowerCase().includes(qText)
      );
    }
    const teacher = this.releaseFilterTeacher();
    if (teacher) {
      list = list.filter(q => this.matchesTeacherFilter(q, teacher));
    }
    const qtype = this.releaseFilterQtype();
    if (qtype) {
      list = list.filter(q => q.qtype === qtype);
    }
    const catId = this.releaseFilterCategory();
    if (catId) {
      const branchIds = this.getCategoryBranchIds(catId);
      list = list.filter(q => !!q.category_id && branchIds.has(q.category_id));
    }
    return list;
  });

  hasActiveReleaseFilters = computed(() =>
    !!(
      this.releaseFilterSearch().trim() ||
      this.releaseFilterTeacher() ||
      this.releaseFilterQtype() ||
      this.releaseFilterCategory()
    )
  );

  allFilteredReleaseChecked = computed(() => {
    const filtered = this.filteredReadyToReleaseQuestions();
    if (filtered.length === 0) return false;
    const skipped = this.releaseSkippedIds();
    return filtered.every(q => !skipped.has(q.id));
  });

  someFilteredReleaseChecked = computed(() => {
    const filtered = this.filteredReadyToReleaseQuestions();
    if (filtered.length === 0) return false;
    const skipped = this.releaseSkippedIds();
    const tickedCount = filtered.filter(q => !skipped.has(q.id)).length;
    return tickedCount > 0 && tickedCount < filtered.length;
  });

  clearReleaseFilters() {
    this.releaseFilterSearch.set('');
    this.releaseFilterTeacher.set('');
    this.releaseFilterQtype.set('');
    this.releaseFilterCategory.set('');
    this.listPage.set(1);
  }

  checkAllReleaseQuestions() {
    const next = new Set(this.releaseSkippedIds());
    for (const q of this.filteredReadyToReleaseQuestions()) {
      next.delete(q.id);
    }
    this.releaseSkippedIds.set(next);
  }

  clearAllReleaseQuestions() {
    const next = new Set(this.releaseSkippedIds());
    for (const q of this.readyToReleaseQuestions()) {
      next.add(q.id);
    }
    this.releaseSkippedIds.set(next);
  }

  toggleAllFilteredReleaseQuestions() {
    if (this.allFilteredReleaseChecked()) {
      const next = new Set(this.releaseSkippedIds());
      for (const q of this.filteredReadyToReleaseQuestions()) {
        next.add(q.id);
      }
      this.releaseSkippedIds.set(next);
    } else {
      this.checkAllReleaseQuestions();
    }
  }

  chosenReleaseQuestions = computed(() => {
    const skipped = this.releaseSkippedIds();
    return this.readyToReleaseQuestions().filter(q => !skipped.has(q.id));
  });

  canReleaseToMoodle = computed(() =>
    this.chosenReleaseQuestions().length > 0 &&
    !!this.releaseSelectedExam() &&
    this.releaseMoodleCmid() > 0 &&
    this.releaseSelectedCategoryId() > 0 &&
    !this.releaseLoadingCategories() &&
    !this.releaseBusy()
  );

  /** Step 3: Released to Moodle */
  inMoodleQuestions = computed(() =>
    this.latestQuestions().filter(q => this.isReleasedToMoodle(q))
  );

  /** Side list views */
  sentBackQuestions = computed(() =>
    this.latestQuestions().filter(q => q.status === 'rejected')
  );

  testPoolQuestions = computed(() =>
    this.latestQuestions().filter(q => q.status === 'testing')
  );

  draftFilterTeacher = signal<string>('');
  draftFilterQtype = signal<string>('');
  draftFilterCategory = signal<string>('');

  teacherDraftQuestions = computed(() =>
    this.latestQuestions().filter(q => q.status === 'draft')
  );

  draftAvailableQtypes = computed<string[]>(() => {
    const types = new Set<string>();
    for (const q of this.teacherDraftQuestions()) {
      if (q.qtype) types.add(q.qtype);
    }
    return Array.from(types).sort((a, b) =>
      this.getQuestionTypeDisplay(a).localeCompare(this.getQuestionTypeDisplay(b))
    );
  });

  filteredTeacherDraftQuestions = computed(() => {
    let list = this.teacherDraftQuestions();
    const teacher = this.draftFilterTeacher();
    if (teacher) {
      list = list.filter(q => this.matchesTeacherFilter(q, teacher));
    }
    const qtype = this.draftFilterQtype();
    if (qtype) {
      list = list.filter(q => q.qtype === qtype);
    }
    const catId = this.draftFilterCategory();
    if (catId) {
      const branchIds = this.getCategoryBranchIds(catId);
      list = list.filter(q => !!q.category_id && branchIds.has(q.category_id));
    }
    return list;
  });

  clearDraftFilters() {
    this.draftFilterTeacher.set('');
    this.draftFilterQtype.set('');
    this.draftFilterCategory.set('');
    this.listPage.set(1);
  }

  /** Normalize answer fraction to percentage (handles both 0..1 and 0..100 scales) */
  normalizeFractionPercent(raw: any, allAnswers?: any[]): number {
    const n = Number(raw || 0);
    if (!Number.isFinite(n) || n === 0) return 0;
    const maxAbs = Math.max(
      Math.abs(n),
      ...(allAnswers || []).map(a => Math.abs(Number(a?.fraction || 0)))
    );
    return maxAbs <= 1.001 ? n * 100 : n;
  }

  formatChoiceStatus(ans: any, allAnswers?: any[]): string {
    const pct = this.normalizeFractionPercent(ans?.fraction, allAnswers);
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

  getReviewChecks(q: Question): { good: boolean; tag: string; text: string; reason: string }[] {
    const spellErrors = this.getQuestionSpellErrors(q);
    const answers = q.answers || [];
    const plainTitle = this.stripHtmlTags(q.question_text || q.name || '');
    const lowerTitle = plainTitle.toLowerCase();

    const isAnswerFilled = (a: any): boolean => {
      const raw = String(a?.answer_text || '');
      return this.stripHtmlTags(raw).length > 0 || /<img\s/i.test(raw);
    };

    const needsAnswers = q.qtype !== 'essay' && q.qtype !== 'description';
    const hasInlineCloze = (q.qtype === 'cloze' || q.qtype === 'multianswer') && /\{\d*:[A-Z_]+:[^}]+\}/i.test(q.question_text || '');
    const emptyAnswerCount = answers.filter(a => !isAnswerFilled(a)).length;
    const missingAllAnswers = needsAnswers && !hasInlineCloze && answers.length === 0;
    const hasBlankAnswers = needsAnswers && emptyAnswerCount > 0;
    const contentOk = !!plainTitle && !missingAllAnswers && !hasBlankAnswers;

    const positiveAnswers = answers.filter(a => Number(a?.fraction || 0) > 0 && isAnswerFilled(a));
    const sumPct = positiveAnswers.reduce(
      (acc, a) => acc + this.normalizeFractionPercent(a?.fraction, answers),
      0
    );
    const needsScoreCheck = ['multichoice', 'truefalse', 'shortanswer', 'numerical', 'cloze', 'multianswer'].includes(q.qtype) && !hasInlineCloze;
    const hasCorrectAnswer = !needsScoreCheck || positiveAnswers.length > 0;
    const scoreFull = !needsScoreCheck || (positiveAnswers.length > 0 && sumPct >= 99.5);

    const manyCorrect = positiveAnswers.length > 1;
    const mentionsMultiple =
      !manyCorrect ||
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
    const hasTags = (q.metadata?.tags?.length || 0) > 0;
    const catAndTagsOk = hasCat && hasTags;

    const raw: { good: boolean; text: string; reason: string }[] = [
      {
        good: contentOk,
        text: contentOk
          ? 'Question and answers are written'
          : (!plainTitle
              ? 'Missing question text'
              : missingAllAnswers
                ? 'No answers added — add answers before approving'
                : `${emptyAnswerCount} ${emptyAnswerCount === 1 ? 'answer is' : 'answers are'} empty — fill in or remove blank choices`),
        reason: 'Wrong answer key'
      },
      {
        good: spellErrors === 0,
        text: spellErrors === 0
          ? 'No spelling errors found'
          : `${spellErrors} spelling ${spellErrors === 1 ? 'error' : 'errors'}, marked in the question`,
        reason: 'Spelling'
      },
      {
        good: scoreFull,
        text: scoreFull
          ? (needsScoreCheck ? 'Correct answers add up to 100%' : 'Answer structure looks good')
          : (!hasCorrectAnswer
              ? 'No correct answer marked — mark at least one correct answer'
              : `Correct answers add up to ${Math.round(sumPct)}%. Moodle needs at least 100%`),
        reason: !hasCorrectAnswer ? 'Wrong answer key' : 'Scores'
      }
    ];

    if (q.qtype === 'multichoice' && positiveAnswers.length > 0) {
      raw.push({
        good: mentionsMultiple,
        text: manyCorrect
          ? (mentionsMultiple
              ? 'Tells students to choose more than one answer'
              : `Has ${positiveAnswers.length} correct answers, but does not tell students`)
          : 'Has one correct answer',
        reason: 'Unclear wording'
      });
    }

    raw.push({
      good: catAndTagsOk,
      text: catAndTagsOk
        ? 'Has a category and tags'
        : (!hasCat && !hasTags ? 'Missing category and tags' : !hasCat ? 'Missing a category' : 'Missing tags'),
      reason: 'Other'
    });

    return raw.map(item => ({
      ...item,
      tag: item.good ? 'OK' : 'Fix'
    }));
  }

  stripHtmlTags(html: string | undefined | null): string {
    return (html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  }

  private redesignSpellHtmlCache = new Map<string, string>();
  private redesignSpellCacheVersion = -1;

  getRedesignSpellHtml(html: string | undefined): string {
    const ver = this.spellCheckVersion();
    if (!html) return '';
    if (!this.spellCheckActive() || !this.spellCheckService.isLoaded()) {
      return html;
    }
    if (!/[\u1780-\u17FF]/.test(html)) {
      return html;
    }
    if (this.redesignSpellCacheVersion !== ver) {
      this.redesignSpellHtmlCache.clear();
      this.redesignSpellCacheVersion = ver;
    }
    const cached = this.redesignSpellHtmlCache.get(html);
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

    if (this.redesignSpellHtmlCache.size > 500) {
      this.redesignSpellHtmlCache.clear();
    }
    this.redesignSpellHtmlCache.set(html, result);
    return result;
  }

  getQuestionTypeDisplay(qtype: string): string {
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
    return map[qtype] || this.typeLabels[qtype]?.label || qtype;
  }

  getQuestionAuthorDisplay(q: Question): string {
    const name = q.metadata?.author_name || 'Teacher';
    const email = q.metadata?.author_email;
    return email ? `${name} (${email})` : name;
  }

  getQuestionReviewerSummary(q: Question): string {
    const teachers = this.getAssignedTeachers(q.id);
    if (!teachers.length) return 'No reviewer assigned.';
    return `Reviewer: ${teachers.map(t => t.name).join(', ')}.`;
  }

  getQuestionRejectionInfo(q: Question): string {
    if (q.metadata?.['rejection_reason']) return String(q.metadata['rejection_reason']);
    const comments = q.metadata?.comments || [];
    if (comments.length > 0) return comments[comments.length - 1].text;
    return 'Revision requested';
  }

  approvalAuditMap = signal<Record<string, { actor_name: string; created_at: string }>>({});
  private approverProfileMap = signal<Record<string, string>>({});

  getQuestionApprovedBy(q: Question): string {
    const meta = q.metadata || {};
    if (meta['approved_by']) return String(meta['approved_by']);
    const audit = this.approvalAuditMap()[q.id];
    if (audit?.actor_name) return audit.actor_name;
    if (q.approved_by) {
      const fromProfiles = this.approverProfileMap()[q.approved_by];
      if (fromProfiles) return fromProfiles;
      const teacher = this.availableTeachers().find(t => t.id === q.approved_by);
      if (teacher?.name) return teacher.name;
    }
    const reviews: any[] = Array.isArray(meta['reviews']) ? meta['reviews'] : [];
    const approvedReview = reviews.find(r => r?.decision === 'approved' && r?.reviewer_name);
    if (approvedReview?.reviewer_name) return String(approvedReview.reviewer_name);
    if (meta['reviewed_by']) return String(meta['reviewed_by']);
    if (meta['modified_by']) return String(meta['modified_by']);
    if (meta['author_name']) return String(meta['author_name']);
    return '—';
  }

  getQuestionApprovedAt(q: Question): string | null {
    const meta = q.metadata || {};
    if (meta['approved_at']) return String(meta['approved_at']);
    if (q.approved_at) return String(q.approved_at);
    const audit = this.approvalAuditMap()[q.id];
    if (audit?.created_at) return audit.created_at;
    const reviews: any[] = Array.isArray(meta['reviews']) ? meta['reviews'] : [];
    const approvedReview = reviews.find(r => r?.decision === 'approved' && r?.reviewed_at);
    if (approvedReview?.reviewed_at) return String(approvedReview.reviewed_at);
    return q.updated_at || null;
  }

  private extractApproverFromNotificationMessage(message?: string | null): string | null {
    if (!message) return null;
    const match = message.match(/^(.+?)\s+(?:has\s+)?approved\b/i);
    return match?.[1]?.trim() || null;
  }

  private async loadApprovalAuditLookup(questions: Question[]) {
    const approvedQuestions = questions.filter(q => q.status === 'approved' && !q.metadata?.['approved_by']);
    if (approvedQuestions.length === 0) return;

    const missingIds = approvedQuestions.map(q => q.id);
    const map: Record<string, { actor_name: string; created_at: string }> = {
      ...this.approvalAuditMap()
    };

    // 1. Resolve top-level approved_by UUIDs via profiles table
    const approverIds = Array.from(
      new Set(approvedQuestions.map(q => q.approved_by).filter((id): id is string => !!id))
    );
    if (approverIds.length > 0) {
      try {
        const { data: profiles } = await this.supabaseService.db
          .from('profiles')
          .select('id, full_name, email')
          .in('id', approverIds);
        if (profiles && profiles.length > 0) {
          const nextProfiles = { ...this.approverProfileMap() };
          for (const p of profiles as any[]) {
            if (p.id) {
              nextProfiles[p.id] = p.full_name || p.email?.split('@')[0] || 'Admin';
            }
          }
          this.approverProfileMap.set(nextProfiles);
        }
      } catch {
        // Safe fallback
      }
    }

    // 2. Check question_audit_logs for any transition into 'approved'
    try {
      const chunkSize = 200;
      for (let i = 0; i < missingIds.length; i += chunkSize) {
        const chunk = missingIds.slice(i, i + chunkSize);
        const { data, error } = await this.supabaseService.db
          .from('question_audit_logs')
          .select('question_id, actor_name, created_at')
          .in('question_id', chunk)
          .eq('to_status', 'approved')
          .order('created_at', { ascending: false });

        if (error || !data) continue;
        for (const row of data as any[]) {
          if (row.question_id && !map[row.question_id] && row.actor_name) {
            map[row.question_id] = {
              actor_name: row.actor_name,
              created_at: row.created_at
            };
          }
        }
      }
    } catch {
      // Safe fallback if question_audit_logs table is unavailable
    }

    // 3. Check question_reviews for approved decisions on remaining questions
    const afterAuditIds = missingIds.filter(id => !map[id]);
    if (afterAuditIds.length > 0) {
      try {
        const chunkSize = 200;
        for (let i = 0; i < afterAuditIds.length; i += chunkSize) {
          const chunk = afterAuditIds.slice(i, i + chunkSize);
          const { data, error } = await this.supabaseService.db
            .from('question_reviews')
            .select('question_id, reviewer_name, reviewed_at')
            .in('question_id', chunk)
            .eq('decision', 'approved')
            .order('reviewed_at', { ascending: false });

          if (error || !data) continue;
          for (const row of data as any[]) {
            if (row.question_id && !map[row.question_id] && row.reviewer_name) {
              map[row.question_id] = {
                actor_name: row.reviewer_name,
                created_at: row.reviewed_at
              };
            }
          }
        }
      } catch {
        // Safe fallback if question_reviews table is unavailable
      }
    }

    // 4. Fallback to historical question_approved notifications (covers approvals prior to audit logs)
    const remainingSet = new Set(missingIds.filter(id => !map[id]));
    if (remainingSet.size > 0) {
      try {
        const { data, error } = await this.supabaseService.db
          .from('notifications')
          .select('metadata, message, created_at')
          .eq('type', 'question_approved')
          .order('created_at', { ascending: false })
          .limit(1000);

        if (!error && data) {
          for (const row of data as any[]) {
            const qid = row.metadata?.question_id;
            if (!qid || !remainingSet.has(qid) || map[qid]) continue;
            const approver =
              row.metadata?.reviewed_by ||
              this.extractApproverFromNotificationMessage(row.message);
            if (approver) {
              map[qid] = {
                actor_name: String(approver),
                created_at: row.created_at
              };
            }
          }
        }
      } catch {
        // Safe fallback
      }
    }

    this.approvalAuditMap.set(map);
  }

  // Table Pagination State (shared across Release, In Moodle, Sent back, Test pool, Teacher drafts)
  readonly listPageSizeOptions = [5, 10, 20, 50, 100];
  listPage = signal<number>(1);
  listPageSize = signal<number>(
    (() => {
      try {
        const saved = typeof localStorage !== 'undefined' ? Number(localStorage.getItem('admin_list_page_size')) : NaN;
        return [5, 10, 20, 50, 100].includes(saved) ? saved : 10;
      } catch {
        return 10;
      }
    })()
  );

  activeTableQuestions = computed<Question[]>(() => {
    switch (this.activeTab()) {
      case 'approved':
        return this.filteredReadyToReleaseQuestions();
      case 'moodle':
        return this.inMoodleQuestions();
      case 'rejected':
        return this.sentBackQuestions();
      case 'testing':
        return this.testPoolQuestions();
      case 'draft':
        return this.filteredTeacherDraftQuestions();
      default:
        return [];
    }
  });

  listTotalPages = computed(() =>
    Math.max(1, Math.ceil(this.activeTableQuestions().length / this.listPageSize()))
  );

  safeListPage = computed(() =>
    Math.min(Math.max(1, this.listPage()), this.listTotalPages())
  );

  listStartIndex = computed(() =>
    (this.safeListPage() - 1) * this.listPageSize()
  );

  listEndIndex = computed(() =>
    Math.min(this.listStartIndex() + this.listPageSize(), this.activeTableQuestions().length)
  );

  paginatedTableQuestions = computed<Question[]>(() => {
    const start = this.listStartIndex();
    return this.activeTableQuestions().slice(start, start + this.listPageSize());
  });

  listPageNumbers = computed<(number | '...')[]>(() => {
    const total = this.listTotalPages();
    const cur = this.safeListPage();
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

  onListPageSizeChange(rawSize: number | string) {
    const size = Number(rawSize);
    if (!this.listPageSizeOptions.includes(size)) return;
    this.listPageSize.set(size);
    this.listPage.set(1);
    try {
      localStorage.setItem('admin_list_page_size', String(size));
    } catch {}
  }

  goToListPage(page: number | '...') {
    if (typeof page !== 'number') return;
    const clamped = Math.min(Math.max(1, page), this.listTotalPages());
    this.listPage.set(clamped);
    const el = document.getElementById('rr-table-top');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  switchReviewStep(tab: 'pending' | 'approved' | 'moodle' | 'rejected' | 'draft' | 'testing') {
    if (tab === 'testing' && !this.testPoolEnabled) {
      tab = 'pending';
    }
    this.activeTab.set(tab);
    this.listPage.set(1);
    this.reviewSendingBack.set(false);
    this.reviewActionBanner.set(null);
    if (tab === 'approved') {
      this.loadReleaseExamsIfNeeded();
    }
  }

  stepReviewQuestion(delta: number) {
    const list = this.reviewQueue();
    if (list.length === 0) return;
    const idx = this.currentReviewIndex();
    const nextIdx = (idx + delta + list.length) % list.length;
    const nextId = list[nextIdx].id;
    this.reviewCurrentId.set(nextId);
    sessionStorage.setItem('admin_review_current_id', nextId);
    this.reviewSendingBack.set(false);
    this.resetAdminStudentTry();
  }

  startReviewSendBack() {
    const checks = this.currentReviewChecks();
    const prechecked: Record<string, boolean> = {};
    for (const c of checks) {
      if (!c.good) prechecked[c.reason] = true;
    }
    this.reviewBackReasons.set(prechecked);
    this.reviewBackNote.set('');
    this.reviewSendingBack.set(true);
  }

  toggleReviewBackReason(reason: string) {
    const next = { ...this.reviewBackReasons() };
    next[reason] = !next[reason];
    this.reviewBackReasons.set(next);
  }

  async performReviewDecision(targetStatus: 'approved' | 'rejected' | 'testing') {
    const q = this.currentReviewQuestion();
    if (!q || this.reviewActionBusy()) return;

    this.reviewActionBusy.set(true);
    const prevStatus = q.status;
    const prevMetadata = q.metadata ? { ...q.metadata } : {};
    const displayNum = this.currentReviewIndex() + 1;
    const list = this.reviewQueue();
    const nextCandidate = list[displayNum] || list[displayNum - 2] || null;

    try {
      const nowIso = new Date().toISOString();
      const updatedMetadata: any = { ...prevMetadata };
      let bannerText = '';

      if (targetStatus === 'approved') {
        updatedMetadata.approved_at = nowIso;
        updatedMetadata.approved_by = this.supabaseService.currentUserName || 'Admin';
        updatedMetadata.approved_by_id = this.supabaseService.currentUser()?.id || null;
        bannerText = `Question ${displayNum} approved. It is ready to release.`;
      } else if (targetStatus === 'testing') {
        updatedMetadata.pretest_origin = 'review';
        updatedMetadata.moved_to_testing_at = nowIso;
        bannerText = `Question ${displayNum} moved to the test pool.`;
      } else if (targetStatus === 'rejected') {
        const picked = this.reviewBackReasonNames.filter(r => this.reviewBackReasons()[r]);
        const note = this.reviewBackNote().trim();
        const reasonSummary = [picked.join(', '), note].filter(Boolean).join('. ') || 'Revision requested';
        updatedMetadata.rejection_reason = reasonSummary;
        updatedMetadata.rejected_at = nowIso;
        updatedMetadata.comments = [
          ...(prevMetadata.comments || []),
          {
            user: this.supabaseService.currentUserName || 'Admin',
            text: reasonSummary,
            date: nowIso
          }
        ];
        bannerText = `Question ${displayNum} sent back to the teacher.`;
      }

      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ status: targetStatus, metadata: updatedMetadata })
        .eq('id', q.id);

      if (error) throw error;

      await this.collabService.logAuditEvent({
        familyId: q.parent_id || q.id,
        questionId: q.id,
        action: `status_${targetStatus}`,
        fromStatus: prevStatus,
        toStatus: targetStatus
      });

      this.notificationService.markReviewNotificationsAsRead(q.id);

      const authorId = q.metadata?.author_id || q.created_by;
      const adminName = this.supabaseService.currentUserName || 'Admin';
      if (authorId) {
        if (targetStatus === 'testing') {
          this.notificationService.createNotification(
            authorId,
            'question_testing',
            'Question in Test Pool',
            `${adminName} moved your question "${q.name}" to the test pool.`,
            { question_id: q.id, status: targetStatus, reviewed_by: adminName }
          );
        } else {
          this.notificationService.createNotification(
            authorId,
            targetStatus === 'approved' ? 'question_approved' : 'question_rejected',
            targetStatus === 'approved' ? 'Question Approved' : 'Question Sent Back',
            targetStatus === 'approved'
              ? `${adminName} approved your question "${q.name}".`
              : `${adminName} sent back "${q.name}": ${updatedMetadata.rejection_reason}`,
            { question_id: q.id, status: targetStatus, reviewed_by: adminName }
          );
        }
      }

      // Update local state immediately for snappy UX
      this.allQuestions.update(items =>
        items.map(item =>
          item.id === q.id ? { ...item, status: targetStatus, metadata: updatedMetadata } : item
        )
      );
      const nextId = nextCandidate ? nextCandidate.id : null;
      this.reviewCurrentId.set(nextId);
      if (nextId) {
        sessionStorage.setItem('admin_review_current_id', nextId);
      } else {
        sessionStorage.removeItem('admin_review_current_id');
      }
      this.reviewSendingBack.set(false);
      this.reviewActionBanner.set({
        message: bannerText,
        undoQuestionId: q.id,
        previousStatus: prevStatus,
        previousMetadata: prevMetadata
      });
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Action failed',
        detail: err?.message || 'Could not update question status.'
      });
    } finally {
      this.reviewActionBusy.set(false);
    }
  }

  async undoLastReviewAction() {
    const banner = this.reviewActionBanner();
    if (!banner?.undoQuestionId || !banner.previousStatus || this.reviewActionBusy()) return;

    this.reviewActionBusy.set(true);
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({
          status: banner.previousStatus,
          metadata: banner.previousMetadata || {}
        })
        .eq('id', banner.undoQuestionId);

      if (error) throw error;

      this.allQuestions.update(items =>
        items.map(item =>
          item.id === banner.undoQuestionId
            ? { ...item, status: banner.previousStatus!, metadata: banner.previousMetadata || {} }
            : item
        )
      );
      this.reviewCurrentId.set(banner.undoQuestionId);
      sessionStorage.setItem('admin_review_current_id', banner.undoQuestionId);
      this.reviewActionBanner.set(null);
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Undo failed',
        detail: err?.message || 'Could not undo last action.'
      });
    } finally {
      this.reviewActionBusy.set(false);
    }
  }

  isReadyQuestionTicked(id: string): boolean {
    return !this.releaseSkippedIds().has(id);
  }

  toggleReadyQuestionTick(id: string) {
    const next = new Set(this.releaseSkippedIds());
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    this.releaseSkippedIds.set(next);
  }

  async loadReleaseExamsIfNeeded(force: boolean = false) {
    if ((!force && this.releaseExamOptions().length > 0) || this.releaseLoadingExams()) return;
    this.releaseLoadingExams.set(true);
    try {
      const courses = await this.moodleSyncService.listCourses('');
      if (courses && courses.length > 0) {
        this.releaseExamOptions.set(
          courses.map(c => ({
            value: c.fullname || c.shortname,
            label: c.fullname || c.shortname,
            courseId: c.id
          }))
        );
      } else {
        this.releaseExamOptions.set([]);
      }
    } catch (err: any) {
      this.releaseExamOptions.set([]);
      this.messageService.add({
        severity: 'error',
        summary: 'Could not load Moodle courses',
        detail: err?.message || 'Check your Moodle connection.'
      });
    } finally {
      this.releaseLoadingExams.set(false);
    }
  }

  async onReleaseExamSelected(examValue: string) {
    this.releaseSelectedExam.set(examValue);
    this.releaseMoodleCmid.set(0);
    this.releaseMoodleCategories.set([]);
    this.releaseSelectedCategoryId.set(0);

    const opt = this.releaseExamOptions().find(e => e.value === examValue);
    if (!opt?.courseId) return;

    this.releaseLoadingCategories.set(true);
    try {
      const qbanks = await this.moodleSyncService.listQbanks(opt.courseId);
      const firstCmid = qbanks?.[0]?.cmid || 0;
      this.releaseMoodleCmid.set(firstCmid);
      if (firstCmid > 0) {
        const cats = await this.moodleSyncService.listCategories(firstCmid);
        this.releaseMoodleCategories.set(cats || []);
        if (cats && cats.length > 0) {
          this.releaseSelectedCategoryId.set(cats[0].id);
        }
      }
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Could not load Moodle categories',
        detail: err?.message || 'Unable to fetch categories from Moodle.'
      });
    } finally {
      this.releaseLoadingCategories.set(false);
    }
  }

  getReleaseHelpText(): string {
    const ready = this.readyToReleaseQuestions();
    const chosen = this.chosenReleaseQuestions();
    const exam = this.releaseSelectedExam();
    if (!ready.length) {
      return 'Approve questions in step 1 first. They will wait here until you release them.';
    }
    if (!exam) {
      return 'Choose a Moodle course, then release the ticked questions.';
    }
    if (this.releaseLoadingCategories()) {
      return 'Loading Moodle question bank categories…';
    }
    if (!this.releaseMoodleCmid()) {
      return 'This Moodle course has no Question bank activity yet (Quiz-level categories are private to the Quiz). In Moodle, open the course → More → Question banks → add a Question bank and category, then click Refresh.';
    }
    if (this.releaseMoodleCategories().length === 0) {
      return 'This Moodle question bank has no categories yet. Create a category in Moodle, then click Refresh.';
    }
    if (!this.releaseSelectedCategoryId()) {
      return 'Choose a Moodle question category for this course.';
    }
    if (!chosen.length) {
      return 'Tick at least one question.';
    }
    const catObj = this.releaseMoodleCategories().find(c => c.id === this.releaseSelectedCategoryId());
    const catName = catObj?.fullPath || catObj?.name;
    return catName
      ? `The ticked questions will be uploaded to ${exam} (${catName}).`
      : `The ticked questions will be uploaded to ${exam}.`;
  }

  async releaseChosenToMoodle() {
    if (!this.canReleaseToMoodle()) return;
    const chosen = this.chosenReleaseQuestions();
    const exam = this.releaseSelectedExam();
    const examOpt = this.releaseExamOptions().find(e => e.value === exam);
    const courseid = examOpt?.courseId || 0;
    const cmid = this.releaseMoodleCmid();
    const categoryid = this.releaseSelectedCategoryId();
    const localCats = this.categories();

    this.releaseBusy.set(true);

    try {
      // 1. Export each ticked question to Moodle XML and push directly to Moodle
      const items = chosen.map(q => {
        const answersMap = new Map<string, any[]>();
        answersMap.set(q.id, q.answers || []);
        const xml = this.importExportService.exportMoodleXML([q], answersMap, localCats);
        return {
          id: q.id,
          name: this.stripHtmlTags(q.question_text || q.name) || q.id,
          xml,
        };
      });

      const pushRes = await this.moodleSyncService.pushItems({
        courseid,
        cmid,
        categoryid,
        items,
      });

      // 2. Mark ONLY succeeded questions as released ("In Moodle") in Supabase
      const nowIso = new Date().toISOString();
      const catObj = this.releaseMoodleCategories().find(c => c.id === categoryid);
      const catName = catObj?.fullPath || pushRes.categoryname || catObj?.name || '';
      const examLabel = catName ? `${exam} — ${catName}` : exam;
      const chosenById = new Map(chosen.map(q => [q.id, q]));
      const updatedMap = new Map<string, any>();

      for (const okItem of pushRes.succeeded) {
        const orig = chosenById.get(okItem.id);
        const nextMeta = {
          ...(orig?.metadata || {}),
          moodle_released_exam: examLabel,
          moodle_released_at: nowIso,
          moodle_released_course_id: courseid,
          moodle_released_cmid: cmid,
          moodle_released_category_id: pushRes.categoryid || categoryid,
        };
        const { error } = await this.supabaseService.db
          .from('questions')
          .update({ metadata: nextMeta })
          .eq('id', okItem.id);
        if (error) throw error;
        updatedMap.set(okItem.id, nextMeta);
      }

      if (updatedMap.size > 0) {
        this.allQuestions.update(itemsList =>
          itemsList.map(item =>
            updatedMap.has(item.id) ? { ...item, metadata: updatedMap.get(item.id) } : item
          )
        );
      }

      if (pushRes.failed.length > 0) {
        this.messageService.add({
          severity: pushRes.succeeded.length > 0 ? 'warn' : 'error',
          summary: `${pushRes.succeeded.length} sent, ${pushRes.failed.length} failed`,
          detail: pushRes.failed.map(f => `${f.name}: ${f.reason}`).slice(0, 3).join(' | '),
          life: 6000
        });
      }

      if (pushRes.succeeded.length > 0) {
        const count = pushRes.succeeded.length;
        const word = `${count} ${count === 1 ? 'question' : 'questions'}`;
        this.activeTab.set('moodle');
        this.reviewActionBanner.set({
          message: `${word} uploaded and released to ${examLabel}.`,
          undoQuestionId: null,
          previousStatus: null
        });
      }
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Release to Moodle failed',
        detail: err?.details || err?.message || 'Could not upload questions to Moodle.'
      });
    } finally {
      this.releaseBusy.set(false);
    }
  }
  selectedQuestionIds = signal<Set<string>>(
    new Set<string>(JSON.parse(sessionStorage.getItem('admin_selected_question_ids') || '[]'))
  );
  showTypeHelp = signal(false);

  // Import properties
  showImportModal = signal(false);
  importFormat = signal<'moodle_xml' | 'gift' | 'aiken' | 'word_docx'>('moodle_xml');
  importText = '';
  importFileBuffer: ArrayBuffer | null = null;
  importPreview = signal<ParsedQuestion[]>([]);
  importLoading = signal(false);
  importLogs = signal<string[]>([]);
  importTargetCategoryId = signal<string | null>(null);
  importNewCategoryName = signal<string>('');
  importError = signal<string | null>(null);
  importedGIFTText = signal<string>('');

  // Inline Editing variables
  editingTextQuestionId = signal<string | null>(null);
  editingTextValue = '';
  editingChoiceId = signal<string | null>(null);
  editingChoiceText = '';
  savingInline = signal(false);

  // View state
  currentView = signal<'questions' | 'team' | 'report' | 'categories' | 'tags'>(
    (sessionStorage.getItem('admin_current_view') as any) || 'questions'
  );
  selectedTeacherId = signal<string | null>(null);
  tagsList = signal<any[]>([]);
  loadingTags = signal(false);

  // Tag View Filters & Sorting
  filterTagsSearch = signal<string>('');
  filterTagsStatus = signal<'all' | 'active' | 'unused'>('all');
  sortTagsBy = signal<'count_desc' | 'count_asc' | 'name_asc' | 'name_desc'>('count_desc');

  filteredTagsList = computed(() => {
    const list = this.tagsList();
    const search = this.filterTagsSearch().toLowerCase().trim();
    const status = this.filterTagsStatus();
    const sort = this.sortTagsBy();

    let result = [...list];

    if (search) {
      result = result.filter(tag => tag.name.toLowerCase().includes(search));
    }

    if (status === 'active') {
      result = result.filter(tag => tag.count > 0);
    } else if (status === 'unused') {
      result = result.filter(tag => tag.count === 0);
    }

    if (sort === 'count_desc') {
      result.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    } else if (sort === 'count_asc') {
      result.sort((a, b) => a.count - b.count || a.name.localeCompare(b.name));
    } else if (sort === 'name_asc') {
      result.sort((a, b) => a.name.localeCompare(b.name));
    } else if (sort === 'name_desc') {
      result.sort((a, b) => b.name.localeCompare(a.name));
    }

    return result;
  });


  // Computed signal for Drawer visibility
  isDrawerVisible = computed(() => !!this.selectedTeacherId());
  closeDrawer() {
    this.selectedTeacherId.set(null);
  }

  // Filter state
  filterTeacher = signal(sessionStorage.getItem('admin_filter_teacher') || '');
  filterQtype = signal(sessionStorage.getItem('admin_filter_qtype') || '');
  filterCategory = signal(sessionStorage.getItem('admin_filter_category') || '');
  filterSearch = signal(sessionStorage.getItem('admin_filter_search') || '');
  filterMisspelledOnly = signal(sessionStorage.getItem('admin_filter_misspelled') === 'true');
  pretestSubTab = signal<'all' | 'from_ready' | 'needs_data' | 'in_progress' | 'ready_release'>('all');

  pretestPoolStats = computed(() => {
    const allQs = this.allQuestions();
    const familyMap = new Map<string, Question>();
    allQs.forEach(q => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });

    const testingQs = Array.from(familyMap.values()).filter(q => q.status === 'testing');
    const fromReady = testingQs.filter(q => q.metadata && q.metadata['pretest_origin'] === 'ready').length;
    const awaitingTest = testingQs.filter(q => !q.total_attempts || q.total_attempts === 0).length;
    const inProgress = testingQs.filter(q => (q.total_attempts || 0) > 0 && (q.total_attempts || 0) < 20).length;
    const readyRelease = testingQs.filter(q => {
      const attempts = q.total_attempts || 0;
      const p = q.difficulty_index !== null && q.difficulty_index !== undefined ? Number(q.difficulty_index) : null;
      const d = q.discrimination_index !== null && q.discrimination_index !== undefined ? Number(q.discrimination_index) : null;
      return attempts >= 20 && p !== null && p >= 0.30 && p <= 0.85 && d !== null && d >= 0.25;
    }).length;

    return {
      total: testingQs.length,
      fromReady,
      awaitingTest,
      inProgress,
      readyRelease
    };
  });

  // Pre-Test Rooms State
  testRooms = signal<TestRoomAdminItem[]>([]);
  loadingRooms = signal(false);
  showCreateRoomModal = signal(false);
  showRoomShareModal = signal(false);
  activeShareRoom = signal<TestRoomAdminItem | null>(null);
  showRoomResultsModal = signal(false);
  activeResultsRoom = signal<TestRoomAdminItem | null>(null);
  roomParticipantsResults = signal<RoomParticipantResult[]>([]);
  loadingRoomResults = signal(false);

  // Room Question Manager State
  showRoomQuestionsModal = signal(false);
  activeManageRoom = signal<TestRoomAdminItem | null>(null);
  roomManageTab = signal<'active' | 'bank' | 'create'>('active');
  roomBankSearch = signal('');
  roomBankSameSubjectOnly = signal(true);
  roomBankSelectedIds = signal<Set<string>>(new Set());
  updatingRoomQuestions = signal(false);

  // Pre-test Table & View Mode State
  pretestViewMode = signal<'table' | 'cards'>('table');
  pretestExpandedQuestionIds = signal<Set<string>>(new Set());
  filterPretestRoom = signal<string>('');

  // Quick Create Question Form (inside Room Manager)
  quickQuestionName = signal('');
  quickQuestionText = signal('');
  quickOptions = signal<{ text: string; isCorrect: boolean }[]>([
    { text: '', isCorrect: true },
    { text: '', isCorrect: false },
    { text: '', isCorrect: false },
    { text: '', isCorrect: false }
  ]);

  // Create Room Form
  newRoomTitle = signal('');
  newRoomSubjectId = signal('');
  newRoomPasscode = signal('');
  newRoomAudience = signal<'any' | 'student' | 'teacher'>('any');
  newRoomQuestionLimit = signal<number | null>(null);
  newRoomTimeLimitMinutes = signal<number | null>(null);
  newRoomQuestionLimitText = signal('');
  newRoomTimeLimitText = signal('');
  newRoomExpiresInDays = signal<number | null>(7);
  creatingRoom = signal(false);
  createdRoomResult = signal<TestRoomAdminItem | null>(null);
  createdRoomExpiresDays = signal<number>(7);
  roomLinkCopyLabel = signal('');

  private pluralizeWord(n: number, singular: string, plural: string): string {
    return `${n} ${n === 1 ? singular : plural}`;
  }

  testRoomSubjectOptions = computed(() => {
    const allCats = this.categories();
    const byId = new Map<string, any>();
    allCats.forEach(c => byId.set(c.id, c));

    const getPath = (cat: any): string => {
      const parts: string[] = [cat.name];
      let curr = cat;
      const seen = new Set<string>();
      while (curr?.parent_id && byId.has(curr.parent_id) && !seen.has(curr.parent_id)) {
        seen.add(curr.parent_id);
        curr = byId.get(curr.parent_id);
        parts.unshift(curr.name);
      }
      return parts.join(' / ');
    };

    return allCats
      .map(cat => {
        const path = getPath(cat);
        const count = this.getSubjectTestingCount(cat.id);
        return {
          id: cat.id,
          name: cat.name,
          path,
          count,
          label: `${path} (${this.pluralizeWord(count, 'question', 'questions')})`
        };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
  });

  selectedTestRoomPoolCount = computed(() => {
    const pinned = this.pendingRoomPinnedQuestionIds().length;
    if (pinned > 0) return pinned;
    const subjectId = this.newRoomSubjectId();
    return subjectId ? this.getSubjectTestingCount(subjectId) : 0;
  });

  isTestRoomSubjectEmpty = computed(() => {
    return !!this.newRoomSubjectId() && this.selectedTestRoomPoolCount() === 0;
  });

  isTestRoomBadNumber = computed(() => {
    const isWholePositiveOrEmpty = (v: string) => {
      const trimmed = (v ?? '').trim();
      return trimmed === '' || (/^\d+$/.test(trimmed) && Number(trimmed) > 0);
    };
    return !isWholePositiveOrEmpty(this.newRoomQuestionLimitText()) ||
      !isWholePositiveOrEmpty(this.newRoomTimeLimitText());
  });

  isTestRoomTooMany = computed(() => {
    if (this.isTestRoomBadNumber()) return false;
    const limitStr = this.newRoomQuestionLimitText().trim();
    if (!limitStr) return false;
    const pool = this.selectedTestRoomPoolCount();
    return pool > 0 && Number(limitStr) > pool;
  });

  testRoomTooManyText = computed(() => {
    const pool = this.selectedTestRoomPoolCount();
    return `The test pool has only ${this.pluralizeWord(pool, 'question', 'questions')} for this subject. Use a smaller number, or leave it empty.`;
  });

  testRoomEffectiveCount = computed(() => {
    const pool = this.selectedTestRoomPoolCount();
    const limitStr = this.newRoomQuestionLimitText().trim();
    if (limitStr && /^\d+$/.test(limitStr) && Number(limitStr) > 0) {
      return Math.min(Number(limitStr), pool);
    }
    return pool;
  });

  canMakeTestRoom = computed(() => {
    return !!this.newRoomSubjectId() &&
      !!this.newRoomTitle().trim() &&
      !this.isTestRoomBadNumber() &&
      !this.isTestRoomTooMany() &&
      !this.creatingRoom();
  });

  testRoomHelpText = computed(() => {
    if (!this.newRoomSubjectId()) return 'Choose a subject first.';
    if (!this.newRoomTitle().trim()) return 'Now write a room name.';
    if (this.isTestRoomBadNumber() || this.isTestRoomTooMany()) return 'Fix the marked setting.';
    const pool = this.selectedTestRoomPoolCount();
    if (!pool) return 'The room will be empty.';
    const count = this.testRoomEffectiveCount();
    const timeStr = this.newRoomTimeLimitText().trim();
    const timeLabel = timeStr ? this.pluralizeWord(Number(timeStr), 'minute', 'minutes') : 'no time limit';
    return `${this.pluralizeWord(count, 'question', 'questions')}, ${timeLabel}.`;
  });

  createdRoomSummary = computed(() => {
    const room = this.createdRoomResult();
    if (!room) return '';
    const subjectLabel = this.testRoomSubjectOptions().find(s => s.id === room.subject_id)?.path || room.subject_name || 'Subject';
    const served = this.getRoomServedCount(room);
    const timeLabel = room.time_limit_minutes
      ? this.pluralizeWord(room.time_limit_minutes, 'minute', 'minutes')
      : 'No time limit';
    const audienceLabel = room.audience === 'student'
      ? 'Only students'
      : room.audience === 'teacher'
        ? 'Only teachers'
        : 'Students and teachers';
    return `${subjectLabel}. ${this.pluralizeWord(served, 'question', 'questions')}. ${timeLabel}. ${audienceLabel}.`;
  });

  createdRoomClosesText = computed(() => {
    const room = this.createdRoomResult();
    if (!room) return '';
    if (room.expires_at) {
      const diffMs = new Date(room.expires_at).getTime() - Date.now();
      const days = Math.max(1, Math.round(diffMs / (1000 * 60 * 60 * 24)));
      return `The room closes after ${this.pluralizeWord(days, 'day', 'days')}.`;
    }
    const days = this.createdRoomExpiresDays();
    return days
      ? `The room closes after ${this.pluralizeWord(days, 'day', 'days')}.`
      : 'The room stays open until you close it.';
  });

  // Debounced filter states to prevent 503 errors
  debouncedSearch = signal(sessionStorage.getItem('admin_filter_search') || '');
  private searchSubject = new Subject<string>();

  showCommandPalette = signal(false);
  paletteQuery = signal('');
  lastEditedId = signal<string | null>(null);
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

  protected readonly Math = Math;

  // Unified Pagination (Default: 1 question per screen, persisted)
  readonly itemsPerPageOptions = [1, 5, 10, 20, 50];
  currentPage = signal(1);
  pageSize = signal<number>(
    (() => {
      try {
        const saved = typeof localStorage !== 'undefined' ? Number(localStorage.getItem('admin_questions_page_size')) : NaN;
        return [1, 5, 10, 20, 50].includes(saved) ? saved : 1;
      } catch {
        return 1;
      }
    })()
  );
  totalCounts = computed(() => {
    const allQs = this.allQuestions();
    
    // 1. Filter for latest versions in family
    const familyMap = new Map<string, Question>();
    allQs.forEach(q => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });
    
    let list = Array.from(familyMap.values());
    
    // 2. Apply filters (except status and search sequence number)
    if (this.filterQtype()) list = list.filter(q => q.qtype === this.filterQtype());
    if (this.filterCategory()) {
      const branchIds = this.getCategoryBranchIds(this.filterCategory());
      list = list.filter(q => !!q.category_id && branchIds.has(q.category_id));
    }
    if (this.filterTeacher()) {
      const teacher = this.filterTeacher();
      list = list.filter(q => this.matchesTeacherFilter(q, teacher));
    }
    
    const selectedTags = this.filterSelectedTags();
    if (selectedTags && selectedTags.length > 0) {
      list = list.filter(q => {
        const qTags = (q.metadata?.tags || []).map((t: string) => t.toLowerCase());
        return selectedTags.every(tag => qTags.includes(tag.toLowerCase()));
      });
    }
    
    const search = this.debouncedSearch().toLowerCase().trim();
    if (search) {
      list = list.filter(q => this.matchesSearchQuery(q, search));
    }

    return {
      pending: list.filter(q => q.status === 'pending_review').length,
      approved: list.filter(q => q.status === 'approved').length,
      rejected: list.filter(q => q.status === 'rejected').length,
      draft: list.filter(q => q.status === 'draft').length,
      testing: list.filter(q => q.status === 'testing').length
    };
  });

  // All registered teachers from the database
  allRegisteredTeachers = signal<Teacher[]>([]);

  // Dropdown options (derived from loaded data)
  // Category management state
  categories = signal<Category[]>([]);
  newCategoryName = '';
  newCategoryDescription = '';
  newCategoryParent: string | null = null;
  newCategoryIsGlobal = false;
  editingCategoryId = signal<string | null>(null);

  // Unique teachers from the database (Source of Truth)
  availableTeachers = computed(() => {
    const qMeta = this.allQuestionsMeta();
    const allQs = this.allQuestions();
    const authorIds = new Set<string>();
    
    qMeta.forEach(q => {
      const authorId = q.metadata?.author_id || q.created_by;
      if (authorId) authorIds.add(authorId);
    });
    allQs.forEach(q => {
      const authorId = q.metadata?.author_id || q.created_by;
      if (authorId) authorIds.add(authorId);
    });

    return [...this.allRegisteredTeachers()]
      .filter(t => {
        const nameLower = (t.name || '').toLowerCase();
        const emailLower = (t.email || '').toLowerCase();
        return (
          authorIds.has(t.id) &&
          t.role !== 'admin' &&
          !nameLower.includes('admin') &&
          !emailLower.includes('admin')
        );
      })
      .sort((a, b) => (a.name || a.email || '').localeCompare(b.name || b.email || ''));
  });

  private matchesTeacherFilter(q: Question, teacherFilter: string): boolean {
    const query = (teacherFilter || '').trim().toLowerCase();
    if (!query) return true;

    const matchingTeachers = this.allRegisteredTeachers().filter(t =>
      t.id === teacherFilter ||
      (t.name || '').trim().toLowerCase() === query ||
      (t.email || '').trim().toLowerCase() === query ||
      (t.name || '').toLowerCase().includes(query) ||
      (t.email || '').toLowerCase().includes(query)
    );

    const matchedIds = new Set(matchingTeachers.map(t => t.id));
    if ((q.created_by && matchedIds.has(q.created_by)) || (q.metadata?.author_id && matchedIds.has(q.metadata.author_id))) {
      return true;
    }

    const authorName = (q.metadata?.author_name || '').toLowerCase();
    const authorEmail = (q.metadata?.author_email || '').toLowerCase();
    return authorName.includes(query) || authorEmail.includes(query);
  }

  private matchesSearchQuery(q: Question, search: string, seqNumber?: number): boolean {
    const query = (search || '').toLowerCase().trim();
    if (!query) return true;

    if ((q.name || '').toLowerCase().includes(query)) return true;
    if ((q.question_text || '').toLowerCase().includes(query)) return true;
    if ((q.metadata?.author_name || '').toLowerCase().includes(query)) return true;
    if ((q.metadata?.author_email || '').toLowerCase().includes(query)) return true;

    const authorId = q.metadata?.author_id || q.created_by;
    if (authorId) {
      const profile = this.allRegisteredTeachers().find(t => t.id === authorId);
      if (profile) {
        if ((profile.name || '').toLowerCase().includes(query)) return true;
        if ((profile.email || '').toLowerCase().includes(query)) return true;
      }
    }

    if (seqNumber !== undefined) {
      const parsedSeq = parseInt(query.replace(/no\.|no|#| /g, ''), 10);
      if (!isNaN(parsedSeq) && seqNumber === parsedSeq) return true;
    }

    return false;
  }

  private async fetchAllRows<T>(
    buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>,
    batchSize = 1000
  ): Promise<T[]> {
    const all: T[] = [];
    let from = 0;
    while (true) {
      const { data, error } = await buildQuery(from, from + batchSize - 1);
      if (error) throw error;
      const rows = data || [];
      all.push(...rows);
      if (rows.length < batchSize) break;
      from += batchSize;
    }
    return all;
  }

  // Billing & Monthly Settlement State
  selectedBillingMonth = signal<string>('all');
  batchSettling = signal(false);

  availableBillingMonths = computed(() => {
    const months = new Set<string>();
    const allQs = this.allQuestions();
    
    allQs.forEach(q => {
      const dateStr = q.updated_at || q.created_at;
      if (dateStr) {
        const d = new Date(dateStr);
        if (!isNaN(d.getTime())) {
          const yyyy = d.getFullYear();
          const mm = String(d.getMonth() + 1).padStart(2, '0');
          months.add(`${yyyy}-${mm}`);
        }
      }
    });

    // Also include current month by default
    const now = new Date();
    months.add(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`);

    return Array.from(months).sort((a, b) => b.localeCompare(a));
  });

  // Filter questions for the selected teacher (both authored and reviewed)
  selectedTeacherTasks = computed(() => {
    const tid = this.selectedTeacherId();
    if (!tid) return [];
    
    const allQs = this.allQuestions();
    const assignments = this.allAssignments();
    const billingMonth = this.selectedBillingMonth();

    // Deduplicate by family to only show latest version of each task
    const familyMap = new Map<string, Question>();
    allQs.forEach(q => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });

    const uniqueQs = Array.from(familyMap.values());

    return uniqueQs.filter(q => {
      // Check authorship: either database created_by OR metadata author_id
      const isAuthor = q.created_by === tid || q.metadata?.author_id === tid;
      
      // Check assignments: look for assignments to ANY version of the family
      const isReviewer = assignments.some(a => 
        (a.question_id === q.id || (q.parent_id && a.question_id === q.parent_id) || (a.question_id === q.parent_id)) && 
        a.assigned_to_id === tid
      );
      
      if (!isAuthor && !isReviewer) return false;

      // Filter by billing month if a specific month is selected
      if (billingMonth !== 'all') {
        const qDate = new Date(q.updated_at || q.created_at);
        if (!isNaN(qDate.getTime())) {
          const yyyyMm = `${qDate.getFullYear()}-${String(qDate.getMonth() + 1).padStart(2, '0')}`;
          if (yyyyMm !== billingMonth) return false;
        }
      }

      return true;
    })
      .map(q => {
        const isAuthor = q.created_by === tid || q.metadata?.author_id === tid;
        const isReviewer = assignments.some(a => 
          (a.question_id === q.id || (q.parent_id && a.question_id === q.parent_id)) && 
          a.assigned_to_id === tid
        );

        const payoutAmount = this.supabaseService.calculateQuestionPayout(q.qtype, isAuthor, isReviewer, q.status);

        return {
          id: q.id,
          name: q.name,
          question_text: q.question_text,
          qtype: q.qtype,
          status: q.status,
          version: q.version,
          metadata: q.metadata,
          created_at: q.created_at,
          updated_at: q.updated_at,
          created_by: q.created_by,
          category_id: q.category_id,
          parent_id: q.parent_id,
          isAuthor,
          isReviewer,
          payoutAmount,
          isPaid: !!q.metadata?.paid_at,
          settlementPeriod: q.metadata?.settlement_period
        };
      })
      .sort((a, b) => {
        const dateA = new Date(a.updated_at || a.created_at).getTime();
        const dateB = new Date(b.updated_at || b.created_at).getTime();
        return dateB - dateA;
      });
  });

  // Unique question types from all questions
  allQuestionsMeta = signal<any[]>([]);

  availableQtypes = computed(() => {
    return Object.keys(this.typeLabels).sort();
  });

  // Filtered lists (computed from raw data + filters)
  pendingQuestions = signal<Question[]>([]);
  approvedQuestions = signal<Question[]>([]);
  rejectedQuestions = signal<Question[]>([]);
  draftQuestions = signal<Question[]>([]);

  // Calculate stats for each teacher for payment and performance tracking
  teacherPerformance = computed(() => {
    const teachers = this.allRegisteredTeachers().filter(t => t.role !== 'admin');
    const assignments = this.allAssignments();
    const allQs = this.allQuestions();
    const billingMonth = this.selectedBillingMonth();
    
    // Create a map of question IDs for quick lookup
    const qMap = new Map<string, any>();
    allQs.forEach(q => qMap.set(q.id, q));

    return teachers.map(t => {
      // 1. Authored stats - Deduplicate by family to count unique questions
      let myAuthoredRaw = allQs.filter(q => q.created_by === t.id || q.metadata?.author_id === t.id);
      
      if (billingMonth !== 'all') {
        myAuthoredRaw = myAuthoredRaw.filter(q => {
          const d = new Date(q.updated_at || q.created_at);
          return !isNaN(d.getTime()) && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` === billingMonth;
        });
      }

      const familyMap = new Map<string, Question>();
      myAuthoredRaw.forEach(q => {
        const familyId = q.parent_id || q.id;
        const existing = familyMap.get(familyId);
        if (!existing || q.version > existing.version) {
          familyMap.set(familyId, q);
        }
      });
      const authored = Array.from(familyMap.values());
      
      // 2. Review stats (from the assignments table)
      const myAssignments = assignments.filter(a => a.assigned_to_id === t.id);
      let assigned = myAssignments.map(a => {
        // Find the latest version of the question for this assignment
        const versions = allQs.filter(v => v.id === a.question_id || v.parent_id === a.question_id);
        return versions.sort((a, b) => b.version - a.version)[0];
      }).filter(q => !!q);
      
      if (billingMonth !== 'all') {
        assigned = assigned.filter(q => {
          const d = new Date(q.updated_at || q.created_at);
          return !isNaN(d.getTime()) && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` === billingMonth;
        });
      }

      const authoredReadyQs = authored.filter(q => q.status === 'approved');
      const reviewsCompletedQs = assigned.filter(q => q.status === 'approved' || q.status === 'rejected');

      const authoredEarnings = authoredReadyQs.reduce((sum, q) => sum + this.supabaseService.calculateQuestionPayout(q.qtype, true, false, 'approved'), 0);
      const reviewsEarnings = reviewsCompletedQs.reduce((sum, q) => sum + this.supabaseService.calculateQuestionPayout(q.qtype, false, true, 'approved'), 0);
      const totalEarningsReady = Math.round((authoredEarnings + reviewsEarnings) * 100) / 100;

      return {
        ...t,
        stats: {
          authoredReady: authoredReadyQs.length,
          authoredPending: authored.filter(q => q.status !== 'approved').length,
          reviewsCompleted: reviewsCompletedQs.length,
          reviewsPending: assigned.filter(q => q.status !== 'approved' && q.status !== 'rejected').length,
          authoredEarnings,
          reviewsEarnings,
          totalEarningsReady
        }
      };
    })
    .filter(t => {
      const activity = t.stats.authoredReady + t.stats.authoredPending + t.stats.reviewsCompleted + t.stats.reviewsPending;
      return activity > 0;
    })
    .sort((a, b) => {
      const activityA = a.stats.authoredReady + a.stats.authoredPending + a.stats.reviewsCompleted + a.stats.reviewsPending;
      const activityB = b.stats.authoredReady + b.stats.authoredPending + b.stats.reviewsCompleted + b.stats.reviewsPending;
      return activityB - activityA;
    });
  });
 
  selectedTeacherPerformance = computed(() => {
    const tid = this.selectedTeacherId();
    if (!tid) return null;
    return this.teacherPerformance().find(tp => tp.id === tid);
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

  constructor() {
    // Setup debouncing for search
    this.searchSubject.pipe(
      debounceTime(400),
      distinctUntilChanged(),
      takeUntilDestroyed()
    ).subscribe(val => {
      untracked(() => {
        this.debouncedSearch.set(val);
        this.currentPage.set(1);
      });
    });

    // Effect for secondary view data (test rooms / tags) without re-fetching all questions
    effect(() => {
      const userRole = this.supabaseService.currentUserRole();
      if (userRole !== 'admin') return;

      const view = this.currentView();
      const tab = this.activeTab();

      untracked(() => {
        if (view === 'questions') {
          if (tab === 'approved') {
            this.loadReleaseExamsIfNeeded();
          }
          if (tab === 'testing' && this.testPoolEnabled) {
            this.loadTestRooms();
          }
        } else if (view === 'tags') {
          this.loadTagsData();
        }
      });
    });

    // Effect for counts and metadata — runs once when role is confirmed
    let initDone = false;
    effect(() => {
      const userRole = this.supabaseService.currentUserRole();
      if (userRole !== 'admin') return;
      if (initDone) return;
      initDone = true;

      untracked(async () => {
        this.loading.set(true);
        try {
          await Promise.all([
            this.loadAllQuestionsData(false),
            this.loadQuestionTypeCounts(),
            this.loadCategories(),
            this.loadTeachers(),
            this.loadAssignments(),
            this.loadTagsData()
          ]);
          this.notificationService.loadNotifications();
        } catch (e) {
          console.error('Error loading admin dashboard:', e);
        } finally {
          untracked(() => this.loading.set(false));
        }
      });
    });

    // Automatically redirect teacher users to their correct workspace
    effect(() => {
      const role = this.supabaseService.currentUserRole();
      if (role === 'teacher') {
        untracked(() => {
          this.router.navigate(['/teacher']);
        });
      }
    });

    // Effect to persist filters and selection state
    effect(() => {
      sessionStorage.setItem('admin_filter_teacher', this.filterTeacher());
      sessionStorage.setItem('admin_filter_qtype', this.filterQtype());
      sessionStorage.setItem('admin_filter_category', this.filterCategory());
      sessionStorage.setItem('admin_filter_search', this.filterSearch());
      sessionStorage.setItem('admin_filter_misspelled', String(this.filterMisspelledOnly()));
      sessionStorage.setItem('admin_filter_selected_tags', JSON.stringify(this.filterSelectedTags()));
      sessionStorage.setItem('admin_active_tab', this.activeTab());
      sessionStorage.setItem('admin_current_view', this.currentView());
      sessionStorage.setItem('admin_selected_question_ids', JSON.stringify(Array.from(this.selectedQuestionIds())));
    });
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

  startEditingText(q: Question) {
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
    if (this.spellCheckActive()) {
      this.runInlineSpellCheck();
    }

    // Immediately focus textarea so admin can type on first click
    setTimeout(() => {
      const ta = document.querySelector('textarea.inline-edit-textarea') as HTMLTextAreaElement | null;
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      }
    }, 0);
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
      this.showToast('Approved questions are frozen for quality integrity. Open QA Review → Create Draft v+1 to edit.', 'info');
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

      const { data: updData, error } = await this.supabaseService.db
        .from('questions')
        .update({ question_text: finalValue, updated_at: new Date().toISOString() })
        .eq('id', q.id)
        .select();

      if (error) throw error;
      if (!updData || updData.length === 0) {
        throw new Error('Database update returned 0 modified rows. Please check permissions.');
      }

      await this.collabService.logAuditEvent({
        familyId: q.parent_id || q.id,
        questionId: q.id,
        action: 'inline_stem_edited',
        fromStatus: q.status,
        toStatus: q.status,
        diffJson: { before: original, after: finalValue }
      });

      q.question_text = finalValue;

      // Update in memory state
      const updated = this.allQuestions().map(item => {
        if (item.id === q.id) {
          return { ...item, question_text: finalValue };
        }
        return item;
      });
      this.allQuestions.set(updated);
      this.invalidateQuestionSpellCache(q.id);
      this.showToast('Question text updated successfully', 'success');
      this.editingTextQuestionId.set(null);
    } catch (e: any) {
      this.showToast(e.message, 'error');
    } finally {
      this.savingInline.set(false);
    }
  }

  startEditingChoice(ans: any) {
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

    // Immediately focus choice textarea so admin can type on first click
    setTimeout(() => {
      const ta = document.querySelector('textarea.inline-edit-choice-textarea') as HTMLTextAreaElement | null;
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      }
    }, 0);
  }

  async persistChoiceText(ans: any, finalValue: string): Promise<boolean> {
    try {
      const { data: updData, error: updError } = await this.supabaseService.db
        .from('answers')
        .update({ answer_text: finalValue })
        .eq('id', ans.id)
        .select();

      if (!updError && updData && updData.length > 0) {
        return true;
      }

      await this.supabaseService.db.from('answers').delete().eq('id', ans.id);
      const { data: insData, error: insError } = await this.supabaseService.db.from('answers').insert({
        id: ans.id,
        question_id: ans.question_id,
        answer_text: finalValue,
        fraction: ans.fraction ?? 0,
        feedback: ans.feedback ?? null,
        ...(ans.x !== undefined ? { x: ans.x } : {}),
        ...(ans.y !== undefined ? { y: ans.y } : {})
      }).select();

      return !insError && !!(insData && insData.length > 0);
    } catch {
      return false;
    }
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
      let finalValue = this.editingChoiceText.trim();
      const original = ans.answer_text || '';
      if (original.toLowerCase().startsWith('<p>') && original.toLowerCase().endsWith('</p>')) {
        finalValue = `<p>${finalValue}</p>`;
      }

      const ok = await this.persistChoiceText(ans, finalValue);
      if (!ok) {
        throw new Error('Failed to save choice to database.');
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
      const updatedQuestions = this.allQuestions().map(item => {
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
      this.allQuestions.set(updatedQuestions);
      this.invalidateQuestionSpellCache(q.id);
      this.showToast('Choice text updated successfully', 'success');
      this.editingChoiceId.set(null);
    } catch (e: any) {
      this.showToast(e.message, 'error');
    } finally {
      this.savingInline.set(false);
    }
  }

  onBlurText() {
    setTimeout(() => {
      if (!this.savingInline()) {
        this.editingTextQuestionId.set(null);
      }
    }, 200);
  }

  onBlurChoice() {
    setTimeout(() => {
      if (!this.savingInline()) {
        this.editingChoiceId.set(null);
      }
    }, 200);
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

  async toggleChoiceCorrect(ans: any, q: Question) {
    if (q.status === 'approved') {
      this.showToast('Approved questions are frozen. Open QA Review → Create Draft v+1 to change answer keys.', 'info');
      this.openReviewDrawer(q, 'quality');
      return;
    }

    const isSingle = q.metadata?.['single'] !== false;
    const allChoices = q.answers || [ans];
    // Fix critical 1.0 -> 100 Moodle percentage scale bug & enforce single/multi sum = 100%
    const fractionMap = this.qualityService.computeToggledFractions(allChoices, ans.id, isSingle);
    const nextTargetFraction = fractionMap.get(ans.id) ?? (Number(ans.fraction) > 0 ? 0 : 100);

    try {
      const updateOps: Promise<any>[] = [];
      for (const a of allChoices) {
        const nextFrac = fractionMap.get(a.id);
        if (nextFrac !== undefined && Number(a.fraction) !== nextFrac) {
          updateOps.push(
            this.supabaseService.db
              .from('answers')
              .update({ fraction: nextFrac })
              .eq('id', a.id) as unknown as Promise<any>
          );
        }
      }
      const results = await Promise.all(updateOps);
      const firstErr = results.find(r => r?.error)?.error;
      if (firstErr) throw firstErr;

      await this.collabService.logAuditEvent({
        familyId: q.parent_id || q.id,
        questionId: q.id,
        action: 'inline_answer_key_toggled',
        fromStatus: q.status,
        toStatus: q.status,
        diffJson: { answer_id: ans.id, new_fraction: nextTargetFraction }
      });

      // Update in memory state
      const updatedQuestions = this.allQuestions().map(item => {
        if (item.id === q.id && item.answers) {
          const updatedAnswers = item.answers.map((a: any) => {
            const nextFrac = fractionMap.get(a.id);
            return nextFrac !== undefined ? { ...a, fraction: nextFrac } : a;
          });
          return { ...item, answers: updatedAnswers };
        }
        return item;
      });
      this.allQuestions.set(updatedQuestions);
      this.showToast(
        nextTargetFraction > 0
          ? `Marked option as Correct (${nextTargetFraction}%)`
          : 'Marked option as Incorrect (0%)',
        'success'
      );
    } catch (e: any) {
      this.showToast(e.message, 'error');
    }
  }

  // Cost Settings Dialog State
  showCostSettingsModal = signal(false);
  savingCostSettings = signal(false);
  adminCostForm: any = { ...DEFAULT_COMPENSATION_SETTINGS };
  questionTypeKeys: string[] = ['multichoice', 'truefalse', 'shortanswer', 'match', 'gapfill', 'ddmarker', 'essay'];
  questionTypeLabels: Record<string, string> = {
    multichoice: 'Multiple Choice',
    truefalse: 'True / False',
    shortanswer: 'Short Answer',
    match: 'Matching',
    gapfill: 'Cloze / Gapfill',
    ddmarker: 'Drag & Drop Markers',
    essay: 'Essay / Descriptive'
  };

  async ngOnInit() {
    this.dictReplacementSub = this.spellCheckService.replacement$.subscribe(({ typo, replacement }) => {
      this.applyReplacementFromDict(typo, replacement);
    });
    await this.supabaseService.getCompensationSettings();
  }

  ngOnDestroy() {
    this.dictReplacementSub?.unsubscribe();
  }

  async openCostSettingsModal() {
    const s = await this.supabaseService.getCompensationSettings();
    this.adminCostForm = {
      ...s,
      qtypeRates: {
        ...DEFAULT_COMPENSATION_SETTINGS.qtypeRates,
        ...(s.qtypeRates || {})
      }
    };
    this.showCostSettingsModal.set(true);
  }

  async saveAdminCostSettings() {
    this.savingCostSettings.set(true);
    try {
      if (this.adminCostForm.currency === 'USD') {
        this.adminCostForm.currencySymbol = '$';
      } else if (this.adminCostForm.currency === 'KHR') {
        this.adminCostForm.currencySymbol = '៛';
      }
      const ok = await this.supabaseService.saveCompensationSettings(this.adminCostForm);
      if (ok) {
        this.showToast('Compensation & Cost rates updated successfully!', 'success');
        this.showCostSettingsModal.set(false);
      } else {
        throw new Error('Save failed');
      }
    } catch (err: any) {
      this.showToast('Failed to save rates: ' + err.message, 'error');
    } finally {
      this.savingCostSettings.set(false);
    }
  }

  onSearchChange(value: string) {
    this.filterSearch.set(value);
    this.searchSubject.next(value);
  }

  onTeacherFilterChange(value: string) {
    this.filterTeacher.set(value);
    const currentCat = this.filterCategory();
    if (currentCat && this.getCategoryBranchFilterCount(currentCat) === 0) {
      this.filterCategory.set('');
    }
    this.currentPage.set(1);
  }

  private questionsLoadInFlight: Promise<void> | null = null;

  async loadAllQuestionsData(manageLoading: boolean = true): Promise<void> {
    if (this.questionsLoadInFlight) {
      return this.questionsLoadInFlight;
    }

    const run = async () => {
      if (manageLoading) {
        this.loading.set(true);
      }
      try {
        const data = await this.fetchAllRows<Question>((from, to) =>
          this.supabaseService.db
            .from('questions')
            .select('*, answers(*)')
            .is('deleted_at', null)
            .order('created_at', { ascending: false })
            .order('id', { ascending: true })
            .range(from, to)
        );

        const questions = data
          .filter(q => q.name !== '__SYSTEM_USER_RECORDS__')
          .map(q => this.sanitizeQuestionGlyphs(q));
        this.allQuestions.set(questions);
        void this.loadApprovalAuditLookup(questions);

        // Keep only selected question IDs that still exist in the active tab
        const currentSelected = this.selectedQuestionIds();
        if (currentSelected.size > 0) {
          const expectedStatus = this.activeTab() === 'pending' ? 'pending_review' :
                                 this.activeTab() === 'approved' ? 'approved' :
                                 this.activeTab() === 'rejected' ? 'rejected' :
                                 this.activeTab() === 'testing' ? 'testing' : 'draft';
          const validIds = new Set<string>();
          questions.forEach(item => {
            if (currentSelected.has(item.id) && item.status === expectedStatus) {
              validIds.add(item.id);
            }
          });
          if (validIds.size !== currentSelected.size) {
            this.selectedQuestionIds.set(validIds);
          }
        }

        // Also sync type counts
        this.loadQuestionTypeCounts();

        // Restore focus & continue on the edited question in Review queue
        const lastId = sessionStorage.getItem('last_edited_question_id');
        if (lastId) {
          // Prefer exact match, or latest version in the same family
          const exact = questions.find(item => item.id === lastId);
          const familyId = exact ? (exact.parent_id || exact.id) : lastId;
          const familyVersions = questions
            .filter(item => item.id === familyId || item.parent_id === familyId)
            .sort((a, b) => (b.version || 0) - (a.version || 0));
          const q = familyVersions[0] || exact;

          if (q) {
            const tab = (q.status === 'pending_review' || (q.status as string) === 'assigned') ? 'pending' : 
                        q.status === 'approved' ? 'approved' :
                        q.status === 'rejected' ? 'rejected' :
                        q.status === 'testing' ? 'testing' : 'draft';
            
            // Only auto-switch tab if there is no active selection in the current tab
            if (this.selectedQuestionIds().size === 0) {
              this.activeTab.set(tab);
            }

            // Restore Step 1 Review queue position directly to this question
            if (tab === 'pending') {
              this.reviewCurrentId.set(q.id);
              sessionStorage.setItem('admin_review_current_id', q.id);
            }

            setTimeout(() => {
              const list = this.filteredQuestions();
              const matchingIndex = list.findIndex(item => item.id === q.id || item.parent_id === q.id);
              
              if (matchingIndex !== -1) {
                const targetPage = Math.floor(matchingIndex / this.pageSize()) + 1;
                this.currentPage.set(targetPage);
                this.scrollToQuestion(q.id);
              }
            }, 100);
          }
        }
      } catch (e) {
        console.error('Error loading all questions:', e);
      } finally {
        if (manageLoading) {
          this.loading.set(false);
        }
        this.questionsLoadInFlight = null;
      }
    };

    this.questionsLoadInFlight = run();
    return this.questionsLoadInFlight;
  }



  async loadQuestionsForActiveTab() {
    await this.loadAllQuestionsData();
  }

  // Computed signals for the active list based on allQuestions and activeTab
  baseFilteredQuestions = computed(() => {
    const allQs = this.allQuestions();
    const status = this.activeTab() === 'pending' ? 'pending_review' : 
                   this.activeTab() === 'approved' ? 'approved' :
                   this.activeTab() === 'rejected' ? 'rejected' :
                   this.activeTab() === 'testing' ? 'testing' : 'draft';
    
    // 1. Filter for latest versions in family
    const familyMap = new Map<string, Question>();
    allQs.forEach(q => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });
    
    // 2. Filter by status, qtype, category, teacher
    let result = Array.from(familyMap.values()).filter(q => q.status === status);
    
    if (this.filterQtype()) result = result.filter(q => q.qtype === this.filterQtype());
    if (this.filterCategory()) {
      const branchIds = this.getCategoryBranchIds(this.filterCategory());
      result = result.filter(q => !!q.category_id && branchIds.has(q.category_id));
    }
    if (this.filterTeacher()) {
      const teacher = this.filterTeacher();
      result = result.filter(q => this.matchesTeacherFilter(q, teacher));
    }

    // 2b. Pre-testing specific sub-tab filter
    if (this.activeTab() === 'testing') {
      const subTab = this.pretestSubTab();
      if (subTab === 'from_ready') {
        result = result.filter(q => q.metadata && q.metadata['pretest_origin'] === 'ready');
      } else if (subTab === 'needs_data') {
        result = result.filter(q => !q.total_attempts || q.total_attempts === 0);
      } else if (subTab === 'in_progress') {
        result = result.filter(q => (q.total_attempts || 0) > 0 && (q.total_attempts || 0) < 20);
      } else if (subTab === 'ready_release') {
        result = result.filter(q => {
          const attempts = q.total_attempts || 0;
          const p = q.difficulty_index !== null && q.difficulty_index !== undefined ? Number(q.difficulty_index) : null;
          const d = q.discrimination_index !== null && q.discrimination_index !== undefined ? Number(q.discrimination_index) : null;
          return attempts >= 20 && p !== null && p >= 0.30 && p <= 0.85 && d !== null && d >= 0.25;
        });
      }

      if (this.filterPretestRoom()) {
        const room = this.testRooms().find(r => r.id === this.filterPretestRoom());
        if (room) {
          result = result.filter(q => q.category_id === room.subject_id);
        }
      }
    }
    
    // 3. Sort before sequence number mapping:
    // Testing tab prioritizes newly moved questions (moved_to_testing_at or updated_at desc)
    // Pending is oldest-first, others are newest-first
    const isPending = this.activeTab() === 'pending';
    const isTesting = this.activeTab() === 'testing';

    result.sort((a, b) => {
      if (isTesting) {
        const timeA = new Date((a.metadata && a.metadata['moved_to_testing_at']) || a.updated_at || a.created_at).getTime();
        const timeB = new Date((b.metadata && b.metadata['moved_to_testing_at']) || b.updated_at || b.created_at).getTime();
        return timeB - timeA;
      }
      const dateA = new Date(a.created_at).getTime();
      const dateB = new Date(b.created_at).getTime();
      return isPending ? dateA - dateB : dateB - dateA;
    });

    // 4. Map sequence numbers
    result = result.map((q, idx) => ({
      ...q,
      sequenceNumber: idx + 1
    }));

    // 5. Apply search filter (supporting sequence number "#45", keywords, and teacher name/email)
    const search = this.debouncedSearch().toLowerCase().trim();
    if (search) {
      result = result.filter(q => this.matchesSearchQuery(q, search, q.sequenceNumber));
    }

    const selectedTags = this.filterSelectedTags();
    if (selectedTags && selectedTags.length > 0) {
      result = result.filter(q => {
        const qTags = (q.metadata?.tags || []).map((t: string) => t.toLowerCase());
        return selectedTags.every(tag => qTags.includes(tag.toLowerCase()));
      });
    }

    return result;
  });

  misspelledQuestionsCount = computed(() => {
    const base = this.baseFilteredQuestions();
    if (!this.spellCheckService.isLoaded()) return 0;
    return base.filter(q => this.getQuestionSpellErrors(q) > 0).length;
  });

  categoryFilterCounts = computed(() => {
    const allQs = this.allQuestions();
    const status = this.activeTab() === 'pending' ? 'pending_review' : 
                   this.activeTab() === 'approved' ? 'approved' :
                   this.activeTab() === 'rejected' ? 'rejected' :
                   this.activeTab() === 'testing' ? 'testing' : 'draft';

    const familyMap = new Map<string, Question>();
    allQs.forEach(q => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });

    let result = Array.from(familyMap.values()).filter(q => q.status === status);

    if (this.filterQtype()) result = result.filter(q => q.qtype === this.filterQtype());
    if (this.filterTeacher()) {
      const teacher = this.filterTeacher();
      result = result.filter(q => this.matchesTeacherFilter(q, teacher));
    }

    if (this.activeTab() === 'testing') {
      const subTab = this.pretestSubTab();
      if (subTab === 'from_ready') {
        result = result.filter(q => q.metadata && q.metadata['pretest_origin'] === 'ready');
      } else if (subTab === 'needs_data') {
        result = result.filter(q => !q.total_attempts || q.total_attempts === 0);
      } else if (subTab === 'in_progress') {
        result = result.filter(q => (q.total_attempts || 0) > 0 && (q.total_attempts || 0) < 20);
      } else if (subTab === 'ready_release') {
        result = result.filter(q => {
          const attempts = q.total_attempts || 0;
          const p = q.difficulty_index !== null && q.difficulty_index !== undefined ? Number(q.difficulty_index) : null;
          const d = q.discrimination_index !== null && q.discrimination_index !== undefined ? Number(q.discrimination_index) : null;
          return attempts >= 20 && p !== null && p >= 0.30 && p <= 0.85 && d !== null && d >= 0.25;
        });
      }

      if (this.filterPretestRoom()) {
        const room = this.testRooms().find(r => r.id === this.filterPretestRoom());
        if (room) {
          result = result.filter(q => q.category_id === room.subject_id);
        }
      }
    }

    const search = this.debouncedSearch().toLowerCase().trim();
    if (search) {
      result = result.filter(q => this.matchesSearchQuery(q, search));
    }

    const selectedTags = this.filterSelectedTags();
    if (selectedTags && selectedTags.length > 0) {
      result = result.filter(q => {
        const qTags = (q.metadata?.tags || []).map((t: string) => t.toLowerCase());
        return selectedTags.every(tag => qTags.includes(tag.toLowerCase()));
      });
    }

    if (this.filterMisspelledOnly() && this.spellCheckService.isLoaded()) {
      result = result.filter(q => this.getQuestionSpellErrors(q) > 0);
    }

    const counts = new Map<string, number>();
    let total = 0;
    result.forEach(q => {
      total++;
      if (q.category_id) {
        counts.set(q.category_id, (counts.get(q.category_id) || 0) + 1);
      }
    });

    return { counts, total };
  });

  getCategoryBranchIds(catId: string): Set<string> {
    const ids = new Set<string>([catId]);
    const all = this.categories();
    const stack = [catId];
    while (stack.length > 0) {
      const curr = stack.pop()!;
      for (const c of all) {
        if (c.parent_id === curr && !ids.has(c.id)) {
          ids.add(c.id);
          stack.push(c.id);
        }
      }
    }
    return ids;
  }

  getCategoryFilterCount(catId: string): number {
    return this.categoryFilterCounts().counts.get(catId) || 0;
  }

  getCategoryBranchFilterCount(catId: string): number {
    const counts = this.categoryFilterCounts().counts;
    let sum = 0;
    this.getCategoryBranchIds(catId).forEach(id => {
      sum += counts.get(id) || 0;
    });
    return sum;
  }

  totalCategoryFilterCount = computed(() => this.categoryFilterCounts().total);

  filterableCategories = computed(() => {
    return this.categories().filter(cat => this.getCategoryBranchFilterCount(cat.id) > 0);
  });

  categoryFilterOptions = computed(() => {
    const allCats = this.categories();
    const directCounts = this.categoryFilterCounts().counts;
    const byId = new Map<string, any>();
    allCats.forEach(c => byId.set(c.id, c));

    // Precompute rolled-up branch count for each category
    const branchCounts = new Map<string, number>();
    allCats.forEach(cat => {
      let sum = 0;
      this.getCategoryBranchIds(cat.id).forEach(id => {
        sum += directCounts.get(id) || 0;
      });
      branchCounts.set(cat.id, sum);
    });

    const getAncestorNames = (cat: any): string[] => {
      const parents: string[] = [];
      let curr = cat;
      const seen = new Set<string>();
      while (curr?.parent_id && byId.has(curr.parent_id) && !seen.has(curr.parent_id)) {
        seen.add(curr.parent_id);
        curr = byId.get(curr.parent_id);
        parents.unshift(curr.name);
      }
      return parents;
    };

    const options: Array<{
      id: string;
      label: string;
      parentPath: string;
      fullPath: string;
      searchLabel: string;
      count: number;
      depth: number;
      isGlobal: boolean;
    }> = [
      {
        id: '',
        label: 'All Categories',
        parentPath: '',
        fullPath: 'All Categories',
        searchLabel: 'All Categories All Subjects',
        count: this.totalCategoryFilterCount(),
        depth: 0,
        isGlobal: false
      }
    ];

    // Depth-first traversal so every sub-category is grouped directly beneath its main category
    const visited = new Set<string>();
    const selectedId = this.filterCategory();

    const walk = (parentId: string | null, depth: number) => {
      const children = allCats.filter(c => {
        if (visited.has(c.id)) return false;
        if (parentId === null) {
          return !c.parent_id || !byId.has(c.parent_id);
        }
        return c.parent_id === parentId;
      });

      for (const cat of children) {
        const count = branchCounts.get(cat.id) || 0;
        if (count <= 0 && cat.id !== selectedId) continue;

        visited.add(cat.id);
        const parents = getAncestorNames(cat);
        const parentPath = parents.join(' / ');
        const fullPath = parentPath ? `${parentPath} / ${cat.name}` : cat.name;

        options.push({
          id: cat.id,
          label: cat.name,
          parentPath,
          fullPath,
          searchLabel: `${fullPath} ${cat.is_global ? 'global' : ''}`,
          count,
          depth,
          isGlobal: !!cat.is_global
        });

        walk(cat.id, depth + 1);
      }
    };

    walk(null, 0);
    return options;
  });

  onCategoryFilterChange(catId: string | null) {
    this.filterCategory.set(catId || '');
    this.currentPage.set(1);
  }

  filteredQuestions = computed(() => {
    const base = this.baseFilteredQuestions();
    if (!this.filterMisspelledOnly()) {
      return base;
    }
    const editingQId = this.editingTextQuestionId();
    const editingChoiceId = this.editingChoiceId();
    return base.filter(q => {
      if (q.id === editingQId) return true;
      if (editingChoiceId && q.answers?.some((a: any) => a.id === editingChoiceId)) return true;
      return this.getQuestionSpellErrors(q) > 0;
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

  onAdminPageChange(page: number, scrollToListTop = true) {
    const clamped = Math.max(1, Math.min(Number(page) || 1, this.totalPages()));
    this.currentPage.set(clamped);
    if (scrollToListTop) {
      this.isNavbarHidden.set(true);
      this.ignoreNavbarScrollUntil = Date.now() + 850;
      setTimeout(() => {
        const firstQ = this.paginatedQuestions()[0];
        const el =
          (firstQ ? document.getElementById('question-card-' + firstQ.id) : null) ||
          document.getElementById('admin-question-list-top');
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 30);
    }
  }

  onAdminPageSizeChange(size: number) {
    const nextSize = Math.max(1, Number(size) || 1);
    this.pageSize.set(nextSize);
    this.currentPage.set(1);
    try {
      localStorage.setItem('admin_questions_page_size', String(nextSize));
    } catch {}
    this.isNavbarHidden.set(true);
    this.ignoreNavbarScrollUntil = Date.now() + 850;
    setTimeout(() => {
      const firstQ = this.paginatedQuestions()[0];
      const el =
        (firstQ ? document.getElementById('question-card-' + firstQ.id) : null) ||
        document.getElementById('admin-question-list-top');
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 30);
  }

  private applyFilters(questions: Question[]): Question[] {
    let result = questions;

    const teacher = this.filterTeacher();
    if (teacher) {
      result = result.filter(q => this.matchesTeacherFilter(q, teacher));
    }

    const qtype = this.filterQtype();
    if (qtype) {
      result = result.filter(q => q.qtype === qtype);
    }

    const catId = this.filterCategory();
    if (catId) {
      const branchIds = this.getCategoryBranchIds(catId);
      result = result.filter(q => !!q.category_id && branchIds.has(q.category_id));
    }

    const search = this.debouncedSearch()?.toLowerCase();
    if (search) {
      result = result.filter(q => this.matchesSearchQuery(q, search));
    }

    return result;
  }

  filteredQuestionTypeCounts = computed(() => {
    const list = this.filteredQuestions();
    const countsMap: Record<string, number> = {};
    list.forEach(q => {
      countsMap[q.qtype] = (countsMap[q.qtype] || 0) + 1;
    });
    
    return Object.keys(countsMap).map(type => ({
      type,
      count: countsMap[type],
      label: this.typeLabels[type]?.label || type,
      icon: this.typeLabels[type]?.icon || '❓'
    })).sort((a, b) => b.count - a.count);
  });

  filterSelectedTags = signal<string[]>(
    JSON.parse(sessionStorage.getItem('admin_filter_selected_tags') || '[]')
  );
  filteredTagsSuggestions = signal<string[]>([]);

  searchTagFilters(event: any) {
    const query = event.query.toLowerCase().trim();
    const allTags = this.tagsList().map(t => t.name.toLowerCase());
    this.filteredTagsSuggestions.set(
      allTags.filter(tag => tag.includes(query))
    );
  }

  clearFilters() {
    this.filterTeacher.set('');
    this.filterQtype.set('');
    this.filterCategory.set('');
    this.filterSearch.set('');
    this.filterMisspelledOnly.set(false);
    this.filterSelectedTags.set([]);
    this.searchSubject.next('');
    this.currentPage.set(1);
  }

  toggleQtypeFilter(type: string) {
    this.filterQtype.set(this.filterQtype() === type ? '' : type);
    this.currentPage.set(1);
  }

  /** Percentage share of a question type across the whole bank */
  typePercent(count: number): number {
    const total = this.totalQuestions();
    return total > 0 ? Math.round((count / total) * 1000) / 10 : 0;
  }

  /** Apply a type filter from the summary dialog and close it */
  applyTypeFilterFromSummary(type: string) {
    this.toggleQtypeFilter(type);
    this.showTypeSummaryModal.set(false);
  }

  toggleMisspelledFilter() {
    const next = !this.filterMisspelledOnly();
    this.filterMisspelledOnly.set(next);
    if (next && !this.spellCheckActive()) {
      this.spellCheckActive.set(true);
    }
    this.currentPage.set(1);
  }

  hasActiveFilters = computed(() => {
    return !!(
      this.filterTeacher() || 
      this.filterQtype() || 
      this.filterCategory() || 
      this.filterSearch() || 
      this.filterMisspelledOnly() ||
      this.filterSelectedTags().length > 0
    );
  });

  async loadTagsData() {
    this.loadingTags.set(true);
    try {
      const { data: tagsData, error: tagsErr } = await this.supabaseService.db
        .from('tags')
        .select('id, name');
      
      if (tagsErr) throw tagsErr;

      const { data: linkData, error: linkErr } = await this.supabaseService.db
        .from('question_tags')
        .select('tag_id');

      if (linkErr) throw linkErr;

      const countMap = new Map<string, number>();
      (linkData || []).forEach((item: any) => {
        if (item.tag_id) {
          countMap.set(item.tag_id, (countMap.get(item.tag_id) || 0) + 1);
        }
      });

      const enrichedTags = (tagsData || []).map((tag: any) => ({
        id: tag.id,
        name: tag.name,
        count: countMap.get(tag.id) || 0
      })).sort((a: any, b: any) => b.count - a.count || a.name.localeCompare(b.name));

      this.tagsList.set(enrichedTags);
    } catch (e) {
      console.error('Error loading tags data:', e);
    } finally {
      this.loadingTags.set(false);
    }
  }

  async loadCategories() {
    const { data, error } = await this.supabaseService.db
      .from('question_categories')
      .select('*')
      .order('sort_order', { ascending: true });

    if (!error && data) {
      this.categories.set(data as Category[]);
    }
  }

  async loadTeachers() {
    // 1. Get all roles to identify teachers vs admins
    const { data: roles } = await this.supabaseService.db
      .from('user_roles')
      .select('user_id, role');

    // 2. Get all profiles
    const { data: profiles } = await this.supabaseService.db
      .from('profiles')
      .select('id, full_name, email');

    // 3. Get all unique authors from questions (paginated to bypass 1,000-row PostgREST cap)
    let qMeta: any[] = [];
    try {
      qMeta = await this.fetchAllRows<any>((from, to) =>
        this.supabaseService.db
          .from('questions')
          .select('id, created_by, status, metadata')
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      );
    } catch (err) {
      console.error('Failed to load question author metadata:', err);
    }

    const profileMap = new Map<string, {id: string, name: string, email?: string, isExplicitTeacher: boolean}>();

    // Fill from profiles first
    profiles?.forEach(p => {
      let role = roles?.find(r => r.user_id === p.id)?.role;
      if (!role) {
        if (p.email === 'teacher@mail.com' || p.email === 'user1@mail.com') {
          role = 'teacher';
        } else if (p.email === 'admin@mail.com') {
          role = 'admin';
        } else if (p.email === 'teacher2@mail.com') {
          role = 'assistant_teacher';
        }
      }
      profileMap.set(p.id, { 
        id: p.id,
        name: p.full_name, 
        email: p.email,
        isExplicitTeacher: role === 'teacher'
      });
    });

    // Augment with roles (even if no profile yet)
    roles?.forEach(r => {
      if (!profileMap.has(r.user_id)) {
        profileMap.set(r.user_id, {
          id: r.user_id,
          name: `User (${r.user_id.substring(0, 5)})`,
          isExplicitTeacher: r.role === 'teacher'
        });
      }
    });

    // Augment with question metadata (authors who might not have profiles/roles)
    qMeta?.forEach(q => {
      const meta = (q.metadata as any) || {};
      // Use author_id from metadata (true author), fallback to created_by
      const uid = meta.author_id || q.created_by;
      const existing = profileMap.get(uid);
      // Only use author_name — never use modified_by (that's whoever last edited, not the author)
      const metaName = meta.author_name;
      const metaEmail = meta.author_email;

      if (metaName || metaEmail) {
        if (!existing) {
          profileMap.set(uid, { 
            id: uid,
            name: metaName || `Teacher (${uid.substring(0, 5)})`, 
            email: metaEmail,
            isExplicitTeacher: false 
          });
        } else {
          // Only override if the existing name is generic (auto-generated placeholder)
          const isGeneric = !existing.name || existing.name.startsWith('User (') || existing.name.startsWith('Teacher (');
          if (isGeneric || !existing.email) {
            profileMap.set(uid, {
              ...existing,
              name: (isGeneric && metaName) ? metaName : existing.name,
              email: existing.email || metaEmail
            });
          }
        }
      }
    });

    // Filter to show:
    // 1. Anyone with role='teacher'
    // 2. Anyone who has authored a question
    // 3. Anyone with a profile (they are registered users)
    const teachers: Teacher[] = Array.from(profileMap.values())
      .map(u => ({
        id: u.id,
        name: u.name || u.email || `Teacher (${u.id.substring(0, 5)})`,
        email: u.email,
        role: roles?.find(r => r.user_id === u.id)?.role || 'teacher'
      }));

    this.allRegisteredTeachers.set(teachers);
    this.allQuestionsMeta.set(qMeta || []);
  }

  viewTeacherDetails(id: string) {
    this.selectedTeacherId.set(id);
    this.currentView.set('report');
  }

  async markAsPaid(question: Question) {
    const metadata = {
      ...(question.metadata || {}),
      paid_at: new Date().toISOString(),
      paid_by: this.supabaseService.currentUserName
    };

    const { error } = await this.supabaseService.db
      .from('questions')
      .update({ metadata })
      .eq('id', question.id);

    if (!error) {
      this.messageService.add({ severity: 'success', summary: 'Success', detail: 'Question marked as paid' });
      this.loadAllQuestionsData();
    }
  }

  async batchSettleCurrentMonth(teacherId?: string) {
    const tid = teacherId || this.selectedTeacherId();
    if (!tid) return;

    const teacher = this.availableTeachers().find(t => t.id === tid) || this.allRegisteredTeachers().find(t => t.id === tid);
    const teacherName = teacher?.name || 'Teacher';
    const month = this.selectedBillingMonth();
    const periodLabel = month === 'all' ? 'All Unsettled Tasks' : `Month (${month})`;

    const unpaidApprovedTasks = this.selectedTeacherTasks().filter(t => !t.isPaid && t.status === 'approved');
    if (unpaidApprovedTasks.length === 0) {
      this.showToast(`No unsettled approved questions found for ${periodLabel}.`, 'info');
      return;
    }

    const totalPayout = unpaidApprovedTasks.reduce((sum, t) => sum + (t.payoutAmount || 0), 0);
    const formattedTotal = this.supabaseService.formatCurrency(totalPayout);

    const confirmMsg = `Confirm monthly payroll settlement for ${teacherName}?\n\nPeriod: ${periodLabel}\nTotal Approved Questions: ${unpaidApprovedTasks.length}\nTotal Payout: ${formattedTotal}`;
    if (!confirm(confirmMsg)) return;

    this.batchSettling.set(true);
    try {
      const qIds = unpaidApprovedTasks.map(t => t.id);
      const settlementPeriod = month === 'all' ? new Date().toISOString().substring(0, 7) : month;
      const ok = await this.supabaseService.batchSettleQuestions(qIds, settlementPeriod, `Monthly settlement for ${teacherName} (${periodLabel})`);

      if (ok) {
        this.showToast(`Successfully settled ${unpaidApprovedTasks.length} questions (${formattedTotal}) for ${teacherName}!`, 'success');
        await this.loadAllQuestionsData();
      } else {
        throw new Error('Database update returned failure');
      }
    } catch (err: any) {
      this.showToast('Batch settlement failed: ' + err.message, 'error');
    } finally {
      this.batchSettling.set(false);
    }
  }

  exportMonthlyStatement(teacherId?: string) {
    const tid = teacherId || this.selectedTeacherId();
    if (!tid) return;

    const teacher = this.availableTeachers().find(t => t.id === tid) || this.allRegisteredTeachers().find(t => t.id === tid);
    const teacherName = teacher?.name || 'Teacher';
    const teacherEmail = teacher?.email || 'N/A';
    const month = this.selectedBillingMonth();
    const periodLabel = month === 'all' ? 'All Time' : month;

    const tasks = this.selectedTeacherTasks();
    if (tasks.length === 0) {
      this.showToast('No tasks to export.', 'info');
      return;
    }

    // Build CSV Content
    let csv = `\uFEFF`; // UTF-8 BOM for Excel compatibility
    csv += `MONTHLY SETTLEMENT & PAYROLL STATEMENT\n`;
    csv += `Teacher Name,${this.escapeCsv(teacherName)}\n`;
    csv += `Teacher Email,${this.escapeCsv(teacherEmail)}\n`;
    csv += `Billing Period,${this.escapeCsv(periodLabel)}\n`;
    csv += `Generated Date,${new Date().toISOString()}\n`;
    csv += `\n`;
    csv += `Question ID,Question Title,Format,Role,Status,Payment Status,Settlement Period,Rate / Payout,Created Date,Updated Date\n`;

    let totalBillable = 0;
    let totalEarned = 0;

    tasks.forEach(q => {
      const isApproved = q.status === 'approved';
      if (isApproved) {
        totalBillable++;
        totalEarned += (q.payoutAmount || 0);
      }
      const plainTitle = (q.name || q.question_text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      const roleStr = q.isAuthor ? 'Author' : (q.isReviewer ? 'Reviewer' : 'Contributor');
      const payStatus = q.isPaid ? 'Settled' : (isApproved ? 'Ready for Payout' : 'In Progress');
      const period = q.settlementPeriod || (isApproved ? periodLabel : '---');

      csv += [
        this.escapeCsv(q.id),
        this.escapeCsv(plainTitle),
        this.escapeCsv(q.qtype),
        this.escapeCsv(roleStr),
        this.escapeCsv(q.status),
        this.escapeCsv(payStatus),
        this.escapeCsv(period),
        this.escapeCsv(this.supabaseService.formatCurrency(q.payoutAmount || 0)),
        this.escapeCsv(q.created_at ? new Date(q.created_at).toLocaleDateString() : ''),
        this.escapeCsv(q.updated_at ? new Date(q.updated_at).toLocaleDateString() : '')
      ].join(',') + '\n';
    });

    csv += `\n`;
    csv += `SUMMARY\n`;
    csv += `Total Tasks,${tasks.length}\n`;
    csv += `Total Approved Billable Questions,${totalBillable}\n`;
    csv += `Total Settlement Amount,${this.escapeCsv(this.supabaseService.formatCurrency(totalEarned))}\n`;

    // Trigger download
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Monthly_Statement_${teacherName.replace(/\s+/g, '_')}_${periodLabel}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    this.showToast(`Exported monthly statement for ${teacherName}`, 'success');
  }

  private escapeCsv(val: any): string {
    if (val === null || val === undefined) return '""';
    const str = String(val).replace(/"/g, '""');
    return `"${str}"`;
  }

  clearSelection() {
    this.selectedQuestionIds.set(new Set());
  }

  async updateStatus(id: string, status: 'approved' | 'rejected' | 'testing') {
    const localQ = this.allQuestions().find(item => item.id === id);

    // Replace raw prompt() on reject with the structured QA Review & Comments Drawer
    if (status === 'rejected' && localQ) {
      this.openReviewDrawer(localQ, 'quality');
      return;
    }

    // Automated Pre-Flight Quality Gate before releasing a question to Ready (Approved)
    if (status === 'approved' && localQ) {
      const comments = await this.collabService.loadComments(localQ.id, localQ.parent_id || localQ.id, localQ.metadata?.comments || []);
      const openBlockers = comments.filter(c => c.severity === 'blocker' && !c.resolved_at).length;
      const report = this.qualityService.evaluateQuestionQuality({
        question: localQ,
        answers: localQ.answers || [],
        openBlockerComments: openBlockers,
        siblingQuestions: this.allQuestions()
      });

      if (!report.passed) {
        this.messageService.add({
          severity: 'error',
          summary: 'Quality Release Gate Blocked',
          detail: `${report.blockers.length} critical issue(s): ${report.blockers[0].title}. Resolve in QA Review first.`
        });
        this.openReviewDrawer(localQ, 'quality');
        return;
      }
    }

    // Fetch the question to get details and current status
    const { data: question } = await this.supabaseService.db
      .from('questions')
      .select('name, status, created_by, parent_id, metadata')
      .eq('id', id)
      .single();

    let extraMetadata: any = null;
    const nowIso = new Date().toISOString();

    if (question && status === 'testing') {
      const prevOrigin = question.status === 'approved' ? 'ready' : (question.status === 'pending_review' ? 'review' : 'draft');
      extraMetadata = {
        ...(question.metadata || {}),
        pretest_origin: prevOrigin,
        moved_to_testing_at: nowIso
      };
    } else if (question && status === 'approved') {
      extraMetadata = {
        ...(question.metadata || {}),
        approved_at: nowIso,
        approved_by: this.supabaseService.currentUserName || 'Admin',
        approved_by_id: this.supabaseService.currentUser()?.id || null
      };
    }

    const updateData: any = { status };
    if (extraMetadata) {
      updateData.metadata = extraMetadata;
    }

    const { error } = await this.supabaseService.db
      .from('questions')
      .update(updateData)
      .eq('id', id);

    if (!error) {
      await this.collabService.logAuditEvent({
        familyId: question?.parent_id || id,
        questionId: id,
        action: `status_${status}`,
        fromStatus: question?.status || null,
        toStatus: status
      });

      await this.supabaseService.db
        .from('assignments')
        .update({ 
          status: status === 'approved' ? 'completed' : 'rejected',
          completed_at: status === 'approved' ? new Date().toISOString() : null
        })
        .eq('question_id', id)
        .is('completed_at', null);

      // Automatically clear (mark read) task notifications for all assigned reviewers
      this.notificationService.markReviewNotificationsAsRead(id);

      // Retract active review notifications
      if (status === 'rejected') {
        await this.notificationService.retractReviewNotifications(id);
      }

      // Notify the question author about the status change
      if (question) {
        const authorId = question.metadata?.author_id || question.created_by;
        const adminName = this.supabaseService.currentUserName;
        
        if (status === 'testing') {
          this.notificationService.createNotification(
            authorId,
            'question_testing',
            'Question in Testing Pool',
            `${adminName} moved your question "${question.name}" to the practice & pre-testing pool.`,
            { question_id: id, status, reviewed_by: adminName }
          );
        } else {
          this.notificationService.createNotification(
            authorId,
            status === 'approved' ? 'question_approved' : 'question_rejected',
            `Question ${status === 'approved' ? 'Approved' : 'Rejected'}`,
            `${adminName} has ${status} your question "${question.name}".`,
            { question_id: id, status, reviewed_by: adminName }
          );
        }
      }

      this.messageService.add({
        severity: 'success',
        summary: 'Success',
        detail: status === 'testing' ? 'Question moved to Pre-Testing Pool' :
                status === 'approved' ? 'Question approved for production' :
                status === 'rejected' ? 'Question marked as revision needed' : 'Status updated'
      });

      if (this.selectedQuestionIds().has(id)) {
        const next = new Set(this.selectedQuestionIds());
        next.delete(id);
        this.selectedQuestionIds.set(next);
      }

      this.loadAllQuestionsData();
      this.loadQuestionTypeCounts();
    }
  }

  // --- PRE-TESTING & QUALITY ANALYSIS ENGINE METHODS ---

  isQuestionSelected(id: string): boolean {
    return this.selectedQuestionIds().has(id);
  }

  toggleSelectQuestion(id: string) {
    const current = new Set(this.selectedQuestionIds());
    if (current.has(id)) {
      current.delete(id);
    } else {
      current.add(id);
    }
    this.selectedQuestionIds.set(current);
  }

  toggleSelectAll() {
    const visible = this.filteredQuestions();
    const current = this.selectedQuestionIds();
    const allSelected = visible.length > 0 && visible.every(q => current.has(q.id));
    
    if (allSelected) {
      this.selectedQuestionIds.set(new Set());
    } else {
      const next = new Set(current);
      visible.forEach(q => next.add(q.id));
      this.selectedQuestionIds.set(next);
      const totalPages = Math.ceil(visible.length / this.pageSize());
      if (totalPages > this.currentPage()) {
        this.currentPage.set(totalPages);
      }
    }
  }

  loadAllQuestionsToView() {
    const totalPages = Math.ceil(this.filteredQuestions().length / this.pageSize());
    this.currentPage.set(Math.max(1, totalPages));
  }

  isAllSelected = computed(() => {
    const visible = this.filteredQuestions();
    if (visible.length === 0) return false;
    const current = this.selectedQuestionIds();
    return visible.every(q => current.has(q.id));
  });

  async bulkUpdateStatus(status: 'testing' | 'approved' | 'rejected') {
    const ids = Array.from(this.selectedQuestionIds());
    if (ids.length === 0) return;

    // Pre-Flight Quality Gate on Bulk Release to Approved
    if (status === 'approved') {
      const allQs = this.allQuestions();
      const failedItems = ids
        .map(id => allQs.find(q => q.id === id))
        .filter((q): q is Question => !!q)
        .map(q => ({
          q,
          report: this.qualityService.evaluateQuestionQuality({
            question: q,
            answers: q.answers || [],
            siblingQuestions: allQs
          })
        }))
        .filter(x => !x.report.passed);

      if (failedItems.length > 0) {
        this.messageService.add({
          severity: 'error',
          summary: 'Bulk Release Blocked by Quality Gate',
          detail: `${failedItems.length} selected question(s) have critical blockers (e.g. "${failedItems[0].q.name}": ${failedItems[0].report.blockers[0].title}). Fix them before approving.`
        });
        this.openReviewDrawer(failedItems[0].q, 'quality');
        return;
      }
    }

    const actionLabels: Record<string, string> = {
      testing: 'Move to Test Pool',
      approved: 'Approve for Production',
      rejected: 'Reject / Revision Needed'
    };

    const confirmMsg = `Are you sure you want to "${actionLabels[status]}" for ${ids.length} selected question(s)?`;
    if (!confirm(confirmMsg)) return;

    this.loading.set(true);
    try {
      const nowIso = new Date().toISOString();
      const allQs = this.allQuestions();
      const idSet = new Set(ids);

      // Perform updates with metadata tracking
      if (status === 'testing') {
        const updatePromises = ids.map(id => {
          const q = allQs.find(item => item.id === id);
          const prevOrigin = q?.status === 'approved' ? 'ready' : (q?.status === 'pending_review' ? 'review' : 'draft');
          const meta = {
            ...(q?.metadata || {}),
            pretest_origin: prevOrigin,
            moved_to_testing_at: nowIso
          };
          return this.supabaseService.db
            .from('questions')
            .update({ status, metadata: meta, updated_at: nowIso })
            .eq('id', id);
        });
        await Promise.all(updatePromises);
      } else {
        const { error } = await this.supabaseService.db
          .from('questions')
          .update({ status, updated_at: nowIso })
          .in('id', ids);

        if (error) throw error;
      }

      if (status === 'testing') {
        await this.preTestService.recalculateMetrics().catch(e => console.warn(e));
      }

      this.messageService.add({
        severity: 'success',
        summary: 'Bulk Action Success',
        detail: `Successfully updated ${ids.length} question(s) to "${status}"`
      });

      this.selectedQuestionIds.set(new Set());
      await this.loadAllQuestionsData();
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Bulk Action Failed',
        detail: err.message || 'Operation failed'
      });
    } finally {
      this.loading.set(false);
    }
  }

  async recalculateQualityMetrics() {
    this.loading.set(true);
    try {
      await this.preTestService.recalculateMetrics();
      this.messageService.add({
        severity: 'success',
        summary: 'Recalculation Complete',
        detail: 'Item analysis & psychometric metrics recalculated successfully!'
      });
      await this.loadAllQuestionsData();
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Recalculation Error',
        detail: err.message || 'Failed to recalculate metrics'
      });
    } finally {
      this.loading.set(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Pre-Test Room Management Methods
  // ---------------------------------------------------------------------------

  async loadTestRooms() {
    if (!this.testPoolEnabled) return;
    this.loadingRooms.set(true);
    try {
      const rooms = await this.preTestService.listRooms();
      // Ensure all rooms operate in Slido single-code mode (no separate passcode)
      for (const r of rooms) {
        if (r.has_passcode) {
          this.preTestService.setRoomPasscode(r.id, null).catch(() => {});
          r.has_passcode = false;
        }
      }
      this.testRooms.set(rooms);
    } catch (err: any) {
      console.warn('Failed to load test rooms:', err);
    } finally {
      this.loadingRooms.set(false);
    }
  }

  openCreateRoomModal(subjectId?: string) {
    this.pendingRoomPinnedQuestionIds.set([]);
    this.createdRoomResult.set(null);
    this.roomLinkCopyLabel.set('');
    this.newRoomTitle.set('');
    this.newRoomPasscode.set('');
    this.newRoomAudience.set('any');
    this.newRoomQuestionLimit.set(null);
    this.newRoomTimeLimitMinutes.set(null);
    this.newRoomQuestionLimitText.set('');
    this.newRoomTimeLimitText.set('');
    this.newRoomExpiresInDays.set(7);
    this.newRoomSubjectId.set(subjectId || '');

    this.showCreateRoomModal.set(true);
  }

  resetCreateRoomForm() {
    this.pendingRoomPinnedQuestionIds.set([]);
    this.createdRoomResult.set(null);
    this.roomLinkCopyLabel.set('');
    this.newRoomTitle.set('');
    this.newRoomSubjectId.set('');
    this.newRoomPasscode.set('');
    this.newRoomAudience.set('any');
    this.newRoomQuestionLimit.set(null);
    this.newRoomTimeLimitMinutes.set(null);
    this.newRoomQuestionLimitText.set('');
    this.newRoomTimeLimitText.set('');
    this.newRoomExpiresInDays.set(7);
  }

  openCreatedRoomView(room: TestRoomAdminItem) {
    this.createdRoomResult.set(room);
    this.roomLinkCopyLabel.set('');
    this.showCreateRoomModal.set(true);
  }

  createRoomWithSelectedQuestions() {
    const ids = Array.from(this.selectedQuestionIds());
    if (ids.length === 0) return;

    const allQs = this.allQuestions();
    const selectedQs = allQs.filter(q => ids.includes(q.id));
    
    // Detect primary subject from selection
    const firstCat = selectedQs[0]?.category_id;
    const catName = this.getCategoryName(firstCat) || 'Test Session';

    this.pendingRoomPinnedQuestionIds.set(ids);
    this.createdRoomResult.set(null);
    this.roomLinkCopyLabel.set('');
    this.newRoomTitle.set(`${catName} Practice (${ids.length} Qs)`);
    this.newRoomSubjectId.set(firstCat || (this.categories()[0]?.id || ''));
    this.newRoomQuestionLimit.set(ids.length);
    this.newRoomQuestionLimitText.set(String(ids.length));
    this.newRoomTimeLimitMinutes.set(null);
    this.newRoomTimeLimitText.set('');
    this.newRoomAudience.set('any');
    this.newRoomExpiresInDays.set(7);

    this.showCreateRoomModal.set(true);
  }

  closeCreateRoomModal() {
    this.showCreateRoomModal.set(false);
    this.createdRoomResult.set(null);
    this.roomLinkCopyLabel.set('');
  }

  async copyCreatedRoomLink() {
    const room = this.createdRoomResult();
    if (!room) return;
    const url = this.getRoomUrl(room.room_code);
    try {
      await navigator.clipboard.writeText(url);
      this.roomLinkCopyLabel.set('Link copied');
    } catch {
      this.roomLinkCopyLabel.set('Select the link to copy it');
    }
  }

  async handleCreateRoom() {
    if (!this.canMakeTestRoom()) return;

    const title = this.newRoomTitle().trim();
    const subjectId = this.newRoomSubjectId();
    const limitStr = this.newRoomQuestionLimitText().trim();
    const timeStr = this.newRoomTimeLimitText().trim();
    const questionLimit = limitStr ? Number(limitStr) : null;
    const timeLimitMinutes = timeStr ? Number(timeStr) : null;

    this.newRoomQuestionLimit.set(questionLimit);
    this.newRoomTimeLimitMinutes.set(timeLimitMinutes);

    this.creatingRoom.set(true);
    try {
      let expiresAt: string | null = null;
      const days = this.newRoomExpiresInDays();
      if (days && days > 0) {
        const d = new Date();
        d.setDate(d.getDate() + days);
        expiresAt = d.toISOString();
      }
      this.createdRoomExpiresDays.set(days || 7);

      const res = await this.preTestService.createRoom({
        title,
        subject_id: subjectId,
        passcode: undefined,
        audience: this.newRoomAudience(),
        question_limit: questionLimit,
        time_limit_minutes: timeLimitMinutes,
        expires_at: expiresAt
      });

      // Pin exact selected questions to this room (Pre-Testing 2.0)
      const pinnedIds = this.pendingRoomPinnedQuestionIds();
      if (pinnedIds.length > 0) {
        try {
          await this.preTestService.setRoomQuestions(res.id, pinnedIds);
        } catch (pinErr) {
          console.warn('Could not pin room questions (apply migration 20261217 to enable):', pinErr);
        } finally {
          this.pendingRoomPinnedQuestionIds.set([]);
        }
      }

      await this.loadTestRooms();

      const created = this.testRooms().find(r => r.room_code === res.room_code) || {
        id: res.id,
        room_code: res.room_code,
        title,
        subject_id: subjectId,
        subject_name: this.getCategoryName(subjectId),
        audience: this.newRoomAudience(),
        question_limit: questionLimit,
        time_limit_minutes: timeLimitMinutes,
        is_active: true,
        expires_at: expiresAt,
        created_at: new Date().toISOString(),
        attempts: 0,
        avg_percentage: null,
        pinned_question_count: pinnedIds.length || undefined
      } as TestRoomAdminItem;

      this.roomLinkCopyLabel.set('');
      this.createdRoomResult.set(created);
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Creation Failed',
        detail: err.message || 'Could not create test room'
      });
    } finally {
      this.creatingRoom.set(false);
    }
  }

  openShareRoomModal(room: TestRoomAdminItem) {
    this.router.navigate(['/present', room.room_code]);
  }

  closeShareRoomModal() {
    this.showRoomShareModal.set(false);
    this.activeShareRoom.set(null);
  }

  getBaseTestUrl(): string {
    return `${window.location.origin}/test`;
  }

  getRoomUrl(roomCode: string): string {
    const origin = window.location.origin;
    return `${origin}/test?room=${roomCode}`;
  }

  getRoomQrUrl(roomCode: string): string {
    const url = this.getRoomUrl(roomCode);
    return `https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=10&data=${encodeURIComponent(url)}`;
  }

  async copyRoomCode(roomCode: string) {
    try {
      await navigator.clipboard.writeText(roomCode);
      this.messageService.add({
        severity: 'success',
        summary: 'Code Copied!',
        detail: `Room code #${roomCode} copied to clipboard.`
      });
    } catch {
      this.messageService.add({
        severity: 'info',
        summary: 'Room Code',
        detail: `#${roomCode}`
      });
    }
  }

  async copyRoomUrl(roomCode: string) {
    const url = this.getRoomUrl(roomCode);
    try {
      await navigator.clipboard.writeText(url);
      this.messageService.add({
        severity: 'success',
        summary: 'Link Copied!',
        detail: 'Direct test link copied to clipboard.'
      });
    } catch {
      this.messageService.add({
        severity: 'info',
        summary: 'Share Link',
        detail: url
      });
    }
  }

  async toggleRoomActive(room: TestRoomAdminItem) {
    const next = !room.is_active;
    try {
      await this.preTestService.setRoomActive(room.id, next);
      room.is_active = next;
      this.messageService.add({
        severity: 'success',
        summary: next ? 'Room Opened' : 'Room Closed',
        detail: `Room ${room.room_code} is now ${next ? 'open' : 'closed'}.`
      });
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Action Failed',
        detail: err.message || 'Could not update room status'
      });
    }
  }

  async handleDeleteRoom(room: TestRoomAdminItem) {
    if (!confirm(`Are you sure you want to delete test room "${room.title}" (${room.room_code})?`)) {
      return;
    }
    try {
      await this.preTestService.deleteRoom(room.id);
      this.messageService.add({
        severity: 'success',
        summary: 'Deleted',
        detail: `Room ${room.room_code} has been removed.`
      });
      await this.loadTestRooms();
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Delete Failed',
        detail: err.message || 'Could not delete room'
      });
    }
  }

  async openRoomResultsModal(room: TestRoomAdminItem) {
    this.activeResultsRoom.set(room);
    this.showRoomResultsModal.set(true);
    this.loadingRoomResults.set(true);
    try {
      const results = await this.preTestService.getRoomResults(room.id);
      this.roomParticipantsResults.set(results);
    } catch (err: any) {
      console.warn('Failed to load room results:', err);
    } finally {
      this.loadingRoomResults.set(false);
    }
  }

  closeRoomResultsModal() {
    this.showRoomResultsModal.set(false);
    this.activeResultsRoom.set(null);
    this.roomParticipantsResults.set([]);
  }

  // ---------------------------------------------------------------------------
  // Room Question Management (View Total, Add from Bank, Quick Create, Remove)
  // ---------------------------------------------------------------------------

  getLatestFamilyQuestions(): Question[] {
    const familyMap = new Map<string, Question>();
    for (const q of this.allQuestions()) {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    }
    return Array.from(familyMap.values());
  }

  getSubjectTestingCount(subjectId: string): number {
    if (!subjectId) return 0;
    return this.getLatestFamilyQuestions().filter(
      q => q.category_id === subjectId && q.status === 'testing'
    ).length;
  }

  getSubjectTotalCount(subjectId: string): number {
    if (!subjectId) return 0;
    return this.getLatestFamilyQuestions().filter(
      q => q.category_id === subjectId
    ).length;
  }

  getRoomPoolCount(room: TestRoomAdminItem): number {
    if (room.pinned_question_count && room.pinned_question_count > 0) {
      return room.pinned_question_count;
    }
    return this.getSubjectTestingCount(room.subject_id);
  }

  getRoomServedCount(room: TestRoomAdminItem): number {
    const pool = this.getRoomPoolCount(room);
    return room.question_limit ? Math.min(room.question_limit, pool) : pool;
  }

  roomActiveQuestions = computed(() => {
    const room = this.activeManageRoom();
    if (!room) return [];
    return this.getLatestFamilyQuestions().filter(
      q => q.category_id === room.subject_id && q.status === 'testing'
    );
  });

  roomBankCandidateQuestions = computed(() => {
    const room = this.activeManageRoom();
    if (!room) return [];
    const sameSubjectOnly = this.roomBankSameSubjectOnly();
    const search = this.roomBankSearch().trim().toLowerCase();

    return this.getLatestFamilyQuestions().filter(q => {
      // Exclude questions already active in this room
      if (q.category_id === room.subject_id && q.status === 'testing') {
        return false;
      }
      if (sameSubjectOnly && q.category_id !== room.subject_id) {
        return false;
      }
      if (search) {
        const nameMatch = (q.name || '').toLowerCase().includes(search);
        const textMatch = (q.question_text || '').toLowerCase().includes(search);
        return nameMatch || textMatch;
      }
      return true;
    });
  });

  openManageRoomQuestionsModal(room: TestRoomAdminItem, defaultTab?: 'active' | 'bank' | 'create') {
    this.activeManageRoom.set(room);
    this.roomBankSearch.set('');
    this.roomBankSelectedIds.set(new Set());

    const subjectBankCount = this.getLatestFamilyQuestions().filter(
      q => q.category_id === room.subject_id && q.status !== 'testing'
    ).length;
    // If subject has no candidate questions in bank, automatically show all subjects in bank
    this.roomBankSameSubjectOnly.set(subjectBankCount > 0);

    if (defaultTab) {
      this.roomManageTab.set(defaultTab);
    } else if (this.getRoomPoolCount(room) === 0) {
      // When room has 0 questions, jump straight to Add from Bank or Quick Create
      const totalBank = this.getLatestFamilyQuestions().length;
      this.roomManageTab.set(totalBank > 0 ? 'bank' : 'create');
    } else {
      this.roomManageTab.set('active');
    }

    this.resetQuickQuestionForm();
    this.showRoomQuestionsModal.set(true);
  }

  closeManageRoomQuestionsModal() {
    this.showRoomQuestionsModal.set(false);
    this.activeManageRoom.set(null);
    this.roomBankSelectedIds.set(new Set());
    this.roomActiveSelectedIds.set(new Set());
  }

  roomActiveSelectedIds = signal<Set<string>>(new Set());

  toggleActiveQuestionSelect(id: string) {
    const next = new Set(this.roomActiveSelectedIds());
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    this.roomActiveSelectedIds.set(next);
  }

  toggleSelectAllActiveQuestions() {
    const active = this.roomActiveQuestions();
    const current = this.roomActiveSelectedIds();
    const allSelected = active.length > 0 && active.every(q => current.has(q.id));
    if (allSelected) {
      this.roomActiveSelectedIds.set(new Set());
    } else {
      this.roomActiveSelectedIds.set(new Set(active.map(q => q.id)));
    }
  }

  async bulkRemoveSelectedFromRoom() {
    const ids = Array.from(this.roomActiveSelectedIds());
    if (ids.length === 0) return;
    const room = this.activeManageRoom();
    if (!room) return;

    this.updatingRoomQuestions.set(true);
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ status: 'pending_review' })
        .in('id', ids);

      if (error) throw error;

      this.allQuestions.set(
        this.allQuestions().map(item =>
          ids.includes(item.id) ? { ...item, status: 'pending_review' } : item
        )
      );

      this.roomActiveSelectedIds.set(new Set());

      this.messageService.add({
        severity: 'success',
        summary: 'Questions Removed',
        detail: `Removed ${ids.length} question(s) from Room #${room.room_code}.`
      });

      this.loadQuestionsForActiveTab();
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Bulk Remove Failed',
        detail: err.message || 'Could not remove selected questions'
      });
    } finally {
      this.updatingRoomQuestions.set(false);
    }
  }

  toggleBankQuestionSelect(id: string) {
    const next = new Set(this.roomBankSelectedIds());
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    this.roomBankSelectedIds.set(next);
  }

  toggleSelectAllBankQuestions() {
    const visible = this.roomBankCandidateQuestions();
    const current = this.roomBankSelectedIds();
    const allSelected = visible.length > 0 && visible.every(q => current.has(q.id));
    if (allSelected) {
      this.roomBankSelectedIds.set(new Set());
    } else {
      this.roomBankSelectedIds.set(new Set(visible.map(q => q.id)));
    }
  }

  async addQuestionToRoom(q: Question) {
    const room = this.activeManageRoom();
    if (!room) return;

    this.updatingRoomQuestions.set(true);
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({
          status: 'testing',
          category_id: room.subject_id
        })
        .eq('id', q.id);

      if (error) throw error;

      // Update local state immediately
      this.allQuestions.set(
        this.allQuestions().map(item =>
          item.id === q.id ? { ...item, status: 'testing', category_id: room.subject_id } : item
        )
      );

      this.messageService.add({
        severity: 'success',
        summary: 'Added to Room',
        detail: `"${q.name}" is now active in Room #${room.room_code}.`
      });

      this.loadQuestionsForActiveTab();
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Failed to Add',
        detail: err.message || 'Could not add question to room'
      });
    } finally {
      this.updatingRoomQuestions.set(false);
    }
  }

  async bulkAddSelectedToRoom() {
    const room = this.activeManageRoom();
    const ids = Array.from(this.roomBankSelectedIds());
    if (!room || ids.length === 0) return;

    this.updatingRoomQuestions.set(true);
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({
          status: 'testing',
          category_id: room.subject_id
        })
        .in('id', ids);

      if (error) throw error;

      const idSet = new Set(ids);
      this.allQuestions.set(
        this.allQuestions().map(item =>
          idSet.has(item.id) ? { ...item, status: 'testing', category_id: room.subject_id } : item
        )
      );

      this.roomBankSelectedIds.set(new Set());
      this.roomManageTab.set('active');

      this.messageService.add({
        severity: 'success',
        summary: 'Questions Added!',
        detail: `Added ${ids.length} question(s) to Room #${room.room_code}.`
      });

      this.loadQuestionsForActiveTab();
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Bulk Add Failed',
        detail: err.message || 'Could not add selected questions'
      });
    } finally {
      this.updatingRoomQuestions.set(false);
    }
  }

  async removeQuestionFromRoom(q: Question) {
    const room = this.activeManageRoom();
    if (!room) return;

    this.updatingRoomQuestions.set(true);
    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ status: 'pending_review' })
        .eq('id', q.id);

      if (error) throw error;

      this.allQuestions.set(
        this.allQuestions().map(item =>
          item.id === q.id ? { ...item, status: 'pending_review' } : item
        )
      );

      this.messageService.add({
        severity: 'info',
        summary: 'Removed from Room',
        detail: `"${q.name}" moved back to Pending Review.`
      });

      this.loadQuestionsForActiveTab();
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Remove Failed',
        detail: err.message || 'Could not remove question from room'
      });
    } finally {
      this.updatingRoomQuestions.set(false);
    }
  }

  resetQuickQuestionForm() {
    this.quickQuestionName.set('');
    this.quickQuestionText.set('');
    this.quickOptions.set([
      { text: '', isCorrect: true },
      { text: '', isCorrect: false },
      { text: '', isCorrect: false },
      { text: '', isCorrect: false }
    ]);
  }

  updateQuickOptionText(index: number, text: string) {
    const next = [...this.quickOptions()];
    if (next[index]) {
      next[index] = { ...next[index], text };
      this.quickOptions.set(next);
    }
  }

  setQuickCorrectOption(index: number) {
    const next = this.quickOptions().map((opt, idx) => ({
      ...opt,
      isCorrect: idx === index
    }));
    this.quickOptions.set(next);
  }

  addQuickOption() {
    if (this.quickOptions().length >= 8) return;
    this.quickOptions.set([...this.quickOptions(), { text: '', isCorrect: false }]);
  }

  removeQuickOption(index: number) {
    const list = this.quickOptions();
    if (list.length <= 2) return;
    const wasCorrect = list[index]?.isCorrect;
    const next = list.filter((_, i) => i !== index);
    if (wasCorrect && next.length > 0) {
      next[0] = { ...next[0], isCorrect: true };
    }
    this.quickOptions.set(next);
  }

  async handleQuickCreateRoomQuestion() {
    const room = this.activeManageRoom();
    const user = this.supabaseService.currentUser();
    if (!room || !user) return;

    const text = this.quickQuestionText().trim();
    const name = this.quickQuestionName().trim() || text.slice(0, 60);

    if (!text) {
      this.messageService.add({
        severity: 'warn',
        summary: 'Missing Question',
        detail: 'Please enter the question prompt.'
      });
      return;
    }

    const validOptions = this.quickOptions().filter(o => o.text.trim().length > 0);
    if (validOptions.length < 2) {
      this.messageService.add({
        severity: 'warn',
        summary: 'Missing Options',
        detail: 'Please provide at least 2 answer choices.'
      });
      return;
    }

    if (!validOptions.some(o => o.isCorrect)) {
      validOptions[0].isCorrect = true;
    }

    this.updatingRoomQuestions.set(true);
    try {
      const { data: newQ, error: qErr } = await this.supabaseService.db
        .from('questions')
        .insert({
          name,
          question_text: text,
          qtype: 'multichoice',
          status: 'testing',
          created_by: user.id,
          category_id: room.subject_id,
          metadata: {
            author_id: user.id,
            author_name: this.supabaseService.currentUserName,
            author_email: user.email,
            tags: []
          }
        })
        .select('id, name, question_text, qtype, status, category_id, created_at, version')
        .single();

      if (qErr || !newQ) throw qErr || new Error('Failed to insert question');

      const answersPayload = validOptions.map(o => ({
        question_id: newQ.id,
        answer_text: o.text.trim(),
        fraction: o.isCorrect ? 100 : 0,
        feedback: ''
      }));

      const { error: aErr } = await this.supabaseService.db
        .from('answers')
        .insert(answersPayload);

      if (aErr) throw aErr;

      this.messageService.add({
        severity: 'success',
        summary: 'Question Created!',
        detail: `Added "${name}" directly to Room #${room.room_code}.`
      });

      this.resetQuickQuestionForm();
      await this.loadAllQuestionsData();
      this.roomManageTab.set('active');
    } catch (err: any) {
      this.messageService.add({
        severity: 'error',
        summary: 'Create Failed',
        detail: err.message || 'Could not create question'
      });
    } finally {
      this.updatingRoomQuestions.set(false);
    }
  }

  openImportForRoom(room: TestRoomAdminItem) {
    this.closeManageRoomQuestionsModal();
    this.resetImport();
    this.importTargetCategoryId.set(room.subject_id);
    this.showImportModal.set(true);
  }

  getAttemptsBadge(q: Question): { label: string; subLabel: string; badgeClass: string } {
    const attempts = q.total_attempts || 0;
    if (attempts >= 20) {
      return {
        label: `${attempts} (Ready)`,
        subLabel: 'Data Threshold Met',
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200'
      };
    }
    return {
      label: `${attempts}/20 (Collecting)`,
      subLabel: `${20 - attempts} more attempts needed`,
      badgeClass: 'bg-amber-50 text-amber-700 border-amber-200'
    };
  }

  getDifficultyBadge(q: Question): { label: string; badgeClass: string; tooltip: string } {
    const p = q.difficulty_index !== null && q.difficulty_index !== undefined ? Number(q.difficulty_index) : null;
    if (p === null) {
      return { label: 'p: N/A', badgeClass: 'bg-slate-100 text-slate-500 border-slate-200', tooltip: 'No attempt data available' };
    }
    const pStr = p.toFixed(2);
    if (p >= 0.30 && p <= 0.85) {
      return { label: `p = ${pStr}`, badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-300 font-bold', tooltip: 'Optimal difficulty (0.30 ≤ p ≤ 0.85)' };
    }
    if ((p >= 0.25 && p < 0.30) || (p > 0.85 && p <= 0.90)) {
      return { label: `p = ${pStr}`, badgeClass: 'bg-amber-50 text-amber-700 border-amber-300 font-bold', tooltip: 'Borderline difficulty' };
    }
    return { label: `p = ${pStr}`, badgeClass: 'bg-rose-50 text-rose-700 border-rose-300 font-bold', tooltip: p < 0.25 ? 'Too Hard (p < 0.25)' : 'Too Easy (p > 0.90)' };
  }

  getDiscriminationBadge(q: Question): { label: string; badgeClass: string; tooltip: string; isMiskeyed: boolean } {
    const d = q.discrimination_index !== null && q.discrimination_index !== undefined ? Number(q.discrimination_index) : null;
    if (d === null) {
      return { label: 'D: N/A', badgeClass: 'bg-slate-100 text-slate-500 border-slate-200', tooltip: 'Requires at least 4 test sessions', isMiskeyed: false };
    }
    const dStr = d.toFixed(2);
    if (d < 0) {
      return { label: `⚠️ D = ${dStr}`, badgeClass: 'bg-rose-100 text-rose-800 border-rose-400 font-black animate-pulse', tooltip: 'Warning: Miskeyed question! Lower scorers scored higher than top scorers.', isMiskeyed: true };
    }
    if (d <= 0.05) {
      return { label: `D = ${dStr}`, badgeClass: 'bg-rose-50 text-rose-700 border-rose-300 font-bold', tooltip: 'Poor discrimination (D ≤ 0.05)', isMiskeyed: false };
    }
    if (d >= 0.25) {
      return { label: `D = ${dStr}`, badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-300 font-bold', tooltip: 'Strong discrimination (D ≥ 0.25)', isMiskeyed: false };
    }
    return { label: `D = ${dStr}`, badgeClass: 'bg-amber-50 text-amber-700 border-amber-300 font-bold', tooltip: 'Moderate discrimination (0.05 < D < 0.25)', isMiskeyed: false };
  }

  getReadinessEvaluation(q: Question) {
    const attempts = q.total_attempts || 0;
    const p = q.difficulty_index !== null && q.difficulty_index !== undefined ? Number(q.difficulty_index) : null;
    const d = q.discrimination_index !== null && q.discrimination_index !== undefined ? Number(q.discrimination_index) : null;
    return this.preTestService.evaluateReadiness(attempts, p, d);
  }

  togglePretestExpand(id: string) {
    const current = new Set(this.pretestExpandedQuestionIds());
    if (current.has(id)) {
      current.delete(id);
    } else {
      current.add(id);
    }
    this.pretestExpandedQuestionIds.set(current);
  }

  isPretestExpanded(id: string): boolean {
    return this.pretestExpandedQuestionIds().has(id);
  }

  getPlainQuestionSnippet(html: string): string {
    if (!html) return '';
    const text = html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    return text.length > 95 ? text.slice(0, 95) + '...' : text;
  }

  getAttemptPercent(attempts: number | undefined): number {
    const att = attempts || 0;
    return Math.min(100, Math.round((att / 20) * 100));
  }

  formatMetric(val: number | null | undefined): string {
    if (val === null || val === undefined) return '—';
    return Number(val).toFixed(2);
  }

  getDifficultyClass(p: number | null | undefined): string {
    const pVal = p !== null && p !== undefined ? Number(p) : null;
    return this.preTestService.getDifficultyClass(pVal);
  }

  getDiscriminationClass(d: number | null | undefined): string {
    const dVal = d !== null && d !== undefined ? Number(d) : null;
    return this.preTestService.getDiscriminationClass(dVal);
  }

  assigningQuestionId = signal<string | null>(null);
  selectedReviewers = signal<Teacher[]>([]);
  filteredTeachers = signal<Teacher[]>([]);

  startAssigning(q: Question) {
    this.assigningQuestionId.set(q.id);
    this.selectedReviewers.set(this.getAssignedTeachers(q.id));
  }

  searchTeachers(event: any, contextQuestion?: Question) {
    const query = event.query.toLowerCase();
    this.filteredTeachers.set(
      this.availableTeachers().filter(t => {
        const matches = t.name.toLowerCase().includes(query);
        const isAuthor = contextQuestion ? contextQuestion.created_by === t.id : false;
        return matches && !isAuthor;
      })
    );
  }

  getAssignedTeachers(questionId: string): Teacher[] {
    const assignedIds = this.allAssignments()
      .filter(a => a.question_id === questionId)
      .map(a => a.assigned_to_id);
    
    return this.allRegisteredTeachers().filter(t => assignedIds.includes(t.id));
  }

  async addReviewer(question: Question, event: any) {
    const teacher: Teacher = event.value || event;
    const admin = this.supabaseService.currentUser() || (await this.supabaseService.db.auth.getUser()).data.user;
    const adminName = this.supabaseService.currentUserName || this.supabaseService.currentUserProfile()?.full_name || admin?.email || 'Admin';

    if (!admin) {
      this.messageService.add({
        severity: 'error',
        summary: 'Authentication Required',
        detail: 'You must be logged in as an administrator to assign reviewers.'
      });
      return;
    }

    // VALIDATION 1: Cannot assign to self (author)
    if (question.created_by === teacher.id) {
      this.messageService.add({ 
        severity: 'warn', 
        summary: 'Invalid Assignment', 
        detail: 'A teacher cannot review their own question.' 
      });
      // Force refresh to remove the invalid chip from UI
      this.loadAssignments();
      return;
    }

    // VALIDATION 2: Check for existing assignment
    const isAlreadyAssigned = this.allAssignments().some(
      a => a.question_id === question.id && a.assigned_to_id === teacher.id
    );

    if (isAlreadyAssigned) {
      this.messageService.add({ 
        severity: 'info', 
        summary: 'Already Assigned', 
        detail: `${teacher.name} is already assigned to this question.` 
      });
      return;
    }

    try {
      const { error: insError } = await this.supabaseService.db
        .from('assignments')
        .insert({
          question_id: question.id,
          assigned_to_id: teacher.id,
          assigned_to_name: teacher.name,
          assigned_by_id: admin?.id,
          assigned_by_name: adminName,
          status: 'assigned',
          version: question.version
        });

      if (insError) throw insError;

      // Notify the teacher about the new assignment
      this.notificationService.createNotification(
        teacher.id,
        'review_assigned',
        'New Review Task Assigned',
        `Admin ${adminName} has assigned you to review the question "${question.name}".`,
        { 
          question_id: question.id, 
          assigned_by: adminName,
          email_trigger: true // This can be used by Supabase Edge Functions to send an email
        }
      );

      const currentReviewers = question.metadata?.assigned_reviewers || [];
      if (!currentReviewers.find(r => r.id === teacher.id)) {
        const updatedReviewers = [...currentReviewers, { id: teacher.id, name: teacher.name }];
        const metadata = {
          ...(question.metadata || {}),
          assigned_reviewers: updatedReviewers,
          assigned_to_id: updatedReviewers[0].id,
          assigned_to_name: updatedReviewers[0].name,
          assigned_at: new Date().toISOString(),
          assigned_by: adminName
        };

        await this.supabaseService.db
          .from('questions')
          .update({ metadata })
          .eq('id', question.id);
        
        question.metadata = metadata;
      }

      this.messageService.add({ severity: 'success', summary: 'Success', detail: `Reviewer ${teacher.name} added` });
      await this.loadAssignments();
      this.selectedReviewers.set(this.getAssignedTeachers(question.id));
    } catch (err: any) {
      this.messageService.add({ severity: 'error', summary: 'Error', detail: err.message });
    }
  }

  async removeReviewer(question: Question, event: any) {
    const teacher: Teacher = event.value || event;
    const admin = this.supabaseService.currentUser();
    if (!admin) return;

    try {
      const { error: delError } = await this.supabaseService.db
        .from('assignments')
        .delete()
        .eq('question_id', question.id)
        .eq('assigned_to_id', teacher.id);

      if (delError) throw delError;

      const currentReviewers = question.metadata?.assigned_reviewers || [];
      const updatedReviewers = currentReviewers.filter(r => r.id !== teacher.id);
      const metadata = {
        ...(question.metadata || {}),
        assigned_reviewers: updatedReviewers,
        assigned_to_id: updatedReviewers.length > 0 ? updatedReviewers[0].id : undefined,
        assigned_to_name: updatedReviewers.length > 0 ? updatedReviewers[0].name : undefined,
      };

      await this.supabaseService.db
        .from('questions')
        .update({ metadata })
        .eq('id', question.id);

      question.metadata = metadata;
      this.messageService.add({ severity: 'info', summary: 'Removed', detail: `Reviewer ${teacher.name} removed` });
      await this.loadAssignments();
      this.selectedReviewers.set(this.getAssignedTeachers(question.id));
    } catch (err: any) {
      this.messageService.add({ severity: 'error', summary: 'Error', detail: err.message });
    }
  }

  async signOut() {
    await this.supabaseService.auth.signOut();
    this.router.navigate(['/auth']);
  }

  getCategoryName(catId: string | null): string {
    if (!catId) return '';
    const allCats = this.categories();
    const byId = new Map(allCats.map(c => [c.id, c]));
    const cat = byId.get(catId);
    if (!cat) return '';
    const parts: string[] = [cat.name];
    let curr: any = cat;
    const seen = new Set<string>([cat.id]);
    while (curr?.parent_id && byId.has(curr.parent_id) && !seen.has(curr.parent_id)) {
      seen.add(curr.parent_id);
      curr = byId.get(curr.parent_id);
      parts.unshift(curr.name);
    }
    return parts.join(' / ');
  }

  async loadQuestionTypeCounts() {
    const { data, error } = await this.supabaseService.db
      .from('questions')
      .select('id, qtype, version, parent_id, name')
      .is('deleted_at', null);

    if (error || !data) return;

    // Filter out system records
    const cleanData = (data as any[]).filter(q => q.name !== '__SYSTEM_USER_RECORDS__');

    // Filter to only include the LATEST version of each question family
    const familyMap = new Map<string, any>();
    cleanData.forEach((q: any) => {
      const familyId = q.parent_id || q.id;
      const existing = familyMap.get(familyId);
      if (!existing || q.version > existing.version) {
        familyMap.set(familyId, q);
      }
    });

    const latestQuestions = Array.from(familyMap.values());
    this.totalQuestions.set(latestQuestions.length);

    const countMap = new Map<string, number>();
    latestQuestions.forEach((q: any) => {
      const type = q.qtype || 'unknown';
      countMap.set(type, (countMap.get(type) || 0) + 1);
    });

    const counts: TypeCount[] = Array.from(countMap.entries())
      .map(([type, count]) => ({
        type,
        label: this.typeLabels[type]?.label || type,
        count,
        icon: this.typeLabels[type]?.icon || '❓',
      }))
      .sort((a, b) => b.count - a.count);

    this.questionTypeCounts.set(counts);
  }

  async deleteQuestion(id: string) {
    if (!confirm('Are you sure you want to move this question to trash?')) return;

    try {
      const { error } = await this.supabaseService.db
        .from('questions')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', id);

      if (error) throw error;

      this.messageService.add({ severity: 'success', summary: 'Success', detail: 'Question moved to trash' });
      if (this.selectedQuestionIds().has(id)) {
        const next = new Set(this.selectedQuestionIds());
        next.delete(id);
        this.selectedQuestionIds.set(next);
      }

      this.loadAllQuestionsData();
      this.loadQuestionTypeCounts();
    } catch (err: any) {
      this.messageService.add({ severity: 'error', summary: 'Error', detail: err.message });
    }
  }

  updatePageSize(size: number) {
    this.pageSize.set(size);
    this.currentPage.set(1);
  }

  onPageChange(event: any) {
    if (this.pageSize() !== event.rows) {
      this.updatePageSize(event.rows);
    } else {
      this.setPage(event.page + 1);
    }
  }

  setPage(page: number) {
    const total = this.totalPages();
    if (page >= 1 && (total === 0 || page <= total)) {
      if (this.currentPage() !== page) {
        this.currentPage.set(page);
      }
    }
  }

  async loadAssignments() {
    const { data, error } = await this.supabaseService.db
      .from('assignments')
      .select('question_id, assigned_to_id');
    
    if (!error && data) {
      this.allAssignments.set(data);
    }
  }

  // Category management methods for Admin
  async addCategory() {
    if (!this.newCategoryName.trim()) return;
    const user = this.supabaseService.currentUser();
    if (!user) return;

    const { error } = await this.supabaseService.db
      .from('question_categories')
      .insert({
        name: this.newCategoryName,
        description: this.newCategoryDescription,
        parent_id: this.newCategoryParent,
        created_by: user.id,
        is_global: this.newCategoryIsGlobal,
        sort_order: this.categories().length
      });

    if (error) {
      this.messageService.add({ severity: 'error', summary: 'Error', detail: error.message });
    } else {
      this.messageService.add({ severity: 'success', summary: 'Success', detail: 'Category created' });
      this.newCategoryName = '';
      this.newCategoryDescription = '';
      this.newCategoryParent = null;
      this.newCategoryIsGlobal = false;
      this.loadCategories();
    }
  }

  async deleteCategory(id: string) {
    if (!confirm('Are you sure? Questions in this category will be moved to uncategorized.')) return;

    // First null out category_id for questions in this category
    await this.supabaseService.db
      .from('questions')
      .update({ category_id: null })
      .eq('category_id', id);

    const { error } = await this.supabaseService.db
      .from('question_categories')
      .delete()
      .eq('id', id);

    if (!error) {
      this.messageService.add({ severity: 'success', summary: 'Success', detail: 'Category deleted' });
      this.loadCategories();
    } else {
      this.messageService.add({ severity: 'error', summary: 'Error', detail: error.message });
    }
  }

  startEditCategory(cat: Category) {
    this.editingCategoryId.set(cat.id);
    this.newCategoryName = cat.name;
    this.newCategoryDescription = cat.description || '';
    this.newCategoryParent = cat.parent_id;
    this.newCategoryIsGlobal = cat.is_global;
  }

  cancelEditCategory() {
    this.editingCategoryId.set(null);
    this.newCategoryName = '';
    this.newCategoryDescription = '';
    this.newCategoryParent = null;
    this.newCategoryIsGlobal = false;
  }

  async updateCategory() {
    const id = this.editingCategoryId();
    if (!id || !this.newCategoryName.trim()) return;
    
    if (this.newCategoryParent === id) {
      this.messageService.add({ severity: 'error', summary: 'Error', detail: 'A category cannot be its own parent.' });
      return;
    }

    const { error } = await this.supabaseService.db
      .from('question_categories')
      .update({
        name: this.newCategoryName,
        description: this.newCategoryDescription,
        parent_id: this.newCategoryParent,
        is_global: this.newCategoryIsGlobal
      })
      .eq('id', id);

    if (error) {
      this.messageService.add({ severity: 'error', summary: 'Error', detail: error.message });
    } else {
      this.messageService.add({ severity: 'success', summary: 'Success', detail: 'Category updated' });
      this.cancelEditCategory();
      this.loadCategories();
    }
  }

  flatCategories = computed(() => {
    const flat: any[] = [];
    const build = (parentId: string | null, depth: number) => {
      const children = this.categories().filter(c => c.parent_id === parentId);
      children.forEach(c => {
        flat.push({ ...c, depth });
        build(c.id, depth + 1);
      });
    };
    build(null, 0);
    return flat;
  });

  // =====================================================================
  // CADT MANAGE CATEGORIES DIALOG (SHARED STYLE WITH TEACHER DASHBOARD)
  // =====================================================================
  showCategoryPanel = signal(false);
  catDlgView = signal<'list' | 'form' | 'del'>('list');
  catDlgMsg = signal<string>('');
  catDlgBusy = signal(false);
  catDlgEditId = signal<string | null>(null);
  catDlgName = signal<string>('');
  catDlgParentId = signal<string>('');
  catDlgIsGlobal = signal<boolean>(true);
  catDlgDesc = signal<string>('');
  catDlgDeleteTargetId = signal<string>('');
  catDlgSearch = signal<string>('');

  catDlgFilteredCategories = computed(() => {
    const all = this.flatCategories();
    const q = this.catDlgSearch().trim().toLowerCase();
    if (!q) return all;

    const byId = new Map(all.map(c => [c.id, c]));
    const matchedIds = new Set<string>();

    for (const cat of all) {
      const name = (cat.name || '').toLowerCase();
      if (name.includes(q)) {
        matchedIds.add(cat.id);
        let curr: any = cat;
        const seen = new Set<string>();
        while (curr?.parent_id && byId.has(curr.parent_id) && !seen.has(curr.parent_id)) {
          seen.add(curr.parent_id);
          matchedIds.add(curr.parent_id);
          curr = byId.get(curr.parent_id);
        }
      }
    }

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
    this.catDlgIsGlobal.set(true);
    this.catDlgDesc.set('');
    this.catDlgMsg.set('');
    this.catDlgView.set('form');
  }

  openEditCategoryForm(cat: Category) {
    this.catDlgEditId.set(cat.id);
    this.catDlgName.set(cat.name || '');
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
    return this.flatCategories().filter(c => !c.parent_id && c.id !== editId);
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
    return this.flatCategories().some(
      c => c.id !== editId && (c.parent_id || null) === parent && (c.name || '').trim().toLowerCase() === name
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
    return this.flatCategories().find(c => c.id === id) || null;
  });

  catDlgDeletingChildCount = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d) return 0;
    return this.categories().filter(c => c.parent_id === d.id).length;
  });

  catDlgDeletingQuestionCount = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d) return 0;
    return this.getSubjectTotalCount(d.id);
  });

  catDlgMoveDestinations = computed(() => {
    const d = this.catDlgDeletingCategory();
    if (!d) return [];
    const byId = new Map(this.categories().map(c => [c.id, c]));
    return this.flatCategories()
      .filter(c => c.id !== d.id)
      .map(c => {
        const parent = c.parent_id ? byId.get(c.parent_id) : null;
        const label = parent ? `${parent.name} > ${c.name}` : c.name;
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
    const name = d.name;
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
    const isGlobal = this.catDlgIsGlobal();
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
          throw new Error('Could not update this category.');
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
      this.messageService.add({ severity: 'error', summary: 'Error', detail: err?.message || 'Could not save category.' });
    } finally {
      this.catDlgBusy.set(false);
    }
  }

  async confirmDeleteCategoryDialog() {
    const d = this.catDlgDeletingCategory();
    if (!d || !this.catDlgCanConfirmDelete()) return;

    this.catDlgBusy.set(true);
    try {
      const targetId = this.catDlgDeleteTargetId() || null;
      if (this.catDlgDeletingQuestionCount() > 0) {
        const { error: moveErr } = await this.supabaseService.db
          .from('questions')
          .update({ category_id: targetId })
          .eq('category_id', d.id);
        if (moveErr) throw moveErr;
      }

      const { error: delErr } = await this.supabaseService.db
        .from('question_categories')
        .delete()
        .eq('id', d.id);
      if (delErr) throw delErr;

      await Promise.all([this.loadCategories(), this.loadAllQuestionsData()]);
      this.catDlgView.set('list');
      this.catDlgEditId.set(null);
      this.catDlgMsg.set(`“${d.name}” deleted.`);
    } catch (err: any) {
      this.messageService.add({ severity: 'error', summary: 'Error', detail: err?.message || 'Could not delete category.' });
    } finally {
      this.catDlgBusy.set(false);
    }
  }

  async exportReadyQuestions() {
    this.loading.set(true);
    try {
      // 1. Fetch all approved questions (paginated to bypass 1,000-row PostgREST cap)
      const questions = await this.fetchAllRows<Question>((from, to) =>
        this.supabaseService.db
          .from('questions')
          .select('*')
          .eq('status', 'approved')
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      );

      // Filter out system registry records
      const validQuestions = questions.filter(q => q.name !== '__SYSTEM_USER_RECORDS__');

      if (validQuestions.length === 0) {
        this.messageService.add({ severity: 'info', summary: 'No Questions', detail: 'There are no questions with status "Ready" to export.' });
        return;
      }

      // 2. Filter questions to match the active filters on the UI (latest versions first)
      let filtered = validQuestions;
      
      const familyMap = new Map<string, Question>();
      filtered.forEach(q => {
        const familyId = q.parent_id || q.id;
        const existing = familyMap.get(familyId);
        if (!existing || q.version > existing.version) {
          familyMap.set(familyId, q);
        }
      });
      filtered = Array.from(familyMap.values());

      if (this.filterCategory()) {
        const branchIds = this.getCategoryBranchIds(this.filterCategory());
        filtered = filtered.filter(q => !!q.category_id && branchIds.has(q.category_id));
      }
      
      if (this.filterQtype()) {
        filtered = filtered.filter(q => q.qtype === this.filterQtype());
      }
      
      if (this.filterTeacher()) {
        const teacher = this.filterTeacher();
        filtered = filtered.filter(q => this.matchesTeacherFilter(q, teacher));
      }
      
      const search = this.debouncedSearch()?.toLowerCase();
      if (search) {
        filtered = filtered.filter(q => this.matchesSearchQuery(q, search));
      }

      if (filtered.length === 0) {
        this.messageService.add({ severity: 'info', summary: 'No Matching Questions', detail: 'There are no ready questions matching your active filters to export.' });
        return;
      }

      // 3. Fetch answers for only these filtered questions
      const qIds = filtered.map(q => q.id);
      const { data: answers, error: aError } = await this.supabaseService.db
        .from('answers')
        .select('*')
        .in('question_id', qIds);

      if (aError) throw aError;

      const answersMap = new Map<string, any[]>();
      answers?.forEach(a => {
        if (!answersMap.has(a.question_id)) answersMap.set(a.question_id, []);
        answersMap.get(a.question_id)!.push(a);
      });

      // 4. Fetch categories for path building
      const { data: categories } = await this.supabaseService.db
        .from('question_categories')
        .select('*');

      // 5. Generate and download XML
      const xml = this.importExportService.exportMoodleXML(filtered, answersMap, categories || []);
      const timestamp = new Date().toISOString().split('T')[0];
      
      let fileName = `moodle-questions-ready-${timestamp}.xml`;
      if (this.filterCategory()) {
        const catName = this.getCategoryName(this.filterCategory())
          .toLowerCase()
          .replace(/[^a-z0-9_-]/gi, '_');
        if (catName) {
          fileName = `moodle-questions-ready-${catName}-${timestamp}.xml`;
        }
      }

      this.importExportService.downloadFile(xml, fileName, 'application/xml');
      
      this.messageService.add({ severity: 'success', summary: 'Export Success', detail: `Exported ${filtered.length} questions.` });
    } catch (err: any) {
      this.messageService.add({ severity: 'error', summary: 'Export Failed', detail: err.message });
    } finally {
      this.loading.set(false);
    }
  }

  // ====================================================
  // USER MANAGEMENT METHODS & SIGNALS
  // ====================================================
  
  // Load root categories (subjects)
  rootCategories = computed(() => {
    return this.categories().filter(c => c.parent_id === null);
  });



  showToast(detail: string, severity: 'success' | 'error' | 'info' = 'success', summary = 'Notification') {
    this.messageService.add({ severity, summary, detail });
  }

  // ====================================================
  // IMPORT METHODS
  // ====================================================
  fileInputElement: HTMLInputElement | null = null;

  resetImport() {
    this.importPreview.set([]);
    this.importText = '';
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

    let targetCategoryId = this.importTargetCategoryId();

    // Default fallbacks to prevent RLS policy violation due to null category_id insertion
    if (!targetCategoryId) {
      targetCategoryId = this.filterCategory();
    }
    if (!targetCategoryId && this.flatCategories().length > 0) {
      targetCategoryId = this.flatCategories()[0].id;
    }

    // Create a new category first if the user filled in the "Or Create New" input box
    const newCatName = this.importNewCategoryName()?.trim();
    if (!targetCategoryId && !newCatName) {
      this.showToast('No subject category selected or available. Please configure or select a category before importing.', 'error');
      this.importLoading.set(false);
      return;
    }

    if (newCatName) {
      try {
        const { data: newCat, error: catErr } = await this.supabaseService.db
          .from('question_categories')
          .insert({
            name: newCatName,
            created_by: user.id,
            sort_order: this.categories().length
          })
          .select()
          .single();

        if (catErr) throw catErr;
        
        targetCategoryId = newCat.id;
        console.log('Automatically created category during import:', newCatName, targetCategoryId);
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

    this.showToast(`Imported ${successCount} questions as Draft`, 'success');
    this.importLoading.set(false);
    this.showImportModal.set(false);
    this.resetImport();
    
    // Refresh admin data
    this.loadAllQuestionsData();
  }


  // ===== KHMER SPELL CHECK METHODS =====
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

  @HostListener('document:mouseup')
  stopDragPopup() {
    this.isDraggingPopup = false;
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

  toggleSpellCheck() {
    this.spellCheckActive.set(!this.spellCheckActive());
    if (this.spellCheckActive()) {
      if (this.editingTextQuestionId()) {
        this.runInlineSpellCheck();
      }
      if (this.editingChoiceId()) {
        this.runChoiceSpellCheck();
      }
    } else {
      this.activeSpellSuggestion.set(null);
      this.spellCheckReport.set(null);
      this.choiceSpellReport.set(null);
    }
  }

  runInlineSpellCheck() {
    if (!this.spellCheckActive() || !this.spellCheckService.isLoaded()) {
      this.spellCheckReport.set(null);
      return;
    }
    const report = this.spellCheckService.checkText(this.editingTextValue);
    for (const token of report.tokens) {
      if (!token.isValid && token.isKhmer && !token.primarySuggestion) {
        token.primarySuggestion = (this.spellCheckService.getSuggestions(token.text, 1)[0] || null);
      }
    }
    this.spellCheckReport.set(report);
  }

  runChoiceSpellCheck() {
    if (!this.spellCheckActive() || !this.spellCheckService.isLoaded()) {
      this.choiceSpellReport.set(null);
      return;
    }
    const report = this.spellCheckService.checkText(this.editingChoiceText);
    for (const token of report.tokens) {
      if (!token.isValid && token.isKhmer && !token.primarySuggestion) {
        token.primarySuggestion = (this.spellCheckService.getSuggestions(token.text, 1)[0] || null);
      }
    }
    this.choiceSpellReport.set(report);
  }

  getQuestionSpellErrors(q: Question): number {
    this.spellCheckVersion(); // Reactive signal tracking
    if (!this.spellCheckActive() || !q.question_text || !this.spellCheckService.isLoaded()) {
      return 0;
    }
    const contentKey = `${q.id}__${q.question_text || ''}__${(q.answers || []).map((a: any) => a.answer_text).join('|')}`;
    const cached = this.questionSpellCache.get(contentKey);
    if (cached) return cached.count;

    const stripHtml = (html: string) => (html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').trim();
    const txt = stripHtml(q.question_text);
    const report = this.spellCheckService.checkText(txt);
    let totalErrors = report.errorCount;

    if (q.answers && Array.isArray(q.answers)) {
      for (const a of q.answers) {
        if (a.answer_text) {
          const ansTxt = stripHtml(a.answer_text);
          totalErrors += this.spellCheckService.checkText(ansTxt).errorCount;
        }
      }
    }

    this.questionSpellCache.set(contentKey, { count: totalErrors, report });
    return totalErrors;
  }

  private highlightedHtmlCache = new Map<string, string>();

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

  invalidateQuestionSpellCache(qId?: string) {
    if (qId) {
      for (const k of Array.from(this.questionSpellCache.keys())) {
        if (k.startsWith(qId)) {
          this.questionSpellCache.delete(k);
        }
      }
      this.highlightedHtmlCache.clear();
    } else {
      this.questionSpellCache.clear();
      this.highlightedHtmlCache.clear();
    }
    this.spellCheckVersion.update(v => v + 1);
  }

  async fixAllSpellErrorsInQuestion(q: Question, event?: MouseEvent) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (!this.spellCheckService.isLoaded()) return;

    this.autoFixAllInProgress.set(true);
    let fixedAny = false;

    try {
      if (q.question_text) {
        const stripHtml = (html: string) => (html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ');
        const plain = stripHtml(q.question_text);
        const report = this.spellCheckService.checkText(plain);
        let updatedText = q.question_text;

        for (const token of report.tokens) {
          if (!token.isValid && token.isKhmer) {
            const primary = token.primarySuggestion || (this.spellCheckService.getSuggestions(token.text, 1)[0] || null);
            if (primary && primary !== token.text) {
              updatedText = updatedText.split(token.text).join(primary);
              fixedAny = true;
            }
          }
        }

        if (fixedAny) {
          q.question_text = updatedText;
          await this.supabaseService.db
            .from('questions')
            .update({ question_text: updatedText, updated_at: new Date().toISOString() })
            .eq('id', q.id);
        }
      }

      if (q.answers && Array.isArray(q.answers)) {
        for (const ans of q.answers) {
          if (ans.answer_text) {
            const stripHtml = (html: string) => (html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ');
            const plain = stripHtml(ans.answer_text);
            const report = this.spellCheckService.checkText(plain);
            let updatedAns = ans.answer_text;
            let ansChanged = false;

            for (const token of report.tokens) {
              if (!token.isValid && token.isKhmer) {
                const primary = token.primarySuggestion || (this.spellCheckService.getSuggestions(token.text, 1)[0] || null);
                if (primary && primary !== token.text) {
                  updatedAns = updatedAns.split(token.text).join(primary);
                  ansChanged = true;
                  fixedAny = true;
                }
              }
            }

            if (ansChanged) {
              ans.answer_text = updatedAns;
              await this.persistChoiceText(ans, updatedAns);
            }
          }
        }
      }

      // Update in-memory reactive signals
      const updated = this.allQuestions().map(item => {
        if (item.id === q.id) {
          return {
            ...item,
            question_text: q.question_text,
            answers: q.answers ? [...q.answers] : []
          };
        }
        return item;
      });
      this.allQuestions.set(updated);

      this.invalidateQuestionSpellCache(q.id);
      if (this.editingTextQuestionId() === q.id) {
        this.startEditingText(q);
      }

      if (fixedAny) {
        this.showToast('បានកែតម្រូវអក្ខរាវិរុទ្ធស្វ័យប្រវត្តិដោយជោគជ័យ (Auto-fixed All)', 'success');
      } else {
        this.showToast('ពុំមានកំហុសដែលអាចកែស្វ័យប្រវត្តិបានឡើយ', 'info');
      }
    } catch (e: any) {
      this.showToast('កំហុសក្នុងការកែអក្ខរាវិរុទ្ធ: ' + e.message, 'error');
    } finally {
      this.autoFixAllInProgress.set(false);
    }
  }

  async applySpellSuggestion(token: SpellCheckToken, suggestion: string, q?: Question, ans?: any) {
    const active = this.activeSpellSuggestion();
    if (active && active.isChoice) {
      await this.applyChoiceSpellSuggestion(token, suggestion, ans, q);
      return;
    }
    const current = this.editingTextValue || '';
    this.spellUndoHistory.push(current);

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

    if (q) {
      let finalVal = normalizeSpecialGlyphs(this.editingTextValue.trim());
      const orig = q.question_text || '';
      if (orig.toLowerCase().startsWith('<p>') && orig.toLowerCase().endsWith('</p>')) {
        finalVal = `<p>${finalVal}</p>`;
      }
      q.question_text = finalVal;
      await this.saveInlineText(q);
    }
  }

  async applyChoiceSpellSuggestion(token: SpellCheckToken, suggestion: string, ans: any, q?: Question) {
    const current = this.editingChoiceText || '';
    this.choiceSpellUndoHistory.push(current);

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

    this.editingChoiceText = replaced;
    this.activeSpellSuggestion.set(null);
    this.invalidateQuestionSpellCache(q?.id);
    this.runChoiceSpellCheck();

    if (ans && q) {
      let finalVal = this.editingChoiceText.trim();
      const orig = ans.answer_text || '';
      if (orig.toLowerCase().startsWith('<p>') && orig.toLowerCase().endsWith('</p>')) {
        finalVal = `<p>${finalVal}</p>`;
      }
      ans.answer_text = finalVal;
      await this.saveChoiceText(ans, q);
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

  undoChoiceSpellCorrection() {
    if (this.choiceSpellUndoHistory.length > 0) {
      this.editingChoiceText = this.choiceSpellUndoHistory.pop()!;
      this.activeSpellSuggestion.set(null);
      this.runChoiceSpellCheck();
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

  onEditingTextChange(val: string) {
    this.editingTextValue = val;
    this.dismissedSpellWord = null;
    if (this.activeSpellSuggestion()) {
      this.activeSpellSuggestion.set(null);
    }
    this.runInlineSpellCheck();
  }

  onEditingChoiceChange(val: string) {
    this.editingChoiceText = val;
    this.dismissedSpellWord = null;
    if (this.activeSpellSuggestion()) {
      this.activeSpellSuggestion.set(null);
    }
    this.runChoiceSpellCheck();
  }

  syncBackdropScroll(event: Event) {
    const textarea = event.target as HTMLTextAreaElement;
    const backdrop = textarea.parentElement?.querySelector('div[aria-hidden="true"]') as HTMLElement;
    if (backdrop) {
      backdrop.scrollTop = textarea.scrollTop;
      backdrop.scrollLeft = textarea.scrollLeft;
    }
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
      const clickXInContainer = event.clientX - containerRect.left;

      const side: 'left' | 'right' = clickXInContainer < containerRect.width * 0.6 ? 'right' : 'left';
      let x = 16;
      if (side === 'right') {
        x = Math.max(16, containerRect.width - popupWidth - 16);
      } else {
        x = 16;
      }

      const textareaTopInContainer = (textarea.getBoundingClientRect().top) - containerRect.top;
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
      const clickXInContainer = event.clientX - containerRect.left;

      let side: 'left' | 'right' = 'right';
      let x = 8;
      if (containerRect.width >= 350) {
        if (clickXInContainer < containerRect.width * 0.5) {
          side = 'right';
          x = Math.max(8, containerRect.width - popupWidth - 8);
        } else {
          side = 'left';
          x = 8;
        }
      }

      const textareaTopInContainer = (textarea.getBoundingClientRect().top) - containerRect.top;
      const clickYInContainer = event.clientY - containerRect.top;
      let y = Math.max(textareaTopInContainer, clickYInContainer - 25);
      const spaceBelow = window.innerHeight - event.clientY;
      if (spaceBelow < 280 && event.clientY > 300) {
        y = Math.max(-200, clickYInContainer - 220);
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

  openSpellSuggestionForToken(token: SpellCheckToken, event: MouseEvent) {
    this.dismissedSpellWord = null;
    event.preventDefault();
    event.stopPropagation();
    const suggestions = this.spellCheckService.getSuggestions(token.text);
    const target = event.currentTarget as HTMLElement;
    const container = (target.closest('.question-edit-box') || target.closest('.choice-edit-box') || target.parentElement) as HTMLElement;
    const containerRect = container ? container.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const rect = target.getBoundingClientRect();
    const popupWidth = 350;
    const x = Math.max(16, containerRect.width - popupWidth - 16);
    let y = rect.bottom - containerRect.top + 6;
    if (window.innerHeight - rect.bottom < 280 && rect.top > 300) {
      y = Math.max(0, rect.top - containerRect.top - 250);
    }
    this.activeSpellSuggestion.set({
      token,
      x,
      y,
      suggestions
    });
  }

  getWordDefinition(word: string): string | null {
    return this.spellCheckService.getDefinition(word);
  }

  lastLookupTypo: string = '';
  private dictReplacementSub?: Subscription;

  getKhmerDictUrl(word: string, q?: Question, typo?: string): string {
    const qText = this.editingTextValue || q?.question_text || '';
    const activeTypo = typo || this.activeSpellSuggestion()?.token?.text || this.lastLookupTypo || '';
    return this.spellCheckService.getDictionaryUrl(word, qText, activeTypo);
  }

  openKhmerDict(wordOrUrl: string, event?: Event, q?: Question, typo?: string): void {
    const qText = this.editingTextValue || q?.question_text || '';
    const activeTypo = typo || this.activeSpellSuggestion()?.token?.text || '';
    if (activeTypo) {
      this.lastLookupTypo = activeTypo;
    }
    this.spellCheckService.openDictionary(wordOrUrl, event, qText, activeTypo);
  }

  async applyReplacementFromDict(typo: string, replacement: string) {
    if (!replacement) return;
    const cleanTypo = typo?.trim() || '';
    const cleanRepl = replacement.trim();

    // 1. If active spell suggestion matches or is open
    const active = this.activeSpellSuggestion();
    if (active && (!cleanTypo || active.token.text === cleanTypo)) {
      if (active.isChoice) {
        await this.applyChoiceSpellSuggestion(active.token, cleanRepl, null, undefined);
      } else {
        await this.applySpellSuggestion(active.token, cleanRepl, undefined, undefined);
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

        const qId = this.editingTextQuestionId();
        const targetQ = this.allQuestions().find(q => q.id === qId);
        if (targetQ) {
          await this.saveInlineText(targetQ);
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
        this.choiceSpellUndoHistory.push(current);
        this.editingChoiceText = current.split(cleanTypo).join(cleanRepl);
        this.activeSpellSuggestion.set(null);
        this.runChoiceSpellCheck();

        const choiceId = this.editingChoiceId();
        let finalVal = normalizeSpecialGlyphs(this.editingChoiceText.trim());
        await this.persistChoiceText({ id: choiceId }, finalVal);
        this.focusActiveTextarea();
        this.showToast(`✨ បានកែតម្រូវ «${cleanTypo}» ➔ «${cleanRepl}» ដោយជោគជ័យ!`, 'success');
        return;
      }
    }

    // 4. Check active editing question
    const qId = this.editingTextQuestionId();
    const targetQ = qId ? this.allQuestions().find(q => q.id === qId) : null;
    if (targetQ && cleanTypo && (targetQ.question_text || '').includes(cleanTypo)) {
      const orig = targetQ.question_text || '';
      const updated = orig.split(cleanTypo).join(cleanRepl);
      targetQ.question_text = updated;
      await this.saveInlineText(targetQ);
      this.showToast(`✨ បានកែតម្រូវ «${cleanTypo}» ➔ «${cleanRepl}» ដោយជោគជ័យ!`, 'success');
      return;
    }
  }

  private focusActiveTextarea() {
    setTimeout(() => {
      const textarea = (document.querySelector('.inline-edit-textarea') as HTMLTextAreaElement)
        || (document.querySelector('.inline-edit-choice-textarea') as HTMLTextAreaElement);
      if (textarea) {
        try {
          textarea.focus();
        } catch (e) {}
      }
    }, 60);
  }

}
