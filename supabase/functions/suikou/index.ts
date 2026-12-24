// 推敲アプリ（Suikou）用 Edge Function
// action:
//   review        … 文章の一部（chunk）について直し案を作る。全文は文脈として渡す（プロンプトキャッシュ）
//   revise        … 1件の直し案を、指示どおりに作り直す
//   notion_load   … NotionページのURLから本文（テキストのブロック）を読む
//   notion_write  … 直したブロックだけ Notion に書き戻す
//   notion_new    … 完成文を「Claude連携」DBに新しいページとして保存（ジャンル・要約つき）
//   mail_check    … 送る前のメールを見て、敬語の崩れ・失礼に見える言い方・長すぎる所に印と直し案（文面は保存しない）
//
// 使う Secrets（ほかのアプリと共用）: ANTHROPIC_API_KEY / NOTION_API_KEY / ALLOWED_EMAIL
// AIモデルは共通設定（app_settings: suikou/review_model, review_model_hq, revise_model）から読む

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const ANTHROPIC_API_KEY = env("ANTHROPIC_API_KEY", "CLAUDE_API_KEY");
const NOTION_API_KEY = env("NOTION_API_KEY", "NOTION_KEY", "NOTION_TOKEN");
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const NOTION_VERSION = "2022-06-28";
const SAVE_DB = "3c485790240680f09a2fceb35a0fd9e1"; // Claude連携

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

// ── ログイン中のユーザーが ALLOWED_EMAIL 本人か ──
async function isAllowedUser(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: ANON } });
  if (!r.ok) return false;
  const u = await r.json();
  const allowed = (env("ALLOWED_EMAIL")).toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  return !!u.email && allowed.includes(String(u.email).toLowerCase());
}

