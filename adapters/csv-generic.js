// adapters/csv-generic.js — Generic CSV export with Bulgarian headers
const { fmtBG, todayISO, computeAmounts, csvField } = require('./helpers');

module.exports = {
  id: 'csv-generic',
  name: 'Generic CSV',
  nameBG: 'CSV Експорт',
  icon: '\uD83D\uDCC4',
  category: 'generic',
  description: 'Стандартен CSV файл с контировки и български заглавия',
  fileExtension: 'csv',
  mimeType: 'text/csv',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const BOM = '\uFEFF';
    const commentRow = `# Експорт контировки | Клиент ЕИК: ${clientEik} | Дата: ${today} | Брой: ${invoices.length}`;
    const header = 'Дата;Фактура №;Доставчик;ЕИК доставчик;Дт сметка;Дт наименование;Дт сума;Кт сметка;Кт наименование;Кт сума;ДДС сметка;ДДС сума;Валута;Статус;Посока';

    const rows = invoices.map(row => {
      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
      const statusBG = row.status === 'approved' ? 'Одобрена' : 'Коригирана';
      const isSale = (row.direction === 'sale');
      const currency = row.currency || options.defaultCurrency || 'BGN';

      return [
        csvField(row.invoice_date),
        csvField(row.invoice_number),
        csvField(row.supplier_name),
        csvField(row.supplier_eik || ''),
        isSale ? '411' : row.debit_account,
        isSale ? 'Клиенти' : (row.debit_name || ''),
        fmtBG(isSale ? totalAmount : taxBase),
        isSale ? row.debit_account : '401',
        isSale ? (row.debit_name || 'Приходи') : 'Доставчици',
        fmtBG(isSale ? taxBase : totalAmount),
        isSale ? '4531' : '4532',
        fmtBG(vatAmount),
        currency,
        statusBG + (isSale ? ';Продажба' : ';Покупка')
      ].join(';');
    });

    const csv = BOM + commentRow + '\n' + header + '\n' + rows.join('\n');
    const filename = `kontirovki-${clientEik}-${today}.csv`;

    return { content: csv, filename, mimeType: 'text/csv; charset=utf-8' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
