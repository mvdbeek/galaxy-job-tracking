import createClient from 'openapi-fetch';
import type { paths } from '../types/galaxy-api';
import { config } from '../config';
import { collectJobsInWindow, type TimeWindow } from './job-windows';
import { formatGalaxyDateTime } from '../utils/galaxy-time';

export type GalaxyJobsQueryParams = NonNullable<
  paths['/api/jobs']['get']['parameters']['query']
>;

export const TERMINAL_STATES = ['ok', 'error', 'deleted', 'deleted_new'];

// One element of GET /api/jobs as an admin sees it (JobSummary plus the
// system details Job.to_dict adds for admins). Timestamps are naive UTC.
export interface GalaxyJob {
  id: string;
  tool_id: string;
  tool_version?: string | null;
  state: string;
  create_time: string;
  update_time: string;
  history_id?: string | null;
  user_id?: string | null;
  command_line?: string | null;
  exit_code?: number | null;
  // Job.to_dict adds traceback (and info, for view=admin_job_list), but the
  // JobSummary response model drops both, so 26.2 never returns them.
  traceback?: string | null;
  handler?: string | null;
  job_runner_name?: string | null;
  external_id?: string | null;
  // Not returned by Galaxy 26.2; stored if a later release adds it.
  destination_id?: string | null;
}

export interface GalaxyJobMetric {
  name: string;
  plugin: string;
  raw_value: string;
  title: string;
  value: string;
}

export interface GalaxyJobDetails extends GalaxyJob {
  // Not in the response. Galaxy copies job.info to the outputs when a job
  // fails, and the fetcher reads it back from the first output's misc_info.
  info?: string | null;
  outputs?: Record<string, { id: string; src: string }> | null;
  job_stderr?: string | null;
  job_stdout?: string | null;
  tool_stderr?: string | null;
  tool_stdout?: string | null;
  job_messages?: Array<{
    desc: string;
    error_level: number;
  }> | null;
  job_metrics?: GalaxyJobMetric[] | null;
}

// The keys requested from the datasets API for output sizes.
export interface GalaxyDatasetSummary {
  id: string;
  file_size?: number | null;
  state?: string | null;
  extension?: string | null;
  deleted?: boolean | null;
  purged?: boolean | null;
}

const DATASET_SUMMARY_KEYS = 'id,file_size,state,extension,deleted,purged';

export interface GalaxyApiClientOptions {
  url?: string;
  apiKey?: string;
  minRequestIntervalMs?: number;
  // First wait after a refused request; doubles on each retry.
  backoffMs?: number;
  maxRetries?: number;
  // Aborts a request Galaxy has not answered by then, and retries it.
  requestTimeoutMs?: number;
}

// Galaxy or its proxy is overloaded or restarting: wait, then try again.
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_WAIT_MS = 5 * 60 * 1000;

