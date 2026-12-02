#!/usr/bin/env node

import { scheduler } from './services/scheduler';
import { aggregator } from './services/aggregator';
import { database, type QueueGroup } from './services/database';
import { QUEUE_CURSOR } from './services/queue-snapshot';
import { jobFetcher } from './services/job-fetcher';
import { createPrismaClient } from './services/sqlite';
import { createDashboardServer } from './dashboard/server';
import { SECTIONS, listDashboardEvents } from './dashboard/queries';
import { defaultPaths, readDeploys } from './services/git-events';
import { reclassifyErrors } from './services/reclassify';
import {
  classifyClusters,
  storeVerdicts,
  unclassifiedClusters,
} from './services/llm-classifier';
import { config, validateConfig, validateDashboardConfig } from './config';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  try {
    if (['dashboard', 'events', 'reclassify', 'classify-errors'].includes(command)) {
      validateDashboardConfig();
    } else {
      validateConfig();
    }
  } catch (error) {
    console.error('Configuration error:', error instanceof Error ? error.message : error);
    process.exit(1);
  }

  try {
    switch (command) {
      case 'start':
        // SIGTERM is what systemd sends on stop. Registered first, because the
        // first run can spend hours on the initial lookback.
        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
          process.on(signal, async () => {
            console.log(`\nReceived ${signal}, shutting down gracefully...`);
            await scheduler.stop();
            process.exit(0);
          });
        }
        await scheduler.start();
        break;

      case 'run-once':
        await scheduler.runOnce();
        break;

      case 'backfill': {
        const startDate = args[1];
        const endDate = args[2];
        if (!startDate || !endDate) {
          console.error('Usage: npm run dev backfill <start-date> <end-date>');
          console.error('Example: npm run dev backfill 2024-01-01 2024-01-02');
          process.exit(1);
        }
        await scheduler.backfill(startDate, endDate);
        break;
      }

      case 'stats':
        await showStats(args[1], args[2]);
        break;

      case 'top-errors':
        await showTopErrors(args[1], args[2]);
        break;

      case 'handlers':
        await showHandlerStats(args[1], args[2]);
        break;

      case 'destinations':
        await showDestinationStats(args[1], args[2]);
        break;

      case 'runners':
        await showRunnerStats(args[1], args[2]);
        break;

      case 'empty-outputs':
        await showEmptyOutputs(args[1], args[2]);
        break;

      case 'queue':
        await showQueue(args[1]);
        break;

      case 'dashboard':
        serveDashboard();
        break;

      case 'events':
        await manageEvents(args.slice(1));
        break;

      case 'reclassify':
        await reclassify();
        break;

      case 'classify-errors':
        await classifyErrors(args.slice(1));
        break;

      case 'refetch-errors': {
        if (!args[1]) {
          console.error('Usage: npm run dev refetch-errors <runner> [since]');
          process.exit(1);
        }
        await refetchErrors(args[1], args[2]);
        break;
      }

      default:
        showUsage();
        process.exit(1);
    }
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

async function showStats(startDate?: string, endDate?: string): Promise<void> {
  const end = endDate ? new Date(endDate) : new Date();
  const start = startDate ? new Date(startDate) : new Date(end.getTime() - 24 * 60 * 60 * 1000);

  await database.connect();
  
  console.log(`\nJob Statistics from ${start.toISOString()} to ${end.toISOString()}`);
  console.log('='.repeat(80));

  const stats = await database.getJobErrorStatistics(start, end);
  
  console.log(`Total Jobs: ${stats.totalJobs}`);
  console.log(`Error Jobs: ${stats.errorJobs}`);
  console.log(`Error Rate: ${(stats.errorRate * 100).toFixed(2)}%`);
  
  console.log('\nTop Error Types:');
  stats.topErrors.forEach((error, index) => {
    console.log(`${index + 1}. ${error.errorType}: ${error.count} occurrences`);
  });

  await database.disconnect();
}

