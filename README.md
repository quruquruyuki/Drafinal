# 推敲（Suikou）

文章を貼り付け・Notionのページ・ファイル（.txt / .md / .docx）から読み込み、AIが出した直し案を1件ずつ「採用／見送り／あとで／指示して作り直す」で選んで仕上げるアプリ。

- 直し案はカードで表示（diff／直す前／直した後）。理由つき
- 見送りの理由は端末に覚えておき、次からの直し案に反映（メニューからリセット可）
- 長い文章は分けて並行して作成。できた分から選び始められる。全文は文脈としてAIに渡す
- 完成文はコピー・.txt/.md で保存・Notionに書き戻す（読み込んだページの、直したブロックだけ）・Notionの「Claude連携」に新規保存（ジャンル・要約つき）
- 途中の状態は端末に保存。閉じても「続きから」で再開
- **メールの見直し**：送る前のメールを貼り、宛先（医師・薬剤部・院内スタッフ・社内の上司・同僚・その他）を選ぶと、敬語の崩れ・失礼に見える言い方・長すぎる所・誤字に色分けの印と直し案。1件ずつ「直す／直さない」を切り替えて、直した全文をコピー。貼った文面はどこにも保存しない（関数 `mail_check`）

## しくみ

- 画面：`index.html`（GitHub Pages）
- Edge Function：`supabase/functions/suikou`（quruquruyuki's Project）
  - Secrets：ANTHROPIC_API_KEY / NOTION_API_KEY / ALLOWED_EMAIL（ほかのアプリと共用）
  - AIモデル：共通設定 `suikou/review_model`・`review_model_hq`・`revise_model`
- ログイン：Supabase のメール＋パスワード（ALLOWED_EMAIL のアカウントだけ使える）

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
