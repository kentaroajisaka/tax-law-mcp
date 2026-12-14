/**
 * 「第◯条関係」形式の通達（国税通則法基本通達（徴収部関係）・国税徴収法基本通達）
 *
 * この2つは他の基本通達と違い、番号が条ごとの連番になっている（「第60条関係 2」）。
 * 本文の番号も <strong>2　</strong>（通則法）・<strong>24-2</strong>（徴収法）のように条番号を含まない。
 * そこで「60-2」は「第60条関係のページの 2」と読む。
 *
 * 受け付ける番号の書き方:
 *   60-2、第60条関係2、第60条関係 2、151の2-7、第151条の2関係7、63-3-2（=第63条関係 3-2）、
 *   60（条全体）
 */

import type { TsutatsuTocLink, TsutatsuEntry } from './types.js';
import { stripTags } from './html-utils.js';

const DASHES = /[-−–ー－‐]/g;

function nfkc(s: string): string {
  return s.normalize('NFKC').replace(DASHES, '-');
}

/**
 * 目次を読む。
 * - 通則法（mokuji.htm）: 見出し <strong>第60条関係　延滞税</strong> の下に「2　<a href="…60.htm#a-02">完納する日</a>」が並ぶ
 * - 徴収法（index.htm）: <a href="…/047/01.htm">第47条関係　差押えの要件</a> のように条ごとに1リンク
 */
export function parseTocLinks_JoKankei(html: string): TsutatsuTocLink[] {
  html = html.replace(/<!--[\s\S]*?-->/g, '');
  const links: TsutatsuTocLink[] = [];
  const tokenRegex =
    /<strong>\s*(第[0-9０-９]+条(?:の[0-9０-９]+)*関係[^<]*)<\/strong>|(?:([0-9０-９]+(?:[-－−][0-9０-９]+)*)[\s　]*)?<a\s+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let key: string | undefined;
  let heading: string | undefined;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(html)) !== null) {
    if (m[1] !== undefined) {
      heading = nfkc(stripTags(m[1])).replace(/\s+/g, ' ').trim();
      key = articleKeyOf(heading);
      continue;
    }
    const href = m[3];
    if (!href.includes('/law/tsutatsu/')) continue;
    const text = nfkc(stripTags(m[4])).replace(/\s+/g, ' ').trim();
    if (!text) continue;

    const ownKey = articleKeyOf(text);
    if (ownKey) {
      // 徴収法: 条ごとのリンク
      links.push({ text, href: href.split('#')[0], fullHref: href, articlePrefix: ownKey.split('の')[0], articleKey: ownKey });
      continue;
    }
    // 制定文・目次・省略用語など、条に属さないページは拾わない
    if (!key || /\/(?:00|mokuji|index)\.htm/.test(href)) continue;
    // 通則法: 見出しの下の項目
    const item = m[2] ? nfkc(m[2]) : undefined;
    links.push({
      text: item ? `${key}-${item} ${text}（${heading}）` : `${key} ${text}（${heading}）`,
      href: href.split('#')[0],
      fullHref: href,
      articlePrefix: key.split('の')[0],
      articleKey: key,
      tsutatsuNumber: item ? `${key}-${item}` : undefined,
    });
  }
  return links;
}

/** "第151条の2関係　…" → "151の2" */
function articleKeyOf(text: string): string | undefined {
  const t = nfkc(text);
  const m = t.match(/^第(\d+)条((?:の\d+)*)関係/);
  return m ? m[1] + m[2] : undefined;
}

/**
 * 番号を「条」と「条の中の番号」に分ける。
 * "60-2" → {key:"60", item:"2"}、"63-3-2" → {key:"63", item:"3-2"}、"第151条の2関係7" → {key:"151の2", item:"7"}、
 * "60" → {key:"60"}（条全体）
 */
export function splitJoKankeiNumber(input: string): { key: string; item?: string } | null {
  const t = nfkc(input).replace(/\s+/g, '').trim();
  let m = t.match(/^第(\d+)条((?:の\d+)*)関係(?:の)?(\d+(?:-\d+)*)?$/);
  if (m) return { key: m[1] + m[2], item: m[3] };
  m = t.match(/^(\d+(?:の\d+)*)(?:-(\d+(?:-\d+)*))?$/);
  if (m) return { key: m[1], item: m[2] };
  return null;
}

