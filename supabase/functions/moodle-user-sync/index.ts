import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function cleanEnv(val: string | undefined): string {
  const trimmed = (val || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function scrubSecrets(text: string, token: string): string {
  if (!text) return '';
  let safe = String(text);
  if (token && token.length >= 6) {
    safe = safe.split(token).join('[REDACTED]');
  }
  safe = safe.replace(/wstoken=[^&\s]+/gi, 'wstoken=[REDACTED]');
  return safe;
}

function jsonResponse(payload: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

interface MoodleStaffUser {
  id: number;
  username: string;
  email: string;
  fullname: string;
  department: string;
  moodle_roles: string;
  app_role: 'admin' | 'teacher' | 'assistant_teacher';
  suspended: boolean;
}

async function fetchMoodleStaffUsers(
  moodleBaseUrl: string,
  wsToken: string,
  search = ''
): Promise<MoodleStaffUser[]> {
  const endpoint = `${moodleBaseUrl.replace(/\/+$/, '')}/webservice/rest/server.php`;
  const form = new URLSearchParams();
  form.set('wstoken', wsToken);
  form.set('wsfunction', 'local_qbank_sync_list_staff_users');
  form.set('moodlewsrestformat', 'json');
  if (search.trim()) {
    form.set('search', search.trim());
  }

  let resp: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (err: any) {
    throw new Error(
      scrubSecrets(`Could not reach Moodle at ${moodleBaseUrl}: ${err?.message || err}`, wsToken)
    );
  }

  if (!resp.ok) {
    throw new Error(`Moodle returned HTTP ${resp.status}.`);
  }

  const data = await resp.json();
  if (data && typeof data === 'object' && 'exception' in data) {
    const errCode = String(data.errorcode || data.exception || '');
    const msg = scrubSecrets(String(data.message || 'Moodle Web Service error'), wsToken);
    if (errCode === 'invalidrecord' || msg.includes('local_qbank_sync_list_staff_users')) {
      throw new Error(
        'Moodle plugin needs an update: install local_qbank_sync v1.1.0+ and ensure local_qbank_sync_list_staff_users is enabled in the IDG Question Bank Sync web service.'
      );
    }
    throw new Error(`Moodle error (${errCode}): ${msg}`);
  }

  if (!Array.isArray(data)) {
    return [];
  }

  return data
    .map((u: any) => ({
      id: Number(u.id || 0),
      username: String(u.username || '').trim(),
      email: String(u.email || '').trim().toLowerCase(),
      fullname: String(u.fullname || u.username || '').trim(),
      department: String(u.department || '').trim(),
      moodle_roles: String(u.moodle_roles || '').trim(),
      app_role:
        u.app_role === 'admin' || u.app_role === 'assistant_teacher'
          ? u.app_role
          : 'teacher',
      suspended: Boolean(u.suspended),
    }))
    .filter((u: MoodleStaffUser) => !!u.email);
}

async function listAllAuthUsersByEmail(adminClient: any): Promise<Map<string, any>> {
  const byEmail = new Map<string, any>();
  let page = 1;
  const perPage = 1000;
  while (true) {
    const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const batch = data?.users || [];
    for (const u of batch) {
      if (u.email) {
        byEmail.set(u.email.toLowerCase(), u);
      }
    }
    if (batch.length < perPage) break;
    page++;
  }
  return byEmail;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const moodleBaseUrl = cleanEnv(Deno.env.get('MOODLE_BASE_URL'));
    const moodleWsToken = cleanEnv(Deno.env.get('MOODLE_WS_TOKEN'));

    if (!moodleBaseUrl || !moodleWsToken) {
      return jsonResponse(
        {
          ok: false,
          error:
            'Moodle connection is not configured. Set MOODLE_BASE_URL and MOODLE_WS_TOKEN in Supabase Edge Function secrets.',
        },
        500
      );
    }

    // 1. Authenticate caller and verify super_admin / admin role
    const authHeader = req.headers.get('Authorization') || '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!jwt) {
      return jsonResponse({ ok: false, error: 'Missing Authorization header.' }, 401);
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey);
    const { data: userRes, error: userErr } = await adminClient.auth.getUser(jwt);
    if (userErr || !userRes?.user) {
      return jsonResponse({ ok: false, error: 'Invalid or expired session.' }, 401);
    }

    const callerId = userRes.user.id;
    const { data: callerRoleRow } = await adminClient
      .from('user_roles')
      .select('role')
      .eq('user_id', callerId)
      .maybeSingle();

    const callerRole = callerRoleRow?.role || '';
    if (callerRole !== 'super_admin' && callerRole !== 'admin') {
      return jsonResponse(
        { ok: false, error: 'Only Super Admins or Admins can sync users from Moodle.' },
        403
      );
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || 'preview');
    const search = String(body?.search || '');

    // 2. Fetch Moodle staff users
    const moodleUsers = await fetchMoodleStaffUsers(moodleBaseUrl, moodleWsToken, search);

    // 3. Load current Supabase profiles + roles
    const [{ data: profiles }, { data: roles }] = await Promise.all([
      adminClient.from('profiles').select('id, email, full_name, department, account_status'),
      adminClient.from('user_roles').select('user_id, role'),
    ]);

    const roleByUserId = new Map<string, string>();
    for (const r of roles || []) {
      roleByUserId.set(r.user_id, r.role);
    }

    const profileByEmail = new Map<string, any>();
    for (const p of profiles || []) {
      if (p.email) {
        profileByEmail.set(p.email.toLowerCase(), p);
      }
    }

    // ==================== PREVIEW ====================
    if (action === 'preview') {
      const previewUsers = moodleUsers.map((mu) => {
        const existing = profileByEmail.get(mu.email);
        const existingRole = existing ? (roleByUserId.get(existing.id) || 'teacher') : null;
        const isProtectedSuperAdmin = existingRole === 'super_admin';

        let syncStatus: 'new' | 'update' | 'synced' = 'new';
        if (existing) {
          const existingSuspended = existing.account_status === 'suspended';
          const roleDiffers = !isProtectedSuperAdmin && existingRole !== mu.app_role;
          const statusDiffers = !isProtectedSuperAdmin && existingSuspended !== mu.suspended;
          syncStatus = roleDiffers || statusDiffers ? 'update' : 'synced';
        }

        return {
          ...mu,
          existing_user_id: existing?.id || null,
          existing_role: existingRole,
          is_protected_super_admin: isProtectedSuperAdmin,
          sync_status: syncStatus,
        };
      });

      return jsonResponse({
        ok: true,
        moodle_url: moodleBaseUrl,
        users: previewUsers,
      });
    }

    // ==================== SYNC ====================
    if (action === 'sync') {
      const selectedEmails: Set<string> | null = Array.isArray(body?.emails)
        ? new Set(body.emails.map((e: string) => String(e).trim().toLowerCase()).filter(Boolean))
        : null;
      const updateExistingRoles = body?.update_existing_roles !== false;

      const targetUsers = selectedEmails
        ? moodleUsers.filter((u) => selectedEmails.has(u.email))
        : moodleUsers;

      const authByEmail = await listAllAuthUsersByEmail(adminClient);

      // Load system_settings metadata so Super Admin registry stays consistent
      const { data: settingRow } = await adminClient
        .from('system_settings')
        .select('value')
        .eq('key', 'system_config')
        .maybeSingle();

      const systemConfig: any = settingRow?.value || { users: {}, rolePermissions: {}, customPermissions: [] };
      if (!systemConfig.users) systemConfig.users = {};

      let created = 0;
      let updated = 0;
      let unchanged = 0;
      const errors: { email: string; error: string }[] = [];

      for (const mu of targetUsers) {
        try {
          let authUser = authByEmail.get(mu.email);
          let isNewUser = false;

          if (!authUser) {
            const { data: createdRes, error: createErr } = await adminClient.auth.admin.createUser({
              email: mu.email,
              email_confirm: true,
              user_metadata: {
                full_name: mu.fullname,
                moodle_user_id: mu.id,
                moodle_username: mu.username,
                moodle_synced: true,
              },
            });
            if (createErr || !createdRes?.user) {
              throw new Error(createErr?.message || 'Failed to create auth user');
            }
            authUser = createdRes.user;
            authByEmail.set(mu.email, authUser);
            isNewUser = true;
          }

          const uid = authUser.id;
          const existingProfile = profileByEmail.get(mu.email);
          const existingRole = roleByUserId.get(uid) || null;
          const isSuperAdmin = existingRole === 'super_admin';

          const nextRole = isSuperAdmin
            ? 'super_admin'
            : (isNewUser || !existingRole || updateExistingRoles ? mu.app_role : existingRole);

          const nextAccountStatus = isSuperAdmin
            ? 'active'
            : (mu.suspended ? 'suspended' : 'active');

          const nextDept = mu.department || existingProfile?.department || '';

          // Upsert profile
          const { error: profErr } = await adminClient.from('profiles').upsert(
            {
              id: uid,
              email: mu.email,
              full_name: existingProfile?.full_name || mu.fullname,
              department: nextDept,
              account_status: nextAccountStatus,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'id' }
          );
          if (profErr) throw profErr;

          // Upsert user_roles
          const { error: roleErr } = await adminClient
            .from('user_roles')
            .upsert({ user_id: uid, role: nextRole }, { onConflict: 'user_id' });
          if (roleErr) throw roleErr;

          // Update system_config registry
          const prevReg = systemConfig.users[uid] || {};
          systemConfig.users[uid] = {
            id: uid,
            email: mu.email,
            full_name: existingProfile?.full_name || mu.fullname,
            role: nextRole,
            specialization: Array.isArray(prevReg.specialization) ? prevReg.specialization : [],
            permissions: Array.isArray(prevReg.permissions) ? prevReg.permissions : [],
            approval_status: nextAccountStatus === 'suspended' ? 'suspended' : 'approved',
          };

          if (isNewUser) {
            created++;
          } else if (existingRole !== nextRole || (existingProfile?.account_status || 'active') !== nextAccountStatus) {
            updated++;
          } else {
            unchanged++;
          }
        } catch (uErr: any) {
          errors.push({ email: mu.email, error: uErr?.message || 'Sync error' });
        }
      }

      // Persist updated system_config atomically
      await adminClient.from('system_settings').upsert(
        {
          key: 'system_config',
          value: systemConfig,
          updated_by: callerId,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'key' }
      );

      return jsonResponse({
        ok: true,
        summary: {
          total: targetUsers.length,
          created,
          updated,
          unchanged,
          error_count: errors.length,
        },
        errors,
      });
    }

    return jsonResponse({ ok: false, error: `Unknown action: ${action}` }, 400);
  } catch (err: any) {
    console.error('[moodle-user-sync] Error:', err);
    return jsonResponse({ ok: false, error: err?.message || 'Unexpected error' }, 500);
  }
});
