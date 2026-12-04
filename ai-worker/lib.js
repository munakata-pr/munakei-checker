// 中継の純関数（Workers と node の試験の両方で使う）。原稿の文字列はどこにも書き出さない。

export const MODEL = 'claude-sonnet-5-5';
// 断られた（refusal）ときだけ、同じ要求を Sonnet 5 で続ける（同じ単価）。server-side fallback（beta）
export const FALLBACK_MODEL = 'claude-sonnet-5';
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
export const MAX_CHARS = 3000; // 原稿の上限（コードポイント）。1回の費用の上限を決める
export const MAX_TOKENS = 12000; // 考える過程＋答え
export const MAX_BODY_BYTES = 20000; // 3,000字×4バイト＋JSON の余白
export const EFFORTS = ['low', 'medium', 'high'];

// 欄ごとの上限（中継で切る・捨てる）
export const LIM = {
  review: 600, // 講評（頼むのは200〜400字）
  edits: 60,
  before: 120, // before がこれより長い直しは捨てる（直す範囲が決まらない）
  after: 240,
  basis: 40,
  reason: 60, // 頼むのは40字以内
  confirm: 10,
  where: 30,
  what: 120,
  titles: 3,
  title: 50, // 頼むのは全角35字以内（超えた案はページで字数を赤く出す）
  captions: 10,
  target: 80,
  caption: 240,
  linkKeywords: 5,
  linkKeyword: 30,
};

// 単価（USD / 1トークン）。Sonnet 5.5：入力 $2・出力 $10・5分キャッシュ書き $2.50・キャッシュ読み $0.10（/100万）
// fallback の Sonnet 5 も入力・出力は同じ単価（キャッシュ読みは Sonnet 5 のほうが高い場合があるが、断られた時だけなので同じとみる）
export const PRICE = { in: 2 / 1e6, out: 10 / 1e6, cacheWrite: 2.5 / 1e6, cacheRead: 0.1 / 1e6 };
// 1回の最大の見込み：入力（system 約6千＋原稿3,000字で約5千）を多めに12,000トークンすべてキャッシュ書きの単価＋出力 MAX_TOKENS
export const RESERVE_IN = 12000;
export const CALL_MAX_USD = RESERVE_IN * PRICE.cacheWrite + MAX_TOKENS * PRICE.out; // ≒ $0.15
export const MONTH_LIMIT_USD = 4; // 月の見込み額がこれに届く前に止める（env MONTH_LIMIT_USD で変えられる）

export function costUSD(t) {
  return (t.in || 0) * PRICE.in + (t.out || 0) * PRICE.out + (t.cacheWrite || 0) * PRICE.cacheWrite + (t.cacheRead || 0) * PRICE.cacheRead;
}

// 構造化出力の形（output_config.format）。字数・件数の上限は JSON Schema で書けない（maxLength・maxItems は未対応）ので sanitize で守る
// 欄の順は答えの順＝途中で切れた（max_tokens）ときに前の欄から残る
export const SCHEMA = {
  type: 'object',
  properties: {
    review: { type: 'string' },
    edits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          before: { type: 'string' },
          after: { type: 'string' },
          basis: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['before', 'after', 'basis', 'reason'],
        additionalProperties: false,
      },
    },
    confirm: {
      type: 'array',
      items: {
        type: 'object',
        properties: { where: { type: 'string' }, what: { type: 'string' } },
        required: ['where', 'what'],
        additionalProperties: false,
      },
    },
    titles: { type: 'array', items: { type: 'string' } },
    captions: {
      type: 'array',
      items: {
        type: 'object',
        properties: { target: { type: 'string' }, text: { type: 'string' } },
        required: ['target', 'text'],
        additionalProperties: false,
      },
    },
    link_keywords: { type: 'array', items: { type: 'string' } },
  },
  required: ['review', 'edits', 'confirm', 'titles', 'captions', 'link_keywords'],
  additionalProperties: false,
};

export function cpLen(str) {
  let n = 0;
  for (const _ of str) n++; // eslint-disable-line no-unused-vars
  return n;
}
const cut = (s, n) => Array.from(s).slice(0, n).join('');

// 日本時間の日付（YYYY-MM-DD）。1日の回数はこの日付ごとに数え、月の額は YYYY-MM でまとめる
export function jstDay(now = Date.now()) {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

// 合言葉の照合：両方を SHA-256 にしてから、長さの同じ32バイトを最後まで比べる（途中で抜けない）
export async function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const u = new Uint8Array(x);
  const v = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}

