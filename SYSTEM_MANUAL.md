# 🚀 Moodle Question Bank — Complete Operational & Quality Assurance Manual

Welcome to the definitive operational and technical guide for the **Moodle Question Bank** system — a collaborative academic item-banking platform built with **Angular 21**, **TailwindCSS**, **PrimeNG**, and **Supabase (PostgreSQL + RLS + Edge Functions)**.

It enables **TAs, Subject Teachers, Peer Reviewers, QA Auditors, and Administrators** to collaboratively author, comment, diff, pre-test, audit, and export high-quality quiz questions for Moodle (`Moodle XML`, `GIFT`, `Aiken`, `.docx`).

---

## 🗺️ 1. Quality-Assured Multi-Role Workflow

```mermaid
flowchart TD
    A["1. Authoring (TA / Teacher)<br/>Draft + Bloom & LO + Live Pre-Flight Gate"] -->|"TA submits"| B["2. Teacher Verification<br/>Subject Teacher checks TA draft"]
    A -->|"Teacher submits (0 Blockers)"| C["3. Peer & QA Review<br/>Reviewer != Author + 5-Point Rubric + Field Comments"]
    B -->|"Approve to Pool"| C
    B -->|"Changes Requested"| A
    C -->|"Blocker Comments / Changes Requested"| A
    C -->|"Quorum Met & 0 Open Blockers"| D{"4. Pre-Test Calibration?"}
    D -->|"Yes"| E["5. Pinned Slido Pre-Test Room<br/>Collect 20+ responses -> p, D, r_pb, Distractors"]
    E -->|"Flagged / Weak Distractor"| A
    E -->|"Calibrated"| F["6. Admin Final Audit & Release<br/>Freeze Version (Immutable) -> Ready Bank"]
    D -->|"Waived by Admin"| F
    F -->|"Export"| G["7. Moodle XML / GIFT Production Export"]
    F -.->|"Need revision later?"| H["Branch Draft v+1<br/>(v stays frozen in Ready)"]
    H --> A
```

---

## 👥 2. Role Responsibility Matrix (RACI)

| Role | Database Role Key | Core Responsibilities | Quality & Security Guardrails |
| :--- | :--- | :--- | :--- |
| **Teaching Assistant (TA)** | `assistant_teacher` | Drafts items, imports DOCX banks, fixes Khmer spelling & formatting, resolves comments. | Submits to `pending_teacher_review`; cannot approve or delete others' answers. |
| **Subject Teacher** | `teacher` | Authors items with Bloom's level & Learning Outcomes, verifies TA drafts, performs peer reviews. | **Separation of Duties:** Cannot approve their own authored question. |
| **QA / Language Auditor** | `qa_auditor` | Audits Khmer orthography, Moodle formatting, rubric compliance, and distractor health. | Reviews without mutating frozen production items. |
| **Administrator** | `admin` | Assigns multiple peer reviewers, launches pinned Slido Pre-Test Rooms, executes final release, exports Moodle XML, settles teacher compensation. | Released (`approved`) items are frozen; edits branch cleanly to Draft `v+1`. |
| **Super Administrator** | `super_admin` | Manages user accounts (`active`/`pending`/`suspended`), custom roles, specializations, and compensation rates. | Stored atomically in `system_settings` and `profiles.account_status`. |

---

## 💾 3. Database Schema Reference

All tables reside in Supabase PostgreSQL with Row-Level Security (RLS) enabled. Apply migrations in chronological order inside **Supabase Dashboard → SQL Editor**:

1. `supabase/migrations/20260924_question_pretesting_engine.sql`
2. `supabase/migrations/20261020_fix_answers_and_questions_update_rls.sql`
3. `supabase/migrations/20261104_pretest_rooms.sql`
4. `supabase/migrations/20261110_fix_assignments_rls.sql`
5. **`supabase/migrations/20261217_quality_workflow_and_security_upgrade.sql`** *(Latest QA, Security & Pre-Testing 2.0 Upgrade)*

