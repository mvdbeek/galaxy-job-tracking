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
// Output sizes of ok jobs come from GET /api/datasets?history_id=...&
// q=type_id-in, one request per job. ds0a is the B2 case: ok, but empty.
// ds0d is not returned by that call (it sits in another history) and is
// fetched on its own.
const okOutputs = [
  {
    id: 'ds0a',
    file_size: 0,
    state: 'ok',
    extension: 'txt',
    deleted: false,
    purged: false,
  },
];
const strayOutput = {
  id: 'ds0d',
  file_size: 1234,
  state: 'ok',
  extension: 'txt',
  deleted: false,
  purged: false,
};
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
  outputIds: string[]
): GalaxyJobDetails {
  return {
    ...job,
    outputs: Object.fromEntries(
      outputIds.map((id, i) => [`out_file${i + 1}`, { id, src: 'hda' }])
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
  [okPulsar.id]: details(okPulsar, startA, startA + 600, ['ds0a', 'ds0d']),
  [oomPulsar.id]: details(oomPulsar, startA, startA + 60, [oomOutput.id]),
  [flaky.id]: details(flaky, startA, startA + 60, [oomOutput.id]),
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
  if (url.pathname === `/api/datasets/${strayOutput.id}`) {
    galaxy.requests.push(url);
    return json(strayOutput);
  }
  if (url.pathname === '/api/datasets') {
    galaxy.requests.push(url);
    const q = url.searchParams;
    const wanted = (q.get('qv') ?? '').split(',');
    assert.equal(q.get('history_id'), okPulsar.history_id);
    assert.equal(q.get('q'), 'type_id-in');
    return json(okOutputs.filter((o) => wanted.includes(`dataset-${o.id}`)));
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
    // error job's output for its failure message, and the ok job's output
    // sizes (one batched request, one for the output it did not return)
    assert.equal(detailRequests(), 7);

    const a = await prisma.job.findUniqueOrThrow({
      where: { id: okPulsar.id },
    });
    assert.equal(a.jobRunnerName, 'cyclone_pulsar');
    assert.equal(a.externalId, String(0xa));
    assert.equal(a.createdTime.toISOString(), '2026-11-21T10:00:00.500Z');
    assert.equal(a.runStartTime?.toISOString(), '2026-11-21T10:10:00.000Z');
    assert.equal(a.runEndTime?.toISOString(), '2026-11-21T10:20:00.000Z');
    assert.match(a.destinationParams ?? '', /--mem=8000/);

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
          runner: 'cyclone_pulsar',
          toolId: 'cat1',
          sizedJobs: 1,
          emptyJobs: 1,
          emptyOutputs: 1,
        },
      ]
    );
    // failed jobs' outputs are not sized
    assert.equal(
      await prisma.jobOutput.count({ where: { jobId: oomPulsar.id } }),
      0
    );

    const c = await prisma.job.findUniqueOrThrow({ where: { id: okSlurm.id } });
    assert.equal(c.jobRunnerName, 'slurm');
    assert.equal(c.detailsFetchedAt, null);

    // the category depends on the message from the output's misc_info
    const job = await prisma.job.findUniqueOrThrow({
      where: { id: oomPulsar.id },
    });
    assert.equal(job.info, oomOutput.misc_info);
    const error = await prisma.jobError.findUniqueOrThrow({
      where: { jobId: oomPulsar.id },
    });
    assert.equal(error.errorType, 'memory_limit_reached');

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
    assert.equal(await prisma.jobOutput.count(), 2);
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
      galaxy.requests.some((url) => url.pathname.includes(okSlurm.id)),
      false
    );
  });
});
