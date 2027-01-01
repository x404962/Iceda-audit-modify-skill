'use strict';

// 原理图标题栏几何：受控实验性解析与证据链。
// 设计原则（2026-12-29 自主化改造）：
// 1. 默认输出候选证据（含页面内外、变换后 BBox、与页面边界偏差），不硬停在 manual。
// 2. 结构硬校验（页源指纹、模板唯一、docType=20、变换有限、页面内、容差 0.5mm/0.1%）
//    仍是脚本侧门禁；"多候选行列方向歧义"这一步不再脚本硬阻塞，而是输出全部候选，
//    由调用的大模型自主选定一个候选作为最终 titleBlockBox（source=model-selected-candidate）。
// 3. 解析损坏、页面身份冲突、显式 BBox 失效 -> blocked；缺模板 -> manual（无候选可选）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const common = require('./common');

const PARSER_VERSION = 'jlc-eda-live-title-block-geometry/1';
const TITLE_BLOCK_GEOMETRY_SCHEMA = 'jlc-eda-live-title-block-geometry/v1';
const EXPLICIT_TITLE_BLOCK_SCHEMA = 'jlc-eda-live-explicit-title-block/v1';
const TITLE_BLOCK_CALIBRATION_SCHEMA = 'jlc-eda-live-title-block-calibration/v1';
const PAGE_BOUNDS_TOLERANCE_MM = 0.5;
const PAGE_BOUNDS_RELATIVE_TOLERANCE = 0.001;

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function digestOf(value) {
  return sha256Text(stableStringify(value));
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function roundNumber(value) {
  const n = common.finite(value);
  return n === null ? null : common.round(n, 4);
}

function boxObject(minX, minY, maxX, maxY) {
  const box = common.normalizeBox({ minX, minY, maxX, maxY });
  return box || null;
}

function validBox(box) {
  if (!box) return null;
  const normalized = common.normalizeBox(box);
  if (!normalized) return null;
  if (!(normalized.width > 0) || !(normalized.height > 0)) return null;
  return normalized;
}

function formatBox(box) {
  if (!box) return '未取得';
  return `[${common.round(box.minX, 3)},${common.round(box.minY, 3)}]-[${common.round(box.maxX, 3)},${common.round(box.maxY, 3)}]`;
}

function boxInsideBounds(box, bounds, tolerance) {
  if (!box || !bounds) return false;
  const tol = common.finite(tolerance) === null ? 0 : Number(tolerance);
  return box.minX >= bounds.minX - tol
    && box.minY >= bounds.minY - tol
    && box.maxX <= bounds.maxX + tol
    && box.maxY <= bounds.maxY + tol;
}

function boxesClose(left, right, pageBounds) {
  if (!left || !right) return false;
  const width = pageBounds && pageBounds.width > 0 ? pageBounds.width : 1;
  const height = pageBounds && pageBounds.height > 0 ? pageBounds.height : 1;
  const tolX = Math.max(PAGE_BOUNDS_TOLERANCE_MM, PAGE_BOUNDS_RELATIVE_TOLERANCE * width);
  const tolY = Math.max(PAGE_BOUNDS_TOLERANCE_MM, PAGE_BOUNDS_RELATIVE_TOLERANCE * height);
  return Math.abs(left.minX - right.minX) <= tolX
    && Math.abs(left.maxX - right.maxX) <= tolX
    && Math.abs(left.minY - right.minY) <= tolY
    && Math.abs(left.maxY - right.maxY) <= tolY;
}

// ---------- 文件指纹 ----------

function fileIdentity(filePath) {
  const absolute = path.resolve(filePath);
  const before = fs.statSync(absolute);
  const buffer = fs.readFileSync(absolute);
  const after = fs.statSync(absolute);
  const sha256 = sha256Buffer(buffer);
  const stable = before.size === after.size && before.mtimeMs === after.mtimeMs;
  return {
    absolutePath: absolute,
    size: buffer.length,
    mtimeMs: after.mtimeMs,
    mtimeIso: new Date(after.mtimeMs).toISOString(),
    sha256,
    stable
  };
}

// ---------- .esch2 记录流解析 ----------

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function findNonFinite(value, pathText, out) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) out.push(pathText || '$');
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => findNonFinite(item, `${pathText}[${index}]`, out));
    return;
  }
  for (const key of Object.keys(value)) {
    findNonFinite(value[key], pathText ? `${pathText}.${key}` : key, out);
  }
}

function readJsonValueAt(text, startIndex) {
  if (text[startIndex] !== '{') {
    return { ok: false, code: 'unexpected-token', index: startIndex };
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const slice = text.slice(startIndex, i + 1);
        try {
          return { ok: true, value: JSON.parse(slice), end: i + 1 };
        } catch (error) {
          return { ok: false, code: 'json-syntax', index: startIndex, detail: String(error && error.message || error) };
        }
      }
    }
  }
  return { ok: false, code: 'truncated-json', index: startIndex };
}

// 记录流格式：{header}||{body}| 或 {header}||| （空 body），记录间以换行/空白分隔。
function parseEsch2RecordStream(input) {
  let text;
  if (Buffer.isBuffer(input)) text = input.toString('utf8');
  else text = String(input === undefined || input === null ? '' : input);
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const failures = [];
  const records = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    const header = readJsonValueAt(text, i);
    if (!header.ok) {
      failures.push({ code: header.code, index: i, detail: header.detail || '记录头不是合法 JSON 对象' });
      break;
    }
    if (!header.value || typeof header.value !== 'object' || Array.isArray(header.value)
      || typeof header.value.type !== 'string' || !header.value.type) {
      failures.push({ code: 'invalid-record-header', index: i, detail: '记录头缺少 type 字符串' });
      break;
    }
    i = header.end;
    if (text.slice(i, i + 2) !== '||') {
      failures.push({ code: 'missing-record-separator', index: i, detail: '记录头后缺少 || 分隔符' });
      break;
    }
    i += 2;
    let bodyValue = null;
    if (text[i] === '{') {
      const body = readJsonValueAt(text, i);
      if (!body.ok) {
        failures.push({ code: body.code, index: i, detail: body.detail || '记录体不是合法 JSON 对象' });
        break;
      }
      bodyValue = body.value;
      i = body.end;
    }
    // 记录以 | 结尾；最后一条记录允许直接到达文件末尾（无尾随 |）。
    if (text[i] === '|') {
      i += 1;
    } else if (i < text.length) {
      failures.push({ code: 'truncated-record', index: i, detail: '记录缺少结尾 | 终止符（疑似截断或存在多余字符）' });
      break;
    }
    const record = { index: records.length, header: header.value, body: bodyValue };
    const nonFinite = [];
    findNonFinite(record.body, '', nonFinite);
    if (nonFinite.length) {
      failures.push({
        code: 'non-finite-number',
        index: record.index,
        detail: `记录 ${record.index}（${record.header.type}）含非有限数值: ${nonFinite.slice(0, 5).join(', ')}`
      });
    }
    records.push(record);
  }
  if (!records.length && !failures.length) {
    failures.push({ code: 'empty-stream', index: 0, detail: '页面源文件为空或没有可解析记录' });
  }
  if (records.length && records[0].header.type !== 'DOCHEAD') {
    failures.push({ code: 'missing-dochead', index: records[0].index, detail: '首个记录不是 DOCHEAD' });
  }

  // 按 DOCHEAD 切分文档；校验文档内记录 ID 重复。
  const documents = [];
  let current = null;
  for (const record of records) {
    if (record.header.type === 'DOCHEAD') {
      const head = record.body && typeof record.body === 'object' ? record.body : {};
      current = {
        index: documents.length,
        start: record.index,
        end: record.index + 1,
        head,
        meta: null,
        records: [],
        recordIds: new Map()
      };
      documents.push(current);
      continue;
    }
    if (!current) continue;
    current.end = record.index + 1;
    current.records.push(record);
    if (record.header.type === 'META' && record.body && typeof record.body === 'object' && !current.meta) {
      current.meta = record.body;
    }
    const id = record.header.id;
    if (typeof id === 'string' && id) {
      if (current.recordIds.has(id)) {
        const first = current.recordIds.get(id);
        failures.push({
          code: 'duplicate-record-id',
          index: record.index,
          detail: `文档 ${current.index} 内记录 ID ${id} 重复（首次出现在记录 ${first}，类型 ${record.header.type}）`
        });
      } else {
        current.recordIds.set(id, record.index);
      }
    }
  }

  return {
    ok: failures.length === 0,
    parserVersion: PARSER_VERSION,
    recordCount: records.length,
    records,
    documents,
    failureReasons: failures
  };
}

