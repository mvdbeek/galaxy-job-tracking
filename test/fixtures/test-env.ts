import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Imported before anything under src/, whose config and singletons read the
// environment and globalThis.fetch at import time.

export const testDbDir = mkdtempSync(join(tmpdir(), 'galaxy-job-tracking-'));

Object.assign(process.env, {
  DATABASE_URL: `file:${join(testDbDir, 'test.db')}`,
  GALAXY_URL: 'https://galaxy.example.org',
  GALAXY_API_KEY: 'not-a-real-key',
  GALAXY_MIN_REQUEST_INTERVAL_MS: '0',
  POLL_INTERVAL_MINUTES: '10',
  LOOKBACK_HOURS: '2',
  FETCH_CHUNK_MINUTES: '60',
  FETCH_SETTLE_LAG_MINUTES: '2',
  FETCH_OVERLAP_MINUTES: '5',
  FETCH_PAGE_SIZE: '500',
  DETAIL_RUNNER_PREFIXES: 'cyclone_pulsar',
  DETAIL_MAX_OUTPUTS: '2',
});

let handler: typeof fetch = async () => new Response('{}', { status: 500 });

export function setFetchHandler(next: typeof fetch): void {
  handler = next;
}

globalThis.fetch = (input, init): Promise<Response> => handler(input, init);
