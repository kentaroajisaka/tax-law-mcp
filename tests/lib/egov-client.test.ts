import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchLawData, isLawId, fetchArticleSnapshot, ARTICLE_MISSING } from '../../src/lib/egov-client.js';
import { LAW_ID_MAP } from '../../src/lib/law-registry.js';
import { lawDataCache, lawSearchCache, lawArticleCache } from '../../src/lib/cache.js';
import type { EgovLawData } from '../../src/lib/types.js';

describe('isLawId', () => {
  // e-Gov API v2 が実際に返す law_id の形。
  // 旧実装の /^\d{15}$/ はこのいずれにもマッチせず、law_id 直接指定が機能していなかった。
  it.each([
    ['340AC0000000033', '法律（所得税法）'],
    ['405AC0000000088', '法律（行政手続法・プリセット未登録）'],
    ['340CO0000000096', '政令（所得税法施行令）'],
    ['105DF0000000337', '太政官布告'],
    ['340M50000040011', '府省令（所得税法施行規則）'],
    ['122M10000001012', '府省令'],
    ['348RJNJ10004000', '規則（英字4文字コード）'],
    ['348M50010D40002', '府省令（中間に英字）'],
    ['416M60001FCA002', '府省令（英字3文字混在）'],
    ['321CONSTITUTION', '日本国憲法'],
  ])('%s を law_id として認識する（%s）', (id) => {
    expect(isLawId(id)).toBe(true);
  });

  it.each([
    ['所得税法', '法令名'],
    ['行政手続法', '法令名'],
    ['所法', '略称'],
    ['340AC000000003', '14文字（短い）'],
    ['340AC00000000333', '16文字（長い）'],
    ['340ac0000000033', '小文字'],
    ['3400C0000000033', '4文字目が数字（種別コードなし）'],
    ['340AC00000000 3', '空白混入'],
    ['', '空文字'],
  ])('%s は law_id として扱わない（%s）', (input) => {
    expect(isLawId(input)).toBe(false);
  });

  // レジストリのプリセット値と判定ロジックが乖離すると
  // law_id 直接指定が黙って壊れるため、両者を突き合わせて固定する。
  it('LAW_ID_MAP のプリセット値はすべて law_id パターンに一致する', () => {
    for (const [name, id] of Object.entries(LAW_ID_MAP)) {
      expect(isLawId(id), `${name}: ${id}`).toBe(true);
    }
  });
});

/** extractLawTitle が読める最小限の EgovLawData を組み立てる */
function makeLawData(lawId: string, title: string): EgovLawData {
  return {
    law_info: {
      law_id: lawId,
      law_type: 'Act',
      law_num: '平成五年法律第八十八号',
      promulgation_date: '1993-11-12',
    },
    law_full_text: {
      tag: 'Law',
      children: [{ tag: 'LawTitle', children: [title] }],
    },
  };
}

