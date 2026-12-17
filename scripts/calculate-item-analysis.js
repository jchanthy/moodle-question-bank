#!/usr/bin/env node

/**
 * Item Analysis & Production Readiness Calculation Command
 *
 * Computes:
 * - Difficulty Index (p) = correct_attempts / total_attempts
 * - Discrimination Index (D) = p_top27% - p_bottom27%
 * Evaluates:
 * - Needs Data: attempts < 20
 * - Ready for Production: attempts >= 20 AND 0.30 <= p <= 0.85 AND D >= 0.25
 * - Flagged / Review Needed: attempts >= 20 AND (p < 0.25 OR D <= 0.05)
 */

const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = 'https://xtcvzevqbfvczhuwdisz.supabase.co';
const supabaseKey = 'sb_publishable_YIVmJ8WTTcxE4BA_20kzlQ_EWRUou4O';
const supabase = createClient(supabaseUrl, supabaseKey);

function evaluateReadiness(attempts, p, d) {
  if (attempts < 20) {
    return {
      status: 'NEEDS_DATA',
      label: 'Needs Data (<20)',
      color: '\x1b[33m' // Yellow
    };
  }

  const pVal = p !== null && p !== undefined ? Number(p) : 0;
  const dVal = d !== null && d !== undefined ? Number(d) : 0;

  if (pVal >= 0.30 && pVal <= 0.85 && dVal >= 0.25) {
    return {
      status: 'READY',
      label: 'Ready for Production',
      color: '\x1b[32m' // Green
    };
  }

  if (pVal < 0.25 || dVal <= 0.05) {
    return {
      status: 'FLAGGED',
      label: 'Flagged / Review Needed',
      color: '\x1b[31m' // Red
    };
  }

  return {
    status: 'BORDERLINE',
    label: 'Review Needed',
    color: '\x1b[36m' // Cyan
  };
}

async function run() {
  console.log('\n============================================================');
  console.log('  ITEM ANALYSIS & PSYCHOMETRIC READINESS CALCULATION ENGINE');
  console.log('============================================================\n');

  console.log('1. Executing database recalculation RPC (recalculate_item_analysis)...');
  const { error: rpcError } = await supabase.rpc('recalculate_item_analysis');
  if (rpcError) {
    console.warn('   Notice: RPC recalculate_item_analysis error or not permitted:', rpcError.message);
  } else {
    console.log('   Successfully synchronized database item analysis fields.');
  }

  console.log('\n2. Fetching question metrics...');
  const { data: questions, error: qError } = await supabase
    .from('questions')
    .select('id, name, status, total_attempts, correct_attempts, difficulty_index, discrimination_index, last_tested_at')
    .is('deleted_at', null)
    .order('total_attempts', { ascending: false });

  if (qError) {
    console.error('Failed to fetch questions:', qError.message);
    process.exit(1);
  }

  const validQuestions = (questions || []).filter(q => q.name !== '__SYSTEM_USER_RECORDS__');

  console.log(`\nFound ${validQuestions.length} total questions in question bank.\n`);

  // Print Formatted Table
  console.log('----------------------------------------------------------------------------------------------------------------------------------');
  console.log(
    '#'.padEnd(4) +
    'Question Name'.padEnd(42) +
    'Status'.padEnd(12) +
    'Attempts'.padEnd(14) +
    'Diff (p)'.padEnd(12) +
    'Disc (D)'.padEnd(12) +
    'Readiness Classification'
  );
  console.log('----------------------------------------------------------------------------------------------------------------------------------');

  let countReady = 0;
  let countFlagged = 0;
  let countNeedsData = 0;
  let countBorderline = 0;

  validQuestions.slice(0, 50).forEach((q, idx) => {
    const attempts = q.total_attempts || 0;
    const correct = q.correct_attempts || 0;
    const p = q.difficulty_index !== null ? Number(q.difficulty_index).toFixed(3) : 'N/A';
    const d = q.discrimination_index !== null ? Number(q.discrimination_index).toFixed(3) : 'N/A';
    
    const readiness = evaluateReadiness(attempts, q.difficulty_index, q.discrimination_index);

    if (readiness.status === 'READY') countReady++;
    else if (readiness.status === 'FLAGGED') countFlagged++;
    else if (readiness.status === 'NEEDS_DATA') countNeedsData++;
    else countBorderline++;

    const shortName = q.name.length > 38 ? q.name.substring(0, 35) + '...' : q.name;
    const attemptsStr = `${correct}/${attempts}`;

    console.log(
      String(idx + 1).padEnd(4) +
      shortName.padEnd(42) +
      q.status.padEnd(12) +
      attemptsStr.padEnd(14) +
      p.padEnd(12) +
      d.padEnd(12) +
      `${readiness.color}${readiness.label}\x1b[0m`
    );
  });

  console.log('----------------------------------------------------------------------------------------------------------------------------------');
  console.log('\n📊 PSYCHOMETRIC READINESS SUMMARY:');
  console.log(`   - Ready for Production : \x1b[32m${countReady}\x1b[0m`);
  console.log(`   - Flagged / Needs Rev  : \x1b[31m${countFlagged}\x1b[0m`);
  console.log(`   - Needs Data (<20)     : \x1b[33m${countNeedsData}\x1b[0m`);
  console.log(`   - Other Review Needed  : \x1b[36m${countBorderline}\x1b[0m\n`);
  console.log('Calculation complete.\n');
}

run().catch(err => {
  console.error('Fatal execution error:', err);
  process.exit(1);
});
