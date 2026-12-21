/**
 * get_law の改正チェック（checkLaterAmendments）の期限
 * e-Gov が遅いとき、10秒（AMENDMENT_CHECK_TIMEOUT_MS）で打ち切り、
 * 本文はそのまま「確かめられませんでした」の注記付きで返す。
 * e-Gov には接続しない（fetch をモックする）。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  lawDataCache,
  lawSearchCache,
  lawRevisionsCache,
  lawArticleCache,
} from '../../../src/lib/cache.js';
import { todayInJapan } from '../../../src/lib/egov-client.js';
import {
  getLawArticle,
  checkLaterAmendments,
  formatVersionNote,
  AMENDMENT_CHECK_TIMEOUT_MS,
} from '../../../src/lib/services/law-service.js';

/** e-Gov 法令検索 API の消費税法（law-registry のプリセット値） */
const LAW_ID = '363AC0000000108';
const REV_A = `${LAW_ID}_A`;

/** fetch の引数から signal を取り出すための型 */
type FetchInit = { signal?: AbortSignal };

function abortError(): Error {
  return new DOMException('The operation was aborted', 'AbortError');
}

/** signal が切れるまで解決しない Promise（e-Gov の遅さを再現する） */
function hangUntilAbort(signal?: AbortSignal): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    signal?.addEventListener(
      'abort',
      () => reject(abortError()),
      { once: true },
    );
  });
}

