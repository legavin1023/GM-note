> Legacy public-image instructions are retired as of 2026-11-26. Follow [private-image-sharing.md](private-image-sharing.md). Do not redeploy old public-sharing code or run the old public migration pipeline.

# Reuse the existing Google Drive backup for GM-note images

This migration keeps Supabase Auth, public tables, IDs, RLS and content. It
reads Storage METADATA through PostgreSQL; it never fetches a Storage object.
Do not use the older `drive:migrate backup` command for this procedure: that
older tool downloads originals. No original is deleted by this procedure.

## Current verified status (2026-11-19 KST)

- 37 public application tables inventoried; backup/outbox history excluded.
- Storage metadata: 182 images, 122,806,952 bytes across all three buckets.
- Current DB references: 170 distinct paths, 322 occurrences, 293 affected rows
  in images, users, scenario_npcs, scenario_npc_comments, posts,
  team_art_posts, team_art_comments, player_character_change_requests.
- The remaining 12 original files are not currently referenced. Preserve them
  in Storage and the private backup. Do not publish them unnecessarily.
- These counts are from a DB snapshot, not proof that 170 Drive files passed.
- Fresh encrypted DB/schema/source export:
  `backup-output/migration-2026-11-18T15-07-02-238Z/gm-note-portable.enc`.
  Its `export-status.json` records the checksum. Encryption roundtrip passed;
  full restoration into a separate PostgreSQL instance has not been tested.
- Live Edge CORS deployed/checked for Vercel + GitHub Pages. Both preflights
  return 204, both unauthenticated errors return 401 with their own Origin;
  an unrelated Origin returns 403 without Allow-Origin. Server-side JWT,
  active account, role and team checks remain mandatory inside the function.
- Apps Script backup-reuse module deployed; live fingerprint verified. All 352 index rows verified; all 170 current paths copied and checked.
  Completed after explicit user approval: 170 service copies, 293 DB rows / 322 references. Post-apply actual DB audit: zero legacy Storage image references. Original Storage 182 files / 122,806,952 bytes preserved; no Storage image download or original deletion. Browser verification is delegated to the user as requested.

## Deploy the existing Apps Script project, preserving /exec

1. Run `npm run backup:google:prepare` in this project.
2. Replace the existing project's entire `Code.gs` contents with
   `data/drive-diagnostics/Code-with-backup.gs`. The combined file contains
   Code.gs, Backup.gs, Organization.gs and Migration.gs exactly once. Do not
   append it below the old file or add duplicate function/constant modules.
3. Save, then Deploy > Manage deployments > edit the EXISTING web app > New
   version > Deploy. Keep its identity, access scope and existing /exec URL.
   Keep existing script properties and backup triggers. Do not re-run setup.
4. The /exec GET result must contain
   `backupReuseVersion: gm-backup-reuse-2026-11-18` and `backupReady: true`.
   GET contains no secrets and is only a deployment fingerprint.

No new shared secret is needed. The admin migration uses the existing ignored
`.google-backup.local.env` GAS_BACKUP_SHARED_SECRET and script BACKUP_SHARED_SECRET.
Keep BACKUP_FOLDER_ID and DRIVE_FOLDER_ID separate, with neither inside the
other. The backup root, assets and manifests must remain private.

## Read, verify and copy (no DB update)

Run from this project directory, Node 24+, with PostgreSQL CA certificate at
`%USERPROFILE%/Downloads/prod-ca-2021.crt` or PORTABLE_DB_CA_FILE. Existing
`.backup.local.env` and `.google-backup.local.env` remain private/ignored.

```powershell
npm.cmd ci --prefix backup --ignore-scripts --no-audit --no-fund
npm.cmd run drive:reuse-backup -- source
npm.cmd run drive:reuse-backup -- index
npm.cmd run drive:reuse-backup -- copy --limit=1
```

Index verifies every relevant existing file index entry against its private
manifest, source path + revision, actual file bytes/SHA-256, size and location.
It never re-downloads a Storage file. Exact microsecond object revisions must
match; missing, ambiguous or mismatched versions are reported, never guessed.
Index pagination aborts if the number of rows changes; rerun index to refresh.

The one-file copy is an optional smoke test. Verify its public image in an
actual browser before copying the rest. URL availability in Node alone does
not prove browser image decoding. Google Drive thumbnails are not a guaranteed
CDN; record naturalWidth/naturalHeight/load errors in browser verification.

