#!/usr/bin/env node
'use strict';

const path = require('path');
const jlc = require('./jlc');
const common = require('./common');
const pcbStructure = require('./pcb-structure');
const titleBlockGeometry = require('./title-block-geometry');

const SNAPSHOT_SCHEMA = 'jlc-eda-live/snapshot/1';

async function collectRatlinePages(getPage) {
  const items = [];
  let total = null;
  let cursor = '';
  let completed = false;
  let pageCount = 0;

  for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
    const query = { limit: 500 };
    if (cursor) query.cursor = cursor;

    const page = await getPage(query);
    pageCount += 1;
    if (!page || typeof page !== 'object') {
      throw new Error('getRatlines 返回结构未知');
    }

    const pageItems = Array.isArray(page.items) ? page.items : [];
    items.push(...pageItems);
    if (typeof page.total === 'number') total = page.total;

    if (page.hasMore !== true) {
      completed = true;
      break;
    }
    if (!pageItems.length) {
      throw new Error('getRatlines 报告 hasMore=true 但本页无数据，无法继续分页');
    }

    const nextCursor = typeof page.nextCursor === 'string' ? page.nextCursor : '';
    if (!nextCursor) break;
    if (nextCursor === cursor) {
      throw new Error('getRatlines 返回重复游标，无法继续分页');
    }
    cursor = nextCursor;
  }

  return {
    items,
    total,
    hasMore: !completed,
    completed,
    pageCount
  };
}

