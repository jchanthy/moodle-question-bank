import { Component, EventEmitter, Input, OnChanges, Output, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DialogModule } from 'primeng/dialog';
import { SelectModule } from 'primeng/select';
import {
  MoodleCategoryItem,
  MoodleCourseItem,
  MoodleQbankItem,
  MoodleSyncService,
} from '../../services/moodle-sync.service';
import { ImportExportService } from '../../services/import-export.service';
import { SupabaseService } from '../../services/supabase.service';

@Component({
  selector: 'app-moodle-sync-dialog',
  standalone: true,
  imports: [CommonModule, FormsModule, DialogModule, SelectModule],
  template: `
    <p-dialog
      [visible]="visible"
      (visibleChange)="onVisibleChange($event)"
      [modal]="true"
      [draggable]="false"
      [resizable]="false"
      [style]="{ width: '35rem', maxWidth: '95vw' }"
      [contentStyle]="{ padding: '0.5rem 1.5rem 1.25rem', overflowY: 'auto', maxHeight: '76vh' }"
      header="Question bank sync">
      <div class="space-y-4">
        <!-- Active LTI Course Context Banner -->
        <div *ngIf="moodleSync.ltiContext() as ctx"
             class="px-3.5 py-2 bg-[#eef9fe] border border-[#b9e5fb] flex items-center gap-2 text-xs text-[#13284c] font-semibold">
          <span class="w-2 h-2 rounded-full bg-[#76bd22] shrink-0"></span>
          <span>Connected via LTI 1.3: {{ ctx.courseTitle || ('Course #' + ctx.courseId) }}</span>
        </div>

        <!-- Segmented Mode Switcher (Pull left, Push right) -->
        <div class="grid grid-cols-2 p-1 bg-[#e8edf3] gap-1">
          <button type="button"
                  (click)="mode.set('pull')"
                  [ngClass]="mode() === 'pull' ? 'bg-[#13284c] text-white font-bold shadow-xs' : 'text-[#13284c] hover:bg-white/60 font-semibold'"
                  class="py-2.5 px-3 text-xs transition cursor-pointer">
            Pull from Moodle
          </button>
          <button type="button"
                  (click)="mode.set('push')"
                  [ngClass]="mode() === 'push' ? 'bg-[#13284c] text-white font-bold shadow-xs' : 'text-[#13284c] hover:bg-white/60 font-semibold'"
                  class="py-2.5 px-3 text-xs transition cursor-pointer">
            Push to Moodle ({{ readyQuestions.length }} ready)
          </button>
        </div>

        <!-- UNIFIED FLOW CARD: PULL MODE (From Moodle -> Into your drafts) -->
        <div *ngIf="mode() === 'pull'" class="border border-[#d8e0ea] overflow-visible">
          <!-- Top: From Moodle -->
          <div class="bg-[#f4f7fb] p-4 pb-6 space-y-3">
            <h4 class="text-sm font-bold text-[#13284c]">From Moodle</h4>

            <!-- Course -->
            <div class="space-y-1">
              <div class="flex items-center justify-between gap-2">
                <label class="text-xs font-bold text-[#13284c]">Course</label>
                <button type="button"
                        (click)="showUrlFallback.set(!showUrlFallback())"
                        class="text-xs font-semibold text-[#1c75a6] hover:text-[#13284c] underline cursor-pointer">
                  {{ showUrlFallback() ? 'Choose by course name' : 'Paste a Moodle URL' }}
                </button>
              </div>

              <div *ngIf="!showUrlFallback()" class="flex gap-2 items-center">
                <p-select
                  [options]="moodleCourseOptions()"
                  [ngModel]="courseId()"
                  (ngModelChange)="onSelectCourse($event)"
                  optionLabel="label"
                  optionValue="id"
                  [filter]="true"
                  filterBy="label"
                  [loading]="loadingCourses()"
                  placeholder="Choose a course"
                  appendTo="body"
                  styleClass="w-full"
                  class="flex-1 min-w-0">
                </p-select>
                <button type="button"
                        (click)="loadCourses()"
                        [disabled]="loadingCourses()"
                        title="Refresh Moodle courses"
                        class="h-10 w-10 flex items-center justify-center bg-white hover:bg-[#eef9fe] border border-[#cbd5e1] text-[#13284c] text-xs transition cursor-pointer shrink-0">
                  <i class="pi pi-refresh" [class.pi-spin]="loadingCourses()"></i>
                </button>
              </div>

              <div *ngIf="showUrlFallback()" class="flex gap-2">
                <input type="text"
                       [ngModel]="moodleTargetInput()"
                       (ngModelChange)="moodleTargetInput.set($event)"
                       (keydown.enter)="loadQbanks()"
                       placeholder="Paste Moodle URL (?cmid=36&amp;cat=19...) or Course ID"
                       class="flex-1 h-10 px-3 border border-[#cbd5e1] bg-white focus:border-[#3db5e6] text-xs font-medium text-[#13284c] outline-none" />
                <button type="button"
                        (click)="loadQbanks()"
                        [disabled]="loadingQbanks() || !moodleTargetInput().trim()"
                        class="h-10 px-4 bg-[#13284c] hover:bg-[#3db5e6] disabled:opacity-40 text-white text-xs font-bold transition cursor-pointer whitespace-nowrap">
                  {{ loadingQbanks() ? 'Loading...' : 'Load' }}
                </button>
              </div>
            </div>

            <!-- Question bank -->
            <div class="space-y-1" *ngIf="qbanks().length > 0">
              <label class="block text-xs font-bold text-[#13284c]">
                Question bank <span class="font-normal text-[#64748b]">(optional)</span>
              </label>
              <p-select
                [options]="qbanks()"
                [ngModel]="selectedCmid() || null"
                (ngModelChange)="onSelectQbank($event)"
                optionLabel="name"
                optionValue="cmid"
                [filter]="qbanks().length > 5"
                filterBy="name"
                placeholder="Choose a question bank"
                appendTo="body"
                styleClass="w-full"
                class="block w-full">
              </p-select>
            </div>

            <!-- Moodle category -->
            <div class="space-y-1" *ngIf="moodleCategories().length > 0">
              <label class="block text-xs font-bold text-[#13284c]">Moodle category</label>
              <p-select
                [options]="moodleCategoryOptions()"
                [ngModel]="selectedMoodleCategoryId() || null"
                (ngModelChange)="onSelectMoodleCategory($event)"
                optionLabel="label"
                optionValue="id"
                [filter]="true"
                filterBy="label"
                placeholder="Choose a category"
                appendTo="body"
                styleClass="w-full"
                class="block w-full">
              </p-select>
            </div>
          </div>

          <!-- Center Flow Arrow Divider -->
          <div class="relative border-t border-[#d8e0ea]">
            <div class="absolute left-1/2 -translate-x-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-[#13284c] text-white flex items-center justify-center shadow-sm">
              <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3" />
              </svg>
            </div>
          </div>

          <!-- Bottom: Into your drafts -->
          <div class="bg-white p-4 pt-6 space-y-2.5">
            <h4 class="text-sm font-bold text-[#13284c]">Into your drafts</h4>
            <div class="space-y-1" *ngIf="localCategories.length > 0">
              <label class="block text-xs font-bold text-[#13284c]">Local category</label>
              <p-select
                [options]="localCategories"
                [ngModel]="targetLocalCategoryId()"
                (ngModelChange)="targetLocalCategoryId.set($event)"
                optionLabel="name"
                optionValue="id"
                [filter]="true"
                filterBy="name"
                placeholder="Choose a local category"
                appendTo="body"
                styleClass="w-full"
                class="block w-full">
              </p-select>
            </div>
          </div>
        </div>

        <!-- UNIFIED FLOW CARD: PUSH MODE (From your question bank -> Into Moodle) -->
        <div *ngIf="mode() === 'push'" class="border border-[#d8e0ea] overflow-visible">
          <!-- Top: From your question bank -->
          <div class="bg-white p-4 pb-6 space-y-2.5">
            <h4 class="text-sm font-bold text-[#13284c]">From your question bank</h4>
            <div class="space-y-1">
              <label class="block text-xs font-bold text-[#13284c]">Local category</label>
              <p-select
                [options]="pushLocalCategorySelectOptions()"
                [ngModel]="pushLocalCategoryId()"
                (ngModelChange)="onSelectPushLocalCategory($event)"
                optionLabel="label"
                optionValue="id"
                [filter]="true"
                filterBy="label"
                placeholder="Choose a local category"
                appendTo="body"
                styleClass="w-full"
                class="block w-full">
              </p-select>
            </div>
            <p class="text-xs text-[#4b5563]" *ngIf="pushLocalCategoryId() && scopedPushQuestions().length > 0">
              {{ scopedPushQuestions().length }} {{ scopedPushQuestions().length === 1 ? 'question is' : 'questions are' }} marked ready and will be pushed.
              <span *ngIf="linkedOriginCount() > 0" class="text-[#1c75a6] font-semibold">
                ({{ linkedOriginCount() }} linked to Moodle — updates as v2 if matched)
              </span>
            </p>
            <p class="text-xs text-[#64748b]" *ngIf="!pushLocalCategoryId() && readyQuestions.length > 0">
              {{ readyQuestions.length }} {{ readyQuestions.length === 1 ? 'question is' : 'questions are' }} marked ready across your bank. Choose a category to push.
            </p>
            <p class="text-xs text-[#64748b]" *ngIf="readyQuestions.length === 0">
              No questions are marked ready yet. Approve questions first before pushing to Moodle.
            </p>
          </div>

          <!-- Center Flow Arrow Divider -->
          <div class="relative border-t border-[#d8e0ea]">
            <div class="absolute left-1/2 -translate-x-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-[#13284c] text-white flex items-center justify-center shadow-sm">
              <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                <path stroke-linecap="round" stroke-linejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3" />
              </svg>
            </div>
          </div>

          <!-- Bottom: Into Moodle -->
          <div class="bg-[#f4f7fb] p-4 pt-6 space-y-3">
            <h4 class="text-sm font-bold text-[#13284c]">Into Moodle</h4>

            <!-- Course -->
            <div class="space-y-1">
              <div class="flex items-center justify-between gap-2">
                <label class="text-xs font-bold text-[#13284c]">Course</label>
                <button type="button"
                        (click)="showUrlFallback.set(!showUrlFallback())"
                        class="text-xs font-semibold text-[#1c75a6] hover:text-[#13284c] underline cursor-pointer">
                  {{ showUrlFallback() ? 'Choose by course name' : 'Paste a Moodle URL' }}
                </button>
              </div>

              <div *ngIf="!showUrlFallback()" class="flex gap-2 items-center">
                <p-select
                  [options]="moodleCourseOptions()"
                  [ngModel]="courseId()"
                  (ngModelChange)="onSelectCourse($event)"
                  optionLabel="label"
                  optionValue="id"
                  [filter]="true"
                  filterBy="label"
                  [loading]="loadingCourses()"
                  placeholder="Choose a course"
                  appendTo="body"
                  styleClass="w-full"
                  class="flex-1 min-w-0">
                </p-select>
                <button type="button"
                        (click)="loadCourses()"
                        [disabled]="loadingCourses()"
                        title="Refresh Moodle courses"
                        class="h-10 w-10 flex items-center justify-center bg-white hover:bg-[#eef9fe] border border-[#cbd5e1] text-[#13284c] text-xs transition cursor-pointer shrink-0">
                  <i class="pi pi-refresh" [class.pi-spin]="loadingCourses()"></i>
                </button>
              </div>

              <div *ngIf="showUrlFallback()" class="flex gap-2">
                <input type="text"
                       [ngModel]="moodleTargetInput()"
                       (ngModelChange)="moodleTargetInput.set($event)"
                       (keydown.enter)="loadQbanks()"
                       placeholder="Paste Moodle URL (?cmid=36&amp;cat=19...) or Course ID"
                       class="flex-1 h-10 px-3 border border-[#cbd5e1] bg-white focus:border-[#3db5e6] text-xs font-medium text-[#13284c] outline-none" />
                <button type="button"
                        (click)="loadQbanks()"
                        [disabled]="loadingQbanks() || !moodleTargetInput().trim()"
                        class="h-10 px-4 bg-[#13284c] hover:bg-[#3db5e6] disabled:opacity-40 text-white text-xs font-bold transition cursor-pointer whitespace-nowrap">
                  {{ loadingQbanks() ? 'Loading...' : 'Load' }}
                </button>
              </div>
            </div>

            <!-- Question bank -->
            <div class="space-y-1" *ngIf="qbanks().length > 0">
              <label class="block text-xs font-bold text-[#13284c]">
                Question bank <span class="font-normal text-[#64748b]">(optional)</span>
              </label>
              <p-select
                [options]="qbanks()"
                [ngModel]="selectedCmid() || null"
                (ngModelChange)="onSelectQbank($event)"
                optionLabel="name"
                optionValue="cmid"
                [filter]="qbanks().length > 5"
                filterBy="name"
                placeholder="Choose a question bank"
                appendTo="body"
                styleClass="w-full"
                class="block w-full">
              </p-select>
            </div>

            <!-- Moodle category -->
            <div class="space-y-1" *ngIf="moodleCategories().length > 0">
              <label class="block text-xs font-bold text-[#13284c]">Moodle category</label>
              <p-select
                [options]="moodleCategoryOptions()"
                [ngModel]="selectedMoodleCategoryId() || null"
                (ngModelChange)="onSelectMoodleCategory($event)"
                optionLabel="label"
                optionValue="id"
                [filter]="true"
                filterBy="label"
                placeholder="Choose a category"
                appendTo="body"
                styleClass="w-full"
                class="block w-full">
              </p-select>
            </div>

            <!-- Origin Category Mismatch Safety Guard -->
            <div *ngIf="mismatchWarning() as warn"
                 class="p-3 bg-[#fffbeb] border border-[#f59e0b] space-y-2 text-xs">
              <div class="flex items-start gap-2 text-[#92400e] font-semibold leading-relaxed">
                <span class="shrink-0">⚠️</span>
                <div>
                  <p class="font-bold text-[#b45309] mb-0.5">Different Moodle category selected</p>
                  <p>
                    <strong>{{ warn.mismatchedCount }}</strong> of {{ warn.totalCount }} question(s) came from
                    <strong>"{{ warn.originCategoryLabel }}"</strong><span *ngIf="warn.originBankName"> ({{ warn.originBankName }})</span>.
                    Pushing here will create copies instead of updating v2 in place.
                  </p>
                </div>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-[#f59e0b]/30">
                <button type="button"
                        (click)="switchToOriginMoodleTarget(warn.originCmid, warn.originCategoryId)"
                        class="h-8 px-3 bg-[#13284c] hover:bg-[#3db5e6] text-white text-[11px] font-bold transition cursor-pointer">
                  Switch to "{{ warn.originCategoryLabel }}"
                </button>
                <label class="flex items-center gap-1.5 text-[11px] font-semibold text-[#92400e] cursor-pointer select-none">
                  <input type="checkbox"
                         [ngModel]="confirmMismatchPush()"
                         (ngModelChange)="confirmMismatchPush.set($event)"
                         class="w-3.5 h-3.5 accent-[#b45309] cursor-pointer" />
                  <span>Push here anyway</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        <!-- Status / Error Message -->
        <div *ngIf="errorMessage()" class="p-3 bg-[#fff2f1] border border-[#ff4539]/40 text-xs font-semibold text-[#c22015]">
          {{ errorMessage() }}
        </div>
        <div *ngIf="successMessage()" class="p-3 bg-[#f3fae9] border border-[#76bd22]/50 text-xs font-semibold text-[#325115]">
          {{ successMessage() }}
        </div>
      </div>

      <!-- Fixed Dialog Footer with Dynamic Status Hint -->
      <ng-template pTemplate="footer">
        <div class="flex items-center justify-between gap-3 w-full pt-3 border-t border-[#e2e8f0]">
          <p class="text-xs text-[#4b5563] text-left leading-snug">
            {{ footerHelperText() }}
          </p>

          <div class="flex items-center gap-2 shrink-0">
            <button type="button"
                    (click)="onVisibleChange(false)"
                    class="h-10 px-4 border border-[#cbd5e1] bg-white hover:bg-[#f8fafc] text-xs font-bold text-[#13284c] transition cursor-pointer">
              Close
            </button>

            <button *ngIf="mode() === 'push'"
                    type="button"
                    (click)="executePush()"
                    [disabled]="!canExecutePush()"
                    [ngClass]="canExecutePush()
                      ? 'bg-[#84c240] hover:bg-[#72ab33] text-[#13284c] cursor-pointer'
                      : 'bg-[#e2e8f0] text-[#64748b] cursor-not-allowed'"
                    class="h-10 px-5 text-xs font-bold transition whitespace-nowrap">
              {{ syncing() ? 'Pushing...' : (isAlreadyPushed() ? '✓ Pushed' : 'Push to Moodle') }}
            </button>

            <button *ngIf="mode() === 'pull'"
                    type="button"
                    (click)="executePull()"
                    [disabled]="!canExecutePull()"
                    [ngClass]="canExecutePull()
                      ? 'bg-[#84c240] hover:bg-[#72ab33] text-[#13284c] cursor-pointer'
                      : 'bg-[#e2e8f0] text-[#64748b] cursor-not-allowed'"
                    class="h-10 px-5 text-xs font-bold transition whitespace-nowrap">
              {{ syncing() ? 'Pulling...' : (isAlreadyPulled() ? '✓ Pulled' : 'Pull into drafts') }}
            </button>
          </div>
        </div>
      </ng-template>
    </p-dialog>
  `,
})
export class MoodleSyncDialogComponent implements OnChanges {
  @Input() visible = false;
  @Input() readyQuestions: any[] = [];
  @Input() localCategories: Array<{ id: string; name: string }> = [];
  @Input() defaultLocalCategoryId: string | null = null;
  @Input() defaultMode: 'push' | 'pull' | 'auto' = 'auto';
  @Output() visibleChange = new EventEmitter<boolean>();
  @Output() syncCompleted = new EventEmitter<{ direction: 'push' | 'pull'; count: number }>();

