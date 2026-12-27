-- Prelaunch token utility: additive, pending by default, service-role only.
-- Production enable switch is an independent server env flag (default OFF),
-- never stored here. No contract/minimum/benefits are set.
create table if not exists public.token_utility_registry (
  id int primary key check (id = 1),
  chain int not null default 57073 check (chain = 57073),
  mode text not null default 'pending' check (mode in ('pending','review','active','suspended')),
  revision bigint not null default 0 check (revision >= 0),
  candidate jsonb, policy jsonb, approval jsonb,
  updated_at timestamptz not null default now()
);
insert into public.token_utility_registry (id) values (1) on conflict (id) do nothing;
create table if not exists public.token_utility_audit (
  id bigint generated always as identity primary key,
  actor text not null, action text not null check (action in ('review','approve','suspend')),
  prior_revision bigint not null, new_revision bigint not null,
  reason text, evidence jsonb, created_at timestamptz not null default now()
);
alter table public.token_utility_registry enable row level security;
alter table public.token_utility_audit enable row level security;
-- No anon/authenticated policies: registry and audit are server-only.
revoke all on public.token_utility_registry, public.token_utility_audit from anon, authenticated;
grant select, insert, update on public.token_utility_registry to service_role;
grant select, insert on public.token_utility_audit to service_role;
-- Atomic expected-revision compare-and-swap; suspension uses the same path
-- and therefore wins over any stale concurrent writer.
create or replace function public.token_utility_transition(
  p_expected_revision bigint, p_mode text, p_candidate jsonb, p_policy jsonb,
  p_approval jsonb, p_actor text, p_action text, p_reason text, p_evidence jsonb
) returns bigint language plpgsql security definer set search_path = public as $$
declare v_new bigint;
begin
  update public.token_utility_registry
     set mode = p_mode, candidate = p_candidate, policy = p_policy,
         approval = p_approval, revision = revision + 1, updated_at = now()
   where id = 1 and revision = p_expected_revision
   returning revision into v_new;
  if v_new is null then raise exception 'revision conflict'; end if;
  insert into public.token_utility_audit
    (actor, action, prior_revision, new_revision, reason, evidence)
  values (p_actor, p_action, p_expected_revision, v_new, p_reason, p_evidence);
  return v_new;
end $$;
revoke all on function public.token_utility_transition(bigint,text,jsonb,jsonb,jsonb,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.token_utility_transition(bigint,text,jsonb,jsonb,jsonb,text,text,text,jsonb) to service_role;
