/* 宗像経済新聞 表記チェッカー 点検エンジン（ブラウザと Node の両方で動く）
 * createEngine(rules) → { check(text, {level}), applyAll(text, findings[, {level}]), applyOne(text, finding), parseSections(text) }
 * 原稿はどこにも送らない。正規表現と組み込みの形の点検だけで光らせる（AI は使わない）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MunakeiEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const KIND_PRI = { fix: 0, form: 1, check: 2 };
  const AREAS = {
    all: ['title', 'lead', 'body', 'caption'],
    text: ['lead', 'body'],
    body: ['body'],
    title: ['title'],
    lead: ['lead'],
    caption: ['caption'],
  };
  const LIMIT = { title: 35, lead: 90, bodyMin: 600, bodyMax: 1000 };
  const SPACE_RE = /[\s　]/;

  // ---- 原稿の欄 ----
  function markName(line) {
    const m = /^[ \t　]*[▽▼][ \t　]*([^\s　＊*※（(：:]*)/.exec(line);
    return m ? m[1] : null;
  }
  function areaOfMark(name) {
    if (/写真タイトル|関連画像/.test(name)) return 'caption'; // 写真のタイトル（11/10：本部が1年で234か所直していた）
    if (/外部リンク|リンク|住所|地図|URL|ＵＲＬ|メモ|備考/.test(name)) return 'skip';
    if (/キャプション/.test(name)) return 'caption';
    if (/タイトル|見出し/.test(name)) return 'title';
    if (/リード/.test(name)) return 'lead';
    if (/本文/.test(name)) return 'body';
    return 'skip';
  }

  function trimRange(text, s, e) {
    while (s < e && SPACE_RE.test(text[s])) s++;
    while (e > s && SPACE_RE.test(text[e - 1])) e--;
    return [s, e];
  }
  function cpLen(str) {
    let n = 0;
    for (const _ of str) n++; // eslint-disable-line no-unused-vars
    return n;
  }
  // 先頭から n 文字目（コードポイント）の UTF-16 位置
  function cpOffset(str, n) {
    let i = 0;
    let k = 0;
    for (const ch of str) {
      if (k === n) return i;
      i += ch.length;
      k++;
    }
    return i;
  }

  function parseSections(text) {
    const lines = [];
    let pos = 0;
    for (const t of text.split('\n')) {
      lines.push({ start: pos, end: pos + t.length, text: t });
      pos += t.length + 1;
    }
    const paras = [];
    const blanks = []; // リード・本文の中の、空白だけの行
    const push = (area, start, end, lineStart) => {
      if (end > start) paras.push({ area, start, end, lineStart });
    };
    const splitLead = (l) => {
      const i = l.text.indexOf('。');
      if (i >= 0 && l.text.slice(i + 1).trim()) {
        push('lead', l.start, l.start + i + 1, true);
        push('body', l.start + i + 1, l.end, false);
      } else push('lead', l.start, l.end, true);
    };
    const marks = lines.map((l) => markName(l.text));
    const hasMarks = marks.some((m) => m !== null);
    if (hasMarks) {
      const hasLeadMark = marks.some((m) => m !== null && areaOfMark(m) === 'lead');
      let cur = 'skip';
      let leadDone = false;
      lines.forEach((l, i) => {
        if (marks[i] !== null) {
          cur = areaOfMark(marks[i]);
          return;
        }
        if (!l.text.trim()) {
          if (l.text && cur !== 'skip') blanks.push({ start: l.start, end: l.end, area: cur });
          return;
        }
        if (cur === 'skip') return;
        if (cur === 'body' && !hasLeadMark && !leadDone) {
          leadDone = true;
          splitLead(l);
          return;
        }
        push(cur, l.start, l.end, true);
      });
    } else {
      let state = 0;
      for (const l of lines) {
        if (!l.text.trim()) {
          if (l.text && state === 2) blanks.push({ start: l.start, end: l.end, area: 'body' });
          continue;
        }
        if (state === 0) {
          push('title', l.start, l.end, true);
          state = 1;
        } else if (state === 1) {
          splitLead(l);
          state = 2;
        } else push('body', l.start, l.end, true);
      }
    }
    // 文字ごとの欄の番号と、かぎかっこの中か
    const paraIdx = new Int16Array(text.length + 1).fill(-1);
    paras.forEach((p, k) => {
      for (let i = p.start; i < p.end; i++) paraIdx[i] = k;
    });
    // inQuote：0＝地の文、1＝発言のかっこの中、2＝名前（店名・商品名など）のかっこの中
    // 同じ行の一番外側の「」『』ごとに種類を決める（改行で深さを0に戻す）
    const inQuote = new Uint8Array(text.length + 1);
    let depth = 0;
    let open = -1;
    const mark = (s, e, closed) => {
      // s＝開きかっこの位置、e＝閉じかっこの次（閉じていなければ行末）
      const inner = text.slice(s + 1, closed ? e - 1 : e);
      const after = text.slice(e, e + 2);
      // 「○○」という店・「○○」として販売・「○○」と題した・と名付けた・と銘打つ・と呼ばれる は名前の書き方（発言の合図にしない）
      const nameCue = /^と(?:い[うっ]|して|題|名付|名づ|銘打|呼(?:ば|ぶ|ん))/.test(text.slice(e, e + 4));
      const utter = /[。、！？!?]/.test(inner) || cpLen(inner) > 15 ||
        (after.charAt(0) === 'と' && after.charAt(1) !== '「' && !nameCue) || after === 'って';
      inQuote.fill(utter ? 1 : 2, s, e);
    };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '\n') {
        if (depth > 0 && open >= 0) mark(open, i, false);
        depth = 0;
        open = -1;
        continue;
      }
      if (c === '「' || c === '『') {
        if (depth === 0) open = i;
        depth++;
      } else if ((c === '」' || c === '』') && depth > 0) {
        depth--;
        if (depth === 0) {
          mark(open, i + 1, true);
          open = -1;
        }
      }
    }
    if (depth > 0 && open >= 0) mark(open, text.length, false);
    // 字数
    const stats = { title: [], lead: null, body: 0, hasMarks };
    let leadLen = 0;
    let anyLead = false;
    for (const p of paras) {
      const [s, e] = trimRange(text, p.start, p.end);
      const seg = text.slice(s, e);
      if (p.area === 'title') stats.title.push(cpLen(seg));
      if (p.area === 'lead') {
        leadLen += cpLen(seg);
        anyLead = true;
      }
      if (p.area === 'lead' || p.area === 'body') stats.body += cpLen(seg.replace(/[\s　]/g, ''));
    }
    stats.lead = anyLead ? leadLen : null;
    return { paras, blanks, paraIdx, inQuote, stats };
  }

  // ---- 置換の関数 ----
  function comma(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function yenText(n) {
    if (n < 10000) return comma(n);
    const oku = Math.floor(n / 1e8);
    const man = Math.floor((n % 1e8) / 1e4);
    const rest = n % 1e4;
    return (oku ? comma(oku) + '億' : '') + (man ? comma(man) + '万' : '') + (rest ? comma(rest) : '');
  }
  const FUNCS = {
    circled: (m) => '（' + (m[0].codePointAt(0) - 0x245f) + '）',
    zen2han: (m) => m[0].replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)),
    nocomma: (m) => m[0].replace(/,/g, ''),
    yen: (m) => yenText(Number(m[0].replace(/[,円]/g, ''))) + '円',
    reiwa: (m) => (m[1] === '元' ? 2019 : 2018 + Number(m[1])) + '年',
  };
  function expand(to, m) {
    if (to.charAt(0) === '@') {
      const f = FUNCS[to.slice(1)];
      return f ? f(m) : null;
    }
    return to.replace(/\$(\d)/g, (_, d) => (m[+d] === undefined ? '' : m[+d]));
  }

  // ---- 組み込みの形の点検 ----
  function builtinFindings(text, sec, rule) {
    const out = [];
    const add = (o) => out.push(Object.assign({ rule, to: null, edits: null, wide: false }, o));
    const name = rule.builtin;
    for (const p of sec.paras) {
      const [s, e] = trimRange(text, p.start, p.end);
      const seg = text.slice(s, e);
      if (name === 'title_len' && p.area === 'title') {
        const n = cpLen(seg);
        if (n > LIMIT.title) {
          const off = s + cpOffset(seg, LIMIT.title);
          add({ start: off, end: e, text: text.slice(off, e), info: `タイトル ${n}字（${LIMIT.title}字以内）`, wide: true, area: 'title' });
        }
      }
      if (name === 'title_space' && p.area === 'title' && seg && !/[ 　]/.test(seg)) {
        add({ start: s, end: e, text: seg, info: 'タイトルにスペースがない', wide: true, area: 'title' });
      }
      if (name === 'title_halfspace' && p.area === 'title') {
        const rx = /(?<=[^\x00-\x7F\s　]) (?=[^\x00-\x7F\s　])/g;
        let m;
        while ((m = rx.exec(seg)) !== null) {
          const at = s + m.index;
          add({ start: at, end: at + 1, text: ' ', to: '　', info: 'タイトルの区切りが半角スペース',
            edits: [{ start: at, end: at + 1, to: '　' }], area: 'title' });
        }
      }
      if (name === 'indent' && p.lineStart && (p.area === 'lead' || p.area === 'body')) {
        const line = text.slice(p.start, p.end);
        const ws = /^[ \t　]*/.exec(line)[0];
        if (ws === '　') continue;
        if (/^[■●◆◇※＊*【]|^[0-9０-９]+[.．）)]/.test(line.slice(ws.length))) continue; // 箇条書き・番号の行は字下げを求めない
        if (ws === '') {
          const ch = String.fromCodePoint(line.codePointAt(0));
          add({ start: p.start, end: p.start + ch.length, text: ch, to: '　' + ch, info: '段落の先頭に全角スペースがない',
            edits: [{ start: p.start, end: p.start, to: '　' }], wide: true, area: p.area });
        } else {
          add({ start: p.start, end: p.start + ws.length, text: ws, to: '　',
            info: ws.indexOf('\t') >= 0 ? '字下げにタブ' : /^　+$/.test(ws) ? '字下げが全角スペース2つ以上' : '字下げに半角スペース',
            edits: [{ start: p.start, end: p.start + ws.length, to: '　' }], area: p.area });
        }
      }
    }
    if (name === 'blank_space') {
      for (const b of sec.blanks) {
        add({ start: b.start, end: b.end, text: text.slice(b.start, b.end), to: '', info: '空行に空白が入っている',
          edits: [{ start: b.start, end: b.end, to: '' }], area: b.area });
      }
    }
    if (name === 'lead_len' || name === 'body_len') {
      const leads = sec.paras.filter((p) => p.area === 'lead');
      if (name === 'lead_len' && leads.length) {
        const [s0] = trimRange(text, leads[0].start, leads[0].end);
        const [, e1] = trimRange(text, leads[leads.length - 1].start, leads[leads.length - 1].end);
        const n = sec.stats.lead;
        if (n > LIMIT.lead) {
          // 91字目からを光らせる（複数行のリードは行をまたいで数える）
          let left = LIMIT.lead;
          let off = e1;
          for (const p of leads) {
            const [s, e] = trimRange(text, p.start, p.end);
            const len = cpLen(text.slice(s, e));
            if (left < len) {
              off = s + cpOffset(text.slice(s, e), left);
              break;
            }
            left -= len;
          }
          add({ start: off, end: e1, text: text.slice(off, e1), info: `リード ${n}字（${LIMIT.lead}字以内）`, wide: true, area: 'lead' });
        }
        void s0;
      }
      if (name === 'body_len') {
        const n = sec.stats.body;
        const first = sec.paras.find((p) => p.area === 'lead' || p.area === 'body');
        if (first && (n < LIMIT.bodyMin || n > LIMIT.bodyMax)) {
          add({ start: first.start, end: first.start, text: '', info: `リード＋本文 ${n}字（目安 ${LIMIT.bodyMin}〜${LIMIT.bodyMax}字）`, wide: true, area: 'body' });
        }
      }
    }
    if (name === 'quote_balance') {
      // 行ごとに「」『』（）の開きと閉じを数え、余った最初のかっこ1字を光らせる（置き換えなし）
      const PAIRS = { '「': '」', '『': '』', '（': '）' };
      const CLOSE = { '」': '「', '』': '『', '）': '（' };
      const NAME = { '「': 'かぎかっこ', '『': '二重かぎかっこ', '（': 'かっこ' };
      let pos = 0;
      for (const line of text.split('\n')) {
        const opens = { '「': [], '『': [], '（': [] };
        let first = null;
        const note = (i, info) => {
          if (first === null || i < first.i) first = { i, info };
        };
        for (let i = 0; i < line.length; i++) {
          // 半角の ( ) は全角と同じ組として数える（半角そのものは別の規則が光らせる）
          const c = line[i] === '(' ? '（' : line[i] === ')' ? '）' : line[i];
          if (PAIRS[c]) opens[c].push(i);
          else if (CLOSE[c]) {
            const o = CLOSE[c];
            if (opens[o].length) opens[o].pop();
            else note(i, `閉じの「${line[i]}」に対応する開きの「${o}」がありません`);
          }
        }
        for (const o of Object.keys(opens)) {
          if (opens[o].length) note(opens[o][0], `${NAME[o]}が閉じていません（「${o}」に対応する「${PAIRS[o]}」がない）`);
        }
        if (first !== null) {
          const at = pos + first.i;
          const k = sec.paraIdx[at];
          if (k >= 0) add({ start: at, end: at + 1, text: text[at], info: first.info, area: sec.paras[k].area });
        }
        pos += line.length + 1;
      }
    }
    if (name === 'nested_quote') {
      const lines = text.split('\n');
      let pos = 0;
      for (const line of lines) {
        const stack = [];
        for (let i = 0; i < line.length; i++) {
          const c = line[i];
          if (c === '「') stack.push(i);
          else if (c === '」' && stack.length) {
            const o = stack.pop();
            if (stack.length === 1) {
              const s = pos + o;
              const k = sec.paraIdx[s];
              if (k >= 0) {
                add({ start: s, end: s + 1, text: '「', to: '『', info: '「」の中の「」',
                  edits: [{ start: s, end: s + 1, to: '『' }, { start: pos + i, end: pos + i + 1, to: '』' }], area: sec.paras[k].area });
              }
            }
          }
        }
        pos += line.length + 1;
      }
    }
    return out;
  }

  // FNV-1a（32bit）を36進の文字列に（key 用。英数字だけ）
  function hash36(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }

  function overlaps(a, b) {
    return a.start < b.end && b.start < a.end;
  }
  // 2つの置き換えが同時に当てられないか（範囲が重なる・挿入が相手の範囲の内側・同じ位置への挿入どうし）
  function clash(a, b) {
    const ea = a.end === a.start;
    const eb = b.end === b.start;
    if (ea && eb) return a.start === b.start;
    if (ea) return b.start < a.start && a.start < b.end;
    if (eb) return a.start < b.start && b.start < a.end;
    return overlaps(a, b);
  }

  // ---- AI の添削の対照表（Claude Sonnet の {before, after, basis, reason}）を原稿の位置に置いてふるう ----
  // ページと試験で同じ関数を使う。findings は規則の指摘（［直す］のあるものと重なる直しは出さない＝規則の答えを優先）。
  // AI の直しどうしが重なるときは先の1件だけ出す（全文の組み立てで食い違わないように）。
  // 返り値 { items: [{key, i（suggestions の何番目か）, start, end, to, text, shownBefore, shownAfter, reason, basis, area}], dropped: {理由: 件数} }
  const AI_MAX = 60;
  const KANA_END = /[ぁ-ゖ]$/;
  function locateAI(text, suggestions, findings, sec) {
    sec = sec || parseSections(text);
    const items = [];
    const dropped = {};
    const drop = (k) => { dropped[k] = (dropped[k] || 0) + 1; };
    const ruleRanges = [];
    for (const f of findings || []) {
      if (!f.edits || !f.rule || f.rule.kind === 'check') continue;
      if (f.end > f.start) ruleRanges.push([f.start, f.end]);
    }
    const hitsRule = (s, e) => ruleRanges.some(([a, b]) => (e > s ? s < b && a < e : a < s && s < b));
    const seen = new Set();
    const sgs = Array.isArray(suggestions) ? suggestions : [];
    for (let si = 0; si < sgs.length; si++) {
      const sg = sgs[si];
      if (items.length >= AI_MAX) { drop('over'); continue; }
      const before = sg && typeof sg.before === 'string' ? sg.before : null;
      const after = sg && typeof sg.after === 'string' ? sg.after : null;
      if (before === null || after === null || !before) { drop('bad'); continue; }
      if (!after.trim()) { drop('empty'); continue; } // 丸ごと消す提案は出さない
      if (before === after) { drop('same'); continue; }
      const idx = text.indexOf(before);
      if (idx < 0) { drop('notFound'); continue; }
      if (text.indexOf(before, idx + 1) >= 0) { drop('notUnique'); continue; } // どこを直すか決まらない
      // 頭と尻の同じ文字を落として、直す範囲だけにする（コードポイント単位）
      const B = Array.from(before);
      const A = Array.from(after);
      let p = 0;
      while (p < B.length && p < A.length && B[p] === A[p]) p++;
      let q = 0;
      while (q < B.length - p && q < A.length - p && B[B.length - 1 - q] === A[A.length - 1 - q]) q++;
      const start = idx + B.slice(0, p).join('').length;
      const end = idx + before.length - B.slice(B.length - q).join('').length;
      const to = A.slice(p, A.length - q).join('');
      if (text.slice(start, end).indexOf('\n') >= 0 || to.indexOf('\n') >= 0) { drop('newline'); continue; }
      // 欄：タイトル・リード・本文だけ（キャプション・関連画像・リンク・見出し行は直さない）
      const k = sec.paraIdx[end > start ? start : (start > 0 && sec.paraIdx[start] < 0 ? start - 1 : start)];
      let sameP = k >= 0;
      for (let i = start; sameP && i < end; i++) if (sec.paraIdx[i] !== k) sameP = false;
      if (!sameP) { drop('skipArea'); continue; }
      const para = sec.paras[k];
      if (para.area === 'caption') { drop('caption'); continue; }
      if (para.area !== 'title' && para.area !== 'lead' && para.area !== 'body') { drop('skipArea'); continue; }
      // かぎかっこの中（発言・名前）は直さない。かっこ自体を含む範囲も同じ
      let quoted = false;
      if (end > start) {
        for (let i = start; i < end && !quoted; i++) if (sec.inQuote[i]) quoted = true;
      } else quoted = start > 0 && sec.inQuote[start] !== 0 && sec.inQuote[start - 1] !== 0;
      if (quoted) { drop('quote'); continue; }
      // タイトルを体言止めに変える提案は出さない（述語＝ひらがなで終わっていたのに、直すと名詞で終わる）
      if (para.area === 'title') {
        const oldT = text.slice(para.start, para.end).replace(/[\s　]+$/, '');
        const newT = (text.slice(para.start, start) + to + text.slice(end, para.end)).replace(/[\s　]+$/, '');
        if (KANA_END.test(oldT) && !KANA_END.test(newT)) { drop('titleNoun'); continue; }
      }
      if (hitsRule(start, end)) { drop('rule'); continue; }
      const key = 'ai-' + hash36(before + '\u0000' + after);
      if (seen.has(key)) { drop('same'); continue; }
      seen.add(key);
      if (items.some((it) => clash({ start, end }, it))) { drop('overlap'); continue; }
      // 画面に出す語：変わる所の前後4字まで
      const cut = (X) => (p > 4 ? '…' : '') + X.slice(Math.max(0, p - 4), X.length - Math.max(0, q - 4)).join('') + (q > 4 ? '…' : '');
      const reason = typeof sg.reason === 'string' ? sg.reason.trim() : '';
      const basis = typeof sg.basis === 'string' ? sg.basis.trim() : '';
      items.push({ key, i: si, start, end, to, text: text.slice(start, end), shownBefore: cut(B), shownAfter: cut(A), reason, basis, area: para.area });
    }
    return { items, dropped };
  }

  function createEngine(rules) {
    const compiled = [];
    const builtins = [];
    rules.forEach((r, order) => {
      if (r.builtin) builtins.push({ r, order });
      else if (r.re) compiled.push({ r, order, rx: new RegExp(r.re, 'gm') });
    });

    function check(text, opts) {
      const level = (opts && opts.level) || 1;
      const sec = parseSections(text);
      const tokens = [];
      const wides = [];
      for (const { r, order, rx } of compiled) {
        if (r.level > level) continue;
        const allowed = AREAS[r.area] || AREAS.all;
        rx.lastIndex = 0;
        let m;
        while ((m = rx.exec(text)) !== null) {
          if (m[0].length === 0) {
            rx.lastIndex++;
            continue;
          }
          const s = m.index;
          const e = s + m[0].length;
          const k = sec.paraIdx[s];
          if (k < 0 || sec.paraIdx[e - 1] !== k || allowed.indexOf(sec.paras[k].area) < 0) continue;
          // かっこの中か（1字でも発言の中なら発言、そうでなく名前のかっこの中なら名前）
          let q = 0;
          for (let i = s; i < e; i++) {
            if (sec.inQuote[i] === 1) { q = 1; break; }
            if (sec.inQuote[i] === 2) q = 2;
          }
          if (q && r.ji === 1) continue; // 地の文だけ
          let to = null;
          let edits = null;
          if (r.kind !== 'check' && r.to !== null && r.to !== undefined) {
            to = expand(r.to, m);
            if (to === null || to === m[0]) continue;
            edits = [{ start: s, end: e, to }];
          }
          // 名前のかっこの中（q === 2）は、直す（fix）だけでなく置換できる形（form）も「確かめる」に下げる
          // 発言の中（q === 1）は ji=2（言い換え）の直すだけ「確かめる」に下げる
          // 固有名詞・商品名・人名・施設名の一部とみられる箇所も「確かめる」に下げ、自動置換しない
          let rule = r;
          let down = null;
          if (q && ((r.kind === 'fix' && (q === 2 || r.ji === 2)) || (q === 2 && r.kind === 'form' && !r.builtin && r.to !== null && r.to !== undefined))) {
            down = q === 2 ? 'name' : 'utter';
            rule = downRule(r, down);
            to = null;
            edits = null;
          } else if (r.kind === 'fix' && isProperContext(text, s, e)) {
            down = 'proper';
            rule = downRule(r, down);
            to = null;
            edits = null;
          }
          const f = { rule, order, start: s, end: e, text: m[0], to, edits, area: sec.paras[k].area, wide: false };
          if (down) f.down = down;
          tokens.push(f);
        }
      }
      for (const { r, order } of builtins) {
        if (r.level > level) continue;
        for (const f of builtinFindings(text, sec, r)) {
          f.order = order;
          (f.wide ? wides : tokens).push(f);
        }
      }
      // 重なり：直す ＞ 形 ＞ 確かめる、同じなら長い方、同じなら規則の並びの早い方
      tokens.sort((a, b) => KIND_PRI[a.rule.kind] - KIND_PRI[b.rule.kind] || (b.end - b.start) - (a.end - a.start) || a.order - b.order);
      const kept = [];
      for (const f of tokens) {
        if (kept.some((g) => overlaps(f, g))) continue;
        kept.push(f);
      }
      const findings = kept.concat(wides).sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
      // key：規則id ＋（語・前6字・後6字）の短いハッシュ。同じ key が複数あるときだけ #2 #3 を足す
      // （語の出現回数で数えないので、ほかの箇所を直しても key が変わらない）
      const seen = {};
      for (const f of findings) {
        const ctx = f.text + '\u0001' + text.slice(Math.max(0, f.start - 6), f.start) + '\u0001' + text.slice(f.end, f.end + 6);
        const base = f.rule.id + ':' + hash36(ctx);
        seen[base] = (seen[base] || 0) + 1;
        f.key = seen[base] === 1 ? base : base + '#' + seen[base];
      }
      return { findings, stats: sec.stats, paras: sec.paras };
    }

    // 固有名詞（人名・施設名・団体名・店名・商品名）の一部とみられる前後関係
    const PROPER_HON = /^(?:さん|氏|君|ちゃん|様(?![々子相貌式])|先生|社長|店長|店主|代表|住職|宮司|市長|知事)/;
    const PROPER_ORG = /^(?:寺|神社|大社|教会|協会|振興会|実行委員会|株式会社|有限会社|合同会社|会(?![い議話場計社員])|店|屋|堂|館|園|ホール|センター|プラザ|広場|公園|小学校|中学校|高校|高等学校|大学|幼稚園|保育園|こども園|病院|クリニック|薬局|駅|港|橋|通り|商店街)/;
    const PROPER_KANA_ASCII = /[ァ-ヶーA-Za-z]/;
    const WORD_CHAR = /[一-龠ぁ-んァ-ヶーA-Za-z]/;
    function isProperContext(text, s, e) {
      if (!WORD_CHAR.test(text.slice(s, e))) return false;
      const prev = s > 0 ? text[s - 1] : '';
      const next = text.slice(e, e + 8);
      if (PROPER_HON.test(next) || PROPER_ORG.test(next)) return true;
      if (PROPER_KANA_ASCII.test(prev) || (next.length && PROPER_KANA_ASCII.test(next[0]))) return true;
      return false;
    }

    // 「確かめる」に下げた写し（元の規則オブジェクトは書き換えない）。規則ごと・種類ごとに1つだけ作る
    const downCache = new Map();
    function downRule(r, down) {
      const k = r.id + ':' + down;
      if (!downCache.has(k)) {
        const head = down === 'name'
          ? '店名・商品名などのかっこの中です。'
          : down === 'proper'
            ? '人名・施設名・商品名などの固有名詞の一部の可能性があります（自動変更しません）。'
            : '発言の中です。';
        downCache.set(k, Object.assign({}, r, { kind: 'check', to: null, why: head + (r.why || '') }));
      }
      return downCache.get(k);
    }

    function applyEdits(text, edits) {
      edits.sort((a, b) => b.start - a.start || b.end - a.end);
      let out = text;
      let floor = Infinity;
      for (const ed of edits) {
        if (ed.end > floor) continue; // 念のため：重なる置き換えは飛ばす
        out = out.slice(0, ed.start) + ed.to + out.slice(ed.end);
        floor = ed.start;
      }
      return out;
    }
    function editsOf(findings) {
      const edits = [];
      for (const f of findings) {
        if (f.edits && (f.rule.kind === 'fix' || f.rule.kind === 'form')) edits.push(...f.edits);
      }
      return edits;
    }
    // 置き換えを全部反映。opts（{level}）を渡すと、置換→再点検を最大3回まで繰り返す
    // （１０００円→1000円→1,000円 のように、置き換えた結果に別の規則が当たる場合）
    // 2回目以降は、再点検で出た「直す」と置き換えられる「形」が対象。
    // ただし渡されなかった置き換え（画面の「×」で消した指摘）は、位置を追いかけて2回目以降も対象から外す
    function applyTracked(text, edits) {
      const list = edits.slice().sort((a, b) => b.start - a.start || b.end - a.end);
      let out = text;
      let floor = Infinity;
      const done = [];
      for (const ed of list) {
        if (ed.end > floor) continue; // applyEdits と同じ：重なる置き換えは飛ばす
        out = out.slice(0, ed.start) + ed.to + out.slice(ed.end);
        floor = ed.start;
        done.push(ed);
      }
      // 置き換え前の範囲 → 置き換え後の範囲（置き換えと重なった範囲は null）
      const map = (h) => {
        let shift = 0;
        for (const ed of done) {
          if (ed.end <= h.start) shift += ed.to.length - (ed.end - ed.start);
          else if (ed.start < h.end) return null;
        }
        return { id: h.id, start: h.start + shift, end: h.end + shift };
      };
      return { out, map };
    }
    function applyAll(text, findings, opts) {
      let step = applyTracked(text, editsOf(findings));
      if (!opts) return step.out;
      const sig = (f) => f.id + ':' + f.start + ':' + f.end;
      const given = new Set(findings.map((f) => sig({ id: f.rule.id, start: f.start, end: f.end })));
      let held = check(text, opts).findings
        .filter((f) => editsOf([f]).length)
        .map((f) => ({ id: f.rule.id, start: f.start, end: f.end }))
        .filter((h) => !given.has(sig(h)));
      for (let round = 1; round < 3; round++) {
        held = held.map(step.map).filter(Boolean);
        const skip = new Set(held.map(sig));
        const edits = editsOf(check(step.out, opts).findings.filter((f) => !skip.has(sig({ id: f.rule.id, start: f.start, end: f.end }))));
        if (!edits.length) break;
        step = applyTracked(step.out, edits);
      }
      return step.out;
    }
    function applyOne(text, f) {
      return f.edits ? applyEdits(text, f.edits.slice()) : text;
    }
    // AI の添削の「全文」：原稿に、表示中の直し（規則の［直す］・置き換えられる「形」・AI の対照表）を1回だけ当てる。
    // 「確かめる」と×で消した指摘（渡さない）は当てない。再点検はしない（全文に出る直しは画面のカードと同じ）
    function compose(text, findings) {
      const edits = [];
      for (const f of findings) {
        if (f.edits && (f.rule.kind === 'fix' || f.rule.kind === 'form' || f.rule.kind === 'ai')) edits.push(...f.edits);
      }
      return applyEdits(text, edits.map((e) => ({ start: e.start, end: e.end, to: e.to })));
    }

    return { check, applyAll, applyOne, applyEdits, compose, parseSections, rules };
  }

  return { createEngine, parseSections, locateAI, LIMIT, FUNCS, yenText };
});
