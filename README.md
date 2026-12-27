# 嘉立创 EDA 实时巡检与修改 AI Skill（jlc-eda-live）

基于嘉立创 EDA 专业版本机 CLI，实时读取、审计并修改 `.eprj3` 工程的原理图与 PCB，输出带完整证据链的 Markdown 报告。

#嘉立创EDA AI生态热身赛

## 功能特性

- **实时数据**：所有工程状态、规则结论、修改结果均来自本次运行时的嘉立创 EDA CLI 证据，不使用静态预置结果。
- **38 条设计规则审计**：覆盖基础标注与可测性、地网络、安全容错、PCB 布局、布线、工艺可靠性与丝印等；每条规则输出 `pass` / `warning` / `error` / `blocked` / `unknown` / `not_applicable` / `manual` 明确状态。
- **三种模式**：
  - `inspect`：只读巡检 + 审计报告
  - `modify`：备份 → 实时快照 → 白名单计划 → 实时修改 → 保存 → 强制新会话回读 → 报告
  - `apply`：校验外部计划与实时基线一致后执行
- **证据链**：修改前后设计文件指纹、动作日志、独立新会话回读、CLI 会话残留审计、结构化产物与 `result.json`。
- **安全边界**：修改前强制工程级备份；任一动作、保存、回读或会话审计失败即停止并以非零退出码结束。

## 目录结构

```
jlc-eda-live/
├── SKILL.md                      # 技能定义与执行边界
├── package.json
├── references/
│   ├── design-rules.md           # 设计规则清单与人工判断边界
│   ├── live-operations.md        # 允许动作、API 约束与会话归属
│   └── report-format.md          # 报告格式、唯一路径与证据规则
└── scripts/
    ├── run.js                    # 统一入口
    ├── jlc.js                    # CLI 调用与会话管理
    ├── common.js                 # 公共工具
    ├── snapshot.js               # 实时快照采集
    ├── audit.js                  # 38 条规则审计
    ├── plan.js                   # 白名单修改计划
    ├── apply-plan.js             # 计划执行与前置复核
    └── report.js                 # 报告与产物生成
```

## 使用环境

- 嘉立创 EDA 专业版 V4.1+（CLI 最低版本 4.1.83）
- Node.js 18+
- TRAE 客户端

## 使用方法

1. 将本仓库内容放入项目 `.trae/skills/jlc-eda-live/` 目录（或直接作为 Skill 目录）。
2. 在 TRAE 中加载本 Skill。
3. 执行：

```powershell
node scripts/run.js <工程.eprj3> --mode modify
```

其他用法（只读巡检、自定义产物目录、应用外部计划）见 `SKILL.md`。

## 说明

- 本仓库已由新版 `jlc-eda-live` Skill 替换旧版 `lceda-schematic-check`（旧版静态规则脚本已移除）。
- 报告默认输出到系统临时目录下的 `jlc-eda-live/runs/`；修改前备份固定写入工程父目录的 `.jlc-eda-live-backups/<工程名>-<时间戳>`。

## 开源协议

Apache License 2.0
