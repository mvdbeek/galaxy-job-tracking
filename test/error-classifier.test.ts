import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  categorizeError,
  extractErrorMessage,
} from '../src/services/error-classifier';
import type { GalaxyJobDetails } from '../src/services/galaxy-client';

// Shaped like GET /api/jobs/{job_id}?full=true for an admin
// (ShowFullJobResponse in src/types/galaxy-api.ts). `info` is not in that
// response; the fetcher fills it from the first output's misc_info.
function errorJob(overrides: Partial<GalaxyJobDetails>): GalaxyJobDetails {
  return {
    id: 'f2db41e1fa331b3e',
    tool_id:
      'toolshed.g2.bx.psu.edu/repos/iuc/samtools_sort/samtools_sort/2.0.5',
    state: 'error',
    create_time: '2026-11-21T10:00:00.123456',
    update_time: '2026-11-21T10:05:00.654321',
    history_id: '1cd8e2f6b131e891',
    handler: 'handler1',
    job_runner_name: 'cyclone_pulsar',
    external_id: '1234',
    exit_code: null,
    traceback: null,
    info: null,
    job_stderr: '',
    tool_stderr: '',
    job_messages: [],
    job_metrics: [],
    ...overrides,
  };
}

describe('categorizeError', () => {
  describe('B5: command line build failures', () => {
    it('reads the message from job.info', () => {
      const job = errorJob({
        info: 'Error occurred while building command line: KeyError: input1',
      });
      assert.equal(categorizeError(job), 'command_line_build_error');
    });

    it('wins over other matches in the traceback', () => {
      const job = errorJob({
        traceback:
          'Traceback (most recent call last):\n  File "x.py"\nFileNotFoundError: No such file\nError occurred while building command line',
      });
      assert.equal(categorizeError(job), 'command_line_build_error');
    });
  });

  describe('B3: tool_files permission denied', () => {
    it('beats the exit code', () => {
      const job = errorJob({
        exit_code: 126,
        tool_stderr:
          '/bin/bash: /cvmfs/main.galaxyproject.org/tool_files/abc/convert.py: Permission denied\n',
      });
      assert.equal(categorizeError(job), 'tool_files_permission_denied');
    });

    it('treats a bare exit code 126 as B3', () => {
      const job = errorJob({ exit_code: 126 });
      assert.equal(categorizeError(job), 'tool_files_permission_denied');
    });

    it('finds the message in tool_stderr when job_stderr is also set', () => {
      const job = errorJob({
        exit_code: 1,
        job_stderr: 'some job level noise',
        tool_stderr:
          "python: can't open file 'tool_files/x/y.py': [Errno 13] Permission denied",
      });
      assert.equal(categorizeError(job), 'tool_files_permission_denied');
    });
  });

  describe('generic permission errors', () => {
    it('beats the exit code', () => {
      const job = errorJob({
        exit_code: 1,
        tool_stderr:
          'cp: cannot create regular file /data/out: Permission denied',
      });
      assert.equal(categorizeError(job), 'permission_error');
    });
  });

  describe('OOM', () => {
    it('recognises the Slurm runner OUT_OF_MEMORY message in job.info', () => {
      const job = errorJob({
        job_runner_name: 'slurm',
        info: 'This job was terminated because it used more memory than it was allocated.',
      });
      assert.equal(categorizeError(job), 'memory_limit_reached');
    });

    it('recognises the cancelled-probably-OOM message', () => {
      const job = errorJob({
        info: 'This job was cancelled probably because it used more memory than it was allocated.',
      });
      assert.equal(categorizeError(job), 'memory_limit_reached');
    });

    it('recognises slurmstepd oom-kill events in job_stderr', () => {
      const job = errorJob({
        exit_code: 137,
        job_stderr:
          'slurmstepd: error: Detected 1 oom_kill event in StepId=4242.batch. Some of the step tasks have been OOM Killed.',
      });
      assert.equal(categorizeError(job), 'memory_limit_reached');
    });

    it('recognises the cgroup oom_kill metric', () => {
      const job = errorJob({
        exit_code: 137,
        job_metrics: [
          {
            name: 'memory.events.oom_kill',
            plugin: 'cgroup',
            raw_value: '1',
            title:
              'Number of processes belonging to this cgroup killed by any kind of OOM killer',
            value: '1',
          },
        ],
      });
      assert.equal(categorizeError(job), 'memory_limit_reached');
    });

    it('does not claim OOM for a bare exit code 137', () => {
      const job = errorJob({ exit_code: 137 });
      assert.equal(categorizeError(job), 'exit_code_137');
    });

    it('ignores a zero oom_kill metric', () => {
      const job = errorJob({
        exit_code: 1,
        job_metrics: [
          {
            name: 'memory.events.oom_kill',
            plugin: 'cgroup',
            raw_value: '0',
            title: '',
            value: '0',
          },
        ],
      });
      assert.equal(categorizeError(job), 'exit_code_1');
    });
  });

  describe('messages seen on test.galaxyproject.org', () => {
    it('recognises the Pulsar runner remote failure', () => {
      // FAILED_REMOTE_ERROR, lib/galaxy/jobs/runners/pulsar.py
      const job = errorJob({
        exit_code: 0,
        info: 'Remote job server indicated a problem running or monitoring this job.',
      });
      assert.equal(categorizeError(job), 'pulsar_remote_error');
    });

    it('recognises a missing tool_files script', () => {
      const job = errorJob({
        exit_code: 2,
        info: "python: can't open file '/corral4/test/pulsar_jobs/1542814/tool_files/gops_intersect.py': [Errno 2] No such file or directory",
      });
      assert.equal(categorizeError(job), 'tool_files_missing');
    });

    it('recognises the Pulsar output collection failure', () => {
      // lib/galaxy/jobs/runners/pulsar.py, ok exit code but outputs not staged back
      const job = errorJob({
        exit_code: 0,
        info: 'Failed to find or download one or more job outputs from remote server.',
      });
      assert.equal(categorizeError(job), 'pulsar_output_collection_error');
    });

    it('recognises B5 as Galaxy 26.2 words it', () => {
      const job = errorJob({
        info: "Error occurred while building command line for tool 'toolshed.g2.bx.psu.edu/repos/iuc/mothur_remove_seqs/mothur_remove_seqs/1.39.5.0'",
      });
      assert.equal(categorizeError(job), 'command_line_build_error');
    });

    it('recognises the Slurm runner walltime message', () => {
      const job = errorJob({
        job_runner_name: 'slurm',
        info: 'This job was terminated because it ran longer than the maximum allowed job run time.\nPlease click the bug icon to report this problem if you need help.',
      });
      assert.equal(categorizeError(job), 'timeout_error');
    });
  });

  describe('unchanged categories', () => {
    it('falls back to the exit code', () => {
      assert.equal(categorizeError(errorJob({ exit_code: 2 })), 'exit_code_2');
    });

    it('uses job messages when there is no exit code', () => {
      const job = errorJob({
        exit_code: 0,
        job_messages: [{ desc: 'Fatal error: Exit code 1 ()', error_level: 3 }],
      });
      assert.equal(categorizeError(job), 'job_message_error');
    });

    it('returns unknown_error when nothing matches', () => {
      assert.equal(categorizeError(errorJob({})), 'unknown_error');
    });
  });
});

describe('extractErrorMessage', () => {
  // Stampede3: Lmod writes this to job_stderr on every job.
  const lmodNote =
    'Note: the module "xalt" cannot be unloaded because it was not loaded.';

  it("takes the tool's error over job_stderr noise", () => {
    const job = errorJob({
      exit_code: 1,
      job_stderr: `${lmodNote}\n`,
      tool_stderr:
        'INFO:\tRunning BUSCO\nERROR:\tPlacements failed\nINFO:\tdone\n',
    });
    assert.equal(extractErrorMessage(job), 'ERROR:\tPlacements failed');
  });

  it("falls back to the tool's last line before job_stderr", () => {
    const job = errorJob({
      exit_code: 1,
      job_stderr: `${lmodNote}\n`,
      tool_stderr: 'malloc(): corrupted top size\n',
    });
    assert.equal(extractErrorMessage(job), 'malloc(): corrupted top size');
  });

  it('uses job_stderr when the tool wrote nothing', () => {
    const job = errorJob({
      exit_code: 1,
      job_stderr: 'slurmstepd: error: *** JOB 1 CANCELLED ***\n',
    });
    assert.equal(
      extractErrorMessage(job),
      'slurmstepd: error: *** JOB 1 CANCELLED ***'
    );
  });
});
