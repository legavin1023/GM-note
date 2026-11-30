# 비공개 이미지 전환 운영 기록 · 2026-11-26

현재 상태: **운영 프런트엔드·인증 조회 API·등록부 적용 완료. 기존 이미지의 공개 공유 해제는 아직 미실행.** Apps Script의 기존 이미지 호환 수정에 필요한 별도 승인 대기 중이다. 이 문서는 과거 18:26 익명 검사 결과와 이후 적용 결과를 구분한다.

## 실제 적용·검증한 내용

- 운영 주소: https://gm-note-henna.vercel.app
- 운영 배포: `dpl_2AqFynkkm6Yuae5KUMbazCCmtQcF`. 새 빌드의 정적 파일 **47개 전부**를 운영 HTTP 응답과 SHA-256으로 대조했다. 화면을 조작한 결과는 아니다.
- `drive-image-read`, 비공개 업로드 함수 및 이미지 등록·권한 SQL을 배포했다. 참조 190개, 등록 190개, 미등록 0개다. 기존 콘텐츠 행과 RLS 정책은 유지했다.
- 실제 비인증 API 검사 6개가 통과했다. 누락 토큰 401, 잘못된 토큰 401, 익명 프로젝트 키를 Bearer로 사용한 경우 401, 외부 Origin 403, GET 405, 허용 사이트 OPTIONS 204를 각각 확인했다.
- 실제 기존 GM 계정의 일시 세션으로 190개 파일을 조회·스트리밍 해시 비교했다. 최초 187개 통과. 실패 3개 중 메모리 수정 후 1개를 추가 확인했다. **누적 서로 다른 이미지 188개 확인, 2개 미해결**이며 190개 전체 재검사가 통과한 것으로 처리하지 않는다.
- 실제 기존 플레이어 세션의 자기 캐릭터 이미지·공개 NPC 조회와 미래 미공개 NPC 차단, 총 3건 통과. 메일을 발송하지 않았고 테스트 세션만 `scope: "local"`로 종료했다. 기존 로그인 세션을 전체 종료하지 않았다.
- 운영에 비활성 캐릭터가 없고 해당 플레이어에게 다른 캠페인 토큰 검사 대상이 없어 그 두 가지 실제 계정 검사는 수행하지 않았다. 관련 조건의 모의 Auth/RLS 검사는 운영 시험과 구분한다.
- 전체 로컬 자동 검사 **200개 통과, 실패·건너뜀 0개**. Node 모의 API, PGlite RLS, Vue 메모리 렌더링 및 배포·ACL 중단 재개 검사를 포함한다.
- 이번 단계에서는 컴퓨터/UI 제어를 사용하지 않았다. 실제 브라우저 화면, 브라우저 로그아웃·캐시, Foundry 월드에서 실행한 시험으로 주장하지 않는다.

## 남은 이미지 두 개와 준비된 수정

보고서에는 원본 Drive ID 대신 SHA-256 앞부분만 적었다.

- `29dcabbf9512`: JPEG 10,656,595바이트. 현재 GAS 읽기 제한 10MiB보다 크다.
- `6295d873ecd0`: Drive MIME은 PNG지만 원본 서명은 JPEG다. 원본을 읽고 첫 16바이트를 확인했다.

새 서버 코드는 기존 파일 조회만 16MiB까지 허용하고 허용된 래스터 형식의 실제 서명으로 MIME을 판별한다. Edge의 `Uint8Array.from(string, callback)`를 직접 바이트 복사로 바꿔 9MB 파일에서 실제 발생했던 메모리 제한 오류도 해결했다. 프런트엔드와 Edge 수정은 운영 반영됐지만 GAS의 두 변경은 아직 미배포다. **새 업로드 10MiB 제한은 그대로이며 이미지 원본 바이트를 변경·재압축하지 않았다.**

