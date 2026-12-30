import channels from '../migrations/0002_delivery_channels.sql?raw';
import { requiredValue } from './required-value';
import { env, SELF, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
type Client = { id: string; token?: string; cookie?: string; label: string };
const schema = `
CREATE TABLE IF NOT EXISTS pair_admission_slots (code TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS pair_admission_room_initializations (code TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS pair_invitation_policy (singleton INTEGER PRIMARY KEY,required INTEGER NOT NULL);
INSERT OR REPLACE INTO pair_invitation_policy VALUES (1,0);
CREATE TABLE IF NOT EXISTS mobile_enrollment_retention (singleton INTEGER PRIMARY KEY, legacy_claims_closed INTEGER NOT NULL DEFAULT 0, legacy_drained_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS retired_pair_receipts (code TEXT PRIMARY KEY,web_id TEXT,mobile_id TEXT,web_hash TEXT,mobile_hash TEXT,expires_at INTEGER);
CREATE TABLE IF NOT EXISTS receivers(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL,kind TEXT NOT NULL,label TEXT NOT NULL,created_at INTEGER NOT NULL,revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS pairings(id TEXT PRIMARY KEY,web_receiver_id TEXT NOT NULL,mobile_receiver_id TEXT NOT NULL,created_at INTEGER NOT NULL,revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS peer_links(id TEXT PRIMARY KEY,first_id TEXT NOT NULL,second_id TEXT NOT NULL,created_at INTEGER NOT NULL,revoked_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS idx_peer_links_active ON peer_links(first_id,second_id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS receiver_connectors(id TEXT PRIMARY KEY,receiver_id TEXT NOT NULL,token_hash TEXT NOT NULL,extension_id TEXT NOT NULL,label TEXT NOT NULL,created_at INTEGER NOT NULL,last_seen_at INTEGER NOT NULL,revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS connector_link_tokens(token_hash TEXT PRIMARY KEY,receiver_id TEXT NOT NULL,pairing_id TEXT NOT NULL,extension_id TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL,used_at INTEGER);`;
let prefix = '';
beforeEach(async () => { prefix=crypto.randomUUID();await env.DB.exec(schema);
  await env.DB.batch(channels.split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>env.DB.prepare(sql)));await env.DB.exec('DELETE FROM peer_links;DELETE FROM pairings;DELETE FROM receiver_delivery_channels;DELETE FROM receiver_connectors;DELETE FROM connector_link_tokens;DELETE FROM receivers;'); });
