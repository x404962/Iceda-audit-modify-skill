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

function polygonPoints(polygon) {
  const source = polygon && Array.isArray(polygon.polygon) ? polygon.polygon : polygon;
  if (!Array.isArray(source) || source.length < 4) return [];
  const nums = source.filter((value) => typeof value === 'number' && Number.isFinite(value));
  const points = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    points.push([nums[i], nums[i + 1]]);
  }
  return points;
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
  polygonPoints,
  boundsOfPoints,
  extractBoardBounds,
  segmentAngle,
  bendAngleDegrees,
  pointToSegmentDistance,
  rectIntersects,
  rectInside,
  pointInside,
  statusCounts,
  summarizeSnapshot,
  ensureDirectory
};
