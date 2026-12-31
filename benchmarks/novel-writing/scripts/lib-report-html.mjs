/**
 * Offline self-contained HTML report renderer (zero external CDN, strict XSS escaping).
 */
import { escapeHtml } from './lib-common.mjs';

const GROUP_COLORS = {
  'baseline-natural': '#d97706',
  'baseline-engineered': '#2563eb',
  closure: '#059669',
};

function groupColor(id, idx) {
  if (GROUP_COLORS[id]) return GROUP_COLORS[id];
  const fallback = ['#7c3aed', '#0891b2', '#db2777'];
  return fallback[idx % fallback.length];
}

function fmtNum(val, digits = 2, suffix = '') {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${val.toFixed(digits)}${suffix}`;
}

function fmtPct(val, digits = 2) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${(val * 100).toFixed(digits)}%`;
}

function fmtNullable(val, fallback = 'unavailable') {
  if (val === null || val === undefined || val === '') return fallback;
  return escapeHtml(String(val));
}

function buildLineChartSvg({ metrics, groupIds, groupLabel, title, valueAccessor, unit }) {
  const width = 620;
  const height = 220;
  const pad = { top: 28, right: 20, bottom: 32, left: 48 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  let maxChapter = 1;
  let maxVal = 0.1;
  for (const id of groupIds) {
    const list = metrics.groups[id]?.perChapter ?? [];
    for (const ch of list) {
      if (Number.isFinite(ch.chapter) && ch.chapter > maxChapter) maxChapter = ch.chapter;
      const v = valueAccessor(ch);
      if (Number.isFinite(v)) maxVal = Math.max(maxVal, v);
    }
  }
  const yMax = Math.max(maxVal * 1.15, unit === '%' ? 5 : 1);
  const xPos = (chNum) =>
    maxChapter <= 1 ? pad.left : pad.left + ((chNum - 1) / (maxChapter - 1)) * innerW;
  const yPos = (val) => pad.top + innerH - (Math.max(0, val) / yMax) * innerH;

  const gridLines = [];
  for (let i = 0; i <= 4; i += 1) {
    const yv = (yMax * i) / 4;
    const y = yPos(yv);
    gridLines.push(
      `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" class="grid-line" />` +
        `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" class="axis-label" text-anchor="end">${escapeHtml(yv.toFixed(1))}${escapeHtml(unit)}</text>`,
    );
  }
  const xTicks = [];
  for (let chNum = 1; chNum <= maxChapter; chNum += 1) {
    xTicks.push(
      `<text x="${xPos(chNum).toFixed(1)}" y="${height - 10}" class="axis-label" text-anchor="middle">Ch${chNum}</text>`,
    );
  }

  const paths = groupIds.map((id, gIdx) => {
    const color = groupColor(id, gIdx);
    const list = [...(metrics.groups[id]?.perChapter ?? [])].sort(
      (a, b) => (a.chapter ?? 0) - (b.chapter ?? 0),
    );
    if (list.length === 0) return '';
    const pts = list.map(
      (ch) => `${xPos(ch.chapter).toFixed(1)},${yPos(valueAccessor(ch)).toFixed(1)}`,
    );
    const circles = list
      .map(
        (ch) =>
          `<circle cx="${xPos(ch.chapter).toFixed(1)}" cy="${yPos(valueAccessor(ch)).toFixed(1)}" r="3.2" fill="${color}">` +
          `<title>${escapeHtml(groupLabel(id))} Ch${escapeHtml(ch.chapter)}: ${escapeHtml(valueAccessor(ch).toFixed(2))}${escapeHtml(unit)}</title></circle>`,
      )
      .join('');
    return (
      `<polyline fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(' ')}" />` +
      circles
    );
  });

  const legend = groupIds
    .map(
      (id, gIdx) =>
        `<span class="legend-item"><i style="background:${groupColor(id, gIdx)}"></i>${escapeHtml(groupLabel(id))}</span>`,
    )
    .join('');

  return (
    `<div class="chart-card"><div class="chart-head"><h3>${escapeHtml(title)}</h3><div class="legend">${legend}</div></div>` +
    `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="${escapeHtml(title)}">` +
    `${gridLines.join('')}${xTicks.join('')}${paths.join('')}</svg></div>`
  );
}

export function renderComparisonHtml({
  title,
  metrics,
  groupIds,
  groupLabel,
  extras,
  l1Summaries,
  l3Summary,
  normalizeCost,
}) {
  const aiChart = buildLineChartSvg({
    metrics,
    groupIds,
    groupLabel,
    title: '第 1→10 章 AI 腔密度曲线（每千字旁白，越低越好）',
    valueAccessor: (ch) => Number(ch.aiClichePer1k ?? 0),
    unit: '',
  });
  const repChart = buildLineChartSvg({
    metrics,
    groupIds,
    groupLabel,
    title: '第 1→10 章跨章 8-gram 累积复读曲线（%，越低越好）',
    valueAccessor: (ch) => Number((ch.cumulative8GramRate ?? 0) * 100),
    unit: '%',
  });

  const cardsHtml = groupIds
    .map((id, idx) => {
      const g = metrics.groups[id];
      const l1 = l1Summaries[id];
      const l3 = l3Summary.groups[id];
      const l3Text = l3
        ? `胜率 ${fmtPct(l3.winRate, 1)} (${l3.wins}胜/${l3.ties}平/${l3.losses}负)`
        : '待回填';
      const voteText =
        l3Summary.communityVotes && l3Summary.communityVotes[id] !== undefined
          ? ` · 社区 ${escapeHtml(l3Summary.communityVotes[id])} 票`
          : '';
      return (
        `<div class="summary-card" style="border-top:3px solid ${groupColor(id, idx)}">` +
        `<div class="card-title">${escapeHtml(groupLabel(id))}</div>` +
        `<div class="card-kpi">${escapeHtml(fmtNum(g.aiCliche?.per1kChars, 2))} <span>AI腔/千字</span></div>` +
        `<div class="card-meta">8-gram 累积复读：<b>${escapeHtml(fmtPct(g.repetition8Gram?.cumulativeAvg, 2))}</b> · 黏着词：<b>${escapeHtml((g.stickyWords ?? []).length)}</b> · 俗名：<b>${escapeHtml(g.l0Naming?.available ? (g.l0Naming.clicheNameCount ?? 0) : '—')}</b></div>` +
        `<div class="card-sub">L1：${escapeHtml(l1.badge)}</div>` +
        `<div class="card-sub">L3：${escapeHtml(l3Text)}${voteText}</div></div>`
      );
    })
    .join('');

  const charsCols = groupIds
    .map((id) => {
      const list = extras.characters[id] ?? [];
      const hits = new Set(metrics.groups[id]?.l0Naming?.clicheNameHits ?? []);
      const rows =
        list.length > 0
          ? list
              .map((c) => {
                const name = String(c?.name ?? '');
                const badge = hits.has(name) ? '<span class="bad-tag">俗名</span>' : '';
                return `<li><b>${escapeHtml(name)}</b> ${badge}<div class="muted">${escapeHtml(c?.role ?? '')}${c?.faction ? ` · ${escapeHtml(c.faction)}` : ''}</div></li>`;
              })
              .join('')
          : '<li class="muted">未提供角色表</li>';
      return `<div class="col-box"><h4>${escapeHtml(groupLabel(id))}</h4><ul class="item-list">${rows}</ul></div>`;
    })
    .join('');

  const excerptCols = groupIds
    .map((id) => {
      const samples = metrics.groups[id].aiCliche?.samples ?? [];
      const findings = l1Summaries[id].findings ?? [];
      const aiItems =
        samples.length > 0
          ? samples
              .slice(0, 4)
              .map(
                (s) =>
                  `<li><span class="tag">L2 · Ch${escapeHtml(s.chapter)} · ${escapeHtml(s.pattern)}</span><p>${escapeHtml(s.excerpt)}</p></li>`,
              )
              .join('')
          : '<li class="muted">L2 旁白层无 AI 腔命中（洁净）。</li>';
      const l1Items = findings
        .slice(0, 4)
        .map(
          (f) =>
            `<li><span class="tag bad-tag">${escapeHtml(f.severity || 'L1')} · ${escapeHtml(f.checkId || '')} · ${escapeHtml(f.chapter || '')}</span><p>${escapeHtml(f.excerpt || '')}</p><div class="muted">${escapeHtml(f.reason || '')}</div></li>`,
        )
        .join('');
      return `<div class="col-box"><h4>${escapeHtml(groupLabel(id))}</h4><ul class="item-list">${aiItems}${l1Items}</ul></div>`;
    })
    .join('');

  const l3Rows = l3Summary.pairs
    .map(
      (p) =>
        `<tr><td>${escapeHtml(p.pairId)}</td><td>${escapeHtml(groupLabel(p.docXGroup))} vs ${escapeHtml(groupLabel(p.docYGroup))}</td>` +
        `<td>${p.positionConsistency ? '一致' : '<span class="bad-tag">位置翻转→平局</span>'}</td>` +
        `<td>${escapeHtml(p.winnerGroup ? groupLabel(p.winnerGroup) : '平局 (tie)')}</td>` +
        `<td>${escapeHtml(fmtNum(p.weightedX, 2))} / ${escapeHtml(fmtNum(p.weightedY, 2))}</td></tr>`,
    )
    .join('');
  const voteRows = groupIds
    .map((id) => {
      const v = l3Summary.communityVotes?.[id];
      return `<tr><td>${escapeHtml(groupLabel(id))}</td><td>${v !== undefined ? escapeHtml(v) : '待社区盲投'}</td></tr>`;
    })
    .join('');

  const costCols = groupIds
    .map((id) => {
      const c = normalizeCost(extras.costs[id]);
      const body = c
        ? `<dl class="cost-dl">` +
          `<dt>模型</dt><dd>${escapeHtml(c.modelLabel)}</dd>` +
          `<dt>耗时/轮次</dt><dd>${fmtNullable(c.wallClockText, '—')} · ${fmtNullable(c.turns, '—')} 轮 / ${fmtNullable(c.llmCalls, '—')} 次调用 (重试 ${fmtNullable(c.retries, '0')})</dd>` +
          `<dt>Input / Output</dt><dd>${fmtNullable(c.inputTokens)} / ${fmtNullable(c.outputTokens)}</dd>` +
          `<dt>Cache (Read/Write)</dt><dd>${fmtNullable(c.cacheRead)} / ${fmtNullable(c.cacheWrite)} (${escapeHtml(c.cacheStatus)})</dd>` +
          `<dt>估算费用 USD</dt><dd>${fmtNullable(c.costText)}</dd>` +
          `<dt>备注</dt><dd>${escapeHtml(c.costNote || '—')}</dd></dl>`
        : '<p class="muted">未提供 cost-ledger.json</p>';
      return `<div class="col-box"><h4>${escapeHtml(groupLabel(id))}</h4>${body}</div>`;
    })
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
:root{--bg:#f6f7f9;--surface:#ffffff;--border:#e2e6ec;--text:#18202c;--muted:#5c6675;--accent:#2563eb;--bad-bg:#fee2e2;--bad-fg:#991b1b;}
[data-theme="dark"]{--bg:#0f141c;--surface:#171f2b;--border:#293446;--text:#edf2f7;--muted:#9aa7b8;--accent:#60a5fa;--bad-bg:#4c1d24;--bad-fg:#fca5a5;}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.55;padding:24px 16px}
.wrap{max-width:1180px;margin:0 auto}.topbar{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:20px;flex-wrap:wrap}
h1{margin:0;font-size:22px}.subtitle{font-size:13px;color:var(--muted);margin-top:4px}
.theme-btn{background:var(--surface);border:1px solid var(--border);color:var(--text);padding:7px 14px;border-radius:8px;cursor:pointer;font-size:13px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;margin-bottom:20px}
.summary-card,.chart-card,.panel{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:16px}
.card-title{font-weight:600;font-size:15px}.card-kpi{font-size:28px;font-weight:700;margin:8px 0}.card-kpi span{font-size:13px;font-weight:400;color:var(--muted)}
.card-meta,.card-sub{font-size:12.5px;color:var(--muted);margin-top:4px}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:14px;margin-bottom:20px}
.chart-head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}.chart-head h3{margin:0;font-size:14px}
.legend{display:flex;gap:10px;font-size:12px;color:var(--muted)}.legend-item i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:4px}
.chart-svg{width:100%;height:auto;display:block}.grid-line{stroke:var(--border);stroke-dasharray:3 3}.axis-label{fill:var(--muted);font-size:11px}
.tabs{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}.tab{padding:7px 14px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);cursor:pointer;font-size:13px}
.tab.active{background:var(--accent);border-color:var(--accent);color:#fff}
.three-col{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px}
.two-col{display:grid;grid-template-columns:2fr 1fr;gap:14px}@media(max-width:820px){.two-col{grid-template-columns:1fr}}
.col-box{border:1px solid var(--border);border-radius:10px;padding:12px}.col-box h4{margin:0 0 10px;font-size:14px}
.item-list{list-style:none;padding:0;margin:0}.item-list li{padding:8px 0;border-top:1px solid var(--border)}.item-list li:first-child{border-top:0;padding-top:0}.item-list p{margin:4px 0 0;font-size:13px}
.tag{display:inline-block;font-size:11px;padding:2px 6px;border-radius:5px;background:var(--bg);border:1px solid var(--border);color:var(--muted)}
.bad-tag{display:inline-block;font-size:11px;padding:1px 6px;border-radius:5px;background:var(--bad-bg);color:var(--bad-fg)}
.muted{color:var(--muted);font-size:12.5px}.cost-dl{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:0;font-size:13px}.cost-dl dt{color:var(--muted)}.cost-dl dd{margin:0;word-break:break-word}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{border:1px solid var(--border);padding:7px 9px;text-align:left}
.hidden{display:none}.note{margin-top:20px;font-size:12.5px;color:var(--muted);border-top:1px solid var(--border);padding-top:12px}
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div><h1>${escapeHtml(title)}</h1><div class="subtitle">生成时间：${escapeHtml(metrics.generatedAt || '')} · 离线自包含报告（零外部 CDN 依赖）</div></div>
    <button class="theme-btn" id="themeToggle" type="button">切换亮/暗主题</button>
  </div>
  <div class="cards">${cardsHtml}</div>
  <div class="charts">${aiChart}${repChart}</div>
  <div class="panel">
    <div class="tabs">
      <button class="tab active" data-tab="chars" type="button">人物起名对比</button>
      <button class="tab" data-tab="excerpts" type="button">抓现行切片（L2+L1）</button>
      <button class="tab" data-tab="l3" type="button">L3 双盲与社区盲投</button>
      <button class="tab" data-tab="costs" type="button">透明成本账单</button>
    </div>
    <div class="three-col" id="tab-chars">${charsCols}</div>
    <div class="three-col hidden" id="tab-excerpts">${excerptCols}</div>
    <div class="two-col hidden" id="tab-l3">
      <div class="col-box"><h4>异源顶级模型 AB 互换裁决（权重复算）</h4><table><thead><tr><th>Pair</th><th>对阵</th><th>位置一致性</th><th>最终胜者</th><th>加权均分</th></tr></thead><tbody>${l3Rows || '<tr><td colspan="5" class="muted">暂无 L3 对决结果</td></tr>'}</tbody></table></div>
      <div class="col-box"><h4>社区真人盲投（分栏并列）</h4><table><thead><tr><th>组别</th><th>票数</th></tr></thead><tbody>${voteRows}</tbody></table></div>
    </div>
    <div class="three-col hidden" id="tab-costs">${costCols}</div>
  </div>
  <div class="note">诚实边界说明：本报告基于 10 章受控样本（含第 5/7 章中途导演指令）。自动指标反映客观可核查的起名、复读与旁白 AI 腔密度（对白引号内已豁免），文学质量仍以 L3 异源双盲评审与真人盲投为准。</div>
</div>
<script>
(function(){
  var btn=document.getElementById('themeToggle');
  btn.addEventListener('click',function(){
    var root=document.documentElement;
    root.setAttribute('data-theme',root.getAttribute('data-theme')==='dark'?'light':'dark');
  });
  var tabs=document.querySelectorAll('.tab');
  tabs.forEach(function(t){
    t.addEventListener('click',function(){
      tabs.forEach(function(x){x.classList.remove('active');});
      t.classList.add('active');
      var target=t.getAttribute('data-tab');
      ['chars','excerpts','l3','costs'].forEach(function(k){
        document.getElementById('tab-'+k).classList.toggle('hidden',k!==target);
      });
    });
  });
})();
</script>
</body>
</html>
`;
}
