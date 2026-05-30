// adapters/netsuite-vendor-bill.js — NetSuite Vendor Bill ZIP export (primary + expenses CSVs)
const archiver = require('archiver');
const { toUSDate, addDays, fmtNum, csvField, todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: 'netsuite-vendor-bill',
  name: 'NetSuite Vendor Bill',
  nameBG: 'NetSuite Фактура',
  icon: '\uD83D\uDD36',
  category: 'erp',
  description: 'Експорт към Oracle NetSuite като Vendor Bill ZIP (2 CSV файла: bills + expenses)',
  fileExtension: 'zip',
  mimeType: 'application/zip',

  /**
   * Export returns a stream (ZIP archive) rather than a string.
   * The unified endpoint handles this via the `stream` flag.
   */
  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    // Determine if batch is mixed or uniform direction
    const hasSales = invoices.some(r => r.direction === 'sale');
    const hasPurchases = invoices.some(r => r.direction !== 'sale');
    const primaryLabel = hasSales && !hasPurchases ? 'Customer' : 'Vendor';
    const primaryRows = ['External ID,' + primaryLabel + ',Date,Due Date,Memo,Reference No.'];
    const expenseRows = ['External ID,Account,Amount,Memo'];

    invoices.forEach(row => {
      const invoiceId = row.invoice_id || '';
      const supplierName = row.supplier_name || '';
      const supplierEik = row.supplier_eik || '';
      const invoiceNumber = row.invoice_number || '';
      const tranDate = toUSDate(row.invoice_date);
      const dueDate = addDays(row.invoice_date, 30);
      const isSale = (row.direction === 'sale');
      const invoiceMemo = (isSale ? 'Customer Invoice ' : 'Invoice ') + invoiceNumber + (supplierEik ? ' | EIK: ' + supplierEik : '');

      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
      const vatPct = row.vat_rate != null ? row.vat_rate : 20;

      primaryRows.push([
        csvField(invoiceId),
        csvField(supplierName),
        tranDate,
        dueDate,
        csvField(invoiceMemo),
        csvField(invoiceNumber)
      ].join(','));

      if (isSale) {
        // Sales: Debit 411 (Clients) for total, Credit revenue account for tax base
        expenseRows.push([
          csvField(invoiceId),
          '411',
          fmtNum(totalAmount),
          csvField('Customer receivable - ' + invoiceNumber)
        ].join(','));

        expenseRows.push([
          csvField(invoiceId),
          row.debit_account || '',
          fmtNum(-taxBase),
          csvField((row.debit_name || 'Revenue') + ' - tax base')
        ].join(','));

        expenseRows.push([
          csvField(invoiceId),
          '4531',
          fmtNum(-vatAmount),
          csvField('VAT sales ' + vatPct + '% - ' + invoiceNumber)
        ].join(','));
      } else {
        // Purchases: Debit expense account, Credit 401 (Suppliers)
        expenseRows.push([
          csvField(invoiceId),
          row.debit_account || '',
          fmtNum(taxBase),
          csvField((row.debit_name || '') + ' - tax base')
        ].join(','));

        expenseRows.push([
          csvField(invoiceId),
          '4532',
          fmtNum(vatAmount),
          csvField('VAT ' + vatPct + '% - ' + invoiceNumber)
        ].join(','));
      }
    });

    const filename = `netsuite-vendor-bills-${clientEik}-${today}.zip`;

    // Build ZIP as a buffer via stream
    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.append(primaryRows.join('\n') + '\n', { name: `vendor-bills-${clientEik}-${today}.csv` });
    archive.append(expenseRows.join('\n') + '\n', { name: `vendor-bill-expenses-${clientEik}-${today}.csv` });

    return { stream: archive, filename, mimeType: 'application/zip' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
