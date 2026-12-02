/**
 * Pure calendar, ledger aggregation, and spend report rendering.
 * Inlined into the browser client so its ledger can stay on the device.
 */
import { LOCALES } from './locales.js';

const REPORT_DAY_MS = 86_400_000;
export const REPORT_FORMATS = Object.freeze({
  html: 'text/html; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
});

function dayMillis(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return NaN;
  const ms = Date.parse(key + 'T00:00:00Z');
  return Number.isFinite(ms) && dayKey(ms) === key ? ms : NaN;
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function spendRange(options, dates) {
  const { period = 'month', today, month = typeof today === 'string' ? today.slice(0, 7) : '', from, to } = options;
  switch (period) {
    case 'month': {
      const start = dayMillis(month + '-01');
      if (!Number.isFinite(start)) break;
      const next = new Date(start);
      next.setUTCMonth(next.getUTCMonth() + 1);
      return { period, from: dayKey(start), to: dayKey(next.getTime() - REPORT_DAY_MS) };
    }
    case 'last30': {
      const end = dayMillis(today);
      if (!Number.isFinite(end) || end - 29 * REPORT_DAY_MS < dayMillis('0000-01-01')) break;
      return { period, from: dayKey(end - 29 * REPORT_DAY_MS), to: today };
    }
    case 'all':
      return { period, from: dates[0] ?? null, to: dates.at(-1) ?? null };
    case 'custom':
      if (Number.isFinite(dayMillis(from)) && Number.isFinite(dayMillis(to)) && from <= to) return { period, from, to };
      break;
  }
  throw new RangeError('Invalid spend report period or dates');
}

function reportNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function reportSum(a, b) {
  const value = a + b;
  if (!Number.isFinite(value)) throw new RangeError('Spend report totals exceed the numeric range');
  return value;
}

function spendCounts() {
  return { requests: 0, pricedRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costCny: 0, cacheSavedCny: 0 };
}

function addSpendCounts(counts, record) {
  counts.requests += 1;
  counts.inputTokens = reportSum(counts.inputTokens, reportNumber(record.uncachedInputTokens)
    + reportNumber(record.cacheReadTokens) + reportNumber(record.cacheWriteTokens));
  counts.outputTokens = reportSum(counts.outputTokens, reportNumber(record.outputTokens));
  counts.cacheReadTokens = reportSum(counts.cacheReadTokens, reportNumber(record.cacheReadTokens));
  if (Number.isFinite(record.costCny) && record.costCny >= 0) {
    counts.pricedRequests += 1;
    counts.costCny = reportSum(counts.costCny, record.costCny);
    counts.cacheSavedCny = reportSum(counts.cacheSavedCny, reportNumber(record.cacheSavedCny));
  }
}

function spendRatio(numerator, denominator) {
  const ratio = denominator > 0 ? numerator / denominator : NaN;
  return Number.isFinite(ratio) && Number.isFinite(denominator) ? ratio : null;
}

function ledgerEntries(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
}

const DIAGNOSTIC_THRESHOLDS = Object.freeze({
  highSpendCny: 5, highTurns: 12, highInputTokens: 100_000, lowOutputToInputRatio: 0.01,
  churnMinTurns: 6, churnMinInputTokens: 120_000, churnMinInputPerTurn: 12_000,
  churnMaxCacheHitRate: 0.1, churnMaxOutputToInputRatio: 0.05,
});

function compareReportText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Older ledgers already encode the turn in purpose\0turn\0step keys.
function reportTurn(record, id) {
  if (Number.isSafeInteger(record.turn) && record.turn >= 0) return 'turn:' + record.turn;
  const parts = id.split('\0', 4);
  if (parts.length === 3 && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[2])) {
    return 'turn:' + Number(parts[1]);
  }
  return 'request:' + id;
}

