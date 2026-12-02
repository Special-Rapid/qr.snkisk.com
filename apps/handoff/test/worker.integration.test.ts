import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';

const schema = `
  CREATE TABLE IF NOT EXISTS receivers (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS pairings (id TEXT PRIMARY KEY, web_receiver_id TEXT NOT NULL, mobile_receiver_id TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS receiver_connectors (id TEXT PRIMARY KEY, receiver_id TEXT NOT NULL, token_hash TEXT NOT NULL, extension_id TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS receiver_delivery_channels (id TEXT PRIMARY KEY, receiver_id TEXT NOT NULL, connector_id TEXT, kind TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revoked_at INTEGER);
  CREATE TABLE IF NOT EXISTS connector_link_tokens (token_hash TEXT PRIMARY KEY, receiver_id TEXT NOT NULL, pairing_id TEXT NOT NULL, extension_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS active_push_endpoint ON receiver_delivery_channels(endpoint) WHERE revoked_at IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS active_connector ON receiver_connectors(receiver_id, extension_id) WHERE revoked_at IS NULL;
`;

beforeEach(async () => {
  await env.DB.exec(schema);
  await env.DB.exec('DELETE FROM connector_link_tokens; DELETE FROM receiver_delivery_channels; DELETE FROM receiver_connectors; DELETE FROM pairings; DELETE FROM receivers;');
});

async function api(path: string, init: RequestInit = {}) {
  return SELF.fetch(new Request(`https://qr.test${path}`, init));
}

