import * as SecureStore from 'expo-secure-store';
import * as Device from 'expo-device';

const MOBILE_IDENTITY_KEY = 'qr-scan-handoff-credential';
const HANDOFF_ORIGIN = process.env.EXPO_PUBLIC_HANDOFF_ORIGIN ?? 'https://qr.snkisk.com';

export type PairCredential = {
  code: string;
  receiverId: string;
  token: string;
  role: 'mobile';
  phrase: string;
  expiresAt: number;
  status?: 'pending' | 'paired' | 'expired' | 'revoked';
};

export type MobileIdentity = {
  receiverId: string;
  token: string;
  label: string;
};

export type PairedPcDevice = {
  id: string;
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

type ApiError = Error & { code?: string };

export async function claimPair(code: string, label: string, identity?: MobileIdentity | null): Promise<PairCredential> {
  return request(`/api/v1/pairs/${encodeURIComponent(code)}/claim`, {
    method: 'POST',
    body: { label, mobileReceiverId: identity?.receiverId, mobileToken: identity?.token },
  });
}

export async function confirmPair(credential: PairCredential) {
  const response = await request(`/api/v1/pairs/${encodeURIComponent(credential.code)}/confirm`, {
    method: 'POST',
    body: { role: 'mobile', token: credential.token },
  });
  if (response.status === 'paired') await saveMobileIdentity({ receiverId: credential.receiverId, token: credential.token, label: mobileDeviceLabel() });
  return response as { status: PairCredential['status']; phrase: string; peerConfirmed: boolean };
}

export async function getPairStatus(credential: PairCredential) {
  const response = await request(`/api/v1/pairs/${encodeURIComponent(credential.code)}/status`, {
    headers: { Authorization: `Bearer ${credential.token}`, 'X-QR-Role': 'mobile' },
  });
  const updated = { ...credential, ...response, role: 'mobile' as const };
  if (updated.status === 'paired') await saveMobileIdentity({ receiverId: updated.receiverId, token: updated.token, label: mobileDeviceLabel() });
  return updated as PairCredential & { peerLabel: string | null; peerConfirmed: boolean; selfConfirmed: boolean };
}

export async function sendHandoff(data: string): Promise<HandoffReceipt> {
  const { selectedPeerTargets, sendPeerScan } = await import('./peers');
  const targets = await selectedPeerTargets();
  if (targets !== null) return sendPeerScan(data, targets);
  const identity = await loadMobileIdentity();
  if (!identity) throw apiError('not_paired');
  try {
    return await request('/api/v1/handoffs', {
      method: 'POST',
      headers: { Authorization: `Bearer ${identity.token}` },
      body: { data },
    });
  } catch (error) {
    if (error instanceof Error && (error as ApiError).code === 'unauthorized') await clearMobileIdentity();
    throw error;
  }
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
    handoffs: handoffs.map(item => ({ ...item, status: statuses.get(item) })),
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
    body: { role: 'mobile', token: credential.token },
  });
}

export function loadMobileIdentity() {
  return SecureStore.getItemAsync(MOBILE_IDENTITY_KEY).then(async (value) => {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as Partial<MobileIdentity>;
      if (typeof parsed.receiverId === 'string' && typeof parsed.token === 'string') return { receiverId: parsed.receiverId, token: parsed.token, label: typeof parsed.label === 'string' ? parsed.label : 'このスマホ' };
      throw new Error('invalid_identity');
    } catch {
      await SecureStore.deleteItemAsync(MOBILE_IDENTITY_KEY);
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
  await saveMobileIdentity(updated);
  return updated;
}

export function clearMobileIdentity() {
  return SecureStore.deleteItemAsync(MOBILE_IDENTITY_KEY);
}

export async function saveMobileIdentity(identity: MobileIdentity) {
  await SecureStore.setItemAsync(MOBILE_IDENTITY_KEY, JSON.stringify(identity));
}

async function request(path: string, options: { method?: string; headers?: Record<string, string>; body?: object } = {}) {
  let response: Response;
  try {
    response = await fetch(`${HANDOFF_ORIGIN}${path}`, {
      method: options.method ?? 'GET',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...options.headers },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw apiError('network');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw apiError(typeof data.error === 'string' ? data.error : 'request_failed');
  return data;
}

function apiError(code: string): ApiError {
  const message = ({
    network: 'PC連携サービスへ接続できません。ネットワークと設定を確認してください。',
    expired: '連携コードの有効期限が切れました。PCで新しいコードを表示してください。',
    already_claimed: 'このコードは別のスマホで入力済みです。',
    unauthorized: '連携情報を確認できませんでした。もう一度連携してください。',
    not_paired: '先にPCと連携してください。',
    delivery_failed: 'PCへの送信を完了できませんでした。もう一度試してください。',
  } as Record<string, string>)[code] ?? 'PC連携を完了できませんでした。';
  return Object.assign(new Error(message), { code });
}
