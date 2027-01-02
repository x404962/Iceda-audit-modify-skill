#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const jlc = require('./jlc');

const REPORT_SCHEMA = 'jlc-eda-live/report/1';

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

function inline(value) {
  return text(value)
    .replace(/\r?\n/g, '<br>')
    .replace(/\|/g, '\\|');
}

function code(value) {
  const raw = text(value);
  if (!raw) return '`空`';
  const ticks = raw.includes('`') ? '``' : '`';
  return `${ticks}${raw}${ticks}`;
}

function fencedJson(value) {
  let raw;
  try {
    raw = JSON.stringify(value === undefined ? null : value, null, 2);
  } catch (error) {
    raw = JSON.stringify({ error: jlc.errorText(error) }, null, 2);
  }
  const fence = raw.includes('```') ? '````' : '```';
  return `${fence}json\n${raw}\n${fence}`;
}

function missing(section, failureStage) {
  return `未取得（${failureStage ? `失败于 ${inline(failureStage)} 阶段，` : ''}${section}不可用，未使用预设值补全）`;
}

function commonRound(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

function formatBoxText(box) {
  if (!box) return '未取得';
  const fmt = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : value;
  };
  return `[${fmt(box.minX)},${fmt(box.minY)}]-[${fmt(box.maxX)},${fmt(box.maxY)}]`;
}

function projectDetails(data) {
  const info = data.projectInfo || {};
  const snapshot = data.afterSnapshot || data.beforeSnapshot || {};
  const meta = snapshot.meta || {};
  const project = meta.project || {};
  return {
    name: project.name || info.name || path.basename(info.projectRoot || 'project'),
    root: project.root || info.projectRoot || null,
    index: project.index || info.projectIndex || null,
    projectId: project.projectId || null
  };
}

function cliDetails(data) {
  const cli = data.cliInfo || {};
  const snapshot = data.afterSnapshot || data.beforeSnapshot || {};
  const metaCli = snapshot.meta && snapshot.meta.cli || {};
  return {
    bin: cli.bin || metaCli.bin || null,
    version: cli.version || metaCli.version || null,
    fullVersion: cli.fullVersion || metaCli.fullVersion || null
  };
}

function fingerprintStatus(diff, filePath) {
  if (!diff) return '未比较';
  if ((diff.added || []).some((item) => item.path === filePath)) return '新增';
  if ((diff.removed || []).some((item) => item.path === filePath)) return '删除';
  if ((diff.changed || []).some((item) => item.path === filePath)) return '已变更';
  return '未变化';
}

function fingerprintMap(fingerprint) {
  return new Map((fingerprint && fingerprint.files || []).map((item) => [item.path, item]));
}

function fileRows(before, after, diff) {
  const beforeMap = fingerprintMap(before);
  const afterMap = fingerprintMap(after);
  const paths = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
  return paths.map((filePath) => ({
    path: filePath,
    before: beforeMap.get(filePath) || null,
    after: afterMap.get(filePath) || null,
    status: fingerprintStatus(diff, filePath)
  }));
}

function ercMetric(snapshot) {
  const erc = snapshot && snapshot.schematic && snapshot.schematic.erc;
  if (!erc) return null;
  return {
    status: erc.status || 'unknown',
    fatalError: erc.counts ? erc.counts.fatalError : null,
    error: erc.counts ? erc.counts.error : null,
    warn: erc.counts ? erc.counts.warn : null,
    other: erc.counts ? erc.counts.other : null,
    total: erc.counts ? erc.counts.total : null,
    violationCount: Array.isArray(erc.violations) ? erc.violations.length : null,
    errorDetail: erc.error || null
  };
}

function drcMetric(snapshot) {
  const drc = snapshot && snapshot.pcb && snapshot.pcb.drc;
  if (!drc) return null;
  return {
    status: drc.status || 'unknown',
    passed: drc.passed,
    state: drc.state,
    totalCount: drc.totalCount,
    failedItems: drc.failedItems,
    groups: Array.isArray(drc.groups) ? drc.groups : [],
    violationCount: Array.isArray(drc.violations) ? drc.violations.length : null,
    errorDetail: drc.error || null
  };
}

function dfmMetric(snapshot) {
  const dfm = snapshot && snapshot.pcb && snapshot.pcb.dfm;
  if (!dfm) return null;
  const available = dfm.available === true
    ? 'true'
    : dfm.available === false ? 'false' : 'unknown';
  return {
    status: dfm.status || 'unknown',
    available: dfm.available,
    reason: dfm.reason || null,
    buildType: dfm.buildType || null,
    checked: dfm.checked,
    display: `${dfm.status || 'unknown'} / available=${available} / reason=${dfm.reason || 'null'} / buildType=${dfm.buildType || 'null'} / checked=${dfm.checked === true ? 'true' : dfm.checked === false ? 'false' : 'unknown'}`,
    errorDetail: dfm.error || null
  };
}

function ratlineMetric(snapshot) {
  const value = snapshot && snapshot.pcb && snapshot.pcb.ratlines;
  if (!value) return null;
  return {
    status: value.status || 'unknown',
    completed: value.completed,
    total: value.total,
    itemCount: value.itemCount,
    errorDetail: value.error || null
  };
}

function bomMetric(value) {
  if (!value) return null;
  return {
    ok: value.ok === true,
    status: value.status || 'unknown',
    rowCount: value.rowCount,
    headers: Array.isArray(value.headers) ? value.headers : [],
    errorDetail: value.error || null
  };
}

function netlistMetric(value) {
  if (!value) return null;
  return {
    ok: value.ok === true,
    status: value.status || 'unknown',
    stats: value.stats || null,
    errorDetail: value.error || null
  };
}

function metricRows(beforeSnapshot, afterSnapshot) {
  const bSch = beforeSnapshot && beforeSnapshot.schematic || {};
  const aSch = afterSnapshot && afterSnapshot.schematic || {};
  const bPcb = beforeSnapshot && beforeSnapshot.pcb || {};
  const aPcb = afterSnapshot && afterSnapshot.pcb || {};
  return [
    { name: '原理图 ERC', before: ercMetric(beforeSnapshot), after: ercMetric(afterSnapshot) },
    { name: 'PCB DRC', before: drcMetric(beforeSnapshot), after: drcMetric(afterSnapshot) },
    { name: 'DFM', before: dfmMetric(beforeSnapshot), after: dfmMetric(afterSnapshot) },
    { name: 'PCB 飞线', before: ratlineMetric(beforeSnapshot), after: ratlineMetric(afterSnapshot) },
    { name: '原理图 BOM', before: bomMetric(bSch.bom), after: bomMetric(aSch.bom) },
    { name: 'PCB BOM', before: bomMetric(bPcb.bom), after: bomMetric(aPcb.bom) },
    { name: '原理图网表', before: netlistMetric(bSch.netlist), after: netlistMetric(aSch.netlist) },
    { name: 'PCB 网表', before: netlistMetric(bPcb.netlist), after: netlistMetric(aPcb.netlist) }
  ];
}

function metricSummary(metric) {
  if (!metric) return '未取得';
  if (metric.display) return metric.display;
  const parts = [];
  for (const key of [
    'status', 'passed', 'state', 'fatalError', 'error', 'warn', 'other',
    'total', 'totalCount', 'failedItems', 'violationCount', 'completed',
    'itemCount', 'rowCount', 'stats'
  ]) {
    if (metric[key] === undefined || metric[key] === null) continue;
    const value = metric[key];
    parts.push(`${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`);
  }
  if (metric.errorDetail) parts.push(`detail=${metric.errorDetail}`);
  return parts.join('；') || '已取得，无摘要字段';
}

function sessionRow(stage, session) {
  if (!session) {
    return { stage, sessionId: null, owned: null, reused: null, origin: null, closed: null, closeResult: null };
  }
  return {
    stage,
    sessionId: session.sessionId || null,
    owned: session.owned,
    reused: session.reused,
    origin: session.origin || null,
    closed: session.closed,
    closeResult: session.closeResult || null
  };
}

function actionSummary(action) {
  if (!action) return '未取得';
  const flags = [];
  if (action.skipped) flags.push('skipped');
  if (action.mutated) flags.push('mutated');
  if (action.readbackValid) flags.push('readback-valid');
  if (action.rolledBack === true) flags.push('rolled-back');
  if (action.isolatedFailure === true) flags.push('isolated-rollback');
  if (action.persisted === true) flags.push('persisted');
  if (action.persisted === false) flags.push('not-persisted');
  if (action.error) flags.push('error');
  return flags.join(' / ') || '已记录';
}

// 2026-12-30：回读表结论列对“门禁失败但已干净回滚”的隔离动作给出显式中文结论，
// 避免报告把 rolledBack 的布局计划误读为成功落板。
function readbackConclusion(item) {
  if (!item) return '未取得';
  if (item.ok === true) {
    if (item.rolledBack === true && item.isolatedFailure === true) return '通过（门禁失败，已安全回滚）';
    if (item.rolledBack === true) return '通过（已回滚）';
    return '通过';
  }
  if (item.ok === false) {
    if (item.rolledBack === true) return '失败（回滚未确认）';
    return '失败';
  }
  return '未取得';
}

function readbackWarningList(item) {
  const out = [];
  if (item && Array.isArray(item.warnings)) for (const w of item.warnings) if (w) out.push(String(w));
  return out;
}

