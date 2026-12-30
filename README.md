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
- **二十类受限动作**：原理图侧 `sch.add_text`、`sch.add_rectangle`、`sch.remove_rectangle`（受控修复）、`sch.update_component_attribute`、`sch.move_component`（默认不生成；显式 `--sch-grid-align` 启用 100mil 网格吸附，执行端导线顶点联动拉伸）、`sch.modify_string`（技能戳压框自愈，Source 源数据通道删旧增新）、`sch.apply_layout`（大模型原理图布局计划，连线保持式批量移动）；PCB 侧 `pcb.create_string`、`pcb.modify_string`、`pcb.modify_attribute`、`pcb.modify_component`、`pcb.modify_line`、`pcb.create_via`、`pcb.create_line`、`pcb.move_component`（丝印碰撞分组逃逸移动）、`pcb.modify_silk`（内建丝印不生效时自动降级 move_component）、`pcb.auto_relayout`（原生 autoLayout 兜底，默认不自动触发）、`pcb.apply_layout_plan`（大模型 `pcb-layout-plan/v1` 布局计划批量落位）、`pcb.add_copper_pour`（五条件判断后受控铺铜，默认仅建议、显式 `--pcb-copper-pour on` 执行）、`pcb.swap_footprint`（**占位未实现**：CLI 无换封装 API，禁止生成实际动作）；不猜测属性键、图元 ID 或坐标。
- **丝印碰撞自动修复**（2026-12-29 晚定稿）：36 条结构化候选（35 内建丝印碰撞 + 1 焊盘重叠）按**碰撞边去重分组**——同一对器件只移动一方（连接器不动、小器件优先），每组求单一最小逃逸位移（**PCB 坐标单位 mil**，上限 2mm≈78.74mil，须在板内且整组可解），每器件至多 1 个 `pcb.move_component`；执行走完整事务 clearRouting→move→autoRouting→官方 DRC→失败自动回滚，且 move_component 失败隔离不阻断后续器件；无法在安全上限内整组分离的密集组输出 `dense-layout-residual` 结构化残余与最佳逃逸向量，供大模型决策授权更大偏移/换封装/接受制造裁剪残余。
- **画框-标题栏重叠自动调框**（2026-12-29 晚新增）：识别“角部空重叠”（重叠条带内无真实图元，常由旧版技能戳文本与网络标签估算字宽跨角合成），自动豁免技能版本戳的内容归属与障碍判定、网络标签改用实时实测 BBox；仍冲突时 `schematicAdjustFrameEdges` 只把侵入边收缩到障碍边界+间隙（记录每条边 from/to），硬前提是全部真实内容仍在框内；会切到内容则放弃并转 8 方向平移，均失败才保留 `module-frame-conflict` 残余。
- **铺铜四通道判定**（2026-12-29 晚新增）：融合 `pours/poured/fills/regions` 实时采集与 `collectionStatus` 置信度，输出 `present/absent/unknown` 三态；仅四通道成功且确认空时才报告“确认无铺铜”，采集不完整一律 `unknown`，杜绝把“采不到”误报成“没有覆铜”。
- **条件判断 + 受控自动铺铜**（2026-12-30 新增，`pcb.add_copper_pour`）：规划器逐项校验“四通道 `absent/high` + 板框有效 + 目标网络存在（默认 GND）+ 基线官方 DRC=0 + 层合法（默认顶层+底层 `1,2`）”，任一不满足只输出阻断原因；默认 `--pcb-copper-pour advise`（`auto` 同义）仅产出 `copperPourAdvice` 与启用命令、**不写入**，显式 `on` 才沿 Layer=11 板框多边形（或 BBox 内缩矩形）创建实心铺铜，执行 `pcb_PrimitivePour.create`→同会话回读→`rebuildCopperRegion()` 重建→DRC=0 硬门禁；门禁失败 `pcb_PrimitivePour.delete` 删除并复检，干净恢复按隔离回滚留证，强制新会话核对 Net/Layer/PourName 与 `poured` 成品。已在隔离沙箱对真实工程副本端到端验证：两层 GND 铺铜创建+重建成功、DRC=0、新会话回读全匹配（PCB 690993→734149 字节），重复运行被 `present/high` 幂等拦截。
- **原理图模块框自动布局**（2026-12-29 自主化）：技能戳豁免+标签实测 BBox→padding 递减找无冲突尺寸→角部空重叠单边自动收缩→冲突时 8 方向平移避让→同列左对齐→垂直间距均匀化→模块内器件原点对齐 100mil 网格（原理图 1 坐标单位=10mil，网格=10 单位）。
- **黑字压框自愈与可靠落盘通道**（2026-12-30）：自动检测技能摘要戳被模块框边线穿过，生成 `sch.modify_string` 迁到最近空白槽位并刷新为本次真实 ERC/审计计数；实测 `sch_PrimitiveText.modify` 在无头会话“假保存”（save=true 但磁盘不更新），执行端固定改用 `sch_SourcePrimitiveText.remove+add` 源数据通道（与矩形 Source add 同通道），新会话回读一致；只允许修改技能自身戳文本，用户文本拒绝。
- **原理图移动不再撕导线 + 大模型布局通道**（2026-12-30）：`sch.move_component`/`sch.apply_layout` 执行 `__safeSchMoveComponent` 连线保持式联动（引脚重合的导线顶点随移、锚定属性跟随、失败整批回滚）；网格吸附改为显式 `--sch-grid-align`（默认关闭）；大模型可经 `--sch-layout-plan` 传入 `sch-layout-plan/v1` 批量布局。
- **PCB 全局重布局兜底**（2026-12-30）：局部逃逸手段穷尽时，默认 `--pcb-relayout auto` 输出 `layout-manifest.json`（板框/焊盘/网络/机械锚点建议/碰撞分组）供大模型做布局思考，再以 `--pcb-layout-plan` 回灌 `pcb-layout-plan/v1`（固定 J1/J2/SW1 等锚点）；也支持显式授权 `--pcb-relayout native` 调用原生 autoLayout（实测为无参数盲排，会移动连接器且丝印增多，故默认不自动触发）。所有重布局走 clearRouting→落位→autoRouting→**官方 DRC=0 硬门禁**；门禁失败时 `__pcbGateRollback` 不信任命令组对布线的回滚，确定性恢复全部基线坐标+重新布线+DRC 复检，复检 0 按隔离回滚处理并在报告中保留 `gateDrc.violations`/`postRestoreDrc` 完整证据。
- **真实工程端到端验证**（2026-12-30）：在 `555锂电呼吸灯.eprj3` 上经 7 轮“每轮一器件 + DRC 门禁 + 失败回滚”安全迭代，丝印碰撞 **35→0**（C1/C10/R12/C9/R5/C3 最小逃逸 0.16–1.50mm），最终官方 DRC=0、网表 26 不变、ERC 维持 0 错误 2 条基线警告；压框旧戳经 Source 通道迁移并持久化。
- **证据链**：修改前后设计文件指纹、动作日志、独立新会话回读（逐项核对动作与字段）、CLI 会话残留审计、结构化产物与 `result.json`；报告如实记录失败阶段与未取得项，隔离回滚动作在回读表/“回读警告与门禁回滚证据”小节/动作日志三处显式呈现；DFM 等结果保留原始 `status` / `available` / `reason` 字段。
- **安全边界**：修改前强制创建工程级备份（工程父目录 `.jlc-eda-live-backups/<工程名>-<时间戳>`）；普通动作、保存、回读、指纹或会话审计失败即停止后续修改并以非零退出码结束；`pcb.move_component`（含 `pcb.modify_silk` 降级路径）与 `pcb.apply_layout_plan`/`pcb.auto_relayout` 的 DRC 门禁失败采用失败隔离——自动回滚到 DRC=0 的基线状态、记 `isolatedFailure`/`rolledBack`，不阻断同轮其他动作，整轮仍可 `ok=true`；仅关闭本 Skill 自建会话；支持 `--cli <lceda-pro.exe>` 显式指定 CLI，参数兼容 `--key value` 与 `--key=value`。运行真实工程前需关闭 EDA 客户端中打开的同一工程（避免工程锁/Source 通道 worker 忙）。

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
    ├── test-title-block-geometry.cjs  # 回归测试套件（66 项：标题栏/丝印口径/自动调框/mil 逃逸/铺铜判定与自动铺铜规划校验/布局回滚/报告渲染）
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

