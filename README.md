# 嘉立创 EDA 实时巡检与修改 AI Skill（jlc-eda-live）

基于嘉立创 EDA 专业版本机 CLI，实时读取、审计并修改 `.eprj3` 工程的原理图与 PCB，输出带完整证据链的 Markdown 报告。

#嘉立创EDA AI生态热身赛

## 功能特性

- **实时数据**：所有工程状态、规则结论、修改结果与回读结论均来自本次运行时的嘉立创 EDA CLI 证据，不使用静态预置结果。
- **38 条设计规则审计**：固定输出 11 类基础规范 27 条（原理图 16 条、PCB 11 条）、扩展检查 8 条（原理图 2 条、PCB 6 条）与扩展优化 3 条（PCB），覆盖模块化分区、器件参数、防反接/电源隔离/测试点、BOM 统一、网络命名、布局、丝印、走线、45° 拐角、阻抗、差分、线宽、间距、焊盘等；其中 `pcb_silk_no_overlap` 丝印重叠检查基于实时几何覆盖证据（silkCoverage）。每条规则输出 `pass` / `warning` / `error` / `blocked` / `unknown` / `not_applicable` / `manual` 明确状态，并保留高风险人工判断边界。
- **三种模式**：
  - `inspect`：只读巡检 + 审计报告（不改动工程文件）
  - `modify`：备份 → 实时快照 → 白名单修改计划 → 实时修改 → 保存 → 强制新会话回读 → 报告
  - `apply`：校验外部计划与实时基线一致后执行
- **十三类受限动作**：`sch.add_text`、`sch.add_rectangle`、`sch.remove_rectangle`（受控修复）、`sch.update_component_attribute`、`sch.move_component`（器件网格对齐）、`pcb.create_string`、`pcb.modify_string`、`pcb.modify_attribute`、`pcb.modify_component`、`pcb.modify_line`、`pcb.create_via`、`pcb.create_line`、`pcb.move_component`（丝印碰撞移器件）、`pcb.modify_silk`、`pcb.swap_footprint`；不猜测属性键、图元 ID 或坐标。
- **丝印碰撞自动修复**（2026-12-29 自主化）：检测到丝印碰撞/焊盘重叠时，基于 sourceBBox/targetBBox 碰撞几何计算偏移方向，生成 `pcb.move_component` 动作；执行时完整事务链路 clearRouting→move→autoRouting→DRC→失败自动回滚，已布线器件不再 keepout skip。
- **原理图模块框自动布局**（2026-12-29 自主化）：padding 递减找无冲突尺寸→冲突时 8 方向平移避让→同列左对齐→垂直间距均匀化→模块内器件自动对齐 100mil 网格。
- **证据链**：修改前后设计文件指纹、动作日志、独立新会话回读（逐项核对动作与字段）、CLI 会话残留审计、结构化产物与 `result.json`；报告如实记录失败阶段与未取得项，DFM 等结果保留原始 `status` / `available` / `reason` 字段。
- **安全边界**：修改前强制创建工程级备份（工程父目录 `.jlc-eda-live-backups/<工程名>-<时间戳>`）；任一动作、保存、回读、指纹或会话审计失败即停止后续修改并以非零退出码结束；仅关闭本 Skill 自建会话；支持 `--cli <lceda-pro.exe>` 显式指定 CLI，参数兼容 `--key value` 与 `--key=value`。

## 目录结构

```
jlc-eda-live/
├── SKILL.md                      # 技能定义与执行边界
├── package.json
├── references/
│   ├── design-rules.md           # 设计规则清单与人工判断边界
│   ├── live-operations.md        # 允许动作、API 约束与会话归属
│   ├── report-format.md          # 报告格式、唯一路径与证据规则
│   └── title-block-calibration.json  # 标题栏内置校准规则
├── scripts/
│   ├── run.js                    # 统一入口
│   ├── jlc.js                    # CLI 调用与会话管理
│   ├── common.js                 # 公共工具
│   ├── snapshot.js               # 实时快照采集
│   ├── audit.js                  # 38 条规则审计
│   ├── plan.js                   # 白名单修改计划（含丝印碰撞偏移计算+模块框布局）
│   ├── apply-plan.js             # 计划执行（含 clearRouting→move→autoRouting→DRC→rollback 事务）
│   ├── report.js                 # 报告与产物生成
│   ├── title-block-geometry.js  # 标题栏几何候选计算
│   ├── old-frame-provenance.js   # 旧框来源闭环校验
│   └── project-integrity.js      # 项目完整性校验
└── test/
    ├── test-title-block-geometry.cjs  # 标题栏几何测试套件（42 项）
    └── fixtures/                 # 测试用 esch2 工程快照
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
