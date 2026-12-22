import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

async function callMoodleWs(
  moodleBaseUrl: string,
  wsToken: string,
  wsFunction: string,
  params: Record<string, string | number>
) {
  const endpoint = `${moodleBaseUrl.replace(/\/+$/, '')}/webservice/rest/server.php`;
  const form = new URLSearchParams();
  form.set('wstoken', wsToken);
  form.set('wsfunction', wsFunction);
  form.set('moodlewsrestformat', 'json');
  for (const [key, val] of Object.entries(params)) {
    form.set(key, String(val));
  }

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });

  if (!resp.ok) {
    throw new Error(`Moodle HTTP ${resp.status}: ${await resp.text()}`);
  }

  const data = await resp.json();
  if (data && typeof data === 'object' && 'exception' in data) {
    throw new Error(`Moodle error (${data.errorcode || data.exception}): ${data.message || 'Unknown Moodle error'}`);
  }
  return data;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const moodleBaseUrl = Deno.env.get('MOODLE_BASE_URL')?.trim();
    const moodleWsToken = Deno.env.get('MOODLE_WS_TOKEN')?.trim();

    if (!moodleBaseUrl || !moodleWsToken) {
      return new Response(
        JSON.stringify({
          error: 'Moodle integration is not configured yet. Set MOODLE_BASE_URL and MOODLE_WS_TOKEN in Supabase Edge Function secrets.',
        }),
        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 1. Authenticate caller via Supabase JWT
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Missing Authorization header' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const user = userData.user;
    const adminClient = createClient(supabaseUrl, serviceRoleKey);

    // Check role & active account
    const { data: roleRow } = await adminClient
      .from('user_roles')
      .select('role')
      .eq('user_id', user.id)
      .maybeSingle();
    const role = roleRow?.role || 'teacher';

    const body = await req.json();
    const action = String(body?.action || '');

    // 2. Dispatch Moodle 5.0+ local_qbank_sync actions
    if (action === 'list_courses') {
      const search = String(body?.search || '').trim();
      const courses = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_list_courses', { search });
      return new Response(JSON.stringify({ ok: true, courses }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (action === 'list_qbanks') {
      const courseid = Number(body?.courseid);
      if (!Number.isInteger(courseid) || courseid <= 0) {
        return new Response(JSON.stringify({ error: 'Valid Moodle courseid is required.' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const qbanks = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_list_qbanks', { courseid });
      return new Response(JSON.stringify({ ok: true, qbanks }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (action === 'list_categories') {
      const cmid = Number(body?.cmid);
      if (!Number.isInteger(cmid) || cmid <= 0) {
        return new Response(JSON.stringify({ error: 'Valid Moodle mod_qbank cmid is required.' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const categories = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_list_categories', { cmid });
      return new Response(JSON.stringify({ ok: true, categories }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (action === 'push_xml') {
      const courseid = Number(body?.courseid) || 0;
      const cmid = Number(body?.cmid);
      const categoryid = Number(body?.categoryid) || 0;
      const xml = String(body?.xml || '');
      const questionIds: string[] = Array.isArray(body?.questionIds) ? body.questionIds : [];
      const localCategoryId: string | null = body?.localCategoryId || null;

      if (!Number.isInteger(cmid) || cmid <= 0 || !xml.trim()) {
        return new Response(JSON.stringify({ error: 'cmid and non-empty xml are required.' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // Enforce QA gate: only Approved (Ready) questions can be pushed to Moodle
      if (questionIds.length > 0) {
        const { data: qs, error: qErr } = await adminClient
          .from('questions')
          .select('id, status')
          .in('id', questionIds);
        if (qErr) throw qErr;
        const nonReady = (qs || []).filter(q => q.status !== 'approved');
        if (nonReady.length > 0) {
          return new Response(
            JSON.stringify({
              error: `Blocked: ${nonReady.length} question(s) are not Approved (Ready). Only Approved questions can be pushed to Moodle.`,
            }),
            { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      }

      try {
        const res = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_import_xml', {
          cmid,
          categoryid,
          xml,
        });

        await adminClient.from('moodle_sync_logs').insert({
          user_id: user.id,
          user_email: user.email,
          direction: 'push',
          moodle_course_id: courseid,
          moodle_cmid: cmid,
          moodle_category_id: Number(res?.categoryid || categoryid),
          moodle_category_name: res?.categoryname || null,
          local_category_id: localCategoryId,
          question_count: Number(res?.importedcount || questionIds.length || 0),
          status: 'success',
        });

        return new Response(JSON.stringify({ ok: true, result: res }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      } catch (pushErr: any) {
        await adminClient.from('moodle_sync_logs').insert({
          user_id: user.id,
          user_email: user.email,
          direction: 'push',
          moodle_course_id: courseid,
          moodle_cmid: cmid,
          moodle_category_id: categoryid,
          local_category_id: localCategoryId,
          question_count: questionIds.length,
          status: 'error',
          error_message: pushErr?.message || 'Push failed',
        });
        throw pushErr;
      }
    }

    if (action === 'pull_xml') {
      if (!['admin', 'super_admin', 'teacher'].includes(role)) {
        return new Response(JSON.stringify({ error: 'Only Teachers and Admins can pull questions from Moodle.' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const courseid = Number(body?.courseid) || 0;
      const cmid = Number(body?.cmid);
      const categoryid = Number(body?.categoryid);
      if (!Number.isInteger(cmid) || cmid <= 0 || !Number.isInteger(categoryid) || categoryid <= 0) {
        return new Response(JSON.stringify({ error: 'Valid cmid and categoryid are required to pull XML.' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const res = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_export_xml', {
        cmid,
        categoryid,
      });

      await adminClient.from('moodle_sync_logs').insert({
        user_id: user.id,
        user_email: user.email,
        direction: 'pull',
        moodle_course_id: courseid,
        moodle_cmid: cmid,
        moodle_category_id: categoryid,
        moodle_category_name: res?.categoryname || null,
        question_count: Number(res?.questioncount || 0),
        status: 'success',
      });

      return new Response(JSON.stringify({ ok: true, result: res }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: `Unsupported action: ${action}` }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err: any) {
    console.error('[moodle-qbank-sync] Error:', err);
    return new Response(JSON.stringify({ error: err?.message || 'Moodle sync failed' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