function manualItems(data) {
  if (data.plan && Array.isArray(data.plan.manualItems)) return data.plan.manualItems;
  const audit = data.afterAudit || data.beforeAudit;
  if (!audit || !Array.isArray(audit.rules)) return [];
  return audit.rules
    .filter((rule) => (
      rule.actionType === '需工程判断'
      || ['manual', 'unknown', 'blocked', 'warning', 'error'].includes(rule.status)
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
}

function ruleById(audit, id) {
  if (!audit || !Array.isArray(audit.rules)) return null;
  return audit.rules.find((rule) => rule && rule.id === id) || null;
}

function ruleEvidenceData(rule, predicate) {
  if (!rule || !Array.isArray(rule.evidence)) return null;
  for (const item of rule.evidence) {
    if (item && item.data && (!predicate || predicate(item.data))) return item.data;
  }
  return null;
}

function moduleLayoutPayload(data) {
  const afterRule = ruleById(data.afterAudit, 'sch_modular_zone');
  const beforeRule = ruleById(data.beforeAudit, 'sch_modular_zone');
  const sourceRule = afterRule || beforeRule || null;
  const auditData = ruleEvidenceData(sourceRule, (item) => Array.isArray(item.moduleResults))
    || ruleEvidenceData(sourceRule, (item) => Array.isArray(item.titles))
    || null;
  const planModules = data.plan && Array.isArray(data.plan.moduleLayout)
    ? data.plan.moduleLayout
    : [];
  const modules = auditData && Array.isArray(auditData.moduleResults) && auditData.moduleResults.length
    ? auditData.moduleResults
    : planModules;
  const titleBlockPages = auditData && Array.isArray(auditData.titleBlockPages)
    ? auditData.titleBlockPages
    : (planModules.map((item) => ({
      pageName: item.pageName || null,
      schematicName: item.schematicName || null,
      showTitleBlock: true,
      titleBlockAvoidanceStatus: item.titleBlockAvoidanceStatus || 'unknown',
      titleBlockGeometry: item.titleBlockGeometry || null
    })));
  return {
    rule: sourceRule,
    auditData,
    modules,
    titleBlockPages,
    moduleRuleStatus: afterRule
      ? afterRule.status
      : (beforeRule ? beforeRule.status : null)
  };
}

function renderModuleLayoutSection(d, push) {
  const payload = moduleLayoutPayload(d);
  push('## 模块布局结论', '');
  if (d.autoRepair) {
    push(`- 自动受控修复判定：applied=${d.autoRepair.applied === true ? 'true' : 'false'}；显式开关=${d.autoRepair.explicit === true ? 'true' : 'false'}；说明：${inline(d.autoRepair.reason || '未触发（无失效既有模块框）')}`);
    if (d.autoRepair.provenance) {
      const p = d.autoRepair.provenance;
      push(`- 自动判定依据：既有矩形 ${showValue(p.existingRectangleCount)} 个（可信匹配 ${showValue(p.trustedMatchedCount)}、未知 ${showValue(p.unknownCount)}、ID/几何不匹配 ${showValue(p.trustedIdMismatchCount)}、非法 ${showValue(p.invalidCount)}），repairAllowed=${p.repairAllowed === true ? 'true' : 'false'}。`);
    }
  }
  if (!payload.modules.length && !payload.auditData) {
    push(`- ${missing('模块布局证据', d.stage && d.stage !== 'complete' ? d.stage : null)}`, '');
    return;
  }
  const modules = payload.modules || [];
  if (modules.length) {
    push('| 模块 | layoutStatus | 覆盖率 | 缺失 | 内容侵入 | 模块重叠 | 边界冲突 | 标题锚点策略 | titlePlacementOk | titlePolicySatisfied | 结论 |');
    push('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | --- |');
    for (const item of modules) {
      const coverage = typeof item.ownedContentCoverage === 'number'
        ? `${(item.ownedContentCoverage * 100).toFixed(1)}%（${item.coveredOwnedContentCount || 0}/${item.expectedOwnedContentCount || 0}）`
        : '未取得';
      const ok = item.layoutStatus === 'ok'
        && item.ownedContentCoverage >= 1 - 0.01
        && (item.missingOwnedContentCount || 0) === 0
        && (item.contentConflictCount || 0) === 0
        && (item.moduleOverlapCount || 0) === 0
        && (item.borderConflictCount || 0) === 0
        && item.titlePlacementOk === true
        && item.titlePolicySatisfied === true;
      push(`| ${inline(item.module || '未命名模块')} | ${code(item.layoutStatus || 'unknown')} | ${inline(coverage)} | ${item.missingOwnedContentCount || 0} | ${item.contentConflictCount || 0} | ${item.moduleOverlapCount || 0} | ${item.borderConflictCount || 0} | ${inline(item.titleAnchorPolicy || 'preserve-original')} | ${item.titlePlacementOk === true ? 'true' : item.titlePlacementOk === false ? 'false' : '未取得'} | ${item.titlePolicySatisfied === true ? 'true' : item.titlePolicySatisfied === false ? 'false' : '未取得'} | ${ok ? '合理' : '未完成/需人工确认'} |`);
    }
  } else {
    push('- 未识别到模块结果，模块布局未完成。');
  }
  const frameActions = (d.plan && Array.isArray(d.plan.actions) ? d.plan.actions : [])
    .filter((item) => item && item.type === 'sch.add_rectangle');
  const adjustedFrames = frameActions.filter((item) => item.placement && item.placement.frameAdjustment);
  if (adjustedFrames.length) {
    push(`- 标题栏/障碍角部自动调框（${adjustedFrames.length} 个模块）：${adjustedFrames.map((item) => {
      const adj = item.placement.frameAdjustment;
      const edges = (adj.adjustments || []).map((edge) => `${edge.edge}:${commonRound(edge.from)}→${commonRound(edge.to)}`).join('，');
      return `${inline(item.placement.title || (item.target && item.target.titlePrimitiveId) || '未命名模块')}（${edges}）`;
    }).join('；')}。仅收缩侵入固定障碍的框边到障碍边界+间隙，模块全部真实内容仍完整在框内，无内容裁剪。`);
  }
  const frameConflicts = (d.plan && Array.isArray(d.plan.skipped) ? d.plan.skipped : [])
    .filter((item) => item && item.target === 'sch.add_rectangle' && item.evidence && item.evidence.issueType === 'module-frame-conflict');
  if (frameConflicts.length) {
    push(`- 残余模块框几何冲突（${frameConflicts.length} 个，自动不生成框）：${frameConflicts.map((item) => inline(item.evidence.title || '未命名模块')).join('、')}；其完整内容包围盒与标题栏避让区/其他固定障碍真实重叠，且自动收缩任一框边都会切到真实内容、8 方向平移无空位，保留为已知残余并在此报告，不阻塞其他模块框；可由调用的大模型依据证据决定微调标签/说明文本位置或显式标题栏参数后重跑。`);
  }
  push('');
  push('### 标题栏几何与避让状态', '');
  const titleBlockPages = payload.titleBlockPages || [];
  if (titleBlockPages.length) {
    push('| 页面 | showTitleBlock | 避让状态 | geometry.source | reliable | confidence | derivation |');
    push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const page of titleBlockPages) {
      const geometry = page.titleBlockGeometry || {};
      push(`| ${inline((page.schematicName ? `${page.schematicName}/` : '') + (page.pageName || '未命名页面'))} | ${page.showTitleBlock === true ? 'true' : page.showTitleBlock === false ? 'false' : '未取得'} | ${code(page.titleBlockAvoidanceStatus || (geometry.source === 'not_applicable' ? 'not_applicable' : geometry.reliable === true ? 'ready' : 'manual'))} | ${code(geometry.source || 'unresolved')} | ${geometry.reliable === true ? 'true' : 'false'} | ${code(geometry.confidence || '未取得')} | ${inline(geometry.derivation || '未提供')} |`);
    }
    push('');
    push('#### 标题栏几何证据链（原始与变换 BBox / 模板与组件定位 / 文件指纹）', '');
    for (const page of titleBlockPages) {
      const geometry = page.titleBlockGeometry || {};
      const identity = geometry.pageIdentity || {};
      const template = geometry.template || {};
      const placement = geometry.placement || {};
      const explicit = geometry.explicit || null;
      const pageLabel = (page.schematicName ? `${page.schematicName}/` : '') + (page.pageName || '未命名页面');
      push(`- **${inline(pageLabel)}**：status=${code(geometry.status || page.titleBlockAvoidanceStatus || 'unknown')}，source=${code(geometry.source || 'unresolved')}，reliable=${geometry.reliable === true ? 'true' : 'false'}，confidence=${code(geometry.confidence || '未取得')}，derivation=${inline(geometry.derivation || '未提供')}。`);
      push(`  - 页面身份：pageKey=${code(identity.pageKey || page.pageUuid || '未取得')}，sourceFile=${code(identity.sourceFile || '未取得')}，sha256=${code(identity.sourceSha256 || '未取得')}，size=${identity.sourceSize === undefined || identity.sourceSize === null ? '未取得' : identity.sourceSize}，mtime=${code(identity.sourceMtimeMs ? new Date(identity.sourceMtimeMs).toISOString() : '未取得')}。`);
      if (geometry.pageBounds) {
        push(`  - 页面边界：${inline(formatBoxText(geometry.pageBounds))}（unit=${inline(geometry.pageBounds.unit || 'mm')}）；标题栏 BBox：${inline(geometry.titleBlockBox ? formatBoxText(geometry.titleBlockBox) : '未取得（不可靠/未就绪）')}；候选 BBox：${inline(geometry.candidateTitleBlockBox ? formatBoxText(geometry.candidateTitleBlockBox) : '未取得')}。`);
      } else {
        push('  - 页面边界：未取得；标题栏 BBox：未取得。');
      }
      if (template && template.title) {
        const table = template.table || {};
        push(`  - 模板定位：name=${code(template.title)}，documentUuid=${code(template.documentUuid || '未取得')}，deviceUuid=${code(template.deviceUuid || '未取得')}，recordId=${code(table.recordId || '未取得')}，start=(${table.startX ?? '未取得'},${table.startY ?? '未取得'})，rotation=${table.rotation ?? '未取得'}，rowSizes=${inline(JSON.stringify(table.rowSizes || []))}，colSizes=${inline(JSON.stringify(table.colSizes || []))}，tableWidth=${table.width === undefined ? '未取得' : commonRound(table.width)}，tableHeight=${table.height === undefined ? '未取得' : commonRound(table.height)}，tableDigest=${code(table.digest || '未取得')}。`);
      } else {
        push('  - 模板定位：未取得（页面源文件缺失、未含标题栏模板或解析失败）。');
      }
      if (placement && (placement.componentUuid || placement.recordIndex !== undefined)) {
        push(`  - 组件放置：componentUuid=${code(placement.componentUuid || '未取得')}，partId=${code(placement.partId || '未取得')}，x=${placement.x ?? '未取得'}，y=${placement.y ?? '未取得'}，rotation=${placement.rotation ?? '未取得'}，isMirror=${placement.isMirror === true ? 'true' : 'false'}。`);
      } else {
        push('  - 组件放置：未取得。');
      }
      const candidates = geometry.candidateTitleBlockBoxes || [];
      if (candidates.length) {
        push(`  - 未校准候选（共 ${candidates.length} 个，落入页面 ${candidates.filter((item) => item.insidePage).length} 个；不得择优猜测）：${candidates.map((item) => `${item.convention}=${formatBoxText(item.box)}${item.insidePage ? '' : '(越界)'}`).join('；')}。`);
      }
      const calibration = geometry.calibration || (geometry.embeddedDerivation && geometry.embeddedDerivation.calibration) || null;
      if (calibration) {
        push(`  - 校准规则：matchedEntryId=${code(calibration.matchedEntryId || '未取得')}，verified=${calibration.verified === true ? 'true' : 'false'}，referenceBox=${inline(calibration.referenceBox ? formatBoxText(calibration.referenceBox) : '未取得')}，transform=${inline(calibration.transform ? JSON.stringify(calibration.transform) : '未取得')}。`);
      } else {
        push('  - 校准规则：未命中（内嵌模板推导仅证据候选 evidence-only）。');
      }
      if (explicit && (explicit.metadata || explicit.failureReasons)) {
        const meta = explicit.metadata || {};
        push(`  - 显式 BBox：method=${code(meta.method || '未取得')}，confirmedBy=${code(meta.confirmedBy || '未取得')}，confirmedAt=${code(meta.confirmedAt || '未取得')}，coordinateBasis=${inline(meta.coordinateBasis || '未取得')}，evidenceFile=${code(explicit.evidence && explicit.evidence.declared || '未取得')}，evidenceSha256=${code(explicit.evidence && explicit.evidence.sha256 || '未取得')}，reason=${inline(meta.reason || '未取得')}。`);
      } else if (geometry.explicit && geometry.explicit.ignored) {
        push(`  - 显式 BBox：已被忽略（${inline(geometry.explicit.reason || '自动解析成功优先')}）。`);
      }
      if (geometry.lineage) {
        const lineage = geometry.lineage;
        push(`  - 保存后血缘沿用：${inline(lineage.reason || '未说明')}；beforeSha256=${code(lineage.beforeSourceSha256 || '未取得')}，afterSha256=${code(lineage.afterSourceSha256 || '未取得')}。`);
      }
      const reasons = geometry.failureReasons || [];
      push(`  - 失败/阻塞原因：${reasons.length ? reasons.map(code).join('、') : '无'}；evidenceDigest=${code(geometry.evidenceDigest || '未取得')}。`);
    }
  } else {
    push('- 未取得标题栏几何记录。');
  }
  push('');
  const titleBlockBlocked = titleBlockPages.some((page) => {
    const status = page.titleBlockAvoidanceStatus || (page.titleBlockGeometry && page.titleBlockGeometry.source === 'not_applicable' ? 'not_applicable' : 'manual');
    return status === 'manual' || status === 'blocked';
  });
  const relatedSkipped = (d.plan && Array.isArray(d.plan.skipped) ? d.plan.skipped : [])
    .filter((item) => item && (item.target === 'sch.add_rectangle' || item.target === 'sch.remove_rectangle'));
  const allModulesOk = modules.length > 0 && modules.every((item) => (
    item.layoutStatus === 'ok'
    && (item.ownedContentCoverage || 0) >= 1 - 0.01
    && (item.missingOwnedContentCount || 0) === 0
    && (item.contentConflictCount || 0) === 0
    && (item.moduleOverlapCount || 0) === 0
    && (item.borderConflictCount || 0) === 0
    && item.titlePlacementOk === true
    && item.titlePolicySatisfied === true
  ));
  const ruleBlocks = payload.moduleRuleStatus && !['pass'].includes(payload.moduleRuleStatus);
  const reasonable = allModulesOk
    && !titleBlockBlocked
    && !ruleBlocks
    && relatedSkipped.length === 0;
  if (reasonable) {
    push('- 结论：**模块布局合理**（几何容差 0.01；标题策略 `preserve-original` 仅保证原标题在框内且安全内边距达标，不强制统一角落/统一 inset；如业务要求统一角落或统一 inset 须人工处理）。');
    const uniformCorner = modules.every((item) => item.titleCornerUniform === true);
    const uniformInset = modules.every((item) => item.titleInsetUniform === true);
    push(`- 标题角落一致性：${uniformCorner ? '已统一' : '未统一（当前策略允许保留原位置）'}；内边距一致性：${uniformInset ? '已统一' : '未统一（当前策略允许保留原位置）'}。`);
  } else {
    push('- 结论：**模块布局未完成，不能判定为合理。**');
    if (titleBlockBlocked) {
      push('- 标题栏阻塞：存在 `titleBlockAvoidanceStatus=manual/blocked` 的页面，标题栏几何不可用/来源校验失败，禁止宣称已避让标题栏。');
    }
    const missingObjects = modules.flatMap((item) => item.missingOwnedObjects || []);
    const intruding = modules.flatMap((item) => item.intrudingObjects || []);
    const borders = modules.flatMap((item) => (item.borderConflicts || []).map((conflict) => Object.assign({ module: item.module }, conflict)));
    if (missingObjects.length) {
      push(`- 缺失对象（${missingObjects.length} 项）：`);
      for (const object of missingObjects.slice(0, 20)) {
        push(`  - ${inline(object.module || '未命名模块')}：${inline(object.objectType || '对象')} ${code(object.objectId || '无ID')}${object.label ? `（${inline(object.label)}）` : ''} - ${inline(object.reason || '未完整包含')}`);
      }
      if (missingObjects.length > 20) push(`  - 其余 ${missingObjects.length - 20} 项见 after-audit.json / plan.json。`);
    }
    if (intruding.length) {
      push(`- 内容侵入（${intruding.length} 项）：`);
      for (const item of intruding.slice(0, 15)) {
        push(`  - ${inline(item.module || '未命名模块')} ← ${inline(item.foreignModule || '其他模块')} / ${inline(item.objectType || '对象')} ${code(item.objectId || '无ID')}：${inline(item.reason || '其他模块内容落入框内')}`);
      }
      if (intruding.length > 15) push(`  - 其余 ${intruding.length - 15} 项见 after-audit.json / plan.json。`);
    }
    if (borders.length) {
      push(`- 边界/固定障碍阻塞（${borders.length} 项）：`);
      for (const conflict of borders.slice(0, 15)) {
        push(`  - ${inline(conflict.module || '未命名模块')}：${inline(conflict.kind || '障碍')} ${code(conflict.id || conflict.label || '无ID')} - ${inline(conflict.reason || conflict.label || '存在冲突')}`);
      }
      if (borders.length > 15) push(`  - 其余 ${borders.length - 15} 项见 after-audit.json / plan.json。`);
    }
    if (relatedSkipped.length) {
      push(`- 计划跳过/人工阻塞（${relatedSkipped.length} 项）：`);
      for (const item of relatedSkipped.slice(0, 15)) {
        const data = item.evidence || {};
        push(`  - ${inline(item.target || '动作')}：${inline(item.reason || '未提供原因')}${data.title ? `（模块：${inline(data.title)}）` : ''}`);
        const blocking = Array.isArray(data.blockingObjects) ? data.blockingObjects : [];
        for (const object of blocking.slice(0, 5)) {
          push(`    - 阻塞对象：${inline(object.kind || '对象')} ${code(object.id || object.label || '无ID')}${object.source ? `（来源 ${inline(object.source)}）` : ''}${object.reason ? ` - ${inline(object.reason)}` : ''}`);
        }
        if (data.existingFrameIssue) {
          push(`    - 既有框：${code(data.existingFrameIssue.frameId || '无ID')}，覆盖率 ${(Number(data.existingFrameIssue.coverage || 0) * 100).toFixed(1)}%，可受控修复=${data.existingFrameIssue.repairable === true ? '是' : '否'}；${inline(data.existingFrameIssue.repairHint || '')}`);
        }
        if (data.titleBlockGeometry && data.titleBlockGeometry.reliable !== true) {
          push(`    - 标题栏几何：source=${code(data.titleBlockGeometry.source || 'unresolved')}，${inline(data.titleBlockGeometry.derivation || '需人工确认')}`);
        }
      }
      if (relatedSkipped.length > 15) push(`  - 其余 ${relatedSkipped.length - 15} 项见 plan.json。`);
    }
    push(`- 人工处理建议：${inline((payload.rule && payload.rule.suggestion) || '请根据缺失对象、阻塞对象与标题栏状态恢复备份、人工删除旧框或人工确认。')}`);
  }
  push('');
}

function renderSilkManualDetail(d, push) {
  const afterRule = ruleById(d.afterAudit, 'pcb_silk_no_overlap');
  const beforeRule = ruleById(d.beforeAudit, 'pcb_silk_no_overlap');
  const rule = afterRule || beforeRule;
  if (!rule) return;
  const data = ruleEvidenceData(rule, (item) => item && (Array.isArray(item.collisionGroups) || Array.isArray(item.samples)));
  if (!data) return;
  const metrics = Object.assign({}, rule.metrics || {}, data);
  const total = metrics.totalCollisionCount;
  const actionable = metrics.actionableAutoCollisionCount;
  const residual = metrics.builtinLayoutResidualCount;
  const outside = metrics.builtinSilkOutsideBoardCount || 0;
  const padPad = metrics.padPadOverlapCount || 0;
  const overhang = metrics.connectorOverhangCount || 0;
  const actionableGroups = (metrics.collisionGroups || []).filter((group) => group.group === 'actionable-auto');
  const residualGroups = (metrics.collisionGroups || []).filter((group) => group.group === 'builtin-layout-residual');
  if (total === undefined && !actionableGroups.length && !residualGroups.length) return;
  push('', '#### 丝印遗留项与人工确认分类（pcb_silk_no_overlap）', '');
  push(`- 真实丝印碰撞总数：${total === undefined ? '未取得' : total} ＝ 自动可修复位号/板级项 ${actionable === undefined ? '未取得' : actionable} ＋ 封装内建布局遗留项 ${residual === undefined ? '未取得' : residual}（碰撞对去重）。`);
  push(`- 结构化计数口径：\`silkAutoFixableCount\`=${actionable === undefined ? '未取得' : actionable}，\`silkBuiltinResidualCount\`=${residual === undefined ? '未取得' : residual}（\`silk-builtin-geometry\` ${metrics.silkBuiltinGeometryResidualCount === undefined ? '未取得' : metrics.silkBuiltinGeometryResidualCount} / \`silk-builtin-pad\` ${metrics.silkBuiltinPadResidualCount === undefined ? '未取得' : metrics.silkBuiltinPadResidualCount} / \`silk-builtin-via\` ${metrics.silkBuiltinViaResidualCount === undefined ? '未取得' : metrics.silkBuiltinViaResidualCount}），\`padPadRiskCount\`=${metrics.padPadRiskCount === undefined ? padPad : metrics.padPadRiskCount}，\`manualReviewCount\`=${metrics.manualReviewCount === undefined ? '未取得' : metrics.manualReviewCount}（均从当前快照实时重算）。`);
  push(`- 内建丝印越出板框：${outside}（单独呈现，不混入碰撞总数）；连接器结构悬出：${overhang}（人工确认项）；焊盘-焊盘重叠：${padPad} 对（独立人工布局诊断，不抵消丝印碰撞）。`);
  const coverage = metrics.silkCoverage || {};
  const ignoredText = metrics.textTraceIgnoredCount || 0;
  const ignoredBoard = metrics.silkGeometryTraceIgnoredCount || 0;
  const ignoredBuiltin = metrics.builtinSilkTraceIgnoredCount || 0;
  const ignoredVia = metrics.coveredViaIgnoredCount || 0;
  push(`- silkCoverage.complete=${coverage.complete === true ? 'true' : coverage.complete === false ? 'false' : '未取得'}；范围：${inline(coverage.scope || metrics.silkCoverageScope || '可见位号、板级 3/4 层丝印与顶层组件封装内建丝印')}；忽略计数：盖油走线（位号/板级 ${ignoredText + ignoredBoard}、封装内建 ${ignoredBuiltin}），盖油过孔 ${ignoredVia}；内建记录 ${metrics.builtinSilkRecordCount || '未取得'} 条、可测几何 ${metrics.builtinSilkGeometryCount || '未取得'} 条。`);
  if (actionableGroups.length || residualGroups.length) {
    push('', '| 分类 | 类别 | 数量 | 严重度 | 可处理方式 | 涉及器件/封装 | 典型样本 |');
    push('| --- | --- | ---: | --- | --- | --- | --- |');
    for (const group of [...residualGroups, ...actionableGroups]) {
      const components = (group.components || []).slice(0, 8).map((item) => `${item.designator || item.componentId || '未知'}${item.footprint ? `(${item.footprint})` : ''}×${item.count}`).join('、') || '-';
      const samples = (group.samples || []).slice(0, 3).map((sample) => {
        const loc = sample.coordinate ? `@(${sample.coordinate.x},${sample.coordinate.y})` : '';
        const src = sample.sourceContent || sample.sourceId || sample.sourceType || '-';
        const tgt = sample.targetId || sample.targetType || '-';
        return `${src}->${tgt}${loc}`;
      }).join('；') || '-';
      push(`| ${inline(group.group === 'builtin-layout-residual' ? '封装内建布局遗留' : '自动可修复')} | ${code(group.category || '-')} | ${group.count || 0} | ${inline(group.severity || '-')} | ${inline(group.actionability || '-')} | ${inline(components)} | ${inline(samples)} |`);
    }
    push('');
  }
  const offenders = metrics.residualOffenders || [];
  if (offenders.length) {
    push(`- 封装内建遗留高发器件（前 ${Math.min(offenders.length, 8)}）：${offenders.slice(0, 8).map((item) => `${inline(item.designator || '未知')}${item.footprint ? `(${inline(item.footprint)})` : ''}×${item.count}`).join('、')}。`);
  }
  const ignoredSamples = metrics.ignoredSamples || [];
  if (ignoredSamples.length) {
    push(`- 盖油走线/过孔忽略样本（最多 5 条，共 ${ignoredSamples.length} 条已记录）：${ignoredSamples.slice(0, 5).map((sample) => `${inline(sample.kind || 'ignored')}${sample.sourceId ? `:${inline(sample.sourceId)}` : ''}${sample.targetId ? `->${inline(sample.targetId)}` : ''}`).join('；')}。`);
  }
  const padPadSamples = metrics.padPadOverlapSamples || [];
  if (padPadSamples.length) {
    push(`- 焊盘-焊盘重叠诊断样本（独立人工项，共 ${padPad} 对）：`);
    push('', '| 左焊盘 | 左器件/封装 | 右焊盘 | 右器件/封装 | 重叠面积 |', '| --- | --- | --- | --- | ---: |');
    for (const sample of padPadSamples.slice(0, 6)) {
      const left = sample.leftComponent || {};
      const right = sample.rightComponent || {};
      push(`| ${code(sample.leftPadId || '-')} | ${inline(`${left.designator || '-'}${left.footprint ? `(${left.footprint})` : ''}`)} | ${code(sample.rightPadId || '-')} | ${inline(`${right.designator || '-'}${right.footprint ? `(${right.footprint})` : ''}`)} | ${sample.overlapArea === undefined ? '-' : sample.overlapArea} |`);
    }
  }
}

function renderKnownResidualRiskSection(d, push) {
  const silkRule = ruleById(d.afterAudit, 'pcb_silk_no_overlap') || ruleById(d.beforeAudit, 'pcb_silk_no_overlap');
  const drcRule = ruleById(d.afterAudit, 'pcb_drc') || ruleById(d.beforeAudit, 'pcb_drc');
  const copperRule = ruleById(d.afterAudit, 'pcb_copper_clearance') || ruleById(d.beforeAudit, 'pcb_copper_clearance');
  // 铺铜条件判断是 plan 阶段产物：即使 audit 规则缺失（异常/精简渲染），只要存在建议或动作也要呈现。
  const copperAdvice = (d.plan && d.plan.copperPourAdvice) || null;
  const copperPlanActions = (d.plan && Array.isArray(d.plan.actions)) ? d.plan.actions : [];
  const hasCopperPourAction = copperPlanActions.some((item) => item && item.type === 'pcb.add_copper_pour');
  if (!silkRule && !drcRule && !copperRule && !copperAdvice && !hasCopperPourAction) return;
  const silkData = ruleEvidenceData(silkRule, (item) => item && (item.silkAutoFixableCount !== undefined || Array.isArray(item.collisionGroups)))
    || ruleEvidenceData(silkRule, (item) => item && Array.isArray(item.samples))
    || {};
  const drcEvidence = ruleEvidenceData(drcRule, (item) => item && (item.officialDrcViolationCount !== undefined || item.totalCount !== undefined))
    || ruleEvidenceData(drcRule, (item) => item && item.drcStatus !== undefined)
    || {};
  const copperEvidence = ruleEvidenceData(copperRule, (item) => item && (item.officialDrcViolationCount !== undefined || item.totalCount !== undefined))
    || {};
  const pick = (...values) => values.find((value) => value !== undefined && value !== null);
  const auto = pick(silkData.silkAutoFixableCount, silkData.actionableAutoCollisionCount, silkRule && silkRule.metrics && silkRule.metrics.silkAutoFixableCount, silkRule && silkRule.metrics && silkRule.metrics.actionableAutoCollisionCount);
  const residual = pick(silkData.silkBuiltinResidualCount, silkData.builtinLayoutResidualCount, silkRule && silkRule.metrics && silkRule.metrics.silkBuiltinResidualCount, silkRule && silkRule.metrics && silkRule.metrics.builtinLayoutResidualCount);
  const geo = pick(silkData.silkBuiltinGeometryResidualCount, silkRule && silkRule.metrics && silkRule.metrics.silkBuiltinGeometryResidualCount);
  const pad = pick(silkData.silkBuiltinPadResidualCount, silkRule && silkRule.metrics && silkRule.metrics.silkBuiltinPadResidualCount);
  const via = pick(silkData.silkBuiltinViaResidualCount, silkRule && silkRule.metrics && silkRule.metrics.silkBuiltinViaResidualCount);
  const padPad = pick(silkData.padPadRiskCount, silkData.padPadOverlapCount, silkRule && silkRule.metrics && silkRule.metrics.padPadRiskCount, silkRule && silkRule.metrics && silkRule.metrics.padPadOverlapCount);
  const overhang = pick(silkData.connectorOverhangCount, silkRule && silkRule.metrics && silkRule.metrics.connectorOverhangCount);
  const outside = pick(silkData.builtinSilkOutsideBoardCount, silkRule && silkRule.metrics && silkRule.metrics.builtinSilkOutsideBoardCount);
  const total = pick(silkData.totalCollisionCount, silkRule && silkRule.metrics && silkRule.metrics.totalCollisionCount);
  const manualReview = pick(silkData.manualReviewCount, silkRule && silkRule.metrics && silkRule.metrics.manualReviewCount);
  const show = (value) => (value === undefined || value === null ? '未取得' : value);
  const drcState = pick(drcEvidence.drcState, drcEvidence.drcStatus, drcRule && drcRule.status);
  const drcTotal = pick(drcEvidence.officialDrcViolationCount, drcEvidence.totalCount, drcRule && drcRule.metrics && drcRule.metrics.officialDrcViolationCount, drcRule && drcRule.metrics && drcRule.metrics.drcTotal);
  const clearanceCount = pick(copperEvidence.clearanceCount, copperRule && copperRule.metrics && copperRule.metrics.clearanceCount);

  push('## 已知残余风险与 DRC 口径', '');
  if (silkRule) {
    push(`- 丝印（\`pcb_silk_no_overlap\` 状态 ${code(silkRule.status)}）：\`silkAutoFixableCount\`=${show(auto)}，\`silkBuiltinResidualCount\`=${show(residual)}（silk-builtin-geometry ${show(geo)} / silk-builtin-pad ${show(pad)} / silk-builtin-via ${show(via)}），\`padPadRiskCount\`=${show(padPad)}，\`connectorOverhangCount\`=${show(overhang)}，\`builtinSilkOutsideBoardCount\`=${show(outside)}，\`manualReviewCount\`=${show(manualReview)}。`);
    push(`- 丝印口径：真实碰撞总数 ${show(total)} ＝ 自动可修复位号/板级项 ${show(auto)} ＋ 封装内建布局遗留项 ${show(residual)}（碰撞对去重）。封装内建丝印与焊盘/轮廓碰撞为真实几何相交，禁止通过移动位号、删除封装图形、修改阈值或分类名伪装修复；自动处置走“按器件分组的最小逃逸移动 + 官方 DRC 硬门禁 + 失败回滚”，无法在 2mm 安全上限内整组分离的密集布局残余保留为结构化项。`);
    if (padPad !== undefined && padPad !== null && padPad !== 0) {
      push(`- 焊盘-焊盘重叠 ${padPad} 对：与丝印残余同一分组逃逸链路处理（移动其中较小/非连接器件，DRC 失败回滚）；若安全上限内无法分离则保留结构化残余并建议更换封装/人工布局。`);
    }
    const planSilkMoves = (d.plan && Array.isArray(d.plan.actions) ? d.plan.actions : [])
      .filter((item) => item && item.type === 'pcb.move_component');
    const planSilkResiduals = (d.plan && Array.isArray(d.plan.skipped) ? d.plan.skipped : [])
      .filter((item) => item && /^silk-residual/.test(item.target || ''));
    if (planSilkMoves.length) {
      push(`- 本次自动修复计划：生成 ${planSilkMoves.length} 个 \`pcb.move_component\` 分组动作（每器件 1 个，PCB 单位 mil，上限 2mm≈78.74mil）：${planSilkMoves.map((item) => `${inline(item.target && item.target.designator || item.params && item.params.primitiveId)}→(${item.params.x},${item.params.y}) ${item.placement && item.placement.offsetDistanceMm !== undefined ? item.placement.offsetDistanceMm + 'mm' : ''}`).join('；')}；执行链路 clearRouting→move→autoRouting→DRC，失败自动回滚且单器件失败隔离。`);
    }
    if (planSilkResiduals.length) {
      push(`- 安全上限内无法整组分离的结构化残余（${planSilkResiduals.length} 组，dense-layout-residual）：${planSilkResiduals.map((item) => inline((item.evidence && item.evidence.designator) || item.target)).join('、')}；每组含最佳逃逸向量与候选证据，可由大模型选择 \`pcb.swap_footprint\`（当前 CLI 无 API、需人工客户端操作）、人工布局，或显式授权更大偏移后重跑。`);
    }
    const stampMoves = (d.plan && Array.isArray(d.plan.actions) ? d.plan.actions : [])
      .filter((item) => item && item.type === 'sch.modify_string');
    if (stampMoves.length) {
      const rbItems = d.readback && Array.isArray(d.readback.items) ? d.readback.items : [];
      push(`- 技能戳文本自愈（黑字压框修复）：${stampMoves.map((item) => {
        const from = item.placement && item.placement.from;
        const to = item.params || {};
        const rb = rbItems.find((r) => r && r.actionId === item.id);
        const persistNote = rb && rb.ok === false
          ? '；⚠️ 新会话回读未确认持久化（当前 EDA 原理图文本写入通道可能不落盘）：可在 EDA 客户端手动把该 JLC-EDA-LIVE 戳文本拖离框边或删除，不影响设计/DRC'
          : '；回读已确认迁移与新文案';
        return `${code(item.params && item.params.primitiveId)} 计划由 (${from ? from.x : '?'},${from ? from.y : '?'}) 迁至 (${to.x},${to.y})，内容刷新为本次实时 ERC/审计计数${persistNote}`;
      }).join('；')}；戳文本为技能元数据，迁移不触碰用户设计内容。`);
    }
    const relayoutActions = (d.plan && Array.isArray(d.plan.actions) ? d.plan.actions : [])
      .filter((item) => item && (item.type === 'pcb.auto_relayout' || item.type === 'pcb.apply_layout_plan'));
    if (relayoutActions.length) {
      push(`- PCB 全局重布局兜底：${relayoutActions.map((item) => code(item.type)).join('、')}；执行 clearRouting→批量/原生布局→autoRouting→官方 DRC=0 硬门禁，DRC 非零自动回滚全部坐标。注意原生 \`autoLayout\` 为无参数盲排，可能移动 J1/J2/SW1 等机械锚点；优先使用大模型基于 \`layout-manifest.json\` 产出的 \`pcb-layout-plan/v1\`（锚点固定、按模块对齐）。`);
    }
    const relayoutEscalation = (d.plan && Array.isArray(d.plan.skipped) ? d.plan.skipped : [])
      .find((item) => item && item.target === 'pcb.auto_relayout');
    if (relayoutEscalation) {
      push(`- 全局重布局升级提示：${inline(relayoutEscalation.reason || '')}`);
    }
    const candidates = Array.isArray(silkData.modelActionCandidates) ? silkData.modelActionCandidates : [];
    if (candidates.length) {
      const decision = candidates[0] && candidates[0].automatedDecision || {};
      push(`- 自动判定结论（丝印/焊盘候选）：decision=${code(decision.decision || '未取得')}，executableAutomatically=${decision.executableAutomatically === true ? 'true' : 'false'}；链路：${inline(decision.pipeline || silkData.modelDecisionNote || '未提供')}`);
      const routed = candidates
        .map((item) => ((Array.isArray(item.routingEvidence) ? item.routingEvidence : [item.routingEvidence]).filter((r) => r && r.connectedTrackCount > 0)))
        .flat();
      const uniqueRouted = [...new Map(routed.map((r) => [r.designator, r])).values()];
      if (uniqueRouted.length) {
        push(`- 连通性证据：${uniqueRouted.map((r) => `${r.designator} ${r.connectedTrackCount} 条铜轨（${(r.nets || []).join('/')}）`).join('；')}；移动后的走线连通由 apply 事务 clearRouting→autoRouting 重建并以官方 DRC 零违规为门禁。`);
      }
    }
  } else {
    push(`- 丝印残余项：${missing('pcb_silk_no_overlap 审计结果', null)}。`);
  }
  push(`- 官方 DRC：state=${code(show(drcState))}，官方 DRC 违规数=${show(drcTotal)}；Clearance Error 组=${show(clearanceCount)}（来自实时 \`pcb.drc\`）。`);
  const islandRule = ruleById(d.afterAudit, 'pcb_remove_island') || ruleById(d.beforeAudit, 'pcb_remove_island');
  const pourMetrics = islandRule && islandRule.metrics || {};
  if (pourMetrics.copperPourStatus) {
    push(`- 铺铜判定（pours/poured/fills/regions 四通道实时采集 + collectionStatus 置信度）：status=${code(pourMetrics.copperPourStatus)}，confidence=${code(pourMetrics.copperPourConfidence || '未取得')}；覆铜定义 ${show(pourMetrics.pourCount)}、覆铜成品 ${show(pourMetrics.pouredCount)}、填充 ${show(pourMetrics.fillCount)}、实心区域 ${show(pourMetrics.regionCount)}；status=absent/high 才可报告“确认无铺铜”，unknown 表示采集不完整、禁止断言。`);
  }
  // 2026-12-30：铺铜条件判断建议（plan.copperPourAdvice）与受控铺铜动作摘要。
  if (copperAdvice) {
    const adviceState = copperAdvice.state || {};
    const adviceBounds = copperAdvice.boardBounds
      ? code(`${copperAdvice.boardBounds.width}×${copperAdvice.boardBounds.height}mil`)
      : '无';
    const adviceDrc = copperAdvice.drc
      ? code(`${copperAdvice.drc.status}/${copperAdvice.drc.totalCount === null || copperAdvice.drc.totalCount === undefined ? '未知' : copperAdvice.drc.totalCount}`)
      : '未取得';
    push(`- 自动铺铜条件判断：mode=${code(copperAdvice.mode)}，网络=${code(copperAdvice.net || '(无网络)')}，目标层=${code((copperAdvice.layers || []).map((layer) => `L${layer}`).join('+') || '未选择')}；铺铜状态=${code(`${adviceState.status || 'unknown'}/${adviceState.confidence || 'low'}`)}，板框=${adviceBounds}，板框轮廓源=${copperAdvice.outlineSourceAvailable === true ? '可用' : '不可用(矩形兜底)'}，网络存在=${copperAdvice.netAvailable === true ? '是' : '否'}，基线 DRC=${adviceDrc}；结论=${copperAdvice.ready === true ? '**全部条件满足**' : '**条件未全部满足**'}。`);
    if (copperAdvice.ready !== true && Array.isArray(copperAdvice.blockers) && copperAdvice.blockers.length) {
      push(`  - 未满足/阻断条件：${copperAdvice.blockers.map(inline).join('；')}`);
    }
    if (copperAdvice.mode === 'advise') {
      push(`  - 当前为默认**仅建议模式**，未创建任何铺铜；显式授权执行：${code(copperAdvice.enableCommand || '--pcb-copper-pour on')}（默认顶层+底层 GND 沿板框实心铺铜，建后重建铜皮并以 DRC=0 硬门禁，失败自动删除回滚；可用 --copper-pour-net/--copper-pour-layers/--copper-pour-inset-mil 覆盖）。`);
    } else if (copperAdvice.mode === 'on' && copperAdvice.ready !== true) {
      push('  - 已指定铺铜执行模式，但硬条件不满足，本轮未生成铺铜动作（见上方阻断条件与计划跳过项）。');
    }
  }
  const copperActions = copperPlanActions.filter((item) => item && item.type === 'pcb.add_copper_pour');
  if (copperActions.length) {
    push(`- 受控自动铺铜动作（${copperActions.length} 个，每层一个）：${copperActions.map((item) => {
      const cp = item.params || {};
      return `${code(item.id)} ${code(cp.net || 'NC')} ${code(`L${cp.layer}`)} ${inline(cp.pourName || '')}（${code(cp.fillMethod || 'solid')}）`;
    }).join('；')}。执行链：板框多边形 → pcb_PrimitivePour.create → 同会话回读 → rebuildCopperRegion 重建 → 官方 DRC=0 硬门禁；门禁失败删除新建铺铜、复检 DRC 并按隔离回滚留证，强制新会话回读 pours/poured。`);
  }
  const summaryRule = (id) => ruleById(d.afterAudit, id) || ruleById(d.beforeAudit, id);
  const summaryMetric = (id) => {
    const rule = summaryRule(id);
    return rule && rule.metrics ? rule.metrics : {};
  };
  const summaryIds = ['pcb_bom_consistency', 'pcb_ratlines', 'pcb_placement_rational', 'pcb_trace_width', 'pcb_ground_return', 'pcb_remove_island', 'pcb_via_reliability', 'pcb_pad_reliability', 'pcb_heat_via', 'pcb_silk_no_overlap', 'pcb_drc'];
  if (summaryIds.some((id) => summaryRule(id))) {
    const st = (id) => {
      const rule = summaryRule(id);
      return rule ? code(rule.status) : '未取得';
    };
    const width = summaryMetric('pcb_trace_width');
    const ground = summaryMetric('pcb_ground_return');
    const placement = summaryMetric('pcb_placement_rational');
    const via = summaryMetric('pcb_via_reliability');
    const island = summaryMetric('pcb_remove_island');
    const heat = summaryMetric('pcb_heat_via');
    const groundLayers = Array.isArray(ground.gndCopperLayers) && ground.gndCopperLayers.length
      ? ground.gndCopperLayers.map((layer) => `L${layer}`).join('/')
      : null;
    push('### 打样前关键复核摘要（自动汇总，不替代工程判断）', '');
    push(`- 网络/连接：${code('pcb_ratlines')}=${st('pcb_ratlines')}，${code('pcb_bom_consistency')}=${st('pcb_bom_consistency')}；打样前先确认原理图↔PCB 网络/封装/极性一致。`);
    push(`- 电源/地线宽：${code('pcb_trace_width')}=${st('pcb_trace_width')}，电源/地最小线宽 ${show(width.minPowerWidth)}mil（窄于 10mil ${show(width.narrowPower)} 段），信号最小线宽 ${show(width.minSignalWidth)}mil（窄于 8mil ${show(width.narrowSignal)} 段）；实际电流/铜厚/温升/过孔载流需按设计输入核算，线宽不是越宽越好。`);
    push(`- GND 回流与铺铜：${code('pcb_ground_return')}=${st('pcb_ground_return')}，${code('pcb_remove_island')}=${st('pcb_remove_island')}，铺铜状态 ${show(ground.copperPourStatus || island.copperPourStatus)}（${show(ground.copperPourConfidence || island.copperPourConfidence)}），GND 铺铜层 ${show(groundLayers)}，GND 过孔 ${show(ground.gndViaCount)} 个，底层非 GND 走线 ${show(ground.bottomNonGndLengthMil)}mil；检查孤岛/断裂/狭窄回流与底层参考完整性，功率地/信号地连接策略人工确认。`);
    push(`- 过孔/散热/布局：${code('pcb_via_reliability')}=${st('pcb_via_reliability')}（最小焊环 ${show(via.minRing)}mil），${code('pcb_pad_reliability')}=${st('pcb_pad_reliability')}，${code('pcb_heat_via')}=${st('pcb_heat_via')}（缺就近过孔 ${show(heat.insufficientCount)} 个），${code('pcb_placement_rational')}=${st('pcb_placement_rational')}（去耦/滤波电容 ${show(placement.decouplingCount)} 个，超 ${show(placement.thresholdMil)}mil ${show(placement.farDecouplingCount)} 个）。`);
    push(`- 丝印/DRC：${code('pcb_silk_no_overlap')}=${st('pcb_silk_no_overlap')}，${code('pcb_drc')}=${st('pcb_drc')}；先修复未连接、短路、间距与制造规则错误再打样。`);
    push('- 必须人工复核：实际电流/铜厚/温升与线宽载流、电容耐压/容量/纹波电流/温度等级、电阻功率/耐压、LED 极性与限流电阻、按键/连接器引脚定义/极性/焊盘间距/插拔空间、高压涉电的爬电距离/电气间隙/绝缘及热设计；当前快照不含这些设计输入，自动规则只给几何证据与定位线索。', '');
  }
  push('- 精确铜距：上一版独立焊盘形状级复核报告最小铜间距为 `6.02 mil`（VBUS / J2.1 焊盘，来源：旧版独立复核报告）；本 Skill 只读取实时官方 DRC，不重新执行焊盘形状级铜距重算，也不重提旧 D001 包围盒近似误报。若验收需要最新精确铜距，应由独立人工/工具复核并更新记录。');
  push('');
}

function renderPreflightSection(d, push) {
  const pf = d.preflight;
  if (!pf) return;
  push('## 预检结论与门禁', '');
  push(`- 预检 schema：${code(pf.schema || '未取得')}；生成时间：${code(pf.generatedAt || '未取得')}`);
  push(`- 是否满足真实工程正式修改门禁：${pf.readyForRealExecution === true ? '**全部通过（全自动流程可直接执行真实修改；备份、回读、回滚仍为硬证据门禁）**' : '**未通过，禁止在真实工程执行修改**'}`);
  push('', '| 门禁 | 结果 | 说明 |', '| --- | --- | --- |');
  for (const gate of pf.gates || []) {
    push(`| ${code(gate.id)} | ${gate.ok === true ? '通过' : '未通过'} | ${inline(gate.detail || '')} |`);
  }
  push('');
  const backup = pf.backup || {};
  const integrity = backup.integrity || {};
  push('### 备份与指纹校验', '');
  push(`- 选中备份：${code(backup.selected || '未取得')}；候选备份数：${(backup.candidates || []).length}；旧运行参考指纹：${code(backup.referenceFingerprintFile || '未取得')}。`);
  push(`- 备份完整性：ok=${integrity.ok === true ? 'true' : 'false'}；失败原因：${(integrity.failureReasons || []).length ? (integrity.failureReasons || []).map(code).join('、') : '无'}；与工程逐文件一致：${integrity.backupVsProject ? (integrity.backupVsProject.ok ? '是' : '否') : '未取得'}；与旧运行前指纹一致：${integrity.backupVsFingerprint ? (integrity.backupVsFingerprint.ok ? '是' : '否') : '未取得'}。`);
  const prov = pf.oldFrameProvenance || {};
  push('', '### 旧框来源闭环（只读）', '');
  push(`- 历史来源目录：${(pf.historyDirs || []).length ? (pf.historyDirs || []).map(code).join('、') : '无'}；可信旧框记录：${showValue(prov.trustedFrameCount)} 条。`);
  push(`- 当前既有矩形：${showValue(prov.existingRectangleCount)} 个（可信匹配 ${showValue(prov.trustedMatchedCount)}、未知 ${showValue(prov.unknownCount)}、ID/几何/样式不匹配 ${showValue(prov.trustedIdMismatchCount)}、非法几何 ${showValue(prov.invalidCount)}）；受控删除可用：${prov.repairAllowed === true ? '是' : '否'}。`);
  for (const item of (prov.unknownSamples || []).slice(0, 10)) {
    push(`  - ${code(item.primitiveId || '无ID')}（${inline(`${item.schematicName || ''}/${item.pageName || ''}`)}）：${inline(item.kind || 'unknown')} - ${inline(item.reason || '')}`);
  }
  const pp = pf.planPreview || {};
  push('', '### 计划预览（只读，不落地）', '');
  push(`- 计划有效：${pp.ok === true ? '是' : '否'}；动作数：${showValue(pp.actionCount)}；动作类型：${code(JSON.stringify(pp.actionTypes || {}))}；跳过项：${showValue(pp.skippedCount)}。`);
  if ((pp.validationErrors || []).length) push(`- 计划校验错误：${pp.validationErrors.map(inline).join('；')}`);
  if (pp.error) push(`- 计划生成错误：${inline(pp.error)}`);
  if (pp.autoRepair) {
    push(`- 自动受控修复：applied=${pp.autoRepair.applied === true ? 'true' : 'false'}；${inline(pp.autoRepair.reason || '未触发')}`);
  }
  if ((pp.residualModuleFrameConflicts || []).length) {
    push(`- 残余模块框几何冲突（${pp.residualModuleFrameConflicts.length} 个，不阻塞门禁，保留自动报告）：${pp.residualModuleFrameConflicts.map((item) => inline(`${item.title || item.target}（内容包围盒与标题栏角部重叠，矩形无法无冲突包围）`)).join('；')}`);
  }
  for (const item of (pp.skippedSchTargets || []).slice(0, 10)) {
    push(`  - ${code(item.target || '动作')}：${inline(item.reason || '')}（issueType=${inline(item.issueType || '未取得')}）`);
  }
  push(`- 计划动作清单（最多 30 条）：${(pp.actionIds || []).length ? pp.actionIds.slice(0, 30).map((item) => `${item.type || '动作'}:${item.id || '无ID'}`).join('、') : '无'}。`);
  push('');
}

function renderDesignatorAlignSection(d, push) {
  const rule = ruleById(d.afterAudit, 'pcb_designator_association')
    || ruleById(d.beforeAudit, 'pcb_designator_association');
  const align = (d.plan && d.plan.designatorAlign) || null;
  if (!rule && !align) return;
  const ruleData = ruleEvidenceData(rule, (item) => item && item.visibleDesignatorCount !== undefined) || {};
  const metrics = Object.assign({}, rule && rule.metrics || {}, ruleData);
  const mode = align && align.mode ? align.mode : 'auto';
  const candidates = align && Array.isArray(align.candidates)
    ? align.candidates
    : (Array.isArray(metrics.samples) ? metrics.samples : []);
  const show = (value) => (value === undefined || value === null ? '未取得' : value);
  push('## 位号丝印归属与近位归位', '');
  push(`- 审计规则 \`pcb_designator_association\` 状态：${code(rule ? rule.status : '未取得')}；模式：${code(mode)}；阈值：${inline(metrics.thresholdRule || (align && align.thresholdRule) || 'max(40, fontSize) mil')}；安全间距：${code(show(metrics.safetyMargin !== undefined ? metrics.safetyMargin : (align && align.safetyMargin)))} 单位。`);
  push(`- 可见位号 ${show(metrics.visibleDesignatorCount)} 个，可归属 ${show(metrics.ownedCount)} 个；判定远离所属器件 ${show(metrics.farCount)} 个、更贴近其他器件 ${show(metrics.ambiguousCount)} 个，合计需归位 ${show(metrics.issueCount !== undefined ? metrics.issueCount : (align && align.associationIssueCount))} 个；最大位号-器件间距 ${show(metrics.maxGapMil !== undefined ? metrics.maxGapMil : (align && align.maxGapMil))} mil。`);
  push(`- 位号文本朝向（倒置/镜像可读性）：审计倒置(180°) ${show(metrics.invertedCount !== undefined ? metrics.invertedCount : 0)} 个、镜像状态异常 ${show(metrics.mirroredCount !== undefined ? metrics.mirroredCount : 0)} 个（顶层 Layer3 应水平不镜像、底层 Layer4 应水平且镜像）；本次计划规范化 ${show(align && align.orientationPlannedCount !== undefined ? align.orientationPlannedCount : '未取得')} 个。`);
  const orientationIssues = align && Array.isArray(align.orientationIssues) ? align.orientationIssues : [];
  if (orientationIssues.length) {
    push(`  - 朝向异常位号：${orientationIssues.slice(0, 40).map((item) => `${inline(item.designator || item.primitiveId || '-')}(${show(item.rotation)}°${item.mirror ? ', 镜像' : ''} → 0°${item.expectedMirror ? ', 镜像' : ''}；${inline(item.reason || '')}；状态 ${inline(item.status || 'none')})`).join('；')}。`);
  }
  if (align) {
    push(`- 本次计划：生成位号归位/避让/朝向规范化动作 ${show(align.plannedCount)} 个，受上限延迟 ${show(align.deferredCount)} 个，无可用位置 ${show(align.noPositionCount)} 个；归位策略为在所属器件焊盘本体四周“贴近优先/居中优先/上·下优先于左·右”搜索，仅平移位号文本（保持字号/对齐）；倒置或镜像异常的位号文本会同时把朝向规范化为水平 0°（顶层不镜像、底层镜像），原位不安全时按最小位移寻找满足安全间距的位置；不移动器件、不改铜箔与走线、无需重布线；动作仍经 validatePlan 与执行端前置复核（安全间距/板框/不压焊盘与内建丝印）和新会话回读。`);
    if (mode === 'advise') {
      push(`- 当前为 \`--designator-align advise\` 仅建议模式：未生成位号归位动作；启用命令：${code('node scripts/run.js <工程.eprj3> --mode modify --designator-align auto')}。`);
    } else if (mode === 'off') {
      push('- 当前 `--designator-align off`：已禁用位号就近归位，仅保留审计证据。');
    }
  }
  if (candidates.length) {
    push('', '| 位号 | 所属器件 | 距所属器件(mil) | 阈值 | 最近其他器件(间距) | 判定 | 归位状态 | 归位后间距(mil) |');
    push('| --- | --- | ---: | ---: | --- | --- | --- | ---: |');
    for (const item of candidates.slice(0, 80)) {
      const other = item.nearestOtherDesignator
        ? `${inline(item.nearestOtherDesignator)}(${item.nearestOtherGapMil === null || item.nearestOtherGapMil === undefined ? '-' : item.nearestOtherGapMil})`
        : '-';
      push(`| ${inline(item.designator || item.primitiveId || '-')} | ${inline(item.ownerDesignator || '-')} | ${show(item.ownerGapMil)} | ${show(item.thresholdMil)} | ${other} | ${inline(item.reason || item.reasonBefore || '-')} | ${inline(item.status || '-')} | ${item.gapAfterMil === null || item.gapAfterMil === undefined ? '-' : item.gapAfterMil} |`);
    }
  }
  const alignActions = (d.plan && Array.isArray(d.plan.actions) ? d.plan.actions : [])
    .filter((action) => action && action.type === 'pcb.modify_attribute'
      && action.target && (action.target.autoDesignatorAlign === true
        || action.target.autoDesignatorOrientation === true
        || (action.placement && /association|orientation/.test(action.placement.alignStrategy || ''))));
  if (alignActions.length) {
    push('', `- 本次位号文本调整动作（${alignActions.length} 个，均为 \`pcb.modify_attribute\` 平移/朝向规范化位号文本）：${alignActions.slice(0, 60).map((action) => {
      const before = action.placement || {};
      const assoc = before.association || {};
      const orient = before.orientation || null;
      const orientationText = orient
        ? ` 朝向${orient.rotationBefore}°${orient.mirrorBefore ? '(镜像)' : ''}→${orient.rotationAfter}°${orient.mirrorAfter ? '(镜像)' : ''}${orient.relocated ? '(含平移)' : '(原位)'}`
        : '';
      return `${inline(action.target && action.target.designator || '')}:(${show(before.originalX)},${show(before.originalY)})→(${action.params.x},${action.params.y})${orientationText} 间距${show(assoc.ownerGapBeforeMil)}→${show(assoc.ownerGapAfterMil)}mil`;
    }).join('；')}。`);
  }
  push('');
}

function renderRoutingOptimizeSection(d, push) {
  const beforeRule = ruleById(d.beforeAudit, 'pcb_routing_clean');
  const afterRule = ruleById(d.afterAudit, 'pcb_routing_clean');
  const rule = afterRule || beforeRule;
  const rb = (d.plan && d.plan.routingBeautify) || null;
  const layout = (d.plan && d.plan.pcbLayoutAdvice) || (d.layoutManifest && d.layoutManifest.layoutAdvice) || null;
  if (!rule && !rb && !layout) return;
  const show = (value) => (value === undefined || value === null ? '未取得' : value);
  const metricsOf = (ruleObj) => {
    const m = ruleObj && ruleObj.metrics || {};
    return m;
  };
  const bm = metricsOf(beforeRule);
  const am = metricsOf(afterRule);
  const routingActions = (d.plan && Array.isArray(d.plan.actions) ? d.plan.actions : [])
    .filter((action) => action && action.type === 'pcb.beautify_routing');
  const layoutActions = (d.plan && Array.isArray(d.plan.actions) ? d.plan.actions : [])
    .filter((action) => action && action.type === 'pcb.apply_layout_plan');
  push('## 布线整洁度、45° 精简与路由感知布局', '');
  push(`- 规则 \`pcb_routing_clean\` 状态：修改前 ${code(beforeRule ? beforeRule.status : '未取得')} → 修改后 ${code(afterRule ? afterRule.status : '未取得')}（无修改轮次时以巡检/基线状态为准：${code(rule ? rule.status : '未取得')}）。`);
  const fmtT = (m) => `走线 ${show(m.copperLineCount !== undefined ? m.copperLineCount : m.lineCount)} 段/总长 ${show(m.totalLength)}mil/几何弯折 ${show(m.bendCounts && m.bendCounts.bends)} 个（45° ${show(m.bendCounts && m.bendCounts.diagonal45)}、直角 ${show(m.bendCounts && m.bendCounts.right)}、锐角 ${show(m.bendCounts && m.bendCounts.acute)}、斜角 ${show(m.bendCounts && m.bendCounts.oblique)}）/不必要弯折 ${show(m.unnecessaryBendCount)}/非45°线段 ${show(m.nonOctilinearSegmentCount)}/微短段 ${show(m.microSegmentCount)}/八方向绕行比 ${show(m.octilinearDetourRatio)}/同侧铜层异网走线穿越器件本体 ${show(m.traceComponentInterferenceCount)} 段（${show(m.traceComponentInterferenceComponentCount)} 个器件）`;
  if (beforeRule) push(`- 修改前基线：${fmtT(bm)}。`);
  if (afterRule && afterRule !== beforeRule) push(`- 修改后复检：${fmtT(am)}。`);
  if (rb) {
    const s = rb.summary || {};
    push(`- 本次计划（\`--pcb-routing-optimize ${show(rb.mode)}\`）：检测到 ${show(s.candidateCount)} 处可安全精简候选，本轮计划动作 ${show(s.plannedCount)} 个（每轮上限），顺延 ${show(s.deferredCount)} 个；全量候选净长度变化 ${show(s.totalGainMil)} mil（${show(s.totalOldLength)}→${show(s.totalNewLength)} mil）、弯折变化 ${show((s.totalNewBends || 0) - (s.totalOldBends || 0))} 个（${show(s.totalOldBends)}→${show(s.totalNewBends)}）；其中锐角拐角修复 ${show(s.acuteRepairCount || 0)} 处（长度上限 +40mil/处，合计增加 ${show(s.totalAcuteRepairExtraMil || 0)} mil）。`);
    push(`- 安全口径：常规精简仅重写同网同层、两端锚点（焊盘/过孔/分支/端点）之间的无分支子链，路径保持最短八方向（45°/90°）、长度不增、弯折不增、不新增微短段、与原走廊/障碍保持间距；锐角修复针对共享端点 <75° 的接入角，允许有界长度增量（≤40mil/处且 ≤1.5 倍）、弯折夹角至多 +1，且新射线与其余分支夹角须为 90°/135°/180°、其它锚点不新增锐角/斜角；执行端按“删旧段→建新段→重建既有铺铜成品→提交命令组→官方 DRC 增量门禁（以动作前实时 DRC 为基线禁止新增违规，基线 0 时等价 DRC=0）→失败恢复旧段并重建铺铜复检”事务处理，回读按新会话几何覆盖与相对基线无新增违规校验。启用命令：${code(rb.enableCommand || 'node scripts/run.js <工程.eprj3> --mode modify --pcb-routing-optimize auto')}。`);
    if (rb.suppressedByReroute) {
      push('- 同一计划包含会清线重布的器件移动/布局动作：本轮先执行重布，布线精简候选顺延到下一轮基于新快照继续。');
    }
    if (rb.skippedReasons && Object.keys(rb.skippedReasons).length) {
      push(`- 未改写/跳过统计：${code(JSON.stringify(rb.skippedReasons))}（如 locked=锁定线、mixed-width=线宽不一、no-safe-improvement=无更短/更少弯且不碰障碍的 45°/90° 候选）。`);
    }
    const cands = Array.isArray(rb.candidates) ? rb.candidates : [];
    if (cands.length) {
      push('', '| 网络 | 层 | 锚点起止(mil) | 旧长→新长(mil) | 旧弯→新弯 | 长度变化(mil) | 改写原因 |');
      push('| --- | ---: | --- | --- | --- | ---: | --- |');
      for (const item of cands.slice(0, 80)) {
        push(`| ${inline(item.net)} | ${item.layer} | (${item.from && item.from.x},${item.from && item.from.y})→(${item.to && item.to.x},${item.to && item.to.y}) | ${item.oldLength}→${item.newLength} | ${item.oldBends}→${item.newBends} | ${item.gainMil} | ${inline((item.reasons || []).join('+'))} |`);
      }
      push('');
    }
  }
  if (routingActions.length) {
    const appliedById = new Map(((d.applyResult && d.applyResult.actions) || []).map((a) => [a.id, a]));
    push(`- 本次走线精简动作（${routingActions.length} 个，均为 \`pcb.beautify_routing\` 删旧建新事务）：`);
    for (const action of routingActions.slice(0, 60)) {
      const pl = action.placement || {};
      const m = pl.metrics || {};
      const applied = appliedById.get(action.id) || {};
      push(`  - ${code(action.id || '动作')}：${inline(action.target && action.target.net || '')} L${show(action.target && action.target.layer)}，${show(m.oldSegments)} 段/${show(m.oldLength)}mil/${show(m.oldBends)} 弯 → ${show(m.newSegments)} 段/${show(m.newLength)}mil/${show(m.newBends)} 弯；执行状态=${code(applied.ok === true ? '成功' : applied.rolledBack === true ? '门禁失败已回滚' : applied.error ? '失败' : '未取得')}，回读=${code(applied.readbackValid === true ? '通过' : applied.readbackValid === false ? '未通过' : '未取得')}${applied.rolledBack === true ? '（已恢复旧走线并复检无新增 DRC 违规）' : ''}。`);
    }
  } else if (rb && rb.mode === 'advise') {
    push('- 当前为 `--pcb-routing-optimize advise` 仅建议模式：未生成走线精简动作；启用自动精简：`--pcb-routing-optimize auto`。');
  } else if (rb && rb.mode === 'off') {
    push('- 当前 `--pcb-routing-optimize off`：已禁用走线自动精简，仅保留审计证据。');
  }
  if (layout) {
    const mode = layout.mode || (d.plan && d.plan.routingBeautify && d.plan.routingBeautify.mode) || 'advise';
    push('', `### 路由感知器件布局建议（pcb-layout-advice/v1）`, '');
    push(`- 评分口径：平移以“相关网络总半周长 HPWL 变化 + 同侧铜层异网走线穿越器件本体干扰 + 位移惩罚（0.08/mil）”综合评分，只对非固定器件在 10mil 网格上搜索 ≤${show(layout.maxDisplacementMil)}mil 的平移；旋转精简仅针对 2 引脚、非铺铜网络、非固定且绕本体中心 180° 换向后封装包络一致的对称器件，按“受影响网络各焊盘到最近同网锚点（焊盘/过孔）的曼哈顿距离之和”降幅评分（阈值 ≥${show(layout.rotationAdvice && layout.rotationAdvice.minGainMil)} mil）；连接器/开关/已锁定/贴边器件保持在 fixedDesignators 不参与。`);
    push(`- 固定锚点（${show((layout.fixedDesignators || []).length)} 个）：${(layout.fixedDesignators || []).length ? layout.fixedDesignators.map(code).join('、') : '无'}；候选器件 ${show(layout.movableCount)}/${show(layout.componentCount)} 个；当前总 HPWL ${show(layout.totalHpwlMil)} mil；同侧铜层异网走线穿越器件本体 ${show(layout.traceComponentInterference && layout.traceComponentInterference.crossingLineCount)} 段（${show(layout.traceComponentInterference && layout.traceComponentInterference.affectedComponentCount)} 个器件）。`);
    if (layout.rotationAdvice) {
      push(`- 元器件旋转精简：候选 ${show(layout.rotationAdvice.candidateCount)} 个，建议 ${show(layout.rotationAdvice.suggestionCount)} 个，预估同网焊盘连线距离合计缩短 ${show(layout.rotationAdvice.totalGainMil)} mil；旋转后由执行端恢复所属位号原位/朝向（避免 EDA 随器件旋转位号导致倒置文本），只重布受影响网络。`);
    }
    push(`- 布局建议 ${show(layout.suggestionCount)} 条（平移 ${show(layout.translationSuggestionCount === undefined ? layout.suggestionCount : layout.translationSuggestionCount)} / 旋转 ${show(layout.rotationSuggestionCount || 0)}）；默认 \`--pcb-layout-optimize ${show(mode)}\`（auto=自动应用“旋转精简”与“消除异网走线穿越器件本体”的安全建议；on=应用全部靠前建议，但按局部重布份额≤60% 受影响走线分批、旋转精简独立成批优先落盘，其余顺延下一轮；advise=只建议；off=关闭），亦可把${d.layoutSuggestionPath ? ` ${code(d.layoutSuggestionPath)} ` : ' pcb-layout-suggestion.json '}通过 \`--pcb-layout-plan\` 回灌执行（执行端优先“受影响网络局部重布”：只清移动器件焊盘所属网络并调用 autoRouting({ RoutingNets }) 保留其余网络铜箔；不满足条件或局部结果不干净时自动回退整板 clearRouting→批量移动→autoRouting(显式 45°)→锐角质量门禁（默认允许新增 0 个，显式授权 \`--routing-acute-allowance N\` 可放宽并留证）→DRC=0 硬门禁，失败自动回滚）。`);
    if (layoutActions.length) {
      push(`- 本次已生成 \`pcb.apply_layout_plan\` 动作 ${layoutActions.length} 个：${layoutActions.map((a) => `${a.id || ''} 移动 ${(a.params && a.params.moves || []).length} 个器件`).join('；')}。`);
      for (const action of layoutActions) {
        const budget = action.placement && action.placement.localRerouteBudget;
        if (budget) {
          push(`- 局部重布预算（${code(action.id || '动作')}）：受影响走线 ${show(budget.affectedLines)}/${show(budget.totalLines)}（局部重布上限 ${show(budget.maxAffectedLines)} 条），受影响网络 ${show((budget.nets || []).length)} 个${(budget.nets || []).length ? `（${budget.nets.map(code).join('、')}）` : ''}，批次原因=${code(budget.batchReason || '-')}，局部重布可用=${code(budget.eligible === true ? '是' : '否')}${budget.reason && budget.reason !== 'eligible' ? `（${code(budget.reason)}）` : ''}。`);
        }
      }
      const appliedById = new Map(((d.applyResult && d.applyResult.actions) || []).map((a) => [a.id, a]));
      for (const action of layoutActions) {
        const applied = appliedById.get(action.id) || {};
        const rv = applied.returnValue || null;
        if (rv && (rv.rerouteScope || rv.localReroute)) {
          const lr = rv.localReroute || {};
          const scope = show(rv.rerouteScope);
          const detail = lr && lr.attempted
            ? `局部重布${lr.ok === true ? '已采用' : '未采用并回退整板'}（尝试 ${show(lr.attempts || 1)} 次）：受影响网络 ${show((lr.nets || []).length)} 个${(lr.nets || []).length ? `（${(lr.nets || []).map(code).join('、')}）` : ''}，清理旧走线 ${show(lr.deletedLines)} 段/过孔 ${show(lr.deletedVias)} 个，布通 ${show(lr.route && lr.route.successNetsCount)}/${show(lr.route && lr.route.totalNetsCount)} 个网络，锐角 ${show(lr.acuteCount)} 个（基线 ${show(lr.acuteBaselineCount)} 个）${lr.fallbackReason ? `，回退原因=${code(lr.fallbackReason)}` : ''}`
            : '整板清线重布（受影响网络占比超限/锁定/无焊盘网络或重布关闭，未启用局部重布）';
          push(`- 重布范围（${code(action.id || '动作')}）：${code(scope)}；${detail}。`);
        }
        const allowance = Number(action.params && action.params.acuteAllowance);
        if (Number.isFinite(allowance) && allowance > 0) {
          const guard = appliedById.get(action.id) && appliedById.get(action.id).returnValue && appliedById.get(action.id).returnValue.acuteGuard;
          push(`- 锐角门禁放宽（用户显式授权）：${code(action.id || '动作')} \`acuteAllowance=${allowance}\`${guard ? `；实际基线锐角 ${show(guard.baselineAcuteCount)} 个 → 重布锐角 ${show(guard.acuteCount)} 个（允许上限 ${show(guard.allowedAcuteCount)} 个），门禁结果=${code(guard.ok === true ? '通过' : '未通过')}` : '；门禁证据未取得'}。默认口径仍为允许新增 0 个。`);
        }
        if (rv && rv.designatorNormalize && rv.designatorNormalize.attempted) {
          const dn = rv.designatorNormalize;
          push(`- 旋转后位号朝向恢复（${code(action.id || '动作')}）：检查 ${show(dn.attempted)} 个，恢复 ${show(dn.restored)} 个，未变化 ${show(dn.unchanged)} 个，失败 ${show(dn.failed)} 个（按基线原位号位置/朝向恢复，避免 EDA 随器件旋转位号导致倒置文本）。`);
        }
      }
    }
    const suggestions = Array.isArray(layout.suggestions) ? layout.suggestions : [];
    if (suggestions.length) {
      push('', '| 位号 | 类型 | 封装 | 当前位置(mil) | 建议位置/旋转 | 位移(mil) | 预估缩短连线/换向收益(mil) | 干扰段数 | 置信度 | 说明 |');
      push('| --- | --- | --- | --- | --- | ---: | ---: | ---: | --- | --- |');
      for (const item of suggestions.slice(0, 40)) {
        const isRotation = item.kind === 'rotation';
        const target = isRotation
          ? `旋转 ${item.rotationBefore}°→${item.rotationAfter}°`
          : `(${item.to && item.to.x},${item.to && item.to.y})`;
        push(`| ${inline(item.designator || item.primitiveId)} | ${isRotation ? '旋转' : '平移'} | ${inline(item.footprint || '-')} | (${item.from && item.from.x},${item.from && item.from.y}) | ${target} | ${show(item.movedMil)} | ${show(isRotation ? item.routingGainMil : item.hpwlImprovementMil)} | ${show(isRotation ? '-' : item.interferenceBefore)} | ${inline(item.confidence || '-')} | ${inline(item.reason || '-')} |`);
      }
      push('');
    }
  }
  push('- 说明：本能力覆盖“可几何证明更短/更少弯且通过官方 DRC=0 的同网子链重写”“对称 2 引脚器件 180° 换向并使同网焊盘更贴近最近锚点的旋转精简”和“小范围网格平移的布局建议/受控重排”；不保证自动消除全部主观美化需求，密集板上的整板 45° 美化、电源平面/地分割/高速拓扑仍保留工程判断。', '');
}

function renderBoardFitAndThermalSection(d, push) {
  const plan = d.plan || {};
  const fit = plan.boardFitAdvice || null;
  const thermal = plan.thermalViaAdvice || null;
  const heatRule = ruleById(d.afterAudit, 'pcb_heat_via') || ruleById(d.beforeAudit, 'pcb_heat_via');
  if (!fit && !thermal && !heatRule) return;
  const show = (value) => (value === undefined || value === null ? '未取得' : value);
  const appliedById = new Map(((d.applyResult && d.applyResult.actions) || []).map((a) => [a.id, a]));
  const actions = Array.isArray(plan.actions) ? plan.actions : [];
  const outlineActions = actions.filter((a) => a && a.type === 'pcb.modify_board_outline');
  const thermalActions = actions.filter((a) => a && a.type === 'pcb.add_thermal_vias');
  // 计划候选状态与执行结果合并：已执行成功/回滚/失败不再显示为 planned。
  const thermalStatusOf = (item) => {
    const action = thermalActions.find((a) => a && a.target
      && String(a.target.designator) === String(item.designator)
      && String(a.target.padNumber) === String(item.padNumber));
    if (!action) return item.status;
    const applied = appliedById.get(action.id);
    if (!applied) return item.status;
    if (applied.rolledBack === true) return 'rolled-back（已回滚）';
    if (applied.error) return 'failed（失败）';
    if (applied.skipped) return item.status;
    if (applied.readbackValid === true) return 'applied（已添加）';
    return item.status;
  };
  const actionStatus = (id) => {
    const applied = appliedById.get(id) || {};
    if (!appliedById.has(id)) return '未执行/未取得';
    if (applied.rolledBack === true) return '门禁失败已回滚';
    if (applied.error) return '失败';
    if (applied.skipped) return '跳过';
    if (applied.readbackValid === true) return '成功';
    return '未取得';
  };
  push('## 板框空间利用、圆角轮廓与散热过孔', '');
  if (fit) {
    const shrink = fit.shrink || {};
    const margins = fit.margins || {};
    push(`- 板框适配模式：${code(fit.mode)}${fit.ready ? '（条件满足）' : ''}${fit.actionRequired === false ? '，当前板框已达标无需修改' : ''}。`);
    push(`- 空间分析（保留原有布局）：原板框 ${show(fit.boardBounds && fit.boardBounds.width)}×${show(fit.boardBounds && fit.boardBounds.height)}mil；内容（焊盘/过孔/走线/丝印/位号/字符，忽略完全在板外的连接器悬出部分）包围盒 ${show(fit.contentBounds && fit.contentBounds.width)}×${show(fit.contentBounds && fit.contentBounds.height)}mil，外缘留白 left/right/bottom/top = ${show(margins.left)}/${show(margins.right)}/${show(margins.bottom)}/${show(margins.top)}mil；内容包围盒面积占比 ${fit.areaUtilization !== null && fit.areaUtilization !== undefined ? `${Math.round(fit.areaUtilization * 10000) / 100}%` : '未取得'}。`);
    if (fit.note) push(`- 利用口径：${inline(fit.note)}`);
    push(`- 收缩方案：铜箔安全边距 ${show(fit.copperMarginMil)}mil / 丝印安全边距 ${show(fit.silkMarginMil)}mil → 可收缩 left/right/bottom/top = ${show(shrink.left)}/${show(shrink.right)}/${show(shrink.bottom)}/${show(shrink.top)}mil（合计 ${show(shrink.total)}mil；宽 ${show(shrink.widthMil)}mil、高 ${show(shrink.heightMil)}mil、面积约减 ${shrink.savedAreaRatio !== null && shrink.savedAreaRatio !== undefined ? `${Math.round(shrink.savedAreaRatio * 1000) / 10}%` : '未取得'}）；目标板框 ${show(fit.newBounds && fit.newBounds.width)}×${show(fit.newBounds && fit.newBounds.height)}mil，圆角 ${show(fit.cornerRadius)}mil（请求 ${show(fit.requestedCornerRadius)}mil${fit.radiusClamped ? `，受焊盘/走线安全间距约束自动收敛为 ${show(fit.maxSafeCornerRadius)}mil` : ''}）。`);
    push(`- 圆角轮廓：目标多边形源 ${code(JSON.stringify(fit.newPolygonSource || null))}；当前板框形态 ${code(fit.currentGeometry ? `${fit.currentGeometry.kind}${fit.currentGeometry.cornerRadius ? `(r=${fit.currentGeometry.cornerRadius}mil)` : ''}` : '未取得')}；既有铺铜 ${show((fit.poursToRebuild || []).length)} 个${(fit.poursToRebuild || []).length ? '（执行时按新板框轮廓重建并重建铜皮成品）' : ''}。`);
    if (Array.isArray(fit.blockers) && fit.blockers.length) push(`- 阻碍项：${fit.blockers.map(inline).join('；')}`);
    if (fit.mode === 'advise') push(`- 当前为 \`--pcb-board-fit advise\` 仅建议模式：未生成板框动作；显式授权启用：${code(fit.enableCommand || 'node scripts/run.js <工程.eprj3> --mode modify --pcb-board-fit auto')}。`);
    if (outlineActions.length) {
      push(`- 本次板框动作（${outlineActions.length} 个，\`pcb.modify_board_outline\` 事务：删旧铺铜/旧板框→建新圆角板框→按新轮廓重建既有铺铜→官方 DRC=0 硬门禁→失败恢复旧板框/旧铺铜并复检）：`);
      for (const action of outlineActions.slice(0, 10)) {
        const applied = appliedById.get(action.id) || {};
        push(`  - ${code(action.id || '动作')}：状态=${code(actionStatus(action.id))}，回读=${code(applied.readbackValid === true ? '通过' : applied.readbackValid === false ? '未通过' : '未取得')}${applied.rolledBack === true ? '（已恢复基线板框与旧铺铜并复检 DRC=0）' : ''}${applied.error ? `；${inline(applied.error)}` : ''}。`);
        if (Array.isArray(applied.warnings) && applied.warnings.length) push(`    - 告警：${applied.warnings.map(inline).join('；')}`);
      }
    }
  }
  if (thermal || heatRule) {
    if (thermal) {
      const candidates = Array.isArray(thermal.candidates) ? thermal.candidates : [];
      const planned = candidates.filter((item) => item.status === 'planned');
      const blocked = candidates.filter((item) => item.status === 'blocked');
      push(`- 散热过孔模式：${code(thermal.mode)}${thermal.ready ? '（条件满足）' : ''}；几何默认 ${show(thermal.viaGeometry && thermal.viaGeometry.holeDiameter)}/${show(thermal.viaGeometry && thermal.viaGeometry.diameter)}mil（孔径/外径），单焊盘最多 ${show(thermal.maxViasPerPad)} 个，距焊盘边≥${show(thermal.padEdgeInsetMil)}mil、孔间铜间隙≥${show(thermal.minViaGapMil)}mil；规则 \`pcb_heat_via\` 状态 ${code(heatRule ? heatRule.status : '未取得')}。`);
      if (Array.isArray(thermal.blockers) && thermal.blockers.length) push(`- 散热过孔阻碍项：${thermal.blockers.map(inline).join('；')}`);
      if (candidates.length) {
        push('', '| 位号 | 焊盘 | 网络 | 焊盘尺寸(mil) | 180mil 内 GND 过孔 | 计划过孔 | 计划/执行状态 | 说明 |');
        push('| --- | --- | --- | --- | ---: | --- | --- | --- |');
        for (const item of candidates.slice(0, 20)) {
          push(`| ${inline(item.designator)} | ${inline(item.padNumber)} | ${inline(item.net)} | ${show(item.padSize && Math.round(item.padSize.width))}×${show(item.padSize && Math.round(item.padSize.height))} | ${show(item.nearbyGndVias)} | ${item.vias && item.vias.length ? `${item.grid ? `${item.grid.rows}×${item.grid.cols}` : ''} ${item.vias.length} 个` : '-'} | ${inline(thermalStatusOf(item))} | ${inline(item.reason || (item.vias && item.vias.length ? `坐标 ${item.vias.map((v) => `(${v.x},${v.y})`).join(' ')}` : '-'))} |`);
        }
        push('');
      }
      if (thermal.mode === 'advise') push(`- 当前为 \`--pcb-thermal-via advise\` 仅建议模式：未生成散热过孔动作；显式授权启用：${code(thermal.enableCommand || 'node scripts/run.js <工程.eprj3> --mode modify --pcb-thermal-via auto')}。`);
      if (thermalActions.length) {
        push(`- 本次散热过孔动作（${thermalActions.length} 个，\`pcb.add_thermal_vias\` 事务：逐个建 GND 过孔→官方 DRC 增量门禁→失败删除新建过孔并复检回滚）：`);
        for (const action of thermalActions.slice(0, 20)) {
          const applied = appliedById.get(action.id) || {};
          push(`  - ${code(action.id || '动作')}：${inline(action.target && action.target.designator || '')}.${inline(action.target && action.target.padNumber || '')} ${(action.params && action.params.vias || []).length} 个 ${inline(action.params && action.params.net || '')} 过孔；状态=${code(actionStatus(action.id))}，回读=${code(applied.readbackValid === true ? '通过' : applied.readbackValid === false ? '未通过' : '未取得')}${applied.error ? `；${inline(applied.error)}` : ''}。`);
          if (Array.isArray(applied.warnings) && applied.warnings.length) push(`    - 告警：${applied.warnings.map(inline).join('；')}`);
        }
      }
    } else if (heatRule) {
      push(`- 规则 \`pcb_heat_via\` 状态：${code(heatRule.status)}（未启用散热过孔建议数据结构，按规则证据为准）。`);
    }
    push('- 说明：散热过孔只解决“大 GND 散热焊盘缺少就近接地过孔”的连通/散热路径问题；具体孔径/数量/塞孔或开窗工艺、热设计与制造说明仍保留工程判断。', '');
  }
}

function renderPcbStructureSection(d, push) {
  const rule = ruleById(d.afterAudit, 'pcb_structure_stackup') || ruleById(d.beforeAudit, 'pcb_structure_stackup');
  const snapshot = d.afterSnapshot || d.beforeSnapshot || null;
  const structure = snapshot && snapshot.pcb && snapshot.pcb.structure ? snapshot.pcb.structure : null;
  if (!rule && !structure) return;
  const m = rule && rule.metrics ? rule.metrics : {};
  const show = (value) => (value === undefined || value === null || value === '' ? '未取得' : value);
  const statusLabel = (status) => {
    const map = { pass: 'PASS', warning: 'WARNING', manual: 'MANUAL', blocked: 'BLOCKED', not_applicable: 'N/A', unknown: 'UNKNOWN', error: 'ERROR' };
    return map[status] || status || '未取得';
  };
  push('## PCB 层叠结构与多层专项检查', '');
  if (m.available !== true) {
    push(`- 结构识别：未取得可解析的工程层叠数据（${inline(m.error || (structure && structure.error) || rule && rule.evidence && rule.evidence[0] && rule.evidence[0].summary || '未提供')}）；不猜测实际层数，不套用两层/多层规则。`);
    push(`- 缺失项：${(m.missingParams || []).length ? m.missingParams.map(inline).join('；') : '层叠结构/层数/层类型/铜厚/介质/规则数据'}。`);
    push('- SI/PI/EMI/热与阻抗/差分保持人工复核；未仿真项不得标为验证通过。', '');
    return;
  }
  const stackup = m.stackup || {};
  const entries = Array.isArray(stackup.entries) ? stackup.entries : [];
  const domains = m.domains || {};
  const viaSummary = m.viaSummary || {};
  const board = m.board || {};
  push(`- 数据来源：${inline(m.source && m.source.file || '未取得')}${m.source && m.source.docUuid ? `（PCB 文档 ${inline(m.source.docUuid)}）` : ''}；规则模板 ${inline(m.rulesTemplate || '未取得')}（${show(m.rulesCount)} 条规则）。`);
  push(`- 自动识别实际铜层：**${m.layerCount === null || m.layerCount === undefined ? '未取得' : `${m.layerCount} 层`}**（${(m.layerNames || []).join('、') || '未取得'}）；未启用内层不计入实际层数。`);
  push(`- 板框/机械概览：板框 ${board.bounds ? `${Math.round((board.bounds.width || 0) * 1000) / 1000}×${Math.round((board.bounds.height || 0) * 1000) / 1000}mil` : '未取得'}；轮廓对象 ${show(board.outlineCount)}；器件 ${show(board.componentCount)}；焊盘 ${show(board.padCount)}；网络 ${show(board.netCount)}；过孔 ${show(board.viaCount)}；GND 覆铜层 ${(m.gndCopperLayers || []).length ? m.gndCopperLayers.map((layer) => `L${layer}`).join('/') : '无'}。`);
  push(`- 板厚/层叠：总厚约 ${show(stackup.totalThicknessMil)}mil（仅统计有厚度的铜层+介质层）；铜厚 ${(stackup.copperThicknessMil || []).join('/') || '未取得'}mil；介质厚度 ${(stackup.dielectricThicknessMil || []).join('/') || '未取得'}mil；对称性 ${stackup.symmetric === null || stackup.symmetric === undefined ? '未取得（数据不完整）' : stackup.symmetric ? '对称（铜厚/介质厚度偏差≤5%）' : '不对称（偏差>5%）'}。`);
  if (entries.length) {
    push('', '### 层叠结构表（工程源文件 LAYER/LAYER_PHYS 实时证据）', '');
    push('| 顺序 | 层ID | 层名 | 类型 | 作用 | 材料 | 厚度(mil) | 介电常数 εr | 损耗角 tanδ |');
    push('| ---: | ---: | --- | --- | --- | --- | ---: | ---: | ---: |');
    for (const entry of entries.slice(0, 40)) {
      push(`| ${show(entry.order)} | ${show(entry.layerId)} | ${inline(entry.name)} | ${inline(entry.layerType)} | ${inline(entry.role)} | ${inline(entry.material === null ? '未定义（铜箔/未填）' : entry.material)} | ${show(entry.thickness)} | ${show(entry.permittivity)} | ${show(entry.lossTangent)} |`);
    }
    push('');
  }
  const missingParams = Array.isArray(m.missingParams) ? m.missingParams : [];
  const unmodeled = Array.isArray(m.designInputsUnmodeled) ? m.designInputsUnmodeled : [];
  push(`- 结构参数缺失项：${missingParams.length ? missingParams.map(inline).join('；') : '无（工程内层定义/铜厚/介质/规则均已取得）'}。`);
  push(`- 未建模/未仿真的设计输入（不编造）：${unmodeled.length ? unmodeled.map(inline).join('；') : '无记录'}。`);

  push('', '### 过孔专项检查', '');
  const viaCounts = Object.entries(viaSummary.viaTypeCounts || {}).map(([key, count]) => `ViaType=${key}:${count}`).join('、') || '无';
  push(`- 过孔总数 ${show(viaSummary.total)}；${viaCounts}；非通孔 ${show(viaSummary.nonThroughViaCount)} 个；盲/埋孔规则 ${viaSummary.blindViaRulePresent && Number(viaSummary.blindViaDefsCount) > 0 ? `已定义 ${show(viaSummary.blindViaDefsCount)} 项` : '未定义任何盲/埋孔'}；结论 ${statusLabel(domains.via && domains.via.status)}：${inline(domains.via && domains.via.detail || '未取得')}。`);
  if (m.layerCount !== null && m.layerCount !== undefined && m.layerCount >= 4) {
    const inner = Array.isArray(m.innerPlaneSummary) ? m.innerPlaneSummary : [];
    push(`- 内层参考/电源平面证据：${inner.length ? inner.map((item) => `${inline(item.name)}(L${item.id}) 平面网络=${(item.planeNets || []).join('/') || '未识别'}，信号线=${item.hasSignalLines ? '有' : '无'}`).join('；') : '未取得内层铜层'}。`);
  } else {
    push('- 内层参考/电源平面：不适用（实际为两层板，无内层铜层；参考回流以顶层/底层 GND 铜面与走线证据为准）。');
  }

  push('', '### 分层适配检查矩阵（按实际层数执行，不混用规则）', '');
  push('| 检查域 | 状态 | 证据与边界 |');
  push('| --- | --- | --- |');
  const domainRows = [
    ['信号完整性 SI', domains.si],
    ['电源完整性 PI', domains.pi],
    ['EMI/EMC', domains.emi],
    ['热设计', domains.thermal],
    ['过孔专项', domains.via],
    ['制造工艺/DFM', domains.manufacture]
  ];
  for (const [label, item] of domainRows) {
    push(`| ${label} | ${statusLabel(item && item.status)} | ${inline(item && item.detail || '未取得')} |`);
  }
  push('');
  push('- 声明：官方 DRC 通过只代表实时 DRC 规则通过，**不代表 SI、PI、EMI/EMC 和热设计已验证通过**；未执行仿真的项目保持 MANUAL/N/A，不得改写为 PASS。');
  push(`- 自动优化/修改清单：本次可写动作由计划执行（见“修改动作与回读明细”），结构/层叠检查本身只读、不修改层数、层叠、铜厚、介质、阻抗或载流参数；${m.warnings && m.warnings.length ? `结构警告：${m.warnings.map(inline).join('；')}` : '结构警告：无'}。`);
  if (m.manualNotes && m.manualNotes.length) push(`- 人工复核事项：${m.manualNotes.map(inline).join('；')}。`);
  else push('- 人工复核事项：上述 SI/PI/EMI/热/制造域均保留工程判断；高电流载流、安规爬电/电气间隙、板厂工艺能力与完整制造包需人工确认。');
  const actions = d.applyResult && Array.isArray(d.applyResult.actions) ? d.applyResult.actions : [];
  push(`- 优化前后对比：结构/层叠为只读检查（层数/层叠/规则未改动）；本次实际修改动作 ${actions.length} 个${actions.length ? `（${actions.map((a) => a.type).join('、')}），修改前后规则状态与指标见“修改前后指标对比”及动作回读明细` : '，修改前后结构证据一致'}。`, '');
}

function renderBomCostStockSection(d, push) {
  const quote = d.bomQuote || null;
  const rule = ruleById(d.afterAudit, 'sch_bom_cost_stock') || ruleById(d.beforeAudit, 'sch_bom_cost_stock');
  if (!quote && !rule) return;
  const summary = quote && quote.summary || (rule && rule.metrics) || {};
  const items = quote && Array.isArray(quote.items) ? quote.items : [];
  const currency = quote && quote.currency || summary.currency || 'USD';
  const show = (value) => (value === undefined || value === null ? '未取得' : value);
  const money = (value) => (value === undefined || value === null ? '未取得' : `${currency} ${value}`);
  push('## 物料价格与库存对比及最优搭配', '');
  push(`- 数据源：${code(quote && quote.source || summary.source || '未取得')}；采集时间：${code(quote && quote.generatedAt || '未取得')}；币种：${code(currency)}；状态：${code(quote && quote.status || (rule ? rule.status : '未取得'))}${quote && quote.inputFile ? `；离线输入：${code(quote.inputFile)}` : ''}。`);
  if (quote && quote.priceSourceNote) push(`- 报价口径：${inline(quote.priceSourceNote)}`);
  if (quote && Array.isArray(quote.warnings) && quote.warnings.length) {
    push(`- 采集告警（${quote.warnings.length} 条）：${quote.warnings.slice(0, 12).map(inline).join('；')}`);
  }
  push(`- 汇总：BOM ${show(summary.rowCount)} 行 / ${show(summary.totalQuantity)} 个器件；有效报价 ${show(summary.quotedCount)} 行，未取得 ${show(summary.unknownCount)} 行；缺货 ${show(summary.outOfStockCount)} 行、库存不足 ${show(summary.shortageCount)} 行；建议保持 ${show(summary.keepCount)} 行、建议替换 ${show(summary.replaceCount)} 行、需人工确认 ${show(summary.manualCount)} 行。`);
  push(`- 成本对比：当前 BOM 估算成本 ${money(summary.currentTotalUsd)}，建议搭配成本 ${money(summary.recommendedTotalUsd)}，潜在节省 ${money(summary.savingsUsd)}（按 BOM 行数量与实时阶梯单价计算；存在未报价行时整单成本记为“未取得”${summary.quotedCurrentSubtotalUsd !== null && summary.quotedCurrentSubtotalUsd !== undefined ? `，已报价行小计：当前 ${money(summary.quotedCurrentSubtotalUsd)} → 建议 ${money(summary.quotedRecommendedSubtotalUsd)}` : ''}）。`);
  if (items.length) {
    push('', '| 行 | 位号 | 规格 | 封装 | 数量 | 现用料号 | 现单价 | 现成本 | 现库存 | 建议 | 推荐料号 | 推荐单价 | 推荐成本 | 节省 |');
    push('| ---: | --- | --- | --- | ---: | --- | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: |');
    for (const item of items) {
      const q = item.quote || {};
      const rec = item.recommendation || {};
      push(`| ${inline(item.rowNo || '-')} | ${inline((item.designators || []).join('/') || '-')} | ${inline(item.value || item.comment || '-')} | ${inline(item.footprint || '-')} | ${item.quantity} | ${code(item.supplierPart || '-')}${q.ok ? '' : '（未报价）'} | ${q.ok ? money(q.unitPrice) : '-'} | ${q.ok ? money(q.extendedCost) : '-'} | ${q.ok ? show(q.stock) : '-'} | ${inline(rec.action || 'unknown')} | ${code(rec.code || '-')} | ${money(rec.unitPrice)} | ${money(rec.extendedCost)} | ${money(rec.savingsUsd || 0)} |`);
    }
    push('');
    for (const item of items) {
      const rec = item.recommendation || {};
      const reasons = Array.isArray(rec.reasons) ? rec.reasons : [];
      const alts = Array.isArray(item.alternatives) ? item.alternatives : [];
      if (!reasons.length && !alts.length) continue;
      push(`### BOM 第 ${inline(item.rowNo || '-')} 行：${inline(item.value || item.comment || '')} / ${inline(item.footprint || '')}（${code(item.supplierPart || '-')}，位号 ${inline((item.designators || []).join('/') || '-')}，数量 ${item.quantity}）`, '');
      push(`- 现用料号报价：${item.quote && item.quote.ok ? `单价 ${money(item.quote.unitPrice)}、成本 ${money(item.quote.extendedCost)}、库存 ${show(item.quote.stock)}${item.quote.minBuyNumber ? `、最小起订 ${item.quote.minBuyNumber}（起订成本 ${money(item.quote.minOrderCost)}）` : ''}（来源 ${code(item.quote.source || '-')}）` : `未取得有效报价：${inline(item.quote && item.quote.error || '未知原因')}`}。`);
      push(`- 建议：${code(rec.action || 'unknown')} → ${code(rec.code || '-')}；${reasons.map(inline).join('；') || '无补充说明'}。`);
      if (alts.length) {
        push('', '| 候选料号 | 型号 | 品牌 | 封装 | 库存 | 单价 | 成本 | 降本差 | JLCPCB库 | 说明 |');
        push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |');
        for (const alt of alts.slice(0, 4)) {
          push(`| ${code(alt.code)} | ${inline(alt.model || '-')} | ${inline(alt.brand || '-')} | ${inline(alt.footprint || '-')} | ${show(alt.stock)} | ${money(alt.unitPrice)} | ${money(alt.extendedCost)} | ${money(alt.deltaExtendedCost === undefined || alt.deltaExtendedCost === null ? 0 : alt.deltaExtendedCost)} | ${inline(alt.libraryType || '-')} | ${inline(alt.description || '-')} |`);
        }
        push('');
      }
    }
  } else if (quote && quote.error) {
    push(`- 报价采集错误：${inline(quote.error)}`);
  } else if (quote && quote.status === 'disabled') {
    push('- 当前 `--bom-quote off`：未执行联网询价；可用 `--bom-quote online` 或 `--bom-quote-file <json>` 获取价格/库存对比。');
  }
  push('- 说明：价格与库存来自 LCSC / JLCPCB 公开接口的实时只读查询（USD；价格随阶梯数量变化，实际以下单页面为准）；等效替代仅按“同规格同封装 + 电容耐压不降/介质相同 + 精度不放宽”筛选，替换前仍须工程师确认耐压、介质、精度、温升与装配工艺。本技能只给出最优搭配建议与证据，不自动改写工程 BOM 或器件属性。');
  push('');
}

function showValue(value) {
  return value === undefined || value === null ? '未取得' : value;
}

function renderReport(data) {
  const d = data || {};
  const project = projectDetails(d);
  const cli = cliDetails(d);
  const failureStage = d.stage && d.stage !== 'complete' ? d.stage : null;
  const lines = [];
  const push = (...items) => lines.push(...items);
  const rules = [
    ...d.afterAudit && Array.isArray(d.afterAudit.rules) ? d.afterAudit.rules : [],
    ...d.beforeAudit && Array.isArray(d.beforeAudit.rules) ? d.beforeAudit.rules : []
  ];
  const ruleSource = d.afterAudit && Array.isArray(d.afterAudit.rules)
    ? d.afterAudit
    : d.beforeAudit && Array.isArray(d.beforeAudit.rules) ? d.beforeAudit : null;
  const beforeRuleMap = new Map(
    (d.beforeAudit && d.beforeAudit.rules || []).map((rule) => [rule.id, rule])
  );
  const afterRuleMap = new Map(
    (d.afterAudit && d.afterAudit.rules || []).map((rule) => [rule.id, rule])
  );

  push(`# ${d.mode === 'inspect' ? '巡检' : d.mode === 'preflight' ? '预检' : '修改'}报告 - ${inline(project.name)}`, '');
  push(`> 模式：${code(d.mode || 'unknown')}  `);
  push(`> 运行 ID：${code(d.runId || '未取得')}  `);
  push(`> 执行结果：${d.ok === true ? '成功' : d.ok === false ? '失败' : '未判定'}  `);
  push(`> 当前/失败阶段：${code(d.stage || 'unknown')}  `);
  push(`> 开始时间：${code(d.startedAt || '未取得')}  `);
  push(`> 完成时间：${code(d.finishedAt || jlc.localIso())}`, '');

  if (d.ok !== true) {
    push('## 失败结论', '');
    push(`- 失败阶段：${code(d.stage || 'unknown')}`);
    push(`- 错误信息：${inline(d.error || '未提供错误信息')}`);
    if (Array.isArray(d.failures) && d.failures.length) {
      push('- 阶段记录：');
      for (const failure of d.failures) {
        push(`  - ${code(failure.stage || 'unknown')}：${inline(failure.message || '未提供错误信息')}`);
      }
    }
    push('- 以下章节只展示本阶段之前实际取得的实时证据；缺失项明确标记为“未取得”，不使用预设结论。', '');
  }

  push('## 工程与运行环境', '');
  push('| 项目 | 值 |', '| --- | --- |');
  push(`| 工程名称 | ${inline(project.name || '未取得')} |`);
  push(`| 工程入口 | ${inline(project.index || '未取得')} |`);
  push(`| 工程目录 | ${inline(project.root || '未取得')} |`);
  push(`| projectId | ${code(project.projectId || '未取得')} |`);
  push(`| CLI 可执行文件 | ${inline(cli.bin || '未取得')} |`);
  push(`| CLI 版本 | ${inline(cli.version || '未取得')}${cli.fullVersion ? `（${inline(cli.fullVersion)}）` : ''} |`);
  push(`| 产物目录 | ${inline(d.artifactsDir || '未取得')} |`);
  push(`| 报告路径 | ${inline(d.reportPath || '未取得')} |`);
  push(`| 备份路径 | ${inline(d.backup && d.backup.path || `未创建${failureStage ? `（失败于 ${failureStage} 阶段）` : ''}`)} |`, '');

  push('## 设计文件指纹变化', '');
  if (!d.beforeFingerprint && !d.afterFingerprint) {
    push(missing('设计文件指纹', failureStage), '');
  } else {
    const rows = fileRows(d.beforeFingerprint, d.afterFingerprint, d.fingerprintDiff);
    push('| 文件 | 变化 | 前大小 | 后大小 | 前 SHA-256 | 后 SHA-256 |');
    push('| --- | --- | ---: | ---: | --- | --- |');
    if (!rows.length) {
      push('| 未发现可比较的设计文件 | 未比较 | - | - | - | - |');
    } else {
      for (const row of rows) {
        push(`| ${inline(row.path)} | ${row.status} | ${row.before ? row.before.size : '-'} | ${row.after ? row.after.size : '-'} | ${code(row.before ? row.before.sha256 : '未取得')} | ${code(row.after ? row.after.sha256 : '未取得')} |`);
      }
    }
    push('', `- 是否检测到设计文件变化：${d.fingerprintDiff ? (d.fingerprintDiff.anyChange ? '是' : '否') : '未比较'}`);
    push('');
  }

  push('## 会话归属与关闭状态', '');
  const sessions = d.sessions || {};
  const sessionRows = [
    sessionRow('修改前快照', d.beforeSnapshot && d.beforeSnapshot.meta && d.beforeSnapshot.meta.session),
    sessionRow('实时修改', d.applyResult && d.applyResult.session),
    sessionRow('强制新会话回读', d.afterSnapshot && d.afterSnapshot.meta && d.afterSnapshot.meta.session)
  ];
  push('| 阶段 | sessionId | owned | reused | origin | closed | closeResult |');
  push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const row of sessionRows) {
    push(`| ${inline(row.stage)} | ${code(row.sessionId || '未取得')} | ${row.owned === true ? 'true' : row.owned === false ? 'false' : '未取得'} | ${row.reused === true ? 'true' : row.reused === false ? 'false' : '未取得'} | ${inline(row.origin || '未取得')} | ${row.closed === true ? 'true' : row.closed === false ? 'false' : '未取得'} | ${inline(row.closeResult ? JSON.stringify(row.closeResult) : '未取得')} |`);
  }
  push('');
  if (sessions.finalSessionAudit) {
    const audit = sessions.finalSessionAudit;
    push(`- 本 Skill 创建的会话 ID：${(sessions.createdSessionIds || []).length ? sessions.createdSessionIds.map(code).join('、') : '无'}`);
    push(`- 结束后残留会话：${(audit.remainingCreatedSessionIds || []).length ? audit.remainingCreatedSessionIds.map(code).join('、') : '无'}`);
    push(`- 残留检查结果：${audit.ok ? '通过' : `未通过（${inline(audit.error || '存在残留会话或无法确认')}）`}`);
  } else {
    push(`- 残留检查结果：${missing('会话残留审计', failureStage)}`);
  }
  push('');

  push('## 强制新会话回读结论', '');
  const readback = d.readback || {};
  const rbItems = Array.isArray(readback.items) ? readback.items : [];
  const isolatedRbItems = rbItems.filter((it) => it && it.ok === true && it.rolledBack === true && it.isolatedFailure === true);
  const rbWarningEntries = rbItems
    .map((it) => ({ id: it.actionId || '-', type: it.type || '-', warnings: readbackWarningList(it) }))
    .filter((e) => e.warnings.length);
  push(`- 修改后快照是否强制新会话：${readback.forcedNewSession === true ? '是' : readback.forcedNewSession === false ? '否' : '未取得'}`);
  push(`- 回读项目 ID 一致：${readback.projectIdMatch === true ? '是' : readback.projectIdMatch === false ? '否' : '未取得'}`);
  push(`- 全部动作回读：${readback.ok === true ? '通过' : readback.ok === false ? '失败' : '未取得'}${isolatedRbItems.length ? `（其中 ${isolatedRbItems.length} 个动作被实时门禁拦截后已自动安全回滚，回滚后回读/DRC 复检通过，详见下表与动作日志）` : ''}`);
  if (rbItems.length) {
    push('', '| 动作 | 类型 | 结论 | 图元 ID | 不匹配项 | 说明 |');
    push('| --- | --- | --- | --- | --- | --- |');
    for (const item of rbItems) {
      const noteParts = [];
      if (item.error) noteParts.push(item.error);
      const warnCount = readbackWarningList(item).length;
      if (warnCount) noteParts.push(`警告 ${warnCount} 条（见下方回读警告）`);
      push(`| ${inline(item.actionId || '-')} | ${inline(item.type || '-')} | ${inline(readbackConclusion(item))} | ${code(item.primitiveId || '未取得')} | ${inline((item.mismatches || []).join(', ') || '无')} | ${inline(noteParts.join('；'))} |`);
    }
    if (rbWarningEntries.length) {
      push('', '### 回读警告与门禁回滚证据', '');
      for (const entry of rbWarningEntries) {
        for (const w of entry.warnings) push(`- **${inline(entry.id)} · ${inline(entry.type)}**：${inline(w)}`);
      }
    }
  } else {
    push('', missing('动作回读明细', failureStage));
  }
  push('');

  push('## 前后实时指标对比', '');
  if (!d.beforeSnapshot && !d.afterSnapshot) {
    push(missing('实时指标', failureStage), '');
  } else {
    const metricData = metricRows(d.beforeSnapshot, d.afterSnapshot);
    push('| 指标 | 修改前 | 修改后 |');
    push('| --- | --- | --- |');
    for (const item of metricData) {
      push(`| ${inline(item.name)} | ${inline(metricSummary(item.before))} | ${inline(metricSummary(item.after))} |`);
    }
    push('');
    const beforeDfm = dfmMetric(d.beforeSnapshot);
    const afterDfm = dfmMetric(d.afterSnapshot);
    push('### DFM 原始结论', '');
    push(`- 修改前：${code(beforeDfm ? beforeDfm.display : '未取得')}`);
    push(`- 修改后：${code(afterDfm ? afterDfm.display : '未取得')}`, '');
  }

  push('## 动作执行日志', '');
  if (!d.applyResult) {
    push(d.plan ? '计划已生成，但实时修改调用未产生结果。' : missing('动作执行日志', failureStage), '');
  } else if (!Array.isArray(d.applyResult.actions) || !d.applyResult.actions.length) {
    push(`- 执行阶段：${code(d.applyResult.phase || 'unknown')}`);
    push(`- 错误：${inline(d.applyResult.error || '无')}`);
    if (Array.isArray(d.applyResult.validationErrors) && d.applyResult.validationErrors.length) {
      push(`- 计划校验错误：${d.applyResult.validationErrors.map(inline).join('；')}`);
    }
    push('');
  } else {
    push(`- 执行阶段：${code(d.applyResult.phase || 'unknown')}`);
    push(`- 汇总：${code(JSON.stringify(d.applyResult.summary || {}))}`);
    push(`- 保存记录：${code(JSON.stringify(d.applyResult.saves || []))}`, '');
    for (const action of d.applyResult.actions) {
      push(`### ${inline(action.id || '未命名动作')} - ${inline(action.type || '未知类型')}`, '');
      push(`- 结论：${actionSummary(action)}`);
      push(`- 失败阶段：${code(action.failureStage || '无')}`);
      push(`- 耗时：${action.elapsedMs === undefined ? '未取得' : `${action.elapsedMs} ms`}`);
      if (action.rolledBack === true || action.isolatedFailure === true || (Array.isArray(action.warnings) && action.warnings.length)) {
        push('- 安全回滚/隔离证据：');
        push(`  - rolledBack=${code(String(action.rolledBack === true))}；isolatedFailure=${code(String(action.isolatedFailure === true))}；readbackValid=${code(String(action.readbackValid === true))}`);
        for (const w of Array.isArray(action.warnings) ? action.warnings : []) {
          if (w) push(`  - 警告：${inline(w)}`);
        }
        const gate = action.returnValue && action.returnValue.gateDrc;
        if (gate && Array.isArray(gate.violations) && gate.violations.length) {
          push(`  - 门禁 DRC：state=${code(gate.state || '未知')}，totalCount=${code(String(gate.totalCount))}；明细（最多 12 条）：`);
          const fmtLen = (n) => {
            const num = Number(n);
            return Number.isFinite(num) ? String(Math.round(num * 10000) / 10000) : '';
          };
          for (const v of gate.violations) {
            const lenSeg = (v.min !== null && v.min !== undefined && v.need !== null && v.need !== undefined)
              ? `实测 min=${fmtLen(v.min)} / 要求 need=${fmtLen(v.need)}`
              : '';
            const seg = [v.rule || v.type || 'DRC', v.a && v.b ? `${v.a} ↔ ${v.b}` : (v.a || v.b || ''), lenSeg].filter(Boolean).join('；');
            push(`    - ${inline(seg)}`);
          }
        }
        const post = action.returnValue && action.returnValue.postRestoreDrc;
        if (post) push(`  - 回滚后复检 DRC：${code(`state=${post.state || '未知'}，totalCount=${post.totalCount === undefined ? '未取得' : post.totalCount}`)}`);
      }
      push('');
      push('#### 动作前实时证据', '', fencedJson(action.before), '');
      push('#### 完整参数', '', fencedJson(action.params), '');
      push('#### API 返回值', '', fencedJson(action.returnValue), '');
      push('#### 动作后实时读回', '', fencedJson(action.after), '');
      push('#### 预检与保存状态', '', fencedJson({
        precheck: action.precheck,
        mutated: action.mutated,
        modifiedScopes: action.modifiedScopes,
        readbackValid: action.readbackValid,
        verification: (action.type === 'sch.add_rectangle' || action.type === 'pcb.modify_attribute')
          ? {
            getReadbackValid: action.getReadbackValid === undefined ? null : action.getReadbackValid,
            idDeltaVerified: action.idDeltaVerified === undefined ? null : action.idDeltaVerified,
            identityVerified: action.identityVerified === undefined ? null : action.identityVerified,
            identityBefore: action.identityBefore || null,
            identityAfter: action.identityAfter || null,
            getReadback: action.getReadback || null
          }
          : undefined,
        persisted: action.persisted,
        save: action.save || null,
        error: action.error || null
      }), '');
    }
  }

  renderPreflightSection(d, push);
  renderModuleLayoutSection(d, push);
  renderKnownResidualRiskSection(d, push);
  renderDesignatorAlignSection(d, push);
  renderRoutingOptimizeSection(d, push);
  renderBoardFitAndThermalSection(d, push);
  renderPcbStructureSection(d, push);
  renderBomCostStockSection(d, push);

  push('## 未完成、跳过与需工程判断项', '');
  const failedActions = (d.applyResult && d.applyResult.actions || [])
    .filter((action) => action.error || action.skipped || action.readbackValid !== true);
  push('### 未完成或失败动作', '');
  if (failedActions.length) {
    for (const action of failedActions) {
      push(`- ${code(action.id || '未命名动作')}：${inline(action.error || '回读未通过')}`);
    }
  } else {
    push('- 无。');
  }
  push('', '### 计划跳过项', '');
  const skipped = d.plan && Array.isArray(d.plan.skipped) ? d.plan.skipped : [];
  if (skipped.length) {
    for (const item of skipped) {
      push(`- ${code(item.target || '未知目标')}：${inline(item.reason || '未提供原因')}`);
    }
  } else {
    push(d.plan ? '- 无。' : `- ${missing('计划跳过项', failureStage)}`);
  }
  push('', '### 需工程判断事项', '');
  const manual = manualItems(d);
  if (manual.length) {
    push('| 规则 | 名称 | 动作类型 | 状态 | 建议 |');
    push('| --- | --- | --- | --- | --- |');
    for (const item of manual) {
      push(`| ${code(item.ruleId || '-')} | ${inline(item.name || '-')} | ${inline(item.actionType || '-')} | ${inline(item.status || 'unknown')} | ${inline(item.suggestion || '-')} |`);
    }
  } else {
    push(`- ${missing('需工程判断事项', failureStage)}`);
  }
  renderSilkManualDetail(d, push);
  push('');

  const ruleCountForHeading = ruleSource && Array.isArray(ruleSource.rules) ? ruleSource.rules.length : 41;
  push(`## ${ruleCountForHeading} 条规则实时证据`, '');
  push('> 状态口径：`manual`、`unknown`、`blocked` 均不能视为通过；`not_applicable` 仅表示当前工程不适用。高风险拓扑、地分割、防反接、差分、重布线与制造包仍需工程判断。', '');
  if (!ruleSource) {
    push(missing('规则审计结果', failureStage), '');
  } else {
    push(`审计总数：${ruleSource.summary && ruleSource.summary.total !== undefined ? ruleSource.summary.total : ruleSource.rules.length}；状态统计：${code(JSON.stringify(ruleSource.summary && ruleSource.summary.statusCounts || {}))}`, '');
    push('| # | 规则 ID | 名称 | 动作类型 | 严重度 | 修改前 | 修改后 |');
    push('| ---: | --- | --- | --- | --- | --- | --- |');
    ruleSource.rules.forEach((rule, index) => {
      const beforeStatus = beforeRuleMap.has(rule.id) ? beforeRuleMap.get(rule.id).status : '未取得';
      const afterStatus = afterRuleMap.has(rule.id) ? afterRuleMap.get(rule.id).status : '未取得';
      push(`| ${index + 1} | ${code(rule.id)} | ${inline(rule.name)} | ${inline(rule.actionType)} | ${inline(rule.severity)} | ${inline(beforeStatus)} | ${inline(afterStatus)} |`);
    });
    push('');
    ruleSource.rules.forEach((rule, index) => {
      push(`### ${String(index + 1).padStart(2, '0')}. ${inline(rule.name)}（${code(rule.id)}）`, '');
      push(`- 分类：${inline(rule.group || '-')} / ${inline(rule.category || '-')}`);
      push(`- 实时状态：${code(rule.status)}`);
      push(`- 动作类型：${inline(rule.actionType)}；严重度：${inline(rule.severity)}`);
      push(`- 建议：${inline(rule.suggestion || '未提供')}`);
      push('');
      push('实时证据：', '', fencedJson({
        evidence: rule.evidence || [],
        metrics: rule.metrics || null
      }), '');
    });
  }

  push('## 失败阶段与证据完整性', '');
  if (Array.isArray(d.failures) && d.failures.length) {
    push('| 阶段 | 错误 |', '| --- | --- |');
    for (const failure of d.failures) {
      push(`| ${inline(failure.stage || 'unknown')} | ${inline(failure.message || '未提供')} |`);
    }
  } else if (d.ok === true) {
    push('- 未记录执行失败。');
  } else {
    push(`- 失败阶段：${code(d.stage || 'unknown')}；错误：${inline(d.error || '未提供')}`);
  }
  push('', '---', '', `报告 schema：${code(REPORT_SCHEMA)}`);
  return `${lines.join('\n')}\n`;
}

// 报告固定使用请求路径并原子覆盖，不再自动追加 -2/-3 等序号后缀；历史保留由显式选项控制。
function uniqueMarkdownPath(requested) {
  return path.resolve(requested);
}

function writeReport(options) {
  const o = options || {};
  if (!o.reportPath) throw new Error('writeReport 缺少 reportPath');
  const reportPath = uniqueMarkdownPath(o.reportPath);
  const generatedAt = jlc.localIso();
  const payload = Object.assign({}, o, {
    schema: REPORT_SCHEMA,
    reportPath,
    finishedAt: o.finishedAt || generatedAt
  });
  jlc.writeText(reportPath, renderReport(payload));
  return {
    schema: REPORT_SCHEMA,
    path: reportPath,
    generatedAt
  };
}

module.exports = {
  REPORT_SCHEMA,
  renderReport,
  writeReport,
  uniqueMarkdownPath,
  metricRows
};
