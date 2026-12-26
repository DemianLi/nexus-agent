import type { DiagramType } from './draw.js';

/** 每一類的樣本：含中英混排、長標籤、缺值、回頭線這些容易排壞的輸入。 */
export const SAMPLES: readonly {
  readonly name: string;
  readonly type: DiagramType;
  readonly title: string;
  readonly data: unknown;
}[] = [
  {
    name: 'flow 申請流程（決策、回頭線、跨層線）',
    type: 'flow',
    title: '申請審核流程',
    data: {
      nodes: [
        { id: 'a', label: '開始', shape: 'terminal' },
        { id: 'b', label: '提出申請並附上相關文件' },
        { id: 'c', label: '主管審核', shape: 'decision' },
        { id: 'd', label: '補件' },
        { id: 'e', label: '核准並通知申請人' },
        { id: 'f', label: '結束', shape: 'terminal' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
        { from: 'c', to: 'd', label: '不通過' },
        { from: 'c', to: 'e', label: '通過' },
        { from: 'd', to: 'b' },
        { from: 'e', to: 'f' },
        { from: 'b', to: 'e', label: '免審' },
      ],
    },
  },
  {
    name: 'flow 相鄰層的直線邊配 8 字以上的標籤（標籤貼著自己的線）',
    type: 'flow',
    title: '公文核定流程',
    data: {
      nodes: [
        { id: 'a', label: '民眾送件' },
        { id: 'b', label: '承辦審查' },
        { id: 'c', label: '結案' },
        { id: 'd', label: '通知補件' },
      ],
      edges: [
        { from: 'a', to: 'b', label: '資料不齊全須補件後再送' },
        { from: 'b', to: 'c', label: '核准並寄發公文書' },
        { from: 'b', to: 'd', label: '退回承辦單位重新審查' },
      ],
    },
  },
  {
    name: 'flow 決策節點配長標籤與回頭線（邊的端點要接在節點的框上）',
    type: 'flow',
    title: '審核與退回',
    data: {
      nodes: [
        { id: 'a', label: '送審' },
        { id: 'b', label: '審核', shape: 'decision' },
        { id: 'c', label: '核定' },
        { id: 'd', label: '退回修改' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c', label: '資料齊全通過' },
        { from: 'b', to: 'd', label: '資料不齊全需要補件' },
        { from: 'd', to: 'a', label: '補件後重新送審' },
        { from: 'd', to: 'b', label: '修改完成再審' },
      ],
    },
  },
  {
    name: 'flow 由左到右、三條邊收到結束節點（箭頭要落在膠囊的弧線上）',
    type: 'flow',
    title: '公文流程',
    data: {
      direction: 'right',
      nodes: [
        { id: 'a', label: '收文', shape: 'terminal' },
        { id: 'b', label: '承辦審查', shape: 'decision' },
        { id: 'c', label: '陳核' },
        { id: 'd', label: '退件' },
        { id: 'e', label: '歸檔', shape: 'terminal' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c', label: '符合' },
        { from: 'b', to: 'd', label: '不符' },
        { from: 'c', to: 'e' },
        { from: 'd', to: 'e' },
        { from: 'b', to: 'e', label: '免辦' },
      ],
    },
  },
  {
    name: 'flow 由左到右的架構圖',
    type: 'flow',
    title: 'System architecture 系統架構',
    data: {
      direction: 'right',
      nodes: [
        { id: 'u', label: 'Browser' },
        { id: 's', label: 'serve' },
        { id: 'h', label: 'harness' },
        { id: 'm', label: 'Model API' },
        { id: 'f', label: 'Workspace files' },
      ],
      edges: [
        { from: 'u', to: 's', label: 'SSE' },
        { from: 's', to: 'h' },
        { from: 'h', to: 'm' },
        { from: 'h', to: 'f' },
      ],
    },
  },
  {
    name: 'tree 組織架構',
    type: 'tree',
    title: '組織架構',
    data: {
      label: '院長',
      children: [
        {
          label: '副院長（研究）',
          children: [{ label: '材料組' }, { label: '光電組' }, { label: '計算組' }],
        },
        { label: '副院長（行政）', children: [{ label: '人事室' }, { label: '會計室' }] },
      ],
    },
  },
  {
    name: 'tree 寬樹改由左到右',
    type: 'tree',
    title: '很寬的樹',
    data: {
      label: '根',
      children: Array.from({ length: 14 }, (_, i) => ({
        label: `分支 ${i + 1} 的名稱比較長一點`,
        children: [{ label: `葉 ${i + 1}` }],
      })),
    },
  },
  {
    name: 'bar 直條（兩組、缺值）',
    type: 'bar',
    title: '各月用電量',
    data: {
      labels: ['1月', '2月', '3月', '4月'],
      series: [
        { name: '2025', values: [120, 135, 98, 150] },
        { name: '2026', values: [110, 140, null, 160] },
      ],
      unit: 'kWh',
    },
  },
  {
    name: 'bar 橫條（標籤很長）',
    type: 'bar',
    title: '各單位預算',
    data: {
      labels: [
        '國家實驗研究院儀器科技研究中心',
        '材料組',
        '光電組',
        '計算組',
        '行政支援',
        '人事',
        '會計',
        '資訊',
        '秘書',
        '研發',
        '品保',
      ],
      series: [{ name: '預算', values: [1200, 300, 450, 380, 90, 60, 55, 120, 40, 800, 70] }],
      unit: '萬元',
    },
  },
  {
    name: 'bar 含負值',
    type: 'bar',
    title: '損益',
    data: { labels: ['Q1', 'Q2', 'Q3'], series: [{ name: '損益', values: [40, -25, 60] }] },
  },
  {
    name: 'bar 最低的柱子是負值（數值標籤不壓類別名稱）',
    type: 'bar',
    title: '年增率',
    data: {
      labels: ['一月', '二月', '三月'],
      series: [{ name: '年增率', values: [-30, 10, -12] }],
      unit: '%',
    },
  },
  {
    name: 'bar 負值加多系列',
    type: 'bar',
    title: '增減量',
    data: {
      labels: ['甲', '乙', '丙', '丁'],
      series: [
        { name: '去年', values: [-5, 10, 3, -8] },
        { name: '今年', values: [-9, 4, 7, -2] },
      ],
    },
  },
  {
    name: 'bar 類別多且名稱長（相鄰類別名稱不黏連）',
    type: 'bar',
    title: '各單位用電量',
    data: {
      labels: ['結構組', '電力組', '長官室', '行政組', '執行處', '用電度', '研究長', '長期組'],
      series: [{ name: '用電', values: [12, 18, 7, 22, 15, 9, 30, 11] }],
    },
  },
  {
    name: 'line 兩條、缺值',
    type: 'line',
    title: '趨勢',
    data: {
      labels: ['1月', '2月', '3月', '4月', '5月', '6月'],
      series: [
        { name: 'A', values: [3, 5, 4, 8, 7, 9] },
        { name: 'B', values: [2, 2, 6, null, 5, 6] },
      ],
    },
  },
  {
    name: 'line 很多點（x 軸標籤要抽稀）',
    type: 'line',
    title: '每日讀數',
    data: {
      labels: Array.from({ length: 40 }, (_, i) => `2026-01-${String(i + 1).padStart(2, '0')}`),
      series: [
        {
          name: '讀數',
          values: Array.from({ length: 40 }, (_, i) => 50 + Math.round(30 * Math.sin(i / 4))),
        },
      ],
    },
  },
  {
    name: 'pie 經費分配',
    type: 'pie',
    title: '經費分配',
    data: {
      items: [
        { label: '人事費', value: 55 },
        { label: '設備費', value: 25 },
        { label: '材料費與消耗品費用', value: 15 },
        { label: '其他', value: 5 },
      ],
      unit: '萬',
    },
  },
  {
    name: 'timeline 計畫時程',
    type: 'timeline',
    title: '計畫時程',
    data: {
      events: [
        { date: '2026-01', label: '立項', note: '完成需求訪談與預算編列' },
        { date: '2026-06', label: '期中審查' },
        { date: '2026-12', label: '結案驗收，提交成果報告' },
      ],
    },
  },
  {
    name: 'sequence 登入流程（含自己呼叫自己）',
    type: 'sequence',
    title: '登入流程',
    data: {
      actors: ['使用者', '瀏覽器', '伺服器'],
      messages: [
        { from: '使用者', to: '瀏覽器', text: '輸入帳號密碼' },
        { from: '瀏覽器', to: '伺服器', text: 'POST /login' },
        { from: '伺服器', to: '伺服器', text: '驗證' },
        { from: '伺服器', to: '使用者', text: '回傳 token 並導向首頁' },
      ],
    },
  },
  {
    name: 'sequence 中間角色的長自我呼叫（下一條生命線不穿過標籤）',
    type: 'sequence',
    title: '申請文件準備',
    data: {
      actors: ['承辦人', '民眾', '櫃台'],
      messages: [
        { from: '承辦人', to: '民眾', text: '通知補件' },
        { from: '民眾', to: '民眾', text: '準備申請文件與身分證明' },
        { from: '民眾', to: '櫃台', text: '送件' },
        { from: '承辦人', to: '承辦人', text: '登錄案件並確認應備文件是否齊全' },
      ],
    },
  },
  {
    name: 'gantt 研究計畫',
    type: 'gantt',
    title: '研究計畫甘特圖',
    data: {
      tasks: [
        { name: '需求訪談', start: '2026-01-05', end: '2026-02-13' },
        { name: '系統設計', start: '2026-02-16', end: '2026-04-30' },
        { name: '實作與測試', start: '2026-05-01', end: '2026-09-30' },
      ],
    },
  },
  {
    name: 'flow right 方向多條平行邊加反向邊、標籤很長（標籤不被鄰邊穿過）',
    type: 'flow',
    title: '往返流程',
    data: {
      direction: 'right',
      nodes: [
        { id: 'a', label: '承辦單位' },
        { id: 'b', label: '主計室' },
      ],
      edges: [
        { from: 'a', to: 'b', label: '送出經費申請表件' },
        { from: 'a', to: 'b', label: '補送採購案的三家廠商估價單與說明' },
        { from: 'a', to: 'b', label: '追加本年度研究計畫經費' },
        { from: 'b', to: 'a', label: '退回請補件後重送' },
      ],
    },
  },
];

/** 畫不出來、要拒收並講原因的輸入（不是丟掉不畫卻回成功）。 */
export const REJECTED_SAMPLES: readonly {
  readonly name: string;
  readonly type: DiagramType;
  readonly data: unknown;
  readonly reason: string;
}[] = [
  {
    name: 'flow 自我迴圈',
    type: 'flow',
    data: {
      nodes: [
        { id: 'a', label: '送審' },
        { id: 'b', label: '審查' },
        { id: 'c', label: '核定' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'b', label: '補件後重審' },
        { from: 'b', to: 'c', label: '通過' },
      ],
    },
    reason: '不能相同',
  },
];
