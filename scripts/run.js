#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const jlc = require('./jlc');
const common = require('./common');
const snapshotLib = require('./snapshot');
const auditLib = require('./audit');
const planLib = require('./plan');
const applyLib = require('./apply-plan');
const reportLib = require('./report');
const titleBlockLib = require('./title-block-geometry');
const projectIntegrity = require('./project-integrity');
const oldFrameProvenance = require('./old-frame-provenance');
const bomQuoteLib = require('./bom-quote');
const routingOpt = require('./routing-opt');

const RUN_SCHEMA = 'jlc-eda-live/run/1';
const CAPABILITIES_SCHEMA = 'jlc-eda-live/capabilities/1';
const READBACK_TOLERANCE = 0.01;
const ALLOWED_MODES = new Set(['inspect', 'modify', 'apply', 'preflight']);
const TERMINAL_SESSION_STATUSES = new Set(['closed', 'dead', 'stopped', 'exited']);

// 2027-01-01：跨模型兼容——能力清单单一数据源（--capabilities 输出与 RUN_FLAGS 白名单同源，避免漂移）。
// 描述采用中英双语短句，任意大模型/Agent 无需依赖特定产品协议即可发现模式、参数、退出码、产物与授权边界。
const RUN_FLAG_SPECS = [
  { name: 'mode', kind: 'enum', values: ['inspect', 'preflight', 'modify', 'apply'], default: 'modify', env: null, description: '运行模式 / Run mode。inspect=只读巡检 read-only；preflight=只读预检 read-only gates；modify=备份→审计→受控修改→回读→报告 guarded modification（默认 default）；apply=执行外部计划 run external plan。' },
  { name: 'out', kind: 'path', default: null, env: null, description: '固定产物目录（默认系统临时目录 jlc-eda-live/runs/<工程名>/<mode>）/ Fixed artifact directory.' },
  { name: 'report', kind: 'path', default: null, env: null, description: 'Markdown 报告输出路径 / Markdown report output path.' },
  { name: 'backup', kind: 'path', default: null, env: null, description: '备份目录（默认工程父目录 .jlc-eda-live-backups/<工程名>-<时间戳>）/ Backup directory.' },
  { name: 'cli', kind: 'path', default: null, env: ['JLC_EDA_CLI', 'LCEDA_PRO_CLI', 'EASYEDA_PRO_CLI'], description: '显式指定嘉立创 EDA CLI 可执行文件 / Explicit path to the JLCEDA Pro CLI executable.' },
  { name: 'plan', kind: 'path', default: null, env: null, description: '外部计划文件（apply 模式必填）/ External plan.json (required in apply mode).' },
  { name: 'baseline', kind: 'path', default: null, env: null, description: '基线快照文件（apply 模式必填）/ Baseline snapshot.json (required in apply mode).' },
  { name: 'history-dir', kind: 'list', default: null, env: null, description: '额外历史产物目录，供旧框来源闭环与续做判断 / Extra history artifact directories.' },
  { name: 'history-artifacts', kind: 'list', default: null, env: null, description: '--history-dir 的兼容别名 / Alias of --history-dir.' },
  { name: 'keep-history', kind: 'boolean', default: false, env: null, description: '归档历史产物而非覆盖 / Archive previous run artifacts.' },
  { name: 'repair-existing-frames', kind: 'boolean', default: false, env: null, description: '显式启用旧框受控修复（默认仅在来源闭环时自动升级）/ Explicit controlled old-frame repair.' },
  { name: 'silk-moves-per-run', kind: 'number', min: 0, max: 40, default: 1, env: ['JLC_SILK_MOVES_PER_RUN'], description: '每轮丝印碰撞逃逸移动上限 / Max silk-collision escape moves per run.' },
  { name: 'pcb-relayout', kind: 'enum', values: ['auto', 'native', 'off'], default: 'auto', env: ['JLC_PCB_RELAYOUT'], description: 'PCB 全局重布局策略；native 为原生盲排，需用户显式授权 / Global PCB relayout policy; native is blind auto-layout and requires explicit user authorization.' },
  { name: 'pcb-layout-plan', kind: 'path', default: null, env: ['JLC_PCB_LAYOUT_PLAN'], description: '回灌 Agent 生成的 jlc-eda-live/pcb-layout-plan/v1 布局计划 / Feed an agent-generated PCB layout plan.' },
  { name: 'sch-layout-plan', kind: 'path', default: null, env: null, description: '回灌 Agent 生成的 jlc-eda-live/sch-layout-plan/v1 原理图布局计划 / Feed an agent-generated schematic layout plan.' },
  { name: 'sch-grid-align', kind: 'boolean', default: false, env: ['JLC_SCH_GRID_ALIGN'], description: '显式启用原理图 100mil 网格吸附 / Enable schematic 100mil grid snapping (off by default).' },
  { name: 'pcb-copper-pour', kind: 'enum', values: ['advise', 'on', 'off'], default: 'advise', env: ['JLC_PCB_COPPER_POUR'], description: '铺铜策略；advise 仅建议，on 需用户显式授权后按硬条件创建 / Copper pour policy; advise only advises, on requires explicit user authorization.' },
  { name: 'copper-pour-net', kind: 'string', default: 'GND', env: ['JLC_COPPER_POUR_NET'], description: '铺铜网络名（none 允许无网络铜皮）/ Copper pour net name (none = no-net pour).' },
  { name: 'copper-pour-layers', kind: 'list', default: '1,2', env: ['JLC_COPPER_POUR_LAYERS'], description: '铺铜层（1=顶层，2=底层）/ Copper pour layers.' },
  { name: 'copper-pour-inset-mil', kind: 'number', min: 0, default: 20, env: null, description: '矩形兜底轮廓内缩（mil）/ Inset in mil for the fallback rectangle outline.' },
  { name: 'pcb-board-fit', kind: 'enum', values: ['advise', 'auto', 'off'], default: 'advise', env: ['JLC_PCB_BOARD_FIT'], description: '板框适配策略；advise 仅分析外缘留白/圆角建议，auto 需用户显式授权后收缩板框、改为圆角并按新轮廓重建既有铺铜 / Board-outline fit policy; advise only advises, auto requires explicit user authorization.' },
  { name: 'board-fit-margin-mil', kind: 'number', min: 0, max: 200, default: 50, env: null, description: '板框收缩时铜箔内容到板边的最小安全边距（mil）/ Minimum copper-to-edge margin in mil when shrinking the board.' },
  { name: 'board-corner-radius', kind: 'number', min: 0, max: 500, default: 100, env: null, description: '目标板框圆角半径（mil，0=直角；受焊盘/走线安全间距约束会自动收敛）/ Target board corner radius in mil (0 = square; auto-clamped by copper clearance).' },
  { name: 'pcb-thermal-via', kind: 'enum', values: ['advise', 'auto', 'off'], default: 'advise', env: ['JLC_PCB_THERMAL_VIA'], description: '散热过孔策略；advise 仅根据 pcb_heat_via 候选给出建议，auto 需显式授权后在散热 GND 焊盘内添加过孔阵列（DRC 门禁+失败回滚）/ Thermal-via policy; advise only advises, auto requires explicit authorization.' },
  { name: 'thermal-vias-per-pad', kind: 'number', min: 1, max: 9, default: 4, env: null, description: '单个散热焊盘最多过孔数 / Max thermal vias per exposed pad.' },
  { name: 'designator-align', kind: 'enum', values: ['auto', 'advise', 'off'], default: 'auto', env: ['JLC_DESIGNATOR_ALIGN'], description: '位号远离所属器件时的就近归位策略（仅平移位号文本）/ Near-owner designator alignment policy (moves designator text only).' },
  { name: 'bom-quote', kind: 'enum', values: ['online', 'file', 'off'], default: 'online', env: ['JLC_BOM_QUOTE'], description: 'BOM 价格/库存询价策略（只读建议，不改 BOM）/ BOM price & stock quoting policy (advice-only, never edits BOM).' },
  { name: 'bom-quote-file', kind: 'path', default: null, env: ['JLC_BOM_QUOTE_FILE'], description: '离线 BOM 报价输入文件 / Offline BOM quote input file.' },
  { name: 'bom-quote-timeout', kind: 'number', min: 1000, default: 8000, env: null, description: '单次询价超时（ms）/ Per-query timeout in ms.' },
  { name: 'bom-quote-concurrency', kind: 'number', min: 1, max: 8, default: 3, env: null, description: '询价并发数 / Quote query concurrency.' },
  { name: 'bom-quote-alt', kind: 'enum', values: ['on', 'off', 'true', 'false', '1', '0', 'yes', 'no'], default: 'on', env: ['JLC_BOM_QUOTE_ALT'], description: '是否检索等效替代料（off/false/0/no 关闭，on/true/1/yes 开启）/ Enable equivalent alternative search.' },
  { name: 'pcb-routing-optimize', kind: 'enum', values: ['advise', 'auto', 'off'], default: 'advise', env: ['JLC_PCB_ROUTING_OPTIMIZE'], description: '走线 45°/90° 最短精简策略；auto 需用户显式授权 / Routing beautify policy; auto requires explicit user authorization.' },
  { name: 'routing-rewrites-per-run', kind: 'number', min: 0, max: 40, default: 12, env: ['JLC_ROUTING_REWRITES_PER_RUN'], description: '每轮走线精简上限 / Max routing rewrites per run.' },
  { name: 'pcb-layout-optimize', kind: 'enum', values: ['advise', 'auto', 'on', 'off'], default: 'advise', env: ['JLC_PCB_LAYOUT_OPTIMIZE'], description: '路由感知布局与元器件 180° 旋转精简策略（auto 应用旋转精简与异网穿越干扰平移；on 在全量建议池内按同规则选满每轮名额，并按局部重布份额≤60%受影响走线分批、旋转精简独立成批优先落盘，其余候选顺延下一轮）；auto/on 需用户显式授权 / Routing-aware layout with 180-degree rotation simplification; auto/on require explicit user authorization. Batches keep affected copper lines within the local-reroute share (<=60%) and apply rotation-only moves first; remaining candidates are deferred to the next round.' },
  { name: 'layout-suggestions-max', kind: 'number', min: 1, max: 40, default: 12, env: null, description: '布局建议上限 / Max layout suggestions.' },
  { name: 'layout-moves-max', kind: 'number', min: 1, max: 30, default: 8, env: null, description: '每轮布局移动上限 / Max layout moves per run.' },
  { name: 'layout-max-displacement-mil', kind: 'number', min: 10, max: 1000, default: 200, env: null, description: '单器件最大平移（mil）/ Max per-component displacement in mil.' },
  { name: 'routing-acute-allowance', kind: 'number', min: 0, max: 20, default: 0, env: ['JLC_ROUTING_ACUTE_ALLOWANCE'], description: '重布线质量门禁允许相对基线新增的锐角拐角上限（默认 0；放宽仅在用户显式授权时使用并写入证据）/ Allowed acute-corner increase after reroute vs baseline (default 0; relax only with explicit user authorization).' },
  { name: 'title-block-geometry-file', kind: 'path', default: null, env: null, description: '显式标题栏 BBox 证据文件（源哈希校验）/ Explicit title-block BBox evidence file.' },
  { name: 'title-block-calibration-file', kind: 'path', default: null, env: null, description: '覆盖内置标题栏校准规则 / Override built-in title-block calibration.' },
  { name: 'title-block-model-convention', kind: 'string', default: null, env: null, description: '由调用模型从候选证据中选定的标题栏行列方向约定（如 positive-x/negative-y）/ Convention chosen by the calling model from candidate evidence.' },
  { name: 'title-block-template-derivation', kind: 'boolean', default: null, env: null, description: '是否启用内嵌模板标题栏推导（true/false）/ Enable embedded-template title-block derivation.' },
  { name: 'help', kind: 'boolean', default: false, env: null, description: '输出用法与退出码后退出 0 / Print usage with exit codes and exit 0.' },
  { name: 'capabilities', kind: 'boolean', default: false, env: null, description: '输出机器可读能力清单 JSON 后退出 0 / Print this machine-readable capability manifest as JSON and exit 0.' }
];

const RUN_FLAGS = new Set(RUN_FLAG_SPECS.map((spec) => spec.name));

const RUN_USAGE = [
  '用法:',
  '  node scripts/run.js <工程.eprj3> --mode <inspect|preflight|modify|apply> [选项]',
  '  node scripts/run.js --help',
  '  node scripts/run.js --capabilities',
  '',
  '模式:',
  '  inspect    只读巡检（不修改工程）',
  '  preflight  只读预检与门禁',
  '  modify     备份→审计→计划→修改→回读→报告（未传 --mode 时的默认模式）',
  '  apply      执行 --plan 与 --baseline 指定的外部计划',
  '',
  '常用选项:',
  '  --out <dir> --report <file> --backup <dir> --cli <lceda-pro.exe>',
  '  --plan <plan.json> --baseline <snapshot.json>',
  '  --silk-moves-per-run N --pcb-relayout auto|native|off --pcb-layout-plan <file>',
  '  --sch-layout-plan <file> --sch-grid-align',
  '  --pcb-copper-pour advise|on|off --copper-pour-net <net|none> --copper-pour-layers 1,2 --copper-pour-inset-mil N',
  '  --pcb-board-fit advise|auto|off --board-fit-margin-mil N --board-corner-radius N（默认 advise 仅分析外缘留白与圆角；auto 收缩板框+圆角+重建铺铜）',
  '  --pcb-thermal-via advise|auto|off --thermal-vias-per-pad N（默认 advise 仅按 pcb_heat_via 候选建议；auto 添加散热焊盘 GND 过孔阵列）',
  '  --designator-align auto|advise|off',
  '  --pcb-routing-optimize auto|advise|off --routing-rewrites-per-run N（布线精简：默认 advise 仅建议；auto 才删旧建新，DRC 增量门禁）',
  '  --pcb-layout-optimize advise|auto|on|off --layout-suggestions-max N --layout-moves-max N --layout-max-displacement-mil N（默认 advise 仅建议）',
  '  --routing-acute-allowance N（重布线锐角门禁允许新增量，默认 0；需用户显式授权放宽，最高 20）',
  '  --bom-quote online|file|off --bom-quote-file <json> --bom-quote-timeout <ms> --bom-quote-concurrency <1-8> --bom-quote-alt on|off',
  '  --repair-existing-frames --keep-history --history-dir <dir> --history-artifacts <dir>',
  '  --title-block-geometry-file <json> --title-block-calibration-file <json> --title-block-model-convention <id> --title-block-template-derivation true|false',
  '',
  '自描述与跨模型兼容:',
  '  --help          输出本用法与退出码',
  '  --capabilities  输出机器可读 JSON 能力清单（模式/参数/退出码/产物/决策点/授权边界/nextSteps 契约）',
  '  result.json     含 nextSteps 数组（空数组=无脚本化后续），任意大模型依其指令继续执行',
  '',
  '退出码: 0 成功；1 运行/审计/执行失败；2 用法错误（未知参数、非法 --mode 等）。'
].join('\n');

function validateRunCli(parsed) {
  const flags = parsed && parsed.flags || {};
  const errors = [];
  if (Object.prototype.hasOwnProperty.call(flags, 'help')) return { help: true, capabilities: false, errors };
  if (Object.prototype.hasOwnProperty.call(flags, 'capabilities')) return { help: false, capabilities: true, errors };
  const unknown = Object.keys(flags).filter((key) => !RUN_FLAGS.has(key));
  if (unknown.length) errors.push(`未知参数: ${unknown.map((key) => `--${key}`).join(', ')}`);
  if (flags.mode !== undefined && !ALLOWED_MODES.has(String(flags.mode))) {
    errors.push(`不支持的 --mode: ${String(flags.mode)}（允许 inspect、preflight、modify、apply）`);
  }
  return { help: false, capabilities: false, errors };
}

const PCB_STRING_FIELDS = [
  ['layer', 'Layer'],
  ['x', 'X'],
  ['y', 'Y'],
  ['text', 'Text'],
  ['fontFamily', 'FontFamily'],
  ['fontSize', 'FontSize'],
  ['lineWidth', 'LineWidth'],
  ['alignMode', 'AlignMode'],
  ['rotation', 'Rotation'],
  ['reverse', 'Reverse'],
  ['expansion', 'Expansion'],
  ['mirror', 'Mirror'],
  ['primitiveLock', 'PrimitiveLock']
];

const PCB_COMPONENT_FIELDS = [
  ['layer', 'Layer'],
  ['x', 'X'],
  ['y', 'Y'],
  ['rotation', 'Rotation'],
  ['primitiveLock', 'PrimitiveLock'],
  ['addIntoBom', 'AddIntoBom'],
  ['designator', 'Designator'],
  ['name', 'Name'],
  ['uniqueId', 'UniqueId'],
  ['manufacturer', 'Manufacturer'],
  ['manufacturerId', 'ManufacturerId'],
  ['supplier', 'Supplier'],
  ['supplierId', 'SupplierId'],
  ['otherProperty', 'OtherProperty']
];

const PCB_LINE_FIELDS = [
  ['net', 'Net'],
  ['layer', 'Layer'],
  ['startX', 'StartX'],
  ['startY', 'StartY'],
  ['endX', 'EndX'],
  ['endY', 'EndY'],
  ['lineWidth', 'LineWidth'],
  ['primitiveLock', 'PrimitiveLock']
];

const PCB_VIA_FIELDS = [
  ['net', 'Net'],
  ['x', 'X'],
  ['y', 'Y'],
  ['holeDiameter', 'HoleDiameter'],
  ['diameter', 'Diameter'],
  ['viaType', 'ViaType'],
  ['designRuleBlindViaName', 'DesignRuleBlindViaName'],
  ['solderMaskExpansion', 'SolderMaskExpansion'],
  ['primitiveLock', 'PrimitiveLock']
];

// PCB 属性可修改的全部 16 个字段（动作参数名 -> 状态字段名）
const PCB_ATTRIBUTE_FIELDS = [
  ['layer', 'Layer'],
  ['x', 'X'],
  ['y', 'Y'],
  ['key', 'Key'],
  ['value', 'Value'],
  ['keyVisible', 'KeyVisible'],
  ['valueVisible', 'ValueVisible'],
  ['fontFamily', 'FontFamily'],
  ['fontSize', 'FontSize'],
  ['lineWidth', 'LineWidth'],
  ['alignMode', 'AlignMode'],
  ['rotation', 'Rotation'],
  ['reverse', 'Reverse'],
  ['expansion', 'Expansion'],
  ['mirror', 'Mirror'],
  ['primitiveLock', 'PrimitiveLock']
];

// PCB 属性身份字段：修改前后必须保持不变
const PCB_ATTRIBUTE_IDENTITY_FIELDS = ['PrimitiveId', 'ParentPrimitiveId'];

// 原理图矩形快照行使用 TopLeftX/TopLeftY/Width/Height/Rotation，
// 动作参数使用 x/y/width/height/rotation；rotation 必须为 0。
const SCHEMATIC_RECTANGLE_FIELDS = [
  ['x', 'TopLeftX'],
  ['y', 'TopLeftY'],
  ['width', 'Width'],
  ['height', 'Height'],
  ['rotation', 'Rotation']
];

// sch.add_rectangle 动作参数应包含的 8 个字段
const SCHEMATIC_RECTANGLE_PARAM_FIELDS = [
  'projectId',
  'schematicName',
  'pageName',
  'x',
  'y',
  'width',
  'height',
  'rotation'
];

