import { describe, it, expect, vi, afterEach } from 'vitest';
import { lawRevisionsCache, lawArticleCache } from '../../../src/lib/cache.js';
import { todayInJapan } from '../../../src/lib/egov-client.js';
import {
  getLawArticle,
  formatVersionNote,
  validateAsof,
  checkLaterAmendments,
  formatAsofNote,
} from '../../../src/lib/services/law-service.js';

describe('版の指定（asof）と後の改正の注記', () => {
  it('asof の形式を確かめる', () => {
    expect(() => validateAsof('2027-01-01')).not.toThrow();
    expect(() => validateAsof(undefined)).not.toThrow();
    expect(() => validateAsof('令和9年1月1日')).toThrow(/YYYY-MM-DD/);
    expect(() => validateAsof('2027/01/01')).toThrow(/YYYY-MM-DD/);
  });

  it('条が変わる改正があれば施行日と改正法を示す', () => {
    const note = formatVersionNote(
      { revisionId: 'x', enforcementDate: '2026-10-01', scheduled: false, status: 'CurrentEnforced' },
      {
        later: [
          { revisionId: 'a', enforcementDate: '2026-12-01', scheduled: false, changed: true,
            amendmentLawTitle: '所得税法等の一部を改正する法律', amendmentLawNum: '令和八年法律第十二号' },
          { revisionId: 'b', enforcementDate: '2027-04-01', scheduled: true, changed: false },
        ],
        unchecked: 0,
      },
    );
    expect(note).toContain('現行');
    expect(note).toContain('⚠ この版より後の改正でこの条が変わります');
    expect(note).toContain('2026-12-01 施行　所得税法等の一部を改正する法律（令和八年法律第十二号）');
    expect(note).not.toContain('2027-04-01');
    expect(note).toContain('asof="2026-12-01"');
  });

  it('条が変わらなければ警告を出さない', () => {
    const note = formatVersionNote(
      { revisionId: 'x', enforcementDate: '2026-10-01', scheduled: false, status: 'CurrentEnforced' },
      { later: [{ revisionId: 'a', enforcementDate: '2027-01-01', scheduled: false, changed: false }], unchecked: 0 },
    );
    expect(note).toContain('いずれもこの条を変えません');
    expect(note).not.toContain('⚠');
  });

  // 実 API: 所得税法86条（基礎控除）は令和8年改正（未施行）で金額が変わる
  it('所得税法86条：asof を指定すると改正後の版を取得できる', async () => {
    const after = await getLawArticle({ lawName: '所得税法', article: '86', asof: '2027-01-01' });
    expect(after.text).toContain('六十二万円');
    expect(after.version?.asof).toBe('2027-01-01');

    const past = await getLawArticle({ lawName: '所得税法', article: '86', asof: '2020-12-31', checkAmendments: false });
    expect(past.text).toContain('四十八万円');
    expect(past.amendments).toBeUndefined();
  }, 60000);
});

describe('後の改正の判定（e-Gov をモック）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    lawRevisionsCache.clear();
    lawArticleCache.clear();
  });

  /** 版 A（基準）→ B → C。snapshots は版IDごとの1条分（undefined は 404） */
  function stub(lawId: string, snapshots: Record<string, string | undefined>) {
    const revisions = {
      revisions: [
        { law_revision_id: `${lawId}_C`, amendment_enforcement_date: '2028-04-01', current_revision_status: 'UnEnforced' },
        { law_revision_id: `${lawId}_B`, amendment_enforcement_date: '2027-04-01', current_revision_status: 'UnEnforced' },
        { law_revision_id: `${lawId}_A`, amendment_enforcement_date: '2026-04-01', current_revision_status: 'CurrentEnforced' },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/law_revisions/')) return new Response(JSON.stringify(revisions), { status: 200 });
      const id = Object.keys(snapshots).find((k) => url.includes(`/law_data/${lawId}_${k}?`));
      const text = id ? snapshots[id] : undefined;
      if (text === undefined) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify({ law_full_text: { tag: 'Article', attr: { Num: '30' }, children: [text] } }), { status: 200 });
    }));
  }

  it('B が変えて C は変えないなら、B だけを示す', async () => {
    stub('L1', { A: 'x', B: 'y', C: 'y' });
    const r = await checkLaterAmendments('L1', 'L1_A', '30');
    expect(r.later.map((x) => x.changed)).toEqual([true, false]);
  });

  it('間の版 B が取れなければ、C の違いを C の改正のせいにしない', async () => {
    stub('L2', { A: 'x', B: undefined, C: 'y' });
    const r = await checkLaterAmendments('L2', 'L2_A', '30');
    expect(r.later.map((x) => x.changed)).toEqual([null, null]);
    expect(r.error).toMatch(/確かめられません/);
  });

  it('改正履歴が取れなかったら「ありません」と言わない', () => {
    const note = formatVersionNote(
      { revisionId: 'x', enforcementDate: '2026-10-01', scheduled: false, status: 'CurrentEnforced' },
      { later: [], unchecked: 0, error: '後の改正を確かめられませんでした（e-Gov API 改正履歴エラー: 500）' },
    );
    expect(note).not.toContain('ありません');
    expect(note).toContain('確かめられませんでした');
  });

  it('版の情報が無ければ、黙って省かずにそう書く', () => {
    expect(formatVersionNote(undefined, undefined)).toContain('確かめられませんでした');
  });

  it('別の条や形の違う応答は比べない（確かめられず）', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/law_revisions/')) {
        return new Response(JSON.stringify({ revisions: [
          { law_revision_id: 'L3_B', amendment_enforcement_date: '2027-04-01' },
          { law_revision_id: 'L3_A', amendment_enforcement_date: '2026-04-01' },
        ] }), { status: 200 });
      }
      return new Response(JSON.stringify({ law_full_text: {} }), { status: 200 });
    }));
    const r = await checkLaterAmendments('L3', 'L3_A', '30');
    expect(r.later.map((x) => x.changed)).toEqual([null]);
  });

  it('asof の一行と、日本時間の今日', () => {
    expect(formatAsofNote(undefined)).toBe('');
    expect(formatAsofNote('2027-01-01')).toContain('asof=2027-01-01');
    // 2026-12-31 15:00 UTC = 2027-01-01 0:00 JST
    expect(todayInJapan(new Date('2026-12-31T15:00:00Z'))).toBe('2027-01-01');
    expect(todayInJapan(new Date('2026-12-31T14:59:59Z'))).toBe('2026-12-31');
  });
});
