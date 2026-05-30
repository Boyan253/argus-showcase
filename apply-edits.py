import sys

filepath = r"D:\AutomatON\invoice-demo\public\index.html"
with open(filepath, 'r', encoding='utf-8') as f:
    content = f.read()

changes = 0

# 1. bulkApproveAuto - add confirm
old1 = '  if (autoItems.length === 0) return;\n  var btn = document.getElementById("btnBulkAuto");\n  if (btn) { btn.disabled = true; btn.textContent = "\\u2026"; }\n  var invoiceIds = autoItems.map(function(i) { return i.invoice_id; });'

new1 = """  if (autoItems.length === 0) return;
  var _autoConfirmed = await showConfirmModal({
    title: '\\u0410\\u0432\\u0442\\u043E\\u043C\\u0430\\u0442\\u0438\\u0447\\u043D\\u043E \\u043E\\u0434\\u043E\\u0431\\u0440\\u0435\\u043D\\u0438\\u0435',
    message: '\\u0421\\u0438\\u0433\\u0443\\u0440\\u043D\\u0438 \\u043B\\u0438 \\u0441\\u0442\\u0435, \\u0447\\u0435 \\u0438\\u0441\\u043A\\u0430\\u0442\\u0435 \\u0434\\u0430 \\u043E\\u0434\\u043E\\u0431\\u0440\\u0438\\u0442\\u0435 ' + autoItems.length + ' \\u0431\\u0435\\u0437\\u043E\\u043F\\u0430\\u0441\\u043D\\u0438 \\u0444\\u0430\\u043A\\u0442\\u0443\\u0440\\u0438 \\u0430\\u0432\\u0442\\u043E\\u043C\\u0430\\u0442\\u0438\\u0447\\u043D\\u043E?',
    confirmText: '\\u2713 \\u041E\\u0434\\u043E\\u0431\\u0440\\u0438',
    cancelText: '\\u041E\\u0442\\u043A\\u0430\\u0436\\u0438',
    type: 'success'
  });
  if (!_autoConfirmed) return;
  var btn = document.getElementById("btnBulkAuto");
  if (btn) { btn.disabled = true; btn.textContent = "\\u2026"; }
  var invoiceIds = autoItems.map(function(i) { return i.invoice_id; });"""

if old1 in content:
    content = content.replace(old1, new1, 1)
    changes += 1
    print("1. bulkApproveAuto: DONE")
else:
    print("1. bulkApproveAuto: NOT FOUND")

# 2. bulkApprove - add confirm
old2 = "async function bulkApprove() {\n  const selectedItems = batchQueue.filter(i => i._selected && i._status === 'needs_review' && i.invoice_id);\n  if (selectedItems.length === 0) return;\n\n  const btn = document.getElementById('btnBulkApprove');\n  btn.classList.add('loading');\n  btn.disabled = true;\n\n  const invoiceIds = selectedItems.map(i => i.invoice_id);"