async function showTopErrors(startDate?: string, endDate?: string): Promise<void> {
  const end = endDate ? new Date(endDate) : new Date();
  const start = startDate ? new Date(startDate) : new Date(end.getTime() - 24 * 60 * 60 * 1000);

  await database.connect();
  
  console.log(`\nTop Failing Tools from ${start.toISOString()} to ${end.toISOString()}`);
  console.log('='.repeat(80));

  const topErrors = await aggregator.getTopFailingTools(start, end, 20);
  
  topErrors.forEach((tool, index) => {
    console.log(`${index + 1}. ${tool.toolId}`);
    console.log(`   Errors: ${tool.totalErrors}`);
    console.log(`   Error Rate: ${(tool.avgErrorRate * 100).toFixed(2)}%`);
    console.log(`   Occurrences: ${tool.occurrences}`);
    console.log('');
  });

  await database.disconnect();
}

async function showHandlerStats(startDate?: string, endDate?: string): Promise<void> {
  const end = endDate ? new Date(endDate) : new Date();
  const start = startDate ? new Date(startDate) : new Date(end.getTime() - 24 * 60 * 60 * 1000);

  await database.connect();
  
  console.log(`\nHandler Performance from ${start.toISOString()} to ${end.toISOString()}`);
  console.log('='.repeat(80));

  const handlers = await aggregator.getHandlerPerformance(start, end);
  
  handlers.forEach((handler, index) => {
    console.log(`${index + 1}. ${handler.handler}`);
    console.log(`   Total Jobs: ${handler.totalJobs}`);
    console.log(`   Error Jobs: ${handler.errorJobs}`);
    console.log(`   Error Rate: ${(handler.errorRate * 100).toFixed(2)}%`);
    console.log('');
  });

  await database.disconnect();
}

async function showDestinationStats(startDate?: string, endDate?: string): Promise<void> {
  const end = endDate ? new Date(endDate) : new Date();
  const start = startDate ? new Date(startDate) : new Date(end.getTime() - 24 * 60 * 60 * 1000);

  await database.connect();
  
  console.log(`\nDestination Performance from ${start.toISOString()} to ${end.toISOString()}`);
  console.log('='.repeat(80));

  const destinations = await aggregator.getDestinationPerformance(start, end);
  
  destinations.forEach((dest, index) => {
    console.log(`${index + 1}. ${dest.destination}`);
    console.log(`   Total Jobs: ${dest.totalJobs}`);
    console.log(`   Error Jobs: ${dest.errorJobs}`);
    console.log(`   Error Rate: ${(dest.errorRate * 100).toFixed(2)}%`);
    console.log('');
  });

  await database.disconnect();
}

function dateRange(startDate?: string, endDate?: string): [Date, Date] {
  const end = endDate ? new Date(endDate) : new Date();
  const start = startDate
    ? new Date(startDate)
    : new Date(end.getTime() - 24 * 60 * 60 * 1000);
  return [start, end];
}

async function showRunnerStats(
  startDate?: string,
  endDate?: string
): Promise<void> {
  const [start, end] = dateRange(startDate, endDate);
  await database.connect();

  console.log(
    `\nJobs by runner, finished ${start.toISOString()} to ${end.toISOString()}`
  );
  console.log('='.repeat(80));
  console.log(
    `${'runner'.padEnd(30)} ${'state'.padEnd(12)} ${'jobs'.padStart(8)} ${'detailed'.padStart(9)}`
  );
  for (const row of await database.getRunnerSummary(start, end)) {
    console.log(
      `${String(row.runner).padEnd(30)} ${row.state.padEnd(12)} ${String(row.jobs).padStart(8)} ${String(row.detailed).padStart(9)}`
    );
  }

  await database.disconnect();
}

async function showEmptyOutputs(
  startDate?: string,
  endDate?: string
): Promise<void> {
  const [start, end] = dateRange(startDate, endDate);
  await database.connect();

  console.log(
    `\nTool outputs that were 0 bytes in an ok job, finished ${start.toISOString()} to ${end.toISOString()}`
  );
  console.log('='.repeat(80));
  const rows = await database.getEmptyOutputSummary(start, end);
  if (rows.length === 0) {
    console.log('None among the jobs whose outputs were sized.');
  }
  let previous = '';
  for (const row of rows) {
    const output = `${row.toolId}  ${row.output}`;
    if (output !== previous) {
      console.log(output);
      previous = output;
    }
    console.log(
      `   ${row.runner}: empty in ${row.emptyJobs} of ${row.sizedJobs} sized jobs`
    );
  }

  await database.disconnect();
}

