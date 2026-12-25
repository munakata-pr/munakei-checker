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
const SQL_FB_COUNT = 'SELECT COUNT(*) AS c FROM feedbacks WHERE substr(created_at, 1, 10) = ?';
const SQL_FB_INS = 'INSERT INTO feedbacks (created_at, kind, body, name) VALUES (?, ?, ?, ?)';
const FB_KINDS = ['使いやすさ・機能要望', '表記ルールの追加・修正', '不具合の報告', 'その他'];
const FB_DAILY_LIMIT = 50;
const SEC_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function defaultClient(env) {
  // 流して受けるので時間切れは長め（ページは180秒で打ち切る）。再試行は接続の失敗・混雑の時だけ SDK が1回
  return new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 170000 });
}

function defaultSlack(url, payload) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function log(obj) {
  console.log(JSON.stringify(obj)); // 原稿・合言葉・答えの中身は渡さないこと
}

export async function monthSpent(db, day) {
  const m = day.slice(0, 7);
  const r = (await db.prepare(SQL_MONTH).bind(m + '-01', m + '-31').first()) || {};
  return costUSD({ in: r.tin, out: r.tout, cacheWrite: r.tcw, cacheRead: r.tcr });
}

export async function handle(request, env, makeClient = defaultClient, ctx = null, notifySlack = defaultSlack) {
  const origin = request.headers.get('Origin');
  const allowed = allowedOrigins(env);
  // ブラウザからの呼び出しは、決めた出どころ（GitHub Pages）だけ。Origin の無い呼び出し（試験の node）は合言葉で守る
  if (origin && !allowed.includes(origin)) {
    return new Response('forbidden', { status: 403, headers: { 'Cache-Control': 'no-store', ...SEC_HEADERS } });
  }
  const cors = origin ? corsHeaders(origin) : {};
  const json = (obj, status = 200) => new Response(JSON.stringify(obj) + '\n', {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...cors },
  });

  const url = new URL(request.url);
  if (url.pathname !== '/check' && url.pathname !== '/feedback') return json({ ok: false, error: 'not_found' }, 404);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...SEC_HEADERS, ...cors } });
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

  if (url.pathname === '/feedback') {
    // 合言葉を持たない要望窓口は許可Origin必須（外部スクリプトのOrigin無し直叩きを遮断）
    if (!origin || !allowed.includes(origin)) {
      return new Response('forbidden', { status: 403, headers: { 'Cache-Control': 'no-store', ...SEC_HEADERS } });
    }
    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > 8000) return json({ ok: false, error: 'too_long' }, 413);
    let fb;
    try {
      const raw = await request.text();
      if (raw.length > 8000) return json({ ok: false, error: 'too_long' }, 413);
      fb = JSON.parse(raw);
    } catch (e) {
      return json({ ok: false, error: 'bad' }, 400);
    }
    // ハニーポット欄に値がある自動ボット送信は静かに破棄（D1保存・Slack通知をスキップ）
    if (fb && typeof fb.website === 'string' && fb.website.trim()) {
      log({ ev: 'feedback_honeypot' });
      return json({ ok: true });
    }
    const kind = fb && typeof fb.kind === 'string' && FB_KINDS.includes(fb.kind) ? fb.kind : 'その他';
    const textBody = fb && typeof fb.body === 'string' ? fb.body.trim() : '';
    const name = fb && typeof fb.name === 'string' ? fb.name.trim() : '';
    if (!textBody) return json({ ok: false, error: 'bad' }, 400);
    if (cpLen(textBody) > 1000 || cpLen(name) > 40) return json({ ok: false, error: 'too_long' }, 413);
    if (!env.DB) return json({ ok: false, error: 'config' }, 500);
    const day = jstDay();
    const row = (await env.DB.prepare(SQL_FB_COUNT).bind(day).first()) || { c: 0 };
    if ((row.c || 0) >= FB_DAILY_LIMIT) {
      log({ ev: 'feedback_limit', day });
      return json({ ok: false, error: 'limit' }, 429);
    }
    const nowJst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 19) + '+09:00';
    await env.DB.prepare(SQL_FB_INS).bind(nowJst, kind, textBody, name).run();
    log({ ev: 'feedback', kind });
    if (env.SLACK_WEBHOOK_URL) {
      const msg = [
        '📩 *表記チェッカーに要望が届きました*',
        '*種類*: ' + kind,
        '*お名前*: ' + (name || '匿名'),
        '*日時*: ' + nowJst,
        '*内容*:',
        textBody,
      ].join('\n');
      const p = Promise.resolve()
        .then(() => notifySlack(env.SLACK_WEBHOOK_URL, { text: msg }))
        .then((r) => { if (r && r.ok === false) log({ ev: 'slack_err', status: r.status || null }); })
        .catch(() => log({ ev: 'slack_err' }));
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
      else await p;
    }
    return json({ ok: true });
  }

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

  const provider = env.AI_PROVIDER === 'gemini' || (!env.AI_PROVIDER && !env.ANTHROPIC_API_KEY && env.GEMINI_API_KEY)
    ? 'gemini'
    : 'anthropic';
  const apiKey = provider === 'gemini' ? env.GEMINI_API_KEY : env.ANTHROPIC_API_KEY;
  if (!env.PASSPHRASE || !apiKey || !env.DB) {
    log({ ev: 'config_missing', provider });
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
    let timer = null;
    try {
      let result;
      try {
        timer = setInterval(() => { send({ p: chars }); }, tick);
        await send({ p: 0 });
        if (provider === 'gemini') {
          result = await streamGemini(env, text, (n) => { chars += n; });
        } else {
          result = await streamAnthropic(env, makeClient, text, effort, (n) => { chars += n; });
        }
      } catch (err) {
        const kind = classifyError(err);
        const used = result ? result.usage : (err && err.billedUsage ? err.billedUsage : { in: 0, out: 0, cacheWrite: 0, cacheRead: 0 });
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
        log({ ev: 'upstream_error', provider, status: err && typeof err.status === 'number' ? err.status : null, kind, billed, ms: Date.now() - t0 });
        await send({ ok: false, error: kind, left: billed ? left : left + 1 });
        return;
      }
      clearInterval(timer);
      timer = null;

      const { usage, modelName, fallback, refusal, refusalCategory, maxTokensHit, raw } = result;
      await settle(usage);
      const ms = Date.now() - t0;
      const usd = Math.round(costUSD(usage) * 10000) / 10000;

      if (refusal) {
        log({ ev: 'refusal', provider, category: refusalCategory || null, fallback, ms, ...usage });
        await send({ ok: false, error: 'refusal', left });
        return;
      }
      const parsed = parseResult(raw);
      if (!parsed) {
        log({ ev: 'bad_output', provider, stop: maxTokensHit ? 'max_tokens' : 'other', ms, ...usage });
        await send({ ok: false, error: 'upstream', left });
        return;
      }
      const clean = sanitize(text, parsed.data);
      const rawN = Array.isArray(parsed.data.edits) ? parsed.data.edits.length : 0;
      const truncated = maxTokensHit || parsed.partial;
      log({ ev: 'ok', provider, effort, model: modelName || null, fallback, raw: rawN, n: clean.edits.length, confirm: clean.confirm.length, titles: clean.titles.length, captions: clean.captions.length, dropped: clean.dropped, stop: maxTokensHit ? 'max_tokens' : 'end_turn', ms, usd, ...usage });
      await send({ ok: true, ...clean, raw: rawN, left, truncated, fallback, provider, model: modelName || null, usage, usd, ms });
    } finally {
      if (timer) clearInterval(timer);
      if (open) { try { await writer.close(); } catch (e) { /* 閉じられている */ } }
    }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);

  return new Response(readable, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...cors },
  });
}

