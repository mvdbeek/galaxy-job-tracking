# Galaxy Job Tracking System

A TypeScript application for tracking Galaxy job errors over time, analyzing failure patterns, and monitoring job performance across tools, handlers, and destinations.

## Features

- **Automated Job Fetching**: Periodically fetches terminal jobs from Galaxy API
- **Error Analysis**: Categorizes and stores stderr/stdout for failed jobs
- **Metrics Collection**: Tracks cgroup metrics and job performance data
- **Aggregation**: Calculates error rates by tool, handler, and destination
- **Historical Analysis**: Backfill capability for analyzing past job data
- **CLI Interface**: Command-line tools for stats and reporting

## Prerequisites

- Node.js 18+ and npm
- PostgreSQL database
- Galaxy instance with API access
- Galaxy API key

## Setup

1. **Clone and install dependencies**:
   ```bash
   cd galaxy_job_tracking
   npm install
   ```

2. **Set up environment variables**:
   ```bash
   cp .env.example .env
   ```
   
   Edit `.env` with your configuration:
   ```env
   GALAXY_URL=https://your-galaxy-instance.org
   # or GALAXY_API_KEY_FILE=/path/to/a/file/holding/the/key
   GALAXY_API_KEY=your_api_key_here
   DATABASE_URL=file:./galaxy-job-tracking.db
   NODE_ENV=production
   POLL_INTERVAL_MINUTES=60
   LOOKBACK_HOURS=1
   ```

3. **Set up the database**:
   ```bash
   npx prisma generate
   # Creates the SQLite file if needed and applies prisma/migrations
   npm run db:deploy
   ```

4. **Build the application**:
   ```bash
   npm run build
   ```

## Usage

### Start Continuous Monitoring

Start the service to continuously fetch and analyze Galaxy jobs:

```bash
npm start
```

This will:
- Fetch terminal jobs every hour (configurable)
- Process error jobs and extract stderr/stdout
- Collect job metrics and cgroup data
- Store aggregated statistics

### One-time Run

Fetch and process jobs once without continuous monitoring:

```bash
npm run dev run-once
```

### Backfill Historical Data

Process historical job data for a specific date range:

```bash
npm run dev backfill 2024-01-01 2024-01-31
```

### View Statistics

#### Job Statistics
```bash
# Last 24 hours
npm run dev stats

# Specific date range
npm run dev stats 2024-01-01 2024-01-31
```

#### Top Failing Tools
```bash
# Last 24 hours
npm run dev top-errors

# Specific date range  
npm run dev top-errors 2024-01-01 2024-01-31
```

#### Handler Performance
```bash
npm run dev handlers 2024-01-01 2024-01-31
```

#### Destination Performance
```bash
npm run dev destinations 2024-01-01 2024-01-31
```

#### Unfinished Jobs
The fetcher only sees a job once it finishes, so a backlog, or a destination
that stopped running jobs, would only show as fewer finished jobs. The service
also counts the jobs in `new`, `queued` or `running` once an hour, per runner
and tool, with how long the oldest has been in its state. This shows the
latest count against the one 24 (or the given) hours earlier. It also counts
jobs a handler dispatched to a runner that have no external id, i.e. that
Galaxy never handed over (Grafana's "dispatched and not submitted", but per
runner and tool), and lists them oldest first. For a Pulsar runner the
external id is set once Galaxy has sent the job to Pulsar, so a job queued
for hours with one may still be stuck in Pulsar rather than in the cluster's
queue:
```bash
npm run dev queue
npm run dev queue 6
```

#### Refetch Errors
Errors stored before 2026-11-29 hold `job_stderr || tool_stderr`, so a
destination whose job script always writes to stderr (Lmod on Stampede3) hid
the tool's error. This fetches their details again, 3 Galaxy requests per job:
```bash
npm run dev refetch-errors stampede3            # last 30 days
npm run dev refetch-errors stampede3 2026-11-01
```

## Database Schema

The system uses the following main tables:

- **jobs**: Core job information (ID, tool, state, timestamps, handler, destination)
- **job_errors**: Error details (stderr, stdout, error types, messages)
- **job_metrics**: Performance metrics and cgroup data
- **job_aggregates**: Pre-calculated statistics by time window
- **processing_status**: Tracking of last processed timestamps

## Error Categorization

Jobs are automatically categorized into error types:

