/**
 * Zero-dependency Pure-JS HWP 5.0 (OLE2 CFB) & HWPX (ZIP/XML) Text Extractor
 * Works directly in modern Browsers (using DecompressionStream) and Node.js.
 */
(function (globalScope) {
  const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  const ENDOFCHAIN = 0xfffffffe;
  const FREESECT = 0xffffffff;

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const out = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(out);
    }
    throw new Error('DecompressionStream not supported in this runtime');
  }

  // Minimal OLE2 Compound File Binary (CFB) reader for HWP 5.0
  function parseOLE2(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    const dv = new DataView(arrayBuffer);
    for (let i = 0; i < 8; i++) {
      if (u8[i] !== OLE2_MAGIC[i]) throw new Error('Not a valid HWP 5.0 (OLE2) file');
    }

    const sectorShift = dv.getUint16(30, true);
    const miniSectorShift = dv.getUint16(32, true);
    const sectorSize = 1 << sectorShift;
    const miniSectorSize = 1 << miniSectorShift;
    const firstDirSector = dv.getUint32(48, true);
    const miniStreamCutoff = dv.getUint32(56, true);
    const firstMiniFatSector = dv.getUint32(60, true);
    const numMiniFatSectors = dv.getUint32(64, true);
    const firstDifatSector = dv.getUint32(68, true);
    const numDifatSectors = dv.getUint32(72, true);

    const sectorOffset = (s) => (s + 1) * sectorSize;

    // 1. Collect FAT sector indices from header DIFAT (109 entries) + extra DIFAT chain
    const fatSectors = [];
    for (let i = 0; i < 109; i++) {
      const s = dv.getUint32(76 + i * 4, true);
      if (s !== FREESECT && s !== ENDOFCHAIN) fatSectors.push(s);
    }
    let difatSec = firstDifatSector;
    let difatGuard = 0;
    while (difatSec !== ENDOFCHAIN && difatSec !== FREESECT && difatGuard < numDifatSectors + 4) {
      const base = sectorOffset(difatSec);
      const entries = sectorSize / 4 - 1;
      for (let i = 0; i < entries; i++) {
        const s = dv.getUint32(base + i * 4, true);
        if (s !== FREESECT && s !== ENDOFCHAIN) fatSectors.push(s);
      }
      difatSec = dv.getUint32(base + entries * 4, true);
      difatGuard++;
    }

    // 2. Build FAT table
    const entriesPerSector = sectorSize / 4;
    const fat = new Uint32Array(fatSectors.length * entriesPerSector);
    for (let i = 0; i < fatSectors.length; i++) {
      const base = sectorOffset(fatSectors[i]);
      for (let j = 0; j < entriesPerSector; j++) {
        if (base + j * 4 + 4 <= u8.length) {
          fat[i * entriesPerSector + j] = dv.getUint32(base + j * 4, true);
        }
      }
    }

    function readChain(startSec, maxLen) {
      const chunks = [];
      let total = 0;
      let sec = startSec;
      const visited = new Set();
      while (sec !== ENDOFCHAIN && sec !== FREESECT && sec < fat.length && !visited.has(sec)) {
        visited.add(sec);
        const off = sectorOffset(sec);
        const end = Math.min(off + sectorSize, u8.length);
        if (off >= u8.length) break;
        chunks.push(u8.subarray(off, end));
        total += end - off;
        if (maxLen !== undefined && total >= maxLen) break;
        sec = fat[sec];
      }
      const out = new Uint8Array(maxLen !== undefined ? Math.min(total, maxLen) : total);
      let pos = 0;
      for (const c of chunks) {
        const take = Math.min(c.length, out.length - pos);
        if (take <= 0) break;
        out.set(c.subarray(0, take), pos);
        pos += take;
      }
      return out;
    }

    // 3. Read Directory entries
    const dirBytes = readChain(firstDirSector);
    const dirDv = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
    const entries = [];
    const numEntries = Math.floor(dirBytes.length / 128);
    for (let i = 0; i < numEntries; i++) {
      const base = i * 128;
      const nameLen = dirDv.getUint16(base + 64, true);
      const type = dirBytes[base + 66];
      if (type === 0 || nameLen === 0) continue;
      let name = '';
      for (let c = 0; c < Math.max(0, nameLen - 2); c += 2) {
        name += String.fromCharCode(dirDv.getUint16(base + c, true));
      }
      const startSec = dirDv.getUint32(base + 116, true);
      const sizeLow = dirDv.getUint32(base + 120, true);
      entries.push({ index: i, name, type, startSec, size: sizeLow });
    }

    // 4. MiniStream & MiniFAT (for small streams < miniStreamCutoff)
    const rootEntry = entries.find((e) => e.type === 5);
    const miniStream = rootEntry ? readChain(rootEntry.startSec, rootEntry.size) : new Uint8Array(0);
    let miniFat = new Uint32Array(0);
    if (firstMiniFatSector !== ENDOFCHAIN && firstMiniFatSector !== FREESECT && numMiniFatSectors > 0) {
      const mfBytes = readChain(firstMiniFatSector, numMiniFatSectors * sectorSize);
      const mfDv = new DataView(mfBytes.buffer, mfBytes.byteOffset, mfBytes.byteLength);
      miniFat = new Uint32Array(Math.floor(mfBytes.length / 4));
      for (let i = 0; i < miniFat.length; i++) miniFat[i] = mfDv.getUint32(i * 4, true);
    }

    function readMiniChain(startSec, size) {
      const out = new Uint8Array(size);
      let pos = 0;
      let sec = startSec;
      const visited = new Set();
      while (sec !== ENDOFCHAIN && sec !== FREESECT && sec < miniFat.length && pos < size && !visited.has(sec)) {
        visited.add(sec);
        const off = sec * miniSectorSize;
        const take = Math.min(miniSectorSize, size - pos, miniStream.length - off);
        if (take <= 0) break;
        out.set(miniStream.subarray(off, off + take), pos);
        pos += take;
        sec = miniFat[sec];
      }
      return out;
    }

    function readStream(entry) {
      if (!entry || entry.size === 0) return new Uint8Array(0);
      if (entry.size < miniStreamCutoff && entry.type !== 5 && miniStream.length > 0) {
        return readMiniChain(entry.startSec, entry.size);
      }
      return readChain(entry.startSec, entry.size);
    }

    return { entries, readStream };
  }

  // Decode HWP 5.0 HWPTAG_PARA_TEXT (tag_id === 67) UTF-16LE records
  function decodeHwpSectionRecords(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const paragraphs = [];
    let offset = 0;

    while (offset + 4 <= bytes.length) {
      const header = dv.getUint32(offset, true);
      offset += 4;
      const tagId = header & 0x3ff;
      let size = (header >>> 20) & 0xfff;
      if (size === 0xfff) {
        if (offset + 4 > bytes.length) break;
        size = dv.getUint32(offset, true);
        offset += 4;
      }
      if (offset + size > bytes.length) break;

      if (tagId === 67) {
        // HWPTAG_PARA_TEXT: UTF-16LE with HWP inline/extended control characters
        let text = '';
        let i = 0;
        while (i + 2 <= size) {
          const code = dv.getUint16(offset + i, true);
          i += 2;
          // Extended controls (16 bytes total: 2-byte char + 12-byte payload + 2-byte closing char)
          if (
            code === 1 || code === 2 || code === 3 || code === 11 || code === 12 ||
            code === 14 || code === 15 || code === 16 || code === 17 || code === 18 ||
            code === 21 || code === 22 || code === 23
          ) {
            i += 14;
            continue;
          }
          // Inline controls (16 bytes total)
          if (code === 4 || code === 5 || code === 6 || code === 7 || code === 8 || code === 9) {
            if (code === 9) text += '\t';
            i += 14;
            continue;
          }
          if (code === 10 || code === 13) {
            text += '\n';
          } else if (code === 24) {
            text += '-';
          } else if (code === 30 || code === 31) {
            text += ' ';
          } else if (code >= 32) {
            text += String.fromCharCode(code);
          }
        }
        const trimmed = text.replace(/\r/g, '').trim();
        if (trimmed) paragraphs.push(trimmed);
      }

      offset += size;
    }

    return paragraphs.join('\n');
  }

  async function extractHwp5Text(arrayBuffer) {
    const ole = parseOLE2(arrayBuffer);
    const headerEntry = ole.entries.find((e) => e.name === 'FileHeader');
    let isCompressed = true;
    let isEncrypted = false;
    if (headerEntry) {
      const hBytes = ole.readStream(headerEntry);
      if (hBytes.length >= 40) {
        const flags = new DataView(hBytes.buffer, hBytes.byteOffset, hBytes.byteLength).getUint32(36, true);
        isCompressed = Boolean(flags & 0x01);
        isEncrypted = Boolean(flags & 0x02);
      }
    }
    if (isEncrypted) {
      throw new Error('암호화된 HWP 파일은 파싱할 수 없습니다. 암호 해제 후 업로드해 주세요.');
    }

    const sections = ole.entries
      .filter((e) => e.type === 2 && /^Section\d+$/i.test(e.name))
      .sort((a, b) => parseInt(a.name.replace(/\D/g, ''), 10) - parseInt(b.name.replace(/\D/g, ''), 10));

    const parts = [];
    for (const sec of sections) {
      const raw = ole.readStream(sec);
      if (!raw.length) continue;
      const decoded = isCompressed ? await inflateRaw(raw) : raw;
      const text = decodeHwpSectionRecords(decoded);
      if (text) parts.push(text);
    }

    let fullText = parts.join('\n\n').trim();

    // Fallback to PrvText if BodyText sections yielded nothing
    if (!fullText) {
      const prv = ole.entries.find((e) => e.name === 'PrvText');
      if (prv) {
        const pBytes = ole.readStream(prv);
        fullText = new TextDecoder('utf-16le').decode(pBytes).replace(/\0/g, '').trim();
      }
    }

    return {
      format: 'hwp5',
      sectionCount: sections.length,
      text: fullText
    };
  }

  // Minimal HWPX (ZIP + XML) extractor using browser DecompressionStream
  async function extractHwpxText(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    const dv = new DataView(arrayBuffer);
    const texts = [];
    let offset = 0;

    while (offset + 30 <= u8.length) {
      if (dv.getUint32(offset, true) !== 0x04034b50) break;
      const method = dv.getUint16(offset + 8, true);
      const compSize = dv.getUint32(offset + 18, true);
      const nameLen = dv.getUint16(offset + 26, true);
      const extraLen = dv.getUint16(offset + 28, true);
      const name = new TextDecoder('utf-8').decode(u8.subarray(offset + 30, offset + 30 + nameLen));
      const dataStart = offset + 30 + nameLen + extraLen;
      const dataEnd = dataStart + compSize;

      if (/^Contents\/section\d+\.xml$/i.test(name) && compSize > 0 && dataEnd <= u8.length) {
        const comp = u8.subarray(dataStart, dataEnd);
        const xmlBytes = method === 8 ? await inflateRaw(comp) : comp;
        const xmlStr = new TextDecoder('utf-8').decode(xmlBytes);
        const cleaned = xmlStr
          .replace(/<hp:p\b[^>]*>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        if (cleaned) texts.push(cleaned);
      }

      if (compSize === 0 && (dv.getUint16(offset + 6, true) & 0x08)) {
        // Data descriptor fallback: scan for next PK\x03\x04
        let next = dataStart;
        while (next + 4 <= u8.length && dv.getUint32(next, true) !== 0x04034b50) next++;
        offset = next;
      } else {
        offset = dataEnd;
      }
    }

    return {
      format: 'hwpx',
      sectionCount: texts.length,
      text: texts.join('\n\n').trim()
    };
  }

  async function extractHwpText(fileOrBuffer) {
    const buf = fileOrBuffer instanceof ArrayBuffer
      ? fileOrBuffer
      : (typeof fileOrBuffer.arrayBuffer === 'function' ? await fileOrBuffer.arrayBuffer() : fileOrBuffer.buffer);
    const u8 = new Uint8Array(buf);
    if (u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04) {
      return extractHwpxText(buf);
    }
    return extractHwp5Text(buf);
  }

  // Parse Korean Church Bulletin structured fields from extracted HWP text
  function parseChurchBulletinText(rawText, fileName = '') {
    const text = String(rawText || '').replace(/\r/g, '');
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);

    // 1. Bulletin Date (e.g. "2026년 11월 29일")
    let bulletinDate = '';
    const dateMatch = text.match(/(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
    if (dateMatch) {
      bulletinDate = `${dateMatch[1]}-${String(dateMatch[2]).padStart(2, '0')}-${String(dateMatch[3]).padStart(2, '0')}`;
    } else {
      const fnMatch = String(fileName).match(/(\d{4})년\s*(\d{1,2})월/);
      bulletinDate = fnMatch
        ? `${fnMatch[1]}-${String(fnMatch[2]).padStart(2, '0')}-01`
        : new Date().toISOString().split('T')[0];
    }

    // 2. Issue Number (e.g. "제2026-48호")
    const issueMatch = text.match(/제\s*\d{2,4}\s*-\s*\d+\s*호/);
    const issueNo = issueMatch ? issueMatch[0].replace(/\s+/g, '') : '';

    // 3. Scripture, Sermon Title, Preacher
    let scripture = '';
    let sermonTitle = '';
    let preacher = '';
    for (let i = 0; i < lines.length; i++) {
      const compact = lines[i].replace(/\s+/g, '');
      if (compact.includes('성경말씀') && lines[i + 1]) {
        const m = lines[i + 1].match(/\(([^)]+)\)/);
        scripture = m ? m[1].trim() : lines[i + 1].replace(/[…·.]/g, '').trim();
      }
      if (compact.includes('말씀선포') && lines[i + 1]) {
        const m = lines[i + 1].match(/\(([^)]+)\)/);
        sermonTitle = m ? m[1].trim() : lines[i + 1].replace(/[…·.]/g, '').trim();
        if (lines[i + 2] && !lines[i + 2].includes('주기도문')) {
          preacher = lines[i + 2].trim();
        }
      }
    }
    if (!preacher) {
      const pMatch = text.match(/교역자\s*[:：]\s*([^\n]+)/);
      if (pMatch) preacher = pMatch[1].trim();
    }

    // 4. Activities & Announcements
    const thisWeekMatch = text.match(/이번\s*주\s*활동\s*[:：]\s*([^\n]+)/);
    const nextWeekMatch = text.match(/다음\s*주\s*활동\s*[:：]\s*([^\n]+)/);
    const thisWeekActivity = thisWeekMatch ? thisWeekMatch[1].replace(/[♥♡]/g, '').trim() : '';
    const nextWeekActivity = nextWeekMatch ? nextWeekMatch[1].replace(/[♥♡]/g, '').trim() : '';

    // Collect announcements between 어린이 광고 / 선생님 광고 and 헌금 내역
    const annLines = [];
    let inAnn = false;
    for (const line of lines) {
      const compact = line.replace(/\s+/g, '');
      if (compact === '어린이광고' || compact === '선생님광고' || compact === '광고') {
        inAnn = true;
        annLines.push(`[${line}]`);
        continue;
      }
      if (inAnn && (compact.startsWith('헌금내역') || compact.startsWith('교장:') || compact.startsWith('당신도그렇게'))) {
        inAnn = false;
        continue;
      }
      if (inAnn) annLines.push(line);
    }

    // 5. Offerings (주일 헌금, 감사 헌금, 전체 헌금)
    const parseMoney = (re) => {
      const m = text.match(re);
      return m ? parseInt(m[1].replace(/,/g, ''), 10) || 0 : 0;
    };
    const sundayOffering = parseMoney(/주일\s*헌금\s*[:：]\s*([\d,]+)\s*원/);
    const thanksOffering = parseMoney(/감사\s*헌금\s*[:：]\s*([\d,]+)\s*원/);
    const totalOffering = parseMoney(/전체\s*헌금\s*[:：]\s*([\d,]+)\s*원/) || (sundayOffering + thanksOffering);

    // 6. Per-Class Attendance & Score Table + Grand Totals
    let totalEnrolled = 0;
    let totalAttendance = 0;
    let totalScore = 0;
    const classStats = [];

    const totalIdx = lines.findIndex((l) => l.replace(/\s+/g, '') === '총인원');
    if (totalIdx !== -1) {
      const n1 = parseInt((lines[totalIdx + 1] || '').replace(/,/g, ''), 10);
      const n2 = parseInt((lines[totalIdx + 2] || '').replace(/,/g, ''), 10);
      const n3 = parseInt((lines[totalIdx + 3] || '').replace(/,/g, ''), 10);
      if (!isNaN(n1)) totalEnrolled = n1;
      if (!isNaN(n2)) totalAttendance = n2;
      if (!isNaN(n3)) totalScore = n3;
    }

    const tableHeaderIdx = lines.findIndex((l) => l.replace(/\s+/g, '') === '총점');
    if (tableHeaderIdx !== -1 && totalIdx !== -1 && totalIdx > tableHeaderIdx) {
      const tableLines = lines.slice(tableHeaderIdx + 1, totalIdx);
      let currentGrade = '';
      let i = 0;
      const isPhone = (s) => /^01[016789]-?\d{3,4}-?\d{4}$/.test(s.replace(/\s+/g, ''));
      const isInt = (s) => /^\d+$/.test(s.replace(/,/g, ''));
      const isScore = (s) => /^\*?\d+$/.test(s.replace(/,/g, ''));

      while (i < tableLines.length) {
        const line = tableLines[i];
        // Grade marker split vertically: "1", "학", "년" or "1학년"
        if (/^[1-6]$/.test(line) && tableLines[i + 1] === '학' && tableLines[i + 2] === '년') {
          currentGrade = `${line}학년`;
          i += 3;
          continue;
        }
        if (/^[1-6]\s*학년$/.test(line)) {
          currentGrade = line.replace(/\s+/g, '');
          i += 1;
          continue;
        }

        // Detect class entry: [className, teacherName, phoneNumber, ...students, numbers...]
        if (i + 2 < tableLines.length && isPhone(tableLines[i + 2])) {
          const className = line.replace(/\s+/g, '');
          const teacher = tableLines[i + 1].trim();
          const isNewFriends = className.includes('새친구');
          i += 3; // skip className, teacher, phone

          // Collect lines until next class/grade marker or end
          const block = [];
          while (i < tableLines.length) {
            const cur = tableLines[i];
            if (/^[1-6]$/.test(cur) && tableLines[i + 1] === '학' && tableLines[i + 2] === '년') break;
            if (/^[1-6]\s*학년$/.test(cur)) break;
            if (i + 2 < tableLines.length && isPhone(tableLines[i + 2])) break;
            block.push(cur);
            i++;
          }

          // Extract trailing numeric cells from block
          const nums = [];
          while (block.length > 0 && isScore(block[block.length - 1])) {
            nums.unshift(block.pop());
          }

          if (isNewFriends) {
            const att = nums.length >= 1 ? parseInt(nums[nums.length - 1].replace(/\D/g, ''), 10) || 0 : 0;
            classStats.push({
              grade: '새친구',
              className: '새친구',
              teacher,
              enrolled: 0,
              attendance: att,
              score: 0,
              isPerfect: false
            });
          } else {
            let enrolled = 0;
            let attendance = 0;
            let score = 0;
            let isPerfect = false;
            if (nums.length >= 3) {
              enrolled = parseInt(nums[0].replace(/\D/g, ''), 10) || 0;
              attendance = parseInt(nums[1].replace(/\D/g, ''), 10) || 0;
              isPerfect = nums[2].startsWith('*');
              score = parseInt(nums[2].replace(/\D/g, ''), 10) || 0;
            } else if (nums.length === 2) {
              enrolled = parseInt(nums[0].replace(/\D/g, ''), 10) || 0;
              attendance = parseInt(nums[1].replace(/\D/g, ''), 10) || 0;
            } else if (nums.length === 1 && isInt(nums[0])) {
              attendance = parseInt(nums[0].replace(/\D/g, ''), 10) || 0;
            }
            classStats.push({
              grade: currentGrade || '기타',
              className,
              teacher,
              enrolled,
              attendance,
              score,
              isPerfect
            });
          }
          continue;
        }
        i++;
      }

      // Compute fallback totals if 총인원 row was absent
      if (!totalEnrolled && classStats.length) totalEnrolled = classStats.reduce((a, c) => a + c.enrolled, 0);
      if (!totalAttendance && classStats.length) totalAttendance = classStats.reduce((a, c) => a + c.attendance, 0);
      if (!totalScore && classStats.length) totalScore = classStats.reduce((a, c) => a + c.score, 0);
    }

    // 7. Memory Verse (이번 주 말씀 암송)
    let memoryVerse = '';
    const mvIdx = lines.findIndex((l) => l.includes('이번 주 말씀 암송'));
    if (mvIdx !== -1 && lines[mvIdx + 1]) {
      memoryVerse = lines[mvIdx + 1].trim();
    }

    // Privacy: mask personal phone numbers (010-XXXX-XXXX) before saving/AI processing
    const sanitizedRawText = text.replace(/010-\d{3,4}-\d{4}/g, '010-****-****');

    return {
      bulletinDate,
      issueNo,
      fileName,
      sermonTitle,
      scripture,
      preacher,
      thisWeekActivity,
      nextWeekActivity,
      announcements: annLines.join('\n'),
      memoryVerse,
      sundayOffering,
      thanksOffering,
      totalOffering,
      totalEnrolled,
      totalAttendance,
      totalScore,
      classStats,
      rawText: sanitizedRawText
    };
  }

  globalScope.HwpParser = { extractHwpText, parseChurchBulletinText };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { extractHwpText, parseChurchBulletinText };
  }
})(typeof window !== 'undefined' ? window : globalThis);
