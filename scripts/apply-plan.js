#!/usr/bin/env node
'use strict';

const path = require('path');
const jlc = require('./jlc');
const common = require('./common');
const planLib = require('./plan');

const APPLY_SCHEMA = 'jlc-eda-live/apply/1';

const LIVE_APPLIER = `
const __projectPath = __CLI__.args.projectPath;
const __plan = __CLI__.args.plan;
const __baseline = __CLI__.args.baseline;
const __sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const __started = Date.now();

function __errorText(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  if (error.code || error.message) {
    return [error.code, error.message].filter(Boolean).join(': ');
  }
  try { return JSON.stringify(__clean(error, 0)); } catch (e) { return String(error); }
}

function __clean(value, depth, seen) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (depth > 7) return '[MaxDepth]';
  let visited = seen;
  if (!visited) visited = [];
  if (visited.includes(value)) return '[Circular]';
  if (Array.isArray(value)) {
    const next = visited.concat([value]);
    return value.slice(0, 5000).map((item) => __clean(item, depth + 1, next));
  }
  if (value instanceof Map) {
    const next = visited.concat([value]);
    const out = {};
    let count = 0;
    for (const [key, item] of value) {
      if (count >= 2000) break;
      out[String(key)] = __clean(item, depth + 1, next);
      count += 1;
    }
    return out;
  }
  if (value instanceof Set) {
    return __clean(Array.from(value), depth + 1, visited.concat([value]));
  }
  const next = visited.concat([value]);
  const out = {};
  let keys = [];
  try { keys = Object.keys(value); } catch (error) { keys = []; }
  for (const key of keys.slice(0, 2000)) {
    if (key === 'async' || typeof value[key] === 'function') continue;
    try {
      out[key] = __clean(value[key], depth + 1, next);
    } catch (error) {
      out[key] = '[GetterError:' + __errorText(error) + ']';
    }
  }
  return out;
}

function __state(object) {
  if (!object || typeof object !== 'object') return __clean(object, 0);
  const names = new Set();
  let current = object;
  while (current && current !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (name.startsWith('getState_')) names.add(name);
    }
    current = Object.getPrototypeOf(current);
  }
  const out = {};
  const errors = {};
  for (const name of names) {
    try {
      const fn = object[name];
      if (typeof fn !== 'function') continue;
      out[name.slice('getState_'.length)] = __clean(fn.call(object), 0);
    } catch (error) {
      errors[name.slice('getState_'.length)] = __errorText(error);
    }
  }
  if (!Object.keys(out).length) {
    try {
      return __clean(object, 0);
    } catch (error) {
      return { __error: __errorText(error) };
    }
  }
  if (Object.keys(errors).length) out.__getStateErrors = errors;
  return out;
}

function __round(value, digits) {
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  const factor = 10 ** (digits === undefined ? 3 : digits);
  return Math.round(n * factor) / factor;
}

function __finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function __text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function __near(a, b, tolerance) {
  const x = __finite(a);
  const y = __finite(b);
  if (x === null || y === null) return x === y;
  return Math.abs(x - y) <= (tolerance === undefined ? 0.01 : tolerance);
}

function __canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(__canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => (
      JSON.stringify(key) + ':' + __canonical(value[key])
    )).join(',') + '}';
  }
  return JSON.stringify(value);
}

function __sameValue(left, right) {
  if (typeof left === 'number' || typeof right === 'number') return __near(left, right);
  if (left && typeof left === 'object' || right && typeof right === 'object') {
    return __canonical(left) === __canonical(right);
  }
  return left === right;
}

function __estimateTextWidth(content, fontSize) {
  const size = __finite(fontSize) || 15;
  let units = 0;
  for (const character of String(content || '')) {
    if (/[\\u2e80-\\u9fff\\uff00-\\uffef]/.test(character)) units += 1;
    else if (/\\s/.test(character)) units += 0.35;
    else units += 0.6;
  }
  return Math.max(12, units * size);
}

function __expandBox(box, amount) {
  if (!box) return null;
  const pad = __finite(amount) || 0;
  return {
    minX: box.minX - pad,
    minY: box.minY - pad,
    maxX: box.maxX + pad,
    maxY: box.maxY + pad
  };
}

function __pointBox(x, y, radius) {
  return { minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius };
}

function __segmentBox(x1, y1, x2, y2, padding) {
  return __expandBox({
    minX: Math.min(x1, x2),
    minY: Math.min(y1, y2),
    maxX: Math.max(x1, x2),
    maxY: Math.max(y1, y2)
  }, padding || 0);
}

function __schematicTextFrame(x, y, content, fontSize, extra) {
  const font = __finite(fontSize) === null ? 18 : __finite(fontSize);
  const width = __estimateTextWidth(content, font);
  const height = Math.max(14, font * 1.35);
  return __expandBox({
    minX: x,
    minY: y,
    maxX: x + width,
    maxY: y + height
  }, extra || 0);
}

function __pcbTextFrame(item, contentKey, extra) {
  const source = item || {};
  const x = __finite(source.X !== undefined ? source.X : source.x);
  const y = __finite(source.Y !== undefined ? source.Y : source.y);
  if (x === null || y === null) return null;
  const content = __text(
    source[contentKey] !== undefined ? source[contentKey]
      : source.Text !== undefined ? source.Text
        : source.Content !== undefined ? source.Content
          : source.text !== undefined ? source.text : source.content
  );
  const font = __finite(
    source.FontSize !== undefined ? source.FontSize
      : source.fontSize !== undefined ? source.fontSize : 30
  );
  const size = font === null ? 30 : font;
  const width = __estimateTextWidth(content, size);
  const height = Math.max(16, size * 1.35);
  const alignMode = __finite(source.AlignMode !== undefined ? source.AlignMode : source.alignMode);
  const mode = alignMode === null ? 3 : alignMode;
  let offsetX = 0;
  if (mode === 4 || mode === 5 || mode === 6) offsetX = -width / 2;
  else if (mode === 7 || mode === 8 || mode === 9) offsetX = -width;
  let offsetY = 0;
  if (mode === 1 || mode === 4 || mode === 7) offsetY = -height;
  else if (mode === 2 || mode === 5 || mode === 8) offsetY = -height / 2;
  const rotation = ((__finite(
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
  const bounds = __bounds(points);
  const expansion = Math.max(0, __finite(
    source.Expansion !== undefined ? source.Expansion
      : source.expansion !== undefined ? source.expansion : 0
  ) || 0);
  return __expandBox(bounds, (extra || 0) + expansion);
}

function __bounds(points) {
  if (!Array.isArray(points) || !points.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    const x = __finite(point && point[0]);
    const y = __finite(point && point[1]);
    if (x === null || y === null) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    minX: __round(minX),
    minY: __round(minY),
    maxX: __round(maxX),
    maxY: __round(maxY),
    width: __round(maxX - minX),
    height: __round(maxY - minY)
  };
}

function __polygonPoints(polygon) {
  const source = polygon && Array.isArray(polygon.polygon) ? polygon.polygon : polygon;
  if (!Array.isArray(source) || source.length < 4) return [];
  const nums = source.filter((value) => typeof value === 'number' && Number.isFinite(value));
  const points = [];
  for (let i = 0; i + 1 < nums.length; i += 2) points.push([nums[i], nums[i + 1]]);
  return points;
}

function __extractBoardBounds(polylines) {
  const outlines = (polylines || []).filter((item) => __finite(item && item.Layer) === 11);
  for (const item of outlines) {
    const polygon = item.Polygon || item.polygon;
    const bounds = __bounds(__polygonPoints(polygon));
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      return Object.assign({ source: 'layer-11-polyline', primitiveId: item.PrimitiveId || null }, bounds);
    }
  }
  return null;
}

function __rectInside(box, outer) {
  return Boolean(box && outer)
    && box.minX >= outer.minX
    && box.minY >= outer.minY
    && box.maxX <= outer.maxX
    && box.maxY <= outer.maxY;
}

function __pointInside(x, y, bounds) {
  return __finite(x) !== null && __finite(y) !== null && bounds
    && x >= bounds.minX && x <= bounds.maxX
    && y >= bounds.minY && y <= bounds.maxY;
}

function __boundsEqual(left, right, tolerance) {
  if (!left || !right) return false;
  return ['minX', 'minY', 'maxX', 'maxY'].every((key) => __near(left[key], right[key], tolerance || 0.02));
}

function __titleValue(titleBlock, key) {
  const entry = titleBlock && titleBlock[key];
  if (entry && typeof entry === 'object') return __finite(entry.value);
  return __finite(entry);
}

function __pageGeometry(page) {
  const block = page && page.titleBlockData || {};
  const width = __titleValue(block, 'Width');
  const height = __titleValue(block, 'Height');
  if (width === null || height === null || width <= 0 || height <= 0) return null;
  return { minX: 0, minY: 0, maxX: width, maxY: height, width, height };
}

function __projectId(info) {
  return __text(info && (info.uuid || info.projectId || info.id || info.projectUuid));
}

async function __openDocument(uuid) {
  const opened = await eda.dmt_EditorControl.openDocument(uuid);
  if (typeof eda.dmt_EditorControl.waitForDocumentReady === 'function') {
    const ready = await eda.dmt_EditorControl.waitForDocumentReady(uuid, 30000);
    if (ready !== true) throw new Error('文档未在超时时间内就绪: ' + uuid);
  } else {
    await __sleep(1000);
  }
  await __sleep(150);
  return opened;
}

async function __getAll(fn, attempts) {
  let lastError = null;
  const max = attempts || 3;
  for (let i = 0; i < max; i += 1) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined) return value;
      lastError = new Error('接口返回空值');
    } catch (error) {
      lastError = error;
    }
    if (i + 1 < max) await __sleep(350);
  }
  throw lastError || new Error('接口返回空值');
}

function __sourceError(result, label) {
  if (!result || typeof result !== 'object') throw new Error(label + ' 返回结构未知');
  if (result.ok !== true) {
    const error = result.error || {};
    throw new Error(label + ' 失败: ' + (error.code || 'SOURCE_ERROR') + (error.message ? ' - ' + error.message : ''));
  }
  return result.value;
}

function __identity(params) {
  return {
    projectId: params.projectId,
    schematicName: params.schematicName,
    pageName: params.pageName
  };
}

const __targetKeys = {
  string: ['PrimitiveId', 'Layer', 'X', 'Y', 'Text', 'FontFamily', 'FontSize', 'LineWidth', 'AlignMode', 'Rotation', 'Reverse', 'Expansion', 'Mirror', 'PrimitiveLock'],
  component: ['PrimitiveId', 'Layer', 'X', 'Y', 'Rotation', 'PrimitiveLock', 'AddIntoBom', 'Designator', 'Name', 'UniqueId', 'Manufacturer', 'ManufacturerId', 'Supplier', 'SupplierId', 'OtherProperty'],
  line: ['PrimitiveId', 'Net', 'Layer', 'StartX', 'StartY', 'EndX', 'EndY', 'LineWidth', 'PrimitiveLock'],
  via: ['PrimitiveId', 'Net', 'X', 'Y', 'HoleDiameter', 'Diameter', 'ViaType', 'DesignRuleBlindViaName', 'SolderMaskExpansion', 'PrimitiveLock']
};

function __mismatches(expected, actual, keys) {
  const out = [];
  for (const key of keys) {
    if (!__sameValue(expected && expected[key], actual && actual[key])) {
      out.push({
        key,
        expected: expected && expected[key],
        actual: actual && actual[key]
      });
    }
  }
  return out;
}

function __pcbObject(kind, object) {
  const state = __state(object);
  if (!state || typeof state !== 'object') return null;
  return state;
}

function __stateObjectMap(kind, object) {
  const state = __state(object);
  if (!state || typeof state !== 'object') throw new Error('PCB ' + kind + ' get 返回空值');
  return state;
}

let __schematicInfo = null;
let __schematicPages = null;
let __pcbInfo = null;
let __projectInfo = null;
let __liveProjectId = null;
let __contextError = null;

async function __loadContext() {
  if (__schematicPages || __contextError) return;
  try {
    await eda.dmt_Project.waitForReady(__projectPath, 60000);
    __projectInfo = await __getAll(() => eda.dmt_Project.getCurrentProjectInfo(), 5);
    __liveProjectId = __projectId(__projectInfo);
    __schematicInfo = await __getAll(() => eda.dmt_Schematic.getAllSchematicsInfo(), 3);
    __schematicPages = await __getAll(() => eda.dmt_Schematic.getAllSchematicPagesInfo(), 3);
    const pcbs = await __getAll(() => eda.dmt_Pcb.getAllPcbsInfo(), 3);
    __pcbInfo = Array.isArray(pcbs) && pcbs.length ? pcbs[0] : null;
  } catch (error) {
    __contextError = error;
  }
}

function __findSchematicPage(params) {
  const schMap = new Map((__schematicInfo || []).map((item) => [String(item.uuid), __text(item.name)]));
  return (__schematicPages || []).find((page) => {
    const schematicName = schMap.get(String(page.parentSchematicUuid || ''));
    return __text(page.name) === __text(params.pageName)
      && __text(schematicName) === __text(params.schematicName);
  }) || null;
}

function __baselinePage(params) {
  const pages = __baseline && __baseline.schematic && __baseline.schematic.pages || [];
  return pages.find((page) => (
    __text(page.schematicName) === __text(params.schematicName)
    && __text(page.name) === __text(params.pageName)
  )) || null;
}

async function __readPcbState(kind, primitiveId) {
  let object;
  if (kind === 'string') object = await eda.pcb_PrimitiveString.get(primitiveId);
  else if (kind === 'component') object = await eda.pcb_PrimitiveComponent.get(primitiveId);
  else if (kind === 'line') object = await eda.pcb_PrimitiveLine.get(primitiveId);
  else if (kind === 'via') object = await eda.pcb_PrimitiveVia.get(primitiveId);
  else throw new Error('未知 PCB 图元类型: ' + kind);
  if (!object) throw new Error('PCB ' + kind + ' 不存在: ' + primitiveId);
  return __stateObjectMap(kind, object);
}

async function __liveBoardBounds() {
  if (!__pcbInfo || !__pcbInfo.uuid) throw new Error('工程中没有可用 PCB 文档');
  await __openDocument(__pcbInfo.uuid);
  const objects = await __getAll(() => eda.pcb_PrimitivePolyline.getAll(), 3);
  const states = (Array.isArray(objects) ? objects : []).map((item) => __state(item));
  return __extractBoardBounds(states);
}

async function __preflightAction(action) {
  await __loadContext();
  if (__contextError) throw __contextError;
  const p = action.params || {};
  const expectedProjectId = __text(__baseline.projectId);
  if (!__liveProjectId || __liveProjectId !== expectedProjectId) {
    throw new Error('工程 projectId 与基线不一致: ' + __liveProjectId + ' != ' + expectedProjectId);
  }

  if (action.type === 'sch.add_text' || action.type === 'sch.update_component_attribute') {
    const expectedPage = __baselinePage(p);
    if (!expectedPage) throw new Error('基线中不存在目标原理图页面');
    const page = __findSchematicPage(p);
    if (!page) throw new Error('实时工程中不存在目标原理图页面');
    if (expectedPage.uuid && String(page.uuid) !== String(expectedPage.uuid)) {
      throw new Error('原理图页面 UUID 已变化');
    }
    await __openDocument(page.uuid);
    const liveGeometry = __pageGeometry(page);
    if (!liveGeometry) throw new Error('实时页面缺少有效几何边界');
    if (expectedPage.geometry && !__boundsEqual(liveGeometry, expectedPage.geometry, 0.02)) {
      throw new Error('实时原理图页面边界与基线不一致');
    }
    if (action.type === 'sch.add_text') {
      if (!__pointInside(p.x, p.y, liveGeometry)) throw new Error('目标坐标超出实时页面边界');
      const frame = __schematicTextFrame(p.x, p.y, p.text, 18, 0);
      if (!__rectInside(frame, liveGeometry)) throw new Error('原理图文本实际边界超出实时页面');
      const texts = await __getAll(() => eda.sch_PrimitiveText.getAll(), 3);
      const states = (Array.isArray(texts) ? texts : []).map((item) => __state(item));
      const duplicate = states.find((item) => __text(item.Content) === __text(p.text));
      if (duplicate) throw new Error('目标页面已存在相同文本，计划可能已过期');
      return {
        ok: true,
        evidence: {
          liveProjectId: __liveProjectId,
          pageUuid: page.uuid,
          pageGeometry: liveGeometry,
          textFrame: frame,
          duplicateTextFound: false
        }
      };
    }

    const sourceResult = await eda.sch_SourcePrimitiveComponent.get(Object.assign({
      primitiveId: p.primitiveId
    }, __identity(p)));
    const detail = __sourceError(sourceResult, 'SCH_SourcePrimitiveComponent.get');
    const attrs = await __getAll(() => eda.sch_PrimitiveAttribute.getAll(), 3);
    const attrStates = (Array.isArray(attrs) ? attrs : []).map((item) => __state(item));
    const liveAttr = attrStates.find((item) => (
      __text(item.ParentPrimitiveId) === __text(p.primitiveId)
      && __text(item.Key) === __text(p.key)
    )) || null;
    if (!liveAttr) throw new Error('目标器件属性在实时页面中不存在');
    const expectedAttr = expectedPage.attributes && expectedPage.attributes.find((item) => (
      __text(item.ParentPrimitiveId) === __text(p.primitiveId)
      && __text(item.Key) === __text(p.key)
    )) || null;
    if (!expectedAttr) throw new Error('基线中缺少目标器件属性');
    const expectedValue = expectedAttr.Value;
    const liveValue = detail && detail.properties ? detail.properties[p.key] : undefined;
    if (!__sameValue(expectedValue, liveValue)) {
      throw new Error('实时属性值与基线不一致');
    }
    const attrMismatch = __mismatches(expectedAttr, liveAttr, [
      'KeyVisible', 'ValueVisible', 'X', 'Y', 'Rotation'
    ]);
    if (attrMismatch.length) throw new Error('实时属性显示或位置与基线不一致: ' + JSON.stringify(attrMismatch));
    const geometryChanged = ['x', 'y', 'rotation', 'valueVisible', 'keyVisible']
      .some((key) => Object.prototype.hasOwnProperty.call(p, key));
    const finalAttribute = Object.assign({}, liveAttr, {
      KeyVisible: p.keyVisible !== undefined ? p.keyVisible : liveAttr.KeyVisible,
      ValueVisible: p.valueVisible !== undefined ? p.valueVisible : liveAttr.ValueVisible,
      X: p.x !== undefined ? p.x : liveAttr.X,
      Y: p.y !== undefined ? p.y : liveAttr.Y,
      Rotation: p.rotation !== undefined ? p.rotation : liveAttr.Rotation
    });
    const finalValue = p.value !== undefined ? p.value : liveValue;
    const finalContent = [
      finalAttribute.KeyVisible ? p.key : '',
      finalAttribute.ValueVisible ? finalValue : ''
    ].filter(Boolean).join(':');
    const finalX = __finite(finalAttribute.X);
    const finalY = __finite(finalAttribute.Y);
    const hasFinalCoordinates = finalX !== null && finalY !== null;
    let finalFrame = null;
    let geometryCheck = null;
    if (geometryChanged) {
      const explicitPositionChange = Object.prototype.hasOwnProperty.call(p, 'x')
        || Object.prototype.hasOwnProperty.call(p, 'y');
      if ((explicitPositionChange || finalContent) && !hasFinalCoordinates) {
        throw new Error('修改后的属性缺少可用 X/Y 坐标，无法确认最终几何位置');
      }
      geometryCheck = {
        requested: true,
        hasCoordinates: hasFinalCoordinates,
        visibleContent: finalContent || null,
        pointChecked: false,
        frameChecked: false
      };
      if (hasFinalCoordinates) {
        if (!__pointInside(finalX, finalY, liveGeometry)) {
          throw new Error('修改后的属性坐标超出实时页面边界');
        }
        geometryCheck.pointChecked = true;
        if (finalContent) {
          finalFrame = __schematicTextFrame(finalX, finalY, finalContent, 15, 4);
          if (!finalFrame || !__rectInside(finalFrame, liveGeometry)) {
            throw new Error('修改后的属性文本实际边界超出实时页面');
          }
          geometryCheck.frameChecked = true;
        }
      }
    }
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pageUuid: page.uuid,
        sourceDetail: detail,
        attribute: liveAttr,
        finalAttribute,
        finalFrame,
        geometryCheck,
        baselineMatches: true
      }
    };
  }

  if (!__pcbInfo || !__pcbInfo.uuid) throw new Error('工程中没有可用 PCB 文档');
  if (__baseline.pcb && __baseline.pcb.info && __baseline.pcb.info.uuid
    && String(__baseline.pcb.info.uuid) !== String(__pcbInfo.uuid)) {
    throw new Error('PCB 文档 UUID 已变化');
  }
  const liveBounds = await __liveBoardBounds();
  if (!liveBounds) throw new Error('实时 PCB 未解析到有效板框');
  if (__baseline.pcb && __baseline.pcb.boardBounds
    && !__boundsEqual(liveBounds, __baseline.pcb.boardBounds, 0.02)) {
    throw new Error('实时 PCB 板框与基线不一致');
  }

  if (action.type === 'pcb.create_string') {
    const frame = __pcbTextFrame(p, 'text', 0);
    if (!__rectInside(frame, liveBounds)) throw new Error('待创建丝印实际文本框超出实时板框');
    const objects = await __getAll(() => eda.pcb_PrimitiveString.getAll(), 3);
    const states = (Array.isArray(objects) ? objects : []).map((item) => __state(item));
    const duplicate = states.find((item) => __text(item.Text) === __text(p.text));
    if (duplicate) throw new Error('PCB 已存在相同板级丝印文本，计划可能已过期');
    return {
      ok: true,
      evidence: { liveProjectId: __liveProjectId, pcbUuid: __pcbInfo.uuid, boardBounds: liveBounds, textFrame: frame }
    };
  }

  if (action.type === 'pcb.modify_string') {
    const live = await __readPcbState('string', p.primitiveId);
    const expected = __baseline.pcb.strings.find((item) => __text(item.PrimitiveId) === __text(p.primitiveId));
    if (!expected) throw new Error('基线中不存在目标 PCB 丝印');
    const mismatch = __mismatches(expected, live, __targetKeys.string);
    if (mismatch.length) throw new Error('目标 PCB 丝印已变化: ' + JSON.stringify(mismatch));
    const final = Object.assign({}, live, {
      Layer: p.layer !== undefined ? p.layer : live.Layer,
      X: p.x !== undefined ? p.x : live.X,
      Y: p.y !== undefined ? p.y : live.Y,
      Text: p.text !== undefined ? p.text : live.Text,
      FontFamily: p.fontFamily !== undefined ? p.fontFamily : live.FontFamily,
      FontSize: p.fontSize !== undefined ? p.fontSize : live.FontSize,
      LineWidth: p.lineWidth !== undefined ? p.lineWidth : live.LineWidth,
      AlignMode: p.alignMode !== undefined ? p.alignMode : live.AlignMode,
      Rotation: p.rotation !== undefined ? p.rotation : live.Rotation,
      Reverse: p.reverse !== undefined ? p.reverse : live.Reverse,
      Expansion: p.expansion !== undefined ? p.expansion : live.Expansion,
      Mirror: p.mirror !== undefined ? p.mirror : live.Mirror
    });
    if (!__rectInside(__pcbTextFrame(final, 'Text', 0), liveBounds)) {
      throw new Error('修改后的丝印实际文本框超出实时板框');
    }
    return {
      ok: true,
      evidence: { liveProjectId: __liveProjectId, pcbUuid: __pcbInfo.uuid, boardBounds: liveBounds, target: live, final }
    };
  }

  if (action.type === 'pcb.modify_component') {
    const live = await __readPcbState('component', p.primitiveId);
    const expected = __baseline.pcb.components.find((item) => __text(item.PrimitiveId) === __text(p.primitiveId));
    if (!expected) throw new Error('基线中不存在目标 PCB 器件');
    const mismatch = __mismatches(expected, live, __targetKeys.component);
    if (mismatch.length) throw new Error('目标 PCB 器件已变化: ' + JSON.stringify(mismatch));
    const finalX = p.x !== undefined ? p.x : live.X;
    const finalY = p.y !== undefined ? p.y : live.Y;
    if (!__pointInside(finalX, finalY, liveBounds)) throw new Error('修改后的器件中心超出实时板框');
    return {
      ok: true,
      evidence: { liveProjectId: __liveProjectId, pcbUuid: __pcbInfo.uuid, boardBounds: liveBounds, target: live }
    };
  }

  if (action.type === 'pcb.modify_line') {
    const live = await __readPcbState('line', p.primitiveId);
    const expected = __baseline.pcb.lines.find((item) => __text(item.PrimitiveId) === __text(p.primitiveId));
    if (!expected) throw new Error('基线中不存在目标 PCB 走线');
    const mismatch = __mismatches(expected, live, __targetKeys.line);
    if (mismatch.length) throw new Error('目标 PCB 走线已变化: ' + JSON.stringify(mismatch));
    const finalStartX = p.startX !== undefined ? p.startX : live.StartX;
    const finalStartY = p.startY !== undefined ? p.startY : live.StartY;
    const finalEndX = p.endX !== undefined ? p.endX : live.EndX;
    const finalEndY = p.endY !== undefined ? p.endY : live.EndY;
    if (!__pointInside(finalStartX, finalStartY, liveBounds)
      || !__pointInside(finalEndX, finalEndY, liveBounds)) {
      throw new Error('修改后的走线端点超出实时板框');
    }
    return {
      ok: true,
      evidence: { liveProjectId: __liveProjectId, pcbUuid: __pcbInfo.uuid, boardBounds: liveBounds, target: live }
    };
  }

  if (action.type === 'pcb.create_via') {
    if (!(p.diameter > p.holeDiameter)) throw new Error('过孔外径必须大于孔径');
    const frame = __pointBox(p.x, p.y, p.diameter / 2);
    if (!__rectInside(frame, liveBounds)) throw new Error('待创建过孔外缘超出实时板框');
    return {
      ok: true,
      evidence: { liveProjectId: __liveProjectId, pcbUuid: __pcbInfo.uuid, boardBounds: liveBounds, viaFrame: frame }
    };
  }

  if (action.type === 'pcb.create_line') {
    if (!__pointInside(p.startX, p.startY, liveBounds)
      || !__pointInside(p.endX, p.endY, liveBounds)) {
      throw new Error('待创建走线端点超出实时板框');
    }
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pcbUuid: __pcbInfo.uuid,
        boardBounds: liveBounds,
        segmentBounds: __segmentBox(p.startX, p.startY, p.endX, p.endY, p.lineWidth / 2)
      }
    };
  }

  throw new Error('不支持的实时动作: ' + action.type);
}

function __pcbFieldsFromParams(p, allowed) {
  const out = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(p, key)) out[key] = p[key];
  }
  return out;
}

function __schematicReadbackState(states, id, expected) {
  const state = (states || []).find((item) => __text(item.PrimitiveId) === __text(id));
  if (!state) return { ok: false, error: '回读未找到图元 ' + id, state: null };
  const mismatch = [];
  if (__text(state.Content) !== __text(expected.text)) mismatch.push('Content');
  if (!__near(state.X, expected.x)) mismatch.push('X');
  if (!__near(state.Y, expected.y)) mismatch.push('Y');
  if (expected.rotation !== undefined && !__near(state.Rotation, expected.rotation)) mismatch.push('Rotation');
  return { ok: mismatch.length === 0, mismatch, state };
}

async function __executeAction(action, precheck) {
  const started = Date.now();
  const result = {
    id: action.id,
    type: action.type,
    skipped: false,
    precheck,
    before: precheck && precheck.evidence ? (precheck.evidence.target || precheck.evidence.attribute || precheck.evidence.sourceDetail || null) : null,
    params: action.params,
    returnValue: null,
    after: null,
    readbackValid: false,
    mutated: false,
    modifiedScopes: [],
    persisted: null,
    failureStage: null,
    error: null,
    elapsedMs: 0
  };
  const p = action.params || {};
  try {
    if (action.type === 'sch.add_text') {
      const page = __findSchematicPage(p);
      await __openDocument(page.uuid);
      const raw = await eda.sch_SourcePrimitiveText.add(p);
      result.returnValue = __clean(raw, 0);
      const value = __sourceError(raw, 'SCH_SourcePrimitiveText.add');
      result.mutated = true;
      result.modifiedScopes = ['schematic'];
      const primitiveId = value && (value.primitiveId || value.PrimitiveId || value);
      if (!__text(primitiveId)) throw new Error('SCH_SourcePrimitiveText.add 未返回 primitiveId');
      await __sleep(300);
      await __openDocument(page.uuid);
      const texts = await __getAll(() => eda.sch_PrimitiveText.getAll(), 3);
      const states = (Array.isArray(texts) ? texts : []).map((item) => __state(item));
      const readback = __schematicReadbackState(states, primitiveId, p);
      result.after = readback.state;
      result.readbackValid = readback.ok;
      if (!readback.ok) {
        throw new Error('原理图文本回读不匹配: ' + (readback.error || (readback.mismatch || []).join(',')));
      }
    } else if (action.type === 'sch.update_component_attribute') {
      const page = __findSchematicPage(p);
      await __openDocument(page.uuid);
      const identity = __identity(p);
      const returnValue = { update: null, updateAttribute: null };
      if (Object.prototype.hasOwnProperty.call(p, 'value')) {
        const updateParams = Object.assign({}, identity, {
          primitiveId: p.primitiveId,
          properties: { [p.key]: p.value }
        });
        returnValue.update = __clean(await eda.sch_SourcePrimitiveComponent.update(updateParams), 0);
        __sourceError(returnValue.update, 'SCH_SourcePrimitiveComponent.update');
        result.mutated = true;
        if (!result.modifiedScopes.includes('schematic')) result.modifiedScopes.push('schematic');
      }
      const attrParams = {};
      for (const key of ['valueVisible', 'keyVisible', 'x', 'y', 'rotation']) {
        if (Object.prototype.hasOwnProperty.call(p, key)) attrParams[key] = p[key];
      }
      if (Object.keys(attrParams).length) {
        const updateAttributeParams = Object.assign({}, identity, {
          primitiveId: p.primitiveId,
          key: p.key
        }, attrParams);
        returnValue.updateAttribute = __clean(
          await eda.sch_SourcePrimitiveComponent.updateAttribute(updateAttributeParams),
          0
        );
        __sourceError(returnValue.updateAttribute, 'SCH_SourcePrimitiveComponent.updateAttribute');
        result.mutated = true;
        if (!result.modifiedScopes.includes('schematic')) result.modifiedScopes.push('schematic');
      }
      result.returnValue = returnValue;
      await __sleep(300);
      await __openDocument(page.uuid);
      const source = await eda.sch_SourcePrimitiveComponent.get(Object.assign({
        primitiveId: p.primitiveId
      }, identity));
      const detail = __sourceError(source, 'SCH_SourcePrimitiveComponent.get');
      const attrs = await __getAll(() => eda.sch_PrimitiveAttribute.getAll(), 3);
      const attrStates = (Array.isArray(attrs) ? attrs : []).map((item) => __state(item));
      const attr = attrStates.find((item) => (
        __text(item.ParentPrimitiveId) === __text(p.primitiveId)
        && __text(item.Key) === __text(p.key)
      )) || null;
      result.after = { source: detail, attribute: attr };
      const mismatch = [];
      if (Object.prototype.hasOwnProperty.call(p, 'value')) {
        const actualValue = detail && detail.properties ? detail.properties[p.key] : undefined;
        if (!__sameValue(p.value, actualValue)) mismatch.push('properties.' + p.key);
      }
      if (attrParams && Object.keys(attrParams).length) {
        if (!attr) mismatch.push('attribute');
        else {
          for (const [key, expectedValue] of Object.entries(attrParams)) {
            const stateKey = key === 'valueVisible' ? 'ValueVisible'
              : key === 'keyVisible' ? 'KeyVisible'
                : key === 'x' ? 'X'
                  : key === 'y' ? 'Y' : 'Rotation';
            if (!__sameValue(expectedValue, attr[stateKey])) mismatch.push(stateKey);
          }
        }
      }
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('器件属性回读不匹配: ' + mismatch.join(', '));
    } else if (action.type === 'pcb.create_string') {
      await __openDocument(__pcbInfo.uuid);
      const object = await eda.pcb_PrimitiveString.create(
        p.layer, p.x, p.y, p.text, p.fontFamily, p.fontSize, p.lineWidth,
        p.alignMode, p.rotation, p.reverse, p.expansion, p.mirror, p.primitiveLock
      );
      if (!object) throw new Error('PCB_PrimitiveString.create 返回 undefined');
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      const first = __state(object);
      const id = first.PrimitiveId;
      if (!__text(id)) throw new Error('PCB_PrimitiveString.create 未返回图元 ID');
      result.returnValue = { primitiveId: id, object: first };
      await __sleep(250);
      const after = await __readPcbState('string', id);
      result.after = after;
      const expected = {
        Layer: p.layer, X: p.x, Y: p.y, Text: p.text, FontFamily: p.fontFamily,
        FontSize: p.fontSize, LineWidth: p.lineWidth, AlignMode: p.alignMode,
        Rotation: p.rotation, Reverse: p.reverse, Expansion: p.expansion,
        Mirror: p.mirror, PrimitiveLock: p.primitiveLock
      };
      const mismatch = __mismatches(expected, after, Object.keys(expected));
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('新建 PCB 丝印回读不匹配: ' + JSON.stringify(mismatch));
    } else if (action.type === 'pcb.modify_string') {
      await __openDocument(__pcbInfo.uuid);
      const props = __pcbFieldsFromParams(p, [
        'layer', 'x', 'y', 'text', 'fontFamily', 'fontSize', 'lineWidth',
        'alignMode', 'rotation', 'reverse', 'expansion', 'mirror', 'primitiveLock'
      ]);
      const modified = await eda.pcb_PrimitiveString.modify(p.primitiveId, props);
      if (!modified) throw new Error('PCB_PrimitiveString.modify 返回 undefined');
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      result.returnValue = { primitiveId: p.primitiveId, object: __state(modified) };
      await __sleep(250);
      const after = await __readPcbState('string', p.primitiveId);
      result.after = after;
      const stateMap = {
        layer: 'Layer', x: 'X', y: 'Y', text: 'Text', fontFamily: 'FontFamily',
        fontSize: 'FontSize', lineWidth: 'LineWidth', alignMode: 'AlignMode',
        rotation: 'Rotation', reverse: 'Reverse', expansion: 'Expansion',
        mirror: 'Mirror', primitiveLock: 'PrimitiveLock'
      };
      const mismatch = Object.entries(props).filter(([key, expected]) => (
        !__sameValue(expected, after[stateMap[key]])
      )).map(([key]) => stateMap[key]);
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('修改 PCB 丝印回读不匹配: ' + mismatch.join(', '));
    } else if (action.type === 'pcb.modify_component') {
      await __openDocument(__pcbInfo.uuid);
      const props = __pcbFieldsFromParams(p, [
        'layer', 'x', 'y', 'rotation', 'primitiveLock', 'addIntoBom',
        'designator', 'name', 'uniqueId', 'manufacturer', 'manufacturerId',
        'supplier', 'supplierId', 'otherProperty'
      ]);
      const modified = await eda.pcb_PrimitiveComponent.modify(p.primitiveId, props);
      if (!modified) throw new Error('PCB_PrimitiveComponent.modify 返回 undefined');
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      result.returnValue = { primitiveId: p.primitiveId, object: __state(modified) };
      await __sleep(250);
      const after = await __readPcbState('component', p.primitiveId);
      result.after = after;
      const stateMap = {
        layer: 'Layer', x: 'X', y: 'Y', rotation: 'Rotation',
        primitiveLock: 'PrimitiveLock', addIntoBom: 'AddIntoBom',
        designator: 'Designator', name: 'Name', uniqueId: 'UniqueId',
        manufacturer: 'Manufacturer', manufacturerId: 'ManufacturerId',
        supplier: 'Supplier', supplierId: 'SupplierId', otherProperty: 'OtherProperty'
      };
      const mismatch = Object.entries(props).filter(([key, expected]) => (
        !__sameValue(expected, after[stateMap[key]])
      )).map(([key]) => stateMap[key]);
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('修改 PCB 器件回读不匹配: ' + mismatch.join(', '));
    } else if (action.type === 'pcb.modify_line') {
      await __openDocument(__pcbInfo.uuid);
      const props = __pcbFieldsFromParams(p, [
        'net', 'layer', 'startX', 'startY', 'endX', 'endY', 'lineWidth', 'primitiveLock'
      ]);
      const modified = await eda.pcb_PrimitiveLine.modify(p.primitiveId, props);
      if (!modified) throw new Error('PCB_PrimitiveLine.modify 返回 undefined');
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      result.returnValue = { primitiveId: p.primitiveId, object: __state(modified) };
      await __sleep(250);
      const after = await __readPcbState('line', p.primitiveId);
      result.after = after;
      const stateMap = {
        net: 'Net', layer: 'Layer', startX: 'StartX', startY: 'StartY',
        endX: 'EndX', endY: 'EndY', lineWidth: 'LineWidth', primitiveLock: 'PrimitiveLock'
      };
      const mismatch = Object.entries(props).filter(([key, expected]) => (
        !__sameValue(expected, after[stateMap[key]])
      )).map(([key]) => stateMap[key]);
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('修改 PCB 走线回读不匹配: ' + mismatch.join(', '));
    } else if (action.type === 'pcb.create_via') {
      await __openDocument(__pcbInfo.uuid);
      const object = await eda.pcb_PrimitiveVia.create(
        p.net, p.x, p.y, p.holeDiameter, p.diameter, p.viaType,
        p.designRuleBlindViaName, p.solderMaskExpansion, p.primitiveLock
      );
      if (!object) throw new Error('PCB_PrimitiveVia.create 返回 undefined');
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      const first = __state(object);
      const id = first.PrimitiveId;
      if (!__text(id)) throw new Error('PCB_PrimitiveVia.create 未返回图元 ID');
      result.returnValue = { primitiveId: id, object: first };
      await __sleep(250);
      const after = await __readPcbState('via', id);
      result.after = after;
      const expected = {
        Net: p.net, X: p.x, Y: p.y, HoleDiameter: p.holeDiameter, Diameter: p.diameter,
        ViaType: p.viaType, DesignRuleBlindViaName: p.designRuleBlindViaName,
        SolderMaskExpansion: p.solderMaskExpansion, PrimitiveLock: p.primitiveLock
      };
      const mismatch = __mismatches(expected, after, Object.keys(expected));
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('新建过孔回读不匹配: ' + JSON.stringify(mismatch));
    } else if (action.type === 'pcb.create_line') {
      await __openDocument(__pcbInfo.uuid);
      const object = await eda.pcb_PrimitiveLine.create(
        p.net, p.layer, p.startX, p.startY, p.endX, p.endY, p.lineWidth, p.primitiveLock
      );
      if (!object) throw new Error('PCB_PrimitiveLine.create 返回 undefined');
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      const first = __state(object);
      const id = first.PrimitiveId;
      if (!__text(id)) throw new Error('PCB_PrimitiveLine.create 未返回图元 ID');
      result.returnValue = { primitiveId: id, object: first };
      await __sleep(250);
      const after = await __readPcbState('line', id);
      result.after = after;
      const expected = {
        Net: p.net, Layer: p.layer, StartX: p.startX, StartY: p.startY,
        EndX: p.endX, EndY: p.endY, LineWidth: p.lineWidth, PrimitiveLock: p.primitiveLock
      };
      const mismatch = __mismatches(expected, after, Object.keys(expected));
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('新建走线回读不匹配: ' + JSON.stringify(mismatch));
    } else {
      throw new Error('不支持的实时动作: ' + action.type);
    }
    result.elapsedMs = Date.now() - started;
    return result;
  } catch (error) {
    result.error = __errorText(error);
    result.elapsedMs = Date.now() - started;
    return result;
  }
}

let __lastSchematicPageUuid = null;
let __touchedSchematic = false;
let __touchedPcb = false;

async function __saveTouched() {
  const saves = [];
  let saveError = null;
  if (__touchedSchematic && __lastSchematicPageUuid) {
    try {
      await __openDocument(__lastSchematicPageUuid);
      const raw = await eda.sch_Document.save();
      const item = { scope: 'schematic', attempted: true, ok: raw === true, raw };
      saves.push(item);
      if (raw !== true) saveError = '原理图保存返回 false';
    } catch (error) {
      const item = { scope: 'schematic', attempted: true, ok: false, raw: null, error: __errorText(error) };
      saves.push(item);
      if (!saveError) saveError = '原理图保存失败: ' + item.error;
    }
  }
  if (__touchedPcb && __pcbInfo && __pcbInfo.uuid) {
    try {
      await __openDocument(__pcbInfo.uuid);
      const raw = await eda.pcb_Document.save();
      const item = { scope: 'pcb', attempted: true, ok: raw === true, raw };
      saves.push(item);
      if (raw !== true && !saveError) saveError = 'PCB 保存返回 false';
    } catch (error) {
      const item = { scope: 'pcb', attempted: true, ok: false, raw: null, error: __errorText(error) };
      saves.push(item);
      if (!saveError) saveError = 'PCB 保存失败: ' + item.error;
    }
  }
  return { saves, saveError };
}

function __annotateSaveResults(actionResults, saveState) {
  const byScope = new Map((saveState.saves || []).map((item) => [item.scope, item]));
  for (const action of actionResults) {
    const scopes = Array.isArray(action.modifiedScopes) ? action.modifiedScopes : [];
    if (!scopes.length) continue;
    const items = scopes.map((scope) => byScope.get(scope) || {
      scope,
      attempted: false,
      ok: false,
      raw: null,
      error: '缺少对应文档保存记录'
    });
    const ok = items.every((item) => item.ok === true);
    action.persisted = ok;
    action.save = {
      required: true,
      ok,
      items
    };
    if (!ok) {
      const detail = items
        .filter((item) => !item.ok)
        .map((item) => item.scope + (item.error ? ' - ' + item.error : ''))
        .join('；');
      action.failureStage = action.failureStage || 'save';
      if (!action.error) action.error = '文档保存失败: ' + detail;
      else action.save.error = detail;
    }
  }
}

try {
  const actionResults = (__plan.actions || []).map((action) => ({
    id: action.id,
    type: action.type,
    skipped: false,
    precheck: { ok: false, evidence: null, error: null },
    before: null,
    params: action.params,
    returnValue: null,
    after: null,
    readbackValid: false,
    mutated: false,
    modifiedScopes: [],
    persisted: null,
    failureStage: null,
    error: null,
    elapsedMs: 0
  }));

  let preflightFailure = null;
  for (let i = 0; i < (__plan.actions || []).length; i += 1) {
    const action = __plan.actions[i];
    const started = Date.now();
    try {
      const precheck = await __preflightAction(action);
      actionResults[i].precheck = precheck;
    } catch (error) {
      actionResults[i].precheck = {
        ok: false,
        evidence: null,
        error: __errorText(error),
        elapsedMs: Date.now() - started
      };
      actionResults[i].error = '实时前置复核失败: ' + actionResults[i].precheck.error;
      preflightFailure = '动作 ' + action.id + ' 实时前置复核失败: ' + actionResults[i].precheck.error;
      break;
    }
  }

  if (preflightFailure) {
    for (const item of actionResults) {
      if (!item.error && item.precheck && item.precheck.ok === false) {
        item.skipped = true;
        item.error = '前序动作实时前置复核失败，未执行任何修改';
      }
    }
    return {
      ok: false,
      phase: 'preflight',
      projectId: __liveProjectId,
      actions: actionResults,
      saves: [],
      error: preflightFailure,
      elapsedMs: Date.now() - __started
    };
  }

  let actionFailure = null;
  for (let i = 0; i < (__plan.actions || []).length; i += 1) {
    const action = __plan.actions[i];
    if (actionFailure) {
      actionResults[i].skipped = true;
      actionResults[i].error = '前序动作失败，已停止后续修改';
      continue;
    }
    const executed = await __executeAction(action, actionResults[i].precheck);
    actionResults[i] = executed;
    if (executed.mutated === true) {
      if ((executed.modifiedScopes || []).includes('schematic')) {
        const page = __findSchematicPage(action.params);
        if (page) __lastSchematicPageUuid = page.uuid;
        __touchedSchematic = true;
      }
      if ((executed.modifiedScopes || []).includes('pcb')) {
        __touchedPcb = true;
      }
    }
    if (!executed.readbackValid || executed.error) {
      executed.failureStage = executed.failureStage || 'execute';
      actionFailure = '动作 ' + action.id + ' 执行或回读失败: ' + (executed.error || '回读不一致');
    }
  }

  const saveState = await __saveTouched();
  __annotateSaveResults(actionResults, saveState);
  const ok = !actionFailure && !saveState.saveError;
  return {
    ok,
    phase: saveState.saveError ? 'save' : actionFailure ? 'execute' : 'complete',
    projectId: __liveProjectId,
    actions: actionResults,
    saves: saveState.saves,
    error: saveState.saveError || actionFailure || null,
    elapsedMs: Date.now() - __started
  };
} catch (error) {
  return {
    ok: false,
    phase: 'runtime',
    projectId: __liveProjectId,
    actions: [],
    saves: [],
    error: __errorText(error),
    elapsedMs: Date.now() - __started
  };
}
`;

