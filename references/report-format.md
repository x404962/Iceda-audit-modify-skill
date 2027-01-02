# 报告格式与证据完整性

完整流程由 `scripts/report.js` 生成 Markdown 报告。报告面向人工复核，必须能追溯工程、CLI、指纹、会话、动作、规则证据和失败阶段。

## 固定路径与基本结构

- 报告路径在流程开始时确定：同一工程、同一模式、同一 `--out` 固定目录复用同一路径；默认报告名为 `report.md`，不得自动追加 `-2`、`-3` 等唯一后缀。
- 报告与 JSON 产物采用“同目录临时文件写完再原子替换”的方式覆盖写入；写入中断或失败时保留上一版完整文件或明确的失败状态，不留下截断文件。
- 运行开始可清理上次留下的中间产物（快照、审计、计划、回读等），但不得在写出新报告前删除上一份完整报告；需要保留历史版本时只能通过显式 `--keep-history` 选项。
- 原理图分区框的 `placement` 须保留 `ownedContentCoverage / missingOwnedContentCount / contentConflictCount / moduleOverlapCount / borderConflictCount / titlePlacementOk / padding / layoutStatus` 等质量字段；`softBorderConflictCount` 仅作兼容诊断项，不得单独据此宣称布局合理。
- 标题按模式输出“巡检报告”或“修改报告”，并包含工程名。
- 报告头部保留模式、运行 ID、执行结果、当前或失败阶段、开始时间和完成时间。
- 工程环境章节必须列出工程入口、目录、`projectId`、CLI 路径与版本、产物目录、报告路径和备份路径。
- 备份未创建时必须写“未创建”及对应阶段；不得省略或伪造路径。

## 设计文件指纹

至少展示设计相关文件的修改前后大小、SHA-256 和变化状态。只读巡检必须证明指纹未变化；修改模式在计划含动作时必须证明至少一个设计文件发生变化。

指纹比较只用于证明文件是否改变，不能替代内容回读。未执行比较或只取得单侧指纹时，明确标记“未比较”或“未取得”。

## 会话与关闭状态

报告需分别列出修改前快照、实时修改、强制新会话回读的会话 ID、`owned`、`reused`、`origin`、`closed` 和 `closeResult`，并列出后续会话残留审计：

- 本 Skill 创建的会话 ID；
- 结束时仍残留的会话 ID；
- 每个自建会话在 `session list` 中的状态与终态判定；
- “通过”或“未通过”的最终结论。

复用会话不得冒充本 Skill 创建；旧会话或用户会话不得记作本流程清理对象。

## 强制新会话回读

`readback.json` 的 `checks` 是**对象**（会话/项目一致性摘要，如 `afterSnapshotSessionId`、`distinctFromApply`、`afterProjectId`、`planActionCount`、`applyActionCount` 等），不是数组，也不是按动作 ID 索引；逐动作回读结果在顶层 `items` **数组**（每项含 `actionId`、`type`、`primitiveId`、`ok`、`mismatches`、`compared`、`error`）。顶层摘要字段（`ok`、`softFailedCount`、`warnings` 等）以实际结构为准。脚本化消费请读 `readback.items` 并按 `actionId` 匹配；遍历 `readback.checks` 时用 `Object.entries`/`Object.values`，不要对 `checks` 用 `.length`/`.filter`/`for...of` 当数组处理。

报告必须逐项展示动作 ID、动作类型、结论、图元 ID、不匹配项和错误说明，并汇总：

- 修改后快照是否来自强制新会话；
- 修改会话、修改前快照和修改后快照的 ID 是否满足独立性；
- 回读 `projectId` 是否与基线和计划一致；
- 计划动作数、执行动作数是否一致；
- 全部动作是否通过回读。

没有回读产物时写“未取得（失败于某阶段……）”，不得根据动作返回对象推断已通过。

