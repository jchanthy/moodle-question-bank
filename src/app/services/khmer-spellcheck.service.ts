import { Injectable, signal } from '@angular/core';
import { Subject, Observable } from 'rxjs';

export interface SpellCheckToken {
  text: string;
  isKhmer: boolean;
  isValid: boolean;
  startIndex: number;
  endIndex: number;
  suggestions?: string[];
  primarySuggestion?: string | null;
}

export interface SpellCheckReport {
  tokens: SpellCheckToken[];
  errorCount: number;
}

export interface MptcTerm {
  no: number;
  khmer: string;
  khmerVariants: string[];
  english: string;
  french?: string;
  definition: string;
}

export interface SophatTermSource {
  term: string;
  ref?: string;
}

export interface SophatTerm {
  slug: string;
  english: string;
  group?: string;
  sources: Record<string, SophatTermSource>;
  inQuestions?: boolean;
  related?: string[];
}

const COMMON_2_CONSONANT_WORDS = new Set([
  'កក', 'ករ', 'កល', 'ជន', 'ជល', 'ដក', 'ដង', 'ដប', 'ថត', 'ថយ',
  'ទស', 'បទ', 'បរ', 'ផល', 'ពល', 'ភព', 'មក', 'យក', 'យស', 'រក',
  'រង', 'រថ', 'រស', 'សព', 'ហង', 'អក', 'អរ'
]);

@Injectable({
  providedIn: 'root'
})
export class KhmerSpellCheckService {
  private dictionary = new Set<string>();
  private customWords = new Set<string>();
  private ignoredWords = new Set<string>();
  
  // Fast length-indexed word buckets for sub-millisecond typo detection
  private wordsByLength = new Map<number, string[]>();

  // Word definitions (Chuon Nath + modern academic/technical terms)
  private definitions = new Map<string, string>();
  isDefinitionsLoaded = signal(false);
  isDefinitionsLoading = signal(false);

  // High-performance memoization cache (0ms lookup for repeated checks)
  private reportCache = new Map<string, SpellCheckReport>();
  private suggestionCache = new Map<string, string[]>();
  private readonly MAX_CACHE_SIZE = 300;

  isLoaded = signal(false);
  isLoading = signal(false);

  constructor() {
    this.initDictionaryChannel();
    this.initPipCloseListener();
    this.loadCustomDictionary();
    this.loadMptcGlossary();
    this.loadSophatTerms();
    this.loadDictionary().then(() => {
      // Load definitions in background once wordlist is active
      this.loadDefinitions();
    });
  }

