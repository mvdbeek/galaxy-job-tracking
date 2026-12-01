import { testDbDir, setFetchHandler } from './fixtures/test-env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { jobFetcher } from '../src/services/job-fetcher';
import { database } from '../src/services/database';
import { config } from '../src/config';
import type {
  GalaxyJob,
  GalaxyJobDetails,
} from '../src/services/galaxy-client';
import { adminJob, fakeGalaxy } from './fixtures/fake-galaxy';

const okPulsar: GalaxyJob = {
  ...adminJob(0xa, '2026-11-21T10:30:00.000000'),
  create_time: '2026-11-21T10:00:00.500000',
};
const oomPulsar: GalaxyJob = {
  ...adminJob(0xb, '2026-11-21T11:58:00.000000', 'error'),
  exit_code: null,
};
// Galaxy copies job.info to the outputs' info when a job fails; the API only
// exposes it there, as misc_info.
const oomOutput = {
  id: 'ds0b',
  misc_info:
    'This job was terminated because it used more memory than it was allocated.',
  state: 'error',
};
// Output sizes of ok jobs come from GET /api/datasets/{id}, one request per
// output. ds0a is the B2 case: ok, but empty. ds0e was discovered, and the
// test env sizes only two outputs per job, declared ones first. ds0c is the
// same tool's output on slurm, sized to compare with ds0a.
const okOutputs = [
  { id: 'ds0a', file_size: 0 },
  { id: 'ds0d', file_size: 1234 },
  { id: 'ds0e', file_size: 99 },
  { id: 'ds0c', file_size: 4321 },
].map((o) => ({
  ...o,
  state: 'ok',
  extension: 'txt',
  deleted: false,
  purged: false,
}));
const okSlurm: GalaxyJob = {
  ...adminJob(0xc, '2026-11-21T11:00:00.000000'),
  job_runner_name: 'slurm',
};

// Its details request fails once, then works.
const flaky: GalaxyJob = {
  ...adminJob(0xd, '2026-11-21T12:30:00.000000', 'error'),
  exit_code: 2,
};
let flakyFailures = 0;

function details(
  job: GalaxyJob,
  start: number,
  end: number,
  outputs: Record<string, string>
): GalaxyJobDetails {
  return {
    ...job,
    outputs: Object.fromEntries(
      Object.entries(outputs).map(([name, id]) => [name, { id, src: 'hda' }])
    ),
    job_stderr: '',
    tool_stderr: '',
    job_messages: [],
    job_metrics: [
      {
        name: 'start_epoch',
        plugin: 'core',
        raw_value: String(start),
        title: '',
        value: '',
      },
      {
        name: 'end_epoch',
        plugin: 'core',
        raw_value: String(end),
        title: '',
        value: '',
      },
      {
        name: 'galaxy_slots',
        plugin: 'core',
        raw_value: '4',
        title: '',
        value: '4',
      },
    ],
  };
}

const startA = Date.parse('2026-11-21T10:10:00Z') / 1000;
const detailsById: Record<string, GalaxyJobDetails> = {
  [okPulsar.id]: details(okPulsar, startA, startA + 600, {
    '__new_primary_file_out_file1|sample__': 'ds0e',
    out_file1: 'ds0a',
    out_file2: 'ds0d',
  }),
  [oomPulsar.id]: {
    ...details(oomPulsar, startA, startA + 60, { out_file1: oomOutput.id }),
    // As on Stampede3: Lmod writes to job_stderr on every job, and the
    // tool's error is only in tool_stderr.
    job_stderr:
      'Note: the module "xalt" cannot be unloaded because it was not loaded.\n',
    tool_stderr: 'Traceback (most recent call last):\nMemoryError\n',
    tool_stdout: 'running\n',
  },
  [flaky.id]: details(flaky, startA, startA + 60, { out_file1: oomOutput.id }),
};

const galaxy = fakeGalaxy([okPulsar, oomPulsar, okSlurm, flaky]);
let listingFails = false;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

