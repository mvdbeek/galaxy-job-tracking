import type { GalaxyJob } from '../../src/services/galaxy-client';

// Hand-written stand-in for GET /api/jobs on Galaxy release_26.2, following
// JobManager.index_query in lib/galaxy/managers/jobs.py: filter on state and
// on update_time (inclusive at both ends), order by update_time descending,
// then offset and limit.
//
// Bounds with a zone (Z, +00:00) reach the SQL unconverted: the route's
// `datetime | date` annotation and JobIndexPayload.model_construct skip the
// OffsetNaiveDatetime validator. Postgres then reads the naive UTC column in
// the session time zone. test.galaxyproject.org behaves as UTC-6 (measured
// 2026-11-21), so that is the default here.

const MICROS = /\.(\d{1,6})$/;

// Sortable key with microsecond precision, which Date does not keep.
function naiveUtcKey(value: string): string {
  const [base, fraction = ''] = value.replace(/Z$/, '').split('.');
  return `${base}.${fraction.padEnd(6, '0')}`;
}

const HAS_ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

function boundKey(value: string, sessionUtcOffsetHours: number): string {
  if (!HAS_ZONE.test(value)) {
    return naiveUtcKey(value);
  }
  const shifted = new Date(
    new Date(value).getTime() + sessionUtcOffsetHours * 60 * 60 * 1000
  );
  return naiveUtcKey(shifted.toISOString());
}

export function adminJob(
  id: number,
  updateTime: string,
  state = 'ok'
): GalaxyJob {
  if (!MICROS.test(updateTime)) {
    updateTime = `${updateTime}.000000`;
  }
  return {
    id: id.toString(16).padStart(16, '0'),
    tool_id: 'cat1',
    tool_version: '1.0.0',
    state,
    create_time: '2026-11-21T09:00:00.000000',
    update_time: updateTime,
    history_id: '1cd8e2f6b131e891',
    exit_code: state === 'ok' ? 0 : 1,
    handler: 'handler0',
    job_runner_name: 'cyclone_pulsar',
    external_id: String(id),
    command_line: 'cat input > output',
  };
}

export interface FakeGalaxy {
  jobs: GalaxyJob[];
  requests: URL[];
  fetch: typeof fetch;
}

export function fakeGalaxy(
  jobs: GalaxyJob[],
  { sessionUtcOffsetHours = -6 } = {}
): FakeGalaxy {
  const fake: FakeGalaxy = {
    jobs,
    requests: [],
    fetch: async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString()
      );
      fake.requests.push(url);
      if (url.pathname !== '/api/jobs') {
        return new Response('{}', { status: 404 });
      }
      const q = url.searchParams;
      const states = q.getAll('state').flatMap((s) => s.split(','));
      const min = q.get('date_range_min');
      const max = q.get('date_range_max');
      const limit = Number(q.get('limit') ?? 500);
      const offset = Number(q.get('offset') ?? 0);

      const page = fake.jobs
        .filter((job) => states.length === 0 || states.includes(job.state))
        .filter(
          (job) =>
            !min ||
            naiveUtcKey(job.update_time) >= boundKey(min, sessionUtcOffsetHours)
        )
        .filter(
          (job) =>
            !max ||
            naiveUtcKey(job.update_time) <= boundKey(max, sessionUtcOffsetHours)
        )
        .sort((a, b) =>
          naiveUtcKey(b.update_time).localeCompare(naiveUtcKey(a.update_time))
        )
        .slice(offset, offset + limit);

      return new Response(JSON.stringify(page), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };
  return fake;
}
