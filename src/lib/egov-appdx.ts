/**
 * 法令の別表（AppdxTable）を取り出す。
 *
 * 別表は本則（MainProvision）の外、LawBody の直下（附則の後）にある。
 * 例: 消費税法 別表第二（非課税取引）。号（Item）の文だけのものと、表（TableStruct）を含むものがある。
 */

import type { EgovNode, EgovLawData } from './types.js';

const KANJI_DIGITS = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 1〜999 の算用数字を漢数字にする（12 → 十二、20 → 二十、105 → 百五） */
function toKanjiNumber(n: number): string {
  if (n <= 0 || n >= 1000) return String(n);
  const h = Math.floor(n / 100), t = Math.floor((n % 100) / 10), o = n % 10;
  return (h ? (h > 1 ? KANJI_DIGITS[h] : '') + '百' : '')
    + (t ? (t > 1 ? KANJI_DIGITS[t] : '') + '十' : '')
    + (o ? KANJI_DIGITS[o] : '');
}

/** 「別表第2の2」「別表２」「別表第二の二」を「別表第二の二」の形にそろえる。別表の指定でなければ null */
export function normalizeAppdxTitle(input: string): string | null {
  let t = String(input).normalize('NFKC').replace(/\s+/g, '');
  // 「別表第二（第六条関係）」のような括弧書きは比べない
  t = t.replace(/[（(][^）)]*[）)]$/, '');
  if (!t.startsWith('別表')) return null;
  t = t.replace(/\d+/g, (d) => toKanjiNumber(parseInt(d, 10)));
  // 「別表二」は「別表第二」とみなす（「別表」だけはそのまま）
  t = t.replace(/^別表(?!第)(?=[一二三四五六七八九十百])/, '別表第');
  // 「別表第一公共法人等の表」のように番号の後に表の名前が続くときは、番号までで比べる
  const m = t.match(/^別表(?:第[一二三四五六七八九十百]+(?:の[一二三四五六七八九十百]+)*)?/);
  return m ? m[0] : t;
}

/** 本則の外の別表を出現順に返す（附則の中の別表は含めない） */
export function listAppdxTables(lawData: EgovLawData): { title: string; related: string; node: EgovNode }[] {
  const body = childOf(lawData.law_full_text, 'LawBody');
  if (!body) return [];
  return (body.children ?? [])
    .filter((c): c is EgovNode => typeof c !== 'string' && c.tag === 'AppdxTable')
    .map((node) => ({
      title: textOf(childOf(node, 'AppdxTableTitle')).trim(),
      related: textOf(childOf(node, 'RelatedArticleNum')).trim(),
      node,
    }));
}

/**
 * 別表を1つ取り出してテキストにする。item を渡すとその号だけ。
 * 見つからなければ null。
 */
export function extractAppdxTable(
  lawData: EgovLawData,
  title: string,
  item?: string | number,
): { title: string; related: string; text: string } | null {
  const want = normalizeAppdxTitle(title);
  if (!want) return null;
  const tables = listAppdxTables(lawData);
  // 「別表第二」と「別表第二の二」を取り違えないよう、括弧書きを除いて完全一致で比べる
  const hit = tables.find((t) => normalizeAppdxTitle(t.title) === want);
  if (!hit) return null;

  const lines: string[] = [];
  if (item !== undefined) {
    const itemNode = findItem(hit.node, item);
    if (!itemNode) return null;
    renderNode(itemNode, lines, 0);
  } else {
    for (const c of hit.node.children ?? []) {
      if (typeof c === 'string') continue;
      if (c.tag === 'AppdxTableTitle' || c.tag === 'RelatedArticleNum') continue;
      renderNode(c, lines, 0);
    }
  }
  return { title: hit.title, related: hit.related, text: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() };
}

// ---------------------------------------------------------------------------

function childOf(node: EgovNode | null | undefined, tag: string): EgovNode | null {
  for (const c of node?.children ?? []) {
    if (typeof c !== 'string' && c.tag === tag) return c;
  }
  return null;
}

/** ルビ（Rt）を除いた文字 */
function textOf(node: EgovNode | null | undefined): string {
  if (!node) return '';
  let s = '';
  for (const c of node.children ?? []) {
    if (typeof c === 'string') s += c;
    else if (c.tag !== 'Rt') s += textOf(c);
  }
  return s;
}

const KANJI_TO_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 「十三」→13、「二十」→20（号番号の比較用） */
function kanjiToNumber(s: string): number | null {
  if (!/^[一二三四五六七八九十百]+$/.test(s)) return null;
  let total = 0, cur = 0;
  for (const ch of s) {
    if (ch === '百') { total += (cur || 1) * 100; cur = 0; }
    else if (ch === '十') { total += (cur || 1) * 10; cur = 0; }
    else cur = KANJI_TO_NUM[ch];
  }
  return total + cur;
}

/** 号の番号を "13" / "13_2" の形にそろえる（"十三"・"第13号"・"13の2" を受け付ける） */
function normalizeItemNum(input: string | number): string {
  let t = String(input).normalize('NFKC').trim().replace(/^第/, '').replace(/号/g, '');
  t = t.replace(/[一二三四五六七八九十百]+/g, (k) => String(kanjiToNumber(k) ?? k));
  return t.replace(/[のノ\-]/g, '_');
}

function findItem(table: EgovNode, item: string | number): EgovNode | null {
  const want = normalizeItemNum(item);
  for (const c of table.children ?? []) {
    if (typeof c === 'string' || c.tag !== 'Item') continue;
    const num = c.attr?.Num;
    if (num && normalizeItemNum(num) === want) return c;
    const title = textOf(childOf(c, 'ItemTitle')).trim();
    if (title && normalizeItemNum(title) === want) return c;
  }
  return null;
}

