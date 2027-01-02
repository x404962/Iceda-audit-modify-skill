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
  // 2027-01-01：圆角矩形源 ['R', leftX, topY, width, height, rotation, radius] 的精确包围盒四角点。
  if (/^R$/i.test(__text(source[0])) && source.length >= 7) {
    const left = __finite(source[1]);
    const top = __finite(source[2]);
    const width = __finite(source[3]);
    const height = __finite(source[4]);
    if ([left, top, width, height].every((v) => v !== null) && width > 0 && height > 0) {
      return [
        [left, top - height], [left + width, top - height],
        [left + width, top], [left, top], [left, top - height]
      ];
    }
  }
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

function __polygonSourceOf(polygon) {
  if (Array.isArray(polygon) && polygon.length >= 3) return polygon.slice();
  if (polygon && typeof polygon === 'object') {
    if (Array.isArray(polygon.polygon) && polygon.polygon.length >= 3) return polygon.polygon.slice();
    if (Array.isArray(polygon.source) && polygon.source.length >= 3) return polygon.source.slice();
    if (polygon.polygon && typeof polygon.polygon === 'object') {
      const nested = __polygonSourceOf(polygon.polygon);
      if (nested) return nested;
    }
  }
  return null;
}

function __samePolygonSource(left, right, tolerance) {
  const a = __polygonSourceOf(left) || (Array.isArray(left) ? left.slice() : null);
  const b = __polygonSourceOf(right) || (Array.isArray(right) ? right.slice() : null);
  if (!a || !b || a.length !== b.length) return false;
  const tol = tolerance === undefined ? 0.05 : tolerance;
  for (let i = 0; i < a.length; i += 1) {
    const l = a[i];
    const r = b[i];
    if (typeof l === 'number' && typeof r === 'number') {
      if (Math.abs(l - r) > tol) return false;
    } else if (__text(l).toUpperCase() !== __text(r).toUpperCase()) {
      return false;
    }
  }
  return true;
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

function __titleBlockInfo(page) {
  if (!page || page.showTitleBlock !== true) {
    return { status: 'not_applicable', box: null, reason: 'showTitleBlock=false' };
  }
  const geometry = page.titleBlockGeometry || {};
  const box = geometry.reliable === true ? __normalizeBox(geometry.box) : null;
  if (box) {
    return { status: 'ready', box, source: __text(geometry.source) || 'explicit-page-box', reason: null };
  }
  return {
    status: 'manual',
    box: null,
    source: 'unresolved',
    reason: __text(geometry.derivation) || '标题栏几何不可用，需人工确认'
  };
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

const __attributeFieldMap = {
  layer: 'Layer',
  x: 'X',
  y: 'Y',
  key: 'Key',
  value: 'Value',
  keyVisible: 'KeyVisible',
  valueVisible: 'ValueVisible',
  fontFamily: 'FontFamily',
  fontSize: 'FontSize',
  lineWidth: 'LineWidth',
  alignMode: 'AlignMode',
  rotation: 'Rotation',
  reverse: 'Reverse',
  expansion: 'Expansion',
  mirror: 'Mirror',
  primitiveLock: 'PrimitiveLock'
};
const __pcbImageLayers = new Set(
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13, 14, 56]
    .concat(Array.from({ length: 30 }, (_, index) => 15 + index))
    .concat(Array.from({ length: 30 }, (_, index) => 71 + index))
);

const __targetKeys = {
  string: ['PrimitiveId', 'Layer', 'X', 'Y', 'Text', 'FontFamily', 'FontSize', 'LineWidth', 'AlignMode', 'Rotation', 'Reverse', 'Expansion', 'Mirror', 'PrimitiveLock'],
  component: ['PrimitiveId', 'Layer', 'X', 'Y', 'Rotation', 'PrimitiveLock', 'AddIntoBom', 'Designator', 'Name', 'UniqueId', 'Manufacturer', 'ManufacturerId', 'Supplier', 'SupplierId', 'OtherProperty'],
  line: ['PrimitiveId', 'Net', 'Layer', 'StartX', 'StartY', 'EndX', 'EndY', 'LineWidth', 'PrimitiveLock'],
  via: ['PrimitiveId', 'Net', 'X', 'Y', 'HoleDiameter', 'Diameter', 'ViaType', 'DesignRuleBlindViaName', 'SolderMaskExpansion', 'PrimitiveLock'],
  attribute: [
    'PrimitiveId', 'ParentPrimitiveId', 'Layer', 'X', 'Y', 'Key', 'Value',
    'KeyVisible', 'ValueVisible', 'FontFamily', 'FontSize', 'LineWidth',
    'AlignMode', 'Rotation', 'Reverse', 'Expansion', 'Mirror', 'PrimitiveLock'
  ]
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
  const matched = (__schematicPages || []).find((page) => {
    const schematicName = schMap.get(String(page.parentSchematicUuid || ''));
    return __text(page.name) === __text(params.pageName)
      && __text(schematicName) === __text(params.schematicName);
  });
  if (!matched) return null;
  return Object.assign({}, matched, {
    schematicName: schMap.get(String(matched.parentSchematicUuid || ''))
      || __text(matched.schematicName)
      || __text(params.schematicName)
  });
}

function __baselinePage(params) {
  const pages = __baseline && __baseline.schematic && __baseline.schematic.pages || [];
  if (params && params.uuid) {
    const byUuid = pages.find((page) => String(page.uuid) === String(params.uuid));
    if (byUuid) return byUuid;
  }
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
  else if (kind === 'attribute') object = await eda.pcb_PrimitiveAttribute.get(primitiveId);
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

function __normalizeBox(value) {
  if (!value || typeof value !== 'object') return null;
  const minX = __finite(value.minX);
  const minY = __finite(value.minY);
  const maxX = __finite(value.maxX);
  const maxY = __finite(value.maxY);
  if ([minX, minY, maxX, maxY].includes(null) || maxX < minX || maxY < minY) return null;
  return {
    minX: __round(minX),
    minY: __round(minY),
    maxX: __round(maxX),
    maxY: __round(maxY),
    width: __round(maxX - minX),
    height: __round(maxY - minY)
  };
}

function __translateBox(box, dx, dy) {
  const source = __normalizeBox(box);
  if (!source) return null;
  return __normalizeBox({
    minX: source.minX + dx,
    minY: source.minY + dy,
    maxX: source.maxX + dx,
    maxY: source.maxY + dy
  });
}

function __rectIntersects(left, right) {
  if (!left || !right) return false;
  return !(
    left.maxX <= right.minX
    || left.minX >= right.maxX
    || left.maxY <= right.minY
    || left.minY >= right.maxY
  );
}

function __segmentIntersectsRect(x1, y1, x2, y2, rect) {
  if (![x1, y1, x2, y2].every(Number.isFinite) || !rect) return false;
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const checks = [
    [-dx, x1 - rect.minX],
    [dx, rect.maxX - x1],
    [-dy, y1 - rect.minY],
    [dy, rect.maxY - y1]
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return false;
      continue;
    }
    const ratio = q / p;
    if (p < 0) {
      if (ratio > t1) return false;
      if (ratio > t0) t0 = ratio;
    } else {
      if (ratio < t0) return false;
      if (ratio < t1) t1 = ratio;
    }
  }
  return t0 <= t1;
}

function __frameBorderSegments(box) {
  return [
    { x1: box.minX, y1: box.minY, x2: box.maxX, y2: box.minY },
    { x1: box.maxX, y1: box.minY, x2: box.maxX, y2: box.maxY },
    { x1: box.maxX, y1: box.maxY, x2: box.minX, y2: box.maxY },
    { x1: box.minX, y1: box.maxY, x2: box.minX, y2: box.minY }
  ];
}

function __frameHitsObstacle(obstacle, box) {
  if (!obstacle || !box) return false;
  if (obstacle.polygon) {
    const record = __polygonRecord(obstacle.polygon);
    if (record && record.complete === true && record.closed === true && record.points.length >= 3) {
      return __rectPolygonIntersects(box, record, 2);
    }
  }
  if (!obstacle.box) return false;
  if (obstacle.kind === '矩形') {
    return __rectIntersects(box, obstacle.box);
  }
  if (obstacle.segment) {
    const segment = obstacle.segment;
    return __frameBorderSegments(box).some((edge) => __segmentIntersectsRect(
      segment.x1,
      segment.y1,
      segment.x2,
      segment.y2,
      __expandBox(box, 2 + segment.width / 2)
    ));
  }
  const expanded = __expandBox(obstacle.box, 2);
  return __frameBorderSegments(box).some((edge) => __segmentIntersectsRect(
    edge.x1,
    edge.y1,
    edge.x2,
    edge.y2,
    expanded
  ));
}

function __segmentRecordsHit(segments, box) {
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (!segment) continue;
    const x1 = __finite(segment.startX !== undefined ? segment.startX : segment.x1);
    const y1 = __finite(segment.startY !== undefined ? segment.startY : segment.y1);
    const x2 = __finite(segment.endX !== undefined ? segment.endX : segment.x2);
    const y2 = __finite(segment.endY !== undefined ? segment.endY : segment.y2);
    if ([x1, y1, x2, y2].includes(null)) continue;
    if (__segmentIntersectsRect(x1, y1, x2, y2, box)) return true;
  }
  return false;
}

function __obstacleHit(obstacle, box, clearance) {
  if (!obstacle || !box) return false;
  const pad = __finite(clearance) || 0;
  if (obstacle.polygon) {
    const record = __polygonRecord(obstacle.polygon);
    if (record && record.points && record.points.length >= 3) {
      if (record.complete === true && record.closed === true
        && record.BBox && record.BBox.width > 0 && record.BBox.height > 0) {
        return __rectPolygonIntersects(box, record, pad);
      }
      const half = Math.max(0, __finite(record.strokeWidth) || 0) / 2;
      const expandedSeg = __expandBox(box, pad + half);
      const segments = record.segments && record.segments.length
        ? record.segments
        : __polySegmentsFromPoints(record.points, record.closed === true);
      if (__segmentRecordsHit(segments, expandedSeg)) return true;
      if (record.points.some((point) => __pointInside(point[0], point[1], expandedSeg))) return true;
      if (!obstacle.box) return false;
    }
  }
  if (Array.isArray(obstacle.segments) && obstacle.segments.length) {
    const half = Math.max(0, __finite(
      obstacle.segmentWidth !== undefined ? obstacle.segmentWidth : obstacle.strokeWidth
    ) || 0) / 2;
    const expanded = __expandBox(box, pad + half);
    if (__segmentRecordsHit(obstacle.segments, expanded)) return true;
    if (Array.isArray(obstacle.points)
      && obstacle.points.some((point) => __pointInside(__finite(point && point[0]), __finite(point && point[1]), expanded))) {
      return true;
    }
    if (!obstacle.box) return false;
  }
  if (!obstacle.box) return false;
  if (obstacle.segment) {
    const segment = obstacle.segment;
    return __segmentIntersectsRect(
      segment.x1,
      segment.y1,
      segment.x2,
      segment.y2,
      __expandBox(box, pad + segment.width / 2)
    );
  }
  return __rectIntersects(__expandBox(box, pad), obstacle.box);
}

async function __attachLiveBoxes(objects, getBox) {
  const rows = [];
  for (const object of Array.isArray(objects) ? objects : []) {
    const row = __state(object);
    const id = __text(row && row.PrimitiveId);
    if (id) {
      try {
        const raw = await getBox([id]);
        const box = __normalizeBox(__clean(raw, 0));
        if (box) {
          row.BBox = box;
          row.BBoxSource = 'getPrimitivesBBox';
        }
      } catch (error) {
        row.BBoxError = __errorText(error);
      }
    }
    rows.push(row);
  }
  return rows;
}

function __rectangleFrameLive(item) {
  const source = item || {};
  const explicit = __normalizeBox(source.BBox);
  if (explicit) return explicit;
  const x = __finite(source.TopLeftX);
  const y = __finite(source.TopLeftY);
  const width = __finite(source.Width);
  const height = __finite(source.Height);
  if ([x, y, width, height].includes(null) || width <= 0 || height <= 0) return null;
  // 新增矩形采用左上角原点：minX=x、minY=y、maxX=x+width、maxY=y+height，忽略 rotation 偏移
  return __normalizeBox({
    minX: x,
    minY: y,
    maxX: x + width,
    maxY: y + height
  });
}

function __rectangleFrameFromParams(params) {
  const p = params || {};
  const x = __finite(p.x);
  const y = __finite(p.y);
  const width = __finite(p.width);
  const height = __finite(p.height);
  if ([x, y, width, height].includes(null) || width <= 0 || height <= 0) return null;
  return __normalizeBox({
    minX: x,
    minY: y,
    maxX: x + width,
    maxY: y + height
  });
}

function __designatorContent(item) {
  const source = item || {};
  return [
    source.KeyVisible === true ? __text(source.Key) : '',
    source.ValueVisible === true ? __text(source.Value) : ''
  ].filter(Boolean).join(':');
}

function __designatorFrameLive(item) {
  const source = item || {};
  if (source.ValueVisible !== true && source.KeyVisible !== true) return null;
  const explicit = __normalizeBox(source.BBox);
  if (explicit) return explicit;
  return __pcbTextFrame(Object.assign({}, source, {
    Text: __designatorContent(source),
    BBox: null
  }), 'Text', 0);
}

function __pcbPadFrame(item) {
  const source = item || {};
  const explicit = __normalizeBox(source.BBox);
  if (explicit) return explicit;
  const x = __finite(source.X);
  const y = __finite(source.Y);
  if (x === null || y === null) return null;
  const shape = Array.isArray(source.Pad) ? source.Pad : [];
  const width = Math.abs(__finite(shape[1]) || 0);
  const height = Math.abs(__finite(shape[2]) || 0);
  if (!width || !height) return __pointBox(x, y, 18);
  const rotation = (__finite(source.Rotation) || 0) * Math.PI / 180;
  const cosine = Math.abs(Math.cos(rotation));
  const sine = Math.abs(Math.sin(rotation));
  const halfWidth = (cosine * width + sine * height) / 2;
  const halfHeight = (sine * width + cosine * height) / 2;
  return __normalizeBox({
    minX: x - halfWidth,
    minY: y - halfHeight,
    maxX: x + halfWidth,
    maxY: y + halfHeight
  });
}

function __numericPairs(value) {
  if (!Array.isArray(value)) return [];
  if (value.some((item) => Array.isArray(item) || (item && typeof item === 'object'))) {
    return value.map((item) => {
      if (Array.isArray(item)) return [__finite(item[0]), __finite(item[1])];
      if (!item || typeof item !== 'object') return null;
      return [
        __finite(item.x !== undefined ? item.x : item.X),
        __finite(item.y !== undefined ? item.y : item.Y)
      ];
    }).filter((point) => point && point[0] !== null && point[1] !== null);
  }
  if (value.some((item) => typeof item === 'string')) return [];
  const points = [];
  for (let index = 0; index + 1 < value.length; index += 2) {
    const x = __finite(value[index]);
    const y = __finite(value[index + 1]);
    if (x === null || y === null) break;
    points.push([x, y]);
  }
  return points;
}

function __geometryFrameLive(item) {
  const source = item || {};
  const explicit = __normalizeBox(source.BBox);
  if (explicit) return explicit;
  for (const candidate of [
    source.Polygon,
    source.polygon,
    source.Points,
    source.points,
    source.Polyline,
    source.polyline,
    source.Outline,
    source.outline
  ]) {
    const points = __numericPairs(candidate);
    const box = __bounds(points);
    if (box) return __expandBox(box, Math.max(0, __finite(source.LineWidth) || 0) / 2);
  }
  return null;
}

function __polyPoint(value) {
  if (Array.isArray(value)) {
    const x = __finite(value[0]);
    const y = __finite(value[1]);
    return x === null || y === null ? null : [x, y];
  }
  if (!value || typeof value !== 'object') return null;
  const x = __finite(value.x !== undefined ? value.x : value.X);
  const y = __finite(value.y !== undefined ? value.y : value.Y);
  return x === null || y === null ? null : [x, y];
}

function __polyIsClosed(points, tolerance) {
  if (!Array.isArray(points) || points.length < 2) return false;
  const first = __polyPoint(points[0]);
  const last = __polyPoint(points[points.length - 1]);
  if (!first || !last) return false;
  const eps = tolerance === undefined ? 0.01 : Math.abs(Number(tolerance) || 0);
  return Math.abs(first[0] - last[0]) <= eps && Math.abs(first[1] - last[1]) <= eps;
}

function __polySegmentsFromPoints(points, closed) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const ring = closed && points.length >= 4 && __polyIsClosed(points)
    ? points.slice(0, -1)
    : points.slice();
  if (ring.length < 2) return [];
  const segments = [];
  const pushSegment = (start, end) => {
    if (!start || !end) return;
    if (Math.abs(start[0] - end[0]) <= 0.01 && Math.abs(start[1] - end[1]) <= 0.01) return;
    segments.push({
      startX: start[0],
      startY: start[1],
      endX: end[0],
      endY: end[1],
      start: start.slice(),
      end: end.slice()
    });
  };
  for (let index = 0; index + 1 < ring.length; index += 1) {
    pushSegment(ring[index], ring[index + 1]);
  }
  if (closed && ring.length >= 3) pushSegment(ring[ring.length - 1], ring[0]);
  return segments;
}

function __polyExpandBox(box, amount) {
  if (!box) return null;
  const pad = __finite(amount) || 0;
  if (!pad) return box;
  return __normalizeBox({
    minX: box.minX - pad,
    minY: box.minY - pad,
    maxX: box.maxX + pad,
    maxY: box.maxY + pad
  });
}

function __polyCoordinatePoints(source) {
  if (!Array.isArray(source) || !source.length) return [];
  if (source.every((item) => typeof item === 'number' && Number.isFinite(item))) {
    if (source.length % 2 !== 0) return [];
    const points = [];
    for (let index = 0; index + 1 < source.length; index += 2) {
      points.push([source[index], source[index + 1]]);
    }
    return points;
  }
  if (source.every((item) => Array.isArray(item) || (item && typeof item === 'object'))) {
    return source.map(__polyPoint).filter(Boolean);
  }
  return [];
}

function __polyTokenizeString(text) {
  return String(text || '').split(/[\\s,]+/).filter(Boolean).map((token) => {
    const number = __finite(token);
    return number === null ? token : number;
  });
}

function __polyPathTokens(path) {
  if (typeof path === 'string') return __polyTokenizeString(path);
  if (Array.isArray(path)) {
    const tokens = [];
    for (const item of path) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (/^[A-Za-z]$/.test(trimmed)) {
          tokens.push(trimmed);
          continue;
        }
        const split = __polyTokenizeString(trimmed);
        if (split.length) tokens.push(...split);
        else tokens.push(trimmed);
      } else {
        tokens.push(item);
      }
    }
    return tokens;
  }
  if (!path || typeof path !== 'object') return [];
  if (Array.isArray(path.path)) return __polyPathTokens(path.path);
  if (Array.isArray(path.Path)) return __polyPathTokens(path.Path);
  if (typeof path.path === 'string') return __polyPathTokens(path.path);
  if (typeof path.Path === 'string') return __polyPathTokens(path.Path);
  if (Array.isArray(path.points)) return path.points;
  if (Array.isArray(path.Points)) return path.Points;
  return [];
}

function __polyParsePath(path, strokeWidth) {
  const width = Math.max(0, __finite(strokeWidth) || 0);
  const source = __polyPathTokens(path);
  const coordinatePoints = __polyCoordinatePoints(source);
  if (coordinatePoints.length >= 2) {
    const closed = coordinatePoints.length >= 3;
    const centerlineBBox = __bounds(coordinatePoints);
    const BBox = __polyExpandBox(centerlineBBox, width / 2);
    const complete = coordinatePoints.length >= 3 && Boolean(BBox);
    return {
      path: Array.isArray(source) ? source.slice() : source,
      points: coordinatePoints,
      segments: __polySegmentsFromPoints(coordinatePoints, closed),
      BBox,
      centerlineBBox,
      strokeWidth: width,
      closed,
      complete,
      operations: [],
      unresolvedOperations: [],
      parseStatus: {
        complete,
        operationCount: 0,
        segmentCount: closed ? coordinatePoints.length : Math.max(0, coordinatePoints.length - 1),
        unresolvedOperations: [],
        errors: complete ? [] : ['纯点数组至少需要三个有效顶点']
      }
    };
  }
  const points = [];
  const segments = [];
  const operations = [];
  const unresolvedOperations = [];
  const errors = [];
  let current = null;
  let startPoint = null;
  let closedFlag = false;
  let index = 0;
  const firstX = __finite(source[0]);
  const firstY = __finite(source[1]);
  if (firstX !== null && firstY !== null) {
    current = [firstX, firstY];
    startPoint = current.slice();
    points.push(current.slice());
    index = 2;
  }
  while (index < source.length) {
    if (typeof source[index] !== 'string') {
      const startIndex = index;
      const raw = [];
      while (index < source.length && typeof source[index] !== 'string') {
        raw.push(source[index]);
        index += 1;
      }
      unresolvedOperations.push({ operation: '<missing-operation>', index: startIndex, raw });
      continue;
    }
    const rawOp = __text(source[index]);
    const operation = rawOp.toUpperCase();
    const relative = rawOp === rawOp.toLowerCase() && rawOp !== rawOp.toUpperCase();
    const operationIndex = index;
    index += 1;
    const values = [];
    while (index < source.length && typeof source[index] !== 'string') {
      values.push(source[index]);
      index += 1;
    }
    if (operation === 'Z') {
      if (current && startPoint && points.length >= 3) {
        if (Math.abs(current[0] - startPoint[0]) > 0.01 || Math.abs(current[1] - startPoint[1]) > 0.01) {
          segments.push({
            operation: 'Z',
            index: operationIndex,
            startX: current[0],
            startY: current[1],
            endX: startPoint[0],
            endY: startPoint[1],
            start: current.slice(),
            end: startPoint.slice()
          });
          points.push(startPoint.slice());
        }
        closedFlag = true;
        current = startPoint.slice();
        operations.push({ operation: 'Z', index: operationIndex, segmentCount: 1 });
      } else {
        unresolvedOperations.push({
          operation: 'Z',
          index: operationIndex,
          raw: values,
          reason: '缺少闭合路径起点或顶点不足'
        });
      }
      continue;
    }
    if (operation === 'M' || operation === 'L') {
      const numbers = values.map((value) => __finite(value));
      const validNumbers = numbers.length > 0 && numbers.every((value) => value !== null);
      if (!validNumbers || numbers.length % 2 !== 0) {
        unresolvedOperations.push({
          operation,
          index: operationIndex,
          raw: values,
          reason: '直线参数不是有效的成对坐标'
        });
        continue;
      }
      let added = 0;
      for (let i = 0; i + 1 < numbers.length; i += 2) {
        let next = [numbers[i], numbers[i + 1]];
        if (relative && current) next = [current[0] + next[0], current[1] + next[1]];
        if (operation === 'M' && i === 0) {
          current = next.slice();
          startPoint = next.slice();
          points.push(next.slice());
          continue;
        }
        if (!current) {
          current = next.slice();
          startPoint = next.slice();
          points.push(next.slice());
          continue;
        }
        segments.push({
          operation: 'L',
          index: operationIndex,
          startX: current[0],
          startY: current[1],
          endX: next[0],
          endY: next[1],
          start: current.slice(),
          end: next.slice()
        });
        points.push(next.slice());
        current = next.slice();
        added += 1;
      }
      operations.push({ operation, index: operationIndex, segmentCount: added });
      continue;
    }
    unresolvedOperations.push({
      operation: operation || '<empty-operation>',
      index: operationIndex,
      raw: values
    });
    operations.push({ operation, index: operationIndex, resolved: false });
  }
  const centerlineBBox = __bounds(points);
  const BBox = __polyExpandBox(centerlineBBox, width / 2);
  const closed = closedFlag || __polyIsClosed(points);
  const complete = errors.length === 0
    && unresolvedOperations.length === 0
    && segments.length > 0
    && Boolean(BBox);
  return {
    path: Array.isArray(source) ? source.slice() : source,
    points,
    segments,
    BBox,
    centerlineBBox,
    strokeWidth: width,
    closed,
    complete,
    operations,
    unresolvedOperations,
    parseStatus: {
      complete,
      operationCount: operations.length,
      segmentCount: segments.length,
      unresolvedOperations,
      errors
    }
  };
}

function __polygonSource(value, depth) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || (depth || 0) > 3) return null;
  const keys = ['polygon', 'Polygon', 'Line', 'line', 'Points', 'points', 'path', 'Path'];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const source = __polygonSource(value[key], (depth || 0) + 1);
    if (source) return source;
  }
  return null;
}

function __polygonRecord(item) {
  if (item === null || item === undefined) return null;
  if (typeof item === 'string' || Array.isArray(item)) {
    const parsedValue = __polyParsePath(item, 0);
    if (!parsedValue || !parsedValue.points || parsedValue.points.length < 2) return null;
    return {
      points: parsedValue.points,
      segments: parsedValue.segments,
      BBox: parsedValue.BBox,
      centerlineBBox: parsedValue.centerlineBBox,
      strokeWidth: parsedValue.strokeWidth,
      closed: parsedValue.closed,
      complete: parsedValue.complete,
      parseStatus: parsedValue.parseStatus
    };
  }
  if (typeof item !== 'object') return null;
  const source = item;
  if (Array.isArray(source.points) && source.parseStatus && typeof source.parseStatus === 'object') {
    const points = source.points.map(__polyPoint).filter(Boolean);
    if (points.length < 2) return null;
    const width = Math.max(0, __finite(
      source.strokeWidth !== undefined ? source.strokeWidth : source.LineWidth
    ) || 0);
    const closed = source.closed === true || __polyIsClosed(points);
    let segments = Array.isArray(source.segments) ? source.segments.map((segment) => {
      if (!segment) return null;
      const startX = __finite(segment.startX !== undefined ? segment.startX : segment.x1);
      const startY = __finite(segment.startY !== undefined ? segment.startY : segment.y1);
      const endX = __finite(segment.endX !== undefined ? segment.endX : segment.x2);
      const endY = __finite(segment.endY !== undefined ? segment.endY : segment.y2);
      if ([startX, startY, endX, endY].includes(null)) return null;
      return {
        startX,
        startY,
        endX,
        endY,
        start: [startX, startY],
        end: [endX, endY]
      };
    }).filter(Boolean) : [];
    if (!segments.length) segments = __polySegmentsFromPoints(points, closed);
    const centerlineBBox = __normalizeBox(source.centerlineBBox) || __bounds(points);
    const BBox = __normalizeBox(source.BBox) || __polyExpandBox(centerlineBBox, width / 2);
    const parseStatus = source.parseStatus;
    const complete = parseStatus.complete === true;
    return {
      points,
      segments,
      BBox,
      centerlineBBox,
      strokeWidth: width,
      closed,
      complete,
      parseStatus
    };
  }
  let rawPath = null;
  for (const key of ['Line', 'line', 'path', 'Path', 'Points', 'points', 'polygon', 'Polygon']) {
    if (source[key] !== undefined && source[key] !== null) {
      rawPath = source[key];
      break;
    }
  }
  if (rawPath === null) {
    rawPath = __polygonSource(source);
    if (!rawPath) return null;
  }
  const width = Math.max(0, __finite(
    source.LineWidth !== undefined ? source.LineWidth
      : (source.strokeWidth !== undefined ? source.strokeWidth
        : (source.width !== undefined ? source.width : source.Width))
  ) || 0);
  const parsed = __polyParsePath(rawPath, width);
  if (!parsed || !parsed.points || parsed.points.length < 2) return null;
  let closed = parsed.closed;
  let complete = parsed.complete;
  if (typeof source.closed === 'boolean') closed = source.closed;
  if (source.parseStatus && typeof source.parseStatus === 'object') {
    complete = source.parseStatus.complete === true;
  } else if (typeof source.complete === 'boolean') {
    complete = source.complete === true;
  }
  if (source.transformVerified === false) complete = false;
  const centerlineBBox = __bounds(parsed.points);
  const BBox = __normalizeBox(source.BBox) || parsed.BBox;
  return {
    points: parsed.points,
    segments: parsed.segments,
    BBox,
    centerlineBBox,
    strokeWidth: width,
    closed,
    complete,
    parseStatus: parsed.parseStatus
  };
}

function __validClosedPolygon(item) {
  const record = __polygonRecord(item);
  return Boolean(
    record
    && record.complete === true
    && record.closed === true
    && record.BBox
    && record.BBox.width > 0
    && record.BBox.height > 0
    && record.points.length >= 3
  );
}

function __pointToSegmentDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function __polyPointInRing(x, y, polygon, tolerance) {
  const px = __finite(x);
  const py = __finite(y);
  if (px === null || py === null) return false;
  const points = Array.isArray(polygon) && polygon.every((item) => Array.isArray(item))
    ? polygon
    : (polygon && Array.isArray(polygon.points) ? polygon.points
      : (polygon && Array.isArray(polygon.Points) ? polygon.Points : []));
  if (points.length < 3) return false;
  const eps = tolerance === undefined ? 0.01 : Math.abs(Number(tolerance) || 0);
  const count = points.length;
  for (let i = 0; i < count; i += 1) {
    const a = __polyPoint(points[i]);
    const b = __polyPoint(points[(i + 1) % count]);
    if (!a || !b) continue;
    if (__pointToSegmentDistance(px, py, a[0], a[1], b[0], b[1]) <= eps) return true;
  }
  let inside = false;
  for (let i = 0, j = count - 1; i < count; j = i, i += 1) {
    const a = __polyPoint(points[i]);
    const b = __polyPoint(points[j]);
    if (!a || !b) continue;
    const intersects = ((a[1] > py) !== (b[1] > py))
      && (px < (b[0] - a[0]) * (py - a[1]) / ((b[1] - a[1]) || 1e-12) + a[0]);
    if (intersects) inside = !inside;
  }
  return inside;
}

function __polyOrientation(ax, ay, bx, by, cx, cy) {
  const value = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (Math.abs(value) <= 1e-9) return 0;
  return value > 0 ? 1 : -1;
}

function __polyPointOnSegment(px, py, ax, ay, bx, by, epsilon) {
  const eps = epsilon === undefined ? 1e-6 : epsilon;
  return __pointToSegmentDistance(px, py, ax, ay, bx, by) <= eps;
}

function __polySegmentsIntersect(a, b, epsilon) {
  if (!a || !b) return false;
  const eps = epsilon === undefined ? 1e-6 : Math.abs(epsilon);
  const ax = __finite(a.x1 !== undefined ? a.x1 : a.startX);
  const ay = __finite(a.y1 !== undefined ? a.y1 : a.startY);
  const bx = __finite(a.x2 !== undefined ? a.x2 : a.endX);
  const by = __finite(a.y2 !== undefined ? a.y2 : a.endY);
  const cx = __finite(b.x1 !== undefined ? b.x1 : b.startX);
  const cy = __finite(b.y1 !== undefined ? b.y1 : b.startY);
  const dx = __finite(b.x2 !== undefined ? b.x2 : b.endX);
  const dy = __finite(b.y2 !== undefined ? b.y2 : b.endY);
  if ([ax, ay, bx, by, cx, cy, dx, dy].includes(null)) return false;
  const o1 = __polyOrientation(ax, ay, bx, by, cx, cy);
  const o2 = __polyOrientation(ax, ay, bx, by, dx, dy);
  const o3 = __polyOrientation(cx, cy, dx, dy, ax, ay);
  const o4 = __polyOrientation(cx, cy, dx, dy, bx, by);
  if (o1 !== o2 && o3 !== o4) return true;
  return (o1 === 0 && __polyPointOnSegment(cx, cy, ax, ay, bx, by, eps))
    || (o2 === 0 && __polyPointOnSegment(dx, dy, ax, ay, bx, by, eps))
    || (o3 === 0 && __polyPointOnSegment(ax, ay, cx, cy, dx, dy, eps))
    || (o4 === 0 && __polyPointOnSegment(bx, by, cx, cy, dx, dy, eps));
}

