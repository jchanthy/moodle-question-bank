import { describe, it, expect, beforeEach } from 'vitest';
import { QuestionQualityService } from './question-quality.service';

describe('QuestionQualityService', () => {
  let service: QuestionQualityService;

  beforeEach(() => {
    service = new QuestionQualityService();
  });

  describe('computeToggledFractions (0-100 Moodle percentage scale)', () => {
    it('sets toggled choice to 100 (never 1.0) and clears others for single-answer MCQ', () => {
      const choices = [
        { id: 'a1', fraction: 100 },
        { id: 'a2', fraction: 0 },
        { id: 'a3', fraction: 0 }
      ];

      const map = service.computeToggledFractions(choices, 'a2', true);
      expect(map.get('a1')).toBe(0);
      expect(map.get('a2')).toBe(100);
      expect(map.get('a3')).toBe(0);
    });

    it('redistributes 100% evenly across multiple correct options using Moodle allowed fractions', () => {
      const choices = [
        { id: 'a1', fraction: 100 },
        { id: 'a2', fraction: 0 },
        { id: 'a3', fraction: 0 },
        { id: 'a4', fraction: 0 }
      ];

      // Add 2nd correct option -> 50% each
      const map2 = service.computeToggledFractions(choices, 'a2', false);
      expect(map2.get('a1')).toBe(50);
      expect(map2.get('a2')).toBe(50);
      expect(map2.get('a3')).toBe(0);

      // Add 3rd correct option -> snapped to Moodle 33.33333% each
      const threeSource = [
        { id: 'a1', fraction: 50 },
        { id: 'a2', fraction: 50 },
        { id: 'a3', fraction: 0 }
      ];
      const map3 = service.computeToggledFractions(threeSource, 'a3', false);
      expect(map3.get('a1')).toBe(33.33333);
      expect(map3.get('a2')).toBe(33.33333);
      expect(map3.get('a3')).toBe(33.33333);
    });
  });

  describe('evaluateQuestionQuality (Pre-Flight Quality Gate)', () => {
    it('passes cleanly with score 100 for a well-formed MCQ', () => {
      const report = service.evaluateQuestionQuality({
        question: {
          id: 'q1',
          name: 'Memory Volatility',
          question_text: '<p>Which memory type loses all stored data when power is turned off?</p>',
          general_feedback: 'RAM is volatile memory; SSD and ROM retain data without power.',
          qtype: 'multichoice',
          category_id: 'cat-1',
          bloom_level: 'understand',
          metadata: { single: true }
        },
        answers: [
          { answer_text: 'RAM', fraction: 100 },
          { answer_text: 'ROM', fraction: 0 },
          { answer_text: 'SSD', fraction: 0 },
          { answer_text: 'HDD', fraction: 0 }
        ],
        openBlockerComments: 0
      });

      expect(report.passed).toBe(true);
      expect(report.score).toBe(100);
      expect(report.blockers.length).toBe(0);
      expect(report.warnings.length).toBe(0);
    });

    it('blocks release when corrupted 0-1 scale fraction (fraction = 1) is detected', () => {
      const report = service.evaluateQuestionQuality({
        question: {
          id: 'q2',
          name: 'Corrupted Key',
          question_text: '<p>What is the default HTTP port?</p>',
          general_feedback: 'HTTP uses port 80.',
          qtype: 'multichoice',
          category_id: 'cat-1',
          bloom_level: 'remember',
          metadata: { single: true }
        },
        answers: [
          { answer_text: '80', fraction: 1 },
          { answer_text: '443', fraction: 0 },
          { answer_text: '22', fraction: 0 }
        ]
      });

      expect(report.passed).toBe(false);
      expect(report.blockers.some(b => b.code === 'CORRUPTED_FRACTION_SCALE')).toBe(true);
    });

    it('blocks release when open blocker comments or duplicate choices exist', () => {
      const report = service.evaluateQuestionQuality({
        question: {
          id: 'q3',
          name: 'Duplicates & Blockers',
          question_text: '<p>Which protocol is used for secure web browsing?</p>',
          qtype: 'multichoice',
          category_id: 'cat-1',
          metadata: { single: true }
        },
        answers: [
          { answer_text: 'HTTPS', fraction: 100 },
          { answer_text: 'FTP', fraction: 0 },
          { answer_text: 'ftp', fraction: 0 }
        ],
        openBlockerComments: 2
      });

      expect(report.passed).toBe(false);
      expect(report.blockers.some(b => b.code === 'DUPLICATE_CHOICES')).toBe(true);
      expect(report.blockers.some(b => b.code === 'OPEN_BLOCKER_COMMENTS')).toBe(true);
    });

    it('flags Haladyna warnings for unbolded negative stems, All of the above, and duplicates', () => {
      const report = service.evaluateQuestionQuality({
        question: {
          id: 'q4',
          name: 'Negative Stem',
          question_text: '<p>Which of the following is NOT an operating system?</p>',
          qtype: 'multichoice',
          category_id: 'cat-1',
          metadata: { single: true }
        },
        answers: [
          { answer_text: 'Linux', fraction: 0 },
          { answer_text: 'Windows', fraction: 0 },
          { answer_text: 'Microsoft Word', fraction: 100 },
          { answer_text: 'All of the above', fraction: 0 }
        ],
        siblingQuestions: [
          {
            id: 'q-other',
            name: 'Existing Duplicate',
            question_text: 'Which of the following is NOT an operating system?',
            category_id: 'cat-1'
          }
        ]
      });

      expect(report.passed).toBe(true); // warnings do not hard-block
      expect(report.warnings.some(w => w.code === 'UNEMPHASIZED_NEGATIVE')).toBe(true);
      expect(report.warnings.some(w => w.code === 'ALL_OR_NONE_DISTRACTOR')).toBe(true);
      expect(report.warnings.some(w => w.code === 'DUPLICATE_QUESTION')).toBe(true);
      expect(report.warnings.some(w => w.code === 'MISSING_FEEDBACK')).toBe(true);
      expect(report.warnings.some(w => w.code === 'MISSING_BLOOM')).toBe(true);
    });
  });

  describe('computeWordDiff & computeContentHash', () => {
    it('highlights added and removed words between versions', () => {
      const tokens = service.computeWordDiff(
        '<p>RAM is permanent memory.</p>',
        '<p>RAM is volatile memory.</p>'
      );

      expect(tokens.some(t => t.type === 'removed' && t.text === 'permanent')).toBe(true);
      expect(tokens.some(t => t.type === 'added' && t.text === 'volatile')).toBe(true);
      expect(tokens.some(t => t.type === 'equal' && t.text.includes('RAM is'))).toBe(true);
    });

    it('produces identical content hashes regardless of HTML tags or option order', () => {
      const h1 = service.computeContentHash('<p>What is CPU?</p>', [{ answer_text: 'A' }, { answer_text: 'B' }]);
      const h2 = service.computeContentHash('What is CPU?', [{ answer_text: '<p>B</p>' }, { answer_text: 'A' }]);
      expect(h1).toBe(h2);
    });
  });
});
