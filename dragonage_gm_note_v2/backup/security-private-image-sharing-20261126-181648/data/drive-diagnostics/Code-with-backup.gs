// Paste this entire file into the existing Apps Script project's Code.gs.
// Real secrets belong ONLY in Script Properties, never in this file.
const GM_DRIVE_VERSION = "gm-drive-2026-11-11";
const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

function jsonResponse(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(
    ContentService.MimeType.JSON
  );
}
function doGet() {
  // Public deployment fingerprint only. Never includes settings or secrets.
  return jsonResponse({
    ok: true,
    version: GM_DRIVE_VERSION,
    backupReady: typeof gmBackupHandle === "function",
    backupReuseVersion: typeof GM_BACKUP_REUSE_VERSION === "undefined" ? null : GM_BACKUP_REUSE_VERSION,
    deploymentCheck: "backup-router-check-1",
    organizationVersion: typeof GM_ORGANIZATION_VERSION === "undefined" ? null : GM_ORGANIZATION_VERSION,
    imageClassificationVersion: typeof GM_IMAGE_CLASSIFICATION_VERSION === "undefined" ? null : GM_IMAGE_CLASSIFICATION_VERSION,
  });
}
function gasFail(code) {
  const err = new Error(code);
  err.safeCode = code;
  throw err;
}
function bytesDigest(bytes) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)
    .map(function (b) {
      return ("0" + (b & 255).toString(16)).slice(-2);
    })
    .join("");
}
function fileResult(file) {
  const id = file.getId();
  return {
    ok: true,
    version: GM_DRIVE_VERSION,
    id: id,
    url:
      "https://drive.google.com/thumbnail?id=" +
      encodeURIComponent(id) +
      "&sz=w1600",
    fileUrl: file.getUrl(),
  };
}
function imageSignature(bytes, mime) {
  const b = bytes.slice(0, 16).map(function (v) {
    return v & 255;
  });
  const starts = function (a) {
    return a.every(function (v, i) {
      return b[i] === v;
    });
  };
  if (mime === "image/jpeg") return starts([255, 216, 255]);
  if (mime === "image/png") return starts([137, 80, 78, 71, 13, 10, 26, 10]);
  if (mime === "image/gif")
    return (
      starts([71, 73, 70, 56]) && [55, 57].indexOf(b[4]) >= 0 && b[5] === 97
    );
  return starts([82, 73, 70, 70]) && b.slice(8, 12).join(",") === "87,69,66,80";
}

function gmDriveInside(file, rootId) {
  const pending=[file];const visited={};let steps=0;
  while(pending.length && steps++<100){const item=pending.pop(),id=item.getId();if(id===rootId)return true;if(visited[id])continue;visited[id]=true;const parents=item.getParents();while(parents.hasNext())pending.push(parents.next());}
  return false;
}
function gmImageCategory(name) {
  const match=String(name||"").match(/^gmcat_(token|npc|gallery|posts|comments)__/);
  return match?({token:"캐릭터",npc:"NPC",gallery:"갤러리",posts:"게시글",comments:"댓글"}[match[1]]):"기타";
}
function gmImageFolder(root, name) {
  const found=root.getFoldersByName(name);return found.hasNext()?found.next():root.createFolder(name);
}