`pcb.move_component` 的隔离回滚分类（2026-12-29 晚新增）：执行期因官方 DRC 失败被事务自动回滚且执行结果带 `isolatedFailure=true` 的动作，强制新会话回读改为按计划 `baselineX/baselineY`（旋转按 `rotation`）核对器件已回到原位——位置一致时该回读项结论为通过，并标注 `rolledBack=true`、`isolatedFailure=true` 与 DRC 失败警告（`warnings`），不计入“回读失败项”；若 baseline 位置也不匹配（回滚本身失败），仍判该回读项失败并使整轮 `readback.ok=false`。成功（未隔离）的移动仍按目标 `x/y/rotation` 走常规字段比对。

2026-12-30 新增回读分类：`sch.modify_string` 按 `primitiveId` 在新会话文本集合中核对 `X/Y/Content`（戳自愈）；`sch.apply_layout` 逐 move 核对器件原点 `X/Y`；`pcb.auto_relayout`/`pcb.apply_layout_plan` 核对执行结果 `readbackValid` 与新会话 `pcb.drc.totalCount<=maxDrcViolations`，执行期门禁失败并回滚的动作标 `rolledBack=true`、`isolatedFailure=true` 且保留回滚证据（基线坐标/命令组回滚/重布线），回读项按回滚语义判定；`pcb.add_copper_pour` 按 `returnValue.primitiveId` 在新会话 `pcb.pours` 定位并核对 `Net/Layer/PourName`，同时在 `pcb.poured` 核对重建成品（缺失只进 `warnings` 软提示），门禁删除回滚的隔离项必须确认该 ID 已消失且新会话 DRC=0 才判通过。

报告呈现硬要求（2026-12-30 晚补，`report.js` 的 `readbackConclusion`/`renderReport` 已实现并受功能回归保护）：①回读表“结论”列对 `ok=true && rolledBack && isolatedFailure` 的项必须写 `通过（门禁失败，已安全回滚）`，不得只写“通过”而让读者误以为布局已落板；②回读表后必须输出 `### 回读警告与门禁回滚证据` 小节，逐条列出回读项 `warnings`（含官方 DRC 违规规则/对象/实测与要求间距）；③动作日志对应动作必须输出 `安全回滚/隔离证据` 块：`rolledBack/isolatedFailure/readbackValid` 布尔、`action.warnings`、`returnValue.gateDrc.violations`（最多 12 条）与 `returnValue.postRestoreDrc`；动作摘要行需含 `rolled-back`/`isolated-rollback` 标记。

铺铜呈现硬要求（2026-12-30 补，受功能回归保护）：④PCB 章节必须渲染 `- 自动铺铜条件判断：mode=…，网络=…，目标层=…；铺铜状态=…，板框=…，板框轮廓源=…，网络存在=…，基线 DRC=…；结论=**全部条件满足/条件未全部满足**`（取自 `plan.copperPourAdvice`），未满足时逐条列 `blockers`；`advise` 模式必须显式写明“默认仅建议模式，未创建任何铺铜”并给出 `--pcb-copper-pour on` 启用命令；⑤计划含 `pcb.add_copper_pour` 动作时必须输出动作摘要行（动作 ID、网络、层、铺铜名、填充法）与执行链（create→rebuild→DRC 门禁→删除回滚→新会话回读）；⑥铺铜动作日志的 `#### API 返回值` 必须保留 `primitiveId/net/layer/pourName/polygonSourceKind/rebuild/drc`，门禁回滚时复用③的 `gateDrc/postRestoreDrc/deleteResult` 证据块；⑦报告不得把 advise 建议模式描述成“已铺铜”，也不得把 rebuild 软警告（定义已落盘、成品需客户端重建）写成动作失败。

