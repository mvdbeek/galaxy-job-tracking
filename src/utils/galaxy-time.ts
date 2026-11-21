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