- `memory_error`: Out of memory errors
- `timeout_error`: Job timeouts
- `file_not_found`: Missing input files
- `permission_error`: File permission issues
- `exit_code_N`: Non-zero exit codes
- `job_message_error`: Galaxy job message errors
- `unknown_error`: Uncategorized failures
- `not_dispatched`: Failed before a handler gave it a runner (a TPV fail rule, a
  deleted input). Only one such job per tool per fetch window has its details
  fetched; the others are stored with this type and no message, so a fail rule
  that fails thousands of jobs costs a few requests, not three per job.

## API Structure

The system uses Galaxy's OpenAPI schema with `openapi-fetch` for type-safe API interactions. Key endpoints used:

- `GET /api/jobs`: Fetch jobs with filters
- `GET /api/jobs/{job_id}?full=true`: Get detailed job information including metrics

## Development

### Run in Development Mode
```bash
npm run dev start
```

### Type Checking
```bash
npx tsc --noEmit
npm run typecheck   # includes test/
```

### Tests
```bash
npm test
```
Tests run with `node:test` against a hand-written fake of `/api/jobs` (`test/fixtures/fake-galaxy.ts`)
and a temporary SQLite database. They never contact a Galaxy server.

### Code Formatting
```bash
npm run format
npm run lint
```

### Update Galaxy API Types
```bash
npx openapi-typescript https://your-galaxy-instance.org/openapi.json -o ./src/types/galaxy-api.ts
```

## Error causes

Each failed job gets a cause besides its error type: **user** (inputs or
parameters), **wrapper** (the tool wrapper or its container), **infrastructure**
(the destination), **resources** (memory or wall time), **admin** (refused by a
TPV rule) or **unknown**. Rules on the error text decide (`error-cause.ts`),
and `cause_basis` records which rule, e.g. `message:disk-quota`. Failures
stored without details inherit the cause of the job of the same tool whose
details were fetched (`sampled:<job id>`).

Errors are also compacted into **signatures**: the tool without its version
plus the key error line with paths, numbers and quoted values masked, so the
same failure on different inputs counts once. On Main, about 34,000 failures
the rules leave unknown collapse into about 3,200 signatures, and the 100 most
frequent cover 58% of them.

```bash
node dist/index.js reclassify          # all stored errors, no Galaxy requests
```

### Claude's call on unknown signatures (optional)

```bash
node dist/index.js classify-errors 30 --dry-run   # what would be sent
node dist/index.js classify-errors 30             # ask, and store the verdicts
```

`classify-errors [limit] [since]` runs `claude -p` (Claude Code's print mode,
with its login) on the `limit` most frequent signatures the rules leave
unknown, 15 per run. Each signature goes with a redacted excerpt of its latest
failure (no email addresses, home directory names or long ids) and the tool's
outcomes by runner and version, and one verdict is stored per signature with a
confidence and a short reason. A signature is never sent twice.

