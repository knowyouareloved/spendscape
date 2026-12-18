// Resolve: a scanned file + one reading of its open questions → a FileResult.
//
// readingOf() settles how the file is read: its own evidence first, then the hint of another
// file, then the default, with a note in words for whatever was borrowed or assumed.
// resolveScan() then turns every candidate row into a day number and integer cents under
// that reading, or quarantines it. Neither touches the file's text, so the engine can ask
// again with other hints when a later import settles a question (engine.js).
import { dayOfShape, NO_DAY, ORDER_WORDS } from './date-cell.js';
import { centsOfShape, MAX_CENTS, TOO_LARGE, LAST_IS_DOT, LAST_IS_COMMA, SAYS_CREDIT } from './amount-cell.js';
import { FROM_DEBIT_CREDIT } from './file-scan.js';
import { shortYearSpan } from './format-evidence.js';
import {
  wayOf, rowsOutUnder, WRITTEN, TYPE, CARD, OUT, IN, NEGATED, NO_WORD, TWO_SIGNS,
} from './sign-rule.js';
import { detach } from './text.js';

// A file with at least this many rows and not one of them money out gets a note.
const ROWS_BEFORE_NO_SPEND_NOTE = 5;
// "Few rows are money out" is worth a note from this many rows on, when at most one row in
// this many is money out: a card statement read as written looks like that.
const ROWS_BEFORE_FEW_SPEND_NOTE = 10;

/**
 * How this file is read under `hints`: { dateOrder, shortYearFirst, decimal, signRule,
 * notes }. dateOrder is 'ymd', 'dmy' or 'mdy'; shortYearFirst says that 'ymd' also covers
 * dates with a two-digit year ("26/01/05"). The file's own evidence comes first, then the
 * hint, then the default; `notes` says in words what was borrowed or assumed. Cheap (no
 * row is touched), so a caller can ask whether new hints would change anything before
 * paying for resolve().
 */
