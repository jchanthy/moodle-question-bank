import { Component, signal, OnInit, effect } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SupabaseService } from '../services/supabase.service';
import { Router, RouterModule } from '@angular/router';

import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { PasswordModule } from 'primeng/password';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';

@Component({
  selector: 'app-auth',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, ButtonModule, InputTextModule, PasswordModule, IconFieldModule, InputIconModule],
  templateUrl: './auth.html',
  styleUrl: './auth.css'
})
export class AuthComponent implements OnInit {
  email = '';
  password = '';
  loading = signal(false);
  googleLoading = signal(false);
  errorMessage = signal('');
  successMessage = signal('');

  // Setup Password Signals
  isPendingSetup = signal(false);
  pendingUserFullName = signal('');
  setupPassword = '';
  confirmSetupPassword = '';
  setupSuccess = signal(false);
  setupWasReset = signal(false);
  isResetMode = signal(false);
  isForgotPasswordMode = signal(false);

  private checkingSession = false;

  constructor(private supabaseService: SupabaseService, private router: Router) {
    effect(() => {
      if (this.supabaseService.isRecoveryMode()) {
        this.isPendingSetup.set(true);
        this.isResetMode.set(true);
        return;
      }

      const user = this.supabaseService.currentUser();
      if (user && !this.isPendingSetup() && !this.checkingSession && !this.loading()) {
        this.checkingSession = true;
        this.checkSessionState(user).finally(() => {
          this.checkingSession = false;
        });
      }
    });
  }

  async ngOnInit() {
    // Surface OAuth or recovery error returned in query string or hash fragment
    this.parseUrlAuthError();

    // If in password recovery/reset mode, show the reset password overlay immediately
    if (this.supabaseService.isRecoveryMode() || window.location.hash.includes('type=recovery') || window.location.href.includes('type=recovery')) {
      this.isPendingSetup.set(true);
      this.isResetMode.set(true);
      return; // Do NOT check role or redirect!
    }

    // If already logged in normally, check role and state
    const session = this.supabaseService.currentUser();
    if (session && !this.checkingSession) {
      this.checkingSession = true;
      try {
        await this.checkSessionState(session);
      } finally {
        this.checkingSession = false;
      }
    }
  }