/** extractArticle が読める、第30条1項だけのテスト用法令 */
function makeLawBody(): Record<string, unknown> {
  return {
    law_info: {
      law_id: LAW_ID,
      law_type: 'Act',
      law_num: '昭和六十三年法律第百八号',
      promulgation_date: '1988-12-02',
    },
    revision_info: {
      law_revision_id: REV_A,
      law_title: '消費税法',
      amendment_enforcement_date: '2026-04-01',
      current_revision_status: 'CurrentEnforced',
    },
    law_full_text: {
      tag: 'Law',
      children: [
        { tag: 'LawNum', children: ['昭和六十三年法律第百八号'] },
        {
          tag: 'LawBody',
          children: [
            { tag: 'LawTitle', children: ['消費税法'] },
            {
              tag: 'MainProvision',
              children: [
                {
                  tag: 'Article',
                  attr: { Num: '30' },
                  children: [
                    { tag: 'ArticleCaption', children: ['（税率）'] },
                    { tag: 'ArticleTitle', children: ['第三十条'] },
                    {
                      tag: 'Paragraph',
                      attr: { Num: '1' },
                      children: [
                        { tag: 'ParagraphNum' },
                        {
                          tag: 'ParagraphSentence',
                          children: [{ tag: 'Sentence', children: ['この条はテスト用の条文である。'] }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

/** 版 A（基準・現行）→ B → C。snapshots は版ごとの1条分（undefined は 404） */
function revisionsFixture() {
  return {
    revisions: [
      { law_revision_id: `${LAW_ID}_C`, amendment_enforcement_date: '2028-04-01', current_revision_status: 'UnEnforced' },
      { law_revision_id: `${LAW_ID}_B`, amendment_enforcement_date: '2027-04-01', current_revision_status: 'UnEnforced' },
      { law_revision_id: REV_A, amendment_enforcement_date: '2026-04-01', current_revision_status: 'CurrentEnforced' },
    ],
  };
}

describe('改正チェックの期限', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    lawDataCache.clear();
    lawSearchCache.clear();
    lawRevisionsCache.clear();
    lawArticleCache.clear();
  });

  it('期限の定数は10秒', () => {
    expect(AMENDMENT_CHECK_TIMEOUT_MS).toBe(10_000);
  });

  it('期限を超えたら、本文と「確かめられませんでした」の注記が返る', async () => {
    // 本文（law_data）は取れるが、版の一覧（law_revisions）で e-Gov が遅い
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: FetchInit) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/law_revisions/')) return hangUntilAbort(init?.signal);
      if (!url.includes('elm=')) return new Response(JSON.stringify(makeLawBody()), { status: 200 });
      return new Response('Not Found', { status: 404 });
    }));

    const started = Date.now();
    const r = await getLawArticle({ lawName: '消費税法', article: '30', amendmentTimeoutMs: 300 });
    const elapsed = Date.now() - started;

    // 本文はそのまま返る
    expect(r.text).toContain('この条はテスト用の条文である');
    expect(r.version?.revisionId).toBe(REV_A);
    // 改正チェックは期限切れで断念し、注記は「確かめられませんでした」の形
    expect(r.amendments?.error).toMatch(/時間切れ/);
    const note = formatVersionNote(r.version, r.amendments);
    expect(note).toContain('【この版より後の改正】確かめられませんでした。');
    expect(note).not.toContain('ありません（e-Gov に収録されている範囲）');
    // 60秒で失敗するくらいまで引っ張らない
    expect(elapsed).toBeLessThan(10_000);
    // 版の一覧で止まり、1条分の問い合わせには進んでいない
    expect(urls.some((u) => u.includes('elm='))).toBe(false);
  }, 15_000);

  it('期限内なら、今までどおりの結果になる', async () => {
    // B が条を変え、C は変えない
    const snapshots: Record<string, string | undefined> = { A: 'x', B: 'y', C: 'y' };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/law_revisions/')) return new Response(JSON.stringify(revisionsFixture()), { status: 200 });
      if (!url.includes('elm=')) return new Response(JSON.stringify(makeLawBody()), { status: 200 });
      const key = Object.keys(snapshots).find((k) => url.includes(`/law_data/${LAW_ID}_${k}?`));
      const text = key ? snapshots[key] : undefined;
      if (text === undefined) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify({ law_full_text: { tag: 'Article', attr: { Num: '30' }, children: [text] } }), { status: 200 });
    }));

    const r = await checkLaterAmendments(LAW_ID, REV_A, '30', 5_000);
    expect(r.later.map((x) => x.changed)).toEqual([true, false]);
    expect(r.error).toBeUndefined();
    expect(formatVersionNote({ revisionId: REV_A, enforcementDate: '2026-04-01', scheduled: false, status: 'CurrentEnforced' }, r))
      .toContain('⚠ この版より後の改正でこの条が変わります');

    // get_law 全体でも、期限内なら今までどおり（本文＋変わるときの注記）
    const g = await getLawArticle({ lawName: '消費税法', article: '30', amendmentTimeoutMs: 5_000 });
    expect(g.text).toContain('この条はテスト用の条文である');
    expect(g.amendments?.later.map((x) => x.changed)).toEqual([true, false]);
    expect(formatVersionNote(g.version, g.amendments)).toContain('⚠ この版より後の改正でこの条が変わります');
  }, 20_000);

  it('期限を超えたあと、残りの問い合わせが走り続けない', async () => {
    // 版の一覧はキャッシュに入れておき、版ごとの1条の取得だけを測る。
    // 基準 A＋後の改正5件 → 比較に6本の問い合わせ（レート制限で200ms間隔の並びになる）
    const revs = [
      { law_revision_id: 'L9_F', amendment_enforcement_date: '2031-04-01', current_revision_status: 'UnEnforced' },
      { law_revision_id: 'L9_E', amendment_enforcement_date: '2030-04-01', current_revision_status: 'UnEnforced' },
      { law_revision_id: 'L9_D', amendment_enforcement_date: '2029-04-01', current_revision_status: 'UnEnforced' },
      { law_revision_id: 'L9_C', amendment_enforcement_date: '2028-04-01', current_revision_status: 'UnEnforced' },
      { law_revision_id: 'L9_B', amendment_enforcement_date: '2027-04-01', current_revision_status: 'UnEnforced' },
      { law_revision_id: 'L9_A', amendment_enforcement_date: '2026-04-01', current_revision_status: 'CurrentEnforced' },
    ];
    lawRevisionsCache.set(`L9|${todayInJapan()}`, JSON.stringify(revs));

    // 1条分の問い合わせは1本も終わらない（e-Gov が永久に遅い）。いつ通信が出たかと abort の時刻を記録する
    const snapshotCalls: { id: string; at: number }[] = [];
    let abortedAt = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: FetchInit) => {
      const url = String(input);
      const id = url.match(/law_data\/(L9_[A-F])\?/)?.[1] ?? url;
      snapshotCalls.push({ id, at: Date.now() });
      return new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          abortedAt = Date.now();
          reject(abortError());
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }));

    // 前のテストからのレート制限（200ms間隔）が明けてから、最初の1本がすぐ通信に出るようにする
    await new Promise((resolve) => setTimeout(resolve, 250));

    const started = Date.now();
    const result = await checkLaterAmendments('L9', 'L9_A', '30', 100);
    // 残りの問い合わせの並び（最後まで1秒かかる）を待たずに、期限どおりすぐ返る
    const returnedAt = Date.now();
    expect(result.error).toMatch(/時間切れ/);
    expect(returnedAt - started).toBeLessThan(900);

    // 残り全部のレート制限の番（1秒）が過ぎてから数える
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(abortedAt).toBeGreaterThan(0);
    // 期限前に始まった通信が1本あるだけ。残りの5本は最後まで通信に出ない
    expect(snapshotCalls.length).toBeGreaterThanOrEqual(1);
    expect(snapshotCalls.length).toBeLessThan(6);
    // 期限の経た後に新しく始まる問い合わせはない
    expect(snapshotCalls.filter((c) => c.at > abortedAt)).toHaveLength(0);
  }, 20_000);
});