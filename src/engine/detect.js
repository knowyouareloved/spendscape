// Detection kernels: recurring charges, anomalies and the insight sentences, computed
// straight off a batch's columns (day, cents, and merchant / category / description codes).
//
// Each kernel returns what the v1 function of the same name in src/analyze.js returns for
// toRows(batch): same entries, same order, same rounded numbers, same strings. v1 is the
// oracle, so where its answer depends on float arithmetic (mean, stdev, the CV and score
// thresholds) the kernels compute on the same values (cents / 100) in the same order;
// only the grouping changes. Rows are grouped by merchant or category *code* with a
// counting sort into typed arrays, and objects are built only for the few entries returned.
import { CATEGORY_NAMES } from '../categorize.js';
import { fmtMoney, titleCase, monthName, mean } from '../analyze.js';
import { isoDay, civilFromDay, daysInMonth } from './calendar.js';
import { v1ObjectOrder } from './kernels.js';

// Same table as v1.
const CADENCES = [
  { name: 'weekly', days: 7, tolerance: 2, perYear: 52 },
  { name: 'monthly', days: 30.4, tolerance: 5, perYear: 12 },
  { name: 'quarterly', days: 91, tolerance: 10, perYear: 4 },
  { name: 'yearly', days: 365, tolerance: 15, perYear: 1 },
];

/**
 * Group the expense rows (cents < 0) by a code column, CSR style: the rows of key k are
 * rows[off[k] .. off[k + 1]), in ascending row order because the counting sort is stable.
 * `order` lists the keys that have expenses, in order of first appearance.
 */
function groupExpenses(key, cents, n, nKeys) {
  const off = new Uint32Array(nKeys + 1);
  const order = [];
  for (let i = 0; i < n; i++) {
    if (cents[i] < 0 && off[key[i] + 1]++ === 0) order.push(key[i]);
  }
  let longest = 0;
  for (let k = 0; k < nKeys; k++) {
    if (off[k + 1] > longest) longest = off[k + 1];
    off[k + 1] += off[k];
  }
  const rows = new Uint32Array(off[nKeys]);
  const cursor = off.slice(0, nKeys);
  for (let i = 0; i < n; i++) if (cents[i] < 0) rows[cursor[key[i]]++] = i;
  return { off, rows, order, longest };
}

