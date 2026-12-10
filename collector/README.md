# Karachi traffic collector

This collector requests current TomTom travel times for selected directed road segments and stores them in Supabase. It does not change the website's data or behavior.

## Findings

Checked on 2026-12-10 around 20:35 Karachi time (evening peak): **do not use TomTom for Karachi.**

- The TomTom Traffic Flow API has no segments in Karachi. `flowSegmentData` returns HTTP 400 "Point too far from nearest existing segment" for Shahrah-e-Faisal, University Road, M.A. Jinnah Road and I.I. Chundrigar Road, even at zoom 22 on exact road nodes. The same key works for TomTom's example point in Amsterdam.
- TomTom Routing returns only free-flow times. In a 21-row collector run, every leg had `trafficDelayInSeconds = 0`, and `travelTimeInSeconds`, `historicTrafficTravelTimeInSeconds` and `liveTrafficIncidentsTravelTimeInSeconds` all equalled `noTrafficTravelTimeInSeconds`.

The scheduled GitHub Actions trigger is therefore commented out; the workflow only runs via **Run workflow**. The TomTom code stays as a pluggable provider (`collector/providers/`) so another provider with live Karachi traffic can replace it.

Ground-truth travel times now come from GPS trips recorded by the team instead: see [`docs/TRIP_LOGGING.md`](../docs/TRIP_LOGGING.md).

## Set up Supabase

1. Create a Supabase project and open **SQL Editor**.
2. Paste all of [`schema.sql`](./schema.sql) into a new query and run it. The four tables have Row Level Security enabled and no public policies.
3. In the project settings, copy the project URL and the `service_role` key. Keep the service key private; it bypasses Row Level Security.

## Run locally

1. Copy `.env.example` to `.env.local` and fill in `TOMTOM_KEY`, `SUPABASE_URL`, and `SUPABASE_SERVICE_KEY`. `.env.local` is ignored by git.
2. Seed all 976 segment definitions:

   ```sh
   npm run collect:seed
   ```

3. Make a small first collection. This contacts the real APIs and writes rows, so use only after configuring the keys:

   ```sh
   npm run collect -- --limit 2
   ```

4. Open Supabase **Table Editor** and check `collector_runs`, `observations`, and `weather`.
5. To verify the chain planning and sample output without keys, database writes, or external API calls, run:

   ```sh
   npm run collect:dry
   ```

## Run on GitHub Actions

1. In the repository settings, add these Actions repository secrets: `TOMTOM_KEY`, `SUPABASE_URL`, and `SUPABASE_SERVICE_KEY`.
2. Push the `feat/collector` branch and create/merge a pull request as appropriate for your class repository.
3. Open **Actions** → **Collect traffic observations** → **Run workflow** and press **Run workflow** once.
4. Open that workflow run and check its summary for chains, requests, observations written, and failures. Re-run locally with `--diagnose` for detailed chain, matching, and skipped-segment information.
5. The 20-minute schedule is currently commented out in `.github/workflows/collect.yml` (see Findings). When re-enabled, it requests a run every 20 minutes. GitHub may delay scheduled runs; public-repository schedules are disabled after 60 days without repository activity.

The default `MAX_REQUESTS_PER_DAY` is 2,200, allowing at most `floor(2200 / 72) = 30` requests per scheduled run. When there are more route requests, each run rotates over a different subset. You can set `MAX_REQUESTS_PER_DAY` in the workflow environment if you intentionally need a different cap. TomTom transient 429/5xx errors and timeouts are retried twice; concurrent route calls are capped at three.

Road segments join the same directional chain when they share a graph node, have endpoints within 50 m, or a directed same-road/slip-road path of at most 300 m connects them. The Karachi - Hyderabad Motorway is limited to segments within 25 km of the city centre.

Each chain is requested with every segment boundary as a location in the TomTom URL, so each segment is its own route leg. A gap bridged by a connector (the 50 m or ≤300 m path rule) becomes an extra leg between the two segments. The POST body has one `legs` entry per leg, each holding only that leg's own `supportingPoints`: the segment geometry thinned to about one point per 50 m, starting exactly at the leg's start and ending exactly at its end. A chain needing more than 150 locations is split into consecutive requests. Requests use `traffic=true`, `computeTravelTimeFor=all`, `routeType=fastest`, `travelMode=car` and `minDeviationDistance=0`.

Each segment's row comes straight from TomTom's `routes[0].legs[i].summary`: `travelTimeInSeconds`, `noTrafficTravelTimeInSeconds`, `trafficDelayInSeconds` and `lengthInMeters`. Nothing is interpolated or apportioned. `length_ok` is true when the leg length is within ±20% of the segment length. Segments shorter than 400 m and connector legs stay in the route but never receive their own observation. If TomTom returns a different number of legs than were requested, that request records nothing and is reported as a failure.

If TomTom rejects a per-leg request with HTTP 400, the collector falls back to one request per observable segment, and the rest of that run goes straight to per-segment requests. This uses far more of the request budget; segments left over when the budget runs out are listed in the run's notes as `budgetSkippedSegments`. To plan every run that way from the start (so the budget rotation covers all segments), pass `--per-segment`.

Use `npm run collect -- --diagnose` for chain diagnostics, similar-road candidates, skipped short segments, and per-request sizes. Use `npm run collect -- --verbose` to print the TomTom response structure and the first leg summaries. When troubleshooting a real response, add `--save-sample` to save one redacted response to `collector/fixtures/tomtom-sample.json`; this flag has no effect in dry-run mode.

## Future: local roads

Tariq Road and Abul Hasan Isphahani Road appear in `roads.geojson` as `local` roads. The current segment dataset contains only highways and arterials, so these local roads are omitted from the collector priority list until local-road segment support is added.

## Useful SQL

Rows collected per UTC day:

```sql
select date_trunc('day', observed_at) as day, count(*) as observations
from public.observations
group by 1
order by 1 desc;
```

Latest observation for each road:

```sql
select distinct on (s.road_id)
  s.road_name, o.observed_at, o.travel_s, o.traffic_delay_s, o.length_ok
from public.observations o
join public.segments s on s.id = o.segment_id
order by s.road_id, o.observed_at desc;
```

Average travel time per UTC hour for Shahrah-e-Faisal:

```sql
select extract(hour from o.observed_at) as utc_hour,
  round(avg(o.travel_s)::numeric, 1) as average_travel_seconds,
  count(*) as observations
from public.observations o
join public.segments s on s.id = o.segment_id
where s.road_name = 'Shahrah-e-Faisal'
group by 1
order by 1;
```

## Export CSV

With Supabase variables configured, `npm run collect:export` pages through observations and weather in batches of 1,000 and writes `data/observations.csv` and `data/weather.csv`. The generated `data/` directory is ignored by git.
