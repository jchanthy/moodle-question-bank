-- =====================================================================
-- Local Development Mock Data Seed (Zero Production Data)
-- Runs automatically on `supabase start` / `npm run db:reset`.
--
-- Local Test Accounts (Password for all: password123):
--   1. superadmin@local.test (super_admin — User & Role Management at /super-admin)
--   2. admin@local.test      (admin — Question Review & Approval at /admin)
--   3. qa@local.test         (qa_auditor — Language & QA Reviewer)
--   4. teacher@local.test    (teacher — Senior Teacher)
--   5. teacher2@local.test   (teacher — Peer Reviewer)
--   6. assistant@local.test  (assistant_teacher — TA)
-- =====================================================================

DO $$
DECLARE
  v_superadmin_id UUID := '11111111-1111-4111-8111-111111111110';
  v_admin_id      UUID := '11111111-1111-4111-8111-111111111111';
  v_qa_id         UUID := '11111111-1111-4111-8111-111111111112';
  v_teacher_id    UUID := '22222222-2222-4222-8222-222222222222';
  v_teacher2_id   UUID := '22222222-2222-4222-8222-222222222223';
  v_assistant_id  UUID := '33333333-3333-4333-8333-333333333333';

  -- Categories & Sub-categories
  v_cat_ai       UUID := 'aaaa1111-1111-4111-8111-111111111111';
  v_cat_ai_l1    UUID := 'aaaa2222-2222-4222-8222-222222222222';
  v_cat_ai_l2    UUID := 'aaaa3333-3333-4333-8333-333333333333';
  v_cat_cyber    UUID := 'bbbb1111-1111-4111-8111-111111111111';
  v_cat_cyber_l1 UUID := 'bbbb2222-2222-4222-8222-222222222222';
  v_cat_ict      UUID := 'dddd1111-1111-4111-8111-111111111111';

  -- Sample Questions across all workflow statuses
  v_q1 UUID := 'cccc1111-1111-4111-8111-111111111111'; -- Draft (Teacher)
  v_q2 UUID := 'cccc2222-2222-4222-8222-222222222222'; -- Admin Review (Teacher)
  v_q3 UUID := 'cccc3333-3333-4333-8333-333333333333'; -- Approved / Ready (Teacher)
  v_q4 UUID := 'cccc4444-4444-4444-8444-444444444444'; -- Rejected / Needs Revision (Teacher)
  v_q5 UUID := 'cccc5555-5555-4555-8555-555555555555'; -- Pre-Testing Pool (Teacher)
  v_q6 UUID := 'cccc6666-6666-4666-8666-666666666666'; -- Teacher Review (Submitted by TA)
  v_q7 UUID := 'cccc7777-7777-4777-8777-777777777777'; -- Draft (Teacher 2)
  v_q8 UUID := 'cccc8888-8888-4888-8888-888888888888'; -- Admin Review (Teacher 2)
  v_q9 UUID := 'cccc9999-9999-4999-8999-999999999999'; -- MCQ with Image (Admin Review, Teacher)
  v_q10 UUID := 'ccccaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; -- Drag & Drop onto Image (Admin Review, Teacher)
  v_q11 UUID := 'ccccbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; -- Drag & Drop into Text (Draft, Teacher)
  v_q12 UUID := 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; -- Matching Pairs (Admin Review, Teacher)
  v_q13 UUID := 'ccccdddd-dddd-4ddd-8ddd-dddddddddddd'; -- Cloud Service Layers (Drag & Drop onto Image, Draft, Teacher)
  v_q14 UUID := 'cccceeee-eeee-4eee-8eee-eeeeeeeeeeee'; -- Server Rack Hardware (Drag & Drop Markers, Draft, Teacher)

  v_img_cloud    TEXT := 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2MDAiIGhlaWdodD0iMjcwIiB2aWV3Qm94PSIwIDAgNjAwIDI3MCI+PHJlY3Qgd2lkdGg9IjYwMCIgaGVpZ2h0PSIyNzAiIGZpbGw9IiNmOGZhZmMiLz48dGV4dCB4PSIzMDAiIHk9IjI4IiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIxNiIgZm9udC13ZWlnaHQ9ImJvbGQiIGZpbGw9IiMxMzI4NGMiPkNsb3VkIENvbXB1dGluZyBTZXJ2aWNlIE1vZGVsIExheWVyczwvdGV4dD48cmVjdCB4PSI2MCIgeT0iNDgiIHdpZHRoPSI0ODAiIGhlaWdodD0iNTgiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iIzNkYjVlNiIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtZGFzaGFycmF5PSI2LDQiLz48dGV4dCB4PSIxNTAiIHk9IjgyIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIxMiIgZmlsbD0iIzY0NzQ4YiI+RW5kLVVzZXIgQXBwcyAoR21haWwsIERvY3MpPC90ZXh0PjxyZWN0IHg9IjYwIiB5PSIxMTgiIHdpZHRoPSI0ODAiIGhlaWdodD0iNTgiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iIzNkYjVlNiIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtZGFzaGFycmF5PSI2LDQiLz48dGV4dCB4PSIxNTAiIHk9IjE1MiIgZm9udC1mYW1pbHk9IkFyaWFsLHNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMTIiIGZpbGw9IiM2NDc0OGIiPkFwcCBSdW50aW1lICZhbXA7IE1hbmFnZWQgREI8L3RleHQ+PHJlY3QgeD0iNjAiIHk9IjE4OCIgd2lkdGg9IjQ4MCIgaGVpZ2h0PSI1OCIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjM2RiNWU2IiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1kYXNoYXJyYXk9IjYsNCIvPjx0ZXh0IHg9IjE1MCIgeT0iMjIyIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIxMiIgZmlsbD0iIzY0NzQ4YiI+VmlydHVhbCBTZXJ2ZXJzLCBTdG9yYWdlICZhbXA7IE5ldHdvcms8L3RleHQ+PC9zdmc+';
  v_img_rack     TEXT := 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2MDAiIGhlaWdodD0iMjQwIiB2aWV3Qm94PSIwIDAgNjAwIDI0MCI+PHJlY3Qgd2lkdGg9IjYwMCIgaGVpZ2h0PSIyNDAiIGZpbGw9IiNmOGZhZmMiLz48dGV4dCB4PSIzMDAiIHk9IjI4IiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIxNiIgZm9udC13ZWlnaHQ9ImJvbGQiIGZpbGw9IiMxMzI4NGMiPkRhdGEgQ2VudGVyIFNlcnZlciBSYWNrIE92ZXJ2aWV3PC90ZXh0PjxyZWN0IHg9IjQ1IiB5PSI1NSIgd2lkdGg9IjE1MCIgaGVpZ2h0PSIxNDUiIGZpbGw9IiNlZWY5ZmUiIHN0cm9rZT0iIzEzMjg0YyIgc3Ryb2tlLXdpZHRoPSIyIi8+PGNpcmNsZSBjeD0iMTIwIiBjeT0iMTI4IiByPSIyOCIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjZmY0NTM5IiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1kYXNoYXJyYXk9IjUsNCIvPjx0ZXh0IHg9IjEyMCIgeT0iMTg1IiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIxMSIgZmlsbD0iIzY0NzQ4YiI+VGFyZ2V0IEFyZWEgQTwvdGV4dD48cmVjdCB4PSIyMjUiIHk9IjU1IiB3aWR0aD0iMTUwIiBoZWlnaHQ9IjE0NSIgZmlsbD0iI2VlZjlmZSIgc3Ryb2tlPSIjMTMyODRjIiBzdHJva2Utd2lkdGg9IjIiLz48Y2lyY2xlIGN4PSIzMDAiIGN5PSIxMjgiIHI9IjI4IiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiNmZjQ1MzkiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWRhc2hhcnJheT0iNSw0Ii8+PHRleHQgeD0iMzAwIiB5PSIxODUiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSJBcmlhbCxzYW5zLXNlcmlmIiBmb250LXNpemU9IjExIiBmaWxsPSIjNjQ3NDhiIj5UYXJnZXQgQXJlYSBCPC90ZXh0PjxyZWN0IHg9IjQwNSIgeT0iNTUiIHdpZHRoPSIxNTAiIGhlaWdodD0iMTQ1IiBmaWxsPSIjZWVmOWZlIiBzdHJva2U9IiMxMzI4NGMiIHN0cm9rZS13aWR0aD0iMiIvPjxjaXJjbGUgY3g9IjQ4MCIgY3k9IjEyOCIgcj0iMjgiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iI2ZmNDUzOSIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtZGFzaGFycmF5PSI1LDQiLz48dGV4dCB4PSI0ODAiIHk9IjE4NSIgdGV4dC1hbmNob3I9Im1pZGRsZSIgZm9udC1mYW1pbHk9IkFyaWFsLHNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMTEiIGZpbGw9IiM2NDc0OGIiPlRhcmdldCBBcmVhIEM8L3RleHQ+PC9zdmc+';

  v_img_security TEXT := 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2MDAiIGhlaWdodD0iMjIwIiB2aWV3Qm94PSIwIDAgNjAwIDIyMCI+PHJlY3Qgd2lkdGg9IjYwMCIgaGVpZ2h0PSIyMjAiIGZpbGw9IiNmOGZhZmMiLz48dGV4dCB4PSIzMDAiIHk9IjMwIiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIxNiIgZm9udC13ZWlnaHQ9ImJvbGQiIGZpbGw9IiMxMzI4NGMiPldlYiBBcHBsaWNhdGlvbiBTZWN1cml0eSBBcmNoaXRlY3R1cmU8L3RleHQ+PHJlY3QgeD0iMjUiIHk9Ijc1IiB3aWR0aD0iMTEwIiBoZWlnaHQ9IjcwIiBmaWxsPSIjZWVmOWZlIiBzdHJva2U9IiMxMzI4NGMiIHN0cm9rZS13aWR0aD0iMiIvPjx0ZXh0IHg9IjgwIiB5PSIxMTUiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSJBcmlhbCxzYW5zLXNlcmlmIiBmb250LXNpemU9IjEzIiBmb250LXdlaWdodD0iYm9sZCIgZmlsbD0iIzEzMjg0YyI+QnJvd3NlcjwvdGV4dD48bGluZSB4MT0iMTM1IiB5MT0iMTEwIiB4Mj0iMTc1IiB5Mj0iMTEwIiBzdHJva2U9IiMzZGI1ZTYiIHN0cm9rZS13aWR0aD0iMyIvPjxyZWN0IHg9IjE3NSIgeT0iNzUiIHdpZHRoPSIxMTAiIGhlaWdodD0iNzAiIGZpbGw9IiMxMzI4NGMiIHN0cm9rZT0iIzNkYjVlNiIgc3Ryb2tlLXdpZHRoPSIzIi8+PHRleHQgeD0iMjMwIiB5PSIxMDgiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSJBcmlhbCxzYW5zLXNlcmlmIiBmb250LXNpemU9IjE0IiBmb250LXdlaWdodD0iYm9sZCIgZmlsbD0iI2ZmZmZmZiI+Wm9uZSBbP108L3RleHQ+PHRleHQgeD0iMjMwIiB5PSIxMjgiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSJBcmlhbCxzYW5zLXNlcmlmIiBmb250LXNpemU9IjExIiBmaWxsPSIjM2RiNWU2Ij5UcmFmZmljIEZpbHRlcjwvdGV4dD48bGluZSB4MT0iMjg1IiB5MT0iMTEwIiB4Mj0iMzI1IiB5Mj0iMTEwIiBzdHJva2U9IiMzZGI1ZTYiIHN0cm9rZS13aWR0aD0iMyIvPjxyZWN0IHg9IjMyNSIgeT0iNzUiIHdpZHRoPSIxMTAiIGhlaWdodD0iNzAiIGZpbGw9IiNlZWY5ZmUiIHN0cm9rZT0iIzEzMjg0YyIgc3Ryb2tlLXdpZHRoPSIyIi8+PHRleHQgeD0iMzgwIiB5PSIxMTUiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSJBcmlhbCxzYW5zLXNlcmlmIiBmb250LXNpemU9IjEzIiBmb250LXdlaWdodD0iYm9sZCIgZmlsbD0iIzEzMjg0YyI+V2ViIFNlcnZlcjwvdGV4dD48bGluZSB4MT0iNDM1IiB5MT0iMTEwIiB4Mj0iNDcwIiB5Mj0iMTEwIiBzdHJva2U9IiMzZGI1ZTYiIHN0cm9rZS13aWR0aD0iMyIvPjxyZWN0IHg9IjQ3MCIgeT0iNzUiIHdpZHRoPSIxMDUiIGhlaWdodD0iNzAiIGZpbGw9IiNlZWY5ZmUiIHN0cm9rZT0iIzEzMjg0YyIgc3Ryb2tlLXdpZHRoPSIyIi8+PHRleHQgeD0iNTIyIiB5PSIxMTUiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSJBcmlhbCxzYW5zLXNlcmlmIiBmb250LXNpemU9IjEzIiBmb250LXdlaWdodD0iYm9sZCIgZmlsbD0iIzEzMjg0YyI+RGF0YWJhc2U8L3RleHQ+PC9zdmc+';
  v_img_arch     TEXT := 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2MDAiIGhlaWdodD0iMjQwIiB2aWV3Qm94PSIwIDAgNjAwIDI0MCI+PHJlY3Qgd2lkdGg9IjYwMCIgaGVpZ2h0PSIyNDAiIGZpbGw9IiNmOGZhZmMiLz48dGV4dCB4PSIzMDAiIHk9IjMwIiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIxNiIgZm9udC13ZWlnaHQ9ImJvbGQiIGZpbGw9IiMxMzI4NGMiPkJhc2ljIENvbXB1dGVyIEFyY2hpdGVjdHVyZSBEaWFncmFtPC90ZXh0PjxyZWN0IHg9IjM1IiB5PSI3NSIgd2lkdGg9IjE0MCIgaGVpZ2h0PSIxMDAiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iIzNkYjVlNiIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtZGFzaGFycmF5PSI2LDQiLz48dGV4dCB4PSIxMDUiIHk9IjEzMCIgdGV4dC1hbmNob3I9Im1pZGRsZSIgZm9udC1mYW1pbHk9IkFyaWFsLHNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMTQiIGZvbnQtd2VpZ2h0PSJib2xkIiBmaWxsPSIjM2RiNWU2Ij5Ecm9wIFpvbmUgMTwvdGV4dD48bGluZSB4MT0iMTc1IiB5MT0iMTI1IiB4Mj0iMjMwIiB5Mj0iMTI1IiBzdHJva2U9IiMxMzI4NGMiIHN0cm9rZS13aWR0aD0iMyIvPjxyZWN0IHg9IjIzMCIgeT0iNzUiIHdpZHRoPSIxNDAiIGhlaWdodD0iMTAwIiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiMzZGI1ZTYiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWRhc2hhcnJheT0iNiw0Ii8+PHRleHQgeD0iMzAwIiB5PSIxMzAiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGZvbnQtZmFtaWx5PSJBcmlhbCxzYW5zLXNlcmlmIiBmb250LXNpemU9IjE0IiBmb250LXdlaWdodD0iYm9sZCIgZmlsbD0iIzNkYjVlNiI+RHJvcCBab25lIDI8L3RleHQ+PGxpbmUgeDE9IjM3MCIgeTE9IjEyNSIgeDI9IjQyNSIgeTI9IjEyNSIgc3Ryb2tlPSIjMTMyODRjIiBzdHJva2Utd2lkdGg9IjMiLz48cmVjdCB4PSI0MjUiIHk9Ijc1IiB3aWR0aD0iMTQwIiBoZWlnaHQ9IjEwMCIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjM2RiNWU2IiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1kYXNoYXJyYXk9IjYsNCIvPjx0ZXh0IHg9IjQ5NSIgeT0iMTMwIiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIxNCIgZm9udC13ZWlnaHQ9ImJvbGQiIGZpbGw9IiMzZGI1ZTYiPkRyb3AgWm9uZSAzPC90ZXh0Pjwvc3ZnPg==';

  v_pw_hash TEXT := crypt('password123', gen_salt('bf'));
