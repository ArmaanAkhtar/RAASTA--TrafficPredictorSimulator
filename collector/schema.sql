-- Paste this entire file into the Supabase SQL Editor and run it once.

create table if not exists public.segments (
  id text primary key,
  road_id text,
  road_name text,
  dir text,
  type text,
  length_m real,
  from_lat double precision,
  from_lon double precision,
  to_lat double precision,
  to_lon double precision
);

create table if not exists public.observations (
  id bigserial primary key,
  segment_id text references public.segments(id),
  observed_at timestamptz not null,
  run_id bigint,
  travel_s real not null,
  no_traffic_s real,
  traffic_delay_s real,
  leg_length_m real,
  length_ok boolean
);

create index if not exists observations_segment_observed_idx
  on public.observations (segment_id, observed_at);
create index if not exists observations_observed_idx
  on public.observations (observed_at);

create table if not exists public.weather (
  observed_at timestamptz primary key,
  temp_c real,
  precip_mm real,
  rain_mm real
);

create table if not exists public.collector_runs (
  id bigserial primary key,
  started_at timestamptz,
  finished_at timestamptz,
  requests int,
  ok_legs int,
  failed_requests int,
  notes text
);

alter table public.segments enable row level security;
alter table public.observations enable row level security;
alter table public.weather enable row level security;
alter table public.collector_runs enable row level security;
