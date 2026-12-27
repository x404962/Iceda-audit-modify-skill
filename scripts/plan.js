#!/usr/bin/env node
'use strict';

const path = require('path');
const jlc = require('./jlc');
const common = require('./common');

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
  'pcb.modify_attribute'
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
const SCHEMATIC_RECTANGLE_HARD_CLEARANCE = 2;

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
    push({
      kind: '过孔',
      id: common.text(via && via.PrimitiveId) || null,
      label: common.text(via && via.Net) || null,
      componentId: null,
      sourceType: 'via',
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

function candidateOffsets(bounds, step) {
  const increment = Math.max(4, finiteNumber(step) || 20);
  const halfWidth = bounds ? Math.max(0, (bounds.maxX - bounds.minX) / 2) : 2000;
  const halfHeight = bounds ? Math.max(0, (bounds.maxY - bounds.minY) / 2) : 2000;
  const limitX = Math.ceil(halfWidth / increment);
  const limitY = Math.ceil(halfHeight / increment);
  const offsets = [];
  for (let ix = -limitX; ix <= limitX; ix += 1) {
    for (let iy = -limitY; iy <= limitY; iy += 1) {
      if (ix === 0 && iy === 0) continue;
      const dx = ix * increment;
      const dy = iy * increment;
      offsets.push({ dx, dy, distanceSquared: dx * dx + dy * dy });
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

function buildDesignatorActions(context) {
  const { pcb, bounds, ruleIds } = context;
  const baseObstacles = pcbObstacles(pcb);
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
    movable.push({ item, id, collision });
  }
  movable.sort((left, right) => (
    right.collision.collisionCount - left.collision.collisionCount
    || common.refKey(common.text(left.item.Value)).localeCompare(
      common.refKey(common.text(right.item.Value)),
      'en',
      { numeric: true }
    )
  ));
  const colliding = movable.filter((entry) => entry.collision.collisionCount > 0);
  const actions = [];
  const skipped = [];
  if (!bounds) {
    if (colliding.length) {
      skipped.push({
        target: 'pcb.modify_attribute',
        reason: '基线 PCB 缺少有效板框，禁止自动移动位号。',
        evidence: {
          collidingCount: colliding.length,
          primitiveIds: colliding.slice(0, 40).map((entry) => entry.id)
        }
      });
    }
    return { actions, skipped, obstacles: baseObstacles };
  }
  const offsets = candidateOffsets(bounds, 20);
  const virtualObstacles = baseObstacles.map((obstacle) => Object.assign({}, obstacle));
  let movedCount = 0;
  for (let index = 0; index < colliding.length; index += 1) {
    const entry = colliding[index];
    if (movedCount >= MAX_AUTOMATIC_DESIGNATOR_MOVES) {
      skipped.push({
        target: 'pcb.modify_attribute',
        reason: `达到每次计划自动移动位号上限 ${MAX_AUTOMATIC_DESIGNATOR_MOVES}，其余碰撞位号保留供人工复核。`,
        evidence: {
          remainingCount: colliding.length - index,
          remainingDesignators: colliding.slice(index).map((row) => ({
            primitiveId: row.id,
            designator: row.item.Value || null,
            collisionCount: row.collision.collisionCount
          }))
        }
      });
      break;
    }
    const otherObstacles = virtualObstacles.filter((obstacle) => (
      common.text(obstacle.id) !== entry.id
    ));
    const position = findSafeDesignatorPosition(
      entry.item,
      otherObstacles,
      bounds,
      PCB_DESIGNATOR_SAFETY,
      offsets
    );
    if (!position) {
      skipped.push({
        target: 'pcb.modify_attribute',
        reason: '板框内未找到满足安全间距的位号候选位置，未自动移动。',
        evidence: {
          primitiveId: entry.id,
          designator: entry.item.Value || null,
          layer: entry.item.Layer,
          rotation: entry.item.Rotation,
          bbox: entry.collision.frame,
          collisionCount: entry.collision.collisionCount,
          collisions: entry.collision.collisions.slice(0, 12),
          safetyMargin: PCB_DESIGNATOR_SAFETY
        }
      });
      continue;
    }
    const movedItem = Object.assign({}, entry.item, {
      X: position.x,
      Y: position.y,
      BBox: position.frame,
      BBoxSource: 'virtual-translate'
    });
    for (let obstacleIndex = 0; obstacleIndex < virtualObstacles.length; obstacleIndex += 1) {
      if (common.text(virtualObstacles[obstacleIndex].id) !== entry.id) continue;
      virtualObstacles[obstacleIndex] = Object.assign({}, virtualObstacles[obstacleIndex], {
        box: position.frame
      });
    }
    movedCount += 1;
    actions.push({
      type: 'pcb.modify_attribute',
      target: {
        primitiveId: entry.id,
        designator: common.text(entry.item.Value) || null,
        layer: entry.item.Layer,
        autoDesignator: true
      },
      params: {
        primitiveId: entry.id,
        x: position.x,
        y: position.y
      },
      placement: {
        originalFrame: entry.collision.frame,
        actualFrame: position.frame,
        originalX: entry.item.X,
        originalY: entry.item.Y,
        preservedRotation: entry.item.Rotation,
        offsetX: position.dx,
        offsetY: position.dy,
        distance: position.distance,
        safetyMargin: PCB_DESIGNATOR_SAFETY,
        collisionCount: entry.collision.collisionCount,
        collisions: entry.collision.collisions.slice(0, 12),
        strategy: '按距离由近到远搜索板框内候选平移位置，避开焊盘、过孔、走线、可见文本、3/4 层可枚举丝印几何、顶层封装内建丝印与此前已移动位号。'
      },
      reason: `基线实时检测到 ${entry.item.Value || entry.id} 存在 ${entry.collision.collisionCount} 处丝印碰撞或越界；保持旋转不变，平移至至少 ${PCB_DESIGNATOR_SAFETY} 单位安全间距的位置。`,
      sourceRuleIds: ruleIds.filter((id) => id === 'pcb_silk_no_overlap'),
      expectedChange: `将位号 ${entry.item.Value || entry.id} 从 (${entry.item.X}, ${entry.item.Y}) 平移至 (${position.x}, ${position.y})。`
    });
  }
  return { actions, skipped, obstacles: virtualObstacles };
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

function buildSchematicRectangles(context) {
  const { snapshot, ruleIds } = context;
  const pages = snapshot.schematic && snapshot.schematic.pages || [];
  const actions = [];
  const skipped = [];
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
    const existingRectangles = (page.rectangles || [])
      .map((item) => ({
        item,
        box: rectangleFrame(item)
      }))
      .filter((entry) => entry.box);
    // 仅完整且闭合的有效多边形计入标题覆盖判定。
    const validPolygons = (page.polygons || [])
      .filter((item) => common.validClosedPolygon(item))
      .map((item) => common.polygonRecord(item))
      .filter((record) => record && record.BBox);
    const virtualRectangles = [];
    const formalTitles = (page.texts || [])
      .map((item) => ({
        item,
        content: common.text(item && item.Content),
        primitiveId: common.text(item && item.PrimitiveId),
        box: schematicObservedTextFrame(item, 'Content', 14, 0)
      }))
      .filter((entry) => entry.content.startsWith('◆') && entry.box);
    for (const title of formalTitles) {
      const text = title.item;
      const content = common.text(text && text.Content);
      const titleBox = title.box;
      const covered = existingRectangles.some((entry) => (
        common.rectInside(titleBox, entry.box)
      )) || virtualRectangles.some((box) => common.rectInside(titleBox, box))
        || validPolygons.some((polygon) => common.rectInsidePolygon(titleBox, polygon));
      if (covered) continue;
      const titleId = title.primitiveId;
      const obstacles = schematicObstacles(page, {
        excludeIds: titleId ? [titleId] : []
      }).concat(
        virtualRectangles.map((box, index) => ({
          kind: '矩形',
          id: `virtual-rectangle-${index + 1}`,
          label: '计划新增矩形',
          box
        }))
      );
      const protectedBoxes = formalTitles
        .filter((entry) => entry.primitiveId !== titleId)
        .map((entry) => entry.box);
      const candidates = rectangleCandidatesForTitle(titleBox, page.geometry, obstacles, {
        protectedBoxes,
        hardClearance: SCHEMATIC_RECTANGLE_HARD_CLEARANCE
      });
      const selected = candidates[0] || null;
      if (!selected) {
        skipped.push({
          target: 'sch.add_rectangle',
          reason: '标题周围未找到位于页面内且不与器件、引脚、既有矩形、有效闭合多边形及其他模块标题相交的安全矩形位置。',
          evidence: {
            schematicName: page.schematicName,
            pageName: page.name,
            titlePrimitiveId: titleId || null,
            title: content,
            titleBox,
            obstacleCount: obstacles.length,
            hardObstacleCount: obstacles.filter(isSchematicHardObstacle).length
          }
        });
        continue;
      }
      virtualRectangles.push(selected.box);
      actions.push({
        type: 'sch.add_rectangle',
        target: {
          schematicName: page.schematicName,
          pageName: page.name,
          titlePrimitiveId: titleId || null
        },
        params: {
          projectId: snapshot.meta.project.projectId,
          schematicName: page.schematicName,
          pageName: page.name,
          x: common.round(selected.box.minX, 2),
          y: common.round(selected.box.minY, 2),
          width: common.round(selected.box.maxX - selected.box.minX, 2),
          height: common.round(selected.box.maxY - selected.box.minY, 2),
          rotation: 0
        },
        placement: {
          titlePrimitiveId: titleId || null,
          title: content,
          titleBox,
          actualFrame: selected.box,
          hardClearance: selected.hardClearance,
          obstacleCount: obstacles.length,
          softBorderConflictCount: selected.softBorderConflicts.length,
          softBorderConflicts: selected.softBorderConflicts.slice(0, 12),
          strategy: '优先选择页面内可容纳模块区且面积适中的矩形；边框硬避让器件、引脚、既有矩形、有效闭合多边形及其他模块标题，并尽量最小化与导线、文本和可见属性的边界交叉。'
        },
        reason: `正式模块标题“${content}”尚未被同页真实矩形或有效闭合多边形完整包围；创建可完整覆盖该标题的安全分区矩形。`,
        sourceRuleIds: ruleIds.filter((id) => id === 'sch_modular_zone'),
        expectedChange: `在原理图 ${page.schematicName}/${page.name} 创建覆盖模块标题 ${titleId || content} 的矩形分区框。`
      });
    }
  }
  return { actions, skipped };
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
        projectId: snapshot.meta.project.projectId,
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
      const obstacles = (extraObstacles || pcbObstacles(pcb, {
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
  const obstacles = extraObstacles || pcbObstacles(pcb);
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
        strategy: '按板框内坐标扫描，避让边界、焊盘、走线、过孔、可见文本、3/4 层可枚举丝印几何与此前已移动位号'
      },
      reason: `基线实时审计为 ${counts.error || 0} 错误、${counts.warning || 0} 警告、${counts.blocked || 0} 阻塞；新增板级版本丝印以保留本次复核证据。`,
      sourceRuleIds: ruleIds.filter((id) => id === 'sch_version_log' || id === 'pcb_silk_no_overlap'),
      expectedChange: `在顶层丝印层写入板级版本标识 ${content}。`
    }
  };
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
  ));
  const actions = [];
  const skipped = [];

  const rectangleResult = buildSchematicRectangles({
    snapshot,
    audit,
    ruleIds
  });
  actions.push(...rectangleResult.actions);
  skipped.push(...rectangleResult.skipped);
  const rectangleObstacles = rectangleResult.actions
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
    ruleIds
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
      projectId: snapshot.meta && snapshot.meta.project && snapshot.meta.project.projectId || null,
      version: versionInfo,
      trigger: o.trigger || '默认自动巡检整改',
      baselineSummary: audit.summary || null,
      policy: '自动创建已识别模块标题的安全分区矩形，按实时几何移动碰撞位号（最多 32 个），并写入版本记录与板级丝印；拓扑、地分割、防反接、高速重布和散热过孔等高风险项目保持需工程判断。'
    },
    actions,
    skipped,
    manualItems,
    summary: {
      actionCount: actions.length,
      skippedCount: skipped.length,
      manualItemCount: manualItems.length,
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
    snapshot.meta && snapshot.meta.project && snapshot.meta.project.projectId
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
  const virtualRectangles = new Map();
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
  for (let index = 0; index < plan.actions.length; index += 1) {
    const action = plan.actions[index] || {};
    const prefix = `动作[${index}]`;
    if (!common.text(action.id)) errors.push(`${prefix} 缺少 id`);
    if (seenIds.has(action.id)) errors.push(`${prefix} id 重复: ${action.id}`);
    seenIds.add(action.id);
    if (!ALLOWED_ACTIONS.has(action.type)) {
      errors.push(`${prefix} 类型不在白名单: ${action.type || '空'}`);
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
              id: common.text(item && item.PrimitiveId),
              content: common.text(item && item.Content),
              box: schematicObservedTextFrame(item, 'Content', 14, 0)
            }))
            .filter((entry) => entry.content.startsWith('◆') && entry.box);
          const targetTitle = targetTitleId
            ? formalTitles.find((entry) => entry.id === targetTitleId) || null
            : null;
          const obstacles = schematicObstacles(page, {
            excludeIds: targetTitleId ? [targetTitleId] : []
          }).concat(
            (virtualRectangles.get(pageKey(page)) || []).map((entry) => ({
              kind: '矩形',
              id: entry.id,
              label: '计划新增矩形',
              box: entry.box
            }))
          );
          const hardObstacles = obstacles.filter(isSchematicHardObstacle);
          const hardCollision = hardObstacles.find((obstacle) => (
            titleObstacleConflict(
              obstacle,
              frame,
              SCHEMATIC_RECTANGLE_HARD_CLEARANCE
            )
          ));
          const protectedTitleCollision = formalTitles.find((entry) => (
            entry.id !== targetTitleId && common.rectIntersects(frame, entry.box)
          ));
          if (!targetTitleId) {
            errors.push(`${prefix} 缺少目标模块标题 titlePrimitiveId，新增矩形必须覆盖目标标题`);
          } else if (!targetTitle) {
            errors.push(`${prefix} 指定的模块标题在目标页面中不存在`);
          } else if (!common.rectInside(targetTitle.box, frame)) {
            errors.push(`${prefix} 矩形未完整覆盖指定模块标题`);
          } else if (hardCollision) {
            errors.push(
              `${prefix} 矩形边界或区域与${hardCollision.kind} `
              + `${hardCollision.id || ''} 冲突`
            );
          } else if (protectedTitleCollision) {
            errors.push(
              `${prefix} 矩形与另一模块标题 `
              + `${protectedTitleCollision.id || protectedTitleCollision.content} 相交`
            );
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
                const obstacles = pcbObstacles(virtualPcbSnapshot(), {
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
              const obstacles = pcbObstacles(virtualPcbSnapshot(), {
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
          const obstacles = pcbObstacles(virtualPcbSnapshot());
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
            const obstacles = pcbObstacles(virtualPcbSnapshot(), {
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
      : path.join(jlc.runDir(plan.meta.projectName || 'project'), 'plan.json');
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
  buildSchematicRectangles,
  buildPlan,
  validatePlan
};
