// adapters/netsuite-journal.js — NetSuite Journal Entry CSV export
const { toUSDate, fmtNum, csvField, todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: 'netsuite-journal',
  name: 'NetSuite Journal Entry',
  nameBG: 'NetSuite Дневник',
  icon: '\uD83D\uDD36',
  category: 'erp',
  description: 'Експорт към Oracle NetSuite като Journal Entry CSV (3 реда/фактура)',
  fileExtension: 'csv',
  mimeType: 'text/csv',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const header = 'External ID,Date,Memo,Account,Debit,Credit,Name';
    const rows = [];

    invoices.forEach(row => {
      const invoiceId = row.invoice_id || '';
      const supplierName = row.supplier_name || '';
      const supplierEik = row.supplier_eik || '';
      const invoiceNumber = row.invoice_number || '';
      const tranDate = toUSDate(row.invoice_date);
      const isSale = (row.direction === 'sale');
      const invoiceMemo = 'Invoice ' + invoiceNumber + (supplierEik ? ' | EIK: ' + supplierEik : '');

      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);

      if (isSale) {
        // Sales: Dt 411 (Clients) totalAmount, Ct revenue taxBase, Ct 4531 VAT
        rows.push([
          csvField(invoiceId),
          tranDate,
          csvField(invoiceMemo),
          '411',
          fmtNum(totalAmount),
          '',
          csvField(supplierName)
        ].join(','));

        rows.push([
          csvField(invoiceId),
          tranDate,
          csvField(invoiceMemo),
          row.debit_account || '',
          '',
          fmtNum(taxBase),
          csvField(supplierName)
        ].join(','));

        rows.push([
          csvField(invoiceId),
          tranDate,
          csvField(invoiceMemo),
          '4531',
          '',
          fmtNum(vatAmount),
          csvField(supplierName)
        ].join(','));
      } else {
        // Purchases: Dt expense taxBase, Dt 4532 VAT, Ct 401 totalAmount
        rows.push([
          csvField(invoiceId),
          tranDate,
          csvField(invoiceMemo),
          row.debit_account || '',
          fmtNum(taxBase),
          '',
          csvField(supplierName)
        ].join(','));

        rows.push([
          csvField(invoiceId),
          tranDate,
          csvField(invoiceMemo),
          '4532',
          fmtNum(vatAmount),
          '',
          csvField(supplierName)
        ].join(','));

        rows.push([
          csvField(invoiceId),
          tranDate,
          csvField(invoiceMemo),
          '401',
          '',
          fmtNum(totalAmount),
          csvField(supplierName)
        ].join(','));
      }
    });

    const csv = header + '\n' + rows.join('\n');
    const filename = `netsuite-journal-${clientEik}-${today}.csv`;

    return { content: csv, filename, mimeType: 'text/csv; charset=utf-8' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
