/**
 * Yoonikon Receipt Ledger — Serverless Client Adapter
 * 1. PIN Authentication Gate (Bearer Token + Cookie)
 * 2. Automatic Browser-Side WebP Compression (max 1600px, q=0.82) for Google Drive
 * 3. Browser-Side Excel / PPTX / PDF Export (zero serverless CPU/timeout pressure)
 */
(function () {
  const TOKEN_KEY = 'ledger_auth_token';
  const origFetch = window.fetch.bind(window);
  window.__SERVERLESS_MODE__ = false;

  // Compress image File/Blob to WebP base64 using HTML5 Canvas
  async function compressImageToWebp(file, maxDim = 1600, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        try {
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            if (width >= height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);
          const dataUrl = canvas.toDataURL('image/webp', quality);
          URL.revokeObjectURL(url);
          const base64 = dataUrl.split(',')[1] || '';
          resolve({ base64, mimeType: 'image/webp', fileName: (file.name || 'receipt').replace(/\.[^.]+$/, '') + '.webp' });
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  // Transparent fetch wrapper: attach Bearer token + compress receipt uploads to WebP
  window.fetch = async function (input, init = {}) {
    const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
    const isApi = urlStr.startsWith('/api/');

    if (isApi) {
      const headers = new Headers(init.headers || {});
      const token = localStorage.getItem(TOKEN_KEY);
      if (token && !headers.has('Authorization')) {
        headers.set('Authorization', 'Bearer ' + token);
      }

      // Auto-convert FormData image upload on /api/receipts/parse into WebP JSON in serverless mode
      if (window.__SERVERLESS_MODE__ && urlStr.startsWith('/api/receipts/parse') && init.body instanceof FormData) {
        const file = init.body.get('receipt');
        if (file && file instanceof File && file.type.startsWith('image/')) {
          try {
            const webp = await compressImageToWebp(file);
            headers.set('Content-Type', 'application/json');
            init = {
              ...init,
              headers,
              body: JSON.stringify({
                imageBase64: webp.base64,
                mimeType: webp.mimeType,
                fileName: webp.fileName
              })
            };
          } catch (e) {
            console.warn('[Serverless] WebP compression fallback to FormData:', e);
            init = { ...init, headers };
          }
        } else {
          init = { ...init, headers };
        }
      } else {
        init = { ...init, headers };
      }
    }

    const res = await origFetch(input, init);
    if (isApi && res.status === 401 && !urlStr.startsWith('/api/auth/')) {
      showPinOverlay();
    }
    return res;
  };

  // PIN Login Overlay (Unslop Tactical Light)
  function showPinOverlay() {
    if (document.getElementById('serverlessPinOverlay')) return;
    const overlay = document.createElement('div');
    overlay.id = 'serverlessPinOverlay';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(250,248,245,0.96);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:16px;';
    overlay.innerHTML = `
      <div style="width:100%;max-width:360px;background:#FFFFFF;border:1px solid #D5CEC5;border-radius:12px;padding:24px;box-shadow:0 12px 32px rgba(16,15,14,0.08);">
        <div style="font-size:11px;font-family:'JetBrains Mono',monospace;color:#005B4B;font-weight:700;margin-bottom:4px;">ACCESS_GUARD</div>
        <h2 style="font-size:18px;font-weight:700;color:#100F0E;margin:0 0 6px 0;">회계 장부 접근 인증</h2>
        <p style="font-size:12px;color:#736B63;margin:0 0 16px 0;">설정한 관리자 PIN 비밀번호를 입력해 주세요.</p>
        <form id="serverlessPinForm">
          <input id="serverlessPinInput" type="password" autocomplete="current-password" placeholder="PIN 비밀번호 입력"
            style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #D5CEC5;border-radius:8px;font-size:14px;font-family:'JetBrains Mono',monospace;background:#FAF8F5;color:#100F0E;outline:none;margin-bottom:10px;" autofocus required />
          <div id="serverlessPinError" style="display:none;font-size:12px;color:#DC2626;margin-bottom:10px;"></div>
          <button type="submit" style="width:100%;padding:10px;border-radius:8px;border:none;background:#005B4B;color:#FFFFFF;font-size:13px;font-weight:600;cursor:pointer;">
            인증하고 열기
          </button>
        </form>
      </div>
    `;
    document.body.appendChild(overlay);
    const form = document.getElementById('serverlessPinForm');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = document.getElementById('serverlessPinInput').value.trim();
      const errEl = document.getElementById('serverlessPinError');
      errEl.style.display = 'none';
      try {
        const res = await origFetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          errEl.textContent = data.error || 'PIN 번호가 올바르지 않습니다.';
          errEl.style.display = 'block';
          return;
        }
        localStorage.setItem(TOKEN_KEY, data.token);
        overlay.remove();
        window.location.reload();
      } catch (err) {
        errEl.textContent = '인증 요청 실패: ' + err.message;
        errEl.style.display = 'block';
      }
    });
  }

  // Dynamic CDN script loader for browser-side Excel/PPTX/PDF generation
  const loadedScripts = {};
  function loadScript(src) {
    if (loadedScripts[src]) return loadedScripts[src];
    loadedScripts[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('라이브러리 로드 실패: ' + src));
      document.head.appendChild(s);
    });
    return loadedScripts[src];
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // Browser-side Church Ledger Excel (ExcelJS)
  async function clientExportChurchExcel(records, incomeRecords) {
    await loadScript('https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js');
    const wb = new window.ExcelJS.Workbook();
    wb.creator = 'Yoonikon Receipt Ledger';
    wb.created = new Date();

    const expSheet = wb.addWorksheet('지출결의내역');
    expSheet.columns = [
      { header: '일자', key: 'date', width: 13 },
      { header: '코드', key: 'code', width: 8 },
      { header: '계정과목', key: 'codeLabel', width: 22 },
      { header: '거래처', key: 'merchant', width: 22 },
      { header: '품목/적요', key: 'items', width: 28 },
      { header: '수량', key: 'quantity', width: 8 },
      { header: '지출금액', key: 'amount', width: 14 },
      { header: '결제수단', key: 'paymentMethod', width: 10 },
      { header: '비고', key: 'memo', width: 24 }
    ];
    expSheet.getRow(1).font = { bold: true };
    for (const r of records || []) {
      expSheet.addRow({
        date: r.date || '',
        code: r.code || '',
        codeLabel: r.codeLabel || '',
        merchant: r.merchant || '',
        items: r.items || '',
        quantity: Number(r.quantity) || 1,
        amount: Number(r.amount) || 0,
        paymentMethod: r.paymentMethod || '카드',
        memo: r.memo || ''
      });
    }
    expSheet.getColumn('amount').numFmt = '#,##0';

    const incSheet = wb.addWorksheet('수입내역');
    incSheet.columns = [
      { header: '일자', key: 'date', width: 13 },
      { header: '코드', key: 'code', width: 8 },
      { header: '수입과목', key: 'codeLabel', width: 22 },
      { header: '입금자/후원자', key: 'donator', width: 18 },
      { header: '내역', key: 'itemName', width: 24 },
      { header: '금액', key: 'amount', width: 14 },
      { header: '현물여부', key: 'isInKind', width: 10 },
      { header: '비고', key: 'memo', width: 24 }
    ];
    incSheet.getRow(1).font = { bold: true };
    for (const inc of incomeRecords || []) {
      incSheet.addRow({
        date: inc.date || '',
        code: inc.code || '',
        codeLabel: inc.codeLabel || '',
        donator: inc.donator || '',
        itemName: inc.itemName || '',
        amount: Number(inc.amount) || 0,
        isInKind: inc.isInKind ? '현물' : '현금/이체',
        memo: inc.memo || ''
      });
    }
    incSheet.getColumn('amount').numFmt = '#,##0';

    const buf = await wb.xlsx.writeBuffer();
    downloadBlob(
      new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `유년부_회계장부_${new Date().toISOString().split('T')[0]}.xlsx`
    );
  }

  // Fetch cached image from /api/images/:id and convert to JPEG dataURL for PPTX/PDF compatibility
  async function fetchImageAsJpegDataUrl(filePath) {
    if (!filePath) return null;
    const res = await window.fetch(filePath);
    if (!res.ok) return null;
    const blob = await res.blob();
    return new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(blob);
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  // Browser-side 4-up Audit PPTX (PptxGenJS)
  async function clientExportChurchPPTX(records) {
    await loadScript('https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.bundle.js');
    const pptx = new window.PptxGenJS();
    pptx.layout = 'LAYOUT_16x9';

    const withImages = (records || []).filter((r) => r.filePath);
    const list = withImages.length > 0 ? withImages : (records || []);
    const positions = [
      { x: 0.4, y: 0.7 },
      { x: 5.1, y: 0.7 },
      { x: 0.4, y: 3.15 },
      { x: 5.1, y: 3.15 }
    ];

    for (let i = 0; i < list.length; i += 4) {
      const slide = pptx.addSlide();
      const batch = list.slice(i, i + 4);
      slide.addText(`유년부 감사 증빙 영수증 (${Math.floor(i / 4) + 1}페이지)`, {
        x: 0.4, y: 0.18, w: 9.2, h: 0.4, fontSize: 14, bold: true, color: '100F0E'
      });

      for (let j = 0; j < batch.length; j++) {
        const r = batch[j];
        const pos = positions[j];
        const caption = `${r.date || ''} | [${r.code || ''}] ${r.merchant || ''} | ${(Number(r.amount) || 0).toLocaleString()}원`;
        slide.addText(caption, { x: pos.x, y: pos.y, w: 4.4, h: 0.3, fontSize: 9, bold: true, color: '005B4B' });
        const imgData = await fetchImageAsJpegDataUrl(r.filePath);
        if (imgData) {
          slide.addImage({ data: imgData, x: pos.x, y: pos.y + 0.32, w: 4.3, h: 2.0, sizing: { type: 'contain', w: 4.3, h: 2.0 } });
        } else {
          slide.addText('(이미지 없음)', { x: pos.x, y: pos.y + 0.9, w: 4.3, h: 0.4, fontSize: 10, color: '736B63', align: 'center' });
        }
      }
    }

    await pptx.writeFile({ fileName: `감사준비_출력용_4분할_${new Date().toISOString().split('T')[0]}.pptx` });
  }

  // Browser-side Receipt PDF (pdf-lib)
  async function clientExportPDF(records) {
    await loadScript('https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js');
    const pdfDoc = await window.PDFLib.PDFDocument.create();
    const list = (records || []).filter((r) => r.filePath);
    if (list.length === 0) {
      alert('첨부된 영수증 이미지가 없습니다.');
      return;
    }
    for (const r of list) {
      const dataUrl = await fetchImageAsJpegDataUrl(r.filePath);
      if (!dataUrl) continue;
      const jpgBytes = Uint8Array.from(atob(dataUrl.split(',')[1]), (c) => c.charCodeAt(0));
      const jpgImg = await pdfDoc.embedJpg(jpgBytes);
      const page = pdfDoc.addPage([595.28, 841.89]); // A4
      const maxW = 515;
      const maxH = 740;
      const scale = Math.min(maxW / jpgImg.width, maxH / jpgImg.height, 1);
      const w = jpgImg.width * scale;
      const h = jpgImg.height * scale;
      page.drawImage(jpgImg, { x: (595.28 - w) / 2, y: (841.89 - h) / 2, width: w, height: h });
    }
    const bytes = await pdfDoc.save();
    downloadBlob(new Blob([bytes], { type: 'application/pdf' }), `증빙철_${new Date().toISOString().split('T')[0]}.pdf`);
  }

  // Initialize serverless mode detection & hook exports
  async function initServerless() {
    try {
      const res = await origFetch('/api/auth/status', {
        headers: localStorage.getItem(TOKEN_KEY) ? { Authorization: 'Bearer ' + localStorage.getItem(TOKEN_KEY) } : {}
      });
      if (res.ok) {
        const status = await res.json();
        if (status.serverless) {
          window.__SERVERLESS_MODE__ = true;
          const shutdownBtn = document.getElementById('localShutdownBtn');
          if (shutdownBtn) shutdownBtn.classList.add('hidden');
          if (status.authRequired && !status.authenticated) {
            showPinOverlay();
          }
          // Override export functions to run directly in the browser
          window.exportChurchExcel = () => {
            const st = typeof window.__getLedgerState === 'function' ? window.__getLedgerState() : { records: [], incomeRecords: [] };
            return clientExportChurchExcel(st.records, st.incomeRecords);
          };
          window.exportChurchPPTX = () => {
            const st = typeof window.__getLedgerState === 'function' ? window.__getLedgerState() : { records: [] };
            return clientExportChurchPPTX(st.records);
          };
          window.exportPDF = () => {
            const st = typeof window.__getLedgerState === 'function' ? window.__getLedgerState() : { records: [] };
            return clientExportPDF(st.records);
          };
        }
      }
    } catch {
      // Local Express mode (no /api/auth/status route) -> keep server exports untouched
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initServerless();
      if (window.lucide) window.lucide.createIcons();
    });
  } else {
    initServerless();
    if (window.lucide) window.lucide.createIcons();
  }
})();
