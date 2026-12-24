import { createClient } from 'npm:@supabase/supabase-js@2';
import { createRemoteJWKSet, jwtVerify } from 'npm:jose@5';

const ROLES_CLAIM = 'https://purl.imsglobal.org/spec/lti/claim/roles';
const CONTEXT_CLAIM = 'https://purl.imsglobal.org/spec/lti/claim/context';
const CUSTOM_CLAIM = 'https://purl.imsglobal.org/spec/lti/claim/custom';
const LAUNCH_PRESENTATION_CLAIM = 'https://purl.imsglobal.org/spec/lti/claim/launch_presentation';

function mapLtiRolesToAppRole(roles: string[]): 'admin' | 'teacher' | 'assistant_teacher' | null {
  const joined = roles.join(' ').toLowerCase();
  if (joined.includes('administrator') || joined.includes('sysadmin')) {
    return 'admin';
  }
  if (joined.includes('teachingassistant')) {
    return 'assistant_teacher';
  }
  if (joined.includes('instructor') || joined.includes('faculty') || joined.includes('contentdeveloper')) {
    return 'teacher';
  }
  return null; // Block students / learners from accessing the Question Bank authoring portal
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const appBaseUrl = (Deno.env.get('APP_BASE_URL') || 'http://localhost:4200').replace(/\/+$/, '');
    const adminClient = createClient(supabaseUrl, serviceRoleKey);

    const bodyText = await req.text();
    const form = new URLSearchParams(bodyText);
    const idToken = form.get('id_token')?.trim();
    const state = form.get('state')?.trim();

    if (!idToken || !state) {
      return new Response('Missing id_token or state in LTI launch', { status: 400 });
    }

    // 1. Validate & atomically consume OIDC state (replay protection)
    const { data: nonceRow, error: nonceErr } = await adminClient
      .from('lti_nonces')
      .select('*, lti_platforms(*)')
      .eq('state', state)
      .is('consumed_at', null)
      .maybeSingle();

    if (nonceErr || !nonceRow || !nonceRow.lti_platforms) {
      return new Response('Invalid or already-consumed LTI state', { status: 403 });
    }

    if (new Date(nonceRow.expires_at).getTime() < Date.now()) {
      return new Response('LTI login state expired. Please relaunch from Moodle.', { status: 403 });
    }

    await adminClient
      .from('lti_nonces')
      .update({ consumed_at: new Date().toISOString() })
      .eq('state', state);

    const platform = nonceRow.lti_platforms;

    // 2. Verify LTI 1.3 JWT signature & claims against Moodle's JWKS
    const jwks = createRemoteJWKSet(new URL(platform.jwks_url));
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer: platform.issuer,
      audience: platform.client_id,
    });

    if (payload['nonce'] !== nonceRow.nonce) {
      return new Response('LTI nonce mismatch', { status: 403 });
    }

    // 3. Map Moodle role & reject learners
    const ltiRoles = Array.isArray(payload[ROLES_CLAIM]) ? (payload[ROLES_CLAIM] as string[]) : [];
    const appRole = mapLtiRolesToAppRole(ltiRoles);
    if (!appRole) {
      return new Response(
        'Access denied: Only Moodle Instructors, Teaching Assistants, or Administrators can open the Question Bank.',
        { status: 403 }
      );
    }

    const email = String(payload['email'] || '').trim().toLowerCase();
    const fullName = String(payload['name'] || payload['given_name'] || email.split('@')[0] || 'Moodle User').trim();
    if (!email) {
      return new Response('Moodle LTI launch did not include user email. Enable "Share launcher\'s email with tool" in Moodle LTI settings.', { status: 400 });
    }

    const contextObj = (payload[CONTEXT_CLAIM] as Record<string, any>) || {};
    const customObj = (payload[CUSTOM_CLAIM] as Record<string, any>) || {};
    const presentationObj = (payload[LAUNCH_PRESENTATION_CLAIM] as Record<string, any>) || {};

    const moodleCourseId = String(customObj['course_id'] || contextObj['id'] || '').trim();
    const moodleCourseTitle = String(contextObj['title'] || contextObj['label'] || '').trim();
    const returnUrl = String(presentationObj['return_url'] || '').trim();

    // 4. Provision or locate matching Supabase Auth user
    const { data: listData } = await adminClient.auth.admin.listUsers({ page: 1, perPage: 1000 });
    let supaUser = listData?.users?.find(u => (u.email || '').toLowerCase() === email);

    if (!supaUser) {
      const { data: created, error: createErr } = await adminClient.auth.admin.createUser({
        email,
        email_confirm: true,
        user_metadata: { full_name: fullName, lti_provisioned: true },
      });
      if (createErr || !created.user) {
        throw new Error(`Failed to provision user for LTI launch: ${createErr?.message}`);
      }
      supaUser = created.user;
    }

    // Ensure profile & role exist (never downgrade an existing super_admin/admin)
    await adminClient.from('profiles').upsert(
      {
        id: supaUser.id,
        email,
        full_name: fullName,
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

    // Keep Moodle role synced on launch, but never downgrade an existing super_admin
    const effectiveRole = existingRole?.role === 'super_admin' ? 'super_admin' : appRole;
    if (!existingRole) {
      await adminClient.from('user_roles').insert({
        user_id: supaUser.id,
        role: effectiveRole,
      });
    } else if (existingRole.role !== effectiveRole) {
      await adminClient
        .from('user_roles')
        .update({ role: effectiveRole })
        .eq('user_id', supaUser.id);
    }

    // 5. Generate one-time Supabase magiclink token_hash for seamless SSO handoff
    const { data: linkData, error: linkErr } = await adminClient.auth.admin.generateLink({
      type: 'magiclink',
      email,
    });

    if (linkErr || !linkData?.properties?.hashed_token) {
      throw new Error(`Failed to generate SSO session link: ${linkErr?.message}`);
    }

    const callbackUrl = new URL(`${appBaseUrl}/lti/callback`);
    callbackUrl.searchParams.set('token_hash', linkData.properties.hashed_token);
    callbackUrl.searchParams.set('role', effectiveRole);
    if (moodleCourseId) callbackUrl.searchParams.set('course_id', moodleCourseId);
    if (moodleCourseTitle) callbackUrl.searchParams.set('course_title', moodleCourseTitle);
    if (returnUrl) callbackUrl.searchParams.set('return_url', returnUrl);

    return Response.redirect(callbackUrl.toString(), 302);
  } catch (err: any) {
    console.error('[lti-launch] Error:', err);
    return new Response(`LTI Launch Failed: ${err?.message || 'Unknown error'}`, { status: 500 });
  }
});