setFetchHandler(async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.pathname === `/api/datasets/${oomOutput.id}`) {
    galaxy.requests.push(url);
    return json(oomOutput);
  }
  const output = okOutputs.find(
    (o) => url.pathname === `/api/datasets/${o.id}`
  );
  if (output) {
    galaxy.requests.push(url);
    return json(output);
  }
  if (url.pathname === `/api/jobs/${okSlurm.id}/outputs`) {
    galaxy.requests.push(url);
    // Galaxy 26.2 lists output collections here too, without a dataset
    return json([
      { name: 'out_file1', dataset: { id: 'ds0c', src: 'hda' } },
      {
        name: 'out_list',
        dataset_collection_instance: { id: 'hc01', src: 'hdca' },
      },
    ]);
  }
  const match = url.pathname.match(
    /^\/api\/jobs\/([^/]+)(\/destination_params)?$/
  );
  if (match) {
    galaxy.requests.push(url);
    if (match[1] === flaky.id && !match[2] && flakyFailures-- > 0) {
      return new Response(JSON.stringify({ err_msg: 'busy' }), {
        status: 500,
      });
    }
    const body = match[2]
      ? {
          Runner: 'cyclone_pulsar',
          Handler: 'handler0',
          submit_native_specification: '--mem=8000',
        }
      : detailsById[match[1]];
    return new Response(JSON.stringify(body), {
      status: body ? 200 : 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (listingFails) {
    return new Response(JSON.stringify({ err_msg: 'boom' }), { status: 500 });
  }
  return galaxy.fetch(input, init);
});

const prisma = new PrismaClient();

function detailRequests(): number {
  return galaxy.requests.filter((url) => url.pathname !== '/api/jobs').length;
}

describe('JobFetcherService.fetchNewJobs', () => {
  before(async () => {
    // The migrations, not db push, so they are what gets tested.
    execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
      env: process.env,
      stdio: 'ignore',
    });
    await database.connect();
  });

  after(async () => {
    await database.disconnect();
    await prisma.$disconnect();
    rmSync(testDbDir, { recursive: true, force: true });
  });

  it('stores runner, external id and run times, and moves the cursor', async () => {
    const result = await jobFetcher.fetchNewJobs(
      new Date('2026-11-21T12:02:00Z')
    );

    // okSlurm sits on the 11:00 boundary, which both windows include
    assert.equal(result.totalJobsFetched, 4);
    assert.equal(await prisma.job.count(), 3);
    assert.deepEqual(result.errors, []);
    // details and destination_params for the two cyclone_pulsar jobs, the
    // error job's output for its failure message, the ok job's two declared
    // outputs, then okSlurm's outputs and their size, to compare the empty one
    assert.equal(detailRequests(), 9);
    // never the datasets index, which scans the whole history on Galaxy
    assert.equal(
      galaxy.requests.some((url) => url.pathname === '/api/datasets'),
      false
    );

    const a = await prisma.job.findUniqueOrThrow({
      where: { id: okPulsar.id },
    });
    assert.equal(a.jobRunnerName, 'cyclone_pulsar');
    assert.equal(a.externalId, String(0xa));
    assert.equal(a.createdTime.toISOString(), '2026-11-21T10:00:00.500Z');
    assert.equal(a.runStartTime?.toISOString(), '2026-11-21T10:10:00.000Z');
    assert.equal(a.runEndTime?.toISOString(), '2026-11-21T10:20:00.000Z');
    assert.match(a.destinationParams ?? '', /--mem=8000/);
    assert.equal(a.outputCount, 3);

    const outputs = await prisma.jobOutput.findMany({
      where: { jobId: okPulsar.id },
      orderBy: { datasetId: 'asc' },
    });
    assert.deepEqual(
      outputs.map((o) => [o.datasetId, o.name, o.fileSize, o.state]),
      [
        ['ds0a', 'out_file1', BigInt(0), 'ok'],
        ['ds0d', 'out_file2', BigInt(1234), 'ok'],
      ]
    );
    assert.deepEqual(
      await database.getEmptyOutputSummary(
        new Date('2026-11-21T10:00:00Z'),
        new Date('2026-11-21T12:00:00Z')
      ),
      [
        {
          toolId: 'cat1',
          output: 'out_file1',
          runner: 'cyclone_pulsar',
          sizedJobs: 1,
          emptyJobs: 1,
        },
        {
          toolId: 'cat1',
          output: 'out_file1',
          runner: 'slurm',
          sizedJobs: 1,
          emptyJobs: 0,
        },
      ]
    );
    // failed jobs' outputs are not sized
    assert.equal(
      await prisma.jobOutput.count({ where: { jobId: oomPulsar.id } }),
      0
    );

    // compared, but its details were never fetched
    const c = await prisma.job.findUniqueOrThrow({ where: { id: okSlurm.id } });
    assert.equal(c.jobRunnerName, 'slurm');
    assert.equal(c.detailsFetchedAt, null);
    assert.equal(c.outputCount, 1);

    // the category depends on the message from the output's misc_info
    const job = await prisma.job.findUniqueOrThrow({
      where: { id: oomPulsar.id },
    });
    assert.equal(job.info, oomOutput.misc_info);
    const error = await prisma.jobError.findUniqueOrThrow({
      where: { jobId: oomPulsar.id },
    });
    assert.equal(error.errorType, 'memory_limit_reached');
    // Both streams are kept, not job_stderr || tool_stderr.
    assert.equal(error.jobStderr, detailsById[oomPulsar.id].job_stderr);
    assert.equal(
      error.toolStderr,
      'Traceback (most recent call last):\nMemoryError\n'
    );
    assert.equal(error.toolStdout, 'running\n');
    assert.equal(error.jobStdout, null);
    // Why it failed, and the rule that says so.
    assert.equal(error.cause, 'resources');
    assert.equal(error.causeBasis, 'type:memory_limit_reached');
    assert.match(error.signature ?? '', /^[0-9a-f]{16}$/);

    const cursor = await database.getLastProcessedTime('job-fetcher');
    assert.equal(cursor?.toISOString(), '2026-11-21T12:00:00.000Z');
  });

  it('re-reads the overlap without duplicating metrics, errors or detail calls', async () => {
    const before = detailRequests();

    const result = await jobFetcher.fetchNewJobs(
      new Date('2026-11-21T12:10:00Z')
    );

    // 11:55 to 12:08 holds the OOM job again
    assert.equal(result.totalJobsFetched, 1);
    assert.equal(detailRequests(), before);
    assert.equal(
      await prisma.jobError.count({ where: { jobId: oomPulsar.id } }),
      1
    );
    assert.equal(
      await prisma.jobMetric.count({ where: { jobId: oomPulsar.id } }),
      3
    );
    assert.equal(await prisma.jobOutput.count(), 3);
  });

  it('keeps the cursor when the listing fails', async () => {
    listingFails = true;
    try {
      const result = await jobFetcher.fetchNewJobs(
        new Date('2026-11-21T14:00:00Z')
      );
      assert.equal(result.errors.length, 1);
    } finally {
      listingFails = false;
    }
    const cursor = await database.getLastProcessedTime('job-fetcher');
    assert.equal(cursor?.toISOString(), '2026-11-21T12:08:00.000Z');
  });

  it('retries failed detail fetches, but not jobs that were out of scope', async () => {
    // okSlurm was stored without details. Adding its runner to the scope must
    // not send a backlog of old jobs to Galaxy.
    config.details.runnerPrefixes.push('slurm');
    flakyFailures = 1;
    try {
      const result = await jobFetcher.fetchNewJobs(
        new Date('2026-11-21T13:00:00Z')
      );
      assert.deepEqual(
        result.errors.map((e) => e.jobId),
        [flaky.id]
      );
    } finally {
      config.details.runnerPrefixes.pop();
    }

    const stored = await prisma.job.findUniqueOrThrow({
      where: { id: flaky.id },
    });
    assert.notEqual(stored.detailsFetchedAt, null);
    assert.equal(
      galaxy.requests.some((url) => url.pathname === `/api/jobs/${okSlurm.id}`),
      false
    );
  });
  it('refetches errors stored before tool_stderr was kept', async () => {
    // As the fetcher stored it before: job_stderr || tool_stderr.
    await prisma.jobError.update({
      where: { jobId: oomPulsar.id },
      data: {
        jobStderr: detailsById[oomPulsar.id].job_stderr,
        toolStderr: null,
        toolStdout: null,
      },
    });
    const before = detailRequests();

    const result = await jobFetcher.refetchErrors(
      'cyclone_pulsar',
      new Date('2026-11-01T00:00:00Z')
    );

    // flaky failed with an empty tool_stderr, so it is picked up too.
    assert.equal(result.detailsFetched, 2);
    assert.deepEqual(result.errors, []);
    // The job, its output's misc_info and its destination params.
    assert.equal(detailRequests() - before, 6);
    const error = await prisma.jobError.findUniqueOrThrow({
      where: { jobId: oomPulsar.id },
    });
    assert.equal(error.toolStderr, detailsById[oomPulsar.id].tool_stderr);
    assert.equal(error.jobStderr, detailsById[oomPulsar.id].job_stderr);
    assert.equal(
      (await jobFetcher.refetchErrors('slurm', new Date(0))).detailsFetched,
      0
    );
  });

  it('fetches one undispatched failure per tool and stores the rest without requests', async () => {
    // As a TPV fail rule does: failed with no runner and no external id.
    const undispatched = (id: number, toolId: string): GalaxyJob => ({
      ...adminJob(id, `2026-11-21T14:${10 + id - 0x20}:00.000000`, 'error'),
      tool_id: toolId,
      job_runner_name: null,
      external_id: null,
      command_line: null,
    });
    const failed = [
      undispatched(0x20, 'gtdbtk'),
      undispatched(0x21, 'gtdbtk'),
      undispatched(0x22, 'gtdbtk'),
      undispatched(0x23, 'busco'),
    ];
    for (const job of failed) {
      detailsById[job.id] = details(job, 0, 0, { out_file1: oomOutput.id });
    }
    galaxy.jobs.push(...failed);
    const before = galaxy.requests.length;

    const window = [
      new Date('2026-11-21T14:00:00Z'),
      new Date('2026-11-21T15:00:00Z'),
    ] as const;
    const result = await jobFetcher.fetchJobsForTimeWindow(...window);

    assert.deepEqual(result.errors, []);
    assert.equal(result.detailsFetched, 2);
    assert.equal(result.undispatchedSkipped, 2);
    // Listed newest first, so the last gtdbtk job and the busco job are
    // sampled: their job and its output's message, no destination params.
    const paths = galaxy.requests
      .slice(before)
      .map((url) => url.pathname)
      .filter((path) => path !== '/api/jobs');
    assert.deepEqual(paths.sort(), [
      `/api/datasets/${oomOutput.id}`,
      `/api/datasets/${oomOutput.id}`,
      `/api/jobs/${failed[2].id}`,
      `/api/jobs/${failed[3].id}`,
    ]);

    const errors = await prisma.jobError.findMany({
      where: { jobId: { in: failed.map((job) => job.id) } },
      orderBy: { jobId: 'asc' },
    });
    // The skipped ones take the cause and signature of the job of their tool
    // whose details were fetched.
    const sample = errors.find((e) => e.jobId === failed[2].id);
    assert.deepEqual(
      errors
        .filter((e) => e.jobId === failed[0].id || e.jobId === failed[1].id)
        .map((e) => [e.cause, e.causeBasis, e.signature]),
      [
        ['admin', `sampled:${failed[2].id}`, sample?.signature],
        ['admin', `sampled:${failed[2].id}`, sample?.signature],
      ]
    );
    assert.deepEqual(
      errors.map((e) => [e.jobId, e.errorType, e.errorMessage !== null]),
      [
        [failed[0].id, 'not_dispatched', false],
        [failed[1].id, 'not_dispatched', false],
        [failed[2].id, 'memory_limit_reached', true],
        [failed[3].id, 'memory_limit_reached', true],
      ]
    );

    // Marked as fetched, so neither the overlap nor the retry asks again.
    const again = galaxy.requests.length;
    await jobFetcher.fetchJobsForTimeWindow(...window);
    assert.equal(
      galaxy.requests.slice(again).filter((u) => u.pathname !== '/api/jobs')
        .length,
      0
    );
  });
});
