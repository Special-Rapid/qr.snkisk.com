import * as SecureStore from 'expo-secure-store';
import * as Device from 'expo-device';
import { assertPairAttempt, isExpiredPairLookup } from './pair-status';

const MOBILE_IDENTITY_KEY = 'qr-scan-handoff-credential';
const HANDOFF_ORIGIN = process.env.EXPO_PUBLIC_HANDOFF_ORIGIN ?? 'https://qr.snkisk.com';

export type PairCredential = {
  code: string;
  attemptId?: string | undefined;
  receiverId: string;
  token: string;
  role: 'mobile';
  phrase: string;
  expiresAt: number;
  status?: 'pending' | 'paired' | 'expired' | 'revoked' | undefined;
};

export type MobileIdentity = {
  receiverId: string;
  token: string;
  label: string;
};

export type PairedPcDevice = {
  id: string;
  attemptId?: string;
  label: string;
  createdAt: number;
};

export type HandoffTarget = { code: string; eventId: string; label: string };
export type HandoffReceipt = {
  total: number;
  acknowledged: number;
  pending: number;
  expired: number;
  handoffs: (HandoffTarget & { status?: 'pending' | 'acknowledged' | 'expired' })[];
};

type ApiError = Error & { code?: string; status?: number | undefined };

export async function claimPair(code: string, label: string, identity?: MobileIdentity | null): Promise<PairCredential> {
  return request(`/api/v1/pairs/${encodeURIComponent(code)}/claim`, {
    method: 'POST',
    body: { label, mobileReceiverId: identity?.receiverId, mobileToken: identity?.token },
  });
}

export async function confirmPair(credential: PairCredential) {
  const response = await request(`/api/v1/pairs/${encodeURIComponent(credential.code)}/confirm`, {
    method: 'POST',
    body: { role: 'mobile', token: credential.token, attemptId: credential.attemptId },
  });
  assertPairAttempt(credential.attemptId, response.attemptId);
  if (response.status === 'paired') await savePairedMobileIdentity(credential);
  return response as { status: PairCredential['status']; phrase: string; peerConfirmed: boolean };
}

export async function getPairStatus(credential: PairCredential) {
  const response = await request(`/api/v1/pairs/${encodeURIComponent(credential.code)}/status`, {
    headers: {
      Authorization: `Bearer ${credential.token}`,
      'X-QR-Role': 'mobile',
      ...(credential.attemptId === undefined ? {} : { 'X-QR-Pair-Attempt': credential.attemptId }),
    },
  }).then((reply) => {
    assertPairAttempt(credential.attemptId, reply.attemptId);
    return reply;
  }).catch((error: unknown) => {
    const isPending = credential.status === undefined || credential.status === 'pending';
    if (!isPending || !isExpiredPairLookup(error, credential.expiresAt)) throw error;
    return { status: 'expired', peerLabel: null, selfConfirmed: false, peerConfirmed: false };
  });
  if (response.status === 'paired'
    && (response.code !== credential.code || response.receiverId !== credential.receiverId)) {
    throw apiError('unauthorized');
  }
  return {
    ...credential,
    status: response.status as PairCredential['status'],
    peerLabel: typeof response.peerLabel === 'string' ? response.peerLabel : null,
    peerConfirmed: response.peerConfirmed === true,
    selfConfirmed: response.selfConfirmed === true,
  };
}

export async function savePairedMobileIdentity(credential: PairCredential) {
  const identity = { receiverId: credential.receiverId, token: credential.token, label: mobileDeviceLabel() };
  await saveMobileIdentity(identity);
  return identity;
}

export async function sendHandoff(data: string): Promise<HandoffReceipt> {
  const { selectedPeerTargets, sendPeerScan } = await import('./peers');
  const targets = await selectedPeerTargets();
  if (targets !== null) return sendPeerScan(data, targets);
  const identity = await loadMobileIdentity();
  if (!identity) throw apiError('not_paired');
  return request('/api/v1/handoffs', {
    method: 'POST',
    headers: { Authorization: `Bearer ${identity.token}` },
    body: { data },
  });
}

