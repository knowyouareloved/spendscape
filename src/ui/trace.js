// The trace sheet: click a number, see how it was computed and the rows behind it.
// One <dialog> is created on first use and reused; showModal() gives the focus trap and
// Esc for free. The rows arrive page by page through the fetchRows callback, so this
// module never holds more rows than it shows.

import { h } from './dom.js';
import { plural, descriptionText } from './helpers.js';

const PAGE = 50;
const cents = v => Math.round(v * 100);
const defaultCount = n => Number(n).toLocaleString();

/** `card-2026.csv:212`, the line a row was first read from. */
export const rowSource = row => `${row.file}:${row.line}`;

/**
 * The text lines under "Computed as", from one row-query result { total, sum, rowsScanned }.
 *   count    "5 rows"
 *   scanned  "scanned 94 of 1,198" (or "scanned 94 rows" when the table size is unknown)
 *   check    { kind: 'match' | 'mismatch' | 'note' | 'info', text }
 * The value is checked against the signed sum of every matching row, to the cent, ignoring
 * sign (spending is shown positive, its rows are negative). When the caller passes a
 * `note` the value is not a plain sum, and the note is shown instead of a tick.
 * `fmtMoney` must print cents: the check compares to the cent.
 */
export function traceSummary(result, value, { fmtMoney = String, fmtCount = defaultCount, note, totalRows } = {}) {
  const { total, sum, rowsScanned } = result;
  const count = `${fmtCount(total)} ${plural(total, 'row')}`;
  // "scanned 94 of 1,198", or "scanned 94 rows" when the caller did not say how big the table is.
  const scanned = totalRows > 0
    ? `scanned ${fmtCount(rowsScanned)} of ${fmtCount(totalRows)}`
    : `scanned ${fmtCount(rowsScanned)} ${plural(rowsScanned, 'row')}`;
  const sumText = fmtMoney(sum);
  const check = checkOf({ total, sum, sumText, value, note, fmtMoney, fmtCount });
  return { count, scanned, line: `${count} · ${scanned}`, sum, sumText, check };
}

/** Whether the rows reproduce the value, and the sentence that says so. */
function checkOf({ total, sum, sumText, value, note, fmtMoney, fmtCount }) {
  const rowsSumTo = `The ${plural(total, 'row')} below ${plural(total, 'sums', 'sum')} to ${sumText}.`;
  // Nothing matched and the value is zero: there is no sum to tick off. The sheet's own
  // "No rows match" line says the rest.
  if (!total && !note && cents(value) === 0) return { kind: 'info', text: '' };
  if (note) return { kind: 'note', text: `${note} ${rowsSumTo}` };
  if (Math.abs(cents(sum)) === Math.abs(cents(value))) {
    // Spending is shown as a positive number while its rows are negative: same figure, other sign.
    const flipped = cents(sum) !== cents(value) ? ' (money out, shown as a positive number)' : '';
    const subject = total === 1 ? 'This row is' : `These ${fmtCount(total)} rows sum to`;
    return { kind: 'match', text: `✓ ${subject} ${sumText}${flipped}, which reproduces the value above.` };
  }
  const text = `These ${fmtCount(total)} rows sum to ${sumText}, which does not reproduce ${fmtMoney(value)}.`;
  return { kind: 'mismatch', text };
}

/** "Show 50 more · 50 of 240 shown", or '' when everything is on screen. */
export function moreLabel(shown, total, page = PAGE, fmtCount = defaultCount) {
  if (shown >= total) return '';
  return `Show ${fmtCount(Math.min(page, total - shown))} more · ${fmtCount(shown)} of ${fmtCount(total)} shown`;
}

/**
 * The element that gets the focus back when the sheet closes: the control that opened it when
 * the caller names one that can take focus, otherwise whatever had the focus at that moment.
 * The two differ in Safari on macOS, which does not focus a button on a mouse click, and for a
 * click on a line whose button is inside it.
 */
export function focusReturnTarget(opener, active) {
  const usable = opener && typeof opener.focus === 'function' && opener.isConnected !== false;
  return (usable ? opener : active) ?? null;
}

// ---------- DOM ----------

let sheet = null;      // the one dialog and its parts
let token = 0;         // bumps on every open, so a slow page from an earlier trace is dropped
let trigger = null;    // element to hand focus back to

