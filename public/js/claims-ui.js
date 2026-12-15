// Payment Claims & 3-Step Electronic Approval UI Controller
(function () {
  const CURRENT_YEAR = new Date().getFullYear();
  let claimsList = [];
  let budgetSummaryCache = null;
  let activeClaim = null;
  let statusFilter = 'ALL';
  let printSize = 'half'; // 'half' (A4 1/2 = A5) | 'quarter' (A4 1/4 = A6) | 'a4'
  let approvalPinStatus = { accountantSet: false, directorSet: false, ministerSet: false };
  let departmentsCache = [{ group: '교육', name: '유년', detail: '유년부 기본' }];
  let sigPadState = { role: '', drawing: false, hasStrokes: false, initialized: false };

  function isPastYearLocal(val) {
    if (val === null || val === undefined || val === '') return false;
    const m = String(val).match(/\d{4}/);
    return m ? Number(m[0]) < CURRENT_YEAR : false;
  }

  function numberToKoreanCurrency(num) {
    const n = Math.floor(Number(num) || 0);
    if (n <= 0) return '영';
    const digits = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];
    const smallUnits = ['', '십', '백', '천'];
    const bigUnits = ['', '만', '억', '조'];
    let result = '';
    let bigIdx = 0;
    let rem = n;
    while (rem > 0) {
      const chunk = rem % 10000;
      if (chunk > 0) {
        let chunkStr = '';
        for (let i = 0; i < 4; i++) {
          const d = Math.floor(chunk / Math.pow(10, i)) % 10;
          if (d > 0) {
            const dChar = (d === 1 && i > 0) ? '일' : digits[d];
            chunkStr = dChar + smallUnits[i] + chunkStr;
          }
        }
        result = chunkStr + bigUnits[bigIdx] + result;
      }
      rem = Math.floor(rem / 10000);
      bigIdx++;
    }
    return result;
  }

  function formatDotDate(d) {
    if (!d) return '202  .    .    .';
    const parts = String(d).split('-');
    if (parts.length !== 3) return d;
    return `${parts[0]} . ${Number(parts[1])} . ${Number(parts[2])} .`;
  }

  function statusMeta(status) {
    const map = {
      DRAFT: { label: '작성중', cls: 'bg-slate-100 text-slate-700 border-slate-300' },
      PENDING_ACCOUNTANT: { label: '담당회계 대기', cls: 'bg-amber-50 text-amber-800 border-amber-300' },
      PENDING_DIRECTOR: { label: '부장 결재대기', cls: 'bg-blue-50 text-blue-800 border-blue-300' },
      PENDING_MINISTER: { label: '사역원장 대기', cls: 'bg-indigo-50 text-indigo-800 border-indigo-300' },
      APPROVED: { label: '최종 승인완료', cls: 'bg-emerald-50 text-emerald-800 border-emerald-300' },
      REJECTED: { label: '반려됨', cls: 'bg-rose-50 text-rose-800 border-rose-300' }
    };
    return map[status] || map.DRAFT;
  }

  function getAvailableBudgetItems() {
    const items = (budgetSummaryCache && Array.isArray(budgetSummaryCache.items))
      ? budgetSummaryCache.items
      : [];
    return items.filter(it => Number(it.remaining || 0) > 0);
  }

  function formatRemainingPct(it) {
    const budget = Number(it && it.budgetAmount) || 0;
    const rem = Number(it && it.remaining) || 0;
    if (budget <= 0 || rem <= 0) return '0%';
    const pct = Math.round((rem / budget) * 1000) / 10;
    return `${pct}%`;
  }

  function createEmptyClaim(year) {
    const y = Number(year) || CURRENT_YEAR;
    const today = new Date().toISOString().split('T')[0];
    const firstAvail = getAvailableBudgetItems()[0] || { code: 'F02', codeLabel: '교재/공과' };
    return {
      id: null,
      fiscalYear: y,
      claimDate: String(y) === today.slice(0, 4) ? today : `${y}-01-01`,
      receiptDate: '',
      departmentGroup: '교육',
      departmentName: '유년',
      departmentType: '부',
      disbursementOfficer: '',
      bankName: '카카오',
      bankAccount: '',
      totalAmount: 0,
      items: [{ code: firstAvail.code, codeLabel: firstAvail.codeLabel, detail: '', quantity: '', unitPrice: '', amount: 0 }],
      status: 'DRAFT',
      accountantName: '',
      accountantApprovedAt: '',
      directorName: '',
      directorApprovedAt: '',
      ministerName: '',
      ministerApprovedAt: '',
      rejectReason: '',
      memo: ''
    };
  }

  async function loadBudgetForYear(year) {
    try {
      const res = await fetch(`/api/budget/${year}`);
      budgetSummaryCache = await res.json();
    } catch (e) {
      console.error('청구서용 예산 로드 실패:', e);
    }
  }

  async function loadDepartments() {
    try {
      const res = await fetch('/api/church/departments');
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        departmentsCache = data;
      }
    } catch {}
    const sel = document.getElementById('claimDeptSelect');
    if (sel) {
      sel.innerHTML = departmentsCache.map(d => {
        const val = `${d.group}|${d.name}`;
        return `<option value="${val}">${d.group}사역원 · ${d.name}부</option>`;
      }).join('');
      if (activeClaim) {
        const curVal = `${activeClaim.departmentGroup || '교육'}|${activeClaim.departmentName || '유년'}`;
        if (!Array.from(sel.options).some(o => o.value === curVal)) {
          sel.insertAdjacentHTML('beforeend', `<option value="${curVal}">${activeClaim.departmentGroup || '교육'}사역원 · ${activeClaim.departmentName || '유년'}부</option>`);
        }
        sel.value = curVal;
      }
    }
  }

  function selectDepartment(val) {
    if (!activeClaim || !val) return;
    const [g, n] = String(val).split('|');
    activeClaim.departmentGroup = g || '교육';
    activeClaim.departmentName = n || '유년';
    activeClaim.departmentType = '부';
    renderA4PrintSheet();
  }

  async function loadClaims() {
    const yearEl = document.getElementById('claimYearSelect');
    const year = yearEl ? yearEl.value : String(CURRENT_YEAR);
    const readOnly = isPastYearLocal(year);
    const newBtn = document.getElementById('btnNewClaim');
    if (newBtn) newBtn.disabled = readOnly;

    await Promise.all([loadBudgetForYear(year), loadDepartments()]);
    try {
      const pinRes = await fetch('/api/claims/pins');
      const pinJson = await pinRes.json();
      if (pinJson && pinJson.data) approvalPinStatus = pinJson.data;
    } catch {}
    try {
      const res = await fetch(`/api/claims?year=${year}`);
      const json = await res.json();
      claimsList = Array.isArray(json.data) ? json.data : [];
    } catch (e) {
      claimsList = [];
    }

    if (activeClaim && activeClaim.id) {
      const refreshed = claimsList.find(c => c.id === activeClaim.id);
      activeClaim = refreshed ? JSON.parse(JSON.stringify(refreshed)) : null;
    }
    if (!activeClaim) {
      activeClaim = claimsList.length > 0
        ? JSON.parse(JSON.stringify(claimsList[0]))
        : createEmptyClaim(year);
    }

    renderClaimsList();
    renderClaimWorkspace();
  }

  function setStatusFilter(val) {
    statusFilter = val;
    ['ALL', 'PENDING', 'APPROVED', 'REJECTED'].forEach(k => {
      const btn = document.getElementById(`claimFilter_${k}`);
      if (!btn) return;
      btn.className = k === val
        ? 'px-2.5 py-1 text-[11px] font-mono rounded-md border bg-yds-pineTeal-600 text-white font-semibold'
        : 'px-2.5 py-1 text-[11px] font-mono rounded-md border bg-white hover:bg-yds-ivory text-yds-ink-700 border-yds-border';
    });
    renderClaimsList();
  }

  function renderClaimsList() {
    const container = document.getElementById('claimsListContainer');
    if (!container) return;

    let filtered = claimsList;
    if (statusFilter === 'PENDING') {
      filtered = claimsList.filter(c => ['DRAFT', 'PENDING_ACCOUNTANT', 'PENDING_DIRECTOR', 'PENDING_MINISTER'].includes(c.status));
    } else if (statusFilter === 'APPROVED') {
      filtered = claimsList.filter(c => c.status === 'APPROVED');
    } else if (statusFilter === 'REJECTED') {
      filtered = claimsList.filter(c => c.status === 'REJECTED');
    }

    if (filtered.length === 0) {
      container.innerHTML = `<div class="p-6 text-center text-xs font-mono text-yds-ink-400">등록된 청구서가 없습니다.<br>우측에서 새 청구서를 작성하세요.</div>`;
      return;
    }

    container.innerHTML = filtered.map(c => {
      const meta = statusMeta(c.status);
      const isSelected = activeClaim && activeClaim.id === c.id;
      const firstItem = (c.items && c.items[0])
        ? `${c.items[0].codeLabel || ''}${c.items[0].detail ? ' - ' + c.items[0].detail : ''}`
        : '항목 없음';
      const extraCount = (c.items && c.items.length > 1) ? ` 외 ${c.items.length - 1}건` : '';

      return `
        <button onclick="window.ClaimsUI.selectClaim('${c.id}')" class="w-full text-left p-3 rounded-xl border transition-all ${isSelected ? 'bg-yds-pineTeal-50/70 border-yds-pineTeal-500 shadow-xs' : 'bg-white hover:bg-yds-canvas border-yds-border'}">
          <div class="flex items-center justify-between gap-2 mb-1">
            <span class="text-[11px] font-mono text-yds-ink-500">${c.claimDate || ''}</span>
            <span class="px-2 py-0.5 text-[10px] font-mono font-semibold rounded border ${meta.cls}">${meta.label}</span>
          </div>
          <div class="text-xs font-bold text-yds-ink-900 truncate">${firstItem}${extraCount}</div>
          <div class="flex items-center justify-between mt-2">
            <span class="text-[11px] font-mono text-yds-ink-500">${c.departmentName || '유년'}${c.departmentType || '부'}</span>
            <span class="text-xs font-mono font-bold text-yds-pineTeal-700">${Number(c.totalAmount || 0).toLocaleString()}원</span>
          </div>
          <div class="grid grid-cols-3 gap-1 mt-2 pt-2 border-t border-yds-border/60 text-[10px] font-mono text-center">
            <span class="${c.accountantApprovedAt ? 'text-emerald-700 font-bold' : 'text-yds-ink-400'}">회계:${c.accountantName || '-'}</span>
            <span class="${c.directorApprovedAt ? 'text-emerald-700 font-bold' : 'text-yds-ink-400'}">부장:${c.directorName || '-'}</span>
            <span class="${c.ministerApprovedAt ? 'text-emerald-700 font-bold' : 'text-yds-ink-400'}">원장:${c.ministerName || '-'}</span>
          </div>
        </button>
      `;
    }).join('');
  }

  function selectClaim(id) {
    const found = claimsList.find(c => c.id === id);
    if (!found) return;
    activeClaim = JSON.parse(JSON.stringify(found));
    renderClaimsList();
    renderClaimWorkspace();
  }

  function newClaim() {
    const yearEl = document.getElementById('claimYearSelect');
    const year = yearEl ? Number(yearEl.value) : CURRENT_YEAR;
    if (isPastYearLocal(year)) {
      return alert(`${year}년은 지난 연도이므로 새 청구서를 작성할 수 없습니다.`);
    }
    activeClaim = createEmptyClaim(year);
    renderClaimsList();
    renderClaimWorkspace();
  }

  function getBudgetOptionsHtml(selectedCode) {
    const allItems = (budgetSummaryCache && Array.isArray(budgetSummaryCache.items))
      ? budgetSummaryCache.items
      : [];
    const availItems = getAvailableBudgetItems();

    if (allItems.length === 0) {
      return `<option value="${selectedCode || 'F02'}">[${selectedCode || 'F02'}] 예산과목</option>`;
    }

    const opts = availItems.map(it => {
      const sel = it.code === selectedCode ? 'selected' : '';
      const rem = Number(it.remaining || 0).toLocaleString();
      const pct = formatRemainingPct(it);
      return `<option value="${it.code}" ${sel}>[${it.code}] ${it.codeLabel} (잔여: ${rem}원 · ${pct})</option>`;
    });

    // 기존 저장된 청구서가 이미 잔액 소진된 과목을 선택하고 있으면 드롭다운 선택값 유지를 위해 해당 항목만 보존
    if (selectedCode && !availItems.some(it => it.code === selectedCode)) {
      const matched = allItems.find(it => it.code === selectedCode);
      if (matched) {
        const rem = Number(matched.remaining || 0).toLocaleString();
        const pct = formatRemainingPct(matched);
        opts.unshift(`<option value="${matched.code}" selected>[${matched.code}] ${matched.codeLabel} (잔여: ${rem}원 · ${pct} · 잔액없음)</option>`);
      }
    }

    if (opts.length === 0) {
      return `<option value="">잔여 예산이 남은 과목이 없습니다</option>`;
    }
    return opts.join('');
  }

  function renderClaimWorkspace() {
    if (!activeClaim) return;
    const readOnly = isPastYearLocal(activeClaim.fiscalYear) || isPastYearLocal(activeClaim.claimDate);
    const meta = statusMeta(activeClaim.status);

    // Status banner
    const badgeEl = document.getElementById('claimActiveStatusBadge');
    if (badgeEl) {
      badgeEl.className = `px-2.5 py-1 text-xs font-mono font-bold rounded-md border ${meta.cls}`;
      badgeEl.innerText = meta.label + (readOnly ? ' · 읽기전용' : '');
    }

    // Form fields
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) { el.value = v ?? ''; el.disabled = readOnly; }
    };
    setVal('claimDateInput', activeClaim.claimDate);
    setVal('claimReceiptDateInput', activeClaim.receiptDate);
    activeClaim.departmentGroup = activeClaim.departmentGroup || '교육';
    activeClaim.departmentName = activeClaim.departmentName || '유년';
    activeClaim.departmentType = '부';
    const deptSel = document.getElementById('claimDeptSelect');
    if (deptSel) {
      const curVal = `${activeClaim.departmentGroup}|${activeClaim.departmentName}`;
      if (!Array.from(deptSel.options).some(o => o.value === curVal)) {
        deptSel.insertAdjacentHTML('beforeend', `<option value="${curVal}">${activeClaim.departmentGroup}사역원 · ${activeClaim.departmentName}부</option>`);
      }
      deptSel.value = curVal;
      deptSel.disabled = readOnly;
    }
    setVal('claimOfficerInput', activeClaim.disbursementOfficer || '');
    setVal('claimBankNameInput', activeClaim.bankName || '');
    setVal('claimBankAccountInput', activeClaim.bankAccount || '');

    // Disable action buttons in read-only
    ['btnSaveClaim', 'btnAddClaimItem', 'btnDeleteClaim'].forEach(id => {
      const b = document.getElementById(id);
      if (b) b.disabled = readOnly || (id === 'btnDeleteClaim' && !activeClaim.id);
    });
    const excelBtn = document.getElementById('btnExportClaimExcel');
    if (excelBtn) excelBtn.disabled = !activeClaim.id;

    renderClaimItemsEditor(readOnly);
    renderApprovalPanel(readOnly);
    renderA4PrintSheet();
  }

  function renderClaimItemsEditor(readOnly) {
    const tbody = document.getElementById('claimItemsEditorBody');
    if (!tbody || !activeClaim) return;

    const items = activeClaim.items || [];
    tbody.innerHTML = items.map((it, idx) => `
      <tr class="border-b border-yds-border">
        <td class="py-2 px-2">
          <select ${readOnly ? 'disabled' : ''} onchange="window.ClaimsUI.updateItem(${idx}, 'code', this.value)" class="w-full bg-white border border-yds-borderStrong rounded px-2 py-1 text-xs font-sans">
            ${getBudgetOptionsHtml(it.code)}
          </select>
        </td>
        <td class="py-2 px-2">
          <input type="text" ${readOnly ? 'disabled' : ''} value="${it.detail || ''}" onchange="window.ClaimsUI.updateItem(${idx}, 'detail', this.value)" placeholder="세부 적요 (예: 가방구입)" class="w-full bg-white border border-yds-borderStrong rounded px-2 py-1 text-xs">
        </td>
        <td class="py-2 px-1.5">
          <input type="number" ${readOnly ? 'disabled' : ''} value="${it.quantity ?? ''}" oninput="window.ClaimsUI.updateItem(${idx}, 'quantity', this.value)" placeholder="-" class="w-16 bg-white border border-yds-borderStrong rounded px-1.5 py-1 text-xs text-center font-mono">
        </td>
        <td class="py-2 px-1.5">
          <input type="number" ${readOnly ? 'disabled' : ''} value="${it.unitPrice ?? ''}" oninput="window.ClaimsUI.updateItem(${idx}, 'unitPrice', this.value)" placeholder="-" class="w-24 bg-white border border-yds-borderStrong rounded px-1.5 py-1 text-xs text-right font-mono">
        </td>
        <td class="py-2 px-1.5">
          <input type="number" ${readOnly ? 'disabled' : ''} value="${Number(it.amount) || 0}" oninput="window.ClaimsUI.updateItem(${idx}, 'amount', this.value)" class="w-28 bg-white border border-yds-borderStrong rounded px-2 py-1 text-xs text-right font-mono font-bold text-yds-pineTeal-700">
        </td>
        <td class="py-2 px-1 text-center">
          ${readOnly ? '' : `<button onclick="window.ClaimsUI.removeItem(${idx})" class="text-yds-ink-400 hover:text-rose-600 p-1" title="행 삭제"><i data-lucide="x" class="w-3.5 h-3.5"></i></button>`}
        </td>
      </tr>
    `).join('');

    recalcClaimTotal();
    if (window.lucide) lucide.createIcons();
  }

  function recalcClaimTotal() {
    if (!activeClaim) return;
    const total = (activeClaim.items || []).reduce((s, it) => s + (Number(it.amount) || 0), 0);
    activeClaim.totalAmount = total;
    const totEl = document.getElementById('claimEditorTotalText');
    if (totEl) {
      totEl.innerText = `${total.toLocaleString()}원 (${numberToKoreanCurrency(total)}원정)`;
    }
  }

  function updateItem(idx, field, val) {
    if (!activeClaim || !activeClaim.items[idx]) return;
    const it = activeClaim.items[idx];
    if (field === 'code') {
      it.code = val;
      const found = (budgetSummaryCache && budgetSummaryCache.items || []).find(b => b.code === val);
      if (found) it.codeLabel = found.codeLabel;
    } else if (field === 'quantity' || field === 'unitPrice') {
      it[field] = val === '' ? '' : Number(val);
      const q = Number(it.quantity);
      const u = Number(it.unitPrice);
      if (q > 0 && u > 0) it.amount = Math.round(q * u);
    } else if (field === 'amount') {
      it.amount = Number(val) || 0;
    } else {
      it[field] = val;
    }
    recalcClaimTotal();
    renderA4PrintSheet();
    if (field === 'quantity' || field === 'unitPrice') {
      const readOnly = isPastYearLocal(activeClaim.fiscalYear);
      // update amount input directly without losing focus
      const rows = document.querySelectorAll('#claimItemsEditorBody tr');
      if (rows[idx]) {
        const amtInput = rows[idx].querySelectorAll('input')[3];
        if (amtInput && !readOnly) amtInput.value = it.amount;
      }
    }
  }

  function addItem() {
    if (!activeClaim || isPastYearLocal(activeClaim.fiscalYear)) return;
    const defaultItem = getAvailableBudgetItems()[0] || { code: 'F02', codeLabel: '교재/공과' };
    activeClaim.items.push({ code: defaultItem.code, codeLabel: defaultItem.codeLabel, detail: '', quantity: '', unitPrice: '', amount: 0 });
    renderClaimItemsEditor(false);
    renderA4PrintSheet();
  }

  function removeItem(idx) {
    if (!activeClaim || isPastYearLocal(activeClaim.fiscalYear)) return;
    if (activeClaim.items.length <= 1) return alert('최소 1개 이상의 청구 항목이 필요합니다.');
    activeClaim.items.splice(idx, 1);
    renderClaimItemsEditor(false);
    renderA4PrintSheet();
  }

  function syncHeaderField(field, val) {
    if (!activeClaim) return;
    activeClaim[field] = val;
    if (field === 'claimDate' && val) {
      activeClaim.fiscalYear = Number(String(val).slice(0, 4)) || activeClaim.fiscalYear;
    }
    renderA4PrintSheet();
  }

  async function saveClaim(silent = false) {
    if (!activeClaim) return null;
    if (isPastYearLocal(activeClaim.fiscalYear) || isPastYearLocal(activeClaim.claimDate)) {
      alert('지난 연도 청구서는 저장하거나 수정할 수 없습니다.');
      return null;
    }
    recalcClaimTotal();
    const method = activeClaim.id ? 'PUT' : 'POST';
    const url = activeClaim.id ? `/api/claims/${activeClaim.id}` : '/api/claims';
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(activeClaim)
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      alert(json.error || '청구서 저장에 실패했습니다.');
      return null;
    }
    activeClaim = json.data;
    if (!silent) alert('청구서가 저장되었습니다.');
    await loadClaims();
    return activeClaim;
  }

  async function deleteClaim() {
    if (!activeClaim || !activeClaim.id) return;
    if (isPastYearLocal(activeClaim.fiscalYear)) return alert('지난 연도 청구서는 삭제할 수 없습니다.');
    if (!confirm('이 청구서를 삭제하시겠습니까?')) return;
    const res = await fetch(`/api/claims/${activeClaim.id}`, { method: 'DELETE' });
    const json = await res.json();
    if (!res.ok || !json.success) return alert(json.error || '삭제 실패');
    activeClaim = null;
    await loadClaims();
  }

  function initSignatureCanvas() {
    const canvas = document.getElementById('signatureCanvas');
    if (!canvas || sigPadState.initialized) return;
    sigPadState.initialized = true;
    const ctx = canvas.getContext('2d');
    ctx.lineWidth = 3.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0f172a';

    const getPos = (e) => {
      const rect = canvas.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      return {
        x: ((clientX - rect.left) / rect.width) * canvas.width,
        y: ((clientY - rect.top) / rect.height) * canvas.height
      };
    };

    const start = (e) => {
      e.preventDefault();
      sigPadState.drawing = true;
      sigPadState.hasStrokes = true;
      const p = getPos(e);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
    };
    const move = (e) => {
      if (!sigPadState.drawing) return;
      e.preventDefault();
      const p = getPos(e);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    };
    const end = () => { sigPadState.drawing = false; };

    canvas.addEventListener('pointerdown', start);
    canvas.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    canvas.addEventListener('touchstart', start, { passive: false });
    canvas.addEventListener('touchmove', move, { passive: false });
    canvas.addEventListener('touchend', end);
  }

  function clearSignatureCanvas() {
    const canvas = document.getElementById('signatureCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    sigPadState.hasStrokes = false;
  }

  async function openSignatureModal(role) {
    if (!activeClaim) return;
    if (isPastYearLocal(activeClaim.fiscalYear)) return alert('지난 연도 청구서는 결재할 수 없습니다.');
    if (!activeClaim.id) {
      const saved = await saveClaim(true);
      if (!saved) return;
    }
    initSignatureCanvas();
    clearSignatureCanvas();
    sigPadState.role = role;

    const titles = { accountant: '1단계 · 담당회계 자필 서명', director: '2단계 · 부장 자필 서명', minister: '3단계 · 사역원장 자필 서명' };
    const titleEl = document.getElementById('sigModalTitle');
    if (titleEl) titleEl.innerText = titles[role] || '자필 전자서명';

    const pinRequired = (role === 'accountant' && approvalPinStatus.accountantSet)
      || (role === 'director' && approvalPinStatus.directorSet)
      || (role === 'minister' && approvalPinStatus.ministerSet);
    const pinGroup = document.getElementById('sigPinGroup');
    const pinInput = document.getElementById('sigModalPinInput');
    if (pinGroup) pinGroup.classList.toggle('hidden', !pinRequired);
    if (pinInput) pinInput.value = '';

    const modal = document.getElementById('claimSignatureModal');
    if (modal) modal.classList.remove('hidden');
  }

  function closeSignatureModal() {
    const modal = document.getElementById('claimSignatureModal');
    if (modal) modal.classList.add('hidden');
  }

  async function submitSignatureApproval() {
    if (!activeClaim || !sigPadState.role) return;
    if (!sigPadState.hasStrokes) return alert('서명란에 자필 서명을 작성해주세요.');
    const canvas = document.getElementById('signatureCanvas');
    const signatureData = canvas ? canvas.toDataURL('image/png') : '';
    const role = sigPadState.role;
    const pinRequired = (role === 'accountant' && approvalPinStatus.accountantSet)
      || (role === 'director' && approvalPinStatus.directorSet)
      || (role === 'minister' && approvalPinStatus.ministerSet);
    const pin = document.getElementById('sigModalPinInput')?.value.trim() || '';
    if (pinRequired && !pin) return alert('설정된 결재자 PIN을 입력해주세요.');

    const res = await fetch(`/api/claims/${activeClaim.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, signatureData, pin })
    });
    const json = await res.json();
    if (!res.ok || !json.success) return alert(json.error || '결재 처리 실패');
    activeClaim = json.data;
    closeSignatureModal();
    await loadClaims();
  }

  async function approveStep(role) {
    if (!activeClaim) return;
    if (isPastYearLocal(activeClaim.fiscalYear)) return alert('지난 연도 청구서는 결재할 수 없습니다.');
    if (role !== 'submit') return openSignatureModal(role);
    if (!activeClaim.id) {
      const saved = await saveClaim(true);
      if (!saved) return;
    }
    const res = await fetch(`/api/claims/${activeClaim.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'submit' })
    });
    const json = await res.json();
    if (!res.ok || !json.success) return alert(json.error || '결재 상신 실패');
    activeClaim = json.data;
    await loadClaims();
  }

  async function rejectClaim(role = '') {
    if (!activeClaim || !activeClaim.id) return;
    if (isPastYearLocal(activeClaim.fiscalYear)) return alert('지난 연도 청구서는 반려할 수 없습니다.');
    const pinEl = role ? document.getElementById(`signerPinInput_${role}`) : null;
    let pin = pinEl ? pinEl.value.trim() : '';
    const needPin = (role === 'accountant' && approvalPinStatus.accountantSet)
      || (role === 'director' && approvalPinStatus.directorSet)
      || (role === 'minister' && approvalPinStatus.ministerSet)
      || (!role && (approvalPinStatus.accountantSet || approvalPinStatus.directorSet || approvalPinStatus.ministerSet));
    if (needPin && !pin) {
      pin = prompt('반려하려면 결재자 PIN을 입력해주세요:') || '';
      if (!pin.trim()) return;
    }
    const reason = prompt('반려 사유를 입력해주세요:', activeClaim.rejectReason || '내용 보완 필요');
    if (reason === null) return;
    const res = await fetch(`/api/claims/${activeClaim.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, pin: pin.trim(), reason })
    });
    const json = await res.json();
    if (!res.ok || !json.success) return alert(json.error || '반려 처리 실패');
    activeClaim = json.data;
    await loadClaims();
  }

  async function syncClaimToLedger(mode = 'income') {
    if (!activeClaim || !activeClaim.id) return;
    if (isPastYearLocal(activeClaim.fiscalYear)) return alert('지난 연도 청구서는 반영할 수 없습니다.');
    if (activeClaim.status !== 'APPROVED') return alert('최종 승인 완료된 청구서만 장부에 반영할 수 있습니다.');
    if (activeClaim.ledgerSyncedAt) return alert('이미 장부에 반영된 청구서입니다.');

    const msg = mode === 'both'
      ? `이 청구서 금액(${Number(activeClaim.totalAmount || 0).toLocaleString()}원)을 '수입·찬조(A01 청구액)'에 등록하고, 청구 항목 ${activeClaim.items.length}건을 '지출·영수증'에도 일괄 생성할까요?`
      : `이 청구서 금액(${Number(activeClaim.totalAmount || 0).toLocaleString()}원)을 '수입·찬조(A01 청구액)'에 자동 등록할까요?`;
    if (!confirm(msg)) return;

    const res = await fetch(`/api/claims/${activeClaim.id}/sync-ledger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode })
    });
    const json = await res.json();
    if (!res.ok || !json.success) return alert(json.error || '장부 반영 실패');
    activeClaim = json.data;

    if (typeof window.loadReceiptsFromDB === 'function') await window.loadReceiptsFromDB();
    if (typeof window.loadIncomeData === 'function') await window.loadIncomeData();
    await loadClaims();
    alert(mode === 'both'
      ? `장부 반영 완료: 수입 1건 및 지출 정산 ${json.createdExpenseCount || 0}건이 등록되었습니다.`
      : '장부 반영 완료: 수입·찬조(A01 청구액)에 등록되었습니다.');
  }

  function renderApprovalPanel(readOnly) {
    const panel = document.getElementById('claimApprovalPanel');
    if (!panel || !activeClaim) return;

    const steps = [
      { key: 'accountant', title: '1단계 · 담당회계', name: activeClaim.accountantName, sig: activeClaim.accountantSignature, at: activeClaim.accountantApprovedAt, activeOn: ['DRAFT', 'PENDING_ACCOUNTANT'] },
      { key: 'director', title: '2단계 · 부장', name: activeClaim.directorName, sig: activeClaim.directorSignature, at: activeClaim.directorApprovedAt, activeOn: ['PENDING_DIRECTOR'] },
      { key: 'minister', title: '3단계 · 사역원장', name: activeClaim.ministerName, sig: activeClaim.ministerSignature, at: activeClaim.ministerApprovedAt, activeOn: ['PENDING_MINISTER'] }
    ];

    const rejectBanner = activeClaim.status === 'REJECTED'
      ? `<div class="mb-3 p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700 font-mono">반려 사유: ${activeClaim.rejectReason || '-'}</div>`
      : '';

    const refreshBtn = `<button onclick="window.ClaimsUI.loadClaims()" class="px-2.5 py-1.5 text-xs font-mono rounded-lg bg-white hover:bg-yds-canvas text-yds-ink-700 border border-yds-borderStrong">서명 현황 새로고침</button>`;
    const submitBtn = (!readOnly && (activeClaim.status === 'DRAFT' || activeClaim.status === 'REJECTED'))
      ? `<button onclick="window.ClaimsUI.approveStep('submit')" class="px-3 py-1.5 text-xs font-semibold rounded-lg bg-yds-pineTeal-600 hover:bg-yds-pineTeal-700 text-white font-mono">결재 상신하기</button>`
      : '';
    const syncBar = activeClaim.status === 'APPROVED'
      ? (activeClaim.ledgerSyncedAt
          ? `<span class="px-2.5 py-1 text-xs font-mono font-bold rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-300">장부 반영 완료 (${String(activeClaim.ledgerSyncedAt).slice(0, 10)})</span>`
          : (!readOnly ? `
              <button onclick="window.ClaimsUI.syncClaimToLedger('income')" class="px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-mono">장부 반영 (수입 A01)</button>
              <button onclick="window.ClaimsUI.syncClaimToLedger('both')" class="px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-mono">장부 반영 (수입+지출 정산)</button>
            ` : ''))
      : '';
    const submitBar = `<div class="mb-3 flex flex-wrap items-center justify-end gap-2">${syncBar}${refreshBtn}${submitBtn}</div>`;

    panel.innerHTML = rejectBanner + submitBar + `<div class="grid grid-cols-1 sm:grid-cols-3 gap-3">` + steps.map(s => {
      const done = Boolean(s.at);
      const isCurrent = s.activeOn.includes(activeClaim.status);
      return `
        <div class="p-3 rounded-xl border ${done ? 'bg-emerald-50/50 border-emerald-300' : (isCurrent ? 'bg-amber-50/40 border-amber-300' : 'bg-yds-canvas border-yds-border')}">
          <div class="flex items-center justify-between mb-2">
            <span class="text-xs font-bold font-mono text-yds-ink-800">${s.title}</span>
            ${done
              ? `<span class="px-2 py-0.5 text-[10px] font-mono font-bold rounded-full bg-emerald-600 text-white">승인완료</span>`
              : `<span class="px-2 py-0.5 text-[10px] font-mono rounded-full bg-white border border-yds-border text-yds-ink-500">${isCurrent ? '결재대기' : '대기'}</span>`}
          </div>
          ${done ? `
            <div class="flex items-center justify-between py-1">
              <div class="inline-flex items-center gap-2">
                ${s.sig
                  ? `<img src="${s.sig}" alt="자필서명" class="h-10 w-20 object-contain bg-white border border-emerald-200 rounded px-1">`
                  : `<span class="w-9 h-9 rounded-full border-2 border-rose-600 text-rose-700 font-bold text-xs flex items-center justify-center leading-tight">${s.name}</span>`}
                <div class="text-[11px] font-mono text-yds-ink-600">${String(s.at).slice(0, 16).replace('T', ' ')}</div>
              </div>
            </div>
          ` : `
            <div class="space-y-1.5">
              <div class="flex items-center gap-1.5">
                <button ${readOnly ? 'disabled' : ''} onclick="window.ClaimsUI.approveStep('${s.key}')" class="flex-1 px-2.5 py-2 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-40 flex items-center justify-center gap-1.5">
                  <span>자필 서명하여 승인</span>
                </button>
                ${activeClaim.id && !readOnly ? `<button onclick="window.ClaimsUI.rejectClaim('${s.key}')" class="px-2.5 py-2 text-xs rounded-lg bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 shrink-0">반려</button>` : ''}
              </div>
              <button ${readOnly ? 'disabled' : ''} onclick="window.ClaimsUI.requestSignLink('${s.key}')" class="w-full px-2.5 py-1.5 text-[11px] font-mono font-semibold rounded-lg bg-white hover:bg-yds-ivory text-yds-pineTeal-700 border border-yds-pineTeal-300 disabled:opacity-40">
                서명요청 링크 복사
              </button>
            </div>
          `}
        </div>
      `;
    }).join('') + `</div>`;
  }

  function setPrintSize(size) {
    if (size === 'half' || size === 'quarter' || size === 'a4') {
      printSize = size;
      renderA4PrintSheet();
    }
  }

  function applyPrintPageStyle() {
    let styleEl = document.getElementById('claimDynamicPageStyle');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'claimDynamicPageStyle';
      document.head.appendChild(styleEl);
    }
    if (printSize === 'quarter') {
      styleEl.textContent = '@media print { @page { size: A6 portrait; margin: 5mm; } }';
    } else if (printSize === 'half') {
      styleEl.textContent = '@media print { @page { size: A5 portrait; margin: 7mm; } }';
    } else {
      styleEl.textContent = '@media print { @page { size: A4 portrait; margin: 12mm; } }';
    }
  }

  function renderA4PrintSheet() {
    const sheet = document.getElementById('claimA4PrintSheet');
    if (!sheet || !activeClaim) return;

    applyPrintPageStyle();
    const isQuarter = printSize === 'quarter';
    const isHalf = printSize === 'half';

    const cfg = isQuarter
      ? {
          wrapCls: 'max-w-[396px] p-3.5 text-[10px]',
          titleCls: 'text-base tracking-[0.35em] mb-2.5',
          sigH: 'h-10',
          lblPy: 'py-0.5 text-[9.5px]',
          churchCls: 'text-[10.5px] p-1',
          rowH: 'h-6 text-[10px]',
          minRows: 5,
          padCell: 'px-2 py-1',
          boxPad: 'px-2.5 py-1.5',
          amtCls: 'text-xs',
          signMinH: 'min-h-[56px] p-1.5 text-[10px]',
          stampImgCls: 'max-h-8 max-w-full object-contain mx-auto',
          footerCls: 'mt-1 text-[10px]',
        }
      : isHalf
        ? {
            wrapCls: 'max-w-[540px] p-5 text-[11px]',
            titleCls: 'text-xl tracking-[0.45em] mb-3.5',
            sigH: 'h-12',
            lblPy: 'py-1 text-[10.5px]',
            churchCls: 'text-xs p-1.5',
            rowH: 'h-7 text-[11px]',
            minRows: 6,
            padCell: 'px-2.5 py-1.5',
            boxPad: 'px-3 py-2',
            amtCls: 'text-sm',
            signMinH: 'min-h-[70px] p-2 text-[11px]',
            stampImgCls: 'max-h-10 max-w-full object-contain mx-auto',
            footerCls: 'mt-1.5 text-[11px]',
          }
        : {
            wrapCls: 'max-w-[794px] p-6 sm:p-8 text-xs sm:text-sm',
            titleCls: 'text-2xl sm:text-3xl tracking-[0.5em] mb-5',
            sigH: 'h-16',
            lblPy: 'py-1',
            churchCls: 'text-xs sm:text-sm p-2',
            rowH: 'h-8',
            minRows: 7,
            padCell: 'px-3 py-2',
            boxPad: 'px-4 py-2.5',
            amtCls: 'text-base',
            signMinH: 'min-h-[88px] p-3',
            stampImgCls: 'max-h-14 max-w-full object-contain mx-auto',
            footerCls: 'mt-2 text-xs',
          };

    const total = Number(activeClaim.totalAmount) || 0;
    const korAmt = numberToKoreanCurrency(total);
    const items = Array.isArray(activeClaim.items) ? activeClaim.items : [];
    const minRows = Math.max(cfg.minRows, items.length);

    let rowsHtml = '';
    for (let i = 0; i < minRows; i++) {
      const it = items[i];
      const desc = it ? (it.codeLabel ? `${it.codeLabel}${it.detail ? ' - ' + it.detail : ''}` : (it.detail || '')) : '';
      const qty = it && it.quantity ? Number(it.quantity).toLocaleString() : '';
      const up = it && it.unitPrice ? Number(it.unitPrice).toLocaleString() : '';
      const amt = it && (Number(it.amount) || 0) > 0 ? Number(it.amount).toLocaleString() : (it && desc ? '0' : '');
      rowsHtml += `
        <tr class="${cfg.rowH} border-t border-slate-800">
          <td class="px-2 text-left border-r border-slate-800">${desc}</td>
          <td class="px-1.5 text-center border-r border-slate-800 font-mono">${qty}</td>
          <td class="px-1.5 text-right border-r border-slate-800 font-mono">${up}</td>
          <td class="px-2 text-right font-mono font-semibold">${amt}</td>
        </tr>
      `;
    }

    const stamp = (name, sig, at) => {
      if (sig && /^data:image\//.test(sig)) {
        return `<img src="${sig}" alt="자필서명" class="${cfg.stampImgCls}">`;
      }
      return name
        ? `<div class="flex flex-col items-center justify-center leading-tight">
             <span class="font-bold text-slate-900">${name}</span>
             ${at ? `<span class="mt-0.5 px-1 border border-rose-600 text-rose-700 rounded-full text-[8px] font-mono">전자결재</span>` : ''}
           </div>`
        : '';
    };

    sheet.innerHTML = `
      <div class="bg-white text-slate-900 border border-slate-300 rounded-xl shadow-xs mx-auto font-sans ${cfg.wrapCls}">
        <h2 class="font-extrabold text-center ${cfg.titleCls}">청 구 서</h2>
        <div class="border-2 border-slate-900">
          <!-- 상단 결재 / 교회 / 지출원: 고정 폭 table 격자로 줄맞춤 100% 일치 -->
          <table class="w-full border-collapse table-fixed border-b border-slate-900">
            <colgroup>
              <col style="width:16%;">
              <col style="width:16%;">
              <col style="width:16%;">
              <col style="width:36%;">
              <col style="width:16%;">
            </colgroup>
            <tbody>
              <tr class="border-b border-slate-900 font-bold text-center bg-slate-50/40">
                <td colspan="3" class="border-r border-slate-900 ${cfg.lblPy} tracking-[0.35em]">결 재</td>
                <td rowspan="3" class="border-r border-slate-900 text-center align-middle font-bold leading-snug ${cfg.churchCls}">
                  <div>${activeClaim.fiscalYear || CURRENT_YEAR} 년도</div>
                  <div class="tracking-widest mt-0.5">수원 서부교회</div>
                  <div class="mt-0.5">일반회계</div>
                </td>
                <td rowspan="2" class="${cfg.lblPy} align-middle bg-slate-50/40">지출원</td>
              </tr>
              <tr class="border-b border-slate-900 font-bold text-center whitespace-nowrap">
                <td class="border-r border-slate-900 ${cfg.lblPy}">담당회계</td>
                <td class="border-r border-slate-900 ${cfg.lblPy}">부 장</td>
                <td class="border-r border-slate-900 ${cfg.lblPy}">사역원장</td>
              </tr>
              <tr class="${cfg.sigH} text-center align-middle">
                <td class="border-r border-slate-900 p-1">${stamp(activeClaim.accountantName, activeClaim.accountantSignature, activeClaim.accountantApprovedAt)}</td>
                <td class="border-r border-slate-900 p-1">${stamp(activeClaim.directorName, activeClaim.directorSignature, activeClaim.directorApprovedAt)}</td>
                <td class="border-r border-slate-900 p-1">${stamp(activeClaim.ministerName, activeClaim.ministerSignature, activeClaim.ministerApprovedAt)}</td>
                <td class="p-1 font-medium">${activeClaim.disbursementOfficer || ''}</td>
              </tr>
            </tbody>
          </table>

          <!-- 청구부서 (선택된 사역원·부서 동적 반영, '부' 고정) -->
          <div class="border-b border-slate-900 ${cfg.padCell} font-bold text-center">
            청구부서 : ( <span class="px-2">${activeClaim.departmentGroup || '교육'}</span> )사역원 ( <span class="px-2">${activeClaim.departmentName || '유년'}</span> )부
          </div>

          <!-- 일금 & 입금계좌 -->
          <div class="border-b border-slate-900 ${cfg.padCell}">
            <div class="border border-slate-900 ${cfg.boxPad} flex flex-wrap items-center justify-between gap-1 max-w-md mx-auto">
              <span class="font-bold">일금 :</span>
              <span class="font-mono font-bold ${cfg.amtCls}">${total.toLocaleString()} <span class="text-[0.8em] font-sans font-normal">(${korAmt})</span></span>
              <span class="font-bold">원정</span>
            </div>
            <div class="mt-1.5 px-1 font-medium">
              입금계좌 : <span class="font-mono">${activeClaim.bankName || ''} ${activeClaim.bankAccount || ''}</span>
            </div>
          </div>

          <!-- 청구합니다 / 영수합니다 -->
          <div class="grid grid-cols-2 border-b border-slate-900 text-center">
            <div class="border-r border-slate-900 flex flex-col justify-between ${cfg.signMinH}">
              <div class="font-bold">위 금액을 다음과 같이 청구합니다</div>
              <div class="font-mono mt-2">${formatDotDate(activeClaim.claimDate)}</div>
            </div>
            <div class="flex flex-col justify-between ${cfg.signMinH}">
              <div class="font-bold">위 금액을 정히 영수합니다</div>
              <div class="font-mono mt-2">${formatDotDate(activeClaim.receiptDate)}</div>
            </div>
          </div>

          <!-- 청구내용 -->
          <div class="border-b border-slate-900 py-1 text-center font-bold tracking-[0.45em] bg-slate-50">청 구 내 용</div>
          <table class="w-full border-collapse">
            <thead>
              <tr class="${cfg.rowH} font-bold text-center bg-slate-50/50">
                <th class="border-r border-slate-800 w-[52%]">적 요</th>
                <th class="border-r border-slate-800 w-[12%]">수 량</th>
                <th class="border-r border-slate-800 w-[16%]">단 가</th>
                <th class="w-[20%]">금 액</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>
        <div class="${cfg.footerCls} font-semibold text-slate-700">* 결재란에 성명을 써주시면 감사하겠습니다</div>
      </div>
    `;
  }

  function printClaimA4() {
    renderA4PrintSheet();
    window.print();
  }

  async function loadExcelJSBrowser() {
    if (window.ExcelJS) return window.ExcelJS;
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js';
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
    return window.ExcelJS;
  }

  async function loadJSZipBrowser() {
    if (window.JSZip) return window.JSZip;
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
    return window.JSZip;
  }

  async function buildClaimWorkbook(ExcelJS, claim) {
    const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('청구서', {
        pageSetup: { paperSize: printSize === 'a4' ? 9 : 11, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 1 }
      });
      ws.columns = [{ width: 15 }, { width: 15 }, { width: 15 }, { width: 12 }, { width: 14 }, { width: 18 }];
      const thin = { style: 'thin', color: { argb: 'FF1E293B' } };
      const med = { style: 'medium', color: { argb: 'FF0F172A' } };
      ws.mergeCells('A1:F1');
      ws.getCell('A1').value = '청   구   서';
      ws.getCell('A1').font = { name: '맑은 고딕', size: 22, bold: true };
      ws.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(1).height = 42;
      ws.mergeCells('A2:C2');
      ws.getCell('A2').value = '결   재';
      ws.getCell('A2').font = { name: '맑은 고딕', size: 11, bold: true };
      ws.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.mergeCells('D2:E4');
      const yr = claim.fiscalYear || CURRENT_YEAR;
      ws.getCell('D2').value = `${yr} 년도\n수원\n서부교회\n일반회계`;
      ws.getCell('D2').font = { name: '맑은 고딕', size: 11, bold: true };
      ws.getCell('D2').alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      ws.getCell('F2').value = '지출원';
      ws.getCell('F2').font = { name: '맑은 고딕', size: 11, bold: true };
      ws.getCell('F2').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.mergeCells('F3:F4');
      ws.getCell('F3').value = claim.disbursementOfficer || '';
      ws.getCell('F3').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getCell('A3').value = '담당회계';
      ws.getCell('B3').value = '부장';
      ws.getCell('C3').value = '사역원장';
      ['A3', 'B3', 'C3'].forEach(a => {
        ws.getCell(a).font = { name: '맑은 고딕', size: 10, bold: true };
        ws.getCell(a).alignment = { horizontal: 'center', vertical: 'middle' };
      });
      const sigEntries = [
        { col: 0, cell: 'A4', sig: claim.accountantSignature, name: claim.accountantName, at: claim.accountantApprovedAt },
        { col: 1, cell: 'B4', sig: claim.directorSignature, name: claim.directorName, at: claim.directorApprovedAt },
        { col: 2, cell: 'C4', sig: claim.ministerSignature, name: claim.ministerName, at: claim.ministerApprovedAt }
      ];
      sigEntries.forEach(s => {
        if (s.sig && /^data:image\/png;base64,/.test(s.sig)) {
          const imgId = wb.addImage({ base64: s.sig.split(',')[1], extension: 'png' });
          ws.addImage(imgId, { tl: { col: s.col + 0.12, row: 3.1 }, ext: { width: 88, height: 42 }, editAs: 'oneCell' });
          ws.getCell(s.cell).value = '';
        } else {
          ws.getCell(s.cell).value = s.name ? `${s.name}\n${s.at ? '(승인)' : ''}` : '';
        }
        ws.getCell(s.cell).font = { name: '맑은 고딕', size: 10 };
        ws.getCell(s.cell).alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      });
      ws.getRow(2).height = 24; ws.getRow(3).height = 24; ws.getRow(4).height = 48;
      ws.mergeCells('A5:F5');
      ws.getCell('A5').value = `청구부서 : (  ${claim.departmentGroup || '교육'}  )사역원  (  ${claim.departmentName || '유년'}  )부`;
      ws.getCell('A5').font = { name: '맑은 고딕', size: 11, bold: true };
      ws.getCell('A5').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(5).height = 30;
      const total = Number(claim.totalAmount) || 0;
      ws.mergeCells('A6:F6');
      ws.getCell('A6').value = `일금 :   ${total.toLocaleString()}  (${numberToKoreanCurrency(total)})   원정`;
      ws.getCell('A6').font = { name: '맑은 고딕', size: 13, bold: true };
      ws.getCell('A6').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(6).height = 38;
      ws.mergeCells('A7:F7');
      ws.getCell('A7').value = `입금계좌 : ${claim.bankName || ''} ${claim.bankAccount || ''}`.trim();
      ws.getCell('A7').alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
      ws.getRow(7).height = 28;
      ws.mergeCells('A8:C8'); ws.getCell('A8').value = '위 금액을 다음과 같이 청구합니다';
      ws.getCell('A8').font = { name: '맑은 고딕', size: 10, bold: true }; ws.getCell('A8').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.mergeCells('D8:F8'); ws.getCell('D8').value = '위 금액을 정히 영수합니다';
      ws.getCell('D8').font = { name: '맑은 고딕', size: 10, bold: true }; ws.getCell('D8').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(8).height = 28;
      ws.mergeCells('A9:C9'); ws.getCell('A9').value = formatDotDate(claim.claimDate); ws.getCell('A9').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.mergeCells('D9:F9'); ws.getCell('D9').value = formatDotDate(claim.receiptDate); ws.getCell('D9').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(9).height = 36;
      ws.mergeCells('A10:F10'); ws.getCell('A10').value = '청   구   내   용';
      ws.getCell('A10').font = { name: '맑은 고딕', size: 11, bold: true }; ws.getCell('A10').alignment = { horizontal: 'center', vertical: 'middle' };
      ws.getRow(10).height = 26;
      ws.mergeCells('A11:C11'); ws.getCell('A11').value = '적   요'; ws.getCell('D11').value = '수 량'; ws.getCell('E11').value = '단 가'; ws.getCell('F11').value = '금 액';
      ['A11', 'D11', 'E11', 'F11'].forEach(a => { ws.getCell(a).font = { name: '맑은 고딕', size: 10, bold: true }; ws.getCell(a).alignment = { horizontal: 'center', vertical: 'middle' }; });
      ws.getRow(11).height = 24;
      const items = Array.isArray(claim.items) ? claim.items : [];
      const rowCount = Math.max(7, items.length);
      for (let i = 0; i < rowCount; i++) {
        const rIdx = 12 + i;
        ws.mergeCells(`A${rIdx}:C${rIdx}`);
        const it = items[i];
        if (it) {
          ws.getCell(`A${rIdx}`).value = it.codeLabel ? `${it.codeLabel}${it.detail ? ' - ' + it.detail : ''}` : (it.detail || '');
          ws.getCell(`D${rIdx}`).value = it.quantity ? Number(it.quantity) : '';
          ws.getCell(`E${rIdx}`).value = it.unitPrice ? Number(it.unitPrice) : '';
          ws.getCell(`F${rIdx}`).value = Number(it.amount) || 0;
          ws.getCell(`E${rIdx}`).numFmt = '#,##0'; ws.getCell(`F${rIdx}`).numFmt = '#,##0';
        }
        ws.getCell(`A${rIdx}`).alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
        ws.getCell(`D${rIdx}`).alignment = { horizontal: 'center', vertical: 'middle' };
        ws.getCell(`E${rIdx}`).alignment = { horizontal: 'right', vertical: 'middle' };
        ws.getCell(`F${rIdx}`).alignment = { horizontal: 'right', vertical: 'middle' };
        ws.getRow(rIdx).height = 26;
      }
      const lastDataRow = 11 + rowCount;
      for (let r = 2; r <= lastDataRow; r++) {
        for (let c = 1; c <= 6; c++) {
          ws.getCell(r, c).border = { top: r === 2 ? med : thin, bottom: r === lastDataRow ? med : thin, left: c === 1 ? med : thin, right: c === 6 ? med : thin };
        }
      }
      const noteRow = lastDataRow + 1;
      ws.mergeCells(`A${noteRow}:F${noteRow}`);
      ws.getCell(`A${noteRow}`).value = '* 결재란에 성명을 써주시면 감사하겠습니다';
      ws.getCell(`A${noteRow}`).font = { name: '맑은 고딕', size: 10, bold: true };
    return wb;
  }

  async function exportClaimExcel() {
    if (!activeClaim || !activeClaim.id) return alert('먼저 청구서를 저장해주세요.');
    if (!window.__SERVERLESS_MODE__) {
      window.location.href = `/api/claims/${encodeURIComponent(activeClaim.id)}/export-excel`;
      return;
    }
    try {
      const ExcelJS = await loadExcelJSBrowser();
      const wb = await buildClaimWorkbook(ExcelJS, activeClaim);
      const yr = activeClaim.fiscalYear || CURRENT_YEAR;
      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `청구서_${yr}_${activeClaim.claimDate || 'draft'}_${activeClaim.id.slice(-4)}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      alert('엑셀 생성 실패: ' + e.message);
    }
  }

  window.downloadAuditPackage = async function downloadAuditPackage() {
    const yearEl = document.getElementById('expenseYearSelect');
    const selectedYear = yearEl && yearEl.value !== 'ALL' ? yearEl.value : String(CURRENT_YEAR);
    try {
      const [JSZip, ExcelJS, budgetRes, claimsRes, backupRes] = await Promise.all([
        loadJSZipBrowser(),
        loadExcelJSBrowser(),
        fetch(`/api/budget/${selectedYear}`).then(r => r.json()),
        fetch(`/api/claims?year=${selectedYear}`).then(r => r.json()),
        fetch('/api/backup').then(r => r.json())
      ]);

      const zip = new JSZip();

      // 1. 예산 결산표 CSV (UTF-8 BOM)
      const bItems = Array.isArray(budgetRes.items) ? budgetRes.items : [];
      const csvLines = ['코드,분류,과목명,예산액,실지출액,청구대기액,잔여예산,집행률(%)'];
      bItems.forEach(it => {
        csvLines.push([
          it.code,
          `"${String(it.category || '').replace(/"/g, '""')}"`,
          `"${String(it.codeLabel || '').replace(/"/g, '""')}"`,
          it.budgetAmount || 0,
          it.actualSpent || 0,
          it.pendingClaimAmount || 0,
          it.remaining || 0,
          it.burnRate || 0
        ].join(','));
      });
      zip.file(`01_예산결산표_${selectedYear}.csv`, '\uFEFF' + csvLines.join('\r\n'));

      // 2. 승인 완료된 청구서 일괄 (.xlsx)
      const approvedClaims = (Array.isArray(claimsRes.data) ? claimsRes.data : []).filter(c => c.status === 'APPROVED');
      for (let i = 0; i < approvedClaims.length; i++) {
        const c = approvedClaims[i];
        const wb = await buildClaimWorkbook(ExcelJS, c);
        const buf = await wb.xlsx.writeBuffer();
        zip.file(`02_승인청구서/${String(i + 1).padStart(2, '0')}_청구서_${c.claimDate}_${c.id.slice(-4)}.xlsx`, buf);
      }

      // 3. 전체 데이터 백업 JSON
      zip.file(`03_전체데이터백업_${selectedYear}.json`, JSON.stringify(backupRes, null, 2));

      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `유년부_감사통합패키지_${selectedYear}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      alert('감사 패키지 생성 실패: ' + e.message);
    }
  };

  async function openPinModal() {
    try {
      const res = await fetch('/api/claims/pins');
      const json = await res.json();
      if (json && json.data) approvalPinStatus = json.data;
    } catch {}
    const roles = [
      { key: 'accountant', isSet: approvalPinStatus.accountantSet },
      { key: 'director', isSet: approvalPinStatus.directorSet },
      { key: 'minister', isSet: approvalPinStatus.ministerSet }
    ];
    roles.forEach(r => {
      const badge = document.getElementById(`pinBadge_${r.key}`);
      const inp = document.getElementById(`pinInput_${r.key}`);
      const clr = document.getElementById(`pinClear_${r.key}`);
      if (badge) {
        badge.innerText = r.isSet ? 'PIN 설정됨' : '미설정';
        badge.className = r.isSet
          ? 'text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-50 border border-emerald-300 text-emerald-700 font-bold'
          : 'text-[10px] font-mono px-2 py-0.5 rounded bg-white border border-yds-border text-yds-ink-500';
      }
      if (inp) inp.value = '';
      if (clr) clr.checked = false;
    });
    const modal = document.getElementById('claimPinModal');
    if (modal) modal.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }

  function closePinModal() {
    const modal = document.getElementById('claimPinModal');
    if (modal) modal.classList.add('hidden');
  }

  async function savePinSettings() {
    const payload = {};
    ['accountant', 'director', 'minister'].forEach(k => {
      const clr = document.getElementById(`pinClear_${k}`)?.checked;
      const val = document.getElementById(`pinInput_${k}`)?.value.trim() || '';
      if (clr) payload[`${k}Pin`] = '';
      else if (val) payload[`${k}Pin`] = val;
    });
    const res = await fetch('/api/claims/pins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      return alert(json.error || 'PIN 저장 실패');
    }
    approvalPinStatus = json.data;
    closePinModal();
    renderClaimWorkspace();
    alert('결재자 PIN 설정이 저장되었습니다.');
  }

  async function requestSignLink(role) {
    if (!activeClaim) return;
    if (isPastYearLocal(activeClaim.fiscalYear)) {
      return alert('지난 연도 청구서는 서명 요청 링크를 발급할 수 없습니다.');
    }
    if (!activeClaim.id) {
      const saved = await saveClaim(true);
      if (!saved) return;
    }
    const res = await fetch(`/api/claims/${activeClaim.id}/sign-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role })
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      return alert(json.error || '서명 요청 링크 생성에 실패했습니다.');
    }
    const fullUrl = `${window.location.origin}${json.data.path}`;
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(fullUrl);
        copied = true;
      }
    } catch {}
    const roleLabel = role === 'accountant' ? '담당회계' : role === 'director' ? '부장' : '사역원장';
    window.prompt(
      copied
        ? `[${roleLabel}] 서명 요청 링크가 클립보드에 복사되었습니다. (72시간 유효)`
        : `[${roleLabel}] 아래 서명 요청 링크를 복사하여 전달하세요. (72시간 유효)`,
      fullUrl
    );
  }

  window.ClaimsUI = {
    loadClaims,
    loadDepartments,
    selectDepartment,
    setStatusFilter,
    selectClaim,
    newClaim,
    updateItem,
    addItem,
    removeItem,
    syncHeaderField,
    saveClaim,
    deleteClaim,
    approveStep,
    rejectClaim,
    syncClaimToLedger,
    requestSignLink,
    printClaimA4,
    setPrintSize,
    exportClaimExcel,
    openPinModal,
    closePinModal,
    savePinSettings,
    openSignatureModal,
    closeSignatureModal,
    clearSignatureCanvas,
    submitSignatureApproval
  };
})();
