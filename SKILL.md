---
name: jlc-eda-live
description: 通过本机嘉立创 EDA CLI 实时读取、审计并修改 .eprj3 原理图和 PCB，生成带完整证据的 Markdown 报告。Also for English requests - live JLCPCB/EasyEDA Pro .eprj3 schematic and PCB audit and guarded modification via the local CLI, with evidence-backed reports; model-agnostic agent skill.
license: Apache-2.0
compatibility: Requires Node.js 18+ and JLCEDA/EasyEDA Pro CLI (minimum 4.1.83, verified 4.1.93) installed locally; Windows/macOS/Linux; no third-party npm dependencies.
metadata:
  version: "1.2.0"
  protocol: "agent-skills"
  entrypoint: "scripts/run.js"
  capabilities: "node scripts/run.js --capabilities"
  language: "zh-CN,en"
---

# 嘉立创 EDA 实时巡检与修改

使用本 Skill 处理 `.eprj3` 工程的实时巡检、规则审计和受控修改。运行前必须确认目标工程路径；所有项目状态、规则结论、修改结果和回读结论都必须来自本次运行时的嘉立创 EDA CLI 证据。

## 跨模型 / 跨 Agent 兼容（模型无关契约）

本 Skill 不绑定特定大模型、IDE 或 Agent 产品：任何能够执行本机 shell 命令并读写文件的模型/Agent 均可驱动，行为口径只由本文件、机器可读能力清单与本次实时证据决定。

- **机器可读自描述**：运行 `node scripts/run.js --capabilities` 输出 JSON（schema `jlc-eda-live/capabilities/1`），包含 `modes`、`flags`（类型/取值/默认值/范围/环境变量/中英双语说明）、`exitCodes`、`artifacts`、`workflows`、`decisionPoints`、`authorization`、`nextSteps` 契约。上下文受限或非中文模型可先读该清单，再按需查阅本文件；清单与参数白名单 `RUN_FLAGS` 同源，避免文档与实现漂移。
- **机器可读续做**：每次运行后 `result.json`（及标准输出摘要）包含 `nextSteps` 数组；`[]` 表示本次无脚本化后续。每项带 `id`、`kind`（`failure` / `model-decision` / `rerun` / `explicit-authorization` / `suggestion`）、`requiresUserAuthorization`、`requiresModelDecision`、可执行 `command` 或证据路径与 `instruction`。任意模型按 `nextSteps[].instruction` 执行即可，无需依赖某产品的内置工具协议。
- **模型只做有限决策**：仅“标题栏候选约定选择、密集布局残余处置、布局计划生成、BOM 搭配复核”需要模型判断；证据（候选 BBox、`layout-manifest.json`、`bom-quote.json`）均以结构化 JSON 提供，脚本侧对模型选择做结构硬校验（页面内/页指纹/模板唯一/板框/ID/DRC 门禁），模型不能绕过安全网。已校准模板（内置 `references/title-block-calibration.json`）无需任何模型判断即自动 `ready`。
- **授权边界**：显式执行类开关（`--pcb-copper-pour on`、`--pcb-routing-optimize auto`、`--pcb-layout-optimize auto|on`、`--pcb-relayout native`、`--pcb-layout-plan`、`--sch-layout-plan`、`--pcb-board-fit auto`、`--pcb-thermal-via auto`、以及用户只要求只读时的 `--mode modify`）只有在用户明确要求或授权时才可传入；`inspect`/`preflight` 为只读模式。nextSteps 中对应用户授权项显式标记 `requiresUserAuthorization=true`。
- **加载方式**：支持 Agent Skills 的客户端（TRAE、Claude Code、opencode 等）将本目录放入对应 skills 目录并读取本文件；不识别 SKILL 的 Agent 读取仓库根目录 `AGENTS.md`（同一硬约束的英文入口摘要）。两者都以 `scripts/run.js` 为唯一执行入口。
- **详细协议**：`nextSteps` 字段、决策点数据结构、授权矩阵、多轮闭环伪代码与跨平台环境说明见 [Agent 协议](references/agent-protocol.md)。

## 执行边界

- 默认执行 `modify`：先备份，再基于实时快照审计、生成受限计划、实时修改、保存、强制新会话回读，最后生成报告。
- 仅当用户明确要求“只检查”“只读”“不要修改”，或明确以只读巡检意图调用本 Skill 时，才执行 `inspect`。
- 不执行任何未经实时基线复核的预填属性、图元 ID、坐标或文本修改。
- 不调用旧的原理图检查 Skill（`lceda-schematic-check` 及现有旧检查目录），也不把旧 Skill 的静态规则结果当作本次证据。
- 不修改用户指定的原始工程，除非该路径就是用户明确要求修改的目标；对验证、试跑或演示任务必须使用新的隔离副本。
- 执行期间不要同时在编辑器中手工编辑或保存同一工程，避免并发写入冲突。
- 修改前必须创建工程级备份，固定写入工程父目录的 `.jlc-eda-live-backups/<工程名>-<时间戳>`；该目录不属于工程本体，清理系统临时产物后仍会保留。任一动作失败、保存失败、回读失败或会话残留审计失败时，停止后续修改并返回非零退出码。

## 状态口径

- `pass` 才能表示对应自动检查通过。
- `not_applicable` 只表示当前工程不具备适用对象，不等同于工程整体通过。
- `manual`、`unknown`、`blocked` 都不得视为通过，必须在报告中保留为未确认项或阻塞项。
- `warning` 与 `error` 必须连同实时证据、建议和动作类型输出。
- 电源拓扑、防反接与限流、去耦路径/载流线宽、地分割与回流、差分与高速布线、重布线、覆铜、散热过孔、安规爬电/电气间隙和完整制造包始终保留工程判断，不得用低层图元检查替代。

## 标准执行流程

完整流程统一通过 `scripts/run.js` 执行，不要跳过脚本手工拼接修改步骤。

