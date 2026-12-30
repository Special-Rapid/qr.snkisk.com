import { requiredValue } from "./required-value";
import { createScheduledController, env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import receiversMigration from '../migrations/0001_receivers_and_pairs.sql?raw';
import channelsMigration from '../migrations/0002_delivery_channels.sql?raw';
import socketLeaseMigration from '../migrations/0005_web_socket_leases.sql?raw';
import admissionMigration from '../migrations/0003_pair_admission_slots.sql?raw';
import receiptsMigration from '../migrations/0007_retired_pair_receipts.sql?raw';
import mobileRetentionMigration from '../migrations/0008_idle_mobile_enrollments.sql?raw';
import pairInvitationMigration from '../migrations/0010_pair_invitations.sql?raw';
import worker from '../src/index';
import { hashToken } from '../src/protocol';
import { pairAdmissionProofAction } from '../src/pair-admission-proof';
import { issuePairInvitation } from '../src/pair-invitation-store';

const verificationConfig = {
  PAIRING_TURNSTILE_SITE_KEY: 'fixture-site-key',
  PAIRING_TURNSTILE_SECRET: 'fixture-secret',
  PAIRING_TURNSTILE_HOSTNAME: 'qr.test',
};

let fixtureNumber = 0;
const fixtureClientIp = () => `198.51.100.${fixtureNumber}`;

function createPair(body: Record<string, unknown>) {
  const request = new Request('https://qr.test/api/v1/pairs', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': fixtureClientIp() }, body: JSON.stringify(body),
  });
  return worker.fetch(request, { ...env, ...verificationConfig });
}

