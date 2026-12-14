/**
 * e-Gov 法令API v2 の「法令名で探す」と「本文の言葉で探す」の共通部品。
 *
 * 法令MCP 8本（tax-law・labor-law・kaigo-law・medical・social-welfare・kigyounai-hoiku・
 * disability-law・construction）に同じ中身で置いている。直すときは8本とも同じに直すこと
 * （law-mcp-remote の取り込みで、8本の中身が揃っていないと止まる）。
 *
 * このファイルは各リポジトリの他のファイルに頼らない（型も自前で持つ）。
 *
 * 経緯（2026-12-14）:
 *   一部のMCPは /laws に `keyword=` を渡していた。/laws には keyword という引数が無く、
 *   e-Gov は黙って無視して全法令を law_id 順（明治の太政官布告から）に返す。
 *   そのため「租税特別措置」で探すと改暦ノ布告が先頭に並んでいた。
 *   法令名の検索は `law_title`（法令名・略称の部分一致）を使う。
 *   本文の言葉で探すのは別の口 /keyword（全文検索）を使う。
 */

const EGOV_API_BASE = 'https://laws.e-gov.go.jp/api/2';
const REQUEST_TIMEOUT_MS = 30_000;
const MIN_REQUEST_INTERVAL_MS = 200;

let lastRequestTime = 0;
async function rateLimit(): Promise<void> {
  const wait = lastRequestTime + MIN_REQUEST_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestTime = Date.now();
}

async function egovGet(path: string, params: URLSearchParams): Promise<{ status: number; json: any }> {
  await rateLimit();
  const url = `${EGOV_API_BASE}/${path}?${params}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'law-mcp (e-Gov API v2 client)' },
      signal: controller.signal,
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`e-Gov API がタイムアウトしました（${path}）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** e-Gov が「0件」を返したときのコード。エラーではなく空の結果として扱う */
function isNoResult(status: number, json: any): boolean {
  return status === 404 && json && String(json.code) === '404001';
}

// ---------------------------------------------------------------------------
// 法令名で探す（/laws?law_title=）
// ---------------------------------------------------------------------------

/** /laws の1件。各リポジトリの EgovLawSearchResult と同じ形 */
export interface LawTitleHit {
  law_info: { law_id: string; law_type: string; law_num: string };
  revision_info?: { law_title: string; law_title_kana?: string; abbrev?: string; repeal_status?: string };
  current_revision_info?: { law_title: string; law_title_kana?: string; abbrev?: string; repeal_status?: string };
}

function hitTitle(r: LawTitleHit): string {
  return r.revision_info?.law_title ?? r.current_revision_info?.law_title ?? '';
}

function normalizeForCompare(s: string): string {
  return s
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s　、，,。．・「」『』（）()【】［］\[\]]/g, '')
    .toLowerCase();
}

const LAW_TYPE_ORDER: Record<string, number> = {
  Constitution: 0,
  Act: 1,
  CabinetOrder: 2,
  ImperialOrder: 3,
  MinisterialOrdinance: 4,
  Rule: 5,
};

/**
 * law_title の部分一致は law_id 順（古い順）で返るので、そのままだと
 * 「所得税法」で探しても「…所得税法等の臨時特例に関する法律」が先に並ぶ。
 * 完全一致 → 略称一致 → 前方一致 → 部分一致 の順に並べ直し、同じ段では法律→政令→省令、短い名前を先にする。
 * 廃止された法令は最後に回す。
 */
