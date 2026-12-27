import {
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
  ViewChild,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SelectModule } from 'primeng/select';
import {
  MoodleCategoryItem,
  MoodleCourseItem,
  MoodleQbankItem,
  MoodleSyncError,
  MoodleSyncService,
} from '../../services/moodle-sync.service';
import { ImportExportService, ParsedQuestion } from '../../services/import-export.service';
import { SupabaseService } from '../../services/supabase.service';
import { LoadingIconComponent } from '../loading-icon/loading-icon';

interface ExistingLocalQuestionRef {
  id: string;
  status: string;
  parent_id: string | null;
  version: number;
}

interface IncomingMoodleQuestion {
  key: string;
  moodleId: string;
  title: string;
  qtype: string;
  alreadyHere: boolean;
  existingQuestionId?: string;
  existingQuestionStatus?: string;
  parsed: ParsedQuestion;
}

interface SyncFinishSummary {
  direction: 'get' | 'send';
  succeededCount: number;
  failed: { name: string; reason: string }[];
}

@Component({
  selector: 'app-moodle-sync-dialog',
  standalone: true,
  imports: [CommonModule, FormsModule, SelectModule, LoadingIconComponent],
  template: `
    <div *ngIf="visible"
      class="msd-backdrop"
      role="presentation"
      (click)="onBackdropClick($event)">
      <div #dialogPanel
        class="msd-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="msd-title"
        (keydown)="onDialogKeyDown($event)">

        <!-- 1. FIXED HEADER -->
        <div class="msd-header">
          <h2 id="msd-title" class="msd-title">Sync with Moodle</h2>
          <button type="button"
            (click)="close()"
            [disabled]="syncing()"
            class="msd-close-btn">
            Close
          </button>
        </div>

        <!-- SCROLLABLE MIDDLE BODY -->
        <div class="msd-body">

          <!-- FINISHED / PARTIAL RESULT SCREEN -->
          <section *ngIf="finishSummary() as fin" aria-live="polite" class="msd-section">
            <h3 class="msd-section-title" *ngIf="fin.failed.length === 0">
              {{ fin.direction === 'get'
                ? (fin.succeededCount + ' ' + (fin.succeededCount === 1 ? 'question copied' : 'questions copied') + ' to your drafts')
                : (fin.succeededCount + ' ' + (fin.succeededCount === 1 ? 'question sent' : 'questions sent') + ' to Moodle') }}
            </h3>

            <ng-container *ngIf="fin.failed.length > 0">
              <h3 class="msd-section-title">
                {{ fin.succeededCount }} of {{ fin.succeededCount + fin.failed.length }}
                {{ (fin.succeededCount + fin.failed.length) === 1 ? 'question' : 'questions' }} worked
              </h3>
              <p class="msd-help">
                {{ fin.direction === 'get'
                  ? 'The questions below could not be copied to your drafts:'
                  : 'The questions below could not be sent to Moodle:' }}
              </p>
              <ul class="msd-fail-list">
                <li *ngFor="let item of fin.failed" class="msd-fail-item">
                  <span class="msd-fix-badge">Fix</span>
                  <div>
                    <div class="msd-fail-name" lang="km">{{ item.name }}</div>
                    <div class="msd-fail-reason">{{ item.reason }}</div>
                  </div>
                </li>
              </ul>
            </ng-container>

            <div class="msd-finish-actions">
              <button type="button" (click)="close()" class="msd-btn-primary">
                Go to my questions
              </button>
              <button type="button" (click)="syncMore()" class="msd-btn-outline">
                Sync more
              </button>
            </div>
          </section>

          <!-- MAIN FORM -->
          <ng-container *ngIf="!finishSummary()">

            <!-- 2. TWO CHOICES -->
            <div role="radiogroup" aria-label="Sync direction" class="msd-mode-grid">
              <button type="button"
                role="radio"
                [attr.aria-checked]="mode() === 'get'"
                (click)="setMode('get')"
                [disabled]="syncing()"
                class="msd-mode-card"
                [class.is-selected]="mode() === 'get'">
                <span class="msd-mode-title">Get from Moodle</span>
                <span class="msd-mode-sub">Copy questions to my drafts</span>
              </button>

              <button type="button"
                role="radio"
                [attr.aria-checked]="mode() === 'send'"
                (click)="setMode('send')"
                [disabled]="syncing()"
                class="msd-mode-card"
                [class.is-selected]="mode() === 'send'">
                <span class="msd-mode-title">Send to Moodle</span>
                <span class="msd-mode-sub">
                  {{ readyQuestions.length }} approved {{ readyQuestions.length === 1 ? 'question is' : 'questions are' }} ready
                </span>
              </button>
            </div>

            <!-- 3. MOODLE COURSE -->
            <section class="msd-section">
              <div class="msd-label-row">
                <label [attr.for]="useLinkMode() ? 'msd-course-link' : 'msd-course-select'" class="msd-section-title">
                  Moodle course
                </label>
                <button type="button"
                  (click)="toggleLinkMode()"
                  [disabled]="syncing()"
                  class="msd-link-btn">
                  {{ useLinkMode() ? 'Choose by course name' : 'Use a Moodle link or course ID' }}
                </button>
              </div>

              <!-- Course Dropdown -->
              <div *ngIf="!useLinkMode()" class="msd-field-row">
                <p-select inputId="msd-course-select"
                  [options]="courseSelectOptions()"
                  [ngModel]="selectedCourseId()"
                  (ngModelChange)="onSelectCourse($event)"
                  optionLabel="label"
                  optionValue="id"
                  [filter]="true"
                  filterBy="label"
                  filterPlaceholder="Search Moodle course..."
                  [placeholder]="loadingCourses() ? 'Reading the course from Moodle…' : 'Choose a course'"
                  appendTo="body"
                  [disabled]="loadingCourses() || loadingCourseData() || syncing()"
                  styleClass="rr-cat-select rr-cat-select--full msd-p-select"
                  panelStyleClass="rr-cat-panel msd-cat-panel">
                </p-select>
              </div>

              <!-- Link / Course ID Input + Find -->
              <div *ngIf="useLinkMode()" class="msd-field-row">
                <input id="msd-course-link"
                  type="text"
                  class="msd-input"
                  [ngModel]="courseLinkInput()"
                  (ngModelChange)="courseLinkInput.set($event)"
                  (keydown.enter)="findCourseByLink()"
                  [disabled]="loadingCourseData() || syncing()"
                  placeholder="Paste a Moodle course link or type the course ID" />
                <button type="button"
                  (click)="findCourseByLink()"
                  [disabled]="loadingCourseData() || syncing() || !courseLinkInput().trim()"
                  class="msd-btn-outline">
                  Find
                </button>
              </div>

              <!-- Wrong Link Message -->
              <div *ngIf="wrongLinkMessage()" role="alert" class="msd-alert">
                <span class="msd-fix-badge">Fix</span>
                <span>{{ wrongLinkMessage() }}</span>
              </div>
            </section>

            <!-- LOADING STATE -->
            <div *ngIf="loadingCourseData()" role="status" class="msd-status-box">
              <app-loading-icon [size]="24"></app-loading-icon>
              <span>Reading the course from Moodle…</span>
            </div>

            <!-- CONNECTION / SERVER ERROR STATE -->
            <div *ngIf="connectionError() as err" role="alert" class="msd-error-box">
              <p class="msd-error-text">
                {{ err.noChangesMade
                  ? 'We could not connect to Moodle. No questions were changed. Wait a moment, then try again.'
                  : 'We could not connect to Moodle. Wait a moment, then try again.' }}
              </p>
              <div class="msd-error-actions">
                <button type="button" (click)="retryLastAction()" class="msd-btn-outline">
                  Try again
                </button>
                <button type="button"
                  (click)="showItDetails.set(!showItDetails())"
                  [attr.aria-expanded]="showItDetails()"
                  class="msd-link-btn">
                  Details for IT support
                </button>
              </div>
              <pre *ngIf="showItDetails()" class="msd-it-details">{{ err.details }}</pre>
            </div>

            <!-- 4. SHOWN ONLY AFTER COURSE HAS LOADED -->
            <ng-container *ngIf="courseLoaded() && !loadingCourseData()">

              <!-- No Question Bank or No Categories Guidance -->
              <div *ngIf="qbanks().length === 0" role="alert" class="msd-alert">
                <span class="msd-fix-badge">Fix</span>
                <div style="flex: 1 1 240px; display: flex; flex-direction: column; gap: 8px">
                  <span>
                    This Moodle course has no <strong>Question bank</strong> activity yet (categories created inside a Quiz are private to that Quiz).
                    In Moodle, open this course → <strong>More → Question banks</strong> → create a Question bank and category, then click Refresh.
                  </span>
                  <div>
                    <button type="button"
                      (click)="refreshSelectedCourse()"
                      [disabled]="loadingCourseData() || syncing()"
                      class="msd-btn-outline">
                      Refresh course
                    </button>
                  </div>
                </div>
              </div>

              <div *ngIf="qbanks().length > 0 && moodleCategories().length === 0" role="alert" class="msd-alert">
                <span class="msd-fix-badge">Fix</span>
                <div style="flex: 1 1 240px; display: flex; flex-direction: column; gap: 8px">
                  <span>
                    The selected Moodle question bank has no categories yet. Create a category inside it in Moodle, then click Refresh.
                  </span>
                  <div>
                    <button type="button"
                      (click)="refreshSelectedCourse()"
                      [disabled]="loadingCourseData() || syncing()"
                      class="msd-btn-outline">
                      Refresh categories
                    </button>
                  </div>
                </div>
              </div>

              <!-- Multiple Question Banks in Course (only if > 1) -->
              <section *ngIf="qbanks().length > 1" class="msd-section">
                <label for="msd-qbank-select" class="msd-field-label">Moodle question bank</label>
                <p-select inputId="msd-qbank-select"
                  [options]="qbanks()"
                  [ngModel]="selectedCmid()"
                  (ngModelChange)="onSelectQbank($event)"
                  optionLabel="name"
                  optionValue="cmid"
                  [filter]="qbanks().length > 5"
                  filterBy="name"
                  placeholder="Choose a question bank"
                  appendTo="body"
                  [disabled]="syncing()"
                  styleClass="rr-cat-select rr-cat-select--full msd-p-select"
                  panelStyleClass="rr-cat-panel msd-cat-panel">
                </p-select>
              </section>

              <!-- GET MODE: CATEGORY + QUESTIONS -->
              <ng-container *ngIf="mode() === 'get'">
                <section class="msd-section">
                  <div class="msd-cat-grid" [class.is-single]="moodleCategories().length <= 1">
                    <div *ngIf="moodleCategories().length > 1" class="msd-field-group">
                      <label for="msd-source-cat" class="msd-field-label">From Moodle category</label>
                      <p-select inputId="msd-source-cat"
                        [options]="moodleCategoryOptions()"
                        [ngModel]="selectedMoodleCategoryId()"
                        (ngModelChange)="onSelectSourceMoodleCategory($event)"
                        optionLabel="label"
                        optionValue="id"
                        [filter]="true"
                        filterBy="label"
                        filterPlaceholder="Search Moodle category..."
                        placeholder="Choose a Moodle category"
                        appendTo="body"
                        [disabled]="syncing()"
                        styleClass="rr-cat-select rr-cat-select--full msd-p-select"
                        panelStyleClass="rr-cat-panel msd-cat-panel">
                      </p-select>
                    </div>

                    <div class="msd-field-group">
                      <div class="msd-label-row" style="gap: 8px">
                        <label for="msd-local-cat" class="msd-field-label">Save them in this category</label>
                        <button type="button"
                          (click)="toggleInlineNewCategory()"
                          [disabled]="syncing() || creatingCategory()"
                          class="msd-link-btn"
                          style="font-size: 14px; min-height: 28px">
                          {{ showInlineNewCategory() ? 'Cancel new category' : '+ New category' }}
                        </button>
                      </div>
                      <p-select inputId="msd-local-cat"
                        [options]="localCategorySelectOptions()"
                        [ngModel]="targetLocalCategoryId()"
                        (ngModelChange)="targetLocalCategoryId.set($event)"
                        optionLabel="label"
                        optionValue="id"
                        [filter]="true"
                        filterBy="label"
                        filterPlaceholder="Search category..."
                        placeholder="Choose a category"
                        appendTo="body"
                        [disabled]="syncing() || creatingCategory()"
                        styleClass="rr-cat-select rr-cat-select--full msd-p-select"
                        panelStyleClass="rr-cat-panel msd-cat-panel">
                      </p-select>

                      <!-- Inline Create New Local Category -->
                      <div *ngIf="showInlineNewCategory()" class="msd-inline-cat-box">
                        <div class="msd-inline-cat-grid">
                          <label class="msd-field-group">
                            <span class="msd-field-label" style="font-size: 14px">New category name</span>
                            <input type="text"
                              class="msd-input"
                              placeholder="e.g. Chapter 1: Networks"
                              [ngModel]="inlineNewCategoryName()"
                              (ngModelChange)="inlineNewCategoryName.set($event); inlineCategoryError.set(null)"
                              (keydown.enter)="createInlineLocalCategory()"
                              [disabled]="creatingCategory()" />
                          </label>
                          <label class="msd-field-group">
                            <span class="msd-field-label" style="font-size: 14px">Parent category (optional)</span>
                            <p-select
                              [options]="inlineParentCategoryOptions()"
                              [ngModel]="inlineNewCategoryParentId()"
                              (ngModelChange)="inlineNewCategoryParentId.set($event)"
                              optionLabel="label"
                              optionValue="id"
                              [filter]="allLocalCategories().length > 5"
                              filterBy="label"
                              placeholder="None (top-level)"
                              appendTo="body"
                              [disabled]="creatingCategory()"
                              styleClass="rr-cat-select rr-cat-select--full msd-p-select"
                              panelStyleClass="rr-cat-panel msd-cat-panel">
                            </p-select>
                          </label>
                        </div>
                        <p *ngIf="inlineCategoryError()" role="alert" class="msd-inline-cat-err">
                          {{ inlineCategoryError() }}
                        </p>
                        <div class="msd-inline-cat-actions">
                          <button type="button"
                            (click)="createInlineLocalCategory()"
                            [disabled]="creatingCategory() || !inlineNewCategoryName().trim()"
                            class="msd-btn-main"
                            [class.is-ready]="!creatingCategory() && !!inlineNewCategoryName().trim()">
                            <app-loading-icon *ngIf="creatingCategory()" [size]="20"></app-loading-icon>
                            <span>{{ creatingCategory() ? 'Creating…' : 'Create & select' }}</span>
                          </button>
                          <button type="button"
                            (click)="toggleInlineNewCategory()"
                            [disabled]="creatingCategory()"
                            class="msd-btn-outline">
                            Cancel
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>

                <!-- Questions to Get -->
                <section class="msd-section">
                  <div class="msd-label-row">
                    <h3 class="msd-section-title">Which questions do you want?</h3>
                    <button *ngIf="selectableIncomingCount() > 0"
                      type="button"
                      (click)="toggleChooseAllIncoming()"
                      [disabled]="syncing()"
                      class="msd-link-btn">
                      {{ isAllIncomingSelected() ? 'Clear all' : 'Choose all' }}
                    </button>
                  </div>

                  <p *ngIf="incomingQuestions().length === 0" class="msd-empty-text">
                    This course has no questions yet.
                  </p>

                  <ng-container *ngIf="incomingQuestions().length > 0">
                    <div class="msd-search-row">
                      <input type="search"
                        class="msd-input msd-search-input"
                        aria-label="Search Moodle questions"
                        placeholder="Search by question text, name, tag, or ID…"
                        [ngModel]="questionSearch()"
                        (ngModelChange)="questionSearch.set($event)"
                        [disabled]="syncing()" />
                      <button *ngIf="questionSearch().trim()"
                        type="button"
                        (click)="questionSearch.set('')"
                        [disabled]="syncing()"
                        class="msd-btn-outline">
                        Clear
                      </button>
                    </div>

                    <p *ngIf="questionSearch().trim()" role="status" class="msd-search-meta">
                      Showing {{ filteredIncomingQuestions().length }} of {{ incomingQuestions().length }}
                      {{ incomingQuestions().length === 1 ? 'question' : 'questions' }}
                    </p>

                    <div *ngIf="filteredIncomingQuestions().length === 0" class="msd-empty-search">
                      <span>No questions match “{{ questionSearch().trim() }}”.</span>
                      <button type="button" (click)="questionSearch.set('')" class="msd-link-btn">
                        Clear search
                      </button>
                    </div>

                    <ul *ngIf="filteredIncomingQuestions().length > 0" class="msd-q-list">
                      <li *ngFor="let q of filteredIncomingQuestions()" class="msd-q-row" [class.is-dup]="q.alreadyHere">
                        <label class="msd-q-label">
                          <input type="checkbox"
                            [checked]="selectedIncomingKeys().has(q.key)"
                            (change)="toggleIncomingKey(q.key)"
                            [disabled]="syncing() || q.alreadyHere" />
                          <span class="msd-q-body">
                            <span class="msd-q-text" lang="km">{{ q.title }}</span>
                            <span *ngIf="getDistinctName(q.parsed.name, q.title) || q.moodleId || getQuestionTags(q.parsed).length > 0"
                              class="msd-q-meta">
                              <span *ngIf="getDistinctName(q.parsed.name, q.title) as qName" class="msd-q-name" lang="km">
                                {{ qName }}
                              </span>
                              <span *ngIf="q.moodleId" class="msd-q-id">ID: {{ q.moodleId }}</span>
                              <span *ngFor="let tag of getQuestionTags(q.parsed)" class="msd-q-tag">#{{ tag }}</span>
                            </span>
                          </span>
                        </label>
                        <span *ngIf="q.alreadyHere" style="display: inline-flex; align-items: center; gap: 10px; flex: none">
                          <span class="msd-dup-tag">Already here</span>
                          <button *ngIf="q.existingQuestionId"
                            type="button"
                            (click)="onClickOpenExisting(q)"
                            [disabled]="syncing()"
                            class="msd-link-btn"
                            style="font-size: 14px; min-height: 28px">
                            Open to edit
                          </button>
                        </span>
                      </li>
                    </ul>
                  </ng-container>
                </section>
              </ng-container>

              <!-- SEND MODE: MOODLE CATEGORY + APPROVED QUESTIONS -->
              <ng-container *ngIf="mode() === 'send'">
                <section class="msd-section">
                  <label for="msd-moodle-cat" class="msd-section-title msd-block-label">
                    Put them in this Moodle category
                  </label>
                  <p-select inputId="msd-moodle-cat"
                    [options]="moodleSendCategoryOptions()"
                    [ngModel]="selectedMoodleCategoryId()"
                    (ngModelChange)="selectedMoodleCategoryId.set(+$event)"
                    optionLabel="label"
                    optionValue="id"
                    [filter]="true"
                    filterBy="label"
                    filterPlaceholder="Search Moodle category..."
                    placeholder="Choose a Moodle category"
                    appendTo="body"
                    [disabled]="syncing()"
                    styleClass="rr-cat-select rr-cat-select--full msd-p-select"
                    panelStyleClass="rr-cat-panel msd-cat-panel">
                  </p-select>
                </section>

                <section class="msd-section">
                  <div class="msd-label-row">
                    <h3 class="msd-section-title">Which questions do you want to send?</h3>
                    <div *ngIf="readyQuestions.length > 0" style="display: inline-flex; align-items: center; gap: 14px">
                      <button *ngIf="filteredSendQuestions().length > 0 && !isAllSendSelected()"
                        type="button"
                        (click)="chooseAllVisibleSend()"
                        [disabled]="syncing()"
                        class="msd-link-btn">
                        Choose all{{ (sendCategoryFilter() || questionSearch().trim()) ? ' shown' : '' }} ({{ filteredSendQuestions().length }})
                      </button>
                      <button *ngIf="selectedSendIds().size > 0"
                        type="button"
                        (click)="clearAllSend()"
                        [disabled]="syncing()"
                        class="msd-link-btn">
                        Clear all ({{ selectedSendIds().size }})
                      </button>
                    </div>
                  </div>

                  <p *ngIf="readyQuestions.length === 0" class="msd-empty-text">
                    No approved questions are ready to send yet.
                  </p>

                  <ng-container *ngIf="readyQuestions.length > 0">
                    <div *ngIf="sendCategoryFilterOptions().length > 1" class="msd-field-group" style="margin-bottom: 4px">
                      <label for="msd-send-cat-filter" class="msd-field-label" style="font-size: 14px">Filter by category</label>
                      <p-select inputId="msd-send-cat-filter"
                        [options]="sendCategoryFilterOptions()"
                        [ngModel]="sendCategoryFilter()"
                        (ngModelChange)="sendCategoryFilter.set($event || '')"
                        optionLabel="label"
                        optionValue="id"
                        [filter]="sendCategoryFilterOptions().length > 6"
                        filterBy="label"
                        filterPlaceholder="Search category..."
                        placeholder="All categories"
                        appendTo="body"
                        [disabled]="syncing()"
                        styleClass="rr-cat-select rr-cat-select--full msd-p-select"
                        panelStyleClass="rr-cat-panel msd-cat-panel">
                      </p-select>
                    </div>

                    <div class="msd-search-row">
                      <input type="search"
                        class="msd-input msd-search-input"
                        aria-label="Search ready questions"
                        placeholder="Search by question text, name, or tag…"
                        [ngModel]="questionSearch()"
                        (ngModelChange)="questionSearch.set($event)"
                        [disabled]="syncing()" />
                      <button *ngIf="questionSearch().trim()"
                        type="button"
                        (click)="questionSearch.set('')"
                        [disabled]="syncing()"
                        class="msd-btn-outline">
                        Clear
                      </button>
                    </div>

                    <p *ngIf="questionSearch().trim() || sendCategoryFilter()" role="status" class="msd-search-meta">
                      Showing {{ filteredSendQuestions().length }} of {{ readyQuestions.length }}
                      {{ readyQuestions.length === 1 ? 'question' : 'questions' }}
                      <ng-container *ngIf="selectedSendIds().size > 0"> · {{ selectedSendIds().size }} selected</ng-container>
                    </p>

                    <div *ngIf="filteredSendQuestions().length === 0" class="msd-empty-search">
                      <span>No questions match the current filter.</span>
                      <button type="button" (click)="questionSearch.set(''); sendCategoryFilter.set('')" class="msd-link-btn">
                        Reset filters
                      </button>
                    </div>

                    <ul *ngIf="filteredSendQuestions().length > 0" class="msd-q-list">
                      <li *ngFor="let q of filteredSendQuestions()" class="msd-q-row">
                        <label class="msd-q-label">
                          <input type="checkbox"
                            [checked]="selectedSendIds().has(q.id)"
                            (change)="toggleSendId(q.id)"
                            [disabled]="syncing()" />
                          <span class="msd-q-body">
                            <span class="msd-q-text" lang="km">{{ stripHtml(q.question_text || q.name) }}</span>
                            <span *ngIf="getSendQuestionCategoryLabel(q) || getDistinctName(q.name, stripHtml(q.question_text || q.name)) || getQuestionTags(q).length > 0"
                              class="msd-q-meta">
                              <span *ngIf="!sendCategoryFilter() && getSendQuestionCategoryLabel(q) as catLbl" class="msd-q-id">
                                {{ catLbl }}
                              </span>
                              <span *ngIf="getDistinctName(q.name, stripHtml(q.question_text || q.name)) as qName" class="msd-q-name" lang="km">
                                {{ qName }}
                              </span>
                              <span *ngFor="let tag of getQuestionTags(q)" class="msd-q-tag">#{{ tag }}</span>
                            </span>
                          </span>
                        </label>
                      </li>
                    </ul>
                  </ng-container>
                </section>
              </ng-container>

            </ng-container>
          </ng-container>
        </div>

        <!-- 5. FIXED BOTTOM BAR -->
        <div *ngIf="!finishSummary()" class="msd-footer">
          <p class="msd-footer-help">{{ bottomHelpText() }}</p>
          <div class="msd-footer-actions">
            <button type="button"
              (click)="close()"
              [disabled]="syncing()"
              class="msd-btn-outline">
              Cancel
            </button>
            <button type="button"
              (click)="runSync()"
              [disabled]="!canSubmit()"
              class="msd-btn-main"
              [class.is-ready]="canSubmit()">
              <app-loading-icon *ngIf="syncing()" [size]="24"></app-loading-icon>
              <span>{{ mainButtonLabel() }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `,
})
export class MoodleSyncDialogComponent implements OnChanges {
  @Input() visible = false;
  @Input() readyQuestions: any[] = [];
  @Input() localCategories: { id: string; name: string }[] = [];
  @Input() defaultLocalCategoryId: string | null = null;
  @Input() defaultMode: 'push' | 'pull' = 'pull';
  @Input() initialMode?: 'get' | 'send';
  @Output() visibleChange = new EventEmitter<boolean>();
  @Output() syncCompleted = new EventEmitter<{ direction: 'push' | 'pull'; count: number }>();
  @Output() categoryCreated = new EventEmitter<{ id: string; name: string }>();
  @Output() openExistingQuestion = new EventEmitter<{ id: string; status: string }>();

