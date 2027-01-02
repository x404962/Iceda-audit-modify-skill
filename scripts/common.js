'use strict';

const fs = require('fs');
const path = require('path');

function round(value, digits) {
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  const factor = 10 ** (digits === undefined ? 3 : digits);
  return Math.round(n * factor) / factor;
}

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function unwrapResult(result) {
  if (!result || typeof result !== 'object') return result;
  if (Object.prototype.hasOwnProperty.call(result, 'value')) return result.value;
  return result;
}

function decodeFilePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, text: '', error: '制造数据文件对象为空' };
  }
  if (!payload.base64) {
    return {
      ok: false,
      text: '',
      name: payload.name || null,
      size: payload.size || null,
      error: '制造数据缺少 base64 内容'
    };
  }
  try {
    const buffer = Buffer.from(payload.base64, 'base64');
    let encoding = 'utf8';
    let start = 0;
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
      start = 3;
    } else if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
      encoding = 'utf16le';
      start = 2;
    } else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
      const swapped = Buffer.from(buffer.subarray(2));
      for (let i = 0; i + 1 < swapped.length; i += 2) {
        const a = swapped[i];
        swapped[i] = swapped[i + 1];
        swapped[i + 1] = a;
      }
      return {
        ok: true,
        text: swapped.toString('utf16le'),
        encoding: 'utf16be',
        name: payload.name || null,
        size: payload.size || buffer.length
      };
    } else {
      // 某些 Windows 导出的小文件没有 BOM，但每两个字节中有一个 NUL。
      let nulEven = 0;
      let nulOdd = 0;
      const sample = Math.min(buffer.length, 200);
      for (let i = 0; i < sample; i += 1) {
        if (buffer[i] === 0) {
          if (i % 2 === 0) nulEven += 1;
          else nulOdd += 1;
        }
      }
      if (nulOdd > sample / 8 && nulOdd > nulEven * 3) encoding = 'utf16le';
    }
    return {
      ok: true,
      text: buffer.subarray(start).toString(encoding),
      encoding,
      name: payload.name || null,
      size: payload.size || buffer.length
    };
  } catch (error) {
    return {
      ok: false,
      text: '',
      name: payload.name || null,
      size: payload.size || null,
      error: String(error && error.message || error)
    };
  }
}

function splitDelimitedLine(line, delimiter) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (ch === delimiter && !quoted) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((cell) => cell.trim());
}

function parseBomPayload(payload) {
  const decoded = decodeFilePayload(payload);
  if (!decoded.ok) {
    return {
      ok: false,
      status: 'blocked',
      error: decoded.error,
      name: decoded.name || null,
      size: decoded.size || null,
      rows: [],
      headers: [],
      rowCount: 0
    };
  }
  const raw = decoded.text.replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (!lines.length) {
    return {
      ok: false,
      status: 'unknown',
      error: 'BOM 文件为空',
      name: decoded.name || null,
      size: decoded.size || null,
      encoding: decoded.encoding,
      rows: [],
      headers: [],
      rowCount: 0
    };
  }
  const delimiter = lines[0].includes('\t') ? '\t' : ',';
  const headers = splitDelimitedLine(lines[0], delimiter);
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitDelimitedLine(lines[i], delimiter);
    if (!cells.some(Boolean)) continue;
    const row = {};
    for (let j = 0; j < headers.length; j += 1) {
      row[headers[j] || `Column${j + 1}`] = cells[j] === undefined ? '' : cells[j];
    }
    rows.push(row);
  }
  return {
    ok: true,
    status: 'ok',
    name: decoded.name || null,
    size: decoded.size || null,
    encoding: decoded.encoding,
    delimiter: delimiter === '\t' ? 'tab' : 'comma',
    headers,
    rows,
    rowCount: rows.length,
    textLength: raw.length
  };
}

