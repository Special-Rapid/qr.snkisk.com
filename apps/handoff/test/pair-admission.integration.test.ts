import { createScheduledController, env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import receiversMigration from '../migrations/0001_receivers_and_pairs.sql?raw';
import channelsMigration from '../migrations/0002_delivery_channels.sql?raw';
import admissionMigration from '../migrations/0003_pair_admission_slots.sql?raw';
import worker from '../src/index';
import { hashToken } from '../src/protocol';

function post(path: string, body: Record<string, unknown>, cookie?: string) {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (cookie) headers.set('cookie', cookie);
  return SELF.fetch(`https://qr.test/api/v1/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function reservedLink(response: Response) {
  expect(response.status).toBe(200);
  const { code, attemptId } = await response.json<{ code: string; attemptId: string }>();
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  if (!cookie) throw new Error('Reservation did not issue a browser credential');
  expect(cookie).toMatch(/^qr_pair_/);
  return { code, attemptId, cookie };
}

async function claimAndConfirmWeb(link: Awaited<ReturnType<typeof reservedLink>>) {
  const claim = await post(`pairs/${link.code}/claim`, { label: 'Test phone' });
  expect(claim.status).toBe(200);
  const { token } = await claim.json<{ token: string }>();
  const confirmation = await post(`pairs/${link.code}/confirm`, { attemptId: link.attemptId }, link.cookie);
  expect(confirmation.status).toBe(200);
  await expect(confirmation.json()).resolves.toMatchObject({ status: 'pending' });
  return token;
}

describe.skipIf(env.PAIR_ADMISSION_PROTOTYPE !== 'true')('reserved pair admission', () => {
  beforeEach(async () => {
    for (const migration of [receiversMigration, channelsMigration, admissionMigration]) {
      const statements = migration.split(';').map(statement => statement.trim()).filter(Boolean);
      await env.DB.batch(statements.map(statement => env.DB.prepare(statement)));
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM pair_admission_room_initializations'),
      env.DB.prepare('DELETE FROM pair_admission_slots'),
      env.DB.prepare('DELETE FROM pairings'),
      env.DB.prepare('DELETE FROM receivers'),
      env.DB.prepare('INSERT INTO pair_admission_slots (id) VALUES (1)'),
      env.DB.prepare('UPDATE pair_admission_state SET enabled=0, epoch=epoch+1 WHERE singleton=1'),
    ]);
  });

  it('enforces the last slot and completes legacy and reserved attempts while admission is paused', async () => {
    const legacy = { code: 'AHJK2345', attemptId: 'legacy-browser', cookie: 'qr_pair_AHJK2345=legacy-test-token' };
    const tokenHash = await hashToken('legacy-test-token');
    await runInDurableObject(env.PAIR_DO.getByName(`pair:${legacy.code}`), async (_room, state) => {
      await state.storage.put('pair-session', {
        code: legacy.code, phrase: 'あお・あさ', expiresAt: Date.now() + 60_000, status: 'pending',
        web: { id: legacy.attemptId, tokenHash, label: 'Existing browser', confirmed: false },
      });
    });

    expect((await post('pairs', {})).status).toBe(503);
    await env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1').run();
    const candidates = await Promise.all([post('pairs', {}), post('pairs', {})]);
    expect(candidates.map(response => response.status).sort()).toEqual([200, 503]);
    const reserved = await reservedLink(candidates.find(response => response.ok)!);
    await env.DB.prepare('UPDATE pair_admission_state SET enabled=0, epoch=epoch+1 WHERE singleton=1').run();
    expect((await post('pairs', {})).status).toBe(503);

    for (const link of [legacy, reserved]) {
      const token = await claimAndConfirmWeb(link);
      const confirmed = await post(`pairs/${link.code}/confirm`, { role: 'mobile', token, attemptId: link.attemptId });
      expect(confirmed.status).toBe(200);
      await expect(confirmed.json()).resolves.toMatchObject({ status: 'paired' });
      const revoked = await post(`pairs/${link.code}/revoke`, { attemptId: link.attemptId }, link.cookie);
      expect(revoked.status).toBe(200);
      expect(await env.DB.prepare('SELECT revoked_at FROM pairings WHERE id=?').bind(link.code).first('revoked_at')).not.toBeNull();
    }

    expect((await post('pairs', {})).status).toBe(503);
    await env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1').run();
    expect((await post('pairs', {})).status).toBe(200);
  });

  it('does not reserve a slot when a pause-only room reports empty storage', async () => {
    await env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1').run();
    const roomPaths: string[] = [];
    const pauseOnlyRooms = {
      idFromName: env.PAIR_DO.idFromName.bind(env.PAIR_DO),
      get: () => ({
        async fetch(url: string) {
          const path = new URL(url).pathname;
          roomPaths.push(path);
          if (path === '/rate') return new Response();
          if (path === '/legacy-pair-storage') return Response.json({ state: 'empty' });
          throw new Error(`Unexpected room request: ${path}`);
        },
      }),
    } as unknown as typeof env.PAIR_DO;
    const response = await worker.fetch(new Request('https://qr.test/api/v1/pairs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }), { ...env, PAIR_DO: pauseOnlyRooms });
    expect(response.status).toBe(503);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(roomPaths).toEqual(['/rate', '/legacy-pair-storage']);
    expect(await env.DB.prepare('SELECT code FROM pair_admission_slots WHERE id=1').first('code')).toBeNull();
    expect(await env.DB.prepare('SELECT count(*) AS count FROM pairings').first('count')).toBe(0);
  });

  it('reserves free slots first, then recycles the earliest expired slots by id within a tie', async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1'),
      env.DB.prepare('INSERT INTO pair_admission_slots (id) VALUES (2), (3), (4)'),
      ...[
        { id: 1, expiresAt: now - 1_000 },
        { id: 2, expiresAt: now - 2_000 },
        { id: 3, expiresAt: now - 2_000 },
      ].map(({ id, expiresAt }) => env.DB.prepare(`UPDATE pair_admission_slots
        SET generation = 1, code = ?, receiver_id = ?, token_hash = ?, phrase = ?, label = ?, expires_at = ?
        WHERE id = ?`).bind(`old-code-${id}`, `old-web-${id}`, `old-hash-${id}`, 'fixture', 'fixture', expiresAt, id)),
    ]);

    for (const [expectedId, expectedGeneration] of [[4, 1], [2, 2], [3, 2], [1, 2]]) {
      const link = await reservedLink(await post('pairs', {}));
      const slot = await env.DB.prepare('SELECT id, generation FROM pair_admission_slots WHERE code = ?').bind(link.code).first();
      expect(slot).toEqual({ id: expectedId, generation: expectedGeneration });
    }
    expect((await post('pairs', {})).status).toBe(503);
  });

  it('keeps an expired committed slot recoverable until its exact room receipt settles', async () => {
    await env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1').run();
    const link = await reservedLink(await post('pairs', {}));
    const token = await claimAndConfirmWeb(link);
    await env.DB.prepare(`CREATE TRIGGER interrupt_receipt BEFORE DELETE ON pair_admission_room_initializations
      BEGIN SELECT RAISE(ABORT, 'test interruption'); END`).run();
    try {
      const confirmation = await post(`pairs/${link.code}/confirm`, { role: 'mobile', token, attemptId: link.attemptId });
      expect(confirmation.status).toBe(503);
      expect(await env.DB.prepare('SELECT web_id FROM pair_admission_room_initializations WHERE code=?').bind(link.code).first('web_id')).toBe(link.attemptId);
      await env.DB.prepare('UPDATE pair_admission_slots SET expires_at=? WHERE code=?').bind(Date.now() - 1_000, link.code).run();
      const statusUrl = `https://qr.test/api/v1/pairs/${link.code}/status`;
      expect((await SELF.fetch(statusUrl)).status).toBe(401);
      expect((await SELF.fetch(statusUrl, { headers: { cookie: link.cookie, 'x-qr-pair-attempt': 'stale-attempt' } })).status).toBe(409);
      for (const headers of [new Headers({ cookie: link.cookie }), new Headers({ authorization: `Bearer ${token}`, 'x-qr-role': 'mobile' })]) {
        const status = await SELF.fetch(statusUrl, { headers });
        expect(status.status).toBe(503);
        await expect(status.json()).resolves.toEqual({ error: 'pairing_retry_pending' });
      }
      expect((await post('pairs', {})).status).toBe(503);
    } finally {
      await env.DB.prepare('DROP TRIGGER interrupt_receipt').run();
    }

    await worker.scheduled(createScheduledController(), env as Parameters<typeof worker.scheduled>[1]);
    expect(await env.DB.prepare('SELECT code FROM pair_admission_room_initializations WHERE code=?').bind(link.code).first()).toBeNull();
    expect(await env.DB.prepare('SELECT code FROM pair_admission_slots WHERE id=1').first('code')).toBeNull();
    const settled = await SELF.fetch(`https://qr.test/api/v1/pairs/${link.code}/status`, { headers: { cookie: link.cookie } });
    expect(settled.status).toBe(200);
    await expect(settled.json()).resolves.toMatchObject({ status: 'paired', attemptId: link.attemptId });
    const next = await reservedLink(await post('pairs', {}));
    await env.DB.prepare('UPDATE pair_admission_slots SET expires_at=? WHERE code=?').bind(Date.now() - 1_000, next.code).run();
    const uncommitted = await SELF.fetch(`https://qr.test/api/v1/pairs/${next.code}/status`, { headers: { cookie: next.cookie } });
    await expect(uncommitted.json()).resolves.toMatchObject({ status: 'expired', attemptId: next.attemptId });
  });
});