export function rankLawTitleHits<T extends LawTitleHit>(keyword: string, hits: T[]): T[] {
  const kw = normalizeForCompare(keyword);
  const score = (r: T): number => {
    const title = normalizeForCompare(hitTitle(r));
    const abbrevs = (r.revision_info?.abbrev ?? r.current_revision_info?.abbrev ?? '')
      .split(/[,，、]/)
      .map((a) => normalizeForCompare(a))
      .filter(Boolean);
    if (title === kw) return 0;
    if (abbrevs.includes(kw)) return 1;
    if (/^(施行令|施行規則|施行法)$/.test(title.slice(kw.length)) && title.startsWith(kw)) return 1.5;
    if (title.startsWith(kw)) return 2;
    if (title.includes(kw)) return 3;
    return 4;
  };
  const repealed = (r: T): number => {
    const st = r.revision_info?.repeal_status ?? r.current_revision_info?.repeal_status;
    return st && st !== 'None' ? 1 : 0;
  };
  return hits
    .map((r, i) => ({ r, i, s: score(r), p: repealed(r), t: LAW_TYPE_ORDER[r.law_info.law_type] ?? 9, l: hitTitle(r).length }))
    .sort((a, b) => a.p - b.p || a.s - b.s || a.t - b.t || a.l - b.l || a.i - b.i)
    .map((x) => x.r);
}

const TITLE_PAGE_SIZE = 500;
/** 法令名の部分一致で取る上限（「法」のような広すぎる言葉で際限なく取らない） */
const TITLE_FETCH_MAX = 2000;

/**
 * 法令名（または略称）の一部で法令を探し、関連の高い順に返す。
 * かなだけの言葉で0件なら、法令名の読み（law_title_kana）でも探す。
 */
export async function searchLawsByTitle<T extends LawTitleHit = LawTitleHit>(
  keyword: string,
  options: { limit?: number; lawType?: string } = {}
): Promise<T[]> {
  const kw = keyword.trim();
  if (!kw) return [];
  const limit = options.limit ?? 10;

  const query = async (
    field: 'law_title' | 'law_title_kana',
    value: string,
    offset = 0
  ): Promise<{ laws: T[]; total: number }> => {
    const params = new URLSearchParams({
      [field]: value,
      limit: String(TITLE_PAGE_SIZE),
      offset: String(offset),
      response_format: 'json',
    });
    if (options.lawType) params.set('law_type', options.lawType);
    const { status, json } = await egovGet('laws', params);
    if (isNoResult(status, json)) return { laws: [], total: 0 };
    if (status !== 200 || !json) throw new Error(`e-Gov API 検索エラー: ${status}`);
    const laws = (json.laws ?? []) as T[];
    return { laws, total: Number(json.total_count ?? laws.length) };
  };

  let { laws: hits, total } = await query('law_title', kw);
  // 部分一致が1ページに収まらないときは続きも取る（完全一致や「〇〇法施行令」が後ろのページにあることがある）。
  // e-Gov の law_title の正規表現指定（/…/）は 2026-12-14 時点で何を渡しても0件だったので使わない。
  while (hits.length < total && hits.length < TITLE_FETCH_MAX) {
    const next = await query('law_title', kw, hits.length);
    if (next.laws.length === 0) break;
    hits = [...hits, ...next.laws];
  }
  if (hits.length === 0 && /^[ぁ-ゟ゠-ヿー]+$/.test(kw)) {
    hits = (await query('law_title_kana', kw)).laws;
  }
  return rankLawTitleHits(kw, hits).slice(0, limit);
}

// ---------------------------------------------------------------------------
// 本文の言葉で探す（/keyword）
// ---------------------------------------------------------------------------

/** 法令本文の木（各リポジトリの EgovNode と同じ形） */
interface LawNode {
  tag: string;
  attr?: Record<string, string>;
  children?: (LawNode | string)[];
}

/** 法令全文を読む関数（各リポジトリの fetchLawData をそのまま渡す） */
export type LawLoader = (lawNameOrId: string) => Promise<{
  data: { law_full_text: LawNode | any };
  lawId: string;
  lawTitle: string;
}>;

