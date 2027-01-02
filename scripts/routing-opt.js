'use strict';

// 2027-01-01：PCB 布线整洁度分析、点对点/分支子链自动精简与路由感知布局建议。
// 零外部依赖；供 audit.js（规则证据）、plan.js（生成受控动作/建议）、run.js（布局清单）共用。
// 坐标单位与快照一致：mil。所有几何只读快照，不触碰 EDA API。

const common = require('./common');

const ROUTING_ANALYSIS_SCHEMA = 'jlc-eda-live/routing-analysis/v1';
const ROUTING_BEAUTIFY_SCHEMA = 'jlc-eda-live/routing-beautify/v1';
const LAYOUT_ADVICE_SCHEMA = 'jlc-eda-live/pcb-layout-advice/v1';

const COPPER_LAYERS = new Set([1, 2]);
const BEND_PENALTY_MIL = 20;
const MIN_SEGMENT_MIL = 0.2;
const MICRO_SEGMENT_MIL = 2;
const DEFAULT_CLEARANCE_MIL = 6.5;
const DEFAULT_EDGE_MARGIN_MIL = 12;
const DEFAULT_MAX_DISPLACEMENT_MIL = 200;
const DEFAULT_GRID_MIL = 10;
// 锐角修复（共享端点处两条走线夹角 < 75°）：允许为消除锐角增加的有界长度代价与弯折增量。
// 仅在锚点不变、全部 45°/90°、不碰障碍、长度增量 ≤ 上限且官方 DRC 无新增违规时执行。
const ACUTE_ANGLE_LIMIT_DEG = 75;
const ACUTE_REPAIR_MAX_EXTRA_MIL = 40;
const ACUTE_REPAIR_MAX_RATIO = 1.5;
const ACUTE_REPAIR_MAX_ADDED_BENDS = 1;

function round(value, digits) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const f = 10 ** (digits === undefined ? 3 : digits);
  return Math.round(n * f) / f;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function text(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function normalizeBox(box) {
  const b = common.normalizeBox(box);
  return b ? { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY } : null;
}

function expandBox(box, amount) {
  const m = Number(amount) || 0;
  return { minX: box.minX - m, minY: box.minY - m, maxX: box.maxX + m, maxY: box.maxY + m };
}

function translateBox(box, dx, dy) {
  return { minX: box.minX + dx, minY: box.minY + dy, maxX: box.maxX + dx, maxY: box.maxY + dy };
}

function pointBox(x, y, radius) {
  return { minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius };
}

function boxInside(box, outer) {
  return Boolean(box && outer)
    && box.minX >= outer.minX - 1e-6
    && box.minY >= outer.minY - 1e-6
    && box.maxX <= outer.maxX + 1e-6
    && box.maxY <= outer.maxY + 1e-6;
}

function boxesOverlap(a, b, gap) {
  const g = Number(gap) || 0;
  if (!a || !b) return false;
  return !(a.maxX + g <= b.minX || b.maxX + g <= a.minX || a.maxY + g <= b.minY || b.maxY + g <= a.minY);
}

function segLength(x1, y1, x2, y2) {
  return Math.hypot(x2 - x1, y2 - y1);
}

function pointSegDistance(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function orient(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(a, b) {
  const o1 = orient(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1);
  const o2 = orient(a.x1, a.y1, a.x2, a.y2, b.x2, b.y2);
  const o3 = orient(b.x1, b.y1, b.x2, b.y2, a.x1, a.y1);
  const o4 = orient(b.x1, b.y1, b.x2, b.y2, a.x2, a.y2);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0))
    && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
  const onSeg = (px, py, qx, qy, rx, ry) => (
    Math.min(px, qx) - 1e-9 <= rx && rx <= Math.max(px, qx) + 1e-9
    && Math.min(py, qy) - 1e-9 <= ry && ry <= Math.max(py, qy) + 1e-9
  );
  if (Math.abs(o1) < 1e-9 && onSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1)) return true;
  if (Math.abs(o2) < 1e-9 && onSeg(a.x1, a.y1, a.x2, a.y2, b.x2, b.y2)) return true;
  if (Math.abs(o3) < 1e-9 && onSeg(b.x1, b.y1, b.x2, b.y2, a.x1, a.y1)) return true;
  if (Math.abs(o4) < 1e-9 && onSeg(b.x1, b.y1, b.x2, b.y2, a.x2, a.y2)) return true;
  return false;
}

function segSegDistance(a, b) {
  if (segmentsIntersect(a, b)) return 0;
  return Math.min(
    pointSegDistance(a.x1, a.y1, b.x1, b.y1, b.x2, b.y2),
    pointSegDistance(a.x2, a.y2, b.x1, b.y1, b.x2, b.y2),
    pointSegDistance(b.x1, b.y1, a.x1, a.y1, a.x2, a.y2),
    pointSegDistance(b.x2, b.y2, a.x1, a.y1, a.x2, a.y2)
  );
}

function segIntersectsBox(seg, box) {
  if (!seg || !box) return false;
  const inBox = (x, y) => x >= box.minX - 1e-9 && x <= box.maxX + 1e-9
    && y >= box.minY - 1e-9 && y <= box.maxY + 1e-9;
  if (inBox(seg.x1, seg.y1) || inBox(seg.x2, seg.y2)) return true;
  const edges = [
    { x1: box.minX, y1: box.minY, x2: box.maxX, y2: box.minY },
    { x1: box.maxX, y1: box.minY, x2: box.maxX, y2: box.maxY },
    { x1: box.maxX, y1: box.maxY, x2: box.minX, y2: box.maxY },
    { x1: box.minX, y1: box.maxY, x2: box.minX, y2: box.minY }
  ];
  return edges.some((edge) => segmentsIntersect(seg, edge));
}

function segBoxDistance(seg, box) {
  if (!seg || !box) return Infinity;
  if (segIntersectsBox(seg, box)) return 0;
  return Math.min(
    pointSegDistance(box.minX, box.minY, seg.x1, seg.y1, seg.x2, seg.y2),
    pointSegDistance(box.maxX, box.minY, seg.x1, seg.y1, seg.x2, seg.y2),
    pointSegDistance(box.maxX, box.maxY, seg.x1, seg.y1, seg.x2, seg.y2),
    pointSegDistance(box.minX, box.maxY, seg.x1, seg.y1, seg.x2, seg.y2)
  );
}

function padBox(pad) {
  const x = num(pad && pad.X);
  const y = num(pad && pad.Y);
  const shape = Array.isArray(pad && pad.Pad) ? pad.Pad : [];
  const w = num(shape[1]);
  const h = num(shape[2]);
  if (x === null || y === null) return null;
  const width = w === null ? 12 : Math.abs(w);
  const height = h === null ? 12 : Math.abs(h);
  const rot = ((num(pad && pad.Rotation) || 0) * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rot));
  const sin = Math.abs(Math.sin(rot));
  const hw = (cos * width + sin * height) / 2;
  const hh = (sin * width + cos * height) / 2;
  return { minX: x - hw, minY: y - hh, maxX: x + hw, maxY: y + hh };
}

// 焊盘障碍统一为“盒”或“圆”：圆/椭圆焊盘用真实半径，避免外接方盒对角虚高造成误判。
function padObstacle(pad) {
  const box = padBox(pad);
  if (!box) return null;
  const shape = Array.isArray(pad && pad.Pad) ? pad.Pad : [];
  const kind = text(shape[0]).toUpperCase();
  const x = num(pad && pad.X);
  const y = num(pad && pad.Y);
  if ((kind === 'ELLIPSE' || kind === 'CIRCLE') && x !== null && y !== null) {
    const w = num(shape[1]);
    const h = num(shape[2]);
    const r = Math.max(w === null ? 0 : Math.abs(w), h === null ? 0 : Math.abs(h)) / 2;
    if (r > 0) return { box, circle: { x, y, r } };
  }
  return { box };
}

function segPadDistance(seg, obstacle) {
  if (obstacle && obstacle.circle) {
    const c = obstacle.circle;
    return Math.max(0, pointSegDistance(c.x, c.y, seg.x1, seg.y1, seg.x2, seg.y2) - c.r);
  }
  return segBoxDistance(seg, obstacle.box);
}

function pointAttachedToPad(x, y, obstacle, tol) {
  const t = tol === undefined ? 0.75 : tol;
  if (obstacle && obstacle.circle) {
    return Math.hypot(x - obstacle.circle.x, y - obstacle.circle.y) <= obstacle.circle.r + t;
  }
  return pointNearBox(x, y, obstacle.box, t);
}

function normalizeLine(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.PrimitiveId !== undefined ? raw.PrimitiveId : raw.primitiveId);
  const net = text(raw.Net);
  const layer = num(raw.Layer);
  const x1 = num(raw.StartX);
  const y1 = num(raw.StartY);
  const x2 = num(raw.EndX);
  const y2 = num(raw.EndY);
  const width = num(raw.LineWidth);
  if (!id || layer === null || [x1, y1, x2, y2].some((v) => v === null)) return null;
  return {
    id, net, layer,
    x1, y1, x2, y2,
    width: width === null ? 10 : Math.abs(width),
    locked: raw.PrimitiveLock === true
  };
}

function pointKey(x, y) {
  return `${Number(x).toFixed(2)},${Number(y).toFixed(2)}`;
}

// 共享端点处两条走线射线的夹角（与 audit.js pcb_corner_45deg 同口径：180=直续、135=标准45°折角、
// 90=直角、<75=锐角、其余为不典型斜角）。
function junctionAngleDegrees(ax, ay, bx, by, cx, cy) {
  const ux = ax - bx;
  const uy = ay - by;
  const vx = cx - bx;
  const vy = cy - by;
  const lu = Math.hypot(ux, uy);
  const lv = Math.hypot(vx, vy);
  if (lu < 1e-9 || lv < 1e-9) return null;
  const dot = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
  return Math.acos(dot) * 180 / Math.PI;
}

function junctionAngleClass(angle) {
  if (angle === null || angle === undefined || !Number.isFinite(angle)) return 'unknown';
  if (Math.abs(angle - 180) <= 10) return 'straight';
  if (Math.abs(angle - 135) <= 12) return 'diagonal45';
  if (Math.abs(angle - 90) <= 10) return 'right';
  if (angle < ACUTE_ANGLE_LIMIT_DEG) return 'acute';
  return 'oblique';
}

// 按 net|layer|端点坐标 聚合走线端点射线，用于统计共享端点夹角（不依赖器件/焊盘）。
function collectJunctionNodes(lines) {
  const nodes = new Map();
  for (const raw of lines || []) {
    const line = raw;
    if (!line || !COPPER_LAYERS.has(Number(line.layer))) continue;
    const net = text(line.net !== undefined ? line.net : line.Net);
    if (!net) continue;
    const layer = Number(line.layer);
    const x1 = num(line.x1 !== undefined ? line.x1 : line.StartX);
    const y1 = num(line.y1 !== undefined ? line.y1 : line.StartY);
    const x2 = num(line.x2 !== undefined ? line.x2 : line.EndX);
    const y2 = num(line.y2 !== undefined ? line.y2 : line.EndY);
    if ([x1, y1, x2, y2].some((v) => v === null)) continue;
    const id = text(line.id !== undefined ? line.id : (line.PrimitiveId !== undefined ? line.PrimitiveId : line.primitiveId));
    const add = (x, y, ox, oy) => {
      const key = `${net}|${layer}|${pointKey(x, y)}`;
      if (!nodes.has(key)) nodes.set(key, { key, net, layer, x, y, rays: [] });
      nodes.get(key).rays.push({ lineId: id, otherX: ox, otherY: oy });
    };
    add(x1, y1, x2, y2);
    add(x2, y2, x1, y1);
  }
  return nodes;
}

function junctionStats(lines) {
  const nodes = collectJunctionNodes(lines);
  const counts = { bends: 0, acute: 0, right: 0, diagonal45: 0, straight: 0, oblique: 0 };
  const acuteSamples = [];
  for (const node of nodes.values()) {
    if (node.rays.length < 2) continue;
    for (let i = 0; i < node.rays.length; i += 1) {
      for (let j = i + 1; j < node.rays.length; j += 1) {
        const a = node.rays[i];
        const b = node.rays[j];
        const angle = junctionAngleDegrees(a.otherX, a.otherY, node.x, node.y, b.otherX, b.otherY);
        const kind = junctionAngleClass(angle);
        if (kind === 'unknown') continue;
        counts.bends += 1;
        counts[kind] += 1;
        if (kind === 'acute' && acuteSamples.length < 12) {
          acuteSamples.push({
            net: node.net, layer: node.layer, x: round(node.x, 2), y: round(node.y, 2),
            angle: round(angle, 1), primitiveIds: [a.lineId, b.lineId]
          });
        }
      }
    }
  }
  return { counts, acuteSamples };
}