function compactBaseline(snapshot, plan) {
  const pagesByKey = new Map();
  for (const action of plan.actions || []) {
    if (action.type !== 'sch.add_text' && action.type !== 'sch.update_component_attribute') continue;
    const p = action.params || {};
    const key = `${common.text(p.schematicName)}|${common.text(p.pageName)}`;
    const page = (snapshot.schematic && snapshot.schematic.pages || []).find((item) => (
      `${common.text(item.schematicName)}|${common.text(item.name)}` === key
    ));
    if (page) pagesByKey.set(key, page);
  }

  const pages = [...pagesByKey.values()].map((page) => ({
    name: page.name || null,
    uuid: page.uuid || null,
    schematicName: page.schematicName || null,
    geometry: page.geometry || null,
    parts: (page.parts || []).map((component) => ({
      PrimitiveId: component.PrimitiveId || null,
      Designator: component.Designator || null,
      OtherProperty: component.OtherProperty || {}
    })),
    attributes: (page.attributes || []).map((item) => ({
      PrimitiveId: item.PrimitiveId || null,
      ParentPrimitiveId: item.ParentPrimitiveId || null,
      Key: item.Key || null,
      Value: item.Value,
      KeyVisible: item.KeyVisible,
      ValueVisible: item.ValueVisible,
      X: item.X,
      Y: item.Y,
      Rotation: item.Rotation
    })),
    texts: (page.texts || []).map((item) => ({
      PrimitiveId: item.PrimitiveId || null,
      Content: item.Content,
      X: item.X,
      Y: item.Y,
      Rotation: item.Rotation
    }))
  }));

  const pcb = snapshot.pcb || {};
  return {
    projectId: snapshot.meta && snapshot.meta.project && snapshot.meta.project.projectId || null,
    schematic: { pages },
    pcb: {
      info: Array.isArray(pcb.pcbs) && pcb.pcbs.length ? pcb.pcbs[0] : null,
      boardBounds: pcb.boardBounds || null,
      strings: pcb.strings || [],
      components: pcb.components || [],
      lines: pcb.lines || [],
      vias: pcb.vias || []
    }
  };
}