function build() {
  const dialog = h('dialog', 'trace-sheet');
  dialog.setAttribute('aria-labelledby', 'trace-title');
  const close = h('button', 'trace-close', '✕');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close trace');
  const title = h('h2', 'trace-title');
  title.id = 'trace-title';
  const parts = {
    dialog, close, title,
    value: h('p', 'trace-value'),
    code: h('pre', 'trace-code'),
    scan: h('p', 'trace-scan'),
    check: h('p', 'trace-check'),
    status: h('p', 'trace-status'),
    rows: h('ol', 'trace-rows'),
    more: h('button', 'btn ghost trace-more'),
    retry: h('button', 'btn ghost trace-retry', 'Try again'),
  };
  parts.status.setAttribute('role', 'status');
  parts.more.type = 'button';
  parts.retry.type = 'button';
  parts.rows.setAttribute('aria-label', 'Rows behind this number');
  // The panel fills the dialog, so a click that lands on the dialog itself is on the backdrop.
  const panel = h('div', 'trace-panel',
    h('header', 'trace-head', h('span', 'trace-eyebrow', 'Trace'), close),
    title, parts.value,
    h('h3', 'trace-h', 'Computed as'), parts.code,
    parts.scan, parts.check,
    h('h3', 'trace-h', 'Rows'), parts.rows, parts.status,
    h('div', 'trace-foot', parts.more, parts.retry));
  dialog.append(panel);
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    // The event arrives a few ms after close() returns. If the sheet was opened again in
    // that gap, this event belongs to the previous trace: leave the new one alone.
    if (dialog.open) return;
    token++;                                          // abandon anything still loading
    const back = trigger;
    trigger = null;
    if (back && back.isConnected && typeof back.focus === 'function') back.focus();
  });
  document.body.append(dialog);
  return parts;
}

function rowItem(row, fmtMoney) {
  const amount = h('span', `trace-amount${row.amount > 0 ? ' is-in' : ''}`, fmtMoney(row.amount));
  const meta = h('span', 'trace-meta', h('span', 'trace-date', row.date), ` · ${row.category}`);
  const src = h('span', 'trace-src', rowSource(row));
  // A very long description is clamped by the stylesheet; the title keeps all of it readable.
  const description = h('span', 'trace-desc', descriptionText(row.description));
  description.title = row.description;
  description.dir = 'auto';   // Arabic and Hebrew descriptions align and read right to left
  return h('li', 'trace-row', description, amount, meta, src);
}

/**
 * openTrace({ label, value, computedAs, query, note }, { fetchRows, fmtMoney, fmtCount, totalRows, pageSize, opener })
 *   value       the figure on screen, a number: checked against the rows' sum, printed with fmtMoney
 *   note        optional sentence for values that are not a plain sum of the rows
 *   fetchRows   (query, { offset, limit }) → Promise<{ total, sum, rowsScanned, rows }>
 *   totalRows   optional size of the whole table, for "scanned X of T"
 *   opener      optional element that gets the focus back when the sheet closes. Without it the
 *               focused element is used, which is not always what was clicked: Safari on macOS
 *               does not focus a button on a mouse click.
 */
export function openTrace(spec, options) {
  const { fetchRows, fmtMoney = String, fmtCount = defaultCount, totalRows, pageSize = PAGE, opener } = options;
  sheet ??= build();
  const { dialog, title, value, code, scan, check, status, rows, more, retry } = sheet;
  const my = ++token;
  if (!dialog.open) trigger = focusReturnTarget(opener, document.activeElement);

  title.textContent = spec.label;
  // With cents, so the headline is the same figure the check under it reproduces.
  value.textContent = fmtMoney(spec.value);
  code.textContent = spec.computedAs;
  scan.textContent = '';
  check.textContent = '';
  check.className = 'trace-check';
  rows.replaceChildren();
  more.hidden = true;
  retry.hidden = true;
  let shown = 0;

  const load = () => {
    status.textContent = shown ? 'Loading more rows…' : 'Loading rows…';
    status.className = 'trace-status';
    status.hidden = false;
    // Read before the button is disabled: a disabled button may not report itself as focused.
    const moreHadFocus = document.activeElement === more;
    more.disabled = true;
    retry.hidden = true;
    // Starting from a resolved promise turns a synchronous throw from fetchRows into a rejection too.
    const request = Promise.resolve().then(() => fetchRows(spec.query, { offset: shown, limit: pageSize }));
    request.then(result => {
      if (my !== token) return;
      const s = traceSummary(result, spec.value, { fmtMoney, fmtCount, note: spec.note, totalRows });
      scan.textContent = s.line;
      check.textContent = s.check.text;
      check.className = `trace-check is-${s.check.kind}`;
      const added = result.rows.map(r => rowItem(r, fmtMoney));
      rows.append(...added);
      shown += added.length;
      const { total } = result;
      const label = added.length ? moreLabel(shown, total, pageSize, fmtCount) : '';
      // The button is about to disappear from under the keyboard: without a new home the focus
      // falls back to the top of the sheet. The first row it just loaded is where reading goes on.
      const focusMoves = !label && moreHadFocus && added.length > 0;
      more.textContent = label;
      more.hidden = !label;
      more.disabled = false;
      if (focusMoves) {
        added[0].tabIndex = -1;
        added[0].focus();
      }
      status.hidden = total > 0;
      status.textContent = total > 0 ? '' : 'No rows match. Nothing in the ledger is behind this number.';
      status.className = 'trace-status is-empty';
    }).catch(err => {
      if (my !== token) return;
      status.textContent = `Could not load the rows: ${err?.message ?? err}`;
      status.className = 'trace-status is-error';
      status.hidden = false;
      more.hidden = true;
      retry.hidden = false;
    });
  };
  more.onclick = load;
  retry.onclick = load;

  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  sheet.close.focus({ preventScroll: true });
  load();
}

/** Close the sheet if it is open (focus goes back to whatever opened it). */
export function closeTrace() {
  if (sheet?.dialog.open) sheet.dialog.close();
}
