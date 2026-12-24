import { Injectable, signal } from '@angular/core';
import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import { environment } from '../../environments/environment';
import { Router } from '@angular/router';

export interface CompensationSettings {
  currency: 'USD' | 'KHR' | string;
  currencySymbol: string;
  rateMode?: 'flat' | 'qtype';        // 'flat': single rate per approved question, 'qtype': custom rate per type
  payoutCycle?: 'monthly' | 'biweekly' | 'per_question'; // Payment frequency
  monthlyCutoffDay?: number;          // Day of month (e.g. 25, 30) for cutoff
  showEarningsToTeachers?: boolean;   // false (default): private/admin-only, true: visible to teachers
  creatorBaseRate: number;            // Rate per created & approved question
  reviewerBaseRate: number;           // Rate per completed peer review
  approverBaseRate: number;           // Rate per admin approval
  qtypeRates?: Record<string, number>; // Custom rate overrides per question type
  payoutNotes?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_COMPENSATION_SETTINGS: CompensationSettings = {
  currency: 'USD',
  currencySymbol: '$',
  rateMode: 'flat',
  payoutCycle: 'monthly',
  monthlyCutoffDay: 30,
  showEarningsToTeachers: false,
  creatorBaseRate: 5.00,
  reviewerBaseRate: 1.00,
  approverBaseRate: 0.50,
  qtypeRates: {
    multichoice: 5.00,
    truefalse: 3.00,
    shortanswer: 5.00,
    match: 7.00,
    gapfill: 8.00,
    ddmarker: 10.00,
    essay: 6.00
  },
  payoutNotes: 'Standard monthly question bank payroll rate.'
};

@Injectable({
  providedIn: 'root'
})
export class SupabaseService {
  private supabase: SupabaseClient;

  // State management with Signals
  currentUser = signal<User | null>(null);
  currentUserRole = signal<'teacher' | 'admin' | 'assistant_teacher' | 'super_admin' | 'qa_auditor' | null>(null);
  currentUserProfile = signal<any | null>(null);
  isRecoveryMode = signal(false);
  compensationSettings = signal<CompensationSettings>(DEFAULT_COMPENSATION_SETTINGS);

  get currentUserName(): string {
    const user = this.currentUser();
    if (!user) return 'Guest';
    return user.user_metadata?.['full_name'] || user.email?.split('@')[0] || 'Teacher';
  }