位号归属与 BOM 选型呈现硬要求（2027-01-01 补，受功能回归保护）：⑧存在 `pcb_designator_association` 规则或 `plan.designatorAlign` 时必须输出 `## 位号丝印归属与近位归位` 章节：规则状态、模式（auto/advise/off）、阈值、安全间距、可见/可归属/远离/更贴近其他器件/需归位计数与最大间距；候选表逐行给出位号、所属器件、原间距、阈值、最近其他器件及间距、判定（`far-from-owner` / `closer-to-other` / `far-and-closer-to-other`）、归位状态（`planned|advise|no-position|deferred|off`）与归位后间距；列出本次 `pcb.modify_attribute` 归位动作的原→新坐标与间距变化（含朝向规范化动作的 `旋转°/镜像 → 0°/镜像` 与是否含平移，以及审计倒置/镜像异常计数与 `orientationIssues` 状态）；`advise` 必须写明仅建议并给出 `--designator-align auto` 启用命令，`off` 写明已禁用；不得把归位描述成移动器件或重布线。⑨报告必须在 `## 41 条规则实时证据` 之前输出 `## 物料价格与库存对比及最优搭配`：数据源/采集时间/币种/状态/离线输入文件与报价口径、采集告警、BOM 汇总（行数/数量/有效报价/未取得/缺货/库存不足/保持/替换/人工）、成本对比（当前整单/建议整单/节省；存在未报价行时整单写“未取得”并给出已报价行小计与建议小计）；逐行表（行号/位号/规格/封装/数量/现用料号/现单价/现成本/现库存/建议动作/推荐料号/推荐单价/推荐成本/节省）；对存在候选或有推荐理由的行输出现用报价明细（含最小起订/起订成本）与候选对比表（候选料号/型号/品牌/封装/库存/单价/成本/降本差/JLCPCB 库类型/说明）；报告必须保留“只读建议、不自动改写 BOM/器件属性、等效替代需工程师确认耐压/介质/精度/温升与装配工艺、价格库存以下单页面为准”的边界声明。`--bom-quote off` 时写“未执行联网询价”，不得伪造报价；所有未取得价格/库存一律写“未取得”。

走线精简与路由感知布局呈现硬要求（2027-01-01 补，受功能回归保护）：⑩存在 `pcb_routing_clean` 规则、`plan.routingBeautify` 或 `plan.pcbLayoutAdvice` 时必须输出 `## 布线整洁度、45° 精简与路由感知布局`：修改前后规则状态与指标（走线数/总长/弯折角统计/不必要弯折/非45°/微短段/绕行比/同侧铜层异网走线穿越器件本体段数与器件数）；本次精简计划模式、候选/计划/顺延数、净长度变化与弯折变化、锐角拐角修复数与有界长度增量、跳过统计、候选表（网络/层/锚点起止/旧长→新长/旧弯→新弯/长度变化/原因）与安全口径（常规精简长度不增、不新增微短段、不在共享节点新造锐角/斜角；锐角修复 ≤40mil/处且 ≤1.5×、弯折夹角至多 +1、其余分支夹角仅 90°/135°/180°；删旧建新后重建既有铺铜成品并先提交命令组再做 DRC 增量门禁）；计划含 `pcb.beautify_routing` 时必须逐动作列执行/回读状态（门禁失败回滚必须写“已恢复旧走线并复检无新增 DRC 违规”，基线与修改后违规数一并保留）；`advise`/`off` 显式写明未生成动作及启用命令；布局建议必须列评分口径、固定锚点、当前总 HPWL、干扰统计、建议表（位号/封装/原→新坐标/位移/预估缩短/干扰段数/置信度/说明）、默认模式与启用/回灌命令；不得把布局建议写成已经落板，也不得把门禁回滚写成成功移动。

层叠结构与多层专项呈现硬要求（2027-01-01 补，只读）：存在 `pcb_structure_stackup` 规则或 `pcb.structure` 时必须输出 `## PCB 层叠结构与多层专项检查`：数据来源（`pcb/*.epcb2` 路径/PCB 文档 UUID/规则模板/规则数）、自动识别实际铜层数（未启用内层不计入）、板框/器件/焊盘/网络/过孔/GND 覆铜层概览、总厚/铜厚/介质厚度/对称性、层叠表（顺序/层ID/层名/类型/作用/材料/厚度/εr/tanδ）、`missingParams` 缺失项与 `designInputsUnmodeled` 未建模输入、过孔 ViaType 统计与盲埋孔规则、四层及以上内层参考/电源平面证据（两层写不适用与回流口径）、按实际层数适配的 SI/PI/EMI/热/过孔/制造状态矩阵（MANUAL/N/A 不得写成 PASS）、自动修改清单（结构检查只读，不修改层数/层叠/阻抗/载流）、优化前后对比与人工复核事项；必须写明“官方 DRC 通过不代表 SI、PI、EMI/EMC 和热设计已验证通过”。若 `pcb.structure` 缺失/解析失败，仍输出章节并明确未取得层叠数据、不猜测实际层数。

