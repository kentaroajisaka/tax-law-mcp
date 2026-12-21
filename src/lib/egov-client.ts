/**
 * e-Gov 法令API v2 クライアント
 * https://laws.e-gov.go.jp/api/2/swagger-ui
 *
 * takurot版を参考にレート制限を実装
 */

import { lawDataCache, lawSearchCache, lawRevisionsCache, lawArticleCache } from './cache.js';
import type { EgovLawSearchResult, EgovLawData, EgovKeywordSearchItem, EgovNode, EgovRevisionInfo } from './types.js';
import { resolveLawName } from './law-registry.js';
import { extractLawTitle } from './egov-parser.js';
import { NotFoundError } from './errors.js';
import { parseLawXml, lawInfoFromXml } from './egov-xml.js';

const EGOV_API_BASE = 'https://laws.e-gov.go.jp/api/2';
const MIN_REQUEST_INTERVAL_MS = 200; // 5 req/sec (takurot版参考)

let lastRequestTime = 0;
let rateLimitChain: Promise<void> = Promise.resolve();

/**
 * レート制限: 前回リクエストから最低200ms空ける。
 * 並行に呼ばれても順番に間隔をあけるよう、待ちを1本の Promise の鎖につなぐ。
 */
function rateLimit(): Promise<void> {
  const next = rateLimitChain.then(async () => {
    const elapsed = Date.now() - lastRequestTime;
    if (elapsed < MIN_REQUEST_INTERVAL_MS) {
      await new Promise(resolve => setTimeout(resolve, MIN_REQUEST_INTERVAL_MS - elapsed));
    }
    lastRequestTime = Date.now();
  });
  rateLimitChain = next;
  return next;
}

/**
 * 法令名を比較用に正規化する
 * 全角/半角、句読点、括弧、空白を取り除き、完全一致・前方一致の比較に使う
 * 入力が undefined/null/空文字の場合は空文字を返す(防御的)。
 */
function normalizeLawTitle(s: string | undefined | null): string {
  if (!s) return '';
  return s
    // 全角英数→半角
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    // 句読点・括弧・中黒・空白の除去
    .replace(/[\s、，,。．・「」『』（）()【】［］\[\]]/g, '')
    .toLowerCase();
}

/** 検索結果の法令名（改正履歴時点・現時点の両方） */
function titlesOf(r: EgovLawSearchResult): string[] {
  return [r.revision_info?.law_title, r.current_revision_info?.law_title]
    .filter((t): t is string => !!t);
}

/** 検索結果の法令略称（e-Govではカンマ区切りで複数入る） */
function abbrevsOf(r: EgovLawSearchResult): string[] {
  return [r.revision_info?.abbrev, r.current_revision_info?.abbrev]
    .filter((a): a is string => !!a)
    .flatMap(a => a.split(/[,，、]/))
    .map(a => a.trim())
    .filter(a => a.length > 0);
}

/** 廃止・失効していない法令か */
function isInForce(r: EgovLawSearchResult): boolean {
  const status = r.revision_info?.repeal_status ?? r.current_revision_info?.repeal_status;
  return !status || status === 'None';
}

/**
 * 法令名の一致度（小さいほど良い）
 * 0=法令名完全一致, 1=略称完全一致, 2=法令名前方一致, 3=部分一致（検索APIのヒット）
 */
export function lawMatchRank(r: EgovLawSearchResult, query: string): number {
  const q = normalizeLawTitle(query);
  const titles = titlesOf(r).map(normalizeLawTitle);
  if (titles.some(t => t === q)) return 0;
  if (abbrevsOf(r).map(normalizeLawTitle).some(a => a === q)) return 1;
  if (titles.some(t => t.startsWith(q))) return 2;
  return 3;
}

/** 検索結果を「一致度 → 現行優先 → 法令名が短い順 → law_id順」に並べ替える */
export function rankLawSearchResults(results: EgovLawSearchResult[], query: string): EgovLawSearchResult[] {
  const titleLength = (r: EgovLawSearchResult) => (titlesOf(r)[0] ?? '').length;
  return [...results].sort((a, b) =>
    lawMatchRank(a, query) - lawMatchRank(b, query)
    || Number(isInForce(b)) - Number(isInForce(a))
    || titleLength(a) - titleLength(b)
    || a.law_info.law_id.localeCompare(b.law_info.law_id)
  );
}

