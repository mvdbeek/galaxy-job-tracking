/* global Chart */
'use strict';

// Client for the galaxy-job-tracking dashboard server. Data from the API is
// only ever put into the page with textContent: messages hold raw stderr.

const REFRESH_MS = 5 * 60 * 1000;
const PALETTE = [
  '#2f6fdf',
  '#d9622b',
  '#2a9d6f',
  '#9b51e0',
  '#c9a227',
  '#d64570',
  '#4aa3c7',
  '#7a8b2c',
  '#8c6d5a',
  '#5c6bc0',
];
const RANGE_KEY = 'gjt-dashboard-range';
const TREND_KEY = 'gjt-dashboard-trend-days';
const EVENTS_KEY = 'gjt-dashboard-event-lines';
const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_COLORS = {
  ok: '#2a9d6f',
  error: '#d64545',
  deleted: '#9a9a93',
  new: '#c9a227',
  queued: '#2f6fdf',
  running: '#9b51e0',
};
const TOP_ERROR_TYPES = 8;

const state = {
  galaxyUrl: '',
  charts: {},
  colors: new Map(),
  events: [],
  // Sections whose cutoff the viewer picked, so a refresh keeps it.
  pickedCutoff: new Set(),
  // The day (UTC midnight, ms) and cause picked in the cause chart.
  causePick: { day: null, cause: '' },
};
const SECTIONS = ['queue', 'outcomes', 'suspect', 'stuck', 'trends', 'causes'];
const CAUSE_COLORS = {
  user: '#2f6fdf',
  wrapper: '#d9622b',
  infrastructure: '#d64545',
  resources: '#c9a227',
  admin: '#9b51e0',
  unknown: '#9a9a93',
  unclassified: '#c8c8c2',
};

function $(id) {
  return document.getElementById(id);
}

