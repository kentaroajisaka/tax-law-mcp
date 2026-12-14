import { describe, it, expect } from 'vitest';
import { normalizeAppdxTitle, extractAppdxTable, listAppdxTables } from '../../src/lib/egov-appdx.js';
import { extractToc } from '../../src/lib/egov-parser.js';
import type { EgovLawData, EgovNode } from '../../src/lib/types.js';

// Issue #7: get_law で別表を取る

const n = (tag: string, children: (EgovNode | string)[] = [], attr: Record<string, string> = {}): EgovNode => ({ tag, attr, children });
const item = (num: string, title: string, sentence: string, ...rest: EgovNode[]) =>
  n('Item', [n('ItemTitle', [title]), n('ItemSentence', [n('Sentence', [sentence])]), ...rest], { Num: num });

function law(): EgovLawData {
  return {
    law_info: { law_id: 'x', law_type: 'Act', law_num: '', promulgation_date: '' },
    law_full_text: n('Law', [
      n('LawBody', [
        n('LawTitle', ['テスト法']),
        n('MainProvision', [n('Article', [n('ArticleTitle', ['第一条'])], { Num: '1' })]),
        n('SupplProvision', [n('AppdxTable', [n('AppdxTableTitle', ['別表第二'])])]),
        n('AppdxTable', [n('AppdxTableTitle', ['別表第二']), n('RelatedArticleNum', ['（第六条関係）']),
          item('1', '一', '土地の譲渡及び貸付け'),
          item('13', '十三', '住宅の貸付け')]),
        n('AppdxTable', [n('AppdxTableTitle', ['別表第二の二']), n('RelatedArticleNum', ['（第六条関係）']),
          item('1', '一', '有価証券等')]),
        n('AppdxTable', [n('AppdxTableTitle', ['別表第三']),
          item('1', '一', '次の表に掲げる法人',
            n('TableStruct', [n('Table', [
              n('TableRow', [n('TableColumn', [n('Sentence', ['名称'])]), n('TableColumn', [n('Sentence', ['根拠法'])])]),
              n('TableRow', [n('TableColumn', [n('Sentence', ['一般財団法人'])]), n('TableColumn', [n('Sentence', ['一般法人法'])], { rowspan: '2' })]),
              n('TableRow', [n('TableColumn', [n('Sentence', ['一般社団法人'])])]),
            ])]))]),
      ]),
    ]),
  };
}

describe('normalizeAppdxTitle', () => {
  it.each([
    ['別表第二', '別表第二'],
    ['別表第2', '別表第二'],
    ['別表２', '別表第二'],
    ['別表第2の2', '別表第二の二'],
    ['別表第12', '別表第十二'],
    ['別表第二（第六条関係）', '別表第二'],
    ['別表第一公共法人等の表', '別表第一'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeAppdxTitle(input)).toBe(expected);
  });
  it('別表でなければ null', () => {
    expect(normalizeAppdxTitle('33の2')).toBeNull();
  });
});

describe('extractAppdxTable', () => {
  it('本則の外の別表を返し、「別表第二」と「別表第二の二」を取り違えない', () => {
    const r = extractAppdxTable(law(), '別表第2')!;
    expect(r.title).toBe('別表第二');
    expect(r.related).toBe('（第六条関係）');
    expect(r.text).toContain('一 土地の譲渡及び貸付け');
    expect(r.text).toContain('十三 住宅の貸付け');
    expect(r.text).not.toContain('有価証券等');
    expect(extractAppdxTable(law(), '別表第二の二')!.text).toBe('一 有価証券等');
  });

  it('号を指定できる（"13"・"十三"・"第13号"）', () => {
    for (const i of ['13', '十三', '第13号', 13]) {
      expect(extractAppdxTable(law(), '別表第二', i)!.text).toBe('十三 住宅の貸付け');
    }
    expect(extractAppdxTable(law(), '別表第二', '99')).toBeNull();
  });

  it('表は Markdown にし、rowspan のセルは下の行にも入れて列をそろえる', () => {
    const t = extractAppdxTable(law(), '別表第三')!.text;
    expect(t).toContain('| 名称 | 根拠法 |');
    expect(t).toContain('| 一般財団法人 | 一般法人法 |');
    expect(t).toContain('| 一般社団法人 | 一般法人法 |');
  });

  it('附則の中の別表は数えない。無い別表は null', () => {
    expect(listAppdxTables(law()).map(t => t.title)).toEqual(['別表第二', '別表第二の二', '別表第三']);
    expect(extractAppdxTable(law(), '別表第四')).toBeNull();
  });

  it('目次の最後に別表を並べる', () => {
    expect(extractToc(law())).toContain('## 別表\n- 別表第二 （第六条関係）\n- 別表第二の二 （第六条関係）\n- 別表第三');
  });
});
