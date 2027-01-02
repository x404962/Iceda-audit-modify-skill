#!/usr/bin/env node
'use strict';

const path = require('path');
const jlc = require('./jlc');
const common = require('./common');
const planLib = require('./plan');
const routingOpt = require('./routing-opt');

const AUDIT_SCHEMA = 'jlc-eda-live/audit/1';
const VALID_STATUSES = new Set([
  'pass',
  'warning',
  'error',
  'not_applicable',
  'unknown',
  'blocked',
  'manual'
]);
const ACTION_TYPES = Object.freeze([
  '自动检测',
  '自动修改',
  '需工程判断'
]);

function evidence(source, detail, data) {
  const item = { source, detail };
  if (data !== undefined) item.data = data;
  return item;
}

function makeRule(input) {
  return {
    id: input.id,
    category: input.category,
    group: input.group || input.category,
    name: input.name,
    actionType: input.actionType,
    severity: input.severity || 'warning',
    status: VALID_STATUSES.has(input.status) ? input.status : 'unknown',
    evidence: Array.isArray(input.evidence) ? input.evidence : [],
    suggestion: input.suggestion || '',
    metrics: input.metrics || null
  };
}

function pageTitleValue(titleBlock, key) {
  const entry = titleBlock && titleBlock[key];
  if (entry && typeof entry === 'object') return common.text(entry.value);
  return common.text(entry);
}

function componentDesignatorSet(components) {
  return new Set((components || [])
    .map((item) => common.text(item && (item.Designator || item.ref)))
    .filter(Boolean));
}

function splitDesignators(value) {
  return common.text(value)
    .split(/[,，;；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

// 丝印只对阻焊开窗（焊盘、开窗过孔）和其他丝印敏感；普通盖油走线/过孔不构成丝印碰撞。
function silkViaExposed(via) {
  if (!via || typeof via !== 'object') return false;
  const expansion = common.finite(via.SolderMaskExpansion);
  return expansion !== null && expansion > 0;
}

function isConnectorLikeComponent(component) {
  if (!component || typeof component !== 'object') return false;
  const designator = common.text(component.Designator).toUpperCase();
  const footprintName = common.text(component.Footprint && component.Footprint.name).toUpperCase();
  const componentName = common.text(component.Component && component.Component.name).toUpperCase();
  const text = `${designator} ${footprintName} ${componentName}`;
  if (/^J\d+/.test(designator)) return true;
  return /TYPE-C|TYPE C|USB|CONN|HEADER|HDR|SOCKET|PLUG|JST|PH[0-9]|端子|排针|插座|连接器/.test(text);
}

function bomDesignatorSet(bom) {
  const out = new Set();
  for (const row of bom && bom.rows || []) {
    const values = [row.Designator, row.Designators, row['位号'], row.Reference, row.References];
    for (const value of values) {
      for (const ref of splitDesignators(value)) out.add(ref);
    }
  }
  return out;
}

function normalizeBomRows(bom) {
  const rows = bom && Array.isArray(bom.rows) ? bom.rows : [];
  return rows.map((row) => {
    const value = common.text(
      row.Value || row.Comment || row['值'] || row['规格'] || row.ValueName
    );
    const footprint = common.text(
      row.Footprint || row['封装'] || row.Package
    );
    const quantity = common.finite(row.Quantity || row.Qty || row['数量']) || 0;
    const designators = splitDesignators(
      row.Designator || row.Designators || row['位号'] || row.Reference || row.References
    );
    return { value, footprint, quantity, designators };
  });
}

function netlistComponentMap(netlist) {
  const out = new Map();
  for (const component of netlist && netlist.components || []) {
    const ref = common.text(component.ref);
    if (ref) out.set(ref, component);
  }
  return out;
}

function canonicalNetlist(netlist) {
  const out = {};
  for (const [name, pins] of Object.entries(netlist && netlist.nets || {})) {
    out[name] = (Array.isArray(pins) ? pins : [])
      .map((pin) => String(pin))
      .sort((a, b) => common.refKey(a).localeCompare(common.refKey(b), 'en', { numeric: true }));
  }
  return out;
}

function comparableNetlist(netlist) {
  const comps = (netlist && netlist.components || [])
    .map((component) => ({
      ref: common.text(component.ref),
      pins: Object.entries(component.pins || {})
        .map(([pin, net]) => `${pin}:${common.text(net)}`)
        .sort()
    }))
    .sort((a, b) => common.refKey(a.ref).localeCompare(common.refKey(b.ref), 'en', { numeric: true }));
  const nets = canonicalNetlist(netlist);
  return {
    components: comps,
    nets: Object.keys(nets).sort().map((name) => ({ name, pins: nets[name] }))
  };
}

function estimateTextWidth(content, fontSize) {
  const size = common.finite(fontSize) || 15;
  let units = 0;
  for (const character of String(content || '')) {
    if (/[\u2e80-\u9fff\uff00-\uffef]/.test(character)) units += 1;
    else if (/\s/.test(character)) units += 0.35;
    else units += 0.58;
  }
  return units * size;
}

function textBox(item, contentKey, fallbackFontSize) {
  const real = common.normalizeBox(item && item.BBox);
  if (real) return real;
  const x = common.finite(item && (item.X !== undefined ? item.X : item.x));
  const y = common.finite(item && (item.Y !== undefined ? item.Y : item.y));
  if (x === null || y === null) return null;
  const content = common.text(item && (item[contentKey] !== undefined ? item[contentKey] : item.Content));
  const font = common.finite(item && (item.FontSize !== undefined ? item.FontSize : item.fontSize))
    || fallbackFontSize;
  const width = Math.max(12, estimateTextWidth(content, font));
  const height = Math.max(12, font * 1.35);
  return {
    minX: x,
    minY: y - height,
    maxX: x + width,
    maxY: y + height * 0.25,
    width,
    height
  };
}

function expandBox(box, amount) {
  if (!box) return null;
  const delta = Math.max(0, common.finite(amount) || 0);
  return common.normalizeBox({
    minX: box.minX - delta,
    minY: box.minY - delta,
    maxX: box.maxX + delta,
    maxY: box.maxY + delta
  });
}

function silkLayer(value) {
  const layer = common.finite(value);
  return layer === 3 || layer === 4;
}

function padBox(pad) {
  const real = common.normalizeBox(pad && pad.BBox);
  if (real) return real;
  const center = padCenter(pad);
  const size = padShapeSize(pad);
  if (!center || size.width === null || size.height === null) return null;
  const rotation = (common.finite(pad && pad.Rotation) || 0) * Math.PI / 180;
  const cos = Math.abs(Math.cos(rotation));
  const sin = Math.abs(Math.sin(rotation));
  const halfWidth = (cos * size.width + sin * size.height) / 2;
  const halfHeight = (sin * size.width + cos * size.height) / 2;
  return common.normalizeBox({
    minX: center.x - halfWidth,
    minY: center.y - halfHeight,
    maxX: center.x + halfWidth,
    maxY: center.y + halfHeight
  });
}

function pcbLineSegment(line) {
  if (!line || typeof line !== 'object') return null;
  const x1 = common.finite(line.StartX);
  const y1 = common.finite(line.StartY);
  const x2 = common.finite(line.EndX);
  const y2 = common.finite(line.EndY);
  if ([x1, y1, x2, y2].includes(null)) return null;
  return {
    x1,
    y1,
    x2,
    y2,
    width: Math.max(0, common.finite(line.LineWidth) || 0)
  };
}

function polylineSegments(item) {
  const polygon = item && item.Polygon;
  const points = common.polygonPoints(polygon);
  if (points.length < 2) return [];
  const width = Math.max(0, common.finite(item && item.LineWidth) || 0);
  const segments = [];
  for (let i = 0; i + 1 < points.length; i += 1) {
    segments.push({
      x1: points[i][0],
      y1: points[i][1],
      x2: points[i + 1][0],
      y2: points[i + 1][1],
      width
    });
  }
  return segments;
}

function pointBelongsToSegment(segment, x, y) {
  return common.pointToSegmentDistance(x, y, segment.x1, segment.y1, segment.x2, segment.y2)
    <= (segment.width || 0) / 2 + 1e-6;
}

function segmentsWithinDistance(a, b) {
  if (common.segmentIntersectsRect(a.x1, a.y1, a.x2, a.y2, {
    minX: Math.min(b.x1, b.x2),
    minY: Math.min(b.y1, b.y2),
    maxX: Math.max(b.x1, b.x2),
    maxY: Math.max(b.y1, b.y2)
  })) {
    const o1 = orientation(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1);
    const o2 = orientation(a.x1, a.y1, a.x2, a.y2, b.x2, b.y2);
    const o3 = orientation(b.x1, b.y1, b.x2, b.y2, a.x1, a.y1);
    const o4 = orientation(b.x1, b.y1, b.x2, b.y2, a.x2, a.y2);
    if (o1 !== o2 && o3 !== o4) return true;
  }
  const threshold = (a.width || 0) / 2 + (b.width || 0) / 2;
  return Math.min(
    common.pointToSegmentDistance(a.x1, a.y1, b.x1, b.y1, b.x2, b.y2),
    common.pointToSegmentDistance(a.x2, a.y2, b.x1, b.y1, b.x2, b.y2),
    common.pointToSegmentDistance(b.x1, b.y1, a.x1, a.y1, a.x2, a.y2),
    common.pointToSegmentDistance(b.x2, b.y2, a.x1, a.y1, a.x2, a.y2)
  ) <= threshold + 1e-6;
}

function geometryBox(item, kind) {
  const real = common.normalizeBox(item && item.BBox);
  if (real) return real;
  const halfWidth = Math.max(0, common.finite(item && item.LineWidth) || 0) / 2;
  if (kind === 'line') {
    const segment = pcbLineSegment(item);
    if (!segment) return null;
    return common.normalizeBox({
      minX: Math.min(segment.x1, segment.x2) - halfWidth,
      minY: Math.min(segment.y1, segment.y2) - halfWidth,
      maxX: Math.max(segment.x1, segment.x2) + halfWidth,
      maxY: Math.max(segment.y1, segment.y2) + halfWidth
    });
  }
  if (kind === 'polyline') {
    const bounds = common.boundsOfPoints(common.polygonPoints(item && item.Polygon));
    return bounds ? expandBox(bounds, halfWidth) : null;
  }
  return null;
}

function geometrySegments(item, kind) {
  if (kind === 'line') {
    const segment = pcbLineSegment(item);
    return segment ? [segment] : [];
  }
  if (kind === 'polyline') return polylineSegments(item);
  return [];
}

function geometryIntersectsBox(geometry, box) {
  if (!geometry || !geometry.box || !box || !common.rectIntersects(geometry.box, box)) return false;
  if (!geometry.segments.length) return true;
  const width = geometry.segments.reduce((max, segment) => Math.max(max, segment.width || 0), 0);
  const expanded = expandBox(box, width / 2);
  return geometry.segments.some((segment) =>
    common.segmentIntersectsRect(segment.x1, segment.y1, segment.x2, segment.y2, expanded)
  );
}

function geometryIntersectsGeometry(left, right) {
  if (!left || !right || !left.box || !right.box || !common.rectIntersects(left.box, right.box)) {
    return false;
  }
  if (!left.segments.length || !right.segments.length) return true;
  for (const a of left.segments) {
    for (const b of right.segments) {
      if (segmentsWithinDistance(a, b)) return true;
    }
  }
  return false;
}

function geometryIntersectsTrace(geometry, trace) {
  if (!geometry || !geometry.box || !trace || !common.rectIntersects(geometry.box, trace.box || geometry.box)) {
    return false;
  }
  if (!geometry.segments.length) {
    return common.segmentIntersectsRect(
      trace.x1,
      trace.y1,
      trace.x2,
      trace.y2,
      expandBox(geometry.box, trace.width / 2)
    );
  }
  return geometry.segments.some((segment) => segmentsWithinDistance(segment, trace));
}

function collisionSample(category, source, target, box, extra) {
  const sourceItem = source || {};
  const sourceSample = {
    type: sourceItem.type !== undefined ? sourceItem.type : null,
    id: common.text(sourceItem.id) || null,
    content: sourceItem.content === undefined ? null : common.text(sourceItem.content),
    layer: common.finite(sourceItem.layer),
    bbox: box || null
  };
  if (sourceItem.sourceType) sourceSample.sourceType = sourceItem.sourceType;
  if (sourceItem.componentId) sourceSample.componentId = common.text(sourceItem.componentId) || null;
  const targetItem = target || null;
  let targetSample = null;
  if (targetItem) {
    targetSample = {
      type: targetItem.type !== undefined ? targetItem.type : null,
      id: common.text(targetItem.id) || null,
      layer: common.finite(targetItem.layer)
    };
    if (targetItem.sourceType) targetSample.sourceType = targetItem.sourceType;
    if (targetItem.componentId) targetSample.componentId = common.text(targetItem.componentId) || null;
  }
  return Object.assign({
    category,
    source: sourceSample,
    target: targetItem ? targetSample : null
  }, extra || {});
}

function wireSegment(wire) {
  const line = wire && wire.Line;
  if (!Array.isArray(line) || line.length < 4) return null;
  const x1 = common.finite(line[0]);
  const y1 = common.finite(line[1]);
  const x2 = common.finite(line[2]);
  const y2 = common.finite(line[3]);
  if ([x1, y1, x2, y2].includes(null)) return null;
  return { x1, y1, x2, y2 };
}

function orientation(ax, ay, bx, by, cx, cy) {
  const value = (by - ay) * (cx - bx) - (bx - ax) * (cy - by);
  if (Math.abs(value) < 1e-6) return 0;
  return value > 0 ? 1 : 2;
}

function segmentsIntersect(a, b) {
  const o1 = orientation(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1);
  const o2 = orientation(a.x1, a.y1, a.x2, a.y2, b.x2, b.y2);
  const o3 = orientation(b.x1, b.y1, b.x2, b.y2, a.x1, a.y1);
  const o4 = orientation(b.x1, b.y1, b.x2, b.y2, a.x2, a.y2);
  if (o1 !== o2 && o3 !== o4) return true;
  return false;
}

function countSchematicCrossings(wires) {
  const segmentWires = (wires || [])
    .map((wire) => ({ wire, segment: wireSegment(wire) }))
    .filter((item) => item.segment);
  let crossings = 0;
  for (let i = 0; i < segmentWires.length; i += 1) {
    for (let j = i + 1; j < segmentWires.length; j += 1) {
      const a = segmentWires[i];
      const b = segmentWires[j];
      if (common.text(a.wire.Net) && common.text(a.wire.Net) === common.text(b.wire.Net)) continue;
      if (segmentsIntersect(a.segment, b.segment)) crossings += 1;
    }
  }
  return crossings;
}

function componentProperty(component, key) {
  return common.text(component && component.OtherProperty && component.OtherProperty[key]);
}

function componentHasAnyProperty(component, keys) {
  const props = component && component.OtherProperty || {};
  const normalized = new Map(
    Object.entries(props).map(([key, value]) => [
      key.toLowerCase().replace(/[\s_()\-]+/g, ''),
      common.text(value)
    ])
  );
  return keys.some((key) => {
    const value = normalized.get(key.toLowerCase().replace(/[\s_()\-]+/g, ''));
    return Boolean(value);
  });
}

function pinNetSet(netlist, designator) {
  const component = netlistComponentMap(netlist).get(designator);
  return new Set(Object.values(component && component.pins || {}).map(common.text).filter(Boolean));
}

function looksLikePowerInputConnector(component, netlist) {
  const text = [
    component && component.Designator,
    component && component.Name,
    component && component.Component && component.Component.name,
    component && component.Symbol && component.Symbol.name,
    component && component.Footprint && component.Footprint.name
  ].map(common.text).join(' ');
  const nets = pinNetSet(netlist, component && component.Designator);
  const isConnector = /(^J|CONN|USB|TYPE-?C|HEADER|TERMINAL|PH2|接插件|接口)/i.test(text);
  const hasExternalPower = [...nets].some((net) => /^(VBUS|VIN|DCIN|USB_?5V|\+5V)$/i.test(net));
  return isConnector && hasExternalPower;
}

function protectionDeviceCandidates(components) {
  return (components || []).filter((component) => {
    const description = [
      component && component.Designator,
      component && component.Name,
      component && component.Component && component.Component.name,
      componentProperty(component, 'Description'),
      componentProperty(component, 'LCSC Part Name')
    ].map(common.text).join(' ');
    if (/^LED/i.test(common.text(component && component.Designator))) return false;
    return /(TVS|ESD|保险丝|自恢复|FUSE|SCHOTTKY|肖特基|MOSFET|PMOS|NMOS|防反接)/i.test(description);
  });
}

function normalizeAngle(angle) {
  if (angle === null || !Number.isFinite(angle)) return null;
  return angle;
}

function analyzeBends(lines) {
  const endpointMap = new Map();
  for (const line of lines || []) {
    const layer = common.finite(line && line.Layer);
    const net = common.text(line && line.Net);
    const startX = common.finite(line && line.StartX);
    const startY = common.finite(line && line.StartY);
    const endX = common.finite(line && line.EndX);
    const endY = common.finite(line && line.EndY);
    if (layer === null || [startX, startY, endX, endY].includes(null)) continue;
    const add = (x, y, otherX, otherY) => {
      const key = `${layer}|${net}|${x.toFixed(3)}|${y.toFixed(3)}`;
      if (!endpointMap.has(key)) endpointMap.set(key, []);
      endpointMap.get(key).push({ x, y, otherX, otherY, line });
    };
    add(startX, startY, endX, endY);
    add(endX, endY, startX, startY);
  }

  const counts = { bends: 0, acute: 0, right: 0, diagonal45: 0, straight: 0, oblique: 0 };
  const acuteSamples = [];
  const obliqueSamples = [];
  for (const entries of endpointMap.values()) {
    if (entries.length < 2) continue;
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i];
        const b = entries[j];
        const angle = normalizeAngle(common.bendAngleDegrees(
          a.otherX, a.otherY, a.x, a.y, b.otherX, b.otherY
        ));
        if (angle === null) continue;
        counts.bends += 1;
        if (Math.abs(angle - 180) <= 10) {
          counts.straight += 1;
        } else if (Math.abs(angle - 135) <= 12) {
          counts.diagonal45 += 1;
        } else if (Math.abs(angle - 90) <= 10) {
          counts.right += 1;
        } else if (angle < 75) {
          counts.acute += 1;
          if (acuteSamples.length < 8) {
            acuteSamples.push({
              x: common.round(a.x),
              y: common.round(a.y),
              layer: common.finite(a.line.Layer),
              net: common.text(a.line.Net),
              angle: common.round(angle, 1),
              primitiveIds: [
                common.text(a.line.PrimitiveId),
                common.text(b.line.PrimitiveId)
              ]
            });
          }
        } else {
          counts.oblique += 1;
          if (obliqueSamples.length < 8) {
            obliqueSamples.push({
              x: common.round(a.x),
              y: common.round(a.y),
              layer: common.finite(a.line.Layer),
              net: common.text(a.line.Net),
              angle: common.round(angle, 1)
            });
          }
        }
      }
    }
  }
  return { counts, acuteSamples, obliqueSamples };
}

function padShapeSize(pad) {
  const shape = Array.isArray(pad && pad.Pad) ? pad.Pad : [];
  const width = common.finite(shape[1]);
  const height = common.finite(shape[2]);
  return {
    width: width === null ? null : Math.abs(width),
    height: height === null ? null : Math.abs(height)
  };
}

function holeSize(pad) {
  const hole = pad && pad.Hole;
  if (hole === null || hole === undefined) return null;
  if (Array.isArray(hole)) {
    const values = hole.slice(1).map(common.finite).filter((value) => value !== null).map(Math.abs);
    return values.length ? Math.max(...values) : null;
  }
  const value = common.finite(hole);
  return value === null ? null : Math.abs(value);
}

function padAnnularRing(pad) {
  const size = padShapeSize(pad);
  if (size.width === null || size.height === null) return null;
  const hole = pad && pad.Hole;
  if (hole === null || hole === undefined) return null;

  const padRotation = (common.finite(pad.Rotation) ?? 0) * Math.PI / 180;
  const holeRotation = (common.finite(pad.HoleRotation) ?? 0) * Math.PI / 180;
  const outerWidth = Math.abs(Math.cos(padRotation)) * size.width
    + Math.abs(Math.sin(padRotation)) * size.height;
  const outerHeight = Math.abs(Math.sin(padRotation)) * size.width
    + Math.abs(Math.cos(padRotation)) * size.height;

  let holeWidth;
  let holeHeight;
  if (Array.isArray(hole)) {
    const type = common.text(hole[0]).toUpperCase();
    const diameter = Math.abs(common.finite(hole[1]) ?? NaN);
    if (!Number.isFinite(diameter)) return null;
    if (type === 'SLOT') {
      const length = Math.abs(common.finite(hole[2]) ?? diameter);
      const slotLength = Math.max(diameter, length);
      // SLOT 的 length 默认沿 X 轴，再应用 HoleRotation；不旋转时按最大孔径处理。
      holeWidth = Math.abs(Math.cos(holeRotation)) * slotLength
        + Math.abs(Math.sin(holeRotation)) * diameter;
      holeHeight = Math.abs(Math.sin(holeRotation)) * slotLength
        + Math.abs(Math.cos(holeRotation)) * diameter;
    } else {
      holeWidth = diameter;
      holeHeight = diameter;
    }
  } else {
    const diameter = Math.abs(common.finite(hole) ?? NaN);
    if (!Number.isFinite(diameter)) return null;
    holeWidth = diameter;
    holeHeight = diameter;
  }

  const offsetX = Math.abs(common.finite(pad.HoleOffsetX) ?? 0);
  const offsetY = Math.abs(common.finite(pad.HoleOffsetY) ?? 0);
  return Math.min(
    (outerWidth - holeWidth) / 2 - offsetX,
    (outerHeight - holeHeight) / 2 - offsetY
  );
}

function padCenter(pad) {
  const x = common.finite(pad && pad.X);
  const y = common.finite(pad && pad.Y);
  return x === null || y === null ? null : { x, y };
}

function componentIdOf(component) {
  if (!component || typeof component !== 'object') return null;
  const id = common.text(component.PrimitiveId !== undefined ? component.PrimitiveId : component.primitiveId);
  return id || null;
}

function padsOfComponent(pcb, component) {
  // 通过组件 Pads 显式引用建立焊盘归属，禁止用 PrimitiveId.startsWith 猜测。
  return common.padsOfComponent(pcb, component);
}

function padComponentMap(pcb) {
  const map = new Map();
  for (const component of (pcb && pcb.components) || []) {
    const componentId = componentIdOf(component);
    for (const pad of common.padsOfComponent(pcb, component)) {
      const padId = common.text(pad && (pad.PrimitiveId !== undefined ? pad.PrimitiveId : pad.primitiveId));
      if (padId && !map.has(padId)) map.set(padId, componentId);
    }
  }
  return map;
}

function builtinSilkSegments(record, strokeWidth) {
  const rawSegments = record && Array.isArray(record.segments) ? record.segments : [];
  const segments = [];
  for (const segment of rawSegments) {
    const x1 = common.finite(segment && (segment.startX !== undefined ? segment.startX : segment.x1));
    const y1 = common.finite(segment && (segment.startY !== undefined ? segment.startY : segment.y1));
    const x2 = common.finite(segment && (segment.endX !== undefined ? segment.endX : segment.x2));
    const y2 = common.finite(segment && (segment.endY !== undefined ? segment.endY : segment.y2));
    if ([x1, y1, x2, y2].includes(null)) continue;
    segments.push({ x1, y1, x2, y2, width: strokeWidth });
  }
  return segments;
}

function segmentsBox(segments, strokeWidth) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const segment of segments || []) {
    if (!segment || [segment.x1, segment.y1, segment.x2, segment.y2].some((value) => !Number.isFinite(value))) {
      continue;
    }
    minX = Math.min(minX, segment.x1, segment.x2);
    minY = Math.min(minY, segment.y1, segment.y2);
    maxX = Math.max(maxX, segment.x1, segment.x2);
    maxY = Math.max(maxY, segment.y1, segment.y2);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const half = Math.max(0, strokeWidth || 0) / 2;
  return common.normalizeBox({
    minX: minX - half,
    minY: minY - half,
    maxX: maxX + half,
    maxY: maxY + half
  });
}

