// adapters/workflow.js — WorkFlow (Ажур WorkFlow) CSV export (UTF-8)
// ~30% of Bulgarian accounting firms use WorkFlow by Ajur
// Format: semicolon-separated CSV, UTF-8, dot decimals
const { fmtNum, csvFieldSemicolon, todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: 'workflow',
  name: 'WorkFlow',
  nameBG: 'WorkFlow',
  icon: '\uD83D\uDD04',
  category: 'accounting',
  description: 'Експорт за Ажур WorkFlow (CSV, UTF-8)',
  fileExtension: 'csv',
  mimeType: 'text/csv',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const BOM = '\uFEFF';
    const header = 'Дата;Тип док.;Номер;Контрагент;ЕИК;Сметка Дт;Сметка Кт;Сума;Основание';
    const rows = [];

    invoices.forEach(row => {
      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
      const docDate = row.invoice_date || '';
      const docNum = csvFieldSemicolon(row.invoice_number) || '';
      const partnerName = csvFieldSemicolon(row.supplier_name) || '';
      const partnerEik = csvFieldSemicolon(row.supplier_eik || '');
      const isSale = (row.direction === 'sale');
      const debitAccount = isSale ? '411' : (row.debit_account || '');
      const creditAccount = isSale ? (row.debit_account || '') : '401';
      const vatAccount = isSale ? '4531' : '4532';
      const description = row.debit_name || '';

      // Тип документ: Ф за фактура, КИ за кредитно известие
      // Bug #31: document_type може да липсва в getHistory() — проверяваме extraction_json/kontirovka_json
      let docType = 'Ф';
      try {
        const ext = JSON.parse(row.extraction_json || '{}');
        const kon = JSON.parse(row.kontirovka_json || '{}');
        if (ext.is_credit_note || kon.is_credit_note || ext.document_type === 'credit_note' || row.document_type === 'кредитно известие') docType = 'КИ';
      } catch(e) {}

      var vatPct = row.vat_rate != null ? row.vat_rate : 20;

      // Опит за използване на контировки от kontirovka_json
      let kontirovka = null;
      if (row.kontirovka_json) {
        try {
          kontirovka = JSON.parse(row.kontirovka_json);
        } catch (e) {
          // при грешка — използваме плоски полета
        }
      }

      if (kontirovka && kontirovka.line_kontirovki && kontirovka.line_kontirovki.length > 0) {
        // Детайлни контировки по артикули: един ред за всеки артикул със специфична сметка
        kontirovka.line_kontirovki.forEach(lk => {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            lk.account_code || debitAccount,
            creditAccount,
            fmtNum(lk.amount || 0),
            lk.description || description
          ].join(';'));
        });

        // ДДС ред отделно при наличие
        if (kontirovka.vat_line && kontirovka.vat_line.amount) {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            kontirovka.vat_line.account || vatAccount,
            creditAccount,
            fmtNum(kontirovka.vat_line.amount),
            'ДДС ' + vatPct + '% - ' + docNum
          ].join(';'));
        }
      } else if (kontirovka && kontirovka.debit_lines && kontirovka.debit_lines.length > 0) {
        // Multi-line контировки: един ред за всеки дебит/кредит
        kontirovka.debit_lines.forEach(line => {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            line.account || debitAccount,
            creditAccount,
            fmtNum(line.amount || taxBase),
            line.name || description
          ].join(';'));
        });

        // VAT line separately if present
        if (kontirovka.vat_line && kontirovka.vat_line.amount) {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            kontirovka.vat_line.account || vatAccount,
            creditAccount,
            fmtNum(kontirovka.vat_line.amount),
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
          fmtNum(taxBase),
          description + ' - ' + docNum
        ].join(';'));

        // VAT line separately
        if (vatAmount > 0) {
          rows.push([
            docDate,
            docType,
            docNum,
            partnerName,
            partnerEik,
            vatAccount,
            creditAccount,
            fmtNum(vatAmount),
            (isSale ? 'ДДС продажби ' + vatPct + '% - ' : 'ДДС ' + vatPct + '% - ') + docNum
          ].join(';'));
        }
      }
    });

    const csv = BOM + header + '\n' + rows.join('\n');
    const filename = `workflow-${clientEik}-${today}.csv`;

    return { content: csv, filename, mimeType: 'text/csv; charset=utf-8' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; }
};
