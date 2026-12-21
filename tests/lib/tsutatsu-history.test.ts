import { describe, it, expect } from 'vitest';
import {
  parseRevisionAnnotations,
  parseJapaneseDate,
  trimToOwnEntry,
  formatTsutatsuHistory,
  findSectionPdf,
  buildTsutatsuHistory,
} from '../../src/lib/tsutatsu-history.js';
import { getTsutatsu } from '../../src/lib/services/tsutatsu-service.js';

describe('通達の改正注記の読み取り', () => {
  it('所基通の形（「、」区切り・全角混じり）', () => {
    const g = parseRevisionAnnotations(
      '…ものとする。（昭49直所2－23、平11課所4－1、令2課個2－12、課法11－3、課審5－6、令８課個2-8、課法12-7、課審5-3改正）',
    );
    expect(g.map((x) => x.year)).toEqual([1974, 1999, 2020, 2026]);
    expect(g[3].numbers).toEqual(['課個2-8', '課法12-7', '課審5-3']);
    expect(g[2].numbers).toEqual(['課個2-12', '課法11-3', '課審5-6']);
  });

  it('途中の「追加」で新設が分かる', () => {
    const g = parseRevisionAnnotations('（昭63直法6-7、直所3-8追加、令７課個2-10、課法12-5、課審5-10改正）');
    expect(g[0].added).toBe(true);
    expect(g[0].numbers).toEqual(['直法6-7', '直所3-8']);
    expect(g[1].added).toBe(false);
  });

  it('法基通・措通（法人税編）の形（「年」「「十」」「により」）', () => {
    const g = parseRevisionAnnotations(
      '（平29年課法2-17「十」により追加、令元年課法2-10「十一」、令7年課法2-7「六」により改正）',
    );
    expect(g.map((x) => [x.year, x.numbers[0], x.added])).toEqual([
      [2017, '課法2-17', true],
      [2019, '課法2-10', false],
      [2025, '課法2-7', false],
    ]);
  });

  it('評基通の形（「・」区切り・「外」）。枝番号のない古い発遣番号（昭57直評22）も1回の改正として読む', () => {
    const g = parseRevisionAnnotations('（昭41直資3－19・昭57直評22・平3課評2－4外・平30課評2－49外改正）');
    expect(g.map((x) => x.numbers[0])).toEqual(['直資3-19', '直評22', '課評2-4', '課評2-49']);
  });

  it('発遣番号を含まないカッコ書きは注記として扱わない', () => {
    expect(parseRevisionAnnotations('（法第33条の規定を改正）')).toEqual([]);
  });

  it('後ろに続く別の通達の注記を切り落とす', () => {
    const body = '本文。（令８課個2-8改正）\n  2－23　削除（昭60直所3－21改正）';
    const g = parseRevisionAnnotations(trimToOwnEntry(body, '2-22'));
    expect(g.map((x) => x.year)).toEqual([2026]);
  });

  it('和暦の日付を読む（全角数字・元年）', () => {
    expect(parseJapaneseDate('（令和８年９月４日）')?.date).toBe('2026-09-04');
    expect(parseJapaneseDate('令和元年6月28日')?.date).toBe('2019-06-28');
  });

  it('注記がなければその旨を書く', () => {
    expect(formatTsutatsuHistory({ groups: [] })).toContain('注記が見当たりません');
  });
});

describe('通達の改正履歴（実サイト）', () => {
  it('所基通78-10：令和8年6月30日の改正で新設、新旧対照表のURLが付く', async () => {
    const r = await getTsutatsu({ tsutatsuName: '所基通', number: '78-10' });
    expect(r.history?.latest?.added).toBe(true);
    expect(r.history?.latestNotice?.date).toBe('2026-06-30');
    const text = formatTsutatsuHistory(r.history!, new Date('2026-11-20'));
    expect(text).toContain('新設：令和8年6月30日');
    expect(text).toMatch(/新旧対照表：https:\/\/www\.nta\.go\.jp\/.+\.pdf/);
  }, 60000);

  it('所基通36-9：最終改正は平成19年、直近の警告は出ない', async () => {
    const r = await getTsutatsu({ tsutatsuName: '所基通', number: '36-9' });
    expect(r.history?.latest?.year).toBe(2007);
    const text = formatTsutatsuHistory(r.history!, new Date('2026-11-20'));
    expect(text).not.toContain('⚠');
  }, 60000);

  it('history=false なら履歴を付けない', async () => {
    const r = await getTsutatsu({ tsutatsuName: '所基通', number: '36-9', history: false });
    expect(r.history).toBeUndefined();
  }, 60000);
});

