import { Component, Input, Output, EventEmitter } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { buildPaginationTokens, PaginationToken } from './pagination-utils';

export { buildPaginationTokens };
export type { PaginationToken };

@Component({
  selector: 'app-question-pagination',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <div *ngIf="totalItems > 0"
         [ngClass]="sticky
           ? 'bg-white/95 backdrop-blur-md border border-[#e6e6e6] border-t-2 border-t-[#3db5e6] shadow-[0_-6px_20px_-6px_rgba(19,40,76,0.16)]'
           : 'bg-white border border-[#e6e6e6] shadow-sm'"
         class="px-3.5 py-2 flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap">
      <!-- Left: Compact Show Per Page + Range Summary -->
      <div class="flex items-center gap-2.5 whitespace-nowrap shrink-0">
        <div class="flex items-center gap-1.5">
          <span class="text-[10px] font-black uppercase tracking-wider text-[#666666]">Show</span>
          <select [ngModel]="pageSize"
                  (ngModelChange)="onPageSizeSelect($event)"
                  aria-label="Questions per page"
                  class="h-8 pl-2 pr-5 border border-[#cccccc] bg-[#f8fafb] focus:bg-white focus:border-[#3db5e6] text-xs font-black tabular-nums text-[#13284c] outline-none cursor-pointer transition-colors">
            <option *ngFor="let opt of pageSizeOptions" [ngValue]="opt">{{ opt }}</option>
          </select>
        </div>

        <span class="text-[#e6e6e6]">|</span>

        <span class="text-xs font-bold text-[#666666] tabular-nums">
          <strong class="text-[#13284c] font-black">{{ rangeStart }}&ndash;{{ rangeEnd }}</strong>
          <span class="mx-0.5 text-[#999999]">of</span>
          <strong class="text-[#13284c] font-black">{{ totalItems }}</strong>
        </span>
      </div>

      <!-- Right: Single-Row Tightly Grouped Navigation -->
      <div class="flex items-center gap-1 shrink-0">
        <!-- First Page -->
        <button type="button"
                (click)="goToPage(1)"
                [disabled]="safePage <= 1"
                title="First page"
                aria-label="First page"
                class="h-8 w-8 border border-[#cccccc] bg-white hover:bg-[#eef9fe] hover:border-[#3db5e6] text-[#13284c] text-xs font-black transition-colors hidden sm:flex items-center justify-center cursor-pointer disabled:opacity-35">
          &laquo;
        </button>

        <!-- Previous Page -->
        <button type="button"
                (click)="goToPage(safePage - 1)"
                [disabled]="safePage <= 1"
                title="Previous page (Left Arrow)"
                class="h-8 px-2.5 border border-[#cccccc] bg-white hover:bg-[#eef9fe] hover:border-[#3db5e6] text-[#13284c] text-xs font-black uppercase tracking-wider transition-colors flex items-center gap-1 cursor-pointer disabled:opacity-35 whitespace-nowrap">
          <span>&larr; Prev</span>
        </button>

        <!-- Smart Numbered Page Buttons (Large screens: clean single row, no duplicate jump dropdown) -->
        <div class="hidden lg:flex items-center gap-1">
          <ng-container *ngFor="let token of pageTokens">
            <span *ngIf="token === 'ellipsis'"
                  class="h-8 w-6 flex items-center justify-center text-xs font-black text-[#808080] select-none">
              &hellip;
            </span>
            <button *ngIf="token !== 'ellipsis'"
                    type="button"
                    (click)="goToPage(token)"
                    [ngClass]="token === safePage
                      ? 'bg-[#13284c] text-white border-[#13284c] border-b-[3px] border-b-[#3db5e6]'
                      : 'bg-[#f8fafb] text-[#13284c] border-[#e6e6e6] hover:border-[#3db5e6] hover:bg-[#eef9fe]'"
                    class="h-8 min-w-[32px] px-2 border text-xs font-black tabular-nums leading-none transition-colors flex items-center justify-center cursor-pointer">
              {{ token }}
            </button>
          </ng-container>
        </div>

        <!-- Compact Page Jump Selector (Shown on small/medium screens when numbered pills are hidden) -->
        <div class="flex lg:hidden items-center gap-1 bg-[#f8fafb] border border-[#cccccc] px-2 h-8 tabular-nums whitespace-nowrap">
          <select [ngModel]="safePage"
                  (ngModelChange)="goToPage($event)"
                  aria-label="Jump to page"
                  class="bg-transparent text-xs font-black tabular-nums text-[#13284c] outline-none cursor-pointer">
            <option *ngFor="let p of allPageNumbers" [ngValue]="p">{{ p }}</option>
          </select>
          <span class="text-xs font-bold text-[#808080]">/ {{ totalPages }}</span>
        </div>

        <!-- Next Page -->
        <button type="button"
                (click)="goToPage(safePage + 1)"
                [disabled]="safePage >= totalPages"
                title="Next page (Right Arrow)"
                class="h-8 px-2.5 bg-[#3db5e6] hover:bg-[#2696cc] text-white text-xs font-black uppercase tracking-wider transition-colors flex items-center gap-1 cursor-pointer disabled:opacity-35 whitespace-nowrap">
          <span>Next &rarr;</span>
        </button>

        <!-- Last Page -->
        <button type="button"
                (click)="goToPage(totalPages)"
                [disabled]="safePage >= totalPages"
                title="Last page"
                aria-label="Last page"
                class="h-8 w-8 border border-[#cccccc] bg-white hover:bg-[#eef9fe] hover:border-[#3db5e6] text-[#13284c] text-xs font-black transition-colors hidden sm:flex items-center justify-center cursor-pointer disabled:opacity-35">
          &raquo;
        </button>
      </div>
    </div>
  `
})
export class QuestionPaginationComponent {
  @Input() totalItems = 0;
  @Input() currentPage = 1;
  @Input() pageSize = 1;
  @Input() pageSizeOptions: number[] = [1, 5, 10, 20, 50];
  @Input() sticky = false;

  @Output() pageChange = new EventEmitter<number>();
  @Output() pageSizeChange = new EventEmitter<number>();

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.totalItems / Math.max(1, this.pageSize)));
  }

  get safePage(): number {
    return Math.max(1, Math.min(this.currentPage, this.totalPages));
  }

  get rangeStart(): number {
    if (this.totalItems <= 0) return 0;
    return (this.safePage - 1) * this.pageSize + 1;
  }

  get rangeEnd(): number {
    if (this.totalItems <= 0) return 0;
    return Math.min(this.totalItems, this.safePage * this.pageSize);
  }

  get pageTokens(): PaginationToken[] {
    return buildPaginationTokens(this.safePage, this.totalPages);
  }

  get allPageNumbers(): number[] {
    return Array.from({ length: this.totalPages }, (_, i) => i + 1);
  }

  goToPage(page: number) {
    const target = Math.max(1, Math.min(Number(page) || 1, this.totalPages));
    if (target !== this.safePage) {
      this.pageChange.emit(target);
    }
  }

  onPageSizeSelect(size: number) {
    const nextSize = Math.max(1, Number(size) || 1);
    if (nextSize !== this.pageSize) {
      this.pageSizeChange.emit(nextSize);
    }
  }
}
