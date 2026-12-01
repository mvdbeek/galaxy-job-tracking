import {
  galaxyClient,
  type GalaxyJob,
  type GalaxyJobDetails,
  type GalaxyJobMetric,
} from './galaxy-client';
import { database, type JobOutputRecord } from './database';
import { config } from '../config';
import { categorizeError, extractErrorMessage } from './error-classifier';
import { classifyCause, errorSignature } from './error-cause';
import { planWindows } from './job-windows';
import { parseGalaxyDateTime } from '../utils/galaxy-time';
import { DISCOVERED_OUTPUT_PREFIX } from '../utils/output-name';

const CURSOR = 'job-fetcher';
const MINUTE = 60 * 1000;
// Upserts and lookups go to the database in batches of this many jobs.
const BATCH_SIZE = 500;
// Jobs whose details failed to load are retried for this long.
const DETAIL_RETRY_MS = 7 * 24 * 60 * MINUTE;
const DETAIL_RETRY_BATCH = 200;
// Empty outputs this recent get compared, a few tools per run.
const COMPARE_SINCE_MS = 7 * 24 * 60 * MINUTE;
const COMPARE_TOOLS_PER_RUN = 5;

export interface JobFetchResult {
  totalJobsFetched: number;
  errorJobsFound: number;
  newJobsProcessed: number;
  detailsFetched: number;
  comparedJobs: number;
  // Failed jobs that never got a runner, stored without their details.
  undispatchedSkipped: number;
  errors: Array<{ jobId: string; error: string }>;
}

function emptyResult(): JobFetchResult {
  return {
    totalJobsFetched: 0,
    errorJobsFound: 0,
    newJobsProcessed: 0,
    detailsFetched: 0,
    comparedJobs: 0,
    undispatchedSkipped: 0,
    errors: [],
  };
}