new2 = """async function bulkApprove() {
  const selectedItems = batchQueue.filter(i => i._selected && i._status === 'needs_review' && i.invoice_id);
  if (selectedItems.length === 0) return;

  var _bulkTotal = selectedItems.reduce(function(s, it) { return s + (it.extraction && it.extraction.total_amount ? parseFloat(it.extraction.total_amount) : 0); }, 0);
  var _bulkDetail = '<div class="modal-detail-row"><span class="modal-detail-label">\\u0411\\u0440\\u043E\\u0439 \\u0444\\u0430\\u043A\\u0442\\u0443\\u0440\\u0438:</span><span class="modal-detail-value">' + selectedItems.length + '</span></div>';
  if (_bulkTotal > 0) _bulkDetail += '<div class="modal-detail-row"><span class="modal-detail-label">\\u041E\\u0431\\u0449\\u0430 \\u0441\\u0442\\u043E\\u0439\\u043D\\u043E\\u0441\\u0442:</span><span class="modal-detail-value">' + _bulkTotal.toLocaleString('bg-BG', {minimumFractionDigits:2, maximumFractionDigits:2}) + ' \\u043B\\u0432</span></div>';
  var _bulkOk = await showConfirmModal({
    title: '\\u0413\\u0440\\u0443\\u043F\\u043E\\u0432\\u043E \\u043E\\u0434\\u043E\\u0431\\u0440\\u0435\\u043D\\u0438\\u0435',
    message: '\\u0421\\u0438\\u0433\\u0443\\u0440\\u043D\\u0438 \\u043B\\u0438 \\u0441\\u0442\\u0435, \\u0447\\u0435 \\u0438\\u0441\\u043A\\u0430\\u0442\\u0435 \\u0434\\u0430 \\u043E\\u0434\\u043E\\u0431\\u0440\\u0438\\u0442\\u0435 ' + selectedItems.length + ' \\u0444\\u0430\\u043A\\u0442\\u0443\\u0440\\u0438?',
    confirmText: '\\u2713 \\u041E\\u0434\\u043E\\u0431\\u0440\\u0438',
    cancelText: '\\u041E\\u0442\\u043A\\u0430\\u0436\\u0438',
    type: 'success',
    detail: _bulkDetail
  });
  if (!_bulkOk) return;

  const btn = document.getElementById('btnBulkApprove');
  btn.classList.add('loading');
  btn.disabled = true;

  const invoiceIds = selectedItems.map(i => i.invoice_id);"""

if old2 in content:
    content = content.replace(old2, new2, 1)
    changes += 1
    print("2. bulkApprove: DONE")
else:
    print("2. bulkApprove: NOT FOUND")

# 3. approveAllSafe
old3 = "  if (safeIds.length === 0) {\n    showToast('info', '\\u041D\\u044F\\u043C\\u0430 \\u0431\\u0435\\u0437\\u043E\\u043F\\u0430\\u0441\\u043D\\u0438 \\u0444\\u0430\\u043A\\u0442\\u0443\\u0440\\u0438 \\u0437\\u0430 \\u043E\\u0434\\u043E\\u0431\\u0440\\u0435\\u043D\\u0438\\u0435.');\n    if (btn) { btn.disabled = false; btn.textContent = '\\u2705 \\u041E\\u0434\\u043E\\u0431\\u0440\\u0438 \\u0431\\u0435\\u0437\\u043E\\u043F\\u0430\\u0441\\u043D\\u0438\\u0442\\u0435 (0)'; }\n    return;\n  }\n\n  try {"

new3 = """  if (safeIds.length === 0) {
    showToast('info', '\\u041D\\u044F\\u043C\\u0430 \\u0431\\u0435\\u0437\\u043E\\u043F\\u0430\\u0441\\u043D\\u0438 \\u0444\\u0430\\u043A\\u0442\\u0443\\u0440\\u0438 \\u0437\\u0430 \\u043E\\u0434\\u043E\\u0431\\u0440\\u0435\\u043D\\u0438\\u0435.');
    if (btn) { btn.disabled = false; btn.textContent = '\\u2705 \\u041E\\u0434\\u043E\\u0431\\u0440\\u0438 \\u0431\\u0435\\u0437\\u043E\\u043F\\u0430\\u0441\\u043D\\u0438\\u0442\\u0435 (0)'; }
    return;
  }

  var _safeOk = await showConfirmModal({
    title: '\\u041E\\u0434\\u043E\\u0431\\u0440\\u0435\\u043D\\u0438\\u0435 \\u043D\\u0430 \\u0431\\u0435\\u0437\\u043E\\u043F\\u0430\\u0441\\u043D\\u0438 \\u0444\\u0430\\u043A\\u0442\\u0443\\u0440\\u0438',
    message: '\\u0421\\u0438\\u0433\\u0443\\u0440\\u043D\\u0438 \\u043B\\u0438 \\u0441\\u0442\\u0435, \\u0447\\u0435 \\u0438\\u0441\\u043A\\u0430\\u0442\\u0435 \\u0434\\u0430 \\u043E\\u0434\\u043E\\u0431\\u0440\\u0438\\u0442\\u0435 ' + safeIds.length + ' \\u0431\\u0435\\u0437\\u043E\\u043F\\u0430\\u0441\\u043D\\u0438 \\u0444\\u0430\\u043A\\u0442\\u0443\\u0440\\u0438?',
    confirmText: '\\u2713 \\u041E\\u0434\\u043E\\u0431\\u0440\\u0438',
    cancelText: '\\u041E\\u0442\\u043A\\u0430\\u0436\\u0438',
    type: 'success'
  });
  if (!_safeOk) {
    if (btn) { btn.disabled = false; btn.textContent = '\\u2705 \\u041E\\u0434\\u043E\\u0431\\u0440\\u0438 \\u0431\\u0435\\u0437\\u043E\\u043F\\u0430\\u0441\\u043D\\u0438\\u0442\\u0435 (' + safeIds.length + ')'; }
    return;
  }

  try {"""

