export function createControlScanRouter(takeRequest: () => Promise<number | null>) {
  let readTail = Promise.resolve();
  let pendingDeadline = 0;

  return (accept: () => boolean) => {
    // A notification can arrive after an earlier read took a snapshot of the native state.
    const routed = readTail.then(async () => {
      const deadline = await takeRequest().catch(() => null);
      if (deadline !== null) pendingDeadline = deadline;
      // Retain the request if the navigator that started the read has unmounted.
      if (pendingDeadline > Date.now() && accept()) pendingDeadline = 0;
    });
    readTail = routed.catch(() => {});
    return routed;
  };
}