```powershell
npm.cmd run drive:reuse-backup -- copy
node --use-system-ca --use-env-proxy scripts/drive-migration/public-check.mjs
npm.cmd run drive:reuse-backup -- verify-receipts
npm.cmd run drive:reuse-backup -- plan --backup=backup-output/migration-2026-11-18T15-07-02-238Z
```

Every successful copy receipt already proves actual source/copy SHA-256 and size equality, separate roots, public service sharing and private backup preservation. verify-receipts combines those byte checks with a fresh complete public HEAD audit and authenticated live service-folder inventory. Its receipt records that method explicitly. It does not claim a second byte rehash after copying; the separate verify command remains available when a full fresh rehash is needed after manual Drive edits.

The service copy is SHA-deduplicated. Reused service files are verified against
actual bytes before publishing/reusing. Only service COPY sharing is changed.
Service folders use current DB roles (token history = character), with stable
character/NPC precedence over gallery. A source with multiple active uses
retains every mapping. Existing private files and their IDs remain unchanged.
The Sheets tab named service-image mapping (Korean) records source/revision,
SHA, backup ID, service ID, URL and category. No app secrets are sent to Sheets.

Encrypted source/index/missing/mapping/plan/journals are stored under ignored
`data/drive-migration/reuse/`. Plain summary JSON contains only aggregate
counts, table names and plan digest. No row text, signed URLs, secrets or keys.
The mapping and rollback plan are encrypted using the existing backup key;
keep that key separately from the encrypted package for recovery.
Rerun copy after failure: completed matching paths are skipped; server-side
canonical names make a lost response retry idempotent as well.

## Explicit approval before production DB changes

Do NOT run apply just because files were copied. Review plan-summary.json,
missing-file reports, browser images, backup checksum and rollback plan. Ask
the user to approve the actual row/file counts and digest first.

The existing backup DB connection is read-only. The authenticated Supabase CLI Management API has also passed a read-only EXPLAIN of the 293-row preview, with zero DB writes. After explicit approval, add --management-api to apply/rollback to use that existing administrator connection without requesting another password. It runs the same guarded migration as one PostgreSQL transaction and saves an encrypted journal before submission. Alternatively, use
a write-capable MIGRATION_DATABASE_URL supplied privately as an environment
variable (never paste a password into chat/source or log it). Refresh verify
within one hour before apply. Pass the exact reviewed digest:

```powershell
npm.cmd run drive:reuse-backup -- verify
npm.cmd run drive:reuse-backup -- apply --approve=REVIEWED_DIGEST
npm.cmd run drive:reuse-backup -- audit
```

Apply binds the plan to the dataset UUID and verified full-backup checksum.
It locks affected tables/rows, checks all expected old cells before updates,
journals the encrypted before/after values before the first UPDATE, and uses
one transaction. It changes only planned image cells, including JSON/arrays
and embedded HTML URLs. Primary keys and *_id fields are protected. PostgreSQL
numeric precision is retained. Trigger changes to unrelated fields abort the
transaction (updated_at alone is allowed). A fully completed retry performs
no further UPDATE; a mixed or conflicting state aborts.

Audit refreshes the actual DB and counts remaining Storage refs without image
fetches. Inspect every missing path rather than downloading automatically.

## Rollback

```powershell
npm.cmd run drive:reuse-backup -- rollback --approve=REVIEWED_DIGEST
```

Rollback uses the same encrypted plan and one guarded transaction. It restores
only cells still equal to planned new values; newer user edits abort rollback
instead of being overwritten. Restoring originals does not require new image
downloads: originals were never removed. A complete repeated rollback is a
no-op. Preserve plan.enc and apply/rollback journals alongside the dump.
Do not manually delete service copies just because a transaction rolls back.

## Frontend/deployment scope

All image upload callsites use driveImages; legacy Storage display fallback
is deliberately retained during migration. TeamDetail's separate HTML log
backup still uploads HTML to Storage; it is not an image upload and is outside
this image migration. Do not change log retention or app behavior implicitly.

Local image reference-check SQL excludes gm_backup_* history from active use;
its creation is included explicitly in the final reviewed plan and digest, and is installed in the same transaction as URL changes only after approval. Image rollback leaves this service-only safety helper installed for new Drive uploads. Local Apps Script delete/archive and category fixes
are included in the combined script. Live authenticated upload/replace/delete
and browser display must be checked after applying Apps Script, before claiming
completion. No production DB addresses have been changed at this stage.