if old3 in content:
    content = content.replace(old3, new3, 1)
    changes += 1
    print("3. approveAllSafe: DONE")
else:
    print("3. approveAllSafe: NOT FOUND")

# 4. exportCSV - add confirm
old4 = "async function exportCSV() {\n  try {\n    const res = await fetch('/api/export-csv?client_eik=' + encodeURIComponent(selectedClientEik));"

new4 = """async function exportCSV() {
  var _csvOk = await showConfirmModal({
    title: '\\u0415\\u043A\\u0441\\u043F\\u043E\\u0440\\u0442 CSV',
    message: '\\u0418\\u0441\\u043A\\u0430\\u0442\\u0435 \\u043B\\u0438 \\u0434\\u0430 \\u0435\\u043A\\u0441\\u043F\\u043E\\u0440\\u0442\\u0438\\u0440\\u0430\\u0442\\u0435 \\u043A\\u043E\\u043D\\u0442\\u0438\\u0440\\u043E\\u0432\\u043A\\u0438\\u0442\\u0435 \\u043A\\u0430\\u0442\\u043E CSV \\u0444\\u0430\\u0439\\u043B?',
    confirmText: '\\u0415\\u043A\\u0441\\u043F\\u043E\\u0440\\u0442',
    cancelText: '\\u041E\\u0442\\u043A\\u0430\\u0436\\u0438',
    type: 'info'
  });
  if (!_csvOk) return;
  try {
    const res = await fetch('/api/export-csv?client_eik=' + encodeURIComponent(selectedClientEik));"""

if old4 in content:
    content = content.replace(old4, new4, 1)
    changes += 1
    print("4. exportCSV confirm: DONE")
else:
    print("4. exportCSV confirm: NOT FOUND")

# 4b. exportCSV - add success modal after download
old4b = "    link.click();\n    link.remove();\n    URL.revokeObjectURL(downloadUrl);\n  } catch (err) {\n    showToast('error', '\\u0413\\u0440\\u0435\\u0448\\u043A\\u0430 \\u043F\\u0440\\u0438 \\u0435\\u043A\\u0441\\u043F\\u043E\\u0440\\u0442');\n  }\n}\n\n// ===== EXPORT NETSUITE ====="

new4b = """    link.click();
    link.remove();
    URL.revokeObjectURL(downloadUrl);
    showExportSuccessModal({ format: 'CSV', filename: filenameMatch ? filenameMatch[1] : 'kontirovki.csv' });
  } catch (err) {
    showToast('error', '\\u0413\\u0440\\u0435\\u0448\\u043A\\u0430 \\u043F\\u0440\\u0438 \\u0435\\u043A\\u0441\\u043F\\u043E\\u0440\\u0442');
  }
}

// ===== EXPORT NETSUITE ====="""

if old4b in content:
    content = content.replace(old4b, new4b, 1)
    changes += 1
    print("4b. exportCSV success modal: DONE")
else:
    print("4b. exportCSV success modal: NOT FOUND")

# 5. exportNetSuite - add confirm
old5 = "async function exportNetSuite() {\n  try {\n    const res = await fetch('/api/export-netsuite?client_eik=' + encodeURIComponent(selectedClientEik));"

