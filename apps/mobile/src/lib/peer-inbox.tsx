import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { loadMobileIdentity } from './handoff';
import { peerDevices, peerEvents, peerRequest, type PeerEvent } from './peers';

const InboxContext = createContext<PeerEvent[]>([]);

export function PeerInboxProvider({ children }: { children: ReactNode }) {
  const [events, setEvents] = useState<PeerEvent[]>([]);
  useEffect(() => {
    let active = true, busy = false, owner: string | undefined;
    const seen = new Map<string, number>();
    const reset = () => {
      seen.clear();
      setEvents([]);
    };
    const poll = async () => {
      if (!active) return;
      // Remove expired content even during an outage or a pending request.
      const now = Date.now();
      for (const [id, expiry] of seen) if (expiry <= now) seen.delete(id);
      setEvents(current => current.some(item => item.expiresAt <= now)
        ? current.filter(item => item.expiresAt > now) : current);
      if (busy || AppState.currentState !== 'active') return;
      busy = true;
      try {
        const identity = await loadMobileIdentity();
        if (!active) return;
        if (!identity || owner !== identity.receiverId) reset();
        owner = identity?.receiverId;
        if (!identity) return;
        const linked = await peerDevices();
        if (!active) return;
        const eligible = (event: PeerEvent) => event.expiresAt > Date.now()
          && linked.some(device => device.id === event.senderId && device.linkId === event.linkId);
        setEvents(current => current.filter(eligible));
        const incoming = await peerEvents();
        if (!active || (await loadMobileIdentity())?.receiverId !== owner) {
          if (active) reset();
          return;
        }
        for (const event of incoming) {
          if (!active || AppState.currentState !== 'active') return;
          if (!eligible(event)) continue;
          if (!seen.has(event.id)) {
            seen.set(event.id, event.expiresAt);
            setEvents(current => [event, ...current].slice(0, 100));
          }
          await peerRequest('ack', {eventId: event.id}, identity);
        }
      } catch (error) {
        if (active && error instanceof Error && 'code' in error && error.code === 'unauthorized') reset();
      } finally { busy = false; }
    };
    const timer = setInterval(() => void poll(), 2000);
    const lifecycle = AppState.addEventListener('change', state => { if (state === 'active') void poll(); });
    void poll();
    return () => { active = false; clearInterval(timer); lifecycle.remove(); };
  }, []);
  return <InboxContext.Provider value={events}>{children}</InboxContext.Provider>;
}

export function usePeerInbox() { return useContext(InboxContext); }
