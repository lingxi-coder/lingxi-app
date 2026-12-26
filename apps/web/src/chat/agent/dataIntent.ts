/** Route explicit data work and its follow-ups through the resumable tool
 * endpoint. Everyday questions keep the streaming chat path. This is only
 * routing: the service still requires approval for every mutation. */
export function wantsDataTools(text: string, followingDataTurn = false): boolean {
  if (/数据集|資料集|账本|帳本|记账|記帳|记一笔|記一筆|建表|建[一张個个]*表|[增改查写錄录存].{0,8}(?:记录|紀錄|表格|数据表|支出|开销)|(?:记录|记下|记入|記錄|記下|記入).{0,25}\d|\b(?:datasets?|data sets?|ledger|expense tracker|log (?:a |my |an )?(?:purchase|expense|payment)|(?:create|query|edit|update|add|insert|save) .{0,30}(?:table|record|row|spreadsheet))\b/iu.test(text)) return true;
  return followingDataTurn && /改|更新|再|多少|合计|合計|统计|統計|汇总|圖|图|查询|查詢|\d|\b(?:sum|total|how much|add|change|update|edit|show|list|chart|plot|filter|yes|continue)\b/iu.test(text);
}