  readonly AUTO_MOODLE_CATEGORY = '__auto_moodle__';

  @ViewChild('dialogPanel') dialogPanel?: ElementRef<HTMLElement>;

  moodleSync = inject(MoodleSyncService);
  private importExport = inject(ImportExportService);
  private supabase = inject(SupabaseService);

  // Form state
  mode = signal<'get' | 'send'>('get');
  useLinkMode = signal(false);
  courses = signal<MoodleCourseItem[]>([]);
  loadingCourses = signal(false);
  selectedCourseId = signal<number>(0);
  courseLinkInput = signal('');
  wrongLinkMessage = signal<string | null>(null);

  courseLoaded = signal(false);
  loadingCourseData = signal(false);
  qbanks = signal<MoodleQbankItem[]>([]);
  selectedCmid = signal<number>(0);
  moodleCategories = signal<MoodleCategoryItem[]>([]);
  selectedMoodleCategoryId = signal<number>(0);
  targetLocalCategoryId = signal<string | null>(null);

  // Inline local category creation state
  private localCategoriesSignal = signal<{ id: string; name: string }[]>([]);
  createdLocalCategories = signal<{ id: string; name: string }[]>([]);
  showInlineNewCategory = signal(false);
  inlineNewCategoryName = signal('');
  inlineNewCategoryParentId = signal<string | null>(null);
  creatingCategory = signal(false);
  inlineCategoryError = signal<string | null>(null);