describe('fetchLawData — law_id 直接指定', () => {
  beforeEach(() => {
    lawDataCache.clear();
    lawSearchCache.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** fetch をモックして、呼ばれた URL を記録する */
  function stubFetch(lawId: string, title: string): string[] {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        urls.push(String(input));
        return new Response(JSON.stringify(makeLawData(lawId, title)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );
    return urls;
  }

  it('プリセット未登録の law_id をキーワード検索にフォールバックせず直接取得する', async () => {
    const urls = stubFetch('405AC0000000088', '行政手続法');

    const result = await fetchLawData('405AC0000000088');

    expect(result.lawId).toBe('405AC0000000088');
    expect(result.lawTitle).toBe('行政手続法');
    // law_data を1回叩くだけ。/laws?keyword=... の検索は発生しない
    expect(urls).toEqual(['https://laws.e-gov.go.jp/api/2/law_data/405AC0000000088?response_format=json']);
  });

  it('日本国憲法 (321CONSTITUTION) も law_id として直接取得できる', async () => {
    const urls = stubFetch('321CONSTITUTION', '日本国憲法');

    const result = await fetchLawData('321CONSTITUTION');

    expect(result.lawId).toBe('321CONSTITUTION');
    expect(urls).toEqual(['https://laws.e-gov.go.jp/api/2/law_data/321CONSTITUTION?response_format=json']);
  });

  it('府省令の law_id (M形式) も直接取得できる', async () => {
    const urls = stubFetch('340M50000040011', '所得税法施行規則');

    const result = await fetchLawData('340M50000040011');

    expect(result.lawId).toBe('340M50000040011');
    expect(urls).toEqual(['https://laws.e-gov.go.jp/api/2/law_data/340M50000040011?response_format=json']);
  });

  it('プリセット登録済みの法令名は従来どおり law_id に解決される', async () => {
    const urls = stubFetch('340AC0000000033', '所得税法');

    const result = await fetchLawData('所得税法');

    expect(result.lawId).toBe('340AC0000000033');
    expect(urls).toEqual(['https://laws.e-gov.go.jp/api/2/law_data/340AC0000000033?response_format=json']);
  });

  it('law_id 形式でない未知の法令名は従来どおりキーワード検索に回る', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ laws: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );

    await expect(fetchLawData('存在しない架空の法律')).rejects.toThrow('法令が見つかりません');
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/api/2/laws?');
  });

  it('存在しない law_id は 404 をそのまま報告する（検索にフォールバックしない）', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        urls.push(String(input));
        return new Response('Not Found', { status: 404, statusText: 'Not Found' });
      })
    );

    await expect(fetchLawData('999ZZ0000000000')).rejects.toThrow(
      '法令が見つかりません (law_id: 999ZZ0000000000)'
    );
    // law_data が 404 なら XML 版と版の一覧も確かめ、どれも 404 のときだけ「見つかりません」にする
    expect(urls).toEqual([
      'https://laws.e-gov.go.jp/api/2/law_data/999ZZ0000000000?response_format=json',
      'https://laws.e-gov.go.jp/api/2/law_file/xml/999ZZ0000000000',
      'https://laws.e-gov.go.jp/api/2/law_revisions/999ZZ0000000000',
    ]);
  });

  it('law_data だけ 404 の法令は law_file/xml で取り直す（2026-12-14 法人税法施行令）', async () => {
    const urls: string[] = [];
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<Law Era="Showa" Year="40" Num="097" LawType="CabinetOrder"><LawNum>昭和四十年政令第九十七号</LawNum><LawBody><LawTitle Kana="ほうじんぜいほうしこうれい">法人税法施行令</LawTitle>
    <MainProvision><Article Num="1"><ArticleCaption>（定義）</ArticleCaption><ArticleTitle>第一条</ArticleTitle>
      <Paragraph Num="1"><ParagraphNum/><ParagraphSentence><Sentence Num="1">この政令において「国内」&amp;「国外」とは、　次による。</Sentence></ParagraphSentence></Paragraph>
    </Article></MainProvision></LawBody></Law>`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        urls.push(url);
        if (url.includes('/law_file/xml/')) return new Response(xml, { status: 200 });
        return new Response('Not Found', { status: 404, statusText: 'Not Found' });
      })
    );

    const result = await fetchLawData('法人税法施行令');

    expect(result.lawId).toBe('340CO0000000097');
    expect(result.lawTitle).toBe('法人税法施行令');
    expect(result.data.law_info.law_num).toBe('昭和四十年政令第九十七号');
    expect(urls).toEqual([
      'https://laws.e-gov.go.jp/api/2/law_data/340CO0000000097?response_format=json',
      'https://laws.e-gov.go.jp/api/2/law_file/xml/340CO0000000097',
    ]);
    const { extractArticle } = await import('../../src/lib/egov-parser.js');
    const art = extractArticle(result.data, '1');
    // 実体参照は戻し、全角空白は本文として残す
    expect(JSON.stringify(art)).toContain('この政令において「国内」&「国外」とは、　次による。');
  });

  it('XML 版も 404 なら、版の一覧から現行版の版IDで取り直す（2026-12-14 健康保険法）', async () => {
    const urls: string[] = [];
    const revId = '211AC0000000070_20261001_507AC0000000087';
    const revisions = {
      law_info: { law_id: '211AC0000000070' },
      revisions: [
        { law_revision_id: '211AC0000000070_20280401_507AC0000000087', current_revision_status: 'UnEnforced' },
        { law_revision_id: revId, current_revision_status: 'CurrentEnforced' },
        { law_revision_id: '211AC0000000070_20260401_506AC0000000047', current_revision_status: 'PreviousEnforced' },
      ],
    };
    const json = {
      law_info: { law_id: '211AC0000000070' },
      revision_info: { law_title: '健康保険法' },
      law_full_text: { tag: 'Law', attr: {}, children: [{ tag: 'LawBody', attr: {}, children: [{ tag: 'LawTitle', attr: {}, children: ['健康保険法'] }] }] },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_revisions/')) return new Response(JSON.stringify(revisions), { status: 200 });
      if (url.includes(`/law_data/${revId}`)) return new Response(JSON.stringify(json), { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));

    const result = await fetchLawData('211AC0000000070');

    expect(result.lawTitle).toBe('健康保険法');
    expect(urls).toEqual([
      `https://laws.e-gov.go.jp/api/2/law_data/211AC0000000070?response_format=json`,
      `https://laws.e-gov.go.jp/api/2/law_file/xml/211AC0000000070`,
      `https://laws.e-gov.go.jp/api/2/law_revisions/211AC0000000070`,
      `https://laws.e-gov.go.jp/api/2/law_data/${revId}?response_format=json`,
    ]);
  });

  it('版IDの JSON も 404 なら、版IDの XML で取る', async () => {
    const urls: string[] = [];
    const revId = '314AC0000000073_20261001_507AC0000000087';
    const revisions = { revisions: [{ law_revision_id: revId, current_revision_status: 'CurrentEnforced' }] };
    const xml = `<Law Era="Showa" LawType="Act"><LawNum>昭和十四年法律第七十三号</LawNum><LawBody><LawTitle>船員保険法</LawTitle></LawBody></Law>`;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_revisions/')) return new Response(JSON.stringify(revisions), { status: 200 });
      if (url.includes(`/law_file/xml/${revId}`)) return new Response(xml, { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));

    const result = await fetchLawData('314AC0000000073');

    expect(result.lawTitle).toBe('船員保険法');
    expect(result.lawId).toBe('314AC0000000073');
    expect(urls).toEqual([
      `https://laws.e-gov.go.jp/api/2/law_data/314AC0000000073?response_format=json`,
      `https://laws.e-gov.go.jp/api/2/law_file/xml/314AC0000000073`,
      `https://laws.e-gov.go.jp/api/2/law_revisions/314AC0000000073`,
      `https://laws.e-gov.go.jp/api/2/law_data/${revId}?response_format=json`,
      `https://laws.e-gov.go.jp/api/2/law_file/xml/${revId}`,
    ]);
  });

  it('版の一覧に現行版が無ければ「法令が見つかりません」', async () => {
    const revisions = { revisions: [{ law_revision_id: '211AC0000000070_20280401_507AC0000000087', current_revision_status: 'UnEnforced' }] };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input).includes('/law_revisions/')) return new Response(JSON.stringify(revisions), { status: 200 });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    await expect(fetchLawData('211AC0000000070')).rejects.toThrow('法令が見つかりません (law_id: 211AC0000000070)');
  });

  it.each([
    ['版の一覧が 500', '/law_revisions/', () => new Response('err', { status: 500, statusText: 'Internal Server Error' }), 'e-Gov API エラー: 500'],
    ['版の一覧の形が違う', '/law_revisions/', () => new Response('{"revisions": null}', { status: 200 }), '形式が不正'],
    ['版の一覧が壊れた JSON', '/law_revisions/', () => new Response('{"revisions": [', { status: 200 }), '不正なJSON'],
  ])('%s なら「見つかりません」でなく e-Gov のエラーにする', async (_name, path, make, message) => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      if (String(input).includes(path)) return make();
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    const err = await fetchLawData('211AC0000000070').then(() => null, (e: Error) => e);
    expect(err?.message).toContain(message);
    expect(err?.message).not.toContain('見つかりません');
  });

  it('版IDの law_data が 500 なら、XML に進まず e-Gov のエラーにする', async () => {
    const urls: string[] = [];
    const revId = '211AC0000000070_20261001_507AC0000000087';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_revisions/')) {
        return new Response(JSON.stringify({ revisions: [{ law_revision_id: revId, current_revision_status: 'CurrentEnforced' }] }), { status: 200 });
      }
      if (url.includes(`/law_data/${revId}`)) return new Response('err', { status: 500, statusText: 'Internal Server Error' });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    await expect(fetchLawData('211AC0000000070')).rejects.toThrow('e-Gov API エラー: 500');
    expect(urls).toHaveLength(4);
  });

  it('law_data が 200 でも本文の形が違えばエラーにする', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"law_full_text":{"tag":"Error","attr":{},"children":[]}}', { status: 200 })));
    await expect(fetchLawData('340AC0000000033')).rejects.toThrow('レスポンス形式が不正');
  });

  it('law_file/xml が 404 以外のエラーなら、取り直さずにエラーにする', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_file/xml/')) return new Response('err', { status: 500, statusText: 'Internal Server Error' });
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    await expect(fetchLawData('211AC0000000070')).rejects.toThrow('e-Gov API エラー: 500');
    expect(urls).toHaveLength(2);
  });

  it('law_data が JSON でなく XML（law_data_response）を返しても読む（2026-12-14 地方税法）', async () => {
    const xml = `<law_data_response><attached_files_info/><law_info><law_id>325AC0000000226</law_id></law_info>
<law_full_text><Law Era="Showa" LawType="Act"><LawNum>昭和二十五年法律第二百二十六号</LawNum><LawBody><LawTitle>地方税法</LawTitle></LawBody></Law></law_full_text></law_data_response>`;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml' } })));

    const result = await fetchLawData('325AC0000000226');

    expect(result.lawTitle).toBe('地方税法');
    expect(result.data.law_full_text.tag).toBe('Law');
  });

  it('e-Gov が HTML のお知らせを返したら、XML として読まずに分かるエラーにする', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!DOCTYPE html><html><head><title>メンテナンス中</title></head><body></body></html>', { status: 200 })));
    await expect(fetchLawData('340AC0000000033')).rejects.toThrow('e-Gov API の応答を読めません (law_id: 340AC0000000033)');
  });

  it('e-Gov 実 API からも law_id 直接指定で取得できる', async () => {
    const result = await fetchLawData('405AC0000000088');
    expect(result.lawId).toBe('405AC0000000088');
    expect(result.lawTitle).toBe('行政手続法');
  }, 15000);
});