function hasOwn(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value === undefined ? { __undefined: true } : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  return `{${Object.keys(value).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalJson(value[key])}`
  )).join(',')}}`;
}

function sameValue(expected, actual, tolerance) {
  if (typeof expected === 'number' && typeof actual === 'number') {
    if (!Number.isFinite(expected) || !Number.isFinite(actual)) return false;
    const limit = typeof tolerance === 'number' ? tolerance : 0;
    return Math.abs(expected - actual) <= limit;
  }
  return canonicalJson(expected) === canonicalJson(actual);
}

function findById(items, id) {
  const target = common.text(id);
  if (!target) return null;
  return (items || []).find((item) => common.text(item && item.PrimitiveId) === target) || null;
}

function primitiveIdSet(items) {
  return new Set((items || [])
    .map((item) => common.text(item && item.PrimitiveId))
    .filter(Boolean));
}

function findSchematicPage(snapshot, params) {
  const p = params || {};
  return (snapshot && snapshot.schematic && snapshot.schematic.pages || []).find((page) => (
    common.text(page.schematicName) === common.text(p.schematicName)
    && common.text(page.name) === common.text(p.pageName)
  )) || null;
}

function schematicTexts(snapshot, page, params) {
  if (page && Array.isArray(page.texts)) return page.texts;
  const p = params || {};
  return (snapshot && snapshot.schematic && snapshot.schematic.texts || []).filter((item) => (
    common.text(item.schematicName) === common.text(p.schematicName)
    && common.text(item.pageName) === common.text(p.pageName)
  ));
}

function schematicComponents(page) {
  const parts = page && Array.isArray(page.parts) ? page.parts : [];
  const components = page && Array.isArray(page.components) ? page.components : [];
  const seen = new Set();
  return [...parts, ...components].filter((item) => {
    const id = common.text(item && item.PrimitiveId);
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function primitiveIdsFromActionResult(actionResult) {
  const ids = [];
  const add = (value) => {
    if (typeof value !== 'string' && typeof value !== 'number') return;
    const text = common.text(value).trim();
    if (text) ids.push(text);
  };
  const result = actionResult || {};
  const returnValue = result.returnValue;
  add(result.after && result.after.PrimitiveId);
  add(result.primitiveId);
  add(result.getReadback && result.getReadback.PrimitiveId);
  add(returnValue && returnValue.primitiveId);
  add(returnValue && returnValue.PrimitiveId);
  add(returnValue && typeof returnValue.value === 'string' ? returnValue.value : null);
  add(returnValue && returnValue.value && returnValue.value.primitiveId);
  add(returnValue && returnValue.value && returnValue.value.PrimitiveId);
  const unique = [...new Set(ids)];
  return {
    primitiveId: unique[0] || null,
    consistent: unique.length <= 1,
    observed: unique
  };
}

function compareMappedFields(params, actual, mapping) {
  const mismatches = [];
  const compared = [];
  for (const [paramKey, stateKey] of mapping) {
    if (!hasOwn(params, paramKey)) continue;
    const expected = params[paramKey];
    const value = actual ? actual[stateKey] : undefined;
    const ok = sameValue(expected, value, READBACK_TOLERANCE);
    compared.push({
      param: paramKey,
      state: stateKey,
      expected,
      actual: value,
      ok
    });
    if (!ok) mismatches.push(stateKey);
  }
  return { mismatches, compared };
}

function applyStatusMismatches(applyAction) {
  const mismatches = [];
  if (!applyAction) return ['applyAction'];
  if (applyAction.mutated !== true) mismatches.push('apply.mutated');
  if (applyAction.readbackValid !== true) mismatches.push('apply.readbackValid');
  if (applyAction.persisted !== true) mismatches.push('apply.persisted');
  return mismatches;
}

// apply-plan 的独立 get 回读校验：优先使用 getReadbackValid，缺失时回退到 readbackValid。
function applyGetReadbackValid(applyAction) {
  if (!applyAction || typeof applyAction !== 'object') return false;
  if (hasOwn(applyAction, 'getReadbackValid')) return applyAction.getReadbackValid === true;
  return applyAction.readbackValid === true;
}

function readbackCreateAction(action, applyAction, baselineSnapshot, afterSnapshot, config) {
  const params = action.params || {};
  const idInfo = primitiveIdsFromActionResult(applyAction);
  const mismatches = applyStatusMismatches(applyAction);
  const compared = [];
  if (!idInfo.consistent) mismatches.push('primitiveIdConsistency');
  if (!idInfo.primitiveId) mismatches.push('primitiveId');

  const baselineIds = primitiveIdSet(config.baselineItems);
  if (idInfo.primitiveId && baselineIds.has(idInfo.primitiveId)) {
    mismatches.push('primitiveIdInBaseline');
  }

  if (config.requireIdDelta === true) {
    // 新建动作：基线图元一个都不能少，且本动作返回的新 ID 必须出现在基线到快照的新增集合中。
    // 计划可能在同一轮创建多个图元，因此这里按“本动作新 ID 属于增量集合”判定；
    // “执行前后恰好新增一个”由 apply-plan 的实时 idDeltaVerified 逐动作保证。
    const afterIds = primitiveIdSet(config.afterItems);
    const newIds = [...afterIds].filter((id) => !baselineIds.has(id));
    const expectedRemoved = config.expectedRemovedIds instanceof Set ? config.expectedRemovedIds : new Set();
    const missingIds = [...baselineIds].filter((id) => !afterIds.has(id) && !expectedRemoved.has(id));
    if (missingIds.length) mismatches.push('baselinePrimitiveMissing');
    if (!idInfo.primitiveId || !newIds.includes(idInfo.primitiveId)) {
      mismatches.push('newPrimitiveIdDelta');
    }
    if (!applyAction || applyAction.idDeltaVerified !== true) {
      mismatches.push('apply.idDeltaVerified');
    }
    if (!applyGetReadbackValid(applyAction)) {
      mismatches.push('apply.getReadbackValid');
    }
    const getReadback = applyAction && applyAction.getReadback;
    if (!getReadback || typeof getReadback !== 'object') {
      mismatches.push('apply.getReadback');
    } else {
      if (common.text(getReadback.PrimitiveId) !== common.text(idInfo.primitiveId)) {
        mismatches.push('apply.getReadback.PrimitiveId');
      }
      const getResult = compareMappedFields(params, getReadback, config.fields || []);
      mismatches.push(...getResult.mismatches.map((key) => 'apply.getReadback.' + key));
      compared.push(...getResult.compared.map((entry) => Object.assign({}, entry, {
        source: 'apply.getReadback'
      })));
    }
  }

  const afterItem = findById(config.afterItems, idInfo.primitiveId);
  if (!afterItem) mismatches.push(config.missingField || 'snapshotPrimitive');
  if (afterItem) {
    const result = compareMappedFields(params, afterItem, config.fields || []);
    mismatches.push(...result.mismatches);
    compared.push(...result.compared);
  }

  const unique = [...new Set(mismatches)];
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: idInfo.primitiveId,
    ok: unique.length === 0,
    mismatches: unique,
    compared,
    observedPrimitiveIds: idInfo.observed,
    error: unique.length && config.errorPrefix ? config.errorPrefix + unique.join(', ') : null
  };
}

function readbackModifyAction(action, applyAction, afterItems, stateMap) {
  const params = action.params || {};
  const primitiveId = common.text(params.primitiveId) || null;
  const mismatches = applyStatusMismatches(applyAction);
  const afterItem = findById(afterItems, primitiveId);
  if (!afterItem) mismatches.push('snapshotPrimitive');
  const result = afterItem
    ? compareMappedFields(params, afterItem, stateMap)
    : { mismatches: [], compared: [] };
  mismatches.push(...result.mismatches);
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId,
    ok: mismatches.length === 0,
    mismatches: [...new Set(mismatches)],
    compared: result.compared,
    error: null
  };
}

function readbackPcbMoveComponent(action, applyAction, afterSnapshot) {
  const params = action.params || {};
  const primitiveId = common.text(params.primitiveId) || null;
  const isolated = Boolean(applyAction && applyAction.isolatedFailure === true);
  const afterItem = findById((afterSnapshot.pcb && afterSnapshot.pcb.components) || [], primitiveId);
  if (isolated) {
    // 隔离失败的移动已在 apply 事务内回滚到 baseline：回读目标是“器件回到 baselineX/baselineY”，
    // 而不是计划目标点；回滚位置一致即该项 ok（rolledBack），DRC/失败原因作为 warning 保留。
    if (!afterItem) {
      return {
        actionId: action.id || null, type: action.type || null, primitiveId,
        ok: false, mismatches: ['snapshotPrimitive'], compared: [],
        error: '隔离失败并回滚后，新快照中找不到器件'
      };
    }
    const compared = [];
    const mismatches = [];
    const checks = [
      ['x(rollback-baseline)', 'X', hasOwn(params, 'baselineX') ? params.baselineX : params.x],
      ['y(rollback-baseline)', 'Y', hasOwn(params, 'baselineY') ? params.baselineY : params.y],
      ['rotation', 'Rotation', params.rotation]
    ];
    for (const [param, state, expected] of checks) {
      const actual = afterItem[state];
      const ok = sameValue(expected, actual, READBACK_TOLERANCE);
      compared.push({ param, state, expected, actual, ok });
      if (!ok) mismatches.push(state);
    }
    return {
      actionId: action.id || null,
      type: action.type || null,
      primitiveId,
      ok: mismatches.length === 0,
      rolledBack: mismatches.length === 0,
      isolatedFailure: true,
      warnings: [applyAction.error || 'pcb.move_component 隔离失败，已事务回滚到 baseline'],
      mismatches,
      compared,
      error: mismatches.length ? '隔离失败动作的回滚位置回读不一致（回滚可能失败）' : null
    };
  }
  return readbackModifyAction(action, applyAction, (afterSnapshot.pcb && afterSnapshot.pcb.components) || [], PCB_COMPONENT_FIELDS);
}

function readbackSchematicMoveComponent(action, applyAction, afterSnapshot) {
  const params = action.params || {};
  const primitiveId = common.text(params.primitiveId) || null;
  const mismatches = applyStatusMismatches(applyAction);
  const afterPage = findSchematicPage(afterSnapshot, params);
  const afterItem = findById(schematicComponents(afterPage), primitiveId);
  if (!afterItem) mismatches.push('snapshotPrimitive');
  const result = afterItem
    ? compareMappedFields(params, afterItem, [['x', 'X'], ['y', 'Y'], ['rotation', 'Rotation']])
    : { mismatches: [], compared: [] };
  mismatches.push(...result.mismatches);
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId,
    ok: mismatches.length === 0,
    mismatches: [...new Set(mismatches)],
    compared: result.compared,
    error: null
  };
}

function readbackSchModifyString(action, applyAction, afterSnapshot) {
  const params = action.params || {};
  // Source 删旧+增新通道会生成新 primitiveId；优先使用执行结果回传的新 ID，回退到计划旧 ID（Primitive 原地修改）。
  const returnValue = (applyAction && applyAction.returnValue) || {};
  const primitiveId = common.text(returnValue.newPrimitiveId || returnValue.primitiveId || params.primitiveId) || null;
  const mismatches = applyStatusMismatches(applyAction);
  const afterPage = findSchematicPage(afterSnapshot, params);
  let afterItem = findById(schematicTexts(afterSnapshot, afterPage, params), primitiveId);
  // 新会话快照若采集于旧索引/ID 未刷新，再按“技能戳文本 + 目标坐标/内容”兜底匹配。
  if (!afterItem) {
    afterItem = schematicTexts(afterSnapshot, afterPage, params).find((item) => {
      const content = common.text(item.Content);
      return /JLC[\s_-]*EDA[\s_-]*LIVE/i.test(content)
        && sameValue(item.X, params.x, READBACK_TOLERANCE)
        && sameValue(item.Y, params.y, READBACK_TOLERANCE);
    }) || null;
  }
  if (!afterItem) mismatches.push('snapshotText');
  if (afterItem) {
    if (!sameValue(afterItem.X, params.x, READBACK_TOLERANCE)) mismatches.push('X');
    if (!sameValue(afterItem.Y, params.y, READBACK_TOLERANCE)) mismatches.push('Y');
    if (common.text(afterItem.Content) !== common.text(params.content)) mismatches.push('Content');
  }
  const unique = [...new Set(mismatches)];
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId,
    ok: unique.length === 0,
    mismatches: unique,
    compared: [],
    error: null
  };
}

function readbackSchApplyLayout(action, applyAction, afterSnapshot) {
  const params = action.params || {};
  const moves = Array.isArray(params.moves) ? params.moves : [];
  const mismatches = applyStatusMismatches(applyAction);
  const afterPage = findSchematicPage(afterSnapshot, params);
  const comps = schematicComponents(afterPage);
  const compared = [];
  for (const move of moves) {
    const id = common.text(move.primitiveId);
    const item = findById(comps, id);
    const ok = Boolean(item)
      && sameValue(item.X, move.x, READBACK_TOLERANCE)
      && sameValue(item.Y, move.y, READBACK_TOLERANCE);
    compared.push({ primitiveId: id, expected: [move.x, move.y], actual: item ? [item.X, item.Y] : null, ok });
    if (!ok) mismatches.push(id);
  }
  const unique = [...new Set(mismatches)];
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: null,
    ok: unique.length === 0,
    mismatches: unique,
    compared,
    error: null
  };
}

function readbackPcbRelayout(action, applyAction, afterSnapshot, baselineSnapshot) {
  const params = action.params || {};
  const rolledBack = Boolean(applyAction && applyAction.rolledBack === true);
  const isolated = Boolean(applyAction && applyAction.isolatedFailure === true);
  const applyOk = Boolean(applyAction && applyAction.readbackValid === true && !applyAction.error);
  const drcRaw = afterSnapshot && afterSnapshot.pcb && afterSnapshot.pcb.drc;
  const drc = drcRaw && drcRaw.value && typeof drcRaw.value === 'object' ? drcRaw.value : drcRaw;
  const drcTotal = drc && Number.isFinite(drc.totalCount) ? drc.totalCount : null;
  const gateMax = Number.isFinite(params.maxDrcViolations) ? params.maxDrcViolations : 0;
  const drcOk = drcTotal === null || drcTotal <= gateMax;
  const compared = [
    { param: 'apply.readbackValid', expected: true, actual: Boolean(applyAction && applyAction.readbackValid), ok: applyOk }
  ];
  if (drcTotal !== null) {
    compared.push({ param: 'after.drc.totalCount', expected: gateMax, actual: drcTotal, ok: drcOk });
  }
  const warnings = Array.isArray(applyAction && applyAction.warnings) ? applyAction.warnings.slice() : [];
  if (applyAction && applyAction.error) warnings.push(applyAction.error);
  const moves = Array.isArray(params.moves) ? params.moves : [];
  const compsOf = (snap) => (snap && snap.pcb && Array.isArray(snap.pcb.components) ? snap.pcb.components : []);
  const findComp = (components, move) => components.find((c) => (
    (move.primitiveId && common.text(c && c.PrimitiveId) === common.text(move.primitiveId))
    || (!move.primitiveId && move.designator && common.text(c && c.Designator) === common.text(move.designator))
  )) || components.find((c) => (
    move.designator && common.text(c && c.Designator) === common.text(move.designator)
  )) || null;
  const normDeg = (value) => ((Number(value) % 360) + 360) % 360;
  const degDiff = (a, b) => Math.abs(normDeg(normDeg(a) - normDeg(b) + 180) - 180);
  const designatorsOf = (snap) => (snap && snap.pcb && Array.isArray(snap.pcb.designators)
    ? snap.pcb.designators
    : (snap && snap.pcb && Array.isArray(snap.pcb.attributes)
      ? snap.pcb.attributes.filter((a) => common.text(a && a.Key) === 'Designator')
      : []));
  const afterComps = compsOf(afterSnapshot);
  const baselineComps = compsOf(baselineSnapshot);
  const afterDesignators = designatorsOf(afterSnapshot);
  const baselineDesignators = designatorsOf(baselineSnapshot);
  const verifyMovedPositions = () => {
    const issues = [];
    if (!moves.length) return issues;
    // 2027-01-02（第五轮 NB-8）：有移动动作但回读缺失器件集合时不得静默跳过位置核对。
    if (!afterComps.length) {
      issues.push('after-components-missing');
      return issues;
    }
    for (const move of moves) {
      const afterComp = findComp(afterComps, move);
      if (!afterComp) {
        issues.push(`component-missing.${common.text(move.designator) || common.text(move.primitiveId)}`);
        continue;
      }
      const id = common.text(move.designator) || common.text(move.primitiveId);
      const xOk = Math.abs(Number(afterComp.X) - Number(move.x)) <= 0.2;
      const yOk = Math.abs(Number(afterComp.Y) - Number(move.y)) <= 0.2;
      compared.push({ param: `component.${id}.xy`, expected: { x: move.x, y: move.y }, actual: { x: afterComp.X, y: afterComp.Y }, ok: xOk && yOk });
      if (!(xOk && yOk)) issues.push(`component-position.${id}`);
      if (move.rotation !== undefined && move.rotation !== null) {
        const rotOk = degDiff(afterComp.Rotation, move.rotation) <= 0.5;
        compared.push({ param: `component.${id}.rotation`, expected: normDeg(move.rotation), actual: normDeg(afterComp.Rotation), ok: rotOk });
        if (!rotOk) issues.push(`component-rotation.${id}`);
        const baseComp = findComp(baselineComps, move);
        const rotationChanged = Boolean(baseComp) && degDiff(move.rotation, baseComp.Rotation) > 0.5;
        // 旋转器件后位号属性应恢复到基线位置/朝向（避免被 EDA 自动旋转成倒置文本）；平移动作不检查位号位置。
        if (rotationChanged) {
          const compId = common.text(afterComp.PrimitiveId);
          const baseAttr = baselineDesignators.find((a) => common.text(a && a.ParentPrimitiveId) === compId && common.text(a && a.Key) === 'Designator');
          const afterAttr = afterDesignators.find((a) => common.text(a && a.ParentPrimitiveId) === compId && common.text(a && a.Key) === 'Designator');
          if (baseAttr && afterAttr) {
            const attrOk = Math.abs(Number(afterAttr.X) - Number(baseAttr.X)) <= 0.15
              && Math.abs(Number(afterAttr.Y) - Number(baseAttr.Y)) <= 0.15
              && degDiff(afterAttr.Rotation, baseAttr.Rotation) <= 0.5
              && (afterAttr.Mirror === true) === (baseAttr.Mirror === true);
            compared.push({ param: `designator.${id}.restored`, expected: { x: baseAttr.X, y: baseAttr.Y, rotation: baseAttr.Rotation, mirror: baseAttr.Mirror }, actual: { x: afterAttr.X, y: afterAttr.Y, rotation: afterAttr.Rotation, mirror: afterAttr.Mirror }, ok: attrOk });
            if (!attrOk) issues.push(`designator-orientation.${id}`);
          } else if (baseAttr && !afterAttr) {
            // 2027-01-02（第五轮 O7b）：基线存在位号而回读缺失必须失败；基线本身没有位号行时只记 warning，
            // 避免历史/无位号快照被误杀，同时 compared 保留可审计记录。
            compared.push({
              param: `designator.${id}.restored`,
              expected: { x: baseAttr.X, y: baseAttr.Y, rotation: baseAttr.Rotation, mirror: baseAttr.Mirror },
              actual: null,
              ok: false,
              missing: 'after'
            });
            issues.push(`designator-missing.${id}`);
          } else {
            compared.push({
              param: `designator.${id}.restored`,
              expected: 'baseline-designator-row',
              actual: afterAttr ? { x: afterAttr.X, y: afterAttr.Y, rotation: afterAttr.Rotation, mirror: afterAttr.Mirror } : null,
              ok: true,
              missing: 'baseline',
              skipped: true
            });
            warnings.push(`designator-baseline-missing.${id}`);
          }
        }
      }
    }
    return issues;
  };
  // 门禁失败但执行端已确定性恢复基线坐标+重布线且回滚后 DRC=0：按“已回滚的隔离动作”判回读通过，
  // 与 pcb.move_component 的 rolledBack 口径一致；报告/警告保留 gateDrc 证据。
  if (rolledBack && isolated && applyOk) {
    compared.push({ param: 'rollback.restoredClean', expected: true, actual: drcOk, ok: drcOk });
    const restoreIssues = [];
    if (moves.length && !afterComps.length) {
      restoreIssues.push('rollback-after-components-missing');
      compared.push({ param: 'rollback.componentPositions', expected: 'baseline', actual: restoreIssues.join(','), ok: false });
    } else if (moves.length && baselineComps.length && afterComps.length) {
      for (const move of moves) {
        const baseComp = findComp(baselineComps, move);
        const afterComp = findComp(afterComps, move);
        if (!baseComp || !afterComp) continue;
        const same = Math.abs(Number(afterComp.X) - Number(baseComp.X)) <= 0.2
          && Math.abs(Number(afterComp.Y) - Number(baseComp.Y)) <= 0.2
          && degDiff(afterComp.Rotation, baseComp.Rotation) <= 0.5;
        if (!same) restoreIssues.push(`rollback-component.${common.text(baseComp.Designator) || common.text(baseComp.PrimitiveId)}`);
        if (move.rotation !== undefined && move.rotation !== null && degDiff(move.rotation, baseComp.Rotation) > 0.5) {
          const baseId = common.text(baseComp.PrimitiveId);
          const baseAttr = baselineDesignators.find((a) => common.text(a && a.ParentPrimitiveId) === baseId && common.text(a && a.Key) === 'Designator');
          const afterAttr = afterDesignators.find((a) => common.text(a && a.ParentPrimitiveId) === baseId && common.text(a && a.Key) === 'Designator');
          if (baseAttr && afterAttr) {
            const attrSame = Math.abs(Number(afterAttr.X) - Number(baseAttr.X)) <= 0.15
              && Math.abs(Number(afterAttr.Y) - Number(baseAttr.Y)) <= 0.15
              && degDiff(afterAttr.Rotation, baseAttr.Rotation) <= 0.5
              && (afterAttr.Mirror === true) === (baseAttr.Mirror === true);
            if (!attrSame) restoreIssues.push(`rollback-designator.${common.text(baseComp.Designator) || baseId}`);
          } else if (baseAttr && !afterAttr) {
            restoreIssues.push(`rollback-designator-missing.${common.text(baseComp.Designator) || baseId}`);
          } else {
            warnings.push(`designator-baseline-missing.${common.text(baseComp.Designator) || baseId}`);
          }
        }
      }
      compared.push({ param: 'rollback.componentPositions', expected: 'baseline', actual: restoreIssues.length ? restoreIssues.join(',') : 'restored', ok: restoreIssues.length === 0 });
    }
    const restoredOk = drcOk && restoreIssues.length === 0;
    return {
      actionId: action.id || null,
      type: action.type || null,
      primitiveId: null,
      ok: restoredOk,
      rolledBack: true,
      isolatedFailure: true,
      mismatches: restoredOk ? [] : [...(drcOk ? [] : ['post-rollback-drc']), ...restoreIssues],
      compared,
      warnings,
      error: restoredOk ? null : '布局计划门禁失败并回滚后，新会话 DRC 非 0 或器件坐标/旋转未恢复基线'
    };
  }
  const positionIssues = verifyMovedPositions();
  const ok = applyOk && !rolledBack && drcOk && positionIssues.length === 0;
  const mismatches = ok ? [] : ['relayout-gate', ...positionIssues];
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: null,
    ok,
    rolledBack,
    isolatedFailure: rolledBack,
    mismatches,
    compared,
    warnings,
    error: ok ? null : (rolledBack
      ? '全局重布局未通过门禁，已回滚到布局前坐标'
      : `全局重布局回读或 DRC 门禁失败${positionIssues.length ? '（' + positionIssues.join(',') + '）' : ''}`)
  };
}

// 2026-12-30：pcb.add_copper_pour 强制新会话回读。
// 成功：按 apply 返回的 primitiveId 在 afterSnapshot.pcb.pours 定位，核对 Net/Layer/PourName，
// 并在 pcb.poured 中核对重建成品（缺失只加警告：定义已持久化，成品可能需客户端重建）。
// 门禁回滚隔离：该 ID 必须已从 pours 消失且新会话 DRC=0，按“已安全回滚”判通过。
function readbackPcbCopperPour(action, applyAction, afterSnapshot) {
  const params = action.params || {};
  const returnValue = applyAction && applyAction.returnValue || {};
  const primitiveId = common.text(returnValue.primitiveId) || null;
  const pours = afterSnapshot.pcb && Array.isArray(afterSnapshot.pcb.pours) ? afterSnapshot.pcb.pours : [];
  const poured = afterSnapshot.pcb && Array.isArray(afterSnapshot.pcb.poured) ? afterSnapshot.pcb.poured : [];
  const rolledBack = Boolean(applyAction && applyAction.rolledBack === true);
  const isolated = Boolean(applyAction && applyAction.isolatedFailure === true);
  const applyOk = Boolean(applyAction && applyAction.readbackValid === true && !applyAction.error);
  const warnings = Array.isArray(applyAction && applyAction.warnings) ? applyAction.warnings.slice() : [];
  const drcRaw = afterSnapshot.pcb && afterSnapshot.pcb.drc;
  const drc = drcRaw && drcRaw.value && typeof drcRaw.value === 'object' ? drcRaw.value : drcRaw;
  const drcTotal = drc && Number.isFinite(drc.totalCount) ? drc.totalCount : null;
  const compared = [
    { param: 'apply.readbackValid', expected: true, actual: applyOk, ok: applyOk },
    { param: 'pour.primitiveId', expected: primitiveId, actual: primitiveId, ok: Boolean(primitiveId) }
  ];

  if (rolledBack && isolated) {
    const stillExists = primitiveId
      && pours.some((item) => common.text(item && item.PrimitiveId) === primitiveId);
    const drcOk = drcTotal === null || drcTotal === 0;
    compared.push({ param: 'pour.deleted', expected: true, actual: !stillExists, ok: !stillExists });
    compared.push({ param: 'after.drc.totalCount', expected: 0, actual: drcTotal, ok: drcOk });
    return {
      actionId: action.id || null,
      type: action.type || null,
      primitiveId,
      ok: !stillExists && drcOk,
      rolledBack: true,
      isolatedFailure: true,
      mismatches: stillExists ? ['pour-still-exists-after-rollback'] : (drcOk ? [] : ['post-rollback-drc']),
      compared,
      warnings,
      error: stillExists
        ? '铺铜门禁失败回滚后，新会话仍能读回该铺铜定义'
        : (drcOk ? null : '铺铜门禁失败并删除后，新会话 DRC 仍非 0')
    };
  }

  const item = primitiveId
    ? pours.find((row) => common.text(row && row.PrimitiveId) === primitiveId)
    : null;
  if (!item) {
    return {
      actionId: action.id || null,
      type: action.type || null,
      primitiveId,
      ok: false,
      mismatches: ['pour-missing-in-fresh-session'],
      compared,
      warnings,
      error: '强制新会话快照未读回新建铺铜定义: ' + String(primitiveId)
    };
  }
  const fieldChecks = [
    ['Net', common.text(item.Net), common.text(params.net)],
    ['Layer', Number(item.Layer), Number(params.layer)],
    ['PourName', common.text(item.PourName), common.text(params.pourName)]
  ];
  const mismatches = [];
  for (const [key, actual, expected] of fieldChecks) {
    const ok = actual === expected;
    compared.push({ param: 'pour.' + key, expected, actual, ok });
    if (!ok) mismatches.push(key);
  }
  const pouredMatch = poured.some((row) => {
    const pourId = common.text(row && (row.PourPrimitiveId || row.pourPrimitiveId));
    const rowId = common.text(row && row.PrimitiveId);
    return (primitiveId && pourId === primitiveId) || (primitiveId && rowId === primitiveId);
  });
  const rebuildExpected = params.rebuild !== false;
  compared.push({ param: 'poured.rebuilt', expected: rebuildExpected, actual: pouredMatch, ok: !rebuildExpected || pouredMatch });
  if (rebuildExpected && !pouredMatch) {
    warnings.push('新会话未读回铺铜成品（pcb.poured）：铺铜定义已持久化，成品铜皮可能需要在 EDA 客户端执行“重建覆铜”。');
  }
  const ok = applyOk && mismatches.length === 0;
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId,
    ok,
    rolledBack: false,
    isolatedFailure: false,
    mismatches,
    compared,
    warnings,
    error: ok ? null : '铺铜新会话回读不匹配: ' + mismatches.join(',')
  };
}

// 2027-01-01：pcb.modify_board_outline 强制新会话回读。
// 成功：afterSnapshot 的 Layer11 板框轮廓/boardBounds 等于新轮廓，既有铺铜按新轮廓重建（数量/net/layer/pourName/多边形源一致），DRC 达标。
// 隔离回滚：板框轮廓/边界回到基线、铺铜数量与旧轮廓恢复、DRC=0。
function readbackPcbBoardOutline(action, applyAction, baselineSnapshot, afterSnapshot) {
  const params = action.params || {};
  const returnValue = applyAction && applyAction.returnValue || {};
  const rolledBack = Boolean(applyAction && applyAction.rolledBack === true);
  const isolated = Boolean(applyAction && applyAction.isolatedFailure === true);
  const applyOk = Boolean(applyAction && applyAction.readbackValid === true && !applyAction.error);
  const warnings = Array.isArray(applyAction && applyAction.warnings) ? applyAction.warnings.slice() : [];
  if (applyAction && applyAction.error) warnings.push(applyAction.error);
  const afterPcb = afterSnapshot && afterSnapshot.pcb || {};
  const drcRaw = afterPcb.drc;
  const drc = drcRaw && drcRaw.value && typeof drcRaw.value === 'object' ? drcRaw.value : drcRaw;
  const drcTotal = drc && Number.isFinite(drc.totalCount) ? drc.totalCount : null;
  const drcFailed = Boolean(drc && common.text(drc.state) === 'failed');
  const maxViolations = Number.isFinite(params.maxDrcViolations) ? params.maxDrcViolations : 0;
  const drcOk = drcTotal !== null && !drcFailed && drcTotal <= maxViolations;
  const afterBounds = afterPcb.boardBounds || null;
  const outlinePolylines = (afterPcb.polylines || []).filter((item) => Number(item && item.Layer) === 11);
  const afterOutlineSource = outlinePolylines.length
    ? planLib.extractPourPolygonSource({
      Polygon: outlinePolylines[0].Polygon || outlinePolylines[0].polygon,
      polygon: outlinePolylines[0].polygon
    })
    : null;
  const poursAfter = Array.isArray(afterPcb.pours) ? afterPcb.pours : [];
  const pourSourceOf = (row) => planLib.extractPourPolygonSource(row);
  const polygonEquivalent = (left, right) => planLib.outlineGeometryEquivalent(left, right, 0.1);
  const boundsNear = (left, right, tolerance) => Boolean(left && right)
    && ['minX', 'minY', 'maxX', 'maxY'].every((key) => Math.abs(Number(left[key]) - Number(right[key])) <= tolerance);
  const plannedPours = Array.isArray(params.pours) ? params.pours : [];
  const compared = [
    { param: 'apply.readbackValid', expected: true, actual: Boolean(applyAction && applyAction.readbackValid), ok: applyOk }
  ];

  if (rolledBack && isolated) {
    const boundsOk = boundsNear(afterBounds, params.baselineBounds, 0.6);
    const sourceOk = Boolean(afterOutlineSource) && polygonEquivalent(afterOutlineSource, params.baselinePolygonSource);
    const pourShapeOk = poursAfter.length === plannedPours.length && plannedPours.every((planned) => poursAfter.some((row) => (
      common.text(row && row.Net) === common.text(planned.net)
      && Number(row && row.Layer) === Number(planned.layer)
      && common.text(row && row.PourName) === common.text(planned.pourName)
      && polygonEquivalent(pourSourceOf(row), params.baselinePolygonSource)
    )));
    compared.push({ param: 'rollback.boardBounds', expected: params.baselineBounds || null, actual: afterBounds, ok: boundsOk });
    compared.push({ param: 'rollback.outlineSource', expected: params.baselinePolygonSource || null, actual: afterOutlineSource, ok: sourceOk });
    compared.push({ param: 'rollback.poursRestored', expected: plannedPours.length, actual: poursAfter.length, ok: pourShapeOk });
    compared.push({ param: 'after.drc.totalCount', expected: 0, actual: drcTotal, ok: drcOk });
    const ok = boundsOk && sourceOk && pourShapeOk && drcOk;
    return {
      actionId: action.id || null,
      type: action.type || null,
      primitiveId: returnValue.restoredOutlineId || params.outlinePrimitiveId || null,
      ok,
      rolledBack: true,
      isolatedFailure: true,
      mismatches: ok ? [] : [
        ...(boundsOk ? [] : ['rollback-bounds']),
        ...(sourceOk ? [] : ['rollback-outline-source']),
        ...(pourShapeOk ? [] : ['rollback-pours']),
        ...(drcOk ? [] : ['post-rollback-drc'])
      ],
      compared,
      warnings,
      error: ok ? null : '板框适配门禁失败并回滚后，新会话读回的板框/铺铜/DRC 与基线不一致'
    };
  }

  const boundsOk = boundsNear(afterBounds, params.newBounds, 0.6);
  const sourceOk = Boolean(afterOutlineSource) && polygonEquivalent(afterOutlineSource, params.newPolygonSource);
  const returnedPours = Array.isArray(returnValue.pours) ? returnValue.pours : [];
  const poursMatch = (plannedPours.length === 0 || returnedPours.length === plannedPours.length)
    && poursAfter.length === plannedPours.length
    && plannedPours.every((planned, index) => {
      const expected = returnedPours[index] || {};
      const row = poursAfter.find((item) => common.text(item && item.PrimitiveId) === common.text(expected.primitiveId))
        || poursAfter.find((item) => common.text(item && item.Net) === common.text(planned.net)
          && Number(item && item.Layer) === Number(planned.layer)
          && common.text(item && item.PourName) === common.text(planned.pourName));
      if (!row) return false;
      if (common.text(row.Net) !== common.text(planned.net)) return false;
      if (Number(row.Layer) !== Number(planned.layer)) return false;
      if (common.text(row.PourName) !== common.text(planned.pourName)) return false;
      return polygonEquivalent(pourSourceOf(row), params.newPolygonSource);
    });
  const poured = Array.isArray(afterPcb.poured) ? afterPcb.poured : [];
  const pouredMissing = plannedPours.filter((planned, index) => {
    const expected = returnedPours[index] || {};
    const id = common.text(expected.primitiveId);
    return !poured.some((row) => (
      (id && common.text(row && (row.PourPrimitiveId || row.pourPrimitiveId)) === id)
      || (id && common.text(row && row.PrimitiveId) === id)
    ));
  }).length;
  if (pouredMissing > 0) {
    warnings.push('新会话未读回 ' + pouredMissing + ' 个重建铺铜的成品铜皮（pcb.poured）：铺铜定义已持久化，成品可能需要在 EDA 客户端执行“重建覆铜”。');
  }
  compared.push({ param: 'boardBounds', expected: params.newBounds || null, actual: afterBounds, ok: boundsOk });
  compared.push({ param: 'outline.source', expected: params.newPolygonSource || null, actual: afterOutlineSource, ok: sourceOk });
  compared.push({ param: 'pours.rebuilt', expected: plannedPours.length, actual: poursAfter.length, ok: poursMatch });
  compared.push({ param: 'after.drc.totalCount', expected: `<=${maxViolations}`, actual: drcTotal, ok: drcOk });
  const ok = applyOk && boundsOk && sourceOk && poursMatch && drcOk;
  const mismatches = [];
  if (!boundsOk) mismatches.push('boardBounds');
  if (!sourceOk) mismatches.push('outlineSource');
  if (!poursMatch) mismatches.push('pours');
  if (!drcOk) mismatches.push('drc');
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: common.text(returnValue.outlinePrimitiveId) || null,
    ok,
    rolledBack: false,
    isolatedFailure: false,
    mismatches,
    compared,
    warnings,
    error: ok ? null : '板框适配新会话回读不匹配: ' + mismatches.join(',')
  };
}

// 2027-01-01：pcb.add_thermal_vias 强制新会话回读。
// 成功：afterSnapshot.pcb.vias 中相对基线新增的过孔完整覆盖计划坐标（Net/孔径/外径一致），DRC 达标；
// 隔离回滚：apply 返回的 createdIds 已全部消失、计划坐标处无新增过孔且 DRC 回到基线。
function readbackPcbThermalVias(action, applyAction, baselineSnapshot, afterSnapshot) {
  const params = action.params || {};
  const returnValue = applyAction && applyAction.returnValue || {};
  const rolledBack = Boolean(applyAction && applyAction.rolledBack === true);
  const isolated = Boolean(applyAction && applyAction.isolatedFailure === true);
  const applyOk = Boolean(applyAction && applyAction.readbackValid === true && !applyAction.error);
  const warnings = Array.isArray(applyAction && applyAction.warnings) ? applyAction.warnings.slice() : [];
  if (applyAction && applyAction.error) warnings.push(applyAction.error);
  const afterPcb = afterSnapshot && afterSnapshot.pcb || {};
  const afterVias = Array.isArray(afterPcb.vias) ? afterPcb.vias : [];
  const baselineVias = baselineSnapshot && baselineSnapshot.pcb && Array.isArray(baselineSnapshot.pcb.vias)
    ? baselineSnapshot.pcb.vias : [];
  const baselineIds = new Set(baselineVias.map((item) => common.text(item && item.PrimitiveId)).filter(Boolean));
  const plannedVias = Array.isArray(params.vias) ? params.vias : [];
  const createdIds = Array.isArray(returnValue.createdIds) ? returnValue.createdIds : [];
  const drcRaw = afterPcb.drc;
  const drc = drcRaw && drcRaw.value && typeof drcRaw.value === 'object' ? drcRaw.value : drcRaw;
  const drcTotal = drc && Number.isFinite(drc.totalCount) ? drc.totalCount : null;
  const drcFailed = Boolean(drc && common.text(drc.state) === 'failed');
  const baselineDrcRaw = baselineSnapshot && baselineSnapshot.pcb && baselineSnapshot.pcb.drc;
  const baselineDrc = baselineDrcRaw && baselineDrcRaw.value && typeof baselineDrcRaw.value === 'object' ? baselineDrcRaw.value : baselineDrcRaw;
  const baselineTotal = baselineDrc && Number.isFinite(baselineDrc.totalCount) ? baselineDrc.totalCount : 0;
  const maxViolations = Number.isFinite(params.maxDrcViolations) ? params.maxDrcViolations : 0;
  const near = (a, b, tolerance) => Math.abs(Number(a) - Number(b)) <= (tolerance === undefined ? 0.5 : tolerance);
  const matchesPlanned = (via, planned) => common.text(via && via.Net) === common.text(params.net)
    && near(via.X, planned.x)
    && near(via.Y, planned.y)
    && near(via.Diameter, planned.diameter, 0.1)
    && near(via.HoleDiameter, planned.holeDiameter, 0.1);
  const newVias = afterVias.filter((via) => !baselineIds.has(common.text(via && via.PrimitiveId)));
  const compared = [
    { param: 'apply.readbackValid', expected: true, actual: Boolean(applyAction && applyAction.readbackValid), ok: applyOk }
  ];

  if (rolledBack && isolated) {
    const leftover = createdIds.filter((id) => afterVias.some((via) => common.text(via && via.PrimitiveId) === common.text(id)));
    const extraAtPlanned = newVias.filter((via) => plannedVias.some((planned) => matchesPlanned(via, planned)));
    const drcOk = drcTotal !== null && !drcFailed && drcTotal <= Math.max(baselineTotal, maxViolations) && drcTotal === baselineTotal;
    compared.push({ param: 'rollback.createdViasDeleted', expected: true, actual: leftover.length === 0 && extraAtPlanned.length === 0, ok: leftover.length === 0 && extraAtPlanned.length === 0 });
    compared.push({ param: 'after.drc.totalCount', expected: baselineTotal, actual: drcTotal, ok: drcOk });
    const ok = leftover.length === 0 && extraAtPlanned.length === 0 && drcOk;
    return {
      actionId: action.id || null,
      type: action.type || null,
      primitiveId: common.text(params.padPrimitiveId) || null,
      ok,
      rolledBack: true,
      isolatedFailure: true,
      mismatches: ok ? [] : [
        ...(leftover.length || extraAtPlanned.length ? ['via-still-exists-after-rollback'] : []),
        ...(drcOk ? [] : ['post-rollback-drc'])
      ],
      compared,
      warnings,
      error: ok ? null : '散热过孔门禁失败回滚后，新会话仍读回新增过孔或 DRC 未回到基线'
    };
  }

  const matched = plannedVias.map((planned) => newVias.find((via) => matchesPlanned(via, planned)) || null);
  const allMatched = matched.length === plannedVias.length && matched.every(Boolean);
  matched.forEach((via, index) => {
    compared.push({
      param: `via[${index}]`,
      expected: { x: plannedVias[index].x, y: plannedVias[index].y, net: params.net, diameter: plannedVias[index].diameter },
      actual: via ? { x: via.X, y: via.Y, net: via.Net, diameter: via.Diameter } : null,
      ok: Boolean(via)
    });
  });
  const drcOk = drcTotal !== null && !drcFailed && drcTotal <= maxViolations && drcTotal <= baselineTotal;
  compared.push({ param: 'after.drc.totalCount', expected: `<=${maxViolations}`, actual: drcTotal, ok: drcOk });
  const ok = applyOk && allMatched && drcOk;
  const mismatches = [];
  if (!allMatched) mismatches.push('thermal-vias-missing-in-fresh-session');
  if (!drcOk) mismatches.push('drc');
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: common.text(params.padPrimitiveId) || null,
    ok,
    rolledBack: false,
    isolatedFailure: false,
    mismatches,
    compared,
    warnings,
    error: ok ? null : '散热过孔新会话回读不匹配: ' + mismatches.join(',')
  };
}

// 2027-01-01：pcb.beautify_routing 强制新会话回读。
// 成功：被删旧线 ID 全部消失，新建 45°/90° 折线几何在 afterSnapshot.pcb.lines 中被完整覆盖
// （EDA 会在端点/交点自动分割直线，因此按几何采样覆盖而非段数/ID 精确匹配），且新会话 DRC=0。
// 门禁回滚隔离：旧线几何已按基线恢复且新会话 DRC=0，按“已安全回滚”判通过。
function readbackPcbBeautifyRouting(action, applyAction, baselineSnapshot, afterSnapshot) {
  const params = action.params || {};
  const rolledBack = Boolean(applyAction && applyAction.rolledBack === true);
  const isolated = Boolean(applyAction && applyAction.isolatedFailure === true);
  const applyOk = Boolean(applyAction && applyAction.readbackValid === true && !applyAction.error);
  const warnings = Array.isArray(applyAction && applyAction.warnings) ? applyAction.warnings.slice() : [];
  if (applyAction && applyAction.error) warnings.push(applyAction.error);
  const afterPcb = afterSnapshot && afterSnapshot.pcb || {};
  const afterLines = Array.isArray(afterPcb.lines) ? afterPcb.lines : [];
  const baselineLines = baselineSnapshot && baselineSnapshot.pcb && Array.isArray(baselineSnapshot.pcb.lines)
    ? baselineSnapshot.pcb.lines : [];
  const unwrapDrc = (raw) => (raw && raw.value && typeof raw.value === 'object' ? raw.value : raw);
  const drc = unwrapDrc(afterPcb.drc);
  const baselineDrc = unwrapDrc(baselineSnapshot && baselineSnapshot.pcb && baselineSnapshot.pcb.drc);
  const drcTotal = drc && Number.isFinite(drc.totalCount) ? drc.totalCount : null;
  const baseTotal = baselineDrc && Number.isFinite(baselineDrc.totalCount) ? baselineDrc.totalCount : null;
  const drcSignatureList = (obj) => (obj && Array.isArray(obj.violations) ? obj.violations : []).map((v) => {
    const pos = v && v.position && Number.isFinite(Number(v.position.x)) && Number.isFinite(Number(v.position.y))
      ? `${Math.round(Number(v.position.x) * 10) / 10},${Math.round(Number(v.position.y) * 10) / 10}` : '';
    return [common.text(v && (v.ruleName || v.name)), common.text(v && v.errorType), common.text(v && v.obj1Type), common.text(v && v.obj2Type), pos].join('|');
  });
  const drcNewViolations = (base, cur) => {
    const baseDetailed = base && Array.isArray(base.violations);
    const curDetailed = cur && Array.isArray(cur.violations);
    const curTotalValue = cur && Number.isFinite(cur.totalCount) ? cur.totalCount : null;
    const baseTotalValue = base && Number.isFinite(base.totalCount) ? base.totalCount : null;
    if (!baseDetailed || !curDetailed) {
      if (curTotalValue === null) return ['drc-unavailable'];
      if (base && baseTotalValue !== null) return curTotalValue > baseTotalValue ? [`drc-total:${baseTotalValue}->${curTotalValue}`] : [];
      return curTotalValue > 0 ? [`drc-total:0->${curTotalValue}`] : [];
    }
    const counts = new Map();
    for (const sig of drcSignatureList(base)) counts.set(sig, (counts.get(sig) || 0) + 1);
    const added = [];
    for (const sig of drcSignatureList(cur)) {
      const left = counts.get(sig) || 0;
      if (left > 0) counts.set(sig, left - 1);
      else added.push(sig);
    }
    return added;
  };
  const newViolations = drcNewViolations(baselineDrc, drc);
  const drcOk = Boolean(drc) && newViolations.length === 0
    && (baselineDrc ? (drcTotal === null || baseTotal === null || drcTotal <= baseTotal) : drcTotal === 0);
  const compared = [
    { param: 'apply.readbackValid', expected: true, actual: applyOk, ok: applyOk }
  ];
  if (drcTotal !== null) {
    compared.push({ param: 'after.drc.totalCount', expected: baseTotal === null ? 0 : `<=${baseTotal}（基线）`, actual: drcTotal, ok: drcOk });
    compared.push({ param: 'after.drc.newViolations', expected: 0, actual: newViolations.length, ok: newViolations.length === 0 });
  }
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const lineCoversSegment = (pool, net, layer, seg, tol) => {
    const sx1 = num(seg.startX !== undefined ? seg.startX : seg.x1);
    const sy1 = num(seg.startY !== undefined ? seg.startY : seg.y1);
    const sx2 = num(seg.endX !== undefined ? seg.endX : seg.x2);
    const sy2 = num(seg.endY !== undefined ? seg.endY : seg.y2);
    if ([sx1, sy1, sx2, sy2].includes(null)) return false;
    const len = Math.hypot(sx2 - sx1, sy2 - sy1);
    if (len < 0.05) return false;
    const ux = (sx2 - sx1) / len;
    const uy = (sy2 - sy1) / len;
    const candidates = pool.filter((row) => common.text(row.Net) === common.text(net) && num(row.Layer) === num(layer));
    if (!candidates.length) return false;
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const px = sx1 + (sx2 - sx1) * t;
      const py = sy1 + (sy2 - sy1) * t;
      let covered = false;
      for (const row of candidates) {
        const ax = num(row.StartX);
        const ay = num(row.StartY);
        const bx = num(row.EndX);
        const by = num(row.EndY);
        if ([ax, ay, bx, by].includes(null)) continue;
        const segLen = Math.hypot(bx - ax, by - ay);
        if (segLen < 1e-6) continue;
        const vx = (bx - ax) / segLen;
        const vy = (by - ay) / segLen;
        const parallel = Math.abs(ux * vy - uy * vx) <= 0.02;
        if (!parallel) continue;
        const d = common.pointSegmentDistance
          ? common.pointSegmentDistance(px, py, ax, ay, bx, by)
          : (() => {
            const dx = bx - ax;
            const dy = by - ay;
            const l2 = dx * dx + dy * dy;
            let u = l2 > 1e-12 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
            u = Math.max(0, Math.min(1, u));
            return Math.hypot(px - (ax + u * dx), py - (ay + u * dy));
          })();
        if (d <= (tol || 0.35)) { covered = true; break; }
      }
      if (!covered) return false;
    }
    return true;
  };
  const removedIds = Array.isArray(params.removeLineIds) ? params.removeLineIds.map(common.text) : [];
  if (rolledBack && isolated) {
    const missingRestored = [];
    for (const id of removedIds) {
      const old = baselineLines.find((row) => common.text(row.PrimitiveId) === id);
      if (!old) continue;
      if (!lineCoversSegment(afterLines, old.Net, old.Layer, {
        startX: old.StartX, startY: old.StartY, endX: old.EndX, endY: old.EndY
      }, 0.35)) missingRestored.push(id);
    }
    compared.push({ param: 'rollback.oldLinesRestored', expected: true, actual: missingRestored.length === 0, ok: missingRestored.length === 0 });
    const ok = missingRestored.length === 0 && drcOk;
    return {
      actionId: action.id || null,
      type: action.type || null,
      primitiveId: null,
      ok,
      rolledBack: true,
      isolatedFailure: true,
      mismatches: ok ? [] : ['rollback-geometry-or-drc'],
      compared,
      warnings,
      error: ok ? null : '走线精简门禁失败回滚后，新会话未能完整恢复旧走线或 DRC 非 0'
    };
  }
  const mismatches = [];
  for (const id of removedIds) {
    if (afterLines.some((row) => common.text(row.PrimitiveId) === id)) mismatches.push('removed-line-still-exists:' + id);
  }
  compared.push({ param: 'removedLinesAbsent', expected: true, actual: mismatches.length === 0, ok: mismatches.length === 0 });
  const createLines = Array.isArray(params.createLines) ? params.createLines : [];
  const uncovered = [];
  for (const seg of createLines) {
    if (!lineCoversSegment(afterLines, params.net, params.layer, seg, 0.35)) uncovered.push(seg);
  }
  compared.push({ param: 'newPolylineCovered', expected: true, actual: uncovered.length === 0, ok: uncovered.length === 0 });
  if (uncovered.length) mismatches.push('new-polyline-not-found');
  if (!drcOk) mismatches.push('after-drc-nonzero');
  const ok = applyOk && mismatches.length === 0;
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: (Array.isArray(applyAction && applyAction.returnValue && applyAction.returnValue.createdIds)
      && applyAction.returnValue.createdIds[0]) || null,
    ok,
    rolledBack: false,
    isolatedFailure: false,
    mismatches,
    compared,
    warnings,
    error: ok ? null : '走线精简新会话回读不匹配: ' + mismatches.join(',')
  };
}

function readbackSchematicText(action, applyAction, baselineSnapshot, afterSnapshot) {
  const params = action.params || {};
  const idInfo = primitiveIdsFromActionResult(applyAction);
  const mismatches = applyStatusMismatches(applyAction);
  const compared = [];
  if (!idInfo.consistent) mismatches.push('primitiveIdConsistency');
  if (!idInfo.primitiveId) mismatches.push('primitiveId');

  const baselinePage = findSchematicPage(baselineSnapshot, params);
  const afterPage = findSchematicPage(afterSnapshot, params);
  const baselineIds = primitiveIdSet(schematicTexts(baselineSnapshot, baselinePage, params));
  if (idInfo.primitiveId && baselineIds.has(idInfo.primitiveId)) {
    mismatches.push('primitiveIdInBaseline');
  }
  if (!afterPage) mismatches.push('page');

  const afterTexts = schematicTexts(afterSnapshot, afterPage, params);
  const afterText = findById(afterTexts, idInfo.primitiveId);
  if (!afterText) mismatches.push('snapshotText');
  if (afterText) {
    const expected = {
      Content: params.text,
      X: params.x,
      Y: params.y,
      Rotation: params.rotation
    };
    const mapping = [
      ['Content', 'Content'],
      ['X', 'X'],
      ['Y', 'Y'],
      ['Rotation', 'Rotation']
    ];
    const actual = {
      Content: afterText.Content,
      X: afterText.X,
      Y: afterText.Y,
      Rotation: afterText.Rotation
    };
    for (const [key] of mapping) {
      const ok = sameValue(expected[key], actual[key], READBACK_TOLERANCE);
      compared.push({
        param: key === 'Content' ? 'text' : key.toLowerCase(),
        state: key,
        expected: expected[key],
        actual: actual[key],
        ok
      });
      if (!ok) mismatches.push(key);
    }
  }

  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: idInfo.primitiveId,
    ok: mismatches.length === 0,
    mismatches: [...new Set(mismatches)],
    compared,
    observedPrimitiveIds: idInfo.observed,
    error: null
  };
}

function readbackSchematicAttribute(action, applyAction, afterSnapshot) {
  const params = action.params || {};
  const primitiveId = common.text(params.primitiveId) || null;
  const mismatches = applyStatusMismatches(applyAction);
  const compared = [];
  const afterPage = findSchematicPage(afterSnapshot, params);
  if (!afterPage) mismatches.push('page');

  const component = afterPage
    ? findById(schematicComponents(afterPage), primitiveId)
    : null;
  if (!component) mismatches.push('component');

  if (hasOwn(params, 'value')) {
    const otherProperty = component && component.OtherProperty;
    if (!otherProperty || typeof otherProperty !== 'object' || !hasOwn(otherProperty, params.key)) {
      mismatches.push(`OtherProperty.${params.key}`);
    } else {
      const actual = otherProperty[params.key];
      const ok = sameValue(params.value, actual, READBACK_TOLERANCE);
      compared.push({
        param: 'value',
        state: `OtherProperty.${params.key}`,
        expected: params.value,
        actual,
        ok
      });
      if (!ok) mismatches.push('OtherProperty.' + params.key);
    }

    const applyProperties = applyAction
      && applyAction.after
      && applyAction.after.source
      && applyAction.after.source.properties;
    if (applyProperties && typeof applyProperties === 'object' && hasOwn(applyProperties, params.key)) {
      const actual = applyProperties[params.key];
      const ok = sameValue(params.value, actual, READBACK_TOLERANCE);
      compared.push({
        param: 'value',
        state: `applyAfter.source.properties.${params.key}`,
        expected: params.value,
        actual,
        ok
      });
      if (!ok) mismatches.push('applyAfter.properties.' + params.key);
    }
  }

  const attrMapping = [
    ['valueVisible', 'ValueVisible'],
    ['keyVisible', 'KeyVisible'],
    ['x', 'X'],
    ['y', 'Y'],
    ['rotation', 'Rotation']
  ];
  const requestedAttributes = attrMapping.filter(([paramKey]) => hasOwn(params, paramKey));
  if (requestedAttributes.length) {
    const attribute = afterPage
      ? ((afterPage.attributes || []).find((item) => (
        common.text(item.ParentPrimitiveId) === common.text(primitiveId)
        && common.text(item.Key) === common.text(params.key)
      )) || null)
      : null;
    if (!attribute) {
      mismatches.push('attribute');
    } else {
      const result = compareMappedFields(params, attribute, attrMapping);
      mismatches.push(...result.mismatches);
      compared.push(...result.compared);
    }
  }

  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId,
    ok: mismatches.length === 0,
    mismatches: [...new Set(mismatches)],
    compared,
    error: null
  };
}

function snapshotProjectId(snapshot) {
  return common.text(
    snapshot && snapshot.meta && snapshot.meta.project && snapshot.meta.project.projectId
  );
}

function pcbAttributeRows(pcb) {
  const source = pcb || {};
  if (Array.isArray(source.attributes) && source.attributes.length) return source.attributes;
  return Array.isArray(source.designators) ? source.designators : [];
}

// pcb.modify_attribute：在通用字段回读之外，额外校验
// 1) apply-plan 回读契约（identityVerified/getReadbackValid/getReadback）；
// 2) 目标图元匹配 params.primitiveId；
// 3) PrimitiveId 与 ParentPrimitiveId 相对基线保持不变。
function readbackPcbAttribute(action, applyAction, baselineSnapshot, afterSnapshot) {
  const params = action.params || {};
  const primitiveId = common.text(params.primitiveId) || null;
  const baselineAttributes = pcbAttributeRows(baselineSnapshot && baselineSnapshot.pcb);
  const afterAttributes = pcbAttributeRows(afterSnapshot && afterSnapshot.pcb);
  const base = readbackModifyAction(action, applyAction, afterAttributes, PCB_ATTRIBUTE_FIELDS);
  const mismatches = [...base.mismatches];
  const compared = [...base.compared];

  if (!primitiveId) mismatches.push('primitiveId');

  if (!applyAction || applyAction.identityVerified !== true) {
    mismatches.push('apply.identityVerified');
  }
  if (!applyGetReadbackValid(applyAction)) {
    mismatches.push('apply.getReadbackValid');
  }

  // 优先使用 apply-plan 独立 getReadback 状态；缺失时回退到 applyAction.after。
  const applyGetReadback = applyAction && applyAction.getReadback;
  const applyState = applyGetReadback && typeof applyGetReadback === 'object'
    ? applyGetReadback
    : (applyAction && applyAction.after && typeof applyAction.after === 'object'
      ? applyAction.after
      : null);
  if (applyState) {
    if (common.text(applyState.PrimitiveId) !== common.text(primitiveId)) {
      mismatches.push('apply.PrimitiveId');
    }
    const applyResult = compareMappedFields(params, applyState, PCB_ATTRIBUTE_FIELDS);
    mismatches.push(...applyResult.mismatches.map((key) => 'apply.' + key));
    if (applyGetReadback && typeof applyGetReadback === 'object') {
      compared.push(...applyResult.compared.map((entry) => Object.assign({}, entry, {
        source: 'apply.getReadback'
      })));
    }
  }

  // 身份字段：基线（修改前快照）与修改后快照必须一致，且 PrimitiveId 必须等于 params.primitiveId。
  const baselineItem = findById(baselineAttributes, primitiveId);
  const afterItem = findById(afterAttributes, primitiveId);
  if (!baselineItem) mismatches.push('baselinePrimitive');
  if (afterItem && common.text(afterItem.PrimitiveId) !== common.text(params.primitiveId)) {
    mismatches.push('afterPrimitiveId');
  }
  if (baselineItem && afterItem) {
    for (const key of PCB_ATTRIBUTE_IDENTITY_FIELDS) {
      if (canonicalJson(baselineItem[key]) !== canonicalJson(afterItem[key])) {
        mismatches.push('identityChanged.' + key);
      }
    }
  }

  // apply-plan 若提供 identityBefore/identityAfter，则两者之间及与基线/快照必须一致。
  const identityBefore = applyAction && applyAction.identityBefore;
  const identityAfter = applyAction && applyAction.identityAfter;
  if (identityBefore !== undefined || identityAfter !== undefined) {
    if (!identityBefore || !identityAfter) {
      mismatches.push('apply.identity');
    } else if (typeof identityBefore !== 'object' || typeof identityAfter !== 'object') {
      if (canonicalJson(identityBefore) !== canonicalJson(identityAfter)) {
        mismatches.push('apply.identityChanged');
      }
    } else {
      for (const key of PCB_ATTRIBUTE_IDENTITY_FIELDS) {
        if (!hasOwn(identityBefore, key) && !hasOwn(identityAfter, key)) continue;
        if (canonicalJson(identityBefore[key]) !== canonicalJson(identityAfter[key])) {
          mismatches.push('apply.identityChanged.' + key);
        }
        if (baselineItem && canonicalJson(identityBefore[key]) !== canonicalJson(baselineItem[key])) {
          mismatches.push('apply.identityBefore.' + key);
        }
        if (afterItem && canonicalJson(identityAfter[key]) !== canonicalJson(afterItem[key])) {
          mismatches.push('apply.identityAfter.' + key);
        }
      }
    }
  }

  const unique = [...new Set(mismatches)];
  return {
    actionId: base.actionId,
    type: base.type,
    primitiveId,
    ok: unique.length === 0,
    mismatches: unique,
    compared,
    error: unique.length ? 'PCB 属性修改回读失败: ' + unique.join(', ') : null
  };
}

// sch.add_rectangle：校验 projectId 与页面上下文、8 个参数字段、rotation===0、
// 基线到修改后快照的矩形 ID 增量恰好为 1 个且与 apply-plan 返回的新 ID 一致。
function readbackSchematicRectangle(action, applyAction, baselineSnapshot, afterSnapshot, expectedRemovedIds) {
  const params = action.params || {};
  const mismatches = [];

  const afterProjectId = snapshotProjectId(afterSnapshot);
  const baselineProjectId = snapshotProjectId(baselineSnapshot);
  const paramProjectId = common.text(params.projectId);
  if (
    !paramProjectId
    || !afterProjectId
    || paramProjectId !== afterProjectId
    || paramProjectId !== baselineProjectId
  ) {
    mismatches.push('projectId');
  }

  const allowedParams = new Set(SCHEMATIC_RECTANGLE_PARAM_FIELDS);
  if (Object.keys(params).some((key) => !allowedParams.has(key))) {
    mismatches.push('paramFields');
  }
  for (const key of ['x', 'y', 'width', 'height', 'rotation']) {
    if (!hasOwn(params, key)) mismatches.push('param.' + key);
  }
  if (params.rotation !== 0) mismatches.push('rotation');

  const baselinePage = findSchematicPage(baselineSnapshot, params);
  const afterPage = findSchematicPage(afterSnapshot, params);
  if (!baselinePage) mismatches.push('baselinePage');
  if (!afterPage) mismatches.push('afterPage');

  let base = null;
  if (baselinePage && afterPage) {
    base = readbackCreateAction(action, applyAction, baselineSnapshot, afterSnapshot, {
      baselineItems: baselinePage.rectangles || [],
      afterItems: afterPage.rectangles || [],
      fields: SCHEMATIC_RECTANGLE_FIELDS,
      missingField: 'snapshotRectangle',
      requireIdDelta: true,
      expectedRemovedIds: expectedRemovedIds instanceof Set ? expectedRemovedIds : new Set(),
      errorPrefix: '原理图矩形回读失败: '
    });
    mismatches.push(...base.mismatches);
  }

  const unique = [...new Set(mismatches)];
  if (base) {
    return Object.assign({}, base, {
      ok: unique.length === 0,
      mismatches: unique,
      error: unique.length ? '原理图矩形回读失败: ' + unique.join(', ') : null
    });
  }
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: primitiveIdsFromActionResult(applyAction).primitiveId,
    ok: false,
    mismatches: unique,
    compared: [],
    error: '原理图矩形回读失败: ' + unique.join(', ')
  };
}

function readbackSchematicRemoveRectangle(action, applyAction, baselineSnapshot, afterSnapshot, expectedRemovedIds) {
  const plannedRemovals = expectedRemovedIds instanceof Set ? expectedRemovedIds : new Set();
  const params = action.params || {};
  const mismatches = [];
  const compared = [];
  const afterProjectId = snapshotProjectId(afterSnapshot);
  const baselineProjectId = snapshotProjectId(baselineSnapshot);
  if (!params.projectId || params.projectId !== afterProjectId || params.projectId !== baselineProjectId) {
    mismatches.push('projectId');
  }
  const allowedParams = new Set([
    'projectId', 'schematicName', 'pageName', 'primitiveId',
    'x', 'y', 'width', 'height', 'rotation'
  ]);
  if (Object.keys(params).some((key) => !allowedParams.has(key))) mismatches.push('paramFields');
  for (const key of ['schematicName', 'pageName', 'primitiveId', 'x', 'y', 'width', 'height', 'rotation']) {
    if (!hasOwn(params, key)) mismatches.push('param.' + key);
  }
  if (params.rotation !== 0) mismatches.push('rotation');
  const baselinePage = findSchematicPage(baselineSnapshot, params);
  const afterPage = findSchematicPage(afterSnapshot, params);
  if (!baselinePage) mismatches.push('baselinePage');
  if (!afterPage) mismatches.push('afterPage');
  let baseItem = null;
  if (baselinePage && afterPage) {
    const baselineRects = baselinePage.rectangles || [];
    const afterRects = afterPage.rectangles || [];
    const targetId = common.text(params.primitiveId);
    baseItem = baselineRects.find((item) => common.text(item && item.PrimitiveId) === targetId) || null;
    if (!baseItem) mismatches.push('baselineRectangle');
    if (afterRects.some((item) => common.text(item && item.PrimitiveId) === targetId)) {
      mismatches.push('rectangleStillPresent');
    }
    for (const item of baselineRects) {
      const id = common.text(item && item.PrimitiveId);
      if (!id || id === targetId) continue;
      if (plannedRemovals.has(id)) continue;
      if (!afterRects.some((row) => common.text(row && row.PrimitiveId) === id)) {
        mismatches.push('unexpectedRemoved.' + id);
      }
    }
    compared.push('baselineRectangle', 'rectangleAbsentAfter', 'otherRectanglesPreserved');
  }
  if (applyAction) {
    const applied = applyAction && applyAction.returnValue && common.text(applyAction.returnValue.primitiveId);
    if (applyAction.skipped === true || applyAction.mutated !== true || applyAction.error) {
      mismatches.push('applyActionNotMutated');
    }
    if (applied && applied !== common.text(params.primitiveId)) mismatches.push('appliedPrimitiveId');
  }
  const unique = [...new Set(mismatches)];
  return {
    actionId: action.id || null,
    type: action.type || null,
    primitiveId: common.text(params.primitiveId) || null,
    ok: unique.length === 0,
    mismatches: unique,
    compared,
    baseline: baseItem,
    error: unique.length ? '已删除旧技能矩形回读失败: ' + unique.join(', ') : null
  };
}

function evaluateReadback(options) {
  const o = options || {};
  const plan = o.plan || {};
  const actions = Array.isArray(plan.actions) ? plan.actions : [];
  const applyResult = o.applyResult || {};
  const applyActions = Array.isArray(applyResult.actions) ? applyResult.actions : [];
  const baselineSnapshot = o.baselineSnapshot || {};
  const afterSnapshot = o.afterSnapshot || {};

  const afterSession = afterSnapshot.meta && afterSnapshot.meta.session || {};
  const beforeSession = baselineSnapshot.meta && baselineSnapshot.meta.session || {};
  const applySession = applyResult.session || {};
  const afterSessionId = common.text(afterSession.sessionId);
  const beforeSessionId = common.text(beforeSession.sessionId);
  const applySessionId = common.text(applySession.sessionId);

  const afterSessionFlags = (
    afterSession.owned === true
    && afterSession.reused === false
    && afterSession.forceNewRequested === true
  );
  const distinctFromBefore = Boolean(beforeSessionId && afterSessionId && afterSessionId !== beforeSessionId);
  const distinctFromApply = Boolean(applySessionId && afterSessionId && afterSessionId !== applySessionId);
  const forcedNewSession = Boolean(
    afterSessionId
    && afterSessionFlags
    && distinctFromBefore
    && distinctFromApply
  );

  const applySessionFresh = Boolean(
    applySessionId
    && applySession.owned === true
    && applySession.reused === false
    && (!beforeSessionId || applySessionId !== beforeSessionId)
  );

  const afterProjectId = common.text(afterSnapshot.meta && afterSnapshot.meta.project && afterSnapshot.meta.project.projectId);
  const baselineProjectId = common.text(baselineSnapshot.meta && baselineSnapshot.meta.project && baselineSnapshot.meta.project.projectId);
  const planProjectId = common.text(plan.meta && plan.meta.projectId);
  const applyProjectId = common.text(applyResult.projectId);
  const projectIdMatch = Boolean(
    afterProjectId
    && baselineProjectId
    && planProjectId
    && afterProjectId === baselineProjectId
    && afterProjectId === planProjectId
    && (!applyProjectId || applyProjectId === afterProjectId)
  );

  const afterPcb = afterSnapshot.pcb || {};
  const baselinePcb = baselineSnapshot.pcb || {};
  // 受控修复模式同一计划可能批量删除多个可信旧矩形；回读时其余计划内待删 ID 不算意外缺失。
  const expectedRemovedIds = new Set(
    actions
      .filter((item) => item && item.type === 'sch.remove_rectangle')
      .map((item) => common.text(item.params && item.params.primitiveId))
      .filter(Boolean)
  );
  const items = actions.map((action) => {
    const applyAction = applyActions.find((item) => item && item.id === action.id) || null;
    try {
      if (action.type === 'sch.add_text') {
        return readbackSchematicText(action, applyAction, baselineSnapshot, afterSnapshot);
      }
      if (action.type === 'sch.update_component_attribute') {
        return readbackSchematicAttribute(action, applyAction, afterSnapshot);
      }
      if (action.type === 'pcb.create_string') {
        return readbackCreateAction(action, applyAction, baselineSnapshot, afterSnapshot, {
          baselineItems: baselinePcb.strings || [],
          afterItems: afterPcb.strings || [],
          fields: PCB_STRING_FIELDS,
          missingField: 'snapshotString'
        });
      }
      if (action.type === 'pcb.modify_string') {
        return readbackModifyAction(action, applyAction, afterPcb.strings || [], PCB_STRING_FIELDS);
      }
      if (action.type === 'pcb.modify_component') {
        return readbackModifyAction(action, applyAction, afterPcb.components || [], PCB_COMPONENT_FIELDS);
      }
      if (action.type === 'pcb.move_component') {
        // 成功动作比对目标 X/Y/Rotation；隔离失败（DRC 回滚）动作比对 baseline 回滚位置。
        return readbackPcbMoveComponent(action, applyAction, afterSnapshot);
      }
      if (action.type === 'pcb.modify_line') {
        return readbackModifyAction(action, applyAction, afterPcb.lines || [], PCB_LINE_FIELDS);
      }
      if (action.type === 'pcb.create_via') {
        return readbackCreateAction(action, applyAction, baselineSnapshot, afterSnapshot, {
          baselineItems: baselinePcb.vias || [],
          afterItems: afterPcb.vias || [],
          fields: PCB_VIA_FIELDS,
          missingField: 'snapshotVia'
        });
      }
      if (action.type === 'pcb.create_line') {
        return readbackCreateAction(action, applyAction, baselineSnapshot, afterSnapshot, {
          baselineItems: baselinePcb.lines || [],
          afterItems: afterPcb.lines || [],
          fields: PCB_LINE_FIELDS,
          missingField: 'snapshotLine'
        });
      }
      if (action.type === 'pcb.modify_attribute') {
        return readbackPcbAttribute(action, applyAction, baselineSnapshot, afterSnapshot);
      }
      if (action.type === 'sch.add_rectangle') {
        return readbackSchematicRectangle(action, applyAction, baselineSnapshot, afterSnapshot, expectedRemovedIds);
      }
      if (action.type === 'sch.remove_rectangle') {
        return readbackSchematicRemoveRectangle(action, applyAction, baselineSnapshot, afterSnapshot, expectedRemovedIds);
      }
      if (action.type === 'sch.move_component') {
        return readbackSchematicMoveComponent(action, applyAction, afterSnapshot);
      }
      if (action.type === 'sch.modify_string') {
        return readbackSchModifyString(action, applyAction, afterSnapshot);
      }
      if (action.type === 'sch.apply_layout') {
        return readbackSchApplyLayout(action, applyAction, afterSnapshot);
      }
      if (action.type === 'pcb.auto_relayout' || action.type === 'pcb.apply_layout_plan') {
        return readbackPcbRelayout(action, applyAction, afterSnapshot, baselineSnapshot);
      }
      if (action.type === 'pcb.add_copper_pour') {
        return readbackPcbCopperPour(action, applyAction, afterSnapshot);
      }
      if (action.type === 'pcb.beautify_routing') {
        return readbackPcbBeautifyRouting(action, applyAction, baselineSnapshot, afterSnapshot);
      }
      if (action.type === 'pcb.modify_board_outline') {
        return readbackPcbBoardOutline(action, applyAction, baselineSnapshot, afterSnapshot);
      }
      if (action.type === 'pcb.add_thermal_vias') {
        return readbackPcbThermalVias(action, applyAction, baselineSnapshot, afterSnapshot);
      }
      return {
        actionId: action.id || null,
        type: action.type || null,
        primitiveId: null,
        ok: false,
        mismatches: ['unsupportedActionType'],
        compared: [],
        error: '不支持的动作类型: ' + common.text(action.type)
      };
    } catch (error) {
      return {
        actionId: action.id || null,
        type: action.type || null,
        primitiveId: common.text(action.params && action.params.primitiveId) || null,
        ok: false,
        mismatches: ['readbackException'],
        compared: [],
        error: jlc.errorText(error)
      };
    }
  });

  // 2026-12-30：技能戳文本迁移（sch.modify_string）属于技能元数据自愈；部分 EDA 版本的
  // 原理图文本 Primitive/Source 写入在无头会话中不落盘（实测同会话可读、新会话回退）。
  // 其跨会话回读失败保留真实 ok=false 证据，但归类为软警告，不阻断 PCB 丝印安全迭代主流程，
  // 报告据此提示人工在客户端一键删除/移动该戳文本。其余动作回读失败仍为硬失败。
  const SOFT_READBACK_TYPES = new Set(['sch.modify_string']);
  const softFailedItems = [];
  const failedItems = [];
  for (const item of items) {
    if (item.ok === true) continue;
    if (SOFT_READBACK_TYPES.has(item.type)) {
      item.soft = true;
      item.warnings = Array.isArray(item.warnings) ? item.warnings : [];
      item.warnings.push('技能戳文本迁移未通过强制新会话持久化回读（当前 EDA 原理图文本写入通道可能不落盘）；不影响工程设计数据、网表与 DRC。可在 EDA 客户端手动删除/移动该 JLC-EDA-LIVE 戳文本，或依赖新模块框几何避让避免再次压框。');
      softFailedItems.push(item);
    } else {
      failedItems.push(item);
    }
  }
  const reasons = [];
  if (!forcedNewSession) reasons.push('修改后快照未满足强制新会话或会话 ID 不独立');
  if (!applySessionFresh) reasons.push('实时修改会话不是本流程独立创建的新会话');
  if (!projectIdMatch) reasons.push('修改后快照 projectId 与计划/基线不一致');
  if (failedItems.length) reasons.push(`新会话回读失败 ${failedItems.length} 项`);
  if (actions.length !== applyActions.length) {
    reasons.push(`执行动作数 ${applyActions.length} 与计划动作数 ${actions.length} 不一致`);
  }

  return {
    forcedNewSession,
    applySessionFresh,
    projectIdMatch,
    ok: reasons.length === 0 && items.length === actions.length,
    items,
    softFailedCount: softFailedItems.length,
    warnings: softFailedItems.map((item) => ({ actionId: item.actionId, type: item.type, message: (item.warnings || [])[0] || '软回读警告' })),
    checks: {
      afterSnapshotSessionId: afterSessionId || null,
      beforeSnapshotSessionId: beforeSessionId || null,
      applySessionId: applySessionId || null,
      afterSessionOwned: afterSession.owned,
      afterSessionReused: afterSession.reused,
      afterSessionForceNewRequested: afterSession.forceNewRequested,
      distinctFromBefore,
      distinctFromApply,
      afterProjectId: afterProjectId || null,
      baselineProjectId: baselineProjectId || null,
      planProjectId: planProjectId || null,
      applyProjectId: applyProjectId || null,
      planActionCount: actions.length,
      applyActionCount: applyActions.length
    },
    error: reasons.length ? reasons.join('；') : null
  };
}

function auditFinalSessions(cliInfo, sessionRecords) {
  const byId = new Map();
  const malformed = [];
  for (const record of sessionRecords || []) {
    if (!record || record.owned !== true) continue;
    const id = common.text(record.sessionId);
    if (!id) {
      malformed.push({
        stage: record.stage || null,
        error: 'owned=true 但缺少 sessionId'
      });
      continue;
    }
    const existing = byId.get(id) || {
      sessionId: id,
      stages: [],
      records: []
    };
    if (record.stage && !existing.stages.includes(record.stage)) existing.stages.push(record.stage);
    existing.records.push(record);
    byId.set(id, existing);
  }

  const createdSessionIds = [...byId.keys()];
  const listed = jlc.listSessions(cliInfo.bin);
  if (!listed.ok) {
    return {
      ok: false,
      checkedAt: jlc.localIso(),
      listOk: false,
      createdSessionIds,
      remainingCreatedSessionIds: [],
      checkedSessions: [],
      malformed,
      error: '读取 CLI 会话列表失败: ' + jlc.errorText(listed.error || listed)
    };
  }

  const listedById = new Map();
  for (const session of listed.sessions || []) {
    const id = common.text(jlc.sessionIdOf(session));
    if (id) listedById.set(id, session);
  }

  const checkedSessions = [];
  const remainingCreatedSessionIds = [];
  for (const created of byId.values()) {
    const listedSession = listedById.get(created.sessionId) || null;
    const status = common.text(listedSession && listedSession.status).toLowerCase();
    const terminal = TERMINAL_SESSION_STATUSES.has(status);
    const closeRecorded = created.records.some((record) => (
      record.closed === true
      && record.closeResult
      && record.closeResult.ok === true
    ));
    const reasons = [];
    if (!closeRecorded) reasons.push('本流程未记录 closed=true 且 closeResult.ok=true');
    if (!listedSession) reasons.push('会话列表中未找到该会话，无法确认关闭状态');
    else if (!terminal) reasons.push(`会话列表状态不是终态: ${status || 'unknown'}`);
    const ok = reasons.length === 0;
    if (!ok) remainingCreatedSessionIds.push(created.sessionId);
    checkedSessions.push({
      sessionId: created.sessionId,
      stages: created.stages,
      closed: closeRecorded,
      listFound: Boolean(listedSession),
      listStatus: status || null,
      terminal,
      ok,
      reasons
    });
  }

  const problems = [];
  if (malformed.length) problems.push(`存在 ${malformed.length} 条缺少 ID 的自建会话记录`);
  if (remainingCreatedSessionIds.length) {
    problems.push(`存在未确认清理的自建会话 ${remainingCreatedSessionIds.length} 个`);
  }

  return {
    ok: problems.length === 0,
    checkedAt: jlc.localIso(),
    listOk: true,
    listedSessionCount: (listed.sessions || []).length,
    createdSessionIds,
    remainingCreatedSessionIds,
    checkedSessions,
    malformed,
    error: problems.length ? problems.join('；') : null
  };
}

function createState(options) {
  const o = options || {};
  const started = Date.now();
  return {
    schema: RUN_SCHEMA,
    mode: o.mode || 'modify',
    runId: o.runId,
    startedAt: jlc.localIso(),
    startedMs: started,
    finishedAt: null,
    currentStage: 'prepare',
    completedStages: [],
    failures: [],
    projectInfo: null,
    cliInfo: null,
    artifactsDir: null,
    repairExistingFrames: false,
    trustedFrames: [],
    titleBlockOptions: null,
    backupDir: null,
    historyDirs: [],
    preflight: null,
    reportPath: null,
    reportWritten: false,
    artifacts: {},
    backup: null,
    beforeFingerprint: null,
    afterFingerprint: null,
    fingerprintDiff: null,
    beforeSnapshot: null,
    beforeAudit: null,
    bomQuote: null,
    designatorAlignMode: 'auto',
    routingOptimizeMode: 'advise',
    maxRoutingRewrites: 12,
    boardFitMode: 'advise',
    boardFitMarginMil: 50,
    boardCornerRadius: 100,
    thermalViaMode: 'advise',
    thermalViasPerPad: 4,
    layoutOptimizeMode: 'advise',
    routingAcuteAllowance: 0,
    layoutManifest: null,
    plan: null,
    applyResult: null,
    afterSnapshot: null,
    afterAudit: null,
    readback: null,
    sessionRecords: [],
    createdSessionIds: [],
    finalSessionAudit: null
  };
}

function registerSession(state, stage, session) {
  if (!session || typeof session !== 'object') return;
  const id = common.text(session.sessionId);
  const existing = (state.sessionRecords || []).find((item) => (
    item.stage === stage && common.text(item.sessionId) === id && item.owned === session.owned
  ));
  if (existing) return;
  state.sessionRecords.push({
    stage,
    sessionId: id || null,
    owned: session.owned,
    reused: session.reused,
    origin: session.origin || null,
    forceNewRequested: session.forceNewRequested,
    closed: session.closed,
    closeResult: session.closeResult || null
  });
}

function registerErrorSession(state, stage, error) {
  if (error && error.session) registerSession(state, stage, error.session);
}

function markFailure(state, stage, error) {
  const message = jlc.errorText(error) || '未知错误';
  state.failures.push({
    stage: stage || state.currentStage || 'unknown',
    message,
    at: jlc.localIso()
  });
}

async function runStage(state, name, fn) {
  state.currentStage = name;
  try {
    const value = await fn();
    state.completedStages.push(name);
    return value;
  } catch (error) {
    registerErrorSession(state, name, error);
    throw error;
  }
}

function writeArtifact(state, key, filename, value) {
  const file = jlc.writeJson(path.join(state.artifactsDir, filename), value);
  state.artifacts[key] = file;
  return file;
}

function flagString(flags, name) {
  const value = flags && flags[name];
  if (value === undefined) return null;
  if (value === true || !common.text(value)) {
    throw new Error(`参数 --${name} 缺少有效值`);
  }
  return String(value);
}

function assertFreshSnapshotSession(session, label) {
  if (!session || typeof session !== 'object') {
    throw new Error(`${label} 未返回会话元数据`);
  }
  if (session.owned !== true) throw new Error(`${label} 未创建独立会话`);
  if (session.reused !== false) throw new Error(`${label} 会话不是新建会话`);
  if (session.forceNewRequested !== true) throw new Error(`${label} 未携带 forceNewRequested=true`);
  if (!common.text(session.sessionId)) throw new Error(`${label} 缺少 sessionId`);
}

function firstFailure(state) {
  return state.failures.length ? state.failures[0] : null;
}

function outcomeStage(state) {
  const failure = firstFailure(state);
  if (failure) return failure.stage;
  if (state.completedStages.includes('report')) return 'complete';
  return state.currentStage || 'unknown';
}

// 2027-01-01：跨模型兼容——机器可读能力清单（--capabilities）。
function packageVersion() {
  try {
    const pkg = require('../package.json');
    return common.text(pkg && pkg.version) || null;
  } catch (error) {
    return null;
  }
}

function buildCapabilities() {
  return {
    schema: CAPABILITIES_SCHEMA,
    name: 'jlc-eda-live',
    version: packageVersion(),
    protocol: {
      skill: 'Agent Skills (SKILL.md YAML frontmatter)',
      modelAgnostic: true,
      languages: ['zh-CN', 'en'],
      canonicalInstructions: 'SKILL.md',
      genericAgentEntry: 'AGENTS.md',
      protocolReference: 'references/agent-protocol.md'
    },
    description: {
      zh: '通过本机嘉立创 EDA CLI 实时读取、审计并修改 .eprj3 原理图和 PCB，生成带完整证据的 Markdown 报告。',
      en: 'Live inspection, rule audit, and guarded modification of JLCEDA/EasyEDA Pro .eprj3 schematic and PCB projects through the local CLI, with evidence-backed Markdown/JSON reports.'
    },
    entrypoint: 'scripts/run.js',
    invocation: {
      command: 'node scripts/run.js <project.eprj3> --mode <inspect|preflight|modify|apply> [options]',
      flagSyntax: ['--key value', '--key=value'],
      defaultMode: 'modify',
      positional: ['<project.eprj3> (or a directory containing exactly one .eprj3)'],
      selfDescription: ['node scripts/run.js --capabilities', 'node scripts/run.js --help']
    },
    runtime: {
      node: '>=18',
      external: 'JLCEDA Pro CLI (minimum 4.1.83, verified 4.1.93)',
      cliEnv: ['JLC_EDA_CLI', 'LCEDA_PRO_CLI', 'EASYEDA_PRO_CLI'],
      cliFlag: '--cli <path-to-lceda-pro>',
      platforms: ['win32', 'darwin', 'linux'],
      shell: 'any shell able to execute node (PowerShell, cmd, bash, sh)'
    },
    modes: [
      { name: 'inspect', default: false, mutatesProject: false, summary: '只读巡检：强制新会话快照 + 41 条规则审计 + BOM 只读询价 + 报告 / Read-only snapshot, 41-rule audit, read-only BOM quote, report.' },
      { name: 'preflight', default: false, mutatesProject: false, summary: '只读预检：复用快照/审计/指纹校验备份、旧框来源闭环与计划 6 项门禁，输出 preflight.json / Read-only preflight gates and preflight.json.' },
      { name: 'modify', default: true, mutatesProject: true, summary: '默认：备份→快照→审计→白名单计划→实时修改/保存→全新会话回读→报告 / Default guarded modify with backup, plan, apply, fresh-session readback, report.' },
      { name: 'apply', default: false, mutatesProject: true, summary: '执行 --plan 与 --baseline 指定的外部计划并强制新会话回读 / Execute an external plan against its baseline and verify by fresh-session readback.' }
    ],
    flags: RUN_FLAG_SPECS.map((spec) => Object.assign({}, spec)),
    exitCodes: {
      '0': 'success: report and result.json written (ok=true)',
      '1': 'runtime/audit/apply failure: inspect result.json failures and report.md, fix the cause before retrying',
      '2': 'usage error: unknown flag or invalid --mode; rejected before any snapshot or modification'
    },
    artifacts: {
      defaultRunDir: '<os.tmpdir>/jlc-eda-live/runs/<projectName>/<mode>/',
      backupDir: '<projectParent>/.jlc-eda-live-backups/<projectName>-<timestamp>/',
      files: [
        { name: 'result.json', schema: RUN_SCHEMA, description: '运行摘要；含 ok/stage/failures/artifacts/summaries/readback/nextSteps / Run summary with machine-readable nextSteps.' },
        { name: 'report.md', schema: 'jlc-eda-live/report/1', description: '带证据链的 Markdown 报告 / Evidence-backed Markdown report.' },
        { name: 'before-snapshot.json', schema: 'jlc-eda-live/snapshot/1', description: '修改前实时快照 / Pre-change live snapshot.' },
        { name: 'before-audit.json', schema: 'jlc-eda-live/audit/1', description: '修改前审计（41 条规则）/ Pre-change audit.' },
        { name: 'plan.json', schema: 'jlc-eda-live/plan/1', description: '白名单受限计划与建议 / Whitelisted plan and advice.' },
        { name: 'layout-manifest.json', schema: 'jlc-eda-live/layout-manifest/v1', description: '供模型生成布局计划的 PCB 清单（mil）/ PCB layout manifest for model-generated plans.' },
        { name: 'pcb-layout-suggestion.json', schema: 'jlc-eda-live/pcb-layout-plan/v1', description: '可直接经 --pcb-layout-plan 回灌的布局建议 / Directly feedable layout suggestion plan.' },
        { name: 'bom-quote.json', schema: 'jlc-eda-live/bom-quote/v1', description: 'BOM 价格/库存与最优搭配只读建议 / Read-only BOM quote and recommendation.' },
        { name: 'preflight.json', schema: null, description: '预检门禁结论（readyForRealExecution）/ Preflight gate result.' },
        { name: 'auto-repair.json', schema: null, description: '自动旧框修复与来源闭环证据 / Auto-repair evidence.' },
        { name: 'apply-result.json', schema: 'jlc-eda-live/apply/1', description: '执行端逐动作结果与回滚证据 / Per-action apply result and rollback evidence.' },
        { name: 'after-snapshot.json', schema: 'jlc-eda-live/snapshot/1', description: '修改后强制新会话快照 / Post-change fresh-session snapshot.' },
        { name: 'after-audit.json', schema: 'jlc-eda-live/audit/1', description: '修改后审计 / Post-change audit.' },
        { name: 'readback.json', schema: null, description: '逐项回读核对结果 / Itemized readback verification.' },
        { name: 'before-fingerprint.json', schema: null, description: '修改前设计文件 SHA-256 指纹 / Pre-change file fingerprints.' },
        { name: 'after-fingerprint.json', schema: null, description: '修改后设计文件 SHA-256 指纹 / Post-change file fingerprints.' }
      ]
    },
    nextSteps: {
      location: 'result.json#nextSteps (also mirrored in the stdout summary)',
      emptyMeans: 'No scripted continuation remains; review report.md and summarize to the user.',
      kinds: ['failure', 'model-decision', 'rerun', 'explicit-authorization', 'suggestion'],
      commonFields: ['id', 'kind', 'requiresUserAuthorization', 'requiresModelDecision', 'instruction'],
      semantics: {
        failure: 'Read stage/message/reportPath, fix the cause, then retry.',
        'model-decision': 'Use the structured evidence in the step (candidates/values/manifestPath) to choose, then rerun with the suggested flag or plan file.',
        rerun: 'Run the provided command as-is to continue the bounded iteration (each round uses a fresh snapshot).',
        'explicit-authorization': 'Contains flag/value that must only be used after explicit user request or authorization.',
        suggestion: 'Optional next action offered for user consideration.'
      }
    },
    authorization: {
      defaultSafe: [
        '--mode inspect (read-only)',
        '--mode preflight (read-only)',
        '--mode modify with default flags (copper pour/routing/layout stay advise-only; backup + DRC gates + rollback enforced)'
      ],
      requiresExplicitUserAuthorization: [
        { flag: '--pcb-copper-pour on', reason: 'Creates copper pours on the board.' },
        { flag: '--pcb-board-fit auto', reason: 'Shrinks the board outline, rounds its corners and rebuilds existing copper pours.' },
        { flag: '--pcb-thermal-via auto', reason: 'Adds GND thermal via arrays inside exposed GND pads.' },
        { flag: '--pcb-routing-optimize auto', reason: 'Deletes and re-creates routing segments.' },
        { flag: '--pcb-layout-optimize auto|on', reason: 'Rotates symmetric 2-pin components 180 degrees and/or moves components, then reroutes affected nets (local reroute first).' },
        { flag: '--pcb-relayout native', reason: 'Blind native auto-layout moves/rotates mechanical anchors.' },
        { flag: '--pcb-layout-plan <file>', reason: 'Applies an agent-generated whole-board layout plan.' },
        { flag: '--routing-acute-allowance N>0', reason: 'Relaxes the reroute acute-corner gate above baseline; requires explicit user authorization.' },
        { flag: '--sch-layout-plan <file>', reason: 'Moves schematic components and attached wires.' },
        { flag: '--mode modify', reason: 'When the user only requested read-only inspection; never escalate an inspection request into a mutation.' }
      ],
      never: [
        'Do not modify a project without real-time baseline re-validation and a pre-change backup.',
        'Do not prefill primitive IDs, coordinates, attributes or text without a live snapshot baseline.',
        'Do not change thresholds or classifications to fake zero collisions.',
        'Do not treat manual/unknown/blocked as pass.',
        'Do not edit the BOM or component attributes automatically from BOM advice.',
        'Do not use legacy static skill results as evidence.'
      ]
    },
    workflows: [
      { id: 'inspect', requiresUserAuthorization: false, command: 'node scripts/run.js "<project.eprj3>" --mode inspect', summary: 'Read-only inspection and report.' },
      { id: 'preflight', requiresUserAuthorization: false, command: 'node scripts/run.js "<project.eprj3>" --mode preflight', summary: 'Read-only gates before real execution.' },
      { id: 'modify-default', requiresUserAuthorization: false, command: 'node scripts/run.js "<project.eprj3>" --mode modify', summary: 'Default guarded modify; high-impact optimizations stay advice-only.' },
      { id: 'modify-routing-layout-auto', requiresUserAuthorization: true, command: 'node scripts/run.js "<project.eprj3>" --mode modify --pcb-routing-optimize auto --pcb-layout-optimize auto', summary: 'Enable routing beautify, 180-degree rotation simplification of symmetric 2-pin components and interference-driven layout moves. Add --routing-acute-allowance N (>0) only after explicit user authorization to relax the acute-corner gate.' },
      { id: 'modify-copper-pour', requiresUserAuthorization: true, command: 'node scripts/run.js "<project.eprj3>" --mode modify --pcb-copper-pour on --copper-pour-net GND --copper-pour-layers 1,2', summary: 'Create top+bottom GND copper pours when hard gates pass.' },
      { id: 'modify-board-fit-thermal-via', requiresUserAuthorization: true, command: 'node scripts/run.js "<project.eprj3>" --mode modify --pcb-board-fit auto --pcb-thermal-via auto', summary: 'Shrink/round the board outline keeping layout (rebuild pours) and add GND thermal vias with DRC=0 gates and rollback.' },
      { id: 'modify-layout-plan', requiresUserAuthorization: true, command: 'node scripts/run.js "<project.eprj3>" --mode modify --pcb-layout-plan <pcb-layout-plan.json>', summary: 'Apply an agent-generated PCB layout plan with DRC=0 gate and rollback.' },
      { id: 'apply-external-plan', requiresUserAuthorization: true, command: 'node scripts/run.js "<project.eprj3>" --mode apply --plan plan.json --baseline before-snapshot.json', summary: 'Execute a previously generated plan against its baseline.' }
    ],
    decisionPoints: [
      {
        id: 'title-block-convention-selection',
        evidencePath: 'before-snapshot.json#schematic.pages[].titleBlockGeometry.candidateTitleBlockBoxes',
        trigger: 'page titleBlockGeometry.status is manual/blocked and in-page candidates exist',
        action: 'Pick exactly one in-page convention from the evidence and rerun the same command with --title-block-model-convention <convention>.',
        automaticFallback: 'Built-in reference calibration (references/title-block-calibration.json) resolves calibrated templates without any model decision.',
        requiresModelDecision: true,
        requiresUserAuthorization: false
      },
      {
        id: 'silk-collision-iteration',
        evidencePath: 'plan.json#skipped[target=silk-residual-deferred-next-run]',
        trigger: 'deferred next-run silk/pad groups remain after this run',
        action: 'Rerun the same modify command; repeat until no deferred groups remain.',
        limits: 'Default 1 move per run (--silk-moves-per-run 0-40); every move runs clearRouting→autoRouting→DRC=0 gate with isolated rollback.',
        requiresModelDecision: false,
        requiresUserAuthorization: false
      },
      {
        id: 'dense-layout-resolution',
        evidencePath: 'plan.json#skipped[target=silk-residual-dense-layout] + layout-manifest.json',
        trigger: 'a collision group cannot be separated within the safe offset limit',
        action: 'Read layout-manifest.json, produce jlc-eda-live/pcb-layout-plan/v1 and rerun with --pcb-layout-plan <file>; or request explicit user authorization for --pcb-relayout native; or accept the documented residual.',
        requiresModelDecision: true,
        requiresUserAuthorization: true
      },
      {
        id: 'layout-advice-application',
        evidencePath: 'plan.json#pcbLayoutAdvice + pcb-layout-suggestion.json',
        trigger: 'pcbLayoutAdvice.suggestionCount > 0 in advise mode',
        action: 'With explicit user authorization use --pcb-layout-optimize auto|on, or feed pcb-layout-suggestion.json via --pcb-layout-plan.',
        requiresModelDecision: false,
        requiresUserAuthorization: true
      },
      {
        id: 'routing-beautify-application',
        evidencePath: 'plan.json#routingBeautify',
        trigger: 'routingBeautify.mode=advise and summary.candidateCount > 0',
        action: 'With explicit user authorization rerun with --pcb-routing-optimize auto.',
        requiresModelDecision: false,
        requiresUserAuthorization: true
      },
      {
        id: 'copper-pour-application',
        evidencePath: 'plan.json#copperPourAdvice',
        trigger: 'copperPourAdvice.mode=advise and ready=true',
        action: 'With explicit user authorization rerun with --pcb-copper-pour on (net/layers configurable).',
        requiresModelDecision: false,
        requiresUserAuthorization: true
      },
      {
        id: 'board-fit-application',
        evidencePath: 'plan.json#boardFitAdvice',
        trigger: 'boardFitAdvice.mode=advise and ready=true',
        action: 'With explicit user authorization rerun with --pcb-board-fit auto (optionally --board-corner-radius / --board-fit-margin-mil).',
        requiresModelDecision: false,
        requiresUserAuthorization: true
      },
      {
        id: 'thermal-via-application',
        evidencePath: 'plan.json#thermalViaAdvice',
        trigger: 'thermalViaAdvice.mode=advise and ready=true',
        action: 'With explicit user authorization rerun with --pcb-thermal-via auto (optionally --thermal-vias-per-pad).',
        requiresModelDecision: false,
        requiresUserAuthorization: true
      },
      {
        id: 'bom-recommendation-review',
        evidencePath: 'bom-quote.json',
        trigger: 'BOM quoting runs by default (online/file)',
        action: 'Present keep/replace-* recommendations to the engineer; advice-only, never edit the BOM automatically.',
        requiresModelDecision: true,
        requiresUserAuthorization: true
      }
    ]
  };
}

// 2027-01-01：跨模型兼容——按状态机生成机器可读后续步骤，任意模型无需理解长文档即可续做。
function buildRerunCommand(state, options) {
  const o = options || {};
  const project = state.projectInfo && state.projectInfo.projectIndex;
  if (!project) return null;
  const parts = [
    'node scripts/run.js',
    `"${String(project).replace(/"/g, '')}"`,
    '--mode',
    o.mode || state.mode || 'modify'
  ];
  if (state.maxSilkMovesPerRun !== undefined && state.maxSilkMovesPerRun !== null
    && (state.silkMovesExplicit || state.maxSilkMovesPerRun !== 1)) {
    parts.push('--silk-moves-per-run', String(state.maxSilkMovesPerRun));
  }
  // 2027-01-02：保留用户已显式授权的锐角门禁放宽量，避免 nextSteps 重跑命令丢失该授权参数。
  if (Number(state.routingAcuteAllowance) > 0) {
    parts.push('--routing-acute-allowance', String(state.routingAcuteAllowance));
  }
  if (state.copperPourMode === 'on') {
    parts.push('--pcb-copper-pour', 'on');
    if (state.copperPourNet && state.copperPourNet !== 'GND') parts.push('--copper-pour-net', String(state.copperPourNet));
  }
  if (state.routingOptimizeMode === 'auto') parts.push('--pcb-routing-optimize', 'auto');
  if (state.layoutOptimizeMode === 'auto' || state.layoutOptimizeMode === 'on') parts.push('--pcb-layout-optimize', state.layoutOptimizeMode);
  // 2027-01-02（自动化闭环微调）：保留显式传入的每轮迭代上限，避免 nextSteps 重跑退回过大的默认预算。
  if (Number.isFinite(Number(state.maxRoutingRewrites)) && Number(state.maxRoutingRewrites) !== 12) parts.push('--routing-rewrites-per-run', String(state.maxRoutingRewrites));
  if (Number.isFinite(Number(state.maxLayoutSuggestions)) && Number(state.maxLayoutSuggestions) !== 12) parts.push('--layout-suggestions-max', String(state.maxLayoutSuggestions));
  if (Number.isFinite(Number(state.maxLayoutMoves)) && Number(state.maxLayoutMoves) !== 8) parts.push('--layout-moves-max', String(state.maxLayoutMoves));
  if (Number.isFinite(Number(state.maxLayoutDisplacementMil)) && Number(state.maxLayoutDisplacementMil) !== 200) parts.push('--layout-max-displacement-mil', String(state.maxLayoutDisplacementMil));
  if (state.designatorAlignMode && state.designatorAlignMode !== 'auto') parts.push('--designator-align', state.designatorAlignMode);
  if (state.boardFitMode === 'auto') {
    parts.push('--pcb-board-fit', 'auto');
    if (state.boardCornerRadius !== undefined && state.boardCornerRadius !== null
      && Number(state.boardCornerRadius) !== 100) parts.push('--board-corner-radius', String(state.boardCornerRadius));
    if (state.boardFitMarginMil !== undefined && state.boardFitMarginMil !== null
      && Number(state.boardFitMarginMil) !== 50) parts.push('--board-fit-margin-mil', String(state.boardFitMarginMil));
  }
  if (state.thermalViaMode === 'auto') {
    parts.push('--pcb-thermal-via', 'auto');
    if (state.thermalViasPerPad !== undefined && state.thermalViasPerPad !== null
      && Number(state.thermalViasPerPad) !== 4) parts.push('--thermal-vias-per-pad', String(state.thermalViasPerPad));
  }
  if (state.bomQuoteMode && state.bomQuoteMode !== 'online') parts.push('--bom-quote', state.bomQuoteMode);
  if (Array.isArray(o.extra) && o.extra.length) parts.push(...o.extra);
  return parts.join(' ');
}

