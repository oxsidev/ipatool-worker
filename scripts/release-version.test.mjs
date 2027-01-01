import assert from 'node:assert/strict';
import test from 'node:test';
import { nextVersion, singaporeDatePrefix } from './release-version.mjs';

test('singapore date prefix uses Asia/Singapore, not UTC', () => {
  // 2027-01-01T16:30:00Z is already 2027-01-02 00:30 in Singapore.
  assert.equal(singaporeDatePrefix(new Date('2027-01-01T16:30:00Z')), '27.01.02');
  assert.equal(singaporeDatePrefix(new Date('2027-01-01T15:59:59Z')), '27.01.01');
});

test('next version increments max x of today only', () => {
  assert.equal(nextVersion([], '27.01.02'), '27.01.02.1');
  assert.equal(
    nextVersion(['v27.01.02.1', 'v27.01.02.3', 'v27.01.01.9', 'v2.4.2'], '27.01.02'),
    '27.01.02.4',
  );
});