// ---------- 模板定位与表几何 ----------

function isDocType(doc, headType, metaDocType) {
  if (!doc || !doc.head || doc.head.docType !== headType) return false;
  if (metaDocType === undefined) return true;
  return Boolean(doc.meta && doc.meta.docType === metaDocType);
}

function isValidTableBody(body) {
  if (!body || typeof body !== 'object') return false;
  if (!isFiniteNumber(body.startX) || !isFiniteNumber(body.startY) || !isFiniteNumber(body.rotation)) return false;
  if (!Array.isArray(body.rowSizes) || !body.rowSizes.length) return false;
  if (!Array.isArray(body.colSizes) || !body.colSizes.length) return false;
  if (!body.rowSizes.every((value) => isFiniteNumber(value) && value > 0)) return false;
  if (!body.colSizes.every((value) => isFiniteNumber(value) && value > 0)) return false;
  return true;
}

function tableSummary(record) {
  const body = record.body || {};
  const summary = {
    recordIndex: record.index,
    recordId: record.header.id || null,
    startX: body.startX,
    startY: body.startY,
    rotation: body.rotation,
    rowSizes: body.rowSizes,
    colSizes: body.colSizes,
    width: body.colSizes.reduce((sum, value) => sum + value, 0),
    height: body.rowSizes.reduce((sum, value) => sum + value, 0),
    partId: body.partId || null
  };
  summary.digest = digestOf({
    startX: summary.startX,
    startY: summary.startY,
    rotation: summary.rotation,
    rowSizes: summary.rowSizes,
    colSizes: summary.colSizes
  });
  return summary;
}

function parseDeviceName(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    return null;
  }
}

function locateTemplateContext(parsed, page) {
  const failureDetails = [];
  const manual = (code, detail) => failureDetails.push({ code, detail, severity: 'manual' });
  const blocked = (code, detail) => failureDetails.push({ code, detail, severity: 'blocked' });
  const result = {
    templateFound: false,
    failureDetails,
    template: null,
    placement: null,
    pageDocument: null,
    templateDocument: null,
    deviceDocument: null,
    identityConflict: false
  };
  const pages = parsed.documents.filter((doc) => isDocType(doc, 'SCH_PAGE'));
  const pageName = page && page.name || null;
  const pageDocs = pages.filter((doc) => doc.meta && doc.meta.title === pageName);
  if (pageDocs.length !== 1) {
    manual('page-document-not-unique', `SCH_PAGE 文档中名称为 ${pageName || '空'} 的文档数量为 ${pageDocs.length}`);
    return result;
  }
  result.pageDocument = pageDocs[0];
  if (page && page.uuid && result.pageDocument.head.uuid !== page.uuid) {
    blocked('page-uuid-mismatch', `页面 UUID 冲突：实时快照 ${page.uuid}，源文件 ${result.pageDocument.head.uuid}`);
  }
  if (page && page.parentSchematicUuid && result.pageDocument.meta && result.pageDocument.meta.schematic
    && result.pageDocument.meta.schematic !== page.parentSchematicUuid) {
    blocked('schematic-uuid-mismatch', `所属原理图 UUID 冲突：实时快照 ${page.parentSchematicUuid}，源文件 ${result.pageDocument.meta.schematic}`);
  }

  const templateDocs = parsed.documents.filter((doc) => isDocType(doc, 'SYMBOL', 20));
  if (templateDocs.length === 0) {
    manual('template-document-missing', '页面源文件中未找到 docType=20 的标题栏模板文档');
    return result;
  }
  if (templateDocs.length > 1) {
    manual('template-document-duplicate', `页面源文件中存在 ${templateDocs.length} 个 docType=20 标题栏模板文档，无法唯一确定`);
    return result;
  }
  result.templateDocument = templateDocs[0];
  const templateTitle = result.templateDocument.meta && result.templateDocument.meta.title;
  if (typeof templateTitle !== 'string' || !templateTitle) {
    manual('template-title-missing', '标题栏模板文档缺少名称');
    return result;
  }
  result.templateFound = true;

  const tables = result.templateDocument.records.filter((record) => (
    record.header.type === 'TABLE' && isValidTableBody(record.body)
  ));
  if (tables.length === 0) {
    manual('template-table-missing', `模板 ${templateTitle} 中未找到具备有限 startX/startY/rotation 与正行列尺寸的主 TABLE`);
    return result;
  }
  if (tables.length > 1) {
    manual('template-table-ambiguous', `模板 ${templateTitle} 中存在 ${tables.length} 个候选主 TABLE，无法唯一确定标题栏区域`);
    return result;
  }
  const mainTable = tables[0];
  const table = tableSummary(mainTable);

  const partIds = new Set(result.templateDocument.records
    .filter((record) => record.header.type === 'PART')
    .map((record) => record.header.id)
    .filter(Boolean));
  if (mainTable.body.partId) partIds.add(mainTable.body.partId);

  // 设备文档（DEVICE Drawing-Symbol_*）：承载模板页面属性（Width/Height 等）。
  const deviceDocs = parsed.documents.filter((doc) => (
    isDocType(doc, 'DEVICE') && doc.meta && doc.meta.title === templateTitle
  ));
  let deviceDoc = null;
  if (deviceDocs.length === 1) {
    [deviceDoc] = deviceDocs;
  } else if (deviceDocs.length > 1) {
    manual('template-device-duplicate', `模板 ${templateTitle} 对应 ${deviceDocs.length} 个 DEVICE 文档`);
  } else {
    manual('template-device-missing', `未找到模板 ${templateTitle} 的 DEVICE 文档`);
  }
  if (deviceDoc && deviceDoc.meta && deviceDoc.meta.attributes
    && deviceDoc.meta.attributes.Symbol
    && deviceDoc.meta.attributes.Symbol !== result.templateDocument.head.uuid) {
    blocked('template-symbol-uuid-mismatch', `模板 Symbol UUID 冲突：设备属性 ${deviceDoc.meta.attributes.Symbol}，模板文档 ${result.templateDocument.head.uuid}`);
  }
  result.deviceDocument = deviceDoc;

  const placements = result.pageDocument.records.filter((record) => {
    if (record.header.type !== 'COMPONENT' || !record.body || typeof record.body !== 'object') return false;
    const deviceName = parseDeviceName(record.body.attrs && record.body.attrs.DeviceName);
    const byUuid = deviceDoc && deviceName && deviceDoc.head && deviceName.uuid === deviceDoc.head.uuid;
    const byPart = record.body.partId && partIds.has(record.body.partId);
    return Boolean(byUuid || byPart);
  });
  if (placements.length === 0) {
    manual('template-placement-missing', `页面中未找到模板 ${templateTitle} 的放置实例（COMPONENT）`);
    return result;
  }
  if (placements.length > 1) {
    manual('template-placement-duplicate', `页面中模板 ${templateTitle} 的放置实例数量为 ${placements.length}，无法唯一确定`);
    return result;
  }
  const placementRecord = placements[0];
  const placementBody = placementRecord.body;
  if (!isFiniteNumber(placementBody.x) || !isFiniteNumber(placementBody.y) || !isFiniteNumber(placementBody.rotation)) {
    manual('template-placement-invalid', '模板放置实例的 x/y/rotation 不是有限数值');
  }
  if (typeof placementBody.isMirror !== 'boolean') {
    manual('template-placement-invalid', '模板放置实例缺少布尔 isMirror 字段');
  }
  const deviceName = parseDeviceName(placementBody.attrs && placementBody.attrs.DeviceName);
  if (deviceName && deviceDoc && deviceName.name && deviceDoc.meta.title !== deviceName.name) {
    manual('template-name-mismatch', `放置实例名称 ${deviceName.name} 与模板文档名称 ${deviceDoc.meta.title} 不一致`);
  }

  result.template = {
    title: templateTitle,
    documentUuid: result.templateDocument.head.uuid || null,
    documentType: 20,
    symbolUuid: result.templateDocument.meta.source || null,
    deviceUuid: deviceDoc && deviceDoc.head ? deviceDoc.head.uuid || null : null,
    deviceTitle: deviceDoc && deviceDoc.meta ? deviceDoc.meta.title || null : null,
    deviceAttributes: deviceDoc && deviceDoc.meta && deviceDoc.meta.attributes
      ? {
        PageSize: deviceDoc.meta.attributes['Page Size'] || null,
        Width: deviceDoc.meta.attributes.Width || null,
        Height: deviceDoc.meta.attributes.Height || null,
        TitleBlockPosition: deviceDoc.meta.attributes['Title Block Position'] || null,
        Border: deviceDoc.meta.attributes.Border || null
      }
      : null,
    table
  };
  result.placement = {
    componentUuid: placementRecord.header.id || null,
    recordIndex: placementRecord.index,
    partId: placementBody.partId || null,
    deviceName: deviceName ? { uuid: deviceName.uuid || null, name: deviceName.name || null } : null,
    x: placementBody.x,
    y: placementBody.y,
    rotation: placementBody.rotation,
    isMirror: placementBody.isMirror === true
  };
  return result;
}