// ── 共通設定（1分キャッシュ）──
let settingsCache: { at: number; map: Record<string, unknown> } | null = null;
async function appSettings(): Promise<Record<string, unknown>> {
  if (settingsCache && Date.now() - settingsCache.at < 60_000) return settingsCache.map;
  const map: Record<string, unknown> = {};
  try {
    const q = `select=app,key,value&app=in.${encodeURIComponent('("global","suikou")')}`;
    const r = await fetch(`${SB_URL}/rest/v1/app_settings?${q}`, { headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` } });
    if (r.ok) for (const row of await r.json()) map[row.app === "global" ? `global.${row.key}` : row.key] = row.value;
  } catch (e) { console.error("app_settings", e); }
  settingsCache = { at: Date.now(), map };
  return map;
}
async function setting(key: string, fallback: string) {
  const v = (await appSettings())[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// 料金（円）。料金表は USD／100万トークン
// deno-lint-ignore no-explicit-any
async function costYen(model: string, u: any) {
  const s = await appSettings();
  // deno-lint-ignore no-explicit-any
  const p = ((s["global.prices"] ?? {}) as any)[model];
  const rate = Number(s["global.usd_jpy"]) || 155;
  if (!p || !u) return null;
  const usd = ((u.input_tokens ?? 0) * p.in + (u.cache_creation_input_tokens ?? 0) * p.in * 1.25 +
    (u.cache_read_input_tokens ?? 0) * p.in * 0.1 + (u.output_tokens ?? 0) * p.out) / 1e6;
  return usd * rate;
}

// ── Claude ──
// deno-lint-ignore no-explicit-any
async function claude(body: any) {
  if (!ANTHROPIC_API_KEY) throw new HttpError(500, "ANTHROPIC_API_KEY が設定されていません");
  let last = "";
  for (let i = 0; i < 4; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.ok) return await r.json();
    last = await r.text();
    if (r.status === 429 || r.status === 529 || r.status >= 500) { await new Promise((res) => setTimeout(res, 2 ** i * 1500)); continue; }
    throw new HttpError(502, `AIのエラー (${r.status}): ${last.slice(0, 300)}`);
  }
  throw new HttpError(502, "AIが混み合っています。少し待ってもう一度お試しください");
}
// deno-lint-ignore no-explicit-any
const toolInput = (res: any) => res.content?.find((c: any) => c.type === "tool_use")?.input ?? {};

const GENRES: Record<string, string> = {
  work: "仕事の文書（報告書・メール・セミナー案内など）。結論が先に来るか、曖昧な表現や二重の意味に取れる箇所がないか、敬語・社外向けの言い回しが適切かを重視する。",
  paper: "論文・解説文。用語の初出での説明・訳語の併記、用語と表記の統一、主張と根拠のつながり、曖昧な指示語、章や節の対応（本文とチェックリスト等の整合）を重視する。",
  essay: "日記・エッセイ。書き手の文体・語り口・感情の温度は残し、読みにくさ・誤字・意味の通りにくい箇所だけを最小限に直す。きれいに整えすぎない。",
  sns: "ブログ・SNS投稿。冒頭で引きつけるか、一文が長すぎないか、伝わりやすさとテンポ、余計な前置きを重視する。くだけた口調は活かす。",
};
const CATEGORIES = ["誤字脱字", "表記ゆれ", "語の説明不足", "冗長", "文のねじれ", "つながり", "曖昧", "読みやすさ", "言い回し", "敬語", "整合性", "事実の確認"];

// deno-lint-ignore no-explicit-any
function systemBlocks(doc: string, genre: string, policy: string, prefs: any[]) {
  const prefText = (prefs ?? []).slice(-30).map((p) =>
    `- 「${String(p.before ?? "").slice(0, 60)}」→「${String(p.after ?? "").slice(0, 60)}」は見送られた（理由: ${[p.reason, p.note].filter(Boolean).join("／") || "なし"}）`
  ).join("\n");
  const rules = `あなたは日本語の文章の推敲を手伝う、腕のいい編集者です。
書き手が1件ずつ「採用」か「見送り」を選べるよう、小さく独立した直し案を出します。

# 文章の種類
${GENRES[genre] ?? GENRES.work}

# 直し案の出し方
- 1件は1か所の小さな直し。before は文章中にそのまま存在する文字列（一字一句同じ、改行をまたがない）。同じ文字列が複数あるときは前後を含めて一意にする。before は短く、直す部分＋最小限の前後にとどめる（長くても1文）。
- after は before を置き換える文字列。直さない部分は before と同じにする。
- 意味を変えない。書き手の言いたいことを勝手に足さない。事実が怪しいときは直さず「事実の確認」として指摘し、after は before と同じ表現にしてもよいが、その場合は確認を促す注記を（）で添えた after にする。
- title は「何をどうするか」を短く（例：本書初出のLimitationsに「研究の限界」を補う）。30字程度まで。
- reason は、なぜ直すのかを文章全体の文脈を踏まえて1〜2文で。ほかの箇所との関係があればそれに触れる。
- category は次から選ぶ：${CATEGORIES.join("・")}
- 好みの問題にすぎない細かすぎる直しは出さない。重要なものから、指定された部分の中で必要なだけ出す（多くても20件）。直す必要がなければ0件でよい。
- 出す順番は、文章に出てくる順。${policy ? `\n\n# 書き手からの方針\n${policy}` : ""}${prefText ? `\n\n# これまでに書き手が見送った直し（同じ傾向の直しは出さない）\n${prefText}` : ""}`;
  return [
    { type: "text", text: rules },
    { type: "text", text: `# 文章全体（文脈として読む）\n<document>\n${doc}\n</document>`, cache_control: { type: "ephemeral" } },
  ];
}

const SUGGEST_TOOL = {
  name: "suggestions",
  description: "直し案の一覧を返す",
  input_schema: {
    type: "object",
    properties: {
      suggestions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            category: { type: "string" },
            title: { type: "string" },
            before: { type: "string" },
            after: { type: "string" },
            reason: { type: "string" },
          },
          required: ["category", "title", "before", "after", "reason"],
        },
      },
    },
    required: ["suggestions"],
  },
};

