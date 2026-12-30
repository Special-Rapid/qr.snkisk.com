import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from '../../../node_modules/esbuild/lib/main.js';
const { outputFiles } = await build({ entryPoints: [new URL('../src/lib/peers.ts', import.meta.url).pathname], bundle: true, write: false, format: 'esm', platform: 'node', plugins: [{ name: 'synthetic-native-storage', setup(build) {
  build.onResolve({ filter: /^(expo-secure-store|\.\/handoff)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
  build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'expo-secure-store' ? `export async function getItemAsync(k){return globalThis.qrStore.get(k)??null} export async function setItemAsync(k,v){globalThis.qrStore.set(k,v)} export async function deleteItemAsync(k){globalThis.qrStore.delete(k)}` : `export async function loadMobileIdentity(){return {receiverId:'synthetic-app',token:'synthetic-token',label:'Synthetic'}} export async function saveMobileIdentity(){} export function mobileDeviceLabel(){return 'Synthetic'}` }));
} }] });
declare global {
  var qrStore: Map<string, string>;
}

interface PeerFixture {
  selectedPeerTargets(): Promise<string[] | null>;
  savePeerTargets(targets: string[]): Promise<void>;
  sendPeerScan(data: string, targets: string[]): Promise<{ handoffs: {code: string}[] }>;
}

function verifyFixture(value: unknown): asserts value is PeerFixture {
  assert.ok(value && typeof value === 'object');
  for (const key of ['selectedPeerTargets', 'savePeerTargets', 'sendPeerScan']) {
    assert.equal(typeof Reflect.get(value, key), 'function');
  }
}

const loaded: unknown = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
verifyFixture(loaded);
const peers = loaded;

test('mobile peer selection defaults to legacy only until explicit selection, then persists even empty', async () => {
  globalThis.qrStore = new Map(); assert.equal(await peers.selectedPeerTargets(), null);
  await peers.savePeerTargets(['web-b', 'web-b']); assert.deepEqual(await peers.selectedPeerTargets(), ['web-b']);
  await peers.savePeerTargets([]); assert.deepEqual(await peers.selectedPeerTargets(), []);
  await assert.rejects(peers.sendPeerScan('synthetic', []), /not_paired/);
});
test('uncertain mobile delivery retains one expiring encrypted operation and reuses its id on retry', async () => {
  globalThis.qrStore = new Map();
  const previousFetch = globalThis.fetch;
  const requests: string[] = [];
  let fails = true;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/devices')) {
      return Response.json({devices:[{id:'web-b',label:'Web B'}]});
    }
    assert.ok(typeof init?.body === 'string');
    const body: unknown = JSON.parse(init.body);
    assert.ok(body && typeof body === 'object' && 'requestId' in body);
    assert.ok(typeof body.requestId === 'string' && body.requestId.length > 0);
    requests.push(body.requestId);
    if (fails) throw new Error('synthetic offline');
    return Response.json({deliveries:[{targetId:'web-b',status:'accepted'}]});
  };
  try {
    await assert.rejects(peers.sendPeerScan('fixture', ['web-b']), /offline/);
    const raw = globalThis.qrStore.get('qr-peer-pending-send');
    assert.ok(raw);
    const pending: unknown = JSON.parse(raw);
    assert.ok(pending && typeof pending === 'object' && 'data' in pending && 'expiresAt' in pending);
    assert.equal(pending.data, 'fixture');
    assert.ok(typeof pending.expiresAt === 'number' && pending.expiresAt <= Date.now() + 600000);
    fails = false;
    const receipt = await peers.sendPeerScan('fixture', ['web-b']);
    assert.equal(requests.length, 2);
    assert.equal(requests[0], requests[1]);
    assert.equal(receipt.handoffs[0]?.code, 'peer:web-b');
    assert.equal(globalThis.qrStore.has('qr-peer-pending-send'), false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('only a complete set of accepted targets settles a mobile send', async () => {
  const previousFetch = globalThis.fetch;
  globalThis.qrStore = new Map();
  const a = { targetId: 'a', status: 'accepted' };
  const b = { targetId: 'b', status: 'accepted' };
  const requests = new Set<string>();
  let deliveries: unknown;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/devices')) return Response.json({ devices: [{id:'a'}, {id:'b'}] });
    assert.ok(typeof init?.body === 'string');
    const body: unknown = JSON.parse(init.body);
    assert.ok(body && typeof body === 'object' && 'requestId' in body && typeof body.requestId === 'string');
    requests.add(body.requestId);
    return Response.json({ deliveries });
  };
  try {
    for (deliveries of [[], [a], [a, a], [a, { ...b, targetId: 'c' }], [a, b, a], [a, null], [a, { ...b, status: 'failed' }], null]) {
      await assert.rejects(peers.sendPeerScan('sample', ['a', 'b']), /delivery_failed/);
      assert.ok(globalThis.qrStore.has('qr-peer-pending-send'));
    }
    deliveries = [b, a];
    const receipt = await peers.sendPeerScan('sample', ['b', 'a']);
    assert.equal(receipt.handoffs.length, 2);
    assert.equal(requests.size, 1);
    assert.equal(globalThis.qrStore.has('qr-peer-pending-send'), false);
  } finally { globalThis.fetch = previousFetch; }
});
