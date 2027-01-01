'use strict';

const { spawnSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MIN_CLI_VERSION = '4.1.83';
const DESIGN_EXTENSIONS = new Set([
  '.eprj3',
  '.esch2',
  '.epcb2',
  '.ecfg',
  '.evar',
  '.epan2'
]);

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function scratchDir() {
  const dir = path.join(os.tmpdir(), 'jlc-eda-live', 'scratch');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safePathSegment(value, fallback) {
  const raw = String(value === undefined || value === null ? '' : value).trim() || fallback || 'project';
  let cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 80);
  if (!cleaned) cleaned = fallback || 'project';
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
  let renamed = false;
  if (reserved.test(cleaned)) {
    cleaned = `_${cleaned}`;
    renamed = true;
  }
  if (cleaned !== raw || renamed) {
    const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
    cleaned = `${cleaned}-${hash}`;
  }
  return cleaned;
}

function runDir(projectName, mode) {
  const projectSegment = safePathSegment(projectName, 'project');
  const modeSegment = String(mode || 'run').replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '') || 'run';
  const dir = path.join(
    os.tmpdir(),
    'jlc-eda-live',
    'runs',
    projectSegment,
    modeSegment
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function stamp(date) {
  const d = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function localIso(date) {
  const d = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

function uniquePath(base) {
  if (!fs.existsSync(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`无法生成唯一路径: ${base}`);
}

function candidateCli(explicit) {
  const list = [];
  if (explicit) list.push(explicit);
  for (const key of ['JLC_EDA_CLI', 'LCEDA_PRO_CLI', 'EASYEDA_PRO_CLI']) {
    if (process.env[key]) list.push(process.env[key]);
  }
  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')
    ].filter(Boolean);
    for (const root of roots) {
      list.push(path.join(root, 'lceda-pro', 'lceda-pro.exe'));
      list.push(path.join(root, 'EasyEDA Pro', 'easyeda-pro.exe'));
      list.push(path.join(root, 'easyeda-pro', 'easyeda-pro.exe'));
    }
  } else if (process.platform === 'darwin') {
    // 非 Windows 平台常见安装位置；缺失时继续走 PATH 探测或 --cli/JLC_EDA_CLI 显式指定。
    list.push('/Applications/lceda-pro.app/Contents/MacOS/lceda-pro');
    list.push('/Applications/EasyEDA Pro.app/Contents/MacOS/easyeda-pro');
  } else {
    list.push('/opt/lceda-pro/lceda-pro');
    list.push('/opt/EasyEDA Pro/easyeda-pro');
  }
  for (const name of ['lceda-pro', 'easyeda-pro', 'easyeda', 'lceda']) {
    list.push(name);
  }
  return [...new Set(list)];
}

function probeExecutable(bin) {
  const res = spawnSync(bin, ['--help'], {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true
  });
  if (res.error || res.status !== 0) return false;
  return /JLCEDA Pro|EasyEDA Pro/i.test(String(res.stdout || ''));
}

function findCli(explicit) {
  for (const bin of candidateCli(explicit)) {
    if (path.isAbsolute(bin)) {
      if (fs.existsSync(bin)) return path.resolve(bin);
      continue;
    }
    if (probeExecutable(bin)) return bin;
  }
  return null;
}

function parseJsonEnvelope(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    // CLI 偶尔会先输出空行或普通日志。
  }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch (e) {
      // 继续扫描。
    }
  }
  for (const marker of ['{"ok":', '{\n  "ok":']) {
    const index = raw.lastIndexOf(marker);
    if (index < 0) continue;
    try {
      return JSON.parse(raw.slice(index));
    } catch (e) {
      // 继续尝试其他包络。
    }
  }
  return null;
}

function run(bin, args, opts) {
  const o = opts || {};
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: o.timeout || 120000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    cwd: scratchDir()
  });
  if (res.error) {
    return {
      ok: false,
      error: {
        code: res.error.code || 'SPAWN_FAILED',
        message: String(res.error.message || res.error)
      },
      stderr: String(res.stderr || '').slice(0, 2000)
    };
  }
  const parsed = parseJsonEnvelope(res.stdout);
  if (!parsed) {
    return {
      ok: false,
      error: {
        code: 'UNPARSEABLE_OUTPUT',
        message: '嘉立创 CLI 未返回可解析的 JSON 包络',
        stdout: String(res.stdout || '').slice(0, 1000),
        stderr: String(res.stderr || '').slice(0, 1000),
        status: res.status
      }
    };
  }
  return parsed;
}

