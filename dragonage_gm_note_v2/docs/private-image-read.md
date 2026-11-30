# 비공개 이미지 전환 1단계: 인증 조회 API

> 현재 3단계 소스에서는 등록 설정이 필수입니다. `DRIVE_IMAGE_READ_REGISTRY`가 true가 아니면 신규 업로드를 중단하며, 예전 공개 Apps Script 배포로도 업로드하지 않습니다. 아래의 선택적 등록 설명은 1단계 당시 동작입니다. 현재 운영 순서는 [3단계 문서](private-image-sharing.md)를 따릅니다.

2026-11-26. 서버 API 구현 단계입니다. 이 변경만으로 기존 Drive 이미지의 공개 공유가 해제되지는 않습니다. 프런트엔드 전환과 기존 파일의 공유 권한 변경은 다음 단계입니다.

## 구현한 경계

`POST /functions/v1/drive-image-read`에 `Authorization: Bearer <사이트 로그인 JWT>`와 JSON `{ "id": "Drive 파일 ID" }`를 보냅니다. 토큰을 URL에 넣지 않습니다.

1. Supabase Auth의 `getUser(token)`으로 토큰을 검증합니다.
2. 계정 활성 상태와 GM 역할을 서버 RPC로 검사합니다. GM이 아니면 유효한 플레이어·팀·캠페인 연결이 있어야 합니다. 팀 없는 로그인 계정을 GM처럼 취급하지 않습니다.
3. 서버 전용 `drive_image_assets` 등록부에서 파일 종류와 소속을 읽습니다. 브라우저는 등록부를 조회·등록·수정할 수 없습니다. 요청의 `teamId`, `isGM`, URL 같은 추가 필드는 거부합니다.
4. 사용자 JWT로 `SECURITY INVOKER` RPC를 호출해 실제 이미지 참조 행의 RLS를 적용합니다. 갤러리/캐릭터/NPC/게시글/댓글별로 등록된 소속과 참조가 맞아야 합니다. 플레이어 프로필은 기존 공개 필드 전용 RPC를 사용합니다.
5. 허용된 경우에만 서버 비밀값으로 Apps Script의 `read` 작업을 호출합니다. Drive 지정 폴더 안의 GM-note 파일이며 삭제 보관·휴지통 상태가 아니어야 합니다. 반환 바이트도 10MB 제한과 이미지 형식/시그니처를 검증합니다.
6. 이미지 바이트만 반환합니다. Google URL, Google 토큰, 서비스 키는 응답하지 않습니다. 모든 응답은 `private, no-store`이고 이미지는 `nosniff`로 전달됩니다.

익명/잘못된 JWT는 401, 비활성·팀 미연결 계정은 403입니다. 미등록 파일과 접근할 수 없는 파일은 동일한 404 응답입니다. 권한 DB/RPC 장애는 503으로 닫히며 Drive를 호출하지 않습니다. 서버 로그에 파일 ID·토큰·비밀값·이미지 바이트를 기록하지 않습니다.

이미지 URL을 다른 게시글에 복사하는 것만으로 파일 종류나 소속이 바뀌지는 않습니다. 등록부는 업로드 서버가 검증한 정보로만 작성하며, 파일 ID의 소유자·종류·소속을 재등록으로 바꿀 수 없습니다. 기존 게시판이 모든 활성 팀의 게시글을 로그인 사용자에게 공유하는 경우에는 그 기존 RLS 범위를 따릅니다. 모든 팀 이미지를 무조건 자기 팀으로 제한하는 별도 정책 변경은 아닙니다.

## 코드와 SQL

- `supabase/functions/drive-image-read/index.ts`, `handler.mjs`: 조회 API.
- `supabase/migration_drive_image_read.sql`: 서버 전용 등록부, 서버 전용 등록 RPC, 사용자 RLS로 실행되는 참조 검사 RPC. 기존 데이터·RLS는 변경하지 않습니다. 등록부가 기존 캐릭터/팀 삭제를 막지 않도록 기존 테이블에 새 FK 제약을 걸지 않았습니다.
- `google-apps-script/Code.gs`: 인증된 `read` 작업 추가. 업로드 공유 설정은 유지합니다.
- `supabase/functions/drive-image-upload/index.ts`: 선택적으로 파일 소속을 등록합니다. `DRIVE_IMAGE_READ_REGISTRY=true`일 때만 사용하므로 기존 배포는 SQL 적용 전에도 종전 방식으로 동작합니다. 등록 실패 시 성공으로 처리하지 않습니다.
- `drive-image-upload/protocol.mjs`: 기존 32KiB 응답 제한은 유지하고 이미지 조회 호출에만 별도 제한을 허용합니다.

## 검증

전체 Node 테스트: 158개 중 157개 통과, 실패 0개, 건너뜀 1개. 기존 activity SQL 테스트는 필수 환경 설정이 없어 건너뛰었습니다.