其他用法（只读巡检、自定义产物目录、应用外部计划）见 `SKILL.md`。常用可选参数：

- `--silk-moves-per-run N`：每轮丝印逃逸移动上限（默认 1，可调 0–40；也可用环境变量 `JLC_SILK_MOVES_PER_RUN`），大模型基于新快照重跑即逐轮收敛；
- `--pcb-relayout auto|native|off` 与 `--pcb-layout-plan <pcb-layout-plan/v1.json>`：PCB 全局重布局兜底与大模型布局计划；
- `--sch-layout-plan <sch-layout-plan/v1.json>` 与 `--sch-grid-align`：原理图连线保持式批量布局 / 显式启用 100mil 网格吸附（默认关闭）；
- `--pcb-copper-pour advise|on|off`（默认 `advise` 仅建议；环境变量 `JLC_PCB_COPPER_POUR`）与 `--copper-pour-net <GND|网络名|none>`（默认 GND）、`--copper-pour-layers 1,2`（默认顶层+底层）、`--copper-pour-inset-mil <20>`（矩形兜底轮廓内缩）：条件判断后的受控自动铺铜；
- `--keep-history`、`--repair-existing-frames`、`--cli <lceda-pro.exe>`。

### 回归测试

```powershell
npm test
# 或
node test/test-title-block-geometry.cjs
```

当前套件 66 项，不依赖嘉立创 EDA CLI；其中 6 项真实快照回放用例读取本机 `D:\编程\tmp\e2e\...` 产物，文件缺失或 `CI=true` 时自动跳过（不计失败），其余纯夹具/源码守卫/合成快照用例跨平台运行。每次推送与 PR 由 GitHub Actions 在 Node 18/20/22 矩阵执行。

## 说明

- 本仓库已由新版 `jlc-eda-live` Skill 替换旧版 `lceda-schematic-check`（旧版静态规则脚本已移除）。
- 报告默认输出到系统临时目录下的 `jlc-eda-live/runs/`；修改前备份固定写入工程父目录的 `.jlc-eda-live-backups/<工程名>-<时间戳>`。

## 开源协议

Apache License 2.0