function parseNetlistPayload(payload) {
  const decoded = decodeFilePayload(payload);
  if (!decoded.ok) {
    return {
      ok: false,
      status: 'blocked',
      error: decoded.error,
      name: decoded.name || null,
      size: decoded.size || null,
      components: [],
      nets: {},
      stats: { components: 0, pins: 0, nets: 0 }
    };
  }
  let raw;
  try {
    raw = JSON.parse(decoded.text.replace(/^\uFEFF/, ''));
  } catch (error) {
    return {
      ok: false,
      status: 'unknown',
      error: `网表 JSON 解析失败: ${String(error && error.message || error)}`,
      name: decoded.name || null,
      size: decoded.size || null,
      encoding: decoded.encoding,
      components: [],
      nets: {},
      stats: { components: 0, pins: 0, nets: 0 }
    };
  }

  const components = [];
  const byRef = new Map();
  const nets = new Map();
  for (const [uid, component] of Object.entries(raw.components || {})) {
    const props = component && component.props || {};
    const ref = text(props.Designator);
    if (!ref) continue;
    let row = byRef.get(ref);
    if (!row) {
      row = {
        uid,
        ref,
        name: text(props.Name || props.Comment),
        device: text(props.DeviceName || props['LCSC Part Name']),
        footprint: text(props.FootprintName || props['Supplier Footprint']),
        manufacturerPart: text(props['Manufacturer Part']),
        supplierPart: text(props['Supplier Part']),
        pins: {}
      };
      byRef.set(ref, row);
      components.push(row);
    }
    for (const [pinNumber, pin] of Object.entries(component.pinInfoMap || {})) {
      const net = text(pin && pin.net);
      row.pins[String(pinNumber)] = net;
      if (!net) continue;
      if (!nets.has(net)) nets.set(net, []);
      nets.get(net).push(`${ref}.${pinNumber}`);
    }
  }

  components.sort((a, b) => refKey(a.ref).localeCompare(refKey(b.ref), 'en', { numeric: true }));
  const netOut = {};
  for (const name of [...nets.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    netOut[name] = nets.get(name).sort((a, b) => refKey(a).localeCompare(refKey(b), 'en', { numeric: true }));
  }
  const pinCount = components.reduce((sum, component) => sum + Object.keys(component.pins).length, 0);
  return {
    ok: true,
    status: 'ok',
    name: decoded.name || null,
    size: decoded.size || null,
    encoding: decoded.encoding,
    version: raw.version || null,
    projectId: raw.projectId || null,
    components,
    nets: netOut,
    stats: {
      components: components.length,
      pins: pinCount,
      nets: Object.keys(netOut).length
    }
  };
}

function refKey(value) {
  const s = text(value);
  const m = /^([A-Za-z_]+)(\d+)/.exec(s);
  if (!m) return s;
  return `${m[1].padStart(8, '0')}${String(Number(m[2])).padStart(8, '0')}${s}`;
}

function normalizeErc(result) {
  if (!result || typeof result !== 'object') {
    return {
      status: 'unknown',
      passed: null,
      counts: { fatalError: null, error: null, warn: null, other: null, total: null },
      violations: [],
      error: '未取得 ERC 结果'
    };
  }
  if (result.ok === false) {
    return {
      status: 'blocked',
      passed: null,
      counts: { fatalError: null, error: null, warn: null, other: null, total: null },
      violations: [],
      error: result.error && (result.error.message || result.error) || 'ERC 调用失败'
    };
  }
  const value = unwrapResult(result);
  if (value === null || value === undefined) {
    return {
      status: 'unknown',
      passed: null,
      counts: { fatalError: null, error: null, warn: null, other: null, total: null },
      violations: [],
      error: 'ERC 返回空值'
    };
  }
  if (typeof value === 'boolean') {
    return {
      status: value ? 'passed' : 'failed',
      passed: value,
      counts: value
        ? { fatalError: 0, error: 0, warn: 0, other: 0, total: 0 }
        : { fatalError: 0, error: 1, warn: 0, other: 0, total: 1 },
      violations: [],
      error: value ? null : 'ERC 返回 false，未提供明细'
    };
  }

  let list = null;
  if (Array.isArray(value)) list = value;
  else if (Array.isArray(value.violations)) list = value.violations;
  else if (Array.isArray(value.items)) list = value.items;
  else if (Array.isArray(value.errors)) list = value.errors;

  if (!list && typeof value.passed === 'boolean') {
    return {
      status: value.passed ? 'passed' : 'failed',
      passed: value.passed,
      counts: value.counts || { fatalError: null, error: null, warn: null, other: null, total: null },
      violations: [],
      error: value.error || null
    };
  }
  if (!list) {
    return {
      status: 'unknown',
      passed: null,
      counts: { fatalError: null, error: null, warn: null, other: null, total: null },
      violations: [],
      error: 'ERC 返回结构未知'
    };
  }

  const counts = { fatalError: 0, error: 0, warn: 0, other: 0, total: list.length };
  const violations = [];
  for (const raw of list) {
    if (typeof raw === 'string') {
      counts.error += 1;
      violations.push({ type: 'error', rule: null, net: null, primitives: [], message: raw });
      continue;
    }
    const type = text(raw && raw.type) || 'error';
    if (type === 'fatalError') counts.fatalError += 1;
    else if (type === 'error') counts.error += 1;
    else if (type === 'warn' || type === 'warning') counts.warn += 1;
    else counts.other += 1;
    violations.push({
      type,
      rule: text(raw && (raw.rule || raw.code)) || null,
      net: text(raw && raw.net) || null,
      message: text(raw && raw.message) || null,
      primitives: Array.isArray(raw && raw.primitives)
        ? raw.primitives.map((primitive) => ({
          name: text(primitive && primitive.name) || null,
          designator: text(primitive && primitive.designator) || null,
          sheet: text(primitive && primitive.sheet) || null,
          id: text(primitive && (primitive.primitiveId || primitive.id)) || null
        }))
        : []
    });
  }
  const passed = counts.fatalError === 0 && counts.error === 0;
  return {
    status: passed ? (counts.warn || counts.other ? 'warning' : 'passed') : 'failed',
    passed,
    counts,
    violations,
    rawCount: list.length,
    error: null
  };
}

function normalizeDrc(result) {
  if (!result || typeof result !== 'object') {
    return {
      status: 'unknown',
      passed: null,
      state: null,
      totalCount: null,
      failedItems: null,
      groups: [],
      violations: [],
      error: '未取得 DRC 结果'
    };
  }
  if (result.ok === false) {
    return {
      status: 'blocked',
      passed: null,
      state: null,
      totalCount: null,
      failedItems: null,
      groups: [],
      violations: [],
      error: result.error && (result.error.message || result.error) || 'DRC 调用失败'
    };
  }
  const value = unwrapResult(result);
  if (!value || typeof value !== 'object') {
    return {
      status: 'unknown',
      passed: null,
      state: null,
      totalCount: null,
      failedItems: null,
      groups: [],
      violations: [],
      error: 'DRC 返回空值或结构未知'
    };
  }
  const state = text(value.state) || null;
  const totalCount = finite(value.totalCount);
  const failedItems = finite(value.failedItems);
  const groups = Array.isArray(value.groups)
    ? value.groups.map((group) => ({
      name: text(group && group.name) || '未命名规则组',
      count: finite(group && group.count)
    }))
    : [];
  const violations = Array.isArray(value.violations) ? value.violations : [];
  let passed = null;
  if (state === 'passed' && totalCount === 0) passed = true;
  else if (state === 'failed' || (totalCount !== null && totalCount > 0)) passed = false;
  else if (groups.length > 0 && groups.every((group) => group.count === 0)) passed = true;
  return {
    status: passed === true ? 'passed' : passed === false ? 'failed' : 'unknown',
    passed,
    state,
    totalCount,
    failedItems,
    groups,
    violations,
    error: passed === null ? 'DRC 返回结构未知' : null
  };
}

function normalizeDfm(availabilityResult, checkResult) {
  if (!availabilityResult || availabilityResult.ok === false) {
    return {
      status: 'blocked',
      available: null,
      reason: null,
      buildType: null,
      checked: false,
      value: null,
      error: availabilityResult && availabilityResult.error && (availabilityResult.error.message || availabilityResult.error)
        || '未取得 DFM 可用性'
    };
  }
  const availability = unwrapResult(availabilityResult);
  if (!availability || typeof availability !== 'object') {
    return {
      status: 'unknown',
      available: null,
      reason: null,
      buildType: null,
      checked: false,
      value: null,
      error: 'DFM 可用性结构未知'
    };
  }
  const base = {
    available: availability.available === true,
    reason: text(availability.reason) || null,
    buildType: text(availability.buildType) || null,
    checked: false,
    value: null,
    error: null
  };
  if (!base.available) {
    return Object.assign({}, base, {
      status: 'blocked',
      error: `DFM 不可用${base.reason ? `: ${base.reason}` : ''}`
    });
  }
  if (!checkResult) {
    return Object.assign({}, base, {
      status: 'unknown',
      error: 'DFM 可用但未执行检查'
    });
  }
  if (checkResult.ok === false) {
    return Object.assign({}, base, {
      status: 'blocked',
      checked: true,
      error: checkResult.error && (checkResult.error.message || checkResult.error) || 'DFM 检查失败'
    });
  }
  const value = unwrapResult(checkResult);
  const passed = value === true
    || (value && typeof value === 'object' && (
      value.passed === true
      || value.state === 'passed'
      || finite(value.totalCount) === 0
    ));
  const failed = value === false
    || (value && typeof value === 'object' && (
      value.passed === false
      || value.state === 'failed'
      || (finite(value.totalCount) !== null && finite(value.totalCount) > 0)
    ));
  return Object.assign({}, base, {
    status: passed ? 'passed' : failed ? 'failed' : 'unknown',
    checked: true,
    value,
    error: passed || failed ? null : 'DFM 返回结构未知'
  });
}

function normalizeRatlines(result) {
  if (!result || result.ok === false) {
    return {
      status: 'blocked',
      completed: false,
      total: null,
      itemCount: 0,
      items: [],
      error: result && result.error && (result.error.message || result.error) || '未取得飞线数据'
    };
  }
  const value = unwrapResult(result);
  if (!value || typeof value !== 'object') {
    return {
      status: 'unknown',
      completed: false,
      total: null,
      itemCount: 0,
      items: [],
      error: '飞线返回结构未知'
    };
  }
  const items = Array.isArray(value.items) ? value.items : [];
  const total = finite(value.total);
  const completed = value.hasMore !== true;
  let status = 'unknown';
  if (completed) {
    if (total === 0 || (total === null && items.length === 0)) status = 'passed';
    else if ((total !== null && total > 0) || items.length > 0) status = 'warning';
  }
  return {
    status,
    completed,
    total,
    itemCount: items.length,
    items,
    error: completed ? null : '飞线分页未完整读取'
  };
}

function polygonSource(value, depth) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object' || (depth || 0) > 3) return null;
  const keys = ['polygon', 'Polygon', 'Line', 'line', 'Points', 'points', 'path', 'Path'];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const source = polygonSource(value[key], (depth || 0) + 1);
    if (source) return source;
  }
  return null;
}

function pointFromValue(value) {
  if (Array.isArray(value)) {
    const x = finite(value[0]);
    const y = finite(value[1]);
    return x === null || y === null ? null : [x, y];
  }
  if (!value || typeof value !== 'object') return null;
  const x = finite(value.x !== undefined ? value.x : value.X);
  const y = finite(value.y !== undefined ? value.y : value.Y);
  return x === null || y === null ? null : [x, y];
}

// 2027-01-01：支持嘉立创 EDA 圆角矩形源语法 ['R', leftX, topY, width, height, rotation, radius]
// （实测坐标语义：x=左边界、y=上边界 maxY、height 向下；圆角半径 radius）。
// rotation（source[5]）语义未经 EDA 探针单独验证：skill 自身恒写 0，得到精确轴对齐结果；
// 若外部写入非 0 旋转 R 源，这里按“矩形中心旋转”生成近似顶点（仅用于包围盒/内容分析，可能不是 EDA 精确轮廓）。
function roundedRectPathPoints(source) {
  if (!Array.isArray(source) || source.length < 7) return null;
  if (!/^R$/i.test(text(source[0]))) return null;
  const left = finite(source[1]);
  const top = finite(source[2]);
  const width = finite(source[3]);
  const height = finite(source[4]);
  const radiusRaw = finite(source[6]);
  const rotationRaw = finite(source[5]);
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

function polygonPoints(polygon) {
  const source = polygonSource(polygon);
  if (!Array.isArray(source) || source.length < 2) return [];

  const rounded = roundedRectPathPoints(source);
  if (rounded) return rounded;

  if (source.some((item) => typeof item === 'string')) {
    return parsePolyPath(source).points;
  }

  return coordinateOnlyPathPoints(source);
}

function clonePlainValue(value) {
  if (Array.isArray(value)) return value.map(clonePlainValue);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = clonePlainValue(item);
  return out;
}

function coordinateOnlyPathPoints(source) {
  if (!Array.isArray(source) || source.length < 2) return [];
  if (source.every((item) => finite(item) !== null)) {
    if (source.length % 2 !== 0) return [];
    const points = [];
    for (let index = 0; index + 1 < source.length; index += 2) {
      points.push([Number(source[index]), Number(source[index + 1])]);
    }
    return points;
  }
  if (source.every((item) => pointFromValue(item))) {
    return source.map(pointFromValue);
  }
  return [];
}

function segmentsFromPoints(points, closed) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const ring = closed
    && points.length >= 4
    && isPolygonClosed(points)
    ? points.slice(0, -1)
    : points.slice();
  if (ring.length < 2) return [];
  const segments = [];
  for (let index = 0; index < ring.length - 1; index += 1) {
    const start = ring[index];
    const end = ring[index + 1];
    if (Math.abs(start[0] - end[0]) <= 0.01 && Math.abs(start[1] - end[1]) <= 0.01) continue;
    segments.push({
      startX: start[0],
      startY: start[1],
      endX: end[0],
      endY: end[1],
      start: start.slice(),
      end: end.slice()
    });
  }
  if (closed && ring.length >= 3) {
    const start = ring[ring.length - 1];
    const end = ring[0];
    if (Math.abs(start[0] - end[0]) > 0.01 || Math.abs(start[1] - end[1]) > 0.01) {
      segments.push({
        startX: start[0],
        startY: start[1],
        endX: end[0],
        endY: end[1],
        start: start.slice(),
        end: end.slice()
      });
    }
  }
  return segments;
}