새 Node/Apps Script 모의 검사 및 임시 PGlite PostgreSQL 검사 44개가 통과했습니다. 실제 운영 데이터나 외부 Google 파일을 사용하지 않았습니다. PostgreSQL 검사에서는 프로젝트의 실제 GM/플레이어 문맥 함수와 새 마이그레이션을 로드하고, 소형 테스트 스키마에 대표 RLS를 구성했습니다. 운영 DB 전체 정책의 동일성을 입증하는 검사는 아닙니다.

검사 범위: 잘못된/누락 JWT, 비활성·팀 미연결 계정, 타 캠페인 갤러리, 미공개 NPC, 동결 팀의 게시글·댓글, 가짜 공개 참조, 등록부 권한/소속 변경 거부, URL·권한 파라미터 삽입, 크기 제한, HTML/SVG/잘못된 시그니처, Drive 폴더 밖/삭제 파일, 공유 설정 불변, 업로드 등록 옵션의 호환성.

```powershell
# PGlite는 앱 런타임 의존성이 아닙니다. 별도 테스트 설치의 실제 모듈 경로를 지정합니다.
$env:GM_IMAGE_PGLITE_PATH = '<테스트용 PGlite 설치>/dist/index.js'
node --test tests/drive-image-read.test.mjs tests/drive-image-read-sql.test.mjs
```

환경 변수가 없으면 SQL 테스트는 건너뜁니다. 테스트 통과와 실제 운영 배포 검증을 구분해야 합니다.

## 운영 반영 순서 — 이번 작업에서는 실행하지 않음

1. 현재 DB와 기존 Apps Script 배포 버전을 보관합니다.
2. 선택한 프로젝트에 `supabase/migration_drive_image_read.sql`을 적용합니다. 기존 로그인·게시판·이미지·NPC 스키마와 역할 함수가 먼저 있어야 합니다. 트랜잭션 실패 시 일부만 적용하지 않습니다.
3. 기존 Apps Script 프로젝트의 `Code.gs`를 갱신하고 기존 웹 앱 배포를 새 버전으로 업데이트합니다. 배포 URL과 `SHARED_SECRET`을 바꾸거나 공개하지 않습니다.
4. 정확한 Supabase 프로젝트를 지정하여 `drive-image-upload`와 `drive-image-read`를 배포합니다. 새 조회 함수는 JWT를 내부에서 검증하므로 `config.toml`의 `verify_jwt=false`만 보고 무인증으로 판단하면 안 됩니다.
5. 서버 설정 `DRIVE_IMAGE_READ_REGISTRY=true`를 켭니다. `VUE_APP_` 변수로 넣지 않습니다. 이제 정상 업로드를 완료하고 DB 참조까지 저장한 새 이미지로 조회를 시험합니다.
6. GM·허용 플레이어·다른 캠페인·비활성·비로그인 조건에서 실제 응답을 확인합니다. 운영 레이트 제한과 용량/실행 시간 모니터링도 배포 환경에서 확인합니다.

기존 이미지에는 등록부가 아직 없습니다. 기존 공개 URL을 근거로 브라우저가 자동 등록하게 만들면 안 됩니다. 기존 파일은 서버 측 소유·소속 검증을 거친 별도 이관으로 등록해야 하며, 이번 단계에서는 이관하거나 공유 권한을 변경하지 않았습니다. 미등록 기존 파일을 새 API로 조회하면 404가 의도된 응답입니다.

2단계에서는 `<img>`의 공개 Drive URL을 인증 요청으로 받은 Blob URL로 교체하고, 로그아웃/컴포넌트 해제 시 Blob URL을 폐기합니다. 3단계에서 신규·기존 파일과 상위 폴더의 공개 권한을 해제합니다. 기존 Discord 미리보기 등 공개 URL 의존 기능은 별도 조정이 필요합니다.

## 되돌리기

먼저 서버의 `DRIVE_IMAGE_READ_REGISTRY`를 끄면 기존 업로드 흐름을 사용할 수 있습니다. 아직 프런트엔드/공유 권한을 전환하지 않았으므로 이 단계의 API를 사용하지 않아도 기존 이미지 표시는 유지됩니다. 기존 수정 파일의 원문과 적용 해시는 프로젝트 `backup/security-private-image-read-<시각>/`에 있습니다. 등록부는 삭제하지 말고 보관하고, 2·3단계가 적용된 후에는 이 단계만 단독으로 되돌리지 않습니다.


## 2단계 소스 구현 상태

프런트엔드 소스는 인증된 Blob 표시 방식으로 전환했습니다. 배포 전 조건, 토큰 이력 SQL 보완과 검증 범위는 [2단계 문서](private-image-display.md)에 정리했습니다. 운영 배포와 Drive 공유 변경은 수행하지 않았습니다.