const KANJI_DIGITS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 0〜9999 を漢数字に（法令の書き方: 十・百・千の前の「一」は書かない） */
function smallToKanji(n: number): string {
  let out = '';
  const units: [number, string][] = [[1000, '千'], [100, '百'], [10, '十']];
  for (const [u, ch] of units) {
    const d = Math.floor(n / u);
    if (d > 0) out += (d === 1 ? '' : KANJI_DIGITS[d]) + ch;
    n %= u;
  }
  return out + KANJI_DIGITS[n];
}

/** 整数を漢数字に（例: 23→二十三, 850→八百五十, 15000→一万五千, 1000→千） */
export function integerToKanji(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) return String(n);
  if (n === 0) return '零';
  const groups: [number, string][] = [[1_0000_0000_0000, '兆'], [1_0000_0000, '億'], [1_0000, '万']];
  let out = '';
  for (const [u, ch] of groups) {
    const g = Math.floor(n / u);
    if (g > 0) out += (g === 1 ? '一' : smallToKanji(g)) + ch;
    n %= u;
  }
  return out + smallToKanji(n);
}

/**
 * 算用数字（半角・全角、桁区切りのカンマ可）を漢数字に置き換える。
 * 法令本文は漢数字で書かれているので、「23歳未満」のままでは全文検索で1件も当たらない。
 * 小数（0.5 など）はそのまま残す。
 */
