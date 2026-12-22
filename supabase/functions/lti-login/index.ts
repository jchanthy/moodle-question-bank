import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function randomToken(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const adminClient = createClient(supabaseUrl, serviceRoleKey);

    let params: URLSearchParams;
    if (req.method === 'POST') {
      const text = await req.text();
      params = new URLSearchParams(text);
    } else {
      params = new URL(req.url).searchParams;
    }

    const iss = params.get('iss')?.trim();
    const loginHint = params.get('login_hint')?.trim();
    const targetLinkUri = params.get('target_link_uri')?.trim() || '';
    const ltiMessageHint = params.get('lti_message_hint')?.trim() || '';
    const clientId = params.get('client_id')?.trim() || '';

    if (!iss || !loginHint) {
      return new Response(
        JSON.stringify({ error: 'Missing required LTI OIDC parameters: iss and login_hint' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    let query = adminClient
      .from('lti_platforms')
      .select('*')
      .eq('issuer', iss)
      .eq('is_active', true);

    if (clientId) {
      query = query.eq('client_id', clientId);
    }

    const { data: platform, error: platErr } = await query.limit(1).maybeSingle();
    if (platErr || !platform) {
      return new Response(
        JSON.stringify({ error: `Unregistered LTI platform issuer: ${iss}` }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const state = randomToken(24);
    const nonce = randomToken(24);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    const { error: nonceErr } = await adminClient.from('lti_nonces').insert({
      state,
      nonce,
      platform_id: platform.id,
      target_link_uri: targetLinkUri || null,
      expires_at: expiresAt,
    });

    if (nonceErr) {
      throw new Error(`Failed to persist LTI OIDC state: ${nonceErr.message}`);
    }

    const redirectUri = `${supabaseUrl}/functions/v1/lti-launch`;
    const authUrl = new URL(platform.auth_login_url);
    authUrl.searchParams.set('scope', 'openid');
    authUrl.searchParams.set('response_type', 'id_token');
    authUrl.searchParams.set('response_mode', 'form_post');
    authUrl.searchParams.set('prompt', 'none');
    authUrl.searchParams.set('client_id', platform.client_id);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('login_hint', loginHint);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    if (ltiMessageHint) {
      authUrl.searchParams.set('lti_message_hint', ltiMessageHint);
    }

    return Response.redirect(authUrl.toString(), 302);
  } catch (err: any) {
    console.error('[lti-login] Error:', err);
    return new Response(
      JSON.stringify({ error: err?.message || 'LTI login initiation failed' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