## 实时指标与 DFM

报告需对比修改前、修改后至少以下指标：原理图 ERC、PCB DRC、DFM、PCB 飞线、原理图 BOM、PCB BOM、原理图网表和 PCB 网表。

DFM 必须原样保留并展示：

- `status`
- `available`
- `reason`
- `buildType`（如快照存在）
- `checked`（如快照存在）

例如 `blocked / available=false / reason=NOT_PRIVATE` 必须保持阻塞，不得改写为通过、不可用即忽略或推定可制造。

## 动作日志

每个计划动作必须包含：

- 动作 ID、类型、结论、失败阶段和耗时；
- 动作前实时证据；
- 完整参数；
- API 返回值；
- 动作后实时读回；
- 预检、是否发生修改、影响的文档范围、动作内读回是否有效、是否持久化、保存记录和错误。

未执行或被跳过的动作也要保留条目和原因，不能只展示成功动作。

`pcb.modify_attribute` 动作须展示属性原/新值与身份字段核对结果，涉及位号时同时展示位号原/新位置与文本框、运动前后碰撞和越界核验结果；`sch.add_rectangle` 须展示从左上角起的 8 字段参数、页面范围、创建前后矩形 ID 集合恰好新增一个的证据、独立 `get()` 回读结果，以及完整内容覆盖/冲突/标题策略/标题栏障碍避让证据；受控 `sch.remove_rectangle` 须展示来源历史文件、记录几何/样式、目标旧框实时读回、删除前后 ID 集合变化、独立回读与强制新会话回读结果。两类动作均须通过强制新会话按 `PrimitiveId` 回读全部声明字段，且 `pcb.modify_attribute` 须确认 `PrimitiveId/ParentPrimitiveId` 未变化。清线重布类动作（`pcb.apply_layout_plan`、`pcb.auto_relayout`、`pcb.move_component`、`pcb.modify_silk` 降级移动）在动作日志/返回值中保留重布线质量证据：`rerouteScope`（`local|local-fallback-full|full|none`，局部优先范围）、`affectedNets`（受影响网络清单）与 `localReroute`（`attempts` 尝试次数、`nets/affectedLines/affectedVias/totalLines/deletedLines/deletedVias`、`route` 布通计数与 `failedNets`、`acuteCount/acuteBaselineCount`、`fallbackReason` 回退原因）；报告须在布局段落输出“重布范围（动作 id）：<scope>；局部重布已采用/未采用（尝试 N 次）…”，并在回退整板时如实注明“自动回退整板清线重布”；`gndViaRestore`（基线 GND 过孔数、已存在/自动补回数、坐标与错误）、`acuteGuard`（基线/当前锐角数、斜角数、样本；`ok=false` 表示锐角超基线被拒并回滚）、回滚时的 `copperRestore`（删除/重建走线与过孔数、`geometryVerified/viaVerified`、逐网长度差异）以及 `postRestoreDrc`；若同会话 `postRestoreDrc` 为批量重建走线的连接性缓存假阳性（仅 `No Connection`），报告须注明最终以强制新会话回读 `afterSnapshot.pcb.drc` 为准，不得把假阳性写成动作失败或把未验证恢复写成成功。

## 模块布局结论

报告在动作执行日志之后、规则证据之前插入 `## 模块布局结论` 章节：

