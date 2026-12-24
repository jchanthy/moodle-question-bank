import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterModule, Router } from '@angular/router';
import { SupabaseService } from '../services/supabase.service';
import { NotificationService } from '../services/notification.service';
import { ButtonModule } from 'primeng/button';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { DialogModule } from 'primeng/dialog';
import { SliderModule } from 'primeng/slider';

@Component({
  selector: 'app-teacher-profile',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterModule,
    ButtonModule,
    ToastModule,
    DialogModule,
    SliderModule
  ],
  providers: [MessageService],
  templateUrl: './teacher-profile.html',
  styleUrl: './teacher-profile.css'
})
export class TeacherProfileComponent implements OnInit {
  notificationService = inject(NotificationService);
  loading = signal(true);
  saving = signal(false);
  showHeaderMenu = signal(false);
  showProfileMenu = signal(false);
  private savedSnapshot = '';

  // Profile Data
  profile = {
    full_name: '',
    bio: '',
    department: '',
    specialization: [] as string[],
    phone: '',
    is_public: true,
    avatar_url: '',
    avatar_scale: 1,
    avatar_pos_x: 50,
    avatar_pos_y: 50
  };

  isAdjusting = signal(false);

  // Sign-in & Security state (Google OAuth linking & Password management)
  identities = signal<any[]>([]);
  identitiesLoading = signal(false);
  googleLinking = signal(false);
  googleUnlinking = signal(false);

  currentPassword = '';
  newPassword = '';
  confirmNewPassword = '';
  showCurrentPassword = signal(false);
  showNewPassword = signal(false);
  showConfirmPassword = signal(false);
  passwordSaving = signal(false);
  passwordError = signal('');
  passwordSuccess = signal('');

  resetEmailSending = signal(false);
  resetEmailSent = signal(false);

  specializationOptions: { label: string; value: string }[] = [];

  constructor(
    public supabase: SupabaseService,
    private messageService: MessageService,
    private router: Router
  ) {}

  private takeSnapshot(): string {
    return JSON.stringify({
      full_name: (this.profile.full_name || '').trim(),
      bio: (this.profile.bio || '').trim(),
      department: (this.profile.department || '').trim(),
      specialization: [...(this.profile.specialization || [])].sort(),
      phone: (this.profile.phone || '').trim(),
      is_public: !!this.profile.is_public,
      avatar_url: this.profile.avatar_url || '',
      avatar_scale: Number(this.profile.avatar_scale) || 1,
      avatar_pos_x: Number(this.profile.avatar_pos_x ?? 50),
      avatar_pos_y: Number(this.profile.avatar_pos_y ?? 50),
    });
  }

  hasUnsavedChanges(): boolean {
    return this.savedSnapshot !== '' && this.takeSnapshot() !== this.savedSnapshot;
  }

  isSubjectSelected(id: string): boolean {
    return (this.profile.specialization || []).includes(id);
  }

  toggleSubject(id: string) {
    const cur = [...(this.profile.specialization || [])];
    const idx = cur.indexOf(id);
    if (idx >= 0) cur.splice(idx, 1);
    else cur.push(id);
    this.profile.specialization = cur;
  }

  get profileInitial(): string {
    const n = (this.profile.full_name || this.supabase.currentUserName || '?').trim();
    return n ? n.substring(0, 1).toUpperCase() : '?';
  }

  get isAdminUser(): boolean {
    const r = this.supabase.currentUserRole();
    return r === 'admin' || r === 'super_admin';
  }

  get googleIdentity(): any | null {
    return this.identities().find(i => i.provider === 'google') || null;
  }

  get hasEmailPasswordIdentity(): boolean {
    const list = this.identities();
    if (list.length === 0) return true;
    return list.some(i => i.provider === 'email');
  }

  get canUnlinkGoogle(): boolean {
    return !!this.googleIdentity && this.identities().length > 1;
  }

  get linkedGoogleEmail(): string {
    const g = this.googleIdentity;
    return g?.identity_data?.['email'] || this.supabase.currentUser()?.email || '';
  }

  async ngOnInit() {
    this.loading.set(true);
    this.parseUrlLinkFeedback();
    try {
      await Promise.all([
        this.loadRootCategories(),
        this.loadProfile(),
        this.loadIdentities(),
        this.supabase.getCompensationSettings()
      ]);
    } catch (e: any) {
      console.error('Error initializing profile settings:', e);
    } finally {
      this.loading.set(false);
    }
  }