function post(path: string, body: Record<string, unknown>, cookie?: string) {
  if (path === 'pairs') return createPair({ ...body, proof: crypto.randomUUID() });
  const headers = new Headers({ 'content-type': 'application/json', 'cf-connecting-ip': fixtureClientIp() });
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

const reconciliationCron = '* * * * *';

it('only checks WebSocket retirements on a scheduled tick while admission is off', async () => {
  const prepare = vi.fn((sql: string) => {
    expect(sql).toMatch(/^UPDATE web_socket_leases SET retire_at/);
    return { bind: () => ({ all: async () => ({ results: [] }) }) };
  });
  const withoutPrototype = { ...env };
  delete withoutPrototype.PAIR_ADMISSION_PROTOTYPE;
  await expect(worker.scheduled(createScheduledController({ cron: reconciliationCron }), {
    ...withoutPrototype,
    DB: { prepare } as unknown as D1Database,
  })).resolves.toBeUndefined();
  expect(prepare).toHaveBeenCalledOnce();
});

it('continues admission housekeeping when the WebSocket sweep is unavailable', async () => {
  const prepare = vi.fn((sql: string) => ({
    bind: () => ({
      all: async () => {
        if (sql.includes('web_socket_leases')) throw new Error('fixture socket maintenance unavailable');
        return { results: [] };
      },
      run: async () => ({ success: true }),
    }),
  }));
  await expect(worker.scheduled(createScheduledController({ cron: reconciliationCron }), {
    ...env,
    PAIR_ADMISSION_PROTOTYPE: "true",
    DB: { prepare } as unknown as D1Database,
  })).rejects.toThrow('fixture socket maintenance unavailable');
  expect(prepare.mock.calls.map(([sql]) => sql)).toEqual(expect.arrayContaining([
    expect.stringContaining('UPDATE pair_admission_slots'),
    expect.stringContaining('UPDATE pair_admission_room_initializations'),
  ]));
});

describe.skipIf(env.PAIR_ADMISSION_PROTOTYPE !== 'true')('reserved pair admission', () => {
  beforeAll(async () => {
    const statements = socketLeaseMigration.split(";").map(statement => statement.trim()).filter(Boolean);
    await env.DB.batch(statements.map(statement => env.DB.prepare(statement)));
  });
  afterEach(() => vi.restoreAllMocks());

  beforeAll(async () => {
    for (const migration of [receiversMigration, channelsMigration, admissionMigration, receiptsMigration, mobileRetentionMigration, pairInvitationMigration]) {
      const statements = migration.replace(/^--.*$/gm, '').split(/;\s*\n(?=(?:ALTER|CREATE|INSERT|UPDATE|WITH|$))/)
        .map(statement => statement.trim()).filter(Boolean);
      await env.DB.batch(statements.map(statement => env.DB.prepare(statement)));
    }
  });

  beforeEach(async () => {
    fixtureNumber += 1;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      expect(String(input)).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
      return Response.json({ success: true, hostname: verificationConfig.PAIRING_TURNSTILE_HOSTNAME,
        action: pairAdmissionProofAction, challenge_ts: new Date().toISOString() });
    });
    await env.DB.batch([
      env.DB.prepare('DELETE FROM web_socket_leases'),
      env.DB.prepare('DELETE FROM pair_admission_room_initializations'),
      env.DB.prepare('DELETE FROM pair_admission_slots'),
      env.DB.prepare('DELETE FROM pair_admission_proofs'),
      env.DB.prepare('DELETE FROM pairings'),
      env.DB.prepare('DELETE FROM receivers'),
      env.DB.prepare('INSERT INTO pair_admission_slots (id) VALUES (1)'),
      env.DB.prepare('INSERT INTO pair_admission_proofs (id) VALUES (1), (2), (3), (4), (5)'),
      env.DB.prepare('UPDATE pair_admission_state SET enabled=0, epoch=epoch+1 WHERE singleton=1'),
      env.DB.prepare('UPDATE pair_invitation_policy SET required=0 WHERE singleton=1'),
      env.DB.prepare('UPDATE mobile_enrollment_retention SET legacy_claims_closed=0, legacy_drained_at=0 WHERE singleton=1'),
      env.DB.prepare('UPDATE pair_invitation_slots SET digest=NULL, operation_id=NULL, expires_at=NULL'),
    ]);
  });

  it('restores a missing alarm only for the exact eligible historical pairing', async () => {
    const expiry = Date.now() - 10_000;
    const retainedUntil = expiry + 24 * 60 * 60_000;
    const tokenHash = await hashToken('historical-fixture');
    const fixtureSession = (code: string) => ({
      code, status: 'expired', expiresAt: expiry, phrase: 'Fixture',
      web: { id: `web-${code}`, tokenHash, confirmed: false, label: 'Test PC' },
    });
    const historical = env.PAIR_DO.getByName('pair:AB2CDE3F');
    const conflicting = env.PAIR_DO.getByName('pair:CD3FGH4J');
    const unknown = env.PAIR_DO.getByName('pair:GH4JKL5M');
    const paired = env.PAIR_DO.getByName('pair:JP6QRT7V');
    const due = env.PAIR_DO.getByName('pair:MX6RTB2P');
    const rate = env.PAIR_DO.getByName('rate:retention-fixture');
    await runInDurableObject(historical, async (_, ctx) => {
      await ctx.storage.put('pair-session', fixtureSession('AB2CDE3F'));
    });
    await runInDurableObject(conflicting, async (_, ctx) => {
      await ctx.storage.put('pair-session', fixtureSession('CD3FGH4J'));
    });
    await runInDurableObject(unknown, async (_, ctx) => {
      await ctx.storage.put('pair-session', { ...fixtureSession('GH4JKL5M'), unrecognized: true });
    });
    const pairedSession = {
      ...fixtureSession('JP6QRT7V'), status: 'paired',
      web: { ...fixtureSession('JP6QRT7V').web, confirmed: true },
      mobile: { id: 'fixture-paired-mobile', tokenHash, confirmed: true, label: 'Fixture phone' },
    };
    await runInDurableObject(paired, async (_, ctx) => {
      await ctx.storage.put('pair-session', pairedSession);
      const socket = new WebSocketPair();
      ctx.acceptWebSocket(socket[1], ['web']);
    });
    await runInDurableObject(due, async (_, ctx) => {
      await ctx.storage.put('pair-session', {
        ...fixtureSession('MX6RTB2P'), expiresAt: expiry - 25 * 60 * 60_000,
      });
    });
    await runInDurableObject(rate, async (_, ctx) => {
      await ctx.storage.put('attempts', [Date.now()]);
    });
    await env.DB.prepare("INSERT INTO receivers (id, kind, token_hash, label, created_at) VALUES (?, 'web', ?, 'PC', ?)").bind(
      'web-CD3FGH4J', tokenHash, expiry,
    ).run();

    const retired = env.PAIR_DO.getByName('pair:BU27EF9W');
    const retiredSession = {
      ...fixtureSession('BU27EF9W'), status: 'revoked',
      web: { ...fixtureSession('BU27EF9W').web, confirmed: true },
      mobile: pairedSession.mobile, revokePersisted: true,
    };
    const pending = env.PAIR_DO.getByName('pair:NR3M2RW7');
    const interrupted = env.PAIR_DO.getByName('pair:ENE3X642');
    const extraStorage = env.PAIR_DO.getByName('pair:CVUK36MZ');
    const mismatch = env.PAIR_DO.getByName('pair:MT38WE2F');
    await runInDurableObject(retired, async (_, ctx) => {
      await ctx.storage.put('pair-session', retiredSession);
    });
    await runInDurableObject(pending, async (_, ctx) => {
      await ctx.storage.put('pair-session', { ...fixtureSession('NR3M2RW7'), status: 'pending', expiresAt: Date.now() + 60_000 });
    });
    await runInDurableObject(interrupted, async (_, ctx) => {
      await ctx.storage.put('pair-session', { ...fixtureSession('ENE3X642'), persistingPair: true, mobile: pairedSession.mobile });
    });
    await runInDurableObject(extraStorage, async (_, ctx) => {
      await ctx.storage.put('handoff-events', []);
    });
    await runInDurableObject(mismatch, async (_, ctx) => {
      await ctx.storage.put('pair-session', fixtureSession('AB2CDE3F'));
    });
    const receiver = env.DB.prepare("INSERT INTO receivers (id, kind, token_hash, label, created_at) VALUES (?, ?, ?, 'Fixture', ?)");
    const pairing = env.DB.prepare(
      'INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)',
    );
    await env.DB.batch([
      receiver.bind(pairedSession.web.id, 'web', tokenHash, expiry),
      receiver.bind(retiredSession.web.id, 'web', tokenHash, expiry),
      receiver.bind(pairedSession.mobile.id, 'mobile', tokenHash, expiry),
      pairing.bind('JP6QRT7V', pairedSession.web.id, pairedSession.mobile.id, expiry, null),
      pairing.bind('BU27EF9W', retiredSession.web.id, retiredSession.mobile.id, expiry, expiry),
      env.DB.prepare('UPDATE receivers SET revoked_at = ? WHERE id = ?').bind(expiry, retiredSession.web.id),
    ]);
    await expect(paired.inspectHistoricalRetention('diagnose')).resolves.toBe('linked');
    await expect(retired.inspectHistoricalRetention('diagnose')).resolves.toBe('retired');
    await expect(pending.inspectHistoricalRetention('diagnose')).resolves.toBe('pending');
    await expect(interrupted.inspectHistoricalRetention('diagnose')).resolves.toBe('interrupted_confirmation');
    await expect(conflicting.inspectHistoricalRetention('diagnose')).resolves.toBe('uncertain');
    await expect(unknown.inspectHistoricalRetention('diagnose')).resolves.toBe('unrecognized_session');
    await expect(extraStorage.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_events');
    await expect(mismatch.inspectHistoricalRetention('diagnose')).resolves.toBe('mismatched_room');
    await expect(rate.inspectHistoricalRetention('diagnose')).resolves.toBe('rate');
    await expect(historical.inspectHistoricalRetention('diagnose')).resolves.toBe('eligible');
    await runInDurableObject(retired, async (_, ctx) => {
      await ctx.storage.put('pair-session', { ...retiredSession, web: { ...retiredSession.web, confirmed: false } });
    });
    await expect(retired.inspectHistoricalRetention('diagnose')).resolves.toBe('uncertain');
    await runInDurableObject(retired, async (_, ctx) => {
      await ctx.storage.put('pair-session', { ...retiredSession, mobile: { ...retiredSession.mobile, tokenHash: 'f'.repeat(64) } });
    });
    await expect(retired.inspectHistoricalRetention('diagnose')).resolves.toBe('uncertain');

    await expect(historical.inspectHistoricalRetention('inspect')).resolves.toBe('eligible');
    await expect(historical.inspectHistoricalRetention('schedule')).resolves.toBe('unavailable');
    await runInDurableObject(historical, async (_, ctx) => {
      expect(await ctx.storage.getAlarm()).toBeNull();
    });
    await env.DB.batch([
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1 WHERE singleton=1'),
      env.DB.prepare('UPDATE pair_invitation_policy SET required=1 WHERE singleton=1'),
      env.DB.prepare('UPDATE mobile_enrollment_retention SET legacy_claims_closed=1 WHERE singleton=1'),
    ]);
    await expect(historical.inspectHistoricalRetention('schedule')).resolves.toBe('unavailable');
    await env.DB.prepare('UPDATE mobile_enrollment_retention SET legacy_drained_at=? WHERE singleton=1').bind(Date.now()).run();
    await expect(conflicting.inspectHistoricalRetention('schedule')).resolves.toBe('protected');
    await expect(unknown.inspectHistoricalRetention('schedule')).resolves.toBe('unknown');
    await expect(rate.inspectHistoricalRetention('schedule')).resolves.toBe('rate');
    await expect(paired.inspectHistoricalRetention('schedule')).resolves.toBe('protected');
    await expect(due.inspectHistoricalRetention('schedule')).resolves.toBe('scheduled');
    await runDurableObjectAlarm(due);
    await expect(due.inspectHistoricalRetention('inspect')).resolves.toBe('empty');
    await expect(historical.inspectHistoricalRetention('schedule')).resolves.toBe('scheduled');
    await expect(historical.inspectHistoricalRetention('schedule')).resolves.toBe('scheduled');
    await runInDurableObject(historical, async (_, ctx) => {
      expect(await ctx.storage.getAlarm()).toBe(retainedUntil);
      expect(await ctx.storage.get('pair-session')).toEqual(fixtureSession('AB2CDE3F'));
    });
    for (const room of [conflicting, unknown, rate]) {
      await runInDurableObject(room, async (_, ctx) => {
        expect(await ctx.storage.getAlarm()).toBeNull();
      });
    }
    await runInDurableObject(paired, async (_, ctx) => {
      expect(await ctx.storage.get('pair-session')).toEqual(pairedSession);
      expect(await ctx.storage.getAlarm()).toBeNull();
      const sockets = ctx.getWebSockets('web');
      expect(sockets).toHaveLength(1);
      expect(requiredValue(sockets[0]).readyState).toBe(WebSocket.OPEN);
      requiredValue(sockets[0]).close();
    });
  });

  it('clears only unreferenced expired event-only storage while admission is disabled', async () => {
    const emptyEvents = env.PAIR_DO.getByName('pair:ABC2D3EF');
    const expiredEvents = env.PAIR_DO.getByName('pair:CDE4F5GH');
    const liveEvents = env.PAIR_DO.getByName('pair:FGH5J6KL');
    const referenced = env.PAIR_DO.getByName('pair:JKL6M7NP');
    const active = env.PAIR_DO.getByName('pair:DEG5HK3Q');
    const malformed = env.PAIR_DO.getByName('pair:NPR7T8UV');
    const ordinaryAlarm = env.PAIR_DO.getByName('pair:PRT8U9VW');
    const now = Date.now();
    const expired = [{ id: 'fixture-event', data: 'fixture', createdAt: now - 60_000, expiresAt: now - 100 }];
    const future = [{ ...expired[0], expiresAt: now + 60_000 }];
    for (const [room, events] of [
      [emptyEvents, []], [expiredEvents, expired], [liveEvents, future],
      [referenced, expired], [active, expired], [malformed, [{ expiresAt: 1 }]],
    ] as const) {
      await runInDurableObject(room, async (_, state) => {
        await state.storage.put('handoff-events', events);
      });
    }
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO receivers (id, kind, token_hash, label, created_at)
        VALUES ('active-web', 'web', 'fixture', 'Test PC', ?), ('active-mobile', 'mobile', 'fixture', 'Test phone', ?)
      `).bind(now, now),
      env.DB.prepare(`
        INSERT INTO pairings (id, web_receiver_id, mobile_receiver_id, created_at)
        VALUES ('DEG5HK3Q', 'active-web', 'active-mobile', ?)
      `).bind(now),
      env.DB.prepare('UPDATE pair_invitation_policy SET required=1 WHERE singleton=1'),
      env.DB.prepare('UPDATE mobile_enrollment_retention SET legacy_claims_closed=1 WHERE singleton=1'),
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1 WHERE singleton=1'),
    ]);
    await expect(expiredEvents.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_events');
    await expect(expiredEvents.inspectHistoricalRetention('cleanup-events')).resolves.toBe('unavailable');
    await runInDurableObject(expiredEvents, async (_, state) => {
      expect(await state.storage.get('handoff-events')).toEqual(expired);
    });

    await env.DB.prepare('UPDATE pair_admission_state SET enabled=0 WHERE singleton=1').run();
    await env.DB.prepare(`
      INSERT INTO retired_pair_receipts (code, web_id, mobile_id, web_hash, mobile_hash, revoked_at, expires_at)
      VALUES ('JKL6M7NP','web','phone','fixture','fixture',?,?)
    `).bind(now - 1, now + 60_000).run();
    await expect(referenced.inspectHistoricalRetention('diagnose')).resolves.toBe('referenced_events');
    await expect(referenced.inspectHistoricalRetention('cleanup-events')).resolves.toBe('protected');
    await expect(active.inspectHistoricalRetention('diagnose')).resolves.toBe('active_inconsistent');
    await expect(active.inspectHistoricalRetention('cleanup-events')).resolves.toBe('protected');
    await expect(liveEvents.inspectHistoricalRetention('cleanup-events')).resolves.toBe('live_events');
    await expect(malformed.inspectHistoricalRetention('cleanup-events')).resolves.toBe('unrecognized_storage');
    await expect(expiredEvents.inspectHistoricalRetention('cleanup-events')).resolves.toBe('cleared');
    await expect(emptyEvents.inspectHistoricalRetention('cleanup-events')).resolves.toBe('cleared');
    await expect(expiredEvents.inspectHistoricalRetention('cleanup-events')).resolves.toBe('empty');
    await expect(expiredEvents.inspectHistoricalRetention('diagnose')).resolves.toBe('empty');
    await runInDurableObject(ordinaryAlarm, async (_, state) => {
      await state.storage.put('handoff-events', expired);
      await state.storage.setAlarm(now + 60_000);
    });
    expect(await runDurableObjectAlarm(ordinaryAlarm)).toBe(true);
    await runInDurableObject(ordinaryAlarm, async (_, state) => {
      expect(await state.storage.get('handoff-events')).toBeUndefined();
    });
    await runInDurableObject(malformed, async (_, state) => {
      await state.storage.setAlarm(now + 60_000);
    });
    expect(await runDurableObjectAlarm(malformed)).toBe(true);
    await runInDurableObject(malformed, async (_, state) => {
      expect(await state.storage.get('handoff-events')).toEqual([{ expiresAt: 1 }]);
    });
    await env.DB.prepare("DELETE FROM retired_pair_receipts WHERE code='JKL6M7NP'").run();
  });

  it('clears an exact abandoned session only with an empty queue and no fresh or confirmed link', async () => {
    const now = Date.now();
    const pastGrace = now - 25 * 60 * 60_000;
    const tokenHash = await hashToken('unlinked-fixture');
    const seed = async (code: string, queue: unknown[], extra?: Record<string, unknown>) => {
      const room = env.PAIR_DO.getByName(`pair:${code}`);
      await runInDurableObject(room, async (_, state) => {
        await state.storage.put('pair-session', {
          code, status: 'expired', expiresAt: pastGrace, phrase: 'Fixture',
          web: { id: `legacy-${code}`, tokenHash, confirmed: false, label: 'Fixture Web' },
          ...extra,
        });
        await state.storage.put('handoff-events', queue);
      });
      return room;
    };
    const abandoned = await seed('WE4RT6YB', []);
    const referenced = await seed('FG6HJK3M', []);
    const beforeGrace = await seed('QRT2UW5V', [], { expiresAt: now - 60_000 });
    const confirmed = await seed('T7BCDE6F', [], {
      web: { id: 'confirmed-web', tokenHash, confirmed: true, label: 'Fixture Web' },
    });
    const previousEvent = await seed('PJ4K5LMN', [
      { id: 'event', data: 'fixture', createdAt: pastGrace - 1000, expiresAt: pastGrace + 1000 },
    ]);
    const claimed = await seed('BV2F45HU', [], {
      mobile: { id: 'fixture-mobile', tokenHash, confirmed: false, label: 'Fixture phone' },
    });
    await env.DB.batch([
      env.DB.prepare('UPDATE pair_invitation_policy SET required=1 WHERE singleton=1'),
      env.DB.prepare('UPDATE mobile_enrollment_retention SET legacy_claims_closed=1 WHERE singleton=1'),
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1 WHERE singleton=1'),
    ]);
    await expect(abandoned.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_unlinked_session');
    await expect(abandoned.inspectHistoricalRetention('cleanup-unlinked')).resolves.toBe('unavailable');
    await env.DB.prepare('UPDATE pair_admission_state SET enabled=0 WHERE singleton=1').run();
    await env.DB.prepare(
      "INSERT INTO receivers (id, kind, token_hash, label, created_at) VALUES ('legacy-FG6HJK3M','web',?,'Fixture',?)",
    ).bind(tokenHash, pastGrace).run();
    await expect(previousEvent.inspectHistoricalRetention('diagnose')).resolves.toBe('session_with_expired_events');
    await expect(claimed.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_abandoned_claim');
    for (const protectedRoom of [referenced, beforeGrace, confirmed, previousEvent, claimed]) {
      await expect(protectedRoom.inspectHistoricalRetention('cleanup-unlinked')).resolves.toBe('protected');
      await runInDurableObject(protectedRoom, async (_, state) => {
        expect((await state.storage.list()).size).toBe(2);
      });
    }
    await expect(abandoned.inspectHistoricalRetention('cleanup-unlinked')).resolves.toBe('cleared');
    await expect(abandoned.inspectHistoricalRetention('cleanup-unlinked')).resolves.toBe('empty');
    await expect(abandoned.inspectHistoricalRetention('diagnose')).resolves.toBe('empty');

    const phone = { id: 'referenced-phone', tokenHash, confirmed: false, label: 'Fixture phone' };
    const registered = await seed('AB3CDE6F', [], { mobile: phone });
    const confirmedPhone = await seed('GH4JKL5M', [], { mobile: { ...phone, id: 'confirmed-phone', confirmed: true } });
    const retry = await seed('NP6QRT7U', [], { mobile: { ...phone, id: 'retry-phone' }, pairRetryAt: now });
    const pendingAlarm = await seed('VW2XYB3C', [], { mobile: { ...phone, id: 'alarm-phone' } });
    await runInDurableObject(pendingAlarm, async (_, state) => {
      await state.storage.setAlarm(now + 60 * 60_000);
    });
    const nonempty = await seed('DE3FGH4J', [
      { id: 'event', data: 'fixture', createdAt: pastGrace - 1000, expiresAt: pastGrace + 1000 },
    ], { mobile: { ...phone, id: 'queued-phone' } });
    await env.DB.prepare(
      "INSERT INTO receivers (id, kind, token_hash, label, created_at) VALUES (?,'mobile',?,'Fixture',?)",
    ).bind(phone.id, tokenHash, pastGrace).run();
    const beforeClaimGrace = await seed('FG3HJK4L', [], {
      expiresAt: now - 60_000, mobile: { ...phone, id: 'fresh-expired-phone' },
    });
    const unknown = await seed('MN5PQR6T', [], { mobile: { ...phone, id: 'unknown-phone', legacy: true } });
    await expect(registered.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_claim_registered');
    await expect(pendingAlarm.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_claim_alarm');
    await expect(beforeClaimGrace.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_claim_grace');
    await expect(confirmedPhone.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_claim_confirmed');
    await expect(nonempty.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_claim_events');
    await expect(unknown.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_claim_unknown_shape');
    for (const protectedRoom of [registered, confirmedPhone, retry, nonempty]) {
      await expect(protectedRoom.inspectHistoricalRetention('cleanup-expired-claim')).resolves.toBe('protected');
      await runInDurableObject(protectedRoom, async (_, state) => {
        expect((await state.storage.list()).size).toBe(2);
      });
    }
    await expect(pendingAlarm.inspectHistoricalRetention('cleanup-expired-claim')).resolves.toBe('busy');
    await expect(claimed.inspectHistoricalRetention('cleanup-expired-claim')).resolves.toBe('cleared');
    await expect(claimed.inspectHistoricalRetention('cleanup-expired-claim')).resolves.toBe('empty');
    expect(await env.DB.prepare("SELECT id FROM receivers WHERE id = ?").bind(phone.id).first("id")).toBe(phone.id);

    const noQueue = await seed('KL5MNP6Q', [], { mobile: { ...phone, id: 'no-queue-phone' } });
    await runInDurableObject(noQueue, async (_, state) => {
      await state.storage.delete('handoff-events');
    });
    await expect(noQueue.inspectHistoricalRetention('diagnose')).resolves.toBe('expired_abandoned_claim');
    await expect(noQueue.inspectHistoricalRetention('cleanup-expired-claim')).resolves.toBe('cleared');
  });

  it('requires an invitation and consumes it with exactly one committed reservation', async () => {
    await env.DB.batch([
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1'),
      env.DB.prepare('INSERT INTO pair_admission_slots (id) VALUES (2)'),
    ]);
    const existing = await reservedLink(await post('pairs', {}));
    const existingToken = await claimAndConfirmWeb(existing);
    const confirmMobile = (link: typeof existing, token: string) => post(`pairs/${link.code}/confirm`, {
      role: 'mobile', token, attemptId: link.attemptId,
    });
    await expect((await confirmMobile(existing, existingToken)).json()).resolves.toMatchObject({ status: 'paired' });
    await env.DB.prepare('UPDATE pair_invitation_policy SET required=1 WHERE singleton=1').run();
    const missing = await createPair({ proof: 'fixture-proof' });
    expect(missing.status).toBe(403);
    await expect(missing.json()).resolves.toEqual({ error: 'pair_invitation_required' });
    const operationId = crypto.randomUUID();
    const issued = await issuePairInvitation(env.DB, operationId);
    expect(issued).not.toBeNull();
    const responses = await Promise.all([0, 1].map(() => createPair({ invitation: issued?.invitation, proof: crypto.randomUUID() })));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    await expect(env.DB.prepare('SELECT COUNT(*) FROM pair_admission_slots WHERE invited_generation = generation').first('COUNT(*)')).resolves.toBe(1);
    await expect(env.DB.prepare('SELECT COUNT(*) FROM pair_invitation_slots WHERE digest IS NOT NULL').first('COUNT(*)')).resolves.toBe(0);
    await expect(issuePairInvitation(env.DB, operationId)).resolves.toBeNull();
    const link = await reservedLink(responses.find(response => response.status === 200)!);
    const token = await claimAndConfirmWeb(link);
    await expect((await confirmMobile(link, token)).json()).resolves.toMatchObject({ status: 'paired' });
    const previous = await SELF.fetch(`https://qr.test/api/v1/pairs/${existing.code}/status`, { headers: { cookie: existing.cookie } });
    await expect(previous.json()).resolves.toMatchObject({ status: 'paired', code: existing.code });
    await expect(env.DB.prepare('SELECT COUNT(*) FROM pairings WHERE revoked_at IS NULL').first('COUNT(*)')).resolves.toBe(2);
  });

  it('preserves the invitation if the reservation batch aborts', async () => {
    await env.DB.batch([
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1'),
      env.DB.prepare('UPDATE pair_invitation_policy SET required=1 WHERE singleton=1'),
      env.DB.prepare(`CREATE TRIGGER test_proof_write_abort BEFORE UPDATE ON pair_admission_proofs
        BEGIN SELECT RAISE(ABORT, 'fixture interrupted proof write'); END`),
    ]);
    const issued = await issuePairInvitation(env.DB, crypto.randomUUID());
    expect(issued).not.toBeNull();
    try {
      const blocked = await createPair({ invitation: issued?.invitation, proof: crypto.randomUUID() });
      expect(blocked.status).toBe(503);
      await expect(env.DB.prepare('SELECT COUNT(*) FROM pair_invitation_slots WHERE digest IS NOT NULL').first('COUNT(*)')).resolves.toBe(1);
      await expect(env.DB.prepare('SELECT COUNT(*) FROM pair_admission_slots WHERE code IS NOT NULL').first('COUNT(*)')).resolves.toBe(0);
    } finally {
      await env.DB.prepare('DROP TRIGGER test_proof_write_abort').run();
    }
    expect((await createPair({ invitation: issued?.invitation, proof: crypto.randomUUID() })).status).toBe(200);
  });

  it('requires proof and keeps existing reservation status available during verifier failure', async () => {
    await env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1').run();
    const missing = await createPair({});
    expect(missing.status).toBe(428);
    await expect(missing.json()).resolves.toEqual({ error: 'pairing_proof_required', siteKey: verificationConfig.PAIRING_TURNSTILE_SITE_KEY });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(await env.DB.prepare('SELECT code FROM pair_admission_slots WHERE id=1').first('code')).toBeNull();
    const reservation = await reservedLink(await post('pairs', {}));
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(null, { status: 503 }));
    const blocked = await post('pairs', {});
    expect(blocked.status).toBe(503);
    expect(blocked.headers.has('set-cookie')).toBe(false);
    const status = await SELF.fetch(`https://qr.test/api/v1/pairs/${reservation.code}/status`, { headers: { cookie: reservation.cookie } });
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toMatchObject({ status: 'pending', attemptId: reservation.attemptId });
    expect(await env.DB.prepare('SELECT count(*) AS amount FROM pair_admission_proofs WHERE digest IS NOT NULL').first('amount')).toBe(1);
  });

  it('allows a single allocation per verified proof even if verification succeeds twice', async () => {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO pair_admission_slots (id) VALUES (2)'),
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1'),
    ]);
    const proof = 'shared-verification-fixture';
    const responses = await Promise.all([createPair({ proof }), createPair({ proof })]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 503]);
    expect(await env.DB.prepare('SELECT count(*) AS amount FROM pair_admission_slots WHERE code IS NOT NULL').first('amount')).toBe(1);
    expect(await env.DB.prepare('SELECT count(*) AS amount FROM pair_admission_proofs WHERE digest IS NOT NULL').first('amount')).toBe(1);
    await reservedLink(await post('pairs', {}));
  });

  it('keeps proof capacity independent and rolls back a reservation if proof consumption fails', async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM pair_admission_proofs'),
      env.DB.prepare('INSERT INTO pair_admission_proofs(id) VALUES (1)'),
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1'),
      env.DB.prepare(`CREATE TRIGGER interrupt_proof BEFORE UPDATE OF digest ON pair_admission_proofs
        BEGIN SELECT RAISE(ABORT, 'test proof interruption'); END`),
    ]);
    const proof = 'interrupted-verification-fixture';
    try {
      const failed = await createPair({ proof });
      expect(failed.status).toBe(503);
      expect(failed.headers.has('set-cookie')).toBe(false);
      expect(await env.DB.prepare('SELECT generation FROM pair_admission_slots WHERE id=1').first('generation')).toBe(0);
      expect(await env.DB.prepare('SELECT digest FROM pair_admission_proofs WHERE id=1').first('digest')).toBeNull();
    } finally {
      await env.DB.prepare('DROP TRIGGER interrupt_proof').run();
    }
    const link = await reservedLink(await createPair({ proof }));
    const token = await claimAndConfirmWeb(link);
    const complete = await post(`pairs/${link.code}/confirm`, { role: 'mobile', token, attemptId: link.attemptId });
    expect(complete.status).toBe(200);
    expect(await env.DB.prepare('SELECT code FROM pair_admission_slots WHERE id=1').first('code')).toBeNull();
    expect((await createPair({ proof })).status).toBe(503);
    expect((await post('pairs', {})).status).toBe(503);
    expect(await env.DB.prepare('SELECT count(*) AS amount FROM pair_admission_proofs').first('amount')).toBe(1);
    await env.DB.prepare('UPDATE pair_admission_proofs SET expires_at=? WHERE id=1').bind(Date.now() - 1).run();
    await reservedLink(await post('pairs', {}));
  });

  it('keeps a live proof row when the worker clock is ahead of D1', async () => {
    const currentTime = Date.now();
    const retainedDigest = await hashToken('retained-verification-fixture');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM pair_admission_proofs'),
      env.DB.prepare('INSERT INTO pair_admission_proofs(id,digest,expires_at) VALUES (1,?,?)')
        .bind(retainedDigest, currentTime + 120_000),
      env.DB.prepare('UPDATE pair_admission_state SET enabled=1, epoch=epoch+1 WHERE singleton=1'),
    ]);
    const aheadClock = vi.spyOn(Date, 'now').mockReturnValue(currentTime + 180_000);
    try {
      const response = await post('pairs', {});
      expect(response.status).toBe(503);
      expect(response.headers.has('set-cookie')).toBe(false);
      expect(await env.DB.prepare('SELECT digest FROM pair_admission_proofs WHERE id=1').first('digest')).toBe(retainedDigest);
      expect(await env.DB.prepare('SELECT generation FROM pair_admission_slots WHERE id=1').first('generation')).toBe(0);
    } finally {
      aheadClock.mockRestore();
    }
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
      const pair = requiredValue(await env.DB.prepare('SELECT web_receiver_id AS webId, mobile_receiver_id AS mobileId FROM pairings WHERE id=?')
        .bind(link.code).first<{webId: string; mobileId: string}>());
      const check = async () => env.PAIR_DO.getByName(`pair:${link.code}`).fetch('https://pair.internal/verified-peer-link', {
        method:'POST', body:JSON.stringify({code: link.code, ...pair}),
      });
      expect((await check()).status).toBe(204);
      const revoked = await post(`pairs/${link.code}/revoke`, { attemptId: link.attemptId }, link.cookie);
      expect(revoked.status).toBe(200);
      expect((await check()).status).toBe(409);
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
      body: JSON.stringify({ proof: 'room-compatibility-fixture' }),
    }), { ...env, ...verificationConfig, PAIR_DO: pauseOnlyRooms });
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

    await worker.scheduled(createScheduledController({ cron: reconciliationCron }), env as Parameters<typeof worker.scheduled>[1]);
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
