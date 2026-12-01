import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';
import type { PrismaClient } from '@prisma/client';
import { CAUSES, keyLine, normalizeLine, toolBase } from './error-cause';

// Claude's call on error signatures the rules leave unknown. Errors are
// compacted to one signature per tool and normalized key line, the most
// frequent are sent in batches with a short excerpt and the tool's
// outcome statistics, and each verdict is stored, so a signature is never
// sent twice.

const SYSTEM_PROMPT = `You classify why jobs failed on usegalaxy.org, a public Galaxy server that runs bioinformatics tools for many users on several destinations: slurm (local cluster), jetstream2 (cloud, Pulsar), and the HPC Pulsars expanse, stampede3, anvil and vista.

Each cluster is one error signature: failures of one tool (all versions) whose key error line is the same once paths, numbers and quoted values are masked. For each you get the tool, the masked key line, an excerpt of the latest failure's stderr, and outcome counts in the same period: the cluster's failures by runner and tool version, and the tool's ok and error totals by runner and version.

Pick one cause:
- user: the inputs or parameters. Malformed, empty or wrong-format input; a tool's own validation or "not found in the file" style messages; parameter combinations the tool rejects. Typically a minority of the tool's jobs fail and they spread over few histories, while other histories succeed.
- wrapper: the tool wrapper, its container or its dependencies. Bad arguments passed to the program, missing commands or modules, crashes in the wrapper's own scripts, output naming bugs. Typically one tool version fails for most histories while other versions work, on every runner.
- infrastructure: the destination. Storage, network, Pulsar staging, containers that do not start, node problems, lost jobs. Typically the tool fails on one runner and works on others, or many unrelated tools fail on one runner at once.
- resources: memory or wall time limits; the destination's sizing for the tool or an unusually large input.
- unknown: the evidence does not support any of the above, e.g. a bare "Job failed" with no stderr and unremarkable statistics.

Weigh the statistics as heavily as the text: a generic crash that only happens on one runner points to infrastructure, one that happens for every history on one tool version to the wrapper. Prefer unknown to a guess. Give a confidence from 0 to 1 and a reason of at most 25 words naming the decisive evidence.`;

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          cause: { type: 'string', enum: CAUSES.filter((c) => c !== 'admin') },
          confidence: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['id', 'cause', 'confidence', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['verdicts'],
  additionalProperties: false,
};

const EXCERPT_CHARS = 1200;
const EXCERPT_LINES = 25;

type Raw = Record<string, unknown>;

function num(value: unknown): number {
  return typeof value === 'bigint' ? Number(value) : Number(value ?? 0);
}

// What leaves the server: no email addresses, user names in home
// directories or long ids.
export function redact(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\/home\/[^/\s]+/g, '/home/<user>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<id>');
}

// The last lines of the failure, noise and blank lines dropped.
export function excerpt(texts: Array<string | null | undefined>): string {
  const lines = texts
    .filter(Boolean)
    .join('\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(
      (line) =>
        line.trim() !== '' &&
        !/^Note: the module "xalt"|^CernVM-FS: |^Picked up _JAVA_OPTIONS/.test(
          line
        )
    );
  const tail = lines.slice(-EXCERPT_LINES).join('\n');
  return redact(
    tail.length > EXCERPT_CHARS ? tail.slice(-EXCERPT_CHARS) : tail
  );
}

export interface Cluster {
  signature: string;
  toolId: string;
  keyLine: string;
  jobs: number;
  histories: number;
  excerpt: string;
  // "runner: errors" for this signature, and the tool's ok/error per runner
  // and per version over the same period.
  byRunner: Record<string, number>;
  byVersion: Record<string, number>;
  toolByRunner: Record<string, { ok: number; error: number }>;
  toolByVersion: Record<string, { ok: number; error: number }>;
}

/**
 * Signatures the rules left unknown and Claude has not classified, most
 * frequent first, with what the prompt needs about each.
 */
