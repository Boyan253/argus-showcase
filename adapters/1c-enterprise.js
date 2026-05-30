// adapters/1c-enterprise.js — 1C:Enterprise CSV export (UTF-8 with BOM)
// 1C:Enterprise is a Russian ERP system widely used in Bulgaria
// Format: semicolon-separated CSV, UTF-8 with BOM, dot decimals
// Russian-compatible field names (1C standard)
const { fmtNum, csvField, todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: '1c-enterprise',
  name: '1C:Enterprise',
  nameBG: '1С:Предприятие',
  icon: '\uD83C\uDFED',
  category: 'erp',
  description: 'Експорт за 1С:Предприятие (CSV, UTF-8, руски формат)',
  fileExtension: 'csv',
  mimeType: 'text/csv',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const BOM = '\uFEFF';
    const header = 'Дата;НомерДок;Контрагент;ИНН;СчетДт;СчетКт;Сумма;Описание';
    const rows = [];

    invoices.forEach(row => {
      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
      const docDate = row.invoice_date || '';
      const docNum = csvField(row.invoice_number) || '';
      const partnerName = csvField(row.supplier_name) || '';
      const partnerEik = csvField(row.supplier_eik || '');
      const isSale = (row.direction === 'sale');
      const debitAccount = isSale ? '411' : (row.debit_account || '');
      const creditAccount = isSale ? (row.debit_account || '') : '401';
      const vatAccount = isSale ? '4531' : '4532';
      const description = row.debit_name || '';
      var vatPct = row.vat_rate != null ? row.vat_rate : 20;

      // Try to use multi-line kontировki from kontirovka_json if available
      let kontirovka = null;
      if (row.kontirovka_json) {
        try {
          kontirovka = JSON.parse(row.kontirovka_json);
        } catch (e) {
          // ignore parse errors, fall back to flat fields
        }
      }

      if (kontirovka && kontirovka.line_kontirovki && kontirovka.line_kontirovki.length > 0) {
        kontirovka.line_kontirovki.forEach(lk => {
          rows.push([
            docDate,
            docNum,
            partnerName,
            partnerEik,
            lk.account_code || debitAccount,
            creditAccount,
            fmtNum(lk.amount || 0),
            lk.description || description
          ].join(';'));
        });

        if (kontirovka.vat_line && kontirovka.vat_line.amount) {
          rows.push([
            docDate,
            docNum,
            partnerName,
            partnerEik,
            kontirovka.vat_line.account || vatAccount,
            creditAccount,
            fmtNum(kontirovka.vat_line.amount),
            'НДС ' + vatPct + '% - ' + docNum
          ].join(';'));
        }
      } else if (kontirovka && kontirovka.debit_lines && kontirovka.debit_lines.length > 0) {
        kontirovka.debit_lines.forEach(line => {
          rows.push([
            docDate,
            docNum,
            partnerName,
            partnerEik,
            line.account || debitAccount,
            creditAccount,
            fmtNum(line.amount || taxBase),
            line.name || description
          ].join(';'));
        });

        if (kontirovka.vat_line && kontirovka.vat_line.amount) {
          rows.push([
            docDate,
            docNum,
            partnerName,
            partnerEik,
            kontirovka.vat_line.account || vatAccount,
            creditAccount,
            fmtNum(kontirovka.vat_line.amount),
            'НДС ' + vatPct + '% - ' + docNum
          ].join(';'));
        }
      } else {
        // Flat kontировka: main line (tax base)
        rows.push([
          docDate,
          docNum,
          partnerName,
          partnerEik,
          debitAccount,
          creditAccount,
          fmtNum(taxBase),
          description + ' - ' + docNum
        ].join(';'));

        if (vatAmount > 0) {
          rows.push([
            docDate,
            docNum,
            partnerName,
            partnerEik,
            vatAccount,
            creditAccount,
            fmtNum(vatAmount),
            (isSale ? 'НДС продажи ' + vatPct + '% - ' : 'НДС ' + vatPct + '% - ') + docNum
          ].join(';'));
        }
      }
    });

    const csv = BOM + header + '\n' + rows.join('\n');
    const filename = `1c-enterprise-${clientEik}-${today}.csv`;

    return { content: csv, filename, mimeType: 'text/csv; charset=utf-8' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
