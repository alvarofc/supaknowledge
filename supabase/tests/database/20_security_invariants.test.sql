-- Counterexamples from the implicit-invariants audit, fixed by migration 20261130000100_security_invariants:
-- group id reuse, encoded dot segments in skill file paths, colliding concept paths, stale chunks after a widening,
-- and documents widened to a disjoint source audience.
begin;
\ir _fixture.psql
select plan(42);

-- ---------------------------------------------------------------------------------------------------------
-- 1. a deleted group's id can never be used again, and group ids are immutable
-- ---------------------------------------------------------------------------------------------------------
select tests.as_postgres();
insert into public.workspace_members (workspace_id, user_id, role) values (tests.id('ws_b'), tests.id('outsider'), 'member');
insert into public.space_members (space_id, user_id, role) values (tests.id('s2'), tests.id('outsider'), 'reviewer');
insert into public.flags (space_id, created_by, kind, observation, audience, status)
values (tests.id('s2'), tests.id('member_b'), 'incorrect', 'B-ONLY: layoffs planned in March', array[tests.id('g_b')], 'dismissed');
insert into public.traces (space_id, principal_id, name, audience)
values (tests.id('s2'), tests.id('member_b'), 'B-ONLY trace', array[tests.id('g_b')]);

select tests.as_user('owner_b');
delete from public.groups where id = tests.id('g_b');
select ok(not exists (select 1 from public.groups where id = tests.id('g_b')), 'owner deletes the group (its closed flag and trace keep the id)');
select tests.as_postgres();
select ok(exists (select 1 from private.retired_group_ids where id = tests.id('g_b')), 'the deleted id is retired');

select tests.as_user('outsider');
select lives_ok($$ select public.create_workspace('evil-ws-x', 'Evil') $$, 'outsider creates their own workspace');
select throws_ok(
  $$ insert into public.groups (id, workspace_id, slug, name)
     select tests.id('g_b'), w.id, 'squat', 'Squat' from public.workspaces w where w.slug = 'evil-ws-x' $$,
  '23505', 'this group id belonged to a deleted group and cannot be used again',
  'recreating the deleted id in another workspace is refused');
select is((select count(*) from public.flags where observation like 'B-ONLY%')::int, 0, 'the restricted flag stays unreadable');
select is((select count(*) from public.traces where name like 'B-ONLY%')::int, 0, 'the restricted trace stays unreadable');

select tests.as_postgres();
select throws_ok($$ insert into public.groups (id, workspace_id, slug, name) values (tests.id('g_b'), tests.id('ws_b'), 'again', 'Again') $$,
  '23505', null, 'not even the service owner can reuse it');
select throws_ok($$ update public.groups set id = gen_random_uuid() where id = tests.id('g_fin') $$,
  null, null, 'a group id cannot change (it would orphan the audiences that name it)');

-- ---------------------------------------------------------------------------------------------------------
-- 2. skill file paths stay inside <space>/<concept>/
-- ---------------------------------------------------------------------------------------------------------
select tests.as_service();
select lives_ok(format($$ insert into public.concept_files (concept_id, space_id, path, storage_path)
  values (%L, %L, 'scripts/run.sh', %L) $$, tests.id('c_pub'), tests.id('s1'), tests.id('s1') || '/' || tests.id('c_pub') || '/scripts/run.sh'),
  'a plain relative path with its own prefix is accepted');
select throws_ok(format($$ insert into public.concept_files (concept_id, space_id, path, storage_path)
  values (%L, %L, %L, %L) $$, tests.id('c_pub'), tests.id('s1'), p, tests.id('s1') || '/' || tests.id('c_pub') || '/' || p),
  '23514', 'new row for relation "concept_files" violates check constraint "concept_files_path_check"', 'refused file path: ' || p)
from unnest(array['.%2e/.%2e/x/calc.py', '%2e%2e/x', 'a/%2E%2E/b', 'a?b', 'a#b', 'a\b', './x', 'a//b', 'a/./b', 'x/']) p;
select throws_ok(format($$ insert into public.concept_files (concept_id, space_id, path, storage_path)
  values (%L, %L, 'calc.py', %L) $$, tests.id('c_pub'), tests.id('s1'), tests.id('s1') || '/' || tests.id('c_fin') || '/calc.py'),
  '23514', null, 'storage_path must be the row''s own <space>/<concept>/<path>');

-- ---------------------------------------------------------------------------------------------------------
-- 3. concept paths never end in a suffix that normalization strips; flags match the exact path first
-- ---------------------------------------------------------------------------------------------------------
select throws_ok(format($$ insert into public.concepts (space_id, path, kind, type, title, body)
  values (%L, %L, 'skill', 'Skill', 't', 'b') $$, tests.id('s1'), p), '23514', null, 'refused concept path: ' || p)
from unnest(array['skills/payroll/SKILL', 'skills/payroll/skill', 'finance/board.Md', 'notes.MD', 'a/index', 'a/Index']) p;
select ok(not private.reserved_concept_path('skills/payroll') and not private.reserved_concept_path('a/indexes')
  and not private.reserved_concept_path('skill-guides/x') and private.reserved_concept_path('a/SKILL') and private.reserved_concept_path('x.Md'),
  'ordinary paths that merely contain skill or index are fine');
select is(private.normalize_concept_path('guides/skill/'), 'guides', 'a trailing slash does not hide the suffix from normalization');