// 候选新射线在某个共享节点与“未被替换的兄弟射线”形成的锐角/斜角数量（越少越好）。
function junctionBadCount(node, excludeLineIds, anchor, neighbor) {
  if (!node || !neighbor) return 0;
  let bad = 0;
  for (const ray of node.rays) {
    if (excludeLineIds && excludeLineIds.has(ray.lineId)) continue;
    const angle = junctionAngleDegrees(neighbor.x, neighbor.y, anchor.x, anchor.y, ray.otherX, ray.otherY);
    const kind = junctionAngleClass(angle);
    if (kind === 'acute' || kind === 'oblique') bad += 1;
  }
  return bad;
}

// validatePlan 用：以基线快照替换候选删/建线段，校验锐角修复是否真的减少锐角且不新增斜角、弯折不暴增。
function assessJunctionRepair(pcb, params) {
  const p = params || {};
  const net = text(p.net);
  const layer = num(p.layer);
  const removeIds = new Set((Array.isArray(p.removeLineIds) ? p.removeLineIds : []).map(text).filter(Boolean));
  const createLines = Array.isArray(p.createLines) ? p.createLines : [];
  if (!net || !COPPER_LAYERS.has(layer) || !removeIds.size || !createLines.length) {
    return { ok: false, issues: ['锐角修复参数不完整（net/layer/removeLineIds/createLines）'] };
  }
  const baseLines = [];
  for (const raw of (pcb && pcb.lines) || []) {
    const line = normalizeLine(raw);
    if (line) baseLines.push(line);
  }
  const before = junctionStats(baseLines);
  const afterLines = baseLines.filter((line) => !removeIds.has(line.id));
  const width = num(p.lineWidth);
  createLines.forEach((seg, idx) => {
    const x1 = num(seg && seg.startX);
    const y1 = num(seg && seg.startY);
    const x2 = num(seg && seg.endX);
    const y2 = num(seg && seg.endY);
    if ([x1, y1, x2, y2].some((v) => v === null)) return;
    afterLines.push({
      id: `__junction_created_${idx}`,
      net, layer, x1, y1, x2, y2,
      width: width === null ? 10 : Math.abs(width),
      locked: false
    });
  });
  const after = junctionStats(afterLines);
  const issues = [];
  if (!(after.counts.acute < before.counts.acute)) {
    issues.push(`锐角数未减少（${before.counts.acute}→${after.counts.acute}）`);
  }
  if (after.counts.oblique > before.counts.oblique) {
    issues.push(`新增非典型斜角（${before.counts.oblique}→${after.counts.oblique}）`);
  }
  if (after.counts.bends > before.counts.bends + ACUTE_REPAIR_MAX_ADDED_BENDS) {
    issues.push(`弯折夹角总数增加超过上限（${before.counts.bends}→${after.counts.bends}）`);
  }
  return {
    ok: issues.length === 0,
    issues,
    before: before.counts,
    after: after.counts,
    beforeAcuteSamples: before.acuteSamples,
    afterAcuteSamples: after.acuteSamples
  };
}

function isOctilinearSegment(x1, y1, x2, y2, tolerance) {
  const tol = tolerance === undefined ? 0.05 : tolerance;
  const dx = Math.abs(x2 - x1);
  const dy = Math.abs(y2 - y1);
  if (dx <= tol || dy <= tol) return true;
  return Math.abs(dx - dy) <= Math.max(tol, Math.max(dx, dy) * 0.002);
}

function polylineFromPoints(points) {
  return (points || []).map((p) => ({ x: p.x, y: p.y }));
}

function cleanPolyline(points) {
  const out = [];
  for (const p of points || []) {
    if (!p || num(p.x) === null || num(p.y) === null) continue;
    const prev = out[out.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 1e-6) continue;
    out.push({ x: p.x, y: p.y });
  }
  // 去掉严格共线的中间点（保持端点原坐标）
  if (out.length >= 3) {
    const merged = [out[0]];
    for (let i = 1; i < out.length - 1; i += 1) {
      const a = merged[merged.length - 1];
      const b = out[i];
      const c = out[i + 1];
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
      if (Math.abs(cross) < 1e-6 && dot > 0) continue;
      merged.push(b);
    }
    merged.push(out[out.length - 1]);
    return merged;
  }
  return out;
}

function polylineMetrics(points) {
  const pts = points || [];
  let length = 0;
  let bends = 0;
  let straight = 0;
  let octilinear = true;
  let microSegments = 0;
  let previousDir = null;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    length += len;
    if (len < MICRO_SEGMENT_MIL) microSegments += 1;
    if (!isOctilinearSegment(a.x, a.y, b.x, b.y)) octilinear = false;
    const dir = { dx: dx / len, dy: dy / len };
    if (previousDir) {
      const dot = Math.max(-1, Math.min(1, previousDir.dx * dir.dx + previousDir.dy * dir.dy));
      const angle = Math.acos(dot) * 180 / Math.PI;
      if (angle <= 3) straight += 1;
      else bends += 1;
    }
    previousDir = dir;
  }
  return { length, bends, straight, octilinear, microSegments, segmentCount: Math.max(0, pts.length - 1) };
}

// 生成 A→C 的 45°/90° 候选路径：直连、1 弯（45°+轴）、2 段 Z 形（轴+45°+轴）、
// Manhattan L 型兜底（仅当 45° 路径均被障碍阻挡时才会以长度劣势落选）。
function octilinearCandidates(a, c) {
  const eps = 0.01;
  const dx = c.x - a.x;
  const dy = c.y - a.y;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx < eps && ady < eps) return [];
  const sx = dx >= 0 ? 1 : -1;
  const sy = dy >= 0 ? 1 : -1;
  const raw = [];
  const add = (pts) => raw.push(cleanPolyline(pts));
  if (adx < eps || ady < eps || Math.abs(adx - ady) < eps) {
    add([a, c]);
  }
  if (adx >= eps && ady >= eps) {
    if (adx > ady) {
      const ex = adx - ady;
      add([a, { x: a.x + sx * ady, y: c.y }, c]);
      add([a, { x: c.x - sx * ady, y: a.y }, c]);
      for (const t of [0.25, 0.5, 0.75]) {
        const k1 = { x: a.x + sx * ex * t, y: a.y };
        const k2 = { x: k1.x + sx * ady, y: c.y };
        add([a, k1, k2, c]);
      }
    } else {
      const ex = ady - adx;
      add([a, { x: c.x, y: a.y + sy * adx }, c]);
      add([a, { x: a.x, y: c.y - sy * adx }, c]);
      for (const t of [0.25, 0.5, 0.75]) {
        const k1 = { x: a.x, y: a.y + sy * ex * t };
        const k2 = { x: c.x, y: k1.y + sy * adx };
        add([a, k1, k2, c]);
      }
    }
    // Manhattan 兜底（全直角）
    add([a, { x: c.x, y: a.y }, c]);
    add([a, { x: a.x, y: c.y }, c]);
  }
  if (adx < eps || ady < eps || Math.abs(adx - ady) < eps) {
    // 上述情况已有直连，额外提供直角兜底（如直连被挡时绕行）
    add([a, { x: c.x, y: a.y }, c]);
    add([a, { x: a.x, y: c.y }, c]);
  }
  const seen = new Set();
  const out = [];
  for (const pts of raw) {
    if (!pts || pts.length < 2) continue;
    const metrics = polylineMetrics(pts);
    if (metrics.length < MIN_SEGMENT_MIL) continue;
    if (!metrics.octilinear) continue;
    const key = pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ points: pts, metrics });
  }
  return out;
}

// 沿原走线“走廊”生成 45°/90° 候选：取原子链中长水平段 y 与长垂直段 x 作为通道，
// 在通道上构造完整 45° 斜切梯形（A→45°→通道→45°→C）或 90° L 形。
// 这类候选能消除 autoRouting 产生的微小 45° 倒角折点（每个 90° 拐角被切成 2 个 45° 小弯），
// 在不离开原安全走廊的前提下缩短走线并减少弯折数。
function corridorCandidates(sub) {
  const pts = (sub && sub.points) || [];
  if (pts.length < 3) return [];
  const a = pts[0];
  const c = pts[pts.length - 1];
  const xs = new Set();
  const ys = new Set();
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p = pts[i];
    const q = pts[i + 1];
    const dx = Math.abs(q.x - p.x);
    const dy = Math.abs(q.y - p.y);
    if (dy < 0.05 && dx >= 6) ys.add(round(q.y, 3));
    if (dx < 0.05 && dy >= 6) xs.add(round(q.x, 3));
  }
  const out = [];
  const seen = new Set();
  const add = (path) => {
    const cleaned = cleanPolyline(path);
    const metrics = polylineMetrics(cleaned);
    if (metrics.length < MIN_SEGMENT_MIL || !metrics.octilinear) return;
    const key = cleaned.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join('|');
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ points: cleaned, metrics });
  };
  const sx = c.x >= a.x ? 1 : -1;
  const sy = c.y >= a.y ? 1 : -1;
  for (const laneY of ys) {
    const d1 = Math.abs(laneY - a.y);
    const d2 = Math.abs(laneY - c.y);
    if (d1 < 0.05 && d2 < 0.05) continue;
    const x1 = a.x + sx * d1;
    const x2 = c.x - sx * d2;
    if (sx > 0 ? x1 <= x2 + 0.05 : x1 >= x2 - 0.05) {
      add([a, { x: x1, y: laneY }, { x: x2, y: laneY }, c]);
    }
    add([a, { x: a.x, y: laneY }, { x: c.x, y: laneY }, c]);
  }
  for (const laneX of xs) {
    const d1 = Math.abs(laneX - a.x);
    const d2 = Math.abs(laneX - c.x);
    if (d1 < 0.05 && d2 < 0.05) continue;
    const y1 = a.y + sy * d1;
    const y2 = c.y - sy * d2;
    if (sy > 0 ? y1 <= y2 + 0.05 : y1 >= y2 - 0.05) {
      add([a, { x: laneX, y: y1 }, { x: laneX, y: y2 }, c]);
    }
    add([a, { x: laneX, y: a.y }, { x: laneX, y: c.y }, c]);
  }
  return out;
}

// 2027-01-02：微短段倒角加宽候选。
// autoRouting 在水平/垂直拐角处可能只留 <MICRO_SEGMENT_MIL 的 45° 倒角，两段 45° 弯挤在 1~2mil 内，视觉上就是“直角”；
// 常规精简/走廊候选是整段重画，遇到焊盘/障碍约束时无候选。这里保持相邻两段所在的水平/垂直走廊不变，
// 仅把微小 45° 倒角沿两轴各外扩 L（≥2×MICRO_SEGMENT_MIL），生成若干 45° 候选，由既有评分/障碍预检/DRC 门禁挑选。
const CHAMFER_WIDEN_OFFSETS_MIL = [10, 8, 6, 4, 3];
function chamferWidenCandidates(slicePts) {
  const pts = Array.isArray(slicePts) ? slicePts : [];
  const out = [];
  if (pts.length < 4) return out;
  const seen = new Set();
  const pushCandidate = (candidatePts) => {
    const cleaned = cleanPolyline(candidatePts);
    const metrics = polylineMetrics(cleaned);
    if (metrics.length < MIN_SEGMENT_MIL || !metrics.octilinear) return;
    const key = cleaned.map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join('|');
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ points: cleaned, metrics, kind: 'micro-chamfer-widen' });
  };
  for (let k = 1; k < pts.length - 2; k += 1) {
    const a = pts[k - 1];
    const m1 = pts[k];
    const m2 = pts[k + 1];
    const b = pts[k + 2];
    const microLen = Math.hypot(m2.x - m1.x, m2.y - m1.y);
    if (microLen >= MICRO_SEGMENT_MIL) continue;
    const ux = m1.x - a.x;
    const uy = m1.y - a.y;
    const vx = b.x - m2.x;
    const vy = b.y - m2.y;
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu < MICRO_SEGMENT_MIL || lv < MICRO_SEGMENT_MIL) continue;
    const uxN = ux / lu;
    const uyN = uy / lu;
    const vxN = vx / lv;
    const vyN = vy / lv;
    const cos = Math.max(-1, Math.min(1, uxN * vxN + uyN * vyN));
    const turn = Math.acos(cos) * 180 / Math.PI;
    if (turn < 70 || turn > 110) continue;
    const uHoriz = Math.abs(uyN) < 1e-6;
    const uVert = Math.abs(uxN) < 1e-6;
    const vHoriz = Math.abs(vyN) < 1e-6;
    const vVert = Math.abs(vxN) < 1e-6;
    if (!((uHoriz && vVert) || (uVert && vHoriz))) continue;
    const inter = uHoriz ? { x: m2.x, y: m1.y } : { x: m1.x, y: m2.y };
    const tA = (inter.x - a.x) * uxN + (inter.y - a.y) * uyN;
    const tB = (b.x - inter.x) * vxN + (b.y - inter.y) * vyN;
    for (const offset of CHAMFER_WIDEN_OFFSETS_MIL) {
      if (tA - offset < MICRO_SEGMENT_MIL || tB - offset < MICRO_SEGMENT_MIL) continue;
      const q1 = { x: inter.x - uxN * offset, y: inter.y - uyN * offset };
      const q2 = { x: inter.x + vxN * offset, y: inter.y + vyN * offset };
      const next = pts.slice(0, k).concat([q1, q2], pts.slice(k + 2));
      pushCandidate(next);
    }
  }
  return out;
}

