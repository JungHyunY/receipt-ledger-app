/**
 * Yoonikon Receipt Ledger — Google Drive WebP Storage Bridge (Google Apps Script)
 *
 * [설치 방법 - 1분 소요, 완전 무료 15GB]
 * 1. https://script.google.com 접속 → 새 프로젝트 생성
 * 2. 이 파일 내용을 전체 붙여넣기 후 저장
 * 3. 프로젝트 설정(톱니바퀴) → 스크립트 속성(Script Properties) 추가:
 *    - GAS_SECRET        : 임의의 긴 비밀키 (Cloudflare Pages 환경변수 GAS_SECRET과 동일하게 설정)
 *    - ROOT_FOLDER_NAME  : (선택) 기본값 "교회회계_영수증보관함"
 *    - ROOT_FOLDER_ID    : (선택) 이미 만들어둔 특정 폴더 ID가 있다면 입력
 * 4. 배포 → 새 배포 → 유형: "웹 앱"
 *    - 다음 사용자 권한으로 실행: "나(Me)"
 *    - 액세스 권한이 있는 사용자: "모든 사용자(Anyone)"
 * 5. 발급된 웹 앱 URL(https://script.google.com/macros/s/.../exec)을
 *    Cloudflare Pages 환경변수 GAS_BRIDGE_URL에 등록
 */

function getConfig_() {
  const props = PropertiesService.getScriptProperties();
  return {
    secret: props.getProperty('GAS_SECRET') || '',
    rootFolderId: props.getProperty('ROOT_FOLDER_ID') || '',
    rootFolderName: props.getProperty('ROOT_FOLDER_NAME') || '교회회계_영수증보관함'
  };
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateRootFolder_(cfg) {
  if (cfg.rootFolderId) {
    try {
      return DriveApp.getFolderById(cfg.rootFolderId);
    } catch (e) {
      // Fall back to name lookup if ID is invalid
    }
  }
  const it = DriveApp.getFoldersByName(cfg.rootFolderName);
  if (it.hasNext()) return it.next();
  return DriveApp.createFolder(cfg.rootFolderName);
}

function getOrCreateYearFolder_(rootFolder, yearStr) {
  const safeYear = String(yearStr || new Date().getFullYear()).replace(/[^0-9]/g, '') || String(new Date().getFullYear());
  const folderName = safeYear + '년_영수증';
  const it = rootFolder.getFoldersByName(folderName);
  if (it.hasNext()) return it.next();
  return rootFolder.createFolder(folderName);
}

function doGet(e) {
  try {
    const cfg = getConfig_();
    const params = (e && e.parameter) || {};
    if (cfg.secret && params.secret !== cfg.secret) {
      return jsonOut_({ ok: false, error: 'Unauthorized' });
    }

    const action = params.action || 'ping';

    if (action === 'ping') {
      const root = getOrCreateRootFolder_(cfg);
      return jsonOut_({
        ok: true,
        folderName: root.getName(),
        folderId: root.getId(),
        folderUrl: root.getUrl()
      });
    }

    if (action === 'get') {
      const fileId = params.fileId;
      if (!fileId) return jsonOut_({ ok: false, error: 'Missing fileId' });
      const file = DriveApp.getFileById(fileId);
      const blob = file.getBlob();
      const base64 = Utilities.base64Encode(blob.getBytes());
      return jsonOut_({
        ok: true,
        fileId: file.getId(),
        fileName: file.getName(),
        mimeType: blob.getContentType() || 'image/webp',
        base64: base64
      });
    }

    return jsonOut_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function doPost(e) {
  try {
    const cfg = getConfig_();
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');

    if (cfg.secret && body.secret !== cfg.secret) {
      return jsonOut_({ ok: false, error: 'Unauthorized' });
    }

    const action = body.action || 'upload';

    if (action === 'upload') {
      const base64 = body.base64;
      if (!base64) return jsonOut_({ ok: false, error: 'Missing base64 payload' });

      const mimeType = body.mimeType || 'image/webp';
      const rawName = (body.fileName || ('receipt_' + Date.now() + '.webp')).replace(/[\\/:*?"<>|]/g, '_');
      const year = body.year || new Date().getFullYear();

      const rootFolder = getOrCreateRootFolder_(cfg);
      const yearFolder = getOrCreateYearFolder_(rootFolder, year);

      const bytes = Utilities.base64Decode(base64);
      const blob = Utilities.newBlob(bytes, mimeType, rawName);
      const created = yearFolder.createFile(blob);

      return jsonOut_({
        ok: true,
        fileId: created.getId(),
        fileName: created.getName(),
        mimeType: mimeType,
        year: String(year),
        folderId: yearFolder.getId(),
        webViewLink: created.getUrl()
      });
    }

    if (action === 'delete') {
      const fileId = body.fileId;
      if (!fileId) return jsonOut_({ ok: false, error: 'Missing fileId' });
      const file = DriveApp.getFileById(fileId);
      file.setTrashed(true);
      return jsonOut_({ ok: true, fileId: fileId, trashed: true });
    }

    return jsonOut_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}
