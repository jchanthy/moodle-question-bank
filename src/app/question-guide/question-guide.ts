import { Component, signal, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { SupabaseService } from '../services/supabase.service';
import { BLOOM_LEVELS, QUALITY_RUBRIC_CRITERIA } from '../services/question-quality.service';

interface QuestionGuideItem {
  type: string;
  label: string;
  description: string;
  category: 'Standard' | 'Calculated' | 'Interactive' | 'Specialized';
  iconColor: string;
  icon: string;
}

@Component({
  selector: 'app-question-guide',
  standalone: true,
  imports: [CommonModule, RouterModule],
  templateUrl: './question-guide.html',
  styleUrl: './question-guide.css'
})
export class QuestionGuideComponent {
  supabaseService = inject(SupabaseService);
  activeSection = signal<'types' | 'import' | 'quality'>('types');
  readonly bloomLevels = BLOOM_LEVELS;
  readonly rubricCriteria = QUALITY_RUBRIC_CRITERIA;
  guides: QuestionGuideItem[] = [
    // Standard
    {
      type: 'multichoice',
      label: 'Multiple Choice',
      category: 'Standard',
      description: 'Students select one or more correct answers from a list. It can be configured for single or multiple correct responses and is versatile for assessing knowledge across topics.',
      iconColor: 'bg-blue-500',
      icon: '🔘'
    },
    {
      type: 'truefalse',
      label: 'True/False',
      category: 'Standard',
      description: 'A simple binary-choice question where students determine if a statement is true or false, ideal for quick concept checks.',
      iconColor: 'bg-green-500',
      icon: '✅'
    },
    {
      type: 'shortanswer',
      label: 'Short Answer',
      category: 'Standard',
      description: 'Requires a brief response, often a word or phrase. Multiple acceptable answers can be defined, and case sensitivity can be configured.',
      iconColor: 'bg-purple-500',
      icon: '✏️'
    },
    {
      type: 'numerical',
      label: 'Numerical',
      category: 'Standard',
      description: 'Students provide a numeric answer, which can include whole numbers, decimals, or fractions. Acceptable ranges can be set to allow minor variations.',
      iconColor: 'bg-orange-500',
      icon: '🔢'
    },
    {
      type: 'essay',
      label: 'Essay',
      category: 'Standard',
      description: 'Students write longer responses, which must be graded manually. Useful for assessing critical thinking and written communication.',
      iconColor: 'bg-red-500',
      icon: '📝'
    },
    {
      type: 'match',
      label: 'Matching',
      category: 'Standard',
      description: 'Students pair items from two lists, such as terms and definitions, to assess understanding of relationships.',
      iconColor: 'bg-indigo-500',
      icon: '🔗'
    },
    // Calculated
    {
      type: 'calculated',
      label: 'Calculated',
      category: 'Calculated',
      description: 'Similar to numerical questions, but numbers are randomly selected from a set when the quiz is taken, allowing individualized questions.',
      iconColor: 'bg-cyan-500',
      icon: '🧮'
    },
    {
      type: 'calculatedmulti',
      label: 'Calculated Multichoice',
      category: 'Calculated',
      description: 'Combines multiple choice with calculated values, where answer options can include formula results from randomly selected numbers.',
      iconColor: 'bg-emerald-500',
      icon: '🧮'
    },
    {
      type: 'calculatedsimple',
      label: 'Calculated Simple',
      category: 'Calculated',
      description: 'A simplified version of calculated questions with a more user-friendly interface for creating numerical formula-based questions.',
      iconColor: 'bg-lime-500',
      icon: '🧮'
    },
    // Interactive
    {
      type: 'ddwtos',
      label: 'Drag and Drop into Text',
      category: 'Interactive',
      description: 'Students fill in missing words or phrases by dragging them into the correct location in a text passage.',
      iconColor: 'bg-teal-500',
      icon: '📋'
    },
    {
      type: 'ddimageortext',
      label: 'Drag and Drop onto Image',
      category: 'Interactive',
      description: 'Students drag labels or markers onto specific areas of an image.',
      iconColor: 'bg-pink-500',
      icon: '🖼️'
    },
    {
      type: 'ddmarker',
      label: 'Drag and Drop Matching',
      category: 'Interactive',
      description: 'Extends the matching question type by allowing items to be dragged to match sub-questions.',
      iconColor: 'bg-rose-500',
      icon: '📌'
    },
    {
      type: 'ordering',
      label: 'Ordering',
      category: 'Interactive',
      description: 'Students arrange items in a correct sequence, useful for processes or chronological events.',
      iconColor: 'bg-amber-500',
      icon: '↕️'
    },
    {
      type: 'gapselect',
      label: 'Select Missing Words',
      category: 'Interactive',
      description: 'Students fill in missing words in a text passage by selecting them from embedded dropdown menus.',
      iconColor: 'bg-violet-500',
      icon: '🔠'
    },
    {
      type: 'gapfill',
      label: 'Gap Fill',
      category: 'Interactive',
      description: 'Fill-in-the-blank style questions. Words inside brackets [like this] become gaps. Supports drag-drop, dropdown, or text input with decoy answers.',
      iconColor: 'bg-emerald-600',
      icon: '📝'
    },
    // Specialized
    {
      type: 'multianswer',
      label: 'Embedded Answers (Cloze)',
      category: 'Specialized',
      description: 'Complex question type with embedded multiple choice, short answer, or numerical responses directly inside text passages.',
      iconColor: 'bg-indigo-600',
      icon: '🧩'
    },
    {
      type: 'coderunner',
      label: 'CodeRunner',
      category: 'Specialized',
      description: 'Allows students to write program code that is automatically graded by running tests in a sandbox environment.',
      iconColor: 'bg-gray-800',
      icon: '💻'
    },
    {
      type: 'multichoiceanswernone',
      label: 'All-or-Nothing Multiple Choice',
      category: 'Specialized',
      description: 'A variation of multiple choice where students must select all correct answers to receive full credit; any incorrect selection results in zero points.',
      iconColor: 'bg-yellow-600',
      icon: '❗'
    }
  ];

  get categories() {
    return ['Standard', 'Calculated', 'Interactive', 'Specialized'];
  }

  getGuidesByCategory(category: string) {
    return this.guides.filter(g => g.category === category);
  }

  copyPromptText() {
    const prompt = `Please convert my exam questions below to match the Moodle Question Bank DOCX structure.

Rules:
1. Output questions numbered: "1. Question text" (do not use bold or italic formatting for numbers).
2. Group them by Level headers if levels are specified (e.g. "Level 1:" or "Level 2:").
3. Multiple choice options must use the prefix style: "A). text", "B). text", "C). text", "D). text".
4. Add "Answer: [Correct Letter]" directly on the next line after options.

Here are the questions to convert:
[PASTE YOUR RAW QUESTIONS HERE]`;

    navigator.clipboard.writeText(prompt).then(() => {
      alert('AI Formatting Prompt copied to clipboard! You can now paste it into Gemini or ChatGPT.');
    });
  }
}