new5 = """async function exportNetSuite() {
  var _nsOk = await showConfirmModal({
    title: '\\u0415\\u043A\\u0441\\u043F\\u043E\\u0440\\u0442 NetSuite',
    message: '\\u0418\\u0441\\u043A\\u0430\\u0442\\u0435 \\u043B\\u0438 \\u0434\\u0430 \\u0435\\u043A\\u0441\\u043F\\u043E\\u0440\\u0442\\u0438\\u0440\\u0430\\u0442\\u0435 \\u0432 NetSuite \\u0444\\u043E\\u0440\\u043C\\u0430\\u0442?',
    confirmText: '\\u0415\\u043A\\u0441\\u043F\\u043E\\u0440\\u0442',
    cancelText: '\\u041E\\u0442\\u043A\\u0430\\u0436\\u0438',
    type: 'info'
  });
  if (!_nsOk) return;
  try {
    const res = await fetch('/api/export-netsuite?client_eik=' + encodeURIComponent(selectedClientEik));"""

if old5 in content:
    content = content.replace(old5, new5, 1)
    changes += 1
    print("5. exportNetSuite confirm: DONE")
else:
    print("5. exportNetSuite confirm: NOT FOUND")

# 5b. exportNetSuite - add success modal
old5b = "    link.click();\n    link.remove();\n    URL.revokeObjectURL(downloadUrl);\n  } catch (err) {\n    showToast('error', '\u0413\u0440\u0435\u0448\u043A\u0430 \u043F\u0440\u0438 NetSuite \u0435\u043A\u0441\u043F\u043E\u0440\u0442');\n  }\n}\n\n// ===== EXPORT CENTER ====="

new5b = """    link.click();
    link.remove();
    URL.revokeObjectURL(downloadUrl);
    showExportSuccessModal({ format: 'NetSuite', filename: filenameMatch ? filenameMatch[1] : 'netsuite-vendor-bills.zip' });
  } catch (err) {
    showToast('error', '\u0413\u0440\u0435\u0448\u043A\u0430 \u043F\u0440\u0438 NetSuite \u0435\u043A\u0441\u043F\u043E\u0440\u0442');
  }
}

// ===== EXPORT CENTER ====="""

if old5b in content:
    content = content.replace(old5b, new5b, 1)
    changes += 1
    print("5b. exportNetSuite success modal: DONE")
else:
    print("5b. exportNetSuite success modal: NOT FOUND")

# 6. triggerAdapterExport - add confirm
old6 = "async function triggerAdapterExport(adapterId, adapterName) {\n  if (!selectedClientEik) {\n    showToast('error', '\u041C\u043E\u043B\u044F \u0438\u0437\u0431\u0435\u0440\u0435\u0442\u0435 \u043A\u043B\u0438\u0435\u043D\u0442.');\n    return;\n  }\n  try {"

new6 = """async function triggerAdapterExport(adapterId, adapterName) {
  if (!selectedClientEik) {
    showToast('error', '\u041C\u043E\u043B\u044F \u0438\u0437\u0431\u0435\u0440\u0435\u0442\u0435 \u043A\u043B\u0438\u0435\u043D\u0442.');
    return;
  }
  var _adOk = await showConfirmModal({
    title: '\u0415\u043A\u0441\u043F\u043E\u0440\u0442: ' + adapterName,
    message: '\u0418\u0441\u043A\u0430\u0442\u0435 \u043B\u0438 \u0434\u0430 \u0435\u043A\u0441\u043F\u043E\u0440\u0442\u0438\u0440\u0430\u0442\u0435 \u0447\u0440\u0435\u0437 ' + adapterName + '?',
    confirmText: '\u0415\u043A\u0441\u043F\u043E\u0440\u0442',
    cancelText: '\u041E\u0442\u043A\u0430\u0436\u0438',
    type: 'info'
  });
  if (!_adOk) return;
  try {"""

if old6 in content:
    content = content.replace(old6, new6, 1)
    changes += 1
    print("6. triggerAdapterExport confirm: DONE")
else:
    print("6. triggerAdapterExport confirm: NOT FOUND")

