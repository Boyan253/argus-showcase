// adapters/ajur.js — Ajur accounting software CSV export
const { fmtBG, csvField, todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: 'ajur',
  name: 'Ajur',
  nameBG: 'Ажур',
  icon: '\uD83D\uDCD7',
  category: 'accounting',
  description: 'Експорт за счетоводен софтуер Ажур (CSV с колони: Дата, Документ, Контрагент, Дебит, Кредит, Сума, ДДС)',
  fileExtension: 'csv',
  mimeType: 'text/csv',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const BOM = '\uFEFF';
    const header = 'Дата;Документ;Контрагент;Дебит;Кредит;Сума;ДДС';

    const rows = invoices.map(row => {
      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
      const isSale = (row.direction === 'sale');

      return [
        row.invoice_date || '',
        csvField(row.invoice_number) || '',
        csvField(row.supplier_name) || '',
        isSale ? '411' : (row.debit_account || ''),
        isSale ? (row.debit_account || '') : '401',
        fmtBG(taxBase),
        fmtBG(vatAmount)
      ].join(';');
    });

    const csv = BOM + header + '\n' + rows.join('\n');
    const filename = `ajur-${clientEik}-${today}.csv`;

    return { content: csv, filename, mimeType: 'text/csv; charset=utf-8' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
