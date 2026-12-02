import type { PrismaClient } from '@prisma/client';
import { createPrismaClient, enableWal } from './sqlite';
import type { GalaxyJob, GalaxyJobMetric } from './galaxy-client';
import { parseGalaxyDateTime } from '../utils/galaxy-time';
import { declaredOutputName } from '../utils/output-name';

export interface JobOutputRecord {
  datasetId: string;
  name: string;
  fileSize: number | null;
  state: string | null;
  extension: string | null;
  deleted: boolean;
  purged: boolean;
}

// Unfinished jobs of one state, runner and tool in a queue snapshot.
export interface QueueGroup {
  state: string;
  runner: string | null;
  toolId: string;
  jobs: number;
  staleJobs: number;
  histories: number;
  oldestUpdateTime: Date;
  oldestCreateTime: Date;
  oldestJobId: string;
  // Null in snapshots taken before unsubmitted jobs were counted.
  unsubmittedJobs: number | null;
  oldestUnsubmittedTime: Date | null;
}

export interface DashboardEventRecord {
  id: number;
  time: Date;
  label: string;
  // Sections that start at this event by default.
  sections: string[];
}

// A stored job, shaped like the listing for fetching its details again.
export interface DetailJob {
  id: string;
  state: string;
  tool_id: string;
  job_runner_name: string | null;
}

const DETAIL_JOB_SELECT = {
  id: true,
  state: true,
  toolId: true,
  jobRunnerName: true,
} as const;

function toDetailJob(job: {
  id: string;
  state: string;
  toolId: string;
  jobRunnerName: string | null;
}): DetailJob {
  return {
    id: job.id,
    state: job.state,
    tool_id: job.toolId,
    job_runner_name: job.jobRunnerName,
  };
}

export class DatabaseService {
  private prisma: PrismaClient;

  constructor() {
    this.prisma = createPrismaClient();
  }

  async connect(): Promise<void> {
    await this.prisma.$connect();
    try {
      const mode = await enableWal(this.prisma);
      if (mode !== 'wal') {
        console.warn(`SQLite journal mode is ${mode}, not wal`);
      }
    } catch (error) {
      // Needs a moment without other connections; the next start retries.
      console.warn('Could not switch SQLite to WAL:', error);
    }
  }

  async disconnect(): Promise<void> {
    await this.prisma.$disconnect();
  }

  async upsertJobs(jobs: GalaxyJob[]): Promise<void> {
    await this.prisma.$transaction(
      jobs.map((job) => {
        // user_email from the admin view is deliberately not stored.
        const fields = {
          toolVersion: job.tool_version ?? null,
          state: job.state,
          updatedTime: parseGalaxyDateTime(job.update_time),
          exitCode: job.exit_code ?? null,
          traceback: job.traceback ?? null,
          commandLine: job.command_line ?? null,
          handler: job.handler ?? null,
          jobRunnerName: job.job_runner_name ?? null,
          externalId: job.external_id ?? null,
          destination: job.destination_id ?? null,
        };
        return this.prisma.job.upsert({
          where: { id: job.id },
          update: fields,
          create: {
            ...fields,
            id: job.id,
            toolId: job.tool_id,
            createdTime: parseGalaxyDateTime(job.create_time),
            historyId: job.history_id ?? null,
            userId: job.user_id ?? null,
          },
        });
      })
    );
  }

  // State and update time as last stored, and whether details were fetched
  // since, so re-reading an overlapping window does not refetch them.
  async getStoredJobs(
    ids: string[]
  ): Promise<
    Map<
      string,
      { state: string; updatedTime: Date; detailsFetchedAt: Date | null }
    >
  > {
    const rows = await this.prisma.job.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        state: true,
        updatedTime: true,
        detailsFetchedAt: true,
      },
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  async recordDetailsFailure(jobId: string, error: string): Promise<void> {
    await this.prisma.job.update({
      where: { id: jobId },
      data: { detailsError: error },
    });
  }

