import type { PrismaClient } from '@prisma/client';
import { classifyCause, errorSignature } from './error-cause';

const PAGE = 1000;
// A not_dispatched error takes the cause of the same tool's sampled
// undispatched error within this distance; see job-fetcher.
const SAMPLE_WINDOW_MS = 2 * 60 * 60 * 1000;

interface Sample {
  time: number;
  jobId: string;
  cause: string;
  signature: string;
  keyLine: string;
}

/**
 * Recomputes every stored error's cause, basis and signature from what is
 * in the database, without Galaxy requests: for rows stored before causes
 * were kept, and after the rules change. Returns the count per cause.
 */
export async function reclassifyErrors(
  prisma: PrismaClient,
  onProgress: (done: number) => void = (): void => {}
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const samples = new Map<string, Sample[]>();
  const pending: Array<{ id: number; toolId: string; time: number }> = [];
  let cursor = 0;
  let done = 0;
  for (;;) {
    const rows = await prisma.jobError.findMany({
      where: { id: { gt: cursor } },
      orderBy: { id: 'asc' },
      take: PAGE,
      include: {
        job: {
          select: {
            toolId: true,
            jobRunnerName: true,
            info: true,
            updatedTime: true,
          },
        },
      },
    });
    if (rows.length === 0) {
      break;
    }
    cursor = rows[rows.length - 1].id;
    const updates: Array<ReturnType<typeof prisma.jobError.update>> = [];
    for (const row of rows) {
      if (row.errorType === 'not_dispatched') {
        pending.push({
          id: row.id,
          toolId: row.job.toolId,
          time: row.job.updatedTime.getTime(),
        });
        continue;
      }
      const texts = [
        row.toolStderr,
        row.jobStderr,
        row.toolStdout,
        row.errorMessage,
        row.job.info,
      ];
      const cause = classifyCause({
        runner: row.job.jobRunnerName,
        errorType: row.errorType,
        texts,
      });
      const { signature, key } = errorSignature(row.job.toolId, texts);
      counts[cause.cause] = (counts[cause.cause] ?? 0) + 1;
      if (!row.job.jobRunnerName) {
        const list = samples.get(row.job.toolId) ?? [];
        list.push({
          time: row.job.updatedTime.getTime(),
          jobId: row.jobId,
          cause: cause.cause,
          signature,
          keyLine: key,
        });
        samples.set(row.job.toolId, list);
      }
      updates.push(
        prisma.jobError.update({
          where: { id: row.id },
          data: {
            cause: cause.cause,
            causeBasis: cause.basis,
            signature,
            keyLine: key,
          },
        })
      );
    }
    await prisma.$transaction(updates);
    done += rows.length;
    onProgress(done);
  }

  // Errors stored without details: the nearest sample of the same tool.
  for (let i = 0; i < pending.length; i += PAGE) {
    const updates = pending.slice(i, i + PAGE).map((row) => {
      let best: Sample | null = null;
      for (const sample of samples.get(row.toolId) ?? []) {
        const distance = Math.abs(sample.time - row.time);
        if (
          distance <= SAMPLE_WINDOW_MS &&
          (!best || distance < Math.abs(best.time - row.time))
        ) {
          best = sample;
        }
      }
      const cause = best?.cause ?? 'unknown';
      counts[cause] = (counts[cause] ?? 0) + 1;
      return prisma.jobError.update({
        where: { id: row.id },
        data: {
          cause,
          causeBasis: best ? `sampled:${best.jobId}` : 'not-dispatched',
          signature: best?.signature ?? null,
          keyLine: best?.keyLine ?? null,
        },
      });
    });
    await prisma.$transaction(updates);
  }
  return counts;
}
