#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const jlc = require('./jlc');
const common = require('./common');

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
  if (action.persisted === true) flags.push('persisted');
  if (action.persisted === false) flags.push('not-persisted');
  if (action.error) flags.push('error');
  return flags.join(' / ') || '已记录';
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

  push(`# ${d.mode === 'inspect' ? '巡检' : '修改'}报告 - ${inline(project.name)}`, '');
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
  push(`- 修改后快照是否强制新会话：${readback.forcedNewSession === true ? '是' : readback.forcedNewSession === false ? '否' : '未取得'}`);
  push(`- 回读项目 ID 一致：${readback.projectIdMatch === true ? '是' : readback.projectIdMatch === false ? '否' : '未取得'}`);
  push(`- 全部动作回读：${readback.ok === true ? '通过' : readback.ok === false ? '失败' : '未取得'}`);
  if (Array.isArray(readback.items) && readback.items.length) {
    push('', '| 动作 | 类型 | 结论 | 图元 ID | 不匹配项 | 说明 |');
    push('| --- | --- | --- | --- | --- | --- |');
    for (const item of readback.items) {
      push(`| ${inline(item.actionId || '-')} | ${inline(item.type || '-')} | ${item.ok === true ? '通过' : item.ok === false ? '失败' : '未取得'} | ${code(item.primitiveId || '未取得')} | ${inline((item.mismatches || []).join(', ') || '无')} | ${inline(item.error || '')} |`);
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
      push(`- 耗时：${action.elapsedMs === undefined ? '未取得' : `${action.elapsedMs} ms`}`, '');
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
  push('');

  push('## 38 条规则实时证据', '');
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

function uniqueMarkdownPath(requested) {
  const raw = path.resolve(requested);
  if (!/\.md$/i.test(raw)) return jlc.uniquePath(raw);
  if (!fs.existsSync(raw)) return raw;
  const stem = raw.replace(/\.md$/i, '');
  const ext = raw.slice(stem.length);
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem}-${i}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`无法生成唯一报告路径: ${raw}`);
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