function computeNextSteps(state) {
  const steps = [];
  const failure = firstFailure(state);
  if (failure) {
    steps.push({
      id: 'resolve-failure',
      kind: 'failure',
      requiresUserAuthorization: false,
      requiresModelDecision: false,
      stage: failure.stage || null,
      message: failure.message || null,
      reportPath: state.reportPath || null,
      instruction: 'Read report.md and result.json failures, fix the cause, then retry. Do not bypass safety gates or fabricate evidence.'
    });
    return steps;
  }
  const artifactsDir = state.artifactsDir || null;

  // 1) 标题栏候选约定选择：仅当页面未 ready 且存在页面内候选时由调用模型判定。
  const snapshot = state.beforeSnapshot || state.afterSnapshot || null;
  const pages = snapshot && snapshot.schematic && Array.isArray(snapshot.schematic.pages)
    ? snapshot.schematic.pages
    : [];
  const titleBlockPages = [];
  for (const page of pages) {
    const tb = page && page.titleBlockGeometry;
    if (!tb || tb.status === 'ready' || tb.status === 'not_applicable') continue;
    const candidates = Array.isArray(tb.candidateTitleBlockBoxes) ? tb.candidateTitleBlockBoxes : [];
    const inside = candidates.filter((item) => item && item.insidePage === true && typeof item.convention === 'string');
    if (!inside.length) continue;
    titleBlockPages.push({
      schematicName: page.schematicName || null,
      pageName: page.name || null,
      status: tb.status || null,
      failureReasons: Array.isArray(tb.failureReasons) ? tb.failureReasons : [],
      candidates: inside.map((item) => ({
        convention: item.convention,
        box: item.box || null,
        deviation: item.deviation || null
      }))
    });
  }
  if (titleBlockPages.length) {
    const conventions = [...new Set(titleBlockPages.flatMap((item) => item.candidates.map((c) => c.convention)))];
    steps.push({
      id: 'title-block-convention-selection',
      kind: 'model-decision',
      requiresUserAuthorization: false,
      requiresModelDecision: true,
      flag: '--title-block-model-convention',
      values: conventions,
      pages: titleBlockPages.slice(0, 12),
      command: buildRerunCommand(state, { extra: ['--title-block-model-convention', '<convention>'] }),
      instruction: 'Inspect the candidate boxes and pick ONE in-page convention per page layout, then rerun the same command with --title-block-model-convention <convention>. The script still hard-checks page fingerprint, template/placement uniqueness, inside-page bounds and 0.5mm tolerance.'
    });
  }

  // 2) 丝印碰撞迭代与密集布局残余。
  const plan = state.plan || null;
  const skipped = plan && Array.isArray(plan.skipped) ? plan.skipped : [];
  const deferred = skipped.filter((item) => item && item.target === 'silk-residual-deferred-next-run');
  const dense = skipped.filter((item) => item && item.target === 'silk-residual-dense-layout');
  if (deferred.length && (state.mode === 'modify' || state.mode === 'apply')) {
    steps.push({
      id: 'continue-silk-iteration',
      kind: 'rerun',
      requiresUserAuthorization: false,
      requiresModelDecision: false,
      deferredCount: deferred.length,
      command: buildRerunCommand(state, { mode: 'modify' }),
      instruction: 'Silk/pad collision escape moves are rate-limited per run. Rerun the same modify command to process the next group against a fresh snapshot; repeat until deferredCount is 0.'
    });
  }
  if (dense.length) {
    const manifestPath = state.artifacts && state.artifacts.layoutManifest
      ? state.artifacts.layoutManifest
      : (artifactsDir ? path.join(artifactsDir, 'layout-manifest.json') : null);
    steps.push({
      id: 'dense-layout-decision',
      kind: 'model-decision',
      requiresUserAuthorization: true,
      requiresModelDecision: true,
      residualCount: dense.length,
      designators: [...new Set(dense.map((item) => item.evidence && item.evidence.designator).filter(Boolean))],
      manifestPath,
      layoutPlanSchema: 'jlc-eda-live/pcb-layout-plan/v1',
      flag: '--pcb-layout-plan',
      command: buildRerunCommand(state, { mode: 'modify', extra: ['--pcb-layout-plan', '<pcb-layout-plan.json>'] }),
      options: [
        { id: 'generate-layout-plan', requiresUserAuthorization: true, description: 'Read layout-manifest.json, produce jlc-eda-live/pcb-layout-plan/v1, rerun with --pcb-layout-plan <file>.' },
        { id: 'native-auto-layout', requiresUserAuthorization: true, flag: '--pcb-relayout native', description: 'Blind native autoLayout; moves/rotates mechanical anchors and may increase silk collisions.' },
        { id: 'accept-residual', requiresUserAuthorization: true, description: 'Keep the documented residual (DRC=0 with manufacturing silk clipping).' }
      ],
      instruction: 'A collision group cannot be separated within the safe offset limit. Use the structured evidence and obtain explicit user authorization before applying any dense-layout option.'
    });
  }

  // 2b) 已显式授权的自动迭代续做：仅当上一轮 apply 无失败/回滚时自动续做下一批，
  // 避免重复执行同一回滚动作形成死循环；未授权开关仍保持 explicit-authorization 步骤等待用户。
  const applyActions = state.applyResult && Array.isArray(state.applyResult.actions) ? state.applyResult.actions : [];
  const applyActionFailed = (item) => Boolean(item && (
    item.rolledBack === true
    || item.isolatedFailure === true
    || item.skipped === true
    || item.ok === false
    || item.status === 'failed'
    || item.readbackValid === false
    || item.failureStage !== undefined && item.failureStage !== null
    || item.error !== undefined && item.error !== null
  ));
  const applyRerunSafe = !applyActions.some(applyActionFailed);
  if (applyRerunSafe && (state.mode === 'modify' || state.mode === 'apply')) {
    const deferredRouting = skipped.find((item) => item && item.evidence
      && (item.evidence.kind === 'routing-beautify-deferred' || item.evidence.kind === 'routing-beautify-deferred-reroute'));
    if (state.routingOptimizeMode === 'auto' && deferredRouting) {
      const routingDeferredCount = Number(deferredRouting.evidence.deferredCount)
        || (Array.isArray(deferredRouting.evidence.candidates) ? deferredRouting.evidence.candidates.length : 0);
      steps.push({
        id: 'continue-routing-optimize',
        kind: 'rerun',
        requiresUserAuthorization: false,
        requiresModelDecision: false,
        deferredCount: routingDeferredCount,
        command: buildRerunCommand(state, { mode: 'modify' }),
        instruction: deferredRouting.evidence.kind === 'routing-beautify-deferred-reroute'
          ? 'Routing beautify auto was deferred because this round applied geometry/layout changes. Rerun the same modify command on a fresh snapshot to process the deferred candidates; repeat until no deferred candidates remain. Stop on any failure or rollback and report the evidence.'
          : 'Routing beautify auto left deferred safe candidates. Rerun the same modify command to process the next batch against a fresh snapshot; repeat until deferredCount is 0. Stop on any failure or rollback and report the evidence.'
      });
    }
    const deferredLayout = skipped.find((item) => item && item.evidence && item.evidence.kind === 'pcb-layout-deferred');
    if ((state.layoutOptimizeMode === 'auto' || state.layoutOptimizeMode === 'on') && deferredLayout) {
      steps.push({
        id: 'continue-layout-optimization',
        kind: 'rerun',
        requiresUserAuthorization: false,
        requiresModelDecision: false,
        deferredCount: Number(deferredLayout.evidence.deferredCount) || 0,
        deferredReason: deferredLayout.evidence.deferredReason || 'move-cap',
        command: buildRerunCommand(state, { mode: 'modify' }),
        instruction: 'Authorized layout optimization left deferred candidates (per-run move cap, rotation-first staging, or local-reroute affected-line share budget >60%). Rerun the same modify command on a fresh snapshot; repeat until deferredCount is 0. Stop on any failure or rollback and report the evidence.'
      });
    }
    const deferredDesignator = skipped.find((item) => item && item.target === 'pcb.modify_attribute'
      && item.evidence && Number(item.evidence.remainingCount) > 0);
    if (state.designatorAlignMode === 'auto' && deferredDesignator) {
      steps.push({
        id: 'continue-designator-align',
        kind: 'rerun',
        requiresUserAuthorization: false,
        requiresModelDecision: false,
        deferredCount: Number(deferredDesignator.evidence.remainingCount) || 0,
        command: buildRerunCommand(state, { mode: 'modify' }),
        instruction: 'Default auto designator alignment hit the per-run automatic move cap. Rerun the same modify command on a fresh snapshot; repeat until no deferred designators remain. Stop on any failure or rollback.'
      });
    }
    const deferredBoardFit = skipped.find((item) => item && item.evidence && item.evidence.kind === 'board-fit-deferred-geometry');
    if (state.boardFitMode === 'auto' && deferredBoardFit) {
      steps.push({
        id: 'continue-board-fit',
        kind: 'rerun',
        requiresUserAuthorization: false,
        requiresModelDecision: false,
        command: buildRerunCommand(state, { mode: 'modify' }),
        instruction: 'Authorized board-fit was deferred because another geometry action ran in this round. Rerun the same modify command on a fresh snapshot to evaluate/apply board-fit; stop on any failure or rollback.'
      });
    }
  }

  // 3) 建议式开关（默认 advise，仅用户显式授权后执行）。
  const pour = plan && plan.copperPourAdvice ? plan.copperPourAdvice : null;
  if (pour && pour.mode === 'advise' && pour.ready === true) {
    const extra = ['--pcb-copper-pour', 'on'];
    if (pour.net && pour.net !== 'GND') extra.push('--copper-pour-net', String(pour.net));
    if (Array.isArray(pour.layers) && pour.layers.length) extra.push('--copper-pour-layers', pour.layers.join(','));
    steps.push({
      id: 'copper-pour-enable',
      kind: 'explicit-authorization',
      requiresUserAuthorization: true,
      requiresModelDecision: false,
      flag: '--pcb-copper-pour',
      value: 'on',
      command: buildRerunCommand(state, { mode: 'modify', extra }),
      instruction: 'Copper pour hard gates are all satisfied but the default policy is advise-only. Only run this command when the user explicitly requests or authorizes copper pour creation.'
    });
  }
  const routing = plan && plan.routingBeautify ? plan.routingBeautify : null;
  if (routing && routing.mode === 'advise' && routing.summary && Number(routing.summary.candidateCount) > 0) {
    steps.push({
      id: 'routing-optimize-enable',
      kind: 'explicit-authorization',
      requiresUserAuthorization: true,
      requiresModelDecision: false,
      flag: '--pcb-routing-optimize',
      value: 'auto',
      candidateCount: routing.summary.candidateCount,
      command: buildRerunCommand(state, { mode: 'modify', extra: ['--pcb-routing-optimize', 'auto'] }),
      instruction: 'Routing beautify candidates are ready but the default policy is advise-only. Only enable auto after explicit user authorization; each rewrite passes an incremental DRC gate with rollback.'
    });
  }
  const layoutAdvice = plan && plan.pcbLayoutAdvice ? plan.pcbLayoutAdvice : null;
  if (layoutAdvice && layoutAdvice.mode === 'advise' && Number(layoutAdvice.suggestionCount) > 0) {
    steps.push({
      id: 'layout-optimize-enable',
      kind: 'explicit-authorization',
      requiresUserAuthorization: true,
      requiresModelDecision: false,
      flag: '--pcb-layout-optimize',
      values: ['auto', 'on'],
      suggestionCount: layoutAdvice.suggestionCount,
      suggestionPath: state.artifacts && state.artifacts.layoutSuggestion || (artifactsDir ? path.join(artifactsDir, 'pcb-layout-suggestion.json') : null),
      command: buildRerunCommand(state, { mode: 'modify', extra: ['--pcb-layout-optimize', 'auto'] }),
      instruction: 'Routing-aware layout suggestions (including 180-degree rotation simplification for symmetric 2-pin components on non-pour nets) are ready but the default policy is advise-only. With explicit user authorization use --pcb-layout-optimize auto (rotation simplification + interference-driven moves) or on (all suggestions), or feed pcb-layout-suggestion.json via --pcb-layout-plan.'
    });
  }

  const boardFit = plan && plan.boardFitAdvice ? plan.boardFitAdvice : null;
  if (boardFit && boardFit.mode === 'advise' && boardFit.ready === true) {
    steps.push({
      id: 'board-fit-enable',
      kind: 'explicit-authorization',
      requiresUserAuthorization: true,
      requiresModelDecision: false,
      flag: '--pcb-board-fit',
      value: 'auto',
      newBounds: boardFit.newBounds || null,
      cornerRadius: boardFit.cornerRadius,
      enableCommand: boardFit.enableCommand || null,
      command: buildRerunCommand(state, { mode: 'modify', extra: ['--pcb-board-fit', 'auto'] }),
      instruction: 'Board outline shrink/rounding analysis is ready but the default policy is advise-only. Only enable auto after explicit user authorization; the outline change runs in one transaction (rebuild existing pours, DRC=0 gate, restore on failure).'
    });
  }
  const thermal = plan && plan.thermalViaAdvice ? plan.thermalViaAdvice : null;
  if (thermal && thermal.mode === 'advise' && thermal.ready === true) {
    steps.push({
      id: 'thermal-via-enable',
      kind: 'explicit-authorization',
      requiresUserAuthorization: true,
      requiresModelDecision: false,
      flag: '--pcb-thermal-via',
      value: 'auto',
      plannedCount: (thermal.candidates || []).filter((c) => c.status === 'planned').length,
      command: buildRerunCommand(state, { mode: 'modify', extra: ['--pcb-thermal-via', 'auto'] }),
      instruction: 'Thermal-via candidates are ready but the default policy is advise-only. Only enable auto after explicit user authorization; each array is created with an incremental DRC gate and rollback.'
    });
  }

  // 4) 只读模式下的后续建议。
  if (state.mode === 'inspect') {
    const statusCounts = state.beforeAudit && state.beforeAudit.summary && state.beforeAudit.summary.statusCounts || {};
    const findings = Number(statusCounts.error || 0) + Number(statusCounts.warning || 0);
    if (findings > 0) {
      steps.push({
        id: 'guarded-modify-available',
        kind: 'suggestion',
        requiresUserAuthorization: true,
        requiresModelDecision: false,
        issueCounts: { error: Number(statusCounts.error || 0), warning: Number(statusCounts.warning || 0) },
        command: buildRerunCommand(state, { mode: 'modify' }),
        instruction: 'Inspection mode is read-only. Only if the user asks to fix issues, run the guarded modify command (backup, whitelisted actions, fresh-session readback, report).'
      });
    }
  }
  if (state.mode === 'preflight' && state.preflight && state.preflight.readyForRealExecution === true) {
    steps.push({
      id: 'execute-guarded-modify',
      kind: 'rerun',
      requiresUserAuthorization: false,
      requiresModelDecision: true,
      command: buildRerunCommand(state, { mode: 'modify' }),
      instruction: 'All preflight gates passed (preflight.json readyForRealExecution=true). Following the user intent, proceed with the guarded modify command; backup, isolated drill, readback and rollback gates still apply.'
    });
  }

  if (state.reportPath) {
    for (const step of steps) {
      if (!step.reportPath) step.reportPath = state.reportPath;
    }
  }
  return steps;
}

