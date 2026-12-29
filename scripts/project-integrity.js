'use strict';

// 工程/备份/回滚完整性校验：逐文件 SHA-256、相对路径集合与设计文件范围核对。

const fs = require('fs');
const path = require('path');
const jlc = require('./jlc');

function isDesignFile(filePath) {
  return jlc.DESIGN_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function sha256(filePath) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listTree(root, options) {
  const o = options || {};
  const base = path.resolve(root);
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) {
    return { ok: false, root: base, error: `目录不存在或不是目录: ${base}`, files: [], symlinks: [] };
  }
  const files = [];
  const symlinks = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(path.relative(base, full).replace(/\\/g, '/'));
        continue;
      }
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        if (o.designOnly && !isDesignFile(full)) continue;
        const stat = fs.statSync(full);
        files.push({
          path: path.relative(base, full).replace(/\\/g, '/'),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          mtimeIso: new Date(stat.mtimeMs).toISOString(),
          sha256: sha256(full)
        });
      }
    }
  };
  visit(base);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, root: base, files, symlinks };
}

function compareListings(left, right) {
  const leftMap = new Map(left.files.map((item) => [item.path, item]));
  const rightMap = new Map(right.files.map((item) => [item.path, item]));
  const missingInRight = [];
  const extraInRight = [];
  const changed = [];
  for (const [rel, item] of leftMap) {
    if (!rightMap.has(rel)) {
      missingInRight.push(item);
      continue;
    }
    const other = rightMap.get(rel);
    if (item.size !== other.size || item.sha256 !== other.sha256) {
      changed.push({ path: rel, left: item, right: other });
    }
  }
  for (const [rel, item] of rightMap) {
    if (!leftMap.has(rel)) extraInRight.push(item);
  }
  return {
    ok: missingInRight.length === 0 && extraInRight.length === 0 && changed.length === 0,
    leftCount: left.files.length,
    rightCount: right.files.length,
    missingInRight,
    extraInRight,
    changed
  };
}

function compareAgainstFingerprint(listing, fingerprint) {
  const recordMap = new Map((fingerprint && Array.isArray(fingerprint.files) ? fingerprint.files : [])
    .map((item) => [String(item.path).replace(/\\/g, '/'), item]));
  const listingMap = new Map(listing.files.map((item) => [item.path, item]));
  const missingInBackup = [];
  const extraInBackup = [];
  const changed = [];
  for (const [rel, record] of recordMap) {
    if (!listingMap.has(rel)) {
      missingInBackup.push(record);
      continue;
    }
    const item = listingMap.get(rel);
    if (Number(record.size) !== item.size || String(record.sha256 || '').toLowerCase() !== item.sha256.toLowerCase()) {
      changed.push({ path: rel, expected: record, actual: item });
    }
  }
  for (const [rel, item] of listingMap) {
    if (!recordMap.has(rel)) extraInBackup.push(item);
  }
  return {
    ok: recordMap.size > 0 && missingInBackup.length === 0 && extraInBackup.length === 0 && changed.length === 0,
    expectedCount: recordMap.size,
    actualCount: listing.files.length,
    missingInBackup,
    extraInBackup,
    changed
  };
}

function verifyBackup(options) {
  const o = options || {};
  if (!o.backupDir) throw new Error('verifyBackup 缺少 backupDir');
  if (!o.projectDir) throw new Error('verifyBackup 缺少 projectDir');
  const backupListing = listTree(o.backupDir, { designOnly: true });
  const projectListing = listTree(o.projectDir, { designOnly: true });
  const result = {
    backupDir: path.resolve(o.backupDir),
    projectDir: path.resolve(o.projectDir),
    projectEntryPresent: false,
    backupReadable: backupListing.ok,
    projectReadable: projectListing.ok,
    symlinks: backupListing.symlinks || [],
    designFileCount: backupListing.files ? backupListing.files.length : 0,
    backupVsProject: null,
    backupVsFingerprint: null,
    ok: false,
    failureReasons: []
  };
  if (!backupListing.ok) result.failureReasons.push('backup-unreadable');
  if (!projectListing.ok) result.failureReasons.push('project-unreadable');
  if (result.symlinks.length) result.failureReasons.push('backup-contains-symlink');
  const entries = (backupListing.files || []).filter((item) => /\.eprj3$/i.test(item.path));
  result.projectEntryPresent = entries.length === 1;
  if (!result.projectEntryPresent) result.failureReasons.push('backup-entry-missing-or-multiple');
  if (backupListing.ok && projectListing.ok) {
    result.backupVsProject = compareListings(backupListing, projectListing);
    if (!result.backupVsProject.ok) result.failureReasons.push('backup-project-mismatch');
  }
  if (o.fingerprint && Array.isArray(o.fingerprint.files)) {
    result.backupVsFingerprint = compareAgainstFingerprint(backupListing, o.fingerprint);
    if (!result.backupVsFingerprint.ok) result.failureReasons.push('backup-fingerprint-mismatch');
  }
  if (o.fingerprintFile) {
    result.fingerprintFile = path.resolve(o.fingerprintFile);
    if (!result.backupVsFingerprint) {
      result.failureReasons.push('fingerprint-file-unloaded');
    }
  }
  if (o.expectProjectName && path.basename(path.resolve(o.projectDir)) !== o.expectProjectName) {
    result.failureReasons.push('project-dir-name-mismatch');
  }
  result.ok = result.failureReasons.length === 0
    && Boolean(result.backupVsProject && result.backupVsProject.ok)
    && (!result.backupVsFingerprint || result.backupVsFingerprint.ok);
  return result;
}

