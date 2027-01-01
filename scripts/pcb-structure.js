#!/usr/bin/env node
'use strict';

// 2027-01-01：PCB 层叠结构静态识别（只读）。
// 数据来源：工程的 pcb/*.epcb2 源文件（DOCHEAD docType=PCB 段内的 LAYER / LAYER_PHYS / RULE / RULE_TEMPLATE）。
// 只记录工程文件里真实存在的字段；字段缺失时写入 missingParams，不做猜测/补造。

const fs = require('fs');
const path = require('path');

const STRUCTURE_SCHEMA = 'jlc-eda-live/pcb-structure/v1';
const DESIGN_INPUTS_UNMODELED = Object.freeze([
  '目标阻抗/差分对网络分配与阻抗模型（工程内未定义，未执行阻抗/SI 仿真）',
  '载流/压降/温升/热仿真输入（未提供，未执行 PI/热仿真）',
  '板厂具体工艺能力与层压/钻孔工艺参数（仅使用工程内规则模板与实时 DRC/DFM 证据）'
]);

function tuple(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch (error) {
      return [value];
    }
  }
  return [value];
}

function layerIdOf(selector) {
  const parts = tuple(selector);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const n = Number(parts[i]);
    if (Number.isInteger(n)) return n;
  }
  return null;
}

// .epcb2 行格式：`<header json>||<body json>|`；无法解析的行跳过（不视为关键失败）。
function parseEpcb2Text(text) {
  const records = [];
  let lineNo = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    lineNo += 1;
    if (!line.trim()) continue;
    const sep = line.indexOf('||');
    let header;
    let body = {};
    try {
      if (sep >= 0) {
        header = JSON.parse(line.slice(0, sep));
        const rawBody = line.slice(sep + 2).replace(/\|\s*$/, '');
        body = rawBody ? JSON.parse(rawBody) : {};
      } else {
        header = JSON.parse(line);
      }
    } catch (error) {
      continue;
    }
    if (!header || typeof header !== 'object') continue;
    records.push({
      lineNo,
      header,
      body: body && typeof body === 'object' && !Array.isArray(body) ? body : {}
    });
  }
  return records;
}

// 拆出各 DOCHEAD 文档段，仅返回 docType=PCB 的段。
function splitPcbSections(records) {
  const sections = [];
  let current = null;
  for (const record of records) {
    if (record.header.type === 'DOCHEAD') {
      if (current) {
        sections.push(current);
        current = null;
      }
      if (record.body.docType === 'PCB') {
        current = {
          docUuid: typeof record.body.uuid === 'string' ? record.body.uuid : null,
          records: []
        };
      }
      continue;
    }
    if (current) current.records.push(record);
  }
  if (current) sections.push(current);
  return sections;
}

function isCopperLayerType(layerType) {
  const type = String(layerType || '').toUpperCase();
  if (!type) return false;
  if (type === 'TOP' || type === 'BOTTOM') return true;
  if (type === 'MULTI' || type === 'OUTLINE' || type === 'HOLE' || type === 'OTHER') return false;
  return /^(SIGNAL|INNER|PLANE|POWER|GROUND|COPPER)/.test(type);
}

function stackupRole(layer, layerId) {
  const type = String(layer && (layer.layerType || layer.type) || '').toUpperCase();
  const name = String(layer && (layer.layerName || layer.name) || '').toLowerCase();
  if (type === 'TOP' || type === 'BOTTOM' || type === 'SIGNAL' || /copper/.test(type)) return 'copper';
  if (type === 'SUBSTRATE' || type === 'DIELECTRIC' || /dielectric|core|prepreg|fr4/.test(name)) return 'dielectric';
  if (/SOLDER_MASK/.test(type)) return 'solderMask';
  if (/PASTE_MASK/.test(type)) return 'pasteMask';
  if (layerId === 361) return 'dielectric';
  return 'other';
}

function round3(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 1000) / 1000;
}