function reportPayload(state) {
  const failure = firstFailure(state);
  return {
    mode: state.mode,
    runId: state.runId,
    ok: state.failures.length === 0,
    stage: outcomeStage(state),
    startedAt: state.startedAt,
    finishedAt: state.finishedAt || jlc.localIso(),
    error: failure ? failure.message : null,
    failures: state.failures,
    projectInfo: state.projectInfo,
    cliInfo: state.cliInfo,
    artifactsDir: state.artifactsDir,
    reportPath: state.reportPath,
    backup: state.backup,
    beforeFingerprint: state.beforeFingerprint,
    afterFingerprint: state.afterFingerprint,
    fingerprintDiff: state.fingerprintDiff,
    beforeSnapshot: state.beforeSnapshot,
    applyResult: state.applyResult,
    afterSnapshot: state.afterSnapshot,
    beforeAudit: state.beforeAudit,
    afterAudit: state.afterAudit,
    bomQuote: state.bomQuote || null,
    layoutManifest: state.layoutManifest || null,
    layoutSuggestionPath: state.artifacts && state.artifacts.layoutSuggestion || null,
    plan: state.plan,
    autoRepair: state.autoRepair || null,
    preflight: state.preflight,
    titleBlockOptions: state.titleBlockOptions ? {
      explicitFilePath: state.titleBlockOptions.explicitFilePath || null,
      calibrationFilePath: state.titleBlockOptions.calibrationFilePath || null,
      enableTemplateDerivation: state.titleBlockOptions.enableTemplateDerivation === true
    } : null,
    sessions: {
      createdSessionIds: state.createdSessionIds,
      finalSessionAudit: state.finalSessionAudit
    },
    readback: state.readback
  };
}