function verifyRollback(options) {
  const o = options || {};
  if (!o.backupDir) throw new Error('verifyRollback 缺少 backupDir');
  if (!o.restoredDir) throw new Error('verifyRollback 缺少 restoredDir');
  const backupListing = listTree(o.backupDir, {});
  const restoredListing = listTree(o.restoredDir, {});
  const result = {
    backupDir: path.resolve(o.backupDir),
    restoredDir: path.resolve(o.restoredDir),
    backupReadable: backupListing.ok,
    restoredReadable: restoredListing.ok,
    compare: null,
    ok: false,
    failureReasons: []
  };
  if (!backupListing.ok) result.failureReasons.push('backup-unreadable');
  if (!restoredListing.ok) result.failureReasons.push('restored-unreadable');
  if (backupListing.ok && restoredListing.ok) {
    result.compare = compareListings(backupListing, restoredListing);
    if (!result.compare.ok) result.failureReasons.push('rollback-mismatch');
  }
  result.ok = result.failureReasons.length === 0;
  return result;
}

function fingerprintDirectory(root) {
  const listing = listTree(root, { designOnly: true });
  if (!listing.ok) throw new Error(listing.error);
  return {
    capturedAt: jlc.localIso(),
    root: listing.root,
    files: listing.files
  };
}

function main() {
  const parsed = jlc.parseArgs(process.argv.slice(2));
  const command = parsed.args && parsed.args[0];
  const flags = parsed.flags || {};
  try {
    let result;
    if (command === 'verify-backup') {
      const backupDir = flags.backup || (parsed.args && parsed.args[1]);
      const projectDir = flags.project || (parsed.args && parsed.args[2]);
      let fingerprint = null;
      if (flags.fingerprint) {
        const file = path.resolve(String(flags.fingerprint));
        fingerprint = jlc.readJson(file);
      }
      result = verifyBackup({
        backupDir,
        projectDir,
        fingerprint,
        fingerprintFile: flags.fingerprint || null,
        expectProjectName: flags['expect-name'] || null
      });
    } else if (command === 'verify-rollback') {
      const backupDir = flags.backup || (parsed.args && parsed.args[1]);
      const restoredDir = flags.restored || (parsed.args && parsed.args[2]);
      result = verifyRollback({ backupDir, restoredDir });
    } else if (command === 'fingerprint') {
      const dir = flags.dir || (parsed.args && parsed.args[1]);
      result = { ok: true, fingerprint: fingerprintDirectory(dir) };
    } else {
      throw new Error('用法: node scripts/project-integrity.js verify-backup --backup <dir> --project <dir> [--fingerprint <before-fingerprint.json>] [--out <json>] | verify-rollback --backup <dir> --restored <dir> [--out <json>] | fingerprint --dir <dir>');
    }
    if (flags.out) jlc.writeJson(String(flags.out), result);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.ok !== true) process.exitCode = 1;
  } catch (error) {
    jlc.exitWithError('工程完整性校验失败', error);
  }
}

if (require.main === module) main();

module.exports = {
  listTree,
  compareListings,
  compareAgainstFingerprint,
  verifyBackup,
  verifyRollback,
  fingerprintDirectory
};
