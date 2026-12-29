# 嘉立创 EDA 实时巡检与修改 AI Skill（jlc-eda-live）

[![Tests](https://github.com/x404962/Iceda-audit-modify-skill/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/x404962/Iceda-audit-modify-skill/actions/workflows/test.yml)

基于嘉立创 EDA 专业版本机 CLI，实时读取、审计并修改 `.eprj3` 工程的原理图与 PCB，输出带完整证据链的 Markdown 报告。

#嘉立创EDA AI生态热身赛

## 功能特性

- **实时数据**：所有工程状态、规则结论、修改结果与回读结论均来自本次运行时的嘉立创 EDA CLI 证据，不使用静态预置结果。
- **38 条设计规则审计**：固定输出 11 类基础规范 27 条（原理图 16 条、PCB 11 条）、扩展检查 8 条（原理图 2 条、PCB 6 条）与扩展优化 3 条（PCB），覆盖模块化分区、器件参数、防反接/电源隔离/测试点、BOM 统一、网络命名、布局、丝印、走线、45° 拐角、阻抗、差分、线宽、间距、焊盘等；其中 `pcb_silk_no_overlap` 丝印重叠检查基于实时几何覆盖证据（silkCoverage）。每条规则输出 `pass` / `warning` / `error` / `blocked` / `unknown` / `not_applicable` / `manual` 明确状态，并保留高风险人工判断边界。
- **三种模式**：
  - `inspect`：只读巡检 + 审计报告（不改动工程文件）
  - `modify`：备份 → 实时快照 → 白名单修改计划 → 实时修改 → 保存 → 强制新会话回读 → 报告
  - `apply`：校验外部计划与实时基线一致后执行
- **十五类受限动作**：`sch.add_text`、`sch.add_rectangle`、`sch.remove_rectangle`（受控修复）、`sch.update_component_attribute`、`sch.move_component`（器件原点吸附 100mil 网格）、`pcb.create_string`、`pcb.modify_string`、`pcb.modify_attribute`、`pcb.modify_component`、`pcb.modify_line`、`pcb.create_via`、`pcb.create_line`、`pcb.move_component`（丝印碰撞分组逃逸移动）、`pcb.modify_silk`（内建丝印不生效时自动降级 move_component）、`pcb.swap_footprint`（**占位未实现**：CLI 无换封装 API，禁止生成实际动作）；不猜测属性键、图元 ID 或坐标。
- **丝印碰撞自动修复**（2026-12-29 晚定稿）：36 条结构化候选（35 内建丝印碰撞 + 1 焊盘重叠）按**碰撞边去重分组**——同一对器件只移动一方（连接器不动、小器件优先），每组求单一最小逃逸位移（**PCB 坐标单位 mil**，上限 2mm≈78.74mil，须在板内且整组可解），每器件至多 1 个 `pcb.move_component`；执行走完整事务 clearRouting→move→autoRouting→官方 DRC→失败自动回滚，且 move_component 失败隔离不阻断后续器件；无法在安全上限内整组分离的密集组输出 `dense-layout-residual` 结构化残余与最佳逃逸向量，供大模型决策授权更大偏移/换封装/接受制造裁剪残余。
- **画框-标题栏重叠自动调框**（2026-12-29 晚新增）：识别“角部空重叠”（重叠条带内无真实图元，常由旧版技能戳文本与网络标签估算字宽跨角合成），自动豁免技能版本戳的内容归属与障碍判定、网络标签改用实时实测 BBox；仍冲突时 `schematicAdjustFrameEdges` 只把侵入边收缩到障碍边界+间隙（记录每条边 from/to），硬前提是全部真实内容仍在框内；会切到内容则放弃并转 8 方向平移，均失败才保留 `module-frame-conflict` 残余。
- **铺铜四通道判定**（2026-12-29 晚新增）：融合 `pours/poured/fills/regions` 实时采集与 `collectionStatus` 置信度，输出 `present/absent/unknown` 三态；仅四通道成功且确认空时才报告“确认无铺铜”，采集不完整一律 `unknown`，杜绝把“采不到”误报成“没有覆铜”。
- **原理图模块框自动布局**（2026-12-29 自主化）：技能戳豁免+标签实测 BBox→padding 递减找无冲突尺寸→角部空重叠单边自动收缩→冲突时 8 方向平移避让→同列左对齐→垂直间距均匀化→模块内器件原点对齐 100mil 网格（原理图 1 坐标单位=10mil，网格=10 单位）。
- **证据链**：修改前后设计文件指纹、动作日志、独立新会话回读（逐项核对动作与字段）、CLI 会话残留审计、结构化产物与 `result.json`；报告如实记录失败阶段与未取得项，DFM 等结果保留原始 `status` / `available` / `reason` 字段。
- **安全边界**：修改前强制创建工程级备份（工程父目录 `.jlc-eda-live-backups/<工程名>-<时间戳>`）；普通动作、保存、回读、指纹或会话审计失败即停止后续修改并以非零退出码结束，唯独 `pcb.move_component`（含 `pcb.modify_silk` 降级路径）采用失败隔离——DRC 不过时自动回滚原位、记 `isolatedFailure`/`rolledBack`，不阻断同轮其他动作，整轮仍可 `ok=true`；仅关闭本 Skill 自建会话；支持 `--cli <lceda-pro.exe>` 显式指定 CLI，参数兼容 `--key value` 与 `--key=value`。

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
    ├── test-title-block-geometry.cjs  # 回归测试套件（50 项：标题栏/丝印口径/自动调框/mil 逃逸/铺铜判定）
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

其他用法（只读巡检、自定义产物目录、应用外部计划、`--silk-moves-per-run` 迭代节奏）见 `SKILL.md`。

### 回归测试

```powershell
npm test
# 或
node test/test-title-block-geometry.cjs
```

当前套件 50 项，不依赖嘉立创 EDA CLI；其中 3 项真实快照回放用例读取本机 `D:\编程\tmp\e2e\...` 产物，文件缺失时自动跳过（不计失败）。

## 说明

- 本仓库已由新版 `jlc-eda-live` Skill 替换旧版 `lceda-schematic-check`（旧版静态规则脚本已移除）。
- 报告默认输出到系统临时目录下的 `jlc-eda-live/runs/`；修改前备份固定写入工程父目录的 `.jlc-eda-live-backups/<工程名>-<时间戳>`。

## 开源协议

Apache License 2.0