  private parseUrlAuthError() {
    if (typeof window === 'undefined') return;
    const searchParams = new URLSearchParams(window.location.search);
    const hashRaw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
    const hashParams = new URLSearchParams(hashRaw.includes('?') ? hashRaw.split('?')[1] : hashRaw);

    const errDesc = searchParams.get('error_description') || hashParams.get('error_description');
    const errCode = searchParams.get('error') || hashParams.get('error');
    if (errDesc || errCode) {
      this.errorMessage.set(decodeURIComponent((errDesc || errCode || '').replace(/\+/g, ' ')));
      // Clean error params from URL so refresh doesn't re-show stale errors
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }

  async onSignInWithGoogle() {
    this.googleLoading.set(true);
    this.errorMessage.set('');
    this.successMessage.set('');
    try {
      const { error } = await this.supabaseService.signInWithGoogle('/auth');
      if (error) {
        this.errorMessage.set(error.message || 'Could not start Google sign-in. Please try again.');
        this.googleLoading.set(false);
      }
    } catch (err: any) {
      this.errorMessage.set(err?.message || 'Could not start Google sign-in.');
      this.googleLoading.set(false);
    }
  }

  private async checkSessionState(user: any) {
    // 1. Get status and full_name from profiles table (bio column holds: 'pending', 'approved', 'suspended')
    let approvalStatus: string | null = null;
    let fullName: string | null = null;
    try {
      const { data: profData } = await this.supabaseService.db
        .from('profiles')
        .select('bio, full_name')
        .eq('id', user.id)
        .maybeSingle();
      if (profData) {
        approvalStatus = profData.bio;
        fullName = profData.full_name;
      }
    } catch (dbErr) {
      console.warn('Failed to read status from profiles table:', dbErr);
    }

    // 2. Registry fallback
    const registry = await this.supabaseService.getUserRegistry();
    const regUser = registry[user.id];
    if (regUser) {
      if (!approvalStatus) approvalStatus = regUser.approval_status;
      if (!fullName) fullName = regUser.full_name;
    }

    if (approvalStatus === 'suspended') {
      this.errorMessage.set('Invalid login credentials.');
      await this.supabaseService.auth.signOut();
      return;
    }

    if (approvalStatus === 'pending') {
      // Show first-time setup overlay for pending users
      this.pendingUserFullName.set(fullName || regUser?.full_name || user.email.split('@')[0]);
      this.isPendingSetup.set(true);
    } else if (user) {
      this.redirectByRole(user.id);
    }
  }

  private async redirectByRole(userId: string) {
    const user = this.supabaseService.currentUser();
    if (user?.email === 'superadmin@mail.com') {
      this.router.navigate(['/super-admin']);
      return;
    }

    const registry = await this.supabaseService.getUserRegistry();
    const regUser = registry[userId];
    let role = regUser ? regUser.role : null;

    if (!role) {
      const { data } = await this.supabaseService.db
        .from('user_roles')
        .select('role')
        .eq('user_id', userId)
        .maybeSingle();
      role = data?.role;
    }
    
    role = role || (user?.email === 'superadmin@mail.com' ? 'super_admin' : (user?.email === 'admin@mail.com' ? 'admin' : 'teacher'));
    
    if (role === 'super_admin') {
      this.router.navigate(['/super-admin']);
    } else if (role === 'admin') {
      this.router.navigate(['/admin']);
    } else {
      this.router.navigate(['/teacher']);
    }
  }

  async onSaveSetupPassword() {
    if (!this.setupPassword || this.setupPassword.length < 6) {
      this.errorMessage.set('Password must be at least 6 characters.');
      return;
    }

    if (this.setupPassword !== this.confirmSetupPassword) {
      this.errorMessage.set('Passwords do not match. Please re-enter both fields.');
      return;
    }

    this.loading.set(true);
    this.errorMessage.set('');
    try {
      const { error } = await this.supabaseService.auth.updateUser({
        password: this.setupPassword
      });

      if (error) throw error;

      const wasReset = this.isResetMode();
      this.setupWasReset.set(wasReset);
      this.setupSuccess.set(true);

      this.supabaseService.isRecoveryMode.set(false);
      this.isResetMode.set(false);

      setTimeout(async () => {
        await this.supabaseService.auth.signOut();
        this.isPendingSetup.set(false);
        this.setupSuccess.set(false);
        this.setupPassword = '';
        this.confirmSetupPassword = '';
        if (wasReset) {
          this.successMessage.set('Password reset successfully! You can now sign in using your new password.');
        } else {
          this.successMessage.set('Password configured successfully! Access will be granted once the administrator approves your account.');
        }
      }, 3000);
    } catch (err: any) {
      this.errorMessage.set(err.message);
    } finally {
      this.loading.set(false);
    }
  }

  async onSendResetLink() {
    const trimmedEmail = this.email.trim();
    if (!trimmedEmail) {
      this.errorMessage.set('Please enter your email address.');
      return;
    }

    // Basic syntax validation to catch obvious typos client-side
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(trimmedEmail)) {
      this.errorMessage.set('Please enter a valid email address.');
      return;
    }

    this.loading.set(true);
    this.errorMessage.set('');
    this.successMessage.set('');
    try {
      const { error } = await this.supabaseService.auth.resetPasswordForEmail(trimmedEmail, {
        redirectTo: `${window.location.origin}/auth`
      });
      if (error) {
        console.warn('Password reset request error (suppressed to prevent user enumeration):', error.message);
      }
    } catch (err: any) {
      console.warn('Password reset request exception (suppressed to prevent user enumeration):', err?.message || err);
    } finally {
      this.loading.set(false);
      // Security: Always show generic success message to prevent user/email enumeration attacks
      this.successMessage.set('A recovery link has been sent to your email if it is registered in our system. Please check your inbox.');
      this.isForgotPasswordMode.set(false);
    }
  }

