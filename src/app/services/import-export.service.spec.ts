import { describe, it, expect, beforeEach } from 'vitest';
import { ImportExportService } from './import-export.service';

describe('ImportExportService', () => {
  let service: ImportExportService;

  beforeEach(() => {
    service = new ImportExportService();
  });

  it('exports Moodle XML with fraction="100" for valid 100% MCQ answer keys', () => {
    const q = {
      id: 'q-xml-1',
      name: 'Capital of Cambodia',
      question_text: '<p>What is the capital of Cambodia?</p>',
      general_feedback: 'Phnom Penh is the capital.',
      qtype: 'multichoice',
      default_grade: 1,
      penalty: 0.3333333,
      metadata: { single: true, shuffleanswers: true, answernumbering: 'abc', tags: ['geography'] }
    };
    const answersMap = new Map<string, any[]>([
      [
        'q-xml-1',
        [
          { answer_text: 'Siem Reap', fraction: 0, feedback: '' },
          { answer_text: 'Phnom Penh', fraction: 100, feedback: 'Correct!' }
        ]
      ]
    ]);

    const xml = service.exportMoodleXML([q], answersMap, []);
    expect(xml).toContain('<question type="multichoice">');
    expect(xml).toContain('<answer fraction="100" format="html">');
    expect(xml).toContain('<answer fraction="0" format="html">');
    expect(xml).toContain('Phnom Penh');
  });

  it('exports GIFT format marking 100% answers with = and 0% distractors with ~', () => {
    const q = {
      id: 'q-gift-1',
      name: 'HTTP Port',
      question_text: 'What is the default HTTP port?',
      qtype: 'multichoice'
    };
    const answersMap = new Map<string, any[]>([
      [
        'q-gift-1',
        [
          { answer_text: '80', fraction: 100 },
          { answer_text: '21', fraction: 0 }
        ]
      ]
    ]);

    const gift = service.exportGIFT([q], answersMap);
    expect(gift).toContain('=80');
    expect(gift).toContain('~21');
  });

  it('parses Aiken MCQ text with proper 100 / 0 answer fractions', () => {
    const aiken = [
      'Which language runs natively in the browser?',
      'A. Python',
      'B. JavaScript',
      'C. Rust',
      'ANSWER: B'
    ].join('\n');

    const parsed = service.parseAiken(aiken);
    expect(parsed.length).toBe(1);
    expect(parsed[0].qtype).toBe('multichoice');
    expect(parsed[0].answers.find(a => a.answer_text.includes('JavaScript'))?.fraction).toBe(100);
    expect(parsed[0].answers.find(a => a.answer_text.includes('Python'))?.fraction).toBe(0);
  });

  it('exports ddimageortext with background base64 <file>, <drag>, and <drop> coordinates', () => {
    const sampleDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const q = {
      id: 'q-ddimg-1',
      name: 'Label CPU Parts',
      question_text: 'Drag each label onto the diagram.',
      qtype: 'ddimageortext',
      metadata: {
        image_url: sampleDataUri,
        bg_filename: 'cpu_diagram.png',
        ddimageortext_drops: [
          { draggroup: 1, infinite: false, xleft: 120, ytop: 45, hasDrop: true },
          { draggroup: 2, infinite: true, xleft: 260, ytop: 90, hasDrop: true },
        ],
      },
    };
    const answersMap = new Map<string, any[]>([
      [
        'q-ddimg-1',
        [
          { answer_text: 'ALU', fraction: 100, feedback: '1 | false', x: 120, y: 45 },
          { answer_text: 'Control Unit', fraction: 100, feedback: '2 | true', x: 260, y: 90 },
        ],
      ],
    ]);

    const xml = service.exportMoodleXML([q], answersMap, []);
    expect(xml).toContain('<question type="ddimageortext">');
    expect(xml).toContain('<file name="cpu_diagram.png" path="/" encoding="base64">iVBORw0KGgo');
    expect(xml).toContain('<draggroup>1</draggroup>');
    expect(xml).toContain('<draggroup>2</draggroup>');
    expect(xml).toContain('<infinite/>');
    expect(xml).toContain('<xleft>120</xleft>');
    expect(xml).toContain('<ytop>45</ytop>');
  });

  it('exports ddwtos with group and emits <infinite/> only when infinite is true', () => {
    const q = {
      id: 'q-ddwtos-1',
      name: 'Complete sentence',
      question_text: 'The [[1]] processes [[2]].',
      qtype: 'ddwtos',
      metadata: {
        ddwtos_options: [
          { group: 1, infinite: false },
          { group: 2, infinite: true },
        ],
      },
    };
    const answersMap = new Map<string, any[]>([
      [
        'q-ddwtos-1',
        [
          { answer_text: 'CPU', fraction: 100, feedback: '' },
          { answer_text: 'data', fraction: 100, feedback: '' },
        ],
      ],
    ]);

    const xml = service.exportMoodleXML([q], answersMap, []);
    expect(xml).toContain('<question type="ddwtos">');
    expect(xml).toContain('<group>1</group>');
    expect(xml).toContain('<group>2</group>');
    expect(xml).not.toContain('<infinite>0</infinite>');
    expect(xml.match(/<infinite\/>/g)?.length).toBe(1);
  });

  it('exports base64 question images as @@PLUGINFILE@@ with embedded <file> inside <questiontext>', () => {
    const sampleDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const q = {
      id: 'q-img-1',
      name: 'Identify Chart',
      question_text: 'What does this chart show?',
      qtype: 'multichoice',
      metadata: {
        image_url: sampleDataUri,
        image_filename: 'chart.png',
      },
    };
    const answersMap = new Map<string, any[]>([
      ['q-img-1', [{ answer_text: 'Growth', fraction: 100, feedback: '' }]],
    ]);

    const xml = service.exportMoodleXML([q], answersMap, []);
    expect(xml).toContain('@@PLUGINFILE@@/chart.png');
    expect(xml).toContain('<file name="chart.png" path="/" encoding="base64">iVBORw0KGgo');
  });
});
