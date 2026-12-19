// The sign rule: how the amount cells of one file are signed, and which way each row goes.
//
// A row read from debit and credit cells has its direction already (file-scan.js). A row read
// from an amount cell has only what is written, and three kinds of export write it three ways:
//   WRITTEN  as written: a minus is money out
//   TYPE     the amounts are unsigned and a column that says debit or credit gives the sign
//   CARD     a card statement: an amount without a minus sign is a charge, so money out
// signEvidence() says which of the three a file's own rows prove, if any; wayOf() applies a
// rule to one row. Like the date order and the decimal mark, the rule is one of the questions
// a file may leave open and borrow from a file with the same header row (engine.js).
import { CHARGE, PAID_BACK, PAYMENT_TO_CARD, isPaymentToCard } from './columns.js';
import { NEGATIVE, PRESENT, SAYS_CREDIT, SAYS_DEBIT } from './amount-cell.js';
import { FROM_DEBIT_CREDIT } from './file-scan.js';

export const WRITTEN = 'written', TYPE = 'type', CARD = 'card';
// Which way one row goes under a sign rule (wayOf): out or in whatever its sign, as written,
// the opposite of what is written, or refused for one of two reasons.
export const OUT = -1, IN = 1, AS_WRITTEN = 0, NEGATED = 2, NO_WORD = 3, TWO_SIGNS = 4;

/**
 * What this file's own rows prove about its sign rule: WRITTEN, TYPE, CARD, or null when
 * they prove nothing. Also notes the readings that are a choice, in columnNote, and works
 * out what the file may borrow or assume when its rows prove nothing.
 *
 * Rows read from debit and credit cells have their direction already. A debit cell is money
 * out however it is signed ("4.50" and "-4.50" are both seen in real exports); only a debit
 * cell that says CR is refused. A credit cell is read as written: positive is money in, and
 * a minus in it is money out, whether it is a reversed credit or a signed amount column
 * under a header like "Paid In". Neither rule depends on the other rows.
 *
 * Rows read from the amount cell. What can show how they are signed, strongest first:
 *   1. A row that a column calls a debit (DEBIT, DR, a tick under "Debit") or a charge
 *      (Purchase, Sale) and whose amount has a minus: amounts are signed, WRITTEN.
 *   2. A charge without a minus: CARD.
 *   3. A debit without a minus: TYPE. Then DEBIT rows are money out, CREDIT rows money in,
 *      and a row whose type cell says neither, or whose amount has a sign of its own, is
 *      quarantined (wayOf). A debit is money out under every rule, so a file that writes
 *      its debits both with and without a minus (case 1) still loads them all as money out.
 *   4. A payment received by a card ("PAYMENT - THANK YOU", a "Payments and Credits"
 *      category) with a minus, in a file whose other amounts look like a card's: those
 *      without a minus (the charges) are at least as many as those with a minus that no
 *      word of the row explains: CARD. The second half matters: people write "pago cena,
 *      gracias" on a transfer, and that one line in a current account, where most amounts
 *      have a minus, must not turn the account upside down. Without a minus, next to other
 *      amounts whose minus no word of their row explains: WRITTEN.
 *   5. Credits marked CR, no debit marked DR, and no other amount with a sign: CARD.
 *   6. The headers of a card export that is known to write its charges unsigned: CARD.
 * Each is a fact about rows that are there, never about rows that are missing, so a slice
 * of an export cannot prove the opposite of what the whole export proves.
 *
 * A file that proves nothing may still look like a card statement: every amount unsigned
 * and a few of the rows payments received. That is a likelihood, not a proof: the file is
 * read as one (cardAssumedWhy), says so, lends nothing and yields to any file that proves
 * otherwise. And CARD is borrowed only by a file that could be a card statement
 * (cardCandidate): at most half of its amounts have a minus that no word of the row
 * explains as a payment, a refund or a credit. A current account, where most rows are
 * money out, is therefore not turned upside down by a card export that happens to share
 * its header row.
 */