  private wasVisible = false;

  moodleSync = inject(MoodleSyncService);
  private importExport = inject(ImportExportService);
  private supabase = inject(SupabaseService);

  mode = signal<'push' | 'pull'>('push');
  showUrlFallback = signal<boolean>(false);
  moodleCourses = signal<MoodleCourseItem[]>([]);
  loadingCourses = signal(false);
  moodleTargetInput = signal<string>('');
  courseId = signal<number | null>(null);
  qbanks = signal<MoodleQbankItem[]>([]);
  selectedCmid = signal<number>(0);
  moodleCategories = signal<MoodleCategoryItem[]>([]);
  selectedMoodleCategoryId = signal<number>(0);
  targetLocalCategoryId = signal<string | null>(null);
  pushLocalCategoryId = signal<string | null>(null);
  confirmMismatchPush = signal<boolean>(false);

  loadingQbanks = signal(false);
  syncing = signal(false);
  errorMessage = signal<string | null>(null);
  successMessage = signal<string | null>(null);
  lastCompletedSignature = signal<string | null>(null);

  moodleCourseOptions(): Array<{ id: number; label: string }> {
    return this.moodleCourses().map(c => ({
      id: c.id,
      label: c.shortname && c.shortname !== c.fullname ? `${c.fullname} (${c.shortname})` : c.fullname,
    }));
  }