```powershell
node scripts/run.js <工程.eprj3> --mode inspect
node scripts/run.js <工程.eprj3> --mode preflight
node scripts/run.js <工程.eprj3> --mode modify
node scripts/run.js <工程.eprj3> --mode modify --out <固定产物目录> --report <固定报告路径>
node scripts/run.js <工程.eprj3> --mode apply --plan <plan.json> --baseline <snapshot.json>
# 铺铜：默认 modify 仅在 plan.copperPourAdvice/报告给建议；显式 on 才在条件满足时创建顶层+底层 GND 铺铜
node scripts/run.js <工程.eprj3> --mode modify --pcb-copper-pour on --copper-pour-net GND --copper-pour-layers 1,2
# 位号就近归位：默认 auto；advise 仅建议；off 仅审计不移动
node scripts/run.js <工程.eprj3> --mode modify --designator-align advise
# 物料价格/库存与最优搭配：默认 online 询价；off 关闭；file 使用离线报价文件
node scripts/run.js <工程.eprj3> --mode modify --bom-quote off
node scripts/run.js <工程.eprj3> --mode modify --bom-quote-file <bom-quote-input.json>
# 走线 45° 精简：默认 advise 仅建议（候选/缩短量/报告）；显式 auto 才删旧建新；off 关闭；每轮上限默认 12
node scripts/run.js <工程.eprj3> --mode modify --pcb-routing-optimize auto --routing-rewrites-per-run 12
node scripts/run.js <工程.eprj3> --mode modify --pcb-routing-optimize advise
# 路由感知布局：默认 advise 仅建议并输出 pcb-layout-suggestion.json；auto 自动应用干扰驱动平移；on 应用全部建议
node scripts/run.js <工程.eprj3> --mode modify --pcb-layout-optimize auto --layout-moves-max 8
node scripts/run.js <工程.eprj3> --mode modify --pcb-layout-optimize on --layout-moves-max 8
node scripts/run.js <工程.eprj3> --mode modify --pcb-layout-optimize advise
# 板框适配：默认 advise 仅分析外缘留白/空间利用并给出收缩+圆角建议；显式 auto 保留布局收缩板框、改为安全圆角并按新轮廓重建既有铺铜
node scripts/run.js <工程.eprj3> --mode modify --pcb-board-fit auto --board-corner-radius 100 --board-fit-margin-mil 50
node scripts/run.js <工程.eprj3> --mode modify --pcb-board-fit advise
# 散热过孔：默认 advise 仅按 pcb_heat_via 候选给建议；显式 auto 在散热 GND 焊盘内添加过孔阵列（DRC 增量门禁+失败回滚）
node scripts/run.js <工程.eprj3> --mode modify --pcb-thermal-via auto --thermal-vias-per-pad 4
node scripts/run.js <工程.eprj3> --mode modify --pcb-thermal-via advise
```

