-- 1日の回数とトークン数だけを持つ（原稿・答え・合言葉は持たない）。日付は日本時間。月の見込み額はトークン数の月計×単価（lib.js）
CREATE TABLE IF NOT EXISTS uses (
  day  TEXT PRIMARY KEY,          -- YYYY-MM-DD
  n    INTEGER NOT NULL DEFAULT 0, -- その日に AI を呼んだ回数（失敗は返す）
  tin  INTEGER NOT NULL DEFAULT 0, -- 入力トークン（キャッシュ外）
  tcw  INTEGER NOT NULL DEFAULT 0, -- キャッシュ書き込み
  tcr  INTEGER NOT NULL DEFAULT 0, -- キャッシュ読み
  tout INTEGER NOT NULL DEFAULT 0  -- 出力トークン（考える過程を含む）
);