// 答えの JSON を読む。途中で切れた（max_tokens）ときは、閉じた所まで残して括弧を閉じ直す
// 返り値 { data, partial }。読めなければ null
export function parseResult(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const j = JSON.parse(raw);
    return j && typeof j === 'object' && !Array.isArray(j) ? { data: j, partial: false } : null;
  } catch (e) { /* 下で拾い直す */ }
  // 値が閉じた位置（文字列の終わり・} ・]）と、その時に開いている括弧を覚え、後ろから順に閉じて読めるか試す
  const cuts = [];
  const stack = [];
  let inStr = false;
  let escp = false;
  let strIsKey = false;
  let expectKey = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inStr) {
      if (escp) escp = false;
      else if (c === '\\') escp = true;
      else if (c === '"') {
        inStr = false;
        if (!strIsKey) cuts.push([i + 1, stack.join('')]);
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
      strIsKey = stack[stack.length - 1] === '{' && expectKey;
      expectKey = false;
    } else if (c === '{') { stack.push('{'); expectKey = true; }
    else if (c === '[') stack.push('[');
    else if (c === '}' || c === ']') { stack.pop(); cuts.push([i + 1, stack.join('')]); }
    else if (c === ',') expectKey = stack[stack.length - 1] === '{';
  }
  const close = (st) => st.split('').reverse().map((b) => (b === '{' ? '}' : ']')).join('');
  for (let k = cuts.length - 1; k >= 0; k--) {
    const [at, st] = cuts[k];
    if (!st) continue;
    try {
      const j = JSON.parse(raw.slice(0, at) + close(st));
      if (j && typeof j === 'object' && !Array.isArray(j)) return { data: j, partial: true };
    } catch (e) { /* 一つ前の位置で試す */ }
  }
  return null;
}

const str = (v) => (typeof v === 'string' ? v : '');
const arr = (v) => (Array.isArray(v) ? v : []);

// 中継でのふるい。返り値 { review, edits, confirm, titles, captions, dropped:{理由:件数} }
// edits：原稿に無い before・空の before／after（丸ごと削除）・同じ文字列・長すぎる before は捨てる
export function sanitize(text, data) {
  const dropped = {};
  const drop = (k) => { dropped[k] = (dropped[k] || 0) + 1; };
  const d = data && typeof data === 'object' ? data : {};
  const review = cut(str(d.review).trim(), LIM.review);

  const edits = [];
  const seen = new Set();
  for (const s of arr(d.edits)) {
    if (edits.length >= LIM.edits) { drop('over'); continue; }
    if (!s || typeof s.before !== 'string' || typeof s.after !== 'string') { drop('bad'); continue; }
    const before = s.before;
    const after = s.after;
    if (!before.trim()) { drop('bad'); continue; }
    if (!after.trim()) { drop('empty'); continue; }
    if (before === after) { drop('same'); continue; }
    if (cpLen(before) > LIM.before || cpLen(after) > LIM.after) { drop('long'); continue; }
    if (text.indexOf(before) < 0) { drop('notFound'); continue; }
    const k = before + '\u0000' + after;
    if (seen.has(k)) { drop('same'); continue; }
    seen.add(k);
    edits.push({ before, after, basis: cut(str(s.basis).trim(), LIM.basis), reason: cut(str(s.reason).trim(), LIM.reason) });
  }

  const confirm = [];
  for (const c of arr(d.confirm)) {
    if (confirm.length >= LIM.confirm) break;
    const what = cut(str(c && c.what).trim(), LIM.what);
    if (!what) continue;
    confirm.push({ where: cut(str(c && c.where).trim(), LIM.where), what });
  }

  const titles = [];
  for (const t of arr(d.titles)) {
    if (titles.length >= LIM.titles) break;
    const v = str(t).replace(/[\r\n]+/g, ' ').trim();
    if (v && cpLen(v) <= LIM.title && titles.indexOf(v) < 0) titles.push(v);
  }

  const captions = [];
  for (const c of arr(d.captions)) {
    if (captions.length >= LIM.captions) break;
    // 写真の説明は最後の「。」を付けない（記者ガイド 9-3）
    const t = cut(str(c && c.text).replace(/[\r\n]+/g, '').trim(), LIM.caption).replace(/。+$/, '');
    if (!t) continue;
    captions.push({ target: cut(str(c && c.target).trim(), LIM.target), text: t });
  }

  const link_keywords = [];
  for (const kw of arr(d.link_keywords)) {
    if (link_keywords.length >= LIM.linkKeywords) break;
    const v = cut(str(kw).replace(/[\r\n]+/g, ' ').trim(), LIM.linkKeyword);
    if (v && link_keywords.indexOf(v) < 0) link_keywords.push(v);
  }
  return { review, edits, confirm, titles, captions, link_keywords, dropped };
}

// usage を数える。fallback で2つのモデルが動いたときは iterations の合計のほうが大きければそちらを使う（多めに見る）
export function usageOf(u) {
  const top = {
    in: (u && u.input_tokens) || 0,
    out: (u && u.output_tokens) || 0,
    cacheWrite: (u && u.cache_creation_input_tokens) || 0,
    cacheRead: (u && u.cache_read_input_tokens) || 0,
  };
  const its = u && Array.isArray(u.iterations) ? u.iterations.filter((x) => x && x.type !== 'compaction') : [];
  if (!its.length) return top;
  const sum = { in: 0, out: 0, cacheWrite: 0, cacheRead: 0 };
  for (const x of its) {
    sum.in += x.input_tokens || 0;
    sum.out += x.output_tokens || 0;
    sum.cacheWrite += x.cache_creation_input_tokens || 0;
    sum.cacheRead += x.cache_read_input_tokens || 0;
  }
  return costUSD(sum) > costUSD(top) ? sum : top;
}

// Anthropic の失敗を、画面に出す種類に分ける
export function classifyError(err) {
  const status = err && typeof err.status === 'number' ? err.status : null;
  const msg = String((err && err.message) || '');
  if (status === 401 || status === 403) return 'config';
  if (status === 400 && /usage limit|spend limit|credit balance|billing/i.test(msg)) return 'spend';
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'upstream';
  return 'busy'; // 429・5xx・529・接続・時間切れ
}

export function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
}
