// adapters/business-navigator.js — Business Navigator CSV export (Windows-1251)
// Business Navigator is a popular Bulgarian accounting software
// Format: semicolon-separated CSV, Windows-1251 encoding, comma decimals
const iconv = require('iconv-lite');
const { fmtBG, csvField, todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: 'business-navigator',
  name: 'Business Navigator',
  nameBG: 'Бизнес Навигатор',
  icon: '\uD83E\uDDED',
  category: 'accounting',
  description: 'Експорт за Бизнес Навигатор (CSV, Windows-1251)',
  fileExtension: 'csv',
  mimeType: 'application/octet-stream',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const header = 'Дата;Тип;Номер;Контрагент;ЕИК;Дебит;Кредит;Сума;Валута;Описание';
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

      // Determine document type
      let docType = 'Ф';
      try {
        const ext = JSON.parse(row.extraction_json || '{}');
        const kon = JSON.parse(row.kontirovka_json || '{}');
        if (ext.is_credit_note || kon.is_credit_note || ext.document_type === 'credit_note' || row.document_type === 'кредитно известие') docType = 'КИ';
      } catch(e) {}

      // Determine currency
      let currency = 'BGN';
      try {
        const ext = JSON.parse(row.extraction_json || '{}');
        if (ext.currency) currency = ext.currency;
      } catch(e) {}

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
            docType,
            docNum,
            partnerName,
            partnerEik,
            lk.account_code || debitAccount,
            creditAccount,
            fmtBG(lk.amount || 0),
            currency,
            lk.description || description
          ].join(';'));
        });

        if (kontirovka.vat_line && kontirovka.vat_line.amount) {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            kontirovka.vat_line.account || vatAccount,
            creditAccount,
            fmtBG(kontirovka.vat_line.amount),
            currency,
            'ДДС ' + vatPct + '% - ' + docNum
          ].join(';'));
        }
      } else if (kontirovka && kontirovka.debit_lines && kontirovka.debit_lines.length > 0) {
        kontirovka.debit_lines.forEach(line => {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            line.account || debitAccount,
            creditAccount,
            fmtBG(line.amount || taxBase),
            currency,
            line.name || description
          ].join(';'));
        });

        if (kontirovka.vat_line && kontirovka.vat_line.amount) {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            kontirovka.vat_line.account || vatAccount,
            creditAccount,
            fmtBG(kontirovka.vat_line.amount),
            currency,
            'ДДС ' + vatPct + '% - ' + docNum
          ].join(';'));
        }
      } else {
        // Flat kontировka: main line (tax base)
        rows.push([
          docDate,
          docType,
          docNum,
          partnerName,
          partnerEik,
          debitAccount,
          creditAccount,
          fmtBG(taxBase),
          currency,
          description + ' - ' + docNum
        ].join(';'));

        if (vatAmount > 0) {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            vatAccount,
            creditAccount,
            fmtBG(vatAmount),
            currency,
            (isSale ? 'ДДС продажби ' + vatPct + '% - ' : 'ДДС ' + vatPct + '% - ') + docNum
          ].join(';'));
        }
      }
    });

    const csv = header + '\r\n' + rows.join('\r\n') + (rows.length > 0 ? '\r\n' : '');
    const content = iconv.encode(csv, 'win1251');
    const filename = `business-navigator-${clientEik}-${today}.csv`;

    return { content, filename, mimeType: 'application/octet-stream' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