-- a concept from before the rule (the constraint is NOT VALID, so it can exist) keeps its own flags
select tests.as_postgres();
alter table public.concepts disable trigger concepts_reserved_path;
insert into public.concepts (space_id, path, kind, type, title, body, audience) values
  (tests.id('s1'), 'skills/payroll', 'skill', 'Skill', 'payroll public', 'public payroll skill', '{}'),
  (tests.id('s1'), 'skills/payroll/SKILL', 'skill', 'Skill', 'payroll fin', 'SECRET payroll procedure', array[tests.id('g_fin')]);
alter table public.concepts enable trigger concepts_reserved_path;
select lives_ok($$ update public.concepts set body = 'still editable' where path = 'skills/payroll/SKILL' $$,
  'a concept from before the rule can still be edited (only new paths are checked)');
select throws_ok($$ update public.concepts set path = 'skills/payroll/Skill' where path = 'skills/payroll/SKILL' $$,
  '23514', null, 'but not moved to another reserved path');
select tests.as_user('fin_reader');
select lives_ok($$ select public.flag_knowledge(tests.id('s1'), 'incorrect', 'SECRET payroll step 3 leaks salaries', 'skills/payroll/SKILL') $$,
  'a finance reader flags the restricted legacy concept by its exact path');
select tests.as_postgres();
select is((select c.path from public.flags f join public.concepts c on c.id = f.concept_id where f.observation like 'SECRET payroll%'),
  'skills/payroll/SKILL', 'the flag is attached to that concept, not to the public skills/payroll');
select is((select audience from public.flags where observation like 'SECRET payroll%'), array[tests.id('g_fin')],
  'and carries its finance audience');

-- a pending op on such a concept still applies, and a new create op with a reserved path is refused
select tests.as_user('fin_editor');
select throws_ok($$ select public.create_proposal(tests.id('s1'), 'New reserved', '', 'low',
  '[{"op":"create","path":"guides/SKILL","after":{"kind":"domain","type":"T","title":"t","body":"b"}}]'::jsonb, '[]') $$,
  '22023', null, 'a create op with a reserved path is refused');
select public.create_proposal(tests.id('s1'), 'Fix legacy payroll', '', 'low',
  jsonb_build_array(jsonb_build_object('op', 'update', 'path', 'skills/payroll/SKILL', 'after', jsonb_build_object('body', 'Payroll v2.'))), '[]');
select tests.as_postgres();
select tests.put('p_legacy', (select id from public.proposals where title = 'Fix legacy payroll'));
select tests.as_user('fin_admin');
select is((public.apply_proposal(tests.id('p_legacy'), 'ok')).status::text, 'applied', 'an update op on a legacy path applies');
select tests.as_postgres();
select is((select body from public.concepts where path = 'skills/payroll/SKILL'), E'Payroll v2.', 'to that concept, not to skills/payroll');

-- ---------------------------------------------------------------------------------------------------------
-- 4. after an approved widening, no chunk of the restricted revision stays readable
-- ---------------------------------------------------------------------------------------------------------
select tests.as_user('fin_editor');
select public.create_proposal(tests.id('s1'), 'Publish sanitized ARR', '', 'low',
  jsonb_build_array(jsonb_build_object('op', 'update', 'concept_id', tests.id('c_fin'), 'path', 'finance/arr', 'base_revision', 1,
    'after', jsonb_build_object('body', 'ARR is published in the annual report.', 'audience', '[]'::jsonb))), '[]');
select tests.as_postgres();
select tests.put('p_wide', (select id from public.proposals where title = 'Publish sanitized ARR'));
select tests.as_user('fin_admin');
select is((public.apply_proposal(tests.id('p_wide'), 'ok to publish sanitized text')).status::text, 'applied', 'the widening is applied');
select tests.as_postgres();
select is((select count(*) from public.concept_chunks where concept_id = tests.id('c_fin') and revision < 2)::int, 0,
  'chunks of the old revision are gone (the embed job writes the new ones)');
select tests.as_user('s_reader');
select is((select count(*) from public.search_knowledge(tests.id('s1'), 'SECRET 42M'))::int, 0, 'search no longer returns the old secret');

-- ---------------------------------------------------------------------------------------------------------
-- 5. a document that does not overlap its source's audience is retracted, never widened
-- ---------------------------------------------------------------------------------------------------------
select tests.as_service();
insert into public.source_documents (source_id, space_id, external_id, title, content, content_hash, audience)
values (tests.id('src_pub'), tests.id('s1'), 'eng-1', 'Eng incident', 'ENG-ONLY postmortem', 'he', array[tests.id('g_eng')]);
select tests.as_postgres();
select tests.put('doc_eng', (select id from public.source_documents where external_id = 'eng-1'));
select tests.as_user('fin_admin');
update public.sources set audience = array[tests.id('g_fin')] where id = tests.id('src_pub');
select is((select count(*) from public.source_documents where id = tests.id('doc_eng'))::int, 0, 'finance cannot read the eng-only document');
select tests.as_postgres();
select ok((select deleted_at is not null and audience = array[tests.id('g_eng')] from public.source_documents where id = tests.id('doc_eng')),
  'it is retracted and keeps its own audience');
select tests.as_service();
update public.source_documents set deleted_at = null where id = tests.id('doc_eng');
select ok((select deleted_at is not null from public.source_documents where id = tests.id('doc_eng')),
  'bringing it back goes through the same clamp: still retracted');

select * from finish();
rollback;
