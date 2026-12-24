import { Injectable, inject, signal } from '@angular/core';
import { SupabaseService } from './supabase.service';

export interface LtiLaunchContext {
  courseId: number;
  courseTitle?: string;
  returnUrl?: string;
  launchedAt: string;
}

export interface MoodleCourseItem {
  id: number;
  fullname: string;
  shortname: string;
}

export interface MoodleQbankItem {
  cmid: number;
  instanceid: number;
  contextid: number;
  name: string;
}

export interface MoodleCategoryItem {
  id: number;
  name: string;
  parent: number;
  questioncount: number;
  fullPath?: string;
  depth?: number;
}

export interface ResolvedCourseTarget {
  courseid: number;
  cmid: number;
  categoryid: number;
  qbanks: MoodleQbankItem[];
  categories: MoodleCategoryItem[];
}

export interface PushItemsResult {
  succeeded: { id: string; name: string }[];
  failed: { id: string; name: string; reason: string }[];
  importedcount: number;
  categoryid: number;
  categoryname: string;
}

export class MoodleSyncError extends Error {
  code: string;
  details: string;

  constructor(code: string, message: string, details = '') {
    super(message);
    this.name = 'MoodleSyncError';
    this.code = code;
    this.details = details || message;
  }
}

const LTI_CTX_STORAGE_KEY = 'moodle_lti_context';

@Injectable({
  providedIn: 'root',
})
export class MoodleSyncService {
  private supabase = inject(SupabaseService);

  ltiContext = signal<LtiLaunchContext | null>(this.readStoredContext());