  /**
   * A failed job that never got a runner, stored without fetching its
   * details: marked as fetched so it is not retried, with an error row so
   * it is counted. Its message is unknown; the same tool's other
   * undispatched failures in that window include one with details.
   */
  async storeUndispatchedError(
    jobId: string,
    // Taken from the job of the same tool whose details were fetched in the
    // same window, if any.
    sampled: {
      cause: string;
      signature: string;
      keyLine: string;
      jobId: string;
    } | null
  ): Promise<void> {
    const error = {
      jobStderr: null,
      jobStdout: null,
      toolStderr: null,
      toolStdout: null,
      errorType: 'not_dispatched',
      errorMessage: null,
      cause: sampled?.cause ?? 'unknown',
      causeBasis: sampled ? `sampled:${sampled.jobId}` : 'not-dispatched',
      signature: sampled?.signature ?? null,
      keyLine: sampled?.keyLine ?? null,
    };
    await this.prisma.$transaction([
      this.prisma.job.update({
        where: { id: jobId },
        data: { detailsFetchedAt: new Date(), detailsError: null },
      }),
      this.prisma.jobError.upsert({
        where: { jobId },
        update: error,
        create: { jobId, ...error },
      }),
    ]);
  }

  async getJobsWithFailedDetails(
    since: Date,
    limit: number
  ): Promise<DetailJob[]> {
    const jobs = await this.prisma.job.findMany({
      where: {
        detailsFetchedAt: null,
        detailsError: { not: null },
        updatedTime: { gte: since },
      },
      select: DETAIL_JOB_SELECT,
      orderBy: { updatedTime: 'asc' },
      take: limit,
    });
    return jobs.map(toDetailJob);
  }

  /**
   * Failed jobs on a runner whose error was stored without tool_stderr: before
   * the streams were kept apart, or because the tool wrote none.
   */
  async getErrorsWithoutToolStderr(
    runner: string,
    since: Date
  ): Promise<DetailJob[]> {
    const jobs = await this.prisma.job.findMany({
      where: {
        state: 'error',
        jobRunnerName: runner,
        updatedTime: { gte: since },
        jobErrors: { some: { toolStderr: null } },
      },
      select: DETAIL_JOB_SELECT,
      orderBy: { updatedTime: 'asc' },
    });
    return jobs.map(toDetailJob);
  }

