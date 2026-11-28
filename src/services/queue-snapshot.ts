import { galaxyClient, type GalaxyJob } from './galaxy-client';
import { database, type QueueGroup } from './database';
import { config } from '../config';
import { parseGalaxyDateTime } from '../utils/galaxy-time';

export const QUEUE_CURSOR = 'queue-snapshot';
const HOUR = 60 * 60 * 1000;

/**
 * Unfinished jobs per state, runner and tool. A job is stale when its
 * update_time, which Galaxy sets on every state change, is older than
 * `staleBefore`.
 */
export function groupUnfinishedJobs(
  jobs: GalaxyJob[],
  staleBefore: Date
): QueueGroup[] {
  const groups = new Map<
    string,
    QueueGroup & { historyIds: Set<string | null> }
  >();
  for (const job of jobs) {
    const updated = parseGalaxyDateTime(job.update_time);
    const created = parseGalaxyDateTime(job.create_time);
    const runner = job.job_runner_name || null;
    const key = `${job.state}\t${runner}\t${job.tool_id}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        state: job.state,
        runner,
        toolId: job.tool_id,
        jobs: 0,
        staleJobs: 0,
        histories: 0,
        oldestUpdateTime: updated,
        oldestCreateTime: created,
        oldestJobId: job.id,
        historyIds: new Set(),
      };
      groups.set(key, group);
    }
    group.jobs++;
    if (updated < staleBefore) {
      group.staleJobs++;
    }
    group.historyIds.add(job.history_id ?? null);
    if (updated < group.oldestUpdateTime) {
      group.oldestUpdateTime = updated;
      group.oldestJobId = job.id;
    }
    if (created < group.oldestCreateTime) {
      group.oldestCreateTime = created;
    }
  }
  return Array.from(groups.values()).map(({ historyIds, ...group }) => ({
    ...group,
    histories: historyIds.size,
  }));
}

export class QueueSnapshotService {
  // Whether QUEUE_SNAPSHOT_MINUTES have passed since the last snapshot.
  async isDue(now = new Date()): Promise<boolean> {
    if (config.queue.snapshotMinutes <= 0) {
      return false;
    }
    const last = await database.getLastProcessedTime(QUEUE_CURSOR);
    return (
      !last ||
      now.getTime() - last.getTime() >= config.queue.snapshotMinutes * 60000
    );
  }

  async takeSnapshot(
    now = new Date()
  ): Promise<{ jobs: number; groups: number }> {
    const jobs = await galaxyClient.getJobsInStates(
      config.queue.states,
      new Date(now.getTime() - config.queue.lookbackDays * 24 * HOUR),
      now
    );
    const groups = groupUnfinishedJobs(
      jobs,
      new Date(now.getTime() - config.queue.staleHours * HOUR)
    );
    await database.storeQueueSnapshot(now, groups, QUEUE_CURSOR);
    return { jobs: jobs.length, groups: groups.length };
  }
}

export const queueSnapshot = new QueueSnapshotService();
