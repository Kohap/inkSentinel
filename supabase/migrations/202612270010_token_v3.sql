-- DO NOT RUN without john approval. Staging only, switches remain OFF.
-- Token kit V3: monthly fallback switch + report contract lane + mode.
alter table if exists public.token_launch_record
  add column if not exists monthly_fallback boolean not null default false,
  add column if not exists report_contract text,
  add column if not exists report_issuer text,
  add column if not exists report_governor text,
  add column if not exists report_epoch bigint,
  add column if not exists report_mode text not null default 'off'
    check (report_mode in ('off','paused','hold','fallback','burn'));
comment on column public.token_launch_record.monthly_fallback is 'Independent included-report fallback switch; default OFF; mutually exclusive with accept_burns';
comment on column public.token_launch_record.report_mode is 'Derived offer mode; off until separately approved';
-- Ledger constraints for production port (authored only): unique intent,
-- unique receipt, unique spent_by, unique report request; account+wallet
-- included-window checks must run in a serializable transaction.