// No response at all: fetch rejects with a TypeError when the connection
// fails or is reset, and with a TimeoutError when the timeout aborts it.
function isRetryableError(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof Error && error.name === 'TimeoutError')
  );
}

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GalaxyApiClient {
  private client: ReturnType<typeof createClient<paths>>;
  private minRequestIntervalMs: number;
  // Starts at minRequestIntervalMs, grows after a refusal and decays back.
  private requestIntervalMs: number;
  private backoffMs: number;
  private maxRetries: number;
  private requestTimeoutMs: number;
  private nextRequestAt = 0;

  constructor(options: GalaxyApiClientOptions = {}) {
    this.client = createClient<paths>({
      baseUrl: options.url ?? config.galaxy.url,
      headers: {
        'X-API-KEY': options.apiKey ?? config.galaxy.apiKey,
      },
      fetch: (request) => this.send(request),
    });
    this.minRequestIntervalMs =
      options.minRequestIntervalMs ?? config.galaxy.minRequestIntervalMs;
    this.requestIntervalMs = this.minRequestIntervalMs;
    this.backoffMs = options.backoffMs ?? 1000;
    this.maxRetries = options.maxRetries ?? 5;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? config.galaxy.requestTimeoutMs;
  }

  // Spaces requests out so a backlog of detail calls cannot hammer Galaxy.
  private async throttle(): Promise<void> {
    const wait = this.nextRequestAt - Date.now();
    if (wait > 0) {
      await sleep(wait);
    }
    this.nextRequestAt = Date.now() + this.requestIntervalMs;
  }

  /**
   * Sends every request. A 429 or a 502-504, a failed connection and a
   * request that times out are retried after Retry-After or an exponential
   * back-off, and every later request is spaced at least as far apart as
   * that first wait, decaying back over the next requests.
   */
  private async send(request: Request): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      await this.throttle();
      let response: Response;
      try {
        response = await globalThis.fetch(request.clone(), {
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch (error) {
        if (!isRetryableError(error) || attempt >= this.maxRetries) {
          throw error;
        }
        await this.backOff(request, attempt, 0, (error as Error).message);
        continue;
      }
      if (!RETRY_STATUSES.has(response.status) || attempt >= this.maxRetries) {
        if (response.ok) {
          this.requestIntervalMs = Math.max(
            this.minRequestIntervalMs,
            this.requestIntervalMs * 0.95
          );
        }
        return response;
      }
      await response.body?.cancel();
      await this.backOff(
        request,
        attempt,
        retryAfterMs(response),
        `Galaxy answered ${response.status}`
      );
    }
  }

  private async backOff(
    request: Request,
    attempt: number,
    retryAfter: number,
    reason: string
  ): Promise<void> {
    const wait = Math.min(
      MAX_WAIT_MS,
      Math.max(retryAfter, this.backoffMs * 2 ** attempt)
    );
    this.requestIntervalMs = Math.max(
      this.requestIntervalMs,
      Math.min(wait, this.backoffMs)
    );
    console.warn(
      `${reason} for ${new URL(request.url).pathname}, retrying in ${wait} ms`
    );
    await sleep(wait);
  }

  async getJobs(params: GalaxyJobsQueryParams = {}): Promise<GalaxyJob[]> {
    const { data, error } = await this.client.GET('/api/jobs', {
      params: {
        query: {
          ...params,
        },
      },
    });

    if (error) {
      throw new Error(`Failed to fetch jobs: ${JSON.stringify(error)}`);
    }

    return data as GalaxyJob[];
  }

  async getJobDetails(jobId: string): Promise<GalaxyJobDetails> {
    const { data, error } = await this.client.GET('/api/jobs/{job_id}', {
      params: {
        path: { job_id: jobId },
        query: { full: true },
      },
    });

    if (error) {
      throw new Error(
        `Failed to fetch job details for ${jobId}: ${JSON.stringify(error)}`
      );
    }

    return data as GalaxyJobDetails;
  }

  async getDatasetMiscInfo(datasetId: string): Promise<string | null> {
    const { data, error } = await this.client.GET(
      '/api/datasets/{dataset_id}',
      {
        params: {
          path: { dataset_id: datasetId },
          query: { keys: 'misc_info' },
        },
      }
    );

    if (error) {
      throw new Error(
        `Failed to fetch dataset ${datasetId}: ${JSON.stringify(error)}`
      );
    }

    return (data as { misc_info?: string | null }).misc_info ?? null;
  }

  // Name and dataset of each output, without the rest of the job. Galaxy
  // 26.2 also lists output collections, which have no dataset; the
  // generated types predate that.
  async getJobOutputs(
    jobId: string
  ): Promise<Array<{ name: string; dataset?: { id: string; src: string } }>> {
    const { data, error } = await this.client.GET(
      '/api/jobs/{job_id}/outputs',
      { params: { path: { job_id: jobId } } }
    );

    if (error) {
      throw new Error(
        `Failed to fetch outputs of job ${jobId}: ${JSON.stringify(error)}`
      );
    }

    return data;
  }

  // A primary key lookup. Not the datasets index filtered by type_id: Galaxy
  // cannot use an index for that filter and scans the whole history, twice.
  async getDatasetSummary(datasetId: string): Promise<GalaxyDatasetSummary> {
    const { data, error } = await this.client.GET(
      '/api/datasets/{dataset_id}',
      {
        params: {
          path: { dataset_id: datasetId },
          query: { keys: DATASET_SUMMARY_KEYS },
        },
      }
    );

    if (error) {
      throw new Error(
        `Failed to fetch dataset ${datasetId}: ${JSON.stringify(error)}`
      );
    }

    return data as GalaxyDatasetSummary;
  }

  // Admin only. Runner, runner job id and handler, plus the destination's
  // params; the destination id itself is not exposed by Galaxy 26.2.
  async getJobDestinationParams(
    jobId: string
  ): Promise<Record<string, unknown>> {
    const { data, error } = await this.client.GET(
      '/api/jobs/{job_id}/destination_params',
      {
        params: {
          path: { job_id: jobId },
        },
      }
    );

    if (error) {
      throw new Error(
        `Failed to fetch destination params for ${jobId}: ${JSON.stringify(error)}`
      );
    }

    return data as Record<string, unknown>;
  }

  /**
   * All terminal jobs whose update_time is in [startTime, endTime]. That is
   * the column Galaxy's date_range_min/max filter on, so a job lands in the
   * window in which it finished, however long ago it was created.
   */
  async getTerminalJobsForTimeRange(
    startTime: Date,
    endTime: Date
  ): Promise<GalaxyJob[]> {
    return this.getJobsInStates(TERMINAL_STATES, startTime, endTime);
  }

  /**
   * Jobs in one of `states` last updated in [startTime, endTime]. For an
   * unfinished job update_time is when it entered its current state. A job
   * that changes state while the window is paged may be missed, which a
   * snapshot can live with.
   */
  async getJobsInStates(
    states: string[],
    startTime: Date,
    endTime: Date
  ): Promise<GalaxyJob[]> {
    return collectJobsInWindow(
      (window: TimeWindow, limit: number, offset: number) =>
        this.getJobs({
          state: states,
          order_by: 'update_time',
          date_range_min: formatGalaxyDateTime(window.start),
          date_range_max: formatGalaxyDateTime(window.end),
          limit,
          offset,
        }),
      { start: startTime, end: endTime },
      {
        pageSize: config.polling.pageSize,
        minSplitMs: 1000,
      }
    );
  }
}

export const galaxyClient = new GalaxyApiClient();