// ---------- 变换与候选推导 ----------

function rotatePoint(x, y, degrees) {
  const radians = (Number(degrees || 0) * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return {
    x: x * cos - y * sin,
    y: x * sin + y * cos
  };
}

function localTableCorners(table, columnDirection, rowDirection) {
  const sx = columnDirection === 'positive-x' ? 1 : columnDirection === 'negative-x' ? -1 : 0;
  const sy = rowDirection === 'positive-y' ? 1 : rowDirection === 'negative-y' ? -1 : 0;
  if (!sx || !sy) return null;
  const units = [
    [0, 0],
    [table.width, 0],
    [table.width, table.height],
    [0, table.height]
  ];
  return units.map(([u, v]) => {
    const localX = sx * u;
    const localY = sy * v;
    const rotated = rotatePoint(localX, localY, table.rotation);
    return { x: table.startX + rotated.x, y: table.startY + rotated.y };
  });
}

function transformPoints(points, placement, rule, pageBounds) {
  const failures = [];
  const scale = rule && rule.scale !== undefined ? common.finite(rule.scale) : 1;
  if (scale === null || !(scale > 0)) {
    failures.push({ code: 'calibration-scale-invalid', detail: '校准规则 scale 不是正有限数' });
    return { ok: false, failures };
  }
  if (rule.pageAxis && rule.pageAxis !== 'up') {
    failures.push({ code: 'unsupported-page-axis', detail: `未登记的页面 Y 轴约定: ${rule.pageAxis}` });
    return { ok: false, failures };
  }
  const mirror = placement.isMirror === true ? rule.mirrorAxis : null;
  if (placement.isMirror === true && mirror !== 'x' && mirror !== 'y') {
    failures.push({ code: 'calibration-mirror-axis-missing', detail: '模板实例为镜像，但校准规则未登记镜像轴' });
    return { ok: false, failures };
  }
  const placed = points.map((point) => {
    let x = point.x * scale;
    let y = point.y * scale;
    if (mirror === 'x') x = -x;
    if (mirror === 'y') y = -y;
    const rotated = rotatePoint(x, y, placement.rotation);
    return {
      x: placement.x + rotated.x,
      y: placement.y + rotated.y
    };
  });
  const xs = placed.map((point) => point.x);
  const ys = placed.map((point) => point.y);
  const box = boxObject(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
  return {
    ok: true,
    box,
    corners: placed,
    transform: {
      scale,
      columnDirection: rule.columnDirection,
      rowDirection: rule.rowDirection,
      mirrorAxis: mirror,
      pageAxis: rule.pageAxis || 'up',
      templateAxis: rule.templateAxis || 'up',
      tableRotation: placement.tableRotation === undefined ? undefined : placement.tableRotation,
      placement: {
        x: placement.x,
        y: placement.y,
        rotation: placement.rotation,
        isMirror: placement.isMirror === true
      }
    },
    pageBounds: pageBounds || null,
    failures
  };
}

function templateRuleKey(table, placement) {
  return {
    tableDigest: table.digest,
    placementRotation: common.round(placement.rotation, 6),
    placementMirror: placement.isMirror === true
  };
}

function normalizeRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  if (rule.verified !== true) return null;
  if (typeof rule.id !== 'string' || !rule.id) return null;
  if (!rule.transform || typeof rule.transform !== 'object') return null;
  const transform = rule.transform;
  if (!['positive-x', 'negative-x'].includes(transform.columnDirection)) return null;
  if (!['positive-y', 'negative-y'].includes(transform.rowDirection)) return null;
  if (!(common.finite(transform.scale) > 0)) return null;
  if (transform.pageAxis !== 'up') return null;
  if (!rule.referenceBox || !validBox(rule.referenceBox)) return null;
  return {
    id: rule.id,
    templateTitle: rule.templateTitle || null,
    templateDocUuid: rule.templateDocUuid || null,
    tableDigest: rule.tableDigest || null,
    verified: true,
    verifiedBy: rule.verifiedBy || null,
    verifiedAt: rule.verifiedAt || null,
    referenceMethod: rule.referenceMethod || null,
    referenceEvidence: rule.referenceEvidence || null,
    referenceBox: validBox(rule.referenceBox),
    transform: {
      columnDirection: transform.columnDirection,
      rowDirection: transform.rowDirection,
      scale: Number(transform.scale),
      mirrorAxis: transform.mirrorAxis === 'x' || transform.mirrorAxis === 'y' ? transform.mirrorAxis : null,
      pageAxis: transform.pageAxis,
      templateAxis: transform.templateAxis || 'up'
    }
  };
}

const BUILTIN_CALIBRATION_FILE = path.resolve(__dirname, '..', 'references', 'title-block-calibration.json');

function loadCalibrationFile(filePath) {
  const target = filePath ? path.resolve(filePath) : BUILTIN_CALIBRATION_FILE;
  if (!fs.existsSync(target)) {
    return { ok: false, filePath: target, calibration: null, failureReasons: [`校准文件不存在: ${target}`] };
  }
  let json;
  try {
    json = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (error) {
    return { ok: false, filePath: target, calibration: null, failureReasons: [`校准文件 JSON 解析失败: ${String(error && error.message || error)}`] };
  }
  const registry = readCalibrationRegistry(json);
  return { ok: registry.ok, filePath: target, calibration: registry, failureReasons: registry.failureReasons };
}

function loadBuiltinCalibration() {
  const loaded = loadCalibrationFile(BUILTIN_CALIBRATION_FILE);
  return loaded.ok ? loaded : { ok: false, filePath: loaded.filePath, calibration: null, failureReasons: loaded.failureReasons };
}

function readCalibrationRegistry(json) {
  if (!json || typeof json !== 'object') {
    return { ok: false, entries: [], failureReasons: ['校准文件不是 JSON 对象'] };
  }
  if (json.schema !== TITLE_BLOCK_CALIBRATION_SCHEMA) {
    return { ok: false, entries: [], failureReasons: [`校准文件 schema 不匹配: ${json.schema || '缺失'}`] };
  }
  const rawEntries = Array.isArray(json.entries) ? json.entries : [];
  const entries = [];
  const failures = [];
  for (const entry of rawEntries) {
    const normalized = normalizeRule(entry);
    if (!normalized) {
      failures.push(`校准条目非法或未验证: ${(entry && entry.id) || '未命名'}`);
      continue;
    }
    entries.push(normalized);
  }
  return { ok: failures.length === 0, entries, failureReasons: failures };
}

function matchCalibration(calibration, template, placement) {
  const entries = calibration && Array.isArray(calibration.entries) ? calibration.entries : [];
  const matches = entries.filter((entry) => (
    (!entry.templateTitle || entry.templateTitle === template.title)
    && (!entry.templateDocUuid || entry.templateDocUuid === template.documentUuid)
    && (!entry.tableDigest || entry.tableDigest === template.table.digest)
  ));
  if (matches.length === 1) return { matched: matches[0], ambiguousCount: 0 };
  if (matches.length > 1) return { matched: null, ambiguousCount: matches.length };
  return { matched: null, ambiguousCount: 0 };
}

// 候选与页面边界的偏差证据（mm）：负值表示越界量，0 表示贴界。
function candidateDeviation(box, pageBounds) {
  if (!box || !pageBounds) return null;
  return {
    left: common.round(box.minX - pageBounds.minX, 3),
    top: common.round(box.minY - pageBounds.minY, 3),
    right: common.round(pageBounds.maxX - box.maxX, 3),
    bottom: common.round(pageBounds.maxY - box.maxY, 3)
  };
}

function enumerateCandidates(table, placement, pageBounds) {
  const candidates = [];
  for (const columnDirection of ['positive-x', 'negative-x']) {
    for (const rowDirection of ['positive-y', 'negative-y']) {
      const corners = localTableCorners(table, columnDirection, rowDirection);
      if (!corners) continue;
      const applied = transformPoints(corners, placement, {
        scale: 1,
        columnDirection,
        rowDirection,
        mirrorAxis: 'x',
        pageAxis: 'up'
      }, pageBounds);
      if (!applied.ok) continue;
      candidates.push({
        convention: `${columnDirection}/${rowDirection}`,
        box: applied.box,
        insidePage: boxInsideBounds(applied.box, pageBounds, PAGE_BOUNDS_TOLERANCE_MM),
        deviation: candidateDeviation(applied.box, pageBounds),
        corners: applied.corners,
        note: '候选证据：行列方向约定；由调用方大模型依据页面内外/偏差自主选定，脚本不择优'
      });
    }
  }
  return candidates;
}

// ---------- 内嵌模板推导（证据 + 可选的校准后正式结果） ----------

function deriveEmbeddedTemplateGeometry(page, context) {
  const ctx = context || {};
  const failureDetails = [];
  const manual = (code, detail) => failureDetails.push({ code, detail, severity: 'manual' });
  const blocked = (code, detail) => failureDetails.push({ code, detail, severity: 'blocked' });
  const base = {
    attempted: false,
    status: 'manual',
    source: 'embedded-template-geometry',
    reliable: false,
    confidence: 'uncalibrated-evidence-only',
    candidateTitleBlockBox: null,
    candidateTitleBlockBoxes: [],
    templateFound: false,
    template: null,
    placement: null,
    pageIdentity: null,
    derivationDetail: null,
    calibration: null,
    failureDetails,
    failureReasons: []
  };
  const pageBounds = validBox(page && page.geometry);
  if (!pageBounds) {
    manual('page-bounds-missing', '实时快照未提供有效的页面几何（Width/Height）');
    return finalizeEmbedded(base);
  }
  const schematicName = page && page.schematicName ? String(page.schematicName) : null;
  const pageName = page && page.name ? String(page.name) : null;
  const projectRoot = ctx.projectRoot ? path.resolve(ctx.projectRoot) : null;
  if (!projectRoot || !schematicName || !pageName) {
    manual('page-source-unresolved', '缺少工程根目录、原理图名或页面名，无法定位页面源文件');
    return finalizeEmbedded(base);
  }
  const relativeSource = ['sch', schematicName, `${pageName}.esch2`].join('/');
  const absoluteSource = path.resolve(projectRoot, relativeSource);
  const relCheck = path.relative(projectRoot, absoluteSource);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    manual('page-source-outside-project', `页面源文件路径越出工程目录: ${relativeSource}`);
    return finalizeEmbedded(base);
  }
  // 2027-01-01：词法校验通过后按真实路径再校验一次，防止把 sch 目录做成 junction/符号链接读到工程外。
  if (fs.existsSync(absoluteSource)) {
    try {
      const realRoot = fs.realpathSync(projectRoot);
      const realTarget = fs.realpathSync(absoluteSource);
      const realRel = path.relative(realRoot, realTarget);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        manual('page-source-outside-project', `页面源文件真实路径越出工程目录: ${relativeSource}`);
        return finalizeEmbedded(base);
      }
    } catch (error) {
      manual('page-source-unreadable', `页面源文件真实路径解析失败: ${String(error && error.message || error)}`);
      return finalizeEmbedded(base);
    }
  }
  base.pageIdentity = {
    schematicName,
    pageName,
    pageKey: page.uuid || `${schematicName}/${pageName}`,
    pageUuid: page.uuid || null,
    sourceFile: relativeSource,
    sourceAbsolutePath: absoluteSource,
    sourceExists: false,
    sourceSha256: null,
    sourceSize: null,
    sourceMtimeMs: null
  };
  if (!fs.existsSync(absoluteSource) || !fs.statSync(absoluteSource).isFile()) {
    manual('page-source-missing', `页面源文件不存在: ${relativeSource}`);
    return finalizeEmbedded(base);
  }
  let identity;
  try {
    identity = fileIdentity(absoluteSource);
  } catch (error) {
    manual('page-source-unreadable', `页面源文件读取失败: ${String(error && error.message || error)}`);
    return finalizeEmbedded(base);
  }
  base.pageIdentity.sourceExists = true;
  base.pageIdentity.sourceSha256 = identity.sha256;
  base.pageIdentity.sourceSize = identity.size;
  base.pageIdentity.sourceMtimeMs = identity.mtimeMs;
  if (!identity.stable) {
    blocked('page-source-changed-during-read', '读取页面源文件前后大小或修改时间发生变化');
    return finalizeEmbedded(base);
  }
  base.attempted = true;
  let parsed;
  try {
    parsed = parseEsch2RecordStream(fs.readFileSync(absoluteSource));
  } catch (error) {
    blocked('page-source-unreadable', `页面源文件解析读取失败: ${String(error && error.message || error)}`);
    return finalizeEmbedded(base);
  }
  if (!parsed.ok) {
    for (const item of parsed.failureReasons) blocked(item.code, item.detail || item.code);
    return finalizeEmbedded(base);
  }
  const located = locateTemplateContext(parsed, page);
  for (const item of located.failureDetails) {
    if (item.severity === 'blocked') blocked(item.code, item.detail);
    else manual(item.code, item.detail);
  }
  base.templateFound = Boolean(located.templateFound && located.templateDocument);
  if (located.template) {
    base.template = located.template;
  } else if (located.templateDocument) {
    base.template = {
      title: located.templateDocument.meta && located.templateDocument.meta.title || null,
      documentUuid: located.templateDocument.head.uuid || null,
      documentType: 20,
      deviceUuid: located.deviceDocument && located.deviceDocument.head ? located.deviceDocument.head.uuid || null : null,
      table: null
    };
  }
  base.placement = located.placement;
  const hasBlocked = failureDetails.some((item) => item.severity === 'blocked');
  if (hasBlocked) return finalizeEmbedded(base);
  if (!located.template || !located.placement) return finalizeEmbedded(base);

  // 页面边界与设备属性 Width/Height 交叉校验（防止读取到错误页面尺寸）。
  const attrs = located.template.deviceAttributes;
  if (attrs && (attrs.Width || attrs.Height)) {
    const attrWidth = common.finite(attrs.Width);
    const attrHeight = common.finite(attrs.Height);
    if (attrWidth !== null && attrHeight !== null) {
      const tolX = Math.max(PAGE_BOUNDS_TOLERANCE_MM, PAGE_BOUNDS_RELATIVE_TOLERANCE * pageBounds.width);
      const tolY = Math.max(PAGE_BOUNDS_TOLERANCE_MM, PAGE_BOUNDS_RELATIVE_TOLERANCE * pageBounds.height);
      if (Math.abs(attrWidth - pageBounds.width) > tolX || Math.abs(attrHeight - pageBounds.height) > tolY) {
        manual('page-bounds-mismatch', `页面边界冲突：快照 ${pageBounds.width}×${pageBounds.height}，模板设备属性 ${attrWidth}×${attrHeight}`);
      }
    }
  }

  // 候选推导：枚举行列方向约定并附页面内外/偏差证据；歧义不硬阻塞，交给调用方大模型选定。
  const candidates = enumerateCandidates(located.template.table, located.placement, pageBounds);
  base.candidateTitleBlockBoxes = candidates;
  const insideCandidates = candidates.filter((item) => item.insidePage);
  base.derivationDetail = {
    parserVersion: PARSER_VERSION,
    sourceRecordIndex: located.template.table.recordIndex,
    sourceTable: located.template.table,
    placedComponentIndex: located.placement.recordIndex,
    candidateConventions: candidates,
    insidePageCandidateCount: insideCandidates.length,
    ambiguous: insideCandidates.length !== 1
  };

  // 大模型自主选定候选（context.modelSelectedConvention）：
  // 仅当脚本侧全部结构硬校验通过（模板唯一/放置唯一/页面内/容差）且选定约定存在于候选集合时，
  // 才输出 ready（model-selected-candidate），reliable=true，confidence=model-decision。
  const modelConvention = typeof ctx.modelSelectedConvention === 'string' ? ctx.modelSelectedConvention : null;
  if (modelConvention) {
    const chosen = candidates.find((item) => item.convention === modelConvention);
    if (!chosen) {
      manual('model-selection-not-a-candidate', `大模型选定的约定 ${modelConvention} 不在候选集合 [${candidates.map((c) => c.convention).join(', ')}]`);
      return finalizeEmbedded(base);
    }
    if (!chosen.insidePage) {
      manual('model-selection-outside-page', `大模型选定的约定 ${modelConvention} 对应 BBox ${formatBox(chosen.box)} 越出页面边界 ${formatBox(pageBounds)}`);
      return finalizeEmbedded(base);
    }
    base.candidateTitleBlockBox = chosen.box;
    base.box = chosen.box;
    base.status = 'ready';
    base.source = 'model-selected-candidate';
    base.reliable = true;
    base.confidence = 'model-decision';
    base.derivationDetail.modelSelectedConvention = chosen.convention;
    base.derivationDetail.modelSelectedBox = chosen.box;
    base.derivationDetail.modelSelectedDeviation = chosen.deviation;
    return finalizeEmbedded(base);
  }

  // 校准规则匹配与正式推导。
  const calibration = ctx.calibration || null;
  const match = matchCalibration(calibration, located.template, located.placement);
  if (match.ambiguousCount > 1) {
    manual('calibration-ambiguous', `校准文件中存在 ${match.ambiguousCount} 条匹配当前模板的已登记规则`);
    return finalizeEmbedded(base);
  }
  if (!match.matched) {
    // 未校准且大模型未选定：输出全部候选证据（不再硬阻塞为不可用），由调用方大模型下一轮选定。
    manual('template-uncalibrated', `未找到已验证的黄金夹具校准规则；已输出 ${candidates.length} 个候选（${insideCandidates.length} 个页面内），交由调用方大模型依据证据自主选定 modelSelectedConvention`);
    if (insideCandidates.length >= 1) {
      base.candidateTitleBlockBox = insideCandidates[0].box;
    }
    return finalizeEmbedded(base);
  }
  const rule = match.matched;
  const corners = localTableCorners(located.template.table, rule.transform.columnDirection, rule.transform.rowDirection);
  if (!corners) {
    manual('calibration-rule-invalid', '校准规则的行列方向非法');
    return finalizeEmbedded(base);
  }
  const applied = transformPoints(corners, {
    x: located.placement.x,
    y: located.placement.y,
    rotation: located.placement.rotation,
    isMirror: located.placement.isMirror
  }, rule.transform, pageBounds);
  if (!applied.ok) {
    for (const item of applied.failures) manual(item.code, item.detail);
    base.calibration = { matchedEntryId: rule.id, verified: true, applied: false };
    return finalizeEmbedded(base);
  }
  base.calibration = {
    matchedEntryId: rule.id,
    verified: true,
    verifiedBy: rule.verifiedBy,
    verifiedAt: rule.verifiedAt,
    referenceMethod: rule.referenceMethod,
    referenceBox: rule.referenceBox,
    transform: rule.transform,
    applied: true
  };
  if (!validBox(applied.box)) {
    manual('derived-box-degenerate', '校准推导得到的标题栏 BBox 退化或非有限');
    return finalizeEmbedded(base);
  }
  if (!boxInsideBounds(applied.box, pageBounds, PAGE_BOUNDS_TOLERANCE_MM)) {
    manual('derived-box-outside-page', `校准推导得到的标题栏 BBox ${formatBox(applied.box)} 越出页面边界 ${formatBox(pageBounds)}`);
    return finalizeEmbedded(base);
  }
  if (!boxesClose(applied.box, rule.referenceBox, pageBounds)) {
    manual('derived-box-reference-mismatch', `推导 BBox ${formatBox(applied.box)} 与黄金夹具参考 BBox ${formatBox(rule.referenceBox)} 超出容差`);
    return finalizeEmbedded(base);
  }
  if (failureDetails.length) return finalizeEmbedded(base);

  base.status = 'ready';
  base.reliable = true;
  base.confidence = 'calibrated';
  base.candidateTitleBlockBox = applied.box;
  base.box = applied.box;
  base.derivationDetail.appliedTransform = applied.transform;
  base.derivationDetail.corners = applied.corners;
  base.derivationDetail.outputBox = applied.box;
  return finalizeEmbedded(base);
}