const medianSorted = (s, len) => {
  const mid = len >> 1;
  return len % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/**
 * Recurring charges: same merchant, regular interval, stable amount. Same output as v1's
 * detectRecurring(toRows(batch), opts); each entry also carries `ids`, the row indices of
 * the charges behind it (ascending).
 */
export function kDetectRecurring(batch, { minOccurrences = 3, maxAmountCv = 0.2 } = {}) {
  const { n, day, cents, merchant, cat, merchants } = batch;
  const g = groupExpenses(merchant, cents, n, merchants.length);
  const scratch = new Int32Array(g.longest);   // one merchant's days, then its gaps
  const results = [];

  for (const m of v1ObjectOrder(g.order, code => merchants[code])) {
    const lo = g.off[m], hi = g.off[m + 1], len = hi - lo;
    if (len < minOccurrences) continue;

    // The ledger is day-sorted, so a merchant's days normally arrive in order already.
    let sorted = true;
    for (let j = 0; j < len; j++) {
      scratch[j] = day[g.rows[lo + j]];
      if (j && scratch[j] < scratch[j - 1]) sorted = false;
    }
    if (!sorted) scratch.subarray(0, len).sort();

    // Gaps between consecutive charges; same-day repeats (gap 0) do not count.
    let nGaps = 0;
    for (let j = 1, prev = scratch[0]; j < len; j++) {
      const d = scratch[j];
      if (d - prev > 0) scratch[nGaps++] = d - prev;
      prev = d;
    }
    if (nGaps < minOccurrences - 1) continue;
    const gaps = scratch.subarray(0, nGaps).sort();

    const typicalGap = nGaps ? medianSorted(gaps, nGaps) : 0;
    const cadence = CADENCES.find(c => Math.abs(typicalGap - c.days) <= c.tolerance);
    if (!cadence) continue;

    // Mean and sample stdev of the amounts in currency units, summed in row order like v1,
    // so the coefficient of variation lands on the same side of maxAmountCv.
    let sum = 0;
    for (let j = lo; j < hi; j++) sum += -cents[g.rows[j]] / 100;
    const avg = sum / len;
    let squares = 0;
    for (let j = lo; j < hi; j++) squares += (-cents[g.rows[j]] / 100 - avg) ** 2;
    const sd = len < 2 ? 0 : Math.sqrt(squares / (len - 1));
    const cv = avg ? sd / avg : 1;
    if (cv > maxAmountCv) continue;

    let onTime = 0;
    for (let j = 0; j < nGaps; j++) if (Math.abs(gaps[j] - cadence.days) <= cadence.tolerance) onTime++;
    const onSchedule = onTime / nGaps;
    if (onSchedule < 0.6) continue;

    const first = g.rows[lo], last = g.rows[hi - 1];
    const lastDay = day[last];
    const current = -cents[last] / 100, initial = -cents[first] / 100;
    results.push({
      merchant: merchants[m],
      category: CATEGORY_NAMES[cat[last]],
      cadence: cadence.name,
      amount: current,
      annualCost: Math.round(current * cadence.perYear * 100) / 100,
      occurrences: len,
      lastDate: isoDay(lastDay),
      nextDate: isoDay(lastDay + Math.round(cadence.days)),
      // A charge that stopped appearing is probably cancelled already.
      active: day[n - 1] - lastDay <= cadence.days + cadence.tolerance * 2,
      confidence: Math.round(Math.min(1, onSchedule * (1 - cv) * Math.min(1, len / 6)) * 100) / 100,
      // Price now vs. when we first saw it (catches quiet subscription price rises).
      priceChange: Math.abs(current - initial) > 0.01 ? Math.round((current - initial) * 100) / 100 : 0,
      ids: Array.from(g.rows.subarray(lo, hi)),
    });
  }
  return results.sort((a, b) => b.annualCost - a.annualCost);
}

/**
 * Median and MAD of each group's amounts (currency units), for groups with at least
 * minSamples expenses. med[k] is NaN where a group has no baseline.
 */
function baselines(g, cents, minSamples) {
  const nKeys = g.off.length - 1;
  const med = new Float64Array(nKeys).fill(NaN), mad = new Float64Array(nKeys);
  const amounts = new Float64Array(g.longest), deviations = new Float64Array(g.longest);
  for (let k = 0; k < nKeys; k++) {
    const lo = g.off[k], len = g.off[k + 1] - lo;
    if (!len || !(len >= minSamples)) continue;
    let sum = 0;   // in row order: v1's mean() adds the amounts as they come
    for (let j = 0; j < len; j++) {
      amounts[j] = -cents[g.rows[lo + j]] / 100;
      sum += amounts[j];
    }
    const sorted = amounts.subarray(0, len).sort();
    const m = medianSorted(sorted, len);
    const dev = deviations.subarray(0, len);
    for (let j = 0; j < len; j++) dev[j] = Math.abs(sorted[j] - m);
    dev.sort();
    med[k] = m;
    // MAD is 0 when most charges are identical (rent); fall back like v1 does.
    mad[k] = medianSorted(dev, len) || (sum / len) * 0.1 || 1;
  }
  return { med, mad };
}

/**
 * Unusually large expenses by robust z-score (median / MAD), against the merchant's own
 * history when it has enough of it, otherwise the category's. Same output as v1's
 * detectAnomalies(toRows(batch), opts); each entry also carries the lineage rows() gives:
 * `id` (its row index) and the `file` and `line` the row was loaded from.
 */
export function kDetectAnomalies(batch, { threshold = 3.5, minSamples = 5, minAmount = 20, minMultiple = 2.5 } = {}) {
  const { n, day, cents, desc, dict, merchant, cat, merchants, src, line, fileNames } = batch;
  const byMerchant = baselines(groupExpenses(merchant, cents, n, merchants.length), cents, minSamples);
  const byCat = baselines(groupExpenses(cat, cents, n, 256), cents, minSamples);

  const out = [];
  for (let i = 0; i < n; i++) {
    if (!(cents[i] < 0)) continue;
    let med = byMerchant.med[merchant[i]], mad = byMerchant.mad[merchant[i]];
    if (Number.isNaN(med)) {   // this merchant has no baseline of its own
      med = byCat.med[cat[i]];
      mad = byCat.mad[cat[i]];
      if (Number.isNaN(med)) continue;
    }
    const amt = -cents[i] / 100;
    const score = (0.6745 * (amt - med)) / mad;
    const multiple = amt / med;
    if (score > threshold && amt >= minAmount && multiple >= minMultiple) {
      out.push({
        date: isoDay(day[i]),
        description: dict[desc[i]],
        amount: cents[i] / 100,
        merchant: merchants[merchant[i]],
        category: CATEGORY_NAMES[cat[i]],
        id: i,
        file: fileNames[src[i]] ?? '',
        line: line[i],
        score: Math.round(score * 10) / 10,
        typical: Math.round(med * 100) / 100,
        multiple: Math.round(multiple * 10) / 10,
      });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

/**
 * The three totals v1's buildInsights takes from its rows, in one pass over the columns.
 * They are float sums of cents / 100 in row order on purpose: the insights compare a
 * savings rate with 0 and 0.2 and round percentages with toFixed(0), and an exact-cents
 * total can sit on the other side of those lines from v1's sum by one ulp.
 */
function insightTotals({ n, day, cents }) {
  let income = 0, spent = 0, weekend = 0;   // spent and weekend stay negative, as in v1's reduce
  for (let i = 0; i < n; i++) {
    const amount = cents[i] / 100;
    if (amount > 0) income += amount;
    else if (amount < 0) {
      spent += amount;
      const dow = (((day[i] + 4) % 7) + 7) % 7;   // 1970-01-01 was a Thursday
      if (dow === 0 || dow === 6) weekend += amount;
    }
  }
  return { income, expenses: -spent, weekend };
}

/**
 * Plain-language observations for the insights panel. Same strings and tones as v1's
 * buildInsights(toRows(batch), { recurring, anomalies, monthly }) for the same inputs.
 * `summary` is part of the contract's signature but is not read: kSummarize is exact to
 * the cent rather than bit-equal to v1's float sums (see insightTotals).
 * Money is formatted in options.currency; without it, in the currency last given to
 * setCurrency() of src/analyze.js, which is one setting for the whole realm.
 */
export function kBuildInsights(batch, { recurring, anomalies, monthly }, { currency } = {}) {
  const insights = [];
  const money = currency ? amount => fmtMoney(amount, { currency }) : fmtMoney;
  const { income, expenses, weekend } = insightTotals(batch);
  const savingsRate = income > 0 ? (income - expenses) / income : 0;

  if (income > 0) {
    insights.push({
      tone: savingsRate >= 0.2 ? 'good' : savingsRate >= 0 ? 'neutral' : 'bad',
      text: `You kept ${(savingsRate * 100).toFixed(0)}% of your income${
        savingsRate >= 0.2 ? ' (above the common 20% guideline)'
          : savingsRate < 0 ? ' (spending exceeded income)' : ''}.`,
    });
  }

  const active = recurring.filter(r => r.active);
  if (active.length) {
    const yearly = active.reduce((a, r) => a + r.annualCost, 0);
    const text = `${active.length} active recurring charges add up to ${money(yearly)} per year.`;
    insights.push({ tone: 'neutral', text });
  }
  const raised = active.filter(r => r.priceChange > 0);
  for (const r of raised.slice(0, 2)) {
    const text = `${titleCase(r.merchant)} has gone up by ${money(r.priceChange)} since your first charge.`;
    insights.push({ tone: 'bad', text });
  }

  // Month-over-month category movers (last full month vs. average of earlier months).
  const { months, series } = monthly;
  if (months.length >= 3) {
    const lastIdx = months.length - 1;
    let biggest = null;
    for (const [category, values] of Object.entries(series)) {
      // Only compare categories you spend on most months, not one-off payments.
      if (values.filter(v => v > 0).length < months.length * 0.6) continue;
      const prior = mean(values.slice(0, lastIdx));
      const delta = values[lastIdx] - prior;
      if (prior > 30 && (!biggest || Math.abs(delta) > Math.abs(biggest.delta))) {
        biggest = { category, delta, prior };
      }
    }
    if (biggest && Math.abs(biggest.delta) / biggest.prior > 0.25) {
      const up = biggest.delta > 0;
      const percent = Math.abs((biggest.delta / biggest.prior) * 100).toFixed(0);
      insights.push({
        tone: up ? 'bad' : 'good',
        text: `${biggest.category} ${up ? 'rose' : 'fell'} ${percent}% in ${monthName(months[lastIdx])} `
          + 'versus your average.',
      });
    }
  }

  if (anomalies.length) {
    const a = anomalies[0];
    const text = `Unusual: ${money(-a.amount)} at ${titleCase(a.merchant)} on ${a.date}, `
      + `about ${a.multiple}× the usual amount.`;
    insights.push({ tone: 'bad', text });
  }

  const weekendShare = -weekend / (expenses || 1);
  if (weekendShare > 0.4) {
    const weekendPercent = (weekendShare * 100).toFixed(0);
    insights.push({ tone: 'neutral', text: `${weekendPercent}% of your spending happens on weekends.` });
  }

  return insights;
}

/**
 * `monthly` without a trailing partial month, for the month-over-month insight.
 * An export that stops on the 7th would otherwise be compared with full months and report
 * "Housing fell 100%" because rent has not been charged yet. The last month counts as
 * complete when the ledger's last row falls in that month's final three days.
 * (v1 has no such guard; kBuildInsights still equals v1 for whatever `monthly` it is given.)
 */
export function completeMonths(batch, monthly) {
  const { months, series } = monthly;
  if (!batch.n || !months.length) return monthly;
  const [year, month, day] = civilFromDay(batch.day[batch.n - 1]);
  if (day >= daysInMonth(year, month) - 2) return monthly;
  return {
    months: months.slice(0, -1),
    series: Object.fromEntries(Object.entries(series).map(([category, values]) => [category, values.slice(0, -1)])),
  };
}
