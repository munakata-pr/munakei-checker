// 宗像経済新聞 表記チェッカーの AI 中継（Cloudflare Workers）
// ページの［AI に添削してもらう］から原稿を受け取り、Claude Sonnet 5.5 に添削させて、講評・対照表・要確認・タイトル案・写真説明を返す。
// ページへは NDJSON で返す：数秒ごとに {"p":出力の字数}、最後に結果1行（{"ok":true,…} か {"ok":false,"error":…}）。
// 待ち（60〜120秒）の間も接続が無通信にならず、画面に進み具合を出せる。呼ぶ前の失敗（合言葉・回数など）は普通の JSON 1行で返す。
// 守り：合言葉（secret PASSPHRASE）・1日の回数（D1・既定10回）・月の見込み額（既定4ドル）・原稿3,000字・max_tokens 12,000。
// 原稿は保存しない。console に出すのは状態・件数・トークン数だけ。
import Anthropic from '@anthropic-ai/sdk';
import { PROMPT } from './prompt.js';
import {
  MODEL, FALLBACK_MODEL, FALLBACK_BETA, MAX_CHARS, MAX_TOKENS, MAX_BODY_BYTES, EFFORTS, SCHEMA,
  RESERVE_IN, CALL_MAX_USD, MONTH_LIMIT_USD,
  cpLen, jstDay, sameSecret, parseResult, sanitize, usageOf, costUSD, classifyError, corsHeaders, allowedOrigins,
} from './lib.js';

const SQL_TAKE = 'INSERT INTO uses (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n';
const SQL_GIVE_BACK = 'UPDATE uses SET n = n - 1 WHERE day = ? AND n > 0';
// トークンは差分で足す（呼ぶ前に最大の見込みを仮に積み、終わったら実際との差を足す＝途中で止まっても多めに残る）
const SQL_TOKENS = 'UPDATE uses SET tin = tin + ?, tcw = tcw + ?, tcr = tcr + ?, tout = tout + ? WHERE day = ?';
const SQL_MONTH = 'SELECT COALESCE(SUM(tin),0) AS tin, COALESCE(SUM(tcw),0) AS tcw, COALESCE(SUM(tcr),0) AS tcr, COALESCE(SUM(tout),0) AS tout FROM uses WHERE day >= ? AND day <= ?';

function defaultClient(env) {
  // 流して受けるので時間切れは長め（ページは180秒で打ち切る）。再試行は接続の失敗・混雑の時だけ SDK が1回
  return new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 170000 });
}

function log(obj) {
  console.log(JSON.stringify(obj)); // 原稿・合言葉・答えの中身は渡さないこと
}

export async function monthSpent(db, day) {
  const m = day.slice(0, 7);
  const r = (await db.prepare(SQL_MONTH).bind(m + '-01', m + '-31').first()) || {};
  return costUSD({ in: r.tin, out: r.tout, cacheWrite: r.tcw, cacheRead: r.tcr });
}