  allLocalCategories = computed(() => {
    const merged = new Map<string, { id: string; name: string }>();
    for (const c of this.localCategoriesSignal()) {
      merged.set(c.id, c);
    }
    for (const c of this.createdLocalCategories()) {
      if (!merged.has(c.id)) merged.set(c.id, c);
    }
    return Array.from(merged.values());
  });

  selectedMoodleCategoryName = computed(() => {
    const id = this.selectedMoodleCategoryId();
    const cat = this.moodleCategories().find((c) => c.id === id);
    return (cat?.name || '').trim();
  });

  courseSelectOptions = computed(() => [
    { id: 0, label: this.loadingCourses() ? 'Reading the course from Moodle…' : 'Choose a course' },
    ...this.courses().map((c) => ({ id: c.id, label: c.fullname })),
  ]);

  inlineParentCategoryOptions = computed(() => [
    { id: null as string | null, label: 'None (top-level)' },
    ...this.allLocalCategories().map((c) => ({ id: c.id as string | null, label: c.name })),
  ]);

  moodleCategoryOptions = computed(() =>
    this.moodleCategories().map((cat) => ({
      id: cat.id,
      label: `${cat.fullPath || cat.name} (${cat.questioncount})`,
    }))
  );

  moodleSendCategoryOptions = computed(() => [
    { id: 0, label: 'Choose a Moodle category' },
    ...this.moodleCategoryOptions(),
  ]);

