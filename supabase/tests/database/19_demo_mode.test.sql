-- Public demo mode (migration 20261127000600): anonymous visitors join one demo space as readers, can read,
-- search and flag (rate-limited) but cannot administer, review, write knowledge, send traces or see who else is in
-- the workspace; the reset clears what they left behind, and disabling closes the demo.
begin;
\ir _fixture.psql
select plan(86);

-- an anonymous Auth user, and the claims PostgREST passes for its session
create function tests.mkanon(p text) returns uuid language plpgsql as $$
declare
  v uuid := gen_random_uuid();
begin
  insert into auth.users (id, instance_id, aud, role, is_anonymous, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
  values (v, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', true, '{}'::jsonb, '{}'::jsonb, now(), now());
  insert into tests.ids values (p, v);
  return v;
end;
$$;
-- this transaction holds the advisory lock private.demo_lock_key(p_kind, p_id) in p_mode
create function tests.holds_demo_lock(p_kind text, p_id uuid, p_mode text) returns boolean language sql as $$
  select exists (select 1 from pg_locks l
                  where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.objsubid = 1 and l.mode = p_mode
                    and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('supaknowledge.demo.' || p_kind || ':' || p_id::text, 0));
$$;
create function tests.as_anon(p text) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', tests.id(p), 'role', 'authenticated', 'is_anonymous', true)::text, true);
  perform set_config('request.jwt.claim.sub', '', true);
end;
$$;

select tests.as_postgres();
select tests.mkanon('visitor');
select tests.mkanon('visitor2');
select tests.mkanon('stranger');
select tests.mkanon('visitor3');
select tests.mkanon('visitor4');
select tests.mkanon('visitor5');
-- fixture proposals predate the demo
update public.proposals set created_at = now() - interval '1 day';

-- ---- enabling ---------------------------------------------------------------------------------------------
select tests.as_user('s_admin');
select throws_ok($$select public.kf_demo_enable(tests.id('s1'))$$, '42501', 'workspace owner required',
  'a space admin who is not a workspace owner cannot enable the demo');

select tests.as_anon('stranger');
select throws_ok($$select public.join_demo()$$, 'P0002', 'no demo space is configured', 'nothing to join before a demo is enabled');

select tests.as_user('owner_a');
select throws_ok($$select public.kf_demo_enable(tests.id('s1'))$$, '42501', null,
  'refused while the workspace has another space every member can read (visitors would read it)');

select tests.as_postgres();
update public.spaces set visibility = 'private' where id = tests.id('s_open');
update public.spaces set settings = '{"auto_apply": {"enabled": true, "max_risk": "low"}}' where id = tests.id('s1');

select tests.as_user('owner_a');
select is((public.kf_demo_enable(tests.id('s1'), 3, 4)) ->> 'enabled', 'true', 'a workspace owner enables the demo');
select is((select settings -> 'auto_apply' from public.spaces where id = tests.id('s1')), '{"enabled": false, "max_risk": "low"}'::jsonb,
  'enabling turns auto-apply off and keeps the other auto-apply settings');
select ok(tests.holds_demo_lock('workspace', tests.id('ws_a'), 'ExclusiveLock'),
  'enabling holds the workspace lock, so a space opened to every member at the same time waits for it');
select is((public.kf_demo_status(tests.id('s1'))) ->> 'flags_per_visitor_per_hour', '3', 'status reports the limits');

-- ---- joining -----------------------------------------------------------------------------------------------
select tests.as_user('outsider');
select throws_ok($$select public.join_demo()$$, '42501', null, 'a signed-in person (not anonymous) cannot join through join_demo');

select tests.as_anon('visitor');
select is((public.join_demo()) ->> 'workspace', 'acme-test', 'an anonymous visitor joins the demo space');
select is(public.my_space_role(tests.id('s1')), 'reader'::public.space_role, 'the visitor is a reader of the demo space');
select is(public.join_demo() ->> 'space_id', tests.id('s1')::text, 'joining again is a no-op');
select throws_ok(format($$select public.join_demo(%L)$$, tests.id('s2')), 'P0002', null, 'a space that is not a demo cannot be joined');
select is(public.my_space_role(tests.id('s2')), null, 'other workspaces stay invisible');
select ok(private.is_oauth_client(), 'a visitor is a restricted principal (the OAuth-client rules apply)');
select ok(public.am_demo_visitor(), 'an anonymous visitor is told they are a demo visitor');
select ok(tests.holds_demo_lock('space', tests.id('s1'), 'ShareLock'),
  'joining holds the demo space lock shared, so it waits for a reset or disable in progress');

-- ---- the visitor does not see who else is in the workspace -------------------------------------------------
select ok(exists (select 1 from public.workspaces where id = tests.id('ws_a')), 'the visitor reads the workspace itself');
select is((select array_agg(user_id) from public.workspace_members), array[tests.id('visitor')],
  'the visitor sees only their own workspace membership');
select is((select array_agg(user_id) from public.space_members), array[tests.id('visitor')],
  'the visitor sees only their own space membership');
select ok(not exists (select 1 from public.groups), 'the visitor sees no groups');
select ok(not exists (select 1 from public.group_members), 'the visitor sees no group members');
select ok(not exists (select 1 from public.space_group_grants), 'the visitor sees no group grants');
select ok(not exists (select 1 from public.agents), 'the visitor sees no agents');
select ok(not exists (select 1 from public.profiles where id <> tests.id('visitor')), 'the visitor sees no one else''s profile');

-- ---- reading and searching ---------------------------------------------------------------------------------
select ok(exists (select 1 from public.concepts where id = tests.id('c_pub')), 'the visitor reads public knowledge');
select ok(not exists (select 1 from public.concepts where id = tests.id('c_fin')), 'the visitor does not read audience-restricted knowledge');
select is((public.read_concept(tests.id('s1'), (select path from public.concepts where id = tests.id('c_pub')))) ->> 'id',
  tests.id('c_pub')::text, 'read_concept works for the visitor');
select ok(not exists (select 1 from public.proposals), 'the visitor sees no proposals (readers)');
select ok(not exists (select 1 from public.flags where created_by <> tests.id('visitor')), 'the visitor sees no one else''s flags');

-- ---- flagging, with limits ---------------------------------------------------------------------------------
select isnt(public.flag_knowledge(tests.id('s1'), 'incorrect', 'first visitor flag'), null, 'the visitor can flag');
select ok(exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.objsubid = 1
                     and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('supaknowledge.demo_flag', 0)),
  'a demo flag takes the demo flag lock, so concurrent flags cannot all pass the limits');
select throws_ok($$select public.flag_knowledge(tests.id('s1'), 'incorrect', repeat('x', 2001))$$, '22001', null,
  'a flag observation longer than 2000 characters is refused');
select isnt(public.flag_knowledge(tests.id('s1'), 'missing', 'second visitor flag'), null, 'second flag');
select isnt(public.flag_knowledge(tests.id('s1'), 'missing', 'third visitor flag'), null, 'third flag');
select throws_ok($$select public.flag_knowledge(tests.id('s1'), 'missing', 'fourth visitor flag')$$, 'PT429', null,
  'the fourth flag within an hour hits the per-visitor limit (3)');
select is((select count(*)::int from public.flags where created_by = tests.id('visitor')), 3, 'the visitor sees their own three flags');

select tests.as_anon('visitor2');
select is((public.join_demo(tests.id('s1'))) ->> 'space', 's1', 'a second visitor joins');
select isnt(public.flag_knowledge(tests.id('s1'), 'missing', 'visitor2 flag'), null, 'the fourth flag of the day (all visitors) is accepted');
select throws_ok($$select public.flag_knowledge(tests.id('s1'), 'missing', 'visitor2 second flag')$$, 'PT429', null,
  'the daily limit of the demo space (4) applies across visitors');

-- ---- no administration, review, knowledge writes or traces -------------------------------------------------
select tests.as_anon('visitor');
select throws_ok($$select public.create_workspace('visitor-ws', 'Mine')$$, '42501', null, 'a visitor cannot create a workspace');
select throws_ok($$insert into public.traces (space_id, name) values (tests.id('s1'), 'visitor run')$$, '42501', null,
  'a visitor cannot send traces');
select throws_ok($$insert into public.sources (space_id, connector, name, config) values (tests.id('s1'), 'web', 'x', '{}')$$, '42501', null,
  'a visitor cannot add sources');
select throws_ok($$select public.request_curator_run(tests.id('s1'))$$, '42501', null, 'a visitor cannot start the curator');
select throws_ok($$select public.verify_concept(tests.id('c_pub'))$$, '42501', null, 'a visitor cannot verify knowledge');
select throws_ok($$select public.invite_to_workspace(tests.id('ws_a'), 'friend@example.com')$$, '42501', null, 'a visitor cannot invite people');
select is(public.update_space_settings(tests.id('s1'), '{}', (select settings from public.spaces where id = tests.id('s1'))), 'forbidden',
  'a visitor cannot change settings');
select throws_ok($$select public.kf_demo_reset(tests.id('s1'))$$, '42501', null, 'a visitor cannot reset the demo');
select throws_ok($$select public.kf_demo_status(tests.id('s1'))$$, '42501', null, 'a visitor cannot read the demo configuration');

-- a visitor who converted the anonymous account (is_anonymous false) stays restricted
select tests.as_user('visitor');
select ok(private.is_oauth_client(), 'a converted visitor is still a restricted principal');
select ok(public.am_demo_visitor(), 'a converted visitor is told they are a demo visitor (Studio refuses them Ask)');
select throws_ok($$select public.create_workspace('visitor-ws2', 'Mine')$$, '42501', null, 'a converted visitor cannot create a workspace');
select ok(not exists (select 1 from public.workspace_members where user_id <> tests.id('visitor'))
          and not exists (select 1 from public.agents) and not exists (select 1 from public.groups),
  'a converted visitor still sees no other members, agents or groups');

-- ---- the demo workspace stays free of spaces every member (every visitor) can read ------------------------
select tests.as_user('owner_a');
select throws_ok($$select public.create_space(tests.id('ws_a'), 'open-later', 'Open later')$$, '42501', null,
  'a new space visible to every member cannot be created in the demo workspace');
select lives_ok($$select public.create_space(tests.id('ws_a'), 'private-later', 'Private later', null, 'private')$$,
  'a private space can be created in the demo workspace');
select throws_ok($$update public.spaces set visibility = 'workspace' where id = tests.id('s_open')$$, '42501', null,
  'a private space of the demo workspace cannot be opened to every member');
select tests.as_anon('visitor');
select ok(not exists (select 1 from public.spaces where workspace_id = tests.id('ws_a') and id <> tests.id('s1')),
  'the visitor still sees no other space of the workspace');

-- ordinary members are not affected
select tests.as_user('s_reader');
select ok(not private.is_oauth_client(), 'a normal reader is not a restricted principal');
select ok(not public.am_demo_visitor(), 'a normal reader is not a demo visitor');
select ok((select count(*) from public.workspace_members where workspace_id = tests.id('ws_a')) > 2
          and exists (select 1 from public.groups) and exists (select 1 from public.agents)
          and exists (select 1 from public.profiles where id = tests.id('owner_a')),
  'a normal member still sees the members, groups, agents and profiles of the workspace');
select tests.as_postgres();
update public.spaces set visibility = 'workspace' where id = tests.id('s2');
select ok(tests.holds_demo_lock('workspace', tests.id('ws_b'), 'ShareLock'),
  'opening a space to every member holds its workspace lock shared, so it waits for a demo being enabled');

-- ---- reset -------------------------------------------------------------------------------------------------
-- a visitor whose anonymous user is deleted before the reset (their flag keeps created_by null)
select tests.as_postgres();
update private.demo_spaces set flags_per_day = 10 where space_id = tests.id('s1');
select tests.as_anon('visitor3');
select public.join_demo();
select isnt(public.flag_knowledge(tests.id('s1'), 'missing', 'visitor3 flag'), null, 'a third visitor flags');
select tests.as_postgres();
delete from auth.users where id = tests.id('visitor3');
-- a visitor who converts the anonymous account (is_anonymous false) before the reset
select tests.as_anon('visitor4');
select public.join_demo();
select tests.as_postgres();
update auth.users set is_anonymous = false where id = tests.id('visitor4');
-- a member's flag from after the demo was enabled, whose account was deleted since
insert into public.flags (space_id, created_by, kind, observation) values (tests.id('s1'), null, 'missing', 'flag of a deleted member');
insert into public.proposals (space_id, author, created_by, title) values (tests.id('s1'), 'curator/test', null, 'From a visitor flag');
select tests.as_user('owner_a');
select is((public.kf_demo_reset(tests.id('s1'))) ->> 'users_deleted', '2', 'the reset deletes both anonymous visitors');
select ok(tests.holds_demo_lock('space', tests.id('s1'), 'ExclusiveLock'),
  'the reset holds the demo space lock, so no visitor joins between reading the visitors and the commit');
select tests.as_postgres();
select is((select count(*)::int from public.flags where space_id = tests.id('s1') and observation like '%visitor%'), 0, 'visitor flags are gone');
select ok(exists (select 1 from public.flags where id = tests.id('flag_pub')), 'flags of real members stay');
select ok(not exists (select 1 from public.flags where observation = 'visitor3 flag'), 'the flag of an already deleted visitor is gone');
select ok(exists (select 1 from public.flags where observation = 'flag of a deleted member'),
  'a flag without a creator that no visitor made stays');
select is((select data ->> 'visitors' from public.audit_log where space_id = tests.id('s1') and action = 'demo.reset'), '3',
  'the reset records how many visitors it removed');
select ok(exists (select 1 from auth.users where id = tests.id('visitor4')), 'a converted visitor keeps the account');
select tests.as_user('visitor4');
select ok(private.is_oauth_client(), 'a converted visitor is still a restricted principal after the reset');
select throws_ok($$select public.create_workspace('visitor4-ws', 'Mine')$$, '42501', null,
  'a converted visitor still cannot create a workspace after the reset');
select tests.as_postgres();
select is((select count(*)::int from public.proposals where space_id = tests.id('s1')), 2,
  'only the proposal drafted during the demo is removed; earlier proposals stay');
select ok(not exists (select 1 from public.workspace_members where user_id in (tests.id('visitor'), tests.id('visitor2'), tests.id('visitor4')))
          and not exists (select 1 from private.demo_visitors), 'visitor memberships are gone');
select ok(exists (select 1 from cron.job where jobname = 'kf-demo-reset' and command like '%util.demo_reset_all()%'),
  'the nightly reset is scheduled');

-- ---- disabling ---------------------------------------------------------------------------------------------
select tests.as_anon('visitor5');
select is((public.join_demo()) ->> 'space', 's1', 'a visitor joins after the reset');
select isnt(public.flag_knowledge(tests.id('s1'), 'missing', 'visitor5 flag'), null, 'and flags');
select tests.as_user('s_admin');
select throws_ok($$select public.kf_demo_disable(tests.id('s1'))$$, '42501', 'workspace owner required',
  'a space admin who is not a workspace owner cannot disable the demo');
select tests.as_anon('visitor5');
select throws_ok($$select public.kf_demo_disable(tests.id('s1'))$$, '42501', 'workspace owner required', 'a visitor cannot disable the demo');
select tests.as_user('owner_a');
select is((select (r ->> 'enabled') || ' ' || (r ->> 'flags') || ' ' || (r ->> 'users_deleted') from (select public.kf_demo_disable(tests.id('s1')) r) x),
  'false 1 1', 'disabling resets the demo (the visitor''s flag and anonymous user are deleted) and turns it off');
select is((public.kf_demo_status(tests.id('s1'))) ->> 'enabled', 'false', 'the space is no longer a demo');
select is((select settings #>> '{auto_apply,enabled}' from public.spaces where id = tests.id('s1')), 'false',
  'auto-apply stays off after the demo closes');
select is((public.kf_demo_disable(tests.id('s1'))) ->> 'enabled', 'false', 'disabling a space that is not a demo is a no-op');
select tests.as_postgres();
select ok(not exists (select 1 from private.demo_spaces) and not exists (select 1 from private.demo_visitors)
          and not exists (select 1 from auth.users where id = tests.id('visitor5'))
          and not exists (select 1 from public.flags where observation = 'visitor5 flag'),
  'no demo configuration, visitor, anonymous user or visitor flag is left');
select ok(exists (select 1 from public.audit_log where space_id = tests.id('s1') and action = 'demo.disabled'), 'disabling is audited');
select tests.as_anon('stranger');
select throws_ok($$select public.join_demo()$$, 'P0002', 'no demo space is configured', 'nothing to join once the demo is disabled');
select tests.as_user('owner_a');
select lives_ok($$update public.spaces set visibility = 'workspace' where id = tests.id('s_open')$$,
  'with the demo off, a space of the workspace can be opened to every member again');

select * from finish();
rollback;