export function toKanjiNumerals(text: string): string {
  const half = text.replace(/[０-９，．]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  // 数字のかたまり（桁区切り・小数点を含む）を丸ごと取ってから判断する
  return half.replace(/\d[\d,]*(?:\.\d+)?/g, (m) => {
    if (m.includes('.')) return m; // 小数はそのまま
    if (m.includes(',') && !/^\d{1,3}(?:,\d{3})+$/.test(m)) return m; // 桁区切りの形でないカンマ
    const n = Number(m.replace(/,/g, ''));
    return Number.isSafeInteger(n) ? integerToKanji(n) : m;
  });
}

function textOf(node: LawNode | string): string {
  if (typeof node === 'string') return node;
  return (node.children ?? []).map(textOf).join('');
}

/**
 * 照合用の本文。e-Gov の全文検索は号・イロハの見出し（ItemTitle・Subitem1Title…）、項番号、
 * ルビの読みを本文に含めないので、ここでも落とす（落とさないと抜粋が本文に見つからない）。
 */
const SKIP_FOR_MATCH = /^(ItemTitle|Subitem\d+Title|ParagraphNum|Rt|ArticleTitle)$/;
function matchTextOf(node: LawNode | string): string {
  if (typeof node === 'string') return node;
  if (SKIP_FOR_MATCH.test(node.tag)) return '';
  return (node.children ?? []).map(matchTextOf).join('');
}

function childText(node: LawNode, tag: string): string {
  const c = (node.children ?? []).find((x): x is LawNode => typeof x !== 'string' && x.tag === tag);
  return c ? textOf(c) : '';
}

function squash(s: string): string {
  return s.replace(/[\s　]/g, '');
}

/** 条文のひとまとまり（条・項・附則・別表） */
interface LawUnit {
  /** 人が読む位置（例: 第四十一条の十五の五 第1項 / 附則（令和八年法律第十二号）第三条） */
  label: string;
  caption?: string;
  /** get_law に渡す article（例: "41の15の5"） */
  article?: string;
  paragraph?: number;
  /** get_law に渡す supplementary（制定時附則は true、改正法附則は法令番号） */
  supplementary?: string | true;
  /** 照合用の本文（空白を除いたもの） */
  text: string;
  /** 別表など、get_law の条・項の指定では取れないもの */
  appendix?: boolean;
  /** 条の見出しを持つ単位（条の最初の項）。見出しに当たったときはここを指す */
  captionHolder?: boolean;
}

function articleParam(num: string | undefined): string | undefined {
  if (!num) return undefined;
  return num.split('_').join('の');
}

function paragraphUnits(
  paragraphs: LawNode[],
  base: Omit<LawUnit, 'label' | 'text' | 'paragraph'> & { label: string },
  captionText: string
): LawUnit[] {
  return paragraphs.map((p) => {
    const num = Number(p.attr?.Num);
    const hasNum = Number.isFinite(num) && num > 0;
    return {
      ...base,
      label: hasNum ? `${base.label} 第${num}項` : base.label,
      paragraph: hasNum ? num : undefined,
      text: squash(captionText + matchTextOf(p)),
    };
  });
}

function collectUnits(root: LawNode): LawUnit[] {
  const units: LawUnit[] = [];

  const visitArticle = (art: LawNode, suppl: { label: string; value?: string | true } | null) => {
    const title = childText(art, 'ArticleTitle');
    const caption = childText(art, 'ArticleCaption');
    const paragraphs = (art.children ?? []).filter((c): c is LawNode => typeof c !== 'string' && c.tag === 'Paragraph');
    const label = suppl ? `${suppl.label}${title}` : title;
    const base = {
      label,
      caption: caption || undefined,
      article: articleParam(art.attr?.Num),
      supplementary: suppl?.value,
    };
    if (paragraphs.length === 0) {
      units.push({ ...base, captionHolder: true, text: squash(matchTextOf(art)) });
    } else {
      // 見出しは第1項と一緒に照合する（見出しだけに当たった場合も条を示せるように）
      paragraphs.forEach((p, i) => {
        const [u] = paragraphUnits([p], base, i === 0 ? caption : '');
        units.push(i === 0 ? { ...u, captionHolder: true } : u);
      });
    }
  };

  const visit = (node: LawNode, suppl: { label: string; value?: string | true } | null) => {
    switch (node.tag) {
      case 'TOC':
      case 'LawTitle':
      case 'LawNum':
        return;
      case 'SupplProvision': {
        const amend = node.attr?.AmendLawNum;
        const s = { label: amend ? `附則（${amend}）` : '附則（制定時）', value: amend ? amend : (true as const) };
        const direct = (node.children ?? []).filter((c): c is LawNode => typeof c !== 'string' && c.tag === 'Paragraph');
        if (direct.length) units.push(...paragraphUnits(direct, { label: s.label, supplementary: s.value }, ''));
        for (const c of node.children ?? []) {
          if (typeof c !== 'string' && c.tag !== 'Paragraph') visit(c, s);
        }
        return;
      }
      case 'Article':
        visitArticle(node, suppl);
        return;
      case 'MainProvision': {
        const direct = (node.children ?? []).filter((c): c is LawNode => typeof c !== 'string' && c.tag === 'Paragraph');
        if (direct.length) units.push(...paragraphUnits(direct, { label: '本則' }, ''));
        for (const c of node.children ?? []) {
          if (typeof c !== 'string' && c.tag !== 'Paragraph') visit(c, null);
        }
        return;
      }
      default:
        if (/^Appdx/.test(node.tag) && node.tag !== 'AppdxTableTitle') {
          const titleNode = (node.children ?? []).find(
            (c): c is LawNode => typeof c !== 'string' && /Title$/.test(c.tag)
          );
          const t = titleNode ? textOf(titleNode) : node.tag;
          units.push({ label: `${suppl ? suppl.label : ''}${t}`, supplementary: suppl?.value, text: squash(matchTextOf(node)), appendix: true });
          return;
        }
        for (const c of node.children ?? []) {
          if (typeof c !== 'string') visit(c, suppl);
        }
    }
  };

  visit(root, null);
  return units;
}

const unitCache = new Map<string, { at: number; units: LawUnit[] }>();
const UNIT_CACHE_TTL_MS = 60 * 60 * 1000;
const UNIT_CACHE_MAX = 8;

async function loadUnits(loader: LawLoader, lawId: string): Promise<{ units: LawUnit[]; lawId: string; lawTitle: string }> {
  const hit = unitCache.get(lawId);
  if (hit && Date.now() - hit.at < UNIT_CACHE_TTL_MS) {
    return { units: hit.units, lawId, lawTitle: '' };
  }
  const { data, lawId: id, lawTitle } = await loader(lawId);
  const units = collectUnits(data.law_full_text as LawNode);
  if (unitCache.size >= UNIT_CACHE_MAX) {
    const oldest = [...unitCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) unitCache.delete(oldest[0]);
  }
  unitCache.set(id, { at: Date.now(), units });
  return { units, lawId: id, lawTitle };
}

/** e-Gov の抜粋（<span>で当たった語を囲んである）から照合用の文字列を作る */
function snippetProbes(raw: string): string[] {
  const plain = squash(raw.replace(/<\/?span>/g, ''));
  const probes = [plain];
  const m = raw.match(/<span>(.*?)<\/span>/);
  if (m) {
    const flat = squash(raw.replace(/<\/?span>/g, ''));
    const hit = squash(m[1]);
    const at = flat.indexOf(hit);
    if (at >= 0) probes.push(flat.slice(Math.max(0, at - 15), at + hit.length + 15));
    // 当たった語だけでの照合はしない（同じ語が別の条にもあると取り違える）
  } else if (plain.length > 40) {
    const mid = Math.floor(plain.length / 2);
    probes.push(plain.slice(mid - 20, mid + 20));
  }
  return probes.filter((p) => p.length >= 12);
}

/** e-Gov の position（本則・制定時附則・改正附則）に合う単位だけに絞る */
function unitsForPosition(units: LawUnit[], position: string | undefined): LawUnit[] {
  switch (position) {
    case 'mainprovision':
      return units.filter((u) => u.supplementary === undefined);
    case 'supplprovision':
      return units.filter((u) => u.supplementary === true);
    case 'amendsupplprovision':
      return units.filter((u) => typeof u.supplementary === 'string');
    default:
      return units;
  }
}

/**
 * 抜粋がどの条・項にあるかを突き止める。
 * 照合に使う文字列が当たる単位が1つに定まらないときは、取り違えを避けて「位置不明」にする。
 */
function locateSnippet(units: LawUnit[], sentence: { position?: string; text: string }): LawUnit | undefined {
  // 目次に当たった文は条・項に結びつけない（同じ文字列の見出しと取り違えるため）
  if (sentence.position && /toc/i.test(sentence.position)) return undefined;
  let pool = unitsForPosition(units, sentence.position);
  if (sentence.position === 'caption') {
    // 見出しに当たったときは、見出しそのものが一致する条だけを候補にする（本文中の引用と取り違えない）
    const cap = squash(sentence.text.replace(/<\/?span>/g, ''));
    pool = pool.filter((u) => u.captionHolder && u.caption && squash(u.caption).includes(cap));
    return pool.length === 1 ? pool[0] : undefined;
  }
  for (const probe of snippetProbes(sentence.text)) {
    const found = pool.filter((u) => u.text.includes(probe));
    if (found.length === 1) return found[0];
    if (found.length > 1) return undefined;
  }
  return undefined;
}

/** 表示用の抜粋（当たった語を【】で示す） */
function displaySnippet(raw: string): string {
  return raw.replace(/<span>/g, '【').replace(/<\/span>/g, '】').replace(/\s+/g, ' ').trim();
}

export interface TextHitLocation {
  label: string;
  /** 別表など。get_law の条・項の指定では取れない */
  appendix?: boolean;
  caption?: string;
  article?: string;
  paragraph?: number;
  supplementary?: string | true;
  snippets: string[];
}

export interface TextHitLaw {
  lawId: string;
  lawTitle: string;
  lawNum: string;
  lawType: string;
  egovUrl: string;
  /** 条の位置が分かった当たり */
  locations: TextHitLocation[];
  /** 条の位置が分からなかった抜粋 */
  unlocated: string[];
  /** 本文を読めず条の位置を出せなかったときの理由 */
  locateError?: string;
}

export interface TextSearchResult {
  keyword: string;
  /** 実際に e-Gov に渡した言葉（数字を漢数字にしたもの） */
  searchedKeyword: string;
  /** 当たった文の総数（e-Gov の total_count。法令の数ではない） */
  totalCount: number;
  offset: number;
  /** 続きを見るときに offset に渡す値 */
  nextOffset?: number;
  laws: TextHitLaw[];
}

function egovLawUrl(lawId: string): string {
  return `https://laws.e-gov.go.jp/law/${lawId}`;
}

function addLocation(list: TextHitLocation[], unit: LawUnit, snippet: string) {
  const found = list.find((l) => l.label === unit.label);
  if (found) {
    if (!found.snippets.includes(snippet)) found.snippets.push(snippet);
    return;
  }
  list.push({
    label: unit.label,
    caption: unit.caption,
    article: unit.article,
    paragraph: unit.paragraph,
    supplementary: unit.supplementary,
    appendix: unit.appendix,
    snippets: [snippet],
  });
}

/** 1つの項について表示する抜粋の数（位置そのものは省かずにすべて出す） */
const SNIPPETS_PER_LOCATION = 2;
/** 1回の呼び出しで本文を読んで条・項を突き止める法令の数（メモリと時間の上限） */
const LOCATE_LAWS = 5;

/**
 * 法令本文を言葉で探す（e-Gov の全文検索 /keyword）。
 * 当たった法令ごとに本文を読み、抜粋がどの条・項にあるかを突き止めて返す。
 */
export async function searchLawText(
  params: { keyword: string; lawType?: string; limit?: number; offset?: number },
  loader: LawLoader
): Promise<TextSearchResult> {
  const keyword = params.keyword.trim();
  if (!keyword) throw new Error('keyword を指定してください');
  // limit・offset は e-Gov と同じく「当たった文」の数で数える（法令の数ではない）
  const sentenceLimit = Math.min(Math.max(params.limit ?? 20, 1), 50);
  const offset = Math.max(params.offset ?? 0, 0);

  const query = async (kw: string) => {
    const p = new URLSearchParams({
      keyword: kw,
      limit: String(sentenceLimit),
      offset: String(offset),
      sentence_text_size: '120',
      response_format: 'json',
    });
    if (params.lawType) p.set('law_type', params.lawType);
    const { status, json } = await egovGet('keyword', p);
    if (isNoResult(status, json)) return { total: 0, items: [] as any[], next: undefined as number | undefined };
    if (status !== 200 || !json) {
      const msg = json?.message ? `（${json.message}）` : '';
      throw new Error(`e-Gov 全文検索エラー: ${status}${msg}`);
    }
    return { total: Number(json.total_count ?? 0), items: (json.items ?? []) as any[], next: json.next_offset as number | undefined };
  };

  const converted = toKanjiNumerals(keyword);
  let searched = converted;
  let res = await query(converted);
  if (res.items.length === 0 && converted !== keyword) {
    searched = keyword;
    res = await query(keyword);
  }

  // 返ってきた文はすべて表示し、続きは e-Gov の next_offset に従う（重複も取りこぼしもしない）
  const items = res.items;
  const nextOffset = typeof res.next === 'number' && res.next > offset ? res.next : undefined;

  const laws: TextHitLaw[] = [];
  for (const [index, it] of items.entries()) {
    const info = it.law_info ?? {};
    const rev = it.revision_info ?? it.current_revision_info ?? {};
    const law: TextHitLaw = {
      lawId: info.law_id,
      lawTitle: rev.law_title ?? '',
      lawNum: info.law_num ?? '',
      lawType: info.law_type ?? rev.law_type ?? '',
      egovUrl: egovLawUrl(info.law_id),
      locations: [],
      unlocated: [],
    };
    const sentences: { position?: string; text: string }[] = it.sentences ?? [];
    if (index >= LOCATE_LAWS) {
      law.locateError = `1回に条・項を突き止めるのは${LOCATE_LAWS}法令まで。law_name="${info.law_id}" を付けて呼ぶと、この法令の中の位置が出る`;
      law.unlocated.push(...sentences.map((s) => displaySnippet(s.text)));
      laws.push(law);
      continue;
    }
    try {
      const { units } = await loadUnits(loader, info.law_id);
      for (const s of sentences) {
        const snippet = displaySnippet(s.text);
        const unit = locateSnippet(units, s);
        if (unit) addLocation(law.locations, unit, snippet);
        else law.unlocated.push(snippet);
      }
    } catch (err) {
      law.locateError = `本文を読めなかったため: ${err instanceof Error ? err.message : String(err)}`;
      law.unlocated.push(...sentences.map((s) => displaySnippet(s.text)));
    }
    laws.push(law);
  }

  return { keyword, searchedKeyword: searched, totalCount: res.total, offset, nextOffset, laws };
}

/**
 * 1つの法令の中を言葉で探す（e-Gov の全文検索を使わず、本文を読んで照合する）。
 * 空白で区切った言葉はすべて含む条・項だけを返す。
 */
export async function searchWithinLaw(
  params: { lawName: string; keyword: string; limit?: number },
  loader: LawLoader
): Promise<{ lawId: string; lawTitle: string; egovUrl: string; searchedKeyword: string; total: number; locations: TextHitLocation[] }> {
  const searched = toKanjiNumerals(params.keyword.trim());
  const terms = searched.split(/[\s　]+/).map(squash).filter(Boolean);
  if (terms.length === 0) throw new Error('keyword を指定してください');
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);

  const { data, lawId, lawTitle } = await loader(params.lawName);
  const units = collectUnits(data.law_full_text as LawNode);
  const matched = units.filter((u) => terms.every((t) => u.text.includes(t)));
  const locations = matched.slice(0, limit).map((u) => {
    const at = u.text.indexOf(terms[0]);
    const from = Math.max(0, at - 40);
    const piece = u.text.slice(from, at + terms[0].length + 60);
    const marked = piece.replace(terms[0], `【${terms[0]}】`);
    return {
      label: u.label,
      caption: u.caption,
      article: u.article,
      paragraph: u.paragraph,
      supplementary: u.supplementary,
      appendix: u.appendix,
      snippets: [(from > 0 ? '…' : '') + marked + (at + terms[0].length + 60 < u.text.length ? '…' : '')],
    };
  });
  return { lawId, lawTitle, egovUrl: egovLawUrl(lawId), searchedKeyword: searched, total: matched.length, locations };
}

