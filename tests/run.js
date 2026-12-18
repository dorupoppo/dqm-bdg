// 使い方： npm test                        … 通常のテスト（7分ほど）
//         npm run bench                   … CPU同士の対戦の平均値を出すだけ（合否なし）
//         npm test -- seed=12345          … 失敗したときに表示された種で再現する
//         npm test -- only=hotseat,cpu    … 名前を指定して実行
//         npm run bench -- games=10       … bench の試合数
//         （環境変数 SEED / ONLY / GAMES / PW_CHROMIUM でも指定できる）
const H = require('./harness');
const ARG = Object.fromEntries(process.argv.slice(2).filter(a => a.includes('=')).map(a => [a.split('=')[0].toLowerCase(), a.slice(a.indexOf('=') + 1)]));
const opt = k => ARG[k] ?? process.env[k.toUpperCase()];
if (ARG.chromium) process.env.PW_CHROMIUM = ARG.chromium;

const TESTS = {
  // 1台を交代で使う対戦が最後まで終わる
  async hotseat(t) {
    const ctx = await t.browser.newContext();
    const pg = await H.openPage(ctx, t.srv, { seed: t.seed });
    await H.setupLocal(pg, { vs: 'human', lv: '3', mode: 'cont' });
    const r = await H.playToResult([pg], H.rng(t.seed));
    if (r.stalled) t.ok(false, '操作できないまま止まった: ' + r.stalled);
    t.ok(r.done, `結果画面まで進む（${r.acts}手）`);
    t.noErrors(pg);
    await ctx.close();
  },

  // CPU同士で最後まで終わる（打ち切りは約20試合に1回あるので、ここでは終わることだけ見る）
  async cpu(t) {
    const ctx = await t.browser.newContext();
    const pg = await H.openPage(ctx, t.srv, { seed: t.seed, fast: true });
    await pg.selectOption('#vs', 'cpu'); await pg.selectOption('#lv', '3');
    await pg.click('[data-act=go]'); await pg.click('[data-act=auto]'); await pg.click('[data-act=done]');
    await pg.evaluate(() => { window.__bdBoth = 1; });
    await pg.click('[data-act=handgo]');
    const done = await pg.waitForSelector('h2.px >> text=答え合わせ', { timeout: 120000 }).then(() => true, () => false);
    t.ok(done, 'CPU同士の対戦が結果画面まで進む');
    t.noErrors(pg);
    await ctx.close();
  },

  // 2台対戦（代役の room・1マスずつ交代）：最後の状態が一致し、presence が4KiBを超えない
  async onlineMock(t) {
    const ctx = await t.browser.newContext();
    const A = await H.openPage(ctx, t.srv, { seed: t.seed, mock: true });
    const B = await H.openPage(ctx, t.srv, { seed: t.seed + 1, mock: true });
    await H.setupOnline(A, B, { mode: 'step' });   // PeerJS 側は「続けて進む」。両方の手番ルールを毎回どちらかで通す
    const r = await H.playToResult([A, B], H.rng(t.seed));
    if (r.stalled) t.ok(false, '操作できないまま止まった: ' + r.stalled);
    t.ok(r.done, `2台とも結果画面まで進む（${r.acts}手）`);
    await t.sameState(A, B);
    for (const pg of [A, B]) {
      const m = await pg.evaluate(() => window.__mockStats);
      t.ok(m.rejected === 0, `presence が上限を超えない（最大 ${m.maxBytes} バイト）`);
      t.noErrors(pg);
    }
    await ctx.close();
  },

  // 2台対戦（PeerJS）：招待リンクで入り、途中で招待された側が開き直しても続きからつながる
  async onlinePeer(t) {
    const ca = await t.browser.newContext(), cb = await t.browser.newContext();
    const A = await H.openPage(ca, t.srv, { seed: t.seed, peer: true, store: true });
    const B = await H.openPage(cb, t.srv, { seed: t.seed + 1, peer: true, store: true });
    await H.setupOnline(A, B, { invite: true });
    const r1 = await H.playToResult([A, B], H.rng(t.seed), { maxActions: 40 });
    await B.reload(); await B.waitForSelector('.ctl, h2.px', { timeout: 20000 });
    const r2 = await H.playToResult([A, B], H.rng(t.seed + 7));
    if (r2.stalled) t.ok(false, '操作できないまま止まった: ' + r2.stalled);
    t.ok(r2.done, `開き直したあとも結果画面まで進む（${r1.acts + r2.acts}手）`);
    await t.sameState(A, B);
    t.noErrors(A); t.noErrors(B);
    await ca.close(); await cb.close();
  },

  // 「1マスずつ交代」で地図の遠くのマスを選ぶと、1歩だけ進んで手番が移り、相手は動かない
  async stepTravel(t) {
    const ctx = await t.browser.newContext();
    const pg = await H.openPage(ctx, t.srv, { seed: t.seed });
    await H.setupLocal(pg, { vs: 'human', lv: '1', mode: 'step' });
    const r = H.rng(t.seed);
    let found = false;
    for (let i = 0; i < 600 && !found; i++) {
      const s = await H.state(pg);
      if (s.scr !== 'play') break;
      const m = await pg.$('.modal button.main:not([disabled])'); if (m) { await H.clickSafe(m); continue; }
      if (s.cur === 0 && (await pg.$$('.board button.trip')).length) { found = true; break; }
      const a = await pg.$$('.board button.adj'); if (a.length) await H.clickSafe(a[Math.floor(r() * a.length)]);
    }
    t.ok(found, '地図から移動できるマスが出てくる');
    if (found) {
      const b = await H.state(pg), trips = await pg.$$('.board button.trip');
      await trips[trips.length - 1].click();
      const a = await H.state(pg);
      t.ok(a.exp[0].path.length - b.exp[0].path.length === 1, '遠くのマスを選んでも1歩だけ進む');
      t.ok(b.cur === 0 && a.cur === 1, '1歩進んだら相手の番になる');
      t.ok(JSON.stringify(a.exp[1].path) === JSON.stringify(b.exp[1].path) && a.exp[1].i === b.exp[1].i, '相手の駒は動かない');
    }
    t.noErrors(pg);
    await ctx.close();
  },

  // 横・後ろへの移動で向きが変わらない。「続けて進む」なら地図から複数歩を1回で歩ける
  async strafeAndTrip(t) {
    const ctx = await t.browser.newContext();
    const pg = await H.openPage(ctx, t.srv, { seed: t.seed });
    await H.setupLocal(pg, { vs: 'human', lv: '1', mode: 'cont' });
    const r = H.rng(t.seed);
    let strafe = null, trip = null;
    for (let i = 0; i < 400 && (strafe === null || trip === null); i++) {
      const m = await pg.$('.modal button.main:not([disabled])'); if (m) { await H.clickSafe(m); continue; }
      const s = await H.state(pg); if (s.scr !== 'play') break;
      const p = s.cur, e = s.exp[p];
      const side = await pg.$('.ctl [data-step=L]:not([disabled]), .ctl [data-step=R]:not([disabled])');
      if (strafe === null && side) { await side.click(); const s2 = await H.state(pg); if (s2.cur === p && s2.exp[p].i !== e.i) strafe = s2.exp[p].dir === e.dir; continue; }
      const tr = await pg.$$('.board button.trip');
      if (trip === null && tr.length) { await tr[tr.length - 1].click(); const s2 = await H.state(pg); trip = s2.exp[p].path.length - e.path.length; continue; }
      const a = await pg.$$('.board button.adj'); if (a.length) await H.clickSafe(a[Math.floor(r() * a.length)]);
    }
    t.ok(strafe === true, '横・後ろへ動いても向きが変わらない');
    t.ok(trip !== null && trip >= 1, `地図から移動できる（${trip}歩）`);
    t.noErrors(pg);
    await ctx.close();
  },

  // 一度遊んだ端末で招待リンクを開いても、前回のゲームではなく招待画面が出る
  async inviteOverSaved(t) {
    const ctx = await t.browser.newContext();
    const pg = await H.openPage(ctx, t.srv, { seed: t.seed, store: true });
    await pg.selectOption('#vs', 'cpu'); await pg.click('[data-act=go]'); await pg.click('[data-act=auto]');
    await pg.goto(t.srv.url + '?room=1234');
    t.ok(!!(await pg.waitForSelector('[data-act=goInvite]', { timeout: 10000 }).catch(() => null)), '保存済みのゲームより招待画面を優先する');
    t.noErrors(pg);
    await ctx.close();
  },

  // 相手のページが古い版なら、食い違いではなく「古い版」と案内する
  async protoMismatch(t) {
    const ctx = await t.browser.newContext();
    const A = await H.openPage(ctx, t.srv, { seed: t.seed, mock: true });
    const B = await ctx.newPage(); B.errors = []; B.on('pageerror', e => B.errors.push(e.message));
    await B.addInitScript(() => { window.__bdNoStore = 1; window.__mockOldProto = 1; });
    await B.addInitScript(require('fs').readFileSync(require('path').join(__dirname, 'mock-room.js'), 'utf8'));
    await B.goto(t.srv.url);
    await A.selectOption('#vs', 'online'); await A.click('[data-act=go]'); await A.click('[data-act=host]');
    await A.waitForFunction(() => /部屋番号 \d{4}/.test(document.querySelector('h1')?.textContent || ''));
    const code = (await A.$eval('h1', e => e.textContent)).replace(/\D/g, '');
    await B.selectOption('#vs', 'online'); await B.click('[data-act=go]'); await B.fill('#code', code); await B.click('[data-act=joinRoom]');
    const shown = await A.waitForFunction(() => (window.__bd.state().net || {}).err?.includes('古い版'), null, { timeout: 10000 }).then(() => true, () => false);
    t.ok(shown, '相手が古い版だと「古い版」の案内が出る');
    t.noErrors(A);
    await ctx.close();
  },

  // 画面の大きさごとに、移動ボタンが画面内に収まり、横にはみ出さない（iPad の横向きでボタンが見切れていたため）
  async layout(t) {
    const sizes = [[1180, 740, 'iPad 横（Safari）', true], [1133, 660, '小さめの iPad 横', true], [1366, 950, '大きい iPad 横', true], [820, 1100, 'iPad 縦', false], [390, 844, 'スマホ縦', false]];
    for (const [w, h, label, mustFit] of sizes) {
      const ctx = await t.browser.newContext({ viewport: { width: w, height: h } });
      const pg = await H.openPage(ctx, t.srv, { seed: t.seed, size: { width: w, height: h } });
      await H.setupLocal(pg, { vs: 'cpu' });
      const m = await pg.evaluate(() => ({ ctlBottom: document.querySelector('.ctl').getBoundingClientRect().bottom, sw: document.documentElement.scrollWidth,
        tallest: Math.max(...[...document.querySelectorAll('.ctl button:not(.u)')].map(b => b.getBoundingClientRect().height)) }));
      if (mustFit) t.ok(m.ctlBottom <= h, `${label} ${w}×${h}：移動ボタンが画面内に収まる（下端 ${Math.round(m.ctlBottom)}）`);
      t.ok(m.sw <= w, `${label}：横にはみ出さない`);
      t.ok(m.tallest <= 64, `${label}：ボタンの文字が折り返さない（高さ ${Math.round(m.tallest)}）`);
      t.noErrors(pg);
      await ctx.close();
    }
  },

  // 自動生成と性格づけの迷宮が、ルールチェックを通り、ニセバコが2個以内
  async generator(t) {
    const ctx = await t.browser.newContext();
    const pg = await H.openPage(ctx, t.srv, { seed: t.seed });
    const res = await pg.evaluate(() => {
      const B = window.__bd, bad = [];
      for (const lv of [1, 2, 3]) {
        B.setLv(lv);
        for (let k = 0; k < 30; k++) { const d = B.gen(); if (d.start < 0 || B.check(d).length) bad.push(`gen lv${lv}`); }
        for (const p of ['kind', 'mean', 'odd']) for (let k = 0; k < 30; k++) {
          const d = B.arrange(JSON.parse(JSON.stringify(B.gen())), p);
          if (d && (B.check(d).length || B.counts(d).nise > 2)) bad.push(`${p} lv${lv}`);
        }
      }
      return bad;
    });
    t.ok(res.length === 0, `作った迷宮がすべてルールどおり${res.length ? '（だめ：' + [...new Set(res)].join(', ') + '）' : ''}`);
    t.noErrors(pg);
    await ctx.close();
  }
};

