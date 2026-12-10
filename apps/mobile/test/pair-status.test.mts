import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPairAttempt, isExpiredPairLookup, isUnavailableMobileIdentity } from '../src/lib/pair-status.ts';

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

test('an authenticated attempt change ends only the pending attempt', () => {
  assert.equal(isExpiredPairLookup(failure('pair_attempt_changed', 409), expiry, expiry - 1), true);
  assert.equal(isExpiredPairLookup(failure('pair_attempt_changed', 503), expiry, expiry - 1), false);
});

test('a bound pairing requires its own echoed identifier before completion', () => {
  assert.doesNotThrow(() => assertPairAttempt('attempt-1', 'attempt-1'));
  assert.throws(() => assertPairAttempt('attempt-1', 'attempt-2'), { code: 'pair_attempt_changed', status: 409 });
  assert.throws(() => assertPairAttempt('attempt-1', undefined), { message: 'pair_attempt_unverified' });
  assert.doesNotThrow(() => assertPairAttempt(undefined, undefined));
});

test('only an authoritative missing identity allows starting registration again', () => {
  assert.equal(isUnavailableMobileIdentity(failure('unauthorized', 401)), true);
  assert.equal(isUnavailableMobileIdentity(failure('unauthorized', 503)), false);
  assert.equal(isUnavailableMobileIdentity(failure('request_failed', 401)), false);
  assert.equal(isUnavailableMobileIdentity(failure('network')), false);
});