const LIVE_COLLECTOR = `
${collectRatlinePages.toString()}
const __projectPath = __CLI__.args.projectPath;
const __sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const __sections = [];
const __started = Date.now();

function __errorText(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  return String(error.message || error);
}

async function __take(scope, name, fn) {
  const started = Date.now();
  try {
    const value = await fn();
    const result = { ok: true, elapsedMs: Date.now() - started, value };
    __sections.push({ scope, name, ok: true, elapsedMs: result.elapsedMs });
    return result;
  } catch (error) {
    const result = {
      ok: false,
      elapsedMs: Date.now() - started,
      error: __errorText(error)
    };
    __sections.push({ scope, name, ok: false, elapsedMs: result.elapsedMs, error: result.error });
    return result;
  }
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
  if (value && typeof value === 'object' && Array.isArray(value.polygon)) {
    return { polygon: __clean(value.polygon, depth + 1, visited.concat([value])) };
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

async function __readAll(fn, attempts) {
  let lastError = null;
  const max = attempts || 3;
  for (let i = 0; i < max; i += 1) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    if (i + 1 < max) await __sleep(500);
  }
  if (lastError) throw lastError;
  throw new Error('接口连续返回空值，无法确认集合为空');
}

const __collectionRetries = [];
async function __readCollection(fn, name, attempts) {
  const started = Date.now();
  const max = attempts || 8;
  let lastError = null;
  let sawInvalid = false;
  for (let i = 1; i <= max; i += 1) {
    try {
      const value = await fn();
      if (Array.isArray(value)) {
        if (value.length > 0) {
          const result = {
            ok: true,
            items: value,
            attempts: i,
            elapsedMs: Date.now() - started,
            error: null,
            confirmedEmpty: false
          };
          __collectionRetries.push({
            name,
            ok: true,
            attempts: i,
            elapsedMs: Date.now() - started,
            itemCount: value.length,
            confirmedEmpty: false
          });
          return result;
        }
        lastError = new Error(name + ' 返回空集合');
      } else {
        sawInvalid = true;
        lastError = new Error(name + ' 返回非数组');
      }
    } catch (error) {
      sawInvalid = true;
      lastError = error;
    }
    if (i < max) await __sleep(600);
  }
  const confirmedEmpty = !sawInvalid;
  const result = {
    ok: confirmedEmpty,
    items: [],
    attempts: max,
    elapsedMs: Date.now() - started,
    error: confirmedEmpty ? null : (lastError ? __errorText(lastError) : '集合读取失败'),
    confirmedEmpty
  };
  __collectionRetries.push({
    name,
    ok: confirmedEmpty,
    attempts: max,
    elapsedMs: Date.now() - started,
    itemCount: 0,
    confirmedEmpty,
    error: result.error
  });
  return result;
}

function __readCollectionStatus(result, itemCount, fallbackElapsedMs) {
  const ok = !!(result && result.ok === true);
  return {
    ok,
    itemCount: Number.isFinite(itemCount) ? itemCount : 0,
    attempts: result && Number.isFinite(result.attempts) ? result.attempts : 1,
    elapsedMs: result && Number.isFinite(result.elapsedMs)
      ? result.elapsedMs
      : (Number.isFinite(fallbackElapsedMs) ? fallbackElapsedMs : null),
    error: result && result.error ? __errorText(result.error) : null,
    confirmedEmpty: !!(result && result.confirmedEmpty === true)
  };
}

function __takeCollectionStatus(result, value, attempts) {
  const isArray = Array.isArray(value);
  return {
    ok: !!(result && result.ok === true && isArray),
    itemCount: isArray ? value.length : 0,
    attempts: attempts || 1,
    elapsedMs: result && Number.isFinite(result.elapsedMs) ? result.elapsedMs : null,
    error: result && result.ok !== true
      ? __errorText(result.error)
      : (isArray ? null : '接口返回非数组'),
    confirmedEmpty: !!(result && result.ok === true && isArray && value.length === 0)
  };
}

async function __attachBBoxes(objects, getBox, label) {
  const out = [];
  const list = Array.isArray(objects) ? objects : [];
  for (const object of list) {
    const row = __state(object);
    const id = row && row.PrimitiveId;
    if (id) {
      try {
        const bbox = __clean(await getBox([id]), 0);
        if (bbox && typeof bbox === 'object') {
          row.BBox = bbox;
          row.BBoxSource = 'getPrimitivesBBox';
        } else {
          row.BBoxError = 'getPrimitivesBBox 返回空值';
        }
      } catch (error) {
        row.BBoxError = __errorText(error);
      }
    }
    out.push(row);
    if (out.length % 25 === 0) await __sleep(0);
  }
  return out;
}

// 2027-01-01：CLI 沙箱内没有 Node 侧 common 模块，圆角矩形源解析必须在采集脚本内自包含实现
// （与 common.roundedRectPathPoints 同口径：['R', leftX, topY, width, height, rotation, radius]，
// x=左边界、y=上边界 maxY、height 向下；非 0 旋转按矩形中心旋转近似，仅用于包围盒/内容分析）。
function __roundedRectPathPoints(source) {
  if (!Array.isArray(source) || source.length < 7) return null;
  const head = source[0] === null || source[0] === undefined ? '' : String(source[0]).trim().toUpperCase();
  if (head !== 'R') return null;
  const num = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const left = num(source[1]);
  const top = num(source[2]);
  const width = num(source[3]);
  const height = num(source[4]);
  const rotationRaw = num(source[5]);
  const radiusRaw = num(source[6]);
  if ([left, top, width, height].some((v) => v === null) || !(width > 0) || !(height > 0)) return null;
  const minX = left;
  const maxX = left + width;
  const minY = top - height;
  const maxY = top;
  const radius = Math.max(0, Math.min(radiusRaw === null ? 0 : radiusRaw, width / 2, height / 2));
  const snap = (value) => (Math.abs(value) < 1e-9 ? 0 : value);
  let points = [];
  if (radius <= 0) {
    points = [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]];
  } else {
    const corners = [
      { cx: maxX - radius, cy: minY + radius, start: -90, end: 0 },
      { cx: maxX - radius, cy: maxY - radius, start: 0, end: 90 },
      { cx: minX + radius, cy: maxY - radius, start: 90, end: 180 },
      { cx: minX + radius, cy: minY + radius, start: 180, end: 270 }
    ];
    const steps = 8;
    for (const corner of corners) {
      for (let i = 0; i <= steps; i += 1) {
        const angle = (corner.start + (corner.end - corner.start) * (i / steps)) * Math.PI / 180;
        points.push([
          snap(corner.cx + Math.cos(angle) * radius),
          snap(corner.cy + Math.sin(angle) * radius)
        ]);
      }
    }
    points.push(points[0].slice());
  }
  const rotation = rotationRaw === null ? 0 : rotationRaw;
  if (Math.abs(rotation) > 1e-9) {
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const radians = rotation * Math.PI / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    points = points.map(([px, py]) => {
      const dx = px - centerX;
      const dy = py - centerY;
      return [
        snap(centerX + dx * cos - dy * sin),
        snap(centerY + dx * sin + dy * cos)
      ];
    });
  }
  return points;
}

function __lineFallbackBox(row) {
  if (!row) return null;
  const x1 = Number(row.StartX);
  const y1 = Number(row.StartY);
  const x2 = Number(row.EndX);
  const y2 = Number(row.EndY);
  const lineWidth = row.LineWidth === null || row.LineWidth === undefined
    ? NaN
    : Number(row.LineWidth);
  if (![x1, y1, x2, y2, lineWidth].every(Number.isFinite) || lineWidth < 0) return null;
  const half = lineWidth / 2;
  return {
    minX: Math.min(x1, x2) - half,
    minY: Math.min(y1, y2) - half,
    maxX: Math.max(x1, x2) + half,
    maxY: Math.max(y1, y2) + half
  };
}

function __polylineFallbackBox(row) {
  const polygon = row && row.Polygon;
  const source = polygon && Array.isArray(polygon.polygon)
    ? polygon.polygon
    : Array.isArray(polygon) ? polygon : [];
  // 2027-01-01：API 缺 BBox 时的兜底：识别圆角矩形源 ['R', leftX, topY, width, height, rotation, radius]，
  // 避免把 width/height/radius 当坐标点导致板框 BBox 失真。
  const roundedPoints = __roundedRectPathPoints(source);
  if (roundedPoints && roundedPoints.length) {
    const roundedBox = __bboxOfPoints(roundedPoints, 0);
    if (roundedBox) {
      return {
        minX: roundedBox.minX,
        minY: roundedBox.minY,
        maxX: roundedBox.maxX,
        maxY: roundedBox.maxY
      };
    }
  }
  const numbers = source.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (numbers.length < 4) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < numbers.length; i += 2) {
    minX = Math.min(minX, numbers[i]);
    minY = Math.min(minY, numbers[i + 1]);
    maxX = Math.max(maxX, numbers[i]);
    maxY = Math.max(maxY, numbers[i + 1]);
  }
  return {
    minX,
    minY,
    maxX,
    maxY
  };
}

function __number(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function __bboxOfPoints(points, strokeWidth) {
  if (!Array.isArray(points) || !points.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    if (!Array.isArray(point)) continue;
    const x = __number(point[0]);
    const y = __number(point[1]);
    if (x === null || y === null) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const half = Math.max(0, __number(strokeWidth) || 0) / 2;
  return {
    minX: minX - half,
    minY: minY - half,
    maxX: maxX + half,
    maxY: maxY + half,
    width: (maxX - minX) + half * 2,
    height: (maxY - minY) + half * 2
  };
}

function __isPolygonClosed(points) {
  if (!Array.isArray(points) || points.length < 2) return false;
  const first = points[0];
  const last = points[points.length - 1];
  return Math.abs(first[0] - last[0]) <= 0.01 && Math.abs(first[1] - last[1]) <= 0.01;
}

function __parsePolyPath(path, strokeWidth) {
  const source = Array.isArray(path) ? path.slice() : [];
  const width = Math.max(0, __number(strokeWidth) || 0);
  // 2027-01-01：圆角矩形源 ['R', leftX, topY, width, height, rotation, radius] 直接离散为闭合路径。
  const roundedPoints = __roundedRectPathPoints(source);
  if (roundedPoints && roundedPoints.length >= 4) {
    const roundedBBox = __bboxOfPoints(roundedPoints, width);
    const roundedCenterline = __bboxOfPoints(roundedPoints, 0);
    const roundedSegments = [];
    for (let i = 0; i + 1 < roundedPoints.length; i += 1) {
      roundedSegments.push({
        operation: 'R',
        start: roundedPoints[i].slice(),
        end: roundedPoints[i + 1].slice()
      });
    }
    return {
      path: source.slice(),
      points: roundedPoints,
      segments: roundedSegments,
      BBox: roundedBBox,
      centerlineBBox: roundedCenterline,
      strokeWidth: width,
      closed: __isPolygonClosed(roundedPoints),
      complete: Boolean(roundedBBox),
      operations: [{ operation: 'R', index: 0, segmentCount: roundedSegments.length }],
      unresolvedOperations: [],
      parseStatus: {
        complete: Boolean(roundedBBox),
        operationCount: 1,
        segmentCount: roundedSegments.length,
        unresolvedOperations: [],
        errors: roundedBBox ? [] : ['圆角矩形源几何无效']
      }
    };
  }
  const points = [];
  const segments = [];
  const unresolvedOperations = [];
  const errors = [];
  let current = null;
  let index = 0;
  const firstX = __number(source[0]);
  const firstY = __number(source[1]);
  if (firstX !== null && firstY !== null) {
    current = [firstX, firstY];
    points.push(current);
    index = 2;
  } else if (typeof source[0] !== 'string') {
    errors.push('路径缺少有效的起始坐标');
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

    const operation = String(source[index]).trim().toUpperCase();
    const operationIndex = index;
    index += 1;
    const raw = [];
    while (index < source.length && typeof source[index] !== 'string') {
      raw.push(source[index]);
      index += 1;
    }
    const numbers = raw.map(__number);
    const validNumbers = numbers.length > 0 && numbers.every((value) => value !== null);

    if (operation === 'L') {
      if (!current || !validNumbers || numbers.length % 2 !== 0) {
        unresolvedOperations.push({
          operation,
          index: operationIndex,
          raw,
          reason: !current ? '缺少直线起点' : '直线参数不是有效的成对坐标'
        });
        continue;
      }
      for (let i = 0; i + 1 < numbers.length; i += 2) {
        const next = [numbers[i], numbers[i + 1]];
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
        points.push(next);
        current = next;
      }
      continue;
    }

    // 嘉立创 EDA 折线路径中的圆弧：[起点X, 起点Y, "ARC", 扫掠角度, 终点X, 终点Y]。
    // 扫掠角以正/负区分旋转方向，按弦长与转角反算圆心，再按不超过 6° 的步长离散为线段。
    if (operation === 'ARC') {
      if (!current || !validNumbers || numbers.length < 3) {
        unresolvedOperations.push({
          operation,
          index: operationIndex,
          raw,
          reason: !current ? '缺少圆弧起点' : '圆弧参数不是有效的角度与终点坐标'
        });
        continue;
      }
      const sweep = numbers[0];
      const end = [numbers[numbers.length - 2], numbers[numbers.length - 1]];
      const dx = end[0] - current[0];
      const dy = end[1] - current[1];
      const chord = Math.hypot(dx, dy);
      const half = sweep * Math.PI / 360;
      if (!Number.isFinite(sweep) || Math.abs(sweep) < 0.01 || chord < 1e-9
        || Math.abs(Math.sin(half)) < 1e-9 || Math.abs(Math.tan(half)) < 1e-9) {
        unresolvedOperations.push({
          operation,
          index: operationIndex,
          raw,
          reason: '圆弧角度或起终点退化'
        });
        continue;
      }
      const radius = chord / (2 * Math.abs(Math.sin(half)));
      const offset = chord / (2 * Math.tan(half));
      const normalX = -dy / chord;
      const normalY = dx / chord;
      const centerX = (current[0] + end[0]) / 2 + offset * normalX;
      const centerY = (current[1] + end[1]) / 2 + offset * normalY;
      const startAngle = Math.atan2(current[1] - centerY, current[0] - centerX);
      const sweepRad = sweep * Math.PI / 180;
      const steps = Math.max(3, Math.ceil(Math.abs(sweep) / 6));
      const samples = [];
      for (let step = 1; step <= steps; step += 1) {
        samples.push({ t: step / steps, angle: startAngle + sweepRad * (step / steps) });
      }
      // 把 0/90/180/270 度极值点加入采样，保证外接矩形精确。
      for (const cardinal of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) {
        let delta = cardinal - startAngle;
        while (delta <= 0) delta += Math.PI * 2;
        while (delta > Math.PI * 2) delta -= Math.PI * 2;
        if (sweepRad > 0 && delta < sweepRad) {
          samples.push({ t: delta / sweepRad, angle: cardinal });
        } else if (sweepRad < 0) {
          let negative = delta - Math.PI * 2;
          if (negative > sweepRad) {
            samples.push({ t: negative / sweepRad, angle: cardinal });
          }
        }
      }
      samples.sort((left, right) => left.t - right.t);
      let previous = current;
      for (const sample of samples) {
        const isEnd = sample.t >= 1 - 1e-9;
        const next = isEnd
          ? end
          : [centerX + radius * Math.cos(sample.angle), centerY + radius * Math.sin(sample.angle)];
        if (Math.abs(next[0] - previous[0]) <= 1e-9 && Math.abs(next[1] - previous[1]) <= 1e-9) {
          continue;
        }
        segments.push({
          operation: 'L',
          index: operationIndex,
          startX: previous[0],
          startY: previous[1],
          endX: next[0],
          endY: next[1],
          start: previous.slice(),
          end: next.slice()
        });
        points.push(next);
        previous = next;
      }
      current = end;
      continue;
    }

    // 圆形轮廓：["CIRCLE", 圆心X, 圆心Y, 半径]。
    if (operation === 'CIRCLE') {
      if (!validNumbers || numbers.length < 3 || numbers[2] <= 0) {
        unresolvedOperations.push({
          operation,
          index: operationIndex,
          raw,
          reason: '圆参数不是有效的圆心与正半径'
        });
        continue;
      }
      const centerX = numbers[0];
      const centerY = numbers[1];
      const radius = numbers[2];
      const steps = 32;
      const circleStart = points.length;
      for (let step = 0; step < steps; step += 1) {
        const angle = (Math.PI * 2 * step) / steps;
        const next = [
          centerX + radius * Math.cos(angle),
          centerY + radius * Math.sin(angle)
        ];
        points.push(next);
        const following = step + 1 < steps
          ? [
            centerX + radius * Math.cos((Math.PI * 2 * (step + 1)) / steps),
            centerY + radius * Math.sin((Math.PI * 2 * (step + 1)) / steps)
          ]
          : points[circleStart].slice();
        segments.push({
          operation: 'L',
          index: operationIndex,
          startX: next[0],
          startY: next[1],
          endX: following[0],
          endY: following[1],
          start: next.slice(),
          end: following.slice()
        });
      }
      points.push(points[circleStart].slice());
      current = points[circleStart].slice();
      continue;
    }

    unresolvedOperations.push({
      operation: operation || '<empty-operation>',
      index: operationIndex,
      raw
    });
  }

  const centerlineBBox = __bboxOfPoints(points, 0);
  const BBox = __bboxOfPoints(points, width);
  const complete = errors.length === 0
    && unresolvedOperations.length === 0
    && segments.length > 0
    && BBox !== null;
  return {
    path: Array.isArray(path) ? path.slice() : path,
    points,
    segments,
    BBox,
    centerlineBBox,
    strokeWidth: width,
    closed: __isPolygonClosed(points),
    complete,
    unresolvedOperations,
    parseStatus: {
      complete,
      segmentCount: segments.length,
      unresolvedOperations,
      errors
    }
  };
}

function __transformPolyPath(parsed, component) {
  const local = {
    localPoints: Array.isArray(parsed && parsed.points) ? parsed.points.map((point) => point.slice()) : [],
    localSegments: Array.isArray(parsed && parsed.segments) ? parsed.segments.map((segment) => Object.assign({}, segment)) : [],
    localBBox: parsed && parsed.BBox || null,
    localCenterlineBBox: parsed && parsed.centerlineBBox || null
  };
  if (!component || __number(component.Layer) !== 1) {
    return Object.assign({}, parsed, local, {
      points: [],
      segments: [],
      BBox: null,
      centerlineBBox: null,
      transformVerified: false,
      transformStatus: 'non-top-unverified',
      transformError: '非顶层封装实例未按板级坐标变换，保留局部证据且不参与板级碰撞判断'
    });
  }
  const rotation = __number(component && component.Rotation) || 0;
  const originX = __number(component && component.X);
  const originY = __number(component && component.Y);
  if (originX === null || originY === null) {
    return Object.assign({}, parsed, local, {
      BBox: null,
      centerlineBBox: null,
      segments: [],
      points: [],
      transformVerified: false,
      transformStatus: 'missing-component-origin',
      transformError: '顶层器件缺少有效 X/Y 坐标'
    });
  }
  const theta = rotation * Math.PI / 180;
  const cosine = Math.cos(theta);
  const sine = Math.sin(theta);
  const mapPoint = (x, y) => [
    originX + x * cosine - y * sine,
    originY + x * sine + y * cosine
  ];
  const sourcePoints = Array.isArray(parsed.points) ? parsed.points : [];
  const sourceSegments = Array.isArray(parsed.segments) ? parsed.segments : [];
  const points = sourcePoints.map((point) => mapPoint(point[0], point[1]));
  const segments = sourceSegments.map((segment) => {
    const start = mapPoint(segment.startX, segment.startY);
    const end = mapPoint(segment.endX, segment.endY);
    return {
      operation: segment.operation,
      index: segment.index,
      startX: start[0],
      startY: start[1],
      endX: end[0],
      endY: end[1],
      start,
      end
    };
  });
  return Object.assign({}, parsed, local, {
    points,
    segments,
    centerlineBBox: __bboxOfPoints(points, 0),
    BBox: __bboxOfPoints(points, parsed.strokeWidth),
    closed: __isPolygonClosed(points),
    transformVerified: true,
    transformStatus: 'top-rotation-verified'
  });
}

function __parseFootprintSource(source) {
  const lines = String(source || '').split(/\\r?\\n/);
  const records = [];
  const errors = [];
  let totalPolyCount = 0;
  let parseIssueCount = 0;
  let missingBBoxCount = 0;
  let unsupportedSilkRecordCount = 0;
  const silkRecordTypeCounts = {};

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const separator = line.indexOf('||');
    if (separator < 0) continue;
    let meta;
    let geometry;
    try {
      meta = JSON.parse(line.slice(0, separator));
      geometry = JSON.parse(line.slice(separator + 2).replace(/\\|+\\s*$/, ''));
    } catch (error) {
      errors.push('第 ' + (lineIndex + 1) + ' 行 JSON 解析失败: ' + __errorText(error));
      continue;
    }
    const recordType = String(meta && meta.type || 'UNKNOWN').toUpperCase();
    const layer = __number(geometry && geometry.layerId);
    const onSilkLayer = layer === 3 || layer === 4;
    if (recordType === 'POLY') totalPolyCount += 1;
    if (!onSilkLayer) continue;

    const attrKey = recordType === 'ATTR' && geometry && geometry.key
      ? String(geometry.key)
      : null;
    const countKey = attrKey
      ? recordType + '|L' + layer + '|' + attrKey
      : recordType + '|L' + layer;
    silkRecordTypeCounts[countKey] = (silkRecordTypeCounts[countKey] || 0) + 1;

    if (recordType === 'ATTR') {
      if (attrKey === 'Footprint' || attrKey === 'Designator') continue;
      unsupportedSilkRecordCount += 1;
      continue;
    }
    if (recordType !== 'POLY') {
      unsupportedSilkRecordCount += 1;
      continue;
    }

    const width = __number(geometry && geometry.width) || 0;
    const parsed = __parsePolyPath(geometry && geometry.path, width);
    const record = {
      sourceRecordId: meta.id || null,
      primitiveId: meta.id || null,
      layer,
      width,
      groupId: geometry && geometry.groupId !== undefined ? geometry.groupId : null,
      netName: geometry && geometry.netName || null,
      polyType: geometry && geometry.polyType || null,
      path: parsed.path,
      points: parsed.points,
      segments: parsed.segments,
      strokeWidth: parsed.strokeWidth,
      closed: parsed.closed,
      BBox: parsed.BBox,
      centerlineBBox: parsed.centerlineBBox,
      complete: parsed.complete,
      parseStatus: parsed.parseStatus,
      unresolvedOperations: parsed.unresolvedOperations
    };
    if (!parsed.complete) parseIssueCount += 1;
    if (!parsed.BBox) missingBBoxCount += 1;
    records.push(record);
  }

  return {
    records,
    sourceLineCount: lines.filter((line) => line.trim() !== '').length,
    totalPolyCount,
    silkPolyCount: records.length,
    silkRecordTypeCounts,
    unsupportedSilkRecordCount,
    parseIssueCount,
    missingBBoxCount,
    errors
  };
}

async function __attachPcbBBoxes(objects, getBox, fallbackKind) {
  const rows = await __attachBBoxes(objects, getBox, fallbackKind || 'PCB 图元');
  for (const row of rows) {
    if (row.BBox && typeof row.BBox === 'object') continue;
    if (fallbackKind === 'line') {
      const box = __lineFallbackBox(row);
      if (box) {
        row.BBox = box;
        row.BBoxSource = 'line-endpoints-and-width-fallback';
      }
    } else if (fallbackKind === 'polyline') {
      const box = __polylineFallbackBox(row);
      if (box) {
        row.BBox = box;
        row.BBoxSource = 'polyline-confirmed-polygon-fallback';
      }
    }
  }
  return rows;
}

function __rectangleBox(item) {
  if (!item) return null;
  if (item.BBox && typeof item.BBox === 'object') return item.BBox;
  const x = Number(item.TopLeftX !== undefined ? item.TopLeftX : item.X);
  const y = Number(item.TopLeftY !== undefined ? item.TopLeftY : item.Y);
  const width = Number(item.Width);
  const height = Number(item.Height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { minX: x, minY: y, maxX: x + width, maxY: y + height };
}

function __base64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function __filePayload(file, name) {
  if (!file) throw new Error(name + ' 返回空文件对象');
  if (typeof file.arrayBuffer !== 'function') {
    if (typeof file.text === 'function') {
      const value = await file.text();
      const bytes = new TextEncoder().encode(value);
      return {
        name: file.name || name,
        size: file.size || bytes.length,
        base64: __base64(bytes)
      };
    }
    throw new Error(name + ' 文件对象缺少 arrayBuffer/text 接口');
  }
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  return {
    name: file.name || name,
    size: file.size || bytes.length,
    base64: __base64(bytes)
  };
}

async function __manufactureFile(getter, name, attempts) {
  let lastError = null;
  const max = attempts || 3;
  for (let i = 0; i < max; i += 1) {
    try {
      const file = await getter();
      const payload = await __filePayload(file, name);
      if (payload.size > 0) return payload;
      lastError = new Error(name + ' 内容为空');
    } catch (error) {
      lastError = error;
    }
    if (i + 1 < max) await __sleep(700);
  }
  throw lastError || new Error(name + ' 读取失败');
}

let __ready = { ok: false, elapsedMs: 0, error: '未执行' };
const __readyStarted = Date.now();
try {
  await eda.dmt_Project.waitForReady(__projectPath, 60000);
  __ready = { ok: true, elapsedMs: Date.now() - __readyStarted };
} catch (error) {
  __ready = { ok: false, elapsedMs: Date.now() - __readyStarted, error: __errorText(error) };
  await __sleep(3000);
}
__sections.push({ scope: 'project', name: 'waitForReady', ok: __ready.ok, elapsedMs: __ready.elapsedMs, error: __ready.error || null });
const __projectInfoResult = await __take('project', 'getCurrentProjectInfo', async () => {
  let lastError = null;
  for (let i = 0; i < 5; i += 1) {
    try {
      const info = await eda.dmt_Project.getCurrentProjectInfo();
      if (info) return info;
      lastError = new Error('getCurrentProjectInfo 返回空值');
    } catch (error) {
      lastError = error;
    }
    await __sleep(600);
  }
  throw lastError || new Error('getCurrentProjectInfo 返回空值');
});

const __schematic = {
  schematics: [],
  pages: [],
  components: [],
  componentPins: {},
  wires: [],
  attributes: [],
  texts: [],
  rectangles: [],
  polygons: [],
  erc: null,
  bom: null,
  netlist: null
};
const __collectionStatus = {
  schematics: null,
  pages: {},
  pcb: {}
};

const __schsResult = await __take(
  'schematic',
  'getAllSchematicsInfo',
  () => __readCollection(() => eda.dmt_Schematic.getAllSchematicsInfo(), 'getAllSchematicsInfo')
);
const __schsRead = __schsResult.ok
  && __schsResult.value
  && Array.isArray(__schsResult.value.items)
  ? __schsResult.value
  : {
    ok: false,
    items: [],
    attempts: 1,
    elapsedMs: __schsResult.elapsedMs,
    error: __schsResult.error || 'getAllSchematicsInfo 未返回集合结果',
    confirmedEmpty: false
  };
const __schs = __schsRead.ok ? __schsRead.items : [];
__collectionStatus.schematics = __readCollectionStatus(__schsRead, __schs.length);
__schematic.schematics = __clean(__schs, 0);

const __pagesResult = await __take(
  'schematic',
  'getAllSchematicPagesInfo',
  () => __readCollection(() => eda.dmt_Schematic.getAllSchematicPagesInfo(), 'getAllSchematicPagesInfo')
);
const __pagesRead = __pagesResult.ok
  && __pagesResult.value
  && Array.isArray(__pagesResult.value.items)
  ? __pagesResult.value
  : {
    ok: false,
    items: [],
    attempts: 1,
    elapsedMs: __pagesResult.elapsedMs,
    error: __pagesResult.error || 'getAllSchematicPagesInfo 未返回集合结果',
    confirmedEmpty: false
  };
const __pages = __pagesRead.ok ? __pagesRead.items : [];
__collectionStatus.schematicPages = __readCollectionStatus(__pagesRead, __pages.length);
const __schNameByUuid = new Map(__schs.map((sch) => [String(sch.uuid), String(sch.name || '')]));

for (let pageIndex = 0; pageIndex < __pages.length; pageIndex += 1) {
  const page = __pages[pageIndex];
  const opened = await __take('schematic', 'openDocument:' + page.name, () => eda.dmt_EditorControl.openDocument(page.uuid));
  if (opened.ok) await __sleep(550);
  const __pageCollectionStatus = {};

  const allResult = await __take('schematic-page', 'getAllComponents:' + page.name, async () => {
    const all = await __readAll(() => eda.sch_PrimitiveComponent.getAll(), 4);
    return Array.isArray(all) ? all : [];
  });
  const allObjects = allResult.ok ? allResult.value : [];
  __pageCollectionStatus.components = __takeCollectionStatus(allResult, allObjects, 4);
  const componentRows = allObjects.map((component) => {
    const state = __state(component);
    const componentType = typeof component.getState_ComponentType === 'function'
      ? String(component.getState_ComponentType() || '')
      : String(state.ComponentType || '');
    return Object.assign({}, state, { ComponentType: componentType });
  });
  const parts = componentRows.filter((component) => component.ComponentType === 'part');

  const pins = {};
  const pinErrors = [];
  let pinCount = 0;
  for (const component of parts) {
    const primitiveId = component.PrimitiveId;
    if (!primitiveId) continue;
    const pinResult = await __take('schematic-page', 'getAllPins:' + page.name + ':' + primitiveId, () =>
      eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)
    );
    pins[primitiveId] = pinResult.ok && Array.isArray(pinResult.value)
      ? pinResult.value.map((pin) => __state(pin))
      : [];
    if (pinResult.ok && Array.isArray(pinResult.value)) pinCount += pinResult.value.length;
    if (!pinResult.ok) {
      pins[primitiveId] = { __error: pinResult.error };
      pinErrors.push(primitiveId + ': ' + __errorText(pinResult.error));
    }
  }
  __pageCollectionStatus.pins = {
    ok: pinErrors.length === 0,
    itemCount: pinCount,
    attempts: 1,
    elapsedMs: null,
    error: pinErrors.length ? pinErrors.join('; ') : null,
    confirmedEmpty: pinErrors.length === 0 && pinCount === 0
  };

  const wiresResult = await __take('schematic-page', 'getAllWires:' + page.name, () => eda.sch_PrimitiveWire.getAll());
  const attrsResult = await __take('schematic-page', 'getAllAttributes:' + page.name, () => eda.sch_PrimitiveAttribute.getAll());
  const textsResult = await __take('schematic-page', 'getAllTexts:' + page.name, () => eda.sch_PrimitiveText.getAll());
  const rectanglesResult = await __take('schematic-page', 'getAllRectangles:' + page.name, () =>
    __readAll(() => eda.sch_PrimitiveRectangle.getAll(), 4));
  const polygonsResult = await __take('schematic-page', 'getAllPolygons:' + page.name, () => eda.sch_PrimitivePolygon.getAll());
  const wires = wiresResult.ok && Array.isArray(wiresResult.value) ? wiresResult.value.map((item) => __state(item)) : [];
  const attributes = attrsResult.ok && Array.isArray(attrsResult.value)
    ? await __attachBBoxes(attrsResult.value, (ids) => eda.sch_Primitive.getPrimitivesBBox(ids), '属性')
    : [];
  const texts = textsResult.ok && Array.isArray(textsResult.value)
    ? await __attachBBoxes(textsResult.value, (ids) => eda.sch_Primitive.getPrimitivesBBox(ids), '文本')
    : [];
  const rectangles = rectanglesResult.ok && Array.isArray(rectanglesResult.value)
    ? (await __attachBBoxes(rectanglesResult.value, (ids) => eda.sch_Primitive.getPrimitivesBBox(ids), '矩形'))
      .map((item) => {
        const box = __rectangleBox(item);
        return Object.assign({}, item, {
          BBox: box,
          BBoxSource: item.BBoxSource || (box ? 'rectangle-coordinate-fallback' : null)
        });
      })
    : [];
  const polygons = polygonsResult.ok && Array.isArray(polygonsResult.value)
    ? polygonsResult.value.map((item) => {
      const state = __state(item);
      const sourceLine = state.Line !== undefined
        ? state.Line
        : (state.line !== undefined ? state.line : (state.Points || state.points || []));
      const parsed = __parsePolyPath(sourceLine, __number(state.LineWidth) || 0);
      return Object.assign({}, state, {
        Line: parsed.path,
        closed: parsed.closed,
        segments: parsed.segments,
        BBox: parsed.BBox,
        centerlineBBox: parsed.centerlineBBox,
        BBoxSource: parsed.BBox ? 'polygon-state-path' : null,
        parseStatus: parsed.parseStatus,
        unresolvedOperations: parsed.unresolvedOperations,
        source: 'polygon-collection',
        readStatus: 'ok'
      });
    })
    : [];
  __pageCollectionStatus.wires = __takeCollectionStatus(wiresResult, wiresResult.ok ? wiresResult.value : null, 1);
  __pageCollectionStatus.attributes = __takeCollectionStatus(attrsResult, attrsResult.ok ? attrsResult.value : null, 1);
  __pageCollectionStatus.texts = __takeCollectionStatus(textsResult, textsResult.ok ? textsResult.value : null, 1);
  __pageCollectionStatus.rectangles = __takeCollectionStatus(rectanglesResult, rectanglesResult.ok ? rectanglesResult.value : null, 4);
  __pageCollectionStatus.polygons = __takeCollectionStatus(polygonsResult, polygonsResult.ok ? polygonsResult.value : null, 1);
  __collectionStatus.pages[String(page.uuid || page.name || pageIndex)] = __pageCollectionStatus;

  __schematic.pages.push({
    index: pageIndex,
    name: page.name || null,
    uuid: page.uuid || null,
    parentSchematicUuid: page.parentSchematicUuid || null,
    schematicName: __schNameByUuid.get(String(page.parentSchematicUuid || '')) || null,
    showTitleBlock: !!page.showTitleBlock,
    titleBlockData: __clean(page.titleBlockData, 0),
    components: componentRows,
    parts,
    pins,
    wires,
    attributes,
    texts,
    rectangles,
    polygons,
    collectionStatus: __pageCollectionStatus,
    openResult: opened.ok ? { ok: true } : { ok: false, error: opened.error }
  });
  __schematic.components.push(...parts.map((component) => Object.assign({
    pageName: page.name || null,
    pageUuid: page.uuid || null,
    schematicName: __schNameByUuid.get(String(page.parentSchematicUuid || '')) || null
  }, component)));
  Object.assign(__schematic.componentPins, pins);
  __schematic.wires.push(...wires.map((wire) => Object.assign({ pageName: page.name || null, pageUuid: page.uuid || null }, wire)));
  __schematic.attributes.push(...attributes.map((attribute) => Object.assign({ pageName: page.name || null, pageUuid: page.uuid || null }, attribute)));
  __schematic.texts.push(...texts.map((item) => Object.assign({ pageName: page.name || null, pageUuid: page.uuid || null, schematicName: __schNameByUuid.get(String(page.parentSchematicUuid || '')) || null }, item)));
  __schematic.rectangles.push(...rectangles.map((item) => Object.assign({
    pageName: page.name || null,
    pageUuid: page.uuid || null,
    schematicName: __schNameByUuid.get(String(page.parentSchematicUuid || '')) || null
  }, item)));
  __schematic.polygons.push(...polygons.map((item) => Object.assign({
    pageName: page.name || null,
    pageUuid: page.uuid || null,
    schematicName: __schNameByUuid.get(String(page.parentSchematicUuid || '')) || null
  }, item)));
}

if (__pages.length) {
  await __sleep(500);
  const ercResult = await __take('schematic', 'sch_Drc.check', () => eda.sch_Drc.check(true, false, true));
  __schematic.erc = ercResult.ok
    ? ercResult
    : { ok: false, error: ercResult.error };
  const bomResult = await __take('schematic', 'getBomFile', () =>
    __manufactureFile(() => eda.sch_ManufactureData.getBomFile('live-bom', 'csv'), '原理图 BOM')
  );
  __schematic.bom = bomResult.ok
    ? bomResult
    : { ok: false, error: bomResult.error };
  const netResult = await __take('schematic', 'getNetlistFile', () =>
    __manufactureFile(() => eda.sch_ManufactureData.getNetlistFile('live-net', 'JLCEDA'), '原理图网表')
  );
  __schematic.netlist = netResult.ok
    ? netResult
    : { ok: false, error: netResult.error };
} else {
  __schematic.erc = { ok: false, error: '没有可读取的原理图页面' };
  __schematic.bom = { ok: false, error: '没有可读取的原理图页面' };
  __schematic.netlist = { ok: false, error: '没有可读取的原理图页面' };
}

const __pcb = {
  pcbs: [],
  components: [],
  componentPins: {},
  footprintSources: [],
  footprintSourceStatus: null,
  builtinSilk: [],
  builtinSilkSummary: null,
  pads: [],
  lines: [],
  vias: [],
  pours: [],
  poured: [],
  strings: [],
  attributes: [],
  designators: [],
  polylines: [],
  arcs: [],
  fills: [],
  regions: [],
  nets: [],
  ratlines: null,
  drc: null,
  dfmAvailability: null,
  dfmCheck: null,
  bom: null,
  netlist: null,
  collectionStatus: {}
};
__collectionStatus.pcb = __pcb.collectionStatus;

const __pcbsResult = await __take(
  'pcb',
  'getAllPcbsInfo',
  () => __readCollection(() => eda.dmt_Pcb.getAllPcbsInfo(), 'getAllPcbsInfo')
);
const __pcbsRead = __pcbsResult.ok
  && __pcbsResult.value
  && Array.isArray(__pcbsResult.value.items)
  ? __pcbsResult.value
  : {
    ok: false,
    items: [],
    attempts: 1,
    elapsedMs: __pcbsResult.elapsedMs,
    error: __pcbsResult.error || 'getAllPcbsInfo 未返回集合结果',
    confirmedEmpty: false
  };
const __pcbs = __pcbsRead.ok ? __pcbsRead.items : [];
__pcb.collectionStatus.pcbs = __readCollectionStatus(__pcbsRead, __pcbs.length);
__pcb.pcbs = __clean(__pcbs, 0);

if (__pcbs.length) {
  const pcb = __pcbs[0];
  const opened = await __take('pcb', 'openDocument:' + pcb.name, () => eda.dmt_EditorControl.openDocument(pcb.uuid));
  if (opened.ok) await __sleep(1600);

  const pcbObjects = {};
  for (const [name, fn] of [
    ['components', () => eda.pcb_PrimitiveComponent.getAll()],
    ['pads', () => eda.pcb_PrimitivePad.getAll()],
    ['lines', () => eda.pcb_PrimitiveLine.getAll()],
    ['vias', () => eda.pcb_PrimitiveVia.getAll()],
    ['pours', () => eda.pcb_PrimitivePour.getAll()],
    ['poured', () => eda.pcb_PrimitivePoured.getAll()],
    ['strings', () => eda.pcb_PrimitiveString.getAll()],
    ['attributes', () => eda.pcb_PrimitiveAttribute.getAll()],
    ['polylines', () => eda.pcb_PrimitivePolyline.getAll()],
    ['arcs', () => eda.pcb_PrimitiveArc.getAll()],
    ['fills', () => eda.pcb_PrimitiveFill.getAll()],
    ['regions', () => eda.pcb_PrimitiveRegion.getAll()]
  ]) {
    const result = await __take('pcb', 'getAll:' + name, () => __readAll(fn, 4));
    const rows = result.ok && Array.isArray(result.value)
      ? result.value.map((item) => {
        const state = __state(item);
        if (name === 'components' && typeof item.getState_Footprint === 'function') {
          try {
            state.Footprint = __clean(item.getState_Footprint(), 0);
          } catch (error) {
            state.Footprint = null;
            state.FootprintError = __errorText(error);
          }
        }
        return state;
      })
      : [];
    __pcb[name] = rows;
    pcbObjects[name] = result.ok && Array.isArray(result.value) ? result.value : [];
    __pcb.collectionStatus[name] = __takeCollectionStatus(result, result.ok ? result.value : null, 4);
  }

  const footprintSourceByKey = new Map();
  for (const component of __pcb.components) {
    const footprint = component && component.Footprint;
    if (!footprint || !footprint.uuid) continue;
    const libraryUuid = footprint.libraryUuid || null;
    const footprintUuid = footprint.uuid;
    const key = String(libraryUuid || '') + ':' + String(footprintUuid);
    if (footprintSourceByKey.has(key)) continue;

    const sourceResult = await __take('pcb', 'getDocumentSource:' + key, () =>
      eda.lib_Footprint.getDocumentSource(footprintUuid, libraryUuid || undefined)
    );
    const sourceValue = sourceResult.ok ? sourceResult.value : null;
    const sourceOk = sourceResult.ok && typeof sourceValue === 'string' && sourceValue.trim() !== '';
    const parsedSource = sourceOk
      ? __parseFootprintSource(sourceValue)
      : {
        records: [],
        sourceLineCount: 0,
        totalPolyCount: 0,
        silkPolyCount: 0,
        silkRecordTypeCounts: {},
        unsupportedSilkRecordCount: 0,
        parseIssueCount: 0,
        missingBBoxCount: 0,
        errors: []
      };
    const sourceError = sourceOk
      ? null
      : (sourceResult.error || (typeof sourceValue === 'string' ? 'getDocumentSource 返回空源码' : 'getDocumentSource 未返回源码字符串'));
    const sourceEntry = {
      key,
      libraryUuid,
      footprintUuid,
      name: footprint.name || null,
      ok: sourceOk,
      readStatus: {
        ok: sourceOk,
        attempts: 1,
        elapsedMs: sourceResult.elapsedMs || null,
        sourceType: sourceValue === null || sourceValue === undefined ? String(sourceValue) : typeof sourceValue,
        sourceLength: typeof sourceValue === 'string' ? sourceValue.length : null,
        error: sourceError
      },
      sourceLineCount: parsedSource.sourceLineCount,
      totalPolyCount: parsedSource.totalPolyCount,
      silkPolyCount: parsedSource.silkPolyCount,
      silkRecordTypeCounts: parsedSource.silkRecordTypeCounts,
      unsupportedSilkRecordCount: parsedSource.unsupportedSilkRecordCount,
      parseIssueCount: parsedSource.parseIssueCount,
      missingBBoxCount: parsedSource.missingBBoxCount,
      errors: parsedSource.errors,
      records: parsedSource.records
    };
    __pcb.footprintSources.push(sourceEntry);
    footprintSourceByKey.set(key, sourceEntry);
  }

  for (const component of __pcb.components) {
    const footprint = component && component.Footprint;
    if (!footprint || !footprint.uuid) continue;
    const key = String(footprint.libraryUuid || '') + ':' + String(footprint.uuid);
    const source = footprintSourceByKey.get(key);
    if (!source || !source.ok) continue;
    for (const record of source.records) {
      const expanded = __transformPolyPath(record, component);
      __pcb.builtinSilk.push(Object.assign({
        componentId: component.PrimitiveId || null,
        sourceType: 'footprint-builtin',
        designator: component.Designator || null,
        componentLayer: __number(component.Layer),
        componentX: __number(component.X),
        componentY: __number(component.Y),
        componentRotation: __number(component.Rotation),
        libraryUuid: source.libraryUuid,
        footprintUuid: source.footprintUuid,
        footprintName: source.name,
        sourceRecordId: record.sourceRecordId,
        primitiveId: record.primitiveId
      }, expanded));
    }
  }

  const silkCollectionNames = ['pcbs', 'components', 'attributes', 'strings', 'lines', 'polylines', 'arcs', 'fills', 'regions'];
  const silkCollectionStatus = {};
  const failedSilkCollections = [];
  for (const name of silkCollectionNames) {
    const status = __pcb.collectionStatus[name] || null;
    silkCollectionStatus[name] = status;
    if (!status || status.ok !== true) failedSilkCollections.push(name);
  }
  const sourceReadFailureCount = __pcb.footprintSources.filter((item) => !item.ok).length;
  const missingFootprintComponentCount = __pcb.components.filter((component) =>
    !component || !component.Footprint || !component.Footprint.uuid
  ).length;
  const unverifiedTransformCount = __pcb.builtinSilk.filter((item) => item.transformVerified !== true).length;
  const nonTopComponentCount = __pcb.components.filter((component) => __number(component && component.Layer) !== 1).length;
  const unresolvedOperationCount = __pcb.builtinSilk.reduce(
    (sum, item) => sum + (Array.isArray(item.unresolvedOperations) ? item.unresolvedOperations.length : 0),
    0
  );
  const incompleteRecordCount = __pcb.builtinSilk.filter((item) => item.complete !== true).length;
  const missingBBoxCount = __pcb.builtinSilk.filter((item) => !item.BBox).length;
  const sourceParseIssueCount = __pcb.footprintSources.reduce((sum, item) => sum + (item.parseIssueCount || 0), 0);
  const sourceMissingBBoxCount = __pcb.footprintSources.reduce((sum, item) => sum + (item.missingBBoxCount || 0), 0);
  const unsupportedSilkRecordCount = __pcb.footprintSources.reduce(
    (sum, item) => sum + (item.unsupportedSilkRecordCount || 0),
    0
  );
  const silkRecordTypeCounts = {};
  for (const item of __pcb.footprintSources) {
    for (const [key, count] of Object.entries(item.silkRecordTypeCounts || {})) {
      silkRecordTypeCounts[key] = (silkRecordTypeCounts[key] || 0) + (Number(count) || 0);
    }
  }
  const topVerifiedCount = __pcb.builtinSilk.filter((item) => item.transformVerified === true).length;
  const qualifiedBuiltinSilkCount = __pcb.builtinSilk.filter((item) => item
    && item.transformVerified === true
    && item.componentLayer === 1
    && (item.layer === 3 || item.layer === 4)).length;
  const layerCounts = {};
  for (const item of __pcb.builtinSilk) {
    const key = String(item.layer);
    layerCounts[key] = (layerCounts[key] || 0) + 1;
  }
  __pcb.footprintSourceStatus = {
    ok: __pcb.footprintSources.length === 0
      ? missingFootprintComponentCount === 0 && failedSilkCollections.length === 0
      : sourceReadFailureCount === 0,
    sourceCount: __pcb.footprintSources.length,
    readSuccessCount: __pcb.footprintSources.length - sourceReadFailureCount,
    readFailureCount: sourceReadFailureCount,
    missingFootprintComponentCount,
    totalPolyCount: __pcb.footprintSources.reduce((sum, item) => sum + (item.totalPolyCount || 0), 0),
    silkPolyCount: __pcb.footprintSources.reduce((sum, item) => sum + (item.silkPolyCount || 0), 0),
    silkRecordTypeCounts,
    unsupportedSilkRecordCount,
    parseIssueCount: sourceParseIssueCount,
    missingBBoxCount: sourceMissingBBoxCount,
    failedCollections: failedSilkCollections
  };
  __pcb.builtinSilkSummary = {
    componentCount: __pcb.components.length,
    topComponentCount: __pcb.components.length - nonTopComponentCount,
    nonTopComponentCount,
    missingFootprintComponentCount,
    expandedRecordCount: __pcb.builtinSilk.length,
    builtinSilkCount: __pcb.builtinSilk.length,
    qualifiedBuiltinSilkCount,
    unqualifiedBuiltinSilkCount: __pcb.builtinSilk.length - qualifiedBuiltinSilkCount,
    topVerifiedCount,
    unverifiedTransformCount,
    unresolvedOperationCount,
    incompleteRecordCount,
    missingBBoxCount,
    silkRecordTypeCounts,
    unsupportedSilkRecordCount,
    layerCounts,
    collectionStatus: silkCollectionStatus,
    failedCollections: failedSilkCollections,
    complete: failedSilkCollections.length === 0
      && missingFootprintComponentCount === 0
      && sourceReadFailureCount === 0
      && sourceParseIssueCount === 0
      && sourceMissingBBoxCount === 0
      && unsupportedSilkRecordCount === 0
      && unverifiedTransformCount === 0
      && unresolvedOperationCount === 0
      && incompleteRecordCount === 0
      && missingBBoxCount === 0
  };

  const attributeRows = pcbObjects.attributes.length
    ? await __attachPcbBBoxes(pcbObjects.attributes, (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids))
    : [];
  __pcb.attributes = attributeRows;
  __pcb.designators = attributeRows.filter((item) => item.Key === 'Designator');

  if (pcbObjects.strings.length) {
    __pcb.strings = await __attachPcbBBoxes(
      pcbObjects.strings,
      (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids)
    );
  }
  __pcb.lines = pcbObjects.lines.length
    ? await __attachPcbBBoxes(pcbObjects.lines, (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids), 'line')
    : [];
  __pcb.polylines = pcbObjects.polylines.length
    ? await __attachPcbBBoxes(pcbObjects.polylines, (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids), 'polyline')
    : [];
  __pcb.arcs = pcbObjects.arcs.length
    ? await __attachPcbBBoxes(pcbObjects.arcs, (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids))
    : [];
  __pcb.fills = pcbObjects.fills.length
    ? await __attachPcbBBoxes(pcbObjects.fills, (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids))
    : [];
  __pcb.regions = pcbObjects.regions.length
    ? await __attachPcbBBoxes(pcbObjects.regions, (ids) => eda.pcb_Primitive.getPrimitivesBBox(ids))
    : [];

  for (const component of pcbObjects.components) {
    const primitiveId = typeof component.getState_PrimitiveId === 'function'
      ? component.getState_PrimitiveId()
      : null;
    if (!primitiveId) continue;
    const pinResult = await __take('pcb', 'getAllPins:' + primitiveId, () =>
      eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)
    );
    __pcb.componentPins[primitiveId] = pinResult.ok && Array.isArray(pinResult.value)
      ? pinResult.value.map((pin) => __state(pin))
      : [];
    if (!pinResult.ok) __pcb.componentPins[primitiveId] = { __error: pinResult.error };
  }

  const netsResult = await __take('pcb', 'pcb_Net.getAllNets', () => eda.pcb_Net.getAllNets());
  __pcb.nets = netsResult.ok && Array.isArray(netsResult.value) ? __clean(netsResult.value, 0) : [];

  const ratResult = await __take('pcb', 'getRatlines', () =>
    collectRatlinePages((query) => eda.pcb_Document.getRatlines(query))
  );
  __pcb.ratlines = ratResult.ok ? ratResult : { ok: false, error: ratResult.error };

  const drcResult = await __take('pcb', 'pcb_Drc.checkDetailed', () =>
    eda.pcb_Drc.checkDetailed({ includeGroups: true })
  );
  __pcb.drc = drcResult.ok ? drcResult : { ok: false, error: drcResult.error };

  const dfmAvailability = await __take('pcb', 'pcb_Dfm.getDfmAvailability', () =>
    eda.pcb_Dfm.getDfmAvailability()
  );
  __pcb.dfmAvailability = dfmAvailability.ok
    ? dfmAvailability
    : { ok: false, error: dfmAvailability.error };
  if (dfmAvailability.ok && dfmAvailability.value && dfmAvailability.value.available === true) {
    const dfmCheck = await __take('pcb', 'pcb_Dfm.checkDfm', () => eda.pcb_Dfm.checkDfm());
    __pcb.dfmCheck = dfmCheck.ok ? dfmCheck : { ok: false, error: dfmCheck.error };
  }

  const pcbBom = await __take('pcb', 'getBomFile', () =>
    __manufactureFile(() => eda.pcb_ManufactureData.getBomFile('live-pcb-bom', 'csv'), 'PCB BOM')
  );
  __pcb.bom = pcbBom.ok ? pcbBom : { ok: false, error: pcbBom.error };
  const pcbNet = await __take('pcb', 'getNetlistFile', () =>
    __manufactureFile(() => eda.pcb_ManufactureData.getNetlistFile('live-pcb-net', 'JLCEDA'), 'PCB 网表')
  );
  __pcb.netlist = pcbNet.ok ? pcbNet : { ok: false, error: pcbNet.error };
} else {
  const message = '工程中没有可读取的 PCB 文档';
  __pcb.ratlines = { ok: false, error: message };
  __pcb.drc = { ok: false, error: message };
  __pcb.dfmAvailability = { ok: false, error: message };
  __pcb.bom = { ok: false, error: message };
  __pcb.netlist = { ok: false, error: message };
}

return {
  ready: __ready,
  sections: __sections,
  collectionRetries: __collectionRetries,
  collectionStatus: __collectionStatus,
  elapsedMs: Date.now() - __started,
  projectInfo: __projectInfoResult.ok ? __clean(__projectInfoResult.value, 0) : null,
  schematic: __schematic,
  pcb: __pcb
};
`;

