import { describe, it, expect } from 'vitest';
import { parseLawXml } from '../../src/lib/egov-xml.js';

describe('parseLawXml', () => {
  it('/law_data の JSON と同じ形（tag・attr・children）にする', () => {
    const node = parseLawXml(
      '<?xml version="1.0"?>\n<Law Era="Showa" Num="097"><LawNum>昭和四十年政令第九十七号</LawNum>\n  <LawBody><ParagraphNum/><Sentence>甲<Ruby>乙<Rt>おつ</Rt></Ruby>丙</Sentence></LawBody></Law>'
    );
    expect(node).toEqual({
      tag: 'Law',
      attr: { Era: 'Showa', Num: '097' },
      children: [
        { tag: 'LawNum', attr: {}, children: ['昭和四十年政令第九十七号'] },
        {
          tag: 'LawBody',
          attr: {},
          children: [
            { tag: 'ParagraphNum', attr: {}, children: [] },
            {
              tag: 'Sentence',
              attr: {},
              children: ['甲', { tag: 'Ruby', attr: {}, children: ['乙', { tag: 'Rt', attr: {}, children: ['おつ'] }] }, '丙'],
            },
          ],
        },
      ],
    });
  });

  it('要素間の改行・字下げは捨て、全角空白だけの文字は残す', () => {
    const node = parseLawXml('<A>\n  <B>x</B>\n  <C>　</C>\n</A>');
    expect(node.children).toEqual([
      { tag: 'B', attr: {}, children: ['x'] },
      { tag: 'C', attr: {}, children: ['　'] },
    ]);
  });

  it('実体参照と数値参照を戻す', () => {
    const node = parseLawXml('<A T="a&quot;b">&lt;x&gt; &amp; &#12354;&#x3044;</A>');
    expect(node).toEqual({ tag: 'A', attr: { T: 'a"b' }, children: ['<x> & あい'] });
  });

  it('閉じ忘れ・対応違いは例外にする', () => {
    expect(() => parseLawXml('<A><B></A>')).toThrow('法令XMLの形が不正です');
    expect(() => parseLawXml('<A><B>')).toThrow('法令XMLの形が不正です');
  });
});

describe('parseLawXml — 属性値の中の記号', () => {
  it('属性値の「>」「/>」でタグを切らない', () => {
    expect(parseLawXml('<Law><X a="a>b"/><LawBody/></Law>').children).toEqual([
      { tag: 'X', attr: { a: 'a>b' }, children: [] },
      { tag: 'LawBody', attr: {}, children: [] },
    ]);
    expect(parseLawXml("<A><X a='a/>b' c=\"d\">t</X></A>").children).toEqual([
      { tag: 'X', attr: { a: 'a/>b', c: 'd' }, children: ['t'] },
    ]);
  });
});