function finalizeEmbedded(base) {
  const reasons = [];
  for (const item of base.failureDetails) {
    if (!reasons.includes(item.code)) reasons.push(item.code);
  }
  const status = base.failureDetails.some((item) => item.severity === 'blocked')
    ? 'blocked'
    : (base.status === 'ready' && base.failureDetails.length === 0 ? 'ready' : 'manual');
  base.status = status;
  base.reliable = status === 'ready' && base.reliable === true;
  if (!base.reliable) {
    base.box = null;
  }
  if (status !== 'ready') base.confidence = status === 'blocked' ? base.confidence : 'uncalibrated-evidence-only';
  base.failureReasons = reasons;
  return base;
}

// ---------- 显式人工 BBox ----------

function normalizeExplicitRecords(json) {
  if (!json || typeof json !== 'object') return { ok: false, records: [], error: '显式标题栏几何文件不是 JSON 对象' };
  if (Array.isArray(json.records)) {
    return {
      ok: true,
      defaults: { schema: json.schema, unit: json.unit },
      records: json.records.filter((item) => item && typeof item === 'object')
    };
  }
  if (typeof json.schema === 'string') {
    return { ok: true, defaults: {}, records: [json] };
  }
  return { ok: false, records: [], error: '显式标题栏几何文件缺少 schema 或 records 数组' };
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = value.replace(/\\/g, '/').trim();
  if (!normalized) return null;
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/') || path.isAbsolute(normalized)) return null;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..' || segment === '')) return null;
  return segments.join('/');
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function validIsoTime(value) {
  const text = nonEmptyText(value);
  if (!text) return null;
  const time = Date.parse(text);
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString();
}

