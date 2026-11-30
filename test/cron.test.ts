import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pollCronExpression } from '../src/utils/cron';

describe('pollCronExpression', () => {
  it('runs every few minutes', () => {
    assert.equal(pollCronExpression(10), '*/10 * * * *');
  });

  it('runs on the hour for whole hours', () => {
    assert.equal(pollCronExpression(60), '0 */1 * * *');
    assert.equal(pollCronExpression(360), '0 */6 * * *');
  });

  it('rejects intervals that would drift', () => {
    assert.throws(() => pollCronExpression(7));
    assert.throws(() => pollCronExpression(90));
    assert.throws(() => pollCronExpression(0));
  });
});
