import { Component, inject, signal, computed, OnInit, HostListener } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, RouterModule } from '@angular/router';
import { SupabaseService, CompensationSettings, DEFAULT_COMPENSATION_SETTINGS } from '../services/supabase.service';
import { NotificationService } from '../services/notification.service';
import { MessageService } from 'primeng/api';
import { ToastModule } from 'primeng/toast';
import { LoadingIconComponent } from '../components/loading-icon/loading-icon';

export interface CustomRole {
  name: string;        // Canonical key (e.g. 'super_admin', 'admin', 'teacher', 'assistant_teacher', or custom slug)
  label?: string;      // Optional human-readable display name
  description: string;
  permissions: string[];
  builtIn?: boolean;
}

interface UserRecord {
  id: string;
  email: string;
  full_name: string;
  role: string;
  specialization: string[];
  permissions: string[];
  approval_status: 'pending' | 'approved' | 'suspended';
}

export interface PersonRow {
  id: string;
  email: string;
  full_name: string;
  avatar_url?: string;
  department: string;
  role: string;
  roleLabel: string;
  specialization: string[];
  permissions: string[];
  extraPermissionsCount: number;
  isSuspended: boolean;
  isPending: boolean;
  canSignIn: boolean;
  initials: string;
  mobileInfo: string;
}

interface EditPersonDraft {
  id: string;
  name: string;
  email: string;
  role: string;
  department: string;
  allSubjects: boolean;
  specialization: string[];
  extraPermissions: string[];
  canSignIn: boolean;
}

interface EditRoleDraft {
  editingKey: string | null; // null = adding new role
  name: string;
  description: string;
  permissions: string[];
}

interface PayFormState {
  currency: 'USD' | 'KHR';
  rateMode: 'flat' | 'qtype';
  showEarningsToTeachers: boolean;
  creatorRate: string;
  reviewerRate: string;
  approverRate: string;
  qtypeRates: Record<string, string>;
}

export interface MoodleStaffPreview {
  id: number;
  username: string;
  email: string;
  fullname: string;
  department: string;
  moodle_roles: string;
  app_role: 'admin' | 'teacher' | 'assistant_teacher';
  suspended: boolean;
  existing_user_id: string | null;
  existing_role: string | null;
  is_protected_super_admin: boolean;
  sync_status: 'new' | 'update' | 'synced';
}

const BUILTIN_ROLE_KEYS = ['super_admin', 'admin', 'teacher', 'assistant_teacher'];
const DB_ALLOWED_ROLES = new Set(['super_admin', 'admin', 'qa_auditor', 'teacher', 'assistant_teacher']);

@Component({
  selector: 'app-super-admin-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, ToastModule, LoadingIconComponent],
  providers: [MessageService],
  templateUrl: './super-admin-dashboard.html',
  styleUrl: './super-admin-dashboard.css'
})
export class SuperAdminDashboardComponent implements OnInit {
  public supabaseService = inject(SupabaseService);
  public notificationService = inject(NotificationService);
  private messageService = inject(MessageService);
  private router = inject(Router);

  // Header menus
  showAppsMenu = signal(false);
  showProfileMenu = signal(false);

  // Active tab: 'users' (People) | 'roles' (Roles) | 'compensation' (Pay and costs)
  currentView = signal<'users' | 'roles' | 'compensation'>('users');
  loading = signal(false);
  savingPerson = signal(false);
  savingRole = signal(false);
  savingCompensation = signal(false);
  statusBanner = signal('');

  // Raw data loaded from Supabase
  allProfiles = signal<any[]>([]);
  dbUserRoles = signal<Record<string, string>>({});
  registryUsers = signal<Record<string, UserRecord>>({});
  customRoles = signal<CustomRole[]>([]);
  categories = signal<any[]>([]);

  rootCategories = computed(() =>
    this.categories().filter(c => !c.parent_id)
  );

  // Permission definitions (plain-language labels matching CADT design)
  readonly availablePermissions: { key: string; name: string }[] = [
    { key: 'manage_users', name: 'Manage people' },
    { key: 'manage_roles', name: 'Manage roles' },
    { key: 'create_question', name: 'Write new questions' },
    { key: 'edit_question', name: 'Change questions' },
    { key: 'review_question', name: 'Review questions' },
    { key: 'manage_categories', name: 'Manage categories' },
    { key: 'manage_tags', name: 'Manage tags' },
    { key: 'view_audit_logs', name: 'See the activity log' }
  ];

  // Question types for Pay & Costs tab
  readonly questionTypeItems: { key: string; label: string }[] = [
    { key: 'multichoice', label: 'Multiple choice' },
    { key: 'truefalse', label: 'True/False' },
    { key: 'shortanswer', label: 'Short answer' },
    { key: 'match', label: 'Matching' },
    { key: 'ddwtos', label: 'Drag and drop into text' },
    { key: 'ddimageortext', label: 'Drag and drop onto image' },
    { key: 'ddmarker', label: 'Drag and drop markers' },
    { key: 'gapfill', label: 'Gapfill' },
    { key: 'essay', label: 'Essay' }
  ];