// 2027-01-02：检测“近似直角拐角”——两段 45° 弯之间由 <MICRO_SEGMENT_MIL 微短段过渡，
// 按共享端点射线看相邻非微段夹角约 90°（视觉上是直角）。按走线级别统计，兼容分支/子链端点处微短段。
function detectMicroChamferCorners(lines) {
  const nodes = collectJunctionNodes(lines);
  const microLines = [];
  for (const line of lines || []) {
    if (!line || !COPPER_LAYERS.has(Number(line.layer))) continue;
    const len = Math.hypot(line.x2 - line.x1, line.y2 - line.y1);
    if (len > 1e-6 && len < MICRO_SEGMENT_MIL) microLines.push(line);
  }
  const samples = [];
  for (const micro of microLines) {
    const net = text(micro.net);
    const layer = Number(micro.layer);
    const n1 = nodes.get(`${net}|${layer}|${pointKey(micro.x1, micro.y1)}`);
    const n2 = nodes.get(`${net}|${layer}|${pointKey(micro.x2, micro.y2)}`);
    if (!n1 || !n2) continue;
    const id = text(micro.id);
    const rays1 = n1.rays.filter((r) => r.lineId !== id);
    const rays2 = n2.rays.filter((r) => r.lineId !== id);
    let best = null;
    for (const a of rays1) {
      for (const b of rays2) {
        const ux = a.otherX - n1.x;
        const uy = a.otherY - n1.y;
        const vx = b.otherX - n2.x;
        const vy = b.otherY - n2.y;
        const lu = Math.hypot(ux, uy);
        const lv = Math.hypot(vx, vy);
        if (lu < 1e-6 || lv < 1e-6) continue;
        const cos = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
        const angle = Math.acos(cos) * 180 / Math.PI;
        if (angle >= 70 && angle <= 110 && (!best || Math.abs(angle - 90) < Math.abs(best.angle - 90))) {
          best = { angle, lineA: a.lineId, lineB: b.lineId };
        }
      }
    }
    if (!best) continue;
    samples.push({
      net,
      layer,
      x: round((micro.x1 + micro.x2) / 2, 2),
      y: round((micro.y1 + micro.y2) / 2, 2),
      microLengthMil: round(Math.hypot(micro.x2 - micro.x1, micro.y2 - micro.y1), 2),
      turnAngleDeg: round(best.angle, 1),
      microLineId: id,
      adjacentLineIds: [best.lineA, best.lineB]
    });
  }
  return { count: samples.length, samples };
}

function buildObstacles(pcb, layer, excludedLineIds, net) {
  const excluded = excludedLineIds instanceof Set ? excludedLineIds : new Set();
  const ownNet = text(net);
  const pads = [];
  for (const pad of (pcb && pcb.pads) || []) {
    const padLayer = num(pad && pad.Layer);
    if (padLayer !== null && padLayer !== 12 && padLayer !== layer) continue;
    const padNet = text(pad && pad.Net);
    // 同网焊盘/过孔允许接入或靠近（同网铜箔无安全间距要求），不视为障碍。
    if (ownNet && padNet === ownNet) continue;
    const obstacle = padObstacle(pad);
    if (obstacle) pads.push(Object.assign({ net: padNet, id: text(pad && pad.PrimitiveId) }, obstacle));
  }
  const vias = [];
  for (const via of (pcb && pcb.vias) || []) {
    const viaNet = text(via && via.Net);
    if (ownNet && viaNet === ownNet) continue;
    const x = num(via && via.X);
    const y = num(via && via.Y);
    const d = num(via && via.Diameter);
    if (x === null || y === null) continue;
    const radius = (d === null ? 12 : Math.abs(d)) / 2;
    vias.push({ box: pointBox(x, y, radius), net: viaNet, id: text(via && via.PrimitiveId), x, y, radius });
  }
  const lines = [];
  for (const raw of (pcb && pcb.lines) || []) {
    const line = normalizeLine(raw);
    if (!line || line.layer !== layer || excluded.has(line.id)) continue;
    lines.push(line);
  }
  return { pads, vias, lines };
}

function pointNearBox(x, y, box, tol) {
  const t = tol === undefined ? 0.75 : tol;
  return x >= box.minX - t && x <= box.maxX + t && y >= box.minY - t && y <= box.maxY + t;
}

function polylineCollisionFree(points, bounds, obstacles, options) {
  const o = options || {};
  const width = num(o.width) || 10;
  const halfW = width / 2;
  const clearance = o.clearanceMil === undefined ? DEFAULT_CLEARANCE_MIL : o.clearanceMil;
  const edgeMargin = o.edgeMarginMil === undefined ? DEFAULT_EDGE_MARGIN_MIL : o.edgeMarginMil;
  const net = text(o.net);
  const reusedSegments = Array.isArray(o.reusedSegments) ? o.reusedSegments : [];
  const pointOnReusedSeg = (px, py, old) => {
    const dx = old.x2 - old.x1;
    const dy = old.y2 - old.y1;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return Math.hypot(px - old.x1, py - old.y1) <= 0.75;
    const cross = Math.abs((px - old.x1) * dy - (py - old.y1) * dx) / len;
    if (cross > 0.75) return false;
    const t = ((px - old.x1) * dx + (py - old.y1) * dy) / (len * len);
    return t >= -0.75 / len && t <= 1 + 0.75 / len;
  };
  // 2027-01-02 修正：必须整段都落在“同一条”旧线段上才算既有走廊复用；
  // 否则新加的 45° 倒角斜段两端分别落在两条旧线段上，会被误当复用段跳过障碍/DRC 预检（实测导致 Track→SMD Pad 间距违规回滚）。
  const segmentReused = (x1, y1, x2, y2) => reusedSegments.some((old) => pointOnReusedSeg(x1, y1, old) && pointOnReusedSeg(x2, y2, old));
  const segments = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    if (Math.hypot(b.x - a.x, b.y - a.y) < MIN_SEGMENT_MIL) continue;
    segments.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  if (!segments.length) return { ok: false, reason: 'degenerate' };
  if (bounds) {
    const inner = {
      minX: bounds.minX + halfW + edgeMargin,
      minY: bounds.minY + halfW + edgeMargin,
      maxX: bounds.maxX - halfW - edgeMargin,
      maxY: bounds.maxY - halfW - edgeMargin
    };
    for (const seg of segments) {
      if (reusedSegments.length && segmentReused(seg.x1, seg.y1, seg.x2, seg.y2)) continue;
      if (!pointNearBox(seg.x1, seg.y1, inner, 0) || !pointNearBox(seg.x2, seg.y2, inner, 0)) {
        return { ok: false, reason: 'board-edge', segment: seg };
      }
    }
  }
  for (const seg of segments) {
    // 2027-01-02：微短段倒角加宽候选允许沿用原走线已有的线段（只是截短，不改变走廊），
    // 避免把“原线本就略小于规划预留 clearance、但官方 DRC 为 0”的既有走廊误判为碰撞；新增斜段仍需完整预检。
    if (reusedSegments.length && segmentReused(seg.x1, seg.y1, seg.x2, seg.y2)) continue;
    const segEndpoints = [{ x: seg.x1, y: seg.y1 }, { x: seg.x2, y: seg.y2 }];
    for (const pad of obstacles.pads) {
      // 同网焊盘/过孔已在 buildObstacles 中豁免；这里保留的均为异网障碍，
      // 即使新线端点落在异网焊盘附近也绝不允许（否则会压通孔/焊盘触发 DRC）。
      const gap = segPadDistance(seg, pad);
      if (gap < halfW + clearance) {
        return { ok: false, reason: 'pad-clearance', obstacleId: pad.id, obstacleNet: pad.net, gap: round(gap, 2), segment: seg };
      }
    }
    for (const via of obstacles.vias) {
      const gap = segBoxDistance(seg, via.box);
      if (gap < halfW + clearance) {
        return { ok: false, reason: 'via-clearance', obstacleId: via.id, obstacleNet: via.net, gap: round(gap, 2), segment: seg };
      }
    }
    for (const line of obstacles.lines) {
      const other = { x1: line.x1, y1: line.y1, x2: line.x2, y2: line.y2 };
      const sharesEndpoint = segEndpoints.some((p) => (
        Math.hypot(p.x - line.x1, p.y - line.y1) <= 0.75 || Math.hypot(p.x - line.x2, p.y - line.y2) <= 0.75
      ));
      if (sharesEndpoint && line.net === net) continue;
      const gap = segSegDistance(seg, other);
      if (gap < halfW + line.width / 2 + clearance) {
        return { ok: false, reason: 'line-clearance', obstacleId: line.id, obstacleNet: line.net, gap: round(gap, 2), segment: seg };
      }
    }
  }
  return { ok: true };
}