function sessionSnapshot(context) {
  if (!context) return null;
  return {
    sessionId: context.sessionId,
    owned: context.owned,
    reused: context.reused,
    origin: context.origin,
    closed: context.closed,
    closeResult: context.closeResult
  };
}

function applyPlan(options) {
  const o = options || {};
  const startedAt = new Date();
  const plan = o.plan;
  const baselineSnapshot = o.baselineSnapshot;
  const validationErrors = planLib.validatePlan(plan, baselineSnapshot);
  if (!o.cliInfo) throw new Error('applyPlan 缺少 cliInfo');
  if (!o.projectInfo) throw new Error('applyPlan 缺少 projectInfo');
  if (validationErrors.length) {
    return {
      schema: APPLY_SCHEMA,
      ok: false,
      phase: 'validation',
      meta: {
        runId: o.runId || plan && plan.meta && plan.meta.runId || null,
        startedAt: jlc.localIso(startedAt),
        finishedAt: jlc.localIso(),
        elapsedMs: Date.now() - startedAt.getTime()
      },
      validationErrors,
      projectId: baselineSnapshot && baselineSnapshot.meta
        && baselineSnapshot.meta.project && baselineSnapshot.meta.project.projectId || null,
      actions: [],
      saves: [],
      summary: { actionCount: 0, executedCount: 0, readbackValidCount: 0, saveCount: 0 },
      error: validationErrors.join('；'),
      session: null
    };
  }

  let sessionContext = null;
  let raw = null;
  let invocationError = null;
  try {
    jlc.withProjectSession(o.cliInfo, o.projectInfo, (context) => {
      sessionContext = context;
      raw = jlc.invoke(o.cliInfo, context.sessionId, LIVE_APPLIER, {
        args: {
          projectPath: o.projectInfo.projectIndex,
          plan,
          baseline: compactBaseline(baselineSnapshot, plan)
        },
        timeout: o.timeout || 360000
      });
    }, {
      forceNew: true,
      serverTimeout: o.serverTimeout || 90000
    });
  } catch (error) {
    invocationError = jlc.errorText(error);
  }

  const finishedAt = new Date();
  const session = sessionSnapshot(sessionContext);
  if (invocationError || !raw) {
    return {
      schema: APPLY_SCHEMA,
      ok: false,
      phase: 'invoke',
      meta: {
        runId: o.runId || plan.meta && plan.meta.runId || null,
        startedAt: jlc.localIso(startedAt),
        finishedAt: jlc.localIso(finishedAt),
        elapsedMs: finishedAt.getTime() - startedAt.getTime()
      },
      validationErrors: [],
      projectId: baselineSnapshot.meta && baselineSnapshot.meta.project
        && baselineSnapshot.meta.project.projectId || null,
      actions: [],
      saves: [],
      summary: { actionCount: plan.actions.length, executedCount: 0, readbackValidCount: 0, saveCount: 0 },
      error: invocationError || 'CLI invoke 未返回结果',
      session
    };
  }

  const actions = Array.isArray(raw.actions) ? raw.actions : [];
  const saves = Array.isArray(raw.saves) ? raw.saves : [];
  return {
    schema: APPLY_SCHEMA,
    ok: raw.ok === true,
    phase: raw.phase || null,
    meta: {
      runId: o.runId || plan.meta && plan.meta.runId || null,
      startedAt: jlc.localIso(startedAt),
      finishedAt: jlc.localIso(finishedAt),
      elapsedMs: raw.elapsedMs || finishedAt.getTime() - startedAt.getTime()
    },
    validationErrors: [],
    projectId: raw.projectId || baselineSnapshot.meta && baselineSnapshot.meta.project
      && baselineSnapshot.meta.project.projectId || null,
    actions,
    saves,
    summary: {
      actionCount: plan.actions.length,
      executedCount: actions.filter((item) => (
        item.mutated === true || (!item.skipped && item.readbackValid === true)
      )).length,
      succeededCount: actions.filter((item) => (
        item.mutated === true
        && item.readbackValid === true
        && item.persisted === true
        && !item.error
      )).length,
      failedCount: actions.filter((item) => !item.skipped && item.error).length,
      skippedCount: actions.filter((item) => item.skipped).length,
      readbackValidCount: actions.filter((item) => item.readbackValid === true).length,
      persistedCount: actions.filter((item) => item.persisted === true).length,
      saveCount: saves.filter((item) => item.ok === true).length
    },
    error: raw.error || null,
    session
  };
}

