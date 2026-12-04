-- 1日の回数とトークン数だけを持つ（原稿・答え・合言葉は持たない）。日付は日本時間。月の見込み額はトークン数の月計×単価（lib.js）
CREATE TABLE IF NOT EXISTS uses (
  day  TEXT PRIMARY KEY,          -- YYYY-MM-DD
  n    INTEGER NOT NULL DEFAULT 0, -- その日に AI を呼んだ回数（失敗は返す）
  tin  INTEGER NOT NULL DEFAULT 0, -- 入力トークン（キャッシュ外）
  tcw  INTEGER NOT NULL DEFAULT 0, -- キャッシュ書き込み
  tcr  INTEGER NOT NULL DEFAULT 0, -- キャッシュ読み
  tout INTEGER NOT NULL DEFAULT 0  -- 出力トークン（考える過程を含む）
);

-- 記者・デスクからの使いやすさ・改善要望フォーム（原稿は持たない）
CREATE TABLE IF NOT EXISTS feedbacks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,       -- YYYY-MM-DDTHH:MM:SS+09:00 (JST)
  kind       TEXT NOT NULL,       -- 使いやすさ / ルール追加・修正 / 不具合 / その他
  body       TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT ''
);