function addResult(total: JobFetchResult, part: JobFetchResult): void {
  total.totalJobsFetched += part.totalJobsFetched;
  total.errorJobsFound += part.errorJobsFound;
  total.newJobsProcessed += part.newJobsProcessed;
  total.detailsFetched += part.detailsFetched;
  total.comparedJobs += part.comparedJobs;
  total.undispatchedSkipped += part.undispatchedSkipped;
  total.errors.push(...part.errors);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

function epochMetric(metrics: GalaxyJobMetric[], name: string): Date | null {
  const metric = metrics.find((m) => m.plugin === 'core' && m.name === name);
  const seconds = metric ? Number(metric.raw_value) : NaN;
  return isNaN(seconds) ? null : new Date(seconds * 1000);
}

type OutputRef = { id: string; src: string };

// Dataset id to output name, declared outputs before discovered ones, so a
// capped job still sizes the outputs its tool declares. Library datasets and
// collections, which have no dataset ref, are skipped.
function datasetOutputs(
  outputs: Array<[string, OutputRef | undefined]>
): Map<string, string> {
  const sorted = outputs
    .filter((entry): entry is [string, OutputRef] => entry[1]?.src === 'hda')
    .sort(
      ([a], [b]) =>
        Number(a.startsWith(DISCOVERED_OUTPUT_PREFIX)) -
        Number(b.startsWith(DISCOVERED_OUTPUT_PREFIX))
    );
  const names = new Map<string, string>();
  for (const [name, output] of sorted) {
    if (!names.has(output.id)) {
      names.set(output.id, name);
    }
  }
  return names;
}

export class JobFetcherService {
  private inDetailScope(
    job: Pick<GalaxyJob, 'state' | 'job_runner_name'>
  ): boolean {
    const runner = job.job_runner_name ?? '';
    return (
      job.state === 'error' ||
      (job.state === 'ok' &&
        config.details.runnerPrefixes.some((prefix) =>
          runner.startsWith(prefix)
        ))
    );
  }

  /**
   * Fetches from the stored cursor up to now minus the settle lag, one chunk
   * at a time. The cursor moves past a chunk only once all its jobs are
   * stored, so a failed run is picked up again by the next one.
   */
  async fetchNewJobs(now: Date = new Date()): Promise<JobFetchResult> {
    const result = emptyResult();
    const cursor = await database.getLastProcessedTime(CURSOR);
    const windows = planWindows(cursor, now, {
      settleLagMs: config.polling.settleLagMinutes * MINUTE,
      overlapMs: config.polling.overlapMinutes * MINUTE,
      chunkMs: config.polling.chunkMinutes * MINUTE,
      initialLookbackMs: config.polling.lookbackHours * 60 * MINUTE,
    });

    for (const window of windows) {
      try {
        addResult(
          result,
          await this.fetchJobsForTimeWindow(window.start, window.end)
        );
      } catch (error) {
        console.error(
          `Stopping at ${window.start.toISOString()}, cursor not advanced:`,
          errorMessage(error)
        );
        result.errors.push({ jobId: 'N/A', error: errorMessage(error) });
        break;
      }
      await database.updateLastProcessedTime(CURSOR, window.end);
    }

    addResult(result, await this.retryMissingDetails(now));
    addResult(result, await this.compareEmptyOutputs(now));
    return result;
  }

  /**
   * Stores every terminal job updated in [startTime, endTime]. Throws if the
   * listing or storing fails; a failed detail call is recorded and retried
   * later by retryMissingDetails.
   */
  async fetchJobsForTimeWindow(
    startTime: Date,
    endTime: Date
  ): Promise<JobFetchResult> {
    const result = emptyResult();
    const jobs = await galaxyClient.getTerminalJobsForTimeRange(
      startTime,
      endTime
    );

    result.totalJobsFetched = jobs.length;
    // Tools whose undispatched failures already had details fetched in this
    // window; see the comment where it is used.
    const sampledUndispatched = new Map<
      string,
      {
        cause: string;
        signature: string;
        keyLine: string;
        jobId: string;
      } | null
    >();
    console.log(
      `Fetched ${jobs.length} terminal jobs for time window ${startTime.toISOString()} to ${endTime.toISOString()}`
    );

    for (let i = 0; i < jobs.length; i += BATCH_SIZE) {
      const batch = jobs.slice(i, i + BATCH_SIZE);
      const stored = await database.getStoredJobs(batch.map((job) => job.id));
      await database.upsertJobs(batch);
      result.newJobsProcessed += batch.length;

      for (const job of batch) {
        if (job.state === 'error') {
          result.errorJobsFound++;
        }
        const previous = stored.get(job.id);
        const unchanged =
          previous?.detailsFetchedAt &&
          previous.state === job.state &&
          previous.updatedTime.getTime() ===
            parseGalaxyDateTime(job.update_time).getTime();
        if (!this.inDetailScope(job) || unchanged) {
          continue;
        }
        // A job that failed before a handler gave it a runner (a TPV fail
        // rule, a deleted input) never ran: there is no stderr, metrics or
        // destination. A fail rule can fail thousands of jobs at once, so
        // fetch the message of one per tool per window and store the rest
        // as not dispatched, without requests.
        const dispatched = Boolean(job.job_runner_name);
        if (job.state === 'error' && !dispatched) {
          if (sampledUndispatched.has(job.tool_id)) {
            await database.storeUndispatchedError(
              job.id,
              sampledUndispatched.get(job.tool_id) ?? null
            );
            result.undispatchedSkipped++;
            continue;
          }
          // Null until the sample's details are in, e.g. if the fetch fails.
          sampledUndispatched.set(job.tool_id, null);
        }
        try {
          const error = await this.fetchJobDetails(job, {
            withDestination: dispatched,
          });
          if (!dispatched && error) {
            sampledUndispatched.set(job.tool_id, { ...error, jobId: job.id });
          }
          result.detailsFetched++;
        } catch (error) {
          result.errors.push({ jobId: job.id, error: errorMessage(error) });
          await database.recordDetailsFailure(job.id, errorMessage(error));
          console.error(
            `Failed to fetch details for job ${job.id}:`,
            errorMessage(error)
          );
        }
      }
    }

    return result;
  }

  // Stores the job's details and returns its error's cause and signature,
  // or null for a job that did not fail.
  private async fetchJobDetails(
    job: Pick<GalaxyJob, 'id' | 'state' | 'tool_id' | 'job_runner_name'>,
    { withDestination = true } = {}
  ): Promise<{ cause: string; signature: string; keyLine: string } | null> {
    const response = await galaxyClient.getJobDetails(job.id);
    const details = {
      ...response,
      info: job.state === 'error' ? await this.failureMessage(response) : null,
    };
    const destinationParams = withDestination
      ? await galaxyClient.getJobDestinationParams(job.id)
      : null;
    const metrics = details.job_metrics ?? [];
    const outputIds = datasetOutputs(Object.entries(details.outputs ?? {}));
    const outputs = job.state === 'ok' ? await this.outputSizes(outputIds) : [];
    const errorType = categorizeError(details);
    const errorText = extractErrorMessage(details);
    const texts = [
      details.tool_stderr,
      details.job_stderr,
      details.tool_stdout,
      errorText,
      details.info,
    ];
    const cause = classifyCause({
      runner: job.job_runner_name ?? null,
      errorType,
      texts,
    });
    const { signature, key } = errorSignature(job.tool_id, texts);

    await database.storeJobDetails(job.id, {
      info: details.info,
      destinationParams,
      runStartTime: epochMetric(metrics, 'start_epoch'),
      runEndTime: epochMetric(metrics, 'end_epoch'),
      metrics,
      outputCount: outputIds.size,
      outputs,
      error:
        job.state === 'error'
          ? {
              jobStderr: details.job_stderr || null,
              jobStdout: details.job_stdout || null,
              toolStderr: details.tool_stderr || null,
              toolStdout: details.tool_stdout || null,
              errorType,
              errorMessage: errorText,
              cause: cause.cause,
              causeBasis: cause.basis,
              signature,
              keyLine: key,
            }
          : null,
    });
    return job.state === 'error'
      ? { cause: cause.cause, signature, keyLine: key }
      : null;
  }

  // No job endpoint returns job.info; a failed job's outputs carry it.
  private async failureMessage(
    details: GalaxyJobDetails
  ): Promise<string | null> {
    const output = Object.values(details.outputs ?? {}).find(
      (o) => o.src === 'hda'
    );
    return output ? galaxyClient.getDatasetMiscInfo(output.id) : null;
  }

  /**
   * Sizes of an ok job's output datasets, for the 0-byte-output check: one
   * request per output, for at most config.details.maxOutputs of them.
   */
  private async outputSizes(
    outputIds: Map<string, string>
  ): Promise<JobOutputRecord[]> {
    const records: JobOutputRecord[] = [];
    for (const [id, name] of Array.from(outputIds).slice(
      0,
      config.details.maxOutputs
    )) {
      const dataset = await galaxyClient.getDatasetSummary(id);
      records.push({
        datasetId: id,
        name,
        fileSize: dataset.file_size ?? null,
        state: dataset.state ?? null,
        extension: dataset.extension ?? null,
        deleted: dataset.deleted ?? false,
        purged: dataset.purged ?? false,
      });
    }
    return records;
  }

  /**
   * An empty output on a detail runner may be normal for its tool. Sizes the
   * outputs of the same tool's recent ok jobs on other runners, up to
   * config.details.compareJobs per tool, so getEmptyOutputSummary can show
   * whether they come out empty there too. Costs one request per compared
   * job plus one per output, and nothing while no output is empty.
   */
  private async compareEmptyOutputs(now: Date): Promise<JobFetchResult> {
    const result = emptyResult();
    const prefixes = config.details.runnerPrefixes;
    if (prefixes.length === 0) {
      return result;
    }
    const tools = await database.getToolsWithEmptyOutputs(
      new Date(now.getTime() - COMPARE_SINCE_MS),
      prefixes
    );
    for (const toolId of tools.slice(0, COMPARE_TOOLS_PER_RUN)) {
      const jobIds = await database.getJobsToCompare(
        toolId,
        prefixes,
        config.details.compareJobs
      );
      for (const jobId of jobIds) {
        try {
          const outputs = datasetOutputs(
            (await galaxyClient.getJobOutputs(jobId)).map((output) => [
              output.name,
              output.dataset,
            ])
          );
          await database.storeJobOutputs(
            jobId,
            outputs.size,
            await this.outputSizes(outputs)
          );
          result.comparedJobs++;
        } catch (error) {
          result.errors.push({ jobId, error: errorMessage(error) });
          console.error(
            `Failed to size outputs of job ${jobId} for comparison:`,
            errorMessage(error)
          );
        }
      }
    }
    return result;
  }

  /**
   * Fetches the details of failed jobs on `runner` again, for errors stored
   * before job_stderr and tool_stderr were kept apart. Three requests per
   * job: the job, its first output's misc_info and its destination params.
   */
  async refetchErrors(
    runner: string,
    since: Date,
    onProgress: (done: number, total: number) => void = (): void => {}
  ): Promise<JobFetchResult> {
    const result = emptyResult();
    const jobs = await database.getErrorsWithoutToolStderr(runner, since);
    for (const job of jobs) {
      try {
        await this.fetchJobDetails(job);
        result.detailsFetched++;
      } catch (error) {
        result.errors.push({ jobId: job.id, error: errorMessage(error) });
      }
      onProgress(result.detailsFetched + result.errors.length, jobs.length);
    }
    return result;
  }

  private async retryMissingDetails(now: Date): Promise<JobFetchResult> {
    const result = emptyResult();
    const jobs = await database.getJobsWithFailedDetails(
      new Date(now.getTime() - DETAIL_RETRY_MS),
      DETAIL_RETRY_BATCH
    );
    for (const job of jobs) {
      try {
        await this.fetchJobDetails(job);
        result.detailsFetched++;
      } catch (error) {
        result.errors.push({ jobId: job.id, error: errorMessage(error) });
        await database.recordDetailsFailure(job.id, errorMessage(error));
      }
    }
    return result;
  }

  // Leaves the cursor alone, so backfilling an old range does not rewind it.
  async backfillJobs(
    startTime: Date,
    endTime: Date
  ): Promise<JobFetchResult[]> {
    const results: JobFetchResult[] = [];
    const windowSize = config.polling.chunkMinutes * MINUTE;

    let currentStart = new Date(startTime);

    while (currentStart < endTime) {
      const currentEnd = new Date(
        Math.min(currentStart.getTime() + windowSize, endTime.getTime())
      );

      console.log(
        `Backfilling jobs from ${currentStart.toISOString()} to ${currentEnd.toISOString()}`
      );
      const result = await this.fetchJobsForTimeWindow(
        currentStart,
        currentEnd
      );
      results.push(result);

      currentStart = new Date(currentEnd);
    }

    return results;
  }
}

export const jobFetcher = new JobFetcherService();
