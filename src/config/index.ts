import dotenv from 'dotenv';
import { readFileSync } from 'node:fs';

dotenv.config();

// A key file keeps the key out of the environment, the shell history and .env.
function readApiKey(): string {
  const file = process.env.GALAXY_API_KEY_FILE;
  return file
    ? readFileSync(file, 'utf8').trim()
    : process.env.GALAXY_API_KEY || '';
}

function readList(value: string | undefined): string[] {
  return (value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export const config = {
  galaxy: {
    url: process.env.GALAXY_URL || 'https://usegalaxy.org',
    apiKey: readApiKey(),
    minRequestIntervalMs: parseInt(
      process.env.GALAXY_MIN_REQUEST_INTERVAL_MS || '100',
      10
    ),
    requestTimeoutMs: parseInt(
      process.env.GALAXY_REQUEST_TIMEOUT_MS || '60000',
      10
    ),
  },
  database: {
    // Must match the provider in prisma/schema.prisma.
    url: process.env.DATABASE_URL || 'file:./galaxy-job-tracking.db',
  },
  app: {
    nodeEnv: process.env.NODE_ENV || 'development',
    logLevel: process.env.LOG_LEVEL || 'info',
  },
  polling: {
    intervalMinutes: parseInt(process.env.POLL_INTERVAL_MINUTES || '60', 10),
    // Only used for the first run, before there is a cursor.
    lookbackHours: parseInt(process.env.LOOKBACK_HOURS || '1', 10),
    chunkMinutes: parseInt(process.env.FETCH_CHUNK_MINUTES || '60', 10),
    settleLagMinutes: parseInt(process.env.FETCH_SETTLE_LAG_MINUTES || '2', 10),
    overlapMinutes: parseInt(process.env.FETCH_OVERLAP_MINUTES || '5', 10),
    pageSize: parseInt(process.env.FETCH_PAGE_SIZE || '500', 10),
  },
  details: {
    // Error jobs always get details. ok jobs whose runner starts with one of
    // these do too, e.g. cyclone_pulsar during the rollout.
    runnerPrefixes: readList(process.env.DETAIL_RUNNER_PREFIXES),
    // Outputs sized per ok job, one request each.
    maxOutputs: parseInt(process.env.DETAIL_MAX_OUTPUTS || '20', 10),
    // When one of their outputs is empty, the outputs of up to this many
    // recent ok jobs of the same tool on other runners are sized to compare.
    compareJobs: parseInt(process.env.EMPTY_OUTPUT_COMPARE_JOBS || '20', 10),
  },
  queue: {
    // Unfinished jobs are counted after the first poll this long after the
    // last count; 0 turns it off.
    snapshotMinutes: parseInt(process.env.QUEUE_SNAPSHOT_MINUTES || '60', 10),
    // paused (waiting on the user) and waiting are left out by default: they
    // pile up on purpose and say nothing about a destination.
    states: readList(process.env.QUEUE_STATES || 'new,queued,running'),
    // A job this long in its state counts as stale.
    staleHours: parseInt(process.env.QUEUE_STALE_HOURS || '24', 10),
    // Unfinished jobs last updated before this are not looked for.
    lookbackDays: parseInt(process.env.QUEUE_LOOKBACK_DAYS || '365', 10),
  },
  dashboard: {
    // Loopback by default: the dashboard has no login. Put it behind
    // Tailscale (tailscale serve) or a proxy to reach it from elsewhere.
    host: process.env.DASHBOARD_HOST || '127.0.0.1',
    port: parseInt(process.env.DASHBOARD_PORT || '8090', 10),
  },
};

// The dashboard only reads the database, so it needs no Galaxy key.
export function validateDashboardConfig(): void {
  if (!config.database.url) {
    throw new Error('Missing required configuration: DATABASE_URL');
  }
}

export function validateConfig(): void {
  const requiredFields = [
    { field: config.galaxy.url, name: 'GALAXY_URL' },
    {
      field: config.galaxy.apiKey,
      name: 'GALAXY_API_KEY or GALAXY_API_KEY_FILE',
    },
    { field: config.database.url, name: 'DATABASE_URL' },
  ];

  const missingFields = requiredFields.filter(({ field }) => !field);

  if (missingFields.length > 0) {
    const missing = missingFields.map(({ name }) => name).join(', ');
    throw new Error(`Missing required configuration: ${missing}`);
  }

  try {
    new URL(config.galaxy.url);
  } catch {
    throw new Error('Invalid GALAXY_URL format');
  }
}