  moodleCategoryOptions(): Array<{ id: number; label: string }> {
    return this.moodleCategories().map(cat => ({
      id: cat.id,
      label: `${cat.name} (${cat.questioncount} questions)`,
    }));
  }

  pushLocalCategorySelectOptions(): Array<{ id: string; label: string }> {
    return this.pushLocalCategoryOptions().map(o => ({
      id: o.id,
      label: `${o.name} (${o.count} Ready)`,
    }));
  }

  async loadCourses() {
    this.loadingCourses.set(true);
    this.errorMessage.set(null);
    try {
      const list = await this.moodleSync.listCourses();
      this.moodleCourses.set(list);
    } catch (err: any) {
      // If the Moodle plugin hasn't been upgraded to v1.0.4 yet, gracefully fall back to URL/ID input
      this.showUrlFallback.set(true);
      this.errorMessage.set(err?.message || 'Could not load Moodle courses. Upgrade local_qbank_sync to v1.0.4 or paste a Moodle URL.');
    } finally {
      this.loadingCourses.set(false);
    }
  }

  async onSelectCourse(cid: number | null) {
    const id = Number(cid) || 0;
    this.courseId.set(id || null);
    this.moodleTargetInput.set(id ? String(id) : '');
    this.confirmMismatchPush.set(false);
    if (id > 0) {
      await this.loadQbanks();
    } else {
      this.qbanks.set([]);
      this.moodleCategories.set([]);
      this.selectedCmid.set(0);
      this.selectedMoodleCategoryId.set(0);
    }
  }