function fixtureCookie(response: Response) {
  const cookie = requiredValue(response.headers.get('set-cookie')?.split(';')[0]);
  if (!cookie) throw new Error('Missing fixture cookie');
  return cookie;
}
async function call(client: Client | null, path: string, body?: object) {
  return SELF.fetch(`https://qr.test${path.startsWith('/api/') ? path : '/api/v2/'+path}`,{method:body?'POST':'GET',headers:{'content-type':'application/json','CF-Connecting-IP':prefix+':' +(client?.label??'create'),...(client?.token?{authorization:`Bearer ${client.token}`}:{origin:'https://qr.test',cookie:client?.cookie??''})},...(body ? {body:JSON.stringify(body)} : {})});
}
async function create(label: string, mobile=false): Promise<Client> {
  const response=await SELF.fetch('https://qr.test/api/v2/device',{method:'POST',headers:{'content-type':'application/json','CF-Connecting-IP':prefix+label,...(mobile?{}:{origin:'https://qr.test'})},body:JSON.stringify({label,kind:mobile?'mobile':'web'})});expect(response.status).toBe(201);const result=await response.json<{ device: { id: string }; token?: string }>();
  if(!mobile){expect(response.headers.get('set-cookie')).toContain('HttpOnly; Secure; SameSite=Strict');expect(result.token).toBeUndefined();}
  const id: string = result.device.id;
  if (mobile) {
    if (typeof result.token !== 'string' || !result.token) throw new Error('Missing fixture mobile identity');
    return { id, token: result.token, label };
  }
  return { id, cookie: fixtureCookie(response), label };
}
async function link(a:Client,b:Client) {
  const invitation=await (await call(a,'invitations',{})).json<{ code: string }>();const code=invitation.code;
  expect((await call(b,`invitations/${code}/claim`,{})).status).toBe(200);
  expect((await (await call(a,`invitations/${code}/confirm`,{})).json<{ status: string }>()).status).toBe('pending');
  expect((await (await call(b,`invitations/${code}/confirm`,{})).json<{ status: string }>()).status).toBe('paired');return code;
}
async function send(from:Client,to:Client[],requestId=crypto.randomUUID(),data='https://example.com/synthetic') {
  const {devices}=await (await call(from,'devices')).json<{devices:{id:string;linkId:string}[]}>();
  return call(from,'handoffs',{data,targetIds:to.map(item=>item.id),requestId,
    linkIds:to.map(item=>devices?.find(peer=>peer.id===item.id)?.linkId)});
}
const events=async(client:Client)=>(await (await call(client,'events')).json<{ events: { id: string; openUrl: string | null }[] }>()).events;
describe('direct peer links',()=>{
  it('supports Web↔Web↔app with explicit multiple destinations and no transitive sharing or echo',async()=>{
    const a=await create('Web A'),b=await create('Web B'),c=await create('App C',true),d=await create('Stranger');await link(a,b);await link(a,c);
    expect((await (await call(a,'devices')).json<{ devices: unknown[] }>()).devices).toHaveLength(2);
    expect((await send(a,[b,c])).status).toBe(202);expect(await events(a)).toHaveLength(0);expect(await events(b)).toHaveLength(1);expect(await events(c)).toHaveLength(1);expect(await events(d)).toHaveLength(0);
    expect((await send(b,[c])).status).toBe(401);expect((await send(a,[a])).status).toBe(400);
    expect((await send(c,[a])).status).toBe(202);expect((await send(b,[a])).status).toBe(202);expect(await events(a)).toHaveLength(2);
  });
  it('requires two confirmations and prevents code takeover and unrelated status reads',async()=>{
    const a=await create('A'),b=await create('B'),c=await create('C');const invite=await(await call(a,'invitations',{})).json<{ code: string }>();
    expect((await call(c,`invitations/${invite.code}`)).status).toBe(401);await call(b,`invitations/${invite.code}/claim`,{});
    expect((await call(c,`invitations/${invite.code}/claim`,{})).status).toBe(409);await call(a,`invitations/${invite.code}/confirm`,{});expect((await send(a,[b])).status).toBe(401);
  });
  it('deduplicates concurrent retry, keeps an ACK receipt, and rejects changed payload under the same ID',async()=>{
    const a=await create('A'),b=await create('B');await link(a,b);const requestId=crypto.randomUUID();
    const sent=await Promise.all([send(a,[b],requestId),send(a,[b],requestId)]);expect(sent.map(response=>response.status)).toEqual([202,202]);const incoming=await events(b);expect(incoming).toHaveLength(1);
    await call(b,'ack',{eventId:requiredValue(incoming[0]).id});expect((await send(a,[b],requestId)).status).toBe(202);expect(await events(b)).toHaveLength(0);
    const receipt=await(await call(a,'handoffs/status',{handoffs:[{code:`peer:${b.id}`,eventId:requiredValue(incoming[0]).id}]})).json<{ acknowledged: number }>();expect(receipt.acknowledged).toBe(1);
    expect((await send(a,[b],requestId,'changed')).status).toBe(503);
  });
  it('fences revoked deliveries and old events after re-pair, while other devices remain linked',async()=>{
    const a=await create('A'),b=await create('B'),c=await create('C');
    const originalLink=await link(a,b);
    const otherLink=await link(a,c);
    const requestId=crypto.randomUUID();
    expect((await send(a,[b,c],requestId)).status).toBe(202);
    expect((await call(a,'revoke',{targetId:b.id,linkId:otherLink})).status).toBe(409);
    expect((await call(a,'revoke',{targetId:b.id,linkId:originalLink})).status).toBe(200);
    expect((await send(a,[b])).status).toBe(401);
    await link(a,b);
    expect((await call(a,'revoke',{targetId:b.id,linkId:originalLink})).status).toBe(409);
    expect((await call(a,'handoffs',{data:'test',targetIds:[b.id],linkIds:[originalLink],requestId})).status).toBe(409);
    const eventId=a.id+':'+requestId;
    expect((await call(b,'ack',{eventId})).status).toBe(409);
    const receipt=await call(a,'handoffs/status',{handoffs:[{code:'peer:'+b.id,eventId}]});
    expect(await receipt.json()).toMatchObject({expired:1});
    expect(await events(b)).toHaveLength(0);
    expect(await events(c)).toHaveLength(1);
    expect((await send(a,[b])).status).toBe(202);
    expect(await events(b)).toHaveLength(1);
  });
  it('expires pending invitations and unread offline events',async()=>{
    const a=await create('A'),b=await create('B');const invite=await(await call(a,'invitations',{})).json<{ code: string }>();
    await runInDurableObject(env.PAIR_DO.get(env.PAIR_DO.idFromName(`peer:invite:${invite.code}`)),async(_instance,state)=>{const session=requiredValue(await state.storage.get<{expiresAt:number}>('invitation'));session.expiresAt=Date.now()-1;await state.storage.put('invitation',session);});
    expect((await call(b,`invitations/${invite.code}/claim`,{})).status).toBe(410);
    await link(a,b);await send(a,[b]);await runInDurableObject(env.PAIR_DO.get(env.PAIR_DO.idFromName(`peer:inbox:${b.id}`)),async(_instance,state)=>{const queue=await state.storage.get<{expiresAt:number}[]>('peer-events');requiredValue(queue).forEach(event=>event.expiresAt=Date.now()-1);await state.storage.put('peer-events',queue);});expect(await events(b)).toHaveLength(0);
    await runInDurableObject(env.PAIR_DO.get(env.PAIR_DO.idFromName(`peer:inbox:${b.id}`)),async(instance,state)=>{
      for(const key of ['peer-events','peer-receipts','peer-pushes']){const items=(await state.storage.get<{expiresAt:number}[]>(key))??[];items.forEach(item=>item.expiresAt=Date.now()-1);await state.storage.put(key,items);}
      await instance.alarm();
      for(const key of ['peer-events','peer-receipts','peer-pushes'])expect(await state.storage.get(key)).toEqual([]);
    });
  });
  it('recovers partial fanout with the same ID without redelivering accepted targets',async()=>{
    const a=await create('A'),b=await create('B'),c=await create('C');await link(a,b);const linkC=await link(a,c);
    await runInDurableObject(env.PAIR_DO.get(env.PAIR_DO.idFromName(`peer:inbox:${c.id}`)),async(_instance,state)=>{await state.storage.put('peer-events',Array.from({length:100},(_,index)=>({id:'seed-'+index,senderId:a.id,senderLabel:a.label,linkId:linkC,data:'fixture',createdAt:Date.now(),expiresAt:Date.now()+600000})));});
    const id=crypto.randomUUID();const failed=await send(a,[b,c],id);expect(failed.status).toBe(503);expect((await failed.json<{ deliveries: { status: string }[] }>()).deliveries.map(item=>item.status)).toEqual(['accepted','failed']);
    await runInDurableObject(env.PAIR_DO.get(env.PAIR_DO.idFromName(`peer:inbox:${c.id}`)),async(_instance,state)=>{await state.storage.put('peer-events',[]);});
    expect((await send(a,[b,c],id)).status).toBe(202);expect(await events(b)).toHaveLength(1);expect(await events(c)).toHaveLength(1);
  });
  it('keeps the original phone and its web queue separate from new browser links',async()=>{
    const created=await call(null,'/api/v1/pairs',{label:'Legacy browser'});
    const pair=await created.json<{code:string;receiverId:string}>();
    const path='/api/v1/pairs/'+pair.code;
    const legacy={id:pair.receiverId,cookie:fixtureCookie(created),label:'Legacy'};
    const app=await (await call(null,path+'/claim',{label:'App'})).json<{token:string;receiverId:string}>();
    const mobile={id:app.receiverId,token:app.token,label:'App'};
    await call(legacy,path+'/confirm',{});
    await call(null,path+'/confirm',{role:'mobile',token:app.token});
    const web=await create('Independent browser'), peer=await create('New Web');
    await link(web,peer);
    await env.DB.prepare("INSERT INTO receiver_delivery_channels(id,receiver_id,kind,endpoint,p256dh,auth,created_at,updated_at) VALUES ('fixture-push',?,'web_push','https://fcm.googleapis.com/synthetic','key','auth',1,1)").bind(web.id).run();
    const requestId=crypto.randomUUID();
    const first=await send(mobile,[legacy],requestId);
    expect(first.status).toBe(202);
    const result=await first.json<{deliveries:{eventId:string}[]}>();
    const eventId=requiredValue(result.deliveries[0]).eventId;
    expect(result.deliveries).toMatchObject([{code:pair.code,targetId:legacy.id,status:'accepted'}]);
    expect((await send(mobile,[legacy],requestId)).status).toBe(202);
    expect((await send(mobile,[legacy],requestId,'changed')).status).toBe(503);
    expect(await (await call(legacy,path+'/events')).json()).toMatchObject({events:[{id:eventId}]});
    expect(await events(web)).toEqual([]);
    expect((await call(legacy,path+'/ack',{eventId})).status).toBe(200);
    const receipt=await call(mobile,'/api/v1/handoffs/status',{handoffs:[{code:pair.code,eventId}]});
    expect(await receipt.json()).toMatchObject({acknowledged:1});
    expect((await call(legacy,path+'/revoke',{})).status).toBe(200);
    expect((await send(peer,[web])).status).toBe(202);
    expect(requiredValue(await env.DB.prepare("SELECT revoked_at FROM receiver_delivery_channels WHERE id = 'fixture-push'").first<{revoked_at:number|null}>()).revoked_at).toBeNull();
  });
  it('never promotes a scoped cookie or revokes a legacy relationship via a different web identity',async()=>{
    const created=await call(null,'/api/v1/pairs',{label:'Legacy'});
    const pair=await created.json<{code:string;receiverId:string}>();
    const web={id:pair.receiverId,cookie:fixtureCookie(created),label:'Legacy'};
    const path='/api/v1/pairs/'+pair.code;
    const app=await (await call(null,path+'/claim',{label:'App'})).json<{token:string;receiverId:string}>();
    await call(web,path+'/confirm',{});
    await call(null,path+'/confirm',{role:'mobile',token:app.token});
    const mobile={id:app.receiverId,token:app.token,label:'App'};
    expect((await call(web,'devices')).status).toBe(401);
    expect((await call(mobile,'revoke',{targetId:web.id})).status).toBe(409);
    expect((await call(web,path+'/peer-target')).status).toBe(200);
    expect((await call(web,path+'/revoke',{})).status).toBe(200);
    expect((await send(mobile,[web])).status).toBe(401);
    expect(requiredValue(await env.DB.prepare('SELECT revoked_at FROM pairings WHERE id = ?').bind(pair.code).first<{revoked_at:number|null}>()).revoked_at).not.toBeNull();
  });
  it('rejects invalid identity and cross-origin writes; filters unsafe URL actions',async()=>{
    expect((await call(null,'devices')).status).toBe(401);
    const a=await create('A'),b=await create('B');await link(a,b);await send(a,[b],crypto.randomUUID(),'javascript:alert(1)');expect(requiredValue((await events(b))[0]).openUrl).toBeNull();
    const denied=await SELF.fetch('https://qr.test/api/v2/invitations',{method:'POST',headers:{origin:'https://evil.test',cookie:requiredValue(a.cookie)},body:'{}'});expect(denied.status).toBe(403);
  });
});