`google-apps-script/Code.gs`와 `data/drive-diagnostics/Code-with-backup.gs`에 수정본이 있다. `scripts/google-maintenance/deploy-gas.mjs`는 공식 Apps Script API로 기존 배포 URL을 유지하면서 확인된 읽기 블록만 고친다. 실제 원격 소스·매니페스트 전체를 먼저 암호화 백업하고 읽어 검사하며 다른 보조 파일을 보존한다. HEAD 갱신 뒤 실패해도 원본 백업을 덮어쓰지 않고 재개한다. 예상하지 않은 원격 변경은 중단한다.

## 실제 확보한 백업

- 전체 원본 DB·소스: `backup-output/migration-2026-11-26T10-41-13-675Z/gm-note-portable.enc`. 해독·읽기 검증 완료. 이 파일에 Drive 이미지 원본이 중복 포함됐다고 주장하지 않는다. 이미지 원본은 기존 Google 백업 체계와 Drive에 남아 있다.
- 변경 전 원격 Edge 소스: `backup/security-live-private-images-20261126/remote-functions-before/`.
- 기존 GAS 원본 버전 13: `backup-output/migration-2026-11-26T10-41-13-675Z/gas-before-version13.gs`. 운영의 버전 14도 보존한다.
- 로컬 이미지 호환 수정 전 파일: `backup/security-legacy-images-20261126-202710/`.
- 원본 참조 및 소속: `data/drive-migration/private-cutover/source.enc`.
- 인증된 서비스 파일 목록: 같은 폴더의 `drive-inventory.enc` (191개, 그중 DB 참조 190개).
- 등록 계획 및 적용 후 확인: `registry-plan.enc`, `registry-after.enc`.
- **실제 Drive ACL 백업**: `drive-acl-plan.enc`. 서비스 이미지 191개, 폴더 6개를 조사했고 암호화 저장 후 복호화 읽기 검사를 마쳤다. 파일 191개에 공개 권한 191건, 폴더에는 공개 권한 0건이다. 아직 제거한 권한은 0건이다.

암호화 파일을 해독하는 키는 기존 로컬 복구 설정에 있다. 키·서비스 키·Google 인증 파일은 소스 저장소나 배포물에 넣지 않는다. Google SDK 인증은 에디터와 분리한 `%LOCALAPPDATA%\gm-note-maintenance\gcloud-drive`에 있으며 공식 SDK로만 사용한다. Apps Script 승인이 완료되면 별도 자격 증명을 저장소 밖에 암호화한다. 인증 로그에서 토큰을 추출하는 작업은 자동 승인 검토가 거부했고 실행하지 않았다.

## 재개 순서

프로젝트 루트에서 아래 명령을 사용한다. 컴퓨터 제어 없이 CLI/API로 실행한다. Google 인증·승인이 실제 API 권한으로 확인돼야 다음 단계로 진행한다.

1. Apps Script 최소 범위 승인 완료 후 `node --use-system-ca --use-env-proxy scripts/google-maintenance/deploy-gas.mjs`. 필요하면 임시 Google CLI의 신뢰 인증서 파일을 `NODE_EXTRA_CA_CERTS`로 지정한다. 승인 범위는 `script.projects`, `script.deployments`, `userinfo.email`이며 Drive 작업은 이미 승인된 별도 SDK 프로필을 사용한다.
2. `node --use-system-ca --use-env-proxy scripts/google-maintenance/verify-gm-images.mjs --previous-failures`로 앞선 실패 3개를 확인한 뒤, 옵션 없이 **190개 전체**를 재검사한다. 결과 JSON 경로가 출력된다. 실패가 있으면 공유를 해제하지 않는다.
3. `node --use-system-ca --use-env-proxy scripts/google-maintenance/verify-player-images.mjs`로 실제 플레이어 허용·미공개 차단을 재검사한다. 없는 실제 검사 대상은 한계로 기록한다.
4. `node --use-system-ca --use-env-proxy scripts/google-maintenance/drive-privacy.mjs apply <190개-전체-성공-보고서.json>`. 직전 30분 안의 190개 전부 성공한 실제 GM 보고서와 검증된 운영 정적 파일을 요구한다. 기존 ACL 백업과 정확한 서비스 파일 집합·소유권·다른 공유 대상의 불변성을 검사한다. 공개 `anyone`·`domain` 권한만 제거하고 사용자·그룹은 보존한다. 중단되면 같은 명령을 재실행한다. 각 삭제 전에 암호화된 대기 기록을 쓰고 읽어 검사하므로 응답 유실도 재개할 수 있다.
5. `node --use-system-ca --use-env-proxy scripts/verify-image-access.mjs`로 원본·썸네일 380개 익명 요청과 API 6건을 다시 검사한다. 이어 실제 GM 190개, 플레이어 검사를 다시 실행한다. 익명 공개 차단과 실제 인증 조회 성공을 모두 확인해야 전환 완료로 기록한다.