  ngOnChanges() {
    if (this.visible && !this.wasVisible) {
      this.errorMessage.set(null);
      this.successMessage.set(null);
      // Auto-select Push when opened from Ready tab (with Ready questions), otherwise Pull
      if (this.defaultMode === 'push' && this.readyQuestions.length > 0) {
        this.mode.set('push');
      } else if (this.defaultMode === 'pull' || this.readyQuestions.length === 0) {
        this.mode.set('pull');
      } else {
        this.mode.set('push');
      }
      // Always require explicit category selection so questions are never sent/saved to the wrong category
      this.selectedMoodleCategoryId.set(0);
      this.targetLocalCategoryId.set(null);
      this.pushLocalCategoryId.set(null);
      this.confirmMismatchPush.set(false);
      this.lastCompletedSignature.set(null);
      if (this.moodleCourses().length === 0) {
        this.loadCourses();
      }
      if (this.selectedCmid() > 0) {
        this.refreshMoodleCategories(this.selectedCmid());
      }
      const ctx = this.moodleSync.ltiContext();
      if (ctx?.courseId && !this.courseId()) {
        this.courseId.set(ctx.courseId);
        this.moodleTargetInput.set(String(ctx.courseId));
        this.loadQbanks();
      }
    }
    this.wasVisible = this.visible;
  }

