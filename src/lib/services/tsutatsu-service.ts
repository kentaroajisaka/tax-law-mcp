/**
 * 通達サービス
 * 国税庁サイトから基本通達・措置法通達を取得するビジネスロジック
 */

import { resolveTsutatsuName, listSupportedTsutatsu } from '../tsutatsu-registry.js';
import { fetchTsutatsuToc, fetchNtaPage, getNtaUrl } from '../tsutatsu-client.js';
import { parseTocLinks, findPageForNumber, extractTsutatsuEntry, getCandidatePages, formatTocAsText } from '../tsutatsu-parser.js';
import { splitJoKankeiNumber, extractJoKankeiEntry } from '../tsutatsu-jo-kankei.js';
import { NotFoundError, UnsupportedError } from '../errors.js';
import type { TsutatsuEntry, TsutatsuRegistryEntry, TsutatsuTocLink } from '../types.js';
import { buildTsutatsuHistory, type TsutatsuHistory } from '../tsutatsu-history.js';

export interface GetTsutatsuResult {
  tsutatsuName: string;
  entry: TsutatsuEntry;
  /** 改正履歴（history=false のときは undefined） */
  history?: TsutatsuHistory;
}

export interface ListTsutatsuResult {
  tsutatsuName: string;
  tocText: string;
  tocUrl: string;
}

/**
 * 特定の通達エントリを取得
 *
 * 検索フロー:
 * 1. TOCから該当ページを特定
 * 2. ページ内で通達番号を検索
 * 3. 見つからなければ前後ページをフォールバック検索
 * 4. それでもなければ候補ページをフォールバック検索
 */
export async function getTsutatsu(params: {
  tsutatsuName: string;
  number: string;
  /** 改正履歴を付ける（既定 true） */
  history?: boolean;
}): Promise<GetTsutatsuResult> {
  const { name, entry } = resolveTsutatsuName(params.tsutatsuName);

  if (!entry) {
    const supported = listSupportedTsutatsu();
    throw new UnsupportedError(
      `通達 "${params.tsutatsuName}" は対応していません。\n\n対応通達:\n${supported.map(s => `- ${s}`).join('\n')}`
    );
  }

  // 1. TOCページを取得
  const tocHtml = await fetchTsutatsuToc(entry.tocPath, entry.encoding);

  // 2. TOCリンクを解析
  const tocLinks = parseTocLinks(tocHtml, entry.tocFormat, entry.tocPath);

  // 「第◯条関係」形式（通則法・徴収法）は条ごとのページの中の連番で探す
  if (entry.tocFormat === 'jo-kankei') {
    const joEntry = await getJoKankeiEntry(name, tocLinks, params.number, entry.encoding);
    return {
      tsutatsuName: name,
      entry: joEntry,
      history: await withHistory(params.history, joEntry, entry, params.number),
    };
  }

  // 3. 通達番号から該当ページを特定
  const pageHref = findPageForNumber(tocLinks, params.number);

  // 4. ページを取得してエントリを抽出（フォールバック付き）
  let tsutatsuEntry: TsutatsuEntry | null = null;

  if (pageHref) {
    const pageHtml = await fetchNtaPage(pageHref, entry.encoding);
    const pageUrl = getNtaUrl(pageHref);
    tsutatsuEntry = extractTsutatsuEntry(pageHtml, params.number, pageUrl);

    if (!tsutatsuEntry) {
      // フォールバック: 同セクションの前後ページも検索
      tsutatsuEntry = await searchNearbyPages(tocLinks, pageHref, params.number, entry.encoding);
    }
  }

  // TOCからページが見つからなかった or ページ内に見つからなかった場合
  if (!tsutatsuEntry) {
    const candidates = getCandidatePages(tocLinks, params.number);
    for (const candidateHref of candidates) {
      if (candidateHref === pageHref) continue;
      try {
        const html = await fetchNtaPage(candidateHref, entry.encoding);
        const url = getNtaUrl(candidateHref);
        tsutatsuEntry = extractTsutatsuEntry(html, params.number, url);
        if (tsutatsuEntry) break;
      } catch {
        // skip
      }
    }
  }

  if (!tsutatsuEntry) {
    throw new NotFoundError(
      `${name} ${params.number} が見つかりませんでした。\n\n通達番号の表記を確認してください（例: "33-6", "2-1-1"）。`
    );
  }

  return {
    tsutatsuName: name,
    entry: tsutatsuEntry,
    history: await withHistory(params.history, tsutatsuEntry, entry, params.number),
  };
}

