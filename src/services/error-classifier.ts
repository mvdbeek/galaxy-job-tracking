import type { GalaxyJobDetails } from './galaxy-client';

// Blocker ids (B3, B5) refer to the Main embedded Pulsar rollout plan.
export type ErrorCategory =
  | 'command_line_build_error'
  | 'tool_files_permission_denied'
  | 'tool_files_missing'
  | 'memory_limit_reached'
  | 'pulsar_remote_error'
  | 'pulsar_output_collection_error'
  | 'timeout_error'
  | 'permission_error'
  | 'file_not_found'
  | `exit_code_${number}`
  | 'job_message_error'
  | 'unknown_error';

// B5. lib/galaxy/tools/evaluation.py:167-170 on release_26.2, followed by the
// tool id and sometimes the expression error.
const COMMAND_LINE_BUILD_ERROR = /error occurred while building command line/i;

// B3. A tool script under tool_files that the job user cannot read or execute.
const TOOL_FILES_PERMISSION_DENIED =
  /tool_files\/[^\n]*permission denied|permission denied[^\n]*tool_files\//i;

// A tool script under tool_files that was not staged to the Pulsar job
// directory (seen on test.galaxyproject.org, 2026-11-20).
const TOOL_FILES_MISSING =
  /tool_files\/[^\n]*no such file|no such file[^\n]*tool_files\//i;

const OUT_OF_MEMORY = [
  // lib/galaxy/jobs/runners/slurm.py OUT_OF_MEMORY_MSG and PROBABLY_OUT_OF_MEMORY_MSG
  /used more memory than it was allocated/i,
  // slurmstepd, both the job accounting and the cgroup task plugin wording
  /exceeded job memory limit/i,
  /oom[-_ ]kill/i,
  /out of memory/i,
  /\bMemoryError\b/,
];

// FAILED_REMOTE_ERROR in lib/galaxy/jobs/runners/pulsar.py: the Pulsar runner's
// generic failure, which is also how an OOM kill shows before Galaxy #24804.
const PULSAR_REMOTE_ERROR =
  /remote job server indicated a problem running or monitoring this job/i;

// lib/galaxy/jobs/runners/pulsar.py: the tool ran, but its outputs could not
// be staged back.
const PULSAR_OUTPUT_COLLECTION_ERROR =
  /failed to find or download one or more job outputs from remote server/i;

// lib/galaxy/jobs/runners/slurm.py and the job wrapper's own runtime limit
const WALLTIME = /maximum allowed (job run|execution) time/i;

const OOM_KILL_METRICS = new Set([
  'memory.events.oom_kill',
  'memory.oom_control.oom_kill',
]);

function errorTexts(job: GalaxyJobDetails): string {
  return [
    job.info,
    job.traceback,
    job.job_stderr,
    job.tool_stderr,
    ...(job.job_messages || []).map((msg) => msg.desc),
  ]
    .filter(Boolean)
    .join('\n');
}

function hasOomKillMetric(job: GalaxyJobDetails): boolean {
  return (job.job_metrics || []).some(
    (metric) =>
      OOM_KILL_METRICS.has(metric.name) && Number(metric.raw_value) > 0
  );
}

/**
 * Most specific first: a job that failed before running (B5) can still carry
 * stderr that matches later rules, and the exit code comes after every
 * message-based rule so that B3 is not reported as exit_code_126.
 */
export function categorizeError(job: GalaxyJobDetails): ErrorCategory {
  const text = errorTexts(job);

  if (COMMAND_LINE_BUILD_ERROR.test(text)) {
    return 'command_line_build_error';
  }

  if (TOOL_FILES_PERMISSION_DENIED.test(text) || job.exit_code === 126) {
    return 'tool_files_permission_denied';
  }

  if (TOOL_FILES_MISSING.test(text)) {
    return 'tool_files_missing';
  }

  if (
    OUT_OF_MEMORY.some((pattern) => pattern.test(text)) ||
    hasOomKillMetric(job)
  ) {
    return 'memory_limit_reached';
  }

  if (PULSAR_REMOTE_ERROR.test(text)) {
    return 'pulsar_remote_error';
  }

  if (PULSAR_OUTPUT_COLLECTION_ERROR.test(text)) {
    return 'pulsar_output_collection_error';
  }

  if (
    WALLTIME.test(text) ||
    text.includes('TimeoutError') ||
    text.includes('timeout')
  ) {
    return 'timeout_error';
  }

  if (text.includes('Permission denied')) {
    return 'permission_error';
  }

  if (text.includes('No such file') || text.includes('File not found')) {
    return 'file_not_found';
  }

  if (job.exit_code) {
    return `exit_code_${job.exit_code}`;
  }

  if ((job.job_messages || []).some((msg) => msg.error_level > 0)) {
    return 'job_message_error';
  }

  return 'unknown_error';
}

export function extractErrorMessage(job: GalaxyJobDetails): string {
  // The tool's stderr first: job_stderr can be non-empty on every job of a
  // destination (Lmod's "module xalt cannot be unloaded" on Stampede3) and
  // would hide the tool's error.
  const stderrs = [job.tool_stderr, job.job_stderr]
    .filter((text): text is string => Boolean(text))
    .map((text) => text.split('\n').filter((line) => line.trim()));
  const traceback = job.traceback || '';
  const jobMessages = job.job_messages || [];

  if (job.info) {
    return job.info;
  }

  if (traceback) {
    const lines = traceback.split('\n');
    const lastLine = lines[lines.length - 1]?.trim();
    if (lastLine) return lastLine;
  }

  for (const lines of stderrs) {
    const errorLine = lines.find(
      (line) =>
        line.toLowerCase().includes('error') ||
        line.toLowerCase().includes('exception') ||
        line.toLowerCase().includes('failed')
    );
    if (errorLine) return errorLine;
  }
  for (const lines of stderrs) {
    if (lines.length > 0) return lines[lines.length - 1];
  }

  const errorMessages = jobMessages.filter((msg) => msg.error_level > 0);
  if (errorMessages.length > 0) {
    return errorMessages[0].desc;
  }

  return `Job failed with exit code ${job.exit_code ?? 'unknown'}`;
}
