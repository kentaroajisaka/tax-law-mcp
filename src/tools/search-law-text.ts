/**
 * search_law_text: 法令本文の言葉で条文を探す。
 * 法令MCP 8本に同じ中身で置いている（中身は ../lib/egov-text-search.ts）。
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fetchLawData } from '../lib/egov-client.js';
import {
  searchLawText,
  searchWithinLaw,
  formatTextSearchResult,
  formatWithinLawResult,
  type LawLoader,
} from '../lib/egov-text-search.js';

const loader: LawLoader = (lawNameOrId) => fetchLawData(lawNameOrId) as ReturnType<LawLoader>;

export function registerSearchLawTextTool(server: McpServer) {
  server.tool(
    'search_law_text',
    '法令の本文に書かれた言葉で条文を探す（e-Gov法令API v2 の全文検索）。条番号が分からないときは、まずこれで当たりをつけ、当たった条・項を get_law で取得する。' +
      '当たった法令ごとに、条・項の位置と抜粋、get_law への渡し方（law_name に law_id、article、paragraph）を返す。' +
      '本文は法令の書き方（漢数字・正式な用語）で探すこと。ふだんの呼び名・略語（例: "定額減税", "36協定", "グループホーム"）は条文に書かれていないので当たらない。' +
      '算用数字は漢数字にして探す（例: "23歳未満の扶養親族" → "二十三歳未満の扶養親族"）。空白で区切ると「すべて含む」検索になる。' +
      '法令の題名で探すときは search_law を使う。これで見つからないときだけ WebSearch で法令名・条番号を特定する。',
    {
      keyword: z
        .string()
        .min(1)
        .describe('本文に含まれる言葉。例: "23歳未満の扶養親族", "生命保険料控除 二十三歳未満", "特定親族特別控除"'),
      law_name: z
        .string()
        .optional()
        .describe(
          'この法令の中だけを探す（法令名・略称・law_id）。例: "租税特別措置法", "措法", "332AC0000000026"。省略するとすべての法令から探す'
        ),
      law_type: z
        .enum(['Act', 'CabinetOrder', 'MinisterialOrdinance'])
        .optional()
        .describe('法令種別で絞り込み（law_name を指定しないとき）。Act=法律, CabinetOrder=政令, MinisterialOrdinance=省令'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe(
          '表示する件数。すべての法令から探すときは当たった文の数（既定20、最大50。条・項の位置は先頭5法令まで出す）。' +
            'law_name を指定したときは条・項の数（既定20、最大50）'
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('続きを見るとき、前回の結果の末尾に「続きは offset=… 」と出た値を渡す（すべての法令から探すときだけ）'),
    },
    async (args) => {
      try {
        if (args.law_name) {
          const r = await searchWithinLaw({ lawName: args.law_name, keyword: args.keyword, limit: args.limit }, loader);
          return { content: [{ type: 'text' as const, text: formatWithinLawResult(r, args.keyword) }] };
        }
        const r = await searchLawText(
          { keyword: args.keyword, lawType: args.law_type, limit: args.limit, offset: args.offset },
          loader
        );
        return { content: [{ type: 'text' as const, text: formatTextSearchResult(r) }] };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `エラー: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        };
      }
    }
  );
}
