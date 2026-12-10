import { testDbDir } from './fixtures/test-env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { database } from '../src/services/database';
import { reclassifyErrors } from '../src/services/reclassify';
import {
  classifyClusters,
  excerpt,
  storeVerdicts,
  unclassifiedClusters,
} from '../src/services/llm-classifier';
import { causes } from '../src/dashboard/queries';
import type { GalaxyJob } from '../src/services/galaxy-client';
import { adminJob } from './fixtures/fake-galaxy';

const FASTTREE =
  'toolshed.g2.bx.psu.edu/repos/iuc/fasttree/fasttree/2.1.10+galaxy1';

function job(
  id: number,
  state: string,
  fields: Partial<GalaxyJob> = {}
): GalaxyJob {
  return {
    ...adminJob(id, `2026-11-30T10:${String(id).padStart(2, '0')}:00`, state),
    ...fields,
  };
}

// Three fasttree failures with the same error on different inputs, one
// corral4 quota failure, an undispatched job the TPV rule failed and one
// stored without details next to it, and fasttree successes.
const jobs = [
  job(1, 'error', { tool_id: FASTTREE, history_id: 'h1' }),
  job(2, 'error', { tool_id: FASTTREE, history_id: 'h2' }),
  job(3, 'error', { tool_id: FASTTREE, history_id: 'h2' }),
  job(4, 'error', { tool_id: 'cat1' }),
  job(5, 'error', {
    tool_id: 'gtdbtk',
    job_runner_name: null,
    external_id: null,
  }),
  job(6, 'error', {
    tool_id: 'gtdbtk',
    job_runner_name: null,
    external_id: null,
  }),
  job(7, 'ok', { tool_id: FASTTREE, history_id: 'h3' }),
  job(8, 'ok', { tool_id: FASTTREE, job_runner_name: 'slurm' }),
];
const fasttreeError = (n: number): string =>
  `Note: the module "xalt" cannot be unloaded because it was not loaded.\nReading /scratch/u${n}/in.fa from user${n}@example.org\nThis sequence may be truncated, or another sequence may be too long: seq_${n}`;

