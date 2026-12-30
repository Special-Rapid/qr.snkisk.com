import { requiredValue } from "./required-value";
import { createScheduledController, env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import socketLeaseMigration from '../migrations/0005_web_socket_leases.sql?raw';
import worker from '../src/index';
import { hashToken } from '../src/protocol';

const connectorDisabled = env.CONNECTOR_RUNTIME_V2 === 'disabled';
const creationPaused = env.PAIR_CREATION_PAUSED === 'true';

const schema = `
  CREATE TABLE IF NOT EXISTS peer_links (id TEXT PRIMARY KEY, first_id TEXT NOT NULL, second_id TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS receivers (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS pairings (id TEXT PRIMARY KEY, web_receiver_id TEXT NOT NULL, mobile_receiver_id TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS receiver_connectors (id TEXT PRIMARY KEY, receiver_id TEXT NOT NULL, token_hash TEXT NOT NULL, extension_id TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS receiver_delivery_channels (id TEXT PRIMARY KEY, receiver_id TEXT NOT NULL, connector_id TEXT, kind TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS pair_admission_room_initializations (code TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS pair_invitation_policy (singleton INTEGER PRIMARY KEY, required INTEGER NOT NULL);
  INSERT OR IGNORE INTO pair_invitation_policy VALUES (1, 0);
  CREATE TABLE IF NOT EXISTS mobile_enrollment_retention (singleton INTEGER PRIMARY KEY, legacy_claims_closed INTEGER NOT NULL DEFAULT 0, legacy_drained_at INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS retired_pair_receipts (code TEXT PRIMARY KEY, web_id TEXT, mobile_id TEXT, web_hash TEXT, mobile_hash TEXT, expires_at INTEGER);
  CREATE TABLE IF NOT EXISTS connector_link_tokens (token_hash TEXT PRIMARY KEY, receiver_id TEXT NOT NULL, pairing_id TEXT NOT NULL, extension_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS active_push_endpoint ON receiver_delivery_channels(endpoint) WHERE revoked_at IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS active_connector ON receiver_connectors(receiver_id, extension_id) WHERE revoked_at IS NULL;
`;

beforeAll(async () => {
  const statements = socketLeaseMigration.split(";").map(statement => statement.trim()).filter(Boolean);
  await env.DB.batch(statements.map(statement => env.DB.prepare(statement)));
});

beforeEach(async () => {
  await env.DB.exec(schema);
  await env.DB.exec('DELETE FROM peer_links; DELETE FROM web_socket_leases; DELETE FROM connector_link_tokens; DELETE FROM receiver_delivery_channels; DELETE FROM receiver_connectors; DELETE FROM pairings; DELETE FROM receivers; DELETE FROM mobile_enrollment_retention;');
  for (const key of ['rate:unknown', 'rate:send:ip:unknown', 'rate:subscription:ip:unknown', `rate:web-socket:source:${await hashToken('unknown')}`]) {
    const limiter = env.PAIR_DO.getByName(key);
    await runInDurableObject(limiter, async (_room, state) => {
      await state.storage.delete('attempts');
      await state.storage.deleteAlarm();
    });
  }
});

async function api(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (typeof init.body === "string" && !headers.has("content-type")) headers.set("content-type", "application/json");
  return SELF.fetch(new Request(`https://qr.test${path}`, { ...init, headers }));
}

describe('pairing request format', () => {
  it('applies browser origin and JSON requirements to both public pairing endpoints', async () => {
    const routes = ['/api/v1/pairs', '/api/v1/pairs/AB2CDE3F/claim'];
    for (const route of routes) {
      const browser = await api(route, {
        method: 'POST', body: '{}',
        headers: { 'content-type': 'application/json', origin: 'https://other.test' },
      });
      expect(browser.status).toBe(403);

      const invalidFormat = await api(route, {
        method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' },
      });
      expect(invalidFormat.status).toBe(415);
    }
    await runInDurableObject(env.PAIR_DO.getByName('rate:unknown'), async (_instance, state) => {
      expect(await state.storage.list()).toEqual(new Map());
    });
  });

  it.skipIf(creationPaused)('allows current same-origin browser creation and native JSON claim', async () => {
    const created = await api('/api/v1/pairs', {
      method: 'POST', body: '{}',
      headers: { 'content-type': 'application/json; charset=utf-8', origin: 'https://qr.test', 'sec-fetch-site': 'same-origin' },
    });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();
    const claim = await api(`/api/v1/pairs/${code}/claim`, { method: 'POST', body: '{"label":"QR Scan"}' });
    expect(claim.status).toBe(200);
  });
});

it.skipIf(creationPaused)('closes legacy creation while already claimed legacy pairs can finish draining', async () => {
  const create = async () => {
    const result = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(result.status).toBe(200);
    const { code } = await result.json<{ code: string }>();
    return { code, cookie: result.headers.get('set-cookie')! };
  };
  const claimed = await create();
  const unclaimed = await create();
  const claim = await api(`/api/v1/pairs/${claimed.code}/claim`, { method: 'POST', body: '{}' });
  const { token } = await claim.json<{ token: string }>();
  expect(claim.status).toBe(200);

  await env.DB.prepare('INSERT INTO mobile_enrollment_retention (singleton, legacy_claims_closed) VALUES (1, 1)').run();
  expect((await api('/api/v1/pairs', { method: 'POST', body: '{}' })).status).toBe(503);
  expect((await api(`/api/v1/pairs/${unclaimed.code}/claim`, { method: 'POST', body: '{}' })).status).toBe(410);
  const confirm = (role: 'web' | 'mobile') => api(`/api/v1/pairs/${claimed.code}/confirm`, {
    method: 'POST', headers: role === 'web' ? { cookie: claimed.cookie } : {}, body: JSON.stringify({ role, token }),
  });
  expect((await confirm('web')).status).toBe(200);
  await expect((await confirm('mobile')).json()).resolves.toMatchObject({ status: 'paired' });

  await env.DB.prepare('UPDATE mobile_enrollment_retention SET legacy_drained_at = ? WHERE singleton = 1').bind(Date.now()).run();
  await expect((await confirm('mobile')).json()).resolves.toMatchObject({ status: 'paired' });
});

describe('pair creation maintenance', () => {
  it.skipIf(creationPaused)('only observes legacy room storage in pause mode', async () => {
    const room = env.PAIR_DO.getByName('pair:AHJK2345');
    const response = await room.fetch('https://pair.internal/legacy-pair-storage');
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'try_again' });
  });

  it.skipIf(!creationPaused)('keeps existing claim, confirmation and notification when new pairing is paused', async () => {
    const code = 'AHJK2345';
    const path = `/api/v1/pairs/${code}`;
    const room = env.PAIR_DO.getByName(`pair:${code}`);
    const paused = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(paused.status).toBe(503);
    await expect(paused.json()).resolves.toEqual({ error: 'try_again' });
    await runInDurableObject(env.PAIR_DO.getByName('rate:unknown'), async (_instance, state) => {
      expect(await state.storage.list()).toEqual(new Map());
    });
    expect((await room.fetch('https://pair.internal/create', {
      method: 'POST', body: JSON.stringify({ code }),
    })).status).toBe(503);
    const storageState = async () => (await room.fetch('https://pair.internal/legacy-pair-storage')).json();
    await expect(storageState()).resolves.toEqual({ state: 'empty' });
    expect((await api(`${path}/legacy-pair-storage`)).status).toBe(404);

    await runInDurableObject(room, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await expect(storageState()).resolves.toEqual({ state: 'unknown' });
    const webToken = 'fixture-web-token-for-prior-room';
    const cookie = `qr_pair_${code}=${webToken}`;
    const webId = 'old-web-receiver';
    const tokenHash = await hashToken(webToken);
    const priorSession = {
      code, phrase: 'あお・あさ', expiresAt: Date.now() + 300_000, status: 'pending',
      web: { id: webId, tokenHash, label: 'Existing browser', confirmed: false },
    };
    await runInDurableObject(room, async (_instance, state) => {
      await state.storage.put('pair-session', { ...priorSession, status: 'expired', expiresAt: Date.now() - 10_000 });
    });
    await expect(storageState()).resolves.toEqual({ state: 'retained' });
    await runInDurableObject(room, async (_instance, state) => {
      await state.storage.put('pair-session', priorSession);
    });
    await expect((await api(`${path}/status`, { headers: { cookie } })).json()).resolves.toMatchObject({
      status: 'pending', attemptId: webId,
    });
    const claim = await api(`${path}/claim`, { method: 'POST', body: '{}' });
    expect(claim.status).toBe(200);
    const mobile = await claim.json<{ token: string }>();
    const web = await api(`${path}/confirm`, {
      method: 'POST', headers: { cookie }, body: JSON.stringify({ role: 'web' }),
    });
    expect(web.status).toBe(200);
    const confirmation = await api(`${path}/confirm`, {
      method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }),
    });
    await expect(confirmation.json()).resolves.toMatchObject({ status: 'paired', attemptId: webId });
    const notification = await api('/api/v1/handoffs', {
      method: 'POST', headers: { authorization: `Bearer ${mobile.token}` },
      body: JSON.stringify({ data: 'https://example.com/paused-creation-fixture' }),
    });
    expect(notification.status).toBe(202);
  });
});

async function prepareOldRoom(code: string, status: 'pending' | 'expired') {
  const room = env.PAIR_DO.getByName(`pair:${code}`);
  const created = await room.fetch('https://pair.internal/create', {
    method: 'POST', body: JSON.stringify({ code }),
  });
  expect(created.status).toBe(200);
  const { token, attemptId } = await created.json<{ token: string; attemptId: string }>();
  await runInDurableObject(room, async (_, state) => {
    const session = await state.storage.get<Record<string, unknown>>('pair-session');
    await state.storage.put('pair-session', { ...session, status, expiresAt: Date.now() - 25 * 60 * 60 * 1000 });
    await state.storage.deleteAlarm();
  });
  const statusRequest = (attempt?: string, credential = token) => {
    const headers = new Headers({ authorization: `Bearer ${credential}`, 'x-qr-role': 'web' });
    if (attempt) headers.set('x-qr-pair-attempt', attempt);
    return new Request('https://pair.internal/status', { headers });
  };
  return { room, attemptId, statusRequest };
}