export function readingOf(scan, hints) {
  const { evidence, defaults, needs, why } = scan;
  const notes = [];
  const disagree = ', and the other imported files disagree with each other';

  let yearPlace = evidence.yearPlace ?? defaults.yearPlace;
  if (needs.yearPlace) {
    const hinted = hints?.yearPlace === 'first' || hints?.yearPlace === 'last';
    if (hinted) yearPlace = hints.yearPlace;
    const words = yearPlace === 'first' ? 'year-month-day' : 'with the year last';
    if (hinted) {
      notes.push(`two-digit dates read ${words} as in ${hints.yearPlaceFrom || 'another file'}: ${why.yearPlace}`);
    } else if (yearPlace === 'first' || !scan.yearPlaceIsPlain || hints?.yearPlaceConflict) {
      notes.push(`two-digit dates assumed ${words}: ${why.yearPlace}`
        + `${hints?.yearPlaceConflict ? ', and the other files with these headers disagree with each other' : ''}`);
    }
  }
  const shortYearFirst = yearPlace === 'first';

  let dateOrder = shortYearFirst ? 'ymd' : scan.ownDateOrder ?? defaults.dateOrder;
  if (needs.dateOrder && !shortYearFirst) {
    const hinted = hints?.dateOrder === 'dmy' || hints?.dateOrder === 'mdy';
    if (hinted) dateOrder = hints.dateOrder;
    const words = ORDER_WORDS[dateOrder];
    notes.push(hinted
      ? `date order ${words} taken from ${hints.dateOrderFrom || 'another file'}: ${why.dateOrder}`
      : `date order assumed ${words}: ${why.dateOrder}${hints?.dateOrderConflict ? disagree : ''}`);
  }
  const span = shortYearSpan(scan, shortYearFirst);
  if (span) notes.push(`the two-digit years of this file run from ${span[0]} to ${span[1]}: check the date order`);

  let decimal = evidence.decimal ?? defaults.decimal;
  if (needs.decimal) {
    const hinted = hints?.decimal === '.' || hints?.decimal === ',';
    if (hinted) decimal = hints.decimal;
    const example = decimal === '.' ? '"1,234" read as 1234' : '"1.234" read as 1234';
    notes.push(hinted
      ? `decimal mark "${decimal}" taken from ${hints.decimalFrom || 'another file'} (${example}): ${why.decimal}`
      : `decimal mark assumed "${decimal}" (${example}): ${why.decimal}${hints?.decimalConflict ? disagree : ''}`);
  }

  let signRule = evidence.signRule ?? defaults.signRule;
  const asCard = 'read as a card statement: an amount without a minus sign is money out';
  if (needs.signRule) {
    // a hint counts only if this file can follow it: see signEvidence
    const hint = hints?.signRule;
    const hinted = hint === WRITTEN || (hint === TYPE && scan.signWordsName !== '')
      || (hint === CARD && scan.cardCandidate);
    const lender = hints?.signRuleFrom || 'another file';
    if (hinted) signRule = hint;
    if (hinted && hint === TYPE) {
      notes.push(`amounts take their sign from ${scan.signWordsName} as in ${lender}: no row of this file says debit`);
    } else if (hinted && hint === CARD) {
      notes.push(`${asCard}, as in ${lender}`);
    } else if (signRule === CARD) {
      notes.push(`assumed to be a card statement, so an amount without a minus sign was read as money out: `
        + `${scan.cardAssumedWhy}${hints?.signRuleConflict ? disagree : ''}`);
    } else if (!hinted && hints?.signRuleConflict) {
      notes.push('amounts read as written: the other files with these headers disagree on '
        + (scan.signWordsName !== '' ? `whether ${scan.signWordsName} gives the sign` : 'how amounts are signed'));
    }
  } else if (signRule === CARD) {
    notes.push(`${asCard} (${scan.cardWhy})`);
  }

  if (scan.columnNote) notes.push(scan.columnNote);
  // A card statement that could not be recognised as one loads its charges as income. The
  // file cannot say so itself, but it shows: no money out at all, or hardly any.
  if (signRule !== CARD && scan.count >= ROWS_BEFORE_NO_SPEND_NOTE) {
    const rowsOut = rowsOutUnder(scan, signRule);
    const ifCard = 'if it is a card statement that writes charges without a minus sign, '
        + 'they are counted as income here';
    if (rowsOut === 0) notes.push(`no row of this file was read as money out: ${ifCard}`);
    else if (signRule === WRITTEN && rowsOut * ROWS_BEFORE_FEW_SPEND_NOTE <= scan.count) {
      notes.push(`only ${rowsOut} of the ${scan.count} rows of this file ${rowsOut === 1 ? 'was' : 'were'} `
        + `read as money out: ${ifCard}`);
    }
  }
  return { dateOrder, shortYearFirst, decimal, signRule, notes };
}

/**
 * The FileResult under this file's own evidence, falling back to `hints` and then to the
 * defaults (see reading). Reads only the stored shapes, so it can be called again with
 * other hints. hints: { dateOrder: 'dmy'|'mdy', yearPlace: 'first'|'last',
 * decimal: '.'|',', signRule: 'written'|'type'|'card', and for the notes dateOrderFrom /
 * yearPlaceFrom / decimalFrom / signRuleFrom (who the hint came from) and dateOrderConflict /
 * yearPlaceConflict / decimalConflict / signRuleConflict (other files disagree) }.
 */
