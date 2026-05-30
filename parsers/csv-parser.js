// parsers/csv-parser.js — CSV bank statement parser (extracted from bank-module.js)
// Bulgarian bank CSV format: semicolon-separated, columns: date;amount;description

/**
 * Parse a Bulgarian bank statement CSV buffer into standardized transactions.
 * @param {Buffer} buffer — raw file buffer (UTF-8 with optional BOM)
 * @returns {Array<{date: string, amount: number, description: string}>}
 */
function parse(buffer) {
  const csvText = buffer.toString('utf-8');
  const normalized = csvText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  const lines = normalized.split('\n');
  if (lines.length < 2) return []; // header only or empty

  const transactions = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const parts = line.split(';');
    if (parts.length < 3) continue;

    const rawAmount = parts[1].trim().replace(/\s+/g, '').replace(',', '.');

    transactions.push({
      date: parts[0].trim(),
      amount: parseFloat(rawAmount),
      description: parts[2].trim()
    });
  }
  return transactions;
}

module.exports = { parse };