// pcb: 实时快照的 pcb 对象（可选），用于把内层是否真正启用/使用纳入判断。
function buildPcbStructure(records, options) {
  const o = options || {};
  const layerMap = new Map();
  const physByLayer = new Map();
  const rules = [];
  let ruleTemplate = null;
  const observedCopperIds = new Set();
  const pcb = o.pcb || null;
  if (pcb) {
    for (const collection of ['lines', 'pads', 'vias', 'pours', 'fills', 'regions', 'arcs']) {
      for (const item of (Array.isArray(pcb[collection]) ? pcb[collection] : [])) {
        const layer = Number(item && item.Layer);
        if (Number.isInteger(layer)) observedCopperIds.add(layer);
      }
    }
  }
  for (const record of (records || [])) {
    const type = record.header.type;
    if (type === 'LAYER') {
      const id = layerIdOf(record.header.id);
      const body = record.body || {};
      const layerId = Number.isInteger(Number(body.layerId)) ? Number(body.layerId) : id;
      if (layerId === null) continue;
      layerMap.set(layerId, {
        id: layerId,
        name: String(body.layerName || `Layer ${layerId}`),
        type: String(body.layerType || 'UNKNOWN').toUpperCase(),
        use: body.use !== false
      });
    } else if (type === 'LAYER_PHYS') {
      const id = layerIdOf(record.header.id);
      if (id === null) continue;
      physByLayer.set(id, record.body || {});
    } else if (type === 'RULE_TEMPLATE') {
      if (record.body && record.body.name) ruleTemplate = String(record.body.name);
    } else if (type === 'RULE') {
      const parts = tuple(record.header.id);
      const category = String(parts[1] || '');
      const name = String(parts[2] || '');
      rules.push({
        category,
        name,
        state: String(record.body && record.body.ruleState || 'UNKNOWN'),
        context: record.body && record.body.ruleContext ? record.body.ruleContext : {}
      });
    }
  }

  const layerList = [...layerMap.values()].sort((a, b) => a.id - b.id);
  const copperLayers = layerList.filter((layer) => {
    const type = layer.type;
    if (type === 'TOP' || type === 'BOTTOM') return true;
    if (!isCopperLayerType(type)) return false;
    return layer.use === true || observedCopperIds.has(layer.id);
  }).map((layer) => ({
    id: layer.id,
    name: layer.name,
    type: layer.type,
    role: layer.id === 1 ? 'top' : layer.id === 2 ? 'bottom' : 'inner',
    enabled: true
  }));

  const stackupEntries = [];
  for (const [layerId, phys] of physByLayer.entries()) {
    const layer = layerMap.get(layerId) || null;
    const thickness = Number(phys.thickness);
    const permittivity = phys.permittivity === null || phys.permittivity === undefined ? null : Number(phys.permittivity);
    const material = phys.material === null || phys.material === undefined ? null : String(phys.material);
    const role = stackupRole(layer, layerId);
    const keep = (Number.isFinite(thickness) && thickness > 0)
      || Boolean(material)
      || (Number.isFinite(permittivity) && permittivity > 0);
    if (!keep) continue;
    stackupEntries.push({
      layerId,
      name: layer ? layer.name : `PhysLayer${layerId}`,
      layerType: layer ? layer.type : 'UNKNOWN',
      role,
      material,
      thickness: Number.isFinite(thickness) ? round3(thickness) : null,
      permittivity: permittivity !== null && Number.isFinite(permittivity) ? permittivity : null,
      lossTangent: phys.lossTangent === null || phys.lossTangent === undefined || !Number.isFinite(Number(phys.lossTangent))
        ? null : Number(phys.lossTangent),
      zIndex: Number.isFinite(Number(phys.zIndex)) ? Number(phys.zIndex) : null
    });
  }
  stackupEntries.sort((a, b) => (a.zIndex === null ? Number.MAX_SAFE_INTEGER : a.zIndex)
    - (b.zIndex === null ? Number.MAX_SAFE_INTEGER : b.zIndex));
  stackupEntries.forEach((entry, index) => { entry.order = index + 1; });

  const copperEntries = stackupEntries.filter((entry) => entry.role === 'copper');
  const dielectricEntries = stackupEntries.filter((entry) => entry.role === 'dielectric');
  const missingParams = [];
  const copperStackById = new Map(copperEntries.map((entry) => [entry.layerId, entry]));
  const copperMissingThickness = copperLayers
    .filter((layer) => {
      const entry = copperStackById.get(layer.id);
      return !entry || !(Number(entry.thickness) > 0);
    })
    .map((layer) => `${layer.name}(L${layer.id})`);
  if (copperMissingThickness.length) {
    missingParams.push(`铜层厚度: ${copperMissingThickness.join('、')}`);
  }
  const dielectricMissing = dielectricEntries
    .filter((entry) => !(Number(entry.thickness) > 0) || entry.permittivity === null)
    .map((entry) => entry.name);
  if (!dielectricEntries.length && copperLayers.length >= 2) {
    missingParams.push('层间介质厚度/介电常数（未找到 SUBSTRATE/介质层物理记录）');
  } else if (dielectricMissing.length) {
    missingParams.push(`介质厚度/介电常数: ${dielectricMissing.join('、')}`);
  }

  const copperThicknesses = copperEntries.map((entry) => entry.thickness).filter((value) => Number(value) > 0);
  const dielectricThicknesses = dielectricEntries.map((entry) => entry.thickness).filter((value) => Number(value) > 0);
  let maxCopperDeltaRatio = null;
  let maxDielectricDeltaRatio = null;
  if (copperThicknesses.length >= 2) {
    maxCopperDeltaRatio = 0;
    for (let i = 0; i < Math.floor(copperThicknesses.length / 2); i += 1) {
      const a = copperThicknesses[i];
      const b = copperThicknesses[copperThicknesses.length - 1 - i];
      const ratio = Math.abs(a - b) / Math.max(a, b);
      maxCopperDeltaRatio = Math.max(maxCopperDeltaRatio, ratio);
    }
  }
  if (dielectricThicknesses.length >= 2) {
    maxDielectricDeltaRatio = 0;
    for (let i = 0; i < Math.floor(dielectricThicknesses.length / 2); i += 1) {
      const a = dielectricThicknesses[i];
      const b = dielectricThicknesses[dielectricThicknesses.length - 1 - i];
      const ratio = Math.abs(a - b) / Math.max(a, b);
      maxDielectricDeltaRatio = Math.max(maxDielectricDeltaRatio, ratio);
    }
  } else if (dielectricThicknesses.length === 1) {
    maxDielectricDeltaRatio = 0;
  }
  const symmetricDataAvailable = (maxCopperDeltaRatio !== null) && (maxDielectricDeltaRatio !== null);
  if (!symmetricDataAvailable && copperLayers.length >= 2) {
    missingParams.push('层叠对称性所需铜厚/介质厚度数据不完整');
  }
  const symmetric = symmetricDataAvailable
    ? (maxCopperDeltaRatio <= 0.05 && maxDielectricDeltaRatio <= 0.05)
    : null;
  const totalThicknessMil = copperThicknesses.length || dielectricThicknesses.length
    ? round3(copperThicknesses.reduce((sum, value) => sum + value, 0)
      + dielectricThicknesses.reduce((sum, value) => sum + value, 0))
    : null;

  const blindRule = rules.find((rule) => rule.category === 'BLIND' && /blind/i.test(rule.name))
    || rules.find((rule) => rule.category === 'BLIND')
    || null;
  const blindViaDefs = blindRule && blindRule.context && Array.isArray(blindRule.context.blinds)
    && Array.isArray(blindRule.context.blinds.content)
    ? blindRule.context.blinds.content
    : [];

  return {
    schema: STRUCTURE_SCHEMA,
    parsed: true,
    source: {
      file: o.file ? path.relative(o.projectRoot || process.cwd(), o.file) : null,
      absoluteFile: o.file || null,
      docUuid: o.docUuid || null,
      recordCount: (records || []).length
    },
    actualCopperLayerCount: copperLayers.length,
    copperLayers,
    innerCopperLayers: copperLayers.filter((layer) => layer.role === 'inner'),
    layers: {
      allCopperConfigured: layerList.filter((layer) => isCopperLayerType(layer.type)).map((layer) => ({
        id: layer.id, name: layer.name, type: layer.type, use: layer.use
      })),
      nonCopperKeyLayers: layerList
        .filter((layer) => ['OUTLINE', 'MECHANICAL', 'MULTI'].includes(layer.type))
        .map((layer) => ({ id: layer.id, name: layer.name, type: layer.type }))
    },
    stackup: {
      entries: stackupEntries,
      copperThicknessMil: copperThicknesses.map(round3),
      dielectricThicknessMil: dielectricThicknesses.map(round3),
      totalThicknessMil,
      symmetric,
      symmetryDetail: {
        maxCopperThicknessDeltaRatio: maxCopperDeltaRatio === null ? null : round3(maxCopperDeltaRatio),
        maxDielectricThicknessDeltaRatio: maxDielectricDeltaRatio === null ? null : round3(maxDielectricDeltaRatio),
        toleranceRatio: 0.05
      }
    },
    viaDesignRules: {
      blindViaRulePresent: Boolean(blindRule),
      blindViaDefsCount: blindViaDefs.length,
      blindViaDefs: blindViaDefs.slice(0, 20)
    },
    rules: {
      template: ruleTemplate,
      count: rules.length,
      list: rules.map((rule) => ({ category: rule.category, name: rule.name, state: rule.state })),
      details: rules
    },
    missingParams,
    designInputsUnmodeled: DESIGN_INPUTS_UNMODELED.slice()
  };
}

