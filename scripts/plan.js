#!/usr/bin/env node
'use strict';

const path = require('path');
const jlc = require('./jlc');
const common = require('./common');

const PLAN_SCHEMA = 'jlc-eda-live/plan/1';
const ALLOWED_ACTIONS = new Set([
  'sch.add_text',
  'sch.update_component_attribute',
  'pcb.create_string',
  'pcb.modify_string',
  'pcb.modify_component',
  'pcb.modify_line',
  'pcb.create_via',
  'pcb.create_line'
]);

const ALLOWED_PARAM_FIELDS = Object.freeze({
  'sch.add_text': new Set([
    'projectId', 'schematicName', 'pageName', 'text', 'x', 'y', 'rotation'
  ]),
  'sch.update_component_attribute': new Set([
    'projectId', 'schematicName', 'pageName', 'primitiveId', 'key',
    'value', 'valueVisible', 'keyVisible', 'x', 'y', 'rotation'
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
const PCB_ALIGN_MODES = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]);
const PCB_VIA_TYPES = new Set([0, 1, 2]);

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
  const x = finiteNumber(pad && pad.X);
  const y = finiteNumber(pad && pad.Y);
  if (x === null || y === null) return null;
  const shape = Array.isArray(pad.Pad) ? pad.Pad : [];
  let width = Math.abs(finiteNumber(shape[1]) || 0);
  let height = Math.abs(finiteNumber(shape[2]) || 0);
  if (!width || !height) return pointBox(x, y, 18);
  const rotation = ((finiteNumber(pad.Rotation) || 0) % 360 + 360) % 360;
  if (Math.abs(rotation - 90) < 1e-6 || Math.abs(rotation - 270) < 1e-6) {
    [width, height] = [height, width];
  } else if (rotation !== 0) {
    const diagonal = Math.hypot(width, height);
    width = diagonal;
    height = diagonal;
  }
  return expandBox({
    minX: x - width / 2,
    minY: y - height / 2,
    maxX: x + width / 2,
    maxY: y + height / 2
  }, 10);
}

function pcbTextFrame(item, contentKey, extra) {
  const source = item || {};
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

function schematicObstacles(page) {
  const obstacles = [];
  for (const component of page && page.parts || []) {
    const box = componentSchematicFrame(page, component);
    if (box) {
      obstacles.push({
        kind: '器件',
        id: common.text(component.PrimitiveId) || null,
        label: common.text(component.Designator) || '未命名器件',
        box
      });
    }
  }
  for (const attribute of page && page.attributes || []) {
    if (!attribute || (!attribute.ValueVisible && !attribute.KeyVisible)) continue;
    const x = finiteNumber(attribute.X);
    const y = finiteNumber(attribute.Y);
    if (x === null || y === null) continue;
    const content = [
      attribute.KeyVisible ? common.text(attribute.Key) : '',
      attribute.ValueVisible ? common.text(attribute.Value) : ''
    ].filter(Boolean).join(':');
    if (!content) continue;
    const box = schematicTextFrame(x, y, content, attribute.FontSize || 15, 4);
    if (box) {
      obstacles.push({
        kind: '可见属性',
        id: common.text(attribute.PrimitiveId) || null,
        label: content.slice(0, 48),
        box
      });
    }
  }
  for (const wire of page && page.wires || []) {
    const line = wire && wire.Line;
    if (!Array.isArray(line) || line.length < 4) continue;
    const x1 = finiteNumber(line[0]);
    const y1 = finiteNumber(line[1]);
    const x2 = finiteNumber(line[2]);
    const y2 = finiteNumber(line[3]);
    if ([x1, y1, x2, y2].includes(null)) continue;
    obstacles.push({
      kind: '导线',
      id: common.text(wire.PrimitiveId) || null,
      label: common.text(wire.Net) || null,
      box: segmentBox(x1, y1, x2, y2, 8)
    });
  }
  for (const text of page && page.texts || []) {
    const x = finiteNumber(text && text.X);
    const y = finiteNumber(text && text.Y);
    if (x === null || y === null) continue;
    const content = common.text(text.Content);
    const box = schematicTextFrame(x, y, content, text.FontSize || 18, 6);
    if (box) {
      obstacles.push({
        kind: '文本',
        id: common.text(text.PrimitiveId) || null,
        label: content.slice(0, 48),
        box
      });
    }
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

function pcbObstacles(pcb) {
  const obstacles = [];
  for (const pad of pcb && pcb.pads || []) {
    const box = padFrame(pad);
    if (box) {
      obstacles.push({
        kind: '焊盘',
        id: common.text(pad.PrimitiveId) || null,
        label: common.text(pad.PadNumber) || null,
        box
      });
    }
  }
  for (const line of pcb && pcb.lines || []) {
    const x1 = finiteNumber(line.StartX);
    const y1 = finiteNumber(line.StartY);
    const x2 = finiteNumber(line.EndX);
    const y2 = finiteNumber(line.EndY);
    if ([x1, y1, x2, y2].includes(null)) continue;
    const width = Math.max(10, finiteNumber(line.LineWidth) || 10);
    obstacles.push({
      kind: '走线',
      id: common.text(line.PrimitiveId) || null,
      label: common.text(line.Net) || null,
      box: segmentBox(x1, y1, x2, y2, width / 2 + 8)
    });
  }
  for (const via of pcb && pcb.vias || []) {
    const x = finiteNumber(via.X);
    const y = finiteNumber(via.Y);
    if (x === null || y === null) continue;
    const radius = Math.max(12, (finiteNumber(via.Diameter) || 24) / 2) + 8;
    obstacles.push({
      kind: '过孔',
      id: common.text(via.PrimitiveId) || null,
      label: common.text(via.Net) || null,
      box: pointBox(x, y, radius)
    });
  }
  for (const component of pcb && pcb.components || []) {
    const x = finiteNumber(component.X);
    const y = finiteNumber(component.Y);
    if (x === null || y === null) continue;
    obstacles.push({
      kind: '器件中心',
      id: common.text(component.PrimitiveId) || null,
      label: common.text(component.Designator) || null,
      box: pointBox(x, y, 30)
    });
  }
  for (const item of pcb && pcb.strings || []) {
    const box = pcbTextFrame(item, 'Text');
    if (box) {
      obstacles.push({
        kind: '丝印文本',
        id: common.text(item.PrimitiveId) || null,
        label: common.text(item.Text || item.Content).slice(0, 48),
        box
      });
    }
  }
  for (const [name, items] of [
    ['覆铜', pcb && pcb.pours],
    ['填充', pcb && pcb.fills],
    ['区域', pcb && pcb.regions],
    ['折线', pcb && pcb.polylines]
  ]) {
    for (const item of items || []) {
      if (finiteNumber(item && item.Layer) === 11) continue;
      const points = common.polygonPoints(item && (item.Polygon || item.polygon || item.Points || item.points));
      const bounds = common.boundsOfPoints(points);
      if (!bounds) continue;
      obstacles.push({
        kind: name,
        id: common.text(item.PrimitiveId) || null,
        label: null,
        box: expandBox(bounds, 10)
      });
    }
  }
  return obstacles;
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
    ruleIds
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
  const obstacles = schematicObstacles(page);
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
        strategy: '按页面边界扫描，避让器件引脚、可见属性、导线与现有文本'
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
    ruleIds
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
        PrimitiveLock: commonParams.primitiveLock
      });
      const frame = merged.X === null || merged.Y === null
        ? null
        : pcbTextFrame(merged, 'Text', 0);
      if (!frame || !common.rectInside(frame, bounds)) {
        return {
          skipped: {
            target: 'pcb.modify_string',
            reason: '基线版本丝印缺少有效坐标或已超出板框，未自动原地更新。',
            evidence: {
              primitiveId: existingId,
              x: existing.X,
              y: existing.Y,
              content: existing.Text || null,
              boardBounds: bounds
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
            boardBounds: bounds,
            actualFrame: frame
          },
          reason: '基线中已有 JLC-EDA-LIVE 板级版本丝印，原位更新为本次实时版本，避免重复叠加。',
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
  const obstacles = pcbObstacles(pcb);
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
        strategy: '按板框内坐标扫描，避让边界、焊盘、走线、过孔、器件中心与现有文本'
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
    || id === 'pcb_silk_no_overlap'
  ));
  const actions = [];
  const skipped = [];

  const schematic = buildSchematicAction({
    snapshot,
    audit,
    page,
    versionInfo,
    dateText,
    dateCode,
    ruleIds
  });
  if (schematic.action) actions.push(schematic.action);
  if (schematic.skipped) skipped.push(schematic.skipped);

  const pcbResult = buildPcbAction({
    snapshot,
    audit,
    pcb,
    versionInfo,
    dateCode,
    ruleIds
  });
  if (pcbResult.action) actions.push(pcbResult.action);
  if (pcbResult.skipped) skipped.push(pcbResult.skipped);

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
      policy: '仅自动写入低风险版本记录与板级丝印；拓扑、地分割、防反接、高速重布和散热过孔等高风险项目保持需工程判断。'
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

    if (action.type === 'sch.add_text') {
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
    } else if (action.type === 'pcb.create_string') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框，禁止写入板内坐标`);
      validatePcbStringFields(errors, prefix, params, true);
      if (bounds
        && ['x', 'y', 'fontSize', 'alignMode'].every((key) => isStrictFinite(params[key]))
        && typeof params.text === 'string') {
        const frame = pcbTextFrame(params, 'text', 0);
        if (!frame || !common.rectInside(frame, bounds)) {
          errors.push(`${prefix} 丝印实际文本框超出板框`);
        }
      }
    } else if (action.type === 'pcb.modify_string') {
      if (!bounds) errors.push(`${prefix} 基线快照缺少有效板框`);
      const target = findPrimitive(snapshot.pcb && snapshot.pcb.strings, params.primitiveId);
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
  estimateTextWidth,
  schematicObstacles,
  pcbObstacles,
  findFreeBox,
  findPageVersion,
  buildPlan,
  validatePlan
};
