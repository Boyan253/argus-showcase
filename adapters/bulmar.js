// adapters/bulmar.js — Bulmar Office accounting software CSV export (Windows-1251)
// Bulmar Office is a Bulgarian accounting software used by many firms
// Format: semicolon-separated CSV, Windows-1251 encoding, comma decimals
const iconv = require('iconv-lite');
const { fmtBG, csvField, todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: 'bulmar',
  name: 'Bulmar Office',
  nameBG: 'Булмар Офис',
  icon: '\uD83D\uDCBC',
  category: 'accounting',
  description: 'Експорт за Bulmar Office (CSV, Windows-1251)',
  fileExtension: 'csv',
  mimeType: 'application/octet-stream',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const header = 'Дата;Документ;Контрагент;ЕИК;Дебит;Кредит;Стойност;Забележка';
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
      const vatPct = row.vat_rate != null ? row.vat_rate : 20;

      // Try to use multi-line kontировки from kontirovka_json if available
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
            fmtBG(lk.amount || 0),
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
            fmtBG(kontirovka.vat_line.amount),
            'ДДС ' + vatPct + '% - ' + docNum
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
            fmtBG(line.amount || taxBase),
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
            fmtBG(kontirovka.vat_line.amount),
            'ДДС ' + vatPct + '% - ' + docNum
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
          fmtBG(taxBase),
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
            fmtBG(vatAmount),
            (isSale ? 'ДДС продажби ' + vatPct + '% - ' : 'ДДС ' + vatPct + '% - ') + docNum
          ].join(';'));
        }
      }
    });

    const csv = header + '\r\n' + rows.join('\r\n') + (rows.length > 0 ? '\r\n' : '');
    const content = iconv.encode(csv, 'win1251');
    const filename = `bulmar-${clientEik}-${today}.csv`;

    return { content, filename, mimeType: 'application/octet-stream' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
