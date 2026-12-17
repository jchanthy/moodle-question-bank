import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { SupabaseService } from '../services/supabase.service';

async function isAccountSuspended(supabaseService: SupabaseService, userId: string): Promise<boolean> {
  try {
    // Prefer dedicated account_status column (migration 20261217), fallback to legacy bio='suspended'
    const { data: profData, error } = await supabaseService.db
      .from('profiles')
      .select('account_status, bio')
      .eq('id', userId)
      .maybeSingle();

    if (!error && profData) {
      if (profData.account_status === 'suspended' || profData.bio === 'suspended') {
        return true;
      }
    } else {
      // Fallback query if account_status column is not yet migrated
      const { data: legacyProf } = await supabaseService.db
        .from('profiles')
        .select('bio')
        .eq('id', userId)
        .maybeSingle();
      if (legacyProf?.bio === 'suspended') {
        return true;
      }
    }
  } catch (dbErr) {
    console.warn('Guard: Failed to query profile status:', dbErr);
  }

  const registry = await supabaseService.getUserRegistry();
  const regUser = registry?.[userId];
  return !!(regUser && regUser.approval_status === 'suspended');
}

async function resolveUserRole(supabaseService: SupabaseService, userId: string): Promise<string> {
  // 1. Primary source of truth: DB `user_roles` table (matches PostgreSQL RLS)
  const { data: roleData } = await supabaseService.db
    .from('user_roles')
    .select('role')
    .eq('user_id', userId)
    .maybeSingle();

  const registry = await supabaseService.getUserRegistry();
  const regUser = registry?.[userId];

  if (roleData?.role) {
    if (roleData.role === 'admin' && regUser?.role === 'super_admin') {
      return 'super_admin';
    }
    return roleData.role;
  }

  return regUser?.role || 'teacher';
}

export const authGuard: CanActivateFn = async () => {
  const supabaseService = inject(SupabaseService);
  const router = inject(Router);

  const { data: { session } } = await supabaseService.auth.getSession();
  if (!session) {
    router.navigate(['/auth']);
    return false;
  }

  if (!supabaseService.currentUser()) {
    supabaseService.currentUser.set(session.user);
  }

  if (await isAccountSuspended(supabaseService, session.user.id)) {
    await supabaseService.auth.signOut();
    router.navigate(['/auth']);
    return false;
  }

  return true;
};

export const adminGuard: CanActivateFn = async () => {
  const supabaseService = inject(SupabaseService);
  const router = inject(Router);

  const { data: { session } } = await supabaseService.auth.getSession();
  if (!session) {
    router.navigate(['/auth']);
    return false;
  }
  if (!supabaseService.currentUser()) {
    supabaseService.currentUser.set(session.user);
  }

  if (await isAccountSuspended(supabaseService, session.user.id)) {
    await supabaseService.auth.signOut();
    router.navigate(['/auth']);
    return false;
  }

  const role = await resolveUserRole(supabaseService, session.user.id);
  if (role === 'admin' || role === 'super_admin') {
    return true;
  }

  router.navigate(['/teacher']);
  return false;
};

export const superAdminGuard: CanActivateFn = async () => {
  const supabaseService = inject(SupabaseService);
  const router = inject(Router);

  const { data: { session } } = await supabaseService.auth.getSession();
  if (!session) {
    router.navigate(['/auth']);
    return false;
  }
  if (!supabaseService.currentUser()) {
    supabaseService.currentUser.set(session.user);
  }

  if (await isAccountSuspended(supabaseService, session.user.id)) {
    await supabaseService.auth.signOut();
    router.navigate(['/auth']);
    return false;
  }

  const role = await resolveUserRole(supabaseService, session.user.id);
  if (role === 'super_admin') {
    return true;
  }

  router.navigate([role === 'admin' ? '/admin' : '/teacher']);
  return false;
};