function age(since: Date, now: Date): string {
  const hours = (now.getTime() - since.getTime()) / (60 * 60 * 1000);
  return hours < 48 ? `${hours.toFixed(1)} h` : `${(hours / 24).toFixed(1)} d`;
}

interface QueueTotal {
  state: string;
  runner: string | null;
  jobs: number;
  stale: number;
  oldest: Date;
  unsubmitted: number | null;
  oldestUnsubmitted: Date | null;
}

function totalsByStateAndRunner(groups: QueueGroup[]): Map<string, QueueTotal> {
  const totals = new Map<string, QueueTotal>();
  for (const group of groups) {
    const key = `${group.state}\t${group.runner}`;
    const total = totals.get(key);
    if (!total) {
      totals.set(key, {
        state: group.state,
        runner: group.runner,
        jobs: group.jobs,
        stale: group.staleJobs,
        oldest: group.oldestUpdateTime,
        unsubmitted: group.unsubmittedJobs,
        oldestUnsubmitted: group.oldestUnsubmittedTime,
      });
      continue;
    }
    total.jobs += group.jobs;
    total.stale += group.staleJobs;
    if (group.oldestUpdateTime < total.oldest) {
      total.oldest = group.oldestUpdateTime;
    }
    if (group.unsubmittedJobs !== null) {
      total.unsubmitted = (total.unsubmitted ?? 0) + group.unsubmittedJobs;
    }
    if (
      group.oldestUnsubmittedTime &&
      (!total.oldestUnsubmitted ||
        group.oldestUnsubmittedTime < total.oldestUnsubmitted)
    ) {
      total.oldestUnsubmitted = group.oldestUnsubmittedTime;
    }
  }
  return totals;
}

async function showQueue(compareHours = '24'): Promise<void> {
  await database.connect();

  // The cursor, not the newest rows: a snapshot that found no unfinished
  // jobs stores none.
  const takenAt = await database.getLastProcessedTime(QUEUE_CURSOR);
  if (!takenAt) {
    console.log('No queue snapshot yet.');
    await database.disconnect();
    return;
  }
  const groups = await database.getQueueGroups(takenAt);
  const earlierAt = await database.getQueueSnapshotTime(
    new Date(takenAt.getTime() - Number(compareHours) * 60 * 60 * 1000)
  );
  const earlier = totalsByStateAndRunner(
    earlierAt ? await database.getQueueGroups(earlierAt) : []
  );

  console.log(
    `\nUnfinished jobs at ${takenAt.toISOString()}` +
      (earlierAt ? `, against ${earlierAt.toISOString()}` : '')
  );
  console.log('='.repeat(80));
  console.log(
    `${'state'.padEnd(10)} ${'runner'.padEnd(24)} ${'jobs'.padStart(7)} ${'before'.padStart(7)} ${'stale'.padStart(7)} ${'oldest in state'.padStart(16)} ${'unsubmitted'.padStart(12)} ${'oldest'.padStart(8)}`
  );
  const rows = Array.from(totalsByStateAndRunner(groups).entries()).sort(
    ([, a], [, b]) => a.state.localeCompare(b.state) || b.jobs - a.jobs
  );
  for (const [key, row] of rows) {
    const before = earlier.get(key)?.jobs ?? 0;
    console.log(
      `${row.state.padEnd(10)} ${String(row.runner).padEnd(24)} ${String(row.jobs).padStart(7)} ${String(before).padStart(7)} ${String(row.stale).padStart(7)} ${age(row.oldest, takenAt).padStart(16)} ${String(row.unsubmitted ?? '-').padStart(12)} ${(row.oldestUnsubmitted ? age(row.oldestUnsubmitted, takenAt) : '').padStart(8)}`
    );
  }

  // Dispatched to a runner but never handed over to it: stuck in Galaxy, as
  // on 11-27 when Celery starvation blocked Pulsar submission.
  const unsubmitted = groups
    .filter((group) => group.oldestUnsubmittedTime !== null)
    .sort(
      (a, b) =>
        a.oldestUnsubmittedTime!.getTime() - b.oldestUnsubmittedTime!.getTime()
    )
    .slice(0, 20);
  if (unsubmitted.length > 0) {
    console.log('\nDispatched to a runner but not submitted, oldest first');
  }
  for (const group of unsubmitted) {
    console.log(`${group.toolId}`);
    console.log(
      `   ${group.state} on ${group.runner}: ${group.unsubmittedJobs} of ${group.jobs} jobs, oldest ${age(group.oldestUnsubmittedTime!, takenAt)} in state`
    );
  }

  const stale = groups
    .filter((group) => group.staleJobs > 0)
    .sort((a, b) => b.staleJobs - a.staleJobs)
    .slice(0, 20);
  console.log(
    `\nTools with jobs in their state for over ${config.queue.staleHours} h, most first`
  );
  if (stale.length === 0) {
    console.log('None.');
  }
  for (const group of stale) {
    console.log(`${group.toolId}`);
    console.log(
      `   ${group.state} ${group.runner ? `on ${group.runner}` : '(not yet dispatched)'}: ${group.staleJobs} of ${group.jobs} jobs, ${group.histories} histories, oldest ${age(group.oldestUpdateTime, takenAt)} in state (created ${age(group.oldestCreateTime, takenAt)} ago), job ${group.oldestJobId}`
    );
  }

  await database.disconnect();
}

