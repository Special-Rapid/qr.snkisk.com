import { expect, it, vi } from 'vitest';
import { createPeerClient } from '../public/peers.js';

function element() {
  return {
    children: [], dataset: {}, handlers: {},
    append(...items) { this.children.push(...items); },
    replaceChildren() { this.children = []; },
    addEventListener(name, handler) { this.handlers[name] = handler; },
    setAttribute() {},
  };
}

it.each([true, false])('scopes late send feedback to the current scan and link (success: %s)', async (ok) => {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const device = { id: 'self', label: 'Sender' };
  const target = { id: 'target', label: 'Receiver', linkId: 'original' };
  const devices = [target, { id: 'other', label: 'Other', linkId: 'other-link' }];
  let values = ['same text'], finish, poll;
  const sends = [];
  const response = (body, success = true) => ({ ok: success, json: async () => body });
  try {
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('document', { hidden: true, getElementById: get, createElement: element, createTextNode: String });
    vi.stubGlobal('window', { addEventListener() {} });
    vi.stubGlobal('setInterval', callback => { poll = callback; return 1; });
    vi.stubGlobal('fetch', async (url, options) => {
      if (url.endsWith('/handoffs')) {
        sends.push(JSON.parse(options.body));
        return new Promise(resolve => { finish = (deliveries = [{ targetId: target.id, status: 'accepted' }]) => resolve(response({ deliveries }, ok)); });
      }
      if (url.endsWith('/revoke')) devices.pop();
      return response({ device, devices: [...devices], events: [] });
    });
    const peer = createPeerClient({ t: key => key, results: () => values, browserLabel: () => 'Test' });
    document.hidden = false;
    poll();
    await vi.waitFor(() => expect(get('peer-inbox-panel').hidden).toBe(false));
    const input = get('peer-target-options').children[0].children[0];
    input.checked = true;
    input.handlers.change();
    const send = () => get('peer-send').handlers.click();
    const status = () => get('peer-send-status').textContent;
    const pending = send();
    values = [];
    peer.refreshSend();
    values = ['same text'];
    peer.refreshSend();
    finish();
    await pending;
    expect(status()).toBe('');
    expect(sends).toHaveLength(1);
    const incomplete = send();
    finish([]);
    await incomplete;
    expect(status()).toBe('peerPartial');
    const second = send();
    finish();
    await second;
    expect(sends[1].requestId).not.toBe(sends[0].requestId);
    expect(status()).toBe(ok ? 'peerSent' : 'peerPartial');
    get('peer-devices').children[1].children[1].handlers.click();
    await vi.waitFor(() => expect(get('peer-status').textContent).toBe('peerRemoved'));
    const retry = send();
    expect(sends[2].requestId).toBe(sends[1].requestId);
    expect(sends[3].requestId).toBe(sends[1].requestId);
    target.linkId = 'replacement';
    poll();
    await vi.waitFor(() => expect(get('peer-target-options').children[0].children[0].checked).toBe(false));
    finish();
    await retry;
    expect(status()).toBe('');
    expect(get('peer-send').disabled).toBe(true);
    expect(get('peer-target-options').children[0].children[0].checked).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});
