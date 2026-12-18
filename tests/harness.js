// テスト共通の道具：ローカルのWebサーバーとPeerJSの仲介サーバー、ブラウザ起動、乱数の固定、遊ばせる手順。
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { ExpressPeerServer } = require('peer');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const MOCK = fs.readFileSync(path.join(__dirname, 'mock-room.js'), 'utf8');
const PEERJS = require.resolve('peerjs/dist/peerjs.min.js');

// リポジトリ直下と peerjs.min.js を配るサーバー、PeerJS の仲介サーバーを 127.0.0.1 の空きポートで立てる
async function startServers() {
  const app = express();
  app.get('/peerjs.min.js', (req, res) => res.sendFile(PEERJS));
  app.use(express.static(ROOT));
  const web = http.createServer(app);
  await new Promise(ok => web.listen(0, '127.0.0.1', ok));
  const papp = express(), relay = http.createServer(papp);
  papp.use('/relay', ExpressPeerServer(relay, { path: '/' }));
  await new Promise(ok => relay.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${web.address().port}`;
  return {
    url: base + '/index.html',
    peerSrc: base + '/peerjs.min.js',
    peerOpts: { host: '127.0.0.1', port: relay.address().port, path: '/relay', secure: false },
    close: () => { for (const s of [web, relay]) s.closeAllConnections && s.closeAllConnections(); return Promise.all([new Promise(ok => web.close(() => ok())), new Promise(ok => relay.close(() => ok()))]); }
  };
}

// この環境のように別の場所にブラウザがあるときは PW_CHROMIUM でパスを渡す
const launch = () => chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined });

// 乱数を種から作る（失敗したとき同じ種で再現できるように）
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const SEED_SCRIPT = seed => `(() => { let a = ${seed >>> 0}; Math.random = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();`;

// ページを開く。opts: seed, store（保存を使う）, mock（代役の room）, peer（PeerJS）, fast（CPU を待たない）, both（両方CPU）, size
async function openPage(ctx, srv, opts = {}) {
  const pg = await ctx.newPage({ viewport: opts.size || { width: 1200, height: 900 } });
  pg.errors = [];
  pg.on('pageerror', e => pg.errors.push(e.message));
  if (opts.seed !== undefined) await pg.addInitScript(SEED_SCRIPT(opts.seed));
  await pg.addInitScript(o => {
    if (!o.store) window.__bdNoStore = 1;
    if (o.fast) window.__bdFast = 1;
    if (o.peerSrc) { window.__bdPeerSrc = o.peerSrc; window.__bdPeerOpts = o.peerOpts; }
  }, { store: !!opts.store, fast: !!opts.fast, peerSrc: opts.peer ? srv.peerSrc : '', peerOpts: srv.peerOpts });
  if (opts.mock) await pg.addInitScript(MOCK);
  if (opts.both) await pg.addInitScript(() => { window.__bdBoth = 1; });
  await pg.goto(opts.path ? srv.url.replace('index.html', opts.path) : srv.url);
  return pg;
}

const state = pg => pg.evaluate(() => JSON.parse(JSON.stringify(window.__bd.state())));
const atResult = async pg => !!(await pg.$('h2.px >> text=答え合わせ'));

// 人のような動き：たいていは探索し、ときどき横移動や向き替え、まれに地図から移動
async function pickButtons(pg, r) {
  const x = r();
  const sel = x < .08 ? '.board button.trip' : x < .25 ? '.ctl button:not([disabled])' : '.board button.adj, .ctl [data-step=F]:not([disabled])';
  let l = await pg.$$(sel);
  if (!l.length) l = await pg.$$('.board button.adj, .ctl button:not([disabled])');
  return l;
}
async function clickSafe(el) { try { await el.click({ timeout: 2000 }); return true; } catch (e) { return false; } }
// 同じブラウザ文脈の複数タブでは、裏のタブはアニメーションの更新が止まり、クリックが待たされる。操作する前に表に出す
let front = null;
async function toFront(pg) { if (front !== pg) { await pg.bringToFront(); front = pg; } }

// 結果画面まで遊ばせる。pages を順に見て、操作できる画面があれば1手進める
// 上限は「止まってしまった」ことを見つけるためのもの。長いゲームでも余裕があるよう大きめにしてある
async function playToResult(pages, r, { maxActions = 8000, maxMs = 480000, stallMs = 20000 } = {}) {
  const t0 = Date.now();
  let acts = 0, lastOk = Date.now();
  while (acts < maxActions && Date.now() - t0 < maxMs) {
    let all = true;
    for (const pg of pages) if (!(await atResult(pg))) all = false;
    if (all) return { done: true, acts };
    if (Date.now() - lastOk > stallMs) {
      // どの画面でも操作できないまま時間が過ぎた：各画面の状態を添えて知らせる
      const dump = [];
      for (const pg of pages) dump.push(await pg.evaluate(() => { const S = window.__bd.state(); return { scr: S.scr, cur: S.cur, me: S.net && S.net.me, modal: S.modal && S.modal.k, done: S.exp.map(e => e.done), err: S.net && S.net.err, buttons: document.querySelectorAll('.ctl button:not([disabled]), .board button.adj, .modal button:not([disabled])').length }; }).catch(e => 'read failed: ' + e.message));
      return { done: false, acts, stalled: JSON.stringify(dump) };
    }
    let moved = false;
    for (const pg of pages) {
      const m = await pg.$('.modal button.main:not([disabled])');
      if (m) { await toFront(pg); if (await clickSafe(m)) { moved = true; acts++; lastOk = Date.now(); } break; }
      const l = await pickButtons(pg, r);
      if (l.length) { await toFront(pg); if (await clickSafe(l[Math.floor(r() * l.length)])) { moved = true; acts++; lastOk = Date.now(); } break; }
    }
    if (!moved) await pages[0].waitForTimeout(40);
  }
  return { done: false, acts };
}

// 1台対戦またはCPU対戦の準備（タイトル → 迷宮2つをおまかせで作る → 探索開始）
async function setupLocal(pg, { vs = 'human', lv = '3', mode = 'cont' } = {}) {
  await pg.selectOption('#vs', vs); await pg.selectOption('#lv', lv); await pg.selectOption('#mode', mode);
  await pg.click('[data-act=go]');
  await pg.click('[data-act=auto]'); await pg.click('[data-act=done]'); await pg.click('[data-act=handgo]');
  if (vs === 'human') { await pg.click('[data-act=auto]'); await pg.click('[data-act=done]'); await pg.click('[data-act=handgo]'); }
  await pg.waitForSelector('.ctl', { timeout: 15000 });
}

// 2台対戦の準備。A が部屋を作り、B が番号（または招待リンク）で入る
async function setupOnline(A, B, { lv = '3', mode = 'cont', invite = false } = {}) {
  await A.fill('#n0', 'ねずみ'); await A.selectOption('#vs', 'online'); await A.selectOption('#lv', lv); await A.selectOption('#mode', mode);
  await A.click('[data-act=go]'); await A.click('[data-act=host]');
  await A.waitForFunction(() => /部屋番号 \d{4}/.test(document.querySelector('h1')?.textContent || ''), null, { timeout: 20000 });
  const code = (await A.$eval('h1', e => e.textContent)).replace(/\D/g, '');
  if (invite) {
    await B.goto(B.url().split('?')[0] + '?room=' + code);
    await B.fill('#n0', 'ミケ'); await B.click('[data-act=goInvite]');
  } else {
    await B.fill('#n0', 'ミケ'); await B.selectOption('#vs', 'online'); await B.click('[data-act=go]');
    await B.fill('#code', code); await B.click('[data-act=joinRoom]');
  }
  for (const pg of [A, B]) { await toFront(pg); await pg.waitForSelector('[data-act=auto]', { timeout: 20000 }); await pg.click('[data-act=auto]'); await pg.click('[data-act=done]'); }
  await A.waitForSelector('.ctl', { timeout: 20000 }); await B.waitForSelector('.ctl', { timeout: 20000 });
  return code;
}

module.exports = { toFront, ROOT, startServers, launch, rng, openPage, state, atResult, playToResult, setupLocal, setupOnline, clickSafe };
