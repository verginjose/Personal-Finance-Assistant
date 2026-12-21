/* ═══════════════════════════════════════════════════════════════════════════
   charts.js — Chart.js helpers that read the design tokens
   ═══════════════════════════════════════════════════════════════════════════ */
import { formatCompact, formatMoney } from './ui.js';

function token(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  } catch { return fallback; }
}

function palette() {
  return {
    income: token('--chart-income', '#16744D'),
    spending: token('--chart-spending', '#AD451F'),
    net: token('--chart-net', '#6939B0'),
    axis: token('--line-strong', '#C8D1E1'),
    text: token('--text', '#1D2B32'),
    text2: token('--text-2', '#52627A'),
    line: token('--line', '#DEE2D8'),
    raised: token('--raised', '#FFFFFF'),
    brand: token('--brand', '#2B4CC9'),
    font: "'Hanken Grotesk', system-ui, sans-serif",
  };
}

function applyDefaults() {
  if (typeof Chart === 'undefined') return null;
  const p = palette();
  if (Chart.defaults) {
    Chart.defaults.color = p.text2;
    Chart.defaults.borderColor = p.line;
    Chart.defaults.font.family = p.font;
    Chart.defaults.font.size = 12;
  }
  return p;
}

function axisMoney(value, currency) {
  return formatCompact(value, currency);
}

/** A tap elsewhere should not leave a crosshair pinned to the last column. */
function clearActive(chart) {
  if (!chart) return;
  try {
    chart.setActiveElements([]);
    if (chart.tooltip) chart.tooltip.setActiveElements([], { x: 0, y: 0 });
    chart.update('none');
  } catch { /* chart already destroyed */ }
}

/**
 * Grouped income/expense bars with an optional net line.
 * External legend buttons live in the view.
 */
export function createBarChart(ctx, { labels, income, expense, net, currency = 'INR', mobile = false, showIncome = true, showExpense = true, showNet = false }) {
  const p = applyDefaults();
  if (typeof Chart === 'undefined' || !ctx) return null;

  const fewBuckets = (labels?.length || 0) <= 2;
  const barSizing = fewBuckets
    ? { categoryPercentage: 0.35, barPercentage: 0.75, maxBarThickness: 36 }
    : { maxBarThickness: 28 };

  const datasets = [];
  if (showIncome) {
    datasets.push({
      label: 'Income',
      type: 'bar',
      data: income,
      backgroundColor: p.income,
      borderRadius: 4,
      borderSkipped: 'bottom',
      minBarLength: 4,
      ...barSizing,
      order: 2,
    });
  }
  if (showExpense) {
    datasets.push({
      label: 'Spending',
      type: 'bar',
      data: expense,
      backgroundColor: p.spending,
      borderRadius: 4,
      borderSkipped: 'bottom',
      minBarLength: 4,
      ...barSizing,
      order: 2,
    });
  }
  if (showNet && net) {
    datasets.push({
      label: 'Net (income − spending)',
      type: 'line',
      data: net,
      borderColor: p.net,
      backgroundColor: p.net,
      borderWidth: 3,
      borderDash: [7, 5],
      pointRadius: 3,
      pointHoverRadius: 4,
      tension: 0,
      fill: false,
      order: 1,
    });
  }

  const chart = new Chart(ctx, {
    type: 'bar',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      animation: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? false : { duration: 300 },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: p.raised,
          borderColor: p.line,
          borderWidth: 1,
          titleColor: p.text,
          bodyColor: p.text2,
          padding: 12,
          cornerRadius: 8,
          displayColors: true,
          boxWidth: 8,
          boxHeight: 8,
          boxPadding: 4,
          callbacks: {
            title: (items) => (items[0] ? String(items[0].label) : ''),
            label: (ctx2) => {
              const value = Number(ctx2.parsed.y) || 0;
              return ` ${ctx2.dataset.label}  ${formatMoney(value, currency)}`;
            },
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          border: { color: p.line },
          ticks: {
            color: p.text2,
            maxRotation: 0,
            // Phone labels are chosen below so the newest bucket is always
            // named; auto-skip alone drops the last one.
            autoSkip: !mobile,
            maxTicksLimit: mobile ? undefined : 11,
          },
          afterBuildTicks: mobile ? (scale) => {
            const total = scale.ticks.length;
            const max = 4;
            if (total <= max) return;
            const keep = new Set([0, total - 1]);
            for (let i = 1; i < max - 1; i++) {
              keep.add(Math.round((i * (total - 1)) / (max - 1)));
            }
            scale.ticks = scale.ticks.filter((_, i) => keep.has(i));
          } : undefined,
        },
        y: {
          beginAtZero: true,
          grid: { color: ({ tick }) => tick.value === 0 ? p.axis : p.line, drawTicks: false },
          border: { display: true, color: p.line },
          ticks: {
            color: p.text2,
            padding: mobile ? 4 : 8,
            maxTicksLimit: mobile ? 5 : 11,
            callback: (value) => axisMoney(value, currency),
          },
          // Give the plot area more of a narrow phone screen.
          afterFit: mobile ? (scale) => { scale.width = Math.min(scale.width, 56); } : undefined,
        },
      },
    },
  });

  if (chart) {
    const canvas = chart.canvas;
    if (canvas && typeof canvas.addEventListener === 'function') {
      const onPointerLeave = (e) => { if (e.pointerType !== 'touch') clearActive(chart); };
      const onDocumentDown = (e) => { if (!canvas.contains(e.target)) clearActive(chart); };
      canvas.addEventListener('pointerleave', onPointerLeave);
      canvas.addEventListener('mouseleave', onPointerLeave);
      document.addEventListener('pointerdown', onDocumentDown);
      chart.$pfaCleanup = () => {
        canvas.removeEventListener('pointerleave', onPointerLeave);
        canvas.removeEventListener('mouseleave', onPointerLeave);
        document.removeEventListener('pointerdown', onDocumentDown);
      };
    }
  }
  return chart;
}

export function destroyChart(chart) {
  if (!chart) return null;
  try { chart.$pfaCleanup?.(); } catch { /* already detached */ }
  chart.destroy();
  return null;
}
