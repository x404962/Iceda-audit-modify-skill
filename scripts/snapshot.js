#!/usr/bin/env node
'use strict';

const path = require('path');
const jlc = require('./jlc');
const common = require('./common');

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
  erc: null,
  bom: null,
  netlist: null
};

const __schsResult = await __take('schematic', 'getAllSchematicsInfo', () => eda.dmt_Schematic.getAllSchematicsInfo());
const __schs = __schsResult.ok && Array.isArray(__schsResult.value) ? __schsResult.value : [];
__schematic.schematics = __clean(__schs, 0);

const __pagesResult = await __take('schematic', 'getAllSchematicPagesInfo', () => eda.dmt_Schematic.getAllSchematicPagesInfo());
const __pages = __pagesResult.ok && Array.isArray(__pagesResult.value) ? __pagesResult.value : [];
const __schNameByUuid = new Map(__schs.map((sch) => [String(sch.uuid), String(sch.name || '')]));

for (let pageIndex = 0; pageIndex < __pages.length; pageIndex += 1) {
  const page = __pages[pageIndex];
  const opened = await __take('schematic', 'openDocument:' + page.name, () => eda.dmt_EditorControl.openDocument(page.uuid));
  if (opened.ok) await __sleep(550);

  const allResult = await __take('schematic-page', 'getAllComponents:' + page.name, async () => {
    const all = await __readAll(() => eda.sch_PrimitiveComponent.getAll(), 4);
    return Array.isArray(all) ? all : [];
  });
  const allObjects = allResult.ok ? allResult.value : [];
  const componentRows = allObjects.map((component) => {
    const state = __state(component);
    const componentType = typeof component.getState_ComponentType === 'function'
      ? String(component.getState_ComponentType() || '')
      : String(state.ComponentType || '');
    return Object.assign({}, state, { ComponentType: componentType });
  });
  const parts = componentRows.filter((component) => component.ComponentType === 'part');

  const pins = {};
  for (const component of parts) {
    const primitiveId = component.PrimitiveId;
    if (!primitiveId) continue;
    const pinResult = await __take('schematic-page', 'getAllPins:' + page.name + ':' + primitiveId, () =>
      eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)
    );
    pins[primitiveId] = pinResult.ok && Array.isArray(pinResult.value)
      ? pinResult.value.map((pin) => __state(pin))
      : [];
    if (!pinResult.ok) pins[primitiveId] = { __error: pinResult.error };
  }

  const wiresResult = await __take('schematic-page', 'getAllWires:' + page.name, () => eda.sch_PrimitiveWire.getAll());
  const attrsResult = await __take('schematic-page', 'getAllAttributes:' + page.name, () => eda.sch_PrimitiveAttribute.getAll());
  const textsResult = await __take('schematic-page', 'getAllTexts:' + page.name, () => eda.sch_PrimitiveText.getAll());
  const wires = wiresResult.ok && Array.isArray(wiresResult.value) ? wiresResult.value.map((item) => __state(item)) : [];
  const attributes = attrsResult.ok && Array.isArray(attrsResult.value) ? attrsResult.value.map((item) => __state(item)) : [];
  const texts = textsResult.ok && Array.isArray(textsResult.value) ? textsResult.value.map((item) => __state(item)) : [];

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
  pads: [],
  lines: [],
  vias: [],
  pours: [],
  poured: [],
  strings: [],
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
  netlist: null
};

const __pcbsResult = await __take('pcb', 'getAllPcbsInfo', () => eda.dmt_Pcb.getAllPcbsInfo());
const __pcbs = __pcbsResult.ok && Array.isArray(__pcbsResult.value) ? __pcbsResult.value : [];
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
    ['polylines', () => eda.pcb_PrimitivePolyline.getAll()],
    ['arcs', () => eda.pcb_PrimitiveArc.getAll()],
    ['fills', () => eda.pcb_PrimitiveFill.getAll()],
    ['regions', () => eda.pcb_PrimitiveRegion.getAll()]
  ]) {
    const result = await __take('pcb', 'getAll:' + name, () => __readAll(fn, 4));
    const rows = result.ok && Array.isArray(result.value) ? result.value.map((item) => __state(item)) : [];
    __pcb[name] = rows;
    pcbObjects[name] = result.ok && Array.isArray(result.value) ? result.value : [];
  }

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

function normalizeSchematic(raw) {
  const source = raw || {};
  const pages = Array.isArray(source.pages) ? source.pages : [];
  const normalizedPages = pages.map((page) => Object.assign({}, page, {
    geometry: pageGeometry(page)
  }));
  return {
    schematics: Array.isArray(source.schematics) ? source.schematics : [],
    pages: normalizedPages,
    components: Array.isArray(source.components) ? source.components : [],
    componentPins: source.componentPins || {},
    wires: Array.isArray(source.wires) ? source.wires : [],
    attributes: Array.isArray(source.attributes) ? source.attributes : [],
    texts: Array.isArray(source.texts) ? source.texts : [],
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
  const base = {
    pcbs: Array.isArray(source.pcbs) ? source.pcbs : [],
    components: Array.isArray(source.components) ? source.components : [],
    componentPins: source.componentPins || {},
    pads: Array.isArray(source.pads) ? source.pads : [],
    lines: Array.isArray(source.lines) ? source.lines : [],
    vias: Array.isArray(source.vias) ? source.vias : [],
    pours: Array.isArray(source.pours) ? source.pours : [],
    poured: Array.isArray(source.poured) ? source.poured : [],
    strings: Array.isArray(source.strings) ? source.strings : [],
    polylines: Array.isArray(source.polylines) ? source.polylines : [],
    arcs: Array.isArray(source.arcs) ? source.arcs : [],
    fills: Array.isArray(source.fills) ? source.fills : [],
    regions: Array.isArray(source.regions) ? source.regions : [],
    nets: Array.isArray(source.nets) ? source.nets : []
  };
  return Object.assign(base, {
    boardBounds: common.extractBoardBounds(base),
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
      sections: raw.sections || []
    },
    schematic: normalizeSchematic(raw.schematic),
    pcb: normalizePcb(raw.pcb)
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
      : path.join(jlc.runDir(projectInfo.name), 'snapshot.json');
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
  pageGeometry
};
