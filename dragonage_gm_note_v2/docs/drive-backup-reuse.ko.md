> Legacy public-image instructions are retired as of 2026-11-26. Follow [private-image-sharing.md](private-image-sharing.md). Do not redeploy old public-sharing code or run the old public migration pipeline.

# GM-note 이미지 이전 결과 — 2026-11-19

이전 작업을 완료했습니다.

- 비공개 Drive 백업 파일목록 352행: 전부 실제 파일·매니페스트·SHA-256 대조 통과
- 현재 사용하는 이미지 170개: 별도 서비스 폴더에 복사 완료
- 원본과 서비스 사본의 실제 SHA-256 및 크기: 복사 시 전부 일치 확인
- 서비스 이미지 170개: 공개 이미지 응답 및 실제 폴더 배치 확인 통과
- 분류: 캐릭터 33개, NPC 59개, 게시글 77개, 댓글 1개
- DB 이미지 주소: 8개 테이블 293행, 322곳 변경 완료
- 실제 DB 재조회: 남은 Supabase 이미지 참조 0개
- Auth 사용자 메타데이터의 기존 Supabase 이미지 주소: 0개
- Supabase 이미지 재다운로드: 0건
- 원본 삭제: 0건. 기존 Storage 182개 / 122,806,952바이트 그대로 보존
- 기존 비공개 Drive 백업을 공개하지 않았습니다.
- 삭제 보호 함수: 사용 중인 파일 참조 검증 및 서버 계정 전용 실행 권한 확인 통과
- 관련 테스트 69개 및 Vercel 빌드 통과

브라우저 표시 확인은 사용자가 직접 진행하기로 했습니다.
서버 측 공개 이미지 응답 검증은 완료했지만, 실제 로그인 UI에서의
새 업로드·교체·삭제를 자동 조작해 검증한 것으로 보고하지 않습니다.
사이트를 새로고침해 캐릭터·NPC·게시글 사진을 확인하면 됩니다.
추가 코드 복붙이나 설정 변경은 필요하지 않습니다.

## 변경한 부분

- google-apps-script/Migration.gs 및 기존 Code.gs/Backup.gs 연결
- scripts/drive-migration/: 기존 백업 검증, 서비스 사본, 공개 주소 검사,
  암호화 대응표·계획·저널, 승인된 단일 트랜잭션 변경 및 롤백
- supabase/functions/drive-image-upload/index.ts 및 supabase/config.toml:
  Vercel/GitHub Pages CORS. 기존 서버 측 로그인·활성 계정·권한 검증 유지
- supabase/drive_image_reference_check.sql: 삭제 전에 현재 참조를 확인하는
  서버 전용 함수. 일반 사용자·익명 실행 권한 없음
- 관련 테스트·운영 문서

## 복구 자료

DB 변경 직전의 최신 전체 암호화 보관본:
`backup-output/migration-2026-11-18T17-00-58-800Z/gm-note-portable.enc`

별도 복구 키는 기존 비공개 설정에 보관되어 있습니다.
키를 채팅이나 GitHub에 붙이지 마세요.
보관본은 구조·DB 전체·소스·로컬 복구 설정을 포함하며,
해독과 체크섬 검증을 통과했습니다. 별도 DB에 전체 복원하는 시험은 아직 하지 않았습니다.
이미지 바이너리는 기존 비공개 Drive 백업과 함께 보관합니다.

이전 대응표와 롤백 계획/저널은 암호화되어 있습니다:
`data/drive-migration/reuse/mapping.enc`
`data/drive-migration/reuse/plan.enc`
`data/drive-migration/reuse/apply-journal.enc`

실제 완료·공개 검증·안전 점검 결과:
`data/drive-migration/reuse/completion.json`
`data/drive-migration/reuse/public-verification-summary.json`
`data/drive-migration/reuse/post-audit-summary.json`
`data/drive-migration/reuse/final-safety-check.json`

필요할 때만 운영자가 다음 롤백 명령을 사용합니다.
현재 값이 이전 계획과 다르면 새 사용자 수정을 덮어쓰지 않고 중단합니다.
삭제 보호 함수는 새 Drive 이미지의 안전을 위해 롤백 후에도 유지합니다.

`npm.cmd run drive:reuse-backup -- rollback --approve=f8ea5c32038b0137f665f43d5d53babac1bce0fcdfa7551ab540ea28d23f55c1 --management-api`

기존 이미지 표시 하위 호환 코드는 유지했습니다.
TeamDetail의 별도 HTML 로그 백업은 기존 동작을 유지했습니다.

