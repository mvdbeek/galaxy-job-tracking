import { testDbDir } from './fixtures/test-env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { database } from '../src/services/database';
import {
  jobFetcher,
  type JobFetchResult as FetchResult,
} from '../src/services/job-fetcher';
import { scheduler } from '../src/services/scheduler';
import { isStuckConnection, sqliteUrl } from '../src/services/sqlite';
import { adminJob } from './fixtures/fake-galaxy';

// What the tracker logged on Main when its connection got stuck (12-01).
const TIMED_OUT =
  'Invalid `prisma.job.update()` invocation:\nOperations timed out after `N/A`. Context: The database failed to respond to a query within the configured timeout';
const ERROR_1 =
  'Invalid `prisma.job.upsert()` invocation:\nError in connector: Error querying the database: Error code 1: SQL error or missing database';

describe('sqlite', () => {
  before(async () => {
    execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
      env: process.env,
      stdio: 'ignore',
    });
    await database.connect();
  });

  after(async () => {
    await database.disconnect();
    rmSync(testDbDir, { recursive: true, force: true });
  });

  it('sets a busy timeout on SQLite URLs', () => {
    assert.equal(sqliteUrl('file:./a.db'), 'file:./a.db?socket_timeout=30');
    assert.equal(
      sqliteUrl('file:./a.db?connection_limit=1'),
      'file:./a.db?connection_limit=1&socket_timeout=30'
    );
    assert.equal(
      sqliteUrl('file:./a.db?socket_timeout=5'),
      'file:./a.db?socket_timeout=5'
    );
  });

  it(
    'writes a large batch while another connection is reading',
    { timeout: 60000 },
    async () => {
      // A slow dashboard query: another process with a read transaction open
      // until told to finish.
      const reader = spawn(
        process.execPath,
        [
          '-e',
          `const { DatabaseSync } = require('node:sqlite');
         const db = new DatabaseSync(process.argv[1]);
         console.log(db.prepare('PRAGMA journal_mode').get().journal_mode);
         db.exec('BEGIN');
         db.prepare('SELECT count(*) FROM jobs').get();
         process.stdin.once('data', () => {
           db.exec('COMMIT');
           console.log(db.prepare('SELECT count(*) AS n FROM jobs').get().n);
         });`,
          join(testDbDir, 'test.db'),
        ],
        { stdio: ['pipe', 'pipe', 'inherit'] }
      );
      const lines: string[] = [];
      reader.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        lines.push(...chunk.split('\n').filter(Boolean));
      });
      while (lines.length === 0) {
        await once(reader.stdout, 'data');
      }
      assert.equal(lines[0], 'wal');

      // More than SQLite's page cache, so the transaction spills to disk
      // before it commits. In the rollback journal that needs the readers
      // gone; Prisma timed out and left the transaction open.
      const big = 'x'.repeat(20000);
      const jobs = Array.from({ length: 300 }, (_, i) => ({
        ...adminJob(i + 1, '2026-12-01T13:30:00'),
        command_line: big,
      }));
      try {
        await database.upsertJobs(jobs);
      } finally {
        reader.stdin.end('done\n');
        await once(reader, 'exit');
      }
      assert.deepEqual(lines, ['wal', '300']);
    }
  );

  it('exits when the connection is stuck in a failed transaction', async () => {
    assert.ok(isStuckConnection(new Error(TIMED_OUT)));
    assert.ok(isStuckConnection(ERROR_1));
    assert.ok(!isStuckConnection(new Error('database is locked')));

    const fetchNewJobs = jobFetcher.fetchNewJobs;
    const exit = scheduler.exit;
    const exits: number[] = [];
    const result = (error: string): FetchResult => ({
      totalJobsFetched: 0,
      errorJobsFound: 0,
      newJobsProcessed: 0,
      detailsFetched: 0,
      comparedJobs: 0,
      undispatchedSkipped: 0,
      errors: [{ jobId: 'N/A', error }],
    });
    scheduler.exit = (code: number): never => {
      exits.push(code);
      return undefined as never;
    };
    try {
      jobFetcher.fetchNewJobs = async (): Promise<FetchResult> =>
        result('Galaxy returned 502');
      await scheduler.runOnce();
      assert.deepEqual(exits, []);

      jobFetcher.fetchNewJobs = async (): Promise<FetchResult> =>
        result(ERROR_1);
      await scheduler.runOnce();
      assert.deepEqual(exits, [1]);
    } finally {
      jobFetcher.fetchNewJobs = fetchNewJobs;
      scheduler.exit = exit;
      await database.connect();
    }
  });
});
