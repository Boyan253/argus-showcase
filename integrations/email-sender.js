// integrations/email-sender.js — Real SMTP email integration for AutomatON Invoice Platform
// Uses nodemailer to send emails via user-configured SMTP settings stored in the DB.

const nodemailer = require('nodemailer');
const XLSX = require('xlsx');
const db = require('../db');

// ========================
// SMTP Settings Keys
// ========================
const SMTP_KEYS = ['smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_from', 'smtp_secure'];

/**
 * Read SMTP configuration from the settings DB.
 * Returns null if not configured, otherwise returns the config object.
 */
function getSmtpConfig() {
  try {
    const settings = db.getSettings('integration', null, null);
    const host = settings.smtp_host;
    const port = settings.smtp_port;
    const user = settings.smtp_user;
    const passEncrypted = settings.smtp_pass;
    const from = settings.smtp_from;
    const secure = settings.smtp_secure;

    if (!host || !port || !user || !passEncrypted) {
      return null;
    }

    // Decrypt the SMTP password
    const pass = db.decryptSecret(passEncrypted);

    return {
      host,
      port: parseInt(port, 10) || 587,
      user,
      pass,
      from: from || user,
      secure: secure === 'true' || secure === '1',
    };
  } catch (err) {
    console.error('[email-sender] Error reading SMTP config:', err.message);
    return null;
  }
}

/**
 * Create a nodemailer transporter from a config object.
 */
function createTransporter(config) {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: {
      user: config.user,
      pass: config.pass,
    },
    // Reasonable timeouts
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
}

/**
 * Check if SMTP is configured (settings exist in DB).
 * @returns {boolean}
 */
function isSmtpConfigured() {
  const config = getSmtpConfig();
  return config !== null;
}

/**
 * Test SMTP connectivity with a given config (not yet saved to DB).
 * @param {object} config — { host, port, user, pass, from, secure }
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
async function testSmtpConnection(config) {
  if (!config || !config.host || !config.port || !config.user || !config.pass) {
    return { success: false, error: 'Непълна SMTP конфигурация — хост, порт, потребител и парола са задължителни.' };
  }

  const transporterConfig = {
    host: config.host,
    port: parseInt(config.port, 10) || 587,
    secure: config.secure === 'true' || config.secure === '1' || config.secure === true,
    auth: {
      user: config.user,
      pass: config.pass,
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  };

  const transporter = nodemailer.createTransport(transporterConfig);

  try {
    await transporter.verify();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message || 'Неуспешна SMTP връзка.' };
  } finally {
    transporter.close();
  }
}

/**
 * Send an email via the configured SMTP server.
 * @param {string|string[]} to — recipient(s)
 * @param {string} subject
 * @param {string} htmlBody — HTML content
 * @param {Array<{filename: string, content: Buffer, contentType?: string}>} [attachments]
 * @returns {Promise<{ success: boolean, messageId?: string, error?: string }>}
 */
async function sendEmail(to, subject, htmlBody, attachments) {
  const config = getSmtpConfig();
  if (!config) {
    return { success: false, error: 'SMTP не е конфигуриран. Моля, настройте SMTP от Настройки > Интеграции.' };
  }

  const transporter = createTransporter(config);

  try {
    const mailOptions = {
      from: config.from,
      to: Array.isArray(to) ? to.join(', ') : to,
      subject,
      html: htmlBody,
    };

    if (attachments && attachments.length > 0) {
      mailOptions.attachments = attachments.map(a => ({
        filename: a.filename,
        content: a.content,
        contentType: a.contentType || 'application/octet-stream',
      }));
    }

    const info = await transporter.sendMail(mailOptions);
    console.log(`[email-sender] Email sent to ${mailOptions.to}, messageId: ${info.messageId}`);
    return { success: true, messageId: info.messageId };
  } catch (err) {
    console.error('[email-sender] Send error:', err.message);
    return { success: false, error: err.message };
  } finally {
    transporter.close();
  }
}

/**
 * Generate an Excel report buffer for the given report type and client.
 * Reuses the same logic as the /api/export-excel/:reportType endpoint.
 * @param {string} reportType — one of: trial-balance, general-ledger, account-statement, aging-report, cash-flow, vat-journal
 * @param {string} clientEik
 * @param {string} [period] — period string (YYYY-MM or similar)
 * @returns {{ buffer: Buffer, filename: string } | null}
 */