/**
 * e-Gov の law_id 形式かどうかを判定する
 *
 * law_id は「元号年3桁 + 法令種別を表す12文字」の全15文字。種別部分の形は一様ではなく、
 * v2 API から実データ401件を抽出して確認できただけでも以下の形がある:
 *   340AC0000000033 (法律)   340CO0000000096 (政令)   105DF0000000337 (太政官布告)
 *   340M50000040011 (府省令) 348RJNJ10004000 (規則)   416M60001FCA002 (府省令・英字混在)
 *   321CONSTITUTION (日本国憲法)
 * 種別コードを列挙する方式だと新しい形式を取りこぼすため(旧実装の /^\d{15}$/ は英字を含む
 * 実データに一切マッチせず、law_id 直接指定が丸ごと死んでいた)、
 * 「3桁数字 + 英大文字始まりの英数字12文字」という構造だけで判定する。
 * 法令名は日本語なのでこのパターンには一致しない。
 */
const LAW_ID_PATTERN = /^\d{3}[A-Z][A-Z0-9]{11}$/;

export function isLawId(value: string): boolean {
  return LAW_ID_PATTERN.test(value);
}

/** 法令名解決のために名前検索で取ってくる候補数の上限 */
const RESOLVE_CANDIDATE_LIMIT = 500;

/**
 * 法令名・略称・law_id から law_id を解決する
 *
 * 略称表 → law_id 直接指定 → e-Gov 法令名検索（法令名・略称の完全一致のみ採用）の順。
 * 完全一致がなければ別の法令に化けさせず NotFoundError（候補つき）を投げる。
 */
export async function resolveLawId(lawNameOrId: string): Promise<string> {
  const input = lawNameOrId.trim();
  const { name, lawId: registeredId } = resolveLawName(input);
  if (registeredId) return registeredId;
  // law_id 形式ならそのまま使う(プリセット未登録の法令はこの経路で取得できる)
  if (isLawId(input)) return input;

  const candidates = await searchLaws(name, RESOLVE_CANDIDATE_LIMIT);
  const exact = rankLawSearchResults(candidates, name).filter(r => lawMatchRank(r, name) <= 1);
  if (exact.length > 0) {
    return exact[0].law_info.law_id;
  }

  if (candidates.length === 0) {
    throw new NotFoundError(`法令が見つかりません: "${name}"`);
  }
  const suggestions = rankLawSearchResults(candidates, name)
    .slice(0, 5)
    .map(r => `${titlesOf(r)[0] ?? r.law_info.law_id}（${r.law_info.law_id}）`);
  throw new NotFoundError(
    `法令が見つかりません: "${name}"（法令名・略称の完全一致なし）。候補: ${suggestions.join('、')}。正式名称か law_id で指定してください。`
  );
}