/** 別表の中身を、号・細目は字下げ、表は Markdown の表にして書き出す */
function renderNode(node: EgovNode, lines: string[], depth: number): void {
  const indent = '  '.repeat(depth);
  const tag = node.tag;

  if (tag === 'TableStruct') {
    const title = childOf(node, 'TableStructTitle');
    if (title) lines.push(indent + textOf(title).trim());
    const table = childOf(node, 'Table');
    if (table) renderTable(table, lines);
    for (const c of node.children ?? []) {
      if (typeof c !== 'string' && c.tag === 'Remarks') renderNode(c, lines, depth);
    }
    return;
  }

  if (tag === 'Item' || /^Subitem\d+$/.test(tag)) {
    let head = '';
    const tables: EgovNode[] = [];
    const rest: EgovNode[] = [];
    for (const c of node.children ?? []) {
      if (typeof c === 'string') continue;
      if (/Title$/.test(c.tag)) head += textOf(c).trim() + ' ';
      else if (/Sentence$/.test(c.tag)) {
        const sb = sentenceBlock(c);
        head += sb.text;
        tables.push(...sb.tables);
      } else rest.push(c);
    }
    if (head.trim()) lines.push(indent + head.trim());
    for (const t of tables) renderTable(t, lines);
    for (const c of rest) renderNode(c, lines, depth + 1);
    return;
  }

  if (tag === 'Remarks') {
    const label = textOf(childOf(node, 'RemarksLabel')).trim();
    if (label) lines.push(indent + label);
    for (const c of node.children ?? []) {
      if (typeof c === 'string' || c.tag === 'RemarksLabel') continue;
      if (c.tag === 'Sentence') lines.push(indent + '  ' + textOf(c).trim());
      else renderNode(c, lines, depth + 1);
    }
    return;
  }

  if (tag === 'Sentence') {
    lines.push(indent + textOf(node).trim());
    return;
  }

  // Paragraph・AppdxTable の中のその他の要素は、子を順に書き出す（未知の要素も文字は落とさない）
  const kids = (node.children ?? []).filter((c): c is EgovNode => typeof c !== 'string');
  if (kids.length === 0) {
    const t = textOf(node).trim();
    if (t) lines.push(indent + t);
    return;
  }
  let inline = '';
  for (const c of kids) {
    if (/(Title|Num|Sentence)$/.test(c.tag)) inline += textOf(c).trim() + ' ';
    else {
      if (inline.trim()) { lines.push(indent + inline.trim()); inline = ''; }
      renderNode(c, lines, depth);
    }
  }
  if (inline.trim()) lines.push(indent + inline.trim());
}

/**
 * 号・細目の文（ItemSentence など）を読む。中身は Sentence の並び、Column（前段・後段）の並び、
 * または Table のどれか（混ざることもある）。Table は文字にせず、表として返す。
 */
function sentenceBlock(node: EgovNode): { text: string; tables: EgovNode[] } {
  const parts: string[] = [];
  const tables: EgovNode[] = [];
  for (const c of node.children ?? []) {
    if (typeof c === 'string') { if (c.trim()) parts.push(c.trim()); continue; }
    if (c.tag === 'Table') tables.push(c);
    else if (c.tag === 'Column') parts.push(textOf(c).trim());
    else parts.push(textOf(c).trim());
  }
  const sep = (node.children ?? []).some((c) => typeof c !== 'string' && c.tag === 'Column') ? '　' : '';
  return { text: parts.filter(Boolean).join(sep), tables };
}

/** 表を Markdown にする。rowspan・colspan のセルは、またがる行・列に同じ文字を入れて列をそろえる */
function renderTable(table: EgovNode, lines: string[]): void {
  // 見出し行（TableHeaderRow／TableHeaderColumn）も表の行として読む
  const rows = (table.children ?? []).filter((c): c is EgovNode => typeof c !== 'string' && (c.tag === 'TableRow' || c.tag === 'TableHeaderRow'));
  const carry: { text: string; left: number }[] = []; // 列ごとに、上の行から続くセル
  const out: string[][] = [];
  for (const row of rows) {
    const cells: string[] = [];
    const cols = (row.children ?? []).filter((c): c is EgovNode => typeof c !== 'string' && /^TableColumn$|^TableHeaderColumn$/.test(c.tag));
    let ci = 0;
    const fillCarry = () => {
      while (carry[cells.length] && carry[cells.length].left > 0) {
        const k = cells.length;
        cells.push(carry[k].text);
        carry[k].left--;
      }
    };
    fillCarry();
    for (; ci < cols.length; ci++) {
      const col = cols[ci];
      const text = textOf(col).replace(/\s+/g, ' ').replace(/\|/g, '｜').trim();
      const rowspan = parseInt(col.attr?.rowspan ?? '1', 10) || 1;
      const colspan = parseInt(col.attr?.colspan ?? '1', 10) || 1;
      for (let s = 0; s < colspan; s++) {
        const k = cells.length;
        cells.push(text);
        carry[k] = { text, left: rowspan - 1 };
      }
      fillCarry();
    }
    out.push(cells);
  }
  if (out.length === 0) return;
  const width = Math.max(...out.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill('')];
  lines.push('');
  lines.push(`| ${pad(out[0]).join(' | ')} |`);
  lines.push(`|${' --- |'.repeat(width)}`);
  for (const r of out.slice(1)) lines.push(`| ${pad(r).join(' | ')} |`);
  lines.push('');
}
