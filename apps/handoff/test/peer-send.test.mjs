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

it('prefers one direct route, retains retries on temporary failures and clears selection on fallback', async()=>{
  const nodes=new Map();
  const get=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);};
  const pair={code:'ABCD2345',receiverId:'browser',epoch:1};
  const phone={id:'phone',kind:'mobile',label:'Phone',linkId:pair.code,transport:'legacy'};
  const direct={...phone,transport:'peer',linkId:'EFGH2345'};
  const sends=[];
  let offline=false, extra=true, poll;
  const response=(data,status=200)=>({status,ok:status===200,json:async()=>data});
  try{
    vi.stubGlobal('document',{hidden:true,getElementById:get,createElement:element,createTextNode:String});
    vi.stubGlobal('window',{addEventListener(){}});
    vi.stubGlobal('setInterval',fn=>{poll=fn;return 1;});
    vi.stubGlobal('fetch',async(url,init)=>{
      if(url.endsWith('/peer-target'))return response({target:phone,webId:'browser'},offline?503:200);
      if(url.endsWith('handoffs')){
        sends.push({url,body:JSON.parse(init.body)});
        return response({deliveries:[{targetId:phone.id,status:'accepted'}]});
      }
      return response({device:{id:'other-browser'},devices:extra?[direct]:[],events:[]});
    });
    createPeerClient({t:key=>key,results:()=>['fixture'],activePair:()=>pair,browserLabel:()=>'Browser'});
    document.hidden=false;
    const options=()=>get('peer-target-options').children;
    const input=()=>options()[0].children[0];
    poll();
    await vi.waitFor(()=>expect(options()).toHaveLength(1));
    input().checked=true;input().handlers.change();
    await get('peer-send').handlers.click();
    expect(sends[0].url).toBe('/api/v2/handoffs');
    expect(sends[0].body.linkIds).toEqual([direct.linkId]);
    offline=true;poll();
    await vi.waitFor(()=>expect(get('peer-inbox-status').textContent).toBe('peerOffline'));
    expect(input().checked).toBe(true);
    await get('peer-send').handlers.click();
    expect(sends[1].body.requestId).toEqual(sends[0].body.requestId);
    extra=false;offline=false;poll();
    await vi.waitFor(()=>expect(input().checked).toBe(false));
    expect(get('peer-send').disabled).toBe(true);
    input().checked=true;input().handlers.change();
    await get('peer-send').handlers.click();
    expect(sends[2].url).toBe('/api/v1/pairs/ABCD2345/peer-handoffs');
    expect(sends[2].body.requestId).not.toEqual(sends[0].body.requestId);
  }finally{vi.unstubAllGlobals();}
});
