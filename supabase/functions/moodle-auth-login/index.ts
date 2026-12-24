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

function jsonResponse(payload: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

interface VerifiedMoodleUser {
  id: number;
  username: string;
  email: string;
  fullname: string;
  department: string;
  moodle_roles: string;
  app_role: 'admin' | 'teacher' | 'assistant_teacher';
}

async function verifyViaPlugin(
  moodleBaseUrl: string,
  wsToken: string,
  identifier: string,
  password: string
): Promise<{ status: 'ok'; user: VerifiedMoodleUser } | { status: 'denied'; error: string } | { status: 'unavailable' }> {
  const endpoint = `${moodleBaseUrl.replace(/\/+$/, '')}/webservice/rest/server.php`;
  const form = new URLSearchParams();
  form.set('wstoken', wsToken);
  form.set('wsfunction', 'local_qbank_sync_verify_credentials');
  form.set('moodlewsrestformat', 'json');
  form.set('identifier', identifier);
  form.set('password', password);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: controller.signal,
    });
    if (!resp.ok) return { status: 'unavailable' };
    const data = await resp.json();
    if (data && typeof data === 'object' && 'exception' in data) {
      const code = String(data.errorcode || '');
      if (code === 'invalidrecord' || String(data.message || '').includes('local_qbank_sync_verify_credentials')) {
        return { status: 'unavailable' };
      }
      return { status: 'denied', error: String(data.message || 'Moodle authentication failed.') };
    }
    if (!data?.authenticated) {
      return { status: 'denied', error: String(data?.error || 'Invalid login credentials.') };
    }
    return {
      status: 'ok',
      user: {
        id: Number(data.id || 0),
        username: String(data.username || '').trim(),
        email: String(data.email || '').trim().toLowerCase(),
        fullname: String(data.fullname || data.username || '').trim(),
        department: String(data.department || '').trim(),
        moodle_roles: String(data.moodle_roles || '').trim(),
        app_role:
          data.app_role === 'admin' || data.app_role === 'assistant_teacher'
            ? data.app_role
            : 'teacher',
      },
    };
  } catch {
    return { status: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

async function verifyViaTokenEndpoint(
  moodleBaseUrl: string,
  wsToken: string,
  identifier: string,
  password: string
): Promise<{ status: 'ok'; user: VerifiedMoodleUser } | { status: 'denied'; error: string }> {
  // 1. Fetch staff list to resolve email -> username and verify staff role
  const wsEndpoint = `${moodleBaseUrl.replace(/\/+$/, '')}/webservice/rest/server.php`;
  const listForm = new URLSearchParams();
  listForm.set('wstoken', wsToken);
  listForm.set('wsfunction', 'local_qbank_sync_list_staff_users');
  listForm.set('moodlewsrestformat', 'json');
  listForm.set('search', identifier);

  let staffMatch: any = null;
  try {
    const resp = await fetch(wsEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: listForm.toString(),
    });
    const list = await resp.json();
    if (Array.isArray(list)) {
      const lower = identifier.toLowerCase();
      staffMatch = list.find(
        (u: any) =>
          String(u.email || '').toLowerCase() === lower ||
          String(u.username || '').toLowerCase() === lower
      );
    }
  } catch {
    // Ignore and fail below
  }

  if (!staffMatch || staffMatch.suspended) {
    return { status: 'denied', error: 'Invalid login credentials.' };
  }

  // 2. Verify password against Moodle /login/token.php
  const tokenEndpoint = `${moodleBaseUrl.replace(/\/+$/, '')}/login/token.php`;
  const services = ['moodle_mobile_app', 'idg_qbank_sync'];
  for (const svc of services) {
    const tokenForm = new URLSearchParams();
    tokenForm.set('username', String(staffMatch.username));
    tokenForm.set('password', password);
    tokenForm.set('service', svc);
    try {
      const tResp = await fetch(tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenForm.toString(),
      });
      const tData = await tResp.json();
      if (tData && typeof tData.token === 'string' && tData.token.length > 0) {
        return {
          status: 'ok',
          user: {
            id: Number(staffMatch.id || 0),
            username: String(staffMatch.username || ''),
            email: String(staffMatch.email || '').toLowerCase(),
            fullname: String(staffMatch.fullname || staffMatch.username || ''),
            department: String(staffMatch.department || ''),
            moodle_roles: String(staffMatch.moodle_roles || ''),
            app_role:
              staffMatch.app_role === 'admin' || staffMatch.app_role === 'assistant_teacher'
                ? staffMatch.app_role
                : 'teacher',
          },
        };
      }
      if (tData?.errorcode === 'invalidlogin') {
        return { status: 'denied', error: 'Invalid login credentials.' };
      }
    } catch {
      // Try next service
    }
  }

  return { status: 'denied', error: 'Invalid login credentials.' };
}