/** get_law への渡し方を1行で書く */
export function getLawHint(lawId: string, loc: TextHitLocation): string | undefined {
  // 別表・条番号も附則の指定も無い（条の無い本則など）ときは、get_law の目次から辿ってもらう
  if (loc.appendix) return undefined;
  if (!loc.article && loc.supplementary === undefined) return undefined;
  const parts = [`law_name="${lawId}"`];
  if (loc.supplementary !== undefined) {
    parts.push(`supplementary=${loc.supplementary === true ? 'true' : `"${loc.supplementary}"`}`);
  }
  if (loc.article) parts.push(`article="${loc.article}"`);
  if (loc.paragraph !== undefined) parts.push(`paragraph=${loc.paragraph}`);
  return `get_law: ${parts.join(', ')}`;
}

function formatLocation(lawId: string, loc: TextHitLocation): string {
  const head = `- **${loc.label}**${loc.caption ? ` ${loc.caption}` : ''}`;
  const hint = getLawHint(lawId, loc);
  const lines = [head];
  if (hint) lines.push(`  → ${hint}`);
  else if (loc.appendix) lines.push('  → 別表は get_law の条・項の指定では取れない。e-Gov の URL で原文を確かめる');
  for (const s of loc.snippets.slice(0, SNIPPETS_PER_LOCATION)) lines.push(`  抜粋: 「${s}」`);
  if (loc.snippets.length > SNIPPETS_PER_LOCATION) {
    lines.push(`  （この位置にほか ${loc.snippets.length - SNIPPETS_PER_LOCATION}か所当たり）`);
  }
  return lines.join('\n');
}