  pushLocalCategoryOptions(): Array<{ id: string; name: string; count: number }> {
    const counts = new Map<string, number>();
    let uncategorized = 0;
    for (const q of this.readyQuestions) {
      if (q.category_id) {
        counts.set(q.category_id, (counts.get(q.category_id) || 0) + 1);
      } else {
        uncategorized++;
      }
    }
    const opts = this.localCategories
      .map(c => ({ id: c.id, name: c.name, count: counts.get(c.id) || 0 }))
      .filter(o => o.count > 0);
    if (uncategorized > 0) {
      opts.push({ id: '__uncategorized__', name: 'Uncategorized', count: uncategorized });
    }
    return opts;
  }

  scopedPushQuestions(): any[] {
    const catId = this.pushLocalCategoryId();
    if (!catId) return [];
    if (catId === '__uncategorized__') {
      return this.readyQuestions.filter(q => !q.category_id);
    }
    return this.readyQuestions.filter(q => q.category_id === catId);
  }

  linkedOriginCount(): number {
    return this.scopedPushQuestions().filter(
      q =>
        Number(q.metadata?.moodle_import_category_id) > 0 ||
        !!(q.id_number || q.metadata?.moodle_id_number || '').trim()
    ).length;
  }

  mismatchWarning(): {
    mismatchedCount: number;
    totalCount: number;
    originCmid: number;
    originCategoryId: number;
    originCategoryLabel: string;
    originBankName: string;
  } | null {
    const selCmid = this.selectedCmid();
    const selCat = this.selectedMoodleCategoryId();
    if (!selCmid || !selCat) return null;

    const scoped = this.scopedPushQuestions();
    if (scoped.length === 0) return null;

    const mismatched = scoped.filter(q => {
      const origCat = Number(q.metadata?.moodle_import_category_id || 0);
      const origCmid = Number(q.metadata?.moodle_import_cmid || 0);
      if (!origCat && !origCmid) return false;
      return (origCat > 0 && origCat !== selCat) || (origCmid > 0 && origCmid !== selCmid);
    });

    if (mismatched.length === 0) return null;
    const first = mismatched[0];
    const originCategoryId = Number(first.metadata?.moodle_import_category_id || 0);
    const originCmid = Number(first.metadata?.moodle_import_cmid || selCmid);
    const matchedLoadedCat = this.moodleCategories().find(c => c.id === originCategoryId);
    const originCategoryLabel =
      first.metadata?.moodle_import_category_name ||
      matchedLoadedCat?.name ||
      `Category #${originCategoryId}`;
    const originBankName =
      first.metadata?.moodle_import_bank_name ||
      this.qbanks().find(b => b.cmid === originCmid)?.name ||
      '';
    return {
      mismatchedCount: mismatched.length,
      totalCount: scoped.length,
      originCmid,
      originCategoryId,
      originCategoryLabel,
      originBankName,
    };
  }

