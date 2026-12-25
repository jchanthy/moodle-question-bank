import { Component, Input } from '@angular/core';

@Component({
  selector: 'app-loading-icon',
  standalone: true,
  template: `
    <svg
      class="lk8"
      [class.dark]="dark"
      [attr.width]="size"
      [attr.height]="size"
      viewBox="0 0 48 48"
      aria-hidden="true">
      <path d="M4 33L24 43L44 33"></path>
      <path d="M4 24L24 34L44 24"></path>
      <path d="M24 3L46 14L24 25L2 14Z"></path>
    </svg>
  `,
  styles: [`
    :host {
      display: inline-flex;
      flex: none;
      align-items: center;
      justify-content: center;
      line-height: 0;
    }
  `],
})
export class LoadingIconComponent {
  /** Icon size in pixels: 144 (whole page), 96 (page), 48 (panel), 24 (button/form) */
  @Input() size = 24;
  /** Use white strokes for dark/navy backgrounds */
  @Input() dark = false;
}