参数同时支持 `--key value` 与 `--key=value` 两种写法。主入口支持 `--help`/`-h` 输出用法与退出码；`--capabilities` 输出机器可读能力清单（JSON，含模式/参数/退出码/产物/决策点/授权边界/nextSteps 契约）后退出 0；未知参数或非法 `--mode` 在进入快照/修改链路前直接以退出码 2 拒绝（`0` 成功、`1` 运行/审计失败、`2` 用法错误）。每次运行后 `result.json` 与标准输出摘要携带 `nextSteps` 数组供任意调用模型继续执行（空数组表示无脚本化后续）。同一工程同一模式应复用固定产物目录与固定报告名（如 `report.md`），不要自行拼接时间戳目录或 `-2` 后缀；程序会原子覆盖并与运行失败状态区分。需要保留历史版本时显式加 `--keep-history`（归档前后快照/审计/指纹、`preflight.json`、计划/执行/回读/报告）。`--repair-existing-frames` 为旧框受控修复的显式开关；默认流程不删除既有/用户图形。标题栏几何 `titleBlockGeometry` 只有 `reliable=true` 的已校验 BBox 才作为硬障碍：`titleBlockAvoidanceStatus` 取 `ready` / `manual` / `blocked` / `not_applicable`。标题栏几何来源（2026-12-29 自主化）：
- 默认输出全部行列方向候选证据（四种约定、含页面内外/与页面边界偏差/变换后 BBox），不再因歧义硬停 manual；由调用的大模型依据证据自主选定一个页面内候选，经 `modelSelectedConvention` 传入后输出 `ready`（`source=model-selected-candidate`、`confidence=model-decision`），脚本侧结构硬校验（页源指纹/模板唯一/放置唯一/页面内/容差 0.5mm）仍为门禁。
- `--title-block-geometry-file <json>` 为可选显式 BBox（schema `jlc-eda-live-explicit-title-block/v1`）：源哈希变化、证据缺失、元数据缺失或页面边界不符即 `blocked`，不得沿用旧 BBox。
- 内置校准规则 `references/title-block-calibration.json`（Drawing-Symbol_A4 / 模板文档 cb19255975b8e1e3 / tableDigest 4b738b69... / 参考 BBox [460,13]-[1160,193]）默认自动加载：`.esch2` 内嵌 `docType=20` 模板主 `TABLE` 命中已验证规则且全部结构校验通过时自动 `ready`（`confidence=calibrated`），无需任何人工参数；`--title-block-calibration-file <json>` 可覆盖内置校准；`--title-block-template-derivation=false` 可关闭；未校准模板仍可输出候选并由 `--title-block-model-convention` 选定。
- 全自动旧框修复：默认自动加载本目录/历史运行目录中的可信旧框创建记录；若默认计划检测到失效既有模块框且全部既有矩形来源闭环（可信匹配、unknown=0、mismatch=0），自动升级为受控修复（仅删除可信旧技能框并重建），无需显式 `--repair-existing-frames`；存在来源不明/手工框时拒绝删除并保留残余。
- 丝印/焊盘残余自动修复（2026-12-29 晚定稿，替代当日“一律保留”判定实验）：`pcb_silk_no_overlap` 的 36 条 `modelActionCandidates`（35 内建丝印 + 1 焊盘重叠）由 `plan.js` 默认自动消费——按**碰撞边去重分组**（同一对器件只移动一方：连接器/接插件不动、R/C 小器件优先），每组用 `computeComponentEscape` 求单一最小逃逸位移（**PCB 坐标单位 mil**，上限 2mm≈78.74mil，须在板边界内且整组碰撞全部解开），每个器件至多 1 个 `pcb.move_component`。考虑到 CLI 桥单次 invoke 约 360s 预算、而每次器件移动都伴随 clearRouting→autoRouting→DRC 重事务，**默认每轮计划只发放优先级最高的 1 个移动**（`--silk-moves-per-run N` 或环境变量 `JLC_SILK_MOVES_PER_RUN` 可调整到 0~40；apply invoke 超时按移动数自适应 360s+240s/个、封顶 1800s）；其余可行分组写入 `silk-residual-deferred-next-run` 残余（含 `bestEscape`/优先级），调用的大模型在本轮结束后**基于新快照重跑 `modify` 即自动续做下一个**，形成“每轮一器件、移动后整板重布线+DRC 硬门禁”的安全迭代闭环，无需人工逐项批准。apply 对每个移动执行完整事务，DRC 失败自动回滚且该动作失败隔离（`isolatedFailure`，不阻断同轮其他动作）。无法在安全上限内整组分离的密集布局组输出 `silk-residual-dense-layout` 结构化残余（含 `bestEscape` 最佳向量、未解数与候选证据），由调用的大模型决策：显式授权更大偏移重跑、`pcb.swap_footprint`（CLI 无 API、需人工客户端）、或接受“官方 DRC=0 + 制造丝印遇阻焊自动裁剪”的已知残余；禁止改阈值/改分类伪造零碰撞。
- 画框与标题栏重叠自动调框（2026-12-29 晚新增）：模块完整内容包围盒与标题栏仅形成“角部空重叠”（重叠条带内无真实图元，典型为旧版技能戳文本撑出的 minY 与网络标签估算字宽撑出的 maxX 在另一角合成）时，规划器先做两项几何净化——①技能自身版本戳文本（`/JLC[\s_-]*EDA[\s_-]*LIVE/i`，如原理图旧文本 `JLC-EDA-LIVE V1.2 | ...`）不参与模块内容归属、不作为框边冲突障碍（plan 与 validatePlan 同口径豁免）；②网络标签包围盒优先采用快照 `attributes` 实时 BBox（按 `ParentPrimitiveId=导线ID`+`Value=网名` 匹配），估算盒仅作回退。若统一 padding 框仍侵入标题栏，`schematicAdjustFrameEdges` 自动把侵入边收缩到障碍边界+1 单位间隙（`placement.frameAdjustment` 记录每条边 from/to），硬前提是模块全部真实内容仍在框内且调整后零冲突；收缩会切到真实内容时放弃，再走 8 方向平移，均失败才保留 `module-frame-conflict` 残余并在报告输出全部证据，不阻塞其他模块。
- 铺铜判定（2026-12-29 晚新增）：铺铜/铜面状态由 `copperPourState` 融合 `pcb.pours`（覆铜定义）、`pcb.poured`（覆铜成品）、`pcb.fills`（填充）、`pcb.regions`（实心区域）四通道实时数组与各自 `collectionStatus.{ok,confirmedEmpty}`，输出 `present/absent/unknown` 三态 + `high/medium/low` 置信度；仅四通道成功且确认空时才报告“确认无铺铜”（555 工程 2026-12-29 20:00 实测 `absent/high`：四通道均 0），采集失败/未确认时为 `unknown`，`pcb_remove_island` 状态同步为 `unknown`，报告与建议禁止把“采不到”写成“没有覆铜”。
- 铺铜条件判断与受控自动创建（2026-12-30 新增，动作 `pcb.add_copper_pour`）：规划器 `buildCopperPourActions` 先做五项硬条件判断——①`copperPourState=absent/high`（四通道确认无铜面，present/unknown 一律不建）；②有效板框 `boardBounds`（优先复用基线快照 Layer=11 板框多边形源数组，缺失时执行端实时取板框源，再退回 BBox 内缩矩形，默认内缩 20mil）；③目标网络存在于实时 nets/pads/vias/lines（默认 `GND`，`--copper-pour-net none` 才允许无网络铜皮）；④基线官方 `pcb_drc=pass/0`；⑤目标层合法（默认 `--copper-pour-layers 1,2` 顶层+底层，每层一个动作）。**默认 `--pcb-copper-pour advise`（`auto` 同义）只输出 `plan.copperPourAdvice`（schema `jlc-eda-live/copper-pour-advice/v1`：条件/阻断原因/可用网络/启用命令）与 skipped 建议项，不写入**；显式 `--pcb-copper-pour on`（或 `JLC_PCB_COPPER_POUR=on`）且条件全满足才生成动作，`off` 静默。执行端（沙箱 4.1.93 端到端实测）：`eda.pcb_MathPolygon.createPolygon` 回环板框源 → `eda.pcb_PrimitivePour.create(net,layer,polygon,'solid',false,pourName,priority,lineWidth,false)`（约 171ms 返回新 PrimitiveId）→ 同会话 Net/Layer/PourName 回读 → `pour.rebuildCopperRegion()` 重建成品（实测成功，pours/poured 各 +1；该 API 标注 `@beta`，个别版本可能报内部错误，失败保留铺铜定义并降级为软警告，提示客户端“重建覆铜”，不回滚）→ `pcb_Drc.checkDetailed({includeGroups:true})` **DRC=0 硬门禁**；门禁失败 `pcb_PrimitivePour.delete([id])` 删除新建铺铜并复跑 DRC，复检 0 时按 `rolledBack+isolatedFailure` 隔离返回（`returnValue.gateDrc/postRestoreDrc` 留证，与布局/丝印门禁同口径），复检仍非 0 才硬失败并提示备份恢复。run.js `readbackPcbCopperPour` 强制新会话按 PrimitiveId 核对 Net/Layer/PourName 与 `pcb.poured` 成品（成品缺失只加警告）；铺铜动作 invoke 超时按 300s/个追加（封顶 1800s）。边界：本能力只做“沿板框的单一网络实心铺铜”这一低层图元操作；**铺铜网络选择、地分割/多电源平面、孤岛处理策略、散热过孔与完整制造包仍保留工程判断**，默认 advise 不替代该判断。
- 位号丝印归属可读性与自动近位归位（2027-01-01 新增，复用 `pcb.modify_attribute`）：解决“位号丝印远离所属器件/飘在其他器件旁，难以比对相应器件”的问题。审计规则 `pcb_designator_association` 按 `ParentPrimitiveId` 把每个可见位号归属到所属器件的焊盘包围盒本体，位号文本框距所属器件本体超过 `max(40, ceil(1.1×fontSize))` mil（上限 120；45 号字→50mil）判为远离；若距另一器件本体比所属器件近 10mil 以上判为“更贴近其他器件（易误比对）”，输出 `visibleDesignatorCount/ownedCount/farCount/ambiguousCount/issueCount/maxGapMil/thresholdRule/samples`。默认 `--designator-align auto`（或 `JLC_DESIGNATOR_ALIGN=auto`）在计划中生成 `pcb.modify_attribute`（`target.autoDesignatorAlign=true`，`placement.alignStrategy=association|association+collision`）——以所属器件焊盘本体为基准，在上下左右四周按“贴近优先、居中优先、上/下优先于左/右”的顺序搜索满足 `PCB_DESIGNATOR_SAFETY=12`（构图余量 +0.05 抗舍入）且不压焊盘/封装内建丝印/其他位号/板边的位置，同时要求归位后距其他器件本体不得比距所属器件近 8mil 以上（归属唯一、不新增易误比对），**仅平移位号文本**（保持旋转、字号、对齐；不移动器件、不改铜箔走线、无需重布线），与碰撞避让共用单轮最多 32 个上限；计划输出 `plan.designatorAlign`（schema `jlc-eda-live/designator-align/v1`：模式/阈值/远离与误比对计数/`candidates` 状态 `planned|advise|no-position|deferred|off`/最大间距/启用命令）。`advise` 只输出建议与启用命令不生成动作；`off` 仅审计不生成归位动作且不产生 no-position 噪声。安全边界：归位动作仍走 validatePlan（目标位置与障碍 12 单位硬间距、板框内、保持旋转与可见性）、执行端前置复核、新会话回读与保存指纹验证；归位只改变位号可读性，**不保证跨板美学统一或解决密集布局本身**，ID/封装/引脚/网络一律不变。
- 物料价格/库存对比与最优搭配（2027-01-01 新增，只读建议；`sch_bom_cost_stock` + `bom-quote.json`）：`scripts/bom-quote.js` 读取 `schematic.bom`（回退 `pcb.bom`），默认 `--bom-quote online`（`JLC_BOM_QUOTE`）按 BOM 行 LCSC 料号（Cxxxxxx）并发查询 LCSC 商品详情接口（库存、阶梯价、最小起订、型号/品牌/封装/描述）与 JLCPCB SMT 搜索接口（等效替代候选、JLCPCB 库类型）；LCSC 未收录时回退 JLCPCB 精确命中且有库存才采用（`C990000xxxx` 等 EDA 定制料号无库存不采用参考价，记未报价）。等效替代硬过滤：同规格同封装；电容要求容值/封装相同、耐压 ≥ 现用、介质相同（X5R/X7R/C0G 等）、精度不放宽；阻容外仅接受型号/规格匹配且封装匹配；库存为 0 剔除。推荐动作：`keep`、`replace-cheaper`（等效替代成本 ≤ 现用 90% 且节省 ≥0.01 USD）、`replace-stock`（现用库存不足需求时选库存充足的等效替代）、`replace-unavailable`（现用未取得报价但替代有库存）、`manual`（缺报价/缺料号/无充足替代）。输出每行现用报价、候选对比（料号/型号/品牌/库存/单价/成本/降本差/封装/JLCPCB 库类型/规格）、推荐理由、整单成本（仅全部行有效报价时）或已报价行小计与潜在节省。参数：`--bom-quote online|file|off`、`--bom-quote-file <json>`（schema `jlc-eda-live/bom-quote-input/v1`，可离线注入现用报价与候选）、`--bom-quote-timeout <ms>`（默认 8000）、`--bom-quote-concurrency <1-8>`（默认 3）、`--bom-quote-alt on|off`（关闭替代料检索）；网络/解析失败只记 `warnings` 不阻断主流程；产物固定 `bom-quote.json`（schema `jlc-eda-live/bom-quote/v1`），报告单列 `## 物料价格与库存对比及最优搭配`。边界：**只读询价与选型建议，不自动改写工程 BOM 或器件属性**；替代料实施前须工程师确认耐压、介质、精度、温升与装配工艺；价格/库存为运行时公开接口数据（USD），以下单页面为准。
- 电源布局/线宽/地回流自动复核（2027-01-01 增强，**不新增规则条数、动作或开关**）：复用既有规则，`pcb_placement_rational` 按 PCB 焊盘真实网络识别“电源网—地”去耦/滤波电容，计算到同网 IC 电源焊盘的焊盘中心距（阈值 250mil，超阈值提示复核用途/连接路径，否则仍 `manual`）与地焊盘到最近 GND 过孔距离；`pcb_trace_width`/`pcb_via_reliability` 用统一电源/地网名（GND/AGND/PGND/VSS/VCC/VDD/VBUS/VIN/VOUT/BAT±/3V3/5V/SW/LX/PH/BST 等）输出逐网最小/最大线宽、窄线计数、总长、过孔数与最小焊环；`pcb_layer_balance`/`pcb_ground_return` 输出 GND 铺铜层、底层非 GND 走线长度/占底层比例、GND 过孔/走线统计。报告在 `## 已知残余风险与 DRC 口径` 内自动汇总 `### 打样前关键复核摘要（自动汇总，不替代工程判断）`（网络一致性/电源地线宽/GND 回流与铺铜/过孔散热/去耦布局/丝印 DRC/人工复核项）。边界：快照不含实际电流、铜厚、温升、器件耐压/功率与机械空间，不自动改线宽、移动电容或改地平面；大电流载流、电容/电阻降额、LED 极性限流、按键/连接器机械、功率地/信号地连接与高压安规爬电/电气间隙必须人工复核。
- 走线整洁度自动精简与路由感知布局（2027-01-01 新增，优先扩展现有能力，最小必要新动作）：①既有规则 `pcb_routing_clean` 升级为自动检测（`actionType=自动检测`），按“焊盘/过孔/分支/端点”锚点把同网同层走线拆成无分支子链，输出弯折角度统计、相对锚点最短八方向下界的绕行比、不必要弯折/非 45°/微短段/共享端点 <75° 锐角接入拐角、同侧铜层异网走线穿越器件焊盘包围盒干扰与安全可处理候选数（常规精简 + 锐角拐角有限修复）；仅当存在可安全处理候选、非 45°/90° 线段或同侧穿越干扰时判 warning，受障碍约束无法安全优化的残余绕行/微短段只保留为指标证据（不形成永久不可操作告警）；`pass/warning/not_applicable` 三态。②新增唯一必要动作 `pcb.beautify_routing`（既有 `pcb.modify_line`/`pcb.create_line` 无删除能力，无法原子替换整链）：在候选子链锚点间用最短 45°/90° 直连/梯形/走廊通道路径重写，硬约束“常规精简长度不增、弯折不增、不新增微短段、仅水平/垂直/45°、障碍净距预检（默认 6.5mil，焊盘/过孔/异网线）、板边余量”；共享端点 <75° 锐角接入拐角可生成 `junctionRepair=true` 有限修复候选（长度增量 ≤40mil/处且 ≤1.5×、弯折夹角至多 +1、新射线与其余分支夹角仅 90°/135°/180°、其它锚点不新增锐角/斜角），默认 `--pcb-routing-optimize advise` 仅输出建议与候选清单（高影响删旧建新动作遵从项目默认 advise 惯例），**自动执行必须由调用方显式传 `--pcb-routing-optimize auto`**（真实板/沙箱已做端到端验证但仅限隔离副本），每轮最多 `--routing-rewrites-per-run`（默认 12，0–40，环境变量 `JLC_PCB_ROUTING_OPTIMIZE`/`JLC_ROUTING_REWRITES_PER_RUN`），`off` 关闭；validatePlan 校验删除旧段 ID/网络/层/未锁定、旧集合与新折线均为无分支简单链且锚点一一重合、全部 45°/90°；常规精简要求新长度不增且更短或更少弯，锐角修复动作必须显式 `junctionRepair=true` 且通过共享端点夹角/长度增量/不新增锐角斜角复检；执行端事务“删旧段→建新段→重建既有铺铜成品（rebuildCopperRegion）→提交命令组→官方 DRC 增量门禁（以动作前实时 DRC 为基线，按违规签名/计数禁止新增违规，基线为 0 时等价 DRC=0）→失败删除新建段并按基线几何重建旧段→重建铺铜→在独立回滚命令组内提交→DRC 复检”，复检无新增违规按 `rolledBack+isolatedFailure` 隔离通过，否则硬失败提示备份恢复；回读按新会话“旧 ID 消失 + 新折线几何采样覆盖（兼容 EDA 自动分割）+ 相对基线无新增 DRC”核对；与清线重布动作同计划时自动顺延下一轮避免旧线 ID 失效。2027-01-01 真实 555 工程实测：先执行 5 个精简候选全部落板（260→255 条线段、弯折 158→153、不必要弯折 89→84、候选 0），再执行 2 处共享焊盘锐角修复（VCC 同长改变接入角 0mil、GND +29.29mil），最终 `pcb_drc` pass（0）、`pcb_corner_45deg` pass（acute=0/oblique=0）、`pcb_routing_clean` pass（候选 0、同侧穿越干扰 0）、`pcb_designator_association`/`pcb_silk_no_overlap` pass，新会话回读通过且重跑候选为 0 不反复（关键：铺铜成品需随新走线重建，且须先提交命令组再做最终 DRC 门禁，否则未提交组内 DRC 会误判旧铜皮且未提交组会丢弃后续动作保存）。同一铺铜成品重建口径（`__rebuildPcbPours`）已覆盖全部改变铜箔几何的动作与回滚路径：`pcb.move_component`、`pcb.modify_silk` 降级移动、`pcb.apply_layout_plan`、`pcb.auto_relayout` 均在 DRC 门禁与回滚复检前重建既有铺铜成品（`pcb.apply_layout_plan` 同样先提交命令组再门禁，提交失败进入确定性回滚）；沙箱采集脚本（LIVE_COLLECTOR）不得引用 Node 侧 `common`，圆角矩形源解析使用自包含 `__roundedRectPathPoints`。③布局优化复用既有 `layout-manifest.json`、`pcb-layout-plan/v1` 与 `pcb.apply_layout_plan`（不新建布局执行链）：按“网络总半周长 HPWL 变化 + 同侧铜层异网走线穿越器件本体干扰 + 0.08/mil 位移惩罚”在 10mil 网格搜索非固定器件（连接器/开关/锁定/贴边进 `fixedDesignators` 且 validatePlan 禁止移动）≤`--layout-max-displacement-mil` 的平移，输出 `plan.pcbLayoutAdvice` 与可回灌的 `pcb-layout-suggestion.json`；默认 `--pcb-layout-optimize advise` 仅输出建议、`layout-manifest.json` 与 `pcb-layout-suggestion.json`；**自动执行必须由调用方显式传 `--pcb-layout-optimize auto`（仅自动应用能消除“同侧铜层异网走线穿越器件本体”的平移建议）或 `on`（应用全部靠前建议）**（`--layout-moves-max` 默认 8、`--layout-suggestions-max` 默认 12），`off` 关闭；调用的大模型只有在用户明确要求“自动布局/自动精简走线”或明确授权自动修改时才传 auto/on，否则保持默认 advise 并在报告中给出启用命令；所有 `autoRouting` 调用统一显式 `{cornerStyle: 0, optimization: 1}`（45° + 完成度优先）。2027-01-01 隔离沙箱实测（干净备份副本）：`--pcb-layout-optimize auto` 生成 `pcb.apply_layout_plan`（5 器件）并完成 clearRouting→批量移动→autoRouting→DRC 检查，因密集板产生 13 个 Track→SMD Pad 间距违规被门禁拦截并确定性回滚（回滚复检 DRC=0、回读通过）；`--layout-moves-max 1` 与单器件 C4 回灌同样完成写入并因 1 个间距违规安全回滚，两者的动作证据记录 `route={success:true, successNetsCount:26, totalNetsCount:26}`；回滚后重布线全部保持 45°/90°（`nonOctilinearSegmentCount=0`）。因此该组合的调用参数、写入、门禁与回滚路径已验证，但 555 密集板上的自动布局移动会被 DRC 门禁拒绝而非落板成功，属安全预期（详见 SKILL 边界：不保证布局方案可落板）。报告新增 `## 布线整洁度、45° 精简与路由感知布局` 章节。边界：只保证可几何证明更短/更少弯且 DRC=0 的同网子链与干扰驱动的小范围平移，不保证整板主观美化、电源平面/地分割/高速拓扑自动重设计。
- 板框空间利用/缩小/圆角与散热过孔（2027-01-01 新增，动作 `pcb.modify_board_outline` / `pcb.add_thermal_vias`）：①`buildBoardFitActions` 分析保留布局前提下的外缘留白——收集焊盘/过孔/走线/圆弧/丝印多段线/字符/可见位号/属性文本/封装内建丝印的包围盒（完全在板外的连接器悬出部分按板内交集裁剪忽略），计算内容包围盒、分侧留白与面积占比，并以“铜箔安全边距（默认 `--board-fit-margin-mil 50`）/丝印安全边距 5mil”逐边向下/向上取整求可收缩量（只收缩不扩张，整数 mil）；目标板框=新矩形，圆角半径默认 `--board-corner-radius 100`（0=直角），并由 `maxSafeCornerRadius` 按每项内容“不低于基线到板边距离且不超过安全边距”的约束逐 mil 收敛（实测 555 工程底部焊盘距板边 37.8mil、左下角焊盘使 100mil 圆角收敛为 52mil），保证新轮廓不切焊盘/走线。既有铺铜若为板框形状则记录其 net/layer/pourName/fillMethod/preserveSilos/priority/lineWidth/多边形源，随动作按新轮廓重建；存在非板框形状自定义铺铜、基线 DRC 非 0、或同计划已有其他 PCB 几何修改动作（移动/丝印/位号/布局/重布/新线/新过孔）时阻断或顺延下一轮；与 `pcb.add_copper_pour` 同计划时后者改用实时板框。**默认 `--pcb-board-fit advise` 只输出 `plan.boardFitAdvice`（schema `jlc-eda-live/board-fit-advice/v1`：板框/内容包围盒/留白/利用率/收缩量/圆角与收敛/铺铜重建清单/阻碍项/启用命令）与 skipped 建议项，不写入**；显式 `--pcb-board-fit auto`（或 `JLC_PCB_BOARD_FIT=auto`）才生成动作，`off` 静默。执行端单事务：实时复核板框 PrimitiveId/轮廓源/铺铜数量与参数 → 删除旧铺铜 → 删除旧板框 → `eda.pcb_MathPolygon.createPolygon(['R', leftX, topY, width, height, 0, radius])`（实测 R 语法坐标语义 x=左边界、y=上边界 maxY、height 向下）+ `eda.pcb_PrimitivePolyline.create('', 11, polygon, lineWidth, false)` 建新板框 → 以同一新多边形源逐一重建既有铺铜（保留名称/网络/层/优先级）并 `rebuildCopperRegion()` → 官方 `pcb_Drc.checkDetailed({includeGroups:true})` **DRC=0 硬门禁**；失败删除新建铺铜/新板框、按原轮廓重建旧板框与旧铺铜并复检 DRC=0，复检干净按 `rolledBack+isolatedFailure` 隔离返回（保留 `gateDrc/postRestoreDrc` 证据），否则硬失败提示用备份恢复。`common.polygonPoints` 与执行端 `__polygonPoints` 已支持 R 圆角矩形源解析精确包围盒。run.js `readbackPcbBoardOutline` 强制新会话核对 Layer11 轮廓源/boardBounds 等于新轮廓、既有铺铜数量与 net/layer/pourName/多边形源均按新轮廓重建、DRC=0（成品 `pcb.poured` 缺失只告警），回滚路径核对已恢复原板框/原铺铜且 DRC=0；动作 invoke 超时按 600s/个追加（封顶 1800s）。边界：仅回收外缘留白，**矩形板框无法回收内部大面积空白区（需布局优化/重布局，报告注明）**；保留原有布局时收缩/圆角幅度常只有数十 mil（受位号/丝印贴近板边与安全边距约束，555 工程实测仅收缩 44mil、圆角 100→52mil），如需明显缩小或更大圆角应先整理位号/丝印或做受控布局调整，或显式放宽 `--board-fit-margin-mil`/`--board-corner-radius`（可能带来丝印出板/制造风险，需用户确认）；不移动器件、不改走线；圆角/收缩若被焊盘或走线安全间距约束会自动收敛并在报告留证。②`buildThermalViaActions` 按 `pcb_heat_via` 规则同口径识别 U/Q/IC 的 GND 矩形大焊盘（≥50mil 且 ESOP/QFN/DFN/散热焊盘等提示或面积≥6000mil²）且 180mil 内无 GND 过孔的候选，沿用工程最常见过孔孔径/外径（默认 12/24mil），在焊盘内按“距焊盘边≥8mil、孔间铜间隙≥8mil、单焊盘最多 `--thermal-vias-per-pad`（默认 4，1–9）”计算行列阵列（默认目标 2×2，面积不足按 2×1/1×2/1×1 退化，放不下则标 blocked）。**默认 `--pcb-thermal-via advise` 只输出 `plan.thermalViaAdvice`（schema `jlc-eda-live/thermal-via-advice/v1`：模式/几何/候选焊盘/焊盘框/计划过孔坐标/状态/阻碍项/启用命令）与 skipped 建议项**；显式 `--pcb-thermal-via auto`（或 `JLC_PCB_THERMAL_VIA=auto`）且基线 DRC=0 才生成每焊盘一个 `pcb.add_thermal_vias` 动作，`off` 静默。validatePlan 校验 controlled、目标焊盘存在于基线且网络一致、每个过孔外缘完全位于目标焊盘与板框内（同计划改板框时用新板框）、外径>孔径、viaType 合法、同组过孔铜边间距≥4mil；执行端逐个 `eda.pcb_PrimitiveVia.create` → 官方 DRC 增量门禁（禁止新增违规且总数≤maxDrcViolations，基线 0 时等价 DRC=0）→ 失败删除新建过孔并复检，回到基线按 `rolledBack+isolatedFailure` 隔离返回，否则硬失败；`readbackPcbThermalVias` 强制新会话按相对基线新增过孔集合核对每个计划坐标/网络/孔径/外径及 DRC，回滚路径核对新建过孔已全部删除且 DRC 回到基线；动作 invoke 超时按 180s/个追加。边界：仅解决大 GND 散热焊盘缺少就近接地过孔；孔径/数量、塞孔或开窗回流焊工艺与温升实测仍保留工程判断。
- 批量受控修复回读：同一计划批量 `sch.remove_rectangle` + `sch.add_rectangle` 时，回读按计划待删 ID 集合核对“其余矩形保持”，避免将计划内其它待删旧框误判为意外缺失。
- 技能戳“黑字压框”自愈（2026-12-30 新增）：旧版本写入原理图的技能摘要戳（如 `JLC-EDA-LIVE V1.2 | 2026-12-27 | 基线 1错误 9警告…`，自由文本图元）会被后建/重建的模块框边线穿过（实测戳 BBox Y[190,198] 与框边 Y=194 相交，形成黑字被黑线划穿）。根因是戳文本虽被豁免“内容归属”，却从不迁移。现在规划器用 `buildStampReconcileActions` 检测每个技能戳与既有/计划矩形、标题栏的边线相交（完全位于框内不算），自动生成 `sch.modify_string` 受控动作：执行端经 Source 源数据通道删旧增新，把戳迁到最近的空白页脚槽位（5 单位网格搜索、页面内、避开全部框/标题栏/其他文本），并把内容刷新为本次真实计数 `JLC-EDA-LIVE V2.0 | <日期> | ERC e错误/w警告 | 审计 w警告/b阻塞 | 详见修改报告`；validatePlan 校验目标框无冲突且**只允许改技能自身戳文本**（用户文本拒绝）。持久化通道（2026-12-30 本机 4.1.93 实测定稿）：`sch_PrimitiveText.modify` 是**易失通道**——无头会话同会话可读回、`sch_Document.save()` 也返回 true，但 P1.esch2 磁盘文件不更新、强制新会话回读还原；`sch.modify_string` 执行端固定采用 **`sch_SourcePrimitiveText.remove` + `sch_SourcePrimitiveText.add` 源数据通道删旧增新**（与 `sch.add_text`、矩形 Source add 同一已验证持久化通道，新戳获得新 primitiveId，回读按 `returnValue.newPrimitiveId` 并辅以“技能戳+目标坐标/内容”兜底匹配），Source 异常时才回退 Primitive modify；强制新会话回读仍失败的个别环境归类为**软警告**（`readback.warnings/softFailedCount`，不阻断 PCB 丝印迭代主流程）。实测真实工程旧戳 `cf06d847…` 经 Source 通道替换为 `ad21111a…` 后 P1.esch2 SHA-256 变化且全新会话回读一致。运行真实工程前应先关闭 EDA 客户端中打开的同一工程（客户端占用时 Source 通道可能报 worker 忙/超时）。
- 原理图移动安全口径修正（2026-12-30）：2026-12-29 晚实测“移动 C1 触发 Netlist Error DRC”的真因不是 PCB 移动，而是同计划内的 4 个 `sch.move_component` 网格吸附——`sch_PrimitiveComponent.modify` 只移器件原点，**附着导线端点不跟随**（101 条导线 0 变化），导致网表 26→25、ERC 2→7（C10/R12/J2/U4 全引脚悬空）、PCB DRC Netlist Error 1。现执行端 `__safeSchMoveComponent` 做连线保持式联动：引脚旧坐标重合的导线顶点随器件平移（导线拉伸）、锚定顶点的属性跟随，再移器件；失败按描述符回滚导线/属性/器件。网格吸附价值低，`sch.move_component` 默认**不再生成**，仅显式 `--sch-grid-align`（或 `JLC_SCH_GRID_ALIGN=1`）启用；大模型布局走 `--sch-layout-plan <jlc-eda-live/sch-layout-plan/v1.json>` → `sch.apply_layout` 批量连线保持移动（任一失败整批回滚）。
- PCB 全局重布局兜底（2026-12-30 新增，“局部手段不能修改时”的升级路径）：默认 `--pcb-relayout auto` 是安全策略——局部逃逸本轮 0 动作且仍有密集残余时，只输出 `pcb.auto_relayout` 升级提示并落盘 **`layout-manifest.json`**（schema `jlc-eda-live/layout-manifest/v1`：板框、全部器件坐标/封装/焊盘/网络、机械锚点 `suggestedFixed`（J/CN/P/USB/SW 与锁定件）、丝印碰撞分组/残余/候选）。调用技能的大模型读取清单做布局思考，产出 `jlc-eda-live/pcb-layout-plan/v1`（`fixedDesignators` + `placements[{designator|primitiveId,x,y,rotation?}]`，PCB 单位 mil），用 `--pcb-layout-plan <file>` 重跑：校验板框/ID/数量后生成 `pcb.apply_layout_plan`，执行 `clearRouting('all')`→批量 `pcb_PrimitiveComponent.modify`→`autoRouting()`→`pcb_Drc.checkDetailed({includeGroups:true})`，**DRC=0 硬门禁**。失败恢复（2026-12-30 实测硬化）：v4.1.93 的 `rollbackCommandGroup` **不能可靠撤销 autoRouting**（器件坐标回位但新走线残留，保存后新会话仍报 Track-Pad 间距 DRC；真实工程 V2 八器件对齐方案两度被门禁拦截：3–4 个 `copperThickness1oz` Safe Spacing，min 0–0.48mm < need 0.598mm），因此 `__pcbGateRollback` 无论组回滚结果如何都**显式恢复全部基线坐标→`clearRouting('all')`→`autoRouting()` 为基线布局重建干净布线→复跑 DRC**；复检 0 时动作按 `rolledBack+isolatedFailure` 隔离返回（run.js `readbackPcbRelayout` 同口径判回读通过，整轮 ok=true，`returnValue.gateDrc.violations` 保留违规明细、`postRestoreDrc` 保留复检证据），复检仍非 0 才硬失败并提示用本轮备份恢复。结论：极度紧凑板上的“更疏朗”列对齐可能被物理间距/布线门禁拒绝，技能保证安全试错与零残留，不保证任何主观美化方案都能落板。显式 `--pcb-relayout native` 生成 `pcb.auto_relayout` 调用原生 `eda.pcb_Document.autoLayout()`（+autoRouting+DRC 门禁+回滚）；**实测警告：原生 autoLayout 是无参数盲排，会把 J1/J2/SW1 等机械锚点移到板中央并旋转（35/35 器件大位移），且丝印碰撞由 35 升至 68（DRC 仍为 0），不保证美观/丝印零碰撞，因此默认不自动触发，优先大模型布局计划。** 两条重布局事务的 invoke 超时按 900s/个自适应（封顶 1800s）。
- `--mode preflight`：只读预检，复用实时快照/审计/指纹，校验备份与当前工程及历史 `before-fingerprint.json` 逐文件 SHA-256、旧框来源闭环、计划预览与 6 项门禁，输出 `preflight.json` 与报告 `## 预检结论与门禁`；`readyForRealExecution` 表示门禁通过，由调用的大模型依据 preflight.json 自主决定是否执行真实工程修改（脚本侧安全网：备份、隔离演练、回读、回滚仍为硬证据门禁，不再需用户逐项批准）。