  onSelectPushLocalCategory(val: string | null) {
    this.pushLocalCategoryId.set(val);
    this.confirmMismatchPush.set(false);
  }

  onSelectMoodleCategory(val: number) {
    this.selectedMoodleCategoryId.set(Number(val) || 0);
    this.confirmMismatchPush.set(false);
  }

  async switchToOriginMoodleTarget(originCmid: number, originCategoryId: number) {
    this.confirmMismatchPush.set(false);
    this.errorMessage.set(null);
    if (originCmid > 0 && originCmid !== this.selectedCmid()) {
      this.loadingQbanks.set(true);
      try {
        const cats = await this.moodleSync.listCategories(originCmid);
        this.qbanks.set([
          { cmid: originCmid, instanceid: 0, contextid: 0, name: `Question Bank (cmid: ${originCmid})` },
        ]);
        this.selectedCmid.set(originCmid);
        this.moodleCategories.set(cats);
      } catch (err: any) {
        this.errorMessage.set(err?.message || 'Could not load original Moodle Question Bank.');
        return;
      } finally {
        this.loadingQbanks.set(false);
      }
    }
    if (originCategoryId > 0 && this.moodleCategories().some(c => c.id === originCategoryId)) {
      this.selectedMoodleCategoryId.set(originCategoryId);
    }
  }

  onVisibleChange(val: boolean) {
    this.visibleChange.emit(val);
  }

  private currentPushSignature(): string {
    const ids = this.scopedPushQuestions().map(q => q.id).sort().join(',');
    return `push:${this.pushLocalCategoryId() || ''}:${this.selectedCmid()}:${this.selectedMoodleCategoryId()}:${ids}`;
  }

  private currentPullSignature(): string {
    return `pull:${this.selectedCmid()}:${this.selectedMoodleCategoryId()}:${this.targetLocalCategoryId() || ''}`;
  }

  isAlreadyPushed(): boolean {
    return this.lastCompletedSignature() === this.currentPushSignature();
  }

  isAlreadyPulled(): boolean {
    return this.lastCompletedSignature() === this.currentPullSignature();
  }

  canExecutePush(): boolean {
    return (
      !this.syncing() &&
      !this.isAlreadyPushed() &&
      !!this.selectedCmid() &&
      !!this.selectedMoodleCategoryId() &&
      !!this.pushLocalCategoryId() &&
      this.scopedPushQuestions().length > 0 &&
      (!this.mismatchWarning() || this.confirmMismatchPush())
    );
  }

  canExecutePull(): boolean {
    return (
      !this.syncing() &&
      !this.isAlreadyPulled() &&
      !!this.selectedCmid() &&
      !!this.selectedMoodleCategoryId() &&
      (this.localCategories.length === 0 || !!this.targetLocalCategoryId())
    );
  }

  footerHelperText(): string {
    if (this.mode() === 'pull') {
      if (this.isAlreadyPulled()) return 'Already pulled into this local category.';
      if (!this.selectedCmid()) return 'Still needed: a Moodle course.';
      if (!this.selectedMoodleCategoryId()) return 'Still needed: a Moodle category.';
      if (this.localCategories.length > 0 && !this.targetLocalCategoryId()) {
        return 'Still needed: a local category.';
      }
      return 'Questions will arrive as drafts for you to review.';
    }

    // Push mode
    if (this.isAlreadyPushed()) return 'Already pushed to this Moodle category.';
    if (this.readyQuestions.length === 0) return 'No ready questions to push.';
    if (!this.pushLocalCategoryId()) return 'Still needed: a local category.';
    if (!this.selectedCmid()) return 'Still needed: a Moodle course.';
    if (!this.selectedMoodleCategoryId()) return 'Still needed: a Moodle category.';
    if (this.mismatchWarning() && !this.confirmMismatchPush()) {
      return 'Confirm category mismatch or switch to original.';
    }
    const count = this.scopedPushQuestions().length;
    return `${count} ${count === 1 ? 'question' : 'questions'} will be added to Moodle.`;
  }

