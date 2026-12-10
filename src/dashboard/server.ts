import { createServer, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import {
  causes,
  dailyTrends,
  listDashboardEvents,
  outcomes,
  queueHealth,
  stuckJobs,
  suspectSuccesses,
  topErrors,
} from './queries';

const HOUR = 60 * 60 * 1000;

// The client, served as is: dashboard/ at the repository root, which is
// two levels up from both src/dashboard and dist/dashboard.
const CLIENT_DIR = join(__dirname, '..', '..', 'dashboard');
const CHART_JS = join(
  __dirname,
  '..',
  '..',
  'node_modules',
  'chart.js',
  'dist',
  'chart.umd.js'
);

const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: join(CLIENT_DIR, 'index.html'), type: 'text/html' },
  '/app.js': { file: join(CLIENT_DIR, 'app.js'), type: 'text/javascript' },
  '/style.css': { file: join(CLIENT_DIR, 'style.css'), type: 'text/css' },
  '/chart.umd.js': { file: CHART_JS, type: 'text/javascript' },
};

// A query parameter as a number within [min, max], or the default.
function param(
  query: URLSearchParams,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const value = Number(query.get(name));
  if (!query.has(name) || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(value, min), max);
}

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  type: string
): void {
  res.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export function createDashboardServer(
  prisma: PrismaClient,
  options: { galaxyUrl: string; now?: () => number }
): Server {
  const now = options.now ?? Date.now;

  async function api(path: string, query: URLSearchParams): Promise<unknown> {
    // A section's cutoff (an event, e.g. a fix) overrides the range when
    // it is later.
    const from = param(query, 'from', 0, 0, Number.MAX_SAFE_INTEGER);
    const since = (): number =>
      Math.max(now() - param(query, 'hours', 48, 1, 24 * 90) * HOUR, from);
    const limit = param(query, 'limit', 50, 1, 500);
    switch (path) {
      case '/api/meta':
        return { galaxyUrl: options.galaxyUrl, now: now() };
      case '/api/events':
        return listDashboardEvents(prisma);
      case '/api/queue':
        return queueHealth(prisma, since());
      case '/api/outcomes':
        return outcomes(
          prisma,
          since(),
          param(query, 'bucketMinutes', 60, 10, 24 * 60) * 60 * 1000
        );
      case '/api/errors':
        return topErrors(prisma, since(), limit);
      case '/api/causes':
        return causes(prisma, since(), limit, {
          until: query.has('until')
            ? param(query, 'until', 0, 0, Number.MAX_SAFE_INTEGER)
            : undefined,
          cause: query.get('cause') || undefined,
          runner: query.get('runner') || undefined,
        });
      case '/api/suspect':
        return suspectSuccesses(prisma, since(), limit);
      case '/api/daily': {
        // Whole UTC days, so the first day is not cut short, unless a
        // cutoff starts later.
        const day = 24 * HOUR;
        const start =
          Math.floor((now() - param(query, 'days', 90, 1, 3650) * day) / day) *
          day;
        return dailyTrends(prisma, Math.max(start, from));
      }
      case '/api/stuck':
        return stuckJobs(
          prisma,
          {
            queuedHours: param(query, 'queuedHours', 6, 0, 24 * 90),
            runningHours: param(query, 'runningHours', 48, 0, 24 * 90),
            newHours: param(query, 'newHours', 0, 0, 24 * 90),
          },
          from
        );
      default:
        return undefined;
    }
  }

  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://dashboard');
    if (req.method !== 'GET') {
      send(res, 405, 'Method not allowed', 'text/plain');
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      api(url.pathname, url.searchParams)
        .then((body) => {
          if (body === undefined) {
            send(
              res,
              404,
              JSON.stringify({ error: 'not found' }),
              'application/json'
            );
          } else {
            send(res, 200, JSON.stringify(body), 'application/json');
          }
        })
        .catch((error: unknown) => {
          console.error(`Dashboard query ${url.pathname} failed:`, error);
          send(
            res,
            500,
            JSON.stringify({ error: 'query failed' }),
            'application/json'
          );
        });
      return;
    }
    const asset = STATIC[url.pathname];
    if (!asset) {
      send(res, 404, 'Not found', 'text/plain');
      return;
    }
    readFile(asset.file)
      .then((body) => send(res, 200, body, asset.type))
      .catch(() => send(res, 500, 'Missing client file', 'text/plain'));
  });
}