function isPolygonClosed(points, tolerance) {
  if (!Array.isArray(points) || points.length < 2) return false;
  const first = pointFromValue(points[0]);
  const last = pointFromValue(points[points.length - 1]);
  if (!first || !last) return false;
  const eps = tolerance === undefined ? 0.01 : Math.abs(Number(tolerance) || 0);
  return Math.abs(first[0] - last[0]) <= eps && Math.abs(first[1] - last[1]) <= eps;
}

function pointInPolygon(x, y, polygon, tolerance) {
  const px = finite(x);
  const py = finite(y);
  if (px === null || py === null) return false;
  const points = Array.isArray(polygon) && polygon.every((item) => Array.isArray(item))
    ? polygon
    : polygonPoints(polygon);
  if (points.length < 3) return false;
  const eps = tolerance === undefined ? 0.01 : Math.abs(Number(tolerance) || 0);
  const count = points.length;
  for (let i = 0; i < count; i += 1) {
    const a = pointFromValue(points[i]);
    const b = pointFromValue(points[(i + 1) % count]);
    if (!a || !b) continue;
    if (pointToSegmentDistance(px, py, a[0], a[1], b[0], b[1]) <= eps) return true;
  }

  let inside = false;
  for (let i = 0, j = count - 1; i < count; j = i, i += 1) {
    const a = pointFromValue(points[i]);
    const b = pointFromValue(points[j]);
    if (!a || !b) continue;
    const intersects = ((a[1] > py) !== (b[1] > py))
      && (px < (b[0] - a[0]) * (py - a[1]) / ((b[1] - a[1]) || 1e-12) + a[0]);
    if (intersects) inside = !inside;
  }
  return inside;
}

function isCommandPath(value, depth) {
  if (typeof value === 'string') return true;
  if (Array.isArray(value)) return value.some((item) => typeof item === 'string');
  if (!value || typeof value !== 'object' || (depth || 0) > 2) return false;
  for (const key of ['path', 'Path', 'Line', 'line', 'polygon', 'Polygon']) {
    if (Object.prototype.hasOwnProperty.call(value, key)
      && isCommandPath(value[key], (depth || 0) + 1)) return true;
  }
  return false;
}

function polygonVertexCount(points, closed) {
  if (!Array.isArray(points)) return 0;
  if (closed && points.length > 1 && isPolygonClosed(points)) return points.length - 1;
  return points.length;
}

function hasClosingSegment(segments, points) {
  if (!Array.isArray(segments) || !Array.isArray(points) || points.length < 2) return false;
  const first = points[0];
  const lastCandidate = isPolygonClosed(points) ? points[points.length - 2] : points[points.length - 1];
  if (!first || !lastCandidate) return false;
  return segments.some((segment) => {
    const startX = finite(segment.startX !== undefined ? segment.startX : segment.x1);
    const startY = finite(segment.startY !== undefined ? segment.startY : segment.y1);
    const endX = finite(segment.endX !== undefined ? segment.endX : segment.x2);
    const endY = finite(segment.endY !== undefined ? segment.endY : segment.y2);
    if ([startX, startY, endX, endY].includes(null)) return false;
    const forward = Math.abs(startX - lastCandidate[0]) <= 0.01
      && Math.abs(startY - lastCandidate[1]) <= 0.01
      && Math.abs(endX - first[0]) <= 0.01
      && Math.abs(endY - first[1]) <= 0.01;
    const reverse = Math.abs(startX - first[0]) <= 0.01
      && Math.abs(startY - first[1]) <= 0.01
      && Math.abs(endX - lastCandidate[0]) <= 0.01
      && Math.abs(endY - lastCandidate[1]) <= 0.01;
    return forward || reverse;
  });
}

function polygonRecord(item) {
  if (!item) return null;
  const source = item;
  const directArray = Array.isArray(source);
  const rawPath = directArray
    ? source
    : (source.Line !== undefined ? source.Line
      : source.line !== undefined ? source.line
        : source.path !== undefined ? source.path
          : source.Path !== undefined ? source.Path
            : source.Polygon !== undefined ? source.Polygon
              : source.polygon !== undefined ? source.polygon
                : source.Points !== undefined ? source.Points
                  : source.points !== undefined ? source.points : null);
  const stroke = Math.max(
    0,
    finite(source && source.LineWidth !== undefined
      ? source.LineWidth
      : source && source.strokeWidth) || 0
  );
  const commandPath = rawPath !== null && isCommandPath(rawPath);
  const parsed = rawPath !== null
    ? parsePolyPath(rawPath, { strokeWidth: stroke })
    : null;
  const coordinatePoints = rawPath !== null && !commandPath
    ? coordinateOnlyPathPoints(rawPath)
    : [];
  const points = commandPath
    ? (parsed && parsed.points || [])
    : coordinatePoints.length
      ? coordinatePoints
      : polygonPoints(source);
  if (!Array.isArray(points) || points.length < 2) return null;
  const centerlineBBox = boundsOfPoints(points);
  const explicitBox = normalizeBox(source.BBox || source.bbox);
  const BBox = (commandPath ? parsed && parsed.BBox : null)
    || explicitBox
    || expandBounds(centerlineBBox, stroke / 2);
  const normalizedHint = !commandPath && (
    typeof source.closed === 'boolean'
    || typeof source.complete === 'boolean'
    || source.parseStatus && typeof source.parseStatus === 'object'
  );
  let parseStatus = commandPath
    ? parsed && clonePlainValue(parsed.parseStatus)
    : normalizedHint && source.parseStatus && typeof source.parseStatus === 'object'
      ? clonePlainValue(source.parseStatus)
      : parsed && clonePlainValue(parsed.parseStatus);
  const statusProblems = Boolean(parseStatus) && (
    (Array.isArray(parseStatus.errors) && parseStatus.errors.length)
    || (Array.isArray(parseStatus.unresolvedOperations)
      && parseStatus.unresolvedOperations.length)
  );
  const closed = commandPath
    ? Boolean(parsed && parsed.closed)
    : typeof source.closed === 'boolean'
      ? source.closed
      : points.length >= 3;
  const complete = parseStatus
    ? parseStatus.complete === true && !statusProblems
    : commandPath
      ? Boolean(parsed && parsed.complete === true)
      : typeof source.complete === 'boolean'
        ? source.complete
        : points.length >= 3;
  let segments = Array.isArray(source.segments) && source.segments.length
    ? clonePlainValue(source.segments)
    : parsed && Array.isArray(parsed.segments) && parsed.segments.length
      ? clonePlainValue(parsed.segments)
      : segmentsFromPoints(points, closed);
  if (closed && polygonVertexCount(points, true) >= 3 && !hasClosingSegment(segments, points)) {
    const first = points[0];
    const last = isPolygonClosed(points) ? points[points.length - 2] : points[points.length - 1];
    if (last && (Math.abs(first[0] - last[0]) > 0.01 || Math.abs(first[1] - last[1]) > 0.01)) {
      segments.push({
        startX: last[0],
        startY: last[1],
        endX: first[0],
        endY: first[1],
        start: last.slice(),
        end: first.slice()
      });
    }
  }
  return {
    points,
    segments,
    BBox,
    centerlineBBox,
    strokeWidth: stroke,
    closed,
    complete,
    parseStatus,
    transformVerified: typeof source.transformVerified === 'boolean'
      ? source.transformVerified
      : null
  };
}

