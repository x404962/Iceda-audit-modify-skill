'use strict';

// 由真实 .esch2 样本派生测试夹具的纯函数构造器。
// 不触碰任何真实工程；输出为字符串/临时目录内文件，供 test-title-block-geometry.js 使用。

const fs = require('fs');
const path = require('path');
const tb = require('../../scripts/title-block-geometry.js');

const REAL_SAMPLE = path.join(__dirname, 'esch2', 'real-E2E555-P1.esch2');

function loadRealSample() {
  return fs.readFileSync(REAL_SAMPLE, 'utf8');
}

// 找到页面文档（SCH_PAGE）中的模板 COMPONENT 记录，返回记录索引与 body。
function findTemplatePlacementRecord(parsed) {
  const pageDoc = parsed.documents.find((doc) => doc.head && doc.head.docType === 'SCH_PAGE');
  if (!pageDoc) return null;
  const templateDoc = parsed.documents.find((doc) => doc.head && doc.head.docType === 'SYMBOL'
    && doc.meta && doc.meta.docType === 20);
  if (!templateDoc) return null;
  const rec = pageDoc.records.find((record) => record.header.type === 'COMPONENT');
  return rec || null;
}

// 记录流是无损的：按 index 原样切片，仅替换目标 body 子串。
// 变体通过“整体替换某条记录 body 的某个 JSON 字段值”实现。
function replaceRecordBodyField(streamText, recordIndex, fieldName, mutate) {
  const parsed = tb.parseEsch2RecordStream(streamText);
  if (!parsed.ok) throw new Error('基础样本解析失败，无法构造变体');
  const record = parsed.records[recordIndex];
  if (!record) throw new Error(`记录索引 ${recordIndex} 不存在`);
  // 用原始文本重新切出该记录的精确区间。
  // 简化：重写整条记录（保持 header 原样 + 新 body）。
  const headerText = JSON.stringify(record.header);
  const body = JSON.parse(JSON.stringify(record.body || {}));
  mutate(body);
  const bodyText = JSON.stringify(body);
  const segment = `${headerText}||${bodyText}|`;
  // 在原文本中按顺序重放所有记录，仅替换目标。
  let i = 0;
  let output = '';
  for (let idx = 0; idx < parsed.records.length; idx += 1) {
    // 找到第 idx 条记录在原文本中的起止位置
    const rec = parsed.records[idx];
    // 用 readJsonValueAt 风格的扫描定位
    while (i < streamText.length && /\s/.test(streamText[i])) i += 1;
    const headerEnd = scanObjectEnd(streamText, i) + 1;
    let bodyEnd = headerEnd;
    if (streamText.slice(headerEnd, headerEnd + 2) !== '||') {
      throw new Error('分隔符缺失，构造器假定样本记录流格式稳定');
    }
    bodyEnd = headerEnd + 2;
    if (streamText[bodyEnd] === '{') {
      bodyEnd = scanObjectEnd(streamText, bodyEnd) + 1;
    }
    if (streamText[bodyEnd] === '|') bodyEnd += 1;
    output += idx === recordIndex ? segment : streamText.slice(i, bodyEnd);
    i = bodyEnd;
  }
  output += streamText.slice(i);
  return output;
}

function scanObjectEnd(text, startIndex) {
  const r = tb.parseEsch2RecordStream(text.slice(startIndex, startIndex + 2)); // warm (unused)
  void r;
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
      if (depth === 0) return i;
    }
  }
  return -1;
}

// 找到模板放置 COMPONENT 记录索引（页面文档内）。
function templatePlacementIndex(streamText) {
  const parsed = tb.parseEsch2RecordStream(streamText);
  const rec = findTemplatePlacementRecord(parsed);
  if (!rec) return -1;
  return rec.index;
}

// 找到模板文档内主 TABLE 记录索引。
function mainTableIndex(streamText) {
  const parsed = tb.parseEsch2RecordStream(streamText);
  const templateDoc = parsed.documents.find((doc) => doc.head && doc.head.docType === 'SYMBOL'
    && doc.meta && doc.meta.docType === 20);
  if (!templateDoc) return -1;
  const table = templateDoc.records.find((record) => record.header.type === 'TABLE');
  return table ? table.index : -1;
}

// ---- 变体构造 ----
function variantByPlacement(streamText, mutate) {
  const idx = templatePlacementIndex(streamText);
  if (idx < 0) throw new Error('未找到模板放置记录，无法构造放置变体');
  return replaceRecordBodyField(streamText, idx, null, mutate);
}

function variantByTable(streamText, mutate) {
  const idx = mainTableIndex(streamText);
  if (idx < 0) throw new Error('未找到主 TABLE 记录，无法构造表格变体');
  return replaceRecordBodyField(streamText, idx, null, mutate);
}

