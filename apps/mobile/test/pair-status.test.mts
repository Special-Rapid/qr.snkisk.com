import assert from 'node:assert/strict';
import test from 'node:test';
import { isExpiredPairLookup } from '../src/lib/pair-status.ts';

const failure = (code: string, status?: number) => Object.assign(new Error(code), { code, status });
const expiry = 50_000;

test('a confirmed expiry or a missing record at the deadline ends the pending lookup', () => {
  assert.equal(isExpiredPairLookup(failure('expired', 410), expiry, expiry - 1), true);
  assert.equal(isExpiredPairLookup(failure('not_found', 404), expiry, expiry), true);
  assert.equal(isExpiredPairLookup(failure('not_found', 404), expiry, expiry + 1), true);
});

test('a missing record before expiry or with an invalid deadline remains retryable', () => {
  assert.equal(isExpiredPairLookup(failure('not_found', 404), expiry, expiry - 1), false);
  assert.equal(isExpiredPairLookup(failure('not_found', 404), Number.NaN, expiry), false);
});

test('network and authorization failures keep the pending lookup', () => {
  for (const code of ['network', 'request_failed', 'unauthorized', 'pairing_retry_pending']) {
    assert.equal(isExpiredPairLookup(failure(code), expiry, expiry + 1), false);
  }
  assert.equal(isExpiredPairLookup(undefined, expiry, expiry + 1), false);
});

test('an error body cannot make an unrelated HTTP failure terminal', () => {
  assert.equal(isExpiredPairLookup(failure('not_found', 503), expiry, expiry + 1), false);
  assert.equal(isExpiredPairLookup(failure('expired', 503), expiry, expiry + 1), false);
  assert.equal(isExpiredPairLookup(failure('expired', 404), expiry, expiry + 1), false);
  assert.equal(isExpiredPairLookup(failure('not_found', 410), expiry, expiry + 1), false);
});
