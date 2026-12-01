import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyCause,
  errorSignature,
  keyLine,
  normalizeLine,
  toolBase,
} from '../src/services/error-cause';

const GTDBTK =
  'toolshed.g2.bx.psu.edu/repos/iuc/gtdbtk_classify_wf/gtdbtk_classify_wf/2.7.2+galaxy0';

describe('classifyCause', () => {
  // Messages seen on Main between 11-24 and 12-01.
  const cases: Array<[string, string | null, string | null, string, string]> = [
    [
      'corral4 quota',
      'slurm',
      'exit_code_1',
      "[Errno 122] Disk quota exceeded: '/corral4/main/jobs/081/187'",
      'infrastructure',
    ],
    [
      'anvil cvmfsexec',
      'anvil',
      null,
      'FATAL:   container creation failed: change directory failed: stale file handle',
      'infrastructure',
    ],
    [
      'gtdbtk 2.7',
      'jetstream2',
      'exit_code_2',
      'usage: gtdbtk\n  {de_novo_wf,classify_wf} ...\ngtdbtk: error: unrecognized arguments: --skip_ani_screen',
      'wrapper',
    ],
    [
      'deleted input',
      'slurm',
      'exit_code_1',
      "Input dataset 'SRR5952565:reverse' was deleted before the job started",
      'user',
    ],
    [
      'deseq2',
      'slurm',
      'exit_code_1',
      "Error in `.rowNamesDF<-`(x, value = value) :\n  duplicate 'row.names' are not allowed",
      'user',
    ],
    [
      'busco on stampede3',
      'stampede3',
      'exit_code_1',
      'Fatal exception (source file esl_sq.c, line 227):\nrealloc for size 918 failed',
      'resources',
    ],
    [
      'walltime',
      'stampede3',
      null,
      'This job was terminated because it ran longer than the maximum allowed job run time.',
      'resources',
    ],
    [
      'plain exit code',
      'slurm',
      'exit_code_1',
      'Fatal error: Exit code 1 ()',
      'unknown',
    ],
  ];
  for (const [name, runner, errorType, text, cause] of cases) {
    it(name, () => {
      assert.equal(
        classifyCause({ runner, errorType, texts: [text] }).cause,
        cause
      );
    });
  }

  it('says why, and treats undispatched failures as admin unless the input was deleted', () => {
    assert.deepEqual(
      classifyCause({
        runner: 'slurm',
        errorType: 'pulsar_remote_error',
        texts: [],
      }),
      { cause: 'infrastructure', basis: 'type:pulsar_remote_error' }
    );
    assert.deepEqual(
      classifyCause({
        runner: null,
        errorType: 'unknown_error',
        texts: [
          'GTDB-Tk Classify 2.7.1+galaxy0 and 2.7.2+galaxy0 do not work on usegalaxy.org',
        ],
      }),
      { cause: 'admin', basis: 'not-dispatched' }
    );
    assert.equal(
      classifyCause({
        runner: null,
        errorType: null,
        texts: ["Input dataset 'x' was deleted before the job started"],
      }).cause,
      'user'
    );
  });
});

describe('errorSignature', () => {
  it('picks the error line over noise and banners', () => {
    assert.equal(
      keyLine([
        'CernVM-FS: loading Fuse module... done\nusage: gtdbtk ...\ngtdbtk: error: unrecognized arguments: --skip_ani_screen',
        'Note: the module "xalt" cannot be unloaded because it was not loaded.',
      ]),
      'gtdbtk: error: unrecognized arguments: --skip_ani_screen'
    );
    assert.equal(keyLine(['', null, 'Job failed']), 'Job failed');
    // R and Python warnings before the error are not the failure.
    assert.equal(
      keyLine([
        'In Sys.setlocale: OS reports request to set locale to "en_US.UTF-8" cannot be honored\nError in data.frame(sample = x) : arguments imply differing number of rows',
      ]),
      'Error in data.frame(sample = x) : arguments imply differing number of rows'
    );
    assert.equal(keyLine([]), '(no message)');
  });

  it('gives the same failure on different inputs one signature, per tool', () => {
    const a = errorSignature(GTDBTK, [
      "[Errno 122] Disk quota exceeded: '/corral4/main/jobs/081/187/81187319/outputs/x.dat'",
    ]);
    const b = errorSignature(GTDBTK.replace('2.7.2', '2.7.1'), [
      "[Errno 122] Disk quota exceeded: '/corral4/main/jobs/081/188/81188806/outputs/y.dat'",
    ]);
    assert.equal(a.signature, b.signature);
    assert.equal(a.key, '[Errno <n>] Disk quota exceeded: <s>');
    assert.notEqual(
      a.signature,
      errorSignature('cat1', ["[Errno 122] Disk quota exceeded: '/x'"])
        .signature
    );
    assert.equal(
      normalizeLine('failed for job 812 in /scratch/jobs/a.dat after 1.5 s'),
      'failed for job <n> in <path> after <n> s'
    );
    assert.equal(
      normalizeLine('no dataset bbd44e69cb8906b5 for test@example.org'),
      'no dataset <hex> for <email>'
    );
    assert.equal(toolBase(GTDBTK), GTDBTK.replace('/2.7.2+galaxy0', ''));
    assert.equal(toolBase('cat1'), 'cat1');
  });
});
