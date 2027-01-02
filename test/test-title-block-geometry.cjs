'use strict';

// 标题栏几何受控解析、显式 BBox、校准启用、丝印/DRC 口径与旧框来源闭环回归测试。
// 运行：node test/test-title-block-geometry.cjs
// 不依赖嘉立创 EDA CLI；全部使用真实 .esch2 样本与派生夹具、隔离演练产物 JSON。

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tb = require('../scripts/title-block-geometry.js');
const integrity = require('../scripts/project-integrity.js');
const provenance = require('../scripts/old-frame-provenance.js');
const builder = require('./fixtures/esch2-builder.cjs');

// 本机历史 E2E 大快照产物根目录；可用 JLC_E2E_ROOT 重定向到脱敏后的本地夹具目录。
const E2E_ROOT = process.env.JLC_E2E_ROOT
  ? path.resolve(process.env.JLC_E2E_ROOT)
  : 'D:\\编程\\tmp\\e2e';
const RESULTS_ROOT = path.join(E2E_ROOT, 'drill-20261229');
const AFTER_AUDIT = path.join(RESULTS_ROOT, 'out-modify', 'after-audit.json');

// 依赖本机历史 E2E 大快照产物的回放用例：GitHub Actions（CI=true）或全新克隆缺少这些绝对路径产物时
// 以 TestSkip 标记为 SKIP（单独计数、不计入 PASS），保证 `npm test` 在干净环境全绿且覆盖度可度量。
// 本机完整校验时这些产物存在，用例照常执行；设 JLC_TEST_ARTIFACTS=1 可强制启用（缺产物则失败）。
class TestSkip extends Error {}
function localArtifactAvailable(file) {
  if (process.env.JLC_TEST_ARTIFACTS === '1' || process.env.JLC_TEST_ARTIFACTS === 'true') return true;
  if (process.env.CI === 'true') throw new TestSkip('CI 环境跳过本机产物依赖用例');
  try { if (fs.existsSync(file)) return true; } catch {}
  throw new TestSkip('本机证据产物缺失');
}

let passed = 0;
let skipped = 0;
let failed = 0;
const failures = [];
const pendingTests = [];

function recordTestFailure(name, error) {
  if (error instanceof TestSkip) {
    skipped += 1;
    process.stdout.write(`SKIP ${name} (${error.message})\n`);
    return;
  }
  failed += 1;
  failures.push({ name, message: String(error && error.message || error) });
  process.stdout.write(`FAIL ${name}: ${error && error.message || error}\n`);
}

function test(name, fn) {
  let result;
  try {
    result = fn();
  } catch (error) {
    recordTestFailure(name, error);
    return;
  }
  // 2027-01-02：故障注入行为用例可为 async（返回 Promise），统一收集后在汇总前结算。
  if (result && typeof result.then === 'function') {
    pendingTests.push(result.then(
      () => {
        passed += 1;
        process.stdout.write(`PASS ${name}\n`);
      },
      (error) => recordTestFailure(name, error)
    ));
    return;
  }
  passed += 1;
  process.stdout.write(`PASS ${name}\n`);
}

function makeProject(projectRoot, pageText) {
  const schDir = path.join(projectRoot, 'sch', 'Schematic1');
  fs.mkdirSync(schDir, { recursive: true });
  fs.writeFileSync(path.join(schDir, 'P1.esch2'), pageText);
}

function drillPage(overrides) {
  return Object.assign({
    name: 'P1',
    uuid: '34aaa26477482f04',
    schematicName: 'Schematic1',
    parentSchematicUuid: '491625c02122c151',
    showTitleBlock: true,
    geometry: { minX: 0, minY: 0, maxX: 1170, maxY: 825, width: 1170, height: 825 }
  }, overrides || {});
}

function sha256Text(text) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// 基于当前隔离项目 P1.esch2 实际源哈希构造的合法显式记录。
function validExplicitRecord(sourceSha256, extra) {
  return Object.assign({
    schema: tb.EXPLICIT_TITLE_BLOCK_SCHEMA,
    unit: 'mm',
    projectId: '4dfc9dac871b4b4f7c76d47ae4060866aea96a1c848eb93e19d745bc5c5c7f72',
    projectName: '555锂电呼吸灯',
    schematicName: 'Schematic1',
    pageName: 'P1',
    pageKey: '34aaa26477482f04',
    sourceFile: 'sch/Schematic1/P1.esch2',
    sourceSha256,
    pageBounds: { minX: 0, minY: 0, maxX: 1170, maxY: 825 },
    titleBlockBox: { minX: 460, minY: 13, maxX: 1160, maxY: 193 },
    method: 'rendered-title-block-outline',
    coordinateBasis: '人工按真实渲染量测确认的标题栏外框',
    confirmedBy: 'fixture-approver',
    confirmedAt: '2026-12-29T15:00:00+08:00',
    reason: '隔离副本演练夹具',
    evidenceFile: 'evidence.md'
  }, extra || {});
}

function writeEvidence(dir, content) {
  fs.writeFileSync(path.join(dir, 'evidence.md'), content || '# 证据\n');
}

// ---------- 1. 解析器结构异常 ----------

test('解析器：真实样本解析成功且首个记录为 DOCHEAD', () => {
  const parsed = tb.parseEsch2RecordStream(builder.loadRealSample());
  assert.strictEqual(parsed.ok, true);
  assert.ok(parsed.recordCount > 1000);
  assert.strictEqual(parsed.records[0].header.type, 'DOCHEAD');
});

test('解析器：截断文件 -> blocked 级失败（truncated-json/truncated-record）', () => {
  const text = builder.loadRealSample();
  const parsed = tb.parseEsch2RecordStream(text.slice(0, Math.floor(text.length / 2)));
  assert.strictEqual(parsed.ok, false);
  assert.ok(parsed.failureReasons.some((f) => /truncated/.test(f.code)), JSON.stringify(parsed.failureReasons[0]));
});

test('解析器：坏 JSON -> blocked', () => {
  const parsed = tb.parseEsch2RecordStream('{"type":"DOCHEAD"}||{"a":}\n');
  assert.strictEqual(parsed.ok, false);
  assert.ok(parsed.failureReasons.some((f) => /json-syntax|unexpected-token|truncated/.test(f.code)));
});

test('解析器：空流 -> empty-stream 失败', () => {
  const parsed = tb.parseEsch2RecordStream('');
  assert.strictEqual(parsed.ok, false);
  assert.ok(parsed.failureReasons.some((f) => f.code === 'empty-stream'));
});

test('解析器：重复记录 ID -> duplicate-record-id 失败', () => {
  const dupId = '{"type":"DOCHEAD"}||{"docType":"SCH_PAGE"}|\n{"type":"META","id":"m1"}||{"title":"P1"}|\n{"type":"META","id":"m1"}||{"title":"P2"}|\n';
  const parsed = tb.parseEsch2RecordStream(dupId);
  assert.strictEqual(parsed.ok, false);
  assert.ok(parsed.failureReasons.some((f) => f.code === 'duplicate-record-id'), JSON.stringify(parsed.failureReasons));
});

test('解析器：文档内无记录 -> 结构失败（empty-document）', () => {
  const text = '{"type":"DOCHEAD"}||{"docType":"SCH_PAGE"}\n{"type":"DOCHEAD"}||{"docType":"FOOTPRINT"}\n';
  const parsed = tb.parseEsch2RecordStream(text);
  assert.strictEqual(parsed.ok, false);
  assert.ok((parsed.failureReasons || []).length > 0);
});

// ---------- 2. 真实样本 + 旋转/镜像/缩放放置变体 ----------

function classifyWithTempProject(pageText, overrides, ctxOverrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, pageText);
  const page = drillPage(overrides);
  const ctx = Object.assign({ projectRoot: dir, calibration: null }, ctxOverrides || {});
  const result = tb.classifyPageTitleBlock(page, ctx);
  return { result, dir, page };
}

test('真实样本：默认 manual，未校准候选展示歧义（2 候选落入页面但可靠=false）', () => {
  const { result, dir } = classifyWithTempProject(builder.loadRealSample());
  assert.strictEqual(result.status, 'manual');
  assert.strictEqual(result.reliable, false);
  assert.strictEqual(result.source, 'unresolved');
  assert.ok((result.failureReasons || []).includes('template-uncalibrated'));
  assert.ok(Array.isArray(result.candidateTitleBlockBoxes));
  const inside = result.candidateTitleBlockBoxes.filter((c) => c.insidePage);
  assert.ok(inside.length >= 2, `期望 >=2 个页面内候选，实际 ${inside.length}`);
  // 候选歧义保留：不择优升级（4 个约定候选，其中 >=2 个落入页面）。
  assert.strictEqual(result.candidateTitleBlockBoxes.length, 4, '未校准时必须保留全部 4 个约定候选');
  assert.strictEqual(result.titleBlockBox, null, '未校准时不得输出确定 titleBlockBox');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('真实样本：页面源哈希与模板/组件定位完整记录在证据链', () => {
  const { result, dir } = classifyWithTempProject(builder.loadRealSample());
  assert.ok(result.pageIdentity && result.pageIdentity.sourceSha256, '缺少源 SHA-256');
  assert.ok(/^[0-9a-f]{64}$/.test(result.pageIdentity.sourceSha256));
  assert.strictEqual(result.pageIdentity.sourceFile, 'sch/Schematic1/P1.esch2');
  assert.ok(result.template && result.template.documentUuid, '缺少模板文档 UUID');
  assert.ok(result.placement && result.placement.componentUuid, '缺少放置组件 UUID');
  assert.ok(result.evidenceDigest, '缺少 evidenceDigest');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旋转 90° 放置变体：解析成功且保持 manual（不择优旋转方向）', () => {
  const rotated = builder.variantByPlacement(builder.loadRealSample(), (body) => { body.rotation = 90; });
  const parsed = tb.parseEsch2RecordStream(rotated);
  assert.strictEqual(parsed.ok, true);
  const { result, dir } = classifyWithTempProject(rotated);
  assert.strictEqual(result.status, 'manual');
  assert.strictEqual(result.reliable, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('镜像放置变体：解析成功且保持 manual（镜像轴未登记）', () => {
  const mirrored = builder.variantByPlacement(builder.loadRealSample(), (body) => { body.isMirror = true; });
  const parsed = tb.parseEsch2RecordStream(mirrored);
  assert.strictEqual(parsed.ok, true);
  const { result, dir } = classifyWithTempProject(mirrored);
  assert.strictEqual(result.status, 'manual');
  assert.strictEqual(result.reliable, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('放置缩放到页面外的变体：推导候选越界（outside-page 语义保留为候选而非 ready）', () => {
  // 平移放置到页面右下角外，候选 BBox 应不落入页面。
  const shifted = builder.variantByPlacement(builder.loadRealSample(), (body) => {
    body.x = 1500; body.y = 1000;
  });
  const { result, dir } = classifyWithTempProject(shifted);
  assert.strictEqual(result.status, 'manual');
  assert.strictEqual(result.reliable, false);
  const inside = (result.candidateTitleBlockBoxes || []).filter((c) => c.insidePage);
  assert.strictEqual(inside.length, 0, '放置越界后不应有页面内候选');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 3. 缺模板 / 重复模板 / 重复页面组件 / 多主表 ----------

test('缺模板（无 docType=20 文档）：manual，原因 template-document-missing', () => {
  const noTemplate = builder.variantWithoutTemplateDoc(builder.loadRealSample());
  const { result, dir } = classifyWithTempProject(noTemplate);
  assert.strictEqual(result.status, 'manual');
  assert.ok((result.failureReasons || []).includes('template-document-missing'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('重复模板文档（2 个 docType=20）：manual，原因 template-document-duplicate', () => {
  const dup = builder.variantDuplicateTemplateDoc(builder.loadRealSample());
  const { result, dir } = classifyWithTempProject(dup);
  assert.strictEqual(result.status, 'manual');
  assert.ok((result.failureReasons || []).includes('template-document-duplicate'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('重复页面组件（模板放置 2 个实例）：manual，原因 template-placement-duplicate', () => {
  const dup = builder.variantDuplicatePlacement(builder.loadRealSample());
  const { result, dir } = classifyWithTempProject(dup);
  assert.strictEqual(result.status, 'manual');
  assert.ok((result.failureReasons || []).includes('template-placement-duplicate'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('主 TABLE 非法行列尺寸（负尺寸）：manual，原因 template-table-missing/ambiguous 之一', () => {
  const bad = builder.variantByTable(builder.loadRealSample(), (body) => { body.colSizes = [10, -50]; });
  const parsed = tb.parseEsch2RecordStream(bad);
  assert.strictEqual(parsed.ok, true);
  const { result, dir } = classifyWithTempProject(bad);
  assert.strictEqual(result.status, 'manual');
  assert.ok((result.failureReasons || []).some((c) => /template-table/.test(c)), JSON.stringify(result.failureReasons));
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 4. 页面身份冲突 -> blocked ----------

test('页面 UUID 冲突：blocked', () => {
  const { result, dir } = classifyWithTempProject(builder.loadRealSample(), { uuid: '1111111111111111' });
  assert.strictEqual(result.status, 'blocked');
  assert.ok((result.failureReasons || []).includes('page-uuid-mismatch'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('所属原理图 UUID 冲突：blocked', () => {
  const { result, dir } = classifyWithTempProject(builder.loadRealSample(), { parentSchematicUuid: '2222222222222222' });
  assert.strictEqual(result.status, 'blocked');
  assert.ok((result.failureReasons || []).includes('schematic-uuid-mismatch'));
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 5. 显式 BBox 兜底：合法 ready / 哈希失效 / 越界 / 缺元数据 ----------

test('显式 BBox：合法记录 -> ready（explicit-confirmed）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const sourceSha = sha256Text(builder.loadRealSample());
  writeEvidence(dir);
  const record = validExplicitRecord(sourceSha);
  const page = drillPage();
  const result = tb.classifyPageTitleBlock(page, {
    projectRoot: dir,
    calibration: null,
    explicitRecords: [record],
    explicitFileDir: dir
  });
  assert.strictEqual(result.status, 'ready');
  assert.strictEqual(result.source, 'explicit-page-box');
  assert.strictEqual(result.reliable, true);
  assert.strictEqual(result.confidence, 'explicit-confirmed');
  assert.deepStrictEqual(result.titleBlockBox, { minX: 460, minY: 13, maxX: 1160, maxY: 193, width: 700, height: 180 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('显式 BBox：源哈希不匹配 -> blocked 且不沿用旧 BBox', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  writeEvidence(dir);
  const record = validExplicitRecord('0'.repeat(64));
  const page = drillPage();
  const result = tb.classifyPageTitleBlock(page, {
    projectRoot: dir,
    calibration: null,
    explicitRecords: [record],
    explicitFileDir: dir
  });
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.reliable, false);
  assert.ok((result.failureReasons || []).includes('explicit-source-hash-mismatch'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('显式 BBox：titleBlockBox 越出页面 -> blocked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const sourceSha = sha256Text(builder.loadRealSample());
  writeEvidence(dir);
  const record = validExplicitRecord(sourceSha, { titleBlockBox: { minX: 100, minY: 100, maxX: 2000, maxY: 900 } });
  const result = tb.classifyPageTitleBlock(drillPage(), {
    projectRoot: dir,
    explicitRecords: [record],
    explicitFileDir: dir
  });
  assert.strictEqual(result.status, 'blocked');
  assert.ok((result.failureReasons || []).includes('explicit-box-outside-page'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('显式 BBox：缺确认人/时间/依据元数据 -> blocked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const sourceSha = sha256Text(builder.loadRealSample());
  writeEvidence(dir);
  const record = validExplicitRecord(sourceSha);
  delete record.confirmedBy;
  delete record.confirmedAt;
  const result = tb.classifyPageTitleBlock(drillPage(), {
    projectRoot: dir,
    explicitRecords: [record],
    explicitFileDir: dir
  });
  assert.strictEqual(result.status, 'blocked');
  assert.ok((result.failureReasons || []).includes('explicit-metadata-missing'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('显式 BBox：源文件路径越出工程（..）-> blocked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const sourceSha = sha256Text(builder.loadRealSample());
  writeEvidence(dir);
  const record = validExplicitRecord(sourceSha, { sourceFile: '../evil.esch2' });
  const result = tb.classifyPageTitleBlock(drillPage(), {
    projectRoot: dir,
    explicitRecords: [record],
    explicitFileDir: dir
  });
  assert.strictEqual(result.status, 'blocked');
  assert.ok((result.failureReasons || []).some((c) => /explicit-source/.test(c)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('页面 showTitleBlock=false 且显式记录冲突 -> blocked（not_applicable 不得由冲突产生）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const sourceSha = sha256Text(builder.loadRealSample());
  writeEvidence(dir);
  const record = validExplicitRecord(sourceSha);
  const result = tb.classifyPageTitleBlock(drillPage({ showTitleBlock: false }), {
    projectRoot: dir,
    explicitRecords: [record],
    explicitFileDir: dir
  });
  assert.strictEqual(result.status, 'blocked');
  assert.ok((result.failureReasons || []).includes('explicit-conflicts-show-title-block-false'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('页面 showTitleBlock=false 且无模板 -> not_applicable（唯一合法降级）', () => {
  // 用“无模板”变体 + showTitleBlock=false 构造 not_applicable 场景。
  const noTemplate = builder.variantWithoutTemplateDoc(builder.loadRealSample());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, noTemplate);
  const result = tb.classifyPageTitleBlock(drillPage({ showTitleBlock: false }), { projectRoot: dir });
  assert.strictEqual(result.status, 'not_applicable');
  assert.strictEqual(result.reliable, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 6. 校准启用：显式 enable 且匹配校准规则才 ready ----------

function calibrationRegistry(tableDigest) {
  return {
    schema: tb.TITLE_BLOCK_CALIBRATION_SCHEMA,
    entries: [{
      id: 'fixture-a4-rule',
      templateTitle: 'Drawing-Symbol_A4',
      templateDocUuid: 'cb19255975b8e1e3',
      tableDigest,
      verified: true,
      verifiedBy: 'fixture-approver',
      verifiedAt: '2026-12-29T15:00:00+08:00',
      referenceMethod: 'rendered-title-block-outline',
      referenceEvidence: 'fixture',
      referenceBox: { minX: 460, minY: 13, maxX: 1160, maxY: 193 },
      transform: {
        columnDirection: 'positive-x',
        rowDirection: 'negative-y',
        scale: 1,
        mirrorAxis: 'x',
        pageAxis: 'up',
        templateAxis: 'up'
      }
    }]
  };
}

test('已校准（无模型选定）-> ready（calibrated），不再要求显式启用推导（人工门禁已废除）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const page = drillPage();
  const located = tb.locateTemplateContext(tb.parseEsch2RecordStream(builder.loadRealSample()), page);
  const registry = calibrationRegistry(located.template.table.digest);
  const result = tb.classifyPageTitleBlock(page, { projectRoot: dir, calibration: registry });
  assert.strictEqual(result.status, 'ready');
  assert.strictEqual(result.reliable, true);
  assert.strictEqual(result.confidence, 'calibrated');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('大模型自主选定页面内候选 -> ready（model-selected-candidate/model-decision）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const page = drillPage();
  const result = tb.classifyPageTitleBlock(page, {
    projectRoot: dir,
    calibration: null,
    modelSelectedConvention: 'positive-x/negative-y'
  });
  assert.strictEqual(result.status, 'ready');
  assert.strictEqual(result.reliable, true);
  assert.strictEqual(result.source, 'model-selected-candidate');
  assert.strictEqual(result.confidence, 'model-decision');
  assert.deepStrictEqual(result.titleBlockBox, { minX: 460, minY: 13, maxX: 1160, maxY: 193, width: 700, height: 180 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('大模型选定不存在的约定 -> blocked/manual（model-selection-not-a-candidate）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const page = drillPage();
  const result = tb.classifyPageTitleBlock(page, {
    projectRoot: dir,
    calibration: null,
    modelSelectedConvention: 'diagonal-skew'
  });
  assert.notStrictEqual(result.status, 'ready');
  assert.strictEqual(result.reliable, false);
  assert.ok((result.failureReasons || []).includes('model-selection-not-a-candidate'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('大模型选定越界约定 -> manual（model-selection-outside-page）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const page = drillPage();
  const result = tb.classifyPageTitleBlock(page, {
    projectRoot: dir,
    calibration: null,
    modelSelectedConvention: 'negative-x/positive-y'
  });
  assert.strictEqual(result.status, 'manual');
  assert.strictEqual(result.reliable, false);
  assert.ok((result.failureReasons || []).includes('model-selection-outside-page'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('无模型选定且无校准 -> manual 但输出 >=1 个页面内候选证据（供下一轮模型选定）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const page = drillPage();
  const result = tb.classifyPageTitleBlock(page, { projectRoot: dir, calibration: null });
  assert.strictEqual(result.status, 'manual');
  const inside = result.candidateTitleBlockBoxes.filter((c) => c.insidePage);
  assert.ok(inside.length >= 1);
  assert.ok(inside.every((c) => c.deviation && typeof c.deviation.left === 'number'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('已校准且显式启用推导 -> ready（calibrated）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const page = drillPage();
  const located = tb.locateTemplateContext(tb.parseEsch2RecordStream(builder.loadRealSample()), page);
  const registry = calibrationRegistry(located.template.table.digest);
  const result = tb.classifyPageTitleBlock(page, {
    projectRoot: dir,
    calibration: registry,
    enableTemplateDerivation: true
  });
  assert.strictEqual(result.status, 'ready');
  assert.strictEqual(result.source, 'embedded-template-geometry');
  assert.strictEqual(result.reliable, true);
  assert.strictEqual(result.confidence, 'calibrated');
  assert.deepStrictEqual(result.titleBlockBox, { minX: 460, minY: 13, maxX: 1160, maxY: 193, width: 700, height: 180 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('校准规则未登记（verified!==true）-> 拒绝使用，保持 manual', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-test-'));
  makeProject(dir, builder.loadRealSample());
  const page = drillPage();
  const located = tb.locateTemplateContext(tb.parseEsch2RecordStream(builder.loadRealSample()), page);
  const registry = calibrationRegistry(located.template.table.digest);
  registry.entries[0].verified = false;
  const parsed = tb.readCalibrationRegistry(registry);
  assert.strictEqual(parsed.ok, false, '未验证条目应使注册整体不可用');
  const result = tb.classifyPageTitleBlock(page, {
    projectRoot: dir,
    calibration: parsed,
    enableTemplateDerivation: true
  });
  assert.strictEqual(result.status, 'manual');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 7. 丝印 / DRC 报告口径（基于隔离演练 after-audit） ----------

function silkRule() {
  const audit = JSON.parse(fs.readFileSync(AFTER_AUDIT, 'utf8'));
  const rules = Array.isArray(audit.rules) ? audit.rules : Object.values(audit);
  return rules.find((r) => r.id === 'pcb_silk_no_overlap');
}

function drcRule() {
  const audit = JSON.parse(fs.readFileSync(AFTER_AUDIT, 'utf8'));
  const rules = Array.isArray(audit.rules) ? audit.rules : Object.values(audit);
  return rules.find((r) => r.id === 'pcb_drc');
}

test('丝印口径：26 几何类 + 9 焊盘类 = 35 残余，自动可修复=0，焊盘重叠 1 对独立', () => {
  if (!localArtifactAvailable(AFTER_AUDIT)) return;
  const rule = silkRule();
  assert.ok(rule, '缺少 pcb_silk_no_overlap 规则');
  const data = rule.evidence && rule.evidence[0] && rule.evidence[0].data || {};
  assert.strictEqual(data.silkBuiltinGeometryResidualCount, 26, '几何类残余');
  assert.strictEqual(data.silkBuiltinPadResidualCount, 9, '焊盘类残余');
  assert.strictEqual(data.silkBuiltinViaResidualCount, 0, '过孔类残余');
  assert.strictEqual(data.silkBuiltinResidualCount, 35, '内建残余总数');
  assert.strictEqual(data.silkAutoFixableCount, 0, '自动可修复数必须为 0');
  assert.strictEqual(data.actionableAutoCollisionCount, 0);
  assert.strictEqual(data.padPadRiskCount, 1, '焊盘-焊盘重叠独立诊断项');
  assert.strictEqual(rule.status, 'warning', '丝印遗留保持 warning/manual');
});

test('DRC 口径：官方 DRC 违规 0', () => {
  if (!localArtifactAvailable(AFTER_AUDIT)) return;
  const rule = drcRule();
  assert.ok(rule, '缺少 pcb_drc 规则');
  const data = rule.evidence && rule.evidence[0] && rule.evidence[0].data || {};
  assert.strictEqual(data.officialDrcViolationCount, 0);
  assert.strictEqual(data.totalCount, 0);
});

test('报告口径：精确铜距 6.02 mil 与 DRC=0 文案来自 report.js（无过期硬编码）', () => {
  const reportSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'report.js'), 'utf8');
  assert.ok(reportSrc.includes('6.02 mil'), 'report.js 必须保留精确铜距 6.02 mil 说明');
  assert.ok(/官方 DRC/.test(reportSrc), 'report.js 应区分官方 DRC');
});

// ---------- 7b. 自主化改造：丝印残余/焊盘重叠生成结构化自动修复候选（实时重跑审计） ----------

function liveSilkMetrics() {
  const auditLib = require('../scripts/audit.js');
  const snapshot = JSON.parse(fs.readFileSync(path.join(RESULTS_ROOT, 'out-modify', 'after-snapshot.json'), 'utf8'));
  const out = auditLib.auditSnapshot(snapshot);
  const rules = Array.isArray(out.rules) ? out.rules : Object.values(out);
  const rule = rules.find((r) => r.id === 'pcb_silk_no_overlap');
  return rule.evidence[0].data;
}

test('自主化：内建丝印残余输出结构化自动修复候选（含 pcb.modify_silk/move_component/swap_footprint 动作族）', () => {
  if (!localArtifactAvailable(path.join(RESULTS_ROOT, 'out-modify', 'after-snapshot.json'))) return;
  const data = liveSilkMetrics();
  assert.ok(Array.isArray(data.modelActionCandidates), '缺少 modelActionCandidates');
  assert.strictEqual(data.modelActionCandidateCount, data.modelActionCandidates.length);
  // 26 geometry + 9 pad + 1 padPad = 36 候选。
  assert.strictEqual(data.modelActionCandidateCount, 36);
  const silkResidual = data.modelActionCandidates.filter((c) => c.kind === 'silk-builtin-residual');
  assert.strictEqual(silkResidual.length, 35);
  const padPad = data.modelActionCandidates.filter((c) => c.kind === 'pad-pad-overlap');
  assert.strictEqual(padPad.length, 1);
  // 每个候选至少含一个受控动作族。
  for (const c of data.modelActionCandidates) {
    assert.ok(Array.isArray(c.actionFamilies) && c.actionFamilies.length >= 1, `候选 ${c.kind} 缺动作族`);
    const actions = c.actionFamilies.map((a) => a.action);
    assert.ok(actions.some((a) => ['pcb.move_component', 'pcb.modify_silk', 'pcb.swap_footprint'].includes(a)), `候选动作族非法: ${actions.join(',')}`);
  }
  // 焊盘重叠候选含 move_component。
  assert.ok(padPad[0].actionFamilies.some((a) => a.action === 'pcb.move_component'), '焊盘重叠候选应含 move_component');
});

test('自主化：plan.js 动作白名单含新增受控动作 pcb.move_component/pcb.modify_silk/pcb.swap_footprint', () => {
  const planSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'plan.js'), 'utf8');
  assert.ok(planSrc.includes("'pcb.move_component'"), 'plan.js 缺 pcb.move_component 白名单');
  assert.ok(planSrc.includes("'pcb.modify_silk'"), 'plan.js 缺 pcb.modify_silk 白名单');
  assert.ok(planSrc.includes("'pcb.swap_footprint'"), 'plan.js 缺 pcb.swap_footprint 白名单');
});

// ---------- 8. 旧框来源闭环 / 手工框保护 / 回滚 ----------

function fakeSnapshotPage(rectangles) {
  return {
    name: 'P1',
    uuid: '34aaa26477482f04',
    schematicName: 'Schematic1',
    rectangles
  };
}

function fakeSnapshot(pages) {
  return { schematic: { pages } };
}

test('旧框来源：可信旧技能框匹配成功（trusted-old-skill-frame）', () => {
  // 构造一个历史目录：plan.json 含 sch.add_rectangle + apply-result 回执 primitiveId。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-hist-'));
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({
    meta: { runId: 'hist-1', createdAt: '2026-12-28T22:55:41+08:00' },
    actions: [{
      id: 'A1',
      type: 'sch.add_rectangle',
      params: { schematicName: 'Schematic1', pageName: 'P1', x: 58, y: 439, width: 559, height: 345 },
      placement: { pageUuid: '34aaa26477482f04' }
    }]
  }));
  fs.writeFileSync(path.join(dir, 'apply-result.json'), JSON.stringify({
    actions: [{ id: 'A1', primitiveId: 'oldframe0001' }]
  }));
  const page = fakeSnapshotPage([{
    PrimitiveId: 'oldframe0001',
    TopLeftX: 58, TopLeftY: 439, Width: 559, Height: 345, Rotation: 0,
    Color: 0, FillColor: 0, LineWidth: 1, LineType: 0, FillStyle: 0, CornerRadius: 0
  }]);
  const result = provenance.collectOldFrameProvenance({
    snapshot: fakeSnapshot([page]),
    historyRoots: [dir]
  });
  assert.strictEqual(result.trustedFrameCount, 1);
  assert.strictEqual(result.trustedMatchedCount, 1);
  assert.strictEqual(result.unknownCount, 0);
  assert.strictEqual(result.repairAllowed, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旧框来源：手工框（无可信历史）保持 unknown，禁止删除', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-hist-'));
  const page = fakeSnapshotPage([{
    PrimitiveId: 'handdrawn01',
    TopLeftX: 100, TopLeftY: 100, Width: 200, Height: 100, Rotation: 0
  }]);
  const result = provenance.collectOldFrameProvenance({
    snapshot: fakeSnapshot([page]),
    historyRoots: [dir]
  });
  assert.strictEqual(result.unknownCount, 1);
  assert.strictEqual(result.repairAllowed, false, '存在手工框时 repairAllowed 必须 false');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旧框来源：ID 相同但几何不匹配 -> trusted-id-mismatch，禁止删除', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-hist-'));
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({
    meta: { runId: 'hist-2', createdAt: '2026-12-28T22:55:41+08:00' },
    actions: [{
      id: 'A1',
      type: 'sch.add_rectangle',
      params: { schematicName: 'Schematic1', pageName: 'P1', x: 58, y: 439, width: 559, height: 345 },
      placement: { pageUuid: '34aaa26477482f04' }
    }]
  }));
  fs.writeFileSync(path.join(dir, 'apply-result.json'), JSON.stringify({
    actions: [{ id: 'A1', primitiveId: 'sameid00001' }]
  }));
  const page = fakeSnapshotPage([{
    PrimitiveId: 'sameid00001',
    TopLeftX: 999, TopLeftY: 999, Width: 559, Height: 345, Rotation: 0
  }]);
  const result = provenance.collectOldFrameProvenance({
    snapshot: fakeSnapshot([page]),
    historyRoots: [dir]
  });
  assert.strictEqual(result.trustedIdMismatchCount, 1);
  assert.strictEqual(result.repairAllowed, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('回滚校验：备份与恢复目录逐文件一致 -> ok=true', () => {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-backup-'));
  const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-restore-'));
  fs.writeFileSync(path.join(backupDir, 'P1.esch2'), builder.loadRealSample());
  fs.writeFileSync(path.join(restoreDir, 'P1.esch2'), builder.loadRealSample());
  const result = integrity.verifyRollback({ backupDir, restoredDir: restoreDir });
  assert.strictEqual(result.ok, true);
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.rmSync(restoreDir, { recursive: true, force: true });
});

test('回滚校验：恢复目录缺文件 -> ok=false（rollback-mismatch）', () => {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-backup-'));
  const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-restore-'));
  fs.writeFileSync(path.join(backupDir, 'P1.esch2'), builder.loadRealSample());
  fs.writeFileSync(path.join(backupDir, 'extra.json'), '{}');
  fs.writeFileSync(path.join(restoreDir, 'P1.esch2'), builder.loadRealSample());
  const result = integrity.verifyRollback({ backupDir, restoredDir: restoreDir });
  assert.strictEqual(result.ok, false);
  assert.ok(result.failureReasons.includes('rollback-mismatch'));
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.rmSync(restoreDir, { recursive: true, force: true });
});

test('备份缺失：无备份目录时 verifyBackup 返回失败', () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-proj-'));
  const missing = path.join(os.tmpdir(), 'tb-backup-missing-' + Date.now());
  const result = integrity.verifyBackup({ backupDir: missing, projectDir });
  assert.strictEqual(result.ok, false);
  assert.ok(result.failureReasons.includes('backup-unreadable'));
  fs.rmSync(projectDir, { recursive: true, force: true });
});

// ---------- 9. 2026-12-29 晚：空重叠自动调框 / 丝印 mil 分组逃逸 / 铺铜四通道判定 ----------

test('技能戳识别：JLC-EDA-LIVE 版本说明文本判定为技能元数据', () => {
  const planLib = require('../scripts/plan.js');
  assert.strictEqual(planLib.isSkillAnnotationText('JLC-EDA-LIVE V1.2 | 2026-12-27 | 基线 1错误 9警告'), true);
  assert.strictEqual(planLib.isSkillAnnotationText('jlc eda live marker'), true);
  assert.strictEqual(planLib.isSkillAnnotationText('SW1 为整板电源开关；LED2 红色指示充电中'), false);
  assert.strictEqual(planLib.isSkillAnnotationText('◆ 锂电池保护 DW01A + FS8205A'), false);
});

test('画框自动调框：仅收缩侵入标题栏的边，且全部真实内容仍在框内', () => {
  const planLib = require('../scripts/plan.js');
  const obstacle = { minX: 460, minY: 13, maxX: 1160, maxY: 193 };
  const module = {
    id: 'm1',
    items: [
      { box: { minX: 100, minY: 200, maxX: 120, maxY: 215 } },
      { box: { minX: 580, minY: 251, maxX: 593, maxY: 269 } }
    ]
  };
  const context = {
    geometry: { minX: 0, minY: 0, maxX: 1170, maxY: 825 },
    titleBlock: { status: 'ready', obstacle: { box: obstacle } },
    modules: [], existingRectangles: [], validPolygons: [], nonTitleTexts: [], placedBoxes: []
  };
  // padding 把底边撑到 187（侵入标题栏 187-193），但内容最低点为 200：收缩 minY 可行。
  const box = { minX: 53, minY: 187, maxX: 600, maxY: 409 };
  const conflicts = planLib.schematicFrameConflicts(box, module, context);
  assert.ok(conflicts.some((c) => c.kind === '标题栏'), '前置：原框必须与标题栏冲突');
  const adjusted = planLib.schematicAdjustFrameEdges(box, module, context, conflicts);
  assert.ok(adjusted, '应给出单边收缩方案');
  assert.ok(adjusted.box.minY >= 193, '收缩后底边退出标题栏');
  assert.ok(adjusted.box.minY <= 200, '不得切掉 minY=200 的真实内容');
  assert.strictEqual(planLib.schematicFrameConflicts(adjusted.box, module, context).length, 0);
});

test('画框自动调框：任一收缩都会切掉真实内容时拒绝（不静默裁剪）', () => {
  const planLib = require('../scripts/plan.js');
  const obstacle = { minX: 460, minY: 13, maxX: 1160, maxY: 193 };
  const module = {
    id: 'm2',
    items: [
      { box: { minX: 100, minY: 188, maxX: 120, maxY: 215 } }, // 左下角内容伸入条带
      { box: { minX: 595, minY: 251, maxX: 605, maxY: 269 } } // 右侧内容迫使 maxX>459
    ]
  };
  const context = {
    geometry: { minX: 0, minY: 0, maxX: 1170, maxY: 825 },
    titleBlock: { status: 'ready', obstacle: { box: obstacle } },
    modules: [], existingRectangles: [], validPolygons: [], nonTitleTexts: [], placedBoxes: []
  };
  const box = { minX: 53, minY: 187, maxX: 606, maxY: 409 };
  const conflicts = planLib.schematicFrameConflicts(box, module, context);
  assert.ok(conflicts.length >= 1);
  assert.strictEqual(planLib.schematicAdjustFrameEdges(box, module, context, conflicts), null);
});

test('丝印逃逸 computeComponentEscape：PCB 单位 mil、整组可解且位移 ≤2mm(78.74mil)', () => {
  const planLib = require('../scripts/plan.js');
  const component = { PrimitiveId: 'c1', X: 1000, Y: 800, Pads: [{ primitiveId: 'e1' }] };
  const bounds = { minX: 0, minY: 0, maxX: 2200, maxY: 1300 };
  const pairs = [{
    sourceBBox: { minX: 990, minY: 790, maxX: 1050, maxY: 810 },
    targetBBox: { minX: 1030, minY: 795, maxX: 1200, maxY: 805 }
  }];
  const escape = planLib.computeComponentEscape(component, pairs, bounds);
  assert.ok(escape, '应输出逃逸向量');
  assert.strictEqual(escape.fullyResolved, true);
  assert.ok(escape.dx !== 0 || escape.dy !== 0, '必须给出非零位移');
  assert.ok(escape.distanceUnits <= 78.74 + 0.01);
  assert.ok(escape.targetX >= bounds.minX && escape.targetX <= bounds.maxX);
  assert.ok(escape.targetY >= bounds.minY && escape.targetY <= bounds.maxY);
});

test('丝印逃逸：被四侧大障碍围困时不得给出“整组可解”向量（保留残余而非假移动）', () => {
  const planLib = require('../scripts/plan.js');
  const component = { PrimitiveId: 'c2', X: 300, Y: 110, Pads: [{}] };
  const bounds = { minX: 0, minY: 0, maxX: 2200, maxY: 1300 };
  const pairs = [
    { sourceBBox: { minX: 100, minY: 100, maxX: 500, maxY: 120 }, targetBBox: { minX: 490, minY: 100, maxX: 900, maxY: 120 } },
    { sourceBBox: { minX: 100, minY: 100, maxX: 500, maxY: 120 }, targetBBox: { minX: 50, minY: 100, maxX: 110, maxY: 120 } },
    { sourceBBox: { minX: 100, minY: 100, maxX: 500, maxY: 120 }, targetBBox: { minX: 100, minY: 110, maxX: 120, maxY: 500 } },
    { sourceBBox: { minX: 100, minY: 100, maxX: 500, maxY: 120 }, targetBBox: { minX: 100, minY: -300, maxX: 120, maxY: 105 } }
  ];
  const trapped = planLib.computeComponentEscape(component, pairs, bounds);
  // 原始函数允许返回“部分可解”的最佳向量（供残余证据），但绝不能标记为整组可解；
  // plan 层只对 fullyResolved=true 的分组生成 move_component。
  assert.ok(trapped === null || trapped.fullyResolved === false);
});

const USER_RUN_DIR = path.join(E2E_ROOT, 'user-555-20261229', 'out-modify');

test('真实快照回放：DW01A 模块生成新框、不碰标题栏，且完整计划 validatePlan 零错误', () => {
  const snapshotFile = path.join(USER_RUN_DIR, 'before-snapshot.json');
  if (!localArtifactAvailable(snapshotFile)) return; // CI 或本机证据缺失时跳过（不计失败）
  const planLib = require('../scripts/plan.js');
  const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  const audit = JSON.parse(fs.readFileSync(path.join(USER_RUN_DIR, 'before-audit.json'), 'utf8'));
  const plan = planLib.buildPlan({ snapshot, audit });
  const dwFrame = plan.actions.find((action) => (
    action.type === 'sch.add_rectangle'
    && action.target && action.target.titlePrimitiveId === '6f08e93670264dda'
  ));
  assert.ok(dwFrame, 'DW01A 模块必须生成 sch.add_rectangle');
  // 标题栏障碍 [460,13]-[1160,193]：新框不得与其严格相交（底边 ≥193）。
  assert.ok(dwFrame.params.y >= 193 - 0.01, `框底边 y=${dwFrame.params.y} 侵入标题栏`);
  const errors = planLib.validatePlan(plan, snapshot);
  assert.deepStrictEqual(errors, []);
});

test('真实快照回放：丝印默认每轮仅发 1 个移动（mil/≤2mm/顶层 controlled），其余分组 deferred；提上限可批量', () => {
  const snapshotFile = path.join(USER_RUN_DIR, 'before-snapshot.json');
  if (!localArtifactAvailable(snapshotFile)) return;
  const planLib = require('../scripts/plan.js');
  const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  const audit = JSON.parse(fs.readFileSync(path.join(USER_RUN_DIR, 'before-audit.json'), 'utf8'));
  const plan = planLib.buildPlan({ snapshot, audit });
  const moves = plan.actions.filter((action) => action.type === 'pcb.move_component');
  // 默认单轮上限 1：适配 CLI 桥 360s invoke 预算（每移动含整板重布线/DRC 重事务）。
  assert.strictEqual(moves.length, 1, `默认应只发放优先级最高的 1 个分组移动，实际 ${moves.length}`);
  const deferred = plan.skipped.filter((item) => item.target === 'silk-residual-deferred-next-run');
  assert.ok(deferred.length >= 1, '其余可行分组必须写入 deferred 残余供重跑续做');
  for (const move of moves) {
    assert.strictEqual(move.params.coordinateUnit, 'mil');
    assert.ok(move.params.maxOffsetUnits <= 78.75, '上限必须为 2mm 换算的 78.74mil');
    const distance = Math.hypot(move.params.x - move.params.baselineX, move.params.y - move.params.baselineY);
    assert.ok(distance <= 78.75 + 0.01, `实际位移 ${distance}mil 超上限`);
    assert.strictEqual(move.params.controlled, true);
    assert.strictEqual(move.controlled, true, '动作顶层必须 controlled=true（apply 前置复核门禁）');
  }
  assert.ok(!plan.actions.some((action) => action.type === 'pcb.swap_footprint'), 'swap_footprint 无执行分支，不得生成实际动作');
  // 显式提高单轮上限后，全部可行分组都应获得动作（本工程实测 6 个可行器件分组）。
  const batchPlan = planLib.buildPlan({ snapshot, audit, maxSilkMovesPerRun: 40 });
  const batchMoves = batchPlan.actions.filter((action) => action.type === 'pcb.move_component');
  assert.ok(batchMoves.length >= 6, `上限放开后应生成 ≥6 个分组移动，实际 ${batchMoves.length}`);
  const moverIds = new Set(batchMoves.map((action) => action.target.primitiveId));
  assert.strictEqual(moverIds.size, batchMoves.length, '每个器件至多 1 个 move_component');
});

test('铺铜判定：真实工程四通道确认 absent/high；采集失败变异降级 unknown', () => {
  const snapshotFile = path.join(USER_RUN_DIR, 'before-snapshot.json');
  if (!localArtifactAvailable(snapshotFile)) return;
  const auditLib = require('../scripts/audit.js');
  const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  const out = auditLib.auditSnapshot(snapshot);
  const rule = out.rules.find((item) => item.id === 'pcb_remove_island');
  assert.ok(rule, '缺少 pcb_remove_island 规则');
  assert.strictEqual(rule.metrics.copperPourStatus, 'absent');
  assert.strictEqual(rule.metrics.copperPourConfidence, 'high');
  assert.strictEqual(rule.status, 'not_applicable');
  const mutated = JSON.parse(JSON.stringify(snapshot));
  mutated.pcb.collectionStatus.pours.ok = false;
  const out2 = auditLib.auditSnapshot(mutated);
  const rule2 = out2.rules.find((item) => item.id === 'pcb_remove_island');
  assert.strictEqual(rule2.metrics.copperPourStatus, 'unknown');
  assert.strictEqual(rule2.status, 'unknown');
});

// ---------- 2026-12-30：戳文本自愈 / 全局重布局 / 布局计划 ----------

function minimalSchSnapshot(pageExtra) {
  const page = Object.assign({
    name: 'P1',
    uuid: 'page-uuid-1',
    schematicName: 'Schematic1',
    geometry: { minX: 0, minY: 0, maxX: 1170, maxY: 825, width: 1170, height: 825 },
    texts: [],
    rectangles: [],
    parts: [],
    components: []
  }, pageExtra || {});
  return {
    schema: 'jlc-eda-live/snapshot/1',
    meta: { project: { projectId: 'pid-test-1' } },
    schematic: { pages: [page], texts: page.texts },
    pcb: { boardBounds: { minX: 0, minY: 0, maxX: 2200, maxY: 1300 } }
  };
}

function actionEnvelope(type, params, extra) {
  return Object.assign({
    id: 'ACT-001',
    type,
    controlled: true,
    sourceRuleIds: ['sch_modular_zone'],
    reason: 'unit-test reason',
    expectedChange: 'unit-test expected change',
    params
  }, extra || {});
}

test('戳自愈：压框技能戳生成 sch.modify_string 迁至框外且 validatePlan 零错误', () => {
  const planLib = require('../scripts/plan.js');
  const stamp = {
    PrimitiveId: 'stamp-1', X: 170, Y: 190, Rotation: 0, Content: 'JLC-EDA-LIVE V1.2 | 2026-12-27 | 基线 1错误 9警告',
    BBox: { minX: 170, minY: 190, maxX: 401, maxY: 198 }
  };
  const frame = {
    PrimitiveId: 'frame-1',
    BBox: { minX: 53.5, minY: 193.5, maxX: 599.5, maxY: 408.5 }
  };
  const snapshot = minimalSchSnapshot({ texts: [stamp], rectangles: [frame] });
  const built = planLib.buildStampReconcileActions({
    snapshot, audit: { summary: { statusCounts: { warning: 9, blocked: 1 } } },
    page: snapshot.schematic.pages[0], now: new Date('2026-12-29T12:00:00Z')
  });
  assert.strictEqual(built.actions.length, 1, '应生成 1 个戳迁移动作');
  const action = built.actions[0];
  assert.strictEqual(action.type, 'sch.modify_string');
  assert.strictEqual(action.params.primitiveId, 'stamp-1');
  assert.ok(action.params.y < 193.5, '目标 Y 必须在框边（193.5）之外（下方）');
  assert.ok(action.params.x >= 0 && action.params.x + 200 <= 1170, '目标 X 仍在页面内');
  assert.ok(/JLC-EDA-LIVE V2\.0/.test(action.params.content), '内容刷新为 V2.0 真实计数戳');
  action.id = 'ACT-001'; // buildPlan 会在汇总后统一分配 ACT-NNN
  const plan = { schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [action] };
  const errors = planLib.validatePlan(plan, snapshot);
  assert.deepStrictEqual(errors, [], 'validatePlan 错误: ' + errors.join('；'));
});

test('戳自愈：与框无冲突的技能戳保持原位（仅 skip，不生成动作）', () => {
  const planLib = require('../scripts/plan.js');
  const stamp = {
    PrimitiveId: 'stamp-2', X: 60, Y: 700, Rotation: 0, Content: 'JLC-EDA-LIVE V2.0 | 2026-12-29 | ERC 0错误/2警告',
    BBox: { minX: 60, minY: 700, maxX: 300, maxY: 708 }
  };
  const frame = { PrimitiveId: 'frame-2', BBox: { minX: 400, minY: 300, maxX: 700, maxY: 600 } };
  const snapshot = minimalSchSnapshot({ texts: [stamp], rectangles: [frame] });
  const built = planLib.buildStampReconcileActions({
    snapshot, audit: { summary: { statusCounts: {} } }, page: snapshot.schematic.pages[0]
  });
  assert.strictEqual(built.actions.length, 0);
  assert.ok(built.skipped.length >= 1);
});

test('戳自愈：sch.modify_string 禁止迁移非技能用户文本（validatePlan 拒绝）', () => {
  const planLib = require('../scripts/plan.js');
  const userText = {
    PrimitiveId: 'user-text-1', X: 100, Y: 100, Content: '说明：J2 接锂电池',
    BBox: { minX: 100, minY: 100, maxX: 260, maxY: 108 }
  };
  const snapshot = minimalSchSnapshot({ texts: [userText] });
  const action = actionEnvelope('sch.modify_string', {
    projectId: 'pid-test-1', schematicName: 'Schematic1', pageName: 'P1',
    primitiveId: 'user-text-1', x: 120, y: 120, content: '被篡改', rotation: 0, controlled: true
  });
  const plan = { schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [action] };
  const errors = planLib.validatePlan(plan, snapshot);
  assert.ok(errors.some((e) => /仅允许迁移技能自身版本戳/.test(e)), '必须拒绝修改用户文本: ' + errors.join('；'));
});

test('全局重布局：auto 默认不原生盲排（仅升级提示），native/计划显式产出动作', () => {
  const planLib = require('../scripts/plan.js');
  const auto = planLib.buildPcbRelayoutAction({
    pcbRelayoutMode: 'auto', localMoveCount: 0,
    silkMetrics: { builtinLayoutResidualCount: 35, collisionGroups: [] }
  });
  assert.strictEqual(auto.action, null);
  assert.strictEqual(auto.skipped[0].target, 'pcb.auto_relayout');
  const busy = planLib.buildPcbRelayoutAction({
    pcbRelayoutMode: 'auto', localMoveCount: 1, silkMetrics: { builtinLayoutResidualCount: 35 }
  });
  assert.strictEqual(busy.action, null);
  assert.strictEqual(busy.skipped.length, 0);
  const native = planLib.buildPcbRelayoutAction({ pcbRelayoutMode: 'native' });
  assert.strictEqual(native.action.type, 'pcb.auto_relayout');
  assert.strictEqual(native.action.params.engine, 'native');
  const planned = planLib.buildPcbRelayoutAction({
    pcbRelayoutMode: 'auto',
    pcbLayoutPlan: { schema: 'jlc-eda-live/pcb-layout-plan/v1', placements: [{ designator: 'C1', x: 1067, y: 850 }] }
  });
  assert.strictEqual(planned.action.type, 'pcb.apply_layout_plan');
  assert.strictEqual(planned.action.params.moves.length, 1);
});

test('全局重布局：validatePlan 校验 pcb.apply_layout_plan 板框/ID/重复/controlled', () => {
  const planLib = require('../scripts/plan.js');
  const snapshot = minimalSchSnapshot();
  snapshot.pcb.components = [{ PrimitiveId: 'c1', Designator: 'C1', X: 1120, Y: 850 }];
  const okAction = actionEnvelope('pcb.apply_layout_plan', {
    moves: [{ primitiveId: 'c1', x: 1067, y: 850 }],
    fixedDesignators: ['J1'], reroute: true, drcGate: true, maxDrcViolations: 0, controlled: true
  });
  let errors = planLib.validatePlan({ schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [okAction] }, snapshot);
  assert.deepStrictEqual(errors, [], '合法布局计划应通过: ' + errors.join('；'));
  const outAction = actionEnvelope('pcb.apply_layout_plan', {
    moves: [{ primitiveId: 'c1', x: 99999, y: 850 }], controlled: true
  });
  errors = planLib.validatePlan({ schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [outAction] }, snapshot);
  assert.ok(errors.some((e) => /超出板边界/.test(e)));
  const unknownAction = actionEnvelope('pcb.apply_layout_plan', {
    moves: [{ designator: 'NOPE', x: 100, y: 100 }], controlled: true
  });
  errors = planLib.validatePlan({ schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [unknownAction] }, snapshot);
  assert.ok(errors.some((e) => /无法按/.test(e)));
  const uncontrolled = actionEnvelope('pcb.auto_relayout', {
    engine: 'native', reroute: true, drcGate: true, maxDrcViolations: 0
  }, { controlled: false });
  errors = planLib.validatePlan({ schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [uncontrolled] }, snapshot);
  assert.ok(errors.some((e) => /controlled=true/.test(e)));
});

test('布局计划文件：normalizeLayoutPlanFile 结构校验', () => {
  const planLib = require('../scripts/plan.js');
  const good = planLib.normalizeLayoutPlanFile({
    schema: 'jlc-eda-live/pcb-layout-plan/v1',
    placements: [{ designator: 'C1', x: 1, y: 2, rotation: 0 }]
  }, 'pcb');
  assert.strictEqual(good.errors.length, 0);
  assert.ok(good.plan);
  const badSchema = planLib.normalizeLayoutPlanFile({ schema: 'wrong', placements: [{ x: 1, y: 2, primitiveId: 'a' }] }, 'pcb');
  assert.ok(badSchema.errors.some((e) => /schema/.test(e)));
  const empty = planLib.normalizeLayoutPlanFile({ schema: 'jlc-eda-live/sch-layout-plan/v1', placements: [] }, 'sch');
  assert.ok(empty.errors.some((e) => /非空数组/.test(e)));
  const missingXY = planLib.normalizeLayoutPlanFile({
    schema: 'jlc-eda-live/sch-layout-plan/v1',
    placements: [{ primitiveId: 'a' }]
  }, 'sch');
  assert.ok(missingXY.errors.some((e) => /x\/y/.test(e)));
});

test('原理图布局：sch.apply_layout 校验 moves 器件存在与页面边界', () => {
  const planLib = require('../scripts/plan.js');
  const snapshot = minimalSchSnapshot({
    parts: [{ PrimitiveId: 'sch-c1', Designator: 'C1' }],
    components: [{ PrimitiveId: 'sch-c1', Designator: 'C1' }]
  });
  const good = actionEnvelope('sch.apply_layout', {
    projectId: 'pid-test-1', schematicName: 'Schematic1', pageName: 'P1',
    moves: [{ primitiveId: 'sch-c1', x: 370, y: 380 }], controlled: true
  });
  let errors = planLib.validatePlan({ schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [good] }, snapshot);
  assert.deepStrictEqual(errors, [], '合法 sch 布局应通过: ' + errors.join('；'));
  const bad = actionEnvelope('sch.apply_layout', {
    projectId: 'pid-test-1', schematicName: 'Schematic1', pageName: 'P1',
    moves: [{ primitiveId: 'missing', x: 370, y: 380 }], controlled: true
  });
  errors = planLib.validatePlan({ schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [bad] }, snapshot);
  assert.ok(errors.some((e) => /不存在于基线原理图器件/.test(e)));
});

test('PCB 布局门禁回滚：apply-plan 含确定性恢复助手且失败后强制重布线复检（防命令组回滚信任回归）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  assert.ok(src.includes('async function __pcbGateRollback'), '必须定义 __pcbGateRollback');
  assert.ok(src.includes('function __drcViolationBrief'), '必须定义 __drcViolationBrief');
  const helper = src.slice(src.indexOf('async function __pcbGateRollback'), src.indexOf('async function __executeAction'));
  assert.ok(/rollbackCommandGroup/.test(helper), '先尝试命令组回滚');
  assert.ok(/pcb_PrimitiveComponent\.modify\(pos\.id/.test(helper), '必须显式恢复每个基线器件坐标');
  assert.ok(/clearRouting\('all'\)/.test(helper), '必须清线');
  assert.ok(/autoRouting\(\s*\{\s*cornerStyle:\s*0,\s*optimization:\s*1\s*\}\)/.test(helper), '必须为基线布局按显式 45° 选项重新布线');
  assert.ok(/cornerStyle:\s*0/.test(src), '所有 autoRouting 调用必须显式指定 45° 拐角');
  assert.ok(/checkDetailed\(\{ includeGroups: true \}\)/.test(helper), '回滚后必须复跑 DRC');
  // 布局计划执行分支（else if 形式，区别于 preflight 的 if）catch 必须调用该助手，
  // 且干净恢复时走隔离 return，而不是落入成功路径。
  const branchMarker = "} else if (action.type === 'pcb.apply_layout_plan') {";
  const branchStart = src.indexOf(branchMarker);
  assert.ok(branchStart > 0, '必须存在 pcb.apply_layout_plan 执行分支');
  const nextBranch = src.indexOf("} else if (action.type === 'pcb.modify_attribute') {", branchStart);
  const branch = src.slice(branchStart, nextBranch > 0 ? nextBranch : branchStart + 12000);
  assert.ok(/__pcbGateRollback\(baselinePositions,\s*(groupCommitted \? null : )?groupId(?:,\s*copperBaseline)?\)/.test(branch), '布局动作 catch 必须使用确定性回滚');
  assert.ok(branch.includes('result.isolatedFailure = true'), '干净恢复必须标记 isolatedFailure');
  assert.ok(branch.includes('return result;'), '隔离回滚后必须提前返回，避免被成功路径覆盖');
});

test('重布线质量保持：自动补回 GND 缝合/散热过孔且约束输出不新增锐角（不新增规则/动作/开关）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  const marker = 'const LIVE_APPLIER = `';
  const start = src.indexOf(marker);
  assert.ok(start > 0, 'LIVE_APPLIER 必须存在');
  const ends = [src.indexOf('\n`;', start), src.indexOf('\r\n`;', start)].filter((idx) => idx > 0);
  assert.ok(ends.length > 0, 'LIVE_APPLIER 模板结束标记缺失');
  const body = src.slice(start + marker.length, Math.min.apply(null, ends)).replace(/\r\n/g, '\n');
  assert.ok(body.length > 10000, 'LIVE_APPLIER 提取失败');
  assert.ok(!body.includes('`'), '注入脚本内禁止模板反引号');
  assert.ok(!/\$\{/.test(body), '注入脚本内禁止模板插值');
  assert.doesNotThrow(() => new Function('return (async () => {' + body + '})'), 'LIVE_APPLIER 必须语法可编译');
  for (const fn of [
    'function __isGroundNetName',
    'function __acuteStatsFromLineRows',
    'async function __captureCopperBaseline',
    'async function __restoreGndStitchingVias',
    'async function __routingAcuteStats',
    'async function __enforceRerouteQualityGate',
    'async function __restoreBaselineCopper',
    'function __evaluateMovedNetPlan',
    'async function __collectMovedNetPlan',
    'async function __deleteAffectedCopper',
    'function __routeResultClean',
    'async function __runLocalRerouteAfterMove',
    'async function __fallbackFullReroute',
    'async function __runMovedReroute'
  ]) {
    assert.ok(body.includes(fn), '缺少重布线质量保持助手: ' + fn);
  }
  assert.ok(body.includes('const __LOCAL_REROUTE_MAX_ATTEMPTS = 3;'), '局部重布必须限制重试次数（autoRouting 非确定性）');
  assert.ok(/for \(let attempt = 1; attempt <= __LOCAL_REROUTE_MAX_ATTEMPTS; attempt \+= 1\)[\s\S]{0,500}?__deleteAffectedCopper\(localPlan\.nets\)[\s\S]{0,300}?__restoreGndStitchingVias\(copperBaseline\.vias\)[\s\S]{0,400}?__runLocalRerouteAfterMove/.test(body), '局部重试必须先清理受影响网络并恢复 GND 过孔再重布');
  // 四个清线重布分支：重布前抓基线 → 重布（局部优先，不干净回退整板）→ 质量门禁（补 GND 过孔 + 锐角不超基线）→ 回滚精确恢复。
  assert.strictEqual((body.match(/const copperBaseline = await __captureCopperBaseline\(\);/g) || []).length, 4, '四个清线重布分支都必须先抓取铜箔基线');
  assert.ok((body.match(/if \(!rerouteQuality\.guard\.ok\)/g) || []).length >= 4, '四个清线重布分支都必须校验锐角门禁并拒绝落盘');
  assert.strictEqual((body.match(/const rerouteRun = await __runMovedReroute\(copperBaseline,/g) || []).length, 3, 'move_component / modify_silk 降级 / apply_layout_plan 必须走局部优先重布助手');
  assert.ok(/await eda\.pcb_Document\.autoRouting\(\{ cornerStyle: 0, optimization: 1 \}\)[\s\S]{0,420}?__enforceRerouteQualityGate\(copperBaseline, acuteAllowance\)/.test(body), '整板路径的锐角门禁必须在 autoRouting 之后、重建铺铜之前执行');
  assert.ok(/await eda\.pcb_Document\.autoRouting\(\{ RoutingNets: localPlan\.nets, cornerStyle: 0, optimization: 1 \}\)[\s\S]{0,420}?__enforceRerouteQualityGate\(copperBaseline, acuteAllowance\)/.test(body), '局部重布必须显式指定 RoutingNets（保留其余网络铜箔）并在之后执行质量门禁');
  assert.ok((body.match(/__restoreBaselineCopper\(copperBaseline\)/g) || []).length >= 4, '回滚路径必须优先按基线精确恢复走线与 GND 过孔');
  assert.ok(body.includes('__restoreGndStitchingVias(copperBaseline.vias)'), '兜底重布路径必须补回 GND 缝合/散热过孔');
  // 与 audit pcb_corner_45deg 同口径的锐角判定函数（去外部依赖后单元测试）。
  const fnStart = body.indexOf('function __isGroundNetName(net) {');
  const fnEnd = body.indexOf('\nasync function __captureCopperBaseline', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, '必须存在 __isGroundNetName/__acuteStatsFromLineRows');
  assert.ok(body.slice(fnStart, fnEnd).includes('function __acuteStatsFromLineRows(rows) {'), '必须存在 __acuteStatsFromLineRows');
  const helperFactory = new Function(
    'function __finite(v){ const n = Number(v); return Number.isFinite(n) ? n : null; }\n'
    + 'function __text(v){ return v === null || v === undefined ? "" : String(v).trim(); }\n'
    + body.slice(fnStart, fnEnd)
    + '\nreturn { __acuteStatsFromLineRows, __isGroundNetName };'
  );
  const { __acuteStatsFromLineRows, __isGroundNetName } = helperFactory();
  const rows = (segments) => segments.map(([net, layer, x1, y1, x2, y2]) => ({ net, layer, startX: x1, startY: y1, endX: x2, endY: y2 }));
  const acuteCase = rows([['GND', 1, 0, 0, 10, 0], ['GND', 1, 10, 0, 20, 0], ['GND', 1, 10, 0, 20, 10]]);
  assert.strictEqual(__acuteStatsFromLineRows(acuteCase).acuteCount, 1, '45° 分支锐角必须被识别');
  const rightCase = rows([['GND', 1, 0, 0, 10, 0], ['GND', 1, 10, 0, 20, 0], ['GND', 1, 10, 0, 10, 10]]);
  assert.strictEqual(__acuteStatsFromLineRows(rightCase).acuteCount, 0, '90° T 形分支不得误判为锐角');
  const otherNetCase = rows([['GND', 1, 0, 0, 10, 0], ['GND', 1, 10, 0, 20, 0], ['BAT+', 1, 10, 0, 20, 10]]);
  assert.strictEqual(__acuteStatsFromLineRows(otherNetCase).acuteCount, 0, '不同网络共享端点不得互判');
  const otherLayerCase = rows([['GND', 1, 0, 0, 10, 0], ['GND', 1, 10, 0, 20, 0], ['GND', 2, 10, 0, 20, 10]]);
  assert.strictEqual(__acuteStatsFromLineRows(otherLayerCase).acuteCount, 0, '不同铜层共享端点不得互判');
  for (const net of ['GND', 'AGND', 'PGND', 'VSS', 'VEE', 'GROUND', '0V', 'gnd']) {
    assert.ok(__isGroundNetName(net), '地网名必须命中: ' + net);
  }
  for (const net of ['VCC', 'VBUS', 'BAT+', 'SIG', '']) {
    assert.ok(!__isGroundNetName(net), '非地网名不得命中: ' + net);
  }
});

test('重布线前恢复 GND 过孔（方案一）：四个清线重布分支均在 autoRouting 前恢复并留证', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  const marker = 'const LIVE_APPLIER = `';
  const start = src.indexOf(marker);
  assert.ok(start > 0, 'LIVE_APPLIER 必须存在');
  const ends = [src.indexOf('\n`;', start), src.indexOf('\r\n`;', start)].filter((idx) => idx > 0);
  assert.ok(ends.length > 0, 'LIVE_APPLIER 模板结束标记缺失');
  const body = src.slice(start + marker.length, Math.min.apply(null, ends)).replace(/\r\n/g, '\n');
  assert.ok(!body.includes('`') && !/\$\{/.test(body), '注入脚本内禁止模板反引号与插值');
  // 必须在 clearRouting 之后、autoRouting 之前恢复基线 GND 缝合/散热过孔，避免布线器把走线布到过孔/钻孔位置。
  const preRouteCall = /(?:const )?preRouteViaRestore = await __restoreGndStitchingVias\(copperBaseline\.vias\);/g;
  assert.strictEqual((body.match(preRouteCall) || []).length, 4, '四个清线重布分支（apply_layout_plan/auto_relayout/move_component/modify_silk 降级）都必须在 autoRouting 前恢复基线 GND 过孔');
  const preRouteBeforeRouting = /(?:const )?preRouteViaRestore = await __restoreGndStitchingVias\(copperBaseline\.vias\);[\s\S]{0,320}?autoRouting\(\s*\{\s*cornerStyle:\s*0,\s*optimization:\s*1\s*\}\)/g;
  assert.strictEqual((body.match(preRouteBeforeRouting) || []).length, 1, 'auto_relayout 分支的 GND 过孔恢复必须发生在 autoRouting 之前');
  const preRouteBeforeLocalHelper = /(?:const )?preRouteViaRestore = await __restoreGndStitchingVias\(copperBaseline\.vias\);[\s\S]{0,600}?const rerouteRun = await __runMovedReroute\(copperBaseline,/g;
  assert.strictEqual((body.match(preRouteBeforeLocalHelper) || []).length, 3, '其余三个分支必须先恢复 GND 过孔再调用局部优先重布助手（局部/整板两条路径均在恢复之后布线）');
  assert.ok(/async function __runLocalRerouteAfterMove[\s\S]{0,700}?eda\.pcb_Document\.autoRouting\(\{ RoutingNets: localPlan\.nets, cornerStyle: 0, optimization: 1 \}\)/.test(body), '局部重布局部阶段必须先恢复 GND 过孔再 autoRouting(RoutingNets)');
  assert.ok(/async function __fallbackFullReroute[\s\S]{0,700}?__restoreGndStitchingVias\(copperBaseline && copperBaseline\.vias\)[\s\S]{0,300}?eda\.pcb_Document\.autoRouting\(\{ cornerStyle: 0, optimization: 1 \}\)/.test(body), '整板回退路径必须先补回 GND 过孔再整板 autoRouting');
  assert.ok((body.match(/preRouteViaRestore:/g) || []).length >= 6, '成功/回滚 returnValue 必须输出 preRouteViaRestore 证据（含恢复数量/错误）');
  assert.ok(body.includes('const gndViaRestore = await __restoreGndStitchingVias(copperBaseline && copperBaseline.vias);'), '后置质量门禁仍须幂等复核 GND 过孔齐全');
});

test('布局移动局部重布：受影响网络判定（比例/锁定/全覆盖兜底）与路由完整性判据', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  const marker = 'const LIVE_APPLIER = `';
  const start = src.indexOf(marker);
  const ends = [src.indexOf('\n`;', start), src.indexOf('\r\n`;', start)].filter((idx) => idx > 0);
  const body = src.slice(start + marker.length, Math.min.apply(null, ends)).replace(/\r\n/g, '\n');
  const constStart = body.indexOf('const __LOCAL_REROUTE_MAX_LINE_SHARE');
  const evalStart = body.indexOf('function __evaluateMovedNetPlan(copperBaseline, componentIds, padRows) {');
  const evalEnd = body.indexOf('\nasync function __collectMovedNetPlan', evalStart);
  assert.ok(constStart > 0 && evalStart > constStart && evalEnd > evalStart, '必须存在局部重布占比常量与纯函数 __evaluateMovedNetPlan');
  const cleanStart = body.indexOf('function __routeResultClean(route) {');
  const cleanEnd = body.indexOf('\nasync function __runLocalRerouteAfterMove', cleanStart);
  assert.ok(cleanStart > 0 && cleanEnd > cleanStart, '必须存在 __routeResultClean');
  const factory = new Function(
    'function __text(v){ return v === null || v === undefined ? "" : String(v).trim(); }\n'
    + 'function __finite(v){ const n = Number(v); return Number.isFinite(n) ? n : null; }\n'
    + 'function __errorText(e){ return String(e && e.message || e); }\n'
    + body.slice(constStart, evalStart) + '\n'
    + body.slice(evalStart, evalEnd) + '\n'
    + body.slice(cleanStart, cleanEnd) + '\n'
    + 'return { __evaluateMovedNetPlan, __routeResultClean };'
  );
  const { __evaluateMovedNetPlan, __routeResultClean } = factory();
  const padRows = [
    { id: 'U5e1', compId: '', net: 'GND' },
    { id: 'U5e2', compId: '', net: 'D12' },
    { id: 'U5e3', compId: '', net: 'GND' },
    { id: 'C1e1', compId: '', net: 'VCC' }
  ];
  const makeBaseline = (lines, vias) => ({
    ok: true,
    lines: lines.map((l) => (typeof l === 'string' ? { net: l, primitiveLock: false } : l)),
    vias: (vias || []).map((v) => ({ net: v, primitiveLock: false }))
  });
  const okLines = ['GND', 'GND', 'D12', 'SIG1', 'SIG2', 'SIG3', 'SIG4', 'SIG5', 'SIG6', 'SIG7'];
  const eligible = __evaluateMovedNetPlan(makeBaseline(okLines, ['GND', 'SIG1']), ['U5'], padRows);
  assert.strictEqual(eligible.eligible, true, '受影响网络走线 3/10=30% 且无锁定 → 应启用局部重布: ' + eligible.reason);
  assert.deepStrictEqual(eligible.nets, ['D12', 'GND'], '受影响网络必须是移动器件焊盘所属网络并排序');
  assert.strictEqual(eligible.affectedLines, 3);
  assert.strictEqual(eligible.affectedVias, 1);
  const tooHigh = __evaluateMovedNetPlan(makeBaseline(['GND', 'GND', 'D12', 'S1']), ['U5'], padRows);
  assert.strictEqual(tooHigh.eligible, false, '受影响网络走线占比 75% > 60% → 不启用局部，回退整板');
  assert.strictEqual(tooHigh.reason, 'affected-share-too-high');
  const locked = __evaluateMovedNetPlan(makeBaseline(['GND', { net: 'D12', primitiveLock: true }, 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8']), ['U5'], padRows);
  assert.strictEqual(locked.eligible, false, '锁定铜箔不得局部删除');
  assert.strictEqual(locked.reason, 'locked-affected-copper');
  const all = __evaluateMovedNetPlan(makeBaseline(['GND', 'GND', 'D12']), ['U5'], padRows);
  assert.strictEqual(all.eligible, false, '受影响网络覆盖全部走线时走整板路径');
  assert.strictEqual(all.reason, 'affected-covers-all-lines');
  const none = __evaluateMovedNetPlan(makeBaseline(okLines), ['Z9'], padRows);
  assert.strictEqual(none.eligible, false, '无焊盘网络匹配 → 不启用局部');
  assert.strictEqual(none.reason, 'no-affected-nets');
  assert.strictEqual(__routeResultClean({ success: true, totalNetsCount: 5, successNetsCount: 5, failedNets: [] }), true, '全部网络布通才算局部重布成功');
  assert.strictEqual(__routeResultClean({ success: true, totalNetsCount: 4, successNetsCount: 3, failedNets: ['OD'] }), false, '存在 failedNets 必须回退整板');
  assert.strictEqual(__routeResultClean({ success: true, totalNetsCount: 4, successNetsCount: 2, failedNets: [] }), false, '布通数小于总数不得视为完成');
  assert.strictEqual(__routeResultClean({ success: false, totalNetsCount: 0, successNetsCount: 0, failedNets: [] }), false, '路由调用失败不得视为完成');
  assert.strictEqual(__routeResultClean(null), false, '缺少返回结构不得视为完成');
});

test('PCB 布局回读：run.js 对 isolated+rolledBack+干净 DRC 判通过（与 move_component 同口径）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  const fnStart = src.indexOf('function readbackPcbRelayout');
  assert.ok(fnStart > 0);
  const fn = src.slice(fnStart, src.indexOf('function readbackSchematicText', fnStart));
  assert.ok(fn.includes('applyAction.isolatedFailure === true'), '必须识别 isolatedFailure');
  assert.ok(fn.includes("rolledBack && isolated && applyOk"), '隔离回滚分支条件');
  assert.ok(fn.includes("isolatedFailure: true"), '回读项保留 isolatedFailure 标记');
  assert.ok(/drcRaw\.value/.test(fn), 'DRC 取值需兼容 __take 包装 {value} 与裸对象两种形态');
});

test('报告渲染：隔离回滚的布局动作在回读表/警告区/动作日志显式呈现门禁证据', () => {
  const report = require('../scripts/report.js');
  const data = {
    mode: 'modify', ok: true, stage: 'complete', runId: 'rb-render-test',
    readback: {
      ok: true, forcedNewSession: true, projectIdMatch: true,
      items: [
        { actionId: 'ACT-001', type: 'pcb.modify_string', ok: true, primitiveId: 'abc123', mismatches: [], warnings: [] },
        {
          actionId: 'ACT-002', type: 'pcb.apply_layout_plan', ok: true, primitiveId: null, mismatches: [],
          rolledBack: true, isolatedFailure: true,
          warnings: ['布局计划执行后 DRC 违规 3 个（copperThickness1oz Track->SMD Pad min=0.365/need=0.598），回滚布局；已自动恢复基线坐标并整板重布线，回滚后复检 DRC=0。']
        }
      ]
    },
    applyResult: {
      phase: 'complete', ok: true, summary: { actionCount: 2 }, saves: [{ scope: 'pcb', ok: true }],
      actions: [
        { id: 'ACT-001', type: 'pcb.modify_string', mutated: true, readbackValid: true, persisted: true, params: {}, returnValue: {} },
        {
          id: 'ACT-002', type: 'pcb.apply_layout_plan', mutated: true, readbackValid: true, rolledBack: true, isolatedFailure: true, persisted: true,
          params: { moves: [] },
          warnings: ['布局计划执行后 DRC 违规 3 个（copperThickness1oz），回滚布局；已恢复。'],
          returnValue: {
            gateDrc: { state: 'failed', totalCount: 3, violations: [{ rule: 'copperThickness1oz', errorType: 'Clearance', obj1Type: 'Track', obj2Type: 'SMD Pad', min: 0.365, clearance: 0.598 }] },
            postRestoreDrc: { state: 'passed', totalCount: 0 }
          }
        }
      ]
    }
  };
  const md = report.renderReport(data);
  assert.ok(typeof md === 'string' && md.length > 1000, 'renderReport 应返回完整 Markdown');
  assert.ok(md.includes('通过（门禁失败，已安全回滚）'), '回读表结论必须显式标注门禁失败后安全回滚');
  assert.ok(md.includes('回读警告与门禁回滚证据'), '必须有回读警告证据小节');
  assert.ok(md.includes('DRC 违规 3 个'), '必须保留回读警告原文');
  assert.ok(md.includes('安全回滚/隔离证据'), '动作日志必须有回滚证据块');
  assert.ok(md.includes('copperThickness1oz'), '必须渲染门禁违规规则名');
  assert.ok(md.includes('回滚后复检 DRC'), '必须渲染回滚后 DRC 复检结论');
  assert.ok(md.includes('isolated-rollback'), '动作摘要必须含 isolated-rollback 标记');
  assert.ok(md.includes('ACT-001') && md.includes('ACT-002'), '两个动作都必须出现在报告中');
});

// ---------- 2026-12-30：铺铜条件判断 + pcb.add_copper_pour ----------

function copperSnapshot(extraPcb) {
  const snapshot = minimalSchSnapshot();
  snapshot.pcb = Object.assign({
    boardBounds: { minX: 0, minY: 0, maxX: 2200, maxY: 1300, width: 2200, height: 1300, source: 'layer-11-polyline' },
    pours: [],
    poured: [],
    fills: [],
    regions: [],
    nets: [{ Name: 'GND' }],
    pads: [{ Net: 'GND' }],
    vias: [],
    lines: [],
    polylines: [{ PrimitiveId: 'outline-1', Layer: 11, Polygon: { polygon: [0, 0, 'L', 0, 1300, 2200, 1300, 2200, 0, 0, 0] } }]
  }, extraPcb || {});
  return snapshot;
}

function copperAudit(stateOverrides, drcStatus, drcCount) {
  const state = Object.assign({
    status: 'absent',
    confidence: 'high',
    summary: '四通道均空',
    pourCount: 0,
    pouredCount: 0,
    fillCount: 0,
    regionCount: 0,
    totalCount: 0,
    nets: [],
    failedChannels: [],
    unconfirmedEmpty: []
  }, stateOverrides || {});
  const count = drcCount === undefined ? 0 : drcCount;
  return {
    schema: 'jlc-eda-live/audit/1',
    summary: { statusCounts: {} },
    rules: [
      { id: 'pcb_copper_clearance', status: 'pass', metrics: { copperPour: state } },
      {
        id: 'pcb_remove_island',
        status: 'warning',
        metrics: {
          copperPour: state,
          copperPourStatus: state.status,
          copperPourConfidence: state.confidence,
          pourCount: state.pourCount,
          pouredCount: state.pouredCount,
          fillCount: state.fillCount,
          regionCount: state.regionCount
        }
      },
      { id: 'pcb_drc', status: drcStatus || 'pass', metrics: { totalCount: count, officialDrcViolationCount: count } }
    ]
  };
}

test('铺铜规划：默认 advise 仅出建议不生成动作；on 且条件满足生成顶层+底层 GND 动作；off 静默', () => {
  const planLib = require('../scripts/plan.js');
  const snapshot = copperSnapshot();
  const audit = copperAudit();

  const def = planLib.buildCopperPourActions({ snapshot, pcb: snapshot.pcb, audit });
  assert.strictEqual(def.actions.length, 0, '默认必须是仅建议模式');
  assert.strictEqual(def.advice.mode, 'advise');
  assert.strictEqual(def.advice.ready, true);
  assert.strictEqual(def.skipped[0].target, 'pcb.add_copper_pour');
  assert.ok(/--pcb-copper-pour on/.test(def.skipped[0].reason), '建议必须给出启用命令');

  const on = planLib.buildCopperPourActions({ snapshot, pcb: snapshot.pcb, audit, copperPourMode: 'on' });
  assert.strictEqual(on.actions.length, 2, '默认两层应生成 2 个动作');
  assert.deepStrictEqual(on.actions.map((item) => item.params.layer), [1, 2]);
  assert.ok(on.actions.every((item) => (
    item.type === 'pcb.add_copper_pour'
    && item.params.net === 'GND'
    && item.params.controlled === true
    && item.params.fillMethod === 'solid'
    && item.params.rebuild === true
    && item.params.drcGate === true
    && item.params.maxDrcViolations === 0
  )));
  assert.ok(Array.isArray(on.actions[0].params.polygonSource) && on.actions[0].params.polygonSource[2] === 'L', '应携带板框多边形源数组');
  assert.ok(/JLC-LIVE-GND-L1/.test(on.actions[0].params.pourName));
  assert.ok(/JLC-LIVE-GND-L2/.test(on.actions[1].params.pourName));

  const off = planLib.buildCopperPourActions({ snapshot, pcb: snapshot.pcb, audit, copperPourMode: 'off' });
  assert.strictEqual(off.actions.length, 0);
  assert.strictEqual(off.skipped.length, 0);
  assert.strictEqual(off.advice, null);

  assert.strictEqual(planLib.normalizeCopperPourMode('true'), 'on');
  assert.strictEqual(planLib.normalizeCopperPourMode('auto'), 'advise');
  assert.strictEqual(planLib.normalizeCopperPourMode('0'), 'off');
  assert.deepStrictEqual(planLib.normalizeCopperPourLayers('2,1'), [1, 2]);
  assert.throws(() => planLib.normalizeCopperPourLayers('3'));
});

test('铺铜规划：present/unknown/DRC非0/缺网络/缺板框 时即使 on 也拒绝生成；none 网络可显式无铜', () => {
  const planLib = require('../scripts/plan.js');
  const run = (patchPcb, audit, opts) => {
    const snapshot = copperSnapshot(patchPcb);
    return planLib.buildCopperPourActions(Object.assign({
      snapshot, pcb: snapshot.pcb, audit: audit || copperAudit(), copperPourMode: 'on'
    }, opts || {}));
  };

  const present = run(null, copperAudit({ status: 'present', confidence: 'high', totalCount: 2, pourCount: 1, pouredCount: 1 }));
  assert.strictEqual(present.actions.length, 0);
  assert.ok(/已存在铜面对象/.test(present.skipped[0].reason));

  const unknown = run(null, copperAudit({ status: 'unknown', confidence: 'low' }));
  assert.strictEqual(unknown.actions.length, 0);
  assert.ok(/采集不完整/.test(unknown.skipped[0].reason));

  const drcBad = run(null, copperAudit({}, 'error', 3));
  assert.strictEqual(drcBad.actions.length, 0);
  assert.ok(/基线官方 DRC/.test(drcBad.skipped[0].reason));

  const noNet = run({ pads: [], nets: [] });
  assert.strictEqual(noNet.actions.length, 0);
  assert.ok(/网络 GND 不存在/.test(noNet.skipped[0].reason));

  const noBounds = run({ boardBounds: null });
  assert.strictEqual(noBounds.actions.length, 0);
  assert.ok(/板框/.test(noBounds.skipped[0].reason));

  const noNetExplicit = run({ pads: [], nets: [] }, copperAudit(), { copperPourNet: 'none' });
  assert.strictEqual(noNetExplicit.actions.length, 2);
  assert.strictEqual(noNetExplicit.actions[0].params.net, '');
  assert.strictEqual(noNetExplicit.actions[0].params.allowNoNet, true);
});

test('铺铜计划：validatePlan 接受合法动作，拒绝非法层/网络/填充法/未知网络/无板框/未受控/坏多边形', () => {
  const planLib = require('../scripts/plan.js');
  const snapshot = copperSnapshot();
  const audit = copperAudit();
  const built = planLib.buildCopperPourActions({ snapshot, pcb: snapshot.pcb, audit, copperPourMode: 'on' });
  const okAction = Object.assign({}, built.actions[0], { id: 'ACT-001' });
  let errors = planLib.validatePlan({ schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [okAction] }, snapshot);
  assert.deepStrictEqual(errors, [], '合法铺铜动作应通过: ' + errors.join('；'));

  const mk = (params) => actionEnvelope('pcb.add_copper_pour', Object.assign({
    net: 'GND', layer: 1, pourName: 'JLC-LIVE-GND-L1', fillMethod: 'solid',
    preserveSilos: false, priority: 5, lineWidth: 10, rebuild: true,
    drcGate: true, maxDrcViolations: 0, controlled: true
  }, params));
  const validate = (action, snap) => planLib.validatePlan(
    { schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-test-1' }, actions: [action] },
    snap || snapshot
  );

  assert.ok(validate(mk({ layer: 3 })).some((e) => /params\.layer/.test(e)));
  assert.ok(validate(mk({ net: 'BAD NET!' })).some((e) => /net 含非法字符/.test(e)));
  assert.ok(validate(mk({ fillMethod: 'weave' })).some((e) => /fillMethod/.test(e)));
  assert.ok(validate(mk({ net: 'NOPE' })).some((e) => /网络集合中不存在/.test(e)));
  assert.ok(validate(mk({ controlled: false })).some((e) => /controlled=true/.test(e)));
  assert.ok(validate(mk({ polygonSource: [1] })).some((e) => /polygonSource/.test(e)));
  assert.ok(validate(mk({}) , copperSnapshot({ boardBounds: null })).some((e) => /板框/.test(e)));
});

test('铺铜执行：apply-plan 含 create/rebuild/删除回滚/DRC 门禁/超时预算，且注入分支无模板反引号', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  const marker = "} else if (action.type === 'pcb.add_copper_pour') {";
  const start = src.indexOf(marker);
  assert.ok(start > 0, '必须存在 pcb.add_copper_pour 执行分支');
  assert.ok(src.includes('eda.pcb_PrimitivePour.create('), '必须调用 pcb_PrimitivePour.create');
  assert.ok(src.includes('pour.rebuildCopperRegion()'), '必须尝试 rebuildCopperRegion');
  assert.ok(src.includes('eda.pcb_PrimitivePour.delete([pourId])'), '门禁失败必须删除新建铺铜');
  const next = src.indexOf("} else if (action.type === 'sch.remove_rectangle') {", start);
  const branch = src.slice(start, next > 0 ? next : start + 14000);
  assert.ok(branch.includes('checkDetailed({ includeGroups: true })'), '必须跑详细 DRC 门禁');
  assert.ok(branch.includes('result.isolatedFailure = true'), '干净恢复必须标记隔离失败');
  assert.ok(branch.includes('return result;'), '隔离回滚后必须提前返回');
  assert.ok(!branch.includes('`'), 'LIVE_APPLIER 注入分支内禁止模板反引号');
  assert.ok(/copperPourCount \* 300000/.test(src), '自适应超时必须包含铺铜动作预算');
});

test('铺铜回读：run.js 含成功字段核对、poured 核对、回滚隔离分支并注册分发', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  const fnStart = src.indexOf('function readbackPcbCopperPour');
  assert.ok(fnStart > 0, '必须定义 readbackPcbCopperPour');
  const fn = src.slice(fnStart, src.indexOf('function readbackSchematicText', fnStart));
  assert.ok(fn.includes('pours.find'), '必须按 primitiveId 在 pours 定位');
  assert.ok(fn.includes("'PourName'"), '必须核对 PourName');
  assert.ok(fn.includes('pouredMatch'), '必须核对 poured 成品');
  assert.ok(fn.includes('rolledBack && isolated'), '必须有隔离回滚分支');
  assert.ok(fn.includes('pour-still-exists-after-rollback'), '回滚后残留必须判失败');
  assert.ok(/action\.type === 'pcb\.add_copper_pour'[\s\S]{0,160}readbackPcbCopperPour\(/.test(src), '分发器必须注册新动作');
});

test('报告渲染：铺铜建议模式输出判断证据与启用命令；动作模式输出铺铜摘要', () => {
  const report = require('../scripts/report.js');
  const planLib = require('../scripts/plan.js');
  const basePlan = {
    schema: planLib.PLAN_SCHEMA,
    copperPourAdvice: {
      schema: 'jlc-eda-live/copper-pour-advice/v1',
      mode: 'advise',
      net: 'GND',
      layers: [1, 2],
      state: { status: 'absent', confidence: 'high' },
      boardBounds: { width: 2200, height: 1300 },
      outlineSourceAvailable: true,
      netAvailable: true,
      drc: { status: 'pass', totalCount: 0 },
      ready: true,
      blockers: [],
      enableCommand: 'node scripts/run.js x.eprj3 --mode modify --pcb-copper-pour on --copper-pour-net GND --copper-pour-layers 1,2'
    },
    actions: [],
    skipped: [{ target: 'pcb.add_copper_pour', reason: '条件已满足；--pcb-copper-pour on 显式授权。' }]
  };
  const mdAdvice = report.renderReport({
    mode: 'modify', ok: true, stage: 'complete', runId: 'cp-advice-test',
    plan: basePlan, readback: { items: [] }, applyResult: null
  });
  assert.ok(mdAdvice.includes('自动铺铜条件判断'), '必须渲染铺铜判断行');
  assert.ok(mdAdvice.includes('全部条件满足'));
  assert.ok(mdAdvice.includes('仅建议模式'));
  assert.ok(mdAdvice.includes('--pcb-copper-pour on'));

  basePlan.copperPourAdvice.mode = 'on';
  basePlan.actions = [{
    id: 'ACT-009',
    type: 'pcb.add_copper_pour',
    params: { net: 'GND', layer: 1, pourName: 'JLC-LIVE-GND-L1', fillMethod: 'solid' }
  }];
  const mdAction = report.renderReport({
    mode: 'modify', ok: true, stage: 'complete', runId: 'cp-action-test',
    plan: basePlan,
    readback: {
      ok: true,
      forcedNewSession: true,
      projectIdMatch: true,
      items: [{ actionId: 'ACT-009', type: 'pcb.add_copper_pour', ok: true, primitiveId: 'pour-1', mismatches: [], warnings: [] }]
    },
    applyResult: {
      phase: 'complete',
      ok: true,
      summary: { actionCount: 1 },
      saves: [{ scope: 'pcb', ok: true }],
      actions: [{
        id: 'ACT-009',
        type: 'pcb.add_copper_pour',
        mutated: true,
        readbackValid: true,
        persisted: true,
        params: basePlan.actions[0].params,
        returnValue: { primitiveId: 'pour-1', net: 'GND', layer: 1, rebuild: { ok: true }, drc: { state: 'passed', totalCount: 0 } },
        warnings: []
      }]
    }
  });
  assert.ok(mdAction.includes('受控自动铺铜动作（1 个'), '必须渲染铺铜动作摘要');
  assert.ok(mdAction.includes('JLC-LIVE-GND-L1'));
  assert.ok(mdAction.includes('pcb_PrimitivePour.create'));
});

// ---------- 2027-01-01：位号丝印归属可读性 + BOM 物料价格/库存最优搭配 ----------

function designatorSnapshot(options) {
  const o = options || {};
  const snapshot = minimalSchSnapshot();
  const c1 = {
    PrimitiveId: 'comp-c1', Designator: 'C1', X: 500, Y: 500, Rotation: 0, Layer: 1
  };
  const r1 = {
    PrimitiveId: 'comp-r1', Designator: 'R1', X: 920, Y: 900, Rotation: 0, Layer: 1
  };
  const attributes = [
    {
      PrimitiveId: 'attr-c1', Key: 'Designator', Value: 'C1', ParentPrimitiveId: 'comp-c1',
      Layer: 3, KeyVisible: true, ValueVisible: true, PrimitiveLock: false, FontFamily: 'default',
      FontSize: 45, LineWidth: 6, AlignMode: 1, InfoAlignMode: 1, X: 830, Y: 1040, Rotation: 0,
      Reverse: false, Expansion: 0, Mirror: false, BBox: { minX: 830, minY: 1040, maxX: 880, maxY: 1085 }
    },
    {
      PrimitiveId: 'attr-r1', Key: 'Designator', Value: 'R1', ParentPrimitiveId: 'comp-r1',
      Layer: 3, KeyVisible: true, ValueVisible: true, PrimitiveLock: false, FontFamily: 'default',
      FontSize: 45, LineWidth: 6, AlignMode: 1, InfoAlignMode: 1, X: 900, Y: 930, Rotation: 0,
      Reverse: false, Expansion: 0, Mirror: false, BBox: { minX: 900, minY: 930, maxX: 945, maxY: 975 }
    }
  ];
  snapshot.pcb = Object.assign({
    boardBounds: { minX: 0, minY: 0, maxX: 2200, maxY: 1300, width: 2200, height: 1300 },
    components: [c1, r1],
    componentPins: {
      'comp-c1': [
        { ParentComponentPrimitiveId: 'comp-c1', PrimitiveId: 'pad-c1-1' },
        { ParentComponentPrimitiveId: 'comp-c1', PrimitiveId: 'pad-c1-2' }
      ],
      'comp-r1': [
        { ParentComponentPrimitiveId: 'comp-r1', PrimitiveId: 'pad-r1-1' },
        { ParentComponentPrimitiveId: 'comp-r1', PrimitiveId: 'pad-r1-2' }
      ]
    },
    pads: [
      { PrimitiveId: 'pad-c1-1', X: 480, Y: 500, Pad: ['R', 30, 30, 0, 0] },
      { PrimitiveId: 'pad-c1-2', X: 520, Y: 500, Pad: ['R', 30, 30, 0, 0] },
      { PrimitiveId: 'pad-r1-1', X: 900, Y: 900, Pad: ['R', 30, 30, 0, 0] },
      { PrimitiveId: 'pad-r1-2', X: 940, Y: 900, Pad: ['R', 30, 30, 0, 0] }
    ],
    attributes,
    designators: attributes,
    pours: [], poured: [], fills: [], regions: [], vias: [], lines: [], polylines: [], nets: []
  }, o.pcb || {});
  return snapshot;
}

test('位号归属：远离所属器件/更贴近其他器件的位号生成近位归位动作，validatePlan 零错误；advise/off 不发动作', () => {
  const planLib = require('../scripts/plan.js');
  const snapshot = designatorSnapshot();
  const built = planLib.buildDesignatorActions({
    snapshot, pcb: snapshot.pcb, bounds: snapshot.pcb.boardBounds,
    ruleIds: ['pcb_silk_no_overlap', 'pcb_designator_association'], designatorAlignMode: 'auto'
  });
  assert.strictEqual(built.actions.length, 1, '仅属性名 C1 远离所属器件，应生成 1 个归位动作');
  assert.strictEqual(built.actions[0].type, 'pcb.modify_attribute');
  assert.strictEqual(built.actions[0].target.primitiveId, 'attr-c1');
  assert.strictEqual(built.actions[0].target.autoDesignatorAlign, true);
  assert.ok(/association/.test(built.actions[0].placement.alignStrategy));
  const association = built.actions[0].placement.association;
  assert.ok(association.ownerGapBeforeMil > 400, '归位前应远超阈值');
  assert.ok(association.ownerGapAfterMil <= association.thresholdMil, '归位后间距必须回到阈值内');
  assert.ok(['top', 'bottom', 'left', 'right'].includes(association.placementSide));
  assert.strictEqual(built.designatorAlign.mode, 'auto');
  assert.strictEqual(built.designatorAlign.plannedCount, 1);
  assert.strictEqual(built.designatorAlign.farCount, 1);
  assert.strictEqual(built.designatorAlign.ambiguousCount, 1, 'C1 位号也更贴近 R1，应标记易误比对');

  const plan = {
    schema: planLib.PLAN_SCHEMA,
    meta: { projectId: 'pid-test-1' },
    actions: [Object.assign({}, built.actions[0], { id: 'ACT-001' })]
  };
  const errors = planLib.validatePlan(plan, snapshot);
  assert.deepStrictEqual(errors, [], '位号归位动作必须通过 validatePlan: ' + errors.join('；'));

  const advice = planLib.buildDesignatorActions({
    snapshot, pcb: snapshot.pcb, bounds: snapshot.pcb.boardBounds,
    ruleIds: ['pcb_designator_association'], designatorAlignMode: 'advise'
  });
  assert.strictEqual(advice.actions.length, 0, 'advise 模式不得生成动作');
  assert.ok(advice.skipped.some((item) => /--designator-align advise/.test(item.reason || '') && /--designator-align auto/.test(item.reason || '')));
  assert.strictEqual(advice.designatorAlign.mode, 'advise');

  const off = planLib.buildDesignatorActions({
    snapshot, pcb: snapshot.pcb, bounds: snapshot.pcb.boardBounds,
    ruleIds: ['pcb_designator_association'], designatorAlignMode: 'off'
  });
  assert.strictEqual(off.actions.length, 0, 'off 模式不得生成动作');
  assert.strictEqual(off.skipped.filter((item) => /位号|designator/.test(item.reason || '')).length, 0, 'off 模式不得生成 no-position 噪声');
  assert.strictEqual(off.designatorAlign.noPositionCount, 0);
});

test('位号归属：真实 555 快照审计告警且自动归位计划通过 validatePlan（本机产物守卫）', () => {
  const planLib = require('../scripts/plan.js');
  const auditLib = require('../scripts/audit.js');
  const snapshotFile = path.join(USER_RUN_DIR, 'before-snapshot.json');
  if (!localArtifactAvailable(snapshotFile)) return;
  const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  const audit = auditLib.auditSnapshot(snapshot);
  assert.strictEqual(audit.rules.length, 41, '新增两条规则后应为 41 条规则');
  const rule = audit.rules.find((item) => item.id === 'pcb_designator_association');
  assert.ok(rule, '缺少 pcb_designator_association 规则');
  assert.strictEqual(rule.status, 'warning');
  assert.ok(rule.metrics.farCount >= 1 && rule.metrics.issueCount >= 1);
  assert.ok(rule.metrics.maxGapMil > 200, '真实工程应存在 >200mil 的远距位号');
  const plan = planLib.buildPlan({ snapshot, audit, designatorAlignMode: 'auto' });
  const alignActions = plan.actions.filter((action) => action.type === 'pcb.modify_attribute'
    && action.target && (action.target.autoDesignatorAlign === true || action.target.autoDesignatorOrientation === true));
  assert.ok(alignActions.length >= 1, '真实快照应生成位号归位/朝向规范化动作');
  const errors = planLib.validatePlan(plan, snapshot);
  assert.deepStrictEqual(errors, [], '真实快照位号归位计划必须零错误: ' + errors.slice(0, 3).join('；'));
  for (const action of alignActions) {
    if (action.target.autoDesignatorAlign !== true) continue;
    const assoc = action.placement && action.placement.association;
    assert.ok(assoc && assoc.ownerGapAfterMil <= assoc.thresholdMil, `位号 ${action.target.designator} 归位后应在阈值内`);
  }
  // 归位后的位号框两两不相交（避免新造重叠）。
  const boxes = alignActions.map((action) => action.placement.actualFrame);
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      assert.ok(!rectsOverlap(boxes[i], boxes[j]), '归位后的位号不得彼此重叠');
    }
  }
  // 应用归位/朝向规范化动作到快照副本后重跑审计：位号归属与朝向应全部通过。
  const mutated = JSON.parse(JSON.stringify(snapshot));
  for (const action of alignActions) {
    const id = action.target.primitiveId;
    for (const collection of [mutated.pcb.attributes || [], mutated.pcb.designators || []]) {
      for (const attr of collection) {
        if (String(attr.PrimitiveId) !== String(id)) continue;
        const dx = action.params.x - Number(attr.X);
        const dy = action.params.y - Number(attr.Y);
        attr.X = action.params.x;
        attr.Y = action.params.y;
        if (action.params.rotation !== undefined) attr.Rotation = action.params.rotation;
        if (action.params.mirror !== undefined) attr.Mirror = action.params.mirror;
        if (action.params.rotation !== undefined || action.params.mirror !== undefined) {
          // 朝向变化后旧 BBox 失效，交由快照几何重新推导文本框。
          delete attr.BBox;
        } else if (attr.BBox) {
          attr.BBox = Object.assign({}, attr.BBox, {
            minX: attr.BBox.minX + dx, maxX: attr.BBox.maxX + dx,
            minY: attr.BBox.minY + dy, maxY: attr.BBox.maxY + dy
          });
        }
      }
    }
  }
  const afterRule = auditLib.auditSnapshot(mutated).rules.find((item) => item.id === 'pcb_designator_association');
  assert.strictEqual(afterRule.status, 'pass', `归位后位号归属与朝向应通过，实际 ${afterRule.status}`);
  assert.strictEqual(afterRule.metrics.issueCount, 0);
  assert.strictEqual(afterRule.metrics.orientationIssueCount, 0);
  const advice = planLib.buildPlan({ snapshot, audit, designatorAlignMode: 'advise' });
  assert.strictEqual(advice.actions.filter((action) => action.type === 'pcb.modify_attribute' && action.target && (action.target.autoDesignatorAlign || action.target.autoDesignatorOrientation)).length, 0, 'advise 模式不生成位号归位/朝向规范化动作');
});

test('位号朝向：倒置(180°)与顶层镜像异常生成 pcb.modify_attribute 朝向规范化动作并通过 validatePlan；advise/off 不生成', () => {
  const planLib = require('../scripts/plan.js');
  const auditLib = require('../scripts/audit.js');
  const snapshot = designatorSnapshot({
    pcb: {
      components: [
        { PrimitiveId: 'comp-led1', Designator: 'LED1', X: 1720, Y: 240, Rotation: 180, Layer: 1 },
        { PrimitiveId: 'comp-r1', Designator: 'R1', X: 920, Y: 900, Rotation: 0, Layer: 1 }
      ],
      componentPins: {
        'comp-led1': [
          { ParentComponentPrimitiveId: 'comp-led1', PrimitiveId: 'pad-led1-1' },
          { ParentComponentPrimitiveId: 'comp-led1', PrimitiveId: 'pad-led1-2' }
        ],
        'comp-r1': [
          { ParentComponentPrimitiveId: 'comp-r1', PrimitiveId: 'pad-r1-1' },
          { ParentComponentPrimitiveId: 'comp-r1', PrimitiveId: 'pad-r1-2' }
        ]
      },
      pads: [
        { PrimitiveId: 'pad-led1-1', X: 1710, Y: 260, Pad: ['R', 30, 30, 0, 0] },
        { PrimitiveId: 'pad-led1-2', X: 1740, Y: 260, Pad: ['R', 30, 30, 0, 0] },
        { PrimitiveId: 'pad-r1-1', X: 900, Y: 900, Pad: ['R', 30, 30, 0, 0] },
        { PrimitiveId: 'pad-r1-2', X: 940, Y: 900, Pad: ['R', 30, 30, 0, 0] }
      ],
      attributes: [
        {
          PrimitiveId: 'attr-led1', Key: 'Designator', Value: 'LED1', ParentPrimitiveId: 'comp-led1',
          Layer: 3, KeyVisible: false, ValueVisible: true, PrimitiveLock: false, FontFamily: 'default',
          FontSize: 45, LineWidth: 6, AlignMode: 3, X: 1781.6, Y: 202.263, Rotation: 180,
          Reverse: false, Expansion: 0, Mirror: false,
          BBox: { minX: 1686.5, minY: 157.263, maxX: 1781.6, maxY: 202.263 }
        },
        {
          PrimitiveId: 'attr-r1', Key: 'Designator', Value: 'R1', ParentPrimitiveId: 'comp-r1',
          Layer: 3, KeyVisible: false, ValueVisible: true, PrimitiveLock: false, FontFamily: 'default',
          FontSize: 45, LineWidth: 6, AlignMode: 3, X: 900, Y: 930, Rotation: 0,
          Reverse: false, Expansion: 0, Mirror: true,
          BBox: { minX: 900, minY: 930, maxX: 945, maxY: 975 }
        }
      ],
      designators: null
    }
  });
  snapshot.pcb.designators = snapshot.pcb.attributes;
  const audit = auditLib.auditSnapshot(snapshot);
  const rule = audit.rules.find((item) => item.id === 'pcb_designator_association');
  assert.ok(rule, '缺少 pcb_designator_association 规则');
  assert.strictEqual(rule.status, 'warning', '存在倒置/镜像位号时规则应为 warning');
  assert.strictEqual(rule.metrics.orientationIssueCount, 2);
  assert.strictEqual(rule.metrics.invertedCount, 1);
  assert.strictEqual(rule.metrics.mirroredCount, 1);
  assert.strictEqual(rule.metrics.issueCount, 0, '归属距离无问题，朝向问题单独计数');

  const built = planLib.buildDesignatorActions({
    snapshot, pcb: snapshot.pcb, bounds: snapshot.pcb.boardBounds,
    ruleIds: ['pcb_silk_no_overlap', 'pcb_designator_association'], designatorAlignMode: 'auto'
  });
  assert.strictEqual(built.actions.length, 2, 'LED1 倒置与 R1 镜像异常各应生成 1 个朝向规范化动作');
  const ledAction = built.actions.find((action) => action.target.designator === 'LED1');
  const r1Action = built.actions.find((action) => action.target.designator === 'R1');
  assert.ok(ledAction && ledAction.target.autoDesignatorOrientation === true);
  assert.strictEqual(ledAction.params.rotation, 0, '倒置位号必须规范化为水平 0°');
  assert.deepStrictEqual(ledAction.placement.orientation, {
    rotationBefore: 180,
    mirrorBefore: false,
    rotationAfter: 0,
    mirrorAfter: false,
    expectedMirror: false,
    inverted: true,
    mirrored: false,
    reason: 'inverted-text',
    relocated: false
  });
  assert.ok(r1Action && r1Action.target.autoDesignatorOrientation === true);
  assert.strictEqual(r1Action.params.mirror, false, '顶层镜像异常必须清除镜像');
  assert.strictEqual(r1Action.params.rotation, undefined, '仅镜像异常时不改旋转');
  assert.strictEqual(built.designatorAlign.orientationIssueCount, 2);
  assert.strictEqual(built.designatorAlign.orientationPlannedCount, 2);
  assert.strictEqual(built.designatorAlign.orientationIssues.length, 2);

  const plan = {
    schema: planLib.PLAN_SCHEMA,
    meta: { projectId: 'pid-test-1' },
    actions: built.actions.map((action, index) => Object.assign({}, action, { id: `ACT-${index + 1}` }))
  };
  const errors = planLib.validatePlan(plan, snapshot);
  assert.deepStrictEqual(errors, [], '朝向规范化动作必须通过 validatePlan: ' + errors.join('；'));

  const advice = planLib.buildDesignatorActions({
    snapshot, pcb: snapshot.pcb, bounds: snapshot.pcb.boardBounds,
    ruleIds: ['pcb_designator_association'], designatorAlignMode: 'advise'
  });
  assert.strictEqual(advice.actions.length, 0, 'advise 模式不得生成朝向规范化动作');
  assert.ok(advice.skipped.some((item) => /朝向/.test(item.reason || '') && /--designator-align auto/.test(item.reason || '')));
  const off = planLib.buildDesignatorActions({
    snapshot, pcb: snapshot.pcb, bounds: snapshot.pcb.boardBounds,
    ruleIds: ['pcb_designator_association'], designatorAlignMode: 'off'
  });
  assert.strictEqual(off.actions.length, 0, 'off 模式不得生成朝向规范化动作');
  assert.strictEqual(off.skipped.length, 0, 'off 模式不得产生朝向噪声');
  assert.ok(off.designatorAlign.orientationIssues.every((item) => item.status === 'off'));
});

function rectsOverlap(left, right) {
  return left.minX < right.maxX - 1e-6 && right.minX < left.maxX - 1e-6
    && left.minY < right.maxY - 1e-6 && right.minY < left.maxY - 1e-6;
}

test('BOM 选型纯函数：规格/封装解析、阶梯价、等效替代过滤（耐压/介质/精度/封装）、最优搭配推荐', () => {
  const bomLib = require('../scripts/bom-quote.js');
  assert.strictEqual(bomLib.normalizeBomQuoteMode('auto'), 'online');
  assert.strictEqual(bomLib.normalizeBomQuoteMode('file'), 'file');
  assert.strictEqual(bomLib.normalizeBomQuoteMode('0'), 'off');
  assert.strictEqual(bomLib.normalizeLcscCode('c1713'), 'C1713');
  assert.strictEqual(bomLib.normalizeLcscCode('ABC'), null);

  const snapshot = minimalSchSnapshot();
  snapshot.schematic.bom = {
    ok: true,
    rows: [
      { 'No.': '1', Comment: '10uF', Designator: 'C1, C2', Quantity: 5, Footprint: 'C0805', 'Supplier Part': 'C1713', 'Manufacturer Part': 'CL21A106KPFNNNE' },
      { 'No.': '2', Comment: '100kΩ', Designator: 'R1', Quantity: 2, Footprint: 'R0603', 'Supplier Part': 'C25803', 'Manufacturer Part': '0603WAF1002T5E' }
    ]
  };
  const items = bomLib.parseBomItems(snapshot);
  assert.strictEqual(items.length, 2);
  assert.deepStrictEqual(items[0].designators, ['C1', 'C2']);
  assert.strictEqual(items[0].quantity, 5);
  assert.strictEqual(items[0].lcscCode, 'C1713');

  const ladders = [{ minQty: 1, price: 0.02 }, { minQty: 100, price: 0.01 }, { minQty: 500, price: 0.005 }];
  assert.strictEqual(bomLib.effectiveUnitPrice(ladders, 5), 0.02);
  assert.strictEqual(bomLib.effectiveUnitPrice(ladders, 100), 0.01);
  assert.strictEqual(bomLib.effectiveUnitPrice(ladders, 999), 0.005);
  assert.strictEqual(bomLib.effectiveUnitPrice([], 1), null);

  const capItem = items[0];
  const capQuote = {
    ok: true, code: 'C1713', stock: 5000, priceLadders: [{ minQty: 1, price: 0.02 }],
    description: 'CAP CER 10uF 16V X5R 0805', footprint: '0805', productModel: 'CL21A106KPFNNNE'
  };
  const alts = bomLib.evaluateAlternatives(capItem, capQuote, [
    { code: 'C100', stock: 1000, componentPrices: [{ startNumber: 1, productPrice: 0.01 }], componentSpecificationEn: '0805', describe: '10uF 16V X5R ±10% 0805', componentModelEn: 'ALT-100', source: 'test' },
    { code: 'C101', stock: 1000, componentPrices: [{ startNumber: 1, productPrice: 0.005 }], componentSpecificationEn: '0805', describe: '10uF 10V X5R ±10% 0805', componentModelEn: 'ALT-101' },
    { code: 'C102', stock: 1000, componentPrices: [{ startNumber: 1, productPrice: 0.005 }], componentSpecificationEn: '0805', describe: '10uF 16V Y5V ±10% 0805', componentModelEn: 'ALT-102' },
    { code: 'C103', stock: 1000, componentPrices: [{ startNumber: 1, productPrice: 0.005 }], componentSpecificationEn: '0603', describe: '10uF 16V X5R ±10% 0603', componentModelEn: 'ALT-103' },
    { code: 'C104', stock: 1000, componentPrices: [{ startNumber: 1, productPrice: 0.005 }], componentSpecificationEn: '0805', describe: '10uF 25V X5R ±10% 0805', componentModelEn: 'ALT-104' },
    { code: 'C105', stock: 0, componentPrices: [{ startNumber: 1, productPrice: 0.001 }], componentSpecificationEn: '0805', describe: '10uF 16V X5R ±10% 0805', componentModelEn: 'ALT-105' }
  ]);
  const altCodes = alts.map((alt) => alt.code);
  assert.ok(altCodes.includes('C100'), '同规格同封装同耐压同介质应列为等效替代');
  assert.ok(altCodes.includes('C104'), '更高耐压同介质应列为等效替代');
  assert.ok(!altCodes.includes('C101'), '耐压不足必须剔除');
  assert.ok(!altCodes.includes('C102'), '介质不一致必须剔除');
  assert.ok(!altCodes.includes('C103'), '封装不一致必须剔除');
  assert.ok(!altCodes.includes('C105'), '无库存必须剔除');
  assert.strictEqual(alts[0].code, 'C104', '同库充足时按成本升序（C104 最低价）');
  assert.strictEqual(alts[0].extendedCost, 5 * 0.005);

  const quoteRow = { current: capQuote, alternatives: [
    { code: 'C104', stock: 1000, componentPrices: [{ startNumber: 1, productPrice: 0.005 }], componentSpecificationEn: '0805', describe: '10uF 25V X5R ±10% 0805', componentModelEn: 'ALT-104' },
    { code: 'C200', stock: 9000, componentPrices: [{ startNumber: 1, productPrice: 0.015 }], componentSpecificationEn: '0805', describe: '10uF 25V X5R ±10% 0805', componentModelEn: 'ALT-200' }
  ] };
  const cheaper = bomLib.optimizeBom([capItem], [quoteRow]);
  assert.strictEqual(cheaper.items[0].recommendation.action, 'replace-cheaper');
  assert.strictEqual(cheaper.items[0].recommendation.code, 'C104');
  assert.strictEqual(cheaper.summary.savingsUsd, 0.075);
  assert.strictEqual(cheaper.summary.currentTotalUsd, 0.1);
  assert.strictEqual(cheaper.summary.recommendedTotalUsd, 0.025);

  const lowStock = bomLib.optimizeBom([Object.assign({}, capItem, { quantity: 6000, designators: ['C1', 'C2'] })], [quoteRow]);
  assert.strictEqual(lowStock.items[0].recommendation.action, 'replace-stock', '现用库存不足且替代库存充足 → replace-stock');
  assert.strictEqual(lowStock.items[0].recommendation.code, 'C200', '库存不足应按“库存充足优先”选 C200（C104 库存 1000 不足 6000）');

  const manual = bomLib.optimizeBom([Object.assign({}, capItem, { supplierPart: 'C9900000001', lcscCode: 'C9900000001' })], [{ current: { ok: false, code: 'C9900000001', error: '未收录' }, alternatives: [] }]);
  assert.strictEqual(manual.items[0].recommendation.action, 'manual');

  const keep = bomLib.optimizeBom([capItem], [{ current: capQuote, alternatives: [
    { code: 'C100', stock: 1000, componentPrices: [{ startNumber: 1, productPrice: 0.019 }], componentSpecificationEn: '0805', describe: '10uF 16V X5R ±10% 0805', componentModelEn: 'ALT-100' }
  ] }]);
  assert.strictEqual(keep.items[0].recommendation.action, 'keep', '不到 10% 降本阈值应保持现用料号');

  // 离线输入文件解析（schema 校验 + 按料号索引）。
  const tmpFile = path.join(os.tmpdir(), `jlc-bom-quote-test-${process.pid}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify({
    schema: bomLib.BOM_QUOTE_INPUT_SCHEMA,
    currency: 'USD',
    rows: [
      { supplierPart: 'C1713', stock: 5000, priceLadders: [{ minQty: 1, price: 0.02 }], description: 'CAP CER 10uF 16V X5R 0805', footprint: '0805', alternatives: [] },
      { supplierPart: 'C25803', stock: 100, priceLadders: [{ minQty: 1, price: 0.001 }], description: 'RES 100kΩ 1% 0603', footprint: '0603', alternatives: [] }
    ]
  }, null, 2));
  try {
    const loaded = bomLib.readInputFile(tmpFile);
    assert.strictEqual(loaded.rows.length, 2);
    const map = bomLib.fileQuotesByCode(loaded.rows);
    assert.ok(map.has('C1713') && map.has('C25803'));
    assert.strictEqual(map.get('C1713').current.stock, 5000);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('BOM 审计规则：合成快照 + 报价证据生成 sch_bom_cost_stock（warning/pass/unknown/not_applicable）并计入 41 条规则', () => {
  const auditLib = require('../scripts/audit.js');
  const snapshot = designatorSnapshot();
  snapshot.schematic.bom = {
    ok: true,
    rowCount: 2,
    rows: [
      { 'No.': '1', Comment: '10uF', Designator: 'C1', Quantity: 5, Footprint: 'C0805', 'Supplier Part': 'C1713', 'Manufacturer Part': 'CL21A106KPFNNNE' },
      { 'No.': '2', Comment: '100kΩ', Designator: 'R1', Quantity: 2, Footprint: 'R0603', 'Supplier Part': 'C25803', 'Manufacturer Part': '0603WAF1002T5E' }
    ]
  };
  const qty = { rowCount: 2, totalQuantity: 7 };
  const warningQuote = {
    schema: 'jlc-eda-live/bom-quote/v1',
    source: 'file', generatedAt: '2027-01-01T00:00:00.000Z', currency: 'USD', status: 'ok',
    priceSourceNote: '测试报价', warnings: [],
    summary: Object.assign({}, qty, {
      quotedCount: 1, unknownCount: 1, outOfStockCount: 0, shortageCount: 0,
      keepCount: 0, replaceCount: 1, manualCount: 1,
      currentTotalUsd: null, recommendedTotalUsd: null, quotedCurrentSubtotalUsd: 0.1,
      quotedRecommendedSubtotalUsd: 0.025, savingsUsd: 0
    }),
    items: [
      {
        rowNo: '1', designators: ['C1'], quantity: 5, value: '10uF', footprint: 'C0805', supplierPart: 'C1713',
        quote: { ok: true, code: 'C1713', stock: 5000, stockSufficient: true, unitPrice: 0.02, extendedCost: 0.1, currency: 'USD', source: 'lcsc-detail' },
        alternatives: [{ code: 'C104', model: 'ALT-104', brand: 'TEST', stock: 1000, unitPrice: 0.005, extendedCost: 0.025, footprint: '0805', libraryType: 'base' }],
        recommendation: { action: 'replace-cheaper', code: 'C104', unitPrice: 0.005, extendedCost: 0.025, stock: 1000, savingsUsd: 0.075, reasons: ['等效替代 C104 可省 0.075 USD'] }
      },
      {
        rowNo: '2', designators: ['R1'], quantity: 2, value: '100kΩ', footprint: 'R0603', supplierPart: 'C25803',
        quote: { ok: false, code: 'C25803', error: '测试未收录' },
        alternatives: [],
        recommendation: { action: 'manual', code: 'C25803', reasons: ['未取得报价'] }
      }
    ]
  };
  const warningAudit = auditLib.auditSnapshot(snapshot, { bomQuote: warningQuote });
  assert.strictEqual(warningAudit.rules.length, 41);
  const costRule = warningAudit.rules.find((rule) => rule.id === 'sch_bom_cost_stock');
  assert.ok(costRule, '缺少 sch_bom_cost_stock 规则');
  assert.strictEqual(costRule.status, 'warning');
  assert.strictEqual(costRule.category, '物料与生产优化');
  assert.strictEqual(costRule.group, '扩展优化');
  assert.ok(costRule.suggestion.includes('C104'), '建议应列出替换料号');
  assert.ok(costRule.suggestion.includes('不自动改写 BOM'), '必须声明只读建议口径');
  assert.strictEqual(costRule.metrics.replaceCount, 1);
  assert.strictEqual(costRule.metrics.unknownCount, 1);

  const passQuote = JSON.parse(JSON.stringify(warningQuote));
  passQuote.summary.quotedCount = 2;
  passQuote.summary.unknownCount = 0;
  passQuote.summary.replaceCount = 0;
  passQuote.summary.keepCount = 2;
  passQuote.summary.manualCount = 0;
  passQuote.summary.currentTotalUsd = 0.1;
  passQuote.summary.recommendedTotalUsd = 0.1;
  passQuote.items = [warningQuote.items[0]];
  passQuote.items[0].recommendation = { action: 'keep', code: 'C1713', unitPrice: 0.02, extendedCost: 0.1, stock: 5000, savingsUsd: 0, reasons: ['有库存'] };
  passQuote.items.push({
    rowNo: '2', designators: ['R1'], quantity: 2, value: '100kΩ', footprint: 'R0603', supplierPart: 'C25803',
    quote: { ok: true, code: 'C25803', stock: 100, stockSufficient: true, unitPrice: 0, extendedCost: 0, currency: 'USD' },
    alternatives: [],
    recommendation: { action: 'keep', code: 'C25803', unitPrice: 0, extendedCost: 0, stock: 100, savingsUsd: 0, reasons: ['有库存'] }
  });
  const passAudit = auditLib.auditSnapshot(snapshot, { bomQuote: passQuote });
  assert.strictEqual(passAudit.rules.find((rule) => rule.id === 'sch_bom_cost_stock').status, 'pass');

  const unknownAudit = auditLib.auditSnapshot(snapshot, { bomQuote: { schema: 'jlc-eda-live/bom-quote/v1', source: 'off', status: 'disabled', items: [], summary: null } });
  assert.strictEqual(unknownAudit.rules.find((rule) => rule.id === 'sch_bom_cost_stock').status, 'unknown');

  const noBomSnapshot = designatorSnapshot();
  noBomSnapshot.schematic.bom = { ok: true, rowCount: 0, rows: [] };
  const naAudit = auditLib.auditSnapshot(noBomSnapshot, { bomQuote: null });
  assert.strictEqual(naAudit.rules.find((rule) => rule.id === 'sch_bom_cost_stock').status, 'not_applicable');
});

test('报告渲染：输出位号丝印归属与近位归位、物料价格/库存对比及最优搭配，并保留只读/工程师确认边界', () => {
  const report = require('../scripts/report.js');
  const planLib = require('../scripts/plan.js');
  const auditLib = require('../scripts/audit.js');
  const snapshot = designatorSnapshot();
  const plan = planLib.buildPlan({
    snapshot,
    audit: { schema: 'jlc-eda-live/audit/1', summary: { statusCounts: {} }, rules: [] },
    designatorAlignMode: 'auto'
  });
  const bomQuote = {
    schema: 'jlc-eda-live/bom-quote/v1', source: 'file', generatedAt: '2027-01-01T00:00:00.000Z',
    currency: 'USD', status: 'ok', priceSourceNote: '测试报价口径', warnings: ['示例告警'],
    summary: {
      rowCount: 1, totalQuantity: 5, quotedCount: 1, unknownCount: 0, outOfStockCount: 0,
      shortageCount: 0, keepCount: 0, replaceCount: 1, manualCount: 0,
      currentTotalUsd: 0.1, recommendedTotalUsd: 0.025, quotedCurrentSubtotalUsd: 0.1,
      quotedRecommendedSubtotalUsd: 0.025, savingsUsd: 0.075
    },
    items: [{
      rowNo: '1', designators: ['C1'], quantity: 5, value: '10uF', footprint: 'C0805', supplierPart: 'C1713',
      quote: { ok: true, code: 'C1713', stock: 5000, unitPrice: 0.02, extendedCost: 0.1, currency: 'USD', source: 'lcsc-detail', minBuyNumber: 10, minOrderCost: 0.2 },
      alternatives: [{ code: 'C104', model: 'ALT-104', brand: 'TEST', footprint: '0805', stock: 1000, unitPrice: 0.005, extendedCost: 0.025, deltaExtendedCost: -0.075, libraryType: 'base', description: '10uF 25V X5R 0805' }],
      recommendation: { action: 'replace-cheaper', code: 'C104', unitPrice: 0.005, extendedCost: 0.025, stock: 1000, savingsUsd: 0.075, reasons: ['等效替代 C104 可省 0.075 USD'] }
    }]
  };
  const audit = auditLib.auditSnapshot(snapshot, { bomQuote });
  const md = report.renderReport({
    mode: 'modify', ok: true, stage: 'complete', runId: 'new-feature-report-test',
    beforeAudit: audit, afterAudit: audit, beforeSnapshot: snapshot, afterSnapshot: snapshot,
    bomQuote, plan, readback: { items: [] }, applyResult: null
  });
  assert.ok(md.includes('## 位号丝印归属与近位归位'), '必须输出位号归属章节');
  assert.ok(md.includes('C1') && md.includes('far-and-closer-to-other'), '必须输出远距/易误比对证据');
  assert.ok(md.includes('## 物料价格与库存对比及最优搭配'), '必须输出物料价格/库存章节');
  assert.ok(md.includes('replace-cheaper') && md.includes('C104'), '必须输出最优搭配建议');
  assert.ok(md.includes('不自动改写 BOM'), '必须声明只读建议边界');
  assert.ok(md.includes('## 41 条规则实时证据'), '规则章节标题随实时规则数动态输出 41');
});

test('集成守卫：run.js 采集 bomQuote 并传给审计/计划/报告；plan/audit/report 新特性源码齐备', () => {
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  const planSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'plan.js'), 'utf8');
  const auditSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'audit.js'), 'utf8');
  const reportSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'report.js'), 'utf8');
  assert.ok(runSrc.includes('collectBomQuoteStage'), 'run.js 必须定义 BOM 报价采集阶段');
  assert.ok(runSrc.includes("writeArtifact(state, 'bomQuote', 'bom-quote.json'"), '必须落盘 bom-quote.json');
  assert.ok(runSrc.includes('auditLib.auditSnapshot(state.beforeSnapshot, { bomQuote: state.bomQuote })'), '前后审计必须带 bomQuote 证据');
  assert.ok(runSrc.includes('designatorAlignMode: state.designatorAlignMode'), '计划必须透传 designatorAlignMode');
  assert.ok(runSrc.includes("bomQuote: state.bomQuote || null"), '报告负载必须传递 bomQuote');
  assert.ok(runSrc.includes('JLC_DESIGNATOR_ALIGN') && runSrc.includes("flagString(flags, 'designator-align')"), '必须支持 --designator-align 参数');
  assert.ok(runSrc.includes('bom-quote-file') && runSrc.includes('bom-quote-timeout'), '必须支持离线报价文件与超时参数');
  assert.ok(planSrc.includes('findAssociatedDesignatorPosition') && planSrc.includes('buildComponentBodyMap'), 'plan.js 必须含位号归属与近位搜索');
  assert.ok(planSrc.includes('designatorAlign: designators.designatorAlign'), 'plan 必须输出 designatorAlign 摘要');
  assert.ok(auditSrc.includes("id: 'pcb_designator_association'") && auditSrc.includes("id: 'sch_bom_cost_stock'"), 'audit.js 必须注册两条新规则');
  assert.ok(reportSrc.includes('renderDesignatorAlignSection') && reportSrc.includes('renderBomCostStockSection'), 'report.js 必须渲染两个新章节');
});

test('电源布局与回流：去耦同网焊盘距、电源网线宽/过孔统计、底层参考与打样前摘要（不新增规则/动作）', () => {
  const auditLib = require('../scripts/audit.js');
  const report = require('../scripts/report.js');
  const snapshot = minimalSchSnapshot();
  snapshot.pcb = {
    boardBounds: { minX: 0, minY: 0, maxX: 2000, maxY: 1000, width: 2000, height: 1000 },
    components: [
      { PrimitiveId: 'u1', Designator: 'U1', X: 500, Y: 500 },
      { PrimitiveId: 'c1', Designator: 'C1', X: 560, Y: 500 },
      { PrimitiveId: 'c2', Designator: 'C2', X: 900, Y: 500 }
    ],
    componentPins: {
      u1: [{ ParentComponentPrimitiveId: 'u1', PrimitiveId: 'p-u1-vcc' }, { ParentComponentPrimitiveId: 'u1', PrimitiveId: 'p-u1-gnd' }],
      c1: [{ ParentComponentPrimitiveId: 'c1', PrimitiveId: 'p-c1-vcc' }, { ParentComponentPrimitiveId: 'c1', PrimitiveId: 'p-c1-gnd' }],
      c2: [{ ParentComponentPrimitiveId: 'c2', PrimitiveId: 'p-c2-vcc' }, { ParentComponentPrimitiveId: 'c2', PrimitiveId: 'p-c2-gnd' }]
    },
    pads: [
      { PrimitiveId: 'p-u1-vcc', Net: 'VCC', Layer: 1, X: 500, Y: 500, Pad: ['RECT', 10, 10] },
      { PrimitiveId: 'p-u1-gnd', Net: 'GND', Layer: 1, X: 480, Y: 520, Pad: ['RECT', 10, 10] },
      { PrimitiveId: 'p-c1-vcc', Net: 'VCC', Layer: 1, X: 545, Y: 500, Pad: ['RECT', 10, 10] },
      { PrimitiveId: 'p-c1-gnd', Net: 'GND', Layer: 1, X: 575, Y: 500, Pad: ['RECT', 10, 10] },
      { PrimitiveId: 'p-c2-vcc', Net: 'VCC', Layer: 1, X: 885, Y: 500, Pad: ['RECT', 10, 10] },
      { PrimitiveId: 'p-c2-gnd', Net: 'GND', Layer: 1, X: 940, Y: 500, Pad: ['RECT', 10, 10] }
    ],
    vias: [{ PrimitiveId: 'v1', Net: 'GND', X: 960, Y: 500, HoleDiameter: 12, Diameter: 24 }],
    lines: [
      { PrimitiveId: 'l-vcc', Net: 'VCC', Layer: 1, StartX: 0, StartY: 0, EndX: 100, EndY: 0, LineWidth: 8 },
      { PrimitiveId: 'l-vcc3', Net: 'VCC_3V3', Layer: 1, StartX: 0, StartY: 20, EndX: 100, EndY: 20, LineWidth: 6 },
      { PrimitiveId: 'l-sig', Net: 'SIG', Layer: 2, StartX: 0, StartY: 40, EndX: 200, EndY: 40, LineWidth: 6 },
      { PrimitiveId: 'l-gnd', Net: 'GND', Layer: 2, StartX: 0, StartY: 60, EndX: 100, EndY: 60, LineWidth: 10 }
    ],
    pours: [
      { PrimitiveId: 'pour1', Net: 'GND', Layer: 1, PourName: 'GND-L1' },
      { PrimitiveId: 'pour2', Net: 'GND', Layer: 2, PourName: 'GND-L2' }
    ],
    poured: [], fills: [], regions: [], strings: [], polylines: [], arcs: [],
    attributes: [], designators: [], netlist: {}, drc: { status: 'passed', totalCount: 0, groups: [] }
  };
  const audit = auditLib.auditSnapshot(snapshot);
  assert.strictEqual(audit.rules.length, 41, '本次优化不新增规则，总数保持 41 条');
  const placement = audit.rules.find((rule) => rule.id === 'pcb_placement_rational');
  assert.strictEqual(placement.status, 'warning');
  assert.strictEqual(placement.metrics.decouplingCount, 2);
  assert.strictEqual(placement.metrics.farDecouplingCount, 1, 'C2 同网焊盘中心距超 250mil');
  assert.strictEqual(placement.metrics.farthest.ref, 'C2');
  assert.strictEqual(placement.metrics.farthest.nearestIc, 'U1');
  assert.strictEqual(placement.metrics.farthest.padDistanceMil, 385);
  assert.strictEqual(placement.metrics.farthest.groundViaDistanceMil, 20);
  const width = audit.rules.find((rule) => rule.id === 'pcb_trace_width');
  assert.strictEqual(width.status, 'error');
  assert.ok(width.metrics.powerNets.some((item) => item.net === 'VCC_3V3' && item.narrowCount === 1), '统一电源网名应识别 VCC_3V3 等命名');
  assert.strictEqual(width.metrics.narrowPower, 2);
  assert.ok(width.metrics.narrowSignal >= 1);
  const layer = audit.rules.find((rule) => rule.id === 'pcb_layer_balance');
  assert.strictEqual(layer.metrics.bottomNonGndLengthMil, 200);
  assert.ok(Math.abs(layer.metrics.bottomNonGndShare - 200 / 300) < 0.01);
  const ground = audit.rules.find((rule) => rule.id === 'pcb_ground_return');
  assert.strictEqual(ground.status, 'manual');
  assert.deepStrictEqual(ground.metrics.gndCopperLayers, [1, 2]);
  assert.strictEqual(ground.metrics.bottomNonGndTraceCount, 1);
  assert.strictEqual(ground.metrics.gndViaCount, 1);
  const via = audit.rules.find((rule) => rule.id === 'pcb_via_reliability');
  assert.strictEqual(via.status, 'pass');
  assert.ok(via.metrics.powerViaDetails.some((item) => item.net === 'GND' && item.count === 1 && item.minRing === 6));
  const md = report.renderReport({
    mode: 'inspect', ok: true, stage: 'complete', runId: 'power-review-test',
    beforeAudit: audit, afterAudit: audit, beforeSnapshot: snapshot, afterSnapshot: snapshot
  });
  assert.ok(md.includes('### 打样前关键复核摘要（自动汇总，不替代工程判断）'), '报告必须输出打样前关键复核摘要');
  assert.ok(md.includes('超 250mil 1 个') && md.includes('底层非 GND 走线 200mil'), '摘要必须引用实时指标');
  assert.ok(md.includes('必须人工复核') && md.includes('爬电距离'), '必须保留工程/安规人工复核边界');
});

// ---------- 汇总 ----------

test('CLI 安全：--help 输出用法且退出 0；未知参数与非法 --mode 以退出码 2 拒绝', () => {
  const { spawnSync } = require('child_process');
  const runPath = path.join(__dirname, '..', 'scripts', 'run.js');
  const help = spawnSync(process.execPath, [runPath, '--help'], { encoding: 'utf8' });
  assert.strictEqual(help.status, 0, '--help 必须退出 0: ' + help.stderr);
  assert.ok(/用法/.test(help.stdout) && /--mode/.test(help.stdout), '--help 必须输出去用法与 --mode 说明');
  const unknown = spawnSync(process.execPath, [runPath, 'dummy.eprj3', '--definitely-unknown-flag', 'x'], { encoding: 'utf8' });
  assert.strictEqual(unknown.status, 2, '未知参数必须退出 2');
  assert.ok(/未知参数/.test(unknown.stderr), '未知参数必须报错');
  const badMode = spawnSync(process.execPath, [runPath, 'dummy.eprj3', '--mode', 'nonsense'], { encoding: 'utf8' });
  assert.strictEqual(badMode.status, 2, '非法 --mode 必须退出 2');
  assert.ok(/不支持的 --mode/.test(badMode.stderr), '非法 --mode 必须报错');
});

test('模型兼容：--capabilities 输出机器可读能力清单且与 RUN_FLAGS 同源', () => {
  const { spawnSync } = require('child_process');
  const runPath = path.join(__dirname, '..', 'scripts', 'run.js');
  const res = spawnSync(process.execPath, [runPath, '--capabilities'], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, '--capabilities 必须退出 0: ' + res.stderr);
  const caps = JSON.parse(res.stdout);
  assert.strictEqual(caps.schema, 'jlc-eda-live/capabilities/1');
  assert.strictEqual(caps.protocol.modelAgnostic, true);
  assert.ok(caps.description && caps.description.zh && caps.description.en, '能力清单必须提供中英文描述');
  const runLib = require('../scripts/run.js');
  const flagNames = caps.flags.map((f) => f.name).sort();
  assert.deepStrictEqual(flagNames, [...runLib.RUN_FLAGS].sort(), '能力清单 flags 必须与 RUN_FLAGS 白名单完全一致');
  assert.ok(caps.flags.every((f) => typeof f.description === 'string' && f.description.length > 0), '每个参数必须有说明');
  for (const mode of ['inspect', 'preflight', 'modify', 'apply']) {
    assert.ok(caps.modes.some((item) => item.name === mode), '缺少模式 ' + mode);
  }
  assert.ok(caps.exitCodes['0'] && caps.exitCodes['1'] && caps.exitCodes['2'], '必须声明退出码 0/1/2');
  assert.ok(Array.isArray(caps.workflows) && caps.workflows.length >= 4, '必须提供可执行工作流模板');
  assert.ok(Array.isArray(caps.decisionPoints) && caps.decisionPoints.length >= 5, '必须声明模型决策点');
  assert.ok(caps.authorization && Array.isArray(caps.authorization.requiresExplicitUserAuthorization)
    && caps.authorization.requiresExplicitUserAuthorization.length >= 4, '必须声明显式授权边界');
  assert.ok(caps.nextSteps && caps.nextSteps.location && Array.isArray(caps.nextSteps.kinds), '必须声明 nextSteps 契约');
  assert.ok(caps.artifacts && Array.isArray(caps.artifacts.files) && caps.artifacts.files.some((f) => f.name === 'result.json'));
  assert.ok(/--capabilities/.test(runLib.RUN_USAGE), '--help 用法必须包含 --capabilities');
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  assert.ok((runSrc.match(/nextSteps: computeNextSteps\(state\)/g) || []).length >= 2, 'result.json 与 stdout 摘要都必须携带 nextSteps');
  const dir = fs.readFileSync(path.join(__dirname, '..', 'SKILL.md'), 'utf8');
  const fm = dir.slice(4, dir.indexOf('\n---', 4));
  const descLine = (fm.match(/^description:.*$/m) || [''])[0];
  assert.ok(descLine.length <= 1024, 'frontmatter description 必须 <= 1024 字符，当前 ' + descLine.length);
});

test('模型兼容：nextSteps 覆盖失败、标题栏候选选择、丝印续做、建议式开关与只读后续', () => {
  const runLib = require('../scripts/run.js');
  const base = {
    mode: 'modify',
    failures: [],
    projectInfo: { projectIndex: 'C:/proj/demo.eprj3' },
    artifactsDir: 'C:/out',
    artifacts: {},
    reportPath: 'C:/out/report.md',
    plan: null,
    beforeSnapshot: null,
    beforeAudit: null,
    preflight: null
  };
  const failureSteps = runLib.computeNextSteps(Object.assign({}, base, {
    failures: [{ stage: 'plan', message: 'boom' }]
  }));
  assert.strictEqual(failureSteps.length, 1);
  assert.strictEqual(failureSteps[0].id, 'resolve-failure');
  assert.strictEqual(failureSteps[0].kind, 'failure');
  assert.strictEqual(failureSteps[0].stage, 'plan');

  const state = Object.assign({}, base, {
    beforeSnapshot: {
      schematic: {
        pages: [{
          schematicName: 'S',
          name: 'P1',
          titleBlockGeometry: {
            status: 'manual',
            failureReasons: ['template-uncalibrated'],
            candidateTitleBlockBoxes: [
              { convention: 'positive-x/negative-y', insidePage: true, box: { minX: 460, minY: 13, maxX: 1160, maxY: 193 }, deviation: null },
              { convention: 'negative-x/positive-y', insidePage: false, box: { minX: -240, minY: 193, maxX: 460, maxY: 373 }, deviation: null }
            ]
          }
        }]
      }
    },
    plan: {
      skipped: [
        { target: 'silk-residual-deferred-next-run', evidence: { designator: 'C1' } },
        { target: 'silk-residual-dense-layout', evidence: { designator: 'J2' } }
      ],
      copperPourAdvice: { mode: 'advise', ready: true, net: 'GND', layers: [1, 2] },
      routingBeautify: { mode: 'advise', summary: { candidateCount: 2 } },
      pcbLayoutAdvice: { mode: 'advise', suggestionCount: 1 }
    }
  });
  const steps = runLib.computeNextSteps(state);
  const byId = Object.fromEntries(steps.map((s) => [s.id, s]));
  assert.ok(byId['title-block-convention-selection'], '应输出标题栏候选选择步骤');
  assert.deepStrictEqual(byId['title-block-convention-selection'].values, ['positive-x/negative-y'], '只列出页面内候选');
  assert.strictEqual(byId['title-block-convention-selection'].requiresModelDecision, true);
  assert.ok(/--title-block-model-convention/.test(byId['title-block-convention-selection'].command));
  assert.strictEqual(byId['continue-silk-iteration'].kind, 'rerun');
  assert.ok(/--mode modify/.test(byId['continue-silk-iteration'].command) && /demo\.eprj3/.test(byId['continue-silk-iteration'].command));
  assert.strictEqual(byId['dense-layout-decision'].requiresModelDecision, true);
  assert.strictEqual(byId['dense-layout-decision'].requiresUserAuthorization, true);
  assert.ok(byId['dense-layout-decision'].manifestPath.endsWith('layout-manifest.json'));
  for (const id of ['copper-pour-enable', 'routing-optimize-enable', 'layout-optimize-enable']) {
    assert.ok(byId[id], '缺少步骤 ' + id);
    assert.strictEqual(byId[id].kind, 'explicit-authorization');
    assert.strictEqual(byId[id].requiresUserAuthorization, true);
  }
  assert.ok(/--pcb-copper-pour on/.test(byId['copper-pour-enable'].command));
  assert.ok(/--pcb-routing-optimize auto/.test(byId['routing-optimize-enable'].command));
  assert.ok(/--pcb-layout-optimize/.test(byId['layout-optimize-enable'].command));

  // 2027-01-02（自动化闭环微调）：已授权的自动迭代在无回滚时自动续做下一批，并保留显式每轮上限
  const closedLoopState = Object.assign({}, base, {
    routingOptimizeMode: 'auto',
    layoutOptimizeMode: 'auto',
    designatorAlignMode: 'auto',
    boardFitMode: 'auto',
    maxRoutingRewrites: 5,
    maxLayoutSuggestions: 12,
    maxLayoutMoves: 3,
    maxLayoutDisplacementMil: 150,
    applyResult: { actions: [] },
    plan: {
      skipped: [
        { target: 'pcb.beautify_routing', evidence: { kind: 'routing-beautify-deferred', deferredCount: 4 } },
        { target: 'pcb.apply_layout_plan', evidence: { kind: 'pcb-layout-deferred', deferredCount: 2 } },
        { target: 'pcb.modify_attribute', evidence: { remainingCount: 3 } },
        { target: 'pcb.modify_board_outline', evidence: { kind: 'board-fit-deferred-geometry' } }
      ],
      routingBeautify: { mode: 'auto', summary: { candidateCount: 0 } },
      pcbLayoutAdvice: { mode: 'auto', suggestionCount: 5, deferredCount: 2 },
      copperPourAdvice: { mode: 'advise', ready: false }
    }
  });
  const loopSteps = runLib.computeNextSteps(closedLoopState);
  const loopById = Object.fromEntries(loopSteps.map((s) => [s.id, s]));
  for (const [id, count] of [['continue-routing-optimize', 4], ['continue-layout-optimization', 2], ['continue-designator-align', 3]]) {
    assert.ok(loopById[id], '缺少自动续做步骤 ' + id);
    assert.strictEqual(loopById[id].kind, 'rerun');
    assert.strictEqual(loopById[id].requiresUserAuthorization, false);
    assert.strictEqual(loopById[id].requiresModelDecision, false);
    assert.strictEqual(loopById[id].deferredCount, count);
    assert.ok(/--mode modify/.test(loopById[id].command));
  }
  assert.ok(loopById['continue-board-fit'] && loopById['continue-board-fit'].kind === 'rerun', '延迟板框适配应输出自动续做步骤');
  assert.ok(/--pcb-routing-optimize auto/.test(loopById['continue-routing-optimize'].command), '续做命令必须保留显式 routing auto 授权');
  assert.ok(/--pcb-layout-optimize auto/.test(loopById['continue-layout-optimization'].command), '续做命令必须保留显式 layout auto 授权');
  assert.ok(/--pcb-board-fit auto/.test(loopById['continue-board-fit'].command), '续做命令必须保留显式 board-fit auto 授权');
  assert.ok(/--routing-rewrites-per-run 5/.test(loopById['continue-routing-optimize'].command), '续做命令必须保留显式每轮上限');
  assert.ok(/--layout-moves-max 3/.test(loopById['continue-layout-optimization'].command), '续做命令必须保留显式布局移动上限');
  assert.ok(/--layout-max-displacement-mil 150/.test(loopById['continue-layout-optimization'].command), '续做命令必须保留显式布局位移上限');
  assert.ok(!/--layout-suggestions-max/.test(loopById['continue-layout-optimization'].command), '默认上限无需写入重跑命令');
  const loopIds = ['continue-routing-optimize', 'continue-layout-optimization', 'continue-designator-align', 'continue-board-fit'];
  const rolledLoop = runLib.computeNextSteps(Object.assign({}, closedLoopState, {
    applyResult: { actions: [{ rolledBack: true }] }
  }));
  assert.ok(!rolledLoop.some((s) => loopIds.includes(s.id)), '上一轮发生回滚时不得自动重跑同一批动作');
  for (const failedAction of [
    { isolatedFailure: true }, { skipped: true }, { ok: false }, { status: 'failed' },
    { readbackValid: false }, { failureStage: 'execute' }, { error: 'apply failed' }
  ]) {
    const unsafeLoop = runLib.computeNextSteps(Object.assign({}, closedLoopState, {
      applyResult: { actions: [failedAction] }
    }));
    assert.ok(!unsafeLoop.some((s) => loopIds.includes(s.id)), '上一轮存在失败动作时必须停止自动续做: ' + JSON.stringify(failedAction));
  }
  // 2027-01-02 修复：严格同轮清线重布会产出 routing-beautify-deferred-reroute（无 deferredCount 字段时按 candidates 计数）
  const rerouteLoopState = Object.assign({}, closedLoopState, {
    plan: {
      skipped: [{
        target: 'pcb.beautify_routing',
        evidence: { kind: 'routing-beautify-deferred-reroute', candidates: [{ net: 'N1' }, { net: 'GND' }, { net: 'VCC' }] }
      }],
      routingBeautify: { mode: 'auto', summary: { candidateCount: 3 } },
      copperPourAdvice: { mode: 'advise', ready: false }
    }
  });
  const rerouteLoop = runLib.computeNextSteps(rerouteLoopState);
  const rerouteStep = rerouteLoop.find((s) => s.id === 'continue-routing-optimize');
  assert.ok(rerouteStep && rerouteStep.kind === 'rerun' && rerouteStep.deferredCount === 3, '布局/板框同轮顺延的走线候选必须产出自动续做步骤');
  assert.ok(/--pcb-routing-optimize auto/.test(rerouteStep.command), '顺延续做命令必须保留显式 routing auto 授权');

  const inspectState = Object.assign({}, base, {
    mode: 'inspect',
    beforeAudit: { summary: { statusCounts: { error: 1, warning: 3 } } }
  });
  const inspectSteps = runLib.computeNextSteps(inspectState);
  assert.strictEqual(inspectSteps.length, 1);
  assert.strictEqual(inspectSteps[0].id, 'guarded-modify-available');
  assert.strictEqual(inspectSteps[0].requiresUserAuthorization, true);

  const preflightState = Object.assign({}, base, {
    mode: 'preflight',
    preflight: { readyForRealExecution: true }
  });
  const preflightSteps = runLib.computeNextSteps(preflightState);
  assert.strictEqual(preflightSteps.length, 1);
  assert.strictEqual(preflightSteps[0].id, 'execute-guarded-modify');
  assert.ok(/--mode modify/.test(preflightSteps[0].command));

  const clean = runLib.computeNextSteps(Object.assign({}, base, {
    plan: {
      skipped: [],
      copperPourAdvice: { mode: 'advise', ready: false },
      routingBeautify: { mode: 'advise', summary: { candidateCount: 0 } },
      pcbLayoutAdvice: { mode: 'advise', suggestionCount: 0 }
    }
  }));
  assert.deepStrictEqual(clean, [], '无后续时应为空数组');
});

test('模型兼容：跨模型入口文件完整、SKILL frontmatter 合规、CLI 查找去本机硬编码', () => {
  const root = path.join(__dirname, '..');
  const skill = fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8');
  assert.ok(/^---\r?\n/.test(skill), 'SKILL.md 必须以 YAML frontmatter 开头');
  const fmEnd = skill.indexOf('\n---', 4);
  assert.ok(fmEnd > 0, 'SKILL.md frontmatter 未闭合');
  const fm = skill.slice(4, fmEnd);
  for (const key of ['name:', 'description:', 'license:', 'compatibility:', 'metadata:']) {
    assert.ok(fm.includes(key), 'frontmatter 缺少 ' + key);
  }
  assert.ok(/^name: jlc-eda-live\s*$/m.test(fm), 'name 必须为 jlc-eda-live');
  assert.ok(/JLCEDA|EasyEDA/.test(fm), 'description/compatibility 应包含硬件与工具关键词');
  assert.ok(/跨模型|模型无关|Model-Agnostic|Agent 兼容/i.test(skill), 'SKILL.md 必须说明跨模型兼容契约');
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.ok(agents.includes('SKILL.md') && agents.includes('--capabilities') && agents.includes('references/agent-protocol.md'), 'AGENTS.md 必须指向规范入口与能力清单');
  const protocol = fs.readFileSync(path.join(root, 'references', 'agent-protocol.md'), 'utf8');
  for (const key of ['jlc-eda-live/capabilities/1', 'nextSteps', 'requiresUserAuthorization', 'jlc-eda-live/pcb-layout-plan/v1']) {
    assert.ok(protocol.includes(key), 'agent-protocol.md 缺少 ' + key);
  }
  const jlcSrc = fs.readFileSync(path.join(root, 'scripts', 'jlc.js'), 'utf8');
  assert.ok(!jlcSrc.includes('新安装软件'), '不得硬编码个人本机 CLI 路径');
  assert.ok(jlcSrc.includes('JLC_EDA_CLI'), '必须支持通用环境变量 JLC_EDA_CLI');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(/^1\.\d+\.\d+$/.test(pkg.version), 'package.json 版本号格式异常');
  assert.ok(skill.includes(`version: "${pkg.version}"`), 'SKILL.md metadata.version 必须与 package.json 一致');
});

test('鲁棒性：schema 正确但集合/meta 缺失的残缺快照不崩（审计 41 条规则、计划无 TypeError）', () => {
  const auditLib = require('../scripts/audit.js');
  const planLib = require('../scripts/plan.js');
  const minimal = { schema: 'jlc-eda-live/snapshot/1', schematic: {}, pcb: {} };
  const audit = auditLib.auditSnapshot(minimal);
  assert.strictEqual(audit.rules.length, 41, '残缺快照仍应输出 41 条规则');
  assert.ok(audit.rules.every((rule) => rule && rule.id));
  let planError = null;
  try { planLib.buildPlan({ snapshot: minimal, audit }); } catch (error) { planError = error; }
  assert.ok(!(planError && planError instanceof TypeError), '残缺快照不应触发 TypeError: ' + (planError && planError.message));
});

test('安全：sch 目录为 junction/符号链接指向工程外时按越界拒绝读取', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-junction-'));
  const projectRoot = path.join(base, 'proj');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(outside, 'Schematic1'), { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.writeFileSync(path.join(outside, 'Schematic1', 'P1.esch2'), builder.loadRealSample());
  try {
    fs.symlinkSync(outside, path.join(projectRoot, 'sch'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    fs.rmSync(base, { recursive: true, force: true });
    throw new TestSkip('当前环境不支持创建目录联接/符号链接');
  }
  const result = tb.classifyPageTitleBlock(drillPage(), { projectRoot, calibration: null });
  fs.rmSync(base, { recursive: true, force: true });
  assert.ok((result.failureReasons || []).includes('page-source-outside-project'), '必须按越界拒绝: ' + JSON.stringify(result.failureReasons));
  assert.notStrictEqual(result.status, 'ready');
});

test('布线整洁度：微倒角绕行链被识别并可重写为更短、更少弯的 45°/90° 梯形路径', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const pcb = {
    boardBounds: { minX: -100, minY: -100, maxX: 700, maxY: 500 },
    components: [],
    vias: [],
    pads: [
      { PrimitiveId: 'pad-a', Net: 'GND', Layer: 1, X: 0, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-b', Net: 'GND', Layer: 1, X: 303.5, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-foreign', Net: 'VCC', Layer: 1, X: 151.75, Y: 100, Pad: ['RECT', 30, 30], Rotation: 0 }
    ],
    lines: [
      { PrimitiveId: 'l1', Net: 'GND', Layer: 1, StartX: 0, StartY: 100, EndX: 0, EndY: 150, LineWidth: 10 },
      { PrimitiveId: 'l2', Net: 'GND', Layer: 1, StartX: 0, StartY: 150, EndX: 3.5, EndY: 153.5, LineWidth: 10 },
      { PrimitiveId: 'l3', Net: 'GND', Layer: 1, StartX: 3.5, StartY: 153.5, EndX: 300, EndY: 153.5, LineWidth: 10 },
      { PrimitiveId: 'l4', Net: 'GND', Layer: 1, StartX: 300, StartY: 153.5, EndX: 303.5, EndY: 150, LineWidth: 10 },
      { PrimitiveId: 'l5', Net: 'GND', Layer: 1, StartX: 303.5, StartY: 150, EndX: 303.5, EndY: 100, LineWidth: 10 }
    ]
  };
  const analysis = routingOpt.analyzeRouting(pcb, { maxRewrites: 12 });
  assert.strictEqual(analysis.lineCount, 5);
  assert.ok(analysis.bendCounts.bends >= 4, '识别微倒角带来的几何弯折: ' + JSON.stringify(analysis.bendCounts));
  assert.ok(analysis.unnecessaryBendCount >= 4, '微倒角直角绕行应计为不必要弯折');
  const plan = routingOpt.planRoutingBeautify(pcb, { mode: 'auto', maxRewrites: 12 });
  assert.ok(plan.candidates.length >= 1, '应找到安全精简候选: ' + JSON.stringify(plan.skippedReasons));
  const cand = plan.candidates[0];
  assert.ok(cand.metrics.newLength < cand.metrics.oldLength, '新路径应更短');
  assert.strictEqual(cand.metrics.newBends, 2, '梯形 45° 路径应只有 2 个弯');
  assert.ok(cand.metrics.oldBends > cand.metrics.newBends, '弯折应减少');
  assert.ok(cand.createLines.every((seg) => routingOpt.isOctilinearSegment(seg.startX, seg.startY, seg.endX, seg.endY, 0.05)), '新线段必须全部 45°/90°');
  assert.ok(Math.abs(cand.createLines[0].startX - 0) < 1e-6 && Math.abs(cand.createLines[cand.createLines.length - 1].endX - 303.5) < 1e-6, '保留两端锚点坐标');
  const corridor = cand.createLines.some((seg) => Math.abs(seg.startY - 153.5) < 0.01 && Math.abs(seg.endY - 153.5) < 0.01);
  assert.ok(corridor, '应沿原走廊 y=153.5 做 45° 梯形斜切而不是穿过异网焊盘');
  // 2027-01-02 闭环修复：布局/板框同轮清线重布会把可精简候选顺延为 routing-beautify-deferred-reroute，
  // 必须记录 deferredCount 并产出自动续做 rerun 步骤。
  const planLib = require('../scripts/plan.js');
  const runLib = require('../scripts/run.js');
  const routed = planLib.buildRoutingBeautifyActions({ pcb, routingOptimizeMode: 'auto', suppressedByReroute: true });
  assert.strictEqual(routed.actions.length, 0, '同轮重布时不得基于旧线 ID 生成走线精简动作');
  const routedSkip = routed.skipped.find((s) => s.evidence && s.evidence.kind === 'routing-beautify-deferred-reroute');
  assert.ok(routedSkip && routedSkip.evidence.deferredCount >= 1 && routedSkip.evidence.deferredCount >= routedSkip.evidence.candidates.length, '走线顺延证据必须记录 deferredCount 且不小于截断后的候选列表长度');
  const routedLoopState = {
    mode: 'modify',
    projectInfo: { projectIndex: 'C:/tmp/layout-loop.eprj3' },
    routingOptimizeMode: 'auto',
    layoutOptimizeMode: 'auto',
    designatorAlignMode: 'auto',
    boardFitMode: 'advise',
    copperPourMode: 'advise',
    applyResult: { actions: [{ type: 'pcb.apply_layout_plan', rolledBack: false, readbackValid: true, failureStage: null, error: null }] },
    failures: [],
    plan: { skipped: routed.skipped, routingBeautify: routed.routingBeautify, copperPourAdvice: { mode: 'advise', ready: false } }
  };
  const routedLoopSteps = runLib.computeNextSteps(routedLoopState);
  const routedContinue = routedLoopSteps.find((s) => s.id === 'continue-routing-optimize');
  assert.ok(routedContinue && routedContinue.kind === 'rerun' && routedContinue.deferredCount === routedSkip.evidence.deferredCount, '布局同轮顺延的真实走线候选必须自动续做');
  assert.ok(/--pcb-routing-optimize auto/.test(routedContinue.command), '真实顺延续做命令必须保留显式 routing auto 授权');
});

test('布线整洁度：<2mil 微短段倒角形成的“近似直角”可被识别并加宽为安全 45° 倒角候选', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  // 水平段 → 0.707mil 的 45° 微倒角 → 垂直段，视觉上是直角；对角走廊被异网焊盘阻挡，只能局部加宽倒角。
  const pcb = {
    boardBounds: { minX: -50, minY: -50, maxX: 200, maxY: 150 },
    components: [],
    vias: [],
    pads: [
      { PrimitiveId: 'pad-a', Net: 'SIG', Layer: 1, X: 0, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-b', Net: 'SIG', Layer: 1, X: 100, Y: 0, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-block', Net: 'VCC', Layer: 1, X: 50, Y: 50, Pad: ['RECT', 30, 30], Rotation: 0 }
    ],
    lines: [
      { PrimitiveId: 'l1', Net: 'SIG', Layer: 1, StartX: 0, StartY: 100, EndX: 99.5, EndY: 100, LineWidth: 10 },
      { PrimitiveId: 'l2', Net: 'SIG', Layer: 1, StartX: 99.5, StartY: 100, EndX: 100, EndY: 99.5, LineWidth: 10 },
      { PrimitiveId: 'l3', Net: 'SIG', Layer: 1, StartX: 100, StartY: 99.5, EndX: 100, EndY: 0, LineWidth: 10 }
    ]
  };
  const analysis = routingOpt.analyzeRouting(pcb, { maxRewrites: 12 });
  assert.strictEqual(analysis.microSegmentCount, 1, '应识别 1 条 <2mil 微短段');
  assert.strictEqual(analysis.pseudoRightAngleCornerCount, 1, '应识别近似直角拐角: ' + JSON.stringify(analysis.pseudoRightAngleSamples));
  const sample = analysis.pseudoRightAngleSamples[0];
  assert.ok(sample && sample.net === 'SIG' && Math.abs(sample.turnAngleDeg - 90) <= 1 && sample.microLengthMil < 2, '近似直角样本应含网络/夹角/微短段长度: ' + JSON.stringify(sample));
  const plan = routingOpt.planRoutingBeautify(pcb, { mode: 'auto', maxRewrites: 12 });
  assert.ok(plan.candidates.length >= 1, '应生成微短段倒角加宽候选: ' + JSON.stringify(plan.skippedReasons));
  const cand = plan.candidates[0];
  assert.ok(cand.reasons.includes('removed-micro-segment') && cand.reasons.includes('shorter'), '候选应消除微短段且净长度不增加: ' + JSON.stringify(cand.reasons));
  assert.strictEqual(cand.toPolyline.length, 4, '新折线应为水平+45°倒角+垂直（4 点）: ' + JSON.stringify(cand.toPolyline));
  assert.ok(cand.toPolyline.every((p) => p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100), '加宽倒角应留在原走廊内');
  const segLens = cand.createLines.map((seg) => Math.hypot(seg.endX - seg.startX, seg.endY - seg.startY));
  assert.ok(segLens.every((len) => len >= 2), '新折线不得产生 <2mil 微短段: ' + JSON.stringify(segLens));
  assert.ok(cand.createLines.every((seg) => routingOpt.isOctilinearSegment(seg.startX, seg.startY, seg.endX, seg.endY, 0.05)), '新线段必须全部 45°/90°');
  const diag = cand.createLines.find((seg) => Math.abs(Math.abs(seg.endX - seg.startX) - Math.abs(seg.endY - seg.startY)) < 0.05 && Math.abs(seg.endX - seg.startX) > 0.05);
  assert.ok(diag && Math.hypot(diag.endX - diag.startX, diag.endY - diag.startY) >= 4, '应有明显加宽的 45° 倒角段而不是 1~2mil 微倒角');
  const routingSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'routing-opt.js'), 'utf8');
  const auditSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'audit.js'), 'utf8');
  const applySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  assert.ok(routingSrc.includes('chamferWidenCandidates') && routingSrc.includes('detectMicroChamferCorners'), 'routing-opt.js 必须具备微短段倒角加宽候选与近似直角检测');
  assert.ok(auditSrc.includes('pseudoRightAngleCornerCount') && auditSrc.includes('近似直角拐角'), 'audit.js 必须在 pcb_routing_clean 中如实输出近似直角拐角证据');
  assert.ok(applySrc.includes('pseudoRightAngleCount') && applySrc.includes('baselinePseudoRightAngleCount') && applySrc.includes('cornerArtifactIncreased'), 'apply-plan.js 质量门禁必须记录微短段/近似直角相对基线变化');
});

test('布线精简：pcb.beautify_routing 合法动作通过 validatePlan，非法 45°/变长/改锚点/锁定线被拒绝', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const planLib = require('../scripts/plan.js');
  const pcb = {
    boardBounds: { minX: -100, minY: -100, maxX: 700, maxY: 500 },
    components: [], vias: [],
    pads: [
      { PrimitiveId: 'pad-a', Net: 'GND', Layer: 1, X: 0, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-b', Net: 'GND', Layer: 1, X: 303.5, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-foreign', Net: 'VCC', Layer: 1, X: 151.75, Y: 100, Pad: ['RECT', 30, 30], Rotation: 0 }
    ],
    lines: [
      { PrimitiveId: 'l1', Net: 'GND', Layer: 1, StartX: 0, StartY: 100, EndX: 0, EndY: 150, LineWidth: 10 },
      { PrimitiveId: 'l2', Net: 'GND', Layer: 1, StartX: 0, StartY: 150, EndX: 3.5, EndY: 153.5, LineWidth: 10 },
      { PrimitiveId: 'l3', Net: 'GND', Layer: 1, StartX: 3.5, StartY: 153.5, EndX: 300, EndY: 153.5, LineWidth: 10 },
      { PrimitiveId: 'l4', Net: 'GND', Layer: 1, StartX: 300, StartY: 153.5, EndX: 303.5, EndY: 150, LineWidth: 10 },
      { PrimitiveId: 'l5', Net: 'GND', Layer: 1, StartX: 303.5, StartY: 150, EndX: 303.5, EndY: 100, LineWidth: 10 }
    ]
  };
  const snapshot = { schema: 'jlc-eda-live/snapshot/1', meta: { project: { projectId: 'pid-routing-test' } }, schematic: {}, pcb };
  const built = planLib.buildRoutingBeautifyActions({ snapshot, pcb, routingOptimizeMode: 'auto', maxRoutingRewrites: 6 });
  assert.ok(built.actions.length >= 1, 'builder 应生成精简动作');
  built.actions.forEach((action, index) => { action.id = `ACT-${String(index + 1).padStart(3, '0')}`; });
  const basePlan = { schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-routing-test' }, actions: built.actions };
  assert.deepStrictEqual(planLib.validatePlan(basePlan, snapshot), [], '合法精简动作应通过校验');
  assert.ok(built.routingBeautify && built.routingBeautify.summary.candidateCount >= 1);
  const clonePlan = (mutate) => {
    const clone = JSON.parse(JSON.stringify(basePlan));
    mutate(clone.actions[0]);
    return planLib.validatePlan(clone, snapshot);
  };
  assert.ok(clonePlan((a) => { a.params.createLines[0] = { startX: 0, startY: 100, endX: 100, endY: 60 }; }).some((e) => /不是水平\/垂直\/45°/.test(e)), '非 45° 线段必须拒绝');
  assert.ok(clonePlan((a) => {
    a.params.createLines = [
      { startX: 0, startY: 100, endX: 0, endY: 300 },
      { startX: 0, startY: 300, endX: 303.5, endY: 300 },
      { startX: 303.5, startY: 300, endX: 303.5, endY: 100 }
    ];
    a.params.anchors = { start: { x: 0, y: 300 }, end: { x: 303.5, y: 300 } };
  }).length > 0, '变长或改锚点的折线必须拒绝');
  assert.ok(clonePlan((a) => { a.params.anchors = { start: { x: 0, y: 100 }, end: { x: 500, y: 100 } }; }).some((e) => /anchors|端点/.test(e)), '声明锚点与折线端点不一致必须拒绝');
  const lockedSnap = JSON.parse(JSON.stringify(snapshot));
  lockedSnap.pcb.lines[0].PrimitiveLock = true;
  if (built.actions[0].params.removeLineIds.includes('l1')) {
    assert.ok(planLib.validatePlan(basePlan, lockedSnap).some((e) => /已锁定/.test(e)), '锁定走线禁止精简');
  }
  const advise = planLib.buildRoutingBeautifyActions({ snapshot, pcb, routingOptimizeMode: 'advise' });
  assert.strictEqual(advise.actions.length, 0, 'advise 模式不生成动作');
  assert.ok(advise.skipped.some((s) => s.evidence && s.evidence.kind === 'routing-beautify-advice'), 'advise 模式输出建议项');
  const off = planLib.buildRoutingBeautifyActions({ snapshot, pcb, routingOptimizeMode: 'off' });
  assert.strictEqual(off.actions.length, 0);
  assert.strictEqual(off.routingBeautify.mode, 'off');
});

test('布线精简：审计规则 pcb_routing_clean 自动给出几何指标/候选/穿越干扰，源码守卫执行与回读', () => {
  const auditLib = require('../scripts/audit.js');
  const routingOpt = require('../scripts/routing-opt.js');
  const pcb = {
    boardBounds: { minX: -100, minY: -100, maxX: 700, maxY: 500 },
    components: [{ PrimitiveId: 'C1', Designator: 'U1', X: 151.75, Y: 100, PrimitiveLock: false, Pads: [] }],
    componentPins: { C1: [{ ParentComponentPrimitiveId: 'C1', PrimitiveId: 'pad-foreign' }] },
    vias: [],
    pads: [
      { PrimitiveId: 'pad-a', Net: 'GND', Layer: 1, X: 0, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-b', Net: 'GND', Layer: 1, X: 303.5, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-foreign', Net: 'VCC', Layer: 1, X: 151.75, Y: 100, Pad: ['RECT', 30, 30], Rotation: 0 }
    ],
    lines: [
      { PrimitiveId: 'l1', Net: 'GND', Layer: 1, StartX: 0, StartY: 100, EndX: 0, EndY: 150, LineWidth: 10 },
      { PrimitiveId: 'l2', Net: 'GND', Layer: 1, StartX: 0, StartY: 150, EndX: 3.5, EndY: 153.5, LineWidth: 10 },
      { PrimitiveId: 'l3', Net: 'GND', Layer: 1, StartX: 3.5, StartY: 153.5, EndX: 300, EndY: 153.5, LineWidth: 10 },
      { PrimitiveId: 'l4', Net: 'GND', Layer: 1, StartX: 300, StartY: 153.5, EndX: 303.5, EndY: 150, LineWidth: 10 },
      { PrimitiveId: 'l5', Net: 'GND', Layer: 1, StartX: 303.5, StartY: 150, EndX: 303.5, EndY: 100, LineWidth: 10 }
    ]
  };
  const existing = pcb.lines.length;
  // 异网 VCC 走线穿过 U1 焊盘/本体盒，用于验证走线-器件干扰统计
  pcb.lines.push({ PrimitiveId: 'lx', Net: 'BAT', Layer: 1, StartX: 140, StartY: 90, EndX: 165, EndY: 110, LineWidth: 10 });
  const audit = auditLib.auditSnapshot({ schema: 'jlc-eda-live/snapshot/1', meta: { project: { projectId: 'pid-routing-audit' } }, schematic: {}, pcb });
  const rule = audit.rules.find((r) => r.id === 'pcb_routing_clean');
  assert.ok(rule, '必须存在 pcb_routing_clean 规则');
  assert.strictEqual(rule.actionType, '自动检测');
  assert.strictEqual(rule.status, 'warning');
  assert.ok(rule.metrics.unnecessaryBendCount >= 4, '应统计不必要弯折');
  assert.ok(rule.metrics.beautifyCandidateCount >= 1, '应统计可安全精简候选');
  assert.ok(rule.metrics.traceComponentInterferenceCount >= 1, '应统计异网走线穿越器件本体');
  assert.strictEqual(audit.rules.length, 41, '规则总数保持 41 条');
  const straightPcb = {
    boardBounds: { minX: -100, minY: -100, maxX: 700, maxY: 500 },
    components: [], vias: [],
    pads: [
      { PrimitiveId: 'pa', Net: 'N', Layer: 1, X: 10, Y: 10, Pad: ['RECT', 10, 10], Rotation: 0 },
      { PrimitiveId: 'pb', Net: 'N', Layer: 1, X: 200, Y: 10, Pad: ['RECT', 10, 10], Rotation: 0 }
    ],
    lines: [{ PrimitiveId: 'll', Net: 'N', Layer: 1, StartX: 10, StartY: 10, EndX: 200, EndY: 10, LineWidth: 10 }]
  };
  const cleanAudit = auditLib.auditSnapshot({ schema: 'jlc-eda-live/snapshot/1', schematic: {}, pcb: straightPcb });
  const cleanRule = cleanAudit.rules.find((r) => r.id === 'pcb_routing_clean');
  assert.strictEqual(cleanRule.status, 'pass', '直线无碰撞无干扰应判 pass: ' + JSON.stringify(cleanRule.metrics));
  // 源码守卫：执行端事务/门禁回滚、回读按几何覆盖、报告章节、autoRouting 45° 选项
  const applySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  assert.ok(applySrc.includes("action.type === 'pcb.beautify_routing'"), '执行端必须包含 pcb.beautify_routing 分支');
  assert.ok(/__pcbGateRollback|恢复旧走线|rollbackDeleteIds/.test(applySrc), '必须存在显式恢复旧走线逻辑');
  assert.ok(applySrc.includes("eda.pcb_Document.autoRouting({ cornerStyle: 0, optimization: 1 })"), 'autoRouting 必须显式 45° 选项');
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  assert.ok(applySrc.includes('__drcNewViolations') && applySrc.includes('__drcViolationSignatures'), '走线精简必须使用基线 DRC 增量门禁而非假设基线为 0');
  // 2027-01-01 回归：既有铺铜成品不会跟随新走线自动更新，必须在 DRC 门禁前与回滚后重建，否则新会话报 Track/Filled Region 重叠
  assert.ok(/async function __rebuildPcbPours[\s\S]{0,900}rebuildCopperRegion/.test(applySrc), '必须实现 __rebuildPcbPours 铺铜成品重建助手');
  const beautifyIdx = applySrc.lastIndexOf("action.type === 'pcb.beautify_routing'");
  const copperIdx = applySrc.indexOf("action.type === 'pcb.add_copper_pour'", beautifyIdx);
  const beautifyBranch = applySrc.slice(beautifyIdx, copperIdx > beautifyIdx ? copperIdx : beautifyIdx + 8000);
  assert.ok(beautifyBranch.includes('__rebuildPcbPours') && beautifyBranch.includes('postRestorePourRebuild'), '走线精简必须在 DRC 门禁前与回滚重建旧线后重建既有铺铜成品');
  // 2027-01-01 回归：未提交命令组内 DRC 会误判铺铜（提交后为 0），且失败路径遗留未提交组会丢弃后续动作保存
  const commitIdx = beautifyBranch.indexOf('commitCommandGroup(groupId)');
  const gateIdx = beautifyBranch.indexOf('drc = await eda.pcb_Drc.checkDetailed');
  assert.ok(commitIdx > 0 && gateIdx > commitIdx, '走线精简必须先提交命令组再执行最终 DRC 门禁');
  assert.ok(beautifyBranch.includes('beginCommandGroup(\'jlc-routing-beautify-rollback\')') && beautifyBranch.includes('rollbackCommandGroup'), '失败回滚必须关闭原命令组并在独立命令组内提交恢复改动');
  // 2027-01-01 回归：铺铜成品重建口径必须覆盖其它改变铜箔几何的动作与回滚路径（同一根因：新走线/焊盘与旧填充区重叠）
  const gateRollbackBlock = (applySrc.match(/async function __pcbGateRollback[\s\S]*?\r?\n}\r?\n/) || [''])[0];
  assert.ok(gateRollbackBlock.includes('__rebuildPcbPours'), '布局门禁回滚重布线后必须重建既有铺铜成品');
  const branchBetween = (startMarker, endMarker, startAt) => {
    const start = applySrc.indexOf(startMarker, startAt || 0);
    const end = start >= 0 ? applySrc.indexOf(endMarker, start) : -1;
    return start >= 0 ? applySrc.slice(start, end > start ? end : start + 9000) : '';
  };
  const execStart = applySrc.indexOf('async function __executeAction');
  const moveBranch = branchBetween("action.type === 'pcb.move_component'", "} else if (action.type === 'pcb.modify_silk')", execStart);
  assert.ok((moveBranch.match(/__rebuildPcbPours\(\)/g) || []).length >= 2, 'pcb.move_component 重布线后与回滚后都必须重建既有铺铜成品');
  const moveGateMatch = /(?:const|let) drc = await eda\.pcb_Drc\.checkDetailed/.exec(moveBranch);
  const moveGateIdx = moveGateMatch ? moveGateMatch.index : -1;
  assert.ok(moveGateIdx > 0 && moveBranch.indexOf('__rebuildPcbPours()') < moveGateIdx, 'move_component 必须在 DRC 门禁前重建铺铜');
  const silkBranch = branchBetween("action.type === 'pcb.modify_silk'", "} else if (action.type === 'pcb.modify_line')", execStart);
  assert.ok((silkBranch.match(/__rebuildPcbPours\(\)/g) || []).length >= 2, 'modify_silk 降级移动路径与回滚都必须重建既有铺铜成品');
  const relayoutBranch = branchBetween("action.type === 'pcb.auto_relayout'", "} else if (action.type === 'pcb.apply_layout_plan')", execStart);
  assert.ok(relayoutBranch.includes('postRestorePourRebuild') && (relayoutBranch.match(/__rebuildPcbPours\(\)/g) || []).length >= 2, 'auto_relayout 门禁前与回滚后必须重建既有铺铜成品');
  const layoutBranch = branchBetween("action.type === 'pcb.apply_layout_plan'", "} else if (action.type === 'pcb.modify_attribute')", execStart);
  assert.ok((layoutBranch.match(/__rebuildPcbPours\(\)/g) || []).length >= 1 && layoutBranch.includes('postRestorePourRebuild'), 'apply_layout_plan 门禁前与回滚必须重建既有铺铜成品');
  assert.ok(layoutBranch.indexOf('commitCommandGroup(groupId)') > 0 && layoutBranch.indexOf('commitCommandGroup(groupId)') < layoutBranch.indexOf('drc = await eda.pcb_Drc.checkDetailed'), 'apply_layout_plan 必须先提交命令组再做最终 DRC 门禁');
  assert.ok(runSrc.includes('drcNewViolations') && runSrc.includes('after.drc.newViolations'), '回读必须按相对基线新增违规校验');
  assert.ok(runSrc.includes('function readbackPcbBeautifyRouting'), 'run.js 必须有走线精简回读器');
  assert.ok(runSrc.includes("action.type === 'pcb.beautify_routing'"), 'readback 必须分派走线精简');
  assert.ok(runSrc.includes('pcb-layout-suggestion.json'), '必须落盘可回灌布局建议文件');
  const reportSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'report.js'), 'utf8');
  assert.ok(reportSrc.includes('renderRoutingOptimizeSection') && reportSrc.includes('布线整洁度、45° 精简与路由感知布局'), '报告必须输出走线精简与布局建议章节');
  assert.ok(routingOpt.normalizeRoutingOptimizeMode('advise') === 'advise' && routingOpt.normalizeLayoutOptimizeMode('on') === 'on' && routingOpt.normalizeLayoutOptimizeMode('auto') === 'auto');
  assert.strictEqual(routingOpt.normalizeRoutingOptimizeMode(), 'advise', '走线精简默认必须为 advise 建议模式');
  assert.strictEqual(routingOpt.normalizeLayoutOptimizeMode(), 'advise', '布局优化默认必须为 advise 建议模式');
  assert.strictEqual(routingOpt.normalizeRoutingOptimizeMode('unknown'), 'advise', '未知/缺省走线策略回退 advise');
  assert.ok(/routingOptimizeMode:\s*'advise'/.test(runSrc) && /layoutOptimizeMode:\s*'advise'/.test(runSrc), 'run.js 初始状态默认必须为 advise');
  assert.ok(/JLC_PCB_ROUTING_OPTIMIZE\s*\|\|\s*'advise'/.test(runSrc) && /JLC_PCB_LAYOUT_OPTIMIZE\s*\|\|\s*'advise'/.test(runSrc), '环境变量缺省也必须回退 advise');
  assert.strictEqual(existing, 5);
});

test('路由感知布局：非固定器件网格平移缩短 HPWL，固定连接器不移动且固定名单受 validatePlan 保护', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const planLib = require('../scripts/plan.js');
  const pcb = {
    boardBounds: { minX: -100, minY: -100, maxX: 700, maxY: 500 },
    components: [
      { PrimitiveId: 'C_J1', Designator: 'J1', X: 400, Y: 100, Footprint: { Name: 'HEADER' }, Pads: [] },
      { PrimitiveId: 'C_U1', Designator: 'U1', X: 100, Y: 100, Footprint: { Name: 'SOIC-4' }, Pads: [] }
    ],
    componentPins: {
      C_J1: [
        { ParentComponentPrimitiveId: 'C_J1', PrimitiveId: 'pad-j1-1' },
        { ParentComponentPrimitiveId: 'C_J1', PrimitiveId: 'pad-j1-2' }
      ],
      C_U1: [
        { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1-1' },
        { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1-2' }
      ]
    },
    pads: [
      { PrimitiveId: 'pad-j1-1', Net: 'SIG', Layer: 1, X: 400, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-j1-2', Net: 'GND', Layer: 1, X: 400, Y: 80, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-u1-1', Net: 'SIG', Layer: 1, X: 100, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-u1-2', Net: 'GND', Layer: 1, X: 100, Y: 80, Pad: ['RECT', 20, 20], Rotation: 0 }
    ],
    vias: [],
    lines: [{ PrimitiveId: 'l-vcc', Net: 'VCC', Layer: 1, StartX: 90, StartY: 88, EndX: 112, EndY: 112, LineWidth: 10 }]
  };
  const advice = routingOpt.optimizeLayout(pcb, { maxSuggestions: 8, maxDisplacementMil: 200 });
  assert.ok(advice.fixedDesignators.includes('J1'), '连接器 J1 必须列为固定锚点');
  assert.ok(!advice.suggestions.some((s) => s.designator === 'J1'), '固定连接器不得进入移动建议');
  const u1 = advice.suggestions.find((s) => s.designator === 'U1');
  assert.ok(u1, 'U1 应产生平移建议: ' + JSON.stringify(advice.suggestions));
  assert.ok(u1.to.x > u1.from.x, 'U1 应向 J1 方向平移以缩短 SIG/GND 连线');
  assert.ok(Math.abs(u1.to.x % 10) < 1e-6 || Math.abs((u1.to.x % 10) - 10) < 1e-6, '建议坐标应吸附 10mil 网格');
  assert.ok(u1.hpwlImprovementMil > 0 && u1.interferenceBefore >= 1, '应减少 HPWL 且识别异网穿越干扰');
  const snapshot = { schema: 'jlc-eda-live/snapshot/1', meta: { project: { projectId: 'pid-layout-test' } }, schematic: {}, pcb };
  const built = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'on', maxLayoutMoves: 1 });
  assert.ok(built.action && built.action.type === 'pcb.apply_layout_plan', 'on 模式应生成受控布局计划');
  assert.ok(built.action.params.fixedDesignators.includes('J1'), '布局动作必须携带固定锚点名单');
  built.action.id = 'ACT-001';
  const plan = { schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-layout-test' }, actions: [built.action] };
  assert.deepStrictEqual(planLib.validatePlan(plan, snapshot), [], '合法布局动作应通过校验');
  const badPlan = JSON.parse(JSON.stringify(plan));
  badPlan.actions[0].params.moves.push({ primitiveId: 'C_J1', designator: 'J1', x: 380, y: 100 });
  assert.ok(planLib.validatePlan(badPlan, snapshot).some((e) => /fixedDesignators/.test(e)), '移动固定锚点必须被 validatePlan 拒绝');
  const suggestionPlan = routingOpt.layoutSuggestionToPlan(advice);
  assert.strictEqual(suggestionPlan.schema, 'jlc-eda-live/pcb-layout-plan/v1');
  assert.ok(suggestionPlan.placements.some((p) => p.designator === 'U1'), '建议可回灌为 pcb-layout-plan/v1');
  const adviseBuilt = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'advise' });
  assert.strictEqual(adviseBuilt.action, null, 'advise 模式不生成布局动作');
  assert.ok(adviseBuilt.skipped.some((s) => s.evidence && s.evidence.kind === 'pcb-layout-advice'), 'advise 模式输出布局建议项');
  assert.ok(adviseBuilt.layoutAdvice.mode === 'advise');
  const autoBuilt = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'auto', maxLayoutMoves: 4 });
  assert.ok(autoBuilt.action && autoBuilt.action.type === 'pcb.apply_layout_plan', 'auto 默认模式应自动对异网走线穿越器件本体的器件生成安全布局动作');
  assert.ok(autoBuilt.action.params.moves.every((m) => m.designator !== 'J1'), 'auto 动作不得移动固定连接器');
  // 同计划存在清线重布动作时，走线精简应顺延而非基于旧线 ID 执行
  const routed = planLib.buildRoutingBeautifyActions({ snapshot, pcb, routingOptimizeMode: 'auto', suppressedByReroute: true });
  assert.strictEqual(routed.actions.length, 0, '清线重布同计划时不得生成走线精简动作');
  assert.ok(routed.skipped.some((s) => s.evidence && s.evidence.kind === 'routing-beautify-deferred-reroute') || routed.routingBeautify.suppressedByReroute === true);
});

test('走线遗留治理：同侧层干扰过滤、微短段护栏与共享焊盘锐角有界修复通过 validatePlan', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const planLib = require('../scripts/plan.js');
  const routingSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'routing-opt.js'), 'utf8');
  // 1) 干扰必须同侧铜层：顶层器件下穿过底层走线属正常双面板布线
  const compPcb = {
    boardBounds: { minX: -100, minY: -100, maxX: 700, maxY: 500 },
    components: [{ PrimitiveId: 'C_U1', Designator: 'U1', X: 150, Y: 100, Layer: 1, Footprint: { Name: 'SOIC-8' }, Pads: [] }],
    componentPins: { C_U1: [{ ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1' }] },
    pads: [{ PrimitiveId: 'pad-u1', Net: 'VCC', Layer: 1, X: 150, Y: 100, Pad: ['RECT', 30, 30], Rotation: 0 }],
    vias: [],
    lines: [{ PrimitiveId: 'lb', Net: 'BAT', Layer: 2, StartX: 140, StartY: 90, EndX: 165, EndY: 100, LineWidth: 10 }]
  };
  const bottomOnly = routingOpt.analyzeTraceComponentInterference(compPcb);
  assert.strictEqual(bottomOnly.crossingLineCount, 0, '底层走线从顶层器件下方穿过不得计为同侧穿越干扰: ' + JSON.stringify(bottomOnly));
  const autoLayout = planLib.buildPcbLayoutOptimize({ pcb: compPcb, layoutOptimizeMode: 'auto' });
  assert.strictEqual(autoLayout.action, null, '仅底层走线穿过顶层器件时布局 auto 不得生成自动移动');
  const sameSidePcb = JSON.parse(JSON.stringify(compPcb));
  sameSidePcb.lines.push({ PrimitiveId: 'lt', Net: 'BAT', Layer: 1, StartX: 140, StartY: 90, EndX: 165, EndY: 100, LineWidth: 10 });
  const sameSide = routingOpt.analyzeTraceComponentInterference(sameSidePcb);
  assert.strictEqual(sameSide.crossingLineCount, 1, '同层异网走线穿过器件本体仍应计为干扰');
  assert.strictEqual(sameSide.samples[0].bodyLayer, 1, '干扰样本应标记器件所在层');

  // 2) 微短段护栏：精简候选不得让 <2mil 微短段数量增加
  assert.ok(/m\.microSegments <= oldMetrics\.microSegments/.test(routingSrc), '精简候选必须拒绝新增微短段');

  // 3) 共享焊盘锐角修复：水平分支 + 45° 分支在焊盘形成 45° 锐角，允许 ≤40mil 有界长度增量重写为直角
  const acutePcb = {
    boardBounds: { minX: -100, minY: -100, maxX: 500, maxY: 300 },
    components: [], vias: [],
    pads: [
      { PrimitiveId: 'pad-j', Net: 'GND', Layer: 1, X: 100, Y: 100, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'pad-r', Net: 'GND', Layer: 1, X: 300, Y: 100, Pad: ['RECT', 10, 10], Rotation: 0 },
      { PrimitiveId: 'pad-u', Net: 'GND', Layer: 1, X: 200, Y: 50, Pad: ['RECT', 10, 10], Rotation: 0 }
    ],
    lines: [
      { PrimitiveId: 'lsib', Net: 'GND', Layer: 1, StartX: 100, StartY: 100, EndX: 300, EndY: 100, LineWidth: 10 },
      { PrimitiveId: 'lup', Net: 'GND', Layer: 1, StartX: 200, StartY: 50, EndX: 150, EndY: 50, LineWidth: 10 },
      { PrimitiveId: 'ldiag', Net: 'GND', Layer: 1, StartX: 150, StartY: 50, EndX: 100, EndY: 100, LineWidth: 10 }
    ]
  };
  const beforeStats = routingOpt.junctionStats(acutePcb.lines.map((l) => ({
    id: l.PrimitiveId, net: l.Net, layer: l.Layer, x1: l.StartX, y1: l.StartY, x2: l.EndX, y2: l.EndY
  })));
  assert.strictEqual(beforeStats.counts.acute, 1, '合成板应识别 1 个共享焊盘锐角');
  const acutePlan = routingOpt.planRoutingBeautify(acutePcb, { mode: 'auto', maxRewrites: 8 });
  const repair = acutePlan.candidates.find((c) => c.repairKind === 'acute-junction');
  assert.ok(repair, '应生成锐角修复候选: ' + JSON.stringify(acutePlan.summary));
  assert.ok(repair.metrics.lengthDeltaMil > 0 && repair.metrics.lengthDeltaMil <= routingOpt.ACUTE_REPAIR_MAX_EXTRA_MIL, '锐角修复长度增量必须有界');
  assert.ok(repair.createLines.every((s) => routingOpt.isOctilinearSegment(s.startX, s.startY, s.endX, s.endY, 0.05)), '锐角修复新线段仍须 45°/90°');
  const assessment = routingOpt.assessJunctionRepair(acutePcb, {
    net: repair.net, layer: repair.layer, lineWidth: repair.lineWidth,
    removeLineIds: repair.removeLineIds, createLines: repair.createLines
  });
  assert.ok(assessment.ok && assessment.after.acute === 0, '锐角修复后共享端点不得残留锐角: ' + JSON.stringify(assessment));
  const snapshot = { schema: 'jlc-eda-live/snapshot/1', meta: { project: { projectId: 'pid-acute-test' } }, schematic: {}, pcb: acutePcb };
  const built = planLib.buildRoutingBeautifyActions({ snapshot, pcb: acutePcb, routingOptimizeMode: 'auto', maxRoutingRewrites: 8 });
  assert.ok(built.actions.some((a) => a.params.junctionRepair === true), '锐角修复动作必须显式携带 junctionRepair=true');
  built.actions.forEach((a, i) => { a.id = `ACT-${String(i + 1).padStart(3, '0')}`; });
  const plan = { schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-acute-test' }, actions: built.actions };
  assert.deepStrictEqual(planLib.validatePlan(plan, snapshot), [], '锐角修复动作应通过 validatePlan');
  const noFlag = JSON.parse(JSON.stringify(plan));
  const repairAction = noFlag.actions.find((a) => a.params.junctionRepair === true);
  delete repairAction.params.junctionRepair;
  assert.ok(planLib.validatePlan(noFlag, snapshot).length > 0, '去掉 junctionRepair 标记后不得按锐角修复放行长度增量');
});

test('板框适配与散热过孔：保留布局收缩+圆角+铺铜重建动作通过 validatePlan；散热焊盘生成 GND 过孔阵列并受校验保护', () => {
  const planLib = require('../scripts/plan.js');
  const fs = require('fs');
  const path = require('path');
  const pcb = {
    boardBounds: { minX: 0, minY: 0, maxX: 1000, maxY: 600, width: 1000, height: 600 },
    polylines: [{
      PrimitiveId: 'outline-1',
      Layer: 11,
      LineWidth: 10,
      Polygon: { polygon: [0, 0, 'L', 0, 600, 1000, 600, 1000, 0, 0, 0] }
    }],
    components: [
      { PrimitiveId: 'compU3', Designator: 'U3', X: 500, Y: 300, Name: 'TP4056', Footprint: { name: 'ESOP-8_L4.9-W3.9-P1.27-LS6.0-BL-EP' }, Pads: [{ primitiveId: 'e9', net: 'GND', padNumber: '9' }] }
    ],
    componentPins: {
      compU3: [{ ParentComponentPrimitiveId: 'compU3', PrimitiveId: 'compU3e9' }]
    },
    pads: [
      { PrimitiveId: 'padA', Designator: 'R1', PadNumber: '1', Net: 'SIG', Layer: 1, X: 90, Y: 110, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'padB', Designator: 'R2', PadNumber: '1', Net: 'SIG', Layer: 1, X: 900, Y: 500, Pad: ['RECT', 20, 20], Rotation: 0 },
      { PrimitiveId: 'compU3e9', Designator: 'U3', PadNumber: '9', Net: 'GND', Layer: 1, X: 500, Y: 300, Pad: ['RECT', 120, 90], Rotation: 0 }
    ],
    vias: [],
    lines: [],
    pours: [{
      PrimitiveId: 'pour-1', Net: 'GND', Layer: 1, PourName: 'JLC-LIVE-GND-L1', PourFillMethod: 'solid',
      PreserveSilos: false, PourPriority: 1, LineWidth: 0.2,
      ComplexPolygon: { polygon: [0, 0, 'L', 0, 600, 1000, 600, 1000, 0, 0, 0] }
    }]
  };
  const audit = {
    schema: 'jlc-eda-live/audit/1',
    rules: [
      { id: 'pcb_drc', status: 'pass', metrics: { officialDrcViolationCount: 0, totalCount: 0 } },
      { id: 'pcb_heat_via', status: 'warning', metrics: { candidateCount: 1, insufficientCount: 1 } }
    ]
  };
  const snapshot = { schema: 'jlc-eda-live/snapshot/1', meta: { project: { projectId: 'pid-outline-test' } }, schematic: {}, pcb };

  // 默认 advise：只输出建议，不产生动作
  const advise = planLib.buildBoardFitActions({ snapshot, pcb, audit, boardFitMode: 'advise' });
  assert.strictEqual(advise.actions.length, 0, '板框适配默认 advise 不得生成动作');
  assert.strictEqual(advise.advice.mode, 'advise');
  assert.ok(advise.advice.actionRequired === true && advise.advice.shrink.total === 160, '应识别外缘留白收缩 160mil: ' + JSON.stringify(advise.advice.shrink));

  // auto：收缩边界 = 内容包围盒 + 安全边距，圆角受安全间距约束
  const built = planLib.buildBoardFitActions({ snapshot, pcb, audit, boardFitMode: 'auto', boardFitMarginMil: 50, boardCornerRadius: 100 });
  assert.strictEqual(built.actions.length, 1, 'auto 应生成 1 个板框动作');
  const outline = built.actions[0];
  assert.strictEqual(outline.type, 'pcb.modify_board_outline');
  assert.deepStrictEqual(outline.params.newBounds, { minX: 30, minY: 50, maxX: 960, maxY: 560, width: 930, height: 510 });
  assert.ok(outline.params.cornerRadius > 0 && outline.params.cornerRadius <= 100, '圆角应大于 0 且不超过请求值');
  assert.deepStrictEqual(outline.params.newPolygonSource.slice(0, 6), ['R', 30, 560, 930, 510, 0]);
  assert.strictEqual(outline.params.pours.length, 1, '既有铺铜记录必须随动作携带以按新轮廓重建');
  assert.strictEqual(outline.params.pours[0].pourName, 'JLC-LIVE-GND-L1');
  assert.deepStrictEqual(outline.params.pours[0].polygonSource, [0, 0, 'L', 0, 600, 1000, 600, 1000, 0, 0, 0]);
  assert.strictEqual(outline.params.pours[0].lineWidth, 10, '铺铜状态 LineWidth<1 时重建应回退 10mil');
  outline.id = 'ACT-001';

  // 散热过孔：默认 advise；auto 生成焊盘内 2×2 GND 过孔阵列
  const thermalAdvise = planLib.buildThermalViaActions({ snapshot, pcb, audit, thermalViaMode: 'advise' });
  assert.strictEqual(thermalAdvise.actions.length, 0, '散热过孔默认 advise 不得生成动作');
  assert.ok(thermalAdvise.advice.ready === true && thermalAdvise.advice.candidates[0].designator === 'U3');
  const thermal = planLib.buildThermalViaActions({ snapshot, pcb, audit, thermalViaMode: 'auto', thermalViasPerPad: 4 });
  assert.strictEqual(thermal.actions.length, 1, 'auto 应为 U3 焊盘生成 1 个散热过孔动作');
  const viaAction = thermal.actions[0];
  assert.strictEqual(viaAction.type, 'pcb.add_thermal_vias');
  assert.strictEqual(viaAction.params.vias.length, 4, '默认最多 4 孔应为 2×2 阵列');
  assert.strictEqual(viaAction.params.net, 'GND');
  for (const via of viaAction.params.vias) {
    assert.ok(via.diameter > via.holeDiameter && via.holeDiameter === 12 && via.diameter === 24, '过孔几何应沿用工程常见 12/24mil');
    assert.ok(via.x - via.diameter / 2 >= 440 + 4 && via.x + via.diameter / 2 <= 560 - 4, '过孔外缘必须在焊盘内并保持边距');
    assert.ok(via.y - via.diameter / 2 >= 255 + 4 && via.y + via.diameter / 2 <= 345 - 4, '过孔外缘必须在焊盘内并保持边距');
  }
  viaAction.id = 'ACT-002';

  // validatePlan：合法计划通过；越界/非板框铺铜/坏过孔被拒绝
  const plan = { schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-outline-test' }, actions: [outline, viaAction] };
  assert.deepStrictEqual(planLib.validatePlan(plan, snapshot), [], '合法板框+散热过孔动作应通过 validatePlan');

  const badExpand = JSON.parse(JSON.stringify(plan));
  badExpand.actions[0].params.newBounds = { minX: -10, minY: 0, maxX: 1000, maxY: 600, width: 1010, height: 600 };
  badExpand.actions[0].params.newPolygonSource = ['R', -10, 600, 1010, 600, 0, outline.params.cornerRadius];
  assert.ok(planLib.validatePlan(badExpand, snapshot).some((e) => /不得超出原板框/.test(e)), '放大板框必须被拒绝');
  const badSource = JSON.parse(JSON.stringify(plan));
  badSource.actions[0].params.newPolygonSource = [0, 0, 'L', 0, 600, 1000, 600, 1000, 0, 0, 0];
  assert.ok(planLib.validatePlan(badSource, snapshot).some((e) => /newPolygonSource/.test(e)), '新多边形与 newBounds 不一致必须被拒绝');
  const badPour = JSON.parse(JSON.stringify(plan));
  badPour.actions[0].params.pours[0].polygonSource = ['R', 100, 500, 200, 200, 0, 20];
  assert.ok(planLib.validatePlan(badPour, snapshot).some((e) => /铺铜|polygonSource/.test(e)), '非板框形状的自定义铺铜必须拒绝自动改板框');
  const badVia = JSON.parse(JSON.stringify(plan));
  badVia.actions[1].params.vias[0].x = 442;
  assert.ok(planLib.validatePlan(badVia, snapshot).some((e) => /超出目标散热焊盘/.test(e)), '过孔外缘超出焊盘必须被拒绝');
  const badViaNet = JSON.parse(JSON.stringify(plan));
  badViaNet.actions[1].params.net = 'VBUS';
  assert.ok(planLib.validatePlan(badViaNet, snapshot).some((e) => /网络/.test(e)), '网络不匹配必须被拒绝');

  // 同计划存在几何修改动作时板框修改应顺延；DRC 未通过时阻断
  const deferred = planLib.buildBoardFitActions({ snapshot, pcb, audit, boardFitMode: 'auto', deferredByOtherActions: true, deferredActionTypes: ['pcb.move_component'] });
  assert.strictEqual(deferred.actions.length, 0, '存在其他几何动作时板框修改应顺延');
  assert.ok(deferred.advice.deferred === true);
  const badDrcAudit = { rules: [{ id: 'pcb_drc', status: 'error', metrics: { totalCount: 2 } }] };
  const blocked = planLib.buildBoardFitActions({ snapshot, pcb, audit: badDrcAudit, boardFitMode: 'auto' });
  assert.strictEqual(blocked.actions.length, 0, '基线 DRC 非 0 时不得改板框');
  assert.ok(blocked.advice.blockers.some((b) => /DRC/.test(b)));

  // 已为圆角且无需收缩时幂等：R 源解析 bounds 正确
  const roundedPcb = JSON.parse(JSON.stringify(pcb));
  roundedPcb.polylines[0].Polygon.polygon = outline.params.newPolygonSource;
  roundedPcb.boardBounds = { minX: 30, minY: 50, maxX: 960, maxY: 560, width: 930, height: 510 };
  const roundedParsed = planLib.parseOutlineSource(outline.params.newPolygonSource);
  assert.strictEqual(roundedParsed.kind, 'rounded-rect');
  assert.strictEqual(roundedParsed.cornerRadius, outline.params.cornerRadius);
  assert.ok(Math.abs(roundedParsed.bounds.maxY - 560) < 1e-6 && Math.abs(roundedParsed.bounds.minY - 50) < 1e-6, 'R 源 bounds 必须按 top=maxY 解析');
  const repeat = planLib.buildBoardFitActions({ snapshot: { schema: snapshot.schema, meta: snapshot.meta, schematic: {}, pcb: roundedPcb }, pcb: roundedPcb, audit, boardFitMode: 'auto', boardFitMarginMil: 50, boardCornerRadius: outline.params.cornerRadius });
  assert.strictEqual(repeat.actions.length, 0, '板框已达标时不应重复生成动作: ' + JSON.stringify(repeat.advice && repeat.advice.shrink));

  // 源码守卫：执行端事务/回滚、回读分发、报告章节、CLI 标志与环境变量
  const applySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  const reportSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'report.js'), 'utf8');
  assert.ok(applySrc.includes("action.type === 'pcb.modify_board_outline'") && applySrc.includes('pcb_PrimitivePolyline.create'), '执行端必须包含板框重建分支');
  assert.ok(applySrc.includes('rebuildCopperRegion') && applySrc.includes('恢复旧板框'), '执行端必须按新轮廓重建铺铜并支持恢复旧板框');
  assert.ok(applySrc.includes("action.type === 'pcb.add_thermal_vias'") && applySrc.includes('pcb_PrimitiveVia.create'), '执行端必须包含散热过孔分支');
  assert.ok(runSrc.includes('function readbackPcbBoardOutline') && runSrc.includes('function readbackPcbThermalVias'), 'run.js 必须有板框与散热过孔回读器');
  assert.ok(runSrc.includes("action.type === 'pcb.modify_board_outline'") && runSrc.includes("action.type === 'pcb.add_thermal_vias'"), 'readback 必须分派新动作');
  assert.ok(/pcb-board-fit/.test(runSrc) && /pcb-thermal-via/.test(runSrc) && /JLC_PCB_BOARD_FIT/.test(runSrc) && /JLC_PCB_THERMAL_VIA/.test(runSrc), 'run.js 必须提供新 flags 与环境变量');
  assert.ok(/boardFitMode:\s*'advise'/.test(runSrc) && /thermalViaMode:\s*'advise'/.test(runSrc), 'run.js 初始状态默认必须为 advise');
  assert.ok(reportSrc.includes('renderBoardFitAndThermalSection') && reportSrc.includes('板框空间利用、圆角轮廓与散热过孔'), '报告必须输出板框适配与散热过孔章节');
  assert.strictEqual(planLib.normalizeBoardFitMode(), 'advise');
  assert.strictEqual(planLib.normalizeBoardFitMode('auto'), 'auto');
  assert.strictEqual(planLib.normalizeThermalViaMode('on'), 'auto');
  assert.strictEqual(planLib.normalizeThermalViaMode('off'), 'off');
});

test('复核要点 N1/N2/N3：报告状态映射、默认优先级、旋转焊盘阻断、ARC/R 旋转解析与共用候选口径', () => {
  const planLib = require('../scripts/plan.js');
  const common = require('../scripts/common.js');
  const fs = require('fs');
  const path = require('path');

  // N3e：铺铜缺少 PourPriority/Priority 时默认优先级应与执行端/快照一致为 1
  const pcbNoPriority = {
    boardBounds: { minX: 0, minY: 0, maxX: 400, maxY: 300, width: 400, height: 300 },
    polylines: [{ PrimitiveId: 'o1', Layer: 11, LineWidth: 10, Polygon: { polygon: [0, 0, 'L', 0, 300, 400, 300, 400, 0, 0, 0] } }],
    components: [], componentPins: {}, vias: [], lines: [],
    pads: [{ PrimitiveId: 'pA', Designator: 'R9', PadNumber: '1', Net: 'SIG', Layer: 1, X: 200, Y: 150, Pad: ['RECT', 20, 20], Rotation: 0 }],
    pours: [{ PrimitiveId: 'p1', Net: 'GND', Layer: 1, PourName: 'POUR-A', ComplexPolygon: { polygon: [0, 0, 'L', 0, 300, 400, 300, 400, 0, 0, 0] } }]
  };
  const auditPass = { rules: [{ id: 'pcb_drc', status: 'pass', metrics: { officialDrcViolationCount: 0, totalCount: 0 } }] };
  const built = planLib.buildBoardFitActions({ snapshot: { pcb: pcbNoPriority }, pcb: pcbNoPriority, audit: auditPass, boardFitMode: 'auto' });
  assert.strictEqual(built.actions[0].params.pours[0].priority, 1, '缺省 PourPriority 应回退为 1');
  assert.strictEqual(built.actions[0].params.pours[0].lineWidth, 10, '缺省 LineWidth 应回退为 10');

  // N3d：非 0/90/180/270 旋转的焊盘不得生成散热过孔动作，且给出 blocked 证据
  const rotatedPadPcb = {
    boardBounds: { minX: 0, minY: 0, maxX: 400, maxY: 300, width: 400, height: 300 },
    components: [{ PrimitiveId: 'compU3', Designator: 'U3', Name: 'TP4056', Footprint: { name: 'ESOP-8' }, Pads: [{ primitiveId: 'e9', net: 'GND', padNumber: '9' }] }],
    componentPins: { compU3: [{ ParentComponentPrimitiveId: 'compU3', PrimitiveId: 'compU3e9' }] },
    pads: [{ PrimitiveId: 'compU3e9', Designator: 'U3', PadNumber: '9', Net: 'GND', Layer: 1, X: 200, Y: 150, Pad: ['RECT', 120, 90], Rotation: 45 }],
    vias: [], lines: [], pours: []
  };
  const rotatedAudit = { rules: [{ id: 'pcb_drc', status: 'pass', metrics: { officialDrcViolationCount: 0, totalCount: 0 } }] };
  const rotatedThermal = planLib.buildThermalViaActions({ snapshot: { pcb: rotatedPadPcb }, pcb: rotatedPadPcb, audit: rotatedAudit, thermalViaMode: 'auto' });
  assert.strictEqual(rotatedThermal.actions.length, 0, '45° 旋转焊盘不得自动生成散热过孔');
  assert.ok(rotatedThermal.advice.candidates.some((c) => c.status === 'blocked' && /旋转角/.test(String(c.reason))), '应输出旋转角 blocked 证据');
  const axisPcb = JSON.parse(JSON.stringify(rotatedPadPcb));
  axisPcb.pads[0].Rotation = 270;
  const axisThermal = planLib.buildThermalViaActions({ snapshot: { pcb: axisPcb }, pcb: axisPcb, audit: rotatedAudit, thermalViaMode: 'auto' });
  assert.strictEqual(axisThermal.actions.length, 1, '270° 轴对齐旋转焊盘仍可生成 2×2 散热过孔');

  // N3f：audit 与 plan 共用 common.collectHeatViaCandidates 候选口径
  const sharedCandidates = common.collectHeatViaCandidates(rotatedPadPcb);
  assert.strictEqual(sharedCandidates.length, 1);
  assert.strictEqual(sharedCandidates[0].designator, 'U3');
  assert.strictEqual(sharedCandidates[0].padNumber, '9');
  assert.strictEqual(sharedCandidates[0].padPrimitiveId, 'compU3e9');
  assert.ok(sharedCandidates[0].pad && common.padsOfComponent(rotatedPadPcb, rotatedPadPcb.components[0]).includes(sharedCandidates[0].pad), '共享候选应携带 pad 引用供 plan 计算焊盘框');

  // N3b：ARC 指令按 token 解析（不再把扫掠角/终点误当坐标）；未知指令显式返回 null
  const arcParsed = planLib.parseOutlineSource([0, 0, 'L', 100, 0, 'ARC', 90, 100, 100]);
  assert.ok(arcParsed && arcParsed.kind === 'polygon', 'ARC 轮廓应解析为 polygon');
  assert.ok(Math.abs(arcParsed.bounds.minX) < 0.01 && Math.abs(arcParsed.bounds.minY) < 0.01, 'ARC 轮廓 min 边界错误');
  assert.ok(Math.abs(arcParsed.bounds.maxY - 100) < 0.01, 'ARC 轮廓 maxY 应为 100');
  assert.ok(Math.abs(arcParsed.bounds.maxX - 120.71) < 0.2, 'ARC 轮廓应包含 90° 圆弧外凸 maxX≈120.71，实际 ' + arcParsed.bounds.maxX);
  assert.strictEqual(planLib.parseOutlineSource([0, 0, 'L', 100, 0, 'BEZIER', 1, 2, 3, 4]), null, '未知指令必须返回 null 而非误解析数字');
  assert.strictEqual(planLib.parseOutlineSource(['R', 0, 100, 200, 100, 0, 10]).kind, 'rounded-rect');
  const rotatedOutline = planLib.parseOutlineSource(['R', 0, 100, 200, 100, 90, 10]);
  assert.ok(rotatedOutline && rotatedOutline.kind === 'polygon', '旋转 R 轮廓不得误判为轴对齐 rounded-rect');
  assert.ok(Math.abs(rotatedOutline.bounds.minX - 50) < 0.5 && Math.abs(rotatedOutline.bounds.maxX - 150) < 0.5
    && Math.abs(rotatedOutline.bounds.minY - (-50)) < 0.5 && Math.abs(rotatedOutline.bounds.maxY - 150) < 0.5,
  '旋转 R 轮廓 bounds 应按中心旋转近似: ' + JSON.stringify(rotatedOutline.bounds));

  // N3a：非 0 旋转 R 源按中心旋转生成近似顶点（用于包围盒/内容分析）
  const rotatedR = common.roundedRectPathPoints(['R', 0, 100, 200, 100, 90, 20]);
  assert.ok(Array.isArray(rotatedR) && rotatedR.length > 4, '旋转 R 源应返回离散顶点');
  const xs = rotatedR.map((p) => p[0]);
  const ys = rotatedR.map((p) => p[1]);
  assert.ok(Math.abs(Math.min(...xs) - 50) < 0.5 && Math.abs(Math.max(...xs) - 150) < 0.5, '90° 旋转 200×100 矩形 AABB x 应为 50..150');
  assert.ok(Math.abs(Math.min(...ys) - (-50)) < 0.5 && Math.abs(Math.max(...ys) - 150) < 0.5, '90° 旋转 200×100 矩形 AABB y 应为 -50..150');

  // N3c：snapshot 兜底解析与快照路径解析支持 R 源
  const snapshotSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'snapshot.js'), 'utf8');
  assert.ok(/function __polylineFallbackBox[\s\S]{0,900}roundedRectPathPoints/.test(snapshotSrc), 'snapshot.__polylineFallbackBox 必须识别 R 圆角矩形源');
  assert.ok(/function __parsePolyPath[\s\S]{0,700}roundedRectPathPoints/.test(snapshotSrc), 'snapshot.__parsePolyPath 必须识别 R 圆角矩形源');
  // 采集脚本由 CLI 沙箱执行，不能引用 Node 侧 common（2027-01-01 实测 "common is not defined" 回归）
  assert.ok(snapshotSrc.includes('function __roundedRectPathPoints'), '沙箱采集脚本必须自包含 __roundedRectPathPoints');
  // 2027-01-02：正则同时兼容 LF 与 CRLF 检出（Windows 默认 core.autocrlf=true 克隆不再误报）。
  const fallbackBody = (snapshotSrc.match(/function __polylineFallbackBox[\s\S]*?\r?\n}\r?\n/) || [''])[0];
  assert.ok(fallbackBody && !/\bcommon\./.test(fallbackBody), '沙箱采集 __polylineFallbackBox 不得引用 common');
  const polyPathBody = (snapshotSrc.match(/function __parsePolyPath[\s\S]*?\r?\n}\r?\n/) || [''])[0];
  assert.ok(polyPathBody && !/\bcommon\./.test(polyPathBody), '沙箱采集 __parsePolyPath 不得引用 common');

  // N3f 源码守卫：audit 不再维护重复散热候选筛选循环
  const auditSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'audit.js'), 'utf8');
  assert.ok(auditSrc.includes('common.collectHeatViaCandidates'), 'audit.js 必须复用 common.collectHeatViaCandidates');
  assert.ok(!/const hasThermalHint = .*QFN/.test(auditSrc), 'audit.js 不应保留重复的散热焊盘筛选逻辑');

  // N1/N2 源码守卫：报告候选状态合并执行结果；板框建议包含幅度受约束说明
  const reportSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'report.js'), 'utf8');
  assert.ok(reportSrc.includes('thermalStatusOf') && reportSrc.includes('applied（已添加）') && reportSrc.includes('planned'), '报告必须把候选 planned 状态与执行结果合并显示');
  const planSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'plan.js'), 'utf8');
  assert.ok(planSrc.includes('可能仅有数十 mil'), '板框建议必须注明保留布局时收缩/圆角幅度受限');
});

test('PCB 层叠结构与多层专项：静态解析层数/铜厚/介质/规则，按实际层数适配并由报告输出缺失项与人工复核矩阵', () => {
  const structureLib = require('../scripts/pcb-structure.js');
  const auditLib = require('../scripts/audit.js');
  const reportLib = require('../scripts/report.js');
  const rec = (header, body) => JSON.stringify(header) + '||' + JSON.stringify(body) + '|';
  const layerRec = (id, type, name, use) => rec({ type: 'LAYER', id: JSON.stringify(['LAYER', id]) }, { layerId: id, layerType: type, layerName: name, use });
  const physRec = (id, thickness, material, permittivity, zIndex) => rec(
    { type: 'LAYER_PHYS', id: JSON.stringify(['LAYER_PHYS', id]) },
    { thickness, material: material === undefined ? null : material, permittivity: permittivity === undefined ? null : permittivity, lossTangent: permittivity === undefined ? null : 0.02, zIndex }
  );
  const twoLayerText = [
    rec({ type: 'DOCHEAD', ticket: 1 }, { docType: 'PCB', uuid: 'pcb-two' }),
    layerRec(1, 'TOP', 'Top Layer', true),
    layerRec(2, 'BOTTOM', 'Bottom Layer', true),
    layerRec(15, 'SIGNAL', 'Inner1', false),
    layerRec(361, 'SUBSTRATE', 'Dielectric1', false),
    physRec(1, 1.379, null, null, 1000),
    physRec(361, 59.449, 'FR4', 4.5, 1001),
    physRec(2, 1.378, null, null, 9000),
    rec({ type: 'RULE_TEMPLATE', id: 'RULE_TEMPLATE' }, { name: 'JLCPCB Capability(Two Layers Board)' }),
    rec({ type: 'RULE', id: JSON.stringify(['RULE', 'BLIND', 'blindVia']) }, { ruleState: 'DEFAULT', ruleContext: { blinds: { content: [] } } }),
    rec({ type: 'RULE', id: JSON.stringify(['RULE', 'RADIUS', 'viaSize']) }, { ruleState: 'DEFAULT', ruleContext: { unit: 'mm', minRadius: 9.8425, defRadius: 12.0079, minInner: 5.9055, defInner: 6.0039 } })
  ].join('\n');
  const twoSections = structureLib.splitPcbSections(structureLib.parseEpcb2Text(twoLayerText));
  assert.strictEqual(twoSections.length, 1);
  assert.strictEqual(twoSections[0].docUuid, 'pcb-two');
  const twoPcb = { lines: [{ Layer: 1 }], pads: [], vias: [{ ViaType: 0 }], nets: ['GND', 'VCC'] };
  const twoStructure = structureLib.buildPcbStructure(twoSections[0].records, { file: 'pcb/two.epcb2', projectRoot: 'C:/proj', docUuid: 'pcb-two', pcb: twoPcb });
  assert.strictEqual(twoStructure.actualCopperLayerCount, 2, '未启用内层不应计入实际层数');
  assert.strictEqual(twoStructure.stackup.totalThicknessMil, 62.206, '总厚应仅统计铜层+介质层');
  assert.strictEqual(twoStructure.stackup.symmetric, true, '1.379/1.378mil 铜厚应按对称处理');
  assert.deepStrictEqual(twoStructure.missingParams, [], '完整两层叠层不应有缺失项');
  assert.strictEqual(twoStructure.rules.template, 'JLCPCB Capability(Two Layers Board)');

  const fourLayerText = [
    rec({ type: 'DOCHEAD', ticket: 1 }, { docType: 'PCB', uuid: 'pcb-four' }),
    layerRec(1, 'TOP', 'Top Layer', true),
    layerRec(15, 'SIGNAL', 'Inner1', true),
    layerRec(16, 'SIGNAL', 'Inner2', true),
    layerRec(2, 'BOTTOM', 'Bottom Layer', true),
    layerRec(361, 'SUBSTRATE', 'Dielectric1', false),
    layerRec(362, 'SUBSTRATE', 'Dielectric2', false),
    layerRec(363, 'SUBSTRATE', 'Dielectric3', false),
    physRec(1, 1.4, null, null, 1000),
    physRec(361, 10, 'FR4', 4.3, 1001),
    physRec(15, 0.7, null, null, 2000),
    physRec(362, 20, 'FR4', 4.3, 2001),
    physRec(16, 0.7, null, null, 3000),
    physRec(363, 10, 'FR4', 4.3, 3001),
    physRec(2, 1.4, null, null, 9000),
    rec({ type: 'RULE_TEMPLATE', id: 'RULE_TEMPLATE' }, { name: 'JLCPCB Capability(Four Layers Board)' })
  ].join('\n');
  const fourSection = structureLib.splitPcbSections(structureLib.parseEpcb2Text(fourLayerText))[0];
  const fourStructure = structureLib.buildPcbStructure(fourSection.records, { file: 'pcb/four.epcb2', projectRoot: 'C:/proj', docUuid: 'pcb-four', pcb: { lines: [{ Layer: 1 }], pads: [], vias: [], nets: [] } });
  assert.strictEqual(fourStructure.actualCopperLayerCount, 4, '启用 2 个内层后应识别为 4 层板');
  assert.strictEqual(fourStructure.stackup.symmetric, true, '四层镜像铜厚/介质应判定对称');
  assert.deepStrictEqual(fourStructure.missingParams, []);
  const fourAsym = JSON.parse(JSON.stringify(fourStructure));
  fourAsym.stackup.entries.find((entry) => entry.layerId === 2).thickness = 2.8;
  fourAsym.stackup.symmetric = false;
  const fourMissing = JSON.parse(JSON.stringify(fourStructure));
  fourMissing.missingParams = ['介质厚度/介电常数: Dielectric2'];

  const baseSnap = (structure) => ({
    schema: 'jlc-eda-live/snapshot/1',
    meta: { label: 'structure-test', project: { name: 'fixture' } },
    schematic: {},
    pcb: {
      boardBounds: { minX: 0, minY: 0, maxX: 400, maxY: 300, width: 400, height: 300 },
      components: [], componentPins: {}, pads: [], vias: [{ ViaType: 0, Net: 'GND', X: 10, Y: 10, HoleDiameter: 12, Diameter: 24 }],
      lines: [{ Layer: 1, Net: 'VCC', StartX: 0, StartY: 0, EndX: 10, EndY: 0, LineWidth: 10 }],
      nets: ['GND', 'VCC'], pours: [], poured: [], fills: [], regions: [],
      polylines: [], arcs: [], strings: [], attributes: [], bom: { rows: [] }, structure
    }
  });
  const twoAudit = auditLib.auditSnapshot(baseSnap(twoStructure));
  assert.strictEqual(twoAudit.rules.length, 41);
  const twoRule = twoAudit.rules.find((rule) => rule.id === 'pcb_structure_stackup');
  assert.strictEqual(twoRule.status, 'pass', '两层完整层叠应通过结构检查: ' + JSON.stringify(twoRule.metrics && twoRule.metrics.missingParams));
  assert.strictEqual(twoRule.metrics.layerCount, 2);
  assert.strictEqual(twoRule.metrics.domains.si.status, 'not_applicable', '两层低速度板 SI 不应伪造为 PASS');
  assert.strictEqual(twoRule.metrics.domains.pi.status, 'manual', '未仿真 PI 必须保持 MANUAL');
  assert.strictEqual(twoRule.metrics.domains.emi.status, 'manual');
  assert.strictEqual(twoRule.metrics.domains.via.status, 'pass');

  const fourSnap = baseSnap(fourStructure);
  fourSnap.pcb.lines = [{ Layer: 15, Net: 'VCC', StartX: 0, StartY: 0, EndX: 10, EndY: 0, LineWidth: 10 }];
  const fourAudit = auditLib.auditSnapshot(fourSnap);
  const fourRule = fourAudit.rules.find((rule) => rule.id === 'pcb_structure_stackup');
  assert.strictEqual(fourRule.metrics.layerCount, 4);
  assert.strictEqual(fourRule.status, 'warning', '四层内层信号线未见 GND/PWR 参考平面应给出 warning，同时列出缺失证据');
  assert.ok(fourRule.metrics.missingParams.some((item) => /内层 GND\/电源平面/.test(item)), '应明确列出内层参考平面缺失证据');
  assert.ok(fourRule.metrics.domains.si.status === 'not_applicable' || fourRule.metrics.domains.si.status === 'manual');

  const asymSnap = baseSnap(fourAsym);
  const asymRule = auditLib.auditSnapshot(asymSnap).rules.find((rule) => rule.id === 'pcb_structure_stackup');
  assert.strictEqual(asymRule.status, 'warning', '层叠不对称应给出 warning');
  const missingRule = auditLib.auditSnapshot(baseSnap(fourMissing)).rules.find((rule) => rule.id === 'pcb_structure_stackup');
  assert.strictEqual(missingRule.status, 'manual', '缺失介质参数应降级 manual 而不是猜测通过');
  const legacyRule = auditLib.auditSnapshot({ schema: 'jlc-eda-live/snapshot/1', schematic: {}, pcb: {} }).rules.find((rule) => rule.id === 'pcb_structure_stackup');
  assert.strictEqual(legacyRule.status, 'manual', '无结构数据快照不得臆测层数，应 manual');

  const report = reportLib.renderReport({
    mode: 'modify', stage: 'complete', ok: true, startedAt: 't0', finishedAt: 't1',
    beforeAudit: twoAudit, afterAudit: twoAudit, beforeSnapshot: baseSnap(twoStructure), afterSnapshot: baseSnap(twoStructure),
    applyResult: { actions: [] }, plan: { actions: [], skipped: [] }
  });
  assert.ok(report.includes('## PCB 层叠结构与多层专项检查'), '报告应输出层叠结构专项章节');
  assert.ok(report.includes('实际铜层：**2 层**') && report.includes('层叠结构表'), '报告应包含层数与层叠表');
  assert.ok(report.includes('不代表 SI、PI、EMI/EMC 和热设计已验证通过'), '报告必须声明 DRC 通过不代表仿真验证');
  assert.ok(report.includes('MANUAL') && report.includes('N/A'), '报告应保留人工复核与 N/A 域状态');
  const snapshotSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'snapshot.js'), 'utf8');
  assert.ok(snapshotSrc.includes('collectPcbStructure'), 'snapshot.js 必须接入 pcb-structure 静态识别');
  const planSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'plan.js'), 'utf8');
  assert.ok(planSrc.includes('unchangedMarker') && planSrc.includes('无需重复修改'), 'plan.js 必须对内容/样式/位置一致的 PCB 版本丝印做幂等跳过，避免每轮重复空动作');
  const applySrcForAcute = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  assert.ok(applySrcForAcute.includes('__enforceRerouteQualityGate(copperBaseline, p.acuteAllowance)') && applySrcForAcute.includes('allowedAcuteCount'), '重布线锐角门禁必须读取动作显式授权的 acuteAllowance 并记录 allowedAcuteCount');
  assert.ok(planSrc.includes('normalizeRoutingAcuteAllowance') && planSrc.includes("'acuteAllowance'"), 'plan.js 必须限制 acuteAllowance 在 0..20 并写入布局动作参数');
  const runSrcForAcute = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  assert.ok(runSrcForAcute.includes("name: 'routing-acute-allowance'") && runSrcForAcute.includes('routingAcuteAllowance'), 'run.js 必须提供默认 0 的 --routing-acute-allowance 显式授权开关并传递计划上下文');
  // 2027-01-02 源码守卫：位号朝向可读性（倒置/镜像）审计、计划与报告同口径
  assert.ok(planSrc.includes('designatorOrientationState') && planSrc.includes('autoDesignatorOrientation') && planSrc.includes('orientation-normalize'), 'plan.js 必须检测并规范化倒置/镜像位号文本朝向');
  const auditSrcForOrientation = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'audit.js'), 'utf8');
  assert.ok(auditSrcForOrientation.includes('orientationIssueCount') && auditSrcForOrientation.includes('designatorOrientationState'), 'audit.js 必须输出位号朝向异常指标并复用同一判定');
  const reportSrcForOrientation = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'report.js'), 'utf8');
  assert.ok(reportSrcForOrientation.includes('位号文本朝向') && reportSrcForOrientation.includes('autoDesignatorOrientation'), 'report.js 必须输出位号朝向审计与规范化动作');
});

test('元器件旋转精简：2 引脚对称非铺铜器件 180° 换向进入既有布局计划，铺铜/非对称/非固定边界受保护', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const planLib = require('../scripts/plan.js');
  const pcb = {
    boardBounds: { minX: 0, minY: 0, maxX: 600, maxY: 400 },
    components: [
      { PrimitiveId: 'C_R1', Designator: 'R1', X: 200, Y: 200, Rotation: 0, Layer: 1, Footprint: { Name: 'R0603' }, Pads: [] },
      { PrimitiveId: 'C_C10', Designator: 'C10', X: 400, Y: 300, Rotation: 0, Layer: 1, Footprint: { Name: 'C0603' }, Pads: [] },
      { PrimitiveId: 'C_J1', Designator: 'J1', X: 320, Y: 200, Rotation: 0, Layer: 1, Footprint: { Name: 'HEADER' }, Pads: [] },
      { PrimitiveId: 'C_J2', Designator: 'J2', X: 120, Y: 200, Rotation: 0, Layer: 1, Footprint: { Name: 'HEADER' }, Pads: [] }
    ],
    componentPins: {
      C_R1: [
        { ParentComponentPrimitiveId: 'C_R1', PrimitiveId: 'pad-r1-1' },
        { ParentComponentPrimitiveId: 'C_R1', PrimitiveId: 'pad-r1-2' }
      ],
      C_C10: [
        { ParentComponentPrimitiveId: 'C_C10', PrimitiveId: 'pad-c10-1' },
        { ParentComponentPrimitiveId: 'C_C10', PrimitiveId: 'pad-c10-2' }
      ],
      C_J1: [
        { ParentComponentPrimitiveId: 'C_J1', PrimitiveId: 'pad-j1-1' }
      ],
      C_J2: [
        { ParentComponentPrimitiveId: 'C_J2', PrimitiveId: 'pad-j2-1' }
      ]
    },
    pads: [
      { PrimitiveId: 'pad-r1-1', Net: 'SIGA', Layer: 1, X: 170, Y: 200, Pad: ['RECT', 20, 10], Rotation: 0 },
      { PrimitiveId: 'pad-r1-2', Net: 'SIGB', Layer: 1, X: 230, Y: 200, Pad: ['RECT', 20, 10], Rotation: 0 },
      { PrimitiveId: 'pad-c10-1', Net: 'GND', Layer: 1, X: 370, Y: 300, Pad: ['RECT', 20, 10], Rotation: 0 },
      { PrimitiveId: 'pad-c10-2', Net: 'VCC', Layer: 1, X: 430, Y: 300, Pad: ['RECT', 20, 10], Rotation: 0 },
      { PrimitiveId: 'pad-j1-1', Net: 'SIGA', Layer: 1, X: 320, Y: 200, Pad: ['RECT', 14, 14], Rotation: 0 },
      { PrimitiveId: 'pad-j2-1', Net: 'SIGB', Layer: 1, X: 120, Y: 200, Pad: ['RECT', 14, 14], Rotation: 0 }
    ],
    vias: [],
    lines: [],
    pours: [{ PrimitiveId: 'pour-gnd', Net: 'GND', Layer: 1 }]
  };
  const advice = routingOpt.optimizeLayout(pcb, { maxSuggestions: 8, maxDisplacementMil: 200 });
  assert.ok(advice.rotationAdvice && advice.rotationAdvice.schema === 'jlc-eda-live/pcb-rotation-advice/v1', '布局建议必须输出旋转精简子结构');
  const rot = advice.suggestions.filter((s) => s.kind === 'rotation');
  assert.strictEqual(rot.length, 1, '仅 R1 应生成旋转建议: ' + JSON.stringify(rot));
  assert.strictEqual(rot[0].designator, 'R1');
  assert.strictEqual(rot[0].rotationBefore, 0);
  assert.strictEqual(rot[0].rotationAfter, 180);
  assert.strictEqual(rot[0].rotationDelta, 180, '当前保守口径仅生成 180° 换向且封装包络一致的旋转');
  assert.strictEqual(rot[0].dx, 0);
  assert.strictEqual(rot[0].dy, 0);
  assert.ok(rot[0].routingGainMil > 25, '旋转应带来可证明的同网焊盘连线距离降幅: ' + rot[0].routingGainMil);
  assert.ok(!rot.some((s) => s.designator === 'C10'), '铺铜网络 GND 上的电容不得旋转');
  assert.ok(!rot.some((s) => s.designator === 'J1' || s.designator === 'J2'), '固定连接器不得旋转');
  assert.ok(rot[0].nets.includes('SIGA') && rot[0].nets.includes('SIGB'), '旋转证据应列出受影响网络');
  const suggestionPlan = routingOpt.layoutSuggestionToPlan(advice);
  const placed = suggestionPlan.placements.find((p) => p.designator === 'R1');
  assert.ok(placed && placed.rotation === 180 && placed.x === 200 && placed.y === 200, '旋转建议可回灌 pcb-layout-plan/v1（x/y 不变，rotation=180）');
  const built = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'auto', maxLayoutMoves: 4 });
  assert.ok(built.action && built.action.type === 'pcb.apply_layout_plan', 'auto 模式应把旋转建议纳入既有布局动作');
  const move = built.action.params.moves.find((m) => m.designator === 'R1');
  assert.ok(move && move.rotation === 180 && move.x === 200 && move.y === 200, '旋转动作复用 x/y 不变 + target.rotation=180');
  const snapshot = { schema: 'jlc-eda-live/snapshot/1', meta: { project: { projectId: 'pid-rotation-test' } }, schematic: {}, pcb };
  built.action.id = 'ACT-ROT-001';
  assert.deepStrictEqual(planLib.validatePlan({ schema: planLib.PLAN_SCHEMA, meta: { projectId: 'pid-rotation-test' }, actions: [built.action] }, snapshot), [], '旋转布局动作应通过 validatePlan');
  const planSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'plan.js'), 'utf8');
  assert.ok(planSrc.includes("item.kind === 'rotation'") && planSrc.includes('rotationSelected'), 'plan.js 的 auto 池必须纳入 rotation 并在理由/变化证据中区分旋转与平移');
  assert.ok(planSrc.includes('PCB_LAYOUT_LOCAL_REROUTE_MAX_LINE_SHARE = 0.6') && planSrc.includes('layoutCopperBudgetModel') && planSrc.includes('rotation-first-staging') && planSrc.includes('local-reroute-share-budget'), 'plan.js 必须按局部重布份额分批并让旋转精简独立成批优先落盘: 防止 on 全量批次被整板重布连带回滚');
  const applySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  assert.ok(applySrc.includes('__LOCAL_REROUTE_MAX_LINE_SHARE = 0.6'), '规划侧局部重布份额必须与执行端 __LOCAL_REROUTE_MAX_LINE_SHARE=0.6 同口径');
  assert.ok(applySrc.includes('__restoreRotatedDesignators') && applySrc.includes('designatorNormalize'), 'apply-plan.js 必须在旋转后按基线恢复位号朝向/位置并留证，回滚路径同步恢复');
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  assert.ok(runSrc.includes('component-rotation') && runSrc.includes('designator-orientation') && runSrc.includes('rollback.componentPositions'), 'run.js 强制新会话回读必须核对器件坐标/旋转、位号朝向恢复与回滚坐标');
  const routingSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'routing-opt.js'), 'utf8');
  assert.ok(routingSrc.includes('optimizeRotationLayout') && routingSrc.includes('ROTATION_ALLOWED_DELTAS = [180]'), '旋转候选必须限定 180° 且封装包络不变');
  assert.ok(routingSrc.includes('overlapsOtherProtected') && routingSrc.includes('silkBoxesByComponent'), '平移候选必须避让其他器件内建丝印与位号包围盒，且自身丝印随迁不得压其他器件');
  const reportSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'report.js'), 'utf8');
  assert.ok(reportSrc.includes('元器件旋转精简') && reportSrc.includes('旋转后位号朝向恢复'), '报告必须输出旋转精简与位号朝向恢复证据');
});

// ---------- 2027-01-02：第三轮复核整改（OpenCode 建议项） ----------

test('CRLF 兼容：.gitattributes 强制 LF 检出且沙箱采集函数体正则兼容 CRLF', () => {
  const root = path.join(__dirname, '..');
  const gitattributesPath = path.join(root, '.gitattributes');
  assert.ok(fs.existsSync(gitattributesPath), '仓库必须提供 .gitattributes 统一 LF 检出');
  const attrs = fs.readFileSync(gitattributesPath, 'utf8');
  assert.ok(/text=auto/.test(attrs) && /eol=lf/.test(attrs), '.gitattributes 必须声明 text=auto 与 eol=lf');
  const snapshotSrc = fs.readFileSync(path.join(root, 'scripts', 'snapshot.js'), 'utf8');
  assert.ok(/\r?\n}\r?\n/.test(snapshotSrc), '正则必须兼容 CRLF');
  const crlfSrc = snapshotSrc.replace(/\r?\n/g, '\r\n');
  const fallbackBody = (crlfSrc.match(/function __polylineFallbackBox[\s\S]*?\r?\n}\r?\n/) || [''])[0];
  assert.ok(fallbackBody && !/\bcommon\./.test(fallbackBody), 'CRLF 检出下 __polylineFallbackBox 正则必须匹配到完整函数体');
  const polyPathBody = (crlfSrc.match(/function __parsePolyPath[\s\S]*?\r?\n}\r?\n/) || [''])[0];
  assert.ok(polyPathBody && !/\bcommon\./.test(polyPathBody), 'CRLF 检出下 __parsePolyPath 正则必须匹配到完整函数体');
});

test('重布线锐角放宽：normalizeRoutingAcuteAllowance 导出边界与丝印残余 move_component 透传 acuteAllowance', () => {
  const planLib = require('../scripts/plan.js');
  assert.strictEqual(typeof planLib.normalizeRoutingAcuteAllowance, 'function', 'plan.js 必须导出 normalizeRoutingAcuteAllowance');
  assert.strictEqual(planLib.MAX_ROUTING_ACUTE_ALLOWANCE, 20);
  const norm = planLib.normalizeRoutingAcuteAllowance;
  assert.strictEqual(norm(undefined), 0);
  assert.strictEqual(norm(null), 0);
  assert.strictEqual(norm(''), 0);
  assert.strictEqual(norm('abc'), 0);
  assert.strictEqual(norm('5abc'), 0, '畸形数值必须与 run.js 统一回退 0');
  assert.strictEqual(norm(-1), 0);
  assert.strictEqual(norm('0'), 0);
  assert.strictEqual(norm('3.9'), 3, '小数向下取整');
  assert.strictEqual(norm('20'), 20);
  assert.strictEqual(norm('99'), 20, '超过 20 必须钳制到上限');
  const planSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'plan.js'), 'utf8');
  assert.ok(planSrc.includes('normalizeRoutingAcuteAllowance(context && context.routingAcuteAllowance)'), '丝印残余动作必须解析 routingAcuteAllowance');
  assert.ok(/buildSilkResidualActions\(\{[\s\S]{0,260}routingAcuteAllowance: o\.routingAcuteAllowance/.test(planSrc), 'buildPlan 必须把 routingAcuteAllowance 传入 buildSilkResidualActions');
  assert.ok(planSrc.includes('...(acuteAllowance > 0 ? { acuteAllowance } : {})'), 'acuteAllowance > 0 时必须写入动作参数');
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  assert.ok(runSrc.includes('planLib.normalizeRoutingAcuteAllowance('), 'run.js 必须复用 plan.js 的 normalizer，避免 parseInt 口径漂移');
});

test('nextSteps 重跑命令保留 --routing-acute-allowance 显式授权参数', () => {
  const runLib = require('../scripts/run.js');
  const base = {
    mode: 'modify',
    failures: [],
    projectInfo: { projectIndex: 'C:/proj/demo.eprj3' },
    artifactsDir: 'C:/out',
    artifacts: {},
    reportPath: 'C:/out/report.md',
    beforeSnapshot: null,
    beforeAudit: null,
    preflight: null,
    plan: {
      skipped: [{ target: 'silk-residual-deferred-next-run', evidence: { designator: 'C1' } }]
    }
  };
  const withAllowance = runLib.computeNextSteps(Object.assign({}, base, { routingAcuteAllowance: 3 }));
  const rerun = withAllowance.find((item) => item.id === 'continue-silk-iteration');
  assert.ok(rerun && rerun.command, '应生成丝印续做重跑命令');
  assert.ok(rerun.command.includes('--routing-acute-allowance 3'), '重跑命令必须保留已授权的 acute allowance: ' + rerun.command);
  const withoutAllowance = runLib.computeNextSteps(Object.assign({}, base, { routingAcuteAllowance: 0 }));
  const rerun0 = withoutAllowance.find((item) => item.id === 'continue-silk-iteration');
  assert.ok(rerun0 && !rerun0.command.includes('--routing-acute-allowance'), 'allowance=0 时不得写入该参数');
});

test('capabilities 授权边界：--routing-acute-allowance N>0 列入显式授权清单并说明工作流', () => {
  const runLib = require('../scripts/run.js');
  const caps = runLib.buildCapabilities();
  const entry = caps.authorization.requiresExplicitUserAuthorization.find((item) => /--routing-acute-allowance N>0/.test(item.flag || ''));
  assert.ok(entry && /explicit user authorization/i.test(entry.reason || ''), '授权清单必须包含 --routing-acute-allowance N>0');
  const workflow = caps.workflows.find((item) => item.id === 'modify-routing-layout-auto');
  assert.ok(workflow && /routing-acute-allowance/.test(workflow.summary || ''), '工作流说明必须提示该参数需显式授权');
});

test('巡检快照完整性：缺少 projectId 或关键采集失败时输出不健康证据并禁止后续修改建议', () => {
  const runLib = require('../scripts/run.js');
  const healthy = {
    meta: { project: { projectId: 'pid-xyz' } },
    collectionStatus: {
      schematics: { ok: true }, schematicPages: { ok: true },
      pcb: { pcbs: { ok: true, itemCount: 1 }, components: { ok: true }, pads: { ok: true } }
    }
  };
  assert.deepStrictEqual(runLib.inspectSnapshotHealth(healthy), { ok: true, reasons: [] });
  // 2027-01-02（第五轮 O6）：无 PCB 的纯原理图工程 components/pads 不采集，必须保持健康；PCB 存在但缺字段必须失败
  const pureSchematic = {
    meta: { project: { projectId: 'pid-sch-only' } },
    collectionStatus: {
      schematics: { ok: true }, schematicPages: { ok: true },
      pcb: { pcbs: { ok: true, itemCount: 0, confirmedEmpty: true } }
    },
    pcb: { pcbs: [] }
  };
  assert.deepStrictEqual(runLib.inspectSnapshotHealth(pureSchematic), { ok: true, reasons: [] }, '合法纯原理图工程不得被误判不健康');
  const missingPcbParts = JSON.parse(JSON.stringify(healthy));
  delete missingPcbParts.collectionStatus.pcb.components;
  delete missingPcbParts.collectionStatus.pcb.pads;
  const missingPartsHealth = runLib.inspectSnapshotHealth(missingPcbParts);
  assert.strictEqual(missingPartsHealth.ok, false, 'PCB 存在但 components/pads 缺失必须判不健康');
  assert.ok(missingPartsHealth.reasons.some((r) => /PCB 器件列表/.test(r)) && missingPartsHealth.reasons.some((r) => /PCB 焊盘列表/.test(r)));
  const nullStatus = { meta: { project: { projectId: 'pid-x' } }, collectionStatus: null };
  assert.strictEqual(runLib.inspectSnapshotHealth(nullStatus).ok, false, 'collectionStatus 为 null 必须判不健康');
  const noId = JSON.parse(JSON.stringify(healthy));
  noId.meta.project.projectId = '';
  const noIdHealth = runLib.inspectSnapshotHealth(noId);
  assert.strictEqual(noIdHealth.ok, false);
  assert.ok(noIdHealth.reasons.some((r) => /projectId/.test(r)));
  const failedPcb = JSON.parse(JSON.stringify(healthy));
  failedPcb.collectionStatus.pcb.pcbs = { ok: false, error: 'getAllPcbsInfo 返回非数组' };
  const failedHealth = runLib.inspectSnapshotHealth(failedPcb);
  assert.strictEqual(failedHealth.ok, false);
  assert.ok(failedHealth.reasons.some((r) => /PCB 列表/.test(r)));
  const failedComponents = JSON.parse(JSON.stringify(healthy));
  failedComponents.collectionStatus.pcb.components = { ok: false, error: '组件采集失败' };
  const failedComponentsHealth = runLib.inspectSnapshotHealth(failedComponents);
  assert.strictEqual(failedComponentsHealth.ok, false, 'PCB 器件采集失败必须判不健康');
  assert.ok(failedComponentsHealth.reasons.some((r) => /PCB 器件列表/.test(r)));
  const failedPads = JSON.parse(JSON.stringify(healthy));
  failedPads.collectionStatus.pcb.pads = { ok: false, error: '焊盘采集失败' };
  const failedPadsHealth = runLib.inspectSnapshotHealth(failedPads);
  assert.strictEqual(failedPadsHealth.ok, false, 'PCB 焊盘采集失败必须判不健康');
  assert.ok(failedPadsHealth.reasons.some((r) => /PCB 焊盘列表/.test(r)));
  // 2027-01-02（第五轮 NB-2）：itemCount 缺失/0/异常值时以 snapshot.pcb.pcbs 实际长度回退，不得跳过 PCB 器件/焊盘校验
  for (const badCount of [0, null, '', false, -1, 'not-a-number', undefined]) {
    const countFallback = JSON.parse(JSON.stringify(healthy));
    countFallback.collectionStatus.pcb.pcbs = { ok: true, itemCount: badCount };
    countFallback.collectionStatus.pcb.components = { ok: false, error: '组件采集失败' };
    countFallback.pcb = { pcbs: [{ PrimitiveId: 'PCB-1' }] };
    const fallbackHealth = runLib.inspectSnapshotHealth(countFallback);
    assert.strictEqual(fallbackHealth.ok, false, 'itemCount=' + String(badCount) + ' 且 snapshot.pcb.pcbs 非空时必须校验 PCB 器件列表: ' + JSON.stringify(fallbackHealth));
    assert.ok(fallbackHealth.reasons.some((r) => /PCB 器件列表/.test(r)));
  }
  const pureSchematicFallback = JSON.parse(JSON.stringify(pureSchematic));
  pureSchematicFallback.collectionStatus.pcb.pcbs = { ok: true, itemCount: null };
  assert.strictEqual(runLib.inspectSnapshotHealth(pureSchematicFallback).ok, true, '纯原理图 itemCount 缺失且 snapshot.pcb.pcbs 为空时仍应健康');
  const missingStatus = JSON.parse(JSON.stringify(healthy));
  delete missingStatus.collectionStatus;
  const missingStatusHealth = runLib.inspectSnapshotHealth(missingStatus);
  assert.strictEqual(missingStatusHealth.ok, false, '缺少 collectionStatus 不得静默跳过完整性检查');
  assert.ok(missingStatusHealth.reasons.some((r) => /collectionStatus/.test(r)));
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  assert.ok(runSrc.includes('inspectSnapshotHealth(state.beforeSnapshot)'), 'runInspect 必须调用快照完整性检查');
  assert.ok(/if \(!health\.ok\) \{[\s\S]{0,320}markFailure\(state, 'inspect'/.test(runSrc), '巡检快照不完整时必须标记失败并跳过后续修改建议');
});

test('参数归一证据：非法枚举回退与越界数值钳制写入 flagAdjustments', () => {
  const runLib = require('../scripts/run.js');
  const state = {
    maxSilkMovesPerRun: 1,
    copperPourMode: 'advise', copperPourInsetMil: 20,
    boardFitMode: 'advise', boardFitMarginMil: 200, boardCornerRadius: 100,
    thermalViaMode: 'advise', thermalViasPerPad: 1,
    designatorAlignMode: 'auto',
    bomQuoteMode: 'online', bomQuoteTimeoutMs: 8000, bomQuoteConcurrency: 3, bomQuoteAlternatives: true,
    routingOptimizeMode: 'advise', maxRoutingRewrites: 12,
    layoutOptimizeMode: 'advise', maxLayoutSuggestions: 12, maxLayoutMoves: 8, maxLayoutDisplacementMil: 200,
    routingAcuteAllowance: 0
  };
  const adjustments = runLib.collectFlagAdjustments(state, {
    'pcb-board-fit': 'bogus',
    'thermal-vias-per-pad': '0',
    'board-fit-margin-mil': '999',
    'board-corner-radius': '-50',
    'routing-acute-allowance': 'abc'
  });
  const byFlag = new Map(adjustments.map((item) => [item.flag, item]));
  assert.strictEqual(byFlag.get('--pcb-board-fit').reason, 'invalid-enum-fallback');
  assert.strictEqual(byFlag.get('--pcb-board-fit').effective, 'advise');
  assert.strictEqual(byFlag.get('--thermal-vias-per-pad').reason, 'number-clamped-min');
  assert.strictEqual(byFlag.get('--board-fit-margin-mil').reason, 'number-clamped-max');
  assert.strictEqual(byFlag.get('--board-corner-radius').reason, 'number-clamped-min');
  assert.strictEqual(byFlag.get('--routing-acute-allowance').reason, 'invalid-number-fallback');
  const valid = runLib.collectFlagAdjustments(state, {
    'pcb-board-fit': 'auto', 'thermal-vias-per-pad': '4', 'board-fit-margin-mil': '50',
    'board-corner-radius': '120', 'routing-acute-allowance': '2', 'pcb-layout-optimize': 'auto'
  });
  assert.strictEqual(valid.length, 0, '合法枚举与范围内数值不得产生调整告警: ' + JSON.stringify(valid));
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  assert.ok(runSrc.includes('state.flagAdjustments = collectFlagAdjustments(state, flags)'), 'prepare 阶段必须记录参数归一证据');
  assert.ok(runSrc.includes('flagAdjustments: state.flagAdjustments || []'), 'result.json 与 stdout 摘要必须输出 flagAdjustments');
});

test('位号朝向矩阵：Layer3/Layer4 × Rotation 0/180/90 × Mirror，底层镜像异常生成 mirror:true 并通过 validatePlan', () => {
  const planLib = require('../scripts/plan.js');
  const auditLib = require('../scripts/audit.js');
  const state = planLib.designatorOrientationState;
  const topOk = state({ Layer: 3, Rotation: 0, Mirror: false });
  assert.strictEqual(topOk.issue, false);
  assert.strictEqual(topOk.expectedMirror, false);
  const topMirror = state({ Layer: 3, Rotation: 0, Mirror: true });
  assert.strictEqual(topMirror.issue, true); assert.strictEqual(topMirror.mirrored, true); assert.strictEqual(topMirror.targetMirror, false);
  const topInv = state({ Layer: 3, Rotation: 180, Mirror: false });
  assert.strictEqual(topInv.issue, true); assert.strictEqual(topInv.inverted, true); assert.strictEqual(topInv.targetRotation, 0);
  const top90 = state({ Layer: 3, Rotation: 90, Mirror: false });
  assert.strictEqual(top90.issue, false, '顶层 90° 竖排不判定倒置');
  const botOk = state({ Layer: 4, Rotation: 0, Mirror: true });
  assert.strictEqual(botOk.issue, false, '底层水平镜像为正常朝向');
  const botMirror = state({ Layer: 4, Rotation: 0, Mirror: false });
  assert.strictEqual(botMirror.issue, true); assert.strictEqual(botMirror.mirrored, true); assert.strictEqual(botMirror.targetMirror, true);
  const botInv = state({ Layer: 4, Rotation: 180, Mirror: true });
  assert.strictEqual(botInv.issue, true); assert.strictEqual(botInv.inverted, true); assert.strictEqual(botInv.targetRotation, 0);
  const bot90 = state({ Layer: 4, Rotation: 90, Mirror: true });
  assert.strictEqual(bot90.issue, false, '底层 90° 竖排且镜像正常时不判定倒置');

  const snapshot = designatorSnapshot({
    pcb: {
      components: [
        { PrimitiveId: 'comp-u2', Designator: 'U2', X: 1400, Y: 900, Rotation: 0, Layer: 4 },
        { PrimitiveId: 'comp-c1', Designator: 'C1', X: 500, Y: 500, Rotation: 0, Layer: 1 }
      ],
      componentPins: {
        'comp-u2': [
          { ParentComponentPrimitiveId: 'comp-u2', PrimitiveId: 'pad-u2-1' },
          { ParentComponentPrimitiveId: 'comp-u2', PrimitiveId: 'pad-u2-2' }
        ],
        'comp-c1': [
          { ParentComponentPrimitiveId: 'comp-c1', PrimitiveId: 'pad-c1-1' },
          { ParentComponentPrimitiveId: 'comp-c1', PrimitiveId: 'pad-c1-2' }
        ]
      },
      pads: [
        { PrimitiveId: 'pad-u2-1', X: 1380, Y: 900, Pad: ['R', 30, 30, 0, 0] },
        { PrimitiveId: 'pad-u2-2', X: 1420, Y: 900, Pad: ['R', 30, 30, 0, 0] },
        { PrimitiveId: 'pad-c1-1', X: 480, Y: 500, Pad: ['R', 30, 30, 0, 0] },
        { PrimitiveId: 'pad-c1-2', X: 520, Y: 500, Pad: ['R', 30, 30, 0, 0] }
      ],
      attributes: [
        {
          PrimitiveId: 'attr-u2', Key: 'Designator', Value: 'U2', ParentPrimitiveId: 'comp-u2',
          Layer: 4, KeyVisible: false, ValueVisible: true, PrimitiveLock: false, FontFamily: 'default',
          FontSize: 45, LineWidth: 6, AlignMode: 3, X: 1400, Y: 930, Rotation: 0,
          Reverse: false, Expansion: 0, Mirror: false,
          BBox: { minX: 1400, minY: 930, maxX: 1445, maxY: 975 }
        },
        {
          PrimitiveId: 'attr-c1', Key: 'Designator', Value: 'C1', ParentPrimitiveId: 'comp-c1',
          Layer: 3, KeyVisible: false, ValueVisible: true, PrimitiveLock: false, FontFamily: 'default',
          FontSize: 45, LineWidth: 6, AlignMode: 3, X: 500, Y: 540, Rotation: 0,
          Reverse: false, Expansion: 0, Mirror: false,
          BBox: { minX: 500, minY: 540, maxX: 545, maxY: 585 }
        }
      ],
      designators: null
    }
  });
  snapshot.pcb.designators = snapshot.pcb.attributes;
  const audit = auditLib.auditSnapshot(snapshot);
  const rule = audit.rules.find((item) => item.id === 'pcb_designator_association');
  assert.ok(rule, '缺少 pcb_designator_association 规则');
  assert.strictEqual(rule.metrics.orientationIssueCount, 1, '底层未镜像 U2 应计 1 个朝向异常');
  assert.strictEqual(rule.metrics.mirroredCount, 1);
  const built = planLib.buildDesignatorActions({
    snapshot, pcb: snapshot.pcb, bounds: snapshot.pcb.boardBounds,
    ruleIds: ['pcb_designator_association'], designatorAlignMode: 'auto'
  });
  const action = built.actions.find((item) => item.target && item.target.designator === 'U2');
  assert.ok(action && action.target.autoDesignatorOrientation === true, '底层镜像异常必须生成朝向规范化动作');
  assert.strictEqual(action.params.mirror, true, '底层位号必须补上 Mirror=true');
  assert.strictEqual(action.params.rotation, undefined, '仅镜像异常时不改旋转');
  const plan = {
    schema: planLib.PLAN_SCHEMA,
    meta: { projectId: 'pid-test-1' },
    actions: built.actions.map((item, index) => Object.assign({}, item, { id: `ACT-${index + 1}` }))
  };
  const errors = planLib.validatePlan(plan, snapshot);
  assert.deepStrictEqual(errors, [], '底层镜像修正动作必须通过 validatePlan: ' + errors.join('；'));
  const applySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  assert.ok(/mirror:\s*'Mirror'/.test(applySrc), 'apply-plan.js 属性字段映射必须包含 mirror→Mirror（下发与回读同一通道）');
});

test('局部重布加固：回退整板清线失败显式失败进入回滚、groupCommit 三态与 stageDrc 证据源码守卫', () => {
  const applySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  assert.ok(applySrc.includes("fallback-clear-routing-failed: ") && applySrc.includes('out.failed = true'), '__fallbackFullReroute 清线失败必须返回 failed 并记录 clearError');
  assert.ok((applySrc.match(/if \(fallback\.failed\)/g) || []).length >= 4, '所有整板回退调用点都必须检查 failed');
  assert.ok(applySrc.includes('fallbackClearError'), '局部重布证据必须记录回退清线错误');
  assert.ok(applySrc.includes('drc-not-clean') && applySrc.includes('stageDrc'), '局部重布后最终 DRC 不净触发整板回退的路径必须保留 stageDrc 证据');
  assert.ok(applySrc.includes("'not-attempted'") && applySrc.includes('groupCommitAttempted'), 'groupCommit 必须区分 not-attempted/failed/committed');
  // N-L1 路径守卫：局部重布通过但最终 DRC 不净 → 已提交命令组之外整板 fallback；若随后失败，catch 必须以
  // groupId=null + 基线铜箔精确恢复回滚（不依赖命令组回滚），该顺序与回滚参数不得回归。
  const branchStart = applySrc.indexOf("} else if (action.type === 'pcb.apply_layout_plan') {");
  const branchNext = applySrc.indexOf("} else if (action.type === 'pcb.modify_attribute') {", branchStart);
  assert.ok(branchStart > 0 && branchNext > branchStart, '必须存在 pcb.apply_layout_plan 执行分支');
  const branch = applySrc.slice(branchStart, branchNext);
  assert.ok(/groupCommitAttempted = true;[\s\S]{0,500}?commitCommandGroup\(groupId\)[\s\S]{0,1400}?const localDrcFailed = p\.drcGate !== false && rerouteScope === 'local'/.test(branch), '局部 DRC 不净判定必须先提交命令组再执行最终 DRC');
  assert.ok(/if \(localDrcFailed\)[\s\S]{0,600}?__fallbackFullReroute\(copperBaseline, p\.acuteAllowance/.test(branch), '局部重布通过但最终 DRC 不净必须触发整板 fallback');
  assert.ok(/__pcbGateRollback\(baselinePositions, groupCommitted \? null : groupId, copperBaseline\)/.test(branch), '已提交命令组后回滚必须传 null groupId 并依赖基线铜箔精确恢复');
  assert.ok(/fallbackClearError/.test(branch), '布局计划回退清线失败证据必须写入 localReroute');
});

test('镜像修正回读：顶层 Mirror true→false 与底层 false→true 经 evaluateReadback 通过，未生效必报错', () => {
  const runLib = require('../scripts/run.js');
  const baseAttr = (id, parent, layer, mirror) => ({
    PrimitiveId: id, ParentPrimitiveId: parent, Layer: layer, Mirror: mirror,
    Key: 'Designator', Value: id, X: 100, Y: 100
  });
  const mkSnapshot = (session, attrs) => ({
    meta: { project: { projectId: 'pid-mirror-1' }, session },
    pcb: { attributes: attrs, designators: attrs }
  });
  const baseline = mkSnapshot({ sessionId: 'sess-before', owned: true, reused: false }, [
    baseAttr('attr-r1', 'comp-r1', 3, true),
    baseAttr('attr-u2', 'comp-u2', 4, false)
  ]);
  const after = mkSnapshot({ sessionId: 'sess-after', owned: true, reused: false, forceNewRequested: true }, [
    baseAttr('attr-r1', 'comp-r1', 3, false),
    baseAttr('attr-u2', 'comp-u2', 4, true)
  ]);
  const plan = {
    meta: { projectId: 'pid-mirror-1' },
    actions: [
      { id: 'ACT-1', type: 'pcb.modify_attribute', params: { primitiveId: 'attr-r1', mirror: false } },
      { id: 'ACT-2', type: 'pcb.modify_attribute', params: { primitiveId: 'attr-u2', mirror: true } }
    ]
  };
  const applyActionResult = (id, pid, parent, mirror) => ({
    id, mutated: true, readbackValid: true, persisted: true, identityVerified: true,
    getReadbackValid: true,
    getReadback: { PrimitiveId: pid, ParentPrimitiveId: parent, Mirror: mirror },
    after: { PrimitiveId: pid, ParentPrimitiveId: parent, Mirror: mirror }
  });
  const applyResult = {
    projectId: 'pid-mirror-1',
    session: { sessionId: 'sess-apply', owned: true, reused: false },
    actions: [
      applyActionResult('ACT-1', 'attr-r1', 'comp-r1', false),
      applyActionResult('ACT-2', 'attr-u2', 'comp-u2', true)
    ]
  };
  const readback = runLib.evaluateReadback({ plan, applyResult, baselineSnapshot: baseline, afterSnapshot: after });
  assert.strictEqual(readback.ok, true, '顶层/底层镜像翻转回读应通过: ' + readback.error);
  assert.strictEqual(readback.items.length, 2);
  assert.ok(readback.items.every((item) => item.ok === true && item.mismatches.length === 0), '两项镜像回读必须全部无差异');
  assert.ok(readback.items[0].compared.some((c) => c.param === 'mirror' && c.expected === false && c.actual === false && c.ok === true), '顶层 Mirror true→false 必须回读确认');
  assert.ok(readback.items[1].compared.some((c) => c.param === 'mirror' && c.expected === true && c.actual === true && c.ok === true), '底层 Mirror false→true 必须回读确认');
  // 反向：底层镜像未生效（快照与 apply getReadback 仍为 false）必须失败，不能放行
  const staleAfter = mkSnapshot({ sessionId: 'sess-after', owned: true, reused: false, forceNewRequested: true }, [
    baseAttr('attr-r1', 'comp-r1', 3, false),
    baseAttr('attr-u2', 'comp-u2', 4, false)
  ]);
  const staleApply = JSON.parse(JSON.stringify(applyResult));
  staleApply.actions[1].getReadback.Mirror = false;
  staleApply.actions[1].after.Mirror = false;
  const stale = runLib.evaluateReadback({ plan, applyResult: staleApply, baselineSnapshot: baseline, afterSnapshot: staleAfter });
  assert.strictEqual(stale.ok, false, '底层 Mirror 未生效必须回读失败');
  const badItem = stale.items.find((item) => item.actionId === 'ACT-2');
  assert.ok(badItem && badItem.ok === false && badItem.mismatches.includes('Mirror'), '回读差异必须指出 Mirror 未生效: ' + JSON.stringify(badItem && badItem.mismatches));
});

test('故障注入：回退整板清线失败直接 failed 不进入 autoRouting；局部重布 3 次失败后清线失败证据贯通', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  const marker = 'const LIVE_APPLIER = `';
  const start = src.indexOf(marker);
  const ends = [src.indexOf('\n`;', start), src.indexOf('\r\n`;', start)].filter((idx) => idx > 0);
  assert.ok(start > 0 && ends.length > 0, 'LIVE_APPLIER 模板提取失败');
  const body = src.slice(start + marker.length, Math.min.apply(null, ends)).replace(/\r\n/g, '\n');
  const fallbackStart = body.indexOf('async function __fallbackFullReroute(');
  const movedStart = body.indexOf('\nasync function __runMovedReroute(', fallbackStart);
  const movedEnd = body.indexOf('\n// 精确恢复基线铜箔', movedStart);
  assert.ok(fallbackStart > 0 && movedStart > fallbackStart && movedEnd > movedStart, '必须可提取回退与移动重布助手');
  const fallbackSrc = body.slice(fallbackStart, movedStart);
  const movedSrc = body.slice(movedStart, movedEnd);
  assert.ok(fallbackSrc.includes('async function __fallbackFullReroute('), '提取文本必须非空且包含 __fallbackFullReroute（锚点失效必须显式失败）');
  assert.ok(movedSrc.includes('async function __runMovedReroute('), '提取文本必须非空且包含 __runMovedReroute（锚点失效必须显式失败）');
  const makeHarness = (opts) => new Function(
    'eda', '__sleep', '__restoreGndStitchingVias', '__enforceRerouteQualityGate', '__runLocalRerouteAfterMove', '__deleteAffectedCopper', '__LOCAL_REROUTE_MAX_ATTEMPTS',
    'function __text(v){ return v === null || v === undefined ? "" : String(v).trim(); }\n'
    + 'function __finite(v){ const n = Number(v); return Number.isFinite(n) ? n : null; }\n'
    + 'function __errorText(e){ return String(e && e.message || e); }\n'
    + fallbackSrc + '\n' + movedSrc + '\nreturn { __fallbackFullReroute, __runMovedReroute };'
  )(opts.eda, async () => {}, opts.restore, opts.gate, opts.localRun, async () => {}, 3);
  const quality = (ok) => ({
    guard: { ok, acuteCount: ok ? 0 : 2, baselineAcuteCount: 0, acuteAllowance: 0, allowedAcuteCount: 0 },
    gndViaRestore: { ok: true, restoredCount: 0 }
  });

  // 1) 回退整板清线失败：直接 failed + clearError，且不得继续 autoRouting 叠线
  let autoCalls = 0;
  let clearCalls = 0;
  const failEda = {
    pcb_Document: {
      clearRouting: async () => { clearCalls += 1; throw new Error('clear boom'); },
      autoRouting: async () => { autoCalls += 1; return { success: true, totalNetsCount: 1, successNetsCount: 1, failedNets: [] }; }
    }
  };
  const h1 = makeHarness({ eda: failEda, restore: async () => ({ ok: true, restoredCount: 0 }), gate: async () => quality(true), localRun: async () => { throw new Error('should not call local'); } });
  const f1 = await h1.__fallbackFullReroute({ vias: [] }, 0, 1);
  assert.strictEqual(f1.failed, true, '清线失败必须判 fallback 失败');
  assert.strictEqual(f1.clearError, 'clear boom');
  assert.ok(String(f1.routeError).startsWith('fallback-clear-routing-failed: '), 'routeError 必须带明确前缀: ' + f1.routeError);
  assert.strictEqual(clearCalls, 1);
  assert.strictEqual(autoCalls, 0, '清线失败后不得继续 autoRouting');

  // 2) 回退成功路径：先恢复 GND 过孔再整板 autoRouting 并复查锐角门禁
  let restoreCalled = 0;
  let auto2 = 0;
  let gate2 = 0;
  const okEda = {
    pcb_Document: {
      clearRouting: async () => { clearCalls += 1; },
      autoRouting: async () => { auto2 += 1; return { success: true, totalNetsCount: 2, successNetsCount: 2, failedNets: [] }; }
    }
  };
  const h2 = makeHarness({ eda: okEda, restore: async () => { restoreCalled += 1; return { ok: true, restoredCount: 1 }; }, gate: async () => { gate2 += 1; return quality(true); }, localRun: async () => { throw new Error('should not call local'); } });
  const f2 = await h2.__fallbackFullReroute({ vias: [{ net: 'GND' }] }, 0, 1);
  assert.strictEqual(f2.failed, false);
  assert.ok(f2.route && f2.route.success === true);
  assert.strictEqual(restoreCalled, 1);
  assert.strictEqual(auto2, 1);
  assert.strictEqual(gate2, 1);
  assert.strictEqual(f2.rerouteQuality.guard.ok, true);
  assert.ok(f2.viaRestore && f2.viaRestore.ok === true);

  // 3) 局部重布 3 次均不干净 → 回退整板；回退清线失败必须贯通 routeError/fallbackClearError 交由上层回滚
  let localAttempts = 0;
  const h3 = makeHarness({
    eda: failEda,
    restore: async () => ({ ok: true, restoredCount: 0 }),
    gate: async () => quality(true),
    localRun: async () => {
      localAttempts += 1;
      return {
        route: { success: false, totalNetsCount: 2, successNetsCount: 0, failedNets: ['OD'] },
        routeError: null,
        rerouteQuality: quality(false),
        localReroute: { attempted: true, ok: false, candidateClean: false, fallbackReason: 'route-incomplete' }
      };
    }
  });
  const m3 = await h3.__runMovedReroute({ vias: [] }, { eligible: true, nets: ['OD'], affectedLines: 1, affectedVias: 0, totalLines: 10 }, 0, 1);
  assert.strictEqual(localAttempts, 3, '局部重布最多尝试 3 次后回退整板');
  assert.strictEqual(m3.scope, 'local-fallback-full');
  assert.strictEqual(m3.route, null);
  assert.ok(String(m3.routeError).startsWith('fallback-clear-routing-failed: '), '回退清线失败必须向上传播 routeError: ' + m3.routeError);
  assert.strictEqual(m3.fallbackClearError, 'clear boom');
  assert.ok(m3.localReroute && m3.localReroute.fallbackClearError === 'clear boom', '局部重布证据必须记录 fallbackClearError');

  // 4) 局部首次即干净：返回 local 且不得触发整板清线
  const clearsBeforeLocal = clearCalls;
  const h4 = makeHarness({
    eda: okEda,
    restore: async () => ({ ok: true }),
    gate: async () => quality(true),
    localRun: async () => ({
      route: { success: true, totalNetsCount: 2, successNetsCount: 2, failedNets: [] },
      routeError: null,
      rerouteQuality: quality(true),
      localReroute: { attempted: true, ok: false, candidateClean: true, fallbackReason: null }
    })
  });
  const m4 = await h4.__runMovedReroute({ vias: [] }, { eligible: true, nets: ['OD'], affectedLines: 1, affectedVias: 0, totalLines: 10 }, 0, 1);
  assert.strictEqual(m4.scope, 'local');
  assert.strictEqual(m4.localReroute.ok, true);
  assert.strictEqual(m4.localReroute.attempts, 1);
  assert.strictEqual(clearCalls, clearsBeforeLocal, '局部成功不得触发整板清线');
});

test('P11 去重：板框轮廓解析统一由 common.parsePolyPath 单一实现承担，ARC/R/未知指令保持等价', () => {
  const commonLib = require('../scripts/common.js');
  const planLib = require('../scripts/plan.js');
  const planSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'plan.js'), 'utf8');
  assert.ok(!planSrc.includes('function parseOutlinePolylinePoints'), 'plan.js 不再保留重复的 parseOutlinePolylinePoints 实现');
  assert.ok(planSrc.includes('return common.parseOutlineSource(source, fallbackBounds);'), 'plan.parseOutlineSource 必须委托 common 单一实现');
  assert.strictEqual(typeof commonLib.parseOutlinePolylinePoints, 'function');
  assert.strictEqual(typeof commonLib.parseOutlineSource, 'function');
  const arcPath = commonLib.parsePolyPath([0, 0, 'L', 100, 0, 'ARC', 90, 100, 100]);
  assert.strictEqual(arcPath.parseStatus.complete, true, '统一解析器必须支持旧式 ARC 指令');
  assert.ok(arcPath.operations.some((op) => op.operation === 'ARC' && op.segmentCount >= 3), 'ARC 必须按 ≤6° 离散采样');
  assert.ok(Math.abs(arcPath.BBox.maxX - 120.71) < 0.2, 'ARC 外凸 maxX 应≈120.71: ' + arcPath.BBox.maxX);
  assert.ok(arcPath.points.length > 3, 'ARC 应产生离散顶点');
  const arcOutline = planLib.parseOutlineSource([0, 0, 'L', 100, 0, 'ARC', 90, 100, 100]);
  assert.ok(arcOutline && arcOutline.kind === 'polygon');
  assert.ok(Math.abs(arcOutline.bounds.maxX - 120.71) < 0.2 && Math.abs(arcOutline.bounds.maxY - 100) < 0.01);
  assert.strictEqual(planLib.parseOutlineSource([0, 0, 'L', 100, 0, 'BEZIER', 1, 2, 3, 4]), null, '未知指令仍必须返回 null');
  assert.strictEqual(planLib.parseOutlineSource([0, 0, 'L', 100, 0, 'ARC', 0, 100, 100]), null, '零扫掠角 ARC 仍必须拒绝');
  const badArc = commonLib.parsePolyPath([0, 0, 'L', 100, 0, 'ARC', 0, 100, 100]);
  assert.strictEqual(badArc.parseStatus.complete, false);
  assert.ok(badArc.unresolvedOperations.length >= 1);
  assert.deepStrictEqual(commonLib.parseOutlinePolylinePoints([0, 0, 10, 0, 10, 10]), [[0, 0], [10, 0], [10, 10]]);
  assert.strictEqual(commonLib.parseOutlinePolylinePoints([0, 0, 10, 0]), null, '不足 3 点仍返回 null');
  assert.strictEqual(commonLib.parseOutlinePolylinePoints(['M', 0, 0, 'L', 1, 1]), null, '非旧式 token 形态不接管');
  // 注入 EDA 运行时的自包含脚本（snapshot/apply-plan）保持独立副本，不引入 common/require 依赖
  const applySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'apply-plan.js'), 'utf8');
  const start = applySrc.indexOf('const LIVE_APPLIER = `');
  const ends = [applySrc.indexOf('\n`;', start), applySrc.indexOf('\r\n`;', start)].filter((i) => i > 0);
  assert.ok(start > 0 && ends.length > 0, 'LIVE_APPLIER 模板起止锚点必须存在');
  const liveBody = applySrc.slice(start, Math.min.apply(null, ends));
  assert.ok(liveBody.includes('function __polyParsePath') && !/\brequire\(/.test(liveBody), 'LIVE_APPLIER 注入脚本必须保持自包含解析副本');
});

// ---------- 2027-01-02：第四轮复核整改（F1–F7） ----------

function buildRotationHpwlFixture(extraLines) {
  const pad = (id, net, x, y) => ({ PrimitiveId: id, Net: net, Layer: 1, X: x, Y: y, Pad: ['RECT', 20, 10], Rotation: 0 });
  return {
    boardBounds: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 },
    components: [
      { PrimitiveId: 'C_R1', Designator: 'R1', X: 300, Y: 100, Rotation: 0, Layer: 1, Footprint: { Name: 'R0603' }, Pads: [] },
      { PrimitiveId: 'C_R2', Designator: 'R2', X: 300, Y: 400, Rotation: 0, Layer: 1, Footprint: { Name: 'R0603' }, Pads: [] },
      { PrimitiveId: 'C_U1', Designator: 'U1', X: 290, Y: 250, Rotation: 0, Layer: 1, Footprint: { Name: 'SOT23' }, Pads: [] }
    ],
    componentPins: {
      C_R1: [
        { ParentComponentPrimitiveId: 'C_R1', PrimitiveId: 'pad-r1-a' },
        { ParentComponentPrimitiveId: 'C_R1', PrimitiveId: 'pad-r1-b' }
      ],
      C_R2: [
        { ParentComponentPrimitiveId: 'C_R2', PrimitiveId: 'pad-r2-c' },
        { ParentComponentPrimitiveId: 'C_R2', PrimitiveId: 'pad-r2-d' }
      ],
      C_U1: [
        { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1-a' },
        { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1-c' },
        { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1-e' }
      ]
    },
    pads: [
      pad('pad-r1-a', 'NETA', 330, 100),
      pad('pad-r1-b', 'NETB', 270, 100),
      pad('pad-r2-c', 'NETC', 330, 400),
      pad('pad-r2-d', 'NETD', 270, 400),
      pad('pad-u1-a', 'NETA', 280, 240),
      pad('pad-u1-c', 'NETC', 280, 260),
      pad('pad-u1-e', 'NETE', 300, 250)
    ],
    vias: [
      { PrimitiveId: 'via-a', Net: 'NETA', X: 150, Y: 100 },
      { PrimitiveId: 'via-b', Net: 'NETB', X: 450, Y: 100 },
      { PrimitiveId: 'via-c', Net: 'NETC', X: 150, Y: 400 },
      { PrimitiveId: 'via-d', Net: 'NETD', X: 450, Y: 400 },
      { PrimitiveId: 'via-e', Net: 'NETE', X: 340, Y: 250 }
    ],
    lines: Array.isArray(extraLines) ? extraLines : [],
    pours: []
  };
}

function exactFixtureHpwl(pcb, opts) {
  const rotIds = new Set((opts && opts.rotIds) || []);
  const dx = (opts && opts.dx) || 0;
  const dy = (opts && opts.dy) || 0;
  const points = {};
  const add = (net, x, y) => { if (net) (points[net] = points[net] || []).push({ x, y }); };
  for (const pad of pcb.pads) {
    let x = pad.X;
    let y = pad.Y;
    if (pad.PrimitiveId.startsWith('pad-r1-') && rotIds.has('C_R1')) {
      x = 2 * 300 - x; y = 2 * 100 - y;
    } else if (pad.PrimitiveId.startsWith('pad-r2-') && rotIds.has('C_R2')) {
      x = 2 * 300 - x; y = 2 * 400 - y;
    } else if (pad.PrimitiveId.startsWith('pad-u1-')) {
      x += dx; y += dy;
    }
    add(pad.Net, x, y);
  }
  for (const via of pcb.vias) add(via.Net, via.X, via.Y);
  let total = 0;
  for (const net of Object.keys(points)) {
    const pts = points[net];
    if (pts.length < 2) continue;
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    total += (Math.max(...xs) - Math.min(...xs)) + (Math.max(...ys) - Math.min(...ys));
  }
  return total;
}

test('第四轮 F1：旋转后的平移 HPWL 基准与建议值按旋转后焊盘重算', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const pcb = buildRotationHpwlFixture();
  const padsBefore = JSON.stringify(pcb.pads);
  const advice = routingOpt.optimizeLayout(pcb, { maxSuggestions: 12, maxDisplacementMil: 50 });
  assert.strictEqual(JSON.stringify(pcb.pads), padsBefore, 'optimizeLayout 不得回写/污染调用方 pcb.pads 坐标');
  const rotations = advice.suggestions.filter((s) => s.kind === 'rotation');
  const translations = advice.suggestions.filter((s) => s.kind !== 'rotation');
  assert.strictEqual(rotations.length, 2, 'R1/R2 应生成 2 个 180° 旋转建议');
  const rotIds = rotations.map((s) => s.primitiveId);
  const baseTotal = exactFixtureHpwl(pcb, {});
  const afterRotTotal = exactFixtureHpwl(pcb, { rotIds });
  assert.ok(Math.abs(advice.initialTotalHpwlMil - baseTotal) <= 0.11, 'initialTotalHpwlMil 应为旋转前总 HPWL: ' + advice.initialTotalHpwlMil + ' vs ' + baseTotal);
  assert.ok(Math.abs(advice.postRotationTotalHpwlMil - afterRotTotal) <= 0.11, 'postRotationTotalHpwlMil 应为旋转后总 HPWL: ' + advice.postRotationTotalHpwlMil + ' vs ' + afterRotTotal);
  assert.ok(Math.abs(advice.totalHpwlMil - afterRotTotal) <= 0.11, 'totalHpwlMil 为平移评分基线（旋转后）: ' + advice.totalHpwlMil + ' vs ' + afterRotTotal);
  const u1 = translations.find((s) => s.designator === 'U1');
  assert.ok(u1, '旋转后 U1 应产生真实缩短 HPWL 的平移建议');
  assert.strictEqual(u1.dx, -10, '修复后 U1 应向左 10mil，而非基于旧焊盘坐标的 +40mil 伪收益');
  assert.ok(Math.abs(u1.hpwlBeforeMil - afterRotTotal) <= 0.11, '平移建议 hpwlBeforeMil 必须基于旋转后布局');
  const afterMoveTotal = exactFixtureHpwl(pcb, { rotIds, dx: u1.dx, dy: u1.dy });
  assert.ok(Math.abs((afterMoveTotal - afterRotTotal) + u1.hpwlImprovementMil) <= 0.11, '平移建议收益必须等于旋转后实际 HPWL 变化: ' + JSON.stringify(u1));
  assert.ok(Math.abs(u1.hpwlAfterMil - afterMoveTotal) <= 0.11, '平移建议 hpwlAfterMil 必须等于旋转后实际移动结果');
  assert.ok(!translations.some((s) => s.designator === 'U1' && s.dx === 40), '不得再出现基于旋转前焊盘的 +40mil 伪收益建议');
  assert.ok(!translations.some((s) => s.hpwlImprovementMil < 0), '不得产出 hpwlImprovementMil<0 的净恶化平移建议');
  const routingSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'routing-opt.js'), 'utf8');
  assert.ok(routingSrc.includes('const meaningful = hpwlImprovement >= 4 && best.scoreDelta < -1;'), '干扰-only 平移当前仍要求 HPWL 改善 ≥4mil（固化为现语义）');
  // 2027-01-02（第五轮 O7d）：行为固化——存在走线穿越干扰但平移 HPWL 改善 <4mil 时当前不产出建议
  const pin = (id, net, x, y) => ({ PrimitiveId: id, Net: net, Layer: 1, X: x, Y: y, Pad: ['RECT', 10, 10], Rotation: 0 });
  const noGainPcb = {
    boardBounds: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 },
    components: [{ PrimitiveId: 'C_U1', Designator: 'U1', X: 290, Y: 250, Rotation: 0, Layer: 1, Footprint: { Name: 'SOT23' }, Pads: [] }],
    componentPins: {
      C_U1: [
        { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'np-u1-1' },
        { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'np-u1-2' },
        { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'np-u1-3' }
      ]
    },
    pads: [pin('np-u1-1', 'NN1', 280, 240), pin('np-u1-2', 'NN2', 280, 260), pin('np-u1-3', 'NN3', 300, 250)],
    vias: [
      { PrimitiveId: 'nv-1', Net: 'NN1', X: 280, Y: 240 },
      { PrimitiveId: 'nv-2', Net: 'NN2', X: 280, Y: 260 },
      { PrimitiveId: 'nv-3', Net: 'NN3', X: 300, Y: 250 }
    ],
    lines: [{ PrimitiveId: 'nx-line', Net: 'NETX', Layer: 1, StartX: 240, StartY: 250, EndX: 360, EndY: 250, LineWidth: 10 }],
    pours: []
  };
  const noGainAdvice = routingOpt.optimizeLayout(noGainPcb, { maxSuggestions: 12, maxDisplacementMil: 50 });
  assert.strictEqual(noGainAdvice.suggestions.filter((s) => s.primitiveId === 'C_U1').length, 0, '干扰-only 且 HPWL 改善 <4mil 的平移当前不得产出建议');
});

test('第四轮 F2：平移自障碍纳入本器件随迁位号 BBox（遮挡阻断、安全位置放行）', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const makePcb = (otherDesignatorBox) => ({
    boardBounds: { minX: 0, minY: 0, maxX: 1200, maxY: 800 },
    components: [
      { PrimitiveId: 'C_R1', Designator: 'R1', X: 200, Y: 200, Rotation: 0, Layer: 1, Footprint: { Name: 'R0603' }, Pads: [] },
      { PrimitiveId: 'C_J2', Designator: 'J2', X: 600, Y: 200, Rotation: 0, Layer: 1, Footprint: { Name: 'HEADER' }, Pads: [] }
    ],
    componentPins: {
      C_R1: [
        { ParentComponentPrimitiveId: 'C_R1', PrimitiveId: 'pad-r1-1' },
        { ParentComponentPrimitiveId: 'C_R1', PrimitiveId: 'pad-r1-2' }
      ],
      C_J2: [
        { ParentComponentPrimitiveId: 'C_J2', PrimitiveId: 'pad-j2-1' },
        { ParentComponentPrimitiveId: 'C_J2', PrimitiveId: 'pad-j2-2' }
      ]
    },
    pads: [
      { PrimitiveId: 'pad-r1-1', Net: 'SIGA', Layer: 1, X: 170, Y: 200, Pad: ['RECT', 20, 10], Rotation: 0 },
      { PrimitiveId: 'pad-r1-2', Net: 'SIGB', Layer: 1, X: 230, Y: 200, Pad: ['RECT', 20, 10], Rotation: 0 },
      { PrimitiveId: 'pad-j2-1', Net: 'SIGA', Layer: 1, X: 650, Y: 200, Pad: ['RECT', 20, 10], Rotation: 0 },
      { PrimitiveId: 'pad-j2-2', Net: 'SIGB', Layer: 1, X: 650, Y: 260, Pad: ['RECT', 20, 10], Rotation: 0 }
    ],
    vias: [],
    lines: [],
    pours: [],
    designators: [
      { PrimitiveId: 'des-r1', ParentPrimitiveId: 'C_R1', Key: 'Designator', ValueVisible: true, BBox: { minX: 180, minY: 250, maxX: 220, maxY: 260 } },
      { PrimitiveId: 'des-j2', ParentPrimitiveId: 'C_J2', Key: 'Designator', ValueVisible: true, BBox: otherDesignatorBox }
    ],
    builtinSilk: []
  });
  const blockedPcb = makePcb({ minX: 205, minY: 250, maxX: 245, maxY: 260 });
  const blocked = routingOpt.optimizeLayout(blockedPcb, { maxSuggestions: 8, maxDisplacementMil: 20 });
  assert.strictEqual(blocked.suggestions.filter((s) => s.primitiveId === 'C_R1').length, 0, 'R1 随迁位号将压住 J2 位号时不得给出平移建议');
  const safePcb = makePcb({ minX: 600, minY: 350, maxX: 640, maxY: 360 });
  const safe = routingOpt.optimizeLayout(safePcb, { maxSuggestions: 8, maxDisplacementMil: 20 });
  const r1 = safe.suggestions.find((s) => s.primitiveId === 'C_R1');
  assert.ok(r1 && r1.dx === 20 && r1.dy === 0, '位号无碰撞时仍应正常给出 R1 平移建议: ' + JSON.stringify(safe.suggestions));
  const routingSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'routing-opt.js'), 'utf8');
  assert.ok(routingSrc.includes('designatorBoxesByComponent') && routingSrc.includes('migratedOwnBoxes'), '平移自障碍必须合入本器件随迁位号 BBox');
});

test('第五轮 O2：两个单独安全的平移若随迁位号互撞，占用表只接受一个，缺 BBox 位号不崩溃', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const pad = (id, net, x, y) => ({ PrimitiveId: id, Net: net, Layer: 1, X: x, Y: y, Pad: ['RECT', 10, 10], Rotation: 0 });
  const buildPcb = (des1, des2) => ({
    boardBounds: { minX: 0, minY: 0, maxX: 1000, maxY: 1000 },
    components: [
      { PrimitiveId: 'C_R1', Designator: 'R1', X: 160, Y: 200, Rotation: 0, Layer: 1, Footprint: { Name: 'SOT23' }, Pads: [] },
      { PrimitiveId: 'C_R2', Designator: 'R2', X: 380, Y: 200, Rotation: 0, Layer: 1, Footprint: { Name: 'SOT23' }, Pads: [] }
    ],
    componentPins: {
      C_R1: [1, 2, 3].map((i) => ({ ParentComponentPrimitiveId: 'C_R1', PrimitiveId: 'p-r1-' + i })),
      C_R2: [1, 2, 3].map((i) => ({ ParentComponentPrimitiveId: 'C_R2', PrimitiveId: 'p-r2-' + i }))
    },
    pads: [
      pad('p-r1-1', 'N1', 150, 190), pad('p-r1-2', 'N2', 150, 200), pad('p-r1-3', 'N3', 150, 210),
      pad('p-r2-1', 'N4', 380, 190), pad('p-r2-2', 'N5', 380, 200), pad('p-r2-3', 'N6', 380, 210)
    ],
    vias: [
      { PrimitiveId: 'v-n1', Net: 'N1', X: 300, Y: 190 },
      { PrimitiveId: 'v-n2', Net: 'N2', X: 300, Y: 200 },
      { PrimitiveId: 'v-n3', Net: 'N3', X: 300, Y: 210 },
      { PrimitiveId: 'v-n4', Net: 'N4', X: 230, Y: 190 },
      { PrimitiveId: 'v-n5', Net: 'N5', X: 230, Y: 200 },
      { PrimitiveId: 'v-n6', Net: 'N6', X: 230, Y: 210 }
    ],
    lines: [], pours: [],
    designators: [
      { PrimitiveId: 'des-r1', ParentPrimitiveId: 'C_R1', Key: 'Designator', ValueVisible: true, BBox: des1 },
      { PrimitiveId: 'des-r2', ParentPrimitiveId: 'C_R2', Key: 'Designator', ValueVisible: true, BBox: des2 }
    ],
    builtinSilk: []
  });
  const d1 = { minX: 220, minY: 200, maxX: 240, maxY: 210 };
  const d2 = { minX: 270, minY: 200, maxX: 290, maxY: 210 };
  const both = routingOpt.optimizeLayout(buildPcb(d1, d2), { maxSuggestions: 12, maxDisplacementMil: 20 });
  assert.strictEqual(both.translationSuggestionCount, 1, '两个单独安全的平移（R1+20 / R2-20）随迁位号互撞时只接受一个: ' + JSON.stringify(both.suggestions));
  const acceptedMove = both.suggestions.find((s) => s.kind !== 'rotation' && s.primitiveId);
  assert.ok(acceptedMove && ((acceptedMove.primitiveId === 'C_R1' && acceptedMove.dx === 20) || (acceptedMove.primitiveId === 'C_R2' && acceptedMove.dx === -20)), '接受项必须仍是合法候选: ' + JSON.stringify(both.suggestions));
  // 反证：把另一颗的位号移远后，两颗平移候选都应重新被接受，说明冲突确实来自两个随迁位号盒
  const isolated = routingOpt.optimizeLayout(buildPcb(d1, { minX: 800, minY: 800, maxX: 820, maxY: 810 }), { maxSuggestions: 12, maxDisplacementMil: 20 });
  assert.strictEqual(isolated.translationSuggestionCount, 2, '位号盒不再互撞时两个平移候选都应被接受: ' + JSON.stringify(isolated.suggestions));
  assert.ok(isolated.suggestions.some((s) => s.primitiveId === 'C_R1' && s.dx === 20) && isolated.suggestions.some((s) => s.primitiveId === 'C_R2' && s.dx === -20), 'R1+20 与 R2-20 应同时存在');
  // 缺 BBox / 隐藏位号：不得崩溃且保持正常建议
  const hidden = buildPcb(d1, d2);
  hidden.designators[1].ValueVisible = false;
  delete hidden.designators[1].BBox;
  const hiddenAdvice = routingOpt.optimizeLayout(hidden, { maxSuggestions: 12, maxDisplacementMil: 20 });
  assert.ok(hiddenAdvice.translationSuggestionCount >= 1, '缺 BBox / 隐藏位号不得中断平移建议');
});

test('第四轮 F3：--bom-quote-alt 布尔别名（含环境变量）不误报 invalid-enum-fallback', () => {
  const runLib = require('../scripts/run.js');
  const state = {
    maxSilkMovesPerRun: 1,
    copperPourMode: 'advise', copperPourInsetMil: 20,
    boardFitMode: 'advise', boardFitMarginMil: 200, boardCornerRadius: 100,
    thermalViaMode: 'advise', thermalViasPerPad: 1,
    designatorAlignMode: 'auto',
    bomQuoteMode: 'online', bomQuoteTimeoutMs: 8000, bomQuoteConcurrency: 3, bomQuoteAlternatives: true,
    routingOptimizeMode: 'advise', maxRoutingRewrites: 12,
    layoutOptimizeMode: 'advise', maxLayoutSuggestions: 12, maxLayoutMoves: 8, maxLayoutDisplacementMil: 200,
    routingAcuteAllowance: 0
  };
  const offAliases = ['off', 'false', '0', 'no', 'OFF', 'False', 'No'];
  for (const alias of offAliases) {
    const adjustments = runLib.collectFlagAdjustments(Object.assign({}, state, { bomQuoteAlternatives: false }), { 'bom-quote-alt': alias });
    assert.strictEqual(adjustments.length, 0, 'off 别名 --bom-quote-alt ' + alias + ' 不得产生调整告警: ' + JSON.stringify(adjustments));
  }
  const onAliases = ['on', 'true', '1', 'yes', 'ON', 'True', 'Yes'];
  for (const alias of onAliases) {
    const adjustments = runLib.collectFlagAdjustments(Object.assign({}, state, { bomQuoteAlternatives: true }), { 'bom-quote-alt': alias });
    assert.strictEqual(adjustments.length, 0, 'on 别名 --bom-quote-alt ' + alias + ' 不得产生调整告警: ' + JSON.stringify(adjustments));
  }
  const runSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run.js'), 'utf8');
  assert.ok(runSrc.includes('state.bomQuoteAlternatives = bomQuoteAlternativesEnabled(flags);'), 'bomQuoteAlternatives 必须复用统一布尔解析助手');
  for (const off of ['off', 'OFF', 'false', 'False', '0', 'no', 'No']) {
    assert.strictEqual(runLib.bomQuoteAlternativesEnabled({ 'bom-quote-alt': off }), false, 'flag ' + off + ' 必须使 bomQuoteAlternatives=false');
  }
  for (const on of ['on', 'ON', 'true', 'True', '1', 'yes', 'Yes']) {
    assert.strictEqual(runLib.bomQuoteAlternativesEnabled({ 'bom-quote-alt': on }), true, 'flag ' + on + ' 必须使 bomQuoteAlternatives=true');
  }
  assert.strictEqual(runLib.bomQuoteAlternativesEnabled({}), true, '未传参默认开启替代料');
  const envBefore = process.env.JLC_BOM_QUOTE_ALT;
  try {
    for (const envOff of ['off', 'false', '0', 'no', 'OFF', 'False', 'No']) {
      process.env.JLC_BOM_QUOTE_ALT = envOff;
      assert.strictEqual(runLib.bomQuoteAlternativesEnabled({}), false, 'env ' + envOff + ' 必须使 bomQuoteAlternatives=false');
      const envAdj = runLib.collectFlagAdjustments(Object.assign({}, state, { bomQuoteAlternatives: false }), {})
        .filter((item) => item.flag === '--bom-quote-alt');
      assert.strictEqual(envAdj.length, 0, 'env ' + envOff + ' 不得产生 flagAdjustments');
    }
    for (const envOn of ['on', 'true', '1', 'yes', 'ON', 'True', 'Yes']) {
      process.env.JLC_BOM_QUOTE_ALT = envOn;
      assert.strictEqual(runLib.bomQuoteAlternativesEnabled({}), true, 'env ' + envOn + ' 必须使 bomQuoteAlternatives=true');
      const envAdj = runLib.collectFlagAdjustments(Object.assign({}, state, { bomQuoteAlternatives: true }), {})
        .filter((item) => item.flag === '--bom-quote-alt');
      assert.strictEqual(envAdj.length, 0, 'env ' + envOn + ' 不得产生 flagAdjustments');
    }
    process.env.JLC_BOM_QUOTE_ALT = 'false';
    assert.strictEqual(runLib.bomQuoteAlternativesEnabled({ 'bom-quote-alt': 'true' }), true, '显式 flag 必须优先于环境变量');
    const precedence = runLib.collectFlagAdjustments(state, { 'bom-quote-alt': 'maybe' });
    assert.strictEqual(precedence.length, 1, '非法 flag 即使 env 合法也必须记录调整告警');
    assert.strictEqual(precedence[0].source, 'flag', 'flag 与 env 同时存在时必须标记 source=flag');
  } finally {
    if (envBefore === undefined) delete process.env.JLC_BOM_QUOTE_ALT;
    else process.env.JLC_BOM_QUOTE_ALT = envBefore;
  }
  const invalid = runLib.collectFlagAdjustments(state, { 'bom-quote-alt': 'maybe' });
  assert.strictEqual(invalid.length, 1);
  const bogus = runLib.collectFlagAdjustments(state, { 'bom-quote-alt': 'bogus' });
  assert.strictEqual(bogus.length, 1, 'bogus/maybe 必须继续记录 invalid-enum-fallback');
  assert.strictEqual(invalid[0].reason, 'invalid-enum-fallback', '未定义别名仍应保守记录调整告警');
  const oldEnv = process.env.JLC_BOM_QUOTE_ALT;
  try {
    process.env.JLC_BOM_QUOTE_ALT = 'false';
    const envAdjustments = runLib.collectFlagAdjustments(Object.assign({}, state, { bomQuoteAlternatives: false }), {})
      .filter((item) => item.flag === '--bom-quote-alt');
    assert.strictEqual(envAdjustments.length, 0, '环境变量 JLC_BOM_QUOTE_ALT=false 不得误报非法枚举');
  } finally {
    if (oldEnv === undefined) delete process.env.JLC_BOM_QUOTE_ALT;
    else process.env.JLC_BOM_QUOTE_ALT = oldEnv;
  }
});

test('第四轮 F4：旋转建议共享 --layout-suggestions-max 预算，auto 为干扰平移保留名额', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const planLib = require('../scripts/plan.js');
  const crossingLine = { PrimitiveId: 'line-x', Net: 'NETX', Layer: 1, StartX: 250, StartY: 250, EndX: 330, EndY: 250, LineWidth: 10 };
  const pcb = buildRotationHpwlFixture([crossingLine]);
  const full = routingOpt.optimizeLayout(pcb, { maxSuggestions: 12, maxDisplacementMil: 50 });
  assert.strictEqual(full.suggestionCount, 3, '应输出 2 旋转 + 1 干扰平移建议');
  const interferenceMove = full.suggestions.find((s) => s.designator === 'U1' && s.kind !== 'rotation');
  assert.ok(interferenceMove && interferenceMove.interferenceBefore > 0 && interferenceMove.hpwlImprovementMil > 0, 'U1 应产出带干扰收益的平移建议');
  const cap2 = routingOpt.optimizeLayout(pcb, { maxSuggestions: 2, maxDisplacementMil: 50 });
  assert.strictEqual(cap2.suggestionCount, 2, '总建议数不得超过 --layout-suggestions-max=2');
  assert.strictEqual(cap2.maxSuggestions, 2);
  assert.strictEqual(cap2.rotationSuggestionCount, 2, '旋转建议也必须受总建议预算约束');
  assert.strictEqual(cap2.translationSuggestionCount, 0, '旋转占满 2 个建议预算后不再追加平移');
  const cap3 = routingOpt.optimizeLayout(pcb, { maxSuggestions: 3, maxDisplacementMil: 50 });
  assert.strictEqual(cap3.suggestionCount, 3);
  assert.strictEqual(cap3.rotationSuggestionCount, 2);
  assert.strictEqual(cap3.translationSuggestionCount, 1, '平移占用剩余预算而非突破上限');
  const auto = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'auto', maxLayoutMoves: 2, maxLayoutSuggestions: 12 });
  assert.ok(auto.action && auto.action.type === 'pcb.apply_layout_plan');
  const moves = auto.action.params.moves;
  assert.strictEqual(moves.length, 2, 'auto 每轮移动上限为 2');
  const rotMove = moves.find((m) => m.designator === 'R1');
  const transMove = moves.find((m) => m.designator === 'U1');
  assert.ok(rotMove && rotMove.rotation === 180, 'auto 应选择旋转建议 R1');
  assert.ok(transMove && transMove.x === 280 && transMove.y === 250, 'auto 必须为干扰驱动平移 U1 保留名额: ' + JSON.stringify(moves));
  assert.ok(auto.action.placement.initialTotalHpwlMil === 1040 && auto.action.placement.postRotationTotalHpwlMil === 820, '布局动作应保留旋转前后 HPWL 基线证据');
  const limited = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'advise', maxLayoutSuggestions: 1 });
  assert.ok(limited.layoutAdvice && limited.layoutAdvice.suggestionCount <= 1 && limited.layoutAdvice.rotationSuggestionCount <= 1, '--layout-suggestions-max=1 同样约束旋转与总建议数');
  const planSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'plan.js'), 'utf8');
  assert.ok(planSrc.includes('interferencePool') && planSrc.includes('Math.floor(maxMoves / 2)'), 'auto/on 选择必须为干扰平移保留名额');
  // 2027-01-02（第五轮 O4）：on 同样保留干扰平移名额；maxMoves=1 时宁取 1 个干扰平移也不让旋转占满
  const autoMoves1 = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'auto', maxLayoutMoves: 1, maxLayoutSuggestions: 12 });
  assert.ok(autoMoves1.action && autoMoves1.action.params.moves.length === 1, 'auto maxMoves=1 应只选 1 个动作');
  assert.strictEqual(autoMoves1.action.params.moves[0].designator, 'U1', 'auto maxMoves=1 必须优先保留干扰平移 U1: ' + JSON.stringify(autoMoves1.action.params.moves));
  const autoMoves2 = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'auto', maxLayoutMoves: 2, maxLayoutSuggestions: 12 });
  assert.ok(autoMoves2.action && autoMoves2.action.params.moves.length === 2, 'auto maxMoves=2 应选 2 个动作');
  assert.ok(autoMoves2.action.params.moves.some((m) => m.designator === 'R1' && m.rotation === 180)
    && autoMoves2.action.params.moves.some((m) => m.designator === 'U1'), '旋转数量≥moves 上限时 auto 仍必须含干扰平移 U1: ' + JSON.stringify(autoMoves2.action.params.moves));
  assert.ok(autoMoves2.skipped && autoMoves2.skipped.some((s) => s.evidence && s.evidence.kind === 'pcb-layout-deferred' && s.evidence.deferredCount === 1), 'auto 受 moves 上限截断时必须记录下一轮自动续做条目: ' + JSON.stringify(autoMoves2.skipped));
  assert.ok(autoMoves2.layoutAdvice && autoMoves2.layoutAdvice.deferredCount === 1, 'layoutAdvice.deferredCount 应反映未发放可自动执行候选数');
  const onMoves1 = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'on', maxLayoutMoves: 1, maxLayoutSuggestions: 12 });
  assert.ok(onMoves1.action && onMoves1.action.params.moves.length === 1, 'on maxMoves=1 应只选 1 个动作');
  assert.strictEqual(onMoves1.action.params.moves[0].designator, 'U1', 'on 也必须为干扰平移保留名额: ' + JSON.stringify(onMoves1.action.params.moves));
  const onMoves2 = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'on', maxLayoutMoves: 2, maxLayoutSuggestions: 12 });
  assert.ok(onMoves2.action && onMoves2.action.params.moves.length === 2, 'on maxMoves=2 应选 2 个动作');
  assert.ok(onMoves2.action.params.moves.some((m) => m.designator === 'R1' && m.rotation === 180)
    && onMoves2.action.params.moves.some((m) => m.designator === 'U1'), 'on 应选择 1 旋转 + 1 干扰平移: ' + JSON.stringify(onMoves2.action.params.moves));
  for (const cap of [1, 2, 5, 12]) {
    const budget = routingOpt.optimizeLayout(pcb, { maxSuggestions: cap, maxDisplacementMil: 50 });
    assert.ok(budget.suggestionCount <= cap, `suggestionCount(${budget.suggestionCount}) 不得超过 maxSuggestions=${cap}`);
    assert.ok(budget.rotationSuggestionCount <= Math.min(8, cap), `旋转条数(${budget.rotationSuggestionCount}) 不得超过 min(8,${cap})`);
  }
  const pureRotation = routingOpt.optimizeLayout(buildRotationHpwlFixture(), { maxSuggestions: 1, maxDisplacementMil: 50 });
  assert.strictEqual(pureRotation.rotationSuggestionCount, 1, '总预算=1 且无干扰平移时应正常保留旋转建议');
});

test('第四轮 F5：P11 轮廓解析守卫保持旧式绝对坐标语义并拒绝 M/m 与前导多组数字', () => {
  const commonLib = require('../scripts/common.js');
  const planLib = require('../scripts/plan.js');
  assert.deepStrictEqual(commonLib.parseOutlinePolylinePoints([0, 0, 'l', 10, 0, 'l', 10, 10]), [[0, 0], [10, 0], [10, 10]], '小写 l 仍按旧实现绝对坐标解释');
  assert.deepStrictEqual(commonLib.parseOutlinePolylinePoints([0, 0, 'L', 10, 0, 'l', 5, 5]), [[0, 0], [10, 0], [5, 5]], '小写 l 不得落入 SVG 相对坐标语义');
  assert.strictEqual(commonLib.parseOutlinePolylinePoints([0, 0, 'L', 10, 0, 'M', 3, 3, 4, 4]), null, 'M 指令不得被旧式轮廓解析接管');
  assert.strictEqual(commonLib.parseOutlinePolylinePoints([0, 0, 'm', 5, 5, 'l', 10, 0, 'l', 0, 10]), null, 'm 指令不得被旧式轮廓解析接管');
  assert.strictEqual(commonLib.parseOutlinePolylinePoints([0, 0, 10, 0, 'L', 20, 20]), null, '前导多组数字必须拒绝');
  assert.strictEqual(commonLib.parseOutlinePolylinePoints([0, 0, 10, 0, 10]), null, '纯数字奇数长度必须拒绝');
  const lowerArc = commonLib.parseOutlinePolylinePoints([0, 0, 'l', 100, 0, 'arc', 90, 100, 100, 'z']);
  const upperArc = commonLib.parseOutlinePolylinePoints([0, 0, 'L', 100, 0, 'ARC', 90, 100, 100, 'Z']);
  assert.ok(Array.isArray(lowerArc) && lowerArc.length > 3, '小写 arc 应按旧实现采样');
  assert.deepStrictEqual(lowerArc, upperArc, '小写 l/arc/z 与大写 L/ARC/Z 必须等价');
  const lowerSource = planLib.parseOutlineSource([0, 0, 'l', 100, 0, 'arc', 90, 100, 100]);
  const upperSource = planLib.parseOutlineSource([0, 0, 'L', 100, 0, 'ARC', 90, 100, 100]);
  assert.ok(lowerSource && upperSource && Math.abs(lowerSource.bounds.maxX - upperSource.bounds.maxX) < 0.01, 'parseOutlineSource 小写与大写边界一致');
  // 2027-01-02（第五轮 O5）：旧实现 Z 是无副作用 token（不闭合/不重置当前点），Z 后接 ARC 必须与旧值一致
  const zAfterArc = planLib.parseOutlineSource([0, 0, 'L', 100, 0, 'Z', 'ARC', 90, 100, 100]);
  assert.ok(zAfterArc && Math.abs(zAfterArc.bounds.maxX - 120.61377) < 0.1, 'Z 后接 ARC 起点不得被 Z 重置: ' + JSON.stringify(zAfterArc && zAfterArc.bounds));
  const zAfterArc2 = planLib.parseOutlineSource([0, 0, 'ARC', 90, 100, 100, 'Z', 'ARC', 90, 0, 100]);
  assert.ok(zAfterArc2 && Math.abs(zAfterArc2.bounds.maxY - 120.61377) < 0.1, 'Z 后接第二个 ARC 必须沿用当前点: ' + JSON.stringify(zAfterArc2 && zAfterArc2.bounds));
  const zAfterArc3 = planLib.parseOutlineSource([0, 0, 'L', 100, 0, 'L', 100, 100, 'Z', 'ARC', -90, 0, 100]);
  assert.ok(zAfterArc3 && Math.abs(zAfterArc3.bounds.minX) < 0.1 && Math.abs(zAfterArc3.bounds.width - 100) < 0.1, 'Z 后接负扫掠 ARC 不得被重置为左凸: ' + JSON.stringify(zAfterArc3 && zAfterArc3.bounds));
  const zLowerAfterArc = planLib.parseOutlineSource([0, 0, 'l', 100, 0, 'z', 'arc', 90, 100, 100]);
  assert.ok(zLowerAfterArc && Math.abs(zLowerAfterArc.bounds.maxX - 120.61377) < 0.1, '小写 z/arc 同样按旧式无副作用 Z 处理');
  // 2027-01-02（第五轮 NB-1）：带前后空白/制表的 Z token 也必须在归一化后剔除，Z 后接 ARC 与旧实现等价
  for (const zToken of [' Z ', '\tZ', '\nz ', ' z']) {
    const spacedZ = planLib.parseOutlineSource([0, 0, 'L', 100, 0, zToken, 'ARC', 90, 100, 100]);
    assert.ok(spacedZ && Math.abs(spacedZ.bounds.maxX - 120.61377) < 0.1, '带空白 Z token(' + JSON.stringify(zToken) + ') 后接 ARC 必须与旧实现一致: ' + JSON.stringify(spacedZ && spacedZ.bounds));
  }
});

test('第四轮 F7：DRC 判定统一、位号属性缺失显式失败、位号恢复失败触发回滚', () => {
  const root = path.join(__dirname, '..');
  const applySrc = fs.readFileSync(path.join(root, 'scripts', 'apply-plan.js'), 'utf8');
  const routingSrc = fs.readFileSync(path.join(root, 'scripts', 'routing-opt.js'), 'utf8');
  const runSrc = fs.readFileSync(path.join(root, 'scripts', 'run.js'), 'utf8');
  const marker = 'const LIVE_APPLIER = `';
  const start = applySrc.indexOf(marker);
  const ends = [applySrc.indexOf('\n`;', start), applySrc.indexOf('\r\n`;', start)].filter((idx) => idx > 0);
  assert.ok(start > 0 && ends.length > 0, 'LIVE_APPLIER 模板起止锚点必须存在');
  const liveBody = applySrc.slice(start + marker.length, Math.min.apply(null, ends)).replace(/\r\n/g, '\n');
  const helperStart = liveBody.indexOf('function __drcGateFailed(drc, maxViolations) {');
  const helperEnd = liveBody.indexOf('\n}\n', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart && liveBody.slice(helperStart, helperEnd).includes('function __drcGateFailed(drc, maxViolations)'), '必须存在统一的 __drcGateFailed 判定助手（锚点非空且函数名匹配）');
  const drcFailedFn = new Function(
    'function __text(v){ return v === null || v === undefined ? "" : String(v).trim(); }\n'
    + 'function __finite(v){ const n = Number(v); return Number.isFinite(n) ? n : null; }\n'
    + liveBody.slice(helperStart, helperEnd + 2) + '\nreturn __drcGateFailed;'
  )();
  assert.strictEqual(drcFailedFn({ state: 'failed', totalCount: 0 }, 0), true, 'state=failed 且计数 0 也必须判失败');
  assert.strictEqual(drcFailedFn({ state: 'passed', totalCount: 1 }, 0), true, '违规数超过上限必须判失败');
  assert.strictEqual(drcFailedFn({ state: 'passed', totalCount: 2 }, 2), false, '未超过显式上限时放行');
  assert.strictEqual(drcFailedFn({ state: 'failed', totalCount: 0 }, 2), true, 'failed/0 即使 max>0 也必须判失败并触发回滚');
  assert.strictEqual(drcFailedFn({ state: 'passed', totalCount: 0 }, 0), false, 'passed/0 必须放行');
  assert.strictEqual(drcFailedFn(null, 0), false);
  assert.ok(/if \(drc && __drcGateFailed\(drc, 0\) && rerouteScope === 'local'\)[\s\S]{0,320}?__fallbackFullReroute\(/.test(liveBody), 'move_component/modify_silk 降级 failed/0 必须进入 fallback 清线整板重布');
  assert.ok(/if \(drc && __drcGateFailed\(drc, 0\)\)[\s\S]{0,220}?throw new Error\('移动器件后 DRC/.test(liveBody), 'move_component failed/0 终检必须抛错回滚');
  assert.strictEqual((liveBody.match(/__drcGateFailed\(drc, 0\)/g) || []).length, 4, 'move_component/modify_silk 降级的局部回退与终检必须统一使用 predicate');
  assert.ok((liveBody.match(/__drcGateFailed\(drc, p\.maxDrcViolations\)/g) || []).length >= 3, 'auto_relayout 与 apply_layout_plan 必须统一使用 predicate');
  assert.ok(!/drc\.state === 'failed' && drc\.totalCount > 0/.test(liveBody), '不得保留旧的内联 DRC 判定');
  assert.ok(applySrc.includes("throw new Error('旋转后位号朝向恢复失败'") && applySrc.includes('rollbackDesignatorClean'), '位号恢复失败必须抛错回滚并把回滚位号失败纳入 restoredClean');
  assert.ok(!applySrc.includes('可在下一轮 modify 由位号朝向规范化自动修复'), '不得再以成功告警放行位号恢复失败');
  // 2027-01-02（第五轮 O7c）：故障注入——位号恢复失败/错误必须抛错，且上层 catch 走确定性坐标/铜箔回滚链
  const restoreHelperStart = liveBody.indexOf('function __assertDesignatorRestoreClean(designatorNormalize) {');
  const restoreHelperEnd = liveBody.indexOf('\n}\n', restoreHelperStart);
  assert.ok(restoreHelperStart > 0 && restoreHelperEnd > restoreHelperStart && liveBody.slice(restoreHelperStart, restoreHelperEnd).includes('function __assertDesignatorRestoreClean('), '必须存在统一的位号恢复校验助手（锚点非空且函数名匹配）');
  const assertRestore = new Function(
    'function __text(v){ return v === null || v === undefined ? "" : String(v).trim(); }\n'
    + liveBody.slice(restoreHelperStart, restoreHelperEnd + 2) + '\nreturn __assertDesignatorRestoreClean;'
  )();
  assert.throws(() => assertRestore({ failed: 1, errors: [], items: [] }), /旋转后位号朝向恢复失败 1 个/, 'failed>0 必须抛错触发回滚');
  assert.throws(() => assertRestore({ failed: 0, errors: ['timeout'], items: [] }), /timeout/, 'errors 非空必须抛错触发回滚');
  assert.throws(() => assertRestore({ failed: 0, errors: [], items: [{ ok: false, designator: 'R1', reason: 'readback-mismatch' }] }), /R1:readback-mismatch/, '单项失败必须抛错触发回滚');
  assert.doesNotThrow(() => assertRestore({ failed: 0, errors: [], items: [{ ok: true, designator: 'R1' }] }), '全部成功不得抛错');
  assert.ok(liveBody.includes('__assertDesignatorRestoreClean(designatorNormalize);'), 'apply_layout_plan 必须调用统一校验助手');
  assert.ok(/catch \(gateError\)[\s\S]{0,700}?__pcbGateRollback\(baselinePositions, groupCommitted \? null : groupId, copperBaseline\)[\s\S]{0,400}?__restoreRotatedDesignators\(designatorBaseline\)/.test(liveBody), '位号恢复抛错后 catch 必须执行确定性坐标/铜箔回滚并恢复基线位号');
  assert.ok(!routingSrc.includes('Math.max(4, baselineHpwl') && !routingSrc.includes('BestinterferenceOk'), '常量恒等表达式与冗余判定应清理');

  // F7b：提取 readbackPcbRelayout 做行为测试（位号属性行缺失时不得静默跳过）
  const fnStart = runSrc.indexOf('function readbackPcbRelayout');
  const fnEnd = runSrc.indexOf('function readbackSchematicText', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'readbackPcbRelayout 锚点必须存在');
  const readback = new Function('common', runSrc.slice(fnStart, fnEnd) + '\nreturn readbackPcbRelayout;')({
    text: (value) => (value === null || value === undefined ? '' : String(value).trim())
  });
  const action = {
    id: 'ACT-ROT-RB', type: 'pcb.apply_layout_plan',
    params: { moves: [{ primitiveId: 'C_R1', designator: 'R1', x: 100, y: 100, rotation: 180 }], maxDrcViolations: 0 }
  };
  const baseAttr = { PrimitiveId: 'des-r1', ParentPrimitiveId: 'C_R1', Key: 'Designator', X: 100, Y: 120, Rotation: 0, Mirror: false };
  const mkSnap = (attrRows, components, drc) => ({ pcb: { components, designators: attrRows, drc } });
  const afterComp = [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 180 }];
  const cleanDrc = { state: 'passed', totalCount: 0 };
  const okReadback = readback(action, { readbackValid: true, warnings: [] },
    mkSnap([baseAttr], afterComp, cleanDrc),
    mkSnap([baseAttr], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc));
  assert.strictEqual(okReadback.ok, true, '位号属性行齐全且已恢复时应回读通过: ' + okReadback.error);
  assert.ok(okReadback.compared.some((c) => c.param === 'designator.R1.restored' && c.ok === true), '应输出位号恢复核对项');
  // 2027-01-02（第五轮 O7b）：基线位号行缺失只记 warning 不误杀；基线有而回读缺失必须显式失败
  const missingBaseline = readback(action, { readbackValid: true, warnings: [] },
    mkSnap([baseAttr], afterComp, cleanDrc),
    mkSnap([], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc));
  assert.strictEqual(missingBaseline.ok, true, '基线位号属性缺失（历史/无位号快照）不应误杀回读: ' + JSON.stringify(missingBaseline));
  assert.ok((missingBaseline.warnings || []).includes('designator-baseline-missing.R1'), '基线缺失必须写入 warning: ' + JSON.stringify(missingBaseline.warnings));
  assert.ok(missingBaseline.compared.some((c) => c.param === 'designator.R1.restored' && c.ok === true && c.missing === 'baseline' && c.skipped === true), 'compared 必须记录基线缺失跳过而不失败');
  assert.ok(!missingBaseline.mismatches.some((m) => /designator/.test(m)), '基线缺失不得产生 designator 失败项');
  const missingAfter = readback(action, { readbackValid: true, warnings: [] },
    mkSnap([], afterComp, cleanDrc),
    mkSnap([baseAttr], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc));
  assert.strictEqual(missingAfter.ok, false, '回读位号属性缺失时旋转回读必须失败');
  assert.ok(missingAfter.mismatches.includes('designator-missing.R1'), '必须显式报告 designator-missing.R1: ' + JSON.stringify(missingAfter.mismatches));
  assert.ok(missingAfter.compared.some((c) => c.param === 'designator.R1.restored' && c.ok === false && c.missing === 'after'));
  // 2027-01-02（第五轮 NB-8）：有移动但回读缺失器件集合时不得静默跳过位置核对
  const missingAfterComps = readback(action, { readbackValid: true, warnings: [] },
    mkSnap([baseAttr], [], cleanDrc),
    mkSnap([baseAttr], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc));
  assert.strictEqual(missingAfterComps.ok, false, '回读缺失器件集合时必须失败');
  assert.ok(missingAfterComps.mismatches.includes('after-components-missing'), '缺失回读器件集合必须显式报告: ' + JSON.stringify(missingAfterComps.mismatches));
  const rollbackMissingComps = readback(action, { rolledBack: true, isolatedFailure: true, readbackValid: true, warnings: [] },
    mkSnap([baseAttr], [], cleanDrc),
    mkSnap([baseAttr], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc));
  assert.strictEqual(rollbackMissingComps.ok, false, '回滚路径缺失器件集合时必须失败');
  assert.ok(rollbackMissingComps.mismatches.includes('rollback-after-components-missing'));
  assert.ok(rollbackMissingComps.compared.some((c) => c.param === 'rollback.componentPositions' && c.ok === false));
  const rollbackMissingAttr = readback(action, { rolledBack: true, isolatedFailure: true, readbackValid: true, warnings: [] },
    mkSnap([], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc),
    mkSnap([baseAttr], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc));
  assert.strictEqual(rollbackMissingAttr.ok, false, '回滚路径基线有而回读位号缺失也不得静默通过');
  assert.ok(rollbackMissingAttr.mismatches.some((m) => /rollback-designator-missing/.test(m)), '回滚缺失应显式列入 mismatches: ' + JSON.stringify(rollbackMissingAttr.mismatches));
  assert.ok(rollbackMissingAttr.compared.some((c) => c.param === 'rollback.componentPositions' && c.ok === false));
  const rollbackBaselineMissing = readback(action, { rolledBack: true, isolatedFailure: true, readbackValid: true, warnings: [] },
    mkSnap([baseAttr], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc),
    mkSnap([], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc));
  assert.strictEqual(rollbackBaselineMissing.ok, true, '回滚路径基线位号缺失应只告警不误杀: ' + JSON.stringify(rollbackBaselineMissing));
  assert.ok((rollbackBaselineMissing.warnings || []).includes('designator-baseline-missing.R1'), '回滚基线缺失必须写入 warning');
  const rollbackOk = readback(action, { rolledBack: true, isolatedFailure: true, readbackValid: true, warnings: [] },
    mkSnap([baseAttr], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc),
    mkSnap([baseAttr], [{ PrimitiveId: 'C_R1', Designator: 'R1', X: 100, Y: 100, Rotation: 0 }], cleanDrc));
  assert.strictEqual(rollbackOk.ok, true, '位号属性齐全且恢复基线时隔离回滚应通过');
});

test('第五轮 O7c：位号朝向恢复失败抛错后进入确定性回滚，恢复基线坐标与铜箔', async () => {
  const root = path.join(__dirname, '..');
  const applySrc = fs.readFileSync(path.join(root, 'scripts', 'apply-plan.js'), 'utf8');
  const marker = 'const LIVE_APPLIER = `';
  const start = applySrc.indexOf(marker);
  const ends = [applySrc.indexOf('\n`;', start), applySrc.indexOf('\r\n`;', start)].filter((idx) => idx > 0);
  assert.ok(start > 0 && ends.length > 0, 'LIVE_APPLIER 模板起止锚点必须存在');
  const liveBody = applySrc.slice(start + marker.length, Math.min.apply(null, ends)).replace(/\r\n/g, '\n');
  const helperStart = liveBody.indexOf('function __assertDesignatorRestoreClean(designatorNormalize) {');
  const helperEnd = liveBody.indexOf('\n}\n', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart && liveBody.slice(helperStart, helperEnd).includes('function __assertDesignatorRestoreClean('), '位号恢复校验助手提取必须非空且函数名匹配');
  const assertRestore = new Function(
    'function __text(v){ return v === null || v === undefined ? "" : String(v).trim(); }\n'
    + liveBody.slice(helperStart, helperEnd + 2) + '\nreturn __assertDesignatorRestoreClean;'
  )();
  assert.throws(() => assertRestore({ failed: 1, errors: [], items: [] }), /旋转后位号朝向恢复失败 1 个/, '位号恢复失败必须抛错进入回滚');
  const rbStart = liveBody.indexOf('async function __pcbGateRollback(');
  const rbEnd = liveBody.indexOf('\nasync function __executeAction(', rbStart);
  assert.ok(rbStart > 0 && rbEnd > rbStart && liveBody.slice(rbStart, rbEnd).includes('async function __pcbGateRollback('), '__pcbGateRollback 提取必须非空且函数名匹配');
  const calls = { modify: [], restoreCopper: [], commit: [], pours: 0 };
  const edaStub = {
    pcb_Document: {
      beginCommandGroup: async () => ({ groupId: 'rb-group' }),
      commitCommandGroup: async (id) => { calls.commit.push(id); return true; }
    },
    pcb_PrimitiveComponent: { modify: async (id, target) => { calls.modify.push({ id, target }); } },
    pcb_Drc: { checkDetailed: async () => ({ state: 'passed', totalCount: 0, violations: [] }) }
  };
  const copperBaseline = { ok: true, vias: [{ net: 'GND' }], lines: [{ net: 'N1' }] };
  const rb = new Function(
    'eda', '__sleep', '__restoreBaselineCopper', '__restoreGndStitchingVias', '__rebuildPcbPours',
    'function __text(v){ return v === null || v === undefined ? "" : String(v).trim(); }\n'
    + 'function __finite(v){ const n = Number(v); return Number.isFinite(n) ? n : null; }\n'
    + 'function __clean(v){ return v; }\n'
    + 'function __drcViolationBrief(){ return []; }\n'
    + liveBody.slice(rbStart, rbEnd) + '\nreturn __pcbGateRollback;'
  )(
    edaStub,
    async () => {},
    async (baseline) => { calls.restoreCopper.push(baseline); return { ok: true, restoredLines: 1, restoredVias: 1 }; },
    async () => ({ ok: true, restoredCount: 1 }),
    async () => { calls.pours += 1; return { ok: true, pourCount: 2 }; }
  );
  const result = await rb([{ id: 'C_U1', x: 660, y: 780, rotation: 0, layer: 1 }], null, copperBaseline);
  assert.deepStrictEqual(calls.modify, [{ id: 'C_U1', target: { x: 660, y: 780, rotation: 0, layer: 1 } }], '回滚必须把器件坐标恢复为基线值');
  assert.strictEqual(calls.restoreCopper.length, 1);
  assert.strictEqual(calls.restoreCopper[0], copperBaseline, '回滚必须按基线精确恢复走线/过孔');
  assert.strictEqual(result.copperRestore.ok, true);
  assert.strictEqual(result.rollbackCommandGroup, 'committed');
  assert.ok(calls.commit.includes('rb-group'), '回滚命令组必须提交关闭');
  assert.strictEqual(result.postRestoreDrc.state, 'passed');
  assert.strictEqual(result.postRestoreDrc.totalCount, 0);
  assert.ok(calls.pours >= 1, '回滚后必须重建铺铜');
  // 2027-01-02（第五轮 NB-4）：直接向 pcb_PrimitiveAttribute.modify 注入异常，验证 __restoreRotatedDesignators 报告 failed 并触发统一校验抛错
  const rdStart = liveBody.indexOf('async function __restoreRotatedDesignators(baselineMap) {');
  const rdEnd = liveBody.indexOf('\n}\n', rdStart);
  assert.ok(rdStart > 0 && rdEnd > rdStart && liveBody.slice(rdStart, rdEnd).includes('async function __restoreRotatedDesignators('), '__restoreRotatedDesignators 提取必须非空且函数名匹配');
  const makeRestoreHelper = (edaStubForAttrs) => new Function(
    'eda', '__getAll', '__state', '__sleep',
    'function __text(v){ return v === null || v === undefined ? "" : String(v).trim(); }\n'
    + 'function __finite(v){ const n = Number(v); return Number.isFinite(n) ? n : null; }\n'
    + 'function __errorText(e){ return String(e && e.message || e); }\n'
    + liveBody.slice(rdStart, rdEnd + 2) + '\nreturn __restoreRotatedDesignators;'
  )(edaStubForAttrs, async (fn) => fn(), (x) => x, async () => {});
  const baselineMap = new Map([['C_R1', { attrId: 'attr-1', designator: 'R1', x: 100, y: 120, rotation: 0, mirror: false }]]);
  const liveAttrRow = () => ({ PrimitiveId: 'attr-1', ParentPrimitiveId: 'C_R1', Key: 'Designator', X: 100, Y: 150, Rotation: 180, Mirror: false });
  let attrModifyCalls = 0;
  const failedModifyEda = {
    pcb_PrimitiveAttribute: {
      getAll: async () => [liveAttrRow()],
      modify: async () => { attrModifyCalls += 1; throw new Error('modify boom'); }
    }
  };
  const failedRestoreReport = await makeRestoreHelper(failedModifyEda)(baselineMap);
  assert.strictEqual(attrModifyCalls, 1, '故障注入应调用一次 pcb_PrimitiveAttribute.modify');
  assert.strictEqual(failedRestoreReport.failed, 1, 'modify 抛错必须计入 failed>0');
  assert.ok(failedRestoreReport.errors.some((msg) => /R1: modify boom/.test(msg)), '错误必须归集到 designatorNormalize.errors');
  assert.throws(() => assertRestore(failedRestoreReport), /旋转后位号朝向恢复失败 1 个/, '真实 modify 故障必须经统一校验抛错进入回滚');
  const okModifyEda = {
    pcb_PrimitiveAttribute: {
      getAll: async () => [liveAttrRow()],
      modify: async () => ({ PrimitiveId: 'attr-1' })
    }
  };
  const okRestoreReport = await makeRestoreHelper(okModifyEda)(baselineMap);
  assert.strictEqual(okRestoreReport.restored, 1, 'modify 成功必须恢复 1 个位号');
  assert.strictEqual(okRestoreReport.failed, 0);
  assert.doesNotThrow(() => assertRestore(okRestoreReport), '真实 modify 成功路径不得抛错');
});

function buildManyRotationFixture(includeU1) {
  const pad = (id, net, x, y) => ({ PrimitiveId: id, Net: net, Layer: 1, X: x, Y: y, Pad: ['RECT', 20, 10], Rotation: 0 });
  const components = [];
  const componentPins = {};
  const pads = [];
  const vias = [];
  for (let i = 1; i <= 8; i += 1) {
    const y = 100 + (i - 1) * 70;
    const cid = 'C_R' + i;
    components.push({ PrimitiveId: cid, Designator: 'R' + i, X: 300, Y: y, Rotation: 0, Layer: 1, Footprint: { Name: 'R0603' }, Pads: [] });
    componentPins[cid] = [
      { ParentComponentPrimitiveId: cid, PrimitiveId: 'pad-r' + i + '-a' },
      { ParentComponentPrimitiveId: cid, PrimitiveId: 'pad-r' + i + '-b' }
    ];
    pads.push(pad('pad-r' + i + '-a', 'RA' + i, 330, y), pad('pad-r' + i + '-b', 'RB' + i, 270, y));
    vias.push({ PrimitiveId: 'via-ra' + i, Net: 'RA' + i, X: 150, Y: y }, { PrimitiveId: 'via-rb' + i, Net: 'RB' + i, X: 450, Y: y });
  }
  const lines = [];
  if (includeU1) {
    components.push({ PrimitiveId: 'C_U1', Designator: 'U1', X: 800, Y: 400, Rotation: 0, Layer: 1, Footprint: { Name: 'SOT23' }, Pads: [] });
    componentPins.C_U1 = [
      { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1-a' },
      { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1-b' },
      { ParentComponentPrimitiveId: 'C_U1', PrimitiveId: 'pad-u1-e' }
    ];
    pads.push(
      pad('pad-u1-a', 'NUA', 780, 390),
      pad('pad-u1-b', 'NUB', 780, 410),
      pad('pad-u1-e', 'NUE', 800, 400)
    );
    vias.push(
      { PrimitiveId: 'via-nua', Net: 'NUA', X: 650, Y: 390 },
      { PrimitiveId: 'via-nub', Net: 'NUB', X: 650, Y: 410 },
      { PrimitiveId: 'via-nue', Net: 'NUE', X: 840, Y: 400 }
    );
    lines.push({ PrimitiveId: 'line-x', Net: 'NETX', Layer: 1, StartX: 750, StartY: 400, EndX: 830, EndY: 400, LineWidth: 10 });
  }
  return {
    boardBounds: { minX: 0, minY: 0, maxX: 1200, maxY: 900 },
    components, componentPins, pads, vias, lines, pours: []
  };
}

test('第五轮 NB-6：显式 maxRotationSuggestions 与 ≥8 旋转时 auto/on 仍保留干扰平移名额', () => {
  const routingOpt = require('../scripts/routing-opt.js');
  const planLib = require('../scripts/plan.js');
  const pcb = buildManyRotationFixture(true);
  const full = routingOpt.optimizeLayout(pcb, { maxSuggestions: 12, maxDisplacementMil: 50 });
  assert.strictEqual(full.rotationSuggestionCount, 8, '夹具应产出 8 个旋转建议');
  assert.strictEqual(full.translationSuggestionCount, 1, '夹具应产出 1 个干扰驱动平移建议');
  assert.strictEqual(full.suggestionCount, 9, '默认上限 12 下 8 旋转 + 1 平移 = 9');
  const cases = [
    { opts: { maxSuggestions: 12, maxRotationSuggestions: 0 }, rot: 0, trans: 1, total: 1 },
    { opts: { maxSuggestions: 12, maxRotationSuggestions: 2 }, rot: 2, trans: 1, total: 3 },
    { opts: { maxSuggestions: 12, maxRotationSuggestions: 8 }, rot: 8, trans: 1, total: 9 },
    { opts: { maxSuggestions: 5, maxRotationSuggestions: 10 }, rot: 5, trans: 0, total: 5 },
    { opts: { maxSuggestions: 5, maxRotationSuggestions: 2 }, rot: 2, trans: 1, total: 3 }
  ];
  for (const item of cases) {
    const advice = routingOpt.optimizeLayout(pcb, Object.assign({ maxDisplacementMil: 50 }, item.opts));
    assert.strictEqual(advice.rotationSuggestionCount, item.rot, 'maxRotationSuggestions 边界不符: ' + JSON.stringify(item.opts) + ' -> ' + advice.rotationSuggestionCount);
    assert.strictEqual(advice.translationSuggestionCount, item.trans, '平移预算不符: ' + JSON.stringify(item.opts) + ' -> ' + advice.translationSuggestionCount);
    assert.ok(advice.suggestionCount <= item.opts.maxSuggestions, '总建议数不得超过预算: ' + JSON.stringify(item.opts));
    assert.strictEqual(advice.suggestionCount, item.total, '总建议数应为旋转+平移: ' + JSON.stringify(item.opts));
  }
  const rotationOnly = buildManyRotationFixture(false);
  const pure = routingOpt.optimizeLayout(rotationOnly, { maxSuggestions: 12, maxDisplacementMil: 50 });
  assert.strictEqual(pure.rotationSuggestionCount, 8);
  assert.strictEqual(pure.translationSuggestionCount, 0);
  assert.strictEqual(pure.suggestionCount, 8);
  const pureDisabled = routingOpt.optimizeLayout(rotationOnly, { maxSuggestions: 12, maxRotationSuggestions: 0, maxDisplacementMil: 50 });
  assert.strictEqual(pureDisabled.suggestionCount, 0, '纯旋转板显式关闭旋转上限后不得产生建议');
  const auto4 = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'auto', maxLayoutMoves: 4, maxLayoutSuggestions: 12, maxLayoutDisplacementMil: 50 });
  assert.ok(auto4.action && auto4.action.params.moves.length === 4, 'auto maxMoves=4 应选 4 个动作');
  assert.ok(auto4.action.params.moves.some((m) => m.designator === 'U1'), '旋转数≥4 时 auto 仍必须保留干扰平移 U1: ' + JSON.stringify(auto4.action.params.moves.map((m) => m.designator)));
  assert.strictEqual(auto4.action.params.moves.filter((m) => m.rotation === 180).length, 3, 'auto maxMoves=4 应为 3 旋转 + 1 干扰平移');
  const auto8 = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'auto', maxLayoutMoves: 8, maxLayoutSuggestions: 12, maxLayoutDisplacementMil: 50 });
  assert.ok(auto8.action && auto8.action.params.moves.length === 8, 'auto maxMoves=8 应选 8 个动作');
  assert.ok(auto8.action.params.moves.some((m) => m.designator === 'U1'), '旋转数≥8 时 auto 仍必须保留干扰平移 U1');
  assert.strictEqual(auto8.action.params.moves.filter((m) => m.rotation === 180).length, 7, 'auto maxMoves=8 应为 7 旋转 + 1 干扰平移');
  const on8 = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'on', maxLayoutMoves: 8, maxLayoutSuggestions: 12, maxLayoutDisplacementMil: 50 });
  assert.ok(on8.action && on8.action.params.moves.length === 8 && on8.action.params.moves.some((m) => m.designator === 'U1'), 'on maxMoves=8 同样保留干扰平移 U1');
  const adviseCap = planLib.buildPcbLayoutOptimize({ pcb, layoutOptimizeMode: 'advise', maxRotationSuggestions: 2, maxLayoutSuggestions: 12, maxLayoutDisplacementMil: 50 });
  assert.ok(adviseCap.layoutAdvice && adviseCap.layoutAdvice.rotationSuggestionCount === 2, 'plan 必须透传显式 maxRotationSuggestions=2');
});

test('第五轮 O1/O2/O4：E2E3 快照离线回放（12=3+9、auto R1/R4/C10+R13、HPWL 基线重建与健康）', () => {
  const snapshotPath = path.join(E2E_ROOT, 'rotation-auto-e2e3-20270102', 'out', 'before-snapshot.json');
  localArtifactAvailable(snapshotPath);
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const routingOpt = require('../scripts/routing-opt.js');
  const planLib = require('../scripts/plan.js');
  const runLib = require('../scripts/run.js');
  assert.deepStrictEqual(runLib.inspectSnapshotHealth(snapshot), { ok: true, reasons: [] }, '真实 E2E3 快照健康检查必须通过');
  const padsBefore = JSON.stringify(snapshot.pcb.pads);
  const advice = routingOpt.optimizeLayout(snapshot.pcb, { maxSuggestions: 12, maxDisplacementMil: 200 });
  assert.strictEqual(JSON.stringify(snapshot.pcb.pads), padsBefore, 'E2E3 回放不得修改快照 pads');
  assert.strictEqual(advice.suggestionCount, 12);
  assert.strictEqual(advice.rotationSuggestionCount, 3);
  assert.strictEqual(advice.translationSuggestionCount, 9);
  assert.strictEqual(advice.initialTotalHpwlMil, 16075);
  assert.ok(Math.abs(advice.postRotationTotalHpwlMil - 15960.6) < 0.1, 'postRotationTotalHpwlMil 应≈15960.6: ' + advice.postRotationTotalHpwlMil);
  assert.strictEqual(advice.totalHpwlMil, advice.postRotationTotalHpwlMil, '平移评分 totalHpwlMil 必须等于旋转后基线');
  assert.ok(!advice.suggestions.some((s) => s.kind !== 'rotation' && s.hpwlImprovementMil < 0), 'E2E3 不得产出负收益平移');
  // 手工重算说明：C11 平移同时作用于 VCC 上界与 GND；旋转只改变 VCC 下界，故其 hpwlImprovementMil 保持 159.3 属正确口径
  const c11 = advice.suggestions.find((s) => s.designator === 'C11' && s.kind !== 'rotation');
  assert.ok(c11 && Math.abs(c11.hpwlImprovementMil - 159.3) < 0.1, 'C11 旋转后口径应与手工重算一致（159.3）');
  const auto = planLib.buildPcbLayoutOptimize({ pcb: snapshot.pcb, layoutOptimizeMode: 'auto', maxLayoutSuggestions: 12, maxLayoutMoves: 8, maxLayoutDisplacementMil: 200 });
  const names = auto.action ? auto.action.params.moves.map((m) => m.designator) : [];
  assert.deepStrictEqual(names.slice(0, 4), ['R1', 'R4', 'C10', 'R13'], 'auto 默认应选 R1/R4/C10(180°)+R13: ' + JSON.stringify(names));
  assert.ok(auto.action.params.moves.slice(0, 3).every((m) => m.rotation === 180), '前 3 步应为 180° 旋转');
  // 2027-01-02：on 全量批次若把 3 旋转 + 5 平移捆为一批（215/267=80.5% 走线 >60%）会被迫整板重布并因锐角门禁整体回滚；
  // 规划侧改为旋转精简独立成批优先落盘，平移按局部重布份额分批/顺延下一轮。
  const on = planLib.buildPcbLayoutOptimize({ pcb: snapshot.pcb, layoutOptimizeMode: 'on', maxLayoutSuggestions: 12, maxLayoutMoves: 8, maxLayoutDisplacementMil: 200 });
  assert.ok(on.action && on.action.params.moves.length === 3, 'on 首轮应仅落盘旋转精简批次（3 个），避免与平移同批触发整板重布整批回滚: ' + JSON.stringify(on.action && on.action.params.moves));
  assert.ok(on.action.params.moves.every((m) => m.rotation === 180), 'on 首轮批次必须全部为 180° 旋转');
  assert.deepStrictEqual(on.action.params.moves.map((m) => m.designator), ['R1', 'R4', 'C10']);
  const onBudget = on.action.placement && on.action.placement.localRerouteBudget;
  assert.ok(onBudget && onBudget.eligible === true && onBudget.affectedLines === 62 && onBudget.maxAffectedLines === 160, '旋转批次必须处于局部重布份额内（62/267 ≤ 160）: ' + JSON.stringify(onBudget));
  const onDeferred = (on.skipped || []).find((s) => s.evidence && s.evidence.kind === 'pcb-layout-deferred');
  assert.ok(onDeferred && onDeferred.evidence.deferredReason === 'rotation-first-staging' && onDeferred.evidence.deferredCount === 9, '平移候选应顺延下一轮并记录 rotation-first-staging: ' + JSON.stringify(onDeferred));
  assert.ok((onDeferred.evidence.stagedOutDesignators || []).includes('U3') && (onDeferred.evidence.stagedOutDesignators || []).includes('R13'), '顺延清单必须包含被拆出的平移候选');
  // 平移批预算：模拟旋转已落盘后（使用旋转批 E2E 的 after 快照），on 选择平移时应在 ≤60% 份额内贪心组批并顺延超份额候选
  const afterRotationPath = path.join(E2E_ROOT, 'rotation-auto-e2e3-20270102', 'out', 'after-snapshot.json');
  if (fs.existsSync(afterRotationPath)) {
    const afterRot = JSON.parse(fs.readFileSync(afterRotationPath, 'utf8'));
    const transOnly = planLib.buildPcbLayoutOptimize({ pcb: afterRot.pcb, layoutOptimizeMode: 'on', maxLayoutSuggestions: 12, maxLayoutMoves: 8, maxLayoutDisplacementMil: 200 });
    if (transOnly.action && transOnly.action.params.moves.length) {
      const tb = transOnly.action.placement && transOnly.action.placement.localRerouteBudget;
      assert.ok(tb && tb.affectedLines <= tb.maxAffectedLines, '平移批必须控制在局部重布份额内: ' + JSON.stringify(tb));
      assert.ok(tb.eligible === true, '平移批应可走局部重布: ' + JSON.stringify(tb));
      const transDeferred = (transOnly.skipped || []).find((s) => s.evidence && s.evidence.kind === 'pcb-layout-deferred');
      if (transOnly.layoutAdvice && transOnly.layoutAdvice.suggestionCount > transOnly.action.params.moves.length) {
        assert.ok(transDeferred && ['local-reroute-share-budget', 'move-cap', 'rotation-first-staging'].includes(transDeferred.evidence.deferredReason), '平移批若裁剪候选必须记录顺延原因: ' + JSON.stringify(transDeferred));
      }
    }
  }
  // 2027-01-02（第五轮 O2 E2E3 离线回放）：R13 仍被接受，且所有被接受平移的随迁位号盒与其他可见位号无 4mil 内重叠
  const r13 = advice.suggestions.find((s) => s.designator === 'R13' && s.kind !== 'rotation');
  assert.ok(r13 && r13.dx === -40 && r13.dy === 5, 'R13 应保持 (-40,+5) 干扰驱动平移: ' + JSON.stringify(r13));
  const desRows = (snapshot.pcb.designators || snapshot.pcb.attributes || []).filter((row) => row.Key === 'Designator' && row.ValueVisible !== false && row.BBox);
  const conflicts = (box, ownId, dx, dy) => desRows.some((row) => {
    if (row.ParentPrimitiveId === ownId) return false;
    const b = row.BBox;
    const moved = { minX: box.minX + dx, minY: box.minY + dy, maxX: box.maxX + dx, maxY: box.maxY + dy };
    return moved.minX - b.maxX < 4 && b.minX - moved.maxX < 4 && moved.minY - b.maxY < 4 && b.minY - moved.maxY < 4;
  });
  for (const sug of advice.suggestions.filter((s) => s.kind !== 'rotation')) {
    const comp = (snapshot.pcb.components || []).find((item) => item.Designator === sug.designator);
    assert.ok(comp, '平移建议必须对应真实器件: ' + sug.designator);
    const ownRows = desRows.filter((row) => row.ParentPrimitiveId === comp.PrimitiveId);
    for (const row of ownRows) assert.ok(!conflicts(row.BBox, comp.PrimitiveId, sug.dx, sug.dy), sug.designator + ' 平移后位号与其他可见位号存在 4mil 内重叠');
  }
});

Promise.all(pendingTests).then(() => {
  process.stdout.write(`\n==== 结果: ${passed} PASS, ${skipped} SKIP, ${failed} FAIL ====\n`);
  if (failed) {
    process.stdout.write(failures.map((f) => ` - ${f.name}: ${f.message}`).join('\n') + '\n');
    process.exitCode = 1;
  }
});