function reportEfficiency(models) {
  const rows = [...models.values()].map(({ provider, model, counts, cacheWriteTokens, pricedOutputTokens,
    sessions, pricedSessions, pricedTurns }) => {
    const { requests, pricedRequests, inputTokens, outputTokens, cacheReadTokens, costCny, cacheSavedCny } = counts;
    let turns = 0;
    for (const sessionTurns of sessions.values()) turns += sessionTurns.size;
    let billedTurns = 0;
    for (const sessionTurns of pricedTurns.values()) billedTurns += sessionTurns.size;
    const perOutput = spendRatio(costCny, pricedOutputTokens);
    return {
      provider, model, costCny, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
      cacheSavedCny, requests, pricedRequests, pricedOutputTokens, turns, sessions: sessions.size,
      pricedTurns: billedTurns, pricedSessions: pricedSessions.size,
      effectiveCostPer1kOutputCny: perOutput === null || !Number.isFinite(perOutput * 1000) ? null : perOutput * 1000,
      cacheHitRate: spendRatio(cacheReadTokens, inputTokens),
      cacheSavingsRate: spendRatio(cacheSavedCny, costCny + cacheSavedCny),
      averageTurnCostCny: spendRatio(costCny, billedTurns),
      averageSessionCostCny: spendRatio(costCny, pricedSessions.size),
    };
  });
  rows.sort((a, b) => (a.effectiveCostPer1kOutputCny ?? Infinity) - (b.effectiveCostPer1kOutputCny ?? Infinity)
    || compareReportText(a.model, b.model) || compareReportText(a.provider, b.provider));
  let rank = 0;
  return rows.map((row) => ({ rank: row.effectiveCostPer1kOutputCny === null ? null : ++rank, ...row }));
}

function flagSessions(sessions) {
  const thresholds = DIAGNOSTIC_THRESHOLDS;
  const items = [];
  let totalEvaluated = 0;
  for (const [sessionId, session] of sessions) {
    const { inputTokens, outputTokens, cacheReadTokens, costCny } = session.counts;
    if (inputTokens <= 0 || !session.completeUsage) continue;
    totalEvaluated += 1;
    const turns = session.turns.size;
    const totalCost = costCny + session.legacyCostCny;
    const outputRatio = spendRatio(outputTokens, inputTokens);
    const cacheHitRate = spendRatio(cacheReadTokens, inputTokens);
    const highBurn = totalCost >= thresholds.highSpendCny || turns >= thresholds.highTurns
      || inputTokens >= thresholds.highInputTokens;
    const reasons = [];
    if (highBurn && outputRatio !== null && outputRatio <= thresholds.lowOutputToInputRatio) {
      reasons.push('lowOutputHighBurn');
    }
    if (turns >= thresholds.churnMinTurns && inputTokens >= thresholds.churnMinInputTokens
      && inputTokens / turns >= thresholds.churnMinInputPerTurn
      && cacheHitRate !== null && cacheHitRate <= thresholds.churnMaxCacheHitRate
      && outputRatio !== null && outputRatio <= thresholds.churnMaxOutputToInputRatio) {
      reasons.push('lowCacheContextChurn');
    }
    if (reasons.length === 0) continue;
    let model = '';
    let maxTokens = -1;
    for (const [name, tokens] of session.models) {
      if (tokens > maxTokens || (tokens === maxTokens && name < model)) {
        model = name;
        maxTokens = tokens;
      }
    }
    items.push({ sessionId, ...(session.title ? { title: session.title } : {}), model,
      totalCost, turns, inputTokens, outputTokens, cacheHitRate, reasons });
  }
  items.sort((a, b) => b.totalCost - a.totalCost || b.inputTokens - a.inputTokens
    || compareReportText(a.sessionId, b.sessionId));
  return { flaggedCount: items.length, totalEvaluated, thresholds, items };
}

function addModelTurn(bySession, sessionId, turn) {
  if (!bySession.has(sessionId)) bySession.set(sessionId, new Set());
  bySession.get(sessionId).add(turn);
}