// deno-lint-ignore no-explicit-any
async function review(b: any) {
  const doc = String(b.doc ?? "");
  const chunk = String(b.chunk ?? "");
  if (!doc || !chunk) throw new HttpError(400, "文章がありません");
  if (doc.length > 80000) throw new HttpError(400, "文章が長すぎます（8万字まで）");
  const model = b.hq ? await setting("review_model_hq", "claude-opus-5-5") : await setting("review_model", "claude-sonnet-5-5");
  const res = await claude({
    model,
    max_tokens: 12000,
    system: systemBlocks(doc, b.genre, String(b.policy ?? "").slice(0, 2000), b.prefs),
    tools: [SUGGEST_TOOL],
    tool_choice: { type: "tool", name: "suggestions" },
    messages: [{
      role: "user",
      content: `文章全体のうち、次の部分（第${b.part ?? 1}/${b.parts ?? 1}部分）について直し案を出してください。before はこの部分の中から取ってください。\n<part>\n${chunk}\n</part>`,
    }],
  });
  // deno-lint-ignore no-explicit-any
  const raw: any[] = toolInput(res).suggestions ?? [];
  // before が部分の中にあるものだけ。文章の順に、重ならないように位置を決める
  // deno-lint-ignore no-explicit-any
  const out: any[] = [];
  let from = 0;
  for (const s of raw) {
    const before = String(s.before ?? ""), after = String(s.after ?? "");
    if (!before || before === after) continue;
    let at = chunk.indexOf(before, from);
    if (at < 0) at = chunk.indexOf(before);
    if (at < 0) continue;
    const end = at + before.length;
    if (out.some((o) => at < o.end && end > o.start)) continue;
    out.push({ start: at, end, before, after, title: String(s.title ?? ""), reason: String(s.reason ?? ""), category: String(s.category ?? "") });
    from = end;
  }
  out.sort((a, b2) => a.start - b2.start);
  return { suggestions: out, model, yen: await costYen(model, res.usage) };
}

// deno-lint-ignore no-explicit-any
async function revise(b: any) {
  const model = await setting("revise_model", "claude-sonnet-5-5");
  const para = String(b.paragraph ?? "");
  const res = await claude({
    model,
    max_tokens: 3000,
    system: systemBlocks(String(b.doc ?? para), b.genre, String(b.policy ?? ""), []),
    tools: [{ ...SUGGEST_TOOL, description: "作り直した直し案を1件だけ返す" }],
    tool_choice: { type: "tool", name: "suggestions" },
    messages: [{
      role: "user",
      content: `次の直し案を、書き手の指示に合わせて1件だけ作り直してください。before は下の段落の中にそのまま存在する文字列にしてください（範囲を広げても狭めてもよい）。

<paragraph>
${para}
</paragraph>

いまの直し案:
- before: ${b.before}
- after: ${b.after}
- 理由: ${b.reason}

書き手の指示: ${b.instruction}`,
    }],
  });
  const s = (toolInput(res).suggestions ?? [])[0];
  if (!s?.before || para.indexOf(s.before) < 0) throw new HttpError(502, "うまく作り直せませんでした。指示を変えてもう一度お試しください");
  return {
    suggestion: { before: s.before, after: s.after, title: s.title, reason: s.reason, category: s.category, offset: para.indexOf(s.before) },
    yen: await costYen(model, res.usage),
  };
}