- 表格展示每个模块的模块名、`layoutStatus`、覆盖率（覆盖对象数/应覆盖对象数）、缺失数、内容侵入数、模块重叠数、边界冲突数、`titleAnchorPolicy`、`titlePlacementOk`、`titlePolicySatisfied` 和单模块结论；值来自本次审计/计划同一口径，不得用预设结论补全。
- 展示 `### 标题栏几何与避让状态` 表格：页面、`showTitleBlock`、`titleBlockAvoidanceStatus`、`titleBlockGeometry.source`（含 `model-selected-candidate`）、`reliable`、`confidence`（含 `model-decision`）、`derivation`；`manual/blocked` 时明确写"标题栏几何不可用/来源校验失败，列出全部候选证据供大模型自主选定"，禁止伪造已避让。其下 `#### 标题栏几何证据链（原始与变换 BBox / 模板与组件定位 / 文件指纹）` 必须逐页展示：页面身份（pageKey、sourceFile 相对路径、SHA-256、size、mtime）、页面边界/标题栏 BBox/候选 BBox（含页面内外/与页面边界偏差）、模板定位（name、documentUuid、deviceUuid、recordId、start、rotation、rowSizes、colSizes、tableWidth/Height、tableDigest）、组件放置（componentUuid、partId、x、y、rotation、isMirror）、候选约定及是否落入页面、大模型自主选定的约定与最终 BBox（modelSelectedConvention/modelSelectedBox）、校准规则（matchedEntryId、verified、referenceBox、transform）、显式 BBox 元数据（可选）、保存后 `lineage` 血缘（前后 SHA-256 与一致证据）、失败/阻塞原因与 `evidenceDigest`。
- 报告在模块布局结论之后增加 `## 已知残余风险与 DRC 口径`：使用实时重算的 `silkAutoFixableCount`、`silkBuiltinResidualCount`（细分为 `silk-builtin-geometry` / `silk-builtin-pad` / `silk-builtin-via`）、`padPadRiskCount`、`connectorOverhangCount`、`builtinSilkOutsideBoardCount`、`modelActionCandidateCount`、`manualReviewCount`，声明真实碰撞总数＝自动可修复＋封装内建遗留（对去重），并列出 `modelActionCandidates`（每处冲突器件对/封装/类型/坐标/动作族），由调用的大模型依据证据自主选定动作；不得用移动位号/删除图形/改阈值伪装修复；官方 DRC 输出 state、违规数与 Clearance Error 组；精确铜距单独注明上一版独立焊盘形状级复核值 `6.02 mil`（VBUS / J2.1，历史来源），本轮不重新执行焊盘形状级铜距重算且不重提旧 D001 包围盒近似误报。该章节还必须渲染（2026-12-29 晚新增）：①本轮计划中的 `pcb.move_component` 分组动作清单（位号、目标 mil 坐标、位移 mm、解析碰撞对数）与 `silk-residual-deferred-next-run`、`silk-residual-dense-layout` 残余分组（含 `bestEscape` 与原因）；②铺铜判定行 `铺铜判定：status=<present/absent/unknown>，confidence=<high/medium/low>；覆铜定义/覆铜成品/填充/实心区域计数`，仅 `absent/high` 可写“确认无铺铜”；③发生角部空重叠自动收缩调框时，模块布局段落输出 `标题栏/障碍角部自动调框（N 个模块）：<模块>（<edge>:<from>→<to>，…）`，证据取自 `placement.frameAdjustment.adjustments`；④存在 `sch.modify_string` 戳自愈动作时输出 `技能戳文本自愈（黑字压框修复）：<primitiveId> 由 (x,y) 迁至 (x,y)，内容刷新为本次实时 ERC/审计计数`，并在动作日志保留戳文本原文/新文与迁移槽位证据；⑤存在 `pcb.auto_relayout`/`pcb.apply_layout_plan` 或 `pcb.auto_relayout` 升级跳过时，输出全局重布局链路结论（引擎/移动数/autoLayout 与 autoRouting 成功计数/DRC/回滚状态）与 `layout-manifest.json` 产物引用，且必须保留“原生 autoLayout 为无参数盲排、可能移动机械锚点并使丝印增多，优先大模型 `pcb-layout-plan/v1`”的风险提示。
- 报告在 `## 已知残余风险与 DRC 口径` 中输出 `### 打样前关键复核摘要（自动汇总，不替代工程判断）`：汇总 `pcb_ratlines`/`pcb_bom_consistency`（网络连接一致性）、`pcb_trace_width`（电源/地最小线宽与窄线数）、`pcb_ground_return`/`pcb_remove_island`（铺铜状态/GND 铺铜层/GND 过孔/底层非 GND 走线）、`pcb_via_reliability`/`pcb_pad_reliability`/`pcb_heat_via`/`pcb_placement_rational`（过孔焊环、热焊盘缺就近过孔、去耦/滤波电容超 250mil 计数）、`pcb_silk_no_overlap`/`pcb_drc` 与必须人工复核项（实际电流/铜厚/温升与线宽载流、电容耐压/纹波/温度、电阻功率/耐压、LED 极性限流、按键/连接器机械与引脚定义、高压涉电爬电距离/电气间隙/绝缘及热设计）；数值全部取自本次实时规则 metrics，未取得写“未取得”，不得把摘要写成自动修复承诺。
- `--mode preflight` 报告标题为"预检报告"，并在模块布局结论前输出 `## 预检结论与门禁`：是否满足真实工程正式修改门禁（`readyForRealExecution` 表示门禁通过，由调用的大模型依据 preflight.json 自主决定是否执行真实修改，脚本侧安全网——备份/隔离演练/回读/回滚——仍为硬证据门禁，不再需用户逐项批准）、6 项门禁表、备份与指纹校验（选中备份、候选数、参考指纹、与工程/指纹逐文件结果）、旧框来源闭环与自主路径（历史目录、可信记录数、既有矩形分类计数、未知样本、闭环成立自主重建/无法闭环自主从干净备份恢复重跑）、计划预览（有效/动作数/动作类型/跳过项/动作 ID 清单，不落地）。
- 只有存在模块结果、全部 `layoutStatus=ok`、`ownedContentCoverage >= 1 - 0.01`（容差 0.01）、缺失/内容侵入/模块重叠/边界冲突均为 0、`titlePlacementOk && titlePolicySatisfied` 为真、无标题栏 `manual`、无 `manual/unknown/blocked` 模块阻塞项且无相关计划跳过项时，总论才可写“模块布局合理”；否则写“模块布局未完成，不能判定为合理”，并列出缺失对象（模块/对象类型/对象 ID/原因）、侵入对象、阻塞对象（含标题栏/既有框/来源）、计划跳过项的阻塞对象与人工处理建议。
- 报告注明标题策略为 `preserve-original`，不强制统一角落/统一 inset；并展示标题角落/内边距是否一致；若业务显式要求统一而未满足则不得判合理，提示人工处理。

