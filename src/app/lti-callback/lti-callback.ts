import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { SupabaseService } from '../services/supabase.service';
import { MoodleSyncService } from '../services/moodle-sync.service';
import { LoadingIconComponent } from '../components/loading-icon/loading-icon';

@Component({
  selector: 'app-lti-callback',
  standalone: true,
  imports: [CommonModule, RouterModule, LoadingIconComponent],
  template: `
    <div class="min-h-screen bg-[#f2f2f2] flex items-center justify-center p-6">
      <div class="bg-white border border-[#e6e6e6] border-t-4 border-t-[#3db5e6] shadow-lg max-w-md w-full p-8 text-center space-y-4">
        <img src="images/cadt-idg-logo.png" alt="CADT IDG" class="h-10 mx-auto object-contain" />
        <h1 class="text-lg font-black text-[#13284c] uppercase tracking-wider">
          {{ error() ? 'Moodle LTI Sign-In Failed' : 'Connecting from Moodle...' }}
        </h1>
        <p *ngIf="!error()" class="text-xs font-medium text-[#666666]">
          Verifying your Moodle session and course context. Please wait...
        </p>
        <div *ngIf="!error()" class="flex justify-center py-2">
          <app-loading-icon [size]="48"></app-loading-icon>
        </div>
        <div *ngIf="error()" class="p-3 bg-[#fff2f1] border border-[#ff4539]/40 text-xs font-bold text-[#c22015]">
          {{ error() }}
        </div>
        <div *ngIf="error()" class="pt-2">
          <a routerLink="/auth" class="inline-block px-5 py-2 bg-[#13284c] text-white text-xs font-black uppercase tracking-wider hover:bg-[#3db5e6] transition">
            Go to Login
          </a>
        </div>
      </div>
    </div>
  `,
})
export class LtiCallbackComponent implements OnInit {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private supabase = inject(SupabaseService);
  private moodleSync = inject(MoodleSyncService);

  error = signal<string | null>(null);

  async ngOnInit() {
    const params = this.route.snapshot.queryParamMap;
    const tokenHash = params.get('token_hash');
    const roleHint = params.get('role') || 'teacher';
    const courseIdRaw = params.get('course_id');
    const courseTitle = params.get('course_title') || undefined;
    const returnUrl = params.get('return_url') || undefined;

    if (!tokenHash) {
      this.error.set('Missing LTI session token. Please relaunch the tool from Moodle.');
      return;
    }

    try {
      const { data, error } = await this.supabase.auth.verifyOtp({
        token_hash: tokenHash,
        type: 'magiclink',
      });

      if (error || !data?.session) {
        throw new Error(error?.message || 'Unable to verify LTI SSO token.');
      }

      this.supabase.currentUser.set(data.session.user);

      const courseId = Number(courseIdRaw);
      if (Number.isInteger(courseId) && courseId > 0) {
        this.moodleSync.setLtiContext({
          courseId,
          courseTitle,
          returnUrl,
          launchedAt: new Date().toISOString(),
        });
      }

      if (roleHint === 'super_admin') {
        await this.router.navigate(['/super-admin'], { replaceUrl: true });
      } else if (roleHint === 'admin') {
        await this.router.navigate(['/admin'], { replaceUrl: true });
      } else {
        await this.router.navigate(['/teacher'], { replaceUrl: true });
      }
    } catch (err: any) {
      this.error.set(err?.message || 'LTI sign-in failed.');
    }
  }
}