/** /laws の検索結果1件分 */
function searchHit(lawId: string, title: string, abbrev: string | null = null) {
  return {
    law_info: { law_id: lawId, law_type: 'Act', law_num: '', promulgation_date: '' },
    revision_info: { law_title: title, abbrev, repeal_status: 'None' },
  };
}

describe('fetchLawData — 法令名の解決', () => {
  beforeEach(() => {
    lawDataCache.clear();
    lawSearchCache.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** /laws は検索結果、/law_data は法令本文を返す fetch モック。呼ばれた URL を記録する */
  function stubSearchAndData(laws: unknown[], lawId: string, title: string): string[] {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        urls.push(url);
        const body = url.includes('/laws?') ? { laws } : makeLawData(lawId, title);
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );
    return urls;
  }

  it('法令名検索は law_title で行う（/laws は keyword を黙って無視し、全法令を law_id 順に返すため）', async () => {
    const urls = stubSearchAndData(
      [searchHit('343AC1000000089', '社会保険労務士法', '社労士法')],
      '343AC1000000089',
      '社会保険労務士法'
    );

    const result = await fetchLawData('社会保険労務士法');

    expect(result.lawId).toBe('343AC1000000089');
    const searchUrl = new URL(urls[0]);
    expect(searchUrl.pathname).toBe('/api/2/laws');
    expect(searchUrl.searchParams.get('law_title')).toBe('社会保険労務士法');
    expect(searchUrl.searchParams.has('keyword')).toBe(false);
  });

  it('部分一致の候補が先に並んでいても、法令名が完全一致する法令を選ぶ', async () => {
    const urls = stubSearchAndData(
      [
        searchHit('343AC1000000089', '社会保険労務士法', '社労士法'),
        searchHit('343CO0000000327', '社会保険労務士法施行令', '社労士法施行令'),
      ],
      '343CO0000000327',
      '社会保険労務士法施行令'
    );

    const result = await fetchLawData('社会保険労務士法施行令');

    expect(result.lawId).toBe('343CO0000000327');
    expect(urls[1]).toBe('https://laws.e-gov.go.jp/api/2/law_data/343CO0000000327?response_format=json');
  });

  it('e-Gov に登録された略称の完全一致でも解決する', async () => {
    stubSearchAndData(
      [searchHit('343AC1000000089', '社会保険労務士法', '社労士法')],
      '343AC1000000089',
      '社会保険労務士法'
    );

    const result = await fetchLawData('社労士法');

    expect(result.lawId).toBe('343AC1000000089');
  });

  it('完全一致がなければ別の法令を返さず、候補つきで見つからないと報告する', async () => {
    const urls = stubSearchAndData(
      [searchHit('343AC1000000089', '社会保険労務士法', '社労士法')],
      '343AC1000000089',
      '社会保険労務士法'
    );

    await expect(fetchLawData('社会保険労務')).rejects.toThrow(/完全一致なし.*社会保険労務士法/);
    // 法令本文（/law_data）は取りに行かない
    expect(urls).toHaveLength(1);
  });
});

describe('fetchLawData — asof（版の指定日）', () => {
  beforeEach(() => {
    lawDataCache.clear();
    lawSearchCache.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asof を law_data に渡し、キャッシュは日付ごとに分ける', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify(makeLawData('340AC0000000033', '所得税法')), { status: 200 });
    }));
    await fetchLawData('340AC0000000033', '2027-01-01');
    await fetchLawData('340AC0000000033', '2027-01-01');
    await fetchLawData('340AC0000000033');
    expect(urls).toEqual([
      'https://laws.e-gov.go.jp/api/2/law_data/340AC0000000033?response_format=json&asof=2027-01-01',
      'https://laws.e-gov.go.jp/api/2/law_data/340AC0000000033?response_format=json',
    ]);
  });

  it('404 の取り直しでも asof を守る：XML 版に asof を付け、版の一覧からはその日に施行されている版を選ぶ', async () => {
    const urls: string[] = [];
    const want = '211AC0000000070_20261001_507AC0000000087';
    const revisions = {
      revisions: [
        { law_revision_id: '211AC0000000070_20280401_507AC0000000087', amendment_enforcement_date: '2028-04-01', current_revision_status: 'UnEnforced' },
        { law_revision_id: want, amendment_enforcement_date: '2026-10-01', current_revision_status: 'UnEnforced' },
        { law_revision_id: '211AC0000000070_20260401_506AC0000000047', amendment_enforcement_date: '2026-04-01', current_revision_status: 'CurrentEnforced' },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_revisions/')) return new Response(JSON.stringify(revisions), { status: 200 });
      if (url.includes(`/law_data/${want}`)) {
        return new Response(JSON.stringify(makeLawData('211AC0000000070', '健康保険法')), { status: 200 });
      }
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));

    const result = await fetchLawData('211AC0000000070', '2027-01-01');

    expect(result.lawTitle).toBe('健康保険法');
    expect(urls).toEqual([
      'https://laws.e-gov.go.jp/api/2/law_data/211AC0000000070?response_format=json&asof=2027-01-01',
      'https://laws.e-gov.go.jp/api/2/law_file/xml/211AC0000000070?asof=2027-01-01',
      'https://laws.e-gov.go.jp/api/2/law_revisions/211AC0000000070',
      `https://laws.e-gov.go.jp/api/2/law_data/${want}?response_format=json`,
    ]);
  });
});

describe('fetchArticleSnapshot（版ごとの1条）', () => {
  beforeEach(() => {
    lawArticleCache.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('「存在しません」の 400 はその版に条が無い印にする', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('要素（elm）に合致する要素が法令本文に存在しません', { status: 400 })));
    await expect(fetchArticleSnapshot('rev1', '30')).resolves.toBe(ARTICLE_MISSING);
  });

  it('404 は条が無いとは決めず、エラーにする（確かめられず扱い）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' })));
    await expect(fetchArticleSnapshot('rev2', '30')).rejects.toThrow(/404/);
  });

  it('JSON を明示して1条だけ取る', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ law_full_text: { tag: 'Article', attr: { Num: '42_4' }, children: [] } }), { status: 200 });
    }));
    await fetchArticleSnapshot('rev3', '42_4');
    expect(urls).toEqual([
      'https://laws.e-gov.go.jp/api/2/law_data/rev3?response_format=json&elm=MainProvision-Article_42_4',
    ]);
  });
});