function builtinSilkGeometry(record, componentId, fallbackIndex, idCounts) {
  const layer = common.finite(record.layer !== undefined ? record.layer : record.Layer);
  const strokeWidth = Math.max(0, common.finite(record.strokeWidth !== undefined
    ? record.strokeWidth
    : (record.LineWidth !== undefined ? record.LineWidth : record.width)) || 0);
  let segments = builtinSilkSegments(record, strokeWidth);
  let box = common.normalizeBox(record.BBox);
  const hasBBox = Boolean(box);
  if (!segments.length && common.validClosedPolygon(record)) {
    const polygon = common.polygonRecord(record);
    if (polygon) {
      if (!box) box = common.normalizeBox(polygon.BBox);
      const polygonWidth = common.finite(polygon.strokeWidth);
      segments = builtinSilkSegments(
        { segments: polygon.segments },
        polygonWidth === null ? strokeWidth : polygonWidth
      );
    }
  }
  if (!box) box = segmentsBox(segments, strokeWidth);
  if (!box && !segments.length) return null;
  const primitiveId = common.text(
    record.primitiveId !== undefined ? record.primitiveId : record.PrimitiveId
  ) || null;
  const sourceRecordId = common.text(record.sourceRecordId) || null;
  const baseId = (componentId ? componentId + ':' : '')
    + (primitiveId || sourceRecordId || String(fallbackIndex));
  const seen = idCounts.get(baseId) || 0;
  idCounts.set(baseId, seen + 1);
  const id = seen === 0 ? baseId : baseId + '#' + String(seen + 1);
  return {
    type: 'silk-builtin',
    sourceType: 'footprint-builtin',
    id,
    recordId: id,
    primitiveId,
    sourceRecordId,
    componentId: componentId || null,
    designator: common.text(record.designator) || null,
    layer,
    box,
    segments,
    hasBBox,
    complete: record.complete === true
  };
}