  async onSubmit() {
    this.loading.set(true);
    this.errorMessage.set('');
    this.successMessage.set('');

    try {
      const identifier = this.email.trim();
      let signedInUser: any = null;
      let moodleRoleHint: string | null = null;
      let supabaseError: any = null;

      // 1. Try direct Supabase email/password sign-in when input looks like an email
      if (identifier.includes('@')) {
        const { data, error } = await this.supabaseService.auth.signInWithPassword({
          email: identifier,
          password: this.password,
        });
        if (!error && data?.user) {
          signedInUser = data.user;
        } else {
          supabaseError = error;
        }
      }

      // 2. Fallback to Moodle credentials verification (works with Moodle username or email + Moodle password)
      if (!signedInUser) {
        const { data: moodleRes, error: moodleFnErr } = await this.supabaseService.db.functions.invoke('moodle-auth-login', {
          body: { identifier, password: this.password }
        });

        if (!moodleFnErr && moodleRes?.ok && moodleRes?.token_hash) {
          const { data: otpData, error: otpErr } = await this.supabaseService.auth.verifyOtp({
            token_hash: moodleRes.token_hash,
            type: 'magiclink',
          });
          if (otpErr || !otpData?.user) {
            throw new Error(otpErr?.message || 'Unable to complete Moodle sign-in session.');
          }
          signedInUser = otpData.user;
          moodleRoleHint = moodleRes.role || null;
        } else {
          const moodleMsg = moodleRes?.error;
          if (moodleMsg && moodleMsg !== 'Invalid login credentials.') {
            throw new Error(moodleMsg);
          }
          throw new Error(supabaseError?.message || moodleMsg || 'Invalid login credentials.');
        }
      }

      const data = { user: signedInUser };

      // 1. Get status from profiles table (account_status or legacy bio column)
      let approvalStatus: string | null = null;
      try {
        const { data: profData } = await this.supabaseService.db
          .from('profiles')
          .select('account_status, bio')
          .eq('id', data.user.id)
          .maybeSingle();
        if (profData) {
          approvalStatus = profData.account_status === 'suspended' ? 'suspended' : (profData.bio || profData.account_status);
        }
      } catch (dbErr) {
        console.warn('Failed to read status from profiles table:', dbErr);
      }

      // 2. Registry fallback
      const registry = await this.supabaseService.getUserRegistry();
      const regUser = registry[data.user.id];
      if (regUser && !approvalStatus) {
        approvalStatus = regUser.approval_status;
      }

      if (approvalStatus === 'suspended') {
        this.errorMessage.set('Invalid login credentials.');
        await this.supabaseService.auth.signOut();
        return;
      }

      if (approvalStatus === 'pending') {
        this.errorMessage.set('Your account has been verified, but is pending administrator approval. Please wait for an admin to approve your access.');
        await this.supabaseService.auth.signOut();
        return;
      }

      // 3. Resolve role from DB table (or Moodle role hint)
      let role: string | null = moodleRoleHint;
      const userEmail = (data.user.email || identifier).toLowerCase();
      if (userEmail === 'superadmin@mail.com') {
        role = 'super_admin';
      } else if (!role) {
        const { data: roleData } = await this.supabaseService.db
          .from('user_roles')
          .select('role')
          .eq('user_id', data.user.id)
          .maybeSingle();
        role = roleData?.role;
      }

      // 4. Registry fallback for role
      if (!role && regUser) {
        role = regUser.role;
      }

      // 5. Email-based defaults fallback
      if (!role) {
        if (userEmail === 'superadmin@mail.com') {
          role = 'super_admin';
        } else if (userEmail === 'admin@mail.com') {
          role = 'admin';
        } else if (userEmail === 'teacher2@mail.com') {
          role = 'assistant_teacher';
        } else {
          role = 'teacher';
        }
      }
      console.log('Login successful. Detected role:', role);

      let targetRoute = '/teacher';
      if (role === 'super_admin') {
        targetRoute = '/super-admin';
      } else if (role === 'admin') {
        targetRoute = '/admin';
      }

      console.log(`Redirecting to ${targetRoute}...`);
      try {
        const navigated = await this.router.navigate([targetRoute]);
        if (!navigated) {
          window.location.href = targetRoute;
        }
      } catch (navErr) {
        console.warn('Router navigation failed, falling back to full navigation:', navErr);
        window.location.href = targetRoute;
      }
    } catch (error: any) {
      this.errorMessage.set(error.message);
    } finally {
      this.loading.set(false);
    }
  }
}