function doPost(e) {
  let stage = "parse",
    requestId = "unknown",
    lock = null;
  try {
    if (
      !e ||
      !e.postData ||
      e.postData.contents.length > Math.ceil(MAX_BYTES / 3) * 4 + 8192
    )
      gasFail("GAS_VALIDATION");
    let body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (_) {
      gasFail("GAS_VALIDATION");
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      gasFail("GAS_VALIDATION");
    // Backup uses a separate secret and private folders; image uploads stay unchanged.
    if (
      typeof body.action === "string" &&
      body.action.indexOf("backup") === 0
    ) {
      return gmBackupHandle(body);
    }
    if (/^[\w-]{16,100}$/.test(body.requestId || ""))
      requestId = body.requestId;
    stage = "config";
    const props = PropertiesService.getScriptProperties();
    const secret = props.getProperty("SHARED_SECRET");
    const folderId = props.getProperty("DRIVE_FOLDER_ID");
    if (!secret || !folderId) gasFail("GAS_CONFIG");
    stage = "auth";
    if (typeof body.secret !== "string" || body.secret !== secret)
      gasFail("GAS_AUTH");
    if (!/^[\w-]{10,100}$/.test(body.userId || "")) gasFail("GAS_VALIDATION");
    stage = "folder";
    const folder = DriveApp.getFolderById(folderId);
    folder.getName();
    if (body.action === "diagnose") {
      if (body.isGM !== true) gasFail("GAS_FORBIDDEN");
      return jsonResponse({
        ok: true,
        version: GM_DRIVE_VERSION,
        requestId: requestId,
        folderAccessible: true,
      });
    }
    if (body.action === "delete" || body.action === "inspect") {
      if (!/^[\w-]{10,200}$/.test(body.id || "")) gasFail("GAS_VALIDATION");
      stage = "delete";
      const file = DriveApp.getFileById(body.id);
      const inFolder = gmDriveInside(file, folderId);
      let meta;
      try {
        meta = JSON.parse(file.getDescription());
      } catch (_) {
        gasFail("GAS_FORBIDDEN");
      }
      if (
        !inFolder ||
        !meta || typeof meta !== "object" || Array.isArray(meta) ||
        meta.app !== "GM-note" ||
        (body.isGM !== true && meta.userId !== body.userId && !(meta.migration===true && Array.isArray(meta.ownerIds) && meta.ownerIds.indexOf(body.userId)>=0))
      )
        gasFail("GAS_FORBIDDEN");
      if (body.action === "inspect") {
        const bytes = file.getBlob().getBytes();
        return jsonResponse({
          ok: true,
          version: GM_DRIVE_VERSION,
          requestId: requestId,
          sha256: bytesDigest(bytes),
          bytes: bytes.length,
          trashed: file.isTrashed(),
        });
      }
      // Edge verified that no current application row uses this file.
      const deletedAt = meta.deletedAt || new Date().toISOString();
      const day = Utilities.formatDate(new Date(deletedAt), "Asia/Seoul", "yyyy-MM-dd");
      const archived = gmImageFolder(gmImageFolder(gmImageFolder(folder,"삭제보관"),day),meta.category||"기타");
      meta.deletedAt = deletedAt;
      meta.deletionRequestId = meta.deletionRequestId || requestId;
      file.moveTo(archived);
      file.setDescription(JSON.stringify(meta));
      return jsonResponse({
        ok: true,
        version: GM_DRIVE_VERSION,
        requestId: requestId,
        trashed: false,
        archived: true,
        deletedAt: deletedAt,
      });
    }
    stage = "validation";
    if (
      body.action !== "upload" ||
      ALLOWED_TYPES.indexOf(body.mimeType) < 0 ||
      !/^[\w-]{16,100}$/.test(body.operationId || "")
    )
      gasFail("GAS_VALIDATION");
    const base64 = body.base64;
    if (
      typeof base64 !== "string" ||
      !base64.length ||
      base64.length % 4 ||
      base64.length > Math.ceil(MAX_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
    )
      gasFail("GAS_VALIDATION");
    const bytes = Utilities.base64Decode(base64);
    if (
      !bytes.length ||
      bytes.length > MAX_BYTES ||
      !imageSignature(bytes, body.mimeType)
    )
      gasFail("GAS_VALIDATION");
    const sha256 = bytesDigest(bytes);
    // Stable operation identity makes a retry safe after a lost HTTP response.
    const name = "gm_" + body.userId + "_" + body.operationId;
    lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) gasFail("GAS_CREATE");
    stage = "create";
    const category = gmImageCategory(body.name);
    const destination = gmImageFolder(folder, category);
    const candidates = DriveApp.getFilesByName(name);
    const owned = [];
    while(candidates.hasNext()){const candidate=candidates.next();if(!candidate.isTrashed() && gmDriveInside(candidate,folderId))owned.push(candidate);}
    const matches = {hasNext:function(){return owned.length>0;},next:function(){return owned.shift();}};
    let file;
    if (matches.hasNext()) {
      file = matches.next();
      let meta;
      try {
        meta = JSON.parse(file.getDescription());
      } catch (_) {
        gasFail("GAS_CREATE");
      }
      if (
        meta.app !== "GM-note" ||
        meta.userId !== body.userId ||
        meta.sha256 !== sha256 ||
        meta.mimeType !== body.mimeType
      )
        gasFail("GAS_VALIDATION");
    } else {
      file = destination.createFile(Utilities.newBlob(bytes, body.mimeType, name));
      file.setDescription(
        JSON.stringify({
          app: "GM-note",
          userId: body.userId,
          originalName: String(body.name || "image").replace(/^gmcat_[a-z]+__/, "").slice(0, 100),
          category: category,
          sha256: sha256,
          mimeType: body.mimeType,
          operationId: body.operationId,
        })
      );
    }
    file.moveTo(destination);
    const activeMeta = JSON.parse(file.getDescription());
    if(activeMeta.deletedAt){delete activeMeta.deletedAt;delete activeMeta.deletionRequestId;activeMeta.category=category;file.setDescription(JSON.stringify(activeMeta));}
    stage = "share";
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    const result = fileResult(file);
    result.sha256 = sha256;
    result.requestId = requestId;
    console.info(
      JSON.stringify({
        requestId: requestId,
        stage: "complete",
        version: GM_DRIVE_VERSION,
      })
    );
    return jsonResponse(result);
  } catch (error) {
    const codes = {
      folder: "GAS_FOLDER",
      create: "GAS_CREATE",
      share: "GAS_SHARE",
      delete: "GAS_DELETE",
      validation: "GAS_VALIDATION",
    };
    const code = error.safeCode || codes[stage] || "GAS_INTERNAL";
    // Never log event/body, secret, folder ID, image bytes, or raw exceptions.
    console.error(
      JSON.stringify({
        requestId: requestId,
        stage: stage,
        code: code,
        version: GM_DRIVE_VERSION,
      })
    );
    return jsonResponse({
      ok: false,
      version: GM_DRIVE_VERSION,
      requestId: requestId,
      code: code,
      error: code,
    });
  } finally {
    if (lock && lock.hasLock()) lock.releaseLock();
  }
}
function authorizeDrive() {
  const folderId =
    PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID");
  if (!folderId) throw new Error("GAS_CONFIG");
  DriveApp.getFolderById(folderId).getName();
  console.info("Drive folder access OK");
}

// Add this as Backup.gs in the SAME Apps Script project, or use the combined paste file.
const GM_BACKUP_VERSION = "gm-backup-2026-11-11";
function gmBackupFail(code) {
  const e = new Error(code);
  e.safeCode = code;
  throw e;
}
function gmBackupHash(text) {
  return bytesDigest(Utilities.newBlob(text).getBytes());
}
function gmBackupPrivate(file) {
  if (file.getSharingAccess() !== DriveApp.Access.PRIVATE)
    gmBackupFail("BACKUP_PRIVATE");
}
function gmBackupSubfolder(parent, name) {
  const found = parent.getFoldersByName(name);
  const folder = found.hasNext() ? found.next() : parent.createFolder(name);
  gmBackupPrivate(folder);
  return folder;
}
function gmBackupContext(create) {
  const props = PropertiesService.getScriptProperties();
  let folderId = props.getProperty("BACKUP_FOLDER_ID");
  if (!folderId && create) {
    const folder = DriveApp.createFolder("GM-note 비공개 백업");
    folderId = folder.getId();
    props.setProperty("BACKUP_FOLDER_ID", folderId);
  }
  if (!folderId || folderId === props.getProperty("DRIVE_FOLDER_ID"))
    gmBackupFail("BACKUP_CONFIG");
  const root = DriveApp.getFolderById(folderId);
  gmBackupPrivate(root);
  let sheetId = props.getProperty("BACKUP_SPREADSHEET_ID");
  if (!sheetId && create) {
    const book = SpreadsheetApp.create("GM-note 자동 백업");
    sheetId = book.getId();
    DriveApp.getFileById(sheetId).moveTo(root);
    props.setProperty("BACKUP_SPREADSHEET_ID", sheetId);
    const info = book.getSheets()[0];
    info.setName("안내");
    info.getRange(1, 1, 5, 2).setValues([
      ["항목", "내용"],
      [
        "백업 방향",
        "GM-note DB에서 자동 반영. 시트 수정은 사이트에 반영되지 않습니다.",
      ],
      [
        "복구 원본",
        "records의 암호화 JSON과 assets 원본 파일, snapshots의 전체 DB 백업",
      ],
      [
        "삭제 기록",
        "삭제된 행도 상태와 이전 내용, 복구 파일 링크를 유지합니다.",
      ],
      [
        "복호화 키",
        "별도 보관한 복구 키가 필요합니다. 시트나 백업 폴더에는 저장하지 않습니다.",
      ],
    ]);
    info.setFrozenRows(1);
    info
      .getRange(1, 1, 1, 2)
      .setBackground("#263445")
      .setFontColor("#ffffff")
      .setFontWeight("bold");
    info.setColumnWidth(1, 150);
    info.setColumnWidth(2, 660);
    info.getRange(1, 1, 5, 2).setWrap(true);
  }
  if (!sheetId) gmBackupFail("BACKUP_CONFIG");
  gmBackupPrivate(DriveApp.getFileById(sheetId));
  return {
    root: root,
    book: SpreadsheetApp.openById(sheetId),
    records: gmBackupSubfolder(root, "records"),
    assets: gmBackupSubfolder(root, "assets"),
    snapshots: gmBackupSubfolder(root, "snapshots"),
  };
}
function setupGoogleBackup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty("BACKUP_SHARED_SECRET")) gmBackupFail("BACKUP_CONFIG");
  const lock = LockService.getUserLock();
  if (!lock.tryLock(20000)) gmBackupFail("BACKUP_LOCK");
  try {
    const ctx = gmBackupContext(true);
    console.info(
      JSON.stringify({
        spreadsheetUrl: ctx.book.getUrl(),
        folderUrl: ctx.root.getUrl(),
        imageClassificationVersion: typeof GM_IMAGE_CLASSIFICATION_VERSION === "undefined" ? null : GM_IMAGE_CLASSIFICATION_VERSION,
        backupVersion: GM_BACKUP_VERSION,
      })
    );
  } finally {
    lock.releaseLock();
  }
}
function gmBackupText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return value;
  let text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length > 40000)
    text = text.slice(0, 39940) + " … [원문은 복구 파일에 보관]";
  // User text must never execute as a spreadsheet formula.
  return /^[=+\-@\t\r]/.test(text) ? "'" + text : text;
}
function gmBackupSheet(book, name, headers) {
  let sheet = book.getSheetByName(name);
  if (!sheet) sheet = book.insertSheet(name);
  if (!sheet.getLastRow()) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    sheet
      .getRange(1, 1, 1, headers.length)
      .setBackground("#263445")
      .setFontColor("#ffffff")
      .setFontWeight("bold");
    sheet.setColumnWidths(1, headers.length, 180);
  }
  return sheet;
}
function gmBackupFind(sheet, value, column) {
  if (sheet.getLastRow() < 2) return null;
  return sheet
    .getRange(2, column, sheet.getLastRow() - 1, 1)
    .createTextFinder(value)
    .matchEntireCell(true)
    .useRegularExpression(false)
    .findNext();
}
function gmBackupWrite(sheet, row, values) {
  if (row > sheet.getMaxRows())
    sheet.insertRowsAfter(
      sheet.getMaxRows(),
      Math.max(100, row - sheet.getMaxRows())
    );
  if (values.length > sheet.getMaxColumns())
    sheet.insertColumnsAfter(
      sheet.getMaxColumns(),
      values.length - sheet.getMaxColumns()
    );
  const range = sheet.getRange(row, 1, 1, values.length);
  range
    .setValues([values.map(gmBackupText)])
    .setWrap(true)
    .setVerticalAlignment("top");
}
function gmBackupSequenceAtLeast(a, b) {
  a = String(a).replace(/^0+/, "") || "0";
  b = String(b).replace(/^0+/, "") || "0";
  return a.length > b.length || (a.length === b.length && a >= b);
}
function gmBackupProjection(ctx, event, archiveUrl, assetUrls) {
  const p = event.payload;
  // Login credentials are preserved only in encrypted records, never Sheets.
  if (p.schema === "auth") return;
  const titles = {
    users: "캐릭터",
    team_art_posts: "게시글",
    team_art_comments: "댓글",
    images: "갤러리",
    teams: "팀",
    scenario_npcs: "NPC",
  };
  const name =
    (p.schema === "public" && titles[p.table]) || p.schema + "." + p.table;
  const fixed = [
    "기록 키",
    "변경 순서",
    "상태",
    "반영 시각",
    "복구 파일",
    "백업 이미지",
  ];
  const sheet = gmBackupSheet(ctx.book, name.slice(0, 90), fixed);
  let headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const rowData = p.after || p.before || {};
  const fields = Object.keys(rowData).sort();
  for (const field of fields)
    if (headers.indexOf(field) < 0) headers.push(field);
  if (headers.length > sheet.getMaxColumns())
    sheet.insertColumnsAfter(
      sheet.getMaxColumns(),
      headers.length - sheet.getMaxColumns()
    );
  sheet
    .getRange(1, 1, 1, headers.length)
    .setValues([headers])
    .setBackground("#263445")
    .setFontColor("#ffffff")
    .setFontWeight("bold");
  const key = p.dataset + "/" + JSON.stringify(p.key);
  const found = gmBackupFind(sheet, key, 1),
    row = found ? found.getRow() : sheet.getLastRow() + 1;
  if (p.oldKey && JSON.stringify(p.oldKey) !== JSON.stringify(p.key)) {
    const prior = gmBackupFind(
      sheet,
      p.dataset + "/" + JSON.stringify(p.oldKey),
      1
    );
    if (
      prior &&
      gmBackupSequenceAtLeast(
        event.sequence,
        sheet.getRange(prior.getRow(), 2).getDisplayValue()
      )
    ) {
      sheet
        .getRange(prior.getRow(), 2, 1, 2)
        .setValues([[event.sequence, "키 변경"]]);
    }
  }
  if (found) {
    const previous = sheet.getRange(row, 2).getDisplayValue();
    if (!gmBackupSequenceAtLeast(event.sequence, previous)) return;
  }
  const values = [
    key,
    event.sequence,
    p.op === "DELETE" ? "삭제" : "현재",
    p.at,
    archiveUrl,
    assetUrls.join("\n"),
  ];
  for (const field of headers.slice(fixed.length)) values.push(rowData[field]);
  sheet.getRange(row, 1, 1, 2).setNumberFormat("@");
  gmBackupWrite(sheet, row, values);
  sheet
    .getRange(row, 1, 1, headers.length)
    .setBackground(p.op === "DELETE" ? "#fce8e6" : "#ffffff");
}
function gmBackupAsset(ctx, asset, origin, category) {
  const store = typeof gmOrganizationCategory === "function" ? gmBackupSubfolder(ctx.assets, category || gmOrganizationCategory("", asset.key)) : ctx.assets;
  const name =
    "asset_" + gmBackupHash(asset.key + "/" + (asset.revision || ""));
  const all = DriveApp.getFilesByName(name);
  const owned = [];
  while(all.hasNext()){const f=all.next();if(!f.isTrashed() && gmDriveInside(f,ctx.assets.getId()))owned.push(f);}
  const matches = {hasNext:function(){return owned.length>0;},next:function(){return owned.shift();}};
  if (matches.hasNext()) {
    const existing = matches.next();
    gmBackupPlaceAsset(ctx,existing,category);
    gmBackupPrivate(existing);
    return gmBackupRegisterAsset(ctx, asset, existing);
  }
  // Plain row references can reuse the latest versioned original backup.
  // A known Storage revision must still match that exact revision.
  if (asset.type !== "drive") {
    const index = ctx.book.getSheetByName("파일목록");
    const keys =
      asset.type === "legacy"
        ? [
            "storage/free-board-images/" + asset.path,
            "storage/post-images/" + asset.path,
          ]
        : [asset.key];
    if (index && index.getLastRow() > 1) {
      const rows = index.getRange(2, 1, index.getLastRow() - 1, 6).getValues();
      for (let i = rows.length - 1; i >= 0; i--)
        if (
          keys.indexOf(rows[i][0]) >= 0 &&
          (!asset.revision || rows[i][1] === asset.revision)
        ) {
          const id = String(rows[i][2]).match(/\/d\/([\w-]+)/);
          if (id) {
            const stored = DriveApp.getFileById(id[1]);
            if (stored.isTrashed()) continue;
            const parents = stored.getParents();
            let inside = false;
            while (parents.hasNext())
              if (parents.next().getId() === ctx.assets.getId()) inside = true;
            if (!inside && typeof gmDriveInside === "function") inside = gmDriveInside(stored,ctx.assets.getId());
            if (!inside) continue;
            gmBackupPrivate(stored);
            return { key: asset.key, id: stored.getId(), url: stored.getUrl() };
          }
        }
    }
  }
  let blob;
  if (asset.type === "drive") {
    if (!/^[\w-]{10,200}$/.test(asset.id || "")) gmBackupFail("BACKUP_FORMAT");
    blob = DriveApp.getFileById(asset.id).getBlob();
  } else {
    const url = asset.downloadUrl;
    if (
      typeof origin !== "string" ||
      !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(origin) ||
      typeof url !== "string" ||
      url.indexOf(origin + "/storage/v1/object/sign/") !== 0
    )
      gmBackupFail("BACKUP_ASSET_MISSING");
    const response = UrlFetchApp.fetch(url, {
      followRedirects: false,
      muteHttpExceptions: true,
    });
    if (response.getResponseCode() !== 200)
      gmBackupFail("BACKUP_ASSET_MISSING");
    blob = response.getBlob();
  }
  const bytes = blob.getBytes(),
    sha = bytesDigest(bytes);
  const reused = gmBackupSameContent(ctx,sha,bytes.length);
  if(reused){gmBackupPlaceAsset(ctx,reused,category);return gmBackupRegisterAsset(ctx,asset,reused);}
  const file = store.createFile(blob.setName(name));
  gmBackupPrivate(file);
  file.setDescription(
    JSON.stringify({
      app: "GM-note-backup",
      sourceKey: asset.key,
      revision: asset.revision || null,
      sha256: sha,
      bytes: bytes.length,
    })
  );
  return gmBackupRegisterAsset(ctx, asset, file);
}