function __rectPolygonIntersects(box, polygon, clearance) {
  const rect = __normalizeBox(box);
  const record = __polygonRecord(polygon);
  if (!rect || !record || !record.BBox || record.points.length < 3) return false;
  const gap = Math.max(0, __finite(clearance) || 0);
  const half = (record.strokeWidth || 0) / 2;
  const paddedRect = __expandBox(rect, gap);
  const paddedPolygonBox = __expandBox(record.BBox, gap);
  if (!__rectIntersects(paddedRect, paddedPolygonBox)) return false;
  const segmentRect = __expandBox(rect, gap + half);
  const segments = record.segments && record.segments.length
    ? record.segments
    : __polySegmentsFromPoints(record.points, record.closed === true);
  if (__segmentRecordsHit(segments, segmentRect)) return true;
  if (record.points.some((point) => __pointInside(point[0], point[1], paddedRect))) return true;
  const corners = [
    [paddedRect.minX, paddedRect.minY],
    [paddedRect.maxX, paddedRect.minY],
    [paddedRect.maxX, paddedRect.maxY],
    [paddedRect.minX, paddedRect.maxY]
  ];
  return corners.some((point) => __polyPointInRing(point[0], point[1], record.points, gap + half + 0.01));
}

function __polygonPolygonIntersects(left, right, clearance) {
  const a = __polygonRecord(left);
  const b = __polygonRecord(right);
  if (!a || !b || !a.BBox || !b.BBox || a.points.length < 3 || b.points.length < 3) return false;
  const gap = Math.max(0, __finite(clearance) || 0);
  const leftHalf = (a.strokeWidth || 0) / 2;
  const rightHalf = (b.strokeWidth || 0) / 2;
  if (!__rectIntersects(
    __polyExpandBox(a.BBox, gap + rightHalf),
    __polyExpandBox(b.BBox, gap + leftHalf)
  )) return false;
  const aSegments = a.segments.length ? a.segments : __polySegmentsFromPoints(a.points, a.closed === true);
  const bSegments = b.segments.length ? b.segments : __polySegmentsFromPoints(b.points, b.closed === true);
  const threshold = gap + leftHalf + rightHalf;
  for (const sa of aSegments) {
    const ax1 = __finite(sa.startX !== undefined ? sa.startX : sa.x1);
    const ay1 = __finite(sa.startY !== undefined ? sa.startY : sa.y1);
    const ax2 = __finite(sa.endX !== undefined ? sa.endX : sa.x2);
    const ay2 = __finite(sa.endY !== undefined ? sa.endY : sa.y2);
    for (const sb of bSegments) {
      const bx1 = __finite(sb.startX !== undefined ? sb.startX : sb.x1);
      const by1 = __finite(sb.startY !== undefined ? sb.startY : sb.y1);
      const bx2 = __finite(sb.endX !== undefined ? sb.endX : sb.x2);
      const by2 = __finite(sb.endY !== undefined ? sb.endY : sb.y2);
      if ([ax1, ay1, ax2, ay2, bx1, by1, bx2, by2].includes(null)) continue;
      if (__polySegmentsIntersect(
        { x1: ax1, y1: ay1, x2: ax2, y2: ay2 },
        { x1: bx1, y1: by1, x2: bx2, y2: by2 },
        threshold + 0.01
      )) return true;
      if (__pointToSegmentDistance(bx1, by1, ax1, ay1, ax2, ay2) <= threshold + 0.01
        || __pointToSegmentDistance(ax1, ay1, bx1, by1, bx2, by2) <= threshold + 0.01) {
        return true;
      }
    }
  }
  if (a.points.some((point) => __polyPointInRing(point[0], point[1], b.points, gap + rightHalf + 0.01))) {
    return true;
  }
  return b.points.some((point) => __polyPointInRing(point[0], point[1], a.points, gap + leftHalf + 0.01));
}

function __rectInsidePolygon(box, polygon) {
  const rect = __normalizeBox(box);
  const record = __polygonRecord(polygon);
  if (!rect || !record || !record.BBox || record.points.length < 3) return false;
  if (!__rectInside(rect, record.BBox)) return false;
  const samples = [
    [rect.minX, rect.minY],
    [rect.maxX, rect.minY],
    [rect.maxX, rect.maxY],
    [rect.minX, rect.maxY],
    [(rect.minX + rect.maxX) / 2, (rect.minY + rect.maxY) / 2]
  ];
  if (!samples.every((point) => __polyPointInRing(point[0], point[1], record.points, 0.01))) {
    return false;
  }
  return !__segmentRecordsHit(
    record.segments && record.segments.length
      ? record.segments
      : __polySegmentsFromPoints(record.points, record.closed === true),
    rect
  );
}

let __preflightState = null;

function __pageStateKey(pageOrParams) {
  return __text(pageOrParams && pageOrParams.schematicName)
    + '\\u0000'
    + __text(pageOrParams && pageOrParams.pageName !== undefined
      ? pageOrParams.pageName
      : pageOrParams.name);
}

function __sortedIds(items) {
  return (Array.isArray(items) ? items : [])
    .map((item) => __text(item && item.PrimitiveId))
    .filter(Boolean)
    .sort();
}

function __assertIdSetEqual(label, expected, actual) {
  const left = __sortedIds(expected);
  const right = __sortedIds(actual);
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    throw new Error(label + '实时图元集合与基线不一致');
  }
}

function __preflightVirtualState() {
  if (__preflightState) return __preflightState;
  const state = {
    rectanglesByPage: new Map(),
    removedIdsByPage: new Map(),
    polygonsByPage: new Map(),
    textsByPage: new Map(),
    attributesByPage: new Map(),
    designators: new Map(),
    strings: new Map(),
    movedComponents: new Map(),
    pcbLive: null,
    pageCache: new Map()
  };
  for (const page of __baseline && __baseline.schematic && __baseline.schematic.pages || []) {
    const key = __pageStateKey(page);
    state.rectanglesByPage.set(key, (page.rectangles || []).map((item) => Object.assign({}, item)));
    state.polygonsByPage.set(key, (page.polygons || []).map((item) => Object.assign({}, item)));
    state.textsByPage.set(key, (page.texts || []).map((item) => Object.assign({}, item)));
    state.attributesByPage.set(key, (page.attributes || []).map((item) => Object.assign({}, item)));
  }
  const pcb = __baseline && __baseline.pcb || {};
  const attributes = Array.isArray(pcb.attributes) && pcb.attributes.length
    ? pcb.attributes
    : pcb.designators || [];
  for (const item of attributes) {
    const id = __text(item && item.PrimitiveId);
    if (id) state.designators.set(id, Object.assign({}, item));
  }
  for (const item of pcb.strings || []) {
    const id = __text(item && item.PrimitiveId);
    if (id) state.strings.set(id, Object.assign({}, item));
  }
  __preflightState = state;
  return state;
}

function __virtualPcbSnapshot() {
  const state = __preflightVirtualState();
  const live = state.pcbLive || {};
  const baselinePcb = __baseline && __baseline.pcb || {};
  const attributes = Array.from(state.designators.values());
  const builtinSilk = Array.isArray(live.builtinSilk)
    ? live.builtinSilk
    : (Array.isArray(baselinePcb.builtinSilk) ? baselinePcb.builtinSilk : []);
  return {
    attributes,
    designators: attributes.filter((item) => item && item.Key === 'Designator'),
    strings: Array.from(state.strings.values()),
    components: live.components || [],
    pads: live.pads || [],
    lines: live.lines || [],
    vias: live.vias || [],
    polylines: live.polylines || [],
    arcs: live.arcs || [],
    fills: live.fills || [],
    regions: live.regions || [],
    builtinSilk,
    silkCoverage: live.silkCoverage || baselinePcb.silkCoverage || null
  };
}

function __componentPadCandidates(component) {
  const ids = new Set();
  if (!component || typeof component !== 'object') return ids;
  const componentId = __text(component.PrimitiveId !== undefined ? component.PrimitiveId : component.primitiveId);
  const pads = Array.isArray(component.Pads)
    ? component.Pads
    : (Array.isArray(component.pads) ? component.pads : []);
  const separators = ['/', ':', '.', '_', '-', '#', '|', '@'];
  for (const pad of pads) {
    const raw = pad && typeof pad === 'object'
      ? (pad.PrimitiveId !== undefined ? pad.PrimitiveId
        : (pad.primitiveId !== undefined ? pad.primitiveId
          : (pad.id !== undefined ? pad.id : pad.ID)))
      : pad;
    const localId = __text(raw);
    if (!localId) continue;
    ids.add(localId);
    if (!componentId) continue;
    ids.add(componentId + localId);
    for (const separator of separators) ids.add(componentId + separator + localId);
  }
  return ids;
}

function __padComponentMap(components, pads) {
  const candidateMap = new Map();
  for (const component of Array.isArray(components) ? components : []) {
    const componentId = __text(component && component.PrimitiveId);
    if (!componentId) continue;
    for (const candidate of __componentPadCandidates(component)) {
      if (!candidateMap.has(candidate)) candidateMap.set(candidate, componentId);
    }
  }
  const result = new Map();
  for (const pad of Array.isArray(pads) ? pads : []) {
    const padId = __text(pad && pad.PrimitiveId);
    if (!padId) continue;
    const componentId = candidateMap.get(padId) || null;
    if (componentId) result.set(padId, componentId);
  }
  return result;
}

function __pcbObstaclePairExempt(left, right) {
  if (!left || !right) return false;
  const leftType = __text(left.sourceType);
  const rightType = __text(right.sourceType);
  const leftComponent = __text(left.componentId);
  const rightComponent = __text(right.componentId);
  if (!leftComponent || !rightComponent || leftComponent !== rightComponent) return false;
  if (leftType === 'footprint-builtin' && rightType === 'footprint-builtin') return true;
  if (leftType === 'footprint-builtin' && rightType === 'pad') return true;
  if (leftType === 'pad' && rightType === 'footprint-builtin') return true;
  return false;
}

function __pcbObstaclesHit(obstacles, frame, clearance, candidate) {
  for (const obstacle of obstacles || []) {
    if (!__obstacleHit(obstacle, frame, clearance)) continue;
    if (candidate && __pcbObstaclePairExempt(obstacle, candidate)) continue;
    return obstacle;
  }
  return null;
}

function __geometryObstaclePayload(item) {
  const payload = {};
  const record = __polygonRecord(item);
  if (!record || !record.points || record.points.length < 2) return payload;
  if (record.complete === true && record.closed === true && record.points.length >= 3
    && record.BBox && record.BBox.width > 0 && record.BBox.height > 0) {
    payload.polygon = record;
  } else {
    payload.segments = record.segments && record.segments.length
      ? record.segments
      : __polySegmentsFromPoints(record.points, record.closed === true);
    payload.segmentWidth = record.strokeWidth || 0;
    payload.points = record.points;
  }
  return payload;
}

function __pcbObstaclesForPreflight(excludeIds) {
  const pcb = __virtualPcbSnapshot();
  const excluded = new Set((excludeIds || []).map((id) => __text(id)).filter(Boolean));
  const obstacles = [];
  const push = (obstacle) => {
    if (!obstacle || !obstacle.box) return;
    const id = __text(obstacle.id);
    if (id && excluded.has(id)) return;
    obstacles.push(obstacle);
  };
  const padComponentIds = __padComponentMap(pcb.components, pcb.pads);
  for (const pad of pcb.pads || []) {
    const padId = __text(pad && pad.PrimitiveId) || null;
    push({
      kind: '焊盘',
      id: padId,
      sourceType: 'pad',
      componentId: padId ? (padComponentIds.get(padId) || null) : null,
      layer: __finite(pad && pad.Layer),
      box: __pcbPadFrame(pad)
    });
  }
  for (const line of pcb.lines || []) {
    const x1 = __finite(line && line.StartX);
    const y1 = __finite(line && line.StartY);
    const x2 = __finite(line && line.EndX);
    const y2 = __finite(line && line.EndY);
    if ([x1, y1, x2, y2].includes(null)) continue;
    const layer = __finite(line && line.Layer);
    // 丝印放置只避让 3/4 层丝印线；普通盖油铜走线不构成丝印障碍。
    if (layer !== 3 && layer !== 4) continue;
    const width = Math.max(0, __finite(line && line.LineWidth) || 0);
    push({
      kind: '丝印线',
      id: __text(line && line.PrimitiveId) || null,
      sourceType: 'line',
      layer,
      box: __segmentBox(x1, y1, x2, y2, width / 2),
      segment: { x1, y1, x2, y2, width }
    });
  }
  for (const via of pcb.vias || []) {
    const x = __finite(via && via.X);
    const y = __finite(via && via.Y);
    const diameter = __finite(via && via.Diameter);
    if (x === null || y === null || diameter === null) continue;
    const maskExpansion = __finite(via && via.SolderMaskExpansion);
    // 仅开窗过孔阻碍丝印；普通盖油过孔不作为丝印障碍。
    if (!(maskExpansion !== null && maskExpansion > 0)) continue;
    push({
      kind: '过孔',
      id: __text(via && via.PrimitiveId) || null,
      sourceType: 'via',
      exposed: true,
      box: __pointBox(x, y, Math.max(0, diameter) / 2)
    });
  }
  for (const item of pcb.attributes || []) {
    const layer = __finite(item && item.Layer);
    if (layer !== 3 && layer !== 4) continue;
    push({
      kind: item.Key === 'Designator' ? '位号' : '可见属性',
      id: __text(item && item.PrimitiveId) || null,
      sourceType: 'attribute',
      layer,
      box: __designatorFrameLive(item)
    });
  }
  for (const item of pcb.strings || []) {
    const layer = __finite(item && item.Layer);
    if (layer !== 3 && layer !== 4) continue;
    const source = Object.assign({}, item, { BBox: null });
    push({
      kind: '丝印文本',
      id: __text(item && item.PrimitiveId) || null,
      sourceType: 'string',
      layer,
      box: __pcbTextFrame(source, 'Text', 0)
    });
  }
  for (const [kind, items] of [
    ['丝印折线', pcb.polylines],
    ['丝印弧线', pcb.arcs],
    ['丝印填充', pcb.fills],
    ['丝印区域', pcb.regions]
  ]) {
    for (const item of items || []) {
      const layer = __finite(item && item.Layer);
      if (layer === 11 || (layer !== 3 && layer !== 4)) continue;
      push(Object.assign({
        kind,
        id: __text(item && item.PrimitiveId) || null,
        sourceType: 'board-silk',
        layer,
        box: __geometryFrameLive(item)
      }, __geometryObstaclePayload(item)));
    }
  }
  const componentMap = new Map((pcb.components || []).map((component) => [
    __text(component && component.PrimitiveId),
    component
  ]));
  const builtinSilk = Array.isArray(pcb.builtinSilk) ? pcb.builtinSilk : [];
  for (let index = 0; index < builtinSilk.length; index += 1) {
    const item = builtinSilk[index];
    if (!item) continue;
    const layer = __finite(item.layer);
    if (layer !== 3 && layer !== 4) continue;
    if (item.transformVerified !== true) continue;
    const componentId = __text(item.componentId) || null;
    const component = componentId ? componentMap.get(componentId) : null;
    const componentLayerValue = __finite(item.componentLayer);
    const componentLayer = componentLayerValue !== null
      ? componentLayerValue
      : (component ? __finite(component.Layer) : null);
    const mappedLayer = component ? __finite(component.Layer) : null;
    if (componentLayer !== 1 && mappedLayer !== 1) continue;
    const record = __polygonRecord(item);
    const box = __normalizeBox(item.BBox) || (record && record.BBox ? record.BBox : null);
    if (!box) continue;
    const recordId = __text(item.sourceRecordId || item.primitiveId) || String(index + 1);
    const obstacle = {
      kind: '封装内建丝印',
      id: 'footprint-builtin:' + (componentId || 'unknown') + ':' + recordId,
      sourceType: 'footprint-builtin',
      componentId,
      layer,
      box
    };
    Object.assign(obstacle, __geometryObstaclePayload(record || item));
    push(obstacle);
  }
  return obstacles;
}

async function __liveSchematicPageState(page) {
  const state = __preflightVirtualState();
  const key = __pageStateKey(page);
  if (state.pageCache.has(key)) return state.pageCache.get(key);
  const rectangleObjects = await __getAll(() => eda.sch_PrimitiveRectangle.getAll(), 3);
  const rectangles = await __attachLiveBoxes(
    rectangleObjects,
    (ids) => eda.sch_Primitive.getPrimitivesBBox(ids)
  );
  const textObjects = await __getAll(() => eda.sch_PrimitiveText.getAll(), 3);
  const texts = await __attachLiveBoxes(
    textObjects,
    (ids) => eda.sch_Primitive.getPrimitivesBBox(ids)
  );
  const attributeObjects = await __getAll(() => eda.sch_PrimitiveAttribute.getAll(), 3);
  const attributes = await __attachLiveBoxes(
    attributeObjects,
    (ids) => eda.sch_Primitive.getPrimitivesBBox(ids)
  );
  const wireObjects = await __getAll(() => eda.sch_PrimitiveWire.getAll(), 3);
  const wires = (Array.isArray(wireObjects) ? wireObjects : [])
    .map((item) => __state(item));
  const polygonObjects = await __getAll(() => eda.sch_PrimitivePolygon.getAll(), 3);
  const polygons = (Array.isArray(polygonObjects) ? polygonObjects : []).map((item) => {
    const polygonState = __state(item);
    const record = __polygonRecord(polygonState);
    if (!record) return polygonState;
    return Object.assign({}, polygonState, {
      points: record.points,
      segments: record.segments,
      BBox: __normalizeBox(polygonState.BBox) || record.BBox,
      centerlineBBox: record.centerlineBBox,
      strokeWidth: record.strokeWidth,
      closed: record.closed,
      complete: record.complete,
      parseStatus: record.parseStatus,
      unresolvedOperations: record.parseStatus && Array.isArray(record.parseStatus.unresolvedOperations)
        ? record.parseStatus.unresolvedOperations
        : []
    });
  });
  const componentObjects = await __getAll(() => eda.sch_PrimitiveComponent.getAll(), 3);
  const components = (Array.isArray(componentObjects) ? componentObjects : [])
    .map((item) => __state(item))
    .filter((item) => item && (item.ComponentType === 'part' || !item.ComponentType));
  const pins = {};
  for (const component of components) {
    const id = __text(component.PrimitiveId);
    if (!id) continue;
    try {
      const rows = await __getAll(
        () => eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id),
        2
      );
      pins[id] = (Array.isArray(rows) ? rows : []).map((item) => __state(item));
    } catch (error) {
      pins[id] = [];
    }
  }
  const expectedPage = __baselinePage(page);
  if (!expectedPage) throw new Error('基线中不存在当前原理图页面');
  __assertIdSetEqual('原理图矩形', expectedPage.rectangles || [], rectangles);
  __assertIdSetEqual('原理图文本', expectedPage.texts || [], texts);
  __assertIdSetEqual('原理图多边形', expectedPage.polygons || [], polygons);
  const isStableVisibleAttribute = (item) => Boolean(
    item
    && (item.ValueVisible === true || item.KeyVisible === true)
    && item.Key !== 'Pin Name'
    && item.Key !== 'Pin Number'
  );
  __assertIdSetEqual(
    '原理图器件属性',
    (expectedPage.attributes || []).filter(isStableVisibleAttribute),
    attributes.filter(isStableVisibleAttribute)
  );
  __assertIdSetEqual('原理图器件', expectedPage.parts || [], components);
  __assertIdSetEqual('原理图导线', expectedPage.wires || [], wires);
  const expectedPins = Object.values(expectedPage.pins || {}).flatMap((items) => items || []);
  const livePins = Object.values(pins || {}).flatMap((items) => items || []);
  __assertIdSetEqual('原理图引脚', expectedPins, livePins);
  state.polygonsByPage.set(key, polygons.map((item) => Object.assign({}, item)));
  const result = { rectangles, texts, attributes, wires, components, pins, polygons };
  state.pageCache.set(key, result);
  return result;
}

async function __ensureLivePcbPreflightState(boardBounds) {
  const state = __preflightVirtualState();
  if (state.pcbLive) {
    if (!__boundsEqual(state.pcbLive.boardBounds, boardBounds, 0.02)) {
      throw new Error('实时 PCB 板框在预检期间发生变化');
    }
    return state.pcbLive;
  }
  await __openDocument(__pcbInfo.uuid);
  const attributesRaw = await __getAll(() => eda.pcb_PrimitiveAttribute.getAll(), 3);
  const attributes = await __attachLiveBoxes(
    attributesRaw,
    (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids)
  );
  const stringsRaw = await __getAll(() => eda.pcb_PrimitiveString.getAll(), 3);
  const strings = await __attachLiveBoxes(
    stringsRaw,
    (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids)
  );
  const readStates = async (fn) => {
    const raw = await __getAll(fn, 3);
    return (Array.isArray(raw) ? raw : []).map((item) => __state(item));
  };
  const components = await readStates(() => eda.pcb_PrimitiveComponent.getAll());
  const pads = await readStates(() => eda.pcb_PrimitivePad.getAll());
  const lines = await readStates(() => eda.pcb_PrimitiveLine.getAll());
  const vias = await readStates(() => eda.pcb_PrimitiveVia.getAll());
  const attachGeometry = async (fn) => {
    const raw = await __getAll(fn, 3);
    return __attachLiveBoxes(raw, (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids));
  };
  const polylines = await attachGeometry(() => eda.pcb_PrimitivePolyline.getAll());
  const arcs = await attachGeometry(() => eda.pcb_PrimitiveArc.getAll());
  const fills = await attachGeometry(() => eda.pcb_PrimitiveFill.getAll());
  const regions = await attachGeometry(() => eda.pcb_PrimitiveRegion.getAll());
  const baselinePcb = __baseline && __baseline.pcb || {};
  const baselineComponents = new Map((baselinePcb.components || []).map((component) => [
    __text(component && component.PrimitiveId),
    component
  ]));
  for (const component of components) {
    const base = baselineComponents.get(__text(component && component.PrimitiveId));
    if (!base) continue;
    if (!Array.isArray(component.Pads) && !Array.isArray(component.pads)
      && (Array.isArray(base.Pads) || Array.isArray(base.pads))) {
      component.Pads = Array.isArray(base.Pads) ? base.Pads : base.pads;
    }
    if (component.Layer === undefined && base.Layer !== undefined) component.Layer = base.Layer;
  }
  const live = {
    boardBounds,
    attributes,
    strings,
    components,
    pads,
    lines,
    vias,
    polylines,
    arcs,
    fills,
    regions,
    builtinSilk: Array.isArray(baselinePcb.builtinSilk) ? baselinePcb.builtinSilk : [],
    silkCoverage: baselinePcb.silkCoverage || null
  };
  __assertIdSetEqual('PCB 属性', baselinePcb.attributes || baselinePcb.designators || [], attributes);
  __assertIdSetEqual('PCB 丝印文本', baselinePcb.strings || [], strings);
  __assertIdSetEqual('PCB 器件', baselinePcb.components || [], components);
  __assertIdSetEqual('PCB 焊盘', baselinePcb.pads || [], pads);
  __assertIdSetEqual('PCB 走线', baselinePcb.lines || [], lines);
  __assertIdSetEqual('PCB 过孔', baselinePcb.vias || [], vias);
  __assertIdSetEqual('PCB 折线', baselinePcb.polylines || [], polylines);
  __assertIdSetEqual('PCB 弧线', baselinePcb.arcs || [], arcs);
  __assertIdSetEqual('PCB 填充', baselinePcb.fills || [], fills);
  __assertIdSetEqual('PCB 区域', baselinePcb.regions || [], regions);
  state.pcbLive = live;
  for (const item of attributes) {
    const id = __text(item && item.PrimitiveId);
    if (id) state.designators.set(id, Object.assign({}, item));
  }
  for (const item of strings) {
    const id = __text(item && item.PrimitiveId);
    if (id) state.strings.set(id, Object.assign({}, item));
  }
  return live;
}

function __schematicAttributeFrameLive(item, extra) {
  const source = item || {};
  if (source.ValueVisible !== true && source.KeyVisible !== true) return null;
  const explicit = __normalizeBox(source.BBox);
  if (explicit) return __expandBox(explicit, extra || 0);
  const content = [
    source.KeyVisible === true ? __text(source.Key) : '',
    source.ValueVisible === true ? __text(source.Value) : ''
  ].filter(Boolean).join(':');
  const x = __finite(source.X);
  const y = __finite(source.Y);
  if (!content || x === null || y === null) return null;
  return __schematicTextFrame(x, y, content, 15, extra || 4);
}

function __schematicTextFrameLive(item, extra) {
  const source = item || {};
  const explicit = __normalizeBox(source.BBox);
  if (explicit) return __expandBox(explicit, extra || 0);
  const x = __finite(source.X);
  const y = __finite(source.Y);
  if (x === null || y === null) return null;
  return __schematicTextFrame(x, y, __text(source.Content), 18, extra || 0);
}

function __schematicObstaclesLive(liveState, pageKeyValue, excludeIds) {
  const state = __preflightVirtualState();
  const excluded = new Set((excludeIds || []).map((id) => __text(id)).filter(Boolean));
  const obstacles = __schematicHardObstacles(liveState);
  const push = (obstacle) => {
    if (!obstacle || !obstacle.box) return;
    const id = __text(obstacle.id);
    if (id && excluded.has(id)) return;
    obstacles.push(obstacle);
  };
  for (const wire of liveState.wires || []) {
    const line = wire && wire.Line;
    if (!Array.isArray(line) || line.length < 4) continue;
    const x1 = __finite(line[0]);
    const y1 = __finite(line[1]);
    const x2 = __finite(line[2]);
    const y2 = __finite(line[3]);
    if ([x1, y1, x2, y2].includes(null)) continue;
    const width = Math.max(1, __finite(wire.LineWidth) || 1);
    push({
      kind: '导线',
      id: __text(wire.PrimitiveId) || null,
      box: __segmentBox(x1, y1, x2, y2, width / 2),
      segment: { x1, y1, x2, y2, width }
    });
  }
  for (const attribute of state.attributesByPage.get(pageKeyValue) || []) {
    push({
      kind: '可见属性',
      id: __text(attribute && attribute.PrimitiveId) || null,
      box: __schematicAttributeFrameLive(attribute, 4)
    });
  }
  for (const text of state.textsByPage.get(pageKeyValue) || []) {
    push({
      kind: '文本',
      id: __text(text && text.PrimitiveId) || null,
      box: __schematicTextFrameLive(text, 4)
    });
  }
  for (const rectangle of state.rectanglesByPage.get(pageKeyValue) || []) {
    push({
      kind: '矩形',
      id: __text(rectangle && rectangle.PrimitiveId) || null,
      box: __rectangleFrameLive(rectangle)
    });
  }
  for (const polygonObstacle of __schematicPolygonObstacles(state.polygonsByPage.get(pageKeyValue) || [])) {
    push(polygonObstacle);
  }
  return obstacles;
}

function __schematicPolygonObstacles(polygons) {
  const obstacles = [];
  for (const item of Array.isArray(polygons) ? polygons : []) {
    const record = __polygonRecord(item);
    if (!record || record.complete !== true || record.closed !== true
      || !record.BBox || !(record.BBox.width > 0) || !(record.BBox.height > 0)
      || record.points.length < 3) continue;
    obstacles.push({
      kind: '多边形',
      id: __text(item && item.PrimitiveId) || null,
      box: record.BBox,
      polygon: record,
      sourceType: 'schematic-polygon'
    });
  }
  return obstacles;
}

function __schematicHardObstacles(liveState) {
  const obstacles = [];
  for (const component of liveState.components || []) {
    const id = __text(component.PrimitiveId);
    const componentPins = liveState.pins && liveState.pins[id] || [];
    const pinPoints = componentPins
      .map((pin) => [__finite(pin.X), __finite(pin.Y)])
      .filter((point) => point[0] !== null && point[1] !== null);
    let box = __bounds(pinPoints);
    if (box) box = __expandBox(box, 12);
    else {
      const x = __finite(component.X);
      const y = __finite(component.Y);
      box = x === null || y === null ? null : __pointBox(x, y, 65);
    }
    if (box) {
      obstacles.push({
        kind: '器件',
        id: id || null,
        box
      });
    }
  }
  for (const [componentId, componentPins] of Object.entries(liveState.pins || {})) {
    for (const pin of Array.isArray(componentPins) ? componentPins : []) {
      const x = __finite(pin.X);
      const y = __finite(pin.Y);
      if (x === null || y === null) continue;
      const radius = Math.max(3, (__finite(pin.PinLength) || 10) / 2);
      obstacles.push({
        kind: '引脚',
        id: __text(pin.PrimitiveId) || componentId,
        box: __pointBox(x, y, radius)
      });
    }
  }
  return obstacles;
}

function __validateAttributeParams(p) {
  const source = p || {};
  const has = (key) => Object.prototype.hasOwnProperty.call(source, key);
  const requireNumber = (key, options) => {
    if (!has(key)) return;
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('pcb.modify_attribute 参数 ' + key + ' 必须为有限数值');
    }
    const opts = options || {};
    if (opts.integer && !Number.isInteger(value)) {
      throw new Error('pcb.modify_attribute 参数 ' + key + ' 必须为整数');
    }
    if (opts.positive && !(value > 0)) {
      throw new Error('pcb.modify_attribute 参数 ' + key + ' 必须大于 0');
    }
    if (opts.nonNegative && value < 0) {
      throw new Error('pcb.modify_attribute 参数 ' + key + ' 不能小于 0');
    }
  };
  requireNumber('x');
  requireNumber('y');
  requireNumber('rotation', { integer: true });
  requireNumber('fontSize', { positive: true });
  requireNumber('lineWidth', { positive: true });
  requireNumber('alignMode', { integer: true });
  requireNumber('layer', { integer: true });
  requireNumber('expansion', { nonNegative: true });
  if (has('layer') && typeof source.layer === 'number' && Number.isFinite(source.layer)
    && !__pcbImageLayers.has(source.layer)) {
    throw new Error('pcb.modify_attribute 参数 layer 不在允许层范围: ' + source.layer);
  }
  if (has('alignMode') && typeof source.alignMode === 'number' && Number.isFinite(source.alignMode)
    && ![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(source.alignMode)) {
    throw new Error('pcb.modify_attribute 参数 alignMode 不在 1..9: ' + source.alignMode);
  }
  for (const key of ['key', 'value', 'fontFamily']) {
    if (!has(key)) continue;
    if (typeof source[key] !== 'string' || !__text(source[key])) {
      throw new Error('pcb.modify_attribute 参数 ' + key + ' 必须为非空字符串');
    }
  }
  for (const key of ['keyVisible', 'valueVisible', 'reverse', 'mirror', 'primitiveLock']) {
    if (!has(key)) continue;
    if (typeof source[key] !== 'boolean') {
      throw new Error('pcb.modify_attribute 参数 ' + key + ' 必须为布尔值');
    }
  }
  return true;
}

function __rectangleStatesEqual(expected, actual) {
  const keys = [
    'TopLeftX', 'TopLeftY', 'Width', 'Height', 'CornerRadius',
    'Rotation', 'Color', 'FillColor', 'LineWidth'
  ].filter((key) => expected && expected[key] !== undefined);
  const mismatch = __mismatches(expected, actual, keys);
  return mismatch.length === 0;
}