export async function getHandoffReceipt(handoffs: HandoffTarget[]): Promise<HandoffReceipt> {
  const identity = await loadMobileIdentity();
  if (!identity) throw apiError('not_paired');
  if (!handoffs.length) throw apiError('delivery_failed');
  const legacy = handoffs.filter(item => !item.code.startsWith('peer:'));
  const peers = handoffs.filter(item => item.code.startsWith('peer:'));
  const statuses = new Map<HandoffTarget, 'acknowledged' | 'pending' | 'expired'>();

  function collect(targets: HandoffTarget[], response: unknown) {
    if (!response || typeof response !== 'object' || !('handoffs' in response)
      || !Array.isArray(response.handoffs) || response.handoffs.length !== targets.length) throw apiError('delivery_failed');
    const rows: unknown[] = response.handoffs;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || !('code' in row) || !('eventId' in row) || !('status' in row)
        || (row.status !== 'pending' && row.status !== 'acknowledged' && row.status !== 'expired')) throw apiError('delivery_failed');
      // Different devices can share one event ID for a multi-target send.
      const target = targets.find(item => item.code === row.code && item.eventId === row.eventId);
      if (!target || statuses.has(target)) throw apiError('delivery_failed');
      statuses.set(target, row.status);
    }
  }

  if (legacy.length) {
    collect(legacy, await request('/api/v1/handoffs/status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${identity.token}` },
      body: { handoffs: legacy },
    }));
  }
  if (peers.length) {
    const { peerRequest } = await import('./peers');
    collect(peers, await peerRequest('handoffs/status', { handoffs: peers }, identity));
  }
  const acknowledged = [...statuses.values()].filter(status => status === 'acknowledged').length;
  const expired = [...statuses.values()].filter(status => status === 'expired').length;
  return {
    total: handoffs.length, acknowledged, expired, pending: handoffs.length - acknowledged - expired,
    handoffs: handoffs.map(item => {
      const status = statuses.get(item);
      if (!status) throw apiError('delivery_failed');
      return { ...item, status };
    }),
  };
}

export async function getMobileDevices(identity: MobileIdentity) {
  return request('/api/v1/mobile/devices', {
    headers: { Authorization: `Bearer ${identity.token}` },
  }) as Promise<{ deviceCount: number; devices: PairedPcDevice[] }>;
}

export async function revokePair(credential: PairCredential) {
  await request(`/api/v1/pairs/${encodeURIComponent(credential.code)}/revoke`, {
    method: 'POST',
    body: { role: 'mobile', token: credential.token, attemptId: credential.attemptId },
  });
}

export function loadMobileIdentity() {
  return SecureStore.getItemAsync(MOBILE_IDENTITY_KEY).then((value) => {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as Partial<MobileIdentity>;
      if (typeof parsed.receiverId === 'string' && typeof parsed.token === 'string') return { receiverId: parsed.receiverId, token: parsed.token, label: typeof parsed.label === 'string' ? parsed.label : 'このスマホ' };
      throw new Error('invalid_identity');
    } catch {
      return null;
    }
  });
}

export function mobileDeviceLabel() {
  const name = Device.deviceName?.trim() || Device.modelName?.trim();
  return name ? `${name.slice(0, 36)} の QR Scan` : 'このスマホの QR Scan';
}

export async function refreshMobileIdentityLabel(identity: MobileIdentity) {
  const label = mobileDeviceLabel();
  if (identity.label === label) return identity;
  await request('/api/v1/mobile/label', {
    method: 'POST',
    headers: { Authorization: `Bearer ${identity.token}` },
    body: { label },
  });
  const updated = { ...identity, label };
  return writeMobileIdentity(async () => {
    const current = await loadMobileIdentity();
    if (current?.receiverId !== identity.receiverId || current.token !== identity.token) return identity;
    await SecureStore.setItemAsync(MOBILE_IDENTITY_KEY, JSON.stringify(updated));
    return updated;
  });
}

let mobileIdentityWrite = Promise.resolve();

function writeMobileIdentity<T>(write: () => Promise<T>): Promise<T> {
  const pending = mobileIdentityWrite.then(write);
  mobileIdentityWrite = pending.then(() => undefined, () => undefined);
  return pending;
}

export function saveMobileIdentity(identity: MobileIdentity) {
  return writeMobileIdentity(() => SecureStore.setItemAsync(MOBILE_IDENTITY_KEY, JSON.stringify(identity)));
}

async function request(path: string, options: { method?: string; headers?: Record<string, string>; body?: object } = {}) {
  let response: Response;
  try {
    response = await fetch(`${HANDOFF_ORIGIN}${path}`, {
      method: options.method ?? 'GET',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...options.headers },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch {
    throw apiError('network');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw apiError(typeof data.error === 'string' ? data.error : 'request_failed', response.status);
  return data;
}

function apiError(code: string, status?: number): ApiError {
  const message = ({
    network: 'PC連携サービスへ接続できません。ネットワークと設定を確認してください。',
    expired: '連携コードの有効期限が切れました。PCで新しいコードを表示してください。',
    already_claimed: 'このコードは別のスマホで入力済みです。',
    unauthorized: '連携情報を確認できませんでした。もう一度連携してください。',
    not_paired: '先にPCと連携してください。',
    delivery_failed: 'PCへの送信を完了できませんでした。もう一度試してください。',
  } as Record<string, string>)[code] ?? 'PC連携を完了できませんでした。';
  return Object.assign(new Error(message), { code, status });
}