`## 未完成、跳过与需工程判断项` 的“需工程判断事项”表后增加 `#### 丝印遗留项与人工确认分类（pcb_silk_no_overlap）`：展示真实碰撞总数=自动可修复项+封装内建布局遗留项的等式、内建越界单列计数、连接器悬出、焊盘-焊盘诊断对数、`silkCoverage.complete`/范围/忽略计数、按类别聚合表（分类、类别、数量、严重度、可处理方式、涉及器件/封装、典型样本含坐标）、高发器件 offenders、去重忽略样本样例及焊盘-焊盘重叠样本；封装内建遗留项不得建议通过移动位号规避。

报告在 `## 布线整洁度、45° 精简与路由感知布局` 之后增加 `## 板框空间利用、圆角轮廓与散热过孔`（数据取自 `plan.boardFitAdvice` / `plan.thermalViaAdvice`、`pcb_heat_via` 规则与执行结果）：①板框适配行须展示模式/是否达标、原板框尺寸、内容包围盒（焊盘/过孔/走线/丝印/位号/字符，忽略完全在板外的连接器悬出部分）、分侧留白、内容包围盒面积占比、铜箔/丝印安全边距、可收缩量（分侧/合计/宽高/面积减少比例）、目标圆角（请求值与受净距约束收敛后的 `maxSafeCornerRadius`）、R 圆角多边形源、当前板框形态与待重建铺铜清单；`advise` 模式输出启用命令；`pcb.modify_board_outline` 动作输出状态/回读/回滚（已恢复基线板框与旧铺铜并复检 DRC=0）/告警。②散热过孔行须展示模式、默认孔径/外径与单焊盘上限、边距/间隙口径、`pcb_heat_via` 规则状态、阻碍项、候选焊盘表（位号/焊盘/网络/焊盘尺寸/180mil 内 GND 过孔数/计划过孔行列与坐标/状态/说明）、`advise` 启用命令、`pcb.add_thermal_vias` 动作状态/回读/告警；并注明“散热过孔只解决大 GND 散热焊盘缺少就近接地过孔，具体孔径数量/塞孔或开窗工艺/热设计仍保留工程判断”。