async function refetchErrors(runner: string, since?: string): Promise<void> {
  const from = since
    ? new Date(since)
    : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  await database.connect();
  console.log(
    `Fetching details again for failed jobs on ${runner} since ${from.toISOString()} stored without tool_stderr`
  );
  const result = await jobFetcher.refetchErrors(runner, from, (done, total) => {
    if (done === 1 || done % 20 === 0 || done === total) {
      console.log(`  ${done}/${total}`);
    }
  });
  console.log(
    `Refetched ${result.detailsFetched}, failed ${result.errors.length}`
  );
  for (const { jobId, error } of result.errors) {
    console.log(`  ${jobId}: ${error}`);
  }
  await database.disconnect();
}

function parseSections(value: string): string[] {
  const list = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = list.filter(
    (s) => !(SECTIONS as readonly string[]).includes(s)
  );
  if (unknown.length > 0) {
    throw new Error(
      `Unknown section(s) ${unknown.join(', ')}; use ${SECTIONS.join(', ')}`
    );
  }
  return list;
}

// events [list] | add <time> <label> [sections] | sections <id> [sections]
// | import <checkout> [since] [paths] | remove <id>
async function manageEvents(args: string[]): Promise<void> {
  const [action = 'list', ...rest] = args;
  await database.connect();
  try {
    if (action === 'import') {
      const [dir, sinceArg, pathsArg] = rest;
      if (!dir) {
        throw new Error('Usage: events import <checkout> [since] [paths]');
      }
      const since = sinceArg
        ? new Date(sinceArg)
        : new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      if (Number.isNaN(since.getTime())) {
        throw new Error(`Not a date: ${sinceArg}`);
      }
      const paths = pathsArg
        ? pathsArg.split(',').map((p) => p.trim()).filter(Boolean)
        : defaultPaths(dir);
      if (!paths || paths.length === 0) {
        throw new Error(
          `No default paths for ${dir}; pass them, e.g. env/main/,env/common/`
        );
      }
      const deploys = readDeploys(dir, { since, paths });
      const added = await database.upsertImportedEvents(
        deploys.map(({ source, time, label, url }) => ({
          source,
          time,
          label,
          url,
        }))
      );
      console.log(
        `${deploys.length} deploys since ${since.toISOString()} touching ${paths.join(', ')}: ${added} new`
      );
    } else if (action === 'sections') {
      const id = Number(rest[0]);
      if (!(await database.setDashboardEventSections(id, parseSections(rest[1] ?? '')))) {
        throw new Error(`No event ${rest[0]}`);
      }
      console.log(`Event ${id} now starts: ${rest[1] || 'no section'}`);
    } else if (action === 'add') {
      const [when, label, sections = ''] = rest;
      const time = new Date(when ?? '');
      if (!label || Number.isNaN(time.getTime())) {
        throw new Error(
          'Usage: events add <time, e.g. 2026-12-01T10:00Z> <label> [sections]'
        );
      }
      const id = await database.addDashboardEvent(
        time,
        label,
        parseSections(sections)
      );
      console.log(`Added event ${id} at ${time.toISOString()}`);
    } else if (action === 'remove') {
      const id = Number(rest[0]);
      if (!(await database.removeDashboardEvent(id))) {
        throw new Error(`No event ${rest[0]}`);
      }
      console.log(`Removed event ${id}`);
    } else if (action === 'list') {
      const prisma = createPrismaClient();
      try {
        for (const event of await listDashboardEvents(prisma)) {
          const sections = event.sections.join(',') || '-';
          console.log(
            `${String(event.id).padStart(4)}  ${new Date(event.time).toISOString()}  ${sections.padEnd(20)}  ${event.label}`
          );
        }
      } finally {
        await prisma.$disconnect();
      }
    } else {
      throw new Error('Usage: events [list|add|sections|import|remove]');
    }
  } finally {
    await database.disconnect();
  }
}

