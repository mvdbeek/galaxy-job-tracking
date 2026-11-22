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

describe('GalaxyApiClient back-off', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function refusing(
    statuses: number[],
    galaxy = fakeGalaxy([adminJob(1, '2026-11-21T10:30:00')])
  ): { sentAt: number[] } {
    const log = { sentAt: [] as number[] };
    globalThis.fetch = async (input, init): Promise<Response> => {
      log.sentAt.push(Date.now());
      const status = statuses.shift();
      if (status) {
        return new Response('{"err_msg":"slow down"}', {
          status,
          headers: { 'Retry-After': '0' },
        });
      }
      return galaxy.fetch(input, init);
    };
    return log;
  }

  it('waits and retries after a 429 or a 503', async () => {
    const log = refusing([429, 503]);
    const client = new GalaxyApiClient({
      minRequestIntervalMs: 0,
      backoffMs: 10,
    });

    const jobs = await client.getJobs({ state: ['ok'] });

    assert.equal(jobs.length, 1);
    assert.equal(log.sentAt.length, 3);
    // 10 ms, then 20 ms
    assert.ok(log.sentAt[2] - log.sentAt[0] >= 25);
  });

  it('spaces later requests further apart after a 429', async () => {
    const log = refusing([429]);
    const client = new GalaxyApiClient({
      minRequestIntervalMs: 0,
      backoffMs: 50,
    });

    await client.getJobs({ state: ['ok'] });
    await client.getJobs({ state: ['ok'] });

    assert.equal(log.sentAt.length, 3);
    assert.ok(log.sentAt[2] - log.sentAt[1] >= 40);
  });

  it('gives up after maxRetries', async () => {
    const log = refusing([503, 503, 503, 503]);
    const client = new GalaxyApiClient({
      minRequestIntervalMs: 0,
      backoffMs: 1,
      maxRetries: 2,
    });

    await assert.rejects(client.getJobs({ state: ['ok'] }), /503|slow down/);
    assert.equal(log.sentAt.length, 3);
  });

  // Failures that never produce a response: a reset connection, and a
  // request that hangs until the client's timeout aborts it.
  function failing(
    failures: Array<'reset' | 'hang'>,
    galaxy = fakeGalaxy([adminJob(1, '2026-11-21T10:30:00')])
  ): { sentAt: number[] } {
    const log = { sentAt: [] as number[] };
    globalThis.fetch = async (input, init): Promise<Response> => {
      log.sentAt.push(Date.now());
      const failure = failures.shift();
      if (failure === 'reset') {
        throw new TypeError('fetch failed');
      }
      if (failure === 'hang') {
        const signal = init?.signal ?? (input as Request).signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason));
        });
      }
      return galaxy.fetch(input, init);
    };
    return log;
  }

  it('retries after a reset connection', async () => {
    const log = failing(['reset']);
    const client = new GalaxyApiClient({
      minRequestIntervalMs: 0,
      backoffMs: 1,
    });

    const jobs = await client.getJobs({ state: ['ok'] });

    assert.equal(jobs.length, 1);
    assert.equal(log.sentAt.length, 2);
  });

  it('times out a hanging request and retries it', async () => {
    const log = failing(['hang']);
    const client = new GalaxyApiClient({
      minRequestIntervalMs: 0,
      backoffMs: 1,
      requestTimeoutMs: 50,
    });

    const jobs = await client.getJobs({ state: ['ok'] });

    assert.equal(jobs.length, 1);
    assert.equal(log.sentAt.length, 2);
    assert.ok(log.sentAt[1] - log.sentAt[0] >= 45);
  });

  it('gives up on a request that keeps hanging', async () => {
    const log = failing(['hang', 'hang', 'hang']);
    const client = new GalaxyApiClient({
      minRequestIntervalMs: 0,
      backoffMs: 1,
      maxRetries: 1,
      requestTimeoutMs: 20,
    });

    await assert.rejects(client.getJobs({ state: ['ok'] }), {
      name: 'TimeoutError',
    });
    assert.equal(log.sentAt.length, 2);
  });
});
