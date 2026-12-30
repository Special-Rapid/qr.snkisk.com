import * as SecureStore from 'expo-secure-store';
import { loadMobileIdentity, mobileDeviceLabel, saveMobileIdentity, type MobileIdentity, type HandoffTarget } from './handoff';
const origin = process.env.EXPO_PUBLIC_HANDOFF_ORIGIN ?? 'https://qr.snkisk.com';
const selectedKey = 'qr-peer-selected-targets';
const pendingKey = 'qr-peer-pending-send';
export type PeerDevice = { id: string; label: string; kind: string; linkId: string; transport: 'peer' | 'legacy' };
export type PeerInvitation = { code: string; phrase: string; expiresAt: number; status: 'pending' | 'paired' | 'expired'; owner: { id: string; label: string }; claimant?: { id: string; label: string }; ownerConfirmed: boolean; claimantConfirmed: boolean };
export type PeerEvent = { id: string; data: string; senderLabel: string; senderId: string; linkId: string; openUrl: string | null; expiresAt: number };
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function named(value: unknown): value is { id: string; label: string } {
  return record(value) && typeof value['id'] === 'string' && !!value['id'] && typeof value['label'] === 'string';
}
function invalidResponse(): never {
  throw Object.assign(new Error('invalid_response'), {code:'invalid_response'});
}
function isDevice(value: unknown): value is PeerDevice {
  return record(value) && typeof value['kind'] === 'string' && typeof value['linkId'] === 'string'
    && (value['transport'] === 'peer' || value['transport'] === 'legacy') && named(value);
}
function isEvent(value: unknown): value is PeerEvent {
  return record(value) && typeof value['id'] === 'string' && typeof value['data'] === 'string'
    && typeof value['senderId'] === 'string' && typeof value['senderLabel'] === 'string'
    && typeof value['linkId'] === 'string' && typeof value['expiresAt'] === 'number'
    && (value['openUrl'] === null || typeof value['openUrl'] === 'string');
}
function isInvitation(value: unknown): value is PeerInvitation {
  return record(value) && typeof value['code'] === 'string' && typeof value['phrase'] === 'string'
    && typeof value['expiresAt'] === 'number' && typeof value['ownerConfirmed'] === 'boolean'
    && typeof value['claimantConfirmed'] === 'boolean' && named(value['owner'])
    && (!('claimant' in value) || named(value['claimant']))
    && (value['status'] === 'pending' || value['status'] === 'paired' || value['status'] === 'expired');
}