function css(name) {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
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

// Dashed vertical lines at the dashboard events, on charts given the raw
// times of their labels (options.plugins.eventLines.times).
const LABEL_CHARS = 40;

// Which events the charts mark: all, only those added by hand, or none.
function shownEvents() {
  const mode = $('event-lines').value;
  if (mode === 'none') return [];
  return mode === 'manual'
    ? state.events.filter((e) => !e.source)
    : state.events;
}

const eventLines = {
  id: 'eventLines',
  afterDatasetsDraw(chart, _args, opts) {
    const times = opts && opts.times;
    const events = shownEvents();
    if (!times || times.length < 2 || events.length === 0) return;
    const { ctx, chartArea, scales } = chart;
    const px = (i) => scales.x.getPixelForValue(i);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.font = '11px system-ui, sans-serif';
    let row = 0;
    for (const event of events) {
      const t = event.time;
      if (t < times[0] || t > times[times.length - 1]) continue;
      let i = 0;
      while (i < times.length - 2 && times[i + 1] <= t) i++;
      const frac = (t - times[i]) / (times[i + 1] - times[i] || 1);
      const x = px(i) + Math.min(Math.max(frac, 0), 1) * (px(i + 1) - px(i));
      // Deploys imported from git are drawn lighter than events added by
      // hand; labels are staggered over four rows so neighbours overlap less.
      const color = event.source ? css('--muted') : css('--warn');
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.globalAlpha = event.source ? 0.6 : 1;
      ctx.beginPath();
      ctx.moveTo(x, chartArea.top);
      ctx.lineTo(x, chartArea.bottom);
      ctx.stroke();
      const label =
        event.label.length > LABEL_CHARS
          ? `${event.label.slice(0, LABEL_CHARS - 1)}…`
          : event.label;
      ctx.fillText(
        label,
        Math.min(x + 3, chartArea.right - 80),
        chartArea.top + 10 + 12 * (row++ % 4)
      );
    }
    ctx.restore();
  },
};
Chart.register(eventLines);

// The cutoff picked for a section (ms), as a query parameter.
function fromParam(section) {
  const value = $(`cutoff-${section}`).value;
  return value ? `&from=${value}` : '';
}

function fillCutoffs() {
  for (const section of SECTIONS) {
    const select = $(`cutoff-${section}`);
    const picked = state.pickedCutoff.has(section) ? select.value : null;
    select.replaceChildren(new Option('Range start', ''));
    // Events added by hand first, then deploys imported from git.
    const groups = [
      ['Added', state.events.filter((e) => !e.source)],
      ['Deploys', state.events.filter((e) => e.source)],
    ];
    for (const [title, events] of groups) {
      if (events.length === 0) continue;
      const group = document.createElement('optgroup');
      group.label = title;
      for (const event of [...events].reverse()) {
        group.appendChild(
          new Option(
            `${fmtTime(event.time)} ${event.label}`,
            String(event.time)
          )
        );
      }
      select.appendChild(group);
    }
    // Default: the latest event tagged for this section.
    const tagged = state.events.filter((e) => e.sections.includes(section));
    const fallback = tagged.length
      ? String(tagged[tagged.length - 1].time)
      : '';
    const values = [...select.options].map((o) => o.value);
    select.value =
      picked !== null && values.includes(picked) ? picked : fallback;
  }
}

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
      onClick: options.onClick,
      onHover: options.onClick
        ? (event, elements) => {
            event.native.target.style.cursor = elements.length
              ? 'pointer'
              : 'default';
          }
        : undefined,
      plugins: {
        eventLines: { times: options.times },
        legend: { labels: { color: text, boxWidth: 12 } },
        tooltip: { filter: (item) => item.raw !== null },
      },
      scales: {
        x: {
          stacked: !!options.stacked,
          ticks: {
            color: text,
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 8,
          },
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
      elements: {
        point: { radius: 0, hitRadius: 6 },
        line: { borderWidth: 2 },
      },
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
  return { labels: times.map(labelFn), times, datasets };
}

// ---- tables -------------------------------------------------------------

function cell(row, value, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  if (value instanceof Node) td.appendChild(value);
  else
    td.textContent = value === null || value === undefined ? '' : String(value);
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
  const data = await getJson(`/api/queue?hours=${hours}${fromParam('queue')}`);
  const q = seriesByRunner(data.points, 'takenAt', (r) => r.queued);
  lineChart('queue-queued', q.labels, q.datasets, { times: q.times });
  const r = seriesByRunner(data.points, 'takenAt', (p) => p.running);
  lineChart('queue-running', r.labels, r.datasets, { times: r.times });
  const a = seriesByRunner(data.points, 'takenAt', (p) => p.oldestQueuedHours);
  lineChart('queue-age', a.labels, a.datasets, { times: a.times });
  const u = seriesByRunner(data.points, 'takenAt', (p) => p.unsubmitted);
  lineChart('queue-unsubmitted', u.labels, u.datasets, {
    suggestedMax: 5,
    times: u.times,
  });
}

async function loadOutcomes(hours) {
  const bucket = hours > 168 ? 360 : hours > 48 ? 180 : 60;
  const rows = await getJson(
    `/api/outcomes?hours=${hours}&bucketMinutes=${bucket}${fromParam('outcomes')}`
  );
  const rate = seriesByRunner(rows, 'bucket', (r) => {
    const total = r.ok + r.error;
    return total >= 5 ? (100 * r.error) / total : null;
  });
  lineChart('outcome-rate', rate.labels, rate.datasets, {
    suggestedMax: 20,
    times: rate.times,
  });
  const errors = seriesByRunner(rows, 'bucket', (r) => r.error);
  errors.datasets.forEach((d) => (d.data = d.data.map((v) => v ?? 0)));
  lineChart('outcome-errors', errors.labels, errors.datasets, {
    type: 'bar',
    stacked: true,
    times: errors.times,
  });

  const top = await getJson(
    `/api/errors?hours=${hours}&limit=40${fromParam('outcomes')}`
  );
  renderTable(
    'errors-table',
    [
      { title: 'Jobs', value: (e) => e.jobs, cls: 'num' },
      { title: 'Runner', value: (e) => e.runner },
      { title: 'Tool', value: (e) => shortTool(e.toolId), cls: 'tool' },
      { title: 'Type', value: (e) => e.errorType },
      { title: 'Last', value: (e) => fmtTime(e.lastTime), cls: 'num' },
      { title: 'Latest job', value: (e) => jobLink(e.jobId) },
      { title: 'Message', value: (e) => e.message || '', cls: 'msg' },
    ],
    top,
    'No failed jobs in this range.'
  );
}

async function loadSuspect(hours) {
  const data = await getJson(
    `/api/suspect?hours=${Math.max(hours, 168)}&limit=40${fromParam('suspect')}`
  );
  const daily = seriesByRunner(
    data.daily,
    'day',
    (r) => (r.ok ? (100 * r.noExitCode) / r.ok : null),
    fmtDay
  );
  lineChart('suspect-daily', daily.labels, daily.datasets, {
    suggestedMax: 10,
    times: daily.times,
  });
  renderTable(
    'suspect-tools',
    [
      { title: 'Runner', value: (s) => s.runner },
      { title: 'Tool', value: (s) => shortTool(s.toolId), cls: 'tool' },
      { title: 'No exit code', value: (s) => s.noExitCode, cls: 'num' },
      { title: 'Of ok', value: (s) => s.ok, cls: 'num' },
      { title: 'Latest job', value: (s) => jobLink(s.jobId) },
    ],
    data.byTool,
    'Every ok job has an exit code.'
  );
  renderTable(
    'suspect-empty',
    [
      { title: 'Runner', value: (s) => s.runner },
      { title: 'Tool', value: (s) => shortTool(s.toolId), cls: 'tool' },
      { title: 'Output', value: (s) => s.output },
      { title: 'Empty', value: (s) => s.empty, cls: 'num' },
      { title: 'Of sized', value: (s) => s.sized, cls: 'num' },
      { title: 'Latest job', value: (s) => jobLink(s.jobId) },
    ],
    data.emptyOutputs,
    'No empty outputs among sized ok jobs.'
  );
}

async function loadStuck() {
  const q = $('queued-hours').value || 0;
  const r = $('running-hours').value || 0;
  const n = $('new-hours').value || 0;
  const data = await getJson(
    `/api/stuck?queuedHours=${q}&runningHours=${r}&newHours=${n}${fromParam('stuck')}`
  );
  $('stuck-note').textContent = data.takenAt
    ? `From the snapshot at ${fmtTime(data.takenAt)} UTC. Only the oldest job of each group is listed; ` +
      'running far past any wall time usually means Pulsar or the cluster lost the job.'
    : 'No snapshot yet.';
  renderTable(
    'stuck-table',
    [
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
    ],
    data.groups,
    'Nothing over the thresholds.'
  );
}

// ---- daily trends -------------------------------------------------------

// All days from the first to the last in the data, so gaps show as zero.
function dayRange(days) {
  if (days.length === 0) return [];
  const first = Math.min(...days);
  const last = Math.max(...days);
  const out = [];
  for (let d = first; d <= last; d += DAY_MS) out.push(d);
  return out;
}

function stackByKey(rows, days, key, value, colorOf, order) {
  const index = new Map(days.map((d, i) => [d, i]));
  const keys = order || [...new Set(rows.map((r) => r[key]))].sort();
  return keys.map((k) => {
    const data = new Array(days.length).fill(0);
    for (const r of rows) if (r[key] === k) data[index.get(r.day)] += r[value];
    const color = colorOf(k);
    return { label: k, data, borderColor: color, backgroundColor: color };
  });
}

function pct(part, total) {
  return total ? `${((100 * part) / total).toFixed(1)}%` : '–';
}

async function loadTrends() {
  const daysBack = $('trend-days').value;
  const data = await getJson(
    `/api/daily?days=${daysBack}${fromParam('trends')}`
  );
  const select = $('trend-runner');
  const runners = [...new Set(data.states.map((r) => r.runner))].sort();
  const chosen = select.value;
  select.replaceChildren(new Option('All runners', ''));
  for (const r of runners) select.appendChild(new Option(r, r));
  select.value = runners.includes(chosen) ? chosen : '';
  const only = (rows) =>
    select.value ? rows.filter((r) => r.runner === select.value) : rows;

  const days = dayRange([
    ...data.states.map((r) => r.day),
    ...data.unfinished.map((r) => r.day),
  ]);
  const labels = days.map(fmtDay);
  const stateColor = (s) => STATE_COLORS[s] || '#888';

  const finishedOrder = ['ok', 'error', 'deleted'].filter((s) =>
    data.states.some((r) => r.state === s)
  );
  const extra = [...new Set(data.states.map((r) => r.state))].filter(
    (s) => !finishedOrder.includes(s)
  );
  lineChart(
    'trend-states',
    labels,
    stackByKey(only(data.states), days, 'state', 'jobs', stateColor, [
      ...finishedOrder,
      ...extra,
    ]),
    { type: 'bar', stacked: true, times: days }
  );

  lineChart(
    'trend-volume',
    labels,
    stackByKey(only(data.states), days, 'runner', 'jobs', colorFor),
    { type: 'bar', stacked: true, times: days }
  );

  // Error rate per runner and day, where the runner finished at least 10 jobs.
  const totals = new Map();
  for (const r of only(data.states)) {
    const k = `${r.runner}\t${r.day}`;
    const t = totals.get(k) || {
      runner: r.runner,
      day: r.day,
      ok: 0,
      error: 0,
    };
    if (r.state === 'ok') t.ok += r.jobs;
    if (r.state === 'error') t.error += r.jobs;
    totals.set(k, t);
  }
  const rate = seriesByRunner(
    [...totals.values()],
    'day',
    (t) => (t.ok + t.error >= 10 ? (100 * t.error) / (t.ok + t.error) : null),
    fmtDay
  );
  // seriesByRunner labels only the days with data; align to the full range.
  const rateIndex = new Map(rate.labels.map((l, i) => [l, i]));
  lineChart(
    'trend-rate',
    labels,
    rate.datasets.map((d) => ({
      ...d,
      data: labels.map((l) =>
        rateIndex.has(l) ? d.data[rateIndex.get(l)] : null
      ),
    })),
    { suggestedMax: 20, times: days }
  );

  // Error types: the most common over the period, the rest as "other".
  const typeRows = only(data.errorTypes);
  const byType = new Map();
  for (const r of typeRows)
    byType.set(r.errorType, (byType.get(r.errorType) || 0) + r.jobs);
  const top = [...byType.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_ERROR_TYPES)
    .map((e) => e[0]);
  const folded = typeRows.map((r) => ({
    ...r,
    errorType: top.includes(r.errorType) ? r.errorType : 'other',
  }));
  const typeOrder = [
    ...top,
    ...(folded.some((r) => r.errorType === 'other') ? ['other'] : []),
  ];
  const typeColor = (t) =>
    t === 'other' ? '#9a9a93' : PALETTE[top.indexOf(t) % PALETTE.length];
  lineChart(
    'trend-errortypes',
    labels,
    stackByKey(folded, days, 'errorType', 'jobs', typeColor, typeOrder),
    { type: 'bar', stacked: true, times: days }
  );

  // Unfinished: per state, summed over runners (or the chosen one); state
  // new has no runner, so it only shows for all runners.
  const unfinishedRows = only(data.unfinished).map((r) => ({
    ...r,
    jobs: r.peak,
  }));
  const unfinished = stackByKey(
    unfinishedRows,
    days,
    'state',
    'jobs',
    stateColor,
    ['new', 'queued', 'running'].filter((s) =>
      unfinishedRows.some((r) => r.state === s)
    )
  );
  // Days before the first snapshot have no data rather than zero jobs.
  const firstSnapshot = Math.min(...data.unfinished.map((r) => r.day));
  unfinished.forEach((d) => {
    d.data = d.data.map((v, i) => (days[i] < firstSnapshot ? null : v));
  });
  lineChart('trend-unfinished', labels, unfinished, { times: days });

  // Per runner table, with the last 7 days against the 7 before.
  const now = Math.max(...days, 0);
  const summary = new Map();
  for (const r of data.states) {
    const s = summary.get(r.runner) || {
      runner: r.runner,
      ok: 0,
      error: 0,
      deleted: 0,
      recentOk: 0,
      recentError: 0,
      priorOk: 0,
      priorError: 0,
    };
    if (r.state in s) s[r.state] += r.jobs;
    const age = (now - r.day) / DAY_MS;
    const bucket = age < 7 ? 'recent' : age < 14 ? 'prior' : null;
    if (bucket && r.state === 'ok') s[`${bucket}Ok`] += r.jobs;
    if (bucket && r.state === 'error') s[`${bucket}Error`] += r.jobs;
    summary.set(r.runner, s);
  }
  const summaryRows = [...summary.values()].sort(
    (a, b) => b.ok + b.error - (a.ok + a.error)
  );
  renderTable(
    'trend-table',
    [
      { title: 'Runner', value: (s) => s.runner },
      { title: 'Ok', value: (s) => s.ok.toLocaleString(), cls: 'num' },
      { title: 'Error', value: (s) => s.error.toLocaleString(), cls: 'num' },
      {
        title: 'Deleted',
        value: (s) => s.deleted.toLocaleString(),
        cls: 'num',
      },
      {
        title: 'Error rate',
        value: (s) => pct(s.error, s.ok + s.error),
        cls: 'num',
      },
      {
        title: 'Last 7 days',
        value: (s) => pct(s.recentError, s.recentOk + s.recentError),
        cls: 'num',
      },
      {
        title: '7 days before',
        value: (s) => pct(s.priorError, s.priorOk + s.priorError),
        cls: 'num',
      },
    ],
    summaryRows,
    'No finished jobs in this period.'
  );
}

// ---- causes -------------------------------------------------------------

function failedOf(errors, jobs) {
  return `${errors.toLocaleString()} / ${jobs.toLocaleString()} (${pct(errors, jobs)})`;
}

async function loadCauses(hours) {
  const pick = state.causePick;
  const cutoff = Number($('cutoff-causes').value) || 0;
  const runner = $('cause-runner').value;
  let filter = '';
  if (pick.day !== null) {
    filter += `&from=${Math.max(pick.day, cutoff)}&until=${pick.day + DAY_MS}`;
  } else {
    filter += fromParam('causes');
  }
  if (pick.cause) filter += `&cause=${encodeURIComponent(pick.cause)}`;
  if (runner) filter += `&runner=${encodeURIComponent(runner)}`;
  // The chart always shows the whole range; only the tables are narrowed.
  const data = await getJson(
    `/api/causes?hours=${Math.max(hours, 168)}&limit=40${fromParam('causes')}`
  );
  const narrowed =
    filter === fromParam('causes')
      ? data
      : await getJson(
          `/api/causes?hours=${Math.max(hours, 168)}&limit=40${filter}`
        );
  const select = $('cause-runner');
  const runners = [...new Set(data.daily.map((r) => r.runner))].sort();
  select.replaceChildren(new Option('All runners', ''));
  for (const r of runners) select.appendChild(new Option(r, r));
  select.value = runners.includes(runner) ? runner : '';
  const byRunner = select.value
    ? data.daily.filter((r) => r.runner === select.value)
    : data.daily;
  const causeSelect = $('cause-cause');
  const present = Object.keys(CAUSE_COLORS).filter((c) =>
    byRunner.some((r) => r.cause === c)
  );
  causeSelect.replaceChildren(new Option('All causes', ''));
  for (const c of present) causeSelect.appendChild(new Option(c, c));
  causeSelect.value = present.includes(pick.cause) ? pick.cause : '';
  // One cause alone gets its own scale, so small ones are readable.
  const rows = pick.cause
    ? byRunner.filter((r) => r.cause === pick.cause)
    : byRunner;
  const days = dayRange(data.daily.map((r) => r.day));
  const order = present.filter((c) => rows.some((r) => r.cause === c));
  const datasets = stackByKey(
    rows,
    days,
    'cause',
    'jobs',
    (c) => CAUSE_COLORS[c] || '#888',
    order
  );
  if (pick.day !== null) {
    // Fade the days not picked.
    for (const ds of datasets) {
      const color = ds.backgroundColor;
      ds.backgroundColor = days.map((d) =>
        d === pick.day ? color : `${color}40`
      );
    }
  }
  lineChart('cause-daily', days.map(fmtDay), datasets, {
    type: 'bar',
    stacked: true,
    times: days,
    onClick: (event, elements, chart) => {
      if (!elements.length) return;
      const day = days[elements[0].index];
      const hit = chart.getElementsAtEventForMode(
        event,
        'nearest',
        { intersect: true },
        false
      );
      const cause = hit.length ? datasets[hit[0].datasetIndex].label : '';
      // A second click on the same pick clears it.
      const same = pick.day === day && pick.cause === cause;
      state.causePick = same ? { day: null, cause: '' } : { day, cause };
      reloadCauses();
    },
  });
  showCausePick();

  const failedHeading = $('cause-jobs-heading');
  failedHeading.textContent =
    pick.day !== null || pick.cause
      ? `Failed jobs (${describePick()}, latest 40)`
      : 'Latest failed jobs';
  renderTable(
    'cause-jobs',
    [
      { title: 'Finished', value: (j) => fmtTime(j.updatedTime) },
      {
        title: 'Cause',
        value: (j) => {
          const span = document.createElement('span');
          span.textContent = j.cause;
          span.style.color = CAUSE_COLORS[j.cause] || '';
          span.style.fontWeight = '600';
          return span;
        },
      },
      { title: 'Tool', value: (j) => shortTool(j.toolId), cls: 'tool' },
      { title: 'Runner', value: (j) => j.runner },
      { title: 'Error line', value: (j) => j.keyLine || '', cls: 'msg' },
      { title: 'Job', value: (j) => jobLink(j.jobId) },
    ],
    narrowed.failedJobs,
    'No failed jobs match.'
  );

  renderTable(
    'cause-signatures',
    [
      { title: 'Jobs', value: (s) => s.jobs, cls: 'num' },
      { title: 'Histories', value: (s) => s.histories, cls: 'num' },
      {
        title: 'Cause',
        value: (s) => {
          const span = document.createElement('span');
          span.textContent = s.cause;
          span.style.color = CAUSE_COLORS[s.cause] || '';
          span.style.fontWeight = '600';
          return span;
        },
      },
      {
        title: 'Why',
        value: (s) =>
          s.source === 'claude'
            ? `Claude (${Math.round((s.confidence ?? 0) * 100)}%): ${s.reason ?? ''}`
            : s.basis || '',
        cls: 'msg',
      },
      { title: 'Tool', value: (s) => shortTool(s.toolId), cls: 'tool' },
      { title: 'Runners', value: (s) => s.runners },
      { title: 'Error line', value: (s) => s.keyLine || '', cls: 'msg' },
      { title: 'Latest job', value: (s) => jobLink(s.jobId) },
    ],
    narrowed.signatures,
    'No failed jobs match.'
  );
  renderTable(
    'cause-wrapper',
    [
      { title: 'Tool', value: (s) => shortTool(s.toolId), cls: 'tool' },
      { title: 'Failed', value: (s) => failedOf(s.errors, s.jobs), cls: 'num' },
      { title: 'Histories', value: (s) => s.errorHistories, cls: 'num' },
      {
        title: 'Other versions',
        value: (s) =>
          s.otherJobs ? failedOf(s.otherErrors, s.otherJobs) : 'none run',
        cls: 'num',
      },
    ],
    narrowed.wrapperSuspects,
    'No tool version stands out.'
  );
  renderTable(
    'cause-runner-table',
    [
      { title: 'Tool', value: (s) => shortTool(s.toolId), cls: 'tool' },
      { title: 'Runner', value: (s) => s.runner },
      {
        title: 'Failed there',
        value: (s) => failedOf(s.errors, s.jobs),
        cls: 'num',
      },
      { title: 'Histories', value: (s) => s.errorHistories, cls: 'num' },
      {
        title: 'Elsewhere',
        value: (s) => failedOf(s.otherErrors, s.otherJobs),
        cls: 'num',
      },
    ],
    narrowed.runnerSuspects,
    'No tool fails on one runner only.'
  );
}

function describePick() {
  const { day, cause } = state.causePick;
  const parts = [];
  if (day !== null) parts.push(fmtDay(day));
  if (cause) parts.push(cause);
  if ($('cause-runner').value) parts.push($('cause-runner').value);
  return parts.join(' · ');
}

function showCausePick() {
  const { day, cause } = state.causePick;
  const active = day !== null || cause;
  $('cause-pick').hidden = !active;
  $('cause-pick-text').textContent = active
    ? `Tables show ${describePick()}.`
    : '';
}

function reloadCauses() {
  loadCauses(Number($('range').value)).catch(
    (e) => ($('status').textContent = e.message)
  );
}

async function loadAll() {
  const hours = Number($('range').value);
  $('status').textContent = 'Loading…';
  try {
    const meta = await getJson('/api/meta');
    state.galaxyUrl = meta.galaxyUrl.replace(/\/$/, '');
    // Without events (e.g. before the migration), sections start at the
    // range start.
    state.events = await getJson('/api/events').catch(() => []);
    fillCutoffs();
    await Promise.all([
      loadQueue(hours),
      loadOutcomes(hours),
      loadSuspect(hours),
      loadStuck(),
      loadTrends(),
      loadCauses(hours),
    ]);
    $('status').textContent =
      `${state.galaxyUrl} · updated ${fmtTime(Date.now())} UTC · refreshes every 5 min`;
  } catch (error) {
    $('status').textContent = `Failed to load: ${error.message}`;
  }
}

function init() {
  try {
    const saved = localStorage.getItem(RANGE_KEY);
    if (saved && [...$('range').options].some((o) => o.value === saved))
      $('range').value = saved;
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
  try {
    const saved = localStorage.getItem(EVENTS_KEY);
    if (saved && [...$('event-lines').options].some((o) => o.value === saved))
      $('event-lines').value = saved;
  } catch (_) {
    // storage unavailable; keep the default
  }
  $('event-lines').addEventListener('change', () => {
    try {
      localStorage.setItem(EVENTS_KEY, $('event-lines').value);
    } catch (_) {
      // ignore
    }
    for (const chart of Object.values(state.charts)) chart.update('none');
  });
  try {
    const saved = localStorage.getItem(TREND_KEY);
    if (saved && [...$('trend-days').options].some((o) => o.value === saved))
      $('trend-days').value = saved;
  } catch (_) {
    // storage unavailable; keep the default
  }
  const reloadTrends = () =>
    loadTrends().catch((e) => ($('status').textContent = e.message));
  $('trend-days').addEventListener('change', () => {
    try {
      localStorage.setItem(TREND_KEY, $('trend-days').value);
    } catch (_) {
      // ignore
    }
    reloadTrends();
  });
  $('trend-runner').addEventListener('change', reloadTrends);
  $('cause-runner').addEventListener('change', reloadCauses);
  $('cause-cause').addEventListener('change', () => {
    state.causePick = { ...state.causePick, cause: $('cause-cause').value };
    reloadCauses();
  });
  $('cause-pick-clear').addEventListener('click', () => {
    state.causePick = { day: null, cause: '' };
    reloadCauses();
  });
  const loaders = {
    queue: () => loadQueue(Number($('range').value)),
    outcomes: () => loadOutcomes(Number($('range').value)),
    suspect: () => loadSuspect(Number($('range').value)),
    stuck: loadStuck,
    trends: loadTrends,
    causes: () => loadCauses(Number($('range').value)),
  };
  for (const section of SECTIONS) {
    $(`cutoff-${section}`).addEventListener('change', () => {
      state.pickedCutoff.add(section);
      loaders[section]().catch((e) => ($('status').textContent = e.message));
    });
  }
  for (const id of ['queued-hours', 'running-hours', 'new-hours']) {
    $(id).addEventListener('change', () =>
      loadStuck().catch((e) => ($('status').textContent = e.message))
    );
  }
  loadAll();
  setInterval(loadAll, REFRESH_MS);
}

init();
