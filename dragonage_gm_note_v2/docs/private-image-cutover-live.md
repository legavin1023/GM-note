# 비공개 이미지 전환 완료 기록

2026-11-27, 컴퓨터 제어 없이 CLI와 공식 API로 기존 이미지의 공개 공유 해제 및 접근 검사를 완료했다. 이 문서의 완료 범위는 아래에서 실제 확인한 이미지와 API다. 실제 브라우저 화면·로그아웃·캐시 검사를 수행한 결과는 아니다.

## 실제 운영 결과

- 서비스 이미지 **191개**, 폴더 **6개**의 ACL을 변경 전후 모두 읽었다. 이미지의 공개 링크 권한 **191건을 제거**, 잔여 `anyone`·`domain` 권한 **0건**을 확인했다.
- 기존 사용자·그룹 권한이 전부 동일함을 비교했다. 파일 ID 집합, 이름·부모·MIME·크기·MD5 등 수집한 메타데이터도 동일하다. 이미지 데이터를 수정하거나 재압축하지 않았다.
- Google 로그인·쿠키·OAuth 토큰 없이 191개 파일의 원본과 썸네일 **382개 경로 모두 차단**을 확인했다. 공개 이미지 바이트를 반환한 파일 0개, 판단 불가 0개다. 190개는 DB 참조, 나머지 1개는 미참조 서비스 파일이다.
- 공개 공유 해제 **후** 실제 GM 세션에서 DB 참조 이미지 **190/190개 조회 성공**, 원본 SHA-256 전부 일치.
- 실제 기존 플레이어 세션에서 자기 캐릭터·공개 NPC 조회 허용과 미래 미공개 NPC 거부, **3/3건 통과**.
- 비인증 API 검사 **6/6건 통과**: 누락·잘못된·익명 프로젝트 키 토큰 401, 외부 Origin 403, GET 405, 허용 사이트 OPTIONS 204.
- 운영 등록부: 참조 190개, 등록 190개, 미등록 0개. 운영 정적 파일 **47/47개**가 검증한 빌드와 SHA-256 일치.
- 로컬 자동 검사 **203/203개 통과**, 실패·건너뜀 0개. 모의 API, PGlite RLS, Vue 메모리 렌더링, ACL 변경·재개 및 원격 소스 보존 검사를 포함한다.
- 실제 GM·플레이어 테스트는 메일 없이 만든 일시 세션을 사용했고 해당 세션만 종료했다. 다른 기존 로그인 세션을 전체 종료하지 않았다.

## 적용한 변경

인증된 API가 등록된 이미지의 소속과 실제 호출자의 RLS를 확인한 후 이미지 바이트를 반환한다. 프런트엔드는 Blob URL로 표시하고 Google 공개 이미지 URL로 우회하지 않는다. 운영 프런트엔드 배포는 `dpl_2AqFynkkm6Yuae5KUMbazCCmtQcF`, 기존 Apps Script 배포 URL의 현재 코드 버전은 **15**다. 기존 원격 보조 코드와 매니페스트를 보존했다.

기존 이미지 두 개의 조회 호환 문제도 수정했다. `29dcabbf9512…`는 10,656,595바이트 JPEG로 기존 10MiB 조회 한도를 넘었고, `6295d873ecd0…`는 PNG로 등록됐으나 실제 바이트가 JPEG였다. 기존 이미지 조회만 16MiB로 허용하고 래스터 서명으로 MIME을 판별한다. 새 업로드 한도는 여전히 10MiB다. Edge의 대용량 Base64 변환 메모리 문제를 고쳤으며 해당 이미지들도 실제 조회·해시 검사에 통과했다. 위 식별자는 원본 Drive ID의 SHA-256 앞부분이다.