function resultSummary(state) {
  const failure = firstFailure(state);
  return {
    schema: RUN_SCHEMA,
    ok: state.failures.length === 0,
    mode: state.mode,
    runId: state.runId,
    stage: outcomeStage(state),
    startedAt: state.startedAt,
    finishedAt: state.finishedAt || jlc.localIso(),
    elapsedMs: Date.now() - state.startedMs,
    artifactsDir: state.artifactsDir,
    reportPath: state.reportPath,
    reportWritten: state.reportWritten,
    error: failure ? failure.message : null,
    failures: state.failures,
    projectInfo: state.projectInfo,
    cliInfo: state.cliInfo,
    backup: state.backup,
    artifacts: state.artifacts,
    fingerprintDiff: state.fingerprintDiff,
    summaries: {
      beforeAudit: state.beforeAudit ? state.beforeAudit.summary : null,
      afterAudit: state.afterAudit ? state.afterAudit.summary : null,
      plan: state.plan ? state.plan.summary : null,
      bomQuote: state.bomQuote ? {
        source: state.bomQuote.source || null,
        status: state.bomQuote.status || null,
        summary: state.bomQuote.summary || null,
        warnings: state.bomQuote.warnings || []
      } : null,
      apply: state.applyResult ? state.applyResult.summary : null,
      preflight: state.preflight ? {
        readyForRealExecution: state.preflight.readyForRealExecution,
        gates: (state.preflight.gates || []).map((gate) => ({ id: gate.id, ok: gate.ok })),
        residualModuleFrameConflicts: state.preflight.residualModuleFrameConflicts || null
      } : null,
      autoRepair: state.autoRepair ? {
        applied: state.autoRepair.applied === true,
        explicit: state.autoRepair.explicit === true,
        reason: state.autoRepair.reason || null
      } : null
    },
    readback: state.readback,
    flagAdjustments: state.flagAdjustments || [],
    nextSteps: computeNextSteps(state),
    sessions: {
      createdSessionIds: state.createdSessionIds,
      finalSessionAudit: state.finalSessionAudit
    }
  };
}