  /**
   * Replaces whatever an earlier fetch stored for this job, so a job seen
   * again in an overlapping window is not counted twice.
   */
  async storeJobDetails(
    jobId: string,
    details: {
      info: string | null;
      destinationParams: Record<string, unknown> | null;
      runStartTime: Date | null;
      runEndTime: Date | null;
      metrics: GalaxyJobMetric[];
      outputCount: number;
      outputs: JobOutputRecord[];
      error: {
        jobStderr: string | null;
        jobStdout: string | null;
        toolStderr: string | null;
        toolStdout: string | null;
        errorType: string;
        errorMessage: string;
        cause: string;
        causeBasis: string;
        signature: string;
        keyLine: string;
      } | null;
    }
  ): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.job.update({
        where: { id: jobId },
        data: {
          info: details.info,
          destinationParams: details.destinationParams
            ? JSON.stringify(details.destinationParams)
            : null,
          runStartTime: details.runStartTime,
          runEndTime: details.runEndTime,
          detailsFetchedAt: new Date(),
          detailsError: null,
          outputCount: details.outputCount,
        },
      }),
      this.prisma.jobMetric.deleteMany({ where: { jobId } }),
      this.prisma.jobMetric.createMany({
        data: details.metrics.map((metric) => ({
          jobId,
          metricType: metric.plugin,
          metricName: metric.name,
          metricValue: metric.raw_value,
          metricUnit: this.extractUnit(metric.value) || null,
        })),
      }),
      ...this.replaceOutputs(jobId, details.outputs),
      details.error
        ? this.prisma.jobError.upsert({
            where: { jobId },
            update: details.error,
            create: { jobId, ...details.error },
          })
        : this.prisma.jobError.deleteMany({ where: { jobId } }),
    ]);
  }

  // Sizes of a job compared with an empty output, without its details.
  async storeJobOutputs(
    jobId: string,
    outputCount: number,
    outputs: JobOutputRecord[]
  ): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.job.update({ where: { id: jobId }, data: { outputCount } }),
      ...this.replaceOutputs(jobId, outputs),
    ]);
  }

  private replaceOutputs(
    jobId: string,
    outputs: JobOutputRecord[]
  ): [
    ReturnType<PrismaClient['jobOutput']['deleteMany']>,
    ReturnType<PrismaClient['jobOutput']['createMany']>,
  ] {
    return [
      this.prisma.jobOutput.deleteMany({ where: { jobId } }),
      this.prisma.jobOutput.createMany({
        data: outputs.map((output) => ({
          ...output,
          jobId,
          fileSize: output.fileSize === null ? null : BigInt(output.fileSize),
        })),
      }),
    ];
  }

  // Tools with an empty ok output on one of these runners since then.
  async getToolsWithEmptyOutputs(
    since: Date,
    runnerPrefixes: string[]
  ): Promise<string[]> {
    const jobs = await this.prisma.job.findMany({
      where: {
        state: 'ok',
        updatedTime: { gte: since },
        OR: runnerPrefixes.map((prefix) => ({
          jobRunnerName: { startsWith: prefix },
        })),
        jobOutputs: { some: { state: 'ok', fileSize: BigInt(0) } },
      },
      select: { toolId: true },
      distinct: ['toolId'],
    });
    return jobs.map((job) => job.toolId);
  }

  /**
   * Recent ok jobs of this tool on any other runner whose outputs have not
   * been sized yet, so that at most `limit` of them are ever compared.
   */
  async getJobsToCompare(
    toolId: string,
    runnerPrefixes: string[],
    limit: number
  ): Promise<string[]> {
    const otherRunner = {
      toolId,
      state: 'ok',
      jobRunnerName: { not: null },
      NOT: runnerPrefixes.map((prefix) => ({
        jobRunnerName: { startsWith: prefix },
      })),
    };
    const compared = await this.prisma.job.count({
      where: { ...otherRunner, outputCount: { not: null } },
    });
    if (compared >= limit) {
      return [];
    }
    const jobs = await this.prisma.job.findMany({
      where: { ...otherRunner, outputCount: null },
      select: { id: true },
      orderBy: { updatedTime: 'desc' },
      take: limit - compared,
    });
    return jobs.map((job) => job.id);
  }

  private extractUnit(valueString: string): string | undefined {
    const unitMatch = valueString.match(/([a-zA-Z%]+)$/);
    return unitMatch ? unitMatch[1] : undefined;
  }

  async getLastProcessedTime(processingType: string): Promise<Date | null> {
    const status = await this.prisma.processingStatus.findUnique({
      where: { processingType },
    });
    return status?.lastProcessedTime || null;
  }

  async updateLastProcessedTime(
    processingType: string,
    time: Date
  ): Promise<void> {
    await this.prisma.processingStatus.upsert({
      where: { processingType },
      update: { lastProcessedTime: time },
      create: {
        processingType,
        lastProcessedTime: time,
      },
    });
  }

  async getJobErrorStatistics(
    startTime: Date,
    endTime: Date,
    toolId?: string
  ): Promise<{
    totalJobs: number;
    errorJobs: number;
    errorRate: number;
    topErrors: Array<{ errorType: string; count: number }>;
  }> {
    const whereClause = {
      createdTime: {
        gte: startTime,
        lte: endTime,
      },
      ...(toolId && { toolId }),
    };

    const [totalJobs, errorJobs, topErrors] = await Promise.all([
      this.prisma.job.count({ where: whereClause }),
      this.prisma.job.count({
        where: { ...whereClause, state: 'error' },
      }),
      this.prisma.jobError.groupBy({
        by: ['errorType'],
        where: {
          job: whereClause,
        },
        _count: { errorType: true },
        orderBy: { _count: { errorType: 'desc' } },
        take: 10,
      }),
    ]);

    const errorRate = totalJobs > 0 ? errorJobs / totalJobs : 0;

    return {
      totalJobs,
      errorJobs,
      errorRate,
      topErrors: topErrors.map((error) => ({
        errorType: error.errorType || 'Unknown',
        count: error._count.errorType,
      })),
    };
  }

  // Terminal jobs by runner and state, by update (finish) time.
  async getRunnerSummary(
    start: Date,
    end: Date
  ): Promise<
    Array<{
      runner: string | null;
      state: string;
      jobs: number;
      detailed: number;
    }>
  > {
    const where = { updatedTime: { gte: start, lte: end } };
    const [all, detailed] = await Promise.all([
      this.prisma.job.groupBy({
        by: ['jobRunnerName', 'state'],
        where,
        _count: { _all: true },
      }),
      this.prisma.job.groupBy({
        by: ['jobRunnerName', 'state'],
        where: { ...where, detailsFetchedAt: { not: null } },
        _count: { _all: true },
      }),
    ]);
    const key = (row: {
      jobRunnerName: string | null;
      state: string;
    }): string => `${row.jobRunnerName}\t${row.state}`;
    const detailedCounts = new Map(
      detailed.map((row) => [key(row), row._count._all])
    );
    return all
      .map((row) => ({
        runner: row.jobRunnerName,
        state: row.state,
        jobs: row._count._all,
        detailed: detailedCounts.get(key(row)) ?? 0,
      }))
      .sort((a, b) => b.jobs - a.jobs);
  }

  /**
   * B2: ok jobs with an empty output, per runner and tool, against the ok
   * jobs whose outputs were sized. Only tools with at least one empty output
   * are returned.
   */
  /**
   * Per tool output with an empty ok dataset in any sized job, how often it
   * was empty on each runner. A deferred or discarded dataset has no file;
   * only ok ones count.
   */
  async getEmptyOutputSummary(
    start: Date,
    end: Date
  ): Promise<
    Array<{
      toolId: string;
      output: string;
      runner: string | null;
      sizedJobs: number;
      emptyJobs: number;
    }>
  > {
    const jobs = await this.prisma.job.findMany({
      where: {
        state: 'ok',
        updatedTime: { gte: start, lte: end },
        jobOutputs: { some: {} },
      },
      select: {
        toolId: true,
        jobRunnerName: true,
        jobOutputs: { select: { name: true, fileSize: true, state: true } },
      },
    });

    const groups = new Map<
      string,
      {
        toolId: string;
        output: string;
        runner: string | null;
        sizedJobs: number;
        emptyJobs: number;
      }
    >();
    for (const job of jobs) {
      const empty = new Map<string, boolean>();
      for (const output of job.jobOutputs) {
        const name = declaredOutputName(output.name);
        const isEmpty = output.state === 'ok' && output.fileSize === BigInt(0);
        empty.set(name, (empty.get(name) ?? false) || isEmpty);
      }
      for (const [output, isEmpty] of empty) {
        const key = `${job.toolId}\t${output}\t${job.jobRunnerName}`;
        const group = groups.get(key) ?? {
          toolId: job.toolId,
          output,
          runner: job.jobRunnerName,
          sizedJobs: 0,
          emptyJobs: 0,
        };
        group.sizedJobs++;
        group.emptyJobs += isEmpty ? 1 : 0;
        groups.set(key, group);
      }
    }

    const withEmpty = new Set(
      Array.from(groups.values())
        .filter((group) => group.emptyJobs > 0)
        .map((group) => `${group.toolId}\t${group.output}`)
    );
    return Array.from(groups.values())
      .filter((group) => withEmpty.has(`${group.toolId}\t${group.output}`))
      .sort(
        (a, b) =>
          a.toolId.localeCompare(b.toolId) ||
          a.output.localeCompare(b.output) ||
          (a.runner ?? '').localeCompare(b.runner ?? '')
      );
  }

  async storeJobAggregate(
    timeWindow: Date,
    toolId: string,
    handler: string | null,
    destination: string | null,
    successCount: number,
    errorCount: number
  ): Promise<void> {
    const totalCount = successCount + errorCount;
    const errorRate = totalCount > 0 ? errorCount / totalCount : 0;

    await this.prisma.jobAggregate.upsert({
      where: {
        unique_aggregate: {
          timeWindow,
          toolId,
          handler: handler || 'unknown',
          destination: destination || 'unknown',
        },
      },
      update: {
        successCount,
        errorCount,
        totalCount,
        errorRate,
      },
      create: {
        timeWindow,
        toolId,
        handler: handler || 'unknown',
        destination: destination || 'unknown',
        successCount,
        errorCount,
        totalCount,
        errorRate,
      },
    });
  }

  // The groups and the cursor together, so a snapshot is stored whole or
  // not at all and its time is known even when no job was unfinished.
  // Listed by listDashboardEvents in dashboard/queries.ts.
  async addDashboardEvent(
    time: Date,
    label: string,
    sections: string[]
  ): Promise<number> {
    const event = await this.prisma.dashboardEvent.create({
      data: {
        time,
        label,
        sections: sections.length > 0 ? sections.join(',') : null,
      },
    });
    return event.id;
  }

  /**
   * Events imported from git, keyed on their source: new ones are added and
   * known ones get the time and label again, keeping any sections set on
   * them since. Returns how many were added.
   */
  async upsertImportedEvents(
    events: Array<{
      source: string;
      time: Date;
      label: string;
      url: string | null;
    }>
  ): Promise<number> {
    const known = new Set(
      (
        await this.prisma.dashboardEvent.findMany({
          where: { source: { in: events.map((e) => e.source) } },
          select: { source: true },
        })
      ).map((e) => e.source)
    );
    await this.prisma.$transaction(
      events.map((event) =>
        this.prisma.dashboardEvent.upsert({
          where: { source: event.source },
          update: { time: event.time, label: event.label, url: event.url },
          create: event,
        })
      )
    );
    return events.filter((e) => !known.has(e.source)).length;
  }

  async setDashboardEventSections(
    id: number,
    sections: string[]
  ): Promise<boolean> {
    const { count } = await this.prisma.dashboardEvent.updateMany({
      where: { id },
      data: { sections: sections.length > 0 ? sections.join(',') : null },
    });
    return count > 0;
  }

  async removeDashboardEvent(id: number): Promise<boolean> {
    const { count } = await this.prisma.dashboardEvent.deleteMany({
      where: { id },
    });
    return count > 0;
  }

  async storeQueueSnapshot(
    takenAt: Date,
    groups: QueueGroup[],
    cursor: string
  ): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.queueSnapshot.createMany({
        data: groups.map((group) => ({ ...group, takenAt })),
      }),
      this.prisma.processingStatus.upsert({
        where: { processingType: cursor },
        update: { lastProcessedTime: takenAt },
        create: { processingType: cursor, lastProcessedTime: takenAt },
      }),
    ]);
  }

  // When the latest snapshot that found unfinished jobs was taken, at or
  // before `at`.
  async getQueueSnapshotTime(at: Date): Promise<Date | null> {
    const latest = await this.prisma.queueSnapshot.findFirst({
      where: { takenAt: { lte: at } },
      orderBy: { takenAt: 'desc' },
      select: { takenAt: true },
    });
    return latest?.takenAt ?? null;
  }

  async getQueueGroups(takenAt: Date): Promise<QueueGroup[]> {
    return this.prisma.queueSnapshot.findMany({
      where: { takenAt },
      select: {
        state: true,
        runner: true,
        toolId: true,
        jobs: true,
        staleJobs: true,
        histories: true,
        oldestUpdateTime: true,
        oldestCreateTime: true,
        oldestJobId: true,
        unsubmittedJobs: true,
        oldestUnsubmittedTime: true,
      },
    });
  }
}

export const database = new DatabaseService();
