# 宗像経済新聞 表記チェッカー（試作）

記者が原稿を貼ると、宗像経済新聞の記者ガイドにある表記ルールに当たる語が光るページです。表の点検は AI を使わず、正規表現と字数だけで動きます。［AI に添削してもらう］を押したときだけ、原稿（3,000字まで）を中継（`ai-worker/`・Cloudflare Workers）から Claude Sonnet 5.5 に送り、講評・確かめてほしい点・箇所ごとの直し・タイトル案3つ・写真の説明を受け取ります（直しを当てた全文はページで組み立てる）。通信先は Content-Security-Policy でこの中継1か所に限っています。中継は合言葉・1日10回（全員の合計）・月4ドル・原稿3,000字で守り、原稿を保存しません。

- 公開ページ：GitHub Pages（検索エンジンには載せない設定＝noindex）
- 使う人：記者とデスク（「細かい点も表示（デスク向け）」で判断の要る指摘も出す）
- 指摘は3種類：直す（答えが一つ・1クリックで置き換え）／確かめる（文脈で変わる・理由だけ）／形（字数・字下げ・数字・記号など）

## ファイル

| ファイル | 中身 |
|---|---|
| `index.html` | 公開するページ（下の手順で作る。1枚で動く） |
| `template.html` | ページのひな形（画面と操作） |
| `engine.js` | 点検の処理（ブラウザと Node の両方で動く） |
| `build_rules.py` | 記者ガイドの表から `rules.json`・`表記ルール.md`・`index.html` を作る |
| `overrides.tsv` | ガイドの表の行ごとの判定（直す／確かめる／使わない、正規表現、理由） |
| `rules_extra.tsv` | 表の外の規則（ガイド本文の箇条など） |
| `rules.json` | できあがった規則の一覧 |
| `表記ルール.md` | 同じ規則を文章にしたもの（自分の AI に原稿と一緒に渡す用） |
| `sample.txt` | 架空の店のサンプル原稿 |
| `test_engine.mjs` | 点検のテスト |
| `ai-worker/` | AI の中継（Cloudflare Workers。`lib.js` 定数とふるい・`index.js` 受け口・`prompt.js` 指示文・`test.mjs` 試験・`schema.sql` 回数とトークン数の表） |
| `docx_to_json.py` | 本部の返却版 docx を精度テスト用の JSON にする（テスト原稿は公開しない） |
| `DESIGN.md` | 実装で決めたこと |

## ガイドを更新したら

記者ガイドの正本（`munakata-desk/guide/`）が隣のフォルダにある前提です。

```bash
python3 build_rules.py
node test_engine.mjs
```

1. `build_rules.py` が「警告 0件」で終わること
2. `test_engine.mjs` が「失敗 0件」で終わること
3. `index.html` をブラウザで開き、［サンプル原稿］→［置き換えを全部反映］で「直す」が0件になること
4. `git push` で GitHub Pages に反映する

ガイドの表の行を「直す」から「確かめる」に変えたいとき、正規表現を直したいときは `overrides.tsv` の行を書き換えます。

## AI の添削（`ai-worker/`）

- モデル：Claude Sonnet 5.5（`claude-sonnet-5-5`）・effort low。断られた時だけ Sonnet 5 で続ける（server-side fallback）
- 歯止め：合言葉（SHA-256 で比較）／1日10回（日本時間・全員の合計。課金されなかった失敗は返す。`wrangler.jsonc` の DAILY_LIMIT を変えるときは、`template.html` の「1日10回」「上限（10回）」の文も直す）／月の見込み額が4ドルに届いたら呼ぶ前に止める（D1 `uses` のトークン数×単価）／原稿3,000字・出力12,000トークン。Anthropic Console の支出上限は月5ドル、支払い方法は登録していない
- 費用（12/2 の試験・原稿14本×3回）：1本 約0.02ドル（最大0.027ドル）・平均約9秒。月20本で約0.5ドル
- クレジットが切れた時（Console に残高が無い時）：中継は「今月の AI の上限額に達しました。デスクに連絡してください。」を出し、その回の枠を返す。表の点検はそのまま使える
- 原稿・答え・合言葉は保存も記録もしない（ログは件数とトークン数だけ）

```bash
cd ai-worker
node test.mjs                 # 偽の Anthropic・偽の D1 で試験（失敗 0件）
npx wrangler deploy --dry-run # 組み立てだけ
```

初めて公開するとき（D1 を作る・deploy・鍵を入れる）：

```bash
npx wrangler d1 create munakei-checker-ai          # 出た database_id を wrangler.jsonc に書く
npx wrangler d1 execute munakei-checker-ai --remote --file schema.sql
npx wrangler deploy
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put PASSPHRASE
```

指示文（`prompt.js`）を変えたら、`node test.mjs` のあと、手元の `npx wrangler dev`（鍵は `.dev.vars`・公開しない）で過去の原稿を流して確かめる。試験の数字は `DESIGN.md`。

## 公開リポジトリに入れないもの

- 未公開の原稿・本部の返却版（`_test/` に置き、`.gitignore` で除外）
- 本部のコメントの引用（`build_rules.py` が理由の文から消し、残っていれば警告を出す）
- パスワード・ID の類（`ai-worker/.dev.vars` も `.gitignore` で除外）

## 精度（12/2）
本部の返却版243本（直し4,757か所）との突き合わせ：記者向けは本部の直しの18.4%を拾い、光った指摘の40.6%が本部も直した所（デスク向けは22.9%・34.7%）。規則は313本。測り方は `test_engine.mjs` の (3)、見直しの経緯は `DESIGN.md`。
