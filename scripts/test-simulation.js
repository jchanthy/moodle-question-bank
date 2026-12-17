/**
 * Automated End-to-End Simulation Test
 * 
 * Tests:
 * 1. Active testing subjects discovery
 * 2. Unauthenticated candidate exam sessions creation
 * 3. Multi-candidate test response submission (25 attempts)
 * 4. Psychometric item analysis computation (Difficulty Index p and Discrimination Index D)
 * 5. Production readiness status evaluation
 */

const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = 'https://xtcvzevqbfvczhuwdisz.supabase.co';
const supabaseKey = 'sb_publishable_YIVmJ8WTTcxE4BA_20kzlQ_EWRUou4O';
const supabase = createClient(supabaseUrl, supabaseKey);

async function runSimulation() {
  console.log('--- STARTING CANDIDATE PRE-TEST SIMULATION (25 SESSIONS) ---');

  // 1. Get active subjects
  const { data: subjects, error: subError } = await supabase.rpc('get_active_testing_subjects');
  if (subError) throw subError;
  console.log('1. Active Testing Subjects found:', subjects.length);
  if (!subjects.length) {
    throw new Error('No active subjects in testing pool');
  }

  const targetSubject = subjects[0];
  console.log(`   Target Subject: "${targetSubject.name}" (${targetSubject.testing_questions_count} testing questions)`);

  // 2. Simulate 25 candidate test takers
  console.log('\n2. Simulating 25 candidate exam sessions...');
  for (let i = 1; i <= 25; i++) {
    // Start session
    const { data: testData, error: startErr } = await supabase.rpc('start_candidate_test', {
      p_subject_id: targetSubject.id,
      p_ip_address: `192.168.1.${100 + i}`
    });

    if (startErr) throw startErr;

    const sessionId = testData.session_id;
    const questions = testData.questions;

    // Simulate candidate answering behavior
    // Candidates 1-10: High performers (mostly correct)
    // Candidates 11-18: Average performers (mixed)
    // Candidates 19-25: Low performers (mostly incorrect or random)
    const answers = [];
    for (let qIdx = 0; qIdx < questions.length; qIdx++) {
      const q = questions[qIdx];
      let selectedOptId = null;

      if (i <= 10) {
        // High performers: question 0, 1, 2 correct, question 3 mostly correct
        // Find correct answer by fetching answer with fraction = 100
        const { data: ansData } = await supabase.from('answers').select('id, fraction').eq('question_id', q.id);
        const correct = ansData.find(a => Number(a.fraction) >= 100);
        selectedOptId = correct ? correct.id : ansData[0].id;
      } else if (i <= 18) {
        // Average performers: 50% chance of correct
        const { data: ansData } = await supabase.from('answers').select('id, fraction').eq('question_id', q.id);
        const correct = ansData.find(a => Number(a.fraction) >= 100);
        const incorrect = ansData.filter(a => Number(a.fraction) < 100);
        if (Math.random() > 0.4 && correct) {
          selectedOptId = correct.id;
        } else if (incorrect.length > 0) {
          selectedOptId = incorrect[0].id;
        }
      } else {
        // Low performers: mostly choose wrong or skip
        const { data: ansData } = await supabase.from('answers').select('id, fraction').eq('question_id', q.id);
        const incorrect = ansData.filter(a => Number(a.fraction) < 100);
        if (incorrect.length > 0 && Math.random() > 0.2) {
          selectedOptId = incorrect[Math.floor(Math.random() * incorrect.length)].id;
        } else {
          selectedOptId = null; // Skip
        }
      }

      answers.push({
        question_id: q.id,
        selected_option_id: selectedOptId
      });
    }

    // Submit session
    const { data: submitData, error: submitErr } = await supabase.rpc('submit_candidate_test', {
      p_session_id: sessionId,
      p_answers: answers
    });

    if (submitErr) throw submitErr;
    process.stdout.write(`   Candidate ${i}/25: Score ${submitData.score}/${submitData.total_questions} (${submitData.percentage}%)\n`);
  }

  // 3. Recalculate metrics
  console.log('\n3. Triggering item analysis recalculation...');
  const { error: recalcErr } = await supabase.rpc('recalculate_item_analysis');
  if (recalcErr) throw recalcErr;
  console.log('   Psychometric metrics calculated successfully.');

  // 4. Verify results
  console.log('\n4. Verifying updated question metrics from database:');
  const { data: updatedQuestions, error: qErr } = await supabase
    .from('questions')
    .select('id, name, total_attempts, correct_attempts, difficulty_index, discrimination_index, last_tested_at')
    .eq('category_id', targetSubject.id)
    .eq('status', 'testing');

  if (qErr) throw qErr;

  console.log('\n----------------------------------------------------------------------------------------------------------------------------------');
  console.log(
    'Question Name'.padEnd(45) +
    'Attempts'.padEnd(14) +
    'Diff (p)'.padEnd(14) +
    'Discrim (D)'.padEnd(14) +
    'Readiness Status'
  );
  console.log('----------------------------------------------------------------------------------------------------------------------------------');

  updatedQuestions.forEach(q => {
    const attempts = q.total_attempts || 0;
    const correct = q.correct_attempts || 0;
    const p = Number(q.difficulty_index || 0);
    const d = Number(q.discrimination_index || 0);

    let readiness = 'Needs Data';
    if (attempts >= 20) {
      if (p >= 0.30 && p <= 0.85 && d >= 0.25) {
        readiness = 'READY FOR PRODUCTION ✓';
      } else if (p < 0.25 || d <= 0.05) {
        readiness = 'FLAGGED / REVIEW NEEDED ⚠️';
      } else {
        readiness = 'REVIEW NEEDED (Borderline)';
      }
    }

    console.log(
      q.name.substring(0, 42).padEnd(45) +
      `${correct}/${attempts}`.padEnd(14) +
      p.toFixed(3).padEnd(14) +
      d.toFixed(3).padEnd(14) +
      readiness
    );
  });
  console.log('----------------------------------------------------------------------------------------------------------------------------------');

  console.log('\n✅ All simulation tests passed successfully!\n');
}

runSimulation().catch(err => {
  console.error('Simulation failed:', err);
  process.exit(1);
});