async function __preflightAction(action) {
  await __loadContext();
  if (__contextError) throw __contextError;
  const p = action.params || {};
  const expectedProjectId = __text(__baseline.projectId);
  if (!__liveProjectId || __liveProjectId !== expectedProjectId) {
    throw new Error('工程 projectId 与基线不一致: ' + __liveProjectId + ' != ' + expectedProjectId);
  }

  if (action.type === 'sch.remove_rectangle') {
    if (!__plan.meta || __plan.meta.repairExistingFrames !== true || action.controlled !== true) {
      throw new Error('sch.remove_rectangle 仅允许 repairExistingFrames 模式且 controlled=true');
    }
    const allowedKeys = ['projectId', 'schematicName', 'pageName', 'primitiveId', 'x', 'y', 'width', 'height', 'rotation'];
    const paramKeys = Object.keys(p);
    const extraKeys = paramKeys.filter((key) => !allowedKeys.includes(key));
    if (extraKeys.length) throw new Error('sch.remove_rectangle 参数包含不允许字段: ' + extraKeys.join(', '));
    const missingKeys = allowedKeys.filter((key) => !Object.prototype.hasOwnProperty.call(p, key));
    if (missingKeys.length) throw new Error('sch.remove_rectangle 缺少必填字段: ' + missingKeys.join(', '));
    if (__text(p.projectId) !== __text(__baseline.projectId)) {
      throw new Error('sch.remove_rectangle projectId 与基线不一致');
    }
    for (const key of ['schematicName', 'pageName', 'primitiveId']) {
      if (typeof p[key] !== 'string' || !__text(p[key])) {
        throw new Error('sch.remove_rectangle ' + key + ' 必须为非空字符串');
      }
    }
    if (!['x', 'y', 'width', 'height', 'rotation'].every((key) => (
      typeof p[key] === 'number' && Number.isFinite(p[key])
    )) || !(p.width > 0) || !(p.height > 0) || p.rotation !== 0) {
      throw new Error('sch.remove_rectangle 坐标/尺寸/旋转参数不合法');
    }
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
    const liveState = await __liveSchematicPageState(page);
    const baselineRectangles = Array.isArray(expectedPage.rectangles) ? expectedPage.rectangles : [];
    const baselineIds = baselineRectangles.map((item) => __text(item && item.PrimitiveId)).filter(Boolean).sort();
    const liveIds = (liveState.rectangles || [])
      .map((item) => __text(item && item.PrimitiveId)).filter(Boolean).sort();
    if (__canonical(baselineIds) !== __canonical(liveIds)) {
      throw new Error('实时矩形图元集合与基线不一致');
    }
    const expectedRectangle = baselineRectangles.find((item) => (
      __text(item && item.PrimitiveId) === __text(p.primitiveId)
    ));
    if (!expectedRectangle) throw new Error('基线中不存在待删除旧技能矩形: ' + p.primitiveId);
    const liveRectangle = (liveState.rectangles || []).find((item) => (
      __text(item && item.PrimitiveId) === __text(p.primitiveId)
    ));
    if (!liveRectangle || !__rectangleStatesEqual(expectedRectangle, liveRectangle)) {
      throw new Error('目标旧技能矩形在实时页面中已变化: ' + p.primitiveId);
    }
    const liveBox = __normalizeBox(liveRectangle.BBox) || __rectangleFrameLive(liveRectangle);
    const frame = __rectangleFrameFromParams(p);
    if (!frame || !liveBox || !__boundsEqual(frame, liveBox, 0.02)) {
      throw new Error('删除参数与实时旧技能矩形边界不一致: ' + p.primitiveId);
    }
    const provenance = action.provenance || {};
    const recordedBox = __normalizeBox(provenance.recordedBox);
    // 历史记录为 TopLeft/Width/Height 核心框，实时 BBox 含线宽外扩；两者任一吻合即可。
    const liveCoreBox = (() => {
      const x = __finite(liveRectangle.TopLeftX);
      const y = __finite(liveRectangle.TopLeftY);
      const w = __finite(liveRectangle.Width);
      const h = __finite(liveRectangle.Height);
      if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) return null;
      return __normalizeBox({ minX: x, minY: y, maxX: x + w, maxY: y + h });
    })();
    const recordedMatchesLive = recordedBox && [liveBox, liveCoreBox].filter(Boolean).some((box) => (
      __boundsEqual(recordedBox, box, 0.02)
    ));
    if (!__text(provenance.sourceFile) || !recordedMatchesLive) {
      throw new Error('受控删除缺少可信历史来源或记录几何与实时矩形不一致: ' + p.primitiveId);
    }
    const state = __preflightVirtualState();
    const pageKey = __pageStateKey(page);
    const removed = state.removedIdsByPage.get(pageKey) || new Set();
    if (removed.has(__text(p.primitiveId))) {
      throw new Error('重复计划删除同一旧技能矩形: ' + p.primitiveId);
    }
    removed.add(__text(p.primitiveId));
    state.removedIdsByPage.set(pageKey, removed);
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pageUuid: page.uuid,
        primitiveId: p.primitiveId,
        targetBox: liveBox,
        provenanceSourceFile: __text(provenance.sourceFile),
        removedIdCount: removed.size
      }
    };
  }

  if (action.type === 'sch.add_rectangle') {
    const allowedKeys = ['projectId', 'schematicName', 'pageName', 'x', 'y', 'width', 'height', 'rotation'];
    const paramKeys = Object.keys(p);
    const extraKeys = paramKeys.filter((key) => !allowedKeys.includes(key));
    if (extraKeys.length) throw new Error('sch.add_rectangle 参数包含不允许字段: ' + extraKeys.join(', '));
    const missingKeys = allowedKeys.filter((key) => !Object.prototype.hasOwnProperty.call(p, key));
    if (missingKeys.length) throw new Error('sch.add_rectangle 缺少必填字段: ' + missingKeys.join(', '));
    if (typeof p.projectId !== 'string' || !__text(p.projectId)) {
      throw new Error('sch.add_rectangle projectId 必须为非空字符串');
    }
    if (__text(p.projectId) !== __text(__baseline.projectId)) {
      throw new Error('sch.add_rectangle projectId 与基线不一致');
    }
    if (typeof p.schematicName !== 'string' || !__text(p.schematicName)) {
      throw new Error('sch.add_rectangle schematicName 必须为非空字符串');
    }
    if (typeof p.pageName !== 'string' || !__text(p.pageName)) {
      throw new Error('sch.add_rectangle pageName 必须为非空字符串');
    }
    if (!['x', 'y', 'width', 'height', 'rotation'].every((key) => (
      typeof p[key] === 'number' && Number.isFinite(p[key])
    ))) {
      throw new Error('sch.add_rectangle 坐标/尺寸/旋转必须为有限数值');
    }
    if (!(p.width > 0) || !(p.height > 0)) {
      throw new Error('sch.add_rectangle width/height 必须大于 0');
    }
    if (p.rotation !== 0) {
      throw new Error('sch.add_rectangle rotation 必须为 0');
    }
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
    const frame = __rectangleFrameFromParams(p);
    if (!frame) throw new Error('矩形参数无法形成有效几何边界');
    if (!__rectInside(frame, liveGeometry)) throw new Error('新增矩形超出实时页面边界');
    const titleBlockInfo = __titleBlockInfo(expectedPage);
    if (titleBlockInfo.status === 'manual') {
      throw new Error('标题栏几何不可用，需人工确认，禁止继续放置模块框: ' + titleBlockInfo.reason);
    }
    if (titleBlockInfo.status === 'ready' && titleBlockInfo.box && __rectIntersects(frame, titleBlockInfo.box)) {
      throw new Error('新增矩形与标题栏固定障碍冲突');
    }

    const liveState = await __liveSchematicPageState(page);
    const baselineRectangles = Array.isArray(expectedPage.rectangles) ? expectedPage.rectangles : [];
    const baselineIds = baselineRectangles.map((item) => __text(item && item.PrimitiveId)).filter(Boolean).sort();
    const liveIds = (liveState.rectangles || [])
      .map((item) => __text(item && item.PrimitiveId)).filter(Boolean).sort();
    if (__canonical(baselineIds) !== __canonical(liveIds)) {
      throw new Error('实时矩形图元集合与基线不一致');
    }
    for (const expectedRectangle of baselineRectangles) {
      const liveRectangle = (liveState.rectangles || []).find((item) => (
        __text(item.PrimitiveId) === __text(expectedRectangle.PrimitiveId)
      ));
      if (!liveRectangle || !__rectangleStatesEqual(expectedRectangle, liveRectangle)) {
        throw new Error('目标页面矩形已变化: ' + (expectedRectangle.PrimitiveId || '未知 ID'));
      }
      const expectedBox = __rectangleFrameLive(expectedRectangle);
      const liveBox = __normalizeBox(liveRectangle.BBox) || __rectangleFrameLive(liveRectangle);
      if (expectedBox && liveBox && !__boundsEqual(expectedBox, liveBox, 0.2)) {
        throw new Error('目标页面矩形边界已变化: ' + (expectedRectangle.PrimitiveId || '未知 ID'));
      }
    }

    const targetTitleId = __text(action.target && action.target.titlePrimitiveId);
    const liveTitles = (liveState.texts || [])
      .map((item) => ({
        id: __text(item && item.PrimitiveId),
        content: __text(item && item.Content),
        box: __normalizeBox(item && item.BBox)
      }))
      .filter((item) => item.content.startsWith('◆') && item.box);
    const otherTitleCollision = liveTitles.find((item) => (
      item.id !== targetTitleId && __rectIntersects(frame, item.box)
    ));
    if (otherTitleCollision) {
      throw new Error('新增矩形与另一模块标题相交: ' + (otherTitleCollision.id || otherTitleCollision.content));
    }
    let targetTitle = null;
    if (targetTitleId) {
      targetTitle = liveTitles.find((item) => item.id === targetTitleId) || null;
      if (!targetTitle) throw new Error('指定模块标题在实时页面中不存在');
      if (!__rectInside(targetTitle.box, frame)) {
        throw new Error('新增矩形未完整覆盖指定模块标题');
      }
    }

    const state = __preflightVirtualState();
    const pageKey = __pageStateKey(page);
    const virtualRows = state.rectanglesByPage.get(pageKey) || [];
    const baselinePolygons = Array.isArray(expectedPage.polygons) ? expectedPage.polygons : [];
    const livePolygons = Array.isArray(liveState.polygons) && liveState.polygons.length
      ? liveState.polygons
      : (state.polygonsByPage.get(pageKey) || baselinePolygons);
    const polygonObstacles = __schematicPolygonObstacles(
      livePolygons.length ? livePolygons : baselinePolygons
    );
    // 模块分区框按“完整包围所属模块内容”生成，因此不再把器件/引脚当边框障碍；
    // 只校验不与其他模块框、既有矩形、有效闭合多边形重叠。
    const removedIdSet = state.removedIdsByPage.get(pageKey) || new Set();
    const existingRectangleObstacles = (liveState.rectangles || []).map((item) => ({
      kind: '矩形',
      id: __text(item && item.PrimitiveId) || null,
      box: __normalizeBox(item && item.BBox) || __rectangleFrameLive(item)
    })).filter((item) => item.box && !removedIdSet.has(__text(item.id)));
    const hardObstacles = existingRectangleObstacles
      .concat(virtualRows.filter((item) => !removedIdSet.has(__text(item && item.PrimitiveId))).map((item) => ({
        kind: '矩形',
        id: __text(item && item.PrimitiveId) || null,
        box: __rectangleFrameLive(item)
      })))
      .concat(polygonObstacles);
    const hardCollision = hardObstacles.find((obstacle) => __frameHitsObstacle(obstacle, frame));
    if (hardCollision) {
      throw new Error(
        '新增矩形边界或区域与'
        + hardCollision.kind
        + ' '
        + (hardCollision.id || '')
        + (hardCollision.kind === '多边形' ? '（有效闭合多边形）' : '')
        + ' 冲突'
      );
    }
    virtualRows.push({
      PrimitiveId: '__planned_' + __text(action.id),
      TopLeftX: p.x,
      TopLeftY: p.y,
      Width: p.width,
      Height: p.height,
      Rotation: p.rotation,
      BBox: frame
    });
    state.rectanglesByPage.set(pageKey, virtualRows);
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pageUuid: page.uuid,
        pageGeometry: liveGeometry,
        rectangleFrame: frame,
        baselineRectangleIds: baselineIds,
        liveRectangleCount: liveIds.length,
        baselinePolygonCount: baselinePolygons.length,
        livePolygonCount: livePolygons.length,
        validClosedPolygonCount: polygonObstacles.length,
        targetTitle: targetTitle ? {
          PrimitiveId: targetTitle.id,
          Content: targetTitle.content,
          BBox: targetTitle.box
        } : null,
        otherTitleCollisionCount: 0,
        hardObstacleCount: hardObstacles.length,
        hardCollisionCount: 0
      }
    };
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

  if (action.type === 'pcb.beautify_routing') {
    if (!__pcbInfo || !__pcbInfo.uuid) throw new Error('工程中没有可用 PCB 文档');
    const routingNet = __text(p.net);
    const routingLayer = __finite(p.layer);
    if (!routingNet) throw new Error('pcb.beautify_routing 缺少 net');
    if (routingLayer !== 1 && routingLayer !== 2) throw new Error('pcb.beautify_routing 仅支持 1(顶层)/2(底层) 铜层');
    const removeIds = Array.isArray(p.removeLineIds) ? p.removeLineIds.map(__text).filter(Boolean) : [];
    const createLines = Array.isArray(p.createLines) ? p.createLines : [];
    if (!removeIds.length) throw new Error('pcb.beautify_routing 缺少 removeLineIds');
    if (!createLines.length) throw new Error('pcb.beautify_routing 缺少 createLines');
    const baseLines = (__baseline.pcb && __baseline.pcb.lines) || [];
    for (const id of removeIds) {
      const expected = baseLines.find((item) => __text(item.PrimitiveId) === id);
      if (!expected) throw new Error('基线中不存在待替换走线: ' + id);
      const live = await __readPcbState('line', id);
      const mismatch = __mismatches(expected, live, __targetKeys.line);
      if (mismatch.length) throw new Error('待替换走线已变化: ' + id + ' ' + JSON.stringify(mismatch));
      if (__text(live.Net) !== routingNet || __finite(live.Layer) !== routingLayer) {
        throw new Error('待替换走线网络/层与动作不一致: ' + id);
      }
      if (live.PrimitiveLock === true) throw new Error('待替换走线已锁定，禁止精简: ' + id);
    }
    for (const seg of createLines) {
      if (!seg || ![seg.startX, seg.startY, seg.endX, seg.endY].every((v) => __finite(v) !== null)) {
        throw new Error('精简直线坐标非法');
      }
      if (!__pointInside(seg.startX, seg.startY, liveBounds) || !__pointInside(seg.endX, seg.endY, liveBounds)) {
        throw new Error('精简后走线端点超出实时板框');
      }
    }
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pcbUuid: __pcbInfo.uuid,
        boardBounds: liveBounds,
        net: routingNet,
        layer: routingLayer,
        removeCount: removeIds.length,
        createCount: createLines.length
      }
    };
  }

  if (action.type === 'pcb.add_copper_pour') {
    if (!__pcbInfo || !__pcbInfo.uuid) throw new Error('工程中没有可用 PCB 文档');
    const pourLayer = __finite(p.layer);
    if (pourLayer !== 1 && pourLayer !== 2) throw new Error('铺铜层仅支持 1(顶层)/2(底层)');
    if (p.fillMethod !== undefined && !['solid', '45grid', '90grid'].includes(__text(p.fillMethod))) {
      throw new Error('铺铜填充方法不支持: ' + __text(p.fillMethod));
    }
    if (!liveBounds || !(liveBounds.width > 0) || !(liveBounds.height > 0)) {
      throw new Error('实时 PCB 缺少有效板框，禁止创建铺铜');
    }
    if (p.polygonSource !== null && p.polygonSource !== undefined
      && (!Array.isArray(p.polygonSource) || p.polygonSource.length < 3)) {
      throw new Error('计划携带的铺铜多边形源数组非法');
    }
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pcbUuid: __pcbInfo.uuid,
        boardBounds: liveBounds,
        layer: pourLayer,
        net: __text(p.net) || ''
      }
    };
  }

  if (action.type === 'pcb.add_thermal_vias') {
    if (action.controlled !== true || p.controlled !== true) {
      throw new Error('pcb.add_thermal_vias 仅允许 controlled=true 动作');
    }
    const viaSpecs = Array.isArray(p.vias) ? p.vias : [];
    if (!viaSpecs.length) throw new Error('pcb.add_thermal_vias 缺少 vias');
    for (const via of viaSpecs) {
      if (!via || !(via.diameter > via.holeDiameter)) throw new Error('过孔外径必须大于孔径');
      const frame = __pointBox(via.x, via.y, via.diameter / 2);
      if (!__rectInside(frame, liveBounds)) throw new Error('待创建散热过孔外缘超出实时板框');
    }
    const thermalPadId = __text(p.padPrimitiveId);
    const basePad = thermalPadId
      ? (__baseline.pcb && Array.isArray(__baseline.pcb.pads) ? __baseline.pcb.pads : [])
        .find((row) => __text(row && row.PrimitiveId) === thermalPadId)
      : null;
    if (!basePad) throw new Error('基线中不存在目标散热焊盘: ' + thermalPadId);
    if (__text(basePad.Net) !== __text(p.net)) throw new Error('目标散热焊盘网络已变化: 基线 ' + __text(basePad.Net) + ' / 动作 ' + __text(p.net));
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pcbUuid: __pcbInfo.uuid,
        boardBounds: liveBounds,
        target: basePad,
        viaCount: viaSpecs.length
      }
    };
  }

  if (action.type === 'pcb.modify_board_outline') {
    if (action.controlled !== true || p.controlled !== true) {
      throw new Error('pcb.modify_board_outline 仅允许 controlled=true 动作');
    }
    const outlineObjects = await __getAll(() => eda.pcb_PrimitivePolyline.getAll(), 3);
    const outlineStates = (Array.isArray(outlineObjects) ? outlineObjects : []).map((item) => __state(item));
    const outlines = outlineStates.filter((item) => __finite(item.Layer) === 11);
    const targetOutline = outlines.find((item) => __text(item.PrimitiveId) === __text(p.outlinePrimitiveId)) || outlines[0] || null;
    if (!targetOutline) throw new Error('实时 PCB 未找到 Layer11 板框');
    if (__text(p.outlinePrimitiveId) && __text(targetOutline.PrimitiveId) !== __text(p.outlinePrimitiveId)) {
      throw new Error('实时 Layer11 板框 PrimitiveId 与计划不一致');
    }
    const liveOutlineSource = __polygonSourceOf(targetOutline.Polygon || targetOutline.polygon);
    if (!liveOutlineSource) throw new Error('实时板框缺少多边形源');
    if (!__samePolygonSource(liveOutlineSource, p.baselinePolygonSource, 0.1)) {
      throw new Error('实时板框轮廓已变化，与计划基线不一致');
    }
    if (!Array.isArray(p.newPolygonSource) || p.newPolygonSource.length < 3) {
      throw new Error('计划缺少新板框多边形源');
    }
    const pourObjects = await __getAll(() => eda.pcb_PrimitivePour.getAll(), 3);
    const pourStates = (Array.isArray(pourObjects) ? pourObjects : []).map((item) => __state(item))
      .filter((row) => __text(row.PrimitiveId));
    const plannedPours = Array.isArray(p.pours) ? p.pours : [];
    if (pourStates.length !== plannedPours.length) {
      throw new Error('实时铺铜数量与计划基线不一致: 实时 ' + pourStates.length + ' / 计划 ' + plannedPours.length);
    }
    for (const planned of plannedPours) {
      if (!planned.primitiveId) continue;
      const livePour = pourStates.find((row) => __text(row.PrimitiveId) === __text(planned.primitiveId));
      if (!livePour) throw new Error('实时铺铜缺失: ' + planned.primitiveId);
      if (__text(livePour.Net) !== __text(planned.net) || __finite(livePour.Layer) !== __finite(planned.layer)) {
        throw new Error('实时铺铜参数已变化: ' + planned.primitiveId);
      }
    }
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pcbUuid: __pcbInfo.uuid,
        boardBounds: liveBounds,
        outlinePrimitiveId: targetOutline.PrimitiveId,
        outlineSource: liveOutlineSource,
        pourCount: pourStates.length
      }
    };
  }

  if (action.type === 'pcb.modify_attribute') {
    const targetId = __text(p.primitiveId);
    if (!targetId) throw new Error('pcb.modify_attribute 缺少 primitiveId');
    const allowedKeys = Object.keys(__attributeFieldMap);
    const paramKeys = Object.keys(p);
    const unknownKeys = paramKeys.filter((key) => key !== 'primitiveId' && !allowedKeys.includes(key));
    if (unknownKeys.length) {
      throw new Error('pcb.modify_attribute 参数包含不允许字段: ' + unknownKeys.join(', '));
    }
    const effects = paramKeys.filter((key) => key !== 'primitiveId');
    if (!effects.length) throw new Error('属性修改缺少实际变化字段');
    __validateAttributeParams(p);

    const live = await __ensureLivePcbPreflightState(liveBounds);
    const baselinePcb = __baseline.pcb || {};
    const baselineAttributes = Array.isArray(baselinePcb.attributes) && baselinePcb.attributes.length
      ? baselinePcb.attributes
      : (baselinePcb.designators || []);
    const expected = baselineAttributes.find((item) => (
      __text(item && item.PrimitiveId) === targetId
    )) || null;
    if (!expected) throw new Error('基线中不存在目标 PCB 属性');
    const liveAttributes = Array.isArray(live.attributes) ? live.attributes : [];
    const current = liveAttributes.find((item) => (
      __text(item && item.PrimitiveId) === targetId
    )) || null;
    if (!current) throw new Error('目标 PCB 属性在实时工程中不存在');
    const mismatch = __mismatches(expected, current, __targetKeys.attribute);
    if (mismatch.length) throw new Error('目标 PCB 属性已变化: ' + JSON.stringify(mismatch));

    const isDesignator = __text(current.Key) === 'Designator';
    if (isDesignator) {
      if (![3, 4].includes(__finite(current.Layer))) {
        throw new Error('目标 PCB 位号原始 Layer 必须为 3 或 4');
      }
      if (current.ValueVisible !== true) throw new Error('目标 PCB 位号当前不可见，禁止自动移动');
      if (current.PrimitiveLock === true) throw new Error('目标 PCB 位号已锁定，禁止修改');
      if (Object.prototype.hasOwnProperty.call(p, 'key') && __text(p.key) !== 'Designator') {
        throw new Error('位号属性禁止将 Key 修改为非 Designator');
      }
    }

    const final = Object.assign({}, current);
    for (const key of effects) {
      final[__attributeFieldMap[key]] = p[key];
    }
    const finalLayer = __finite(final.Layer);
    const finalX = __finite(final.X);
    const finalY = __finite(final.Y);
    const finalRotation = __finite(final.Rotation);
    const finalFontSize = __finite(final.FontSize);
    const finalLineWidth = __finite(final.LineWidth);
    const finalAlignMode = __finite(final.AlignMode);
    const finalExpansion = __finite(final.Expansion);
    if ([finalLayer, finalX, finalY, finalRotation, finalFontSize, finalLineWidth, finalAlignMode, finalExpansion]
      .includes(null)) {
      throw new Error('属性最终数值字段不完整');
    }
    if (!(finalFontSize > 0) || !(finalLineWidth > 0)) throw new Error('属性最终字号与线宽必须大于 0');
    if (![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(finalAlignMode)) throw new Error('属性最终 alignMode 非法');
    if (finalExpansion < 0) throw new Error('属性最终 expansion 不能小于 0');
    if (typeof final.Key !== 'string' || !__text(final.Key)) throw new Error('属性最终 Key 必须为非空字符串');
    if (typeof final.Value !== 'string') throw new Error('属性最终 Value 必须为字符串');
    if (typeof final.FontFamily !== 'string') throw new Error('属性最终 fontFamily 必须为字符串');
    for (const key of ['KeyVisible', 'ValueVisible', 'Reverse', 'Mirror', 'PrimitiveLock']) {
      if (typeof final[key] !== 'boolean') throw new Error('属性最终布尔字段非法: ' + key);
    }
    if (isDesignator) {
      if (![3, 4].includes(finalLayer)) throw new Error('位号最终 Layer 必须为 3 或 4');
      if (final.ValueVisible !== true) throw new Error('位号最终 valueVisible 必须保持 true');
      if (final.PrimitiveLock !== false) throw new Error('位号最终 primitiveLock 必须保持 false');
      if (__text(final.Key) !== 'Designator') throw new Error('位号最终 Key 必须保持 Designator');
    } else if (!__pcbImageLayers.has(finalLayer)) {
      throw new Error('属性最终 Layer 非法: ' + final.Layer);
    }

    const visible = final.KeyVisible === true || final.ValueVisible === true;
    const positionalOnly = effects.every((key) => key === 'x' || key === 'y');
    let frame = null;
    if (visible) {
      const originalFrame = __designatorFrameLive(current);
      frame = positionalOnly && originalFrame
        ? __translateBox(
          originalFrame,
          finalX - (__finite(current.X) || 0),
          finalY - (__finite(current.Y) || 0)
        )
        : __pcbTextFrame(Object.assign({}, final, {
          BBox: null,
          Text: __designatorContent(final)
        }), 'Text', 0);
      if (!frame) throw new Error((isDesignator ? '位号' : '属性') + '最终位置无法计算有效文本框');
      if (!__rectInside(frame, liveBounds)) {
        throw new Error((isDesignator ? '位号' : '属性') + '最终文本框超出实时板框');
      }
    }

    const safetyMargin = 12;
    let obstacles = [];
    if (visible) {
      obstacles = __pcbObstaclesForPreflight([targetId]);
      // 候选为文本/位号：不得豁免任何封装内建丝印、板级丝印或焊盘
      const collision = __pcbObstaclesHit(obstacles, frame, safetyMargin, {
        sourceType: isDesignator ? 'designator' : 'attribute',
        id: targetId,
        componentId: null
      });
      if (collision) {
        throw new Error(
          (isDesignator ? '位号' : '属性')
          + '目标位置与' + collision.kind + ' ' + (collision.id || '')
          + ' 的安全间距不足 ' + safetyMargin
        );
      }
    }
    const state = __preflightVirtualState();
    state.designators.set(targetId, Object.assign({}, final, {
      BBox: frame,
      BBoxSource: 'apply-virtual-readback'
    }));
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pcbUuid: __pcbInfo.uuid,
        boardBounds: liveBounds,
        target: current,
        final,
        frame,
        safetyMargin,
        attributeKind: isDesignator ? 'Designator' : 'Attribute',
        identity: {
          PrimitiveId: current.PrimitiveId !== undefined ? current.PrimitiveId : null,
          ParentPrimitiveId: current.ParentPrimitiveId !== undefined ? current.ParentPrimitiveId : null
        },
        obstacleCount: obstacles.length,
        builtinSilkObstacleCount: obstacles.filter((item) => item.sourceType === 'footprint-builtin').length,
        collisionCount: 0
      }
    };
  }

  if (action.type === 'pcb.move_component') {
    // 自主化（2026-12-29）：受控移动器件前置复核。
    if (action.controlled !== true || p.controlled !== true) {
      throw new Error('pcb.move_component 仅允许 controlled=true 动作');
    }
    const targetId = __text(p.primitiveId);
    if (!targetId) throw new Error('pcb.move_component 缺少 primitiveId');
    const liveBounds = await __liveBoardBounds();
    await __openDocument(__pcbInfo.uuid);
    const current = await __readPcbState('component', targetId);
    if (!current || current.PrimitiveId === undefined) throw new Error('目标器件在实时工程中不存在: ' + targetId);
    const baselineX = __finite(p.baselineX);
    const baselineY = __finite(p.baselineY);
    // 单位口径与执行分支一致：PCB 坐标为 mil，优先使用 maxOffsetUnits。
    const coordinateUnit = __text(p.coordinateUnit) || 'mil';
    const MIL_PER_MM_PRE = 39.37007874015748;
    let maxOffset = __finite(p.maxOffsetUnits);
    if (maxOffset === null) {
      const maxOffsetMm = __finite(p.maxOffsetMm) || 2.0;
      maxOffset = coordinateUnit === 'mil' ? maxOffsetMm * MIL_PER_MM_PRE : maxOffsetMm;
    }
    // 基线复核：实时器件当前位置须与计划基线一致（未被外部改动）。
    if (baselineX !== null && Math.abs((__finite(current.X) || 0) - baselineX) > 0.02) {
      throw new Error('器件 X 基线已变化: 基线 ' + baselineX + ' 实时 ' + current.X);
    }
    if (baselineY !== null && Math.abs((__finite(current.Y) || 0) - baselineY) > 0.02) {
      throw new Error('器件 Y 基线已变化: 基线 ' + baselineY + ' 实时 ' + current.Y);
    }
    const nx = __finite(p.x);
    const ny = __finite(p.y);
    if (nx === null || ny === null) throw new Error('pcb.move_component 缺少目标 x/y');
    // 偏移上限（按实时位置计算，容差随单位）。
    const realX = __finite(current.X) !== null ? __finite(current.X) : (baselineX === null ? 0 : baselineX);
    const realY = __finite(current.Y) !== null ? __finite(current.Y) : (baselineY === null ? 0 : baselineY);
    const offsetDist = Math.hypot(nx - realX, ny - realY);
    if (offsetDist > maxOffset + (coordinateUnit === 'mil' ? 0.01 : 0.001)) {
      throw new Error('pcb.move_component 偏移 ' + offsetDist.toFixed(2) + coordinateUnit + ' 超过上限 ' + maxOffset.toFixed(2) + coordinateUnit);
    }
    // 板内约束。
    if (!__pointInside(nx, ny, liveBounds)) {
      throw new Error('器件目标位置 (' + nx + ',' + ny + ') 越出实时板框');
    }
    const state = __preflightVirtualState();
    state.movedComponents.set(targetId, Object.assign({}, current, { X: nx, Y: ny }));
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pcbUuid: __pcbInfo.uuid,
        boardBounds: liveBounds,
        target: current,
        targetX: nx,
        targetY: ny,
        offsetMm: __finite(p.maxOffsetMm),
        offsetDistMm: commonRound(offsetDist, 3),
        keepoutProtection: p.keepoutProtection === true
      }
    };
  }

  if (action.type === 'pcb.modify_silk') {
    if (action.controlled !== true || p.controlled !== true) {
      throw new Error('pcb.modify_silk 仅允许 controlled=true 动作');
    }
    const silkId = __text(p.silkPrimitiveId);
    if (!silkId) throw new Error('pcb.modify_silk 缺少 silkPrimitiveId');
    await __openDocument(__pcbInfo.uuid);
    const current = await __readPcbState('attribute', silkId);
    if (!current || current.PrimitiveId === undefined) throw new Error('目标丝印图元在实时工程中不存在: ' + silkId);
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pcbUuid: __pcbInfo.uuid,
        silkPrimitiveId: silkId,
        target: current,
        action: p.action || 'clip'
      }
    };
  }

  if (action.type === 'sch.move_component') {
    // 原理图器件原点网格对齐的前置复核：目标页面/器件存在、目标坐标为有限数。
    const page = __findSchematicPage(p);
    if (!page) throw new Error('实时工程中不存在目标原理图页面: ' + __text(p.schematicName) + '/' + __text(p.pageName));
    const schPrimitiveId = __text(p.primitiveId);
    if (!schPrimitiveId) throw new Error('sch.move_component 缺少 primitiveId');
    const nxSch = __finite(p.x);
    const nySch = __finite(p.y);
    if (nxSch === null || nySch === null) throw new Error('sch.move_component 缺少目标 x/y');
    await __openDocument(page.uuid);
    const schObjects = await __getAll(() => eda.sch_PrimitiveComponent.getAll(), 3);
    const schCurrent = (Array.isArray(schObjects) ? schObjects : [])
      .map((item) => __state(item))
      .find((item) => __text(item.PrimitiveId) === schPrimitiveId);
    if (!schCurrent) throw new Error('目标原理图器件在实时页面中不存在: ' + schPrimitiveId);
    return {
      ok: true,
      evidence: {
        liveProjectId: __liveProjectId,
        pageUuid: page.uuid,
        target: schCurrent,
        targetX: nxSch,
        targetY: nySch
      }
    };
  }

  if (action.type === 'sch.modify_string') {
    // 2026-12-30：技能戳文本迁移/刷新前置复核。
    if (action.controlled !== true || p.controlled !== true) {
      throw new Error('sch.modify_string 仅允许 controlled=true 动作');
    }
    const page = __findSchematicPage(p);
    if (!page) throw new Error('实时工程中不存在目标原理图页面: ' + __text(p.schematicName) + '/' + __text(p.pageName));
    const textId = __text(p.primitiveId);
    if (!textId) throw new Error('sch.modify_string 缺少 primitiveId');
    const nx = __finite(p.x);
    const ny = __finite(p.y);
    if (nx === null || ny === null || !__text(p.content)) throw new Error('sch.modify_string 缺少目标 x/y/content');
    await __openDocument(page.uuid);
    const texts = await __getAll(() => eda.sch_PrimitiveText.getAll(), 3);
    const current = (Array.isArray(texts) ? texts : [])
      .map((item) => __state(item))
      .find((item) => __text(item.PrimitiveId) === textId);
    if (!current) throw new Error('目标原理图文本在实时页面中不存在: ' + textId);
    if (!/JLC[\s_-]*EDA[\s_-]*LIVE/i.test(__text(current.Content))) {
      throw new Error('sch.modify_string 仅允许修改技能自身版本戳文本: ' + textId);
    }
    return { ok: true, evidence: { liveProjectId: __liveProjectId, pageUuid: page.uuid, target: current, targetX: nx, targetY: ny } };
  }

  if (action.type === 'sch.apply_layout') {
    // 2026-12-30：原理图连线保持式批量布局前置复核。
    if (action.controlled !== true || p.controlled !== true) {
      throw new Error('sch.apply_layout 仅允许 controlled=true 动作');
    }
    const page = __findSchematicPage(p);
    if (!page) throw new Error('实时工程中不存在目标原理图页面: ' + __text(p.schematicName) + '/' + __text(p.pageName));
    const moves = Array.isArray(p.moves) ? p.moves : [];
    if (!moves.length) throw new Error('sch.apply_layout moves 不能为空');
    await __openDocument(page.uuid);
    const schObjects = await __getAll(() => eda.sch_PrimitiveComponent.getAll(), 3);
    const liveIds = new Set((Array.isArray(schObjects) ? schObjects : []).map((item) => __text(__state(item).PrimitiveId)));
    for (const move of moves) {
      const id = __text(move && move.primitiveId);
      if (!id || !liveIds.has(id)) throw new Error('sch.apply_layout 器件在实时页面不存在: ' + id);
      if (__finite(move.x) === null || __finite(move.y) === null) throw new Error('sch.apply_layout 移动缺少合法 x/y: ' + id);
    }
    return { ok: true, evidence: { liveProjectId: __liveProjectId, pageUuid: page.uuid, moveCount: moves.length } };
  }

  if (action.type === 'pcb.auto_relayout' || action.type === 'pcb.apply_layout_plan') {
    // 2026-12-30：PCB 全局重布局前置复核（原生盲排或大模型布局计划）。
    if (action.controlled !== true || p.controlled !== true) {
      throw new Error(action.type + ' 仅允许 controlled=true 动作');
    }
    await __openDocument(__pcbInfo.uuid);
    const liveBounds = await __liveBoardBounds();
    if (!liveBounds) throw new Error('实时 PCB 缺少有效板框');
    if (action.type === 'pcb.apply_layout_plan') {
      const moves = Array.isArray(p.moves) ? p.moves : [];
      if (!moves.length || moves.length > 60) throw new Error('pcb.apply_layout_plan moves 数量必须在 1..60');
      const comps = await __getAll(() => eda.pcb_PrimitiveComponent.getAll(), 3);
      const byId = new Map((Array.isArray(comps) ? comps : []).map((c) => [__text(__state(c).PrimitiveId), __state(c)]));
      const byDesignator = new Map((Array.isArray(comps) ? comps : []).map((c) => [__text(__state(c).Designator), __state(c)]));
      for (const move of moves) {
        const current = (move.primitiveId && byId.get(__text(move.primitiveId)))
          || (move.designator && byDesignator.get(__text(move.designator)));
        if (!current) throw new Error('布局计划器件在实时 PCB 不存在: ' + __text(move.primitiveId || move.designator));
        const nx = __finite(move.x);
        const ny = __finite(move.y);
        if (nx === null || ny === null || !__pointInside(nx, ny, liveBounds)) {
          throw new Error('布局计划目标点越出实时板框: ' + __text(move.primitiveId || move.designator));
        }
      }
    }
    return { ok: true, evidence: { liveProjectId: __liveProjectId, pcbUuid: __pcbInfo.uuid, boardBounds: liveBounds, engine: p.engine || 'plan' } };
  }

  throw new Error('不支持的实时动作: ' + action.type);
}

