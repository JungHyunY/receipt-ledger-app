const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const pptxgen = require('pptxgenjs');
const { inferChurchCode } = require('./church_rules');

/**
 * 2026년 교회 유년부 회계장부 엑셀 생성
 * 1월 ~ 12월 월별 시트에 영수증(지출) 및 수입/찬조 내역을 일자순으로 정렬하여 배치
 * 비금전 찬조 물품은 별도 '찬조물품대장' 시트에 감사 증빙용으로 출력
 */
async function generateChurchLedgerExcel(records = [], incomeRecords = []) {
  const templatePath = path.join(__dirname, 'church_template.xlsx');
  const workbook = new ExcelJS.Workbook();
  
  if (fs.existsSync(templatePath)) {
    await workbook.xlsx.readFile(templatePath);
  } else {
    // 템플릿 없을 시 기본 시트 생성
    const ws = workbook.addWorksheet('1월');
    ws.addRow(['코드', '月', '日', '내    용', '영수 No.', '수입금액', '지출금액', '남은금액']);
  }

  // 지출 레코드 정규화
  const expenseEntries = (records || []).map(r => ({
    type: 'expense',
    date: r.date || '',
    code: r.code || inferChurchCode(r.merchant, r.items, r.memo).code,
    merchant: r.merchant || '',
    items: r.items || '',
    quantity: Number(r.quantity) || 1,
    amount: Number(r.amount) || 0,
    memo: r.memo || ''
  }));

  // 수입 레코드 정규화 (금전 수입)
  const monetaryIncomes = (incomeRecords || []).filter(i => !i.isInKind).map(i => ({
    type: 'income',
    date: i.date || '',
    code: i.code || 'A01',
    donator: i.donator || '',
    itemName: i.itemName || i.codeLabel || '청구액',
    quantity: Number(i.quantity) || 1,
    amount: Number(i.amount) || 0,
    memo: i.memo || ''
  }));

  // 비금전 찬조 물품 레코드
  const inKindItems = (incomeRecords || []).filter(i => i.isInKind);

  // 지출 + 금전 수입을 일자순으로 통합
  const allMonthlyEntries = [...expenseEntries, ...monetaryIncomes].sort((a, b) =>
    (a.date || '').localeCompare(b.date || '')
  );

  // 월별 그룹화 (1월 ~ 12월)
  const monthlyGroups = {};
  allMonthlyEntries.forEach(rec => {
    let month = 1;
    let day = 1;
    if (rec.date) {
      const parts = rec.date.split('-');
      if (parts.length >= 2) month = parseInt(parts[1], 10) || 1;
      if (parts.length >= 3) day = parseInt(parts[2], 10) || 1;
    }
    const monthKey = `${month}월`;
    if (!monthlyGroups[monthKey]) monthlyGroups[monthKey] = [];
    monthlyGroups[monthKey].push({ ...rec, month, day });
  });

  // 각 월별 시트에 데이터 추가
  Object.entries(monthlyGroups).forEach(([monthKey, list]) => {
    let ws = workbook.getWorksheet(monthKey);
    if (!ws) {
      ws = workbook.addWorksheet(monthKey);
      ws.addRow(['코드', '月', '日', '내    용', '영수 No.', '수입금액', '지출금액', '남은금액']);
    }

    // 신규 작성을 위해 해당 월의 샘플 데이터 영역(Row 6부터 누계 전까지) 초기화
    for (let r = 6; r <= 35; r++) {
      const cell4 = ws.getCell(r, 4).value;
      if (cell4 === '누계' || cell4 === '월계') break;
      for (let c = 1; c <= 7; c++) {
        ws.getCell(r, c).value = null;
      }
    }

    let startRow = 6;
    let receiptSeq = 1;

    list.forEach(item => {
      const row = ws.getRow(startRow++);
      row.getCell(1).value = item.code;
      row.getCell(2).value = item.month;
      row.getCell(3).value = item.day;

      if (item.type === 'income') {
        // 수입 행
        const donatorPrefix = item.donator ? `[${item.donator}] ` : '';
        row.getCell(4).value = `(수입) ${donatorPrefix}${item.itemName}`.trim();
        row.getCell(5).value = ''; // 영수 No 없음
        row.getCell(6).value = item.amount;
        row.getCell(7).value = '';
        row.getCell(6).numFmt = '#,##0';
      } else {
        // 지출 행
        const qtySuffix = (item.quantity && Number(item.quantity) > 1) ? ` ${item.quantity}개` : '';
        const content = `${item.merchant || ''} - ${item.items || '물품구입'}${qtySuffix}`.trim();
        row.getCell(4).value = content;
        row.getCell(5).value = receiptSeq++;
        row.getCell(6).value = '';
        row.getCell(7).value = item.amount;
        row.getCell(7).numFmt = '#,##0';
      }
      row.commit();
    });
  });

  // 찬조 물품(비금전 기증)이 있는 경우 별도 시트 '찬조물품대장' 생성/작성
  if (inKindItems.length > 0) {
    let inKindWs = workbook.getWorksheet('찬조물품대장');
    if (inKindWs) workbook.removeWorksheet(inKindWs.id);
    inKindWs = workbook.addWorksheet('찬조물품대장');

    // Title & Headers
    inKindWs.mergeCells('A1:G1');
    const titleCell = inKindWs.getCell('A1');
    titleCell.value = '교회 유년부 찬조 및 후원 물품 관리대장';
    titleCell.font = { name: '맑은 고딕', size: 14, bold: true, color: { argb: 'FF004A3D' } };
    titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
    inKindWs.getRow(1).height = 32;

    const headers = ['연번', '일자', '과목코드', '기증자(성도/교사)', '품목명(기증물품)', '수량', '환산추정가(원)', '용도 및 비고'];
    const headerRow = inKindWs.getRow(3);
    headers.forEach((h, idx) => {
      const cell = headerRow.getCell(idx + 1);
      cell.value = h;
      cell.font = { name: '맑은 고딕', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF005B4B' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = {
        top: { style: 'thin' }, left: { style: 'thin' },
        bottom: { style: 'thin' }, right: { style: 'thin' }
      };
    });
    headerRow.height = 24;

    inKindItems.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    let rowIdx = 4;
    inKindItems.forEach((item, idx) => {
      const row = inKindWs.getRow(rowIdx++);
      row.getCell(1).value = idx + 1;
      row.getCell(2).value = item.date;
      row.getCell(3).value = item.code || 'A07';
      row.getCell(4).value = item.donator || '익명';
      row.getCell(5).value = item.itemName;
      row.getCell(6).value = `${item.quantity || 1}개`;
      row.getCell(7).value = item.amount || 0;
      row.getCell(8).value = item.memo || '';

      row.getCell(1).alignment = { horizontal: 'center' };
      row.getCell(2).alignment = { horizontal: 'center' };
      row.getCell(3).alignment = { horizontal: 'center' };
      row.getCell(4).alignment = { horizontal: 'center' };
      row.getCell(6).alignment = { horizontal: 'center' };
      row.getCell(7).alignment = { horizontal: 'right' };
      row.getCell(7).numFmt = '#,##0';

      for (let c = 1; c <= 8; c++) {
        row.getCell(c).border = {
          top: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          left: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          bottom: { style: 'thin', color: { argb: 'FFD5CEC5' } },
          right: { style: 'thin', color: { argb: 'FFD5CEC5' } }
        };
      }
    });

    inKindWs.getColumn(1).width = 8;
    inKindWs.getColumn(2).width = 14;
    inKindWs.getColumn(3).width = 12;
    inKindWs.getColumn(4).width = 16;
    inKindWs.getColumn(5).width = 24;
    inKindWs.getColumn(6).width = 10;
    inKindWs.getColumn(7).width = 16;
    inKindWs.getColumn(8).width = 28;
  }

  const exportFileName = `교회회계장부_${Date.now()}.xlsx`;
  const exportPath = path.join(__dirname, '..', 'uploads', exportFileName);
  await workbook.xlsx.writeFile(exportPath);
  return { exportPath, exportFileName };
}