describe('まとめて直す改正通達から通達集の部分を選ぶ', () => {
  it('注記の項目番号（「四十三」）を残す', () => {
    const g = parseRevisionAnnotations(
      '（昭57年直法2－11「十一」、平6年課法2－5「三十一」、令4年課法2－14「四十三」により改正）',
    );
    expect(g[g.length - 1].numbers).toEqual(['課法2-14']);
    expect(g[g.length - 1].items).toEqual(['四十三']);
  });

  it('rowspan の PDF 欄を下の行へ引き継いで項目番号の新旧対照表を選ぶ', () => {
    const html = `<table>
<tr><td class="center">一</td><td>省略用語例</td><td rowspan="2"><a href="pdf/G-H.pdf">PDF</a></td></tr>
<tr><td class="center">二</td><td>目次</td></tr>
<tr><td class="center">三十九</td><td>第60条関係</td><td rowspan="2"><a href="/x/pdf/I.pdf">PDF</a></td></tr>
<tr><td class="center">四十三</td><td>第61条の４関係</td></tr>
</table>`;
    const base = 'https://www.nta.go.jp/law/tsutatsu/kihon/hojin/kaisei/2206xx/02.htm';
    expect(findSectionPdf(html, base, '二')).toBe('https://www.nta.go.jp/law/tsutatsu/kihon/hojin/kaisei/2206xx/pdf/G-H.pdf');
    expect(findSectionPdf(html, base, '四十三')).toBe('https://www.nta.go.jp/x/pdf/I.pdf');
    expect(findSectionPdf(html, base, '五十')).toBeUndefined();
  });

  it('rowspan の範囲を超えた行には PDF を引き継がない', () => {
    const html = `<table>
<tr><td>一</td><td>a</td><td rowspan="2"><a href="pdf/1.pdf">PDF</a></td></tr>
<tr><td>二</td><td>b</td></tr>
<tr><td>三</td><td>c</td></tr>
</table>`;
    const base = 'https://www.nta.go.jp/k/02.htm';
    expect(findSectionPdf(html, base, '二')).toBe('https://www.nta.go.jp/k/pdf/1.pdf');
    expect(findSectionPdf(html, base, '三')).toBeUndefined();
    const quoted = html.replace('rowspan="2"', "rowspan = '2'");
    expect(findSectionPdf(quoted, base, '二')).toBe('https://www.nta.go.jp/k/pdf/1.pdf');
  });

  it('打ち切られても注記から読んだ最終改正は返す', async () => {
    const ac = new AbortController();
    ac.abort();
    const h = await buildTsutatsuHistory(
      '本文。（平28課個2－22、令８課個2-8改正）',
      '/law/tsutatsu/kihon/shotoku/kaisei/kaisei_a.htm',
      undefined,
      undefined,
      ac.signal,
    );
    expect(h.latest?.numbers).toEqual(['課個2-8']);
    expect(h.latestNotice).toBeUndefined();
    expect(h.error).toContain('打ち切りました');
  });

  it('評基通の枝番号のない古い発遣番号（昭58直評5外）も読む', () => {
    const g = parseRevisionAnnotations('（昭58直評5外改正）');
    expect(g).toHaveLength(1);
    expect(g[0].year).toBe(1983);
    expect(g[0].numbers).toEqual(['直評5']);
  });

  it('措通（法人税編）は法基通との合同の改正通達のうち措通の部分に結びつく（実サイト）', async () => {
    const r = await getTsutatsu({ tsutatsuName: '措通（法人税）', number: '61の4(1)-1' });
    expect(r.history?.indexUrl).toContain('/kobetsu/hojin/sochiho/kaisei/');
    if (r.history?.latestNotice) {
      expect(r.history.latestSection?.title).toContain('租税特別措置法関係通達（法人税編）関係');
    }
  }, 60000);
});
