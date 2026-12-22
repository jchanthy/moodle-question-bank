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
      let detail = error.message || 'Failed to reach Moodle sync service';
      const ctx = (error as any)?.context;
      if (ctx && typeof ctx.json === 'function') {
        try {
          const parsed = await ctx.json();
          if (parsed?.error) detail = parsed.error;
        } catch {
          try {
            const text = await ctx.text();
            if (text) detail = text;
          } catch {}
        }
      }
      throw new Error(detail);
    }
    if (data?.error) {
      throw new Error(data.error);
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
    return res.categories || [];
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
  }): Promise<{ xml: string; questioncount: number; categoryname: string }> {
    const res = await this.invokeSync<{ ok: boolean; result: any }>({
      action: 'pull_xml',
      ...params,
    });
    return res.result;
  }
}