Each run uses structured output (`--json-schema`), low effort, no tools, MCP
servers or customizations (`--tools "" --strict-mcp-config --safe-mode`), and
no saved session, from an empty working directory. `CLASSIFY_MODEL` picks the
model (default: Claude Code's), `CLASSIFY_MAX_BUDGET_USD` caps each run, and
`CLAUDE_BIN` points at another `claude`. It prints the tokens and the cost
Claude Code reports. It sends stderr excerpts of users' jobs to Claude.

### On the dashboard

The **Causes** section shows failed jobs per day by cause (Claude's verdict
where the rules say unknown), the most common signatures with why each got
its cause, and two tables from outcomes alone: tool versions failing for most
histories while other versions work (wrapper suspects), and tools failing on
one runner while working on the others (destination suspects).

## Running as a systemd user service

Keep the configuration in an environment file outside the checkout, with the
key in its own file (`chmod 600`):

```env
GALAXY_URL=https://usegalaxy.org
GALAXY_API_KEY_FILE=/path/to/usegalaxy.org.key
DATABASE_URL=file:/path/to/data/main.db
NODE_ENV=production
POLL_INTERVAL_MINUTES=10
LOOKBACK_HOURS=168
GALAXY_MIN_REQUEST_INTERVAL_MS=250
DETAIL_RUNNER_PREFIXES=cyclone_pulsar
```

`~/.config/systemd/user/galaxy-job-tracking.service`:

```ini
[Unit]
Description=galaxy-job-tracking
After=network-online.target

[Service]
WorkingDirectory=/path/to/galaxy-job-tracking
EnvironmentFile=/path/to/main.env
ExecStartPre=/usr/bin/env npx prisma migrate deploy
ExecStart=/usr/bin/env node dist/index.js start
Restart=on-failure
RestartSec=60

[Install]
WantedBy=default.target
```

Then `npm run build`, `systemctl --user daemon-reload` and
`systemctl --user enable --now galaxy-job-tracking`. Run
`loginctl enable-linger` once so it keeps running while you are logged out.
On the first start, the fetcher reads `LOOKBACK_HOURS` back, one chunk at a
time, and the cursor survives restarts.

`Restart=on-failure` matters: if a write times out waiting for a lock part
way through, Prisma leaves its transaction open and the connection holds the
write lock for good, so the service exits and starts afresh rather than lock
everyone else out. On start it switches the database to WAL, where readers
such as the dashboard never block it; take copies with
`sqlite3 main.db ".backup copy.db"`, since copying the file alone misses what
is still in `main.db-wal`.

### Restarting with make

Without a unit file, the Makefile runs the tracker and the dashboard from the
checkout it is in, as transient systemd user units with the same restart
policy. The configuration is read from
`~/.config/galaxy-job-tracking/main.env` (override with `ENV_FILE=...`).

```bash
make restart             # install if package-lock.json changed, build, stop both, migrate, start both
make restart-tracker     # or only one of them, without migrating
make restart-dashboard
make status              # the units, and any copies started by hand
make logs                # follow both in the journal
make stop
```

A restart also stops `node dist/index.js start` or `dashboard` started by hand
outside systemd, from any checkout, so the old dashboard does not keep the
port and two trackers do not write to the same database. Only `make restart`
migrates, with both stopped: Prisma's migration engine takes SQLite's
exclusive lock and fails with "database is locked" while any other process,
even the read-only dashboard, has the database open. Transient units do
not come back after a reboot; install the unit file above for that. When a
unit has a unit file, make starts it with `systemctl --user start` instead,
and refuses if the file's `WorkingDirectory` is not the checkout make runs in.

## Diagnostic dashboard

`node dist/index.js dashboard` serves a dashboard with six sections. It only
reads the database and needs no Galaxy key, so it can run next to the tracker
with the same environment file:

- **Queue health per runner**, from the hourly snapshots: queued and running
  jobs, the age of the oldest queued job, and jobs dispatched but never
  handed over.
- **Outcomes and top errors**: the error rate and failed jobs per runner over
  time, and the most common errors by runner, tool and type, with the latest
  job and its message.
- **Suspect successes**: ok jobs without an exit code (on Main, anvil jobs
  whose container broke), and empty outputs of ok jobs that were sized.
- **Stuck and orphaned jobs**: groups in the latest snapshot queued or
  running for longer than adjustable thresholds, with the oldest job.
- **Daily trends**, overall or for one runner: finished jobs per day by
  state and by runner, the error rate and error types per day, the daily
  peak of unfinished jobs from the snapshots, and a per-runner summary with
  the last 7 days against the 7 before. Galaxy does not expose the
  destination id, so the runner stands in for the destination.

### Events and cutoffs

Mark events such as a deployed fix with `events`; they are drawn as dashed
lines on every chart, and each section has a **From** picker to start at one
instead of at the range start:

```bash
node dist/index.js events add 2026-12-02T10:00Z "anvil exit codes fixed" suspect
node dist/index.js events list
node dist/index.js events remove 3
```

Deploys can be read from the playbooks' git history instead. Changes are
merged when they are deployed, so the time a commit reached the main branch is
taken as the deploy time:

```bash
git -C ~/src/usegalaxy-playbook pull
node dist/index.js events import ~/src/usegalaxy-playbook 2026-11-07
node dist/index.js events import ~/src/infrastructure-playbook 2026-11-07
node dist/index.js events sections <id> queue,trends   # id from events list
```

`import` reads the clone with `git log --first-parent` (no GitHub requests),
labels PR merges with their title, and keeps the commits that touch the given
paths, by default the ones that reach Main for usegalaxy-playbook
(`env/main/`, `env/common/`) and infrastructure-playbook (Pulsar, Galaxy
server and load balancer vars, the usegalaxy nginx templates). Importing
again updates the events instead of duplicating them. Imported deploys are
drawn lighter than events added by hand, and the header's **Events on
charts** picker hides them.

The optional third argument of `add` (and the second of `sections`) names the sections (`queue`, `outcomes`,
`suspect`, `stuck`, `trends`, `causes`, comma-separated) that start at the event by
default, so the suspect section above only counts jobs that finished after
the fix. A cutoff applies to what a section counts: jobs that finished, or
snapshots taken, after it; in the stuck section, groups whose oldest job
entered its state after it.

The server is plain `node:http` with a JSON API under `/api/` (`queue`,
`outcomes`, `errors`, `suspect`, `stuck`, `daily`, `events`, with `hours`,
`days`, `from` (a cutoff in ms) and the thresholds as query parameters); the client in `dashboard/` draws the charts with Chart.js,
served from `node_modules`. The page refreshes every five minutes.

It listens on `DASHBOARD_HOST:DASHBOARD_PORT`, `127.0.0.1:8090` by default.
There is no login, so keep it on loopback and publish it on the tailnet, for
example with `tailscale serve --bg 8090`.

`~/.config/systemd/user/galaxy-job-tracking-dashboard.service`:

```ini
[Unit]
Description=galaxy-job-tracking dashboard
After=network-online.target

[Service]
WorkingDirectory=/path/to/galaxy-job-tracking
EnvironmentFile=/path/to/main.env
ExecStart=/usr/bin/env node dist/index.js dashboard
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

## Configuration Options

| Environment Variable | Description | Default |
|---------------------|-------------|---------|
| `GALAXY_URL` | Galaxy instance URL | `https://usegalaxy.org` |
| `GALAXY_API_KEY` | Galaxy API key. Use an admin key: runner, handler and destination params are admin-only | Required, unless `GALAXY_API_KEY_FILE` is set |
| `GALAXY_API_KEY_FILE` | File holding the API key; takes precedence over `GALAXY_API_KEY` | unset |
| `DATABASE_URL` | Must match the provider in `prisma/schema.prisma` (SQLite) | `file:./galaxy-job-tracking.db` |
| `POLL_INTERVAL_MINUTES` | Job fetching interval; must divide 60, or be whole hours dividing 24 | `60` |
| `LOOKBACK_HOURS` | How far back the first fetch goes; later fetches continue from the stored cursor | `1` |
| `FETCH_CHUNK_MINUTES` | The cursor advances after each chunk of this size | `60` |
| `FETCH_SETTLE_LAG_MINUTES` | Fetch only up to now minus this | `2` |
| `FETCH_OVERLAP_MINUTES` | Re-read this much before the cursor each run | `5` |
| `FETCH_PAGE_SIZE` | Jobs per `/api/jobs` request; a full page splits the window | `500` |
| `GALAXY_MIN_REQUEST_INTERVAL_MS` | Minimum gap between Galaxy API requests | `100` |
| `GALAXY_REQUEST_TIMEOUT_MS` | Aborts and retries a Galaxy request that has not been answered by then | `60000` |
| `DETAIL_RUNNER_PREFIXES` | Comma-separated. Also fetch details and output sizes for ok jobs whose runner starts with one of these, e.g. `cyclone_pulsar` | unset |
| `DETAIL_MAX_OUTPUTS` | Outputs sized per ok job, one request each; declared outputs come before discovered ones. `jobs.output_count` holds the full count | `20` |
| `EMPTY_OUTPUT_COMPARE_JOBS` | When an output on a `DETAIL_RUNNER_PREFIXES` runner is 0 bytes, size the outputs of up to this many recent ok jobs of the same tool on other runners, to compare | `20` |
| `QUEUE_SNAPSHOT_MINUTES` | After a poll, count the jobs that have not finished if this long, give or take half a poll interval, has passed since the last count (`queue` shows them); `0` turns it off | `60` |
| `QUEUE_STATES` | Comma-separated states counted. `paused` and `waiting` pile up on purpose and are left out | `new,queued,running` |
| `QUEUE_STALE_HOURS` | A job this long in its state counts as stale | `24` |
| `QUEUE_LOOKBACK_DAYS` | Unfinished jobs not updated for longer are not looked for | `365` |
| `DASHBOARD_HOST` | Address the dashboard listens on | `127.0.0.1` |
| `DASHBOARD_PORT` | Port the dashboard listens on | `8090` |
| `NODE_ENV` | Environment mode | `development` |
| `LOG_LEVEL` | Logging level | `info` |

## Troubleshooting

### Database Connection Issues
- Ensure PostgreSQL is running
- Verify DATABASE_URL format: `file:./galaxy-job-tracking.db`
- Check database permissions

### API Authentication Issues  
- Verify GALAXY_API_KEY is valid
- Check Galaxy instance accessibility
- Ensure API key has sufficient permissions

### Memory Issues with Large Datasets
- Reduce FETCH_CHUNK_MINUTES so the cursor advances in smaller steps
- Use backfill command for large historical imports
- Monitor PostgreSQL memory usage

## License

MIT