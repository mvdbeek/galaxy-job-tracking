import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectJobsInWindow,
  planWindows,
  type TimeWindow,
} from '../src/services/job-windows';

const MINUTE = 60 * 1000;
const options = {
  settleLagMs: 2 * MINUTE,
  overlapMs: 5 * MINUTE,
  chunkMs: 60 * MINUTE,
  initialLookbackMs: 60 * MINUTE,
};

describe('planWindows', () => {
  it('starts one overlap before the cursor and stops short of now', () => {
    const windows = planWindows(
      new Date('2026-11-21T10:00:00Z'),
      new Date('2026-11-21T12:30:00Z'),
      options
    );

    assert.deepEqual(
      windows.map((w) => [w.start.toISOString(), w.end.toISOString()]),
      [
        ['2026-11-21T09:55:00.000Z', '2026-11-21T10:55:00.000Z'],
        ['2026-11-21T10:55:00.000Z', '2026-11-21T11:55:00.000Z'],
        ['2026-11-21T11:55:00.000Z', '2026-11-21T12:28:00.000Z'],
      ]
    );
  });

  it('looks back from now when there is no cursor', () => {
    const windows = planWindows(
      null,
      new Date('2026-11-21T12:00:00Z'),
      options
    );

    assert.deepEqual(
      windows.map((w) => [w.start.toISOString(), w.end.toISOString()]),
      [['2026-11-21T10:58:00.000Z', '2026-11-21T11:58:00.000Z']]
    );
  });

  it('plans nothing while the cursor is inside the settle lag', () => {
    const windows = planWindows(
      new Date('2026-11-21T12:00:00Z'),
      new Date('2026-11-21T12:01:00Z'),
      { ...options, overlapMs: 0 }
    );
    assert.deepEqual(windows, []);
  });
});

interface Job {
  id: string;
  t: number;
}

// /api/jobs semantics over plain numbers: inclusive bounds, newest first.
function pageOf(
  jobs: Job[],
  w: TimeWindow,
  limit: number,
  offset: number
): Job[] {
  return jobs
    .filter((job) => job.t >= w.start.getTime() && job.t <= w.end.getTime())
    .sort((a, b) => b.t - a.t)
    .slice(offset, offset + limit);
}

describe('collectJobsInWindow', () => {
  it('does not skip jobs when one is updated out of the window while paging', async () => {
    const jobs: Job[] = Array.from({ length: 1000 }, (_, i) => ({
      id: `job${i}`,
      t: i * 1000,
    }));
    const window = { start: new Date(0), end: new Date(999 * 1000) };
    let calls = 0;

    const found = await collectJobsInWindow(
      async (w, limit, offset) => {
        const page = pageOf(jobs, w, limit, offset);
        // After the first request, the newest job is touched again and its
        // update_time moves past the window. Offset paging would now skip
        // the job at the page boundary.
        if (++calls === 1) {
          jobs[999].t = 5_000_000;
        }
        return page;
      },
      window,
      { pageSize: 100, minSplitMs: 1000 }
    );

    const ids = new Set(found.map((job) => job.id));
    for (let i = 0; i < 999; i++) {
      assert.ok(ids.has(`job${i}`), `job${i} missing`);
    }
  });

  it('makes a single request when the first page is short', async () => {
    let calls = 0;
    const found = await collectJobsInWindow(
      async (w, limit, offset) => {
        calls++;
        return pageOf([{ id: 'a', t: 10 }], w, limit, offset);
      },
      { start: new Date(0), end: new Date(100) },
      { pageSize: 100, minSplitMs: 1000 }
    );
    assert.equal(found.length, 1);
    assert.equal(calls, 1);
  });
});