  private parseMoodleTarget(raw: string): { courseId?: number; cmid?: number; catId?: number } {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      return { courseId: Number(trimmed) };
    }
    try {
      const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://placeholder/${trimmed.replace(/^\/+/, '')}`;
      const url = new URL(normalized);
      const cmidParam = Number(url.searchParams.get('cmid'));
      const courseIdParam = Number(url.searchParams.get('courseid') || (url.pathname.includes('/course/') ? url.searchParams.get('id') : 0));
      const catRaw = url.searchParams.get('cat') || '';
      const catId = Number(catRaw.split(',')[0]);
      return {
        courseId: courseIdParam > 0 ? courseIdParam : undefined,
        cmid: cmidParam > 0 ? cmidParam : undefined,
        catId: catId > 0 ? catId : undefined,
      };
    } catch {
      return {};
    }
  }

  async loadQbanks() {
    const parsed = this.parseMoodleTarget(this.moodleTargetInput());
    if (!parsed.courseId && !parsed.cmid) {
      this.errorMessage.set('Enter a valid Moodle Course ID (e.g. 2) or paste a Moodle Course / Question Bank URL.');
      return;
    }

    this.loadingQbanks.set(true);
    this.errorMessage.set(null);
    this.successMessage.set(null);
    this.qbanks.set([]);
    this.moodleCategories.set([]);
    this.selectedCmid.set(0);
    this.selectedMoodleCategoryId.set(0);

    try {
      // Direct mod_qbank URL support: e.g. /question/edit.php?cmid=36&cat=19,1848
      if (parsed.cmid) {
        this.courseId.set(parsed.courseId || 0);
        this.qbanks.set([
          { cmid: parsed.cmid, instanceid: 0, contextid: 0, name: `Question Bank (cmid: ${parsed.cmid})` },
        ]);
        this.selectedCmid.set(parsed.cmid);
        const cats = await this.moodleSync.listCategories(parsed.cmid);
        this.moodleCategories.set(cats);
        this.selectedMoodleCategoryId.set(0);
        return;
      }

      const cid = parsed.courseId!;
      this.courseId.set(cid);
      try {
        const list = await this.moodleSync.listQbanks(cid);
        this.qbanks.set(list);
        if (list.length === 0) {
          this.errorMessage.set('No mod_qbank Question Bank activities found in this Moodle 5.0+ course.');
        } else if (list.length === 1) {
          await this.onSelectQbank(list[0].cmid);
        }
      } catch (courseErr: any) {
        // Fallback: if the user typed a Question Bank cmid (like 36) instead of a Course ID, try loading it as cmid
        const msg = String(courseErr?.message || '');
        if (msg.includes('invalidrecord') || msg.includes('course')) {
          const cats = await this.moodleSync.listCategories(cid);
          this.courseId.set(0);
          this.qbanks.set([
            { cmid: cid, instanceid: 0, contextid: 0, name: `Question Bank (cmid: ${cid})` },
          ]);
          this.selectedCmid.set(cid);
          this.moodleCategories.set(cats);
          return;
        }
        throw courseErr;
      }
    } catch (err: any) {
      this.errorMessage.set(err?.message || 'Could not load Moodle Question Banks.');
    } finally {
      this.loadingQbanks.set(false);
    }
  }

  async refreshMoodleCategories(cmid: number) {
    if (!cmid) return;
    try {
      const cats = await this.moodleSync.listCategories(cmid);
      this.moodleCategories.set(cats);
    } catch {}
  }

  async onSelectQbank(cmid: number) {
    const id = Number(cmid) || 0;
    this.selectedCmid.set(id);
    this.moodleCategories.set([]);
    this.selectedMoodleCategoryId.set(0);
    if (!id) return;

    this.errorMessage.set(null);
    try {
      const cats = await this.moodleSync.listCategories(id);
      this.moodleCategories.set(cats);
    } catch (err: any) {
      this.errorMessage.set(err?.message || 'Could not load Moodle categories.');
    }
  }

  async executePush() {
    const cmid = this.selectedCmid();
    const categoryid = this.selectedMoodleCategoryId();
    const courseid = Number(this.courseId()) || 0;
    const questionsToPush = this.scopedPushQuestions();
    if (!cmid || !categoryid || !this.pushLocalCategoryId() || questionsToPush.length === 0) return;
    if (this.mismatchWarning() && !this.confirmMismatchPush()) return;

    this.syncing.set(true);
    this.errorMessage.set(null);
    this.successMessage.set(null);

    try {
      const answersMap = new Map<string, any[]>();
      for (const q of questionsToPush) {
        answersMap.set(q.id, q.answers || []);
      }

      const xml = this.importExport.exportMoodleXML(
        questionsToPush,
        answersMap,
        this.localCategories as any[]
      );

      const res = await this.moodleSync.pushXmlToMoodle({
        courseid,
        cmid,
        categoryid,
        xml,
        questionIds: questionsToPush.map(q => q.id),
        localCategoryId: this.pushLocalCategoryId() === '__uncategorized__' ? null : this.pushLocalCategoryId(),
      });

      const updated = Number(res.updatedcount || 0);
      const created = Number(res.createdcount ?? res.importedcount ?? 0);
      const breakdown = updated > 0
        ? ` (${updated} updated in place as new version, ${created} new)`
        : '';
      this.successMessage.set(
        `Pushed ${res.importedcount} question(s)${breakdown} into Moodle category "${res.categoryname}".`
      );
      this.lastCompletedSignature.set(this.currentPushSignature());
      this.syncCompleted.emit({ direction: 'push', count: res.importedcount });
      // Refresh Moodle category question counts so the dropdown reflects newly added questions immediately
      this.refreshMoodleCategories(cmid);
    } catch (err: any) {
      this.errorMessage.set(err?.message || 'Failed to push questions to Moodle.');
    } finally {
      this.syncing.set(false);
    }
  }

  async executePull() {
    const cmid = this.selectedCmid();
    const categoryid = this.selectedMoodleCategoryId();
    const courseid = Number(this.courseId()) || 0;
    if (!cmid || !categoryid) return;
    if (this.localCategories.length > 0 && !this.targetLocalCategoryId()) {
      this.errorMessage.set('Please select a local category before importing.');
      return;
    }

    const user = this.supabase.currentUser();
    if (!user) {
      this.errorMessage.set('You must be signed in to import questions.');
      return;
    }

    this.syncing.set(true);
    this.errorMessage.set(null);
    this.successMessage.set(null);

    try {
      const res = await this.moodleSync.pullXmlFromMoodle({ courseid, cmid, categoryid });
      const parsed = this.importExport.parseMoodleXML(res.xml || '');
      if (!parsed.length) {
        this.errorMessage.set('No supported questions were returned from that Moodle category.');
        return;
      }

      let inserted = 0;
      let firstInsertError: string | null = null;
      for (const pq of parsed) {
        const { data: newQ, error: qErr } = await this.supabase.db
          .from('questions')
          .insert({
            name: pq.name || 'Imported from Moodle',
            question_text: pq.question_text,
            qtype: pq.qtype || 'multichoice',
            status: 'draft',
            category_id: this.targetLocalCategoryId() || null,
            created_by: user.id,
            metadata: {
              ...(pq.metadata || {}),
              author_id: user.id,
              author_name: this.supabase.currentUserName,
              author_email: user.email,
              moodle_id_number: pq.id_number || null,
              moodle_import_course_id: courseid,
              moodle_import_cmid: cmid,
              moodle_import_bank_name: this.qbanks().find(b => b.cmid === cmid)?.name || '',
              moodle_import_category_id: categoryid,
              moodle_import_category_name: res.categoryname || this.moodleCategories().find(c => c.id === categoryid)?.name || '',
            },
          })
          .select('id')
          .single();

        if (qErr || !newQ) {
          if (!firstInsertError) {
            firstInsertError = qErr?.message || 'Unknown database insert error';
          }
          console.error('[moodle-sync] Pull insert failed:', qErr);
          continue;
        }

        if (pq.answers && pq.answers.length > 0) {
          const { error: aErr } = await this.supabase.db.from('answers').insert(
            pq.answers.map(a => ({
              question_id: newQ.id,
              answer_text: a.answer_text,
              fraction: a.fraction,
              feedback: a.feedback || '',
            }))
          );
          if (aErr) {
            console.error('[moodle-sync] Pull answers insert failed:', aErr);
          }
        }
        inserted++;
      }

      if (inserted === 0 && firstInsertError) {
        this.errorMessage.set(`Could not save pulled questions: ${firstInsertError}`);
        return;
      }

      this.successMessage.set(
        `Pulled ${inserted} question(s) from Moodle "${res.categoryname}" into Drafts.`
      );
      this.lastCompletedSignature.set(this.currentPullSignature());
      this.syncCompleted.emit({ direction: 'pull', count: inserted });
    } catch (err: any) {
      this.errorMessage.set(err?.message || 'Failed to pull questions from Moodle.');
    } finally {
      this.syncing.set(false);
    }
  }
}