/** search_law_text の結果を文章にする */
export function formatTextSearchResult(r: TextSearchResult): string {
  const conv = r.searchedKeyword !== r.keyword ? `（法令の書き方に合わせて "${r.searchedKeyword}" で照会）` : '';
  if (r.laws.length === 0) {
    return (
      `# 本文検索: "${r.keyword}"${conv}\n\n該当する法令本文は見つかりませんでした。\n\n` +
      'ヒント: 法令本文は漢数字・正式な用語で書かれている。言葉を短くする、言い換える、空白で区切って複数の言葉（すべて含む）にする等を試すこと。\n\n' +
      '---\n出典：e-Gov法令検索（デジタル庁）キーワード検索API'
    );
  }
  const head =
    `# 本文検索: "${r.keyword}"${conv}\n\n` +
    `当たった文 ${r.totalCount}か所。${r.offset > 0 ? `${r.offset + 1}か所目から` : '先頭から'}${r.laws.length}法令分を表示（e-Gov の並び順＝法令番号順）。`;
  const blocks = r.laws.map((law, i) => {
    const lines = [
      `## ${i + 1}. ${law.lawTitle}（${law.lawNum}）`,
      `law_id: ${law.lawId} / 種別: ${law.lawType} / URL: ${law.egovUrl}`,
    ];
    for (const loc of law.locations) lines.push(formatLocation(law.lawId, loc));
    if (law.unlocated.length) {
      lines.push(`- 条の位置を特定できなかった抜粋${law.locateError ? `（${law.locateError}）` : ''}:`);
      for (const s of law.unlocated) lines.push(`  抜粋: 「${s}」`);
    }
    return lines.join('\n');
  });
  const more =
    r.nextOffset !== undefined && r.nextOffset > r.offset
      ? `\n\n続きは offset=${r.nextOffset} を付けて同じ言葉で呼ぶ。法令を絞るなら law_name（その法令の中だけを探す）か law_type を使う。`
      : '';
  return (
    `${head}\n\n${blocks.join('\n\n')}${more}\n\n` +
    '※ 抜粋は e-Gov が返した一部分。条文を引用するときは必ず get_law で原文を取得すること。\n\n' +
    '---\n出典：e-Gov法令検索（デジタル庁）キーワード検索API'
  );
}