| Table Name | Purpose |
| :--- | :--- |
| `profiles` | User profile metadata, specialization IDs, avatar framing, and `account_status` (`active`, `pending`, `suspended`). |
| `user_roles` | Authoritative role mapping (`super_admin`, `admin`, `qa_auditor`, `teacher`, `assistant_teacher`). |
| `system_settings` | Atomic JSONB key-value store for global configuration (roles, compensation rates, user registry). |
| `question_categories` | Hierarchical subject/category taxonomy (`parent_id`, `sort_order`, `is_global`). |
| `questions` | Versioned question records (`version`, `parent_id`, `row_version` optimistic lock, `status`, `bloom_level`, `learning_outcome`, `expected_difficulty`, `content_hash`, psychometric metrics `total_attempts`, `difficulty_index`, `discrimination_index`). |
| `answers` | Answer options on the **0–100 Moodle percentage scale** (`100` = full credit, `0` = incorrect, Moodle-allowed partial credits). |
| `question_comments` | **Threaded, field-anchored comments** (`general`, `stem`, `choice`, `feedback`) with severity (`blocker`, `suggestion`, `note`) and `resolved_at`/`resolved_by` tracking. Posting comments never clones a new question version. |
| `question_reviews` | **Per-reviewer rubric sign-offs** (`approved`, `changes_requested`, `rejected`) tied to a specific question version. Content edits automatically mark prior reviews `is_stale = true`. |
| `question_audit_logs` | **Immutable append-only audit trail** recording edits, comments, review sign-offs, status transitions, and version branches. |
| `assignments` | Peer-review task allocations linking `question_id` and `assigned_to_id`. |
| `test_rooms` & `test_room_questions` | Slido-style live 6-digit PIN rooms with explicit question pinning (`test_room_questions`), falling back to subject testing pool if unpinned. |
| `test_sessions` & `test_responses` | Candidate pre-test sessions and individual option selections powering $p$, $D$, Point-Biserial $r_{pb}$, and distractor analysis. |
| `payment_ledger` | Immutable settlement records for author, reviewer, and approver payouts. |
| `notifications` | Real-time in-app alerts + optional Supabase Edge Function (`send-telegram-alert`) for production environments. |

---

## 🛡️ 4. Automated Quality Gates & Psychometric Calibration

### Pre-Flight Quality Gate (Enforced Before Submit & Release)
- **Answer Key Validity**: Single-answer MCQs must have one `100%` option; multi-answer positive grades must sum to `100%`; detects corrupted 0–1 fractions (`1.0`).
- **Duplicate Checks**: Blocks duplicate options within a question and flags near-duplicate stems in the same subject.
- **Haladyna MCQ Lints**: Warns on unbolded negative phrasing (`NOT`, `EXCEPT`, `មិនមែន`), `"All/None of the above"`, missing rationale feedback, and unset Bloom's level.
- **Khmer Spellcheck**: Integrated MoEYS / GoDigital / Sophat.Space lexicon with inline highlighting and double-click dictionary lookup.
- **Open Blocker Comments**: Blocks release until all `blocker` comments are explicitly resolved.

### Pre-Testing 2.0 Calibration Targets
- **Sample Size**: $N \ge 20$ submitted responses
- **Difficulty Index ($p$)**: Optimal range $0.30 \le p \le 0.85$
- **Discrimination Index ($D$)**: Strong separation $D \ge 0.25$
- **Point-Biserial ($r_{pb}$)**: Positive correlation $r_{pb} \ge 0.25$
- **Distractor Efficiency**: Each wrong option picked by $\ge 5\%$ of candidates and not favored more by top-third scorers than bottom-third scorers.

---

## ⚙️ 5. Local Development & Verification

```bash
# 1. Install dependencies
npm install

# 2. Start local dev server (http://localhost:4200/)
npm start

# 3. Run unit tests (Vitest)
npm test -- --watch=false

# 4. Production build verification
npm run build
```

> [!WARNING]
> **Workspace Hygiene**: Never store active Git repositories inside OneDrive/cloud-synced folders, as background sync can split `.git/refs` and create `*-LAPTOP-*` conflict files. Always clone to a local path (e.g., `C:\dev\moodle-question-bank`) and synchronize via GitHub.
>
> **Security**: Never commit real user passwords or Supabase service-role keys into documentation or source control. Manage test accounts directly in Supabase Auth.
