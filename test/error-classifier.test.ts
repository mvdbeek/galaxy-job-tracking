import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { categorizeError } from '../src/services/error-classifier';
import type { GalaxyJobDetails } from '../src/services/galaxy-client';

// Shaped like GET /api/jobs/{job_id}?full=true for an admin
// (ShowFullJobResponse in src/types/galaxy-api.ts).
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
