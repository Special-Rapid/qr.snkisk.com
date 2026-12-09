export function isExpiredPairLookup(error: unknown, expiresAt: number, now = Date.now()): boolean {
  if (!(error instanceof Error) || !('code' in error) || !('status' in error)) return false;
  return (error.status === 410 && error.code === 'expired')
    || (error.status === 409 && error.code === 'pair_attempt_changed')
    || (error.status === 404 && error.code === 'not_found' && Number.isFinite(expiresAt) && expiresAt <= now);
}

export function assertPairAttempt(expected: string | undefined, received: unknown): void {
  if (expected === undefined || received === expected) return;
  if (typeof received === 'string' && received.length > 0) {
    throw Object.assign(new Error('pair_attempt_changed'), { code: 'pair_attempt_changed', status: 409 });
  }
  throw new Error('pair_attempt_unverified');
}

export function isUnavailableMobileIdentity(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 401
    && 'code' in error && error.code === 'unauthorized';
}
