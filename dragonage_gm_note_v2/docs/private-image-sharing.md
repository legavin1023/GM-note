# 비공개 이미지 전환 3단계: 신규·기존 공개 공유 해제

2026-11-26. 신규 업로드와 백업 이관의 공개 공유 코드를 제거하고, 기존 파일의 권한을 백업·검증하며 전환하는 도구를 추가했습니다. **로컬 소스 변경과 운영 Drive 권한 변경은 별개입니다. 현재 운영 파일을 비공개로 전환했다는 보고가 아닙니다.**

## 확인된 운영 전제 조건

읽기 전용 운영 DB 확인에서 `drive_image_assets`와 `can_read_drive_image_reference`가 아직 없었습니다. Apps Script 공개 배포 지문에도 새 비공개 이미지 버전이 없었습니다. 이 상태에서 공유만 해제하면 사이트가 기존 이미지를 표시할 수 없습니다. 1·2단계 운영 반영, 기존 파일의 신뢰할 수 있는 등록 이관, 실제 인증 조회와 브라우저 확인이 먼저 필요합니다.

최종 읽기 전용 점검에서는 실제 DB에 참조된 Drive 파일 **190개가 모두 미등록**이며, 새 조회 엔드포인트는 **404**를 반환했습니다. `readyToRevokeSharing`은 false입니다. 이 점검은 Drive ACL 목록 조회나 권한 삭제를 실행한 것이 아닙니다. 운영 DB·Google 공유 권한·사이트 배포는 변경하지 않았습니다.

다음 명령은 읽기 전용으로 DB 스키마, 실제 참조된 Drive 파일의 등록 누락 수와 비인증 조회 API 응답을 확인합니다. 기존 로컬 DB·프런트엔드 설정을 읽되 값은 출력하지 않습니다. 실제 허용 사용자 조회나 브라우저 검증을 대신하지 않으므로 종료 코드 2는 의도된 동작입니다.

```powershell
node --use-system-ca --use-env-proxy scripts/private-images-preflight.mjs
```

## 신규 업로드·재이관

- `Code.gs`는 `setSharing(PRIVATE, VIEW)`로 저장하고 비공개 상태를 확인합니다. `NONE`은 PRIVATE 조합에서 설정 가능한 권한 값이 아니므로 사용하지 않습니다. 지정된 공동 작업자는 유지됩니다.
- 기존 목적지 폴더나 그 상위 폴더가 공개/도메인 공유이면 파일 생성 전에 실패합니다. 업로드 재시도도 공개 권한을 만들지 않습니다.
- Edge 업로드는 `DRIVE_IMAGE_READ_REGISTRY=true`가 아니면 503으로 중단합니다. 파일을 만들기 전에 인증된 `privacyStatus`로 새 Apps Script 버전과 서비스 루트의 비공개 상태를 확인합니다. 공개 파일을 반환하는 예전 Apps Script 배포에 업로드하지 않습니다.
- `Migration.gs`의 서비스 복사본도 비공개로만 생성·검증합니다. 백업 원본은 그대로 비공개이며 원본 파일과 DB 참조 ID를 변경하지 않습니다.
- 예전 공개 검증·완료 명령인 `public-check.mjs`, `complete-approved.mjs`는 중단하도록 바꿨습니다. 과거의 공개 링크 검증 기록을 현재 비공개 전환 증거로 재사용하지 않습니다. 예전 문서에도 폐기 안내를 추가했습니다.

## 기존 파일 권한 도구

`google-apps-script/PrivateImages.gs`를 기존 Apps Script 프로젝트에 추가합니다. 이 함수들은 편집기의 소유자 실행용이며 `doPost`/`doGet`에 관리 명령을 노출하지 않습니다. Drive v3 REST API와 기존 Drive 권한을 사용합니다. 필요한 경우 연결된 Google Cloud 프로젝트에서 Drive API를 활성화합니다. OAuth 토큰은 실행 중 서버에서만 얻으며 속성·백업·로그에 저장하지 않습니다.

작업 범위는 `DRIVE_FOLDER_ID` 안의 서비스 파일·하위 폴더입니다. 알 수 없는 파일·바로가기, 다른 소유자, 공유 드라이브, 여러 부모, 공개 상위 폴더가 발견되면 중단합니다. 서비스 루트 위의 다른 폴더를 임의로 수정하지 않습니다. 상위 폴더의 공개 권한은 소유자가 해제하거나 서비스 루트를 비공개 위치로 옮긴 뒤 다시 점검해야 합니다. 백업 루트와 서비스 루트가 겹치면 실행하지 않습니다.

1. 편집기에서 `planPrivateImages()`를 실행합니다. 서비스 트리의 파일·부모 관계·원본 권한 전체를 비공개 `BACKUP_FOLDER_ID`에 JSON으로 저장하고 다시 읽어 검증합니다. 이 계획 단계에서는 공개 권한을 삭제하지 않습니다. 계획 ID와 SHA-256은 Script Properties의 `PRIVATE_IMAGE_PLAN_FILE_ID`, `PRIVATE_IMAGE_PLAN_SHA256`에 기록됩니다.
2. 1·2단계를 운영에 반영하고 기존 참조 파일을 등록합니다. 새 업로드는 서비스 폴더가 비공개가 될 때까지 잠시 차단될 수 있으므로 전환 시간에 적용합니다. 공개 상태의 기존 파일도 인증 조회 API로 시험할 수 있으므로 공유를 먼저 해제할 필요는 없습니다.
3. 실제 허용 계정으로 기존 이미지와 토큰 이력 등을 조회하고, 비로그인·거부 계정의 차단 및 브라우저의 Blob 표시를 확인합니다. 확인 결과만 아래 준비 기록에 넣고 **비공개 백업 폴더에 JSON으로 저장**합니다. 준비 기록은 소유자 작업 실수를 막는 운영 확인 기록이며 자동 검사나 암호학적 증명으로 주장하지 않습니다. 검증하지 않은 값을 true로 쓰면 안 됩니다.