/** 改正履歴を組み立てる（history=false なら undefined。失敗しても本文は返せるよう error に入れる） */
async function withHistory(
  enabled: boolean | undefined,
  tsutatsuEntry: TsutatsuEntry,
  registryEntry: TsutatsuRegistryEntry,
  number: string,
): Promise<TsutatsuHistory | undefined> {
  if (enabled === false) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // 履歴の取得が長引いても本文は返す（Vercel の実行期限 60 秒の手前で打ち切る）
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${HISTORY_TIMEOUT_MS / 1000}秒で打ち切りました`)), HISTORY_TIMEOUT_MS);
    });
    return await Promise.race([
      buildTsutatsuHistory(tsutatsuEntry.body, registryEntry.kaiseiPath, number, registryEntry.kaiseiSection),
      timeout,
    ]);
  } catch (e) {
    return {
      groups: [],
      error: `改正履歴を組み立てられませんでした（${e instanceof Error ? e.message : String(e)}）`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 改正履歴の組み立て全体の上限 */
const HISTORY_TIMEOUT_MS = 20000;

/**
 * 通達の目次を取得
 */
export async function listTsutatsuToc(params: {
  tsutatsuName: string;
  section?: string;
}): Promise<ListTsutatsuResult> {
  const { name, entry } = resolveTsutatsuName(params.tsutatsuName);

  if (!entry) {
    const supported = listSupportedTsutatsu();
    throw new UnsupportedError(
      `通達 "${params.tsutatsuName}" は対応していません。\n\n対応通達:\n${supported.map(s => `- ${s}`).join('\n')}`
    );
  }

  const tocHtml = await fetchTsutatsuToc(entry.tocPath, entry.encoding);
  const tocLinks = parseTocLinks(tocHtml, entry.tocFormat, entry.tocPath);
  const tocText = formatTocAsText(tocLinks, params.section);
  const tocUrl = getNtaUrl(entry.tocPath);

  return { tsutatsuName: name, tocText, tocUrl };
}

/**
 * フォールバック: 該当ページの前後のページも検索
 */
async function searchNearbyPages(
  tocLinks: TsutatsuTocLink[],
  currentHref: string,
  number: string,
  encoding: 'shift_jis' | 'utf-8'
): Promise<TsutatsuEntry | null> {
  const currentIdx = tocLinks.findIndex(l => l.href === currentHref);
  if (currentIdx === -1) return null;

  const start = Math.max(0, currentIdx - 2);
  const end = Math.min(tocLinks.length, currentIdx + 3);

  for (let i = start; i < end; i++) {
    if (tocLinks[i].href === currentHref) continue;

    try {
      const html = await fetchNtaPage(tocLinks[i].href, encoding);
      const pageUrl = getNtaUrl(tocLinks[i].href);
      const entry = extractTsutatsuEntry(html, number, pageUrl);
      if (entry) return entry;
    } catch {
      // ページ取得エラーは無視して次へ
    }
  }

  return null;
}

/**
 * 「第◯条関係」形式の通達から1件取る（国税通則法基本通達・国税徴収法基本通達）
 */
async function getJoKankeiEntry(
  name: string,
  tocLinks: TsutatsuTocLink[],
  number: string,
  encoding: 'shift_jis' | 'utf-8'
): Promise<TsutatsuEntry> {
  const parsed = splitJoKankeiNumber(number);
  if (!parsed) {
    throw new NotFoundError(
      `${name} の番号 "${number}" を読めませんでした。\n\nこの通達は条ごとの連番です。「60-2」（第60条関係の2）、「第60条関係2」、「63-3-2」、条全体なら「60」のように指定してください。`
    );
  }
  const pages = [...new Set(tocLinks.filter(l => l.articleKey === parsed.key).map(l => l.href))];
  if (pages.length === 0) {
    const keys = [...new Set(tocLinks.map(l => l.articleKey).filter((k): k is string => !!k))];
    throw new NotFoundError(
      `${name} に${joLabel(parsed.key)}はありません（収録されていない条か、番号の書き方が違います）。\n\n収録されている条: ${keys.map(joLabel).join('、')}\n\n個別通達（例: 延滞税の計算期間の特例規定の取扱いについて）は get_tsutatsu の対象外です。`
    );
  }
  for (const href of pages) {
    const html = await fetchNtaPage(href, encoding);
    const found = extractJoKankeiEntry(html, parsed.key, parsed.item, getNtaUrl(href));
    if (found) return found;
  }
  if (!parsed.item) {
    throw new NotFoundError(`${name} ${joLabel(parsed.key)} のページから本文を読めませんでした（国税庁のページの形が変わった可能性があります）。`);
  }
  throw new NotFoundError(
    `${name} ${joLabel(parsed.key)} に ${parsed.item} が見つかりませんでした。\n\nlist_tsutatsu で section に「${parsed.key}-」を指定すると、この条の項目を確かめられます。`
  );
}

/** "151の2" → "第151条の2関係"、"60" → "第60条関係" */
function joLabel(key: string): string {
  return key.includes('の') ? `第${key.replace('の', '条の')}関係` : `第${key}条関係`;
}
