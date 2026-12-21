# Observability

Server observability has three outputs: pretty stdout logs (not persisted locally, except SSH-managed launches at `~/.t3/ssh-launch/<state>/server.log`), a local NDJSON trace file (always on), and optional OTLP export (traces, metrics, logs).

## Local traces and event-loop stalls

Default trace paths (`server.trace.ndjson`):

- Production / CLI `--base-dir` / `ZXCZ_HOME` (legacy `T3CODE_HOME`): `<home>/userdata/logs/server.trace.ndjson`
- Linked worktree dev run (without an explicit `--home-dir` override): `<worktree>/.t3/userdata/logs/server.trace.ndjson`
- Non-worktree dev run: `~/.t3/dev/logs/server.trace.ndjson`

Summarize counts, rates, and latency percentiles offline (even while a server is stalled or stopped):

```sh
zxcz trace summary --since 30m --limit 40
# Set ZXCZ_TRACE_FILE=/path/to/server.trace.ndjson for dev or copied traces
```

Logs emitted inside an active span (`Effect.log*`) attach as span events unless `ZXCZ_OTLP_LOGS_URL` is configured (which exports all log records directly to avoid duplicates).

Event-loop stalls (>2 s) write `server.eventLoop.stall` spans and append to `event-loop-stalls.ndjson` beside the trace file. SQLite spans carry `db.connection` (`writer`/`reader`) and `db.lock_wait_ms` (queue wait off the event loop—subtract it before blaming query speed). Metrics live only in-process unless OTLP export is enabled.

At trace level Info or above (the default), with timing enabled, the local server file samples routine spans: SQLite, workflow runs (step code, retry schedules, cleanup and the agent threads a run starts are excluded; spans an author adds in the workflow body itself are sampled), and spans marked with `routineSpan` from `@t3tools/shared/observability` (high-volume lookups and sweeps). A routine span that succeeds in under 10 ms without events is kept only when its own span ID ends in `00` (about one in 256). The key is per span, not per trace or parent, because background fibers share the server's boot trace and recurring ticks reuse one parent span. Counts and averages for these spans in the local file and Settings → Diagnostics are therefore a biased sample. `ZXCZ_TRACE_MIN_LEVEL=Debug` keeps everything. This sampling does not apply to OTLP export.

## Local OTLP stack (Grafana LGTM)

```sh
docker run --name lgtm -p 3000:3000 -p 4317:4317 -p 4318:4318 --rm -ti grafana/otel-lgtm
```

Open `http://localhost:3000` (`admin`/`admin`), export OTLP URLs in the shell, and restart the server from that same shell (packaged desktop apps launched from Finder/Dock/Start Menu do not inherit shell env vars):

```sh
export ZXCZ_OTLP_TRACES_URL=http://localhost:4318/v1/traces
export ZXCZ_OTLP_METRICS_URL=http://localhost:4318/v1/metrics
export ZXCZ_OTLP_LOGS_URL=http://localhost:4318/v1/logs
export OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=development
vp run dev
```

## OTLP configuration and kill switches

Legacy `T3CODE_*` names for all `ZXCZ_*` observability variables below continue to work as fallbacks when the corresponding `ZXCZ_*` value is unset or blank.

- **Endpoints:** `ZXCZ_OTLP_{TRACES,METRICS,LOGS}_URL` outrank standard `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT`. `ZXCZ_OTLP_HEADERS` / `ZXCZ_OTLP_PROTOCOL` (`http/json` default) apply only to `ZXCZ_OTLP_*` endpoints; `OTEL_EXPORTER_OTLP_*` endpoints read `OTEL_EXPORTER_OTLP_*` headers/protocol (`http/protobuf` default). See [user telemetry](../user/telemetry.md#export-diagnostics-to-your-own-receiver) for Settings precedence.
- **Service names are fixed:** `zxcz-server` (backend), `zxcz-desktop` (Electron main, traces/logs only), and `zxcz-web` (UI). `OTEL_SERVICE_NAME` is ignored—distinguish installs with `OTEL_RESOURCE_ATTRIBUTES` (e.g. `deployment.environment.name=staging`).
- **Kill switches:** `ZXCZ_OTEL_SDK_DISABLED` (outranks `OTEL_SDK_DISABLED`, accepts standard boolean spellings; `OTEL_SDK_DISABLED` only accepts `true`) disables all OTLP export in server and desktop while keeping local traces and stdout intact. `OTEL_{TRACES,METRICS,LOGS}_EXPORTER=none` disables a single signal unless overridden by `ZXCZ_OTLP_*_URL`.
- **Trace tuning:** `ZXCZ_TRACE_FILE`, `ZXCZ_TRACE_MAX_BYTES`, `ZXCZ_TRACE_MAX_FILES`, `ZXCZ_TRACE_MIN_LEVEL`, `ZXCZ_TRACE_TIMING_ENABLED`.
- **Instrumentation rules:** Trace operation boundaries via `Effect.fn("Service.operation")` (see [Effect services](../internals/02_effect-services.md)). Put high-cardinality IDs/paths on span attributes, never on metric labels.

## Heap snapshots

On macOS and Linux (not Windows), find the server PID in `server-runtime.json` beside `logs/`. After verifying the PID, send `SIGUSR2` to write `<logsDir>/server-<pid>-<timestamp>.heapsnapshot` for Chrome DevTools Memory. The shell example uses the standard installed layout. With CLI `--base-dir`, the dev runner's `--home-dir`, or an unusual home override, set `state_dir` to the server's actual state directory.

```sh
# Standard installed layout; set state_dir to the actual state directory for custom or dev runs.
state_dir="${ZXCZ_HOME:-${T3CODE_HOME:-$HOME/.t3}}/userdata"
pid="$(jq .pid "$state_dir/server-runtime.json")"
ps -p "$pid" -o command=
```

Only send the signal after confirming that PID belongs to the zxcz Code server, not desktop or the launcher:

```sh
kill -USR2 "$pid"
```

- Writing pauses the server (up to a minute+ on large heaps) and needs roughly as much free RAM as the heap—send once, and avoid on a swapping host.
- Snapshots contain tokens, secrets, and thread content. Never share them publicly, and delete them manually when finished.
