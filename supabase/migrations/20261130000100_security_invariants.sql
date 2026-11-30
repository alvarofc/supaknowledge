-- Fixes from the implicit-invariants audit (counterexamples reproduced against 0.1.0):
--
-- 1. Group ids are never reused. Traces, closed flags and decided proposals may keep a deleted group's id in their
--    audience (guard_group_delete lets them, "fail closed"). That only fails closed while nobody can create a group
--    with that id again, but groups.id could be chosen on insert and changed on update, so an outsider could recreate
--    the id in their own workspace and read those rows. Now: the id is immutable, every deleted id is retired for
--    good, and ids already referenced by an audience without a group are retired too.
-- 2. Skill file paths cannot climb out of their Storage prefix. "..", "." and empty segments were refused, but not
--    their percent-encoded forms (".%2e" is a dot-dot segment for URL parsers), nor "?" and "#", which end the
--    path part of the upload URL. storage_path must be <space>/<concept>/<path>.
-- 3. Concept paths and their normalized forms cannot collide. normalize_concept_path strips "/SKILL", "/SKILL.md"
--    and ".md" in any case, so "guides/skill" and "guides" both resolved to "guides" (a flag about one stored with
--    the other's audience). New paths may not end in ".md" or in a "skill" or "index" segment, in any case;
--    flag_knowledge matches the exact path before the normalized one, for concepts created before this rule.
-- 4. Chunks of an old revision are dropped when the revision changes. Chunk and search policies join on the
--    concept's (or document's) current audience, so after an approved widening the previous, restricted text stayed
--    readable until the embed worker rewrote the chunks. The embed job is already queued by the same change.
-- 5. A document whose audience does not overlap its source's is retracted (soft-deleted), never widened to the
--    source's audience (docs/connectors.md: "skipped (and retracted)").

-- ---------------------------------------------------------------------------------------------------------
-- 1. group ids: immutable, never reused
-- ---------------------------------------------------------------------------------------------------------
create table if not exists private.retired_group_ids (
  id uuid primary key,
  retired_at timestamptz not null default now()
);
revoke all on private.retired_group_ids from public, anon, authenticated;

create or replace trigger groups_keys before update on public.groups
  for each row execute function private.forbid_key_change('workspace_id', 'id');

create or replace function private.retire_group_id() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into private.retired_group_ids (id) values (old.id) on conflict do nothing;
  return null;
end;
$$;
create or replace trigger groups_retire_id after delete on public.groups
  for each row execute function private.retire_group_id();

create or replace function private.refuse_retired_group_id() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from private.retired_group_ids r where r.id = new.id) then
    raise exception 'this group id belonged to a deleted group and cannot be used again' using errcode = '23505';
  end if;
  return new;
end;
$$;
create or replace trigger groups_refuse_retired_id before insert on public.groups
  for each row execute function private.refuse_retired_group_id();

revoke execute on function private.retire_group_id() from public, anon, authenticated;
revoke execute on function private.refuse_retired_group_id() from public, anon, authenticated;

-- ids that an audience still names but no group has: groups deleted before this migration
insert into private.retired_group_ids (id)
select distinct g from (
  select unnest(audience) as g from public.traces
  union all select unnest(audience) from public.flags
  union all select unnest(audience) from public.concepts
  union all select unnest(audience) from public.concept_revisions
  union all select unnest(audience) from public.proposal_citations
  union all select unnest(target_audience) from public.proposal_ops
  union all select unnest(audience) from public.sources
  union all select unnest(audience) from public.source_documents
) a
where g is not null and not exists (select 1 from public.groups gr where gr.id = a.g)
on conflict do nothing;

-- ---------------------------------------------------------------------------------------------------------
-- 2. skill file paths and Storage keys
-- ---------------------------------------------------------------------------------------------------------
create or replace function private.valid_file_path(p text) returns boolean
language sql immutable set search_path = '' as $$
  select p is not null
    and length(p) between 1 and 512
    and p = btrim(p)
    and p !~ '^/'
    and p !~ '\.\.'
    and p !~ '[\\%?#]'
    and p !~ '[[:cntrl:]]'
    and p !~ '(^|/)\.{1,2}(/|$)'
    and p !~ '//'
    and p !~ '/$';