function commonRound(value, digits) {
  const f = __finite(value);
  if (f === null) return null;
  const scale = 10 ** (digits || 2);
  return Math.round(f * scale) / scale;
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

// 2026-12-30：连线保持式原理图器件移动。
// 实测 sch_PrimitiveComponent.modify 只移动器件原点，附着导线端点/网络标签不跟随，
// 2026-12-29 曾导致网表 26→25、ERC 2→7、PCB DRC Netlist Error 1。
// 本助手同步：①与器件引脚旧坐标重合的导线顶点（端点随引脚拉伸）；②锚定在这些顶点上的属性；
// 最后移动器件本体，并返回完整回滚描述符。
async function __safeSchMoveComponent(componentId, nx, ny, rotation) {
  const comps = await __getAll(() => eda.sch_PrimitiveComponent.getAll(), 3);
  const before = (Array.isArray(comps) ? comps : [])
    .map((item) => __state(item))
    .find((item) => __text(item.PrimitiveId) === __text(componentId));
  if (!before) throw new Error('__safeSchMoveComponent 器件不存在: ' + componentId);
  const ox = __finite(before.X);
  const oy = __finite(before.Y);
  const dx = __finite(nx) - ox;
  const dy = __finite(ny) - oy;
  const rollback = { componentId: __text(componentId), from: { x: ox, y: oy, rotation: __finite(before.Rotation) }, wires: [], attrs: [] };
  const rotationDelta = (rotation === undefined || rotation === null) ? 0 : Math.abs((__finite(before.Rotation) || 0) - rotation);
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 && rotationDelta < 1e-6) {
    return { before, after: before, dx: 0, dy: 0, movedWires: 0, movedAttrs: 0, rollback };
  }
  const pinPoints = new Set();
  let pins = [];
  try {
    pins = await __getAll(() => eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(componentId), 3);
  } catch (pinError) { pins = []; }
  for (const pin of Array.isArray(pins) ? pins : []) {
    const st = __state(pin);
    const px = __finite(st.X);
    const py = __finite(st.Y);
    if (px !== null && py !== null) pinPoints.add(px.toFixed(2) + ',' + py.toFixed(2));
  }
  const pointKey = (x, y) => __finite(x).toFixed(2) + ',' + __finite(y).toFixed(2);
  const isPinPoint = (x, y) => pinPoints.has(pointKey(x, y));
  const touchedWireIds = new Set();
  const movedOrigins = new Set();
  const wires = await __getAll(() => eda.sch_PrimitiveWire.getAll(), 3);
  for (const wire of Array.isArray(wires) ? wires : []) {
    const st = __state(wire);
    const line = Array.isArray(st.Line) ? st.Line : null;
    if (!line || !line.length) continue;
    const flat = (line.length && Array.isArray(line[0]))
      ? line.reduce((acc, seg) => acc.concat(seg), [])
      : line.slice();
    let changed = false;
    const next = flat.slice();
    for (let i = 0; i + 1 < next.length; i += 2) {
      if (isPinPoint(next[i], next[i + 1])) {
        const wireId = __text(st.PrimitiveId);
        if (!touchedWireIds.has(wireId)) {
          rollback.wires.push({ id: wireId, line: flat.slice() });
          touchedWireIds.add(wireId);
        }
        movedOrigins.add(pointKey(next[i], next[i + 1]));
        next[i] = __round(__finite(next[i]) + dx, 3);
        next[i + 1] = __round(__finite(next[i + 1]) + dy, 3);
        changed = true;
      }
    }
    if (changed) {
      await eda.sch_PrimitiveWire.modify(__text(st.PrimitiveId), { line: next });
      await __sleep(60);
    }
  }
  if (movedOrigins.size) {
    try {
      const attrs = await __getAll(() => eda.sch_PrimitiveAttribute.getAll(), 3);
      for (const attr of Array.isArray(attrs) ? attrs : []) {
        const st = __state(attr);
        const ax = __finite(st.X);
        const ay = __finite(st.Y);
        if (ax === null || ay === null) continue;
        if (movedOrigins.has(pointKey(ax, ay))) {
          rollback.attrs.push({ id: __text(st.PrimitiveId), x: ax, y: ay });
          try {
            await eda.sch_PrimitiveAttribute.modify(__text(st.PrimitiveId), {
              x: __round(ax + dx, 3),
              y: __round(ay + dy, 3)
            });
          } catch (attrError) { /* 标签联动失败不阻断主移动 */ }
        }
      }
    } catch (attrCollectError) { /* 属性通道不可用时忽略 */ }
  }
  const props = { x: nx, y: ny };
  if (rotation !== undefined && rotation !== null) props.rotation = rotation;
  const modified = await eda.sch_PrimitiveComponent.modify(componentId, props);
  if (!modified) throw new Error('SCH_PrimitiveComponent.modify 返回 undefined: ' + componentId);
  await __sleep(250);
  return {
    before,
    after: __state(modified),
    dx,
    dy,
    movedWires: rollback.wires.length,
    movedAttrs: rollback.attrs.length,
    rollback
  };
}

async function __rollbackSafeSchMove(descriptor) {
  if (!descriptor) return;
  for (const wire of descriptor.wires || []) {
    try { await eda.sch_PrimitiveWire.modify(wire.id, { line: wire.line }); } catch (wireError) { /* 尽力回滚 */ }
  }
  for (const attr of descriptor.attrs || []) {
    try { await eda.sch_PrimitiveAttribute.modify(attr.id, { x: attr.x, y: attr.y }); } catch (attrError) { /* 尽力回滚 */ }
  }
  const from = descriptor.from || {};
  try {
    await eda.sch_PrimitiveComponent.modify(descriptor.componentId, {
      x: from.x,
      y: from.y,
      rotation: from.rotation
    });
  } catch (compError) { /* 尽力回滚 */ }
  await __sleep(200);
}

// 统一 DRC 失败判定：state=failed 或违规数超过动作允许上限（布局/移动/丝印降级同一口径）。
function __drcGateFailed(drc, maxViolations) {
  if (!drc) return false;
  if (__text(drc.state) === 'failed') return true;
  const total = __finite(drc.totalCount);
  return total !== null && total > (__finite(maxViolations) || 0);
}

// 2027-01-02（第五轮 O7c）：旋转后位号朝向恢复结果校验统一入口；
// 任一 failed 计数、errors 或未成功项都必须抛错进入 apply_layout_plan 的 catch 回滚（不得仅告警后置 readbackValid=true）。
function __assertDesignatorRestoreClean(designatorNormalize) {
  const failedItems = Array.isArray(designatorNormalize && designatorNormalize.items)
    ? designatorNormalize.items.filter((item) => item && item.ok === false)
    : [];
  const failureDetail = [
    ...(designatorNormalize && Array.isArray(designatorNormalize.errors) ? designatorNormalize.errors : []),
    ...failedItems.map((item) => (__text(item.designator) || __text(item.componentId)) + ':' + (__text(item.reason) || 'failed'))
  ].filter(Boolean).join('；');
  if ((designatorNormalize && (designatorNormalize.failed || 0)) > 0 || failureDetail) {
    throw new Error('旋转后位号朝向恢复失败' + ((designatorNormalize && (designatorNormalize.failed || 0)) > 0 ? ' ' + designatorNormalize.failed + ' 个' : '') + ': ' + (failureDetail || 'unknown'));
  }
  return designatorNormalize;
}

// 2026-12-30：提取官方 DRC 违规摘要（checkDetailed({includeGroups:true}) 的 violations）。
function __drcViolationBrief(drc) {
  const list = drc && Array.isArray(drc.violations) ? drc.violations.slice(0, 12) : [];
  return list.map((v) => ({
    rule: __text(v.ruleName || v.name) || null,
    type: __text(v.errorType) || null,
    a: __text(v.obj1Type) || null,
    b: __text(v.obj2Type) || null,
    min: __finite(v.minDistance),
    need: __finite(v.clearance)
  }));
}

// 2027-01-01：走线精简的 DRC 增量门禁——以动作执行前实时 DRC 为基线，
// 只拒绝“新增违规”，允许基线已存在且与本次改写无关的其它违规保留（避免把存量违规误判为本动作引入）。
function __drcViolationSignatures(drc) {
  const list = drc && Array.isArray(drc.violations) ? drc.violations : [];
  return list.map((v) => {
    const pos = v && v.position && __finite(v.position.x) !== null && __finite(v.position.y) !== null
      ? (Math.round(Number(v.position.x) * 10) / 10) + ',' + (Math.round(Number(v.position.y) * 10) / 10)
      : '';
    return [__text(v && (v.ruleName || v.name)), __text(v && v.errorType), __text(v && v.obj1Type), __text(v && v.obj2Type), pos].join('|');
  });
}

function __drcNewViolations(baseDrc, curDrc) {
  const baseTotal = baseDrc && __finite(baseDrc.totalCount) !== null ? __finite(baseDrc.totalCount) : null;
  const curTotal = curDrc && __finite(curDrc.totalCount) !== null ? __finite(curDrc.totalCount) : null;
  const baseDetailed = baseDrc && Array.isArray(baseDrc.violations);
  const curDetailed = curDrc && Array.isArray(curDrc.violations);
  if (!baseDetailed || !curDetailed) {
    if (curTotal === null) return ['drc-unavailable'];
    if (baseDrc && baseTotal !== null) return curTotal > baseTotal ? ['drc-total:' + baseTotal + '->' + curTotal] : [];
    return curTotal > 0 ? ['drc-total:0->' + curTotal] : [];
  }
  const counts = new Map();
  for (const sig of __drcViolationSignatures(baseDrc)) counts.set(sig, (counts.get(sig) || 0) + 1);
  const added = [];
  for (const sig of __drcViolationSignatures(curDrc)) {
    const left = counts.get(sig) || 0;
    if (left > 0) counts.set(sig, left - 1);
    else added.push(sig);
  }
  return added;
}

// 2027-01-01：走线精简/重布线/器件位移改变铜线或焊盘几何后，既有铺铜成品（Copper Region(Filled)）仍是旧轮廓；
// 同会话 checkDetailed 不感知该差异，保存后新会话会报 Track 与 Filled Region 重叠（copperThickness1oz
// Safe Spacing minDistance=0）。因此几何变更后、DRC 门禁与回滚复检前必须逐一 rebuildCopperRegion 重建成品铜皮。
async function __rebuildPcbPours() {
  let pourObjects = [];
  try {
    pourObjects = await __getAll(() => eda.pcb_PrimitivePour.getAll(), 3);
  } catch (listError) {
    return { ok: false, pourCount: 0, rebuilt: [], errors: ['铺铜列表读取失败: ' + __errorText(listError)] };
  }
  const pours = Array.isArray(pourObjects) ? pourObjects : [];
  const rebuilt = [];
  const errors = [];
  for (const pour of pours) {
    const id = pour && typeof pour.getState_PrimitiveId === 'function' ? __text(pour.getState_PrimitiveId()) : '';
    try {
      if (!pour || typeof pour.rebuildCopperRegion !== 'function') throw new Error('铺铜对象缺少 rebuildCopperRegion');
      const out = await pour.rebuildCopperRegion();
      rebuilt.push({
        primitiveId: id,
        ok: true,
        pouredId: out && typeof out.getState_PrimitiveId === 'function' ? __text(out.getState_PrimitiveId()) : id
      });
      await __sleep(400);
    } catch (rebuildError) {
      const message = __errorText(rebuildError);
      rebuilt.push({ primitiveId: id, ok: false, error: message });
      errors.push((id || 'unknown') + ': ' + message);
    }
  }
  if (pours.length) await __sleep(1200);
  return { ok: errors.length === 0, pourCount: pours.length, rebuilt, errors };
}

// 2027-01-01：布局平移/清线重布的质量保持（不新增规则/动作/开关）。
// 实测 clearRouting('all')+autoRouting 会一并删除 GND 缝合/散热过孔并产生 45° 分支锐角。
// 1) 重布前抓取基线走线/过孔（含 GND 缝合/散热过孔）；autoRouting 前先补回基线 GND 过孔让布线器避让，重布后再幂等复核/补回缺失的 GND 过孔。
// 2) 重布后按 pcb_corner_45deg 同口径统计共享端点锐角；若超过基线则拒绝落盘并恢复基线铜箔。
function __isGroundNetName(net) {
  return /^(?:[ADP]?GND|VSS|VEE|GROUND|0V)$/i.test(__text(net));
}

function __acuteStatsFromLineRows(rows) {
  const stats = { acuteCount: 0, obliqueCount: 0, bendCount: 0, microSegmentCount: 0, pseudoRightAngleCount: 0, samples: [] };
  const map = new Map();
  const lineRows = [];
  for (const row of rows || []) {
    const layer = __finite(row && row.layer);
    const net = __text(row && row.net);
    const x1 = __finite(row && row.startX);
    const y1 = __finite(row && row.startY);
    const x2 = __finite(row && row.endX);
    const y2 = __finite(row && row.endY);
    if (layer === null || x1 === null || y1 === null || x2 === null || y2 === null) continue;
    const lineIndex = lineRows.length;
    lineRows.push({ layer: layer, net: net, x1: x1, y1: y1, x2: x2, y2: y2 });
    const add = (x, y, ox, oy) => {
      const key = layer + '|' + net + '|' + x.toFixed(3) + '|' + y.toFixed(3);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({ x: x, y: y, ox: ox, oy: oy, layer: layer, net: net, lineIndex: lineIndex });
    };
    add(x1, y1, x2, y2);
    add(x2, y2, x1, y1);
  }
  for (const entries of map.values()) {
    if (entries.length < 2) continue;
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i];
        const b = entries[j];
        const ux = a.ox - a.x;
        const uy = a.oy - a.y;
        const vx = b.ox - b.x;
        const vy = b.oy - b.y;
        const lu = Math.hypot(ux, uy);
        const lv = Math.hypot(vx, vy);
        if (lu < 1e-9 || lv < 1e-9) continue;
        const cosine = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
        const angle = Math.acos(cosine) * 180 / Math.PI;
        stats.bendCount += 1;
        if (Math.abs(angle - 180) <= 10) continue;
        if (Math.abs(angle - 135) <= 12) continue;
        if (Math.abs(angle - 90) <= 10) continue;
        if (angle < 75) {
          stats.acuteCount += 1;
          if (stats.samples.length < 8) {
            stats.samples.push({
              x: Math.round(a.x * 1000) / 1000,
              y: Math.round(a.y * 1000) / 1000,
              layer: a.layer,
              net: a.net,
              angle: Math.round(angle * 10) / 10
            });
          }
        } else {
          stats.obliqueCount += 1;
        }
      }
    }
  }
  // 2027-01-02：统计微短段(<2mil)与近似直角拐角（两段 45° 弯间由微短段倒角过渡，视觉呈直角）。
  const rayAt = (layer, net, x, y, excludeLineIndex) => {
    const key = layer + '|' + net + '|' + x.toFixed(3) + '|' + y.toFixed(3);
    const list = map.get(key) || [];
    return list.filter((item) => item.lineIndex !== excludeLineIndex);
  };
  for (let idx = 0; idx < lineRows.length; idx += 1) {
    const line = lineRows[idx];
    const len = Math.hypot(line.x2 - line.x1, line.y2 - line.y1);
    if (len <= 1e-6 || len >= 2) continue;
    stats.microSegmentCount += 1;
    const rays1 = rayAt(line.layer, line.net, line.x1, line.y1, idx);
    const rays2 = rayAt(line.layer, line.net, line.x2, line.y2, idx);
    let isPseudoRight = false;
    for (const a of rays1) {
      for (const b of rays2) {
        const ux = a.ox - a.x;
        const uy = a.oy - a.y;
        const vx = b.ox - b.x;
        const vy = b.oy - b.y;
        const lu = Math.hypot(ux, uy);
        const lv = Math.hypot(vx, vy);
        if (lu < 1e-6 || lv < 1e-6) continue;
        const cosine = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
        const angle = Math.acos(cosine) * 180 / Math.PI;
        if (angle >= 70 && angle <= 110) { isPseudoRight = true; break; }
      }
      if (isPseudoRight) break;
    }
    if (isPseudoRight) stats.pseudoRightAngleCount += 1;
  }
  return stats;
}

async function __captureCopperBaseline() {
  const out = { ok: false, lines: [], vias: [], gndViaCount: 0, baselineAcuteCount: null, baselineObliqueCount: null, baselineMicroSegmentCount: null, baselinePseudoRightAngleCount: null, error: null };
  try {
    const lineObjects = await __getAll(() => eda.pcb_PrimitiveLine.getAll(), 3);
    const lineStates = (Array.isArray(lineObjects) ? lineObjects : []).map((item) => __state(item));
    for (const st of lineStates) {
      const net = __text(st.Net);
      const layer = __finite(st.Layer);
      const startX = __finite(st.StartX);
      const startY = __finite(st.StartY);
      const endX = __finite(st.EndX);
      const endY = __finite(st.EndY);
      if (layer === null || startX === null || startY === null || endX === null || endY === null) continue;
      const width = __finite(st.LineWidth);
      out.lines.push({
        net: net, layer: layer,
        startX: startX, startY: startY, endX: endX, endY: endY,
        lineWidth: width === null ? 10 : width,
        primitiveLock: st.PrimitiveLock === true
      });
    }
    const viaObjects = await __getAll(() => eda.pcb_PrimitiveVia.getAll(), 3);
    const viaStates = (Array.isArray(viaObjects) ? viaObjects : []).map((item) => __state(item));
    for (const st of viaStates) {
      const net = __text(st.Net);
      const x = __finite(st.X);
      const y = __finite(st.Y);
      const hole = __finite(st.HoleDiameter);
      const diameter = __finite(st.Diameter);
      if (!net || x === null || y === null || hole === null || diameter === null) continue;
      const viaType = __finite(st.ViaType);
      const expansion = __finite(st.SolderMaskExpansion);
      out.vias.push({
        net: net, x: x, y: y, holeDiameter: hole, diameter: diameter,
        viaType: viaType === null ? 0 : viaType,
        designRuleBlindViaName: st.DesignRuleBlindViaName === undefined ? null : st.DesignRuleBlindViaName,
        solderMaskExpansion: expansion === null ? null : expansion,
        primitiveLock: st.PrimitiveLock === true
      });
    }
    out.gndViaCount = out.vias.filter((via) => __isGroundNetName(via.net)).length;
    const acute = __acuteStatsFromLineRows(out.lines);
    out.baselineAcuteCount = acute.acuteCount;
    out.baselineObliqueCount = acute.obliqueCount;
    out.baselineMicroSegmentCount = acute.microSegmentCount;
    out.baselinePseudoRightAngleCount = acute.pseudoRightAngleCount;
    out.ok = out.lines.length > 0 || out.vias.length > 0;
  } catch (error) {
    out.error = __errorText(error);
  }
  return out;
}

async function __restoreGndStitchingVias(baselineVias) {
  const baseline = (Array.isArray(baselineVias) ? baselineVias : []).filter((via) => __isGroundNetName(via && via.net));
  const report = { baselineCount: baseline.length, existingCount: 0, restoredCount: 0, restored: [], errors: [] };
  if (!baseline.length) return report;
  let current = [];
  try {
    const viaObjects = await __getAll(() => eda.pcb_PrimitiveVia.getAll(), 3);
    current = (Array.isArray(viaObjects) ? viaObjects : []).map((item) => __state(item));
  } catch (error) {
    report.errors.push('读取现有过孔失败: ' + __errorText(error));
    return report;
  }
  const existing = current
    .filter((st) => __isGroundNetName(st && st.Net))
    .map((st) => ({ x: __finite(st.X), y: __finite(st.Y) }))
    .filter((p) => p.x !== null && p.y !== null);
  for (const via of baseline) {
    const present = existing.some((p) => Math.abs(p.x - via.x) <= 1 && Math.abs(p.y - via.y) <= 1);
    if (present) { report.existingCount += 1; continue; }
    try {
      const object = await eda.pcb_PrimitiveVia.create(
        via.net, via.x, via.y, via.holeDiameter, via.diameter, via.viaType,
        via.designRuleBlindViaName === undefined ? null : via.designRuleBlindViaName,
        via.solderMaskExpansion === undefined ? null : via.solderMaskExpansion,
        via.primitiveLock === true
      );
      if (!object) throw new Error('PCB_PrimitiveVia.create 返回空值');
      report.restoredCount += 1;
      report.restored.push({ net: via.net, x: via.x, y: via.y });
      await __sleep(80);
    } catch (error) {
      report.errors.push(via.net + '@' + via.x + ',' + via.y + ': ' + __errorText(error));
    }
  }
  if (report.restoredCount) await __sleep(400);
  return report;
}

// 2027-01-02：布局计划旋转器件后，EDA 会把所属位号属性随器件一起旋转/移位（实测 180° 后 Rotation=180 且移到对侧，
// 造成位号倒置/归属告警）。旋转建议仅针对“180° 换向且封装包络不变”的对称 2 引脚器件，因此在成功旋转与回滚后
// 都按基线原位号位置/朝向恢复所属 Designator 属性，避免倒置位号回归。
async function __restoreRotatedDesignators(baselineMap) {
  const report = { attempted: 0, restored: 0, unchanged: 0, failed: 0, items: [], errors: [] };
  if (!(baselineMap instanceof Map) || !baselineMap.size) return report;
  let attrs = [];
  try {
    const raw = await __getAll(() => eda.pcb_PrimitiveAttribute.getAll(), 3);
    attrs = (Array.isArray(raw) ? raw : []).map((item) => __state(item));
  } catch (error) {
    report.errors.push('读取位号属性失败: ' + __errorText(error));
    return report;
  }
  for (const [componentId, base] of baselineMap) {
    report.attempted += 1;
    const live = attrs.find((item) => __text(item.ParentPrimitiveId) === componentId && __text(item.Key) === 'Designator')
      || attrs.find((item) => __text(item.PrimitiveId) === base.attrId);
    if (!live) {
      report.failed += 1;
      report.items.push({ componentId, designator: base.designator, ok: false, reason: 'attribute-not-found' });
      continue;
    }
    const from = { x: __finite(live.X), y: __finite(live.Y), rotation: __finite(live.Rotation), mirror: live.Mirror === true };
    const same = from.x !== null && from.y !== null && base.x !== null && base.y !== null
      && Math.abs(from.x - base.x) <= 0.05 && Math.abs(from.y - base.y) <= 0.05
      && Math.abs(((((from.rotation || 0) - base.rotation) % 360) + 540) % 360 - 180) <= 0.5
      && from.mirror === base.mirror;
    if (same) {
      report.unchanged += 1;
      report.items.push({ componentId, designator: base.designator, attrId: __text(live.PrimitiveId), ok: true, changed: false });
      continue;
    }
    try {
      const modified = await eda.pcb_PrimitiveAttribute.modify(__text(live.PrimitiveId), {
        x: base.x, y: base.y, rotation: base.rotation, mirror: base.mirror
      });
      if (modified === undefined || modified === null) throw new Error('pcb_PrimitiveAttribute.modify 返回空');
      report.restored += 1;
      report.items.push({
        componentId, designator: base.designator, attrId: __text(live.PrimitiveId), ok: true, changed: true, from,
        to: { x: base.x, y: base.y, rotation: base.rotation, mirror: base.mirror }
      });
      live.X = base.x; live.Y = base.y; live.Rotation = base.rotation; live.Mirror = base.mirror;
    } catch (error) {
      report.failed += 1;
      report.items.push({ componentId, designator: base.designator, attrId: __text(live.PrimitiveId), ok: false, from, error: __errorText(error) });
      report.errors.push(base.designator + ': ' + __errorText(error));
    }
    await __sleep(60);
  }
  if (report.restored) await __sleep(160);
  return report;
}

async function __routingAcuteStats() {
  const stats = { ok: false, acuteCount: 0, obliqueCount: 0, bendCount: 0, samples: [], error: null };
  try {
    const lineObjects = await __getAll(() => eda.pcb_PrimitiveLine.getAll(), 3);
    const rows = (Array.isArray(lineObjects) ? lineObjects : []).map((item) => {
      const st = __state(item);
      return {
        net: __text(st.Net), layer: __finite(st.Layer),
        startX: __finite(st.StartX), startY: __finite(st.StartY),
        endX: __finite(st.EndX), endY: __finite(st.EndY)
      };
    });
    const computed = __acuteStatsFromLineRows(rows);
    stats.acuteCount = computed.acuteCount;
    stats.obliqueCount = computed.obliqueCount;
    stats.bendCount = computed.bendCount;
    stats.samples = computed.samples;
    stats.ok = true;
  } catch (error) {
    stats.error = __errorText(error);
  }
  return stats;
}

// 重布后的统一质量门禁：先补回基线 GND 过孔，再校验锐角不超基线+显式授权放宽量（采集失败同样视为不通过）。
// acuteAllowance 默认 0（不允许新增锐角）；仅当计划参数显式携带用户授权的非负整数时放宽（上限 20），并在 guard 证据中留痕。
async function __enforceRerouteQualityGate(copperBaseline, acuteAllowanceValue) {
  const gndViaRestore = await __restoreGndStitchingVias(copperBaseline && copperBaseline.vias);
  const acute = await __routingAcuteStats();
  const baseParsed = copperBaseline && __finite(copperBaseline.baselineAcuteCount);
  const baselineAcuteCount = baseParsed === null ? 0 : baseParsed;
  const allowanceParsed = __finite(acuteAllowanceValue);
  const acuteAllowance = allowanceParsed === null ? 0 : Math.max(0, Math.min(20, Math.floor(allowanceParsed)));
  const allowedAcuteCount = baselineAcuteCount + acuteAllowance;
  const baselineMicro = __finite(copperBaseline && copperBaseline.baselineMicroSegmentCount);
  const baselinePseudo = __finite(copperBaseline && copperBaseline.baselinePseudoRightAngleCount);
  const microSegmentCount = acute.microSegmentCount || 0;
  const pseudoRightAngleCount = acute.pseudoRightAngleCount || 0;
  return {
    gndViaRestore: gndViaRestore,
    guard: {
      ok: acute.ok === true && acute.acuteCount <= allowedAcuteCount,
      baselineAcuteCount: baselineAcuteCount,
      acuteAllowance: acuteAllowance,
      allowedAcuteCount: allowedAcuteCount,
      acuteCount: acute.acuteCount,
      obliqueCount: acute.obliqueCount,
      bendCount: acute.bendCount,
      samples: acute.samples,
      readError: acute.error,
      baselineMicroSegmentCount: baselineMicro === null ? null : baselineMicro,
      microSegmentCount: microSegmentCount,
      baselinePseudoRightAngleCount: baselinePseudo === null ? null : baselinePseudo,
      pseudoRightAngleCount: pseudoRightAngleCount,
      cornerArtifactIncreased: (baselineMicro !== null && microSegmentCount > baselineMicro)
        || (baselinePseudo !== null && pseudoRightAngleCount > baselinePseudo)
    }
  };
}

// 2027-01-02：布局移动后的局部重布优先（不新增规则/动作/开关）。
// 实测：整板 clearRouting('all') + autoRouting 会重写全部网络，布局微调（如 U5 +20mil）反复产生锐角 2~3 个被门禁拒绝，
// 且重布线副作用会引入异网走线穿越器件 / 弯折增加。仅重布“被移动器件焊盘所属网络”，其余网络保留基线铜箔：
// 555 锂电呼吸灯 U5 +20mil 实测 5/5 网络布通（82.5s）、锐角 0（基线 0）、DRC=0、新会话回读通过，C8 位号内建丝印重叠与归属示警消除。
// API 依据：autoRouting({ RoutingNets }) 默认 existingPrimitiveMode='keep'，保留其余网络走线/过孔。
// 适用条件：受影响网络走线数 > 0 且 <= 总走线 60%、无锁定铜箔；局部阶段布不通/锐角超限/DRC 不干净时自动回退整板清线重布（原有安全路径）。
const __LOCAL_REROUTE_MAX_LINE_SHARE = 0.6;
// autoRouting 非确定性（同一 U5 +20mil 局部重布实测锐角 0/1 交替），局部阶段最多尝试 3 次，仍不干净才回退整板重布。
const __LOCAL_REROUTE_MAX_ATTEMPTS = 3;

