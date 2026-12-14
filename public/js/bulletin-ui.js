/**
 * Yoonikon Receipt Ledger — Weekly Church Bulletin Archive & Recap UI Controller
 */
(function () {
  let bulletinsCache = [];
  let lastRecapData = null;
  let sharedYears = [];

  async function refreshSharedYears() {
    try {
      const res = await fetch('/api/years');
      if (!res.ok) return;
      const data = await res.json();
      if (!Array.isArray(data.years) || data.years.length === 0) return;
      sharedYears = data.years;
      const latest = String(data.latestYear || sharedYears[0]);

      const applyOptions = (id, includeAll) => {
        const sel = document.getElementById(id);
        if (!sel) return;
        const prev = sel.value;
        sel.innerHTML =
          (includeAll ? `<option value="ALL">전체 연도</option>` : '') +
          sharedYears.map((y) => `<option value="${y}">${y}년</option>`).join('');
        if (prev && (prev === 'ALL' || sharedYears.includes(Number(prev)))) {
          sel.value = prev;
        } else {
          sel.value = latest;
        }
      };

      applyOptions('expenseYearSelect', true);
      applyOptions('incomeYearSelect', true);
      applyOptions('budgetYearSelect', false);
      applyOptions('bulletinFilterYear', true);
      applyOptions('recapYearSelect', false);
    } catch (e) {
      console.warn('공유 연도 목록 로드 실패:', e);
    }
  }

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function loadBulletins() {
    const year = document.getElementById('bulletinFilterYear')?.value || '';
    const q = document.getElementById('bulletinSearchInput')?.value?.trim() || '';
    const params = new URLSearchParams();
    if (year && year !== 'ALL') params.set('year', year);
    if (q) params.set('q', q);

    try {
      const res = await fetch('/api/bulletins' + (params.toString() ? '?' + params.toString() : ''));
      const data = await res.json();
      if (data.success) {
        bulletinsCache = data.data || [];
        renderBulletinTable();
      }
    } catch (err) {
      console.error('주보 목록 로드 실패:', err);
    }
  }

  function renderBulletinTable() {
    const tbody = document.getElementById('bulletinTableBody');
    const countEl = document.getElementById('bulletinCountBadge');
    if (!tbody) return;
    if (countEl) countEl.textContent = `${bulletinsCache.length}건`;

    if (bulletinsCache.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="px-4 py-10 text-center text-yds-ink-400 font-mono text-xs">저장된 주보가 없습니다. 상단 영역에 .hwp / .hwpx 주보 파일을 올려주세요.</td></tr>`;
      return;
    }

    tbody.innerHTML = bulletinsCache.map((b) => `
      <tr class="border-b border-yds-border hover:bg-yds-canvas transition-colors">
        <td class="px-3 py-2.5 font-mono text-xs font-semibold text-yds-ink-900 whitespace-nowrap">${escHtml(b.bulletinDate)}</td>
        <td class="px-3 py-2.5 font-mono text-xs text-yds-ink-500 whitespace-nowrap">${escHtml(b.issueNo || '-')}</td>
        <td class="px-3 py-2.5 text-xs">
          <div class="font-semibold text-yds-ink-900">${escHtml(b.sermonTitle || '(설교 제목 미인식)')}</div>
          <div class="text-[11px] text-yds-ink-500">${escHtml(b.scripture || '')} ${b.preacher ? '· ' + escHtml(b.preacher) : ''}</div>
        </td>
        <td class="px-3 py-2.5 text-xs text-yds-ink-700">${escHtml(b.thisWeekActivity || '-')}</td>
        <td class="px-3 py-2.5 font-mono text-xs text-right whitespace-nowrap">
          ${b.totalAttendance ? `<span class="font-semibold text-yds-pineTeal-600">${b.totalAttendance}</span> / ${b.totalEnrolled}` : '-'}
        </td>
        <td class="px-3 py-2.5 font-mono text-xs text-right whitespace-nowrap font-semibold text-yds-ink-900">
          ${b.totalOffering ? b.totalOffering.toLocaleString() + '원' : '-'}
        </td>
        <td class="px-3 py-2.5 text-right whitespace-nowrap">
          <button onclick="BulletinUI.viewDetail('${escHtml(b.id)}')" class="px-2 py-1 text-[11px] font-mono rounded bg-yds-ivory hover:bg-[#EAE4DC] text-yds-ink-800 border border-yds-border mr-1">상세</button>
          <button onclick="BulletinUI.deleteBulletin('${escHtml(b.id)}')" class="px-2 py-1 text-[11px] font-mono rounded bg-red-50 hover:bg-red-100 text-red-600 border border-red-200">삭제</button>
        </td>
      </tr>
    `).join('');
  }

  async function handleHwpFiles(files) {
    if (!files || files.length === 0) return;
    const statusEl = document.getElementById('bulletinUploadStatus');
    if (statusEl) {
      statusEl.classList.remove('hidden');
      statusEl.textContent = `파싱 준비 중... (${files.length}개 파일)`;
    }

    let okCount = 0;
    const errors = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (statusEl) statusEl.textContent = `[${i + 1}/${files.length}] 브라우저 HWP 텍스트 추출 중: ${file.name}`;
      try {
        const extracted = await window.HwpParser.extractHwpText(file);
        const parsed = window.HwpParser.parseChurchBulletinText(extracted.text, file.name);

        // Hybrid AI fallback: if bulletin format changed and regex missed key fields, ask AI to structure rawText
        const needsAi = !parsed.sermonTitle || !parsed.scripture || (!parsed.totalOffering && !parsed.totalAttendance) || !(parsed.classStats && parsed.classStats.length);
        if (needsAi && extracted.text && extracted.text.trim().length > 40) {
          if (statusEl) statusEl.textContent = `[${i + 1}/${files.length}] 양식 보완을 위한 AI 구조화 파싱 중: ${file.name}`;
          try {
            const aiRes = await fetch('/api/bulletins/parse-ai', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rawText: extracted.text, fileName: file.name })
            });
            const aiJson = await aiRes.json().catch(() => ({}));
            if (aiRes.ok && aiJson.success && aiJson.data) {
              const ai = aiJson.data;
              const strPick = (cur, alt) => (cur && String(cur).trim()) ? cur : (alt ? String(alt).trim() : '');
              const numPick = (cur, alt) => (Number(cur) || 0) > 0 ? Number(cur) : (Number(alt) || 0);
              parsed.bulletinDate = strPick(parsed.bulletinDate, ai.bulletinDate);
              parsed.issueNo = strPick(parsed.issueNo, ai.issueNo);
              parsed.sermonTitle = strPick(parsed.sermonTitle, ai.sermonTitle);
              parsed.scripture = strPick(parsed.scripture, ai.scripture);
              parsed.preacher = strPick(parsed.preacher, ai.preacher);
              parsed.thisWeekActivity = strPick(parsed.thisWeekActivity, ai.thisWeekActivity);
              parsed.nextWeekActivity = strPick(parsed.nextWeekActivity, ai.nextWeekActivity);
              parsed.announcements = strPick(parsed.announcements, ai.announcements);
              parsed.memoryVerse = strPick(parsed.memoryVerse, ai.memoryVerse);
              parsed.sundayOffering = numPick(parsed.sundayOffering, ai.sundayOffering);
              parsed.thanksOffering = numPick(parsed.thanksOffering, ai.thanksOffering);
              parsed.totalOffering = numPick(parsed.totalOffering, ai.totalOffering);
              parsed.totalEnrolled = numPick(parsed.totalEnrolled, ai.totalEnrolled);
              parsed.totalAttendance = numPick(parsed.totalAttendance, ai.totalAttendance);
              parsed.totalScore = numPick(parsed.totalScore, ai.totalScore);
              if ((!parsed.classStats || parsed.classStats.length === 0) && Array.isArray(ai.classStats) && ai.classStats.length > 0) {
                parsed.classStats = ai.classStats;
              }
            }
          } catch (aiErr) {
            console.warn('주보 AI 폴백 생략(정규식 결과 사용):', aiErr.message);
          }
        }

        if (statusEl) statusEl.textContent = `[${i + 1}/${files.length}] DB 저장 중 (${parsed.bulletinDate} · ${parsed.sermonTitle || file.name})`;
        const res = await fetch('/api/bulletins', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(parsed)
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || '저장 실패');
        okCount++;
      } catch (err) {
        errors.push(`${file.name}: ${err.message}`);
      }
    }

    if (statusEl) {
      statusEl.textContent = errors.length
        ? `완료: ${okCount}건 저장 / 실패 ${errors.length}건 (${errors.join(', ')})`
        : `완료: ${okCount}건의 주보를 파싱하여 저장했습니다.`;
      setTimeout(() => statusEl.classList.add('hidden'), 5000);
    }

    await refreshSharedYears();
    await loadBulletins();
    await runRecap(false);
  }

  async function runRecap(generateAiSummary = false) {
    const year = document.getElementById('recapYearSelect')?.value || new Date().getFullYear();
    const startMonth = document.getElementById('recapStartMonth')?.value || 1;
    const endMonth = document.getElementById('recapEndMonth')?.value || 12;
    const aiBox = document.getElementById('recapAiOutput');
    const aiBtn = document.getElementById('recapAiBtn');

    if (generateAiSummary && aiBtn) {
      aiBtn.disabled = true;
      aiBtn.textContent = 'AI 사역 리캡 생성 중...';
    }

    try {
      const res = await fetch('/api/bulletins/recap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year, startMonth, endMonth, generateAiSummary })
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Recap 실패');
      lastRecapData = json.data;
      const d = json.data;

      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setTxt('recapStatCount', `${d.bulletinCount}주`);
      setTxt('recapStatAttendance', d.avgAttendance ? `${d.avgAttendance}명 / ${d.avgEnrolled}명` : '-');
      setTxt('recapStatOffering', `${(d.sumTotalOffering || 0).toLocaleString()}원`);
      setTxt('recapStatExpense', `${(d.periodExpenseTotal || 0).toLocaleString()}원 (${d.periodExpenseCount}건)`);

      const ctBody = document.getElementById('recapClassTotalsBody');
      const ctGrand = document.getElementById('recapClassGrandSummary');
      if (ctBody) {
        const list = d.classTotals || [];
        if (list.length === 0) {
          ctBody.innerHTML = `<tr><td colspan="9" class="px-3 py-5 text-center text-yds-ink-400 font-mono text-xs">반별 출석/점수 데이터가 없습니다.</td></tr>`;
          if (ctGrand) ctGrand.textContent = '';
        } else {
          const grandAtt = list.reduce((a, c) => a + (c.totalAttendance || 0), 0);
          const grandEnr = list.reduce((a, c) => a + (c.totalEnrolled || 0), 0);
          const grandScore = list.reduce((a, c) => a + (c.totalScore || 0), 0);
          const grandPerfect = list.reduce((a, c) => a + (c.perfectWeeks || 0), 0);
          if (ctGrand) ctGrand.textContent = `전체 출석 합계 ${grandAtt.toLocaleString()}명 · 점수 합계 ${grandScore.toLocaleString()}점`;

          ctBody.innerHTML = list.map((c) => `
            <tr class="border-b border-yds-border hover:bg-yds-canvas">
              <td class="px-3 py-2 font-mono text-yds-ink-500">${escHtml(c.grade)}</td>
              <td class="px-3 py-2 font-semibold text-yds-ink-900">${escHtml(c.className)}</td>
              <td class="px-3 py-2 text-yds-ink-700">${escHtml(c.teacher || '-')}</td>
              <td class="px-3 py-2 font-mono text-right text-yds-ink-500">${c.weeks}주</td>
              <td class="px-3 py-2 font-mono text-right font-semibold text-yds-pineTeal-600">${(c.totalAttendance || 0).toLocaleString()}명</td>
              <td class="px-3 py-2 font-mono text-right text-yds-ink-700">${c.avgAttendance}명</td>
              <td class="px-3 py-2 font-mono text-right text-yds-ink-600">${c.totalEnrolled > 0 ? c.attendanceRate + '%' : '-'}</td>
              <td class="px-3 py-2 font-mono text-right font-semibold text-yds-ink-900">${(c.totalScore || 0).toLocaleString()}점</td>
              <td class="px-3 py-2 font-mono text-right text-yds-gold-600">${c.perfectWeeks ? c.perfectWeeks + '회' : '-'}</td>
            </tr>
          `).join('') + `
            <tr class="bg-yds-ivory/70 font-bold border-t-2 border-yds-borderStrong">
              <td colspan="4" class="px-3 py-2.5 text-yds-ink-900 font-mono">총 합계 (${list.length}개 반)</td>
              <td class="px-3 py-2.5 font-mono text-right text-yds-pineTeal-700">${grandAtt.toLocaleString()}명</td>
              <td class="px-3 py-2.5 font-mono text-right text-yds-ink-600">${d.bulletinCount ? (Math.round((grandAtt / d.bulletinCount) * 10) / 10) + '명' : '-'}</td>
              <td class="px-3 py-2.5 font-mono text-right text-yds-ink-600">${grandEnr > 0 ? (Math.round((grandAtt / grandEnr) * 1000) / 10) + '%' : '-'}</td>
              <td class="px-3 py-2.5 font-mono text-right text-yds-ink-900">${grandScore.toLocaleString()}점</td>
              <td class="px-3 py-2.5 font-mono text-right text-yds-gold-600">${grandPerfect}회</td>
            </tr>
          `;
        }
      }

      const tlEl = document.getElementById('recapTimelineList');
      if (tlEl) {
        if (!d.timeline || d.timeline.length === 0) {
          tlEl.innerHTML = `<div class="text-xs text-yds-ink-400 font-mono py-4 text-center">선택한 기간(${year}년 ${startMonth}~${endMonth}월)에 저장된 주보가 없습니다.</div>`;
        } else {
          tlEl.innerHTML = d.timeline.map((t) => `
            <div class="flex items-start justify-between gap-3 py-2 border-b border-yds-border text-xs">
              <div>
                <span class="font-mono font-semibold text-yds-pineTeal-600 mr-2">${escHtml(t.date)}</span>
                <span class="font-semibold text-yds-ink-900">${escHtml(t.sermonTitle || '-')}</span>
                <span class="text-yds-ink-500 ml-1">(${escHtml(t.scripture || '')})</span>
                ${t.activity ? `<div class="text-[11px] text-yds-ink-700 mt-0.5">활동: ${escHtml(t.activity)}</div>` : ''}
              </div>
              <div class="font-mono text-[11px] text-yds-ink-500 whitespace-nowrap text-right">
                ${t.attendance ? `출석 ${t.attendance}/${t.enrolled}` : ''}${t.offering ? ` · ${t.offering.toLocaleString()}원` : ''}
              </div>
            </div>
          `).join('');
        }
      }

      if (aiBox && generateAiSummary) {
        aiBox.classList.remove('hidden');
        aiBox.textContent = d.aiSummary || '생성된 리캡 내용이 없습니다.';
      }
    } catch (err) {
      if (aiBox && generateAiSummary) {
        aiBox.classList.remove('hidden');
        aiBox.textContent = '리캡 생성 오류: ' + err.message;
      }
    } finally {
      if (aiBtn) {
        aiBtn.disabled = false;
        aiBtn.textContent = 'AI 사역 결산 리캡 생성';
      }
    }
  }

  function viewDetail(id) {
    const b = bulletinsCache.find((x) => x.id === id);
    if (!b) return;
    const modal = document.getElementById('bulletinDetailModal');
    const titleEl = document.getElementById('bulletinDetailTitle');
    const bodyEl = document.getElementById('bulletinDetailBody');
    if (titleEl) titleEl.textContent = `${b.bulletinDate} (${b.issueNo || b.fileName})`;
    if (bodyEl) {
      bodyEl.innerHTML = `
        <div class="grid grid-cols-2 gap-3 mb-4 text-xs bg-yds-canvas p-3 rounded-lg border border-yds-border">
          <div><span class="text-yds-ink-500">설교 제목:</span> <strong class="text-yds-ink-900">${escHtml(b.sermonTitle || '-')}</strong></div>
          <div><span class="text-yds-ink-500">본문 / 설교자:</span> ${escHtml(b.scripture || '-')} (${escHtml(b.preacher || '-')})</div>
          <div><span class="text-yds-ink-500">이번 주 활동:</span> ${escHtml(b.thisWeekActivity || '-')}</div>
          <div><span class="text-yds-ink-500">다음 주 활동:</span> ${escHtml(b.nextWeekActivity || '-')}</div>
          <div><span class="text-yds-ink-500">출석/재적:</span> ${b.totalAttendance} / ${b.totalEnrolled}명</div>
          <div><span class="text-yds-ink-500">헌금 합계:</span> ${(b.totalOffering || 0).toLocaleString()}원 (주일 ${(b.sundayOffering || 0).toLocaleString()} / 감사 ${(b.thanksOffering || 0).toLocaleString()})</div>
        </div>
        ${(b.classStats && b.classStats.length) ? `
          <div class="mb-3">
            <div class="text-xs font-bold text-yds-ink-800 mb-1">반별 출석 및 점수 (총점: ${(b.totalScore || 0).toLocaleString()}점)</div>
            <div class="overflow-x-auto border border-yds-border rounded-lg max-h-48 overflow-y-auto">
              <table class="w-full text-left border-collapse text-[11px] font-mono">
                <thead><tr class="bg-yds-canvas border-b border-yds-border text-yds-ink-500"><th class="px-2 py-1.5">학년</th><th class="px-2 py-1.5">반</th><th class="px-2 py-1.5">선생님</th><th class="px-2 py-1.5 text-right">재적</th><th class="px-2 py-1.5 text-right">출석</th><th class="px-2 py-1.5 text-right">점수</th></tr></thead>
                <tbody>
                  ${b.classStats.map((c) => `<tr class="border-b border-yds-border"><td class="px-2 py-1">${escHtml(c.grade)}</td><td class="px-2 py-1 font-semibold">${escHtml(c.className)}</td><td class="px-2 py-1">${escHtml(c.teacher)}</td><td class="px-2 py-1 text-right">${c.enrolled || '-'}</td><td class="px-2 py-1 text-right text-yds-pineTeal-600 font-semibold">${c.attendance}</td><td class="px-2 py-1 text-right">${c.isPerfect ? '*' : ''}${c.score || '-'}</td></tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
        ` : ''}
        ${b.memoryVerse ? `<div class="mb-3 p-2.5 rounded-lg bg-yds-pineTeal-50 border border-yds-pineTeal-200 text-xs"><strong>이번 주 암송:</strong> ${escHtml(b.memoryVerse)}</div>` : ''}
        ${b.announcements ? `<div class="mb-3"><div class="text-xs font-bold text-yds-ink-800 mb-1">광고 및 공지</div><pre class="whitespace-pre-wrap text-xs bg-yds-canvas p-3 rounded-lg border border-yds-border font-sans">${escHtml(b.announcements)}</pre></div>` : ''}
        <div><div class="text-xs font-bold text-yds-ink-800 mb-1">추출 원문 (개인 연락처 마스킹됨)</div><pre class="whitespace-pre-wrap text-[11px] bg-yds-canvas p-3 rounded-lg border border-yds-border max-h-60 overflow-y-auto font-mono">${escHtml(b.rawText)}</pre></div>
      `;
    }
    if (modal) modal.classList.remove('hidden');
  }

  async function deleteBulletin(id) {
    if (!confirm('이 주보 기록을 삭제하시겠습니까?')) return;
    await fetch(`/api/bulletins/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refreshSharedYears();
    await loadBulletins();
    await runRecap(false);
  }

  function copyRecapMarkdown() {
    const aiBox = document.getElementById('recapAiOutput');
    const txt = aiBox && !aiBox.classList.contains('hidden') && aiBox.textContent.trim()
      ? aiBox.textContent
      : (lastRecapData
        ? `# ${lastRecapData.year}년 ${lastRecapData.startMonth}~${lastRecapData.endMonth}월 사역 Recap\n- 주보: ${lastRecapData.bulletinCount}주 / 평균 출석: ${lastRecapData.avgAttendance}명 / 누적 헌금: ${lastRecapData.sumTotalOffering.toLocaleString()}원 / 기간 회계 지출: ${lastRecapData.periodExpenseTotal.toLocaleString()}원\n\n` +
          lastRecapData.timeline.map((t) => `- ${t.date}: ${t.sermonTitle} (${t.scripture}) — ${t.activity || '-'}`).join('\n')
        : '');
    if (!txt) return alert('복사할 리캡 내용이 없습니다.');
    navigator.clipboard.writeText(txt).then(() => alert('리캡 내용이 클립보드에 복사되었습니다.'));
  }

  window.refreshSharedYears = refreshSharedYears;
  window.BulletinUI = { loadBulletins, handleHwpFiles, runRecap, viewDetail, deleteBulletin, copyRecapMarkdown, refreshSharedYears };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', refreshSharedYears);
  } else {
    refreshSharedYears();
  }
})();
