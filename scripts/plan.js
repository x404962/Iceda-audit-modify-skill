#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const jlc = require('./jlc');
const common = require('./common');
const routingOpt = require('./routing-opt');

const PLAN_SCHEMA = 'jlc-eda-live/plan/1';
const ALLOWED_ACTIONS = new Set([
  'sch.add_text',
  'sch.update_component_attribute',
  'sch.add_rectangle',
  'pcb.create_string',
  'pcb.modify_string',
  'pcb.modify_component',
  'pcb.modify_line',
  'pcb.create_via',
  'pcb.create_line',
  'pcb.modify_attribute',
  // 自主化（2026-12-29）：丝印残余/焊盘重叠由大模型选定的受控动作。
  'pcb.move_component',
  'pcb.modify_silk',
  'pcb.swap_footprint',
  // 自主化（2026-12-29）：原理图器件网格对齐（默认关闭，显式 --sch-grid-align 启用；执行端连线联动）。
  'sch.move_component',
  // 2026-12-30：技能戳文本自愈（移位+刷新）、原理图连线保持式批量布局。
  'sch.modify_string',
  'sch.apply_layout',
  // 2026-12-30：PCB 全局重布局兜底（原生 autoLayout 或大模型布局计划），DRC=0 硬门禁+失败回滚。
  'pcb.auto_relayout',
  'pcb.apply_layout_plan',
  // 2026-12-30：条件判断后的受控自动铺铜（默认仅建议，--pcb-copper-pour on 才生成/执行）。
  'pcb.add_copper_pour',
  // 2027-01-01：走线整洁度自动精简（受控删旧段+建 45°/90° 更短更少弯新段，官方 DRC=0 硬门禁+失败回滚）。
  'pcb.beautify_routing',
  // 2027-01-01：保留布局的板框适配（外缘留白收缩+圆角，按新轮廓重建既有铺铜，DRC=0 硬门禁+失败恢复）。
  'pcb.modify_board_outline',
  // 2027-01-01：散热焊盘 GND 过孔阵列（按 pcb_heat_via 候选生成，DRC 增量门禁+失败回滚）。
  'pcb.add_thermal_vias'
]);

const ALLOWED_PARAM_FIELDS = Object.freeze({
  'sch.add_text': new Set([
    'projectId', 'schematicName', 'pageName', 'text', 'x', 'y', 'rotation'
  ]),
  'sch.update_component_attribute': new Set([
    'projectId', 'schematicName', 'pageName', 'primitiveId', 'key',
    'value', 'valueVisible', 'keyVisible', 'x', 'y', 'rotation'
  ]),
  'sch.add_rectangle': new Set([
    'projectId', 'schematicName', 'pageName', 'x', 'y', 'width', 'height',
    'rotation'
  ]),
  // 仅受控修复模式（plan.meta.repairExistingFrames===true 且 action.controlled===true）可用。
  'sch.remove_rectangle': new Set([
    'projectId', 'schematicName', 'pageName', 'primitiveId',
    'x', 'y', 'width', 'height', 'rotation'
  ]),
  // 自主化（2026-12-29）：原理图器件网格对齐参数。
  'sch.move_component': new Set([
    'projectId', 'schematicName', 'pageName', 'primitiveId',
    'x', 'y', 'rotation'
  ]),
  // 2026-12-30：既有原理图文本（技能戳）移位/刷新。
  'sch.modify_string': new Set([
    'projectId', 'schematicName', 'pageName', 'primitiveId',
    'x', 'y', 'content', 'rotation', 'controlled'
  ]),
  // 2026-12-30：原理图连线保持式批量布局；moves=[{primitiveId,x,y,rotation?}]。
  'sch.apply_layout': new Set([
    'projectId', 'schematicName', 'pageName', 'moves', 'controlled'
  ]),
  // 2026-12-30：PCB 全局重布局兜底动作参数。
  'pcb.auto_relayout': new Set([
    'engine', 'reroute', 'drcGate', 'maxDrcViolations', 'acuteAllowance', 'controlled'
  ]),
  'pcb.apply_layout_plan': new Set([
    'moves', 'fixedDesignators', 'reroute', 'drcGate', 'maxDrcViolations', 'acuteAllowance', 'controlled'
  ]),
  // 2026-12-30：铺铜定义（单层单网络；polygonSource 为板框多边形源数组，缺省时执行端实时取板框/内缩矩形）。
  'pcb.add_copper_pour': new Set([
    'net', 'layer', 'polygonSource', 'insetMil', 'pourName',
    'fillMethod', 'preserveSilos', 'priority', 'lineWidth',
    'rebuild', 'drcGate', 'maxDrcViolations', 'allowNoNet', 'controlled'
  ]),
  // 2027-01-01：走线精简（删旧有向线段集合 + 建 45°/90° 新折线；锚点/长度/弯折校验由 validatePlan 执行）。
  'pcb.beautify_routing': new Set([
    'net', 'layer', 'lineWidth', 'removeLineIds', 'createLines', 'anchors', 'controlled', 'junctionRepair'
  ]),
  // 2027-01-01：板框适配（收缩+圆角+既有铺铜按新轮廓重建；事务内 DRC=0 硬门禁+失败恢复）。
  'pcb.modify_board_outline': new Set([
    'controlled', 'outlinePrimitiveId', 'baselinePolygonSource', 'baselineBounds',
    'newPolygonSource', 'newBounds', 'lineWidth', 'requestedCornerRadius',
    'cornerRadius', 'shape', 'shrink', 'pours', 'rebuildPours', 'drcGate',
    'maxDrcViolations'
  ]),
  // 2027-01-01：散热焊盘过孔阵列（单焊盘内 GND 过孔组；事务内 DRC 增量门禁+失败回滚）。
  'pcb.add_thermal_vias': new Set([
    'controlled', 'net', 'padPrimitiveId', 'designator', 'padNumber',
    'vias', 'viaType', 'drcGate', 'maxDrcViolations'
  ]),
  'pcb.create_string': new Set([
    'layer', 'x', 'y', 'text', 'fontFamily', 'fontSize', 'lineWidth',
    'alignMode', 'rotation', 'reverse', 'expansion', 'mirror', 'primitiveLock'
  ]),
  'pcb.modify_string': new Set([
    'primitiveId', 'layer', 'x', 'y', 'text', 'fontFamily', 'fontSize',
    'lineWidth', 'alignMode', 'rotation', 'reverse', 'expansion', 'mirror',
    'primitiveLock'
  ]),
  'pcb.modify_component': new Set([
    'primitiveId', 'layer', 'x', 'y', 'rotation', 'primitiveLock',
    'addIntoBom', 'designator', 'name', 'uniqueId', 'manufacturer',
    'manufacturerId', 'supplier', 'supplierId', 'otherProperty'
  ]),
  'pcb.modify_line': new Set([
    'primitiveId', 'net', 'layer', 'startX', 'startY', 'endX', 'endY',
    'lineWidth', 'primitiveLock'
  ]),
  'pcb.create_via': new Set([
    'net', 'x', 'y', 'holeDiameter', 'diameter', 'viaType',
    'designRuleBlindViaName', 'solderMaskExpansion', 'primitiveLock'
  ]),
  'pcb.create_line': new Set([
    'net', 'layer', 'startX', 'startY', 'endX', 'endY', 'lineWidth',
    'primitiveLock'
  ]),
  'pcb.modify_attribute': new Set([
    'primitiveId', 'layer', 'x', 'y', 'key', 'value', 'keyVisible',
    'valueVisible', 'fontFamily', 'fontSize', 'lineWidth', 'alignMode',
    'rotation', 'reverse', 'expansion', 'mirror', 'primitiveLock'
  ]),
  // 自主化改造（2026-12-29）：丝印残余/焊盘重叠由大模型选定的受控动作。
  // 每个动作绑定稳定 primitiveId、基线几何与允许范围，仍走隔离副本碰撞检测+回读+指纹安全网。
  'pcb.move_component': new Set([
    'primitiveId', 'layer', 'x', 'y', 'rotation',
    'baselineX', 'baselineY', 'coordinateUnit', 'maxOffsetMm', 'maxOffsetUnits',
    'maxRotationDelta', 'keepoutProtection', 'acuteAllowance', 'controlled'
  ]),
  'pcb.modify_silk': new Set([
    'primitiveId', 'silkPrimitiveId', 'componentId', 'layer',
    'x', 'y', 'rotation', 'action', 'clipBox',
    'baselineBox', 'acuteAllowance', 'controlled'
  ]),
  'pcb.swap_footprint': new Set([
    'primitiveId', 'targetFootprintName', 'targetFootprintId',
    'baselineFootprintName', 'controlled'
  ])
});

const PCB_IMAGE_LAYERS = new Set([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13, 14, 56,
  ...Array.from({ length: 30 }, (_, index) => 15 + index),
  ...Array.from({ length: 30 }, (_, index) => 71 + index)
]);

const PCB_LINE_LAYERS = new Set([
  ...PCB_IMAGE_LAYERS,
  11
]);

const PCB_COMPONENT_LAYERS = new Set([1, 2]);
const PCB_DESIGNATOR_LAYERS = new Set([3, 4]);
const PCB_ALIGN_MODES = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]);
const PCB_VIA_TYPES = new Set([0, 1, 2]);
const RECTANGLE_ROTATIONS = new Set([0]);
const PCB_DESIGNATOR_SAFETY = 12;
const MAX_AUTOMATIC_DESIGNATOR_MOVES = 32;
// 2027-01-01：位号归属可读性（位号距所属器件本体超过 max(40, 字号) mil 判为远离/易误比对）。
const DESIGNATOR_ASSOCIATION_MIN_MARGIN = 40;
const DESIGNATOR_ASSOCIATION_MAX_MARGIN = 120;
const DESIGNATOR_ALIGN_SCHEMA = 'jlc-eda-live/designator-align/v1';

function normalizeDesignatorAlignMode(value) {
  const raw = common.text(value).toLowerCase();
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'no' || raw === 'disable') return 'off';
  if (raw === 'advise' || raw === 'plan' || raw === 'suggest' || raw === 'dry-run') return 'advise';
  return 'auto';
}
const SCHEMATIC_RECTANGLE_HARD_CLEARANCE = 2;
// 2026-12-30：受控自动铺铜。层号沿用技能实时口径：1=顶层铜、2=底层铜、11=板框。
const PCB_COPPER_LAYERS = new Set([1, 2]);
const PCB_COPPER_FILL_METHODS = new Set(['solid', '45grid', '90grid']);
const DEFAULT_COPPER_POUR_NET = 'GND';
const DEFAULT_COPPER_POUR_LAYERS = Object.freeze([1, 2]);
const DEFAULT_COPPER_POUR_INSET_MIL = 20;
const COPPER_POUR_ADVICE_SCHEMA = 'jlc-eda-live/copper-pour-advice/v1';
// 2027-01-01：重布线锐角门禁默认不允许新增（0）；仅在用户显式授权时可通过 --routing-acute-allowance 放宽，范围 0..20。
const MAX_ROUTING_ACUTE_ALLOWANCE = 20;

function normalizeRoutingAcuteAllowance(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_ROUTING_ACUTE_ALLOWANCE, Math.floor(n));
}

function normalizeCopperPourMode(value) {
  const raw = common.text(value).toLowerCase();
  if (raw === 'on' || raw === 'true' || raw === '1' || raw === 'yes') return 'on';
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'no') return 'off';
  // '' / 'auto' / 'advise' / 其他值均按默认“仅建议”处理（安全侧）。
  return 'advise';
}

function normalizeCopperPourLayers(value) {
  let rawList;
  if (Array.isArray(value)) {
    rawList = value;
  } else if (value === undefined || value === null || common.text(value) === '') {
    rawList = DEFAULT_COPPER_POUR_LAYERS.slice();
  } else {
    rawList = String(value).split(/[,\s]+/);
  }
  const layers = [];
  for (const item of rawList) {
    const layer = Number.parseInt(item, 10);
    if (!PCB_COPPER_LAYERS.has(layer)) {
      throw new Error(`铺铜层仅支持 1(顶层)/2(底层)，收到: ${String(item)}`);
    }
    if (!layers.includes(layer)) layers.push(layer);
  }
  if (!layers.length) throw new Error('至少需要一个铺铜层（1 或 2）');
  return layers.sort((a, b) => a - b);
}

// 铺铜四通道状态优先取 pcb_copper_clearance.metrics.copperPour（audit.js 统一融合对象），
// 退回 pcb_remove_island 规则同名指标；都没有时返回 null（调用方按证据不足处理）。
function copperPourStateFromAudit(audit) {
  const rules = audit && Array.isArray(audit.rules) ? audit.rules : [];
  for (const id of ['pcb_copper_clearance', 'pcb_remove_island', 'pcb_ground_return']) {
    const rule = rules.find((item) => item && item.id === id);
    const state = rule && rule.metrics && rule.metrics.copperPour;
    if (state && typeof state === 'object' && state.status) return state;
  }
  return null;
}

function pcbNetNames(pcb) {
  const names = new Set();
  const add = (value) => {
    const name = common.text(value);
    if (name) names.add(name);
  };
  for (const item of (pcb && Array.isArray(pcb.nets) ? pcb.nets : [])) {
    if (typeof item === 'string') add(item);
    else if (item && typeof item === 'object') add(item.Name || item.Net || item.name);
  }
  for (const collection of ['pads', 'vias', 'lines']) {
    for (const item of (pcb && Array.isArray(pcb[collection]) ? pcb[collection] : [])) {
      if (item && typeof item === 'object') add(item.Net);
    }
  }
  return names;
}

// 从快照 polylines（Layer=11 板框）提取可直接回环给 pcb_MathPolygon.createPolygon 的源数组。
// snapshot.__clean 把 IPCB_Polygon 实例序列化为 { polygon: [...] }，同时兼容裸数组/Source 形态。
function boardOutlineSource(pcb) {
  const polylines = pcb && Array.isArray(pcb.polylines) ? pcb.polylines : [];
  const outline = polylines.find((item) => item && Number(item.Layer) === 11 && item.Polygon);
  if (!outline) return null;
  const poly = outline.Polygon;
  if (Array.isArray(poly) && poly.length >= 3) return poly.slice();
  if (poly && Array.isArray(poly.polygon) && poly.polygon.length >= 3) return poly.polygon.slice();
  if (poly && Array.isArray(poly.source) && poly.source.length >= 3) return poly.source.slice();
  return null;
}

// 2026-12-30：铺铜条件判断 + 受控动作生成。
// 默认 advise：只输出结构化判断建议（plan.copperPourAdvice + skipped），不产生动作；
// 显式 --pcb-copper-pour on：全部硬条件满足时按目标层生成 pcb.add_copper_pour（每层一个）。
function buildCopperPourActions(context) {
  const o = context || {};
  const snapshot = o.snapshot || null;
  const pcb = o.pcb || (snapshot && snapshot.pcb) || null;
  const audit = o.audit || null;
  const mode = normalizeCopperPourMode(o.copperPourMode);
  if (mode === 'off') return { actions: [], skipped: [], advice: null };

  let layers;
  try {
    layers = normalizeCopperPourLayers(o.copperPourLayers);
  } catch (error) {
    return {
      actions: [],
      skipped: [{ target: 'pcb.add_copper_pour', reason: '铺铜层参数非法：' + ((error && error.message) || String(error)), evidence: { mode } }],
      advice: null
    };
  }

  const rawNet = common.text(o.copperPourNet) || DEFAULT_COPPER_POUR_NET;
  const noNet = /^(none|-|n\/a|nc|empty)$/i.test(rawNet);
  const net = noNet ? '' : rawNet;
  const insetMil = Number.isFinite(o.copperPourInsetMil) ? Math.max(0, o.copperPourInsetMil) : DEFAULT_COPPER_POUR_INSET_MIL;

  const state = copperPourStateFromAudit(audit);
  const bounds = pcb && pcb.boardBounds || null;
  const outlineSource = boardOutlineSource(pcb);
  const netNames = pcbNetNames(pcb);
  const netAvailable = noNet
    || netNames.has(net)
    || [...netNames].some((name) => name.toUpperCase() === net.toUpperCase());

  const rules = audit && Array.isArray(audit.rules) ? audit.rules : [];
  const drcRule = rules.find((item) => item && item.id === 'pcb_drc') || null;
  const drcCount = drcRule && Number.isFinite(drcRule.metrics && drcRule.metrics.officialDrcViolationCount)
    ? drcRule.metrics.officialDrcViolationCount
    : (drcRule && Number.isFinite(drcRule.metrics && drcRule.metrics.totalCount) ? drcRule.metrics.totalCount : null);
  const drcOk = Boolean(drcRule && drcRule.status === 'pass' && (drcCount === null || drcCount === 0));

  const blockers = [];
  if (!state) blockers.push('缺少 copperPourState 四通道铺铜判定证据');
  else if (state.status !== 'absent' || state.confidence !== 'high') {
    blockers.push(state.status === 'present'
      ? `已存在铜面对象（${state.totalCount} 个：覆铜定义 ${state.pourCount}/成品 ${state.pouredCount}/填充 ${state.fillCount}/区域 ${state.regionCount}），禁止重复自动铺铜`
      : `铺铜状态为 ${state.status}/${state.confidence}（采集不完整），仅 absent/high（四通道确认空）才允许自动铺铜`);
  }
  if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) blockers.push('基线缺少有效板框 boardBounds');
  if (!netAvailable) blockers.push(`目标网络 ${net || '(空)'} 不存在于实时网络/焊盘/过孔/走线集合`);
  if (!drcOk) blockers.push(`基线官方 DRC 未通过（status=${drcRule ? drcRule.status : '未取得'}，违规=${drcCount === null ? '未知' : drcCount}）；须先清零 DRC 再铺铜，避免门禁归因混淆`);
  if (!layers.length) blockers.push('未选择目标铜层');

  const ready = blockers.length === 0;
  const layerText = layers.map((layer) => (layer === 1 ? '顶层' : '底层') + `(L${layer})`).join('+');
  const advice = {
    schema: COPPER_POUR_ADVICE_SCHEMA,
    mode,
    net: net || null,
    noNet,
    layers,
    insetMil,
    defaultNet: DEFAULT_COPPER_POUR_NET,
    defaultLayers: DEFAULT_COPPER_POUR_LAYERS.slice(),
    state: state ? {
      status: state.status,
      confidence: state.confidence,
      summary: state.summary || null,
      pourCount: state.pourCount,
      pouredCount: state.pouredCount,
      fillCount: state.fillCount,
      regionCount: state.regionCount,
      totalCount: state.totalCount
    } : null,
    boardBounds: bounds ? {
      minX: bounds.minX, minY: bounds.minY, maxX: bounds.maxX, maxY: bounds.maxY,
      width: bounds.width, height: bounds.height, source: bounds.source || null
    } : null,
    outlineSourceAvailable: Boolean(outlineSource),
    netAvailable,
    availableNets: [...netNames].sort(),
    drc: drcRule ? { status: drcRule.status, totalCount: drcCount } : null,
    ready,
    blockers,
    enableCommand: `node scripts/run.js <工程.eprj3> --mode modify --pcb-copper-pour on --copper-pour-net ${net || DEFAULT_COPPER_POUR_NET} --copper-pour-layers ${layers.join(',')}`
  };

  if (mode === 'advise') {
    const conclusion = ready
      ? `判断条件已全部满足（确认无铺铜 absent/high、板框 ${bounds.width}×${bounds.height}mil、网络 ${net} 存在、基线 DRC=0），默认策略仅输出建议不写入。`
      : `自动铺铜条件未全部满足（${blockers.join('；')}），不生成铺铜动作。`;
    return {
      actions: [],
      advice,
      skipped: [{
        target: 'pcb.add_copper_pour',
        reason: `${conclusion} 显式授权方式：--pcb-copper-pour on（将在 ${layerText} 沿板框创建 ${net || '无网络'} 实心铺铜，重建铜皮并以 DRC=0 为硬门禁，失败自动删除回滚）；可用 --copper-pour-net/--copper-pour-layers/--copper-pour-inset-mil 调整。`,
        evidence: advice
      }]
    };
  }

  // mode === 'on'：显式授权后仍以全部硬条件为门禁，不满足只跳过。
  if (!ready) {
    return {
      actions: [],
      advice,
      skipped: [{
        target: 'pcb.add_copper_pour',
        reason: `已指定 --pcb-copper-pour on，但硬条件不满足，拒绝创建铺铜：${blockers.join('；')}`,
        evidence: advice
      }]
    };
  }

  const actions = layers.map((layer, index) => ({
    type: 'pcb.add_copper_pour',
    controlled: true,
    target: { scope: 'pcb', layer },
    sourceRuleIds: ['pcb_copper_clearance', 'pcb_ground_return', 'pcb_remove_island'],
    params: {
      net,
      layer,
      // 优先复用基线实时板框多边形源（与探针验证路径一致）；无有效源或同计划改板框时置 null，由执行端实时取板框/内缩矩形。
      polygonSource: outlineSource && o.forceLiveOutline !== true ? outlineSource : null,
      insetMil,
      pourName: `JLC-LIVE-${net || 'NC'}-L${layer}`,
      fillMethod: 'solid',
      preserveSilos: false,
      priority: 5 + index,
      lineWidth: 10,
      rebuild: true,
      drcGate: true,
      maxDrcViolations: 0,
      allowNoNet: noNet,
      controlled: true
    },
    reason: `显式 --pcb-copper-pour on 授权且条件判断全部通过：四通道确认无铺铜（absent/high）、板框有效（${bounds.width}×${bounds.height}mil，轮廓源${outlineSource ? '已随计划携带' : '执行端实时获取'}）、目标网络 ${net || '(无)'} 存在、基线官方 DRC=0。在 ${layer === 1 ? '顶' : '底'}铜层沿板框创建实心铺铜，随后重建铜皮并复跑官方 DRC；DRC 非 0 自动删除该铺铜并复检回滚。`,
    expectedChange: `新增 1 个 L${layer} ${net || '无网络'} 铺铜定义及其重建成品（pours/poured 各 +1），铺铜后官方 DRC 保持 0；若门禁失败则删除新建铺铜，工程恢复无该铺铜基线并保留门禁证据。`
  }));
  return { actions, skipped: [], advice };
}

// ===== 2027-01-01：板框适配（空间分析 / 缩小 / 圆角）与散热过孔 =====
const BOARD_FIT_ADVICE_SCHEMA = 'jlc-eda-live/board-fit-advice/v1';
const THERMAL_VIA_ADVICE_SCHEMA = 'jlc-eda-live/thermal-via-advice/v1';
const DEFAULT_BOARD_FIT_MARGIN_MIL = 50;
const DEFAULT_SILK_FIT_MARGIN_MIL = 5;
const DEFAULT_BOARD_CORNER_RADIUS_MIL = 100;
const DEFAULT_THERMAL_VIAS_PER_PAD = 4;

function normalizeBoardFitMode(value) {
  const raw = common.text(value).toLowerCase();
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'no' || raw === 'disable') return 'off';
  if (raw === 'auto' || raw === 'on' || raw === 'apply' || raw === 'true' || raw === '1' || raw === 'yes') return 'auto';
  return 'advise';
}

function normalizeThermalViaMode(value) {
  const raw = common.text(value).toLowerCase();
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'no' || raw === 'disable') return 'off';
  if (raw === 'auto' || raw === 'on' || raw === 'apply' || raw === 'true' || raw === '1' || raw === 'yes') return 'auto';
  return 'advise';
}

function boxClipTo(box, outer) {
  if (!box || !outer) return null;
  const minX = Math.max(box.minX, outer.minX);
  const minY = Math.max(box.minY, outer.minY);
  const maxX = Math.min(box.maxX, outer.maxX);
  const maxY = Math.min(box.maxY, outer.maxY);
  if (!(maxX > minX) || !(maxY > minY)) return null;
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

function boxInsideBox(inner, outer, tolerance) {
  if (!inner || !outer) return false;
  const tol = Number.isFinite(tolerance) ? tolerance : 0.01;
  return inner.minX >= outer.minX - tol
    && inner.minY >= outer.minY - tol
    && inner.maxX <= outer.maxX + tol
    && inner.maxY <= outer.maxY + tol;
}

// 2027-01-02（P11 去重）：板框轮廓解析（旧式 L/ARC/Z token、R 矩形/圆角源、旋转 R 近似）
// 统一由 common.js 单一实现承担；plan.js 仅保留委托入口，不再维护本地路径解析副本。
function parseOutlineSource(source, fallbackBounds) {
  return common.parseOutlineSource(source, fallbackBounds);
}

function boundsNear(a, b, tolerance) {
  if (!a || !b) return false;
  const tol = Number.isFinite(tolerance) ? tolerance : 0.05;
  return ['minX', 'minY', 'maxX', 'maxY'].every((key) => Math.abs(a[key] - b[key]) <= tol);
}

function outlineGeometryEquivalent(left, right, tolerance) {
  const tol = Number.isFinite(tolerance) ? tolerance : 0.05;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length === right.length) {
      const same = left.every((lv, index) => {
        const rv = right[index];
        if (typeof lv === 'number' && typeof rv === 'number') return Math.abs(lv - rv) <= tol;
        return common.text(lv).toUpperCase() === common.text(rv).toUpperCase();
      });
      if (same) return true;
    }
  }
  const a = parseOutlineSource(left);
  const b = parseOutlineSource(right);
  if (!a || !b || !a.bounds || !b.bounds) return false;
  if (!boundsNear(a.bounds, b.bounds, tol)) return false;
  const kindOf = (g) => (g.kind === 'polygon' && g.cornerRadius === 0 ? 'polygon' : g.kind);
  if (kindOf(a) !== kindOf(b)) return false;
  return Math.abs((a.cornerRadius || 0) - (b.cornerRadius || 0)) <= tol;
}

function extractPourPolygonSource(pour) {
  if (!pour || typeof pour !== 'object') return null;
  const candidate = pour.ComplexPolygon || pour.complexPolygon || pour.Polygon || pour.polygon;
  if (Array.isArray(candidate) && candidate.length >= 3) return candidate.slice();
  if (candidate && Array.isArray(candidate.polygon) && candidate.polygon.length >= 3) return candidate.polygon.slice();
  if (candidate && Array.isArray(candidate.source) && candidate.source.length >= 3) return candidate.source.slice();
  return null;
}

function collectBoardContentBoxes(pcb, bounds) {
  const board = bounds || (pcb && pcb.boardBounds) || null;
  if (!pcb || !board) return [];
  const entries = [];
  const pushBox = (label, category, rawBox) => {
    const box = common.normalizeBox(rawBox);
    if (!box) return;
    const clipped = boxClipTo(box, board);
    if (!clipped) return;
    const minDistance = Math.min(
      clipped.minX - board.minX,
      board.maxX - clipped.maxX,
      clipped.minY - board.minY,
      board.maxY - clipped.maxY
    );
    entries.push({
      label,
      category,
      box: {
        minX: box.minX, minY: box.minY, maxX: box.maxX, maxY: box.maxY,
        width: box.maxX - box.minX, height: box.maxY - box.minY
      },
      clipped,
      baselineClearance: Math.max(0, minDistance)
    });
  };
  for (const via of pcb.vias || []) {
    const x = finiteNumber(via && via.X);
    const y = finiteNumber(via && via.Y);
    if (x === null || y === null) continue;
    const radius = Math.max(1, (Math.abs(finiteNumber(via.Diameter) || 0) || 24) / 2);
    pushBox(`via:${common.text(via.Net) || 'NC'}`, 'copper', pointBox(x, y, radius));
  }
  for (const pad of pcb.pads || []) {
    const frame = padFrame(pad);
    if (!frame) continue;
    const owner = common.text(pad && (pad.Designator || pad.ParentPrimitiveId || ''));
    pushBox(`pad:${owner}.${common.text(pad && pad.PadNumber)}`, 'copper', frame);
  }
  for (const line of pcb.lines || []) {
    const x1 = finiteNumber(line && line.StartX);
    const y1 = finiteNumber(line && line.StartY);
    const x2 = finiteNumber(line && line.EndX);
    const y2 = finiteNumber(line && line.EndY);
    if ([x1, y1, x2, y2].includes(null)) continue;
    const half = Math.max(0.5, (Math.abs(finiteNumber(line.LineWidth) || 0) || 10) / 2);
    const layer = finiteNumber(line.Layer);
    const category = (layer === 1 || layer === 2) ? 'copper' : 'silk';
    pushBox(`line:${common.text(line.Net) || 'NC'}@L${layer === null ? '?' : layer}`, category, expandBox({
      minX: Math.min(x1, x2), minY: Math.min(y1, y2),
      maxX: Math.max(x1, x2), maxY: Math.max(y1, y2)
    }, half));
  }
  for (const item of pcb.arcs || []) {
    const box = common.normalizeBox(item && item.BBox);
    if (!box) continue;
    const layer = finiteNumber(item.Layer);
    const category = (layer === 1 || layer === 2) ? 'copper' : 'silk';
    pushBox(`arc:${common.text(item.Net) || 'NC'}@L${layer === null ? '?' : layer}`, category, box);
  }
  for (const item of pcb.polylines || []) {
    const layer = finiteNumber(item && item.Layer);
    if (layer === 11) continue;
    const box = common.normalizeBox(item && item.BBox);
    if (!box) continue;
    pushBox(`polyline:${common.text(item.Net) || 'NC'}@L${layer === null ? '?' : layer}`, (layer === 1 || layer === 2) ? 'copper' : 'silk', box);
  }
  for (const text of pcb.strings || []) {
    const frame = pcbTextFrame(text, 'Text', 0);
    if (!frame) continue;
    pushBox(`string:${common.text(text && text.Text).slice(0, 16)}`, 'silk', frame);
  }
  const attributeRows = Array.isArray(pcb.attributes) && pcb.attributes.length
    ? pcb.attributes
    : (Array.isArray(pcb.designators) ? pcb.designators : []);
  for (const attr of attributeRows) {
    if (!attr || (attr.KeyVisible !== true && attr.ValueVisible !== true)) continue;
    const frame = common.normalizeBox(attr.BBox)
      || pcbTextFrame(attr, 'Value', 0)
      || pcbTextFrame(attr, 'Key', 0);
    if (!frame) continue;
    pushBox(`attr:${common.text(attr.Key)}:${common.text(attr.Value).slice(0, 16)}`, 'silk', frame);
  }
  for (const item of pcb.builtinSilk || []) {
    const box = common.normalizeBox(item && item.BBox);
    if (!box) continue;
    const clipped = boxClipTo(box, board);
    if (!clipped) continue;
    pushBox(`silk:${common.text(item.designator || item.componentId || '?')}`, 'silk', box);
  }
  return entries;
}

function boxDistanceToSegment(box, seg) {
  // 轴对齐线段（水平或垂直）到轴对齐盒子的最小距离
  const dx = Math.max(seg.minX - box.maxX, box.minX - seg.maxX, 0);
  const dy = Math.max(seg.minY - box.maxY, box.minY - seg.maxY, 0);
  return Math.hypot(dx, dy);
}

function boxDistanceToPoint(box, px, py) {
  const dx = Math.max(box.minX - px, 0, px - box.maxX);
  const dy = Math.max(box.minY - py, 0, py - box.maxY);
  return Math.hypot(dx, dy);
}

function boxClearanceToRoundedBoundary(box, rect, radius) {
  const r = Math.max(0, Math.min(radius, Math.min(rect.width, rect.height) / 2));
  let minDistance = Infinity;
  const sides = [
    { minX: rect.minX, maxX: rect.minX, minY: rect.minY + r, maxY: rect.maxY - r }, // left
    { minX: rect.maxX, maxX: rect.maxX, minY: rect.minY + r, maxY: rect.maxY - r }, // right
    { minX: rect.minX + r, maxX: rect.maxX - r, minY: rect.minY, maxY: rect.minY }, // bottom
    { minX: rect.minX + r, maxX: rect.maxX - r, minY: rect.maxY, maxY: rect.maxY } // top
  ];
  for (const side of sides) {
    if (side.maxY >= side.minY && side.maxX >= side.minX) {
      minDistance = Math.min(minDistance, boxDistanceToSegment(box, side));
    }
  }
  if (r > 0) {
    const arcs = [
      { cx: rect.minX + r, cy: rect.minY + r, start: 180, end: 270 },
      { cx: rect.maxX - r, cy: rect.minY + r, start: 270, end: 360 },
      { cx: rect.maxX - r, cy: rect.maxY - r, start: 0, end: 90 },
      { cx: rect.minX + r, cy: rect.maxY - r, start: 90, end: 180 }
    ];
    const steps = 24;
    for (const arc of arcs) {
      for (let i = 0; i <= steps; i += 1) {
        const angle = (arc.start + (arc.end - arc.start) * (i / steps)) * Math.PI / 180;
        const px = arc.cx + Math.cos(angle) * r;
        const py = arc.cy + Math.sin(angle) * r;
        minDistance = Math.min(minDistance, boxDistanceToPoint(box, px, py));
      }
    }
  }
  return minDistance;
}

function maxSafeCornerRadius(rect, content, requestedRadius, copperMargin, silkMargin) {
  if (!(requestedRadius > 0)) return 0;
  const cap = Math.floor(Math.min(requestedRadius, Math.min(rect.width, rect.height) / 2));
  const constraints = [];
  for (const entry of content) {
    if (!entry || !entry.clipped) continue;
    const margin = entry.category === 'copper' ? copperMargin : silkMargin;
    const baseline = entry.baselineClearance;
    const required = entry.category === 'copper'
      ? Math.min(margin, Math.max(baseline, 5))
      : (baseline <= 0.05 ? 0 : Math.min(margin, baseline));
    if (required <= 0.05) continue;
    constraints.push({ box: entry.clipped, required });
  }
  if (!constraints.length) return cap;
  for (let radius = cap; radius >= 1; radius -= 1) {
    const roundedRect = {
      minX: rect.minX, minY: rect.minY, maxX: rect.maxX, maxY: rect.maxY,
      width: rect.width, height: rect.height
    };
    const ok = constraints.every((item) => (
      boxClearanceToRoundedBoundary(item.box, roundedRect, radius) + 0.15 >= item.required
    ));
    if (ok) return radius;
  }
  return 0;
}

function analyzeBoardFit(pcb, options) {
  const o = options || {};
  const bounds = pcb && pcb.boardBounds || null;
  const source = boardOutlineSource(pcb);
  const outlineItem = (pcb && Array.isArray(pcb.polylines) ? pcb.polylines : [])
    .find((item) => item && Number(item.Layer) === 11) || null;
  const copperMargin = Number.isFinite(o.marginMil) ? Math.max(0, o.marginMil) : DEFAULT_BOARD_FIT_MARGIN_MIL;
  const silkMargin = DEFAULT_SILK_FIT_MARGIN_MIL;
  const requestedRadius = Number.isFinite(o.cornerRadius)
    ? Math.max(0, o.cornerRadius)
    : DEFAULT_BOARD_CORNER_RADIUS_MIL;
  if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) {
    return { ok: false, reason: '基线缺少有效板框 boardBounds', bounds: null };
  }
  const geometry = parseOutlineSource(source, bounds);
  const content = collectBoardContentBoxes(pcb, bounds);
  const merged = (list) => list.reduce((acc, item) => (!acc ? Object.assign({}, item) : {
    minX: Math.min(acc.minX, item.minX),
    minY: Math.min(acc.minY, item.minY),
    maxX: Math.max(acc.maxX, item.maxX),
    maxY: Math.max(acc.maxY, item.maxY)
  }), null);
  const finalizeBox = (box) => box ? Object.assign({}, box, {
    width: box.maxX - box.minX,
    height: box.maxY - box.minY
  }) : null;
  const allClipped = merged(content.map((item) => item.clipped));
  const copperBox = finalizeBox(merged(content.filter((item) => item.category === 'copper').map((item) => item.clipped)));
  const silkBox = finalizeBox(merged(content.filter((item) => item.category === 'silk').map((item) => item.clipped)));
  const contentBounds = finalizeBox(allClipped);
  const boardArea = bounds.width * bounds.height;
  const contentArea = contentBounds ? contentBounds.width * contentBounds.height : 0;

  // 逐边求可收缩极限（仅收缩不扩张；整数 mil 且保证安全边距）
  let lowX = Infinity;
  let lowY = Infinity;
  let highX = -Infinity;
  let highY = -Infinity;
  for (const entry of content) {
    const margin = entry.category === 'copper' ? copperMargin : silkMargin;
    lowX = Math.min(lowX, entry.clipped.minX - margin);
    lowY = Math.min(lowY, entry.clipped.minY - margin);
    highX = Math.max(highX, entry.clipped.maxX + margin);
    highY = Math.max(highY, entry.clipped.maxY + margin);
  }
  const newMinX = Math.max(bounds.minX, Math.floor(lowX));
  const newMinY = Math.max(bounds.minY, Math.floor(lowY));
  const newMaxX = Math.min(bounds.maxX, Math.ceil(highX));
  const newMaxY = Math.min(bounds.maxY, Math.ceil(highY));
  const newRect = {
    minX: newMinX, minY: newMinY, maxX: newMaxX, maxY: newMaxY,
    width: newMaxX - newMinX, height: newMaxY - newMinY
  };
  const gain = {
    left: newMinX - bounds.minX,
    right: bounds.maxX - newMaxX,
    bottom: newMinY - bounds.minY,
    top: bounds.maxY - newMaxY
  };
  gain.total = gain.left + gain.right + gain.bottom + gain.top;
  const validRect = newRect.width > 0 && newRect.height > 0;
  const safeRadius = validRect
    ? maxSafeCornerRadius(newRect, content, requestedRadius, copperMargin, silkMargin)
    : 0;
  const currentRadius = geometry ? geometry.cornerRadius : 0;
  const currentBounds = geometry && geometry.bounds ? geometry.bounds : bounds;
  const alreadyRounded = Boolean(geometry && geometry.kind === 'rounded-rect' && currentRadius > 0);
  const boundsSame = boundsNear(currentBounds, newRect, 0.05);
  const cornerSame = Math.abs(currentRadius - safeRadius) <= 0.05;
  const shrinkPossible = gain.total > 0 && validRect;
  const roundPossible = safeRadius > 0;
  const actionRequired = Boolean(validRect && (!boundsSame || !cornerSame));
  const radiusClamped = safeRadius < requestedRadius;
  const radiusUnsafe = alreadyRounded && currentRadius > safeRadius + 0.05 && boundsSame;
  return {
    ok: true,
    bounds,
    outlinePrimitiveId: (outlineItem && outlineItem.PrimitiveId) || bounds.primitiveId || null,
    outlineSource: source,
    lineWidth: finiteNumber(outlineItem && outlineItem.LineWidth) || 10,
    currentGeometry: geometry ? {
      kind: geometry.kind,
      cornerRadius: currentRadius,
      bounds: currentBounds
    } : null,
    alreadyRounded,
    contentCount: content.length,
    contentBounds,
    copperBounds: copperBox,
    silkBounds: silkBox,
    margins: contentBounds ? {
      left: Math.round((contentBounds.minX - bounds.minX) * 100) / 100,
      right: Math.round((bounds.maxX - contentBounds.maxX) * 100) / 100,
      bottom: Math.round((contentBounds.minY - bounds.minY) * 100) / 100,
      top: Math.round((bounds.maxY - contentBounds.maxY) * 100) / 100
    } : null,
    areaUtilization: boardArea > 0 ? Math.round((contentArea / boardArea) * 10000) / 10000 : null,
    copperMarginMil: copperMargin,
    silkMarginMil: silkMargin,
    requestedCornerRadius: requestedRadius,
    maxSafeCornerRadius: safeRadius,
    targetCornerRadius: safeRadius,
    radiusClamped,
    radiusUnsafe,
    newBounds: newRect,
    gain,
    shrinkPossible,
    roundPossible,
    actionRequired
  };
}

function buildBoardFitActions(context) {
  const o = context || {};
  const snapshot = o.snapshot || null;
  const pcb = o.pcb || (snapshot && snapshot.pcb) || null;
  const mode = normalizeBoardFitMode(o.boardFitMode);
  if (mode === 'off') return { actions: [], skipped: [], advice: null };
  if (!pcb || !pcb.boardBounds) {
    return {
      actions: [],
      skipped: [],
      advice: {
        schema: BOARD_FIT_ADVICE_SCHEMA,
        mode,
        ready: false,
        blockers: ['基线缺少有效板框 boardBounds'],
        actionRequired: false
      }
    };
  }
  const analysis = analyzeBoardFit(pcb, {
    marginMil: o.boardFitMarginMil,
    cornerRadius: o.boardCornerRadius
  });
  if (!analysis.ok) {
    return {
      actions: [],
      skipped: [],
      advice: {
        schema: BOARD_FIT_ADVICE_SCHEMA,
        mode,
        ready: false,
        blockers: [analysis.reason],
        actionRequired: false
      }
    };
  }
  const blockers = [];
  if (!analysis.outlineSource) blockers.push('未读取到 Layer11 板框轮廓源数组');
  if (analysis.radiusUnsafe) blockers.push(`现有圆角 ${analysis.currentGeometry.cornerRadius}mil 超过安全半径 ${analysis.maxSafeCornerRadius}mil，需人工确认`);
  const drcRule = (o.audit && Array.isArray(o.audit.rules) ? o.audit.rules : []).find((item) => item && item.id === 'pcb_drc') || null;
  const drcCount = drcRule && Number.isFinite(drcRule.metrics && drcRule.metrics.officialDrcViolationCount)
    ? drcRule.metrics.officialDrcViolationCount
    : (drcRule && Number.isFinite(drcRule.metrics && drcRule.metrics.totalCount) ? drcRule.metrics.totalCount : null);
  const drcOk = Boolean(drcRule && drcRule.status === 'pass' && (drcCount === null || drcCount === 0));
  if (!drcOk) blockers.push(`基线官方 DRC 未通过（status=${drcRule ? drcRule.status : '未取得'}，违规=${drcCount === null ? '未知' : drcCount}）；须先清零 DRC 再改板框`);
  const pours = Array.isArray(pcb.pours) ? pcb.pours : [];
  const pourRecords = [];
  for (const pour of pours) {
    const pourSource = extractPourPolygonSource(pour);
    const pourNet = common.text(pour && pour.Net);
    const pourLayer = finiteNumber(pour && pour.Layer);
    if (pourSource && !outlineGeometryEquivalent(pourSource, analysis.outlineSource, 0.1)
      && !boundsNear(parseOutlineSource(pourSource) && parseOutlineSource(pourSource).bounds, analysis.bounds, 0.1)) {
      blockers.push(`铺铜 ${common.text(pour && pour.PourName) || common.text(pour && pour.PrimitiveId)} 轮廓不是板框形状，改板框会改变设计意图，需工程判断`);
    }
    if (![1, 2].includes(pourLayer)) blockers.push(`铺铜层非法: ${String(pour && pour.Layer)}`);
    pourRecords.push({
      primitiveId: common.text(pour && pour.PrimitiveId) || null,
      net: pourNet,
      layer: pourLayer,
      polygonSource: pourSource,
      pourName: common.text(pour && pour.PourName) || null,
      fillMethod: common.text(pour && (pour.PourFillMethod || pour.FillMethod)) || 'solid',
      preserveSilos: Boolean(pour && pour.PreserveSilos === true),
      priority: Number.isFinite(Number(pour && (pour.PourPriority !== undefined ? pour.PourPriority : pour.Priority)))
        ? Math.max(0, Math.round(Number(pour && (pour.PourPriority !== undefined ? pour.PourPriority : pour.Priority))))
        : 1,
      lineWidth: (() => {
        const lw = Number(pour && pour.LineWidth);
        return Number.isFinite(lw) && lw >= 1 ? lw : 10;
      })()
    });
  }
  const newBounds = analysis.newBounds;
  const finalRadius = analysis.targetCornerRadius;
  const newWidth = newBounds.width;
  const newHeight = newBounds.height;
  const newPolygonSource = finalRadius > 0
    ? ['R', newBounds.minX, newBounds.maxY, newWidth, newHeight, 0, finalRadius]
    : [newBounds.minX, newBounds.minY, 'L', newBounds.minX, newBounds.maxY, newBounds.maxX, newBounds.maxY, newBounds.maxX, newBounds.minY, newBounds.minX, newBounds.minY];
  const ready = blockers.length === 0 && analysis.actionRequired;

  const advice = {
    schema: BOARD_FIT_ADVICE_SCHEMA,
    mode,
    ready,
    actionRequired: analysis.actionRequired,
    boardBounds: {
      minX: analysis.bounds.minX, minY: analysis.bounds.minY,
      maxX: analysis.bounds.maxX, maxY: analysis.bounds.maxY,
      width: analysis.bounds.width, height: analysis.bounds.height
    },
    outlinePrimitiveId: analysis.outlinePrimitiveId,
    outlineSource: analysis.outlineSource,
    currentGeometry: analysis.currentGeometry,
    alreadyRounded: analysis.alreadyRounded,
    contentCount: analysis.contentCount,
    contentBounds: analysis.contentBounds,
    copperBounds: analysis.copperBounds,
    silkBounds: analysis.silkBounds,
    margins: analysis.margins,
    areaUtilization: analysis.areaUtilization,
    copperMarginMil: analysis.copperMarginMil,
    silkMarginMil: analysis.silkMarginMil,
    requestedCornerRadius: analysis.requestedCornerRadius,
    maxSafeCornerRadius: analysis.maxSafeCornerRadius,
    cornerRadius: finalRadius,
    radiusClamped: analysis.radiusClamped,
    newBounds: {
      minX: newBounds.minX, minY: newBounds.minY, maxX: newBounds.maxX, maxY: newBounds.maxY,
      width: newWidth, height: newHeight
    },
    newPolygonSource,
    shrink: {
      left: analysis.gain.left,
      right: analysis.gain.right,
      bottom: analysis.gain.bottom,
      top: analysis.gain.top,
      total: analysis.gain.total,
      widthMil: Math.round((analysis.bounds.width - newWidth) * 100) / 100,
      heightMil: Math.round((analysis.bounds.height - newHeight) * 100) / 100,
      savedAreaRatio: Math.round((1 - (newWidth * newHeight) / (analysis.bounds.width * analysis.bounds.height)) * 10000) / 10000
    },
    poursToRebuild: pourRecords.map((item) => ({
      primitiveId: item.primitiveId, net: item.net, layer: item.layer, pourName: item.pourName
    })),
    blockers,
    note: `${analysis.contentBounds && analysis.areaUtilization !== null && analysis.areaUtilization >= 0.9
      ? '内容包围盒占比高但内部可能存在空白区；矩形板框缩小只能回收外缘留白，大面积内部空白需通过布局优化（--pcb-layout-optimize / --pcb-layout-plan）利用。'
      : '矩形板框仅回收外缘留白；内部空白区需通过布局优化利用，本动作保留原有布局与走线。'}保留原有布局时收缩/圆角幅度受位号与丝印贴近板边、铜箔安全边距约束，可能仅有数十 mil；若需明显缩小或更大圆角，应先整理位号/丝印或做受控布局调整，或显式放宽 --board-fit-margin-mil / --board-corner-radius（可能带来丝印出板或制造工艺风险，需用户确认）。`,
    enableCommand: `node scripts/run.js <工程.eprj3> --mode modify --pcb-board-fit auto --board-corner-radius ${analysis.requestedCornerRadius} --board-fit-margin-mil ${analysis.copperMarginMil}`
  };

  if (mode === 'advise') {
    return {
      actions: [],
      advice,
      skipped: [{
        target: 'pcb.modify_board_outline',
        reason: `板框适配分析完成（空间利用率 ${Math.round((analysis.areaUtilization || 0) * 100)}%，可收缩 left/right/bottom/top=${analysis.gain.left}/${analysis.gain.right}/${analysis.gain.bottom}/${analysis.gain.top}mil，建议圆角 ${finalRadius}mil${analysis.radiusClamped ? `（受几何约束由 ${analysis.requestedCornerRadius}mil 收敛）` : ''}）；默认策略仅建议不修改。显式授权：--pcb-board-fit auto`,
        evidence: advice
      }]
    };
  }
  if (o.deferredByOtherActions) {
    advice.deferred = true;
    advice.deferredActionTypes = Array.isArray(o.deferredActionTypes) ? o.deferredActionTypes : [];
    return {
      actions: [],
      advice,
      skipped: [{
        target: 'pcb.modify_board_outline',
        reason: `同一计划包含其他 PCB 几何修改动作（${advice.deferredActionTypes.join('、') || '未知'}），板框修改与铺铜重建顺延到下一轮：先完成其他动作，再基于新快照重跑 --pcb-board-fit auto。`,
        evidence: { kind: 'board-fit-deferred-geometry', actionTypes: advice.deferredActionTypes }
      }]
    };
  }
  if (!ready) {
    return {
      actions: [],
      advice,
      skipped: [{
        target: 'pcb.modify_board_outline',
        reason: blockers.length
          ? `板框适配条件不满足，不生成动作：${blockers.join('；')}`
          : '当前板框已满足目标尺寸与圆角，无需修改。',
        evidence: advice
      }]
    };
  }
  const action = {
    type: 'pcb.modify_board_outline',
    controlled: true,
    target: { scope: 'pcb', primitiveId: analysis.outlinePrimitiveId, layer: 11 },
    sourceRuleIds: ['pcb_drc'],
    params: {
      controlled: true,
      outlinePrimitiveId: analysis.outlinePrimitiveId,
      baselinePolygonSource: analysis.outlineSource,
      baselineBounds: {
        minX: analysis.bounds.minX, minY: analysis.bounds.minY,
        maxX: analysis.bounds.maxX, maxY: analysis.bounds.maxY,
        width: analysis.bounds.width, height: analysis.bounds.height
      },
      newPolygonSource,
      newBounds: {
        minX: newBounds.minX, minY: newBounds.minY, maxX: newBounds.maxX, maxY: newBounds.maxY,
        width: newWidth, height: newHeight
      },
      lineWidth: analysis.lineWidth,
      requestedCornerRadius: analysis.requestedCornerRadius,
      cornerRadius: finalRadius,
      shape: finalRadius > 0 ? 'rounded-rect' : 'rect',
      shrink: {
        left: analysis.gain.left, right: analysis.gain.right,
        bottom: analysis.gain.bottom, top: analysis.gain.top,
        total: analysis.gain.total
      },
      pours: pourRecords,
      rebuildPours: true,
      drcGate: true,
      maxDrcViolations: 0
    },
    reason: `保留原有布局的板框适配：内容包围盒 ${analysis.contentBounds ? `${analysis.contentBounds.width}×${analysis.contentBounds.height}mil` : '未取得'}，外缘留白 left/right/bottom/top=${analysis.margins ? `${analysis.margins.left}/${analysis.margins.right}/${analysis.margins.bottom}/${analysis.margins.top}mil` : '未取得'}；新板框 ${newWidth}×${newHeight}mil（收缩 ${analysis.gain.total}mil，圆角 ${finalRadius}mil${analysis.radiusClamped ? `，受焊盘/走线安全间距约束由 ${analysis.requestedCornerRadius}mil 自动收敛` : ''}）。执行端删旧板框→建新圆角板框→按新轮廓重建既有铺铜（${pourRecords.length} 个）→官方 DRC=0 硬门禁，失败恢复旧板框与旧铺铜。`,
    expectedChange: `Layer11 板框由 ${analysis.bounds.width}×${analysis.bounds.height}mil 调整为 ${newWidth}×${newHeight}mil、圆角 ${finalRadius}mil；既有铺铜定义按新板框轮廓重建（数量保持 ${pourRecords.length} 个），官方 DRC 保持 0。`
  };
  return { actions: [action], skipped: [], advice };
}

function thermalViaGrid(padBox, diameter, maxPerPad) {
  const edgeInset = 8;
  const minGap = 8;
  const width = padBox.width;
  const height = padBox.height;
  const combos = [];
  for (let rows = 1; rows <= 4; rows += 1) {
    for (let cols = 1; cols <= 4; cols += 1) {
      if (rows * cols <= maxPerPad && rows * cols <= 9) combos.push({ rows, cols });
    }
  }
  combos.sort((a, b) => {
    const countDiff = (b.rows * b.cols) - (a.rows * a.cols);
    if (countDiff) return countDiff;
    const aspect = width / Math.max(height, 0.001);
    return Math.abs(a.cols / a.rows - aspect) - Math.abs(b.cols / b.rows - aspect);
  });
  for (const combo of combos) {
    const { rows, cols } = combo;
    const marginX = edgeInset + diameter / 2;
    const marginY = edgeInset + diameter / 2;
    const usableX = width - marginX * 2;
    const usableY = height - marginY * 2;
    if (usableX < -0.01 || usableY < -0.01) continue;
    const pitch = diameter + minGap;
    if (cols > 1 && usableX < (cols - 1) * pitch - 0.01) continue;
    if (rows > 1 && usableY < (rows - 1) * pitch - 0.01) continue;
    const xs = [];
    const ys = [];
    for (let c = 0; c < cols; c += 1) {
      const x = cols === 1 ? (padBox.minX + padBox.maxX) / 2 : padBox.minX + marginX + usableX * (c / (cols - 1));
      xs.push(Math.round(x * 1000) / 1000);
    }
    for (let r = 0; r < rows; r += 1) {
      const y = rows === 1 ? (padBox.minY + padBox.maxY) / 2 : padBox.minY + marginY + usableY * (r / (rows - 1));
      ys.push(Math.round(y * 1000) / 1000);
    }
    const vias = [];
    for (const y of ys) {
      for (const x of xs) vias.push({ x, y });
    }
    return { rows, cols, vias, edgeInset, minGap };
  }
  return null;
}

function buildThermalViaActions(context) {
  const o = context || {};
  const snapshot = o.snapshot || null;
  const pcb = o.pcb || (snapshot && snapshot.pcb) || null;
  const mode = normalizeThermalViaMode(o.thermalViaMode);
  if (mode === 'off') return { actions: [], skipped: [], advice: null };
  if (!pcb || !pcb.boardBounds) {
    return { actions: [], skipped: [], advice: { schema: THERMAL_VIA_ADVICE_SCHEMA, mode, ready: false, blockers: ['基线缺少有效板框'], candidates: [] } };
  }
  const bounds = pcb.boardBounds;
  const effectiveBounds = o.effectiveBounds || bounds;
  const rules = o.audit && Array.isArray(o.audit.rules) ? o.audit.rules : [];
  const drcRule = rules.find((item) => item && item.id === 'pcb_drc') || null;
  const drcCount = drcRule && Number.isFinite(drcRule.metrics && drcRule.metrics.officialDrcViolationCount)
    ? drcRule.metrics.officialDrcViolationCount
    : (drcRule && Number.isFinite(drcRule.metrics && drcRule.metrics.totalCount) ? drcRule.metrics.totalCount : null);
  const drcOk = Boolean(drcRule && drcRule.status === 'pass' && (drcCount === null || drcCount === 0));
  const VIA_DEFAULT = { holeDiameter: 12, diameter: 24 };
  const viaPairs = new Map();
  for (const via of pcb.vias || []) {
    const hole = finiteNumber(via && via.HoleDiameter);
    const dia = finiteNumber(via && via.Diameter);
    if (hole === null || dia === null || hole <= 0 || dia <= hole) continue;
    const key = `${hole}/${dia}`;
    viaPairs.set(key, (viaPairs.get(key) || 0) + 1);
  }
  let chosenVia = VIA_DEFAULT;
  if (viaPairs.size) {
    const best = [...viaPairs.entries()].sort((a, b) => b[1] - a[1])[0][0].split('/').map(Number);
    if (best.length === 2 && best[1] > best[0]) chosenVia = { holeDiameter: best[0], diameter: best[1] };
  }
  const maxPerPadRaw = Number.parseInt(o.thermalViasPerPad, 10);
  const maxPerPad = Number.isFinite(maxPerPadRaw) ? Math.min(9, Math.max(1, maxPerPadRaw)) : DEFAULT_THERMAL_VIAS_PER_PAD;
  const blockers = [];
  if (!drcOk) blockers.push(`基线官方 DRC 未通过（status=${drcRule ? drcRule.status : '未取得'}，违规=${drcCount === null ? '未知' : drcCount}）；须先清零 DRC 再添加过孔`);

  const candidates = [];
  // 与 audit.js pcb_heat_via 共用 common.collectHeatViaCandidates，避免两处阈值/筛选口径漂移。
  for (const heatCandidate of common.collectHeatViaCandidates(pcb)) {
    if (heatCandidate.nearbyGndVias > 0) continue;
    const designator = heatCandidate.designator;
    const pad = heatCandidate.pad;
    const padBox = padFrame(pad);
    const rotation = ((finiteNumber(pad && pad.Rotation) || 0) % 360 + 360) % 360;
    const axisAligned = [0, 90, 180, 270].some((angle) => Math.abs(rotation - angle) <= 0.01);
    let grid = null;
    let reason = null;
    if (!axisAligned) {
      reason = `焊盘旋转角 ${Math.round(rotation * 100) / 100}° 非 0/90/180/270 轴对齐，包围盒无法保证过孔外缘落在真实焊盘内`;
    } else if (!padBox) {
      reason = '散热焊盘几何缺失';
    } else {
      grid = thermalViaGrid(padBox, chosenVia.diameter, maxPerPad);
      if (!grid) reason = `焊盘 ${Math.round(heatCandidate.padSize.width)}×${Math.round(heatCandidate.padSize.height)}mil 放不下 ${chosenVia.diameter}mil 外径过孔阵列`;
    }
    if (grid) {
      const viaList = grid.vias.map((p) => ({
        x: p.x, y: p.y,
        holeDiameter: chosenVia.holeDiameter,
        diameter: chosenVia.diameter,
        viaType: 0
      }));
      const frameOk = viaList.every((v) => boxInsideBox(
        pointBox(v.x, v.y, v.diameter / 2), padBox, 0.05
      ) && boxInsideBox(pointBox(v.x, v.y, v.diameter / 2), effectiveBounds, 0.05));
      if (!frameOk) reason = '过孔外缘超出焊盘或板框，已放弃';
      else {
        candidates.push({
          designator,
          padNumber: heatCandidate.padNumber,
          padPrimitiveId: heatCandidate.padPrimitiveId,
          net: common.text(pad.Net),
          padSize: heatCandidate.padSize,
          padBox: {
            minX: padBox.minX, minY: padBox.minY, maxX: padBox.maxX, maxY: padBox.maxY,
            width: padBox.maxX - padBox.minX, height: padBox.maxY - padBox.minY
          },
          padCenter: heatCandidate.padCenter,
          nearbyGndVias: heatCandidate.nearbyGndVias,
          grid: { rows: grid.rows, cols: grid.cols, edgeInset: grid.edgeInset, minGap: grid.minGap },
          vias: viaList,
          status: 'planned'
        });
        continue;
      }
    }
    candidates.push({
      designator,
      padNumber: heatCandidate.padNumber,
      padPrimitiveId: heatCandidate.padPrimitiveId,
      net: common.text(pad && pad.Net),
      padSize: heatCandidate.padSize,
      padBox: padBox ? { minX: padBox.minX, minY: padBox.minY, maxX: padBox.maxX, maxY: padBox.maxY, width: padBox.width, height: padBox.height } : null,
      padCenter: heatCandidate.padCenter,
      nearbyGndVias: heatCandidate.nearbyGndVias,
      vias: [],
      status: 'blocked',
      reason
    });
  }
  const planned = candidates.filter((item) => item.status === 'planned');
  const ready = blockers.length === 0 && planned.length > 0;
  const advice = {
    schema: THERMAL_VIA_ADVICE_SCHEMA,
    mode,
    ready,
    viaGeometry: chosenVia,
    maxViasPerPad: maxPerPad,
    padEdgeInsetMil: 8,
    minViaGapMil: 8,
    candidates,
    blockers,
    enableCommand: 'node scripts/run.js <工程.eprj3> --mode modify --pcb-thermal-via auto'
  };
  if (mode === 'advise') {
    return {
      actions: [],
      advice,
      skipped: [{
        target: 'pcb.add_thermal_vias',
        reason: ready
          ? `识别到 ${planned.length} 个无就近 GND 过孔的散热焊盘，可在焊盘内布置 2×2 级 GND 过孔阵列（${chosenVia.holeDiameter}/${chosenVia.diameter}mil，共 ${planned.reduce((n, c) => n + c.vias.length, 0)} 个），默认仅建议；显式授权：--pcb-thermal-via auto`
          : `未生成散热过孔动作：${blockers.length ? blockers.join('；') : (candidates.length ? candidates.map((c) => `${c.designator}.${c.padNumber}:${c.reason || '不可布置'}`).join('；') : '未发现需要新增散热过孔的 GND 大焊盘')}`,
        evidence: advice
      }]
    };
  }
  if (!ready) {
    return {
      actions: [],
      advice,
      skipped: [{
        target: 'pcb.add_thermal_vias',
        reason: `已指定 --pcb-thermal-via auto，但条件不满足或无需添加：${blockers.length ? blockers.join('；') : '未发现待修复的散热焊盘'}`,
        evidence: advice
      }]
    };
  }
  const actions = planned.map((item) => ({
    type: 'pcb.add_thermal_vias',
    controlled: true,
    target: { scope: 'pcb', designator: item.designator, padNumber: item.padNumber, primitiveId: item.padPrimitiveId },
    sourceRuleIds: ['pcb_heat_via'],
    params: {
      controlled: true,
      net: item.net,
      padPrimitiveId: item.padPrimitiveId,
      designator: item.designator,
      padNumber: item.padNumber,
      vias: item.vias.map((v) => ({
        x: v.x, y: v.y,
        holeDiameter: v.holeDiameter, diameter: v.diameter, viaType: 0
      })),
      viaType: 0,
      drcGate: true,
      maxDrcViolations: 0
    },
    reason: `散热焊盘 ${item.designator}.${item.padNumber}（${item.net}，${Math.round(item.padSize.width)}×${Math.round(item.padSize.height)}mil，180mil 内无 GND 过孔）在焊盘内布置 ${item.grid.rows}×${item.grid.cols} GND 过孔阵列（${item.vias.length} 个，${chosenVia.holeDiameter}/${chosenVia.diameter}mil，距焊盘边≥8mil、孔间铜间隙≥8mil），执行端逐个创建后复跑官方 DRC 增量门禁，失败删除新建过孔并复检回滚。`,
    expectedChange: `在 ${item.designator} 焊盘 ${item.padNumber}（${item.padPrimitiveId}）内新增 ${item.vias.length} 个 ${item.net} 过孔，官方 DRC 保持 0。`
  }));
  return { actions, skipped: [], advice };
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isPlainObject(value) {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function normalizeMarker(value) {
  return common.text(value).replace(/\s+/g, ' ').toUpperCase();
}

function estimateTextWidth(content, fontSize) {
  const size = finiteNumber(fontSize) || 15;
  let units = 0;
  for (const character of String(content || '')) {
    if (/[\u2e80-\u9fff\uff00-\uffef]/.test(character)) units += 1;
    else if (/\s/.test(character)) units += 0.35;
    else units += 0.6;
  }
  return Math.max(12, units * size);
}

function expandBox(box, amount) {
  if (!box) return null;
  const pad = finiteNumber(amount) || 0;
  return {
    minX: box.minX - pad,
    minY: box.minY - pad,
    maxX: box.maxX + pad,
    maxY: box.maxY + pad
  };
}

function pointBox(x, y, radius) {
  return {
    minX: x - radius,
    minY: y - radius,
    maxX: x + radius,
    maxY: y + radius
  };
}

function segmentBox(x1, y1, x2, y2, padding) {
  return expandBox({
    minX: Math.min(x1, x2),
    minY: Math.min(y1, y2),
    maxX: Math.max(x1, x2),
    maxY: Math.max(y1, y2)
  }, padding || 0);
}

function translateBox(box, dx, dy) {
  if (!box) return null;
  return {
    minX: box.minX + dx,
    minY: box.minY + dy,
    maxX: box.maxX + dx,
    maxY: box.maxY + dy
  };
}

function boxesNearlyEqual(left, right, tolerance) {
  if (!left || !right) return false;
  const limit = finiteNumber(tolerance) === null ? 0.01 : tolerance;
  return ['minX', 'minY', 'maxX', 'maxY'].every((key) => (
    Math.abs(left[key] - right[key]) <= limit
  ));
}

function boxCenter(box) {
  if (!box) return null;
  return {
    x: (box.minX + box.maxX) / 2,
    y: (box.minY + box.maxY) / 2
  };
}

function boxDistance(left, right) {
  const a = boxCenter(left);
  const b = boxCenter(right);
  if (!a || !b) return Infinity;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function unionBoxes(boxes) {
  const valid = (boxes || []).filter(Boolean);
  if (!valid.length) return null;
  return {
    minX: Math.min(...valid.map((box) => box.minX)),
    minY: Math.min(...valid.map((box) => box.minY)),
    maxX: Math.max(...valid.map((box) => box.maxX)),
    maxY: Math.max(...valid.map((box) => box.maxY))
  };
}

function boxWithSize(box) {
  if (!box) return null;
  return {
    minX: box.minX,
    minY: box.minY,
    maxX: box.maxX,
    maxY: box.maxY,
    width: box.maxX - box.minX,
    height: box.maxY - box.minY
  };
}

function rectangleFrame(item) {
  const source = item || {};
  const explicit = common.normalizeBox(source.BBox);
  if (explicit) return explicit;
  // 坐标从左上角起：x/y 即矩形左上角，宽高向右下延伸。
  const x = finiteNumber(source.TopLeftX !== undefined ? source.TopLeftX : source.x);
  const y = finiteNumber(source.TopLeftY !== undefined ? source.TopLeftY : source.y);
  const width = finiteNumber(source.Width !== undefined ? source.Width : source.width);
  const height = finiteNumber(source.Height !== undefined ? source.Height : source.height);
  if (x === null || y === null || width === null || height === null
    || width <= 0 || height <= 0) {
    return null;
  }
  return common.normalizeBox({
    minX: x,
    minY: y,
    maxX: x + width,
    maxY: y + height
  });
}

function geometryFrame(item, kind) {
  const source = item || {};
  const explicit = common.normalizeBox(source.BBox);
  if (explicit) return explicit;
  if (kind === 'line' || kind === 'arc') {
    const x1 = finiteNumber(source.StartX);
    const y1 = finiteNumber(source.StartY);
    const x2 = finiteNumber(source.EndX);
    const y2 = finiteNumber(source.EndY);
    if (![x1, y1, x2, y2].includes(null)) {
      const width = Math.max(0, finiteNumber(source.LineWidth) || 0);
      return segmentBox(x1, y1, x2, y2, width / 2);
    }
  }
  for (const value of [
    source.Polygon,
    source.polygon,
    source.Points,
    source.points,
    source.Polyline,
    source.polyline,
    source.Outline,
    source.outline
  ]) {
    const points = common.polygonPoints(value);
    const bounds = common.boundsOfPoints(points);
    if (bounds) {
      const width = Math.max(0, finiteNumber(source.LineWidth) || 0);
      return expandBox(bounds, width / 2);
    }
  }
  return null;
}

function obstacleHit(obstacle, box, clearance) {
  if (!obstacle || !obstacle.box || !box) return false;
  const pad = finiteNumber(clearance) || 0;
  if (obstacle.polygon && obstacle.kind === '多边形') {
    return common.rectPolygonIntersects(box, obstacle.polygon, pad);
  }
  if (obstacle.segment) {
    const segment = obstacle.segment;
    return common.segmentIntersectsRect(
      segment.x1,
      segment.y1,
      segment.x2,
      segment.y2,
      expandBox(box, pad + (segment.width / 2))
    );
  }
  return common.rectIntersects(expandBox(box, pad), obstacle.box);
}

function frameBorderSegments(box) {
  if (!box) return [];
  return [
    { x1: box.minX, y1: box.minY, x2: box.maxX, y2: box.minY },
    { x1: box.maxX, y1: box.minY, x2: box.maxX, y2: box.maxY },
    { x1: box.maxX, y1: box.maxY, x2: box.minX, y2: box.maxY },
    { x1: box.minX, y1: box.maxY, x2: box.minX, y2: box.minY }
  ];
}

function frameBorderHitObstacle(obstacle, box, clearance) {
  if (!obstacle || !obstacle.box || !box) return false;
  const pad = Math.max(0, finiteNumber(clearance) || 0);
  if (obstacle.polygon && obstacle.kind === '多边形') {
    return common.rectBorderPolygonIntersects(box, obstacle.polygon, pad);
  }
  if (obstacle.segment) {
    const segment = obstacle.segment;
    const borderRects = [
      {
        minX: box.minX - pad,
        maxX: box.maxX + pad,
        minY: box.minY - pad,
        maxY: box.minY + pad
      },
      {
        minX: box.maxX - pad,
        maxX: box.maxX + pad,
        minY: box.minY - pad,
        maxY: box.maxY + pad
      },
      {
        minX: box.minX - pad,
        maxX: box.maxX + pad,
        minY: box.maxY - pad,
        maxY: box.maxY + pad
      },
      {
        minX: box.minX - pad,
        maxX: box.minX + pad,
        minY: box.minY - pad,
        maxY: box.maxY + pad
      }
    ];
    return borderRects.some((rect) => common.segmentIntersectsRect(
      segment.x1,
      segment.y1,
      segment.x2,
      segment.y2,
      expandBox(rect, (finiteNumber(segment.width) || 0) / 2)
    ));
  }
  const expanded = expandBox(obstacle.box, pad);
  return frameBorderSegments(box).some((segment) => common.segmentIntersectsRect(
    segment.x1,
    segment.y1,
    segment.x2,
    segment.y2,
    expanded
  ));
}

function frameHitsObstacle(obstacle, box, clearance) {
  if (!obstacle || !obstacle.box || !box) return false;
  if (obstacle.polygon && obstacle.kind === '多边形') {
    return common.rectPolygonIntersects(box, obstacle.polygon, finiteNumber(clearance) || 0);
  }
  if (obstacle.kind === '矩形') {
    return common.rectIntersects(box, expandBox(obstacle.box, finiteNumber(clearance) || 0));
  }
  return frameBorderHitObstacle(obstacle, box, clearance);
}

function rectanglePropsToFrame(params) {
  // sch.add_rectangle 参数以左上角 (x, y) 为锚点，rotation 恒为 0。
  return rectangleFrame({
    TopLeftX: params.x,
    TopLeftY: params.y,
    Width: params.width,
    Height: params.height,
    Rotation: params.rotation
  });
}

function frameToRectangleParams(frame) {
  if (!frame) return null;
  const width = frame.maxX - frame.minX;
  const height = frame.maxY - frame.minY;
  if (!(width > 0) || !(height > 0)) return null;
  return {
    x: frame.minX,
    y: frame.minY,
    width,
    height
  };
}

function designatorTextContent(item) {
  const source = item || {};
  return [
    source.KeyVisible === true ? common.text(source.Key) : '',
    source.ValueVisible === true ? common.text(source.Value) : ''
  ].filter(Boolean).join(':');
}

function designatorFrame(item) {
  const source = item || {};
  if (source.ValueVisible !== true && source.KeyVisible !== true) return null;
  const box = common.normalizeBox(source.BBox);
  if (box) return box;
  return pcbTextFrame(Object.assign({}, source, {
    BBox: null,
    Text: designatorTextContent(source)
  }), 'Text', 0);
}

function schematicTextFrame(x, y, content, fontSize, extra) {
  const font = finiteNumber(fontSize) === null ? 18 : finiteNumber(fontSize);
  const width = estimateTextWidth(content, font);
  const height = Math.max(14, font * 1.35);
  return expandBox({
    minX: x,
    minY: y,
    maxX: x + width,
    maxY: y + height
  }, extra || 0);
}

function padFrame(pad) {
  const explicit = common.normalizeBox(pad && pad.BBox);
  if (explicit) return explicit;
  const x = finiteNumber(pad && pad.X);
  const y = finiteNumber(pad && pad.Y);
  if (x === null || y === null) return null;
  const shape = Array.isArray(pad.Pad) ? pad.Pad : [];
  let width = Math.abs(finiteNumber(shape[1]) || 0);
  let height = Math.abs(finiteNumber(shape[2]) || 0);
  if (!width || !height) return pointBox(x, y, 18);
  const rotation = (finiteNumber(pad.Rotation) || 0) * Math.PI / 180;
  const cosine = Math.abs(Math.cos(rotation));
  const sine = Math.abs(Math.sin(rotation));
  const halfWidth = (cosine * width + sine * height) / 2;
  const halfHeight = (sine * width + cosine * height) / 2;
  return common.normalizeBox({
    minX: x - halfWidth,
    minY: y - halfHeight,
    maxX: x + halfWidth,
    maxY: y + halfHeight
  });
}

function pcbTextFrame(item, contentKey, extra) {
  const source = item || {};
  const explicit = common.normalizeBox(source.BBox);
  if (explicit) return expandBox(explicit, extra || 0);
  const x = finiteNumber(source.X !== undefined ? source.X : source.x);
  const y = finiteNumber(source.Y !== undefined ? source.Y : source.y);
  if (x === null || y === null) return null;
  const content = common.text(
    source[contentKey] !== undefined ? source[contentKey]
      : source.Text !== undefined ? source.Text
        : source.Content !== undefined ? source.Content
          : source.text !== undefined ? source.text
            : source.content
  );
  const font = finiteNumber(
    source.FontSize !== undefined ? source.FontSize
      : source.fontSize !== undefined ? source.fontSize : 30
  );
  const size = font === null ? 30 : font;
  const width = estimateTextWidth(content, size);
  const height = Math.max(16, size * 1.35);
  const alignMode = finiteNumber(source.AlignMode !== undefined ? source.AlignMode : source.alignMode);
  const mode = alignMode === null ? 3 : alignMode;
  let offsetX = 0;
  if (mode === 4 || mode === 5 || mode === 6) offsetX = -width / 2;
  else if (mode === 7 || mode === 8 || mode === 9) offsetX = -width;
  let offsetY = 0;
  if (mode === 1 || mode === 4 || mode === 7) offsetY = -height;
  else if (mode === 2 || mode === 5 || mode === 8) offsetY = -height / 2;

  const rotation = ((finiteNumber(
    source.Rotation !== undefined ? source.Rotation
      : source.rotation !== undefined ? source.rotation : 0
  ) || 0) % 360 + 360) % 360;
  const mirror = source.Mirror === true || source.mirror === true;
  const xOffsets = mirror ? [offsetX, -offsetX - width] : [offsetX];
  const basePoints = [];
  for (const ox of xOffsets) {
    basePoints.push(
      [ox, offsetY],
      [ox + width, offsetY],
      [ox, offsetY + height],
      [ox + width, offsetY + height]
    );
  }

  // 旋转方向约定在 API 文档中未量化，边界校验同时包络正负旋转。
  const angles = rotation === 0 ? [0] : [rotation * Math.PI / 180, -rotation * Math.PI / 180];
  const points = [];
  for (const angle of angles) {
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    for (const [px, py] of basePoints) {
      points.push([
        x + px * cosine - py * sine,
        y + px * sine + py * cosine
      ]);
    }
  }
  const expansion = Math.max(0, finiteNumber(
    source.Expansion !== undefined ? source.Expansion
      : source.expansion !== undefined ? source.expansion : 0
  ) || 0);
  return expandBox(common.boundsOfPoints(points), (extra || 0) + expansion);
}

function componentSchematicFrame(page, component) {
  const x = finiteNumber(component && component.X);
  const y = finiteNumber(component && component.Y);
  if (x === null || y === null) return null;
  const pins = page && page.pins && page.pins[component.PrimitiveId];
  if (Array.isArray(pins) && pins.length) {
    const points = pins
      .map((pin) => [finiteNumber(pin.X), finiteNumber(pin.Y)])
      .filter((point) => point[0] !== null && point[1] !== null);
    const bounds = common.boundsOfPoints(points);
    if (bounds) return expandBox(bounds, 12);
  }
  return pointBox(x, y, 65);
}

function schematicObservedTextFrame(item, contentKey, fallbackFontSize, extra) {
  const explicit = common.normalizeBox(item && item.BBox);
  if (explicit) return expandBox(explicit, extra || 0);
  const x = finiteNumber(item && (item.X !== undefined ? item.X : item.x));
  const y = finiteNumber(item && (item.Y !== undefined ? item.Y : item.y));
  if (x === null || y === null) return null;
  const content = common.text(item && (
    item[contentKey] !== undefined ? item[contentKey]
      : item.Content !== undefined ? item.Content
        : item.Text !== undefined ? item.Text
          : item.content
  ));
  const font = finiteNumber(item && (
    item.FontSize !== undefined ? item.FontSize : item.fontSize
  )) || fallbackFontSize || 15;
  const width = estimateTextWidth(content, font);
  const height = Math.max(12, font * 1.35);
  return expandBox({
    minX: x,
    minY: y - height,
    maxX: x + width,
    maxY: y + height * 0.25
  }, extra || 0);
}

function schematicObstacles(page, options) {
  const o = options || {};
  const excludeIds = new Set(
    Array.from(o.excludeIds || [], (id) => common.text(id)).filter(Boolean)
  );
  const obstacles = [];
  const push = (obstacle) => {
    if (obstacle && obstacle.box && !excludeIds.has(common.text(obstacle.id))) {
      obstacles.push(obstacle);
    }
  };
  const titleBlockInfo = schematicTitleBlockInfo(page);
  if (titleBlockInfo.status === 'ready' && titleBlockInfo.obstacle) {
    push(titleBlockInfo.obstacle);
  }
  for (const component of page && page.parts || []) {
    const box = componentSchematicFrame(page, component);
    push({
      kind: '器件',
      id: common.text(component && component.PrimitiveId) || null,
      label: common.text(component && component.Designator) || '未命名器件',
      box
    });
  }
  for (const [componentId, pins] of Object.entries(page && page.pins || {})) {
    for (const pin of Array.isArray(pins) ? pins : []) {
      const x = finiteNumber(pin && pin.X);
      const y = finiteNumber(pin && pin.Y);
      if (x === null || y === null) continue;
      const radius = Math.max(3, (finiteNumber(pin && pin.PinLength) || 10) / 2);
      push({
        kind: '引脚',
        id: common.text(pin && pin.PrimitiveId) || null,
        label: [
          common.text(pin && pin.PinNumber),
          common.text(pin && pin.PinName) || common.text(componentId)
        ].filter(Boolean).join(' '),
        box: pointBox(x, y, radius)
      });
    }
  }
  for (const attribute of page && page.attributes || []) {
    if (!attribute || (!attribute.ValueVisible && !attribute.KeyVisible)) continue;
    const content = [
      attribute.KeyVisible ? common.text(attribute.Key) : '',
      attribute.ValueVisible ? common.text(attribute.Value) : ''
    ].filter(Boolean).join(':');
    if (!content) continue;
    const box = schematicObservedTextFrame(attribute, 'Value', 15, 4);
    push({
      kind: '可见属性',
      id: common.text(attribute.PrimitiveId) || null,
      label: content.slice(0, 48),
      box
    });
  }
  for (const wire of page && page.wires || []) {
    const line = wire && wire.Line;
    if (!Array.isArray(line) || line.length < 4) continue;
    const x1 = finiteNumber(line[0]);
    const y1 = finiteNumber(line[1]);
    const x2 = finiteNumber(line[2]);
    const y2 = finiteNumber(line[3]);
    if ([x1, y1, x2, y2].includes(null)) continue;
    const width = Math.max(1, finiteNumber(wire && wire.LineWidth) || 1);
    push({
      kind: '导线',
      id: common.text(wire && wire.PrimitiveId) || null,
      label: common.text(wire && wire.Net) || null,
      box: segmentBox(x1, y1, x2, y2, width / 2),
      segment: { x1, y1, x2, y2, width }
    });
  }
  for (const text of page && page.texts || []) {
    const content = common.text(text && text.Content);
    const box = schematicObservedTextFrame(text, 'Content', 14, 4);
    push({
      kind: '文本',
      id: common.text(text && text.PrimitiveId) || null,
      label: content.slice(0, 48),
      box
    });
  }
  for (const rectangle of page && page.rectangles || []) {
    const box = rectangleFrame(rectangle);
    push({
      kind: '矩形',
      id: common.text(rectangle && rectangle.PrimitiveId) || null,
      label: common.text(rectangle && rectangle.Key) || null,
      box
    });
  }
  // 仅解析完整且闭合的多边形参与硬障碍判定。
  for (const item of page && page.polygons || []) {
    if (!common.validClosedPolygon(item)) continue;
    const record = common.polygonRecord(item);
    if (!record || !record.BBox) continue;
    push({
      kind: '多边形',
      id: common.text(item && item.PrimitiveId) || null,
      label: null,
      box: record.BBox,
      polygon: record
    });
  }
  return obstacles;
}

function findFreeBox(outer, size, obstacles, margins, step) {
  if (!outer || !size || size.width <= 0 || size.height <= 0) return null;
  const margin = finiteNumber(margins) || 20;
  const increment = finiteNumber(step) || 10;
  const minX = outer.minX + margin;
  const minY = outer.minY + margin;
  const maxX = outer.maxX - margin - size.width;
  const maxY = outer.maxY - margin - size.height;
  if (maxX < minX || maxY < minY) return null;
  for (let y = minY; y <= maxY; y += increment) {
    for (let x = minX; x <= maxX; x += increment) {
      const candidate = {
        minX: x,
        minY: y,
        maxX: x + size.width,
        maxY: y + size.height,
        width: size.width,
        height: size.height
      };
      if (!common.rectInside(candidate, outer)) continue;
      if (obstacles.some((item) => item.box && common.rectIntersects(candidate, item.box))) continue;
      return candidate;
    }
  }
  return null;
}

function pcbObstacles(pcb, options) {
  const o = options || {};
  const excludeAttributeIds = new Set(
    Array.from(o.excludeAttributeIds || [], (id) => common.text(id)).filter(Boolean)
  );
  const excludePrimitiveIds = new Set(
    Array.from(o.excludePrimitiveIds || [], (id) => common.text(id)).filter(Boolean)
  );
  const obstacles = [];
  const push = (obstacle) => {
    if (!obstacle || !obstacle.box) return;
    const id = common.text(obstacle.id);
    if (id && (excludeAttributeIds.has(id) || excludePrimitiveIds.has(id))) return;
    obstacles.push(obstacle);
  };
  const components = Array.isArray(pcb && pcb.components) ? pcb.components : [];
  const componentIdOf = (component) => common.text(component && (
    component.PrimitiveId !== undefined ? component.PrimitiveId : component.primitiveId
  ));
  const padRefId = (pad) => common.text(pad && typeof pad === 'object' ? (
    pad.PrimitiveId !== undefined ? pad.PrimitiveId
      : pad.primitiveId !== undefined ? pad.primitiveId
        : pad.id !== undefined ? pad.id : pad.ID
  ) : pad);

  // 焊盘归属仅通过 PCB componentPins 完整 PrimitiveId 建立精确映射。
  const padComponentMap = new Map();
  for (const component of components) {
    const componentId = componentIdOf(component);
    if (!componentId) continue;
    for (const pad of common.padsOfComponent(pcb, component)) {
      const primitiveId = padRefId(pad);
      if (primitiveId) padComponentMap.set(primitiveId, componentId);
    }
  }

  for (const pad of pcb && pcb.pads || []) {
    const padId = padRefId(pad);
    const componentId = padId ? (padComponentMap.get(padId) || null) : null;
    push({
      kind: '焊盘',
      id: padId || null,
      label: common.text(pad && pad.PadNumber) || null,
      componentId,
      sourceType: 'pad',
      layer: finiteNumber(pad && pad.Layer),
      box: padFrame(pad)
    });
  }
  for (const line of pcb && pcb.lines || []) {
    const x1 = finiteNumber(line && line.StartX);
    const y1 = finiteNumber(line && line.StartY);
    const x2 = finiteNumber(line && line.EndX);
    const y2 = finiteNumber(line && line.EndY);
    if ([x1, y1, x2, y2].includes(null)) continue;
    const width = Math.max(0, finiteNumber(line && line.LineWidth) || 0);
    const layer = finiteNumber(line && line.Layer);
    const isSilk = layer === 3 || layer === 4;
    push({
      kind: isSilk ? '丝印线' : '走线',
      id: common.text(line && line.PrimitiveId) || null,
      label: common.text(line && line.Net) || null,
      componentId: null,
      sourceType: isSilk ? 'board-silk' : 'board-trace',
      layer,
      box: segmentBox(x1, y1, x2, y2, width / 2),
      segment: { x1, y1, x2, y2, width }
    });
  }
  for (const via of pcb && pcb.vias || []) {
    const x = finiteNumber(via && via.X);
    const y = finiteNumber(via && via.Y);
    const diameter = finiteNumber(via && via.Diameter);
    if (x === null || y === null || diameter === null) continue;
    const maskExpansion = finiteNumber(via && via.SolderMaskExpansion);
    push({
      kind: '过孔',
      id: common.text(via && via.PrimitiveId) || null,
      label: common.text(via && via.Net) || null,
      componentId: null,
      sourceType: 'via',
      exposed: maskExpansion !== null && maskExpansion > 0,
      box: pointBox(x, y, Math.max(0, diameter) / 2)
    });
  }
  const attributeRows = Array.isArray(pcb && pcb.attributes)
    ? pcb.attributes
    : (Array.isArray(pcb && pcb.designators) ? pcb.designators : []);
  const knownAttributes = new Set();
  for (const item of attributeRows) {
    const id = common.text(item && item.PrimitiveId);
    if (!id || knownAttributes.has(id)) continue;
    knownAttributes.add(id);
    const layer = finiteNumber(item && item.Layer);
    if (layer !== 3 && layer !== 4) continue;
    const box = designatorFrame(item);
    if (!box) continue;
    push({
      kind: item.Key === 'Designator' ? '位号' : '可见属性',
      id,
      attributeId: id,
      componentId: null,
      sourceType: 'attribute',
      layer,
      label: designatorTextContent(item).slice(0, 48),
      box
    });
  }
  for (const item of pcb && pcb.strings || []) {
    const layer = finiteNumber(item && item.Layer);
    if (layer !== 3 && layer !== 4) continue;
    const box = pcbTextFrame(item, 'Text');
    push({
      kind: '丝印文本',
      id: common.text(item && item.PrimitiveId) || null,
      componentId: null,
      sourceType: 'board-silk',
      layer,
      label: common.text(item && (item.Text || item.Content)).slice(0, 48),
      box
    });
  }
  for (const [name, items] of [
    ['丝印折线', pcb && pcb.polylines],
    ['丝印弧线', pcb && pcb.arcs],
    ['丝印填充', pcb && pcb.fills],
    ['丝印区域', pcb && pcb.regions]
  ]) {
    for (const item of items || []) {
      const layer = finiteNumber(item && item.Layer);
      if (layer === 11 || (layer !== 3 && layer !== 4)) continue;
      const points = common.polygonPoints(item && (
        item.Polygon || item.polygon || item.Points || item.points
        || item.Polyline || item.polyline
      ));
      const box = geometryFrame(item, name === '丝印折线' || name === '丝印弧线' ? 'line' : 'polygon')
        || (() => {
          const bounds = common.boundsOfPoints(points);
          return bounds
            ? expandBox(bounds, Math.max(0, finiteNumber(item && item.LineWidth) || 0) / 2)
            : null;
        })();
      if (!box) continue;
      const width = Math.max(0, finiteNumber(item && item.LineWidth) || 0);
      if (points.length >= 2 && (name === '丝印折线' || name === '丝印弧线')) {
        for (let index = 0; index + 1 < points.length; index += 1) {
          const x1 = points[index][0];
          const y1 = points[index][1];
          const x2 = points[index + 1][0];
          const y2 = points[index + 1][1];
          push({
            kind: name,
            id: common.text(item && item.PrimitiveId) || null,
            label: null,
            componentId: null,
            sourceType: 'board-silk',
            layer,
            box: segmentBox(x1, y1, x2, y2, width / 2),
            segment: { x1, y1, x2, y2, width }
          });
        }
      } else {
        push({
          kind: name,
          id: common.text(item && item.PrimitiveId) || null,
          label: null,
          componentId: null,
          sourceType: 'board-silk',
          layer,
          box
        });
      }
    }
  }
  // 封装内建丝印仅纳入 3/4 层、componentLayer===1 且变换校验通过的记录。
  for (const record of pcb && pcb.builtinSilk || []) {
    if (!record || typeof record !== 'object') continue;
    const layer = finiteNumber(record.layer !== undefined ? record.layer : record.Layer);
    if (layer !== 3 && layer !== 4) continue;
    if (record.transformVerified !== true) continue;
    if (finiteNumber(record.componentLayer) !== 1) continue;
    const componentId = common.text(record.componentId !== undefined
      ? record.componentId
      : record.componentPrimitiveId);
    const sourceRecordId = common.text(record.sourceRecordId)
      || common.text(record.primitiveId)
      || 'builtin';
    const rawWidth = finiteNumber(record.strokeWidth !== undefined
      ? record.strokeWidth
      : record.width);
    const strokeWidth = rawWidth === null ? 0 : Math.max(0, rawWidth);
    const segments = Array.isArray(record.segments) ? record.segments : [];
    if (segments.length) {
      for (let segIndex = 0; segIndex < segments.length; segIndex += 1) {
        const segment = segments[segIndex] || {};
        const x1 = finiteNumber(segment.startX !== undefined ? segment.startX : segment.x1);
        const y1 = finiteNumber(segment.startY !== undefined ? segment.startY : segment.y1);
        const x2 = finiteNumber(segment.endX !== undefined ? segment.endX : segment.x2);
        const y2 = finiteNumber(segment.endY !== undefined ? segment.endY : segment.y2);
        if ([x1, y1, x2, y2].includes(null)) continue;
        if (Math.abs(x2 - x1) <= 0.01 && Math.abs(y2 - y1) <= 0.01) continue;
        push({
          kind: '内建丝印',
          id: `${componentId || 'unknown'}:${sourceRecordId}:${segIndex}`,
          sourceType: 'footprint-builtin',
          componentId: componentId || null,
          layer,
          label: null,
          box: segmentBox(x1, y1, x2, y2, strokeWidth / 2),
          segment: { x1, y1, x2, y2, width: strokeWidth }
        });
      }
      continue;
    }
    let box = common.normalizeBox(record.BBox);
    if (!box && Array.isArray(record.points) && record.points.length) {
      // 点集 BBox 为中线范围，需按线宽的一半扩展。
      const bounds = common.boundsOfPoints(record.points);
      if (bounds) box = expandBox(bounds, strokeWidth / 2);
    }
    if (!box) continue;
    push({
      kind: '内建丝印',
      id: `${componentId || 'unknown'}:${sourceRecordId}:0`,
      sourceType: 'footprint-builtin',
      componentId: componentId || null,
      layer,
      label: null,
      box
    });
  }
  return obstacles;
}

// 丝印放置只看真实障碍：焊盘、板级/内建丝印、开窗过孔；普通盖油走线与盖油过孔不阻碍丝印。
function silkObstacles(pcb, options) {
  return pcbObstacles(pcb, options).filter((obstacle) => {
    if (!obstacle) return false;
    if (obstacle.sourceType === 'board-trace') return false;
    if (obstacle.sourceType === 'via' && obstacle.exposed !== true) return false;
    return true;
  });
}

// 仅同组件内建丝印之间、或同组件内建丝印与同组件焊盘互不视为碰撞；
// 位号/板级丝印不得豁免封装内建丝印。
function areObstaclesExempt(left, right) {
  if (!left || !right) return false;
  const leftComponent = common.text(left.componentId);
  const rightComponent = common.text(right.componentId);
  if (!leftComponent || !rightComponent || leftComponent !== rightComponent) return false;
  const leftBuiltin = left.sourceType === 'footprint-builtin';
  const rightBuiltin = right.sourceType === 'footprint-builtin';
  const leftPad = left.sourceType === 'pad';
  const rightPad = right.sourceType === 'pad';
  if (leftBuiltin && rightBuiltin) return true;
  if ((leftBuiltin && rightPad) || (leftPad && rightBuiltin)) return true;
  return false;
}

function obstacleSignature(obstacle) {
  return [
    obstacle.kind,
    common.text(obstacle.id),
    common.text(obstacle.label),
    obstacle.layer === undefined ? '' : obstacle.layer
  ].join('|');
}

function designatorCollisionDetails(item, obstacles, bounds) {
  const frame = designatorFrame(item);
  if (!frame) {
    return {
      frame: null,
      collisionCount: 0,
      collisions: [],
      outsideBoard: false
    };
  }
  const outsideBoard = Boolean(bounds && !common.rectInside(frame, bounds));
  const seen = new Set();
  const collisions = [];
  for (const obstacle of obstacles) {
    if (!obstacle || !obstacleHit(obstacle, frame, 0)) continue;
    const key = obstacleSignature(obstacle);
    if (seen.has(key)) continue;
    seen.add(key);
    collisions.push({
      kind: obstacle.kind,
      id: obstacle.id || null,
      label: obstacle.label || null,
      layer: obstacle.layer === undefined ? null : obstacle.layer,
      box: obstacle.box || null
    });
  }
  return {
    frame,
    collisionCount: collisions.length + (outsideBoard ? 1 : 0),
    collisions,
    outsideBoard
  };
}

function candidateOffsets(bounds, step, maxDistance) {
  const increment = Math.max(2, finiteNumber(step) || 4);
  const limitDistance = Math.max(increment, finiteNumber(maxDistance) || 0)
    || Math.max(
      4000,
      bounds ? Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) : 4000
    );
  const limit = Math.ceil(limitDistance / increment);
  const limitSquared = limitDistance * limitDistance;
  const offsets = [];
  for (let ix = -limit; ix <= limit; ix += 1) {
    for (let iy = -limit; iy <= limit; iy += 1) {
      if (ix === 0 && iy === 0) continue;
      const dx = ix * increment;
      const dy = iy * increment;
      const distanceSquared = dx * dx + dy * dy;
      if (distanceSquared > limitSquared) continue;
      offsets.push({ dx, dy, distanceSquared });
    }
  }
  offsets.sort((left, right) => (
    left.distanceSquared - right.distanceSquared
    || Math.abs(left.dy) - Math.abs(right.dy)
    || Math.abs(left.dx) - Math.abs(right.dx)
    || left.dx - right.dx
    || left.dy - right.dy
  ));
  return offsets;
}

function findSafeDesignatorPosition(item, obstacles, bounds, safety, offsets) {
  const frame = designatorFrame(item);
  const originalX = finiteNumber(item && item.X);
  const originalY = finiteNumber(item && item.Y);
  if (!frame || originalX === null || originalY === null || !bounds) return null;
  const margin = Math.max(0, finiteNumber(safety) || 0);
  for (const offset of offsets || []) {
    const candidate = translateBox(frame, offset.dx, offset.dy);
    if (!common.rectInside(expandBox(candidate, margin), bounds)) continue;
    if (obstacles.some((obstacle) => obstacleHit(obstacle, candidate, margin))) continue;
    return {
      x: common.round(originalX + offset.dx, 3),
      y: common.round(originalY + offset.dy, 3),
      dx: offset.dx,
      dy: offset.dy,
      distance: Math.sqrt(offset.distanceSquared),
      frame: candidate
    };
  }
  return null;
}

function designatorMaxMoveDistance(frame) {
  if (!frame) return 60;
  const width = Math.max(10, finiteNumber(frame.width) || (frame.maxX - frame.minX));
  const height = Math.max(10, finiteNumber(frame.height) || (frame.maxY - frame.minY));
  return Math.min(220, Math.max(2.5 * Math.max(width, height), 60));
}

function designatorCollisionPriority(collision) {
  if (!collision) return 0;
  const list = collision.collisions || [];
  let score = collision.collisionCount || 0;
  if (collision.outsideBoard) score += 100;
  for (const item of list) {
    if (item && item.kind === '焊盘') score += 10;
  }
  return score;
}

function componentBodyFrame(pcb, component) {
  if (!component || typeof component !== 'object') return null;
  const pads = common.padsOfComponent(pcb, component);
  const boxes = pads.map((pad) => padFrame(pad)).filter(Boolean);
  if (boxes.length) return unionBoxes(boxes);
  const x = finiteNumber(component.X);
  const y = finiteNumber(component.Y);
  if (x === null || y === null) return null;
  return pointBox(x, y, 10);
}

function boxGapBetween(left, right) {
  if (!left || !right) return null;
  const dx = Math.max(0, left.minX - right.maxX, right.minX - left.maxX);
  const dy = Math.max(0, left.minY - right.maxY, right.minY - left.maxY);
  return Math.hypot(dx, dy);
}

function designatorAssociationThreshold(item) {
  const font = finiteNumber(item && item.FontSize);
  const size = font === null ? 30 : font;
  // 2027-01-01 标定：阈值 = max(40, ceil(1.1×字号)) mil、上限 120；45 号字→50mil，
  // 紧贴连接器本体下方 45.2mil 的位号视为可接受，避免把“已贴近”误判为远离。
  return Math.max(
    DESIGNATOR_ASSOCIATION_MIN_MARGIN,
    Math.min(DESIGNATOR_ASSOCIATION_MAX_MARGIN, Math.ceil(size * 1.1))
  );
}

function buildComponentBodyMap(pcb) {
  const map = new Map();
  const components = Array.isArray(pcb && pcb.components) ? pcb.components : [];
  for (const component of components) {
    const id = common.text(component && (
      component.PrimitiveId !== undefined ? component.PrimitiveId : component.primitiveId
    ));
    if (!id) continue;
    const body = componentBodyFrame(pcb, component);
    if (!body) continue;
    map.set(id, {
      id,
      designator: common.text(component.Designator) || null,
      body
    });
  }
  return map;
}

// 位号归属可读性：位号文本框与所属器件本体（焊盘包围盒，缺焊盘时组件原点）间距超过
// max(40, 字号) mil 视为远离；若与另一器件本体更近则标记为易误比对（closer-to-other）。
function designatorAssociationState(item, ownerId, componentBodies) {
  const frame = designatorFrame(item);
  if (!frame) return null;
  const bodyMap = componentBodies instanceof Map ? componentBodies : new Map();
  const owner = ownerId ? bodyMap.get(ownerId) : null;
  if (!owner || !owner.body) return null;
  const gap = boxGapBetween(frame, owner.body);
  if (gap === null) return null;
  const threshold = designatorAssociationThreshold(item);
  let nearestOther = null;
  for (const [id, info] of bodyMap.entries()) {
    if (id === ownerId || !info || !info.body) continue;
    const otherGap = boxGapBetween(frame, info.body);
    if (otherGap === null) continue;
    if (!nearestOther || otherGap < nearestOther.gap) {
      nearestOther = { id, designator: info.designator, gap: otherGap };
    }
  }
  const far = gap > threshold + 1e-6;
  const closerToOther = Boolean(nearestOther && nearestOther.gap + 10 < gap - 1e-6);
  return {
    ownerId,
    ownerDesignator: owner.designator,
    ownerBody: owner.body,
    frame,
    gap: common.round(gap, 2),
    threshold: common.round(threshold, 2),
    far,
    ambiguous: closerToOther,
    nearestOtherId: nearestOther ? nearestOther.id : null,
    nearestOtherDesignator: nearestOther ? nearestOther.designator : null,
    nearestOtherGap: nearestOther ? common.round(nearestOther.gap, 2) : null,
    issue: far || closerToOther,
    reason: far ? (closerToOther ? 'far-and-closer-to-other' : 'far-from-owner') : (closerToOther ? 'closer-to-other' : null)
  };
}

// 2027-01-02：位号文本朝向可读性。顶层丝印(Layer 3)约定水平正向不镜像；底层丝印(Layer 4)约定水平且镜像
// （从底面阅读为正）。倒置(180°)或镜像状态与所在层约定不符时判为朝向问题；90°/270° 竖排可能是有意布局，
// 不在此处自动改动。
function designatorOrientationState(item) {
  const layer = finiteNumber(item && item.Layer);
  if (layer !== 3 && layer !== 4) return null;
  const rawRotation = finiteNumber(item && item.Rotation) || 0;
  const rotation = ((Math.round(rawRotation) % 360) + 360) % 360;
  const mirror = item && item.Mirror === true;
  const expectedMirror = layer === 4;
  const inverted = rotation === 180;
  const mirrored = mirror !== expectedMirror;
  const issue = inverted || mirrored;
  return {
    layer,
    rotation,
    mirror,
    expectedMirror,
    inverted,
    mirrored,
    issue,
    targetRotation: inverted ? 0 : null,
    targetMirror: mirrored ? expectedMirror : null,
    reason: inverted && mirrored ? 'inverted-and-mirrored' : (inverted ? 'inverted-text' : (mirrored ? 'mirrored-text' : null))
  };
}

function buildDesignatorOrientationIssues(movable) {
  return (movable || [])
    .filter((entry) => entry.orientation && entry.orientation.issue)
    .map((entry) => ({
      primitiveId: entry.id,
      designator: entry.item.Value || null,
      layer: entry.orientation.layer,
      rotation: entry.orientation.rotation,
      mirror: entry.orientation.mirror,
      expectedMirror: entry.orientation.expectedMirror,
      inverted: entry.orientation.inverted,
      mirrored: entry.orientation.mirrored,
      reason: entry.orientation.reason,
      status: entry.alignStatus || 'none'
    }));
}

function designatorAlignShiftList(maxShift, step) {
  const unit = Math.max(2, finiteNumber(step) || 4);
  const limit = Math.max(unit, Math.ceil((finiteNumber(maxShift) || 80) / unit) * unit);
  const shifts = [0];
  for (let value = unit; value <= limit; value += unit) {
    shifts.push(value, -value);
  }
  return shifts;
}

// 2027-01-01：在所属器件本体四周寻找“贴近且不压焊盘/丝印/其他位号”的归位文本框。
// 仅平移（dx,dy 相对于原位号文本框），保持旋转/字号/对齐不变，安全间距与 validatePlan 同口径。
function findAssociatedDesignatorPosition(item, frame, body, obstacles, bounds, safety, threshold, otherBodies) {
  const originalX = finiteNumber(item && item.X);
  const originalY = finiteNumber(item && item.Y);
  if (!frame || !body || originalX === null || originalY === null || !bounds) return null;
  const otherBodyBoxes = (Array.isArray(otherBodies) ? otherBodies : []).filter(Boolean);
  const margin = Math.max(0, finiteNumber(safety) || 0);
  const limit = Math.max(margin + 4, finiteNumber(threshold) || DESIGNATOR_ASSOCIATION_MIN_MARGIN);
  const frameCenter = boxCenter(frame);
  const bodyCenter = boxCenter(body);
  const boxWidth = frame.maxX - frame.minX;
  const boxHeight = frame.maxY - frame.minY;
  const bodyWidth = body.maxX - body.minX;
  const bodyHeight = body.maxY - body.minY;
  // 构图安全余量：在 validatePlan/执行端 12 单位硬间距上再加 0.05 抗浮点/三位小数舍入误差。
  const checkMargin = margin + 0.05;
  const gaps = [];
  for (let gap = margin + 4; gap <= limit + 1e-6; gap += 4) gaps.push(gap);
  if (!gaps.length) gaps.push(margin + 4);
  const maxShift = Math.min(240, Math.max(80, Math.max(bodyWidth, boxWidth, bodyHeight, boxHeight) + 40));
  const shifts = designatorAlignShiftList(maxShift, 4);
  const sides = [
    { name: 'top', penalty: 0 },
    { name: 'bottom', penalty: 1 },
    { name: 'right', penalty: 2 },
    { name: 'left', penalty: 3 }
  ];
  const specs = [];
  for (const gap of gaps) {
    for (const side of sides) {
      for (const shift of shifts) {
        const score = side.penalty * 12 + Math.abs(shift) + (gap - margin) * 1.5;
        specs.push({ gap, side: side.name, penalty: side.penalty, shift, score });
      }
    }
  }
  specs.sort((left, right) => (
    left.score - right.score
    || left.penalty - right.penalty
    || Math.abs(left.shift) - Math.abs(right.shift)
    || left.gap - right.gap
    || left.side.localeCompare(right.side)
  ));
  for (const spec of specs) {
    let targetCenterX = bodyCenter.x;
    let targetCenterY = bodyCenter.y;
    if (spec.side === 'top') {
      targetCenterX += spec.shift;
      targetCenterY = body.minY - spec.gap - boxHeight / 2;
    } else if (spec.side === 'bottom') {
      targetCenterX += spec.shift;
      targetCenterY = body.maxY + spec.gap + boxHeight / 2;
    } else if (spec.side === 'right') {
      targetCenterX = body.maxX + spec.gap + boxWidth / 2;
      targetCenterY += spec.shift;
    } else {
      targetCenterX = body.minX - spec.gap - boxWidth / 2;
      targetCenterY += spec.shift;
    }
    let dx = targetCenterX - frameCenter.x;
    let dy = targetCenterY - frameCenter.y;
    // 先按计划输出的三位小数取整坐标回算位移，再校验几何，避免舍入误差压掉安全间距。
    const roundedX = common.round(originalX + dx, 3);
    const roundedY = common.round(originalY + dy, 3);
    dx = roundedX - originalX;
    dy = roundedY - originalY;
    const candidate = translateBox(frame, dx, dy);
    const actualGap = boxGapBetween(candidate, body);
    if (actualGap > limit + 1e-6) continue;
    // 归属唯一性：归位后不得比所属器件更贴近其他器件（允许 8mil 容差），
    // 与审计 ambiguous（距其他器件近 10mil 以上）同口径，避免“移完仍易误比对”。
    if (otherBodyBoxes.length) {
      let nearestOtherGap = Infinity;
      for (const otherBody of otherBodyBoxes) {
        const otherGap = boxGapBetween(candidate, otherBody);
        if (otherGap !== null && otherGap < nearestOtherGap) nearestOtherGap = otherGap;
      }
      if (nearestOtherGap + 8 < actualGap) continue;
    }
    if (!common.rectInside(expandBox(candidate, checkMargin), bounds)) continue;
    if (obstacles.some((obstacle) => obstacleHit(obstacle, candidate, checkMargin))) continue;
    return {
      x: roundedX,
      y: roundedY,
      dx,
      dy,
      distance: Math.hypot(dx, dy),
      frame: candidate,
      gap: common.round(actualGap, 2),
      side: spec.side,
      shift: spec.shift,
      edgeGap: spec.gap,
      score: spec.score
    };
  }
  return null;
}

function buildDesignatorActions(context) {
  const { pcb, bounds, ruleIds } = context;
  const alignMode = normalizeDesignatorAlignMode(context.designatorAlignMode);
  const baseObstacles = silkObstacles(pcb);
  const componentBodies = buildComponentBodyMap(pcb);
  const attributes = Array.isArray(pcb && pcb.attributes) && pcb.attributes.length
    ? pcb.attributes
    : pcb && pcb.designators || [];
  const movable = [];
  for (const item of attributes) {
    if (!item || item.Key !== 'Designator') continue;
    const layer = finiteNumber(item.Layer);
    if (layer !== 3 && layer !== 4) continue;
    if (item.ValueVisible !== true || item.PrimitiveLock === true) continue;
    const id = common.text(item.PrimitiveId);
    if (!id) continue;
    const obstacles = baseObstacles.filter((obstacle) => (
      common.text(obstacle.id) !== id
    ));
    const collision = designatorCollisionDetails(item, obstacles, bounds);
    const ownerId = common.text(item.ParentPrimitiveId);
    const association = ownerId ? designatorAssociationState(item, ownerId, componentBodies) : null;
    const orientation = designatorOrientationState(item);
    movable.push({ item, id, collision, association, orientation, alignStatus: null, alignGapAfter: null });
  }
  movable.sort((left, right) => (
    designatorCollisionPriority(right.collision) - designatorCollisionPriority(left.collision)
    || (right.association && right.association.gap || 0) - (left.association && left.association.gap || 0)
    || common.refKey(common.text(left.item.Value)).localeCompare(
      common.refKey(common.text(right.item.Value)),
      'en',
      { numeric: true }
    )
  ));
  const colliding = movable.filter((entry) => entry.collision.collisionCount > 0);
  const orientationEntries = movable
    .filter((entry) => entry.collision.collisionCount === 0 && entry.orientation && entry.orientation.issue)
    .sort((left, right) => common.refKey(common.text(left.item.Value)).localeCompare(
      common.refKey(common.text(right.item.Value)),
      'en',
      { numeric: true }
    ));
  const associationEntries = movable
    .filter((entry) => entry.collision.collisionCount === 0 && entry.association && entry.association.issue
      && !(entry.orientation && entry.orientation.issue))
    .sort((left, right) => (
      (right.association.gap || 0) - (left.association.gap || 0)
      || common.refKey(common.text(left.item.Value)).localeCompare(
        common.refKey(common.text(right.item.Value)),
        'en',
        { numeric: true }
      )
    ));
  const allAssociationEntries = movable.filter((entry) => entry.association && entry.association.issue);
  const actions = [];
  const skipped = [];
  const maxAssociationGap = movable.reduce((max, entry) => Math.max(max, entry.association ? entry.association.gap : 0), 0);
  const designatorAlign = {
    schema: DESIGNATOR_ALIGN_SCHEMA,
    mode: alignMode,
    thresholdRule: `max(${DESIGNATOR_ASSOCIATION_MIN_MARGIN}, ceil(1.1×fontSize)) mil（上限 ${DESIGNATOR_ASSOCIATION_MAX_MARGIN}）`,
    safetyMargin: PCB_DESIGNATOR_SAFETY,
    visibleDesignatorCount: movable.length,
    ownedCount: movable.filter((entry) => entry.association).length,
    farCount: movable.filter((entry) => entry.association && entry.association.far).length,
    ambiguousCount: movable.filter((entry) => entry.association && entry.association.ambiguous).length,
    associationIssueCount: allAssociationEntries.length,
    orientationIssueCount: movable.filter((entry) => entry.orientation && entry.orientation.issue).length,
    invertedCount: movable.filter((entry) => entry.orientation && entry.orientation.inverted).length,
    mirroredCount: movable.filter((entry) => entry.orientation && entry.orientation.mirrored).length,
    maxGapMil: common.round(maxAssociationGap, 2),
    plannedCount: 0,
    orientationPlannedCount: 0,
    deferredCount: 0,
    noPositionCount: 0,
    candidates: [],
    orientationIssues: []
  };
  const alignCommand = 'node scripts/run.js <工程.eprj3> --mode modify --designator-align auto';
  if (!bounds) {
    if (colliding.length || associationEntries.length || orientationEntries.length) {
      skipped.push({
        target: 'pcb.modify_attribute',
        reason: '基线 PCB 缺少有效板框，禁止自动移动位号。',
        evidence: {
          collidingCount: colliding.length,
          associationIssueCount: associationEntries.length,
          orientationIssueCount: orientationEntries.length,
          primitiveIds: [...colliding, ...orientationEntries, ...associationEntries].slice(0, 40).map((entry) => entry.id)
        }
      });
    }
    designatorAlign.orientationIssues = buildDesignatorOrientationIssues(movable);
    return { actions, skipped, obstacles: baseObstacles, designatorAlign };
  }
  // advise 模式只输出建议与证据，不生成任何位号归位/碰撞移动动作。
  if (alignMode === 'advise') {
    for (const entry of movable) {
      if (entry.association && entry.association.issue) entry.alignStatus = 'advise';
      if (entry.orientation && entry.orientation.issue) entry.alignStatus = 'advise';
    }
    if (orientationEntries.length || movable.some((entry) => entry.collision.collisionCount > 0 && entry.orientation && entry.orientation.issue)) {
      const adviseOrientation = movable.filter((entry) => entry.orientation && entry.orientation.issue);
      skipped.push({
        target: 'pcb.modify_attribute',
        reason: `--designator-align advise：检测到 ${adviseOrientation.length} 个位号文本倒置或镜像异常（顶层应水平不镜像、底层应水平镜像），仅输出建议；启用自动朝向规范化：--designator-align auto。`,
        evidence: {
          command: alignCommand,
          orientationIssueCount: adviseOrientation.length,
          orientationIssues: buildDesignatorOrientationIssues(adviseOrientation)
        }
      });
    }
    if (allAssociationEntries.length) {
      skipped.push({
        target: 'pcb.modify_attribute',
        reason: `--designator-align advise：检测到 ${allAssociationEntries.length} 个位号远离所属器件或更贴近其他器件（阈值 ${designatorAlign.thresholdRule}），仅输出建议；启用自动近位归位：--designator-align auto。`,
        evidence: {
          command: alignCommand,
          thresholdRule: designatorAlign.thresholdRule,
          safetyMargin: PCB_DESIGNATOR_SAFETY,
          maxGapMil: designatorAlign.maxGapMil,
          candidates: allAssociationEntries.slice(0, 60).map((entry) => ({
            primitiveId: entry.id,
            designator: entry.item.Value || null,
            ownerDesignator: entry.association.ownerDesignator,
            ownerGapMil: entry.association.gap,
            thresholdMil: entry.association.threshold,
            nearestOtherDesignator: entry.association.nearestOtherDesignator,
            nearestOtherGapMil: entry.association.nearestOtherGap,
            reason: entry.association.reason
          }))
        }
      });
    }
    designatorAlign.candidates = buildDesignatorAlignCandidates(movable);
    designatorAlign.orientationIssues = buildDesignatorOrientationIssues(movable);
    return { actions, skipped, obstacles: baseObstacles, designatorAlign };
  }
  const virtualObstacles = baseObstacles.map((obstacle) => Object.assign({}, obstacle));
  if (alignMode === 'off') {
    for (const entry of allAssociationEntries) entry.alignStatus = 'off';
    for (const entry of movable) {
      if (entry.orientation && entry.orientation.issue) entry.alignStatus = 'off';
    }
  }
  const queue = alignMode === 'auto' ? [...colliding, ...orientationEntries, ...associationEntries] : [...colliding];
  let movedCount = 0;
  for (let index = 0; index < queue.length; index += 1) {
    const entry = queue[index];
    const hasCollision = entry.collision.collisionCount > 0;
    const orientationInfo = entry.orientation && entry.orientation.issue ? entry.orientation : null;
    const workingItem = orientationInfo
      ? Object.assign({}, entry.item,
        orientationInfo.targetRotation !== null ? { Rotation: orientationInfo.targetRotation } : {},
        orientationInfo.targetMirror !== null ? { Mirror: orientationInfo.targetMirror } : {},
        { BBox: null })
      : entry.item;
    const workingFrame = orientationInfo ? designatorFrame(workingItem) : null;
    const canAlign = alignMode === 'auto' && entry.association && entry.association.issue;
    if (movedCount >= MAX_AUTOMATIC_DESIGNATOR_MOVES) {
      for (const rest of queue.slice(index)) {
        if ((rest.association && rest.association.issue) || (rest.orientation && rest.orientation.issue)) {
          rest.alignStatus = 'deferred';
          designatorAlign.deferredCount += 1;
        }
      }
      skipped.push({
        target: 'pcb.modify_attribute',
        reason: `达到每次计划自动移动位号上限 ${MAX_AUTOMATIC_DESIGNATOR_MOVES}，其余碰撞/远离/朝向异常位号保留供下一轮或人工复核。`,
        evidence: {
          remainingCount: queue.length - index,
          remainingDesignators: queue.slice(index).map((row) => ({
            primitiveId: row.id,
            designator: row.item.Value || null,
            collisionCount: row.collision.collisionCount,
            ownerGapMil: row.association ? row.association.gap : null,
            issue: row.association ? row.association.reason : null,
            orientationIssue: row.orientation && row.orientation.issue ? row.orientation.reason : null
          }))
        }
      });
      break;
    }
    let position = null;
    let strategyKind = null;
    if (canAlign) {
      const body = entry.association.ownerBody;
      const bodyWidth = body.maxX - body.minX;
      const bodyHeight = body.maxY - body.minY;
      const searchArea = expandBox(body, Math.max(320, bodyWidth + 240, bodyHeight + 240));
      const otherObstacles = virtualObstacles.filter((obstacle) => (
        common.text(obstacle.id) !== entry.id
        && obstacle.box
        && common.rectIntersects(searchArea, obstacle.box)
      ));
      const otherBodies = [];
      for (const [componentId, info] of componentBodies.entries()) {
        if (componentId === entry.association.ownerId) continue;
        if (info && info.body) otherBodies.push(info.body);
      }
      const aligned = findAssociatedDesignatorPosition(
        workingItem,
        workingFrame || entry.collision.frame || entry.association.frame,
        body,
        otherObstacles,
        bounds,
        PCB_DESIGNATOR_SAFETY,
        entry.association.threshold,
        otherBodies
      );
      if (aligned) {
        position = aligned;
        strategyKind = hasCollision ? 'association+collision' : 'association';
        if (orientationInfo) strategyKind += '+orientation';
      }
    }
    if (!position && (hasCollision || orientationInfo)) {
      const baseItem = workingItem;
      const baseFrame = workingFrame || designatorFrame(baseItem) || entry.collision.frame;
      const maxMoveDistance = designatorMaxMoveDistance(baseFrame);
      const offsets = orientationInfo
        ? [{ dx: 0, dy: 0, distanceSquared: 0 }, ...candidateOffsets(bounds, 4, maxMoveDistance)]
        : candidateOffsets(bounds, 4, maxMoveDistance);
      // 只保留可能影响搜索区域的障碍，避免整板障碍反复参与候选判定。
      const searchArea = expandBox(baseFrame, maxMoveDistance + PCB_DESIGNATOR_SAFETY + 4);
      const otherObstacles = virtualObstacles.filter((obstacle) => (
        common.text(obstacle.id) !== entry.id
        && obstacle.box
        && common.rectIntersects(searchArea, obstacle.box)
      ));
      const escaped = findSafeDesignatorPosition(
        baseItem,
        otherObstacles,
        bounds,
        PCB_DESIGNATOR_SAFETY,
        offsets
      );
      if (escaped) {
        position = Object.assign({}, escaped, { gap: null, side: null, shift: null });
        strategyKind = orientationInfo
          ? (hasCollision ? 'collision-escape+orientation' : 'orientation-normalize')
          : 'collision-escape';
      }
    }
    if (!position) {
      const associationOnly = !hasCollision && !orientationInfo && entry.association && entry.association.issue;
      const orientationOnly = Boolean(orientationInfo) && !hasCollision;
      if (associationOnly || orientationOnly) {
        entry.alignStatus = 'no-position';
        designatorAlign.noPositionCount += 1;
      }
      skipped.push({
        target: 'pcb.modify_attribute',
        reason: orientationInfo
          ? '位号文本倒置或镜像异常需要朝向规范化，但当前位置与周边未找到满足安全间距的候选位置，未自动调整，保留供人工处理。'
          : (associationOnly
            ? '所属器件周边未找到既贴近器件又满足安全间距的位号候选位置，未自动归位，保留供人工调整。'
            : '所属器件附近未找到满足安全间距的位号候选位置，未自动移动，保留供人工调整。'),
        evidence: {
          primitiveId: entry.id,
          designator: entry.item.Value || null,
          layer: entry.item.Layer,
          rotation: entry.item.Rotation,
          mirror: entry.item.Mirror === true,
          bbox: entry.collision.frame,
          collisionCount: entry.collision.collisionCount,
          collisions: entry.collision.collisions.slice(0, 12),
          orientation: orientationInfo ? {
            rotationBefore: orientationInfo.rotation,
            mirrorBefore: orientationInfo.mirror,
            expectedMirror: orientationInfo.expectedMirror,
            inverted: orientationInfo.inverted,
            mirrored: orientationInfo.mirrored,
            reason: orientationInfo.reason
          } : null,
          ownership: entry.association ? {
            ownerDesignator: entry.association.ownerDesignator,
            ownerGapMil: entry.association.gap,
            thresholdMil: entry.association.threshold,
            nearestOtherDesignator: entry.association.nearestOtherDesignator,
            nearestOtherGapMil: entry.association.nearestOtherGap,
            reason: entry.association.reason
          } : null,
          safetyMargin: PCB_DESIGNATOR_SAFETY,
          maxMoveDistance: (hasCollision || orientationInfo) ? designatorMaxMoveDistance(workingFrame || entry.collision.frame) : undefined,
          layoutStatus: 'skipped',
          issueType: orientationOnly ? 'designator-orientation-no-position' : (associationOnly ? 'designator-association-no-position' : 'designator-no-local-position'),
          requiresManualAction: true
        }
      });
      continue;
    }
    for (let obstacleIndex = 0; obstacleIndex < virtualObstacles.length; obstacleIndex += 1) {
      if (common.text(virtualObstacles[obstacleIndex].id) !== entry.id) continue;
      virtualObstacles[obstacleIndex] = Object.assign({}, virtualObstacles[obstacleIndex], {
        box: position.frame
      });
    }
    movedCount += 1;
    if ((entry.association && entry.association.issue) || orientationInfo) entry.alignStatus = 'planned';
    if (strategyKind.startsWith('association')) {
      entry.alignGapAfter = position.gap;
    }
    if (orientationInfo) designatorAlign.orientationPlannedCount += 1;
    designatorAlign.plannedCount += 1;
    const maxMoveDistance = (hasCollision || orientationInfo)
      ? designatorMaxMoveDistance(workingFrame || entry.collision.frame)
      : null;
    const orientationEvidence = orientationInfo ? {
      rotationBefore: orientationInfo.rotation,
      mirrorBefore: orientationInfo.mirror,
      rotationAfter: orientationInfo.targetRotation !== null ? orientationInfo.targetRotation : orientationInfo.rotation,
      mirrorAfter: orientationInfo.targetMirror !== null ? orientationInfo.targetMirror : orientationInfo.mirror,
      expectedMirror: orientationInfo.expectedMirror,
      inverted: orientationInfo.inverted,
      mirrored: orientationInfo.mirrored,
      reason: orientationInfo.reason,
      relocated: Boolean(position.dx || position.dy)
    } : null;
    const associationEvidence = entry.association ? {
      ownerId: entry.association.ownerId,
      ownerDesignator: entry.association.ownerDesignator,
      ownerBody: entry.association.ownerBody,
      ownerGapBeforeMil: entry.association.gap,
      ownerGapAfterMil: position.gap === null ? null : position.gap,
      thresholdMil: entry.association.threshold,
      nearestOtherDesignator: entry.association.nearestOtherDesignator,
      nearestOtherGapMil: entry.association.nearestOtherGap,
      reasonBefore: entry.association.reason,
      placementGapMil: position.gap === null ? null : position.gap,
      placementSide: position.side || null,
      placementShiftMil: position.shift === null || position.shift === undefined ? null : position.shift
    } : null;
    const collisionEscapeOnly = !orientationInfo && strategyKind === 'collision-escape';
    const orientationParams = orientationInfo
      ? Object.assign({},
        orientationInfo.targetRotation !== null ? { rotation: orientationInfo.targetRotation } : {},
        orientationInfo.targetMirror !== null ? { mirror: orientationInfo.targetMirror } : {})
      : {};
    actions.push({
      type: 'pcb.modify_attribute',
      target: {
        primitiveId: entry.id,
        designator: common.text(entry.item.Value) || null,
        layer: entry.item.Layer,
        autoDesignator: true,
        autoDesignatorAlign: strategyKind.startsWith('association'),
        ...(orientationInfo ? { autoDesignatorOrientation: true } : {})
      },
      params: Object.assign({
        primitiveId: entry.id,
        x: position.x,
        y: position.y
      }, orientationParams),
      placement: {
        originalFrame: entry.collision.frame,
        actualFrame: position.frame,
        originalX: entry.item.X,
        originalY: entry.item.Y,
        preservedRotation: orientationInfo && orientationInfo.targetRotation !== null ? orientationInfo.targetRotation : entry.item.Rotation,
        offsetX: position.dx,
        offsetY: position.dy,
        distance: position.distance,
        maxMoveDistance,
        safetyMargin: PCB_DESIGNATOR_SAFETY,
        collisionCount: entry.collision.collisionCount,
        collisions: entry.collision.collisions.slice(0, 12),
        alignStrategy: strategyKind,
        orientation: orientationEvidence,
        association: associationEvidence,
        strategy: collisionEscapeOnly
          ? '仅对焊盘/其他丝印/开窗过孔/板边等真实丝印碰撞，在所属器件附近以 4 单位步长、按最小位移由近到远搜索候选位置；普通盖油走线与盖油过孔不作为障碍，搜索半径受 maxMoveDistance 限制。'
          : (orientationInfo && !strategyKind.startsWith('association')
            ? '位号朝向规范化：将倒置/镜像异常的位号文本归正为水平 0°（顶层不镜像、底层镜像），优先原位，原位不安全时以 4 单位步长按最小位移搜索满足安全间距且不压焊盘/封装内建丝印/其他位号/板边的位置；仅调整位号文本，不移动器件、不改铜箔与走线。'
            : '位号归属可读性归位：以所属器件焊盘本体为基准，在上下左右四周按“贴近优先、居中优先、上/下优先于左/右”的顺序搜索满足安全间距且不压焊盘/封装内建丝印/其他位号/板边的位置，仅平移位号文本（保持旋转、字号、对齐与器件本体不动）。')
      },
      reason: collisionEscapeOnly
        ? `基线实时检测到 ${entry.item.Value || entry.id} 存在 ${entry.collision.collisionCount} 处真实丝印碰撞或越界；保持旋转不变，在最大位移 ${maxMoveDistance} 内平移至至少 ${PCB_DESIGNATOR_SAFETY} 单位安全间距的位置。`
        : (orientationInfo
          ? `${hasCollision ? `基线实时检测到 ${entry.item.Value || entry.id} 存在 ${entry.collision.collisionCount} 处真实丝印碰撞或越界；` : ''}位号 ${entry.item.Value || entry.id} 文本${orientationInfo.inverted ? `旋转 ${orientationInfo.rotation}° 倒置` : ''}${orientationInfo.inverted && orientationInfo.mirrored ? '且' : ''}${orientationInfo.mirrored ? `镜像状态异常（Mirror=${orientationInfo.mirror}，预期 ${orientationInfo.expectedMirror}）` : ''}；规范化朝向为水平 0°${orientationInfo.targetMirror !== null ? `、Mirror=${orientationInfo.targetMirror}` : ''}${position.dx || position.dy ? '，并平移至满足安全间距的最近安全位置' : '（原位满足安全间距）'}；不移动器件、不改走线与铜皮。`
          : `${hasCollision ? `基线实时检测到 ${entry.item.Value || entry.id} 存在 ${entry.collision.collisionCount} 处真实丝印碰撞或越界；` : ''}位号 ${entry.item.Value || entry.id} 距所属器件 ${entry.association.ownerDesignator || entry.association.ownerId} 本体 ${entry.association.gap} mil（阈值 ${entry.association.threshold} mil${entry.association.closerToOther ? `，且距 ${entry.association.nearestOtherDesignator || '其他器件'} 仅 ${entry.association.nearestOtherGap} mil，易误比对` : ''}）；平移至所属器件${position.side === 'top' ? '上方' : position.side === 'bottom' ? '下方' : position.side === 'left' ? '左侧' : '右侧'} ${position.gap} mil 处并保持 ${PCB_DESIGNATOR_SAFETY} 单位安全间距。`),
      sourceRuleIds: ruleIds.filter((id) => id === 'pcb_silk_no_overlap' || id === 'pcb_designator_association'),
      expectedChange: orientationInfo
        ? `将位号 ${entry.item.Value || entry.id} 从 (${entry.item.X}, ${entry.item.Y}) 旋转 ${orientationInfo.rotation}°${orientationInfo.mirror ? '/镜像' : ''}调整为水平 0°${orientationInfo.targetMirror !== null ? `、Mirror=${orientationInfo.targetMirror}` : ''}${position.dx || position.dy ? ` 并平移至 (${position.x}, ${position.y})` : '（保持坐标不变）'}${entry.association && entry.association.issue && strategyKind.startsWith('association') ? `，同时使其紧邻所属器件 ${entry.association.ownerDesignator || entry.association.ownerId}（间距 ${entry.association.gap}→${position.gap} mil）` : ''}；不修改器件、焊盘、走线与铜皮。`
        : `将位号 ${entry.item.Value || entry.id} 从 (${entry.item.X}, ${entry.item.Y}) 平移至 (${position.x}, ${position.y})${collisionEscapeOnly ? '' : `，使其紧邻所属器件 ${entry.association.ownerDesignator || entry.association.ownerId}（间距 ${entry.association.gap}→${position.gap} mil）`}；不修改器件、焊盘、走线与铜皮。`
    });
  }
  designatorAlign.candidates = buildDesignatorAlignCandidates(movable);
  designatorAlign.orientationIssues = buildDesignatorOrientationIssues(movable);
  return { actions, skipped, obstacles: virtualObstacles, designatorAlign };
}

function buildDesignatorAlignCandidates(movable) {
  return (movable || [])
    .filter((entry) => entry.association && entry.association.issue)
    .map((entry) => ({
      primitiveId: entry.id,
      designator: entry.item.Value || null,
      ownerDesignator: entry.association.ownerDesignator,
      ownerGapMil: entry.association.gap,
      thresholdMil: entry.association.threshold,
      nearestOtherDesignator: entry.association.nearestOtherDesignator,
      nearestOtherGapMil: entry.association.nearestOtherGap,
      reason: entry.association.reason,
      status: entry.alignStatus || 'none',
      gapAfterMil: entry.alignGapAfter === null || entry.alignGapAfter === undefined ? null : entry.alignGapAfter
    }))
    .sort((left, right) => (right.ownerGapMil || 0) - (left.ownerGapMil || 0));
}

function titleObstacleConflict(obstacle, candidate, clearance) {
  if (!obstacle || !candidate) return false;
  return frameHitsObstacle(obstacle, candidate, clearance);
}

function isSchematicHardObstacle(obstacle) {
  return Boolean(obstacle) && ['器件', '引脚', '矩形', '多边形'].includes(obstacle.kind);
}

function softObstacleWeight(obstacle) {
  if (!obstacle) return 1;
  if (obstacle.kind === '导线') return 1;
  if (obstacle.kind === '文本' || obstacle.kind === '可见属性') return 10;
  return 2;
}

function uniqueRoundedCoordinates(values) {
  const seen = new Set();
  const output = [];
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    const rounded = Math.round(value * 10) / 10;
    const key = rounded.toFixed(1);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(rounded);
  }
  return output;
}

function schematicAxisPositions(options) {
  const {
    titleMin,
    titleMax,
    size,
    outerMin,
    outerMax,
    sources,
    clearance,
    startKey,
    endKey
  } = options;
  const minStart = Math.max(outerMin + 2, titleMax - size);
  const maxStart = Math.min(titleMin, outerMax - size - 2);
  if (maxStart < minStart) return [];
  const positions = [
    titleMin - 4,
    (titleMin + titleMax - size) / 2,
    titleMax + 4 - size,
    minStart,
    maxStart
  ];
  for (const source of sources) {
    const box = source && source.box;
    if (!box) continue;
    positions.push(
      box[endKey] + clearance + 0.25,
      box[startKey] - clearance - 0.25 - size
    );
  }
  return uniqueRoundedCoordinates(positions)
    .filter((value) => value >= minStart - 0.01 && value <= maxStart + 0.01)
    .sort((left, right) => (
      Math.abs(left - (titleMin - 4)) - Math.abs(right - (titleMin - 4))
    ))
    .slice(0, 70);
}

function rectangleCandidatesForTitle(titleBox, geometry, obstacles, options) {
  if (!titleBox || !geometry) return [];
  const opts = options || {};
  const hardClearance = Math.max(
    0,
    finiteNumber(opts.hardClearance) === null
      ? SCHEMATIC_RECTANGLE_HARD_CLEARANCE
      : finiteNumber(opts.hardClearance)
  );
  const protectedBoxes = (opts.protectedBoxes || [])
    .map((entry) => common.normalizeBox(entry && entry.box ? entry.box : entry))
    .filter(Boolean);
  const obstacleRows = Array.isArray(obstacles) ? obstacles : [];
  const hardObstacles = obstacleRows.filter(isSchematicHardObstacle);
  const softObstacles = obstacleRows.filter((item) => (
    item && !isSchematicHardObstacle(item)
  ));
  const pageWidth = Math.max(1, geometry.maxX - geometry.minX);
  const pageHeight = Math.max(1, geometry.maxY - geometry.minY);
  const baseWidth = Math.max(24, titleBox.maxX - titleBox.minX + 6);
  const baseHeight = Math.max(20, titleBox.maxY - titleBox.minY + 6);
  const widths = uniqueRoundedCoordinates([
    baseWidth,
    ...([0.55, 0.48, 0.42, 0.36, 0.30, 0.24, 0.18, 0.13, 0.09]
      .map((ratio) => pageWidth * ratio))
  ]).filter((value) => value >= baseWidth && value <= pageWidth - 4);
  const heights = uniqueRoundedCoordinates([
    baseHeight,
    ...([0.40, 0.33, 0.27, 0.21, 0.16, 0.12, 0.09, 0.06]
      .map((ratio) => pageHeight * ratio))
  ]).filter((value) => value >= baseHeight && value <= pageHeight - 4);
  const targetWidth = Math.max(
    baseWidth,
    finiteNumber(opts.targetWidth) || Math.min(pageWidth - 4, Math.max(320, pageWidth * 0.45))
  );
  const targetHeight = Math.max(
    baseHeight,
    finiteNumber(opts.targetHeight) || Math.min(pageHeight - 4, Math.max(160, pageHeight * 0.28))
  );
  const targetArea = targetWidth * targetHeight;
  const titleCenterX = (titleBox.minX + titleBox.maxX) / 2;
  const titleCenterY = (titleBox.minY + titleBox.maxY) / 2;
  const sources = hardObstacles.concat(protectedBoxes.map((box) => ({ box })));
  const candidates = [];
  for (const width of widths) {
    const xOptions = schematicAxisPositions({
      titleMin: titleBox.minX,
      titleMax: titleBox.maxX,
      size: width,
      outerMin: geometry.minX,
      outerMax: geometry.maxX,
      sources,
      clearance: hardClearance,
      startKey: 'minX',
      endKey: 'maxX'
    });
    if (!xOptions.length) continue;
    for (const height of heights) {
      const yOptions = schematicAxisPositions({
        titleMin: titleBox.minY,
        titleMax: titleBox.maxY,
        size: height,
        outerMin: geometry.minY,
        outerMax: geometry.maxY,
        sources,
        clearance: hardClearance,
        startKey: 'minY',
        endKey: 'maxY'
      });
      if (!yOptions.length) continue;
      for (const x of xOptions) {
        for (const y of yOptions) {
          const box = common.normalizeBox({
            minX: x,
            minY: y,
            maxX: x + width,
            maxY: y + height
          });
          if (!box || !common.rectInside(box, geometry)) continue;
          if (!common.rectInside(titleBox, box)) continue;
          if (protectedBoxes.some((protectedBox) => common.rectIntersects(box, protectedBox))) {
            continue;
          }
          if (hardObstacles.some((obstacle) => (
            titleObstacleConflict(obstacle, box, hardClearance)
          ))) {
            continue;
          }
          const softHits = softObstacles.filter((obstacle) => (
            titleObstacleConflict(obstacle, box, 0)
          ));
          const weightedSoftHits = softHits.reduce(
            (total, obstacle) => total + softObstacleWeight(obstacle),
            0
          );
          const area = width * height;
          const centerX = (box.minX + box.maxX) / 2;
          const centerY = (box.minY + box.maxY) / 2;
          const score = weightedSoftHits * 1e7
            + Math.abs(Math.log(area / targetArea)) * 10000
            + Math.hypot(centerX - titleCenterX, centerY - titleCenterY) * 2;
          candidates.push({
            box,
            width,
            height,
            area,
            hardClearance,
            softBorderConflicts: softHits.map((obstacle) => ({
              kind: obstacle.kind,
              id: obstacle.id || null,
              label: obstacle.label || null,
              box: obstacle.box || null
            })),
            score
          });
        }
      }
    }
  }
  return candidates
    .sort((left, right) => left.score - right.score);
}

function schematicWireKey(x, y) {
  return `${Math.round(x * 10)}:${Math.round(y * 10)}`;
}

function schematicPartContentFrame(page, part) {
  if (!part) return null;
  const boxes = [];
  const pins = page && page.pins && page.pins[part.PrimitiveId];
  if (Array.isArray(pins) && pins.length) {
    const points = pins
      .map((pin) => [finiteNumber(pin.X), finiteNumber(pin.Y)])
      .filter((point) => point[0] !== null && point[1] !== null);
    const bounds = common.boundsOfPoints(points);
    if (bounds) boxes.push(expandBox(bounds, 2));
  }
  for (const attribute of page && page.attributes || []) {
    if (!attribute || common.text(attribute.ParentPrimitiveId) !== common.text(part.PrimitiveId)) continue;
    if (attribute.ValueVisible !== true && attribute.KeyVisible !== true) continue;
    const content = [
      attribute.KeyVisible ? common.text(attribute.Key) : '',
      attribute.ValueVisible ? common.text(attribute.Value) : ''
    ].filter(Boolean).join(':');
    if (!content) continue;
    const box = schematicObservedTextFrame(attribute, 'Value', 15, 0);
    if (box) boxes.push(box);
  }
  if (!boxes.length) {
    const x = finiteNumber(part.X);
    const y = finiteNumber(part.Y);
    if (x === null || y === null) return null;
    boxes.push(pointBox(x, y, 20));
  }
  return unionBoxes(boxes);
}

function buildSchematicWireGraph(page) {
  const wires = [];
  const byKey = new Map();
  const addAtKey = (key, entry) => {
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(entry);
  };
  for (const wire of page && page.wires || []) {
    const line = wire && wire.Line;
    if (!Array.isArray(line) || line.length < 4) continue;
    const x1 = finiteNumber(line[0]);
    const y1 = finiteNumber(line[1]);
    const x2 = finiteNumber(line[2]);
    const y2 = finiteNumber(line[3]);
    if ([x1, y1, x2, y2].includes(null)) continue;
    const width = Math.max(1, finiteNumber(wire && wire.LineWidth) || 1);
    const entry = {
      wire,
      id: common.text(wire && wire.PrimitiveId) || `wire-${wires.length + 1}`,
      x1,
      y1,
      x2,
      y2,
      net: common.text(wire && wire.Net),
      box: segmentBox(x1, y1, x2, y2, width / 2)
    };
    wires.push(entry);
    addAtKey(schematicWireKey(x1, y1), entry);
    addAtKey(schematicWireKey(x2, y2), entry);
  }
  const wiresAt = (x, y) => {
    const found = [];
    const seen = new Set();
    const add = (entry) => {
      if (!entry || seen.has(entry.id)) return;
      seen.add(entry.id);
      found.push(entry);
    };
    (byKey.get(schematicWireKey(x, y)) || []).forEach(add);
    if (found.length) return found;
    for (const entry of wires) {
      if (x < entry.box.minX - 0.5 || x > entry.box.maxX + 0.5
        || y < entry.box.minY - 0.5 || y > entry.box.maxY + 0.5) continue;
      const dx = entry.x2 - entry.x1;
      const dy = entry.y2 - entry.y1;
      const length = Math.hypot(dx, dy);
      if (length < 1e-6) continue;
      const distance = Math.abs(dy * (x - entry.x1) - dx * (y - entry.y1)) / length;
      if (distance <= 0.75) add(entry);
    }
    return found;
  };
  const collectWires = (seeds) => {
    const seen = new Set();
    const queue = [];
    const collected = [];
    const add = (entry) => {
      if (!entry || seen.has(entry.id)) return;
      seen.add(entry.id);
      queue.push(entry);
    };
    (seeds || []).forEach(add);
    while (queue.length) {
      const entry = queue.shift();
      collected.push(entry);
      for (const [x, y] of [[entry.x1, entry.y1], [entry.x2, entry.y2]]) {
        (byKey.get(schematicWireKey(x, y)) || []).forEach(add);
      }
    }
    return collected;
  };
  return { wires, wiresAt, collectWires };
}

function buildSchematicModules(page, formalTitles, nonTitleTexts) {
  const graph = buildSchematicWireGraph(page);
  const parts = [];
  for (const part of page && page.parts || []) {
    const id = common.text(part && part.PrimitiveId);
    if (!id) continue;
    const box = schematicPartContentFrame(page, part);
    if (!box) continue;
    const center = boxCenter(box);
    parts.push({
      part,
      id,
      designator: common.text(part && part.Designator) || id,
      box,
      cx: center.x,
      cy: center.y,
      nets: new Set()
    });
  }
  for (const entry of parts) {
    const pins = page && page.pins && page.pins[entry.id];
    const seeds = [];
    for (const pin of Array.isArray(pins) ? pins : []) {
      const x = finiteNumber(pin.X);
      const y = finiteNumber(pin.Y);
      if (x === null || y === null) continue;
      seeds.push(...graph.wiresAt(x, y));
    }
    for (const wire of graph.collectWires(seeds)) {
      if (wire.net) entry.nets.add(wire.net);
    }
  }
  const allPinKeys = new Set();
  for (const part of parts) {
    const pins = page && page.pins && page.pins[part.id];
    for (const pin of Array.isArray(pins) ? pins : []) {
      const x = finiteNumber(pin.X);
      const y = finiteNumber(pin.Y);
      if (x === null || y === null) continue;
      allPinKeys.add(schematicWireKey(x, y));
    }
  }
  const wireEndpointDegree = new Map();
  for (const wire of graph.wires) {
    for (const [x, y] of [[wire.x1, wire.y1], [wire.x2, wire.y2]]) {
      const key = schematicWireKey(x, y);
      wireEndpointDegree.set(key, (wireEndpointDegree.get(key) || 0) + 1);
    }
  }
  const modules = formalTitles.map((title) => {
    const rawX = finiteNumber(title.item && title.item.X);
    const rawY = finiteNumber(title.item && title.item.Y);
    return {
      id: title.primitiveId || common.text(title.item && title.item.PrimitiveId),
      title,
      content: title.content,
      titleBox: title.box,
      primitiveId: title.primitiveId,
      anchorX: rawX !== null ? rawX : title.box.minX,
      anchorY: rawY !== null ? rawY : title.box.minY,
      ownedParts: [],
      wires: [],
      items: [],
      contentBox: null,
      invalidReason: null
    };
  });
  if (!modules.length) return { modules: [], parts: [] };
  // 1) 按标题 X 锚点分列；列间切分线取内容投影的最大空白间隙。
  const sortedModules = [...modules].sort((left, right) => left.anchorX - right.anchorX);
  const columns = [];
  for (const module of sortedModules) {
    const last = columns[columns.length - 1];
    if (!last || Math.abs(module.anchorX - last.meanX) > 60) {
      columns.push({
        modules: [module],
        sumX: module.anchorX,
        meanX: module.anchorX,
        cutBefore: null
      });
    } else {
      last.modules.push(module);
      last.sumX += module.anchorX;
      last.meanX = last.sumX / last.modules.length;
    }
  }
  const coverage = parts.map((part) => [part.box.minX, part.box.maxX])
    .concat(modules.map((module) => [module.titleBox.minX, module.titleBox.maxX]))
    .sort((left, right) => left[0] - right[0]);
  const mergedCoverage = [];
  for (const interval of coverage) {
    const last = mergedCoverage[mergedCoverage.length - 1];
    if (!last || interval[0] > last[1]) mergedCoverage.push([interval[0], interval[1]]);
    else last[1] = Math.max(last[1], interval[1]);
  }
  const xGaps = [];
  for (let index = 1; index < mergedCoverage.length; index += 1) {
    const width = mergedCoverage[index][0] - mergedCoverage[index - 1][1];
    if (width > 0.5) {
      xGaps.push({
        min: mergedCoverage[index - 1][1],
        max: mergedCoverage[index][0],
        width,
        center: (mergedCoverage[index - 1][1] + mergedCoverage[index][0]) / 2
      });
    }
  }
  for (let index = 0; index + 1 < columns.length; index += 1) {
    const leftMean = columns[index].meanX;
    const rightMean = columns[index + 1].meanX;
    const gap = xGaps
      .filter((item) => item.center > leftMean && item.center < rightMean)
      .sort((left, right) => right.width - left.width)[0];
    columns[index + 1].cutBefore = gap ? gap.center : (leftMean + rightMean) / 2;
  }
  const columnIndexOf = (x) => {
    let index = 0;
    for (let columnIndex = 1; columnIndex < columns.length; columnIndex += 1) {
      if (x > columns[columnIndex].cutBefore) index = columnIndex;
    }
    return index;
  };
  for (const module of modules) module.columnIndex = columnIndexOf(module.anchorX);
  // 2) 列内按标题 Y 锚点归属；无标题列留待全局就近归属。
  const ownerByPartId = new Map();
  for (const part of parts) {
    const column = columns[columnIndexOf(part.cx)];
    if (!column || !column.modules.length) continue;
    let best = null;
    let bestScore = Infinity;
    for (const module of column.modules) {
      const score = Math.hypot(part.cx - module.anchorX, part.cy - module.anchorY);
      if (score < bestScore
        || (Math.abs(score - bestScore) <= 1e-6 && best && module.anchorY < best.anchorY)) {
        bestScore = score;
        best = module;
      }
    }
    if (best) ownerByPartId.set(part.id, best);
  }
  for (const part of parts) {
    if (ownerByPartId.has(part.id)) continue;
    let best = null;
    let bestScore = Infinity;
    for (const module of modules) {
      const score = Math.hypot(part.cx - module.anchorX, part.cy - module.anchorY);
      if (score < bestScore) {
        bestScore = score;
        best = module;
      }
    }
    if (best) ownerByPartId.set(part.id, best);
  }
  // 3) 网络修正：非电源网络只连接唯一另一模块时，把叶子器件归并到该模块。
  const powerNetPattern = /^(?:[ADP]?GND|VSS|VEE|VCC|VDD|VBAT|BAT[+-]?|VBUS|VIN|VOUT|\+?3V3|\+?5V|3\.3V|5V)$/i;
  const netParts = new Map();
  for (const part of parts) {
    for (const net of part.nets) {
      const name = net.trim();
      if (!name || powerNetPattern.test(name)) continue;
      if (!netParts.has(name)) netParts.set(name, []);
      netParts.get(name).push(part);
    }
  }
  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false;
    for (const part of parts) {
      const nets = [...part.nets].map((net) => net.trim())
        .filter((net) => net && !powerNetPattern.test(net));
      if (new Set(nets).size !== 1) continue;
      const others = (netParts.get(nets[0]) || []).filter((item) => item.id !== part.id);
      if (!others.length) continue;
      const otherModules = new Set(others.map((item) => ownerByPartId.get(item.id)).filter(Boolean));
      if (otherModules.size !== 1) continue;
      const target = [...otherModules][0];
      if (target && ownerByPartId.get(part.id) !== target) {
        ownerByPartId.set(part.id, target);
        changed = true;
      }
    }
    if (!changed) break;
  }
  // 4) 计算每个模块的完整内容包围盒与指标项。
  for (const module of modules) {
    module.ownedParts = parts.filter((part) => ownerByPartId.get(part.id) === module);
    if (!module.ownedParts.length) {
      module.invalidReason = '标题未匹配到任何器件，未生成空框';
      continue;
    }
    const items = [{
      kind: '标题',
      id: module.primitiveId || null,
      label: module.content,
      box: module.titleBox
    }];
    for (const part of module.ownedParts) {
      items.push({
        kind: '器件',
        id: part.id,
        label: part.designator,
        box: part.box
      });
    }
    const seeds = [];
    for (const part of module.ownedParts) {
      const pins = page && page.pins && page.pins[part.id];
      for (const pin of Array.isArray(pins) ? pins : []) {
        const x = finiteNumber(pin.X);
        const y = finiteNumber(pin.Y);
        if (x === null || y === null) continue;
        seeds.push(...graph.wiresAt(x, y));
      }
    }
    const wires = graph.collectWires(seeds);
    module.wires = wires;
    const ownedPinKeys = new Set();
    for (const part of module.ownedParts) {
      const pins = page && page.pins && page.pins[part.id];
      for (const pin of Array.isArray(pins) ? pins : []) {
        const x = finiteNumber(pin.X);
        const y = finiteNumber(pin.Y);
        if (x === null || y === null) continue;
        ownedPinKeys.add(schematicWireKey(x, y));
      }
    }
    // 网络标签实测几何：快照 attributes 中网络标签以 Key=Name/Value=<网名> 挂在导线 ParentPrimitiveId 下，
    // 其 BBox 来自实时 getPrimitivesBBox，比按字号估算的 “端点 ±9 + 字宽” 更准（旋转/对齐/短网名均适用）。
    // 实测案例：DW01A 模块 D12 标签估算 maxX=605.2，实测 BBox maxX=592.8；VCC/BAT+ 标签估算 minY=191，实测 minY=200。
    const attrsByParent = new Map();
    for (const attr of (page && page.attributes) || []) {
      const pid = common.text(attr && attr.ParentPrimitiveId);
      const box = attr && attr.BBox ? common.normalizeBox(attr.BBox) : null;
      if (!pid || !box) continue;
      if (!attrsByParent.has(pid)) attrsByParent.set(pid, []);
      attrsByParent.get(pid).push({
        value: common.text(attr.Value),
        key: common.text(attr.Key),
        box
      });
    }
    const seenLabelKeys = new Set();
    for (const wire of wires) {
      items.push({
        kind: '导线',
        id: wire.id,
        label: wire.net || null,
        box: wire.box
      });
      if (!wire.net) continue;
      for (const [x, y] of [[wire.x1, wire.y1], [wire.x2, wire.y2]]) {
        const key = schematicWireKey(x, y);
        // 悬空导线端点（不接任何器件引脚且非多线节点）对应网络标签，文字从端点向右延伸。
        if (ownedPinKeys.has(key) || allPinKeys.has(key)) continue;
        if ((wireEndpointDegree.get(key) || 0) !== 1) continue;
        if (seenLabelKeys.has(key)) continue;
        seenLabelKeys.add(key);
        const labelWidth = estimateTextWidth(wire.net, 14);
        const estimatedBox = {
          minX: x,
          minY: y - 9,
          maxX: x + labelWidth,
          maxY: y + 9
        };
        let labelBox = estimatedBox;
        let geometrySource = 'estimated-endpoint';
        const wireAttrs = attrsByParent.get(wire.id) || [];
        const measured = wireAttrs.find((attr) => attr.value === wire.net && attr.box)
          || wireAttrs.find((attr) => attr.key === 'Name' && attr.value && attr.box);
        if (measured && measured.box) {
          // 外扩 1 个坐标单位保留视觉边距，与框 padding 口径一致。
          labelBox = expandBox(measured.box, 1);
          geometrySource = 'measured-attribute-bbox';
        }
        items.push({
          kind: '网络标签',
          id: `${wire.id}:label`,
          label: wire.net,
          box: labelBox,
          geometrySource
        });
      }
    }
    module.items = items;
    module.contentBox = unionBoxes(items.map((item) => item.box));
    if (!module.contentBox) module.invalidReason = '模块内容缺少可信几何';
  }
  // 5) 邻近模块内容的其他说明文本（距离 ≤12 单位）并入最近模块内容框，避免框边穿过文本。
  // 技能自身版本戳（JLC-EDA-LIVE ...）是元数据而非模块内容，排除在归属之外。
  const noteTexts = (nonTitleTexts || []).filter((text) => (
    text && text.box && text.id && !isSkillAnnotationText(text.content)
  ));
  const noteOwner = new Map();
  for (const note of noteTexts) {
    let best = null;
    let bestGap = Infinity;
    for (const module of modules) {
      if (!module.contentBox || module.invalidReason) continue;
      const gap = schematicBoxGap(note.box, module.contentBox);
      if (gap === null || gap > 12) continue;
      if (gap < bestGap) {
        bestGap = gap;
        best = module;
      }
    }
    if (!best) continue;
    noteOwner.set(note.id, best);
    best.items.push({
      kind: '说明文本',
      id: note.id,
      label: note.content.slice(0, 48),
      box: note.box
    });
    best.contentBox = unionBoxes(best.items.map((item) => item.box));
  }
  return { modules, parts, noteOwner };
}

function schematicRectsOverlap(left, right) {
  if (!left || !right) return false;
  const overlapX = Math.min(left.maxX, right.maxX) - Math.max(left.minX, right.minX);
  const overlapY = Math.min(left.maxY, right.maxY) - Math.max(left.minY, right.minY);
  return overlapX > SCHEMATIC_GEOMETRY_TOLERANCE
    && overlapY > SCHEMATIC_GEOMETRY_TOLERANCE;
}

const SCHEMATIC_MODULE_MIN_WIDTH = 60;
const SCHEMATIC_MODULE_MIN_HEIGHT = 36;
const SCHEMATIC_GEOMETRY_TOLERANCE = 0.01;
const SCHEMATIC_TITLE_MIN_INSET = 1;

function titleBlockBlocks(status) {
  return status === 'manual' || status === 'blocked';
}

function schematicTitleBlockInfo(page) {
  const source = page || {};
  const provided = source.titleBlockGeometry && typeof source.titleBlockGeometry === 'object'
    ? source.titleBlockGeometry
    : {};
  const baseGeometry = {};
  for (const key of [
    'schema', 'status', 'source', 'reliable', 'confidence', 'pageIdentity', 'pageBounds',
    'sheetFrameBox', 'titleBlockBox', 'candidateTitleBlockBox', 'candidateTitleBlockBoxes',
    'template', 'placement', 'embeddedDerivation', 'explicit', 'lineage', 'failureReasons',
    'failureDetails', 'evidenceDigest', 'parserVersion'
  ]) {
    if (provided[key] !== undefined) baseGeometry[key] = provided[key];
  }
  const blocked = provided.status === 'blocked';
  if (source.showTitleBlock !== true && provided.status === 'not_applicable') {
    return {
      status: 'not_applicable',
      geometry: Object.assign({}, baseGeometry, {
        box: null,
        source: 'not_applicable',
        reliable: false,
        derivation: common.text(provided.derivation) || '页面 showTitleBlock=false，未启用标题栏。'
      }),
      obstacle: null
    };
  }
  if (source.showTitleBlock !== true) {
    return {
      status: 'not_applicable',
      geometry: {
        box: null,
        source: 'not_applicable',
        reliable: false,
        derivation: '页面 showTitleBlock=false，未启用标题栏。'
      },
      obstacle: null
    };
  }
  const providedBox = common.normalizeBox(provided.box || provided.titleBlockBox);
  if (provided.reliable === true && providedBox && providedBox.width > 0 && providedBox.height > 0) {
    return {
      status: 'ready',
      geometry: Object.assign({}, baseGeometry, {
        box: providedBox,
        source: common.text(provided.source) || 'explicit-page-box',
        reliable: true,
        derivation: common.text(provided.derivation) || '页面提供了可验证的标题栏 BBox。'
      }),
      obstacle: {
        kind: '标题栏',
        id: 'title-block',
        label: '标题栏固定区域',
        source: common.text(provided.source) || 'explicit-page-box',
        box: providedBox
      }
    };
  }
  const status = blocked ? 'blocked' : 'manual';
  return {
    status,
    geometry: Object.assign({}, baseGeometry, {
      status,
      box: null,
      source: common.text(provided.source) || 'unresolved',
      reliable: false,
      derivation: common.text(provided.derivation)
        || (blocked
          ? '标题栏几何来源校验失败（显式 BBox 失效或页面身份冲突），已阻塞，需人工重新确认。'
          : '页面启用了标题栏，但当前快照未提供可验证的标题栏/图框 BBox；不得由页面外框、Width/Height 或硬编码模板尺寸猜测。')
    }),
    obstacle: null
  };
}

function rectInsideTolerance(inner, outer, tolerance) {
  if (!inner || !outer) return false;
  const tol = finiteNumber(tolerance) || 0;
  return inner.minX >= outer.minX - tol
    && inner.minY >= outer.minY - tol
    && inner.maxX <= outer.maxX + tol
    && inner.maxY <= outer.maxY + tol;
}

function schematicFrameContainsBox(frame, box) {
  if (!frame || !box) return false;
  if (frame.kind === 'polygon' && frame.record && frame.record.item) {
    const expanded = expandBox(box, SCHEMATIC_GEOMETRY_TOLERANCE);
    return common.rectInsidePolygon(expanded, frame.record.item)
      || common.rectInside(expandBox(box, SCHEMATIC_GEOMETRY_TOLERANCE), frame.box);
  }
  return rectInsideTolerance(box, frame.box, SCHEMATIC_GEOMETRY_TOLERANCE);
}

// 技能自身写入原理图/PCB 的版本说明文本（如 “JLC-EDA-LIVE V1.2 | 2026-12-27 | ...”）。
// 这类标注属于技能元数据，不是用户设计内容：不参与模块内容包围盒归属，也不作为框边冲突障碍，
// 避免版本戳落在模块角部时把内容包围盒撑进标题栏避让区（2026-12-29 DW01A 模块实测案例）。
const SKILL_ANNOTATION_PATTERN = /JLC[\s_-]*EDA[\s_-]*LIVE/i;
function isSkillAnnotationText(content) {
  return SKILL_ANNOTATION_PATTERN.test(common.text(content));
}

function schematicTextInputs(page) {
  const formalTitleItems = (page && page.texts || [])
    .map((item) => ({
      item,
      content: common.text(item && item.Content),
      primitiveId: common.text(item && item.PrimitiveId),
      box: schematicObservedTextFrame(item, 'Content', 14, 0)
    }))
    .filter((entry) => entry.content.startsWith('◆') && entry.box);
  const formalTitleIds = new Set(formalTitleItems.map((entry) => entry.primitiveId).filter(Boolean));
  const formalTitles = formalTitleItems.map((entry) => ({
    item: entry.item,
    content: entry.content,
    primitiveId: entry.primitiveId,
    box: entry.box
  }));
  const nonTitleTexts = (page && page.texts || [])
    .map((item) => ({
      item,
      id: common.text(item && item.PrimitiveId),
      content: common.text(item && item.Content),
      box: schematicObservedTextFrame(item, 'Content', 14, 4)
    }))
    .filter((entry) => entry.box
      && !entry.content.startsWith('◆')
      && !formalTitleIds.has(entry.id));
  return { formalTitles, nonTitleTexts };
}

function schematicTitleBusinessRequirements(page, options) {
  const pageRequirements = page && page.titlePolicyRequirements && typeof page.titlePolicyRequirements === 'object'
    ? page.titlePolicyRequirements
    : {};
  const optionRequirements = options && options.titlePolicyRequirements && typeof options.titlePolicyRequirements === 'object'
    ? options.titlePolicyRequirements
    : {};
  const merged = Object.assign({}, pageRequirements, optionRequirements);
  return {
    uniformCorner: merged.uniformCorner === true,
    uniformInset: merged.uniformInset === true
  };
}

function schematicTitleMetrics(module, frameBox, padding, contentBox) {
  const titleBox = module && module.titleBox || null;
  const inset = titleBox && frameBox ? Math.min(
    titleBox.minX - frameBox.minX,
    titleBox.minY - frameBox.minY,
    frameBox.maxX - titleBox.maxX,
    frameBox.maxY - titleBox.maxY
  ) : null;
  const titleFullyInside = Boolean(titleBox && frameBox && rectInsideTolerance(
    titleBox,
    frameBox,
    SCHEMATIC_GEOMETRY_TOLERANCE
  ));
  let titleCorner = 'unknown';
  if (titleBox && frameBox) {
    const titleCx = (titleBox.minX + titleBox.maxX) / 2;
    const titleCy = (titleBox.minY + titleBox.maxY) / 2;
    const frameCx = (frameBox.minX + frameBox.maxX) / 2;
    const frameCy = (frameBox.minY + frameBox.maxY) / 2;
    const dx = titleCx - frameCx;
    const dy = titleCy - frameCy;
    const toleranceX = Math.max(1, (frameBox.maxX - frameBox.minX) * 0.1);
    const toleranceY = Math.max(1, (frameBox.maxY - frameBox.minY) * 0.1);
    const horizontal = Math.abs(dx) <= toleranceX ? 'center' : (dx < 0 ? 'left' : 'right');
    const vertical = Math.abs(dy) <= toleranceY ? 'center' : (dy > 0 ? 'top' : 'bottom');
    titleCorner = horizontal === 'center' || vertical === 'center'
      ? 'center'
      : `${vertical}-${horizontal}`;
  }
  const coreItems = (module && module.items || []).filter((item) => item && item.kind !== '标题');
  const coreBox = unionBoxes(coreItems.map((item) => item.box));
  const titleCoreGap = titleBox && coreBox ? schematicBoxGap(titleBox, coreBox) : null;
  const contentArea = contentBox
    ? Math.max(0, contentBox.maxX - contentBox.minX) * Math.max(0, contentBox.maxY - contentBox.minY)
    : 0;
  const frameArea = frameBox
    ? Math.max(0, frameBox.maxX - frameBox.minX) * Math.max(0, frameBox.maxY - frameBox.minY)
    : 0;
  const minInset = finiteNumber(padding) !== null ? padding : SCHEMATIC_TITLE_MIN_INSET;
  const titlePlacementOk = Boolean(
    titleBox
    && frameBox
    && titleFullyInside
    && inset !== null
    && inset >= minInset - SCHEMATIC_GEOMETRY_TOLERANCE
  );
  return {
    titleAnchorPolicy: 'preserve-original',
    titleCorner,
    titleInset: inset === null ? null : common.round(inset, 2),
    titleInsetMin: minInset,
    titlePlacementOk,
    titlePolicySatisfied: titlePlacementOk,
    titleCoreGap: titleCoreGap === null ? null : common.round(titleCoreGap, 2),
    contentOccupancyRatio: frameArea > 0 ? common.round(contentArea / frameArea, 3) : null
  };
}

function schematicFrameCandidates(page) {
  const candidates = [];
  for (const item of page && page.rectangles || []) {
    const box = rectangleFrame(item);
    if (!box) continue;
    candidates.push({
      id: common.text(item && item.PrimitiveId) || null,
      kind: 'rectangle',
      sourceType: 'existing-rectangle',
      box,
      item
    });
  }
  for (const item of page && page.polygons || []) {
    if (!common.validClosedPolygon(item)) continue;
    const record = common.polygonRecord(item);
    if (!record || !record.BBox) continue;
    candidates.push({
      id: common.text(item && item.PrimitiveId) || null,
      kind: 'polygon',
      sourceType: 'existing-polygon',
      box: record.BBox,
      record,
      item
    });
  }
  return candidates;
}

function analyzeSchematicPageFrames(page, options) {
  const o = options || {};
  const padding = finiteNumber(o.padding) !== null ? o.padding : SCHEMATIC_TITLE_MIN_INSET;
  const titleBlock = schematicTitleBlockInfo(page);
  const textInputs = schematicTextInputs(page);
  const built = buildSchematicModules(page, textInputs.formalTitles, textInputs.nonTitleTexts);
  const modules = built.modules || [];
  const frames = schematicFrameCandidates(page);
  const geometry = page && page.geometry || null;

  const evaluateFrame = (frame, module) => {
    const expectedItems = module.items && module.items.length
      ? module.items
      : [{
        kind: '标题',
        id: module.primitiveId || null,
        label: module.content,
        box: module.titleBox
      }];
    const missingOwnedObjects = [];
    let coveredOwnedContentCount = 0;
    for (const item of expectedItems) {
      if (!item || !item.box) continue;
      if (schematicFrameContainsBox(frame, item.box)) {
        coveredOwnedContentCount += 1;
      } else {
        missingOwnedObjects.push({
          module: module.content,
          moduleId: module.primitiveId || null,
          objectType: item.kind || '对象',
          objectId: item.id || null,
          label: item.label || null,
          bbox: item.box,
          reason: item.kind === '标题'
            ? '模块标题未完整落在分区框内'
            : `所属${item.kind || '对象'}未完整落在分区框内`
        });
      }
    }
    const expectedOwnedContentCount = expectedItems.filter((item) => item && item.box).length;
    const intrudingObjects = [];
    for (const other of modules) {
      if (!other || other.id === module.id) continue;
      for (const item of other.items || []) {
        if (!item || !item.box) continue;
        if (!schematicRectsOverlap(frame.box, item.box)) continue;
        intrudingObjects.push({
          frameId: frame.id || null,
          module: module.content,
          foreignModule: other.content,
          foreignModuleId: other.primitiveId || null,
          objectType: item.kind || '对象',
          objectId: item.id || null,
          label: item.label || null,
          bbox: item.box,
          reason: `其他模块“${other.content}”的${item.kind || '对象'}落入当前框内`
        });
      }
    }
    const borderConflicts = [];
    if (!geometry || !rectInsideTolerance(frame.box, geometry, SCHEMATIC_GEOMETRY_TOLERANCE)) {
      borderConflicts.push({
        kind: '页面边界',
        id: null,
        label: '越出页面可用区',
        source: 'schematic.pages.geometry',
        box: geometry,
        reason: '分区框越出页面有效边界'
      });
    }
    if (titleBlockBlocks(titleBlock.status)) {
      borderConflicts.push({
        kind: '标题栏',
        id: 'title-block',
        label: titleBlock.status === 'blocked' ? '标题栏几何已阻塞，需人工确认' : '标题栏几何不可用，需人工确认',
        source: titleBlock.geometry && titleBlock.geometry.source || 'unresolved',
        box: null,
        reason: titleBlock.status === 'blocked'
          ? '标题栏几何来源校验失败（显式 BBox 失效或页面身份冲突），不能宣称已避让标题栏'
          : '无法可靠取得标题栏 BBox，不能宣称已避让标题栏'
      });
    } else if (titleBlock.status === 'ready' && titleBlock.obstacle
      && schematicRectsOverlap(frame.box, titleBlock.obstacle.box)) {
      borderConflicts.push({
        kind: '标题栏',
        id: 'title-block',
        label: '标题栏固定区域',
        source: titleBlock.obstacle.source,
        box: titleBlock.obstacle.box,
        reason: '分区框侵入已确认的标题栏固定区域'
      });
    }
    const titleMetrics = schematicTitleMetrics(module, frame.box, padding, module.contentBox);
    return {
      frame,
      frameId: frame.id || null,
      frameType: frame.kind,
      sourceType: frame.sourceType,
      frameBox: frame.box,
      titleCovered: Boolean(module.titleBox && schematicFrameContainsBox(frame, module.titleBox)),
      expectedOwnedContentCount,
      coveredOwnedContentCount,
      ownedContentCoverage: expectedOwnedContentCount > 0
        ? coveredOwnedContentCount / expectedOwnedContentCount
        : 0,
      missingOwnedObjects,
      missingOwnedContentCount: missingOwnedObjects.length,
      intrudingObjects,
      contentConflictCount: intrudingObjects.length,
      borderConflicts,
      borderConflictCount: borderConflicts.length,
      titleMetrics
    };
  };

  const moduleCandidates = new Map();
  const selectedByModule = new Map();
  for (const module of modules) {
    const covering = frames.filter((frame) => (
      module.titleBox && schematicFrameContainsBox(frame, module.titleBox)
    ));
    const extra = frames.filter((frame) => !covering.includes(frame) && (
      (module.titleBox && schematicRectsOverlap(frame.box, module.titleBox))
      || (module.contentBox && schematicRectsOverlap(frame.box, module.contentBox))
    )).slice(0, 6);
    const evaluatedCovering = covering.map((frame) => evaluateFrame(frame, module));
    const evaluatedExtra = extra.map((frame) => evaluateFrame(frame, module));
    evaluatedCovering.sort((left, right) => (
      (right.ownedContentCoverage - left.ownedContentCoverage)
      || ((right.frame.box.maxX - right.frame.box.minX) * (right.frame.box.maxY - right.frame.box.minY)
        - (left.frame.box.maxX - left.frame.box.minX) * (left.frame.box.maxY - left.frame.box.minY))
    ));
    moduleCandidates.set(module.id, evaluatedCovering.concat(evaluatedExtra));
    selectedByModule.set(module.id, evaluatedCovering[0] || null);
  }

  const results = modules.map((module) => {
    const selected = selectedByModule.get(module.id) || null;
    const expectedItems = module.items && module.items.length
      ? module.items
      : [{
        kind: '标题',
        id: module.primitiveId || null,
        label: module.content,
        box: module.titleBox
      }];
    const expectedOwnedContentCount = expectedItems.filter((item) => item && item.box).length;
    const missingOwnedObjects = selected
      ? selected.missingOwnedObjects
      : expectedItems.filter((item) => item && item.box).map((item) => ({
        module: module.content,
        moduleId: module.primitiveId || null,
        objectType: item.kind || '对象',
        objectId: item.id || null,
        label: item.label || null,
        bbox: item.box,
        reason: module.invalidReason || '模块标题未被同页真实矩形或有效闭合多边形完整覆盖'
      }));
    const coveredOwnedContentCount = selected ? selected.coveredOwnedContentCount : 0;
    const intrudingObjects = selected ? selected.intrudingObjects : [];
    const borderConflicts = selected ? selected.borderConflicts : [];
    const titleMetrics = selected
      ? selected.titleMetrics
      : schematicTitleMetrics(module, null, padding, module.contentBox);
    return {
      pageName: page && page.name || null,
      pageUuid: page && page.uuid || null,
      schematicName: page && page.schematicName || null,
      moduleKey: module.id,
      module: module.content,
      moduleId: module.primitiveId || null,
      titlePrimitiveId: module.primitiveId || null,
      titleBox: module.titleBox,
      contentBox: module.contentBox,
      ownedParts: (module.ownedParts || []).map((part) => ({
        designator: part.designator,
        primitiveId: part.id,
        box: part.box
      })),
      ownedPartCount: (module.ownedParts || []).length,
      selectedFrame: selected ? {
        id: selected.frameId,
        kind: selected.frameType,
        sourceType: selected.sourceType,
        box: selected.frameBox
      } : null,
      frameCandidates: (moduleCandidates.get(module.id) || []).map((candidate) => ({
        module: module.content,
        moduleId: module.primitiveId || null,
        frameId: candidate.frameId,
        frameType: candidate.frameType,
        sourceType: candidate.sourceType,
        frameBox: candidate.frameBox,
        titleCovered: candidate.titleCovered,
        coveredOwnedContentCount: candidate.coveredOwnedContentCount,
        expectedOwnedContentCount: candidate.expectedOwnedContentCount,
        ownedContentCoverage: candidate.ownedContentCoverage,
        missingOwnedContentCount: candidate.missingOwnedContentCount,
        missingOwnedObjectCount: candidate.missingOwnedContentCount,
        contentConflictCount: candidate.contentConflictCount,
        borderConflictCount: candidate.borderConflictCount,
        sourceVerification: 'unverified-by-audit',
        titleInset: candidate.titleMetrics.titleInset,
        titleCorner: candidate.titleMetrics.titleCorner,
        titlePlacementOk: candidate.titleMetrics.titlePlacementOk,
        titlePolicySatisfied: candidate.titleMetrics.titlePolicySatisfied,
        layoutStatus: candidate.titleCovered && candidate.missingOwnedContentCount === 0
          && candidate.contentConflictCount === 0 && candidate.borderConflictCount === 0
          && candidate.titleMetrics.titlePolicySatisfied
          ? 'ok' : 'manual'
      })).slice(0, 10),
      expectedOwnedContentCount,
      coveredOwnedContentCount,
      ownedContentCoverage: expectedOwnedContentCount > 0
        ? coveredOwnedContentCount / expectedOwnedContentCount
        : 0,
      missingOwnedObjects,
      missingOwnedContentCount: missingOwnedObjects.length,
      intrudingObjects,
      contentConflictCount: intrudingObjects.length,
      borderConflicts,
      borderConflictCount: borderConflicts.length,
      moduleOverlapCount: 0,
      moduleOverlaps: [],
      ...titleMetrics,
      padding,
      titleCornerUniform: null,
      titleInsetUniform: null,
      titleBlockAvoidanceStatus: titleBlock.status,
      titleBlockGeometry: titleBlock.geometry,
      layoutStatus: 'ok',
      issueType: null,
      requiresManualAction: false
    };
  });

  // 模块框有效重叠（以各模块选中的覆盖框为口径，避免重复计同一对框）。
  for (const result of results) {
    if (!result.selectedFrame) continue;
    const overlaps = [];
    const seen = new Set();
    for (const other of results) {
      if (!other || other.moduleId === result.moduleId || !other.selectedFrame) continue;
      const id = other.selectedFrame.id || other.moduleId;
      if (seen.has(id)) continue;
      seen.add(id);
      if (!schematicRectsOverlap(result.selectedFrame.box, other.selectedFrame.box)) continue;
      overlaps.push({
        module: result.module,
        otherModule: other.module,
        frameId: result.selectedFrame.id,
        otherFrameId: other.selectedFrame.id,
        box: result.selectedFrame.box,
        otherBox: other.selectedFrame.box,
        reason: '模块分区框与其他模块分区框有效重叠'
      });
    }
    result.moduleOverlaps = overlaps;
    result.moduleOverlapCount = overlaps.length;
  }

  // 标题角落与内边距一致性（只对已有选中框的模块统计；不把未统一角落伪造成通过条件）。
  const framed = results.filter((item) => item.selectedFrame);
  const corners = [...new Set(framed.map((item) => item.titleCorner))];
  const insets = framed.map((item) => item.titleInset).filter((value) => value !== null);
  const cornerUniform = framed.length > 0 && corners.length === 1;
  const insetUniform = insets.length > 0
    && (Math.max(...insets) - Math.min(...insets)) <= SCHEMATIC_GEOMETRY_TOLERANCE;
  const titleRequirements = schematicTitleBusinessRequirements(page, o);

  for (const result of results) {
    result.titleCornerUniform = cornerUniform;
    result.titleInsetUniform = insetUniform;
    result.titleBusinessRequirements = titleRequirements;
    result.titlePolicySatisfied = Boolean(
      result.titlePlacementOk
      && !titleBlockBlocks(result.titleBlockAvoidanceStatus)
      && (!titleRequirements.uniformCorner || cornerUniform)
      && (!titleRequirements.uniformInset || insetUniform)
    );
    const blocking = [];
    const moduleForResult = modules.find((item) => item.id === result.moduleKey);
    if (moduleForResult && moduleForResult.invalidReason) blocking.push('module-content-unmatched');
    if (result.missingOwnedContentCount > 0) blocking.push('missing-owned-content');
    if (result.contentConflictCount > 0) blocking.push('foreign-content-intrusion');
    if (result.moduleOverlapCount > 0) blocking.push('module-overlap');
    if (result.borderConflictCount > 0) blocking.push('border-conflict');
    if (!result.titlePolicySatisfied) blocking.push('title-policy-unmet');
    if (!result.selectedFrame) blocking.push('no-covering-frame');
    if (blocking.length) {
      result.layoutStatus = result.selectedFrame ? 'manual' : 'skipped';
      result.requiresManualAction = true;
      result.issueType = blocking[0];
      result.blockingReasons = blocking;
    } else {
      result.layoutStatus = 'ok';
      result.requiresManualAction = false;
      result.issueType = null;
      result.blockingReasons = [];
    }
  }

  const missingOwnedObjects = results.flatMap((item) => item.missingOwnedObjects);
  const intrudingObjects = results.flatMap((item) => item.intrudingObjects);
  const borderConflicts = results.flatMap((item) => item.borderConflicts.map((conflict) => Object.assign({
    module: item.module,
    moduleId: item.moduleId
  }, conflict)));
  const expectedOwnedContentCount = results.reduce((sum, item) => sum + item.expectedOwnedContentCount, 0);
  const coveredOwnedContentCount = results.reduce((sum, item) => sum + item.coveredOwnedContentCount, 0);
  return {
    page,
    titleBlock,
    formalTitles: textInputs.formalTitles,
    nonTitleTexts: textInputs.nonTitleTexts,
    modules,
    frames,
    moduleResults: results,
    aggregate: {
      expectedOwnedContentCount,
      coveredOwnedContentCount,
      ownedContentCoverage: expectedOwnedContentCount > 0
        ? coveredOwnedContentCount / expectedOwnedContentCount
        : 0,
      missingOwnedContentCount: missingOwnedObjects.length,
      contentConflictCount: intrudingObjects.length,
      moduleOverlapCount: results.reduce((sum, item) => sum + item.moduleOverlapCount, 0),
      borderConflictCount: borderConflicts.length,
      missingOwnedObjects,
      intrudingObjects,
      borderConflicts,
      frameCandidates: results.flatMap((item) => item.frameCandidates)
    }
  };
}

function schematicModuleFrameBox(contentBox, padding) {
  if (!contentBox) return null;
  const raw = expandBox(contentBox, padding);
  let minX = Math.floor(raw.minX);
  let minY = Math.floor(raw.minY);
  let maxX = Math.ceil(raw.maxX);
  let maxY = Math.ceil(raw.maxY);
  if (maxX - minX < SCHEMATIC_MODULE_MIN_WIDTH) {
    const extra = (SCHEMATIC_MODULE_MIN_WIDTH - (maxX - minX)) / 2;
    minX = Math.floor(minX - extra);
    maxX = Math.ceil(maxX + extra);
  }
  if (maxY - minY < SCHEMATIC_MODULE_MIN_HEIGHT) {
    const extra = (SCHEMATIC_MODULE_MIN_HEIGHT - (maxY - minY)) / 2;
    minY = Math.floor(minY - extra);
    maxY = Math.ceil(maxY + extra);
  }
  return { minX, minY, maxX, maxY };
}

function schematicFrameConflicts(box, module, context) {
  const conflicts = [];
  if (!box || !common.rectInside(box, context.geometry)) {
    conflicts.push({ kind: '页面边界', id: null, label: '越出页面可用区', box: context.geometry });
  }
  if (context.titleBlock && titleBlockBlocks(context.titleBlock.status)) {
    conflicts.push({
      kind: '标题栏',
      id: 'title-block',
      label: context.titleBlock.status === 'blocked' ? '标题栏几何已阻塞，需人工确认' : '标题栏几何不可用，需人工确认',
      source: context.titleBlock.geometry && context.titleBlock.geometry.source || 'unresolved',
      box: null,
      reason: context.titleBlock.status === 'blocked' ? 'title-block-geometry-blocked' : 'title-block-geometry-unresolved'
    });
  } else if (context.titleBlock && context.titleBlock.status === 'ready'
    && context.titleBlock.obstacle && schematicRectsOverlap({
      // 生成矩形线宽会在核心框外扩约 0.5 单位；按渲染后 BBox 与标题栏比较，避免贴边即重叠。
      minX: box.minX - 0.5,
      minY: box.minY - 0.5,
      maxX: box.maxX + 0.5,
      maxY: box.maxY + 0.5
    }, context.titleBlock.obstacle.box)) {
    conflicts.push({
      kind: '标题栏',
      id: 'title-block',
      label: '标题栏固定区域',
      source: context.titleBlock.obstacle.source,
      box: context.titleBlock.obstacle.box,
      reason: '模块框侵入标题栏固定障碍'
    });
  }
  for (const other of context.modules) {
    if (!other || other.id === module.id) continue;
    if (other.contentBox && schematicRectsOverlap(box, other.contentBox)) {
      conflicts.push({ kind: '其他模块内容', id: other.primitiveId || null, label: other.content, box: other.contentBox });
    }
  }
  for (const entry of context.existingRectangles) {
    if (schematicRectsOverlap(box, entry.box)) {
      conflicts.push({ kind: '既有矩形', id: common.text(entry.item && entry.item.PrimitiveId) || null, label: common.text(entry.item && entry.item.Key) || null, box: entry.box });
    }
  }
  for (const polygon of context.validPolygons) {
    if (common.rectPolygonIntersects(box, polygon, 0)) {
      conflicts.push({ kind: '有效闭合多边形', id: common.text(polygon.PrimitiveId) || null, label: null, box: polygon.BBox });
    }
  }
  for (const text of context.nonTitleTexts) {
    if (!schematicRectsOverlap(box, text.box)) continue;
    // 已完整包含在框内的说明文本视为该模块的辅助说明，不计为框边冲突。
    if (common.rectInside(text.box, box)) continue;
    conflicts.push({ kind: '其他文本', id: text.id || null, label: text.content.slice(0, 48), box: text.box });
  }
  for (const placed of context.placedBoxes || []) {
    if (schematicRectsOverlap(box, placed.box)) {
      conflicts.push({ kind: '新增矩形重叠', id: placed.id || null, label: placed.label || null, box: placed.box });
    }
  }
  return conflicts;
}

// 自主化（2026-12-29）：padding 全失败时，尝试平移模块框到空位（右移/下移/对角线），而非直接 skip。
function schematicShiftFrameToFreeSpace(box, conflicts, context, module) {
  if (!box || !conflicts || !conflicts.length) return null;
  const geom = context.geometry;
  if (!geom) return null;
  const width = box.maxX - box.minX;
  const height = box.maxY - box.minY;
  // 生成候选平移方向：右、下、右下、左、上、左上、右上、左下（8 方向）
  const offsets = [
    [width + 10, 0], [0, height + 10], [width + 10, height + 10],
    [-(width + 10), 0], [0, -(height + 10)], [-(width + 10), -(height + 10)],
    [width + 10, -(height + 10)], [-(width + 10), height + 10]
  ];
  for (const [dx, dy] of offsets) {
    const shifted = { minX: box.minX + dx, minY: box.minY + dy, maxX: box.maxX + dx, maxY: box.maxY + dy };
    // 必须在页面边界内
    if (!common.rectInside(shifted, geom)) continue;
    // 平移后不再与任何冲突源重叠
    let stillConflicts = false;
    for (const c of conflicts) {
      if (c.box && schematicRectsOverlap(shifted, c.box)) { stillConflicts = true; break; }
    }
    if (!stillConflicts) return shifted;
  }
  return null;
}

// 自主化（2026-12-29）：画框与标题栏（或其他固定障碍）角部重叠后的自动尺寸调整。
// 策略：只把侵入障碍的那条边收缩到障碍边界 + 间隙（必要时组合相邻两边），
// 前提是模块的全部真实内容（标题/器件/导线/网络标签/说明文本）仍完整落在调整后框内，
// 且调整后的框通过既有全部冲突检测（页面/其他模块/既有矩形/文本/已放框）。
// 若收缩任何边都会切掉真实内容，则放弃（返回 null）交由平移/残余流程，绝不静默裁剪内容。
// 典型场景：统一 padding 把框边撑进标题栏角部，而侵入条带内只有 padding、没有任何图元。
const FRAME_OBSTACLE_EDGE_GAP = 1;
function schematicAdjustFrameEdges(box, module, context, conflicts) {
  if (!box || !module || !context || !Array.isArray(conflicts) || !conflicts.length) return null;
  const obstacleBoxes = [];
  for (const conflict of conflicts) {
    if (conflict && conflict.kind === '标题栏' && conflict.box) obstacleBoxes.push(conflict.box);
  }
  if (!obstacleBoxes.length) return null;
  const geom = context.geometry || null;
  const candidates = [];
  const tryCandidate = (next, adjustments) => {
    if (!next) return;
    if (next.maxX - next.minX < SCHEMATIC_MODULE_MIN_WIDTH) return;
    if (next.maxY - next.minY < SCHEMATIC_MODULE_MIN_HEIGHT) return;
    if (geom && !common.rectInside(next, geom)) return;
    for (const item of Array.isArray(module.items) ? module.items : []) {
      if (item && item.box && !rectInsideTolerance(item.box, next, SCHEMATIC_GEOMETRY_TOLERANCE)) return;
    }
    const restConflicts = schematicFrameConflicts(next, module, context);
    if (restConflicts.length) return;
    const movement = adjustments.reduce((sum, adj) => sum + Math.abs(adj.to - adj.from), 0);
    candidates.push({ box: next, adjustments, movement: common.round(movement, 3) });
  };
  for (const obstacle of obstacleBoxes) {
    const gap = FRAME_OBSTACLE_EDGE_GAP;
    // 底边（minY）侵入：上移到障碍上沿之外。
    if (box.minY < obstacle.maxY + gap && box.maxY > obstacle.minY) {
      const to = obstacle.maxY + gap;
      tryCandidate(Object.assign({}, box, { minY: to }), [
        { edge: 'minY', from: box.minY, to, obstacle: '标题栏' }
      ]);
    }
    // 顶边（maxY）侵入：下移到障碍下沿之外。
    if (box.maxY > obstacle.minY - gap && box.minY < obstacle.maxY) {
      const to = obstacle.minY - gap;
      tryCandidate(Object.assign({}, box, { maxY: to }), [
        { edge: 'maxY', from: box.maxY, to, obstacle: '标题栏' }
      ]);
    }
    // 左边（minX）侵入：右移到障碍右沿之外。
    if (box.minX < obstacle.maxX + gap && box.maxX > obstacle.minX) {
      const to = obstacle.maxX + gap;
      tryCandidate(Object.assign({}, box, { minX: to }), [
        { edge: 'minX', from: box.minX, to, obstacle: '标题栏' }
      ]);
    }
    // 右边（maxX）侵入：左移到障碍左沿之外。
    if (box.maxX > obstacle.minX - gap && box.minX < obstacle.maxX) {
      const to = obstacle.minX - gap;
      tryCandidate(Object.assign({}, box, { maxX: to }), [
        { edge: 'maxX', from: box.maxX, to, obstacle: '标题栏' }
      ]);
    }
    // 右下角组合：底边 + 右边同时收缩（联合外接矩形角部重叠的常见情形）。
    if (box.minY < obstacle.maxY + gap && box.maxX > obstacle.minX - gap
      && box.maxY > obstacle.minY && box.minX < obstacle.maxX) {
      const toY = obstacle.maxY + gap;
      const toX = obstacle.minX - gap;
      tryCandidate(Object.assign({}, box, { minY: toY, maxX: toX }), [
        { edge: 'minY', from: box.minY, to: toY, obstacle: '标题栏' },
        { edge: 'maxX', from: box.maxX, to: toX, obstacle: '标题栏' }
      ]);
    }
  }
  if (!candidates.length) return null;
  candidates.sort((left, right) => left.movement - right.movement);
  return candidates[0];
}

function schematicBoxGap(left, right) {
  if (!left || !right) return null;
  const gapX = Math.max(0, Math.max(left.minX, right.minX) - Math.min(left.maxX, right.maxX));
  const gapY = Math.max(0, Math.max(left.minY, right.minY) - Math.min(left.maxY, right.maxY));
  return Math.hypot(gapX, gapY);
}

function collectPlanJsonFiles(root, depth, out) {
  if (!root || depth < 0) return;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      collectPlanJsonFiles(full, depth - 1, out);
    } else if (entry.isFile() && entry.name === 'plan.json') {
      out.push(full);
    }
  }
}

function trustedRectangleStyle(item) {
  if (!item || typeof item !== 'object') return null;
  const style = {};
  for (const key of [
    'CornerRadius', 'Rotation', 'Color', 'FillColor', 'LineWidth', 'LineType', 'FillStyle'
  ]) {
    if (item[key] !== undefined) style[key] = item[key];
  }
  return Object.keys(style).length ? style : null;
}

function loadTrustedSchematicFrames(historyRoots) {
  const files = [];
  for (const root of Array.isArray(historyRoots) ? historyRoots : [historyRoots]) {
    collectPlanJsonFiles(root && path.resolve(root), 3, files);
  }
  const records = [];
  const seenFiles = new Set();
  for (const planFile of files) {
    if (seenFiles.has(planFile)) continue;
    seenFiles.add(planFile);
    let plan;
    try {
      plan = jlc.readJson(planFile);
    } catch (error) {
      continue;
    }
    if (!plan || !Array.isArray(plan.actions)) continue;
    const dir = path.dirname(planFile);
    let applyResult = null;
    let readback = null;
    for (const name of ['apply-result.json', 'result.json']) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      try {
        const value = jlc.readJson(file);
        if (value && Array.isArray(value.actions)) applyResult = value;
        if (value && value.applyResult && Array.isArray(value.applyResult.actions)) {
          applyResult = value.applyResult;
        }
      } catch (error) {
        // 单个历史产物损坏不影响其他可信记录收集。
      }
    }
    const readbackFile = path.join(dir, 'readback.json');
    if (fs.existsSync(readbackFile)) {
      try {
        readback = jlc.readJson(readbackFile);
      } catch (error) {
        readback = null;
      }
    }
    for (const action of plan.actions) {
      if (!action || action.type !== 'sch.add_rectangle') continue;
      const params = action.params || {};
      const placement = action.placement || {};
      const box = common.normalizeBox(placement.actualFrame || (
        finiteNumber(params.x) !== null && finiteNumber(params.y) !== null
          ? {
            minX: params.x,
            minY: params.y,
            maxX: params.x + params.width,
            maxY: params.y + params.height
          }
          : null
      ));
      if (!box) continue;
      let primitiveId = null;
      const applyAction = applyResult && applyResult.actions
        ? applyResult.actions.find((item) => item && item.id === action.id) || null
        : null;
      if (applyAction) {
        primitiveId = primitiveIdsFromActionResult(applyAction).primitiveId;
      }
      if (!primitiveId && readback && Array.isArray(readback.items)) {
        const item = readback.items.find((row) => row && row.actionId === action.id) || null;
        if (item) primitiveId = common.text(item.primitiveId) || null;
      }
      if (!primitiveId) {
        primitiveId = common.text(
          placement.primitiveId
          || placement.createdPrimitiveId
          || action.target && action.target.primitiveId
        ) || null;
      }
      if (!primitiveId) continue;
      records.push({
        primitiveId,
        schematicName: common.text(params.schematicName) || null,
        pageName: common.text(params.pageName) || null,
        pageUuid: common.text(placement.pageUuid) || null,
        box,
        style: placement.style || trustedRectangleStyle(placement.actualRectangle) || null,
        sourceFile: planFile,
        planRunId: plan.meta && plan.meta.runId || null,
        createdAt: plan.meta && plan.meta.createdAt || null
      });
    }
  }
  return records;
}

function primitiveIdsFromActionResult(actionResult) {
  const ids = [];
  const add = (value) => {
    if (typeof value !== 'string' && typeof value !== 'number') return;
    const text = common.text(value).trim();
    if (text) ids.push(text);
  };
  add(actionResult && actionResult.primitiveId);
  add(actionResult && actionResult.returnValue && actionResult.returnValue.primitiveId);
  add(actionResult && actionResult.returnValue && actionResult.returnValue.PrimitiveId);
  add(actionResult && actionResult.after && actionResult.after.PrimitiveId);
  add(actionResult && actionResult.getReadback && actionResult.getReadback.PrimitiveId);
  return { primitiveId: ids[0] || null, observed: [...new Set(ids)] };
}

function styleMatchesExpected(actualItem, expectedStyle) {
  if (!expectedStyle || typeof expectedStyle !== 'object') return true;
  for (const [key, expected] of Object.entries(expectedStyle)) {
    const actual = actualItem && actualItem[key];
    if (typeof expected === 'number' && typeof actual === 'number') {
      if (Math.abs(expected - actual) > 0.01) return false;
    } else if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      return false;
    }
  }
  return true;
}

function matchTrustedFrameRecord(frame, page, trustedFrames) {
  if (!frame || frame.kind !== 'rectangle' || !frame.id) return null;
  for (const record of trustedFrames || []) {
    if (!record || common.text(record.primitiveId) !== common.text(frame.id)) continue;
    if (record.schematicName && page && page.schematicName
      && common.text(record.schematicName) !== common.text(page.schematicName)) continue;
    if (record.pageName && page && page.name
      && common.text(record.pageName) !== common.text(page.name)) continue;
    if (record.pageUuid && page && page.uuid
      && common.text(record.pageUuid) !== common.text(page.uuid)) continue;
    // 历史计划记录 TopLeft/Width/Height 核心框，CLI 快照 BBox 含线宽外扩；两者任一匹配即可。
    const coreBox = (() => {
      const item = frame.item || {};
      const x = finiteNumber(item.TopLeftX !== undefined ? item.TopLeftX : item.x);
      const y = finiteNumber(item.TopLeftY !== undefined ? item.TopLeftY : item.y);
      const width = finiteNumber(item.Width !== undefined ? item.Width : item.width);
      const height = finiteNumber(item.Height !== undefined ? item.Height : item.height);
      if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) return null;
      return common.normalizeBox({ minX: x, minY: y, maxX: x + width, maxY: y + height });
    })();
    const candidateBoxes = [coreBox, frame.box].filter(Boolean);
    const boxMatches = record.box && candidateBoxes.some((box) => (
      rectInsideTolerance(record.box, box, 0.01) && rectInsideTolerance(box, record.box, 0.01)
    ));
    if (!boxMatches) continue;
    if (!styleMatchesExpected(frame.item, record.style)) continue;
    return record;
  }
  return null;
}

function buildSchematicRectangles(context) {
  const { snapshot, ruleIds } = context;
  const options = context.options || {};
  const repairExistingFrames = Boolean(
    options.repairExistingFrames
    || context.audit && context.audit.meta && context.audit.meta.repairExistingFrames
  );
  const trustedFrames = Array.isArray(options.trustedFrames) ? options.trustedFrames : [];
  const pages = snapshot.schematic && snapshot.schematic.pages || [];
  const actions = [];
  const skipped = [];
  const moduleLayout = [];
  const paddingCandidates = [12, 10, 8, 6, 5, 4, 3, 2, 1];
  for (const page of pages) {
    if (!page || !page.geometry) {
      const titles = (page && page.texts || []).filter((item) => (
        common.text(item && item.Content).startsWith('◆')
      ));
      if (titles.length) {
        skipped.push({
          target: 'sch.add_rectangle',
          reason: '目标原理图页面缺少有效边界，无法创建分区矩形。',
          evidence: {
            schematicName: page && page.schematicName || null,
            pageName: page && page.name || null,
            titleCount: titles.length
          }
        });
      }
      continue;
    }
    const analysis = analyzeSchematicPageFrames(page, { padding: SCHEMATIC_TITLE_MIN_INSET });
    const titleBlock = analysis.titleBlock;
    const modules = analysis.modules;
    const pageNonTitleTexts = analysis.nonTitleTexts;
    const resultsByKey = new Map();
    for (const result of analysis.moduleResults) {
      resultsByKey.set(result.moduleKey, result);
      result.titleBlockGeometry = titleBlock.geometry;
      result.titleBlockAvoidanceStatus = titleBlock.status;
    }
    const allExistingRectangles = (page.rectangles || [])
      .map((item) => ({
        item,
        box: rectangleFrame(item)
      }))
      .filter((entry) => entry.box);
    const validPolygons = (page.polygons || [])
      .filter((item) => common.validClosedPolygon(item))
      .map((item) => common.polygonRecord(item))
      .filter((record) => record && record.BBox);
    const resultFor = (module) => resultsByKey.get(module.id) || null;
    const unsatisfied = modules.filter((module) => {
      const result = resultFor(module);
      return !result || result.layoutStatus !== 'ok';
    });
    for (const module of modules) {
      const result = resultFor(module);
      if (!result || result.layoutStatus === 'ok') continue;
      if (module.invalidReason && result.layoutStatus !== 'ok' && (!result.selectedFrame || result.missingOwnedContentCount > 0)) {
        skipped.push({
          target: 'sch.add_rectangle',
          reason: `模块标题“${module.content}”${module.invalidReason}，未生成分区矩形。`,
          evidence: {
            schematicName: page.schematicName,
            pageName: page.name,
            titlePrimitiveId: module.primitiveId || null,
            title: module.content,
            titleBox: module.titleBox,
            moduleId: module.primitiveId || null,
            issueType: 'module-content-unmatched',
            layoutStatus: 'manual',
            requiresManualAction: true,
            ownedPartCount: module.ownedParts.length,
            titleBlockGeometry: titleBlock.geometry,
            titleBlockAvoidanceStatus: titleBlock.status
          }
        });
      }
    }
    if (titleBlockBlocks(titleBlock.status)) {
      for (const module of unsatisfied) {
        const result = resultFor(module);
        if (!result) continue;
        result.layoutStatus = 'manual';
        result.requiresManualAction = true;
        result.issueType = result.issueType || 'title-block-geometry-unresolved';
        const blockingObject = {
          kind: '标题栏',
          id: 'title-block',
          label: '标题栏几何不可用，需人工确认',
          source: 'unresolved',
          reason: 'title-block-geometry-unresolved'
        };
        result.blockingObjects = (result.blockingObjects || []).concat([blockingObject]);
        if (!module.invalidReason) {
          skipped.push({
            target: 'sch.add_rectangle',
            reason: `页面启用了标题栏，但无法可靠取得标题栏 BBox，模块“${module.content}”转人工确认，不猜测落位。`,
            evidence: {
              schematicName: page.schematicName,
              pageName: page.name,
              titlePrimitiveId: module.primitiveId || null,
              title: module.content,
              titleBox: module.titleBox,
              moduleId: module.primitiveId || null,
              contentBox: module.contentBox,
              issueType: 'title-block-geometry-unresolved',
              layoutStatus: 'manual',
              requiresManualAction: true,
              titleBlockGeometry: titleBlock.geometry,
              titleBlockAvoidanceStatus: titleBlock.status,
              blockingObjects: [blockingObject]
            }
          });
        }
      }
      moduleLayout.push(...analysis.moduleResults);
      continue;
    }
    const placeable = unsatisfied.filter((module) => !module.invalidReason && module.contentBox);
    const removedFrameIds = new Set();
    const repairEvidence = [];
    if (repairExistingFrames) {
      for (const module of placeable) {
        const result = resultFor(module);
        const selectedFrame = result && result.selectedFrame;
        if (!selectedFrame || selectedFrame.sourceType !== 'existing-rectangle') continue;
        if (removedFrameIds.has(selectedFrame.id)) continue;
        const frameEntry = allExistingRectangles.find((entry) => (
          common.text(entry.item && entry.item.PrimitiveId) === common.text(selectedFrame.id)
        )) || null;
        const frame = frameEntry ? {
          id: selectedFrame.id,
          kind: 'rectangle',
          sourceType: 'existing-rectangle',
          box: frameEntry.box,
          item: frameEntry.item
        } : null;
        const trusted = frame ? matchTrustedFrameRecord(frame, page, trustedFrames) : null;
        if (!trusted) continue;
        removedFrameIds.add(selectedFrame.id);
        repairEvidence.push({
          frameId: selectedFrame.id,
          module: module.content,
          sourceFile: trusted.sourceFile,
          recordedBox: trusted.box,
          currentBox: selectedFrame.box
        });
        actions.push({
          type: 'sch.remove_rectangle',
          controlled: true,
          target: {
            schematicName: page.schematicName,
            pageName: page.name,
            titlePrimitiveId: module.primitiveId || null,
            primitiveId: selectedFrame.id
          },
          params: {
            projectId: (snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null),
            schematicName: page.schematicName,
            pageName: page.name,
            primitiveId: selectedFrame.id,
            x: common.round(frameEntry.box.minX, 2),
            y: common.round(frameEntry.box.minY, 2),
            width: common.round(frameEntry.box.maxX - frameEntry.box.minX, 2),
            height: common.round(frameEntry.box.maxY - frameEntry.box.minY, 2),
            rotation: 0
          },
          provenance: {
            sourceFile: trusted.sourceFile,
            recordedBox: trusted.box,
            style: trusted.style || null,
            planRunId: trusted.planRunId || null
          },
          reason: `受控修复模式：删除可证明由旧版本 Skill 创建且几何/样式未被用户修改的模块分区矩形 ${selectedFrame.id}（模块“${module.content}”），随后重新生成完整分区框。`,
          sourceRuleIds: ruleIds.filter((id) => id === 'sch_modular_zone'),
          expectedChange: `删除旧技能矩形 ${selectedFrame.id}（${page.schematicName}/${page.name}），随后创建包含完整模块内容的新分区框。`
        });
        const candidateResult = result.moduleCandidates || [];
        result.frameCandidates = (result.frameCandidates || []).concat([{
          module: module.content,
          moduleId: module.primitiveId || null,
          frameId: selectedFrame.id,
          frameType: 'rectangle',
          sourceType: 'existing-rectangle-repaired',
          frameBox: selectedFrame.box,
          titleCovered: true,
          missingOwnedContentCount: result.missingOwnedContentCount,
          contentConflictCount: result.contentConflictCount,
          borderConflictCount: result.borderConflictCount,
          ownedContentCoverage: result.ownedContentCoverage,
          layoutStatus: 'manual',
          repairProvenance: trusted.sourceFile
        }]);
        if (!candidateResult.length) result.frameCandidates = result.frameCandidates.slice(-1);
      }
    }
    const existingRectangles = allExistingRectangles.filter((entry) => (
      !removedFrameIds.has(common.text(entry.item && entry.item.PrimitiveId))
    ));
    for (const module of modules) {
      const result = resultFor(module);
      if (result && result.selectedFrame && removedFrameIds.has(result.selectedFrame.id)) {
        result.removedFrame = result.selectedFrame;
        result.selectedFrame = null;
      }
    }
    if (!placeable.length) {
      moduleLayout.push(...analysis.moduleResults);
      continue;
    }
    const baseContext = {
      geometry: page.geometry,
      titleBlock,
      modules,
      existingRectangles,
      validPolygons,
      // 技能自身版本戳文本不作为框边冲突障碍（其归属排除见 buildSchematicModules 第 5 步）。
      nonTitleTexts: pageNonTitleTexts.filter((text) => !isSkillAnnotationText(text && text.content)),
      placedBoxes: []
    };
    let chosenPadding = null;
    const frameByModule = new Map();
    const conflictByModule = new Map();
    for (const padding of paddingCandidates) {
      const placedBoxes = [];
      const trial = new Map();
      let validAll = true;
      for (const module of placeable) {
        const box = schematicModuleFrameBox(module.contentBox, padding);
        const conflicts = schematicFrameConflicts(box, module, Object.assign({}, baseContext, { placedBoxes }));
        if (conflicts.length) {
          validAll = false;
          conflictByModule.set(module.id, conflicts);
          break;
        }
        trial.set(module.id, box);
        placedBoxes.push({ id: module.id, label: module.content, box });
      }
      if (validAll) {
        chosenPadding = padding;
        for (const [id, box] of trial.entries()) frameByModule.set(id, box);
        break;
      }
    }
    const adjustmentByModule = new Map();
    if (chosenPadding === null) {
      chosenPadding = 1;
      for (const module of placeable) {
        const box = schematicModuleFrameBox(module.contentBox, chosenPadding);
        const effectiveContext = Object.assign({}, baseContext, {
          placedBoxes: [...frameByModule.entries()].map(([id, placedBox]) => {
            const owner = placeable.find((item) => item.id === id) || {};
            return { id, label: owner.content || null, box: placedBox };
          })
        });
        const conflicts = schematicFrameConflicts(box, module, effectiveContext);
        if (conflicts.length) {
          // 自主化（2026-12-29）：优先自动调整框尺寸——把侵入标题栏等固定障碍的边收缩到障碍边界，
          // 前提是模块全部真实内容仍在框内（空重叠条带场景），合理利用页面空间且不覆盖标题栏。
          const adjusted = schematicAdjustFrameEdges(box, module, effectiveContext, conflicts);
          if (adjusted && adjusted.box) {
            frameByModule.set(module.id, adjusted.box);
            adjustmentByModule.set(module.id, adjusted);
            continue;
          }
          // 收缩边会切到真实内容时，再尝试整体平移模块框到空位（8 方向），而非直接 skip。
          const shiftedBox = schematicShiftFrameToFreeSpace(box, conflicts, baseContext, module);
          if (shiftedBox) {
            const shiftConflicts = schematicFrameConflicts(shiftedBox, module, effectiveContext);
            if (!shiftConflicts.length) {
              frameByModule.set(module.id, shiftedBox);
              continue;
            }
          }
          const result = resultFor(module);
          const existingFrameIssue = result && result.selectedFrame ? {
            frameId: result.selectedFrame.id,
            frameType: result.selectedFrame.kind,
            sourceType: result.selectedFrame.sourceType,
            coverage: result.ownedContentCoverage,
            missingOwnedContentCount: result.missingOwnedContentCount,
            contentConflictCount: result.contentConflictCount,
            borderConflictCount: result.borderConflictCount,
            repairable: removedFrameIds.has(result.selectedFrame.id),
            repairHint: repairExistingFrames
              ? '旧框不满足来源/几何/未修改校验，未自动删除；请恢复旧版运行前备份后重跑或人工删除旧框。'
              : '默认路径不删除既有/用户图形；请恢复旧版运行前备份后重跑，或人工删除旧框后重跑（受控模式需显式 --repair-existing-frames 且来源可证明）。'
          } : null;
          skipped.push({
            target: 'sch.add_rectangle',
            reason: `模块“${module.content}”的完整内容包围盒无法在页面内生成互不冲突的分区框，保留供人工处理。`,
            evidence: {
              schematicName: page.schematicName,
              pageName: page.name,
              titlePrimitiveId: module.primitiveId || null,
              title: module.content,
              titleBox: module.titleBox,
              moduleId: module.primitiveId || null,
              contentBox: module.contentBox,
              ownedParts: module.ownedParts.map((part) => ({
                designator: part.designator,
                primitiveId: part.id,
                box: part.box
              })),
              issueType: 'module-frame-conflict',
              layoutStatus: 'manual',
              requiresManualAction: true,
              blockingObjects: conflicts.slice(0, 12),
              existingFrameIssue,
              titleBlockGeometry: titleBlock.geometry,
              titleBlockAvoidanceStatus: titleBlock.status,
              repairExistingFrames,
              repairEvidence
            }
          });
          if (result) {
            result.layoutStatus = 'manual';
            result.requiresManualAction = true;
            result.issueType = 'module-frame-conflict';
            result.blockingObjects = conflicts.slice(0, 12);
          }
          continue;
        }
        frameByModule.set(module.id, box);
      }
    }
    if (!frameByModule.size) {
      moduleLayout.push(...analysis.moduleResults);
      continue;
    }
    // 同列模块统一左对齐：在不引入任何冲突的前提下把左边界扩展到本列最小左边界。
    const columnsByIndex = new Map();
    for (const module of modules) {
      if (!frameByModule.has(module.id)) continue;
      const columnIndex = module.columnIndex === undefined ? 0 : module.columnIndex;
      if (!columnsByIndex.has(columnIndex)) columnsByIndex.set(columnIndex, []);
      columnsByIndex.get(columnIndex).push(module);
    }
    for (const group of columnsByIndex.values()) {
      if (group.length < 2) continue;
      const minLeft = Math.min(...group.map((module) => frameByModule.get(module.id).minX));
      for (const module of group) {
        const box = frameByModule.get(module.id);
        if (!box || box.minX <= minLeft + 0.01) continue;
        const aligned = Object.assign({}, box, { minX: minLeft });
        const otherPlacedBoxes = [...frameByModule.entries()]
          .filter(([id]) => id !== module.id)
          .map(([id, placedBox]) => {
            const owner = modules.find((item) => item.id === id);
            return { id, label: owner ? owner.content : null, box: placedBox };
          });
        const conflicts = schematicFrameConflicts(aligned, module, Object.assign({}, baseContext, {
          placedBoxes: otherPlacedBoxes
        }));
        if (!conflicts.length) frameByModule.set(module.id, aligned);
      }
    }
    // 自主化（2026-12-29）：网格布局均匀间距优化——同列模块垂直间距均匀化，同行模块水平间距均匀化。
    // 仅在不引入新冲突的前提下平移，保持与已有冲突检测一致。
    const frameEntries = [...frameByModule.entries()];
    if (frameEntries.length >= 2) {
      for (const group of columnsByIndex.values()) {
        if (group.length < 2) continue;
        const boxes = group.map((m) => ({ module: m, box: frameByModule.get(m.id) })).filter((e) => e.box);
        // 计算当前垂直间距
        const gaps = [];
        for (let i = 0; i < boxes.length - 1; i++) {
          gaps.push(boxes[i + 1].box.minY - boxes[i].box.maxY);
        }
        const avgGap = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;
        // 从上到下，把每个模块的 minY 调整到平均间距位置
        let cursorY = boxes[0].box.minY;
        for (const e of boxes) {
          const aligned = Object.assign({}, e.box, { minY: Math.round(cursorY), maxY: Math.round(cursorY) + (e.box.maxY - e.box.minY) });
          const otherPlacedBoxes = frameEntries
            .filter(([id]) => id !== e.module.id)
            .map(([id, placedBox]) => ({ id, label: null, box: placedBox }));
          const conflicts = schematicFrameConflicts(aligned, e.module, Object.assign({}, baseContext, {
            placedBoxes: otherPlacedBoxes
          }));
          if (!conflicts.length) frameByModule.set(e.module.id, aligned);
          cursorY = (aligned ? frameByModule.get(e.module.id) : e.box).maxY + avgGap;
        }
      }
    }
    const pagePlacements = [];
    for (const module of modules) {
      const selectedBox = frameByModule.get(module.id);
      if (!selectedBox) continue;
      const missingContent = module.items.filter((item) => (
        item && item.box && !rectInsideTolerance(item.box, selectedBox, SCHEMATIC_GEOMETRY_TOLERANCE)
      ));
      const otherModuleConflicts = modules.filter((other) => (
        other.id !== module.id
        && other.contentBox
        && schematicRectsOverlap(selectedBox, other.contentBox)
      ));
      const frameOverlaps = [...frameByModule.entries()].filter(([id, box]) => (
        id !== module.id && schematicRectsOverlap(selectedBox, box)
      ));
      const borderConflicts = (baseContext.nonTitleTexts || []).filter((text) => (
        schematicRectsOverlap(selectedBox, text.box)
        && !common.rectInside(text.box, selectedBox)
      )).map((text) => ({
        kind: '其他文本',
        id: text.id || null,
        label: text.content.slice(0, 48),
        box: text.box
      }));
      if (titleBlock.status === 'ready' && titleBlock.obstacle
        && schematicRectsOverlap(selectedBox, titleBlock.obstacle.box)) {
        borderConflicts.push({
          kind: '标题栏',
          id: 'title-block',
          label: '标题栏固定区域',
          source: titleBlock.obstacle.source,
          box: titleBlock.obstacle.box
        });
      }
      if (!rectInsideTolerance(selectedBox, page.geometry, SCHEMATIC_GEOMETRY_TOLERANCE)) {
        borderConflicts.push({
          kind: '页面边界',
          id: null,
          label: '越出页面可用区',
          box: page.geometry
        });
      }
      const titleMetrics = schematicTitleMetrics(module, selectedBox, chosenPadding, module.contentBox);
      const titlePolicySatisfied = Boolean(
        titleMetrics.titlePlacementOk && !titleBlockBlocks(titleBlock.status)
      );
      const missingOwnedObjects = missingContent.map((item) => ({
        module: module.content,
        moduleId: module.primitiveId || null,
        objectType: item.kind || '对象',
        objectId: item.id || null,
        label: item.label || null,
        bbox: item.box,
        reason: `所属${item.kind || '对象'}未完整落在新分区框内`
      }));
      const contentArea = (module.contentBox.maxX - module.contentBox.minX)
        * (module.contentBox.maxY - module.contentBox.minY);
      const frameArea = (selectedBox.maxX - selectedBox.minX) * (selectedBox.maxY - selectedBox.minY);
      const otherBoxes = [...frameByModule.entries()]
        .filter(([id]) => id !== module.id)
        .map(([, box]) => box);
      const moduleSpacing = otherBoxes.length
        ? Math.min(...otherBoxes.map((box) => schematicBoxGap(selectedBox, box)))
        : null;
      const ownedIdSet = new Set([module.primitiveId, ...module.ownedParts.map((part) => part.id)]);
      const obstacles = schematicObstacles(page).filter((obstacle) => !ownedIdSet.has(common.text(obstacle.id)));
      const layoutOk = missingContent.length === 0
        && otherModuleConflicts.length === 0
        && frameOverlaps.length === 0
        && borderConflicts.length === 0
        && titleMetrics.titlePlacementOk
        && titlePolicySatisfied;
      const placement = {
        titlePrimitiveId: module.primitiveId || null,
        moduleId: module.primitiveId || null,
        moduleKey: module.id,
        title: module.content,
        titleBox: module.titleBox,
        contentBox: module.contentBox,
        actualFrame: selectedBox,
        frameAdjustment: adjustmentByModule.get(module.id)
          ? {
            strategy: 'asymmetric-edge-snap',
            adjustments: adjustmentByModule.get(module.id).adjustments,
            movement: adjustmentByModule.get(module.id).movement,
            note: '统一 padding 框与标题栏角部空重叠；仅收缩侵入边到障碍边界+间隙，全部真实内容仍在框内。'
          }
          : null,
        ownedParts: module.ownedParts.map((part) => ({
          designator: part.designator,
          primitiveId: part.id,
          box: part.box
        })),
        ownedPartCount: module.ownedParts.length,
        ownedWireCount: module.wires.length,
        expectedOwnedContentCount: module.items.length,
        coveredOwnedContentCount: module.items.length - missingContent.length,
        ownedContentCoverage: module.items.length
          ? (module.items.length - missingContent.length) / module.items.length
          : 1,
        missingOwnedContentCount: missingContent.length,
        missingOwnedContent: missingContent.slice(0, 12),
        missingOwnedObjects: missingOwnedObjects.slice(0, 12),
        contentConflictCount: otherModuleConflicts.length,
        contentConflicts: otherModuleConflicts.slice(0, 12).map((other) => ({
          moduleId: other.primitiveId || null,
          title: other.content,
          box: other.contentBox
        })),
        moduleOverlapCount: frameOverlaps.length,
        borderConflictCount: borderConflicts.length,
        borderConflicts: borderConflicts.slice(0, 12),
        contentOverflowCount: missingContent.length,
        visualConflictCount: borderConflicts.length,
        ...titleMetrics,
        titlePolicySatisfied,
        titleCornerUniform: null,
        titleInsetUniform: null,
        contentPadding: chosenPadding,
        padding: chosenPadding,
        moduleSpacingMin: moduleSpacing === null ? null : common.round(moduleSpacing, 2),
        boxAreaRatio: contentArea > 0 ? common.round(frameArea / contentArea, 3) : null,
        layoutStatus: layoutOk ? 'ok' : 'manual',
        requiresManualAction: !layoutOk,
        hardClearance: chosenPadding,
        obstacleCount: obstacles.length,
        titleBlockAvoidanceStatus: titleBlock.status,
        titleBlockGeometry: titleBlock.geometry,
        softBorderConflictCount: borderConflicts.length,
        softBorderConflicts: borderConflicts.slice(0, 12),
        strategy: '先按标题与器件/引脚/可见属性/连通导线/悬空网络标签的归属关系计算模块完整内容包围盒，再以统一内边距、最小尺寸、同列左对齐和整数栅格生成分区框；标题保留原图位置，仅校验框内安全内边距与角落/留白指标；可靠标题栏几何作为固定障碍。'
      };
      pagePlacements.push(placement);
      actions.push({
        type: 'sch.add_rectangle',
        target: {
          schematicName: page.schematicName,
          pageName: page.name,
          titlePrimitiveId: module.primitiveId || null
        },
        params: {
          projectId: (snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null),
          schematicName: page.schematicName,
          pageName: page.name,
          x: common.round(selectedBox.minX, 2),
          y: common.round(selectedBox.minY, 2),
          width: common.round(selectedBox.maxX - selectedBox.minX, 2),
          height: common.round(selectedBox.maxY - selectedBox.minY, 2),
          rotation: 0
        },
        placement,
        reason: `模块标题“${module.content}”现有分区框未完整覆盖模块内容或不存在；按模块内容包围盒创建完整覆盖标题与 ${module.ownedParts.length} 个所属器件的安全分区矩形（内边距 ${chosenPadding}）。`,
        sourceRuleIds: ruleIds.filter((id) => id === 'sch_modular_zone'),
        expectedChange: `在原理图 ${page.schematicName}/${page.name} 创建覆盖模块“${module.content}”及所属内容的分区框（${module.ownedParts.map((part) => part.designator).join('、')}）。`
      });
      // 自主化（2026-12-29）：器件网格对齐——模块内器件原点自动吸附到 100mil 网格，减少视觉杂乱。
      // 坐标口径：原理图 EDA 坐标 1 单位 = 10mil = 0.254mm（A4 横向标定页 1170x825 单位 = 297x210mm），
      // 因此 100mil 网格 = 10 个坐标单位；move_component 的 x/y 是器件原点，必须对原点吸附，不能用 BBox 左下角。
      const SCHEMATIC_COMPONENT_GRID_UNITS = 10;
      // 2026-12-29 实测：仅 sch_PrimitiveComponent.modify 移动器件不会同步移动附着导线，曾导致网表 26→25、
      // ERC 2→7 警告、PCB DRC Netlist Error。2026-12-30 起执行端改为“器件+附着导线端点+锚定属性”
      // 连线保持式联动（apply-plan.js __safeSchMoveComponent）；但网格吸附价值低且属高风险写操作，
      // 默认仍不生成 sch.move_component，仅当显式 --sch-grid-align（options.schGridAlign=true）时启用。
      const ENABLE_SCHEMATIC_GRID_MOVE = options.schGridAlign === true;
      if (ENABLE_SCHEMATIC_GRID_MOVE) for (const part of module.ownedParts) {
        if (!part || !part.id || !part.box) continue;
        const originX = finiteNumber(part.part && part.part.X) !== null
          ? finiteNumber(part.part && part.part.X)
          : finiteNumber(part.cx);
        const originY = finiteNumber(part.part && part.part.Y) !== null
          ? finiteNumber(part.part && part.part.Y)
          : finiteNumber(part.cy);
        if (originX === null || originY === null) continue;
        const alignedX = Math.round(originX / SCHEMATIC_COMPONENT_GRID_UNITS) * SCHEMATIC_COMPONENT_GRID_UNITS;
        const alignedY = Math.round(originY / SCHEMATIC_COMPONENT_GRID_UNITS) * SCHEMATIC_COMPONENT_GRID_UNITS;
        const dx = alignedX - originX;
        const dy = alignedY - originY;
        if (Math.hypot(dx, dy) < 0.5) continue;
        const newBox = {
          minX: part.box.minX + dx,
          minY: part.box.minY + dy,
          maxX: part.box.maxX + dx,
          maxY: part.box.maxY + dy
        };
        if (!common.rectInside(newBox, selectedBox)) continue;
        actions.push({
          type: 'sch.move_component',
          controlled: true,
          target: {
            schematicName: page.schematicName,
            pageName: page.name,
            primitiveId: part.id
          },
          params: {
            projectId: (snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null),
            schematicName: page.schematicName,
            pageName: page.name,
            primitiveId: part.id,
            x: common.round(alignedX, 2),
            y: common.round(alignedY, 2),
            rotation: 0
          },
          reason: `器件 ${part.designator} 原点对齐到 100mil 网格（10 坐标单位；偏移 dx=${common.round(dx * 10, 2)}mil, dy=${common.round(dy * 10, 2)}mil）。`,
          sourceRuleIds: ruleIds.filter((id) => id === 'sch_modular_zone'),
          expectedChange: `原理图 ${page.schematicName}/${page.name} 器件 ${part.designator} 原点从 (${common.round(originX, 2)}, ${common.round(originY, 2)}) 移到 (${common.round(alignedX, 2)}, ${common.round(alignedY, 2)})。`
        });
      }
      const result = resultFor(module);
      if (result) {
        Object.assign(result, {
          selectedFrame: {
            id: null,
            kind: 'rectangle',
            sourceType: 'planned-rectangle',
            box: selectedBox
          },
          expectedOwnedContentCount: module.items.length,
          coveredOwnedContentCount: module.items.length - missingContent.length,
          ownedContentCoverage: placement.ownedContentCoverage,
          missingOwnedObjects,
          missingOwnedContentCount: missingOwnedObjects.length,
          intrudingObjects: otherModuleConflicts.flatMap((other) => other.items || []).filter((item) => (
            item && item.box && schematicRectsOverlap(selectedBox, item.box)
          )).map((item) => ({
            frameId: null,
            module: module.content,
            objectType: item.kind || '对象',
            objectId: item.id || null,
            label: item.label || null,
            bbox: item.box,
            reason: '其他模块内容落入新分区框内'
          })),
          borderConflicts,
          borderConflictCount: borderConflicts.length,
          titleMetrics,
          titleAnchorPolicy: titleMetrics.titleAnchorPolicy,
          titleCorner: titleMetrics.titleCorner,
          titleInset: titleMetrics.titleInset,
          titleInsetMin: titleMetrics.titleInsetMin,
          titlePlacementOk: titleMetrics.titlePlacementOk,
          titlePolicySatisfied,
          titleCoreGap: titleMetrics.titleCoreGap,
          contentOccupancyRatio: titleMetrics.contentOccupancyRatio,
          padding: chosenPadding,
          layoutStatus: layoutOk ? 'ok' : 'manual',
          requiresManualAction: !layoutOk,
          issueType: layoutOk ? null : 'new-frame-conflict',
          titleBlockAvoidanceStatus: titleBlock.status,
          titleBlockGeometry: titleBlock.geometry
        });
        result.contentConflictCount = result.intrudingObjects.length;
      }
    }
    const corners = [...new Set(pagePlacements.map((item) => item.titleCorner))];
    const insets = pagePlacements.map((item) => item.titleInset).filter((value) => value !== null);
    const cornerUniform = pagePlacements.length > 0 && corners.length === 1;
    const insetUniform = insets.length > 0
      && (Math.max(...insets) - Math.min(...insets)) <= SCHEMATIC_GEOMETRY_TOLERANCE;
    const pageTitleRequirements = schematicTitleBusinessRequirements(page, options);
    for (const placement of pagePlacements) {
      placement.titleCornerUniform = cornerUniform;
      placement.titleInsetUniform = insetUniform;
      placement.titleBusinessRequirements = pageTitleRequirements;
      placement.titlePolicySatisfied = Boolean(
        placement.titlePlacementOk
        && !titleBlockBlocks(titleBlock.status)
        && (!pageTitleRequirements.uniformCorner || cornerUniform)
        && (!pageTitleRequirements.uniformInset || insetUniform)
      );
      if (!placement.titlePolicySatisfied) {
        placement.layoutStatus = 'manual';
        placement.requiresManualAction = true;
        placement.issueType = placement.issueType || 'title-policy-unmet';
      }
      const result = resultsByKey.get(placement.moduleKey);
      if (result) {
        result.titleCornerUniform = cornerUniform;
        result.titleInsetUniform = insetUniform;
        result.titleBusinessRequirements = pageTitleRequirements;
        result.titlePolicySatisfied = placement.titlePolicySatisfied;
        if (!placement.titlePolicySatisfied) {
          result.layoutStatus = 'manual';
          result.requiresManualAction = true;
          result.issueType = result.issueType || 'title-policy-unmet';
        }
      }
    }
    // 修复证据保存在受控动作的 provenance 与 moduleLayout 结果中，不记入 skipped。
    if (repairEvidence.length) {
      for (const result of analysis.moduleResults) {
        if (result.removedFrame) result.repairProvenance = repairEvidence;
      }
    }
    moduleLayout.push(...analysis.moduleResults);
  }
  return { actions, skipped, moduleLayout };
}

function findPageVersion(snapshot) {
  const pages = snapshot && snapshot.schematic && snapshot.schematic.pages || [];
  for (const page of pages) {
    const titleBlock = page.titleBlockData || {};
    const candidates = [
      titleBlock.Version && titleBlock.Version.value,
      titleBlock['Part Number'] && titleBlock['Part Number'].value
    ];
    for (const component of page.components || []) {
      if (component.ComponentType !== 'sheet') continue;
      const props = component.OtherProperty || {};
      candidates.push(props.Version, props['Part Number']);
    }
    for (const candidate of candidates) {
      const text = common.text(candidate);
      const match = /(?:^|[^A-Z0-9])V?(\d+)\.(\d+)(?:$|[^0-9])/i.exec(text);
      if (match) {
        return {
          current: text,
          next: `V${Number(match[1])}.${Number(match[2]) + 1}`,
          source: '实时标题栏版本'
        };
      }
    }
  }
  return {
    current: null,
    next: `LIVE-${jlc.stamp().slice(0, 8)}`,
    source: '标题栏无版本号，使用实时日期标识'
  };
}

function auditRuleById(audit) {
  const map = new Map();
  for (const rule of audit && audit.rules || []) map.set(rule.id, rule);
  return map;
}

function existingSchematicMarker(snapshot) {
  const texts = snapshot && snapshot.schematic && snapshot.schematic.texts || [];
  return texts.find((item) => normalizeMarker(item.Content).includes('JLC-EDA-LIVE')) || null;
}

function existingPcbMarker(snapshot) {
  const strings = snapshot && snapshot.pcb && snapshot.pcb.strings || [];
  return strings.find((item) => normalizeMarker(
    item.Text !== undefined ? item.Text : item.Content
  ).includes('JLC-EDA-LIVE')) || null;
}

// ===== 2026-12-30：技能戳文本自愈（“黑字压框”根因修复）=====
// 旧版本技能把摘要戳写成原理图自由文本（如 “JLC-EDA-LIVE V1.2 | 2026-12-27 | 基线 1错误…”），
// 新版本模块框按内容包围体重建后，框边恰好穿过该戳文本（实测戳 BBox Y[190,198] 与新框边 Y=194 相交）。
// 戳文本属于技能元数据：规划器把它从“模块内容归属”中豁免，但必须对“框边几何冲突”负责——
// 检测到相交即生成 sch.modify_string，把戳迁移到最近的空白页脚槽位并刷新为本次真实计数。
function buildCanonicalStampContent(snapshot, audit, now) {
  const d = now instanceof Date ? now : new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const dateText = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const ercCounts = (snapshot && snapshot.schematic && snapshot.schematic.erc && snapshot.schematic.erc.counts) || {};
  const statusCounts = (audit && audit.summary && audit.summary.statusCounts) || {};
  const ercError = finiteNumber(ercCounts.error) || 0;
  const ercWarn = finiteNumber(ercCounts.warn) || 0;
  const warnCount = finiteNumber(statusCounts.warning) || 0;
  const blockedCount = finiteNumber(statusCounts.blocked) || 0;
  return `JLC-EDA-LIVE V2.0 | ${dateText} | ERC ${ercError}错误/${ercWarn}警告 | 审计 ${warnCount}警告/${blockedCount}阻塞 | 详见修改报告`;
}

function stampMeasuredBox(item) {
  const explicit = common.normalizeBox(item && item.BBox);
  if (explicit) return explicit;
  const x = finiteNumber(item && item.X);
  const y = finiteNumber(item && item.Y);
  if (x === null || y === null) return null;
  return { minX: x, minY: y, maxX: x + 230, maxY: y + 8, width: 230, height: 8 };
}

function stampTargetFrame(item, content, x, y) {
  const base = stampMeasuredBox(item);
  const nx = finiteNumber(x);
  const ny = finiteNumber(y);
  if (!base || nx === null || ny === null) return null;
  const oldLen = Math.max(8, String((item && item.Content) || '').length);
  const newLen = Math.max(8, String(content || (item && item.Content) || '').length);
  const ratio = Math.min(1.8, Math.max(0.7, newLen / oldLen));
  const width = Math.max(20, (base.maxX - base.minX) * ratio);
  const height = Math.max(6, base.maxY - base.minY);
  return { minX: nx, minY: ny, maxX: nx + width, maxY: ny + height, width, height };
}

function stampObstacleList(page, extraRectangles) {
  const list = [];
  for (const r of (page && page.rectangles) || []) {
    const box = rectangleFrame(r);
    if (box) list.push({ kind: '既有矩形', id: common.text(r.PrimitiveId), box });
  }
  for (const r of extraRectangles || []) {
    if (r && r.box) list.push({ kind: '计划矩形', id: r.id || null, box: r.box });
  }
  const titleInfo = schematicTitleBlockInfo(page);
  if (titleInfo && titleInfo.status === 'ready' && titleInfo.obstacle && titleInfo.obstacle.box) {
    list.push({ kind: '标题栏', id: 'title-block', box: titleInfo.obstacle.box });
  }
  for (const t of (page && page.texts) || []) {
    if (isSkillAnnotationText(t.Content)) continue;
    const box = schematicObservedTextFrame(t, 'Content', 14, 0);
    if (box) list.push({ kind: '文本', id: common.text(t.PrimitiveId), box });
  }
  return list;
}

function stampEdgeConflict(stampBox, obstacles) {
  if (!stampBox) return false;
  return (obstacles || []).some((o) => {
    if (!o || !o.box || o.kind === '文本') return false;
    if (!schematicRectsOverlap(stampBox, o.box)) return false;
    // 完全落在障碍内部（留 0.5 单位容差）属于“框内文本”，不是边线穿越。
    const shrunk = {
      minX: o.box.minX + 0.5, minY: o.box.minY + 0.5,
      maxX: o.box.maxX - 0.5, maxY: o.box.maxY - 0.5
    };
    return !common.rectInside(stampBox, shrunk);
  });
}

function findStampRelocationSlot(page, item, content, obstacles) {
  const seedX = finiteNumber(item && item.X);
  const seedY = finiteNumber(item && item.Y);
  const geometry = page && page.geometry;
  if (seedX === null || seedY === null || !geometry) return null;
  const seedFrame = stampTargetFrame(item, content, seedX, seedY);
  const width = seedFrame ? seedFrame.width : 230;
  const height = seedFrame ? seedFrame.height : 8;
  const step = 5;
  const maxRadius = 220;
  let best = null;
  let bestScore = Infinity;
  for (let dy = -maxRadius; dy <= maxRadius; dy += step) {
    for (let dx = -maxRadius; dx <= maxRadius; dx += step) {
      const x = seedX + dx;
      const y = seedY + dy;
      const box = { minX: x, minY: y, maxX: x + width, maxY: y + height, width, height };
      if (!common.rectInside(box, geometry)) continue;
      const hit = (obstacles || []).some((o) => o.box && schematicRectsOverlap(box, expandBox(o.box, 1)));
      if (hit) continue;
      // 评分：位移最小；优先向页脚方向（Y 减小，即视觉下方）避让框边，其次上方。
      const distance = Math.hypot(dx, dy);
      const verticalBias = dy < 0 ? 0 : dy > 0 ? 8 : 4;
      const score = distance + verticalBias + Math.abs(dx) * 0.05;
      if (score < bestScore) {
        bestScore = score;
        best = { x: common.round(x, 2), y: common.round(y, 2), box };
      }
    }
  }
  return best;
}

function buildStampReconcileActions(context) {
  const snapshot = context && context.snapshot;
  const audit = context && context.audit;
  const page = context && context.page;
  if (!page) return { actions: [], skipped: [] };
  const stamps = (page.texts || []).filter((t) => isSkillAnnotationText(t.Content));
  if (!stamps.length) return { actions: [], skipped: [] };
  const content = buildCanonicalStampContent(snapshot, audit, context.now);
  const baseObstacles = stampObstacleList(page, context.extraRectangles || []);
  const movedBoxes = [];
  const actions = [];
  const skipped = [];
  stamps.forEach((stamp) => {
    const measured = stampMeasuredBox(stamp);
    const obstacles = baseObstacles.concat(movedBoxes.map((box) => ({ kind: '已调整戳文本', id: null, box })));
    if (!stampEdgeConflict(measured, obstacles)) {
      skipped.push({
        target: 'sch.modify_string',
        reason: '技能戳文本与模块框边/标题栏无几何冲突，保持原位。',
        evidence: { primitiveId: stamp.PrimitiveId, x: stamp.X, y: stamp.Y }
      });
      return;
    }
    const slot = findStampRelocationSlot(page, stamp, content, obstacles);
    if (!slot) {
      skipped.push({
        target: 'sch.modify_string',
        reason: '检测到技能戳文本与框线相交，但页面内未找到安全移位槽位；保留现场并在报告列示。',
        evidence: { primitiveId: stamp.PrimitiveId, x: stamp.X, y: stamp.Y }
      });
      return;
    }
    movedBoxes.push(slot.box);
    actions.push({
      type: 'sch.modify_string',
      controlled: true,
      target: {
        schematicName: page.schematicName,
        pageName: page.name,
        primitiveId: stamp.PrimitiveId
      },
      params: {
        projectId: (snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null),
        schematicName: page.schematicName,
        pageName: page.name,
        primitiveId: stamp.PrimitiveId,
        x: slot.x,
        y: slot.y,
        content,
        rotation: finiteNumber(stamp.Rotation) || 0,
        controlled: true
      },
      reason: `技能版本戳文本（${String(stamp.Content || '').slice(0, 42)}…）与模块框边/标题栏几何相交（框线穿过文字的“黑字压框”）；戳文本为技能元数据，自动迁移到邻近空白槽位并刷新为本次实时 ERC/审计计数。`,
      expectedChange: `戳文本 ${stamp.PrimitiveId} 从 (${stamp.X},${stamp.Y}) 迁至 (${slot.x},${slot.y})，迁移后不与任何框边/标题栏/其他文本相交，内容刷新为本次运行摘要。`,
      sourceRuleIds: ['sch_modular_zone', 'sch_title_info'],
      placement: {
        from: { x: stamp.X, y: stamp.Y, box: measured },
        to: { x: slot.x, y: slot.y, box: slot.box },
        strategy: 'nearest-free-footer-slot'
      }
    });
  });
  return { actions, skipped };
}

// ===== 2026-12-30：PCB 全局重布局兜底（原生 autoLayout / 大模型布局计划）=====
function buildPcbRelayoutAction(context) {
  const mode = common.text(context && context.pcbRelayoutMode || 'auto').toLowerCase();
  const layoutPlan = context && context.pcbLayoutPlan;
  const pcb = context && context.pcb;
  const snapshot = context && context.snapshot;
  const acuteAllowance = normalizeRoutingAcuteAllowance(context && context.routingAcuteAllowance);
  if (mode === 'off' && !layoutPlan) return { action: null, skipped: [] };
  const base = {
    controlled: true,
    sourceRuleIds: ['pcb_silk_no_overlap', 'pcb_drc'],
    target: { scope: 'pcb' }
  };
  if (layoutPlan && Array.isArray(layoutPlan.placements) && layoutPlan.placements.length) {
    const moves = layoutPlan.placements.map((item) => {
      const move = {
        primitiveId: common.text(item.primitiveId) || null,
        designator: common.text(item.designator) || null,
        x: finiteNumber(item.x),
        y: finiteNumber(item.y)
      };
      const rotation = finiteNumber(item.rotation);
      if (rotation !== null) move.rotation = rotation;
      return move;
    }).filter((m) => m.x !== null && m.y !== null && (m.primitiveId || m.designator));
    return {
      action: Object.assign({}, base, {
        type: 'pcb.apply_layout_plan',
        params: {
          moves,
          fixedDesignators: Array.isArray(layoutPlan.fixedDesignators) ? layoutPlan.fixedDesignators.map(common.text) : [],
          reroute: layoutPlan.reroute !== false,
          drcGate: true,
          maxDrcViolations: 0,
          ...(acuteAllowance > 0 ? { acuteAllowance } : {}),
          controlled: true
        },
        reason: '局部逃逸无法消除全部丝印/布局残余时，由调用技能的大模型基于实时布局清单提交整板布局坐标；技能侧校验板框/ID/位移后批量执行 clearRouting→批量移动→autoRouting→DRC 硬门禁，DRC 非零自动回滚。',
        expectedChange: `按大模型布局计划批量移动 ${moves.length} 个器件并整板重布线，DRC=0，丝印碰撞显著下降或清零；失败自动回滚全部位置。`
      }),
      skipped: []
    };
  }
  if (mode === 'native') {
    return {
      action: Object.assign({}, base, {
        type: 'pcb.auto_relayout',
        params: {
          engine: 'native',
          reroute: true,
          drcGate: true,
          maxDrcViolations: 0,
          ...(acuteAllowance > 0 ? { acuteAllowance } : {}),
          controlled: true
        },
        reason: '用户/调用方显式要求 PCB 全局自动重新布局：调用嘉立创 EDA 原生 pcb_Document.autoLayout 重排全部器件，随后整板自动布线并以官方 DRC=0 为硬门禁；失败自动回滚到布局前器件坐标并重布线恢复连通。',
        expectedChange: '原生自动布局完成全部可布局器件，autoRouting 连通全部网络，DRC 违规 0；若门禁失败则回滚，工程恢复到运行前布局。'
      }),
      skipped: []
    };
  }
  // auto（默认安全策略）：脚本不自动执行会搬动全部器件（含连接器/开关等机械锚点）的原生盲排。
  // 实测 pcb_Document.autoLayout 会把 J1/J2/SW1 等锚点一并移到板中央并旋转（2026-12-30 沙箱证据），
  // 虽可做到 DRC=0，但可能破坏结构接口与美观。此处只输出结构化升级提示，由调用技能的大模型读取
  // layout-manifest 后提交 --pcb-layout-plan（pcb.apply_layout_plan，锚点固定+DRC 门禁+回滚）；
  // 无大模型在场且用户显式授权时可用 --pcb-relayout native 启用原生盲排。
  const metrics = context && context.silkMetrics;
  const residual = metrics ? finiteNumber(metrics.builtinLayoutResidualCount) : null;
  const localMoveCount = finiteNumber(context && context.localMoveCount) || 0;
  if (mode === 'auto' && localMoveCount === 0 && residual > 0) {
    return {
      action: null,
      skipped: [{
        target: 'pcb.auto_relayout',
        reason: `局部逃逸本轮无可用移动且仍有 ${residual} 处内建丝印/布局残余；已生成 layout-manifest。安全升级路径：调用技能的大模型基于清单提交 jlc-eda-live/pcb-layout-plan/v1 布局计划（--pcb-layout-plan，固定连接器/开关等机械锚点，整组对齐），或在显式授权后使用 --pcb-relayout native 调用原生自动布局；两条路径均执行 clearRouting→移动→autoRouting→DRC=0 硬门禁，失败自动回滚。`,
        evidence: { residual, policy: 'llm-plan-first-native-on-explicit-authorization' }
      }]
    };
  }
  return { action: null, skipped: [] };
}

// ===== 2027-01-01：走线整洁度自动精简 & 路由感知布局建议 =====
function routingCandidateBrief(item) {
  const brief = {
    net: item.net,
    layer: item.layer,
    from: item.from,
    to: item.to,
    oldLength: item.metrics.oldLength,
    newLength: item.metrics.newLength,
    oldBends: item.metrics.oldBends,
    newBends: item.metrics.newBends,
    gainMil: item.metrics.gainMil,
    bendGain: item.metrics.bendGain,
    reasons: item.reasons.slice()
  };
  if (item.repairKind) brief.repairKind = item.repairKind;
  if (item.metrics.lengthDeltaMil !== undefined) brief.lengthDeltaMil = item.metrics.lengthDeltaMil;
  if (item.acuteRepair) brief.acuteRepair = item.acuteRepair;
  return brief;
}

function buildRoutingBeautifyActions(context) {
  const o = context || {};
  const pcb = o.pcb;
  const mode = routingOpt.normalizeRoutingOptimizeMode(o.routingOptimizeMode);
  const schema = routingOpt.ROUTING_BEAUTIFY_SCHEMA;
  if (!pcb || mode === 'off') {
    return {
      actions: [],
      skipped: [],
      routingBeautify: {
        schema,
        mode,
        summary: {
          candidateCount: 0,
          plannedCount: 0,
          deferredCount: 0,
          totalGainMil: 0,
          totalOldLength: 0,
          totalNewLength: 0,
          totalOldBends: 0,
          totalNewBends: 0,
          bendGain: 0,
          acuteRepairCount: 0,
          totalAcuteRepairExtraMil: 0
        },
        skippedReasons: { disabled: 1 },
        candidates: []
      }
    };
  }
  const maxRewrites = Number.isFinite(o.maxRoutingRewrites) ? Math.max(0, Math.floor(o.maxRoutingRewrites)) : 12;
  const result = routingOpt.planRoutingBeautify(pcb, {
    mode,
    maxRewrites,
    clearanceMil: o.routingClearanceMil
  });
  const advice = {
    schema,
    mode,
    clearanceMil: result.clearanceMil,
    edgeMarginMil: result.edgeMarginMil,
    summary: result.summary,
    skippedReasons: result.skippedReasons,
    candidates: result.candidates.slice(0, 60).map(routingCandidateBrief),
    deferred: result.deferred.slice(0, 40).map(routingCandidateBrief),
    enableCommand: 'node scripts/run.js <工程.eprj3> --mode modify --pcb-routing-optimize auto',
    suppressedByReroute: Boolean(o.suppressedByReroute),
    suppressedByBoardFit: Boolean(o.suppressedByBoardFit)
  };
  const actions = [];
  const skipped = [];
  if (mode === 'auto' && o.suppressedByReroute) {
    if (result.candidates.length) {
      skipped.push({
        target: 'pcb.beautify_routing',
        reason: o.suppressedByBoardFit
          ? `同一计划包含板框适配动作（pcb.modify_board_outline），本轮先执行板框收缩/圆角与铺铜重建；已识别的 ${result.candidates.length} 处布线精简候选留待下一轮基于新快照重跑 modify 自动续做。`
          : `同一计划包含会清线重布的器件移动/布局动作（pcb.move_component / apply_layout_plan / auto_relayout），本轮先执行重布线；已识别的 ${result.candidates.length} 处布线精简候选不基于旧线 ID 执行，留待下一轮基于新快照重跑 modify 自动续做。`,
        evidence: {
          kind: 'routing-beautify-deferred-reroute',
          deferredCount: result.candidates.length,
          summary: result.summary,
          candidates: result.candidates.slice(0, 20).map(routingCandidateBrief)
        }
      });
    }
  } else if (mode === 'auto') {
    result.planned.forEach((item) => {
      const first = item.anchors && item.anchors.start ? item.anchors.start : item.fromPolyline[0];
      const last = item.anchors && item.anchors.end ? item.anchors.end : item.fromPolyline[item.fromPolyline.length - 1];
      const isAcuteRepair = item.repairKind === 'acute-junction';
      const params = {
        net: item.net,
        layer: item.layer,
        lineWidth: item.lineWidth,
        removeLineIds: item.removeLineIds.slice(),
        createLines: item.createLines.map((line) => ({
          startX: line.startX,
          startY: line.startY,
          endX: line.endX,
          endY: line.endY
        })),
        anchors: {
          start: { x: first.x, y: first.y },
          end: { x: last.x, y: last.y }
        },
        controlled: true
      };
      if (isAcuteRepair) params.junctionRepair = true;
      const deltaMil = item.metrics.lengthDeltaMil !== undefined
        ? item.metrics.lengthDeltaMil
        : Number((item.metrics.newLength - item.metrics.oldLength).toFixed(2));
      const deltaText = `${deltaMil >= 0 ? '+' : ''}${deltaMil}mil`;
      actions.push({
        type: 'pcb.beautify_routing',
        controlled: true,
        target: {
          scope: 'pcb-routing',
          net: item.net,
          layer: item.layer,
          lineIds: item.removeLineIds.slice(),
          from: item.from,
          to: item.to
        },
        params,
        placement: {
          unit: 'mil',
          strategy: isAcuteRepair ? 'repair-acute-junction-octilinear' : 'replace-anchor-subchain-octilinear',
          before: item.fromPolyline,
          after: item.toPolyline,
          metrics: item.metrics,
          reasons: item.reasons.slice()
        },
        reason: isAcuteRepair
          ? `锐角拐角修复：${item.net} L${item.layer} 共享端点${item.acuteRepair ? ` (${item.acuteRepair.x},${item.acuteRepair.y})` : ''} 两走线夹角 ${item.acuteRepair ? item.acuteRepair.oldAcuteAngles.join('/') : '锐角'}°，重写紧邻分支 ${item.metrics.oldSegments} 段/${item.metrics.oldLength}mil → ${item.metrics.newSegments} 段/${item.metrics.newLength}mil（长度变化 ${deltaText}，≤+${routingOpt.ACUTE_REPAIR_MAX_EXTRA_MIL}mil 上限）；保持 45°/90°、锚点不变、其它锚点不新增锐角/斜角，官方 DRC 增量门禁，失败自动回滚。`
          : `走线精简：${item.net} L${item.layer} 锚点间 ${item.metrics.oldSegments} 段/${item.metrics.oldLength}mil/${item.metrics.oldBends} 弯 → ${item.metrics.newSegments} 段/${item.metrics.newLength}mil/${item.metrics.newBends} 弯（${item.reasons.join('+')}）；所有新线段保持 45°/90°，仅重写同网同层锚点间子链，官方 DRC=0 硬门禁，失败自动回滚。`,
        sourceRuleIds: ['pcb_routing_clean', 'pcb_corner_45deg'],
        expectedChange: `删除 ${item.removeLineIds.length} 段旧走线并创建 ${item.createLines.length} 段 45°/90° 新走线，长度 ${item.metrics.oldLength}→${item.metrics.newLength}mil（${deltaText}），弯折 ${item.metrics.oldBends}→${item.metrics.newBends}。`
      });
    });
    if (result.deferred.length) {
      skipped.push({
        target: 'pcb.beautify_routing',
        reason: `布线精简本轮执行 ${result.planned.length} 处（每轮上限 ${maxRewrites}），其余 ${result.deferred.length} 处安全候选留待下一轮：基于新快照重跑 modify 即自动续做。`,
        evidence: {
          kind: 'routing-beautify-deferred',
          deferredCount: result.deferred.length,
          candidates: result.deferred.slice(0, 20).map(routingCandidateBrief)
        }
      });
    }
  } else if (result.candidates.length) {
    const acuteText = result.summary.acuteRepairCount
      ? `，含 ${result.summary.acuteRepairCount} 处锐角拐角修复（合计增加 ${result.summary.totalAcuteRepairExtraMil} mil）`
      : '';
    skipped.push({
      target: 'pcb.beautify_routing',
      reason: `检测到 ${result.candidates.length} 处可安全处理的走线（净变化 ${result.summary.totalGainMil} mil、弯折变化 ${result.summary.totalOldBends - result.summary.totalNewBends}${acuteText}），当前 --pcb-routing-optimize ${mode} 仅输出建议；启用自动精简：--pcb-routing-optimize auto。`,
      evidence: {
        kind: 'routing-beautify-advice',
        summary: result.summary,
        candidates: result.candidates.slice(0, 20).map(routingCandidateBrief)
      }
    });
  }
  return { actions, skipped, routingBeautify: advice };
}

// 2027-01-02：布局分批规划——与执行端 __LOCAL_REROUTE_MAX_LINE_SHARE=0.6 同口径预判“局部重布优先”是否可用。
// 根因：--pcb-layout-optimize on 把 3 个旋转 + 5 个平移捆成一个 pcb.apply_layout_plan，受影响网络覆盖 215/267 条走线（80.5%）>60%，
// 被迫整板 clearRouting+autoRouting，产出 4 个锐角被门禁拒绝并整体回滚，旋转精简随之丢失。
// 规划侧改为：旋转精简优先独立成批（影响局部、可证明收益）；其余批次按受影响走线份额 ≤60% 贪心组批，超出份额或未入选的候选顺延下一轮（pcb-layout-deferred）。
const PCB_LAYOUT_LOCAL_REROUTE_MAX_LINE_SHARE = 0.6;

function layoutCopperBudgetModel(pcb) {
  const lines = Array.isArray(pcb && pcb.lines) ? pcb.lines : [];
  const vias = Array.isArray(pcb && pcb.vias) ? pcb.vias : [];
  const totalLines = lines.length;
  const padOwner = new Map();
  const componentPins = pcb && pcb.componentPins && typeof pcb.componentPins === 'object' ? pcb.componentPins : {};
  for (const cid of Object.keys(componentPins)) {
    const list = Array.isArray(componentPins[cid]) ? componentPins[cid] : [];
    for (const pin of list) {
      const pid = common.text(pin && (pin.PrimitiveId !== undefined ? pin.PrimitiveId : pin.primitiveId));
      if (pid) padOwner.set(pid, common.text(cid));
    }
  }
  const componentIds = (Array.isArray(pcb && pcb.components) ? pcb.components : [])
    .map((c) => common.text(c && (c.PrimitiveId !== undefined ? c.PrimitiveId : c.primitiveId)))
    .filter(Boolean);
  const netsByComponent = new Map();
  for (const pad of (Array.isArray(pcb && pcb.pads) ? pcb.pads : [])) {
    const pid = common.text(pad && (pad.PrimitiveId !== undefined ? pad.PrimitiveId : pad.primitiveId));
    let owner = common.text(pad && (pad.ComponentPrimitiveId !== undefined ? pad.ComponentPrimitiveId : pad.componentPrimitiveId))
      || padOwner.get(pid)
      || '';
    if (!owner && pid) {
      for (const cid of componentIds) {
        if (pid.startsWith(cid)) { owner = cid; break; }
      }
    }
    const net = common.text(pad && (pad.Net !== undefined ? pad.Net : pad.net));
    if (!owner || !net) continue;
    if (!netsByComponent.has(owner)) netsByComponent.set(owner, new Set());
    netsByComponent.get(owner).add(net);
  }
  const statsFor = (componentIdsInput) => {
    const nets = new Set();
    for (const id of (Array.isArray(componentIdsInput) ? componentIdsInput : [])) {
      const set = netsByComponent.get(id);
      if (set) for (const net of set) nets.add(net);
    }
    let affectedLines = 0;
    let affectedVias = 0;
    let locked = 0;
    for (const line of lines) {
      const net = common.text(line && (line.Net !== undefined ? line.Net : line.net));
      if (!net || !nets.has(net)) continue;
      affectedLines += 1;
      if (line && (line.PrimitiveLock === true || line.primitiveLock === true)) locked += 1;
    }
    for (const via of vias) {
      const net = common.text(via && (via.Net !== undefined ? via.Net : via.net));
      if (!net || !nets.has(net)) continue;
      affectedVias += 1;
      if (via && (via.PrimitiveLock === true || via.primitiveLock === true)) locked += 1;
    }
    const maxAffectedLines = Math.floor(totalLines * PCB_LAYOUT_LOCAL_REROUTE_MAX_LINE_SHARE);
    const hasCopper = affectedLines > 0;
    const eligible = hasCopper && locked === 0 && affectedLines < totalLines && affectedLines <= maxAffectedLines;
    return {
      nets: [...nets].sort(),
      affectedLines,
      affectedVias,
      locked,
      totalLines,
      totalVias: vias.length,
      maxAffectedLines,
      hasCopper,
      eligible,
      reason: !hasCopper ? 'no-affected-lines'
        : locked > 0 ? 'locked-affected-copper'
          : affectedLines >= totalLines ? 'affected-covers-all-lines'
            : affectedLines > maxAffectedLines ? 'affected-share-too-high' : 'eligible'
    };
  };
  return { totalLines, statsFor };
}

function buildPcbLayoutOptimize(context) {
  const o = context || {};
  const pcb = o.pcb;
  const mode = routingOpt.normalizeLayoutOptimizeMode(o.layoutOptimizeMode);
  const acuteAllowance = normalizeRoutingAcuteAllowance(o.routingAcuteAllowance);
  if (!pcb || mode === 'off') {
    return { action: null, skipped: [], layoutAdvice: null };
  }
  const advice = routingOpt.optimizeLayout(pcb, {
    maxSuggestions: Number.isFinite(o.maxLayoutSuggestions) ? o.maxLayoutSuggestions : 12,
    ...(Number.isFinite(o.maxRotationSuggestions) ? { maxRotationSuggestions: o.maxRotationSuggestions } : {}),
    maxDisplacementMil: Number.isFinite(o.maxLayoutDisplacementMil) ? o.maxLayoutDisplacementMil : 200
  });
  advice.mode = mode;
  if (!advice.suggestionCount) return { action: null, skipped: [], layoutAdvice: advice };
  if (o.existingLayoutAction) {
    return {
      action: null,
      skipped: [],
      layoutAdvice: advice
    };
  }
  if (mode === 'on' || mode === 'auto') {
    // auto：自动应用“消除异网走线穿越器件本体”的平移建议 + “元器件旋转精简布线”建议（几何可证、影响局部网络）；
    // on：从全量安全建议池（含仅缩短 HPWL 的平移）中按同规则选满每轮名额。
    const pool = mode === 'on'
      ? advice.suggestions
      : advice.suggestions.filter((item) => item.kind === 'rotation' || item.interferenceBefore > 0);
    if (!pool.length) {
      return {
        action: null,
        skipped: [{
          target: 'pcb.apply_layout_plan',
          reason: `路由感知布局建议：当前未发现可自动应用的旋转精简或需平移消除的异网走线穿越器件本体；另有 ${advice.suggestionCount} 个仅缩短 HPWL 的平移建议输出在 pcb-layout-suggestion.json，如需应用可显式 --pcb-layout-optimize on 或 --pcb-layout-plan 回灌。`,
          evidence: {
            kind: 'pcb-layout-advice',
            totalHpwlMil: advice.totalHpwlMil,
            suggestionCount: advice.suggestionCount,
            top: advice.suggestions.slice(0, 10),
            enableCommand: advice.enableCommand
          }
        }],
        layoutAdvice: advice
      };
    }
    const maxMoves = Math.min(
      Number.isFinite(o.maxLayoutMoves) ? Math.max(1, Math.floor(o.maxLayoutMoves)) : 8,
      pool.length,
      60
    );
    // 2027-01-02（第五轮 O4）：auto/on 统一为“干扰驱动平移保留最低名额”，避免多旋转器件把动作池占满；
    // auto 仅保留旋转与干扰平移，on 在保留名额后用其余旋转/平移按 HPWL 收益降序补满。
    const rotationPool = pool.filter((item) => item.kind === 'rotation');
    const interferencePool = pool.filter((item) => item.kind !== 'rotation' && item.interferenceBefore > 0);
    const otherTranslationPool = pool.filter((item) => item.kind !== 'rotation' && !(item.interferenceBefore > 0));
    let selected = null;
    if (!rotationPool.length || !interferencePool.length) {
      selected = pool.slice(0, maxMoves);
    } else {
      const reserve = Math.min(interferencePool.length, Math.max(1, Math.floor(maxMoves / 2)));
      const rotationTake = Math.min(rotationPool.length, Math.max(0, maxMoves - reserve));
      selected = [
        ...rotationPool.slice(0, rotationTake),
        ...interferencePool.slice(0, Math.max(0, maxMoves - rotationTake))
      ];
      if (selected.length < maxMoves) {
        const remaining = [
          ...rotationPool.slice(rotationTake),
          ...interferencePool.slice(Math.max(0, maxMoves - rotationTake)),
          ...(mode === 'on' ? otherTranslationPool : [])
        ].sort((a, b) => (Number(b.hpwlImprovementMil) || 0) - (Number(a.hpwlImprovementMil) || 0));
        selected.push(...remaining.slice(0, maxMoves - selected.length));
      }
    }
    // 2027-01-02：按执行端局部重布份额（≤60% 走线）分批；旋转精简优先独立成批落盘，
    // 避免旋转与大批平移捆在同一事务里被整板重布/锐角门禁连同回滚（仅在受影响网络确有铜箔时分批）。
    const budgetModel = layoutCopperBudgetModel(pcb);
    const selectedStats = budgetModel.statsFor(selected.map((item) => item.primitiveId));
    let emitted = selected.slice();
    let batchReason = null;
    let stagedOut = [];
    const rotationSelectedAll = selected.filter((item) => item.kind === 'rotation');
    if (selectedStats.hasCopper && !selectedStats.eligible) {
      if (rotationSelectedAll.length) {
        const rotStats = budgetModel.statsFor(rotationSelectedAll.map((item) => item.primitiveId));
        if (!rotStats.hasCopper || rotStats.eligible) {
          emitted = rotationSelectedAll.slice();
          batchReason = 'rotation-first-staging';
          stagedOut = selected.filter((item) => item.kind !== 'rotation');
        }
      }
      if (!batchReason) {
        const picked = [];
        const pickedIds = new Set();
        for (const item of selected) {
          const trial = budgetModel.statsFor([...pickedIds, item.primitiveId]);
          if (trial.hasCopper && !trial.eligible) continue;
          picked.push(item);
          pickedIds.add(item.primitiveId);
        }
        if (picked.length) {
          emitted = picked;
          batchReason = 'local-reroute-share-budget';
          stagedOut = selected.filter((item) => !pickedIds.has(item.primitiveId));
        } else {
          emitted = selected.slice(0, 1);
          batchReason = 'local-reroute-share-exceeded-single';
          stagedOut = selected.slice(1);
        }
      }
    }
    const emittedStats = budgetModel.statsFor(emitted.map((item) => item.primitiveId));
    const rotationSelected = emitted.filter((item) => item.kind === 'rotation');
    const translationSelected = emitted.filter((item) => item.kind !== 'rotation');
    const moves = emitted.map((item) => {
      const move = {
        primitiveId: item.primitiveId,
        designator: item.designator,
        x: item.to.x,
        y: item.to.y
      };
      if (item.rotation !== null && item.rotation !== undefined) move.rotation = item.rotation;
      return move;
    });
    const rotationText = rotationSelected.length
      ? `旋转 ${rotationSelected.length} 个 2 引脚器件（${rotationSelected.map((s) => `${s.designator}:${s.rotationBefore}°→${s.rotationAfter}°`).join('、')}，预估缩短同网焊盘连线距离 ${rotationSelected.reduce((sum, s) => sum + (s.routingGainMil || 0), 0).toFixed(1)} mil）`
      : '';
    const translationText = translationSelected.length
      ? `平移 ${translationSelected.length} 个器件（预估缩短相关网络连线 ${translationSelected.reduce((sum, s) => sum + s.hpwlImprovementMil, 0).toFixed(1)} mil）`
      : '';
    const changeText = [rotationText, translationText].filter(Boolean).join('；');
    // 2027-01-02（自动化闭环微调）：本轮只发放部分可自动执行候选时记录剩余数量，
    // nextSteps 据此生成同参数 rerun 步骤，由调用方基于新快照自动续做直到 deferredCount=0。
    const deferredCount = Math.max(0, pool.length - emitted.length);
    advice.deferredCount = deferredCount;
    advice.localRerouteBudget = {
      totalLines: emittedStats.totalLines,
      affectedLines: emittedStats.affectedLines,
      maxAffectedLines: emittedStats.maxAffectedLines,
      nets: emittedStats.nets,
      eligible: emittedStats.eligible,
      reason: emittedStats.reason,
      batchReason: batchReason || 'all-selected-local-eligible'
    };
    const deferText = batchReason === 'rotation-first-staging'
      ? `本轮先独立落盘旋转精简批次 ${emitted.length} 个（受影响走线 ${emittedStats.affectedLines}/${emittedStats.totalLines}，局部重布上限 ${emittedStats.maxAffectedLines} 条），平移候选 ${stagedOut.length} 个顺延下一轮（避免与旋转同批时因整板重布满板回滚连带丢失旋转）`
      : batchReason === 'local-reroute-share-budget'
        ? `本轮按局部重布份额（受影响走线 ${emittedStats.affectedLines}/${emittedStats.totalLines} ≤ 上限 ${emittedStats.maxAffectedLines} 条）发放 ${emitted.length} 个动作，超出份额的候选 ${stagedOut.length} 个顺延下一轮`
        : batchReason === 'local-reroute-share-exceeded-single'
          ? `本轮仅发放优先级最高 1 个动作（其受影响走线已超局部重布份额，走整板重布+锐角/DRC 门禁），其余候选顺延下一轮`
          : `本轮按名额上限发放 ${emitted.length} 个动作`;
    const layoutSkipped = deferredCount > 0 ? [{
      target: 'pcb.apply_layout_plan',
      reason: `路由感知布局${deferText}，另有 ${deferredCount} 个可自动执行候选留待下一轮：基于新快照重跑 modify 即自动续做。`,
      evidence: {
        kind: 'pcb-layout-deferred',
        deferredCount,
        selectedCount: emitted.length,
        poolCount: pool.length,
        totalSuggestionCount: advice.suggestionCount,
        deferredReason: batchReason || 'move-cap',
        emittedDesignators: emitted.map((item) => item.designator),
        stagedOutDesignators: stagedOut.map((item) => item.designator),
        localRerouteBudget: {
          totalLines: emittedStats.totalLines,
          affectedLines: emittedStats.affectedLines,
          maxAffectedLines: emittedStats.maxAffectedLines,
          nets: emittedStats.nets,
          eligible: emittedStats.eligible,
          reason: emittedStats.reason
        }
      }
    }] : [];
    return {
      action: {
        type: 'pcb.apply_layout_plan',
        controlled: true,
        target: { scope: 'pcb-layout', designators: moves.map((m) => m.designator) },
        params: {
          moves,
          fixedDesignators: advice.fixedDesignators.slice(),
          reroute: true,
          drcGate: true,
          maxDrcViolations: 0,
          ...(acuteAllowance > 0 ? { acuteAllowance } : {}),
          controlled: true
        },
        placement: {
          unit: 'mil',
          strategy: 'routing-aware-grid-placement',
          initialTotalHpwlMil: advice.initialTotalHpwlMil,
          postRotationTotalHpwlMil: advice.postRotationTotalHpwlMil,
          totalHpwlMil: advice.totalHpwlMil,
          localRerouteBudget: advice.localRerouteBudget,
          suggestions: emitted
        },
        reason: `路由感知布局优化（--pcb-layout-optimize ${mode}）：${changeText || `选取 ${moves.length} 个非固定器件`}${batchReason === 'rotation-first-staging' ? '；旋转精简独立成批优先落盘，平移顺延下一轮' : batchReason === 'local-reroute-share-budget' ? '；按局部重布份额预算分批落盘' : ''}；旋转按“受影响网络焊盘到最近同网锚点曼哈顿距离”降幅评分（仅 2 引脚对称非铺铜网络器件 180° 换向且封装包络不变），平移按“总连线半周长 HPWL + 异网走线穿越本体干扰 + 位移惩罚”评分${mode === 'auto' ? '（auto 处理旋转精简与检测到异网走线穿越器件本体的平移）' : ''}；连接器/开关/锁定/贴边器件保持在 fixedDesignators，受影响网络局部重布优先，官方 DRC=0 硬门禁，失败自动回滚。`,
        sourceRuleIds: ['pcb_routing_clean', 'pcb_placement_rational'],
        expectedChange: `${changeText}并仅重布受影响网络（其余网络保留基线铜箔，必要时自动回退整板重布线），DRC 必须为 0；失败自动恢复全部基线位置/旋转与干净布线。`
      },
      skipped: layoutSkipped,
      layoutAdvice: advice
    };
  }
  return {
    action: null,
    skipped: [{
      target: 'pcb.apply_layout_plan',
      reason: `路由感知布局建议：检测到 ${advice.suggestionCount} 个非固定器件可安全优化（其中旋转精简 ${advice.rotationSuggestionCount || 0} 个、平移 ${advice.translationSuggestionCount === undefined ? advice.suggestionCount : advice.translationSuggestionCount} 个；当前总 HPWL ${advice.totalHpwlMil} mil，固定锚点 ${advice.fixedDesignators.join('/') || '无'}）。当前 --pcb-layout-optimize ${mode} 仅输出建议与 layout-manifest；启用自动优化：--pcb-layout-optimize auto（旋转精简 + 干扰驱动平移）或 on（全部建议），或将 pcb-layout-suggestion.json 经 --pcb-layout-plan 回灌。`,
      evidence: {
        kind: 'pcb-layout-advice',
        totalHpwlMil: advice.totalHpwlMil,
        suggestionCount: advice.suggestionCount,
        top: advice.suggestions.slice(0, 10),
        enableCommand: advice.enableCommand
      }
    }],
    layoutAdvice: advice
  };
}

function buildSchLayoutAction(context) {
  const plan = context && context.schLayoutPlan;
  const page = context && context.page;
  const snapshot = context && context.snapshot;
  if (!plan || !Array.isArray(plan.placements) || !plan.placements.length || !page) return null;
  const moves = plan.placements.map((item) => {
    const move = {
      primitiveId: common.text(item.primitiveId) || null,
      designator: common.text(item.designator) || null,
      x: finiteNumber(item.x),
      y: finiteNumber(item.y)
    };
    const rotation = finiteNumber(item.rotation);
    if (rotation !== null) move.rotation = rotation;
    return move;
  }).filter((m) => m.primitiveId && m.x !== null && m.y !== null);
  if (!moves.length) return null;
  return {
    type: 'sch.apply_layout',
    controlled: true,
    target: { schematicName: page.schematicName, pageName: page.name },
    params: {
      projectId: (snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null),
      schematicName: page.schematicName,
      pageName: page.name,
      moves,
      controlled: true
    },
    reason: '调用技能的大模型在常规网格对齐无法满足可读性时提交原理图布局计划；执行端对每个器件做“器件+附着导线端点+锚定属性”的连线保持式联动，避免 sch.PrimitiveComponent.modify 单独移动撕断导线（2026-12-29 实测 26→25 网、ERC 2→7 警告、PCB DRC Netlist Error）。',
    expectedChange: `连线保持式移动 ${moves.length} 个原理图器件，网表网络数与 ERC 违规数不增加；异常时整批回滚。`,
    sourceRuleIds: ['sch_layout_readable', 'sch_erc']
  };
}

// 大模型布局计划文件 schema：jlc-eda-live/pcb-layout-plan/v1 与 /sch-layout-plan/v1。
// 仅做文件级结构规范化；与实时快照相关的 ID/板框/页面校验由 validatePlan 完成。
function normalizeLayoutPlanFile(json, kind) {
  const errors = [];
  if (!json || typeof json !== 'object') return { plan: null, errors: ['布局计划文件必须为 JSON 对象'] };
  const expectedSchema = kind === 'sch'
    ? 'jlc-eda-live/sch-layout-plan/v1'
    : 'jlc-eda-live/pcb-layout-plan/v1';
  if (common.text(json.schema) !== expectedSchema) {
    errors.push(`schema 必须为 ${expectedSchema}`);
  }
  const placements = Array.isArray(json.placements) ? json.placements : [];
  if (!placements.length) errors.push('placements 必须为非空数组');
  placements.forEach((item, i) => {
    if (!item || typeof item !== 'object') { errors.push(`placements[${i}] 必须为对象`); return; }
    if (!common.text(item.primitiveId) && !common.text(item.designator)) {
      errors.push(`placements[${i}] 需要 primitiveId 或 designator`);
    }
    if (!isStrictFinite(item.x) || !isStrictFinite(item.y)) {
      errors.push(`placements[${i}] 的 x/y 必须为有限 number（PCB 单位 mil；原理图单位=10mil）`);
    }
    if (item.rotation !== undefined && !isStrictFinite(item.rotation)) {
      errors.push(`placements[${i}].rotation 必须为有限 number`);
    }
  });
  if (kind === 'pcb' && json.fixedDesignators !== undefined && !Array.isArray(json.fixedDesignators)) {
    errors.push('fixedDesignators 必须为字符串数组');
  }
  return { plan: errors.length ? null : json, errors };
}

function buildSchematicAction(context) {
  const {
    snapshot,
    audit,
    page,
    versionInfo,
    dateText,
    dateCode,
    ruleIds,
    extraObstacles
  } = context;
  const existing = existingSchematicMarker(snapshot);
  if (existing) {
    return {
      skipped: {
        target: 'sch.add_text',
        reason: '基线快照已存在 JLC-EDA-LIVE 修改记录文本，避免重复写入。',
        evidence: {
          primitiveId: existing.PrimitiveId || null,
          content: existing.Content || null,
          x: existing.X,
          y: existing.Y
        }
      }
    };
  }
  if (!page || !page.geometry) {
    return {
      skipped: {
        target: 'sch.add_text',
        reason: '未解析到原理图页面有效边界，禁止写入。'
      }
    };
  }
  const counts = audit && audit.summary && audit.summary.statusCounts || {};
  const version = versionInfo.next;
  const content = `JLC-EDA-LIVE ${version} | ${dateText.slice(0, 10)} | 基线 ${counts.error || 0}错误 ${counts.warning || 0}警告 ${counts.blocked || 0}阻塞 | 详见修改报告`;
  const fontSize = 18;
  const frame = schematicTextFrame(0, 0, content, fontSize, 0);
  const size = {
    width: frame.maxX - frame.minX,
    height: frame.maxY - frame.minY
  };
  const safetyPadding = 8;
  const obstacles = schematicObstacles(page).concat(extraObstacles || []);
  const safeObstacles = obstacles.map((item) => Object.assign({}, item, {
    box: expandBox(item.box, safetyPadding)
  }));
  const free = findFreeBox(page.geometry, size, safeObstacles, 30, 10);
  if (!free) {
    return {
      skipped: {
        target: 'sch.add_text',
        reason: '原理图页面内未找到满足避让要求的空白区域，未写入。',
        evidence: { textLength: content.length, fontSize, obstacleCount: obstacles.length }
      }
    };
  }
  const x = common.round(free.minX, 2);
  const y = common.round(free.minY, 2);
  return {
    action: {
      id: 'ACT-001',
      type: 'sch.add_text',
      target: {
        schematicName: page.schematicName,
        pageName: page.name
      },
      params: {
        projectId: (snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null),
        schematicName: page.schematicName,
        pageName: page.name,
        text: content,
        x,
        y,
        rotation: 0
      },
      placement: {
        freeBox: free,
        actualFrame: schematicTextFrame(x, y, content, fontSize, 0),
        safetyPadding,
        obstacleCount: obstacles.length,
        strategy: '按页面边界扫描，避让器件引脚、可见属性、导线、现有文本与本次新增分区矩形'
      },
      reason: `基线实时审计为 ${counts.error || 0} 错误、${counts.warning || 0} 警告、${counts.blocked || 0} 阻塞；新增版本记录以保留本次复核证据。`,
      sourceRuleIds: ruleIds.filter((id) => id === 'sch_version_log' || id === 'sch_title_info'),
      expectedChange: `在原理图 ${page.schematicName}/${page.name} 写入 ${version} 实时修改记录。`
    }
  };
}

function buildPcbAction(context) {
  const {
    snapshot,
    audit,
    pcb,
    versionInfo,
    dateCode,
    ruleIds,
    extraObstacles
  } = context;
  const bounds = pcb && pcb.boardBounds;
  if (!bounds) {
    return {
      skipped: {
        target: 'pcb.create_string',
        reason: '未解析到有效板框范围，禁止写入板内丝印。'
      }
    };
  }
  const counts = audit && audit.summary && audit.summary.statusCounts || {};
  const content = `JLC-EDA-LIVE ${versionInfo.next} ${dateCode}`;
  const existing = existingPcbMarker(snapshot);
  const commonParams = {
    layer: 3,
    text: content,
    fontFamily: 'default',
    fontSize: 30,
    lineWidth: 5,
    alignMode: 3,
    rotation: 0,
    reverse: false,
    expansion: 0,
    mirror: false,
    primitiveLock: false
  };
  if (existing) {
    const existingId = common.text(existing.PrimitiveId);
    if (existingId) {
      const obstacles = (extraObstacles || silkObstacles(pcb, {
        excludePrimitiveIds: [existingId]
      })).filter((item) => common.text(item && item.id) !== existingId);
      const safetyPadding = 12;
      const merged = Object.assign({}, existing, {
        X: finiteNumber(existing.X),
        Y: finiteNumber(existing.Y),
        Text: content,
        FontFamily: commonParams.fontFamily,
        FontSize: commonParams.fontSize,
        LineWidth: commonParams.lineWidth,
        AlignMode: commonParams.alignMode,
        Rotation: commonParams.rotation,
        Reverse: commonParams.reverse,
        Expansion: commonParams.expansion,
        Mirror: commonParams.mirror,
        PrimitiveLock: commonParams.primitiveLock,
        BBox: null,
        BBoxSource: null
      });
      let frame = merged.X === null || merged.Y === null
        ? null
        : pcbTextFrame(merged, 'Text', 0);
      let relocated = false;
      const originalFrame = frame;
      const collides = !frame
        || !common.rectInside(frame, bounds)
        || obstacles.some((item) => obstacleHit(item, frame, safetyPadding));
      if (collides) {
        const template = pcbTextFrame({
          X: 0,
          Y: 0,
          Text: content,
          FontSize: commonParams.fontSize,
          LineWidth: commonParams.lineWidth,
          AlignMode: commonParams.alignMode,
          Rotation: commonParams.rotation,
          Mirror: commonParams.mirror,
          Expansion: commonParams.expansion
        }, 'Text', 0);
        const size = template
          ? { width: template.maxX - template.minX, height: template.maxY - template.minY }
          : null;
        const safeObstacles = obstacles.map((item) => Object.assign({}, item, {
          box: expandBox(item.box, safetyPadding)
        }));
        const free = size
          ? findFreeBox(bounds, size, safeObstacles, 40, 20)
          : null;
        if (free) {
          merged.X = common.round(free.minX, 2);
          merged.Y = common.round(free.minY, 2);
          frame = pcbTextFrame(merged, 'Text', 0);
          relocated = true;
        }
      }
      if (collides && !relocated) {
        return {
          skipped: {
            target: 'pcb.modify_string',
            reason: '基线版本丝印与现有障碍冲突且板框内未找到满足安全间距的重定位位置，未自动更新。',
            evidence: {
              primitiveId: existingId,
              x: existing.X,
              y: existing.Y,
              content: existing.Text || null,
              boardBounds: bounds,
              obstacleCount: obstacles.length,
              safetyPadding
            }
          }
        };
      }
      if (!frame || !common.rectInside(frame, bounds)) {
        return {
          skipped: {
            target: 'pcb.modify_string',
            reason: '基线版本丝印缺少有效坐标、已超出板框且未找到安全重定位位置，未自动更新。',
            evidence: {
              primitiveId: existingId,
              x: existing.X,
              y: existing.Y,
              content: existing.Text || null,
              boardBounds: bounds,
              obstacleCount: obstacles.length
            }
          }
        };
      }
      // 2027-01-01：幂等保护——内容/样式/位置与基线一致且无需重定位时不生成空动作，避免每次 modify 重复改写同一丝印戳。
      const sameNumber = (left, right) => {
        const a = finiteNumber(left);
        const b = finiteNumber(right);
        if (a === null || b === null) return a === b;
        return Math.abs(a - b) <= 0.01;
      };
      const unchangedMarker = !relocated
        && common.text(existing.Text) === content
        && sameNumber(existing.X, merged.X)
        && sameNumber(existing.Y, merged.Y)
        && common.text(existing.FontFamily || 'default').toLowerCase() === commonParams.fontFamily
        && sameNumber(existing.FontSize, commonParams.fontSize)
        && sameNumber(existing.LineWidth, commonParams.lineWidth)
        && sameNumber(existing.AlignMode, commonParams.alignMode)
        && sameNumber(existing.Rotation === undefined ? 0 : existing.Rotation, commonParams.rotation)
        && Boolean(existing.Reverse) === commonParams.reverse
        && sameNumber(existing.Expansion === undefined ? 0 : existing.Expansion, commonParams.expansion)
        && Boolean(existing.Mirror) === commonParams.mirror
        && Boolean(existing.PrimitiveLock) === commonParams.primitiveLock;
      if (unchangedMarker) {
        return {
          skipped: {
            target: 'pcb.modify_string',
            reason: '板级版本丝印的内容、样式与位置均与本次实时版本一致，无需重复修改。',
            evidence: {
              primitiveId: existingId,
              x: merged.X,
              y: merged.Y,
              content,
              unchanged: true
            }
          }
        };
      }
      return {
        action: {
          id: 'ACT-002',
          type: 'pcb.modify_string',
          target: { primitiveId: existingId },
          params: Object.assign({ primitiveId: existingId }, commonParams, {
            x: common.round(merged.X, 2),
            y: common.round(merged.Y, 2)
          }),
          placement: {
            reusedMarker: true,
            relocated,
            boardBounds: bounds,
            originalFrame,
            actualFrame: frame,
            safetyPadding,
            obstacleCount: obstacles.length
          },
          reason: relocated
            ? '基线中已有 JLC-EDA-LIVE 板级版本丝印，但原位置与现有丝印障碍冲突或越界，更新并重定位至安全空白区。'
            : '基线中已有 JLC-EDA-LIVE 板级版本丝印，原位更新为本次实时版本，避免重复叠加。',
          sourceRuleIds: ruleIds.filter((id) => id === 'sch_version_log' || id === 'pcb_silk_no_overlap'),
          expectedChange: `将板级版本丝印更新为 ${content}。`
        }
      };
    }
  }
  const frameBox = pcbTextFrame({
    X: 0,
    Y: 0,
    Text: content,
    FontSize: commonParams.fontSize,
    AlignMode: commonParams.alignMode
  }, 'Text', 0);
  const size = {
    width: frameBox.maxX - frameBox.minX,
    height: frameBox.maxY - frameBox.minY
  };
  const safetyPadding = 12;
  const obstacles = extraObstacles || silkObstacles(pcb);
  const safeObstacles = obstacles.map((item) => Object.assign({}, item, {
    box: expandBox(item.box, safetyPadding)
  }));
  const free = findFreeBox(bounds, size, safeObstacles, 40, 20);
  if (!free) {
    return {
      skipped: {
        target: 'pcb.create_string',
        reason: '板框内未找到满足焊盘、走线、过孔与文本避让要求的空白区域，未写入。',
        evidence: { textLength: content.length, obstacleCount: obstacles.length }
      }
    };
  }
  return {
    action: {
      id: 'ACT-002',
      type: 'pcb.create_string',
      target: { layer: 3 },
      params: Object.assign({}, commonParams, {
        x: common.round(free.minX, 2),
        y: common.round(free.minY, 2)
      }),
      placement: {
        freeBox: free,
        actualFrame: pcbTextFrame({
          X: common.round(free.minX, 2),
          Y: common.round(free.minY, 2),
          Text: content,
          FontSize: commonParams.fontSize,
          LineWidth: commonParams.lineWidth,
          AlignMode: commonParams.alignMode,
          Rotation: commonParams.rotation,
          Mirror: commonParams.mirror,
          Expansion: commonParams.expansion
        }, 'Text', 0),
        safetyPadding,
        obstacleCount: obstacles.length,
        strategy: '按板框内坐标扫描，避让边界、焊盘、开窗过孔、可见文本、3/4 层可枚举丝印几何、顶层封装内建丝印与此前已移动位号；普通盖油走线与盖油过孔不作为丝印障碍'
      },
      reason: `基线实时审计为 ${counts.error || 0} 错误、${counts.warning || 0} 警告、${counts.blocked || 0} 阻塞；新增板级版本丝印以保留本次复核证据。`,
      sourceRuleIds: ruleIds.filter((id) => id === 'sch_version_log' || id === 'pcb_silk_no_overlap'),
      expectedChange: `在顶层丝印层写入板级版本标识 ${content}。`
    }
  };
}

// 自主化（2026-12-29 重构）：从 audit 的 silkCollisionMetrics.modelActionCandidates 生成受控动作。
// 单位口径：PCB 快照坐标/BBox 均为 mil（板框 2200x1300mil；线宽阈值 10/8mil；C0805 丝印长约 61mil）。
// 旧实现把 MAX_SILK_OFFSET_MM=2.0 直接当坐标单位钳制，实际最多移动 2mil（≈0.05mm），不可能解开
// 10~200mil 的丝印相交；且同一器件的数十条候选重复生成 move_component，触发多次整板重布线。
// 新链路：
//  1) 候选按“移动器件”分组（连接器等大尺寸对方优先作为不动方，改移相邻小器件）；
//  2) computeComponentEscape 为每组求单一最小逃逸位移，仅当该位移在上限内解开该组全部碰撞才出动作；
//  3) 每个器件最多 1 个 pcb.move_component；apply 侧执行 clearRouting→move→autoRouting→DRC→失败回滚，
//     且 move_component 失败隔离不阻断后续动作；
//  4) 无安全逃逸的组输出结构化残余（最佳向量/未解数/候选证据），由调用的大模型决策
//     pcb.swap_footprint、人工布局或显式授权更大偏移后重跑——全程无需人工逐项审批。
const SILK_RESIDUAL_ACTION_LIMIT = 40;
const MAX_SILK_OFFSET_MM = 2.0;
const PCB_MIL_PER_MM = 39.37007874015748;
const MAX_SILK_OFFSET_UNITS = MAX_SILK_OFFSET_MM * PCB_MIL_PER_MM; // ≈78.74mil
const SILK_PUSH_CLEARANCE_UNITS = 2; // 分离后附加间隙（mil）

function componentById(pcb, componentId) {
  const comps = Array.isArray(pcb && pcb.components) ? pcb.components : [];
  return comps.find((c) => common.text(c && c.PrimitiveId) === common.text(componentId)) || null;
}

// 连接器/接插件/USB 等大尺寸或结构件作为碰撞对方时优先不动，改移其相邻的小器件。
function isConnectorFootprint(component) {
  const footprint = component && component.Footprint && common.text(component.Footprint.name) || '';
  return /CONN|PH-?\d|HDR|HEADER|TERMINAL|USB|TYPE-?C|JACK|SOCKET|DB-|DIP-?41/i.test(footprint);
}

// 焊盘全局 ID = 组件 PrimitiveId + 组件 Pads[].primitiveId（本地 eN 后缀）。
function buildPadOwnerMap(pcb) {
  const map = new Map();
  for (const comp of Array.isArray(pcb && pcb.components) ? pcb.components : []) {
    const compId = common.text(comp && comp.PrimitiveId);
    if (!compId || !Array.isArray(comp.Pads)) continue;
    for (const pad of comp.Pads) {
      const localId = common.text(pad && (pad.primitiveId || pad.PrimitiveId || pad.id));
      if (localId) map.set(compId + localId, comp);
    }
  }
  return map;
}

function resolveCandidateOtherComponent(candidate, pcb, padOwner) {
  if (!candidate) return null;
  if (candidate.targetComponent && candidate.targetComponent.componentId) {
    return componentById(pcb, candidate.targetComponent.componentId);
  }
  const targetId = common.text(candidate.targetId);
  if (!targetId) return null;
  if (targetId.indexOf(':') >= 0) {
    return componentById(pcb, targetId.split(':')[0]);
  }
  if (candidate.targetType === 'pad') {
    if (padOwner.has(targetId)) return padOwner.get(targetId);
    return componentById(pcb, targetId.replace(/e\d+$/i, ''));
  }
  return componentById(pcb, targetId);
}

// 为一个移动器件的全部碰撞对计算统一逃逸位移。
// pairs: [{sourceBBox, targetBBox}]，source 为移动方的丝印/焊盘盒（同一平移向量作用于整个器件）。
// 依次评估 ±x/±y 四个方向：某方向需要的位移 = 该方向上最远的“整体越过对方”距离；
// 仅统计垂直轴确有重叠、且需求不超过 MAX_SILK_OFFSET_UNITS 的碰撞对。
// 优选：全部解开 > 解开对数更多 > 位移更小；板边界外的方向直接淘汰。
function computeComponentEscape(component, pairs, bounds) {
  const cx = finiteNumber(component && component.X);
  const cy = finiteNumber(component && component.Y);
  if (cx === null || cy === null || !Array.isArray(pairs) || !pairs.length) return null;
  let best = null;
  const consider = (axis, sign) => {
    let need = 0;
    let resolvable = 0;
    let unresolved = 0;
    for (const pair of pairs) {
      const source = pair && pair.sourceBBox;
      const target = pair && pair.targetBBox;
      if (!source || !target) { unresolved += 1; continue; }
      let req = 0;
      if (axis === 'x') {
        if (source.maxY <= target.minY || source.minY >= target.maxY) continue;
        // +x：移动方左缘越过目标右缘；-x：移动方右缘退到目标左缘之前。
        req = sign > 0
          ? target.maxX - source.minX + SILK_PUSH_CLEARANCE_UNITS
          : source.maxX - target.minX + SILK_PUSH_CLEARANCE_UNITS;
      } else {
        if (source.maxX <= target.minX || source.minX >= target.maxX) continue;
        req = sign > 0
          ? target.maxY - source.minY + SILK_PUSH_CLEARANCE_UNITS
          : source.maxY - target.minY + SILK_PUSH_CLEARANCE_UNITS;
      }
      if (req <= 0) continue;
      if (req <= MAX_SILK_OFFSET_UNITS) {
        need = Math.max(need, req);
        resolvable += 1;
      } else {
        unresolved += 1;
      }
    }
    if (resolvable === 0 || need <= 0) return;
    const dx = axis === 'x' ? common.round(sign * need, 2) : 0;
    const dy = axis === 'y' ? common.round(sign * need, 2) : 0;
    const distanceUnits = Math.hypot(dx, dy);
    if (distanceUnits > MAX_SILK_OFFSET_UNITS + 0.01) return;
    if (bounds) {
      const nextX = cx + dx;
      const nextY = cy + dy;
      if (nextX < bounds.minX || nextX > bounds.maxX || nextY < bounds.minY || nextY > bounds.maxY) return;
    }
    const candidate = {
      dx,
      dy,
      targetX: common.round(cx + dx, 2),
      targetY: common.round(cy + dy, 2),
      distanceUnits: common.round(distanceUnits, 2),
      distanceMm: common.round(distanceUnits / PCB_MIL_PER_MM, 3),
      resolvable,
      unresolved,
      totalPairs: pairs.length,
      fullyResolved: unresolved === 0
    };
    if (!best
      || (candidate.fullyResolved && !best.fullyResolved)
      || (candidate.fullyResolved === best.fullyResolved && candidate.resolvable > best.resolvable)
      || (candidate.fullyResolved === best.fullyResolved
        && candidate.resolvable === best.resolvable
        && candidate.distanceUnits < best.distanceUnits)) {
      best = candidate;
    }
  };
  consider('x', 1);
  consider('x', -1);
  consider('y', 1);
  consider('y', -1);
  return best;
}

function buildSilkResidualActions(context) {
  const { audit, pcb, bounds, ruleIds } = context;
  // 单轮计划发放的丝印移动动作数：默认 1（CLI 桥单次 invoke≈360s 预算下，每个移动都是重事务），
  // 调用方可经 run.js --silk-moves-per-run / JLC_SILK_MOVES_PER_RUN 调整（硬上限 SILK_RESIDUAL_ACTION_LIMIT）。
  const perRunRaw = Number.parseInt(context && context.maxSilkMovesPerRun, 10);
  const perRunLimit = Number.isFinite(perRunRaw)
    ? Math.min(SILK_RESIDUAL_ACTION_LIMIT, Math.max(0, perRunRaw))
    : 1;
  // 2027-01-02：丝印残余逃逸生成的 pcb.move_component 与布局计划同口径透传用户显式授权的 acuteAllowance。
  const acuteAllowance = normalizeRoutingAcuteAllowance(context && context.routingAcuteAllowance);
  const actions = [];
  const skipped = [];
  const rule = (Array.isArray(audit && audit.rules) ? audit.rules : []).find((r) => r.id === 'pcb_silk_no_overlap');
  const evidence = rule && Array.isArray(rule.evidence) ? rule.evidence[0] : null;
  const metrics = evidence && evidence.data ? evidence.data : null;
  const candidates = metrics && Array.isArray(metrics.modelActionCandidates) ? metrics.modelActionCandidates : [];
  if (!candidates.length) return { actions, skipped };

  const padOwner = buildPadOwnerMap(pcb);
  // 碰撞边去重：同一对器件的碰撞只指定一个移动方，避免双方各生成一个 move_component 相互干扰。
  const edgeMover = new Map();
  const mobilityRank = (comp) => {
    if (!comp) return 2;
    if (isConnectorFootprint(comp)) return 3;
    const padCount = Array.isArray(comp.Pads) ? comp.Pads.length : 0;
    if (padCount >= 6 || /^U|^Q|^IC/i.test(common.text(comp.Designator))) return 2;
    return 1; // R/C/L/LED 等小器件优先移动
  };
  const assignEdgeMover = (sourceComp, otherComp, sourceId, otherId) => {
    const a = common.text(sourceId);
    const b = common.text(otherId);
    if (!a || !b || a === b) return a;
    const key = [a, b].sort().join('|');
    if (edgeMover.has(key)) return edgeMover.get(key);
    let mover = a;
    if (sourceComp && otherComp) {
      const sourceConnector = isConnectorFootprint(sourceComp);
      const otherConnector = isConnectorFootprint(otherComp);
      if (sourceConnector && !otherConnector) mover = b;
      else if (!sourceConnector && otherConnector) mover = a;
      else mover = mobilityRank(sourceComp) <= mobilityRank(otherComp) ? a : b;
    }
    edgeMover.set(key, mover);
    return mover;
  };
  // moverId -> { component, pairs:[{sourceBBox,targetBBox}], kinds:Set, candidates:[] }
  const groups = new Map();
  const ensureGroup = (moverId) => {
    if (!groups.has(moverId)) {
      groups.set(moverId, {
        component: componentById(pcb, moverId),
        pairs: [],
        kinds: new Set(),
        candidates: []
      });
    }
    return groups.get(moverId);
  };

  for (const candidate of candidates) {
    let moverId = null;
    let pair = null;
    if (candidate.kind === 'silk-builtin-residual') {
      const sourceId = candidate.sourceComponent && candidate.sourceComponent.componentId;
      const sourceComp = componentById(pcb, sourceId);
      const otherComp = resolveCandidateOtherComponent(candidate, pcb, padOwner);
      const otherId = otherComp && otherComp.PrimitiveId
        || (candidate.targetType === 'pad' ? null : String(candidate.targetId || '').split(':')[0]);
      moverId = assignEdgeMover(sourceComp, otherComp, sourceId, otherId);
      // 移动方被改派为对方时，碰撞几何对同步翻转。
      if (moverId === common.text(sourceId)) {
        pair = { sourceBBox: candidate.sourceBBox, targetBBox: candidate.targetBBox };
      } else {
        pair = { sourceBBox: candidate.targetBBox, targetBBox: candidate.sourceBBox };
      }
    } else if (candidate.kind === 'pad-pad-overlap') {
      const leftId = candidate.leftComponent && candidate.leftComponent.componentId;
      const rightId = candidate.rightComponent && candidate.rightComponent.componentId;
      const leftComp = componentById(pcb, leftId);
      const rightComp = componentById(pcb, rightId);
      moverId = assignEdgeMover(leftComp, rightComp, leftId, rightId);
      pair = moverId === common.text(leftId)
        ? { sourceBBox: candidate.leftBBox, targetBBox: candidate.rightBBox }
        : { sourceBBox: candidate.rightBBox, targetBBox: candidate.leftBBox };
    } else {
      skipped.push({
        target: 'silk-residual-unknown-kind',
        reason: `未知丝印候选类型 ${candidate.kind || '(empty)'}，保留残余。`,
        evidence: candidate
      });
      continue;
    }
    const component = componentById(pcb, moverId);
    if (!component) {
      skipped.push({ target: 'pcb.move_component', reason: '候选所属器件在基线组件表中不存在，保留残余。', evidence: candidate });
      continue;
    }
    if (!Array.isArray(component.Pads) || component.Pads.length === 0) {
      skipped.push({
        target: 'silk-residual-kept-residual',
        reason: `器件 ${component.Designator}(${component.Footprint && component.Footprint.name}) 无焊盘信息，无法执行 move_component，保留为已知残余。`,
        evidence: {
          kind: candidate.kind,
          category: candidate.category,
          designator: component.Designator,
          footprint: component.Footprint && component.Footprint.name
        }
      });
      continue;
    }
    const group = ensureGroup(moverId);
    group.pairs.push(pair);
    group.kinds.add(candidate.kind + (candidate.category ? `:${candidate.category}` : ''));
    group.candidates.push(candidate);
  }

  // 先评估全部分组，再按“可解对数多、位移小”优先排序，最后按单轮上限发放，
  // 未发放的可行分组写入 deferred 残余，由调用的大模型重跑续做（每轮基于新快照重新计算）。
  const decisions = [];
  for (const [moverId, group] of groups) {
    const component = group.component || componentById(pcb, moverId);
    const designator = common.text(component && component.Designator) || moverId;
    const footprint = component && component.Footprint && component.Footprint.name || null;
    const escape = computeComponentEscape(component, group.pairs, bounds);
    decisions.push({ moverId, group, component, designator, footprint, escape });
  }
  const feasible = decisions
    .filter((d) => d.escape && d.escape.fullyResolved)
    .sort((a, b) => (
      (b.escape.resolvable - a.escape.resolvable)
      || (a.escape.distanceUnits - b.escape.distanceUnits)
    ));
  const infeasible = decisions.filter((d) => !d.escape || !d.escape.fullyResolved);

  for (const d of infeasible) {
    skipped.push({
      target: 'silk-residual-dense-layout',
      reason: `器件 ${d.designator}(${d.footprint || '未知封装'}) 的 ${d.group.pairs.length} 处丝印/焊盘碰撞，无法在 ${MAX_SILK_OFFSET_MM}mm（${Math.round(MAX_SILK_OFFSET_UNITS * 10) / 10}mil）上限内用单一安全位移全部解开`
        + `（最佳可行向量：${d.escape ? `${d.escape.distanceMm}mm/${d.escape.distanceUnits}mil，可解 ${d.escape.resolvable}/${d.group.pairs.length} 对` : '无轴向满足板边界与上限'}）；`
        + '保留为结构化残余，可由调用的大模型选择 pcb.swap_footprint、人工布局，或显式授权更大偏移后重跑。',
      evidence: {
        automatedDecision: 'dense-layout-residual',
        designator: d.designator,
        footprint: d.footprint,
        collisionPairCount: d.group.pairs.length,
        kinds: [...d.group.kinds],
        bestEscape: d.escape,
        candidates: d.group.candidates.slice(0, 12)
      }
    });
  }

  feasible.forEach((d, index) => {
    if (index >= perRunLimit || index >= SILK_RESIDUAL_ACTION_LIMIT) {
      skipped.push({
        target: 'silk-residual-deferred-next-run',
        reason: `器件 ${d.designator}(${d.footprint || '未知封装'}) 分组 ${d.group.pairs.length} 处碰撞已有可行逃逸向量（${d.escape.distanceMm}mm/${d.escape.distanceUnits}mil，可整组解除），但单轮丝印移动上限为 ${perRunLimit} 个；本轮优先处理排序更靠前的分组，剩余分组由调用的大模型在本轮完成后基于新快照重跑续做（或用 --silk-moves-per-run 提高单轮上限）。`,
        evidence: {
          automatedDecision: 'deferred-next-run',
          designator: d.designator,
          footprint: d.footprint,
          collisionPairCount: d.group.pairs.length,
          kinds: [...d.group.kinds],
          bestEscape: d.escape,
          priorityRank: index + 1,
          perRunLimit
        }
      });
      return;
    }
    const { component, designator, footprint, escape, group } = d;
    actions.push({
      type: 'pcb.move_component',
      controlled: true,
      target: {
        primitiveId: component.PrimitiveId,
        designator,
        footprint,
        sourceCandidateKinds: [...group.kinds],
        controlled: true
      },
      params: {
        primitiveId: component.PrimitiveId,
        layer: component.Layer,
        x: escape.targetX,
        y: escape.targetY,
        rotation: component.Rotation,
        baselineX: finiteNumber(component.X),
        baselineY: finiteNumber(component.Y),
        coordinateUnit: 'mil',
        maxOffsetMm: MAX_SILK_OFFSET_MM,
        maxOffsetUnits: Math.round(MAX_SILK_OFFSET_UNITS * 100) / 100,
        maxRotationDelta: 0,
        keepoutProtection: true,
        ...(acuteAllowance > 0 ? { acuteAllowance } : {}),
        controlled: true
      },
      placement: {
        unit: 'mil',
        offsetX: escape.dx,
        offsetY: escape.dy,
        offsetDistanceUnits: escape.distanceUnits,
        offsetDistanceMm: escape.distanceMm,
        resolvedPairCount: escape.resolvable,
        totalPairCount: escape.totalPairs,
        boardBounds: bounds || null,
        runScope: 'single-silk-move-per-run',
        strategy: '按器件分组合并单一最小逃逸位移；apply 事务 clearRouting→move→autoRouting→DRC→失败回滚，move_component 失败隔离不阻断后续器件'
      },
      reason: `丝印/焊盘残余自动修复：器件 ${designator}(${footprint || '未知封装'}) 分组 ${escape.totalPairs} 处碰撞可由位移 (${escape.dx},${escape.dy})mil（${escape.distanceMm}mm）全部解除，生成 1 个受控 move_component；已布线连接由 apply 事务自动清线重连，DRC 失败自动回滚。`,
      sourceRuleIds: (ruleIds || []).filter((id) => id === 'pcb_silk_no_overlap'),
      expectedChange: `将器件 ${designator} 从 (${common.round(component.X, 2)},${common.round(component.Y, 2)}) 移至 (${escape.targetX},${escape.targetY})（PCB 坐标单位 mil）。`
    });
  });
  return { actions, skipped };
}

function buildPlan(options) {
  const o = options || {};
  const snapshot = o.snapshot;
  const audit = o.audit;
  if (!snapshot || snapshot.schema !== 'jlc-eda-live/snapshot/1') {
    throw new Error('生成计划需要有效的基线实时快照');
  }
  if (!audit || !Array.isArray(audit.rules)) {
    throw new Error('生成计划需要基线实时审计结果');
  }
  const now = o.now instanceof Date ? o.now : new Date();
  const dateText = jlc.localIso(now).slice(0, 16).replace('T', ' ');
  const dateCode = jlc.stamp(now).slice(0, 8);
  const versionInfo = findPageVersion(snapshot);
  const pages = snapshot.schematic && snapshot.schematic.pages || [];
  const page = pages.find((item) => item.geometry && item.parts && item.parts.length)
    || pages.find((item) => item.geometry)
    || null;
  const pcb = snapshot.pcb || null;
  const ruleMap = auditRuleById(audit);
  const ruleIds = [...ruleMap.keys()].filter((id) => (
    id === 'sch_version_log'
    || id === 'sch_title_info'
    || id === 'sch_modular_zone'
    || id === 'pcb_silk_no_overlap'
    || id === 'pcb_designator_association'
  ));
  const actions = [];
  const skipped = [];
  const repairExistingFrames = Boolean(o.repairExistingFrames);
  const trustedFrames = Array.isArray(o.trustedFrames)
    ? o.trustedFrames
    : (o.historyRoots ? loadTrustedSchematicFrames(o.historyRoots) : []);

  const rectangleResult = buildSchematicRectangles({
    snapshot,
    audit,
    ruleIds,
    options: {
      repairExistingFrames,
      trustedFrames,
      schGridAlign: o.schGridAlign === true
    }
  });
  actions.push(...rectangleResult.actions);
  skipped.push(...rectangleResult.skipped);
  const rectangleObstacles = rectangleResult.actions
    .filter((action) => action.type === 'sch.add_rectangle')
    .filter((action) => (
      page
      && action.params.schematicName === page.schematicName
      && action.params.pageName === page.name
    ))
    .map((action) => ({
      kind: '矩形',
      id: action.target.titlePrimitiveId || null,
      label: '计划新增矩形',
      box: action.placement.actualFrame
    }));

  // 2026-12-30：技能戳文本压框自愈（迁移遗留 JLC-EDA-LIVE 摘要文本并刷新计数）。
  const stampReconcile = buildStampReconcileActions({
    snapshot,
    audit,
    page,
    now,
    extraRectangles: rectangleObstacles
  });
  actions.push(...stampReconcile.actions);
  skipped.push(...stampReconcile.skipped);

  // 2026-12-30：大模型原理图布局计划（连线保持式批量移动），仅在显式提供时生成。
  const schLayoutAction = buildSchLayoutAction({ snapshot, page, schLayoutPlan: o.schLayoutPlan });
  if (schLayoutAction) actions.push(schLayoutAction);

  const schematic = buildSchematicAction({
    snapshot,
    audit,
    page,
    versionInfo,
    dateText,
    dateCode,
    ruleIds,
    extraObstacles: rectangleObstacles
  });
  if (schematic.action) actions.push(schematic.action);
  if (schematic.skipped) skipped.push(schematic.skipped);

  const designators = buildDesignatorActions({
    snapshot,
    audit,
    pcb,
    bounds: pcb && pcb.boardBounds,
    ruleIds,
    designatorAlignMode: o.designatorAlignMode
  });
  actions.push(...designators.actions);
  skipped.push(...designators.skipped);

  const pcbResult = buildPcbAction({
    snapshot,
    audit,
    pcb,
    versionInfo,
    dateCode,
    ruleIds,
    extraObstacles: designators.obstacles
  });
  if (pcbResult.action) actions.push(pcbResult.action);
  if (pcbResult.skipped) skipped.push(pcbResult.skipped);

  // 自主化（2026-12-29）：丝印残余与焊盘重叠由模型选定动作（move_component/modify_silk）。
  const silkResidual = buildSilkResidualActions({
    snapshot,
    audit,
    pcb,
    bounds: pcb && pcb.boardBounds,
    ruleIds,
    maxSilkMovesPerRun: o.maxSilkMovesPerRun,
    routingAcuteAllowance: o.routingAcuteAllowance
  });
  actions.push(...silkResidual.actions);
  skipped.push(...silkResidual.skipped);

  // 2026-12-30：局部逃逸受限/用户显式要求时，升级 PCB 全局重布局（原生 autoLayout 或大模型布局计划）。
  const silkRule = ruleMap.get('pcb_silk_no_overlap');
  const silkMetrics = silkRule && silkRule.metrics || null;
  const relayout = buildPcbRelayoutAction({
    pcbRelayoutMode: o.pcbRelayoutMode,
    pcbLayoutPlan: o.pcbLayoutPlan,
    snapshot,
    pcb,
    silkMetrics,
    routingAcuteAllowance: o.routingAcuteAllowance,
    localMoveCount: silkResidual.actions.filter((a) => a && a.type === 'pcb.move_component').length
  });
  if (relayout.action) actions.push(relayout.action);
  skipped.push(...relayout.skipped);

  // 2027-01-01：路由感知布局建议（默认 advise 仅输出建议与 layout-manifest；on 时生成受控布局计划）。
  const layoutOptimize = buildPcbLayoutOptimize({
    pcb,
    layoutOptimizeMode: o.layoutOptimizeMode,
    existingLayoutAction: relayout.action || null,
    maxLayoutSuggestions: o.maxLayoutSuggestions,
    maxLayoutDisplacementMil: o.maxLayoutDisplacementMil,
    maxLayoutMoves: o.maxLayoutMoves,
    routingAcuteAllowance: o.routingAcuteAllowance
  });
  if (layoutOptimize.action) actions.push(layoutOptimize.action);
  skipped.push(...layoutOptimize.skipped);

  // 2027-01-01：板框适配（外缘留白收缩 + 圆角 + 既有铺铜按新轮廓重建）。
  // 默认 advise 仅输出建议；--pcb-board-fit auto 且硬条件满足时生成 pcb.modify_board_outline。
  // 同计划存在其他 PCB 几何修改动作时顺延到下一轮，避免坐标/线 ID 交叉失效。
  const boardFitGeometryTypes = new Set([
    'pcb.move_component', 'pcb.modify_silk', 'pcb.modify_attribute', 'pcb.auto_relayout',
    'pcb.apply_layout_plan', 'pcb.create_string', 'pcb.beautify_routing',
    'pcb.modify_line', 'pcb.create_line', 'pcb.create_via'
  ]);
  const boardFitBlockingTypes = [...new Set(actions
    .filter((a) => a && boardFitGeometryTypes.has(a.type))
    .map((a) => a.type))];
  const boardFit = buildBoardFitActions({
    snapshot,
    pcb,
    audit,
    boardFitMode: o.boardFitMode,
    boardFitMarginMil: o.boardFitMarginMil,
    boardCornerRadius: o.boardCornerRadius,
    deferredByOtherActions: boardFitBlockingTypes.length > 0,
    deferredActionTypes: boardFitBlockingTypes
  });
  const outlineAction = boardFit.actions.find((a) => a && a.type === 'pcb.modify_board_outline') || null;
  if (outlineAction) actions.push(outlineAction);
  skipped.push(...boardFit.skipped);

  // 2027-01-01：走线整洁度自动精简（与清线重布/板框适配动作同计划时顺延到下一轮，避免旧线 ID/边界失效）。
  const hasRerouteAction = Boolean(relayout.action || layoutOptimize.action)
    || silkResidual.actions.some((a) => a && (a.type === 'pcb.move_component' || a.type === 'pcb.modify_silk' || a.type === 'pcb.auto_relayout'));
  const routingBeautify = buildRoutingBeautifyActions({
    snapshot,
    pcb,
    routingOptimizeMode: o.routingOptimizeMode,
    maxRoutingRewrites: o.maxRoutingRewrites,
    routingClearanceMil: o.routingClearanceMil,
    suppressedByReroute: hasRerouteAction || Boolean(outlineAction),
    suppressedByBoardFit: Boolean(outlineAction) && !hasRerouteAction
  });
  actions.push(...routingBeautify.actions);
  skipped.push(...routingBeautify.skipped);

  // 2026-12-30：铺铜条件判断。默认 advise 仅输出 copperPourAdvice+建议项；
  // --pcb-copper-pour on 且全部硬条件满足时生成 pcb.add_copper_pour（每层一个）。
  const copperPour = buildCopperPourActions({
    snapshot,
    pcb,
    audit,
    copperPourMode: o.copperPourMode,
    copperPourNet: o.copperPourNet,
    copperPourLayers: o.copperPourLayers,
    copperPourInsetMil: o.copperPourInsetMil,
    forceLiveOutline: Boolean(outlineAction)
  });
  actions.push(...copperPour.actions);
  skipped.push(...copperPour.skipped);

  // 2027-01-01：散热过孔建议/受控动作（按 pcb_heat_via 候选在焊盘内生成 GND 过孔阵列）。
  const thermalVia = buildThermalViaActions({
    snapshot,
    pcb,
    audit,
    thermalViaMode: o.thermalViaMode,
    thermalViasPerPad: o.thermalViasPerPad,
    effectiveBounds: outlineAction ? outlineAction.params.newBounds : null
  });
  actions.push(...thermalVia.actions);
  skipped.push(...thermalVia.skipped);

  actions.forEach((action, index) => {
    action.id = `ACT-${String(index + 1).padStart(3, '0')}`;
  });

  const manualItems = (audit.rules || [])
    .filter((rule) => (
      rule.actionType === '需工程判断'
      || ['error', 'warning', 'blocked', 'unknown', 'manual'].includes(rule.status)
    ))
    .map((rule) => ({
      ruleId: rule.id,
      name: rule.name,
      actionType: rule.actionType,
      status: rule.status,
      suggestion: rule.suggestion || '',
      evidence: (rule.evidence || []).map((item) => ({
        source: item.source,
        detail: item.detail
      }))
    }));

  return {
    schema: PLAN_SCHEMA,
    meta: {
      runId: o.runId || null,
      createdAt: jlc.localIso(now),
      projectName: snapshot.meta && snapshot.meta.project && snapshot.meta.project.name || o.projectInfo && o.projectInfo.name || null,
      projectPath: snapshot.meta && snapshot.meta.project && snapshot.meta.project.index || o.projectInfo && o.projectInfo.projectIndex || null,
      projectId: (snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null) || null,
      version: versionInfo,
      trigger: o.trigger || '默认自动巡检整改',
      repairExistingFrames,
      trustedFrameCount: trustedFrames.length,
      baselineSummary: audit.summary || null,
      policy: '自动创建已识别模块标题的安全分区矩形（默认不删除/覆盖既有图形；显式 --repair-existing-frames 时仅删除可证明来源且未被修改的旧技能框），按实时几何移动碰撞位号并把远离所属器件的位号就近归位（仅平移位号文本，最多 32 个；--designator-align auto|advise|off），并写入版本记录与板级丝印；--pcb-board-fit auto 时在保留布局前提下收缩外缘留白、将板框改为安全圆角并按新轮廓重建既有铺铜；--pcb-thermal-via auto 时按 pcb_heat_via 候选在散热焊盘内添加 GND 过孔阵列；拓扑、地分割、防反接、高速重布和散热数量/工艺等高风险项仍保留工程判断。'
    },
    moduleLayout: rectangleResult.moduleLayout || [],
    copperPourAdvice: copperPour.advice,
    boardFitAdvice: boardFit.advice || null,
    thermalViaAdvice: thermalVia.advice || null,
    designatorAlign: designators.designatorAlign || null,
    routingBeautify: routingBeautify.routingBeautify || null,
    pcbLayoutAdvice: layoutOptimize.layoutAdvice || null,
    actions,
    skipped,
    manualItems,
    summary: {
      actionCount: actions.length,
      skippedCount: skipped.length,
      manualItemCount: manualItems.length,
      moduleLayoutCount: (rectangleResult.moduleLayout || []).length,
      actionTypes: actions.reduce((out, action) => {
        out[action.type] = (out[action.type] || 0) + 1;
        return out;
      }, {})
    }
  };
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function isStrictFinite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function requireStrictNumber(errors, label, value, options) {
  const o = options || {};
  if (!isStrictFinite(value)) {
    errors.push(`${label} 必须为有限 number`);
    return false;
  }
  if (o.positive && value <= 0) {
    errors.push(`${label} 必须大于 0`);
    return false;
  }
  if (o.nonNegative && value < 0) {
    errors.push(`${label} 必须大于或等于 0`);
    return false;
  }
  if (o.integer && !Number.isInteger(value)) {
    errors.push(`${label} 必须为整数`);
    return false;
  }
  return true;
}

function requireBooleanIfPresent(errors, label, object, key) {
  if (hasOwn(object, key) && typeof object[key] !== 'boolean') {
    errors.push(`${label}.${key} 必须为 boolean`);
  }
}

function requireStringIfPresent(errors, label, object, key, allowEmpty) {
  if (!hasOwn(object, key)) return;
  if (typeof object[key] !== 'string' || (!allowEmpty && !common.text(object[key]))) {
    errors.push(`${label}.${key} 必须为${allowEmpty ? '' : '非空'} string`);
  }
}

function validateAllowedFields(errors, prefix, actionType, params) {
  const allowed = ALLOWED_PARAM_FIELDS[actionType];
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) errors.push(`${prefix}.params 包含未知字段: ${key}`);
  }
}

function pageByNames(snapshot, schematicName, pageName) {
  const pages = snapshot && snapshot.schematic && snapshot.schematic.pages || [];
  return pages.find((page) => (
    common.text(page.schematicName) === common.text(schematicName)
    && common.text(page.name) === common.text(pageName)
  )) || null;
}

function findPrimitive(items, primitiveId) {
  return (items || []).find((item) => (
    common.text(item && item.PrimitiveId) === common.text(primitiveId)
  )) || null;
}

function findComponentAttribute(page, primitiveId, key) {
  return ((page && page.attributes) || []).find((item) => (
    common.text(item && item.ParentPrimitiveId) === common.text(primitiveId)
    && common.text(item && item.Key) === common.text(key)
  )) || null;
}

function validateSolderMaskExpansion(errors, label, value) {
  if (value === undefined || value === null) return;
  if (!isPlainObject(value)) {
    errors.push(`${label} 必须为 null 或对象`);
    return;
  }
  const allowed = new Set(['topSolderMask', 'bottomSolderMask', 'topPasteMask', 'bottomPasteMask']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`${label} 包含未知字段: ${key}`);
    if (!isStrictFinite(value[key])) errors.push(`${label}.${key} 必须为有限 number`);
  }
}

function validatePcbStringFields(errors, prefix, source, required) {
  const numberFields = required
    ? ['layer', 'x', 'y', 'fontSize', 'lineWidth', 'alignMode', 'rotation', 'expansion']
    : ['layer', 'x', 'y', 'fontSize', 'lineWidth', 'alignMode', 'rotation', 'expansion'];
  for (const key of numberFields) {
    if (!required && !hasOwn(source, key)) continue;
    requireStrictNumber(errors, `${prefix}.params.${key}`, source[key], {
      positive: key === 'fontSize' || key === 'lineWidth',
      nonNegative: key === 'expansion',
      integer: key === 'layer' || key === 'alignMode'
    });
  }
  const stringFields = required ? ['text', 'fontFamily'] : ['text', 'fontFamily'];
  for (const key of stringFields) {
    if (!required && !hasOwn(source, key)) continue;
    if (typeof source[key] !== 'string' || !common.text(source[key])) {
      errors.push(`${prefix}.params.${key} 必须为非空 string`);
    }
  }
  for (const key of ['reverse', 'mirror', 'primitiveLock']) {
    if (!required && !hasOwn(source, key)) continue;
    if (typeof source[key] !== 'boolean') {
      errors.push(`${prefix}.params.${key} 必须为 boolean`);
    }
  }
  if (hasOwn(source, 'layer') && isStrictFinite(source.layer) && !PCB_IMAGE_LAYERS.has(source.layer)) {
    errors.push(`${prefix}.params.layer 不是允许的文本层: ${source.layer}`);
  }
  if (hasOwn(source, 'alignMode') && isStrictFinite(source.alignMode) && !PCB_ALIGN_MODES.has(source.alignMode)) {
    errors.push(`${prefix}.params.alignMode 不在 1..9: ${source.alignMode}`);
  }
}

// 走线精简动作的拓扑校验：旧段集合与新折线都必须是一条无分支的简单链（2 个开放端点），
// 且新折线两开放端点必须与旧链两开放端点/声明锚点一一重合，确保删旧建新不会断网或引入悬空。
function routingTopology(segments) {
  const tol = 0.05;
  const nodes = [];
  const nodeFor = (x, y) => {
    for (const node of nodes) {
      if (Math.hypot(node.x - x, node.y - y) <= tol) return node;
    }
    const node = { x, y, degree: 0, edges: [] };
    nodes.push(node);
    return node;
  };
  const pairs = (segments || []).map((seg, index) => {
    const a = nodeFor(seg.x1, seg.y1);
    const b = nodeFor(seg.x2, seg.y2);
    a.degree += 1;
    b.degree += 1;
    a.edges.push(index);
    b.edges.push(index);
    return { a, b };
  });
  const seenEdges = new Set();
  if (pairs.length) {
    const stack = [0];
    while (stack.length) {
      const index = stack.pop();
      if (seenEdges.has(index)) continue;
      seenEdges.add(index);
      for (const node of [pairs[index].a, pairs[index].b]) {
        for (const edge of node.edges) {
          if (!seenEdges.has(edge)) stack.push(edge);
        }
      }
    }
  }
  const connected = pairs.length > 0 && seenEdges.size === pairs.length;
  const open = nodes.filter((node) => node.degree === 1);
  const branch = nodes.filter((node) => node.degree > 2);
  let points = null;
  let metrics = null;
  if (connected && open.length === 2 && branch.length === 0) {
    const ordered = [{ x: open[0].x, y: open[0].y }];
    let current = open[0];
    let currentEdge = current.edges[0];
    const used = new Set();
    while (currentEdge !== undefined) {
      used.add(currentEdge);
      const pair = pairs[currentEdge];
      const next = pair.a === current ? pair.b : pair.a;
      ordered.push({ x: next.x, y: next.y });
      current = next;
      currentEdge = next.edges.find((edge) => !used.has(edge));
    }
    points = ordered;
    metrics = routingOpt.polylineMetrics(ordered);
  }
  return { nodes, open, branch, connected, points, metrics };
}

function validatePlan(plan, snapshot) {
  const errors = [];
  if (!plan || plan.schema !== PLAN_SCHEMA) {
    errors.push(`计划 schema 必须为 ${PLAN_SCHEMA}`);
    return errors;
  }
  if (!snapshot || snapshot.schema !== 'jlc-eda-live/snapshot/1') {
    errors.push('缺少有效的基线实时快照');
    return errors;
  }
  if (!Array.isArray(plan.actions)) {
    errors.push('计划 actions 必须为数组');
    return errors;
  }
  const snapshotProjectId = common.text(
    snapshot.meta && snapshot.meta.project ? snapshot.meta.project.projectId : null
  );
  const planProjectId = common.text(plan.meta && plan.meta.projectId);
  if (!snapshotProjectId) {
    errors.push('基线快照缺少 projectId，禁止执行实时修改');
  } else if (!planProjectId || planProjectId !== snapshotProjectId) {
    errors.push('计划中的 projectId 必须等于基线实时 projectId');
  }

  const bounds = snapshot.pcb && snapshot.pcb.boardBounds || null;
  const seenIds = new Set();
  const seenAttributeTargets = new Set();
  const routingRemovedLineIds = new Set();
  const virtualRectangles = new Map();
  const removedRectangles = new Map();
  const virtualDesignators = new Map();
  const virtualStrings = new Map();
  const pcbAttributeRows = Array.isArray(snapshot.pcb && snapshot.pcb.attributes)
    && snapshot.pcb.attributes.length
    ? snapshot.pcb.attributes
    : snapshot.pcb && snapshot.pcb.designators || [];
  for (const item of pcbAttributeRows) {
    const id = common.text(item && item.PrimitiveId);
    if (id) virtualDesignators.set(id, Object.assign({}, item));
  }
  for (const item of snapshot.pcb && snapshot.pcb.strings || []) {
    const id = common.text(item && item.PrimitiveId);
    if (id) virtualStrings.set(id, Object.assign({}, item));
  }
  const pageKey = (page) => [
    common.text(page && page.schematicName),
    common.text(page && page.name)
  ].join('\u0000');
  const virtualPcbSnapshot = () => Object.assign({}, snapshot.pcb, {
    attributes: Array.from(virtualDesignators.values()),
    designators: Array.from(virtualDesignators.values())
      .filter((item) => item && item.Key === 'Designator'),
    strings: Array.from(virtualStrings.values())
  });
  // 2026-12-30：预扫描戳文本自愈动作，供 sch.add_rectangle 判定“同一计划内戳已迁离框边”。
  const stampMoves = new Map();
  for (const preAction of plan.actions || []) {
    if (!preAction || preAction.type !== 'sch.modify_string') continue;
    const pp = preAction.params || {};
    if (!common.text(pp.primitiveId)) continue;
    const prePage = pageByNames(snapshot, pp.schematicName, pp.pageName);
    const stampItem = prePage && (prePage.texts || []).find((t) => common.text(t.PrimitiveId) === common.text(pp.primitiveId));
    if (!stampItem) continue;
    stampMoves.set(common.text(pp.primitiveId), {
      x: pp.x, y: pp.y, content: common.text(pp.content) || common.text(stampItem.Content)
    });
  }
  for (let index = 0; index < plan.actions.length; index += 1) {
    const action = plan.actions[index] || {};
    const prefix = `动作[${index}]`;
    if (!common.text(action.id)) errors.push(`${prefix} 缺少 id`);
    if (seenIds.has(action.id)) errors.push(`${prefix} id 重复: ${action.id}`);
    seenIds.add(action.id);
    if (action.type === 'sch.remove_rectangle') {
      if (!plan.meta || plan.meta.repairExistingFrames !== true || action.controlled !== true) {
        errors.push(`${prefix} 受控删除动作仅允许在 repairExistingFrames 模式下且 controlled=true 时使用`);
        continue;
      }
    } else if (!ALLOWED_ACTIONS.has(action.type)) {
      errors.push(`${prefix} 类型不在白名单: ${action.type || '空'}`);
      continue;
    } else if (action.type === 'pcb.swap_footprint') {
      // 2026-12-29 复核：嘉立创 EDA CLI 无换封装 API，apply-plan.js 无执行分支，白名单仅占位。
      errors.push(`${prefix} pcb.swap_footprint 为白名单占位动作：CLI 无换封装 API 且 apply-plan.js 无执行分支，禁止生成实际动作；需更换封装时由人工在 EDA 客户端操作`);
      continue;
    }
    if (!Array.isArray(action.sourceRuleIds)
      || !action.sourceRuleIds.length
      || action.sourceRuleIds.some((id) => !common.text(id))) {
      errors.push(`${prefix} sourceRuleIds 必须为非空字符串数组`);
    }
    if (!common.text(action.reason) || !common.text(action.expectedChange)) {
      errors.push(`${prefix} 缺少 reason 或 expectedChange`);
    }
    const params = action.params;
    if (!isPlainObject(params)) {
      errors.push(`${prefix} params 必须为普通对象`);
      continue;
    }
    validateAllowedFields(errors, prefix, action.type, params);

    if (action.type === 'sch.add_rectangle') {
      if (typeof params.projectId !== 'string' || !common.text(params.projectId)) {
        errors.push(`${prefix}.params.projectId 必须为非空 string`);
      } else if (common.text(params.projectId) !== snapshotProjectId) {
        errors.push(`${prefix} projectId 必须等于基线实时 projectId`);
      }
      for (const key of ['schematicName', 'pageName']) {
        if (typeof params[key] !== 'string' || !common.text(params[key])) {
          errors.push(`${prefix}.params.${key} 必须为非空 string`);
        }
      }
      const xyOk = ['x', 'y'].map((key) => (
        requireStrictNumber(errors, `${prefix}.params.${key}`, params[key])
      )).every(Boolean);
      const sizeOk = ['width', 'height'].map((key) => (
        requireStrictNumber(errors, `${prefix}.params.${key}`, params[key], { positive: true })
      )).every(Boolean);
      const rotationOk = requireStrictNumber(
        errors,
        `${prefix}.params.rotation`,
        params.rotation,
        { integer: true }
      );
      if (rotationOk && !RECTANGLE_ROTATIONS.has(params.rotation)) {
        errors.push(`${prefix}.params.rotation 必须为 0`);
      }
      const numbersOk = xyOk && sizeOk && rotationOk;
      const page = pageByNames(snapshot, params.schematicName, params.pageName);
      if (!page) errors.push(`${prefix} 目标原理图页面不存在`);
      if (!page || !page.geometry) {
        errors.push(`${prefix} 目标页面缺少有效几何边界`);
      } else if (numbersOk) {
        const frame = rectanglePropsToFrame(params);
        if (!frame || !common.rectInside(frame, page.geometry)) {
          errors.push(`${prefix} 矩形几何超出页面边界`);
        } else {
          const targetTitleId = common.text(
            action.target && action.target.titlePrimitiveId
          );
          const formalTitles = (page.texts || [])
            .map((item) => ({
              item,
              id: common.text(item && item.PrimitiveId),
              primitiveId: common.text(item && item.PrimitiveId),
              content: common.text(item && item.Content),
              box: schematicObservedTextFrame(item, 'Content', 14, 0)
            }))
            .filter((entry) => entry.content.startsWith('◆') && entry.box);
          const targetTitle = targetTitleId
            ? formalTitles.find((entry) => entry.id === targetTitleId) || null
            : null;
          const nonTitleTexts = (page.texts || [])
            .map((item) => ({
              id: common.text(item && item.PrimitiveId),
              content: common.text(item && item.Content),
              box: schematicObservedTextFrame(item, 'Content', 14, 4)
            }))
            .filter((entry) => entry.box
              && !entry.content.startsWith('◆')
              && !isSkillAnnotationText(entry.content)
              && !formalTitles.some((title) => title.id === entry.id));
          const pageModules = buildSchematicModules(page, formalTitles, nonTitleTexts).modules;
          const targetModule = pageModules.find((module) => module.id === targetTitleId) || null;
          const removedIds = removedRectangles.get(pageKey(page)) || new Set();
          const existingPageRectangles = (page.rectangles || []).map((item) => ({
            item,
            box: rectangleFrame(item)
          })).filter((entry) => entry.box && !removedIds.has(common.text(entry.item && entry.item.PrimitiveId)));
          const virtualList = virtualRectangles.get(pageKey(page)) || [];
          const protectedTitleCollision = formalTitles.find((entry) => (
            entry.id !== targetTitleId && schematicRectsOverlap(frame, entry.box)
          ));
          const moduleContentMissing = targetModule && targetModule.contentBox
            && !common.rectInside(targetModule.contentBox, frame);
          const otherModuleCollision = pageModules.find((module) => (
            module.id !== targetTitleId
            && module.contentBox
            && schematicRectsOverlap(frame, module.contentBox)
          ));
          const fixedRectCollision = existingPageRectangles.find((entry) => (
            schematicRectsOverlap(frame, entry.box)
          )) || virtualList.find((entry) => schematicRectsOverlap(frame, entry.box));
          const validPolygons = (page.polygons || [])
            .filter((item) => common.validClosedPolygon(item))
            .map((item) => common.polygonRecord(item))
            .filter((record) => record && record.BBox);
          const polygonCollision = validPolygons.find((polygon) => (
            common.rectPolygonIntersects(frame, polygon, 0)
          ));
          const noteCollision = nonTitleTexts.find((text) => (
            schematicRectsOverlap(frame, text.box) && !common.rectInside(text.box, frame)
          ));
          // 技能戳文本（2026-12-30 黑字压框修复）：同计划存在 sch.modify_string 迁移时按迁移后框判定；
          // 否则框边穿越戳文本（戳未完整落在框内）即拒绝，强制规划器先生成戳自愈动作。
          const stampEdgeCollision = (page.texts || [])
            .filter((item) => isSkillAnnotationText(item && item.Content))
            .map((item) => {
              const id = common.text(item.PrimitiveId);
              const moved = stampMoves.get(id);
              const box = moved
                ? stampTargetFrame(item, moved.content, moved.x, moved.y)
                : stampMeasuredBox(item);
              return { id, box };
            })
            .find((entry) => entry.box
              && schematicRectsOverlap(frame, entry.box)
              && !common.rectInside(entry.box, {
                minX: frame.minX + 0.5, minY: frame.minY + 0.5,
                maxX: frame.maxX - 0.5, maxY: frame.maxY - 0.5
              }));
          const titleBlockInfo = schematicTitleBlockInfo(page);
          const titleBlockConflict = titleBlockBlocks(titleBlockInfo.status)
            ? { kind: '标题栏', id: 'title-block', label: titleBlockInfo.status === 'blocked' ? '标题栏几何已阻塞，需人工确认' : '标题栏几何不可用，需人工确认' }
            : (titleBlockInfo.status === 'ready' && titleBlockInfo.obstacle
              && schematicRectsOverlap(frame, titleBlockInfo.obstacle.box)
              ? titleBlockInfo.obstacle : null);
          if (!targetTitleId) {
            errors.push(`${prefix} 缺少目标模块标题 titlePrimitiveId，新增矩形必须覆盖目标标题`);
          } else if (!targetTitle) {
            errors.push(`${prefix} 指定的模块标题在目标页面中不存在`);
          } else if (!common.rectInside(targetTitle.box, frame)) {
            errors.push(`${prefix} 矩形未完整覆盖指定模块标题`);
          } else if (moduleContentMissing) {
            errors.push(`${prefix} 矩形未完整包围所属模块的器件、引脚、导线、可见属性与网络标签内容`);
          } else if (protectedTitleCollision) {
            errors.push(
              `${prefix} 矩形与另一模块标题 `
              + `${protectedTitleCollision.id || protectedTitleCollision.content} 相交`
            );
          } else if (otherModuleCollision) {
            errors.push(`${prefix} 矩形侵入其他模块内容区域 ${otherModuleCollision.id || ''}`);
          } else if (titleBlockConflict) {
            errors.push(`${prefix} 矩形与标题栏固定障碍冲突: ${titleBlockConflict.label || titleBlockConflict.id}`);
          } else if (fixedRectCollision) {
            errors.push(`${prefix} 矩形与既有/既有计划矩形 ${fixedRectCollision.id || ''} 重叠`);
          } else if (polygonCollision) {
            errors.push(`${prefix} 矩形与有效闭合多边形 ${polygonCollision.PrimitiveId || ''} 相交`);
          } else if (noteCollision) {
            errors.push(`${prefix} 矩形边界穿过其他文本 ${noteCollision.id || ''}`);
          } else if (stampEdgeCollision) {
            errors.push(`${prefix} 矩形边线穿过技能戳文本 ${stampEdgeCollision.id || ''}；需同计划包含 sch.modify_string 将戳迁移到无冲突槽位`);
          } else {
            const key = pageKey(page);
            const current = virtualRectangles.get(key) || [];
            current.push({
              id: action.id || `virtual-${index + 1}`,
              box: frame
            });
            virtualRectangles.set(key, current);
          }
        }
      }
    } else if (action.type === 'sch.remove_rectangle') {
      if (common.text(params.projectId) !== snapshotProjectId) {
        errors.push(`${prefix}.params.projectId 必须等于基线实时 projectId`);
      }
      for (const key of ['schematicName', 'pageName', 'primitiveId']) {
        if (typeof params[key] !== 'string' || !common.text(params[key])) {
          errors.push(`${prefix}.params.${key} 必须为非空 string`);
        }
      }
      const xyOk = ['x', 'y'].map((key) => (
        requireStrictNumber(errors, `${prefix}.params.${key}`, params[key])
      )).every(Boolean);
      const sizeOk = ['width', 'height'].map((key) => (
        requireStrictNumber(errors, `${prefix}.params.${key}`, params[key], { positive: true })
      )).every(Boolean);
      const rotationOk = requireStrictNumber(
        errors,
        `${prefix}.params.rotation`,
        params.rotation,
        { integer: true }
      );
      if (rotationOk && params.rotation !== 0) errors.push(`${prefix}.params.rotation 必须为 0`);
      const page = pageByNames(snapshot, params.schematicName, params.pageName);
      if (!page) {
        errors.push(`${prefix} 目标原理图页面不存在`);
      } else if (!(xyOk && sizeOk && rotationOk)) {
        // 参数错误已记录。
      } else {
        const frame = rectanglePropsToFrame(params);
        const baselineRectangle = findPrimitive(page.rectangles || [], params.primitiveId);
        const baselineBox = baselineRectangle ? rectangleFrame(baselineRectangle) : null;
        const provenance = action.provenance || {};
        const recordedBox = common.normalizeBox(provenance.recordedBox);
        if (!frame) {
          errors.push(`${prefix} 删除矩形参数无法形成有效几何边界`);
        } else if (!baselineRectangle || !baselineBox) {
          errors.push(`${prefix} 目标旧技能矩形在基线中不存在: ${params.primitiveId}`);
        } else if (!rectInsideTolerance(frame, baselineBox, 0.01)
          || !rectInsideTolerance(baselineBox, frame, 0.01)) {
          errors.push(`${prefix} 删除矩形几何与基线矩形不一致: ${params.primitiveId}`);
        } else if (!common.text(provenance.sourceFile)) {
          errors.push(`${prefix} 受控删除缺少可信历史来源 provenance.sourceFile`);
        } else if (!recordedBox || !(() => {
          // 历史记录可能是 TopLeft/Width/Height 核心框，基线 BBox 含线宽外扩；两者任一吻合即可。
          const item = baselineRectangle;
          const cx = finiteNumber(item.TopLeftX);
          const cy = finiteNumber(item.TopLeftY);
          const cw = finiteNumber(item.Width);
          const ch = finiteNumber(item.Height);
          const core = (cx !== null && cy !== null && cw !== null && ch !== null && cw > 0 && ch > 0)
            ? common.normalizeBox({ minX: cx, minY: cy, maxX: cx + cw, maxY: cy + ch })
            : null;
          return [baselineBox, core].filter(Boolean).some((box) => (
            rectInsideTolerance(recordedBox, box, 0.01) && rectInsideTolerance(box, recordedBox, 0.01)
          ));
        })()) {
          errors.push(`${prefix} 受控删除历史几何与当前基线矩形不一致: ${params.primitiveId}`);
        } else if (provenance.style && !styleMatchesExpected(baselineRectangle, provenance.style)) {
          errors.push(`${prefix} 受控删除样式与历史记录不一致，可能已被用户修改: ${params.primitiveId}`);
        } else {
          const key = pageKey(page);
          const removed = removedRectangles.get(key) || new Set();
          if (removed.has(params.primitiveId)) {
            errors.push(`${prefix} 重复删除同一矩形: ${params.primitiveId}`);
          } else {
            removed.add(params.primitiveId);
            removedRectangles.set(key, removed);
          }
        }
      }
    } else if (action.type === 'sch.add_text') {
      if (common.text(params.projectId) !== snapshotProjectId) {
        errors.push(`${prefix} projectId 必须等于基线实时 projectId`);
      }
      for (const key of ['schematicName', 'pageName', 'text']) {
        if (typeof params[key] !== 'string' || !common.text(params[key])) {
          errors.push(`${prefix}.params.${key} 必须为非空 string`);
        }
      }
      const numbersOk = ['x', 'y', 'rotation']
        .map((key) => requireStrictNumber(errors, `${prefix}.params.${key}`, params[key]))
        .every(Boolean);
      const page = pageByNames(snapshot, params.schematicName, params.pageName);
      if (!page) errors.push(`${prefix} 目标原理图页面不存在`);
      if (!page || !page.geometry) {
        errors.push(`${prefix} 目标页面缺少有效几何边界`);
      } else if (numbersOk && common.text(params.text)) {
        const frame = schematicTextFrame(params.x, params.y, params.text, 18, 0);
        if (!frame || !common.rectInside(frame, page.geometry)) {
          errors.push(`${prefix} 原理图文本超出页面边界`);
        } else if (frame) {
          const obstacles = schematicObstacles(page).concat(
            (virtualRectangles.get(pageKey(page)) || []).map((entry) => ({
              kind: '矩形',
              id: entry.id,
              label: '计划新增矩形',
              box: entry.box
            }))
          );
          const collision = obstacles.find((obstacle) => (
            obstacleHit(obstacle, frame, 0)
          ));
          if (collision) {
            errors.push(`${prefix} 原理图文本与${collision.kind} ${collision.id || ''} 冲突`);
          }
        }
      }
    } else if (action.type === 'sch.update_component_attribute') {
      if (common.text(params.projectId) !== snapshotProjectId) {
        errors.push(`${prefix} projectId 必须等于基线实时 projectId`);
      }
      for (const key of ['schematicName', 'pageName', 'primitiveId', 'key']) {
        if (typeof params[key] !== 'string' || !common.text(params[key])) {
          errors.push(`${prefix}.params.${key} 必须为非空 string`);
        }
      }
      const effects = ['value', 'valueVisible', 'keyVisible', 'x', 'y', 'rotation']
        .filter((key) => hasOwn(params, key));
      if (!effects.length) {
        errors.push(`${prefix} 除 primitiveId/key 外至少需要一个实际修改字段`);
      }
      if (hasOwn(params, 'value') && typeof params.value !== 'string') {
        errors.push(`${prefix}.params.value 必须为 string`);
      }
      for (const key of ['valueVisible', 'keyVisible']) {
        requireBooleanIfPresent(errors, `${prefix}.params`, params, key);
      }
      for (const key of ['x', 'y', 'rotation']) {
        if (hasOwn(params, key)) requireStrictNumber(errors, `${prefix}.params.${key}`, params[key]);
      }
      const page = pageByNames(snapshot, params.schematicName, params.pageName);
      const component = page && findPrimitive(page.parts, params.primitiveId);
      const attribute = page && findComponentAttribute(page, params.primitiveId, params.key);
      if (!page) errors.push(`${prefix} 目标原理图页面不存在`);
      if (!component) errors.push(`${prefix} 目标器件 ID 不存在于基线页面`);
      if (component && !attribute) {
        errors.push(`${prefix} 目标器件实时属性不存在，禁止按猜测属性键修改`);
      }
      const geometryChanged = effects.some((key) => (
        ['x', 'y', 'rotation', 'valueVisible', 'keyVisible'].includes(key)
      ));
      if (page && page.geometry && attribute && geometryChanged) {
        const finalX = hasOwn(params, 'x') ? finiteNumber(params.x) : finiteNumber(attribute.X);
        const finalY = hasOwn(params, 'y') ? finiteNumber(params.y) : finiteNumber(attribute.Y);
        const finalKeyVisible = hasOwn(params, 'keyVisible')
          ? params.keyVisible
          : attribute.KeyVisible;
        const finalValueVisible = hasOwn(params, 'valueVisible')
          ? params.valueVisible
          : attribute.ValueVisible;
        const finalValue = hasOwn(params, 'value') ? params.value : attribute.Value;
        const finalContent = [
          finalKeyVisible ? params.key : '',
          finalValueVisible ? finalValue : ''
        ].filter(Boolean).join(':');
        const explicitPositionChange = hasOwn(params, 'x') || hasOwn(params, 'y');
        if ((explicitPositionChange || finalContent) && (finalX === null || finalY === null)) {
          errors.push(`${prefix} 修改后的属性缺少可用 X/Y 坐标，无法确认最终几何位置`);
        } else if (finalX !== null && finalY !== null) {
          if (!common.pointInside(finalX, finalY, page.geometry)) {
            errors.push(`${prefix} 属性最终坐标超出页面边界`);
          }
          if (finalContent) {
            const finalFrame = schematicTextFrame(finalX, finalY, finalContent, 15, 4);
            if (!finalFrame || !common.rectInside(finalFrame, page.geometry)) {
              errors.push(`${prefix} 属性最终文本边界超出页面边界`);
            }
          }
        }
      }
    } else if (action.type === 'pcb.modify_attribute') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      if (typeof params.primitiveId !== 'string' || !common.text(params.primitiveId)) {
        errors.push(`${prefix}.params.primitiveId 必须为非空 string`);
      }
      const primitiveId = common.text(params.primitiveId);
      if (seenAttributeTargets.has(primitiveId)) {
        errors.push(`${prefix} 属性图元 ${primitiveId} 在同一计划中被重复修改`);
      } else if (primitiveId) {
        seenAttributeTargets.add(primitiveId);
      }
      const target = primitiveId
        ? (virtualDesignators.get(primitiveId)
          || findPrimitive(pcbAttributeRows, primitiveId)
          || null)
        : null;
      if (!target) {
        errors.push(`${prefix} primitiveId 不存在于基线 PCB 属性集合`);
      }
      const effects = Object.keys(params).filter((key) => key !== 'primitiveId');
      if (!effects.length) {
        errors.push(`${prefix} 除 primitiveId 外至少需要一个实际修改字段`);
      }
      for (const key of ['layer', 'alignMode', 'rotation']) {
        if (hasOwn(params, key)) {
          requireStrictNumber(errors, `${prefix}.params.${key}`, params[key], {
            integer: true
          });
        }
      }
      for (const key of ['x', 'y', 'fontSize', 'lineWidth', 'expansion']) {
        if (hasOwn(params, key)) {
          requireStrictNumber(errors, `${prefix}.params.${key}`, params[key], {
            positive: key === 'fontSize' || key === 'lineWidth',
            nonNegative: key === 'expansion'
          });
        }
      }
      for (const key of ['key', 'value', 'fontFamily']) {
        if (hasOwn(params, key) && typeof params[key] !== 'string') {
          errors.push(`${prefix}.params.${key} 必须为 string`);
        }
      }
      for (const key of ['keyVisible', 'valueVisible', 'reverse', 'mirror', 'primitiveLock']) {
        requireBooleanIfPresent(errors, `${prefix}.params`, params, key);
      }
      if (hasOwn(params, 'alignMode')
        && isStrictFinite(params.alignMode)
        && !PCB_ALIGN_MODES.has(params.alignMode)) {
        errors.push(`${prefix}.params.alignMode 不在 1..9: ${params.alignMode}`);
      }
      if (target) {
        const isDesignatorTarget = target.Key === 'Designator';
        const autoDesignator = Boolean(
          action.target && action.target.autoDesignator === true
        );
        if (autoDesignator) {
          if (!PCB_DESIGNATOR_LAYERS.has(finiteNumber(target.Layer))) {
            errors.push(`${prefix} 目标位号原始 Layer 必须为 3 或 4`);
          }
          if (target.ValueVisible !== true) {
            errors.push(`${prefix} 目标位号当前不可见，禁止自动移动`);
          }
          if (target.PrimitiveLock === true) {
            errors.push(`${prefix} 目标位号已锁定，禁止修改`);
          }
        }
        const final = Object.assign({}, target, {
          Layer: hasOwn(params, 'layer') ? params.layer : target.Layer,
          X: hasOwn(params, 'x') ? params.x : target.X,
          Y: hasOwn(params, 'y') ? params.y : target.Y,
          Key: hasOwn(params, 'key') ? params.key : target.Key,
          Value: hasOwn(params, 'value') ? params.value : target.Value,
          KeyVisible: hasOwn(params, 'keyVisible') ? params.keyVisible : target.KeyVisible,
          ValueVisible: hasOwn(params, 'valueVisible') ? params.valueVisible : target.ValueVisible,
          FontFamily: hasOwn(params, 'fontFamily') ? params.fontFamily : target.FontFamily,
          FontSize: hasOwn(params, 'fontSize') ? params.fontSize : target.FontSize,
          LineWidth: hasOwn(params, 'lineWidth') ? params.lineWidth : target.LineWidth,
          AlignMode: hasOwn(params, 'alignMode') ? params.alignMode : target.AlignMode,
          Rotation: hasOwn(params, 'rotation') ? params.rotation : target.Rotation,
          Reverse: hasOwn(params, 'reverse') ? params.reverse : target.Reverse,
          Expansion: hasOwn(params, 'expansion') ? params.expansion : target.Expansion,
          Mirror: hasOwn(params, 'mirror') ? params.mirror : target.Mirror,
          PrimitiveLock: hasOwn(params, 'primitiveLock') ? params.primitiveLock : target.PrimitiveLock
        });
        const finalTypesOk = typeof final.Key === 'string'
          && typeof final.Value === 'string'
          && typeof final.FontFamily === 'string'
          && typeof final.KeyVisible === 'boolean'
          && typeof final.ValueVisible === 'boolean'
          && typeof final.Reverse === 'boolean'
          && typeof final.Mirror === 'boolean'
          && typeof final.PrimitiveLock === 'boolean';
        if (!finalTypesOk) {
          errors.push(`${prefix} 合并后的属性文本或布尔字段类型非法`);
        }
        if (isDesignatorTarget) {
          if (autoDesignator) {
            if (!PCB_DESIGNATOR_LAYERS.has(finiteNumber(final.Layer))) {
              errors.push(`${prefix} 合并后的位号 layer 必须为 3 或 4`);
            }
            if (final.ValueVisible !== true) {
              errors.push(`${prefix} 合并后的位号 valueVisible 必须保持 true`);
            }
            if (final.PrimitiveLock !== false) {
              errors.push(`${prefix} 合并后的位号 primitiveLock 必须保持 false`);
            }
          } else if (!isStrictFinite(final.Layer) || !Number.isInteger(final.Layer)) {
            errors.push(`${prefix} 合并后的位号 layer 必须为整数`);
          }
          if (![
            final.X, final.Y, final.Rotation, final.FontSize, final.LineWidth,
            final.AlignMode, final.Layer, final.Expansion
          ].every(isStrictFinite)) {
            errors.push(`${prefix} 合并后的位号数值字段不完整`);
          } else if (final.FontSize <= 0 || final.LineWidth <= 0) {
            errors.push(`${prefix} 合并后的位号字号与线宽必须大于 0`);
          } else if (!PCB_ALIGN_MODES.has(final.AlignMode)) {
            errors.push(`${prefix} 合并后的位号 alignMode 非法`);
          } else if (final.Expansion < 0) {
            errors.push(`${prefix} 合并后的位号 expansion 不能小于 0`);
          } else if (bounds) {
            const textVisible = final.KeyVisible === true || final.ValueVisible === true;
            const positionalOnly = effects.every((key) => key === 'x' || key === 'y');
            const originalFrame = designatorFrame(target);
            if (!textVisible) {
              virtualDesignators.set(primitiveId, Object.assign({}, final, {
                BBox: null,
                BBoxSource: 'plan-virtual-readback'
              }));
            } else {
              const frame = positionalOnly && originalFrame
                ? translateBox(
                  originalFrame,
                  final.X - finiteNumber(target.X),
                  final.Y - finiteNumber(target.Y)
                )
                : pcbTextFrame(Object.assign({}, final, {
                  BBox: null,
                  Text: designatorTextContent(final)
                }), 'Text', 0);
              if (!frame || !common.rectInside(frame, bounds)) {
                errors.push(`${prefix} 合并后的位号实际文本框超出板框`);
              } else {
                const obstacles = silkObstacles(virtualPcbSnapshot(), {
                  excludeAttributeIds: [primitiveId]
                });
                const collision = obstacles.find((obstacle) => (
                  obstacleHit(obstacle, frame, PCB_DESIGNATOR_SAFETY)
                ));
                if (collision) {
                  errors.push(`${prefix} 位号目标位置与${collision.kind} ${collision.id || ''} 的安全间距不足 ${PCB_DESIGNATOR_SAFETY}`);
                } else {
                  virtualDesignators.set(primitiveId, Object.assign({}, final, {
                    X: common.round(final.X, 3),
                    Y: common.round(final.Y, 3),
                    BBox: frame,
                    BBoxSource: 'plan-virtual-readback'
                  }));
                }
              }
            }
          }
        } else if (finalTypesOk) {
          if (!isStrictFinite(final.Layer) || !Number.isInteger(final.Layer)) {
            errors.push(`${prefix} 合并后的属性 layer 必须为整数`);
          }
          if (![
            final.X, final.Y, final.FontSize, final.LineWidth,
            final.AlignMode, final.Rotation, final.Expansion
          ].every(isStrictFinite)) {
            errors.push(`${prefix} 合并后的属性数值字段不完整`);
          } else {
            if (final.FontSize <= 0 || final.LineWidth <= 0) {
              errors.push(`${prefix} 合并后的属性字号与线宽必须大于 0`);
            }
            if (!PCB_ALIGN_MODES.has(final.AlignMode)) {
              errors.push(`${prefix} 合并后的属性 alignMode 非法`);
            }
            if (final.Expansion < 0) {
              errors.push(`${prefix} 合并后的属性 expansion 不能小于 0`);
            }
          }
          const textVisible = final.KeyVisible === true || final.ValueVisible === true;
          const textGeometryChanged = effects.some((key) => [
            'x', 'y', 'key', 'value', 'keyVisible', 'valueVisible', 'fontFamily',
            'fontSize', 'lineWidth', 'alignMode', 'rotation', 'reverse',
            'expansion', 'mirror'
          ].includes(key));
          if (!textVisible) {
            virtualDesignators.set(primitiveId, Object.assign({}, final, {
              BBox: null,
              BBoxSource: 'plan-virtual-readback'
            }));
          } else if (textGeometryChanged
            && bounds
            && isStrictFinite(final.X)
            && isStrictFinite(final.Y)
            && isStrictFinite(final.FontSize)) {
            const frame = pcbTextFrame(Object.assign({}, final, {
              BBox: null,
              Text: designatorTextContent(final)
            }), 'Text', 0);
            if (!frame || !common.rectInside(frame, bounds)) {
              errors.push(`${prefix} 合并后的属性实际文本框超出板框`);
            } else {
              const obstacles = silkObstacles(virtualPcbSnapshot(), {
                excludeAttributeIds: [primitiveId]
              });
              const collision = obstacles.find((obstacle) => (
                obstacleHit(obstacle, frame, 12)
              ));
              if (collision) {
                errors.push(`${prefix} 修改后的属性文本与${collision.kind} ${collision.id || ''} 的安全间距不足 12`);
              } else {
                virtualDesignators.set(primitiveId, Object.assign({}, final, {
                  BBox: frame,
                  BBoxSource: 'plan-virtual-readback'
                }));
              }
            }
          } else {
            virtualDesignators.set(primitiveId, Object.assign({}, final, {}));
          }
        }
      }
    } else if (action.type === 'pcb.create_string') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框，禁止写入板内坐标`);
      validatePcbStringFields(errors, prefix, params, true);
      if (bounds
        && ['x', 'y', 'fontSize', 'alignMode'].every((key) => isStrictFinite(params[key]))
        && typeof params.text === 'string') {
        const frame = pcbTextFrame(params, 'text', 0);
        if (!frame || !common.rectInside(frame, bounds)) {
          errors.push(`${prefix} 丝印实际文本框超出板框`);
        } else if (frame) {
          const obstacles = silkObstacles(virtualPcbSnapshot());
          const collision = obstacles.find((obstacle) => (
            obstacleHit(obstacle, frame, 12)
          ));
          if (collision) {
            errors.push(`${prefix} 新增丝印与${collision.kind} ${collision.id || ''} 的安全间距不足 12`);
          } else {
            virtualStrings.set(`__planned_create_${index + 1}`, {
              PrimitiveId: `__planned_create_${index + 1}`,
              Layer: params.layer,
              X: params.x,
              Y: params.y,
              Text: params.text,
              FontFamily: params.fontFamily,
              FontSize: params.fontSize,
              LineWidth: params.lineWidth,
              AlignMode: params.alignMode,
              Rotation: params.rotation,
              Reverse: params.reverse,
              Expansion: params.expansion,
              Mirror: params.mirror,
              PrimitiveLock: params.primitiveLock,
              BBox: frame
            });
          }
        }
      }
    } else if (action.type === 'pcb.move_component') {
      // 丝印/焊盘残余自动修复的受控器件移动：PCB 坐标单位 mil，必须绑定基线、单位、实际上限与板边界。
      const target = findPrimitive(snapshot.pcb && snapshot.pcb.components, params.primitiveId);
      if (hasOwn(params, 'acuteAllowance')) {
        requireStrictNumber(errors, `${prefix}.params.acuteAllowance`, params.acuteAllowance, { nonNegative: true, integer: true });
        if (finiteNumber(params.acuteAllowance) > MAX_ROUTING_ACUTE_ALLOWANCE) {
          errors.push(`${prefix}.params.acuteAllowance 超过显式授权上限 ${MAX_ROUTING_ACUTE_ALLOWANCE}`);
        }
      }
      if (!target) {
        errors.push(`${prefix} primitiveId 不存在于基线 PCB 器件集合`);
      } else {
        if (params.controlled !== true) errors.push(`${prefix} move_component 必须 controlled=true`);
        const xOk = requireStrictNumber(errors, `${prefix}.params.x`, params.x);
        const yOk = requireStrictNumber(errors, `${prefix}.params.y`, params.y);
        requireStrictNumber(errors, `${prefix}.params.rotation`, params.rotation);
        requireStrictNumber(errors, `${prefix}.params.baselineX`, params.baselineX);
        requireStrictNumber(errors, `${prefix}.params.baselineY`, params.baselineY);
        if (common.text(params.coordinateUnit) !== 'mil') {
          errors.push(`${prefix}.params.coordinateUnit 必须为 mil（PCB 快照坐标单位）`);
        }
        const maxUnits = finiteNumber(params.maxOffsetUnits);
        if (maxUnits === null || maxUnits <= 0 || maxUnits > 80) {
          errors.push(`${prefix}.params.maxOffsetUnits 必须为 (0,80] 区间内的 mil 数值（2mm≈78.74mil）`);
        }
        if (xOk && yOk) {
          const baseX = finiteNumber(params.baselineX);
          const baseY = finiteNumber(params.baselineY);
          if (baseX !== null && baseY !== null) {
            if (Math.abs(baseX - finiteNumber(target.X)) > 0.01 || Math.abs(baseY - finiteNumber(target.Y)) > 0.01) {
              errors.push(`${prefix} baselineX/Y 必须等于基线实时器件坐标（防止基于过期几何生成动作）`);
            }
            const distance = Math.hypot(params.x - baseX, params.y - baseY);
            const cap = maxUnits !== null ? maxUnits : 78.74;
            if (distance > cap + 0.01) {
              errors.push(`${prefix} 计划位移 ${common.round(distance, 2)}mil 超过上限 ${common.round(cap, 2)}mil`);
            }
            if (bounds && (params.x < bounds.minX || params.x > bounds.maxX || params.y < bounds.minY || params.y > bounds.maxY)) {
              errors.push(`${prefix} 移动目标点超出板边界`);
            }
          }
        }
      }
    } else if (action.type === 'pcb.modify_string') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      const target = virtualStrings.get(common.text(params.primitiveId)) || null;
      if (!target) errors.push(`${prefix} primitiveId 不存在于基线 PCB 丝印集合`);
      const effects = Object.keys(params).filter((key) => key !== 'primitiveId');
      if (!effects.length) errors.push(`${prefix} 除 primitiveId 外至少需要一个实际修改字段`);
      validatePcbStringFields(errors, prefix, params, false);
      if (target && bounds) {
        const final = {
          Layer: hasOwn(params, 'layer') ? params.layer : target.Layer,
          X: hasOwn(params, 'x') ? params.x : target.X,
          Y: hasOwn(params, 'y') ? params.y : target.Y,
          Text: hasOwn(params, 'text') ? params.text : target.Text,
          FontFamily: hasOwn(params, 'fontFamily') ? params.fontFamily : target.FontFamily,
          FontSize: hasOwn(params, 'fontSize') ? params.fontSize : target.FontSize,
          LineWidth: hasOwn(params, 'lineWidth') ? params.lineWidth : target.LineWidth,
          AlignMode: hasOwn(params, 'alignMode') ? params.alignMode : target.AlignMode,
          Rotation: hasOwn(params, 'rotation') ? params.rotation : target.Rotation,
          Reverse: hasOwn(params, 'reverse') ? params.reverse : target.Reverse,
          Expansion: hasOwn(params, 'expansion') ? params.expansion : target.Expansion,
          Mirror: hasOwn(params, 'mirror') ? params.mirror : target.Mirror,
          PrimitiveLock: hasOwn(params, 'primitiveLock') ? params.primitiveLock : target.PrimitiveLock
        };
        const finalNumbersOk = ['Layer', 'X', 'Y', 'FontSize', 'LineWidth', 'AlignMode', 'Rotation', 'Expansion']
          .every((key) => isStrictFinite(final[key]));
        if (!finalNumbersOk) {
          errors.push(`${prefix} 合并基线后的文本数值字段不完整`);
        } else {
          if (!PCB_IMAGE_LAYERS.has(final.Layer)) errors.push(`${prefix} 合并后的 layer 非法`);
          if (!PCB_ALIGN_MODES.has(final.AlignMode)) errors.push(`${prefix} 合并后的 alignMode 非法`);
          if (final.FontSize <= 0) errors.push(`${prefix} 合并后的 fontSize 必须大于 0`);
          if (final.LineWidth <= 0) errors.push(`${prefix} 合并后的 lineWidth 必须大于 0`);
          if (final.Expansion < 0) errors.push(`${prefix} 合并后的 expansion 不能小于 0`);
          const frame = pcbTextFrame(final, 'Text', 0);
          if (!frame || !common.rectInside(frame, bounds)) {
            errors.push(`${prefix} 合并后的丝印实际文本框超出板框`);
          } else if (frame) {
            const obstacles = silkObstacles(virtualPcbSnapshot(), {
              excludePrimitiveIds: [common.text(params.primitiveId)]
            });
            const collision = obstacles.find((obstacle) => (
              obstacleHit(obstacle, frame, 12)
            ));
            if (collision) {
              errors.push(`${prefix} 修改后的丝印与${collision.kind} ${collision.id || ''} 的安全间距不足 12`);
            } else {
              virtualStrings.set(common.text(params.primitiveId), Object.assign({}, final, {
                PrimitiveId: common.text(params.primitiveId),
                BBox: frame,
                BBoxSource: 'plan-virtual-readback'
              }));
            }
          }
        }
      }
    } else if (action.type === 'pcb.modify_component') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      const target = findPrimitive(snapshot.pcb && snapshot.pcb.components, params.primitiveId);
      if (!target) errors.push(`${prefix} 目标器件 ID 不存在于基线 PCB`);
      const effects = Object.keys(params).filter((key) => key !== 'primitiveId');
      if (!effects.length) errors.push(`${prefix} 除 primitiveId 外至少需要一个实际修改字段`);
      for (const key of ['layer', 'x', 'y', 'rotation']) {
        if (hasOwn(params, key)) {
          requireStrictNumber(errors, `${prefix}.params.${key}`, params[key], {
            integer: key === 'layer' || key === 'rotation'
          });
        }
      }
      for (const key of ['primitiveLock', 'addIntoBom']) {
        requireBooleanIfPresent(errors, `${prefix}.params`, params, key);
      }
      for (const key of ['designator', 'name', 'uniqueId', 'manufacturer', 'manufacturerId', 'supplier', 'supplierId']) {
        if (hasOwn(params, key) && params[key] !== null && typeof params[key] !== 'string') {
          errors.push(`${prefix}.params.${key} 必须为 string 或 null`);
        }
      }
      if (hasOwn(params, 'otherProperty') && !isPlainObject(params.otherProperty)) {
        errors.push(`${prefix}.params.otherProperty 必须为普通对象`);
      }
      if (target) {
        const finalLayer = hasOwn(params, 'layer') ? params.layer : target.Layer;
        const finalX = hasOwn(params, 'x') ? params.x : target.X;
        const finalY = hasOwn(params, 'y') ? params.y : target.Y;
        const finalRotation = hasOwn(params, 'rotation') ? params.rotation : target.Rotation;
        if (!PCB_COMPONENT_LAYERS.has(finalLayer)) {
          errors.push(`${prefix} 合并后的器件 layer 必须为 1 或 2`);
        }
        if (![finalX, finalY, finalRotation].every(isStrictFinite)) {
          errors.push(`${prefix} 合并后的器件坐标或旋转值不完整`);
        } else if (bounds && !common.pointInside(finalX, finalY, bounds)) {
          errors.push(`${prefix} 合并后的器件中心超出板框`);
        }
      }
    } else if (action.type === 'pcb.modify_line') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      const target = findPrimitive(snapshot.pcb && snapshot.pcb.lines, params.primitiveId);
      if (!target) errors.push(`${prefix} 目标走线 ID 不存在于基线 PCB`);
      const effects = Object.keys(params).filter((key) => key !== 'primitiveId');
      if (!effects.length) errors.push(`${prefix} 除 primitiveId 外至少需要一个实际修改字段`);
      requireStringIfPresent(errors, `${prefix}.params`, params, 'net', true);
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'primitiveLock');
      if (hasOwn(params, 'layer')) {
        requireStrictNumber(errors, `${prefix}.params.layer`, params.layer, { integer: true });
        if (isStrictFinite(params.layer) && !PCB_LINE_LAYERS.has(params.layer)) {
          errors.push(`${prefix}.params.layer 不是允许的线层: ${params.layer}`);
        }
      }
      for (const key of ['startX', 'startY', 'endX', 'endY', 'lineWidth']) {
        if (hasOwn(params, key)) {
          requireStrictNumber(errors, `${prefix}.params.${key}`, params[key], {
            positive: key === 'lineWidth'
          });
        }
      }
      if (target) {
        const final = {
          Net: hasOwn(params, 'net') ? params.net : (target.Net === null || target.Net === undefined ? '' : target.Net),
          Layer: hasOwn(params, 'layer') ? params.layer : target.Layer,
          StartX: hasOwn(params, 'startX') ? params.startX : target.StartX,
          StartY: hasOwn(params, 'startY') ? params.startY : target.StartY,
          EndX: hasOwn(params, 'endX') ? params.endX : target.EndX,
          EndY: hasOwn(params, 'endY') ? params.endY : target.EndY,
          LineWidth: hasOwn(params, 'lineWidth') ? params.lineWidth : target.LineWidth,
          PrimitiveLock: hasOwn(params, 'primitiveLock') ? params.primitiveLock : target.PrimitiveLock
        };
        if (typeof final.Net !== 'string') errors.push(`${prefix} 合并后的 net 必须为 string`);
        if (!PCB_LINE_LAYERS.has(final.Layer)) errors.push(`${prefix} 合并后的 layer 非法`);
        if (typeof final.PrimitiveLock !== 'boolean') errors.push(`${prefix} 合并后的 primitiveLock 必须为 boolean`);
        if (![final.StartX, final.StartY, final.EndX, final.EndY, final.LineWidth].every(isStrictFinite)) {
          errors.push(`${prefix} 合并后的走线数值字段不完整`);
        } else {
          if (final.LineWidth <= 0) errors.push(`${prefix} 合并后的 lineWidth 必须大于 0`);
          if (bounds
            && (!common.pointInside(final.StartX, final.StartY, bounds)
              || !common.pointInside(final.EndX, final.EndY, bounds))) {
            errors.push(`${prefix} 合并后的走线端点超出板框`);
          }
        }
      }
    } else if (action.type === 'pcb.create_via') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      requireStringIfPresent(errors, `${prefix}.params`, params, 'net', true);
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'primitiveLock');
      const numbersOk = ['x', 'y', 'holeDiameter', 'diameter', 'viaType']
        .map((key) => requireStrictNumber(errors, `${prefix}.params.${key}`, params[key], {
          positive: key === 'holeDiameter' || key === 'diameter',
          integer: key === 'viaType'
        }))
        .every(Boolean);
      if (numbersOk) {
        if (!PCB_VIA_TYPES.has(params.viaType)) {
          errors.push(`${prefix}.params.viaType 必须为 0/1/2`);
        }
        if (params.diameter <= params.holeDiameter) {
          errors.push(`${prefix} 过孔直径必须大于孔径`);
        }
        if (bounds) {
          const frame = pointBox(params.x, params.y, params.diameter / 2);
          if (!common.rectInside(frame, bounds)) errors.push(`${prefix} 过孔外缘超出板框`);
        }
      }
      if (hasOwn(params, 'designRuleBlindViaName')
        && params.designRuleBlindViaName !== null
        && typeof params.designRuleBlindViaName !== 'string') {
        errors.push(`${prefix}.params.designRuleBlindViaName 必须为 string 或 null`);
      }
      if (params.viaType === 1
        && (typeof params.designRuleBlindViaName !== 'string' || !common.text(params.designRuleBlindViaName))) {
        errors.push(`${prefix} 盲埋孔必须提供 designRuleBlindViaName`);
      }
      validateSolderMaskExpansion(errors, `${prefix}.params.solderMaskExpansion`, params.solderMaskExpansion);
    } else if (action.type === 'pcb.create_line') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      requireStringIfPresent(errors, `${prefix}.params`, params, 'net', true);
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'primitiveLock');
      const numbersOk = ['layer', 'startX', 'startY', 'endX', 'endY', 'lineWidth']
        .map((key) => requireStrictNumber(errors, `${prefix}.params.${key}`, params[key], {
          positive: key === 'lineWidth',
          integer: key === 'layer'
        }))
        .every(Boolean);
      if (isStrictFinite(params.layer) && !PCB_LINE_LAYERS.has(params.layer)) {
        errors.push(`${prefix}.params.layer 不是允许的线层: ${params.layer}`);
      }
      if (numbersOk) {
        if (params.startX === params.endX && params.startY === params.endY) {
          errors.push(`${prefix} 走线起点与终点不能重合`);
        }
        if (bounds
          && (!common.pointInside(params.startX, params.startY, bounds)
            || !common.pointInside(params.endX, params.endY, bounds))) {
          errors.push(`${prefix} 走线端点超出板框`);
        }
      }
    } else if (action.type === 'pcb.beautify_routing') {
      if (params.controlled !== true) errors.push(`${prefix} pcb.beautify_routing 必须 controlled=true`);
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'junctionRepair');
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      const net = common.text(params.net);
      if (!net) errors.push(`${prefix}.params.net 必须为非空 string`);
      if (![1, 2].includes(params.layer)) errors.push(`${prefix}.params.layer 必须为 1 或 2（铜层）`);
      if (!isStrictFinite(params.lineWidth) || params.lineWidth <= 0) {
        errors.push(`${prefix}.params.lineWidth 必须为大于 0 的有限 number`);
      }
      const removeIds = Array.isArray(params.removeLineIds) ? params.removeLineIds : null;
      const createLines = Array.isArray(params.createLines) ? params.createLines : null;
      if (!removeIds || removeIds.length < 1 || removeIds.length > 30) {
        errors.push(`${prefix}.params.removeLineIds 必须为 1..30 元素数组`);
      }
      if (!createLines || createLines.length < 1 || createLines.length > 30) {
        errors.push(`${prefix}.params.createLines 必须为 1..30 元素数组`);
      }
      const anchors = isPlainObject(params.anchors) ? params.anchors : null;
      const anchorOk = anchors
        && isStrictFinite(anchors.start && anchors.start.x) && isStrictFinite(anchors.start && anchors.start.y)
        && isStrictFinite(anchors.end && anchors.end.x) && isStrictFinite(anchors.end && anchors.end.y);
      if (!anchorOk) errors.push(`${prefix}.params.anchors 必须包含 start/end 有限坐标`);
      if (removeIds && createLines) {
        const removed = [];
        const seenRemove = new Set();
        for (const rawId of removeIds) {
          const id = common.text(rawId);
          if (!id || seenRemove.has(id)) { errors.push(`${prefix}.params.removeLineIds 含空值或重复 ID`); continue; }
          seenRemove.add(id);
          if (routingRemovedLineIds.has(id)) errors.push(`${prefix} 走线 ${id} 在同一计划中被多个精简动作重复删除`);
          routingRemovedLineIds.add(id);
          const line = findPrimitive(snapshot.pcb && snapshot.pcb.lines, id);
          if (!line) { errors.push(`${prefix} 待删走线 ID 不存在于基线 PCB: ${id}`); continue; }
          if (common.text(line.Net) !== net) errors.push(`${prefix} 走线 ${id} 网络与动作 net 不一致`);
          if (Number(line.Layer) !== params.layer) errors.push(`${prefix} 走线 ${id} 层与动作 layer 不一致`);
          if (line.PrimitiveLock === true) errors.push(`${prefix} 走线 ${id} 已锁定，禁止自动精简`);
          const x1 = finiteNumber(line.StartX);
          const y1 = finiteNumber(line.StartY);
          const x2 = finiteNumber(line.EndX);
          const y2 = finiteNumber(line.EndY);
          if ([x1, y1, x2, y2].some((v) => v === null)) {
            errors.push(`${prefix} 走线 ${id} 基线坐标缺失`);
            continue;
          }
          removed.push({ id, x1, y1, x2, y2 });
        }
        const created = [];
        createLines.forEach((line, ci) => {
          const label = `${prefix}.params.createLines[${ci}]`;
          if (!isPlainObject(line)) { errors.push(`${label} 必须为对象`); return; }
          const x1 = line.startX;
          const y1 = line.startY;
          const x2 = line.endX;
          const y2 = line.endY;
          if (![x1, y1, x2, y2].every(isStrictFinite)) {
            errors.push(`${label} 起止坐标必须为有限 number`);
            return;
          }
          if (Math.hypot(x2 - x1, y2 - y1) < 0.05) {
            errors.push(`${label} 起止点重合或过短`);
            return;
          }
          if (bounds && (!common.pointInside(x1, y1, bounds) || !common.pointInside(x2, y2, bounds))) {
            errors.push(`${label} 端点超出板框`);
          }
          if (!routingOpt.isOctilinearSegment(x1, y1, x2, y2, 0.05)) {
            errors.push(`${label} 不是水平/垂直/45° 线段`);
          }
          created.push({ x1, y1, x2, y2 });
        });
        if (removed.length === removeIds.length && created.length === createLines.length) {
          const oldTopo = routingTopology(removed);
          const newTopo = routingTopology(created);
          if (!oldTopo.connected || oldTopo.open.length !== 2 || oldTopo.branch.length) {
            errors.push(`${prefix} 待删旧走线集合不是无分支的简单链（断链/分支/多余端点），拒绝精简`);
          }
          if (!newTopo.connected || newTopo.open.length !== 2 || newTopo.branch.length) {
            errors.push(`${prefix} 新折线必须是一条无分支的连续 45°/90° 简单链`);
          }
          if (oldTopo.points && newTopo.points && anchorOk) {
            const matchAnchor = (point, anchor) => Math.hypot(point.x - anchor.x, point.y - anchor.y) <= 0.15;
            const oldEnds = oldTopo.open;
            const newEnds = newTopo.open;
            const orientationOk = (matchAnchor(newEnds[0], anchors.start) && matchAnchor(newEnds[1], anchors.end))
              || (matchAnchor(newEnds[0], anchors.end) && matchAnchor(newEnds[1], anchors.start));
            if (!orientationOk) {
              errors.push(`${prefix} 新折线开放端点与声明 anchors 不重合`);
            }
            const samePair = (a, b) => (Math.hypot(a.x - b.x, a.y - b.y) <= 0.15);
            const oldNewMatch = (samePair(oldEnds[0], newEnds[0]) && samePair(oldEnds[1], newEnds[1]))
              || (samePair(oldEnds[0], newEnds[1]) && samePair(oldEnds[1], newEnds[0]));
            if (!oldNewMatch) {
              errors.push(`${prefix} 新折线开放端点与被替换旧链端点不一致，会改变连接关系`);
            }
            const oldLen = oldTopo.metrics.length;
            const newLen = newTopo.metrics.length;
            if (params.junctionRepair === true) {
              // 锐角修复允许有界长度增量（≤ ACUTE_REPAIR_MAX_EXTRA_MIL），但必须以基线快照实证
              // “锐角数减少、不新增斜角、弯折夹角至多 +1”，否则拒绝。
              if (newLen > oldLen + routingOpt.ACUTE_REPAIR_MAX_EXTRA_MIL + 0.1) {
                errors.push(`${prefix} 锐角修复长度增量 ${(newLen - oldLen).toFixed(2)}mil 超过上限 ${routingOpt.ACUTE_REPAIR_MAX_EXTRA_MIL}mil`);
              }
              const assessment = routingOpt.assessJunctionRepair(snapshot.pcb, {
                net,
                layer: params.layer,
                lineWidth: params.lineWidth,
                removeLineIds: removeIds,
                createLines
              });
              if (!assessment.ok) {
                errors.push(`${prefix} 锐角修复未通过基线夹角校验：${assessment.issues.join('；')}`);
              }
            } else {
              if (newLen > oldLen + 0.1) {
                errors.push(`${prefix} 新折线长度 ${newLen.toFixed(2)} 超过旧链 ${oldLen.toFixed(2)}，禁止以精简为名增长走线`);
              }
              if (!(newLen < oldLen - 0.01 || newTopo.metrics.bends < oldTopo.metrics.bends || !oldTopo.metrics.octilinear)) {
                errors.push(`${prefix} 新折线未在长度或弯折数上优于旧链，拒绝无效重写`);
              }
            }
          }
        }
      }
    } else if (action.type === 'sch.modify_string') {
      // 技能戳文本移位/刷新：必须命中基线中的既有技能文本，目标框不得压框边/标题栏/其他文本。
      if (common.text(params.projectId) !== snapshotProjectId) {
        errors.push(`${prefix}.params.projectId 必须等于基线实时 projectId`);
      }
      for (const key of ['schematicName', 'pageName', 'primitiveId', 'content']) {
        if (typeof params[key] !== 'string' || !common.text(params[key])) {
          errors.push(`${prefix}.params.${key} 必须为非空 string`);
        }
      }
      const page = pageByNames(snapshot, params.schematicName, params.pageName);
      const stampItem = page && (page.texts || []).find((t) => common.text(t.PrimitiveId) === common.text(params.primitiveId));
      if (!page) {
        errors.push(`${prefix} 目标原理图页面不存在`);
      } else if (!stampItem) {
        errors.push(`${prefix} 目标文本 primitiveId 不存在于基线页面`);
      } else if (!isSkillAnnotationText(stampItem.Content)) {
        errors.push(`${prefix} sch.modify_string 仅允许迁移技能自身版本戳文本，禁止修改用户文本`);
      } else {
        const xyOk = ['x', 'y'].every((key) => requireStrictNumber(errors, `${prefix}.params.${key}`, params[key]));
        requireStrictNumber(errors, `${prefix}.params.rotation`, params.rotation);
        if (params.controlled !== true) errors.push(`${prefix} sch.modify_string 必须 controlled=true`);
        if (xyOk && page.geometry) {
          const targetFrame = stampTargetFrame(stampItem, params.content, params.x, params.y);
          if (!targetFrame || !common.rectInside(targetFrame, page.geometry)) {
            errors.push(`${prefix} 戳文本目标框超出页面边界`);
          } else {
            const obstacles = stampObstacleList(page, (virtualRectangles.get(pageKey(page)) || []).map((v) => ({
              id: v.id, box: v.box
            })));
            const collision = obstacles.find((o) => o.box && schematicRectsOverlap(targetFrame, expandBox(o.box, 0.5)));
            if (collision) {
              errors.push(`${prefix} 戳文本目标位置与${collision.kind} ${collision.id || ''} 冲突`);
            }
          }
        }
      }
    } else if (action.type === 'sch.apply_layout') {
      if (common.text(params.projectId) !== snapshotProjectId) {
        errors.push(`${prefix}.params.projectId 必须等于基线实时 projectId`);
      }
      const page = pageByNames(snapshot, params.schematicName, params.pageName);
      if (!page) errors.push(`${prefix} 目标原理图页面不存在`);
      if (params.controlled !== true) errors.push(`${prefix} sch.apply_layout 必须 controlled=true`);
      const moves = Array.isArray(params.moves) ? params.moves : [];
      if (!moves.length) errors.push(`${prefix}.params.moves 必须为非空数组`);
      const seenSch = new Set();
      for (const [mi, move] of moves.entries()) {
        const label = `${prefix}.moves[${mi}]`;
        const id = common.text(move && move.primitiveId);
        if (!id) { errors.push(`${label}.primitiveId 必须为非空 string`); continue; }
        if (seenSch.has(id)) errors.push(`${label} 器件在同一布局计划中重复`);
        seenSch.add(id);
        const comp = (page && page.parts || []).find((c) => common.text(c.PrimitiveId) === id);
        if (page && !comp) errors.push(`${label} primitiveId 不存在于基线原理图器件集合: ${id}`);
        const xOk = requireStrictNumber(errors, `${label}.x`, move.x);
        const yOk = requireStrictNumber(errors, `${label}.y`, move.y);
        if (move.rotation !== null && move.rotation !== undefined) requireStrictNumber(errors, `${label}.rotation`, move.rotation);
        if (page && page.geometry && xOk && yOk && !common.pointInside(move.x, move.y, page.geometry)) {
          errors.push(`${label} 器件原点目标点超出页面边界`);
        }
      }
    } else if (action.type === 'pcb.auto_relayout') {
      if (params.controlled !== true) errors.push(`${prefix} pcb.auto_relayout 必须 controlled=true`);
      if (common.text(params.engine) !== 'native') errors.push(`${prefix}.params.engine 当前仅支持 native`);
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'reroute');
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'drcGate');
      if (hasOwn(params, 'maxDrcViolations')) {
        requireStrictNumber(errors, `${prefix}.params.maxDrcViolations`, params.maxDrcViolations, { nonNegative: true, integer: true });
      }
      if (hasOwn(params, 'acuteAllowance')) {
        requireStrictNumber(errors, `${prefix}.params.acuteAllowance`, params.acuteAllowance, { nonNegative: true, integer: true });
        if (finiteNumber(params.acuteAllowance) > MAX_ROUTING_ACUTE_ALLOWANCE) {
          errors.push(`${prefix}.params.acuteAllowance 超过显式授权上限 ${MAX_ROUTING_ACUTE_ALLOWANCE}`);
        }
      }
    } else if (action.type === 'pcb.apply_layout_plan') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      if (params.controlled !== true) errors.push(`${prefix} pcb.apply_layout_plan 必须 controlled=true`);
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'reroute');
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'drcGate');
      if (hasOwn(params, 'maxDrcViolations')) {
        requireStrictNumber(errors, `${prefix}.params.maxDrcViolations`, params.maxDrcViolations, { nonNegative: true, integer: true });
      }
      if (hasOwn(params, 'acuteAllowance')) {
        requireStrictNumber(errors, `${prefix}.params.acuteAllowance`, params.acuteAllowance, { nonNegative: true, integer: true });
        if (finiteNumber(params.acuteAllowance) > MAX_ROUTING_ACUTE_ALLOWANCE) {
          errors.push(`${prefix}.params.acuteAllowance 超过显式授权上限 ${MAX_ROUTING_ACUTE_ALLOWANCE}`);
        }
      }
      const moves = Array.isArray(params.moves) ? params.moves : [];
      if (!moves.length || moves.length > 60) errors.push(`${prefix}.params.moves 长度必须在 1..60`);
      const seenPcb = new Set();
      const fixedDesignators = new Set((Array.isArray(params.fixedDesignators) ? params.fixedDesignators : []).map(common.text).filter(Boolean));
      const compById = new Map((snapshot.pcb && snapshot.pcb.components || []).map((c) => [common.text(c.PrimitiveId), c]));
      const compByDesignator = new Map((snapshot.pcb && snapshot.pcb.components || []).map((c) => [common.text(c.Designator), c]));
      for (const [mi, move] of moves.entries()) {
        const label = `${prefix}.moves[${mi}]`;
        let comp = move.primitiveId ? compById.get(common.text(move.primitiveId)) : null;
        if (!comp && move.designator) comp = compByDesignator.get(common.text(move.designator));
        if (!comp) { errors.push(`${label} 无法按 primitiveId/designator 解析到基线 PCB 器件`); continue; }
        const id = common.text(comp.PrimitiveId);
        if (seenPcb.has(id)) errors.push(`${label} 器件在同一布局计划中重复`);
        seenPcb.add(id);
        if (fixedDesignators.has(common.text(comp.Designator))) {
          errors.push(`${label} 器件 ${common.text(comp.Designator)} 在 fixedDesignators 固定锚点名单中，禁止移动`);
        }
        const xOk = requireStrictNumber(errors, `${label}.x`, move.x);
        const yOk = requireStrictNumber(errors, `${label}.y`, move.y);
        if (move.rotation !== null && move.rotation !== undefined) requireStrictNumber(errors, `${label}.rotation`, move.rotation);
        if (bounds && xOk && yOk && !common.pointInside(move.x, move.y, bounds)) {
          errors.push(`${label} 器件目标点超出板边界`);
        }
      }
    } else if (action.type === 'pcb.add_copper_pour') {
      if (params.controlled !== true) errors.push(`${prefix} pcb.add_copper_pour 必须 controlled=true`);
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框 boardBounds，禁止创建铺铜`);
      if (!PCB_COPPER_LAYERS.has(params.layer)) {
        errors.push(`${prefix}.params.layer 必须是 1(顶层) 或 2(底层) 的整数`);
      }
      const pourNet = common.text(params.net);
      if (!pourNet && params.allowNoNet !== true) {
        errors.push(`${prefix}.params.net 必须为非空网络名（显式无网络铺铜需 allowNoNet=true 且 net=''）`);
      }
      if (pourNet && !/^[\w#+.\/-]{1,64}$/u.test(pourNet)) {
        errors.push(`${prefix}.params.net 含非法字符或长度超过 64`);
      }
      if (hasOwn(params, 'pourName') && (typeof params.pourName !== 'string' || !params.pourName.trim() || params.pourName.length > 64)) {
        errors.push(`${prefix}.params.pourName 必须为 1..64 字符 string`);
      }
      if (hasOwn(params, 'fillMethod') && !PCB_COPPER_FILL_METHODS.has(params.fillMethod)) {
        errors.push(`${prefix}.params.fillMethod 必须是 solid/45grid/90grid 之一`);
      }
      if (hasOwn(params, 'priority')) {
        requireStrictNumber(errors, `${prefix}.params.priority`, params.priority, { nonNegative: true, integer: true });
      }
      if (hasOwn(params, 'lineWidth')) {
        requireStrictNumber(errors, `${prefix}.params.lineWidth`, params.lineWidth, { positive: true });
      }
      if (hasOwn(params, 'insetMil')) {
        requireStrictNumber(errors, `${prefix}.params.insetMil`, params.insetMil, { nonNegative: true });
      }
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'preserveSilos');
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'rebuild');
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'drcGate');
      if (hasOwn(params, 'maxDrcViolations')) {
        requireStrictNumber(errors, `${prefix}.params.maxDrcViolations`, params.maxDrcViolations, { nonNegative: true, integer: true });
      }
      if (params.polygonSource !== null && params.polygonSource !== undefined) {
        if (!Array.isArray(params.polygonSource) || params.polygonSource.length < 3 || params.polygonSource.length > 4000) {
          errors.push(`${prefix}.params.polygonSource 必须是 3..4000 元素的多边形源数组，或 null（由执行端实时取板框）`);
        }
      }
      if (pourNet) {
        const netSet = pcbNetNames(snapshot.pcb || {});
        const netFound = netSet.has(pourNet)
          || [...netSet].some((name) => name.toUpperCase() === pourNet.toUpperCase());
        if (!netFound) errors.push(`${prefix}.params.net 网络名在基线快照网络集合中不存在: ${pourNet}`);
      }
    } else if (action.type === 'pcb.modify_board_outline') {
      if (params.controlled !== true) errors.push(`${prefix} pcb.modify_board_outline 必须 controlled=true`);
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框 boardBounds`);
      if (!common.text(params.outlinePrimitiveId)) errors.push(`${prefix}.params.outlinePrimitiveId 必须为非空 string`);
      const baselineSource = boardOutlineSource(snapshot.pcb || {});
      if (!Array.isArray(params.baselinePolygonSource) || params.baselinePolygonSource.length < 3) {
        errors.push(`${prefix}.params.baselinePolygonSource 必须为 3 元素以上多边形源数组`);
      } else if (baselineSource && !outlineGeometryEquivalent(params.baselinePolygonSource, baselineSource, 0.1)) {
        errors.push(`${prefix}.params.baselinePolygonSource 与基线板框轮廓不一致`);
      }
      const nb = isPlainObject(params.newBounds) ? params.newBounds : null;
      let newBoundsValid = false;
      if (!nb || !['minX', 'minY', 'maxX', 'maxY'].every((key) => isStrictFinite(nb[key]))) {
        errors.push(`${prefix}.params.newBounds 缺少有限 minX/minY/maxX/maxY`);
      } else {
        const width = nb.maxX - nb.minX;
        const height = nb.maxY - nb.minY;
        if (!(width > 0) || !(height > 0)) {
          errors.push(`${prefix}.params.newBounds 宽高必须大于 0`);
        } else {
          newBoundsValid = true;
          if (bounds && (nb.minX < bounds.minX - 0.01 || nb.minY < bounds.minY - 0.01
            || nb.maxX > bounds.maxX + 0.01 || nb.maxY > bounds.maxY + 0.01)) {
            errors.push(`${prefix} 新板框不得超出原板框（仅允许收缩或保持）`);
          }
          const radius = params.cornerRadius;
          if (!isStrictFinite(radius) || radius < 0) {
            errors.push(`${prefix}.params.cornerRadius 必须为非负有限 number`);
          } else if (radius > Math.min(width, height) / 2 + 0.01) {
            errors.push(`${prefix}.params.cornerRadius 不能超过新板框短边的一半`);
          }
          if (!Array.isArray(params.newPolygonSource) || params.newPolygonSource.length < 3) {
            errors.push(`${prefix}.params.newPolygonSource 必须为 3 元素以上多边形源数组`);
          } else {
            const parsed = parseOutlineSource(params.newPolygonSource);
            if (!parsed || !parsed.bounds
              || !boundsNear(parsed.bounds, { minX: nb.minX, minY: nb.minY, maxX: nb.maxX, maxY: nb.maxY }, 0.05)) {
              errors.push(`${prefix}.params.newPolygonSource 几何与 newBounds 不一致`);
            } else if (isStrictFinite(radius) && Math.abs((parsed.cornerRadius || 0) - radius) > 0.05) {
              errors.push(`${prefix}.params.newPolygonSource 圆角半径与 params.cornerRadius 不一致`);
            } else if (isStrictFinite(radius) && radius > 0
              && common.text(params.newPolygonSource[0]).toUpperCase() !== 'R') {
              errors.push(`${prefix} 圆角板框的 newPolygonSource 必须为 ['R', leftX, topY, width, height, 0, radius] 形式`);
            } else if (isStrictFinite(radius) && radius > 0 && parsed.kind !== 'rounded-rect') {
              errors.push(`${prefix}.params.newPolygonSource 未形成圆角矩形轮廓`);
            }
          }
          if (bounds) {
            const content = collectBoardContentBoxes(snapshot.pcb || {}, bounds);
            const outside = content.find((entry) => !boxInsideBox(entry.clipped, nb, 0.05));
            if (outside) errors.push(`${prefix} 新板框会切到基线内容 ${outside.label}，拒绝收缩`);
          }
        }
      }
      requireStrictNumber(errors, `${prefix}.params.lineWidth`, params.lineWidth, { positive: true });
      if (hasOwn(params, 'requestedCornerRadius')) {
        requireStrictNumber(errors, `${prefix}.params.requestedCornerRadius`, params.requestedCornerRadius, { nonNegative: true });
      }
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'rebuildPours');
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'drcGate');
      if (hasOwn(params, 'maxDrcViolations')) {
        requireStrictNumber(errors, `${prefix}.params.maxDrcViolations`, params.maxDrcViolations, { nonNegative: true, integer: true });
      }
      const pours = Array.isArray(params.pours) ? params.pours : null;
      if (!pours) {
        errors.push(`${prefix}.params.pours 必须为数组（可为空数组）`);
      } else {
        const snapPours = Array.isArray(snapshot.pcb && snapshot.pcb.pours) ? snapshot.pcb.pours : [];
        if (pours.length !== snapPours.length) {
          errors.push(`${prefix}.params.pours 数量(${pours.length})与基线铺铜数量(${snapPours.length})不一致`);
        }
        if (pours.length && params.rebuildPours !== true) {
          errors.push(`${prefix} 存在既有铺铜时 rebuildPours 必须为 true`);
        }
        pours.forEach((pour, pi) => {
          const label = `${prefix}.params.pours[${pi}]`;
          if (!isPlainObject(pour)) { errors.push(`${label} 必须为对象`); return; }
          if (!PCB_COPPER_LAYERS.has(pour.layer)) errors.push(`${label}.layer 必须为 1(顶层) 或 2(底层)`);
          if (typeof pour.net !== 'string') errors.push(`${label}.net 必须为 string`);
          if (typeof pour.pourName !== 'string' || !pour.pourName.trim() || pour.pourName.length > 64) {
            errors.push(`${label}.pourName 必须为 1..64 字符 string`);
          }
          if (pour.fillMethod !== undefined && !PCB_COPPER_FILL_METHODS.has(pour.fillMethod)) {
            errors.push(`${label}.fillMethod 必须是 solid/45grid/90grid 之一`);
          }
          if (hasOwn(pour, 'priority')) {
            requireStrictNumber(errors, `${label}.priority`, pour.priority, { nonNegative: true, integer: true });
          }
          requireStrictNumber(errors, `${label}.lineWidth`, pour.lineWidth, { positive: true });
          requireBooleanIfPresent(errors, label, pour, 'preserveSilos');
          if (pour.polygonSource !== null && pour.polygonSource !== undefined) {
            if (!Array.isArray(pour.polygonSource) || pour.polygonSource.length < 3) {
              errors.push(`${label}.polygonSource 必须为 3 元素以上数组或 null`);
            } else if (baselineSource
              && !outlineGeometryEquivalent(pour.polygonSource, baselineSource, 0.1)
              && !boundsNear(parseOutlineSource(pour.polygonSource) && parseOutlineSource(pour.polygonSource).bounds, bounds, 0.1)) {
              errors.push(`${label}.polygonSource 与板框形状不一致，禁止自动改板框`);
            }
          }
        });
      }
      if (newBoundsValid && params.shrink !== undefined && !isPlainObject(params.shrink)) {
        errors.push(`${prefix}.params.shrink 必须为对象`);
      }
    } else if (action.type === 'pcb.add_thermal_vias') {
      if (params.controlled !== true) errors.push(`${prefix} pcb.add_thermal_vias 必须 controlled=true`);
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框 boardBounds`);
      const thermalNet = common.text(params.net);
      if (!thermalNet) {
        errors.push(`${prefix}.params.net 必须为非空 string`);
      } else {
        const netSet = pcbNetNames(snapshot.pcb || {});
        const netFound = netSet.has(thermalNet)
          || [...netSet].some((name) => name.toUpperCase() === thermalNet.toUpperCase());
        if (!netFound) errors.push(`${prefix}.params.net 网络名在基线快照网络集合中不存在: ${thermalNet}`);
      }
      const padId = common.text(params.padPrimitiveId);
      const pad = (snapshot.pcb && Array.isArray(snapshot.pcb.pads) ? snapshot.pcb.pads : [])
        .find((item) => common.text(item && item.PrimitiveId) === padId) || null;
      if (!padId) errors.push(`${prefix}.params.padPrimitiveId 必须为非空 string`);
      else if (!pad) errors.push(`${prefix}.params.padPrimitiveId 不存在于基线焊盘集合: ${padId}`);
      else if (thermalNet && common.text(pad.Net).toUpperCase() !== thermalNet.toUpperCase()) {
        errors.push(`${prefix} 目标焊盘网络(${common.text(pad.Net)})与动作 net(${thermalNet})不一致`);
      }
      const padBox = pad ? padFrame(pad) : null;
      if (pad && !padBox) errors.push(`${prefix} 目标散热焊盘几何缺失`);
      const viaType = hasOwn(params, 'viaType') ? params.viaType : 0;
      if (!PCB_VIA_TYPES.has(viaType)) errors.push(`${prefix}.params.viaType 必须为 0/1/2`);
      requireBooleanIfPresent(errors, `${prefix}.params`, params, 'drcGate');
      if (hasOwn(params, 'maxDrcViolations')) {
        requireStrictNumber(errors, `${prefix}.params.maxDrcViolations`, params.maxDrcViolations, { nonNegative: true, integer: true });
      }
      const outlinePlanAction = (Array.isArray(plan.actions) ? plan.actions : [])
        .find((item) => item && item.type === 'pcb.modify_board_outline'
          && item.params && isPlainObject(item.params.newBounds)
          && isStrictFinite(item.params.newBounds.minX));
      const viaBounds = outlinePlanAction ? outlinePlanAction.params.newBounds : bounds;
      const vias = Array.isArray(params.vias) ? params.vias : null;
      if (!vias || vias.length < 1 || vias.length > 12) {
        errors.push(`${prefix}.params.vias 必须为 1..12 元素数组`);
      } else {
        const placed = [];
        vias.forEach((via, vi) => {
          const label = `${prefix}.params.vias[${vi}]`;
          if (!isPlainObject(via)) { errors.push(`${label} 必须为对象`); return; }
          const numbersOk = ['x', 'y', 'holeDiameter', 'diameter']
            .map((key) => requireStrictNumber(errors, `${label}.${key}`, via[key], {
              positive: key === 'holeDiameter' || key === 'diameter'
            }))
            .every(Boolean);
          if (!numbersOk) return;
          if (via.diameter <= via.holeDiameter) errors.push(`${label} 过孔直径必须大于孔径`);
          const viaKind = via.viaType === undefined ? viaType : via.viaType;
          if (!PCB_VIA_TYPES.has(viaKind)) errors.push(`${label}.viaType 必须为 0/1/2`);
          const frame = pointBox(via.x, via.y, via.diameter / 2);
          if (viaBounds && !common.rectInside(frame, viaBounds)) errors.push(`${label} 过孔外缘超出目标板框`);
          if (padBox && !boxInsideBox(frame, padBox, 0.05)) errors.push(`${label} 过孔外缘超出目标散热焊盘`);
          for (const prev of placed) {
            const minimum = (prev.diameter + via.diameter) / 2 + 4;
            if (Math.hypot(prev.x - via.x, prev.y - via.y) < minimum - 0.01) {
              errors.push(`${label} 与同组过孔间距不足（需边缘间隙≥4mil）`);
            }
          }
          placed.push({ x: via.x, y: via.y, diameter: via.diameter });
        });
      }
    }
  }
  return errors;
}

function main() {
  const parsed = jlc.parseArgs(process.argv.slice(2));
  const snapshotPath = parsed.args[0];
  const auditPath = parsed.args[1];
  if (!snapshotPath || !auditPath) {
    process.stderr.write('用法: node scripts/plan.js <snapshot.json> <audit.json> [--out <plan.json>]\n');
    process.exitCode = 2;
    return;
  }
  try {
    const snapshot = jlc.readJson(path.resolve(snapshotPath));
    const audit = jlc.readJson(path.resolve(auditPath));
    const plan = buildPlan({ snapshot, audit });
    const errors = validatePlan(plan, snapshot);
    if (errors.length) throw new Error(errors.join('；'));
    const out = parsed.flags.out
      ? jlc.writeJson(parsed.flags.out, plan)
      : path.join(jlc.runDir(plan.meta.projectName || 'project', 'plan'), 'plan.json');
    if (!parsed.flags.out) jlc.writeJson(out, plan);
    process.stdout.write(`${JSON.stringify({ ok: true, out, summary: plan.summary }, null, 2)}\n`);
  } catch (error) {
    jlc.exitWithError('生成实时修改计划失败', error);
  }
}

if (require.main === module) main();

module.exports = {
  PLAN_SCHEMA,
  ALLOWED_ACTIONS,
  ALLOWED_PARAM_FIELDS,
  PCB_DESIGNATOR_SAFETY,
  MAX_AUTOMATIC_DESIGNATOR_MOVES,
  DESIGNATOR_ASSOCIATION_MIN_MARGIN,
  DESIGNATOR_ASSOCIATION_MAX_MARGIN,
  DESIGNATOR_ALIGN_SCHEMA,
  normalizeDesignatorAlignMode,
  normalizeRoutingAcuteAllowance,
  MAX_ROUTING_ACUTE_ALLOWANCE,
  componentBodyFrame,
  boxGapBetween,
  designatorAssociationThreshold,
  buildComponentBodyMap,
  designatorAssociationState,
  designatorOrientationState,
  estimateTextWidth,
  rectangleFrame,
  geometryFrame,
  designatorFrame,
  padFrame,
  pcbTextFrame,
  obstacleHit,
  frameBorderHitObstacle,
  areObstaclesExempt,
  schematicObstacles,
  pcbObstacles,
  titleObstacleConflict,
  rectangleCandidatesForTitle,
  findFreeBox,
  findPageVersion,
  buildDesignatorActions,
  buildSchematicModules,
  buildSchematicWireGraph,
  buildSchematicRectangles,
  analyzeSchematicPageFrames,
  schematicTitleBlockInfo,
  schematicTextInputs,
  schematicTitleMetrics,
  schematicFrameConflicts,
  schematicModuleFrameBox,
  schematicAdjustFrameEdges,
  isSkillAnnotationText,
  computeComponentEscape,
  schematicBoxGap,
  schematicRectsOverlap,
  loadTrustedSchematicFrames,
  matchTrustedFrameRecord,
  buildStampReconcileActions,
  buildCanonicalStampContent,
  buildPcbRelayoutAction,
  buildRoutingBeautifyActions,
  buildPcbLayoutOptimize,
  routingTopology,
  buildSchLayoutAction,
  normalizeLayoutPlanFile,
  buildCopperPourActions,
  normalizeCopperPourMode,
  normalizeCopperPourLayers,
  copperPourStateFromAudit,
  pcbNetNames,
  boardOutlineSource,
  PCB_COPPER_LAYERS,
  PCB_COPPER_FILL_METHODS,
  DEFAULT_COPPER_POUR_NET,
  DEFAULT_COPPER_POUR_LAYERS,
  DEFAULT_COPPER_POUR_INSET_MIL,
  COPPER_POUR_ADVICE_SCHEMA,
  BOARD_FIT_ADVICE_SCHEMA,
  THERMAL_VIA_ADVICE_SCHEMA,
  DEFAULT_BOARD_FIT_MARGIN_MIL,
  DEFAULT_SILK_FIT_MARGIN_MIL,
  DEFAULT_BOARD_CORNER_RADIUS_MIL,
  DEFAULT_THERMAL_VIAS_PER_PAD,
  normalizeBoardFitMode,
  normalizeThermalViaMode,
  parseOutlineSource,
  outlineGeometryEquivalent,
  extractPourPolygonSource,
  collectBoardContentBoxes,
  analyzeBoardFit,
  buildBoardFitActions,
  buildThermalViaActions,
  buildPlan,
  validatePlan
};