  private readStoredContext(): LtiLaunchContext | null {
    try {
      if (typeof sessionStorage === 'undefined') return null;
      const raw = sessionStorage.getItem(LTI_CTX_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && Number(parsed.courseId) > 0 ? parsed : null;
    } catch {
      return null;
    }
  }

  setLtiContext(ctx: LtiLaunchContext | null) {
    this.ltiContext.set(ctx);
    try {
      if (typeof sessionStorage === 'undefined') return;
      if (ctx) {
        sessionStorage.setItem(LTI_CTX_STORAGE_KEY, JSON.stringify(ctx));
      } else {
        sessionStorage.removeItem(LTI_CTX_STORAGE_KEY);
      }
    } catch {}
  }

  private async invokeSync<T = any>(body: Record<string, any>): Promise<T> {
    const { data, error } = await this.supabase.db.functions.invoke('moodle-qbank-sync', {
      body,
    });
    if (error) {
      let code = 'MOODLE_UNREACHABLE';
      let message = error.message || 'Could not reach Moodle sync service.';
      let details = error.message || 'Edge Function invocation failed.';

      const ctx = (error as any)?.context;
      const status = typeof ctx?.status === 'number' ? ctx.status : null;
      if (ctx && typeof ctx.text === 'function') {
        try {
          const rawText = await ctx.text();
          if (rawText) {
            try {
              const parsed = JSON.parse(rawText);
              if (parsed?.code) code = String(parsed.code);
              if (parsed?.error || parsed?.message) {
                message = String(parsed.error || parsed.message);
              }
              if (parsed?.details) {
                details = String(parsed.details);
              } else if (parsed?.error || parsed?.message) {
                details = String(parsed.error || parsed.message);
              } else {
                details = rawText.slice(0, 500);
              }
            } catch {
              details = rawText.slice(0, 500);
            }
          }
        } catch {
          // Response body could not be read; keep fallback details
        }
      }
      if (status && !details.includes(`HTTP ${status}`)) {
        details = `HTTP ${status}: ${details}`;
      }
      throw new MoodleSyncError(code, message, details);
    }
    if (data?.error || data?.ok === false) {
      throw new MoodleSyncError(
        String(data?.code || 'MOODLE_ERROR'),
        String(data?.error || 'Moodle sync failed.'),
        String(data?.details || data?.error || '')
      );
    }
    return data as T;
  }

  async listCourses(search = ''): Promise<MoodleCourseItem[]> {
    const res = await this.invokeSync<{ ok: boolean; courses: MoodleCourseItem[] }>({
      action: 'list_courses',
      search,
    });
    return res.courses || [];
  }

  /**
   * Sort Moodle categories into their true parent -> child tree order (matching Moodle's UI)
   * with natural numeric sorting (1.CE, 2.OE, ..., 10.DL) and compute `fullPath` ("Main / Sub").
   */
  formatMoodleCategories(raw: MoodleCategoryItem[] | undefined | null): MoodleCategoryItem[] {
    const list = Array.isArray(raw) ? raw : [];
    if (list.length === 0) return [];

    const byId = new Map<number, MoodleCategoryItem>();
    for (const c of list) {
      byId.set(c.id, c);
    }

    const childrenMap = new Map<number, MoodleCategoryItem[]>();
    const roots: MoodleCategoryItem[] = [];
    for (const c of list) {
      if (c.parent && byId.has(c.parent) && c.parent !== c.id) {
        if (!childrenMap.has(c.parent)) childrenMap.set(c.parent, []);
        childrenMap.get(c.parent)!.push(c);
      } else {
        roots.push(c);
      }
    }

    const sortNaturally = (items: MoodleCategoryItem[]) =>
      items.sort((a, b) =>
        (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' })
      );

    sortNaturally(roots);
    for (const arr of childrenMap.values()) {
      sortNaturally(arr);
    }

    const result: MoodleCategoryItem[] = [];
    const visited = new Set<number>();

    const walk = (node: MoodleCategoryItem, ancestorNames: string[], depth: number) => {
      if (visited.has(node.id)) return;
      visited.add(node.id);

      const isHiddenTop = depth === 0 && (node.name || '').trim().toLowerCase() === 'top';
      const nextAncestors = isHiddenTop ? ancestorNames : [...ancestorNames, node.name];

      if (!isHiddenTop) {
        result.push({
          ...node,
          depth: nextAncestors.length - 1,
          fullPath: nextAncestors.join(' / '),
        });
      }

      const kids = childrenMap.get(node.id) || [];
      for (const child of kids) {
        walk(child, nextAncestors, isHiddenTop ? depth : depth + 1);
      }
    };

    for (const r of roots) {
      walk(r, [], 0);
    }

    // Safety fallback for any disconnected/cyclic nodes
    for (const c of list) {
      if (!visited.has(c.id)) {
        result.push({ ...c, depth: 0, fullPath: c.name });
      }
    }

    return result;
  }

  async resolveCourseTarget(input: string): Promise<ResolvedCourseTarget> {
    const res = await this.invokeSync<ResolvedCourseTarget & { ok: boolean }>({
      action: 'resolve_course',
      input,
    });
    return {
      courseid: res.courseid || 0,
      cmid: res.cmid || 0,
      categoryid: res.categoryid || 0,
      qbanks: res.qbanks || [],
      categories: this.formatMoodleCategories(res.categories),
    };
  }

  async listQbanks(courseid: number): Promise<MoodleQbankItem[]> {
    const res = await this.invokeSync<{ ok: boolean; qbanks: MoodleQbankItem[] }>({
      action: 'list_qbanks',
      courseid,
    });
    return res.qbanks || [];
  }

  async listCategories(cmid: number): Promise<MoodleCategoryItem[]> {
    const res = await this.invokeSync<{ ok: boolean; categories: MoodleCategoryItem[] }>({
      action: 'list_categories',
      cmid,
    });
    return this.formatMoodleCategories(res.categories);
  }

  async pushItems(params: {
    courseid: number;
    cmid: number;
    categoryid: number;
    items: { id: string; name: string; xml: string }[];
    localCategoryId?: string | null;
  }): Promise<PushItemsResult> {
    const res = await this.invokeSync<{ ok: boolean; result: PushItemsResult }>({
      action: 'push_items',
      ...params,
    });
    return res.result;
  }

  async pushXmlToMoodle(params: {
    courseid: number;
    cmid: number;
    categoryid: number;
    xml: string;
    questionIds: string[];
    localCategoryId?: string | null;
  }): Promise<{ importedcount: number; updatedcount?: number; createdcount?: number; categoryname: string; categoryid: number }> {
    const res = await this.invokeSync<{ ok: boolean; result: any }>({
      action: 'push_xml',
      ...params,
    });
    return res.result;
  }

  async pullXmlFromMoodle(params: {
    courseid: number;
    cmid: number;
    categoryid: number;
    logSync?: boolean;
  }): Promise<{ xml: string; questioncount: number; categoryname: string }> {
    const res = await this.invokeSync<{ ok: boolean; result: any }>({
      action: 'pull_xml',
      ...params,
    });
    return res.result;
  }
}