可选 `--cli <lceda-pro.exe>` 用于显式指定嘉立创 EDA CLI。脚本自动完成以下阶段：

1. 校验 CLI 版本和工程入口，确定固定报告路径。
2. 记录修改前设计文件指纹；修改模式先创建唯一备份。
3. 用强制新会话采集实时快照，按 BOM 采集物料价格/库存与替代料报价（`bom-quote.json`；失败不阻断），再执行 40 条规则审计（含位号贴近所属器件与物料价格/库存最优搭配两条新规则）。
4. 根据当前快照生成动作白名单内的计划（含 `pcb.modify_attribute` 位号丝印碰撞避让与远离所属器件就近归位、`pcb.move_component` 丝印碰撞移器件+自动重布线、`sch.add_rectangle` 原理图模块分区矩形、`sch.modify_string` 技能戳压框自愈、`sch.move_component`/`sch.apply_layout` 连线保持式原理图布局、`pcb.auto_relayout`/`pcb.apply_layout_plan` PCB 全局重布局兜底、`pcb.add_copper_pour` 条件判断后受控铺铜）；`apply` 模式先校验外部计划与基线一致。
5. 在独立修改会话中先全量前置复核，再逐项修改和保存。
6. 记录修改后指纹，再用另一个强制新会话采集快照并逐项回读。
7. 审计本 Skill 创建的 CLI 会话均已关闭且无残留。
8. 写入 Markdown 报告、结构化产物和 `result.json`。

