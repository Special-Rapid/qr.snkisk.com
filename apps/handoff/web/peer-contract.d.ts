/** Public methods used by the receiver. */
export function createPeerClient(options: {
  t: (key: string) => string;
  results: () => string[];
  activePair: () => { code: string; receiverId: string; epoch: number } | null;
  revokePair: () => Promise<void>;
  browserLabel: () => string;
}): {
  refreshSend(): void;
  refreshCopy(): void;
};
