create table auth_rate_limits (
  bucket text primary key,
  attempts integer not null,
  reset_at timestamptz not null
);

alter table auth_rate_limits enable row level security;
revoke all on table auth_rate_limits from public, anon, authenticated, fantasy_lpf_app;