  // People tab filters & pagination
  userSearchKeyword = signal('');
  filterRole = signal('');
  filterSignIn = signal<'' | 'on' | 'off'>('');
  page = signal(0);
  readonly pageSize = 10;

  // People side-pane editor
  editingPersonId = signal<string | null>(null);
  editDraft = signal<EditPersonDraft | null>(null);
  editOriginalSnapshot = signal<string>('');
  showExtraPermissions = signal(false);

  // Roles side-pane editor
  roleDraft = signal<EditRoleDraft | null>(null);

  // Moodle User Sync side-pane state
  showMoodleSyncPane = signal(false);
  moodleSyncLoading = signal(false);
  moodleSyncRunning = signal(false);
  moodleSyncError = signal('');
  moodleBaseUrl = signal('');
  moodleStaffList = signal<MoodleStaffPreview[]>([]);
  moodleSelectedEmails = signal<Set<string>>(new Set());
  moodleUpdateExistingRoles = signal(true);
  moodleSearchFilter = signal('');

  filteredMoodleStaff = computed(() => {
    const q = this.moodleSearchFilter().trim().toLowerCase();
    const list = this.moodleStaffList();
    if (!q) return list;
    return list.filter(u =>
      `${u.fullname} ${u.email} ${u.moodle_roles}`.toLowerCase().includes(q)
    );
  });

  moodleSelectedCount = computed(() => this.moodleSelectedEmails().size);

  // Pay and costs state
  payForm = signal<PayFormState>(this.toPayFormState(DEFAULT_COMPENSATION_SETTINGS));
  savedPayForm = signal<PayFormState>(this.toPayFormState(DEFAULT_COMPENSATION_SETTINGS));
  exWritten = signal('20');
  exChecked = signal('10');
  exQType = signal('multichoice');

  // Header helper getters
  get currentUserInitial(): string {
    const name = (this.supabaseService.currentUserProfile()?.full_name || this.supabaseService.currentUserName || 'S').trim();
    return name ? name.substring(0, 1).toUpperCase() : 'S';
  }

  get currentUserDisplayName(): string {
    return this.supabaseService.currentUserProfile()?.full_name || this.supabaseService.currentUserName || 'Super Admin User';
  }

  @HostListener('document:keydown.escape')
  onEscapeKey() {
    this.showAppsMenu.set(false);
    this.showProfileMenu.set(false);
  }

  closeMenus() {
    this.showAppsMenu.set(false);
    this.showProfileMenu.set(false);
  }

  toggleAppsMenu() {
    const next = !this.showAppsMenu();
    this.showAppsMenu.set(next);
    if (next) this.showProfileMenu.set(false);
  }

  toggleProfileMenu() {
    const next = !this.showProfileMenu();
    this.showProfileMenu.set(next);
    if (next) this.showAppsMenu.set(false);
  }

  switchTab(tab: 'users' | 'roles' | 'compensation') {
    this.currentView.set(tab);
    this.editingPersonId.set(null);
    this.editDraft.set(null);
    this.showMoodleSyncPane.set(false);
    this.roleDraft.set(null);
    this.statusBanner.set('');
    if (tab !== 'compensation') {
      // Discard unsaved pay form edits if switching away? Keep saved state synced
      this.payForm.set(this.clonePayState(this.savedPayForm()));
    }
  }

  // Canonical role helpers
  getRoleLabel(roleKey: string): string {
    const found = this.customRoles().find(r => r.name === roleKey);
    if (found?.label) return found.label;
    const builtins: Record<string, string> = {
      super_admin: 'Super admin',
      admin: 'Admin',
      qa_auditor: 'QA auditor',
      teacher: 'Teacher',
      assistant_teacher: 'Assistant teacher'
    };
    if (builtins[roleKey]) return builtins[roleKey];
    return roleKey
      .split('_')
      .filter(Boolean)
      .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
      .join(' ');
  }

  getRoleDefaultPermissions(roleKey: string): string[] {
    const found = this.customRoles().find(r => r.name === roleKey);
    if (found) return found.permissions || [];
    const fallback = this.getDefaultRoles().find(r => r.name === roleKey);
    return fallback?.permissions || [];
  }

  getRoleCanSummary(roleKey: string): string {
    const perms = this.getRoleDefaultPermissions(roleKey);
    if (!perms.length) return 'Can: view assigned items.';
    const names = perms
      .map(k => this.availablePermissions.find(p => p.key === k)?.name.toLowerCase() || k.replace(/_/g, ' '))
      .join(', ');
    return `Can: ${names}.`;
  }

  isBuiltInRole(roleKey: string): boolean {
    return BUILTIN_ROLE_KEYS.includes(roleKey);
  }

