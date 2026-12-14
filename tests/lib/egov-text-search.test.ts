import { describe, it, expect } from 'vitest';
import {
  toKanjiNumerals,
  integerToKanji,
  rankLawTitleHits,
  searchWithinLaw,
  getLawHint,
  type LawTitleHit,
  type LawLoader,
} from '../../src/lib/egov-text-search.js';

describe('toKanjiNumerals', () => {
  it('算用数字を法令の書き方の漢数字にする', () => {
    expect(toKanjiNumerals('23歳未満の扶養親族')).toBe('二十三歳未満の扶養親族');
    expect(toKanjiNumerals('８５０万円')).toBe('八百五十万円');
    expect(toKanjiNumerals('1,000円')).toBe('千円');
    expect(toKanjiNumerals('41条の15の5')).toBe('四十一条の十五の五');
    expect(toKanjiNumerals('15000')).toBe('一万五千');
    expect(toKanjiNumerals('10')).toBe('十');
  });
  it('小数と数字の無い言葉はそのまま', () => {
    expect(toKanjiNumerals('0.5')).toBe('0.5');
    expect(toKanjiNumerals('1,234.5')).toBe('1,234.5');
    expect(toKanjiNumerals('12,34')).toBe('12,34');
    expect(toKanjiNumerals('生命保険料控除')).toBe('生命保険料控除');
  });
  it('integerToKanji', () => {
    expect(integerToKanji(0)).toBe('零');
    expect(integerToKanji(110)).toBe('百十');
    expect(integerToKanji(100000000)).toBe('一億');
  });
});

const hit = (title: string, type = 'Act', id = 'X'): LawTitleHit => ({
  law_info: { law_id: id, law_type: type, law_num: '' },
  revision_info: { law_title: title },
});

describe('rankLawTitleHits', () => {
  it('完全一致→施行令・施行規則→前方一致→部分一致の順', () => {
    const hits = [
      hit('日本国における…の実施に伴う所得税法等の臨時特例に関する法律'),
      hit('所得税法施行規則', 'MinisterialOrdinance'),
      hit('所得税法及び消費税法の一部を改正する法律の施行等による…'),
      hit('所得税法施行令', 'CabinetOrder'),
      hit('所得税法'),
    ];
    expect(rankLawTitleHits('所得税法', hits).map((h) => h.revision_info!.law_title)).toEqual([
      '所得税法',
      '所得税法施行令',
      '所得税法施行規則',
      '所得税法及び消費税法の一部を改正する法律の施行等による…',
      '日本国における…の実施に伴う所得税法等の臨時特例に関する法律',
    ]);
  });
  it('廃止された法令は最後', () => {
    const repealed = { ...hit('租税特別措置法'), revision_info: { law_title: '租税特別措置法', repeal_status: 'Repeal' } };
    const ranked = rankLawTitleHits('租税特別措置', [repealed, hit('租税特別措置法施行令', 'CabinetOrder')]);
    expect(ranked[0].revision_info!.law_title).toBe('租税特別措置法施行令');
  });
});

const fakeLaw = {
  tag: 'Law',
  children: [
    { tag: 'LawNum', children: ['令和九年法律第一号'] },
    {
      tag: 'LawBody',
      children: [
        { tag: 'LawTitle', children: ['テスト法'] },
        {
          tag: 'MainProvision',
          children: [
            {
              tag: 'Article',
              attr: { Num: '41_15_5' },
              children: [
                { tag: 'ArticleCaption', children: ['（年齢二十三歳未満の扶養親族を有する場合の特例）'] },
                { tag: 'ArticleTitle', children: ['第四十一条の十五の五'] },
                { tag: 'Paragraph', attr: { Num: '1' }, children: [{ tag: 'Sentence', children: ['居住者が年齢二十三歳未満の扶養親族を有する場合'] }] },
                { tag: 'Paragraph', attr: { Num: '2' }, children: [{ tag: 'Sentence', children: ['前項の判定は十二月三十一日の現況による。'] }] },
              ],
            },
          ],
        },
        {
          tag: 'SupplProvision',
          attr: { AmendLawNum: '令和八年法律第十二号' },
          children: [
            {
              tag: 'Article',
              attr: { Num: '3' },
              children: [
                { tag: 'ArticleTitle', children: ['第三条'] },
                { tag: 'Paragraph', attr: { Num: '1' }, children: [{ tag: 'Sentence', children: ['二十三歳未満の扶養親族に関する経過措置'] }] },
              ],
            },
          ],
        },
      ],
    },
  ],
};

const loader: LawLoader = async () => ({ data: { law_full_text: fakeLaw }, lawId: '509AC0000000001', lawTitle: 'テスト法' });

describe('searchWithinLaw', () => {
  it('本則と附則の条・項を突き止め、get_law への渡し方を出す', async () => {
    const r = await searchWithinLaw({ lawName: 'テスト法', keyword: '23歳未満' }, loader);
    expect(r.searchedKeyword).toBe('二十三歳未満');
    expect(r.locations.map((l) => l.label)).toEqual([
      '第四十一条の十五の五 第1項',
      '附則（令和八年法律第十二号）第三条 第1項',
    ]);
    expect(getLawHint(r.lawId, r.locations[0])).toBe('get_law: law_name="509AC0000000001", article="41の15の5", paragraph=1');
    expect(getLawHint(r.lawId, r.locations[1])).toBe(
      'get_law: law_name="509AC0000000001", supplementary="令和八年法律第十二号", article="3", paragraph=1'
    );
  });
  it('空白で区切った言葉はすべて含む項だけ', async () => {
    const r = await searchWithinLaw({ lawName: 'テスト法', keyword: '十二月三十一日 現況' }, loader);
    expect(r.locations.map((l) => l.label)).toEqual(['第四十一条の十五の五 第2項']);
  });
});
