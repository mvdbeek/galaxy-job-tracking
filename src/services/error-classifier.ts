import type { GalaxyJobDetails } from './galaxy-client';

// Blocker ids (B3, B5) refer to the Main embedded Pulsar rollout plan.
export type ErrorCategory =
  | 'command_line_build_error'
  | 'tool_files_permission_denied'
  | 'memory_limit_reached'
  | 'timeout_error'
  | 'permission_error'
  | 'file_not_found'
  | `exit_code_${number}`
  | 'job_message_error'
  | 'unknown_error';

// B5. Wording from the rollout plan; not found in Galaxy 26.2 or Pulsar, so
// match loosely.
const COMMAND_LINE_BUILD_ERROR = /error occurred while building command line/i;

// B3. A tool script under tool_files that the job user cannot read or execute.
const TOOL_FILES_PERMISSION_DENIED =
  /tool_files\/[^\n]*permission denied|permission denied[^\n]*tool_files\//i;

const OUT_OF_MEMORY = [
  // lib/galaxy/jobs/runners/slurm.py OUT_OF_MEMORY_MSG and PROBABLY_OUT_OF_MEMORY_MSG
  /used more memory than it was allocated/i,
  // slurmstepd, both the job accounting and the cgroup task plugin wording
  /exceeded job memory limit/i,
  /oom[-_ ]kill/i,
  /out of memory/i,
  /\bMemoryError\b/,
];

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

  if (
    OUT_OF_MEMORY.some((pattern) => pattern.test(text)) ||
    hasOomKillMetric(job)
  ) {
    return 'memory_limit_reached';
  }

  if (text.includes('TimeoutError') || text.includes('timeout')) {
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
  const stderr = job.job_stderr || job.tool_stderr || '';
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

  if (stderr) {
    const lines = stderr.split('\n').filter((line) => line.trim());
    const errorLines = lines.filter(
      (line) =>
        line.toLowerCase().includes('error') ||
        line.toLowerCase().includes('exception') ||
        line.toLowerCase().includes('failed')
    );
    if (errorLines.length > 0) return errorLines[0];
    if (lines.length > 0) return lines[lines.length - 1];
  }

  const errorMessages = jobMessages.filter((msg) => msg.error_level > 0);
  if (errorMessages.length > 0) {
    return errorMessages[0].desc;
  }

  return `Job failed with exit code ${job.exit_code ?? 'unknown'}`;
}
