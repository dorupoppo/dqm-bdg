// Claude のページの room 機能の代わり。同じブラウザの別タブ同士を BroadcastChannel でつなぐ。
// 本物と同じく、presence が 4096 バイトを超えたら受け付けない（以前、上限超えで同期が黙って止まる不具合があったため）。
// ページに addInitScript で埋め込んで使う。window.__mockOldProto を立てると、古い版のふりをして送る。
(() => {
  const LIMIT = 4096;
  const id = Math.random().toString(36).slice(2), bc = new BroadcastChannel('bd-mock-room');
  let mine = {};
  const others = {}, hs = [];
  window.__mockStats = { maxBytes: 0, rejected: 0 };
  const peers = () => [{ peer: id, isMe: true, presence: mine, updatedAt: Date.now() },
    ...Object.entries(others).map(([k, v]) => ({ peer: k, isMe: false, presence: v.p, updatedAt: v.t }))];
  const fire = () => { const ps = peers(); hs.forEach(h => h({ peers: ps })); };
  bc.onmessage = e => {
    const m = e.data;
    if (m.type === 'p') { others[m.id] = { p: m.p, t: Date.now() }; fire(); }
    if (m.type === 'hello') bc.postMessage({ type: 'p', id, p: mine });
  };
  const api = {
    join: async () => api,
    onPeers: h => { hs.push(h); setTimeout(fire, 0); return () => {}; },
    presence: async patch => {
      const next = { ...mine, ...patch };
      for (const k in patch) if (patch[k] === null) delete next[k];
      if (window.__mockOldProto && next.bd) next.bd = { ...next.bd, v: 1 };
      const bytes = new TextEncoder().encode(JSON.stringify(next)).length;
      window.__mockStats.maxBytes = Math.max(window.__mockStats.maxBytes, bytes);
      if (bytes > LIMIT) { window.__mockStats.rejected++; throw Object.assign(new Error('presence too large: ' + bytes), { code: 'invalid_argument' }); }
      mine = next;
      bc.postMessage({ type: 'p', id, p: JSON.parse(JSON.stringify(mine)) });
    },
    leave: async () => {},
    peers
  };
  bc.postMessage({ type: 'hello' });
  window.__bdMockRoom = api;
})();
