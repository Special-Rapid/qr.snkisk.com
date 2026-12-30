import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import receiversMigration from "../migrations/0001_receivers_and_pairs.sql?raw";
import rolloutMigration from "../migrations/0006_web_socket_legacy_rollout.sql?raw";
import { drainLegacyWebSockets } from "../src/web-socket-legacy-rollout";

async function rolloutProgress() {
  return env.DB.prepare("SELECT last_code, completed FROM web_socket_legacy_rollout").first();
}

it("checks rooms in bounded batches and resumes from the first unsettled room", async () => {
  await env.DB.exec(receiversMigration.replace(/\n\s*/g, " ").replace(/;\s*/g, ";\n").trim());
  await env.DB.exec(rolloutMigration.replace(/\n\s*/g, " ").replace(/;\s*/g, ";\n").trim());
  await env.DB.exec("INSERT INTO receivers (id, token_hash, kind, label, created_at) VALUES ('web', 'fixture', 'web', 'PC', 1), ('mobile', 'fixture', 'mobile', 'Phone', 1)");
  const codes = Array.from({ length: 10 }, (_, index) => `room-${index}`);
  await env.DB.batch(codes.map(code => env.DB.prepare(
    "INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at) VALUES (?, 'web', 'mobile', 1)",
  ).bind(code)));
  const visited: string[] = [];

  await expect(drainLegacyWebSockets(env.DB, async (code) => {
    visited.push(code);
    if (code === "room-3") throw new Error("fixture room unavailable");
    return code !== "room-1";
  })).rejects.toThrow("legacy_web_socket_check_incomplete");
  expect(visited.splice(0)).toEqual(codes.slice(0, 8));
  expect(await rolloutProgress()).toEqual({ last_code: "room-0", completed: 0 });

  const confirmRoom = async (code: string) => {
    visited.push(code);
    return true;
  };
  await drainLegacyWebSockets(env.DB, confirmRoom);
  expect(visited.splice(0)).toEqual(codes.slice(1, 9));
  expect(await rolloutProgress()).toEqual({ last_code: "room-8", completed: 0 });

  await drainLegacyWebSockets(env.DB, confirmRoom);
  expect(visited.splice(0)).toEqual(codes.slice(9));
  expect(await rolloutProgress()).toEqual({ last_code: "room-9", completed: 0 });

  await drainLegacyWebSockets(env.DB, confirmRoom);
  await drainLegacyWebSockets(env.DB, confirmRoom);
  expect(visited).toEqual([]);
  expect(await rolloutProgress()).toEqual({ last_code: "room-9", completed: 1 });
});