// CPU同士の対戦の平均（合否なし）
async function bench(browser, srv, seed) {
  const games = +(opt('games') || 6);
  for (const [lv, mode] of [['3', 'cont'], ['3', 'step'], ['2', 'cont'], ['1', 'cont']]) for (const cpu of ['weak', 'normal', 'strong']) {
    const sc = [], turns = []; let to = 0;
    for (let g = 0; g < games; g++) {
      const ctx = await browser.newContext();
      const pg = await H.openPage(ctx, srv, { seed: seed + g, fast: true });
      await pg.selectOption('#vs', 'cpu'); await pg.selectOption('#cpu', cpu); await pg.selectOption('#lv', lv); await pg.selectOption('#mode', mode);
      await pg.click('[data-act=go]'); await pg.click('[data-act=auto]'); await pg.click('[data-act=done]');
      await pg.evaluate(() => { window.__bdBoth = 1; }); await pg.click('[data-act=handgo]');
      await pg.waitForSelector('h2.px >> text=答え合わせ', { timeout: 180000 }).catch(() => {});
      for (const e of (await H.state(pg)).exp) { sc.push(e.walls + e.loss + Object.keys(e.lost).length + (e.timeout ? 10 : 0)); turns.push(e.turns); if (e.timeout) to++; }
      await ctx.close();
    }
    const avg = a => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1);
    console.log(`難易度${lv} ${mode} CPU:${cpu}  平均減点 ${avg(sc)}  平均手番 ${avg(turns)}  打ち切り ${to}/${sc.length}`);
  }
}

