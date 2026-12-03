export function isExpiredPairLookup(error: unknown, expiresAt: number, now = Date.now()): boolean {
  if (!(error instanceof Error) || !('code' in error) || !('status' in error)) return false;
  return (error.status === 410 && error.code === 'expired')
    || (error.status === 404 && error.code === 'not_found' && Number.isFinite(expiresAt) && expiresAt <= now);
}
