import { describe, it, expect } from 'vitest';
import { parseTocLinks } from '../../src/lib/tsutatsu-parser.js';
import { splitJoKankeiNumber, extractJoKankeiEntry } from '../../src/lib/tsutatsu-jo-kankei.js';

// Issue #15: 国税通則法基本通達（徴収部関係）・国税徴収法基本通達

describe('splitJoKankeiNumber', () => {
  it.each([
    ['60-2', { key: '60', item: '2' }],
    ['第60条関係2', { key: '60', item: '2' }],
    ['第60条関係 2', { key: '60', item: '2' }],
    ['６０－２', { key: '60', item: '2' }],
    ['63-3-2', { key: '63', item: '3-2' }],
    ['151の2-7', { key: '151の2', item: '7' }],
    ['第151条の2関係7', { key: '151の2', item: '7' }],
    ['47-24-2', { key: '47', item: '24-2' }],
    ['60', { key: '60', item: undefined }],
  ])('%s', (input, expected) => {
    expect(splitJoKankeiNumber(input)).toEqual(expected);
  });

  it('読めない書き方は null', () => {
    expect(splitJoKankeiNumber('延滞税')).toBeNull();
  });
});

describe('parseTocLinks - jo-kankei形式', () => {
  it('通則法: 見出しの条番号を項目に付け、同じページの項目を別々に残す', () => {
    const html = `
<p><a href="/law/tsutatsu/kihon/tsusoku/00.htm#a-01">制定について</a></p>
<p align="center"><strong>第60条関係　延滞税</strong>
</p>
<p class="indent2">1　<a href="/law/tsutatsu/kihon/tsusoku/06/01/60.htm#a-01">納税者</a></p>
<p class="indent2">2　<a href="/law/tsutatsu/kihon/tsusoku/06/01/60.htm#a-02">完納する日</a></p>
<p align="center"><strong>第62条関係　一部納付</strong></p>
<p><a href="/law/tsutatsu/kihon/tsusoku/06/01/62.htm">国税の一部が納付された日</a></p>
<p align="center"><strong>第63条関係　免除</strong></p>
<p class="indent2">3-2　<a href="/law/tsutatsu/kihon/tsusoku/06/01/63.htm#a-03-2">軽減又は免除されたとき</a></p>`;
    const links = parseTocLinks(html, 'jo-kankei');
    expect(links.map(l => [l.tsutatsuNumber, l.articleKey, l.href])).toEqual([
      ['60-1', '60', '/law/tsutatsu/kihon/tsusoku/06/01/60.htm'],
      ['60-2', '60', '/law/tsutatsu/kihon/tsusoku/06/01/60.htm'],
      [undefined, '62', '/law/tsutatsu/kihon/tsusoku/06/01/62.htm'],
      ['63-3-2', '63', '/law/tsutatsu/kihon/tsusoku/06/01/63.htm'],
    ]);
    expect(links[1].text).toBe('60-2 完納する日（第60条関係 延滞税）');
  });

  it('徴収法: 条ごとのリンク（全角数字の「第18条の２関係」も読む）', () => {
    const html = `<li><a href="/law/tsutatsu/kihon/chosyu/05/01/01/047/01.htm">第47条関係　差押えの要件</a></li>
<li><a href="/law/tsutatsu/kihon/chosyu/02/03/018/02.htm">第18条の２関係　企業価値担保権の優先</a></li>`;
    const links = parseTocLinks(html, 'jo-kankei');
    expect(links.map(l => l.articleKey)).toEqual(['47', '18の2']);
  });
});

describe('extractJoKankeiEntry', () => {
  const tsusoku = `<div class="page-header" id="page-top"><h1><a name="a-01">第2条関係　定義</a></h1></div>
<p><strong>納税者</strong>        </p>
<p class="indent2"><strong>（国税を納める義務がある者）</strong></p>
<p class="indent2"><strong>1　</strong>法第2条第5号の「国税を納める義務がある者」には、連帯納付責任者が含まれる。</p>
<p><a name="a-02"><strong>法定納期限</strong></a></p>
<p class="indent2"><strong>（納期限を繰り上げた場合の法定納期限）</strong></p>
<p class="indent2"><strong>2　</strong>二の本文。</p>
<p class="indent2"><a name="a-03"><strong>（会社更生法の規定に基づく納税の猶予に係る期限）</strong></a></p>
<p class="indent2"><strong>3</strong>　三の本文。</p>
<p class="indent2"><strong>3-2　</strong>三の二の本文。</p>
<hr>
<p align="center"><strong><a href="/law/tsutatsu/kihon/tsusoku/mokuji.htm">目次</a></strong></p>`;

  it('見出しを含めて1項目だけを返し、次の見出しの手前で切る', () => {
    const e = extractJoKankeiEntry(tsusoku, '2', '1', 'u')!;
    expect(e.number).toBe('2-1');
    expect(e.caption).toBe('（国税を納める義務がある者）');
    expect(e.body).toContain('連帯納付責任者が含まれる');
    expect(e.body).not.toContain('法定納期限');
  });

  it('<a name> で囲まれた見出しも拾い、「3」で「3-2」に当たらない', () => {
    const e = extractJoKankeiEntry(tsusoku, '2', '3', 'u')!;
    expect(e.caption).toBe('（会社更生法の規定に基づく納税の猶予に係る期限）');
    expect(e.body).toContain('三の本文');
    expect(e.body).not.toContain('三の二');
    expect(extractJoKankeiEntry(tsusoku, '2', '3-2', 'u')!.body).toContain('三の二の本文');
  });

  it('番号を省くと条全体を返し、ページ末尾の目次リンクは含めない', () => {
    const e = extractJoKankeiEntry(tsusoku, '2', undefined, 'u')!;
    expect(e.caption).toBe('第2条関係　定義');
    expect(e.body).toContain('二の本文');
    expect(e.body).not.toContain('目次');
  });

  it('本文中の強調（<p><strong>重要</strong>続き</p>）では切らない', () => {
    const html = `<h1>第9条関係</h1><p><strong>1</strong>　本文</p><p><strong>重要</strong>続き</p><p><strong>2</strong>　次</p>`;
    const e = extractJoKankeiEntry(html, '9', '1', 'u')!;
    expect(e.body).toContain('続き');
    expect(e.body).not.toContain('次');
  });

  it('無い番号は null', () => {
    expect(extractJoKankeiEntry(tsusoku, '2', '4', 'u')).toBeNull();
  });

  it('徴収法: 見出しが無ければ直前の h2 を見出しにする', () => {
    const html = `<h1>第2条関係　定義</h1><h2>国税</h2>
<p class="indent1"><strong>1</strong>　「国税」には本税のほか…含まれる。</p>
<h2>地方税</h2><p class="indent1"><strong>2</strong>　次</p>`;
    const e = extractJoKankeiEntry(html, '2', '1', 'u')!;
    expect(e.caption).toBe('国税');
    expect(e.body).not.toContain('地方税');
  });
});