function nearestDistance(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

// 2027-01-01：电源/地网名统一口径（供线宽、过孔、地回流与去耦分析共用，避免各规则正则漂移）。
function isGroundNetName(net) {
  return /^(?:[ADP]?GND|VSS|VEE|GROUND|0V)$/i.test(common.text(net));
}

function isPowerNetName(net) {
  const name = common.text(net);
  if (!name) return false;
  if (isGroundNetName(name)) return true;
  return /^(?:(?:[AD]?VCC|[AD]?VDD|VBUS|VSYS|VBAT|BAT[+-]?|VIN|VOUT|VSW|SW(?:_NODE)?|LX|PH|BST|VPH|VDDIO|V\d+V\d*|\d+V\d*|[+-]?\d+(?:\.\d+)?V[A-Z0-9_+-]*)(?:_[A-Z0-9]+)?)$/i.test(name);
}

const DECOUPLING_FAR_MIL = 250;

// 按 PCB 焊盘真实网络识别“电源网—地”去耦/滤波电容：用同网焊盘中心距衡量连接路径下界，
// 不再用“电容中心到最近 IC 中心”的粗略距离；缺少焊盘网络时保持空结果，不猜测。
function analyzeDecouplingPlacement(snapshot) {
  const pcb = (snapshot && snapshot.pcb) || {};
  const components = Array.isArray(pcb.components) ? pcb.components : [];
  const vias = Array.isArray(pcb.vias) ? pcb.vias : [];
  const entries = components.map((component) => {
    const designator = common.text(component && component.Designator);
    const pads = padsOfComponent(pcb, component).map((pad) => ({
      net: common.text(pad && pad.Net),
      padNumber: common.text(pad && pad.PadNumber),
      x: common.finite(pad && pad.X),
      y: common.finite(pad && pad.Y)
    })).filter((pad) => pad.net && pad.x !== null && pad.y !== null);
    return {
      designator,
      isCap: /^C\d+/i.test(designator),
      isIc: /^(?:U|IC)\d+/i.test(designator),
      pads
    };
  });
  const icPads = [];
  for (const entry of entries) {
    if (!entry.isIc) continue;
    for (const pad of entry.pads) icPads.push({ ref: entry.designator, pin: pad.padNumber, net: pad.net, x: pad.x, y: pad.y });
  }
  const groundVias = vias.map((via) => ({
    x: common.finite(via && via.X),
    y: common.finite(via && via.Y),
    ground: isGroundNetName(via && via.Net)
  })).filter((via) => via.ground && via.x !== null && via.y !== null);
  const items = [];
  for (const cap of entries) {
    if (!cap.isCap) continue;
    const powerPads = cap.pads.filter((pad) => isPowerNetName(pad.net) && !isGroundNetName(pad.net));
    const groundPads = cap.pads.filter((pad) => isGroundNetName(pad.net));
    if (!powerPads.length || !groundPads.length) continue;
    for (const powerPad of powerPads) {
      let nearest = null;
      for (const icPad of icPads) {
        if (icPad.net !== powerPad.net) continue;
        const distance = nearestDistance(powerPad, icPad);
        if (!nearest || distance < nearest.distance) {
          nearest = { ic: icPad.ref, pin: icPad.pin, distance };
        }
      }
      let groundViaDistance = null;
      for (const groundPad of groundPads) {
        for (const via of groundVias) {
          const distance = nearestDistance(groundPad, via);
          if (groundViaDistance === null || distance < groundViaDistance) groundViaDistance = distance;
        }
      }
      items.push({
        ref: cap.designator,
        powerNet: powerPad.net,
        groundNets: [...new Set(groundPads.map((pad) => pad.net))],
        nearestIc: nearest ? nearest.ic : null,
        nearestIcPin: nearest ? nearest.pin : null,
        padDistanceMil: nearest ? common.round(nearest.distance, 1) : null,
        groundViaDistanceMil: groundViaDistance === null ? null : common.round(groundViaDistance, 1),
        far: nearest ? nearest.distance > DECOUPLING_FAR_MIL : null,
        role: nearest ? 'decoupling' : 'power-filter'
      });
    }
  }
  items.sort((a, b) => (b.padDistanceMil === null ? -1 : b.padDistanceMil) - (a.padDistanceMil === null ? -1 : a.padDistanceMil));
  return { thresholdMil: DECOUPLING_FAR_MIL, items, far: items.filter((item) => item.far === true) };
}

function compareNetlists(schematicNetlist, pcbNetlist) {
  const left = comparableNetlist(schematicNetlist);
  const right = comparableNetlist(pcbNetlist);
  const leftText = JSON.stringify(left);
  const rightText = JSON.stringify(right);
  const leftRefs = new Set(left.components.map((item) => item.ref));
  const rightRefs = new Set(right.components.map((item) => item.ref));
  const missingInPcb = [...leftRefs].filter((ref) => !rightRefs.has(ref));
  const extraInPcb = [...rightRefs].filter((ref) => !leftRefs.has(ref));
  const leftNets = new Map(left.nets.map((item) => [item.name, item.pins.join(',')]));
  const rightNets = new Map(right.nets.map((item) => [item.name, item.pins.join(',')]));
  const netNames = new Set([...leftNets.keys(), ...rightNets.keys()]);
  const differingNets = [];
  for (const name of [...netNames].sort()) {
    if (leftNets.get(name) !== rightNets.get(name)) {
      differingNets.push({
        name,
        schematicPins: leftNets.get(name) || null,
        pcbPins: rightNets.get(name) || null
      });
    }
  }
  return {
    equal: leftText === rightText,
    missingInPcb,
    extraInPcb,
    differingNets
  };
}

function auditSnapshot(snapshot, options) {
  if (!snapshot || snapshot.schema !== 'jlc-eda-live/snapshot/1') {
    throw new Error('审计输入不是 jlc-eda-live/snapshot/1 快照');
  }
  const bomQuoteData = (options && options.bomQuote) || snapshot.bomQuote || null;
  const sch = Object.assign({}, snapshot.schematic || {});
  const pcb = Object.assign({}, snapshot.pcb || {});
  // 残缺快照兜底（schema 正确但集合字段缺失/为 null 时按空集合处理，不改变合法快照数值）。
  for (const key of ['pages', 'components', 'wires', 'texts', 'polygons', 'rectangles']) {
    if (!Array.isArray(sch[key])) sch[key] = [];
  }
  for (const key of ['components', 'pads', 'vias', 'lines', 'strings', 'pours', 'poured', 'fills', 'regions', 'traces', 'polygons']) {
    if (!Array.isArray(pcb[key])) pcb[key] = [];
  }
  const pages = sch.pages || [];
  const components = sch.components || [];
  const wires = sch.wires || [];
  const texts = sch.texts || [];
  const erc = sch.erc || {};
  const drc = pcb.drc || {};
  const dfm = pcb.dfm || {};
  const ratlines = pcb.ratlines || {};
  const netlist = sch.netlist || {};
  const pcbNetlist = pcb.netlist || {};
  const bom = sch.bom || {};
  const pcbBom = pcb.bom || {};
  const titleBlock = pages[0] && pages[0].titleBlockData || {};
  const rules = [];

  const formalModuleTitles = [];
  const descriptiveModuleTexts = [];
  let pageRectangleCount = 0;
  let pagePolygonCount = 0;
  let closedPolygonCount = 0;
  let incompletePolygonCount = 0;
  const polygonReadIssues = [];
  const polygonReadPages = [];
  for (const page of pages) {
    const pageName = page && page.name || null;
    const pageUuid = page && page.uuid || null;
    const rectangles = (page && page.rectangles || [])
      .map((item) => ({
        item,
        box: common.normalizeBox(item && item.BBox)
      }))
      .filter((entry) => entry.box);
    pageRectangleCount += rectangles.length;
    const pagePageStatus = snapshot.collectionStatus && snapshot.collectionStatus.pages
      ? snapshot.collectionStatus.pages[String(pageUuid || pageName || '')]
      : null;
    const pagePolygonRead = (page && page.collectionStatus && page.collectionStatus.polygons)
      || (pagePageStatus && pagePageStatus.polygons)
      || (page && (page.polygonReadStatus || page.polygonsStatus || page.polygonRead))
      || null;
    let pageReadOk = true;
    let pageReadStatus = 'ok';
    let pageReadError = null;
    if (pagePolygonRead && typeof pagePolygonRead === 'object') {
      const rawStatus = common.text(pagePolygonRead.status || pagePolygonRead.readStatus).toLowerCase();
      const failedByStatus = /fail|error|blocked/.test(rawStatus);
      pageReadOk = pagePolygonRead.ok === false || failedByStatus
        ? false
        : (pagePolygonRead.ok === true || rawStatus === 'ok' || rawStatus === '');
      if (pagePolygonRead.ok === undefined && rawStatus === '' && !Array.isArray(page && page.polygons)) {
        pageReadOk = false;
      }
      pageReadStatus = pageReadOk ? (rawStatus && !failedByStatus ? rawStatus : 'ok') : (rawStatus || 'failed');
      pageReadError = common.text(pagePolygonRead.error || pagePolygonRead.reason) || null;
    } else if (typeof pagePolygonRead === 'string') {
      const rawStatus = pagePolygonRead.trim().toLowerCase();
      pageReadOk = !/fail|error|blocked/.test(rawStatus);
      pageReadStatus = rawStatus || (pageReadOk ? 'ok' : 'failed');
    } else if (!(page && Array.isArray(page.polygons))) {
      pageReadOk = false;
      pageReadStatus = 'unavailable';
      pageReadError = '页面缺少 polygons 数组与多边形读取状态';
    }
    const rawPolygons = page && Array.isArray(page.polygons) ? page.polygons : [];
    polygonReadPages.push({
      pageName,
      pageUuid,
      readStatus: pageReadStatus,
      readOk: pageReadOk,
      error: pageReadError,
      polygonCount: rawPolygons.length,
      collectionStatus: pagePolygonRead && typeof pagePolygonRead === 'object' ? pagePolygonRead : null
    });
    if (!pageReadOk) {
      polygonReadIssues.push({
        pageName,
        pageUuid,
        readStatus: pageReadStatus,
        error: pageReadError
      });
    }
    const pagePolygons = [];
    for (const raw of rawPolygons) {
      if (!raw || typeof raw !== 'object') {
        incompletePolygonCount += 1;
        pagePolygons.push({ item: raw, record: null, valid: false, parseIncomplete: true, box: null });
        continue;
      }
      const parseIncomplete = Boolean(
        (raw.parseStatus && raw.parseStatus.complete === false)
        || raw.complete === false
      );
      const valid = !parseIncomplete && common.validClosedPolygon(raw);
      const record = common.polygonRecord(raw);
      const box = common.normalizeBox(raw.BBox) || (record && record.BBox) || null;
      if (parseIncomplete) incompletePolygonCount += 1;
      if (valid) closedPolygonCount += 1;
      pagePolygons.push({ item: raw, record, valid, parseIncomplete, box });
    }
    pagePolygonCount += pagePolygons.length;
    const validPagePolygons = pagePolygons.filter((entry) => entry.valid);
    for (const item of page && page.texts || []) {
      const content = common.text(item && item.Content);
      const box = textBox(item, 'Content', 14);
      const entry = {
        pageName,
        pageUuid,
        schematicName: page && page.schematicName || null,
        primitiveId: common.text(item && item.PrimitiveId) || null,
        content,
        box,
        bboxSource: item && item.BBoxSource
          || (item && common.normalizeBox(item.BBox) ? 'api-bbox' : box ? 'text-frame-estimate' : null)
      };
      if (content.startsWith('◆')) {
        const coveringRectangles = rectangles.filter((rectangle) =>
          entry.box && common.rectInside(entry.box, rectangle.box));
        const coveringPolygons = entry.box
          ? validPagePolygons.filter((polygon) => common.rectInsidePolygon(entry.box, polygon.item))
          : [];
        entry.covered = coveringRectangles.length > 0 || coveringPolygons.length > 0;
        entry.coveredBy = [
          ...coveringRectangles.map((rectangle) => ({
            primitiveId: common.text(rectangle.item && rectangle.item.PrimitiveId) || null,
            kind: 'rectangle',
            bbox: rectangle.box
          })),
          ...coveringPolygons.map((polygon) => ({
            primitiveId: common.text(polygon.item && (
              polygon.item.PrimitiveId !== undefined ? polygon.item.PrimitiveId : polygon.item.primitiveId
            )) || null,
            kind: 'polygon',
            bbox: polygon.box
          }))
        ];
        formalModuleTitles.push(entry);
      } else if (/模块|区域|说明[:：]/u.test(content)) {
        descriptiveModuleTexts.push(entry);
      }
    }
  }
  const polygonReadFailed = polygonReadIssues.length > 0;
  const polygonReadStatus = polygonReadFailed ? 'failed' : 'ok';
  const coveredModuleTitles = formalModuleTitles.filter((item) => item.covered);
  const uncoveredModuleTitles = formalModuleTitles.filter((item) => !item.covered);
  const modulePageLayouts = pages.map((page) => planLib.analyzeSchematicPageFrames(page));
  const moduleResults = modulePageLayouts.flatMap((layout) => layout.moduleResults || []);
  const moduleAggregate = modulePageLayouts.reduce((acc, layout) => {
    const agg = layout.aggregate || {};
    acc.expectedOwnedContentCount += agg.expectedOwnedContentCount || 0;
    acc.coveredOwnedContentCount += agg.coveredOwnedContentCount || 0;
    acc.missingOwnedObjects.push(...(agg.missingOwnedObjects || []));
    acc.intrudingObjects.push(...(agg.intrudingObjects || []));
    acc.borderConflicts.push(...(agg.borderConflicts || []));
    acc.frameCandidates.push(...(agg.frameCandidates || []));
    return acc;
  }, {
    expectedOwnedContentCount: 0,
    coveredOwnedContentCount: 0,
    missingOwnedObjects: [],
    intrudingObjects: [],
    borderConflicts: [],
    frameCandidates: []
  });
  const ownedContentCoverage = moduleAggregate.expectedOwnedContentCount > 0
    ? moduleAggregate.coveredOwnedContentCount / moduleAggregate.expectedOwnedContentCount
    : 0;
  const missingOwnedContentCount = moduleAggregate.missingOwnedObjects.length;
  const contentConflictCount = moduleAggregate.intrudingObjects.length;
  const moduleOverlapCount = moduleResults.reduce((sum, item) => sum + (item.moduleOverlapCount || 0), 0);
  const borderConflictCount = moduleAggregate.borderConflicts.length;
  const titleBlockPages = modulePageLayouts.map((layout) => ({
    pageName: layout.page && layout.page.name || null,
    schematicName: layout.page && layout.page.schematicName || null,
    showTitleBlock: layout.page && layout.page.showTitleBlock === true,
    titleBlockAvoidanceStatus: layout.titleBlock.status,
    titleBlockGeometry: layout.titleBlock.geometry
  }));
  const badExistingModules = moduleResults.filter((result) => (
    result.selectedFrame && result.layoutStatus !== 'ok'
  ));
  const blockedModuleResults = moduleResults.filter((result) => result.layoutStatus !== 'ok');
  let modularZoneStatus;
  if (polygonReadFailed) {
    modularZoneStatus = 'blocked';
  } else if (incompletePolygonCount > 0) {
    modularZoneStatus = 'unknown';
  } else if (!formalModuleTitles.length) {
    modularZoneStatus = descriptiveModuleTexts.length ? 'manual' : 'not_applicable';
  } else if (badExistingModules.length > 0) {
    modularZoneStatus = 'manual';
  } else {
    modularZoneStatus = uncoveredModuleTitles.length ? 'warning' : 'pass';
  }
  const modularZoneSuggestion = modularZoneStatus === 'pass'
    ? `全部正式模块标题及其所属器件/引脚/导线/网络标签/说明文本均被同页真实矩形或有效闭合多边形完整包围（覆盖率 ${(ownedContentCoverage * 100).toFixed(1)}%），无内容侵入、模块重叠或标题栏/边界冲突；标题策略 preserve-original 未强制统一角落，如业务要求统一角落/统一 inset 需人工处理。`
    : modularZoneStatus === 'warning'
      ? '使用 sch.add_rectangle 为尚未被完整模块框覆盖的正式模块创建页面内矩形；自动规划会避开器件、引脚、导线、文本、既有矩形、有效闭合多边形、固定障碍和已确认标题栏。'
      : modularZoneStatus === 'manual' && badExistingModules.length > 0
        ? (missingOwnedContentCount > 0 || contentConflictCount > 0 || moduleOverlapCount > 0
          ? `既有模块框虽覆盖标题但未完整包围所属内容（缺失 ${missingOwnedContentCount} 项、内容侵入 ${contentConflictCount} 项、模块重叠 ${moduleOverlapCount} 项、边界/标题栏冲突 ${borderConflictCount} 项）；默认流程不会删除或覆盖来源不明/用户图形，请恢复旧版运行前备份后重跑、人工删除旧框后重跑，或在可证明旧框来源且未修改时显式使用受控修复模式 --repair-existing-frames。`
          : `模块框内容覆盖完整，但存在标题栏几何不可用/需人工确认、页面边界或标题策略阻塞（边界/标题栏冲突 ${borderConflictCount} 项、titlePolicySatisfied=${moduleResults.every((item) => item.titlePolicySatisfied === true)}）；请人工确认标题栏 BBox、标题策略或边界后重跑，不得声称已避让标题栏。`)
        : modularZoneStatus === 'unknown'
          ? '存在解析不完整或未闭合的页面多边形，无法确认模块标题是否被闭合多边形完整包围；请修复多边形路径或重新读取页面，必要时使用 sch.add_rectangle 补充分区矩形。'
          : modularZoneStatus === 'blocked'
            ? '页面多边形读取失败，无法确认模块标题是否被闭合多边形完整包围；请检查多边形读取状态后重试，必要时使用 sch.add_rectangle 创建分区矩形。'
            : modularZoneStatus === 'manual'
              ? '模块布局存在需人工确认的阻塞项（标题策略/标题栏几何/空模块或无法确认来源的既有框）；请根据缺失对象、侵入对象和阻塞证据恢复备份、人工删除旧框或人工确认标题栏与统一角落要求。'
              : '未识别到模块标题或分区框，本项按当前证据不适用。';
  rules.push(makeRule({
    id: 'sch_modular_zone',
    category: '图纸标注与可读性',
    group: '11类基础规范',
    name: '模块化分区标注',
    actionType: '自动修改',
    severity: 'warning',
    status: modularZoneStatus,
    evidence: [
      evidence('schematic.pages.texts+rectangles+polygons.geometry', `实时读取到 ${texts.length} 条图面文本，其中“◆”正式模块标题 ${formalModuleTitles.length} 条，已被同页真实矩形或有效闭合多边形完整覆盖 ${coveredModuleTitles.length} 条，未覆盖 ${uncoveredModuleTitles.length} 条；页面现有矩形 ${pageRectangleCount} 个、多边形 ${pagePolygonCount} 个（闭合有效 ${closedPolygonCount} 个、解析不完整 ${incompletePolygonCount} 个），多边形读取状态 ${polygonReadStatus}${polygonReadFailed ? `（异常页面：${polygonReadIssues.map((item) => item.pageName || '未命名页面').join('、')}）` : ''}。`, {
        textCount: texts.length,
        formalTitleCount: formalModuleTitles.length,
        coveredTitleCount: coveredModuleTitles.length,
        uncoveredTitleCount: uncoveredModuleTitles.length,
        rectangleCount: pageRectangleCount,
        polygonCount: pagePolygonCount,
        closedPolygonCount,
        incompletePolygonCount,
        readStatus: polygonReadStatus,
        polygonReads: polygonReadPages,
        polygonReadIssues,
        descriptiveTextCount: descriptiveModuleTexts.length,
        titles: formalModuleTitles.map((item) => ({
          pageName: item.pageName,
          pageUuid: item.pageUuid,
          schematicName: item.schematicName,
          primitiveId: item.primitiveId,
          content: item.content,
          bbox: item.box,
          bboxSource: item.bboxSource,
          covered: item.covered,
          coveredBy: item.coveredBy
        })).slice(0, 30),
        uncoveredSamples: uncoveredModuleTitles.map((item) => ({
          pageName: item.pageName,
          primitiveId: item.primitiveId,
          content: item.content,
          bbox: item.box
        })).slice(0, 12),
        descriptiveTexts: descriptiveModuleTexts.map((item) => item.content).slice(0, 12),
        moduleResults,
        missingOwnedObjects: moduleAggregate.missingOwnedObjects.slice(0, 120),
        intrudingObjects: moduleAggregate.intrudingObjects.slice(0, 120),
        borderConflicts: moduleAggregate.borderConflicts.slice(0, 60),
        frameCandidates: moduleAggregate.frameCandidates.slice(0, 40),
        titleBlockPages
      })
    ],
    suggestion: modularZoneSuggestion,
    metrics: {
      textCount: texts.length,
      formalTitleCount: formalModuleTitles.length,
      coveredTitleCount: coveredModuleTitles.length,
      uncoveredTitleCount: uncoveredModuleTitles.length,
      rectangleCount: pageRectangleCount,
      polygonCount: pagePolygonCount,
      closedPolygonCount,
      incompletePolygonCount,
      readStatus: polygonReadStatus,
      descriptiveTextCount: descriptiveModuleTexts.length,
      expectedOwnedContentCount: moduleAggregate.expectedOwnedContentCount,
      coveredOwnedContentCount: moduleAggregate.coveredOwnedContentCount,
      ownedContentCoverage,
      missingOwnedContentCount,
      contentConflictCount,
      moduleOverlapCount,
      borderConflictCount,
      titleCornerUniform: moduleResults.length > 0 ? moduleResults.every((item) => item.titleCornerUniform === true) : null,
      titleInsetUniform: moduleResults.length > 0 ? moduleResults.every((item) => item.titleInsetUniform === true) : null,
      titlePolicySatisfied: moduleResults.length > 0 ? moduleResults.every((item) => item.titlePolicySatisfied === true) : null,
      titleBlockAvoidanceStatuses: titleBlockPages.reduce((acc, item) => {
        acc[item.titleBlockAvoidanceStatus] = (acc[item.titleBlockAvoidanceStatus] || 0) + 1;
        return acc;
      }, {}),
      moduleLayoutCount: moduleResults.length,
      blockedModuleCount: blockedModuleResults.length,
      badExistingModuleCount: badExistingModules.length
    }
  }));

  const paramProblems = [];
  const checkedParamRefs = [];
  for (const component of components) {
    const ref = common.text(component.Designator);
    if (/^R\d+/i.test(ref)) {
      const missing = ['Value', 'Tolerance', 'Power(Watts)']
        .filter((key) => !componentProperty(component, key));
      checkedParamRefs.push(ref);
      if (missing.length) paramProblems.push({ ref, missing });
    } else if (/^C\d+/i.test(ref)) {
      const missing = ['Value', 'Tolerance', 'Voltage Rating', 'Temperature Coefficient']
        .filter((key) => !componentProperty(component, key));
      checkedParamRefs.push(ref);
      if (missing.length) paramProblems.push({ ref, missing });
    } else if (/^L\d+/i.test(ref)) {
      const missing = [];
      if (!componentHasAnyProperty(component, ['Value', 'Inductance', '电感量'])) {
        missing.push('电感量(Value/Inductance)');
      }
      if (!componentHasAnyProperty(component, [
        'Saturation Current',
        'Saturation current',
        'Isat',
        '饱和电流'
      ])) {
        missing.push('饱和电流(Isat/Saturation Current)');
      }
      checkedParamRefs.push(ref);
      if (missing.length) paramProblems.push({ ref, missing });
    } else if (/^FB\d+/i.test(ref)) {
      const missing = [];
      if (!componentHasAnyProperty(component, [
        'Impedance',
        'Impedance@100MHz',
        'Rated Impedance',
        '额定阻抗',
        '阻抗'
      ])) {
        missing.push('磁珠阻抗(Impedance/Rated Impedance)');
      }
      if (!componentHasAnyProperty(component, [
        'Rated Current',
        'Current Rating',
        'Irated',
        '额定电流'
      ])) {
        missing.push('额定电流(Rated Current/Current Rating)');
      }
      checkedParamRefs.push(ref);
      if (missing.length) paramProblems.push({ ref, missing });
    }
  }
  rules.push(makeRule({
    id: 'sch_component_param_full',
    category: '图纸标注与可读性',
    group: '11类基础规范',
    name: '阻容感与磁珠电气参数完整',
    actionType: '自动检测',
    severity: 'warning',
    status: paramProblems.length ? 'warning' : 'pass',
    evidence: [
      evidence('schematic.components', `检查 ${checkedParamRefs.length} 个 R/C/L/FB 器件的参数属性，缺失或未识别 ${paramProblems.length} 个。`, {
        checkedDesignators: checkedParamRefs,
        incomplete: paramProblems.slice(0, 30),
        incompleteCount: paramProblems.length
      })
    ],
    suggestion: paramProblems.length
      ? '补齐电阻/电容的数值、精度、功率或耐压与材质，以及电感饱和电流、磁珠阻抗和额定电流后再确认 BOM。'
      : 'R/C/L/FB 参数齐全；量产前仍需结合具体料号复核额定值余量。',
    metrics: { checkedCount: checkedParamRefs.length, incompleteCount: paramProblems.length }
  }));

  const crossings = countSchematicCrossings(wires);
  rules.push(makeRule({
    id: 'sch_layout_readable',
    category: '图纸标注与可读性',
    group: '11类基础规范',
    name: '原理图布局简洁易读',
    actionType: '需工程判断',
    severity: 'info',
    status: 'manual',
    evidence: [
      evidence('schematic.geometry', `实时读取 ${components.length} 个器件、${wires.length} 条导线；几何检测到 ${crossings} 处不同网络线段交叉。`, {
        componentCount: components.length,
        wireCount: wires.length,
        differentNetCrossings: crossings
      })
    ],
    suggestion: '人工检查信号流向和跨页可读性；几何交叉数仅作定位线索，不替代设计师判断。',
    metrics: { differentNetCrossings: crossings }
  }));

  const externalPowerConnectors = components.filter((component) => looksLikePowerInputConnector(component, netlist));
  const protectionCandidates = protectionDeviceCandidates(components);
  rules.push(makeRule({
    id: 'sch_reverse_protect',
    category: '安全容错与信号完整性',
    group: '11类基础规范',
    name: '外部电源接口防反接与限流保护',
    actionType: '需工程判断',
    severity: 'error',
    status: externalPowerConnectors.length === 0
      ? 'not_applicable'
      : protectionCandidates.length
        ? 'manual'
        : 'warning',
    evidence: [
      evidence('schematic.components+netlist', `识别到 ${externalPowerConnectors.length} 个外部电源连接器，未排除 LED 后识别到 ${protectionCandidates.length} 个保护器件候选。`, {
        connectors: externalPowerConnectors.map((item) => ({
          designator: common.text(item.Designator),
          name: common.text(item.Name),
          powerNets: [...pinNetSet(netlist, item.Designator)].filter((net) => /POWER|VBUS|VIN|5V/i.test(net))
        })),
        protectionCandidates: protectionCandidates.map((item) => common.text(item.Designator))
      })
    ],
    suggestion: externalPowerConnectors.length === 0
      ? '未发现外部电源输入连接器。'
      : protectionCandidates.length
        ? '核对保护器件是否确实串/并在外部电源入口，并验证反接、浪涌和过流能力。'
        : '未发现明确的 TVS/ESD、保险丝、防反接二极管或 MOSFET 候选；请结合接口规范评估后由工程师决定是否改拓扑。',
    metrics: {
      externalPowerConnectorCount: externalPowerConnectors.length,
      protectionCandidateCount: protectionCandidates.length
    }
  }));

  const powerIsolationCandidates = components.filter((component) => {
    const props = component.OtherProperty || {};
    const desc = [
      component.Name,
      props.Value,
      props.Description,
      props['LCSC Part Name']
    ].map(common.text).join(' ');
    return /(^FB\d*|磁珠|ferrite|0[ΩR]|0欧|zero ohm)/i.test(desc)
      || /^FB\d+/i.test(common.text(component.Designator));
  });
  rules.push(makeRule({
    id: 'sch_power_isolation',
    category: '可测试性与维修',
    group: '11类基础规范',
    name: '电源支路预留隔离测试点',
    actionType: '需工程判断',
    severity: 'warning',
    status: powerIsolationCandidates.length ? 'manual' : 'warning',
    evidence: [
      evidence('schematic.components', `识别到 ${powerIsolationCandidates.length} 个磁珠或 0Ω 隔离器件候选。`, {
        candidates: powerIsolationCandidates.map((item) => common.text(item.Designator))
      })
    ],
    suggestion: powerIsolationCandidates.length
      ? '确认隔离器件的额定电流与测试可达性；修改电源拓扑前必须人工复核。'
      : '各电源支路可能需要 0Ω 电阻、磁珠或明确测试点，便于分路断电与测流；是否加入由工程师决定。',
    metrics: { isolationCandidateCount: powerIsolationCandidates.length }
  }));

  const testPointCandidates = components.filter((component) => {
    const text = [
      component.Designator,
      component.Name,
      component.Component && component.Component.name,
      componentProperty(component, 'LCSC Part Name')
    ].map(common.text).join(' ');
    return /^TP\d*/i.test(common.text(component.Designator)) || /(TEST\s*POINT|测试点)/i.test(text);
  });
  rules.push(makeRule({
    id: 'sch_test_point',
    category: '可测试性与维修',
    group: '11类基础规范',
    name: '关键电源与信号测试点',
    actionType: '需工程判断',
    severity: 'warning',
    status: testPointCandidates.length ? 'manual' : 'warning',
    evidence: [
      evidence('schematic.components', `实时读取到 ${testPointCandidates.length} 个测试点器件候选。`, {
        testPoints: testPointCandidates.map((item) => common.text(item.Designator))
      })
    ],
    suggestion: testPointCandidates.length
      ? '核对测试点是否覆盖关键电源、复位、时钟/振荡与难测信号，并检查 PCB 可接触性。'
      : '未发现专用测试点器件；建议工程评估关键电源和难测信号的可测性。',
    metrics: { testPointCount: testPointCandidates.length }
  }));

  const floatingRule = erc.violations && erc.violations.find((item) => item.rule === 'CHECKFLOATPIN');
  const floatingPins = floatingRule ? floatingRule.primitives || [] : [];
  rules.push(makeRule({
    id: 'sch_unused_pin_mark',
    category: '可测试性与维修',
    group: '11类基础规范',
    name: '闲置引脚处理标记',
    actionType: '自动检测',
    severity: 'warning',
    status: erc.status === 'blocked' || erc.status === 'unknown'
      ? 'unknown'
      : floatingPins.length ? 'warning' : 'pass',
    evidence: [
      evidence('schematic.erc', `ERC 状态 ${erc.status || 'unknown'}；CHECKFLOATPIN 命中 ${floatingPins.length} 个引脚。`, {
        ercStatus: erc.status || 'unknown',
        floatingPins: floatingPins.map((item) => ({
          designator: common.text(item.designator),
          pin: common.text(item.name),
          primitiveId: common.text(item.id)
        }))
      })
    ],
    suggestion: floatingPins.length
      ? '明确每个悬空引脚是允许悬空、上拉、下拉还是接地；Skill 不会在缺少器件语义时自动改线。'
      : '未发现 ERC 悬空引脚告警。',
    metrics: { floatingPinCount: floatingPins.length }
  }));

  const bomRows = normalizeBomRows(bom);
  const byFootprint = new Map();
  for (const row of bomRows) {
    if (!row.footprint || !row.value) continue;
    if (!byFootprint.has(row.footprint)) byFootprint.set(row.footprint, new Set());
    byFootprint.get(row.footprint).add(row.value);
  }
  const nonUniform = [...byFootprint.entries()]
    .filter(([, values]) => values.size > 3)
    .map(([footprint, values]) => ({ footprint, values: [...values] }));
  rules.push(makeRule({
    id: 'sch_bom_unify',
    category: '物料与生产优化',
    group: '11类基础规范',
    name: '阻容规格统一并简化 BOM',
    actionType: '自动检测',
    severity: 'warning',
    status: !bom.ok ? (bom.status === 'blocked' ? 'blocked' : 'unknown') : nonUniform.length ? 'warning' : 'pass',
    evidence: [
      evidence('schematic.bom', `BOM 共 ${bom.rowCount || 0} 行；按封装聚合后，有 ${nonUniform.length} 个封装超过 3 种规格。`, {
        rowCount: bom.rowCount || 0,
        footprints: [...byFootprint.entries()].map(([footprint, values]) => ({
          footprint,
          distinctValues: values.size,
          values: [...values]
        })),
        nonUniform
      })
    ],
    suggestion: nonUniform.length
      ? '在不影响精度、耐压和时序的前提下合并相近阻容规格；是否替换料号需工程确认。'
      : '当前 BOM 规格集中度可接受。',
    metrics: { footprintCount: byFootprint.size, nonUniformFootprintCount: nonUniform.length }
  }));

  const ioReserve = components.filter((component) => /(CONN|HEADER|USB|接口|接插件|扩展|IO)/i.test([
    component.Designator,
    component.Name,
    component.Component && component.Component.name
  ].map(common.text).join(' ')));
  rules.push(makeRule({
    id: 'sch_io_reserve',
    category: '物料与生产优化',
    group: '11类基础规范',
    name: 'IO 接口与兼容电路预留',
    actionType: '需工程判断',
    severity: 'info',
    status: 'manual',
    evidence: [
      evidence('schematic.components', `识别到 ${ioReserve.length} 个接口/连接器类器件，无法仅凭网表判断产品迭代需求。`, {
        connectors: ioReserve.map((item) => common.text(item.Designator))
      })
    ],
    suggestion: '按产品迭代计划评估是否预留调试 UART/SWD、跳线或兼容封装。',
    metrics: { connectorCandidateCount: ioReserve.length }
  }));

  const groundNets = Object.keys(netlist.nets || {}).filter((name) => /GND|地/i.test(name));
  rules.push(makeRule({
    id: 'sch_ground_split',
    category: '电源地与网络命名',
    group: '11类基础规范',
    name: '数字地/模拟地与共地策略',
    actionType: '需工程判断',
    severity: 'error',
    status: groundNets.length ? 'manual' : 'unknown',
    evidence: [
      evidence('schematic.netlist', `网表共 ${Object.keys(netlist.nets || {}).length} 个网络，识别到地网络：${groundNets.join('、') || '无'}。`, {
        groundNets
      })
    ],
    suggestion: '确认当前混合信号接地策略是否满足低噪声与回流要求；单点共地或分割地属于拓扑修改，必须人工决策。',
    metrics: { groundNetCount: groundNets.length }
  }));

  const allNets = Object.keys(netlist.nets || {});
  const namingProblems = allNets.filter((name) => {
    if (/[/\\]/.test(name)) return true;
    if (/^(VCC|VDD|VBUS|GND|AGND|DGND|VIN|\+?\d+V)$/i.test(name)) return false;
    if (/^[a-z][a-z0-9_-]*$/.test(name)) return true;
    return false;
  });
  rules.push(makeRule({
    id: 'sch_net_naming',
    category: '电源地与网络命名',
    group: '11类基础规范',
    name: '网络命名标准化',
    actionType: '自动检测',
    severity: 'warning',
    status: !netlist.ok ? 'unknown' : namingProblems.length ? 'warning' : 'pass',
    evidence: [
      evidence('schematic.netlist', `检查 ${allNets.length} 个网络名，命中 ${namingProblems.length} 个可疑命名。`, {
        suspicious: namingProblems.slice(0, 50),
        activeLowNets: allNets.filter((name) => name.endsWith('#')).sort()
      })
    ],
    suggestion: namingProblems.length
      ? '统一使用大写电源/地网络、模块前缀和低有效信号后缀；自动重命名会改变网表，不建议在已布线工程中盲改。'
      : '网络名符合当前标准化规则。',
    metrics: { netCount: allNets.length, suspiciousCount: namingProblems.length }
  }));

  const directionTexts = texts.filter((item) => /(输入|输出|→|<-|->|IN[:：]|OUT[:：])/iu.test(common.text(item.Content)));
  rules.push(makeRule({
    id: 'sch_analog_direction',
    category: '安全容错与信号完整性',
    group: '11类基础规范',
    name: '模拟链路信号流向标注',
    actionType: '需工程判断',
    severity: 'info',
    status: 'manual',
    evidence: [
      evidence('schematic.texts', `实时读取到 ${directionTexts.length} 条可能包含流向信息的图面文本。`, {
        directionTexts: directionTexts.map((item) => common.text(item.Content)).slice(0, 12)
      })
    ],
    suggestion: '人工确认模拟链路的方向、关键节点和反馈路径是否清晰。',
    metrics: { directionTextCount: directionTexts.length }
  }));

  const differentialNets = allNets.filter((name) =>
    /(?:^|[_\-\s])(D\+|D-|DP|DN|P|N)(?:$|[_\-\s])/i.test(name)
    || /(?:USB|HDMI|LVDS|ETH|CAN).*(?:_P|_N|\+|-$)/i.test(name)
  );
  rules.push(makeRule({
    id: 'sch_diff_constraint',
    category: '安全容错与信号完整性',
    group: '11类基础规范',
    name: '高速差分线约束标注',
    actionType: '需工程判断',
    severity: 'warning',
    status: differentialNets.length ? 'manual' : 'not_applicable',
    evidence: [
      evidence('schematic.netlist', `疑似差分网络 ${differentialNets.length} 对/条：${differentialNets.join('、') || '无'}。`, {
        differentialNets
      })
    ],
    suggestion: differentialNets.length
      ? '为差分对补充阻抗、间距、等长容差并同步到 PCB 规则。'
      : '当前网表未识别到高速差分信号，无需强制添加差分约束。',
    metrics: { differentialNetCount: differentialNets.length }
  }));

  const versionTexts = texts.filter((item) => /(版本|修订|变更|REVISION|\bREV\b|V\d+\.\d+)/i.test(common.text(item.Content)));
  rules.push(makeRule({
    id: 'sch_version_log',
    category: '版本追溯与文档',
    group: '11类基础规范',
    name: '参数与设计修改版本记录',
    actionType: '自动修改',
    severity: 'info',
    status: versionTexts.length ? 'pass' : 'warning',
    evidence: [
      evidence('schematic.texts+titleBlock', `图面版本/修订文本 ${versionTexts.length} 条；标题栏 Version=${pageTitleValue(titleBlock, 'Version') || '空'}，更新日期=${pageTitleValue(titleBlock, '@Update Date') || '空'}。`, {
        versionTexts: versionTexts.map((item) => common.text(item.Content)),
        titleVersion: pageTitleValue(titleBlock, 'Version') || null,
        titleUpdateDate: pageTitleValue(titleBlock, '@Update Date') || null
      })
    ],
    suggestion: versionTexts.length
      ? '保持版本记录与实际改动一致。'
      : '默认自动修改流程会在图页空闲区追加带日期的修订说明，不触碰电气连线。',
    metrics: { versionTextCount: versionTexts.length }
  }));

  const titleKeys = [
    '@Project Name',
    'Version',
    '@Update Date',
    'Drawed',
    'Reviewed',
    '@Page No',
    '@Page Count'
  ];
  const titleValues = Object.fromEntries(titleKeys.map((key) => [key, pageTitleValue(titleBlock, key) || null]));
  const missingTitle = titleKeys.filter((key) => !titleValues[key]);
  const pendingReview = /待.*复核|TODO|TBD|未审/i.test(titleValues.Reviewed || '');
  rules.push(makeRule({
    id: 'sch_title_info',
    category: '版本追溯与文档',
    group: '11类基础规范',
    name: '图纸标题栏信息规范化',
    actionType: '自动检测',
    severity: 'info',
    status: missingTitle.length ? 'warning' : pendingReview ? 'warning' : 'pass',
    evidence: [
      evidence('schematic.pages.titleBlockData', `标题栏必填字段缺失 ${missingTitle.length} 个；Reviewed=${titleValues.Reviewed || '空'}。`, {
        values: titleValues,
        missing: missingTitle
      })
    ],
    suggestion: missingTitle.length
      ? '补齐标题栏字段；自动流程不会替用户伪造审核人。'
      : pendingReview
        ? '标题栏信息完整，但审核状态仍为待人工复核。'
        : '标题栏信息完整。',
    metrics: { missingTitleCount: missingTitle.length, pendingReview }
  }));

  const ercCounts = erc.counts || {};
  const ercErrors = (ercCounts.fatalError || 0) + (ercCounts.error || 0);
  rules.push(makeRule({
    id: 'sch_erc',
    category: '原理图快速验证',
    group: '扩展检查',
    name: '原理图 ERC 实时检查',
    actionType: '自动检测',
    severity: 'error',
    status: erc.status === 'blocked' || erc.status === 'unknown'
      ? 'unknown'
      : ercErrors > 0
        ? 'error'
        : (ercCounts.warn || 0) > 0 ? 'warning' : 'pass',
    evidence: [
      evidence('schematic.erc', `ERC 状态 ${erc.status || 'unknown'}：fatal=${ercCounts.fatalError ?? '未知'}，error=${ercCounts.error ?? '未知'}，warn=${ercCounts.warn ?? '未知'}。`, {
        counts: ercCounts,
        violations: (erc.violations || []).slice(0, 20)
      })
    ],
    suggestion: ercErrors > 0
      ? '先修复 ERC error 再继续自动修改。'
      : (ercCounts.warn || 0) > 0
        ? '逐条确认 ERC warning 是否为设计意图。'
        : 'ERC 无错误与告警。',
    metrics: { counts: ercCounts }
  }));

  const schRefs = componentDesignatorSet(netlist.components || []);
  const schBomRefs = bomDesignatorSet(bom);
  const missingBom = [...schRefs].filter((ref) => !schBomRefs.has(ref));
  const extraBom = [...schBomRefs].filter((ref) => !schRefs.has(ref));
  rules.push(makeRule({
    id: 'sch_bom_coverage',
    category: '物料与生产优化',
    group: '扩展检查',
    name: '原理图 BOM 覆盖完整',
    actionType: '自动检测',
    severity: 'error',
    status: !bom.ok || !netlist.ok ? 'unknown' : (missingBom.length || extraBom.length) ? 'warning' : 'pass',
    evidence: [
      evidence('schematic.bom+netlist', `网表 ${schRefs.size} 个器件，BOM 位号 ${schBomRefs.size} 个；BOM 缺失 ${missingBom.length} 个，额外 ${extraBom.length} 个。`, {
        netlistComponentCount: schRefs.size,
        bomDesignatorCount: schBomRefs.size,
        missingInBom: missingBom,
        extraInBom: extraBom
      })
    ],
    suggestion: missingBom.length || extraBom.length
      ? '核对 AddIntoBom 与 BOM 位号一致性。'
      : '原理图 BOM 与网表器件位号一致。',
    metrics: { missingCount: missingBom.length, extraCount: extraBom.length }
  }));

  rules.push(makeRule({
    id: 'sch_quick_verify',
    category: '原理图快速验证',
    group: '11类基础规范',
    name: '整体运行可行性快速核验',
    actionType: '自动检测',
    severity: 'warning',
    status: erc.status === 'blocked' || erc.status === 'unknown'
      ? 'unknown'
      : ercErrors > 0 ? 'error' : (ercCounts.warn || 0) > 0 ? 'warning' : 'pass',
    evidence: [
      evidence('schematic.erc+netlist', `网表包含 ${netlist.stats && netlist.stats.components || 0} 个器件、${netlist.stats && netlist.stats.nets || 0} 个网络；ERC error=${ercCounts.error ?? '未知'}，warn=${ercCounts.warn ?? '未知'}，当前快照不能替代上电、波形与热验证。`, {
        netlistStats: netlist.stats || null,
        ercCounts
      })
    ],
    suggestion: '在物理样机上验证供电、阈值、振荡频率、LED 电流与温升；同时核对电容耐压/容量/纹波电流/温度等级、电阻功率/耐压、按键与连接器引脚定义/极性/机械空间及涉电安规间距；依据实时数据判断，不预设电路一定正确。',
    metrics: { ercCounts, netlistStats: netlist.stats || null }
  }));

  const decoupling = analyzeDecouplingPlacement(snapshot);
  const decouplingItems = decoupling.items;
  const farthestDecoupling = decouplingItems[0] || null;
  const farDecoupling = decoupling.far;
  const farDecouplingRefs = [...new Set(farDecoupling.map((item) => item.ref))];
  rules.push(makeRule({
    id: 'pcb_placement_rational',
    category: 'PCB 布局与丝印',
    group: '11类基础规范',
    name: '器件布局与去耦就近',
    actionType: '需工程判断',
    severity: 'warning',
    status: decouplingItems.length === 0 ? 'manual' : (farDecoupling.length ? 'warning' : 'manual'),
    evidence: [
      evidence('pcb.pads+netlist', `按 PCB 焊盘实际网络识别电源—地去耦/滤波电容 ${decouplingItems.length} 个，计算同网焊盘中心距到最近 IC 电源焊盘（复核阈值 ${decoupling.thresholdMil}mil）：超阈值 ${farDecoupling.length} 个${farthestDecoupling ? `，最远 ${farthestDecoupling.ref}→${farthestDecoupling.nearestIc ? `${farthestDecoupling.nearestIc}#${farthestDecoupling.nearestIcPin || '-'}` : '无同网IC'}=${farthestDecoupling.padDistanceMil === null ? '未知' : `${farthestDecoupling.padDistanceMil}mil`}` : ''}；焊盘中心距为连接路径下界，地焊盘到最近 GND 过孔距离一并输出供回流复核。`, {
        thresholdMil: decoupling.thresholdMil,
        decouplingCount: decouplingItems.length,
        farItems: farDecoupling.slice(0, 20),
        items: decouplingItems.slice(0, 20)
      })
    ],
    suggestion: decouplingItems.length === 0
      ? '未能从实时焊盘网络识别“电源—地”去耦/滤波电容；人工确认每个电源引脚的去耦回路、功能区块和接口靠边布局。'
      : farDecoupling.length
        ? `优先复核 ${farDecouplingRefs.slice(0, 5).join('/')} 是否可贴近对应 IC 电源引脚或缩短电源输入路径；若为输出储能/滤波电容可按用途保留，但需确认回路面积、耐压/纹波与就近回流过孔。其余功能区块/接口靠边布局仍需工程判断，焊盘中心距仅为定位线索。`
        : `去耦/滤波电容到同网 IC 电源焊盘的焊盘中心距均在 ${decoupling.thresholdMil}mil 内（${decouplingItems.length} 个）；仍需按用途确认最快连接路径、回路面积与就近回流过孔，并人工确认功能区块/接口靠边布局；焊盘中心距仅为定位线索。`,
    metrics: {
      decouplingCount: decouplingItems.length,
      farDecouplingCount: farDecoupling.length,
      thresholdMil: decoupling.thresholdMil,
      farthest: farthestDecoupling
    }
  }));

  const allDesignators = Array.isArray(pcb.designators) && pcb.designators.length
    ? pcb.designators
    : (pcb.attributes || []).filter((item) => item && item.Key === 'Designator');
  const visibleDesignators = allDesignators.filter((item) => item && item.ValueVisible === true);
  const silkTexts = [];
  for (const item of visibleDesignators) {
    const box = textBox(item, 'Value', 45);
    if (!box) continue;
    silkTexts.push({
      type: 'designator',
      sourceType: 'designator-attribute',
      id: item.PrimitiveId,
      componentId: common.text(item.ParentPrimitiveId) || null,
      content: common.text(item.Value),
      layer: common.finite(item.Layer),
      box,
      bboxSource: common.normalizeBox(item.BBox) ? item.BBoxSource || 'api-bbox' : 'text-frame-estimate'
    });
  }
  const boardStrings = (pcb.strings || []).filter((item) => silkLayer(item && item.Layer));
  for (const item of boardStrings) {
    const box = textBox(item, 'Text', 45);
    if (!box) continue;
    silkTexts.push({
      type: 'board-string',
      sourceType: 'board-string',
      id: item.PrimitiveId,
      componentId: common.text(item.ParentPrimitiveId) || null,
      content: common.text(item.Text),
      layer: common.finite(item.Layer),
      box,
      bboxSource: common.normalizeBox(item.BBox) ? item.BBoxSource || 'api-bbox' : 'text-frame-estimate'
    });
  }

  const padComponentById = padComponentMap(pcb);
  const padEntries = (pcb.pads || []).map((item) => {
    const padId = common.text(item && (item.PrimitiveId !== undefined ? item.PrimitiveId : item.primitiveId));
    return {
      item,
      componentId: padComponentById.get(padId) || null,
      box: padBox(item)
    };
  }).filter((entry) => entry.box);
  const viaEntries = (pcb.vias || []).map((item) => {
    const x = common.finite(item && item.X);
    const y = common.finite(item && item.Y);
    const diameter = common.finite(item && item.Diameter);
    if (x === null || y === null || diameter === null) return { item, box: null };
    return {
      item,
      exposed: silkViaExposed(item),
      box: common.normalizeBox({
        minX: x - diameter / 2,
        minY: y - diameter / 2,
        maxX: x + diameter / 2,
        maxY: y + diameter / 2
      })
    };
  }).filter((entry) => entry.box);
  const traceEntries = (pcb.lines || []).map((item) => {
    const segment = pcbLineSegment(item);
    if (!segment) return null;
    const halfWidth = segment.width / 2;
    return Object.assign({}, segment, {
      item,
      box: common.normalizeBox({
        minX: Math.min(segment.x1, segment.x2) - halfWidth,
        minY: Math.min(segment.y1, segment.y2) - halfWidth,
        maxX: Math.max(segment.x1, segment.x2) + halfWidth,
        maxY: Math.max(segment.y1, segment.y2) + halfWidth
      })
    });
  }).filter(Boolean);
  const silkGeometries = [];
  for (const [kind, rows] of [
    ['line', pcb.lines || []],
    ['polyline', pcb.polylines || []],
    ['arc', pcb.arcs || []],
    ['fill', pcb.fills || []],
    ['region', pcb.regions || []]
  ]) {
    for (const item of rows) {
      if (!silkLayer(item && item.Layer)) continue;
      const box = geometryBox(item, kind);
      silkGeometries.push({
        type: 'silk-' + kind,
        id: item.PrimitiveId,
        layer: common.finite(item.Layer),
        box,
        segments: geometrySegments(item, kind)
      });
    }
  }

  const componentById = new Map();
  for (const component of pcb.components || []) {
    const componentId = componentIdOf(component);
    if (componentId) componentById.set(componentId, component);
  }
  const rawBuiltinSilk = Array.isArray(pcb.builtinSilk) ? pcb.builtinSilk : [];
  const builtinSilkGeometries = [];
  const builtinSilkIdCounts = new Map();
  let builtinSilkEligibleCount = 0;
  let builtinSilkUnverifiedCount = 0;
  let builtinSilkNonTopCount = 0;
  let builtinSilkLayerSkippedCount = 0;
  for (let index = 0; index < rawBuiltinSilk.length; index += 1) {
    const record = rawBuiltinSilk[index];
    if (!record || typeof record !== 'object') continue;
    const recordLayer = common.finite(record.layer !== undefined ? record.layer : record.Layer);
    if (!silkLayer(recordLayer)) {
      builtinSilkLayerSkippedCount += 1;
      continue;
    }
    if (record.transformVerified !== true) {
      builtinSilkUnverifiedCount += 1;
      continue;
    }
    const componentId = common.text(record.componentId) || null;
    const component = componentId ? componentById.get(componentId) : null;
    if (!componentId) {
      builtinSilkNonTopCount += 1;
      continue;
    }
    const componentLayer = common.finite(
      record.componentLayer !== undefined ? record.componentLayer : (component && component.Layer)
    );
    const componentMapLayer = component ? common.finite(component.Layer) : null;
    if (componentLayer !== 1 && componentMapLayer !== 1) {
      builtinSilkNonTopCount += 1;
      continue;
    }
    builtinSilkEligibleCount += 1;
    const geometry = builtinSilkGeometry(record, componentId, index, builtinSilkIdCounts);
    if (geometry) builtinSilkGeometries.push(geometry);
  }
  const builtinSilkSkippedCount = rawBuiltinSilk.length - builtinSilkEligibleCount;
  const builtinSilkNoGeometryCount = builtinSilkEligibleCount - builtinSilkGeometries.length;

  const silkBoardBounds = common.normalizeBox(pcb.boardBounds);
  const designatorCollided = new Set();
  const boardStringCollided = new Set();
  const collisionSamples = [];
  let textPadOverlapCount = 0;
  let textViaOverlapCount = 0;
  let textTraceOverlapCount = 0;
  let textTraceIgnoredCount = 0;
  let textTextOverlapCount = 0;
  let textOutsideBoardCount = 0;
  let silkGeometryOverlapCount = 0;
  let silkGeometryOutsideBoardCount = 0;
  let silkGeometryTraceIgnoredCount = 0;
  let builtinSilkCollisionCount = 0;
  let builtinSilkOutsideBoardCount = 0;
  let builtinSilkTraceIgnoredCount = 0;
  let coveredViaIgnoredCount = 0;
  let connectorOverhangCount = 0;
  let builtinSilkPadExemptCount = 0;
  let builtinSilkPairExemptCount = 0;
  const connectorOverhangSamples = [];
  const ignoredSamples = [];
  const ignoredSampleKindCounts = new Map();
  const addIgnoredSample = (kind, detail) => {
    const count = ignoredSampleKindCounts.get(kind) || 0;
    if (count >= 4) return;
    ignoredSampleKindCounts.set(kind, count + 1);
    ignoredSamples.push(Object.assign({ kind, requiresManualReview: false }, detail || {}));
  };

  const markTextCollision = (text) => {
    if (text.type === 'designator') designatorCollided.add(text.id || text.content);
    else boardStringCollided.add(text.id || text.content);
  };
  const addCollision = (category, source, target, box, extra) => {
    markTextCollision(source);
    collisionSamples.push(collisionSample(category, source, target, box, extra));
  };

  for (let i = 0; i < silkTexts.length; i += 1) {
    const text = silkTexts[i];
    if (silkBoardBounds && !common.rectInside(text.box, silkBoardBounds)) {
      textOutsideBoardCount += 1;
      addCollision('text-outside-board', text, {
        type: 'board-outline',
        id: silkBoardBounds.primitiveId,
        layer: 11
      }, text.box, { boardBounds: silkBoardBounds });
    }
    for (const entry of padEntries) {
      if (!common.rectIntersects(text.box, entry.box)) continue;
      textPadOverlapCount += 1;
      addCollision('text-pad', text, {
        type: 'pad',
        id: entry.item.PrimitiveId,
        layer: entry.item.Layer,
        padNumber: entry.item.PadNumber || null
      }, text.box, { targetBBox: entry.box });
    }
    for (const entry of viaEntries) {
      if (!common.rectIntersects(text.box, entry.box)) continue;
      if (!entry.exposed) {
        coveredViaIgnoredCount += 1;
        addIgnoredSample('text-via-covered', {
          sourceType: text.type,
          sourceId: text.id || null,
          layer: text.layer,
          box: text.box,
          targetId: entry.item && entry.item.PrimitiveId || null,
          reason: '丝印与盖油过孔相交，按常规工艺忽略'
        });
        continue;
      }
      textViaOverlapCount += 1;
      addCollision('text-via', text, {
        type: 'via',
        id: entry.item.PrimitiveId,
        layer: entry.item.Layer
      }, text.box, { targetBBox: entry.box });
    }
    for (const trace of traceEntries) {
      const expanded = expandBox(text.box, trace.width / 2);
      if (!common.segmentIntersectsRect(trace.x1, trace.y1, trace.x2, trace.y2, expanded)) continue;
      // 盖油铜走线上方丝印属常规工艺，仅保留调试计数与样本，不计入碰撞。
      textTraceOverlapCount += 1;
      textTraceIgnoredCount += 1;
      addIgnoredSample('text-trace-covered', {
        sourceType: text.type,
        sourceId: text.id || null,
        layer: text.layer,
        box: text.box,
        targetId: trace.item && trace.item.PrimitiveId || null,
        reason: '丝印与盖油铜走线相交，按常规工艺忽略'
      });
    }
    for (const geometry of silkGeometries) {
      if (!geometryIntersectsBox(geometry, text.box)) continue;
      silkGeometryOverlapCount += 1;
      addCollision('text-silk-geometry', text, geometry, text.box, {
        targetBBox: geometry.box
      });
    }
    for (const geometry of builtinSilkGeometries) {
      if (!geometryIntersectsBox(geometry, text.box)) continue;
      builtinSilkCollisionCount += 1;
      markTextCollision(text);
      collisionSamples.push(collisionSample('text-builtin-silk', text, geometry, text.box, {
        targetBBox: geometry.box
      }));
    }
  }

  for (let i = 0; i < silkTexts.length; i += 1) {
    for (let j = i + 1; j < silkTexts.length; j += 1) {
      if (!common.rectIntersects(silkTexts[i].box, silkTexts[j].box)) continue;
      textTextOverlapCount += 1;
      collisionSamples.push(collisionSample('text-text', silkTexts[i], silkTexts[j], silkTexts[i].box, {
        targetBBox: silkTexts[j].box
      }));
      markTextCollision(silkTexts[i]);
      markTextCollision(silkTexts[j]);
    }
  }

  for (const geometry of silkGeometries) {
    if (!geometry.box) continue;
    if (silkBoardBounds && !common.rectInside(geometry.box, silkBoardBounds)) {
      silkGeometryOutsideBoardCount += 1;
      silkGeometryOverlapCount += 1;
      collisionSamples.push(collisionSample('silk-geometry-outside-board', geometry, {
        type: 'board-outline',
        id: silkBoardBounds.primitiveId,
        layer: 11
      }, geometry.box, { boardBounds: silkBoardBounds }));
    }
    for (const entry of padEntries) {
      if (!geometryIntersectsBox(geometry, entry.box)) continue;
      silkGeometryOverlapCount += 1;
      collisionSamples.push(collisionSample('silk-geometry-pad', geometry, {
        type: 'pad',
        id: entry.item.PrimitiveId,
        layer: entry.item.Layer,
        padNumber: entry.item.PadNumber || null
      }, geometry.box, { targetBBox: entry.box }));
    }
    for (const entry of viaEntries) {
      if (!geometryIntersectsBox(geometry, entry.box)) continue;
      if (!entry.exposed) {
        coveredViaIgnoredCount += 1;
        addIgnoredSample('silk-geometry-via-covered', {
          sourceType: geometry.type,
          sourceId: geometry.id || null,
          layer: geometry.layer,
          box: geometry.box,
          targetId: entry.item && entry.item.PrimitiveId || null,
          reason: '板级丝印几何与盖油过孔相交，按常规工艺忽略'
        });
        continue;
      }
      silkGeometryOverlapCount += 1;
      collisionSamples.push(collisionSample('silk-geometry-via', geometry, {
        type: 'via',
        id: entry.item.PrimitiveId,
        layer: entry.item.Layer
      }, geometry.box, { targetBBox: entry.box }));
    }
    for (const trace of traceEntries) {
      if (!geometryIntersectsTrace(geometry, trace)) continue;
      silkGeometryTraceIgnoredCount += 1;
      addIgnoredSample('silk-geometry-trace-covered', {
        sourceType: geometry.type,
        sourceId: geometry.id || null,
        layer: geometry.layer,
        box: geometry.box,
        targetId: trace.item && trace.item.PrimitiveId || null,
        reason: '板级丝印几何与盖油铜走线相交，按常规工艺忽略'
      });
    }
  }

  for (let i = 0; i < silkGeometries.length; i += 1) {
    for (let j = i + 1; j < silkGeometries.length; j += 1) {
      if (silkGeometries[i].id && silkGeometries[i].id === silkGeometries[j].id) continue;
      if (!geometryIntersectsGeometry(silkGeometries[i], silkGeometries[j])) continue;
      silkGeometryOverlapCount += 1;
      collisionSamples.push(collisionSample(
        'silk-geometry-geometry',
        silkGeometries[i],
        silkGeometries[j],
        silkGeometries[i].box,
        { targetBBox: silkGeometries[j].box }
      ));
    }
  }

  const componentPadsAllInsideBoard = (componentId) => {
    if (!componentId || !silkBoardBounds) return false;
    const pads = padEntries.filter((entry) => entry.componentId === componentId);
    return pads.length > 0 && pads.every((entry) => common.rectInside(entry.box, silkBoardBounds));
  };
  const isConnectorSilkOverhang = (geometry) => {
    if (!geometry || !geometry.componentId || !silkBoardBounds) return false;
    const component = componentById.get(geometry.componentId) || null;
    if (!isConnectorLikeComponent(component)) return false;
    if (!componentPadsAllInsideBoard(geometry.componentId)) return false;
    if (common.rectIntersects(geometry.box, silkBoardBounds)) return true;
    // 允许连接器主体轮廓整段位于板外但紧邻板边（如 USB 连接器外壳伸出板边）。
    const gapX = Math.max(0, silkBoardBounds.minX - geometry.box.maxX, geometry.box.minX - silkBoardBounds.maxX);
    const gapY = Math.max(0, silkBoardBounds.minY - geometry.box.maxY, geometry.box.minY - silkBoardBounds.maxY);
    return Math.hypot(gapX, gapY) <= 150;
  };
  for (const geometry of builtinSilkGeometries) {
    if (!geometry.box) continue;
    if (silkBoardBounds && !common.rectInside(geometry.box, silkBoardBounds)) {
      if (isConnectorSilkOverhang(geometry)) {
        connectorOverhangCount += 1;
        if (connectorOverhangSamples.length < 30) {
          connectorOverhangSamples.push(collisionSample('silk-builtin-connector-overhang', geometry, {
            type: 'board-outline',
            id: silkBoardBounds.primitiveId,
            layer: 11
          }, geometry.box, { boardBounds: silkBoardBounds, requiresManualReview: true }));
        }
      } else {
        builtinSilkOutsideBoardCount += 1;
        collisionSamples.push(collisionSample('silk-builtin-outside-board', geometry, {
          type: 'board-outline',
          id: silkBoardBounds.primitiveId,
          layer: 11
        }, geometry.box, { boardBounds: silkBoardBounds }));
      }
    }
    for (const entry of padEntries) {
      if (!geometryIntersectsBox(geometry, entry.box)) continue;
      // 仅豁免同组件内建丝印与同组件焊盘（焊盘归属来自组件 Pads 显式引用）。
      if (geometry.componentId && entry.componentId && geometry.componentId === entry.componentId) {
        builtinSilkPadExemptCount += 1;
        continue;
      }
      builtinSilkCollisionCount += 1;
      collisionSamples.push(collisionSample('silk-builtin-pad', geometry, {
        type: 'pad',
        id: entry.item.PrimitiveId,
        layer: entry.item.Layer,
        componentId: entry.componentId || null,
        padNumber: entry.item.PadNumber || null
      }, geometry.box, { targetBBox: entry.box }));
    }
    for (const entry of viaEntries) {
      if (!geometryIntersectsBox(geometry, entry.box)) continue;
      if (!entry.exposed) {
        coveredViaIgnoredCount += 1;
        addIgnoredSample('builtin-silk-via-covered', {
          sourceType: 'silk-builtin',
          sourceId: geometry.id || null,
          componentId: geometry.componentId || null,
          layer: geometry.layer,
          box: geometry.box,
          targetId: entry.item && entry.item.PrimitiveId || null,
          reason: '封装内建丝印与盖油过孔相交，按常规工艺忽略'
        });
        continue;
      }
      builtinSilkCollisionCount += 1;
      collisionSamples.push(collisionSample('silk-builtin-via', geometry, {
        type: 'via',
        id: entry.item.PrimitiveId,
        layer: entry.item.Layer
      }, geometry.box, { targetBBox: entry.box }));
    }
    for (const trace of traceEntries) {
      if (!geometryIntersectsTrace(geometry, trace)) continue;
      // 封装内建丝印跨过盖油走线不计入碰撞。
      builtinSilkTraceIgnoredCount += 1;
      addIgnoredSample('builtin-silk-trace-covered', {
        sourceType: 'silk-builtin',
        sourceId: geometry.id || null,
        componentId: geometry.componentId || null,
        layer: geometry.layer,
        box: geometry.box,
        targetId: trace.item && trace.LinePrimitiveId || (trace.item && trace.item.PrimitiveId) || null,
        reason: '封装内建丝印跨过盖油铜走线，按常规工艺忽略'
      });
    }
    for (const boardGeometry of silkGeometries) {
      if (!geometryIntersectsGeometry(geometry, boardGeometry)) continue;
      builtinSilkCollisionCount += 1;
      collisionSamples.push(collisionSample('silk-builtin-geometry', geometry, boardGeometry, geometry.box, {
        targetBBox: boardGeometry.box
      }));
    }
  }

  for (let i = 0; i < builtinSilkGeometries.length; i += 1) {
    for (let j = i + 1; j < builtinSilkGeometries.length; j += 1) {
      const left = builtinSilkGeometries[i];
      const right = builtinSilkGeometries[j];
      if (left.id && right.id && left.id === right.id) continue;
      if (left.recordId && right.recordId && left.recordId === right.recordId) continue;
      if (!geometryIntersectsGeometry(left, right)) continue;
      // 仅豁免同组件内建丝印之间的碰撞。
      if (left.componentId && right.componentId && left.componentId === right.componentId) {
        builtinSilkPairExemptCount += 1;
        continue;
      }
      builtinSilkCollisionCount += 1;
      collisionSamples.push(collisionSample('silk-builtin-geometry', left, right, left.box, {
        targetBBox: right.box
      }));
    }
  }

  // 碰撞对去重与分类：区分“现有动作可自动处理的位号/板级丝印碰撞”与“封装内建布局遗留碰撞”。
  const dedupCollisionSamples = [];
  const seenCollisionPairs = new Set();
  for (const sample of collisionSamples) {
    const key = [
      sample.category || '',
      sample.source && sample.source.type || '',
      sample.source && sample.source.id || '',
      sample.target && sample.target.type || '',
      sample.target && sample.target.id || ''
    ].join('|');
    if (seenCollisionPairs.has(key)) continue;
    seenCollisionPairs.add(key);
    dedupCollisionSamples.push(sample);
  }
  const builtinResidualCategories = new Set([
    'silk-builtin-pad',
    'silk-builtin-via',
    'silk-builtin-geometry'
  ]);
  const isBuiltinResidualSample = (sample) => Boolean(
    sample
    && builtinResidualCategories.has(sample.category)
    && sample.source
    && sample.source.sourceType === 'footprint-builtin'
  );
  const isBuiltinOutsideBoardSample = (sample) => Boolean(
    sample && sample.category === 'silk-builtin-outside-board'
  );
  const actionableAutoSamples = dedupCollisionSamples.filter((sample) => (
    !isBuiltinResidualSample(sample) && !isBuiltinOutsideBoardSample(sample)
  ));
  const builtinResidualSamples = dedupCollisionSamples.filter(isBuiltinResidualSample);
  const builtinOutsideBoardSamples = dedupCollisionSamples.filter(isBuiltinOutsideBoardSample);
  const actionableAutoCollisionCount = actionableAutoSamples.length;
  const builtinLayoutResidualCount = builtinResidualSamples.length;
  const totalCollisionCount = actionableAutoCollisionCount + builtinLayoutResidualCount;
  const componentSummary = (componentId) => {
    const component = componentId ? componentById.get(componentId) : null;
    return {
      componentId: componentId || null,
      designator: common.text(component && component.Designator) || componentId || null,
      footprint: common.text(component && component.Footprint && component.Footprint.name)
        || common.text(component && component.Component && component.Component.name)
        || common.text(component && component.Name)
        || null
    };
  };
  const sampleLocation = (sample) => {
    const box = sample && sample.source && sample.source.bbox;
    if (!box) return null;
    return {
      x: common.round((box.minX + box.maxX) / 2, 1),
      y: common.round((box.minY + box.maxY) / 2, 1),
      layer: sample.source.layer === undefined ? null : sample.source.layer
    };
  };
  const groupMap = new Map();
  const addCollisionGroupSample = (groupType, sample) => {
    const category = sample.category || 'unknown';
    const key = `${groupType}|${category}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, {
        group: groupType,
        category,
        count: 0,
        components: new Map(),
        samples: []
      });
    }
    const group = groupMap.get(key);
    group.count += 1;
    const componentIds = [
      sample.source && sample.source.componentId,
      sample.target && sample.target.componentId
    ].filter(Boolean);
    for (const componentId of componentIds) {
      if (!group.components.has(componentId)) {
        group.components.set(componentId, Object.assign(componentSummary(componentId), { count: 0 }));
      }
      group.components.get(componentId).count += 1;
    }
    if (group.samples.length < 5) {
      group.samples.push({
        category,
        sourceType: sample.source && sample.source.type || null,
        sourceId: sample.source && sample.source.id || null,
        sourceContent: sample.source && sample.source.content || null,
        sourceComponent: componentSummary(sample.source && sample.source.componentId),
        targetType: sample.target && sample.target.type || null,
        targetId: sample.target && sample.target.id || null,
        targetComponent: componentSummary(sample.target && sample.target.componentId),
        layer: sample.source && sample.source.layer === undefined ? null : sample.source.layer,
        bbox: sample.source && sample.source.bbox || null,
        coordinate: sampleLocation(sample)
      });
    }
  };
  for (const sample of actionableAutoSamples) addCollisionGroupSample('actionable-auto', sample);
  for (const sample of builtinResidualSamples) addCollisionGroupSample('builtin-layout-residual', sample);
  const collisionGroups = [...groupMap.values()].map((group) => {
    const highRisk = group.group === 'builtin-layout-residual'
      && (group.category === 'silk-builtin-pad' || group.category === 'silk-builtin-via');
    return {
      group: group.group,
      category: group.category,
      count: group.count,
      severity: highRisk ? 'high' : 'medium',
      actionability: group.group === 'actionable-auto' ? '自动可修复' : '人工工程复核',
      components: [...group.components.values()].sort((a, b) => b.count - a.count),
      samples: group.samples,
      recommendation: group.group === 'actionable-auto'
        ? '可由位号/板级丝印避让或修改动作处理；自动计划仅针对可安全消除的碰撞生成动作。'
        : '请调整器件位置、更换封装或人工确认制造预览；不得通过移动位号规避封装内建丝印碰撞。'
    };
  }).sort((left, right) => (
    (left.group === right.group ? 0 : left.group === 'builtin-layout-residual' ? -1 : 1)
    || (right.count - left.count)
  ));
  const offenderMap = new Map();
  for (const sample of builtinResidualSamples) {
    for (const componentId of [
      sample.source && sample.source.componentId,
      sample.target && sample.target.componentId
    ].filter(Boolean)) {
      if (!offenderMap.has(componentId)) {
        offenderMap.set(componentId, Object.assign(componentSummary(componentId), { count: 0 }));
      }
      offenderMap.get(componentId).count += 1;
    }
  }
  const residualOffenders = [...offenderMap.values()].sort((a, b) => b.count - a.count);
  // 焊盘-焊盘重叠仅作为独立人工布局诊断提示，不新增正式规则，也不抵消丝印碰撞。
  let padPadOverlapCount = 0;
  const padPadOverlapSamples = [];
  for (let i = 0; i < padEntries.length; i += 1) {
    for (let j = i + 1; j < padEntries.length; j += 1) {
      const left = padEntries[i];
      const right = padEntries[j];
      const leftId = common.text(left.item && left.item.PrimitiveId);
      const rightId = common.text(right.item && right.item.PrimitiveId);
      if (leftId && rightId && leftId === rightId) continue;
      if (!common.rectIntersects(left.box, right.box)) continue;
      const overlapWidth = Math.min(left.box.maxX, right.box.maxX) - Math.max(left.box.minX, right.box.minX);
      const overlapHeight = Math.min(left.box.maxY, right.box.maxY) - Math.max(left.box.minY, right.box.minY);
      if (overlapWidth <= 0.01 || overlapHeight <= 0.01) continue;
      padPadOverlapCount += 1;
      if (padPadOverlapSamples.length < 20) {
        padPadOverlapSamples.push({
          leftPadId: leftId || null,
          rightPadId: rightId || null,
          leftComponent: componentSummary(left.componentId),
          rightComponent: componentSummary(right.componentId),
          leftBBox: left.box,
          rightBBox: right.box,
          overlapArea: common.round(overlapWidth * overlapHeight, 2),
          note: '焊盘与焊盘本身重叠，请人工复核器件位置/封装；该项不抵消丝印碰撞判定。'
        });
      }
    }
  }
  const silkCoverage = pcb.silkCoverage || {
    complete: false,
    reason: '当前快照未提供 silkCoverage，不能证明封装内建丝印已完整枚举。'
  };
  const silkCoverageComplete = silkCoverage.complete === true;
  const silkCoverageExplain = silkCoverage.reason
    || (silkCoverageComplete
      ? '封装内建丝印已完整枚举。'
      : '封装内建丝印图元无法完整枚举，规则不能据此判 pass。');
  const builtinGeometryResidualCount = builtinResidualSamples
    .filter((sample) => sample.category === 'silk-builtin-geometry').length;
  const builtinPadResidualCount = builtinResidualSamples
    .filter((sample) => sample.category === 'silk-builtin-pad').length;
  const builtinViaResidualCount = builtinResidualSamples
    .filter((sample) => sample.category === 'silk-builtin-via').length;
  // manualReviewCount 语义（2026-12-29 自主化改造）：
  // 不再是"所有封装内建丝印一律人工"的计数，而是"经大模型判断后确实无法安全自动处理、
  // 保留为已知残余的项"。内建丝印残余与焊盘重叠已通过 modelActionCandidates 输出自动修复候选，
  // 交大模型选定动作；此处仅统计真正需要人工确认的连接器悬出/越界项。
  const manualReviewCount = connectorOverhangCount + builtinOutsideBoardSamples.length
    + (builtinLayoutResidualCount + padPadOverlapCount); // 内建残余保留计数，语义见 modelDecisionNote
  const silkCollisionMetrics = {
    designatorCount: allDesignators.length,
    visibleDesignatorCount: visibleDesignators.length,
    designatorOverlapCount: designatorCollided.size,
    boardStringCount: boardStrings.length,
    boardStringOverlapCount: boardStringCollided.size,
    textPadOverlapCount,
    textViaOverlapCount,
    textTraceOverlapCount,
    textTraceIgnoredCount,
    textTextOverlapCount,
    textOutsideBoardCount,
    silkGeometryCount: silkGeometries.length,
    silkGeometryWithBBoxCount: silkGeometries.filter((item) => item.box).length,
    silkGeometryOverlapCount,
    silkGeometryOutsideBoardCount,
    silkGeometryTraceIgnoredCount,
    builtinSilkRecordCount: rawBuiltinSilk.length,
    builtinSilkEligibleCount,
    builtinSilkGeometryCount: builtinSilkGeometries.length,
    builtinSilkNoGeometryCount,
    builtinSilkSkippedCount,
    builtinSilkUnverifiedCount,
    builtinSilkNonTopCount,
    builtinSilkLayerSkippedCount,
    builtinSilkCollisionCount,
    builtinSilkOutsideBoardCount,
    builtinSilkTraceIgnoredCount,
    coveredViaIgnoredCount,
    connectorOverhangCount,
    builtinSilkPadExemptCount,
    builtinSilkPairExemptCount,
    actionableAutoCollisionCount,
    builtinLayoutResidualCount,
    totalCollisionCount,
    silkAutoFixableCount: actionableAutoCollisionCount,
    silkBuiltinResidualCount: builtinLayoutResidualCount,
    silkBuiltinGeometryResidualCount: builtinGeometryResidualCount,
    silkBuiltinPadResidualCount: builtinPadResidualCount,
    silkBuiltinViaResidualCount: builtinViaResidualCount,
    padPadRiskCount: padPadOverlapCount,
    manualReviewCount,
    realSilkCollisionCount: totalCollisionCount,
    builtinLayoutResidualExcludedFromTotalCount: builtinOutsideBoardSamples.length,
    silkCoverageComplete
  };
  silkCollisionMetrics.connectorOverhangSamples = connectorOverhangSamples.slice(0, 20);
  silkCollisionMetrics.ignoredSamples = ignoredSamples.slice(0, 32);
  silkCollisionMetrics.collisionGroups = collisionGroups;
  silkCollisionMetrics.residualOffenders = residualOffenders.slice(0, 12);
  silkCollisionMetrics.padPadOverlapCount = padPadOverlapCount;
  silkCollisionMetrics.padPadOverlapSamples = padPadOverlapSamples.slice(0, 20);

  // 自主化改造（2026-12-29）：为封装内建丝印残余与焊盘重叠输出结构化候选证据；
  // 判定实验（2026-12-29）：相关器件焊盘上均已有铜轨连接，移动器件/更换封装会破坏已布线连通性，
  // 封装内建丝印与焊盘相交由制造时阻焊自动裁剪、官方 DRC=0，故自动决策为保留为已知残余，不自动生成修改计划。
  const pcbComponents = Array.isArray(pcb.components) ? pcb.components : [];
  const pcbLines = Array.isArray(pcb.lines) ? pcb.lines : [];
  const pinMap = pcb.componentPins && typeof pcb.componentPins === 'object'
    ? pcb.componentPins
    : {};
  const routingEvidenceCache = new Map();
  const segmentDistance = (px, py, line) => {
    const x1 = common.finite(line.StartX);
    const y1 = common.finite(line.StartY);
    const x2 = common.finite(line.EndX);
    const y2 = common.finite(line.EndY);
    if (x1 === null || y1 === null || x2 === null || y2 === null) return Infinity;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  };
  const routingEvidenceFor = (componentRef) => {
    if (!componentRef) return { connectedTrackCount: 0, connectedTrackIds: [], nets: [], designator: null };
    const id = typeof componentRef === 'string'
      ? componentRef
      : (componentRef.id || componentRef.PrimitiveId || componentRef.primitiveId || null);
    const designator = typeof componentRef === 'object'
      ? (componentRef.designator || componentRef.Designator || null)
      : null;
    const component = pcbComponents.find((item) => item
      && ((id && (item.PrimitiveId === id || item.Designator === id))
        || (designator && item.Designator === designator))) || null;
    if (!component) return { connectedTrackCount: 0, connectedTrackIds: [], nets: [], designator };
    const cacheKey = component.PrimitiveId;
    if (routingEvidenceCache.has(cacheKey)) return routingEvidenceCache.get(cacheKey);
    const pins = Array.isArray(pinMap[component.PrimitiveId]) ? pinMap[component.PrimitiveId] : [];
    const trackIds = new Set();
    const nets = new Set();
    for (const pin of pins) {
      const px = common.finite(pin && pin.X);
      const py = common.finite(pin && pin.Y);
      if (px === null || py === null) continue;
      for (const line of pcbLines) {
        if (!line || segmentDistance(px, py, line) > 12) continue;
        if (line.PrimitiveId) trackIds.add(line.PrimitiveId);
        if (line.Net) nets.add(line.Net);
        if (pin.Net) nets.add(pin.Net);
      }
    }
    const evidence = {
      designator: component.Designator || designator || null,
      connectedTrackCount: trackIds.size,
      connectedTrackIds: Array.from(trackIds).slice(0, 24),
      nets: Array.from(nets).sort(),
      method: 'pad-center-to-track-segment-distance<=12（快照坐标单位）'
    };
    routingEvidenceCache.set(cacheKey, evidence);
    return evidence;
  };
  const automatedSilkDecision = (routingList) => {
    const routed = routingList.filter((item) => item && item.connectedTrackCount > 0);
    return {
      decision: 'auto-move-drc-gated',
      evaluatedBy: 'jlc-eda-live-20261229',
      executableAutomatically: true,
      pipeline: 'plan 按器件碰撞边分组并计算单一最小逃逸位移（≤2mm≈78.74mil、板边界内、整组可解）→ 每个器件仅 1 个 pcb.move_component → apply 执行 clearRouting→move→autoRouting→官方 DRC，失败自动回滚且 move_component 失败隔离 → 新强制会话回读与复审；无法在安全上限内整组解开的密集布局组输出 dense-layout-residual 结构化残余，由调用的大模型选择 swap_footprint/人工/显式授权更大偏移。',
      basis: (routed.length
        ? `连通性证据：${routed.map((item) => `${item.designator}(${item.connectedTrackCount} 条铜轨:${(item.nets || []).join('/')})`).join('；')} 已有已布线铜轨，由 apply 事务 clearRouting→autoRouting 自动清线重连，并以官方 DRC 零违规为硬门禁、失败回滚；`
        : '候选器件未取得已布线证据，移动风险更低；')
        + '封装内建丝印是封装库子记录、无独立裁剪 API，故采用“移动器件使丝印/焊盘脱离相交”路线而非修改丝印；物理上无法在安全上限内分离的组保留为结构化残余并输出证据，不通过改阈值/改分类伪造零碰撞。'
    };
  };
  const buildSilkResidualCandidate = (sample) => {
    const source = sample.source || {};
    const target = sample.target || {};
    const conflictComponent = source.componentId || target.componentId || null;
    const summary = componentSummary(conflictComponent);
    const routingEvidence = routingEvidenceFor(conflictComponent);
    const actionFamilies = [];
    if (sample.category === 'silk-builtin-pad') {
      actionFamilies.push({
        action: 'pcb.move_component',
        rationale: '丝印图元与本组件焊盘相交；可在不越出板边、不侵入 keepout 前提下微调器件偏移量消除',
        bounds: '偏移量上限 2.0mm，旋转变化上限 0°，不得改变位号归属'
      });
      actionFamilies.push({
        action: 'pcb.modify_silk',
        rationale: '裁剪/移动该封装内建丝印图元（绑定稳定图元 ID），优先于移动器件'
      });
    } else if (sample.category === 'silk-builtin-geometry') {
      actionFamilies.push({
        action: 'pcb.modify_silk',
        rationale: '裁剪/移动封装内建丝印图元以消除与焊盘/板级丝印/结构的相交'
      });
      actionFamilies.push({
        action: 'pcb.move_component',
        rationale: '若裁剪不可行，可微调器件偏移量（上限 2.0mm）使丝印相交解除'
      });
    }
    actionFamilies.push({
      action: 'pcb.swap_footprint',
      rationale: '若上述动作均会引入新碰撞或越界，则建议更换为无该内建丝印冲突的封装'
    });
    return {
      kind: 'silk-builtin-residual',
      category: sample.category,
      sourceId: source.id || null,
      sourceComponent: summary,
      targetType: target.type || null,
      targetId: target.id || null,
      sourceBBox: source.bbox || null,
      targetBBox: (sample.targetBBox) || null,
      coordinate: sampleLocation(sample),
      routingEvidence,
      automatedDecision: automatedSilkDecision([routingEvidence]),
      actionFamilies
    };
  };
  silkCollisionMetrics.modelActionCandidates = builtinResidualSamples.map(buildSilkResidualCandidate);
  silkCollisionMetrics.modelActionCandidates.push(...padPadOverlapSamples.map((sample) => {
    const routingList = [routingEvidenceFor(sample.leftComponent), routingEvidenceFor(sample.rightComponent)];
    return {
      kind: 'pad-pad-overlap',
      leftPadId: sample.leftPadId,
      rightPadId: sample.rightPadId,
      leftComponent: sample.leftComponent,
      rightComponent: sample.rightComponent,
      leftBBox: sample.leftBBox,
      rightBBox: sample.rightBBox,
      overlapArea: sample.overlapArea,
      routingEvidence: routingList,
      automatedDecision: automatedSilkDecision(routingList),
      actionFamilies: [
        {
          action: 'pcb.move_component',
          rationale: '焊盘-焊盘重叠；微调其中一个器件偏移量（上限 2.0mm）使焊盘分离，绑定器件 PrimitiveId'
        },
        {
          action: 'pcb.swap_footprint',
          rationale: '若微调无法在不引入新碰撞前提下分离，则更换其中一方封装'
        }
      ]
    };
  }));
  silkCollisionMetrics.modelActionCandidateCount = silkCollisionMetrics.modelActionCandidates.length;
  silkCollisionMetrics.modelDecisionNote = '2026-12-29 起自动处置口径：modelActionCandidates 作为 plan.js 分组逃逸规划的结构化输入——同一器件的碰撞对合并为单一最小位移（PCB 坐标单位 mil，上限 2mm≈78.74mil，须整组可解且在板内），每器件生成 1 个 pcb.move_component；apply 以 clearRouting→move→autoRouting→官方 DRC 为事务链路，失败自动回滚并隔离。无法整组安全分离的密集布局/封装库内建丝印遗留输出 dense-layout-residual 残余与最佳逃逸向量，由调用的大模型决策 swap_footprint/人工/授权更大偏移；官方 DRC=0 与制造丝印遇阻焊裁剪仅作为残余风险说明，不再作为“一律不处理”的理由。';
  silkCollisionMetrics.silkCoverage = {
    complete: silkCoverageComplete,
    reason: silkCoverageExplain,
    scope: silkCoverage.scope || '可见位号、板级 3/4 层字符串、可枚举板级 3/4 层图元与顶层组件 3/4 层封装内建丝印',
    builtinSilkRecordCount: rawBuiltinSilk.length,
    builtinSilkEligibleCount,
    builtinSilkGeometryCount: builtinSilkGeometries.length,
    builtinSilkSkippedCount,
    builtinSilkOutsideBoardCount
  };
  const silkStatus = silkCoverageComplete
    && silkCollisionMetrics.totalCollisionCount === 0
    && builtinSilkOutsideBoardCount === 0
    ? 'pass'
    : 'warning';
  rules.push(makeRule({
    id: 'pcb_silk_no_overlap',
    category: 'PCB 布局与丝印',
    group: '11类基础规范',
    name: '丝印无重叠且清晰可读',
    actionType: '自动修改',
    severity: 'warning',
    status: silkStatus,
    evidence: [
      evidence('pcb.designators+strings+silkGeometry+builtinSilk+pads+vias+lines+boardBounds', `实时读取位号 ${allDesignators.length} 个（可见 ${visibleDesignators.length} 个）、3/4 层板级字符串 ${boardStrings.length} 条、可枚举 3/4 层板级丝印几何 ${silkGeometries.length} 个；封装内建丝印记录 ${rawBuiltinSilk.length} 条，其中满足 3/4 层、所属组件为顶层且 transformVerified===true 的可用记录 ${builtinSilkEligibleCount} 条、实际参与几何碰撞检查 ${builtinSilkGeometries.length} 条、跳过 ${builtinSilkSkippedCount} 条（变换未验证 ${builtinSilkUnverifiedCount}、非顶层/缺失组件 ${builtinSilkNonTopCount}、非 3/4 层 ${builtinSilkLayerSkippedCount}）。焊盘归属通过组件 Pads 显式引用建立；仅豁免同组件内建丝印之间（${builtinSilkPairExemptCount} 次）及同组件内建丝印与同组件焊盘（${builtinSilkPadExemptCount} 次），位号与板级丝印不豁免。丝印与盖油铜走线相交（位号/板级 ${textTraceIgnoredCount + silkGeometryTraceIgnoredCount} 处、封装内建丝印 ${builtinSilkTraceIgnoredCount} 处）及与盖油过孔相交（${coveredViaIgnoredCount} 处）按常规工艺不计碰撞；连接器封装结构丝印悬出板边 ${connectorOverhangCount} 处转为人工确认项。检测到 ${silkCollisionMetrics.totalCollisionCount} 处真实丝印碰撞 = 自动可修复位号/板级项 ${actionableAutoCollisionCount} 处 + 封装内建布局遗留项 ${builtinLayoutResidualCount} 处（碰撞对去重）；另有内建丝印越出板框 ${builtinSilkOutsideBoardCount} 处单独列示、不混入碰撞总数，连接器结构悬出 ${connectorOverhangCount} 处为人工确认项，焊盘-焊盘重叠 ${padPadOverlapCount} 对为独立布局诊断项。内建遗留细分：几何类 ${builtinGeometryResidualCount} 处、焊盘类 ${builtinPadResidualCount} 处、过孔类 ${builtinViaResidualCount} 处；人工复核项合计 ${manualReviewCount} 项（不影响自动可修复计数）。涉及 ${designatorCollided.size} 个可见位号和 ${boardStringCollided.size} 个板级字符串。`, Object.assign({}, silkCollisionMetrics, {
        samples: dedupCollisionSamples.slice(0, 60),
        sampleLimit: 60,
        totalSampleCount: dedupCollisionSamples.length,
        collisionPairsDeduplicated: collisionSamples.length !== dedupCollisionSamples.length
      })),
      evidence('pcb.silkCoverage', `silkCoverage.complete=${silkCoverageComplete}；封装内建丝印记录 ${rawBuiltinSilk.length} 条，可用 ${builtinSilkEligibleCount} 条，参与几何检查 ${builtinSilkGeometries.length} 条，缺可测几何 ${builtinSilkNoGeometryCount} 条，跳过 ${builtinSilkSkippedCount} 条。${silkCoverageExplain}`, Object.assign({}, silkCoverage, {
        scope: silkCoverage.scope || '可见位号、板级 3/4 层字符串、可枚举板级 3/4 层图元与顶层组件 3/4 层封装内建丝印',
        complete: silkCoverageComplete,
        builtinSilkEligibleCount,
        builtinSilkGeometryCount: builtinSilkGeometries.length,
        builtinSilkSkippedCount,
        builtinSilkCollisionCount,
        connectorOverhangCount
      }))
    ],
    suggestion: !silkCoverageComplete
      ? (silkCollisionMetrics.totalCollisionCount > 0
        ? '自动可修复项（位号/板级字符串碰撞 ' + actionableAutoCollisionCount + ' 处）：优先用 pcb.modify_attribute 将碰撞位号移至所属器件附近安全位置（单次最多 32 个）并复核剩余样本；封装内建布局遗留项（' + builtinLayoutResidualCount + ' 处）不可用位号避让消除，需人工调整器件位置/封装并复核制造预览；封装内建丝印覆盖不完整（' + silkCoverageExplain + '），本规则保持 warning。'
        : '当前未见自动可修复丝印碰撞；封装内建丝印覆盖不完整（' + silkCoverageExplain + '），仍需人工复核顶层/底层制造预览，本规则保持 warning。')
      : (silkCollisionMetrics.totalCollisionCount > 0
        ? (actionableAutoCollisionCount > 0
          ? '自动可修复项（位号/板级字符串碰撞 ' + actionableAutoCollisionCount + ' 处）：使用 pcb.modify_attribute 将碰撞可见位号移至所属器件附近安全位置并重新审计。'
          : '')
        + (builtinLayoutResidualCount > 0
          ? '封装内建布局遗留项（' + builtinLayoutResidualCount + ' 处）：已输出 ' + silkCollisionMetrics.modelActionCandidateCount + ' 条结构化自动修复候选（modelActionCandidates，含 pcb.modify_silk / pcb.move_component / pcb.swap_footprint 动作族），由调用的大模型依据证据自主选定动作并生成计划，不再硬归人工（涉及 ' + residualOffenders.slice(0, 6).map((item) => (item.designator || '未知器件') + (item.footprint ? '(' + item.footprint + ')' : '')).join('、') + '）。'
          : '')
        + (builtinSilkOutsideBoardCount > 0 ? '内建丝印越出板框 ' + builtinSilkOutsideBoardCount + ' 处请结合制造预览确认。' : '')
        + (padPadOverlapCount > 0 ? '另发现焊盘-焊盘重叠 ' + padPadOverlapCount + ' 对，已输出 pcb.move_component/pcb.swap_footprint 候选，由大模型自主选定。' : '')
        + (connectorOverhangCount > 0 ? '连接器结构悬出 ' + connectorOverhangCount + ' 处请结合装配结构确认。' : '')
        + (builtinLayoutResidualCount > 0 || actionableAutoCollisionCount > 0 ? '' : (padPadOverlapCount > 0 || connectorOverhangCount > 0 ? '' : '可枚举位号、板级文本、板级 3/4 层丝印几何与封装内建丝印覆盖完整且未发现真实碰撞或越界。'))
        : '可枚举位号、板级文本、板级 3/4 层丝印几何与封装内建丝印覆盖完整且未发现真实碰撞或越界' + (connectorOverhangCount > 0 ? '（连接器结构悬出 ' + connectorOverhangCount + ' 处请结合装配结构确认）' : '') + '。'),
    metrics: silkCollisionMetrics
  }));

  // 2027-01-01：位号归属可读性（与 plan.js designatorAssociationState 同口径）。
  // 位号距所属器件本体（焊盘包围盒）超过 max(40, 字号) mil 判为远离；与另一器件更近则标记易误比对。
  const associationBodies = planLib.buildComponentBodyMap(pcb);
  const associationRows = [];
  const associationThresholds = new Set();
  for (const item of visibleDesignators) {
    if (!item || item.Key !== 'Designator') continue;
    const ownerId = common.text(item.ParentPrimitiveId);
    const state = ownerId ? planLib.designatorAssociationState(item, ownerId, associationBodies) : null;
    if (!state) continue;
    associationThresholds.add(state.threshold);
    associationRows.push({
      primitiveId: common.text(item.PrimitiveId) || null,
      designator: common.text(item.Value) || null,
      layer: common.finite(item.Layer),
      fontSize: common.finite(item.FontSize),
      ownerId: state.ownerId,
      ownerDesignator: state.ownerDesignator,
      ownerBody: state.ownerBody,
      box: state.frame,
      ownerGapMil: state.gap,
      thresholdMil: state.threshold,
      far: state.far,
      ambiguous: state.ambiguous,
      nearestOtherId: state.nearestOtherId,
      nearestOtherDesignator: state.nearestOtherDesignator,
      nearestOtherGapMil: state.nearestOtherGap,
      issue: state.issue,
      reason: state.reason
    });
  }
  const associationIssueRows = associationRows
    .filter((row) => row.issue)
    .sort((left, right) => right.ownerGapMil - left.ownerGapMil);
  const associationFarCount = associationRows.filter((row) => row.far).length;
  const associationAmbiguousCount = associationRows.filter((row) => row.ambiguous).length;
  const associationMaxGap = associationRows.reduce((max, row) => Math.max(max, row.ownerGapMil), 0);
  const associationThresholdMin = associationThresholds.size
    ? Math.min(...associationThresholds)
    : planLib.DESIGNATOR_ASSOCIATION_MIN_MARGIN;
  const associationThresholdMax = associationThresholds.size ? Math.max(...associationThresholds) : associationThresholdMin;
  const associationThresholdRule = associationThresholdMin === associationThresholdMax
    ? `max(${planLib.DESIGNATOR_ASSOCIATION_MIN_MARGIN}, ceil(1.1×fontSize))=${associationThresholdMin} mil`
    : `max(${planLib.DESIGNATOR_ASSOCIATION_MIN_MARGIN}, ceil(1.1×fontSize)) mil（本板 ${associationThresholdMin}~${associationThresholdMax}）`;
  const associationUnownedCount = visibleDesignators.filter((item) => (
    item && item.Key === 'Designator'
    && !associationRows.some((row) => row.primitiveId === common.text(item.PrimitiveId))
  )).length;
  // 2027-01-02：位号朝向可读性（倒置 180° / 镜像状态与层约定不符）与 plan.js 同口径。
  const orientationRows = [];
  for (const item of visibleDesignators) {
    if (!item || item.Key !== 'Designator') continue;
    const state = planLib.designatorOrientationState(item);
    if (!state || !state.issue) continue;
    orientationRows.push({
      primitiveId: common.text(item.PrimitiveId) || null,
      designator: common.text(item.Value) || null,
      layer: state.layer,
      rotation: state.rotation,
      mirror: state.mirror,
      expectedMirror: state.expectedMirror,
      inverted: state.inverted,
      mirrored: state.mirrored,
      reason: state.reason
    });
  }
  const orientationInvertedCount = orientationRows.filter((row) => row.inverted).length;
  const orientationMirroredCount = orientationRows.filter((row) => row.mirrored).length;
  const associationStatus = visibleDesignators.length === 0
    ? 'not_applicable'
    : (associationBodies.size === 0
      ? 'unknown'
      : ((associationIssueRows.length || orientationRows.length) ? 'warning' : 'pass'));
  const orientationSuggestion = orientationRows.length
    ? `位号文本朝向：${orientationRows.length} 个位号倒置或镜像异常（${orientationRows.slice(0, 6).map((row) => `${row.designator || row.primitiveId}(${row.rotation}°${row.mirror ? ', 镜像' : ''}，预期 0°${row.expectedMirror ? ', 镜像' : ''})`).join('、')}）：默认 modify 计划会用 pcb.modify_attribute 将朝向规范化为水平 0°（顶层不镜像、底层镜像），必要时平移到满足 ${planLib.PCB_DESIGNATOR_SAFETY} 单位安全间距的位置；仅调整位号文本，不移动器件与走线。`
    : '';
  rules.push(makeRule({
    id: 'pcb_designator_association',
    category: 'PCB 布局与丝印',
    group: '11类基础规范',
    name: '位号丝印贴近所属器件易比对',
    actionType: '自动修改',
    severity: 'warning',
    status: associationStatus,
    evidence: [
      evidence('pcb.designators+components+pads+componentPins', `可见位号 ${visibleDesignators.length} 个，可按 ParentPrimitiveId 归属到器件本体（焊盘包围盒）的 ${associationRows.length} 个（无法归属 ${associationUnownedCount} 个）；阈值 ${associationThresholdRule}（正文高度一致才便于比对）；判定远离所属器件 ${associationFarCount} 个、比所属器件更贴近其他器件 ${associationAmbiguousCount} 个，合计需归位 ${associationIssueRows.length} 个；最大位号-器件间距 ${common.round(associationMaxGap, 2)} mil；位号文本朝向：倒置(180°) ${orientationInvertedCount} 个、镜像状态异常 ${orientationMirroredCount} 个（顶层 Layer3 应水平不镜像、底层 Layer4 应水平且镜像）。`, {
        visibleDesignatorCount: visibleDesignators.length,
        ownedCount: associationRows.length,
        unownedCount: associationUnownedCount,
        farCount: associationFarCount,
        ambiguousCount: associationAmbiguousCount,
        issueCount: associationIssueRows.length,
        maxGapMil: common.round(associationMaxGap, 2),
        thresholdRule: associationThresholdRule,
        thresholdMinMil: associationThresholdMin,
        thresholdMaxMil: associationThresholdMax,
        orientationIssueCount: orientationRows.length,
        invertedCount: orientationInvertedCount,
        mirroredCount: orientationMirroredCount,
        orientationSamples: orientationRows.slice(0, 60),
        totalOrientationIssueCount: orientationRows.length,
        samples: associationIssueRows.slice(0, 60).map((row) => ({
          primitiveId: row.primitiveId,
          designator: row.designator,
          ownerDesignator: row.ownerDesignator,
          ownerGapMil: row.ownerGapMil,
          thresholdMil: row.thresholdMil,
          nearestOtherDesignator: row.nearestOtherDesignator,
          nearestOtherGapMil: row.nearestOtherGapMil,
          reason: row.reason,
          box: row.box,
          ownerBody: row.ownerBody
        })),
        sampleLimit: 60,
        totalIssueCount: associationIssueRows.length
      })
    ],
    suggestion: associationStatus === 'not_applicable'
      ? '当前 PCB 无可比对的可见位号。'
      : associationStatus === 'unknown'
        ? ('快照缺少组件/焊盘归属信息，无法评估位号与器件对应关系；先确认 PCB 快照完整。' + orientationSuggestion)
        : (associationIssueRows.length
          ? `共 ${associationIssueRows.length} 个位号远离所属器件或更贴近其他器件（最远 ${common.round(associationMaxGap, 2)} mil）：默认 modify 计划会生成 pcb.modify_attribute 位号归位动作（在所属器件四周按贴近优先/上下优先/安全间距 ${planLib.PCB_DESIGNATOR_SAFETY} 单位搜索，不移动器件、不改铜箔走线，validatePlan 与执行前置复核同口径），实测最严重者：${associationIssueRows.slice(0, 6).map((row) => `${row.designator || row.primitiveId}(${row.ownerGapMil}mil${row.ambiguous ? `, 距${row.nearestOtherDesignator || '其他器件'}仅${row.nearestOtherGapMil}mil` : ''})`).join('、')}。只需建议不改动时用 --designator-align advise，禁用用 --designator-align off。`
          : '全部可见位号均贴近所属器件且无更贴近其他器件的情况，便于人工比对位号与器件。') + orientationSuggestion,
    metrics: {
      visibleDesignatorCount: visibleDesignators.length,
      ownedCount: associationRows.length,
      unownedCount: associationUnownedCount,
      farCount: associationFarCount,
      ambiguousCount: associationAmbiguousCount,
      issueCount: associationIssueRows.length,
      maxGapMil: common.round(associationMaxGap, 2),
      thresholdRule: associationThresholdRule,
      thresholdMinMil: associationThresholdMin,
      thresholdMaxMil: associationThresholdMax,
      orientationIssueCount: orientationRows.length,
      invertedCount: orientationInvertedCount,
      mirroredCount: orientationMirroredCount,
      safetyMargin: planLib.PCB_DESIGNATOR_SAFETY
    }
  }));

  const traceLengthByLayer = new Map();
  let totalTraceLength = 0;
  const widths = [];
  for (const line of pcb.lines || []) {
    const x1 = common.finite(line.StartX);
    const y1 = common.finite(line.StartY);
    const x2 = common.finite(line.EndX);
    const y2 = common.finite(line.EndY);
    if ([x1, y1, x2, y2].includes(null)) continue;
    const length = Math.hypot(x2 - x1, y2 - y1);
    totalTraceLength += length;
    const layer = String(common.finite(line.Layer) ?? '未知');
    traceLengthByLayer.set(layer, (traceLengthByLayer.get(layer) || 0) + length);
    const width = common.finite(line.LineWidth);
    if (width !== null) widths.push(width);
  }
  const routingAnalysis = routingOpt.analyzeRouting(pcb, { maxRewrites: 24 });
  const routingBeautify = routingAnalysis.beautify;
  const routingInterference = routingAnalysis.interference;
  const routingIssueCount = routingBeautify.candidateCount;
  // 仅当存在“可安全处理候选 / 非 45°/90° 线段 / 同侧穿越干扰”时告警；
  // 被障碍约束而无法安全优化的绕行与微短段保留为指标证据，不再形成永久不可操作告警。
  const routingStatus = routingAnalysis.lineCount === 0
    ? 'not_applicable'
    : (routingIssueCount > 0 || routingAnalysis.nonOctilinearSegmentCount > 0 || routingInterference.crossingLineCount > 0)
      ? 'warning'
      : 'pass';
  rules.push(makeRule({
    id: 'pcb_routing_clean',
    category: 'PCB 布线与信号完整性',
    group: '11类基础规范',
    name: '走线简洁与路径合理性',
    actionType: '自动检测',
    severity: 'info',
    status: routingStatus,
    evidence: [
      evidence('pcb.lines', `共 ${routingAnalysis.lineCount} 条铜层走线，总长度 ${common.round(totalTraceLength, 1)} mil；各层长度 ${JSON.stringify(Object.fromEntries([...traceLengthByLayer.entries()].map(([k, v]) => [k, common.round(v, 1)])))}。`, {
        lineCount: pcb.lines.length,
        copperLineCount: routingAnalysis.lineCount,
        totalLength: common.round(totalTraceLength, 1),
        layerLengths: Object.fromEntries([...traceLengthByLayer.entries()].map(([k, v]) => [k, common.round(v, 1)]))
      }),
      evidence('pcb.lines.geometry', `按锚点（焊盘/过孔/分支/端点）拆分 ${routingAnalysis.subchainCount} 条子链：几何弯折 ${routingAnalysis.bendCounts.bends} 个（45°折角 ${routingAnalysis.bendCounts.diagonal45}/直角 ${routingAnalysis.bendCounts.right}/锐角 ${routingAnalysis.bendCounts.acute}/非典型斜角 ${routingAnalysis.bendCounts.oblique}）；相对锚点最短 45°/90° 路径多出的不必要弯折 ${routingAnalysis.unnecessaryBendCount} 个、非 45°/90° 线段 ${routingAnalysis.nonOctilinearSegmentCount} 段、微短段(<2mil) ${routingAnalysis.microSegmentCount} 段；近似直角拐角（水平/垂直两段 45° 弯之间由 <2mil 微短段倒角过渡，视觉上呈直角，如 autoRouting 留下的 1~1.5mil 倒角）${routingAnalysis.pseudoRightAngleCornerCount || 0} 处；走线总长相对“同端点八方向下界之和”的绕行比 ${routingAnalysis.lowerBound.octilinearDetourRatio}。`, {
        subchainCount: routingAnalysis.subchainCount,
        bendCounts: routingAnalysis.bendCounts,
        unnecessaryBendCount: routingAnalysis.unnecessaryBendCount,
        nonOctilinearSegmentCount: routingAnalysis.nonOctilinearSegmentCount,
        microSegmentCount: routingAnalysis.microSegmentCount,
        pseudoRightAngleCornerCount: routingAnalysis.pseudoRightAngleCornerCount || 0,
        pseudoRightAngleSamples: routingAnalysis.pseudoRightAngleSamples || [],
        lowerBound: routingAnalysis.lowerBound,
        detourSamples: routingAnalysis.detourSamples
      }),
      evidence('pcb.lines+components.pads', `安全可处理候选 ${routingBeautify.candidateCount} 处：净长度变化 ${routingBeautify.totalGainMil} mil（旧总长 ${routingBeautify.totalOldLength}→新 ${routingBeautify.totalNewLength} mil）、弯折变化 ${routingBeautify.totalNewBends - routingBeautify.totalOldBends}；其中锐角拐角修复 ${routingBeautify.acuteRepairCount || 0} 处（合计增加 ${routingBeautify.totalAcuteRepairExtraMil || 0} mil）；同侧铜层异网走线穿越器件焊盘包围盒 ${routingInterference.crossingLineCount} 段、涉及 ${routingInterference.affectedComponentCount} 个器件。`, {
        beautify: routingBeautify,
        traceComponentInterference: routingInterference,
        policy: '45-degree-shortest-safe-redraw-with-drc-gate',
        enableCommand: 'node scripts/run.js <工程.eprj3> --mode modify --pcb-routing-optimize auto'
      })
    ],
    suggestion: routingStatus === 'not_applicable'
      ? '当前 PCB 无铜层走线，本项不适用。'
      : routingStatus === 'pass'
        ? '未发现可安全精简的多余弯折/绕行，也未发现异网走线穿越器件本体；走线保持 45°/90° 与较短路径。'
        : `发现 ${routingAnalysis.unnecessaryBendCount} 个障碍约束绕行/不必要弯折、${routingAnalysis.microSegmentCount} 个微短段、${routingAnalysis.nonOctilinearSegmentCount} 段非 45°/90° 线段、${routingAnalysis.pseudoRightAngleCornerCount || 0} 处近似直角拐角（<2mil 45° 微短段倒角）；其中 ${routingIssueCount} 处可在官方 DRC 增量门禁（动作前实时 DRC 为基线、基线为 0 时等价 DRC=0）下安全处理（含微短段倒角加宽候选，常规精简净长度变化 ${routingBeautify.totalGainMil} mil；锐角修复 ${routingBeautify.acuteRepairCount || 0} 处，长度增量上限 40mil/处）；另有同侧铜层异网走线穿越 ${routingInterference.affectedComponentCount} 个器件本体（${routingInterference.crossingLineCount} 段），可参考 --pcb-layout-optimize 的路由感知布局建议（默认 advise）。默认 --pcb-routing-optimize advise 仅输出候选与建议（不删改走线）；显式 --pcb-routing-optimize auto 才生成 pcb.beautify_routing 动作（删旧段+建 45°/90° 新段、重建铺铜、DRC 增量门禁+失败回滚）；禁用用 off。`,
    metrics: {
      lineCount: routingAnalysis.lineCount,
      copperLineCount: routingAnalysis.lineCount,
      totalLength: common.round(totalTraceLength, 1),
      subchainCount: routingAnalysis.subchainCount,
      bendCounts: routingAnalysis.bendCounts,
      unnecessaryBendCount: routingAnalysis.unnecessaryBendCount,
      nonOctilinearSegmentCount: routingAnalysis.nonOctilinearSegmentCount,
      microSegmentCount: routingAnalysis.microSegmentCount,
      pseudoRightAngleCornerCount: routingAnalysis.pseudoRightAngleCornerCount || 0,
      octilinearDetourRatio: routingAnalysis.lowerBound.octilinearDetourRatio,
      beautifyCandidateCount: routingBeautify.candidateCount,
      beautifyGainMil: routingBeautify.totalGainMil,
      beautifyBendGain: Math.max(0, routingBeautify.totalOldBends - routingBeautify.totalNewBends),
      beautifyAcuteRepairCount: routingBeautify.acuteRepairCount || 0,
      beautifyAcuteRepairExtraMil: routingBeautify.totalAcuteRepairExtraMil || 0,
      traceComponentInterferenceCount: routingInterference.crossingLineCount,
      traceComponentInterferenceComponentCount: routingInterference.affectedComponentCount
    }
  }));

  const bendAnalysis = analyzeBends(pcb.lines || []);
  const bendCounts = bendAnalysis.counts;
  rules.push(makeRule({
    id: 'pcb_corner_45deg',
    category: 'PCB 布线与信号完整性',
    group: '11类基础规范',
    name: '走线拐角符合 45°/90° 规范',
    actionType: '自动检测',
    severity: 'warning',
    status: bendCounts.acute > 0 ? 'error' : bendCounts.oblique > 0 ? 'warning' : 'pass',
    evidence: [
      evidence('pcb.lines.geometry', `同层同网共享端点共识别 ${bendCounts.bends} 个夹角：直角 ${bendCounts.right}、45°折角(内角135°) ${bendCounts.diagonal45}、直续 ${bendCounts.straight}、锐角 ${bendCounts.acute}、非典型斜角 ${bendCounts.oblique}。`, {
        counts: bendCounts,
        acuteSamples: bendAnalysis.acuteSamples,
        obliqueSamples: bendAnalysis.obliqueSamples
      })
    ],
    suggestion: bendCounts.acute
      ? '优先消除锐角拐点。'
      : bendCounts.oblique
        ? '复核非典型斜角样本；若为封装扇出或特殊约束可保留，否则整理为 45°/90° 路径。'
        : '未发现违反 45°/90° 规则的拐角。',
    metrics: bendCounts
  }));

  const impedanceCandidates = allNets.filter((name) => /(USB|HDMI|LVDS|ETH|CAN|DIFF)/i.test(name));
  rules.push(makeRule({
    id: 'pcb_impedance_control',
    category: 'PCB 布线与信号完整性',
    group: '11类基础规范',
    name: '阻抗与叠层控制',
    actionType: '需工程判断',
    severity: 'warning',
    status: impedanceCandidates.length ? 'manual' : 'not_applicable',
    evidence: [
      evidence('pcb.snapshot', `疑似需阻抗控制网络 ${impedanceCandidates.length} 个；当前实时快照未导出完整叠层、介质厚度、铜厚和目标阻抗规则。`, {
        candidates: impedanceCandidates
      })
    ],
    suggestion: impedanceCandidates.length
      ? '从制造设置与板厂叠层参数计算线宽/间距，人工核对目标阻抗；证据不足，不判定为通过。'
      : '未识别到 USB、差分或其他需阻抗控制候选网络，本项不适用；若后续增加高速接口需重新检查。',
    metrics: { candidateCount: impedanceCandidates.length }
  }));

  rules.push(makeRule({
    id: 'pcb_diff_route',
    category: 'PCB 布线与信号完整性',
    group: '11类基础规范',
    name: '差分线同层、等距与等长',
    actionType: '自动检测',
    severity: 'error',
    status: differentialNets.length ? 'manual' : 'not_applicable',
    evidence: [
      evidence('pcb.netlist+schematic.netlist', `原理图疑似差分网络 ${differentialNets.length} 条；PCB 网表网络 ${Object.keys(pcbNetlist.nets || {}).length} 个。`, {
        differentialNets
      })
    ],
    suggestion: differentialNets.length
      ? '按目标协议人工设置差分规则并检查层、间距和长度误差；Skill 不盲改差分拓扑。'
      : '未识别到差分对，本规则不适用。',
    metrics: { differentialNetCount: differentialNets.length }
  }));

  const powerNetStats = new Map();
  const viaCountByNet = new Map();
  for (const via of pcb.vias || []) {
    const net = common.text(via && via.Net);
    if (net) viaCountByNet.set(net, (viaCountByNet.get(net) || 0) + 1);
  }
  const powerWidths = [];
  const signalWidths = [];
  const allLineWidths = [];
  const narrowSamples = [];
  for (const line of pcb.lines || []) {
    const width = common.finite(line.LineWidth);
    if (width === null) continue;
    allLineWidths.push(width);
    const net = common.text(line.Net) || '(无网络)';
    const power = isPowerNetName(net);
    if (power) powerWidths.push(width);
    else signalWidths.push(width);
    const segment = pcbLineSegment(line);
    const length = segment ? Math.hypot(segment.x2 - segment.x1, segment.y2 - segment.y1) : 0;
    const threshold = power ? 10 : 8;
    let stat = powerNetStats.get(net);
    if (!stat) {
      stat = {
        net,
        isPower: power,
        isGround: isGroundNetName(net),
        segmentCount: 0,
        totalLengthMil: 0,
        minWidth: null,
        maxWidth: null,
        narrowCount: 0,
        layers: new Set()
      };
      powerNetStats.set(net, stat);
    }
    stat.segmentCount += 1;
    stat.totalLengthMil += length;
    stat.minWidth = stat.minWidth === null ? width : Math.min(stat.minWidth, width);
    stat.maxWidth = stat.maxWidth === null ? width : Math.max(stat.maxWidth, width);
    if (width < threshold) {
      stat.narrowCount += 1;
      if (narrowSamples.length < 12) {
        narrowSamples.push({
          net,
          layer: common.finite(line.Layer),
          width,
          x: segment ? common.round((segment.x1 + segment.x2) / 2, 1) : null,
          y: segment ? common.round((segment.y1 + segment.y2) / 2, 1) : null
        });
      }
    }
    const layer = common.finite(line.Layer);
    if (layer !== null) stat.layers.add(layer);
  }
  const minPowerWidth = powerWidths.length ? Math.min(...powerWidths) : null;
  const minSignalWidth = signalWidths.length ? Math.min(...signalWidths) : null;
  const narrowPower = powerWidths.filter((width) => width < 10).length;
  const narrowSignal = signalWidths.filter((width) => width < 8).length;
  const powerNetDetails = [...powerNetStats.values()]
    .filter((stat) => stat.isPower)
    .map((stat) => ({
      net: stat.net,
      isGround: stat.isGround,
      segmentCount: stat.segmentCount,
      totalLengthMil: common.round(stat.totalLengthMil, 1),
      minWidth: stat.minWidth,
      maxWidth: stat.maxWidth,
      narrowCount: stat.narrowCount,
      viaCount: viaCountByNet.get(stat.net) || 0,
      layers: [...stat.layers].sort((a, b) => a - b)
    }))
    .sort((a, b) => (b.narrowCount - a.narrowCount) || (b.totalLengthMil - a.totalLengthMil));
  rules.push(makeRule({
    id: 'pcb_trace_width',
    category: 'PCB 工艺与可靠性',
    group: '11类基础规范',
    name: '线宽匹配电流与工艺能力',
    actionType: '自动检测',
    severity: 'error',
    status: narrowPower > 0 || narrowSignal > 0 ? 'error' : 'pass',
    evidence: [
      evidence('pcb.lines+vias', `电源/地线最小线宽 ${minPowerWidth ?? '未知'}，窄于 10mil 的 ${narrowPower} 段；信号线最小线宽 ${minSignalWidth ?? '未知'}，窄于 8mil 的 ${narrowSignal} 段。主要电源/地网络：${powerNetDetails.slice(0, 6).map((item) => `${item.net}=${item.minWidth}~${item.maxWidth}mil/${item.segmentCount}段/过孔${item.viaCount}`).join('，') || '无'}。`, {
        powerMinWidth: minPowerWidth,
        signalMinWidth: minSignalWidth,
        narrowPowerCount: narrowPower,
        narrowSignalCount: narrowSignal,
        widthRange: allLineWidths.length ? { min: Math.min(...allLineWidths), max: Math.max(...allLineWidths) } : null,
        powerNets: powerNetDetails.slice(0, 20),
        narrowSamples
      })
    ],
    suggestion: narrowPower || narrowSignal
      ? '检查低于 10/8 mil 的细线是否仅为焊盘颈部短距离扇出；电源输入/输出、GND、开关回路与 IC 供电需按实际最大电流、铜厚、允许温升和工艺能力核算线宽（当前快照无电流/铜厚/温升参数，本规则只做几何阈值提示），避免盲目加宽或堆叠不必要过孔。'
      : '所有实时走线满足 10 mil 电源/地、8 mil 信号的最低几何阈值；仍需按实际最大电流、铜厚、允许温升、过孔载流与制造工艺复核，线宽不是越宽越好。',
    metrics: {
      minPowerWidth,
      minSignalWidth,
      narrowPower,
      narrowSignal,
      powerNetCount: powerNetDetails.length,
      powerNets: powerNetDetails.slice(0, 20),
      narrowSamples
    }
  }));

  // 铺铜/铜面统一判定（2026-12-29）：融合覆铜定义 pours、覆铜成品 poured、填充 fills、实心区域 regions
  // 四条实时采集通道及各自 collectionStatus，输出 present/absent/unknown 三态与置信度。
  // 旧逻辑只看 pcb.pours 且在采集失败时仍输出“当前工程没有覆铜”，会把“采不到”误判成“没有”。
  const copperPourState = (() => {
    const statuses = (pcb && pcb.collectionStatus) || {};
    const channels = [
      { key: 'pours', label: '覆铜定义', count: Array.isArray(pcb.pours) ? pcb.pours.length : 0, status: statuses.pours || null },
      { key: 'poured', label: '覆铜成品', count: Array.isArray(pcb.poured) ? pcb.poured.length : 0, status: statuses.poured || null },
      { key: 'fills', label: '填充区域', count: Array.isArray(pcb.fills) ? pcb.fills.length : 0, status: statuses.fills || null },
      { key: 'regions', label: '实心区域', count: Array.isArray(pcb.regions) ? pcb.regions.length : 0, status: statuses.regions || null }
    ];
    const totalCount = channels.reduce((sum, channel) => sum + channel.count, 0);
    const failedChannels = channels.filter((channel) => channel.status && channel.status.ok === false).map((channel) => channel.key);
    const unconfirmedEmpty = channels
      .filter((channel) => channel.count === 0 && channel.status && channel.status.ok !== false && channel.status.confirmedEmpty !== true)
      .map((channel) => channel.key);
    const nets = [...new Set((pcb.pours || []).map((item) => common.text(item && item.Net)).filter(Boolean))];
    let status;
    let confidence;
    if (totalCount > 0) {
      status = 'present';
      confidence = failedChannels.length ? 'medium' : 'high';
    } else if (failedChannels.length || unconfirmedEmpty.length) {
      status = 'unknown';
      confidence = 'low';
    } else {
      status = 'absent';
      confidence = 'high';
    }
    const summary = status === 'present'
      ? `实时读取到铜面对象 ${totalCount} 个（覆铜定义 ${channels[0].count}/覆铜成品 ${channels[1].count}/填充 ${channels[2].count}/实心区域 ${channels[3].count}）${nets.length ? `，网络 ${nets.join('/')}` : ''}。`
      : status === 'absent'
        ? '覆铜定义/覆铜成品/填充/实心区域 4 条实时采集通道均成功且确认空（pours=poured=fills=regions=0），判定当前工程无铺铜。'
        : `铺铜采集不完整（失败通道：${failedChannels.join(',') || '无'}；未确认空通道：${unconfirmedEmpty.join(',') || '无'}），不能据此断言有无铺铜。`;
    return {
      status,
      confidence,
      summary,
      pourCount: channels[0].count,
      pouredCount: channels[1].count,
      fillCount: channels[2].count,
      regionCount: channels[3].count,
      totalCount,
      nets,
      failedChannels,
      unconfirmedEmpty,
      channels: channels.map((channel) => ({
        key: channel.key,
        label: channel.label,
        count: channel.count,
        ok: channel.status ? channel.status.ok : null,
        confirmedEmpty: channel.status ? channel.status.confirmedEmpty === true : null
      }))
    };
  })();

  const clearanceGroup = (drc.groups || []).find((group) => /clearance/i.test(group.name || ''));
  const clearanceViolations = clearanceGroup
    ? clearanceGroup.count
    : drc.totalCount === 0 ? 0 : null;
  rules.push(makeRule({
    id: 'pcb_copper_clearance',
    category: 'PCB 工艺与可靠性',
    group: '11类基础规范',
    name: '铜皮与走线安全间距',
    actionType: '自动检测',
    severity: 'error',
    status: drc.status === 'passed' && clearanceViolations === 0
      ? 'pass'
      : drc.status === 'failed' || (clearanceViolations !== null && clearanceViolations > 0)
        ? 'error'
        : 'unknown',
    evidence: [
      evidence('pcb.drc', `实时 DRC 状态 ${drc.status || 'unknown'}，总计 ${drc.totalCount ?? '未知'} 项；Clearance Error 组 ${clearanceViolations ?? '未取得'} 项。`, {
        drcStatus: drc.status || 'unknown',
        drcState: drc.state || null,
        officialDrcViolationCount: drc.totalCount === undefined ? null : drc.totalCount,
        totalCount: drc.totalCount,
        clearanceCount: clearanceViolations,
        groups: drc.groups || []
      })
    ],
    suggestion: (drc.status === 'passed'
      ? (copperPourState.status === 'absent'
        ? '实时 DRC 未发现间距问题；已通过 pours/poured/fills/regions 四通道确认当前工程无铺铜，若后续铺铜必须重新运行 DRC。'
        : copperPourState.status === 'present'
          ? `实时 DRC 未发现间距问题；当前工程存在 ${copperPourState.totalCount} 个铜面对象（${copperPourState.nets.join('/') || '未命名网络'}），覆铜/铜面变更后必须重新运行 DRC。`
          : '实时 DRC 未发现间距问题；但铺铜采集不完整，不能确认是否已有铺铜，建议补采后再下结论；任何铺铜变更后必须重新运行 DRC。')
      : '修复 DRC 间距问题后再生成制造数据。') + ' 若涉及市电/高压，另按对应安规标准核查爬电距离、电气间隙与绝缘，DRC 铜距不能替代安规间距。',
    metrics: {
      clearanceCount: clearanceViolations,
      drcTotal: drc.totalCount,
      officialDrcViolationCount: drc.totalCount === undefined ? null : drc.totalCount,
      copperPourStatus: copperPourState.status,
      copperPourConfidence: copperPourState.confidence,
      copperPour: copperPourState
    }
  }));

  const annularRings = (pcb.pads || [])
    .filter((pad) => pad && pad.Metallization === true)
    .map((pad) => ({ pad, ring: padAnnularRing(pad) }))
    .filter((item) => item.ring !== null);
  const minAnnular = annularRings.length
    ? Math.min(...annularRings.map((item) => item.ring))
    : null;
  const thinAnnular = annularRings.filter((item) => item.ring < 4);
  rules.push(makeRule({
    id: 'pcb_pad_reliability',
    category: 'PCB 工艺与可靠性',
    group: '11类基础规范',
    name: '焊盘孔径与焊环可靠性',
    actionType: '自动检测',
    severity: 'warning',
    status: annularRings.length === 0
      ? 'not_applicable'
      : thinAnnular.length ? 'warning' : 'pass',
    evidence: [
      evidence('pcb.pads', `检查 ${annularRings.length} 个金属化通孔焊盘，最小焊环 ${minAnnular === null ? '未知' : common.round(minAnnular, 3)} mil；小于 4 mil 的 ${thinAnnular.length} 个。`, {
        checkedPads: annularRings.length,
        minAnnularRing: minAnnular === null ? null : common.round(minAnnular, 3),
        thinPads: thinAnnular.slice(0, 20).map((item) => ({
          primitiveId: item.pad.PrimitiveId,
          padNumber: item.pad.PadNumber,
          annularRing: common.round(item.ring, 3)
        }))
      })
    ],
    suggestion: thinAnnular.length
      ? '增大焊盘外径或减小孔径，避免钻孔偏位导致破环。'
      : '当前通孔焊盘焊环满足 4 mil 自动检测阈值；仍需按板厂工艺等级复核。',
    metrics: { minAnnularRing: minAnnular === null ? null : common.round(minAnnular, 3), thinCount: thinAnnular.length }
  }));

  const viaRings = (pcb.vias || []).map((via) => {
    const hole = common.finite(via.HoleDiameter);
    const diameter = common.finite(via.Diameter);
    return {
      via,
      ring: hole === null || diameter === null ? null : (diameter - hole) / 2
    };
  }).filter((item) => item.ring !== null);
  const minViaRing = viaRings.length ? Math.min(...viaRings.map((item) => item.ring)) : null;
  const thinVias = viaRings.filter((item) => item.ring < 4);
  const powerVias = (pcb.vias || []).filter((via) => isPowerNetName(via.Net));
  const powerViaDetails = [...powerVias.reduce((map, via) => {
    const net = common.text(via.Net) || '无网络';
    const hole = common.finite(via.HoleDiameter);
    const diameter = common.finite(via.Diameter);
    const ring = hole === null || diameter === null ? null : (diameter - hole) / 2;
    let entry = map.get(net);
    if (!entry) {
      entry = { net, count: 0, minRing: null, minHole: null, minDiameter: null };
      map.set(net, entry);
    }
    entry.count += 1;
    if (ring !== null) entry.minRing = entry.minRing === null ? ring : Math.min(entry.minRing, ring);
    if (hole !== null) entry.minHole = entry.minHole === null ? hole : Math.min(entry.minHole, hole);
    if (diameter !== null) entry.minDiameter = entry.minDiameter === null ? diameter : Math.min(entry.minDiameter, diameter);
    return map;
  }, new Map()).values()].sort((a, b) => b.count - a.count);
  rules.push(makeRule({
    id: 'pcb_via_reliability',
    category: 'PCB 工艺与可靠性',
    group: '11类基础规范',
    name: '过孔导通与散热可靠性',
    actionType: '自动检测',
    severity: 'warning',
    status: viaRings.length === 0
      ? 'not_applicable'
      : thinVias.length ? 'error' : 'pass',
    evidence: [
      evidence('pcb.vias', `共 ${pcb.vias.length} 个过孔，最小焊环 ${minViaRing === null ? '未知' : minViaRing} mil；电源/地网络过孔 ${powerVias.length} 个（${powerViaDetails.slice(0, 6).map((item) => `${item.net}×${item.count}`).join('、') || '无'}），焊环小于 4 mil 的 ${thinVias.length} 个。`, {
        viaCount: pcb.vias.length,
        minRing: minViaRing,
        powerViaCount: powerVias.length,
        powerViasByNet: powerViaDetails.reduce((out, item) => {
          out[item.net] = item.count;
          return out;
        }, {}),
        powerViaDetails: powerViaDetails.slice(0, 20)
      })
    ],
    suggestion: thinVias.length
      ? '增大过孔外径或减小钻孔，保证最小焊环；同时复核电源/地路径的孔径与并联过孔载流能力。'
      : '过孔焊环满足 4 mil 检测阈值；电源输入/输出、GND 与开关回路仍需按铜厚、孔径、温升和载流能力决定并联过孔数量，散热焊盘可评估就近 GND/散热过孔阵列（见 pcb_heat_via），避免不必要的换层过孔。',
    metrics: { minRing: minViaRing, thinViaCount: thinVias.length, powerViaCount: powerVias.length, powerViaDetails: powerViaDetails.slice(0, 20) }
  }));

  const pours = pcb.pours || [];
  const isolatedPours = pours.filter((pour) => !common.text(pour.Net));
  rules.push(makeRule({
    id: 'pcb_remove_island',
    category: 'PCB 工艺与可靠性',
    group: '11类基础规范',
    name: '清除孤立铜岛',
    actionType: '自动检测',
    severity: 'info',
    status: copperPourState.status === 'unknown'
      ? 'unknown'
      : copperPourState.status === 'absent'
        ? 'not_applicable'
        : isolatedPours.length ? 'warning' : 'pass',
    evidence: [
      evidence('pcb.pours+poured+fills+regions', `${copperPourState.summary} 其中未命名/无网络覆铜定义 ${isolatedPours.length} 个。`, {
        pourCount: copperPourState.pourCount,
        pouredCount: copperPourState.pouredCount,
        fillCount: copperPourState.fillCount,
        regionCount: copperPourState.regionCount,
        isolatedCount: isolatedPours.length,
        copperPourStatus: copperPourState.status,
        copperPourConfidence: copperPourState.confidence,
        copperPour: copperPourState
      })
    ],
    suggestion: copperPourState.status === 'absent'
      ? '四通道实时确认当前工程没有覆铜/铜面对象，本规则不适用。'
      : copperPourState.status === 'unknown'
        ? '铺铜采集不完整，无法判定孤铜；请检查 CLI 采集通道/会话后重跑，不得直接宣称无覆铜。'
        : isolatedPours.length
          ? '复核孤铜是否仍能清除且不影响热平衡，再删除或改网。'
          : '未发现无网络覆铜。',
    metrics: {
      pourCount: copperPourState.pourCount,
      pouredCount: copperPourState.pouredCount,
      fillCount: copperPourState.fillCount,
      regionCount: copperPourState.regionCount,
      isolatedCount: isolatedPours.length,
      copperPourStatus: copperPourState.status,
      copperPourConfidence: copperPourState.confidence
    }
  }));

  const layerTraceCounts = {};
  const layerLineStats = new Map();
  for (const line of pcb.lines || []) {
    const layer = String(common.finite(line.Layer) ?? '未知');
    layerTraceCounts[layer] = (layerTraceCounts[layer] || 0) + 1;
    const segment = pcbLineSegment(line);
    const length = segment ? Math.hypot(segment.x2 - segment.x1, segment.y2 - segment.y1) : 0;
    let stat = layerLineStats.get(layer);
    if (!stat) {
      stat = { layer, count: 0, totalLengthMil: 0, gndLengthMil: 0, nonGndLengthMil: 0 };
      layerLineStats.set(layer, stat);
    }
    stat.count += 1;
    stat.totalLengthMil += length;
    if (isGroundNetName(line.Net)) stat.gndLengthMil += length;
    else stat.nonGndLengthMil += length;
  }
  const layerEntries = Object.entries(layerTraceCounts).map(([layer, count]) => ({ layer, count })).sort((a, b) => b.count - a.count);
  const dominantShare = layerEntries.length && pcb.lines.length
    ? layerEntries[0].count / pcb.lines.length
    : null;
  const layerStats = [...layerLineStats.values()].map((stat) => ({
    layer: stat.layer,
    count: stat.count,
    totalLengthMil: common.round(stat.totalLengthMil, 1),
    gndLengthMil: common.round(stat.gndLengthMil, 1),
    nonGndLengthMil: common.round(stat.nonGndLengthMil, 1)
  })).sort((a, b) => b.count - a.count);
  const bottomLineStat = layerLineStats.get('2') || null;
  const bottomNonGndShare = bottomLineStat && bottomLineStat.totalLengthMil > 0
    ? bottomLineStat.nonGndLengthMil / bottomLineStat.totalLengthMil
    : null;
  rules.push(makeRule({
    id: 'pcb_layer_balance',
    category: 'PCB 布线与信号完整性',
    group: '扩展优化',
    name: '布线与参考平面分布均衡',
    actionType: '需工程判断',
    severity: 'info',
    status: layerEntries.length < 2 ? 'manual' : dominantShare >= 0.8 ? 'warning' : 'pass',
    evidence: [
      evidence('pcb.lines', `各层走线数量 ${layerEntries.map((item) => `L${item.layer}=${item.count}`).join('，') || '无'}；主导层占比 ${dominantShare === null ? '未知' : `${common.round(dominantShare * 100, 1)}%`}；底层非 GND 走线 ${bottomLineStat ? `${common.round(bottomLineStat.nonGndLengthMil, 1)}mil（占底层长度 ${common.round(bottomNonGndShare * 100, 1)}%）` : '无数据'}。`, {
        layerTraceCounts,
        layerStats,
        dominantShare: dominantShare === null ? null : common.round(dominantShare, 4),
        bottomNonGndLengthMil: bottomLineStat ? common.round(bottomLineStat.nonGndLengthMil, 1) : null,
        bottomNonGndShare: bottomNonGndShare === null ? null : common.round(bottomNonGndShare, 4)
      })
    ],
    suggestion: dominantShare !== null && dominantShare >= 0.8
      ? '检查是否可把长距离信号或完整地回流安排到底层，减少顶层拥塞；两层板通常顶层放元件/主要电源与短信号线，底层尽量保持连续 GND 参考平面、减少非 GND 走线切割；改线前必须重建并复核 DRC。'
      : bottomNonGndShare !== null && bottomNonGndShare > 0.35
        ? `底层非 GND 走线占底层长度 ${common.round(bottomNonGndShare * 100, 1)}%，复核是否可缩短或移到顶层，避免切割底层 GND 参考回流；局部铺铜按电流/散热/回流需求设计，改线前必须复核 DRC。`
        : '走线层分布未见明显单层拥塞；两层板仍建议底层尽量保留完整 GND 参考平面、减少非 GND 走线切割，局部铺铜按电流/散热/回流需求设计。',
    metrics: {
      layerTraceCounts,
      layerStats,
      dominantShare,
      bottomNonGndLengthMil: bottomLineStat ? common.round(bottomLineStat.nonGndLengthMil, 1) : null,
      bottomNonGndShare
    }
  }));

  const gndVias = (pcb.vias || []).filter((via) => isGroundNetName(via.Net));
  const gndLines = (pcb.lines || []).filter((line) => isGroundNetName(line.Net));
  const gndLineCount = gndLines.length;
  const gndTraceLengthMil = common.round(gndLines.reduce((sum, line) => {
    const segment = pcbLineSegment(line);
    return sum + (segment ? Math.hypot(segment.x2 - segment.x1, segment.y2 - segment.y1) : 0);
  }, 0), 1);
  const copperNetObjects = [...(pcb.pours || []), ...(pcb.fills || []), ...(pcb.regions || [])]
    .filter((item) => item && isGroundNetName(item.Net));
  const gndCopperLayers = [...new Set(copperNetObjects
    .map((item) => common.finite(item.Layer))
    .filter((layer) => layer !== null))].sort((a, b) => a - b);
  const bottomNonGndLines = (pcb.lines || []).filter((line) => common.finite(line.Layer) === 2 && !isGroundNetName(line.Net));
  const bottomTraceLengthMil = bottomNonGndLines.reduce((sum, line) => {
    const segment = pcbLineSegment(line);
    return sum + (segment ? Math.hypot(segment.x2 - segment.x1, segment.y2 - segment.y1) : 0);
  }, 0);
  const groundReturnStatus = copperPourState.status === 'unknown'
    ? 'unknown'
    : copperPourState.status === 'absent'
      ? 'warning'
      : (!gndCopperLayers.length || gndVias.length === 0) ? 'warning' : 'manual';
  rules.push(makeRule({
    id: 'pcb_ground_return',
    category: 'PCB 工艺与可靠性',
    group: '扩展优化',
    name: '地回流路径与覆铜完整性',
    actionType: '需工程判断',
    severity: 'warning',
    status: groundReturnStatus,
    evidence: [
      evidence('pcb.pours+poured+fills+regions+vias+lines', `${copperPourState.summary} GND 铺铜层 ${gndCopperLayers.length ? gndCopperLayers.map((layer) => `L${layer}`).join('/') : '无'}；GND 过孔 ${gndVias.length} 个；GND 走线 ${gndLineCount} 段/${gndTraceLengthMil}mil；底层非 GND 走线 ${bottomNonGndLines.length} 段/${common.round(bottomTraceLengthMil, 1)}mil。`, {
        pourCount: copperPourState.pourCount,
        pouredCount: copperPourState.pouredCount,
        fillCount: copperPourState.fillCount,
        regionCount: copperPourState.regionCount,
        copperPourStatus: copperPourState.status,
        copperPourConfidence: copperPourState.confidence,
        copperPour: copperPourState,
        gndCopperLayers,
        gndViaCount: gndVias.length,
        gndLineCount,
        gndTraceLengthMil,
        bottomNonGndTraceCount: bottomNonGndLines.length,
        bottomNonGndLengthMil: common.round(bottomTraceLengthMil, 1)
      })
    ],
    suggestion: copperPourState.status === 'absent'
      ? '四通道确认当前没有覆铜，地回流依赖布线；请评估增加完整 GND 覆铜/缝合过孔，并确认功率地与信号地的连接位置，避免大电流回流经过敏感控制参考区；覆铜后必须重跑 DRC。'
      : copperPourState.status === 'unknown'
        ? '铺铜状态采集不完整，先补采确认是否已有覆铜，再评估地回流路径、孤岛与缝合过孔。'
        : !gndCopperLayers.length
          ? '当前存在铜面对象但未识别到 GND 网络铺铜；确认 GND 回流是否仅依赖细导线，评估补铺 GND 并与工程师确认功率地/信号地连接策略。'
          : gndVias.length === 0
            ? '存在 GND 铺铜但未发现接地过孔；两层板需评估缝合过孔与层间回流连接，覆铜后的 DRC 必须重新运行。'
            : '检查 GND 覆铜连通性、孤岛、断裂与狭窄回流颈及缝合过孔；两层板底层尽量保持连续 GND 参考平面、减少非 GND 走线切割；高电流开关回路地与敏感控制信号地的单点/分区连接策略需工程师确认，不盲目整板共地；覆铜后的 DRC 必须重新运行。',
    metrics: {
      pourCount: copperPourState.pourCount,
      pouredCount: copperPourState.pouredCount,
      copperPourStatus: copperPourState.status,
      copperPourConfidence: copperPourState.confidence,
      gndCopperLayers,
      gndViaCount: gndVias.length,
      gndLineCount,
      gndTraceLengthMil,
      bottomNonGndTraceCount: bottomNonGndLines.length,
      bottomNonGndLengthMil: common.round(bottomTraceLengthMil, 1)
    }
  }));

  // 2027-01-01：与 plan.buildThermalViaActions 共用 common.collectHeatViaCandidates 统一筛选口径。
  const heatCandidates = common.collectHeatViaCandidates(pcb).map((item) => ({
    designator: item.designator,
    padNumber: item.padNumber,
    padPrimitiveId: item.padPrimitiveId,
    padCenter: item.padCenter,
    shapeType: item.shapeType,
    padSize: item.padSize,
    nearbyGndVias: item.nearbyGndVias
  }));
  const insufficientHeat = heatCandidates.filter((item) => item.nearbyGndVias === 0);
  rules.push(makeRule({
    id: 'pcb_heat_via',
    category: 'PCB 工艺与可靠性',
    group: '扩展优化',
    name: '散热焊盘就近过孔',
    actionType: '需工程判断',
    severity: 'warning',
    status: heatCandidates.length === 0
      ? 'not_applicable'
      : insufficientHeat.length ? 'warning' : 'pass',
    evidence: [
      evidence('pcb.pads+vias', `仅从 U/Q/IC 的矩形大焊盘识别到 ${heatCandidates.length} 个散热焊盘候选，其中 ${insufficientHeat.length} 个在 180 mil 内没有 GND 过孔。`, {
        candidates: heatCandidates
      })
    ],
    suggestion: heatCandidates.length === 0
      ? '当前快照未识别到明显的大面积 GND 散热焊盘。'
      : insufficientHeat.length
      ? '评估在散热焊盘内增加 GND 过孔阵列：默认 `--pcb-thermal-via advise` 仅按本规则候选输出布局建议；经用户显式授权可传 `--pcb-thermal-via auto` 由受控动作 `pcb.add_thermal_vias` 生成（执行端逐个建孔+官方 DRC 增量门禁，失败回滚）；孔径/数量与塞孔或开窗焊接工艺仍需工程确认。'
        : '大面积 GND 焊盘附近已有 GND 过孔；仍需结合热仿真或实测温升确认数量。',
    metrics: { candidateCount: heatCandidates.length, insufficientCount: insufficientHeat.length }
  }));

  // 2027-01-01：物料价格/库存对比与最优搭配（只读建议；数据来自 run.js 预先采集的 bomQuote 或离线输入文件）。
  const quoteSummary = bomQuoteData && bomQuoteData.summary ? bomQuoteData.summary : null;
  const quoteItems = bomQuoteData && Array.isArray(bomQuoteData.items) ? bomQuoteData.items : [];
  const quoteSource = bomQuoteData ? common.text(bomQuoteData.source) || null : null;
  const quoteRawStatus = bomQuoteData ? common.text(bomQuoteData.status) : '';
  let bomCostStatus = 'unknown';
  if ((!bom || bom.ok !== true) && !quoteItems.length) {
    bomCostStatus = bom && bom.status === 'blocked' ? 'blocked' : 'unknown';
  } else if (bom && bom.ok === true && (!Array.isArray(bom.rows) || bom.rows.length === 0) && !quoteItems.length) {
    bomCostStatus = 'not_applicable';
  } else if (!bomQuoteData) {
    bomCostStatus = 'unknown';
  } else if (quoteRawStatus === 'disabled') {
    bomCostStatus = 'unknown';
  } else if (quoteRawStatus === 'not_applicable' || !quoteItems.length) {
    bomCostStatus = 'not_applicable';
  } else if (quoteSummary && (quoteSummary.quotedCount || 0) === 0) {
    bomCostStatus = 'unknown';
  } else if (quoteSummary && (
    (quoteSummary.unknownCount || 0) > 0
    || (quoteSummary.outOfStockCount || 0) > 0
    || (quoteSummary.shortageCount || 0) > 0
    || (quoteSummary.replaceCount || 0) > 0
    || (quoteSummary.manualCount || 0) > 0
  )) {
    bomCostStatus = 'warning';
  } else if (quoteSummary) {
    bomCostStatus = 'pass';
  }
  const quoteRowSummary = quoteItems.map((item) => ({
    rowNo: item.rowNo,
    designators: item.designators,
    quantity: item.quantity,
    value: item.value,
    footprint: item.footprint,
    supplierPart: item.supplierPart,
    quote: item.quote ? {
      ok: item.quote.ok === true,
      code: item.quote.code || null,
      stock: item.quote.stock,
      stockSufficient: item.quote.stockSufficient,
      unitPrice: item.quote.unitPrice,
      extendedCost: item.quote.extendedCost,
      minBuyNumber: item.quote.minBuyNumber,
      minOrderCost: item.quote.minOrderCost,
      currency: item.quote.currency || 'USD',
      source: item.quote.source || null,
      error: item.quote.error || null
    } : null,
    recommendation: item.recommendation ? {
      action: item.recommendation.action,
      code: item.recommendation.code,
      unitPrice: item.recommendation.unitPrice,
      extendedCost: item.recommendation.extendedCost,
      stock: item.recommendation.stock,
      savingsUsd: item.recommendation.savingsUsd,
      reasons: item.recommendation.reasons || []
    } : null,
    alternatives: (item.alternatives || []).slice(0, 3).map((alt) => ({
      code: alt.code,
      model: alt.model,
      brand: alt.brand,
      stock: alt.stock,
      unitPrice: alt.unitPrice,
      extendedCost: alt.extendedCost,
      libraryType: alt.libraryType,
      footprint: alt.footprint,
      spec: alt.spec
    }))
  }));
  const replaceRows = quoteRowSummary.filter((item) => item.recommendation && /^replace-/.test(item.recommendation.action));
  const shortageRows = quoteRowSummary.filter((item) => item.quote && item.quote.ok
    && (item.quote.stock === 0 || (item.quote.stock !== null && item.quote.stock < item.quantity)));
  const unknownRows = quoteRowSummary.filter((item) => !item.quote || !item.quote.ok);
  let bomCostSuggestion;
  if (bomCostStatus === 'not_applicable') {
    bomCostSuggestion = '当前工程未解析到 BOM 行，无法做物料价格/库存对比。';
  } else if (bomCostStatus === 'blocked') {
    bomCostSuggestion = 'BOM 读取被阻塞，先确认原理图/PCB BOM 可导出。';
  } else if (bomCostStatus === 'unknown') {
    bomCostSuggestion = '未取得有效报价/库存（查询关闭、网络不可用、BOM 缺 LCSC 料号或料号未被收录）：使用 --bom-quote online 联网查询，或用 --bom-quote-file <json> 提供离线报价/库存/替代料数据后重跑。';
  } else if (replaceRows.length || shortageRows.length || unknownRows.length) {
    const replaceText = replaceRows.map((item) => {
      const rec = item.recommendation;
      const saveNote = rec.savingsUsd > 0 ? `省 $${rec.savingsUsd}` : ((rec.reasons && rec.reasons[0]) || '库存替代');
      return `${item.supplierPart}→${rec.code}(${saveNote})`;
    }).join('、');
    const shortageText = shortageRows.map((item) => {
      const stockText = item.quote.stock === null ? '库存未知' : `库存${item.quote.stock}<需求${item.quantity}`;
      return `${item.supplierPart}(${stockText})`;
    }).join('、');
    const unknownText = unknownRows.map((item) => item.supplierPart || (item.designators || []).join('/')).join('、');
    bomCostSuggestion = `共 ${quoteRowSummary.length} 行物料：`
      + (replaceRows.length ? `建议替换 ${replaceText}；` : '')
      + (shortageRows.length ? `库存不足/缺货 ${shortageText}；` : '')
      + (unknownRows.length ? `未取得报价 ${unknownText}；` : '')
      + '请工程师核对等效替代的耐压/介质/精度/封装与装配工艺后更新 BOM；本 Skill 只读查询并给出建议，不自动改写 BOM/器件属性。';
  } else {
    bomCostSuggestion = '当前 BOM 全部行均有有效报价与足够库存，且未发现 ≥10% 降本的等效替代，维持现用料号即为当前最优搭配。';
  }
  rules.push(makeRule({
    id: 'sch_bom_cost_stock',
    category: '物料与生产优化',
    group: '扩展优化',
    name: '物料价格与库存对比及最优搭配',
    actionType: '自动检测',
    severity: 'warning',
    status: bomCostStatus,
    evidence: [
      evidence('schematic.bom+bomQuote(LCSC/JLCPCB)', quoteSummary
        ? `BOM 共 ${quoteSummary.rowCount} 行 / ${quoteSummary.totalQuantity} 个器件；已取得有效报价 ${quoteSummary.quotedCount} 行、未取得 ${quoteSummary.unknownCount} 行；缺货 ${quoteSummary.outOfStockCount} 行、库存不足 ${quoteSummary.shortageCount} 行；建议保持 ${quoteSummary.keepCount} 行、建议替换 ${quoteSummary.replaceCount} 行、需人工确认 ${quoteSummary.manualCount} 行。当前 BOM 估算成本 ${quoteSummary.currentTotalUsd === null ? `未取得（存在未报价行${quoteSummary.quotedCurrentSubtotalUsd === null || quoteSummary.quotedCurrentSubtotalUsd === undefined ? '' : `；已报价行小计 $${quoteSummary.quotedCurrentSubtotalUsd}→建议 $${quoteSummary.quotedRecommendedSubtotalUsd}`}）` : `$${quoteSummary.currentTotalUsd}`}，建议搭配成本 ${quoteSummary.recommendedTotalUsd === null ? '未取得' : `$${quoteSummary.recommendedTotalUsd}`}，潜在节省 $${quoteSummary.savingsUsd}（币种 ${bomQuoteData.currency || 'USD'}，数据源 ${quoteSource || '未取得'}）。`
        : '尚未取得 BOM 报价/库存数据（可能未执行报价采集或查询被关闭）；无法给出最优搭配，先确认 --bom-quote online 或提供 --bom-quote-file。', {
        source: quoteSource,
        generatedAt: bomQuoteData && bomQuoteData.generatedAt || null,
        inputFile: bomQuoteData && bomQuoteData.inputFile || null,
        currency: bomQuoteData && bomQuoteData.currency || 'USD',
        priceSourceNote: bomQuoteData && bomQuoteData.priceSourceNote || null,
        warnings: bomQuoteData && Array.isArray(bomQuoteData.warnings) ? bomQuoteData.warnings : [],
        summary: quoteSummary,
        recommendationCount: replaceRows.length,
        shortageCount: shortageRows.length,
        unknownCount: unknownRows.length,
        rows: quoteRowSummary.slice(0, 60),
        totalRowCount: quoteRowSummary.length
      })
    ],
    suggestion: bomCostSuggestion,
    metrics: Object.assign({
      source: quoteSource,
      currency: bomQuoteData && bomQuoteData.currency || 'USD',
      statusDetail: quoteRawStatus || null,
      warningCount: bomQuoteData && Array.isArray(bomQuoteData.warnings) ? bomQuoteData.warnings.length : 0,
      replaceCount: replaceRows.length,
      shortageCount: shortageRows.length,
      unknownCount: unknownRows.length
    }, quoteSummary || {})
  }));

  const boardBounds = pcb.boardBounds || null;
  const outlinePolylines = (pcb.polylines || []).filter((item) => common.finite(item.Layer) === 11);
  rules.push(makeRule({
    id: 'pcb_board_outline',
    category: 'PCB 工艺与可靠性',
    group: '扩展检查',
    name: '板框完整性与几何范围',
    actionType: '自动检测',
    severity: 'error',
    status: boardBounds && outlinePolylines.length ? 'pass' : 'warning',
    evidence: [
      evidence('pcb.polylines', `板框层图元 ${outlinePolylines.length} 个；解析范围 ${boardBounds ? `${boardBounds.minX}..${boardBounds.maxX} × ${boardBounds.minY}..${boardBounds.maxY}` : '未知'}。`, {
        outlinePrimitiveCount: outlinePolylines.length,
        boardBounds
      })
    ],
    suggestion: boardBounds
      ? '板框闭合范围已解析；制造前仍需在板厂预览中确认圆角、槽孔和外形公差。'
      : '未解析到有效板框范围，禁止执行依赖板内坐标的自动修改。',
    metrics: { boardBounds }
  }));

  const drcTotal = common.finite(drc.totalCount);
  rules.push(makeRule({
    id: 'pcb_drc',
    category: 'PCB 工艺与可靠性',
    group: '扩展检查',
    name: 'PCB DRC 实时检查',
    actionType: '自动检测',
    severity: 'error',
    status: drc.status === 'passed'
      ? 'pass'
      : drc.status === 'failed' ? 'error' : drc.status === 'blocked' ? 'blocked' : 'unknown',
    evidence: [
      evidence('pcb.drc', `DRC 状态 ${drc.status || 'unknown'}，总数 ${drcTotal === null ? '未知' : drcTotal}，规则组 ${(drc.groups || []).length} 个。`, {
        state: drc.state,
        drcState: drc.status || null,
        drcStatus: drc.status || null,
        officialDrcViolationCount: drcTotal,
        totalCount: drcTotal,
        groups: drc.groups || [],
        violations: (drc.violations || []).slice(0, 20)
      })
    ],
    suggestion: drc.status === 'passed'
      ? '实时 DRC 通过。'
      : '修复或重新采集 DRC 结果；接口不可用或返回不完整时不得判定通过。',
    metrics: { totalCount: drcTotal, officialDrcViolationCount: drcTotal }
  }));

  rules.push(makeRule({
    id: 'pcb_ratlines',
    category: 'PCB 布线与信号完整性',
    group: '扩展检查',
    name: '飞线与连接完成度',
    actionType: '自动检测',
    severity: 'error',
    status: ratlines.status === 'passed'
      ? 'pass'
      : ratlines.status === 'failed'
        ? 'error'
        : ratlines.status === 'blocked'
          ? 'blocked'
          : ratlines.completed !== true
            ? 'unknown'
            : ratlines.total === 0
              ? 'pass'
              : 'error',
    evidence: [
      evidence('pcb.ratlines', `飞线分页读取 completed=${ratlines.completed === true}，总数 ${ratlines.total ?? '未知'}，已读取 ${ratlines.itemCount || 0} 条。`, {
        completed: ratlines.completed === true,
        total: ratlines.total,
        itemCount: ratlines.itemCount,
        error: ratlines.error || null
      })
    ],
    suggestion: ratlines.completed && ratlines.total === 0
      ? '飞线完整读取且为 0。'
      : '补齐布线或完整分页读取飞线；分页未完成时不能判定连接完成。',
    metrics: { completed: ratlines.completed === true, total: ratlines.total, itemCount: ratlines.itemCount }
  }));

  const dfmAvailable = dfm.available === true;
  rules.push(makeRule({
    id: 'pcb_dfm',
    category: '制造与复核',
    group: '扩展检查',
    name: 'DFM 可制造性实时检查',
    actionType: '自动检测',
    severity: 'warning',
    status: dfm.status === 'passed'
      ? 'pass'
      : dfm.status === 'failed' ? 'error' : dfm.status === 'blocked' ? 'blocked' : 'unknown',
    evidence: [
      evidence('pcb.dfm', `DFM available=${dfmAvailable}，status=${dfm.status || 'unknown'}，reason=${dfm.reason || '无'}，buildType=${dfm.buildType || '未知'}。`, {
        available: dfmAvailable,
        reason: dfm.reason,
        buildType: dfm.buildType,
        checked: dfm.checked === true,
        error: dfm.error || null
      })
    ],
    suggestion: dfm.status === 'blocked'
      ? `DFM 能力当前被阻塞（${dfm.reason || '原因未知'}）；未调用 checkDfm，报告不得写成“通过”。`
      : dfm.status === 'passed'
        ? 'DFM 实时检查通过。'
        : '在可用的 DFM 环境中重新执行检查。',
    metrics: { available: dfmAvailable, reason: dfm.reason, buildType: dfm.buildType }
  }));

  const netComparison = compareNetlists(netlist, pcbNetlist);
  const pcbBomRefs = bomDesignatorSet(pcbBom);
  rules.push(makeRule({
    id: 'pcb_bom_consistency',
    category: '制造与复核',
    group: '扩展检查',
    name: '原理图、PCB、BOM 与网表一致性',
    actionType: '自动检测',
    severity: 'error',
    status: !netlist.ok || !pcbNetlist.ok || !pcbBom.ok || !bom.ok
      ? 'unknown'
      : netComparison.equal && pcbBomRefs.size === schBomRefs.size
        ? 'pass'
        : 'warning',
    evidence: [
      evidence('schematic+pcb.bom+netlist', `原理图网表与 PCB 网表结构相等=${netComparison.equal}；PCB BOM 位号 ${pcbBomRefs.size} 个，原理图 BOM 位号 ${schBomRefs.size} 个。`, {
        netComparison: {
          equal: netComparison.equal,
          missingInPcb: netComparison.missingInPcb,
          extraInPcb: netComparison.extraInPcb,
          differingNets: netComparison.differingNets.slice(0, 30)
        },
        schematicBomDesignatorCount: schBomRefs.size,
        pcbBomDesignatorCount: pcbBomRefs.size
      })
    ],
    suggestion: netComparison.equal && pcbBomRefs.size === schBomRefs.size
      ? '实时导出结果一致。'
      : '以原理图为准同步 PCB 与 BOM，并重新导出网表复核。',
    metrics: {
      netlistsEqual: netComparison.equal,
      missingInPcb: netComparison.missingInPcb.length,
      extraInPcb: netComparison.extraInPcb.length,
      differingNetCount: netComparison.differingNets.length
    }
  }));

  rules.push(makeRule({
    id: 'pcb_manufacture_data',
    category: '制造与复核',
    group: '扩展检查',
    name: '完整制造数据导出与复核',
    actionType: '需工程判断',
    severity: 'warning',
    status: 'manual',
    evidence: [
      evidence('pcb.manufacture', `当前实时快照成功解析 BOM=${pcbBom.ok === true}、网表=${pcbNetlist.ok === true}、DRC=${drc.status || 'unknown'}；未导出 Gerber、钻孔、坐标与钢网文件的完整清单。`, {
        bomOk: pcbBom.ok === true,
        netlistOk: pcbNetlist.ok === true,
        drcStatus: drc.status || 'unknown'
      })
    ],
    suggestion: '生产前导出 Gerber、钻孔、BOM、坐标/POS、装配图与钢网资料，并在板厂预览中人工复核；现有证据不足，不能判定制造包完整。',
    metrics: { bomOk: pcbBom.ok === true, netlistOk: pcbNetlist.ok === true }
  }));

  // 2027-01-01：PCB 层叠结构自动识别与按实际层数适配的多层专项检查（不新增改写动作）。
  // 只读取工程 pcb/*.epcb2 的 LAYER/LAYER_PHYS/RULE 证据；缺失项显式列出，不臆测层数/参数。
  const structure = pcb && pcb.structure && typeof pcb.structure === 'object' ? pcb.structure : null;
  let structureRule;
  if (!structure || structure.parsed !== true) {
    const structureError = structure && structure.error ? String(structure.error) : '快照未包含 pcb.structure 层叠静态数据';
    const structureMissing = structure && Array.isArray(structure.missingParams) && structure.missingParams.length
      ? structure.missingParams.slice()
      : ['PCB 层叠/层数/层类型/铜厚/介质/规则数据'];
    structureRule = makeRule({
      id: 'pcb_structure_stackup',
      category: 'PCB 工艺与可靠性',
      group: '扩展检查',
      name: 'PCB 层叠结构与多层专项适配',
      actionType: '需工程判断',
      severity: 'warning',
      status: 'manual',
      evidence: [
        evidence('pcb.structure', `未取得可解析的工程层叠结构数据（${structureError}）；无法确认实际层数，不套用两层或多层规则。缺失项：${structureMissing.join('；')}。`, {
          parsed: false,
          error: structureError,
          missingParams: structureMissing
        })
      ],
      suggestion: '确认工程存在 pcb/*.epcb2 且 DOCHEAD docType=PCB 段包含 LAYER/LAYER_PHYS/RULE 记录后重新采集快照；层数/层叠确认前仅执行通用检查，SI/PI/EMI/热与阻抗/差分保持人工复核，不得把未仿真项标为通过。',
      metrics: {
        available: false,
        parsed: false,
        layerCount: null,
        missingParams: structureMissing,
        designInputsUnmodeled: []
      }
    });
  } else {
    const structureWarnings = [];
    const structureManualNotes = [];
    const structureMissing = Array.isArray(structure.missingParams) ? structure.missingParams.slice() : [];
    const copperLayers = Array.isArray(structure.copperLayers) ? structure.copperLayers : [];
    const layerCount = common.finite(structure.actualCopperLayerCount);
    const stackup = structure.stackup || {};
    const stackupEntries = Array.isArray(stackup.entries) ? stackup.entries : [];
    const innerCopperLayers = Array.isArray(structure.innerCopperLayers) ? structure.innerCopperLayers : [];
    const innerIds = new Set(innerCopperLayers.map((layer) => Number(layer.id)));
    const viaList = Array.isArray(pcb.vias) ? pcb.vias : [];
    const viaTypeCounts = {};
    for (const via of viaList) {
      const rawType = common.finite(via && via.ViaType);
      const key = String(rawType === null ? 0 : rawType);
      viaTypeCounts[key] = (viaTypeCounts[key] || 0) + 1;
    }
    const nonThroughViaCount = Object.entries(viaTypeCounts)
      .filter(([key]) => Number(key) !== 0)
      .reduce((sum, [, count]) => sum + count, 0);
    const blindRuleInfo = structure.viaDesignRules || {};
    const blindViaDefsCount = common.finite(blindRuleInfo.blindViaDefsCount) || 0;
    if (layerCount === null || layerCount < 2) {
      structureMissing.push('有效铜层数（无法识别至少 TOP/BOTTOM 两层）');
    }
    const viaWarnings = [];
    if (layerCount !== null && layerCount <= 2 && nonThroughViaCount > 0) {
      viaWarnings.push(`两层板出现 ${nonThroughViaCount} 个非通孔过孔（ViaType≠0），需确认盲/埋孔工艺与板厂能力`);
    }
    if (layerCount !== null && layerCount >= 4 && nonThroughViaCount > 0) {
      if (blindViaDefsCount === 0) {
        viaWarnings.push(`使用 ${nonThroughViaCount} 个非通孔过孔但 blindVia 规则未定义任何盲/埋孔（制造可行性与压合工艺需确认）`);
      } else {
        structureManualNotes.push(`使用 ${nonThroughViaCount} 个非通孔过孔，blindVia 规则已定义 ${blindViaDefsCount} 项；残桩/压合/对准与跨层回流仍需工艺确认`);
      }
    }
    if (stackup.symmetric === false) {
      structureWarnings.push('层叠铜厚/介质厚度上下不对称（对称性偏差超过 5%），存在翘曲/层压应力风险');
    } else if (stackup.symmetric === null && layerCount !== null && layerCount >= 2) {
      structureManualNotes.push('层叠对称性所需铜厚/介质厚度数据不完整，无法判定对称性');
    }
    // 4 层及以上：从实时铜面图元检查内层参考/电源平面分配与相邻参考。
    const innerPlaneLayers = new Map();
    if (innerIds.size) {
      for (const source of [...(pcb.pours || []), ...(pcb.poured || []), ...(pcb.fills || []), ...(pcb.regions || [])]) {
        const layer = common.finite(source && source.Layer);
        const net = common.text(source && source.Net);
        if (layer === null || !innerIds.has(layer)) continue;
        if (!isGroundNetName(net) && !isPowerNetName(net)) continue;
        if (!innerPlaneLayers.has(layer)) innerPlaneLayers.set(layer, new Set());
        innerPlaneLayers.get(layer).add(net);
      }
    }
    const innerLayersWithLines = new Set((pcb.lines || [])
      .map((line) => common.finite(line && line.Layer))
      .filter((layer) => layer !== null && innerIds.has(layer)));
    const innerPlaneSummary = innerCopperLayers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      hasSignalLines: innerLayersWithLines.has(Number(layer.id)),
      planeNets: innerPlaneLayers.has(Number(layer.id))
        ? [...innerPlaneLayers.get(Number(layer.id))].sort()
        : []
    }));
    if (layerCount !== null && layerCount >= 4) {
      if (innerCopperLayers.length === 0) {
        structureMissing.push('内层铜层定义（实际层数≥4 但未发现启用的内层 SIGNAL/PLANE 层）');
      }
      if (innerPlaneLayers.size === 0) {
        structureManualNotes.push('内层未发现 GND/PWR 铜面对象（铺铜/填充/区域），无法从实时图元确认内层参考平面与电源平面分配');
        structureMissing.push('内层 GND/电源平面的网络分配证据');
      }
      const innerSignalNoPlane = innerPlaneSummary
        .filter((item) => item.hasSignalLines && item.planeNets.length === 0)
        .map((item) => `${item.name}(L${item.id})`);
      if (innerSignalNoPlane.length) {
        structureWarnings.push(`内层信号层 ${innerSignalNoPlane.join('、')} 未见 GND/PWR 参考平面证据，跨层/回流路径需确认`);
      }
    }
    if (!structure.rules || !(common.finite(structure.rules.count) > 0)) {
      structureMissing.push('工程 DRC/设计规则记录（RULE）');
    }

    const diffRule = rules.find((rule) => rule.id === 'pcb_diff_route') || null;
    const impedanceRule = rules.find((rule) => rule.id === 'pcb_impedance_control') || null;
    const groundRule = rules.find((rule) => rule.id === 'pcb_ground_return') || null;
    const dfmRule = rules.find((rule) => rule.id === 'pcb_dfm') || null;
    const manufactureRule = rules.find((rule) => rule.id === 'pcb_manufacture_data') || null;
    const highSpeedNets = [...new Set((pcb.nets || [])
      .map((net) => (typeof net === 'string' ? net : common.text(net && (net.Name || net.Net || net.name))))
      .filter((name) => name && /(CLK|CLOCK|USB|HDMI|LVDS|ETH|MIPI|DIFF|D\+$|D-$|TX|RX|SDA|SCL|SPI|SCK|MISO|MOSI)/i.test(name)))];
    const siNeeded = highSpeedNets.length > 0
      || Boolean(diffRule && diffRule.status !== 'not_applicable')
      || Boolean(impedanceRule && impedanceRule.status !== 'not_applicable');
    const stackupComplete = structureMissing.length === 0;
    const domains = {
      si: {
        status: siNeeded ? 'manual' : 'not_applicable',
        detail: siNeeded
          ? `识别到潜在高速/时钟/差分对象（${highSpeedNets.join('/') || '规则要求'}）；未执行 SI 仿真/阻抗计算，必须人工或仿真复核，DRC 通过不代表 SI 通过。`
          : `实际 ${layerCount === null ? '未知' : layerCount} 层且未识别到高速/时钟/差分网络或阻抗控制要求；未执行 SI 仿真，N/A 不代表已做 SI 验证。`
      },
      pi: {
        status: 'manual',
        detail: '未执行载流/压降/IR drop/温升仿真；现有 pcb_trace_width / pcb_via_reliability / pcb_ground_return 仅为规则检查，电源/地平面分配与载流仍需工程判断。'
      },
      emi: {
        status: 'manual',
        detail: '未执行 EMI/EMC 仿真、近场或辐射评估；跨分割走线、开关电源高频回路面积、接口防护与地平面分割需人工复核。'
      },
      thermal: {
        status: 'manual',
        detail: '未执行热仿真；铜厚/载流/散热过孔/温升与局部发热需工程判断。'
      },
      via: {
        status: viaWarnings.length ? 'warning' : 'pass',
        detail: viaWarnings.length
          ? viaWarnings.join('；')
          : `共 ${viaList.length} 个过孔，ViaType 统计 ${Object.entries(viaTypeCounts).map(([key, count]) => `${key}=${count}`).join('、') || '无'}；${layerCount !== null && layerCount <= 2 ? '两层板仅使用通孔（ViaType=0）符合工艺习惯' : '孔型/残桩/跨层回流需结合叠层与仿真复核'}。`
      },
      manufacture: {
        status: dfmRule ? dfmRule.status : 'manual',
        detail: `实时 DFM=${dfmRule ? dfmRule.status : '未取得'}；完整制造数据=${manufactureRule ? manufactureRule.status : '未取得'}；规则模板=${structure.rules && structure.rules.template ? structure.rules.template : '未取得'}。`
      }
    };
    const overallStatus = structureWarnings.length
      ? 'warning'
      : (!stackupComplete || structureManualNotes.length ? 'manual' : 'pass');
    const layerLabel = layerCount === null ? '未取得' : `${layerCount} 层`;
    const copperNames = copperLayers.map((layer) => `${layer.name}(L${layer.id})`).join('、') || '未取得';
    const totalThickness = common.finite(stackup.totalThicknessMil);
    const ruleTemplate = structure.rules && structure.rules.template || '未取得';
    const metrics = {
      available: true,
      parsed: true,
      layerCount,
      copperLayers,
      layerNames: copperLayers.map((layer) => `${layer.name}(L${layer.id})`),
      stackup,
      stackupComplete,
      viaSummary: {
        total: viaList.length,
        viaTypeCounts,
        nonThroughViaCount,
        blindViaRulePresent: blindRuleInfo.blindViaRulePresent === true,
        blindViaDefsCount
      },
      innerPlaneSummary,
      rulesTemplate: ruleTemplate,
      rulesCount: structure.rules && common.finite(structure.rules.count) || 0,
      ruleStates: (structure.rules && Array.isArray(structure.rules.list) ? structure.rules.list : [])
        .reduce((acc, rule) => { const key = `${rule.category}/${rule.name}=${rule.state}`; acc.push(key); return acc; }, []),
      board: {
        bounds: pcb.boardBounds || null,
        outlineCount: Array.isArray(pcb.polylines) ? pcb.polylines.length : 0,
        viaCount: viaList.length,
        netCount: Array.isArray(pcb.nets) ? pcb.nets.length : 0,
        componentCount: Array.isArray(pcb.components) ? pcb.components.length : 0,
        padCount: Array.isArray(pcb.pads) ? pcb.pads.length : 0
      },
      gndCopperLayers: groundRule && groundRule.metrics ? groundRule.metrics.gndCopperLayers || [] : [],
      highSpeedNets,
      domains,
      warnings: structureWarnings.concat(viaWarnings),
      manualNotes: structureManualNotes,
      missingParams: structureMissing,
      designInputsUnmodeled: Array.isArray(structure.designInputsUnmodeled) ? structure.designInputsUnmodeled : [],
      source: structure.source || null
    };
    const evidenceRows = [
      evidence('pcb.structure', `自动识别实际铜层 ${layerLabel}：${copperNames}；层叠条目 ${stackupEntries.length} 项（铜厚 ${(stackup.copperThicknessMil || []).join('/') || '未取得'}mil，介质 ${(stackup.dielectricThicknessMil || []).join('/') || '未取得'}mil，总厚约 ${totalThickness === null ? '未取得' : totalThickness}mil）；对称性=${stackup.symmetric === null ? '未取得' : stackup.symmetric}；规则模板=${ruleTemplate}（${metrics.rulesCount} 条规则）；过孔 ${viaList.length} 个（ViaType ${Object.entries(viaTypeCounts).map(([key, count]) => `${key}=${count}`).join('、') || '无'}）。`, {
        layerCount,
        copperLayers,
        stackup,
        rulesTemplate: ruleTemplate,
        rulesCount: metrics.rulesCount,
        viaSummary: metrics.viaSummary,
        board: metrics.board,
        source: metrics.source
      }),
      evidence('pcb.structure+audit', `专项状态：SI=${domains.si.status}、PI=${domains.pi.status}、EMI/EMC=${domains.emi.status}、热=${domains.thermal.status}、过孔=${domains.via.status}、制造/DFM=${domains.manufacture.status}；结构/规则缺失项 ${structureMissing.length} 项；警告 ${metrics.warnings.length} 条；人工复核 ${structureManualNotes.length} 条；未建模输入 ${metrics.designInputsUnmodeled.length} 项。`, {
        domains,
        warnings: metrics.warnings,
        manualNotes: structureManualNotes,
        missingParams: structureMissing,
        designInputsUnmodeled: metrics.designInputsUnmodeled,
        innerPlaneSummary
      })
    ];
    structureRule = makeRule({
      id: 'pcb_structure_stackup',
      category: 'PCB 工艺与可靠性',
      group: '扩展检查',
      name: 'PCB 层叠结构与多层专项适配',
      actionType: '需工程判断',
      severity: 'warning',
      status: overallStatus,
      evidence: evidenceRows,
      suggestion: layerCount !== null && layerCount <= 2
        ? `按实际 ${layerCount} 层板规则检查：保持底层/顶层 GND 回流连续、减少非 GND 走线切割参考区；两层板无内层参考平面，不套用多层盲埋孔/内电层规则；若升级为多层需重新评估层叠、阻抗与差分。SI/PI/EMI/热未仿真，须保留人工复核。${structureMissing.length ? ` 缺失项：${structureMissing.join('；')}。` : ''}`
        : `按实际 ${layerLabel} 板规则检查：确认每个信号层相邻连续参考平面、电源/地平面分配与层叠对称性；核对阻抗/差分规则、盲埋孔工艺与残桩；SI/PI/EMI/热未仿真，须保留人工复核。${structureMissing.length ? ` 缺失项：${structureMissing.join('；')}。` : ''}`,
      metrics
    });
  }
  rules.push(structureRule);

  const counts = {};
  for (const rule of rules) counts[rule.status] = (counts[rule.status] || 0) + 1;
  const actionCounts = {};
  for (const rule of rules) actionCounts[rule.actionType] = (actionCounts[rule.actionType] || 0) + 1;
  return {
    schema: AUDIT_SCHEMA,
    generatedAt: jlc.localIso(),
    snapshotMeta: {
      label: snapshot.meta && snapshot.meta.label || null,
      capturedAt: snapshot.meta && snapshot.meta.capturedAt || null,
      projectName: snapshot.meta && snapshot.meta.project && snapshot.meta.project.name || null
    },
    summary: {
      total: rules.length,
      statusCounts: counts,
      actionTypeCounts: actionCounts,
      hasFailure: rules.some((rule) => rule.status === 'error'),
      hasBlockedEvidence: rules.some((rule) => rule.status === 'blocked' || rule.status === 'unknown')
    },
    rules
  };
}

function main() {
  const parsed = jlc.parseArgs(process.argv.slice(2));
  const input = parsed.args[0];
  if (!input) {
    process.stderr.write('用法: node scripts/audit.js <snapshot.json> [--out <audit.json>]\n');
    process.exitCode = 2;
    return;
  }
  try {
    const snapshot = jlc.readJson(path.resolve(input));
    const result = auditSnapshot(snapshot);
    const out = parsed.flags.out
      ? jlc.writeJson(parsed.flags.out, result)
      : path.join(jlc.runDir(snapshot.meta && snapshot.meta.project && snapshot.meta.project.name || 'project', 'audit'), 'audit.json');
    if (!parsed.flags.out) jlc.writeJson(out, result);
    process.stdout.write(`${JSON.stringify({ ok: true, out, summary: result.summary }, null, 2)}\n`);
  } catch (error) {
    jlc.exitWithError('审计实时快照失败', error);
  }
}

if (require.main === module) main();

module.exports = {
  AUDIT_SCHEMA,
  VALID_STATUSES,
  ACTION_TYPES,
  auditSnapshot,
  compareNetlists,
  normalizeBomRows,
  analyzeBends
};