export function signEvidence(scan) {
  const count = scan.count, map = scan.map, headers = scan.headers;
  scan.paymentDescriptions = Uint8Array.from(scan.descList, description => (isPaymentToCard(description) ? 1 : 0));
  let debitsUnsigned = 0, debitsSigned = 0, creditsSigned = 0;
  // among the rows read from the amount cell
  let withMinus = 0, withoutMinus = 0;
  let debitWordSigned = 0, debitWordUnsigned = 0, chargeSigned = 0, chargeUnsigned = 0;
  let paymentsSigned = 0, paymentsUnsigned = 0, othersUnsigned = 0, unexplainedMinus = 0;
  let markedCredit = 0, markedDebit = 0, plainSigned = 0, plainUnsigned = 0;
  let debitWordCode = -1, chargeCode = -1;
  for (let i = 0; i < count; i++) {
    const meta = scan.amountMeta[i];
    if (scan.rowFlags[i] & FROM_DEBIT_CREDIT) {
      const creditIsMinus = (scan.creditMeta[i] & NEGATIVE) !== 0;
      if (meta & PRESENT) { if (meta & NEGATIVE) debitsSigned++; else debitsUnsigned++; }
      if (creditIsMinus) creditsSigned++;
      if (meta & PRESENT || creditIsMinus) scan.rowsOutFromDebitCredit++;
      continue;
    }
    const minus = (meta & NEGATIVE) !== 0;
    if (minus) withMinus++; else withoutMinus++;
    if (meta & SAYS_CREDIT) markedCredit++;
    else if (meta & SAYS_DEBIT) markedDebit++;
    else if (minus) plainSigned++; else plainUnsigned++;
    const code = scan.typeCode ? scan.typeCode[i] : -1;
    const sign = code === -1 ? 0 : scan.typeSigns[code], card = code === -1 ? 0 : scan.typeCards[code];
    if (sign === -1) {
      if (minus) debitWordSigned++; else debitWordUnsigned++;
      debitWordCode = code;
    } else if (sign === 0 && card === CHARGE) {
      if (minus) chargeSigned++; else chargeUnsigned++;
      chargeCode = code;
    }
    if (card === PAYMENT_TO_CARD || scan.paymentDescriptions[scan.descCode[i]] === 1) {
      if (minus) paymentsSigned++; else paymentsUnsigned++;
    } else if (!minus) {
      othersUnsigned++;
    } else if (sign !== 1 && card !== PAID_BACK) {
      unexplainedMinus++;
    }
  }
  if (debitsSigned > 0 && debitsUnsigned > 0) {
    scan.addNote(`"${headers[map.debit]}" holds amounts with and without a minus sign; `
      + 'all were read as money out');
  }
  if (creditsSigned > 0) {
    // A credit column on its own that holds minus signs is a signed amount column.
    if (map.debit === -1 && map.amount === -1) scan.creditIsSigned = true;
    else scan.addNote(`"${headers[map.credit]}" holds amounts with a minus sign; they were read as money out`);
  }
  if (debitWordUnsigned > 0 && debitWordSigned > 0) {
    scan.addNote(`"${headers[scan.typeColumns[debitWordCode]]}" says debit on rows with and without a minus sign; `
      + 'all were read as money out');
  }
  scan.cardCandidate = scan.rowsFromAmount > 0 && unexplainedMinus * 2 <= scan.rowsFromAmount;

  if (debitWordSigned > 0 || chargeSigned > 0) return WRITTEN;
  if (chargeUnsigned > 0) {
    scan.cardWhy = `"${headers[scan.typeColumns[chargeCode]]}" says "${scan.typeTexts[chargeCode]}" `
      + 'on amounts without a minus sign';
    return CARD;
  }
  if (debitWordUnsigned > 0) return TYPE;
  if (paymentsSigned > 0 && paymentsUnsigned === 0 && unexplainedMinus <= othersUnsigned) {
    scan.cardWhy = 'payments to the card are written with a minus sign';
    return CARD;
  }
  // A minus on a row that a column calls a credit or a refund proves nothing here: a typed
  // export quarantines that row, and a slice of it must not load it by calling itself signed.
  if (paymentsUnsigned > 0 && paymentsSigned === 0 && unexplainedMinus > 0) return WRITTEN;
  if (markedCredit > 0 && markedDebit === 0 && plainUnsigned > 0 && plainSigned === 0) {
    scan.cardWhy = 'credits are marked CR and no other amount has a sign';
    return CARD;
  }
  if (map.card && scan.rowsFromAmount > 0) {
    scan.cardWhy = `the headers are those of ${/^[AEIOU]/.test(map.card) ? 'an' : 'a'} ${map.card} export`;
    return CARD;
  }
  if (withMinus === 0 && paymentsUnsigned > 0 && paymentsUnsigned * 2 < withoutMinus) {
    scan.cardAssumedWhy = `no amount has a minus sign and ${paymentsUnsigned} of the ${withoutMinus} rows `
      + `${paymentsUnsigned === 1 ? 'is a payment' : 'are payments'} to the card`;
  }
  return null;
}

/**
 * Which way candidate row i goes under a sign rule, for a row read from the amount cell:
 * OUT or IN whatever its own sign, AS_WRITTEN, NEGATED, or refused (NO_WORD, TWO_SIGNS).
 * A column that calls the row a debit makes it money out under every rule.
 */
export function wayOf(scan, i, signRule) {
  const meta = scan.amountMeta[i];
  const code = scan.typeCode ? scan.typeCode[i] : -1;
  const sign = code === -1 ? 0 : scan.typeSigns[code];
  if (signRule === WRITTEN) return sign === -1 ? OUT : AS_WRITTEN;
  if (signRule === TYPE) {
    if (sign === 0) return NO_WORD;
    return meta & NEGATIVE ? TWO_SIGNS : sign;
  }
  // A card statement. What the row says in letters or words comes first: CR or DR in the
  // cell, debit or credit in a column, purchase or payment, a payment by its description.
  // Every other amount is a charge when it has no minus and a credit when it has one.
  if (meta & SAYS_CREDIT) return IN;
  if (meta & SAYS_DEBIT) return OUT;
  if (sign !== 0) return sign;
  const card = code === -1 ? 0 : scan.typeCards[code];
  if (card === CHARGE) return OUT;
  if (card !== 0 || scan.paymentDescriptions[scan.descCode[i]] === 1) return IN;
  return NEGATED;
}

/** How many candidate rows are money out under a sign rule (counted once per rule). */
export function rowsOutUnder(scan, signRule) {
  let rowsOut = scan.rowsOut[signRule];
  if (rowsOut !== undefined) return rowsOut;
  rowsOut = scan.rowsOutFromDebitCredit;
  for (let i = 0; i < scan.count; i++) {
    if (scan.rowFlags[i] & FROM_DEBIT_CREDIT) continue;
    const way = wayOf(scan, i, signRule);
    const minus = (scan.amountMeta[i] & NEGATIVE) !== 0;
    if (way === OUT || (way === AS_WRITTEN && minus) || (way === NEGATED && !minus)) rowsOut++;
  }
  return scan.rowsOut[signRule] = rowsOut;
}