function validClosedPolygon(item) {
  const record = polygonRecord(item);
  return Boolean(
    record
    && record.transformVerified !== false
    && record.complete === true
    && record.closed === true
    && record.BBox
    && record.BBox.width > 0
    && record.BBox.height > 0
    && record.points.length >= 3
    && polygonVertexCount(record.points, record.closed) >= 3
  );
}

function expandBounds(bounds, amount) {
  if (!bounds || !Number.isFinite(amount) || amount === 0) return bounds;
  return normalizeBox({
    minX: bounds.minX - amount,
    minY: bounds.minY - amount,
    maxX: bounds.maxX + amount,
    maxY: bounds.maxY + amount
  });
}

function tokenizePolyPath(value) {
  const source = [];
  const errors = [];
  const pattern = /([MLZmlz])|([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)|([^\s,]+)/g;
  let match;
  while ((match = pattern.exec(String(value || ''))) !== null) {
    if (match[1]) source.push(match[1]);
    else if (match[2]) source.push(Number(match[2]));
    else errors.push(`不支持的路径片段: ${match[3]}`);
  }
  if (!source.length && !errors.length) errors.push('路径为空');
  return { source, errors };
}

function commandValues(source, start) {
  const values = [];
  let index = start;
  let invalid = false;
  while (index < source.length) {
    const item = source[index];
    if (typeof item === 'string') break;
    const point = pointFromValue(item);
    if (point) {
      values.push(point[0], point[1]);
    } else {
      const number = finite(item);
      if (number === null) invalid = true;
      else values.push(number);
    }
    index += 1;
  }
  return { values, index, invalid };
}

function parsePolyPath(path, options) {
  let raw = path;
  if (path && typeof path === 'object' && !Array.isArray(path)) {
    for (const key of ['path', 'Path', 'Line', 'line', 'polygon', 'Polygon']) {
      if (path[key] !== undefined) {
        raw = path[key];
        break;
      }
    }
  }
  const tokenized = typeof raw === 'string'
    ? tokenizePolyPath(raw)
    : { source: Array.isArray(raw) ? raw.slice() : [], errors: [] };
  const roundedSourcePoints = roundedRectPathPoints(raw);
  if (roundedSourcePoints && roundedSourcePoints.length >= 4) {
    const roundedStroke = finite(options && options.strokeWidth);
    const roundedWidth = roundedStroke === null || roundedStroke === undefined ? 0 : Math.max(0, roundedStroke);
    const roundedCenterline = boundsOfPoints(roundedSourcePoints);
    const roundedBBox = expandBounds(roundedCenterline, roundedWidth / 2);
    const roundedSegments = segmentsFromPoints(roundedSourcePoints, true);
    return {
      path: Array.isArray(raw) ? raw.slice() : raw,
      points: roundedSourcePoints,
      segments: roundedSegments,
      BBox: roundedBBox,
      centerlineBBox: roundedCenterline,
      strokeWidth: roundedWidth,
      closed: true,
      complete: roundedBBox !== null,
      operations: [{ operation: 'R', index: 0, segmentCount: roundedSegments.length }],
      unresolvedOperations: [],
      parseStatus: {
        complete: roundedBBox !== null,
        operationCount: 1,
        segmentCount: roundedSegments.length,
        unresolvedOperations: [],
        errors: roundedBBox !== null ? [] : ['R 圆角矩形源几何无效']
      }
    };
  }
  if (typeof raw !== 'string' && !Array.isArray(raw)) {
    tokenized.errors.push('路径必须是字符串或数组');
  }
  const source = tokenized.source.map((item) => (
    typeof item === 'string' && /^(?:[MLZmlz])$/.test(item) ? item : item
  ));
  const strokeWidth = finite(options && options.strokeWidth);
  const width = strokeWidth === null || strokeWidth === undefined ? 0 : Math.max(0, strokeWidth);
  const coordinatePoints = coordinateOnlyPathPoints(source);
  if (coordinatePoints.length >= 2 || (source.length > 0 && !source.some((item) => typeof item === 'string'))) {
    const closed = coordinatePoints.length >= 3;
    const centerlineBBox = boundsOfPoints(coordinatePoints);
    const BBox = expandBounds(centerlineBBox, width / 2);
    const complete = coordinatePoints.length >= 3 && BBox !== null;
    return {
      path: Array.isArray(raw) ? raw.slice() : raw,
      points: coordinatePoints,
      segments: segmentsFromPoints(coordinatePoints, closed),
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
  const errors = tokenized.errors.slice();

  let current = null;
  let subpathStart = null;
  let closed = false;
  let index = 0;

  if (source.length && typeof source[0] !== 'string') {
    const leading = commandValues(source, 0);
    index = leading.index;
    if (leading.invalid || leading.values.length < 2 || leading.values.length % 2 !== 0) {
      errors.push('路径缺少有效的起始坐标');
    } else {
      for (let valueIndex = 0; valueIndex + 1 < leading.values.length; valueIndex += 2) {
        const next = [leading.values[valueIndex], leading.values[valueIndex + 1]];
        if (!current) {
          current = next;
          subpathStart = next.slice();
          points.push(next.slice());
        } else {
          segments.push({
            operation: 'M',
            index: 0,
            startX: current[0],
            startY: current[1],
            endX: next[0],
            endY: next[1],
            start: current.slice(),
            end: next.slice()
          });
          points.push(next.slice());
          current = next;
        }
      }
      operations.push({ operation: 'M', index: 0, segmentCount: Math.max(0, leading.values.length / 2 - 1) });
    }
  }

  while (index < source.length) {
    if (typeof source[index] !== 'string') {
      const startIndex = index;
      const rawValues = [];
      while (index < source.length && typeof source[index] !== 'string') {
        rawValues.push(source[index]);
        index += 1;
      }
      unresolvedOperations.push({
        operation: '<missing-operation>',
        index: startIndex,
        raw: rawValues
      });
      continue;
    }

    const rawOperation = text(source[index]);
    const operation = rawOperation.toUpperCase();
    const relative = rawOperation === rawOperation.toLowerCase() && rawOperation !== operation;
    const operationIndex = index;
    index += 1;
    const collected = commandValues(source, index);
    const values = collected.values;
    index = collected.index;
    const numericValues = values.map(finite);
    const validNumbers = values.length > 0
      && !collected.invalid
      && numericValues.every((value) => value !== null);

    if (operation === 'M') {
      if (!validNumbers || numericValues.length % 2 !== 0) {
        unresolvedOperations.push({
          operation: rawOperation || '<empty-operation>',
          index: operationIndex,
          raw: values,
          reason: '移动命令参数不是有效的成对坐标'
        });
        operations.push({ operation, index: operationIndex, resolved: false });
        continue;
      }
      const base = relative && current ? current : [0, 0];
      const added = [];
      for (let valueIndex = 0; valueIndex + 1 < numericValues.length; valueIndex += 2) {
        const next = [
          base[0] + numericValues[valueIndex],
          base[1] + numericValues[valueIndex + 1]
        ];
        if (valueIndex === 0) {
          current = next;
          subpathStart = next.slice();
          points.push(next.slice());
        } else {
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
          current = next;
        }
        added.push(next.slice());
        if (relative) base[0] = next[0], base[1] = next[1];
      }
      operations.push({ operation, index: operationIndex, moveCount: added.length });
      continue;
    }

    if (operation === 'L') {
      if (!current || !validNumbers || numericValues.length % 2 !== 0) {
        unresolvedOperations.push({
          operation: rawOperation || '<empty-operation>',
          index: operationIndex,
          raw: values,
          reason: !current ? '缺少直线起点' : '直线参数不是有效的成对坐标'
        });
        operations.push({ operation, index: operationIndex, resolved: false });
        continue;
      }
      const added = [];
      for (let i = 0; i + 1 < numericValues.length; i += 2) {
        const next = relative
          ? [current[0] + numericValues[i], current[1] + numericValues[i + 1]]
          : [numericValues[i], numericValues[i + 1]];
        segments.push({
          operation: rawOperation,
          index: operationIndex,
          startX: current[0],
          startY: current[1],
          endX: next[0],
          endY: next[1],
          start: current.slice(),
          end: next.slice()
        });
        points.push(next);
        added.push(next.slice());
        current = next;
      }
      operations.push({ operation, index: operationIndex, segmentCount: added.length });
      continue;
    }

    if (operation === 'Z') {
      if (values.length) {
        unresolvedOperations.push({
          operation: rawOperation,
          index: operationIndex,
          raw: values,
          reason: '闭合命令不接受参数'
        });
        operations.push({ operation, index: operationIndex, resolved: false });
        continue;
      }
      if (!current || !subpathStart) {
        unresolvedOperations.push({
          operation: rawOperation || '<empty-operation>',
          index: operationIndex,
          raw: [],
          reason: '闭合命令缺少可闭合子路径'
        });
        operations.push({ operation, index: operationIndex, resolved: false });
        continue;
      }
      if (Math.abs(current[0] - subpathStart[0]) > 0.01
        || Math.abs(current[1] - subpathStart[1]) > 0.01) {
        segments.push({
          operation: 'Z',
          index: operationIndex,
          startX: current[0],
          startY: current[1],
          endX: subpathStart[0],
          endY: subpathStart[1],
          start: current.slice(),
          end: subpathStart.slice()
        });
      }
      current = subpathStart.slice();
      closed = true;
      operations.push({ operation: 'Z', index: operationIndex, closed: true });
      continue;
    }

    if (operation === 'ARC') {
      // 2027-01-02（P11）：旧式板框轮廓 ARC 指令 [扫掠角, 终点X, 终点Y] 纳入统一解析器，
      // 与既往 plan.parseOutlinePolylinePoints 同口径按 ≤6° 离散采样，供板框分析/审计复用。
      if (!current || !validNumbers || numericValues.length < 3) {
        unresolvedOperations.push({
          operation: rawOperation || 'ARC',
          index: operationIndex,
          raw: values,
          reason: 'ARC 参数必须为 [扫掠角, 终点X, 终点Y]'
        });
        operations.push({ operation, index: operationIndex, resolved: false });
        continue;
      }
      const sweep = numericValues[0];
      const end = [numericValues[numericValues.length - 2], numericValues[numericValues.length - 1]];
      const dx = end[0] - current[0];
      const dy = end[1] - current[1];
      const chord = Math.hypot(dx, dy);
      const half = sweep * Math.PI / 360;
      if (!Number.isFinite(sweep) || Math.abs(sweep) < 0.01 || chord < 1e-9
        || Math.abs(Math.sin(half)) < 1e-9 || Math.abs(Math.tan(half)) < 1e-9) {
        unresolvedOperations.push({
          operation: rawOperation || 'ARC',
          index: operationIndex,
          raw: values,
          reason: 'ARC 参数几何无效'
        });
        operations.push({ operation, index: operationIndex, resolved: false });
        continue;
      }
      const radius = chord / (2 * Math.abs(Math.sin(half)));
      const offset = chord / (2 * Math.tan(half));
      const centerX = (current[0] + end[0]) / 2 + offset * (-dy / chord);
      const centerY = (current[1] + end[1]) / 2 + offset * (dx / chord);
      const startAngle = Math.atan2(current[1] - centerY, current[0] - centerX);
      const sweepRad = sweep * Math.PI / 180;
      const steps = Math.max(3, Math.ceil(Math.abs(sweep) / 6));
      let addedSegments = 0;
      for (let step = 1; step <= steps; step += 1) {
        const angle = startAngle + sweepRad * (step / steps);
        const next = step === steps
          ? end.slice()
          : [centerX + radius * Math.cos(angle), centerY + radius * Math.sin(angle)];
        segments.push({
          operation: 'ARC',
          index: operationIndex,
          startX: current[0],
          startY: current[1],
          endX: next[0],
          endY: next[1],
          start: current.slice(),
          end: next.slice()
        });
        points.push(next.slice());
        current = next;
        addedSegments += 1;
      }
      operations.push({ operation, index: operationIndex, segmentCount: addedSegments });
      continue;
    }

    unresolvedOperations.push({
      operation: rawOperation || '<empty-operation>',
      index: operationIndex,
      raw: values
    });
    operations.push({ operation, index: operationIndex, resolved: false });
  }

  const centerlineBBox = boundsOfPoints(points);
  const BBox = expandBounds(centerlineBBox, width / 2);
  const complete = errors.length === 0
    && unresolvedOperations.length === 0
    && segments.length > 0
    && BBox !== null;
  const geometricallyClosed = closed || isPolygonClosed(points);

  return {
    path: Array.isArray(raw) ? raw.slice() : raw,
    points,
    segments,
    BBox,
    centerlineBBox,
    strokeWidth: width,
    closed: geometricallyClosed,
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

// 2027-01-02（P11 去重）：板框旧式轮廓 token 解析统一基于 parsePolyPath 单一实现。
// 只接受历史兼容形态（纯数字坐标对，或前两个数字为起点后跟 L/ARC/Z 指令），未知/非法指令返回 null。
// 2027-01-02（第四轮 F5）：旧实现与 snapshot.__parsePolyPath 均按绝对坐标处理，仅识别 L/ARC/Z（大小写不敏感）；
// 此处先做 token 守卫并统一转大写，拒绝 M/m 与前导多组数字，避免落入 parsePolyPath 的相对坐标/M 语义。
function parseOutlinePolylinePoints(source) {
  if (!Array.isArray(source) || source.length < 2) return null;
  const allNumeric = source.every((value) => typeof value === 'number' && Number.isFinite(value));
  if (!allNumeric) {
    if (typeof source[0] !== 'number' || !Number.isFinite(source[0])
      || typeof source[1] !== 'number' || !Number.isFinite(source[1])) return null;
    let index = 2;
    while (index < source.length) {
      if (typeof source[index] !== 'string') return null;
      const operation = text(source[index]).toUpperCase();
      if (!['L', 'ARC', 'Z'].includes(operation)) return null;
      index += 1;
      const values = [];
      while (index < source.length && typeof source[index] !== 'string') {
        if (typeof source[index] !== 'number' || !Number.isFinite(source[index])) return null;
        values.push(source[index]);
        index += 1;
      }
      if (operation === 'L') {
        if (values.length < 2 || values.length % 2 !== 0) return null;
      } else if (operation === 'ARC') {
        if (values.length < 3) return null;
      } else if (values.length) {
        return null;
      }
    }
  } else if (source.length % 2 !== 0) {
    return null;
  }
  const normalized = allNumeric
    ? source
    : [source[0], source[1], ...source.slice(2).map((value) => (
      typeof value === 'string' ? text(value).toUpperCase() : value
    ))];
  // 2027-01-02（第五轮 O5/NB-1）：旧实现把 Z 当无副作用 token（只校验无参，不闭合、不重置当前点），
  // 而 parsePolyPath 的 Z 会闭合且重置 current 导致 Z 后接 ARC 起点不同；故先 trim+转大写归一化再剔除 Z 后解析。
  const legacyTokens = allNumeric
    ? normalized
    : normalized.filter((value, index) => index < 2 || value !== 'Z');
  const parsed = parsePolyPath(legacyTokens);
  if (!parsed || !parsed.parseStatus) return null;
  if ((parsed.parseStatus.errors || []).length) return null;
  if ((parsed.unresolvedOperations || []).length) return null;
  if (!parsed.complete) return null;
  const points = Array.isArray(parsed.points) ? parsed.points : [];
  return points.length >= 3 ? points : null;
}

// 2027-01-02（P11 去重）：从 plan.js 迁移到 common 的板框轮廓源解析（R 矩形/圆角、L/ARC/Z 折线、旋转 R 近似）。
function parseOutlineSource(source, fallbackBounds) {
  if (!Array.isArray(source) || source.length < 3) return null;
  const first = text(source[0]).toUpperCase();
  if (first === 'R' && source.length >= 7) {
    const left = Number(source[1]);
    const top = Number(source[2]);
    const width = Number(source[3]);
    const height = Number(source[4]);
    const rotation = Number(source[5]);
    const radius = Number(source[6]);
    if ([left, top, width, height, radius].every((value) => Number.isFinite(value)) && width > 0 && height > 0) {
      const normalizedRotation = Number.isFinite(rotation) ? ((rotation % 360) + 360) % 360 : 0;
      if (normalizedRotation > 1e-9 && Math.abs(normalizedRotation - 360) > 1e-9) {
        // 非 0 旋转 R 源与 roundedRectPathPoints 同口径（中心旋转近似，仅用于板框分析）。
        const rotatedPoints = roundedRectPathPoints(source);
        const rotatedBounds = rotatedPoints ? boundsOfPoints(rotatedPoints) : null;
        if (!rotatedBounds) return null;
        return { kind: 'polygon', bounds: rotatedBounds, cornerRadius: 0, uniform: false, rotation: normalizedRotation };
      }
      return {
        kind: radius > 0 ? 'rounded-rect' : 'rect',
        bounds: {
          minX: left,
          minY: top - height,
          maxX: left + width,
          maxY: top,
          width,
          height
        },
        cornerRadius: Math.max(0, radius),
        uniform: true
      };
    }
  }
  const points = parseOutlinePolylinePoints(source);
  if (!points) return null;
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  const bounds = {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys)
  };
  bounds.width = bounds.maxX - bounds.minX;
  bounds.height = bounds.maxY - bounds.minY;
  if (!(bounds.width > 0) || !(bounds.height > 0)) {
    if (!fallbackBounds) return null;
    bounds.minX = fallbackBounds.minX;
    bounds.minY = fallbackBounds.minY;
    bounds.maxX = fallbackBounds.maxX;
    bounds.maxY = fallbackBounds.maxY;
    bounds.width = fallbackBounds.width;
    bounds.height = fallbackBounds.height;
    return { kind: 'polygon', bounds, cornerRadius: 0, uniform: false };
  }
  // 检测轴对齐矩形（所有点都落在包围盒四角）
  const corners = new Set(points.map((point) => (
    (Math.abs(point[0] - bounds.minX) <= 0.05 || Math.abs(point[0] - bounds.maxX) <= 0.05)
      && (Math.abs(point[1] - bounds.minY) <= 0.05 || Math.abs(point[1] - bounds.maxY) <= 0.05)
      ? `${Math.abs(point[0] - bounds.minX) <= 0.05 ? '0' : '1'}${Math.abs(point[1] - bounds.minY) <= 0.05 ? '0' : '1'}`
      : 'x'
  )));
  const isRect = points.length >= 4 && !corners.has('x');
  return { kind: isRect ? 'rect' : 'polygon', bounds, cornerRadius: 0, uniform: true };
}

function transformPolyPath(parsed, transform) {
  const source = parsed && parsed.parseStatus ? parsed : parsePolyPath(parsed);
  if (typeof transform !== 'function') return source;
  const points = source.points.map((point) => {
    const mapped = transform(point[0], point[1]);
    return [finite(mapped && mapped[0]), finite(mapped && mapped[1])];
  }).filter((point) => point[0] !== null && point[1] !== null);
  const segments = source.segments.map((segment) => {
    const start = transform(segment.startX, segment.startY);
    const end = transform(segment.endX, segment.endY);
    return {
      operation: segment.operation,
      index: segment.index,
      startX: finite(start && start[0]),
      startY: finite(start && start[1]),
      endX: finite(end && end[0]),
      endY: finite(end && end[1]),
      start: [finite(start && start[0]), finite(start && start[1])],
      end: [finite(end && end[0]), finite(end && end[1])]
    };
  }).filter((segment) => (
    segment.startX !== null
    && segment.startY !== null
    && segment.endX !== null
    && segment.endY !== null
  ));
  const centerlineBBox = boundsOfPoints(points);
  return Object.assign({}, source, {
    points,
    segments,
    centerlineBBox,
    BBox: expandBounds(centerlineBBox, source.strokeWidth / 2),
    closed: isPolygonClosed(points)
  });
}

function boundsOfPoints(points) {
  if (!Array.isArray(points) || !points.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    const x = finite(point && point[0]);
    const y = finite(point && point[1]);
    if (x === null || y === null) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    minX: round(minX),
    minY: round(minY),
    maxX: round(maxX),
    maxY: round(maxY),
    width: round(maxX - minX),
    height: round(maxY - minY)
  };
}

function normalizeBox(value) {
  if (!value || typeof value !== 'object') return null;
  const minX = finite(value.minX);
  const minY = finite(value.minY);
  const maxX = finite(value.maxX);
  const maxY = finite(value.maxY);
  if ([minX, minY, maxX, maxY].includes(null) || maxX < minX || maxY < minY) return null;
  return {
    minX: round(minX),
    minY: round(minY),
    maxX: round(maxX),
    maxY: round(maxY),
    width: round(maxX - minX),
    height: round(maxY - minY)
  };
}

function extractBoardBounds(pcb) {
  const polylines = Array.isArray(pcb && pcb.polylines) ? pcb.polylines : [];
  const outlines = polylines.filter((item) => Number(item && item.Layer) === 11);
  for (const item of outlines) {
    const points = polygonPoints(item && (item.Polygon || item.polygon));
    const bounds = boundsOfPoints(points);
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      return Object.assign({ source: 'layer-11-polyline', primitiveId: item.PrimitiveId || null }, bounds);
    }
  }
  const components = Array.isArray(pcb && pcb.components) ? pcb.components : [];
  const componentPoints = components
    .map((component) => [finite(component.X), finite(component.Y)])
    .filter((point) => point[0] !== null && point[1] !== null);
  const bounds = boundsOfPoints(componentPoints);
  if (bounds && bounds.width > 0 && bounds.height > 0) {
    return Object.assign({ source: 'component-extents-fallback' }, bounds);
  }
  return null;
}

function segmentAngle(startX, startY, endX, endY) {
  const dx = finite(endX) - finite(startX);
  const dy = finite(endY) - finite(startY);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  let angle = Math.atan2(dy, dx) * 180 / Math.PI;
  angle = ((angle % 180) + 180) % 180;
  return angle;
}

function bendAngleDegrees(ax, ay, bx, by, cx, cy) {
  const v1x = ax - bx;
  const v1y = ay - by;
  const v2x = cx - bx;
  const v2y = cy - by;
  const n1 = Math.hypot(v1x, v1y);
  const n2 = Math.hypot(v2x, v2y);
  if (!n1 || !n2) return null;
  const cosine = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (n1 * n2)));
  return Math.acos(cosine) * 180 / Math.PI;
}

function pointToSegmentDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function rectIntersects(a, b) {
  return !(
    a.maxX <= b.minX
    || a.minX >= b.maxX
    || a.maxY <= b.minY
    || a.minY >= b.maxY
  );
}

function rectInside(box, outer) {
  return box.minX >= outer.minX
    && box.minY >= outer.minY
    && box.maxX <= outer.maxX
    && box.maxY <= outer.maxY;
}

function pointInside(x, y, bounds) {
  return Number.isFinite(x)
    && Number.isFinite(y)
    && x >= bounds.minX
    && x <= bounds.maxX
    && y >= bounds.minY
    && y <= bounds.maxY;
}

function segmentIntersectsRect(x1, y1, x2, y2, rect) {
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

function rectBorderIntersectsBox(border, box) {
  if (!border || !box) return false;
  return segmentIntersectsRect(border.minX, border.minY, border.maxX, border.minY, box)
    || segmentIntersectsRect(border.maxX, border.minY, border.maxX, border.maxY, box)
    || segmentIntersectsRect(border.maxX, border.maxY, border.minX, border.maxY, box)
    || segmentIntersectsRect(border.minX, border.maxY, border.minX, border.minY, box);
}

function orientation(ax, ay, bx, by, cx, cy) {
  const value = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (Math.abs(value) <= 1e-9) return 0;
  return value > 0 ? 1 : -1;
}

function pointOnSegment(px, py, ax, ay, bx, by, epsilon) {
  const eps = epsilon === undefined ? 1e-6 : epsilon;
  return pointToSegmentDistance(px, py, ax, ay, bx, by) <= eps;
}

function segmentsIntersect(a, b, epsilon) {
  if (!a || !b) return false;
  const eps = epsilon === undefined ? 1e-6 : Math.abs(epsilon);
  const ax = finite(a.x1 !== undefined ? a.x1 : a.startX);
  const ay = finite(a.y1 !== undefined ? a.y1 : a.startY);
  const bx = finite(a.x2 !== undefined ? a.x2 : a.endX);
  const by = finite(a.y2 !== undefined ? a.y2 : a.endY);
  const cx = finite(b.x1 !== undefined ? b.x1 : b.startX);
  const cy = finite(b.y1 !== undefined ? b.y1 : b.startY);
  const dx = finite(b.x2 !== undefined ? b.x2 : b.endX);
  const dy = finite(b.y2 !== undefined ? b.y2 : b.endY);
  if ([ax, ay, bx, by, cx, cy, dx, dy].includes(null)) return false;
  const o1 = orientation(ax, ay, bx, by, cx, cy);
  const o2 = orientation(ax, ay, bx, by, dx, dy);
  const o3 = orientation(cx, cy, dx, dy, ax, ay);
  const o4 = orientation(cx, cy, dx, dy, bx, by);
  if (o1 !== o2 && o3 !== o4) return true;
  return (o1 === 0 && pointOnSegment(cx, cy, ax, ay, bx, by, eps))
    || (o2 === 0 && pointOnSegment(dx, dy, ax, ay, bx, by, eps))
    || (o3 === 0 && pointOnSegment(ax, ay, cx, cy, dx, dy, eps))
    || (o4 === 0 && pointOnSegment(bx, by, cx, cy, dx, dy, eps));
}

function polygonDetails(polygon) {
  return polygonRecord(polygon);
}

function rectPolygonIntersects(box, polygon, clearance) {
  const rect = normalizeBox(box);
  const record = polygonDetails(polygon);
  if (!rect || !record || !record.BBox || record.points.length < 3) return false;
  const gap = Math.max(0, finite(clearance) || 0);
  const half = (record.strokeWidth || 0) / 2;
  const paddedRect = expandBounds(rect, gap);
  const paddedPolygonBox = expandBounds(record.BBox, gap);
  if (!rectIntersects(paddedRect, paddedPolygonBox)) return false;

  const segmentRect = expandBounds(rect, gap + half);
  const segments = record.segments.length
    ? record.segments
    : segmentsFromPoints(record.points, record.closed === true);
  if (segments.some((segment) => segmentIntersectsRect(
    finite(segment.startX !== undefined ? segment.startX : segment.x1),
    finite(segment.startY !== undefined ? segment.startY : segment.y1),
    finite(segment.endX !== undefined ? segment.endX : segment.x2),
    finite(segment.endY !== undefined ? segment.endY : segment.y2),
    segmentRect
  ))) return true;
  if (record.points.some((point) => pointInside(point[0], point[1], paddedRect))) return true;

  const corners = [
    [paddedRect.minX, paddedRect.minY],
    [paddedRect.maxX, paddedRect.minY],
    [paddedRect.maxX, paddedRect.maxY],
    [paddedRect.minX, paddedRect.maxY]
  ];
  return corners.some((point) => pointInPolygon(point[0], point[1], record.points, gap + half + 0.01));
}

function rectBorderPolygonIntersects(box, polygon, clearance) {
  const rect = normalizeBox(box);
  const record = polygonDetails(polygon);
  if (!rect || !record || !record.BBox || record.points.length < 3) return false;
  const gap = Math.max(0, finite(clearance) || 0);
  const threshold = gap + Math.max(0, record.strokeWidth || 0) / 2;
  const polygonSegments = record.segments.length
    ? record.segments
    : segmentsFromPoints(record.points, record.closed === true);
  const borderSegments = [
    { x1: rect.minX, y1: rect.minY, x2: rect.maxX, y2: rect.minY },
    { x1: rect.maxX, y1: rect.minY, x2: rect.maxX, y2: rect.maxY },
    { x1: rect.maxX, y1: rect.maxY, x2: rect.minX, y2: rect.maxY },
    { x1: rect.minX, y1: rect.maxY, x2: rect.minX, y2: rect.minY }
  ];
  for (const border of borderSegments) {
    for (const rawSegment of polygonSegments) {
      const segment = {
        x1: finite(rawSegment.startX !== undefined ? rawSegment.startX : rawSegment.x1),
        y1: finite(rawSegment.startY !== undefined ? rawSegment.startY : rawSegment.y1),
        x2: finite(rawSegment.endX !== undefined ? rawSegment.endX : rawSegment.x2),
        y2: finite(rawSegment.endY !== undefined ? rawSegment.endY : rawSegment.y2)
      };
      if ([segment.x1, segment.y1, segment.x2, segment.y2].includes(null)) continue;
      if (segmentsIntersect(border, segment, 0.01)) return true;
      if (pointToSegmentDistance(border.x1, border.y1, segment.x1, segment.y1, segment.x2, segment.y2) <= threshold + 0.01
        || pointToSegmentDistance(border.x2, border.y2, segment.x1, segment.y1, segment.x2, segment.y2) <= threshold + 0.01
        || pointToSegmentDistance(segment.x1, segment.y1, border.x1, border.y1, border.x2, border.y2) <= threshold + 0.01
        || pointToSegmentDistance(segment.x2, segment.y2, border.x1, border.y1, border.x2, border.y2) <= threshold + 0.01) {
        return true;
      }
    }
  }
  const corners = [
    [rect.minX, rect.minY],
    [rect.maxX, rect.minY],
    [rect.maxX, rect.maxY],
    [rect.minX, rect.maxY]
  ];
  return corners.some((point) => pointInPolygon(point[0], point[1], record.points, 0.01));
}

function polygonPolygonIntersects(left, right, clearance) {
  const a = polygonDetails(left);
  const b = polygonDetails(right);
  if (!a || !b || !a.BBox || !b.BBox || a.points.length < 3 || b.points.length < 3) return false;
  const gap = Math.max(0, finite(clearance) || 0);
  const leftHalf = (a.strokeWidth || 0) / 2;
  const rightHalf = (b.strokeWidth || 0) / 2;
  if (!rectIntersects(
    expandBounds(a.BBox, gap + rightHalf),
    expandBounds(b.BBox, gap + leftHalf)
  )) return false;

  const aSegments = a.segments.length
    ? a.segments
    : segmentsFromPoints(a.points, a.closed === true);
  const bSegments = b.segments.length
    ? b.segments
    : segmentsFromPoints(b.points, b.closed === true);
  const threshold = gap + leftHalf + rightHalf;
  for (const sa of aSegments) {
    const ax1 = finite(sa.startX !== undefined ? sa.startX : sa.x1);
    const ay1 = finite(sa.startY !== undefined ? sa.startY : sa.y1);
    const ax2 = finite(sa.endX !== undefined ? sa.endX : sa.x2);
    const ay2 = finite(sa.endY !== undefined ? sa.endY : sa.y2);
    for (const sb of bSegments) {
      const bx1 = finite(sb.startX !== undefined ? sb.startX : sb.x1);
      const by1 = finite(sb.startY !== undefined ? sb.startY : sb.y1);
      const bx2 = finite(sb.endX !== undefined ? sb.endX : sb.x2);
      const by2 = finite(sb.endY !== undefined ? sb.endY : sb.y2);
      if ([ax1, ay1, ax2, ay2, bx1, by1, bx2, by2].includes(null)) continue;
      if (segmentsIntersect(
        { x1: ax1, y1: ay1, x2: ax2, y2: ay2 },
        { x1: bx1, y1: by1, x2: bx2, y2: by2 },
        threshold + 0.01
      )) return true;
      if (pointToSegmentDistance(bx1, by1, ax1, ay1, ax2, ay2) <= threshold + 0.01
        || pointToSegmentDistance(ax1, ay1, bx1, by1, bx2, by2) <= threshold + 0.01) {
        return true;
      }
    }
  }
  if (a.points.some((point) => pointInPolygon(point[0], point[1], b.points, gap + rightHalf + 0.01))) {
    return true;
  }
  return b.points.some((point) => pointInPolygon(point[0], point[1], a.points, gap + leftHalf + 0.01));
}

function rectInsidePolygon(box, polygon) {
  const rect = normalizeBox(box);
  const record = polygonDetails(polygon);
  if (!rect || !record || !record.BBox || record.points.length < 3) return false;
  if (!rectInside(rect, record.BBox)) return false;
  const samples = [
    [rect.minX, rect.minY],
    [rect.maxX, rect.minY],
    [rect.maxX, rect.maxY],
    [rect.minX, rect.maxY],
    [(rect.minX + rect.maxX) / 2, (rect.minY + rect.maxY) / 2]
  ];
  if (!samples.every((point) => pointInPolygon(point[0], point[1], record.points, 0.01))) {
    return false;
  }
  return !(record.segments || []).some((segment) => segmentIntersectsRect(
    finite(segment.startX !== undefined ? segment.startX : segment.x1),
    finite(segment.startY !== undefined ? segment.startY : segment.y1),
    finite(segment.endX !== undefined ? segment.endX : segment.x2),
    finite(segment.endY !== undefined ? segment.endY : segment.y2),
    rect
  ));
}

function componentPadIds(pcb, component) {
  const ids = new Set();
  if (!component || typeof component !== 'object') return ids;
  const componentId = text(component.PrimitiveId !== undefined
    ? component.PrimitiveId
    : component.primitiveId);
  if (!componentId || !pcb || typeof pcb !== 'object') return ids;
  const pinGroups = pcb.componentPins && typeof pcb.componentPins === 'object'
    ? pcb.componentPins
    : {};
  const pins = Array.isArray(pinGroups[componentId]) ? pinGroups[componentId] : [];
  const knownPadIds = new Set(
    (Array.isArray(pcb.pads) ? pcb.pads : [])
      .map((pad) => text(pad && (
        pad.PrimitiveId !== undefined ? pad.PrimitiveId : pad.primitiveId)
      ))
  );
  for (const pin of pins) {
    if (!pin || typeof pin !== 'object') continue;
    const parentId = text(pin.ParentComponentPrimitiveId);
    const primitiveId = text(pin.PrimitiveId);
    if (parentId !== componentId || !primitiveId || !knownPadIds.has(primitiveId)) continue;
    ids.add(primitiveId);
  }
  return ids;
}

function padsOfComponent(pcb, component) {
  const ids = componentPadIds(pcb, component);
  if (!ids.size) return [];
  return (Array.isArray(pcb && pcb.pads) ? pcb.pads : []).filter((pad) => {
    const id = text(pad && (pad.PrimitiveId !== undefined ? pad.PrimitiveId : pad.primitiveId));
    return id !== '' && ids.has(id);
  });
}

// 2027-01-01：散热焊盘候选统一口径（audit.js 规则 pcb_heat_via 与 plan.js buildThermalViaActions 共用，
// 避免两处各自维护阈值/筛选逻辑产生漂移）。返回项含内部 pad 引用，写证据前由调用方投影掉 pad。
function collectHeatViaCandidates(pcb) {
  const source = pcb || {};
  const components = Array.isArray(source.components) ? source.components : [];
  const vias = Array.isArray(source.vias) ? source.vias : [];
  const gndVias = vias.filter((via) => /^GND$/i.test(text(via && via.Net)));
  const candidates = [];
  for (const component of components) {
    const designator = text(component && component.Designator);
    if (!/^(U|Q|IC)\d+/i.test(designator)) continue;
    const footprintText = [
      component.Footprint && component.Footprint.name,
      component.Name,
      text(component.OtherProperty && component.OtherProperty.Footprint),
      text(component.OtherProperty && component.OtherProperty['LCSC Part Name'])
    ].map(text).join(' ');
    const hasThermalHint = /(?:QFN|DFN|SON|ESOP|HTSSOP|THERMAL|EXPOSED|POWERPAD|散热焊盘)/i.test(footprintText);
    const componentPads = padsOfComponent(source, component);
    const gndPads = componentPads.filter((pad) => /^GND$/i.test(text(pad && pad.Net)));
    if (!gndPads.length) continue;
    const sorted = gndPads
      .map((pad) => {
        const shape = Array.isArray(pad && pad.Pad) ? pad.Pad : [];
        const width = finite(shape[1]);
        const height = finite(shape[2]);
        return {
          pad,
          size: {
            width: width === null ? null : Math.abs(width),
            height: height === null ? null : Math.abs(height)
          },
          shapeType: text(shape[0]).toUpperCase()
        };
      })
      .sort((a, b) => (b.size.width || 0) * (b.size.height || 0) - (a.size.width || 0) * (a.size.height || 0));
    const largest = sorted[0];
    const padArea = largest ? (largest.size.width || 0) * (largest.size.height || 0) : 0;
    if (
      !largest
      || (largest.size.width || 0) < 50
      || (largest.size.height || 0) < 50
      || !['RECT', 'RECTANGLE'].includes(largest.shapeType)
      || (!hasThermalHint && padArea < 6000)
    ) continue;
    const centerX = finite(largest.pad && largest.pad.X);
    const centerY = finite(largest.pad && largest.pad.Y);
    if (centerX === null || centerY === null) continue;
    const nearbyGndVias = gndVias.filter((via) => {
      const x = finite(via.X);
      const y = finite(via.Y);
      return x !== null && y !== null && Math.hypot(x - centerX, y - centerY) <= 180;
    }).length;
    candidates.push({
      designator,
      padNumber: text(largest.pad.PadNumber),
      padPrimitiveId: text(largest.pad.PrimitiveId),
      padCenter: { x: centerX, y: centerY },
      shapeType: largest.shapeType,
      padSize: largest.size,
      nearbyGndVias,
      pad: largest.pad
    });
  }
  return candidates;
}

function statusCounts(rules) {
  const out = {};
  for (const rule of rules || []) {
    const status = rule.status || 'unknown';
    out[status] = (out[status] || 0) + 1;
  }
  return out;
}

function summarizeSnapshot(snapshot) {
  if (!snapshot || snapshot.schema !== 'jlc-eda-live/snapshot/1') {
    return { available: false };
  }
  const sch = snapshot.schematic || {};
  const pcb = snapshot.pcb || {};
  return {
    schema: snapshot.schema,
    label: snapshot.meta && snapshot.meta.label || null,
    capturedAt: snapshot.meta && snapshot.meta.capturedAt || null,
    projectName: snapshot.meta && snapshot.meta.project && snapshot.meta.project.name || null,
    cliVersion: snapshot.meta && snapshot.meta.cli && snapshot.meta.cli.version || null,
    schematic: {
      pages: Array.isArray(sch.pages) ? sch.pages.length : null,
      components: Array.isArray(sch.components) ? sch.components.length : null,
      wires: Array.isArray(sch.wires) ? sch.wires.length : null,
      texts: Array.isArray(sch.texts) ? sch.texts.length : null,
      rectangles: (sch.pages || []).reduce((sum, page) => sum + ((page && page.rectangles) || []).length, 0),
      ercStatus: sch.erc && sch.erc.status || 'unknown',
      ercErrors: sch.erc && sch.erc.counts && sch.erc.counts.error,
      ercWarnings: sch.erc && sch.erc.counts && sch.erc.counts.warn,
      bomRows: sch.bom && sch.bom.rowCount,
      netlistComponents: sch.netlist && sch.netlist.stats && sch.netlist.stats.components,
      netlistNets: sch.netlist && sch.netlist.stats && sch.netlist.stats.nets
    },
    pcb: {
      boards: Array.isArray(pcb.pcbs) ? pcb.pcbs.length : null,
      components: Array.isArray(pcb.components) ? pcb.components.length : null,
      lines: Array.isArray(pcb.lines) ? pcb.lines.length : null,
      vias: Array.isArray(pcb.vias) ? pcb.vias.length : null,
      pours: Array.isArray(pcb.pours) ? pcb.pours.length : null,
      strings: Array.isArray(pcb.strings) ? pcb.strings.length : null,
      pads: Array.isArray(pcb.pads) ? pcb.pads.length : null,
      nets: Array.isArray(pcb.nets) ? pcb.nets.length : null,
      attributes: Array.isArray(pcb.attributes) ? pcb.attributes.length : null,
      designators: Array.isArray(pcb.designators) ? pcb.designators.length : null,
      visibleDesignators: Array.isArray(pcb.designators)
        ? pcb.designators.filter((item) => item && item.ValueVisible === true).length
        : null,
      drcStatus: pcb.drc && pcb.drc.status || 'unknown',
      drcTotal: pcb.drc && pcb.drc.totalCount,
      dfmStatus: pcb.dfm && pcb.dfm.status || 'unknown',
      dfmReason: pcb.dfm && pcb.dfm.reason || null,
      ratlinesStatus: pcb.ratlines && pcb.ratlines.status || 'unknown',
      ratlinesTotal: pcb.ratlines && pcb.ratlines.total,
      boardBounds: pcb.boardBounds || null,
      bomRows: pcb.bom && pcb.bom.rowCount,
      netlistComponents: pcb.netlist && pcb.netlist.stats && pcb.netlist.stats.components,
      netlistNets: pcb.netlist && pcb.netlist.stats && pcb.netlist.stats.nets
    }
  };
}

function ensureDirectory(dir) {
  fs.mkdirSync(path.resolve(dir), { recursive: true });
  return path.resolve(dir);
}

module.exports = {
  round,
  finite,
  text,
  unwrapResult,
  decodeFilePayload,
  parseBomPayload,
  parseNetlistPayload,
  refKey,
  normalizeErc,
  normalizeDrc,
  normalizeDfm,
  normalizeRatlines,
  clonePlainValue,
  roundedRectPathPoints,
  polygonPoints,
  polygonDetails,
  isPolygonClosed,
  pointInPolygon,
  polygonRecord,
  validClosedPolygon,
  componentPadIds,
  padsOfComponent,
  collectHeatViaCandidates,
  parsePolyPath,
  parseOutlinePolylinePoints,
  parseOutlineSource,
  transformPolyPath,
  boundsOfPoints,
  normalizeBox,
  extractBoardBounds,
  segmentAngle,
  bendAngleDegrees,
  pointToSegmentDistance,
  rectIntersects,
  rectInside,
  pointInside,
  segmentIntersectsRect,
  rectBorderIntersectsBox,
  segmentsIntersect,
  rectPolygonIntersects,
  rectBorderPolygonIntersects,
  polygonPolygonIntersects,
  rectInsidePolygon,
  statusCounts,
  summarizeSnapshot,
  ensureDirectory
};
