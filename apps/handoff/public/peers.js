export function createPeerClient({ t, results, activePair, revokePair, browserLabel }) {
  const deviceName = (peer) => `${peer.label} · ${peer.id.slice(0,6)}`;
  const $ = (id) => document.getElementById(id);
  let device = null, devices = [], invitation = null, busy = false, sendBusy = false, timer = null, pollBusy = false;
  let statusKey = '', sendStatusKey = '', inboxStatusKey = '', notificationStatusKey = '', notificationBusy = false, generation = 0;
  let selection = new Set(), receipt = null;
  const seen = new Map();
  let resultSignature = "";
  function pruneInbox() {
    const now = Date.now();
    for (const [id, item] of seen) {
      if (item.expiresAt > now && links.get(item.senderId) === item.linkId) continue;
      seen.delete(id);
      item.node.remove();
    }
    if (!seen.size && !inboxStatusKey) $('peer-inbox-status').textContent = t('peerInboxEmpty');
  }
  const request = async (path, body) => {
    const response = await fetch('/api/v2/' + path, { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const data = await response.json(); if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status }); return data;
  };
  function status(key) { statusKey = key; $('peer-status').textContent = t(key); }
  function controls() { for (const id of ['peer-add','peer-refresh','peer-claim']) $(id).disabled = busy; renderInvitation(); }
  async function action(work) { if (busy) return; busy = true; controls(); status('peerPending'); try { await work(); } catch { status('peerFailed'); } finally { busy = false; controls(); } }
  async function ensure() { if (!device) device = (await request('device', { label: browserLabel() })).device; }
  function resetSend() {
    receipt = null;
    sendStatusKey = '';
    $('peer-send-status').textContent = '';
  }
  let links = new Map(), routes = new Map();
  function render() {
    const focused = document.activeElement?.dataset.peerId;
    const removeFocus = document.activeElement?.dataset.peerRemoveId;
    $('peer-devices').replaceChildren(); $('peer-target-options').replaceChildren();
    const currentLinks = new Map(devices.map(peer => [peer.id, peer.linkId]));
    const nextRoutes = new Map(devices.map(peer=>[peer.id,JSON.stringify([peer.transport,peer.linkId,peer.webId,peer.epoch])]));
    for (const id of selection) {
      if (!currentLinks.has(id) || nextRoutes.get(id) !== routes.get(id)) {
        selection.delete(id);
        resetSend();
      }
    }
    links = currentLinks; routes = nextRoutes;
    pruneInbox();
    if (!devices.length) { const empty = document.createElement('li'); empty.textContent = t('peerEmpty'); $('peer-devices').append(empty); }
    for (const peer of devices) {
      const item = document.createElement('li'), name = document.createElement('span'); name.textContent = deviceName(peer);
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'quiet-button'; remove.textContent = t('peerRemove'); remove.setAttribute('aria-label',`${deviceName(peer)}: ${t('peerRemove')}`); remove.disabled = busy || sendBusy;remove.dataset.peerRemoveId=peer.id;
      remove.addEventListener('click', () => {
        if (peer.transport === 'legacy') {
          if (currentLegacy(peer)) void revokePair().then(() => {
            if (!currentLegacy(peer)) { devices=devices.filter(item=>item!==peer); render(); }
          });
          return;
        }
        if (confirm(t('peerRemoveConfirm'))) void action(async () => {
        await request('revoke',{targetId:peer.id,linkId:peer.linkId});
        generation++;
        if (selection.delete(peer.id)) resetSend();
        devices = devices.filter(item => item.id !== peer.id);
        render();
        await refreshDevices();
        status('peerRemoved');
      }); });
      item.append(name,remove); $('peer-devices').append(item);
      const label = document.createElement('label'), input = document.createElement('input'); input.type='checkbox'; input.checked=selection.has(peer.id); input.disabled=sendBusy; input.dataset.peerId=peer.id;
      input.addEventListener('change',()=>{if(input.checked)selection.add(peer.id);else selection.delete(peer.id);resetSend();refreshSend();});
      label.append(input,document.createTextNode(deviceName(peer)));$('peer-target-options').append(label);
    }
    if(focused) $('peer-target-options').querySelector(`[data-peer-id="${CSS.escape(focused)}"]`)?.focus();
    if(removeFocus) $('peer-devices').querySelector(`[data-peer-remove-id="${CSS.escape(removeFocus)}"]`)?.focus();
    refreshSend();
  }
  function currentLegacy(peer) {
    const pair = activePair?.();
    return pair && pair.code === peer.linkId && pair.receiverId === peer.webId && pair.epoch === peer.epoch;
  }
  async function legacyTargets() {
    const pair = activePair?.();
    if (!pair) return [];
    const response = await fetch(`/api/v1/pairs/${pair.code}/peer-target`, {credentials:'same-origin',cache:'no-store'});
    if ([401,409].includes(response.status)) return [];
    if (!response.ok) throw Error('offline');
    const {webId,target} = await response.json();
    const peer = {...target,webId,epoch:pair.epoch};
    if (target?.transport !== 'legacy' || target.kind !== 'mobile' || !currentLegacy(peer)) return [];
    return [peer];
  }
  function recipients(legacy, direct) {
    // A phone can already be linked to both browser identities. Offer it once.
    const directIds=new Set(direct.map(peer=>peer.id));
    return [...legacy.filter(peer=>currentLegacy(peer) && !directIds.has(peer.id)),...direct];
  }
  async function refreshDevices() {
    const current=generation;
    const legacy=await legacyTargets();
    if (current!==generation) return;
    if (!device && !legacy.length) await ensure();
    const data=device ? await request('devices') : {devices:[]};
    if (current!==generation) return;
    devices=recipients(legacy,data.devices);
    render();
  }
  function refreshSend() {
    const values = results(), signature = JSON.stringify(values);
    if (signature !== resultSignature) {
      resultSignature = signature;
      $('peer-result').replaceChildren();
      values.forEach((value, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = value.slice(0, 100);
        $('peer-result').append(option);
      });
      resetSend();
    }
    $('peer-result').disabled = sendBusy;
    $('peer-send').disabled = sendBusy || !values.length || !selection.size;
  }
  function renderInvitation() {
    $('peer-confirmation').hidden=!invitation;
    if(!invitation)return;
    $('peer-code').textContent=invitation.code;
    $('peer-phrase').textContent=invitation.phrase;
    $('peer-counterparty').textContent=[deviceName(invitation.owner),invitation.claimant ? deviceName(invitation.claimant) : null].filter(Boolean).join(' ↔ ');
    const mine=device?.id===invitation.owner.id;
    $('peer-confirm').hidden=!invitation.claimant || invitation.status!=='pending';
    $('peer-confirm').disabled=busy || (mine ? invitation.ownerConfirmed : invitation.claimantConfirmed);
  }
  async function poll() {
    pruneInbox();
    if(pollBusy || document.hidden)return;
    pollBusy=true; const current=generation;
    try {
      const legacy=await legacyTargets();
      if (current!==generation) return;
      if (!device) {
        const info = await request('device').catch(error=>{
          if (error.status!==401) throw error;
          return null;
        });
        if (current !== generation) return;
        if (!info) {
          const next=legacy.filter(currentLegacy);
          if (JSON.stringify(devices)!==JSON.stringify(next)) { devices=next; render(); }
          return;
        }
        device = info.device;
      }
      if(!busy && invitation?.status==='pending') {
        const pending = invitation;
        const next = await request(`invitations/${pending.code}`);
        if (current !== generation || pending !== invitation || busy) return;
        invitation = next;
        renderInvitation();
        if(invitation.status==='paired'){status('peerPaired');await refreshDevices();}
        if(invitation.status==='expired')status('peerFailed');
      }
      const linked=await request('devices');if(current!==generation)return;
      linked.devices=recipients(legacy,linked.devices);
      if (linked.devices.some(peer => links.get(peer.id) !== peer.linkId)
        || JSON.stringify(devices) !== JSON.stringify(linked.devices)) {
        devices = linked.devices;
        render();
      }
      const data=await request('events');if(current!==generation)return;
      $('peer-inbox-panel').hidden=false;if(inboxStatusKey==='peerOffline')inboxStatusKey='';
      for(const event of data.events) {
        if (current !== generation) return;
        if (!Number.isFinite(event.expiresAt) || event.expiresAt <= Date.now() || !links.has(event.senderId)
          || links.get(event.senderId) !== event.linkId) continue;
        if(!seen.has(event.id)) {
          const node=$('event-template').content.cloneNode(true);node.querySelector('.event').dataset.peerEvent=event.id;
          node.querySelector('.event-value').textContent=event.data;node.querySelector('.event-host').textContent=event.host || event.senderLabel;
          node.querySelector('.event-kind').textContent=deviceName({label:event.senderLabel,id:event.senderId});
          const copy=node.querySelector('.copy-event');copy.textContent=t('copy');copy.dataset.i18n='copy';copy.addEventListener('click',async()=>{if(copy.disabled)return;copy.disabled=true;copy.dataset.i18n='scanCopyPending';copy.textContent=t('scanCopyPending');inboxStatusKey='scanCopyPending';$('peer-inbox-status').textContent=t(inboxStatusKey);try{await navigator.clipboard.writeText(event.data);copy.dataset.i18n='copied';copy.textContent=t('copied');inboxStatusKey='copied';$('peer-inbox-status').textContent=t(inboxStatusKey);}catch{inboxStatusKey='scanCopyFailed';$('peer-inbox-status').textContent=t(inboxStatusKey);}finally{copy.disabled=false;}});
          const open=node.querySelector('.open-event');open.textContent=t('open');open.dataset.i18n='open';if(event.openUrl)open.addEventListener('click',()=>window.open(event.openUrl,'_blank','noopener,noreferrer'));else open.remove();
          seen.set(event.id, { expiresAt: event.expiresAt, senderId: event.senderId, linkId: event.linkId, node: node.querySelector('.event') });
          $('peer-event-list').prepend(node);
          if('Notification' in window && Notification.permission==='granted') { try {new Notification('QR Scan',{body:t('peerForegroundNotification'),tag:`qr-scan-handoff:${event.id}`,renotify:false});}catch{} }
        }
        await request('ack',{eventId:event.id});
      }
      if(!inboxStatusKey)$('peer-inbox-status').textContent=$('peer-event-list').children.length?'':t('peerInboxEmpty');
    }catch(error){if(current!==generation)return;inboxStatusKey='peerOffline';$('peer-inbox-status').textContent=t(inboxStatusKey);if(error.status===401){generation++;device=null;devices=[];selection.clear();resetSend();seen.clear();$('peer-event-list').replaceChildren();render();}}
    finally{pollBusy=false;}
  }
  $('peer-add').addEventListener('click',()=>void action(async()=>{await ensure();invitation=await request('invitations',{});renderInvitation();status('peerWaiting');}));
  $('peer-refresh').addEventListener('click',()=>void action(async()=>{await refreshDevices();status(devices.length?'peerRefreshed':'peerEmpty');}));
  $('peer-claim-form').addEventListener('submit',(event)=>{event.preventDefault();void action(async()=>{await ensure();const code=$('peer-code-input').value.toUpperCase().replace(/[^A-Z0-9]/g,'');invitation=await request(`invitations/${code}/claim`,{});renderInvitation();status('peerWaiting');});});
  $('peer-confirm').addEventListener('click',()=>void action(async()=>{if(!invitation)return;invitation=await request(`invitations/${invitation.code}/confirm`,{});renderInvitation();if(invitation.status==='paired')await refreshDevices();status(invitation.status==='paired'?'peerPaired':'peerWaiting');}));
  $('peer-result').addEventListener('change',()=>{resetSend();});
  $('peer-send').addEventListener('click',async()=>{
    if(sendBusy)return;const data=results()[Number($('peer-result').value) || 0];if(!data || !selection.size){sendStatusKey='peerNeedTarget';$('peer-send-status').textContent=t(sendStatusKey);return;}
    const targets=[...selection].sort();if(!receipt || receipt.data!==data || receipt.targets.join()!==targets.join()) receipt={data,targets,requestId:crypto.randomUUID()};
    const attempt = receipt;
    sendBusy = true;
    sendStatusKey = 'peerPending';
    $('peer-send-status').textContent = t(sendStatusKey);
    render();
    try {
      const chosen = targets.map(id => devices.find(peer=>peer.id===id));
      if (chosen.some(peer=>!peer || (peer.transport==='legacy' && !currentLegacy(peer)))) throw Error('changed');
      const modern = chosen.filter(peer=>peer.transport!=='legacy');
      const batches = chosen.filter(peer=>peer.transport==='legacy').map(async peer=>{
        const result=await fetch(`/api/v1/pairs/${peer.linkId}/peer-handoffs`, {
          method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},
          body:JSON.stringify({data,requestId:attempt.requestId,webId:peer.webId,targetId:peer.id}),
        });
        if (!result.ok || !currentLegacy(peer)) throw Error('legacy');
        return result.json();
      });
      if (modern.length) batches.push(request('handoffs', { data, requestId: attempt.requestId,
        targetIds: modern.map(peer=>peer.id),linkIds:modern.map(peer=>peer.linkId) }));
      const responses=await Promise.allSettled(batches);
      const response={deliveries:responses.flatMap(batch=>batch.status==='fulfilled' && Array.isArray(batch.value?.deliveries) ? batch.value.deliveries : [])};
      if (responses.some(batch=>batch.status==='rejected')) throw Error('incomplete');
      const remaining = new Set(targets);
      const complete = Array.isArray(response?.deliveries)
        && response.deliveries.every(item => item?.status === 'accepted' && remaining.delete(item.targetId))
        && remaining.size === 0;
      if (receipt === attempt) sendStatusKey = complete ? 'peerSent' : 'peerPartial';
    } catch {
      if (receipt === attempt) sendStatusKey = 'peerPartial';
    } finally {
      sendBusy = false;
      if (receipt === attempt) $('peer-send-status').textContent = t(sendStatusKey);
      render();
    }
  });
  function notificationStatus(key){notificationStatusKey=key;$('peer-notification-status').textContent=t(key);}
  $('peer-notifications').addEventListener('click',async()=>{
    if(notificationBusy)return;notificationBusy=true;$('peer-notifications').disabled=true;notificationStatus('peerPending');
    try{
      await ensure();if(!('Notification'in window) || !('serviceWorker'in navigator)){notificationStatus('peerNotificationUnsupported');return;}
      const permission=await Notification.requestPermission();if(permission!=='granted'){notificationStatus('peerNotificationDenied');return;}
      const keyResponse=await fetch('/api/v1/vapid-public-key');if(!keyResponse.ok){notificationStatus('peerNotificationUnavailable');return;}const {publicKey}=await keyResponse.json();
      const registration=await navigator.serviceWorker.register('/service-worker.js');await navigator.serviceWorker.ready;
      const raw=atob(publicKey.replaceAll('-','+').replaceAll('_','/'));const applicationServerKey=Uint8Array.from(raw,c=>c.charCodeAt(0));
      const subscription=await registration.pushManager.getSubscription() || await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey});
      await request('push-subscriptions',{subscription:subscription.toJSON()});notificationStatus('peerNotifications');
    }catch(error){notificationStatus(error.message==='subscription_in_use'?'peerNotificationInUse':'peerNotificationFailed');}finally{notificationBusy=false;$('peer-notifications').disabled=false;}
  });
  timer=setInterval(()=>void poll(),2000);void poll();
  window.addEventListener('pagehide',()=>{clearInterval(timer);generation++;device=null;});
  window.addEventListener('pageshow',()=>{clearInterval(timer);timer=setInterval(()=>void poll(),2000);void poll();});
  return {refreshSend,refreshCopy(){render();renderInvitation();if(statusKey)status(statusKey);if(notificationStatusKey)notificationStatus(notificationStatusKey);if(sendStatusKey)$('peer-send-status').textContent=t(sendStatusKey);if(inboxStatusKey)$('peer-inbox-status').textContent=t(inboxStatusKey);}};
}
