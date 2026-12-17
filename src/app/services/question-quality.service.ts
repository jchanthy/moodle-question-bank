import { Injectable } from '@angular/core';
import { SpellCheckReport } from './khmer-spellcheck.service';

export type QualitySeverity = 'blocker' | 'warning';

export interface QualityIssue {
  code: string;
  severity: QualitySeverity;
  field: 'stem' | 'answers' | 'feedback' | 'metadata' | 'spelling' | 'comments' | 'duplicate';
  title: string;
  detail: string;
}

export interface QualityGateReport {
  score: number; // 0-100
  passed: boolean; // true when blockers.length === 0
  blockers: QualityIssue[];
  warnings: QualityIssue[];
}

export interface RubricCriterion {
  key: string;
  label: string;
  khLabel: string;
  description: string;
  required: boolean;
}

export interface DiffToken {
  type: 'equal' | 'added' | 'removed';
  text: string;
}

export interface BloomOption {
  value: 'remember' | 'understand' | 'apply' | 'analyze' | 'evaluate' | 'create';
  label: string;
  khLabel: string;
  verbs: string;
}

export const BLOOM_LEVELS: BloomOption[] = [
  { value: 'remember', label: '1. Remember', khLabel: 'ចងចាំ', verbs: 'Define, List, Identify, Recall' },
  { value: 'understand', label: '2. Understand', khLabel: 'យល់ដឹង', verbs: 'Explain, Summarize, Classify, Compare' },
  { value: 'apply', label: '3. Apply', khLabel: 'អនុវត្ត', verbs: 'Solve, Use, Execute, Demonstrate' },
  { value: 'analyze', label: '4. Analyze', khLabel: 'វិភាគ', verbs: 'Differentiate, Debug, Examine, Contrast' },
  { value: 'evaluate', label: '5. Evaluate', khLabel: 'វាយតម្លៃ', verbs: 'Critique, Justify, Judge, Select best' },
  { value: 'create', label: '6. Create', khLabel: 'បង្កើតថ្មី', verbs: 'Design, Construct, Formulate, Propose' }
];

export const QUALITY_RUBRIC_CRITERIA: RubricCriterion[] = [
  {
    key: 'technical_accuracy',
    label: 'Technical & Answer Key Accuracy',
    khLabel: 'ភាពត្រឹមត្រូវនៃខ្លឹមសារ និងចម្លើយ',
    description: 'Content is factually accurate, unambiguous, and the marked answer key is 100% verified.',
    required: true
  },
  {
    key: 'stem_clarity',
    label: 'Stem Clarity & Curriculum Alignment',
    khLabel: 'ភាពច្បាស់លាស់នៃសំណួរ និងគោលបំណងមេរៀន',
    description: 'Question stem poses a single clear problem aligned with the subject & Bloom level.',
    required: true
  },
  {
    key: 'distractor_quality',
    label: 'Plausible & Balanced Distractors',
    khLabel: 'ជម្រើសបញ្ឆោតសមហេតុផល និងមានតុល្យភាព',
    description: 'Wrong options are plausible, similar in length/grammar, with no giveaway cues or duplicate choices.',
    required: true
  },
  {
    key: 'feedback_explanation',
    label: 'Constructive Rationale / Feedback',
    khLabel: 'ការពន្យល់ចម្លើយច្បាស់លាស់',
    description: 'General or choice feedback explains why the correct answer is right for student learning.',
    required: false
  },
  {
    key: 'language_spelling',
    label: 'Khmer / English Orthography & Formatting',
    khLabel: 'អក្ខរាវិរុទ្ធ និងទម្រង់ស្តង់ដារ',
    description: 'Free of spelling mistakes, broken HTML/media, or inconsistent notation.',
    required: true
  }
];

@Injectable({
  providedIn: 'root'
})
export class QuestionQualityService {
  /** Standard Moodle allowed answer fractions (0-100 scale) */
  readonly MOODLE_ALLOWED_FRACTIONS = [
    -100, -83.33333, -75, -66.66667, -60, -50,
    -40, -33.33333, -25, -20, -16.66667, -10,
    0,
    10, 16.66667, 20, 25, 33.33333, 40, 50,
    60, 66.66667, 75, 80, 83.33333, 90, 100
  ];

  readonly rubricCriteria = QUALITY_RUBRIC_CRITERIA;
  readonly bloomLevels = BLOOM_LEVELS;

