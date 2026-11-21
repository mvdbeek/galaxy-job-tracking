import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GalaxyApiClient } from '../src/services/galaxy-client';
import { adminJob, fakeGalaxy } from './fixtures/fake-galaxy';

const realFetch = globalThis.fetch;

function jobsBetween(
  firstId: number,
  count: number,
  start: string,
  spanMs: number
): ReturnType<typeof adminJob>[] {
  const t0 = new Date(`${start}Z`).getTime();
  return Array.from({ length: count }, (_, i) => {
    const t = new Date(t0 + Math.floor((i * spanMs) / count));
    // Galaxy keeps microseconds; add some so they are not all on ms bounds.
    const micros = String((i * 37) % 1000).padStart(3, '0');
    return adminJob(firstId + i, `${t.toISOString().slice(0, 23)}${micros}`);
  });
}

describe('GalaxyApiClient.getTerminalJobsForTimeRange', () => {
  beforeEach(() => {
    globalThis.fetch = realFetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('returns every job in a window holding more than one page', async () => {
    const inWindow = jobsBetween(
      1,
      2500,
      '2026-11-21T10:00:00',
      60 * 60 * 1000
    );
    const galaxy = fakeGalaxy([
      ...inWindow,
      adminJob(90001, '2026-11-21T09:59:59.999999'),
      adminJob(90002, '2026-11-21T11:00:00.000001'),
      adminJob(90003, '2026-11-21T10:30:00.000000', 'running'),
    ]);
    // openapi-fetch picks up globalThis.fetch when the client is created.
    globalThis.fetch = galaxy.fetch;
    const client = new GalaxyApiClient();

    const jobs = await client.getTerminalJobsForTimeRange(
      new Date('2026-11-21T10:00:00Z'),
      new Date('2026-11-21T11:00:00Z')
    );

    assert.equal(jobs.length, 2500);
    assert.deepEqual(
      new Set(jobs.map((job) => job.id)),
      new Set(inWindow.map((job) => job.id))
    );
  });

  it('pages by offset when more than a page share one update_time', async () => {
    const burst = Array.from({ length: 1200 }, (_, i) =>
      adminJob(1 + i, '2026-11-21T10:15:00.250000', 'error')
    );
    const galaxy = fakeGalaxy(burst);
    globalThis.fetch = galaxy.fetch;
    const client = new GalaxyApiClient();

    const jobs = await client.getTerminalJobsForTimeRange(
      new Date('2026-11-21T10:00:00Z'),
      new Date('2026-11-21T11:00:00Z')
    );

    assert.equal(jobs.length, 1200);
  });
});