默认产物位于系统临时目录下的固定目录 `jlc-eda-live/runs/<工程名>/<mode>`（同一工程同一模式重试复用同一目录，不再生成时间戳/PID 新目录）；每个模式固定一份 `report.md`、`result.json`、`bom-quote.json` 与结构化产物，失败重试覆盖写入且保留可定位的失败状态。允许动作（含 `pcb.modify_attribute` 属性/位号丝印避让与近位归位（`target.autoDesignatorAlign=true`，仅平移位号文本）、`sch.add_rectangle` 模块分区框（含标题栏角部空重叠自动收缩调框）、`pcb.move_component` 丝印碰撞按器件分组的 mil 单位逃逸移动+自动重布线+DRC回滚+失败隔离、`sch.move_component` 器件原点吸附 100mil 网格（原理图 1 坐标单位=10mil，网格=10 单位）；受控修复模式下另校验 `sch.remove_rectangle`；`pcb.modify_silk` 对内建丝印子记录不生效时自动降级 `pcb.move_component`；`pcb.swap_footprint` 仅为白名单占位——CLI 无换封装 API、apply 无执行分支，禁止生成实际动作）、API 约束和会话归属规则见 [实时操作约束](references/live-operations.md)。丝印与 DRC 残余风险口径：`pcb_silk_no_overlap` 的 `silkAutoFixableCount/silkBuiltinResidualCount（含 silk-builtin-geometry / silk-builtin-pad / silk-builtin-via 细分）/padPadRiskCount/modelActionCandidates/modelActionCandidateCount/manualReviewCount` 必须从当前快照实时重算，报告单列 `## 已知残余风险与 DRC 口径`；丝印残余自动处置（2026-12-29 晚定稿）：候选默认由 plan 按碰撞边分组生成每器件至多 1 个 `pcb.move_component`（mil 单位、≤2mm≈78.74mil、整组可解、板内），apply 事务 clearRouting→move→autoRouting→DRC→失败回滚+失败隔离；无法整组安全分离的组输出 `silk-residual-dense-layout` 结构化残余与 `bestEscape`，由调用的大模型决策授权更大偏移/换封装（人工）/接受制造裁剪残余，报告输出连通性证据、计划动作与残余分组；铺铜判定以四通道 `copperPourState`（present/absent/unknown + 置信度）为准，仅 absent/high 可写“确认无铺铜”；原理图模块框自动布局：技能戳文本豁免归属+网络标签实测 BBox→padding 递减找无冲突尺寸→角部空重叠单边自动收缩（`frameAdjustment`）→冲突时 8 方向平移避让→同列左对齐→垂直间距均匀化→模块内器件原点对齐 100mil 网格；安全网（隔离副本碰撞检测、回读、前后 fingerprint、回滚）仍为硬证据门禁；动作执行细则：`pcb.move_component` 偏移校验基准为实时 `beforeState.X/Y`（非静态 baseline），失败仅记 `isolatedFailure` 不阻断后续；`pcb.modify_silk` 降级与 `pcb.move_component` 共用同一事务链；精确铜距 `6.02 mil` 为上一版独立复核历史值，本轮只读取实时官方 DRC 违规数与 Clearance Error 组。

