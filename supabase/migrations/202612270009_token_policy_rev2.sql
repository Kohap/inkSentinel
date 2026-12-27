-- DO NOT RUN without john approval. Staging only, switches remain OFF.
-- Revision 2 proposal columns, separate from active terms.
alter table if exists public.token_launch_record
  add column if not exists proposal jsonb,
  add column if not exists schedule_reviews boolean not null default false;
comment on column public.token_launch_record.schedule_reviews is 'Independent policy-review switch; default OFF';
