'use strict';

// 旧框来源闭环（只读）：把当前页面上的既有矩形逐一对照可信历史计划/回执记录，
// 区分“旧技能可信创建框”与“来源不明/手工/外部框”，未知框存在时禁止受控删除。

const planLib = require('./plan');
const common = require('./common');

function describeRectangle(page, item) {
  const box = planLib.rectangleFrame(item);
  const id = common.text(item && item.PrimitiveId) || null;
  return {
    pageName: page && page.name || null,
    pageUuid: page && page.uuid || null,
    schematicName: page && page.schematicName || null,
    primitiveId: id,
    box,
    style: item ? {
      CornerRadius: item.CornerRadius,
      Rotation: item.Rotation,
      Color: item.Color,
      FillColor: item.FillColor,
      LineWidth: item.LineWidth,
      LineType: item.LineType,
      FillStyle: item.FillStyle
    } : null
  };
}

function coreRectangleBox(item) {
  const source = item || {};
  const x = common.finite(source.TopLeftX !== undefined ? source.TopLeftX : source.x);
  const y = common.finite(source.TopLeftY !== undefined ? source.TopLeftY : source.y);
  const width = common.finite(source.Width !== undefined ? source.Width : source.width);
  const height = common.finite(source.Height !== undefined ? source.Height : source.height);
  if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) return null;
  return common.normalizeBox({ minX: x, minY: y, maxX: x + width, maxY: y + height });
}

function collectOldFrameProvenance(options) {
  const o = options || {};
  const snapshot = o.snapshot || {};
  const historyRoots = (Array.isArray(o.historyRoots) ? o.historyRoots : [o.historyRoots])
    .filter(Boolean)
    .map((root) => require('path').resolve(String(root)));
  const trustedFrames = Array.isArray(o.trustedFrames)
    ? o.trustedFrames
    : planLib.loadTrustedSchematicFrames(historyRoots);
  const pages = snapshot.schematic && Array.isArray(snapshot.schematic.pages)
    ? snapshot.schematic.pages
    : [];
  const pageSummaries = [];
  const items = [];
  for (const page of pages) {
    const rectangles = Array.isArray(page && page.rectangles) ? page.rectangles : [];
    const pageItems = [];
    for (const item of rectangles) {
      const record = describeRectangle(page, item);
      if (!record.box) {
        pageItems.push(Object.assign({}, record, {
          kind: 'invalid-rectangle-geometry',
          matched: false,
          reason: '矩形缺少可计算的 BBox，无法核对来源'
        }));
        continue;
      }
      // CLI BBox 含线宽外扩，历史计划可能记录的是 TopLeft/Width/Height 核心框；两者都用于来源匹配。
      const coreBox = coreRectangleBox(item);
      const candidateBoxes = [];
      if (coreBox) candidateBoxes.push(coreBox);
      if (record.box) candidateBoxes.push(record.box);
      let matched = null;
      for (const candidateBox of candidateBoxes) {
        const frame = {
          kind: 'rectangle',
          id: record.primitiveId,
          box: candidateBox,
          item
        };
        matched = planLib.matchTrustedFrameRecord(frame, page, trustedFrames);
        if (matched) break;
      }
      if (matched) {
        pageItems.push(Object.assign({}, record, {
          kind: 'trusted-old-skill-frame',
          matched: true,
          trustedRecord: {
            sourceFile: matched.sourceFile || null,
            planRunId: matched.planRunId || null,
            createdAt: matched.createdAt || null,
            pageName: matched.pageName || null,
            pageUuid: matched.pageUuid || null,
            schematicName: matched.schematicName || null
          },
          reason: '页面、图元 ID、几何与样式均与可信历史创建记录一致'
        }));
        continue;
      }
      const sameId = trustedFrames.find((entry) => (
        entry && common.text(entry.primitiveId) === common.text(record.primitiveId)
      ));
      if (sameId) {
        pageItems.push(Object.assign({}, record, {
          kind: 'trusted-id-mismatch',
          matched: false,
          reason: '图元 ID 与历史创建记录相同，但页面/几何/样式不一致（疑似被修改或复用 ID）'
        }));
        continue;
      }
      pageItems.push(Object.assign({}, record, {
        kind: 'unknown-existing-rectangle',
        matched: false,
        reason: '未找到可信历史创建记录（可能为用户手绘、外部工具或来源不明旧框）'
      }));
    }
    pageSummaries.push({
      pageName: page && page.name || null,
      pageUuid: page && page.uuid || null,
      schematicName: page && page.schematicName || null,
      existingRectangleCount: pageItems.length,
      trustedMatchedCount: pageItems.filter((entry) => entry.kind === 'trusted-old-skill-frame').length,
      unknownCount: pageItems.filter((entry) => entry.kind === 'unknown-existing-rectangle').length,
      invalidCount: pageItems.filter((entry) => entry.kind === 'invalid-rectangle-geometry').length,
      trustedIdMismatchCount: pageItems.filter((entry) => entry.kind === 'trusted-id-mismatch').length,
      items: pageItems
    });
    items.push(...pageItems);
  }
  const existingRectangleCount = items.length;
  const trustedMatchedCount = items.filter((entry) => entry.kind === 'trusted-old-skill-frame').length;
  const unknownCount = items.filter((entry) => entry.kind === 'unknown-existing-rectangle').length;
  const invalidCount = items.filter((entry) => entry.kind === 'invalid-rectangle-geometry').length;
  const trustedIdMismatchCount = items.filter((entry) => entry.kind === 'trusted-id-mismatch').length;
  const repairAllowed = unknownCount === 0 && invalidCount === 0 && trustedIdMismatchCount === 0;
  const repairableIds = items
    .filter((entry) => entry.kind === 'trusted-old-skill-frame')
    .map((entry) => entry.primitiveId)
    .filter(Boolean);
  return {
    historyRoots,
    trustedFrameCount: trustedFrames.length,
    existingRectangleCount,
    trustedMatchedCount,
    unknownCount,
    invalidCount,
    trustedIdMismatchCount,
    repairAllowed,
    hasRepairableOldFrames: repairableIds.length > 0,
    repairableIds,
    unknownSamples: items.filter((entry) => entry.kind !== 'trusted-old-skill-frame').slice(0, 20),
    pages: pageSummaries
  };
}

module.exports = {
  collectOldFrameProvenance,
  describeRectangle
};
