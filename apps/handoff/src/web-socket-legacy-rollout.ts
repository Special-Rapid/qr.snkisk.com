const roomBatchSize = 8;

export async function drainLegacyWebSockets(
  db: D1Database,
  retireRoom: (code: string) => Promise<boolean>,
): Promise<void> {
  const rollout = await db.prepare("SELECT last_code, completed FROM web_socket_legacy_rollout WHERE singleton = 1")
    .first<{ last_code: string; completed: number }>();
  if (!rollout || rollout.completed) return;

  const current = rollout.last_code;
  const rooms = await db.prepare("SELECT id FROM pairings WHERE id > ? ORDER BY id LIMIT ?")
    .bind(current, roomBatchSize).all<{ id: string }>();
  const answers = await Promise.allSettled(rooms.results.map(room => retireRoom(room.id)));

  // Keep a failed or still-closing room in the next batch. A duplicate
  // scheduler tick cannot advance an obsolete cursor or skip that room.
  let last = current;
  for (const [index, answer] of answers.entries()) {
    if (answer.status !== "fulfilled" || !answer.value) break;
    const room = rooms.results[index];
    if (!room) break;
    last = room.id;
  }
  if (rooms.results.length === 0 || last !== current) {
    await db.prepare("UPDATE web_socket_legacy_rollout SET last_code = ?, completed = ? WHERE singleton = 1 AND completed = 0 AND last_code = ?")
      .bind(last, Number(rooms.results.length === 0), current).run();
  }
  if (answers.some(answer => answer.status === "rejected")) throw new Error("legacy_web_socket_check_incomplete");
}
