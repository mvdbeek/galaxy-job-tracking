/* global Chart */
'use strict';

// Client for the galaxy-job-tracking dashboard server. Data from the API is
// only ever put into the page with textContent: messages hold raw stderr.

const REFRESH_MS = 5 * 60 * 1000;
const PALETTE = [
  '#2f6fdf', '#d9622b', '#2a9d6f', '#9b51e0', '#c9a227',
  '#d64570', '#4aa3c7', '#7a8b2c', '#8c6d5a', '#5c6bc0',
];
const RANGE_KEY = 'gjt-dashboard-range';

const state = { galaxyUrl: '', charts: {}, colors: new Map() };

function $(id) {
  return document.getElementById(id);
}

function css(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function colorFor(runner) {
  if (!state.colors.has(runner)) {
    state.colors.set(runner, PALETTE[state.colors.size % PALETTE.length]);
  }
  return state.colors.get(runner);
}

function fmtTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function fmtDay(ms) {
  return fmtTime(ms).slice(0, 5);
}

function fmtAge(hours) {
  if (hours === null || hours === undefined) return '–';
  return hours >= 48 ? `${(hours / 24).toFixed(1)} d` : `${hours.toFixed(1)} h`;
}

function shortTool(toolId) {
  const parts = toolId.split('/');
  return parts.length >= 2 ? parts.slice(-2).join(' ') : toolId;
}

async function getJson(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

// ---- charts -------------------------------------------------------------

function lineChart(id, labels, datasets, options = {}) {
  const grid = css('--grid');
  const text = css('--muted');
  if (state.charts[id]) state.charts[id].destroy();
  state.charts[id] = new Chart($(id), {
    type: options.type || 'line',
    data: { labels, datasets },
    options: {
      animation: false,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { labels: { color: text, boxWidth: 12 } },
        tooltip: { filter: (item) => item.raw !== null },
      },
      scales: {
        x: {
          stacked: !!options.stacked,
          ticks: { color: text, maxRotation: 0, autoSkip: true, maxTicksLimit: 8 },
          grid: { color: grid },
        },
        y: {
          stacked: !!options.stacked,
          beginAtZero: true,
          ticks: { color: text, precision: 0 },
          grid: { color: grid },
          suggestedMax: options.suggestedMax,
        },
      },
      elements: { point: { radius: 0, hitRadius: 6 }, line: { borderWidth: 2 } },
    },
  });
}

// Rows of {time, runner, ...} into one aligned series per runner.
function seriesByRunner(rows, timeKey, valueFn, labelFn = fmtTime) {
  const times = [...new Set(rows.map((r) => r[timeKey]))].sort((a, b) => a - b);
  const index = new Map(times.map((t, i) => [t, i]));
  const runners = [...new Set(rows.map((r) => r.runner))].sort();
  const datasets = runners.map((runner) => {
    const data = new Array(times.length).fill(null);
    for (const row of rows) {
      if (row.runner === runner) data[index.get(row[timeKey])] = valueFn(row);
    }
    const color = colorFor(runner);
    return { label: runner, data, borderColor: color, backgroundColor: color };
  });
  return { labels: times.map(labelFn), datasets };
}

// ---- tables -------------------------------------------------------------

function cell(row, value, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  if (value instanceof Node) td.appendChild(value);
  else td.textContent = value === null || value === undefined ? '' : String(value);
  row.appendChild(td);
  return td;
}

function jobLink(id) {
  const a = document.createElement('a');
  a.href = `${state.galaxyUrl}/jobs/${encodeURIComponent(id)}/view`;
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = id;
  return a;
}

// columns: [{ title, value: row => string|Node, cls }]
function renderTable(id, columns, rows, emptyText) {
  const table = $(id);
  table.replaceChildren();
  const head = document.createElement('tr');
  for (const col of columns) {
    const th = document.createElement('th');
    th.textContent = col.title;
    head.appendChild(th);
  }
  table.appendChild(head);
  if (rows.length === 0) {
    const tr = document.createElement('tr');
    const td = cell(tr, emptyText, 'empty');
    td.colSpan = columns.length;
    table.appendChild(tr);
    return;
  }
  for (const r of rows) {
    const tr = document.createElement('tr');
    for (const col of columns) cell(tr, col.value(r), col.cls);
    table.appendChild(tr);
  }
}

// ---- sections -----------------------------------------------------------

async function loadQueue(hours) {
  const data = await getJson(`/api/queue?hours=${hours}`);
  const q = seriesByRunner(data.points, 'takenAt', (r) => r.queued);
  lineChart('queue-queued', q.labels, q.datasets);
  const r = seriesByRunner(data.points, 'takenAt', (p) => p.running);
  lineChart('queue-running', r.labels, r.datasets);
  const a = seriesByRunner(data.points, 'takenAt', (p) => p.oldestQueuedHours);
  lineChart('queue-age', a.labels, a.datasets);
  const u = seriesByRunner(data.points, 'takenAt', (p) => p.unsubmitted);
  lineChart('queue-unsubmitted', u.labels, u.datasets, { suggestedMax: 5 });
}

async function loadOutcomes(hours) {
  const bucket = hours > 168 ? 360 : hours > 48 ? 180 : 60;
  const rows = await getJson(`/api/outcomes?hours=${hours}&bucketMinutes=${bucket}`);
  const rate = seriesByRunner(rows, 'bucket', (r) => {
    const total = r.ok + r.error;
    return total >= 5 ? (100 * r.error) / total : null;
  });
  lineChart('outcome-rate', rate.labels, rate.datasets, { suggestedMax: 20 });
  const errors = seriesByRunner(rows, 'bucket', (r) => r.error);
  errors.datasets.forEach((d) => (d.data = d.data.map((v) => v ?? 0)));
  lineChart('outcome-errors', errors.labels, errors.datasets, { type: 'bar', stacked: true });

  const top = await getJson(`/api/errors?hours=${hours}&limit=40`);
  renderTable('errors-table', [
    { title: 'Jobs', value: (e) => e.jobs, cls: 'num' },
    { title: 'Runner', value: (e) => e.runner },
    { title: 'Tool', value: (e) => shortTool(e.toolId), cls: 'tool' },
    { title: 'Type', value: (e) => e.errorType },
    { title: 'Last', value: (e) => fmtTime(e.lastTime), cls: 'num' },
    { title: 'Latest job', value: (e) => jobLink(e.jobId) },
    { title: 'Message', value: (e) => e.message || '', cls: 'msg' },
  ], top, 'No failed jobs in this range.');
}

async function loadSuspect(hours) {
  const data = await getJson(`/api/suspect?hours=${Math.max(hours, 168)}&limit=40`);
  const daily = seriesByRunner(
    data.daily,
    'day',
    (r) => (r.ok ? (100 * r.noExitCode) / r.ok : null),
    fmtDay
  );
  lineChart('suspect-daily', daily.labels, daily.datasets, { suggestedMax: 10 });
  renderTable('suspect-tools', [
    { title: 'Runner', value: (s) => s.runner },
    { title: 'Tool', value: (s) => shortTool(s.toolId), cls: 'tool' },
    { title: 'No exit code', value: (s) => s.noExitCode, cls: 'num' },
    { title: 'Of ok', value: (s) => s.ok, cls: 'num' },
    { title: 'Latest job', value: (s) => jobLink(s.jobId) },
  ], data.byTool, 'Every ok job has an exit code.');
  renderTable('suspect-empty', [
    { title: 'Runner', value: (s) => s.runner },
    { title: 'Tool', value: (s) => shortTool(s.toolId), cls: 'tool' },
    { title: 'Output', value: (s) => s.output },
    { title: 'Empty', value: (s) => s.empty, cls: 'num' },
    { title: 'Of sized', value: (s) => s.sized, cls: 'num' },
    { title: 'Latest job', value: (s) => jobLink(s.jobId) },
  ], data.emptyOutputs, 'No empty outputs among sized ok jobs.');
}

async function loadStuck() {
  const q = $('queued-hours').value || 0;
  const r = $('running-hours').value || 0;
  const n = $('new-hours').value || 0;
  const data = await getJson(`/api/stuck?queuedHours=${q}&runningHours=${r}&newHours=${n}`);
  $('stuck-note').textContent = data.takenAt
    ? `From the snapshot at ${fmtTime(data.takenAt)} UTC. Only the oldest job of each group is listed; ` +
      'running far past any wall time usually means Pulsar or the cluster lost the job.'
    : 'No snapshot yet.';
  renderTable('stuck-table', [
    { title: 'State', value: (g) => g.state },
    { title: 'Runner', value: (g) => g.runner },
    { title: 'Tool', value: (g) => shortTool(g.toolId), cls: 'tool' },
    { title: 'Jobs', value: (g) => g.jobs, cls: 'num' },
    { title: 'Histories', value: (g) => g.histories, cls: 'num' },
    {
      title: 'Oldest in state',
      value: (g) => {
        const span = document.createElement('span');
        span.textContent = fmtAge(g.ageHours);
        if (g.ageHours > 72) span.className = 'warn';
        return span;
      },
      cls: 'num',
    },
    { title: 'Not submitted', value: (g) => g.unsubmitted || '', cls: 'num' },
    { title: 'Oldest job', value: (g) => jobLink(g.oldestJobId) },
  ], data.groups, 'Nothing over the thresholds.');
}

async function loadAll() {
  const hours = Number($('range').value);
  $('status').textContent = 'Loading…';
  try {
    const meta = await getJson('/api/meta');
    state.galaxyUrl = meta.galaxyUrl.replace(/\/$/, '');
    await Promise.all([loadQueue(hours), loadOutcomes(hours), loadSuspect(hours), loadStuck()]);
    $('status').textContent = `${state.galaxyUrl} · updated ${fmtTime(Date.now())} UTC · refreshes every 5 min`;
  } catch (error) {
    $('status').textContent = `Failed to load: ${error.message}`;
  }
}

function init() {
  try {
    const saved = localStorage.getItem(RANGE_KEY);
    if (saved && [...$('range').options].some((o) => o.value === saved)) $('range').value = saved;
  } catch (_) {
    // storage unavailable; keep the default range
  }
  $('range').addEventListener('change', () => {
    try {
      localStorage.setItem(RANGE_KEY, $('range').value);
    } catch (_) {
      // ignore
    }
    loadAll();
  });
  $('refresh').addEventListener('click', loadAll);
  for (const id of ['queued-hours', 'running-hours', 'new-hours']) {
    $(id).addEventListener('change', () => loadStuck().catch((e) => ($('status').textContent = e.message)));
  }
  loadAll();
  setInterval(loadAll, REFRESH_MS);
}

init();