/** Aggregate literal browser-local day keys without reinterpreting them in the caller's TZ. */
export function createSpendReport(ledger, options = {}) {
  const days = ledger?.version === 2 || ledger?.version === 3 ? ledger.days ?? {} : {};
  const dates = Object.keys(days).filter((date) => Number.isFinite(dayMillis(date))).sort();
  const range = spendRange(options, dates);
  const totals = spendCounts();
  const models = new Map();
  const byDay = new Map();
  const sessions = new Map();
  let legacyCostCny = 0;
  let hasLegacyCosts = false;
  for (const date of dates) {
    if (date < range.from || date > range.to) continue;
    let costCny = 0;
    let recorded = false;
    for (const [sessionId, requests] of ledgerEntries(days[date])) {
      for (const [id, record] of ledgerEntries(requests)) {
        const legacy = Number.isFinite(record) && record >= 0;
        const detailed = record && typeof record === 'object' && typeof record.model === 'string';
        if (!legacy && !detailed) continue;
        if (!sessions.has(sessionId)) sessions.set(sessionId, {
          counts: spendCounts(), turns: new Set(), models: new Map(), legacyCostCny: 0, completeUsage: true,
        });
        const session = sessions.get(sessionId);
        if (legacy) {
          session.legacyCostCny += record;
          hasLegacyCosts = true;
          legacyCostCny = reportSum(legacyCostCny, record);
          costCny = reportSum(costCny, record);
        } else {
          const provider = typeof record.provider === 'string' ? record.provider : '';
          const key = JSON.stringify([provider, record.model]);
          if (!models.has(key)) models.set(key, {
            provider, model: record.model, counts: spendCounts(), cacheWriteTokens: 0, pricedOutputTokens: 0,
            sessions: new Map(), pricedSessions: new Set(), pricedTurns: new Map(),
          });
          const model = models.get(key);
          const turn = reportTurn(record, id);
          addModelTurn(model.sessions, sessionId, turn);
          model.cacheWriteTokens += reportNumber(record.cacheWriteTokens);
          if (Number.isFinite(record.costCny) && record.costCny >= 0) {
            model.pricedOutputTokens += reportNumber(record.outputTokens);
            model.pricedSessions.add(sessionId);
            addModelTurn(model.pricedTurns, sessionId, turn);
          }
          addSpendCounts(model.counts, record);
          addSpendCounts(totals, record);
          addSpendCounts(session.counts, record);
          session.turns.add(turn);
          if (!Number.isFinite(record.outputTokens) || record.outputTokens < 0) session.completeUsage = false;
          if (typeof record.title === 'string' && record.title.trim() !== '') session.title = record.title.trim().slice(0, 256);
          const tokens = reportNumber(record.uncachedInputTokens) + reportNumber(record.cacheReadTokens)
            + reportNumber(record.cacheWriteTokens) + reportNumber(record.outputTokens);
          session.models.set(record.model, reportSum(session.models.get(record.model) ?? 0, tokens));
          costCny = reportSum(costCny, reportNumber(record.costCny));
        }
        recorded = true;
      }
    }
    if (recorded) byDay.set(date, { date, costCny, recorded });
  }
  const knownCostCny = totals.costCny;
  totals.costCny = reportSum(totals.costCny, legacyCostCny);
  const rows = [...models.values()].map(({ provider, model, counts: row }) => ({
    provider, model, ...row,
    cacheHitRate: spendRatio(row.cacheReadTokens, row.inputTokens),
    averageRequestCostCny: spendRatio(row.costCny, row.pricedRequests),
    costShare: spendRatio(row.costCny, totals.costCny),
  })).sort((a, b) => b.costCny - a.costCny || b.requests - a.requests);

  const start = dayMillis(range.from);
  const end = dayMillis(range.to);
  const daily = [];
  if (end - start < 366 * REPORT_DAY_MS) {
    for (let ms = start; ms <= end; ms += REPORT_DAY_MS) {
      const date = dayKey(ms);
      daily.push(byDay.get(date) ?? { date, costCny: 0, recorded: false });
    }
  } else {
    daily.push(...byDay.values());
  }
  return {
    currency: 'CNY', range,
    totals: {
      ...totals, legacyCostCny, hasLegacyCosts,
      cacheSavingsRate: spendRatio(totals.cacheSavedCny, knownCostCny + totals.cacheSavedCny),
    },
    models: rows, daily,
    modelEfficiency: reportEfficiency(models),
    sessionDiagnostics: flagSessions(sessions),
  };
}

export function spendReportFilename(report, format) {
  const { period, from, to } = report.range;
  const suffix = period === 'month' ? from.slice(0, 7) : from === null ? 'all' : from + '_to_' + to;
  return 'session-meter-' + suffix + '.' + format;
}

