import { testDbDir } from './fixtures/test-env';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  commitTitle,
  githubRepo,
  readDeploys,
  defaultPaths,
} from '../src/services/git-events';
import { PrismaClient } from '@prisma/client';
import { database } from '../src/services/database';

// A playbook in miniature: a direct commit to Main's config, a PR merged
// into it, and a change to Test only.
const repo = mkdtempSync(join(tmpdir(), 'usegalaxy-playbook-'));

function git(args: string[], date?: string): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.org',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.org',
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
    },
  });
}

function commit(file: string, message: string, date: string): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), `${message}\n`, { flag: 'a' });
  git(['add', file]);
  git(['commit', '-q', '-m', message], date);
}

before(() => {
  git(['init', '-q', '-b', 'main']);
  git([
    'remote',
    'add',
    'origin',
    'git@github.com:galaxyproject/usegalaxy-playbook.git',
  ]);
  commit('env/main/tpv.yml', 'Before the range', '2026-10-01T10:00:00Z');
  commit('env/common/tools.yaml', 'Add Focaloops', '2026-11-23T21:34:43Z');
  commit('env/test/tpv.yml', 'Test only', '2026-11-24T10:00:00Z');
  git(['checkout', '-q', '-b', 'anvil-offline']);
  commit('env/common/environments.yaml', 'Branch work', '2026-11-30T08:40:00Z');
  git(['checkout', '-q', 'main']);
  git(
    [
      'merge',
      '-q',
      '--no-ff',
      'anvil-offline',
      '-m',
      'Merge pull request #497 from mvdbeek/anvil-offline\n\nTake the anvil destination offline',
    ],
    '2026-11-30T08:58:19Z'
  );
});

after(() => rmSync(repo, { recursive: true, force: true }));

describe('readDeploys', () => {
  it('reads first-parent commits touching the paths, oldest first', () => {
    const deploys = readDeploys(repo, {
      since: new Date('2026-11-07T00:00:00Z'),
      paths: ['env/main/', 'env/common/'],
      ref: 'main',
    });
    assert.deepEqual(
      deploys.map((d) => [d.time.toISOString(), d.label, d.files]),
      [
        [
          '2026-11-23T21:34:43.000Z',
          'usegalaxy: Add Focaloops',
          ['env/common/tools.yaml'],
        ],
        // The merge, compared with its first parent; not the branch commit.
        [
          '2026-11-30T08:58:19.000Z',
          'usegalaxy: Take the anvil destination offline (#497)',
          ['env/common/environments.yaml'],
        ],
      ]
    );
    const sha = git(['rev-parse', 'main']).trim();
    assert.equal(deploys[1].source, `usegalaxy-playbook@${sha.slice(0, 12)}`);
    assert.equal(
      deploys[1].url,
      `https://github.com/galaxyproject/usegalaxy-playbook/commit/${sha}`
    );
    assert.deepEqual(defaultPaths(repo), ['env/main/', 'env/common/']);
  });

  it('labels PR merges with their title and number', () => {
    assert.equal(
      commitTitle('Merge pull request #12 from a/b\n\nDo the thing\n\nMore'),
      'Do the thing (#12)'
    );
    assert.equal(commitTitle('Plain commit\n\nbody'), 'Plain commit');
    assert.equal(
      githubRepo('https://github.com/galaxyproject/infrastructure-playbook'),
      'galaxyproject/infrastructure-playbook'
    );
    assert.equal(githubRepo('https://gitlab.com/a/b.git'), null);
  });
});

describe('upsertImportedEvents', () => {
  const prisma = new PrismaClient();

  before(async () => {
    execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
      env: process.env,
      stdio: 'ignore',
    });
    await database.connect();
  });

  after(async () => {
    await prisma.$disconnect();
    await database.disconnect();
    rmSync(testDbDir, { recursive: true, force: true });
  });

  it('adds new deploys once and keeps sections set on them', async () => {
    const deploys = readDeploys(repo, {
      since: new Date('2026-11-07T00:00:00Z'),
      paths: ['env/main/', 'env/common/'],
      ref: 'main',
    }).map(({ source, time, label, url }) => ({ source, time, label, url }));
    assert.equal(await database.upsertImportedEvents(deploys), 2);

    const anvil = await prisma.dashboardEvent.findUniqueOrThrow({
      where: { source: deploys[1].source },
    });
    assert.equal(
      await database.setDashboardEventSections(anvil.id, ['queue', 'trends']),
      true
    );

    assert.equal(await database.upsertImportedEvents(deploys), 0);
    assert.equal(await prisma.dashboardEvent.count(), 2);
    const again = await prisma.dashboardEvent.findUniqueOrThrow({
      where: { id: anvil.id },
    });
    assert.equal(again.sections, 'queue,trends');
  });
});