  private parseUrlLinkFeedback() {
    if (typeof window === 'undefined') return;
    const searchParams = new URLSearchParams(window.location.search);
    const hashRaw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
    const hashParams = new URLSearchParams(hashRaw.includes('?') ? hashRaw.split('?')[1] : hashRaw);

    const errDesc = searchParams.get('error_description') || hashParams.get('error_description');
    const errCode = searchParams.get('error') || hashParams.get('error');
    if (errDesc || errCode) {
      const msg = decodeURIComponent((errDesc || errCode || '').replace(/\+/g, ' '));
      this.showToast('Google link failed', msg, 'error');
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }

  async loadIdentities() {
    this.identitiesLoading.set(true);
    try {
      const { data, error } = await this.supabase.getUserIdentities();
      if (!error && data?.identities) {
        this.identities.set(data.identities);
      } else {
        const user = this.supabase.currentUser();
        this.identities.set(user?.identities || []);
      }
    } catch (err) {
      console.warn('Could not load user identities:', err);
      const user = this.supabase.currentUser();
      this.identities.set(user?.identities || []);
    } finally {
      this.identitiesLoading.set(false);
    }
  }

  async onLinkGoogle() {
    this.googleLinking.set(true);
    try {
      const { error } = await this.supabase.linkGoogleIdentity('/teacher/profile');
      if (error) {
        this.showToast('Could not connect Google', error.message, 'error');
        this.googleLinking.set(false);
      }
    } catch (err: any) {
      this.showToast('Could not connect Google', err?.message || 'Unexpected error.', 'error');
      this.googleLinking.set(false);
    }
  }

  async onUnlinkGoogle() {
    const identity = this.googleIdentity;
    if (!identity) return;
    if (!this.canUnlinkGoogle) {
      this.showToast(
        'Cannot disconnect Google',
        'Set a password first so you have another way to sign in.',
        'info'
      );
      return;
    }

    this.googleUnlinking.set(true);
    try {
      const { error } = await this.supabase.unlinkIdentity(identity);
      if (error) throw error;
      await this.loadIdentities();
      this.showToast('Google disconnected', 'Your Google account has been unlinked.', 'success');
    } catch (err: any) {
      this.showToast('Disconnect failed', err?.message || 'Could not unlink Google account.', 'error');
    } finally {
      this.googleUnlinking.set(false);
    }
  }

  async onChangePassword() {
    this.passwordError.set('');
    this.passwordSuccess.set('');

    if (this.hasEmailPasswordIdentity && !this.currentPassword) {
      this.passwordError.set('Please enter your current password.');
      return;
    }

    if (!this.newPassword || this.newPassword.length < 6) {
      this.passwordError.set('New password must be at least 6 characters.');
      return;
    }

    if (this.newPassword !== this.confirmNewPassword) {
      this.passwordError.set('New password and confirmation do not match.');
      return;
    }

    if (this.hasEmailPasswordIdentity && this.currentPassword === this.newPassword) {
      this.passwordError.set('New password must be different from your current password.');
      return;
    }

    this.passwordSaving.set(true);
    try {
      const { error } = await this.supabase.changePassword(
        this.newPassword,
        this.hasEmailPasswordIdentity ? this.currentPassword : undefined
      );
      if (error) {
        this.passwordError.set(error.message);
        return;
      }

      const wasSettingFirst = !this.hasEmailPasswordIdentity;
      this.currentPassword = '';
      this.newPassword = '';
      this.confirmNewPassword = '';
      this.showCurrentPassword.set(false);
      this.showNewPassword.set(false);
      this.showConfirmPassword.set(false);

      await this.loadIdentities();
      const msg = wasSettingFirst
        ? 'Password set successfully. You can now sign in with your email and password.'
        : 'Password updated successfully.';
      this.passwordSuccess.set(msg);
      this.showToast('Password updated', msg, 'success');
    } catch (err: any) {
      this.passwordError.set(err?.message || 'Failed to update password.');
    } finally {
      this.passwordSaving.set(false);
    }
  }

  async onSendPasswordResetEmail() {
    const email = this.supabase.currentUser()?.email;
    if (!email) {
      this.showToast('Error', 'No email address associated with this account.', 'error');
      return;
    }

    this.resetEmailSending.set(true);
    this.resetEmailSent.set(false);
    try {
      const { error } = await this.supabase.sendPasswordResetEmail(email);
      if (error) throw error;
      this.resetEmailSent.set(true);
      this.showToast(
        'Reset link sent',
        `A password reset link has been sent to ${email}.`,
        'success'
      );
    } catch (err: any) {
      this.showToast('Reset failed', err?.message || 'Could not send password reset email.', 'error');
    } finally {
      this.resetEmailSending.set(false);
    }
  }

  async loadRootCategories() {
    try {
      const { data, error } = await this.supabase.db
        .from('question_categories')
        .select('id, name')
        .is('parent_id', null)
        .order('name', { ascending: true });

      if (error) throw error;
      if (data) {
        this.specializationOptions = data.map(c => ({
          label: c.name,
          value: c.id
        }));
      }
    } catch (error: any) {
      console.error('Error loading subjects/categories:', error.message);
    }
  }

  async loadProfile() {
    const user = this.supabase.currentUser();
    if (!user) {
      this.router.navigate(['/auth']);
      return;
    }

    try {
      const { data, error } = await this.supabase.db
        .from('profiles')
        .select('*')
        .eq('id', user.id)
        .single();

      if (error && error.code !== 'PGRST116') throw error;

      if (data) {
        this.profile = {
          ...this.profile,
          ...data,
          full_name: data.full_name || '',
          bio: data.bio || '',
          department: data.department || '',
          specialization: data.specialization || [],
          phone: data.phone || '',
          is_public: data.is_public ?? true,
          avatar_url: data.avatar_url || '',
          avatar_scale: Number(data.avatar_scale) || 1,
          avatar_pos_x: Number(data.avatar_pos_x ?? 50),
          avatar_pos_y: Number(data.avatar_pos_y ?? 50)
        };
      }
      this.savedSnapshot = this.takeSnapshot();
    } catch (error: any) {
      this.showToast('Error loading profile', error.message, 'error');
    }
  }

  async saveProfile() {
    const user = this.supabase.currentUser();
    if (!user) return;

    this.saving.set(true);
    try {
      // 1. Update Profile in DB
      const { error: dbError } = await this.supabase.db
        .from('profiles')
        .upsert({
          id: user.id,
          ...this.profile,
          updated_at: new Date().toISOString()
        });

      if (dbError) throw dbError;

      // Ensure numbers for metadata
      const metaScale = Number(this.profile.avatar_scale) || 1;
      const posX = Number(this.profile.avatar_pos_x ?? 50);
      const posY = Number(this.profile.avatar_pos_y ?? 50);

      // 2. Sync with Supabase Auth Metadata
      const { error: authError } = await this.supabase.auth.updateUser({
        data: { 
          full_name: this.profile.full_name,
          avatar_url: this.profile.avatar_url,
          avatar_scale: metaScale,
          avatar_pos_x: posX,
          avatar_pos_y: posY
        }
      });

      if (authError) throw authError;

      this.savedSnapshot = this.takeSnapshot();
      this.showToast('Success', 'Profile updated successfully!', 'success');
    } catch (error: any) {
      this.showToast('Save failed', error.message, 'error');
    } finally {
      this.saving.set(false);
    }
  }

  private showToast(summary: string, detail: string, severity: 'success' | 'error' | 'info') {
    this.messageService.add({ severity, summary, detail, life: 3000 });
  }

  async onFileSelected(event: any) {
    const file = event.target.files[0];
    if (file) {
      await this.uploadAvatar(file);
    }
  }

  async uploadAvatar(file: File) {
    const user = this.supabase.currentUser();
    if (!user) return;

    this.saving.set(true);
    try {
      const fileExt = file.name.split('.').pop();
      const filePath = `${user.id}/${Math.random()}.${fileExt}`;

      // 1. Upload to Supabase Storage
      const { error: uploadError } = await this.supabase.db.storage
        .from('avatars')
        .upload(filePath, file, { upsert: true });

      if (uploadError) throw uploadError;

      // 2. Get Public URL
      const { data: { publicUrl } } = this.supabase.db.storage
        .from('avatars')
        .getPublicUrl(filePath);

      // 3. Update local state
      this.profile.avatar_url = publicUrl;

      // 4. Save to DB and Auth immediately
      await this.saveProfile();
    } catch (error: any) {
      this.showToast('Upload failed', error.message, 'error');
    } finally {
      this.saving.set(false);
    }
  }

  async signOut() {
    await this.supabase.auth.signOut();
    this.router.navigate(['/auth']);
  }
}