function gmBackupPlaceAsset(ctx,file,category) {
  if(typeof gmOrganizationPickCategory!=="function")return;
  const parents=file.getParents(),prior=parents.hasNext()?parents.next().getName():"기타";
  const chosen=gmOrganizationPickCategory(prior,category||"기타");file.moveTo(gmBackupSubfolder(ctx.assets,chosen));
}
function gmBackupSameContent(ctx,sha,size) {
  const index=ctx.book.getSheetByName("파일목록");if(!index||index.getLastRow()<2)return null;
  const seen={};for(const row of index.getRange(2,1,index.getLastRow()-1,6).getValues()){
    if(row[3]!==sha||Number(row[4])!==size)continue;const m=String(row[2]).match(/\/d\/([\w-]+)/);if(!m||seen[m[1]])continue;seen[m[1]]=true;
    const f=DriveApp.getFileById(m[1]);if(!f||f.isTrashed()||!gmDriveInside(f,ctx.assets.getId()))continue;gmBackupPrivate(f);const bytes=f.getBlob().getBytes();if(bytes.length===size&&bytesDigest(bytes)===sha)return f;
  }
  return null;
}

function gmBackupRegisterAsset(ctx, asset, file) {
  let meta;
  try {
    meta = JSON.parse(file.getDescription());
  } catch (_) {
    meta = null;
  }
  if (!meta || !meta.sha256) {
    const b = file.getBlob().getBytes();
    meta = {
      app: "GM-note-backup",
      sourceKey: asset.key,
      revision: asset.revision || null,
      sha256: bytesDigest(b),
      bytes: b.length,
    };
    file.setDescription(JSON.stringify(meta));
  }
  const sheet = gmBackupSheet(ctx.book,"파일목록",["원본 경로","원본 버전","백업 파일","SHA-256","크기","저장 시각"]);
  const rows=sheet.getLastRow()>1?sheet.getRange(2,1,sheet.getLastRow()-1,6).getValues():[];
  const revision=asset.revision||"";
  if(!rows.some(function(r){return r[0]===asset.key&&String(r[1])===revision&&r[2]===file.getUrl();})) {
    const values=[asset.key,revision,file.getUrl(),meta.sha256,meta.bytes,new Date().toISOString()];gmBackupWrite(sheet,sheet.getLastRow()+1,values);rows.push(values);
  }
  const sources=[];for(const r of rows)if(r[2]===file.getUrl())sources.push({sourceKey:r[0],revision:r[1]||null});
  const manifestName=file.getName()+".manifest.json",parents=file.getParents(),store=parents.hasNext()?parents.next():ctx.assets;
  const old=ctx.assets.getFilesByName(manifestName);while(old.hasNext())old.next().moveTo(store);
  const manifest={format:"gm-note-asset-v1",sourceKey:meta.sourceKey||asset.key,revision:meta.revision||null,sources:sources,fileName:file.getName(),driveFileId:file.getId(),sha256:meta.sha256,bytes:meta.bytes,mimeType:file.getMimeType()};
  const matches=store.getFilesByName(manifestName),content=JSON.stringify(manifest);
  const saved=matches.hasNext()?matches.next():store.createFile(manifestName,content,MimeType.PLAIN_TEXT);
  saved.setContent(content);gmBackupPrivate(saved);
  return {
    key: asset.key,
    id: file.getId(),
    url: file.getUrl(),
    sha256: meta.sha256,
    bytes: meta.bytes,
  };
}
function gmBackupEvent(ctx, body) {
  const event = body.event,
    p = event && event.payload;
  if (
    !event ||
    !p ||
    !/^[\w-]{36}$/.test(event.eventId || "") ||
    !/^\d+$/.test(event.sequence || "") ||
    !/^[\w-]{36}$/.test(p.dataset || "") ||
    !["public", "storage", "auth"].includes(p.schema) ||
    !/^\w{1,80}$/.test(p.table || "") ||
    !body.encrypted ||
    body.encrypted.eventId !== event.eventId ||
    body.encrypted.format !== "gm-note-event-v1"
  )
    gmBackupFail("BACKUP_FORMAT");
  const name = p.dataset + "_" + event.eventId + ".json";
  const existingArchive = typeof gmOrganizationFindArchive === "function" ? gmOrganizationFindArchive(ctx,name) : null;
  const found = existingArchive ? {hasNext:function(){return true;},next:function(){return existingArchive;}} : ctx.records.getFilesByName(name);
  const archive = found.hasNext()
    ? found.next()
    : ctx.records.createFile(
        name,
        JSON.stringify(body.encrypted),
        MimeType.PLAIN_TEXT
      );
  gmBackupPrivate(archive);
  const assets = [];
  for (const asset of body.assets || [])
    assets.push(gmBackupAsset(ctx, asset, body.storageOrigin, typeof gmOrganizationCategory === "function" ? gmOrganizationRowCategory(p.table,p.after||p.before,asset.key) : null));
  gmBackupProjection(
    ctx,
    event,
    archive.getUrl(),
    assets.map((a) => a.url)
  );
  const history = gmBackupSheet(ctx.book, "변경이력", [
    "이벤트 ID",
    "순서",
    "테이블",
    "작업",
    "변경 시각",
    "복구 파일",
    "백업 이미지",
  ]);
  if (!gmBackupFind(history, event.eventId, 1))
    gmBackupWrite(history, history.getLastRow() + 1, [
      event.eventId,
      event.sequence,
      p.schema + "." + p.table,
      p.op,
      p.at,
      archive.getUrl(),
      assets.map((a) => a.url).join("\n"),
    ]);
  if(typeof gmOrganizationArchive === "function")gmOrganizationArchive(ctx,event,archive);
  SpreadsheetApp.flush();
  return { eventId: event.eventId, archived: true, assetCount: assets.length };
}
function gmBackupPart(ctx, body) {
  if (
    !/^[\w-]{16,100}$/.test(body.snapshotId || "") ||
    !Number.isInteger(body.part) ||
    body.part < 0 ||
    body.part > 100000 ||
    typeof body.base64 !== "string" ||
    body.base64.length > 6000000 ||
    !body.base64.length ||
    body.base64.length % 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(body.base64)
  )
    gmBackupFail("BACKUP_FORMAT");
  const bytes = Utilities.base64Decode(body.base64);
  if (bytesDigest(bytes) !== body.sha256) gmBackupFail("BACKUP_CHECKSUM");
  const name =
    body.snapshotId + ".part-" + ("000000" + body.part).slice(-6) + ".enc";
  const found = ctx.snapshots.getFilesByName(name);
  const file = found.hasNext()
    ? found.next()
    : ctx.snapshots.createFile(
        Utilities.newBlob(bytes, "application/octet-stream", name)
      );
  gmBackupPrivate(file);
  if (bytesDigest(file.getBlob().getBytes()) !== body.sha256)
    gmBackupFail("BACKUP_CHECKSUM");
  return {
    id: file.getId(),
    part: body.part,
    sha256: body.sha256,
    bytes: bytes.length,
  };
}
function gmBackupComplete(ctx, body) {
  const manifest = body.manifest;
  if (
    !manifest ||
    manifest.format !== "gm-note-snapshot-v1" ||
    !/^[\w-]{16,100}$/.test(manifest.snapshotId || "") ||
    !Array.isArray(manifest.parts) ||
    !manifest.parts.length ||
    manifest.parts.length > 10000
  )
    gmBackupFail("BACKUP_FORMAT");
  let total = 0;
  for (let i = 0; i < manifest.parts.length; i++) {
    const p = manifest.parts[i];
    if (p.part !== i || !/^\w[\w-]{9,199}$/.test(p.id || ""))
      gmBackupFail("BACKUP_FORMAT");
    const f = DriveApp.getFileById(p.id);
    gmBackupPrivate(f);
    const parents = f.getParents();
    let inside = false;
    while (parents.hasNext())
      if (parents.next().getId() === ctx.snapshots.getId()) inside = true;
    if (
      !inside ||
      f.getName() !==
        manifest.snapshotId + ".part-" + ("000000" + i).slice(-6) + ".enc"
    )
      gmBackupFail("BACKUP_FORMAT");
    const b = f.getBlob().getBytes();
    if (b.length !== p.bytes || bytesDigest(b) !== p.sha256)
      gmBackupFail("BACKUP_CHECKSUM");
    total += b.length;
  }
  if (total !== manifest.bytes) gmBackupFail("BACKUP_CHECKSUM");
  const name = manifest.snapshotId + ".manifest.json",
    found = ctx.snapshots.getFilesByName(name);
  const file = found.hasNext()
    ? found.next()
    : ctx.snapshots.createFile(
        name,
        JSON.stringify(manifest),
        MimeType.PLAIN_TEXT
      );
  gmBackupPrivate(file);
  return {
    snapshotId: manifest.snapshotId,
    manifestUrl: file.getUrl(),
    verifiedParts: manifest.parts.length,
  };
}
function gmBackupHandle(body) {
  let lock;
  try {
    const secret = PropertiesService.getScriptProperties().getProperty(
      "BACKUP_SHARED_SECRET"
    );
    if (!secret) gmBackupFail("BACKUP_CONFIG");
    if (typeof body.secret !== "string" || body.secret !== secret)
      gmBackupFail("BACKUP_AUTH");
    lock = LockService.getUserLock();
    if (!lock.tryLock(typeof body.action==="string"&&body.action.indexOf("backupMigration")===0?1000:20000)) gmBackupFail("BACKUP_LOCK");
    const ctx = gmBackupContext(false);
    let result;
    if (typeof body.action === "string" && body.action.indexOf("backupMigration")===0) result=gmMigrationHandle(ctx,body);
    else if (body.action === "backupEvent") result = gmBackupEvent(ctx, body);
    else if (body.action === "backupPart") result = gmBackupPart(ctx, body);
    else if (body.action === "backupComplete")
      result = gmBackupComplete(ctx, body);
    else if (body.action === "backupRepairImageFolders")
      result = {backup:gmOrganizationAssets(ctx,100),live:gmOrganizationLiveImages(ctx,100),deleted:0};
    else if (body.action === "backupImageAudit")
      result = gmOrganizationDuplicateAudit(ctx);
    else if (body.action === "backupStatus")
      result = {
        spreadsheetUrl: ctx.book.getUrl(),
        folderUrl: ctx.root.getUrl(),
        imageClassificationVersion: typeof GM_IMAGE_CLASSIFICATION_VERSION === "undefined" ? null : GM_IMAGE_CLASSIFICATION_VERSION,
      };
    else gmBackupFail("BACKUP_FORMAT");
    return jsonResponse(
      Object.assign(
        {
          ok: true,
          version: GM_DRIVE_VERSION,
          backupVersion: GM_BACKUP_VERSION,
        },
        result
      )
    );
  } catch (e) {
    const code = e.safeCode || "BACKUP_WRITE";
    console.error(
      JSON.stringify({
        component: "google-backup",
        requestId: /^[\w-]{16,100}$/.test(body.requestId || "")
          ? body.requestId
          : "unknown",
        code: code,
      })
    );
    return jsonResponse({
      ok: false,
      version: GM_DRIVE_VERSION,
      backupVersion: GM_BACKUP_VERSION,
      code: code,
      error: code,
    });
  } finally {
    if (lock && lock.hasLock()) lock.releaseLock();
  }
}