export async function peerRequest(path: string, body?: object, identity?: MobileIdentity | null) {
  const current = identity ?? await loadMobileIdentity();
  const response = await fetch(`${origin}/api/v2/${path}`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(current ? { Authorization: `Bearer ${current.token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data: unknown = await response.json();
  if (!response.ok) {
    const code = record(data) && typeof data['error'] === 'string' ? data['error'] : 'request_failed';
    throw Object.assign(new Error(code), { code });
  }
  return data;
}
export async function peerInvitation(path: string, body?: object): Promise<PeerInvitation> {
  const result = await peerRequest(path, body);
  return isInvitation(result) ? result : invalidResponse();
}
export async function ensurePeerIdentity() {
  const current = await loadMobileIdentity(); if (current) return current;
  const result = await peerRequest('device', { kind: 'mobile', label: mobileDeviceLabel() });
  if (!record(result) || !named(result['device']) || typeof result['token'] !== 'string' || !result['token']) invalidResponse();
  const { device, token } = result;
  const identity = { receiverId: device.id, label: device.label, token };
  await saveMobileIdentity(identity); return identity;
}
export async function selectedPeerTargets(current?: PeerDevice[]): Promise<string[] | null> {
  const raw = await SecureStore.getItemAsync(selectedKey);
  if (raw === null) return null;
  let saved: unknown;
  try { saved = JSON.parse(raw); } catch { return []; }
  if (!record(saved) || !Array.isArray(saved['links']) || !saved['links'].length) return [];
  const identity = await loadMobileIdentity();
  if (!identity || identity.receiverId !== saved['owner']) return [];
  const links: unknown[] = saved['links'];
  const devices = current ?? await peerDevices();
  return devices.filter(device => links.some(link => record(link) && link['id'] === device.id
    && link['linkId'] === device.linkId && link['transport'] === device.transport)).map(device => device.id);
}

export async function savePeerTargets(targets: string[], devices: PeerDevice[]) {
  const identity = await loadMobileIdentity();
  if (!identity) throw new Error('not_paired');
  const links = devices.filter(device => targets.includes(device.id))
    .map(({id, linkId, transport}) => ({id, linkId, transport}));
  await SecureStore.setItemAsync(selectedKey, JSON.stringify({owner: identity.receiverId, links}));
}
export async function peerDevices(): Promise<PeerDevice[]> {
  const result = await peerRequest('devices');
  if (!record(result)) invalidResponse();
  const items = result['devices'];
  return Array.isArray(items) && items.every(isDevice) ? items : invalidResponse();
}
export async function peerEvents(): Promise<PeerEvent[]> {
  const result = await peerRequest('events');
  if (!record(result)) invalidResponse();
  const items = result['events'];
  return Array.isArray(items) && items.every(isEvent) ? items : invalidResponse();
}
function allTargetsAccepted(response: unknown, ids: string[]): response is { deliveries: Record<string,unknown>[] } {
  if (!response || typeof response !== 'object' || !('deliveries' in response) || !Array.isArray(response.deliveries)) return false;
  const remaining = new Set(ids);
  const deliveries: unknown[] = response.deliveries;
  for (const item of deliveries) {
    if (!item || typeof item !== 'object' || !('status' in item) || item.status !== 'accepted'
      || !('targetId' in item) || typeof item.targetId !== 'string' || !remaining.delete(item.targetId)) return false;
  }
  return remaining.size === 0;
}

export async function sendPeerScan(data: string, targets: string[]) {
  if (!targets.length) throw Object.assign(new Error('not_paired'), { code: 'not_paired' });
  const identity = await loadMobileIdentity(); if (!identity) throw Object.assign(new Error('not_paired'), { code: 'not_paired' });
  const ids = [...new Set(targets)].sort();
  const devices = await peerDevices();
  const selected = await selectedPeerTargets(devices);
  const links = ids.map(id => {
    const peer = devices.find(item=>item.id===id);
    if (!peer || (selected !== null && !selected.includes(id))) throw new Error('not_paired');
    return peer;
  });
  const linkIds = links.map(peer=>peer.linkId);
  const owner = identity.receiverId;
  const stored = await SecureStore.getItemAsync(pendingKey);
  let previous: unknown;
  try { previous = stored ? JSON.parse(stored) : null; } catch { previous = null; }
  // The opaque request ID survives uncertain network delivery; only this encrypted, expiring pending operation retains a payload.
  const operation = record(previous) && previous['owner'] === owner && previous['data'] === data
    && Array.isArray(previous['linkIds']) && previous['linkIds'].length === ids.length
    && previous['linkIds'].every((link: unknown,index:number)=>link===linkIds[index]) && Array.isArray(previous['targets'])
    && previous['targets'].length === ids.length && previous['targets'].every((id: unknown, index: number) => id === ids[index])
    && typeof previous['requestId'] === 'string' && typeof previous['expiresAt'] === 'number' && previous['expiresAt'] > Date.now()
    ? { owner, linkIds, data, targets: ids, requestId: previous['requestId'], expiresAt: previous['expiresAt'] }
    : { owner, linkIds, data, targets: ids, requestId: `mobile-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`, expiresAt: Date.now() + 600000 };
  await SecureStore.setItemAsync(pendingKey, JSON.stringify(operation));
  const response = await peerRequest('handoffs', { data, targetIds: ids, linkIds, requestId: operation.requestId }, identity);
  if (!allTargetsAccepted(response, ids)) throw Object.assign(new Error('delivery_failed'), { code: 'delivery_failed' });
  const handoffs: HandoffTarget[] = links.map(peer => {
    if (peer.transport === 'peer') return {code:'peer:'+peer.id,eventId:owner+':'+operation.requestId,label:peer.label};
    const receipt = response.deliveries.find(item=>item['targetId']===peer.id);
    if (!receipt || receipt['code'] !== peer.linkId || typeof receipt['eventId'] !== 'string' || !receipt['eventId']) {
      throw Object.assign(new Error('delivery_failed'), {code:'delivery_failed'});
    }
    return {code:peer.linkId,eventId:receipt['eventId'],label:peer.label};
  });
  if (await SecureStore.getItemAsync(pendingKey) === JSON.stringify(operation)) await SecureStore.deleteItemAsync(pendingKey);
  return { total: handoffs.length, acknowledged: 0, pending: handoffs.length, expired: 0, handoffs };
}