  constructor(private router: Router) {
    this.supabase = createClient(environment.supabaseUrl, environment.supabaseKey);

    // Check URL immediately for recovery link (using robust regex on full href)
    const href = window.location.href;
    const isRecoveryUrl = href.includes('type=recovery') || href.includes('recoveryType=recovery') || /[#?&]type=recovery/.test(href);
    if (isRecoveryUrl) {
      this.isRecoveryMode.set(true);
    }

    // Explicit Session Recovery: extract tokens or PKCE code from the full URL
    // before the Angular Router modifies the path and strips them. This is completely
    // immune to HashLocationStrategy prefixes (e.g. #/auth#access_token=...) and PathLocationStrategy.
    let accessToken: string | null = null;
    let refreshToken: string | null = null;
    let recoveryType: string | null = null;
    let code: string | null = null;

    const tokenMatch = href.match(/[#?&]access_token=([^&]*)/);
    const refreshMatch = href.match(/[#?&]refresh_token=([^&]*)/);
    const typeMatch = href.match(/[#?&]type=([^&]*)/);
    const codeMatch = href.match(/[#?&]code=([^&]*)/);

    if (tokenMatch) accessToken = tokenMatch[1];
    if (refreshMatch) refreshToken = refreshMatch[1];
    if (typeMatch) recoveryType = typeMatch[1];
    if (codeMatch) code = codeMatch[1];

    if (accessToken && refreshToken) {
      console.log('Manually detected recovery session tokens in URL. Setting session explicitly...');
      this.supabase.auth.setSession({
        access_token: accessToken,
        refresh_token: refreshToken
      }).then(({ data, error }) => {
        if (!error && data.session) {
          console.log('Successfully set Supabase recovery session manually.');
          if (recoveryType === 'recovery' || isRecoveryUrl) {
            this.isRecoveryMode.set(true);
          }
          this.currentUser.set(data.session.user);
          this.fetchUserRole(data.session.user.id);
          this.fetchProfile(data.session.user.id);
        } else {
          console.error('Failed to set Supabase recovery session manually:', error);
        }
      });
    } else if (code) {
      console.log('Manually detected authorization code (PKCE) in URL. Exchanging code for session explicitly...');
      this.supabase.auth.exchangeCodeForSession(code).then(({ data, error }) => {
        if (!error && data.session) {
          console.log('Successfully exchanged code for session manually.');
          if (recoveryType === 'recovery' || isRecoveryUrl) {
            this.isRecoveryMode.set(true);
          }
          this.currentUser.set(data.session.user);
          this.fetchUserRole(data.session.user.id);
          this.fetchProfile(data.session.user.id);
        } else {
          console.error('Failed to exchange code for session manually:', error);
        }
      });
    }

    // Initialize auth state normally if not already recovered
    this.supabase.auth.getSession().then(({ data: { session } }) => {
      if (session?.user) {
        this.currentUser.set(session.user);
        this.fetchUserRole(session.user.id);
        this.fetchProfile(session.user.id);
      }
    });

    // Listen for auth changes
    this.supabase.auth.onAuthStateChange((event, session) => {
      const user = session?.user ?? null;
      
      if (event === 'PASSWORD_RECOVERY') {
        this.isRecoveryMode.set(true);
      }
      
      // Update core state immediately (Synchronous)
      this.currentUser.set(user);
      
      if (user) {
        // Run background tasks without blocking
        this.fetchUserRole(user.id);
        this.fetchProfile(user.id);
        this.syncProfile(user);
      } else {
        this.currentUserRole.set(null);
        this.currentUserProfile.set(null);
        
        // Only redirect to /auth if the user explicitly signed out from a protected page.
        // Public pages (/test, /dictionary, /auth) must remain accessible without login.
        const currentPath = typeof window !== 'undefined' ? window.location.pathname : '';
        const currentUrl = this.router.url;
        const isPublic = currentPath.startsWith('/test') || currentPath.startsWith('/present') || 
                         currentPath.startsWith('/dictionary') || 
                         currentPath.startsWith('/auth') ||
                         currentUrl.includes('/test') || currentUrl.includes('/present') || 
                         currentUrl.includes('/dictionary') || 
                         currentUrl.includes('/auth');

        if (!isPublic && event === 'SIGNED_OUT') {
          console.log(`onAuthStateChange: User signed out (event: ${event}). Redirecting to /auth`);
          this.router.navigate(['/auth']);
        }
      }
    });
  }

  private async syncProfile(user: any) {
    try {
      const oauthName =
        user.user_metadata?.['full_name'] ||
        user.user_metadata?.['name'] ||
        user.email?.split('@')[0] ||
        '';
      const oauthAvatar =
        user.user_metadata?.['avatar_url'] ||
        user.user_metadata?.['picture'] ||
        '';

      const { data: existing } = await this.supabase
        .from('profiles')
        .select('id, full_name, avatar_url')
        .eq('id', user.id)
        .maybeSingle();

      if (existing) {
        const patch: Record<string, any> = {
          email: user.email,
          updated_at: new Date().toISOString()
        };
        if (!existing.full_name && oauthName) {
          patch['full_name'] = oauthName;
        }
        if (!existing.avatar_url && oauthAvatar) {
          patch['avatar_url'] = oauthAvatar;
        }
        await this.supabase.from('profiles').update(patch).eq('id', user.id);
      } else {
        await this.supabase
          .from('profiles')
          .upsert({
            id: user.id,
            email: user.email,
            full_name: oauthName,
            avatar_url: oauthAvatar || null,
            updated_at: new Date().toISOString()
          }, { onConflict: 'id' });
      }
    } catch (err) {
      console.error('Profile sync failed silently:', err);
    }
  }

  async signInWithGoogle(redirectPath: string = '/auth') {
    const redirectTo = `${window.location.origin}${redirectPath}`;
    return this.supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo,
        queryParams: {
          prompt: 'select_account'
        }
      }
    });
  }

  async linkGoogleIdentity(redirectPath: string = '/teacher/profile') {
    const redirectTo = `${window.location.origin}${redirectPath}`;
    return this.supabase.auth.linkIdentity({
      provider: 'google',
      options: {
        redirectTo,
        queryParams: {
          prompt: 'select_account'
        }
      }
    });
  }

  async unlinkIdentity(identity: any) {
    return this.supabase.auth.unlinkIdentity(identity);
  }

  async getUserIdentities() {
    return this.supabase.auth.getUserIdentities();
  }

  async sendPasswordResetEmail(email: string) {
    return this.supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/auth`
    });
  }

  async changePassword(newPassword: string, currentPassword?: string): Promise<{ error: Error | null }> {
    const user = this.currentUser();
    if (!user?.email) {
      return { error: new Error('No active user email found.') };
    }

    if (currentPassword !== undefined) {
      const { error: verifyErr } = await this.supabase.auth.signInWithPassword({
        email: user.email,
        password: currentPassword
      });
      if (verifyErr) {
        return { error: new Error('Current password is incorrect.') };
      }
    }

    const { error } = await this.supabase.auth.updateUser({
      password: newPassword
    });
    return { error: error ? new Error(error.message) : null };
  }

  // Master System User Registry (stored in dedicated system_settings table, with read-only legacy fallback)
  async getUserRegistry(): Promise<any> {
    try {
      const meta = await this.getSystemMetadata();
      if (meta && meta.users && Object.keys(meta.users).length > 0) {
        return meta.users;
      }
      return this.getDefaultRegistry();
    } catch (err) {
      console.error('getUserRegistry failed:', err);
      return this.getDefaultRegistry();
    }
  }

  private getDefaultRegistry() {
    return {
      'c86aee06-c2d8-40ab-9919-001441c3efae': {
        id: 'c86aee06-c2d8-40ab-9919-001441c3efae',
        email: 'superadmin@mail.com',
        full_name: 'superadmin',
        role: 'super_admin',
        specialization: [],
        approval_status: 'approved'
      },
      'facb49a1-dffc-4497-bea0-15cc57d9f0f7': {
        id: 'facb49a1-dffc-4497-bea0-15cc57d9f0f7',
        email: 'admin@mail.com',
        full_name: 'admin',
        role: 'admin',
        specialization: [],
        approval_status: 'approved'
      },
      '267b62a8-4752-4fea-bc0f-d0d58123c8a4': {
        id: '267b62a8-4752-4fea-bc0f-d0d58123c8a4',
        email: 'teacher@mail.com',
        full_name: 'teacher',
        role: 'teacher',
        specialization: ['d6317e42-efad-4e5b-bd2f-0530a0cb649d'],
        approval_status: 'approved'
      },
      'ff10039f-bc33-4afe-a85c-baeaa9f4ebd8': {
        id: 'ff10039f-bc33-4afe-a85c-baeaa9f4ebd8',
        email: 'teacher2@mail.com',
        full_name: 'teacher2',
        role: 'assistant_teacher',
        specialization: [],
        approval_status: 'approved'
      },
      '9bc259fa-7947-4281-ba26-5b202c98fed0': {
        id: '9bc259fa-7947-4281-ba26-5b202c98fed0',
        email: 'user1@mail.com',
        full_name: 'user1',
        role: 'teacher',
        specialization: [],
        approval_status: 'approved'
      }
    };
  }

  async saveUserRegistry(users: any): Promise<void> {
    try {
      const config = await this.getSystemMetadata();
      config.users = users;
      await this.saveSystemMetadata(config);
    } catch (err) {
      console.error('saveUserRegistry failed:', err);
    }
  }

  async getSystemMetadata(): Promise<any> {
    try {
      // 1. Primary source: dedicated system_settings table (atomic, safe, RLS-protected)
      const { data: settingRow, error: settingErr } = await this.supabase
        .from('system_settings')
        .select('value')
        .eq('key', 'system_config')
        .maybeSingle();

      if (!settingErr && settingRow?.value) {
        return settingRow.value;
      }

      // 2. Backwards-compatible fallback while SQL migration 20261217 is pending
      const { data: rows, error } = await this.supabase
        .from('questions')
        .select('metadata')
        .eq('name', '__SYSTEM_USER_RECORDS__')
        .order('created_at', { ascending: false })
        .limit(1);

      const data = rows && rows.length > 0 ? rows[0] : null;
      if (data && !error && data.metadata) {
        return data.metadata;
      }
      return { users: this.getDefaultRegistry(), rolePermissions: {}, customPermissions: [] };
    } catch {
      return { users: this.getDefaultRegistry(), rolePermissions: {}, customPermissions: [] };
    }
  }

  async saveSystemMetadata(metadata: any): Promise<void> {
    try {
      // 1. Primary atomic upsert into system_settings (no destructive delete-then-insert!)
      const { error: upsertErr } = await this.supabase
        .from('system_settings')
        .upsert({
          key: 'system_config',
          value: metadata,
          updated_by: this.currentUser()?.id || null,
          updated_at: new Date().toISOString()
        }, { onConflict: 'key' });

      if (!upsertErr) {
        return;
      }

      // Only fall back to legacy storage if system_settings table doesn't exist yet
      const errMsg = (upsertErr.message || '').toLowerCase();
      const missingTable = upsertErr.code === '42P01' || upsertErr.code === 'PGRST205' || errMsg.includes('does not exist') || errMsg.includes('could not find the table');
      if (!missingTable) {
        throw upsertErr;
      }

      // Legacy fallback: update in-place if row exists (avoid delete-then-insert data loss)
      const { data: rows } = await this.supabase
        .from('questions')
        .select('id')
        .eq('name', '__SYSTEM_USER_RECORDS__')
        .order('created_at', { ascending: false })
        .limit(1);

      if (rows && rows.length > 0) {
        const { error: updErr } = await this.supabase
          .from('questions')
          .update({ metadata })
          .eq('id', rows[0].id);
        if (updErr) throw updErr;
      }
    } catch (err) {
      console.error('saveSystemMetadata failed:', err);
      throw err;
    }
  }

  async getCompensationSettings(): Promise<CompensationSettings> {
    try {
      const meta = await this.getSystemMetadata();
      if (meta && meta.compensationSettings) {
        const merged: CompensationSettings = {
          ...DEFAULT_COMPENSATION_SETTINGS,
          ...meta.compensationSettings,
          qtypeRates: {
            ...DEFAULT_COMPENSATION_SETTINGS.qtypeRates,
            ...(meta.compensationSettings.qtypeRates || {})
          }
        };
        this.compensationSettings.set(merged);
        return merged;
      }
    } catch (err) {
      console.warn('Failed to load compensation settings from system metadata:', err);
    }
    this.compensationSettings.set(DEFAULT_COMPENSATION_SETTINGS);
    return DEFAULT_COMPENSATION_SETTINGS;
  }

  async saveCompensationSettings(settings: CompensationSettings): Promise<boolean> {
    try {
      const meta = await this.getSystemMetadata();
      const updatedSettings = {
        ...settings,
        updatedAt: new Date().toISOString(),
        updatedBy: this.currentUser()?.email || 'admin'
      };
      meta.compensationSettings = updatedSettings;
      await this.saveSystemMetadata(meta);
      this.compensationSettings.set(updatedSettings);
      return true;
    } catch (err) {
      console.error('Failed to save compensation settings:', err);
      return false;
    }
  }

  calculateQuestionPayout(qtype: string, isAuthor: boolean, isReviewer: boolean, status: string = 'approved'): number {
    if (status !== 'approved') return 0;
    const s = this.compensationSettings();
    let total = 0;

    if (isAuthor) {
      if (s.rateMode === 'qtype' && s.qtypeRates?.[qtype] !== undefined && s.qtypeRates?.[qtype] !== null && !isNaN(Number(s.qtypeRates[qtype]))) {
        total += Number(s.qtypeRates[qtype]);
      } else {
        total += Number(s.creatorBaseRate || 0);
      }
    }
    if (isReviewer) {
      total += Number(s.reviewerBaseRate || 0);
    }
    return Math.round(total * 100) / 100;
  }

  async batchSettleQuestions(questionIds: string[], settlementPeriod: string, notes?: string): Promise<boolean> {
    if (!questionIds || questionIds.length === 0) return true;
    try {
      const nowIso = new Date().toISOString();
      const currentAdmin = this.currentUserName || 'Admin';

      // Fetch questions to merge metadata safely
      const { data: questions, error: fetchErr } = await this.supabase
        .from('questions')
        .select('id, metadata')
        .in('id', questionIds);

      if (fetchErr) throw fetchErr;

      // Update in parallel chunks
      const updates = (questions || []).map(q => {
        const metadata = {
          ...(q.metadata || {}),
          paid_at: nowIso,
          paid_by: currentAdmin,
          settlement_period: settlementPeriod,
          settlement_notes: notes || 'Monthly payroll settlement batch'
        };
        return this.supabase.from('questions').update({ metadata }).eq('id', q.id);
      });

      await Promise.all(updates);
      return true;
    } catch (err) {
      console.error('Failed to batch settle questions:', err);
      return false;
    }
  }

  formatCurrency(amount: number): string {
    const s = this.compensationSettings();
    const symbol = s.currencySymbol || '$';
    if (s.currency === 'KHR') {
      return `${Math.round(amount).toLocaleString()} ${symbol}`;
    }
    return `${symbol}${amount.toFixed(2)}`;
  }

  private async fetchUserRole(userId: string) {
    try {
      const user = this.currentUser();
      if (!user) return;

      // 1. Primary source of truth: DB `user_roles` table (matches PostgreSQL RLS!)
      const { data: roleRow, error: roleErr } = await this.supabase
        .from('user_roles')
        .select('role')
        .eq('user_id', userId)
        .maybeSingle();

      // 2. Check registry for approval_status ('pending') or super_admin role metadata
      const registry = await this.getUserRegistry();
      const regUser = registry?.[userId];

      if (regUser?.approval_status === 'pending') {
        const baseRole = roleRow?.role || regUser.role || 'teacher';
        this.currentUserRole.set(('pending_' + baseRole) as any);
        return;
      }

      if (roleRow?.role && !roleErr) {
        // Respect super_admin if stored in registry while user_roles is still 'admin'
        if (roleRow.role === 'admin' && regUser?.role === 'super_admin') {
          this.currentUserRole.set('super_admin');
        } else {
          this.currentUserRole.set(roleRow.role as any);
        }
        return;
      }

      if (regUser?.role) {
        this.currentUserRole.set(regUser.role as any);
        return;
      }

      // Least-privilege fallback
      this.currentUserRole.set('teacher');
    } catch (err) {
      console.error('Role fetch failed:', err);
      this.currentUserRole.set('teacher');
    }
  }

  private async fetchProfile(userId: string) {
    try {
      // 1. Load profile from profiles table first
      const { data, error } = await this.supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      const registry = await this.getUserRegistry();
      const regUser = registry[userId];

      let profileData = data;
      if (!profileData && regUser) {
        // Build virtual profile from legacy registry if profile table is empty
        profileData = {
          id: userId,
          email: regUser.email,
          full_name: regUser.full_name,
          specialization: regUser.specialization || [],
          avatar_scale: 1,
          avatar_pos_x: 50,
          avatar_pos_y: 50
        };
      }

      if (profileData) {
        const sanitized = {
          ...profileData,
          specialization: profileData.specialization || regUser?.specialization || [],
          avatar_scale: Number(profileData.avatar_scale ?? 1),
          avatar_pos_x: Number(profileData.avatar_pos_x ?? 50),
          avatar_pos_y: Number(profileData.avatar_pos_y ?? 50)
        };
        this.currentUserProfile.set(sanitized);
      }
    } catch (err) {
      console.error('Profile fetch failed:', err);
    }
  }

  get auth() {
    return this.supabase.auth;
  }

  get db() {
    return this.supabase;
  }

  async syncQuestionTags(questionId: string, tagNames: string[]) {
    if (!questionId) return;
    try {
      const cleanTags = (tagNames || [])
        .map(t => t?.trim()?.toLowerCase())
        .filter(Boolean);

      // 1. Delete all existing relations for this question
      await this.supabase.from('question_tags').delete().eq('question_id', questionId);

      if (cleanTags.length === 0) return;

      const tagIds: string[] = [];

      // 2. Resolve or insert each tag
      for (const name of cleanTags) {
        // Check if exists
        const { data: existing } = await this.supabase
          .from('tags')
          .select('id')
          .eq('name', name)
          .maybeSingle();

        if (existing?.id) {
          tagIds.push(existing.id);
        } else {
          // Insert new tag
          const { data: newTag, error: insertErr } = await this.supabase
            .from('tags')
            .insert({ name })
            .select()
            .single();

          if (!insertErr && newTag?.id) {
            tagIds.push(newTag.id);
          } else {
            console.error(`RLS or DB Error inserting tag "${name}":`, insertErr);
            // If RLS blocked insert, try to query again as fallback
            const { data: fallback } = await this.supabase
              .from('tags')
              .select('id')
              .eq('name', name)
              .maybeSingle();
            if (fallback?.id) tagIds.push(fallback.id);
          }
        }
      }

      // 3. Insert into junction table question_tags
      if (tagIds.length > 0) {
        const relations = tagIds.map(tagId => ({
          question_id: questionId,
          tag_id: tagId
        }));
        await this.supabase.from('question_tags').insert(relations);
      }
    } catch (err) {
      console.error('Error syncing question tags relations:', err);
    }
  }
}
