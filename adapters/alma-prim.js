// adapters/alma-prim.js — ALMA Prim accounting software CSV export (UTF-8)
// ALMA Prim is a Bulgarian accounting software with English-language CSV headers
// Format: semicolon-separated CSV, UTF-8 encoding, dot decimals
const { fmtNum, csvField, todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: 'alma-prim',
  name: 'ALMA Prim',
  nameBG: 'АЛМА Прим',
  icon: '\uD83D\uDCD7',
  category: 'accounting',
  description: 'Експорт за ALMA Prim (CSV, UTF-8)',
  fileExtension: 'csv',
  mimeType: 'text/csv',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const BOM = '\uFEFF';
    const header = 'Date;DocNo;Counterparty;EIK;DebitAcc;CreditAcc;Amount;Description';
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
            'VAT ' + vatPct + '% - ' + docNum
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
            'VAT ' + vatPct + '% - ' + docNum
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
            (isSale ? 'VAT sales ' + vatPct + '% - ' : 'VAT ' + vatPct + '% - ') + docNum
          ].join(';'));
        }
      }
    });

    const csv = BOM + header + '\n' + rows.join('\n');
    const filename = `alma-prim-${clientEik}-${today}.csv`;

    return { content: csv, filename, mimeType: 'text/csv; charset=utf-8' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