function validateExplicitRecord(record, defaults, context) {
  const ctx = context || {};
  const failureDetails = [];
  const fail = (code, detail) => failureDetails.push({ code, detail });
  const schema = record.schema || defaults.schema;
  const unit = record.unit || defaults.unit;
  const page = ctx.page || {};
  const pageBounds = validBox(page.geometry);
  const pageIdentity = ctx.pageIdentity || {};

  if (schema !== EXPLICIT_TITLE_BLOCK_SCHEMA) fail('explicit-schema-mismatch', `schema 必须为 ${EXPLICIT_TITLE_BLOCK_SCHEMA}，实际 ${schema || '缺失'}`);
  if (unit !== 'mm') fail('explicit-unit-mismatch', `unit 必须为 mm，实际 ${unit || '缺失'}`);

  const projectId = nonEmptyText(record.projectId);
  if (!projectId) fail('explicit-project-id-missing', '缺少 projectId');
  else if (ctx.projectId && projectId !== String(ctx.projectId)) fail('explicit-project-id-mismatch', `projectId 不匹配：记录 ${projectId}，当前工程 ${ctx.projectId}`);

  const projectName = nonEmptyText(record.projectName);
  if (!projectName) fail('explicit-project-name-missing', '缺少 projectName');
  else if (ctx.projectName && projectName !== String(ctx.projectName)) fail('explicit-project-name-mismatch', `projectName 不匹配：记录 ${projectName}，当前工程 ${ctx.projectName}`);

  const schematicName = nonEmptyText(record.schematicName);
  const pageName = nonEmptyText(record.pageName);
  const pageKey = nonEmptyText(record.pageKey);
  if (!schematicName || schematicName !== page.schematicName) fail('explicit-page-mismatch', `schematicName 不匹配：记录 ${schematicName || '缺失'}，当前 ${page.schematicName || '缺失'}`);
  if (!pageName || pageName !== page.name) fail('explicit-page-mismatch', `pageName 不匹配：记录 ${pageName || '缺失'}，当前 ${page.name || '缺失'}`);
  const expectedPageKey = page.uuid || `${page.schematicName || ''}/${page.name || ''}`;
  if (!pageKey || pageKey !== expectedPageKey) fail('explicit-page-key-mismatch', `pageKey 不匹配：记录 ${pageKey || '缺失'}，当前 ${expectedPageKey}`);

  // 源文件与 SHA-256 绑定。
  const expectedSource = pageIdentity.sourceFile || null;
  const sourceFile = safeRelativePath(record.sourceFile);
  if (!sourceFile) fail('explicit-source-path-invalid', 'sourceFile 必须是工程内规范相对路径（禁止绝对路径与 ..）');
  else if (expectedSource && sourceFile !== expectedSource) fail('explicit-source-mismatch', `sourceFile 不匹配：记录 ${sourceFile}，实际页面源文件 ${expectedSource}`);
  const sourceSha256 = nonEmptyText(record.sourceSha256);
  if (!sourceSha256 || !/^[0-9a-fA-F]{64}$/.test(sourceSha256)) fail('explicit-source-sha-missing', '缺少合法的 sourceSha256');
  else if (pageIdentity.sourceSha256 && sourceSha256.toLowerCase() !== String(pageIdentity.sourceSha256).toLowerCase()) {
    fail('explicit-source-hash-mismatch', `页面源文件 SHA-256 已变化：记录 ${sourceSha256.slice(0, 12)}…，当前 ${String(pageIdentity.sourceSha256).slice(0, 12)}…`);
  }

  const bounds = record.pageBounds;
  if (!bounds || typeof bounds !== 'object') fail('explicit-page-bounds-missing', '缺少 pageBounds');
  else if (!pageBounds) fail('page-bounds-missing', '实时快照缺少页面几何，无法校验 pageBounds');
  else {
    const values = ['minX', 'minY', 'maxX', 'maxY'].map((key) => common.finite(bounds[key]));
    if (values.some((value) => value === null)) fail('explicit-page-bounds-invalid', 'pageBounds 含非有限数值');
    else if (Math.abs(values[0] - pageBounds.minX) > 1e-6 || Math.abs(values[1] - pageBounds.minY) > 1e-6
      || Math.abs(values[2] - pageBounds.maxX) > 1e-6 || Math.abs(values[3] - pageBounds.maxY) > 1e-6) {
      fail('explicit-page-bounds-mismatch', `pageBounds 与当前页面几何 ${formatBox(pageBounds)} 不一致`);
    }
  }

  const box = validBox(record.titleBlockBox);
  if (!box) fail('explicit-box-invalid', 'titleBlockBox 缺失、退化或含非有限数值');
  else if (pageBounds && !boxInsideBounds(box, pageBounds, 0)) {
    fail('explicit-box-outside-page', `titleBlockBox ${formatBox(box)} 越出页面边界 ${formatBox(pageBounds)}`);
  }

  if (page.showTitleBlock !== true) {
    fail('explicit-conflicts-show-title-block-false', '当前页面 showTitleBlock=false，拒绝显式标题栏 BBox');
  }

  const method = nonEmptyText(record.method);
  const coordinateBasis = nonEmptyText(record.coordinateBasis || record.basis);
  const confirmedBy = nonEmptyText(record.confirmedBy);
  const reason = nonEmptyText(record.reason);
  const confirmedAt = validIsoTime(record.confirmedAt);
  if (!method) fail('explicit-metadata-missing', '缺少 method（坐标依据/确认方法）');
  if (!coordinateBasis) fail('explicit-metadata-missing', '缺少 coordinateBasis（坐标依据说明）');
  if (!confirmedBy) fail('explicit-metadata-missing', '缺少 confirmedBy（确认人）');
  if (!confirmedAt) fail('explicit-metadata-missing', '缺少合法 ISO-8601 confirmedAt（确认时间）');
  if (!reason) fail('explicit-metadata-missing', '缺少 reason（确认原因）');

  const evidenceRaw = nonEmptyText(record.evidenceFile);
  let evidence = null;
  if (!evidenceRaw) {
    fail('explicit-evidence-missing', '缺少 evidenceFile（证据文件）');
  } else {
    const baseDir = ctx.explicitFileDir ? path.resolve(ctx.explicitFileDir) : null;
    const resolved = path.isAbsolute(evidenceRaw) ? path.resolve(evidenceRaw) : path.resolve(baseDir || process.cwd(), evidenceRaw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      fail('explicit-evidence-missing', `证据文件不存在: ${evidenceRaw}`);
    } else {
      try {
        const evidenceIdentity = fileIdentity(resolved);
        evidence = {
          declared: evidenceRaw,
          resolvedPath: resolved,
          size: evidenceIdentity.size,
          sha256: evidenceIdentity.sha256,
          mtimeMs: evidenceIdentity.mtimeMs
        };
      } catch (error) {
        fail('explicit-evidence-unreadable', `证据文件读取失败: ${String(error && error.message || error)}`);
      }
    }
  }

  const result = {
    ok: failureDetails.length === 0,
    validationStatus: failureDetails.length === 0 ? 'ready' : 'blocked',
    source: 'explicit-page-box',
    confidence: 'explicit-confirmed',
    box: failureDetails.length === 0 && box ? box : null,
    declaredBox: box,
    metadata: {
      method,
      coordinateBasis,
      confirmedBy,
      confirmedAt,
      reason
    },
    evidence,
    pageIdentity: {
      schematicName: page.schematicName || null,
      pageName: page.name || null,
      pageKey: expectedPageKey,
      sourceFile: expectedSource,
      sourceSha256: pageIdentity.sourceSha256 || null
    },
    failureDetails,
    failureReasons: [...new Set(failureDetails.map((item) => item.code))]
  };
  return result;
}