// ── メールの見直し（送る前の最後のチェック）──
const MAIL_TO: Record<string, string> = {
  doctor: "病院・クリニックの医師（院外の先生）。製薬会社のMRから見て、最も丁寧な敬語が必要な相手。忙しいので短く、用件が最初に分かることが大事。",
  pharmacy: "病院の薬剤部（薬剤部長・薬剤師）。丁寧な敬語で、正確さと用件の分かりやすさが大事。",
  staff: "病院の看護師・栄養士・事務など院内スタッフ。丁寧だが、かしこまりすぎない言い方でよい。",
  boss: "社内の上司（所長・課長・支店長など）。社内向けの丁寧語・謙譲語。結論と相談したいことが最初に分かることが大事。",
  colleague: "社内の同僚・後輩。です・ます調の丁寧語でよく、二重敬語やかしこまりすぎはかえって不自然。",
  other: "社外の取引先など。一般的なビジネスメールの敬語。",
};
const MAIL_KINDS = ["敬語", "失礼", "長い", "その他"];
const MAIL_TOOL = {
  name: "mail_review",
  description: "メールの見直し結果を返す",
  input_schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "全体のひとこと（1文。例：敬語はおおむね良く、2文目が長いので分けると読みやすい）" },
      overall: { type: "array", items: { type: "string" }, description: "文面の1か所に印をつけられない、全体への指摘（件名・宛名・結びがない、用件が最後まで分からない、全体が長い、など）。なければ空" },
      issues: {
        type: "array",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: MAIL_KINDS },
            before: { type: "string" },
            after: { type: "string" },
            reason: { type: "string" },
          },
          required: ["kind", "before", "after", "reason"],
        },
      },
    },
    required: ["summary", "overall", "issues"],
  },
};

// deno-lint-ignore no-explicit-any
async function mailCheck(b: any) {
  const text = String(b.text ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) throw new HttpError(400, "メールの文面がありません");
  if (text.length > 8000) throw new HttpError(400, "長すぎます（8,000字まで）");
  const to = MAIL_TO[String(b.to)] ? String(b.to) : "doctor";
  const note = String(b.note ?? "").slice(0, 500);
  const model = b.hq ? await setting("review_model_hq", "claude-opus-5-5") : await setting("review_model", "claude-sonnet-5-5");
  const system = `あなたは、製薬会社のMR（医薬情報担当者）が送るメールを、送る前に見直す編集者です。
書き手が一つずつ「直す・直さない」を選べるよう、小さく独立した直し案を出します。

# 宛先
${MAIL_TO[to]}${note ? `\n書き手からのひとこと：${note}` : ""}

# 見るところ（kind）
- 敬語：二重敬語（おっしゃられる・拝見させていただく等）、尊敬語と謙譲語の取り違え（「ご覧になられ」「参られる」「伺ってください」等）、「させていただく」の多用、「了解しました」「ご苦労様です」など相手によっては失礼になる言葉、宛先に対して丁寧さが足りない・逆に過剰な所。
- 失礼：命令や催促に聞こえる言い方、相手の判断を決めつける言い方、恩着せがましく見える言い方、言い訳が長い所、くだけすぎた言葉、相手の時間への配慮がない頼み方。言いたい内容は残し、角が立たない言い方にする。
- 長い：一文が長すぎて読みにくい所（目安：60字を超え、読点が多い文）や、同じことのくり返し・不要な前置き。分ける・削る。
- その他：誤字脱字、変換ミス、数字や日時の書き方の不統一など、送る前に直したほうがよい所だけ。

# 直し案の出し方
- before は文面にそのまま存在する文字列（一字一句同じ、改行をまたがない）。同じ文字列が複数あるときは前後を含めて一意にする。before は直す部分＋最小限の前後にとどめる（「長い」は1文まるごとでよい）。
- after は before を置き換える文字列。意味や事実（日時・数字・薬の名前・お願いの中身）は変えない。書き手の言いたいことを勝手に足さない。
- reason は、なぜ直すのかを1文で。宛先にとってどう読めるかに触れる。
- 好みの問題にすぎない細かすぎる直しは出さない。直す必要がなければ issues は空でよい。多くても15件。出す順番は文面に出てくる順。
- 文面の1か所に印をつけられない指摘（件名がない、結びのあいさつがない、用件が最後まで分からない、全体が長い等）は overall に短く書く。`;
  const res = await claude({
    model,
    max_tokens: 6000,
    system,
    tools: [MAIL_TOOL],
    tool_choice: { type: "tool", name: "mail_review" },
    messages: [{ role: "user", content: `次のメールを見直してください。\n<mail>\n${text}\n</mail>` }],
  });
  const t = toolInput(res);
  // deno-lint-ignore no-explicit-any
  const raw: any[] = t.issues ?? [];
  // deno-lint-ignore no-explicit-any
  const out: any[] = [];
  let from = 0;
  for (const s of raw) {
    const before = String(s.before ?? ""), after = String(s.after ?? "");
    if (!before || before === after) continue;
    let at = text.indexOf(before, from);
    if (at < 0) at = text.indexOf(before);
    if (at < 0) continue;
    const end = at + before.length;
    if (out.some((o) => at < o.end && end > o.start)) continue;
    const kind = MAIL_KINDS.includes(String(s.kind)) ? String(s.kind) : "その他";
    out.push({ start: at, end, before, after, kind, reason: String(s.reason ?? "") });
    from = end;
  }
  out.sort((a, b2) => a.start - b2.start);
  return {
    summary: String(t.summary ?? ""),
    overall: (t.overall ?? []).map(String).filter(Boolean).slice(0, 6),
    issues: out, model, yen: await costYen(model, res.usage),
  };
}

