// adapters/sap-b1-journal.js — SAP Business One Journal Entry CSV export
const { todayISO, csvField, fmtNum, computeAmounts, toISODate } = require('./helpers');

module.exports = {
  id: 'sap-b1-journal',
  name: 'SAP Business One Journal',
  nameBG: 'SAP B1 Дневник',
  icon: '\uD83D\uDCCA',
  category: 'erp',
  description: 'Експорт към SAP Business One като Journal Entry CSV',
  fileExtension: 'csv',
  mimeType: 'text/csv',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const header = 'TransactionType,DocDate,DueDate,Reference,AccountCode,Debit,Credit,LineMemo';
    const rows = [];

    invoices.forEach(row => {
      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
      const vatPct = row.vat_rate != null ? row.vat_rate : 20;
      const docDate = toISODate(row.invoice_date);
      const invoiceNumber = row.invoice_number || '';
      const supplierName = row.supplier_name || '';
      const reference = invoiceNumber + (row.supplier_eik ? ' | ' + row.supplier_eik : '');
      const isSale = (row.direction === 'sale');

      if (isSale) {
        // Sales: Dt 411 (Clients) totalAmount, Ct revenue taxBase, Ct 4531 VAT
        rows.push([
          'JE',
          docDate,
          docDate,
          csvField(reference),
          '411',
          fmtNum(totalAmount),
          '',
          csvField('Вземане от ' + supplierName)
        ].join(','));

        rows.push([
          'JE',
          docDate,
          docDate,
          csvField(reference),
          row.debit_account || '',
          '',
          fmtNum(taxBase),
          csvField((row.debit_name || 'Приходи') + ' - ' + supplierName)
        ].join(','));

        rows.push([
          'JE',
          docDate,
          docDate,
          csvField(reference),
          '4531',
          '',
          fmtNum(vatAmount),
          csvField('ДДС продажби ' + vatPct + '% - ' + invoiceNumber)
        ].join(','));
      } else {
        // Purchases: Dt expense taxBase, Dt 4532 VAT, Ct 401 totalAmount
        rows.push([
          'JE',
          docDate,
          docDate,
          csvField(reference),
          row.debit_account || '',
          fmtNum(taxBase),
          '',
          csvField((row.debit_name || '') + ' - ' + supplierName)
        ].join(','));

        rows.push([
          'JE',
          docDate,
          docDate,
          csvField(reference),
          '4532',
          fmtNum(vatAmount),
          '',
          csvField('ДДС ' + vatPct + '% - ' + invoiceNumber)
        ].join(','));

        rows.push([
          'JE',
          docDate,
          docDate,
          csvField(reference),
          '401',
          '',
          fmtNum(totalAmount),
          csvField('Задължение към ' + supplierName)
        ].join(','));
      }
    });

    const csv = header + '\n' + rows.join('\n');
    const filename = `sap-b1-journal-${clientEik}-${today}.csv`;

    return { content: csv, filename, mimeType: 'text/csv; charset=utf-8' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
