// 中継の自己試験（本物の Anthropic には送らない）。偽の Sonnet（流し受け）と、node:sqlite で作った D1 の代わりで動かす。
// 後半は本物の SDK（@anthropic-ai/sdk）に偽の通信（fetch）を当て、送る形・流し受け・CPU 時間を確かめる。
// node test.mjs  → 失敗が1つでもあれば終了コード1
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import Anthropic from '@anthropic-ai/sdk';
import { handle } from './index.js';
import {
  jstDay, parseResult, sanitize, sameSecret, cpLen, usageOf, costUSD, CALL_MAX_USD, MAX_TOKENS, RESERVE_IN, LIM,
  MODEL, FALLBACK_MODEL, FALLBACK_BETA, SCHEMA,
} from './lib.js';
import { PROMPT } from './prompt.js';

const checks = [];
const vals = {};
const ok = (name, cond, detail = '') => checks.push([name, !!cond, detail]);

// console.log を拾って、原稿・合言葉・答えが出ていないかを最後に見る
const logs = [];
const origLog = console.log;
console.log = (...a) => logs.push(a.join(' '));

function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  return {
    db,
    prepare(sql) {
      return {
        bind(...args) {
          const st = db.prepare(sql);
          return {
            first: async () => st.get(...args) ?? null,
            run: async () => st.run(...args),
          };
        },
      };
    },
  };
}
const ORIGIN = 'https://munakata-pr.github.io';
const PASS = 'test-pass-0000';
const MARK = '原稿の中身テストＸＹＺ';
const TEXT = '▽タイトル\n宗像で試験の催し\n▽本文\n　' + MARK + 'を開催する。同店は大人気という。\n▽写真キャプション\n会場の様子。\n';
const SECRET_ANSWER = '答えの中身テストＱＱＱ';
function env(extra = {}) {
  return { ALLOWED_ORIGINS: ORIGIN, DAILY_LIMIT: '10', EFFORT: 'low', PASSPHRASE: PASS, ANTHROPIC_API_KEY: 'sk-test', DB: fakeD1(), PROGRESS_MS: '20', ...extra };
}
function req(body, { method = 'POST', origin = ORIGIN, path = '/check' } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (origin) headers.Origin = origin;
  return new Request('https://x.example' + path, { method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined });
}
const USAGE = { input_tokens: 1200, output_tokens: 3000, cache_creation_input_tokens: 6000, cache_read_input_tokens: 0 };
function answer(over = {}) {
  return {
    review: '良い点は〜です。' + SECRET_ANSWER,
    edits: [{ before: 'を開催する。', after: 'を開く。', basis: '7-7 開催する', reason: '「開催する」は動詞に使わない' }],
    confirm: [{ where: '同店は大人気', what: '「同店」に対応する店名が前にあるか' }],
    titles: ['宗像　試験の催しを開く', '宗像で試験の催し', '宗像　催しの試験'],
    captions: [{ target: '会場の様子', text: '宗像市で開く試験の催しの会場。' }],
    link_keywords: ['宗像 催し', '試験 イベント'],
    ...over,
  };
}
function reply(ans, extra = {}) {
  return {
    model: MODEL,
    content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: typeof ans === 'string' ? ans : JSON.stringify(ans) }],
    stop_reason: 'end_turn',
    usage: USAGE,
    ...extra,
  };
}
// 偽の流し受け：text を数回に分けて 'text' に流し、usage を 'streamEvent' で見せ、少し待ってから終える
// opts.fail：途中で投げる（opts.failUsage があれば、投げる前に usage を見せる＝課金された）
function client(resp, seen, opts = {}) {
  return () => ({
    beta: {
      messages: {
        stream(p) {
          if (seen) seen.push(p);
          const hs = {};
          const s = {
            on(ev, cb) { (hs[ev] = hs[ev] || []).push(cb); return s; },
            async finalMessage() {
              if (opts.throwAtStart) throw opts.throwAtStart;
              if (opts.failUsage) for (const cb of hs.streamEvent || []) cb({ type: 'message_start' }, { usage: opts.failUsage });
              if (opts.failText) for (const cb of hs.text || []) cb(opts.failText, opts.failText);
              if (opts.fail) { await new Promise((r) => setTimeout(r, 30)); throw opts.fail; }
              const m = typeof resp === 'function' ? resp(p) : resp;
              for (const cb of hs.streamEvent || []) cb({ type: 'message_start' }, { usage: m.usage });
              const t = (m.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
              const parts = 4;
              for (let i = 0; i < parts; i++) {
                const d = t.slice(Math.floor((t.length * i) / parts), Math.floor((t.length * (i + 1)) / parts));
                for (const cb of hs.text || []) cb(d, t.slice(0, Math.floor((t.length * (i + 1)) / parts)));
                await new Promise((r) => setTimeout(r, opts.slow || 0));
              }
              return m;
            },
          };
          return s;
        },
      },
    },
  });
}
const row = (e) => e.DB.db.prepare('SELECT * FROM uses').get() || { n: 0, tin: 0, tcw: 0, tcr: 0, tout: 0 };
const lines = async (r) => (await r.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const last = async (r) => { const ls = await lines(r); return ls[ls.length - 1]; };

// ---- 出どころ・形 ----
{
  const e = env();
  let r = await handle(req(null, { method: 'OPTIONS' }), e, client(reply(answer())));
  ok('OPTIONS が204', r.status === 204, r.status);
  ok('OPTIONS に CORS（許した出どころ）', r.headers.get('Access-Control-Allow-Origin') === ORIGIN);
  r = await handle(req({ text: TEXT, pass: PASS }, { origin: 'https://evil.example' }), e, client(reply(answer())));
  ok('ほかの出どころは403', r.status === 403, r.status);
  ok('403にもセキュリティヘッダ付与', r.headers.get('X-Robots-Tag') === 'noindex, nofollow' && r.headers.get('X-Content-Type-Options') === 'nosniff' && r.headers.get('Referrer-Policy') === 'no-referrer');
  r = await handle(req(null, { method: 'GET' }), e, client(reply(answer())));
  ok('GET は405', r.status === 405, r.status);
  r = await handle(req({ text: TEXT, pass: PASS }, { path: '/' }), e, client(reply(answer())));
  ok('/check 以外は404', r.status === 404, r.status);
  ok('404にもセキュリティヘッダ付与', r.headers.get('X-Robots-Tag') === 'noindex, nofollow' && r.headers.get('X-Content-Type-Options') === 'nosniff' && r.headers.get('Referrer-Policy') === 'no-referrer');
  r = await handle(new Request('https://x.example/check', { method: 'POST', headers: { Origin: ORIGIN }, body: '{壊れた' }), e, client(reply(answer())));
  ok('壊れた JSON は400', r.status === 400, r.status);
  ok('呼ぶ前の失敗は JSON 1行（ページは NDJSON と同じ読み方で読める）', (await r.text()).trim().split('\n').length === 1);
  ok('ここまで1回も数えていない', row(e).n === 0, row(e).n);
}

// ---- 合言葉・設定・長さ ----
{
  const e = env();
  let r = await handle(req({ text: TEXT, pass: 'ちがう' }), e, client(reply(answer())));
  ok('合言葉が違うと401', r.status === 401 && (await last(r)).error === 'pass', r.status);
  r = await handle(req({ text: TEXT, pass: PASS }), env({ ANTHROPIC_API_KEY: '' }), client(reply(answer())));
  ok('鍵が無いと500 config', r.status === 500 && (await last(r)).error === 'config', r.status);
  r = await handle(req({ text: 'あ'.repeat(3001), pass: PASS }), e, client(reply(answer())));
  ok('3,001字は413', r.status === 413, r.status);
  r = await handle(req({ text: '🙂'.repeat(3000), pass: PASS }), e, client(reply(answer())));
  ok('絵文字3,000字（コードポイント）は通る', r.status === 200, r.status);
  await r.text();
  r = await handle(req({ text: '  \n ', pass: PASS }), e, client(reply(answer())));
  ok('空の原稿は400', r.status === 400, r.status);
}

// ---- 成功：送る形・NDJSON・ふるい・回数・トークン ----
{
  const e = env();
  const seen = [];
  const r = await handle(req({ text: TEXT, pass: PASS }), e, client(reply(answer()), seen, { slow: 15 }));
  ok('成功は200', r.status === 200, r.status);
  ok('NDJSON で返す', /application\/x-ndjson/.test(r.headers.get('Content-Type')), r.headers.get('Content-Type'));
  ok('CORS が付く', r.headers.get('Access-Control-Allow-Origin') === ORIGIN);
  ok('no-store', r.headers.get('Cache-Control') === 'no-store');
  ok('NDJSONにもセキュリティヘッダ付与', r.headers.get('X-Robots-Tag') === 'noindex, nofollow' && r.headers.get('X-Content-Type-Options') === 'nosniff' && r.headers.get('Referrer-Policy') === 'no-referrer');
  const ls = await lines(r);
  const fin = ls[ls.length - 1];
  const prog = ls.slice(0, -1);
  ok('provider と model を返す', fin.provider === 'anthropic' && fin.model === MODEL, fin.provider + '/' + fin.model);
  ok('最初の行は進み具合 {p:0}', prog.length >= 1 && prog[0].p === 0, JSON.stringify(ls[0]));
  ok('進み具合は p だけの行', prog.every((x) => Object.keys(x).join() === 'p' && typeof x.p === 'number'));
  ok('進み具合が増える（遅い答えで2行以上）', prog.length >= 2 && prog[prog.length - 1].p > 0, prog.map((x) => x.p).join(','));
  ok('最後の行が結果', fin.ok === true, JSON.stringify(fin).slice(0, 200));
  const p = seen[0];
  ok('モデルは Sonnet 5.5', p.model === 'claude-sonnet-5-5', p.model);
  ok('max_tokens は12,000', p.max_tokens === 12000, p.max_tokens);
  ok('beta は server-side-fallback-2026-07-01', Array.isArray(p.betas) && p.betas.includes('server-side-fallback-2026-07-01'), JSON.stringify(p.betas));
  ok('fallbacks は Sonnet 5 だけ', JSON.stringify(p.fallbacks) === '[{"model":"claude-sonnet-5"}]', JSON.stringify(p.fallbacks));
  ok('effort は low（vars）', p.output_config.effort === 'low', JSON.stringify(p.output_config));
  ok('構造化出力の形を付ける', p.output_config.format.type === 'json_schema' && p.output_config.format.schema === SCHEMA);
  ok('system にキャッシュ', p.system[0].cache_control && p.system[0].cache_control.type === 'ephemeral');
  ok('thinking・temperature・top_p は送らない（既定の adaptive）', !('thinking' in p) && !('temperature' in p) && !('top_p' in p));
  ok('原稿は user に入る', p.messages[0].content.indexOf(MARK) >= 0);
  ok('講評が返る', fin.review.indexOf('良い点') === 0);
  ok('対照表1件', fin.edits.length === 1 && fin.edits[0].after === 'を開く。' && fin.edits[0].basis === '7-7 開催する', JSON.stringify(fin.edits));
  ok('要確認1件', fin.confirm.length === 1 && fin.confirm[0].where === '同店は大人気');
  ok('タイトル案3つ', fin.titles.length === 3);
  ok('写真説明の最後の「。」を落とす', fin.captions.length === 1 && fin.captions[0].text === '宗像市で開く試験の催しの会場', JSON.stringify(fin.captions));
  ok('関連リンク検索キーワードが返る', Array.isArray(fin.link_keywords) && fin.link_keywords.length === 2, JSON.stringify(fin.link_keywords));
  ok('今日の残り9回', fin.left === 9, fin.left);
  ok('usage と費用を返す', fin.usage.cacheWrite === 6000 && fin.usd > 0, JSON.stringify(fin.usage) + ' ' + fin.usd);
  ok('fallback ではない', fin.fallback === false);
  const rw = row(e);
  ok('回数は1', rw.n === 1, rw.n);
  ok('トークンは実際の値（仮の積みは差し引き済み）', rw.tin === 1200 && rw.tcw === 6000 && rw.tcr === 0 && rw.tout === 3000, JSON.stringify(rw));
}

// ---- ふるい（中継） ----
{
  const e = env();
  const edits = [
    { before: 'ありえない文字列', after: 'x', basis: '', reason: '' }, // 原稿に無い
    { before: 'という。', after: '', basis: '', reason: '' }, // 丸ごと削除
    { before: 'という。', after: '　', basis: '', reason: '' }, // 空白だけ
    { before: '同店は', after: '同店は', basis: '', reason: '' }, // 同じ
    { before: '', after: 'x', basis: '', reason: '' }, // before が空
    { before: 'あ'.repeat(121), after: 'い', basis: '', reason: '' }, // 長すぎる
    { before: '大人気という', after: '人気という', basis: '7-13 広告表現', reason: 'あ'.repeat(80) }, // 残す（理由は60字で切る）
    { before: '大人気という', after: '人気という', basis: '', reason: '' }, // 重複
    { after: 'x' }, // 形が違う
  ];
  const ans = answer({
    review: 'い'.repeat(900),
    edits,
    confirm: [{ where: 'う'.repeat(50), what: '確かめる' }, { where: '', what: '' }, ...Array.from({ length: 12 }, (_, i) => ({ where: '', what: '点' + i }))],
    titles: ['案1', '案1', 'え'.repeat(60), '案2', '案3', '案4'],
    captions: [{ target: 'x', text: '説明。。' }, { target: 'y', text: '' }],
  });
  const fin = await last(await handle(req({ text: TEXT, pass: PASS }), e, client(reply(ans))));
  ok('ふるいで1件だけ残る', fin.edits.length === 1 && fin.edits[0].before === '大人気という', JSON.stringify(fin.edits));
  ok('理由は60字で切る', cpLen(fin.edits[0].reason) === 60);
  ok('dropped に理由別の件数', fin.dropped.notFound === 1 && fin.dropped.empty === 2 && fin.dropped.same === 2 && fin.dropped.bad === 2 && fin.dropped.long === 1, JSON.stringify(fin.dropped));
  ok('raw は AI が出した件数', fin.raw === edits.length, fin.raw);
  ok('講評は600字で切る', cpLen(fin.review) === LIM.review);
  ok('要確認：where は30字で切る・空の what は捨てる・最大10件', fin.confirm.length === 10 && cpLen(fin.confirm[0].where) === 30, fin.confirm.length);
  ok('タイトル案：重複と50字超を捨て、最大3つ', JSON.stringify(fin.titles) === '["案1","案2","案3"]', JSON.stringify(fin.titles));
  ok('写真説明：空は捨て、最後の「。」を全部落とす', fin.captions.length === 1 && fin.captions[0].text === '説明', JSON.stringify(fin.captions));
  const many = answer({ edits: Array.from({ length: 70 }, (_, i) => ({ before: 'を開催する。', after: 'を開く' + i + '。', basis: '', reason: '' })) });
  const fin2 = await last(await handle(req({ text: TEXT, pass: PASS }), e, client(reply(many))));
  ok('対照表は最大60件', fin2.edits.length === 60 && fin2.dropped.over === 10, fin2.edits.length);
}

// ---- 1日の上限（10回） ----
{
  const e = env();
  let lastFin;
  for (let i = 0; i < 10; i++) lastFin = await last(await handle(req({ text: TEXT, pass: PASS }), e, client(reply(answer()))));
  ok('10回目の残りは0', lastFin.ok && lastFin.left === 0, JSON.stringify(lastFin).slice(0, 80));
  const r = await handle(req({ text: TEXT, pass: PASS }), e, client(reply(answer())));
  const j = await last(r);
  ok('11回目は429 limit', r.status === 429 && j.error === 'limit' && j.left === 0, r.status);
  ok('回数は10のまま', row(e).n === 10, row(e).n);
  const e2 = env({ DAILY_LIMIT: '' });
  for (let i = 0; i < 10; i++) await (await handle(req({ text: TEXT, pass: PASS }), e2, client(reply(answer())))).text();
  ok('DAILY_LIMIT が空なら既定の10回', (await handle(req({ text: TEXT, pass: PASS }), e2, client(reply(answer())))).status === 429);
}

// ---- 月の見込み額（4ドル） ----
{
  const e = env();
  const today = jstDay();
  const m = today.slice(0, 7);
  // 今月の別の日に $3.86 分（出力 386,000トークン）を積む → 3.86 + 0.15 > 4 で止まる
  e.DB.db.prepare('INSERT INTO uses (day, n, tin, tcw, tcr, tout) VALUES (?, 5, 0, 0, 0, 386000)').run(m + '-01' === today ? m + '-02' : m + '-01');
  // 前の月の分は数えない
  e.DB.db.prepare('INSERT INTO uses (day, n, tin, tcw, tcr, tout) VALUES (?, 5, 0, 0, 0, 9000000)').run('2000-01-15');
  const seen = [];
  const r = await handle(req({ text: TEXT, pass: PASS }), e, client(reply(answer()), seen));
  const j = await last(r);
  ok('月の見込みが4ドルに届くなら呼ぶ前に429 month', r.status === 429 && j.error === 'month', r.status + ' ' + JSON.stringify(j));
  ok('止めたときは Anthropic を呼ばない', seen.length === 0);
  ok('止めたときは回数を取らない', (e.DB.db.prepare('SELECT n FROM uses WHERE day = ?').get(today) || { n: 0 }).n === 0);
  const e2 = env();
  e2.DB.db.prepare('INSERT INTO uses (day, n, tin, tcw, tcr, tout) VALUES (?, 5, 0, 0, 0, 380000)').run(m + '-01' === today ? m + '-02' : m + '-01');
  const r2 = await handle(req({ text: TEXT, pass: PASS }), e2, client(reply(answer())));
  ok('$3.80 なら通る（3.80＋0.15＜4）', r2.status === 200 && (await last(r2)).ok, r2.status);
  const e3 = env({ MONTH_LIMIT_USD: '10' });
  e3.DB.db.prepare('INSERT INTO uses (day, n, tin, tcw, tcr, tout) VALUES (?, 5, 0, 0, 0, 386000)').run(m + '-01' === today ? m + '-02' : m + '-01');
  ok('vars MONTH_LIMIT_USD で上限を変えられる', (await handle(req({ text: TEXT, pass: PASS }), e3, client(reply(answer())))).status === 200);
  ok('1回の最大の見込みは約0.15ドル', CALL_MAX_USD > 0.14 && CALL_MAX_USD < 0.16, CALL_MAX_USD);
  // 同時に2回：どちらも最初の確かめ（3.80＋0.15＜4）を通るが、積んだあとの確かめで後の1回を止める
  const e4 = env();
  e4.DB.db.prepare('INSERT INTO uses (day, n, tin, tcw, tcr, tout) VALUES (?, 5, 0, 0, 0, 380000)').run(m + '-01' === today ? m + '-02' : m + '-01');
  const seen4 = [];
  const [ra, rb] = await Promise.all([1, 2].map(() => handle(req({ text: TEXT, pass: PASS }), e4, client(reply(answer()), seen4))));
  const ja = await last(ra);
  const jb = await last(rb);
  const st = [ja.ok ? 'ok' : ja.error, jb.ok ? 'ok' : jb.error].sort().join(',');
  ok('同時の2回は、積んだあとの確かめで1回だけ通す', st === 'month,ok' && seen4.length === 1, st + ' / 呼んだ ' + seen4.length);
  const t4 = e4.DB.db.prepare('SELECT * FROM uses WHERE day = ?').get(today);
  ok('止めた1回は枠と仮の積みを返す', t4.n === 1 && t4.tout === USAGE.output_tokens && t4.tin === USAGE.input_tokens, JSON.stringify(t4));
}

// ---- 失敗 ----
{
  const e = env();
  let j = await last(await handle(req({ text: TEXT, pass: PASS }), e, client(null, null, { throwAtStart: Object.assign(new Error('overloaded'), { status: 529 }) })));
  ok('混雑（529）は busy', j.ok === false && j.error === 'busy', JSON.stringify(j));
  ok('課金前の失敗は枠を返す（残り10）', j.left === 10 && row(e).n === 0, j.left + ' ' + row(e).n);
  const rw0 = row(e);
  ok('課金前の失敗は仮の積みも戻す（トークン0）', rw0.tin === 0 && rw0.tout === 0, JSON.stringify(rw0));
  j = await last(await handle(req({ text: TEXT, pass: PASS }), e, client(null, null, { failUsage: { input_tokens: 1000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 5000 }, failText: 'あ'.repeat(500), fail: Object.assign(new Error('connection reset'), {}) })));
  ok('途中で切れたら busy', j.ok === false && j.error === 'busy', JSON.stringify(j));
  const rw = row(e);
  ok('途中で切れたら枠は返さない', rw.n === 1, rw.n);
  ok('途中で切れたら受け取った分を記録（出力は仮に積んだ最大のまま）', rw.tin === 1000 && rw.tcr === 5000 && rw.tout === 12000, JSON.stringify(rw));
  j = await last(await handle(req({ text: TEXT, pass: PASS }), env(), client(null, null, { throwAtStart: Object.assign(new Error('You have reached your specified API usage limits'), { status: 400 }) })));
  ok('支出上限の400は spend', j.error === 'spend', JSON.stringify(j));
  j = await last(await handle(req({ text: TEXT, pass: PASS }), env(), client(null, null, { throwAtStart: Object.assign(new Error('invalid x-api-key'), { status: 401 }) })));
  ok('鍵の401は config', j.error === 'config', JSON.stringify(j));
  const e4 = env();
  j = await last(await handle(req({ text: TEXT, pass: PASS }), e4, client(reply('', { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } }))));
  ok('refusal（Sonnet 5 も断った）は refusal', j.ok === false && j.error === 'refusal', JSON.stringify(j));
  ok('refusal でも使った分は記録', row(e4).tout === 3000, JSON.stringify(row(e4)));
  j = await last(await handle(req({ text: TEXT, pass: PASS }), env(), client(reply('これは JSON ではない'))));
  ok('読めない答えは upstream', j.error === 'upstream', JSON.stringify(j));
}

// ---- fallback・途中で切れた答え ----
{
  const e = env();
  const full = JSON.stringify(answer());
  const m = reply(answer(), {
    model: FALLBACK_MODEL,
    content: [
      { type: 'text', text: '{"review":"途中で断' },
      { type: 'fallback', from: { model: MODEL }, to: { model: FALLBACK_MODEL }, trigger: { type: 'refusal' } },
      { type: 'text', text: full },
    ],
    usage: { input_tokens: 10, output_tokens: 10, iterations: [
      { type: 'message', input_tokens: 1200, output_tokens: 500, cache_creation_input_tokens: 6000, cache_read_input_tokens: 0 },
      { type: 'fallback_message', input_tokens: 1200, output_tokens: 3000, cache_creation_input_tokens: 6000, cache_read_input_tokens: 0 },
    ] },
  });
  const j = await last(await handle(req({ text: TEXT, pass: PASS }), e, client(m)));
  ok('fallback：fallback ブロックの後ろの答えを読む', j.ok && j.edits.length === 1 && j.fallback === true, JSON.stringify(j).slice(0, 120));
  ok('fallback：2回分のトークンを記録（iterations の合計）', row(e).tout === 3500 && row(e).tcw === 12000, JSON.stringify(row(e)));
  const cutText = full.slice(0, full.indexOf('"confirm"') - 5);
  const j2 = await last(await handle(req({ text: TEXT, pass: PASS }), env(), client(reply(cutText, { stop_reason: 'max_tokens' }))));
  ok('max_tokens で切れても講評と閉じた直しは残る', j2.ok && j2.truncated === true && j2.review.indexOf('良い点') === 0 && j2.edits.length === 1, JSON.stringify(j2).slice(0, 160));
}

// ---- 純関数 ----
{
  ok('jstDay：UTC 15:00 は翌日', jstDay(Date.UTC(2026, 10, 11, 15, 0)) === '2026-11-12');
  ok('sameSecret 一致', await sameSecret('abc', 'abc'));
  ok('sameSecret 不一致', !(await sameSecret('abc', 'abd')));
  ok('sameSecret 空の正解は常に不一致', !(await sameSecret('', '')));
  const pr = parseResult('{"review":"r","edits":[{"before":"a","after":"b","basis":"x","reason":"y"},{"before":"c","aft');
  ok('parseResult：切れた2件目は形が欠ける（sanitize で落ちる）', pr && pr.partial && pr.data.review === 'r' && pr.data.edits.length === 2 && !('after' in pr.data.edits[1]), JSON.stringify(pr));
  ok('parseResult：エスケープした引用符と括弧の入った文字列', parseResult('{"review":"a\\"}]b","edits":[{"before":"x}","after":"y]"').data.review === 'a"}]b');
  ok('parseResult：鍵の途中で切れても前の欄は残る', parseResult('{"review":"r","edi').data.review === 'r');
  ok('parseResult：JSON でない', parseResult('こんにちは') === null && parseResult('') === null && parseResult('[1,2]') === null);
  const s = sanitize('あいう', { edits: [{ before: 'あい', after: 'あえ', basis: 1, reason: null }] });
  ok('sanitize：basis・reason が文字列でなければ空', s.edits[0].basis === '' && s.edits[0].reason === '');
  ok('sanitize：欄が無くても空で返す', JSON.stringify(sanitize('x', null)) === '{"review":"","edits":[],"confirm":[],"titles":[],"captions":[],"link_keywords":[],"dropped":{}}');
  ok('usageOf：iterations の合計のほうが大きければそちら', usageOf({ input_tokens: 1, output_tokens: 1, iterations: [{ type: 'message', output_tokens: 100 }, { type: 'compaction', output_tokens: 9999 }] }).out === 100);
  ok('costUSD：出力100万で10ドル', Math.abs(costUSD({ out: 1e6 }) - 10) < 1e-9);
  ok('仮の積み：入力12,000・出力12,000', RESERVE_IN === 12000 && MAX_TOKENS === 12000);
  ok('prompt は5〜8千字', cpLen(PROMPT) >= 5000 && cpLen(PROMPT) <= 8000, cpLen(PROMPT));
}

// ---- 本物の SDK に偽の通信を当てる（送る形・流し受け・CPU 時間） ----
function sse(events) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ev of events) c.enqueue(enc.encode('event: ' + ev.type + '\ndata: ' + JSON.stringify(ev) + '\n\n'));
      c.close();
    },
  });
}
function sseEvents(text, nDeltas, usage = USAGE) {
  const evs = [
    { type: 'message_start', message: { id: 'msg_t', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  ];
  for (let i = 0; i < nDeltas; i++) {
    const d = text.slice(Math.floor((text.length * i) / nDeltas), Math.floor((text.length * (i + 1)) / nDeltas));
    evs.push({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: d } });
  }
  evs.push({ type: 'content_block_stop', index: 1 });
  evs.push({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  evs.push({ type: 'message_stop' });
  return evs;
}
{
  const sent = [];
  // 長い答え：直し60件・約1万字を 3,000回に分けて流す（本物の答えより細かく刻んで重さを見る）
  const big = answer({ edits: Array.from({ length: 60 }, (_, i) => ({ before: 'を開催する。', after: 'を開く' + '直'.repeat(i) + '。', basis: '7-7 開催する', reason: '理由の文がここに入る。'.repeat(3) })) });
  const bigText = JSON.stringify(big);
  const fakeFetch = async (url, init) => {
    sent.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    return new Response(sse(sseEvents(bigText, 3000)), { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': 'req_t' } });
  };
  const e = env();
  const mk = () => new Anthropic({ apiKey: 'sk-test', fetch: fakeFetch, maxRetries: 0 });
  const c0 = process.cpuUsage();
  const r = await handle(req({ text: TEXT, pass: PASS }), e, mk);
  const j = await last(r);
  const cpu = process.cpuUsage(c0);
  const cpuMs = Math.round((cpu.user + cpu.system) / 1000);
  const s = sent[0] || { headers: new Headers(), body: {} };
  ok('SDK：/v1/messages に送る', /\/v1\/messages(\?beta=true)?$/.test(s.url), s.url);
  ok('SDK：anthropic-beta に fallback の beta', (s.headers.get('anthropic-beta') || '').indexOf(FALLBACK_BETA) >= 0, s.headers.get('anthropic-beta'));
  ok('SDK：本文に stream:true・fallbacks・output_config', s.body.stream === true && JSON.stringify(s.body.fallbacks) === '[{"model":"claude-sonnet-5"}]' && s.body.output_config && s.body.output_config.format.type === 'json_schema', JSON.stringify(Object.keys(s.body)));
  ok('SDK：betas は本文に入れない（ヘッダーだけ）', !('betas' in s.body));
  ok('SDK：流し受けで結果がそろう（直し60件）', j.ok && j.edits.length === 60, JSON.stringify(j).slice(0, 120));
  ok('SDK：usage を記録', row(e).tcw === 6000 && row(e).tout === 3000, JSON.stringify(row(e)));
  ok('SDK：3,000回の刻みで CPU 1,500ms 未満（Workers の上限 2,000ms）', cpuMs < 1500, cpuMs + 'ms');
  vals.cpuMs = cpuMs;
}

// ---- Gemini プロバイダ（SSE 流し受け・store:false・エラー時の枠返却） ----
{
  const gemSent = [];
  const gemText = JSON.stringify(answer());
  const gemSse = () => {
    const enc = new TextEncoder();
    const events = [
      { event_type: 'interaction.created', interaction: { id: 'int_1', status: 'in_progress' } },
      { event_type: 'step.delta', delta: { type: 'text', text: gemText.slice(0, 40) } },
      { event_type: 'step.delta', delta: { type: 'text', text: gemText.slice(40) } },
      { event_type: 'interaction.completed', interaction: { id: 'int_1', status: 'completed', usage: { total_input_tokens: 900, total_output_tokens: 450, total_cached_tokens: 100 } } },
    ];
    return new ReadableStream({
      start(c) {
        for (const ev of events) c.enqueue(enc.encode('data: ' + JSON.stringify(ev) + '\n\n'));
        c.close();
      },
    });
  };
  const gemFetch = async (url, init) => {
    gemSent.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    return new Response(gemSse(), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const e = env({ AI_PROVIDER: 'gemini', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: 'gm-test-secret', GEMINI_FETCH: gemFetch });
  const r = await handle(req({ text: TEXT, pass: PASS }), e);
  const j = await last(r);
  const gs = gemSent[0] || { headers: new Headers(), body: {} };
  ok('Gemini：/v1/interactions に x-goog-api-key で送る', /\/v1\/interactions$/.test(gs.url) && gs.headers.get('x-goog-api-key') === 'gm-test-secret', gs.url);
  ok('Gemini：store:false・stream:true・response_format', gs.body.store === false && gs.body.stream === true && gs.body.model === 'gemini-4-neon' && gs.body.response_format && gs.body.response_format.type === 'object');
  ok('Gemini：添削結果を返す', j.ok && j.edits.length === 1 && j.titles.length === 3, JSON.stringify(j).slice(0, 120));
  ok('Gemini：usage を記録', row(e).tin === 900 && row(e).tout === 450 && row(e).tcr === 100, JSON.stringify(row(e)));

  const errFetch = async () => new Response('unauthorized', { status: 401 });
  const eErr = env({ AI_PROVIDER: 'gemini', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: 'gm-bad', GEMINI_FETCH: errFetch });
  const rErr = await handle(req({ text: TEXT, pass: PASS }), eErr);
  const jErr = await last(rErr);
  ok('Gemini：401 なら error:config で枠を返す', !jErr.ok && jErr.error === 'config' && row(eErr).n === 0, JSON.stringify(jErr));
}

// ---- 要望フォーム（/feedback） ----
{
  const e = env();
  const FB_SECRET = '要望テスト秘密文字列XYZ';
  let r = await handle(req({ kind: '使いやすさ・機能要望', body: FB_SECRET, name: 'テスト記者' }, { path: '/feedback' }), e);
  ok('feedback：正常保存で200 ok', r.status === 200 && (await last(r)).ok === true, r.status);
  const saved = e.DB.db.prepare('SELECT kind, body, name FROM feedbacks').get();
  ok('feedback：D1に正しく保存される', saved && saved.kind === '使いやすさ・機能要望' && saved.body === FB_SECRET && saved.name === 'テスト記者');
  r = await handle(req({ kind: 'その他', body: '   ' }, { path: '/feedback' }), e);
  ok('feedback：空の内容は400', r.status === 400, r.status);
  r = await handle(req({ kind: 'その他', body: 'あ'.repeat(1001) }, { path: '/feedback' }), e);
  ok('feedback：1,001字は413', r.status === 413, r.status);
  r = await handle(req({ kind: 'その他', body: 'ok' }, { path: '/feedback', origin: 'https://evil.example' }), e);
  ok('feedback：許可外のOriginは403', r.status === 403, r.status);
  r = await handle(req({ kind: 'その他', body: 'ok' }, { path: '/feedback', origin: '' }), e);
  ok('feedback：Origin無し直叩きも403で遮断', r.status === 403, r.status);
  const fbCountBeforeHp = e.DB.db.prepare('SELECT COUNT(*) AS c FROM feedbacks').get().c;
  const hpSlack = [];
  r = await handle(
    req({ kind: 'その他', body: 'bot spam', website: 'https://spam.example' }, { path: '/feedback' }),
    env({ SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T00/B00/XXX', DB: e.DB }),
    undefined,
    null,
    async (u, p) => { hpSlack.push({ u, p }); return { ok: true, status: 200 }; },
  );
  ok('feedback：ハニーポット記入時は200吸収・D1未保存・Slack未送信', r.status === 200 && (await last(r)).ok === true && e.DB.db.prepare('SELECT COUNT(*) AS c FROM feedbacks').get().c === fbCountBeforeHp && hpSlack.length === 0);
  ok('feedback：ログに要望本文が出ない', logs.join('\n').indexOf(FB_SECRET) < 0);

  // Slack通知テスト
  const slackSent = [];
  const eSlack = env({ SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T00/B00/XXX' });
  const rSlack = await handle(
    req({ kind: '不具合の報告', body: 'ボタンが押しにくいです', name: 'テスト' }, { path: '/feedback' }),
    eSlack,
    undefined,
    null,
    async (url, payload) => { slackSent.push({ url, payload }); return { ok: true, status: 200 }; },
  );
  ok('feedback：Slack通知付きで200 ok', rSlack.status === 200 && slackSent.length === 1 && slackSent[0].payload.text.includes('ボタンが押しにくいです') && slackSent[0].payload.text.includes('テスト'));
  const rSlackErr = await handle(
    req({ kind: 'その他', body: '通知失敗テスト' }, { path: '/feedback' }),
    eSlack,
    undefined,
    null,
    async () => { throw new Error('network'); },
  );
  ok('feedback：Slack通知が失敗してもD1保存済みなら200 ok', rSlackErr.status === 200 && (await last(rSlackErr)).ok === true);
}

// ---- 原稿・合言葉・答えを console に出していない ----
console.log = origLog;
const joined = logs.join('\n');
ok('ログに原稿が出ない', joined.indexOf(MARK) < 0);
ok('ログに合言葉が出ない', joined.indexOf(PASS) < 0);
ok('ログに答えの中身が出ない', joined.indexOf(SECRET_ANSWER) < 0 && joined.indexOf('良い点') < 0);
ok('ログは1行ずつ JSON', logs.every((l) => { try { JSON.parse(l); return true; } catch (e) { return false; } }));

const fails = checks.filter((c) => !c[1]);
for (const [n, , d] of fails) console.log('NG', n, d);
console.log(`assert ${checks.length}件・失敗 ${fails.length}件（CPU ${vals.cpuMs}ms）`);
process.exit(fails.length ? 1 : 0);