function validateExplicitTitleBlockGeometry(filePath, json, context) {
  const normalized = normalizeExplicitRecords(json);
  if (!normalized.ok) {
    return {
      ok: false,
      filePath: path.resolve(filePath),
      records: [],
      failureReasons: ['explicit-file-invalid'],
      error: normalized.error
    };
  }
  const ctx = Object.assign({}, context || {}, { explicitFileDir: path.dirname(path.resolve(filePath)) });
  const results = normalized.records.map((record) => validateExplicitRecord(record, normalized.defaults, ctx));
  return {
    ok: true,
    filePath: path.resolve(filePath),
    records: results,
    failures: results.filter((item) => !item.ok)
  };
}

// ---------- 页面综合判定 ----------

function classifyPageTitleBlock(page, context) {
  const ctx = context || {};
  const pageBounds = validBox(page && page.geometry);
  const compatibility = (result) => {
    const box = result.reliable === true ? validBox(result.titleBlockBox) : null;
    const derivation = result.derivationText || '';
    const out = Object.assign({}, result, {
      schema: TITLE_BLOCK_GEOMETRY_SCHEMA,
      box: box || null,
      source: result.source || 'unresolved',
      reliable: result.reliable === true && Boolean(box),
      derivation
    });
    delete out.derivationText;
    return out;
  };

  // 1. 内嵌推导证据（无论是否启用都采集，便于报告展示证据链）。
  const embedded = deriveEmbeddedTemplateGeometry(page, {
    projectRoot: ctx.projectRoot,
    calibration: ctx.calibration || null,
    modelSelectedConvention: ctx.modelSelectedConvention || null
  });

  const explicitRecords = ctx.explicitRecords || [];
  const pageKey = page && page.uuid || `${page && page.schematicName || ''}/${page && page.name || ''}`;
  const matchingExplicit = explicitRecords.filter((record) => {
    const samePageKey = nonEmptyText(record.pageKey) === pageKey;
    const sameName = record.schematicName === (page && page.schematicName) && record.pageName === (page && page.name);
    return samePageKey || sameName;
  });

  const buildResult = (fields) => {
    const result = {
      schema: TITLE_BLOCK_GEOMETRY_SCHEMA,
      status: fields.status,
      source: fields.source,
      reliable: fields.reliable === true,
      confidence: fields.confidence,
      pageIdentity: embedded.pageIdentity || {
        schematicName: page && page.schematicName || null,
        pageName: page && page.name || null,
        pageKey,
        pageUuid: page && page.uuid || null,
        sourceFile: null,
        sourceSha256: null,
        sourceExists: false
      },
      pageBounds: pageBounds ? Object.assign({}, pageBounds, { unit: 'mm' }) : null,
      sheetFrameBox: null,
      titleBlockBox: fields.box || null,
      candidateTitleBlockBox: embedded.candidateTitleBlockBox || null,
      candidateTitleBlockBoxes: embedded.candidateTitleBlockBoxes || [],
      template: embedded.template || null,
      placement: embedded.placement || null,
      embeddedDerivation: {
        status: embedded.status,
        confidence: embedded.confidence,
        source: embedded.source,
        failureReasons: embedded.failureReasons,
        derivationDetail: embedded.derivationDetail,
        calibration: embedded.calibration
      },
      explicit: fields.explicit || null,
      failureReasons: fields.failureReasons || [],
      failureDetails: fields.failureDetails || [],
      derivationText: fields.derivationText || '',
      parserVersion: PARSER_VERSION
    };
    result.evidenceDigest = digestOf({
      pageIdentity: result.pageIdentity,
      pageBounds: result.pageBounds,
      status: result.status,
      source: result.source,
      reliable: result.reliable,
      titleBlockBox: result.titleBlockBox,
      candidateTitleBlockBox: result.candidateTitleBlockBox,
      template: result.template,
      placement: result.placement,
      explicit: result.explicit ? {
        metadata: result.explicit.metadata,
        evidence: result.explicit.evidence,
        failureReasons: result.explicit.failureReasons
      } : null,
      embedded: result.embeddedDerivation,
      failureReasons: result.failureReasons
    });
    return compatibility(result);
  };

  // 2. 页面未启用标题栏。
  if (!page || page.showTitleBlock !== true) {
    if (matchingExplicit.length) {
      const explicit = matchingExplicit[0];
      const validation = validateExplicitRecord(explicit, {}, {
        page,
        pageIdentity: embedded.pageIdentity || {},
        projectId: ctx.projectId,
        projectName: ctx.projectName,
        explicitFileDir: ctx.explicitFileDir
      });
      return buildResult({
        status: 'blocked',
        source: 'explicit-page-box',
        reliable: false,
        confidence: 'explicit-confirmed',
        explicit: validation,
        failureReasons: [...new Set(['explicit-conflicts-show-title-block-false', ...(validation.failureReasons || [])])],
        failureDetails: validation.failureDetails,
        derivationText: '页面 showTitleBlock=false，显式标题栏 BBox 被拒绝。'
      });
    }
    if (embedded.templateFound || embedded.template) {
      return buildResult({
        status: 'manual',
        source: 'unresolved',
        reliable: false,
        confidence: 'uncalibrated-evidence-only',
        failureReasons: ['title-block-disabled-but-template-present'],
        failureDetails: [{ code: 'title-block-disabled-but-template-present', detail: '页面 showTitleBlock=false，但源文件中存在标题栏模板放置实例，需人工确认。', severity: 'manual' }],
        derivationText: '页面 showTitleBlock=false，但源文件中检测到标题栏模板实例，不能判为 not_applicable，需人工确认。'
      });
    }
    return buildResult({
      status: 'not_applicable',
      source: 'not_applicable',
      reliable: false,
      confidence: 'not-applicable',
      failureReasons: [],
      failureDetails: [],
      derivationText: '页面 showTitleBlock=false 且源文件中不存在标题栏模板，标题栏避让不适用。'
    });
  }

  // 3. 自动解析成功优先于人工显式 BBox。
  //    ready 来源含三类：已校准推导、大模型自主选定候选。均不再强制 enableTemplateDerivation。
  if (embedded.status === 'ready' && embedded.reliable === true) {
    const box = embedded.box;
    const isModelSelected = embedded.source === 'model-selected-candidate';
    const confidence = isModelSelected ? 'model-decision' : (embedded.confidence === 'calibrated' ? 'calibrated' : embedded.confidence);
    const derivationText = isModelSelected
      ? `内嵌模板 ${embedded.template.title}（文档 ${embedded.template.documentUuid}）主 TABLE ${embedded.template.table.recordId} 由调用方大模型依据候选证据自主选定约定 ${embedded.derivationDetail && embedded.derivationDetail.modelSelectedConvention}，输出标题栏 BBox ${formatBox(box)}；脚本侧结构硬校验（页源指纹/模板唯一/放置唯一/页面内/容差 0.5mm）全部通过。`
      : `内嵌模板 ${embedded.template.title}（文档 ${embedded.template.documentUuid}）主 TABLE ${embedded.template.table.recordId} 经已校准规则 ${embedded.calibration && embedded.calibration.matchedEntryId} 推导标题栏 BBox ${formatBox(box)}，已通过页面边界/参考 BBox/源指纹校验。`;
    return buildResult({
      status: 'ready',
      source: embedded.source,
      reliable: true,
      confidence,
      box,
      failureReasons: matchingExplicit.length ? ['explicit-ignored-auto-derivation-ready'] : [],
      failureDetails: matchingExplicit.length
        ? [{ code: 'explicit-ignored-auto-derivation-ready', detail: '内嵌模板已输出可靠几何，显式 BBox 不覆盖自动解析结果', severity: 'info' }]
        : [],
      explicit: matchingExplicit.length ? { ignored: true, reason: 'auto-derivation-ready' } : null,
      derivationText
    });
  }

  // 4. 人工显式 BBox 兜底。
  if (matchingExplicit.length > 1) {
    const validation = validateExplicitRecord(matchingExplicit[0], {}, {
      page,
      pageIdentity: embedded.pageIdentity || {},
      projectId: ctx.projectId,
      projectName: ctx.projectName,
      explicitFileDir: ctx.explicitFileDir
    });
    return buildResult({
      status: 'blocked',
      source: 'explicit-page-box',
      reliable: false,
      confidence: 'explicit-confirmed',
      explicit: validation,
      failureReasons: ['explicit-duplicate-record'],
      failureDetails: [{ code: 'explicit-duplicate-record', detail: `显式 BBox 文件对页面 ${pageKey} 存在 ${matchingExplicit.length} 条记录`, severity: 'blocked' }],
      derivationText: '显式标题栏几何文件对同一页面存在多条记录，判定 blocked。'
    });
  }
  if (matchingExplicit.length === 1) {
    const validation = validateExplicitRecord(matchingExplicit[0], ctx.explicitDefaults || {}, {
      page,
      pageIdentity: embedded.pageIdentity || {},
      projectId: ctx.projectId,
      projectName: ctx.projectName,
      explicitFileDir: ctx.explicitFileDir
    });
    if (validation.ok && validation.box) {
      return buildResult({
        status: 'ready',
        source: 'explicit-page-box',
        reliable: true,
        confidence: 'explicit-confirmed',
        box: validation.box,
        explicit: validation,
        failureReasons: [],
        failureDetails: [],
        derivationText: `显式人工确认 BBox ${formatBox(validation.box)}（method=${validation.metadata.method}，confirmedBy=${validation.metadata.confirmedBy}，confirmedAt=${validation.metadata.confirmedAt}，源文件 SHA-256 已绑定，证据文件已核验）。`
      });
    }
    return buildResult({
      status: 'blocked',
      source: 'explicit-page-box',
      reliable: false,
      confidence: 'explicit-confirmed',
      explicit: validation,
      failureReasons: validation.failureReasons,
      failureDetails: validation.failureDetails,
      derivationText: `显式人工 BBox 校验失败并已失效：${(validation.failureReasons || []).join('、') || '未提供原因'}；不得沿用旧 BBox，需重新确认。`
    });
  }

  // 5. 仅内嵌模板证据：默认 manual（未校准）或 blocked。
  if (embedded.status === 'ready' && ctx.enableTemplateDerivation !== true) {
    return buildResult({
      status: 'manual',
      source: 'embedded-template-geometry',
      reliable: false,
      confidence: 'uncalibrated-evidence-only',
      failureReasons: ['template-derivation-not-enabled'],
      failureDetails: [{ code: 'template-derivation-not-enabled', detail: '内嵌模板解析已命中校准规则，但未通过 --title-block-template-derivation 显式启用', severity: 'manual' }],
      derivationText: `内嵌模板 ${embedded.template.title} 已对上校准规则但未显式启用（--title-block-template-derivation），保持 manual。`
    });
  }
  const detailText = embedded.failureDetails.length
    ? embedded.failureDetails.map((item) => item.detail).join('；')
    : '内嵌模板推导未产出可靠结果';
  return buildResult({
    status: embedded.status === 'blocked' ? 'blocked' : 'manual',
    source: embedded.status === 'blocked' ? 'embedded-template-geometry' : 'unresolved',
    reliable: false,
    confidence: 'uncalibrated-evidence-only',
    failureReasons: embedded.failureReasons && embedded.failureReasons.length ? embedded.failureReasons : ['title-block-unresolved'],
    failureDetails: embedded.failureDetails && embedded.failureDetails.length
      ? embedded.failureDetails
      : [{ code: 'title-block-unresolved', detail: '缺少可靠标题栏几何证据', severity: 'manual' }],
    derivationText: detailText
  });
}