// Recomputes every error's cause and signature; no Galaxy requests.
async function reclassify(): Promise<void> {
  const prisma = createPrismaClient();
  try {
    const counts = await reclassifyErrors(prisma, (done) => {
      if (done % 10000 === 0) {
        console.log(`  ${done} errors`);
      }
    });
    for (const [cause, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
      console.log(`${cause.padEnd(16)} ${n}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

// classify-errors [limit] [since] [--dry-run]: Claude's call on the most
// frequent error signatures the rules leave unknown.
async function classifyErrors(args: string[]): Promise<void> {
  const dryRun = args.includes('--dry-run');
  const [limitArg, sinceArg] = args.filter((a) => a !== '--dry-run');
  const limit = Number(limitArg ?? 30);
  const since = sinceArg
    ? new Date(sinceArg)
    : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  if (!Number.isInteger(limit) || limit < 1 || Number.isNaN(since.getTime())) {
    throw new Error('Usage: classify-errors [limit] [since] [--dry-run]');
  }
  // Claude Code's default model unless CLASSIFY_MODEL names one.
  const model = process.env.CLASSIFY_MODEL || undefined;
  const batchSize = parseInt(process.env.CLASSIFY_BATCH_SIZE || '15', 10);
  const prisma = createPrismaClient();
  try {
    const clusters = await unclassifiedClusters(prisma, since, limit);
    const jobs = clusters.reduce((sum, c) => sum + c.jobs, 0);
    console.log(
      `${clusters.length} unclassified signatures since ${since.toISOString()}, covering ${jobs} failed jobs`
    );
    if (dryRun) {
      for (const c of clusters) {
        console.log(`${String(c.jobs).padStart(6)}  ${c.toolId.split('/').slice(-1)[0]}  ${c.keyLine}`);
      }
      const chars = JSON.stringify(clusters).length;
      console.log(
        `Would run claude -p ${Math.ceil(clusters.length / batchSize)} times${model ? ` with ${model}` : ''}, about ${Math.round(chars / 4 / 1000)}k input tokens`
      );
      return;
    }
    const result = await classifyClusters(clusters, { model, batchSize });
    await storeVerdicts(prisma, clusters, result.verdicts, model ?? 'claude -p');
    const counts: Record<string, number> = {};
    for (const v of result.verdicts) {
      counts[v.cause] = (counts[v.cause] ?? 0) + 1;
    }
    console.log(
      `${result.verdicts.length} verdicts from ${result.requests} claude -p runs (${result.failures} failed): ` +
        Object.entries(counts).map(([c, n]) => `${c} ${n}`).join(', ')
    );
    console.log(
      `Tokens: ${result.inputTokens} input (+${result.cachedInputTokens} from cache), ${result.outputTokens} output; $${result.costUsd.toFixed(2)} as Claude Code reports it`
    );
  } finally {
    await prisma.$disconnect();
  }
}

// Serves the diagnostic dashboard until stopped. Only reads the database.
function serveDashboard(): void {
  const prisma = createPrismaClient();
  const server = createDashboardServer(prisma, {
    galaxyUrl: config.galaxy.url,
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      server.close();
      prisma.$disconnect().finally(() => process.exit(0));
    });
  }
  server.listen(config.dashboard.port, config.dashboard.host, () => {
    console.log(
      `Dashboard on http://${config.dashboard.host}:${config.dashboard.port}/`
    );
  });
}

function showUsage(): void {
  console.log(`
Galaxy Job Tracking System

Usage:
  npm run dev <command> [options]

Commands:
  start                           Start the continuous job tracking service
  run-once                        Run job fetching and aggregation once
  backfill <start> <end>         Backfill data for date range (YYYY-MM-DD format)
  stats [start] [end]            Show job statistics for date range
  top-errors [start] [end]       Show top failing tools
  handlers [start] [end]         Show handler performance statistics
  destinations [start] [end]     Show destination performance statistics
  runners [start] [end]          Jobs per runner and state, and how many got details
  empty-outputs [start] [end]    ok jobs with a 0-byte output (B2), per runner and tool
  queue [hours]                  Unfinished jobs per state and runner in the latest
                                 snapshot, against the one [hours] (default 24) earlier
  refetch-errors <runner> [since]  Fetch details again for failed jobs on <runner>
                                 stored without tool_stderr (default: last 30 days);
                                 3 Galaxy requests per job
  events [list]                  Dashboard events (marked on charts, section cutoffs)
  events add <time> <label> [sections]
                                 e.g. events add 2026-12-02T10:00Z "anvil exit codes
                                 fixed" suspect; sections: queue,outcomes,suspect,
                                 stuck,trends start there by default
  events sections <id> [sections]  Set (or clear) the sections an event starts
  events import <checkout> [since] [paths]
                                 Add the deploys from a playbook clone's history
                                 (merged = deployed), default the last 90 days and,
                                 for usegalaxy-playbook and infrastructure-playbook,
                                 the paths that reach Main
  events remove <id>
  reclassify                     Recompute every error's cause (user, wrapper,
                                 infrastructure, resources, admin, unknown) and
                                 signature from the stored stderr; no Galaxy requests
  classify-errors [limit] [since] [--dry-run]
                                 Ask Claude about the [limit] (30) most frequent
                                 signatures the rules leave unknown since [since]
                                 (30 days) through claude -p; each is asked once.
                                 Sends redacted stderr excerpts to Claude.
                                 CLASSIFY_MODEL (default: Claude Code's),
                                 CLASSIFY_MAX_BUDGET_USD, CLAUDE_BIN
  dashboard                      Serve the diagnostic dashboard (read-only) on
                                 DASHBOARD_HOST:DASHBOARD_PORT (default 127.0.0.1:8090)

Examples:
  npm run dev start
  npm run dev run-once
  npm run dev backfill 2024-01-01 2024-01-02
  npm run dev stats 2024-01-01 2024-01-02
  npm run dev top-errors
  npm run dev handlers 2024-01-01
  npm run dev destinations

Environment Variables:
  GALAXY_URL                     Galaxy instance URL (required)
  GALAXY_API_KEY                 Galaxy admin API key
  GALAXY_API_KEY_FILE            File holding the key, instead of GALAXY_API_KEY
  DATABASE_URL                   SQLite URL, e.g. file:./galaxy-job-tracking.db
  POLL_INTERVAL_MINUTES         Job polling interval in minutes (default: 60)
  LOOKBACK_HOURS                How far back the first fetch goes (default: 1)
  FETCH_CHUNK_MINUTES           Cursor advances after each chunk (default: 60)
  DETAIL_RUNNER_PREFIXES        Comma-separated; also fetch details (and output
                                sizes) for ok jobs on these runners
  QUEUE_SNAPSHOT_MINUTES        Count unfinished jobs this often, after a poll
                                (default: 60; 0 turns it off)
  QUEUE_STATES                  States counted (default: new,queued,running)
  QUEUE_STALE_HOURS             In its state this long counts as stale (default: 24)
  QUEUE_LOOKBACK_DAYS           Ignore jobs not updated for longer (default: 365)
`);
}

if (require.main === module) {
  main().catch(console.error);
}

export { main };