function reportCsvCell(value) {
  if (value == null) return '';
  let cell = String(value);
  // Spreadsheet applications can execute cells starting with formula markers.
  if (typeof value === 'string' && /^(?:[\t\r\n]|\s*[=+@-])/.test(cell)) cell = "'" + cell;
  return /[",\r\n]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell;
}

function renderSpendCsv(report) {
  const fields = [
    'section', 'from', 'to', 'date', 'provider', 'model', 'requests', 'pricedRequests',
    'inputTokens', 'outputTokens', 'cacheReadTokens', 'costCny', 'cacheSavedCny',
    'cacheSavingsRate', 'cacheHitRate', 'averageRequestCostCny', 'costShare', 'legacyCostCny', 'hasLegacyCosts', 'recorded',
  ];
  const { from, to } = report.range;
  const rows = [
    { section: 'total', ...report.totals },
    ...report.models.map((model) => ({ section: 'model', ...model })),
    ...report.daily.map((day) => ({ section: 'day', ...day })),
  ];
  return [fields.join(','), ...rows.map((row) => {
    const values = { from, to, ...row };
    return fields.map((field) => reportCsvCell(values[field])).join(',');
  })].join('\r\n') + '\r\n';
}

function escapeReportHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function spendChart(daily, label, money) {
  const height = 148;
  const step = 16;
  const width = daily.length * step;
  const max = daily.reduce((highest, day) => Math.max(highest, day.costCny), 0);
  const bars = daily.map((day, index) => {
    const barHeight = max > 0 ? day.costCny / max * (height - 2) : 0;
    const x = index * step;
    if (barHeight === 0) return '';
    const tip = escapeReportHtml(day.date + ' ' + money(day.costCny));
    return '<rect x="' + x + '" y="' + (height - barHeight) + '" width="12" height="' + barHeight + '" rx="2"><title>' + tip + '</title></rect>';
  }).join('');
  const first = daily[0].date;
  const middle = daily.length > 2 ? '<time>' + escapeReportHtml(daily[Math.floor(daily.length / 2)].date) + '</time>' : '';
  const last = daily.length > 1 ? '<time>' + escapeReportHtml(daily.at(-1).date) + '</time>' : '';
  return '<figure><div class="axis" aria-hidden="true"><span>' + (max > 0 ? escapeReportHtml(money(max)) : '')
    + '</span><span>' + escapeReportHtml(money(0)) + '</span></div>'
    + '<svg role="img" aria-label="' + escapeReportHtml(label) + '" width="' + width + '" height="' + height
    + '" viewBox="0 0 ' + width + ' ' + height + '" preserveAspectRatio="none">' + bars + '</svg>'
    + '<figcaption><time>' + escapeReportHtml(first) + '</time>' + middle + last + '</figcaption></figure>';
}


function spendAnalyticsTables(report, t) {
  const lang = t('reportLanguage');
  const money = new Intl.NumberFormat(lang, { style: 'currency', currency: 'CNY', maximumFractionDigits: 6 }).format;
  const count = new Intl.NumberFormat(lang).format;
  const percent = new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 1 }).format;
  const metric = (format, value) => Number.isFinite(value) ? format(value) : '\u2014';
  const diagnostics = report.sessionDiagnostics;
  return [
    {
      title: t('reportEfficiency'),
      note: t('reportEfficiencyBasis'),
      empty: t('reportNoModelData'),
      headers: ['reportModel', 'reportPer1kOutput', 'reportCost', 'reportInput', 'reportOutput', 'reportCacheRead',
        'reportCacheWrite', 'reportCacheHit', 'reportSavingsRate', 'reportAverageTurn', 'reportAverageSession'].map(t),
      rows: report.modelEfficiency,
      cells: (row) => [
        (row.rank === null ? '' : count(row.rank) + '. ') + (row.model || t('unknown'))
          + (row.provider ? ' (' + row.provider + ')' : ''),
        metric(money, row.effectiveCostPer1kOutputCny),
        metric(money, row.pricedRequests > 0 ? row.costCny : null), count(row.inputTokens), count(row.outputTokens),
        count(row.cacheReadTokens), count(row.cacheWriteTokens), metric(percent, row.cacheHitRate),
        metric(percent, row.cacheSavingsRate), metric(money, row.averageTurnCostCny), metric(money, row.averageSessionCostCny),
      ],
    },
    {
      title: t('reportDiagnostics'),
      note: t('reportDiagnosticSummary').replace('{flagged}', count(diagnostics.flaggedCount))
        .replace('{total}', count(diagnostics.totalEvaluated)),
      empty: t(diagnostics.totalEvaluated === 0 ? 'reportNoEvaluated' : 'reportNoFlags'),
      headers: ['reportSession', 'reportModel', 'reportCost', 'reportTurns', 'reportInput',
        'reportOutput', 'reportCacheHit', 'reportReasons'].map(t),
      rows: diagnostics.items,
      cells: (row) => [
        row.title ? row.title + ' (' + row.sessionId + ')' : row.sessionId, row.model || t('unknown'),
        money(row.totalCost), count(row.turns), count(row.inputTokens), count(row.outputTokens),
        metric(percent, row.cacheHitRate), row.reasons.map(t).join(' / '),
      ],
    },
  ];
}