async function findAuthUserByEmail(adminClient: any, email: string): Promise<any | null> {
  let page = 1;
  const perPage = 1000;
  const target = email.toLowerCase();
  while (true) {
    const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const users = data?.users || [];
    const found = users.find((u: any) => (u.email || '').toLowerCase() === target);
    if (found) return found;
    if (users.length < perPage) return null;
    page++;
  }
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
      return jsonResponse({ ok: false, error: 'Moodle sign-in is not configured.' }, 500);
    }

    const body = await req.json().catch(() => ({}));
    const identifier = String(body?.identifier || body?.email || '').trim();
    const password = String(body?.password || '');

    if (!identifier || !password) {
      return jsonResponse({ ok: false, error: 'Please enter your email or Moodle username and password.' }, 400);
    }

    // 1. Verify credentials with Moodle (prefer plugin verify_credentials, fallback to /login/token.php)
    const pluginCheck = await verifyViaPlugin(moodleBaseUrl, moodleWsToken, identifier, password);
    let verifiedUser: VerifiedMoodleUser | null = null;

    if (pluginCheck.status === 'ok') {
      verifiedUser = pluginCheck.user;
    } else if (pluginCheck.status === 'denied') {
      return jsonResponse({ ok: false, error: pluginCheck.error }, 401);
    } else {
      const fallbackCheck = await verifyViaTokenEndpoint(moodleBaseUrl, moodleWsToken, identifier, password);
      if (fallbackCheck.status === 'ok') {
        verifiedUser = fallbackCheck.user;
      } else {
        return jsonResponse({ ok: false, error: fallbackCheck.error }, 401);
      }
    }

    // 2. Provision or update Supabase Auth user + profile + role
    const adminClient = createClient(supabaseUrl, serviceRoleKey);
    let supaUser = await findAuthUserByEmail(adminClient, verifiedUser.email);

    if (!supaUser) {
      const { data: created, error: createErr } = await adminClient.auth.admin.createUser({
        email: verifiedUser.email,
        email_confirm: true,
        user_metadata: {
          full_name: verifiedUser.fullname,
          moodle_user_id: verifiedUser.id,
          moodle_username: verifiedUser.username,
          moodle_synced: true,
        },
      });
      if (createErr || !created?.user) {
        throw new Error(createErr?.message || 'Failed to provision user account.');
      }
      supaUser = created.user;
    }

    // Check if account was explicitly suspended by a Super Admin in Question Bank
    const { data: existingProf } = await adminClient
      .from('profiles')
      .select('full_name, department, account_status, bio')
      .eq('id', supaUser.id)
      .maybeSingle();

    if (existingProf?.account_status === 'suspended' || existingProf?.bio === 'suspended') {
      return jsonResponse({ ok: false, error: 'Invalid login credentials.' }, 403);
    }

    await adminClient.from('profiles').upsert(
      {
        id: supaUser.id,
        email: verifiedUser.email,
        full_name: existingProf?.full_name || verifiedUser.fullname,
        department: existingProf?.department || verifiedUser.department,
        account_status: 'active',
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' }
    );

    const { data: existingRole } = await adminClient
      .from('user_roles')
      .select('role')
      .eq('user_id', supaUser.id)
      .maybeSingle();

    const effectiveRole = existingRole?.role === 'super_admin' ? 'super_admin' : verifiedUser.app_role;
    await adminClient
      .from('user_roles')
      .upsert({ user_id: supaUser.id, role: effectiveRole }, { onConflict: 'user_id' });

    // 3. Issue one-time Supabase magiclink token_hash so client establishes a real Supabase session
    const { data: linkData, error: linkErr } = await adminClient.auth.admin.generateLink({
      type: 'magiclink',
      email: verifiedUser.email,
    });

    if (linkErr || !linkData?.properties?.hashed_token) {
      throw new Error(linkErr?.message || 'Failed to create sign-in session.');
    }

    return jsonResponse({
      ok: true,
      token_hash: linkData.properties.hashed_token,
      email: verifiedUser.email,
      role: effectiveRole,
    });
  } catch (err: any) {
    console.error('[moodle-auth-login] Error:', err);
    return jsonResponse({ ok: false, error: err?.message || 'Moodle sign-in failed.' }, 500);
  }
});