# 6b. triggerAdapterExport - replace last success toast with modal (binary blob path)
old6b = "    showToast('success', adapterName + ' \u2014 \u0435\u043A\u0441\u043F\u043E\u0440\u0442\u044A\u0442 \u0435 \u0433\u043E\u0442\u043E\u0432');\n  } catch (err) {\n    showToast('error', '\u0413\u0440\u0435\u0448\u043A\u0430 \u043F\u0440\u0438 \u0435\u043A\u0441\u043F\u043E\u0440\u0442: ' + adapterName);\n  }\n}\n\n// ===== TOAST ====="

new6b = """    showExportSuccessModal({ format: adapterName, filename: filenameMatch ? filenameMatch[1] : ('export-' + adapterId) });
  } catch (err) {
    showToast('error', '\u0413\u0440\u0435\u0448\u043A\u0430 \u043F\u0440\u0438 \u0435\u043A\u0441\u043F\u043E\u0440\u0442: ' + adapterName);
  }
}

// ===== TOAST ====="""

if old6b in content:
    content = content.replace(old6b, new6b, 1)
    changes += 1
    print("6b. triggerAdapterExport success modal (binary): DONE")
else:
    print("6b. triggerAdapterExport success modal (binary): NOT FOUND")

# 6c. triggerAdapterExport - replace JSON path success toast
old6c = "    showToast('success', adapterName + ' \u2014 \u0435\u043A\u0441\u043F\u043E\u0440\u0442\u044A\u0442 \u0435 \u0433\u043E\u0442\u043E\u0432');\n      return;\n    }"

new6c = "    showExportSuccessModal({ format: adapterName, filename: 'export-' + adapterId + '.json' });\n      return;\n    }"

if old6c in content:
    content = content.replace(old6c, new6c, 1)
    changes += 1
    print("6c. triggerAdapterExport success modal (JSON): DONE")
else:
    print("6c. triggerAdapterExport success modal (JSON): NOT FOUND")

# 7. Enhanced upload error
old7 = "    if (err.message.includes('Failed to fetch') || err.message.includes('NetworkError')) {\n      showErrorState('\\u041D\\u044F\\u043C\\u0430 \\u0432\\u0440\\u044A\\u0437\\u043A\\u0430 \\u0441 \\u0438\\u043D\\u0442\\u0435\\u0440\\u043D\\u0435\\u0442');\n    } else {\n      showErrorState('\\u0418\\u0437\\u0447\\u0430\\u043A\\u0432\\u0430\\u043D\\u0435 \\u2014 \\u043C\\u043E\\u043B\\u044F \\u043E\\u043F\\u0438\\u0442\\u0430\\u0439\\u0442\\u0435 \\u043E\\u0442\\u043D\\u043E\\u0432\\u043E');\n    }"

new7 = "    if (err.message.includes('Failed to fetch') || err.message.includes('NetworkError')) {\n      showErrorState('\\u041D\\u044F\\u043C\\u0430 \\u0432\\u0440\\u044A\\u0437\\u043A\\u0430 \\u0441 \\u0438\\u043D\\u0442\\u0435\\u0440\\u043D\\u0435\\u0442' + (file && file.name ? ' \\u2014 ' + file.name : ''));\n    } else {\n      showErrorState('\\u0413\\u0440\\u0435\\u0448\\u043A\\u0430 \\u043F\\u0440\\u0438 \\u043E\\u0431\\u0440\\u0430\\u0431\\u043E\\u0442\\u043A\\u0430' + (file && file.name ? ' \\u043D\\u0430 ' + file.name : '') + ' \\u2014 \\u043E\\u043F\\u0438\\u0442\\u0430\\u0439\\u0442\\u0435 \\u043E\\u0442\\u043D\\u043E\\u0432\\u043E');\n    }"

if old7 in content:
    content = content.replace(old7, new7, 1)
    changes += 1
    print("7. Enhanced upload error: DONE")
else:
    print("7. Enhanced upload error: NOT FOUND")

with open(filepath, 'w', encoding='utf-8') as f:
    f.write(content)

print(f"\nTotal changes applied: {changes}")
