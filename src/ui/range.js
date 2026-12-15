// The Range: a ridgeline of months, drawn from the monthly rollup footers and nothing else.
// One ridge per footer, x = day of month, y = sqrt(spend that day), oldest month at the back.
// This module never sees a row: if a number is not in a footer, it is not on screen.
//
// Geometry and wording live in pure helpers (ridgePaths, ridgeFacts, rangeCaption) so they
// can be tested in Node; rangeChart() is the only function that touches `document`.

const NS = 'http://www.w3.org/2000/svg';
const DAYS = 31;

function svgEl(tag, attrs = {}, children = []) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, v);
  for (const c of children) node.append(c);
  return node;
}
function htmlEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const r1 = v => Math.round(v * 10) / 10;
const defaultCount = n => Number(n).toLocaleString();
const byMonth = (a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0);

/** Calendar length of a 'YYYY-MM' month, so February's ridge ends on the 28th, not the 31st. */
export function daysInMonth(month) {
  const [y, m] = String(month).split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Number.isFinite(d) ? d : DAYS;
}

/**
 * The only smoothing applied: each day keeps half of its spend and hands a quarter to
 * each neighbour (weights ¼ ½ ¼). At the month's first and last day the quarter that
 * would fall outside the month is kept instead, so the smoothed month sums to exactly
 * the footer's month: spend is spread over at most one day either side and none is
 * created, lost or moved to a day that does not exist. Without it a daily series is a
 * comb of needles; with it, it reads as terrain. The smoothed days are then joined by
 * straight lines (no curve fitting, so no peak or dip between two days is made up).
 * Exact figures stay in the tooltip.
 */
export function smoothDaily(daily, days = DAYS) {
  let last = days;
  for (let d = days; d < DAYS; d++) if (daily[d] > 0) last = d + 1; // never drop data, even odd data
  const out = new Array(DAYS).fill(0);
  for (let d = 0; d < last; d++) {
    const v = Math.max(0, Number(daily[d]) || 0);
    if (!v) continue;
    out[d] += v / 2;
    out[d > 0 ? d - 1 : d] += v / 4;
    out[d < last - 1 ? d + 1 : d] += v / 4;
  }
  return out;
}

/**
 * Footers → ridge geometry in a `width` × `height` box.
 * Ridges come back oldest first, which is also the paint order (back to front).
 * All ridges share one sqrt scale: the tallest smoothed day of any month is `amp` high.
 */
export function ridgePaths(footers, { width = 720, height = 140 } = {}) {
  const sorted = [...(footers ?? [])].sort(byMonth);
  const n = sorted.length;
  const top = 3, bottom = 2;                       // room for the stroke at both edges
  const usable = height - top - bottom;
  // Many months: ridges overlap heavily (the back ones peek over the front ones).
  // Few months: each ridge gets most of the height.
  const amp = n <= 1 ? usable : Math.max(usable * 0.5, usable / (1 + 0.18 * (n - 1)));
  const pitch = n <= 1 ? 0 : (usable - amp) / (n - 1);

  const smoothed = sorted.map(f => smoothDaily(f.daily ?? [], daysInMonth(f.month)));
  const yMax = Math.sqrt(Math.max(0, ...smoothed.flat())) || 1;
  const slot = width / DAYS;

  const ridges = sorted.map((f, i) => {
    const baseline = r1(top + amp + i * pitch);
    const s = smoothed[i];
    let days = daysInMonth(f.month);
    for (let d = days; d < DAYS; d++) if (s[d] > 0) days = d + 1;
    // Each day owns one slot; its point sits mid-slot. The ridge rises from the baseline at
    // the month's left edge and returns to it after the last calendar day.
    let crest = `M0,${baseline}`;
    for (let d = 0; d < days; d++) crest += `L${r1((d + 0.5) * slot)},${r1(baseline - (Math.sqrt(s[d]) / yMax) * amp)}`;
    crest += `L${r1(days * slot)},${baseline}`;
    if (days < DAYS) crest += `L${r1(width)},${baseline}`;
    return {
      month: f.month, index: i,
      depth: n <= 1 ? 1 : i / (n - 1),            // 0 = furthest back, 1 = front
      baseline,
      line: crest,                                 // open path: the crest, stroked
      area: `${crest}Z`,                           // closed along the baseline: the tinted fill
      // A nearer mountain hides everything behind and below its crest, not only the strip
      // down to its own baseline, so the mask runs to the bottom of the plot.
      mask: `${crest}L${r1(width)},${height}L0,${height}Z`,
    };
  });
  return { width, height, amp: r1(amp), pitch: r1(pitch), yMax, ridges };
}