  localCategorySelectOptions = computed(() => [
    {
      id: this.AUTO_MOODLE_CATEGORY,
      label: this.selectedMoodleCategoryName()
        ? `Use Moodle category name (“${this.selectedMoodleCategoryName()}”)`
        : 'Use Moodle category name automatically',
    },
    ...this.allLocalCategories().map((c) => ({ id: c.id, label: c.name })),
  ]);

  incomingQuestions = signal<IncomingMoodleQuestion[]>([]);
  selectedIncomingKeys = signal<Set<string>>(new Set());
  selectedSendIds = signal<Set<string>>(new Set());

  syncing = signal(false);
  connectionError = signal<{ details: string; noChangesMade: boolean } | null>(null);
  showItDetails = signal(false);
  finishSummary = signal<SyncFinishSummary | null>(null);

  private lastRetryFn: (() => Promise<void>) | null = null;
  private existingByMoodleId = new Map<string, ExistingLocalQuestionRef>();
  private existingByContentKey = new Map<string, ExistingLocalQuestionRef>();

  questionSearch = signal('');
  sendCategoryFilter = signal('');
  private readyQuestionsSignal = signal<any[]>([]);

  readonly SEND_UNCATEGORIZED_ID = '__uncategorized__';

  getSendQuestionCategoryLabel(q: any): string {
    const catId = q?.category_id;
    if (!catId) return 'Uncategorized';
    const match = this.allLocalCategories().find((c) => c.id === catId);
    return match?.name || '';
  }

  sendCategoryFilterOptions = computed(() => {
    const list = this.readyQuestionsSignal();
    const counts = new Map<string, number>();
    let uncatCount = 0;
    for (const q of list) {
      if (q?.category_id) {
        counts.set(q.category_id, (counts.get(q.category_id) || 0) + 1);
      } else {
        uncatCount++;
      }
    }

    const nameById = new Map(this.allLocalCategories().map((c) => [c.id, c.name]));
    const opts: { id: string; label: string }[] = [
      { id: '', label: `All categories (${list.length})` },
    ];

    const catEntries: { id: string; name: string; count: number }[] = [];
    for (const [id, count] of counts.entries()) {
      catEntries.push({ id, name: nameById.get(id) || 'Other category', count });
    }
    catEntries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    for (const entry of catEntries) {
      opts.push({ id: entry.id, label: `${entry.name} (${entry.count})` });
    }
    if (uncatCount > 0) {
      opts.push({ id: this.SEND_UNCATEGORIZED_ID, label: `Uncategorized (${uncatCount})` });
    }
    return opts;
  });

  getQuestionTags(q: any): string[] {
    const raw = q?.metadata?.tags ?? q?.metadata?.['tags'];
    if (!Array.isArray(raw)) return [];
    return raw.map((t: any) => String(t || '').trim()).filter(Boolean);
  }

  getDistinctName(name: string | undefined | null, displayText: string): string {
    const n = String(name || '').trim();
    if (!n) return '';
    const d = String(displayText || '').trim();
    if (!d) return '';
    if (n.toLowerCase() === d.toLowerCase()) return '';
    return n;
  }

