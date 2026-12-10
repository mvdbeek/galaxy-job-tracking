import { testDbDir } from './fixtures/test-env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { get as httpGet, type Server } from 'node:http';
import { PrismaClient } from '@prisma/client';
import { database, type QueueGroup } from '../src/services/database';
import { createDashboardServer } from '../src/dashboard/server';
import type { GalaxyJob } from '../src/services/galaxy-client';
import { adminJob } from './fixtures/fake-galaxy';

const now = Date.parse('2026-12-01T09:00:00Z');

function job(
  id: number,
  updateTime: string,
  state: string,
  fields: Partial<GalaxyJob> = {}
): GalaxyJob {
  return { ...adminJob(id, updateTime, state), ...fields };
}

// The last day on Main in miniature: anvil records ok jobs without an exit
// code, a TPV fail rule fails jobs before they get a runner, and slurm runs
// normally.
const jobs = [
  job(1, '2026-12-01T07:10:00', 'ok', {
    job_runner_name: 'anvil',
    exit_code: null,
  }),
  job(2, '2026-12-01T07:20:00', 'ok', {
    job_runner_name: 'anvil',
    exit_code: 0,
  }),
  job(3, '2026-12-01T07:30:00', 'ok', { job_runner_name: 'slurm' }),
  job(4, '2026-12-01T08:10:00', 'error', {
    job_runner_name: 'slurm',
    tool_id: 'iqtree',
  }),
  job(5, '2026-12-01T08:20:00', 'error', {
    job_runner_name: 'slurm',
    tool_id: 'iqtree',
  }),
  job(6, '2026-12-01T08:30:00', 'error', {
    job_runner_name: null,
    external_id: null,
    tool_id: 'gtdbtk',
  }),
  // Outside a 24 h range.
  job(7, '2026-11-29T08:00:00', 'error', { job_runner_name: 'slurm' }),
];

function group(
  state: string,
  runner: string | null,
  toolId: string,
  jobs: number,
  oldest: string,
  fields: Partial<QueueGroup> = {}
): QueueGroup {
  return {
    state,
    runner,
    toolId,
    jobs,
    staleJobs: 0,
    histories: 1,
    oldestUpdateTime: new Date(oldest),
    oldestCreateTime: new Date(oldest),
    oldestJobId: `${toolId}-${state}`,
    unsubmittedJobs: 0,
    oldestUnsubmittedTime: null,
    ...fields,
  };
}