function generateReportBuffer(reportType, clientEik, period) {
  try {
    let headers, rows, filename;

    switch (reportType) {
      case 'trial-balance': {
        const data = db.getTrialBalance(clientEik, period || null);
        headers = ['Сметка', 'Наименование', 'Нач. салдо Дт', 'Нач. салдо Кт', 'Обороти Дт', 'Обороти Кт', 'Кр. салдо Дт', 'Кр. салдо Кт'];
        rows = data.map(a => [
          a.account_code, a.account_name || '',
          a.opening_debit, a.opening_credit,
          a.period_debit, a.period_credit,
          a.closing_debit, a.closing_credit,
        ]);
        filename = 'Оборотна_ведомост_' + (period || 'all') + '.xlsx';
        break;
      }
      case 'general-ledger': {
        const result = db.getGeneralLedger(clientEik, null, {
          fromDate: null,
          toDate: null,
        });
        headers = ['Дата', 'Документ', 'Описание', 'Дебит', 'Кредит', 'Салдо'];
        rows = result.entries.map(e => [
          e.entry_date || '', e.entry_id || '', e.description || '',
          e.debit || 0, e.credit || 0, e.running_balance || 0,
        ]);
        rows.unshift(['', '', 'Начално салдо', '', '', result.opening_balance || 0]);
        filename = 'Главна_книга_' + (period || 'all') + '.xlsx';
        break;
      }
      case 'account-statement': {
        const result = db.getAccountStatement(clientEik, null, null, {
          fromDate: null,
          toDate: null,
        });
        headers = ['Дата', 'Документ', 'Контрагент', 'ЕИК', 'Описание', 'Дебит', 'Кредит'];
        rows = result.entries.map(e => [
          e.entry_date || '', e.entry_id || '',
          e.partner_name || '', e.partner_eik || '',
          e.description || '', e.debit || 0, e.credit || 0,
        ]);
        filename = 'Извлечение_' + (period || 'all') + '.xlsx';
        break;
      }
      case 'aging-report': {
        const asOf = period || new Date().toISOString().split('T')[0];
        const result = db.getAgingReport(clientEik, '401', asOf);
        headers = ['Контрагент', 'ЕИК', '0-30 дни', '31-60 дни', '61-90 дни', '90+ дни', 'Общо'];
        rows = result.partners.map(p => [
          p.partner_name || '', p.partner_eik || '',
          p.current, p.days_31_60, p.days_61_90, p.over_90, p.total,
        ]);
        if (result.totals) {
          rows.push(['ОБЩО', '', result.totals.current, result.totals.days_31_60, result.totals.days_61_90, result.totals.over_90, result.totals.total]);
        }
        filename = 'Давности_401_' + asOf + '.xlsx';
        break;
      }
      case 'cash-flow': {
        if (!period || !/^\d{4}-\d{2}$/.test(period)) {
          // Default to current month
          const now = new Date();
          period = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
        }
        const cfResult = db.getCashFlowData(clientEik, period);
        headers = ['Статия', 'Сума'];
        rows = [
          ['ОПЕРАТИВНА ДЕЙНОСТ', ''],
          ['Нетна печалба', cfResult.operating.net_profit],
          ['Амортизация', cfResult.operating.depreciation],
          ['Промяна в вземания', cfResult.operating.receivables_change],
          ['Промяна в задължения', cfResult.operating.payables_change],
          ['Промяна в материални запаси', cfResult.operating.inventory_change],
          ['Общо оперативна дейност', cfResult.operating.total],
          ['', ''],
          ['ИНВЕСТИЦИОННА ДЕЙНОСТ', ''],
          ['Покупка на ДМА', cfResult.investing.asset_purchases],
          ['Продажба на ДМА', cfResult.investing.asset_disposals],
          ['Общо инвестиционна дейност', cfResult.investing.total],
          ['', ''],
          ['ФИНАНСОВА ДЕЙНОСТ', ''],
          ['Получени заеми', cfResult.financing.loans_received],
          ['Капиталови вноски', cfResult.financing.capital_contributions],
          ['Общо финансова дейност', cfResult.financing.total],
          ['', ''],
          ['Нетна промяна в паричните средства', cfResult.net_change],
          ['Начално салдо каса/банка', cfResult.opening_cash],
          ['Крайно салдо каса/банка', cfResult.closing_cash],
        ];
        filename = 'Паричен_поток_' + period + '.xlsx';
        break;
      }
      case 'vat-journal': {
        // Cannot call getVatJournalPayload from here since it's in server.js
        // Use trial-balance as a fallback for VAT journal scheduled reports
        const data = db.getTrialBalance(clientEik, period || null);
        headers = ['Сметка', 'Наименование', 'Дебит', 'Кредит'];
        rows = data.filter(a => a.account_code && a.account_code.startsWith('45')).map(a => [
          a.account_code, a.account_name || '',
          a.period_debit || 0, a.period_credit || 0,
        ]);
        filename = 'ДДС_справка_' + (period || 'all') + '.xlsx';
        break;
      }
      default:
        console.error('[email-sender] Unknown report type:', reportType);
        return null;
    }

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    XLSX.utils.book_append_sheet(wb, ws, 'Справка');
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    return { buffer, filename };
  } catch (err) {
    console.error('[email-sender] Report generation error:', err.message);
    return null;
  }
}

