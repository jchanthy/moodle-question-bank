/**
 * Anonymous Candidate Test Runner & Quality Analysis Engine - HTTP API Server
 * 
 * Routes:
 * - GET  /test         : Fetches active subjects that have questions with status = 'testing'
 * - POST /test/start   : Starts test session, returns session_id and randomized questions
 * - POST /test/submit  : Submits answers atomically, updates question metrics, returns score
 * - POST /api/analyze  : Recalculates difficulty and discrimination indices
 * - GET  /health       : Health check endpoint
 */

const http = require('http');
const url = require('url');
const { createClient } = require('@supabase/supabase-js');

const PORT = process.env.TEST_API_PORT || 3001;
const supabaseUrl = 'https://xtcvzevqbfvczhuwdisz.supabase.co';
const supabaseKey = 'sb_publishable_YIVmJ8WTTcxE4BA_20kzlQ_EWRUou4O';
const supabase = createClient(supabaseUrl, supabaseKey);

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;
  const method = req.method;

  // Handle CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    return res.end();
  }

  try {
    // 1. GET /test - Active subjects with testing questions
    if (method === 'GET' && pathname === '/test') {
      const { data, error } = await supabase.rpc('get_active_testing_subjects');
      if (error) {
        return sendJson(res, 500, { error: error.message });
      }
      return sendJson(res, 200, {
        success: true,
        subjects: data || []
      });
    }

    // 2. POST /test/start - Start exam session
    if (method === 'POST' && pathname === '/test/start') {
      const body = await parseBody(req);
      const subjectId = body.subject_id;
      const ipAddress = req.socket.remoteAddress || body.ip_address || 'unknown';

      if (!subjectId) {
        return sendJson(res, 400, { error: 'subject_id is required' });
      }

      const { data, error } = await supabase.rpc('start_candidate_test', {
        p_subject_id: subjectId,
        p_ip_address: ipAddress
      });

      if (error) {
        return sendJson(res, 400, { error: error.message });
      }

      return sendJson(res, 200, {
        success: true,
        session_id: data.session_id,
        subject_id: data.subject_id,
        total_questions: data.total_questions,
        questions: data.questions
      });
    }

    // 3. POST /test/submit - Atomic exam submission
    if (method === 'POST' && pathname === '/test/submit') {
      const body = await parseBody(req);
      const sessionId = body.session_id;
      const answers = body.answers;

      if (!sessionId || !Array.isArray(answers)) {
        return sendJson(res, 400, { error: 'session_id and answers array are required' });
      }

      const { data, error } = await supabase.rpc('submit_candidate_test', {
        p_session_id: sessionId,
        p_answers: answers
      });

      if (error) {
        return sendJson(res, 400, { error: error.message });
      }

      return sendJson(res, 200, {
        success: true,
        result: data
      });
    }

    // 4. POST /api/analyze - Recalculate psychometric metrics
    if (method === 'POST' && pathname === '/api/analyze') {
      const body = await parseBody(req);
      const questionId = body.question_id || null;

      const { error } = await supabase.rpc('recalculate_item_analysis', {
        p_question_id: questionId
      });

      if (error) {
        return sendJson(res, 500, { error: error.message });
      }

      return sendJson(res, 200, {
        success: true,
        message: 'Item analysis recalculated successfully'
      });
    }

    // 5. GET /health
    if (pathname === '/health') {
      return sendJson(res, 200, { status: 'healthy', timestamp: new Date().toISOString() });
    }

    // Not found
    sendJson(res, 404, { error: `Cannot ${method} ${pathname}` });
  } catch (err) {
    console.error('API Error:', err);
    sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, () => {
  console.log(`\n🚀 Pre-Testing HTTP API Server running on port ${PORT}`);
  console.log(`   - GET  http://localhost:${PORT}/test`);
  console.log(`   - POST http://localhost:${PORT}/test/start`);
  console.log(`   - POST http://localhost:${PORT}/test/submit`);
  console.log(`   - POST http://localhost:${PORT}/api/analyze\n`);
});