  // Full list of people combining profiles + user_roles + registry
  allPeople = computed<PersonRow[]>(() => {
    const profiles = this.allProfiles();
    const dbRoles = this.dbUserRoles();
    const registry = this.registryUsers();

    return profiles.map(p => {
      const reg = registry[p.id];
      const dbRole = dbRoles[p.id];
      const role =
        (dbRole === 'admin' && reg?.role === 'super_admin')
          ? 'super_admin'
          : (dbRole || reg?.role || 'teacher');

      const isSuspended =
        p.account_status === 'suspended' ||
        p.bio === 'suspended' ||
        reg?.approval_status === 'suspended';
      const isPending =
        !isSuspended &&
        (p.account_status === 'pending' ||
          p.bio === 'pending' ||
          reg?.approval_status === 'pending');

      const canSignIn = !isSuspended && !isPending;
      const roleDefaults = new Set(this.getRoleDefaultPermissions(role));
      const directPerms = (reg?.permissions || []).filter(k => !roleDefaults.has(k));
      const fullName = (p.full_name || reg?.full_name || p.email?.split('@')[0] || 'Unnamed user').trim();
      const email = p.email || reg?.email || '';
      // Avoid displaying internal role keys as department if legacy code saved role into department
      const rawDept = (p.department || '').trim();
      const department = DB_ALLOWED_ROLES.has(rawDept) ? '' : rawDept;
      const roleLabel = this.getRoleLabel(role);
      const initials = fullName
        .split(/\s+/)
        .filter(Boolean)
        .map((w: string) => w[0])
        .join('')
        .slice(0, 2)
        .toUpperCase() || 'U';

      const extraText = directPerms.length
        ? ` + ${directPerms.length} extra ${directPerms.length === 1 ? 'permission' : 'permissions'}`
        : '';
      const deptPart = department ? `, ${department}` : '';
      const signInText = isPending ? 'Pending approval' : (canSignIn ? 'Can sign in' : 'Cannot sign in');

      return {
        id: p.id,
        email,
        full_name: fullName,
        avatar_url: p.avatar_url || '',
        department,
        role,
        roleLabel,
        specialization: Array.isArray(p.specialization) ? p.specialization : (reg?.specialization || []),
        permissions: directPerms,
        extraPermissionsCount: directPerms.length,
        isSuspended,
        isPending,
        canSignIn,
        initials,
        mobileInfo: `${roleLabel}${extraText}${deptPart}. ${signInText}`
      };
    });
  });

  // Filtered people list
  filteredPeople = computed<PersonRow[]>(() => {
    const q = this.userSearchKeyword().trim().toLowerCase();
    const roleFilter = this.filterRole();
    const signInFilter = this.filterSignIn();

    return this.allPeople().filter(p => {
      const matchesSearch = !q || `${p.full_name} ${p.email}`.toLowerCase().includes(q);
      const matchesRole = !roleFilter || p.role === roleFilter;
      const matchesSignIn =
        !signInFilter ||
        (signInFilter === 'on' ? p.canSignIn : !p.canSignIn);
      return matchesSearch && matchesRole && matchesSignIn;
    });
  });

  totalPages = computed(() => Math.max(1, Math.ceil(this.filteredPeople().length / this.pageSize)));

  currentPageSafe = computed(() => Math.min(this.page(), this.totalPages() - 1));

  pagedPeople = computed<PersonRow[]>(() => {
    const start = this.currentPageSafe() * this.pageSize;
    return this.filteredPeople().slice(start, start + this.pageSize);
  });

  peopleCountText = computed(() => {
    const total = this.allPeople().length;
    const shown = this.filteredPeople().length;
    const word = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
    return shown === total ? word(shown) : `${shown} of ${total} people`;
  });

  // Side-pane computed validation for editing a person
  editFreePermissions = computed(() => {
    const d = this.editDraft();
    if (!d) return [];
    const included = new Set(this.getRoleDefaultPermissions(d.role));
    return this.availablePermissions.filter(p => !included.has(p.key));
  });

  editExtraCount = computed(() => {
    const d = this.editDraft();
    if (!d) return 0;
    const included = new Set(this.getRoleDefaultPermissions(d.role));
    return d.extraPermissions.filter(k => !included.has(k)).length;
  });

  editNoSubjectError = computed(() => {
    const d = this.editDraft();
    return !!d && !d.allSubjects && d.specialization.length === 0;
  });

  editLastSuperAdminError = computed(() => {
    const d = this.editDraft();
    if (!d) return false;
    const before = this.allPeople().find(p => p.id === d.id);
    if (!before || before.role !== 'super_admin' || !before.canSignIn) return false;
    const otherActiveSuperAdmin = this.allPeople().some(
      p => p.id !== d.id && p.role === 'super_admin' && p.canSignIn
    );
    return !otherActiveSuperAdmin && (d.role !== 'super_admin' || !d.canSignIn);
  });