// ── Notion ──
async function notion(path: string, method = "GET", body?: unknown) {
  if (!NOTION_API_KEY) throw new HttpError(500, "NOTION_API_KEY が設定されていません");
  for (let i = 0; i < 4; i++) {
    const r = await fetch(`https://api.notion.com/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${NOTION_API_KEY}`, "Content-Type": "application/json", "Notion-Version": NOTION_VERSION },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.ok) return await r.json();
    const t = await r.text();
    if (r.status === 429 || r.status >= 500) { await new Promise((res) => setTimeout(res, 2 ** i * 600)); continue; }
    if (r.status === 404) throw new HttpError(404, "Notionのページが見つかりません。ページの「…」→「接続」から、このアプリのインテグレーションを追加してください");
    throw new HttpError(502, `Notionのエラー (${r.status}): ${t.slice(0, 300)}`);
  }
  throw new HttpError(502, "Notionが混み合っています");
}
// deno-lint-ignore no-explicit-any
const plain = (rt: any[] = []) => rt.map((t) => t.plain_text ?? "").join("");
function pageIdFrom(s: string) {
  const m = String(s).replace(/-/g, "").match(/([0-9a-f]{32})(?:[?#].*)?$/i) ?? String(s).replace(/-/g, "").match(/([0-9a-f]{32})/i);
  if (!m) throw new HttpError(400, "NotionのページURLが正しくありません");
  return m[1];
}
const TEXT_TYPES = new Set(["paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item", "numbered_list_item", "quote", "callout", "to_do", "toggle"]);

// deno-lint-ignore no-explicit-any
async function children(id: string, depth: number, out: any[]) {
  let cursor: string | undefined;
  do {
    const d = await notion(`/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    for (const bl of d.results) {
      if (TEXT_TYPES.has(bl.type)) {
        const rt = bl[bl.type]?.rich_text ?? [];
        const text = plain(rt);
        // deno-lint-ignore no-explicit-any
        const styled = rt.some((t: any) => t.type !== "text" || t.href || Object.entries(t.annotations ?? {}).some(([k, v]) => k === "color" ? v !== "default" : v));
        if (text.trim()) out.push({ id: bl.id, type: bl.type, text, styled, depth });
      }
      if (bl.has_children && depth < 3 && bl.type !== "child_page" && bl.type !== "child_database" && bl.type !== "synced_block") {
        await children(bl.id, depth + 1, out);
      }
    }
    cursor = d.has_more ? d.next_cursor : undefined;
  } while (cursor && out.length < 2000);
}

// deno-lint-ignore no-explicit-any
async function notionLoad(b: any) {
  const id = pageIdFrom(b.url);
  const page = await notion(`/pages/${id}`);
  // deno-lint-ignore no-explicit-any
  const titleProp = Object.values(page.properties ?? {}).find((p: any) => p.type === "title") as any;
  // deno-lint-ignore no-explicit-any
  const blocks: any[] = [];
  await children(id, 0, blocks);
  if (!blocks.length) throw new HttpError(400, "このページには推敲できる文章が見つかりませんでした");
  return { pageId: id, url: page.url, title: plain(titleProp?.title) || "（無題）", blocks };
}

const rich = (text: string) => {
  const parts = [];
  for (let i = 0; i < text.length; i += 1900) parts.push({ type: "text", text: { content: text.slice(i, i + 1900) } });
  return parts.length ? parts : [{ type: "text", text: { content: "" } }];
};

// deno-lint-ignore no-explicit-any
async function notionWrite(b: any) {
  // deno-lint-ignore no-explicit-any
  const items: any[] = b.blocks ?? [];
  let done = 0;
  for (const it of items) {
    if (!TEXT_TYPES.has(it.type)) continue;
    await notion(`/blocks/${String(it.id)}`, "PATCH", { [it.type]: { rich_text: rich(String(it.text ?? "")) } });
    done++;
  }
  return { updated: done };
}

// deno-lint-ignore no-explicit-any
async function notionNew(b: any) {
  const text = String(b.text ?? "");
  const model = await setting("revise_model", "claude-sonnet-5-5");
  const res = await claude({
    model,
    max_tokens: 800,
    tools: [{
      name: "meta", description: "保存用の情報",
      input_schema: { type: "object", properties: { title: { type: "string" }, genre: { type: "string" }, summary: { type: "string" } }, required: ["title", "genre", "summary"] },
    }],
    tool_choice: { type: "tool", name: "meta" },
    messages: [{ role: "user", content: `次の文章をNotionに保存します。title（30字以内。指定があればそれを使う: ${b.title || "なし"}）、genre（短い分類。例：仕事の文書／論文・解説／日記／エッセイ／ブログ・SNS）、summary（2〜3文の要約）を作ってください。\n\n${text.slice(0, 20000)}` }],
  });
  const m = toolInput(res);
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  // 段落ごとにブロックへ（Notion は1回100ブロックまで）
  const paras = text.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  // deno-lint-ignore no-explicit-any
  const blocks: any[] = paras.map((p) => ({ object: "block", type: "paragraph", paragraph: { rich_text: rich(p) } }));
  const page = await notion("/pages", "POST", {
    parent: { database_id: SAVE_DB },
    properties: {
      "名前": { title: rich(String(m.title || b.title || "推敲した文章").slice(0, 200)) },
      "日付": { date: { start: today } },
      "ジャンル": { rich_text: rich(String(m.genre ?? "")) },
      "要約": { rich_text: rich(String(m.summary ?? "")) },
    },
    children: blocks.slice(0, 100),
  });
  for (let i = 100; i < blocks.length; i += 100) {
    await notion(`/blocks/${page.id}/children`, "PATCH", { children: blocks.slice(i, i + 100) });
  }
  return { url: page.url, title: m.title, yen: await costYen(model, res.usage) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  if (!(await isAllowedUser(req))) return json({ error: "ログインし直してください" }, 401);
  try {
    const b = await req.json().catch(() => ({}));
    switch (b.action) {
      case "review": return json(await review(b));
      case "revise": return json(await revise(b));
      case "notion_load": return json(await notionLoad(b));
      case "notion_write": return json(await notionWrite(b));
      case "notion_new": return json(await notionNew(b));
      case "mail_check": return json(await mailCheck(b));
      case "ping": return json({ ok: true });
    }
    return json({ error: "不明な処理" }, 400);
  } catch (e) {
    const st = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: String((e as Error).message ?? e) }, st);
  }
});