  private loadCustomDictionary() {
    try {
      const stored = localStorage.getItem('khmer_custom_dictionary');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          parsed.forEach(w => this.customWords.add(w));
        }
      }
      const ignored = localStorage.getItem('khmer_ignored_words');
      if (ignored) {
        const parsed = JSON.parse(ignored);
        if (Array.isArray(parsed)) {
          parsed.forEach(w => this.ignoredWords.add(w));
        }
      }
    } catch (e) {
      console.warn('Failed to load custom dictionary from localStorage:', e);
    }
  }

  async loadDictionary(): Promise<void> {
    if (this.isLoaded() || this.isLoading()) return;
    this.isLoading.set(true);

    try {
      let response: Response;
      try {
        response = await fetch('data/khmer-words.json');
        if (!response.ok) {
          response = await fetch('/data/khmer-words.json');
        }
      } catch {
        response = await fetch('/data/khmer-words.json');
      }
      if (!response.ok) throw new Error(`Failed to fetch dictionary: ${response.status}`);
      const words: string[] = await response.json();
      
      const defaultTechTerms = [
        'វីគីភីឌា', 'វិគីភីឌា', 'វីគី', 'វិគី',
        'ជាក់ស្តែង', 'បញ្ញាសិប្បនិម្មិត', 'ម៉ូឌែល',
        'វេបសាយ', 'វេបសាយត៍', 'អ៊ីនធឺណេត',
        'ហាដវែរ', 'សូហ្វវែរ', 'អនឡាញ', 'អុហ្វឡាញ',
        'សាយប័រ', 'សន្តិសុខសាយប័រ', 'កូដឌីង', 'ប្រូក្រាម',
        'ប្រូក្រាមីង', 'ដេតាបេស', 'ដាតាបេស',
        'បណ្តាញសង្គម', 'បណ្ដាញសង្គម', 'ក្បួនដោះស្រាយ', 'ក្បួនវិធី',
        'ម៉ាស៊ីនរៀន', 'ការរៀនម៉ាស៊ីន', 'ស្មាតហ្វូន', 'ទូរស័ព្ទឆ្លាតវៃ',
        'តំណភ្ជាប់', 'ប្រភពបើកចំហ', 'ផ្ទាំងគ្រប់គ្រង', 'ពហុជ្រើសរើស',
        'សឺវើរ', 'អាល់ហ្គោរីត', 'អាល់ហ្គោរីធឹម', 'ឆាតបូត',
        'ប្រព័ន្ធប្រតិបត្តិការ', 'មីក្រូសូហ្វ', 'យូធូប', 'ហ្វេសប៊ុក',
        'កម្មវិធីរុករក', 'ម៉ាស៊ីនស្វែងរក', 'កុំព្យូទ័រយួរដៃ', 'ថាប្លែត',
        'អ៊ីនធឺហ្វេស', 'ដានីឡា', 'អ៊ិនធឺណិត', 'អ៊ិនធឺណែត',
        // Encryption, IT, and Modern Morphology terms
        'កូដនីយកម្ម', 'វិកូដនីយកម្ម', 'នីយកម្ម', 'នីយ', 'នីយភាព', 'អ៊ីវ៉ង់', 'អ៊ីវង់', 'អ៊ីមែល',
        'កូដនីយកម្មទិន្នន័យ', 'កូដសម្ងាត់', 'គន្លឹះសម្ងាត់', 'ហត្ថលេខាឌីជីថល',
        'ប្លុកឆេន', 'ពិធីការ', 'សុវត្ថិភាពព័ត៌មាន', 'រចនាសម្ព័ន្ធទិន្នន័យ',
        'វិស្វកម្មទិន្នន័យ', 'វិទ្យាសាស្ត្រទិន្នន័យ', 'វិស្វកម្មឃ្លាបញ្ជា',
        'ស្វ័យប្រវត្តិនីយកម្ម', 'ឌីជីថលនីយកម្ម', 'ទំនើបនីយកម្ម',
        'ស្តង់ដារនីយកម្ម', 'ប្រក្រតីនីយកម្ម', 'សកលភាវូបនីយកម្ម',
        'និម្មិតនីយកម្ម', 'ឯកជននីយកម្ម', 'កណ្តាលនីយកម្ម', 'វិមជ្ឈការនីយកម្ម',
        // Digital Ecosystem, Innovation, Startup, and Eco terminology
        'អេកូ', 'ប្រព័ន្ធអេកូ', 'ប្រព័ន្ធអេកូឌីជីថល', 'ប្រព័ន្ធអេកូឡូស៊ី',
        'អេកូប្រព័ន្ធ', 'អេកូទេសចរណ៍', 'បរិវត្តកម្មឌីជីថល', 'អក្ខរកម្មឌីជីថល',
        'នវានុវត្តន៍ឌីជីថល', 'ធុរកិច្ចឌីជីថល', 'ធុរកិច្ចបង្កើតថ្មី', 'ស្តាតអាប់',
        'ស្ដាតអាប់', 'ហ្វិនថេក', 'អេដថេក', 'ហេដ្ឋារចនាសម្ព័ន្ធឌីជីថល',
        'បញ្ញាសិប្បនិម្មិតបង្កើតមាតិកា', 'ទិន្នន័យធំ', 'គណនាក្លោដ', 'ក្លោដ',
        'វេទិកាឌីជីថល', 'សេដ្ឋកិច្ចឌីជីថល', 'សង្គមឌីជីថល', 'រដ្ឋាភិបាលឌីជីថល', 'ពលរដ្ឋឌីជីថល'
      ];
      for (const t of defaultTechTerms) {
        words.push(t);
      }

      const addWord = (w: string) => {
        if (!w || this.dictionary.has(w)) return;
        this.dictionary.add(w);
        const len = w.length;
        if (!this.wordsByLength.has(len)) {
          this.wordsByLength.set(len, []);
        }
        this.wordsByLength.get(len)!.push(w);
      };

      for (const w of words) {
        addWord(w);
        // Orthographic/homoglyph equivalence: ្ដ (coeng DA U+178A) and ្ត (coeng TA U+178F)
        // In Chuon Nath dictionary, words such as បណ្ដុះបណ្ដាល, ដូចម្ដេច, ម្ដាយ, ម្ដង, កណ្ដាល, ផ្ដល់, ប្ដី
        // are entered with ្ដ (Coeng Da), while modern typing predominantly uses ្ត (Coeng Ta).
        // Both are valid in standard Khmer writing and should not be flagged as typos.
        if (w.includes('\u17D2\u178A')) {
          addWord(w.replace(/\u17D2\u178A/g, '\u17D2\u178F'));
        } else if (w.includes('\u17D2\u178F')) {
          addWord(w.replace(/\u17D2\u178F/g, '\u17D2\u178A'));
        }
      }
      this.isLoaded.set(true);
    } catch (err) {
      console.error('Error loading Khmer dictionary:', err);
    } finally {
      this.isLoading.set(false);
    }
  }

  async loadDefinitions(): Promise<void> {
    if (this.isDefinitionsLoaded() || this.isDefinitionsLoading()) return;
    this.isDefinitionsLoading.set(true);

    try {
      let response: Response;
      try {
        response = await fetch('data/khmer-definitions.json');
        if (!response.ok) {
          response = await fetch('/data/khmer-definitions.json');
        }
      } catch {
        response = await fetch('/data/khmer-definitions.json');
      }
      if (!response.ok) throw new Error(`Failed to fetch definitions: ${response.status}`);
      const data: Record<string, string> = await response.json();
      for (const [k, v] of Object.entries(data)) {
        this.definitions.set(k, v);
      }
      this.isDefinitionsLoaded.set(true);
    } catch (err) {
      console.warn('Could not load Khmer definitions:', err);
    } finally {
      this.isDefinitionsLoading.set(false);
    }
  }

  getDefinition(word: string): string | null {
    if (!word) return null;
    const clean = this.cleanKhmer(word);
    if (!clean) return null;

    if (this.definitions.has(clean)) {
      return this.definitions.get(clean)!;
    }

    // Homoglyph equivalence: ្ដ (coeng DA) <-> ្ត (coeng TA)
    if (clean.includes('\u17D2\u178A')) {
      const alt = clean.replace(/\u17D2\u178A/g, '\u17D2\u178F');
      if (this.definitions.has(alt)) return this.definitions.get(alt)!;
    }
    if (clean.includes('\u17D2\u178F')) {
      const alt = clean.replace(/\u17D2\u178F/g, '\u17D2\u178A');
      if (this.definitions.has(alt)) return this.definitions.get(alt)!;
    }

    // Orthographic equivalence: អ៊ី <-> អ៉ី
    if (clean.includes('\u17A2\u17CA\u17B8')) {
      const alt = clean.replace(/\u17A2\u17CA\u17B8/g, '\u17A2\u17C9\u17B8');
      if (this.definitions.has(alt)) return this.definitions.get(alt)!;
    }
    if (clean.includes('\u17A2\u17C9\u17B8')) {
      const alt = clean.replace(/\u17A2\u17C9\u17B8/g, '\u17A2\u17CA\u17B8');
      if (this.definitions.has(alt)) return this.definitions.get(alt)!;
    }

    // Khmer prefix resolution (Nominalizers & qualifiers)
    const prefixes = ['ការ', 'ភាព', 'អ្នក', 'មិន', 'ឥត', 'សេចក្តី', 'សេចក្ដី'];
    for (const p of prefixes) {
      if (clean.startsWith(p) && clean.length > p.length + 1) {
        const root = clean.substring(p.length);
        if (this.definitions.has(root)) {
          return `[${p}+] ` + this.definitions.get(root)!;
        }
      }
    }

    // Lazy load definitions if requested and not loaded yet
    if (!this.isDefinitionsLoaded() && !this.isDefinitionsLoading()) {
      this.loadDefinitions();
    }

    return null;
  }

  // Official MPTC Technical Glossary
  private mptcTerms: MptcTerm[] = [];
  private mptcIndex = new Map<string, MptcTerm>();
  isMptcLoaded = signal(false);

  async loadMptcGlossary(): Promise<void> {
    if (this.isMptcLoaded()) return;
    try {
      let res: Response;
      try {
        res = await fetch('data/mptc-glossary.json');
        if (!res.ok) res = await fetch('/data/mptc-glossary.json');
      } catch {
        res = await fetch('/data/mptc-glossary.json');
      }
      if (res.ok) {
        const terms: MptcTerm[] = await res.json();
        this.mptcTerms = terms;
        for (const t of terms) {
          if (t.khmer) this.mptcIndex.set(this.cleanKhmer(t.khmer).toLowerCase(), t);
          if (t.khmerVariants && Array.isArray(t.khmerVariants)) {
            for (const v of t.khmerVariants) {
              const cv = this.cleanKhmer(v).toLowerCase();
              this.mptcIndex.set(cv, t);
              // Also index homoglyph variants (្ដ <-> ្ត and អ៊ី <-> អ៉ី)
              if (cv.includes('\u17D2\u178A')) this.mptcIndex.set(cv.replace(/\u17D2\u178A/g, '\u17D2\u178F'), t);
              if (cv.includes('\u17D2\u178F')) this.mptcIndex.set(cv.replace(/\u17D2\u178F/g, '\u17D2\u178A'), t);
              if (cv.includes('\u17A2\u17CA\u17B8')) this.mptcIndex.set(cv.replace(/\u17A2\u17CA\u17B8/g, '\u17A2\u17C9\u17B8'), t);
              if (cv.includes('\u17A2\u17C9\u17B8')) this.mptcIndex.set(cv.replace(/\u17A2\u17C9\u17B8/g, '\u17A2\u17CA\u17B8'), t);
            }
          }
          if (t.english) {
            this.mptcIndex.set(t.english.toLowerCase().trim(), t);
          }
          if (t.french) {
            this.mptcIndex.set(t.french.toLowerCase().trim(), t);
          }
        }
        this.isMptcLoaded.set(true);
      }
    } catch (e) {
      console.warn('Could not load MPTC glossary:', e);
    }
  }

  findMptcTerm(word: string): MptcTerm | null {
    if (!word) return null;
    const clean = this.cleanKhmer(word).toLowerCase();
    if (this.mptcIndex.has(clean)) {
      return this.mptcIndex.get(clean)!;
    }
    // Try without leading/trailing non-word chars
    const stripped = clean.replace(/^[^\u1780-\u17FF\w]+|[^\u1780-\u17FF\w]+$/g, '');
    return this.mptcIndex.get(stripped) || null;
  }

  getAllMptcTerms(): MptcTerm[] {
    return this.mptcTerms;
  }

  searchMptcGlossary(query: string): MptcTerm[] {
    if (!query || !query.trim()) return this.mptcTerms.slice(0, 30);
    const q = this.cleanKhmer(query).toLowerCase();
    return this.mptcTerms.filter(t => 
      t.khmer.toLowerCase().includes(q) ||
      (t.english && t.english.toLowerCase().includes(q)) ||
      (t.french && t.french.toLowerCase().includes(q)) ||
      (t.definition && t.definition.toLowerCase().includes(q)) ||
      (t.khmerVariants && t.khmerVariants.some(v => v.toLowerCase().includes(q)))
    ).slice(0, 30);
  }

  // Sophat.Space English-to-Khmer Digital Terms
  private sophatTerms: SophatTerm[] = [];
  private sophatIndex = new Map<string, SophatTerm>();
  isSophatLoaded = signal(false);

  async loadSophatTerms(): Promise<void> {
    if (this.isSophatLoaded()) return;
    try {
      let res: Response;
      try {
        res = await fetch('data/sophat-terms.json');
        if (!res.ok) res = await fetch('/data/sophat-terms.json');
      } catch {
        res = await fetch('/data/sophat-terms.json');
      }
      if (res.ok) {
        const terms: SophatTerm[] = await res.json();
        this.sophatTerms = terms;
        for (const t of terms) {
          if (t.slug) {
            this.sophatIndex.set(t.slug.toLowerCase().trim(), t);
          }
          if (t.english) {
            const enKey = t.english.toLowerCase().trim();
            this.sophatIndex.set(enKey, t);
            // Also index normalized alphanumeric key without punctuation/hyphens
            const normKey = enKey.replace(/[^a-z0-9]/g, '');
            if (normKey && !this.sophatIndex.has(normKey)) {
              this.sophatIndex.set(normKey, t);
            }
          }
          if (t.sources) {
            for (const s of Object.values(t.sources)) {
              if (s && s.term) {
                const khKey = this.cleanKhmer(s.term).toLowerCase();
                if (khKey) {
                  this.sophatIndex.set(khKey, t);
                  // Also index homoglyph variants
                  if (khKey.includes('\u17D2\u178A')) this.sophatIndex.set(khKey.replace(/\u17D2\u178A/g, '\u17D2\u178F'), t);
                  if (khKey.includes('\u17D2\u178F')) this.sophatIndex.set(khKey.replace(/\u17D2\u178F/g, '\u17D2\u178A'), t);
                  if (khKey.includes('\u17A2\u17CA\u17B8')) this.sophatIndex.set(khKey.replace(/\u17A2\u17CA\u17B8/g, '\u17A2\u17C9\u17B8'), t);
                  if (khKey.includes('\u17A2\u17C9\u17B8')) this.sophatIndex.set(khKey.replace(/\u17A2\u17C9\u17B8/g, '\u17A2\u17CA\u17B8'), t);
                }
              }
            }
          }
        }
        this.isSophatLoaded.set(true);
      }
    } catch (e) {
      console.warn('Could not load Sophat terms:', e);
    }
  }

  findSophatTerm(word: string): SophatTerm | null {
    if (!word) return null;
    const raw = word.trim().toLowerCase();
    if (this.sophatIndex.has(raw)) return this.sophatIndex.get(raw)!;

    const clean = this.cleanKhmer(word).toLowerCase();
    if (this.sophatIndex.has(clean)) return this.sophatIndex.get(clean)!;

    const stripped = raw.replace(/^[^\w\u1780-\u17FF]+|[^\w\u1780-\u17FF]+$/g, '');
    if (this.sophatIndex.has(stripped)) return this.sophatIndex.get(stripped)!;

    const norm = raw.replace(/[^a-z0-9]/g, '');
    if (norm && this.sophatIndex.has(norm)) return this.sophatIndex.get(norm)!;

    return null;
  }

  getSophatUrl(termOrSlug: string): string {
    const term = this.findSophatTerm(termOrSlug);
    const slug = term?.slug || termOrSlug.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    return `https://sophat.space/khmer-terms/${encodeURIComponent(slug)}`;
  }

  private dictChannel: BroadcastChannel | null = null;
  private dictWindow: Window | null = null;
  private pipWindow: any = null;
  private replacementSubject = new Subject<{ typo: string; replacement: string }>();
  public replacement$: Observable<{ typo: string; replacement: string }> = this.replacementSubject.asObservable();

  private initPipCloseListener(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('message', (event) => {
        if (event?.data === 'close_dict_pip') {
          try {
            if (this.pipWindow && !this.pipWindow.closed) {
              this.pipWindow.close();
              this.pipWindow = null;
            }
          } catch (e) {}
        }
      });
    }
  }

  private initDictionaryChannel(): void {
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        if (!this.dictChannel) {
          this.dictChannel = new BroadcastChannel('khmer_dict_sync');
        }
        this.dictChannel.onmessage = (event) => {
          if (event?.data?.action === 'replace_typo' && event.data.replacement) {
            this.replacementSubject.next({
              typo: event.data.typo ? event.data.typo.trim() : '',
              replacement: event.data.replacement.trim()
            });
          }
        };
      }
    } catch (e) {}
  }

  getDictionaryUrl(word: string, questionContext?: string, typo?: string): string {
    const clean = this.cleanKhmer(word) || word.trim();
    let url = `/dictionary?word=${encodeURIComponent(clean)}`;
    if (questionContext && questionContext.trim()) {
      const cleanQ = questionContext.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      url += `&q=${encodeURIComponent(cleanQ)}`;
    }
    if (typo && typo.trim()) {
      url += `&typo=${encodeURIComponent(typo.trim())}`;
    }
    return url;
  }

  sendReplacement(typo: string, replacement: string): void {
    const cleanTypo = typo?.trim() || '';
    const cleanRepl = replacement?.trim() || '';
    if (!cleanRepl) return;
    try {
      if (!this.dictChannel) {
        this.initDictionaryChannel();
      }
      this.dictChannel?.postMessage({
        action: 'replace_typo',
        typo: cleanTypo,
        replacement: cleanRepl
      });
      // Also emit locally in case sender and receiver share this service instance
      this.replacementSubject.next({ typo: cleanTypo, replacement: cleanRepl });
    } catch (e) {}
  }

  async openDictionary(wordOrUrl: string, event?: Event, questionContext?: string, typo?: string): Promise<void> {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }

    let raw = wordOrUrl.trim();
    if (raw.startsWith('http')) {
      try {
        const u = new URL(raw);
        const param = u.searchParams.get('word');
        if (param) {
          raw = param;
        } else {
          raw = decodeURIComponent(u.pathname.replace(/^\//, '').replace(/^word\//, ''));
        }
      } catch (e) {
        raw = raw.replace(/^https?:\/\/[^\/]+\//, '');
      }
    } else if (raw.startsWith('/dictionary?')) {
      try {
        const u = new URL(raw, 'http://localhost');
        const param = u.searchParams.get('word');
        if (param) raw = param;
      } catch (e) {}
    }
    const cleanWord = this.cleanKhmer(raw) || raw;
    const targetUrl = this.getDictionaryUrl(cleanWord, questionContext, typo);

    // 1. Send live update to existing window if already listening
    try {
      if (!this.dictChannel) {
        this.dictChannel = new BroadcastChannel('khmer_dict_sync');
      }
      this.dictChannel.postMessage({
        word: cleanWord,
        question: questionContext || '',
        typo: typo || ''
      });
    } catch (e) {}

    // Calculate optimal popup dimensions docked to top-right
    let winW = 560;
    let winH = 820;
    let winLeft = 0;
    let winTop = 30;
    let windowFeatures = '';
    try {
      const screenW = window.screen ? window.screen.availWidth : 1280;
      const screenH = window.screen ? window.screen.availHeight : 800;
      winW = Math.min(560, Math.floor(screenW * 0.48));
      winH = Math.min(840, screenH - 60);
      winLeft = Math.max(0, screenW - winW - 10);
      winTop = 30;
      windowFeatures = `width=${winW},height=${winH},left=${winLeft},top=${winTop},resizable=yes,scrollbars=yes,status=no,toolbar=no,menubar=no`;
    } catch (e) {}

    // 2. ALWAYS-ON-TOP: Document Picture-in-Picture API (Chrome / Edge 116+)
    // Keeps the dictionary window stay on top while user edits questions without hiding behind the main window
    if (typeof window !== 'undefined' && 'documentPictureInPicture' in window) {
      try {
        if (this.pipWindow && !this.pipWindow.closed) {
          const iframe = this.pipWindow.document.querySelector('iframe');
          if (iframe) {
            iframe.src = targetUrl;
          }
          this.pipWindow.document.title = `📖 វចនានុក្រមខ្មែរ - ${cleanWord}`;
          this.pipWindow.focus();
          return;
        }

        const pip = (window as any).documentPictureInPicture;
        if (pip && typeof pip.requestWindow === 'function') {
          const pipWin = await pip.requestWindow({
            width: winW,
            height: winH
          });
          this.pipWindow = pipWin;

          pipWin.document.title = `📖 វចនានុក្រមខ្មែរ - ${cleanWord}`;

          pipWin.document.documentElement.style.margin = '0';
          pipWin.document.documentElement.style.padding = '0';
          pipWin.document.documentElement.style.height = '100%';
          pipWin.document.documentElement.style.overflow = 'hidden';

          pipWin.document.body.style.margin = '0';
          pipWin.document.body.style.padding = '0';
          pipWin.document.body.style.height = '100%';
          pipWin.document.body.style.overflow = 'hidden';
          pipWin.document.body.style.backgroundColor = '#f1f5f9';

          const iframe = pipWin.document.createElement('iframe');
          iframe.src = targetUrl;
          iframe.style.width = '100%';
          iframe.style.height = '100%';
          iframe.style.border = 'none';
          iframe.style.display = 'block';
          iframe.allow = 'clipboard-read; clipboard-write';

          pipWin.document.body.appendChild(iframe);

          pipWin.addEventListener('pagehide', () => {
            this.pipWindow = null;
          });

          return;
        }
      } catch (pipErr) {
        console.warn('Document Picture-in-Picture failed or unavailable, falling back to popup window:', pipErr);
      }
    }

    // 3. Fallback: Reuse standard popup window if active
    try {
      if (this.dictWindow && !this.dictWindow.closed) {
        this.dictWindow.location.href = targetUrl;
        this.dictWindow.focus();
        return;
      }
    } catch (e) {}

    // 4. Open or target the single reusable window named 'khmerdict_window'
    try {
      this.dictWindow = window.open(targetUrl, 'khmerdict_window', windowFeatures);
      if (this.dictWindow) {
        this.dictWindow.focus();
      }
    } catch (e) {
      window.open(targetUrl, 'khmerdict_window');
    }
  }

  addToCustomDictionary(word: string) {
    const clean = this.cleanKhmer(word);
    if (!clean) return;
    this.customWords.add(clean);
    this.reportCache.clear();
    this.suggestionCache.clear();
    try {
      localStorage.setItem('khmer_custom_dictionary', JSON.stringify(Array.from(this.customWords)));
    } catch (e) {
      console.warn('Failed to save custom dictionary:', e);
    }
  }

  ignoreWord(word: string) {
    const clean = this.cleanKhmer(word);
    if (clean) {
      this.ignoredWords.add(clean);
      this.reportCache.clear();
      this.suggestionCache.clear();
      try {
        localStorage.setItem('khmer_ignored_words', JSON.stringify(Array.from(this.ignoredWords)));
      } catch (e) {
        console.warn('Failed to save ignored words:', e);
      }
    }
  }

  /**
   * Checks if a word is valid.
   * Handles:
   * 1. Direct dictionary matches
   * 2. Repetition signs 'ៗ' (e.g. ឆាប់ៗ, ឆាប់ៗៗ)
   * 3. Single consonants in continuous text
   */
  isWordValid(word: string, isIsolated: boolean = false): boolean {
    const clean = this.cleanKhmer(word);
    if (!clean) return true;
    if (this.customWords.has(clean) || this.ignoredWords.has(clean)) return true;

    // Single consonants (ក, ខ, ..., អ) are almost never standalone words inside continuous text
    if (!isIsolated && clean.length === 1 && /[\u1780-\u17A2]/.test(clean)) {
      return false;
    }

    if (this.dictionary.has(clean)) return true;

    // Homoglyph equivalence fallback: ្ដ (coeng DA) <-> ្ត (coeng TA)
    if (clean.includes('\u17D2\u178A') && this.dictionary.has(clean.replace(/\u17D2\u178A/g, '\u17D2\u178F'))) return true;
    if (clean.includes('\u17D2\u178F') && this.dictionary.has(clean.replace(/\u17D2\u178F/g, '\u17D2\u178A'))) return true;

    // Morphological suffix: -នីយកម្ម (-ization / -fication) e.g. កូដនីយកម្ម, ទំនើបនីយកម្ម
    if (clean.endsWith('នីយកម្ម') && clean.length > 7) {
      const base = clean.slice(0, -7);
      if (this.dictionary.has(base) || this.customWords.has(base) || this.isWordValid(base, true)) {
        return true;
      }
    }

    // Morphological suffix: -នីយភាព (-bility)
    if (clean.endsWith('នីយភាព') && clean.length > 6) {
      const base = clean.slice(0, -6);
      if (this.dictionary.has(base) || this.customWords.has(base) || this.isWordValid(base, true)) {
        return true;
      }
    }

    // Morphological prefix: វិ- (e.g. វិកូដនីយកម្ម = Decryption)
    if (clean.startsWith('វិ') && clean.length > 2) {
      const base = clean.slice(2);
      if (this.dictionary.has(base) || this.customWords.has(base) || this.isWordValid(base, true)) {
        return true;
      }
    }

    // Support Khmer repetition sign 'ៗ' (U+17D7)
    // Rules:
    // 1. Multiple repetition signs (e.g. ឆាប់ៗៗ, ៗៗ) are grammatically incorrect in Khmer orthography
    // 2. Exactly one 'ៗ' at the end of a valid word (e.g. ឆាប់ៗ) is valid
    if (clean.includes('\u17D7')) {
      if (/\u17D7{2,}/.test(clean)) {
        return false;
      }
      if (clean === '\u17D7' || !clean.endsWith('\u17D7')) {
        return false;
      }
      const baseWord = clean.slice(0, -1);
      if (baseWord && (this.dictionary.has(baseWord) || this.customWords.has(baseWord))) {
        return true;
      }
      return false;
    }

    return false;
  }

  cleanKhmer(str: string): string {
    if (!str) return '';
    return str
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      // Canonical Khmer Unicode order: Coeng cluster(s) before dependent vowels
      // e.g. តិ្ត (ត+ិ+្+ត) -> ត្តិ (ត+្+ត+ិ) such as in ប្រតិបតិ្តការ -> ប្រតិបត្តិការ
      .replace(/([\u17B6-\u17C5])((?:\u17D2[\u1780-\u17A2])+)/g, (m, v, coeng) => coeng + v)
      // Canonical Khmer Unicode order: diacritics (triisap/muusikatoan) before vowel signs
      .replace(/([\u17B6-\u17C5])([\u17C9\u17CA])/g, (m, v, d) => d + v)
      .trim();
  }

  private getClusterBoundaries(str: string): number[] {
    const boundaries: number[] = [0];
    let i = 0;
    while (i < str.length) {
      i++;
      while (i < str.length) {
        const ch = str[i];
        if (ch === '\u17D2') {
          i += 2;
        } else if (/[\u17B6-\u17D3\u17DD]/.test(ch)) {
          i++;
        } else {
          break;
        }
      }
      boundaries.push(Math.min(i, str.length));
    }
    return Array.from(new Set(boundaries)).sort((a, b) => a - b);
  }

  /**
   * Ultra-fast nearest dictionary candidate check using indexed buckets
   */
  private getNearestDistance(candidate: string): number {
    const len = candidate.length;
    let minD = 99;
    const candidates = [
      ...(this.wordsByLength.get(len) || []),
      ...(this.wordsByLength.get(len - 1) || []),
      ...(this.wordsByLength.get(len + 1) || [])
    ];

    for (const w of candidates) {
      if (w[0] === candidate[0]) {
        const d = this.levenshtein(candidate, w);
        if (d < minD) minD = d;
        if (minD <= 1) return minD;
      }
    }
    return minD;
  }

  private isFastTypoCandidate(sub: string): boolean {
    if (sub.includes('្ត') || sub.includes('្ដ')) {
      const swapped = sub.includes('្ត')
        ? sub.replace(/្ត/g, '្ដ')
        : sub.replace(/្ដ/g, '្ត');
      if (this.isWordValid(swapped, false)) return true;
    }
    if (sub.includes('\u17CB') || sub.includes('\u17C9')) {
      const swapped = sub.includes('\u17CB')
        ? sub.replace('\u17CB', '\u17C9')
        : sub.replace('\u17C9', '\u17CB');
      if (this.isWordValid(swapped, false)) return true;
    }
    if (sub.includes('ំ')) {
      const swapped = sub.replace(/([ក-អ])ំ([ក-អ])/g, (m, c1, c2) => c1 + 'ម្' + c2);
      if (this.isWordValid(swapped, false)) return true;
    }
    if (sub.includes('្ត្រ') || sub.includes('្រ្ត')) {
      const swapped = sub.includes('្ត្រ')
        ? sub.replace(/្ត្រ/g, '្រ្ត')
        : sub.replace(/្រ្ត/g, '្ត្រ');
      if (this.isWordValid(swapped, false)) return true;
    }
    // Rule F: Vowel U + Vowel II mistyped for Triisap + Vowel II (e.g. អុីមែល -> អ៊ីមែល, សុី -> ស៊ី)
    if (sub.includes('\u17BB\u17B8') || sub.includes('\u17B8\u17BB')) {
      const swapped = sub.replace(/\u17BB\u17B8|\u17B8\u17BB/g, '\u17CA\u17B8');
      if (this.isWordValid(swapped, false)) return true;
    }
    // Rule G: Missing Triisap on initial អ before vowel II (e.g. អីមែល -> អ៊ីមែល, អីនធឺណិត -> អ៊ីនធឺណិត)
    if (sub.startsWith('\u17A2\u17B8')) {
      const swapped = '\u17A2\u17CA\u17B8' + sub.slice(2);
      if (this.isWordValid(swapped, false)) return true;
    }
    // Rule H: Accidental extra vowel 'ិ' before Tandakhat '៍' (e.g. អក្សរសិល្បិ៍ -> អក្សរសិល្ប៍)
    if (sub.includes('\u17B7\u17CD')) {
      const withoutI = sub.replace(/\u17B7\u17CD/g, '\u17CD');
      if (this.isWordValid(withoutI, false)) return true;
    }
    // Rule I: Common academic typos (e.g. ចេនា -> ចេតនា)
    if (sub === 'ចេនា') {
      return true;
    }
    // Rule J: Out-of-order vowel-coeng sequence (e.g. តិ្ត -> ត្តិ)
    if (/[\u17B6-\u17C5](?:\u17D2[\u1780-\u17A2])+/.test(sub)) {
      const swapped = sub.replace(/([\u17B6-\u17C5])((?:\u17D2[\u1780-\u17A2])+)/g, (m, v, coeng) => coeng + v);
      if (this.isWordValid(swapped, false)) return true;
    }
    // Rule K: Missing 'រ' in ដំណើរ (e.g. ដំណើ -> ដំណើរ, ដំណើការ -> ដំណើរការ)
    if (sub.startsWith('ដំណើ')) {
      const withRo = sub.replace(/^ដំណើ/, 'ដំណើរ');
      if (this.isWordValid(withRo, false)) return true;
    }
    // Rule L: Windows OS loanword typos (e.g. វិនដូ, វិនដូរ, វីនដូរ -> វីនដូ)
    if (sub === 'វិនដូ' || sub === 'វិនដូរ' || sub === 'វីនដូរ') {
      return true;
    }
    // Rule M: Internet typo variations (e.g. អ៊ីនធើណិត, អ៉ីនធើណិត, អ៊ីនធឺណែត, អ៊ីនធើណែត -> អ៊ីនធឺណិត)
    if (/^(\u17A2[\u17CA\u17C9\u17BB\u17B7\u17B8\u17D2]*ន)?ធ[ើឺ]ណ[ិតែេ]ត?$/.test(sub) || sub === 'ធើណិត' || sub === 'ធើណែត' || sub === 'ធឺណែត') {
      return true;
    }
    return false;
  }

  /**
   * Segments and analyzes a block of text into tokens with high speed (<5ms).
   */
  checkText(text: string): SpellCheckReport {
    if (!text || !this.isLoaded()) {
      return { 
        tokens: [{ text: text || '', isKhmer: false, isValid: true, startIndex: 0, endIndex: text?.length || 0 }], 
        errorCount: 0 
      };
    }

    if (this.reportCache.has(text)) {
      return this.reportCache.get(text)!;
    }

    // Split into Non-Word vs continuous Khmer word blocks
    // Split into Non-Word vs continuous Khmer word blocks
    // Canonical Khmer Unicode reordering to prevent out-of-order typing (e.g. តិ្ត -> ត្តិ) from falsely flagging words
    // Length is strictly preserved so start and end indices in the original text remain identical.
    const normalizedText = text
      .replace(/([\u17B6-\u17C5])((?:\u17D2[\u1780-\u17A2])+)/g, (m, v, coeng) => coeng + v)
      .replace(/([\u17B6-\u17C5])([\u17C9\u17CA])/g, (m, v, d) => d + v);

    // Khmer word letters: \u1780-\u17D3, \u17D7 (ៗ), and \u17DD (excludes punctuation like ។ ៖ and digits)
    const blocks: { text: string; isKhmer: boolean; startIndex: number; endIndex: number }[] = [];
    let i = 0;
    while (i < normalizedText.length) {
      const ch = normalizedText[i];
      const isWordChar = /[\u1780-\u17D3\u17D7\u17DD]/.test(ch);

      if (!isWordChar) {
        let nonWord = '';
        const start = i;
        while (i < normalizedText.length && !/[\u1780-\u17D3\u17D7\u17DD]/.test(normalizedText[i])) {
          nonWord += normalizedText[i];
          i++;
        }
        blocks.push({ text: nonWord, isKhmer: false, startIndex: start, endIndex: i });
      } else {
        let wordBlock = '';
        const start = i;
        while (i < normalizedText.length && /[\u1780-\u17D3\u17D7\u17DD]/.test(normalizedText[i])) {
          wordBlock += normalizedText[i];
          i++;
        }
        blocks.push({ text: wordBlock, isKhmer: true, startIndex: start, endIndex: i });
      }
    }

    const finalTokens: SpellCheckToken[] = [];
    let errorCount = 0;

    for (const block of blocks) {
      if (!block.isKhmer) {
        finalTokens.push({
          text: block.text,
          isKhmer: false,
          isValid: true,
          startIndex: block.startIndex,
          endIndex: block.endIndex
        });
        continue;
      }

      const bText = block.text;
      const b = this.getClusterBoundaries(bText);
      const n = b.length;

      const dp = new Array<number>(n).fill(Infinity);
      const parent = new Array<number>(n).fill(0);
      dp[0] = 0;

      for (let c = 0; c < n; c++) {
        if (dp[c] === Infinity) continue;

        // 1. Try valid dictionary words (up to 8 clusters)
        for (let j = c + 1; j < Math.min(n, c + 9); j++) {
          const sub = bText.substring(b[c], b[j]);
          if (this.isWordValid(sub, bText.length === sub.length)) {
            const cost = 1 / ((j - c) * (j - c));
            if (dp[c] + cost < dp[j]) {
              dp[j] = dp[c] + cost;
              parent[j] = c;
            }
          }
        }

        // 2. Fast candidate typo check using indexed bucket lookup (dist <= 1)
        for (let j = c + 2; j < Math.min(n, c + 9); j++) {
          const sub = bText.substring(b[c], b[j]);
          if (!this.isWordValid(sub, false)) {
            // Check multi-lekhto (e.g. ឆាប់ៗៗ -> base word ឆាប់ is valid)
            const multiLekhto = sub.match(/^(.+?)(\u17D7{2,})$/);
            if (multiLekhto && (this.dictionary.has(multiLekhto[1]) || this.customWords.has(multiLekhto[1]))) {
              const cost = 1.4;
              if (dp[c] + cost < dp[j]) {
                dp[j] = dp[c] + cost;
                parent[j] = c;
              }
              continue;
            }

            // Also check duplicated trailing consonant (e.g. យើងង -> យើង)
            const doubleMatch = sub.match(/^(.+)([\u1780-\u17A2])\2$/);
            if (doubleMatch && this.isWordValid(doubleMatch[1] + doubleMatch[2], false)) {
              const cost = 1.8;
              if (dp[c] + cost < dp[j]) {
                dp[j] = dp[c] + cost;
                parent[j] = c;
              }
            } else if (this.isFastTypoCandidate(sub)) {
              const cost = 2.0 / (j - c);
              if (dp[c] + cost < dp[j]) {
                dp[j] = dp[c] + cost;
                parent[j] = c;
              }
            }
          }
        }

        // 3. Fallback: single cluster progression
        const fallbackCost = 15;
        if (c + 1 < n && dp[c] + fallbackCost < dp[c + 1]) {
          dp[c + 1] = dp[c] + fallbackCost;
          parent[c + 1] = c;
        }
      }

      // Reconstruct segment path
      const blockTokens: SpellCheckToken[] = [];
      let curr = n - 1;
      while (curr > 0) {
        const prev = parent[curr];
        const sub = bText.substring(b[prev], b[curr]);
        const isValid = this.isWordValid(sub, bText.length === sub.length);
        blockTokens.unshift({
          text: sub,
          isKhmer: true,
          isValid,
          startIndex: block.startIndex + b[prev],
          endIndex: block.startIndex + b[curr]
        });
        curr = prev;
      }

      // Merge adjacent invalid tokens into single error entity
      for (const t of blockTokens) {
        const last = finalTokens[finalTokens.length - 1];
        if (last && last.isKhmer && !last.isValid && !t.isValid) {
          last.text += t.text;
          last.endIndex = t.endIndex;
        } else {
          if (!t.isValid) errorCount++;
          finalTokens.push(t);
        }
      }
    }

    const report: SpellCheckReport = { tokens: finalTokens, errorCount };
    if (this.reportCache.size >= this.MAX_CACHE_SIZE) {
      this.reportCache.clear();
    }
    this.reportCache.set(text, report);
    return report;
  }

  /**
   * Generates spelling correction suggestions in < 15ms.
   */
  getSuggestions(misspelledWord: string, maxSuggestions = 5): string[] {
    const cleanTarget = this.cleanKhmer(misspelledWord);
    if (!cleanTarget || !this.isLoaded()) return [];

    // Isolated single consonants (e.g. ល, យ, ក) are orphan clusters, never standalone typos.
    // Never suggest replacements for isolated single consonants.
    if (cleanTarget.length === 1 && /[\u1780-\u17A2]/.test(cleanTarget)) {
      return [];
    }

    const cacheKey = `${cleanTarget}_${maxSuggestions}`;
    const cached = this.suggestionCache.get(cacheKey);
    if (cached) return cached;

    const suggestions: string[] = [];

    // 1. Multiple ៗ check (e.g. ឆាប់ៗៗ -> suggests ឆាប់ៗ, ឆាប់)
    if (/\u17D7{2,}$/.test(cleanTarget)) {
      const singleRepetition = cleanTarget.replace(/\u17D7+$/, '\u17D7');
      if (this.isWordValid(singleRepetition, true)) {
        suggestions.push(singleRepetition);
      }
      const baseOnly = cleanTarget.replace(/\u17D7+$/, '');
      if (this.isWordValid(baseOnly, true) && !suggestions.includes(baseOnly)) {
        suggestions.push(baseOnly);
      }
    }

    // 2. Check double consonant removal first (e.g. យើងង -> យើង)
    const match = cleanTarget.match(/^(.+)([\u1780-\u17A2])\2$/);
    if (match) {
      const reduced = match[1] + match[2];
      if (this.dictionary.has(reduced) || this.customWords.has(reduced)) {
        if (!suggestions.includes(reduced)) {
          suggestions.push(reduced);
        }
      }
    }

    // 3. Khmer Orthographic & Phonetic Rules (High-Priority Direct Matches)
    // Rule A: Coeng Ta <-> Coeng Da swap (\u17D2\u178F <-> \u17D2\u178A), e.g. ប្តី -> ប្ដី, កណ្តាល -> កណ្ដាល, ផ្តើម -> ផ្ដើម
    if (cleanTarget.includes('\u17D2\u178F') || cleanTarget.includes('\u17D2\u178A')) {
      const toDa = cleanTarget.replace(/\u17D2\u178F/g, '\u17D2\u178A');
      if (this.isWordValid(toDa, true) && !suggestions.includes(toDa)) suggestions.push(toDa);
      const toTa = cleanTarget.replace(/\u17D2\u178A/g, '\u17D2\u178F');
      if (this.isWordValid(toTa, true) && !suggestions.includes(toTa)) suggestions.push(toTa);
    }

    // Rule B: Nikhahit (\u17C6) <-> Consonant + Mo + Coeng (\u1798\u17D2), e.g. កំសត់ -> កម្សត់, កំសាន្ត -> កម្សាន្ត, កំរិត -> កម្រិត
    if (cleanTarget.includes('\u17C6')) {
      const withMoCoeng = cleanTarget.replace(/([\u1780-\u17A2])\u17C6([\u1780-\u17A2])/g, (m, c1, c2) => c1 + '\u1798\u17D2' + c2);
      if (this.isWordValid(withMoCoeng, true) && !suggestions.includes(withMoCoeng)) suggestions.push(withMoCoeng);
    }

    // Rule C: Coeng transposition (e.g. ស្រ្ត <-> ស្ត្រ)
    if (cleanTarget.includes('\u17D2\u178F\u17D2\u179A') || cleanTarget.includes('\u17D2\u179A\u17D2\u178F')) {
      const t1 = cleanTarget.replace(/\u17D2\u178F\u17D2\u179A/g, '\u17D2\u179A\u17D2\u178F');
      if (this.isWordValid(t1, true) && !suggestions.includes(t1)) suggestions.push(t1);
      const t2 = cleanTarget.replace(/\u17D2\u179A\u17D2\u178F/g, '\u17D2\u178F\u17D2\u179A');
      if (this.isWordValid(t2, true) && !suggestions.includes(t2)) suggestions.push(t2);
    }

    // Rule D: Subscript / Keyboard confusion (e.g. ក្ដ <-> ត្ត, as in ទក្ដ -> ទត្ត)
    if (cleanTarget.includes('\u1780\u17D2\u178A')) {
      const s1 = cleanTarget.replace(/\u1780\u17D2\u178A/g, '\u178F\u17D2\u178F');
      if (this.isWordValid(s1, true) && !suggestions.includes(s1)) suggestions.push(s1);
    }

    // Rule E: Muusikatoan <-> Bantoc swap (\u17C9 <-> \u17CB, b vs Shift+b on keyboard, e.g. វ់ង់ -> វ៉ង់)
    if (cleanTarget.includes('\u17CB')) {
      const toM = cleanTarget.replace('\u17CB', '\u17C9');
      if (this.isWordValid(toM, true) && toM !== cleanTarget && !suggestions.includes(toM)) suggestions.push(toM);
    }
    if (cleanTarget.includes('\u17C9')) {
      const toB = cleanTarget.replace('\u17C9', '\u17CB');
      if (this.isWordValid(toB, true) && toB !== cleanTarget && !suggestions.includes(toB)) suggestions.push(toB);
    }

    // Rule F: Accidental Vowel U + Vowel II mistyped for Triisap + Vowel II (e.g. អុីមែល -> អ៊ីមែល, សុី -> ស៊ី)
    if (cleanTarget.includes('\u17BB\u17B8') || cleanTarget.includes('\u17B8\u17BB')) {
      const toTriisap = cleanTarget.replace(/\u17BB\u17B8|\u17B8\u17BB/g, '\u17CA\u17B8');
      if (this.isWordValid(toTriisap, true) && toTriisap !== cleanTarget && !suggestions.includes(toTriisap)) {
        suggestions.unshift(toTriisap);
      }
    }

    // Rule: Out-of-order vowel-coeng sequence (e.g. តិ្ត -> ត្តិ as in ប្រតិបតិ្តការ -> ប្រតិបត្តិការ)
    if (/[\u17B6-\u17C5](?:\u17D2[\u1780-\u17A2])+/.test(cleanTarget)) {
      const swapped = cleanTarget.replace(/([\u17B6-\u17C5])((?:\u17D2[\u1780-\u17A2])+)/g, (m, v, coeng) => coeng + v);
      if (this.isWordValid(swapped, true) && !suggestions.includes(swapped)) {
        suggestions.unshift(swapped);
      }
    }

    // Rule: Missing 'រ' in ដំណើរ (e.g. ដំណើការ -> ដំណើរការ, ដំណើ -> ដំណើរ)
    if (cleanTarget.includes('ដំណើ')) {
      const withRo = cleanTarget.replace(/ដំណើ/g, 'ដំណើរ');
      if (this.isWordValid(withRo, true) && !suggestions.includes(withRo)) {
        suggestions.unshift(withRo);
      }
    }

    // Rule: Windows OS loanword typos (e.g. វិនដូ, វិនដូរ, វីនដូរ -> វីនដូ)
    if (cleanTarget === 'វិនដូ' || cleanTarget === 'វិនដូរ' || cleanTarget === 'វីនដូរ') {
      if (!suggestions.includes('វីនដូ')) {
        suggestions.unshift('វីនដូ');
      }
    }

    // Rule: Internet typos (e.g. អ៊ីនធើណិត, អ៉ីនធើណិត, អ៊ីនធឺណែត, អ៊ីនធើណែត -> អ៊ីនធឺណិត)
    if (/^(\u17A2[\u17CA\u17C9\u17BB\u17B7\u17B8\u17D2]*ន)?ធ[ើឺ]ណ[ិតែេ]ត?$/.test(cleanTarget) || cleanTarget === 'ធើណិត' || cleanTarget === 'ធើណែត' || cleanTarget === 'ធឺណែត') {
      const isOyin = cleanTarget.includes('\u17A2\u17C9');
      const correctWord = isOyin ? 'អ៉ីនធឺណិត' : 'អ៊ីនធឺណិត';
      if (!suggestions.includes(correctWord)) {
        suggestions.unshift(correctWord);
      }
      const altWord = isOyin ? 'អ៊ីនធឺណិត' : 'អ៉ីនធឺណិត';
      if (!suggestions.includes(altWord)) {
        suggestions.push(altWord);
      }
    }

    // Rule: Mistyped Muusikatoan (៉) on initial អ before vowel II (e.g. អ៉ីមែល -> អ៊ីមែល)
    if (cleanTarget.includes('\u17A2\u17C9\u17B8')) {
      const toTriisap = cleanTarget.replace(/\u17A2\u17C9\u17B8/g, '\u17A2\u17CA\u17B8');
      if (this.isWordValid(toTriisap, true) && toTriisap !== cleanTarget && !suggestions.includes(toTriisap)) {
        suggestions.unshift(toTriisap);
      }
    }

    // Rule G: Missing Triisap on initial អ before vowel II (e.g. អីមែល -> អ៊ីមែល, អីនធឺណិត -> អ៊ីនធឺណិត)
    if (cleanTarget.startsWith('\u17A2\u17B8')) {
      const withTriisap = '\u17A2\u17CA\u17B8' + cleanTarget.slice(2);
      if (this.isWordValid(withTriisap, true) && withTriisap !== cleanTarget && !suggestions.includes(withTriisap)) {
        suggestions.unshift(withTriisap);
      }
    }

    // Rule H: Accidental extra vowel 'ិ' before Tandakhat '៍' (e.g. អក្សរសិល្បិ៍ -> អក្សរសិល្ប៍, សិល្បិ៍ -> សិល្ប៍)
    if (cleanTarget.includes('\u17B7\u17CD')) {
      const withoutI = cleanTarget.replace(/\u17B7\u17CD/g, '\u17CD');
      if (this.isWordValid(withoutI, true) && !suggestions.includes(withoutI)) {
        suggestions.unshift(withoutI);
      }
    }

    // Rule I: Common academic typos (e.g. ចេនា -> ចេតនា, missing consonant 'ត')
    if (cleanTarget === 'ចេនា') {
      if (this.isWordValid('ចេតនា', true) && !suggestions.includes('ចេតនា')) {
        suggestions.unshift('ចេតនា');
      }
    }

    // Only run heavy Levenshtein if high-priority orthographic rules did not fill maxSuggestions
    if (suggestions.length < maxSuggestions) {
      const targetLen = cleanTarget.length;
      const candidates = [
        ...(this.wordsByLength.get(targetLen) || []),
        ...(this.wordsByLength.get(targetLen - 1) || []),
        ...(this.wordsByLength.get(targetLen + 1) || []),
        ...(this.wordsByLength.get(targetLen - 2) || []),
        ...(this.wordsByLength.get(targetLen + 2) || [])
      ];

      const scored: { word: string; dist: number }[] = [];
      for (const w of candidates) {
        // Never suggest the identical string as a correction for itself
        if (w === cleanTarget) continue;
        // If typo is an isolated single consonant, do not suggest other isolated single consonants
        if (cleanTarget.length === 1 && w.length === 1) continue;

        // Filter out obscure 2-consonant non-words (e.g. ងន, វន, វក, វណ, វយ, កញ, ឆវ)
        if (w.length === 2 && /^[\u1780-\u17A2]{2}$/.test(w) && !COMMON_2_CONSONANT_WORDS.has(w)) {
          continue;
        }

        // Prioritize words with same initial consonant
        if (w[0] === cleanTarget[0]) {
          const dist = this.levenshtein(cleanTarget, w);
          if (dist <= 2) {
            scored.push({ word: w, dist });
          }
        }
      }

      scored.sort((a, b) => a.dist - b.dist);
      for (const item of scored) {
        if (item.word !== cleanTarget && !suggestions.includes(item.word)) {
          suggestions.push(item.word);
        }
        if (suggestions.length >= maxSuggestions) break;
      }
    }

    const result = suggestions.filter(s => s !== cleanTarget && (cleanTarget.length > 1 || s.length > 1)).slice(0, maxSuggestions);
    if (this.suggestionCache.size > 2000) {
      this.suggestionCache.clear();
    }
    this.suggestionCache.set(cacheKey, result);
    return result;
  }

  private levenshtein(a: string, b: string): number {
    const al = a.length, bl = b.length;
    if (al === 0) return bl;
    if (bl === 0) return al;
    const matrix: number[][] = [];
    for (let i = 0; i <= al; i++) matrix[i] = [i];
    for (let j = 0; j <= bl; j++) matrix[0][j] = j;

    for (let i = 1; i <= al; i++) {
      for (let j = 1; j <= bl; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        matrix[i][j] = Math.min(
          matrix[i - 1][j] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j - 1] + cost
        );
      }
    }
    return matrix[al][bl];
  }
}