$$;

alter table public.concept_files drop constraint if exists concept_files_path_check;
-- existing rows are not re-validated (NOT VALID): a path that is now refused can only have been written by the
-- service role, and its object stays where it is; new and updated rows must pass
alter table public.concept_files add constraint concept_files_path_check check (private.valid_file_path(path)) not valid;
alter table public.concept_files add constraint concept_files_storage_path_check
  check (storage_path = space_id::text || '/' || concept_id::text || '/' || path) not valid;

-- ---------------------------------------------------------------------------------------------------------
-- 3. concept paths: new ones never end in a suffix that normalization strips
-- ---------------------------------------------------------------------------------------------------------
-- Enforced for new paths only (a new concept, a path change, a create or move op), by triggers rather than by
-- changing valid_concept_path or the CHECK constraints: Postgres re-checks a CHECK on every UPDATE of a row, so
-- concepts and pending ops that already have such a path could otherwise not be edited or applied at all.
create or replace function private.reserved_concept_path(p text) returns boolean
language sql immutable set search_path = '' as $$
  select p is not null and (p ~* '\.md$' or p ~* '(^|/)(skill|index)$' or length(p) > 512);
$$;

create or replace function private.refuse_reserved_concept_path() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'concepts' then
    if (tg_op = 'INSERT' or new.path is distinct from old.path) and private.reserved_concept_path(new.path) then
      raise exception 'concept path "%" ends in .md, skill or index (or is longer than 512): those are reserved', new.path
        using errcode = '23514';
    end if;
  elsif new.op = 'create' and private.reserved_concept_path(new.path) then
    raise exception 'concept path "%" ends in .md, skill or index (or is longer than 512): those are reserved', new.path
      using errcode = '23514';
  elsif new.op = 'move' and private.reserved_concept_path(new.new_path) then
    raise exception 'concept path "%" ends in .md, skill or index (or is longer than 512): those are reserved', new.new_path
      using errcode = '23514';
  end if;
  return new;
end;
$$;
create or replace trigger concepts_reserved_path before insert or update of path on public.concepts
  for each row execute function private.refuse_reserved_concept_path();
create or replace trigger proposal_ops_reserved_path before insert on public.proposal_ops
  for each row execute function private.refuse_reserved_concept_path();
revoke execute on function private.refuse_reserved_concept_path() from public, anon, authenticated;

-- trailing slashes go first, so "guides/skill/" normalizes like "guides/skill" (mirrors normalizeConceptPath)
create or replace function private.normalize_concept_path(p_path text) returns text
language sql immutable parallel safe set search_path = '' as $$
  select nullif(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(trim(p_path), '^(\./|/)+', ''),
            '/+$', ''),
          '/SKILL\.md$', '', 'i'),
        '\.md$', '', 'i'),
      '/SKILL$', '', 'i'),
    '');
$$;

create or replace function public.flag_knowledge(p_space uuid, p_kind public.flag_kind, p_observation text, p_concept_path text default null::text, p_query text default null::text, p_suggested_fix text default null::text, p_trace uuid default null::uuid, p_evidence jsonb default '{}'::jsonb)
returns uuid
language plpgsql security definer set search_path = '' as $function$
declare
  v_concept public.concepts;
  v_id uuid;
  v_audience uuid[] := '{}';
  v_exact text := nullif(btrim(p_concept_path), '');
  v_path text := private.normalize_concept_path(p_concept_path);