function renderSpendHtml(report, language) {
  const lang = language === 'zh' ? 'zh' : 'en';
  const l = LOCALES[lang];
  const escape = escapeReportHtml;
  const money = new Intl.NumberFormat(lang, { style: 'currency', currency: 'CNY', maximumFractionDigits: 6 }).format;
  const count = new Intl.NumberFormat(lang).format;
  const percent = new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 1 }).format;
  const metric = (format, value) => value === null ? '&mdash;' : escape(format(value));
  const { totals, models, daily, range } = report;
  const analytics = report.modelEfficiency && report.sessionDiagnostics
    ? spendAnalyticsTables(report, (key) => l[key]).map(({ title, note, empty, headers, rows, cells }) =>
      '<section><h2>' + escape(title) + '</h2><p>' + escape(note) + '</p>'
      + (rows.length === 0 ? '<p>' + escape(empty) + '</p>' :
        '<div class="table" role="region" aria-label="' + escape(title) + '" tabindex="0"><table><thead><tr><th scope="col">'
        + headers.map(escape).join('</th><th scope="col">') + '</th></tr></thead><tbody>'
        + rows.map((row) => {
          const [label, ...metrics] = cells(row).map(escape);
          return '<tr><th scope="row">' + label + '</th><td>' + metrics.join('</td><td>') + '</td></tr>';
        }).join('') + '</tbody></table></div>') + '</section>').join('')
    : '';
  const rangeText = range.from === null ? '' : escape(range.from + ' \u2013 ' + range.to);
  const headers = [l.reportModel, l.reportCost, l.reportAverage, l.reportShare, l.reportRequests, l.reportInput, l.reportOutput, l.reportCacheHit];
  const modelRows = models.map((row) => {
    const model = escape(row.model || l.unknown);
    const provider = row.provider ? '<small>' + escape(row.provider) + '</small>' : '';
    const requests = row.pricedRequests < row.requests
      ? count(row.pricedRequests) + ' / ' + count(row.requests) : count(row.requests);
    const cells = [
      metric(money, row.pricedRequests > 0 ? row.costCny : null),
      metric(money, row.averageRequestCostCny), metric(percent, row.costShare),
      escape(requests), escape(count(row.inputTokens)), escape(count(row.outputTokens)), metric(percent, row.cacheHitRate),
    ];
    return '<tr><th scope="row">' + model + provider + '</th><td>' + cells.join('</td><td>') + '</td></tr>';
  }).join('');
  const hasDays = daily.some((day) => day.recorded);
  const chart = hasDays ? spendChart(daily, l.reportTrend, money) : '<p>' + escape(l.reportEmpty) + '</p>';
  const dayRows = daily.filter((day) => day.recorded).map((day) => '<tr><th scope="row">' + escape(day.date)
    + '</th><td>' + escape(money(day.costCny)) + '</td></tr>').join('');
  const summary = [
    [l.reportCost, escape(money(totals.costCny))],
    [l.reportSaved, metric(money, totals.pricedRequests > 0 ? totals.cacheSavedCny : null)],
    [l.reportSavingsRate, metric(percent, totals.cacheSavingsRate)],
  ].map(([label, value]) => '<div><dt>' + escape(label) + '</dt><dd>' + value + '</dd></div>').join('');

  return (
    '<!doctype html>\n<html lang="' + lang + '"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">'
    + '<title>' + escape(l.reportTitle) + '</title><style>\n'
    + ':root{color-scheme:light dark;--bg:#f6f8f7;--surface:#fff;--text:#152522;--muted:#536760;--line:#d5dfda;--accent:#11725c}\n'
    + '@media(prefers-color-scheme:dark){:root{--bg:#101917;--surface:#172422;--text:#edf4f0;--muted:#a7bcb3;--line:#344943;--accent:#62d5b0}}\n'
    + '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:1rem/1.5 system-ui,sans-serif}\n'
    + 'main{width:min(72rem,100%);margin:auto;padding:clamp(1rem,4vw,3rem)}header{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.5rem 1rem}\n'
    + 'h1,h2,p,dl,dd,figure{margin:0}h1{font-size:clamp(1.45rem,4vw,2rem)}h2{font-size:1.15rem;margin-bottom:.8rem}p,dt,figcaption,small,header span{color:var(--muted)}\n'
    + 'dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:1rem;padding:1rem 0;border-bottom:1px solid var(--line)}\n'
    + 'dd{font-size:clamp(1.25rem,4vw,2rem);font-weight:670;overflow-wrap:anywhere}dd,td,figcaption{font-variant-numeric:tabular-nums}section{margin-top:1.6rem}\n'
    + 'figure,.table{background:var(--surface);border-radius:.6rem;padding:.75rem 1rem}figure{display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:.6rem}\n'
    + 'svg{display:block;width:100%;height:9.25rem;fill:var(--accent);border-bottom:1px solid var(--line)}.axis{display:flex;flex-direction:column;justify-content:space-between;color:var(--muted);font-size:.8rem;text-align:right}\n'
    + 'figcaption{grid-column:2;display:flex;justify-content:space-between;gap:.5rem;margin-top:.4rem;font-size:.85rem}.table{overflow:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}\n'
    + 'th,td{padding:.5rem .6rem;text-align:right;white-space:nowrap;border-bottom:1px solid var(--line)}th:first-child{text-align:left;white-space:normal;min-width:7rem;max-width:20rem;overflow-wrap:anywhere}\n'
    + 'tr:last-child td,tbody tr:last-child th{border-bottom:0}small{display:block;font-weight:400}details,p{margin-top:.6rem}summary{cursor:pointer}\n'
    + '.scroll-note{display:none;margin:0 0 .5rem;font-size:.85rem}@media(max-width:48rem){.scroll-note{display:block}}@media(max-width:30rem){figcaption time:nth-child(2):not(:last-child){display:none}}\n'
    + '</style></head><body><main><header><h1>' + escape(l.reportTitle) + '</h1><span>' + rangeText + '</span></header><dl>'
    + summary + '</dl><section><h2>' + escape(l.reportTrend) + '</h2>' + chart
    + (hasDays ? '<details><summary>' + escape(l.reportDaily) + '</summary><div class="table"><table><thead><tr><th scope="col">'
      + escape(l.reportDate) + '</th><th scope="col">' + escape(l.reportCost) + '</th></tr></thead><tbody>' + dayRows + '</tbody></table></div></details>' : '')
    + '</section><section aria-labelledby="models"><h2 id="models">' + escape(l.reportModels) + '</h2>'
    + (models.length > 0 ? '<p class="scroll-note">' + escape(l.reportScroll)
      + '</p><div class="table" role="region" aria-labelledby="models" tabindex="0"><table><thead><tr><th scope="col">'
      + headers.map(escape).join('</th><th scope="col">') + '</th></tr></thead><tbody>' + modelRows + '</tbody></table></div>' : '<p>' + escape(l.reportNoModelData) + '</p>')
    + (totals.hasLegacyCosts ? '<p>' + escape(l.reportLegacy) + ' ' + escape(money(totals.legacyCostCny)) + '</p>' : '')
    + (totals.pricedRequests < totals.requests ? '<p>' + escape(l.reportUnpriced) + '</p>' : '')
    + '<p>' + escape(l.reportEstimate) + '</p></section>' + analytics + '</main></body></html>\n'
  );
}

export function serializeSpendReport(report, format, language = 'en') {
  switch (format) {
    case 'json': return JSON.stringify(report, null, 2) + '\n';
    case 'csv': return renderSpendCsv(report);
    case 'html': return renderSpendHtml(report, language);
    default: throw new RangeError('Invalid spend report format');
  }
}
