import type { PrismaClient } from '@prisma/client';

// Read-only queries behind the dashboard. Times are stored as ms since the
// epoch (Prisma's SQLite DateTime), so they are compared and returned as
// numbers; raw SQLite counts come back as BigInt.

const HOUR = 60 * 60 * 1000;
const NOT_DISPATCHED = '(not dispatched)';
const STUCK_LIMIT = 300;

type Raw = Record<string, unknown>;

function num(value: unknown): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  return typeof value === 'bigint' ? Number(value) : Number(value ?? 0);
}

function str(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export interface QueuePoint {
  takenAt: number;
  runner: string;
  queued: number;
  running: number;
  // Dispatched to the runner but not handed over (no external id).
  unsubmitted: number;
  // Age of the oldest queued job at the snapshot, null if none queued.
  oldestQueuedHours: number | null;
}

export interface QueueHealth {
  points: QueuePoint[];
  // Jobs no handler has dispatched yet (state new), per snapshot.
  undispatched: Array<{ takenAt: number; jobs: number }>;
}

export async function queueHealth(
  prisma: PrismaClient,
  since: number
): Promise<QueueHealth> {
  const rows = await prisma.$queryRaw<Raw[]>`
    SELECT taken_at, runner,
      SUM(CASE WHEN state = 'queued' THEN jobs ELSE 0 END) AS queued,
      SUM(CASE WHEN state = 'running' THEN jobs ELSE 0 END) AS running,
      SUM(COALESCE(unsubmitted_jobs, 0)) AS unsubmitted,
      MIN(CASE WHEN state = 'queued' THEN oldest_update_time END) AS oldest
    FROM queue_snapshots
    WHERE taken_at >= ${since} AND runner IS NOT NULL
    GROUP BY taken_at, runner
    ORDER BY taken_at, runner`;
  const undispatched = await prisma.$queryRaw<Raw[]>`
    SELECT taken_at, SUM(jobs) AS jobs
    FROM queue_snapshots
    WHERE taken_at >= ${since} AND runner IS NULL
    GROUP BY taken_at
    ORDER BY taken_at`;
  return {
    points: rows.map((row) => {
      const takenAt = num(row.taken_at);
      return {
        takenAt,
        runner: String(row.runner),
        queued: num(row.queued),
        running: num(row.running),
        unsubmitted: num(row.unsubmitted),
        oldestQueuedHours:
          row.oldest === null ? null : (takenAt - num(row.oldest)) / HOUR,
      };
    }),
    undispatched: undispatched.map((row) => ({
      takenAt: num(row.taken_at),
      jobs: num(row.jobs),
    })),
  };
}

export interface OutcomePoint {
  bucket: number;
  runner: string;
  ok: number;
  error: number;
}

// Finished jobs per runner per bucket, by the time they finished.
export async function outcomes(
  prisma: PrismaClient,
  since: number,
  bucketMs: number
): Promise<OutcomePoint[]> {
  const rows = await prisma.$queryRaw<Raw[]>`
    SELECT (updated_time / ${bucketMs}) * ${bucketMs} AS bucket,
      COALESCE(job_runner_name, ${NOT_DISPATCHED}) AS runner,
      SUM(state = 'ok') AS ok,
      SUM(state = 'error') AS error
    FROM jobs
    WHERE updated_time >= ${since} AND state IN ('ok', 'error')
    GROUP BY bucket, runner
    ORDER BY bucket, runner`;
  return rows.map((row) => ({
    bucket: num(row.bucket),
    runner: String(row.runner),
    ok: num(row.ok),
    error: num(row.error),
  }));
}

export interface ErrorGroup {
  runner: string;
  toolId: string;
  errorType: string;
  jobs: number;
  lastTime: number;
  // The most recent job of the group and its message.
  jobId: string;
  message: string | null;
}

export async function topErrors(
  prisma: PrismaClient,
  since: number,
  limit: number
): Promise<ErrorGroup[]> {
  // SQLite takes the bare columns from the row holding MAX(updated_time).
  const rows = await prisma.$queryRaw<Raw[]>`
    SELECT COALESCE(j.job_runner_name, ${NOT_DISPATCHED}) AS runner,
      j.tool_id,
      COALESCE(e.error_type, '(no details)') AS error_type,
      COUNT(*) AS jobs,
      MAX(j.updated_time) AS last_time,
      j.id AS job_id,
      SUBSTR(COALESCE(NULLIF(e.error_message, ''), j.info), 1, 400) AS message
    FROM jobs j
    LEFT JOIN job_errors e ON e.job_id = j.id
    WHERE j.state = 'error' AND j.updated_time >= ${since}
    GROUP BY runner, j.tool_id, error_type
    ORDER BY jobs DESC
    LIMIT ${limit}`;
  return rows.map((row) => ({
    runner: String(row.runner),
    toolId: String(row.tool_id),
    errorType: String(row.error_type),
    jobs: num(row.jobs),
    lastTime: num(row.last_time),
    jobId: String(row.job_id),
    message: str(row.message),
  }));
}

export interface SuspectSuccesses {
  // Per runner and day: ok jobs, and those Galaxy recorded as ok without an
  // exit code. On Main only anvil does this, when a job's container broke
  // (stale file handle) and Pulsar found no return code.
  daily: Array<{ day: number; runner: string; ok: number; noExitCode: number }>;
  byTool: Array<{
    runner: string;
    toolId: string;
    ok: number;
    noExitCode: number;
    jobId: string;
  }>;
  // Outputs sized as 0 bytes, for ok jobs whose outputs were sized.
  emptyOutputs: Array<{
    runner: string;
    toolId: string;
    output: string;
    sized: number;
    empty: number;
    jobId: string;
  }>;
}

export async function suspectSuccesses(
  prisma: PrismaClient,
  since: number,
  limit: number
): Promise<SuspectSuccesses> {
  const day = 24 * HOUR;
  const daily = await prisma.$queryRaw<Raw[]>`
    SELECT (updated_time / ${day}) * ${day} AS day, job_runner_name AS runner,
      COUNT(*) AS ok, SUM(exit_code IS NULL) AS no_exit
    FROM jobs
    WHERE state = 'ok' AND updated_time >= ${since}
      AND job_runner_name IS NOT NULL
    GROUP BY day, runner
    ORDER BY day, runner`;
  const byTool = await prisma.$queryRaw<Raw[]>`
    SELECT job_runner_name AS runner, tool_id, COUNT(*) AS ok,
      SUM(exit_code IS NULL) AS no_exit,
      MAX(CASE WHEN exit_code IS NULL THEN updated_time END) AS last,
      MAX(CASE WHEN exit_code IS NULL THEN id END) AS job_id
    FROM jobs
    WHERE state = 'ok' AND updated_time >= ${since}
      AND job_runner_name IS NOT NULL
    GROUP BY runner, tool_id
    HAVING no_exit > 0
    ORDER BY no_exit DESC
    LIMIT ${limit}`;
  const empty = await prisma.$queryRaw<Raw[]>`
    SELECT j.job_runner_name AS runner, j.tool_id, o.name AS output,
      COUNT(*) AS sized, SUM(o.file_size = 0) AS empty,
      MAX(CASE WHEN o.file_size = 0 THEN j.id END) AS job_id
    FROM job_outputs o
    JOIN jobs j ON j.id = o.job_id
    WHERE j.state = 'ok' AND j.updated_time >= ${since}
      AND o.file_size IS NOT NULL
    GROUP BY runner, j.tool_id, o.name
    HAVING empty > 0
    ORDER BY empty DESC
    LIMIT ${limit}`;
  return {
    daily: daily.map((row) => ({
      day: num(row.day),
      runner: String(row.runner),
      ok: num(row.ok),
      noExitCode: num(row.no_exit),
    })),
    byTool: byTool.map((row) => ({
      runner: String(row.runner),
      toolId: String(row.tool_id),
      ok: num(row.ok),
      noExitCode: num(row.no_exit),
      jobId: String(row.job_id),
    })),
    emptyOutputs: empty.map((row) => ({
      runner: String(row.runner ?? NOT_DISPATCHED),
      toolId: String(row.tool_id),
      output: String(row.output),
      sized: num(row.sized),
      empty: num(row.empty),
      jobId: String(row.job_id),
    })),
  };
}

export interface StuckGroup {
  state: string;
  runner: string;
  toolId: string;
  jobs: number;
  // Jobs in this state for longer than QUEUE_STALE_HOURS.
  staleJobs: number;
  histories: number;
  ageHours: number;
  oldestJobId: string;
  unsubmitted: number;
}

export const SECTIONS = [
  'queue',
  'outcomes',
  'suspect',
  'stuck',
  'trends',
] as const;

export interface DashboardEvent {
  id: number;
  time: number;
  label: string;
  // Sections that start at this event by default.
  sections: string[];
  // repository@commit for deploys imported from git, else null.
  source: string | null;
  url: string | null;
}

export async function listDashboardEvents(
  prisma: PrismaClient
): Promise<DashboardEvent[]> {
  const events = await prisma.dashboardEvent.findMany({
    orderBy: { time: 'asc' },
  });
  return events.map((event) => ({
    id: event.id,
    time: event.time.getTime(),
    label: event.label,
    sections: event.sections ? event.sections.split(',') : [],
    source: event.source,
    url: event.url,
  }));
}

export interface StuckJobs {
  takenAt: number | null;
  groups: StuckGroup[];
}

// From the latest snapshot: groups whose oldest job has been queued, running
// or waiting undispatched (state new) for longer than the given thresholds.
// newHours 0 leaves out state new, which on Main holds thousands of jobs
// waiting on inputs that will never arrive.
export async function stuckJobs(
  prisma: PrismaClient,
  thresholds: { queuedHours: number; runningHours: number; newHours: number },
  // Groups whose oldest job entered its state before this are left out,
  // e.g. orphans from before a fix.
  from = 0
): Promise<StuckJobs> {
  const latest = await prisma.$queryRaw<Raw[]>`
    SELECT MAX(taken_at) AS taken_at FROM queue_snapshots`;
  if (latest[0]?.taken_at === null || latest[0]?.taken_at === undefined) {
    return { takenAt: null, groups: [] };
  }
  const takenAt = num(latest[0].taken_at);
  const queued = takenAt - thresholds.queuedHours * HOUR;
  const running = takenAt - thresholds.runningHours * HOUR;
  const fresh = takenAt - thresholds.newHours * HOUR;
  const rows = await prisma.$queryRaw<Raw[]>`
    SELECT state, COALESCE(runner, ${NOT_DISPATCHED}) AS runner, tool_id,
      jobs, stale_jobs, histories, oldest_update_time, oldest_job_id,
      COALESCE(unsubmitted_jobs, 0) AS unsubmitted
    FROM queue_snapshots
    WHERE taken_at = ${takenAt} AND oldest_update_time >= ${from} AND (
      (state = 'queued' AND oldest_update_time < ${queued}) OR
      (state = 'running' AND oldest_update_time < ${running}) OR
      (${thresholds.newHours} > 0 AND state = 'new'
        AND oldest_update_time < ${fresh}))
    ORDER BY state DESC, oldest_update_time
    LIMIT ${STUCK_LIMIT}`;
  return {
    takenAt,
    groups: rows.map((row) => ({
      state: String(row.state),
      runner: String(row.runner),
      toolId: String(row.tool_id),
      jobs: num(row.jobs),
      staleJobs: num(row.stale_jobs),
      histories: num(row.histories),
      ageHours: (takenAt - num(row.oldest_update_time)) / HOUR,
      oldestJobId: String(row.oldest_job_id),
      unsubmitted: num(row.unsubmitted),
    })),
  };
}

export interface DailyTrends {
  // Finished jobs per UTC day, runner and final state (ok, error, deleted),
  // by the day they finished. Runner stands in for the destination, which
  // Galaxy 26.2 does not expose.
  states: Array<{ day: number; runner: string; state: string; jobs: number }>;
  // Failed jobs per day, runner and error type.
  errorTypes: Array<{
    day: number;
    runner: string;
    errorType: string;
    jobs: number;
  }>;
  // Unfinished jobs per day, runner and state: the peak over the day's
  // snapshots. Only as far back as the snapshots go.
  unfinished: Array<{
    day: number;
    runner: string;
    state: string;
    peak: number;
  }>;
}

export async function dailyTrends(
  prisma: PrismaClient,
  since: number
): Promise<DailyTrends> {
  const day = 24 * HOUR;
  const states = await prisma.$queryRaw<Raw[]>`
    SELECT (updated_time / ${day}) * ${day} AS day,
      COALESCE(job_runner_name, ${NOT_DISPATCHED}) AS runner,
      state, COUNT(*) AS jobs
    FROM jobs
    WHERE updated_time >= ${since}
    GROUP BY day, runner, state
    ORDER BY day, runner, state`;
  const errorTypes = await prisma.$queryRaw<Raw[]>`
    SELECT (j.updated_time / ${day}) * ${day} AS day,
      COALESCE(j.job_runner_name, ${NOT_DISPATCHED}) AS runner,
      COALESCE(e.error_type, '(no details)') AS error_type,
      COUNT(*) AS jobs
    FROM jobs j
    LEFT JOIN job_errors e ON e.job_id = j.id
    WHERE j.state = 'error' AND j.updated_time >= ${since}
    GROUP BY day, runner, error_type
    ORDER BY day, runner, error_type`;
  // Sum over tools per snapshot first, then the peak over the day.
  const unfinished = await prisma.$queryRaw<Raw[]>`
    SELECT (taken_at / ${day}) * ${day} AS day, runner, state,
      MAX(jobs) AS peak
    FROM (
      SELECT taken_at, COALESCE(runner, ${NOT_DISPATCHED}) AS runner, state,
        SUM(jobs) AS jobs
      FROM queue_snapshots
      WHERE taken_at >= ${since}
      GROUP BY taken_at, runner, state
    )
    GROUP BY day, runner, state
    ORDER BY day, runner, state`;
  return {
    states: states.map((row) => ({
      day: num(row.day),
      runner: String(row.runner),
      state: String(row.state),
      jobs: num(row.jobs),
    })),
    errorTypes: errorTypes.map((row) => ({
      day: num(row.day),
      runner: String(row.runner),
      errorType: String(row.error_type),
      jobs: num(row.jobs),
    })),
    unfinished: unfinished.map((row) => ({
      day: num(row.day),
      runner: String(row.runner),
      state: String(row.state),
      peak: num(row.peak),
    })),
  };
}