function titleValue(titleBlock, key) {
  const entry = titleBlock && titleBlock[key];
  if (entry && typeof entry === 'object') return common.finite(entry.value);
  return common.finite(entry);
}

function pageGeometry(page) {
  const titleBlock = page.titleBlockData || {};
  const width = titleValue(titleBlock, 'Width');
  const height = titleValue(titleBlock, 'Height');
  if (width !== null && height !== null && width > 0 && height > 0) {
    return {
      source: 'titleBlockData',
      minX: 0,
      minY: 0,
      maxX: width,
      maxY: height,
      width,
      height
    };
  }
  return null;
}

// 标题栏固定障碍几何：只有真实 API 结构、经校验的显式 BBox 或经黄金夹具校准且显式启用的内嵌模板推导才能标记 ready；
// 禁止把 titleBlockData.Width/Height 页面外框或硬编码 A4 猜测当作标题栏区域。
function titleBlockGeometryInfo(page) {
  const source = page || {};
  const provided = source.titleBlockGeometry && typeof source.titleBlockGeometry === 'object'
    ? source.titleBlockGeometry
    : null;
  if (provided && typeof provided.status === 'string') {
    const box = common.normalizeBox(provided.box || provided.titleBlockBox);
    const reliable = provided.reliable === true && box && box.width > 0 && box.height > 0;
    let status = 'manual';
    if (provided.status === 'not_applicable') status = 'not_applicable';
    else if (reliable) status = 'ready';
    else if (provided.status === 'blocked') status = 'blocked';
    return {
      titleBlockGeometry: Object.assign({}, provided, {
        box: status === 'ready' ? box : null,
        source: common.text(provided.source) || (status === 'not_applicable' ? 'not_applicable' : 'unresolved'),
        reliable: status === 'ready',
        derivation: common.text(provided.derivation) || (status === 'not_applicable'
          ? '页面 showTitleBlock=false，未启用标题栏。'
          : status === 'blocked'
            ? '标题栏几何来源校验失败，已阻塞。'
            : '标题栏几何不可用，需人工确认。')
      }),
      titleBlockAvoidanceStatus: status
    };
  }
  if (source.showTitleBlock !== true) {
    return {
      titleBlockGeometry: {
        box: null,
        source: 'not_applicable',
        reliable: false,
        derivation: '页面 showTitleBlock=false，未启用标题栏。'
      },
      titleBlockAvoidanceStatus: 'not_applicable'
    };
  }
  if (provided && provided.reliable === true) {
    const box = common.normalizeBox(provided.box);
    if (box && box.width > 0 && box.height > 0) {
      return {
        titleBlockGeometry: {
          box,
          source: common.text(provided.source) || 'explicit-page-box',
          reliable: true,
          derivation: common.text(provided.derivation) || '页面提供了可验证的标题栏 BBox。'
        },
        titleBlockAvoidanceStatus: 'ready'
      };
    }
  }
  return {
    titleBlockGeometry: {
      box: null,
      source: 'unresolved',
      reliable: false,
      derivation: '实时 CLI 的 getAllSchematicPagesInfo/getSchematicPageInfo 仅暴露 showTitleBlock 与 titleBlockData 字段，未返回标题栏或图框 BBox；不得由 Width/Height 或硬编码模板尺寸猜测。'
    },
    titleBlockAvoidanceStatus: 'manual'
  };
}