describe('handoff Worker integration', () => {
  it.each([
    ['RARMTEST', 'pending'],
    ['RARMEXPD', 'expired'],
  ] as const)('rearms an old room %s without changing its expired status response', async (code, status) => {
    const { room, attemptId, statusRequest } = await prepareOldRoom(code, status);
    await runInDurableObject(room, async (instance, state) => {
      expect((await instance.fetch(statusRequest(attemptId, 'invalid'))).status).toBe(401);
      expect((await instance.fetch(statusRequest(crypto.randomUUID()))).status).toBe(409);
      expect(await state.storage.getAlarm()).toBeNull();

      const result = await instance.fetch(statusRequest(status === 'pending' ? undefined : attemptId));
      expect(result.status).toBe(200);
      await expect(result.json()).resolves.toMatchObject({ status: 'expired', attemptId });
      const scheduled = await state.storage.getAlarm();
      expect(scheduled).not.toBeNull();
      expect(await state.storage.get('pair-session')).toMatchObject({ status });
      const repeated = await instance.fetch(statusRequest(attemptId));
      expect(repeated.status).toBe(200);
      expect(await state.storage.getAlarm()).toBe(scheduled);
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(await state.storage.get('pair-session')).toBeUndefined();
    });
  });

  it('lets a running alarm reclaim the room without a duplicate reservation', async () => {
    const { room, attemptId, statusRequest } = await prepareOldRoom('RARMFENC', 'expired');
    await runInDurableObject(room, async (instance, state) => {
      const enterFence = state.blockConcurrencyWhile.bind(state);
      const overlap = vi.spyOn(state, 'blockConcurrencyWhile').mockImplementationOnce(async <T>(callback: () => Promise<T>) => {
        const result = await instance.fetch(statusRequest(attemptId));
        await expect(result.json()).resolves.toMatchObject({ status: 'expired' });
        expect(await state.storage.getAlarm()).toBeNull();
        return enterFence(callback);
      });
      const clear = vi.spyOn(state.storage, 'deleteAll');
      try {
        await instance.alarm();
        expect(overlap).toHaveBeenCalledOnce();
        expect(clear).toHaveBeenCalledOnce();
        expect(await state.storage.list()).toHaveProperty('size', 0);
      } finally {
        overlap.mockRestore();
        clear.mockRestore();
      }
    });
  });

  it('preserves the replacement and its deadline when status repair races creation', async () => {
    const code = 'RARMNEXT';
    const { room, attemptId, statusRequest } = await prepareOldRoom(code, 'expired');
    await runInDurableObject(room, async (instance, state) => {
      const transact = state.storage.transaction.bind(state.storage);
      let newDeadline: number | null = null;
      const overlap = vi.spyOn(state.storage, 'transaction').mockImplementationOnce(async <T>(callback: (txn: DurableObjectTransaction) => Promise<T>) => {
        const replacement = await instance.fetch(new Request('https://pair.internal/create', {
          method: 'POST', body: JSON.stringify({ code, label: 'Replacement' }),
        }));
        expect(replacement.status).toBe(200);
        newDeadline = await state.storage.getAlarm();
        return transact(callback);
      });
      try {
        const result = await instance.fetch(statusRequest(attemptId));
        await expect(result.json()).resolves.toMatchObject({ status: 'expired', attemptId });
        expect(newDeadline).not.toBeNull();
        expect(await state.storage.getAlarm()).toBe(newDeadline);
        expect(await state.storage.get('pair-session')).toMatchObject({ status: 'pending', web: { label: 'Replacement' } });
      } finally {
        overlap.mockRestore();
      }
    });
  });

  it('keeps status and leaves the old state intact when scheduling fails', async () => {
    const { room, attemptId, statusRequest } = await prepareOldRoom('RARMFLXX', 'expired');
    await runInDurableObject(room, async (instance, state) => {
      const failure = vi.spyOn(state.storage, 'transaction').mockRejectedValueOnce(new Error('fixture storage failure'));
      try {
        const result = await instance.fetch(statusRequest(attemptId));
        expect(result.status).toBe(200);
        await expect(result.json()).resolves.toMatchObject({ status: 'expired' });
        expect(await state.storage.getAlarm()).toBeNull();
        expect(await state.storage.get('pair-session')).toBeDefined();
      } finally {
        failure.mockRestore();
      }
    });
  });

  it('preserves an existing alarm and leaves ambiguous historic state alone', async () => {
    const { room, attemptId, statusRequest } = await prepareOldRoom('RARMSAFE', 'expired');
    await runInDurableObject(room, async (instance, state) => {
      const deadline = Date.now() + 60_000;
      await state.storage.setAlarm(deadline);
      expect((await instance.fetch(statusRequest(attemptId))).status).toBe(200);
      expect(await state.storage.getAlarm()).toBe(deadline);

      await state.storage.deleteAlarm();
      const initial = await state.storage.get<{ web: { confirmed: boolean } }>('pair-session');
      expect(initial).toBeDefined();
      const confirmed = { ...initial, web: { ...initial!.web, confirmed: true } };
      await state.storage.put('pair-session', confirmed);
      expect((await instance.fetch(statusRequest(attemptId))).status).toBe(200);
      expect(await state.storage.getAlarm()).toBeNull();
      expect(await state.storage.get('pair-session')).toEqual(confirmed);

      // The revocation path retains its retry response while the write is pending.
      for (const [transition, expectedStatus] of [
        [{ revokeRequestedAt: Date.now() }, 503],
        [{ revokeRequestedBy: attemptId }, 200],
        [{ revokeRetryDelayMs: 1000 }, 200],
        [{ revokePersisted: false }, 200],
      ] as const) {
        const inTransition = { ...initial, ...transition };
        await state.storage.put('pair-session', inTransition);
        const status = await instance.fetch(statusRequest(attemptId));
        expect(status.status).toBe(expectedStatus);
        if (expectedStatus === 503) {
          await expect(status.json()).resolves.toEqual({ error: 'pairing_retry_pending' });
        }
        expect(await state.storage.getAlarm()).toBeNull();
        expect(await state.storage.get('pair-session')).toEqual(inTransition);
      }

      await state.storage.put('pair-session', initial);
      await state.storage.put('handoff-events', []);
      expect((await instance.fetch(statusRequest(attemptId))).status).toBe(200);
      expect(await state.storage.getAlarm()).toBeNull();
      expect(await state.storage.get('handoff-events')).toEqual([]);
    });
  });

  it('restores the original retention deadline within the grace period', async () => {
    const { room, attemptId, statusRequest } = await prepareOldRoom('RARMGRCX', 'expired');
    await runInDurableObject(room, async (instance, state) => {
      const expiresAt = Date.now() - 60_000;
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      await state.storage.put('pair-session', { ...session, expiresAt });
      const response = await instance.fetch(statusRequest(attemptId));
      await expect(response.json()).resolves.toMatchObject({ status: 'expired', expiresAt });
      expect(await state.storage.getAlarm()).toBe(expiresAt + 24 * 60 * 60 * 1000);
      expect(await state.storage.get('pair-session')).toBeDefined();
    });
  });

  it('keeps ordinary retention for a browser-confirmed session without a phone', async () => {
    const code = 'RARMWEBX';
    const room = env.PAIR_DO.getByName(`pair:${code}`);
    const created = await room.fetch('https://pair.internal/create', {
      method: 'POST', body: JSON.stringify({ code }),
    });
    const { token, attemptId } = await created.json<{ token: string; attemptId: string }>();
    const confirmed = await room.fetch('https://pair.internal/confirm', {
      method: 'POST', body: JSON.stringify({ role: 'web', token, attemptId }),
    });
    expect(confirmed.status).toBe(200);
    await runInDurableObject(room, async (instance, state) => {
      const key = 'pair-session';
      const session = await state.storage.get<Record<string, unknown>>(key);
      expect(session).toMatchObject({ status: 'pending', web: { confirmed: true } });
      expect(session?.['mobile']).toBeUndefined();
      const expiresAt = Date.now() - 60_000;
      await state.storage.put(key, { ...session, expiresAt });
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(await state.storage.get(key)).toMatchObject({ status: 'expired', web: { confirmed: true } });
      expect(await state.storage.getAlarm()).toBe(expiresAt + 24 * 60 * 60 * 1000);
      const expired = await state.storage.get<Record<string, unknown>>(key);
      await state.storage.put(key, { ...expired, expiresAt: Date.now() - 25 * 60 * 60 * 1000 });
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(await state.storage.get(key)).toBeUndefined();
    });
  });

  it('keeps expired status briefly and clears an abandoned session after its retention window', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();
    const cookie = created.headers.get('set-cookie')!;
    const room = env.PAIR_DO.getByName(`pair:${code}`);
    const retention = 24 * 60 * 60 * 1000;

    await runInDurableObject(room, async (instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      expect(session).toMatchObject({ status: 'pending' });
      const expiresAt = Date.now() - 1;
      await state.storage.put('pair-session', { ...session, expiresAt });
      await instance.alarm();
      expect(await state.storage.get('pair-session')).toMatchObject({ status: 'expired' });
      expect(await state.storage.getAlarm()).toBe(expiresAt + retention);
    });

    const status = await api(`/api/v1/pairs/${code}/status`, { headers: { cookie } });
    await expect(status.json()).resolves.toMatchObject({ status: 'expired' });

    await runInDurableObject(room, async (instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      await state.storage.put('pair-session', { ...session, expiresAt: Date.now() - retention - 1 });
      await state.storage.deleteAlarm();
      await instance.alarm();
      await instance.alarm();
      expect(await state.storage.get('pair-session')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await env.DB.prepare('SELECT id FROM pairings WHERE id = ?').bind(code).first()).toBeNull();
    expect((await api(`/api/v1/pairs/${code}/status`, { headers: { cookie } })).status).toBe(404);

    const replacement = await room.fetch('https://pair.internal/create', {
      method: 'POST', body: JSON.stringify({ code, label: 'Replacement' })
    });
    expect(replacement.status).toBe(200);
    await runInDurableObject(room, async (instance, state) => {
      await instance.alarm();
      expect(await state.storage.get('pair-session')).toMatchObject({
        status: 'pending',
        web: { label: 'Replacement' },
      });
    });
  });

  it('retries full reclamation without losing its eligibility on a storage failure', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();
    const room = env.PAIR_DO.getByName(`pair:${code}`);
    await runInDurableObject(room, async (instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      await state.storage.put('pair-session', { ...session, expiresAt: Date.now() - 25 * 60 * 60 * 1000 });
      await state.storage.deleteAlarm();
      const deleteAll = vi.spyOn(state.storage, 'deleteAll').mockRejectedValueOnce(new Error('fixture storage write failed'));
      try {
        await expect(instance.alarm()).rejects.toThrow('fixture storage write failed');
        expect(deleteAll).toHaveBeenCalledTimes(1);
        expect(await state.storage.get('pair-session')).toMatchObject({ status: 'expired' });
        await instance.alarm();
        expect(deleteAll).toHaveBeenCalledTimes(2);
        expect(await state.storage.list()).toHaveProperty('size', 0);
      } finally {
        deleteAll.mockRestore();
      }
    });
  });

  it('preserves a new generation when creation overlaps an old reclamation alarm', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();
    const room = env.PAIR_DO.getByName(`pair:${code}`);
    await runInDurableObject(room, async (_instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      await state.storage.put('pair-session', { ...session, expiresAt: Date.now() - 25 * 60 * 60 * 1000 });
      await state.storage.setAlarm(Date.now() + 60_000);
    });

    const [replacement] = await Promise.all([
      room.fetch('https://pair.internal/create', {
        method: 'POST', body: JSON.stringify({ code, label: 'Concurrent replacement' })
      }),
      runDurableObjectAlarm(room),
    ]);
    expect(replacement.status).toBe(200);
    await runInDurableObject(room, async (_instance, state) => {
      expect(await state.storage.get('pair-session')).toMatchObject({
        status: 'pending',
        web: { label: 'Concurrent replacement' },
      });
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it('preserves the replacement committed after the old alarm selected its candidate', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();
    const room = env.PAIR_DO.getByName(`pair:${code}`);

    await runInDurableObject(room, async (instance, state) => {
      const original = await state.storage.get<{ web: { id: string } }>('pair-session');
      expect(original).toBeDefined();
      await state.storage.put('pair-session', {
        ...original, status: 'expired', expiresAt: Date.now() - 25 * 60 * 60 * 1000
      });
      await state.storage.deleteAlarm();

      const enterFence = state.blockConcurrencyWhile.bind(state);
      let replacementId: string | undefined;
      const interleave = vi.spyOn(state, 'blockConcurrencyWhile').mockImplementationOnce(async <T>(callback: () => Promise<T>) => {
        const response = await instance.fetch(new Request('https://pair.internal/create', {
          method: 'POST', body: JSON.stringify({ code, label: 'Replacement before cleanup fence' })
        }));
        expect(response.status).toBe(200);
        replacementId = (await response.json<{ receiverId: string }>()).receiverId;
        return enterFence(callback);
      });

      try {
        await instance.alarm();
        expect(interleave).toHaveBeenCalledTimes(1);
        expect(replacementId).toBeDefined();
        expect(replacementId).not.toBe(original?.web.id);
        expect(await state.storage.get('pair-session')).toMatchObject({
          status: 'pending', web: { id: replacementId, label: 'Replacement before cleanup fence' }
        });
        expect(await state.storage.getAlarm()).not.toBeNull();
      } finally {
        interleave.mockRestore();
      }
    });
  });

  it('preserves unrelated state when reclaiming an abandoned session', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();
    const room = env.PAIR_DO.getByName(`pair:${code}`);
    await runInDurableObject(room, async (instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      await state.storage.put('pair-session', { ...session, expiresAt: Date.now() - 25 * 60 * 60 * 1000 });
      await state.storage.put('other-application-state', 'keep');
      await state.storage.deleteAlarm();
      await instance.alarm();
      expect(await state.storage.get('pair-session')).toBeUndefined();
      expect(await state.storage.get('other-application-state')).toBe('keep');
    });
  });

  it('retains expired status for a pairing already claimed by a phone', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();
    const cookie = created.headers.get('set-cookie')!;
    const claimed = await api(`/api/v1/pairs/${code}/claim`, { method: 'POST', body: '{}' });
    expect(claimed.status).toBe(200);

    const room = env.PAIR_DO.getByName(`pair:${code}`);
    await runInDurableObject(room, async (instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      const expiresAt = Date.now() - 25 * 60 * 60 * 1000;
      await state.storage.put('pair-session', { ...session, expiresAt });
      await state.storage.deleteAlarm();
      await instance.alarm();
      await instance.alarm();
      expect(await state.storage.get('pair-session')).toMatchObject({
        status: 'expired', mobile: { confirmed: false },
      });
      expect(await state.storage.getAlarm()).toBeNull();
    });
    const status = await api(`/api/v1/pairs/${code}/status`, { headers: { cookie } });
    await expect(status.json()).resolves.toMatchObject({ status: 'expired' });
  });

  it('keeps a newly accepted request and alarm when an earlier rate window is reclaimed', async () => {
    const limiter = env.PAIR_DO.getByName('rate:fixture-replacement-window');
    await runInDurableObject(limiter, async (instance, state) => {
      await state.storage.put('attempts', [Date.now() - 60_001]);
      const enterFence = state.blockConcurrencyWhile.bind(state);
      const interleave = vi.spyOn(state, 'blockConcurrencyWhile').mockImplementationOnce(async <T>(callback: () => Promise<T>) => {
        const response = await instance.fetch(new Request('https://pair.internal/rate', { method: 'POST' }));
        expect(response.status).toBe(200);
        return enterFence(callback);
      });

      try {
        await instance.alarm();
        expect(interleave).toHaveBeenCalledTimes(1);
        const attempts = await state.storage.get<number[]>('attempts');
        expect(attempts).toHaveLength(1);
        expect(await state.storage.getAlarm()).toBe(attempts![0]! + 60_000);
      } finally {
        interleave.mockRestore();
      }
    });
  });

  it('retries full reclamation of an expired rate window after a storage failure', async () => {
    const limiter = env.PAIR_DO.getByName('rate:fixture-retry-clear');
    await runInDurableObject(limiter, async (instance, state) => {
      const attempts = [Date.now() - 60_001];
      await state.storage.put('attempts', attempts);
      const deleteAll = vi.spyOn(state.storage, 'deleteAll').mockRejectedValueOnce(new Error('fixture rate clear failed'));

      try {
        await expect(instance.alarm()).rejects.toThrow('fixture rate clear failed');
        expect(await state.storage.get('attempts')).toEqual(attempts);
        await instance.alarm();
        expect(deleteAll).toHaveBeenCalledTimes(2);
        expect(await state.storage.list()).toHaveProperty('size', 0);
      } finally {
        deleteAll.mockRestore();
      }
    });
  });

  it('keeps other storage and alarms while deleting an expired rate key', async () => {
    const limiter = env.PAIR_DO.getByName('rate:fixture-independent-state');
    await runInDurableObject(limiter, async (instance, state) => {
      const nextAlarm = Date.now() + 120_000;
      await state.storage.put('attempts', [Date.now() - 60_001]);
      await state.storage.put('independent-state', 'keep');
      await state.storage.setAlarm(nextAlarm);
      await instance.alarm();
      expect(await state.storage.get('attempts')).toBeUndefined();
      expect(await state.storage.get('independent-state')).toBe('keep');
      expect(await state.storage.getAlarm()).toBe(nextAlarm);
    });
  });

  it('expires stored rate-limit attempts without removing an active window', async () => {
    const limiter = env.PAIR_DO.getByName('rate:fixture-idle-window');
    const now = Date.now();
    const recent = Array.from({ length: 20 }, () => now - 500);
    const deadline = recent[0]! + 60_000;

    await runInDurableObject(limiter, async (instance, state) => {
      await state.storage.put('attempts', recent);
      await instance.alarm();
      expect(await state.storage.get('attempts')).toEqual(recent);
      expect(await state.storage.getAlarm()).toBe(deadline);
      await state.storage.deleteAlarm();
    });

    const limited = await limiter.fetch('https://pair.internal/rate', { method: 'POST' });
    expect(limited.status).toBe(429);
    await runInDurableObject(limiter, async (instance, state) => {
      expect(await state.storage.getAlarm()).toBe(deadline);
      await state.storage.put('attempts', [now - 60_001]);
      await state.storage.deleteAlarm();
      await instance.alarm();
      await instance.alarm();
      expect(await state.storage.get('attempts')).toBeUndefined();
    });

    const allowed = await limiter.fetch('https://pair.internal/rate', { method: 'POST' });
    expect(allowed.status).toBe(200);
    await runInDurableObject(limiter, async (_room, state) => {
      const attempts = await state.storage.get<number[]>('attempts');
      expect(attempts).toHaveLength(1);
      expect(await state.storage.getAlarm()).toBe(attempts![0]! + 60_000);
    });
  });

  it('limits the bytes read for a public JSON request', async () => {
    const response = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'x'.repeat(32 * 1024) }) });
    expect(response.status).toBe(413);
  });

  it('confirms only the requested authenticated pairing attempt and accepts an omitted legacy identifier', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(created.status).toBe(200);
    const pair = await created.json<{ code: string; receiverId: string; attemptId: string }>();
    expect(pair.attemptId).toBe(pair.receiverId);
    const path = `/api/v1/pairs/${pair.code}`;
    const claimed = await api(`${path}/claim`, { method: 'POST', body: '{}' });
    expect(claimed.status).toBe(200);
    const mobile = await claimed.json<{ receiverId: string; token: string; attemptId: string }>();
    expect(mobile.attemptId).toBe(pair.attemptId);

    const currentMobile = { authorization: `Bearer ${mobile.token}`, 'x-qr-role': 'mobile' };
    const previousAttempt = crypto.randomUUID();
    const denied = await api(`${path}/status`, {
      headers: { 'x-qr-role': 'mobile', 'x-qr-pair-attempt': previousAttempt },
    });
    expect(denied.status).toBe(401);
    const changed = await api(`${path}/status`, {
      headers: { ...currentMobile, 'x-qr-pair-attempt': previousAttempt },
    });
    expect(changed.status).toBe(409);
    await expect(changed.json()).resolves.toEqual({ error: 'pair_attempt_changed' });

    const web = { cookie: created.headers.get('set-cookie')! };
    const stale = await api(`${path}/confirm`, {
      method: 'POST', headers: web, body: JSON.stringify({ attemptId: previousAttempt }),
    });
    expect(stale.status).toBe(409);
    const unchanged = await api(`${path}/status`, { headers: { ...web, 'x-qr-pair-attempt': pair.attemptId } });
    await expect(unchanged.json()).resolves.toMatchObject({
      status: 'pending', selfConfirmed: false, attemptId: pair.attemptId,
    });

    const confirmed = await api(`${path}/confirm`, {
      method: 'POST', headers: web, body: JSON.stringify({ attemptId: pair.attemptId }),
    });
    expect(confirmed.status).toBe(200);
    await expect(confirmed.json()).resolves.toMatchObject({ attemptId: pair.attemptId });
    const legacyMobile = await api(`${path}/confirm`, {
      method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }),
    });
    await expect(legacyMobile.json()).resolves.toMatchObject({ status: 'paired', attemptId: pair.attemptId });
  });

  it('does not read the body before required identity inputs are present', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Preflight Web' }) });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();

    const directEnv = {
      ...env,
      ASSETS: {
        fetch: async () => new Response(null, { status: 404 }),
        connect: () => { throw new Error('Unexpected asset connection'); }
      }
    };
    for (const [path, status, authorization] of [
      ['/api/v1/handoffs', 401],
      ['/api/v1/handoffs', 401, 'Bearer incomplete'],
      ['/api/v1/handoffs/status', 400],
      ['/api/v1/mobile/label', 401],
      ['/api/v1/connector-links/claim', connectorDisabled ? 403 : 401],
      [`/api/v1/pairs/${code}/connector-link`, connectorDisabled ? 403 : 401],
      [`/api/v1/pairs/${code}/ack`, 401],
      [`/api/v1/pairs/${code}/ack?connector=test-connector`, connectorDisabled ? 403 : 401]
    ] as const) {
      let reads = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads += 1;
          controller.enqueue(new TextEncoder().encode('{}'));
          controller.close();
        }
      }, { highWaterMark: 0 });
      const headers = new Headers({ 'content-type': 'application/json' });
      if (authorization) headers.set('authorization', authorization);
      const response = await worker.fetch(new Request(`https://qr.test${path}`, {
        method: 'POST',
        headers,
        body
      }), directEnv);
      expect(response.status).toBe(status);
      expect(reads).toBe(0);
    }
  });

  it('atomically reserves the last active pairing slot across two rooms', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Existing web' }) });
    expect(created.status).toBe(200);
    const existing = await created.json<{ code: string }>();
    const claimed = await api(`/api/v1/pairs/${existing.code}/claim`, { method: 'POST', body: '{}' });
    const mobile = await claimed.json<{ token: string; receiverId: string }>();
    const confirmMobile = (code: string) => api(`/api/v1/pairs/${code}/confirm`, {
      method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token })
    });
    const confirmWeb = (code: string, cookie: string) => api(`/api/v1/pairs/${code}/confirm`, {
      method: 'POST', headers: { cookie }, body: '{}'
    });
    await confirmWeb(existing.code, created.headers.get('set-cookie')!);
    expect((await confirmMobile(existing.code)).status).toBe(200);

    const now = Date.now();
    await env.DB.batch(Array.from({ length: 18 }, (_, index) => [
      env.DB.prepare("INSERT INTO receivers (id, token_hash, kind, label, created_at) VALUES (?, ?, 'web', 'Fixture', ?)")
        .bind(`seeded-web-${index}`, `hash-${index}`, now),
      env.DB.prepare("INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(`seeded-pair-${index}`, `seeded-web-${index}`, mobile.receiverId, now)
    ]).flat());

    const pending: Array<{ code: string; receiverId: string }> = [];
    for (let index = 0; index < 2; index += 1) {
      const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
      expect(created.status).toBe(200);
      const entry = await created.json<{ code: string; receiverId: string }>();
      pending.push(entry);
      const claimed = await api(`/api/v1/pairs/${entry.code}/claim`, {
        method: 'POST', body: JSON.stringify({ mobileReceiverId: mobile.receiverId, mobileToken: mobile.token })
      });
      expect(claimed.status).toBe(200);
      expect((await confirmWeb(entry.code, created.headers.get('set-cookie')!)).status).toBe(200);
    }
    const outcomes = await Promise.all(pending.map(({ code }) => confirmMobile(code)));
    expect(outcomes.map(({ status }) => status).sort()).toEqual([200, 409]);
    const rejected = requiredValue(pending[outcomes.findIndex(({ status }) => status === 409)]);
    expect(await env.DB.prepare('SELECT id FROM receivers WHERE id = ?').bind(rejected.receiverId).first()).toBeNull();
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM pairings WHERE mobile_receiver_id = ? AND revoked_at IS NULL')
      .bind(mobile.receiverId).first('count')).toBe(20);

    await env.DB.batch([
      env.DB.prepare("INSERT INTO receivers (id, token_hash, kind, label, created_at) VALUES ('legacy-web', 'legacy-hash', 'web', 'Legacy', ?)").bind(now),
      env.DB.prepare("INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at) VALUES ('legacy-pair', 'legacy-web', ?, ?)").bind(mobile.receiverId, now)
    ]);
    const authorization = `Bearer ${mobile.token}`;
    const tooMany = await api('/api/v1/handoffs', {
      method: 'POST', headers: { authorization }, body: JSON.stringify({ data: 'ordinary fixture' })
    });
    expect(tooMany.status).toBe(409);
    await expect(tooMany.json()).resolves.toEqual({ error: 'pair_limit_exceeded' });
    const devices = await api('/api/v1/mobile/devices', { headers: { authorization } });
    await expect(devices.json()).resolves.toMatchObject({ deviceCount: 21 });

    const room = env.PAIR_DO.getByName(`pair:${rejected.code}`);
    const waiting = await runInDurableObject(room, async (_room, state) => {
      const session = await state.storage.get<{ pairRetryAt: number; pairRetryCount: number; expiresAt: number }>('pair-session');
      expect(await state.storage.getAlarm()).toBe(session?.expiresAt);
      return session;
    });
    expect(waiting?.pairRetryAt).toBeGreaterThan(Date.now());

    // Simulate two existing paired devices freeing their slots while the confirmation is waiting.
    await env.DB.prepare("UPDATE pairings SET revoked_at = ? WHERE id IN ('legacy-pair', 'seeded-pair-0')").bind(now).run();
    const retry = await confirmMobile(rejected.code);
    expect(retry.status).toBe(409);
    await expect(retry.json()).resolves.toEqual({ error: 'pair_limit_or_unavailable' });
    expect(await env.DB.prepare('SELECT id FROM pairings WHERE id = ?').bind(rejected.code).first()).toBeNull();

    await runInDurableObject(room, async (_room, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      expect(session).toMatchObject({ pairRetryAt: waiting?.pairRetryAt, pairRetryCount: waiting?.pairRetryCount });
      await state.storage.put('pair-session', { ...session, pairRetryAt: 0 });
    });
    const resumed = await confirmMobile(rejected.code);
    await expect(resumed.json()).resolves.toMatchObject({ status: 'paired' });
  });

  it('keeps receiver records unchanged when a previously registered phone is retired during confirmation', async () => {
    const create = () => api('/api/v1/pairs', { method: 'POST', body: '{}' });
    const claim = (code: string, body: string) => api(`/api/v1/pairs/${code}/claim`, { method: 'POST', body });
    const confirmWeb = (code: string, cookie: string) => api(`/api/v1/pairs/${code}/confirm`, {
      method: 'POST', headers: { cookie }, body: '{}'
    });
    const confirmMobile = (code: string, token: string) => api(`/api/v1/pairs/${code}/confirm`, {
      method: 'POST', body: JSON.stringify({ role: 'mobile', token })
    });

    const first = await create();
    const existing = await first.json<{ code: string }>();
    const claimed = await claim(existing.code, '{}');
    const phone = await claimed.json<{ token: string; receiverId: string }>();
    await confirmWeb(existing.code, first.headers.get('set-cookie')!);
    await expect((await confirmMobile(existing.code, phone.token)).json()).resolves.toMatchObject({ status: 'paired' });

    const next = await create();
    const pending = await next.json<{ code: string; receiverId: string }>();
    expect((await claim(pending.code, JSON.stringify({
      mobileReceiverId: phone.receiverId, mobileToken: phone.token
    }))).status).toBe(200);
    expect((await confirmWeb(pending.code, next.headers.get('set-cookie')!)).status).toBe(200);

    const retiredAt = Date.now();
    await env.DB.prepare('UPDATE receivers SET revoked_at = ? WHERE id = ?').bind(retiredAt, phone.receiverId).run();
    const rejected = await confirmMobile(pending.code, phone.token);
    expect(rejected.status).toBe(409);
    await expect(rejected.json()).resolves.toEqual({ error: 'pair_limit_or_unavailable' });
    expect(await env.DB.prepare('SELECT id FROM receivers WHERE id = ?').bind(pending.receiverId).first()).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM pairings WHERE id = ?').bind(pending.code).first()).toBeNull();
    expect(await env.DB.prepare('SELECT mobile_receiver_id FROM pairings WHERE id = ?').bind(existing.code)
      .first('mobile_receiver_id')).toBe(phone.receiverId);
    expect(await env.DB.prepare('SELECT revoked_at FROM receivers WHERE id = ?').bind(phone.receiverId)
      .first('revoked_at')).toBe(retiredAt);
  });

  it('reconciles a pending confirmation after D1 committed and the local deadline expired', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    expect(created.status).toBe(200);
    const { code } = await created.json<{ code: string }>();
    const cookie = created.headers.get('set-cookie')!;
    const claimed = await api(`/api/v1/pairs/${code}/claim`, { method: 'POST', body: '{}' });
    const { token } = await claimed.json<{ token: string }>();
    const pending = await api(`/api/v1/pairs/${code}/confirm`, {
      method: 'POST', body: '{}', headers: { cookie }
    });
    expect(pending.status).toBe(200);
    const paired = await api(`/api/v1/pairs/${code}/confirm`, {
      method: 'POST', body: JSON.stringify({ role: 'mobile', token })
    });
    await expect(paired.json()).resolves.toMatchObject({ status: 'paired' });

    const room = env.PAIR_DO.getByName(`pair:${code}`);
    await runInDurableObject(room, async (instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      if (!session) throw new Error('fixture pairing is missing');
      await state.storage.put('pair-session', { ...session, status: 'pending', persistingPair: true, expiresAt: 0 });
      await instance.alarm();
    });
    const status = await api(`/api/v1/pairs/${code}/status`, { headers: { cookie } });
    await expect(status.json()).resolves.toMatchObject({ status: 'paired' });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM pairings WHERE id = ?').bind(code).first('count')).toBe(1);

    await runInDurableObject(room, async (instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      if (!session) throw new Error('fixture pairing is missing');
      await state.storage.put('pair-session', {
        ...session, status: 'pending', persistingPair: true, expiresAt: 0, pairRetryCount: 5, pairRetryAt: 0
      });
      await state.storage.setAlarm(Date.now() + 5000);
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
      expect(await state.storage.get('pair-session')).toMatchObject({ status: 'pending', pairRetryCount: 5 });
    });
    const resumed = await api(`/api/v1/pairs/${code}/confirm`, { method: 'POST', body: '{}', headers: { cookie } });
    await expect(resumed.json()).resolves.toMatchObject({ status: 'paired' });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM pairings WHERE id = ?').bind(code).first('count')).toBe(1);
  });

  it('requires both devices to confirm before a mobile payload reaches the web inbox', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Test Web' }), headers: { 'content-type': 'application/json' } });
    expect(created.status).toBe(200);
    const web = await created.json<{ code: string; receiverId: string }>();
    const webCookie = created.headers.get('set-cookie');
    expect(webCookie).toContain(`qr_pair_${web.code}=`);

    const claimed = await api(`/api/v1/pairs/${web.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Test Phone' }), headers: { 'content-type': 'application/json' } });
    expect(claimed.status).toBe(200);
    const mobile = await claimed.json<{ token: string; receiverId: string }>();

    const webConfirmed = await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    expect((await webConfirmed.json() as { status: string }).status).toBe('pending');

    const mobileConfirmed = await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });
    expect((await mobileConfirmed.json() as { status: string }).status).toBe('paired');

    const renamed = await api('/api/v1/mobile/label', { method: 'POST', body: JSON.stringify({ label: 'Kenta の Android' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(renamed.json()).resolves.toEqual({ label: 'Kenta の Android' });
    const namedWebStatus = await api(`/api/v1/pairs/${web.code}/status`, { headers: { cookie: requiredValue(webCookie) } });
    await expect(namedWebStatus.json()).resolves.toMatchObject({ peerLabel: 'Kenta の Android' });

    const connectorStatus = await api(`/api/v1/pairs/${web.code}/connector-status`, { headers: { cookie: requiredValue(webCookie) } });
    expect(connectorStatus.status).toBe(200);
    await expect(connectorStatus.json()).resolves.toEqual({ connector: null });
    if (connectorDisabled) {
      const extensionId = env.APPROVED_CHROME_EXTENSION_ID;
      const link = await api(`/api/v1/pairs/${web.code}/connector-link`, {
        method: 'POST', headers: { cookie: requiredValue(webCookie) },
        body: JSON.stringify({ extensionId, delivery: 'chrome-runtime' }),
      });
      expect(link.status).toBe(403);
      await expect(link.json()).resolves.toEqual({ error: 'connector_unavailable' });
    }

    const socketResponse = await api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: requiredValue(webCookie), upgrade: 'websocket' } });
    expect(socketResponse.status).toBe(101);
    expect(socketResponse.webSocket).not.toBeNull();
    socketResponse.webSocket!.accept();

    const otherTabs = await Promise.all(Array.from({ length: 3 }, () =>
      api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: requiredValue(webCookie), upgrade: 'websocket' } }),
    ));
    for (const tab of otherTabs) {
      expect(tab.status).toBe(101);
      tab.webSocket!.accept();
    }
    const waitForSlot = await api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: requiredValue(webCookie), upgrade: 'websocket' } });
    expect(waitForSlot.status).toBe(429);
    expect(await env.DB.prepare('SELECT COUNT(*) AS total FROM web_socket_leases WHERE code = ?').bind(web.code).first('total')).toBe(4);
    for (const tab of otherTabs) tab.webSocket!.close(1000);
    await expect.poll(async () => {
      await worker.scheduled(createScheduledController({ cron: '* * * * *' }), env);
      return env.DB.prepare('SELECT COUNT(*) AS total FROM web_socket_leases WHERE code = ?').bind(web.code).first('total');
    }).toBe(1);
    const mainLease = await env.DB.prepare('SELECT id FROM web_socket_leases WHERE code = ?').bind(web.code).first('id');
    const replacement = await api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: requiredValue(webCookie), upgrade: 'websocket' } });
    expect(replacement.status).toBe(101);
    replacement.webSocket!.accept();
    const retired = new Promise<CloseEvent>(resolve => replacement.webSocket!.addEventListener('close', resolve, { once: true }));
    const now = Date.now();
    await env.DB.prepare('UPDATE web_socket_leases SET retire_at = ? WHERE code = ? AND id <> ?')
      .bind(now - 1, web.code, mainLease).run();
    await worker.scheduled(createScheduledController({ cron: '* * * * *', scheduledTime: now }), env);
    await expect(retired).resolves.toMatchObject({ code: 1001 });
    await expect.poll(async () => {
      await worker.scheduled(createScheduledController({ cron: '* * * * *' }), env);
      return env.DB.prepare('SELECT COUNT(*) AS total FROM web_socket_leases WHERE code = ?').bind(web.code).first('total');
    }).toBe(1);

    const sent = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ receiverId: mobile.receiverId, data: 'example.com/from-phone' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    expect(sent.status).toBe(202);
    const handoff = await sent.json<{ handoffs: Array<{ code: string; eventId: string }> }>();

    const denied = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`);
    expect(denied.status).toBe(401);
    const deniedDirect = await api(`/api/v1/pairs/${web.code}/events?event=${requiredValue(handoff.handoffs[0]).eventId}`);
    expect(deniedDirect.status).toBe(401);

    const inbox = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`, { headers: { cookie: requiredValue(webCookie) } });
    expect(inbox.status).toBe(200);
    await expect(inbox.json()).resolves.toMatchObject({ events: [{ data: 'example.com/from-phone', host: 'example.com', openUrl: 'https://example.com/from-phone' }] });

    const directEvent = await api(`/api/v1/pairs/${web.code}/events?event=${requiredValue(handoff.handoffs[0]).eventId}`, { headers: { cookie: requiredValue(webCookie) } });
    expect(directEvent.status).toBe(200);
    await expect(directEvent.json()).resolves.toMatchObject({ events: [{ id: requiredValue(handoff.handoffs[0]).eventId, openUrl: 'https://example.com/from-phone' }] });

    const beforeAck = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(beforeAck.json()).resolves.toMatchObject({ total: 1, acknowledged: 0, pending: 1 });
    const acknowledged = await api(`/api/v1/pairs/${web.code}/ack`, { method: 'POST', body: JSON.stringify({ eventId: requiredValue(handoff.handoffs[0]).eventId }), headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    await expect(acknowledged.json()).resolves.toMatchObject({ status: 'acknowledged', eventId: requiredValue(handoff.handoffs[0]).eventId });
    const afterAck = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(afterAck.json()).resolves.toMatchObject({ total: 1, acknowledged: 1, pending: 0 });

    const subscribe = (endpoint: string) => api(`/api/v1/pairs/${web.code}/push-subscriptions`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) },
      body: JSON.stringify({ subscription: { endpoint, keys: { p256dh: 'key', auth: 'auth' } } }),
    });
    expect((await subscribe('https://push.example.test/subscription')).status).toBe(400);
    for (let index = 0; index < 4; index += 1) {
      expect((await subscribe(`https://fcm.googleapis.com/fcm/send/fixture-${index}`)).status).toBe(201);
    }
    expect((await subscribe('https://fcm.googleapis.com/fcm/send/fixture-4')).status).toBe(409);
    expect((await subscribe('https://fcm.googleapis.com/fcm/send/fixture-0')).status).toBe(201);

    const pair = env.PAIR_DO.get(env.PAIR_DO.idFromName(`pair:${web.code}`));
    await runInDurableObject(pair, async (_room, state) => {
      const now = Date.now();
      await state.storage.put('handoff-events', Array.from({ length: 64 }, (_, index) => ({
        id: `fixture-${index}`, createdAt: now, expiresAt: now + 60_000, data: 'hello',
      })));
    });
    const fullQueue = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ data: 'hello' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    expect(fullQueue.status).toBe(503);
    const fullInbox = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`, { headers: { cookie: requiredValue(webCookie) } });
    const { events: queued } = await fullInbox.json<{ events: Array<{ id: string }> }>();
    expect(queued.map(({ id }) => id)).toEqual(Array.from({ length: 64 }, (_, index) => `fixture-${index}`));

    const revoked = await api(`/api/v1/pairs/${web.code}/revoke`, { method: 'POST', body: '{}' , headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    expect(await revoked.json()).toEqual({ status: 'revoked' });
    const inboxAfterRevoke = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`, { headers: { cookie: requiredValue(webCookie) } });
    expect(inboxAfterRevoke.status).toBe(401);
    const socketAfterRevoke = await api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: requiredValue(webCookie), upgrade: 'websocket' } });
    expect(socketAfterRevoke.status).toBe(401);
    const handoffAfterRevoke = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ data: 'https://example.com/after-revoke' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    expect(handoffAfterRevoke.status).toBe(409);
  });

  it('fans one stable mobile identity out to multiple PC receivers and revokes only the chosen PC', async () => {
    const firstCreated = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Mac のブラウザ' }), headers: { 'content-type': 'application/json' } });
    const firstWeb = await firstCreated.json<{ code: string; receiverId: string }>();
    const firstCookie = firstCreated.headers.get('set-cookie')!;
    const firstClaim = await api(`/api/v1/pairs/${firstWeb.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Kenta の Android' }), headers: { 'content-type': 'application/json' } });
    const mobile = await firstClaim.json<{ token: string; receiverId: string }>();
    await api(`/api/v1/pairs/${firstWeb.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: firstCookie } });
    await api(`/api/v1/pairs/${firstWeb.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });

    const secondCreated = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Windows のブラウザ' }), headers: { 'content-type': 'application/json' } });
    const secondWeb = await secondCreated.json<{ code: string; receiverId: string }>();
    const secondCookie = secondCreated.headers.get('set-cookie')!;
    const secondClaim = await api(`/api/v1/pairs/${secondWeb.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'ignored', mobileReceiverId: mobile.receiverId, mobileToken: mobile.token }), headers: { 'content-type': 'application/json' } });
    expect(secondClaim.status).toBe(200);
    await expect(secondClaim.json()).resolves.toMatchObject({ receiverId: mobile.receiverId, token: mobile.token });
    await api(`/api/v1/pairs/${secondWeb.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: secondCookie } });
    await api(`/api/v1/pairs/${secondWeb.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });

    const devices = await api('/api/v1/mobile/devices', { headers: { authorization: `Bearer ${mobile.token}` } });
    await expect(devices.json()).resolves.toMatchObject({ deviceCount: 2, devices: [{ id: secondWeb.code, attemptId: secondWeb.receiverId, label: 'Windows のブラウザ' }, { id: firstWeb.code, attemptId: firstWeb.receiverId, label: 'Mac のブラウザ' }] });

    const sent = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ data: 'https://example.com/to-both' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    expect(sent.status).toBe(202);
    const handoff = await sent.json<{ total: number; handoffs: Array<{ code: string; eventId: string }> }>();
    expect(handoff.total).toBe(2);
    for (const [web, cookie] of [[firstWeb, firstCookie], [secondWeb, secondCookie]] as const) {
      const inbox = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`, { headers: { cookie } });
      await expect(inbox.json()).resolves.toMatchObject({ events: [{ data: 'https://example.com/to-both' }] });
    }
    const firstReceipt = handoff.handoffs.find((item) => item.code === firstWeb.code)!;
    const secondReceipt = handoff.handoffs.find((item) => item.code === secondWeb.code)!;
    const acknowledgeFirst = () => api(`/api/v1/pairs/${firstWeb.code}/ack`, {
      method: 'POST',
      body: JSON.stringify({ eventId: firstReceipt.eventId }),
      headers: { 'content-type': 'application/json', cookie: firstCookie },
    });
    const firstAcknowledgement = await acknowledgeFirst();
    expect(firstAcknowledgement.status).toBe(200);
    const originalReceipt = await firstAcknowledgement.json<{ status: string; eventId: string; acknowledgedAt: number }>();
    expect(originalReceipt).toEqual({ status: 'acknowledged', eventId: firstReceipt.eventId, acknowledgedAt: expect.any(Number) });

    // A receiver can retry after the first acknowledgement committed but its response was lost.
    // Wait for the clock to advance so a timestamp overwrite cannot match by chance.
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(originalReceipt.acknowledgedAt), { interval: 1 });
    const retries = await Promise.all([acknowledgeFirst(), acknowledgeFirst()]);
    for (const retry of retries) {
      expect(retry.status).toBe(200);
      await expect(retry.json()).resolves.toEqual(originalReceipt);
    }
    const firstPair = env.PAIR_DO.getByName(`pair:${firstWeb.code}`);
    const storedReceipt = await runInDurableObject(firstPair, async (_room, state) => {
      const events = await state.storage.get<Array<{ id: string; acknowledgedAt?: number }>>('handoff-events');
      return events?.find(({ id }) => id === firstReceipt.eventId)?.acknowledgedAt;
    });
    expect(storedReceipt).toBe(originalReceipt.acknowledgedAt);
    const partial = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    const partialStatus = await partial.json<{ handoffs: Array<{ code: string; eventId: string; status: string }> }>();
    expect(partialStatus).toMatchObject({ total: 2, acknowledged: 1, pending: 1 });
    expect(partialStatus.handoffs).toHaveLength(2);
    expect(partialStatus.handoffs.find(({ code }) => code === firstWeb.code)).toEqual({
      code: firstWeb.code, eventId: firstReceipt.eventId, status: 'acknowledged',
    });
    expect(partialStatus.handoffs.find(({ code }) => code === secondWeb.code)).toEqual({
      code: secondWeb.code, eventId: secondReceipt.eventId, status: 'pending',
    });
    await api(`/api/v1/pairs/${secondWeb.code}/ack`, { method: 'POST', body: JSON.stringify({ eventId: secondReceipt.eventId }), headers: { 'content-type': 'application/json', cookie: secondCookie } });
    const complete = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(complete.json()).resolves.toMatchObject({ total: 2, acknowledged: 2, pending: 0 });

    const revoke = (attemptId: string) => api(`/api/v1/pairs/${firstWeb.code}/revoke`, {
      method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token, attemptId }),
    });
    const stale = await revoke(secondWeb.receiverId);
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toEqual({ error: 'pair_attempt_changed' });
    expect((await revoke(firstWeb.receiverId)).status).toBe(200);
    const remaining = await api('/api/v1/mobile/devices', { headers: { authorization: `Bearer ${mobile.token}` } });
    await expect(remaining.json()).resolves.toMatchObject({ deviceCount: 1, devices: [{ id: secondWeb.code, label: 'Windows のブラウザ' }] });

    const sentAfterRevoke = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ data: 'https://example.com/second-only' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(sentAfterRevoke.json()).resolves.toMatchObject({ status: 'pending', total: 1 });
    const firstInbox = await api(`/api/v1/pairs/${firstWeb.code}/events?receiver=${firstWeb.receiverId}`, { headers: { cookie: firstCookie } });
    expect(firstInbox.status).toBe(401);
    const secondInbox = await api(`/api/v1/pairs/${secondWeb.code}/events?receiver=${secondWeb.receiverId}`, { headers: { cookie: secondCookie } });
    const secondEvents = await secondInbox.json<{ events: Array<{ data: string }> }>();
    expect(secondEvents.events.some((event) => event.data === 'https://example.com/second-only')).toBe(true);
  });

  it('allows the mobile receiver to revoke a paired connection', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Web' }), headers: { 'content-type': 'application/json' } });
    const web = await created.json<{ code: string; receiverId: string }>();
    const webCookie = created.headers.get('set-cookie');
    const claimed = await api(`/api/v1/pairs/${web.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Phone' }), headers: { 'content-type': 'application/json' } });
    const mobile = await claimed.json<{ token: string; receiverId: string }>();
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });

    const revoked = await api(`/api/v1/pairs/${web.code}/revoke`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });
    expect(await revoked.json()).toEqual({ status: 'revoked' });
    const status = await api(`/api/v1/pairs/${web.code}/status`, { headers: { cookie: requiredValue(webCookie) } });
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toEqual({ status: 'revoked', code: web.code, attemptId: web.receiverId, receiverId: web.receiverId });
    const mobileHeaders = { authorization: `Bearer ${mobile.token}`, 'x-qr-role': 'mobile' };
    for (const headers of [mobileHeaders, { ...mobileHeaders, 'x-qr-pair-attempt': web.receiverId }]) {
      const current = await api(`/api/v1/pairs/${web.code}/status`, { headers });
      expect(current.status).toBe(200);
      await expect(current.json()).resolves.toEqual({ status: 'revoked', code: web.code, attemptId: web.receiverId, receiverId: mobile.receiverId });
    }
    const socket = await api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: requiredValue(webCookie), upgrade: 'websocket' } });
    expect(socket.status).toBe(401);
  });

  it('finishes a mobile revocation from the durable alarm after a temporary database failure', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: '{}' });
    const web = await created.json<{ code: string; receiverId: string }>();
    const cookie = created.headers.get('set-cookie')!;
    const claimed = await api(`/api/v1/pairs/${web.code}/claim`, { method: 'POST', body: '{}' });
    const mobile = await claimed.json<{ token: string; receiverId: string }>();
    const confirm = `/api/v1/pairs/${web.code}/confirm`;
    await api(confirm, { method: 'POST', body: '{}', headers: { cookie } });
    await expect((await api(confirm, {
      method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token })
    })).json()).resolves.toMatchObject({ status: 'paired' });

    const room = env.PAIR_DO.getByName(`pair:${web.code}`);
    const revoke = () => api(`/api/v1/pairs/${web.code}/revoke`, {
      method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token })
    });
    await env.DB.prepare(`CREATE TRIGGER fixture_revoke_failure BEFORE UPDATE OF revoked_at ON pairings
      BEGIN SELECT RAISE(ABORT, 'temporary fixture failure'); END`).run();
    let requestedAt: number | undefined;
    try {
      const response = await revoke();
      expect(response.status).toBe(503);
      expect(response.headers.get('x-qr-internal-revoke-persisted')).toBeNull();
      expect((await api(`/api/v1/pairs/${web.code}/status`, { headers: { cookie } })).status).toBe(503);
      expect(await env.DB.prepare('SELECT revoked_at FROM pairings WHERE id = ?').bind(web.code).first())
        .toEqual({ revoked_at: null });
      await runInDurableObject(room, async (_instance, state) => {
        const session = await state.storage.get<{ status: string; revokeRequestedAt: number }>('pair-session');
        expect(session?.status).toBe('revoked');
        requestedAt = session?.revokeRequestedAt;
        expect(requestedAt).toBeTypeOf('number');
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
      expect(await runDurableObjectAlarm(room)).toBe(true);
      await runInDurableObject(room, async (_instance, state) => {
        const session = await state.storage.get<{ revokeRetryDelayMs: number }>('pair-session');
        expect(session?.revokeRetryDelayMs).toBe(10_000);
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
    } finally {
      await env.DB.prepare('DROP TRIGGER fixture_revoke_failure').run();
    }

    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await env.DB.prepare('SELECT revoked_at FROM pairings WHERE id = ?').bind(web.code).first())
      .toEqual({ revoked_at: requestedAt });
    expect(await env.DB.prepare('SELECT revoked_at FROM receivers WHERE id = ?').bind(mobile.receiverId).first())
      .toEqual({ revoked_at: null });
    const replay = await revoke();
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-qr-internal-revoke-persisted')).toBeNull();
    await expect(replay.json()).resolves.toEqual({ status: 'revoked' });
    expect(await runDurableObjectAlarm(room)).toBe(false);

    // Resume from the durable state left if D1 committed before the room saved its acknowledgement.
    await runInDurableObject(room, async (_instance, state) => {
      const session = await state.storage.get<Record<string, unknown>>('pair-session');
      expect(session?.['revokePersisted']).toBe(true);
      await state.storage.put('pair-session', {
        ...session, revokePersisted: false, revokeRequestedAt: requestedAt, revokeRequestedBy: 'mobile',
      });
      await state.storage.setAlarm(Date.now() + 5_000);
    });
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await env.DB.prepare('SELECT revoked_at FROM pairings WHERE id = ?').bind(web.code).first())
      .toEqual({ revoked_at: requestedAt });
    expect(await runDurableObjectAlarm(room)).toBe(false);

    const legacy = (generation: string, action: 'status' | 'revoke') => worker.fetch(new Request(
      `https://qr.test/api/v1/pairs/${web.code}/${action}`, action === 'status'
        ? { headers: { cookie } } : { method: 'POST', headers: { cookie }, body: '{}' }
    ), {
      ...env,
      PAIR_DO: {
        idFromName: env.PAIR_DO.idFromName.bind(env.PAIR_DO),
        get: () => ({
          fetch: async (input: string | Request) => {
            const url = new URL(typeof input === 'string' ? input : input.url);
            return url.pathname === '/status'
              ? Response.json({ status: 'revoked', attemptId: generation, receiverId: generation })
              : Response.json({ status: 'revoked' });
          },
        }),
      },
    } as unknown as Parameters<typeof worker.fetch>[1]);
    const unconfirmed = await legacy('different-generation', 'revoke');
    expect(unconfirmed.status).toBe(503);
    expect(unconfirmed.headers.get('set-cookie')).toBeNull();
    const unconfirmedStatus = await legacy('different-generation', 'status');
    expect(unconfirmedStatus.status).toBe(503);
    await expect(unconfirmedStatus.json()).resolves.toEqual({ error: 'pairing_retry_pending' });
    const confirmed = await legacy(web.receiverId, 'revoke');
    expect(confirmed.status).toBe(200);
    expect(confirmed.headers.get('set-cookie')).toContain('Max-Age=0');
    const confirmedStatus = await legacy(web.receiverId, 'status');
    expect(confirmedStatus.status).toBe(200);
    await expect(confirmedStatus.json()).resolves.toMatchObject({ status: 'revoked', attemptId: web.receiverId });
    expect(await env.DB.prepare('SELECT revoked_at FROM pairings WHERE id = ?').bind(web.code).first())
      .toEqual({ revoked_at: requestedAt });
  });

  it('does not claim delivery when one active pairing cannot accept the handoff', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Web' }), headers: { 'content-type': 'application/json' } });
    const web = await created.json<{ code: string }>();
    const webCookie = created.headers.get('set-cookie')!;
    const claimed = await api(`/api/v1/pairs/${web.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Phone' }), headers: { 'content-type': 'application/json' } });
    const mobile = await claimed.json<{ token: string }>();
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: webCookie } });
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });
    const stub = env.PAIR_DO.getByName(`pair:${web.code}`);
    await runInDurableObject(stub, async (_instance, objectState) => {
      const session = await objectState.storage.get<{ status: string }>('pair-session');
      if (!session) throw new Error('pair session is missing');
      session.status = 'revoked';
      await objectState.storage.put('pair-session', session);
    });

    const sent = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ data: 'https://example.com/not-confirmed' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    expect(sent.status).toBe(503);
    await expect(sent.json()).resolves.toEqual({ error: 'delivery_failed' });
  });

  it('expires a pending pairing before it can be claimed', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Expiry Web' }), headers: { 'content-type': 'application/json' } });
    const pair = await created.json<{ code: string }>();
    const stub = env.PAIR_DO.getByName(`pair:${pair.code}`);
    await runInDurableObject(stub, async (instance, objectState) => {
      const session = await objectState.storage.get<{ expiresAt: number }>('pair-session');
      if (!session) throw new Error('pair session is missing');
      session.expiresAt = Date.now() - 1;
      await objectState.storage.put('pair-session', session);
      await instance.alarm();
    });

    const claimed = await api(`/api/v1/pairs/${pair.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Late Phone' }), headers: { 'content-type': 'application/json' } });
    expect(claimed.status).toBe(410);
  });

  it.skipIf(connectorDisabled)('links a Chrome connector to an existing web receiver without a second mobile pairing', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Web' }), headers: { 'content-type': 'application/json' } });
    const web = await created.json<{ code: string }>();
    const webCookie = created.headers.get('set-cookie');
    const claimed = await api(`/api/v1/pairs/${web.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Phone' }), headers: { 'content-type': 'application/json' } });
    const mobile = await claimed.json<{ token: string; receiverId: string }>();
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });

    const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
    const direct = env.CONNECTOR_RUNTIME_V2 === 'true';
    const createLink = (selectedId: string, delivery?: string) => api(`/api/v1/pairs/${web.code}/connector-link`, {
      method: 'POST',
      body: JSON.stringify({ extensionId: selectedId, delivery }),
      headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) },
    });
    if (direct) {
      expect((await createLink(extensionId)).status).toBe(400);
      const wrongExtension = await createLink('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'chrome-runtime');
      expect(wrongExtension.status, await wrongExtension.text()).toBe(403);
      const beforeSwitch = await worker.fetch(new Request(`https://qr.test/api/v1/pairs/${web.code}/connector-link`, {
        method: 'POST',
        body: JSON.stringify({ extensionId }),
        headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) },
      }), { ...env, CONNECTOR_RUNTIME_V2: 'false' } as Parameters<typeof worker.fetch>[1]);
      expect(beforeSwitch.status).toBe(200);
      const { token: previousToken } = await beforeSwitch.json<{ token: string }>();
      const previousLink = await api('/api/v1/connector-links/claim', {
        method: 'POST',
        body: JSON.stringify({
          token: previousToken,
          extensionId,
          subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/test', keys: { p256dh: 'key', auth: 'auth' } },
        }),
        headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` },
      });
      expect(previousLink.status).toBe(410);
    }
    const linked = await createLink(extensionId, direct ? 'chrome-runtime' : undefined);
    expect(linked.status).toBe(200);
    const { token, delivery } = await linked.json<{ token: string; delivery: string }>();
    expect(delivery).toBe(direct ? 'chrome-runtime' : 'page-bridge');
    expect(token.startsWith('runtime.')).toBe(direct);
    const connectorClaim = await api('/api/v1/connector-links/claim', { method: 'POST', body: JSON.stringify({ token, extensionId, subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/connector', keys: { p256dh: 'key', auth: 'auth' } } }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(connectorClaim.status).toBe(201);
    const connector = await connectorClaim.json<{ connector: { id: string; token: string; code: string } }>();
    expect(connector.connector.code).toBe(web.code);

    const status = await api(`/api/v1/pairs/${web.code}/connector-status`, { headers: { cookie: requiredValue(webCookie) } });
    await expect(status.json()).resolves.toMatchObject({ connector: { id: connector.connector.id, extensionId } });
    const health = await api(`/api/v1/pairs/${web.code}/connector-health?connector=${connector.connector.id}`, { headers: { authorization: `Bearer ${connector.connector.token}` } });
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ status: 'active' });
    const connect = (linked = connector.connector) => api(`/api/v1/pairs/${web.code}/connector-ws?connector=${linked.id}`, { headers: { upgrade: 'websocket', 'sec-websocket-protocol': `qr-scan.${linked.token}` } });
    const connectorSocket = await connect();
    expect(connectorSocket.status).toBe(101);
    const activeSocket = connectorSocket.webSocket!;
    activeSocket.accept();
    const overlap = await connect();
    expect(overlap.status).toBe(101);
    overlap.webSocket!.accept();
    expect((await connect()).status).toBe(409);

    const connectorId = connector.connector.id;
    await env.DB.prepare('UPDATE receiver_connectors SET last_seen_at = 0 WHERE id = ?').bind(connectorId).run();
    const lastSeen = async () => (await env.DB.prepare('SELECT last_seen_at FROM receiver_connectors WHERE id = ?').bind(connectorId).first<number>('last_seen_at'))!;
    activeSocket.send('ping');
    await expect.poll(lastSeen).toBeGreaterThan(0);
    const firstHeartbeat = await lastSeen();
    const room = env.PAIR_DO.getByName(`pair:${web.code}`);
    await runInDurableObject(room, async (instance, state) => {
      const sockets = state.getWebSockets('connector');
      expect(sockets).toHaveLength(2);
      const overlapSocket = requiredValue(sockets[1]);
      const transactions = vi.spyOn(state.storage, 'transaction');
      try {
        await Promise.all([
          instance.webSocketMessage(overlapSocket, 'ping'),
          instance.webSocketMessage(overlapSocket, 'ping'),
        ]);
        expect(transactions).toHaveBeenCalledTimes(1);
        const attachment = overlapSocket.deserializeAttachment() as { heartbeatAttemptAt: number };
        overlapSocket.serializeAttachment({ ...attachment, heartbeatAttemptAt: Date.now() - 20_000 });
        await instance.webSocketMessage(overlapSocket, 'ping');
        expect(transactions).toHaveBeenCalledTimes(2);
      } finally {
        transactions.mockRestore();
      }
      const attachment = overlapSocket.deserializeAttachment() as { activityAt: number };
      overlapSocket.serializeAttachment({ ...attachment, activityAt: Date.now() - 160_000 });
    });
    expect(await lastSeen()).toBe(firstHeartbeat);

    // A room can have several registered connector IDs in legacy mode.
    await runInDurableObject(room, async (instance, state) => {
      const stored = await state.storage.get<Record<string, unknown>>('pair-session');
      const sockets = state.getWebSockets('connector');
      const at = Date.now();
      const priorWrites = Array.from({ length: 4 }, (_, id) => ({ extensionId: `fixture-${id}`, at }));
      await state.storage.put('pair-session', { ...stored, connectorHeartbeatWrites: priorWrites });
      const attachment: unknown = requiredValue(sockets[0]).deserializeAttachment();
      if (!attachment || typeof attachment !== "object") throw new Error("Missing socket attachment");
      requiredValue(sockets[0]).serializeAttachment({ ...attachment, heartbeatAttemptAt: at - 20_000 });
      await instance.webSocketMessage(requiredValue(sockets[0]), 'ping');
      expect(await state.storage.get('pair-session')).toMatchObject({ connectorHeartbeatWrites: priorWrites });
      await state.storage.put('pair-session', {
        ...stored,
        connectorHeartbeatWrites: priorWrites.map((entry) => ({ ...entry, at: at - 61_000 })),
      });
    });
    expect(await lastSeen()).toBe(firstHeartbeat);
    const resumed = await connect();
    expect(resumed.status).toBe(101);
    resumed.webSocket!.accept();
    resumed.webSocket!.send('ping');
    await expect.poll(lastSeen).toBeGreaterThan(firstHeartbeat);
    const deliveredEvent = new Promise<string>((resolve) => activeSocket.addEventListener('message', ({ data }) => {
      const payload = JSON.parse(data as string) as { type: string; eventId: string };
      if (payload.type === 'handoff') resolve(payload.eventId);
    }));

    const sent = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ data: 'https://example.com/connector-event' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    expect(sent.status).toBe(202);
    const handoff = await sent.json<{ handoffs: Array<{ eventId: string }> }>();
    await expect(deliveredEvent).resolves.toBe(requiredValue(handoff.handoffs[0]).eventId);
    const connectorEvents = await api(`/api/v1/pairs/${web.code}/connector-events?connector=${connector.connector.id}`, { headers: { authorization: `Bearer ${connector.connector.token}` } });
    const { events } = await connectorEvents.json<{ events: Array<{ id: string; data: string }> }>();
    const handoffEvent = events.find((event) => event.data === 'https://example.com/connector-event');
    expect(handoffEvent).toBeDefined();
    const connectorEvent = await api(`/api/v1/pairs/${web.code}/connector-events?connector=${connector.connector.id}&event=${handoffEvent!.id}`, { headers: { authorization: `Bearer ${connector.connector.token}` } });
    await expect(connectorEvent.json()).resolves.toMatchObject({ events: [{ id: handoffEvent!.id, data: 'https://example.com/connector-event' }] });
    const missingConnectorEvent = await api(`/api/v1/pairs/${web.code}/connector-events?connector=${connector.connector.id}&event=missing`, { headers: { authorization: `Bearer ${connector.connector.token}` } });
    await expect(missingConnectorEvent.json()).resolves.toEqual({ events: [] });
    const connectorAck = await api(`/api/v1/pairs/${web.code}/ack?connector=${connector.connector.id}`, { method: 'POST', body: JSON.stringify({ eventId: requiredValue(handoff.handoffs[0]).eventId }), headers: { 'content-type': 'application/json', authorization: `Bearer ${connector.connector.token}` } });
    await expect(connectorAck.json()).resolves.toMatchObject({ status: 'acknowledged', eventId: requiredValue(handoff.handoffs[0]).eventId });
    const connectorReceipt = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(connectorReceipt.json()).resolves.toMatchObject({ total: 1, acknowledged: 1 });

    const beforeRevocation = await lastSeen();
    await env.DB.prepare('UPDATE pairings SET revoked_at = ? WHERE id = ?').bind(Date.now(), web.code).run();
    try {
      await runInDurableObject(room, async (instance, state) => {
        const stored = await state.storage.get<Record<string, unknown>>('pair-session');
        await state.storage.put('pair-session', { ...stored, connectorHeartbeatWrites: [] });
        const live = state.getWebSockets('connector').find((socket) => socket.readyState === WebSocket.OPEN)!;
        const attachment = live.deserializeAttachment() as { heartbeatAttemptAt?: number };
        live.serializeAttachment({ ...attachment, heartbeatAttemptAt: Date.now() - 20_000 });
        await instance.webSocketMessage(live, 'ping');
      });
      expect(await lastSeen()).toBe(beforeRevocation);
    } finally {
      await env.DB.prepare('UPDATE pairings SET revoked_at = NULL WHERE id = ?').bind(web.code).run();
    }

    async function claimConnector(id: string, endpoint: string) {
      const link = await createLink(id, direct ? 'chrome-runtime' : undefined);
      expect(link.status).toBe(200);
      const { token } = await link.json<{ token: string }>();
      const result = await api('/api/v1/connector-links/claim', {
        method: 'POST',
        body: JSON.stringify({ token, extensionId: id, subscription: { endpoint, keys: { p256dh: 'key', auth: 'auth' } } }),
        headers: { 'content-type': 'application/json', origin: `chrome-extension://${id}` },
      });
      expect(result.status).toBe(201);
      const { connector } = await result.json<{ connector: { id: string; token: string; code: string } }>();
      return connector;
    }
    async function linkConnector(id: string, endpoint: string) {
      const connector = await claimConnector(id, endpoint);
      const response = await connect(connector);
      expect(response.status).toBe(101);
      response.webSocket!.accept();
      return { id: connector.id, socket: response.webSocket! };
    }
    const legacyPeer = direct ? null : await linkConnector('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'https://fcm.googleapis.com/fcm/send/other');
    const oldOverlap = await connect();
    expect(oldOverlap.status).toBe(101);
    oldOverlap.webSocket!.accept();
    const replacement = await claimConnector(extensionId, 'https://fcm.googleapis.com/fcm/send/replacement');
    await runInDurableObject(room, async (instance, state) => {
      const inherited = state.getWebSockets('connector').filter((socket) => socket.readyState === WebSocket.OPEN
        && (socket.deserializeAttachment() as { connectorId: string }).connectorId === connectorId);
      expect(inherited).toHaveLength(2);
      for (const socket of inherited) socket.serializeAttachment({ role: 'connector', connectorId });

      const membership = instance as unknown as { getActiveConnectorSockets: (receiverId: string, sockets?: WebSocket[]) => Promise<WebSocket[]> };
      const unavailable = vi.spyOn(membership, 'getActiveConnectorSockets').mockRejectedValueOnce(new Error('Fixture D1 temporarily unavailable'));
      try {
        const response = await instance.fetch(new Request('https://room.test/connector-ws', {
          headers: {
            upgrade: 'websocket',
            'x-qr-connector-id': replacement.id,
            'x-qr-connector-token': replacement.token,
            'sec-websocket-protocol': `qr-scan.${replacement.token}`,
          },
        }));
        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toEqual({ error: 'connector_temporarily_unavailable' });
        expect(unavailable).toHaveBeenCalled();
        expect(inherited.every((socket) => socket.readyState === WebSocket.OPEN)).toBe(true);
        expect(state.getWebSockets('connector').some((socket) =>
          (socket.deserializeAttachment() as { connectorId: string }).connectorId === replacement.id)).toBe(false);
      } finally {
        unavailable.mockRestore();
      }
    });
    const recovered = await connect(replacement);
    expect(recovered.status).toBe(101);
    recovered.webSocket!.accept();
    await runInDurableObject(room, async (_, state) => {
      const openIds = state.getWebSockets('connector').filter((socket) => socket.readyState === WebSocket.OPEN)
        .map((socket) => (socket.deserializeAttachment() as { connectorId: string }).connectorId);
      expect(openIds).not.toContain(connectorId);
      expect(openIds).toContain(replacement.id);
      if (legacyPeer) expect(openIds).toContain(legacyPeer.id);
    });

    if (legacyPeer) {
      const legacy = [legacyPeer];
      for (const suffix of 'bcdefghi') {
        legacy.push(await linkConnector(suffix.repeat(32), `https://fcm.googleapis.com/fcm/send/legacy-${suffix}`));
      }
      const newest = legacy.at(-1)!;
      await runInDurableObject(room, async (instance, state) => {
        const stored = await state.storage.get<Record<string, unknown>>('pair-session');
        const at = Date.now();
        const priorWrites = Array.from({ length: 4 }, (_, id) => ({ extensionId: `fixture-${id}`, at }));
        await state.storage.put('pair-session', { ...stored, connectorHeartbeatWrites: priorWrites });
        const live = state.getWebSockets('connector').find((socket) => socket.readyState === WebSocket.OPEN
          && (socket.deserializeAttachment() as { connectorId?: string })?.connectorId === newest.id)!;
        const attachment = live.deserializeAttachment() as { activityAt: number };
        live.serializeAttachment({ ...attachment, activityAt: at - 160_000 });
        await instance.webSocketMessage(live, 'ping');
        expect((live.deserializeAttachment() as { activityAt: number }).activityAt).toBeGreaterThanOrEqual(at);
        expect(await state.storage.get('pair-session')).toMatchObject({ connectorHeartbeatWrites: priorWrites });
      });
      const deliveries = [...legacy.map(({ socket }) => socket), recovered.webSocket!].map((socket) => new Promise<string>((resolve) => {
        socket.addEventListener('message', ({ data }) => {
          const payload = JSON.parse(data as string) as { type: string; eventId: string };
          if (payload.type === 'handoff') resolve(payload.eventId);
        });
      }));
      const result = await api('/api/v1/handoffs', {
        method: 'POST', body: JSON.stringify({ data: 'https://example.com/legacy-connectors' }),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` },
      });
      expect(result.status).toBe(202);
      const { handoffs } = await result.json<{ handoffs: Array<{ eventId: string }> }>();
      await expect(Promise.all(deliveries)).resolves.toEqual(Array(deliveries.length).fill(requiredValue(handoffs[0]).eventId));
    }

    await runInDurableObject(room, async (instance, state) => {
      for (const socket of state.getWebSockets('connector')) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        const attachment = socket.deserializeAttachment() as { activityAt: number };
        socket.serializeAttachment({ ...attachment, activityAt: Date.now() - 160_000 });
      }
      const roomDelivery = instance as unknown as { dispatchHandoffPush: (...args: unknown[]) => Promise<void> };
      const push = vi.spyOn(roomDelivery, 'dispatchHandoffPush').mockResolvedValue(undefined);
      try {
        const sent = await instance.fetch(new Request('https://pair.internal/handoffs', {
          method: 'POST',
          body: JSON.stringify({ senderId: mobile.receiverId, data: 'https://example.com/offline-connector' }),
        }));
        expect(sent.status).toBe(201);
        expect(push).toHaveBeenCalledOnce();
      } finally {
        push.mockRestore();
      }
    });

    const oldLink = await api(`/api/v1/pairs/${web.code}/connector-link`, { method: 'POST', body: JSON.stringify({ extensionId, delivery: 'chrome-runtime' }), headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    const pending = await oldLink.json<{ token: string }>();
    const disconnected = await api(`/api/v1/pairs/${web.code}/connector-disconnect`, { method: 'POST', body: JSON.stringify({ extensionId }), headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    expect(disconnected.status).toBe(200);
    const rejectedAfterDisconnect = await api('/api/v1/connector-links/claim', { method: 'POST', body: JSON.stringify({ token: pending.token, extensionId, subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/connector', keys: { p256dh: 'key', auth: 'auth' } } }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(rejectedAfterDisconnect.status).toBe(410);
    const afterDisconnect = await api(`/api/v1/pairs/${web.code}/connector-status`, { headers: { cookie: requiredValue(webCookie) } });
    if (legacyPeer) {
      const status = await afterDisconnect.json<{ connector: { id: string } | null }>();
      expect(status.connector).not.toBeNull();
      expect(status.connector?.id).not.toBe(replacement.id);
    } else {
      await expect(afterDisconnect.json()).resolves.toEqual({ connector: null });
    }

    const freshLink = await api(`/api/v1/pairs/${web.code}/connector-link`, { method: 'POST', body: JSON.stringify({ extensionId, delivery: 'chrome-runtime' }), headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    const next = await freshLink.json<{ token: string }>();
    const reconnect = await api('/api/v1/connector-links/claim', { method: 'POST', body: JSON.stringify({ token: next.token, extensionId, subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/connector', keys: { p256dh: 'key', auth: 'auth' } } }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(reconnect.status).toBe(201);

    const linkBeforeRevoke = await api(`/api/v1/pairs/${web.code}/connector-link`, { method: 'POST', body: JSON.stringify({ extensionId, delivery: 'chrome-runtime' }), headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    const revocable = await linkBeforeRevoke.json<{ token: string }>();
    const revoked = await api(`/api/v1/pairs/${web.code}/revoke`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', cookie: requiredValue(webCookie) } });
    expect(revoked.status).toBe(200);
    const rejectedAfterRevoke = await api('/api/v1/connector-links/claim', { method: 'POST', body: JSON.stringify({ token: revocable.token, extensionId, subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/revoked', keys: { p256dh: 'key', auth: 'auth' } } }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(rejectedAfterRevoke.status).toBe(410);
    const oldExtensionPairing = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ receiver: 'extension' }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(oldExtensionPairing.status).toBe(410);
  });
});

it.skipIf(creationPaused)('derives reverse delivery only from a settled, mutually confirmed generation', async () => {
  await env.DB.exec('CREATE TABLE IF NOT EXISTS pair_admission_slots (code TEXT PRIMARY KEY)');
  const browser = await api('/api/v1/pairs', {method:'POST',body:'{}'});
  const cookie = requiredValue(browser.headers.get('set-cookie'));
  const {code, receiverId: webId} = await browser.json<{code:string;receiverId:string}>();
  const claim = await api(`/api/v1/pairs/${code}/claim`, {method:'POST',body:'{}'});
  const {token, receiverId: mobileId} = await claim.json<{token:string;receiverId:string}>();
  const room = env.PAIR_DO.getByName(`pair:${code}`);
  const check = async (web = webId, mobile = mobileId) => (await room.fetch('https://pair.internal/verified-peer-link', {
    method:'POST',body:JSON.stringify({code,webId:web,mobileId:mobile}),
  })).status;
  const confirm = (role: 'web' | 'mobile') => api(`/api/v1/pairs/${code}/confirm`, {
    method: 'POST', headers: role === 'web' ? {cookie} : {}, body: JSON.stringify({role,token}),
  });
  expect(await check()).toBe(409);
  expect((await confirm('web')).status).toBe(200);
  expect(await check()).toBe(409);
  await expect((await confirm('mobile')).json()).resolves.toMatchObject({status:'paired'});
  expect(await check()).toBe(204);
  expect(await check('different')).toBe(409);
  expect(await check(webId,'different')).toBe(409);
  const original = await runInDurableObject(room, async (_, state) =>
    requiredValue(await state.storage.get<Record<string, unknown>>('pair-session')));
  const replace = async (fields: Record<string, unknown>) => runInDurableObject(room, async (_, state) => {
    await state.storage.put('pair-session', {...original, ...fields});
  });
  await replace({expiresAt:1});
  expect(await check()).toBe(204);
  for (const fields of [{persistingPair:true},{pairRetryAt:100},{revokeRequestedAt:100},{status:'revoked'}]) {
    await replace(fields);
    expect(await check()).toBe(409);
  }
  for (const role of ['web','mobile']) {
    const endpoint = original[role];
    if (!endpoint || typeof endpoint !== 'object') throw new Error('Missing endpoint');
    await replace({[role]:{...endpoint,confirmed:false}});
    expect(await check()).toBe(409);
  }
  await replace({});
  for (const table of ['pair_admission_slots','pair_admission_room_initializations']) {
    await env.DB.prepare(`INSERT INTO ${table} (code) VALUES (?)`).bind(code).run();
    expect(await check()).toBe(409);
    await env.DB.prepare(`DELETE FROM ${table} WHERE code=?`).bind(code).run();
  }
  expect(await check()).toBe(204);
  await env.DB.prepare('UPDATE pairings SET revoked_at=? WHERE id=?').bind(Date.now(),code).run();
  expect(await check()).toBe(409);
});

it.skipIf(creationPaused)('delivers from the original browser to its confirmed phone without copying credentials', async () => {
  await env.DB.exec('CREATE TABLE IF NOT EXISTS pair_admission_slots (code TEXT PRIMARY KEY)');
  const browser=await api('/api/v1/pairs',{method:'POST',body:'{}'});
  const cookie=requiredValue(browser.headers.get('set-cookie')?.split(';')[0]);
  const {code,receiverId:webId}=await browser.json<{code:string;receiverId:string}>();
  const path='/api/v1/pairs/'+code;
  const claim=await api(path+'/claim',{method:'POST',body:'{}'});
  const {token,receiverId:targetId}=await claim.json<{token:string;receiverId:string}>();
  const authorization='Bearer '+token;
  const read=()=>api(path+'/peer-target',{headers:{cookie}});
  const requestId=crypto.randomUUID();
  const send=(extra:Record<string,string>={},origin='https://qr.test')=>api(path+'/peer-handoffs',{
    method:'POST',headers:{cookie,origin},body:JSON.stringify({webId,targetId,requestId,data:'synthetic',...extra}),
  });
  const events=async ()=>(await api('/api/v2/events',{headers:{authorization}})).json<{events:{id:string}[]}>();
  const ack=(eventId:string)=>api('/api/v2/ack',{method:'POST',headers:{authorization},body:JSON.stringify({eventId})});
  await api(path+'/confirm',{method:'POST',headers:{cookie},body:'{}'});
  expect((await send()).status).toBe(401);
  await api(path+'/confirm',{method:'POST',body:JSON.stringify({role:'mobile',token})});
  expect(await (await read()).json()).toMatchObject({webId,target:{id:targetId,linkId:code,transport:'legacy'}});
  expect((await api(path+'/peer-target')).status).toBe(401);
  expect((await api('/api/v2/device',{headers:{cookie}})).status).toBe(401);
  expect((await send({},'https://other.test')).status).toBe(403);
  expect((await send({webId:'different'})).status).toBe(400);
  expect((await send({targetId:'different'})).status).toBe(400);
  expect((await events()).events).toEqual([]);
  for (let index=0;index<2;index++) expect((await send()).status).toBe(202);
  expect((await send({data:'changed'})).status).toBe(409);
  const id=webId+':'+requestId;
  expect((await events()).events).toMatchObject([{id,senderId:webId,linkId:code,data:'synthetic'}]);
  expect((await ack(id)).status).toBe(200);
  expect((await send()).status).toBe(202);
  expect((await events()).events).toEqual([]);
  const next=crypto.randomUUID();
  expect((await send({requestId:next})).status).toBe(202);
  expect((await api(path+'/revoke',{method:'POST',headers:{cookie},body:'{}'})).status).toBe(200);
  expect((await read()).status).toBe(401);
  expect((await send()).status).toBe(401);
  expect((await events()).events).toEqual([]);
  expect((await ack(webId+':'+next)).status).toBe(409);
});