## 41 条规则证据

报告章节标题按本次实时规则数组长度输出（当前 41 条，`## 41 条规则实时证据`），先给出修改前后状态总表，再逐条给出分类、状态、动作类型、严重度、建议、证据列表和指标。状态口径必须明确：

- `manual`、`unknown`、`blocked` 不得视为通过；
- `not_applicable` 只表示当前工程不适用；
- 高风险拓扑、防反接、地分割、差分、高速布线、重布线与制造包保留工程判断。

每条证据应说明数据来源和具体观测，不使用与本次快照无关的预设描述。`pcb_silk_no_overlap` 必须原样展示 `silkCoverage.complete`、覆盖范围说明、位号/字符串/丝印几何/内建丝印计数、`actionableAutoCollisionCount/builtinLayoutResidualCount/totalCollisionCount` 等式、内建越界单列计数、`connectorOverhangCount`、`padPadOverlapCount`、`collisionGroups`、`residualOffenders`、`ignoredSamples` 与去重碰撞样本；`sch_modular_zone` 必须展示正式模块标题数量、完整内容覆盖率/缺失对象/内容侵入/模块重叠/边界与标题栏冲突、模块框候选与既有框状态、标题策略指标、标题栏几何 `source/reliable/derivation/status` 及读取状态。

## 失败阶段与缺失项

- 流程失败时报告顶部先给出失败阶段、错误和阶段记录。
- 只展示失败前实际取得的实时证据。
- 未取得的文件指纹、快照、审计、计划、执行日志、回读、会话审计或报告写入结果必须写“未取得”，并标明失败阶段。
- 失败报告和 `result.json` 仍应尽量写入先前产物，以便复现和清理。
- 标准输出只打印包含 `ok`、模式、运行 ID、失败阶段、产物目录、报告路径和错误的 JSON 摘要，并以非零退出码表示失败。

## 条件性章节同名清单（2027-01-02 补齐）

`report.js` 除上述固定/专项章节外，还会按运行状态输出下列 `##` 一级章节，本章节名必须与源码保持一致（文档中不得遗漏）：

- `## 失败结论`（流程失败时输出，含失败阶段、错误与阶段记录）
- `## 工程与运行环境`（工程入口/目录/`projectId`/CLI 路径与版本/产物目录/报告路径/备份路径；备份未创建写“未创建”）
- `## 设计文件指纹变化`（修改前后大小、SHA-256 与变化状态；未比较写“未比较/未取得”）
- `## 会话归属与关闭状态`（修改前快照/实时修改/强制新会话回读会话 ID、`owned`/`reused`/`origin`/`closed`/`closeResult` 与残留会话审计）
- `## 强制新会话回读结论`（逐动作回读表与 `### 回读警告与门禁回滚证据`）
- `## 前后实时指标对比`（ERC/DRC/DFM/飞线/两套 BOM/两套网表；`### DFM 原始结论` 保留原样字段）
- `## 失败阶段与证据完整性`（收尾章节，未取得项须标“未取得”及失败阶段）

`result.json` 顶层补充 `flagAdjustments`（被保守回退/钳制的显式参数证据）与 `groupCommit`（`not-attempted|failed|committed` 三态）等同口径字段；报告与结果中的证据字段须保持一致，不得只写结论省略失败来源。
