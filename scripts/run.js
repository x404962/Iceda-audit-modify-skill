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

const RUN_SCHEMA = 'jlc-eda-live/run/1';
const READBACK_TOLERANCE = 0.01;
const ALLOWED_MODES = new Set(['inspect', 'modify', 'apply']);
const TERMINAL_SESSION_STATUSES = new Set(['closed', 'dead', 'stopped', 'exited']);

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
    const missingIds = [...baselineIds].filter((id) => !afterIds.has(id));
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
function readbackSchematicRectangle(action, applyAction, baselineSnapshot, afterSnapshot) {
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
        return readbackSchematicRectangle(action, applyAction, baselineSnapshot, afterSnapshot);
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

  const failedItems = items.filter((item) => item.ok !== true);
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
    reportPath: null,
    reportWritten: false,
    artifacts: {},
    backup: null,
    beforeFingerprint: null,
    afterFingerprint: null,
    fingerprintDiff: null,
    beforeSnapshot: null,
    beforeAudit: null,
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
    plan: state.plan,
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
      apply: state.applyResult ? state.applyResult.summary : null
    },
    readback: state.readback,
    sessions: {
      createdSessionIds: state.createdSessionIds,
      finalSessionAudit: state.finalSessionAudit
    }
  };
}

async function prepareStage(state, parsed) {
  state.currentStage = 'prepare';
  const flags = parsed.flags || {};
  if (!ALLOWED_MODES.has(state.mode)) {
    throw new Error(`不支持的模式: ${state.mode}；允许 inspect、modify、apply`);
  }
  const projectArg = parsed.args && parsed.args[0];
  if (!projectArg) {
    throw new Error('缺少工程路径参数');
  }

  const outFlag = flagString(flags, 'out');
  const reportFlag = flagString(flags, 'report');
  if (outFlag) state.artifactsDir = path.resolve(outFlag);
  state.projectInfo = jlc.projectPaths(projectArg);
  if (!state.artifactsDir) state.artifactsDir = jlc.runDir(state.projectInfo.name);
  state.artifactsDir = common.ensureDirectory(state.artifactsDir);

  const requestedReport = reportFlag
    ? path.resolve(reportFlag)
    : path.join(state.artifactsDir, 'report.md');
  state.reportPath = reportLib.uniqueMarkdownPath(requestedReport);
  state.cliInfo = jlc.requireCli({ cli: flags.cli });
}

function verifyInspectFingerprint(before, after) {
  const diff = jlc.diffFingerprints(before, after);
  return diff;
}

async function runInspect(state) {
  await runStage(state, 'before-fingerprint', () => {
    state.beforeFingerprint = jlc.fingerprint(state.projectInfo);
    writeArtifact(state, 'beforeFingerprint', 'before-fingerprint.json', state.beforeFingerprint);
  });

  await runStage(state, 'snapshot', async () => {
    const snapshot = await snapshotLib.captureSnapshot({
      projectInfo: state.projectInfo,
      cliInfo: state.cliInfo,
      label: 'inspect-forced-new',
      runId: state.runId,
      forceNew: true
    });
    state.beforeSnapshot = snapshot;
    registerSession(state, 'snapshot', snapshot.meta && snapshot.meta.session);
    writeArtifact(state, 'beforeSnapshot', 'before-snapshot.json', snapshot);
    assertFreshSnapshotSession(snapshot.meta && snapshot.meta.session, '巡检快照');
  });

  await runStage(state, 'audit', () => {
    state.beforeAudit = auditLib.auditSnapshot(state.beforeSnapshot);
    writeArtifact(state, 'beforeAudit', 'before-audit.json', state.beforeAudit);
  });

  await runStage(state, 'after-fingerprint', () => {
    state.afterFingerprint = jlc.fingerprint(state.projectInfo);
    writeArtifact(state, 'afterFingerprint', 'after-fingerprint.json', state.afterFingerprint);
    state.fingerprintDiff = verifyInspectFingerprint(
      state.beforeFingerprint,
      state.afterFingerprint
    );
    if (state.fingerprintDiff.anyChange) {
      throw new Error('只读巡检前后工程设计文件指纹发生变化');
    }
  });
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
    const snapshot = await snapshotLib.captureSnapshot({
      projectInfo: state.projectInfo,
      cliInfo: state.cliInfo,
      label: 'modify-before-forced-new',
      runId: state.runId,
      forceNew: true
    });
    state.beforeSnapshot = snapshot;
    registerSession(state, 'before-snapshot', snapshot.meta && snapshot.meta.session);
    writeArtifact(state, 'beforeSnapshot', 'before-snapshot.json', snapshot);
    assertFreshSnapshotSession(snapshot.meta && snapshot.meta.session, '修改前快照');
  });

  await runStage(state, 'before-audit', () => {
    state.beforeAudit = auditLib.auditSnapshot(state.beforeSnapshot);
    writeArtifact(state, 'beforeAudit', 'before-audit.json', state.beforeAudit);
  });

  await runStage(state, 'plan', () => {
    const plan = planLib.buildPlan({
      snapshot: state.beforeSnapshot,
      audit: state.beforeAudit,
      runId: state.runId,
      projectInfo: state.projectInfo,
      trigger: '默认自动巡检整改'
    });
    state.plan = plan;
    writeArtifact(state, 'plan', 'plan.json', plan);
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
  await runStage(state, 'before-audit', () => {
    state.beforeAudit = auditLib.auditSnapshot(state.beforeSnapshot);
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
    const snapshot = await snapshotLib.captureSnapshot({
      projectInfo: state.projectInfo,
      cliInfo: state.cliInfo,
      label: 'modify-after-forced-new',
      runId: state.runId,
      forceNew: true
    });
    state.afterSnapshot = snapshot;
    registerSession(state, 'after-snapshot', snapshot.meta && snapshot.meta.session);
    writeArtifact(state, 'afterSnapshot', 'after-snapshot.json', snapshot);
  });

  await runStage(state, 'after-audit', () => {
    state.afterAudit = auditLib.auditSnapshot(state.afterSnapshot);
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
    error: failure ? failure.message : null
  };
}

async function main() {
  const parsed = jlc.parseArgs(process.argv.slice(2));
  const state = await runPipeline({ parsed });
  process.stdout.write(`${JSON.stringify(publicSummary(state), null, 2)}\n`);
  if (state.failures.length) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = {
  RUN_SCHEMA,
  ALLOWED_MODES,
  canonicalJson,
  sameValue,
  evaluateReadback,
  auditFinalSessions,
  runPipeline,
  publicSummary
};