```json
{
  "version": "gm-private-images-2026-11-26",
  "rootId": "실제 DRIVE_FOLDER_ID",
  "planSha256": "PRIVATE_IMAGE_PLAN_SHA256 값",
  "verifiedAt": "실제 확인 시각의 ISO 8601 문자열",
  "registryCoverageComplete": true,
  "authenticatedReadsVerified": true,
  "unauthenticatedReadsDenied": true,
  "frontendBlobVerified": true
}
```

4. 준비 기록 파일 ID를 Script Property `PRIVATE_IMAGE_READINESS_FILE_ID`에 지정하고 `applyPrivateImages()`를 실행합니다. 계획과 일치하고 15분 이내인 준비 기록 없이는 권한을 바꾸지 않습니다. 파일 목록·메타데이터·공동 작업자 권한이 달라졌거나 새로운 공개 권한이 추가돼도 먼저 중단합니다.
5. 한 번에 최대 20개 `anyone`/`domain` 권한을 부모부터 제거합니다. 각 삭제 전에 비공개 작업 기록을 저장·읽기 검증하므로 중단 후 같은 함수를 다시 실행할 수 있습니다. 상속 권한은 자식에서 억지로 지우지 않습니다. 아직 남으면 원본 부모에서 정리해야 하므로 중단합니다. `remaining`이 0이 될 때까지 실제 인증 조회 상태를 확인하며 계속 실행합니다. 기록이 만료됐다면 실제 재확인 후 준비 기록을 갱신합니다.
6. `verifyPrivateImages()`로 서비스 트리와 상위 폴더를 다시 확인합니다. `broadPermissionsRemaining: 0`은 Drive ACL 검사 결과입니다. 이어서 비로그인 브라우저에서 기존 Drive 원본·썸네일 링크가 이미지를 주지 않고, 사이트 로그인 시에는 인증 API로 표시되는지 확인합니다. ACL 검사만으로 익명 브라우저 테스트까지 완료했다고 보고하지 않습니다.

개별 사용자·그룹 권한, 파일 바이트·이름·설명·ID·폴더 위치, DB 참조는 전환 도구가 수정하지 않습니다. 삭제 보관 폴더의 GM-note 이미지도 서비스 트리에 있으면 점검·비공개 처리합니다. 사이트 정적 이미지·타사 외부 이미지·Supabase Storage의 공개 객체는 이 Drive 도구의 대상이 아닙니다. 그런 주소가 남으면 별도로 정리해야 전체 공개 노출을 막을 수 있습니다.

## 배포 산출물

```powershell
# 기존 로컬 비밀값을 보존하며 결합 소스만 다시 준비
node backup/google/prepare.mjs
node scripts/diagnose-drive.mjs --prepare-paste
```

결합 GAS 소스에는 `PrivateImages.gs`도 포함됩니다. 기존 Apps Script 배포를 새 버전으로 갱신하며 배포 URL과 비밀값을 바꾸지 않습니다. Supabase SQL·조회/업로드 함수와 프런트엔드는 [1단계](private-image-read.md), [2단계](private-image-display.md)의 전제 조건을 함께 적용해야 합니다. 로컬 파일 수정만으로 Google의 공유 권한이 바뀌지는 않습니다.

## 중단·복구·검증 범위

원본 ACL 계획과 삭제 전후 기록은 비공개 백업 폴더에 남고 `PRIVATE_IMAGE_JOURNAL_FILE_ID`가 최신 기록을 가리킵니다. 중간 실패 시 공개 권한을 자동으로 되살리지 않고 기록에서 재개합니다. 권한 복원이 정말 필요하면 원본 ACL과 현재 상태를 비교해 필요한 권한만 소유자가 복원합니다. 백업에 있는 예전 ANYONE 공유 코드를 다시 배포하거나 모든 이미지를 일괄 재공개하지 않습니다.

로컬 테스트는 실제 GAS 소스를 모의 Drive API에서 실행해 계획 백업, 준비 조건 거부, 범위 변경 거부, 공동 작업자 보존, 권한 삭제 전 작업 기록, 실패 후 재개를 검사합니다. 신규 업로드 비공개와 예전 배포 차단도 검사합니다. 실제 Google 권한 삭제, 운영 사이트의 인증 이미지 표시, 익명 브라우저 접근은 이 모의 테스트의 통과만으로 완료 처리하지 않습니다. 최종 실제 실행 여부와 테스트 결과는 작업 백업 manifest에 구분해 보관합니다.

최종 로컬 검사: 전체 **183개 중 182개 통과, 실패 0개, 건너뜀 1개**입니다. 기존 activity SQL 테스트는 별도 실행 환경 설정이 없어 건너뛰었습니다. 새/보완한 권한 전환·업로드 검사와 PGlite PostgreSQL 검사는 실행했습니다. 읽기 전용 점검 스크립트의 ESLint, 생성한 결합 GAS와 두 Edge 소스의 문법 검사도 통과했습니다. 이 단계는 프런트엔드를 변경하지 않아 앞 단계에서 성공한 프런트엔드 빌드를 다시 실행하지 않았습니다.

공식 API 근거: [Drive 파일 공유 설정](https://developers.google.com/apps-script/reference/drive/file#setSharing(Access,Permission)), [Permission 설정 제약](https://developers.google.com/apps-script/reference/drive/permission), [Drive 권한 상속·삭제](https://developers.google.com/workspace/drive/api/guides/manage-sharing).