async function streamAnthropic(env, makeClient, text, effort, onChars) {
  let lastUsage = null;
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
    stream.on('text', (delta) => { onChars(delta.length); });
    stream.on('streamEvent', (ev, snap) => { if (snap && snap.usage) lastUsage = snap.usage; });
    const msg = await stream.finalMessage();
    const usage = usageOf(msg.usage);
    const its = (msg.usage && Array.isArray(msg.usage.iterations)) ? msg.usage.iterations : [];
    const fallback = its.some((x) => x && x.type === 'fallback_message') || (msg.content || []).some((b) => b.type === 'fallback');
    const blocks = msg.content || [];
    let from = 0;
    blocks.forEach((b, i) => { if (b.type === 'fallback') from = i + 1; });
    const raw = blocks.slice(from).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return {
      usage,
      modelName: msg.model || null,
      fallback,
      refusal: msg.stop_reason === 'refusal',
      refusalCategory: (msg.stop_details && msg.stop_details.category) || null,
      maxTokensHit: msg.stop_reason === 'max_tokens',
      raw,
    };
  } catch (err) {
    err.billedUsage = usageOf(lastUsage);
    throw err;
  }
}

async function streamGemini(env, text, onChars) {
  const modelName = env.GEMINI_MODEL || 'gemini-4-neon';
  const url = env.GEMINI_API_URL || 'https://generativelanguage.googleapis.com/v1/interactions';
  const fetchFn = env.GEMINI_FETCH || globalThis.fetch;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream',
      'x-goog-api-key': env.GEMINI_API_KEY,
    },
    body: JSON.stringify({
      model: modelName,
      system_instruction: PROMPT,
      input: '# 原稿\n' + text,
      response_format: SCHEMA,
      store: false,
      stream: true,
    }),
  });
  if (!res.ok) {
    const err = new Error('gemini_' + res.status);
    err.status = res.status;
    try { err.message = await res.text(); } catch (e) { /* ignore */ }
    throw err;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let raw = '';
  let usage = { in: 0, out: 0, cacheWrite: 0, cacheRead: 0 };
  let status = 'completed';

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let ev;
    try { ev = JSON.parse(payload); } catch (e) { return; }
    if (ev.event_type === 'step.delta' && ev.delta && ev.delta.type === 'text' && typeof ev.delta.text === 'string') {
      raw += ev.delta.text;
      onChars(ev.delta.text.length);
    } else if (ev.event_type === 'interaction.completed' && ev.interaction) {
      const inter = ev.interaction;
      status = inter.status || status;
      const u = inter.usage || {};
      usage = {
        in: u.total_input_tokens ?? u.input_tokens ?? 0,
        out: u.total_output_tokens ?? u.output_tokens ?? 0,
        cacheWrite: 0,
        cacheRead: u.total_cached_tokens ?? u.cached_tokens ?? 0,
      };
      if (!raw && Array.isArray(inter.outputs)) {
        raw = inter.outputs.filter((o) => o && o.type === 'text' && typeof o.text === 'string').map((o) => o.text).join('');
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      handleLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf) handleLine(buf);

  return {
    usage,
    modelName,
    fallback: false,
    refusal: status === 'failed' && !raw,
    refusalCategory: null,
    maxTokensHit: false,
    raw,
  };
}

export default {
  fetch(request, env, ctx) {
    return handle(request, env, defaultClient, ctx, defaultSlack);
  },
};