function splitListFlag(value) {
  if (value === undefined || value === null || value === true) return [];
  return String(value).split(/[;,]/).map((item) => item.trim()).filter(Boolean);
}

// 2027-01-02：非法枚举/越界数值会被保守归一（如非法 --pcb-board-fit 回退 advise、越界数值钳制）。
// 下列集合与 plan.js/routing-opt.js/bom-quote.js 的 normalize*Mode 接受别名保持一致。
const FLAG_ENUM_ACCEPTED = {
  'pcb-copper-pour': ['advise', 'auto', 'on', 'off', 'true', '1', 'yes', 'false', '0', 'no'],
  'pcb-board-fit': ['advise', 'auto', 'off', 'on', 'apply', 'true', '1', 'yes', 'false', '0', 'no', 'disable'],
  'pcb-thermal-via': ['advise', 'auto', 'off', 'on', 'apply', 'true', '1', 'yes', 'false', '0', 'no', 'disable'],
  'designator-align': ['auto', 'advise', 'off', 'plan', 'suggest', 'dry-run', 'false', '0', 'no', 'disable'],
  'bom-quote': ['online', 'file', 'off', 'offline', 'local', 'input', 'disabled', 'false', '0', 'no', 'none'],
  'bom-quote-alt': ['on', 'off', 'true', '1', 'yes', 'false', '0', 'no'],
  'pcb-routing-optimize': ['advise', 'advice', 'dry-run', 'auto', 'apply', 'on', 'true', '1', 'yes', 'off', 'false', '0', 'no'],
  'pcb-layout-optimize': ['advise', 'advice', 'dry-run', 'auto', 'apply', 'on', 'true', '1', 'yes', 'off', 'false', '0', 'no']
};

// 2027-01-02（第五轮 O3）：bom-quote-alt 布尔别名解析与 collectFlagAdjustments 接受表保持同一语义。
function bomQuoteAlternativesEnabled(flags) {
  return !/^(off|false|0|no)$/i.test(flagString(flags, 'bom-quote-alt') || process.env.JLC_BOM_QUOTE_ALT || 'on');
}

function collectFlagAdjustments(state, flags) {
  const adjustments = [];
  const sources = flags || {};
  const effectiveByFlag = {
    'silk-moves-per-run': state.maxSilkMovesPerRun,
    'pcb-copper-pour': state.copperPourMode,
    'copper-pour-inset-mil': state.copperPourInsetMil,
    'pcb-board-fit': state.boardFitMode,
    'board-fit-margin-mil': state.boardFitMarginMil,
    'board-corner-radius': state.boardCornerRadius,
    'pcb-thermal-via': state.thermalViaMode,
    'thermal-vias-per-pad': state.thermalViasPerPad,
    'designator-align': state.designatorAlignMode,
    'bom-quote': state.bomQuoteMode,
    'bom-quote-timeout': state.bomQuoteTimeoutMs,
    'bom-quote-concurrency': state.bomQuoteConcurrency,
    'bom-quote-alt': state.bomQuoteAlternatives === false ? 'off' : 'on',
    'pcb-routing-optimize': state.routingOptimizeMode,
    'routing-rewrites-per-run': state.maxRoutingRewrites,
    'pcb-layout-optimize': state.layoutOptimizeMode,
    'layout-suggestions-max': state.maxLayoutSuggestions,
    'layout-moves-max': state.maxLayoutMoves,
    'layout-max-displacement-mil': state.maxLayoutDisplacementMil,
    'routing-acute-allowance': state.routingAcuteAllowance
  };
  for (const spec of RUN_FLAG_SPECS) {
    if (!Object.prototype.hasOwnProperty.call(effectiveByFlag, spec.name)) continue;
    let raw = sources[spec.name];
    let source = 'flag';
    if (raw === undefined && Array.isArray(spec.env) && spec.env.length) {
      for (const envName of spec.env) {
        if (process.env[envName] !== undefined && process.env[envName] !== '') {
          raw = process.env[envName];
          source = 'env:' + envName;
          break;
        }
      }
    }
    if (raw === undefined) continue;
    const rawText = String(raw).trim();
    let reason = null;
    if (spec.kind === 'enum') {
      const accepted = FLAG_ENUM_ACCEPTED[spec.name] || (spec.values || []).map((v) => String(v).toLowerCase());
      if (!accepted.includes(rawText.toLowerCase())) reason = 'invalid-enum-fallback';
    } else if (spec.kind === 'number') {
      const n = Number(rawText);
      if (rawText === '' || !Number.isFinite(n)) reason = 'invalid-number-fallback';
      else if (spec.min !== undefined && n < spec.min) reason = 'number-clamped-min';
      else if (spec.max !== undefined && n > spec.max) reason = 'number-clamped-max';
    }
    if (reason) {
      adjustments.push({ flag: '--' + spec.name, raw: rawText, effective: effectiveByFlag[spec.name], reason, source });
    }
  }
  return adjustments;
}

