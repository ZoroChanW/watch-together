// Two ways to reach the other people in a room, with the same small interface:
//   relay  - a WebSocket relay (Cloudflare Worker): many people, works through most networks
//   direct - WebRTC through PeerJS: two people, no server of ours
// handlers: onOpen({id, host, people}), onJoin({id, host}), onLeave({id, host}),
//           onMessage(from, msg), onRefused(reason), onClose()
import { Peer } from 'peerjs';

export const RELAY_URL = 'wss://watch-together-relay.papzoro14-f70.workers.dev';
const PREFIX = 'wtsync-';

export const newId = () => {
  const a = new Uint8Array(9); crypto.getRandomValues(a);
  return [...a].map(x => (x % 36).toString(36)).join('');
};

export function connectRelay(code, create, h, url = RELAY_URL) {
  const id = newId();
  let ws, closed = false, opened = false, tries = 0, timer;
  const open = () => {
    ws = new WebSocket(`${url}/room/${code}?id=${id}${create ? '&create=1' : ''}`);
    const mine = ws;
    // a connection that neither opens nor fails (blocked network) must not hang forever
    const giveUp = setTimeout(() => { if (mine === ws && mine.readyState !== 1) mine.close(); }, 10000);
    mine.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.sys === 'welcome') { tries = 0; if (!opened) { opened = true; h.onOpen({ id, host: m.host, people: m.people }); } else h.onReopen?.({ people: m.people }); }
      else if (m.sys === 'joined') h.onJoin({ id: m.id, host: m.host });
      else if (m.sys === 'left') h.onLeave({ id: m.id, host: m.host });
      else if (m.sys === 'refused') mine.refused = m.reason;
      else if (!m.sys && m.from) h.onMessage(m.from, m);
    };
    mine.onclose = () => {
      clearTimeout(giveUp);
      if (closed || mine !== ws) return;
      // refused while joining for the first time: tell the user why
      if (!opened) return h.onRefused(mine.refused || 'unreachable');
      // lost a working connection (sleep, network change): try to come back with the same id
      h.onPause?.();
      if (++tries > 8) { closed = true; return h.onClose(); }
      timer = setTimeout(open, Math.min(1000 * tries, 5000));
    };
    mine.onerror = () => {};
  };
  open();
  return {
    kind: 'relay', id,
    send(msg, to) { if (ws?.readyState === 1) ws.send(JSON.stringify(to ? { ...msg, to } : msg)); },
    close() { closed = true; clearTimeout(timer); try { ws.close(); } catch {} },
  };
}

export function connectDirect(code, create, h, options = {}) {
  const peer = new Peer(create ? PREFIX + code : undefined, options);
  let conn = null, closed = false;
  const HOST = 'host', GUEST = 'guest';
  const wire = (c, remoteId) => {
    conn = c;
    const ready = () => h.onJoin({ id: remoteId, host: remoteId === HOST });
    c.on('open', ready);
    c.on('data', m => { if (m?.type === 'bye') return c.close(); h.onMessage(remoteId, { ...m, from: remoteId }); });
    c.on('close', () => { if (conn === c) { conn = null; h.onLeave({ id: remoteId, host: remoteId === HOST }); } });
  };
  peer.on('open', () => {
    if (create) h.onOpen({ id: HOST, host: true, people: [{ id: HOST, host: true }] });
    else {
      const c = peer.connect(PREFIX + code, { reliable: true });
      let first = true;
      c.on('open', () => { if (first) { first = false; h.onOpen({ id: GUEST, host: false, people: [{ id: GUEST, host: false }, { id: HOST, host: true }] }); } });
      wire(c, HOST);
    }
  });
  peer.on('connection', c => {
    if (conn?.open) return c.on('open', () => c.close());
    wire(c, GUEST);
  });
  peer.on('disconnected', () => { if (!peer.destroyed) setTimeout(() => !peer.destroyed && peer.reconnect(), 2000); });
  peer.on('error', e => {
    if (closed) return;
    if (!conn?.open) { closed = true; peer.destroy(); h.onRefused(e.type === 'peer-unavailable' ? 'no-room' : e.type); }
  });
  return {
    kind: 'direct', id: create ? HOST : GUEST,
    send(msg) { if (conn?.open) conn.send(msg); },
    close() { closed = true; try { conn?.send({ type: 'bye' }); } catch {} peer.destroy(); },
  };
}
