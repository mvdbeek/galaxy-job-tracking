import { createHash } from 'node:crypto';

// Why a job failed, as opposed to how (error-classifier's error_type):
// - user: the inputs or parameters (deleted or malformed input, a tool's own
//   validation message)
// - wrapper: the tool wrapper or its container (bad arguments, missing
//   commands or modules, command line build errors)
// - infrastructure: the destination (Pulsar, storage, containers, nodes)
// - resources: memory or wall time; a TPV sizing problem or a huge input
// - admin: refused by a TPV rule before running
// - unknown: none of the rules say
export const CAUSES = [
  'user',
  'wrapper',
  'infrastructure',
  'resources',
  'admin',
  'unknown',
] as const;
export type Cause = (typeof CAUSES)[number];

export interface CauseInput {
  runner: string | null;
  errorType: string | null;
  // tool_stderr, job_stderr, tool_stdout, the error message and job info.
  texts: Array<string | null | undefined>;
}

export interface CauseResult {
  cause: Cause;
  // The rule that decided, e.g. "message:disk-quota", so a classification
  // can always be explained.
  basis: string;
}

interface Rule {
  id: string;
  cause: Cause;
  pattern: RegExp;
}

// Checked in order; the first match wins. Infrastructure and wrapper
// messages come before user ones, since a tool's usage text after a wrapper
// error would otherwise read like a user mistake.
const RULES: Rule[] = [
  {
    id: 'disk-quota',
    cause: 'infrastructure',
    pattern: /disk quota exceeded|no space left on device/i,
  },
  {
    id: 'stale-handle',
    cause: 'infrastructure',
    pattern: /stale file handle/i,
  },
  {
    id: 'container',
    cause: 'infrastructure',
    pattern:
      /container creation failed|while checking container encryption|FATAL:\s+(?:could not open image|container)/i,
  },
  {
    id: 'remote-server',
    cause: 'infrastructure',
    pattern:
      /remote job server|failed to communicate with remote|pulsar.*(?:failed|error)/i,
  },
  {
    id: 'io',
    cause: 'infrastructure',
    pattern:
      /input\/output error|transport endpoint is not connected|cannot allocate memory|connection (?:refused|reset by peer)|node fail/i,
  },
  {
    id: 'command-line',
    cause: 'wrapper',
    pattern: /error occurred while building command line/i,
  },
  {
    id: 'bad-arguments',
    cause: 'wrapper',
    pattern:
      /unrecognized arguments?|no such option|unexpected keyword argument|unknown option/i,
  },
  {
    id: 'missing-dependency',
    cause: 'wrapper',
    pattern:
      /command not found|ModuleNotFoundError|ImportError|cannot find (?:the )?(?:Rscript|python|java)|GLIBC_|undefined symbol|exec format error/i,
  },
  {
    id: 'deleted-input',
    cause: 'user',
    pattern: /was deleted before the job started/i,
  },
  {
    id: 'bad-input',
    cause: 'user',
    pattern:
      /malformed|duplicate 'row\.names'|please specify|not found in the file|is not a valid (?:fasta|fastq|bam|sam|vcf)|unknown file format|input file is empty|no sequences (?:found|in)/i,
  },
  {
    id: 'memory',
    cause: 'resources',
    pattern:
      /used more memory than it was allocated|out of memory|oom-kill|MemoryError|memory allocation failed|malloc of size|realloc for size/i,
  },
  {
    id: 'walltime',
    cause: 'resources',
    pattern: /ran longer than the maximum allowed/i,
  },
];

const TYPE_RULES: Record<string, Cause> = {
  pulsar_remote_error: 'infrastructure',
  pulsar_output_collection_error: 'infrastructure',
  tool_files_permission_denied: 'infrastructure',
  tool_files_missing: 'infrastructure',
  command_line_build_error: 'wrapper',
  memory_limit_reached: 'resources',
  timeout_error: 'resources',
};

export function classifyCause(input: CauseInput): CauseResult {
  const text = input.texts.filter(Boolean).join('\n');
  // Failed before a handler gave it a runner: a TPV rule, or a deleted input.
  if (!input.runner) {
    if (/was deleted before the job started/i.test(text)) {
      return { cause: 'user', basis: 'message:deleted-input' };
    }
    return { cause: 'admin', basis: 'not-dispatched' };
  }
  if (input.errorType && TYPE_RULES[input.errorType]) {
    return {
      cause: TYPE_RULES[input.errorType],
      basis: `type:${input.errorType}`,
    };
  }
  for (const rule of RULES) {
    if (rule.pattern.test(text)) {
      return { cause: rule.cause, basis: `message:${rule.id}` };
    }
  }
  return { cause: 'unknown', basis: 'none' };
}

// Lines every job on some destination prints, which say nothing about the
// failure.
const NOISE = [
  /^Note: the module "xalt" cannot be unloaded/,
  /^CernVM-FS: /,
  /^Picked up _JAVA_OPTIONS/,
  /setlocale: LC_ALL: cannot change locale/,
  // Warnings that precede the real error.
  /OS reports request to set locale/,
  /SyntaxWarning: invalid escape sequence/,
  /^\[WARNING\]/,
  /^\s*$/,
];

const KEY_LINE =
  /error|exception|fatal|failed|failure|unrecognized|not found|denied|killed|terminated|invalid|cannot|could not|no such/i;

/**
 * The line that best names the failure: the first error-like line of the
 * tool's stderr, then the job's, then the message; else the last line. Noise
 * that every job on a destination prints is skipped.
 */
export function keyLine(texts: Array<string | null | undefined>): string {
  const lines = texts.map((text) =>
    (text ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !NOISE.some((noise) => noise.test(line)))
  );
  for (const source of lines) {
    const hit = source.find((line) => KEY_LINE.test(line));
    if (hit) {
      return hit;
    }
  }
  for (const source of lines) {
    if (source.length > 0) {
      return source[source.length - 1];
    }
  }
  return '(no message)';
}

// Variable parts (paths, numbers, ids, quoted values) masked, so the same
// failure on different inputs gets the same signature.
export function normalizeLine(line: string): string {
  return line
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/(?:\/[\w.@%+=:,-]+)+\/?/g, '<path>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/'[^']*'|"[^"]*"/g, '<s>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

// A Tool Shed id without its version; other ids as they are.
export function toolBase(toolId: string): string {
  return toolId.includes('/repos/') ? toolId.replace(/\/[^/]+$/, '') : toolId;
}

export function errorSignature(
  toolId: string,
  texts: Array<string | null | undefined>
): { signature: string; key: string } {
  const key = normalizeLine(keyLine(texts));
  const signature = createHash('sha1')
    .update(`${toolBase(toolId)}\n${key}`)
    .digest('hex')
    .slice(0, 16);
  return { signature, key };
}