// 受控修改保存后：显式 BBox 绑定的生成时源哈希会因本次矩形/文本写入而变化。
// 仅当保存前后页面身份、页面边界、模板文档 UUID、主 TABLE 摘要与放置变换完全一致时，
// 才允许沿用生成时已校验的显式 BBox，并在证据中明示血缘与前后指纹，不静默沿用。
function carryValidatedGeometryAcrossSave(beforePage, afterPage) {
  const beforeGeometry = beforePage && beforePage.titleBlockGeometry;
  const afterGeometry = afterPage && afterPage.titleBlockGeometry;
  if (!beforeGeometry || !afterGeometry) return false;
  if (beforeGeometry.reliable !== true || beforeGeometry.status !== 'ready') return false;
  if (afterGeometry.status !== 'blocked') return false;
  const reasons = afterGeometry.failureReasons || [];
  if (reasons.length !== 1 || reasons[0] !== 'explicit-source-hash-mismatch') return false;
  if (!beforePage.schematicName || beforePage.schematicName !== afterPage.schematicName) return false;
  if (!beforePage.name || beforePage.name !== afterPage.name) return false;
  if (!beforePage.uuid || beforePage.uuid !== afterPage.uuid) return false;
  if (beforePage.showTitleBlock !== true || afterPage.showTitleBlock !== true) return false;
  const beforeBounds = validBox(beforePage.geometry);
  const afterBounds = validBox(afterPage.geometry);
  if (!beforeBounds || !afterBounds) return false;
  if (Math.abs(beforeBounds.minX - afterBounds.minX) > 1e-6 || Math.abs(beforeBounds.minY - afterBounds.minY) > 1e-6
    || Math.abs(beforeBounds.maxX - afterBounds.maxX) > 1e-6 || Math.abs(beforeBounds.maxY - afterBounds.maxY) > 1e-6) return false;
  const beforeTemplate = beforeGeometry.template || {};
  const afterTemplate = afterGeometry.template || {};
  if (!beforeTemplate.documentUuid || beforeTemplate.documentUuid !== afterTemplate.documentUuid) return false;
  if (!beforeTemplate.table || !afterTemplate.table || beforeTemplate.table.digest !== afterTemplate.table.digest) return false;
  const beforePlacement = beforeGeometry.placement || {};
  const afterPlacement = afterGeometry.placement || {};
  if (!beforePlacement.componentUuid || beforePlacement.componentUuid !== afterPlacement.componentUuid) return false;
  if (beforePlacement.x !== afterPlacement.x || beforePlacement.y !== afterPlacement.y
    || beforePlacement.rotation !== afterPlacement.rotation
    || (beforePlacement.isMirror === true) !== (afterPlacement.isMirror === true)) return false;
  const box = validBox(beforeGeometry.titleBlockBox);
  if (!box) return false;
  const lineage = {
    carriedFrom: 'before-snapshot',
    reason: '保存后页面源哈希因本次受控修改（添加/删除矩形与文本）发生变化；页面身份、页面边界、模板文档 UUID、主 TABLE 摘要与放置变换均与生成时完全一致，沿用在生成时已通过源哈希校验的显式 BBox，不静默沿用旧坐标。',
    beforeSourceSha256: beforeGeometry.pageIdentity && beforeGeometry.pageIdentity.sourceSha256 || null,
    afterSourceSha256: afterGeometry.pageIdentity && afterGeometry.pageIdentity.sourceSha256 || null,
    identicalEvidence: {
      pageUuid: afterGeometry.pageIdentity && afterGeometry.pageIdentity.pageKey || null,
      pageBounds: afterBounds,
      templateDocumentUuid: afterTemplate.documentUuid,
      tableDigest: afterTemplate.table.digest,
      placement: {
        componentUuid: afterPlacement.componentUuid,
        x: afterPlacement.x,
        y: afterPlacement.y,
        rotation: afterPlacement.rotation,
        isMirror: afterPlacement.isMirror === true
      }
    }
  };
  const derivation = `保存后血缘沿用：${lineage.reason} BBox ${formatBox(box)}。`;
  const geometry = Object.assign({}, afterGeometry, {
    status: 'ready',
    source: 'explicit-page-box',
    reliable: true,
    confidence: 'explicit-confirmed',
    box,
    titleBlockBox: box,
    explicit: beforeGeometry.explicit || afterGeometry.explicit || null,
    lineage,
    failureReasons: [],
    failureDetails: [],
    derivation
  });
  geometry.evidenceDigest = digestOf({
    pageIdentity: geometry.pageIdentity,
    pageBounds: geometry.pageBounds,
    status: geometry.status,
    source: geometry.source,
    reliable: geometry.reliable,
    titleBlockBox: geometry.titleBlockBox,
    candidateTitleBlockBox: geometry.candidateTitleBlockBox,
    template: geometry.template,
    placement: geometry.placement,
    explicit: geometry.explicit ? {
      metadata: geometry.explicit.metadata,
      evidence: geometry.explicit.evidence,
      failureReasons: geometry.explicit.failureReasons
    } : null,
    embedded: geometry.embeddedDerivation,
    lineage,
    failureReasons: geometry.failureReasons
  });
  afterPage.titleBlockGeometry = geometry;
  afterPage.titleBlockAvoidanceStatus = 'ready';
  return true;
}

