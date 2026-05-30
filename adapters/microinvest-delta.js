// adapters/microinvest-delta.js — Microinvest Delta Pro TXT export
// Delta Pro imports via pipe-separated TXT in Windows-1251 encoding
const iconv = require('iconv-lite');
const { todayISO, computeAmounts, csvField } = require('./helpers');

module.exports = {
  id: 'microinvest-delta',
  name: 'Microinvest Delta Pro',
  nameBG: 'Delta Pro',
  icon: '\uD83D\uDCD8',
  category: 'accounting',
  description: 'Експорт за Microinvest Delta Pro (TXT, pipe-separated, Windows-1251)',
  fileExtension: 'txt',
  mimeType: 'application/octet-stream',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    // Header line (optional, Delta Pro can import without it)
    const rows = [];

    invoices.forEach(row => {
      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
      const vatPct = row.vat_rate != null ? row.vat_rate : 20;
      const docType = row.document_type === 'кредитно известие' ? 'КИ' : 'Ф';
      const docDate = row.invoice_date || '';
      const partnerName = csvField(row.supplier_name) || '';
      const partnerEik = csvField(row.supplier_eik || '');
      const isSale = (row.direction === 'sale');
      const debitAccount = isSale ? '411' : (row.debit_account || '');
      const creditAccount = isSale ? (row.debit_account || '') : '401';
      const vatAccount = isSale ? '4531' : '4532';
      const description = (isSale ? (row.debit_name || 'Приходи') : (row.debit_name || '')) + ' - ' + (csvField(row.invoice_number) || '');

      // Main line: for purchases Dt expense / Ct 401; for sales Dt 411 / Ct revenue
      rows.push([
        docType,
        csvField(row.invoice_number) || '',
        docDate,
        partnerName,
        partnerEik,
        debitAccount,
        creditAccount,
        taxBase.toFixed(2),
        vatAmount.toFixed(2),
        description
      ].join('|'));

      // VAT line: for purchases Dt 4532 / Ct 401; for sales Dt 411 / Ct 4531
      rows.push([
        docType,
        csvField(row.invoice_number) || '',
        docDate,
        partnerName,
        partnerEik,
        isSale ? '411' : vatAccount,
        isSale ? vatAccount : '401',
        vatAmount.toFixed(2),
        '0.00',
        (isSale ? 'ДДС продажби ' + vatPct + '% - ' : 'ДДС ' + vatPct + '% - ') + (csvField(row.invoice_number) || '')
      ].join('|'));
    });

    const content = iconv.encode(rows.join('\r\n') + (rows.length > 0 ? '\r\n' : ''), 'win1251');
    const filename = `delta-pro-${clientEik}-${today}.txt`;

    return { content, filename, mimeType: 'application/octet-stream' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
