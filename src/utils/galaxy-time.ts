const HAS_ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Galaxy stores and serializes timestamps as naive UTC
 * ("2026-11-21T10:00:00.123456"). `new Date()` reads a naive ISO string as
 * local time, so pin it to UTC.
 */
export function parseGalaxyDateTime(value: string): Date {
  const date = new Date(HAS_ZONE.test(value) ? value : `${value}Z`);
  if (isNaN(date.getTime())) {
    throw new Error(`Invalid Galaxy timestamp: ${value}`);
  }
  return date;
}

/**
 * A naive UTC timestamp for /api/jobs date_range_min/max. Galaxy 26.2 passes
 * zone-suffixed bounds to the database unconverted, and Postgres then reads
 * the naive UTC column in its session time zone: on test.galaxyproject.org a
 * `Z` window lands six hours off. Naive bounds compare like with like.
 */
export function formatGalaxyDateTime(date: Date): string {
  return date.toISOString().replace(/Z$/, '');
}