export async function unclassifiedClusters(
  prisma: PrismaClient,
  since: Date,
  limit: number
): Promise<Cluster[]> {
  const rows = await prisma.$queryRaw<Raw[]>`
    SELECT e.signature, COUNT(*) AS jobs,
      COUNT(DISTINCT j.history_id) AS histories,
      MAX(j.updated_time) AS last, j.id AS job_id, j.tool_id
    FROM job_errors e
    JOIN jobs j ON j.id = e.job_id
    LEFT JOIN error_signatures s ON s.signature = e.signature
    WHERE e.cause = 'unknown' AND e.signature IS NOT NULL
      AND s.signature IS NULL AND j.updated_time >= ${since.getTime()}
    GROUP BY e.signature
    ORDER BY jobs DESC
    LIMIT ${limit}`;
  const clusters: Cluster[] = [];
  for (const row of rows) {
    const signature = String(row.signature);
    const toolId = String(row.tool_id);
    const latest = await prisma.jobError.findUniqueOrThrow({
      where: { jobId: String(row.job_id) },
      include: { job: { select: { info: true } } },
    });
    const texts = [
      latest.toolStderr,
      latest.jobStderr,
      latest.toolStdout,
      latest.errorMessage,
      latest.job.info,
    ];
    const split = await prisma.$queryRaw<Raw[]>`
      SELECT COALESCE(j.job_runner_name, '-') AS runner, j.tool_id,
        COUNT(*) AS jobs
      FROM job_errors e JOIN jobs j ON j.id = e.job_id
      WHERE e.signature = ${signature} AND j.updated_time >= ${since.getTime()}
      GROUP BY runner, j.tool_id`;
    const base = toolBase(toolId);
    const tool = await prisma.$queryRaw<Raw[]>`
      SELECT COALESCE(job_runner_name, '-') AS runner, tool_id,
        SUM(state = 'ok') AS ok, SUM(state = 'error') AS error
      FROM jobs
      WHERE (tool_id = ${base} OR (tool_id > ${`${base}/`} AND tool_id < ${`${base}0`}))
        AND updated_time >= ${since.getTime()} AND state IN ('ok', 'error')
      GROUP BY runner, tool_id`;
    const version = (id: unknown): string =>
      String(id).slice(base.length).replace(/^\//, '') || '-';
    const add = (
      into: Record<string, { ok: number; error: number }>,
      key: string,
      r: Raw
    ): void => {
      const entry = (into[key] ??= { ok: 0, error: 0 });
      entry.ok += num(r.ok);
      entry.error += num(r.error);
    };
    const cluster: Cluster = {
      signature,
      toolId: base,
      keyLine: normalizeLine(keyLine(texts)),
      jobs: num(row.jobs),
      histories: num(row.histories),
      excerpt: excerpt(texts),
      byRunner: {},
      byVersion: {},
      toolByRunner: {},
      toolByVersion: {},
    };
    for (const r of split) {
      const runner = String(r.runner);
      cluster.byRunner[runner] = (cluster.byRunner[runner] ?? 0) + num(r.jobs);
      const v = version(r.tool_id);
      cluster.byVersion[v] = (cluster.byVersion[v] ?? 0) + num(r.jobs);
    }
    for (const r of tool) {
      add(cluster.toolByRunner, String(r.runner), r);
      add(cluster.toolByVersion, version(r.tool_id), r);
    }
    clusters.push(cluster);
  }
  return clusters;
}

export interface Verdict {
  signature: string;
  cause: string;
  confidence: number;
  reason: string;
}

export interface ClassifyResult {
  verdicts: Verdict[];
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  refusals: number;
}

// The key from ANTHROPIC_API_KEY_FILE, like GALAXY_API_KEY_FILE; otherwise
// the SDK's own lookup (ANTHROPIC_API_KEY, an `ant auth login` profile).
function client(): Anthropic {
  const file = process.env.ANTHROPIC_API_KEY_FILE;
  return file
    ? new Anthropic({ apiKey: readFileSync(file, 'utf8').trim() })
    : new Anthropic();
}

/**
 * Asks Claude for the cause of each cluster, `batchSize` per request.
 * Verdicts are returned, not stored; see storeVerdicts.
 */
export async function classifyClusters(
  clusters: Cluster[],
  options: { model: string; batchSize: number },
  api: Anthropic = client()
): Promise<ClassifyResult> {
  const result: ClassifyResult = {
    verdicts: [],
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    refusals: 0,
  };
  for (let i = 0; i < clusters.length; i += options.batchSize) {
    const batch = clusters.slice(i, i + options.batchSize);
    const payload = batch.map((c, id) => ({
      id,
      tool: c.toolId,
      key_line: c.keyLine,
      failures: c.jobs,
      histories: c.histories,
      failures_by_runner: c.byRunner,
      failures_by_version: c.byVersion,
      tool_by_runner: c.toolByRunner,
      tool_by_version: c.toolByVersion,
      excerpt: c.excerpt,
    }));
    const response = await api.beta.messages.create({
      model: options.model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: OUTPUT_SCHEMA },
      },
      system: [
        {
          type: 'text',
          text: SYSTEM_PROMPT,
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [
        {
          role: 'user',
          content: `Classify these ${batch.length} error clusters:\n${JSON.stringify(payload)}`,
        },
      ],
    });
    result.requests++;
    result.inputTokens += response.usage.input_tokens;
    result.cachedInputTokens += response.usage.cache_read_input_tokens ?? 0;
    result.outputTokens += response.usage.output_tokens;
    if (response.stop_reason === 'refusal') {
      result.refusals++;
      continue;
    }
    const text = response.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    const parsed = JSON.parse(text) as {
      verdicts: Array<{
        id: number;
        cause: string;
        confidence: number;
        reason: string;
      }>;
    };
    for (const v of parsed.verdicts) {
      const cluster = batch[v.id];
      if (!cluster || !(CAUSES as readonly string[]).includes(v.cause)) {
        continue;
      }
      result.verdicts.push({
        signature: cluster.signature,
        cause: v.cause,
        confidence: Math.min(Math.max(v.confidence, 0), 1),
        reason: v.reason.slice(0, 300),
      });
    }
  }
  return result;
}

export async function storeVerdicts(
  prisma: PrismaClient,
  clusters: Cluster[],
  verdicts: Verdict[],
  model: string
): Promise<void> {
  const bySignature = new Map(clusters.map((c) => [c.signature, c]));
  await prisma.$transaction(
    verdicts.map((v) => {
      const cluster = bySignature.get(v.signature);
      const data = {
        toolId: cluster?.toolId ?? '',
        keyLine: cluster?.keyLine ?? '',
        cause: v.cause,
        confidence: v.confidence,
        reason: v.reason,
        model,
      };
      return prisma.errorSignature.upsert({
        where: { signature: v.signature },
        update: data,
        create: { signature: v.signature, ...data },
      });
    })
  );
}
