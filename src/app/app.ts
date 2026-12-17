import { Component, signal, HostListener } from '@angular/core';
import { RouterOutlet } from '@angular/router';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App {
  protected readonly title = signal('moodle-question-bank');

  @HostListener('wheel', ['$event'])
  onWheel(event: WheelEvent) {
    const activeElement = document.activeElement as HTMLElement;
    if (activeElement && activeElement.tagName === 'INPUT' && activeElement.getAttribute('type') === 'number') {
      activeElement.blur();
    }
  }
}