// Current originals and latest encrypted rows are never subject to retention.
const GM_ORGANIZATION_VERSION = "gm-organized-2026-11-16";
const GM_BACKUP_TIMEZONE = "Asia/Seoul";
function gmOrganizationDay(value) {
  const d = new Date(value === undefined ? Date.now() : value);
  if (!isFinite(d.getTime())) gmBackupFail("BACKUP_DATE");
  return Utilities.formatDate(d, GM_BACKUP_TIMEZONE, "yyyy-MM-dd");
}
function gmOrganizationCutoff(now) {
  // Calendar days in Korea: today, yesterday, the day before yesterday.
  return gmOrganizationDay(new Date((now || new Date()).getTime() - 2 * 86400000));
}
function gmOrganizationCategory(table, source) {
  const titles = { users:"캐릭터", scenario_npcs:"NPC", images:"갤러리", team_art_posts:"게시글", free_board_posts:"자유게시판", team_art_comments:"댓글", free_board_comments:"댓글" };
  if (titles[table]) return titles[table];
  source = String(source || "");
  if (/npc-tokens\//.test(source)) return "NPC";
  if (/tokens?\//.test(source)) return "캐릭터";
  if (/comments?\//.test(source)) return "댓글";
  if (/free-board-images\//.test(source)) return "자유게시판";
  if (/post-images\//.test(source)) return "게시글";
  return table && table.indexOf("auth.") === 0 ? "인증" : "기타";
}

const GM_IMAGE_CLASSIFICATION_VERSION = "gm-images-2026-11-17-r2";
function gmOrganizationRowCategory(table,row,source) {
  if(table==="images" && row && row.caption==="__character_token__")return "캐릭터";
  return gmOrganizationCategory(table,source);
}
function gmOrganizationPickCategory(a,b) {
  const rank={"캐릭터":100,"NPC":90,"댓글":60,"자유게시판":50,"게시글":40,"갤러리":30,"기타":0};
  const x=Object.prototype.hasOwnProperty.call(rank,a)?a:"기타",y=Object.prototype.hasOwnProperty.call(rank,b)?b:"기타";
  return rank[x]>=rank[y]?x:y;
}
function gmOrganizationImageFolders(root) {
  const folders=[root];for(const name of ["캐릭터","NPC","갤러리","게시글","자유게시판","댓글","기타"]){const found=root.getFoldersByName(name);while(found.hasNext()){const f=found.next();if(!f.isTrashed())folders.push(f);}}
  return folders;
}
function gmOrganizationImageBatch(ctx,root,scope,limit) {
  const folders=gmOrganizationImageFolders(root),entries=[],props=PropertiesService.getScriptProperties(),key="GM_IMAGE_REPAIR_"+scope+"_R2";
  const cursor=props.getProperty(key)||"",categories=gmOrganizationSourceCategories(ctx);let moved=0,scanned=0,last="",remaining=0;
  for(const folder of folders){const files=folder.getFiles();while(files.hasNext()){const file=files.next();if(!file.isTrashed() && file.getId()>cursor)entries.push({file:file,parent:folder});}}
  entries.sort(function(a,b){return a.file.getId()<b.file.getId()?-1:1;});
  const deadline=Date.now()+45000;
  for(const entry of entries){if(scanned>=(limit||100)||Date.now()>deadline){remaining++;continue;}
    const f=entry.file,m=gmOrganizationRecordMeta(f);scanned++;last=f.getId();
    if(scope==="ASSETS" ? m.app!=="GM-note-backup"||!m.sourceKey : m.app!=="GM-note")continue;
    const source=scope==="ASSETS"?m.sourceKey:"drive/"+f.getId();
    const category=categories[source] || (scope==="ASSETS"?gmOrganizationCategory("",source):gmOrganizationPickCategory(m.category,gmImageCategory(m.originalName)));
    if(entry.parent!==root && entry.parent.getName()===category)continue;
    const destination=scope==="ASSETS"?gmBackupSubfolder(root,category):gmImageFolder(root,category);
    f.moveTo(destination);moved++;
    if(scope==="LIVE"){m.category=category;gmOrganizationWriteMeta(f,m);}
    else for(const folder of folders){const manifests=folder.getFilesByName(f.getName()+".manifest.json");while(manifests.hasNext())manifests.next().moveTo(destination);}
  }
  props.setProperty(key,remaining?last:"");
  return {scope:scope,scanned:scanned,moved:moved,remaining:remaining};
}
function repairImageFolders() {
  const lock=LockService.getUserLock();if(!lock.tryLock(20000))gmBackupFail("BACKUP_LOCK");
  try{const ctx=gmBackupContext(false);const backup=gmOrganizationAssets(ctx,100),live=gmOrganizationLiveImages(ctx,100);console.info(JSON.stringify({component:GM_IMAGE_CLASSIFICATION_VERSION,backup:backup,live:live}));return {backup:backup,live:live};}
  finally{lock.releaseLock();}
}
function gmOrganizationDuplicateAudit(ctx) {
    const id=PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID"),groups={};
    for(const scope of [{name:"비공개 백업",root:ctx.assets,app:"GM-note-backup"},{name:"서비스 원본",root:id?DriveApp.getFolderById(id):null,app:"GM-note"}]){
      if(!scope.root)continue;
      for(const folder of gmOrganizationImageFolders(scope.root)){const files=folder.getFiles();while(files.hasNext()){const f=files.next(),m=gmOrganizationRecordMeta(f);if(f.isTrashed()||m.app!==scope.app||!/^image\//.test(f.getMimeType())||!/^\w{64}$/.test(m.sha256||""))continue;
        const k=scope.name+"/"+m.sha256;(groups[k]||(groups[k]=[])).push({file:f,scope:scope.name,category:folder.getName()});
      }}
    }
    const sheet=gmBackupSheet(ctx.book,"중복검토",["검사 키","범위","SHA-256","파일 수","파일 링크","판정","검사 시각"]);let count=0;
    for(const k of Object.keys(groups).sort()){
      const files=groups[k];if(files.length<2)continue;const verified={};
      for(const item of files){const bytes=item.file.getBlob().getBytes(),hash=bytesDigest(bytes);(verified[hash]||(verified[hash]=[])).push(item);}
      for(const hash of Object.keys(verified)){const copies=verified[hash];if(copies.length<2)continue;const groupKey=copies[0].scope+"/"+hash,found=gmBackupFind(sheet,groupKey,1);
        gmBackupWrite(sheet,found?found.getRow():sheet.getLastRow()+1,[groupKey,copies[0].scope,hash,copies.length,copies.map(function(x){return x.file.getUrl();}).join("\n"),"실제 내용 동일 · 참조 확인 전 삭제 금지",new Date().toISOString()]);count++;
      }
    }
    console.info(JSON.stringify({component:GM_IMAGE_CLASSIFICATION_VERSION,verifiedDuplicateGroups:count,deleted:0}));return {verifiedDuplicateGroups:count,deleted:0};
}

function auditDriveImageDuplicates() {
  const lock=LockService.getUserLock();if(!lock.tryLock(20000))gmBackupFail("BACKUP_LOCK");
  try{return gmOrganizationDuplicateAudit(gmBackupContext(false));}finally{lock.releaseLock();}
}
function gmOrganizationIndex(ctx) {
  return gmBackupSheet(ctx.book,"최신백업색인",["기록 해시","순서","파일 ID","분류","이벤트 ID","변경일","테이블"]);
}
function gmOrganizationIndexRows(ctx) {
  const sheet=gmOrganizationIndex(ctx);
  return sheet.getLastRow()<2 ? [] : sheet.getRange(2,1,sheet.getLastRow()-1,7).getValues();
}
function gmOrganizationCategoryFolder(parent, category) { return gmBackupSubfolder(parent,category); }
function gmOrganizationCurrent(ctx, category) { return gmOrganizationCategoryFolder(gmBackupSubfolder(ctx.root,"latest"),category); }
function gmOrganizationDeleted(ctx,day,category) {
  return gmBackupSubfolder(gmBackupSubfolder(gmBackupSubfolder(ctx.root,"삭제보관"),day),category);
}
function gmOrganizationLatestFolder(ctx,day,category,op) {
  return op==="DELETE"?gmOrganizationDeleted(ctx,day,category):gmOrganizationCurrent(ctx,category);
}
function gmOrganizationHistory(ctx, day, category) {
  const folder=gmBackupSubfolder(ctx.records,day);
  folder.setDescription(JSON.stringify({app:"GM-note-backup-day-v1",day:day}));
  return gmOrganizationCategoryFolder(folder,category);
}
function gmOrganizationFindArchive(ctx,name) {
  const found=DriveApp.getFilesByName(name);
  while(found.hasNext()) { const f=found.next(); if(!f.isTrashed() && gmDriveInside(f,ctx.root.getId())) return f; }
  return null;
}
function gmOrganizationRecordMeta(file) {
  try {
    const meta = JSON.parse(file.getDescription());
    return meta !== null && typeof meta === "object" && !Array.isArray(meta)
      ? meta
      : {};
  } catch (_) {
    return {};
  }
}
function gmOrganizationWriteMeta(file, value) { file.setDescription(JSON.stringify(value)); }
function gmOrganizationArchive(ctx,event,archive) {
  const p=event.payload,table=p.schema+"."+p.table;
  const category=gmOrganizationRowCategory(p.schema==="auth"?table:p.table,p.after||p.before);
  const key=gmBackupHash([p.dataset,table,JSON.stringify(p.key)].join("/"));
  const index=gmOrganizationIndex(ctx),found=gmBackupFind(index,key,1);
  const previous=found?index.getRange(found.getRow(),1,1,7).getValues()[0]:null;
  const day=gmOrganizationDay(p.at);
  gmOrganizationWriteMeta(archive,{app:"GM-note-backup-record-v1",keyHash:key,sequence:String(event.sequence),category:category,day:day,table:table,op:p.op});
  if(previous && !gmBackupSequenceAtLeast(event.sequence,previous[1])) {
    archive.moveTo(gmOrganizationHistory(ctx,day,category)); return;
  }
  if(previous && previous[2]!==archive.getId()) {
    const old=DriveApp.getFileById(String(previous[2]));
    if(old.isTrashed() || !gmDriveInside(old,ctx.root.getId())) gmBackupFail("BACKUP_LATEST_MISSING");
    old.moveTo(gmOrganizationHistory(ctx,String(previous[5]),String(previous[3])));
  }
  archive.moveTo(gmOrganizationLatestFolder(ctx,day,category,p.op));
  index.getRange(found?found.getRow():index.getLastRow()+1,1,1,7).setNumberFormat("@");
  gmBackupWrite(index,found?found.getRow():index.getLastRow()+1,[key,String(event.sequence),archive.getId(),category,event.eventId,day,table]);
}
function gmOrganizationSeedLatest(ctx, limit) {
  const props=PropertiesService.getScriptProperties();
  if(props.getProperty("GM_BACKUP_SEED_COMPLETE")===GM_ORGANIZATION_VERSION)return true;
  const titles={"캐릭터":"public.users","NPC":"public.scenario_npcs","갤러리":"public.images","게시글":"public.team_art_posts","댓글":"public.team_art_comments","팀":"public.teams"};
  const sheets=ctx.book.getSheets().filter(function(s){if(s.getLastRow()<2)return false;const h=s.getRange(1,1,1,s.getLastColumn()).getValues()[0];return h[0]==="기록 키"&&h[4]==="복구 파일";}).sort(function(a,b){return a.getName().localeCompare(b.getName());});
  const cursor=JSON.parse(props.getProperty("GM_BACKUP_SEED_CURSOR")||'{"sheet":0,"row":0}');
  const covered=JSON.parse(props.getProperty("GM_BACKUP_COVERED_TABLES")||"{}");
  const index=gmOrganizationIndex(ctx);let count=0;
  while(cursor.sheet<sheets.length && count<(limit||100)) {
    const sheet=sheets[cursor.sheet],table=titles[sheet.getName()]||sheet.getName();
    if(!/^(public|storage)\.\w+$/.test(table)){cursor.sheet++;cursor.row=0;continue;}
    const category=gmOrganizationCategory(table.split(".")[1]);
    const rows=sheet.getRange(2,1,sheet.getLastRow()-1,6).getValues();
    while(cursor.row<rows.length && count<(limit||100)) {
      const row=rows[cursor.row],match=String(row[4]).match(/\/d\/([\w-]+)/),raw=String(row[0]),slash=raw.indexOf("/");
      if(!match||slash<1||!/^\d+$/.test(String(row[1])))gmBackupFail("BACKUP_BOOTSTRAP");
      const key=gmBackupHash([raw.slice(0,slash),table,raw.slice(slash+1)].join("/"));
      const found=gmBackupFind(index,key,1);
      if(!found || !gmBackupSequenceAtLeast(index.getRange(found.getRow(),2).getDisplayValue(),String(row[1]))) {
        const file=DriveApp.getFileById(match[1]);
        if(!file||file.isTrashed()||!gmDriveInside(file,ctx.root.getId()))gmBackupFail("BACKUP_BOOTSTRAP");
        const day=gmOrganizationDay(row[3]);
        gmOrganizationWriteMeta(file,{app:"GM-note-backup-record-v1",keyHash:key,sequence:String(row[1]),category:category,day:day,table:table});
        const n=found?found.getRow():index.getLastRow()+1;index.getRange(n,1,1,7).setNumberFormat("@");
        gmBackupWrite(index,n,[key,String(row[1]),file.getId(),category,"",day,table]);
      }
      cursor.row++;count++;
    }
    if(cursor.row>=rows.length){covered[table]=true;cursor.sheet++;cursor.row=0;}
  }
  props.setProperty("GM_BACKUP_COVERED_TABLES",JSON.stringify(covered));
  props.setProperty("GM_BACKUP_SEED_CURSOR",JSON.stringify(cursor));
  if(cursor.sheet>=sheets.length){props.setProperty("GM_BACKUP_SEED_COMPLETE",GM_ORGANIZATION_VERSION);return true;}
  console.info(JSON.stringify({component:GM_ORGANIZATION_VERSION,stage:"bootstrap",processed:count}));return false;
}
function gmOrganizationMigrateLegacy(ctx,limit) {
  const latest={}; for(const row of gmOrganizationIndexRows(ctx))latest[String(row[2])]=row;
  const history=ctx.book.getSheetByName("변경이력"),events={};
  if(history && history.getLastRow()>1) for(const r of history.getRange(2,1,history.getLastRow()-1,7).getValues()) {
    const m=String(r[5]).match(/\/d\/([\w-]+)/); if(m)events[m[1]]=r;
  }
  const covered=JSON.parse(PropertiesService.getScriptProperties().getProperty("GM_BACKUP_COVERED_TABLES")||"{}");
  const files=ctx.records.getFiles();let count=0;
  while(files.hasNext() && count<limit) {
    const f=files.next();if(f.isTrashed())continue;
    const row=latest[f.getId()],h=events[f.getId()];
    if(row) f.moveTo(gmOrganizationCurrent(ctx,String(row[3])));
    else if(h && covered[String(h[2])]) {
      const category=gmOrganizationCategory(String(h[2]).split(".")[1]),day=gmOrganizationDay(h[4]);
      gmOrganizationWriteMeta(f,{app:"GM-note-backup-record-v1",legacySafeHistory:true,category:category,day:day,table:String(h[2])});
      f.moveTo(gmOrganizationHistory(ctx,day,category));
    } else {
      // Old encrypted auth events cannot be grouped without decrypting them.
      // Preserve them rather than destroying an unknown current record.
      f.moveTo(gmBackupSubfolder(gmOrganizationCurrent(ctx,h&&String(h[2]).indexOf("auth.")===0?"인증":"기타"),"기존보관"));
    }
    count++;
  }
  return count;
}
function gmOrganizationRetain(ctx,now) {
  const cutoff=gmOrganizationCutoff(now),latest={},keys={};
  for(const row of gmOrganizationIndexRows(ctx)){latest[String(row[2])]=row;keys[String(row[0])]=row;}
  let removed=0,protectedCount=0;const days=ctx.records.getFolders();
  while(days.hasNext() && removed<300) {
    const day=days.next(),name=day.getName(),marker=gmOrganizationRecordMeta(day);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(name)||name>=cutoff||marker.app!=="GM-note-backup-day-v1"||marker.day!==name)continue;
    const categories=day.getFolders();
    while(categories.hasNext() && removed<300) {
      const category=categories.next(),files=category.getFiles();
      while(files.hasNext() && removed<300) {
        const f=files.next(),m=gmOrganizationRecordMeta(f),current=latest[f.getId()];
        if(current){f.moveTo(gmOrganizationLatestFolder(ctx,String(current[5]),String(current[3]),m.op));protectedCount++;continue;}
        if(m.app!=="GM-note-backup-record-v1"||m.day!==name||(!m.legacySafeHistory&&!keys[m.keyHash]))continue;
        gmBackupPrivate(f);f.setTrashed(true);removed++;
      }
      if(!category.getFiles().hasNext()&&!category.getFolders().hasNext())category.setTrashed(true);
    }
    if(!day.getFiles().hasNext()&&!day.getFolders().hasNext())day.setTrashed(true);
  }
  return {historyFilesTrashed:removed,currentFilesProtected:protectedCount,cutoff:cutoff};
}

function gmOrganizationSourceCategories(ctx) {
  const byBackup={},result={},index=ctx.book.getSheetByName("파일목록");
  if(index&&index.getLastRow()>1)for(const row of index.getRange(2,1,index.getLastRow()-1,6).getValues()){const m=String(row[2]).match(/\/d\/([\w-]+)/);if(m){const list=byBackup[m[1]]||(byBackup[m[1]]=[]);if(list.indexOf(String(row[0]))<0)list.push(String(row[0]));}}
  const titles={"캐릭터":"users","NPC":"scenario_npcs","갤러리":"images","게시글":"team_art_posts","댓글":"team_art_comments"};
  for(const sheet of ctx.book.getSheets()) {
    if(sheet.getLastRow()<2)continue;
    const headers=sheet.getRange(1,1,1,sheet.getLastColumn()).getValues()[0];if(headers[0]!=="기록 키"||headers[5]!=="백업 이미지")continue;
    const table=titles[sheet.getName()]||sheet.getName().replace(/^public\./,"");
    for(const row of sheet.getRange(2,1,sheet.getLastRow()-1,headers.length).getValues()){
      const fields={};for(let i=6;i<headers.length;i++)fields[headers[i]]=row[i];
      const category=gmOrganizationRowCategory(table,fields);if(category==="기타")continue;
      for(const raw of String(row[5]).match(/\/d\/[\w-]+/g)||[])for(const key of byBackup[raw.slice(3)]||[])result[key]=gmOrganizationPickCategory(result[key],category);
    }
  }
  return result;
}
function gmOrganizationAssets(ctx,limit) {return gmOrganizationImageBatch(ctx,ctx.assets,"ASSETS",limit);}
function gmOrganizationLiveImages(ctx,limit) {
  const id=PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID");if(!id)return {scope:"LIVE",scanned:0,moved:0,remaining:0};
  return gmOrganizationImageBatch(ctx,DriveApp.getFolderById(id),"LIVE",limit);
}
function gmOrganizationPruneSheet(ctx,now) {
  if(ctx.records.getFiles().hasNext())return;
  const sheet=ctx.book.getSheetByName("변경이력");if(!sheet||sheet.getLastRow()<2)return;
  const cutoff=gmOrganizationCutoff(now),rows=sheet.getRange(2,1,sheet.getLastRow()-1,7).getValues();let removed=0;
  for(let i=rows.length-1;i>=0&&removed<300;i--){if(gmOrganizationDay(rows[i][4])<cutoff){sheet.deleteRows(i+2,1);removed++;}}
}

function maintainGoogleBackups() {
  const props=PropertiesService.getScriptProperties();
  if(props.getProperty("GM_BACKUP_RETENTION_DAYS")!=="3")return;
  const lock=LockService.getUserLock();if(!lock.tryLock(20000))return;
  try {
    const ctx=gmBackupContext(false);
    if(!gmOrganizationSeedLatest(ctx,100))return;
    gmOrganizationAssets(ctx,100);
    gmOrganizationLiveImages(ctx,100);
    const moved=gmOrganizationMigrateLegacy(ctx,100);
    const result=gmOrganizationRetain(ctx,new Date());
    gmOrganizationPruneSheet(ctx,new Date());
    console.info(JSON.stringify({component:GM_ORGANIZATION_VERSION,migrated:moved,historyFilesTrashed:result.historyFilesTrashed,cutoff:result.cutoff}));
  } finally {lock.releaseLock();}
}
function setupOrganizedBackups() {
  const lock=LockService.getUserLock();if(!lock.tryLock(20000))gmBackupFail("BACKUP_LOCK");
  try {
    gmBackupContext(false);SpreadsheetApp.flush();
    PropertiesService.getScriptProperties().setProperty("GM_BACKUP_RETENTION_DAYS","3");
    const triggers=ScriptApp.getProjectTriggers().filter(function(t){return t.getHandlerFunction()==="maintainGoogleBackups";});
    if(!triggers.length)ScriptApp.newTrigger("maintainGoogleBackups").timeBased().everyMinutes(10).create();
  }finally{lock.releaseLock();}
  maintainGoogleBackups();
}

// Administrative migration uses the EXISTING backup secret, index and manifests.
// Never downloads Storage objects, changes DB rows, or publishes backup files.
const GM_BACKUP_REUSE_VERSION = "gm-backup-reuse-2026-11-18";
const GM_MIGRATION_BUCKETS = [
  "campaign-assets",
  "post-images",
  "free-board-images",
];
function gmMigrationFail(code) {
  gmBackupFail("BACKUP_MIGRATION_" + code);
}
function gmMigrationFileId(value) {
  const m = String(value || "").match(/\/d\/([\w-]+)/);
  return m ? m[1] : null;
}
function gmMigrationRows(ctx) {
  const sheet = ctx.book.getSheetByName("\ud30c\uc77c\ubaa9\ub85d");
  if (!sheet || sheet.getLastRow() < 2) return [];
  const headers = sheet.getRange(1, 1, 1, 6).getValues()[0];
  if (
    headers.join("|") !==
    [
      "\uc6d0\ubcf8 \uacbd\ub85c",
      "\uc6d0\ubcf8 \ubc84\uc804",
      "\ubc31\uc5c5 \ud30c\uc77c",
      "SHA-256",
      "\ud06c\uae30",
      "\uc800\uc7a5 \uc2dc\uac01",
    ].join("|")
  )
    gmMigrationFail("INDEX_FORMAT");
  return sheet
    .getRange(2, 1, sheet.getLastRow() - 1, 6)
    .getValues()
    .filter(function (r) {
      return GM_MIGRATION_BUCKETS.some(function (b) {
        return String(r[0]).indexOf("storage/" + b + "/") === 0;
      });
    });
}
function gmMigrationManifestMatches(m, row, file) {
  if (
    !m ||
    m.format !== "gm-note-asset-v1" ||
    m.driveFileId !== file.getId() ||
    m.fileName !== file.getName() ||
    m.sha256 !== String(row[3]) ||
    Number(m.bytes) !== Number(row[4])
  )
    return false;
  const sources = [{ sourceKey: m.sourceKey, revision: m.revision }].concat(
    Array.isArray(m.sources) ? m.sources : []
  );
  return sources.some(function (s) {
    return (
      s &&
      s.sourceKey === String(row[0]) &&
      String(s.revision || "") === String(row[1] || "")
    );
  });
}
function gmMigrationReadBackup(ctx, row, cache) {
  const id = gmMigrationFileId(row[2]);
  if (
    !id ||
    !/^([a-f0-9]{64})$/.test(String(row[3])) ||
    !Number.isSafeInteger(Number(row[4])) ||
    Number(row[4]) <= 0
  )
    gmMigrationFail("INDEX_FORMAT");
  const file = DriveApp.getFileById(id);
  if (!file || file.isTrashed() || !gmDriveInside(file, ctx.assets.getId()))
    gmMigrationFail("BACKUP_MISSING");
  gmBackupPrivate(file);
  let data = cache && cache[id];
  if (!data) {
    const bytes = file.getBlob().getBytes();
    data = {
      sha256: bytesDigest(bytes),
      bytes: bytes.length,
      mimeType: file.getMimeType(),
    };
    if (cache) cache[id] = data;
  }
  if (data.sha256 !== String(row[3]) || data.bytes !== Number(row[4]))
    gmMigrationFail("BACKUP_CHECKSUM");
  if (!/^image\//.test(data.mimeType)) gmMigrationFail("NOT_IMAGE");
  const found = DriveApp.getFilesByName(file.getName() + ".manifest.json");
  let valid = false;
  while (found.hasNext()) {
    const manifest = found.next();
    if (manifest.isTrashed() || !gmDriveInside(manifest, ctx.assets.getId()))
      continue;
    gmBackupPrivate(manifest);
    let m;
    try {
      m = JSON.parse(manifest.getBlob().getDataAsString());
    } catch (_) {
      continue;
    }
    if (gmMigrationManifestMatches(m, row, file)) valid = true;
  }
  if (!valid) gmMigrationFail("MANIFEST_MISMATCH");
  return {
    file: file,
    sourceKey: String(row[0]),
    revision: String(row[1] || ""),
    backupFileId: id,
    sha256: data.sha256,
    bytes: data.bytes,
    mimeType: data.mimeType,
  };
}
function gmMigrationInventory(ctx, body) {
  const rows = gmMigrationRows(ctx),
    offset = Number(body.offset || 0),
    limit = Math.min(20, Number(body.limit || 10));
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    gmMigrationFail("FORMAT");
  const cache = {},
    entries = [];
  for (const row of rows.slice(offset, offset + limit)) {
    try {
      const r = gmMigrationReadBackup(ctx, row, cache);
      entries.push({
        status: "verified",
        sourceKey: r.sourceKey,
        revision: r.revision,
        backupFileId: r.backupFileId,
        sha256: r.sha256,
        bytes: r.bytes,
        mimeType: r.mimeType,
      });
    } catch (e) {
      entries.push({
        status: "failed",
        sourceKey: String(row[0]),
        revision: String(row[1] || ""),
        backupFileId: gmMigrationFileId(row[2]),
        code: e.safeCode || "BACKUP_MIGRATION_READ",
      });
    }
  }
  return {
    migrationVersion: GM_BACKUP_REUSE_VERSION,
    indexRows: rows.length,
    offset: offset,
    nextOffset: offset + limit < rows.length ? offset + limit : null,
    entries: entries,
    backupPrivate: true,
  };
}
function gmMigrationServiceRoot(ctx) {
  const id =
    PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID");
  if (!id || id === ctx.root.getId() || id === ctx.assets.getId())
    gmMigrationFail("FOLDERS_NOT_SEPARATE");
  const root = DriveApp.getFolderById(id);
  if (
    !root ||
    gmDriveInside(root, ctx.root.getId()) ||
    gmDriveInside(ctx.root, id)
  )
    gmMigrationFail("FOLDERS_NOT_SEPARATE");
  return root;
}
function gmMigrationServiceInventory(ctx) {
  const root = gmMigrationServiceRoot(ctx),
    entries = [];
  for (const folder of gmOrganizationImageFolders(root)) {
    const files = folder.getFiles();
    while (files.hasNext()) {
      const f = files.next(),
        m = gmOrganizationRecordMeta(f);
      if (
        f.isTrashed() ||
        m.deletedAt ||
        m.app !== "GM-note" ||
        !/^image\//.test(f.getMimeType())
      )
        continue;
      entries.push({
        fileId: f.getId(),
        sha256: m.sha256 || null,
        category: folder.getName(),
      });
    }
  }
  return { migrationVersion: GM_BACKUP_REUSE_VERSION, entries: entries };
}
function gmMigrationVerifyService(ctx, file, sha, size) {
  const root = gmMigrationServiceRoot(ctx),
    meta = gmOrganizationRecordMeta(file);
  if (
    !file ||
    file.isTrashed() ||
    meta.deletedAt ||
    !gmDriveInside(file, root.getId()) ||
    gmDriveInside(file, ctx.root.getId())
  )
    gmMigrationFail("SERVICE_MISSING");
  const bytes = file.getBlob().getBytes();
  if (bytesDigest(bytes) !== sha || bytes.length !== size)
    gmMigrationFail("SERVICE_CHECKSUM");
  return file;
}
function gmMigrationMappingSheet(ctx) {
  return gmBackupSheet(
    ctx.book,
    "\uc11c\ube44\uc2a4\uc774\ubbf8\uc9c0\ub300\uc751\ud45c",
    [
      "sourceKey",
      "revision",
      "SHA-256",
      "bytes",
      "backupFileId",
      "serviceFileId",
      "url",
      "category",
      "verifiedAt",
    ]
  );
}
function gmMigrationCopy(ctx, body) {
  const rows = gmMigrationRows(ctx),
    matches = rows.filter(function (r) {
      return (
        String(r[0]) === body.sourceKey &&
        String(r[1] || "") === String(body.revision || "") &&
        gmMigrationFileId(r[2]) === body.backupFileId &&
        String(r[3]) === body.sha256 &&
        Number(r[4]) === body.bytes
      );
    });
  if (!matches.length) gmMigrationFail("UNVERIFIED_SOURCE");
  const source = gmMigrationReadBackup(ctx, matches[0], {}),
    root = gmMigrationServiceRoot(ctx);
  const labels = [
    "\uce90\ub9ad\ud130",
    "NPC",
    "\uac24\ub7ec\ub9ac",
    "\uac8c\uc2dc\uae00",
    "\uc790\uc720\uac8c\uc2dc\ud310",
    "\ub313\uae00",
    "\uae30\ud0c0",
  ];
  if (
    labels.indexOf(body.category) < 0 ||
    !Array.isArray(body.ownerIds) ||
    body.ownerIds.length > 500 ||
    body.ownerIds.some(function (id) {
      return !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
        id
      );
    })
  )
    gmMigrationFail("FORMAT");
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) gmBackupFail("BACKUP_LOCK");
  try {
    let file = null;
    if (body.existingServiceFileId) {
      try {
        file = gmMigrationVerifyService(
          ctx,
          DriveApp.getFileById(body.existingServiceFileId),
          source.sha256,
          source.bytes
        );
      } catch (e) {
        if (e.safeCode === "BACKUP_MIGRATION_SERVICE_CHECKSUM") throw e;
      }
    }
    const name = "gm_migrated_" + source.sha256;
    if (!file) {
      const found = DriveApp.getFilesByName(name);
      while (found.hasNext()) {
        const f = found.next();
        if (
          !f.isTrashed() &&
          gmDriveInside(f, root.getId()) &&
          !gmOrganizationRecordMeta(f).deletedAt
        ) {
          file = gmMigrationVerifyService(ctx, f, source.sha256, source.bytes);
          break;
        }
      }
    }
    const copied = !file;
    if (!file)
      file = source.file.makeCopy(name, gmImageFolder(root, body.category));
    if (
      file.getId() === source.backupFileId ||
      gmDriveInside(file, ctx.root.getId())
    )
      gmMigrationFail("BACKUP_PUBLISH_BLOCKED");
    file = gmMigrationVerifyService(ctx, file, source.sha256, source.bytes);
    const meta = gmOrganizationRecordMeta(file),
      category = gmOrganizationPickCategory(meta.category, body.category);
    meta.app = "GM-note";
    meta.userId = meta.userId || body.ownerIds[0] || "gm-migration-owner";
    meta.migration = true;
    meta.sha256 = source.sha256;
    meta.mimeType = source.mimeType;
    meta.category = category;
    meta.ownerIds = Array.from(
      new Set(
        (Array.isArray(meta.ownerIds) ? meta.ownerIds : []).concat(
          body.ownerIds
        )
      )
    );
    file.setDescription(JSON.stringify(meta));
    file.moveTo(gmImageFolder(root, category));
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    if (file.getSharingAccess() !== DriveApp.Access.ANYONE_WITH_LINK)
      gmMigrationFail("SERVICE_NOT_PUBLIC");
    // Privacy check is repeated after publishing the COPY only.
    gmBackupPrivate(source.file);
    gmBackupPrivate(ctx.root);
    const url =
        "https://drive.google.com/thumbnail?id=" +
        encodeURIComponent(file.getId()) +
        "&sz=w1600",
      sheet = gmMigrationMappingSheet(ctx);
    const values = [
      source.sourceKey,
      source.revision,
      source.sha256,
      source.bytes,
      source.backupFileId,
      file.getId(),
      url,
      category,
      new Date().toISOString(),
    ];
    const data =
      sheet.getLastRow() > 1
        ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 9).getValues()
        : [];
    const index = data.findIndex(function (r) {
      return (
        r[0] === source.sourceKey &&
        r[1] === source.revision &&
        r[4] === source.backupFileId
      );
    });
    gmBackupWrite(
      sheet,
      index < 0 ? sheet.getLastRow() + 1 : index + 2,
      values
    );
    return {
      migrationVersion: GM_BACKUP_REUSE_VERSION,
      status: "copied",
      sourceKey: source.sourceKey,
      backupFileId: source.backupFileId,
      id: file.getId(),
      url: url,
      sha256: source.sha256,
      bytes: source.bytes,
      copied: copied,
      reused: !copied,
      backupPrivate: true,
    };
  } finally {
    lock.releaseLock();
  }
}
function gmMigrationVerify(ctx, body) {
  if (
    !/^[\w-]{10,200}$/.test(body.id || "") ||
    !/^([a-f0-9]{64})$/.test(body.sha256 || "") ||
    !Number.isSafeInteger(body.bytes)
  )
    gmMigrationFail("FORMAT");
  const file = gmMigrationVerifyService(
    ctx,
    DriveApp.getFileById(body.id),
    body.sha256,
    body.bytes
  );
  if (file.getSharingAccess() !== DriveApp.Access.ANYONE_WITH_LINK)
    gmMigrationFail("SERVICE_NOT_PUBLIC");
  gmBackupPrivate(ctx.root);
  return {
    migrationVersion: GM_BACKUP_REUSE_VERSION,
    id: file.getId(),
    sha256: body.sha256,
    bytes: body.bytes,
    verified: true,
    backupPrivate: true,
  };
}
function gmMigrationHandle(ctx, body) {
  if (body.action === "backupMigrationInventory")
    return gmMigrationInventory(ctx, body);
  if (body.action === "backupMigrationServiceInventory")
    return gmMigrationServiceInventory(ctx);
  if (body.action === "backupMigrationCopy") return gmMigrationCopy(ctx, body);
  if (body.action === "backupMigrationVerify")
    return gmMigrationVerify(ctx, body);
  gmMigrationFail("ACTION");
}