function __evaluateMovedNetPlan(copperBaseline, componentIds, padRows) {
  const out = { eligible: false, reason: null, componentIds: [], nets: [], affectedLines: 0, affectedVias: 0, totalLines: 0, totalVias: 0, padCount: 0, deletedLines: 0, deletedVias: 0 };
  try {
    const ids = (Array.isArray(componentIds) ? componentIds : []).map(__text).filter(Boolean);
    out.componentIds = ids;
    if (!ids.length) { out.reason = 'no-moved-component'; return out; }
    if (!copperBaseline || copperBaseline.ok !== true) { out.reason = 'no-copper-baseline'; return out; }
    out.totalLines = Array.isArray(copperBaseline.lines) ? copperBaseline.lines.length : 0;
    out.totalVias = Array.isArray(copperBaseline.vias) ? copperBaseline.vias.length : 0;
    const rows = Array.isArray(padRows) ? padRows : [];
    const nets = new Set();
    for (const pad of rows) {
      if (!pad || !pad.net) continue;
      const owner = pad.compId || ids.find((id) => pad.id && pad.id.startsWith(id)) || '';
      if (!owner || !ids.includes(owner)) continue;
      out.padCount += 1;
      nets.add(pad.net);
    }
    out.nets = Array.from(nets).sort();
    if (!out.nets.length) { out.reason = 'no-affected-nets'; return out; }
    const netSet = new Set(out.nets);
    let lockedCount = 0;
    for (const line of copperBaseline.lines || []) {
      if (!netSet.has(__text(line && line.net))) continue;
      out.affectedLines += 1;
      if (line && line.primitiveLock === true) lockedCount += 1;
    }
    for (const via of copperBaseline.vias || []) {
      if (!netSet.has(__text(via && via.net))) continue;
      out.affectedVias += 1;
      if (via && via.primitiveLock === true) lockedCount += 1;
    }
    if (!out.affectedLines) { out.reason = 'no-affected-lines'; return out; }
    if (lockedCount > 0) { out.reason = 'locked-affected-copper'; return out; }
    if (out.affectedLines >= out.totalLines) { out.reason = 'affected-covers-all-lines'; return out; }
    if (out.affectedLines > Math.floor(out.totalLines * __LOCAL_REROUTE_MAX_LINE_SHARE)) { out.reason = 'affected-share-too-high'; return out; }
    out.eligible = true;
    out.reason = 'eligible';
    return out;
  } catch (error) {
    out.reason = 'collect-error:' + __errorText(error);
    return out;
  }
}

async function __collectMovedNetPlan(copperBaseline, componentIds) {
  const ids = (Array.isArray(componentIds) ? componentIds : []).map(__text).filter(Boolean);
  if (!ids.length || !copperBaseline || copperBaseline.ok !== true) return __evaluateMovedNetPlan(copperBaseline, ids, []);
  const basePads = __baseline && __baseline.pcb && Array.isArray(__baseline.pcb.pads) ? __baseline.pcb.pads : [];
  let padRows = basePads.map((pad) => ({
    id: __text(pad && (pad.PrimitiveId !== undefined ? pad.PrimitiveId : pad.primitiveId)),
    compId: __text(pad && pad.ComponentPrimitiveId),
    net: __text(pad && (pad.Net !== undefined ? pad.Net : pad.net))
  }));
  const hasBaselineMatch = padRows.some((pad) => pad.net && ids.some((id) => pad.compId === id || (pad.id && pad.id.startsWith(id))));
  if (!hasBaselineMatch) {
    try {
      const livePads = await __getAll(() => eda.pcb_PrimitivePad.getAll(), 3);
      padRows = (Array.isArray(livePads) ? livePads : []).map((item) => {
        const st = __state(item);
        return { id: __text(st.PrimitiveId), compId: __text(st.ComponentPrimitiveId), net: __text(st.Net) };
      });
    } catch (padError) {
      const failed = __evaluateMovedNetPlan(copperBaseline, ids, []);
      failed.reason = 'pad-read-error';
      return failed;
    }
  }
  return __evaluateMovedNetPlan(copperBaseline, ids, padRows);
}

async function __deleteAffectedCopper(nets) {
  const netSet = new Set((Array.isArray(nets) ? nets : []).map(__text).filter(Boolean));
  const out = { deletedLines: 0, deletedVias: 0, errors: [] };
  if (!netSet.size) return out;
  try {
    const lineObjects = await __getAll(() => eda.pcb_PrimitiveLine.getAll(), 3);
    const lineIds = (Array.isArray(lineObjects) ? lineObjects : []).map((item) => __state(item))
      .filter((st) => st && netSet.has(__text(st.Net)) && st.PrimitiveLock !== true)
      .map((st) => __text(st.PrimitiveId)).filter(Boolean);
    for (let i = 0; i < lineIds.length; i += 100) {
      const chunk = lineIds.slice(i, i + 100);
      try { await eda.pcb_PrimitiveLine.delete(chunk); out.deletedLines += chunk.length; } catch (e) { out.errors.push('删除局部走线失败: ' + __errorText(e)); }
      await __sleep(120);
    }
    const viaObjects = await __getAll(() => eda.pcb_PrimitiveVia.getAll(), 3);
    const viaIds = (Array.isArray(viaObjects) ? viaObjects : []).map((item) => __state(item))
      .filter((st) => st && netSet.has(__text(st.Net)) && st.PrimitiveLock !== true)
      .map((st) => __text(st.PrimitiveId)).filter(Boolean);
    for (let i = 0; i < viaIds.length; i += 100) {
      const chunk = viaIds.slice(i, i + 100);
      try { await eda.pcb_PrimitiveVia.delete(chunk); out.deletedVias += chunk.length; } catch (e) { out.errors.push('删除局部过孔失败: ' + __errorText(e)); }
      await __sleep(120);
    }
  } catch (error) { out.errors.push(__errorText(error)); }
  await __sleep(300);
  return out;
}

function __routeResultClean(route) {
  if (!route || typeof route !== 'object') return false;
  if (route.success === false) return false;
  if (Array.isArray(route.failedNets) && route.failedNets.length) return false;
  const total = __finite(route.totalNetsCount);
  const okNets = __finite(route.successNetsCount);
  if (total !== null && okNets !== null) return okNets >= total;
  return Array.isArray(route.failedNets);
}

async function __runLocalRerouteAfterMove(copperBaseline, localPlan, acuteAllowance, sleepMs) {
  const out = { route: null, routeError: null, rerouteQuality: null, localReroute: null };
  try { out.route = await eda.pcb_Document.autoRouting({ RoutingNets: localPlan.nets, cornerStyle: 0, optimization: 1 }); } catch (e) { out.routeError = __errorText(e); }
  await __sleep(sleepMs || 3000);
  out.rerouteQuality = await __enforceRerouteQualityGate(copperBaseline, acuteAllowance);
  const routeClean = !out.routeError && __routeResultClean(out.route);
  out.localReroute = {
    attempted: true,
    ok: false,
    candidateClean: false,
    attempts: 0,
    nets: localPlan.nets.slice(),
    affectedLines: localPlan.affectedLines,
    affectedVias: localPlan.affectedVias,
    totalLines: localPlan.totalLines,
    deletedLines: localPlan.deletedLines || 0,
    deletedVias: localPlan.deletedVias || 0,
    route: out.route ? { success: out.route.success, totalNetsCount: out.route.totalNetsCount, successNetsCount: out.route.successNetsCount, failedNets: out.route.failedNets } : null,
    routeError: out.routeError,
    acuteCount: out.rerouteQuality.guard.acuteCount,
    acuteBaselineCount: out.rerouteQuality.guard.baselineAcuteCount,
    fallbackReason: null
  };
  out.localReroute.candidateClean = routeClean && out.rerouteQuality.guard.ok === true;
  if (!routeClean) out.localReroute.fallbackReason = 'route-incomplete';
  else if (out.rerouteQuality.guard.ok !== true) out.localReroute.fallbackReason = 'acute-over-baseline';
  return out;
}

async function __fallbackFullReroute(copperBaseline, acuteAllowance, sleepMs) {
  const out = { failed: false, clearError: null, route: null, routeError: null, rerouteQuality: null, viaRestore: null };
  try {
    await eda.pcb_Document.clearRouting('all');
  } catch (e) {
    // 2027-01-02：回退整板重布前清线失败不能继续叠线，直接判回退失败并写入 clearError，交由上层进入回滚。
    out.failed = true;
    out.clearError = __errorText(e);
    out.routeError = 'fallback-clear-routing-failed: ' + out.clearError;
    return out;
  }
  await __sleep(1200);
  out.viaRestore = await __restoreGndStitchingVias(copperBaseline && copperBaseline.vias);
  await __sleep(400);
  try { out.route = await eda.pcb_Document.autoRouting({ cornerStyle: 0, optimization: 1 }); } catch (e) { out.routeError = __errorText(e); }
  await __sleep(sleepMs || 3000);
  out.rerouteQuality = await __enforceRerouteQualityGate(copperBaseline, acuteAllowance);
  return out;
}

async function __runMovedReroute(copperBaseline, localPlan, acuteAllowance, sleepMs) {
  const out = { scope: 'full', route: null, routeError: null, rerouteQuality: null, localReroute: null, fallbackViaRestore: null };
  if (localPlan && localPlan.eligible === true) {
    let lastRoute = null;
    let lastRouteError = null;
    let lastQuality = null;
    let lastLocal = null;
    for (let attempt = 1; attempt <= __LOCAL_REROUTE_MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 1) {
        // 清理上一次局部结果后重试同一受影响网络集合（避免重复走线叠加）。
        await __deleteAffectedCopper(localPlan.nets);
        await __sleep(300);
        await __restoreGndStitchingVias(copperBaseline.vias);
        await __sleep(400);
      }
      const localRun = await __runLocalRerouteAfterMove(copperBaseline, localPlan, acuteAllowance, sleepMs);
      lastRoute = localRun.route;
      lastRouteError = localRun.routeError;
      lastQuality = localRun.rerouteQuality;
      lastLocal = localRun.localReroute;
      if (lastLocal) lastLocal.attempts = attempt;
      if (lastLocal && lastLocal.candidateClean === true) {
        lastLocal.ok = true;
        out.route = lastRoute;
        out.routeError = lastRouteError;
        out.rerouteQuality = lastQuality;
        out.localReroute = lastLocal;
        out.scope = 'local';
        return out;
      }
    }
    out.route = lastRoute;
    out.routeError = lastRouteError;
    out.rerouteQuality = lastQuality;
    out.localReroute = lastLocal;
    out.scope = 'local-fallback-full';
    const fallback = await __fallbackFullReroute(copperBaseline, acuteAllowance, sleepMs);
    if (fallback.failed) {
      out.route = null;
      out.routeError = fallback.routeError;
      out.fallbackClearError = fallback.clearError;
      if (out.localReroute) out.localReroute.fallbackClearError = fallback.clearError;
      return out;
    }
    out.route = fallback.route;
    out.routeError = fallback.routeError;
    out.rerouteQuality = fallback.rerouteQuality;
    out.fallbackViaRestore = fallback.viaRestore;
    return out;
  }
  try { out.route = await eda.pcb_Document.autoRouting({ cornerStyle: 0, optimization: 1 }); } catch (e) { out.routeError = __errorText(e); }
  await __sleep(sleepMs || 3000);
  out.rerouteQuality = await __enforceRerouteQualityGate(copperBaseline, acuteAllowance);
  return out;
}

// 精确恢复基线铜箔：删除当前全部走线/过孔并按基线几何重建（保留 GND 缝合/散热过孔与 0 锐角原始走线）。
async function __restoreBaselineCopper(baseline) {
  const baseLines = baseline && Array.isArray(baseline.lines) ? baseline.lines : [];
  const baseVias = baseline && Array.isArray(baseline.vias) ? baseline.vias : [];
  const out = { ok: false, deletedLines: 0, deletedVias: 0, createdLines: 0, createdVias: 0, errors: [] };
  if (!baseline || !baseline.ok || (!baseLines.length && !baseVias.length)) {
    out.errors.push('缺少可用基线走线/过孔');
    return out;
  }
  try {
    const lineObjects = await __getAll(() => eda.pcb_PrimitiveLine.getAll(), 3);
    const lineIds = (Array.isArray(lineObjects) ? lineObjects : []).map((item) => __text(__state(item).PrimitiveId)).filter(Boolean);
    for (let i = 0; i < lineIds.length; i += 100) {
      const chunk = lineIds.slice(i, i + 100);
      try {
        await eda.pcb_PrimitiveLine.delete(chunk);
        out.deletedLines += chunk.length;
      } catch (deleteLineError) {
        out.errors.push('删除走线失败: ' + __errorText(deleteLineError));
      }
      await __sleep(120);
    }
    const viaObjects = await __getAll(() => eda.pcb_PrimitiveVia.getAll(), 3);
    const viaIds = (Array.isArray(viaObjects) ? viaObjects : []).map((item) => __text(__state(item).PrimitiveId)).filter(Boolean);
    for (let i = 0; i < viaIds.length; i += 100) {
      const chunk = viaIds.slice(i, i + 100);
      try {
        await eda.pcb_PrimitiveVia.delete(chunk);
        out.deletedVias += chunk.length;
      } catch (deleteViaError) {
        out.errors.push('删除过孔失败: ' + __errorText(deleteViaError));
      }
      await __sleep(120);
    }
    await __sleep(300);
    for (const line of baseLines) {
      try {
        const object = await eda.pcb_PrimitiveLine.create(
          line.net, line.layer, line.startX, line.startY, line.endX, line.endY,
          line.lineWidth, line.primitiveLock === true
        );
        if (object) out.createdLines += 1;
      } catch (createLineError) {
        out.errors.push('重建走线失败: ' + __errorText(createLineError));
      }
      await __sleep(25);
    }
    for (const via of baseVias) {
      try {
        const object = await eda.pcb_PrimitiveVia.create(
          via.net, via.x, via.y, via.holeDiameter, via.diameter, via.viaType,
          via.designRuleBlindViaName === undefined ? null : via.designRuleBlindViaName,
          via.solderMaskExpansion === undefined ? null : via.solderMaskExpansion,
          via.primitiveLock === true
        );
        if (object) out.createdVias += 1;
      } catch (createViaError) {
        out.errors.push('重建过孔失败: ' + __errorText(createViaError));
      }
      await __sleep(40);
    }
    await __sleep(1500);
    // 2027-01-01：同会话 DRC 对大批量重建走线可能报假阳性（实测重开新会话 DRC=0），
    // 因此在回滚事务内按“逐网逐层总长 + 过孔集合”与基线做几何核对，作为精确恢复的判据；最终仍由新会话 DRC 回读把关。
    const checkLines = await __getAll(() => eda.pcb_PrimitiveLine.getAll(), 3);
    const checkRows = (Array.isArray(checkLines) ? checkLines : []).map((item) => {
      const st = __state(item);
      return {
        net: __text(st.Net), layer: __finite(st.Layer),
        startX: __finite(st.StartX), startY: __finite(st.StartY),
        endX: __finite(st.EndX), endY: __finite(st.EndY)
      };
    });
    const lengthSignature = (rows) => {
      const sums = {};
      for (const row of rows || []) {
        if (row.layer === null || row.startX === null || row.startY === null || row.endX === null || row.endY === null) continue;
        const key = row.net + '|' + row.layer;
        sums[key] = (sums[key] || 0) + Math.hypot(row.endX - row.startX, row.endY - row.startY);
      }
      const normalized = {};
      for (const key of Object.keys(sums).sort()) normalized[key] = Math.round(sums[key] * 100) / 100;
      return normalized;
    };
    const expectedLengths = lengthSignature(baseLines);
    const actualLengths = lengthSignature(checkRows);
    const lengthKeys = Array.from(new Set(Object.keys(expectedLengths).concat(Object.keys(actualLengths))));
    const lengthDiffs = [];
    for (const key of lengthKeys) {
      const expectedLength = expectedLengths[key] || 0;
      const actualLength = actualLengths[key] || 0;
      if (Math.abs(expectedLength - actualLength) > 0.5) {
        lengthDiffs.push(key + ' 期望' + Math.round(expectedLength * 10) / 10 + ' 实际' + Math.round(actualLength * 10) / 10);
      }
    }
    const checkViaObjects = await __getAll(() => eda.pcb_PrimitiveVia.getAll(), 3);
    const checkViaRows = (Array.isArray(checkViaObjects) ? checkViaObjects : []).map((item) => {
      const st = __state(item);
      return { net: __text(st.Net), x: __finite(st.X), y: __finite(st.Y), holeDiameter: __finite(st.HoleDiameter), diameter: __finite(st.Diameter) };
    });
    const viaSignature = (rows) => (rows || []).map((row) => [
      row.net, Math.round((row.x || 0) * 10) / 10, Math.round((row.y || 0) * 10) / 10,
      Math.round((row.holeDiameter || 0) * 10) / 10, Math.round((row.diameter || 0) * 10) / 10
    ].join('|')).sort();
    out.restoredLineCount = checkRows.length;
    out.restoredViaCount = checkViaRows.length;
    out.geometryVerified = lengthDiffs.length === 0 && checkRows.length > 0;
    out.viaVerified = JSON.stringify(viaSignature(baseVias)) === JSON.stringify(viaSignature(checkViaRows));
    out.lengthDiffs = lengthDiffs.slice(0, 8);
    out.ok = out.errors.length === 0 && out.createdLines === baseLines.length && out.createdVias === baseVias.length
      && out.geometryVerified === true && out.viaVerified === true;
  } catch (error) {
    out.errors.push(__errorText(error));
  }
  return out;
}

