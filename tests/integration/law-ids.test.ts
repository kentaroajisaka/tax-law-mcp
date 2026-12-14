import { describe, it, expect } from 'vitest';
import { LAW_ID_MAP } from '../../src/lib/law-registry.js';
import { fetchLawData } from '../../src/lib/egov-client.js';

/**
 * LAW_ID_MAP に登録した law_id が e-Gov に実在するかを全件確認する。
 * 元号コードの取り違え（平成=4xx を昭和=3xx と書く等）を機械的に検出するためのもの。
 *
 * get_law と同じ取り方（fetchLawData）で確かめる。/law_data は特定の法令だけ 404 を返すことがあり
 * （2026-12-14 法人税法施行令・健康保険法・船員保険法。law_id は正しい）、
 * そのときは XML 版、現行版の版IDの順に取り直す。
 */
describe('LAW_ID_MAP の law_id 実在確認', () => {
  const entries = Object.entries(LAW_ID_MAP);

  it.each(entries)('%s (%s) が e-Gov に存在する', async (lawName, lawId) => {
    const result = await fetchLawData(lawId);
    expect(result.lawId).toBe(lawId);
    expect(result.data.law_info?.law_id, `${lawName} の law_id "${lawId}" と違う法令が返りました`).toBe(lawId);
    expect(result.lawTitle, `${lawName} の law_id "${lawId}" が空のタイトルを返しました`).toBeTruthy();
  }, 60000);
});