썸네일 검사에서는 `lh3.googleusercontent.com` 다음의 `work.fife.usercontent.google.com`이 Google 로그인으로 이동하는 경로를 확인했다. 처음 검사는 이 호스트를 지원하지 않아 판단 불가였고, 이를 성공으로 취급하지 않았다. 실제 경로와 [Google 공식 Drive 허용 도메인 목록](https://knowledge.workspace.google.com/admin/drive/drive-and-sites-firewall-and-proxy-settings)을 확인해 관측한 정확한 호스트만 추가하고 전부 재검사했다. 유사한 외부 호스트는 계속 거부한다.

## 검증하지 않은 범위

- 실제 브라우저 화면, 브라우저 로그아웃·캐시, Foundry 월드 판정은 실행하지 않았다.
- 운영에 비활성 캐릭터와 해당 플레이어의 다른 캠페인 토큰 검사 대상이 없어 그 조건의 실제 계정 시험은 수행하지 않았다. 관련 모의 RLS 검사를 운영 시험으로 주장하지 않는다.
- 실제 새 이미지 업로드 시험은 수행하지 않았다. 신규 업로드의 비공개 저장 코드는 운영 배포됐고 자동 검사했다.
- 이미 외부에서 내려받거나 재게시한 이미지 사본의 삭제 여부를 검증한 것은 아니다. 공개 URL 노출이 Google 계정 비밀번호·OAuth 토큰 탈취를 입증하는 것도 아니다.

## 원본·변경 후 백업

암호화 자료는 `data/drive-migration/private-cutover/`에 있다. 기존 로컬 복구 설정의 암호화 키로 읽으며 비밀번호·토큰·키 값을 보고서에 넣지 않았다.

- `source.enc`, `drive-inventory.enc`: 원본 참조·소속과 인증된 서비스 파일 191개 목록.
- `registry-plan.enc`, `registry-after.enc`: 이미지 등록 계획과 적용 후 확인.
- **`drive-acl-plan.enc`**: 변경 전 191개 파일·6개 폴더의 전체 ACL. 저장 후 복호화·읽기 검증 완료.
- **`drive-acl-after.enc`**: 변경 후 전체 ACL과 적용 전 검사 근거. 복호화·읽기 검증 완료.
- **`drive-acl-journal.enc`**: 191건 완료, 미완료 대기 작업 없음, 완료 시각 기록. 변경 전마다 대기 기록을 저장하고 읽은 뒤 삭제했으며, 삭제 후 서버 권한을 다시 확인했다.
- **`gas-before-legacy-fix.enc`**: 실제 변경 전 원격 소스·매니페스트와 기존 배포 버전 14.
- `gas-after-legacy-fix.enc`, `gas-legacy-deployment-journal.enc`: 버전 15 소스·배포·운영 식별값 및 변경 이력.

추가 백업은 다음과 같다.

- 전체 원본 DB·소스: `backup-output/migration-2026-11-26T10-41-13-675Z/gm-note-portable.enc`. 해독·읽기 검증 완료. 이 묶음에 Drive 이미지가 중복 저장됐다는 의미는 아니다. 이미지 원본은 변경하지 않았고 기존 Drive·Google 백업에 남아 있다.
- 변경 전 Edge: `backup/security-live-private-images-20261126/remote-functions-before/`.
- 과거 GAS 버전 13 소스: 같은 migration 백업 폴더의 `gas-before-version13.gs`.
- 로컬 호환 수정 전: `backup/security-legacy-images-20261126-202710/`.
- 적용한 핵심 소스 19개: `backup/security-final-cutover-20261127/applied/`. 복사 후 SHA-256을 대조했으며 목록은 `applied-manifest.json`이다. 자격 증명은 이 소스 묶음에 포함하지 않는다.
- 이전 진행 보고서: `backup/security-final-cutover-20261127/docs/private-image-cutover-live.before-completion.md`.

## 재검사·재개·복구

프로젝트 루트에서 다음 명령으로 동일한 실제 검사를 다시 실행할 수 있다. 인증 검사 도구는 기존 계정의 임시 세션만 생성하고 로컬 범위로 종료한다. 익명 검사 도구는 이미지 요청에 로그인 인증정보를 첨부하지 않는다.

```powershell
node --use-system-ca --use-env-proxy scripts/google-maintenance/verify-service-images.mjs
node --use-system-ca --use-env-proxy scripts/google-maintenance/verify-gm-images.mjs
node --use-system-ca --use-env-proxy scripts/google-maintenance/verify-player-images.mjs
```

ACL 적용 도구는 `scripts/google-maintenance/drive-privacy.mjs`다. `apply <새로운-190개-전체-성공-보고서.json>`는 직전 30분 안에 실제 GM 190개가 모두 성공한 검사, 원본 ACL 백업, 소유권·정확한 서비스 파일 집합·협업자 불변성 검사를 요구한다. 완료한 ACL을 다시 적용해도 이미 제거된 권한을 복구하지 않는다. 중단 시 같은 원본 계획과 journal로 재개한다. **삭제를 시작한 뒤 `plan`으로 원본 계획을 덮어쓰지 않는다.** 새 파일·메타데이터·협업자 변경은 중단하고 새 범위를 별도로 조사한다.

GAS 적용 도구는 `scripts/google-maintenance/deploy-gas.mjs`다. 기존 배포 URL을 유지하며 변경 전 원격 소스와 매니페스트를 먼저 암호화 백업한다. HEAD만 갱신된 뒤 실패한 경우에도 원본 백업을 덮어쓰지 않고 재개하며, 다른 원격 소스 변경을 발견하면 중단한다. 다시 배포하려면 공식 Apps Script OAuth 범위와 소유자의 Apps Script API 사용 설정이 필요하다. 인증 파일은 저장소 밖에 보관한다.

GAS를 되돌려야 한다면 `gas-before-legacy-fix.enc`의 `deployment.deploymentConfig`에 기록된 기존 버전 14와 같은 배포 ID를 공식 `projects.deployments.update` API로 지정한다. HEAD 소스까지 복원할 때는 같은 백업의 `content.files`를 사용한다. 버전 14는 기존 두 이미지의 호환 문제가 다시 나타날 수 있으므로 복구 후 실제 조회를 재검사한다.

ACL 원본은 복구 근거로 보존한다. 공개 `anyone`·`domain` 권한을 복원하면 외부 접근이 다시 열리므로 자동으로 롤백하지 않는다. 특정 권한 복원이 필요한 경우 해당 파일의 원본 ACL과 변경 후 ACL을 비교해 필요한 항목만 Google Drive의 `permissions.create`로 복원한다. 이미지 내용과 문서 참조를 복원할 필요는 이번 ACL 작업에서 발생하지 않았다.

공식 Google SDK Drive 인증은 에디터 인증과 분리된 `%LOCALAPPDATA%\gm-note-maintenance\gcloud-drive`를 사용한다. Apps Script 자격 증명은 같은 유지보수 폴더의 `google-owner.enc`에 암호화되어 있다. CLI 설치가 제거됐다면 `scripts/google-maintenance/auth.mjs`에서 사용하는 Google 공식 `@google/clasp` 의존성과 시스템 신뢰 인증서 구성을 먼저 복원한다. 인증 로그에서 토큰을 회수하는 방식은 실행하지 않았다.

## 최종 증거

- 종합·재개 상태: `data/drive-diagnostics/private-cutover-final.json`, `private-cutover-progress.json`.
- 공유 해제 후 익명 191개·382경로 및 API 6건: `service-image-access-1795746241510.json`.
- 공유 해제 후 실제 GM 190개 해시 일치: `authenticated-image-access-1795746254689.json`.
- 공유 해제 후 실제 플레이어: `player-image-access-1795746028392.json`.
- 공유 해제 전 실제 GM 전체 성공: `authenticated-image-access-1795745669637.json`.
- 현재 등록부·API·서버 버전: `live-pre-cutover-final.json`.
- 운영 빌드 해시: `private-production-assets-legacy.json`.
- 자동 검사 203개: `local-private-tests-20261127.log`.

위 JSON·로그는 모두 `data/drive-diagnostics/`에 있다. 과거 공개 열람 기록과 초기 판단 불가 결과도 각 타임스탬프 파일로 남겼다. 시간은 JSON에서 UTC, 사용자 안내에서는 한국 시각을 기준으로 한다.
