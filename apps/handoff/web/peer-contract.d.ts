/** Public methods used by the receiver. */
export function createPeerClient(options: {
  t: (key: string) => string;
  results: () => string[];
  browserLabel: () => string;
}): {
  refreshSend(): void;
  refreshCopy(): void;
  adopt(code: string): Promise<void>;
};