/** 日本時間の今日（YYYY-MM-DD） */
export function todayInJapan(now: Date = new Date()): string {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** law_data・law_file に付ける asof の問い合わせ（先頭に &）。asof が無ければ空 */
function asofQuery(asof?: string): string {
  return asof ? `&asof=${encodeURIComponent(asof)}` : '';
}

/**
 * 法令名またはlaw_idから法令全文を取得
 */
export async function fetchLawData(lawNameOrId: string, asof?: string): Promise<{
  data: EgovLawData;
  lawId: string;
  lawTitle: string;
}> {
  const lawId = await resolveLawId(lawNameOrId);

  // キャッシュチェック（版の指定日ごとに分ける）。asof なしは「今日の版」なので日本時間の日付で分け、
  // 日付をまたいだ後に前日の版を返さないようにする（1月1日・4月1日施行の改正）
  const cacheKey = `${lawId}|${asof ?? `today:${todayInJapan()}`}`;
  const cached = lawDataCache.get(cacheKey);
  if (cached) {
    const data = JSON.parse(cached) as EgovLawData;
    return { data, lawId, lawTitle: extractLawTitle(data) };
  }

  // e-Gov API v2 から取得
  await rateLimit();
  // response_format=json を明示する。付けないと、Accept: application/json でも XML が返ることがある
  // （2026-12-14 地方税法。gzip で取ったときだけ XML になった。e-Gov 側のキャッシュの違いとみられる）
  // asof を付けないと e-Gov は「今日の時点で施行中の版」を返す（公布済み・未施行の改正は入らない）
  const url = `${EGOV_API_BASE}/law_data/${lawId}?response_format=json${asofQuery(asof)}`;
  const res = await fetch(url, {
    headers: { 'Accept': 'application/json' },
  });

  let data: EgovLawData;
  if (res.ok) {
    data = lawDataFromBody(await res.text(), lawId);
  } else if (res.status === 404) {
    // /law_data が特定の法令だけ 404 を返すことがある（2026-12-14 法人税法施行令・健康保険法など）。XML 版・現行版の版IDで取り直す
    data = await fetchLawDataFallback(lawId, asof);
  } else {
    throw new Error(`e-Gov API エラー: ${res.status} ${res.statusText}`);
  }

  // キャッシュに保存
  lawDataCache.set(cacheKey, JSON.stringify(data));

  return { data, lawId, lawTitle: extractLawTitle(data) };
}

/**
 * /law_data の本文を EgovLawData にする。JSON のはずだが XML が返ってきたときも読む。
 */
function lawDataFromBody(body: string, lawId: string): EgovLawData {
  const head = body.trimStart();
  let data: EgovLawData;
  if (head.startsWith('{')) {
    try {
      data = JSON.parse(head) as EgovLawData;
    } catch {
      throw new Error('e-Gov APIのレスポンスが不正なJSONです');
    }
  } else if (/^<(\?xml|law_data_response|Law)[\s>]/.test(head)) {
    // e-Gov の障害時に HTML のお知らせが返ることがある（2026-12-14 に一時的に見た）。法令XMLの根だけを XML として読む
    data = lawDataFromXml(head, lawId);
  } else {
    throw new Error(`e-Gov API の応答を読めません (law_id: ${lawId})`);
  }
  if (data?.law_full_text?.tag !== 'Law') {
    throw new Error('e-Gov APIのレスポンス形式が不正です');
  }
  return data;
}

/**
 * 法令XMLを EgovLawData にする。/law_file/xml の <Law> そのものと、
 * /law_data の XML 版 <law_data_response>（中の law_full_text に <Law>）の両方を受け付ける。
 */
function lawDataFromXml(xml: string, lawId: string): EgovLawData {
  const root = parseLawXml(xml);
  let law: EgovNode | undefined = root.tag === 'Law' ? root : undefined;
  if (!law && root.tag === 'law_data_response') {
    const full = root.children?.find((c): c is EgovNode => typeof c !== 'string' && c.tag === 'law_full_text');
    law = full?.children?.find((c): c is EgovNode => typeof c !== 'string' && c.tag === 'Law');
  }
  if (!law) throw new Error(`e-Gov の法令XMLの形が想定と違います（根が <${root.tag}>）`);
  return { law_info: lawInfoFromXml(law, lawId), law_full_text: law };
}

async function fetchForLawData(url: string, accept: string): Promise<Response> {
  return fetch(url, { headers: { 'Accept': accept } });
}

/**
 * /law_data が 404 のときの取り直し。どれも 404（または現行版が見当たらない）なら法令が無いものとして扱う。
 * 404 以外の失敗は「無い」とせず、e-Gov のエラーとして返す。
 * 1. 同じ法令の XML 版（/law_file/xml）。2026-12-14 法人税法施行令は JSON だけ 404 で XML は取れた
 * 2. 版の一覧（/law_revisions）から現行版（asof があればその日に施行されている版）の版IDを探し、版IDで取る。
 *    2026-12-14 健康保険法・船員保険法は、既定の版だけ JSON も XML も 404 で、版IDを指定すると取れた
 */
async function fetchLawDataFallback(lawId: string, asof?: string): Promise<EgovLawData> {
  await rateLimit();
  const xmlUrl = `${EGOV_API_BASE}/law_file/xml/${lawId}${asof ? `?asof=${encodeURIComponent(asof)}` : ''}`;
  const xmlRes = await fetchForLawData(xmlUrl, 'application/xml');
  if (xmlRes.ok) return lawDataFromXml(await xmlRes.text(), lawId);
  if (xmlRes.status !== 404) throw new Error(`e-Gov API エラー: ${xmlRes.status} ${xmlRes.statusText}`);

  await rateLimit();
  const revRes = await fetchForLawData(`${EGOV_API_BASE}/law_revisions/${lawId}`, 'application/json');
  if (revRes.status === 404) throw new NotFoundError(`法令が見つかりません (law_id: ${lawId})`);
  if (!revRes.ok) throw new Error(`e-Gov API エラー: ${revRes.status} ${revRes.statusText}`);
  let revs: { revisions?: Partial<EgovRevisionInfo>[] };
  try {
    revs = await revRes.json();
  } catch {
    throw new Error('e-Gov APIのレスポンスが不正なJSONです（law_revisions）');
  }
  if (!Array.isArray(revs?.revisions)) throw new Error('e-Gov APIのレスポンス形式が不正です（law_revisions）');
  // 版の一覧は新しい版が先頭。asof があれば、施行日（予定日を含む）が asof 以前の最も新しい版を選ぶ
  const current = (asof
    ? revs.revisions.find((r) => {
        const date = r.amendment_enforcement_date ?? r.amendment_scheduled_enforcement_date;
        return !!r.law_revision_id && !!date && date <= asof;
      })
    : revs.revisions.find((r) => r.current_revision_status === 'CurrentEnforced' && r.law_revision_id)
  )?.law_revision_id;
  if (!current) throw new NotFoundError(`法令が見つかりません (law_id: ${lawId})`);

  await rateLimit();
  const byRev = await fetchForLawData(`${EGOV_API_BASE}/law_data/${encodeURIComponent(current)}?response_format=json`, 'application/json');
  if (byRev.ok) return lawDataFromBody(await byRev.text(), lawId);
  if (byRev.status !== 404) throw new Error(`e-Gov API エラー: ${byRev.status} ${byRev.statusText}`);
  await rateLimit();
  const byRevXml = await fetchForLawData(`${EGOV_API_BASE}/law_file/xml/${encodeURIComponent(current)}`, 'application/xml');
  if (byRevXml.ok) return lawDataFromXml(await byRevXml.text(), lawId);
  if (byRevXml.status !== 404) throw new Error(`e-Gov API エラー: ${byRevXml.status} ${byRevXml.statusText}`);
  throw new NotFoundError(`法令が見つかりません (law_id: ${lawId})`);
}

/**
 * 法令の改正履歴（版の一覧）を取得する。未施行（UnEnforced）の版も含む。
 * signal は改正チェックの期限などで使う。期限切れなら問い合わせ始めずに投げる。
 */
export async function fetchLawRevisions(lawId: string, signal?: AbortSignal): Promise<EgovRevisionInfo[]> {
  // 現行版（CurrentEnforced）は日付で変わるので、日本時間の日付ごとに分ける
  const cacheKey = `${lawId}|${todayInJapan()}`;
  const cached = lawRevisionsCache.get(cacheKey);
  if (cached) return JSON.parse(cached);

  await rateLimit();
  // レート制限の待ち時間の間に期限が切れていたら、新しい問い合わせは出さない
  signal?.throwIfAborted();
  const res = await fetch(`${EGOV_API_BASE}/law_revisions/${lawId}`, {
    headers: { 'Accept': 'application/json' },
    signal,
  });
  if (!res.ok) {
    throw new Error(`e-Gov API 改正履歴エラー: ${res.status} ${res.statusText}`);
  }
  const json = await res.json();
  const revisions = (json.revisions ?? []) as EgovRevisionInfo[];
  lawRevisionsCache.set(cacheKey, JSON.stringify(revisions));
  return revisions;
}

/** 条文番号を e-Gov の elm 指定（MainProvision-Article_69_4）に直す */
export function toArticleElm(normalizedArticleNum: string): string {
  return `MainProvision-Article_${normalizedArticleNum}`;
}

/** 条が存在しない版を表す印 */
export const ARTICLE_MISSING = '__ARTICLE_MISSING__';

/**
 * 特定の版（law_revision_id）から本則の1条だけを取得し、比較用の文字列で返す。
 * その版に条が無いときは ARTICLE_MISSING を返す。
 * signal は改正チェックの期限などで使う。期限切れなら問い合わせ始めずに投げる。
 */
export async function fetchArticleSnapshot(
  revisionId: string,
  normalizedArticleNum: string,
  signal?: AbortSignal,
): Promise<string> {
  const elm = toArticleElm(normalizedArticleNum);
  const cacheKey = `${revisionId}|${elm}`;
  const cached = lawArticleCache.get(cacheKey);
  if (cached !== undefined) return cached;

  await rateLimit();
  // レート制限の待ち時間の間に期限が切れていたら、残りの問い合わせは出さない
  signal?.throwIfAborted();
  const res = await fetch(
    `${EGOV_API_BASE}/law_data/${encodeURIComponent(revisionId)}?response_format=json&elm=${encodeURIComponent(elm)}`,
    { headers: { 'Accept': 'application/json' }, signal },
  );
  let snapshot: string;
  if (res.ok) {
    // JSON の本文（law_full_text）だけを比べる。XML が返った・本文が欠けたときは比べられないのでエラーにする
    // （呼び出し側で「確かめられず」になる。両版とも欠けて「変わらない」と誤って言わないため）
    const body = (await res.text()).trimStart();
    let full: unknown;
    try {
      full = body.startsWith('{') ? (JSON.parse(body) as { law_full_text?: unknown }).law_full_text : undefined;
    } catch {
      full = undefined;
    }
    // 指定した1条（<Article Num="42_4">）が返ったときだけ比べる。形が違う応答どうしを「変わらない」と言わない
    const node = full as { tag?: unknown; attr?: { Num?: unknown } } | null | undefined;
    if (!node || node.tag !== 'Article' || node.attr?.Num !== normalizedArticleNum) {
      throw new Error(`e-Gov API の1条分の応答を読めません (${revisionId})`);
    }
    snapshot = JSON.stringify(full);
  } else if (res.status === 400) {
    // 「要素（elm）に合致する要素が法令本文に存在しません」= その版にはこの条が無い
    const body = await res.text().catch(() => '');
    if (!body.includes('存在しません')) {
      throw new Error(`e-Gov API エラー: ${res.status} ${body.slice(0, 100)}`);
    }
    snapshot = ARTICLE_MISSING;
  } else if (res.status === 404) {
    // /law_data は法令によって版ごと 404 を返すことがある（2026-12-14 法人税法施行令・健康保険法）。
    // 条が無いとは言い切れないので「確かめられず」にする（呼び出し側で null 扱い）
    throw new Error(`e-Gov API エラー: 404 (${revisionId})`);
  } else {
    throw new Error(`e-Gov API エラー: ${res.status} ${res.statusText}`);
  }
  lawArticleCache.set(cacheKey, snapshot);
  return snapshot;
}

/**
 * 法令を法令名・略称（部分一致）で検索
 *
 * e-Gov v2 の /laws は `law_title` で絞り込む。`keyword` は /laws では無視され、
 * 全法令が law_id 順（明治の太政官布告から）で返ってくるので使わないこと。
 */
export async function searchLaws(
  title: string,
  limit: number = 10,
  lawType?: string
): Promise<EgovLawSearchResult[]> {
  const cacheKey = `title|${title}|${limit}|${lawType ?? ''}`;
  const cached = lawSearchCache.get(cacheKey);
  if (cached) {
    return JSON.parse(cached);
  }

  const params = new URLSearchParams({
    law_title: title,
    limit: String(limit),
    response_format: 'json',
  });
  if (lawType) {
    params.set('law_type', lawType);
  }

  await rateLimit();
  const url = `${EGOV_API_BASE}/laws?${params}`;
  const res = await fetch(url, {
    headers: { 'Accept': 'application/json' },
  });

  if (!res.ok) {
    throw new Error(`e-Gov API 検索エラー: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  const results = (json.laws ?? []) as EgovLawSearchResult[];

  lawSearchCache.set(cacheKey, JSON.stringify(results));

  return results;
}

/**
 * /keyword の limit は「返す法令数」ではなく「該当箇所の総数」（上限1000）。
 * sentences_limit で1法令1件に絞っても、絞る前の該当箇所数で枠を消費するため、
 * 頻出語だと少ない limit では1〜2法令しか返らない。上限で取ってから法令数で切る。
 */
const KEYWORD_HIT_LIMIT = 1000;

/**
 * 法令本文の全文検索（法令名で見つからないときの補助）
 * e-Gov v2 の /keyword を使う。1法令につき該当箇所1件だけ返す。
 */
export async function searchLawsFullText(
  keyword: string,
  limit: number = 10,
  lawType?: string
): Promise<EgovKeywordSearchItem[]> {
  const cacheKey = `fulltext|${keyword}|${limit}|${lawType ?? ''}`;
  const cached = lawSearchCache.get(cacheKey);
  if (cached) {
    return JSON.parse(cached);
  }

  const params = new URLSearchParams({
    keyword,
    limit: String(KEYWORD_HIT_LIMIT),
    sentences_limit: '1',
    sentence_text_size: '80',
    response_format: 'json',
  });
  if (lawType) {
    params.set('law_type', lawType);
  }

  await rateLimit();
  const url = `${EGOV_API_BASE}/keyword?${params}`;
  const res = await fetch(url, {
    headers: { 'Accept': 'application/json' },
  });

  if (!res.ok) {
    throw new Error(`e-Gov API 本文検索エラー: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  const items = ((json.items ?? []) as EgovKeywordSearchItem[]).slice(0, limit);

  lawSearchCache.set(cacheKey, JSON.stringify(items));

  return items;
}

/**
 * e-Gov の法令ページURLを生成
 */
export function getEgovUrl(lawId: string): string {
  return `https://laws.e-gov.go.jp/law/${lawId}`;
}