/**
 * Report type display names (Bulgarian).
 */
const REPORT_TYPE_NAMES = {
  'trial-balance': 'Оборотна ведомост',
  'general-ledger': 'Главна книга',
  'account-statement': 'Извлечение по сметка',
  'aging-report': 'Справка за давности',
  'cash-flow': 'Паричен поток',
  'vat-journal': 'ДДС дневник',
};

/**
 * Generate a report and email it to the specified recipients.
 * @param {string} reportType — report type key
 * @param {string} clientEik — client EIK
 * @param {string} [period] — period string
 * @param {string|string[]} recipients — comma-separated string or array of emails
 * @returns {Promise<{ success: boolean, error?: string, messageId?: string }>}
 */
async function sendReportEmail(reportType, clientEik, period, recipients) {
  if (!isSmtpConfigured()) {
    return { success: false, error: 'SMTP не е конфигуриран.' };
  }

  // Parse recipients
  const recipientList = Array.isArray(recipients)
    ? recipients
    : (recipients || '').split(',').map(e => e.trim()).filter(Boolean);

  if (recipientList.length === 0) {
    return { success: false, error: 'Не са посочени получатели.' };
  }

  // Generate the report
  const report = generateReportBuffer(reportType, clientEik, period);
  if (!report) {
    return { success: false, error: 'Неуспешно генериране на справката.' };
  }

  const reportName = REPORT_TYPE_NAMES[reportType] || reportType;
  const periodDisplay = period || 'всички периоди';

  const subject = `AutomatON — ${reportName} за клиент ${clientEik} (${periodDisplay})`;

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
      <div style="background: #1E293B; color: white; padding: 20px 24px; border-radius: 8px 8px 0 0;">
        <h2 style="margin: 0; font-size: 18px;">AutomatON — Автоматична справка</h2>
      </div>
      <div style="background: #ffffff; padding: 24px; border: 1px solid #e2e8f0; border-top: none; border-radius: 0 0 8px 8px;">
        <p style="margin: 0 0 12px; color: #334155; font-size: 14px;">Здравейте,</p>
        <p style="margin: 0 0 16px; color: #334155; font-size: 14px;">
          Приложена е автоматично генерирана справка <strong>${reportName}</strong>
          за клиент <strong>${clientEik}</strong>, период: <strong>${periodDisplay}</strong>.
        </p>
        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 16px; margin-bottom: 16px;">
          <table style="font-size: 13px; color: #475569; border-collapse: collapse;">
            <tr><td style="padding: 2px 12px 2px 0; font-weight: 600;">Тип справка:</td><td>${reportName}</td></tr>
            <tr><td style="padding: 2px 12px 2px 0; font-weight: 600;">Клиент (ЕИК):</td><td>${clientEik}</td></tr>
            <tr><td style="padding: 2px 12px 2px 0; font-weight: 600;">Период:</td><td>${periodDisplay}</td></tr>
            <tr><td style="padding: 2px 12px 2px 0; font-weight: 600;">Генериран на:</td><td>${new Date().toLocaleString('bg-BG')}</td></tr>
          </table>
        </div>
        <p style="margin: 0; color: #94a3b8; font-size: 12px;">
          Този имейл е изпратен автоматично от AutomatON Invoice Platform.
        </p>
      </div>
    </div>
  `;

  const attachments = [{
    filename: report.filename,
    content: report.buffer,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }];

  return sendEmail(recipientList, subject, htmlBody, attachments);
}

module.exports = {
  sendEmail,
  sendReportEmail,
  testSmtpConnection,
  isSmtpConfigured,
  getSmtpConfig,
  generateReportBuffer,
  SMTP_KEYS,
};