  filteredIncomingQuestions = computed(() => {
    const list = this.incomingQuestions();
    const q = this.questionSearch().trim().toLowerCase();
    if (!q) return list;
    return list.filter((item) => {
      const text = (item.title || '').toLowerCase();
      const name = String(item.parsed?.name || '').toLowerCase();
      const id = (item.moodleId || '').toLowerCase();
      const tags = this.getQuestionTags(item.parsed).join(' ').toLowerCase();
      return text.includes(q) || name.includes(q) || id.includes(q) || tags.includes(q);
    });
  });

  filteredSendQuestions = computed(() => {
    let list = this.readyQuestionsSignal();
    const catFilter = this.sendCategoryFilter();
    if (catFilter === this.SEND_UNCATEGORIZED_ID) {
      list = list.filter((item) => !item?.category_id);
    } else if (catFilter) {
      list = list.filter((item) => item?.category_id === catFilter);
    }
    const q = this.questionSearch().trim().toLowerCase();
    if (!q) return list;
    return list.filter((item) => {
      const text = this.stripHtml(item?.question_text || '').toLowerCase();
      const name = String(item?.name || '').toLowerCase();
      const tags = this.getQuestionTags(item).join(' ').toLowerCase();
      return text.includes(q) || name.includes(q) || tags.includes(q);
    });
  });

  selectableIncomingCount = computed(() =>
    this.filteredIncomingQuestions().filter((q) => !q.alreadyHere).length
  );

  isAllIncomingSelected = computed(() => {
    const nonDups = this.filteredIncomingQuestions().filter((q) => !q.alreadyHere);
    if (nonDups.length === 0) return false;
    const picked = this.selectedIncomingKeys();
    return nonDups.every((q) => picked.has(q.key));
  });

  isAllSendSelected = computed(() => {
    const list = this.filteredSendQuestions();
    if (list.length === 0) return false;
    const picked = this.selectedSendIds();
    return list.every((q) => picked.has(q.id));
  });

  selectedCount = computed(() =>
    this.mode() === 'get' ? this.selectedIncomingKeys().size : this.selectedSendIds().size
  );

  canSubmit = computed(() => {
    if (this.syncing() || this.loadingCourseData() || !this.courseLoaded()) return false;
    if (this.selectedCount() === 0) return false;
    if (this.mode() === 'get') {
      return !!this.targetLocalCategoryId() && !!this.selectedCmid() && !!this.selectedMoodleCategoryId();
    }
    return !!this.selectedCmid() && !!this.selectedMoodleCategoryId();
  });

  bottomHelpText = computed(() => {
    if (this.syncing()) {
      return this.mode() === 'get' ? 'Copying questions to your drafts…' : 'Sending questions to Moodle…';
    }
    if (!this.courseLoaded()) {
      return 'Choose a Moodle course first.';
    }
    if (this.qbanks().length === 0) {
      return 'This Moodle course has no Question bank yet. Add one in Moodle, then click Refresh.';
    }
    if (this.moodleCategories().length === 0) {
      return 'This Moodle question bank has no categories yet.';
    }
    if (this.mode() === 'get') {
      if (!this.targetLocalCategoryId()) return 'Choose a category to save them in.';
      if (this.incomingQuestions().length === 0) return 'This course has no questions yet.';
      if (this.selectedIncomingKeys().size === 0) return 'Tick at least one question to get.';
      const n = this.selectedIncomingKeys().size;
      return `Ready to copy ${n} ${n === 1 ? 'question' : 'questions'} to your drafts.`;
    } else {
      if (!this.selectedMoodleCategoryId()) return 'Choose a Moodle category.';
      if (this.readyQuestions.length === 0) return 'No approved questions are ready.';
      if (this.selectedSendIds().size === 0) return 'Tick at least one question to send.';
      const n = this.selectedSendIds().size;
      return `Ready to send ${n} approved ${n === 1 ? 'question' : 'questions'} to Moodle.`;
    }
  });

  mainButtonLabel = computed(() => {
    const n = this.selectedCount();
    const verb = this.mode() === 'get' ? 'Get' : 'Send';
    if (this.syncing()) {
      return this.mode() === 'get' ? 'Getting…' : 'Sending…';
    }
    if (n === 0) {
      return `${verb} questions`;
    }
    return `${verb} ${n} ${n === 1 ? 'question' : 'questions'}`;
  });

  ngOnChanges(changes: SimpleChanges) {
    if (changes['localCategories']) {
      this.localCategoriesSignal.set(this.localCategories || []);
    }
    if (changes['readyQuestions']) {
      this.readyQuestionsSignal.set(this.readyQuestions || []);
    }
    if (changes['visible']?.currentValue === true) {
      this.localCategoriesSignal.set(this.localCategories || []);
      this.readyQuestionsSignal.set(this.readyQuestions || []);
      this.openInit();
    }
  }

  private async openInit() {
    const startMode: 'get' | 'send' = this.initialMode ?? (this.defaultMode === 'push' ? 'send' : 'get');
    this.mode.set(startMode);
    this.finishSummary.set(null);
    this.connectionError.set(null);
    this.wrongLinkMessage.set(null);
    this.showItDetails.set(false);
    this.useLinkMode.set(false);
    this.courseLoaded.set(false);
    this.questionSearch.set('');
    this.sendCategoryFilter.set('');
    this.selectedCourseId.set(0);
    this.courseLinkInput.set('');
    this.qbanks.set([]);
    this.selectedCmid.set(0);
    this.moodleCategories.set([]);
    this.selectedMoodleCategoryId.set(0);
    this.incomingQuestions.set([]);
    this.selectedIncomingKeys.set(new Set());
    this.selectedSendIds.set(
      new Set(
        this.readyQuestions
          .filter((q) => !this.isQuestionUnchangedInMoodle(q))
          .map((q) => q.id)
      )
    );
    this.targetLocalCategoryId.set(
      this.defaultLocalCategoryId
        || (this.localCategories.length > 0 ? this.localCategories[0].id : this.AUTO_MOODLE_CATEGORY)
    );
    this.createdLocalCategories.set([]);
    this.showInlineNewCategory.set(false);
    this.inlineNewCategoryName.set('');
    this.inlineNewCategoryParentId.set(null);
    this.inlineCategoryError.set(null);

    setTimeout(() => {
      const firstFocusable = this.dialogPanel?.nativeElement.querySelector<HTMLElement>(
        'button:not([disabled]), select:not([disabled]), input:not([disabled])'
      );
      firstFocusable?.focus();
    }, 0);

    await Promise.all([this.loadExistingMoodleIds(), this.loadCourses()]);
  }

  @HostListener('document:keydown.escape')
  onEscapeKey() {
    if (this.visible && !this.syncing()) {
      this.close();
    }
  }

  onDialogKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Tab' || !this.dialogPanel) return;
    const focusables = Array.from(
      this.dialogPanel.nativeElement.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  onBackdropClick(event: MouseEvent) {
    if (event.target === event.currentTarget && !this.syncing()) {
      this.close();
    }
  }

  close() {
    if (this.syncing()) return;
    this.visibleChange.emit(false);
  }

  syncMore() {
    this.finishSummary.set(null);
    this.connectionError.set(null);
    this.loadExistingMoodleIds().then(() => {
      if (this.courseLoaded() && this.mode() === 'get' && this.selectedCmid() && this.selectedMoodleCategoryId()) {
        this.loadIncomingQuestionsFromCategory(this.selectedCourseId(), this.selectedCmid(), this.selectedMoodleCategoryId());
      }
    });
  }

  setMode(next: 'get' | 'send') {
    this.mode.set(next);
    this.questionSearch.set('');
    this.sendCategoryFilter.set('');
    this.connectionError.set(null);
    if (next === 'send' && this.selectedSendIds().size === 0 && this.readyQuestions.length > 0) {
      this.selectedSendIds.set(
      new Set(
        this.readyQuestions
          .filter((q) => !this.isQuestionUnchangedInMoodle(q))
          .map((q) => q.id)
      )
    );
    }
  }

  toggleLinkMode() {
    this.useLinkMode.set(!this.useLinkMode());
    this.wrongLinkMessage.set(null);
    this.connectionError.set(null);
  }

  stripHtml(html: string | undefined | null): string {
    return (html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  }

  private makeContentKey(
    qtype: string | undefined | null,
    questionText: string | undefined | null,
    name: string | undefined | null
  ): string {
    const qt = String(qtype || 'multichoice').trim().toLowerCase();
    const txt = this.stripHtml(questionText).toLowerCase();
    const n = String(name || '').trim().toLowerCase();
    return `${qt}|${txt}|${n}`;
  }

  private async loadExistingMoodleIds() {
    this.existingByMoodleId.clear();
    this.existingByContentKey.clear();
    const currentUserId = this.supabase.currentUser()?.id || null;
    const PAGE_SIZE = 1000;
    const allRows: any[] = [];
    try {
      let from = 0;
      while (true) {
        const { data, error } = await this.supabase.db
          .from('questions')
          .select('id, parent_id, version, status, qtype, name, question_text, created_by, metadata')
          .is('deleted_at', null)
          .range(from, from + PAGE_SIZE - 1);

        if (error || !data || data.length === 0) break;
        allRows.push(...data);
        if (data.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
      }

      // Track the latest version per question family so "Open to edit" jumps to the newest version
      const latestByFamily = new Map<string, ExistingLocalQuestionRef>();
      for (const row of allRows) {
        if (!row?.id) continue;
        const familyId = String(row.parent_id || row.id);
        const ver = Number(row.version || 1);
        const existing = latestByFamily.get(familyId);
        if (!existing || ver >= existing.version) {
          latestByFamily.set(familyId, {
            id: String(row.id),
            status: String(row.status || 'draft'),
            parent_id: row.parent_id ? String(row.parent_id) : null,
            version: ver,
          });
        }
      }

      const upsertRef = (map: Map<string, ExistingLocalQuestionRef>, key: string, ref: ExistingLocalQuestionRef) => {
        const prev = map.get(key);
        if (!prev || ref.version >= prev.version) {
          map.set(key, ref);
        }
      };

      for (const row of allRows) {
        if (!row?.id) continue;
        const familyId = String(row.parent_id || row.id);
        const latestRef = latestByFamily.get(familyId) || {
          id: String(row.id),
          status: String(row.status || 'draft'),
          parent_id: row.parent_id ? String(row.parent_id) : null,
          version: Number(row.version || 1),
        };
        const meta = row?.metadata || {};
        const candidates = [
          meta.moodle_question_id,
          meta.moodle_id_number,
          row?.id ? `idg-${row.id}` : null,
          row?.parent_id ? `idg-${row.parent_id}` : null,
        ];
        for (const c of candidates) {
          if (c && String(c).trim()) {
            upsertRef(this.existingByMoodleId, String(c).trim(), latestRef);
          }
        }

        if (currentUserId && (row?.created_by === currentUserId || meta?.author_id === currentUserId)) {
          const contentKey = this.makeContentKey(row?.qtype, row?.question_text, row?.name);
          upsertRef(this.existingByContentKey, contentKey, latestRef);
        }
      }
    } catch {}
  }

  async loadCourses() {
    this.loadingCourses.set(true);
    this.connectionError.set(null);
    this.lastRetryFn = () => this.loadCourses();
    try {
      const list = await this.moodleSync.listCourses('');
      this.courses.set(list);
    } catch (err: any) {
      this.handleConnectionError(err, true);
    } finally {
      this.loadingCourses.set(false);
    }
  }

  async refreshSelectedCourse() {
    if (this.useLinkMode() && this.courseLinkInput().trim()) {
      await this.findCourseByLink();
    } else if (this.selectedCourseId()) {
      await this.onSelectCourse(this.selectedCourseId());
    }
  }

  async onSelectCourse(courseId: number) {
    const id = Number(courseId) || 0;
    this.selectedCourseId.set(id);
    this.wrongLinkMessage.set(null);
    this.connectionError.set(null);
    this.courseLoaded.set(false);
    this.questionSearch.set('');
    this.sendCategoryFilter.set('');
    this.incomingQuestions.set([]);
    this.selectedIncomingKeys.set(new Set());
    if (!id) return;

    this.lastRetryFn = () => this.onSelectCourse(id);
    this.loadingCourseData.set(true);
    try {
      const qbanks = await this.moodleSync.listQbanks(id);
      this.qbanks.set(qbanks);
      if (qbanks.length === 0) {
        this.selectedCmid.set(0);
        this.moodleCategories.set([]);
        this.selectedMoodleCategoryId.set(0);
        this.courseLoaded.set(true);
        return;
      }

      const firstCmid = qbanks[0].cmid;
      this.selectedCmid.set(firstCmid);
      await this.loadCategoriesAndQuestions(id, firstCmid);
      this.courseLoaded.set(true);
    } catch (err: any) {
      this.handleConnectionError(err, true);
    } finally {
      this.loadingCourseData.set(false);
    }
  }

  async findCourseByLink() {
    const raw = this.courseLinkInput().trim();
    if (!raw) return;
    this.wrongLinkMessage.set(null);
    this.connectionError.set(null);
    this.courseLoaded.set(false);
    this.questionSearch.set('');
    this.sendCategoryFilter.set('');
    this.incomingQuestions.set([]);
    this.selectedIncomingKeys.set(new Set());

    this.lastRetryFn = () => this.findCourseByLink();
    this.loadingCourseData.set(true);
    try {
      const res = await this.moodleSync.resolveCourseTarget(raw);
      this.selectedCourseId.set(res.courseid);
      this.qbanks.set(res.qbanks);
      this.selectedCmid.set(res.cmid);
      this.moodleCategories.set(res.categories);

      const bestCat =
        res.categoryid ||
        res.categories.find((c) => c.questioncount > 0)?.id ||
        res.categories[0]?.id ||
        0;
      this.selectedMoodleCategoryId.set(bestCat);

      if (res.cmid && bestCat) {
        await this.loadIncomingQuestionsFromCategory(res.courseid, res.cmid, bestCat);
      }
      this.courseLoaded.set(true);
    } catch (err: any) {
      if (err instanceof MoodleSyncError && err.code === 'INVALID_COURSE_URL') {
        this.wrongLinkMessage.set(
          'This is not a Moodle course link. Open the course in Moodle, copy the address and paste it here. Or type only the course ID number.'
        );
      } else {
        this.handleConnectionError(err, true);
      }
    } finally {
      this.loadingCourseData.set(false);
    }
  }

  async onSelectQbank(cmid: number) {
    const id = Number(cmid) || 0;
    this.selectedCmid.set(id);
    this.questionSearch.set('');
    if (!id) return;
    this.loadingCourseData.set(true);
    this.connectionError.set(null);
    this.lastRetryFn = () => this.onSelectQbank(id);
    try {
      await this.loadCategoriesAndQuestions(this.selectedCourseId(), id);
    } catch (err: any) {
      this.handleConnectionError(err, true);
    } finally {
      this.loadingCourseData.set(false);
    }
  }

  async onSelectSourceMoodleCategory(catId: number) {
    const id = Number(catId) || 0;
    this.selectedMoodleCategoryId.set(id);
    this.questionSearch.set('');
    if (!id || !this.selectedCmid()) return;
    this.loadingCourseData.set(true);
    this.connectionError.set(null);
    this.lastRetryFn = () => this.onSelectSourceMoodleCategory(id);
    try {
      await this.loadIncomingQuestionsFromCategory(this.selectedCourseId(), this.selectedCmid(), id);
    } catch (err: any) {
      this.handleConnectionError(err, true);
    } finally {
      this.loadingCourseData.set(false);
    }
  }

  private async loadCategoriesAndQuestions(courseid: number, cmid: number) {
    const cats = await this.moodleSync.listCategories(cmid);
    this.moodleCategories.set(cats);
    const bestCat = cats.find((c) => c.questioncount > 0)?.id || cats[0]?.id || 0;
    this.selectedMoodleCategoryId.set(bestCat);
    if (bestCat) {
      await this.loadIncomingQuestionsFromCategory(courseid, cmid, bestCat);
    } else {
      this.incomingQuestions.set([]);
      this.selectedIncomingKeys.set(new Set());
    }
  }

  private async loadIncomingQuestionsFromCategory(courseid: number, cmid: number, categoryid: number) {
    // Skip exporting XML when the Moodle category has 0 questions (Moodle's export_xml throws `noquestions`)
    const cat = this.moodleCategories().find((c) => c.id === categoryid);
    if (cat && Number(cat.questioncount || 0) === 0) {
      this.incomingQuestions.set([]);
      this.selectedIncomingKeys.set(new Set());
      return;
    }

    let res: { xml?: string };
    try {
      res = await this.moodleSync.pullXmlFromMoodle({
        courseid,
        cmid,
        categoryid,
        logSync: false,
      });
    } catch (err: any) {
      const msg = `${err?.details || ''} ${err?.message || ''}`.toLowerCase();
      if (msg.includes('noquestions') || msg.includes('no questions were found')) {
        this.incomingQuestions.set([]);
        this.selectedIncomingKeys.set(new Set());
        return;
      }
      throw err;
    }
    const parsed = this.importExport.parseMoodleXML(res.xml || '');
    const items: IncomingMoodleQuestion[] = parsed.map((pq, idx) => {
      const moodleId = String(pq.id_number || '').trim();
      const contentKey = this.makeContentKey(pq.qtype, pq.question_text, pq.name);
      const matched =
        (moodleId ? this.existingByMoodleId.get(moodleId) : undefined) ||
        this.existingByContentKey.get(contentKey);
      const alreadyHere = !!matched;
      const title = this.stripHtml(pq.question_text || pq.name) || `Question ${idx + 1}`;
      return {
        key: moodleId || `idx_${idx}_${title.slice(0, 24)}`,
        moodleId,
        title,
        qtype: pq.qtype || 'multichoice',
        alreadyHere,
        existingQuestionId: matched?.id,
        existingQuestionStatus: matched?.status,
        parsed: pq,
      };
    });
    this.incomingQuestions.set(items);
    // By default, tick only questions that are NOT already here
    this.selectedIncomingKeys.set(new Set(items.filter((i) => !i.alreadyHere).map((i) => i.key)));
  }

  onClickOpenExisting(q: IncomingMoodleQuestion) {
    if (!q.existingQuestionId || this.syncing()) return;
    this.openExistingQuestion.emit({
      id: q.existingQuestionId,
      status: q.existingQuestionStatus || 'draft',
    });
    this.visibleChange.emit(false);
  }

  toggleIncomingKey(key: string) {
    const item = this.incomingQuestions().find((q) => q.key === key);
    if (item?.alreadyHere) return;
    const next = new Set(this.selectedIncomingKeys());
    if (next.has(key)) next.delete(key);
    else next.add(key);
    this.selectedIncomingKeys.set(next);
  }

  toggleChooseAllIncoming() {
    const visibleNonDups = this.filteredIncomingQuestions().filter((q) => !q.alreadyHere);
    const next = new Set(this.selectedIncomingKeys());
    if (this.isAllIncomingSelected()) {
      for (const q of visibleNonDups) next.delete(q.key);
    } else {
      for (const q of visibleNonDups) next.add(q.key);
    }
    this.selectedIncomingKeys.set(next);
  }

  toggleSendId(id: string) {
    const next = new Set(this.selectedSendIds());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.selectedSendIds.set(next);
  }

  chooseAllVisibleSend() {
    const visible = this.filteredSendQuestions();
    const next = new Set(this.selectedSendIds());
    for (const q of visible) next.add(q.id);
    this.selectedSendIds.set(next);
  }

  clearAllSend() {
    this.selectedSendIds.set(new Set());
  }

  toggleChooseAllSend() {
    if (this.isAllSendSelected()) {
      const visible = this.filteredSendQuestions();
      const next = new Set(this.selectedSendIds());
      for (const q of visible) next.delete(q.id);
      this.selectedSendIds.set(next);
    } else {
      this.chooseAllVisibleSend();
    }
  }

  private handleConnectionError(err: any, noChangesMade: boolean) {
    const details =
      err instanceof MoodleSyncError
        ? `[${err.code}] ${err.details}`
        : String(err?.message || err || 'Unknown error');
    this.connectionError.set({ details, noChangesMade });
  }

  async retryLastAction() {
    if (this.lastRetryFn) {
      await this.lastRetryFn();
    }
  }

  async runSync() {
    if (!this.canSubmit() || this.syncing()) return;
    if (this.mode() === 'get') {
      await this.executeGet();
    } else {
      await this.executeSend();
    }
  }

  toggleInlineNewCategory() {
    const next = !this.showInlineNewCategory();
    this.showInlineNewCategory.set(next);
    this.inlineCategoryError.set(null);
    if (next && !this.inlineNewCategoryName().trim()) {
      this.inlineNewCategoryName.set(this.selectedMoodleCategoryName());
    }
  }

  async createInlineLocalCategory() {
    const name = this.inlineNewCategoryName().trim();
    if (!name || this.creatingCategory()) return;
    const user = this.supabase.currentUser();
    if (!user) {
      this.inlineCategoryError.set('Please sign in again to create a category.');
      return;
    }

    this.creatingCategory.set(true);
    this.inlineCategoryError.set(null);

    try {
      const parentId = this.inlineNewCategoryParentId() || null;
      const { data, error } = await this.supabase.db
        .from('question_categories')
        .insert({
          name,
          parent_id: parentId,
          is_global: false,
          description: '',
          created_by: user.id,
        })
        .select('id, name')
        .single();

      if (error || !data) {
        throw new Error(error?.message || 'Could not create category.');
      }

      const parentObj = parentId
        ? this.allLocalCategories().find((c) => c.id === parentId)
        : null;
      const displayName = parentObj ? `${parentObj.name} / ${name}` : name;

      this.createdLocalCategories.update((list) => [...list, { id: data.id, name: displayName }]);
      this.targetLocalCategoryId.set(data.id);
      this.showInlineNewCategory.set(false);
      this.inlineNewCategoryName.set('');
      this.inlineNewCategoryParentId.set(null);
      this.categoryCreated.emit({ id: data.id, name: displayName });
    } catch (err: any) {
      this.inlineCategoryError.set(err?.message || 'Could not create category.');
    } finally {
      this.creatingCategory.set(false);
    }
  }

  private async resolveTargetCategoryIdForGet(moodleCatName: string, userId: string): Promise<string | null> {
    const selected = this.targetLocalCategoryId();
    if (selected && selected !== this.AUTO_MOODLE_CATEGORY) {
      return selected;
    }

    const cleanName = (moodleCatName || '').trim() || 'Moodle Import';

    // 1. Prefer an existing category owned by this user with the same name
    const { data: ownRows } = await this.supabase.db
      .from('question_categories')
      .select('id, name')
      .eq('created_by', userId)
      .ilike('name', cleanName)
      .limit(1);

    if (ownRows && ownRows.length > 0) {
      const found = ownRows[0];
      this.createdLocalCategories.update((list) =>
        list.some((c) => c.id === found.id) ? list : [...list, { id: found.id, name: found.name }]
      );
      return found.id;
    }

    // 2. Otherwise match an existing Global category with the same name
    // (never silently attach to another teacher's private sub-category)
    const { data: globalRows } = await this.supabase.db
      .from('question_categories')
      .select('id, name')
      .eq('is_global', true)
      .ilike('name', cleanName)
      .limit(1);

    if (globalRows && globalRows.length > 0) {
      const found = globalRows[0];
      this.createdLocalCategories.update((list) =>
        list.some((c) => c.id === found.id) ? list : [...list, { id: found.id, name: found.name }]
      );
      return found.id;
    }

    // 3. Create a new private local category owned by this teacher
    const { data: created, error } = await this.supabase.db
      .from('question_categories')
      .insert({
        name: cleanName,
        parent_id: null,
        is_global: false,
        description: 'Created automatically from Moodle sync',
        created_by: userId,
      })
      .select('id, name')
      .single();

    if (error || !created) {
      throw new Error(error?.message || `Could not create category “${cleanName}”.`);
    }

    this.createdLocalCategories.update((list) => [...list, { id: created.id, name: created.name }]);
    this.targetLocalCategoryId.set(created.id);
    this.categoryCreated.emit({ id: created.id, name: created.name });
    return created.id;
  }

  private async executeGet() {
    const user = this.supabase.currentUser();
    if (!user) return;

    const pickedKeys = this.selectedIncomingKeys();
    const chosen = this.incomingQuestions().filter((q) => pickedKeys.has(q.key));
    if (chosen.length === 0) return;

    this.syncing.set(true);
    this.connectionError.set(null);

    let succeeded = 0;
    const failed: { name: string; reason: string }[] = [];
    const courseid = this.selectedCourseId();
    const cmid = this.selectedCmid();
    const categoryid = this.selectedMoodleCategoryId();
    const catName = this.moodleCategories().find((c) => c.id === categoryid)?.name || '';

    try {
      const resolvedLocalCategoryId = await this.resolveTargetCategoryIdForGet(catName, user.id);

      for (const item of chosen) {
        const pq = item.parsed;
        const savedName = pq.name || item.title.slice(0, 80);
        const savedQtype = pq.qtype || 'multichoice';
        const { data: newQ, error: qErr } = await this.supabase.db
          .from('questions')
          .insert({
            name: savedName,
            question_text: pq.question_text,
            qtype: savedQtype,
            status: 'draft',
            category_id: resolvedLocalCategoryId,
            created_by: user.id,
            metadata: {
              ...(pq.metadata || {}),
              author_id: user.id,
              author_name: this.supabase.currentUserName,
              author_email: user.email,
              moodle_question_id: item.moodleId || null,
              moodle_id_number: item.moodleId || null,
              moodle_import_course_id: courseid,
              moodle_import_cmid: cmid,
              moodle_import_category_id: categoryid,
              moodle_import_category_name: catName,
            },
          })
          .select('id')
          .single();

        if (qErr || !newQ) {
          failed.push({ name: item.title, reason: qErr?.message || 'Could not save draft.' });
          continue;
        }

        if (pq.answers && pq.answers.length > 0) {
          const { error: aErr } = await this.supabase.db.from('answers').insert(
            pq.answers.map((a) => ({
              question_id: newQ.id,
              answer_text: a.answer_text,
              fraction: a.fraction, // Preserves exact percentage e.g. 33.33333
              feedback: a.feedback || '',
              x: Math.round(Number(a.x) || 0),
              y: Math.round(Number(a.y) || 0),
            }))
          );
          if (aErr) {
            failed.push({ name: item.title, reason: `Saved question, but answers failed: ${aErr.message}` });
            continue;
          }
        }

        const newRef: ExistingLocalQuestionRef = {
          id: String(newQ.id),
          status: 'draft',
          parent_id: null,
          version: 1,
        };
        if (item.moodleId) {
          this.existingByMoodleId.set(item.moodleId, newRef);
        }
        this.existingByMoodleId.set(`idg-${newQ.id}`, newRef);
        this.existingByContentKey.set(this.makeContentKey(savedQtype, pq.question_text, savedName), newRef);
        succeeded++;
      }

      this.finishSummary.set({ direction: 'get', succeededCount: succeeded, failed });
      if (succeeded > 0) {
        this.syncCompleted.emit({ direction: 'pull', count: succeeded });
      }
    } catch (err: any) {
      this.handleConnectionError(err, succeeded === 0);
    } finally {
      this.syncing.set(false);
    }
  }

  private computeQuestionFingerprint(q: any): string {
    const answers = (q?.answers || []).map((a: any) => ({
      t: String(a?.answer_text || '').trim(),
      f: Number(a?.fraction ?? 0),
      fb: String(a?.feedback || '').trim(),
      x: Math.round(Number(a?.x) || 0),
      y: Math.round(Number(a?.y) || 0),
    }));
    const meta = q?.metadata || {};
    const tags = Array.isArray(meta.tags)
      ? meta.tags.map((t: any) => String(t || '').trim()).filter(Boolean).sort()
      : [];
    return JSON.stringify({
      n: String(q?.name || '').trim(),
      qt: String(q?.question_text || '').trim(),
      gf: String(q?.general_feedback || '').trim(),
      tp: String(q?.qtype || ''),
      img: String(meta.image_url || '').trim(),
      drops: meta.ddimageortext_drops ?? null,
      tags,
      a: answers,
    });
  }

  isQuestionUnchangedInMoodle(q: any): boolean {
    const syncedHash = q?.metadata?.moodle_synced_hash;
    if (!syncedHash) return false;
    return syncedHash === this.computeQuestionFingerprint(q);
  }

  private async executeSend() {
    const pickedIds = this.selectedSendIds();
    const chosen = this.readyQuestions.filter((q) => pickedIds.has(q.id));
    if (chosen.length === 0) return;

    this.syncing.set(true);
    this.connectionError.set(null);
    this.lastRetryFn = () => this.executeSend();

    try {
      const items = chosen.map((q) => {
        const answersMap = new Map<string, any[]>();
        answersMap.set(q.id, q.answers || []);
        const xml = this.importExport.exportMoodleXML([q], answersMap, this.localCategories as any[]);
        return {
          id: q.id,
          name: this.stripHtml(q.question_text || q.name) || q.id,
          xml,
        };
      });

      const res = await this.moodleSync.pushItems({
        courseid: this.selectedCourseId(),
        cmid: this.selectedCmid(),
        categoryid: this.selectedMoodleCategoryId(),
        items,
      });

      // Automatically mark succeeded questions as released ("In Moodle") in Supabase
      if (res.succeeded.length > 0) {
        const nowIso = new Date().toISOString();
        const courseObj = this.courses().find((c) => c.id === this.selectedCourseId());
        const courseLabel = courseObj?.fullname || courseObj?.shortname || `Course #${this.selectedCourseId()}`;
        const catObj = this.moodleCategories().find((c) => c.id === this.selectedMoodleCategoryId());
        const catLabel = catObj?.fullPath || res.categoryname || catObj?.name || '';
        const examLabel = catLabel ? `${courseLabel} — ${catLabel}` : courseLabel;

        const chosenById = new Map(chosen.map((q) => [q.id, q]));
        for (const okItem of res.succeeded) {
          const orig = chosenById.get(okItem.id);
          const nextMeta = {
            ...(orig?.metadata || {}),
            moodle_released_exam: examLabel,
            moodle_released_at: nowIso,
            moodle_released_course_id: this.selectedCourseId(),
            moodle_released_cmid: this.selectedCmid(),
            moodle_released_category_id: res.categoryid || this.selectedMoodleCategoryId(),
            moodle_synced_hash: orig ? this.computeQuestionFingerprint(orig) : undefined,
          };
          await this.supabase.db
            .from('questions')
            .update({ metadata: nextMeta })
            .eq('id', okItem.id);
        }
      }

      this.finishSummary.set({
        direction: 'send',
        succeededCount: res.succeeded.length,
        failed: res.failed.map((f) => ({ name: f.name, reason: f.reason })),
      });

      if (res.succeeded.length > 0) {
        this.syncCompleted.emit({ direction: 'push', count: res.succeeded.length });
      }
    } catch (err: any) {
      this.handleConnectionError(err, true);
    } finally {
      this.syncing.set(false);
    }
  }
}