describe('peer confirmation and mixed-generation revocation', () => {
  async function pending(owner: Client, claimant: Client) {
    const invitation = await (await call(owner, 'invitations', {})).json<{code: string}>();
    const path = `invitations/${invitation.code}`;
    expect((await call(claimant, path + '/claim', {})).status).toBe(200);
    expect((await call(owner, path + '/confirm', {})).status).toBe(200);
    return {path, code: invitation.code};
  }

  it('does not report two successful invitations for a single active relationship', async () => {
    const a = await create('A'), b = await create('B');
    const first = await pending(a,b), second = await pending(b,a);
    const results = await Promise.all([call(b, first.path+'/confirm',{}),call(a,second.path+'/confirm',{})]);
    expect(results.map(r=>r.status).sort()).toEqual([200,409]);
    const active = await env.DB.prepare('SELECT id FROM peer_links WHERE revoked_at IS NULL').first<{id:string}>();
    expect(active?.id).toBe(results[0]?.ok ? first.code : second.code);
    const loser = results[0]?.ok ? second : first;
    expect((await (await call(a,loser.path)).json<{status:string}>()).status).toBe('expired');
  });

  it('recovers a committed link without recreating it or reviving a revoked one', async () => {
    const a = await create('A'), b = await create('B');
    const [first,second] = [a.id,b.id].sort();
    for (const retired of [true,false]) {
      const invite = await pending(a,b);
      await env.DB.prepare('INSERT INTO peer_links(id,first_id,second_id,created_at,revoked_at) VALUES(?,?,?,?,?)')
        .bind(invite.code,first,second,1,retired ? 2 : null).run();
      const response = await call(b,invite.path+'/confirm',{});
      expect(response.status).toBe(retired ? 409 : 200);
      if (!retired) expect((await response.json<{status:string}>()).status).toBe('paired');
    }
  });

  it('does not confirm a link if the owner has been retired', async () => {
    const a = await create('A'), b = await create('B');
    const invite = await pending(a,b);
    await env.DB.prepare('UPDATE receivers SET revoked_at=10 WHERE id=?').bind(a.id).run();
    expect((await call(b,invite.path+'/confirm',{})).status).toBe(409);
    expect(await env.DB.prepare('SELECT id FROM peer_links').first()).toBeNull();
  });

  it('revokes the legacy pair but keeps a separate peer reachable from the same browser', async () => {
    const created = await call(null,'/api/v1/pairs',{label:'Legacy'});
    const pair = await created.json<{code:string;receiverId:string}>();
    const legacy: Client = {id:pair.receiverId,label:'Legacy',cookie:fixtureCookie(created)};
    const path = `/api/v1/pairs/${pair.code}`;
    const app = await (await call(null,path+'/claim',{label:'App'})).json<{token:string}>();
    await call(legacy,path+'/confirm',{});
    await call(null,path+'/confirm',{role:'mobile',token:app.token});
    expect((await call(legacy,path+'/peer-target')).status).toBe(200);
    const web = await create('New browser');
    const third = await create('Third');
    await link(web,third);
    expect((await call(legacy,path+'/revoke',{})).ok).toBe(true);
    expect((await call(legacy,path+'/peer-target')).ok).toBe(false);
    expect((await send(web,[third])).ok).toBe(true);
    expect(await events(third)).toHaveLength(1);
  });
});

it('preserves existing push ownership and renews the same receiver without duplicates',async()=>{
  const first=await create('First'),second=await create('Second');
  const subscription={endpoint:'https://fcm.googleapis.com/fcm/send/fixture',keys:{p256dh:'key',auth:'auth'}};
  const subscribe=(client:Client)=>call(client,'push-subscriptions',{subscription});
  expect((await subscribe(first)).status).toBe(200);
  expect((await subscribe(first)).status).toBe(200);
  expect((await subscribe(second)).status).toBe(409);
  const active=await env.DB.prepare("SELECT receiver_id FROM receiver_delivery_channels WHERE revoked_at IS NULL").all();
  expect(active.results).toEqual([{receiver_id:first.id}]);
});

it('keeps direct invitations closed when the service requires managed enrollment',async()=>{
  const first=await create('First');
  await env.DB.exec('UPDATE pair_invitation_policy SET required=1');
  expect((await call(first,'invitations',{})).status).toBe(503);
  expect((await call(first,'devices')).status).toBe(200);
});