(async () => {
  const seed = +(opt('seed') || Math.floor(Math.random() * 1e9));
  const srv = await H.startServers(), browser = await H.launch();
  console.log(`種（SEED）: ${seed}`);
  try {
    if (process.argv.includes('bench')) return await bench(browser, srv, seed);
    const names = opt('only') ? opt('only').split(',') : Object.keys(TESTS);
    let failed = 0;
    for (const name of names) {
      const fails = [], passes = [];
      const t = {
        browser, srv, seed,
        ok: (c, msg) => (c ? passes : fails).push(msg),
        noErrors: pg => { if (pg.errors.length) fails.push('ページのエラー: ' + pg.errors.join(' / ')); },
        sameState: async (A, B) => {
          const [a, b] = [await H.state(A), await H.state(B)];
          if (JSON.stringify(a.exp) !== JSON.stringify(b.exp)) fails.push('2台の状態が一致しない');
          else passes.push('2台の状態が一致');
          for (const s of [a, b]) if (s.net && s.net.err) fails.push('同期のエラー: ' + s.net.err);
        }
      };
      const t0 = Date.now();
      try { await TESTS[name](t); } catch (e) { fails.push('例外: ' + e.message.split('\n')[0]); }
      const sec = ((Date.now() - t0) / 1000).toFixed(0);
      console.log(`${fails.length ? '✗' : '✓'} ${name}（${sec}秒）`);
      for (const m of passes) console.log('    ok   ' + m);
      for (const m of fails) console.log('    だめ ' + m);
      if (fails.length) failed++;
    }
    if (failed) { console.log(`\n${failed}件失敗。同じ条件で再現するには： npm test -- seed=${seed}${opt('only') ? ' only=' + opt('only') : ''}`); process.exitCode = 1; }
    else console.log('\nすべて成功');
  } finally {
    await browser.close(); await srv.close();
    process.exit(process.exitCode || 0);
  }
})();