// 构建每个 net|layer 的走线图，并按“锚点（端点/分支/焊盘/过孔）之间的极大无分支子链”拆分。
function buildRoutingGraph(pcb, options) {
  const o = options || {};
  const lines = [];
  for (const raw of (pcb && pcb.lines) || []) {
    const line = normalizeLine(raw);
    if (!line) continue;
    if (!COPPER_LAYERS.has(line.layer)) continue;
    lines.push(line);
  }
  const groups = new Map();
  for (const line of lines) {
    const key = `${line.net}|${line.layer}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(line);
  }
  const result = [];
  for (const [key, groupLines] of groups) {
    const [net, layerText] = key.split('|');
    const layer = Number(layerText);
    const nodes = new Map();
    const edges = new Map();
    const ensureNode = (x, y) => {
      const k = pointKey(x, y);
      if (!nodes.has(k)) nodes.set(k, { key: k, x, y, degree: 0, lines: [] });
      return nodes.get(k);
    };
    for (const line of groupLines) {
      const a = ensureNode(line.x1, line.y1);
      const b = ensureNode(line.x2, line.y2);
      a.degree += 1;
      b.degree += 1;
      a.lines.push(line.id);
      b.lines.push(line.id);
      edges.set(line.id, { line, a: a.key, b: b.key });
    }
    const terminals = new Set();
    const terminalTol = 1.0;
    for (const pad of (pcb && pcb.pads) || []) {
      if (text(pad && pad.Net) !== net) continue;
      const padLayer = num(pad && pad.Layer);
      if (padLayer !== null && padLayer !== 12 && padLayer !== layer) continue;
      const px = num(pad && pad.X);
      const py = num(pad && pad.Y);
      if (px === null || py === null) continue;
      for (const node of nodes.values()) {
        if (Math.hypot(node.x - px, node.y - py) <= terminalTol) terminals.add(node.key);
      }
    }
    for (const via of (pcb && pcb.vias) || []) {
      if (text(via && via.Net) !== net) continue;
      const vx = num(via && via.X);
      const vy = num(via && via.Y);
      if (vx === null || vy === null) continue;
      for (const node of nodes.values()) {
        if (Math.hypot(node.x - vx, node.y - vy) <= terminalTol) terminals.add(node.key);
      }
    }
    for (const node of nodes.values()) {
      node.isTerminal = terminals.has(node.key);
      node.isAnchor = node.degree !== 2 || node.isTerminal;
    }
    const adjacency = new Map();
    for (const node of nodes.values()) adjacency.set(node.key, []);
    for (const edge of edges.values()) {
      adjacency.get(edge.a).push({ edgeId: edge.line.id, to: edge.b });
      adjacency.get(edge.b).push({ edgeId: edge.line.id, to: edge.a });
    }
    const visitedEdges = new Set();
    const subchains = [];
    const walkFrom = (startKey, firstEdgeId, firstToKey) => {
      const nodeKeys = [startKey, firstToKey];
      const lineIds = [firstEdgeId];
      visitedEdges.add(firstEdgeId);
      let current = firstToKey;
      while (!nodes.get(current).isAnchor) {
        const next = (adjacency.get(current) || []).find((item) => !visitedEdges.has(item.edgeId));
        if (!next) break;
        visitedEdges.add(next.edgeId);
        lineIds.push(next.edgeId);
        current = next.to;
        nodeKeys.push(current);
        if (lineIds.length > 200) break;
      }
      return { nodeKeys, lineIds };
    };
    for (const node of nodes.values()) {
      if (!node.isAnchor) continue;
      for (const adj of adjacency.get(node.key) || []) {
        if (visitedEdges.has(adj.edgeId)) continue;
        const walked = walkFrom(node.key, adj.edgeId, adj.to);
        const lastKey = walked.nodeKeys[walked.nodeKeys.length - 1];
        if (nodes.get(lastKey).isAnchor && walked.lineIds.length) {
          subchains.push(walked);
        }
      }
    }
    // 纯环（无锚点）不处理；剩余未访问边（连接在环上的支路）跳过。
    const subchainDetails = [];
    for (const chain of subchains) {
      const points = chain.nodeKeys.map((k) => {
        const node = nodes.get(k);
        return { x: node.x, y: node.y };
      });
      const metrics = polylineMetrics(points);
      const chainLines = chain.lineIds.map((id) => edges.get(id).line);
      const widths = chainLines.map((l) => l.width);
      const uniformWidth = widths.every((w) => Math.abs(w - widths[0]) < 0.01);
      subchainDetails.push({
        net,
        layer,
        nodeKeys: chain.nodeKeys,
        lineIds: chain.lineIds,
        anchors: {
          start: { x: points[0].x, y: points[0].y },
          end: { x: points[points.length - 1].x, y: points[points.length - 1].y }
        },
        points,
        metrics,
        width: widths.length ? Math.max(...widths) : 10,
        uniformWidth,
        locked: chainLines.some((l) => l.locked),
        terminalStart: nodes.get(chain.nodeKeys[0]).isTerminal,
        terminalEnd: nodes.get(lastKeyOf(chain)).isTerminal
      });
    }
    result.push({ key, net, layer, nodeCount: nodes.size, lineCount: groupLines.length, nodes: [...nodes.values()], subchains: subchainDetails });
  }
  return { lines, groups: result };
}

function lastKeyOf(chain) {
  return chain.nodeKeys[chain.nodeKeys.length - 1];
}

function analyzeRouting(pcb, options) {
  const o = options || {};
  const graph = buildRoutingGraph(pcb, o);
  const bounds = normalizeBox(pcb && pcb.boardBounds);
  const bendCounts = { bends: 0, straight: 0, right: 0, diagonal45: 0, acute: 0, oblique: 0 };
  const detourSamples = [];
  const subchainRows = [];
  let totalLength = 0;
  let straightLowerBound = 0;
  let octilinearLowerBound = 0;
  let unnecessaryBendCount = 0;
  let nonOctilinearSegmentCount = 0;
  let microSegmentCount = 0;
  let lockedLineCount = 0;
  let oddAngleBendCount = 0;
  for (const group of graph.groups) {
    for (const sub of group.subchains) {
      const metrics = sub.metrics;
      totalLength += metrics.length;
      microSegmentCount += metrics.microSegments;
      if (sub.locked) lockedLineCount += sub.lineIds.length;
      const a = sub.anchors.start;
      const b = sub.anchors.end;
      const dx = Math.abs(b.x - a.x);
      const dy = Math.abs(b.y - a.y);
      const straight = Math.hypot(b.x - a.x, b.y - a.y);
      const octLower = Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
      straightLowerBound += straight;
      octilinearLowerBound += octLower;
      // 拐角角度统计：按原始节点序列
      for (let i = 1; i < sub.points.length - 1; i += 1) {
        const p0 = sub.points[i - 1];
        const p1 = sub.points[i];
        const p2 = sub.points[i + 1];
        const angle = common.bendAngleDegrees(p0.x, p0.y, p1.x, p1.y, p2.x, p2.y);
        if (angle === null) continue;
        bendCounts.bends += 1;
        if (Math.abs(angle - 180) <= 10) bendCounts.straight += 1;
        else if (Math.abs(angle - 135) <= 12) bendCounts.diagonal45 += 1;
        else if (Math.abs(angle - 90) <= 10) bendCounts.right += 1;
        else if (angle < 75) bendCounts.acute += 1;
        else bendCounts.oblique += 1;
      }
      const geometryBends = metrics.bends;
      const minimalBends = (dx < 0.05 || dy < 0.05 || Math.abs(dx - dy) < 0.05)
        ? 0
        : (Math.min(dx, dy) < 0.05 ? 0 : 1);
      if (geometryBends > minimalBends) {
        unnecessaryBendCount += geometryBends - minimalBends;
        oddAngleBendCount += Math.max(0, metrics.bends - minimalBends);
      }
      if (!metrics.octilinear) {
        for (let i = 0; i < sub.points.length - 1; i += 1) {
          if (!isOctilinearSegment(sub.points[i].x, sub.points[i].y, sub.points[i + 1].x, sub.points[i + 1].y)) {
            nonOctilinearSegmentCount += 1;
          }
        }
      }
      const detourRatio = octLower > 0.01 ? metrics.length / octLower : 1;
      const row = {
        net: sub.net,
        layer: sub.layer,
        lineIds: sub.lineIds,
        lineCount: sub.lineIds.length,
        width: sub.width,
        length: round(metrics.length, 2),
        idealOctilinearLength: round(octLower, 2),
        detourRatio: round(detourRatio, 3),
        bends: geometryBends,
        minimalBends,
        unnecessaryBends: Math.max(0, geometryBends - minimalBends),
        microSegments: metrics.microSegments,
        octilinear: metrics.octilinear,
        from: { x: round(a.x, 2), y: round(a.y, 2) },
        to: { x: round(b.x, 2), y: round(b.y, 2) },
        locked: sub.locked
      };
      subchainRows.push(row);
      if (detourRatio > 1.12 || row.unnecessaryBends > 0 || !row.octilinear) {
        if (detourSamples.length < 40) detourSamples.push(row);
      }
    }
  }
  // 走线与异网器件本体的干扰：线段穿过器件焊盘包围盒（同网焊盘除外）
  const interference = analyzeTraceComponentInterference(pcb, graph);
  const chamferCorners = detectMicroChamferCorners(graph.lines);
  const candidateEstimate = planRoutingBeautify(pcb, Object.assign({}, o, {
    mode: 'advise',
    maxRewrites: Number.isFinite(o.maxRewrites) ? o.maxRewrites : 40
  }));
  return {
    schema: ROUTING_ANALYSIS_SCHEMA,
    lineCount: graph.lines.length,
    lockedLineCount,
    totalLength: round(totalLength, 1),
    lowerBound: {
      straightLineSum: round(straightLowerBound, 1),
      octilinearSum: round(octilinearLowerBound, 1),
      octilinearDetourRatio: octilinearLowerBound > 0.01 ? round(totalLength / octilinearLowerBound, 3) : null
    },
    bendCounts,
    unnecessaryBendCount,
    nonOctilinearSegmentCount,
    microSegmentCount,
    pseudoRightAngleCornerCount: chamferCorners.count,
    pseudoRightAngleSamples: chamferCorners.samples.slice(0, 12),
    subchainCount: subchainRows.length,
    subchains: subchainRows.slice(0, 200),
    detourSamples,
    interference,
    beautify: {
      schema: ROUTING_BEAUTIFY_SCHEMA,
      candidateCount: candidateEstimate.candidates.length,
      totalGainMil: candidateEstimate.summary.totalGainMil,
      totalOldLength: candidateEstimate.summary.totalOldLength,
      totalNewLength: candidateEstimate.summary.totalNewLength,
      totalOldBends: candidateEstimate.summary.totalOldBends,
      totalNewBends: candidateEstimate.summary.totalNewBends,
      acuteRepairCount: candidateEstimate.summary.acuteRepairCount || 0,
      totalAcuteRepairExtraMil: candidateEstimate.summary.totalAcuteRepairExtraMil || 0,
      candidates: candidateEstimate.candidates.slice(0, 40).map((item) => {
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
          reasons: item.reasons
        };
        if (item.repairKind) brief.repairKind = item.repairKind;
        if (item.metrics.lengthDeltaMil !== undefined) brief.lengthDeltaMil = item.metrics.lengthDeltaMil;
        return brief;
      })
    },
    bounds,
    graph
  };
}

function analyzeTraceComponentInterference(pcb, graph) {
  const components = Array.isArray(pcb && pcb.components) ? pcb.components : [];
  const bodyByComponent = new Map();
  const componentById = new Map();
  for (const component of components) {
    const id = text(component && (component.PrimitiveId !== undefined ? component.PrimitiveId : component.primitiveId));
    if (!id) continue;
    componentById.set(id, component);
    const pads = common.padsOfComponent(pcb, component);
    const boxes = pads.map(padBox).filter(Boolean);
    if (!boxes.length) {
      const x = num(component.X);
      const y = num(component.Y);
      if (x !== null && y !== null) boxes.push(pointBox(x, y, 10));
    }
    if (!boxes.length) continue;
    const box = {
      minX: Math.min(...boxes.map((b) => b.minX)),
      minY: Math.min(...boxes.map((b) => b.minY)),
      maxX: Math.max(...boxes.map((b) => b.maxX)),
      maxY: Math.max(...boxes.map((b) => b.maxY))
    };
    const componentLayer = num(component && component.Layer);
    bodyByComponent.set(id, {
      id,
      designator: text(component.Designator),
      layer: COPPER_LAYERS.has(componentLayer) ? componentLayer : null,
      box,
      padNets: new Set(pads.map((p) => text(p && p.Net)).filter(Boolean))
    });
  }
  const rows = [];
  let crossingLineCount = 0;
  let affectedComponentCount = 0;
  for (const [id, info] of bodyByComponent) {
    const crossings = [];
    for (const raw of (pcb && pcb.lines) || []) {
      const line = normalizeLine(raw);
      if (!line || !COPPER_LAYERS.has(line.layer)) continue;
      if (info.padNets.has(line.net)) continue;
      // 2027-01-01：只统计与器件同侧的铜层走线（顶层器件 + 顶层走线，或底层器件 + 底层走线）；
      // 底层走线从顶层器件本体下穿过属于正常双面板布线，不是“穿越器件干扰”。
      if (info.layer !== null && line.layer !== info.layer) continue;
      const seg = { x1: line.x1, y1: line.y1, x2: line.x2, y2: line.y2 };
      if (!segIntersectsBox(seg, info.box)) continue;
      crossings.push({ lineId: line.id, net: line.net, layer: line.layer });
    }
    if (crossings.length) {
      affectedComponentCount += 1;
      crossingLineCount += crossings.length;
      rows.push({
        primitiveId: id,
        designator: info.designator,
        bodyLayer: info.layer,
        body: {
          minX: round(info.box.minX, 2), minY: round(info.box.minY, 2),
          maxX: round(info.box.maxX, 2), maxY: round(info.box.maxY, 2)
        },
        crossingLineCount: crossings.length,
        crossingNets: [...new Set(crossings.map((c) => c.net))].slice(0, 12),
        layers: [...new Set(crossings.map((c) => c.layer))],
        samples: crossings.slice(0, 8)
      });
    }
  }
  rows.sort((a, b) => b.crossingLineCount - a.crossingLineCount);
  return {
    crossingLineCount,
    affectedComponentCount,
    componentTraceInterferenceCount: rows.length,
    samples: rows.slice(0, 30)
  };
}

// 子链精简：在锚点间尝试用更短、更少弯的 45°/90° 路径替换原有多段子链。
// 只接受“长度不增加（容差 0.05mil）且弯折数减少，或长度严格减少且弯折不增”的候选；
// 所有候选均做板框/焊盘/过孔/其他走线间距预检，最终由执行端官方 DRC=0 硬门禁裁决。
function planRoutingBeautify(pcb, options) {
  const o = options || {};
  const mode = normalizeRoutingOptimizeMode(o.mode);
  const graph = buildRoutingGraph(pcb, o);
  const bounds = normalizeBox(pcb && pcb.boardBounds);
  const clearanceMil = Number.isFinite(o.clearanceMil) ? o.clearanceMil : DEFAULT_CLEARANCE_MIL;
  const edgeMarginMil = Number.isFinite(o.edgeMarginMil) ? o.edgeMarginMil : DEFAULT_EDGE_MARGIN_MIL;
  const candidates = [];
  const skippedReasons = {};
  const noteSkip = (reason) => {
    skippedReasons[reason] = (skippedReasons[reason] || 0) + 1;
  };
  const maxWindow = Number.isFinite(o.window) ? Math.max(2, Math.floor(o.window)) : 6;
  // 共享端点夹角基线：常规精简与锐角修复都必须避免在焊盘/分支节点新造锐角或斜角。
  const baselineLines = [];
  for (const raw of (pcb && pcb.lines) || []) {
    const line = normalizeLine(raw);
    if (line) baselineLines.push(line);
  }
  const junctionNodes = collectJunctionNodes(baselineLines);
  for (const group of graph.groups) {
    for (const sub of group.subchains) {
      if (sub.locked) { noteSkip('locked'); continue; }
      if (!sub.uniformWidth) { noteSkip('mixed-width'); continue; }
      const pts = sub.points;
      const segIds = sub.lineIds;
      let i = 0;
      while (i < segIds.length) {
        let best = null;
        const maxJ = Math.min(pts.length - 1, i + maxWindow);
        for (let j = i + 1; j <= maxJ; j += 1) {
          const slicePts = pts.slice(i, j + 1);
          const oldMetrics = polylineMetrics(slicePts);
          if (oldMetrics.bends === 0 && oldMetrics.octilinear && j === i + 1) continue;
          const endPoints = { start: slicePts[0], end: slicePts[slicePts.length - 1] };
          if (Math.hypot(endPoints.end.x - endPoints.start.x, endPoints.end.y - endPoints.start.y) < MIN_SEGMENT_MIL) continue;
          const pseudoSub = { points: slicePts };
          const rawCandidates = octilinearCandidates(endPoints.start, endPoints.end)
            .concat(corridorCandidates(pseudoSub))
            .concat(chamferWidenCandidates(slicePts));
          if (!rawCandidates.length) continue;
          const oldScore = oldMetrics.length + BEND_PENALTY_MIL * oldMetrics.bends;
          const sliceLineIds = segIds.slice(i, j);
          // 障碍集合必须按当前切片排除其自身旧段；不同 j 的切片不同，不能跨窗口复用缓存。
          const obstacles = buildObstacles(pcb, sub.layer, new Set(sliceLineIds), sub.net);
          let sliceBest = null;
          let sliceBestScore = Infinity;
          for (const cand of rawCandidates) {
            const m = cand.metrics;
            const allowNormalize = !oldMetrics.octilinear && m.octilinear && m.length <= oldMetrics.length * 1.08 + 0.5;
            const lengthOk = m.length <= oldMetrics.length + 0.05 || allowNormalize;
            const bendsOk = m.bends <= oldMetrics.bends;
            // 禁止精简过程新增微短段（<MICRO_SEGMENT_MIL），避免“总长变短但碎段变多”。
            const microOk = m.microSegments <= oldMetrics.microSegments;
            if (!lengthOk || !bendsOk || !microOk) continue;
            const score = m.length + BEND_PENALTY_MIL * m.bends;
            const improvement = (m.length <= oldMetrics.length - 0.5)
              || (m.bends < oldMetrics.bends && m.length <= oldMetrics.length + 0.05)
              || allowNormalize;
            const scoreOk = score <= oldScore - 0.05 || allowNormalize;
            if (!improvement || !scoreOk) continue;
            // 2027-01-01：常规精简不得在切片两端共享节点新造锐角/斜角（否则会把刚修好的锐角改回去或制造新锐角）。
            const sliceLineSet = new Set(sliceLineIds);
            let junctionOk = true;
            const junctionAnchors = [
              { anchor: endPoints.start, oldNeighbor: slicePts[1], newNeighbor: cand.points[1] },
              {
                anchor: endPoints.end,
                oldNeighbor: slicePts[slicePts.length - 2],
                newNeighbor: cand.points[cand.points.length - 2]
              }
            ];
            for (const item of junctionAnchors) {
              if (!item.newNeighbor) continue;
              const key = `${sub.net}|${sub.layer}|${pointKey(item.anchor.x, item.anchor.y)}`;
              const node = junctionNodes.get(key);
              if (!node) continue;
              const oldBad = junctionBadCount(node, sliceLineSet, item.anchor, item.oldNeighbor);
              const newBad = junctionBadCount(node, sliceLineSet, item.anchor, item.newNeighbor);
              if (newBad > oldBad) { junctionOk = false; break; }
            }
            if (!junctionOk) continue;
            const collision = polylineCollisionFree(cand.points, bounds, obstacles, {
              width: sub.width,
              clearanceMil,
              edgeMarginMil,
              net: sub.net,
              reusedSegments: cand.kind === 'micro-chamfer-widen'
                ? slicePts.slice(0, -1).map((p, k) => ({ x1: p.x, y1: p.y, x2: slicePts[k + 1].x, y2: slicePts[k + 1].y }))
                : undefined
            });
            if (!collision.ok) continue;
            if (!sliceBest || score < sliceBestScore
              || (Math.abs(score - sliceBestScore) < 1e-6 && (m.microSegments < sliceBest.metrics.microSegments
                || (m.microSegments === sliceBest.metrics.microSegments && m.length < sliceBest.metrics.length)))) {
              sliceBest = cand;
              sliceBestScore = score;
            }
          }
          if (!sliceBest) continue;
          const sliceGain = oldScore - sliceBestScore;
          const better = !best
            || sliceGain > best.sliceGain + 1e-6
            || (Math.abs(sliceGain - best.sliceGain) <= 1e-6 && (j - i) > (best.j - best.i));
          if (better) {
            best = { i, j, cand: sliceBest, score: sliceBestScore, oldScore, sliceGain, oldMetrics };
          }
        }
        if (!best) {
          // 若前向窗口全部无安全改进，检查是否整段已最优；记录一次跳过并前进一个顶点
          noteSkip('no-safe-improvement');
          i += 1;
          continue;
        }
        const m = best.cand.metrics;
        const oldM = best.oldMetrics;
        const slicePts = pts.slice(i, best.j + 1);
        const reasons = [];
        if (m.length < oldM.length - 0.5) reasons.push('shorter');
        if (m.bends < oldM.bends) reasons.push('fewer-bends');
        if (!oldM.octilinear && m.octilinear) reasons.push('normalized-45');
        if (oldM.microSegments > m.microSegments) reasons.push('removed-micro-segment');
        if ((best.j - i) > m.segmentCount) reasons.push('merged-segments');
        if (!reasons.length) reasons.push('neaten');
        candidates.push({
          schema: ROUTING_BEAUTIFY_SCHEMA,
          key: `${sub.net}|${sub.layer}|${segIds[i]}|${i}`,
          net: sub.net,
          layer: sub.layer,
          lineWidth: sub.width,
          removeLineIds: segIds.slice(i, best.j),
          createLines: best.cand.points.slice(0, -1).map((p, k) => {
            const q = best.cand.points[k + 1];
            return {
              startX: p.x,
              startY: p.y,
              endX: q.x,
              endY: q.y
            };
          }),
          anchors: {
            start: { x: slicePts[0].x, y: slicePts[0].y },
            end: { x: slicePts[slicePts.length - 1].x, y: slicePts[slicePts.length - 1].y }
          },
          from: { x: round(slicePts[0].x, 2), y: round(slicePts[0].y, 2) },
          to: { x: round(slicePts[slicePts.length - 1].x, 2), y: round(slicePts[slicePts.length - 1].y, 2) },
          fromPolyline: slicePts.map((p) => ({ x: round(p.x, 3), y: round(p.y, 3) })),
          toPolyline: best.cand.points.map((p) => ({ x: round(p.x, 3), y: round(p.y, 3) })),
          metrics: {
            oldLength: round(oldM.length, 2),
            newLength: round(m.length, 2),
            oldBends: oldM.bends,
            newBends: m.bends,
            oldSegments: best.j - i,
            newSegments: m.segmentCount,
            gainMil: round(oldM.length - m.length, 2),
            bendGain: oldM.bends - m.bends,
            scoreGain: round(best.oldScore - best.score, 2)
          },
          reasons
        });
        i = best.j;
      }
    }
  }
  // 2027-01-01：锐角拐角修复（共享端点处两条同网同层走线夹角 <75°）。
  // 常规精简严格“长度不增”；但锚点/焊盘处的锐角来自两条各自最短的子链接入方向，
  // 不牺牲少量长度无法改变接入角。因此对锐角节点单独做有界修复：
  //   仅重写紧邻该节点的一条分支切片，新射线与其余分支夹角须为 90°/135°/180°，
  //   其它锚点不得新增锐角/斜角；长度增量 ≤ ACUTE_REPAIR_MAX_EXTRA_MIL（且 ≤ 原切片 1.5 倍）、
  //   弯折夹角至多 +1、不新增微短段、障碍预检通过；最终仍由执行端官方 DRC 增量门禁裁决。
  const claimedLineIds = new Set();
  for (const item of candidates) {
    for (const id of item.removeLineIds) claimedLineIds.add(id);
  }
  const incidentByNode = new Map();
  for (const group of graph.groups) {
    for (const sub of group.subchains) {
      const ends = [
        { end: 'start', p: sub.points[0] },
        { end: 'end', p: sub.points[sub.points.length - 1] }
      ];
      for (const item of ends) {
        if (!item.p) continue;
        const key = `${sub.net}|${sub.layer}|${pointKey(item.p.x, item.p.y)}`;
        if (!incidentByNode.has(key)) incidentByNode.set(key, []);
        incidentByNode.get(key).push({ sub, end: item.end });
      }
    }
  }
  const junctionKeyOrder = [...junctionNodes.keys()].sort();
  for (const nodeKey of junctionKeyOrder) {
    const node = junctionNodes.get(nodeKey);
    if (!node || node.rays.length < 2) continue;
    const acutePairs = [];
    for (let i = 0; i < node.rays.length; i += 1) {
      for (let j = i + 1; j < node.rays.length; j += 1) {
        const a = node.rays[i];
        const b = node.rays[j];
        const angle = junctionAngleDegrees(a.otherX, a.otherY, node.x, node.y, b.otherX, b.otherY);
        if (junctionAngleClass(angle) === 'acute') acutePairs.push({ a, b, angle });
      }
    }
    if (!acutePairs.length) continue;
    const nodeLineIds = node.rays.map((r) => r.lineId);
    if (nodeLineIds.some((id) => claimedLineIds.has(id))) {
      noteSkip('acute-repair-claimed');
      continue;
    }
    const incidents = (incidentByNode.get(nodeKey) || []).filter((it) => it.sub && !it.sub.locked && it.sub.uniformWidth);
    if (!incidents.length) {
      noteSkip('acute-no-repairable-branch');
      continue;
    }
    let best = null;
    for (const incident of incidents) {
      const sub = incident.sub;
      if (sub.lineIds.some((id) => claimedLineIds.has(id))) continue;
      const lineCount = sub.lineIds.length;
      const maxK = Math.min(maxWindow, lineCount);
      for (let k = 1; k <= maxK; k += 1) {
        let slicePts;
        let sliceIds;
        if (incident.end === 'end') {
          sliceIds = sub.lineIds.slice(lineCount - k);
          slicePts = sub.points.slice(sub.points.length - k - 1);
        } else {
          sliceIds = sub.lineIds.slice(0, k);
          slicePts = sub.points.slice(0, k + 1);
        }
        if (slicePts.length < 2 || sliceIds.some((id) => claimedLineIds.has(id))) continue;
        const oldM = polylineMetrics(slicePts);
        const sliceStart = slicePts[0];
        const sliceEnd = slicePts[slicePts.length - 1];
        if (Math.hypot(sliceEnd.x - sliceStart.x, sliceEnd.y - sliceStart.y) < MIN_SEGMENT_MIL) continue;
        const rawCandidates = octilinearCandidates(sliceStart, sliceEnd).concat(corridorCandidates({ points: slicePts }));
        if (!rawCandidates.length) continue;
        const obstacles = buildObstacles(pcb, sub.layer, new Set(sliceIds), sub.net);
        for (const cand of rawCandidates) {
          const m = cand.metrics;
          const delta = m.length - oldM.length;
          if (delta > ACUTE_REPAIR_MAX_EXTRA_MIL + 0.05) continue;
          if (m.length > oldM.length * ACUTE_REPAIR_MAX_RATIO + 0.5) continue;
          if (m.bends > oldM.bends + ACUTE_REPAIR_MAX_ADDED_BENDS) continue;
          if (m.microSegments > oldM.microSegments) continue;
          const nodeAnchor = incident.end === 'end' ? sliceEnd : sliceStart;
          const nodeNeighbor = incident.end === 'end' ? cand.points[cand.points.length - 2] : cand.points[1];
          if (!nodeNeighbor) continue;
          // 目标节点：新射线与所有未被替换的兄弟射线夹角必须为允许类别（直角/135°/直续）
          const siblings = node.rays.filter((r) => !sliceIds.includes(r.lineId));
          if (!siblings.length) continue;
          let nodeOk = true;
          for (const ray of siblings) {
            const angle = junctionAngleDegrees(nodeNeighbor.x, nodeNeighbor.y, nodeAnchor.x, nodeAnchor.y, ray.otherX, ray.otherY);
            const kind = junctionAngleClass(angle);
            if (kind !== 'straight' && kind !== 'diagonal45' && kind !== 'right') { nodeOk = false; break; }
          }
          if (!nodeOk) continue;
          // 另一锚点：不得比旧射线新增锐角/斜角
          const otherAnchor = incident.end === 'end' ? sliceStart : sliceEnd;
          const otherKey = `${sub.net}|${sub.layer}|${pointKey(otherAnchor.x, otherAnchor.y)}`;
          const otherNode = junctionNodes.get(otherKey);
          if (otherNode) {
            const otherSiblings = otherNode.rays.filter((r) => !sliceIds.includes(r.lineId));
            if (otherSiblings.length) {
              const oldNeighbor = incident.end === 'end' ? slicePts[1] : slicePts[slicePts.length - 2];
              const newNeighbor = incident.end === 'end' ? cand.points[1] : cand.points[cand.points.length - 2];
              const badCount = (neighbor) => {
                if (!neighbor) return 0;
                let bad = 0;
                for (const ray of otherSiblings) {
                  const angle = junctionAngleDegrees(neighbor.x, neighbor.y, otherAnchor.x, otherAnchor.y, ray.otherX, ray.otherY);
                  const kind = junctionAngleClass(angle);
                  if (kind === 'acute' || kind === 'oblique') bad += 1;
                }
                return bad;
              };
              if (badCount(newNeighbor) > badCount(oldNeighbor)) continue;
            }
          }
          const collision = polylineCollisionFree(cand.points, bounds, obstacles, {
            width: sub.width,
            clearanceMil,
            edgeMarginMil,
            net: sub.net
          });
          if (!collision.ok) continue;
          const better = !best
            || delta < best.delta - 1e-6
            || (Math.abs(delta - best.delta) <= 1e-6 && (m.bends < best.cand.metrics.bends
              || (m.bends === best.cand.metrics.bends && m.microSegments < best.cand.metrics.microSegments)));
          if (better) {
            best = { incident, k, slicePts, sliceIds, oldM, cand, delta, sub };
          }
        }
      }
    }
    if (!best) {
      noteSkip('acute-no-safe-repair');
      continue;
    }
    const m = best.cand.metrics;
    const oldM = best.oldM;
    const slicePts = best.slicePts;
    const sliceIds = best.sliceIds;
    const reasons = ['remove-acute-angle'];
    if (m.length < oldM.length - 0.5) reasons.push('shorter');
    if (m.bends < oldM.bends) reasons.push('fewer-bends');
    const mergedReasons = reasons; // 保持 remove-acute-angle 在首位
    candidates.push({
      schema: ROUTING_BEAUTIFY_SCHEMA,
      key: `${best.sub.net}|${best.sub.layer}|${sliceIds[0]}|acute`,
      net: best.sub.net,
      layer: best.sub.layer,
      lineWidth: best.sub.width,
      repairKind: 'acute-junction',
      removeLineIds: sliceIds.slice(),
      createLines: best.cand.points.slice(0, -1).map((p, idx) => {
        const q = best.cand.points[idx + 1];
        return {
          startX: p.x,
          startY: p.y,
          endX: q.x,
          endY: q.y
        };
      }),
      anchors: {
        start: { x: slicePts[0].x, y: slicePts[0].y },
        end: { x: slicePts[slicePts.length - 1].x, y: slicePts[slicePts.length - 1].y }
      },
      from: { x: round(slicePts[0].x, 2), y: round(slicePts[0].y, 2) },
      to: { x: round(slicePts[slicePts.length - 1].x, 2), y: round(slicePts[slicePts.length - 1].y, 2) },
      fromPolyline: slicePts.map((p) => ({ x: round(p.x, 3), y: round(p.y, 3) })),
      toPolyline: best.cand.points.map((p) => ({ x: round(p.x, 3), y: round(p.y, 3) })),
      acuteRepair: {
        x: round(node.x, 2),
        y: round(node.y, 2),
        oldAcuteAngles: acutePairs.map((pair) => round(pair.angle, 1))
      },
      metrics: {
        oldLength: round(oldM.length, 2),
        newLength: round(m.length, 2),
        oldBends: oldM.bends,
        newBends: m.bends,
        oldSegments: sliceIds.length,
        newSegments: m.segmentCount,
        gainMil: round(oldM.length - m.length, 2),
        lengthDeltaMil: round(m.length - oldM.length, 2),
        bendGain: oldM.bends - m.bends,
        scoreGain: round((oldM.length + BEND_PENALTY_MIL * oldM.bends) - (m.length + BEND_PENALTY_MIL * m.bends), 2)
      },
      reasons: mergedReasons
    });
    for (const id of sliceIds) claimedLineIds.add(id);
  }
  candidates.sort((a, b) => (
    b.metrics.gainMil - a.metrics.gainMil
    || b.metrics.bendGain - a.metrics.bendGain
    || b.metrics.scoreGain - a.metrics.scoreGain
    || a.key.localeCompare(b.key)
  ));
  const maxRewrites = Number.isFinite(o.maxRewrites)
    ? Math.max(0, Math.floor(o.maxRewrites))
    : 12;
  const planned = mode === 'off' ? [] : (mode === 'advise' ? [] : candidates.slice(0, maxRewrites));
  const totalOldLength = candidates.reduce((sum, c) => sum + c.metrics.oldLength, 0);
  const totalNewLength = candidates.reduce((sum, c) => sum + c.metrics.newLength, 0);
  const totalOldBends = candidates.reduce((sum, c) => sum + c.metrics.oldBends, 0);
  const totalNewBends = candidates.reduce((sum, c) => sum + c.metrics.newBends, 0);
  const acuteRepairs = candidates.filter((c) => c.repairKind === 'acute-junction');
  const totalAcuteRepairExtraMil = acuteRepairs.reduce((sum, c) => sum + Math.max(0, Number(c.metrics.lengthDeltaMil) || 0), 0);
  return {
    schema: ROUTING_BEAUTIFY_SCHEMA,
    mode,
    clearanceMil,
    edgeMarginMil,
    candidates,
    planned,
    deferred: candidates.slice(planned.length),
    skippedReasons,
    summary: {
      candidateCount: candidates.length,
      plannedCount: planned.length,
      deferredCount: Math.max(0, candidates.length - planned.length),
      totalGainMil: round(totalOldLength - totalNewLength, 1),
      totalOldLength: round(totalOldLength, 1),
      totalNewLength: round(totalNewLength, 1),
      totalOldBends,
      totalNewBends,
      bendGain: totalOldBends - totalNewBends,
      acuteRepairCount: acuteRepairs.length,
      totalAcuteRepairExtraMil: round(totalAcuteRepairExtraMil, 1)
    }
  };
}

function normalizeRoutingOptimizeMode(value) {
  const v = text(value).toLowerCase();
  if (['off', 'false', '0', 'no'].includes(v)) return 'off';
  if (['auto', 'apply', 'on', 'true', '1', 'yes'].includes(v)) return 'auto';
  // 默认 advise：新增加的高影响走线重写默认只输出建议，自动执行须显式 --pcb-routing-optimize auto。
  if (['advise', 'advice', 'dry-run'].includes(v)) return 'advise';
  return 'advise';
}

function normalizeLayoutOptimizeMode(value) {
  const v = text(value).toLowerCase();
  if (['off', 'false', '0', 'no'].includes(v)) return 'off';
  if (['advise', 'advice', 'dry-run'].includes(v)) return 'advise';
  if (['on', 'apply', 'true', '1', 'yes'].includes(v)) return 'on';
  if (['auto'].includes(v)) return 'auto';
  // 默认 advise：新增加的高影响布局移动/重布线默认只输出建议；auto/on 均须显式传入。
  return 'advise';
}

// 2027-01-02：元器件旋转精简布线建议（在既有路由感知布局内扩展，不新增动作/开关）。
// 仅对 2 引脚、焊盘网络不含铺铜网络、非固定锚点、绕本体中心旋转 180° 前后封装包围盒一致的对称器件：
// 预测旋转后焊盘位置/包围盒并校验板内与器件间距，按“受影响网络各焊盘到最近同网锚点（焊盘/过孔）的曼哈顿距离之和”
// 降幅评分，贪心选择互不冲突的旋转子集；实际执行仍复用 pcb.apply_layout_plan 的局部重布、位号朝向恢复与 DRC=0 门禁。
const ROTATION_ANGLE_PENALTY_MIL = 0;
const ROTATION_ALLOWED_DELTAS = [180];
const DEFAULT_ROTATION_MIN_GAIN_MIL = 25;
const DEFAULT_ROTATION_MIN_GAP_MIL = 12;
const DEFAULT_MAX_ROTATION_SUGGESTIONS = 8;

function normalizeAxisRotation(value) {
  const n = num(value);
  if (n === null) return null;
  const raw = ((n % 360) + 360) % 360;
  if (Math.abs(raw - 360) <= 0.5) return 0;
  for (const angle of [0, 90, 180, 270]) {
    if (Math.abs(raw - angle) <= 0.5) return angle;
  }
  return null;
}

function rotatePointAround(originX, originY, px, py, deltaDeg) {
  if (!deltaDeg) return { x: px, y: py };
  const rad = deltaDeg * Math.PI / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - originX;
  const dy = py - originY;
  return { x: originX + dx * cos - dy * sin, y: originY + dx * sin + dy * cos };
}

function rotatedPadBox(pad, x, y, deltaDeg) {
  const shape = Array.isArray(pad && pad.Pad) ? pad.Pad : [];
  const w = Math.abs(num(shape[1]) === null ? 12 : num(shape[1]));
  const h = Math.abs(num(shape[2]) === null ? 12 : num(shape[2]));
  const rot = ((num(pad && pad.Rotation) || 0) + deltaDeg) * Math.PI / 180;
  const cos = Math.abs(Math.cos(rot));
  const sin = Math.abs(Math.sin(rot));
  const hw = (cos * w + sin * h) / 2;
  const hh = (sin * w + cos * h) / 2;
  return { minX: x - hw, minY: y - hh, maxX: x + hw, maxY: y + hh };
}

function unionBoxes(boxes) {
  return {
    minX: Math.min(...boxes.map((b) => b.minX)),
    minY: Math.min(...boxes.map((b) => b.minY)),
    maxX: Math.max(...boxes.map((b) => b.maxX)),
    maxY: Math.max(...boxes.map((b) => b.maxY))
  };
}

function optimizeRotationLayout(pcb, entries, options) {
  const o = options || {};
  const bounds = normalizeBox(pcb && pcb.boardBounds);
  const minGap = Number.isFinite(o.minComponentGapMil) ? o.minComponentGapMil : DEFAULT_ROTATION_MIN_GAP_MIL;
  const minGain = Number.isFinite(o.minRotationGainMil) ? o.minRotationGainMil : DEFAULT_ROTATION_MIN_GAIN_MIL;
  const anglePenalty = Number.isFinite(o.rotationAnglePenaltyMil) ? o.rotationAnglePenaltyMil : ROTATION_ANGLE_PENALTY_MIL;
  const maxSuggestions = Number.isFinite(o.maxRotationSuggestions)
    ? Math.max(0, Math.floor(o.maxRotationSuggestions))
    : DEFAULT_MAX_ROTATION_SUGGESTIONS;
  const pourNets = new Set();
  for (const bucket of [pcb && pcb.pours, pcb && pcb.poured, pcb && pcb.fills, pcb && pcb.regions]) {
    for (const row of Array.isArray(bucket) ? bucket : []) {
      const net = text(row && (row.Net !== undefined ? row.Net : row.net)).toUpperCase();
      if (net) pourNets.add(net);
    }
  }
  const vias = Array.isArray(pcb && pcb.vias) ? pcb.vias : [];
  const basePadsState = (entry) => entry.pads.map((pad) => {
    const x = num(pad && pad.X);
    const y = num(pad && pad.Y);
    return { pad, x, y, net: text(pad && pad.Net) };
  }).filter((item) => item.x !== null && item.y !== null);
  const states = new Map();
  for (const entry of entries) {
    states.set(entry.id, { body: entry.body, pads: basePadsState(entry) });
  }
  const padPositionsForNet = (netSet, stateMap) => {
    const anchors = new Map();
    for (const entry of entries) {
      const st = stateMap.get(entry.id);
      const pads = st ? st.pads : basePadsState(entry);
      for (const pp of pads) {
        if (!pp.net || !netSet.has(pp.net)) continue;
        if (!anchors.has(pp.net)) anchors.set(pp.net, []);
        anchors.get(pp.net).push({ id: text(pp.pad && pp.pad.PrimitiveId), x: Number(pp.x), y: Number(pp.y) });
      }
    }
    for (const via of vias) {
      const net = text(via && via.Net);
      const x = num(via && via.X);
      const y = num(via && via.Y);
      if (!net || !netSet.has(net) || x === null || y === null) continue;
      if (!anchors.has(net)) anchors.set(net, []);
      anchors.get(net).push({ id: text(via && via.PrimitiveId), x, y });
    }
    return anchors;
  };
  const costForNets = (netSet, stateMap) => {
    const anchors = padPositionsForNet(netSet, stateMap);
    let total = 0;
    for (const entry of entries) {
      const st = stateMap.get(entry.id);
      const pads = st ? st.pads : basePadsState(entry);
      for (const pp of pads) {
        if (!pp.net || !netSet.has(pp.net)) continue;
        const list = anchors.get(pp.net) || [];
        let nearest = 0;
        let seen = false;
        for (const other of list) {
          if (other.id && pp.pad && other.id === text(pp.pad.PrimitiveId)) continue;
          const d = Math.abs(Number(pp.x) - other.x) + Math.abs(Number(pp.y) - other.y);
          if (!seen || d < nearest) { nearest = d; seen = true; }
        }
        if (seen) total += nearest;
      }
    }
    return total;
  };
  const buildTrialState = (entry, deltaDeg) => {
    const pads = basePadsState(entry).map((pp) => {
      const q = rotatePointAround(entry.x, entry.y, pp.x, pp.y, deltaDeg);
      const box = rotatedPadBox(pp.pad, q.x, q.y, deltaDeg);
      return { pad: pp.pad, x: q.x, y: q.y, net: pp.net, box };
    });
    const body = pads.length ? unionBoxes(pads.map((p) => p.box)) : entry.body;
    return { body, pads };
  };
  const pool = new Map();
  for (const entry of entries) {
    if (entry.fixed || !Array.isArray(entry.pads) || entry.pads.length !== 2) continue;
    const currentRotation = normalizeAxisRotation(entry.rotation);
    if (currentRotation === null) continue;
    if (!entry.pads.every((pad) => normalizeAxisRotation(pad && pad.Rotation) !== null)) continue;
    const nets = entry.pads.map((pad) => text(pad && pad.Net));
    if (nets.some((net) => !net) || nets[0] === nets[1]) continue;
    if (nets.some((net) => pourNets.has(net.toUpperCase()))) continue;
    pool.set(entry.id, { entry, currentRotation, nets });
  }
  const candidateCount = pool.size;
  const suggestions = [];
  let totalGain = 0;
  while (pool.size && suggestions.length < maxSuggestions) {
    let best = null;
    for (const item of pool.values()) {
      const { entry, currentRotation, nets } = item;
      const netSet = new Set(nets);
      const beforeCost = costForNets(netSet, states);
      for (const delta of ROTATION_ALLOWED_DELTAS) {
        const newRotation = (currentRotation + delta) % 360;
        const trialState = buildTrialState(entry, delta);
        const sameEnvelope = ['minX', 'minY', 'maxX', 'maxY'].every((key) => (
          Math.abs(trialState.body[key] - entry.body[key]) <= 0.5
        ));
        if (!sameEnvelope) continue;
        if (bounds && !boxInside(trialState.body, bounds)) continue;
        let blocked = false;
        for (const other of entries) {
          if (other.id === entry.id) continue;
          if (entry.layer !== other.layer) continue;
          const otherState = states.get(other.id);
          if (boxesOverlap(trialState.body, otherState ? otherState.body : other.body, minGap)) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;
        const trialStates = new Map(states);
        trialStates.set(entry.id, trialState);
        const afterCost = costForNets(netSet, trialStates);
        const rawGain = beforeCost - afterCost;
        const penalty = delta === 180 ? 0 : anglePenalty;
        const netGain = rawGain - penalty;
        if (netGain < minGain) continue;
        if (!best || netGain > best.netGain) {
          best = { entry, currentRotation, nets, delta, newRotation, trialState, beforeCost, afterCost, rawGain, penalty, netGain };
        }
      }
    }
    if (!best) break;
    states.set(best.entry.id, { body: best.trialState.body, pads: best.trialState.pads });
    pool.delete(best.entry.id);
    totalGain += best.rawGain;
    suggestions.push({
      kind: 'rotation',
      designator: best.entry.designator,
      primitiveId: best.entry.id,
      footprint: best.entry.footprint,
      layer: best.entry.layer,
      from: { x: round(best.entry.x, 3), y: round(best.entry.y, 3) },
      to: { x: round(best.entry.x, 3), y: round(best.entry.y, 3) },
      rotation: best.newRotation,
      rotationBefore: best.currentRotation,
      rotationAfter: best.newRotation,
      rotationDelta: best.delta,
      dx: 0,
      dy: 0,
      movedMil: 0,
      nets: best.nets.slice(),
      routingDistanceBeforeMil: round(best.beforeCost, 1),
      routingDistanceAfterMil: round(best.afterCost, 1),
      routingGainMil: round(best.rawGain, 1),
      directionPenaltyMil: round(best.penalty, 1),
      netGainMil: round(best.netGain, 1),
      hpwlImprovementMil: 0,
      interferenceBefore: 0,
      reason: `旋转 ${best.currentRotation}°→${best.newRotation}°：受影响网络 ${best.nets.join('/')} 焊盘到最近同网锚点的曼哈顿距离 ${round(best.beforeCost, 1)}→${round(best.afterCost, 1)} mil（缩短 ${round(best.rawGain, 1)} mil${best.penalty ? `，扣 ${round(best.penalty, 1)} mil 方向惩罚` : ''}）`,
      confidence: best.rawGain >= 80 ? 'high' : best.rawGain >= 40 ? 'medium' : 'low'
    });
  }
  return {
    schema: 'jlc-eda-live/pcb-rotation-advice/v1',
    candidateCount,
    suggestionCount: suggestions.length,
    totalGainMil: round(totalGain, 1),
    minGainMil: minGain,
    anglePenaltyMil: anglePenalty,
    suggestions,
    rotatedBodies: new Map(entries.map((entry) => [entry.id, states.get(entry.id)])),
    rotatedIds: new Set(suggestions.map((item) => item.primitiveId))
  };
}

// 路由感知的器件布局建议：以“总半周长 HPWL 变化 + 异网走线穿越本体干扰 + 位移惩罚”评分，
// 只产生非固定（非连接器/开关/锁定/贴边）器件的平移候选，10mil 网格吸附，保持器件间距。
// 2027-01-02：同时纳入上述“元器件旋转精简”建议（kind=rotation），两者互斥（已旋转器件不再平移）。
function optimizeLayout(pcb, options) {
  const o = options || {};
  const maxDisplacement = Number.isFinite(o.maxDisplacementMil)
    ? Math.max(10, o.maxDisplacementMil)
    : DEFAULT_MAX_DISPLACEMENT_MIL;
  const grid = Number.isFinite(o.gridMil) && o.gridMil > 0 ? o.gridMil : DEFAULT_GRID_MIL;
  const minGap = Number.isFinite(o.minComponentGapMil) ? o.minComponentGapMil : 12;
  const bounds = normalizeBox(pcb && pcb.boardBounds);
  const components = Array.isArray(pcb && pcb.components) ? pcb.components : [];
  const padsById = new Map();
  for (const pad of (pcb && pcb.pads) || []) {
    padsById.set(text(pad && pad.PrimitiveId), pad);
  }
  const entries = [];
  for (const component of components) {
    const id = text(component && (component.PrimitiveId !== undefined ? component.PrimitiveId : component.primitiveId));
    if (!id) continue;
    const designator = text(component.Designator);
    const x = num(component.X);
    const y = num(component.Y);
    if (x === null || y === null) continue;
    const pads = common.padsOfComponent(pcb, component);
    const boxes = pads.map(padBox).filter(Boolean);
    const body = boxes.length ? {
      minX: Math.min(...boxes.map((b) => b.minX)),
      minY: Math.min(...boxes.map((b) => b.minY)),
      maxX: Math.max(...boxes.map((b) => b.maxX)),
      maxY: Math.max(...boxes.map((b) => b.maxY))
    } : pointBox(x, y, 20);
    const footprintName = text(component.Footprint && (component.Footprint.Name || component.Footprint.name || component.Footprint));
    const isConnector = /^(J|CN|P|USB)\d+/i.test(designator)
      || /TYPE-C|USB|CONNECTOR|TERMINAL|HEADER/i.test(footprintName);
    const isSwitch = /^SW\d+/i.test(designator);
    const nearEdge = Boolean(bounds) && !boxInside(expandBox(body, 20), bounds);
    const fixed = component.PrimitiveLock === true || isConnector || isSwitch || nearEdge;
    entries.push({
      id,
      designator,
      x, y,
      rotation: num(component.Rotation),
      layer: num(component.Layer),
      footprint: footprintName,
      pads,
      padPoints: pads.map((p) => ({ x: num(p.X), y: num(p.Y), net: text(p.Net), padId: text(p.PrimitiveId) })).filter((p) => p.x !== null && p.y !== null),
      body,
      fixed,
      fixedReason: fixed ? (component.PrimitiveLock === true ? 'locked' : isConnector ? 'connector' : isSwitch ? 'switch' : 'near-edge') : null
    });
  }
  const entryById = new Map(entries.map((e) => [e.id, e]));
  // 网络端子点集合（焊盘/过孔）用于估算 HPWL；接受旋转后按旋转后焊盘坐标重建基线，避免平移评分使用旧坐标。
  const netPoints = new Map();
  const addNetPoint = (net, x, y) => {
    const key = text(net);
    if (!key || num(x) === null || num(y) === null) return;
    if (!netPoints.has(key)) netPoints.set(key, []);
    netPoints.get(key).push({ x: Number(x), y: Number(y) });
  };
  const rebuildNetPoints = () => {
    netPoints.clear();
    const ownedPadIds = new Set();
    for (const entry of entries) {
      for (const p of entry.padPoints) {
        addNetPoint(p.net, p.x, p.y);
        if (p.padId) ownedPadIds.add(p.padId);
      }
    }
    for (const via of (pcb && pcb.vias) || []) addNetPoint(via && via.Net, via && via.X, via && via.Y);
    for (const pad of (pcb && pcb.pads) || []) {
      const padId = text(pad && pad.PrimitiveId);
      if (padId && ownedPadIds.has(padId)) continue;
      addNetPoint(pad && pad.Net, pad && pad.X, pad && pad.Y);
    }
  };
  rebuildNetPoints();
  const netHpwl = (net) => {
    const pts = netPoints.get(net) || [];
    if (pts.length < 2) return 0;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    return (maxX - minX) + (maxY - minY);
  };
  const computeHpwlBaseline = () => {
    const baseline = {};
    let total = 0;
    for (const net of netPoints.keys()) {
      const h = netHpwl(net);
      baseline[net] = h;
      total += h;
    }
    return { baseline, total };
  };
  const initialHpwl = computeHpwlBaseline();
  let baselineHpwl = initialHpwl.baseline;
  let totalHpwl = initialHpwl.total;
  const initialTotalHpwl = initialHpwl.total;
  const interference = analyzeTraceComponentInterference(pcb, null);
  const interferenceByComponent = new Map((interference.samples || []).map((row) => [row.primitiveId, row]));
  // 每个器件移动只影响其连接网络；对每个候选目标点重算相关网络 HPWL
  const componentNetEffects = new Map();
  for (const entry of entries) {
    const compNets = [...new Set(entry.padPoints.map((p) => p.net).filter(Boolean))];
    componentNetEffects.set(entry.id, compNets);
  }
  const computeHpwlAfter = (entry, dx, dy) => {
    let delta = 0;
    for (const net of componentNetEffects.get(entry.id) || []) {
      const pts = netPoints.get(net) || [];
      if (pts.length < 2) continue;
      let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
      for (const p of pts) {
        let moved = false;
        for (const cp of entry.padPoints) {
          if (cp.net === net && Math.abs(cp.x - p.x) < 0.01 && Math.abs(cp.y - p.y) < 0.01) { moved = true; break; }
        }
        const px = p.x + (moved ? dx : 0);
        const py = p.y + (moved ? dy : 0);
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      delta += (maxX - minX + maxY - minY) - baselineHpwl[net];
    }
    return totalHpwl + delta;
  };
  // 2027-01-02：把其他器件的封装内建丝印包围盒纳入平移避让障碍（先前仅避让焊盘本体，
  // 实测 R13 平移 200mil 后会与 U5 内建丝印重叠并引发丝印/位号告警；丝印净距按 4mil 预检）。
  const silkBoxesByComponent = new Map();
  for (const rec of Array.isArray(pcb && pcb.builtinSilk) ? pcb.builtinSilk : []) {
    const cid = text(rec && (rec.componentId || rec.ComponentId));
    if (!cid) continue;
    const box = normalizeBox(rec.BBox || rec.bbox || rec.localBBox);
    if (!box) continue;
    if (!silkBoxesByComponent.has(cid)) silkBoxesByComponent.set(cid, []);
    silkBoxesByComponent.get(cid).push(box);
  }
  const protectedBoxesByComponent = new Map();
  const addProtected = (cid, box) => {
    if (!cid || !box) return;
    if (!protectedBoxesByComponent.has(cid)) protectedBoxesByComponent.set(cid, []);
    protectedBoxesByComponent.get(cid).push(box);
  };
  for (const [cid, boxes] of silkBoxesByComponent) for (const box of boxes) addProtected(cid, box);
  const designatorBoxesByComponent = new Map();
  const designatorRows = Array.isArray(pcb && pcb.designators)
    ? pcb.designators
    : (Array.isArray(pcb && pcb.attributes) ? pcb.attributes.filter((a) => text(a && a.Key) === 'Designator') : []);
  for (const row of designatorRows) {
    if (row && row.ValueVisible === false) continue;
    const cid = text(row && row.ParentPrimitiveId);
    const box = normalizeBox(row && (row.BBox || row.bbox));
    addProtected(cid, box);
    if (cid && box) {
      if (!designatorBoxesByComponent.has(cid)) designatorBoxesByComponent.set(cid, []);
      designatorBoxesByComponent.get(cid).push(box);
    }
  }
  const overlapsOtherProtected = (target, ownId, gap) => {
    for (const [cid, boxes] of protectedBoxesByComponent) {
      if (cid === ownId) continue;
      for (const box of boxes) {
        if (boxesOverlap(target, box, gap)) return true;
      }
    }
    return false;
  };
  // 2027-01-02：先计算旋转精简候选并更新已旋转器件占用盒/焊盘/网络点，后续平移评分与避让均基于旋转后布局。
  const maxSuggestions = Number.isFinite(o.maxSuggestions) ? Math.max(0, Math.floor(o.maxSuggestions)) : 12;
  const rotationCap = Math.min(
    maxSuggestions,
    Number.isFinite(o.maxRotationSuggestions)
      ? Math.max(0, Math.floor(o.maxRotationSuggestions))
      : DEFAULT_MAX_ROTATION_SUGGESTIONS
  );
  const rotationLayout = optimizeRotationLayout(pcb, entries, Object.assign({}, o, { maxRotationSuggestions: rotationCap }));
  for (const suggestion of rotationLayout.suggestions) {
    const entry = entryById.get(suggestion.primitiveId);
    if (!entry) continue;
    const state = rotationLayout.rotatedBodies.get(suggestion.primitiveId);
    if (state) {
      entry.body = state.body;
      if (Array.isArray(state.pads)) {
        entry.padPoints = state.pads
          .map((pp) => ({
            x: num(pp.x),
            y: num(pp.y),
            net: text(pp.net),
            padId: text(pp.pad && pp.pad.PrimitiveId)
          }))
          .filter((pp) => pp.x !== null && pp.y !== null);
      }
    }
    entry.rotation = suggestion.rotation;
  }
  let postRotationTotalHpwl = initialTotalHpwl;
  if (rotationLayout.suggestions.length) {
    rebuildNetPoints();
    const recomputed = computeHpwlBaseline();
    baselineHpwl = recomputed.baseline;
    totalHpwl = recomputed.total;
    postRotationTotalHpwl = totalHpwl;
  }
  const translationBudget = Math.max(0, maxSuggestions - rotationLayout.suggestions.length);
  const movable = entries.filter((e) => !e.fixed && e.padPoints.length > 0 && !rotationLayout.rotatedIds.has(e.id));
  const fixedEntries = entries.filter((e) => e.fixed);
  const suggestions = [];
  const steps = [];
  for (let s = grid; s <= maxDisplacement; s += grid) steps.push(s);
  for (const entry of movable) {
    if (translationBudget <= 0) break;
    const currentInterference = interferenceByComponent.has(entry.id)
      ? interferenceByComponent.get(entry.id).crossingLineCount
      : 0;
    let best = null;
    const candidatesOffsets = [];
    for (const s of steps) {
      candidatesOffsets.push([s, 0], [-s, 0], [0, s], [0, -s], [s, s], [s, -s], [-s, s], [-s, -s]);
    }
    // 额外把坐标对齐到 grid 的候选（便于列对齐）
    const baseX = Math.round(entry.x / grid) * grid;
    const baseY = Math.round(entry.y / grid) * grid;
    const alignedSet = new Set();
    for (const dxg of [-grid * 4, -grid * 2, -grid, 0, grid, grid * 2, grid * 4]) {
      alignedSet.add(`${Math.round((baseX + dxg - entry.x) * 1000) / 1000},${Math.round((baseY - entry.y) * 1000) / 1000}`);
    }
    for (const key of alignedSet) {
      const parts = key.split(',');
      const dx = Number(parts[0]);
      const dy = Number(parts[1]);
      if (Math.hypot(dx, dy) <= maxDisplacement && (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01)) {
        candidatesOffsets.push([dx, dy]);
      }
    }
    for (const [dx, dy] of candidatesOffsets) {
      const movedMil = Math.hypot(dx, dy);
      if (movedMil < 1 || movedMil > maxDisplacement + 1e-6) continue;
      const target = translateBox(entry.body, dx, dy);
      if (bounds && !boxInside(expandBox(target, 6), bounds)) continue;
      let blocked = false;
      for (const other of entries) {
        if (other.id === entry.id) continue;
        if (boxesOverlap(target, other.body, minGap)) { blocked = true; break; }
      }
      if (blocked) continue;
      if (overlapsOtherProtected(target, entry.id, 4)) continue;
      const migratedOwnBoxes = (silkBoxesByComponent.get(entry.id) || [])
        .concat(designatorBoxesByComponent.get(entry.id) || [])
        .map((box) => translateBox(box, dx, dy));
      if (migratedOwnBoxes.some((movedBox) => (
        overlapsOtherProtected(movedBox, entry.id, 4)
        || entries.some((other) => other.id !== entry.id && boxesOverlap(movedBox, other.body, 0))
      ))) continue;
      const hpwlAfter = computeHpwlAfter(entry, dx, dy);
      const hpwlDelta = hpwlAfter - totalHpwl; // 负值=连线变短
      // 干扰收益：假设重布线后本体不再被异网走线穿越（保守按当前穿越数计为潜在收益）
      const interferenceGain = currentInterference > 0 ? Math.min(60, currentInterference * 12) : 0;
      const movePenalty = movedMil * 0.08;
      const scoreDelta = hpwlDelta - interferenceGain + movePenalty;
      if (!best || scoreDelta < best.scoreDelta) {
        best = {
          dx, dy, movedMil, hpwlDelta, interferenceGain, movePenalty, scoreDelta,
          targetX: round(entry.x + dx, 3), targetY: round(entry.y + dy, 3)
        };
      }
    }
    if (!best) continue;
    const hpwlImprovement = -best.hpwlDelta;
    const meaningful = hpwlImprovement >= 4 && best.scoreDelta < -1;
    if (!meaningful) continue;
    suggestions.push({
      designator: entry.designator,
      primitiveId: entry.id,
      footprint: entry.footprint,
      from: { x: round(entry.x, 3), y: round(entry.y, 3) },
      to: { x: best.targetX, y: best.targetY },
      rotation: entry.rotation,
      dx: round(best.dx, 3),
      dy: round(best.dy, 3),
      movedMil: round(best.movedMil, 2),
      hpwlBeforeMil: round(totalHpwl, 1),
      hpwlAfterMil: round(totalHpwl + best.hpwlDelta, 1),
      hpwlImprovementMil: round(hpwlImprovement, 1),
      interferenceBefore: currentInterference,
      reason: currentInterference > 0
        ? `异网走线穿越器件本体 ${currentInterference} 段；平移后预估缩短连线 ${round(hpwlImprovement, 1)} mil（已避让其他器件焊盘与内建丝印/位号，且自身随迁丝印/位号不压其他器件）`
        : `平移后预估缩短相关网络连线 ${round(hpwlImprovement, 1)} mil（已避让其他器件焊盘与内建丝印/位号，且自身随迁丝印/位号不压其他器件）`,
      confidence: hpwlImprovement >= 15 ? 'medium' : 'low'
    });
  }
  // 选择一个不冲突的建议子集：多个器件可能都想去同一位置，逐个筛选并更新占用盒。
  // 2027-01-02（第五轮 O2）：已接受平移的占用盒同时包含新 body、随迁内建丝印与随迁位号，
  // 避免两个单独看来安全的平移同时接受后互相压住新位置的丝印/位号（body 按 minGap，丝印/位号按 4mil/0mil 规则）。
  suggestions.sort((a, b) => (b.interferenceBefore - a.interferenceBefore) || (b.hpwlImprovementMil - a.hpwlImprovementMil) || (a.movedMil - b.movedMil));
  const accepted = [];
  const occupied = entries.map((e) => ({
    id: e.id,
    body: e.body,
    silk: (silkBoxesByComponent.get(e.id) || []).slice(),
    designator: (designatorBoxesByComponent.get(e.id) || []).slice()
  }));
  for (const suggestion of suggestions) {
    if (accepted.length >= translationBudget) break;
    const entry = entryById.get(suggestion.primitiveId);
    if (!entry) continue;
    const target = translateBox(entry.body, suggestion.dx, suggestion.dy);
    const movedSilk = (silkBoxesByComponent.get(entry.id) || []).map((box) => translateBox(box, suggestion.dx, suggestion.dy));
    const movedDesignators = (designatorBoxesByComponent.get(entry.id) || []).map((box) => translateBox(box, suggestion.dx, suggestion.dy));
    const movedBoxes = movedSilk.concat(movedDesignators);
    let conflict = false;
    for (const other of occupied) {
      if (other.id === entry.id) continue;
      if (boxesOverlap(target, other.body, minGap)) { conflict = true; break; }
      const otherBoxes = other.silk.concat(other.designator);
      if (otherBoxes.some((box) => boxesOverlap(target, box, 4))) { conflict = true; break; }
      if (movedBoxes.some((movedBox) => (
        boxesOverlap(movedBox, other.body, 0)
        || otherBoxes.some((box) => boxesOverlap(movedBox, box, 4))
      ))) { conflict = true; break; }
    }
    if (conflict) continue;
    accepted.push(suggestion);
    const slot = occupied.find((item) => item.id === entry.id);
    if (slot) {
      slot.body = target;
      slot.silk = movedSilk;
      slot.designator = movedDesignators;
    }
  }
  const combined = [...rotationLayout.suggestions, ...accepted];
  return {
    schema: LAYOUT_ADVICE_SCHEMA,
    generatedAt: new Date().toISOString(),
    coordinateUnits: 'mil',
    gridMil: grid,
    maxDisplacementMil: maxDisplacement,
    maxSuggestions,
    componentCount: entries.length,
    movableCount: movable.length,
    fixedDesignators: fixedEntries.map((e) => e.designator).filter(Boolean),
    fixedReasons: fixedEntries.map((e) => ({ designator: e.designator, reason: e.fixedReason })).slice(0, 60),
    initialTotalHpwlMil: round(initialTotalHpwl, 1),
    postRotationTotalHpwlMil: round(postRotationTotalHpwl, 1),
    totalHpwlMil: round(totalHpwl, 1),
    traceComponentInterference: {
      crossingLineCount: interference.crossingLineCount,
      affectedComponentCount: interference.affectedComponentCount,
      samples: interference.samples.slice(0, 20)
    },
    suggestionCount: combined.length,
    translationSuggestionCount: accepted.length,
    rotationSuggestionCount: rotationLayout.suggestions.length,
    rotationTotalGainMil: rotationLayout.totalGainMil,
    rotationAdvice: {
      schema: rotationLayout.schema,
      candidateCount: rotationLayout.candidateCount,
      suggestionCount: rotationLayout.suggestionCount,
      totalGainMil: rotationLayout.totalGainMil,
      minGainMil: rotationLayout.minGainMil,
      anglePenaltyMil: rotationLayout.anglePenaltyMil,
      scope: '2-pin symmetric components on non-pour nets; rotate 180 around component origin'
    },
    suggestions: combined,
    enableCommand: 'node scripts/run.js <工程.eprj3> --mode modify --pcb-layout-optimize auto'
  };
}

// 将建议转换为可回灌的 pcb-layout-plan/v1 结构（不含固定器件）。
function layoutSuggestionToPlan(advice) {
  const suggestions = advice && Array.isArray(advice.suggestions) ? advice.suggestions : [];
  return {
    schema: 'jlc-eda-live/pcb-layout-plan/v1',
    fixedDesignators: advice && Array.isArray(advice.fixedDesignators) ? advice.fixedDesignators.slice() : [],
    placements: suggestions.map((item) => {
      const move = { designator: item.designator, primitiveId: item.primitiveId, x: item.to.x, y: item.to.y };
      if (item.rotation !== null && item.rotation !== undefined) move.rotation = item.rotation;
      return move;
    })
  };
}

module.exports = {
  ROUTING_ANALYSIS_SCHEMA,
  ROUTING_BEAUTIFY_SCHEMA,
  LAYOUT_ADVICE_SCHEMA,
  DEFAULT_CLEARANCE_MIL,
  DEFAULT_EDGE_MARGIN_MIL,
  DEFAULT_MAX_DISPLACEMENT_MIL,
  MICRO_SEGMENT_MIL,
  ACUTE_REPAIR_MAX_EXTRA_MIL,
  ACUTE_REPAIR_MAX_RATIO,
  ACUTE_REPAIR_MAX_ADDED_BENDS,
  junctionStats,
  assessJunctionRepair,
  normalizeRoutingOptimizeMode,
  normalizeLayoutOptimizeMode,
  analyzeRouting,
  planRoutingBeautify,
  optimizeLayout,
  layoutSuggestionToPlan,
  octilinearCandidates,
  corridorCandidates,
  polylineMetrics,
  isOctilinearSegment,
  buildRoutingGraph,
  analyzeTraceComponentInterference,
  padBox,
  normalizeLine,
  buildObstacles,
  polylineCollisionFree,
  segSegDistance,
  segBoxDistance,
  segIntersectsBox,
  pointSegDistance
};