  stripHtml(html: string | null | undefined): string {
    return (html || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Deterministic normalized hash for duplicate detection across a subject bank
   */
  computeContentHash(questionText: string, answers: Array<{ answer_text?: string }> = []): string {
    const normStem = this.stripHtml(questionText).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const normAnswers = answers
      .map(a => this.stripHtml(a.answer_text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''))
      .filter(Boolean)
      .sort()
      .join('|');
    const input = `${normStem}::${normAnswers}`;
    // Fast FNV-1a 32-bit hash (deterministic, no async crypto needed)
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  snapToMoodleFraction(raw: number): number {
    if (this.MOODLE_ALLOWED_FRACTIONS.includes(raw)) return raw;
    let best = this.MOODLE_ALLOWED_FRACTIONS[0];
    let bestDist = Math.abs(raw - best);
    for (const allowed of this.MOODLE_ALLOWED_FRACTIONS) {
      const dist = Math.abs(raw - allowed);
      if (dist < bestDist) {
        bestDist = dist;
        best = allowed;
      }
    }
    return best;
  }

  /**
   * Computes safe Moodle-compatible fractions (0-100 scale) when toggling an answer choice.
   * Prevents the legacy `1.0` scale corruption bug!
   */
  computeToggledFractions(
    answers: Array<{ id?: string; fraction: number }>,
    targetId: string,
    isSingleAnswer: boolean = true
  ): Map<string, number> {
    const result = new Map<string, number>();
    const target = answers.find(a => a.id === targetId);
    if (!target) return result;

    const currentlyCorrect = Number(target.fraction) > 0;

    if (isSingleAnswer) {
      // Single-answer MCQ / True-False: enforce mutually exclusive 100% / 0%
      for (const a of answers) {
        if (!a.id) continue;
        if (a.id === targetId) {
          result.set(a.id, currentlyCorrect ? 0 : 100);
        } else {
          result.set(a.id, !currentlyCorrect ? 0 : (Number(a.fraction) === 1 ? 100 : Number(a.fraction) || 0));
        }
      }
      return result;
    }

    // Multi-answer MCQ: redistribute 100% evenly across all correct options using Moodle fractions
    const nextCorrectIds = new Set<string>();
    for (const a of answers) {
      if (!a.id) continue;
      if (a.id === targetId) {
        if (!currentlyCorrect) nextCorrectIds.add(a.id);
      } else if (Number(a.fraction) > 0) {
        nextCorrectIds.add(a.id);
      }
    }

    const share = nextCorrectIds.size > 0
      ? this.snapToMoodleFraction(100 / nextCorrectIds.size)
      : 0;

    for (const a of answers) {
      if (!a.id) continue;
      result.set(a.id, nextCorrectIds.has(a.id) ? share : 0);
    }
    return result;
  }

  /**
   * Automated Pre-Flight Quality Gate (Haladyna MCQ rules + Moodle integrity + QA blockers)
   */
  evaluateQuestionQuality(params: {
    question: {
      id?: string;
      parent_id?: string | null;
      name?: string;
      question_text?: string;
      general_feedback?: string;
      qtype?: string;
      category_id?: string | null;
      bloom_level?: string | null;
      metadata?: any;
    };
    answers: Array<{ answer_text?: string; fraction?: number; feedback?: string }>;
    spellReport?: SpellCheckReport | null;
    openBlockerComments?: number;
    siblingQuestions?: Array<{ id: string; parent_id?: string | null; name?: string; question_text?: string; category_id?: string | null }>;
  }): QualityGateReport {
    const { question, answers = [], spellReport, openBlockerComments = 0, siblingQuestions = [] } = params;
    const blockers: QualityIssue[] = [];
    const warnings: QualityIssue[] = [];

    const qtype = (question.qtype || 'multichoice').toLowerCase();
    const stemPlain = this.stripHtml(question.question_text);
    const feedbackPlain = this.stripHtml(question.general_feedback);
    const isSingle = question.metadata?.single !== false;

    // 1. Stem checks
    if (!stemPlain) {
      blockers.push({
        code: 'EMPTY_STEM',
        severity: 'blocker',
        field: 'stem',
        title: 'Question text is empty',
        detail: 'Provide a clear, complete question stem before submitting or releasing.'
      });
    } else if (stemPlain.length < 10) {
      warnings.push({
        code: 'SHORT_STEM',
        severity: 'warning',
        field: 'stem',
        title: 'Question stem is very short',
        detail: 'Verify the stem states a complete, unambiguous problem.'
      });
    }

    // Haladyna rule: Negative phrasing lint (NOT, EXCEPT, មិនមែន, លើកលែង)
    const rawStem = question.question_text || '';
    const hasNegativeWord = /\b(not|except|least|incorrect)\b|មិនមែន|លើកលែង/i.test(stemPlain);
    const hasBoldEmphasis = /<(strong|b|u)\b/i.test(rawStem);
    if (hasNegativeWord && !hasBoldEmphasis) {
      warnings.push({
        code: 'UNEMPHASIZED_NEGATIVE',
        severity: 'warning',
        field: 'stem',
        title: 'Negative phrasing without emphasis',
        detail: 'Highlight negative words (e.g. NOT / EXCEPT / មិនមែន) in bold so students do not misread the stem.'
      });
    }

    // 2. Category / Curriculum Metadata
    if (!question.category_id) {
      blockers.push({
        code: 'MISSING_CATEGORY',
        severity: 'blocker',
        field: 'metadata',
        title: 'No Subject / Category assigned',
        detail: 'Assign a subject category so the question can be routed to qualified reviewers and exported cleanly.'
      });
    }

    const bloom = question.bloom_level || question.metadata?.bloom_level;
    if (!bloom && qtype !== 'description') {
      warnings.push({
        code: 'MISSING_BLOOM',
        severity: 'warning',
        field: 'metadata',
        title: "Bloom's Taxonomy level not set",
        detail: "Tagging cognitive level (Remember → Create) ensures balanced exam blueprints."
      });
    }

    // 3. Answer Key & Distractor Integrity
    const isChoiceType = ['multichoice', 'multichoiceanswernone', 'truefalse'].includes(qtype);
    const isAutoGradedWithAnswers = ['multichoice', 'multichoiceanswernone', 'truefalse', 'shortanswer', 'numerical'].includes(qtype);

    if (isAutoGradedWithAnswers) {
      const nonEmptyAnswers = answers.filter(a => this.stripHtml(a.answer_text).length > 0);
      if (nonEmptyAnswers.length === 0) {
        blockers.push({
          code: 'NO_ANSWERS',
          severity: 'blocker',
          field: 'answers',
          title: 'No answer options provided',
          detail: 'Auto-graded questions require at least one valid answer choice.'
        });
      }

      if (qtype === 'multichoice' && nonEmptyAnswers.length < 3) {
        warnings.push({
          code: 'FEW_CHOICES',
          severity: 'warning',
          field: 'answers',
          title: `Only ${nonEmptyAnswers.length} choices provided`,
          detail: 'Standard MCQ best practice recommends 4 plausible choices (minimum 3).'
        });
      }

      // Detect legacy corrupted fraction = 1 (instead of 100)
      const corruptedFractions = answers.filter(a => Number(a.fraction) > 0 && Number(a.fraction) < 5);
      if (corruptedFractions.length > 0) {
        blockers.push({
          code: 'CORRUPTED_FRACTION_SCALE',
          severity: 'blocker',
          field: 'answers',
          title: 'Invalid answer fraction (0–1 scale detected)',
          detail: 'Answer fraction is stored as 1 instead of 100. Moodle XML will snap this to 0% (wrong). Re-save the correct answer as 100%.'
        });
      }

      const positiveFractions = answers
        .map(a => Number(a.fraction || 0))
        .filter(f => f > 0);
      const sumPositive = positiveFractions.reduce((acc, f) => acc + f, 0);

      if (positiveFractions.length === 0) {
        blockers.push({
          code: 'NO_CORRECT_ANSWER',
          severity: 'blocker',
          field: 'answers',
          title: 'No correct answer marked',
          detail: 'Mark at least one answer with a positive grade (100% for single-answer questions).'
        });
      } else if (isChoiceType && isSingle && !positiveFractions.some(f => f >= 99.9)) {
        blockers.push({
          code: 'SINGLE_ANSWER_NOT_100',
          severity: 'blocker',
          field: 'answers',
          title: 'Single-answer key is not 100%',
          detail: `Single-answer questions must have one option worth 100% (currently highest is ${Math.max(...positiveFractions)}%).`
        });
      } else if (isChoiceType && !isSingle && (sumPositive < 99.5 || sumPositive > 100.5)) {
        blockers.push({
          code: 'MULTI_ANSWER_SUM_INVALID',
          severity: 'blocker',
          field: 'answers',
          title: `Correct answers sum to ${Math.round(sumPositive * 10) / 10}% instead of 100%`,
          detail: 'For multiple-answer MCQs, positive answer grades must add up to 100%.'
        });
      }

      // Duplicate choice check
      const seenChoices = new Set<string>();
      let hasDupChoice = false;
      for (const a of nonEmptyAnswers) {
        const norm = this.stripHtml(a.answer_text).toLowerCase();
        if (seenChoices.has(norm)) {
          hasDupChoice = true;
          break;
        }
        seenChoices.add(norm);
      }
      if (hasDupChoice) {
        blockers.push({
          code: 'DUPLICATE_CHOICES',
          severity: 'blocker',
          field: 'answers',
          title: 'Duplicate answer options detected',
          detail: 'Two or more answer choices contain identical text.'
        });
      }

      // Haladyna rule: "All of the above" / "None of the above" warning
      if (qtype === 'multichoice') {
        const hasAllNone = nonEmptyAnswers.some(a =>
          /^(all of the above|none of the above|ទាំងអស់ខាងលើ|គ្មានចម្លើយត្រឹមត្រូវ|ត្រូវទាំងអស់)/i.test(
            this.stripHtml(a.answer_text)
          )
        );
        if (hasAllNone) {
          warnings.push({
            code: 'ALL_OR_NONE_DISTRACTOR',
            severity: 'warning',
            field: 'answers',
            title: 'Uses "All/None of the above" option',
            detail: 'Psychometric best practice discourages "All/None of the above" especially when options are shuffled.'
          });
        }
      }
    }

    // 4. General Feedback check
    if (!feedbackPlain && qtype !== 'description') {
      warnings.push({
        code: 'MISSING_FEEDBACK',
        severity: 'warning',
        field: 'feedback',
        title: 'No General Feedback / Explanation',
        detail: 'Adding a brief rationale improves learning outcomes and speeds up peer review.'
      });
    }

    // 5. Khmer Spellcheck Gate
    if (spellReport && spellReport.errorCount > 0) {
      const flaggedWords = Array.from(
        new Set(
          (spellReport.tokens || [])
            .filter(t => !t.isValid && t.isKhmer)
            .map(t => t.text)
        )
      );
      warnings.push({
        code: 'KHMER_SPELLING_ERRORS',
        severity: 'warning',
        field: 'spelling',
        title: `${spellReport.errorCount} potential Khmer spelling issue(s)`,
        detail: flaggedWords.length > 0
          ? `Flagged words: ${flaggedWords.slice(0, 5).join(', ')}${flaggedWords.length > 5 ? '…' : ''}`
          : 'Review highlighted Khmer spelling suggestions before release.'
      });
    }

    // 6. Open Blocker Comments Gate
    if (openBlockerComments > 0) {
      blockers.push({
        code: 'OPEN_BLOCKER_COMMENTS',
        severity: 'blocker',
        field: 'comments',
        title: `${openBlockerComments} unresolved blocker comment(s)`,
        detail: 'Resolve all blocker review comments before approving or releasing this question.'
      });
    }

    // 7. Duplicate Question Detection across sibling pool
    if (stemPlain.length >= 15 && siblingQuestions.length > 0) {
      const myFamily = question.parent_id || question.id;
      const normMine = stemPlain.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      const duplicate = siblingQuestions.find(other => {
        const otherFamily = other.parent_id || other.id;
        if (myFamily && otherFamily === myFamily) return false;
        if (question.category_id && other.category_id && other.category_id !== question.category_id) return false;
        const normOther = this.stripHtml(other.question_text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        return normOther.length >= 15 && normOther === normMine;
      });
      if (duplicate) {
        warnings.push({
          code: 'DUPLICATE_QUESTION',
          severity: 'warning',
          field: 'duplicate',
          title: 'Potential duplicate question in bank',
          detail: `Matches existing question "${duplicate.name || duplicate.id}". Verify this is not a duplicate.`
        });
      }
    }

    // Calculate quality readiness score (0..100)
    const rawScore = 100 - blockers.length * 25 - warnings.length * 8;
    const score = Math.max(0, Math.min(100, rawScore));

    return {
      score,
      passed: blockers.length === 0,
      blockers,
      warnings
    };
  }

  /**
   * Simple LCS-based word diff for side-by-side Version Diff inspection
   */
  computeWordDiff(oldHtml: string | null | undefined, newHtml: string | null | undefined): DiffToken[] {
    const oldWords = this.stripHtml(oldHtml).split(/\s+/).filter(Boolean);
    const newWords = this.stripHtml(newHtml).split(/\s+/).filter(Boolean);

    const m = oldWords.length;
    const n = newWords.length;

    // Guard against huge essay inputs
    if (m * n > 250000) {
      const tokens: DiffToken[] = [];
      if (oldWords.length) tokens.push({ type: 'removed', text: oldWords.join(' ') });
      if (newWords.length) tokens.push({ type: 'added', text: newWords.join(' ') });
      return tokens;
    }

    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (oldWords[i] === newWords[j]) {
          dp[i][j] = 1 + dp[i + 1][j + 1];
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }

    const rawTokens: DiffToken[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (oldWords[i] === newWords[j]) {
        rawTokens.push({ type: 'equal', text: oldWords[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rawTokens.push({ type: 'removed', text: oldWords[i] });
        i++;
      } else {
        rawTokens.push({ type: 'added', text: newWords[j] });
        j++;
      }
    }
    while (i < m) rawTokens.push({ type: 'removed', text: oldWords[i++] });
    while (j < n) rawTokens.push({ type: 'added', text: newWords[j++] });

    // Merge adjacent tokens of the same type for clean rendering
    const merged: DiffToken[] = [];
    for (const t of rawTokens) {
      const last = merged[merged.length - 1];
      if (last && last.type === t.type) {
        last.text += ' ' + t.text;
      } else {
        merged.push({ ...t });
      }
    }
    return merged;
  }
}
