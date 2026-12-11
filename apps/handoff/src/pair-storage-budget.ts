export function pairStorageAtCapacity(error: unknown): boolean {
  return error instanceof Error && error.message.includes("qr_pair_storage_capacity");
}
