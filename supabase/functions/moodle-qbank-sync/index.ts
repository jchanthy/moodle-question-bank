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

class MoodleWsError extends Error {
  code: string;
  httpStatus: number;
  details: string;

  constructor(code: string, message: string, details: string, httpStatus = 502) {
    super(message);
    this.code = code;
    this.details = details;
    this.httpStatus = httpStatus;
  }
}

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
  } catch (netErr: any) {
    const detail = scrubSecrets(
      `Network error calling ${wsFunction} at ${moodleBaseUrl}: ${netErr?.message || netErr}`,
      wsToken
    );
    throw new MoodleWsError('MOODLE_UNREACHABLE', 'Could not connect to Moodle.', detail, 502);
  }

  if (!resp.ok) {
    const bodyText = scrubSecrets((await resp.text()).slice(0, 400), wsToken);
    throw new MoodleWsError(
      'MOODLE_UNREACHABLE',
      `Moodle returned HTTP ${resp.status}.`,
      `HTTP ${resp.status} calling ${wsFunction}: ${bodyText}`,
      502
    );
  }

  let data: any;
  try {
    data = await resp.json();
  } catch (parseErr: any) {
    throw new MoodleWsError(
      'MOODLE_ERROR',
      'Moodle returned an unexpected response.',
      `Invalid JSON from ${wsFunction}: ${parseErr?.message || parseErr}`,
      502
    );
  }

  if (data && typeof data === 'object' && 'exception' in data) {
    const errCode = String(data.errorcode || data.exception || 'moodle_exception');
    const errMsg = scrubSecrets(String(data.message || 'Unknown Moodle error'), wsToken);
    throw new MoodleWsError(
      'MOODLE_ERROR',
      errMsg,
      `Moodle ${wsFunction} failed (${errCode}): ${errMsg}`,
      502
    );
  }

  return data;
}