// 2026-12-30：PCB 布局类动作 DRC 门禁失败后的确定性恢复。
// 实测 4.1.93 的 rollbackCommandGroup 不能可靠撤销 autoRouting（器件坐标回位但新走线残留，
// 保存后新会话仍报 Track-Pad 间距 DRC）。因此无论命令组回滚返回什么，都：
// 组回滚尽力 → 显式恢复全部基线坐标 → clearRouting('all')+autoRouting 为基线布局重建干净布线 → 复跑 DRC。
async function __pcbGateRollback(baselinePositions, groupId, copperBaseline) {
  let groupRolledBack = false;
  let rollbackGroupId = null;
  let rollbackGroupCommitted = false;
  if (groupId) {
    // 2027-01-01：与走线精简回滚同口径——未提交组先尝试 commit 关闭（实测 rollbackCommandGroup 后同会话
    // 批量重建走线会出现 19 条 "No Connection" 假阳性），失败再回滚关闭。
    try {
      const closeRaw = await eda.pcb_Document.commitCommandGroup(groupId);
      groupRolledBack = closeRaw === false;
    } catch (closeError) {
      try { groupRolledBack = await eda.pcb_Document.rollbackCommandGroup(groupId); } catch (groupError) { groupRolledBack = false; }
    }
  }
  try {
    if (typeof eda.pcb_Document.beginCommandGroup === 'function') {
      const rollbackGroup = await eda.pcb_Document.beginCommandGroup('jlc-pcb-gate-rollback');
      rollbackGroupId = rollbackGroup && rollbackGroup.groupId ? rollbackGroup.groupId : null;
    }
  } catch (rollbackBeginError) { rollbackGroupId = null; }
  for (const pos of baselinePositions || []) {
    try {
      await eda.pcb_PrimitiveComponent.modify(pos.id, { x: pos.x, y: pos.y, rotation: pos.rotation, layer: pos.layer });
      await __sleep(60);
    } catch (posError) { /* 单个器件回位失败不阻断其余 */ }
  }
  await __sleep(800);
  // 2027-01-01：优先按基线精确恢复走线/过孔（保留 GND 缝合/散热过孔与原始无锐角走线，不重跑 autoRouting）。
  let copperRestore = null;
  if (copperBaseline && copperBaseline.ok) {
    copperRestore = await __restoreBaselineCopper(copperBaseline);
  }
  if (!copperRestore || !copperRestore.ok) {
    // 兜底：旧链路清线重布，并补回基线 GND 过孔。
    try { await eda.pcb_Document.clearRouting('all'); } catch (clearError) { /* 清线失败不阻断 */ }
    await __sleep(800);
    try { await eda.pcb_Document.autoRouting({ cornerStyle: 0, optimization: 1 }); } catch (routeError) { /* 重布失败仍复跑 DRC 取证 */ }
    await __sleep(3000);
    if (copperBaseline && copperBaseline.ok) {
      try { await __restoreGndStitchingVias(copperBaseline.vias); } catch (viaRestoreError) { /* 尽力补回 */ }
    }
  }
  // 2027-01-01：恢复布线后既有铺铜成品仍是旧轮廓，需重建后再复跑 DRC，避免回滚态在新会话报 Track/Filled Region 重叠。
  const pourRebuild = await __rebuildPcbPours();
  if (rollbackGroupId) {
    try {
      const rollbackCommitRaw = await eda.pcb_Document.commitCommandGroup(rollbackGroupId);
      rollbackGroupCommitted = rollbackCommitRaw !== false;
    } catch (rollbackCommitError) { rollbackGroupCommitted = false; }
    await __sleep(400);
  }
  await __sleep(2500);
  let post = null;
  try {
    post = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
  } catch (drcError) { post = null; }
  // 2027-01-01：同会话批量重建基线走线后连接性缓存可能尚未刷新；等待后复检一次，仍非 0 才按回滚失败处理。
  if (post && (__text(post.state) === 'failed' || (__finite(post.totalCount) || 0) > 0)) {
    await __sleep(4000);
    try {
      const retried = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
      if (retried) post = retried;
    } catch (retryError) { /* 保留首次结果 */ }
  }
  return {
    groupRolledBack,
    rollbackCommandGroup: rollbackGroupId ? (rollbackGroupCommitted ? 'committed' : 'unavailable') : 'unavailable',
    copperRestore: copperRestore ? __clean(copperRestore, 0) : null,
    pourRebuild,
    postRestoreDrc: post ? { state: __text(post.state), totalCount: __finite(post.totalCount), violations: __drcViolationBrief(post) } : null
  };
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
    } else if (action.type === 'pcb.move_component') {
      // 自主化（2026-12-29）：受控移动器件（丝印残余/焊盘重叠）。
      // 复用 pcb_PrimitiveComponent.modify；额外校验偏移量不超 maxOffsetUnits/maxOffsetMm、旋转不变、基线几何未被外部改动。
      await __openDocument(__pcbInfo.uuid);
      const baselineX = __finite(p.baselineX);
      const baselineY = __finite(p.baselineY);
      // 单位口径（2026-12-29 修正）：PCB 快照/CLI 坐标单位为 mil（板框 2200x1300mil）。
      // 旧代码把 maxOffsetMm=2.0 直接与 mil 位移比较，实际把移动钳制到 2mil（0.05mm），丝印碰撞无法解除。
      // 新计划显式传 coordinateUnit='mil' + maxOffsetUnits(≈78.74)；旧计划仅传 maxOffsetMm 时按 39.3701 换算。
      const coordinateUnit = __text(p.coordinateUnit) || 'mil';
      const MIL_PER_MM = 39.37007874015748;
      let maxOffset = __finite(p.maxOffsetUnits);
      if (maxOffset === null) {
        const maxOffsetMm = __finite(p.maxOffsetMm) || 2.0;
        maxOffset = coordinateUnit === 'mil' ? maxOffsetMm * MIL_PER_MM : maxOffsetMm;
      }
      const offsetTolerance = coordinateUnit === 'mil' ? 0.01 : 0.001;
      // 前置基线复核：读取器件当前几何，确认与计划基线一致（未被外部改动）。
      const beforeState = await __readPcbState('component', p.primitiveId);
      result.before = beforeState;
      if (baselineX !== null && baselineY !== null) {
        // 自主化（2026-12-29）：偏移校验基准改用实时位置 beforeState.X/Y。
        // 前序成功 move_component 已改变板上几何，静态 baselineX/Y 不再反映当前位置；
        // 用 beforeState 算偏移，确保校验的是真实移动距离而非计划与旧快照的差值。
        const realX = (beforeState && beforeState.X !== undefined && beforeState.X !== null) ? beforeState.X : baselineX;
        const realY = (beforeState && beforeState.Y !== undefined && beforeState.Y !== null) ? beforeState.Y : baselineY;
        const dx = __finite(p.x) - realX;
        const dy = __finite(p.y) - realY;
        const offsetDist = Math.hypot(dx, dy);
        if (offsetDist > maxOffset + offsetTolerance) {
          const mmText = coordinateUnit === 'mil' ? '（约 ' + (offsetDist / MIL_PER_MM).toFixed(3) + 'mm，上限 ' + (maxOffset / MIL_PER_MM).toFixed(3) + 'mm）' : '';
          throw new Error('pcb.move_component 偏移 ' + offsetDist.toFixed(2) + coordinateUnit + ' 超过上限 ' + maxOffset.toFixed(2) + coordinateUnit + mmText + ': ' + p.primitiveId);
        }
        // 旋转不变校验。
        if (__finite(p.rotation) !== null && beforeState.Rotation !== undefined
          && Math.abs(beforeState.Rotation - __finite(p.rotation)) > (__finite(p.maxRotationDelta) || 0) + 0.001) {
          throw new Error('pcb.move_component 旋转变化超界: ' + p.primitiveId);
        }
      }
      const props = __pcbFieldsFromParams(p, ['layer', 'x', 'y', 'rotation', 'primitiveLock']);
      // 自主化（2026-12-29）：完整事务链路 clear→move→route→DRC→rollback。
      // 已验证：clearRouting + modify move + autoRouting 26/26 网络连通 + DRC 零违规。
      let routingBefore = null;
      let preRouteViaRestore = null;
      const copperBaseline = await __captureCopperBaseline();
      let localPlan = { eligible: false, reason: 'reroute-disabled', nets: [] };
      let localCleared = false;
      let localReroute = null;
      let rerouteScope = 'full';
      try {
        // 1. 2027-01-02：局部重布优先——只清受影响网络（移动器件焊盘所属网络），其余网络保留基线铜箔；不满足条件时仍整板清线。
        localPlan = await __collectMovedNetPlan(copperBaseline, [p.primitiveId]);
        if (localPlan.eligible === true) {
          const deleted = await __deleteAffectedCopper(localPlan.nets);
          if (deleted.errors.length) {
            localPlan.eligible = false;
            localPlan.reason = 'delete-error';
          } else {
            localCleared = true;
            localPlan.deletedLines = deleted.deletedLines;
            localPlan.deletedVias = deleted.deletedVias;
          }
        }
        if (!localCleared) {
          try {
            await eda.pcb_Document.clearRouting();
          } catch (clearError) {
            throw new Error('移动器件前清线失败: ' + __errorText(clearError) + ': ' + p.primitiveId);
          }
        }
        await __sleep(1000);
        // 2. 移器件
        const modified = await eda.pcb_PrimitiveComponent.modify(p.primitiveId, props);
        if (!modified) throw new Error('PCB_PrimitiveComponent.modify (move_component) 返回 undefined');
        await __sleep(500);
        // 3. 2027-01-01 方案一：autoRouting 前先恢复基线 GND 缝合/散热过孔，让布线器把它们作为通孔障碍避让。
        preRouteViaRestore = await __restoreGndStitchingVias(copperBaseline.vias);
        await __sleep(400);
        // 3.1 2027-01-02：局部重布优先（仅受影响网络），不干净时自动回退整板清线重布；随后复核 GND 过孔与锐角门禁。
        const rerouteRun = await __runMovedReroute(copperBaseline, localCleared ? localPlan : { eligible: false }, p.acuteAllowance, 3000);
        routingBefore = rerouteRun.route ? rerouteRun.route : { error: rerouteRun.routeError };
        let rerouteQuality = rerouteRun.rerouteQuality;
        localReroute = rerouteRun.localReroute;
        rerouteScope = rerouteRun.scope;
        if (rerouteRun.routeError) {
          throw new Error('移动器件后自动布线失败: ' + rerouteRun.routeError + ': ' + p.primitiveId);
        }
        if (!rerouteQuality.guard.ok) {
          throw new Error('重布线输出锐角拐角 ' + rerouteQuality.guard.acuteCount + ' 个（基线 ' + rerouteQuality.guard.baselineAcuteCount + ' 个' + (rerouteQuality.guard.acuteAllowance > 0 ? '，已授权允许新增 ' + rerouteQuality.guard.acuteAllowance + ' 个' : '') + '），拒绝落盘: ' + p.primitiveId);
        }
        // 3.5 2027-01-01：器件位移+重布线后既有铺铜成品不会自动跟随（新走线/焊盘与旧填充区重叠），
        // 必须先重建铺铜成品再做 DRC 门禁，否则保存后新会话报 copperThickness1oz Safe Spacing。
        let pourRebuild = await __rebuildPcbPours();
        if (pourRebuild && pourRebuild.pourCount > 0 && !pourRebuild.ok) {
          throw new Error('移动器件后重建铺铜失败: ' + pourRebuild.errors.join('；'));
        }
        // 4. DRC 验证（局部重布后 DRC 不干净时自动回退整板清线重布再验一次）
        let drc = await eda.pcb_Drc.checkDetailed();
        if (drc && __drcGateFailed(drc, 0) && rerouteScope === 'local') {
          rerouteScope = 'local-fallback-full';
          if (localReroute) { localReroute.ok = false; localReroute.fallbackReason = 'drc-not-clean'; localReroute.stageDrc = { state: __text(drc.state), totalCount: __finite(drc.totalCount) }; }
          const fallback = await __fallbackFullReroute(copperBaseline, p.acuteAllowance, 3000);
          if (fallback.failed) {
            if (localReroute) localReroute.fallbackClearError = fallback.clearError;
            throw new Error('局部重布后 DRC 不净且回退整板清线失败: ' + fallback.clearError + ': ' + p.primitiveId);
          }
          if (fallback.routeError) throw new Error('移动器件后回退整板自动布线失败: ' + fallback.routeError + ': ' + p.primitiveId);
          routingBefore = fallback.route ? fallback.route : { error: fallback.routeError };
          rerouteQuality = fallback.rerouteQuality;
          if (!rerouteQuality.guard.ok) {
            throw new Error('重布线输出锐角拐角 ' + rerouteQuality.guard.acuteCount + ' 个（基线 ' + rerouteQuality.guard.baselineAcuteCount + ' 个' + (rerouteQuality.guard.acuteAllowance > 0 ? '，已授权允许新增 ' + rerouteQuality.guard.acuteAllowance + ' 个' : '') + '），拒绝落盘: ' + p.primitiveId);
          }
          pourRebuild = await __rebuildPcbPours();
          if (pourRebuild && pourRebuild.pourCount > 0 && !pourRebuild.ok) {
            throw new Error('移动器件后重建铺铜失败: ' + pourRebuild.errors.join('；'));
          }
          drc = await eda.pcb_Drc.checkDetailed();
        }
        if (drc && __drcGateFailed(drc, 0)) {
          throw new Error('移动器件后 DRC 违规 ' + (__finite(drc.totalCount) || 0) + ' 个，回滚: ' + p.primitiveId);
        }
        result.mutated = true;
        result.modifiedScopes = ['pcb'];
        result.returnValue = { primitiveId: p.primitiveId, object: __state(modified), offsetLimitUnits: maxOffset, coordinateUnit, offsetLimitMm: coordinateUnit === 'mil' ? __round(maxOffset / MIL_PER_MM, 3) : maxOffset, routing: routingBefore, rerouteScope, affectedNets: localPlan.eligible === true ? localPlan.nets.slice() : null, localReroute: localReroute ? __clean(localReroute, 0) : null, preRouteViaRestore: preRouteViaRestore ? __clean(preRouteViaRestore, 0) : null, gndViaRestore: __clean(rerouteQuality.gndViaRestore, 0), acuteGuard: __clean(rerouteQuality.guard, 0), pourRebuild: pourRebuild ? __clean(pourRebuild, 0) : null, drc: drc && { state: drc.state, totalCount: drc.totalCount } };
      } catch (e) {
        // 回滚：优先按基线精确恢复走线/过孔（含 GND 缝合/散热过孔）；不可用时退回“清线重布+补回 GND 过孔”→ 重建铺铜成品
        try {
          await eda.pcb_PrimitiveComponent.modify(p.primitiveId, { x: baselineX, y: baselineY });
          await __sleep(500);
          const restore = await __restoreBaselineCopper(copperBaseline);
          if (!restore.ok) {
            try { await eda.pcb_Document.clearRouting(); } catch (e2) {}
            await __sleep(500);
            await __restoreGndStitchingVias(copperBaseline.vias);
            await __sleep(400);
            await eda.pcb_Document.autoRouting({ cornerStyle: 0, optimization: 1 });
            await __sleep(2000);
            await __restoreGndStitchingVias(copperBaseline.vias);
          }
          await __rebuildPcbPours();
        } catch (rbErr) { /* 回滚失败不阻断原始错误 */ }
        throw e;
      }
      await __sleep(250);
      const after = await __readPcbState('component', p.primitiveId);
      result.after = after;
      const expected = { Layer: props.layer, X: props.x, Y: props.y, Rotation: props.rotation };
      const mismatch = __mismatches(expected, after, Object.keys(expected).filter((k) => expected[k] !== undefined));
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('移动器件回读不匹配: ' + JSON.stringify(mismatch));
    } else if (action.type === 'pcb.modify_silk') {
      // 自主化（2026-12-29）：裁剪/移动封装内建丝印图元。
      // 实测：内建丝印图元通过 pcb_PrimitiveAttribute 通道修改（3/4 层丝印图元在 PCB 中以 attribute 结构存储）。
      // 已知限制：builtin silk 子记录（componentId:<id> 格式）对 pcb_PrimitiveAttribute.modify 不生效，
      // 执行时若 modify 返回 undefined 或回读不匹配，自动降级为 pcb.move_component（偏移器件使丝印脱离障碍）。
      await __openDocument(__pcbInfo.uuid);
      const silkId = __text(p.silkPrimitiveId);
      if (!silkId) throw new Error('pcb.modify_silk 缺少 silkPrimitiveId');
      const props = __pcbFieldsFromParams(p, ['layer', 'x', 'y', 'rotation']);
      let modified = null;
      let modifyError = null;
      try {
        modified = await eda.pcb_PrimitiveAttribute.modify(silkId, props);
      } catch (e) {
        modifyError = e;
      }
      // 降级判定：modify 抛错、返回 undefined、或回读不匹配时，改用 pcb.move_component 偏移所属器件。
      const needDegrade = !modified || modifyError;
      let readbackMismatch = false;
      if (modified && !modifyError) {
        await __sleep(250);
        const afterAttr = await __readPcbState('attribute', silkId);
        result.after = afterAttr;
        result.readbackValid = afterAttr && afterAttr.PrimitiveId === silkId;
        readbackMismatch = !result.readbackValid;
      }
      if (needDegrade || readbackMismatch) {
        // 降级路径：把 modify_silk 转成 move_component，内联执行事务链路（clearRouting->move->autoRouting->DRC->rollback）。
        const compId = __text(p.componentId);
        if (!compId) {
          throw new Error('pcb.modify_silk 降级 move_component 缺少 componentId: ' + (modifyError ? modifyError.message : (needDegrade ? 'modify 返回 undefined' : '回读不匹配')));
        }
        const compState = await __readPcbState('component', compId);
        if (!compState) {
          throw new Error('pcb.modify_silk 降级 move_component 无法读取器件状态: ' + compId);
        }
        // 目标位置：优先用 plan 里的 baselineX/baselineY（即原器件位置），保持原位不动仅清线重连。
        // 若要真正偏移器件，应由 plan 生成 move_component 动作而非 modify_silk；降级仅为兜底。
        const targetX = __finite(p.baselineX) !== null ? __finite(p.baselineX) : compState.X;
        const targetY = __finite(p.baselineY) !== null ? __finite(p.baselineY) : compState.Y;
        const moveProps = { layer: compState.Layer, x: targetX, y: targetY, rotation: compState.Rotation };
        result.degradedFrom = 'pcb.modify_silk';
        result.degradeReason = modifyError ? modifyError.message : (needDegrade ? 'pcb_PrimitiveAttribute.modify 返回 undefined（builtin silk 子记录不生效）' : '丝印图元回读不匹配: ' + silkId);
        // 内联事务链路
        const copperBaseline = await __captureCopperBaseline();
        let localPlan = { eligible: false, reason: 'reroute-disabled', nets: [] };
        let localCleared = false;
        let localReroute = null;
        let rerouteScope = 'full';
        try {
          // 2027-01-02：局部重布优先——只清受影响网络，其余网络保留基线铜箔；不满足条件时仍整板清线。
          localPlan = await __collectMovedNetPlan(copperBaseline, [compId]);
          if (localPlan.eligible === true) {
            const deleted = await __deleteAffectedCopper(localPlan.nets);
            if (deleted.errors.length) {
              localPlan.eligible = false;
              localPlan.reason = 'delete-error';
            } else {
              localCleared = true;
              localPlan.deletedLines = deleted.deletedLines;
              localPlan.deletedVias = deleted.deletedVias;
            }
          }
          if (!localCleared) {
            try {
              await eda.pcb_Document.clearRouting();
            } catch (clearError) {
              throw new Error('降级 move_component 前清线失败: ' + __errorText(clearError) + ': ' + compId);
            }
          }
          await __sleep(1000);
          const moved = await eda.pcb_PrimitiveComponent.modify(compId, moveProps);
          if (!moved) throw new Error('降级 move_component: PCB_PrimitiveComponent.modify 返回 undefined: ' + compId);
          await __sleep(500);
          // 2027-01-01 方案一：autoRouting 前先恢复基线 GND 缝合/散热过孔，让布线器把它们作为通孔障碍避让。
          const preRouteViaRestore = await __restoreGndStitchingVias(copperBaseline.vias);
          await __sleep(400);
          let routingBefore = null;
          // 2027-01-02：局部重布优先（仅受影响网络），不干净时自动回退整板清线重布；随后复核 GND 过孔与锐角门禁。
          const rerouteRun = await __runMovedReroute(copperBaseline, localCleared ? localPlan : { eligible: false }, p.acuteAllowance, 3000);
          routingBefore = rerouteRun.route ? rerouteRun.route : { error: rerouteRun.routeError };
          let rerouteQuality = rerouteRun.rerouteQuality;
          localReroute = rerouteRun.localReroute;
          rerouteScope = rerouteRun.scope;
          if (rerouteRun.routeError) {
            throw new Error('降级 move_component 后自动布线失败: ' + rerouteRun.routeError + ': ' + compId);
          }
          if (!rerouteQuality.guard.ok) {
            throw new Error('降级重布线输出锐角拐角 ' + rerouteQuality.guard.acuteCount + ' 个（基线 ' + rerouteQuality.guard.baselineAcuteCount + ' 个' + (rerouteQuality.guard.acuteAllowance > 0 ? '，已授权允许新增 ' + rerouteQuality.guard.acuteAllowance + ' 个' : '') + '），拒绝落盘: ' + compId);
          }
          // 2027-01-01：与 move_component 同口径，重布线后先重建既有铺铜成品再做 DRC 门禁。
          let pourRebuild = await __rebuildPcbPours();
          if (pourRebuild && pourRebuild.pourCount > 0 && !pourRebuild.ok) {
            throw new Error('降级 move_component 后重建铺铜失败: ' + pourRebuild.errors.join('；'));
          }
          let drc = await eda.pcb_Drc.checkDetailed();
          if (drc && __drcGateFailed(drc, 0) && rerouteScope === 'local') {
            rerouteScope = 'local-fallback-full';
            if (localReroute) { localReroute.ok = false; localReroute.fallbackReason = 'drc-not-clean'; localReroute.stageDrc = { state: __text(drc.state), totalCount: __finite(drc.totalCount) }; }
            const fallback = await __fallbackFullReroute(copperBaseline, p.acuteAllowance, 3000);
            if (fallback.failed) {
              if (localReroute) localReroute.fallbackClearError = fallback.clearError;
              throw new Error('降级 move_component 局部重布后 DRC 不净且回退整板清线失败: ' + fallback.clearError + ': ' + compId);
            }
            if (fallback.routeError) throw new Error('降级 move_component 后回退整板自动布线失败: ' + fallback.routeError + ': ' + compId);
            routingBefore = fallback.route ? fallback.route : { error: fallback.routeError };
            rerouteQuality = fallback.rerouteQuality;
            if (!rerouteQuality.guard.ok) {
              throw new Error('降级重布线输出锐角拐角 ' + rerouteQuality.guard.acuteCount + ' 个（基线 ' + rerouteQuality.guard.baselineAcuteCount + ' 个' + (rerouteQuality.guard.acuteAllowance > 0 ? '，已授权允许新增 ' + rerouteQuality.guard.acuteAllowance + ' 个' : '') + '），拒绝落盘: ' + compId);
            }
            pourRebuild = await __rebuildPcbPours();
            if (pourRebuild && pourRebuild.pourCount > 0 && !pourRebuild.ok) {
              throw new Error('降级 move_component 后重建铺铜失败: ' + pourRebuild.errors.join('；'));
            }
            drc = await eda.pcb_Drc.checkDetailed();
          }
          if (drc && __drcGateFailed(drc, 0)) {
            throw new Error('降级 move_component 后 DRC 违规 ' + (__finite(drc.totalCount) || 0) + ' 个，回滚: ' + compId);
          }
          result.mutated = true;
          result.modifiedScopes = ['pcb'];
          result.returnValue = { primitiveId: compId, degradedFromSilk: silkId, object: __state(moved), routing: routingBefore, rerouteScope, affectedNets: localPlan.eligible === true ? localPlan.nets.slice() : null, localReroute: localReroute ? __clean(localReroute, 0) : null, preRouteViaRestore: __clean(preRouteViaRestore, 0), gndViaRestore: __clean(rerouteQuality.gndViaRestore, 0), acuteGuard: __clean(rerouteQuality.guard, 0), pourRebuild: pourRebuild ? __clean(pourRebuild, 0) : null, drc: drc && { state: drc.state, totalCount: drc.totalCount } };
        } catch (e) {
          // 回滚：优先按基线精确恢复走线/过孔，失败再清线重布+补回 GND 过孔
          try {
            await eda.pcb_PrimitiveComponent.modify(compId, { x: compState.X, y: compState.Y });
            await __sleep(500);
            const restore = await __restoreBaselineCopper(copperBaseline);
            if (!restore.ok) {
              try { await eda.pcb_Document.clearRouting(); } catch (e2) {}
              await __sleep(500);
              await __restoreGndStitchingVias(copperBaseline.vias);
              await __sleep(400);
              await eda.pcb_Document.autoRouting({ cornerStyle: 0, optimization: 1 });
              await __sleep(2000);
              await __restoreGndStitchingVias(copperBaseline.vias);
            }
            await __rebuildPcbPours();
          } catch (rbErr) { /* 回滚失败不阻断原始错误 */ }
          throw e;
        }
        await __sleep(250);
        const afterComp = await __readPcbState('component', compId);
        result.after = afterComp;
        const expectedMove = { Layer: moveProps.layer, X: moveProps.x, Y: moveProps.y, Rotation: moveProps.rotation };
        const mismatch = __mismatches(expectedMove, afterComp, Object.keys(expectedMove).filter((k) => expectedMove[k] !== undefined));
        result.readbackValid = mismatch.length === 0;
        if (!result.readbackValid) throw new Error('降级 move_component 回读不匹配: ' + JSON.stringify(mismatch));
      } else {
        result.mutated = true;
        result.modifiedScopes = ['pcb'];
        result.returnValue = { silkPrimitiveId: silkId, object: __state(modified) };
      }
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
    } else if (action.type === 'pcb.beautify_routing') {
      // 2027-01-01：走线整洁度精简（删旧段→建 45°/90° 新段→官方 DRC=0 硬门禁→失败恢复旧段并复检）。
      await __openDocument(__pcbInfo.uuid);
      const routingNet = __text(p.net);
      const routingLayer = __finite(p.layer);
      const routingWidth = __finite(p.lineWidth);
      const removeIds = Array.isArray(p.removeLineIds) ? p.removeLineIds.map(__text).filter(Boolean) : [];
      const createLines = Array.isArray(p.createLines) ? p.createLines : [];
      const beforeStates = [];
      for (const id of removeIds) {
        const live = await __readPcbState('line', id);
        beforeStates.push({
          id,
          net: __text(live.Net),
          layer: __finite(live.Layer),
          startX: __finite(live.StartX),
          startY: __finite(live.StartY),
          endX: __finite(live.EndX),
          endY: __finite(live.EndY),
          lineWidth: __finite(live.LineWidth),
          primitiveLock: live.PrimitiveLock === true
        });
      }
      result.before = beforeStates.map((item) => __clean(item, 0));
      let groupId = null;
      let groupCommitted = false;
      let groupCommitResult = null;
      let groupError = null;
      try {
        if (typeof eda.pcb_Document.beginCommandGroup === 'function') {
          const group = await eda.pcb_Document.beginCommandGroup('jlc-routing-beautify');
          groupId = group && group.groupId ? group.groupId : null;
        }
      } catch (groupErrorCaught) {
        groupId = null;
        groupError = __errorText(groupErrorCaught);
      }
      let createdIds = [];
      let deleteInfo = null;
      let drc = null;
      let baselineDrc = null;
      let pourRebuild = null;
      try { baselineDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true }); } catch (baseDrcError) { baselineDrc = null; }
      const baselineDrcTotal = baselineDrc && __finite(baselineDrc.totalCount) !== null ? __finite(baselineDrc.totalCount) : null;
      const preActionObjects = await __getAll(() => eda.pcb_PrimitiveLine.getAll(), 3);
      const preActionIds = new Set((Array.isArray(preActionObjects) ? preActionObjects : [])
        .map((item) => __text(__state(item).PrimitiveId))
        .filter(Boolean));
      try {
        deleteInfo = __clean(await eda.pcb_PrimitiveLine.delete(removeIds), 0);
        await __sleep(250);
        for (const id of removeIds) {
          let stillThere = false;
          try { stillThere = Boolean(await eda.pcb_PrimitiveLine.get(id)); } catch (goneError) { stillThere = false; }
          if (stillThere) throw new Error('待删旧走线删除后仍存在: ' + id);
        }
        for (const seg of createLines) {
          const object = await eda.pcb_PrimitiveLine.create(
            routingNet, routingLayer, seg.startX, seg.startY, seg.endX, seg.endY,
            routingWidth, false
          );
          if (!object) throw new Error('PCB_PrimitiveLine.create 返回 undefined');
          await __sleep(80);
        }
        await __sleep(400);
        // EDA 可能把与既有图元相交的新线段自动分割；按“动作前不存在的同网同层走线”收集全部新段。
        const postActionObjects = await __getAll(() => eda.pcb_PrimitiveLine.getAll(), 3);
        const postStates = (Array.isArray(postActionObjects) ? postActionObjects : []).map((item) => __state(item));
        createdIds = postStates
          .filter((st) => {
            const id = __text(st.PrimitiveId);
            return id && !preActionIds.has(id)
              && __text(st.Net) === routingNet && __finite(st.Layer) === routingLayer;
          })
          .map((st) => __text(st.PrimitiveId));
        // 先按新走线重建既有铺铜成品，再做官方 DRC 门禁；铺铜重建失败视为门禁失败进入回滚。
        pourRebuild = await __rebuildPcbPours();
        if (pourRebuild && pourRebuild.pourCount > 0 && !pourRebuild.ok) {
          throw new Error('走线精简后重建铺铜失败: ' + pourRebuild.errors.join('；'));
        }
        // 2027-01-01 实测：未提交命令组内的 DRC 会把待处理铜皮判为旧填充区（提交后 0 违规），
        // 因此先提交命令组再跑官方 DRC 增量门禁；提交失败视为门禁失败进入回滚。
        if (groupId) {
          try {
            groupCommitResult = await eda.pcb_Document.commitCommandGroup(groupId);
            groupCommitted = groupCommitResult !== false;
          } catch (commitErrorCaught) {
            groupCommitted = false;
            groupError = __errorText(commitErrorCaught);
          }
          if (!groupCommitted) {
            throw new Error('走线精简命令组提交失败，无法保证改动持久化: ' + (groupError || 'unknown'));
          }
          await __sleep(400);
        }
        drc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
        const drcTotal = drc && __finite(drc.totalCount) !== null ? __finite(drc.totalCount) : null;
        const newViolations = __drcNewViolations(baselineDrc, drc);
        const gateBrief = __drcViolationBrief(drc);
        const detail = gateBrief.slice(0, 4)
          .map((v) => (v.rule || 'DRC') + ' ' + (v.a || '') + '->' + (v.b || '')
            + (v.min !== null && v.need !== null ? ' min=' + v.min + '/need=' + v.need : ''))
          .join('；');
        if (!drc || newViolations.length > 0) {
          throw new Error('走线精简后新增 DRC 违规 ' + newViolations.length + ' 个（基线违规 ' + (baselineDrcTotal === null ? '未取得' : baselineDrcTotal) + '，当前 ' + (drcTotal === null ? '未取得' : drcTotal) + '；' + newViolations.slice(0, 3).join(' / ') + '；' + detail + '），恢复旧走线');
        }
      } catch (gateError) {
        // 显式恢复：删除本轮新建线段（含 EDA 自动分割产生的新段）→ 按基线几何重建旧段 → 重建铺铜 → DRC 复检。
        // 命令组若尚未提交（失败发生在提交前）先关闭，避免未提交组污染后续动作与最终保存。
        if (groupId && !groupCommitted) {
          try {
            const closeRaw = await eda.pcb_Document.commitCommandGroup(groupId);
            groupCommitted = closeRaw !== false;
          } catch (closeError) {
            try { await eda.pcb_Document.rollbackCommandGroup(groupId); } catch (rollbackGroupError) { /* 尽力关闭 */ }
          }
        }
        let rollbackGroupId = null;
        try {
          if (typeof eda.pcb_Document.beginCommandGroup === 'function') {
            const rollbackGroup = await eda.pcb_Document.beginCommandGroup('jlc-routing-beautify-rollback');
            rollbackGroupId = rollbackGroup && rollbackGroup.groupId ? rollbackGroup.groupId : null;
          }
        } catch (rollbackBeginError) { rollbackGroupId = null; }
        const rollbackDeleteIds = new Set(createdIds);
        try {
          const nowObjects = await __getAll(() => eda.pcb_PrimitiveLine.getAll(), 3);
          const nowStates = (Array.isArray(nowObjects) ? nowObjects : []).map((item) => __state(item));
          for (const st of nowStates) {
            const id = __text(st.PrimitiveId);
            if (id && !preActionIds.has(id)
              && __text(st.Net) === routingNet && __finite(st.Layer) === routingLayer) {
              rollbackDeleteIds.add(id);
            }
          }
        } catch (scanError) { /* 使用 createdIds 兜底 */ }
        for (const id of rollbackDeleteIds) {
          try { await eda.pcb_PrimitiveLine.delete([id]); } catch (delNewError) { /* 尽力 */ }
        }
        await __sleep(250);
        const recreated = [];
        for (const old of beforeStates) {
          try {
            const obj = await eda.pcb_PrimitiveLine.create(
              old.net, old.layer, old.startX, old.startY, old.endX, old.endY,
              old.lineWidth, old.primitiveLock === true
            );
            if (obj) {
              const st = __state(obj);
              recreated.push({ primitiveId: __text(st.PrimitiveId), net: old.net, layer: old.layer });
            }
          } catch (restoreError) { /* 尽力恢复，复检 DRC 判定 */ }
        }
        await __sleep(300);
        const postRestorePourRebuild = await __rebuildPcbPours();
        let rollbackGroupCommitted = false;
        if (rollbackGroupId) {
          try {
            const rollbackCommitRaw = await eda.pcb_Document.commitCommandGroup(rollbackGroupId);
            rollbackGroupCommitted = rollbackCommitRaw !== false;
          } catch (rollbackCommitError) { rollbackGroupCommitted = false; }
          await __sleep(400);
        }
        let postDrc = null;
        try {
          postDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
        } catch (postError) { postDrc = null; }
        const postTotal = postDrc && __finite(postDrc.totalCount) !== null ? __finite(postDrc.totalCount) : null;
        const postNew = __drcNewViolations(baselineDrc, postDrc);
        const restoredClean = Boolean(postDrc) && postNew.length === 0
          && (baselineDrc !== null
            ? (postTotal === null || baselineDrcTotal === null || postTotal <= baselineDrcTotal)
            : (__text(postDrc.state) !== 'failed' && (postTotal === null || postTotal === 0)));
        result.mutated = true;
        result.modifiedScopes = ['pcb'];
        result.rolledBack = true;
        result.returnValue = {
          net: routingNet,
          layer: routingLayer,
          removeLineIds: removeIds,
          createdIds: [],
          rolledBack: true,
          restoredLines: recreated,
          pourRebuild: pourRebuild ? __clean(pourRebuild, 0) : null,
          postRestorePourRebuild: __clean(postRestorePourRebuild, 0),
          commandGroup: groupId ? (groupCommitted ? 'committed' : 'unavailable') : 'unavailable',
          commandGroupError: groupError,
          rollbackCommandGroup: rollbackGroupId ? (rollbackGroupCommitted ? 'committed' : 'unavailable') : 'unavailable',
          baselineDrc: baselineDrc ? { state: __text(baselineDrc.state), totalCount: baselineDrcTotal } : null,
          gateDrc: drc ? { state: __text(drc.state), totalCount: __finite(drc.totalCount), newViolationCount: __drcNewViolations(baselineDrc, drc).length, violations: __drcViolationBrief(drc) } : null,
          postRestoreDrc: postDrc ? { state: __text(postDrc.state), totalCount: postTotal, newViolationCount: postNew.length, violations: __drcViolationBrief(postDrc) } : null
        };
        result.after = { rolledBack: true, postRestoreDrc: result.returnValue.postRestoreDrc };
        if (restoredClean) {
          result.isolatedFailure = true;
          result.readbackValid = true;
          result.warnings = [__errorText(gateError) + '；已恢复旧走线几何并复检 DRC=0，工程保持基线走线状态。'];
          result.elapsedMs = Date.now() - started;
          return result;
        }
        result.readbackValid = false;
        throw new Error(__errorText(gateError) + '；恢复旧走线后复检仍有 DRC: ' + JSON.stringify(result.returnValue.postRestoreDrc) + '。请使用本轮开始时的工程备份恢复。');
      }
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      result.returnValue = {
        net: routingNet,
        layer: routingLayer,
        removeLineIds: removeIds,
        createdIds,
        createdCount: createdIds.length,
        deleteResult: deleteInfo,
        pourRebuild: pourRebuild ? __clean(pourRebuild, 0) : null,
        baselineDrc: baselineDrc ? { state: __text(baselineDrc.state), totalCount: baselineDrcTotal } : null,
        drc: drc ? { state: __text(drc.state), totalCount: __finite(drc.totalCount), newViolationCount: __drcNewViolations(baselineDrc, drc).length, violations: __drcViolationBrief(drc) } : null,
        commandGroup: groupId ? (groupCommitted ? 'committed' : 'unavailable') : 'unavailable',
        commandGroupCommit: __clean(groupCommitResult, 0),
        commandGroupError: groupError
      };
      result.after = result.returnValue;
      result.readbackValid = true;
    } else if (action.type === 'pcb.add_copper_pour') {
      // 2026-12-30：条件判断后的受控铺铜（沙箱 4.1.93 已端到端验证）：
      // 板框多边形 -> pcb_PrimitivePour.create -> 同会话状态回读 -> rebuildCopperRegion 重建 ->
      // 官方 DRC=0 硬门禁；门禁失败删除新建铺铜并复检 DRC，干净恢复时按隔离回滚返回。
      await __openDocument(__pcbInfo.uuid);
      const pourLayer = __finite(p.layer);
      const pourNet = __text(p.net);
      // 多边形来源优先级：计划携带的基线板框源数组 -> 实时 layer-11 polyline 源 -> boardBounds 内缩矩形。
      let pourPolygon = null;
      let polygonSourceKind = null;
      if (Array.isArray(p.polygonSource) && p.polygonSource.length >= 3) {
        try {
          pourPolygon = eda.pcb_MathPolygon.createPolygon(p.polygonSource);
          polygonSourceKind = 'plan-outline-source';
        } catch (planPolyError) {
          pourPolygon = null;
        }
      }
      if (!pourPolygon) {
        const outlineObjects = await __getAll(() => eda.pcb_PrimitivePolyline.getAll(), 3);
        const outlineStates = (Array.isArray(outlineObjects) ? outlineObjects : []).map((item) => __state(item));
        const outlineItem = outlineStates.find((item) => __finite(item.Layer) === 11 && item.Polygon);
        const liveSource = outlineItem && outlineItem.Polygon
          ? (Array.isArray(outlineItem.Polygon) ? outlineItem.Polygon : outlineItem.Polygon.polygon)
          : null;
        if (Array.isArray(liveSource) && liveSource.length >= 3) {
          pourPolygon = eda.pcb_MathPolygon.createPolygon(liveSource);
          polygonSourceKind = 'live-outline-source';
        }
      }
      if (!pourPolygon) {
        const boardBox = await __liveBoardBounds();
        if (!boardBox || !(boardBox.width > 0) || !(boardBox.height > 0)) {
          throw new Error('无法构造铺铜多边形：计划/实时均无板框轮廓源，且 boardBounds 无效');
        }
        const inset = __finite(p.insetMil) !== null ? Math.max(0, __finite(p.insetMil)) : 20;
        const rectWidth = Math.max(10, boardBox.width - inset * 2);
        const rectHeight = Math.max(10, boardBox.height - inset * 2);
        pourPolygon = eda.pcb_MathPolygon.createPolygon([
          'R', (boardBox.minX + boardBox.maxX) / 2, (boardBox.minY + boardBox.maxY) / 2,
          rectWidth, rectHeight, 0, 0
        ]);
        polygonSourceKind = 'bounds-inset-rectangle';
      }
      const pourName = __text(p.pourName) || ('JLC-LIVE-' + (pourNet || 'NC') + '-L' + pourLayer);
      const pourPriority = __finite(p.priority) !== null ? __finite(p.priority) : 5;
      const pourLineWidth = __finite(p.lineWidth) !== null ? __finite(p.lineWidth) : 10;
      const pourFillMethod = __text(p.fillMethod) || 'solid';
      const pour = await eda.pcb_PrimitivePour.create(
        pourNet, pourLayer, pourPolygon, pourFillMethod,
        p.preserveSilos === true, pourName, pourPriority, pourLineWidth, false
      );
      if (!pour) throw new Error('PCB_PrimitivePour.create 返回 undefined/null');
      const pourId = __text(pour.getState_PrimitiveId());
      if (!pourId) throw new Error('PCB_PrimitivePour.create 未返回图元 PrimitiveId');
      await __sleep(600);
      const pourState = __state(pour);
      const pourMismatch = [];
      if (__text(pourState.Net) !== pourNet) pourMismatch.push('Net');
      if (__finite(pourState.Layer) !== pourLayer) pourMismatch.push('Layer');
      if (__text(pourState.PourName) !== pourName) pourMismatch.push('PourName');
      result.before = null;
      result.after = { primitiveId: pourId, polygonSourceKind, state: pourState };
      result.returnValue = {
        primitiveId: pourId,
        net: pourNet,
        layer: pourLayer,
        pourName,
        polygonSourceKind,
        create: __clean(pourState, 0)
      };
      if (pourMismatch.length) throw new Error('新建铺铜同会话回读不匹配: ' + pourMismatch.join(','));
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      // 重建铜皮（@beta：官方文档注明纯 API 创建的铺铜上个别版本可能报内部错误；
      // 失败时铺铜定义仍已创建并可保存，保留为软警告，由报告提示客户端“重建覆铜”，不删除回滚）。
      const pourWarnings = [];
      const rebuildInfo = { attempted: p.rebuild !== false, ok: false, error: null, pouredId: null };
      if (p.rebuild !== false) {
        try {
          const rebuilt = await pour.rebuildCopperRegion();
          rebuildInfo.ok = true;
          rebuildInfo.pouredId = rebuilt && rebuilt.getState_PrimitiveId
            ? __text(rebuilt.getState_PrimitiveId())
            : pourId;
          await __sleep(1500);
        } catch (rebuildError) {
          rebuildInfo.error = __errorText(rebuildError);
          pourWarnings.push('铺铜定义已创建，但 rebuildCopperRegion 重建铜皮失败（' + rebuildInfo.error
            + '）；定义可正常保存，成品铜皮可在 EDA 客户端执行“重建覆铜”生成。');
        }
      }
      result.returnValue.rebuild = rebuildInfo;
      // 官方 DRC 硬门禁。
      let pourDrc = null;
      try {
        pourDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
      } catch (pourDrcError) {
        pourDrc = null;
        pourWarnings.push('铺铜后 DRC 采集异常: ' + __errorText(pourDrcError));
      }
      const pourDrcTotal = pourDrc && __finite(pourDrc.totalCount) !== null ? __finite(pourDrc.totalCount) : null;
      const pourDrcFailed = pourDrc && __text(pourDrc.state) === 'failed';
      const gateViolated = p.drcGate !== false
        && pourDrc !== null
        && (pourDrcFailed || pourDrcTotal > (__finite(p.maxDrcViolations) || 0));
      result.returnValue.drc = pourDrc
        ? { state: __text(pourDrc.state), totalCount: pourDrcTotal, violations: __drcViolationBrief(pourDrc) }
        : null;
      if (gateViolated) {
        const gateBrief = __drcViolationBrief(pourDrc);
        const gateDetail = gateBrief.slice(0, 4)
          .map((v) => (v.rule || 'DRC') + ' ' + (v.a || '') + '->' + (v.b || '')
            + (v.min !== null && v.need !== null ? ' min=' + v.min + '/need=' + v.need : ''))
          .join('；');
        let deleteResult = null;
        try {
          deleteResult = await eda.pcb_PrimitivePour.delete([pourId]);
        } catch (deleteError) {
          deleteResult = { error: __errorText(deleteError) };
        }
        await __sleep(1500);
        let postDrc = null;
        try {
          postDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
        } catch (postError) {
          postDrc = null;
        }
        const postTotal = postDrc && __finite(postDrc.totalCount) !== null ? __finite(postDrc.totalCount) : null;
        const restoredClean = Boolean(postDrc) && __text(postDrc.state) !== 'failed'
          && (postTotal === null || postTotal === 0);
        result.rolledBack = true;
        result.returnValue.rolledBack = true;
        result.returnValue.deleteResult = __clean(deleteResult, 0);
        result.returnValue.gateDrc = { state: __text(pourDrc.state), totalCount: pourDrcTotal, violations: gateBrief };
        result.returnValue.postRestoreDrc = postDrc
          ? { state: __text(postDrc.state), totalCount: postTotal, violations: __drcViolationBrief(postDrc) }
          : null;
        result.after = { rolledBack: true, deleteResult: __clean(deleteResult, 0), postRestoreDrc: result.returnValue.postRestoreDrc };
        if (restoredClean) {
          // 与布局/丝印门禁同口径：板已恢复无该铺铜的干净 DRC 状态，动作按隔离回滚判回读通过。
          result.isolatedFailure = true;
          result.readbackValid = true;
          result.warnings = pourWarnings.concat([
            '铺铜后 DRC 门禁失败（' + pourDrcTotal + ' 个：' + gateDetail
            + '）；已删除新建铺铜并复检 DRC=0，工程恢复无该铺铜基线。'
          ]);
          result.elapsedMs = Date.now() - started;
          return result;
        }
        result.readbackValid = false;
        result.warnings = pourWarnings;
        throw new Error('铺铜 DRC 门禁失败（' + gateDetail + '），删除铺铜后复检仍有 DRC: '
          + JSON.stringify(result.returnValue.postRestoreDrc) + '；请使用本轮开始时的工程备份恢复。');
      }
      result.warnings = pourWarnings;
      result.readbackValid = true;
    } else if (action.type === 'pcb.add_thermal_vias') {
      // 2027-01-01：散热焊盘过孔阵列（逐个建 GND 过孔→官方 DRC 增量门禁→失败删除新建过孔并复检回滚）。
      await __openDocument(__pcbInfo.uuid);
      const viaSpecs = Array.isArray(p.vias) ? p.vias : [];
      if (!viaSpecs.length) throw new Error('pcb.add_thermal_vias 缺少 vias');
      const liveBoundsNow = await __liveBoardBounds();
      if (!liveBoundsNow) throw new Error('实时 PCB 缺少有效板框');
      for (const via of viaSpecs) {
        if (!(via.diameter > via.holeDiameter)) throw new Error('过孔外径必须大于孔径');
        const frame = __pointBox(via.x, via.y, via.diameter / 2);
        if (!__rectInside(frame, liveBoundsNow)) throw new Error('待创建散热过孔外缘超出实时板框');
      }
      let baselineDrc = null;
      try { baselineDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true }); } catch (baselineError) { baselineDrc = null; }
      const baselineDrcTotal = baselineDrc && __finite(baselineDrc.totalCount) !== null ? __finite(baselineDrc.totalCount) : null;
      const createdViaIds = [];
      let viaDrc = null;
      let gateFailure = null;
      try {
        for (const via of viaSpecs) {
          const viaType = via.viaType === undefined
            ? (__finite(p.viaType) !== null ? __finite(p.viaType) : 0)
            : via.viaType;
          const object = await eda.pcb_PrimitiveVia.create(
            __text(p.net), via.x, via.y, via.holeDiameter, via.diameter, viaType,
            null, null, false
          );
          if (!object) throw new Error('PCB_PrimitiveVia.create 返回空值');
          const id = __text(object.getState_PrimitiveId ? object.getState_PrimitiveId() : __state(object).PrimitiveId);
          if (!id) throw new Error('PCB_PrimitiveVia.create 未返回 PrimitiveId');
          createdViaIds.push(id);
          await __sleep(120);
        }
        await __sleep(600);
        viaDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
        const viaDrcTotal = viaDrc && __finite(viaDrc.totalCount) !== null ? __finite(viaDrc.totalCount) : null;
        const viaDrcFailed = viaDrc && __text(viaDrc.state) === 'failed';
        const newViolations = __drcNewViolations(baselineDrc, viaDrc);
        const maxViolations = __finite(p.maxDrcViolations) || 0;
        if (p.drcGate !== false && (!viaDrc || viaDrcFailed || viaDrcTotal === null
          || viaDrcTotal > maxViolations || newViolations.length > 0)) {
          throw new Error('散热过孔后 DRC 门禁失败：新增违规 ' + newViolations.length + ' 个，当前总数 '
            + (viaDrcTotal === null ? '未取得' : viaDrcTotal)
            + (newViolations.length ? '（' + newViolations.slice(0, 3).join(' / ') + '）' : ''));
        }
      } catch (gateError) {
        gateFailure = gateError;
      }
      if (gateFailure) {
        for (const id of createdViaIds) {
          try { await eda.pcb_PrimitiveVia.delete([id]); } catch (deleteError) { /* 尽力删除 */ }
        }
        await __sleep(600);
        let postDrc = null;
        try { postDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true }); } catch (postError) { postDrc = null; }
        const postTotal = postDrc && __finite(postDrc.totalCount) !== null ? __finite(postDrc.totalCount) : null;
        const postNew = __drcNewViolations(baselineDrc, postDrc);
        const restoredClean = Boolean(postDrc) && __text(postDrc.state) !== 'failed'
          && postNew.length === 0
          && (baselineDrc !== null
            ? (postTotal === null || baselineDrcTotal === null || postTotal <= baselineDrcTotal)
            : (postTotal !== null && postTotal === 0));
        result.mutated = true;
        result.modifiedScopes = ['pcb'];
        result.rolledBack = true;
        result.returnValue = {
          net: __text(p.net),
          padPrimitiveId: __text(p.padPrimitiveId),
          createdIds: [],
          rolledBack: true,
          deletedViaIds: createdViaIds,
          baselineDrc: baselineDrc ? { state: __text(baselineDrc.state), totalCount: baselineDrcTotal } : null,
          gateDrc: viaDrc ? {
            state: __text(viaDrc.state), totalCount: __finite(viaDrc.totalCount),
            newViolationCount: __drcNewViolations(baselineDrc, viaDrc).length,
            violations: __drcViolationBrief(viaDrc)
          } : null,
          postRestoreDrc: postDrc ? {
            state: __text(postDrc.state), totalCount: postTotal,
            newViolationCount: postNew.length, violations: __drcViolationBrief(postDrc)
          } : null
        };
        result.after = { rolledBack: true, postRestoreDrc: result.returnValue.postRestoreDrc };
        if (restoredClean) {
          result.isolatedFailure = true;
          result.readbackValid = true;
          result.warnings = [__errorText(gateFailure) + '；已删除新建散热过孔并复检 DRC 回到基线，工程保持无该过孔状态。'];
          result.elapsedMs = Date.now() - started;
          return result;
        }
        result.readbackValid = false;
        throw new Error(__errorText(gateFailure) + '；删除新建散热过孔后复检仍有 DRC: '
          + JSON.stringify(result.returnValue.postRestoreDrc) + '。请使用本轮开始时的工程备份恢复。');
      }
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      result.returnValue = {
        net: __text(p.net),
        padPrimitiveId: __text(p.padPrimitiveId),
        createdIds: createdViaIds,
        createdCount: createdViaIds.length,
        baselineDrc: baselineDrc ? { state: __text(baselineDrc.state), totalCount: baselineDrcTotal } : null,
        drc: viaDrc ? {
          state: __text(viaDrc.state), totalCount: __finite(viaDrc.totalCount),
          newViolationCount: __drcNewViolations(baselineDrc, viaDrc).length,
          violations: __drcViolationBrief(viaDrc)
        } : null
      };
      result.after = result.returnValue;
      result.readbackValid = true;
    } else if (action.type === 'pcb.modify_board_outline') {
      // 2027-01-01：保留布局的板框适配事务：
      // 记录既有铺铜 → 删旧铺铜/旧板框 → 建新板框（R 圆角/矩形）→ 按新轮廓重建既有铺铜 →
      // 官方 DRC=0 硬门禁；失败则删新建铺铜/新板框、恢复旧板框并按旧轮廓重建旧铺铜后复检 DRC。
      await __openDocument(__pcbInfo.uuid);
      const outlineObjects = await __getAll(() => eda.pcb_PrimitivePolyline.getAll(), 3);
      const outlineStates = (Array.isArray(outlineObjects) ? outlineObjects : []).map((item) => __state(item));
      const liveOutline = outlineStates.find((item) => __finite(item.Layer) === 11
        && __text(item.PrimitiveId) === __text(p.outlinePrimitiveId))
        || outlineStates.find((item) => __finite(item.Layer) === 11);
      if (!liveOutline) throw new Error('实时 PCB 未找到 Layer11 板框');
      const oldOutlineId = __text(liveOutline.PrimitiveId);
      const oldOutlineSource = __polygonSourceOf(liveOutline.Polygon || liveOutline.polygon);
      if (!oldOutlineSource) throw new Error('实时板框缺少多边形源');
      const oldLineWidth = __finite(liveOutline.LineWidth) !== null
        ? __finite(liveOutline.LineWidth)
        : (__finite(p.lineWidth) || 10);
      if (!Array.isArray(p.newPolygonSource) || p.newPolygonSource.length < 3) {
        throw new Error('计划缺少新板框多边形源');
      }
      const pourObjects = await __getAll(() => eda.pcb_PrimitivePour.getAll(), 3);
      const oldPours = (Array.isArray(pourObjects) ? pourObjects : []).map((item) => {
        const st = __state(item);
        return {
          primitiveId: __text(st.PrimitiveId),
          net: __text(st.Net),
          layer: __finite(st.Layer),
          polygonSource: __polygonSourceOf(st.ComplexPolygon || st.Polygon || st.polygon),
          fillMethod: __text(st.PourFillMethod || st.FillMethod) || 'solid',
          preserveSilos: st.PreserveSilos === true,
          pourName: __text(st.PourName),
          priority: __finite(st.PourPriority) !== null ? __finite(st.PourPriority) : 1,
          lineWidth: __finite(st.LineWidth) !== null && __finite(st.LineWidth) >= 1 ? __finite(st.LineWidth) : 10
        };
      }).filter((row) => row.primitiveId);
      if (oldPours.length !== (Array.isArray(p.pours) ? p.pours.length : 0)) {
        throw new Error('实时铺铜数量与计划基线不一致: 实时 ' + oldPours.length + ' / 计划 ' + (Array.isArray(p.pours) ? p.pours.length : 0));
      }
      const buildPourFromSource = async (spec, source) => {
        const poly = eda.pcb_MathPolygon.createPolygon(source);
        if (!poly) throw new Error('pcb_MathPolygon.createPolygon 返回空值');
        const created = await eda.pcb_PrimitivePour.create(
          spec.net, spec.layer, poly, spec.fillMethod || 'solid',
          spec.preserveSilos === true, spec.pourName, spec.priority, spec.lineWidth, false
        );
        if (!created) throw new Error('PCB_PrimitivePour.create 返回空值');
        const id = __text(created.getState_PrimitiveId ? created.getState_PrimitiveId() : __state(created).PrimitiveId);
        if (!id) throw new Error('PCB_PrimitivePour.create 未返回 PrimitiveId');
        try { await created.rebuildCopperRegion(); } catch (rebuildError) { /* 成品重建失败由 DRC 门禁判定 */ }
        await __sleep(300);
        return id;
      };
      let baselineDrc = null;
      try { baselineDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true }); } catch (baselineError) { baselineDrc = null; }
      const baselineDrcTotal = baselineDrc && __finite(baselineDrc.totalCount) !== null ? __finite(baselineDrc.totalCount) : null;
      let oldPoursDeleted = false;
      let oldOutlineDeleted = false;
      let newOutlineId = null;
      const createdPourIds = [];
      let outlineDrc = null;
      let outlineFailure = null;
      try {
        if (oldPours.length) {
          const delPoursResult = await eda.pcb_PrimitivePour.delete(oldPours.map((row) => row.primitiveId));
          oldPoursDeleted = true;
          await __sleep(500);
        }
        await eda.pcb_PrimitivePolyline.delete([oldOutlineId]);
        oldOutlineDeleted = true;
        await __sleep(500);
        const newPolygon = eda.pcb_MathPolygon.createPolygon(p.newPolygonSource);
        if (!newPolygon) throw new Error('新板框 pcb_MathPolygon.createPolygon 返回空值');
        const createdOutline = await eda.pcb_PrimitivePolyline.create('', 11, newPolygon, __finite(p.lineWidth) || oldLineWidth, false);
        if (!createdOutline) throw new Error('PCB_PrimitivePolyline.create 返回空值');
        newOutlineId = __text(createdOutline.getState_PrimitiveId ? createdOutline.getState_PrimitiveId() : __state(createdOutline).PrimitiveId);
        if (!newOutlineId) throw new Error('新板框未返回 PrimitiveId');
        await __sleep(600);
        for (const spec of oldPours) {
          const id = await buildPourFromSource(spec, p.newPolygonSource);
          createdPourIds.push(id);
        }
        await __sleep(800);
        outlineDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
        const outlineDrcTotal = outlineDrc && __finite(outlineDrc.totalCount) !== null ? __finite(outlineDrc.totalCount) : null;
        const outlineDrcFailed = outlineDrc && __text(outlineDrc.state) === 'failed';
        const maxViolations = __finite(p.maxDrcViolations) || 0;
        if (p.drcGate !== false && (!outlineDrc || outlineDrcFailed || outlineDrcTotal === null || outlineDrcTotal > maxViolations)) {
          const brief = __drcViolationBrief(outlineDrc).slice(0, 4)
            .map((v) => (v.rule || 'DRC') + ' ' + (v.a || '') + '->' + (v.b || '')
              + (v.min !== null && v.need !== null ? ' min=' + v.min + '/need=' + v.need : ''))
            .join('；');
          throw new Error('板框/铺铜修改后 DRC 门禁失败（当前违规 ' + (outlineDrcTotal === null ? '未取得' : outlineDrcTotal) + '：' + brief + '）');
        }
      } catch (gateError) {
        outlineFailure = gateError;
      }
      if (outlineFailure) {
        for (const id of createdPourIds) {
          try { await eda.pcb_PrimitivePour.delete([id]); } catch (deleteError) { /* 尽力删除 */ }
        }
        if (createdPourIds.length) await __sleep(500);
        if (newOutlineId) {
          try { await eda.pcb_PrimitivePolyline.delete([newOutlineId]); } catch (deleteError) { /* 尽力删除 */ }
          await __sleep(400);
        }
        let restoredOutlineId = null;
        if (oldOutlineDeleted) {
          try {
            const oldPoly = eda.pcb_MathPolygon.createPolygon(oldOutlineSource);
            const restored = await eda.pcb_PrimitivePolyline.create('', 11, oldPoly, oldLineWidth, false);
            restoredOutlineId = restored
              ? __text(restored.getState_PrimitiveId ? restored.getState_PrimitiveId() : __state(restored).PrimitiveId)
              : null;
          } catch (restoreOutlineError) { restoredOutlineId = null; }
          await __sleep(500);
        }
        const restoredPours = [];
        if (oldPoursDeleted) {
          for (const spec of oldPours) {
            try {
              const id = await buildPourFromSource(spec, spec.polygonSource || p.baselinePolygonSource);
              restoredPours.push({ primitiveId: id, net: spec.net, layer: spec.layer, pourName: spec.pourName });
            } catch (restorePourError) { /* 复检 DRC 判定 */ }
          }
          await __sleep(800);
        }
        let postDrc = null;
        try { postDrc = await eda.pcb_Drc.checkDetailed({ includeGroups: true }); } catch (postError) { postDrc = null; }
        const postTotal = postDrc && __finite(postDrc.totalCount) !== null ? __finite(postDrc.totalCount) : null;
        const outlineRestored = !oldOutlineDeleted || Boolean(restoredOutlineId);
        const poursRestored = !oldPoursDeleted || restoredPours.length === oldPours.length;
        const restoredClean = Boolean(postDrc) && __text(postDrc.state) !== 'failed'
          && postTotal !== null && postTotal === 0 && outlineRestored && poursRestored;
        result.mutated = true;
        result.modifiedScopes = ['pcb'];
        result.rolledBack = true;
        result.returnValue = {
          outlinePrimitiveId: newOutlineId,
          previousOutlineId: oldOutlineId,
          rolledBack: true,
          restoredOutlineId: restoredOutlineId || oldOutlineId,
          restoredPours,
          baselineDrc: baselineDrc ? { state: __text(baselineDrc.state), totalCount: baselineDrcTotal } : null,
          gateDrc: outlineDrc ? {
            state: __text(outlineDrc.state), totalCount: __finite(outlineDrc.totalCount),
            violations: __drcViolationBrief(outlineDrc)
          } : null,
          postRestoreDrc: postDrc ? {
            state: __text(postDrc.state), totalCount: postTotal,
            violations: __drcViolationBrief(postDrc)
          } : null
        };
        result.after = { rolledBack: true, restoredOutlineId: restoredOutlineId || oldOutlineId, restoredPours, postRestoreDrc: result.returnValue.postRestoreDrc };
        if (restoredClean) {
          result.isolatedFailure = true;
          result.readbackValid = true;
          result.warnings = [__errorText(outlineFailure) + '；已恢复旧板框并按旧轮廓重建旧铺铜，复检 DRC=0，工程保持基线板框与铺铜状态。'];
          result.elapsedMs = Date.now() - started;
          return result;
        }
        result.readbackValid = false;
        throw new Error(__errorText(outlineFailure) + '；恢复旧板框/旧铺铜后复检仍有 DRC: '
          + JSON.stringify(result.returnValue.postRestoreDrc) + '。请使用本轮开始时的工程备份恢复。');
      }
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      result.returnValue = {
        outlinePrimitiveId: newOutlineId,
        previousOutlineId: oldOutlineId,
        newBounds: p.newBounds || null,
        cornerRadius: __finite(p.cornerRadius),
        newPolygonSource: p.newPolygonSource,
        pours: createdPourIds.map((id, index) => ({
          primitiveId: id,
          net: oldPours[index].net,
          layer: oldPours[index].layer,
          pourName: oldPours[index].pourName
        })),
        baselineDrc: baselineDrc ? { state: __text(baselineDrc.state), totalCount: baselineDrcTotal } : null,
        drc: outlineDrc ? {
          state: __text(outlineDrc.state), totalCount: __finite(outlineDrc.totalCount),
          violations: __drcViolationBrief(outlineDrc)
        } : null
      };
      result.after = result.returnValue;
      result.readbackValid = true;
    } else if (action.type === 'sch.remove_rectangle') {
      const page = __findSchematicPage(p);
      if (!page) throw new Error('实时工程中不存在目标原理图页面');
      await __openDocument(page.uuid);
      const beforeObjects = await __getAll(() => eda.sch_PrimitiveRectangle.getAll(), 3);
      const beforeRectangle = (Array.isArray(beforeObjects) ? beforeObjects : [])
        .map((item) => __state(item))
        .find((item) => __text(item.PrimitiveId) === __text(p.primitiveId));
      if (!beforeRectangle) throw new Error('待删除旧技能矩形在实时页面中不存在: ' + p.primitiveId);
      result.before = beforeRectangle;
      const rawDelete = await eda.sch_PrimitiveRectangle.delete(p.primitiveId);
      result.returnValue = {
        primitiveId: p.primitiveId,
        deleteResult: __clean(rawDelete, 0)
      };
      result.mutated = true;
      result.modifiedScopes = ['schematic'];
      let stillExists = true;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await __sleep(attempt === 0 ? 350 : 300);
        await __openDocument(page.uuid);
        const afterObjects = await __getAll(() => eda.sch_PrimitiveRectangle.getAll(), 3);
        const ids = new Set((Array.isArray(afterObjects) ? afterObjects : [])
          .map((item) => __text(__state(item).PrimitiveId))
          .filter(Boolean));
        stillExists = ids.has(__text(p.primitiveId));
        if (!stillExists) break;
      }
      if (stillExists) {
        throw new Error('受控删除旧技能矩形回读失败，图元仍存在: ' + p.primitiveId);
      }
      result.idDeltaVerified = true;
      result.getReadback = { PrimitiveId: p.primitiveId, deleted: true };
      result.after = { PrimitiveId: p.primitiveId, removed: true };
      result.readbackValid = true;
    } else if (action.type === 'sch.add_rectangle') {
      const page = __findSchematicPage(p);
      if (!page) throw new Error('实时工程中不存在目标原理图页面');
      await __openDocument(page.uuid);
      const beforeObjects = await __getAll(() => eda.sch_PrimitiveRectangle.getAll(), 3);
      const beforeIds = new Set((Array.isArray(beforeObjects) ? beforeObjects : [])
        .map((item) => __text(__state(item).PrimitiveId))
        .filter(Boolean));
      const addParams = {
        projectId: p.projectId,
        schematicName: p.schematicName,
        pageName: p.pageName,
        x: p.x,
        y: p.y,
        width: p.width,
        height: p.height,
        rotation: p.rotation
      };
      const rawAdd = await eda.sch_SourcePrimitiveRectangle.add(addParams);
      const addResult = __clean(rawAdd, 0);
      result.returnValue = { primitiveId: null, addResult };
      if (!rawAdd || typeof rawAdd !== 'object' || rawAdd.ok !== true || !rawAdd.value) {
        const errorInfo = rawAdd && typeof rawAdd === 'object' && rawAdd.error ? rawAdd.error : {};
        throw new Error(
          'SCH_SourcePrimitiveRectangle.add 失败: '
          + (errorInfo.code || 'SOURCE_ERROR')
          + (errorInfo.message ? ' - ' + errorInfo.message : '')
        );
      }
      const addValue = rawAdd.value;
      const newId = __text(
        addValue && typeof addValue === 'object'
          ? (addValue.primitiveId !== undefined ? addValue.primitiveId
            : (addValue.PrimitiveId !== undefined ? addValue.PrimitiveId : ''))
          : (typeof addValue === 'string' ? addValue : '')
      );
      if (!newId) throw new Error('SCH_SourcePrimitiveRectangle.add 未返回有效 primitiveId');
      result.returnValue = { primitiveId: newId, addResult };
      result.mutated = true;
      result.modifiedScopes = ['schematic'];
      let newIds = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await __sleep(attempt === 0 ? 350 : 300);
        await __openDocument(page.uuid);
        const afterObjects = await __getAll(() => eda.sch_PrimitiveRectangle.getAll(), 3);
        const afterIds = new Set((Array.isArray(afterObjects) ? afterObjects : [])
          .map((item) => __text(__state(item).PrimitiveId))
          .filter(Boolean));
        newIds = Array.from(afterIds).filter((id) => !beforeIds.has(id));
        if (newIds.length === 1) break;
      }
      if (newIds.length !== 1) {
        throw new Error('新增矩形图元 ID 增量校验失败: 期望恰好新增 1 个，实际 ' + newIds.length);
      }
      if (newIds[0] !== newId) {
        throw new Error('新增矩形图元 ID 与返回 primitiveId 不一致: ' + newIds[0] + ' != ' + newId);
      }
      result.idDeltaVerified = true;
      const rawGet = await eda.sch_PrimitiveRectangle.get(newId);
      if (!rawGet) throw new Error('SCH_PrimitiveRectangle.get 返回空值: ' + newId);
      const getState = __state(rawGet);
      result.getReadback = getState;
      result.after = getState;
      result.returnValue = { primitiveId: newId, addResult, object: getState };
      const getMismatch = [];
      if (__text(getState.PrimitiveId) !== newId) getMismatch.push('PrimitiveId');
      if (!__near(getState.TopLeftX, p.x, 0.01)) getMismatch.push('TopLeftX');
      if (!__near(getState.TopLeftY, p.y, 0.01)) getMismatch.push('TopLeftY');
      if (!__near(getState.Width, p.width, 0.01)) getMismatch.push('Width');
      if (!__near(getState.Height, p.height, 0.01)) getMismatch.push('Height');
      if (!__near(getState.Rotation, p.rotation, 0.01)) getMismatch.push('Rotation');
      result.getReadbackValid = getMismatch.length === 0;
      result.readbackValid = result.getReadbackValid;
      if (!result.getReadbackValid) {
        throw new Error('新增原理图矩形独立回读不匹配: ' + getMismatch.join(', '));
      }
    } else if (action.type === 'sch.move_component') {
      // 2026-12-30：原理图器件移动改为连线保持式（器件+附着导线端点+锚定属性联动）。
      const page = __findSchematicPage(p);
      if (!page) throw new Error('实时工程中不存在目标原理图页面');
      await __openDocument(page.uuid);
      const moved = await __safeSchMoveComponent(p.primitiveId, p.x, p.y, p.rotation);
      result.mutated = true;
      result.modifiedScopes = ['schematic'];
      result.returnValue = {
        primitiveId: p.primitiveId,
        offset: { dx: moved.dx, dy: moved.dy },
        movedWires: moved.movedWires,
        movedAttrs: moved.movedAttrs
      };
      result.after = moved.after;
      const mismatch = [];
      if (!moved.after) {
        mismatch.push('primitive-missing-after-move');
      } else {
        if (!__near(moved.after.X, p.x, 0.01)) mismatch.push('X');
        if (!__near(moved.after.Y, p.y, 0.01)) mismatch.push('Y');
      }
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) {
        await __rollbackSafeSchMove(moved.rollback);
        throw new Error('原理图器件移位置回读不匹配（已回滚连线/属性/器件）: ' + mismatch.join(', '));
      }
    } else if (action.type === 'sch.modify_string') {
      // 2026-12-30 实测定稿：sch_PrimitiveText.modify 在无头会话“同会话可读、save 返回 true 但
      // P1.esch2 不落盘”；可靠持久化通道是 sch_SourcePrimitiveText.remove + add（源数据直写，
      // 与已验证的 sch.add_text/矩形 Source add 同通道）。戳迁移语义=删旧戳+增新戳，primitiveId 会变化。
      const page = __findSchematicPage(p);
      if (!page) throw new Error('实时工程中不存在目标原理图页面');
      await __openDocument(page.uuid);
      const identity = __identity(p);
      const rotation = __finite(p.rotation) === null ? 0 : p.rotation;
      let newPrimitiveId = null;
      let channel = 'source-remove-add';
      try {
        const rmRaw = await eda.sch_SourcePrimitiveText.remove(Object.assign({}, identity, { primitiveId: p.primitiveId }));
        __sourceError(rmRaw, 'SCH_SourcePrimitiveText.remove');
        await __sleep(1200);
        const addRaw = await eda.sch_SourcePrimitiveText.add(Object.assign({}, identity, {
          text: p.content,
          x: p.x,
          y: p.y,
          rotation
        }));
        const added = __sourceError(addRaw, 'SCH_SourcePrimitiveText.add');
        newPrimitiveId = __text(added && (added.primitiveId || added.PrimitiveId || added));
        if (!newPrimitiveId) throw new Error('SCH_SourcePrimitiveText.add 未返回 primitiveId');
        await __sleep(1500);
      } catch (sourceError) {
        // 回退：Source 通道不可用时尝试 Primitive modify；该路径可能仅同会话生效，最终由强制新会话回读判定。
        channel = 'primitive-modify-fallback';
        const modifyResult = await eda.sch_PrimitiveText.modify(p.primitiveId, {
          x: p.x,
          y: p.y,
          content: p.content,
          rotation
        });
        if (!modifyResult) {
          throw new Error('戳文本 Source 与 Primitive 通道均失败: ' + __errorText(sourceError));
        }
        newPrimitiveId = p.primitiveId;
        await __sleep(400);
      }
      result.mutated = true;
      result.modifiedScopes = ['schematic'];
      result.returnValue = { oldPrimitiveId: p.primitiveId, primitiveId: newPrimitiveId, newPrimitiveId, channel };
      const texts = await __getAll(() => eda.sch_PrimitiveText.getAll(), 3);
      const after = (Array.isArray(texts) ? texts : []).map((item) => __state(item))
        .find((item) => __text(item.PrimitiveId) === __text(newPrimitiveId));
      result.after = after;
      const mismatch = [];
      if (!after) {
        mismatch.push('text-missing-after-replace');
      } else {
        if (!__near(after.X, p.x, 0.01)) mismatch.push('X');
        if (!__near(after.Y, p.y, 0.01)) mismatch.push('Y');
        if (__text(after.Content) !== __text(p.content)) mismatch.push('Content');
      }
      result.readbackValid = mismatch.length === 0;
      if (!result.readbackValid) throw new Error('原理图戳文本替换后回读不匹配: ' + mismatch.join(', '));
    } else if (action.type === 'sch.apply_layout') {
      // 2026-12-30：原理图连线保持式批量布局；任一器件失败则整批回滚。
      const page = __findSchematicPage(p);
      if (!page) throw new Error('实时工程中不存在目标原理图页面');
      await __openDocument(page.uuid);
      const moves = Array.isArray(p.moves) ? p.moves : [];
      const descriptors = [];
      const done = [];
      try {
        for (const move of moves) {
          const moved = await __safeSchMoveComponent(move.primitiveId, move.x, move.y, move.rotation);
          descriptors.push(moved.rollback);
          done.push({ primitiveId: move.primitiveId, dx: moved.dx, dy: moved.dy, movedWires: moved.movedWires });
        }
      } catch (batchError) {
        for (const descriptor of descriptors.reverse()) {
          await __rollbackSafeSchMove(descriptor);
        }
        throw new Error('sch.apply_layout 批量移动失败，已整批回滚: ' + __errorText(batchError));
      }
      result.mutated = true;
      result.modifiedScopes = ['schematic'];
      result.returnValue = { moveCount: done.length, moves: done };
      result.after = { moveCount: done.length };
      result.readbackValid = done.length === moves.length;
    } else if (action.type === 'pcb.auto_relayout') {
      // 2026-12-30：PCB 全局自动重布局（原生 autoLayout + 整板重布线 + DRC=0 硬门禁 + 失败回滚）。
      await __openDocument(__pcbInfo.uuid);
      const compsBefore = await __getAll(() => eda.pcb_PrimitiveComponent.getAll(), 3);
      const baselinePositions = (Array.isArray(compsBefore) ? compsBefore : []).map((c) => {
        const st = __state(c);
        return { id: __text(st.PrimitiveId), x: __finite(st.X), y: __finite(st.Y), rotation: __finite(st.Rotation), layer: __finite(st.Layer) };
      }).filter((c) => c.id && c.x !== null && c.y !== null);
      let layoutResult = null;
      let routeResult = null;
      let pourRebuild = null;
      let drc = null;
      let rerouteQuality = null;
      let preRouteViaRestore = null;
      const copperBaseline = await __captureCopperBaseline();
      try {
        try {
          await eda.pcb_Document.clearRouting('all');
        } catch (clearError) {
          throw new Error('全局重布局前清线失败: ' + __errorText(clearError));
        }
        await __sleep(1500);
        layoutResult = await eda.pcb_Document.autoLayout();
        await __sleep(2000);
        if (p.reroute !== false) {
          // 2027-01-01 方案一：autoLayout 后、autoRouting 前先恢复基线 GND 缝合/散热过孔，让布线器把它们作为通孔障碍避让。
          preRouteViaRestore = await __restoreGndStitchingVias(copperBaseline.vias);
          await __sleep(400);
          routeResult = await eda.pcb_Document.autoRouting({ cornerStyle: 0, optimization: 1 });
          await __sleep(4000);
        }
        // 2027-01-01：重布后复核基线 GND 缝合/散热过孔齐全，并约束输出不新增锐角拐角。
        rerouteQuality = await __enforceRerouteQualityGate(copperBaseline, p.acuteAllowance);
        if (!rerouteQuality.guard.ok) {
          throw new Error('全局重布局重布线输出锐角拐角 ' + rerouteQuality.guard.acuteCount + ' 个（基线 ' + rerouteQuality.guard.baselineAcuteCount + ' 个' + (rerouteQuality.guard.acuteAllowance > 0 ? '，已授权允许新增 ' + rerouteQuality.guard.acuteAllowance + ' 个' : '') + '），拒绝落盘并恢复基线布局');
        }
        // 2027-01-01：重布局/重布线改变焊盘与走线几何，既有铺铜成品需重建后再做 DRC 门禁。
        pourRebuild = await __rebuildPcbPours();
        if (pourRebuild && pourRebuild.pourCount > 0 && !pourRebuild.ok) {
          throw new Error('全局重布局后重建铺铜失败: ' + pourRebuild.errors.join('；'));
        }
        drc = await eda.pcb_Drc.checkDetailed();
        const drcTotal = drc && __finite(drc.totalCount) !== null ? __finite(drc.totalCount) : 0;
        if (p.drcGate !== false && __drcGateFailed(drc, p.maxDrcViolations)) {
          throw new Error('全局重布局后 DRC 违规 ' + drcTotal + ' 个（state=' + __text(drc && drc.state) + '），执行回滚');
        }
      } catch (gateError) {
        // 回滚全部器件坐标；优先按基线精确恢复走线/过孔（含 GND 缝合过孔），不可用时再清线重布+补回 GND 过孔。
        for (const pos of baselinePositions) {
          try { await eda.pcb_PrimitiveComponent.modify(pos.id, { x: pos.x, y: pos.y, rotation: pos.rotation, layer: pos.layer }); } catch (rbError) { /* 尽力 */ }
        }
        await __sleep(1000);
        const copperRestore = await __restoreBaselineCopper(copperBaseline);
        let postRestorePourRebuild = null;
        if (!copperRestore.ok) {
          try { await eda.pcb_Document.clearRouting('all'); } catch (e2) { /* ignore */ }
          await __sleep(800);
          try { await __restoreGndStitchingVias(copperBaseline.vias); } catch (e4a) { /* 尽力 */ }
          await __sleep(400);
          try { await eda.pcb_Document.autoRouting({ cornerStyle: 0, optimization: 1 }); } catch (e3) { /* ignore */ }
          await __sleep(2000);
          try { await __restoreGndStitchingVias(copperBaseline.vias); } catch (e4) { /* 尽力 */ }
        }
        postRestorePourRebuild = await __rebuildPcbPours();
        result.mutated = true;
        result.modifiedScopes = ['pcb'];
        result.rolledBack = true;
        result.returnValue = { layout: layoutResult, route: routeResult, rerouteScope: p.reroute === false ? 'none' : 'full', affectedNets: null, localReroute: null, preRouteViaRestore: preRouteViaRestore ? __clean(preRouteViaRestore, 0) : null, copperRestore: __clean(copperRestore, 0), gndViaRestore: rerouteQuality ? __clean(rerouteQuality.gndViaRestore, 0) : null, acuteGuard: rerouteQuality ? __clean(rerouteQuality.guard, 0) : null, pourRebuild: pourRebuild ? __clean(pourRebuild, 0) : null, postRestorePourRebuild: __clean(postRestorePourRebuild, 0), drc: drc && { state: drc.state, totalCount: drc.totalCount }, baselineCount: baselinePositions.length };
        throw gateError;
      }
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      result.returnValue = {
        engine: 'native',
        layout: layoutResult ? { success: layoutResult.success, totalComponentsCount: layoutResult.totalComponentsCount, successComponentsCount: layoutResult.successComponentsCount, failedComponents: layoutResult.failedComponents, duration: layoutResult.duration } : null,
        route: routeResult ? { success: routeResult.success, totalNetsCount: routeResult.totalNetsCount, successNetsCount: routeResult.successNetsCount, failedNets: routeResult.failedNets, duration: routeResult.duration } : null,
        rerouteScope: p.reroute === false ? 'none' : 'full',
        affectedNets: null,
        localReroute: null,
        preRouteViaRestore: preRouteViaRestore ? __clean(preRouteViaRestore, 0) : null,
        gndViaRestore: rerouteQuality ? __clean(rerouteQuality.gndViaRestore, 0) : null,
        acuteGuard: rerouteQuality ? __clean(rerouteQuality.guard, 0) : null,
        pourRebuild: pourRebuild ? __clean(pourRebuild, 0) : null,
        drc: drc ? { state: drc.state, totalCount: drc.totalCount } : null,
        componentCount: baselinePositions.length
      };
      result.after = result.returnValue;
      result.readbackValid = Boolean(layoutResult && layoutResult.success !== false);
    } else if (action.type === 'pcb.apply_layout_plan') {
      // 2026-12-30：大模型布局计划批量落位 + 整板重布线 + DRC=0 硬门禁；优先命令组原子回滚，否则手动回滚坐标。
      await __openDocument(__pcbInfo.uuid);
      const moves = Array.isArray(p.moves) ? p.moves : [];
      const compsNow = await __getAll(() => eda.pcb_PrimitiveComponent.getAll(), 3);
      const byId = new Map((Array.isArray(compsNow) ? compsNow : []).map((c) => [__text(__state(c).PrimitiveId), __state(c)]));
      const byDesignator = new Map((Array.isArray(compsNow) ? compsNow : []).map((c) => [__text(__state(c).Designator), __state(c)]));
      const resolved = [];
      const baselinePositions = [];
      for (const move of moves) {
        const current = (move.primitiveId && byId.get(__text(move.primitiveId)))
          || (move.designator && byDesignator.get(__text(move.designator)));
        if (!current) throw new Error('布局计划器件在实时 PCB 不存在: ' + __text(move.primitiveId || move.designator));
        const id = __text(current.PrimitiveId);
        baselinePositions.push({ id, x: __finite(current.X), y: __finite(current.Y), rotation: __finite(current.Rotation), layer: __finite(current.Layer) });
        const target = { x: move.x, y: move.y };
        if (move.rotation !== undefined && move.rotation !== null) target.rotation = move.rotation;
        if (move.layer !== undefined) target.layer = move.layer;
        resolved.push({ id, target });
      }
      // 2027-01-02：记录被旋转器件的基线位号属性，旋转后/回滚后恢复原位与朝向（避免 EDA 自动旋转位号导致倒置）。
      const designatorBaseline = new Map();
      const baselineDesignators = Array.isArray(__baseline && __baseline.pcb && __baseline.pcb.designators)
        ? __baseline.pcb.designators
        : (Array.isArray(__baseline && __baseline.pcb && __baseline.pcb.attributes)
          ? __baseline.pcb.attributes.filter((a) => __text(a && a.Key) === 'Designator')
          : []);
      resolved.forEach((item, idx) => {
        if (item.target.rotation === undefined || item.target.rotation === null) return;
        const before = baselinePositions[idx] || {};
        const delta = (((__finite(item.target.rotation) || 0) - (__finite(before.rotation) || 0)) % 360 + 360) % 360;
        if (delta < 0.01) return;
        const baseAttr = baselineDesignators.find((a) => (
          __text(a && a.ParentPrimitiveId) === item.id && __text(a && a.Key) === 'Designator'
        ));
        if (!baseAttr) return;
        designatorBaseline.set(item.id, {
          attrId: __text(baseAttr.PrimitiveId),
          designator: __text(baseAttr.Value),
          x: __finite(baseAttr.X),
          y: __finite(baseAttr.Y),
          rotation: __finite(baseAttr.Rotation) === null ? 0 : __finite(baseAttr.Rotation),
          mirror: baseAttr.Mirror === true
        });
      });
      let designatorNormalize = null;
      let groupId = null;
      let groupCommitted = false;
      let groupCommitAttempted = false;
      let groupCommitResult = null;
      let groupError = null;
      try {
        if (typeof eda.pcb_Document.beginCommandGroup === 'function') {
          const group = await eda.pcb_Document.beginCommandGroup('jlc-pcb-layout-plan');
          groupId = group && group.groupId ? group.groupId : null;
        }
      } catch (groupErrorCaught) {
        groupId = null;
        groupError = __errorText(groupErrorCaught);
      }
      let routeResult = null;
      let pourRebuild = null;
      let drc = null;
      let rerouteQuality = null;
      let preRouteViaRestore = null;
      let localPlan = { eligible: false, reason: 'reroute-disabled', nets: [] };
      let localCleared = false;
      let localReroute = null;
      let rerouteScope = p.reroute === false ? 'none' : 'full';
      const copperBaseline = await __captureCopperBaseline();
      try {
        // 2027-01-02：局部重布优先——计划移动器件的焊盘所属网络若未覆盖整板（<=60% 走线且无锁定），
        // 只清受影响网络、保留其余网络铜箔，降低整板重布副作用与耗时；否则仍整板清线。
        if (p.reroute !== false) {
          localPlan = await __collectMovedNetPlan(copperBaseline, resolved.map((item) => item.id));
          if (localPlan.eligible === true) {
            const deleted = await __deleteAffectedCopper(localPlan.nets);
            if (deleted.errors.length) {
              localPlan.eligible = false;
              localPlan.reason = 'delete-error';
            } else {
              localCleared = true;
              localPlan.deletedLines = deleted.deletedLines;
              localPlan.deletedVias = deleted.deletedVias;
            }
          }
        }
        if (!localCleared) {
          try {
            await eda.pcb_Document.clearRouting('all');
          } catch (clearError) {
            throw new Error('布局计划整板清线失败: ' + __errorText(clearError));
          }
        }
        await __sleep(1200);
        for (const item of resolved) {
          await eda.pcb_PrimitiveComponent.modify(item.id, item.target);
          await __sleep(80);
        }
        await __sleep(1000);
        if (designatorBaseline.size) {
          designatorNormalize = await __restoreRotatedDesignators(designatorBaseline);
          __assertDesignatorRestoreClean(designatorNormalize);
        }
        if (p.reroute !== false) {
          // 2027-01-01 方案一：clearRouting('all') 会删除 GND 缝合/散热过孔，若等重布后再补回，
          // 自动布线器不知道这些通孔障碍，可能把走线布到过孔/钻孔位置造成 Track->Via/Hole DRC。
          // 因此在 autoRouting 之前先恢复基线 GND 过孔，让布线器主动避让；后置门禁仍做幂等复核。
          preRouteViaRestore = await __restoreGndStitchingVias(copperBaseline.vias);
          await __sleep(400);
          // 2027-01-02：局部重布优先（仅受影响网络），不干净时自动回退整板清线重布；随后复核 GND 过孔与锐角门禁。
          const rerouteRun = await __runMovedReroute(copperBaseline, localCleared ? localPlan : { eligible: false }, p.acuteAllowance, 4000);
          if (rerouteRun.routeError) throw new Error('布局计划自动布线失败: ' + rerouteRun.routeError);
          routeResult = rerouteRun.route;
          rerouteQuality = rerouteRun.rerouteQuality;
          localReroute = rerouteRun.localReroute;
          rerouteScope = rerouteRun.scope;
          if (!rerouteQuality.guard.ok) {
            throw new Error('布局计划重布线输出锐角拐角 ' + rerouteQuality.guard.acuteCount + ' 个（基线 ' + rerouteQuality.guard.baselineAcuteCount + ' 个' + (rerouteQuality.guard.acuteAllowance > 0 ? '，已授权允许新增 ' + rerouteQuality.guard.acuteAllowance + ' 个' : '') + '），拒绝落盘并恢复基线布线');
          }
        }
        // 2027-01-01：布局位移+重布线改变焊盘与走线几何，先重建既有铺铜成品再做门禁。
        pourRebuild = await __rebuildPcbPours();
        if (pourRebuild && pourRebuild.pourCount > 0 && !pourRebuild.ok) {
          throw new Error('布局计划执行后重建铺铜失败: ' + pourRebuild.errors.join('；'));
        }
        // 2027-01-01：与走线精简同口径——未提交命令组内 DRC 会按旧填充区判定，且未提交组会丢弃后续保存；
        // 因此先提交命令组再做最终 DRC 门禁，提交失败视为门禁失败进入回滚。
        if (groupId) {
          groupCommitAttempted = true;
          try {
            groupCommitResult = await eda.pcb_Document.commitCommandGroup(groupId);
            groupCommitted = groupCommitResult !== false;
          } catch (commitErrorCaught) {
            groupCommitted = false;
            groupError = __errorText(commitErrorCaught);
          }
          if (!groupCommitted) {
            throw new Error('布局计划命令组提交失败，无法保证改动持久化: ' + (groupError || 'unknown'));
          }
          await __sleep(400);
        }
        drc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
        const localDrcFailed = p.drcGate !== false && rerouteScope === 'local'
          && __drcGateFailed(drc, p.maxDrcViolations);
        if (localDrcFailed) {
          // 2027-01-02：局部重布后 DRC 不干净 → 自动回退整板清线重布再验一次。
          rerouteScope = 'local-fallback-full';
          if (localReroute) { localReroute.ok = false; localReroute.fallbackReason = 'drc-not-clean'; localReroute.stageDrc = { state: __text(drc.state), totalCount: __finite(drc.totalCount), violations: __drcViolationBrief(drc) }; }
          const fallback = await __fallbackFullReroute(copperBaseline, p.acuteAllowance, 4000);
          if (fallback.failed) {
            if (localReroute) localReroute.fallbackClearError = fallback.clearError;
            throw new Error('布局计划局部重布后 DRC 不净且回退整板清线失败: ' + fallback.clearError);
          }
          if (fallback.routeError) throw new Error('布局计划回退整板自动布线失败: ' + fallback.routeError);
          routeResult = fallback.route;
          rerouteQuality = fallback.rerouteQuality;
          if (!rerouteQuality.guard.ok) {
            throw new Error('布局计划重布线输出锐角拐角 ' + rerouteQuality.guard.acuteCount + ' 个（基线 ' + rerouteQuality.guard.baselineAcuteCount + ' 个' + (rerouteQuality.guard.acuteAllowance > 0 ? '，已授权允许新增 ' + rerouteQuality.guard.acuteAllowance + ' 个' : '') + '），拒绝落盘并恢复基线布线');
          }
          pourRebuild = await __rebuildPcbPours();
          if (pourRebuild && pourRebuild.pourCount > 0 && !pourRebuild.ok) {
            throw new Error('布局计划执行后重建铺铜失败: ' + pourRebuild.errors.join('；'));
          }
          drc = await eda.pcb_Drc.checkDetailed({ includeGroups: true });
        }
        const drcTotal = drc && __finite(drc.totalCount) !== null ? __finite(drc.totalCount) : 0;
        if (p.drcGate !== false && __drcGateFailed(drc, p.maxDrcViolations)) {
          const gateBrief = __drcViolationBrief(drc);
          const detail = gateBrief.slice(0, 4)
            .map((v) => (v.rule || 'DRC') + ' ' + (v.a || '') + '->' + (v.b || '') + (v.min !== null && v.need !== null ? ' min=' + v.min + '/need=' + v.need : ''))
            .join('；');
          throw new Error('布局计划执行后 DRC 违规 ' + drcTotal + ' 个（' + detail + '），回滚布局');
        }
      } catch (gateError) {
        // 确定性恢复（不信任命令组对布线的回滚）：恢复基线坐标+按基线精确恢复走线/过孔（含 GND 缝合过孔）+重建铺铜+DRC 复检。
        const rb = await __pcbGateRollback(baselinePositions, groupCommitted ? null : groupId, copperBaseline);
        const rollbackDesignators = designatorBaseline.size
          ? await __restoreRotatedDesignators(designatorBaseline)
          : designatorNormalize;
        const post = rb.postRestoreDrc;
        // 2027-01-01：按基线精确恢复且逐网长度/过孔集合核对通过时，允许同会话 DRC 因连接性缓存未刷新产生的
        // 仅 No Connection 假阳性；最终仍由强制新会话回读的 afterSnapshot.pcb.drc 判定（见 readbackPcbRelayout）。
        const baselineRestored = Boolean(rb.copperRestore && rb.copperRestore.ok === true);
        const rollbackDesignatorClean = !rollbackDesignators
          || ((rollbackDesignators.failed || 0) === 0
            && !(Array.isArray(rollbackDesignators.errors) && rollbackDesignators.errors.length));
        const restoredClean = (baselineRestored || (Boolean(post) && __text(post.state) !== 'failed'
          && (__finite(post.totalCount) === null || __finite(post.totalCount) === 0)))
          && rollbackDesignatorClean;
        result.mutated = true;
        result.modifiedScopes = ['pcb'];
        result.rolledBack = true;
        result.returnValue = {
          moveCount: resolved.length,
          rolledBack: true,
          groupRolledBack: rb.groupRolledBack,
          rollbackCommandGroup: rb.rollbackCommandGroup || 'unavailable',
          groupCommit: groupId ? (groupCommitAttempted ? (groupCommitted ? 'committed' : 'failed') : 'not-attempted') : 'unavailable',
          groupError,
          route: routeResult ? { success: routeResult.success, successNetsCount: routeResult.successNetsCount, totalNetsCount: routeResult.totalNetsCount } : null,
          rerouteScope,
          affectedNets: localPlan.eligible === true ? localPlan.nets.slice() : null,
          localReroute: localReroute ? __clean(localReroute, 0) : null,
          gndViaRestore: rerouteQuality ? __clean(rerouteQuality.gndViaRestore, 0) : null,
          acuteGuard: rerouteQuality ? __clean(rerouteQuality.guard, 0) : null,
          copperRestore: rb.copperRestore ? __clean(rb.copperRestore, 0) : null,
          preRouteViaRestore: preRouteViaRestore ? __clean(preRouteViaRestore, 0) : null,
          pourRebuild: pourRebuild ? __clean(pourRebuild, 0) : null,
          designatorNormalize: rollbackDesignators ? __clean(rollbackDesignators, 0) : null,
          gateDrc: drc ? { state: __text(drc.state), totalCount: __finite(drc.totalCount), violations: __drcViolationBrief(drc) } : null,
          postRestorePourRebuild: rb.pourRebuild ? __clean(rb.pourRebuild, 0) : null,
          postRestoreDrc: post
        };
        result.after = { rolledBack: true, postRestoreDrc: post };
        if (restoredClean) {
          // 与 pcb.move_component 同口径的失败隔离：板上已恢复到 DRC=0 的基线布局与布线，
          // 动作按“已回滚”回读通过，不把整轮判为失败；报告保留 gateDrc 证据。
          const inSessionDrcFailed = Boolean(post) && (__text(post.state) === 'failed' || (__finite(post.totalCount) || 0) > 0);
          const drcNote = inSessionDrcFailed
            ? '同会话 DRC 报连接性缓存假阳性，最终以新会话回读 DRC 为准'
            : '回滚后复检 DRC=0';
          result.isolatedFailure = true;
          result.readbackValid = true;
          result.warnings = [__errorText(gateError) + '；已自动恢复基线坐标并按基线恢复走线/过孔（含 GND 缝合过孔），' + drcNote + '。'];
          result.elapsedMs = Date.now() - started;
          return result;
        }
        result.readbackValid = false;
        throw new Error(__errorText(gateError)
          + (rollbackDesignatorClean ? '' : '；位号朝向回滚失败: ' + JSON.stringify(rollbackDesignators))
          + '；回滚后复检仍有 DRC: ' + JSON.stringify(post)
          + '。请使用本轮开始时创建的工程备份恢复。');
      }
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      result.returnValue = {
        moveCount: resolved.length,
        route: routeResult ? { success: routeResult.success, successNetsCount: routeResult.successNetsCount, totalNetsCount: routeResult.totalNetsCount } : null,
        rerouteScope,
        affectedNets: localPlan.eligible === true ? localPlan.nets.slice() : null,
        localReroute: localReroute ? __clean(localReroute, 0) : null,
        preRouteViaRestore: preRouteViaRestore ? __clean(preRouteViaRestore, 0) : null,
        gndViaRestore: rerouteQuality ? __clean(rerouteQuality.gndViaRestore, 0) : null,
        acuteGuard: rerouteQuality ? __clean(rerouteQuality.guard, 0) : null,
        pourRebuild: pourRebuild ? __clean(pourRebuild, 0) : null,
        designatorNormalize: designatorNormalize ? __clean(designatorNormalize, 0) : null,
        drc: drc ? { state: drc.state, totalCount: drc.totalCount } : null,
        commandGroup: groupId ? (groupCommitted ? 'committed' : 'unavailable') : 'unavailable',
        commandGroupCommit: __clean(groupCommitResult, 0),
        commandGroupError: groupError
      };
      result.after = result.returnValue;
      result.readbackValid = true;
    } else if (action.type === 'pcb.modify_attribute') {
      await __openDocument(__pcbInfo.uuid);
      const before = await __readPcbState('attribute', p.primitiveId);
      const props = {};
      for (const key of Object.keys(__attributeFieldMap)) {
        if (Object.prototype.hasOwnProperty.call(p, key)) props[key] = p[key];
      }
      if (!Object.keys(props).length) throw new Error('修改 PCB 属性缺少可提交字段');
      const modifyResult = await eda.pcb_PrimitiveAttribute.modify(p.primitiveId, props);
      if (modifyResult === undefined || modifyResult === null) {
        throw new Error('PCB_PrimitiveAttribute.modify 返回 ' + (modifyResult === null ? 'null' : 'undefined'));
      }
      if (typeof modifyResult === 'object' && !Array.isArray(modifyResult)
        && Object.keys(modifyResult).length === 0) {
        throw new Error('PCB_PrimitiveAttribute.modify 返回空对象');
      }
      result.returnValue = { primitiveId: p.primitiveId, object: __clean(modifyResult, 0) };
      result.mutated = true;
      result.modifiedScopes = ['pcb'];
      await __sleep(250);
      await __openDocument(__pcbInfo.uuid);
      const got = await eda.pcb_PrimitiveAttribute.get(p.primitiveId);
      if (!got) throw new Error('PCB_PrimitiveAttribute.get 返回空值: ' + p.primitiveId);
      const after = __state(got);
      result.getReadback = after;
      result.after = after;
      const identityBefore = {
        PrimitiveId: before && before.PrimitiveId !== undefined ? before.PrimitiveId : null,
        ParentPrimitiveId: before && before.ParentPrimitiveId !== undefined ? before.ParentPrimitiveId : null
      };
      const identityAfter = {
        PrimitiveId: after && after.PrimitiveId !== undefined ? after.PrimitiveId : null,
        ParentPrimitiveId: after && after.ParentPrimitiveId !== undefined ? after.ParentPrimitiveId : null
      };
      result.identityBefore = identityBefore;
      result.identityAfter = identityAfter;
      const samePrimitiveId = __text(identityAfter.PrimitiveId) !== ''
        && __text(identityAfter.PrimitiveId) === __text(identityBefore.PrimitiveId);
      const sameParentId = __text(identityAfter.ParentPrimitiveId) === __text(identityBefore.ParentPrimitiveId);
      result.identityVerified = samePrimitiveId && sameParentId;
      const mismatch = [];
      for (const [key, expectedValue] of Object.entries(props)) {
        const stateKey = __attributeFieldMap[key];
        if (!__sameValue(expectedValue, after ? after[stateKey] : undefined)) {
          mismatch.push({
            key: stateKey,
            expected: expectedValue,
            actual: after ? after[stateKey] : undefined
          });
        }
      }
      if (!result.identityVerified) {
        mismatch.push({ key: 'identity', expected: identityBefore, actual: identityAfter });
      }
      result.getReadbackValid = mismatch.length === 0;
      result.readbackValid = result.getReadbackValid;
      if (!result.readbackValid) {
        throw new Error('修改 PCB 属性回读不匹配: ' + JSON.stringify(mismatch));
      }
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
      // 自主化（2026-12-29）：move_component 失败隔离。
      // move_component 分支内置 try/catch + 自动回滚（恢复 baseline + clearRouting + autoRouting），
      // 失败时板上几何已恢复干净，不影响后续动作的静态基线。
      // 因此 move_component 失败不置 actionFailure，继续执行后续动作；
      // 其他动作类型失败仍置 actionFailure 阻断后续（板上状态可能不一致）。
      const isMoveComponent = action.type === 'pcb.move_component' || (executed.degradedFrom === 'pcb.modify_silk');
      if (!isMoveComponent) {
        actionFailure = '动作 ' + action.id + ' 执行或回读失败: ' + (executed.error || '回读不一致');
      } else {
        // move_component 失败仅记录，不阻断后续；result 已含 error 字段。
        executed.isolatedFailure = true;
      }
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
    if (action.type !== 'sch.add_text'
      && action.type !== 'sch.update_component_attribute'
      && action.type !== 'sch.add_rectangle'
      && action.type !== 'sch.remove_rectangle') continue;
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
    showTitleBlock: page.showTitleBlock === true,
    titleBlockGeometry: page.titleBlockGeometry || null,
    titleBlockAvoidanceStatus: page.titleBlockAvoidanceStatus || null,
    parts: (page.parts || []).map((component) => ({
      PrimitiveId: component.PrimitiveId || null,
      Designator: component.Designator || null,
      OtherProperty: component.OtherProperty || {}
    })),
    pins: Object.fromEntries(Object.entries(page.pins || {}).map(([id, rows]) => [
      id,
      (Array.isArray(rows) ? rows : []).map((pin) => ({
        PrimitiveId: pin && pin.PrimitiveId || null
      }))
    ])),
    wires: (page.wires || []).map((wire) => ({
      PrimitiveId: wire && wire.PrimitiveId || null
    })),
    attributes: (page.attributes || [])
      .filter((item) => Boolean(item && (item.ValueVisible === true || item.KeyVisible === true)))
      .map((item) => ({
        PrimitiveId: item.PrimitiveId || null,
        ParentPrimitiveId: item.ParentPrimitiveId || null,
        Key: item.Key || null,
        Value: item.Value,
        KeyVisible: item.KeyVisible,
        ValueVisible: item.ValueVisible,
        X: item.X,
        Y: item.Y,
        Rotation: item.Rotation,
        FontFamily: item.FontFamily,
        FontSize: item.FontSize,
        LineWidth: item.LineWidth,
        AlignMode: item.AlignMode,
        Reverse: item.Reverse,
        Expansion: item.Expansion,
        Mirror: item.Mirror,
        BBox: item.BBox || null,
        BBoxSource: item.BBoxSource || null
      })),
    texts: (page.texts || []).map((item) => ({
      PrimitiveId: item.PrimitiveId || null,
      Content: item.Content,
      X: item.X,
      Y: item.Y,
      Rotation: item.Rotation,
      BBox: item.BBox || null,
      BBoxSource: item.BBoxSource || null
    })),
    rectangles: (page.rectangles || []).map((item) => Object.assign({}, item, {
      PrimitiveId: item && item.PrimitiveId || null,
      BBox: item && item.BBox || null,
      BBoxSource: item && item.BBoxSource || null
    })),
    polygons: (page.polygons || []).map((item) => ({
      PrimitiveId: item && item.PrimitiveId || null,
      Line: item && item.Line !== undefined ? item.Line : (item && item.line),
      line: item && item.line !== undefined ? item.line : (item && item.Line),
      LineWidth: item && item.LineWidth,
      Points: item && item.Points,
      points: item && Array.isArray(item.points) ? item.points : null,
      segments: item && Array.isArray(item.segments) ? item.segments : null,
      path: item && item.path,
      strokeWidth: item && item.strokeWidth,
      closed: item && item.closed,
      complete: item && item.complete,
      parseStatus: item && item.parseStatus ? item.parseStatus : null,
      unresolvedOperations: item && item.unresolvedOperations || [],
      BBox: item && item.BBox || null,
      centerlineBBox: item && item.centerlineBBox || null,
      BBoxSource: item && item.BBoxSource || null,
      source: item && item.source || null,
      readStatus: item && item.readStatus || null
    }))
  }));

  const pcb = snapshot.pcb || {};
  const attributes = (Array.isArray(pcb.attributes) && pcb.attributes.length
    ? pcb.attributes
    : (pcb.designators || [])).map((item) => ({
    PrimitiveId: item.PrimitiveId || null,
    ParentPrimitiveId: item.ParentPrimitiveId || null,
    Layer: item.Layer,
    X: item.X,
    Y: item.Y,
    Key: item.Key,
    Value: item.Value,
    KeyVisible: item.KeyVisible,
    ValueVisible: item.ValueVisible,
    FontFamily: item.FontFamily,
    FontSize: item.FontSize,
    LineWidth: item.LineWidth,
    AlignMode: item.AlignMode,
    Rotation: item.Rotation,
    Reverse: item.Reverse,
    Expansion: item.Expansion,
    Mirror: item.Mirror,
    PrimitiveLock: item.PrimitiveLock,
    BBox: item.BBox || null,
    BBoxSource: item.BBoxSource || null
  }));
  const geometryItems = (items) => (items || []).map((item) => {
    const out = {
      PrimitiveId: item && item.PrimitiveId || null,
      Layer: item && item.Layer,
      BBox: item && item.BBox || null,
      BBoxSource: item && item.BBoxSource || null
    };
    if (!item || typeof item !== 'object') return out;
    for (const key of [
      'Polygon', 'polygon', 'Points', 'points', 'Polyline', 'polyline',
      'Outline', 'outline', 'StartX', 'StartY', 'EndX', 'EndY', 'ArcAngle',
      'LineWidth', 'Width', 'Net'
    ]) {
      if (item[key] !== undefined) out[key] = item[key];
    }
    return out;
  });
  const components = (pcb.components || []).map((component) => {
    const out = {
      PrimitiveId: component && component.PrimitiveId || null,
      Designator: component && component.Designator || null,
      Layer: component && component.Layer,
      X: component && component.X,
      Y: component && component.Y,
      Rotation: component && component.Rotation
    };
    const padRefs = component && (Array.isArray(component.Pads)
      ? component.Pads
      : (Array.isArray(component.pads) ? component.pads : []));
    out.Pads = padRefs.map((pad) => {
      if (pad && typeof pad === 'object') {
        const id = pad.PrimitiveId !== undefined ? pad.PrimitiveId
          : pad.primitiveId !== undefined ? pad.primitiveId
            : (pad.id !== undefined ? pad.id : pad.ID);
        return id === undefined ? {} : { PrimitiveId: id };
      }
      return pad;
    });
    return out;
  });
  const pads = (pcb.pads || []).map((pad) => ({
    PrimitiveId: pad && pad.PrimitiveId || null,
    Layer: pad && pad.Layer,
    X: pad && pad.X,
    Y: pad && pad.Y,
    Pad: pad && pad.Pad,
    Rotation: pad && pad.Rotation,
    Hole: pad && pad.Hole,
    HoleOffsetX: pad && pad.HoleOffsetX,
    HoleOffsetY: pad && pad.HoleOffsetY,
    PadNumber: pad && pad.PadNumber,
    Net: pad && pad.Net,
    BBox: pad && pad.BBox || null,
    BBoxSource: pad && pad.BBoxSource || null
  }));
  const topComponentIds = new Set((pcb.components || [])
    .filter((component) => component && component.Layer === 1)
    .map((component) => common.text(component.PrimitiveId))
    .filter(Boolean));
  const builtinSilk = (pcb.builtinSilk || [])
    .filter((item) => Boolean(
      item
      && (item.layer === 3 || item.layer === 4)
      && item.transformVerified === true
      && (item.componentLayer === 1 || topComponentIds.has(common.text(item.componentId)))
    ))
    .map((item) => {
      const rawSegments = Array.isArray(item.segments) ? item.segments : [];
      const segments = rawSegments.map((segment) => ({
        startX: segment.startX !== undefined ? segment.startX : segment.x1,
        startY: segment.startY !== undefined ? segment.startY : segment.y1,
        endX: segment.endX !== undefined ? segment.endX : segment.x2,
        endY: segment.endY !== undefined ? segment.endY : segment.y2
      }));
      const record = {
        componentId: item.componentId || null,
        sourceType: item.sourceType || 'footprint-builtin',
        componentLayer: item.componentLayer,
        layer: item.layer,
        sourceRecordId: item.sourceRecordId || null,
        primitiveId: item.primitiveId || null,
        strokeWidth: item.strokeWidth !== undefined ? item.strokeWidth : (item.width || 0),
        closed: item.closed === true,
        complete: item.complete === true,
        transformVerified: item.transformVerified === true,
        BBox: item.BBox || null,
        segments
      };
      if (!segments.length && Array.isArray(item.points)) record.points = item.points;
      return record;
    });

  return {
    projectId: snapshot.meta && snapshot.meta.project && snapshot.meta.project.projectId || null,
    schematic: { pages },
    pcb: {
      info: Array.isArray(pcb.pcbs) && pcb.pcbs.length ? pcb.pcbs[0] : null,
      boardBounds: pcb.boardBounds || null,
      attributes,
      designators: attributes.filter((item) => item.Key === 'Designator'),
      strings: pcb.strings || [],
      components,
      pads,
      lines: pcb.lines || [],
      vias: pcb.vias || [],
      builtinSilk,
      silkCoverage: pcb.silkCoverage || null,
      builtinSilkSummary: pcb.builtinSilkSummary || null,
      polylines: geometryItems(pcb.polylines),
      arcs: geometryItems(pcb.arcs),
      fills: geometryItems(pcb.fills),
      regions: geometryItems(pcb.regions)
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
    // 超时预算：默认 360s 覆盖框/文本等轻动作；每个 pcb.move_component 含 clearRouting+autoRouting+DRC 重事务，
    // 按 240s/个追加；pcb.auto_relayout / pcb.apply_layout_plan 含一次完整 autoLayout(≈60s)+autoRouting(≈370s)+DRC，
    // 按 900s/个追加；硬上限 1800s（30 分钟）。可用 o.timeout 显式覆盖。
    const heavyMoveCount = Array.isArray(plan.actions)
      ? plan.actions.filter((a) => a && a.type === 'pcb.move_component').length
      : 0;
    const relayoutCount = Array.isArray(plan.actions)
      ? plan.actions.filter((a) => a && (a.type === 'pcb.auto_relayout' || a.type === 'pcb.apply_layout_plan')).length
      : 0;
    // 每个铺铜动作含 create+rebuildCopperRegion+DRC 门禁，失败时还有删除+DRC 复检，按 300s/个追加。
    const copperPourCount = Array.isArray(plan.actions)
      ? plan.actions.filter((a) => a && a.type === 'pcb.add_copper_pour').length
      : 0;
    // 每个走线精简化动作含删旧段+建新段+DRC 门禁，按 120s/个追加。
    const routingBeautifyCount = Array.isArray(plan.actions)
      ? plan.actions.filter((a) => a && a.type === 'pcb.beautify_routing').length
      : 0;
    // 每个板框适配动作含删旧铺铜/板框+建新板框+重建铺铜+DRC 门禁（失败还有回滚重建），按 600s/个追加；
    // 每个散热过孔动作含建过孔+DRC 门禁（失败回滚删除+复检），按 180s/个追加。
    const boardOutlineCount = Array.isArray(plan.actions)
      ? plan.actions.filter((a) => a && a.type === 'pcb.modify_board_outline').length
      : 0;
    const thermalViaCount = Array.isArray(plan.actions)
      ? plan.actions.filter((a) => a && a.type === 'pcb.add_thermal_vias').length
      : 0;
    const adaptiveTimeout = Math.min(
      1800000,
      360000 + heavyMoveCount * 240000 + relayoutCount * 900000 + copperPourCount * 300000
      + routingBeautifyCount * 120000 + boardOutlineCount * 600000 + thermalViaCount * 180000
    );
    jlc.withProjectSession(o.cliInfo, o.projectInfo, (context) => {
      sessionContext = context;
      raw = jlc.invoke(o.cliInfo, context.sessionId, LIVE_APPLIER, {
        args: {
          projectPath: o.projectInfo.projectIndex,
          plan,
          baseline: compactBaseline(baselineSnapshot, plan)
        },
        timeout: o.timeout || adaptiveTimeout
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
      : path.join(jlc.runDir(projectInfo.name, 'apply'), 'apply-result.json');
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