`drive-acl-plan.enc`는 원본 ACL이다. 재계획은 이 원본을 덮어쓸 수 있으므로 이미 삭제를 시작했다면 `plan`을 재실행하지 말고 기존 `apply` 기록으로 재개한다. 새로운 파일이나 협업자 변경이 발견되면 자동으로 추측해서 바꾸지 않고 중단한다. ACL 복원은 공개 접근을 다시 열 수 있으므로 자동 롤백하지 않는다. 필요할 때 원본 계획의 특정 권한만 검토해 복원한다. 파일·이미지 바이트·이름은 ACL 작업에서 변경하지 않는다.

GAS 복구는 `gas-before-legacy-fix.enc`에 저장된 기존 배포 구성·버전과 원격 소스를 기준으로 한다. 이 파일은 실제 API 배포 전에 생성된다. 아직 생성되지 않았으면 GAS 호환 수정이 적용된 것으로 간주하지 않는다. 배포 중단 기록은 `gas-legacy-deployment-journal.enc`다.

## 증거와 현재 상태

- `data/drive-diagnostics/private-cutover-progress.json`: 재개용 상태.
- `private-production-assets-legacy.json`: 새 운영 정적 파일 47/47 일치.
- `live-api-registry-after.json`: 운영 API 6건 및 등록부 190/190.
- `authenticated-image-access-live.json`: 최초 실제 GM 187/190 결과.
- `authenticated-image-access-1795692765295.json`: 실패 3개 중 1개 추가 성공 재검사.
- `player-image-access-1795694358346.json`: 실제 플레이어 3/3 및 미실행 항목.
- `local-private-tests-20261126.log`: 전체 자동 검사 200/200.
- `image-access-1795685279044.json`: **18:26 당시** 익명 공개 190개·380경로의 과거 기록. 이후 배포 전 상태로 해석한다.

모든 보고서의 `browserUiExecuted: false`를 유지한다. 공개 ACL이 아직 남아 있으므로 사이트가 완전히 비공개 전환됐거나 이미지 접근이 차단됐다고 보고하지 않는다.

## 후속 승인 확인 · 2026-11-26

Apps Script 프로젝트·배포 OAuth 3개 범위 승인은 실제 완료됐다. 원격 프로젝트 내용과 기존 운영 배포 버전 14를 API로 읽었으며, `gas-before-legacy-fix.enc`에 변경 전 소스와 배포 설정을 암호화 백업하고 복호화해 확인했다.

쓰기 단계 `PUT /content`는 Google이 HTTP 403 `PERMISSION_DENIED`로 거부했다. 실제 응답 사유는 `User has not enabled the Apps Script API`다. OAuth 승인과 별개로 소유자 계정에서 https://script.google.com/home/usersettings 의 **Google Apps Script API**를 켜야 한다. 이 거부로 운영 GAS 소스는 변경되지 않았고 공개 ACL도 아직 제거하지 않았다.

설정을 켠 뒤 기존 `scripts/google-maintenance/deploy-gas.mjs`를 재실행하면 원본 백업을 보존한 채 재개한다. 이후 190개 전체 인증 조회 성공, ACL 해제, 익명·인증 재검사 순서를 그대로 따른다.