function parseCourseTarget(
  input: string,
  moodleBaseUrl: string
): { courseid?: number; cmid?: number; categoryid?: number } | null {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;

  // Plain integer course ID
  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    return id > 0 ? { courseid: id } : null;
  }

  // Must be a valid URL on our configured Moodle host
  let parsed: URL;
  let allowed: URL;
  try {
    parsed = new URL(trimmed);
    allowed = new URL(moodleBaseUrl);
  } catch {
    return null;
  }

  if (parsed.origin.toLowerCase() !== allowed.origin.toLowerCase()) {
    return null;
  }

  const courseid = Number(parsed.searchParams.get('courseid') || (parsed.pathname.includes('/course/') ? parsed.searchParams.get('id') : 0)) || 0;
  const cmid = Number(parsed.searchParams.get('cmid') || (parsed.pathname.includes('/mod/qbank/') ? parsed.searchParams.get('id') : 0)) || 0;
  const catRaw = parsed.searchParams.get('cat') || parsed.searchParams.get('category') || '';
  const categoryid = Number(catRaw.split(',')[0]) || 0;

  if (courseid <= 0 && cmid <= 0) {
    return null;
  }

  return {
    ...(courseid > 0 ? { courseid } : {}),
    ...(cmid > 0 ? { cmid } : {}),
    ...(categoryid > 0 ? { categoryid } : {}),
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  let moodleWsToken = '';
  try {
    const supabaseUrl = cleanEnv(Deno.env.get('SUPABASE_URL'));
    const anonKey = cleanEnv(Deno.env.get('SUPABASE_ANON_KEY'));
    const serviceRoleKey = cleanEnv(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'));
    const moodleBaseUrl = cleanEnv(Deno.env.get('MOODLE_BASE_URL'));
    moodleWsToken = cleanEnv(Deno.env.get('MOODLE_WS_TOKEN'));

    if (!moodleBaseUrl || !moodleWsToken) {
      return jsonResponse(
        {
          ok: false,
          code: 'MOODLE_NOT_CONFIGURED',
          error: 'Moodle integration is not configured on the server.',
          details: 'Missing MOODLE_BASE_URL or MOODLE_WS_TOKEN in Supabase Edge Function secrets.',
        },
        503
      );
    }

    // 1. Authenticate caller via Supabase JWT
    const authHeader = req.headers.get('Authorization') || '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!jwt) {
      return jsonResponse(
        {
          ok: false,
          code: 'UNAUTHORIZED',
          error: 'You must be signed in to sync with Moodle.',
          details: 'Missing Authorization header.',
        },
        401
      );
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey);
    const { data: userData, error: userErr } = await adminClient.auth.getUser(jwt);
    if (userErr || !userData?.user) {
      return jsonResponse(
        {
          ok: false,
          code: 'UNAUTHORIZED',
          error: 'Your session has expired. Please sign in again.',
          details: userErr?.message || 'Invalid JWT token.',
        },
        401
      );
    }

    const user = userData.user;

    // Verify role & active account
    const { data: roleRow } = await adminClient
      .from('user_roles')
      .select('role')
      .eq('user_id', user.id)
      .maybeSingle();
    const role = roleRow?.role || 'teacher';

    if (!['admin', 'super_admin', 'teacher'].includes(role)) {
      return jsonResponse(
        {
          ok: false,
          code: 'FORBIDDEN',
          error: 'Only Teachers and Admins can sync with Moodle.',
          details: `Role "${role}" is not permitted to invoke moodle-qbank-sync.`,
        },
        403
      );
    }

    const body = await req.json();
    const action = String(body?.action || '');

    // 2. Dispatch Moodle 5.0+ local_qbank_sync actions
    if (action === 'list_courses') {
      const search = String(body?.search || '').trim();
      const courses = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_list_courses', { search });
      return jsonResponse({ ok: true, courses: Array.isArray(courses) ? courses : [], moodleBaseUrl });
    }

    if (action === 'resolve_course') {
      const input = String(body?.input || '').trim();
      const target = parseCourseTarget(input, moodleBaseUrl);
      if (!target) {
        return jsonResponse(
          {
            ok: false,
            code: 'INVALID_COURSE_URL',
            error: 'This is not a Moodle course link. Open the course in Moodle, copy the address and paste it here. Or type only the course ID number.',
            details: `Input did not match configured Moodle host (${moodleBaseUrl}) or numeric course ID.`,
          },
          400
        );
      }

      let qbanks: any[] = [];
      let categories: any[] = [];
      let resolvedCourseId = target.courseid || 0;
      let resolvedCmid = target.cmid || 0;

      if (resolvedCourseId > 0) {
        const qbRes = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_list_qbanks', {
          courseid: resolvedCourseId,
        });
        qbanks = Array.isArray(qbRes) ? qbRes : [];
        if (!resolvedCmid && qbanks.length > 0) {
          resolvedCmid = Number(qbanks[0].cmid) || 0;
        }
      }

      if (resolvedCmid > 0) {
        const catRes = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_list_categories', {
          cmid: resolvedCmid,
        });
        categories = Array.isArray(catRes) ? catRes : [];
      }

      return jsonResponse({
        ok: true,
        courseid: resolvedCourseId,
        cmid: resolvedCmid,
        categoryid: target.categoryid || (categories[0]?.id ?? 0),
        qbanks,
        categories,
      });
    }

    if (action === 'list_qbanks') {
      const courseid = Number(body?.courseid);
      if (!Number.isInteger(courseid) || courseid <= 0) {
        return jsonResponse(
          { ok: false, code: 'INVALID_COURSE_URL', error: 'Valid Moodle course ID is required.' },
          400
        );
      }
      const qbanks = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_list_qbanks', { courseid });
      return jsonResponse({ ok: true, qbanks: Array.isArray(qbanks) ? qbanks : [] });
    }

    if (action === 'list_categories') {
      const cmid = Number(body?.cmid);
      if (!Number.isInteger(cmid) || cmid <= 0) {
        return jsonResponse(
          { ok: false, code: 'BAD_REQUEST', error: 'Valid Moodle question bank cmid is required.' },
          400
        );
      }
      const categories = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_list_categories', { cmid });
      return jsonResponse({ ok: true, categories: Array.isArray(categories) ? categories : [] });
    }

    if (action === 'push_items') {
      const courseid = Number(body?.courseid) || 0;
      const cmid = Number(body?.cmid);
      const categoryid = Number(body?.categoryid) || 0;
      const localCategoryId: string | null = body?.localCategoryId || null;
      const items: { id: string; name?: string; xml: string }[] = Array.isArray(body?.items) ? body.items : [];

      if (!Number.isInteger(cmid) || cmid <= 0 || items.length === 0) {
        return jsonResponse(
          { ok: false, code: 'BAD_REQUEST', error: 'A Moodle course, category, and at least one question are required.' },
          400
        );
      }

      // Server-side QA gate: verify EVERY question exists and is Approved
      const ids = items.map((it) => it.id).filter(Boolean);
      const { data: dbRows, error: qErr } = await adminClient
        .from('questions')
        .select('id, name, status')
        .in('id', ids);
      if (qErr) throw qErr;

      const statusById = new Map<string, { status: string; name: string }>();
      for (const r of dbRows || []) {
        statusById.set(r.id, { status: r.status, name: r.name });
      }

      const succeeded: { id: string; name: string }[] = [];
      const failed: { id: string; name: string; reason: string }[] = [];
      let lastCategoryName: string | null = null;
      let lastCategoryId = categoryid;

      for (const item of items) {
        const dbRec = statusById.get(item.id);
        const label = item.name || dbRec?.name || item.id;
        if (!dbRec || dbRec.status !== 'approved') {
          failed.push({
            id: item.id,
            name: label,
            reason: 'Question is not approved.',
          });
          continue;
        }
        if (!item.xml || !item.xml.trim()) {
          failed.push({
            id: item.id,
            name: label,
            reason: 'Question XML is empty.',
          });
          continue;
        }
        try {
          const res = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_import_xml', {
            cmid,
            categoryid,
            xml: item.xml,
            author_email: user.email || '',
          });
          lastCategoryName = res?.categoryname || lastCategoryName;
          lastCategoryId = Number(res?.categoryid || lastCategoryId);
          succeeded.push({ id: item.id, name: label });
        } catch (itemErr: any) {
          failed.push({
            id: item.id,
            name: label,
            reason: scrubSecrets(itemErr?.message || 'Failed to send to Moodle.', moodleWsToken),
          });
        }
      }

      await adminClient.from('moodle_sync_logs').insert({
        user_id: user.id,
        user_email: user.email,
        direction: 'push',
        moodle_course_id: courseid,
        moodle_cmid: cmid,
        moodle_category_id: lastCategoryId,
        moodle_category_name: lastCategoryName,
        local_category_id: localCategoryId,
        question_count: succeeded.length,
        status: failed.length === 0 ? 'success' : 'error',
        error_message: failed.length > 0 ? `${failed.length} failed out of ${items.length}` : null,
      });

      return jsonResponse({
        ok: true,
        result: {
          succeeded,
          failed,
          importedcount: succeeded.length,
          categoryid: lastCategoryId,
          categoryname: lastCategoryName || '',
        },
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
        return jsonResponse({ ok: false, code: 'BAD_REQUEST', error: 'cmid and non-empty xml are required.' }, 400);
      }

      if (questionIds.length > 0) {
        const { data: qs, error: qErr } = await adminClient
          .from('questions')
          .select('id, status')
          .in('id', questionIds);
        if (qErr) throw qErr;
        const nonReady = (qs || []).filter((q) => q.status !== 'approved');
        if (nonReady.length > 0) {
          return jsonResponse(
            {
              ok: false,
              code: 'NOT_APPROVED',
              error: `Blocked: ${nonReady.length} question(s) are not approved.`,
            },
            403
          );
        }
      }

      const res = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_import_xml', {
        cmid,
        categoryid,
        xml,
        author_email: user.email || '',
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

      return jsonResponse({ ok: true, result: res });
    }

    if (action === 'pull_xml') {
      const courseid = Number(body?.courseid) || 0;
      const cmid = Number(body?.cmid);
      const categoryid = Number(body?.categoryid);
      const logSync = body?.logSync !== false;

      if (!Number.isInteger(cmid) || cmid <= 0 || !Number.isInteger(categoryid) || categoryid <= 0) {
        return jsonResponse(
          { ok: false, code: 'BAD_REQUEST', error: 'Valid cmid and categoryid are required.' },
          400
        );
      }

      const res = await callMoodleWs(moodleBaseUrl, moodleWsToken, 'local_qbank_sync_export_xml', {
        cmid,
        categoryid,
      });

      if (logSync) {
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
      }

      return jsonResponse({ ok: true, result: res });
    }

    return jsonResponse({ ok: false, code: 'BAD_REQUEST', error: `Unsupported action: ${action}` }, 400);
  } catch (err: any) {
    if (err instanceof MoodleWsError) {
      console.error(`[moodle-qbank-sync] ${err.code}: ${err.details}`);
      return jsonResponse(
        {
          ok: false,
          code: err.code,
          error: err.message,
          details: err.details,
        },
        err.httpStatus
      );
    }

    const safeDetail = scrubSecrets(err?.message || String(err), moodleWsToken);
    console.error('[moodle-qbank-sync] Unexpected error:', safeDetail);
    return jsonResponse(
      {
        ok: false,
        code: 'SERVER_ERROR',
        error: 'Moodle sync failed on the server.',
        details: safeDetail,
      },
      500
    );
  }
});
