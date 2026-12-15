// Password-Protected Master Code Manager UI
(function () {
  let activePassword = '';
  let passwordAlreadySet = false;
  let activeTab = 'expense'; // 'expense' | 'income' | 'dept'
  let draftExpense = [];
  let draftIncome = [];
  let draftDepts = [];

  async function openModal() {
    activePassword = '';
    const modal = document.getElementById('masterCodeModal');
    const gate = document.getElementById('masterGatePanel');
    const editor = document.getElementById('masterEditorPanel');
    if (gate) gate.classList.remove('hidden');
    if (editor) editor.classList.add('hidden');

    try {
      const res = await fetch('/api/church/master/status');
      const json = await res.json();
      passwordAlreadySet = Boolean(json.passwordSet);
    } catch {
      passwordAlreadySet = false;
    }

    const title = document.getElementById('masterGateDesc');
    const confirmWrap = document.getElementById('masterGateConfirmWrap');
    const pwInput = document.getElementById('masterGatePassword');
    const pwConfirm = document.getElementById('masterGatePasswordConfirm');
    if (pwInput) pwInput.value = '';
    if (pwConfirm) pwConfirm.value = '';

    if (passwordAlreadySet) {
      if (title) title.textContent = '마스터 코드(지출·수입 과목) 편집을 위해 별도 비밀번호를 입력하세요.';
      if (confirmWrap) confirmWrap.classList.add('hidden');
    } else {
      if (title) title.textContent = '최초 사용: 마스터 코드 보호용 비밀번호(4자리 이상)를 새로 설정하세요.';
      if (confirmWrap) confirmWrap.classList.remove('hidden');
    }

    if (modal) modal.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }

  function closeModal() {
    activePassword = '';
    const modal = document.getElementById('masterCodeModal');
    if (modal) modal.classList.add('hidden');
  }

  async function unlockAndLoad() {
    const pw = document.getElementById('masterGatePassword')?.value.trim() || '';
    if (pw.length < 4) return alert('비밀번호를 4자리 이상 입력해주세요.');
    if (!passwordAlreadySet) {
      const pw2 = document.getElementById('masterGatePasswordConfirm')?.value.trim() || '';
      if (pw !== pw2) return alert('비밀번호 확인이 일치하지 않습니다.');
    }

    const res = await fetch('/api/church/master/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw, setup: !passwordAlreadySet })
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      return alert(json.error || '비밀번호가 일치하지 않습니다.');
    }

    activePassword = pw;
    passwordAlreadySet = true;
    draftExpense = JSON.parse(JSON.stringify(json.expenseCodes || []));
    draftIncome = JSON.parse(JSON.stringify(json.incomeCodes || []));
    draftDepts = JSON.parse(JSON.stringify(json.departments || [{ group: '교육', name: '유년', detail: '유년부 기본' }]));

    document.getElementById('masterGatePanel')?.classList.add('hidden');
    document.getElementById('masterEditorPanel')?.classList.remove('hidden');
    const newPwEl = document.getElementById('masterNewPassword');
    if (newPwEl) newPwEl.value = '';
    switchTab('expense');
  }

  function switchTab(tab) {
    activeTab = tab;
    ['expense', 'income', 'dept'].forEach(t => {
      const btn = document.getElementById(`masterTab_${t}`);
      if (!btn) return;
      btn.className = t === tab
        ? 'px-3 py-1.5 text-xs font-mono font-bold rounded-lg bg-yds-pineTeal-600 text-white'
        : 'px-3 py-1.5 text-xs font-mono rounded-lg bg-white hover:bg-yds-ivory text-yds-ink-700 border border-yds-border';
    });
    renderTable();
  }

  function renderTable() {
    const thead = document.getElementById('masterCodesTableHead');
    const tbody = document.getElementById('masterCodesTableBody');
    if (!tbody) return;

    if (activeTab === 'dept') {
      if (thead) {
        thead.innerHTML = `<tr>
          <th class="py-2 px-1.5 w-36">사역원 (예: 교육)</th>
          <th class="py-2 px-1.5 w-36">부서명 (예: 유년)</th>
          <th class="py-2 px-1.5">비고/설명</th>
          <th class="py-2 px-1 w-10 text-center">삭제</th>
        </tr>`;
      }
      tbody.innerHTML = draftDepts.map((d, idx) => `
        <tr class="border-b border-yds-border">
          <td class="py-1.5 px-1.5">
            <input type="text" value="${d.group || ''}" onchange="window.MasterCodeUI.updateRow(${idx}, 'group', this.value)" placeholder="예: 교육" class="w-full bg-white border border-yds-borderStrong rounded px-2 py-1 text-xs font-semibold">
          </td>
          <td class="py-1.5 px-1.5">
            <input type="text" value="${d.name || ''}" onchange="window.MasterCodeUI.updateRow(${idx}, 'name', this.value)" placeholder="예: 유년" class="w-full bg-white border border-yds-borderStrong rounded px-2 py-1 text-xs font-semibold">
          </td>
          <td class="py-1.5 px-1.5">
            <input type="text" value="${d.detail || ''}" onchange="window.MasterCodeUI.updateRow(${idx}, 'detail', this.value)" placeholder="비고" class="w-full bg-white border border-yds-borderStrong rounded px-2 py-1 text-xs">
          </td>
          <td class="py-1.5 px-1 text-center">
            <button onclick="window.MasterCodeUI.removeRow(${idx})" class="text-yds-ink-400 hover:text-rose-600 p-1" title="삭제">
              <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
            </button>
          </td>
        </tr>
      `).join('');
      if (window.lucide) lucide.createIcons();
      return;
    }

    if (thead) {
      thead.innerHTML = `<tr>
        <th class="py-2 px-1.5 w-20">코드</th>
        <th class="py-2 px-1.5 w-32">분류</th>
        <th class="py-2 px-1.5 w-44">과목명</th>
        <th class="py-2 px-1.5">세부/키워드</th>
        <th class="py-2 px-1 w-10 text-center">삭제</th>
      </tr>`;
    }
    const list = activeTab === 'expense' ? draftExpense : draftIncome;
    tbody.innerHTML = list.map((item, idx) => `
      <tr class="border-b border-yds-border">
        <td class="py-1.5 px-1.5">
          <input type="text" value="${item.code || ''}" onchange="window.MasterCodeUI.updateRow(${idx}, 'code', this.value)" class="w-16 bg-white border border-yds-borderStrong rounded px-1.5 py-1 text-xs font-mono font-bold uppercase">
        </td>
        <td class="py-1.5 px-1.5">
          <input type="text" value="${item.category || ''}" onchange="window.MasterCodeUI.updateRow(${idx}, 'category', this.value)" class="w-28 bg-white border border-yds-borderStrong rounded px-1.5 py-1 text-xs">
        </td>
        <td class="py-1.5 px-1.5">
          <input type="text" value="${item.label || ''}" onchange="window.MasterCodeUI.updateRow(${idx}, 'label', this.value)" class="w-40 bg-white border border-yds-borderStrong rounded px-1.5 py-1 text-xs font-semibold">
        </td>
        <td class="py-1.5 px-1.5">
          <input type="text" value="${item.detail || ''}" onchange="window.MasterCodeUI.updateRow(${idx}, 'detail', this.value)" class="w-full min-w-[140px] bg-white border border-yds-borderStrong rounded px-1.5 py-1 text-xs">
        </td>
        <td class="py-1.5 px-1 text-center">
          <button onclick="window.MasterCodeUI.removeRow(${idx})" class="text-yds-ink-400 hover:text-rose-600 p-1" title="삭제">
            <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
          </button>
        </td>
      </tr>
    `).join('');
    if (window.lucide) lucide.createIcons();
  }

  function updateRow(idx, field, val) {
    if (activeTab === 'dept') {
      if (!draftDepts[idx]) return;
      draftDepts[idx][field] = field === 'name' ? String(val || '').trim().replace(/부$/, '') : String(val || '').trim();
      return;
    }
    const list = activeTab === 'expense' ? draftExpense : draftIncome;
    if (!list[idx]) return;
    list[idx][field] = field === 'code' ? String(val || '').trim().toUpperCase() : val;
  }

  function addRow() {
    if (activeTab === 'dept') {
      draftDepts.push({ group: '교육', name: '', detail: '' });
      renderTable();
      return;
    }
    const list = activeTab === 'expense' ? draftExpense : draftIncome;
    list.push({
      code: activeTab === 'expense' ? 'X01' : 'A90',
      category: activeTab === 'expense' ? '운영/서무비' : '기타수입',
      label: '',
      detail: ''
    });
    renderTable();
  }

  function removeRow(idx) {
    if (activeTab === 'dept') {
      if (draftDepts.length <= 1) return alert('최소 1개 이상의 사역원·부서가 필요합니다.');
      draftDepts.splice(idx, 1);
      renderTable();
      return;
    }
    const list = activeTab === 'expense' ? draftExpense : draftIncome;
    if (list.length <= 1) return alert('최소 1개 이상의 과목 코드가 필요합니다.');
    list.splice(idx, 1);
    renderTable();
  }

  async function saveAll() {
    if (!activePassword) return alert('인증이 만료되었습니다. 다시 열어주세요.');
    const newPassword = document.getElementById('masterNewPassword')?.value.trim() || '';
    if (newPassword && newPassword.length < 4) {
      return alert('새 비밀번호는 4자리 이상이어야 합니다.');
    }

    const res = await fetch('/api/church/master/codes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: activePassword,
        expenseCodes: draftExpense,
        incomeCodes: draftIncome,
        departments: draftDepts,
        newPassword: newPassword || undefined
      })
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      return alert(json.error || '마스터 코드 저장 실패');
    }

    // Refresh app-wide master codes immediately
    if (typeof window.loadChurchCodes === 'function') await window.loadChurchCodes();
    if (typeof window.loadIncomeCodes === 'function') await window.loadIncomeCodes();
    if (typeof window.renderTable === 'function') window.renderTable();
    if (window.ClaimsUI && typeof window.ClaimsUI.loadDepartments === 'function') {
      await window.ClaimsUI.loadDepartments();
    }

    alert('마스터 코드가 저장되었으며 전체 과목 목록에 반영되었습니다.');
    closeModal();
  }

  window.MasterCodeUI = {
    openModal,
    closeModal,
    unlockAndLoad,
    switchTab,
    updateRow,
    addRow,
    removeRow,
    saveAll
  };
})();