BEGIN
  -- 1. Local auth.users
  INSERT INTO auth.users (
    id, instance_id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    created_at, updated_at, confirmation_token, recovery_token, email_change_token_new, email_change
  ) VALUES
    (
      v_superadmin_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      'superadmin@local.test', v_pw_hash, now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"full_name":"Local Super Admin"}'::jsonb,
      now(), now(), '', '', '', ''
    ),
    (
      v_admin_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      'admin@local.test', v_pw_hash, now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"full_name":"Local Admin Reviewer"}'::jsonb,
      now(), now(), '', '', '', ''
    ),
    (
      v_qa_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      'qa@local.test', v_pw_hash, now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"full_name":"Local QA Auditor"}'::jsonb,
      now(), now(), '', '', '', ''
    ),
    (
      v_teacher_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      'teacher@local.test', v_pw_hash, now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"full_name":"Sokha Teacher"}'::jsonb,
      now(), now(), '', '', '', ''
    ),
    (
      v_teacher2_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      'teacher2@local.test', v_pw_hash, now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"full_name":"Dara Reviewer"}'::jsonb,
      now(), now(), '', '', '', ''
    ),
    (
      v_assistant_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
      'assistant@local.test', v_pw_hash, now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"full_name":"Vanna Assistant"}'::jsonb,
      now(), now(), '', '', '', ''
    )
  ON CONFLICT (id) DO NOTHING;

  -- 2. auth.identities for email/password login
  INSERT INTO auth.identities (
    id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at
  ) VALUES
    (v_superadmin_id, v_superadmin_id, v_superadmin_id::text, jsonb_build_object('sub', v_superadmin_id::text, 'email', 'superadmin@local.test'), 'email', now(), now(), now()),
    (v_admin_id, v_admin_id, v_admin_id::text, jsonb_build_object('sub', v_admin_id::text, 'email', 'admin@local.test'), 'email', now(), now(), now()),
    (v_qa_id, v_qa_id, v_qa_id::text, jsonb_build_object('sub', v_qa_id::text, 'email', 'qa@local.test'), 'email', now(), now(), now()),
    (v_teacher_id, v_teacher_id, v_teacher_id::text, jsonb_build_object('sub', v_teacher_id::text, 'email', 'teacher@local.test'), 'email', now(), now(), now()),
    (v_teacher2_id, v_teacher2_id, v_teacher2_id::text, jsonb_build_object('sub', v_teacher2_id::text, 'email', 'teacher2@local.test'), 'email', now(), now(), now()),
    (v_assistant_id, v_assistant_id, v_assistant_id::text, jsonb_build_object('sub', v_assistant_id::text, 'email', 'assistant@local.test'), 'email', now(), now(), now())
  ON CONFLICT DO NOTHING;

  -- 3. Profiles & Roles
  INSERT INTO public.profiles (id, full_name, email, account_status, department)
  VALUES
    (v_superadmin_id, 'Local Super Admin', 'superadmin@local.test', 'active', 'System Admin'),
    (v_admin_id, 'Local Admin Reviewer', 'admin@local.test', 'active', 'IDG QA'),
    (v_qa_id, 'Local QA Auditor', 'qa@local.test', 'active', 'Quality Assurance'),
    (v_teacher_id, 'Sokha Teacher', 'teacher@local.test', 'active', 'AI & Digital Skills'),
    (v_teacher2_id, 'Dara Reviewer', 'teacher2@local.test', 'active', 'Cybersecurity'),
    (v_assistant_id, 'Vanna Assistant', 'assistant@local.test', 'active', 'Teaching Support')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.user_roles (user_id, role)
  VALUES
    (v_superadmin_id, 'super_admin'),
    (v_admin_id, 'admin'),
    (v_qa_id, 'qa_auditor'),
    (v_teacher_id, 'teacher'),
    (v_teacher2_id, 'teacher'),
    (v_assistant_id, 'assistant_teacher')
  ON CONFLICT (user_id) DO NOTHING;

  -- 4. Hierarchical Categories & Sub-Categories
  INSERT INTO public.question_categories (id, name, description, parent_id, sort_order, is_global, created_by)
  VALUES
    (v_cat_ai, 'AI Fundamentals', 'Core AI literacy & prompt engineering', NULL, 1, true, v_admin_id),
    (v_cat_ai_l1, 'Lesson 1', 'Introduction to Prompting', v_cat_ai, 2, true, v_teacher_id),
    (v_cat_ai_l2, 'Lesson 2', 'Evaluating AI Outputs', v_cat_ai, 3, true, v_teacher_id),
    (v_cat_cyber, 'Cybersecurity & Data Privacy', 'Digital safety, MFA, and data protection', NULL, 4, true, v_admin_id),
    (v_cat_cyber_l1, 'Module 1', 'Authentication & Passwords', v_cat_cyber, 5, true, v_teacher2_id),
    (v_cat_ict, 'ICT Fundamentals', 'General computing concepts', NULL, 6, true, v_admin_id)
  ON CONFLICT (id) DO NOTHING;

  -- 5. Sample Questions across all statuses
  INSERT INTO public.questions (
    id, name, question_text, general_feedback, qtype, status, version,
    category_id, created_by, bloom_level, expected_difficulty, metadata
  ) VALUES
    (
      v_q1, 'Prompt Clarity (Draft)', 'តើការអនុវត្តមួយណា ដែលអាចជួយបង្កើត Prompt ឱ្យមានប្រសិទ្ធភាព?',
      'A clear role, context, and output format produces consistent AI results.',
      'multichoice', 'draft', 1, v_cat_ai_l1, v_teacher_id, 'understand', 'easy',
      jsonb_build_object('author_id', v_teacher_id, 'author_name', 'Sokha Teacher', 'author_email', 'teacher@local.test', 'single', true, 'tags', jsonb_build_array('l1', 'prompting'))
    ),
    (
      v_q2, 'AI Hallucination Check (Admin Review)', 'What is the best way to reduce the risk of AI hallucinations in an official report?',
      'Always verify factual claims against primary sources.',
      'multichoice', 'pending_review', 1, v_cat_ai_l2, v_teacher_id, 'apply', 'medium',
      jsonb_build_object('author_id', v_teacher_id, 'author_name', 'Sokha Teacher', 'author_email', 'teacher@local.test', 'single', true, 'tags', jsonb_build_array('l2', 'ethics'))
    ),
    (
      v_q3, 'HTTPS Encryption (Ready)', 'HTTPS encrypts data in transit between a web browser and the server.',
      'HTTPS uses TLS to encrypt HTTP traffic.',
      'truefalse', 'approved', 1, v_cat_cyber_l1, v_teacher_id, 'remember', 'easy',
      jsonb_build_object('author_id', v_teacher_id, 'author_name', 'Sokha Teacher', 'author_email', 'teacher@local.test', 'single', true, 'tags', jsonb_build_array('l1', 'ready'))
    ),
    (
      v_q4, 'Password Strength (Rejected)', 'Which password policy provides the strongest protection against brute-force attacks?',
      'Long passphrases combined with MFA provide strong defense.',
      'multichoice', 'rejected', 1, v_cat_cyber_l1, v_teacher_id, 'analyze', 'medium',
      jsonb_build_object('author_id', v_teacher_id, 'author_name', 'Sokha Teacher', 'author_email', 'teacher@local.test', 'single', true, 'tags', jsonb_build_array('l2', 'security'), 'review_notes', 'Please clarify the distractor wording in Option C.')
    ),
    (
      v_q5, 'MFA Definition (Pre-Testing)', 'What does MFA stand for in cybersecurity?',
      'MFA requires two or more independent verification factors.',
      'multichoice', 'testing', 1, v_cat_cyber_l1, v_teacher_id, 'remember', 'easy',
      jsonb_build_object('author_id', v_teacher_id, 'author_name', 'Sokha Teacher', 'author_email', 'teacher@local.test', 'single', true, 'pretest_origin', 'ready', 'tags', jsonb_build_array('l1', 'mfa'))
    ),
    (
      v_q6, 'Phishing Indicator (TA Submission)', 'Which of the following is the strongest sign of a phishing email?',
      'Urgent requests for credentials from mismatched domains are classic phishing indicators.',
      'multichoice', 'pending_teacher_review', 1, v_cat_cyber, v_assistant_id, 'understand', 'easy',
      jsonb_build_object('author_id', v_assistant_id, 'author_name', 'Vanna Assistant', 'author_email', 'assistant@local.test', 'single', true, 'tags', jsonb_build_array('l1', 'phishing'))
    ),
    (
      v_q7, 'Cloud Backup Basics (Draft T2)', 'Which backup strategy follows the 3-2-1 rule?',
      '3 copies, 2 different media types, 1 offsite copy.',
      'multichoice', 'draft', 1, v_cat_ict, v_teacher2_id, 'understand', 'medium',
      jsonb_build_object('author_id', v_teacher2_id, 'author_name', 'Dara Reviewer', 'author_email', 'teacher2@local.test', 'single', true, 'tags', jsonb_build_array('l2', 'backup'))
    ),
    (
      v_q8, 'SQL Injection Prevention (Admin Review T2)', 'Which technique best prevents SQL injection vulnerabilities?',
      'Parameterized queries separate SQL code from user input.',
      'multichoice', 'pending_review', 1, v_cat_cyber, v_teacher2_id, 'apply', 'hard',
      jsonb_build_object('author_id', v_teacher2_id, 'author_name', 'Dara Reviewer', 'author_email', 'teacher2@local.test', 'single', true, 'tags', jsonb_build_array('l3', 'owasp'))
    ),
    (
      v_q9, 'Network Security Diagram (With Image)', 'Based on the architecture diagram below, which security component sits in Zone [?] to filter malicious HTTP traffic before it reaches the Web Server?',
      'A Web Application Firewall (WAF) inspects and filters incoming HTTP/HTTPS traffic.',
      'multichoice', 'pending_review', 1, v_cat_cyber, v_teacher_id, 'understand', 'medium',
      jsonb_build_object(
        'author_id', v_teacher_id,
        'author_name', 'Sokha Teacher',
        'author_email', 'teacher@local.test',
        'single', true,
        'image_url', v_img_security,
        'image_filename', 'security_architecture.svg',
        'tags', jsonb_build_array('l2', 'security', 'image')
      )
    ),
    (
      v_q10, 'Computer Architecture (Drag & Drop onto Image)', 'Drag each hardware component label onto the correct drop zone in the computer architecture diagram.',
      'Data flows from Input Devices -> CPU (Processor) -> Storage / Output.',
      'ddimageortext', 'pending_review', 1, v_cat_ict, v_teacher_id, 'apply', 'medium',
      jsonb_build_object(
        'author_id', v_teacher_id,
        'author_name', 'Sokha Teacher',
        'author_email', 'teacher@local.test',
        'shuffleanswers', true,
        'image_url', v_img_arch,
        'bg_filename', 'computer_architecture.svg',
        'ddimageortext_drops', jsonb_build_array(
          jsonb_build_object('draggroup', 1, 'infinite', false, 'xleft', 105, 'ytop', 125, 'hasDrop', true),
          jsonb_build_object('draggroup', 1, 'infinite', false, 'xleft', 300, 'ytop', 125, 'hasDrop', true),
          jsonb_build_object('draggroup', 1, 'infinite', false, 'xleft', 495, 'ytop', 125, 'hasDrop', true)
        ),
        'tags', jsonb_build_array('l1', 'hardware', 'ddimageortext')
      )
    ),
    (
      v_q11, 'HTTPS Encryption (Drag & Drop into Text)', 'In HTTPS, the [[1]] protocol encrypts web traffic using [[2]] certificates to protect [[3]] between the browser and server.',
      'TLS and X.509 digital certificates protect communication in transit.',
      'ddwtos', 'draft', 1, v_cat_cyber_l1, v_teacher_id, 'understand', 'easy',
      jsonb_build_object(
        'author_id', v_teacher_id,
        'author_name', 'Sokha Teacher',
        'author_email', 'teacher@local.test',
        'shuffleanswers', true,
        'ddwtos_options', jsonb_build_array(
          jsonb_build_object('group', 1, 'infinite', false),
          jsonb_build_object('group', 1, 'infinite', false),
          jsonb_build_object('group', 1, 'infinite', false),
          jsonb_build_object('group', 1, 'infinite', false)
        ),
        'tags', jsonb_build_array('l2', 'security', 'ddwtos')
      )
    ),
    (
      v_q12, 'Network Protocols (Matching)', 'Match each network protocol on the left with its primary purpose on the right.',
      'HTTPS secures web traffic, DNS resolves domain names, and SSH provides encrypted remote shell access.',
      'match', 'pending_review', 1, v_cat_cyber, v_teacher_id, 'remember', 'easy',
      jsonb_build_object(
        'author_id', v_teacher_id,
        'author_name', 'Sokha Teacher',
        'author_email', 'teacher@local.test',
        'shuffleanswers', true,
        'tags', jsonb_build_array('l1', 'networking', 'match')
      )
    ),
    (
      v_q13, 'Cloud Service Layers (Drag & Drop onto Image)', 'Drag each cloud service model (SaaS, PaaS, IaaS) onto the matching layer in the diagram.',
      'SaaS provides end-user apps, PaaS provides managed runtimes/databases, and IaaS provides virtualized servers and networking.',
      'ddimageortext', 'draft', 1, v_cat_ict, v_teacher_id, 'understand', 'easy',
      jsonb_build_object(
        'author_id', v_teacher_id,
        'author_name', 'Sokha Teacher',
        'author_email', 'teacher@local.test',
        'shuffleanswers', true,
        'image_url', v_img_cloud,
        'bg_filename', 'cloud_layers.svg',
        'ddimageortext_drops', jsonb_build_array(
          jsonb_build_object('draggroup', 1, 'infinite', false, 'xleft', 460, 'ytop', 77, 'hasDrop', true),
          jsonb_build_object('draggroup', 1, 'infinite', false, 'xleft', 460, 'ytop', 147, 'hasDrop', true),
          jsonb_build_object('draggroup', 1, 'infinite', false, 'xleft', 460, 'ytop', 217, 'hasDrop', true),
          jsonb_build_object('draggroup', 1, 'infinite', false, 'hasDrop', false)
        ),
        'tags', jsonb_build_array('l1', 'cloud', 'ddimageortext')
      )
    ),
    (
      v_q14, 'Server Rack Hardware (Drag & Drop Markers)', 'Place each hardware marker (Power Supply, Network Switch, Storage Array) onto the matching target circle on the server rack diagram.',
      'Target Area A is Power Supply, Target Area B is Network Switch, and Target Area C is Storage Array.',
      'ddmarker', 'draft', 1, v_cat_ict, v_teacher_id, 'apply', 'medium',
      jsonb_build_object(
        'author_id', v_teacher_id,
        'author_name', 'Sokha Teacher',
        'author_email', 'teacher@local.test',
        'shuffleanswers', true,
        'image_url', v_img_rack,
        'bg_filename', 'server_rack.svg',
        'tags', jsonb_build_array('l2', 'hardware', 'ddmarker')
      )
    )
  ON CONFLICT (id) DO NOTHING;

  -- 6. Answers for Sample Questions
  INSERT INTO public.answers (question_id, answer_text, fraction, feedback, x, y)
  VALUES
    (v_q1, 'បញ្ជាក់ពីតួនាទី បរិបទ និងទម្រង់លទ្ធផលដែលចង់បាន', 100, '', 0, 0),
    (v_q1, 'ប្រើប្រាស់ពាក្យបច្ចេកទេសស្មុគស្មាញ', 0, '', 0, 0),
    (v_q1, 'សុំឱ្យ AI ទាយពីអ្វីដែលអ្នកចង់បាន', 0, '', 0, 0),
    (v_q1, 'ធ្វើការណែនាំឱ្យបានទូលំទូលាយបំផុតតាមដែលអាចធ្វើទៅបាន', 0, '', 0, 0),

    (v_q2, 'Cross-check AI-generated facts against authoritative primary sources', 100, '', 0, 0),
    (v_q2, 'Increase the model temperature to maximum', 0, '', 0, 0),
    (v_q2, 'Copy and paste the first answer without reading', 0, '', 0, 0),
    (v_q2, 'Disable all citations', 0, '', 0, 0),

    (v_q3, 'True', 100, '', 0, 0),
    (v_q3, 'False', 0, '', 0, 0),

    (v_q4, 'Long unique passphrases (12+ characters) paired with MFA', 100, '', 0, 0),
    (v_q4, 'Reusing a short 6-character password everywhere', 0, '', 0, 0),
    (v_q4, 'Using your birthday with a single capital letter', 0, '', 0, 0),
    (v_q4, 'Writing the password on a public sticky note', 0, '', 0, 0),

    (v_q5, 'Multi-Factor Authentication', 100, '', 0, 0),
    (v_q5, 'Managed File Archive', 0, '', 0, 0),
    (v_q5, 'Main Firewall Access', 0, '', 0, 0),
    (v_q5, 'Manual Format Audit', 0, '', 0, 0),

    (v_q6, 'Urgent demand for your password from a spoofed lookalike domain', 100, '', 0, 0),
    (v_q6, 'An internal meeting invite from your known calendar', 0, '', 0, 0),
    (v_q6, 'A newsletter you subscribed to with an unsubscribe link', 0, '', 0, 0),
    (v_q6, 'A PDF syllabus posted on the official LMS', 0, '', 0, 0),

    (v_q7, '3 total copies on 2 different media with 1 stored offsite', 100, '', 0, 0),
    (v_q7, '3 folders on the same USB drive', 0, '', 0, 0),
    (v_q7, '2 copies deleted after 1 day', 0, '', 0, 0),
    (v_q7, '1 copy emailed to yourself', 0, '', 0, 0),

    (v_q8, 'Parameterized queries / prepared statements', 100, '', 0, 0),
    (v_q8, 'String concatenation of raw user input', 0, '', 0, 0),
    (v_q8, 'Hiding the database table name in client JavaScript', 0, '', 0, 0),
    (v_q8, 'Disabling HTTPS on the login page', 0, '', 0, 0),

    -- v_q9: MCQ with image
    (v_q9, 'Web Application Firewall (WAF)', 100, 'Correct! WAF filters malicious HTTP traffic.', 0, 0),
    (v_q9, 'DNS Resolver', 0, '', 0, 0),
    (v_q9, 'SMTP Mail Relay', 0, '', 0, 0),
    (v_q9, 'Local Cache File', 0, '', 0, 0),

    -- v_q10: Drag & Drop onto Image (ddimageortext)
    (v_q10, 'Input Devices', 100, '1 | false', 105, 125),
    (v_q10, 'CPU (Processor)', 100, '1 | false', 300, 125),
    (v_q10, 'Storage & Output', 100, '1 | false', 495, 125),

    -- v_q11: Drag & Drop into Text (ddwtos)
    (v_q11, 'TLS', 100, '', 0, 0),
    (v_q11, 'X.509', 100, '', 0, 0),
    (v_q11, 'communication', 100, '', 0, 0),
    (v_q11, 'HTML', 0, '', 0, 0),

    -- v_q12: Matching (match)
    (v_q12, 'HTTPS | Encrypted web browsing (Port 443)', 0, '', 0, 0),
    (v_q12, 'DNS | Translates domain names to IP addresses', 0, '', 0, 0),
    (v_q12, 'SSH | Secure remote terminal access (Port 22)', 0, '', 0, 0),
    (v_q12, ' | File compression archive format', 0, '', 0, 0),

    -- v_q13: Cloud Service Layers (ddimageortext)
    (v_q13, 'SaaS', 100, '1 | false', 460, 77),
    (v_q13, 'PaaS', 100, '1 | false', 460, 147),
    (v_q13, 'IaaS', 100, '1 | false', 460, 217),
    (v_q13, 'BIOS', 0, '1 | false', 0, 0),

    -- v_q14: Server Rack Hardware (ddmarker)
    (v_q14, 'Power Supply', 100, 'circle | 120,128;28 | false', 120, 128),
    (v_q14, 'Network Switch', 100, 'circle | 300,128;28 | false', 300, 128),
    (v_q14, 'Storage Array', 100, 'circle | 480,128;28 | false', 480, 128);

  -- 7. Sample Tags
  INSERT INTO public.tags (name)
  VALUES ('l1'), ('l2'), ('l3'), ('prompting'), ('security'), ('mfa'), ('owasp'), ('ready')
  ON CONFLICT (name) DO NOTHING;

  -- 8. Sample QA Comment on Rejected Question
  INSERT INTO public.question_comments (family_id, question_id, author_id, author_name, author_role, anchor_type, body, severity)
  VALUES (
    v_q4, v_q4, v_admin_id, 'Local Admin', 'super_admin', 'choice',
    'Option C is slightly informal — please tighten the phrasing before resubmitting.', 'blocker'
  );
END $$;
