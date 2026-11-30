export interface TimeWindow {
  start: Date;
  end: Date;
}

export interface WindowPlanOptions {
  // Only fetch up to now minus this, so jobs whose update_time is in the
  // window but whose transaction has not committed yet are not missed.
  settleLagMs: number;
  // Re-read this much before the cursor on every run; upserts make it safe.
  overlapMs: number;
  // The cursor advances after each chunk, so a crash loses at most one.
  chunkMs: number;
  // Where to start when there is no cursor yet.
  initialLookbackMs: number;
}

/**
 * Contiguous windows from the cursor to now - settleLag. Galaxy filters
 * `/api/jobs` on update_time inclusive at both ends, so adjacent windows
 * share their boundary and nothing falls between them.
 */
export function planWindows(
  cursor: Date | null,
  now: Date,
  options: WindowPlanOptions
): TimeWindow[] {
  const end = now.getTime() - options.settleLagMs;
  const start = cursor
    ? cursor.getTime() - options.overlapMs
    : end - options.initialLookbackMs;

  const windows: TimeWindow[] = [];
  for (let s = start; s < end; s += options.chunkMs) {
    windows.push({
      start: new Date(s),
      end: new Date(Math.min(s + options.chunkMs, end)),
    });
  }
  return windows;
}

export type JobPageFetcher<T> = (
  window: TimeWindow,
  limit: number,
  offset: number
) => Promise<T[]>;

export interface CollectOptions {
  pageSize: number;
  // Below this span a full page is paged through by offset instead of
  // being split further (many jobs sharing one update_time).
  minSplitMs: number;
}

/**
 * Every job in the window. A full page means the window may hold more, so it
 * is split in half and each half is fetched again until every page is short.
 * Offsets are avoided where possible because `/api/jobs` orders by
 * update_time only: a job updated while paging shifts every later offset by
 * one and a job is skipped.
 */
export async function collectJobsInWindow<T extends { id: string }>(
  fetchPage: JobPageFetcher<T>,
  window: TimeWindow,
  options: CollectOptions
): Promise<T[]> {
  const jobs = new Map<string, T>();

  const visit = async (w: TimeWindow): Promise<void> => {
    const page = await fetchPage(w, options.pageSize, 0);
    page.forEach((job) => jobs.set(job.id, job));
    if (page.length < options.pageSize) {
      return;
    }

    const span = w.end.getTime() - w.start.getTime();
    if (span > options.minSplitMs) {
      const middle = new Date(w.start.getTime() + Math.floor(span / 2));
      await visit({ start: w.start, end: middle });
      await visit({ start: middle, end: w.end });
      return;
    }

    for (let offset = options.pageSize; ; offset += options.pageSize) {
      const next = await fetchPage(w, options.pageSize, offset);
      next.forEach((job) => jobs.set(job.id, job));
      if (next.length < options.pageSize) {
        return;
      }
    }
  };

  await visit(window);
  return Array.from(jobs.values());
}
