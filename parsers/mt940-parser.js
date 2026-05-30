// parsers/mt940-parser.js — SWIFT MT940 bank statement parser
// Parses MT940 (SWIFT standard) tagged fields into standardized transactions.
//
// Key tags:
//   :20:  Transaction reference
//   :25:  Account number
//   :28C: Statement number
//   :60F: Opening balance (C/D + date YYMMDD + currency + amount with comma)
//   :61:  Transaction line (date + C/D + amount + reference)
//   :86:  Transaction description (multi-line, may span several lines until next tag)
//   :62F: Closing balance

/**
 * Parse an MT940 buffer into standardized transactions.
 * @param {Buffer} buffer — raw file contents
 * @returns {Array<{date: string, amount: number, direction: string, description: string, reference: string}>}
 */
function parse(buffer) {
  const text = buffer.toString('utf-8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const transactions = [];

  // Split into individual statements (delimited by :20: tags)
  // Process all :61: + :86: pairs globally
  const lines = text.split('\n');

  let current61 = null; // parsed :61: data
  let current86Lines = []; // accumulated :86: description lines
  let in86Block = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Check if line starts a new tag
    const tagMatch = line.match(/^:(\d{2}[A-Z]?):/);

    if (tagMatch) {
      const tag = tagMatch[1];

      // If we were collecting :86: lines, flush the current transaction
      if (in86Block && tag !== '86') {
        flushTransaction(transactions, current61, current86Lines);
        current61 = null;
        current86Lines = [];
        in86Block = false;
      }

      if (tag === '61') {
        // If there's a previous :61: without :86:, flush it
        if (current61) {
          flushTransaction(transactions, current61, current86Lines);
          current86Lines = [];
        }
        current61 = parse61(line);
        in86Block = false;
      } else if (tag === '86') {
        in86Block = true;
        // The description starts after :86:
        const descStart = line.substring(4); // skip ":86:"
        current86Lines = [descStart.trim()];
      }
      // Other tags — just skip
    } else if (in86Block) {
      // Продължение на :86: блок
      current86Lines.push(line.trim());
    } else if (current61 && !in86Block) {
      // Продължение на :61: блок — ред, който не започва с таг и сме след :61:
      if (line.trim()) {
        current61.reference = (current61.reference || '') + ' ' + line.trim();
      }
    }
  }

  // Flush last transaction if any
  if (current61) {
    flushTransaction(transactions, current61, current86Lines);
  }

  return transactions;
}

/**
 * Parse a :61: transaction line.
 * Format: :61:YYMMDD[MMDD]CD[amount]N[ref]
 * Example: :61:2603150315D1234,56NTRF123456//REF
 *          :61:260315C500,00NTRFPAYMENT
 *
 * The format is (loosely):
 *   YYMMDD — value date (6 digits)
 *   [MMDD] — optional entry date (4 digits)
 *   C/D/RC/RD — credit/debit indicator (R = reversal)
 *   [letter] — optional currency letter for amount
 *   amount — with comma as decimal separator
 *   N + 3-char type code — transaction type (e.g., NTRF)
 *   reference — rest of line
 */
function parse61(line) {
  const content = line.substring(4); // skip ":61:"

  // Extract value date (first 6 digits: YYMMDD)
  const dateMatch = content.match(/^(\d{6})/);
  if (!dateMatch) return null;

  const rawDate = dateMatch[1];
  const year = 2000 + parseInt(rawDate.substring(0, 2), 10);
  const month = rawDate.substring(2, 4);
  const day = rawDate.substring(4, 6);
  const date = `${year}-${month}-${day}`;

  // After the date (and optional 4-digit entry date), find C/D indicator
  let rest = content.substring(6);

  // Skip optional entry date (4 digits)
  const entryDateMatch = rest.match(/^(\d{4})/);
  if (entryDateMatch) {
    rest = rest.substring(4);
  }

  // Parse direction: C, D, RC, RD
  let direction = 'debit';
  if (rest.startsWith('RC')) {
    direction = 'debit'; // reversal of credit = debit
    rest = rest.substring(2);
  } else if (rest.startsWith('RD')) {
    direction = 'credit'; // reversal of debit = credit
    rest = rest.substring(2);
  } else if (rest.startsWith('C')) {
    direction = 'credit';
    rest = rest.substring(1);
  } else if (rest.startsWith('D')) {
    direction = 'debit';
    rest = rest.substring(1);
  }

  // Optional single currency letter (e.g., 'D' for a third currency letter — rare)
  // Skip if a letter follows before the amount digits
  const currLetterMatch = rest.match(/^([A-Z])(?=\d)/);
  if (currLetterMatch) {
    rest = rest.substring(1);
  }

  // Parse amount (digits, possibly with comma as decimal separator)
  const amountMatch = rest.match(/^(\d+,?\d*)/);
  if (!amountMatch) return null;

  const amount = parseFloat(amountMatch[1].replace(',', '.'));
  rest = rest.substring(amountMatch[0].length);

  // Transaction type code: N + 3 chars (e.g., NTRF, NMSC)
  let reference = '';
  const typeMatch = rest.match(/^[A-Z]\w{3}/);
  if (typeMatch) {
    rest = rest.substring(typeMatch[0].length);
  }
  reference = rest.trim();

  return { date, amount, direction, reference };
}

/**
 * Flush a parsed :61: + :86: pair into the transactions array.
 */
function flushTransaction(transactions, parsed61, descriptionLines) {
  if (!parsed61) return;

  const description = descriptionLines.filter(Boolean).join(' ').trim();

  transactions.push({
    date: parsed61.date,
    amount: parsed61.amount,
    direction: parsed61.direction,
    description: description || parsed61.reference || '',
    reference: parsed61.reference || ''
  });
}

module.exports = { parse };