function findEpcb2Files(root) {
  const pcbDir = path.join(root, 'pcb');
  if (!fs.existsSync(pcbDir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(pcbDir, { withFileTypes: true })) {
    if (entry.isFile() && /\.epcb2$/i.test(entry.name)) {
      files.push(path.join(pcbDir, entry.name));
    }
  }
  return files;
}

// 主机侧入口：定位 pcb/*.epcb2，按实时 pcb uuid 优先匹配 PCB 文档段。
function collectPcbStructure(options) {
  const o = options || {};
  const root = o.projectRoot || null;
  if (!root) {
    return { schema: STRUCTURE_SCHEMA, parsed: false, error: '未提供工程根目录', missingParams: ['工程根目录'] };
  }
  const files = findEpcb2Files(root);
  if (!files.length) {
    return { schema: STRUCTURE_SCHEMA, parsed: false, error: '未找到 pcb/*.epcb2 工程 PCB 源文件', missingParams: ['PCB 源文件（层叠/规则/层定义）'] };
  }
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      continue;
    }
    const records = parseEpcb2Text(text);
    const sections = splitPcbSections(records);
    if (!sections.length) continue;
    const section = (o.pcbUuid && sections.find((item) => item.docUuid === o.pcbUuid))
      || sections[sections.length - 1];
    return buildPcbStructure(section.records, {
      file,
      projectRoot: root,
      docUuid: section.docUuid,
      pcb: o.pcb || null
    });
  }
  return { schema: STRUCTURE_SCHEMA, parsed: false, error: 'pcb/*.epcb2 中未找到 DOCHEAD docType=PCB 文档段', missingParams: ['PCB 层叠/规则记录段'] };
}

module.exports = {
  STRUCTURE_SCHEMA,
  parseEpcb2Text,
  splitPcbSections,
  buildPcbStructure,
  collectPcbStructure
};