// 2027-01-02：巡检快照完整性判定——空/假工程或关键采集失败时禁止输出后续修改建议（实际修改另有 plan.js projectId 门禁）。
function inspectSnapshotHealth(snapshot) {
  const reasons = [];
  const projectId = snapshot && snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null;
  if (!common.text(projectId)) reasons.push('缺少 projectId');
  const status = snapshot && snapshot.collectionStatus ? snapshot.collectionStatus : null;
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    reasons.push('缺少 collectionStatus 采集状态');
  } else {
    const check = (label, entry) => {
      if (!entry || typeof entry !== 'object' || entry.ok !== true) reasons.push(`${label} 采集失败`);
    };
    const pcbStatus = status.pcb && typeof status.pcb === 'object' ? status.pcb : {};
    check('原理图列表', status.schematics);
    check('原理图页面列表', status.schematicPages);
    check('PCB 列表', pcbStatus.pcbs);
    // 2027-01-02（第五轮 O6/NB-2）：snapshot 仅在存在 PCB 时采集 components/pads；
    // 合法纯原理图工程（无 PCB）不得被误判不健康，仅当 PCB 存在时要求两项采集成功。
    // itemCount 为 0/null/''/false/-1 等异常值时回退 snapshot.pcb.pcbs 实际长度，避免跳过真实 PCB 的校验。
    const pcbsOk = Boolean(pcbStatus.pcbs && pcbStatus.pcbs.ok === true);
    const pcbCount = pcbsOk ? Number(pcbStatus.pcbs.itemCount) : 0;
    const snapshotPcbCount = pcbsOk && Array.isArray(snapshot.pcb && snapshot.pcb.pcbs)
      ? snapshot.pcb.pcbs.length
      : 0;
    if ((Number.isFinite(pcbCount) && pcbCount > 0) || snapshotPcbCount > 0) {
      check('PCB 器件列表', pcbStatus.components);
      check('PCB 焊盘列表', pcbStatus.pads);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

function loadTitleBlockOptions(flags) {
  const f = flags || {};
  const options = {
    explicitRecords: [],
    explicitDefaults: {},
    explicitFilePath: null,
    calibration: null,
    calibrationFilePath: null,
    enableTemplateDerivation: jlc.boolFlag(f['title-block-template-derivation']),
    // 自主化（2026-12-29）：调用的大模型依据候选证据自主选定的行列方向约定。
    modelSelectedConvention: common.text(f['title-block-model-convention']) || null
  };
  const explicitFlag = f['title-block-geometry-file'];
  if (explicitFlag !== undefined) {
    if (explicitFlag === true || !common.text(explicitFlag)) {
      throw new Error('参数 --title-block-geometry-file 缺少有效值');
    }
    const file = path.resolve(String(explicitFlag));
    if (!fs.existsSync(file)) throw new Error(`显式标题栏几何文件不存在: ${file}`);
    let json;
    try {
      json = jlc.readJson(file);
    } catch (error) {
      throw new Error(`显式标题栏几何文件读取失败: ${jlc.errorText(error)}`);
    }
    const normalized = titleBlockLib.normalizeExplicitRecords(json);
    if (!normalized.ok) throw new Error(`显式标题栏几何文件格式错误: ${normalized.error}`);
    options.explicitRecords = normalized.records;
    options.explicitDefaults = normalized.defaults || {};
    options.explicitFilePath = file;
  }
  const calibrationFlag = f['title-block-calibration-file'];
  if (calibrationFlag !== undefined) {
    if (calibrationFlag === true || !common.text(calibrationFlag)) {
      throw new Error('参数 --title-block-calibration-file 缺少有效值');
    }
    const file = path.resolve(String(calibrationFlag));
    if (!fs.existsSync(file)) throw new Error(`标题栏校准文件不存在: ${file}`);
    let json;
    try {
      json = jlc.readJson(file);
    } catch (error) {
      throw new Error(`标题栏校准文件读取失败: ${jlc.errorText(error)}`);
    }
    const registry = titleBlockLib.readCalibrationRegistry(json);
    if (!registry.ok) throw new Error(`标题栏校准文件无效: ${registry.failureReasons.join('；')}`);
    options.calibration = registry;
    options.calibrationFilePath = file;
  } else {
    const builtin = titleBlockLib.loadBuiltinCalibration();
    if (builtin.ok) {
      options.calibration = builtin.calibration;
      options.calibrationFilePath = builtin.filePath;
    }
  }
  return options;
}

function snapshotOptions(state, label) {
  const tb = state.titleBlockOptions || {};
  return {
    projectInfo: state.projectInfo,
    cliInfo: state.cliInfo,
    label,
    runId: state.runId,
    forceNew: true,
    enableTitleBlockTemplateDerivation: tb.enableTemplateDerivation === true,
    titleBlockGeometryContext: {
      explicitRecords: tb.explicitRecords || [],
      explicitDefaults: tb.explicitDefaults || {},
      explicitFilePath: tb.explicitFilePath || null,
      calibration: tb.calibration || null,
      calibrationFilePath: tb.calibrationFilePath || null,
      modelSelectedConvention: tb.modelSelectedConvention || null
    }
  };
}

function listSubdirectories(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch (error) {
    return [];
  }
}

function discoverHistoryDirs(projectRoot) {
  const roots = [
    path.dirname(projectRoot),
    path.dirname(path.dirname(projectRoot))
  ].filter(Boolean);
  const found = [];
  for (const root of roots) {
    for (const dir of listSubdirectories(root)) {
      const base = path.basename(dir);
      if (!/^jlc-eda-live-/i.test(base)) continue;
      if (!fs.existsSync(path.join(dir, 'plan.json'))
        && !fs.existsSync(path.join(dir, 'before-fingerprint.json'))
        && !fs.existsSync(path.join(dir, 'result.json'))) continue;
      found.push(path.resolve(dir));
    }
  }
  return [...new Set(found)];
}

function discoverBackupDirs(projectRoot) {
  const backupRoot = path.join(path.dirname(projectRoot), '.jlc-eda-live-backups');
  const dirs = listSubdirectories(backupRoot).map((dir) => path.resolve(dir));
  return dirs.sort((left, right) => {
    const l = fs.statSync(left).mtimeMs;
    const r = fs.statSync(right).mtimeMs;
    return r - l;
  });
}

function readNewestBeforeFingerprint(historyDirs) {
  const candidates = [];
  for (const dir of historyDirs || []) {
    const file = path.join(dir, 'before-fingerprint.json');
    if (!fs.existsSync(file)) continue;
    try {
      const value = jlc.readJson(file);
      if (value && Array.isArray(value.files)) {
        candidates.push({
          file,
          fingerprint: value,
          mtimeMs: fs.statSync(file).mtimeMs
        });
      }
    } catch (error) {
      // 忽略损坏的历史指纹文件，由预检门禁记录。
    }
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return candidates[0] || null;
}

async function prepareStage(state, parsed) {
  state.currentStage = 'prepare';
  const flags = parsed.flags || {};
  if (!ALLOWED_MODES.has(state.mode)) {
    throw new Error(`不支持的模式: ${state.mode}；允许 inspect、modify、apply、preflight`);
  }
  const projectArg = parsed.args && parsed.args[0];
  if (!projectArg) {
    throw new Error('缺少工程路径参数');
  }

  const outFlag = flagString(flags, 'out');
  const reportFlag = flagString(flags, 'report');
  state.projectInfo = jlc.projectPaths(projectArg);
  if (outFlag) {
    state.artifactsDir = path.resolve(outFlag);
    if (fs.existsSync(state.artifactsDir) && !fs.statSync(state.artifactsDir).isDirectory()) {
      throw new Error(`--out 指向的已存在路径不是目录: ${state.artifactsDir}`);
    }
  } else {
    state.artifactsDir = jlc.runDir(state.projectInfo.name, state.mode);
  }
  state.artifactsDir = common.ensureDirectory(state.artifactsDir);

  state.titleBlockOptions = loadTitleBlockOptions(flags);
  const backupFlag = flagString(flags, 'backup');
  state.backupDir = backupFlag ? path.resolve(backupFlag) : null;
  state.historyDirs = splitListFlag(flags['history-dir'] !== undefined ? flags['history-dir'] : flags['history-artifacts'])
    .map((dir) => path.resolve(dir));

  const keepHistory = jlc.boolFlag(flags['keep-history']);
  state.repairExistingFrames = jlc.boolFlag(flags['repair-existing-frames']);
  // 单次运行最多生成/执行的 pcb.move_component 丝印逃逸动作数。
  // CLI 桥单次 invoke 预算约 360s，每个器件移动都伴随 clearRouting+autoRouting+DRC 重事务，
  // 默认 1 个/轮最稳；剩余分组写入 silk-residual-deferred，由调用的大模型重跑续做（每轮基于新快照重算）。
  // 可用 --silk-moves-per-run <1..40> 或环境变量 JLC_SILK_MOVES_PER_RUN 调整（apply 超时随动作数自适应到上限 30 分钟）。
  const silkMovesRaw = flags['silk-moves-per-run'] !== undefined
    ? flags['silk-moves-per-run']
    : process.env.JLC_SILK_MOVES_PER_RUN;
  const silkMovesParsed = Number.parseInt(silkMovesRaw, 10);
  state.maxSilkMovesPerRun = Number.isFinite(silkMovesParsed)
    ? Math.min(40, Math.max(0, silkMovesParsed))
    : 1;
  state.silkMovesExplicit = silkMovesRaw !== undefined;
  // 2026-12-30：PCB 全局重布局策略与大模型布局计划。
  // --pcb-relayout auto(默认，仅输出升级清单)/native(原生 autoLayout 盲排，显式授权)/off；
  // --pcb-layout-plan <jlc-eda-live/pcb-layout-plan/v1.json>（大模型布局坐标，优先于 native）；
  // --sch-layout-plan <jlc-eda-live/sch-layout-plan/v1.json>（连线保持式原理图批量布局）；
  // --sch-grid-align（显式启用原理图 100mil 网格吸附，默认关闭）。
  state.pcbRelayoutMode = flagString(flags, 'pcb-relayout')
    || process.env.JLC_PCB_RELAYOUT
    || 'auto';
  state.pcbLayoutPlanPath = flagString(flags, 'pcb-layout-plan') || process.env.JLC_PCB_LAYOUT_PLAN || null;
  state.schLayoutPlanPath = flagString(flags, 'sch-layout-plan') || null;
  state.schGridAlign = jlc.boolFlag(flags['sch-grid-align']) || jlc.boolFlag(process.env.JLC_SCH_GRID_ALIGN);
  state.pcbLayoutPlan = null;
  state.schLayoutPlan = null;
  if (state.pcbLayoutPlanPath) {
    const planFile = path.resolve(state.pcbLayoutPlanPath);
    if (!fs.existsSync(planFile)) throw new Error(`PCB 布局计划文件不存在: ${planFile}`);
    const loaded = planLib.normalizeLayoutPlanFile(jlc.readJson(planFile), 'pcb');
    if (loaded.errors.length) throw new Error('PCB 布局计划校验失败: ' + loaded.errors.join('；'));
    state.pcbLayoutPlan = loaded.plan;
  }
  if (state.schLayoutPlanPath) {
    const planFile = path.resolve(state.schLayoutPlanPath);
    if (!fs.existsSync(planFile)) throw new Error(`原理图布局计划文件不存在: ${planFile}`);
    const loaded = planLib.normalizeLayoutPlanFile(jlc.readJson(planFile), 'sch');
    if (loaded.errors.length) throw new Error('原理图布局计划校验失败: ' + loaded.errors.join('；'));
    state.schLayoutPlan = loaded.plan;
  }
  // 全局重布局运行聚焦于整板事务：除非显式指定每轮移动数，否则不再叠加单器件逃逸（避免重复重布线）。
  if ((state.pcbRelayoutMode === 'native' || state.pcbLayoutPlan) && !state.silkMovesExplicit) {
    state.maxSilkMovesPerRun = 0;
  }
  // 2026-12-30：铺铜条件判断与受控自动铺铜。
  // 默认 advise（auto 同义）：只在 plan.copperPourAdvice/skipped 与报告输出判断结论和启用命令，不写入；
  // --pcb-copper-pour on（或 JLC_PCB_COPPER_POUR=on）：硬条件全满足时生成并执行 pcb.add_copper_pour；
  // off：不输出建议。--copper-pour-net（默认 GND，none=无网络）、--copper-pour-layers（默认 1,2）、
  // --copper-pour-inset-mil（矩形兜底轮廓内缩，默认 20；板框多边形源优先时不内缩）。
  state.copperPourMode = planLib.normalizeCopperPourMode(
    flagString(flags, 'pcb-copper-pour') || process.env.JLC_PCB_COPPER_POUR || 'advise'
  );
  state.copperPourNet = flagString(flags, 'copper-pour-net')
    || process.env.JLC_COPPER_POUR_NET
    || planLib.DEFAULT_COPPER_POUR_NET;
  const copperLayersRaw = flagString(flags, 'copper-pour-layers')
    || process.env.JLC_COPPER_POUR_LAYERS
    || '1,2';
  try {
    state.copperPourLayers = planLib.normalizeCopperPourLayers(copperLayersRaw);
  } catch (error) {
    throw new Error(error && error.message || String(error));
  }
  const copperInsetParsed = Number.parseFloat(flagString(flags, 'copper-pour-inset-mil') || '20');
  state.copperPourInsetMil = Number.isFinite(copperInsetParsed) && copperInsetParsed >= 0
    ? copperInsetParsed
    : planLib.DEFAULT_COPPER_POUR_INSET_MIL;
  // 2027-01-01：板框适配（外缘留白收缩+圆角+按新轮廓重建铺铜）与散热过孔。
  // 默认 advise 仅输出 boardFitAdvice/thermalViaAdvice 与建议项；显式 auto 才生成动作（均带 DRC 硬门禁与失败恢复）。
  state.boardFitMode = planLib.normalizeBoardFitMode(
    flagString(flags, 'pcb-board-fit') || process.env.JLC_PCB_BOARD_FIT || 'advise'
  );
  const boardFitMarginParsed = Number.parseFloat(flagString(flags, 'board-fit-margin-mil') || '50');
  state.boardFitMarginMil = Number.isFinite(boardFitMarginParsed) && boardFitMarginParsed >= 0
    ? Math.min(200, boardFitMarginParsed)
    : planLib.DEFAULT_BOARD_FIT_MARGIN_MIL;
  const boardCornerParsed = Number.parseFloat(flagString(flags, 'board-corner-radius') || '100');
  state.boardCornerRadius = Number.isFinite(boardCornerParsed) && boardCornerParsed >= 0
    ? Math.min(500, boardCornerParsed)
    : planLib.DEFAULT_BOARD_CORNER_RADIUS_MIL;
  state.thermalViaMode = planLib.normalizeThermalViaMode(
    flagString(flags, 'pcb-thermal-via') || process.env.JLC_PCB_THERMAL_VIA || 'advise'
  );
  const thermalPerPadParsed = Number.parseInt(flagString(flags, 'thermal-vias-per-pad') || '4', 10);
  state.thermalViasPerPad = Number.isFinite(thermalPerPadParsed)
    ? Math.min(9, Math.max(1, thermalPerPadParsed))
    : planLib.DEFAULT_THERMAL_VIAS_PER_PAD;
  // 2027-01-01：位号归属可读性自动归位（默认 auto：远离所属器件的位号在所属器件四周就近放置）。
  state.designatorAlignMode = planLib.normalizeDesignatorAlignMode(
    flagString(flags, 'designator-align') || process.env.JLC_DESIGNATOR_ALIGN || 'auto'
  );
  // 2027-01-01：走线整洁度自动精简（默认 advise 仅输出建议与候选清单；显式 auto 才生成删旧建新动作）。
  // 高影响重写动作遵循项目惯例默认建议模式，自动执行须由用户/调用方显式传 --pcb-routing-optimize auto。
  state.routingOptimizeMode = routingOpt.normalizeRoutingOptimizeMode(
    flagString(flags, 'pcb-routing-optimize') || process.env.JLC_PCB_ROUTING_OPTIMIZE || 'advise'
  );
  const rewritesRaw = flagString(flags, 'routing-rewrites-per-run') || process.env.JLC_ROUTING_REWRITES_PER_RUN || '12';
  const rewritesParsed = Number.parseInt(rewritesRaw, 10);
  state.maxRoutingRewrites = Number.isFinite(rewritesParsed) ? Math.min(40, Math.max(0, rewritesParsed)) : 12;
  // 2027-01-01：路由感知布局建议（默认 advise 仅输出建议+pcb-layout-suggestion.json；显式 auto/on 才生成受控 apply_layout_plan）。
  state.layoutOptimizeMode = routingOpt.normalizeLayoutOptimizeMode(
    flagString(flags, 'pcb-layout-optimize') || process.env.JLC_PCB_LAYOUT_OPTIMIZE || 'advise'
  );
  const layoutSugParsed = Number.parseInt(flagString(flags, 'layout-suggestions-max') || '12', 10);
  state.maxLayoutSuggestions = Number.isFinite(layoutSugParsed) ? Math.min(40, Math.max(1, layoutSugParsed)) : 12;
  const layoutMovesParsed = Number.parseInt(flagString(flags, 'layout-moves-max') || '8', 10);
  state.maxLayoutMoves = Number.isFinite(layoutMovesParsed) ? Math.min(30, Math.max(1, layoutMovesParsed)) : 8;
  const layoutDispParsed = Number.parseFloat(flagString(flags, 'layout-max-displacement-mil') || '200');
  state.maxLayoutDisplacementMil = Number.isFinite(layoutDispParsed) && layoutDispParsed >= 10
    ? Math.min(1000, layoutDispParsed)
    : routingOpt.DEFAULT_MAX_DISPLACEMENT_MIL;
  // 2027-01-01：重布线锐角质量门禁默认允许新增 0 个；只有用户显式授权时才可放宽（范围 0..20，写入动作参数与回读证据）。
  // 2027-01-02：统一复用 plan.js 的 normalizeRoutingAcuteAllowance，避免与 parseInt 口径不一致（如 '5abc'）。
  state.routingAcuteAllowance = planLib.normalizeRoutingAcuteAllowance(
    flagString(flags, 'routing-acute-allowance') || process.env.JLC_ROUTING_ACUTE_ALLOWANCE || '0'
  );
  if ((state.layoutOptimizeMode === 'on' || state.layoutOptimizeMode === 'auto') && !state.silkMovesExplicit) {
    state.maxSilkMovesPerRun = 0;
  }
  // 2027-01-01：BOM 物料价格/库存对比与最优搭配（只读查询；默认 online，可 file 离线输入或 off 关闭）。
  const bomQuoteFlag = flagString(flags, 'bom-quote') || process.env.JLC_BOM_QUOTE || 'online';
  state.bomQuoteMode = bomQuoteLib.normalizeBomQuoteMode(bomQuoteFlag);
  const bomQuoteFileFlag = flagString(flags, 'bom-quote-file') || process.env.JLC_BOM_QUOTE_FILE || null;
  state.bomQuoteFile = bomQuoteFileFlag ? path.resolve(bomQuoteFileFlag) : null;
  if (state.bomQuoteFile && !fs.existsSync(state.bomQuoteFile)) {
    throw new Error(`BOM 报价输入文件不存在: ${state.bomQuoteFile}`);
  }
  if (state.bomQuoteMode === 'file' && !state.bomQuoteFile) {
    throw new Error('--bom-quote file 必须同时提供 --bom-quote-file <json>');
  }
  const bomQuoteTimeoutParsed = Number.parseInt(flagString(flags, 'bom-quote-timeout') || '8000', 10);
  state.bomQuoteTimeoutMs = Number.isFinite(bomQuoteTimeoutParsed) && bomQuoteTimeoutParsed >= 1000
    ? bomQuoteTimeoutParsed
    : 8000;
  const bomQuoteConcParsed = Number.parseInt(flagString(flags, 'bom-quote-concurrency') || '3', 10);
  state.bomQuoteConcurrency = Number.isFinite(bomQuoteConcParsed) && bomQuoteConcParsed >= 1
    ? Math.min(8, bomQuoteConcParsed)
    : 3;
  state.bomQuoteAlternatives = bomQuoteAlternativesEnabled(flags);
  // 2027-01-02：显式传入但被保守归一/钳制的参数记录为证据，避免调用方误以为原始值已生效。
  state.flagAdjustments = collectFlagAdjustments(state, flags);
  // 全自动闭环：始终加载本目录、显式历史目录与自动发现的历史运行目录中的可信旧框创建记录，
  // 由计划阶段依据来源闭环证据决定是否自动启用受控修复（仅删除可信旧技能框，永不删未知/手绘框）。
  const discoveredHistory = discoverHistoryDirs(state.projectInfo.projectRoot);
  state.trustedRoots = [...new Set([
    state.artifactsDir,
    ...state.historyDirs,
    ...discoveredHistory
  ].map((dir) => path.resolve(dir)))];
  state.trustedFrames = planLib.loadTrustedSchematicFrames(state.trustedRoots);
  if (keepHistory) {
    const historyDir = path.join(state.artifactsDir, 'history', `${jlc.stamp()}-${process.pid}`);
    for (const name of [
      'report.md', 'result.json', 'plan.json', 'apply-result.json', 'readback.json',
      'before-snapshot.json', 'after-snapshot.json', 'before-audit.json', 'after-audit.json',
      'before-fingerprint.json', 'after-fingerprint.json', 'preflight.json'
    ]) {
      const source = path.join(state.artifactsDir, name);
      if (!fs.existsSync(source)) continue;
      fs.mkdirSync(historyDir, { recursive: true });
      fs.copyFileSync(source, path.join(historyDir, name));
    }
  }
  // 复用固定产物目录：清理上次运行留下的中间文件，但保留上一份完整报告直到本次原子覆盖。
  for (const name of [
    'before-fingerprint.json',
    'after-fingerprint.json',
    'before-snapshot.json',
    'after-snapshot.json',
    'before-audit.json',
    'after-audit.json',
    'bom-quote.json',
    'plan.json',
    'apply-result.json',
    'readback.json',
    'preflight.json'
  ]) {
    const stale = path.join(state.artifactsDir, name);
    if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
  }

  const requestedReport = reportFlag
    ? path.resolve(reportFlag)
    : path.join(state.artifactsDir, 'report.md');
  state.reportPath = reportLib.uniqueMarkdownPath(requestedReport);
  state.cliInfo = jlc.requireCli({ cli: flags.cli });
}

// 2027-01-01：BOM 物料价格/库存对比与最优搭配采集（只读；网络失败不阻断主流程，证据写入 bom-quote.json）。
async function collectBomQuoteStage(state) {
  let result;
  try {
    result = await bomQuoteLib.collectBomQuote({
      snapshot: state.beforeSnapshot,
      options: {
        bomQuoteMode: state.bomQuoteMode,
        bomQuoteFile: state.bomQuoteFile,
        bomQuoteTimeoutMs: state.bomQuoteTimeoutMs,
        bomQuoteConcurrency: state.bomQuoteConcurrency,
        bomQuoteAlternatives: state.bomQuoteAlternatives
      }
    });
  } catch (error) {
    const message = jlc.errorText(error);
    result = {
      schema: bomQuoteLib.BOM_QUOTE_SCHEMA,
      generatedAt: jlc.localIso(),
      source: state.bomQuoteMode,
      currency: bomQuoteLib.QUOTE_CURRENCY,
      status: 'error',
      error: message,
      warnings: [message],
      priceSourceNote: null,
      items: [],
      summary: {
        rowCount: 0,
        totalQuantity: 0,
        quotedCount: 0,
        unknownCount: 0,
        outOfStockCount: 0,
        shortageCount: 0,
        keepCount: 0,
        replaceCount: 0,
        manualCount: 0,
        currentTotalUsd: null,
        recommendedTotalUsd: null,
        quotedCurrentSubtotalUsd: null,
        quotedRecommendedSubtotalUsd: null,
        savingsUsd: 0
      }
    };
  }
  state.bomQuote = result;
  writeArtifact(state, 'bomQuote', 'bom-quote.json', result);
}

async function runInspect(state) {
  await runStage(state, 'before-fingerprint', () => {
    state.beforeFingerprint = jlc.fingerprint(state.projectInfo);
    writeArtifact(state, 'beforeFingerprint', 'before-fingerprint.json', state.beforeFingerprint);
  });

  await runStage(state, 'snapshot', async () => {
    const snapshot = await snapshotLib.captureSnapshot(snapshotOptions(state, 'inspect-forced-new'));
    state.beforeSnapshot = snapshot;
    registerSession(state, 'snapshot', snapshot.meta && snapshot.meta.session);
    writeArtifact(state, 'beforeSnapshot', 'before-snapshot.json', snapshot);
    assertFreshSnapshotSession(snapshot.meta && snapshot.meta.session, '巡检快照');
  });

  const health = inspectSnapshotHealth(state.beforeSnapshot);
  if (!health.ok) {
    markFailure(state, 'inspect', new Error('巡检快照不完整（' + health.reasons.join('；') + '），工程可能为空或损坏，已禁止输出后续修改建议；请确认工程文件完整、EDA CLI 正常后重试'));
    return;
  }

  await runStage(state, 'bom-quote', () => collectBomQuoteStage(state));

  await runStage(state, 'audit', () => {
    state.beforeAudit = auditLib.auditSnapshot(state.beforeSnapshot, { bomQuote: state.bomQuote });
    writeArtifact(state, 'beforeAudit', 'before-audit.json', state.beforeAudit);
  });

  await runStage(state, 'after-fingerprint', () => {
    state.afterFingerprint = jlc.fingerprint(state.projectInfo);
    writeArtifact(state, 'afterFingerprint', 'after-fingerprint.json', state.afterFingerprint);
    state.fingerprintDiff = jlc.diffFingerprints(
      state.beforeFingerprint,
      state.afterFingerprint
    );
    if (state.fingerprintDiff.anyChange) {
      throw new Error('只读巡检前后工程设计文件指纹发生变化');
    }
  });
}

function titleBlockGateSummary(snapshot) {
  const pages = snapshot && snapshot.schematic && Array.isArray(snapshot.schematic.pages)
    ? snapshot.schematic.pages
    : [];
  return pages.map((page) => {
    const geometry = page.titleBlockGeometry || {};
    return {
      schematicName: page.schematicName || null,
      pageName: page.name || null,
      pageUuid: page.uuid || null,
      showTitleBlock: page.showTitleBlock === true,
      status: page.titleBlockAvoidanceStatus || geometry.status || 'unknown',
      source: geometry.source || 'unresolved',
      reliable: geometry.reliable === true,
      confidence: geometry.confidence || null,
      box: geometry.box || null,
      candidateTitleBlockBox: geometry.candidateTitleBlockBox || null,
      candidateTitleBlockBoxes: geometry.candidateTitleBlockBoxes || [],
      pageIdentity: geometry.pageIdentity || null,
      template: geometry.template || null,
      placement: geometry.placement || null,
      failureReasons: geometry.failureReasons || [],
      derivation: geometry.derivation || null,
      evidenceDigest: geometry.evidenceDigest || null
    };
  });
}

function ruleByRuleId(audit, id) {
  if (!audit || !Array.isArray(audit.rules)) return null;
  const rule = audit.rules.find((item) => item && item.id === id);
  return rule ? { status: rule.status, metrics: rule.metrics || null, suggestion: rule.suggestion || null } : null;
}

// 全自动计划：默认路径优先；若存在失效既有模块框且全部既有矩形来源闭环（可信历史匹配、unknown=0），
// 自动升级为受控修复（仅删除可信旧技能框并重建），无需人工开关；来源不闭环时拒绝自动删除。
function buildPlanWithAutoRepair(state, overrides) {
  const opts = Object.assign({
    snapshot: state.beforeSnapshot || null,
    audit: state.beforeAudit || null,
    runId: state.runId,
    projectInfo: state.projectInfo,
    maxSilkMovesPerRun: state.maxSilkMovesPerRun,
    pcbRelayoutMode: state.pcbRelayoutMode,
    pcbLayoutPlan: state.pcbLayoutPlan,
    schLayoutPlan: state.schLayoutPlan,
    schGridAlign: state.schGridAlign === true,
    copperPourMode: state.copperPourMode,
    copperPourNet: state.copperPourNet,
    copperPourLayers: state.copperPourLayers,
    copperPourInsetMil: state.copperPourInsetMil,
    boardFitMode: state.boardFitMode,
    boardFitMarginMil: state.boardFitMarginMil,
    boardCornerRadius: state.boardCornerRadius,
    thermalViaMode: state.thermalViaMode,
    thermalViasPerPad: state.thermalViasPerPad,
    designatorAlignMode: state.designatorAlignMode,
    routingOptimizeMode: state.routingOptimizeMode,
    maxRoutingRewrites: state.maxRoutingRewrites,
    routingClearanceMil: state.routingClearanceMil,
    layoutOptimizeMode: state.layoutOptimizeMode,
    maxLayoutSuggestions: state.maxLayoutSuggestions,
    maxLayoutDisplacementMil: state.maxLayoutDisplacementMil,
    maxLayoutMoves: state.maxLayoutMoves,
    routingAcuteAllowance: state.routingAcuteAllowance
  }, overrides || {});
  const explicitRepair = state.repairExistingFrames === true || opts.repairExistingFrames === true;
  const baseRequest = Object.assign({}, opts, {
    repairExistingFrames: explicitRepair,
    trustedFrames: state.trustedFrames || [],
    trigger: explicitRepair ? '受控修复模式：删除可信旧技能框后重建模块分区' : '默认自动巡检整改'
  });
  let plan = planLib.buildPlan(baseRequest);
  const autoRepair = { applied: false, explicit: explicitRepair, reason: null, provenance: null };
  if (!explicitRepair) {
    const badFrameSkips = (plan.skipped || []).filter((item) => item
      && item.target === 'sch.add_rectangle'
      && item.evidence
      && item.evidence.existingFrameIssue);
    if (badFrameSkips.length > 0) {
      const prov = oldFrameProvenance.collectOldFrameProvenance({
        snapshot: baseRequest.snapshot,
        historyRoots: state.trustedRoots || [],
        // 复用 prepare 阶段已加载的可信旧框记录，避免再次全量扫描历史 JSON（行为不变）。
        trustedFrames: Array.isArray(state.trustedFrames) ? state.trustedFrames : undefined
      });
      autoRepair.provenance = {
        existingRectangleCount: prov.existingRectangleCount,
        trustedMatchedCount: prov.trustedMatchedCount,
        unknownCount: prov.unknownCount,
        trustedIdMismatchCount: prov.trustedIdMismatchCount,
        invalidCount: prov.invalidCount,
        repairAllowed: prov.repairAllowed
      };
      if (prov.repairAllowed === true && prov.trustedMatchedCount > 0) {
        autoRepair.applied = true;
        autoRepair.reason = `检测到 ${badFrameSkips.length} 个失效既有模块框；${prov.existingRectangleCount} 个既有矩形全部与可信历史创建记录一致（unknown=0, mismatch=0），自动启用受控修复：仅删除可信旧技能框并重建。`;
        plan = planLib.buildPlan(Object.assign({}, baseRequest, {
          repairExistingFrames: true,
          trigger: '自动受控修复：删除可信旧技能框后重建模块分区'
        }));
      } else {
        autoRepair.reason = `检测到 ${badFrameSkips.length} 个失效既有模块框，但存在来源不明或不匹配矩形（unknown=${prov.unknownCount}, mismatch=${prov.trustedIdMismatchCount}, invalid=${prov.invalidCount}），拒绝自动删除，保留为残余。`;
      }
    }
  }
  return { plan, autoRepair };
}

async function runPreflight(state) {
  // 预检为只读：复用 inspect 的强制新会话快照、审计与前后指纹核对。
  await runInspect(state);
  await runStage(state, 'preflight', () => {
    const projectRoot = state.projectInfo.projectRoot;
    const snapshot = state.beforeSnapshot;
    const historyDirs = state.historyDirs.length
      ? state.historyDirs
      : discoverHistoryDirs(projectRoot);
    const backupCandidates = discoverBackupDirs(projectRoot);
    const selectedBackup = state.backupDir || (backupCandidates[0] || null);
    const reference = readNewestBeforeFingerprint(historyDirs);
    let backupIntegrity;
    if (selectedBackup) {
      backupIntegrity = projectIntegrity.verifyBackup({
        backupDir: selectedBackup,
        projectDir: projectRoot,
        fingerprint: reference ? reference.fingerprint : null,
        fingerprintFile: reference ? reference.file : null
      });
    } else {
      backupIntegrity = {
        ok: false,
        backupDir: null,
        projectDir: projectRoot,
        failureReasons: ['backup-not-found']
      };
    }
    const provenance = oldFrameProvenance.collectOldFrameProvenance({
      snapshot,
      historyRoots: historyDirs
    });
    let planPreview;
    try {
      const built = buildPlanWithAutoRepair(state, { snapshot, audit: state.beforeAudit });
      const plan = built.plan;
      state.autoRepair = built.autoRepair;
      const validationErrors = planLib.validatePlan(plan, snapshot);
      const actions = Array.isArray(plan.actions) ? plan.actions : [];
      const actionTypes = {};
      for (const action of actions) {
        const type = action && action.type || 'unknown';
        actionTypes[type] = (actionTypes[type] || 0) + 1;
      }
      const skipped = Array.isArray(plan.skipped) ? plan.skipped : [];
      const skippedSchTargets = skipped
        .filter((item) => item && /^sch\./.test(String(item.target || '')))
        .map((item) => ({
          target: item.target,
          reason: item.reason || null,
          title: item.evidence && item.evidence.title || null,
          issueType: item.evidence && item.evidence.issueType || null
        }));
      // 残余项：模块内容包围盒与标题栏角部真实几何重叠（矩形无法无冲突包围），保留为已知残余而非阻塞；
      // 以及重复说明文本（sch.add_text 已存在相同文本）跳过。
      const residualModuleFrameConflicts = skippedSchTargets.filter((item) => item.issueType === 'module-frame-conflict');
      const criticalSkippedSchTargets = skippedSchTargets.filter((item) => item.issueType !== 'module-frame-conflict' && item.target !== 'sch.add_text');
      planPreview = {
        ok: validationErrors.length === 0,
        error: null,
        validationErrors,
        planRunId: plan.meta && plan.meta.runId || null,
        autoRepair: built.autoRepair,
        actionCount: actions.length,
        actionTypes,
        actionIds: actions.map((action) => ({
          id: action.id || null,
          type: action.type || null,
          primitiveId: action.params && action.params.primitiveId || action.target && action.target.primitiveId || null
        })),
        skippedCount: skipped.length,
        skippedSchTargets,
        residualModuleFrameConflicts,
        criticalSkippedSchTargets,
        moduleLayout: Array.isArray(plan.moduleLayout)
          ? plan.moduleLayout.map((item) => ({
            module: item.module || null,
            layoutStatus: item.layoutStatus || null,
            selectedFrame: item.selectedFrame ? item.selectedFrame.id || null : null
          }))
          : []
      };
    } catch (error) {
      planPreview = {
        ok: false,
        error: jlc.errorText(error),
        validationErrors: [],
        autoRepair: null,
        actionCount: 0,
        actionTypes: {},
        skippedCount: 0,
        skippedSchTargets: [],
        residualModuleFrameConflicts: [],
        criticalSkippedSchTargets: [],
        moduleLayout: []
      };
    }
    const titleBlockPages = titleBlockGateSummary(snapshot);
    const titleBlockOk = titleBlockPages.length > 0
      && titleBlockPages.every((page) => page.status === 'ready' || page.status === 'not_applicable');
    const drift = state.fingerprintDiff || { anyChange: false, changed: [], added: [], removed: [] };
    const gates = [
      {
        id: 'project-identity-and-fingerprint-stable',
        ok: Boolean(snapshot.meta.project.projectId) && drift.anyChange !== true,
        detail: drift.anyChange
          ? '只读预检前后工程指纹发生变化'
          : (snapshot.meta.project.projectId ? `projectId=${snapshot.meta.project.projectId}，指纹稳定` : '缺少 projectId')
      },
      {
        id: 'backup-verified',
        ok: backupIntegrity.ok === true,
        detail: backupIntegrity.ok
          ? `备份 ${backupIntegrity.backupDir} 与工程及旧运行前指纹一致`
          : `备份校验未通过: ${(backupIntegrity.failureReasons || []).join('、')}`
      },
      {
        id: 'title-block-ready',
        ok: titleBlockOk,
        detail: titleBlockOk
          ? '所有页面标题栏几何为 ready 或 not_applicable'
          : '存在标题栏 manual/blocked 页面：需提供经源哈希校验的显式 BBox、命中内置/外部校准规则或由调用方大模型选定候选约定'
      },
      {
        id: 'old-frame-provenance-closed-or-clean',
        ok: provenance.repairAllowed === true,
        detail: provenance.repairAllowed
          ? `既有矩形 ${provenance.existingRectangleCount} 个，未知框 0（可信匹配 ${provenance.trustedMatchedCount}）；旧框来源闭环成立，可自主启用 sch.remove_rectangle 重建`
          : `存在来源不明或不匹配矩形: unknown=${provenance.unknownCount}, mismatch=${provenance.trustedIdMismatchCount}, invalid=${provenance.invalidCount}；若备份已验证，大模型可自主选择从干净备份恢复到隔离副本重跑路径`
      },
      {
        id: 'plan-valid',
        ok: planPreview.ok === true,
        detail: planPreview.ok
          ? `计划动作 ${planPreview.actionCount} 个（${JSON.stringify(planPreview.actionTypes)}）`
          : (planPreview.error || (planPreview.validationErrors || []).join('；') || '计划无效')
      },
      {
        id: 'no-schematic-blocked-actions',
        ok: planPreview.criticalSkippedSchTargets.length === 0,
        detail: planPreview.criticalSkippedSchTargets.length === 0
          ? (planPreview.residualModuleFrameConflicts.length > 0
            ? `无关键阻塞；残余 ${planPreview.residualModuleFrameConflicts.length} 个模块框几何冲突（module-frame-conflict：内容包围盒与标题栏角部重叠，保留自动报告）`
            : '无原理图动作阻塞/跳过')
          : `存在 ${planPreview.criticalSkippedSchTargets.length} 个关键原理图动作阻塞/跳过：${planPreview.criticalSkippedSchTargets.map((item) => `${item.title || item.target}(${item.issueType || item.reason || 'unknown'})`).join('；')}`
      }
    ];
    state.preflight = {
      schema: 'jlc-eda-live/preflight/v1',
      generatedAt: jlc.localIso(),
      mode: state.mode,
      project: {
        name: state.projectInfo.name,
        root: projectRoot,
        index: state.projectInfo.projectIndex,
        projectId: snapshot.meta.project.projectId || null
      },
      fingerprintSummary: {
        anyChange: drift.anyChange === true,
        changed: drift.changed || [],
        added: drift.added || [],
        removed: drift.removed || []
      },
      backup: {
        selected: backupIntegrity.backupDir || null,
        candidates: backupCandidates,
        referenceFingerprintFile: reference ? reference.file : null,
        integrity: backupIntegrity
      },
      historyDirs,
      titleBlock: {
        enableTemplateDerivation: Boolean(state.titleBlockOptions && state.titleBlockOptions.enableTemplateDerivation),
        explicitFile: state.titleBlockOptions && state.titleBlockOptions.explicitFilePath || null,
        calibrationFile: state.titleBlockOptions && state.titleBlockOptions.calibrationFilePath || null,
        pages: titleBlockPages,
        modelDecision: '脚本输出全部候选证据（页面内外/偏差/变换后 BBox），由调用的大模型依据证据自主选定 modelSelectedConvention；不再要求人工显式确认文件作为 ready 前置。'
      },
      oldFrameProvenance: provenance,
      // 旧框来源自主路径：闭环成立即自主启用重建；无法闭环时自主选择从已验证干净备份恢复到隔离副本重跑。
      oldFrameAutonomousPath: provenance.repairAllowed === true
        ? 'provenance-closed: 自主启用 sch.remove_rectangle 重建模块框'
        : (backupIntegrity.ok === true
          ? 'provenance-open-with-verified-backup: 自主从已验证备份恢复到隔离副本重跑模块分区重建'
          : 'provenance-open-no-verified-backup: 保留现状，标记为已知残余，不删除来源不明矩形'),
      planPreview,
      autoRepair: planPreview.autoRepair || null,
      residualModuleFrameConflicts: planPreview.residualModuleFrameConflicts || [],
      knownResidualRisks: {
        silk: ruleByRuleId(state.beforeAudit, 'pcb_silk_no_overlap'),
        drc: ruleByRuleId(state.beforeAudit, 'pcb_drc'),
        copperClearance: ruleByRuleId(state.beforeAudit, 'pcb_copper_clearance')
      },
      gates,
      readyForRealExecution: gates.every((gate) => gate.ok === true)
    };
    writeArtifact(state, 'preflight', 'preflight.json', state.preflight);
  });
}

// 2026-12-30：生成供调用技能的大模型使用的 PCB 布局清单（全局重布局的“布局思考”输入）。
// 坐标单位 mil；输出 jlc-eda-live/layout-manifest/v1，大模型据此产出 pcb-layout-plan/v1 并经 --pcb-layout-plan 回灌。
function buildLayoutManifest(state, plan) {
  const snapshot = state.beforeSnapshot;
  const audit = state.beforeAudit;
  const pcb = snapshot && snapshot.pcb || {};
  const silkRule = audit && (audit.rules || []).find((r) => r.id === 'pcb_silk_no_overlap');
  const metrics = silkRule && silkRule.metrics || {};
  const padByComponent = new Map();
  for (const pad of pcb.pads || []) {
    const owner = common.text(pad.componentId || (pad.Pad && pad.componentId));
    if (!owner) continue;
    if (!padByComponent.has(owner)) padByComponent.set(owner, []);
    padByComponent.get(owner).push({
      number: pad.PadNumber,
      x: pad.X, y: pad.Y,
      net: pad.Net || null,
      layer: pad.Layer
    });
  }
  const components = (pcb.components || []).map((c) => {
    const id = common.text(c.PrimitiveId);
    const designator = common.text(c.Designator);
    const isConnector = /^(J|CN|P|USB)\d+/i.test(designator) || /TYPE-C|USB|CONNECTOR|TERMINAL/i.test(common.text(c.Footprint && (c.Footprint.Name || c.Footprint)));
    const isSwitch = /^SW\d+/i.test(designator);
    return {
      primitiveId: id,
      designator,
      footprint: common.text(c.Footprint && (c.Footprint.Name || c.Footprint)) || common.text(c.Name),
      x: c.X, y: c.Y, rotation: c.Rotation, layer: c.Layer,
      locked: c.PrimitiveLock === true,
      mechanicalAnchor: isConnector || isSwitch,
      suggestedFixed: isConnector || isSwitch || c.PrimitiveLock === true,
      pads: (padByComponent.get(id) || []).slice(0, 40)
    };
  });
  // 2027-01-01：路由感知扩展——走线整洁度/绕行指标、异网走线穿越器件本体、可回灌布局建议。
  let routingSummary = null;
  let layoutAdvice = plan && plan.pcbLayoutAdvice ? plan.pcbLayoutAdvice : null;
  try {
    const routingAnalysis = routingOpt.analyzeRouting(pcb, { maxRewrites: 24 });
    routingSummary = {
      schema: routingAnalysis.schema,
      lineCount: routingAnalysis.lineCount,
      totalLength: routingAnalysis.totalLength,
      lowerBound: routingAnalysis.lowerBound,
      bendCounts: routingAnalysis.bendCounts,
      unnecessaryBendCount: routingAnalysis.unnecessaryBendCount,
      nonOctilinearSegmentCount: routingAnalysis.nonOctilinearSegmentCount,
      microSegmentCount: routingAnalysis.microSegmentCount,
      subchainCount: routingAnalysis.subchainCount,
      detourSamples: routingAnalysis.detourSamples.slice(0, 40),
      beautify: routingAnalysis.beautify,
      traceComponentInterference: routingAnalysis.interference
    };
    if (!layoutAdvice) {
      layoutAdvice = routingOpt.optimizeLayout(pcb, { maxSuggestions: 12 });
    }
  } catch (routingError) {
    routingSummary = { error: jlc.errorText(routingError) };
  }
  return {
    schema: 'jlc-eda-live/layout-manifest/v1',
    generatedAt: new Date().toISOString(),
    coordinateUnits: 'mil',
    boardBounds: pcb.boardBounds || null,
    componentCount: components.length,
    components,
    routing: routingSummary,
    routingOptimizeAdvice: plan && plan.routingBeautify || null,
    layoutAdvice,
    silk: {
      totalCollisionCount: metrics.totalCollisionCount ?? null,
      builtinLayoutResidualCount: metrics.builtinLayoutResidualCount ?? null,
      geometryResidual: metrics.silkBuiltinGeometryResidualCount ?? null,
      padResidual: metrics.silkBuiltinPadResidualCount ?? null,
      padPadRiskCount: metrics.padPadRiskCount ?? null,
      collisionGroups: Array.isArray(metrics.collisionGroups) ? metrics.collisionGroups.slice(0, 60) : [],
      residualOffenders: Array.isArray(metrics.residualOffenders) ? metrics.residualOffenders.slice(0, 80) : [],
      modelActionCandidates: Array.isArray(metrics.modelActionCandidates) ? metrics.modelActionCandidates.slice(0, 80) : []
    },
    escalation: {
      localMovesInPlan: (plan && plan.actions || []).filter((a) => a.type === 'pcb.move_component').length,
      nativeAutoLayoutWarning: 'pcb_Document.autoLayout 为无参数盲排，实测会移动/旋转 J1/J2/SW1 等机械锚点且可能使丝印碰撞增多；优先由大模型基于本清单产出锚点固定、按功能模块分组对齐的布局计划。',
      planSchema: 'jlc-eda-live/pcb-layout-plan/v1',
      planExample: {
        schema: 'jlc-eda-live/pcb-layout-plan/v1',
        fixedDesignators: ['J1', 'J2', 'SW1'],
        placements: [
          { designator: 'C1', x: 1067, y: 850, rotation: 0 }
        ]
      },
      execution: 'run.js <project.eprj3> --mode modify --pcb-layout-plan <file.json>；执行端 clearRouting→批量移动→autoRouting→DRC=0 硬门禁，失败自动回滚。'
    }
  };
}

async function runModify(state) {
  await runStage(state, 'backup', () => {
    state.backup = jlc.createBackup(state.projectInfo);
  });

  await runStage(state, 'before-fingerprint', () => {
    state.beforeFingerprint = jlc.fingerprint(state.projectInfo);
    writeArtifact(state, 'beforeFingerprint', 'before-fingerprint.json', state.beforeFingerprint);
  });

  await runStage(state, 'before-snapshot', async () => {
    const snapshot = await snapshotLib.captureSnapshot(snapshotOptions(state, 'modify-before-forced-new'));
    state.beforeSnapshot = snapshot;
    registerSession(state, 'before-snapshot', snapshot.meta && snapshot.meta.session);
    writeArtifact(state, 'beforeSnapshot', 'before-snapshot.json', snapshot);
    assertFreshSnapshotSession(snapshot.meta && snapshot.meta.session, '修改前快照');
  });

  await runStage(state, 'bom-quote', () => collectBomQuoteStage(state));

  await runStage(state, 'before-audit', () => {
    state.beforeAudit = auditLib.auditSnapshot(state.beforeSnapshot, { bomQuote: state.bomQuote });
    writeArtifact(state, 'beforeAudit', 'before-audit.json', state.beforeAudit);
  });

  await runStage(state, 'plan', () => {
    const built = buildPlanWithAutoRepair(state, {});
    const plan = built.plan;
    state.autoRepair = built.autoRepair;
    state.plan = plan;
    writeArtifact(state, 'autoRepair', 'auto-repair.json', built.autoRepair);
    writeArtifact(state, 'plan', 'plan.json', plan);
    // 始终输出布局清单：密集残余/全局重布局时作为调用大模型的布局思考输入。
    try {
      state.layoutManifest = buildLayoutManifest(state, plan);
      writeArtifact(state, 'layoutManifest', 'layout-manifest.json', state.layoutManifest);
      if (plan.pcbLayoutAdvice && plan.pcbLayoutAdvice.suggestionCount > 0) {
        writeArtifact(state, 'layoutSuggestion', 'pcb-layout-suggestion.json', routingOpt.layoutSuggestionToPlan(plan.pcbLayoutAdvice));
      }
    } catch (manifestError) {
      state.layoutManifest = null;
    }
    const errors = planLib.validatePlan(plan, state.beforeSnapshot);
    if (errors.length) throw new Error(errors.join('；'));
  });

  await executeAndVerifyModification(state);
}

async function loadExternalPlanAndBaseline(state, parsed) {
  const flags = parsed.flags || {};
  const planArg = flagString(flags, 'plan');
  const baselineArg = flagString(flags, 'baseline');
  if (!planArg || !baselineArg) {
    throw new Error('apply 模式必须同时提供 --plan <plan.json> 和 --baseline <snapshot.json>');
  }
  const planPath = path.resolve(planArg);
  const baselinePath = path.resolve(baselineArg);
  if (!fs.existsSync(planPath)) throw new Error(`计划文件不存在: ${planPath}`);
  if (!fs.existsSync(baselinePath)) throw new Error(`基线快照不存在: ${baselinePath}`);
  const plan = jlc.readJson(planPath);
  const baseline = jlc.readJson(baselinePath);
  state.plan = plan;
  state.beforeSnapshot = baseline;
  writeArtifact(state, 'beforeSnapshot', 'before-snapshot.json', baseline);
  writeArtifact(state, 'plan', 'plan.json', plan);
  const errors = planLib.validatePlan(plan, baseline);
  if (errors.length) throw new Error(errors.join('；'));
}

async function runApply(state, parsed) {
  await runStage(state, 'plan', () => loadExternalPlanAndBaseline(state, parsed));
  await runStage(state, 'bom-quote', () => collectBomQuoteStage(state));
  await runStage(state, 'before-audit', () => {
    state.beforeAudit = auditLib.auditSnapshot(state.beforeSnapshot, { bomQuote: state.bomQuote });
    writeArtifact(state, 'beforeAudit', 'before-audit.json', state.beforeAudit);
  });
  await runStage(state, 'backup', () => {
    state.backup = jlc.createBackup(state.projectInfo);
  });
  await runStage(state, 'before-fingerprint', () => {
    state.beforeFingerprint = jlc.fingerprint(state.projectInfo);
    writeArtifact(state, 'beforeFingerprint', 'before-fingerprint.json', state.beforeFingerprint);
  });
  await executeAndVerifyModification(state);
}

async function executeAndVerifyModification(state) {
  await runStage(state, 'apply', () => {
    const result = applyLib.applyPlan({
      cliInfo: state.cliInfo,
      projectInfo: state.projectInfo,
      plan: state.plan,
      baselineSnapshot: state.beforeSnapshot,
      runId: state.runId
    });
    state.applyResult = result;
    registerSession(state, 'apply', result.session);
    writeArtifact(state, 'applyResult', 'apply-result.json', result);
    if (!result.ok) {
      const details = result.error
        || (result.validationErrors || []).join('；')
        || 'applyPlan 返回 ok=false';
      throw new Error(details);
    }
  });

  await runStage(state, 'after-fingerprint', () => {
    state.afterFingerprint = jlc.fingerprint(state.projectInfo);
    writeArtifact(state, 'afterFingerprint', 'after-fingerprint.json', state.afterFingerprint);
    state.fingerprintDiff = jlc.diffFingerprints(
      state.beforeFingerprint,
      state.afterFingerprint
    );
    if ((state.plan.actions || []).length > 0 && !state.fingerprintDiff.anyChange) {
      throw new Error('实时修改已返回成功，但工程设计文件指纹未变化');
    }
  });

  await runStage(state, 'after-snapshot', async () => {
    const snapshot = await snapshotLib.captureSnapshot(snapshotOptions(state, 'modify-after-forced-new'));
    // 保存后页面源哈希会因本次受控写入变化：仅当标题栏结构证据完全一致时沿用生成时已校验几何。
    const beforePages = state.beforeSnapshot && state.beforeSnapshot.schematic && Array.isArray(state.beforeSnapshot.schematic.pages)
      ? state.beforeSnapshot.schematic.pages
      : [];
    const afterPages = snapshot.schematic && Array.isArray(snapshot.schematic.pages)
      ? snapshot.schematic.pages
      : [];
    for (const afterPage of afterPages) {
      const beforePage = beforePages.find((page) => (
        page && page.uuid === afterPage.uuid
        && page.schematicName === afterPage.schematicName
        && page.name === afterPage.name
      ));
      if (!beforePage) continue;
      titleBlockLib.carryValidatedGeometryAcrossSave(beforePage, afterPage);
    }
    state.afterSnapshot = snapshot;
    registerSession(state, 'after-snapshot', snapshot.meta && snapshot.meta.session);
    writeArtifact(state, 'afterSnapshot', 'after-snapshot.json', snapshot);
  });

  await runStage(state, 'after-audit', () => {
    state.afterAudit = auditLib.auditSnapshot(state.afterSnapshot, { bomQuote: state.bomQuote });
    writeArtifact(state, 'afterAudit', 'after-audit.json', state.afterAudit);
  });

  await runStage(state, 'readback', () => {
    const readback = evaluateReadback({
      plan: state.plan,
      baselineSnapshot: state.beforeSnapshot,
      applyResult: state.applyResult,
      afterSnapshot: state.afterSnapshot
    });
    state.readback = readback;
    writeArtifact(state, 'readback', 'readback.json', readback);
    if (!readback.ok) {
      throw new Error(readback.error || '强制新会话回读失败');
    }
  });
}

async function finalizeRun(state) {
  if (state.cliInfo) {
    state.currentStage = 'session-audit';
    try {
      const audit = auditFinalSessions(state.cliInfo, state.sessionRecords);
      state.finalSessionAudit = audit;
      state.createdSessionIds = audit.createdSessionIds || [];
      if (!audit.ok) {
        throw new Error(audit.error || 'CLI 会话残留审计失败');
      }
      state.completedStages.push('session-audit');
    } catch (error) {
      if (!state.finalSessionAudit) {
        state.finalSessionAudit = {
          ok: false,
          checkedAt: jlc.localIso(),
          listOk: false,
          createdSessionIds: [],
          remainingCreatedSessionIds: [],
          checkedSessions: [],
          error: jlc.errorText(error)
        };
      }
      markFailure(state, 'session-audit', error);
    }
  } else {
    state.finalSessionAudit = {
      ok: false,
      checkedAt: null,
      listOk: false,
      createdSessionIds: [],
      remainingCreatedSessionIds: [],
      checkedSessions: [],
      error: '未执行：CLI 未就绪'
    };
  }

  if (state.artifactsDir) {
    state.finishedAt = jlc.localIso();
    try {
      state.currentStage = state.failures.length === 0 ? 'complete' : 'report';
      const info = reportLib.writeReport(Object.assign({}, reportPayload(state), {
        reportPath: state.reportPath
      }));
      state.reportPath = info.path;
      state.reportWritten = true;
      state.completedStages.push('report');
      state.currentStage = 'complete';
    } catch (error) {
      state.currentStage = 'report';
      markFailure(state, 'report', error);
    }

    state.finishedAt = jlc.localIso();
    const summary = resultSummary(state);
    try {
      const resultPath = jlc.writeJson(
        path.join(state.artifactsDir, 'result.json'),
        summary
      );
      state.artifacts.result = resultPath;
    } catch (error) {
      markFailure(state, 'report', new Error('写入 result.json 失败: ' + jlc.errorText(error)));
    }
  }

  if (!state.finishedAt) state.finishedAt = jlc.localIso();
}

async function runPipeline(options) {
  const parsed = options.parsed || { args: options.args || [], flags: options.flags || {} };
  const mode = parsed.flags && parsed.flags.mode
    ? String(parsed.flags.mode)
    : 'modify';
  const runId = options.runId || `${jlc.stamp()}-${crypto.randomBytes(4).toString('hex')}`;
  const state = createState({ mode, runId });

  try {
    await runStage(state, 'prepare', () => prepareStage(state, parsed));
    if (state.mode === 'inspect') {
      await runInspect(state);
    } else if (state.mode === 'preflight') {
      await runPreflight(state);
    } else if (state.mode === 'modify') {
      await runModify(state);
    } else if (state.mode === 'apply') {
      await runApply(state, parsed);
    }
  } catch (error) {
    const stage = state.currentStage || 'unknown';
    markFailure(state, stage, error);
  }

  await finalizeRun(state);
  return state;
}

function publicSummary(state) {
  const failure = firstFailure(state);
  return {
    ok: state.failures.length === 0,
    mode: state.mode,
    runId: state.runId,
    stage: outcomeStage(state),
    artifactsDir: state.artifactsDir,
    reportPath: state.reportPath,
    reportWritten: state.reportWritten,
    error: failure ? failure.message : null,
    flagAdjustments: state.flagAdjustments || [],
    nextSteps: computeNextSteps(state)
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const parsed = jlc.parseArgs(argv);
  if ((parsed.args || []).includes('-h')) parsed.flags.help = true;
  const cli = validateRunCli(parsed);
  if (cli.capabilities) {
    process.stdout.write(`${JSON.stringify(buildCapabilities(), null, 2)}\n`);
    return;
  }
  if (cli.help) {
    process.stdout.write(`${RUN_USAGE}\n`);
    return;
  }
  if (cli.errors.length) {
    process.stderr.write(`[jlc-eda-live] 参数错误: ${cli.errors.join('；')}\n${RUN_USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const state = await runPipeline({ parsed });
  process.stdout.write(`${JSON.stringify(publicSummary(state), null, 2)}\n`);
  if (state.failures.length) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = {
  RUN_SCHEMA,
  CAPABILITIES_SCHEMA,
  ALLOWED_MODES,
  RUN_FLAG_SPECS,
  RUN_FLAGS,
  RUN_USAGE,
  validateRunCli,
  buildCapabilities,
  computeNextSteps,
  canonicalJson,
  sameValue,
  evaluateReadback,
  auditFinalSessions,
  runPipeline,
  publicSummary,
  collectFlagAdjustments,
  bomQuoteAlternativesEnabled,
  inspectSnapshotHealth
};