describe('error causes', () => {
  const prisma = new PrismaClient();

  before(async () => {
    execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
      env: process.env,
      stdio: 'ignore',
    });
    await database.connect();
    await database.upsertJobs(jobs);
    for (const n of [1, 2, 3]) {
      await prisma.jobError.create({
        data: {
          jobId: jobs[n - 1].id,
          errorType: 'exit_code_1',
          jobStderr: fasttreeError(n),
        },
      });
    }
    await prisma.jobError.create({
      data: {
        jobId: jobs[3].id,
        errorType: 'exit_code_1',
        toolStderr: "[Errno 122] Disk quota exceeded: '/corral4/main/jobs/1'",
      },
    });
    await prisma.jobError.create({
      data: {
        jobId: jobs[4].id,
        errorType: 'unknown_error',
        errorMessage:
          'GTDB-Tk Classify 2.7.1+galaxy0 does not work on usegalaxy.org',
      },
    });
    await prisma.jobError.create({
      data: { jobId: jobs[5].id, errorType: 'not_dispatched' },
    });
  });

  after(async () => {
    await prisma.$disconnect();
    await database.disconnect();
    rmSync(testDbDir, { recursive: true, force: true });
  });

  it('reclassifies stored errors without Galaxy', async () => {
    assert.deepEqual(await reclassifyErrors(prisma), {
      unknown: 3,
      infrastructure: 1,
      admin: 2,
    });
    const errors = await prisma.jobError.findMany({
      orderBy: { jobId: 'asc' },
    });
    const [a, b, c, quota, tpv, skipped] = errors;
    assert.equal(a.signature, b.signature);
    assert.equal(b.signature, c.signature);
    assert.equal(quota.causeBasis, 'message:disk-quota');
    assert.deepEqual(
      [skipped.cause, skipped.causeBasis, skipped.signature],
      ['admin', `sampled:${jobs[4].id}`, tpv.signature]
    );
  });

  it('asks Claude once per unknown signature, with redacted excerpts', async () => {
    const since = new Date('2026-11-01T00:00:00Z');
    const clusters = await unclassifiedClusters(prisma, since, 10);
    assert.equal(clusters.length, 1);
    const [fasttree] = clusters;
    assert.equal(fasttree.jobs, 3);
    assert.equal(fasttree.histories, 2);
    assert.deepEqual(fasttree.byRunner, { cyclone_pulsar: 3 });
    assert.deepEqual(fasttree.toolByRunner, {
      cyclone_pulsar: { ok: 1, error: 3 },
      slurm: { ok: 1, error: 0 },
    });
    assert.deepEqual(fasttree.toolByVersion, {
      '2.1.10+galaxy1': { ok: 2, error: 3 },
    });
    assert.doesNotMatch(fasttree.excerpt, /example\.org|xalt/);

    // A stand-in for `claude -p --output-format json`.
    const runs: Array<{ args: string[]; input: string }> = [];
    const fakeClaude = async (
      args: string[],
      input: string
    ): Promise<string> => {
      runs.push({ args, input });
      return JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0.012,
        usage: {
          input_tokens: 900,
          cache_read_input_tokens: 600,
          output_tokens: 80,
        },
        structured_output: {
          verdicts: [
            {
              id: 0,
              cause: 'user',
              confidence: 0.8,
              reason: 'Input alignment issue.',
            },
            // Out of range ids are dropped.
            { id: 5, cause: 'user', confidence: 1, reason: 'x' },
          ],
        },
      });
    };

    const result = await classifyClusters(
      clusters,
      { model: 'opus', batchSize: 15 },
      fakeClaude
    );
    assert.equal(runs.length, 1);
    const [{ args, input }] = runs;
    const flag = (name: string): string | undefined =>
      args[args.indexOf(name) + 1];
    assert.equal(args[0], '-p');
    assert.equal(flag('--output-format'), 'json');
    assert.equal(flag('--model'), 'opus');
    assert.equal(flag('--effort'), 'low');
    // No tools, MCP servers, customizations or saved session.
    assert.equal(flag('--tools'), '');
    for (const option of [
      '--strict-mcp-config',
      '--safe-mode',
      '--no-session-persistence',
    ]) {
      assert.ok(args.includes(option), option);
    }
    assert.equal(
      JSON.parse(flag('--json-schema') ?? '{}').required[0],
      'verdicts'
    );
    assert.match(flag('--system-prompt') ?? '', /usegalaxy\.org/);
    assert.doesNotMatch(input, /example\.org/);
    assert.match(input, /This sequence may be truncated/);

    assert.deepEqual(result.verdicts, [
      {
        signature: fasttree.signature,
        cause: 'user',
        confidence: 0.8,
        reason: 'Input alignment issue.',
      },
    ]);
    assert.equal(result.cachedInputTokens, 600);
    assert.equal(result.costUsd, 0.012);

    // A failed run counts as such and gives no verdicts.
    const failed = await classifyClusters(
      clusters,
      { batchSize: 15 },
      async () =>
        JSON.stringify({
          type: 'result',
          subtype: 'error_max_budget_usd',
          is_error: true,
        })
    );
    assert.deepEqual([failed.failures, failed.verdicts], [1, []]);

    await storeVerdicts(prisma, clusters, result.verdicts, 'opus');
    assert.deepEqual(await unclassifiedClusters(prisma, since, 10), []);
  });

  it('uses Claude where the rules say unknown, and finds suspects from outcomes', async () => {
    const MSCONVERT =
      'toolshed.g2.bx.psu.edu/repos/galaxyp/msconvert/msconvert';
    const more: GalaxyJob[] = [];
    // Version 2 fails for every history; version 1 works.
    for (let i = 0; i < 10; i++) {
      more.push(
        job(20 + i, 'error', {
          tool_id: `${MSCONVERT}/2`,
          history_id: `m${i % 3}`,
        }),
        job(30 + i, 'ok', { tool_id: `${MSCONVERT}/1` })
      );
    }
    // busco fails on stampede3 and works on slurm.
    for (let i = 0; i < 5; i++) {
      more.push(
        job(40 + i, 'error', { tool_id: 'busco', job_runner_name: 'stampede3' })
      );
    }
    for (let i = 0; i < 10; i++) {
      more.push(
        job(50 + i, 'ok', { tool_id: 'busco', job_runner_name: 'slurm' })
      );
    }
    await database.upsertJobs(more);

    const result = await causes(prisma, Date.parse('2026-11-01T00:00:00Z'), 50);
    const fasttree = result.signatures.find((s) => s.toolId === FASTTREE);
    assert.deepEqual(
      [fasttree?.cause, fasttree?.source, fasttree?.jobs, fasttree?.reason],
      ['user', 'claude', 3, 'Input alignment issue.']
    );
    assert.match(fasttree?.keyLine ?? '', /This sequence may be truncated/);
    const quota = result.signatures.find((s) => s.toolId === 'cat1');
    assert.deepEqual(
      [quota?.cause, quota?.source],
      ['infrastructure', 'rules']
    );

    assert.deepEqual(
      result.wrapperSuspects.map((s) => [
        s.toolId,
        s.errors,
        s.jobs,
        s.errorHistories,
        s.otherErrors,
        s.otherJobs,
      ]),
      [[`${MSCONVERT}/2`, 10, 10, 3, 0, 10]]
    );
    assert.deepEqual(
      result.runnerSuspects.map((s) => [
        s.toolId,
        s.runner,
        s.errors,
        s.otherJobs,
      ]),
      [['busco', 'stampede3', 5, 10]]
    );
    const total = (cause: string): number =>
      result.daily
        .filter((r) => r.cause === cause)
        .reduce((n, r) => n + r.jobs, 0);
    assert.equal(total('user'), 3);
    assert.equal(total('admin'), 2);
    // Jobs without an error row (here the suspects' failures) are unclassified.
    assert.equal(total('unclassified'), 15);

    // Narrowed to one cause, the tables keep only its jobs; the daily
    // counts stay whole for the chart.
    const user = await causes(prisma, Date.parse('2026-11-01T00:00:00Z'), 50, {
      cause: 'user',
      until: Date.parse('2026-12-01T00:00:00Z'),
    });
    assert.deepEqual(
      user.signatures.map((s) => s.toolId),
      [FASTTREE]
    );
    assert.deepEqual(
      user.failedJobs.map((j) => j.jobId).sort(),
      [1, 2, 3].map((n) => n.toString(16).padStart(16, '0'))
    );
    assert.deepEqual(user.daily, result.daily);
    const none = await causes(prisma, Date.parse('2026-11-01T00:00:00Z'), 50, {
      until: Date.parse('2026-11-02T00:00:00Z'),
    });
    assert.deepEqual([none.signatures, none.failedJobs], [[], []]);
    const stampede = await causes(
      prisma,
      Date.parse('2026-11-01T00:00:00Z'),
      50,
      { runner: 'stampede3' }
    );
    assert.ok(stampede.failedJobs.every((j) => j.toolId === 'busco'));
    assert.equal(stampede.failedJobs.length, 5);
  });

  it('drops noise from excerpts and keeps the tail', () => {
    const long = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
    const text = excerpt([`CernVM-FS: mounted\n${long}`]);
    assert.doesNotMatch(text, /CernVM-FS/);
    assert.match(text, /line 39$/);
    assert.doesNotMatch(text, /line 14\n/);
  });
});
