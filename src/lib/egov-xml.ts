/**
 * e-Gov 法令XML（/law_file/xml/{law_id}）を、/law_data の JSON と同じ形（EgovNode）に変換する。
 *
 * /law_data が特定の法令だけ 404 を返すことがある（2026-12-14、法人税法施行令 340CO0000000097）。
 * そのとき /law_file/xml は取れるので、XML を JSON と同じ木に直して既存の解析処理に渡す。
 *
 * e-Gov の法令XMLは要素・属性・文字だけで、CDATA や DTD は使っていない。
 * 要素と要素の間の改行・字下げ（空白だけの文字）は JSON 版に無いので捨てる。
 */

import type { EgovNode } from './types.js';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

const ATTR_RE = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

function parseAttrs(src: string): Record<string, string> | undefined {
  let attr: Record<string, string> | undefined;
  for (const m of src.matchAll(ATTR_RE)) {
    (attr ??= {})[m[1]] = decodeEntities(m[3] ?? m[4] ?? '');
  }
  return attr;
}

/** 法令XMLの文字列を EgovNode の木にする。根の要素（通常 Law）を返す。 */
export function parseLawXml(xml: string): EgovNode {
  const root: EgovNode = { tag: '#root', children: [] };
  const stack: EgovNode[] = [root];
  // 属性値の中の「>」「/>」でタグを切らないよう、属性は引用符ごと読む
  const tagRe = /<(\/?)([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<![^>]*>/g;
  let last = 0;

  const pushText = (raw: string) => {
    if (/^[ \t\r\n]*$/.test(raw)) return; // 全角空白は本文なので残す
    const parent = stack[stack.length - 1];
    (parent.children ??= []).push(decodeEntities(raw));
  };

  for (const m of xml.matchAll(tagRe)) {
    pushText(xml.slice(last, m.index));
    last = m.index! + m[0].length;
    if (m[5] !== undefined) {
      // CDATA（e-Gov では使われていないが、来たら文字として扱う）
      if (m[5] !== '') (stack[stack.length - 1].children ??= []).push(m[5]);
      continue;
    }
    if (m[2] === undefined) continue; // 宣言・コメント
    const [, closing, tag, rest, selfClosing] = m;
    if (closing) {
      const top = stack.pop();
      if (!top || top.tag !== tag) throw new Error(`法令XMLの形が不正です（</${tag}> の対応が取れません）`);
      continue;
    }
    const node: EgovNode = { tag };
    node.attr = parseAttrs(rest) ?? {}; // JSON 版と同じく属性が無くても {} を持たせる
    node.children = [];
    (stack[stack.length - 1].children ??= []).push(node);
    if (!selfClosing) stack.push(node);
  }
  pushText(xml.slice(last));
  if (stack.length !== 1) throw new Error(`法令XMLの形が不正です（<${stack[stack.length - 1].tag}> が閉じていません）`);

  const top = (root.children ?? []).find((c): c is EgovNode => typeof c !== 'string');
  if (!top) throw new Error('法令XMLに要素がありません');
  return top;
}

/**
 * 法令XMLの根（Law 要素）から、/law_data の law_info 相当を組み立てる。
 * 解析処理は law_full_text しか見ないが、型をそろえるために最低限を埋める。
 */
export function lawInfoFromXml(law: EgovNode, lawId: string): {
  law_id: string; law_type: string; law_num: string; promulgation_date: string;
  law_num_era?: string; law_num_year?: number; law_num_num?: string;
} {
  const a = law.attr ?? {};
  const lawNumNode = (law.children ?? []).find((c): c is EgovNode => typeof c !== 'string' && c.tag === 'LawNum');
  const lawNum = (lawNumNode?.children ?? []).filter((c): c is string => typeof c === 'string').join('');
  return {
    law_id: lawId,
    law_type: a.LawType ?? '',
    law_num: lawNum,
    promulgation_date: '',
    law_num_era: a.Era,
    law_num_year: a.Year ? Number(a.Year) : undefined,
    law_num_num: a.Num,
  };
}
