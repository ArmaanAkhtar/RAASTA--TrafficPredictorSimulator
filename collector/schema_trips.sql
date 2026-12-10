-- GPS trip logging. Paste this entire file into the Supabase SQL Editor and run it once,
-- after collector/schema.sql. It is safe to run again.

create table if not exists public.trips (
  id uuid primary key default gen_random_uuid(),
  device_id text,
  recorder_name text,
  vehicle text check (vehicle in ('car', 'bike')),
  started_at timestamptz,
  ended_at timestamptz,
  point_count int,
  notes text,
  processed_at timestamptz,
  created_at timestamptz default now()
);

-- For databases where trips was created before processed_at existed.
alter table public.trips add column if not exists processed_at timestamptz;

create table if not exists public.trip_points (
  id bigserial primary key,
  trip_id uuid references public.trips(id) on delete cascade,
  t timestamptz not null,
  lat double precision,
  lon double precision,
  accuracy_m real,
  speed_mps real,
  heading real
);

create index if not exists trip_points_trip_t_idx
  on public.trip_points (trip_id, t);

-- GPS observations share the observations table with TomTom rows.
-- Deleting a trip also deletes the observations derived from it.
alter table public.observations add column if not exists source text default 'tomtom';
alter table public.observations add column if not exists trip_id uuid references public.trips(id) on delete cascade;
alter table public.observations add column if not exists vehicle text check (vehicle in ('car', 'bike'));

create index if not exists observations_trip_idx
  on public.observations (trip_id);

-- Row Level Security on, no public policies: only the service role (server side) can read or write.
alter table public.trips enable row level security;
alter table public.trip_points enable row level security;

grant usage on schema public to service_role;
grant select, insert, update, delete on table public.trips to service_role;
grant select, insert, update, delete on table public.trip_points to service_role;
grant select, insert, update, delete on table public.observations to service_role;
grant usage, select on sequence public.trip_points_id_seq to service_role;
grant usage, select on sequence public.observations_id_seq to service_role;