/** 1つの法令の中を探した結果を文章にする */
export function formatWithinLawResult(
  r: Awaited<ReturnType<typeof searchWithinLaw>>,
  keyword: string
): string {
  const conv = r.searchedKeyword !== keyword ? `（法令の書き方に合わせて "${r.searchedKeyword}" で照合）` : '';
  if (r.locations.length === 0) {
    return (
      `# 本文検索: "${keyword}" — ${r.lawTitle}${conv}\n\nこの法令の本文に、指定した言葉をすべて含む条・項はありませんでした。\n` +
      `URL: ${r.egovUrl}\n\n---\n出典：e-Gov法令検索（デジタル庁）`
    );
  }
  const lines = r.locations.map((loc) => formatLocation(r.lawId, loc));
  const more = r.total > r.locations.length ? `\n\n（ほかに ${r.total - r.locations.length}件。limit を増やすか言葉を足して絞る）` : '';
  return (
    `# 本文検索: "${keyword}" — ${r.lawTitle}${conv}\n\nlaw_id: ${r.lawId} / URL: ${r.egovUrl}\n` +
    `該当 ${r.total}か所\n\n${lines.join('\n')}${more}\n\n` +
    '※ 条文を引用するときは必ず get_law で原文を取得すること。\n\n---\n出典：e-Gov法令検索（デジタル庁）'
  );
}