const ordinal = n => {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

/** The facts one footer can state about its month, as the tooltip, readout and aria-label say them. */
export function ridgeFacts(footer, { fmt = String, labelFor = m => m, fmtCount = defaultCount } = {}) {
  const year = String(footer.month).slice(0, 4);
  const name = labelFor(footer.month);
  const title = String(name).includes(year) ? name : `${name} ${year}`;
  const daily = footer.daily ?? [];
  let peak = -1;
  for (let d = 0; d < daily.length; d++) if (daily[d] > 0 && (peak < 0 || daily[d] > daily[peak])) peak = d;
  const rows = footer.rows ?? 0;
  const parts = [
    title,
    `${fmtCount(rows)} ${rows === 1 ? 'row' : 'rows'}`,
    `${fmt(footer.spend ?? 0)} spent`,
    peak < 0 ? 'no spending' : `biggest day the ${ordinal(peak + 1)}, ${fmt(daily[peak])}`,
  ];
  return {
    title,
    peakDay: peak < 0 ? null : peak + 1,
    peakValue: peak < 0 ? 0 : daily[peak],
    text: parts.join(' · '),
  };
}

/** The claim under the chart. It is true by construction: this module is only handed footers. */
export const rangeCaption = n => `drawn from ${n} monthly ${n === 1 ? 'footer' : 'footers'} · 0 rows read`;

/**
 * Every how-many-th ridge gets a permanently visible month label: as many as fit `minGap` px
 * apart. The caller counts from the front ridge, so that one is always labelled.
 */
export function labelStep(pitch, minGap = 14) {
  return pitch <= 0 ? 1 : Math.max(1, Math.ceil(minGap / pitch));
}

/**
 * The short label beside a ridge: "Dec", or "Dec ’25" once more than 12 months are shown,
 * because then the same month name stands for several years. `shortLabelFor` gives the
 * month's abbreviation.
 */
export function rangeLabel(month, { shortLabelFor = m => m, count = 1 } = {}) {
  const short = shortLabelFor(month);
  return count > 12 ? `${short} ’${month.slice(2, 4)}` : short;
}

/** Where an arrow key moves the one tab stop of the month list: older is up/left, newer is down/right. */
export function rangeMove(i, key, n) {
  const to = { ArrowUp: i - 1, ArrowLeft: i - 1, ArrowDown: i + 1, ArrowRight: i + 1, Home: 0, End: n - 1 }[key];
  return to == null || to < 0 || to >= n ? null : to;
}

/**
 * rangeChart({ footers, fmt, labelFor, shortLabelFor, onSelect }) → <figure class="range">
 * `labelFor` names a month in full (tooltips), `shortLabelFor` beside its ridge.
 * `height` (px, default 140) is the height of the plot itself; the figure adds a day axis
 * and one caption line below it.
 */
export function rangeChart(options) {
  const { footers, fmt = String, labelFor = m => m, shortLabelFor = labelFor, onSelect, height = 140 } = options;
  const W = 720;
  const geo = ridgePaths(footers, { width: W, height });
  const n = geo.ridges.length;
  const byKey = new Map((footers ?? []).map(f => [f.month, f]));

  const figure = htmlEl('figure', n > 12 ? 'range has-years' : 'range');
  const caption = htmlEl('p', 'range-caption', rangeCaption(n));
  if (!n) {
    figure.append(htmlEl('p', 'range-empty', 'No months to draw yet.'), caption);
    return figure;
  }

  const idle = 'One ridge per month, oldest at the back · height: spend that day, √ scale';
  const readout = htmlEl('p', 'range-readout', idle);

  // SVG: decoration for assistive tech (the buttons carry the meaning), stretched to the
  // plot box; strokes keep their width because of vector-effect in the stylesheet.
  const svg = svgEl('svg', {
    viewBox: `0 0 ${W} ${height}`, preserveAspectRatio: 'none', class: 'range-svg',
    'aria-hidden': 'true', focusable: 'false',
  });

  const months = htmlEl('ol', 'range-months');
  const step = labelStep(geo.pitch);
  const groups = [], buttons = [];

  const setActive = i => {
    groups.forEach((g, k) => g.classList.toggle('is-active', k === i));
    buttons.forEach((b, k) => {
      b.classList.toggle('is-active', k === i);
      b.parentNode?.classList.toggle('is-active', k === i);   // the list item is what stacks (styles/v2.css)
    });
    figure.classList.toggle('has-active', i != null);
    readout.textContent = i == null ? idle : groups[i].dataset.tip;
    readout.classList.toggle('is-facts', i != null);
  };
  // The second argument is the month's label: the control that takes the focus back afterwards.
  const select = i => { if (typeof onSelect === 'function') onSelect(geo.ridges[i].month, buttons[i]); };

  geo.ridges.forEach((ridge, i) => {
    const facts = ridgeFacts(byKey.get(ridge.month), { fmt, labelFor });
    // --t (0 back … 1 front) and --haze drive the stroke opacity and the fill in the stylesheet.
    const depthStyle = `--t:${ridge.depth.toFixed(3)};--haze:${Math.round(10 + 62 * ridge.depth)}%`;
    const attrs = { class: 'range-ridge', 'data-month': ridge.month, 'data-tip': facts.text, style: depthStyle };
    const g = svgEl('g', attrs, [
      svgEl('path', { d: ridge.mask, class: 'range-mask' }),
      svgEl('path', { d: ridge.mask, class: 'range-fill' }),
      svgEl('path', { d: ridge.line, class: 'range-line' }),
    ]);
    g.addEventListener('pointerenter', () => setActive(i));
    g.addEventListener('pointerleave', () => setActive(null));
    g.addEventListener('click', () => select(i));
    svg.append(g);                                 // append order = paint order = back to front
    groups.push(g);

    const li = htmlEl('li', 'range-month');
    li.style.top = `${(ridge.baseline / height) * 100}%`;
    const b = htmlEl('button', 'range-label', rangeLabel(ridge.month, { shortLabelFor, count: n }));
    b.type = 'button';
    // One tab stop for the whole list (the newest month, at the front); arrow keys move it.
    b.tabIndex = i === n - 1 ? 0 : -1;
    if ((n - 1 - i) % step !== 0) b.classList.add('is-quiet');   // still focusable, shown on hover/focus
    else li.classList.add('is-printed');
    b.dataset.month = ridge.month;
    b.dataset.tip = facts.text;
    b.setAttribute('aria-label', `${facts.text}. Show this month's rows.`);
    b.addEventListener('focus', () => setActive(i));
    b.addEventListener('blur', () => setActive(null));
    b.addEventListener('pointerenter', () => setActive(i));
    b.addEventListener('pointerleave', () => { if (document.activeElement !== b) setActive(null); });
    b.addEventListener('click', () => select(i));
    b.addEventListener('keydown', e => {
      const to = rangeMove(i, e.key, n);           // Enter and Space stay the button's own click
      if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') e.preventDefault();
      if (to == null || to === i) return;
      b.tabIndex = -1;
      buttons[to].tabIndex = 0;
      buttons[to].focus();
    });
    li.append(b);
    months.append(li);
    buttons.push(b);
  });

  const plot = htmlEl('div', 'range-plot');
  plot.style.height = `${height}px`;
  plot.append(svg);
  months.style.height = `${height}px`;

  const axis = htmlEl('div', 'range-axis');
  axis.setAttribute('aria-hidden', 'true');
  for (const d of [1, 8, 15, 22, 29]) {
    const tick = htmlEl('span', 'range-tick', String(d));
    tick.style.left = `${((d - 0.5) / DAYS) * 100}%`;
    axis.append(tick);
  }

  const stage = htmlEl('div', 'range-stage');
  stage.append(months, plot, htmlEl('span', 'range-axis-name', 'day'), axis);
  const foot = htmlEl('figcaption', 'range-foot');
  foot.append(readout, caption);
  figure.append(stage, foot);
  return figure;
}