begin
  if (select auth.uid()) is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if private.space_rank(p_space) < 1 then
    raise exception 'no access to space' using errcode = '42501';
  end if;
  if coalesce(length(trim(p_observation)), 0) = 0 then
    raise exception 'observation is required' using errcode = '22023';
  end if;

  if v_path is not null then
    -- the exact path first: a concept created before paths with a stripped suffix were refused keeps its own flags
    select * into v_concept from public.concepts c
     where c.space_id = p_space and c.path in (v_exact, v_path)
     order by (c.path = v_exact) desc
     limit 1;
    -- a concept the caller cannot see is treated as missing (do not confirm its existence)
    if found and private.in_audience(v_concept.audience) then
      v_audience := v_concept.audience;
      v_path := v_concept.path;
    else
      v_concept := null;
    end if;
  end if;

  insert into public.flags (space_id, created_by, trace_id, kind, concept_id, concept_path, query, observation,
                            suggested_fix, evidence, audience)
  values (
    p_space, (select auth.uid()),
    (select t.id from public.traces t where t.id = p_trace and t.principal_id = (select auth.uid())),
    p_kind, v_concept.id, v_path, p_query, p_observation, p_suggested_fix, coalesce(p_evidence, '{}'),
    v_audience
  ) returning id into v_id;

  return v_id;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------
-- 4. no chunk outlives the revision (or content) it was cut from
-- ---------------------------------------------------------------------------------------------------------
create or replace function private.drop_stale_concept_chunks() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.concept_chunks k where k.concept_id = new.id and k.revision is distinct from new.revision;
  return null;
end;
$$;
create or replace trigger concepts_drop_stale_chunks after update of revision on public.concepts
  for each row when (old.revision is distinct from new.revision)
  execute function private.drop_stale_concept_chunks();

create or replace function private.drop_stale_source_chunks() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.source_chunks k where k.document_id = new.id;
  return null;
end;
$$;
create or replace trigger source_documents_drop_stale_chunks after update of content_hash on public.source_documents
  for each row when (old.content_hash is distinct from new.content_hash)
  execute function private.drop_stale_source_chunks();

revoke execute on function private.drop_stale_concept_chunks() from public, anon, authenticated;
revoke execute on function private.drop_stale_source_chunks() from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------
-- 5. a document is never wider than its own audience or its source's: disjoint means retracted
-- ---------------------------------------------------------------------------------------------------------
-- null: no audience is narrower than both (the document is restricted to groups the source does not include)
create or replace function private.clamp_audience(p_doc uuid[], p_source uuid[]) returns uuid[]
language sql immutable set search_path = '' as $$
  select case
    when coalesce(cardinality(p_source), 0) = 0 then coalesce(p_doc, '{}')
    when coalesce(cardinality(p_doc), 0) = 0 then p_source
    when p_doc <@ p_source then p_doc
    when exists (select 1 from unnest(p_doc) d where d = any (p_source))
      then array(select d from unnest(p_doc) d where d = any (p_source))
    else null
  end;
$$;

create or replace function private.source_document_audience() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_src uuid[];
  v_clamped uuid[];
begin
  select s.audience into v_src from public.sources s where s.id = new.source_id;
  v_clamped := private.clamp_audience(new.audience, v_src);
  if v_clamped is null then
    -- keep the document's own (narrower) audience and retract it
    new.deleted_at := coalesce(new.deleted_at, now());
  else
    new.audience := v_clamped;
  end if;
  return new;
end;
$$;
-- also on deleted_at: a connector that brings a retracted document back goes through the same clamp
create or replace trigger source_documents_audience before insert or update of audience, source_id, deleted_at on public.source_documents
  for each row execute function private.source_document_audience();

create or replace function private.on_source_audience_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.source_documents d set deleted_at = now()
   where d.source_id = new.id and d.deleted_at is null and private.clamp_audience(d.audience, new.audience) is null;
  update public.source_documents d set audience = private.clamp_audience(d.audience, new.audience)
   where d.source_id = new.id and private.clamp_audience(d.audience, new.audience) is not null
     and d.audience is distinct from private.clamp_audience(d.audience, new.audience);
  return null;
end;
$$;