function rectangleFallbackBox(item) {
  if (!item || typeof item !== 'object') return null;
  const x = Number(item.TopLeftX !== undefined ? item.TopLeftX : item.X);
  const y = Number(item.TopLeftY !== undefined ? item.TopLeftY : item.Y);
  const width = Number(item.Width);
  const height = Number(item.Height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return common.normalizeBox({
    minX: x,
    minY: y,
    maxX: x + width,
    maxY: y + height
  });
}

function normalizePathRecord(item) {
  if (!item || typeof item !== 'object') return item;
  return Object.assign({}, item, {
    BBox: common.normalizeBox(item.BBox),
    centerlineBBox: common.normalizeBox(item.centerlineBBox),
    localBBox: common.normalizeBox(item.localBBox),
    localCenterlineBBox: common.normalizeBox(item.localCenterlineBBox)
  });
}

function collectionReadHealthy(status) {
  return !!(status && status.ok === true);
}

function normalizeSchematic(raw) {
  const source = raw || {};
  const pages = Array.isArray(source.pages) ? source.pages : [];
  const normalizedPages = pages.map((page) => {
    const rectangles = (Array.isArray(page.rectangles) ? page.rectangles : []).map((item) => {
      const box = common.normalizeBox(item && item.BBox);
      const fallback = box || rectangleFallbackBox(item);
      return Object.assign({}, item, { BBox: fallback });
    });
    const polygons = (Array.isArray(page.polygons) ? page.polygons : []).map(normalizePathRecord);
    const titleBlockInfo = titleBlockGeometryInfo(page);
    return Object.assign({}, page, {
      geometry: pageGeometry(page),
      titleBlockGeometry: titleBlockInfo.titleBlockGeometry,
      titleBlockAvoidanceStatus: titleBlockInfo.titleBlockAvoidanceStatus,
      rectangles,
      polygons
    });
  });
  const pageRectangles = normalizedPages.flatMap((page) => page.rectangles || []);
  const topRectangleSource = Array.isArray(source.rectangles) && source.rectangles.length
    ? source.rectangles
    : pageRectangles;
  const topRectangles = topRectangleSource.map((item) => {
    const box = common.normalizeBox(item && item.BBox);
    return Object.assign({}, item, { BBox: box || rectangleFallbackBox(item) });
  });
  const pagePolygons = normalizedPages.flatMap((page) => page.polygons || []);
  const topPolygonSource = Array.isArray(source.polygons) && source.polygons.length
    ? source.polygons
    : pagePolygons;
  const topPolygons = topPolygonSource.map(normalizePathRecord);
  return {
    schematics: Array.isArray(source.schematics) ? source.schematics : [],
    pages: normalizedPages,
    components: Array.isArray(source.components) ? source.components : [],
    componentPins: source.componentPins || {},
    wires: Array.isArray(source.wires) ? source.wires : [],
    attributes: Array.isArray(source.attributes) ? source.attributes : [],
    texts: Array.isArray(source.texts) ? source.texts : [],
    rectangles: topRectangles,
    polygons: topPolygons,
    collectionStatus: source.collectionStatus || {},
    erc: common.normalizeErc(source.erc),
    bom: source.bom && source.bom.ok
      ? common.parseBomPayload(source.bom.value)
      : {
        ok: false,
        status: source.bom && source.bom.error && /没有可读取/.test(source.bom.error) ? 'not_applicable' : 'blocked',
        error: source.bom && source.bom.error || '原理图 BOM 未读取',
        rows: [],
        headers: [],
        rowCount: 0
      },
    netlist: source.netlist && source.netlist.ok
      ? common.parseNetlistPayload(source.netlist.value)
      : {
        ok: false,
        status: source.netlist && source.netlist.error && /没有可读取/.test(source.netlist.error) ? 'not_applicable' : 'blocked',
        error: source.netlist && source.netlist.error || '原理图网表未读取',
        components: [],
        nets: {},
        stats: { components: 0, pins: 0, nets: 0 }
      }
  };
}

function normalizePcb(raw) {
  const source = raw || {};
  const attributes = Array.isArray(source.attributes) ? source.attributes : [];
  const designators = Array.isArray(source.designators) && source.designators.length
    ? source.designators
    : attributes.filter((item) => item && item.Key === 'Designator');
  const silkLayers = new Set([3, 4]);
  const countOnSilk = (name) => (Array.isArray(source[name]) ? source[name] : [])
    .filter((item) => silkLayers.has(common.finite(item && item.Layer))).length;
  const footprintSources = (Array.isArray(source.footprintSources) ? source.footprintSources : []).map((item) => {
    if (!item || typeof item !== 'object') return item;
    return Object.assign({}, item, {
      records: (Array.isArray(item.records) ? item.records : []).map(normalizePathRecord)
    });
  });
  const builtinSilk = (Array.isArray(source.builtinSilk) ? source.builtinSilk : []).map(normalizePathRecord);
  const collectionStatus = source.collectionStatus || {};
  const base = {
    pcbs: Array.isArray(source.pcbs) ? source.pcbs : [],
    components: Array.isArray(source.components) ? source.components : [],
    componentPins: source.componentPins || {},
    footprintSources,
    builtinSilk,
    pads: Array.isArray(source.pads) ? source.pads : [],
    lines: Array.isArray(source.lines) ? source.lines : [],
    vias: Array.isArray(source.vias) ? source.vias : [],
    pours: Array.isArray(source.pours) ? source.pours : [],
    poured: Array.isArray(source.poured) ? source.poured : [],
    strings: Array.isArray(source.strings) ? source.strings : [],
    attributes,
    designators,
    polylines: Array.isArray(source.polylines) ? source.polylines : [],
    arcs: Array.isArray(source.arcs) ? source.arcs : [],
    fills: Array.isArray(source.fills) ? source.fills : [],
    regions: Array.isArray(source.regions) ? source.regions : [],
    nets: Array.isArray(source.nets) ? source.nets : []
  };
  const designatorLayerCounts = {};
  for (const item of designators) {
    const key = String(common.finite(item && item.Layer) ?? 'unknown');
    designatorLayerCounts[key] = (designatorLayerCounts[key] || 0) + 1;
  }
  const silkCollectionNames = ['pcbs', 'components', 'attributes', 'strings', 'lines', 'polylines', 'arcs', 'fills', 'regions'];
  const failedSilkCollections = silkCollectionNames.filter((name) => !collectionReadHealthy(collectionStatus[name]));
  const sourceReadFailureCount = footprintSources.filter((item) => !item || item.ok !== true).length;
  const missingFootprintComponentCount = base.components.filter((component) =>
    !component || !component.Footprint || !component.Footprint.uuid
  ).length;
  const nonTopComponentCount = base.components.filter((component) => common.finite(component && component.Layer) !== 1).length;
  const unverifiedTransformCount = builtinSilk.filter((item) => item && item.transformVerified !== true).length;
  const unresolvedOperationCount = builtinSilk.reduce(
    (sum, item) => sum + (Array.isArray(item && item.unresolvedOperations) ? item.unresolvedOperations.length : 0),
    0
  );
  const incompleteRecordCount = builtinSilk.filter((item) => !item || item.complete !== true).length;
  const missingBBoxCount = builtinSilk.filter((item) => !item || !item.BBox).length;
  const sourceParseIssueCount = footprintSources.reduce(
    (sum, item) => sum + (item && Number.isFinite(Number(item.parseIssueCount)) ? Number(item.parseIssueCount) : 0),
    0
  );
  const sourceMissingBBoxCount = footprintSources.reduce(
    (sum, item) => sum + (item && Number.isFinite(Number(item.missingBBoxCount)) ? Number(item.missingBBoxCount) : 0),
    0
  );
  const unsupportedSilkRecordCount = footprintSources.reduce(
    (sum, item) => sum + (item && Number.isFinite(Number(item.unsupportedSilkRecordCount))
      ? Number(item.unsupportedSilkRecordCount)
      : 0),
    0
  );
  const silkRecordTypeCounts = {};
  for (const item of footprintSources) {
    for (const [key, count] of Object.entries(item && item.silkRecordTypeCounts || {})) {
      silkRecordTypeCounts[key] = (silkRecordTypeCounts[key] || 0) + (Number(count) || 0);
    }
  }
  const rawBuiltinSummary = source.builtinSilkSummary || {};
  const qualifiedBuiltinSilkCount = builtinSilk.filter((item) => item
    && item.transformVerified === true
    && item.componentLayer === 1
    && (item.layer === 3 || item.layer === 4)).length;
  const builtinSilkSummary = Object.assign({
    componentCount: base.components.length,
    topComponentCount: base.components.length - nonTopComponentCount,
    nonTopComponentCount,
    missingFootprintComponentCount,
    expandedRecordCount: builtinSilk.length,
    builtinSilkCount: builtinSilk.length,
    qualifiedBuiltinSilkCount,
    unqualifiedBuiltinSilkCount: builtinSilk.length - qualifiedBuiltinSilkCount,
    topVerifiedCount: builtinSilk.filter((item) => item && item.transformVerified === true).length,
    unverifiedTransformCount,
    unresolvedOperationCount,
    incompleteRecordCount,
    missingBBoxCount,
    silkRecordTypeCounts,
    unsupportedSilkRecordCount,
    layerCounts: {},
    collectionStatus: Object.fromEntries(silkCollectionNames.map((name) => [name, collectionStatus[name] || null])),
    failedCollections: failedSilkCollections
  }, rawBuiltinSummary, {
    builtinSilkCount: builtinSilk.length,
    qualifiedBuiltinSilkCount,
    unqualifiedBuiltinSilkCount: builtinSilk.length - qualifiedBuiltinSilkCount,
    unverifiedTransformCount,
    unresolvedOperationCount,
    incompleteRecordCount,
    missingBBoxCount,
    silkRecordTypeCounts,
    unsupportedSilkRecordCount,
    failedCollections: failedSilkCollections
  });
  const footprintSourceStatus = Object.assign({
    ok: sourceReadFailureCount === 0 && missingFootprintComponentCount === 0,
    sourceCount: footprintSources.length,
    readSuccessCount: footprintSources.length - sourceReadFailureCount,
    readFailureCount: sourceReadFailureCount,
    missingFootprintComponentCount,
    totalPolyCount: footprintSources.reduce((sum, item) => sum + (Number(item && item.totalPolyCount) || 0), 0),
    silkPolyCount: footprintSources.reduce((sum, item) => sum + (Number(item && item.silkPolyCount) || 0), 0),
    silkRecordTypeCounts,
    unsupportedSilkRecordCount,
    parseIssueCount: sourceParseIssueCount,
    missingBBoxCount: sourceMissingBBoxCount,
    failedCollections: failedSilkCollections
  }, source.footprintSourceStatus || {}, {
    readFailureCount: sourceReadFailureCount,
    missingFootprintComponentCount,
    silkRecordTypeCounts,
    unsupportedSilkRecordCount,
    parseIssueCount: sourceParseIssueCount,
    missingBBoxCount: sourceMissingBBoxCount,
    failedCollections: failedSilkCollections
  });
  const coverageComplete = failedSilkCollections.length === 0
    && missingFootprintComponentCount === 0
    && sourceReadFailureCount === 0
    && sourceParseIssueCount === 0
    && sourceMissingBBoxCount === 0
    && unsupportedSilkRecordCount === 0
    && unverifiedTransformCount === 0
    && unresolvedOperationCount === 0
    && incompleteRecordCount === 0
    && missingBBoxCount === 0;
  builtinSilkSummary.complete = coverageComplete;
  footprintSourceStatus.complete = coverageComplete;
  const coverageProblems = [];
  if (failedSilkCollections.length) coverageProblems.push(`丝印相关集合读取异常: ${failedSilkCollections.join(', ')}`);
  if (missingFootprintComponentCount) coverageProblems.push(`${missingFootprintComponentCount} 个器件缺少可读取的封装信息`);
  if (sourceReadFailureCount) coverageProblems.push(`${sourceReadFailureCount} 个唯一封装源码读取失败`);
  if (sourceParseIssueCount) coverageProblems.push(`${sourceParseIssueCount} 条封装丝印路径解析不完整`);
  if (sourceMissingBBoxCount) coverageProblems.push(`${sourceMissingBBoxCount} 条封装源码路径缺少局部包围盒`);
  if (unsupportedSilkRecordCount) coverageProblems.push(`${unsupportedSilkRecordCount} 条封装 3/4 层丝印记录类型尚不支持`);
  if (unverifiedTransformCount) coverageProblems.push(`${unverifiedTransformCount} 条封装内建丝印实例的板级变换未验证`);
  if (unresolvedOperationCount) coverageProblems.push(`${unresolvedOperationCount} 个封装丝印路径操作尚未解析`);
  if (incompleteRecordCount) coverageProblems.push(`${incompleteRecordCount} 条封装内建丝印记录不完整`);
  if (missingBBoxCount) coverageProblems.push(`${missingBBoxCount} 条封装内建丝印记录缺少板级包围盒`);
  const coverageReason = coverageProblems.length
    ? coverageProblems.join('；') + '。'
    : '已按唯一封装读取源码，并完整展开、变换和校验 3/4 层 POLY 内建丝印；Footprint/Designator 属性由 PCB 属性集合另行覆盖。';
  return Object.assign(base, {
    boardBounds: common.extractBoardBounds(base),
    footprintSourceStatus,
    builtinSilkSummary,
    collectionStatus,
    silkCoverage: {
      complete: coverageComplete,
      scope: '板级 3/4 层字符串、属性图元、可枚举板级图元与封装源码展开的 3/4 层 POLY 内建丝印',
      reason: coverageReason,
      designatorCount: designators.length,
      visibleDesignatorCount: designators.filter((item) => item && item.ValueVisible === true).length,
      designatorLayerCounts,
      boardStringCount: base.strings.length,
      builtinSilkRecordCount: builtinSilk.length,
      silkRecordTypeCounts,
      unsupportedSilkRecordCount,
      footprintSourceStatus,
      builtinSilkSummary,
      enumerableSilkGeometry: {
        lines: countOnSilk('lines'),
        polylines: countOnSilk('polylines'),
        arcs: countOnSilk('arcs'),
        fills: countOnSilk('fills'),
        regions: countOnSilk('regions')
      }
    },
    ratlines: common.normalizeRatlines(source.ratlines),
    drc: common.normalizeDrc(source.drc),
    dfm: common.normalizeDfm(source.dfmAvailability, source.dfmCheck),
    bom: source.bom && source.bom.ok
      ? common.parseBomPayload(source.bom.value)
      : {
        ok: false,
        status: source.bom && source.bom.error && /没有可读取/.test(source.bom.error) ? 'not_applicable' : 'blocked',
        error: source.bom && source.bom.error || 'PCB BOM 未读取',
        rows: [],
        headers: [],
        rowCount: 0
      },
    netlist: source.netlist && source.netlist.ok
      ? common.parseNetlistPayload(source.netlist.value)
      : {
        ok: false,
        status: source.netlist && source.netlist.error && /没有可读取/.test(source.netlist.error) ? 'not_applicable' : 'blocked',
        error: source.netlist && source.netlist.error || 'PCB 网表未读取',
        components: [],
        nets: {},
        stats: { components: 0, pins: 0, nets: 0 }
      }
  });
}

function captureSnapshot(options) {
  const o = options || {};
  if (!o.projectInfo) throw new Error('captureSnapshot 缺少 projectInfo');
  if (!o.cliInfo) throw new Error('captureSnapshot 缺少 cliInfo');
  const startedAt = new Date();
  let session = null;
  let sessionContext = null;
  let raw;
  let invocationError = null;
  try {
    jlc.withProjectSession(o.cliInfo, o.projectInfo, (context) => {
      sessionContext = context;
      raw = jlc.invoke(o.cliInfo, context.sessionId, LIVE_COLLECTOR, {
        args: { projectPath: o.projectInfo.projectIndex },
        timeout: o.timeout || 360000
      });
    }, {
      forceNew: o.forceNew !== false,
      serverTimeout: o.serverTimeout || 90000
    });
  } catch (error) {
    invocationError = jlc.errorText(error);
  }
  if (sessionContext) {
    session = {
      sessionId: sessionContext.sessionId,
      owned: sessionContext.owned,
      reused: sessionContext.reused,
      origin: sessionContext.origin,
      forceNewRequested: o.forceNew !== false,
      closed: sessionContext.closed,
      closeResult: sessionContext.closeResult
    };
  }
  if (invocationError) {
    const error = new Error(`实时采集失败: ${invocationError}`);
    error.session = session;
    throw error;
  }

  const finishedAt = new Date();
  const projectInfo = raw.projectInfo || null;
  const schematicItems = raw.schematic && raw.schematic.schematics || [];
  const pcbItems = raw.pcb && raw.pcb.pcbs || [];
  const projectId = projectInfo
    && (projectInfo.uuid || projectInfo.projectId || projectInfo.id || projectInfo.projectUuid)
    || (schematicItems.find((item) => item && item.parentProjectUuid) || {}).parentProjectUuid
    || (pcbItems.find((item) => item && item.parentProjectUuid) || {}).parentProjectUuid
    || null;
  const normalizedSchematic = normalizeSchematic(raw.schematic);
  const titleBlockContext = o.titleBlockGeometryContext || {};
  titleBlockGeometry.enrichSchematic(normalizedSchematic, {
    projectRoot: o.projectInfo.projectRoot,
    projectId,
    projectName: o.projectInfo.name,
    explicitRecords: titleBlockContext.explicitRecords || [],
    explicitDefaults: titleBlockContext.explicitDefaults || {},
    explicitFilePath: titleBlockContext.explicitFilePath || null,
    calibration: titleBlockContext.calibration || null,
    calibrationFilePath: titleBlockContext.calibrationFilePath || null,
    modelSelectedConvention: titleBlockContext.modelSelectedConvention || null,
    enableTemplateDerivation: o.enableTitleBlockTemplateDerivation === true
  });
  // 2027-01-01：只读解析 pcb/*.epcb2 的层定义/层叠物理参数/规则模板，作为层叠结构识别证据；
  // 解析失败只记录 parsed=false 与缺失项，不改判为 2 层或多层。
  const normalizedPcb = normalizePcb(raw.pcb);
  try {
    const firstPcb = Array.isArray(normalizedPcb.pcbs) && normalizedPcb.pcbs[0]
      ? normalizedPcb.pcbs[0]
      : null;
    normalizedPcb.structure = pcbStructure.collectPcbStructure({
      projectRoot: o.projectInfo.projectRoot,
      pcbUuid: firstPcb && firstPcb.uuid ? firstPcb.uuid : null,
      pcb: normalizedPcb
    });
  } catch (structureError) {
    normalizedPcb.structure = {
      schema: pcbStructure.STRUCTURE_SCHEMA,
      parsed: false,
      error: String(structureError && structureError.message || structureError),
      missingParams: ['PCB 层叠/层定义/规则数据（静态解析失败）']
    };
  }
  return {
    schema: SNAPSHOT_SCHEMA,
    meta: {
      label: o.label || 'snapshot',
      runId: o.runId || null,
      capturedAt: jlc.localIso(startedAt),
      finishedAt: jlc.localIso(finishedAt),
      elapsedMs: raw.elapsedMs,
      project: {
        name: o.projectInfo.name,
        root: o.projectInfo.projectRoot,
        index: o.projectInfo.projectIndex,
        projectId,
        projectIdSource: projectInfo && projectInfo.uuid
          ? 'dmt_Project.getCurrentProjectInfo'
          : projectId ? 'document-item.parentProjectUuid' : null,
        liveInfo: projectInfo
      },
      cli: {
        bin: o.cliInfo.bin,
        version: o.cliInfo.version,
        fullVersion: o.cliInfo.fullVersion
      },
      session,
      ready: raw.ready,
      sections: raw.sections || [],
      collectionRetries: raw.collectionRetries || []
    },
    schematic: normalizedSchematic,
    pcb: normalizedPcb,
    collectionStatus: raw.collectionStatus || {}
  };
}

function main() {
  const parsed = jlc.parseArgs(process.argv.slice(2));
  const projectArg = parsed.args[0];
  if (!projectArg) {
    process.stderr.write('用法: node scripts/snapshot.js <project.eprj3> [--out <snapshot.json>] [--cli <path>]\n');
    process.exitCode = 2;
    return;
  }
  try {
    const cliInfo = jlc.requireCli({ cli: parsed.flags.cli });
    const projectInfo = jlc.projectPaths(projectArg);
    const snapshot = captureSnapshot({
      projectInfo,
      cliInfo,
      label: 'manual-snapshot',
      forceNew: true
    });
    const out = parsed.flags.out
      ? jlc.writeJson(parsed.flags.out, snapshot)
      : path.join(jlc.runDir(projectInfo.name, 'snapshot'), 'snapshot.json');
    if (!parsed.flags.out) jlc.writeJson(out, snapshot);
    process.stdout.write(`${JSON.stringify({
      ok: true,
      out,
      project: snapshot.meta.project,
      summary: common.summarizeSnapshot(snapshot)
    }, null, 2)}\n`);
  } catch (error) {
    jlc.exitWithError('采集实时快照失败', error);
  }
}

if (require.main === module) main();

module.exports = {
  SNAPSHOT_SCHEMA,
  collectRatlinePages,
  captureSnapshot,
  normalizeSchematic,
  normalizePcb,
  pageGeometry,
  titleBlockGeometryInfo
};