export function resolveScan(scan, hints) {
  const { dateOrder, shortYearFirst, decimal, signRule, notes } = readingOf(scan, hints);
  const decimalKind = decimal === '.' ? LAST_IS_DOT : LAST_IS_COMMA;
  const count = scan.count;
  const day = new Int32Array(count), cents = new Float64Array(count);
  const desc = new Uint32Array(count), line = new Uint32Array(count);
  // the file's dictionary holds only descriptions of accepted rows, in first-seen order
  const newCode = new Int32Array(scan.descList.length).fill(-1), dict = [];
  const rejected = [];
  let i = 0, n = 0;
  const reject = (reason, detail) => {
    rejected.push({ line: scan.rowLine[i], raw: detach(scan.rawLines[i]), reason, detail });
  };
  for (; i < count; i++) {
    const dayNumber = dayOfShape(scan.datePart1[i], scan.datePart2[i], scan.datePart3[i], scan.rowFlags[i],
      dateOrder, shortYearFirst, scan.pivotYear, reject);
    if (dayNumber === NO_DAY) continue;
    const amount = centsOf(scan, i, decimalKind, decimal, signRule, reject);
    if (Number.isNaN(amount)) continue;                     // rejected
    let code = newCode[scan.descCode[i]];
    if (code === -1) {
      code = newCode[scan.descCode[i]] = dict.length;
      dict.push(scan.descList[scan.descCode[i]]);
    }
    day[n] = dayNumber; cents[n] = amount; desc[n] = code; line[n] = scan.rowLine[i];
    n++;
  }
  let quarantined = scan.quarantined;
  if (rejected.length) quarantined = quarantined.concat(rejected).sort((a, b) => a.line - b.line);

  let layout = 'amount';
  if (signRule === TYPE) layout = 'amount-type';
  else if (scan.map.amount === -1 ? !scan.creditIsSigned : scan.rowsFromDebitCredit > scan.rowsFromAmount) {
    layout = 'debit-credit';
  }
  const fit = column => (n === count ? column : column.slice(0, n));
  return {
    name: scan.name,
    bytes: scan.size,
    rowsRead: n + quarantined.length,
    format: {
      delimiter: String.fromCharCode(scan.delimiter), dateOrder, decimal, layout,
      headers: scan.headers,
      dateOrderDecided: scan.evidence.dateOrder !== null,
      decimalDecided: scan.evidence.decimal !== null,
      notes,
    },
    n,
    day: fit(day),
    cents: fit(cents),
    desc: fit(desc),
    dict,
    line: fit(line),
    quarantined,
  };
}

/** Integer cents of candidate row i (negative = money out), or NaN after rejecting it. */
function centsOf(scan, i, decimalKind, decimal, signRule, reject) {
  const fromDebitCredit = (scan.rowFlags[i] & FROM_DEBIT_CREDIT) !== 0;
  const meta = scan.amountMeta[i];
  let amount = centsOfShape(scan.amountDigits[i], meta, decimalKind);
  const credit = fromDebitCredit ? centsOfShape(scan.creditDigits[i], scan.creditMeta[i], decimalKind) : 0;
  if (Number.isNaN(amount) || Number.isNaN(credit)) {
    reject('bad_amount', `the separators do not fit this file's number format (decimal mark "${decimal}")`);
    return NaN;
  }
  if (Math.abs(amount) > MAX_CENTS || Math.abs(credit) > MAX_CENTS) {
    reject('bad_amount', TOO_LARGE);
    return NaN;
  }
  if (fromDebitCredit) {
    // the debit cell is money out however it is signed, the credit cell is read as written
    // (see signEvidence)
    if (meta & SAYS_CREDIT) {
      reject('bad_amount', `the cell under "${scan.headers[scan.map.debit]}" says CR, against its own column`);
      return NaN;
    }
    amount = credit - Math.abs(amount);
  } else if (signRule !== WRITTEN || scan.typeCode) {
    const way = wayOf(scan, i, signRule);
    if (way === OUT) amount = -Math.abs(amount);
    else if (way === IN) amount = Math.abs(amount);
    else if (way === NEGATED) amount = -amount;
    else if (way === NO_WORD) {
      reject('bad_amount', `the amounts in this file take their sign from ${scan.signWordsName}, `
        + `and "${scan.typeTexts[scan.typeCode[i]]}" does not say money in or money out`);
      return NaN;
    } else if (way === TWO_SIGNS) {
      reject('bad_amount', `the amount has a minus sign although ${scan.signWordsName} already says `
        + 'which way the money went');
      return NaN;
    }
  }
  if (amount === 0) {                                       // a debit and a credit that cancel
    reject('zero_amount', '');
    return NaN;
  }
  return amount;
}
