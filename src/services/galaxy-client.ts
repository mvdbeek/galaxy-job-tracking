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
}

export class GalaxyApiClient {
  private client: ReturnType<typeof createClient<paths>>;
  private minRequestIntervalMs: number;
  private nextRequestAt = 0;

  constructor(options: GalaxyApiClientOptions = {}) {
    this.client = createClient<paths>({
      baseUrl: options.url ?? config.galaxy.url,
      headers: {
        'X-API-KEY': options.apiKey ?? config.galaxy.apiKey,
      },
    });
    this.minRequestIntervalMs =
      options.minRequestIntervalMs ?? config.galaxy.minRequestIntervalMs;
  }

  // Spaces requests out so a backlog of detail calls cannot hammer Galaxy.
  private async throttle(): Promise<void> {
    const wait = this.nextRequestAt - Date.now();
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    this.nextRequestAt = Date.now() + this.minRequestIntervalMs;
  }

  async getJobs(params: GalaxyJobsQueryParams = {}): Promise<GalaxyJob[]> {
    await this.throttle();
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
    await this.throttle();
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
    await this.throttle();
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

  /**
   * Sizes of the given datasets in one history. With a history_id the
   * datasets API does not restrict results to the caller's own histories,
   * so this works for any user's job with an admin key.
   */
  async getDatasetSummaries(
    historyId: string,
    datasetIds: string[]
  ): Promise<GalaxyDatasetSummary[]> {
    await this.throttle();
    const { data, error } = await this.client.GET('/api/datasets', {
      params: {
        query: {
          history_id: historyId,
          q: ['type_id-in'],
          qv: [datasetIds.map((id) => `dataset-${id}`).join(',')],
          keys: DATASET_SUMMARY_KEYS,
          limit: datasetIds.length,
        },
      },
    });

    if (error) {
      throw new Error(
        `Failed to fetch datasets in history ${historyId}: ${JSON.stringify(error)}`
      );
    }

    return data as GalaxyDatasetSummary[];
  }

  async getDatasetSummary(datasetId: string): Promise<GalaxyDatasetSummary> {
    await this.throttle();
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
    await this.throttle();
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
    return collectJobsInWindow(
      (window: TimeWindow, limit: number, offset: number) =>
        this.getJobs({
          state: TERMINAL_STATES,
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