## 证据与报告

- 报告不得预填未取得的证据；失败发生在哪个阶段，就明确写出该阶段及“未取得”项。
- DFM 必须保留原始 `status`、`available`、`reason` 等字段，不得把 `blocked` 或服务不可用写成通过。
- 禁止仅凭计划或动作返回值宣称成功，必须有修改后独立新会话回读、保存状态和文件指纹变化。
- 报告必须输出 `## 布线整洁度、45° 精简与路由感知布局`（修改前后规则指标：走线数/总长/弯折角统计/不必要弯折/非45°/微短段/绕行比/同侧铜层异网穿越器件；精简计划模式/候选/顺延/预估缩短与减弯/跳过统计/动作与回读状态；布局建议评分口径/固定锚点/建议表与启用命令）与 `## 位号丝印归属与近位归位`（审计阈值/远离与误比对计数/计划状态 `planned|advise|no-position|deferred|off`/归位前后间距与侧向）与 `## 物料价格与库存对比及最优搭配`（数据源/时间/币种/汇总/逐行现用与推荐搭配/候选对比表/只读建议与工程师确认边界）；报价未取得时如实写“未取得”，不得把建议写成已改写 BOM。报告还须在 `## 已知残余风险与 DRC 口径` 内输出 `### 打样前关键复核摘要（自动汇总，不替代工程判断）`，汇总网络一致性、电源/地线宽、GND 回流/铺铜层/底层非 GND 走线、过孔/散热/去耦布局、丝印与 DRC 及必须人工复核项，不得把摘要写成自动修复承诺。
- 报告格式、固定路径与原子覆盖、会话表、动作日志和证据规则见 [报告格式](references/report-format.md)。
- 设计规则清单、状态定义和高风险人工判断边界见 [设计规则](references/design-rules.md)。

## 失败处理

发现以下任一情况时，保留已取得产物与失败报告并以失败结束：

- CLI 未找到、版本低于最低要求或本地桥接不可用。
- 工程 `projectId`、页面 UUID、PCB UUID、板框或目标图元与当前基线不一致。
- 计划包含白名单外动作、猜测属性键、越界文本或缺失的基线目标。
- API 返回 `{ok:false}`、PCB 创建或修改返回空值、保存未返回严格 `true`。
- 指纹未变化、强制新会话回读不匹配、回读项目 ID 不一致或动作数不一致。
- 显式标题栏 BBox 文件不存在、格式错误或校准文件非法（`prepare` 阶段直接失败）；页面标题栏 `blocked` 时不得生成新模块框。
- 本 Skill 创建的会话未确认关闭，或仍出现在 CLI 会话列表中。
