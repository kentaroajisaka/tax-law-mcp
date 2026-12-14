import { describe, it, expect } from 'vitest';
import { LAW_ID_MAP } from '../../src/lib/law-registry.js';
import { parseLawXml } from '../../src/lib/egov-xml.js';

/**
 * LAW_ID_MAP に登録した law_id が e-Gov に実在するかを全件確認する。
 * 元号コードの取り違え（平成=4xx を昭和=3xx と書く等）を機械的に検出するためのもの。
 *
 * get_law と同じ順に確かめる: まず /law_data、404 なら /law_file/xml。
 * /law_data は特定の法令だけ 404 を返すことがある（2026-12-14 法人税法施行令。law_id は正しく、XML 版は取れる）。
 */
describe('LAW_ID_MAP の law_id 実在確認', () => {
  const entries = Object.entries(LAW_ID_MAP);

  it.each(entries)('%s (%s) が e-Gov に存在する', async (lawName, lawId) => {
    const res = await fetch(`https://laws.e-gov.go.jp/api/2/law_data/${lawId}?response_format=json`, {
      headers: { Accept: 'application/json' },
    });
    let title = '';
    if (res.status === 404) {
      const xmlRes = await fetch(`https://laws.e-gov.go.jp/api/2/law_file/xml/${lawId}`);
      expect(xmlRes.status, `${lawName} の law_id "${lawId}" が e-Gov で見つかりません`).toBe(200);
      const law = parseLawXml(await xmlRes.text());
      const body = law.children?.find((c) => typeof c !== 'string' && c.tag === 'LawBody');
      const t = typeof body !== 'string' ? body?.children?.find((c) => typeof c !== 'string' && c.tag === 'LawTitle') : undefined;
      title = t && typeof t !== 'string' ? (t.children ?? []).filter((c) => typeof c === 'string').join('') : '';
    } else {
      expect(res.status, `${lawName} の law_id "${lawId}" が e-Gov で見つかりません`).toBe(200);
      const json = await res.json();
      title = json?.revision_info?.law_title ?? '';
    }
    expect(title, `${lawName} の law_id "${lawId}" が空のタイトルを返しました`).toBeTruthy();
  }, 60000);
});