// 缺模板：移除模板 SYMBOL docType=20 文档（整段删除其记录流）。
function variantWithoutTemplateDoc(streamText) {
  const parsed = tb.parseEsch2RecordStream(streamText);
  const docs = parsed.documents;
  const target = docs.find((doc) => doc.head && doc.head.docType === 'SYMBOL' && doc.meta && doc.meta.docType === 20);
  if (!target) throw new Error('样本中不存在 docType=20 模板文档');
  const startIdx = target.start;
  const endIdx = target.end;
  // 重放并跳过 [startIdx, endIdx) 区间的记录。
  let i = 0;
  let output = '';
  for (let idx = 0; idx < parsed.records.length; idx += 1) {
    while (i < streamText.length && /\s/.test(streamText[i])) i += 1;
    const headerEnd = scanObjectEnd(streamText, i) + 1;
    let bodyEnd = headerEnd + 2;
    if (streamText[bodyEnd] === '{') bodyEnd = scanObjectEnd(streamText, bodyEnd) + 1;
    if (streamText[bodyEnd] === '|') bodyEnd += 1;
    if (idx < startIdx || idx >= endIdx) output += streamText.slice(i, bodyEnd);
    i = bodyEnd;
  }
  output += streamText.slice(i);
  return output;
}

// 重复模板实例：把模板放置 COMPONENT 记录复制一份（不同 id）。
function variantDuplicatePlacement(streamText) {
  const parsed = tb.parseEsch2RecordStream(streamText);
  const rec = findTemplatePlacementRecord(parsed);
  if (!rec) throw new Error('未找到模板放置记录');
  const headerText = JSON.stringify(rec.header);
  const dupHeader = Object.assign({}, rec.header, { id: `${rec.header.id}-dup` });
  const bodyText = JSON.stringify(rec.body);
  // 直接把原记录段复制一份追加在原记录之后。
  let i = 0;
  let output = '';
  for (let idx = 0; idx < parsed.records.length; idx += 1) {
    while (i < streamText.length && /\s/.test(streamText[i])) i += 1;
    const headerEnd = scanObjectEnd(streamText, i) + 1;
    let bodyEnd = headerEnd + 2;
    if (streamText[bodyEnd] === '{') bodyEnd = scanObjectEnd(streamText, bodyEnd) + 1;
    if (streamText[bodyEnd] === '|') bodyEnd += 1;
    output += streamText.slice(i, bodyEnd);
    if (idx === rec.index) output += `${JSON.stringify(dupHeader)}||${bodyText}|`;
    i = bodyEnd;
  }
  output += streamText.slice(i);
  return output;
}

// 重复模板文档：把 docType=20 SYMBOL 文档整段复制（所有记录 id 加 -dup 后缀）。
function variantDuplicateTemplateDoc(streamText) {
  const parsed = tb.parseEsch2RecordStream(streamText);
  const target = parsed.documents.find((doc) => doc.head && doc.head.docType === 'SYMBOL' && doc.meta && doc.meta.docType === 20);
  if (!target) throw new Error('样本中不存在 docType=20 模板文档');
  // 收集该文档全部记录段文本。
  let i = 0;
  const segments = [];
  for (let idx = 0; idx < parsed.records.length; idx += 1) {
    while (i < streamText.length && /\s/.test(streamText[i])) i += 1;
    const headerEnd = scanObjectEnd(streamText, i) + 1;
    let bodyEnd = headerEnd + 2;
    if (streamText[bodyEnd] === '{') bodyEnd = scanObjectEnd(streamText, bodyEnd) + 1;
    if (streamText[bodyEnd] === '|') bodyEnd += 1;
    segments.push({ idx, text: streamText.slice(i, bodyEnd) });
    i = bodyEnd;
  }
  const docSegments = segments.filter((s) => s.idx >= target.start && s.idx < target.end);
  const suffix = '-dup';
  const dup = docSegments.map((s) => s.text
    .replace(/"uuid":"([0-9a-zA-Z_-]+)"/g, (m, uuid) => `"uuid":"${uuid}${suffix}"`)
    .replace(/"id":"([0-9a-zA-Z_-]+)"/g, (m, id) => `"id":"${id}${suffix}"`)).join('');
  const afterDoc = segments.filter((s) => s.idx === target.end);
  let output = '';
  for (const seg of segments) {
    output += seg.text;
    if (afterDoc.includes(seg)) output += dup;
  }
  output += streamText.slice(i);
  return output;
}

module.exports = {
  REAL_SAMPLE,
  loadRealSample,
  variantByPlacement,
  variantByTable,
  variantWithoutTemplateDoc,
  variantDuplicatePlacement,
  variantDuplicateTemplateDoc
};