export async function handle(request, env, makeClient = defaultClient, ctx = null) {
  const origin = request.headers.get('Origin');
  const allowed = allowedOrigins(env);
  // ブラウザからの呼び出しは、決めた出どころ（GitHub Pages）だけ。Origin の無い呼び出し（試験の node）は合言葉で守る
  if (origin && !allowed.includes(origin)) return new Response('forbidden', { status: 403 });
  const cors = origin ? corsHeaders(origin) : {};
  const json = (obj, status = 200) => new Response(JSON.stringify(obj) + '\n', {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors },
  });

  const url = new URL(request.url);
  if (url.pathname !== '/check') return json({ ok: false, error: 'not_found' }, 404);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > MAX_BODY_BYTES) return json({ ok: false, error: 'too_long' }, 413);
  let body;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json({ ok: false, error: 'too_long' }, 413);
    body = JSON.parse(raw);
  } catch (e) {
    return json({ ok: false, error: 'bad' }, 400);
  }
  const text = body && typeof body.text === 'string' ? body.text : null;
  const pass = body && typeof body.pass === 'string' ? body.pass : null;
  if (text === null || pass === null) return json({ ok: false, error: 'bad' }, 400);

  if (!env.PASSPHRASE || !env.ANTHROPIC_API_KEY || !env.DB) {
    log({ ev: 'config_missing' });
    return json({ ok: false, error: 'config' }, 500);
  }
  if (!(await sameSecret(pass, env.PASSPHRASE))) return json({ ok: false, error: 'pass' }, 401);
  if (!text.trim()) return json({ ok: false, error: 'bad' }, 400);
  if (cpLen(text) > MAX_CHARS) return json({ ok: false, error: 'too_long' }, 413);

  // 月の見込み額：これまでの合計＋この1回の最大が上限を超えるなら、呼ぶ前に止める
  const day = jstDay();
  const monthLimit = Number(env.MONTH_LIMIT_USD) > 0 ? Number(env.MONTH_LIMIT_USD) : MONTH_LIMIT_USD;
  const spent = await monthSpent(env.DB, day);
  if (spent + CALL_MAX_USD > monthLimit) {
    log({ ev: 'month_limit', spent: Math.round(spent * 1000) / 1000 });
    return json({ ok: false, error: 'month' }, 429);
  }

  // 1日の回数：先に1枠取る（同時に押されても上限を超えない）。取れなければ止める
  const limit = Math.max(1, Number(env.DAILY_LIMIT) || 10);
  const row = await env.DB.prepare(SQL_TAKE).bind(day, limit).first();
  if (!row) {
    log({ ev: 'limit', day });
    return json({ ok: false, error: 'limit', left: 0 }, 429);
  }
  const left = Math.max(0, limit - row.n);
  // 呼ぶ前に最大の見込みを仮に積む（月の額の歯止めが、途中で止まった呼び出しでも効くように）
  await env.DB.prepare(SQL_TOKENS).bind(RESERVE_IN, 0, 0, MAX_TOKENS, day).run();
  const settle = (u) => env.DB.prepare(SQL_TOKENS).bind(u.in - RESERVE_IN, u.cacheWrite, u.cacheRead, u.out - MAX_TOKENS, day).run();
  // 同時に押された分の仮の積みも入れて、もう一度確かめる（上の確かめと積みの間に、ほかの呼び出しが入ることがある）
  if ((await monthSpent(env.DB, day)) > monthLimit) {
    await env.DB.prepare(SQL_GIVE_BACK).bind(day).run();
    await settle({ in: 0, out: 0, cacheWrite: 0, cacheRead: 0 });
    log({ ev: 'month_limit', spent: Math.round(spent * 1000) / 1000, race: true });
    return json({ ok: false, error: 'month' }, 429);
  }

  const effort = EFFORTS.includes(env.EFFORT) ? env.EFFORT : 'low';
  const tick = Math.max(20, Number(env.PROGRESS_MS) || 3000);
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  let open = true;
  const send = async (obj) => {
    if (!open) return;
    try { await writer.write(enc.encode(JSON.stringify(obj) + '\n')); } catch (e) { open = false; } // ページが閉じられた
  };

  const work = (async () => {
    const t0 = Date.now();
    let chars = 0;
    let lastUsage = null;
    let timer = null;
    try {
      let msg;
      try {
        const stream = makeClient(env).beta.messages.stream({
          model: MODEL,
          max_tokens: MAX_TOKENS,
          betas: [FALLBACK_BETA],
          fallbacks: [{ model: FALLBACK_MODEL }],
          system: [{ type: 'text', text: PROMPT, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: '# 原稿\n' + text }],
          output_config: { effort, format: { type: 'json_schema', schema: SCHEMA } },
        });
        stream.on('text', (delta) => { chars += delta.length; });
        stream.on('streamEvent', (ev, snap) => { if (snap && snap.usage) lastUsage = snap.usage; });
        timer = setInterval(() => { send({ p: chars }); }, tick);
        await send({ p: 0 });
        msg = await stream.finalMessage();
      } catch (err) {
        const kind = classifyError(err);
        const used = usageOf(lastUsage);
        const billed = used.in + used.cacheWrite + used.cacheRead + used.out > 0;
        if (billed) {
          // 途中で切れた：受け取った分は課金されている＝枠は返さない。出力の数は最後の message_delta でしか届かず
          // （message_start の値は1前後）、考える過程は字数にも出ないので、出力は仮に積んだ最大のまま残す（多めに見る）
          used.out = MAX_TOKENS;
          await settle(used);
        } else {
          await env.DB.prepare(SQL_GIVE_BACK).bind(day).run(); // 失敗した呼び出しは課金されない＝枠と仮の額を返す
          await settle({ in: 0, out: 0, cacheWrite: 0, cacheRead: 0 });
        }
        log({ ev: 'upstream_error', status: err && typeof err.status === 'number' ? err.status : null, kind, billed, ms: Date.now() - t0 });
        await send({ ok: false, error: kind, left: billed ? left : left + 1 });
        return;
      }
      clearInterval(timer);
      timer = null;

      const usage = usageOf(msg.usage);
      await settle(usage);
      const ms = Date.now() - t0;
      const its = (msg.usage && Array.isArray(msg.usage.iterations)) ? msg.usage.iterations : [];
      const fallback = its.some((x) => x && x.type === 'fallback_message') || (msg.content || []).some((b) => b.type === 'fallback');
      const usd = Math.round(costUSD(usage) * 10000) / 10000;

      if (msg.stop_reason === 'refusal') {
        log({ ev: 'refusal', category: (msg.stop_details && msg.stop_details.category) || null, fallback, ms, ...usage });
        await send({ ok: false, error: 'refusal', left });
        return;
      }
      // fallback のときは、断ったモデルの途中の答えのあとに fallback ブロックがあり、その後ろが続きの答え
      const blocks = msg.content || [];
      let from = 0;
      blocks.forEach((b, i) => { if (b.type === 'fallback') from = i + 1; });
      const raw = blocks.slice(from).filter((b) => b.type === 'text').map((b) => b.text).join('');
      const parsed = parseResult(raw);
      if (!parsed) {
        log({ ev: 'bad_output', stop: msg.stop_reason, ms, ...usage });
        await send({ ok: false, error: 'upstream', left });
        return;
      }
      const clean = sanitize(text, parsed.data);
      const rawN = Array.isArray(parsed.data.edits) ? parsed.data.edits.length : 0;
      const truncated = msg.stop_reason === 'max_tokens' || parsed.partial;
      log({ ev: 'ok', effort, model: msg.model || null, fallback, raw: rawN, n: clean.edits.length, confirm: clean.confirm.length, titles: clean.titles.length, captions: clean.captions.length, dropped: clean.dropped, stop: msg.stop_reason, ms, usd, ...usage });
      await send({ ok: true, ...clean, raw: rawN, left, truncated, fallback, usage, usd, ms });
    } finally {
      if (timer) clearInterval(timer);
      if (open) { try { await writer.close(); } catch (e) { /* 閉じられている */ } }
    }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);

  return new Response(readable, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...cors },
  });
}

export default {
  fetch(request, env, ctx) {
    return handle(request, env, defaultClient, ctx);
  },
};