describe('handoff Worker integration', () => {
  it('limits the bytes read for a public JSON request', async () => {
    const response = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'x'.repeat(32 * 1024) }) });
    expect(response.status).toBe(413);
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
      ['/api/v1/connector-links/claim', 401],
      [`/api/v1/pairs/${code}/connector-link`, 401],
      [`/api/v1/pairs/${code}/ack`, 401],
      [`/api/v1/pairs/${code}/ack?connector=test-connector`, 401]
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

  it('requires both devices to confirm before a mobile payload reaches the web inbox', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Test Web' }), headers: { 'content-type': 'application/json' } });
    expect(created.status).toBe(200);
    const web = await created.json<{ code: string; receiverId: string }>();
    const webCookie = created.headers.get('set-cookie');
    expect(webCookie).toContain(`qr_pair_${web.code}=`);

    const claimed = await api(`/api/v1/pairs/${web.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Test Phone' }), headers: { 'content-type': 'application/json' } });
    expect(claimed.status).toBe(200);
    const mobile = await claimed.json<{ token: string; receiverId: string }>();

    const webConfirmed = await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: webCookie! } });
    expect((await webConfirmed.json() as { status: string }).status).toBe('pending');

    const mobileConfirmed = await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });
    expect((await mobileConfirmed.json() as { status: string }).status).toBe('paired');

    const renamed = await api('/api/v1/mobile/label', { method: 'POST', body: JSON.stringify({ label: 'Kenta の Android' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(renamed.json()).resolves.toEqual({ label: 'Kenta の Android' });
    const namedWebStatus = await api(`/api/v1/pairs/${web.code}/status`, { headers: { cookie: webCookie! } });
    await expect(namedWebStatus.json()).resolves.toMatchObject({ peerLabel: 'Kenta の Android' });

    const socketResponse = await api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: webCookie!, upgrade: 'websocket' } });
    expect(socketResponse.status).toBe(101);
    expect(socketResponse.webSocket).not.toBeNull();
    socketResponse.webSocket!.accept();

    const sent = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ receiverId: mobile.receiverId, data: 'example.com/from-phone' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    expect(sent.status).toBe(202);
    const handoff = await sent.json<{ handoffs: Array<{ code: string; eventId: string }> }>();

    const denied = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`);
    expect(denied.status).toBe(401);
    const deniedDirect = await api(`/api/v1/pairs/${web.code}/events?event=${handoff.handoffs[0].eventId}`);
    expect(deniedDirect.status).toBe(401);

    const inbox = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`, { headers: { cookie: webCookie! } });
    expect(inbox.status).toBe(200);
    await expect(inbox.json()).resolves.toMatchObject({ events: [{ data: 'example.com/from-phone', host: 'example.com', openUrl: 'https://example.com/from-phone' }] });

    const directEvent = await api(`/api/v1/pairs/${web.code}/events?event=${handoff.handoffs[0].eventId}`, { headers: { cookie: webCookie! } });
    expect(directEvent.status).toBe(200);
    await expect(directEvent.json()).resolves.toMatchObject({ events: [{ id: handoff.handoffs[0].eventId, openUrl: 'https://example.com/from-phone' }] });

    const beforeAck = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(beforeAck.json()).resolves.toMatchObject({ total: 1, acknowledged: 0, pending: 1 });
    const acknowledged = await api(`/api/v1/pairs/${web.code}/ack`, { method: 'POST', body: JSON.stringify({ eventId: handoff.handoffs[0].eventId }), headers: { 'content-type': 'application/json', cookie: webCookie! } });
    await expect(acknowledged.json()).resolves.toMatchObject({ status: 'acknowledged', eventId: handoff.handoffs[0].eventId });
    const afterAck = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(afterAck.json()).resolves.toMatchObject({ total: 1, acknowledged: 1, pending: 0 });

    const subscribe = (endpoint: string) => api(`/api/v1/pairs/${web.code}/push-subscriptions`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: webCookie! },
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
    const fullInbox = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`, { headers: { cookie: webCookie! } });
    const { events: queued } = await fullInbox.json<{ events: Array<{ id: string }> }>();
    expect(queued.map(({ id }) => id)).toEqual(Array.from({ length: 64 }, (_, index) => `fixture-${index}`));

    const revoked = await api(`/api/v1/pairs/${web.code}/revoke`, { method: 'POST', body: '{}' , headers: { 'content-type': 'application/json', cookie: webCookie! } });
    expect(await revoked.json()).toEqual({ status: 'revoked' });
    const inboxAfterRevoke = await api(`/api/v1/pairs/${web.code}/events?receiver=${web.receiverId}`, { headers: { cookie: webCookie! } });
    expect(inboxAfterRevoke.status).toBe(401);
    const socketAfterRevoke = await api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: webCookie!, upgrade: 'websocket' } });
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
    await expect(devices.json()).resolves.toMatchObject({ deviceCount: 2, devices: [{ id: secondWeb.code, label: 'Windows のブラウザ' }, { id: firstWeb.code, label: 'Mac のブラウザ' }] });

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
    await api(`/api/v1/pairs/${firstWeb.code}/ack`, { method: 'POST', body: JSON.stringify({ eventId: firstReceipt.eventId }), headers: { 'content-type': 'application/json', cookie: firstCookie } });
    const partial = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(partial.json()).resolves.toMatchObject({ total: 2, acknowledged: 1, pending: 1 });
    await api(`/api/v1/pairs/${secondWeb.code}/ack`, { method: 'POST', body: JSON.stringify({ eventId: secondReceipt.eventId }), headers: { 'content-type': 'application/json', cookie: secondCookie } });
    const complete = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(complete.json()).resolves.toMatchObject({ total: 2, acknowledged: 2, pending: 0 });

    const revoked = await api(`/api/v1/pairs/${firstWeb.code}/revoke`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });
    expect(revoked.status).toBe(200);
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
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: webCookie! } });
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });

    const revoked = await api(`/api/v1/pairs/${web.code}/revoke`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });
    expect(await revoked.json()).toEqual({ status: 'revoked' });
    const status = await api(`/api/v1/pairs/${web.code}/status`, { headers: { cookie: webCookie! } });
    await expect(status.json()).resolves.toMatchObject({ status: 'revoked' });
    const socket = await api(`/api/v1/pairs/${web.code}/ws`, { headers: { cookie: webCookie!, upgrade: 'websocket' } });
    expect(socket.status).toBe(401);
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
      session.expiresAt = 0;
      await objectState.storage.put('pair-session', session);
      await instance.alarm();
    });

    const claimed = await api(`/api/v1/pairs/${pair.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Late Phone' }), headers: { 'content-type': 'application/json' } });
    expect(claimed.status).toBe(410);
  });

  it('links a Chrome connector to an existing web receiver without a second mobile pairing', async () => {
    const created = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ label: 'Web' }), headers: { 'content-type': 'application/json' } });
    const web = await created.json<{ code: string }>();
    const webCookie = created.headers.get('set-cookie');
    const claimed = await api(`/api/v1/pairs/${web.code}/claim`, { method: 'POST', body: JSON.stringify({ label: 'Phone' }), headers: { 'content-type': 'application/json' } });
    const mobile = await claimed.json<{ token: string; receiverId: string }>();
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'web' }), headers: { 'content-type': 'application/json', cookie: webCookie! } });
    await api(`/api/v1/pairs/${web.code}/confirm`, { method: 'POST', body: JSON.stringify({ role: 'mobile', token: mobile.token }), headers: { 'content-type': 'application/json' } });

    const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
    const direct = env.CONNECTOR_RUNTIME_V2 === 'true';
    const createLink = (selectedId: string, delivery?: string) => api(`/api/v1/pairs/${web.code}/connector-link`, {
      method: 'POST',
      body: JSON.stringify({ extensionId: selectedId, delivery }),
      headers: { 'content-type': 'application/json', cookie: webCookie! },
    });
    if (direct) {
      expect((await createLink(extensionId)).status).toBe(400);
      expect((await createLink('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'chrome-runtime')).status).toBe(403);
      const beforeSwitch = await worker.fetch(new Request(`https://qr.test/api/v1/pairs/${web.code}/connector-link`, {
        method: 'POST',
        body: JSON.stringify({ extensionId }),
        headers: { 'content-type': 'application/json', cookie: webCookie! },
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

    const status = await api(`/api/v1/pairs/${web.code}/connector-status`, { headers: { cookie: webCookie! } });
    await expect(status.json()).resolves.toMatchObject({ connector: { id: connector.connector.id, extensionId } });
    const health = await api(`/api/v1/pairs/${web.code}/connector-health?connector=${connector.connector.id}`, { headers: { authorization: `Bearer ${connector.connector.token}` } });
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ status: 'active' });
    const connectorSocket = await api(`/api/v1/pairs/${web.code}/connector-ws?connector=${connector.connector.id}`, { headers: { upgrade: 'websocket', 'sec-websocket-protocol': `qr-scan.${connector.connector.token}` } });
    expect(connectorSocket.status).toBe(101);

    const sent = await api('/api/v1/handoffs', { method: 'POST', body: JSON.stringify({ data: 'https://example.com/connector-event' }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    expect(sent.status).toBe(202);
    const handoff = await sent.json<{ handoffs: Array<{ eventId: string }> }>();
    const connectorEvents = await api(`/api/v1/pairs/${web.code}/connector-events?connector=${connector.connector.id}`, { headers: { authorization: `Bearer ${connector.connector.token}` } });
    const { events } = await connectorEvents.json<{ events: Array<{ id: string; data: string }> }>();
    const handoffEvent = events.find((event) => event.data === 'https://example.com/connector-event');
    expect(handoffEvent).toBeDefined();
    const connectorEvent = await api(`/api/v1/pairs/${web.code}/connector-events?connector=${connector.connector.id}&event=${handoffEvent!.id}`, { headers: { authorization: `Bearer ${connector.connector.token}` } });
    await expect(connectorEvent.json()).resolves.toMatchObject({ events: [{ id: handoffEvent!.id, data: 'https://example.com/connector-event' }] });
    const missingConnectorEvent = await api(`/api/v1/pairs/${web.code}/connector-events?connector=${connector.connector.id}&event=missing`, { headers: { authorization: `Bearer ${connector.connector.token}` } });
    await expect(missingConnectorEvent.json()).resolves.toEqual({ events: [] });
    const connectorAck = await api(`/api/v1/pairs/${web.code}/ack?connector=${connector.connector.id}`, { method: 'POST', body: JSON.stringify({ eventId: handoff.handoffs[0].eventId }), headers: { 'content-type': 'application/json', authorization: `Bearer ${connector.connector.token}` } });
    await expect(connectorAck.json()).resolves.toMatchObject({ status: 'acknowledged', eventId: handoff.handoffs[0].eventId });
    const connectorReceipt = await api('/api/v1/handoffs/status', { method: 'POST', body: JSON.stringify({ handoffs: handoff.handoffs }), headers: { 'content-type': 'application/json', authorization: `Bearer ${mobile.token}` } });
    await expect(connectorReceipt.json()).resolves.toMatchObject({ total: 1, acknowledged: 1 });

    const oldLink = await api(`/api/v1/pairs/${web.code}/connector-link`, { method: 'POST', body: JSON.stringify({ extensionId, delivery: 'chrome-runtime' }), headers: { 'content-type': 'application/json', cookie: webCookie! } });
    const pending = await oldLink.json<{ token: string }>();
    const disconnected = await api(`/api/v1/pairs/${web.code}/connector-disconnect`, { method: 'POST', body: JSON.stringify({ extensionId }), headers: { 'content-type': 'application/json', cookie: webCookie! } });
    expect(disconnected.status).toBe(200);
    const rejectedAfterDisconnect = await api('/api/v1/connector-links/claim', { method: 'POST', body: JSON.stringify({ token: pending.token, extensionId, subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/connector', keys: { p256dh: 'key', auth: 'auth' } } }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(rejectedAfterDisconnect.status).toBe(410);
    const afterDisconnect = await api(`/api/v1/pairs/${web.code}/connector-status`, { headers: { cookie: webCookie! } });
    await expect(afterDisconnect.json()).resolves.toEqual({ connector: null });

    const freshLink = await api(`/api/v1/pairs/${web.code}/connector-link`, { method: 'POST', body: JSON.stringify({ extensionId, delivery: 'chrome-runtime' }), headers: { 'content-type': 'application/json', cookie: webCookie! } });
    const next = await freshLink.json<{ token: string }>();
    const reconnect = await api('/api/v1/connector-links/claim', { method: 'POST', body: JSON.stringify({ token: next.token, extensionId, subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/connector', keys: { p256dh: 'key', auth: 'auth' } } }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(reconnect.status).toBe(201);

    const linkBeforeRevoke = await api(`/api/v1/pairs/${web.code}/connector-link`, { method: 'POST', body: JSON.stringify({ extensionId, delivery: 'chrome-runtime' }), headers: { 'content-type': 'application/json', cookie: webCookie! } });
    const revocable = await linkBeforeRevoke.json<{ token: string }>();
    const revoked = await api(`/api/v1/pairs/${web.code}/revoke`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', cookie: webCookie! } });
    expect(revoked.status).toBe(200);
    const rejectedAfterRevoke = await api('/api/v1/connector-links/claim', { method: 'POST', body: JSON.stringify({ token: revocable.token, extensionId, subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/revoked', keys: { p256dh: 'key', auth: 'auth' } } }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(rejectedAfterRevoke.status).toBe(410);
    const oldExtensionPairing = await api('/api/v1/pairs', { method: 'POST', body: JSON.stringify({ receiver: 'extension' }), headers: { 'content-type': 'application/json', origin: `chrome-extension://${extensionId}` } });
    expect(oldExtensionPairing.status).toBe(410);
  });
});
