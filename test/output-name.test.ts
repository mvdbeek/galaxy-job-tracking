import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { declaredOutputName } from '../src/utils/output-name';

describe('declaredOutputName', () => {
  it('keeps a declared output', () => {
    assert.equal(declaredOutputName('out_file1'), 'out_file1');
  });

  it('maps a discovered dataset to its output', () => {
    assert.equal(
      declaredOutputName('__new_primary_file_split_output|sample_1__'),
      'split_output'
    );
  });

  it('maps an element of a fixed collection to its output', () => {
    assert.equal(declaredOutputName('paired|__part__|forward'), 'paired');
  });
});