describe('dashboard server', () => {
  const prisma = new PrismaClient();
  let server: Server;
  let base: string;

  // node:http, not fetch: test-env replaces globalThis.fetch with the fake
  // Galaxy.
  function get(path: string): Promise<{ status: number; body: unknown }> {
    return new Promise((resolve, reject) => {
      httpGet(`${base}${path}`, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => {
          const type = res.headers['content-type'] ?? '';
          resolve({
            status: res.statusCode ?? 0,
            body: type.startsWith('application/json') ? JSON.parse(text) : text,
          });
        });
      }).on('error', reject);
    });
  }

  before(async () => {
    execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
      env: process.env,
      stdio: 'ignore',
    });
    await database.connect();
    await database.upsertJobs(jobs);
    await prisma.jobError.create({
      data: {
        jobId: jobs[4].id,
        errorType: 'exit_code_2',
        errorMessage: 'IQ-TREE failed',
      },
    });
    await prisma.jobError.create({
      data: { jobId: jobs[5].id, errorType: 'not_dispatched' },
    });
    // Anvil keeps two jobs queued since 02:00 with nothing running; slurm
    // has one job running for five days.
    await database.storeQueueSnapshot(
      new Date('2026-12-01T08:00:00Z'),
      [
        group('queued', 'anvil', 'salmon', 2, '2026-12-01T02:00:00Z'),
        group('running', 'slurm', 'cutadapt', 1, '2026-11-26T08:00:00Z'),
      ],
      'queue-snapshot'
    );
    await database.storeQueueSnapshot(
      new Date('2026-12-01T09:00:00Z'),
      [
        group('queued', 'anvil', 'salmon', 2, '2026-12-01T02:00:00Z', {
          unsubmittedJobs: 1,
        }),
        group('running', 'slurm', 'cutadapt', 1, '2026-11-26T08:00:00Z'),
        group('queued', 'slurm', 'cat1', 3, '2026-12-01T08:55:00Z'),
        group('new', null, 'prokka', 4000, '2026-04-01T00:00:00Z'),
      ],
      'queue-snapshot'
    );
    server = createDashboardServer(prisma, {
      galaxyUrl: 'https://galaxy.example.org',
      now: () => now,
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await prisma.$disconnect();
    await database.disconnect();
    rmSync(testDbDir, { recursive: true, force: true });
  });

  it('serves the client and Chart.js', async () => {
    const page = await get('/');
    assert.equal(page.status, 200);
    assert.match(String(page.body), /<script src="app.js">/);
    assert.equal((await get('/chart.umd.js')).status, 200);
    assert.equal((await get('/app.js')).status, 200);
    assert.equal((await get('/../package.json')).status, 404);
    assert.equal((await get('/api/unknown')).status, 404);
  });

  it('reports queue health per runner and snapshot', async () => {
    const { body } = (await get('/api/queue?hours=24')) as {
      body: { points: Array<Record<string, unknown>>; undispatched: unknown[] };
    };
    const latest = body.points.filter(
      (p) => p.takenAt === Date.parse('2026-12-01T09:00:00Z')
    );
    assert.deepEqual(latest, [
      {
        takenAt: Date.parse('2026-12-01T09:00:00Z'),
        runner: 'anvil',
        queued: 2,
        running: 0,
        unsubmitted: 1,
        oldestQueuedHours: 7,
      },
      {
        takenAt: Date.parse('2026-12-01T09:00:00Z'),
        runner: 'slurm',
        queued: 3,
        running: 1,
        unsubmitted: 0,
        oldestQueuedHours: 5 / 60,
      },
    ]);
    assert.deepEqual(body.undispatched, [
      { takenAt: Date.parse('2026-12-01T09:00:00Z'), jobs: 4000 },
    ]);
  });

  it('counts outcomes per runner and hour, and groups the errors', async () => {
    const { body: rows } = await get('/api/outcomes?hours=24');
    assert.deepEqual(rows, [
      {
        bucket: Date.parse('2026-12-01T07:00:00Z'),
        runner: 'anvil',
        ok: 2,
        error: 0,
      },
      {
        bucket: Date.parse('2026-12-01T07:00:00Z'),
        runner: 'slurm',
        ok: 1,
        error: 0,
      },
      {
        bucket: Date.parse('2026-12-01T08:00:00Z'),
        runner: '(not dispatched)',
        ok: 0,
        error: 1,
      },
      {
        bucket: Date.parse('2026-12-01T08:00:00Z'),
        runner: 'slurm',
        ok: 0,
        error: 2,
      },
    ]);

    const { body: errors } = (await get('/api/errors?hours=24')) as {
      body: Array<Record<string, unknown>>;
    };
    // One job each, so the order among them is not defined: compare sorted.
    assert.deepEqual(
      errors
        .map((e) => [e.runner, e.toolId, e.errorType, e.jobs, e.jobId])
        .sort((a, b) => String(a[2]).localeCompare(String(b[2]))),
      [
        // job 4 has no stored details
        ['slurm', 'iqtree', '(no details)', 1, jobs[3].id],
        ['slurm', 'iqtree', 'exit_code_2', 1, jobs[4].id],
        ['(not dispatched)', 'gtdbtk', 'not_dispatched', 1, jobs[5].id],
      ]
    );
    const iqtree = errors.find((e) => e.errorType === 'exit_code_2');
    assert.equal(iqtree?.message, 'IQ-TREE failed');

    // The cause tables narrow to a day and runner; the daily counts don't.
    const until = Date.parse('2026-11-30T00:00:00Z');
    const { body: narrowed } = (await get(
      `/api/causes?hours=2160&runner=slurm&until=${until}`
    )) as {
      body: { daily: unknown[]; failedJobs: Array<{ jobId: string }> };
    };
    assert.deepEqual(
      narrowed.failedJobs.map((j) => j.jobId),
      [jobs[6].id]
    );
    assert.equal(narrowed.daily.length > 1, true);
  });

  it('flags ok jobs without an exit code', async () => {
    const { body } = (await get('/api/suspect?hours=24')) as {
      body: { daily: unknown[]; byTool: unknown[]; emptyOutputs: unknown[] };
    };
    assert.deepEqual(body.daily, [
      {
        day: Date.parse('2026-12-01T00:00:00Z'),
        runner: 'anvil',
        ok: 2,
        noExitCode: 1,
      },
      {
        day: Date.parse('2026-12-01T00:00:00Z'),
        runner: 'slurm',
        ok: 1,
        noExitCode: 0,
      },
    ]);
    assert.deepEqual(body.byTool, [
      {
        runner: 'anvil',
        toolId: 'cat1',
        ok: 2,
        noExitCode: 1,
        jobId: jobs[0].id,
      },
    ]);
    assert.deepEqual(body.emptyOutputs, []);
  });

  it('counts jobs per day, runner and state, with error types and unfinished peaks', async () => {
    const day = (d: string): number => Date.parse(`${d}T00:00:00Z`);
    const { body } = (await get('/api/daily?days=7')) as {
      body: { states: unknown[]; errorTypes: unknown[]; unfinished: unknown[] };
    };
    assert.deepEqual(body.states, [
      { day: day('2026-11-29'), runner: 'slurm', state: 'error', jobs: 1 },
      {
        day: day('2026-12-01'),
        runner: '(not dispatched)',
        state: 'error',
        jobs: 1,
      },
      { day: day('2026-12-01'), runner: 'anvil', state: 'ok', jobs: 2 },
      { day: day('2026-12-01'), runner: 'slurm', state: 'error', jobs: 2 },
      { day: day('2026-12-01'), runner: 'slurm', state: 'ok', jobs: 1 },
    ]);
    assert.deepEqual(body.errorTypes, [
      {
        day: day('2026-11-29'),
        runner: 'slurm',
        errorType: '(no details)',
        jobs: 1,
      },
      {
        day: day('2026-12-01'),
        runner: '(not dispatched)',
        errorType: 'not_dispatched',
        jobs: 1,
      },
      {
        day: day('2026-12-01'),
        runner: 'slurm',
        errorType: '(no details)',
        jobs: 1,
      },
      {
        day: day('2026-12-01'),
        runner: 'slurm',
        errorType: 'exit_code_2',
        jobs: 1,
      },
    ]);
    // The peak over the day's two snapshots, summed over tools per snapshot.
    assert.deepEqual(body.unfinished, [
      {
        day: day('2026-12-01'),
        runner: '(not dispatched)',
        state: 'new',
        peak: 4000,
      },
      { day: day('2026-12-01'), runner: 'anvil', state: 'queued', peak: 2 },
      { day: day('2026-12-01'), runner: 'slurm', state: 'queued', peak: 3 },
      { day: day('2026-12-01'), runner: 'slurm', state: 'running', peak: 1 },
    ]);
    // Whole UTC days: one day back starts at 11-30 00:00, without 11-29.
    const recent = (await get('/api/daily?days=1')) as {
      body: { states: Array<{ day: number }> };
    };
    assert.ok(recent.body.states.every((r) => r.day === day('2026-12-01')));
  });

  it('cuts sections off at an event, and lists the events', async () => {
    const fix = new Date('2026-12-01T08:00:00Z');
    const id = await database.addDashboardEvent(fix, 'anvil exit codes fixed', [
      'suspect',
      'stuck',
    ]);
    try {
      const { body: events } = await get('/api/events');
      assert.deepEqual(events, [
        {
          id,
          time: fix.getTime(),
          label: 'anvil exit codes fixed',
          sections: ['suspect', 'stuck'],
          source: null,
          url: null,
        },
      ]);
      const from = `&from=${fix.getTime()}`;

      // The anvil jobs finished at 07:10 and 07:20, before the fix.
      const suspect = (await get(`/api/suspect?hours=24${from}`)) as {
        body: { daily: Array<{ runner: string }>; byTool: unknown[] };
      };
      assert.deepEqual(suspect.body.daily, []);
      assert.deepEqual(suspect.body.byTool, []);

      const outcomes = (await get(`/api/outcomes?hours=24${from}`)) as {
        body: Array<{ bucket: number }>;
      };
      assert.ok(outcomes.body.length > 0);
      assert.ok(outcomes.body.every((r) => r.bucket >= fix.getTime()));

      // A cutoff just after the 08:00 snapshot leaves only the 09:00 one.
      const queue = (await get(
        `/api/queue?hours=24&from=${fix.getTime() + 1}`
      )) as {
        body: { points: Array<{ takenAt: number }> };
      };
      assert.deepEqual(
        [...new Set(queue.body.points.map((p) => p.takenAt))],
        [Date.parse('2026-12-01T09:00:00Z')]
      );

      // Both stuck groups entered their state before the fix.
      const stuck = (await get(
        `/api/stuck?queuedHours=6&runningHours=48${from}`
      )) as {
        body: { groups: unknown[] };
      };
      assert.deepEqual(stuck.body.groups, []);

      // A cutoff before the range start changes nothing.
      const early = (await get('/api/daily?days=1&from=0')) as {
        body: { states: Array<{ day: number }> };
      };
      assert.ok(early.body.states.length > 0);
    } finally {
      assert.equal(await database.removeDashboardEvent(id), true);
    }
    assert.equal(await database.removeDashboardEvent(id), false);
    assert.deepEqual((await get('/api/events')).body, []);
  });

  it('lists groups over the stuck thresholds from the latest snapshot', async () => {
    const { body } = (await get(
      '/api/stuck?queuedHours=6&runningHours=48'
    )) as {
      body: { takenAt: number; groups: Array<Record<string, unknown>> };
    };
    assert.equal(body.takenAt, Date.parse('2026-12-01T09:00:00Z'));
    assert.deepEqual(
      body.groups.map((g) => [g.state, g.runner, g.toolId, g.ageHours]),
      [
        ['running', 'slurm', 'cutadapt', 5 * 24 + 1],
        ['queued', 'anvil', 'salmon', 7],
      ]
    );
    // State new only when asked for, as Main has thousands of dead jobs there.
    const withNew = (await get('/api/stuck?newHours=24')) as {
      body: { groups: Array<Record<string, unknown>> };
    };
    assert.ok(withNew.body.groups.some((g) => g.toolId === 'prokka'));
  });
});