/**
 * 2026 감사준비 출력용 파일 (한 장당 영수증 4개 2x2 배치 PPTX 생성)
 */
async function generateChurchAuditPptx(records) {
  const sorted = [...(records || [])].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const pptx = new pptxgen();

  // A4 세로 규격 설정 (너비 8.27in, 높이 11.69in)
  pptx.defineLayout({ name: 'A4_PORTRAIT', width: 8.27, height: 11.69 });
  pptx.layout = 'A4_PORTRAIT';

  // 4개씩 슬라이드 분할 (2x2 그리드)
  const itemsPerSlide = 4;
  const totalSlides = Math.ceil(sorted.length / itemsPerSlide) || 1;

  for (let s = 0; s < totalSlides; s++) {
    const slide = pptx.addSlide();
    slide.background = { color: 'FFFFFF' };

    // 타이틀 영역
    slide.addText('지출 결의 및 영수증 증빙철', {
      x: 0.4,
      y: 0.4,
      w: 7.47,
      h: 0.4,
      fontSize: 16,
      bold: true,
      color: '000000',
      align: 'center'
    });

    const chunk = sorted.slice(s * itemsPerSlide, (s + 1) * itemsPerSlide);

    // 2x2 그리드 좌표 정의 (인치 단위)
    const positions = [
      { x: 0.4, y: 1.0, w: 3.6, h: 4.8 },   // 좌상 (1)
      { x: 4.2, y: 1.0, w: 3.6, h: 4.8 },   // 우상 (2)
      { x: 0.4, y: 6.2, w: 3.6, h: 4.8 },   // 좌하 (3)
      { x: 4.2, y: 6.2, w: 3.6, h: 4.8 },   // 우하 (4)
    ];

    chunk.forEach((item, idx) => {
      const pos = positions[idx];
      const receiptNo = s * itemsPerSlide + (idx + 1);
      
      let month = 7;
      if (item.date) {
        const parts = item.date.split('-');
        if (parts.length >= 2) month = parseInt(parts[1], 10) || 7;
      }
      const labelText = `${month}월 - ${receiptNo}`;

      // 라벨 박스 (상단 헤더)
      slide.addText(labelText, {
        x: pos.x,
        y: pos.y,
        w: pos.w,
        h: 0.35,
        fontSize: 12,
        bold: true,
        color: '000000',
        fill: { color: 'F1F5F9' },
        line: { color: 'CBD5E1', width: 1 },
        align: 'center',
        valign: 'middle'
      });

      // 영수증 상세 요약 라벨 (가맹점 / 금액 / 수량)
      const qtyText = (item.quantity && Number(item.quantity) > 1) ? ` (${item.quantity}개)` : '';
      const detailText = `${item.merchant || '가맹점'} | ${(Number(item.amount) || 0).toLocaleString()}원${qtyText}`;
      slide.addText(detailText, {
        x: pos.x,
        y: pos.y + 0.36,
        w: pos.w,
        h: 0.25,
        fontSize: 9,
        color: '64748B',
        align: 'center'
      });

      // 외곽 프레임 박스 (영수증 붙이는 자리)
      slide.addShape(pptx.ShapeType.rect, {
        x: pos.x,
        y: pos.y + 0.65,
        w: pos.w,
        h: pos.h - 0.7,
        fill: { color: 'FAFAFA' },
        line: { color: 'E2E8F0', width: 1, dashType: 'dash' }
      });

      // 실물 영수증 이미지 첨부
      const imgTarget = item.filePath || item.imagePath;
      if (imgTarget) {
        const fullImgPath = path.isAbsolute(imgTarget) 
          ? imgTarget 
          : path.join(__dirname, '..', imgTarget.replace(/^\//, ''));
          
        if (fs.existsSync(fullImgPath)) {
          slide.addImage({
            path: fullImgPath,
            x: pos.x + 0.1,
            y: pos.y + 0.75,
            w: pos.w - 0.2,
            h: pos.h - 0.9,
            sizing: { type: 'contain', w: pos.w - 0.2, h: pos.h - 0.9 }
          });
        }
      } else {
        // 이미지가 없을 때 플레이스홀더
        slide.addText('(영수증 원본 이미지 부착 공간)', {
          x: pos.x + 0.2,
          y: pos.y + 2.0,
          w: pos.w - 0.4,
          h: 0.5,
          fontSize: 10,
          color: '94A3B8',
          align: 'center'
        });
      }
    });
  }

  const exportFileName = `감사준비_영수증증빙철_${Date.now()}.pptx`;
  const exportPath = path.join(__dirname, '..', 'uploads', exportFileName);
  await pptx.writeFile({ fileName: exportPath });
  return { exportPath, exportFileName };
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

/**
 * 수원 서부교회 일반회계 청구서 엑셀(.xlsx) 생성 (ㅊㄳ.jpg 원본 양식 기준)
 */
async function generateClaimExcel(claim) {
  const workbook = new ExcelJS.Workbook();
  const ws = workbook.addWorksheet('청구서', {
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 1 }
  });

  ws.columns = [
    { width: 15 }, // A: 적요1 / 담당회계
    { width: 15 }, // B: 적요2 / 부장
    { width: 15 }, // C: 적요3 / 사역원장
    { width: 12 }, // D: 수량 / 중앙교회명
    { width: 14 }, // E: 단가 / 중앙교회명
    { width: 18 }  // F: 금액 / 지출원
  ];

  const thin = { style: 'thin', color: { argb: 'FF1E293B' } };
  const med = { style: 'medium', color: { argb: 'FF0F172A' } };
  const boxBorder = { top: thin, left: thin, bottom: thin, right: thin };

  // Row 1: Title
  ws.mergeCells('A1:F1');
  const titleCell = ws.getCell('A1');
  titleCell.value = '청   구   서';
  titleCell.font = { name: '맑은 고딕', size: 22, bold: true };
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 42;

  // Row 2-3: 결재 / 교회 / 지출원
  ws.mergeCells('A2:C2');
  ws.getCell('A2').value = '결   재';
  ws.getCell('A2').font = { name: '맑은 고딕', size: 11, bold: true };
  ws.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };

  ws.mergeCells('D2:E4');
  const yr = claim.fiscalYear || new Date().getFullYear();
  ws.getCell('D2').value = `${yr} 년도\n수원\n서부교회\n일반회계`;
  ws.getCell('D2').font = { name: '맑은 고딕', size: 11, bold: true };
  ws.getCell('D2').alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };

  ws.getCell('F2').value = '지출원';
  ws.getCell('F2').font = { name: '맑은 고딕', size: 11, bold: true };
  ws.getCell('F2').alignment = { horizontal: 'center', vertical: 'middle' };
  ws.mergeCells('F3:F4');
  ws.getCell('F3').value = claim.disbursementOfficer || '';
  ws.getCell('F3').font = { name: '맑은 고딕', size: 11 };
  ws.getCell('F3').alignment = { horizontal: 'center', vertical: 'middle' };

  ws.getCell('A3').value = '담당회계';
  ws.getCell('B3').value = '부장';
  ws.getCell('C3').value = '사역원장';
  ['A3', 'B3', 'C3'].forEach(addr => {
    ws.getCell(addr).font = { name: '맑은 고딕', size: 10, bold: true };
    ws.getCell(addr).alignment = { horizontal: 'center', vertical: 'middle' };
  });

  const sigEntries = [
    { col: 0, cell: 'A4', sig: claim.accountantSignature, name: claim.accountantName, at: claim.accountantApprovedAt },
    { col: 1, cell: 'B4', sig: claim.directorSignature, name: claim.directorName, at: claim.directorApprovedAt },
    { col: 2, cell: 'C4', sig: claim.ministerSignature, name: claim.ministerName, at: claim.ministerApprovedAt }
  ];
  sigEntries.forEach(s => {
    if (s.sig && /^data:image\/png;base64,/.test(s.sig)) {
      const b64 = s.sig.split(',')[1];
      const imgId = workbook.addImage({ base64: b64, extension: 'png' });
      ws.addImage(imgId, {
        tl: { col: s.col + 0.12, row: 3.1 },
        ext: { width: 88, height: 42 },
        editAs: 'oneCell'
      });
      ws.getCell(s.cell).value = '';
    } else {
      ws.getCell(s.cell).value = s.name ? `${s.name}\n${s.at ? '(승인)' : ''}` : '';
    }
    ws.getCell(s.cell).font = { name: '맑은 고딕', size: 10 };
    ws.getCell(s.cell).alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  });

  ws.getRow(2).height = 24;
  ws.getRow(3).height = 24;
  ws.getRow(4).height = 48;

  // Row 5: 청구부서
  ws.mergeCells('A5:F5');
  ws.getCell('A5').value = `청구부서 : (  ${claim.departmentGroup || '교육'}  )사역원  (  ${claim.departmentName || '유년'}  )${claim.departmentType || '부'}`;
  ws.getCell('A5').font = { name: '맑은 고딕', size: 11, bold: true };
  ws.getCell('A5').alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
  ws.getRow(5).height = 30;

  // Row 6: 일금 + 입금계좌
  const total = Number(claim.totalAmount) || 0;
  const korAmt = numberToKoreanCurrency(total);
  ws.mergeCells('A6:F6');
  ws.getCell('A6').value = `일금 :   ${total.toLocaleString()}  (${korAmt})   원정`;
  ws.getCell('A6').font = { name: '맑은 고딕', size: 13, bold: true };
  ws.getCell('A6').alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(6).height = 38;

  ws.mergeCells('A7:F7');
  ws.getCell('A7').value = `입금계좌 : ${claim.bankName || ''} ${claim.bankAccount || ''}`.trim();
  ws.getCell('A7').font = { name: '맑은 고딕', size: 11 };
  ws.getCell('A7').alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
  ws.getRow(7).height = 28;

  // Row 8-9: 청구합니다 / 영수합니다
  ws.mergeCells('A8:C8');
  ws.getCell('A8').value = '위 금액을 다음과 같이 청구합니다';
  ws.getCell('A8').font = { name: '맑은 고딕', size: 10, bold: true };
  ws.getCell('A8').alignment = { horizontal: 'center', vertical: 'middle' };

  ws.mergeCells('D8:F8');
  ws.getCell('D8').value = '위 금액을 정히 영수합니다';
  ws.getCell('D8').font = { name: '맑은 고딕', size: 10, bold: true };
  ws.getCell('D8').alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(8).height = 28;

  const fmtDotDate = (d) => {
    if (!d) return '202  .    .    .';
    const parts = String(d).split('-');
    return parts.length === 3 ? `${parts[0]} . ${Number(parts[1])} . ${Number(parts[2])} .` : d;
  };
  ws.mergeCells('A9:C9');
  ws.getCell('A9').value = fmtDotDate(claim.claimDate);
  ws.getCell('A9').font = { name: '맑은 고딕', size: 12 };
  ws.getCell('A9').alignment = { horizontal: 'center', vertical: 'middle' };

  ws.mergeCells('D9:F9');
  ws.getCell('D9').value = fmtDotDate(claim.receiptDate);
  ws.getCell('D9').font = { name: '맑은 고딕', size: 12 };
  ws.getCell('D9').alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(9).height = 36;

  // Row 10: 청구내용 헤더
  ws.mergeCells('A10:F10');
  ws.getCell('A10').value = '청   구   내   용';
  ws.getCell('A10').font = { name: '맑은 고딕', size: 11, bold: true };
  ws.getCell('A10').alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getCell('A10').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  ws.getRow(10).height = 26;

  // Row 11: 적요 / 수량 / 단가 / 금액
  ws.mergeCells('A11:C11');
  ws.getCell('A11').value = '적   요';
  ws.getCell('D11').value = '수 량';
  ws.getCell('E11').value = '단 가';
  ws.getCell('F11').value = '금 액';
  ['A11', 'D11', 'E11', 'F11'].forEach(addr => {
    ws.getCell(addr).font = { name: '맑은 고딕', size: 10, bold: true };
    ws.getCell(addr).alignment = { horizontal: 'center', vertical: 'middle' };
  });
  ws.getRow(11).height = 24;

  // Rows 12..18 (최소 7행 보장)
  const items = Array.isArray(claim.items) ? claim.items : [];
  const rowCount = Math.max(7, items.length);
  for (let i = 0; i < rowCount; i++) {
    const rIdx = 12 + i;
    ws.mergeCells(`A${rIdx}:C${rIdx}`);
    const it = items[i];
    if (it) {
      const label = it.codeLabel ? `${it.codeLabel}${it.detail ? ' - ' + it.detail : ''}` : (it.detail || '');
      ws.getCell(`A${rIdx}`).value = label;
      ws.getCell(`D${rIdx}`).value = it.quantity ? Number(it.quantity) : '';
      ws.getCell(`E${rIdx}`).value = it.unitPrice ? Number(it.unitPrice) : '';
      ws.getCell(`F${rIdx}`).value = Number(it.amount) || 0;
      ws.getCell(`E${rIdx}`).numFmt = '#,##0';
      ws.getCell(`F${rIdx}`).numFmt = '#,##0';
    }
    ws.getCell(`A${rIdx}`).alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
    ws.getCell(`D${rIdx}`).alignment = { horizontal: 'center', vertical: 'middle' };
    ws.getCell(`E${rIdx}`).alignment = { horizontal: 'right', vertical: 'middle' };
    ws.getCell(`F${rIdx}`).alignment = { horizontal: 'right', vertical: 'middle' };
    ['A', 'D', 'E', 'F'].forEach(c => {
      ws.getCell(`${c}${rIdx}`).font = { name: '맑은 고딕', size: 10 };
    });
    ws.getRow(rIdx).height = 26;
  }

  const lastDataRow = 11 + rowCount;
  // Apply borders to A2:F{lastDataRow}
  for (let r = 2; r <= lastDataRow; r++) {
    for (let c = 1; c <= 6; c++) {
      const cell = ws.getCell(r, c);
      cell.border = {
        top: r === 2 ? med : thin,
        bottom: r === lastDataRow ? med : thin,
        left: c === 1 ? med : thin,
        right: c === 6 ? med : thin
      };
    }
  }

  // Footer note
  const noteRow = lastDataRow + 1;
  ws.mergeCells(`A${noteRow}:F${noteRow}`);
  ws.getCell(`A${noteRow}`).value = '* 결재란에 성명을 써주시면 감사하겠습니다';
  ws.getCell(`A${noteRow}`).font = { name: '맑은 고딕', size: 10, bold: true };
  ws.getCell(`A${noteRow}`).alignment = { horizontal: 'left', vertical: 'middle' };
  ws.getRow(noteRow).height = 24;

  const exportFileName = `청구서_${yr}_${claim.claimDate || 'draft'}_${claim.id.slice(-4)}.xlsx`;
  const exportPath = path.join(__dirname, '..', 'uploads', exportFileName);
  await workbook.xlsx.writeFile(exportPath);
  return { exportPath, exportFileName };
}

module.exports = {
  generateChurchLedgerExcel,
  generateChurchAuditPptx,
  generateClaimExcel,
};
