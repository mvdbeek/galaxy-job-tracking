import { PrismaClient } from '@prisma/client';
import type { GalaxyJob, GalaxyJobMetric } from './galaxy-client';
import { parseGalaxyDateTime } from '../utils/galaxy-time';

export interface JobOutputRecord {
  datasetId: string;
  name: string;
  fileSize: number | null;
  state: string | null;
  extension: string | null;
  deleted: boolean;
  purged: boolean;
}

export class DatabaseService {
  private prisma: PrismaClient;

  constructor() {
    this.prisma = new PrismaClient();
  }

  async connect(): Promise<void> {
    await this.prisma.$connect();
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

  async getJobsWithFailedDetails(
    since: Date,
    limit: number
  ): Promise<Array<{ id: string; state: string }>> {
    return this.prisma.job.findMany({
      where: {
        detailsFetchedAt: null,
        detailsError: { not: null },
        updatedTime: { gte: since },
      },
      select: { id: true, state: true },
      orderBy: { updatedTime: 'asc' },
      take: limit,
    });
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
        stderr: string | null;
        stdout: string | null;
        errorType: string;
        errorMessage: string;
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
      this.prisma.jobOutput.deleteMany({ where: { jobId } }),
      this.prisma.jobOutput.createMany({
        data: details.outputs.map((output) => ({
          ...output,
          jobId,
          fileSize: output.fileSize === null ? null : BigInt(output.fileSize),
        })),
      }),
      details.error
        ? this.prisma.jobError.upsert({
            where: { jobId },
            update: details.error,
            create: { jobId, ...details.error },
          })
        : this.prisma.jobError.deleteMany({ where: { jobId } }),
    ]);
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
  async getEmptyOutputSummary(
    start: Date,
    end: Date
  ): Promise<
    Array<{
      runner: string | null;
      toolId: string;
      sizedJobs: number;
      emptyJobs: number;
      emptyOutputs: number;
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
        jobOutputs: { select: { fileSize: true, state: true } },
      },
    });

    const groups = new Map<
      string,
      {
        runner: string | null;
        toolId: string;
        sizedJobs: number;
        emptyJobs: number;
        emptyOutputs: number;
      }
    >();
    for (const job of jobs) {
      const key = `${job.jobRunnerName}\t${job.toolId}`;
      const group = groups.get(key) ?? {
        runner: job.jobRunnerName,
        toolId: job.toolId,
        sizedJobs: 0,
        emptyJobs: 0,
        emptyOutputs: 0,
      };
      // A deferred or discarded dataset has no file; only ok ones count.
      const empty = job.jobOutputs.filter(
        (output) => output.state === 'ok' && output.fileSize === BigInt(0)
      ).length;
      group.sizedJobs++;
      group.emptyJobs += empty > 0 ? 1 : 0;
      group.emptyOutputs += empty;
      groups.set(key, group);
    }
    return Array.from(groups.values())
      .filter((group) => group.emptyJobs > 0)
      .sort((a, b) => b.emptyJobs - a.emptyJobs);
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
}

export const database = new DatabaseService();