function main() {
  const parsed = jlc.parseArgs(process.argv.slice(2));
  const projectArg = parsed.args[0];
  const planPath = parsed.args[1];
  const snapshotPath = parsed.args[2];
  if (!projectArg || !planPath || !snapshotPath) {
    process.stderr.write(
      '用法: node scripts/apply-plan.js <project.eprj3> <plan.json> <baseline-snapshot.json> [--out <result.json>] [--cli <path>]\n'
    );
    process.exitCode = 2;
    return;
  }
  try {
    const cliInfo = jlc.requireCli({ cli: parsed.flags.cli });
    const projectInfo = jlc.projectPaths(projectArg);
    const plan = jlc.readJson(path.resolve(planPath));
    const baselineSnapshot = jlc.readJson(path.resolve(snapshotPath));
    const result = applyPlan({
      cliInfo,
      projectInfo,
      plan,
      baselineSnapshot,
      runId: plan.meta && plan.meta.runId || null
    });
    const out = parsed.flags.out
      ? jlc.writeJson(parsed.flags.out, result)
      : path.join(jlc.runDir(projectInfo.name), 'apply-result.json');
    if (!parsed.flags.out) jlc.writeJson(out, result);
    process.stdout.write(`${JSON.stringify({
      ok: result.ok,
      out,
      phase: result.phase,
      summary: result.summary,
      error: result.error
    }, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    jlc.exitWithError('执行实时修改计划失败', error);
  }
}

if (require.main === module) main();

module.exports = {
  APPLY_SCHEMA,
  compactBaseline,
  applyPlan
};
