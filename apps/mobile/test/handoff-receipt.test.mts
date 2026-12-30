import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from '../../../node_modules/esbuild/lib/main.js';
type HandoffTarget = { code: string; eventId: string; label: string };
type HandoffReceipt = { total: number; acknowledged: number; pending: number; expired: number; handoffs: HandoffTarget[] };

const { outputFiles } = await build({
  entryPoints: [new URL('../src/lib/handoff.ts', import.meta.url).pathname],
  bundle: true, write: false, format: 'esm', platform: 'node',
  plugins: [{ name: 'synthetic-device', setup(builder) {
    builder.onResolve({ filter: /^expo-(device|secure-store)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'expo-device'
      ? 'export const deviceName = "Synthetic", modelName = "Fixture"'
      : 'export async function getItemAsync(){return JSON.stringify({receiverId:"app",token:"fixture"})} export async function setItemAsync(){} export async function deleteItemAsync(){}' }));
  } }],
});
assert.ok(outputFiles[0]);
const client: unknown =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
function verifyClient(value: unknown): asserts value is { getHandoffReceipt(items: HandoffTarget[]): Promise<HandoffReceipt> } {
  assert.ok(value && typeof value === 'object' && 'getHandoffReceipt' in value && typeof value.getHandoffReceipt === 'function');
}
verifyClient(client);
const legacy = { code: 'ABCD2345', eventId: 'old', label: 'PC' };
const peer = { code: 'peer:second', eventId: 'app:sample', label: 'Tablet' };
const third = { ...peer, code: 'peer:third', label: 'Browser' };

test('routes receipts by transport and checks every destination before reporting success', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  let fault = '';
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const v1 = path === '/api/v1/handoffs/status';
    assert.ok(v1 || path === '/api/v2/handoffs/status');
    assert.ok(typeof init?.body === 'string');
    const payload: unknown = JSON.parse(init.body);
    assert.ok(payload && typeof payload === 'object' && 'handoffs' in payload);
    const handoffs = payload.handoffs;
    assert.ok(Array.isArray(handoffs) && handoffs.every((item: unknown): item is HandoffTarget =>
      !!item && typeof item === 'object' && 'code' in item && typeof item.code === 'string'
      && 'eventId' in item && typeof item.eventId === 'string' && 'label' in item && typeof item.label === 'string'));
    calls.push(...handoffs.map(item => path + '/' + item.code));
    const rows = handoffs.filter(item => v1 !== item.code.startsWith('peer:')).reverse()
      .map(item => ({ code: item.code, eventId: item.eventId,
        status: item.code === peer.code ? 'pending' : item.code === third.code ? 'expired' : 'acknowledged' }));
    if (!v1) {
      if (fault === 'missing') rows.pop();
      if (fault !== 'missing') {
        assert.ok(rows[0]);
        if (fault === 'duplicate') rows[1] = rows[0];
        if (fault === 'unknown') rows[0].status = 'other';
        if (fault === 'unrelated') rows[0].eventId = 'different';
      }
    }
    return Response.json({ total: rows.length, acknowledged: rows.filter(r => r.status === 'acknowledged').length, handoffs: rows });
  };
  try {
    const receipt = await client.getHandoffReceipt([peer, legacy, third]);
    assert.equal(receipt.total, 3);
    assert.deepEqual([receipt.acknowledged, receipt.pending, receipt.expired], [1, 1, 1]);
    assert.deepEqual(receipt.handoffs.map(x => x.label), ['Tablet', 'PC', 'Browser']);
    assert.deepEqual(calls.sort(), ['/api/v1/handoffs/status/ABCD2345', '/api/v2/handoffs/status/peer:second', '/api/v2/handoffs/status/peer:third']);
    assert.equal((await client.getHandoffReceipt([legacy])).acknowledged, 1);
    assert.equal((await client.getHandoffReceipt([peer])).pending, 1);
    for (fault of ['missing', 'duplicate', 'unknown', 'unrelated']) {
      await assert.rejects(client.getHandoffReceipt([legacy, peer, third]), { code: 'delivery_failed' });
    }
  } finally { globalThis.fetch = original; }
});