function compareVersion(a, b) {
  const aa = String(a || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  const bb = String(b || '').split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(aa.length, bb.length); i += 1) {
    const x = aa[i] || 0;
    const y = bb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function readVersion(bin) {
  const res = spawnSync(bin, ['--help'], {
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    cwd: scratchDir()
  });
  if (res.error) {
    return { ok: false, error: String(res.error.message || res.error) };
  }
  const match = String(res.stdout || '').match(/^(?:JLCEDA|EasyEDA) Pro\s+([^\s]+)/im);
  if (!match) {
    return { ok: false, error: '帮助输出中未找到嘉立创 EDA 版本号' };
  }
  return {
    ok: true,
    full: match[1],
    version: match[1].split(/[.+-]/).slice(0, 3).join('.')
  };
}

function doctor(bin, timeout) {
  return run(bin, ['doctor'], { timeout: timeout || 20000 });
}

function ensureServer(bin, opts) {
  const o = opts || {};
  const before = doctor(bin, 20000);
  if (before.ok && before.value && before.value.connected) {
    return { connected: true, started: false, doctor: before.value };
  }
  try {
    const child = spawn(bin, ['--owner'], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
      cwd: scratchDir()
    });
    child.unref();
  } catch (e) {
    return {
      connected: false,
      started: false,
      error: String(e && e.message || e)
    };
  }
  const deadline = Date.now() + Number(o.timeout || 90000);
  while (Date.now() < deadline) {
    sleep(1000);
    const current = doctor(bin, 10000);
    if (current.ok && current.value && current.value.connected) {
      return { connected: true, started: true, doctor: current.value };
    }
  }
  return {
    connected: false,
    started: true,
    error: '等待嘉立创 CLI 本地桥接连接超时'
  };
}

function requireCli(opts) {
  const o = opts || {};
  const bin = findCli(o.cli);
  if (!bin) {
    const err = new Error(
      '未找到嘉立创 EDA CLI。请安装嘉立创 EDA 专业版，或设置 LCEDA_PRO_CLI 为 lceda-pro 可执行文件路径。'
    );
    err.code = 'CLI_NOT_FOUND';
    throw err;
  }
  const versionInfo = readVersion(bin);
  if (!versionInfo.ok) {
    const err = new Error(`无法读取嘉立创 EDA 版本: ${versionInfo.error}`);
    err.code = 'CLI_VERSION_UNKNOWN';
    throw err;
  }
  if (compareVersion(versionInfo.version, MIN_CLI_VERSION) < 0) {
    const err = new Error(
      `当前嘉立创 EDA 版本 ${versionInfo.version} 过低，源数据实时修改至少需要 ${MIN_CLI_VERSION}。`
    );
    err.code = 'CLI_VERSION_TOO_OLD';
    throw err;
  }
  return {
    bin,
    version: versionInfo.version,
    fullVersion: versionInfo.full
  };
}

function projectPaths(input) {
  if (!input) throw new Error('缺少工程路径参数');
  const abs = path.resolve(String(input));
  if (!fs.existsSync(abs)) throw new Error(`工程路径不存在: ${abs}`);
  const stat = fs.statSync(abs);
  let projectRoot = abs;
  let projectIndex = null;
  if (stat.isDirectory()) {
    const indexes = fs.readdirSync(abs)
      .filter((name) => /\.eprj3$/i.test(name))
      .map((name) => path.join(abs, name));
    if (indexes.length === 0) {
      throw new Error(`目录内未找到 .eprj3 工程入口: ${abs}`);
    }
    if (indexes.length > 1) {
      throw new Error(`目录内存在多个 .eprj3 入口，请直接指定目标文件: ${indexes.join(', ')}`);
    }
    projectIndex = indexes[0];
  } else {
    if (!/\.eprj3$/i.test(abs)) {
      throw new Error(`目标文件不是 .eprj3 工程入口: ${abs}`);
    }
    projectIndex = abs;
    projectRoot = path.dirname(abs);
  }
  const name = path.basename(projectIndex, path.extname(projectIndex));
  return { projectRoot, projectIndex, name };
}

function normalizePathForCompare(value) {
  if (!value) return '';
  let p = String(value).replace(/^file:\/\/\/?/i, '');
  p = p.replace(/\\/g, '/');
  try {
    p = path.resolve(p).replace(/\\/g, '/');
  } catch (e) {
    // 保留原值进行大小写归一。
  }
  p = p.replace(/\/+$/, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function listSessions(bin) {
  const res = run(bin, ['session', 'list'], { timeout: 30000 });
  if (!res.ok) return { ok: false, sessions: [], error: res.error || res };
  const value = res.value;
  const sessions = Array.isArray(value)
    ? value
    : Array.isArray(value && value.sessions)
      ? value.sessions
      : [];
  return { ok: true, sessions, raw: value };
}

function sessionProjectPath(session) {
  if (!session || typeof session !== 'object') return '';
  return session.projectPath
    || session.project
    || session.path
    || session.projectFile
    || session.projectFileUri
    || session.workspacePath
    || '';
}

function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return null;
  return session.sessionId || session.id || session.uuid || null;
}

function findMatchingSession(sessions, projectInfo) {
  const index = normalizePathForCompare(projectInfo.projectIndex);
  const root = normalizePathForCompare(projectInfo.projectRoot);
  return (sessions || []).find((session) => {
    const status = String(session && session.status || '').toLowerCase();
    if (status === 'closed' || status === 'dead' || status === 'stopped' || status === 'exited') {
      return false;
    }
    const p = normalizePathForCompare(sessionProjectPath(session));
    return p === index || p === root;
  }) || null;
}

function openProject(bin, projectInfo, opts) {
  const o = opts || {};
  const server = ensureServer(bin, { timeout: o.serverTimeout || 90000 });
  if (!server.connected) {
    const err = new Error(server.error || '嘉立创 CLI 本地桥接未连接');
    err.code = 'BRIDGE_UNAVAILABLE';
    throw err;
  }
  const args = ['open', '--path', projectInfo.projectIndex, '--headless', 'true'];
  let res = run(bin, args, { timeout: o.timeout || 120000 });
  for (let i = 0; i < 2 && (!res.ok || !res.value || !(res.value.sessionId || res.value.id)); i += 1) {
    sleep(1500);
    res = run(bin, args, { timeout: o.timeout || 120000 });
  }
  const sessionId = res.ok && res.value && (res.value.sessionId || res.value.id);
  if (!sessionId) {
    const err = new Error(`打开工程失败: ${JSON.stringify(res.error || res).slice(0, 1000)}`);
    err.code = 'OPEN_FAILED';
    throw err;
  }
  sleep(1200);
  return String(sessionId);
}

function closeSession(bin, sessionId) {
  if (!sessionId) return { ok: true, skipped: true };
  return run(
    bin,
    ['session', 'close', '--session', String(sessionId), '--destroy', 'true'],
    { timeout: 30000 }
  );
}

function withProjectSession(info, projectInfo, fn, opts) {
  const o = opts || {};
  const server = ensureServer(info.bin, { timeout: o.serverTimeout || 90000 });
  if (!server.connected) {
    const err = new Error(server.error || '嘉立创 CLI 本地桥接未连接');
    err.code = 'BRIDGE_UNAVAILABLE';
    throw err;
  }
  const listed = o.forceNew ? { ok: true, sessions: [] } : listSessions(info.bin);
  const matched = listed.ok ? findMatchingSession(listed.sessions, projectInfo) : null;
  let sessionId;
  let owned = false;
  let reused = false;

  if (matched && sessionIdOf(matched)) {
    sessionId = String(sessionIdOf(matched));
    reused = true;
  } else {
    sessionId = openProject(info.bin, projectInfo, o);
    owned = true;
  }

  const context = {
    sessionId,
    owned,
    reused,
    origin: matched && matched.origin ? String(matched.origin) : owned ? 'cli' : 'unknown',
    closed: false,
    closeResult: null
  };
  try {
    return fn(context);
  } finally {
    // 用户会话和其他工具创建的会话都不关闭。
    if (owned) {
      context.closeResult = closeSession(info.bin, sessionId);
      context.closed = context.closeResult && context.closeResult.ok === true;
    } else {
      context.closeResult = { ok: true, skipped: true, reason: '复用既有会话，未由本 Skill 关闭' };
      context.closed = false;
    }
  }
}

function invoke(info, sessionId, code, opts) {
  const o = opts || {};
  const file = path.join(
    scratchDir(),
    `invoke-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.js`
  );
  let source = `'use strict';\n${code}\n`;
  let argsJson = null;
  if (o.args !== undefined) {
    argsJson = JSON.stringify(o.args);
    if (argsJson.length > 14000) {
      // Windows 命令行参数长度有限；改用独立局部变量，避免与 CLI 注入的 __CLI__ 冲突。
      const inlineArgs = '__JLC_INLINE_ARGS__';
      source = `'use strict';\nconst ${inlineArgs} = ${argsJson};\n${
        code.replace(/__CLI__\.args/g, inlineArgs)
      }\n`;
      argsJson = null;
    }
  }
  fs.writeFileSync(file, source, 'utf8');
  const args = [
    'invoke',
    '--session',
    String(sessionId),
    '--code-file',
    file,
    '--timeout',
    String(o.timeout || 180000)
  ];
  if (argsJson !== null) args.push('--args', argsJson);
  let res;
  try {
    res = run(info.bin, args, { timeout: Number(o.timeout || 180000) + 30000 });
  } finally {
    try {
      fs.unlinkSync(file);
    } catch (e) {
      // 临时文件清理失败不影响业务结果。
    }
  }
  if (!res.ok) {
    const err = new Error(`CLI invoke 失败: ${JSON.stringify(res.error || res).slice(0, 1200)}`);
    err.code = 'INVOKE_FAILED';
    err.details = res;
    throw err;
  }
  return res.value;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyTree(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
      const stat = fs.statSync(from);
      fs.utimesSync(to, stat.atime, stat.mtime);
    }
  }
}

function createBackup(projectInfo) {
  const backupRoot = path.join(
    path.dirname(projectInfo.projectRoot),
    '.jlc-eda-live-backups'
  );
  fs.mkdirSync(backupRoot, { recursive: true });
  const target = uniquePath(path.join(backupRoot, `${projectInfo.name}-${stamp()}`));
  copyTree(projectInfo.projectRoot, target);
  const expected = path.join(target, path.basename(projectInfo.projectIndex));
  if (!fs.existsSync(expected)) {
    throw new Error(`备份校验失败，未找到工程入口: ${expected}`);
  }
  return {
    path: target,
    createdAt: localIso(),
    fileCount: walkFiles(target).length
  };
}

function walkFiles(root) {
  const out = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  };
  visit(root);
  return out;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function fingerprint(projectInfo) {
  const files = walkFiles(projectInfo.projectRoot)
    .filter((file) => DESIGN_EXTENSIONS.has(path.extname(file).toLowerCase()))
    .map((file) => {
      const stat = fs.statSync(file);
      return {
        path: path.relative(projectInfo.projectRoot, file).replace(/\\/g, '/'),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mtime: localIso(stat.mtime),
        sha256: sha256File(file)
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    capturedAt: localIso(),
    root: projectInfo.projectRoot,
    files
  };
}

function diffFingerprints(before, after) {
  const b = new Map((before && before.files || []).map((f) => [f.path, f]));
  const a = new Map((after && after.files || []).map((f) => [f.path, f]));
  const changed = [];
  const added = [];
  const removed = [];
  for (const [key, file] of a) {
    if (!b.has(key)) {
      added.push(file);
    } else {
      const prev = b.get(key);
      if (prev.sha256 !== file.sha256 || prev.size !== file.size) {
        changed.push({
          path: key,
          before: prev,
          after: file
        });
      }
    }
  }
  for (const [key, file] of b) {
    if (!a.has(key)) removed.push(file);
  }
  return {
    changed,
    added,
    removed,
    anyChange: changed.length + added.length + removed.length > 0
  };
}

function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function writeTextAtomic(file, value) {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  );
  let fd = null;
  try {
    fd = fs.openSync(temp, 'w');
    fs.writeFileSync(fd, value, 'utf8');
    try { fs.fsyncSync(fd); } catch (error) { /* 某些文件系统不支持 fsync */ }
    fs.closeSync(fd);
    fd = null;
    try {
      fs.renameSync(temp, target);
    } catch (error) {
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      fs.renameSync(temp, target);
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (error) { /* ignore */ }
    }
    if (fs.existsSync(temp)) {
      try { fs.rmSync(temp, { force: true }); } catch (error) { /* ignore */ }
    }
  }
  return target;
}

function writeJson(file, value) {
  return writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeText(file, value) {
  return writeTextAtomic(file, value);
}

function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < (argv || []).length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args.push(token);
      continue;
    }
    const rawFlag = token.slice(2);
    const equals = rawFlag.indexOf('=');
    if (equals !== -1) {
      flags[rawFlag.slice(0, equals)] = rawFlag.slice(equals + 1);
      continue;
    }
    const key = rawFlag;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { args, flags };
}

function boolFlag(value) {
  return value === true || value === 'true' || value === '1' || value === 'yes';
}

function errorText(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return String(error.message || JSON.stringify(error));
}

function exitWithError(prefix, error) {
  process.stderr.write(`[jlc-eda-live] ${prefix}: ${errorText(error)}\n`);
  process.exitCode = 1;
}

module.exports = {
  MIN_CLI_VERSION,
  DESIGN_EXTENSIONS,
  sleep,
  scratchDir,
  safePathSegment,
  runDir,
  writeTextAtomic,
  stamp,
  localIso,
  uniquePath,
  findCli,
  parseJsonEnvelope,
  run,
  compareVersion,
  readVersion,
  doctor,
  ensureServer,
  requireCli,
  projectPaths,
  normalizePathForCompare,
  listSessions,
  sessionProjectPath,
  sessionIdOf,
  findMatchingSession,
  openProject,
  closeSession,
  withProjectSession,
  invoke,
  copyTree,
  createBackup,
  walkFiles,
  fingerprint,
  diffFingerprints,
  readJson,
  writeJson,
  writeText,
  parseArgs,
  boolFlag,
  errorText,
  exitWithError
};
