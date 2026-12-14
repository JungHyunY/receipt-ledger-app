# 0원 서버리스 배포 가이드 (Cloudflare Pages + D1 + Google Drive WebP + Gemini)

## 1단계: Google Drive 영수증 폴더 브릿지 배포 (무료 15GB)
1. [Google Apps Script](https://script.google.com)에서 새 프로젝트 생성.
2. `gas/Code.gs` 파일 내용을 그대로 붙여넣기 후 저장.
3. 좌측 **프로젝트 설정(톱니바퀴) → 스크립트 속성**에 아래 항목 추가:
   - `GAS_SECRET`: 임의의 비밀 문자열 (예: `church-ledger-2026-secret`)
   - `ROOT_FOLDER_NAME`: `교회회계_영수증보관함` (자동 생성됨, 연도별 `2026년_영수증` 하위 폴더 자동 정리)
4. 우측 상단 **배포 → 새 배포 → 웹 앱**:
   - 실행 주체: **나(Me)**
   - 액세스 권한: **모든 사용자(Anyone)**
5. 발급된 `https://script.google.com/macros/s/.../exec` URL 복사.

## 2단계: Cloudflare D1 DB 생성 및 기존 데이터 이관 (무료 5GB)
```powershell
cd D:\projects\receipt-ledger-app
npx wrangler login
npx wrangler d1 create receipt-ledger-db
```
- 출력된 `database_id`를 `wrangler.toml`의 `database_id`에 붙여넣기.
- 스키마 및 기존 로컬 데이터(`data/receipts.db`) 이관:
```powershell
node scripts/export-sqlite-to-d1.js
npx wrangler d1 execute receipt-ledger-db --remote --file=migrations/0001_init.sql
npx wrangler d1 execute receipt-ledger-db --remote --file=migrations/0002_seed_local_data.sql
```

## 3단계: Cloudflare Pages 배포 및 환경변수 설정 (무료 무제한 대역폭)
```powershell
npx wrangler pages deploy public --project-name=receipt-ledger-app
```
- Cloudflare 대시보드 → **Workers & Pages → receipt-ledger-app → Settings → Environment variables**에 아래 시크릿 추가:
  - `APP_PIN`: 웹 접속용 관리자 PIN 비밀번호 (예: `2026!`)
  - `GEMINI_API_KEY`: [Google AI Studio](https://aistudio.google.com/app/apikey) 무료 발급 키
  - `GAS_BRIDGE_URL`: 1단계에서 발급받은 Google Apps Script 웹앱 URL
  - `GAS_SECRET`: 1단계에서 설정한 `GAS_SECRET`
- **Settings → Functions → D1 database bindings**에서 변수명 `DB`에 `receipt-ledger-db` 연결 후 재배포하면 완료.
