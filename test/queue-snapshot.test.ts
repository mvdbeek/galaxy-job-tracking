import { testDbDir, setFetchHandler } from './fixtures/test-env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import {
  QUEUE_CURSOR,
  groupUnfinishedJobs,
  queueSnapshot,
} from '../src/services/queue-snapshot';
import { database } from '../src/services/database';
import type { GalaxyJob } from '../src/services/galaxy-client';
import { adminJob, fakeGalaxy } from './fixtures/fake-galaxy';

function job(
  id: number,
  updateTime: string,
  state: string,
  fields: Partial<GalaxyJob> = {}
): GalaxyJob {
  return {
    ...adminJob(id, updateTime, state),
    exit_code: null,
    create_time: '2026-11-08T06:47:03.000000',
    ...fields,
  };
}

// A backlog like the gtdbtk one on Main: queued since 11-08 on expanse,
// next to jobs that went running an hour ago and one no handler has
// dispatched yet. Times are naive UTC, as Galaxy returns them.
const backlog = [
  job(1, '2026-11-08T06:50:00', 'queued', {
    tool_id: 'gtdbtk',
    job_runner_name: 'expanse',
    history_id: 'h1',
  }),
  // Dispatched to expanse but never submitted: no external id, like the
  // jobs stuck on 11-27 while Celery starvation blocked Pulsar submission.
  job(2, '2026-11-20T12:00:00', 'queued', {
    tool_id: 'gtdbtk',
    job_runner_name: 'expanse',
    history_id: 'h1',
    external_id: null,
  }),
  job(3, '2026-11-28T08:30:00', 'queued', {
    tool_id: 'gtdbtk',
    job_runner_name: 'expanse',
    history_id: 'h2',
    create_time: '2026-11-28T08:29:00.000000',
  }),
  job(4, '2026-11-28T08:00:00', 'running', {
    tool_id: 'cat1',
    job_runner_name: 'jetstream2',
  }),
  job(5, '2026-11-28T08:59:00', 'new', {
    tool_id: 'cat1',
    job_runner_name: null,
    external_id: null,
  }),
];
const now = new Date('2026-11-28T09:00:00Z');

describe('groupUnfinishedJobs', () => {
  it('counts jobs per state, runner and tool, and those stale', () => {
    const groups = groupUnfinishedJobs(
      backlog,
      new Date('2026-11-27T09:00:00Z')
    );

    const queued = groups.find((g) => g.state === 'queued');
    assert.deepEqual(queued, {
      state: 'queued',
      runner: 'expanse',
      toolId: 'gtdbtk',
      jobs: 3,
      staleJobs: 2,
      histories: 2,
      oldestUpdateTime: new Date('2026-11-08T06:50:00Z'),
      oldestCreateTime: new Date('2026-11-08T06:47:03Z'),
      oldestJobId: backlog[0].id,
      unsubmittedJobs: 1,
      oldestUnsubmittedTime: new Date('2026-11-20T12:00:00Z'),
    });
    // A job no handler has dispatched yet has no external id either, but is
    // not unsubmitted.
    assert.deepEqual(
      groups
        .map((g) => [g.state, g.runner, g.jobs, g.staleJobs, g.unsubmittedJobs])
        .sort(),
      [
        ['new', null, 1, 0, 0],
        ['queued', 'expanse', 3, 2, 1],
        ['running', 'jetstream2', 1, 0, 0],
      ]
    );
  });
});

describe('QueueSnapshotService.takeSnapshot', () => {
  const galaxy = fakeGalaxy([
    ...backlog,
    // Finished, and paused (waiting on the user): neither is counted.
    job(6, '2026-11-28T08:40:00', 'ok', { exit_code: 0 }),
    job(7, '2026-11-01T00:00:00', 'paused'),
  ]);

  before(async () => {
    execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
      env: process.env,
      stdio: 'ignore',
    });
    await database.connect();
    setFetchHandler(galaxy.fetch);
  });

  after(async () => {
    await database.disconnect();
    rmSync(testDbDir, { recursive: true, force: true });
  });

  it('stores the unfinished jobs and moves the cursor', async () => {
    assert.equal(await queueSnapshot.isDue(now), true);

    const result = await queueSnapshot.takeSnapshot(now);

    assert.deepEqual(result, { jobs: 5, groups: 3 });
    assert.deepEqual(
      galaxy.requests.map((url) => url.searchParams.getAll('state')),
      [['new', 'queued', 'running']]
    );
    assert.deepEqual(await database.getLastProcessedTime(QUEUE_CURSOR), now);
    const stored = await database.getQueueGroups(now);
    assert.equal(stored.length, 3);
    const expanse = stored.find((g) => g.runner === 'expanse');
    assert.equal(expanse?.oldestJobId, backlog[0].id);
    assert.equal(expanse?.unsubmittedJobs, 1);
    assert.deepEqual(
      expanse?.oldestUnsubmittedTime,
      new Date('2026-11-20T12:00:00Z')
    );
    // Polls every 10 min: the next poll ends either just short of the hour,
    // which takes the snapshot, or one poll earlier, which does not.
    assert.equal(
      await queueSnapshot.isDue(new Date('2026-11-28T09:59:49Z')),
      true
    );
    assert.equal(
      await queueSnapshot.isDue(new Date('2026-11-28T09:50:00Z')),
      false
    );
  });

  it('records a snapshot that found nothing unfinished', async () => {
    galaxy.jobs = [];
    const later = new Date('2026-11-28T10:00:00Z');

    assert.deepEqual(await queueSnapshot.takeSnapshot(later), {
      jobs: 0,
      groups: 0,
    });

    assert.deepEqual(await database.getLastProcessedTime(QUEUE_CURSOR), later);
    assert.deepEqual(await database.getQueueGroups(later), []);
    // The last snapshot with rows is still the earlier one.
    assert.deepEqual(await database.getQueueSnapshotTime(later), now);
  });
});