  editHasChanges = computed(() => {
    const d = this.editDraft();
    if (!d) return false;
    return this.snapshotDraft(d) !== this.editOriginalSnapshot();
  });

  canSavePerson = computed(() =>
    this.editHasChanges() &&
    !this.editNoSubjectError() &&
    !this.editLastSuperAdminError() &&
    !this.savingPerson()
  );

  // Roles tab computed helpers
  rolePersonCounts = computed<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    for (const p of this.allPeople()) {
      counts[p.role] = (counts[p.role] || 0) + 1;
    }
    return counts;
  });

  roleNameDuplicate = computed(() => {
    const rd = this.roleDraft();
    if (!rd) return false;
    const trimmed = rd.name.trim().toLowerCase();
    if (!trimmed) return false;
    const slug = this.toRoleSlug(rd.name);
    return this.customRoles().some(r => {
      if (rd.editingKey && r.name === rd.editingKey) return false;
      const lbl = this.getRoleLabel(r.name).toLowerCase();
      return lbl === trimmed || r.name === slug;
    });
  });

  canSaveRole = computed(() => {
    const rd = this.roleDraft();
    if (!rd || this.savingRole()) return false;
    return rd.name.trim().length > 0 && !this.roleNameDuplicate() && rd.permissions.length > 0;
  });

  roleHelpText = computed(() => {
    const rd = this.roleDraft();
    if (!rd) return '';
    if (!rd.name.trim()) return 'Write a name first.';
    if (this.roleNameDuplicate()) return 'Use another name.';
    if (rd.permissions.length === 0) return 'Tick at least one thing.';
    return '';
  });

  editingRoleUsersCount = computed(() => {
    const rd = this.roleDraft();
    if (!rd?.editingKey) return 0;
    return this.rolePersonCounts()[rd.editingKey] || 0;
  });

  // Pay and costs computed helpers
  payCurrencyChanged = computed(() =>
    this.payForm().currency !== this.savedPayForm().currency
  );

  payDirty = computed(() =>
    JSON.stringify(this.payForm()) !== JSON.stringify(this.savedPayForm())
  );

  isPayAmountInvalid(raw: string): boolean {
    const trimmed = String(raw ?? '').trim();
    if (trimmed === '') return true;
    const n = Number(trimmed);
    return !Number.isFinite(n) || n < 0;
  }

  isOptionalTypeAmountInvalid(raw: string): boolean {
    const trimmed = String(raw ?? '').trim();
    if (trimmed === '') return false;
    const n = Number(trimmed);
    return !Number.isFinite(n) || n < 0;
  }

  payHasErrors = computed(() => {
    const f = this.payForm();
    if (
      this.isPayAmountInvalid(f.creatorRate) ||
      this.isPayAmountInvalid(f.reviewerRate) ||
      this.isPayAmountInvalid(f.approverRate)
    ) {
      return true;
    }
    if (f.rateMode === 'qtype') {
      return this.questionTypeItems.some(item =>
        this.isOptionalTypeAmountInvalid(f.qtypeRates[item.key] || '')
      );
    }
    return false;
  });

  canSavePay = computed(() =>
    this.payDirty() && !this.payHasErrors() && !this.savingCompensation()
  );

  payStatusHelp = computed(() => {
    if (this.payHasErrors()) return 'Fix the marked amounts first.';
    if (this.payDirty()) return 'You have changes that are not saved.';
    return 'No changes to save.';
  });

  payUnitLabel = computed(() =>
    this.payForm().currency === 'USD' ? 'US dollars' : 'riel'
  );

  formatCash(amount: number): string {
    if (this.payForm().currency === 'USD') {
      return `$${amount.toFixed(2)}`;
    }
    return `${Math.round(amount).toLocaleString('en-US')} ៛`;
  }

  payBaseFormatted = computed(() => {
    const n = Number(this.payForm().creatorRate);
    return this.formatCash(Number.isFinite(n) && n >= 0 ? n : 0);
  });

  exampleResult = computed(() => {
    const f = this.payForm();
    const w = Math.max(0, Math.floor(Number(this.exWritten()) || 0));
    const c = Math.max(0, Math.floor(Number(this.exChecked()) || 0));
    const baseW = Number(f.creatorRate);
    const fallbackW = Number.isFinite(baseW) && baseW >= 0 ? baseW : 0;
    let wRate = fallbackW;
    if (f.rateMode === 'qtype') {
      const rawType = (f.qtypeRates[this.exQType()] || '').trim();
      if (rawType !== '' && Number.isFinite(Number(rawType)) && Number(rawType) >= 0) {
        wRate = Number(rawType);
      }
    }
    const baseC = Number(f.reviewerRate);
    const cRate = Number.isFinite(baseC) && baseC >= 0 ? baseC : 0;
    const total = w * wRate + c * cRate;
    return {
      totalFormatted: this.formatCash(total),
      breakdown: `${w} written × ${this.formatCash(wRate)} + ${c} checked × ${this.formatCash(cRate)}`
    };
  });

  ngOnInit() {
    this.loadInitialData();
  }

  async loadInitialData() {
    this.loading.set(true);
    try {
      await Promise.all([
        this.loadUsersAndConfig(),
        this.loadCategories(),
        this.loadCompensationSettings()
      ]);
    } catch (err: any) {
      this.showToast('Failed to load system data: ' + err.message, 'error');
    } finally {
      this.loading.set(false);
    }
  }

  async loadCategories() {
    try {
      const { data, error } = await this.supabaseService.db
        .from('question_categories')
        .select('*')
        .order('name', { ascending: true });
      if (!error && data) {
        this.categories.set(data);
      }
    } catch (e) {
      console.warn('Failed to load categories', e);
    }
  }

  async loadUsersAndConfig() {
    const [profilesRes, rolesRes, metadata] = await Promise.all([
      this.supabaseService.db.from('profiles').select('*').order('full_name', { ascending: true }),
      this.supabaseService.db.from('user_roles').select('user_id, role'),
      this.supabaseService.getSystemMetadata()
    ]);

    if (profilesRes.error) throw profilesRes.error;

    const dbRolesMap: Record<string, string> = {};
    for (const r of rolesRes.data || []) {
      dbRolesMap[r.user_id] = r.role;
    }

    const usersRegistry = metadata?.users || {};
    const storedRoles: CustomRole[] = Array.isArray(metadata?.customRoles) && metadata.customRoles.length > 0
      ? metadata.customRoles
      : this.getDefaultRoles();

    // Ensure all 4 built-in roles exist in order, followed by custom roles
    const defaults = this.getDefaultRoles();
    const customOnly = storedRoles
      .filter(r => !BUILTIN_ROLE_KEYS.includes(r.name))
      .map(r => ({ ...r, builtIn: false }));

    this.dbUserRoles.set(dbRolesMap);
    this.registryUsers.set(usersRegistry);
    this.customRoles.set([...defaults, ...customOnly]);
    this.allProfiles.set(profilesRes.data || []);
  }

  getDefaultRoles(): CustomRole[] {
    return [
      {
        name: 'super_admin',
        label: 'Super admin',
        description: 'Everything, with people and roles.',
        permissions: ['manage_users', 'manage_roles', 'create_question', 'edit_question', 'review_question', 'manage_categories', 'manage_tags', 'view_audit_logs'],
        builtIn: true
      },
      {
        name: 'admin',
        label: 'Admin',
        description: 'Checks questions and keeps the system in order.',
        permissions: ['review_question', 'manage_categories', 'manage_tags', 'view_audit_logs'],
        builtIn: true
      },
      {
        name: 'teacher',
        label: 'Teacher',
        description: 'Writes and checks questions.',
        permissions: ['create_question', 'edit_question', 'review_question'],
        builtIn: true
      },
      {
        name: 'assistant_teacher',
        label: 'Assistant teacher',
        description: 'Only writes drafts.',
        permissions: ['create_question'],
        builtIn: true
      }
    ];
  }

  // ==================== PEOPLE EDITOR ====================

  private snapshotDraft(d: EditPersonDraft): string {
    return JSON.stringify({
      role: d.role,
      department: d.department.trim(),
      allSubjects: d.allSubjects,
      specialization: d.allSubjects ? [] : [...d.specialization].sort(),
      extraPermissions: [...d.extraPermissions].sort(),
      canSignIn: d.canSignIn
    });
  }

  openEditPerson(person: PersonRow) {
    this.showMoodleSyncPane.set(false);
    const hasCustomSubjects = person.specialization.length > 0;
    const draft: EditPersonDraft = {
      id: person.id,
      name: person.full_name,
      email: person.email,
      role: person.role,
      department: person.department,
      allSubjects: !hasCustomSubjects,
      specialization: [...person.specialization],
      extraPermissions: [...person.permissions],
      canSignIn: person.canSignIn
    };
    this.editingPersonId.set(person.id);
    this.editDraft.set(draft);
    this.editOriginalSnapshot.set(this.snapshotDraft(draft));
    this.showExtraPermissions.set(person.extraPermissionsCount > 0);
    this.statusBanner.set('');
  }

  closeEditPerson() {
    this.editingPersonId.set(null);
    this.editDraft.set(null);
  }

  updateEditDraft(patch: Partial<EditPersonDraft>) {
    const cur = this.editDraft();
    if (!cur) return;
    this.editDraft.set({ ...cur, ...patch });
  }

  toggleAllSubjects() {
    const cur = this.editDraft();
    if (!cur) return;
    if (cur.allSubjects) {
      this.editDraft.set({ ...cur, allSubjects: false, specialization: [] });
    } else {
      this.editDraft.set({ ...cur, allSubjects: true, specialization: [] });
    }
  }

  toggleDraftSubject(catId: string) {
    const cur = this.editDraft();
    if (!cur) return;
    const has = cur.specialization.includes(catId);
    const next = has
      ? cur.specialization.filter(id => id !== catId)
      : [...cur.specialization, catId];
    this.editDraft.set({ ...cur, specialization: next });
  }

  toggleDraftExtraPermission(permKey: string) {
    const cur = this.editDraft();
    if (!cur) return;
    const has = cur.extraPermissions.includes(permKey);
    const next = has
      ? cur.extraPermissions.filter(k => k !== permKey)
      : [...cur.extraPermissions, permKey];
    this.editDraft.set({ ...cur, extraPermissions: next });
  }

  async savePersonChanges() {
    const d = this.editDraft();
    if (!d || !this.canSavePerson()) return;

    const before = this.allPeople().find(p => p.id === d.id);
    this.savingPerson.set(true);
    try {
      // 1. Update public.user_roles with canonical DB role
      const dbRole = DB_ALLOWED_ROLES.has(d.role) ? d.role : 'teacher';
      const { error: roleErr } = await this.supabaseService.db
        .from('user_roles')
        .upsert({ user_id: d.id, role: dbRole }, { onConflict: 'user_id' });
      if (roleErr) throw roleErr;

      // 2. Update public.profiles (department, specialization, account_status)
      const finalSubjects = d.allSubjects ? [] : d.specialization;
      const accountStatus = d.canSignIn ? 'active' : 'suspended';
      const approvalStatus: 'approved' | 'suspended' = d.canSignIn ? 'approved' : 'suspended';

      const { error: profErr } = await this.supabaseService.db
        .from('profiles')
        .upsert({
          id: d.id,
          email: d.email,
          full_name: d.name,
          department: d.department.trim(),
          specialization: finalSubjects,
          account_status: accountStatus,
          updated_at: new Date().toISOString()
        }, { onConflict: 'id' });

      if (profErr) {
        // Fallback if account_status column is not yet migrated
        const { error: fallbackErr } = await this.supabaseService.db
          .from('profiles')
          .upsert({
            id: d.id,
            email: d.email,
            full_name: d.name,
            department: d.department.trim(),
            specialization: finalSubjects,
            bio: approvalStatus,
            updated_at: new Date().toISOString()
          }, { onConflict: 'id' });
        if (fallbackErr) throw fallbackErr;
      }

      // 3. Sync central system metadata registry
      const roleDefaults = new Set(this.getRoleDefaultPermissions(d.role));
      const cleanExtras = d.extraPermissions.filter(k => !roleDefaults.has(k));

      const metadata = await this.supabaseService.getSystemMetadata();
      if (!metadata.users) metadata.users = {};
      metadata.users[d.id] = {
        id: d.id,
        email: d.email,
        full_name: d.name,
        role: d.role,
        specialization: finalSubjects,
        permissions: cleanExtras,
        approval_status: approvalStatus
      };
      await this.supabaseService.saveSystemMetadata(metadata);

      const bannerMsg =
        before?.canSignIn && !d.canSignIn
          ? `${d.name} cannot sign in now.`
          : !before?.canSignIn && d.canSignIn
            ? `${d.name} can sign in again.`
            : `${d.name} saved.`;

      this.closeEditPerson();
      await this.loadUsersAndConfig();
      this.statusBanner.set(bannerMsg);
    } catch (err: any) {
      this.showToast('Failed to save changes: ' + err.message, 'error');
    } finally {
      this.savingPerson.set(false);
    }
  }

  // ==================== ROLES EDITOR ====================

  private toRoleSlug(name: string): string {
    return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'custom_role';
  }

  openAddRole() {
    this.statusBanner.set('');
    this.roleDraft.set({
      editingKey: null,
      name: '',
      description: '',
      permissions: []
    });
  }

  openEditRole(role: CustomRole) {
    if (this.isBuiltInRole(role.name)) return;
    this.statusBanner.set('');
    this.roleDraft.set({
      editingKey: role.name,
      name: this.getRoleLabel(role.name),
      description: role.description || '',
      permissions: [...(role.permissions || [])]
    });
  }

  closeRoleEditor() {
    this.roleDraft.set(null);
  }

  updateRoleDraft(patch: Partial<EditRoleDraft>) {
    const cur = this.roleDraft();
    if (!cur) return;
    this.roleDraft.set({ ...cur, ...patch });
  }

  toggleRoleDraftPermission(permKey: string) {
    const cur = this.roleDraft();
    if (!cur) return;
    const has = cur.permissions.includes(permKey);
    const next = has
      ? cur.permissions.filter(k => k !== permKey)
      : [...cur.permissions, permKey];
    this.roleDraft.set({ ...cur, permissions: next });
  }

  async saveRoleChanges() {
    const rd = this.roleDraft();
    if (!rd || !this.canSaveRole()) return;

    this.savingRole.set(true);
    const displayName = rd.name.trim();
    const newSlug = this.toRoleSlug(displayName);
    try {
      const metadata = await this.supabaseService.getSystemMetadata();
      const existing: CustomRole[] = Array.isArray(metadata.customRoles) && metadata.customRoles.length > 0
        ? metadata.customRoles
        : this.getDefaultRoles();

      if (rd.editingKey) {
        metadata.customRoles = existing.map(r =>
          r.name === rd.editingKey
            ? {
                ...r,
                name: newSlug,
                label: displayName,
                description: rd.description.trim(),
                permissions: rd.permissions,
                builtIn: false
              }
            : r
        );
        // Update any users referencing the old role key
        if (rd.editingKey !== newSlug && metadata.users) {
          for (const uid of Object.keys(metadata.users)) {
            if (metadata.users[uid].role === rd.editingKey) {
              metadata.users[uid].role = newSlug;
            }
          }
        }
      } else {
        metadata.customRoles = [
          ...existing,
          {
            name: newSlug,
            label: displayName,
            description: rd.description.trim(),
            permissions: rd.permissions,
            builtIn: false
          }
        ];
      }

      await this.supabaseService.saveSystemMetadata(metadata);
      this.closeRoleEditor();
      await this.loadUsersAndConfig();
      this.statusBanner.set(`“${displayName}” saved.`);
    } catch (err: any) {
      this.showToast('Failed to save role: ' + err.message, 'error');
    } finally {
      this.savingRole.set(false);
    }
  }

  async deleteEditingRole() {
    const rd = this.roleDraft();
    if (!rd?.editingKey || this.isBuiltInRole(rd.editingKey)) return;
    if (this.editingRoleUsersCount() > 0) return;

    const deletedLabel = this.getRoleLabel(rd.editingKey);
    this.savingRole.set(true);
    try {
      const metadata = await this.supabaseService.getSystemMetadata();
      const existing: CustomRole[] = Array.isArray(metadata.customRoles)
        ? metadata.customRoles
        : this.getDefaultRoles();
      metadata.customRoles = existing.filter(r => r.name !== rd.editingKey);
      await this.supabaseService.saveSystemMetadata(metadata);
      this.closeRoleEditor();
      await this.loadUsersAndConfig();
      this.statusBanner.set(`“${deletedLabel}” deleted.`);
    } catch (err: any) {
      this.showToast('Failed to delete role: ' + err.message, 'error');
    } finally {
      this.savingRole.set(false);
    }
  }

  // ==================== PAY AND COSTS ====================

  private toPayFormState(s: CompensationSettings): PayFormState {
    const qtypeRates: Record<string, string> = {};
    for (const item of this.questionTypeItems) {
      const val = s.qtypeRates?.[item.key];
      qtypeRates[item.key] = val !== undefined && val !== null && !isNaN(Number(val)) ? String(val) : '';
    }
    return {
      currency: s.currency === 'KHR' ? 'KHR' : 'USD',
      rateMode: s.rateMode === 'qtype' ? 'qtype' : 'flat',
      showEarningsToTeachers: !!s.showEarningsToTeachers,
      creatorRate: String(s.creatorBaseRate ?? 5),
      reviewerRate: String(s.reviewerBaseRate ?? 1),
      approverRate: String(s.approverBaseRate ?? 0.5),
      qtypeRates
    };
  }

  private clonePayState(state: PayFormState): PayFormState {
    return {
      ...state,
      qtypeRates: { ...state.qtypeRates }
    };
  }

  async loadCompensationSettings() {
    try {
      const settings = await this.supabaseService.getCompensationSettings();
      const formState = this.toPayFormState(settings);
      this.payForm.set(this.clonePayState(formState));
      this.savedPayForm.set(this.clonePayState(formState));
    } catch (e) {
      console.warn('Failed to load compensation settings in super-admin:', e);
    }
  }

  updatePayForm(patch: Partial<PayFormState>) {
    this.payForm.set({ ...this.payForm(), ...patch });
    this.statusBanner.set('');
  }

  updatePayQTypeRate(key: string, val: string) {
    const cur = this.payForm();
    this.payForm.set({
      ...cur,
      qtypeRates: { ...cur.qtypeRates, [key]: val }
    });
    this.statusBanner.set('');
  }

  undoPayChanges() {
    this.payForm.set(this.clonePayState(this.savedPayForm()));
    this.statusBanner.set('');
  }

  async saveCompensationSettings() {
    if (!this.canSavePay()) return;
    this.savingCompensation.set(true);
    try {
      const f = this.payForm();
      const qtypeRatesNum: Record<string, number> = {};
      for (const item of this.questionTypeItems) {
        const raw = (f.qtypeRates[item.key] || '').trim();
        if (raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0) {
          qtypeRatesNum[item.key] = Number(raw);
        }
      }

      const payload: CompensationSettings = {
        ...DEFAULT_COMPENSATION_SETTINGS,
        currency: f.currency,
        currencySymbol: f.currency === 'KHR' ? '៛' : '$',
        rateMode: f.rateMode,
        showEarningsToTeachers: f.showEarningsToTeachers,
        creatorBaseRate: Number(f.creatorRate),
        reviewerBaseRate: Number(f.reviewerRate),
        approverBaseRate: Number(f.approverRate),
        qtypeRates: qtypeRatesNum
      };

      const success = await this.supabaseService.saveCompensationSettings(payload);
      if (!success) throw new Error('Database save returned failure.');

      this.savedPayForm.set(this.clonePayState(f));
      this.statusBanner.set('Pay settings saved.');
    } catch (err: any) {
      this.showToast('Failed to save pay settings: ' + err.message, 'error');
    } finally {
      this.savingCompensation.set(false);
    }
  }

  // ==================== MOODLE USER SYNC ====================

  async openMoodleSyncPane() {
    this.closeEditPerson();
    this.showMoodleSyncPane.set(true);
    this.statusBanner.set('');
    await this.fetchMoodleStaffPreview();
  }

  closeMoodleSyncPane() {
    this.showMoodleSyncPane.set(false);
  }

  async fetchMoodleStaffPreview() {
    this.moodleSyncLoading.set(true);
    this.moodleSyncError.set('');
    try {
      const { data, error } = await this.supabaseService.db.functions.invoke('moodle-user-sync', {
        body: { action: 'preview' }
      });

      if (error) {
        throw new Error(error.message || 'Could not invoke moodle-user-sync function.');
      }
      if (!data?.ok) {
        throw new Error(data?.error || 'Moodle user preview failed.');
      }

      const users: MoodleStaffPreview[] = Array.isArray(data.users) ? data.users : [];
      this.moodleBaseUrl.set(data.moodle_url || '');
      this.moodleStaffList.set(users);

      // Pre-select all new and changed users by default
      const initialSelected = new Set<string>();
      for (const u of users) {
        if (u.sync_status === 'new' || u.sync_status === 'update') {
          initialSelected.add(u.email);
        }
      }
      this.moodleSelectedEmails.set(initialSelected);
    } catch (err: any) {
      this.moodleSyncError.set(err?.message || 'Could not load staff from Moodle.');
    } finally {
      this.moodleSyncLoading.set(false);
    }
  }

  toggleMoodleEmail(email: string) {
    const next = new Set(this.moodleSelectedEmails());
    if (next.has(email)) next.delete(email);
    else next.add(email);
    this.moodleSelectedEmails.set(next);
  }

  selectAllMoodleStaff() {
    const next = new Set<string>();
    for (const u of this.filteredMoodleStaff()) {
      next.add(u.email);
    }
    this.moodleSelectedEmails.set(next);
  }

  selectChangedMoodleStaff() {
    const next = new Set<string>();
    for (const u of this.moodleStaffList()) {
      if (u.sync_status === 'new' || u.sync_status === 'update') {
        next.add(u.email);
      }
    }
    this.moodleSelectedEmails.set(next);
  }

  clearMoodleSelection() {
    this.moodleSelectedEmails.set(new Set());
  }

  async runMoodleUserSync() {
    const emails = Array.from(this.moodleSelectedEmails());
    if (emails.length === 0 || this.moodleSyncRunning()) return;

    this.moodleSyncRunning.set(true);
    this.moodleSyncError.set('');
    try {
      const { data, error } = await this.supabaseService.db.functions.invoke('moodle-user-sync', {
        body: {
          action: 'sync',
          emails,
          update_existing_roles: this.moodleUpdateExistingRoles()
        }
      });

      if (error) {
        throw new Error(error.message || 'Moodle sync failed.');
      }
      if (!data?.ok) {
        throw new Error(data?.error || 'Moodle sync returned an error.');
      }

      const s = data.summary || { created: 0, updated: 0, unchanged: 0, error_count: 0 };
      await this.loadUsersAndConfig();
      this.showMoodleSyncPane.set(false);
      const parts: string[] = [];
      if (s.created) parts.push(`${s.created} added`);
      if (s.updated) parts.push(`${s.updated} updated`);
      if (s.unchanged) parts.push(`${s.unchanged} unchanged`);
      if (s.error_count) parts.push(`${s.error_count} failed`);
      this.statusBanner.set(`Synced from Moodle: ${parts.join(', ') || 'up to date'}.`);
    } catch (err: any) {
      this.moodleSyncError.set(err?.message || 'Could not sync users from Moodle.');
    } finally {
      this.moodleSyncRunning.set(false);
    }
  }

  // ==================== COMMON ====================

  showToast(detail: string, severity: 'success' | 'error' | 'info' = 'success', summary = 'Super Admin') {
    this.messageService.add({ severity, summary, detail });
  }

  async signOut() {
    this.closeMenus();
    await this.supabaseService.auth.signOut();
    this.router.navigate(['/auth']);
  }
}