function enrichSchematic(schematic, context) {
  const ctx = context || {};
  const pages = schematic && Array.isArray(schematic.pages) ? schematic.pages : [];
  const summary = {
    parserVersion: PARSER_VERSION,
    explicitFile: ctx.explicitFilePath ? path.resolve(ctx.explicitFilePath) : null,
    explicitRecordCount: Array.isArray(ctx.explicitRecords) ? ctx.explicitRecords.length : 0,
    calibrationFile: ctx.calibrationFilePath ? path.resolve(ctx.calibrationFilePath) : null,
    calibrationEntryCount: ctx.calibration && Array.isArray(ctx.calibration.entries) ? ctx.calibration.entries.length : 0,
    enableTemplateDerivation: ctx.enableTemplateDerivation === true,
    modelSelectedConvention: ctx.modelSelectedConvention || null,
    pages: []
  };
  for (const page of pages) {
    const result = classifyPageTitleBlock(page, {
      projectRoot: ctx.projectRoot,
      projectId: ctx.projectId,
      projectName: ctx.projectName,
      explicitRecords: ctx.explicitRecords || [],
      explicitDefaults: ctx.explicitDefaults || {},
      explicitFileDir: ctx.explicitFileDir || (ctx.explicitFilePath ? path.dirname(path.resolve(ctx.explicitFilePath)) : null),
      calibration: ctx.calibration || null,
      modelSelectedConvention: ctx.modelSelectedConvention || null,
      enableTemplateDerivation: ctx.enableTemplateDerivation === true
    });
    page.titleBlockGeometry = result;
    page.titleBlockAvoidanceStatus = result.status;
    summary.pages.push({
      schematicName: page.schematicName || null,
      pageName: page.name || null,
      pageUuid: page.uuid || null,
      status: result.status,
      source: result.source,
      reliable: result.reliable === true,
      confidence: result.confidence,
      failureReasons: result.failureReasons,
      evidenceDigest: result.evidenceDigest,
      sourceSha256: result.pageIdentity && result.pageIdentity.sourceSha256 || null,
      candidateTitleBlockBox: result.candidateTitleBlockBox || null,
      titleBlockBox: result.titleBlockBox || null
    });
  }
  if (schematic && typeof schematic === 'object') {
    schematic.titleBlockGeometryContext = summary;
  }
  return schematic;
}

module.exports = {
  PARSER_VERSION,
  TITLE_BLOCK_GEOMETRY_SCHEMA,
  EXPLICIT_TITLE_BLOCK_SCHEMA,
  TITLE_BLOCK_CALIBRATION_SCHEMA,
  PAGE_BOUNDS_TOLERANCE_MM,
  PAGE_BOUNDS_RELATIVE_TOLERANCE,
  parseEsch2RecordStream,
  locateTemplateContext,
  BUILTIN_CALIBRATION_FILE,
  readCalibrationRegistry,
  loadCalibrationFile,
  loadBuiltinCalibration,
  validateExplicitTitleBlockGeometry,
  validateExplicitRecord,
  normalizeExplicitRecords,
  deriveEmbeddedTemplateGeometry,
  classifyPageTitleBlock,
  carryValidatedGeometryAcrossSave,
  enrichSchematic,
  tableSummary,
  digestOf,
  stableStringify,
  fileIdentity,
  formatBox,
  validBox,
  boxInsideBounds,
  boxesClose,
  localTableCorners,
  transformPoints,
  enumerateCandidates
};
