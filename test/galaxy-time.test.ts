import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseGalaxyDateTime } from '../src/utils/galaxy-time';

describe('parseGalaxyDateTime', () => {
  it('reads naive Galaxy timestamps as UTC whatever the local zone', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'Europe/Berlin';
    try {
      // On main, `new Date(job.create_time)` gives 09:00:00.123Z here.
      assert.equal(
        parseGalaxyDateTime('2026-11-21T10:00:00.123456').toISOString(),
        '2026-11-21T10:00:00.123Z'
      );
    } finally {
      process.env.TZ = previous;
    }
  });

  it('keeps an explicit offset', () => {
    assert.equal(
      parseGalaxyDateTime('2026-11-21T10:00:00+01:00').toISOString(),
      '2026-11-21T09:00:00.000Z'
    );
  });

  it('rejects garbage', () => {
    assert.throws(() => parseGalaxyDateTime('yesterday'));
  });
});
