// Enable the local diagnostic panel with ?debugBle=1 (or &debugBle=1).
(function () {
  if (new URLSearchParams(window.location.search).get('debugBle') !== '1') return;

  const entries = [];
  let output;
  const startedAt = Date.now();

  function formatValue(value) {
    if (value instanceof Error || value instanceof DOMException) {
      return value.name + ': ' + value.message + (value.stack ? '\n' + value.stack : '');
    }
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value) || String(value);
    } catch (error) {
      return String(value);
    }
  }

  function appendEntry(level, values) {
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(3);
    entries.push('[' + new Date().toISOString() + ' +' + elapsed + 's] ' + level + ' ' + values.map(formatValue).join(' '));
    if (entries.length > 300) entries.shift();
    if (output) {
      output.textContent = entries.join('\n');
      output.scrollTop = output.scrollHeight;
    }
  }

  ['log', 'warn', 'error'].forEach(function (level) {
    const original = window.console[level].bind(window.console);
    window.console[level] = function (...values) {
      original(...values);
      appendEntry(level.toUpperCase(), values);
    };
  });

  window.addEventListener('error', function (event) {
    appendEntry('UNCAUGHT', [event.error || event.message, event.filename, event.lineno]);
  });
  window.addEventListener('unhandledrejection', function (event) {
    appendEntry('UNHANDLED REJECTION', [event.reason]);
  });
  document.addEventListener('visibilitychange', function () {
    console.log('[BLE] Page visibility:', document.visibilityState);
  });

  console.log('[BLE] Environment:', {
    userAgent: navigator.userAgent,
    secureContext: window.isSecureContext,
    bluetoothAvailable: !!navigator.bluetooth,
    visibility: document.visibilityState
  });

  document.addEventListener('DOMContentLoaded', function () {
    const panel = document.createElement('details');
    panel.open = true;
    panel.style.cssText = 'position:fixed;top:8px;left:8px;right:8px;z-index:2000;padding:8px;background:#111;color:#fff;font:12px monospace;border:1px solid #fff;';
    const title = document.createElement('summary');
    title.textContent = 'BLE diagnostics';
    const download = document.createElement('button');
    download.type = 'button';
    download.textContent = 'Download logs';
    download.style.cssText = 'min-height:44px;margin:8px 0;';
    download.addEventListener('click', function () {
      const url = URL.createObjectURL(new Blob([entries.join('\n')], { type: 'text/plain' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'bullwatt-ble-debug.txt';
      panel.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    });
    output = document.createElement('pre');
    output.style.cssText = 'max-height:30vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;';
    output.textContent = entries.join('\n');
    panel.append(title, download, output);
    document.body.appendChild(panel);
  });
}());