/** ページの本文（見出し h1 の後から、ページ末尾の目次リンクの手前まで） */
function bodyHtmlOf(html: string): string {
  html = html.replace(/<!--[\s\S]*?-->/g, '');
  const h1End = html.search(/<\/h1>/i);
  const start = h1End >= 0 ? h1End + 5 : 0;
  const rest = html.substring(start);
  const endRel = rest.search(/<hr[\s>/]|class="page-top-link"|<footer[\s>]|id="footer"/i);
  return endRel >= 0 ? rest.substring(0, endRel) : rest;
}

function htmlToText(html: string): string {
  let text = html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<\/h2>/gi, '\n');
  text = stripTags(text);
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** ページの h1（「第60条関係　延滞税」） */
function pageTitleOf(html: string): string {
  const m = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  return m ? stripTags(m[1]).trim() : '';
}

/**
 * 「第◯条関係」ページから、条の中の番号（"2"、"24-2"）のエントリを抜き出す。
 * item を省くと条全体を返す。
 */
export function extractJoKankeiEntry(
  html: string,
  key: string,
  item: string | undefined,
  pageUrl: string
): TsutatsuEntry | null {
  const title = pageTitleOf(html);
  const body = bodyHtmlOf(html);

  if (!item) {
    const text = htmlToText(body);
    if (!text) return null;
    return { number: key, caption: title, body: text, url: pageUrl };
  }

  const digit = (d: string) => `[${d}${String.fromCharCode(d.charCodeAt(0) + 0xfee0)}]`;
  const itemPattern = item
    .split('-')
    .map(part => part.replace(/\d/g, digit))
    .join('[\\-−–ー－‐]');
  // 番号だけが入った <strong>（後ろの空白・全角空白は許す）。「2」で「24」「2-2」に当たらないよう完全一致させる
  const numRe = new RegExp(`<strong>\\s*${itemPattern}[\\s　]*</strong>`, 'i');
  const hit = numRe.exec(body);
  if (!hit) return null;

  // 直前の見出し「（完納する日）」があれば含める（番号の <p> のすぐ前の <p>）。
  // 見出しは <a name="a-03"> で囲まれていることも、中に空の <a id> を持つこともある。
  const before = body.substring(0, hit.index);
  const capMatch = [...before.matchAll(
    /<p[^>]*>\s*(?:<a[^>]*>\s*(?:<\/a>\s*)?)?<strong>\s*(?:<a[^>]*>\s*<\/a>\s*)?(（[^<]*）)\s*<\/strong>\s*(?:<\/a>\s*)?<\/p>\s*<p[^>]*>\s*$/gi
  )].pop();
  const start = capMatch ? capMatch.index! : hit.index;
  const h2 = [...before.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].pop();
  const caption = capMatch ? capMatch[1] : h2 ? stripTags(h2[1]).trim() : title;

  // 次のエントリの手前で切る。区切りは、番号だけの <strong> で始まる段落、見出し「（…）」で始まる段落、
  // <strong> だけの段落（「法定納期限」のようなまとまりの見出し）、<h2>。
  // 本文中の強調（<p><strong>重要</strong>続き</p>）では切らない。
  const after = body.substring(hit.index + hit[0].length);
  const P = '<p[^>]*>\\s*(?:<a[^>]*>\\s*(?:<\\/a>\\s*)?)?<strong>\\s*(?:<a[^>]*>\\s*<\\/a>\\s*)?';
  const next = new RegExp(
    `${P}[0-9０-９]+(?:[-−–ー－‐][0-9０-９]+)*[\\s　]*<\\/strong>` +
    `|${P}（[^<]*）\\s*<\\/strong>` +
    `|${P}[^<]*<\\/strong>\\s*(?:<\\/a>\\s*)?<\\/p>` +
    `|<h2[\\s>]`,
    'i'
  ).exec(after);
  const end = hit.index + hit[0].length + (next ? next.index : after.length);

  const text = htmlToText(body.substring(start, end));
  return { number: `${key}-${item}`, caption, body: text, url: pageUrl };
}
