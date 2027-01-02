# 设计规则与判断边界

实时审计固定输出 41 条规则，分为三类：11类基础规范 28 条（原理图 16 条、PCB 12 条）、扩展检查 9 条（原理图 2 条、PCB 7 条）、扩展优化 4 条（PCB 3 条、物料与生产优化 1 条）。规则结论必须来自本次 CLI 实时快照，不使用静态导入或旧 Skill 结果。

## 11类基础规范（28 条）

### 原理图基础规范（16 条）

| 规则 ID | 检查名称 |
| --- | --- |
| `sch_modular_zone` | 模块化分区标注 |
| `sch_component_param_full` | 阻容感与磁珠电气参数完整 |
| `sch_layout_readable` | 原理图布局简洁易读 |
| `sch_reverse_protect` | 外部电源接口防反接与限流保护 |
| `sch_power_isolation` | 电源支路预留隔离测试点 |
| `sch_test_point` | 关键电源与信号测试点 |
| `sch_unused_pin_mark` | 闲置引脚处理标记 |
| `sch_bom_unify` | 阻容规格统一并简化 BOM |
| `sch_io_reserve` | IO 接口与兼容电路预留 |
| `sch_ground_split` | 数字地/模拟地与共地策略 |
| `sch_net_naming` | 网络命名标准化 |
| `sch_analog_direction` | 模拟链路信号流向标注 |
| `sch_diff_constraint` | 高速差分线约束标注 |
| `sch_version_log` | 参数与设计修改版本记录 |
| `sch_title_info` | 图纸标题栏信息规范化 |
| `sch_quick_verify` | 整体运行可行性快速核验 |

### PCB 基础规范（12 条）

| 规则 ID | 检查名称 |
| --- | --- |
| `pcb_placement_rational` | 器件布局与去耦就近 |
| `pcb_silk_no_overlap` | 丝印无重叠且清晰可读 |
| `pcb_designator_association` | 位号丝印贴近所属器件易比对与朝向可读（倒置/镜像） |
| `pcb_routing_clean` | 走线简洁与路径合理性 |
| `pcb_corner_45deg` | 走线拐角符合 45°/90° 规范 |
| `pcb_impedance_control` | 阻抗与叠层控制 |
| `pcb_diff_route` | 差分线同层、等距与等长 |
| `pcb_trace_width` | 线宽匹配电流与工艺能力 |
| `pcb_copper_clearance` | 铜皮与走线安全间距 |
| `pcb_pad_reliability` | 焊盘孔径与焊环可靠性 |
| `pcb_via_reliability` | 过孔导通与散热可靠性 |
| `pcb_remove_island` | 清除孤立铜岛 |

## 扩展检查（8 条）

### 原理图扩展检查（2 条）

- `sch_erc`：原理图 ERC 实时检查。
- `sch_bom_coverage`：原理图 BOM 覆盖完整。

### PCB 扩展检查（7 条）

- `pcb_board_outline`：板框完整性与几何范围。
- `pcb_drc`：PCB DRC 实时检查。
- `pcb_ratlines`：飞线与连接完成度。
- `pcb_dfm`：DFM 可制造性实时检查。
- `pcb_bom_consistency`：原理图、PCB、BOM 与网表一致性。
- `pcb_manufacture_data`：完整制造数据导出与复核。
- `pcb_structure_stackup`：PCB 层叠结构与多层专项适配（2027-01-01 新增，只读）：从 `pcb.structure`（工程 `pcb/*.epcb2` 的 LAYER/LAYER_PHYS/RULE/RULE_TEMPLATE 解析）识别实际铜层数与层叠；缺失参数显式列 `missingParams`，解析不到保持 `manual`、不猜测层数；两层只评估外层/通孔/对称性，四层及以上检查内层 GND/PWR 平面与内层信号参考证据；`domains.{si,pi,emi,thermal,via,manufacture}` 按实际层数输出状态（未仿真项保持 `manual`/`not_applicable`，不得标为验证通过）；不修改层数/层叠/铜厚/介质/阻抗/载流参数。

## 扩展优化（4 条）

- `pcb_layer_balance`：布线与参考平面分布均衡。
- `pcb_ground_return`：地回流路径与覆铜完整性。
- `pcb_heat_via`：散热焊盘就近过孔；候选证据含 `padPrimitiveId/padCenter/padSize/nearbyGndVias`，可受控消费为 `pcb.add_thermal_vias`（默认 advise，显式 `--pcb-thermal-via auto` 才在焊盘内添加 GND 过孔阵列，需 DRC 增量门禁；具体孔径/数量/塞孔工艺保留工程判断）。
- `sch_bom_cost_stock`：物料价格与库存对比及最优搭配（只读询价建议）。

电源/地布局与回流自动复核口径（2027-01-01 增强，不新增规则条数/动作/开关）：`pcb_placement_rational` 按 PCB 焊盘真实网络识别“电源网—地”去耦/滤波电容，计算到同网 IC 电源焊盘的 pad 中心距（复核阈值 250mil；存在超阈值项时 `warning` 并提示按电容用途/连接路径复核，否则保持 `manual`）与地焊盘到最近 GND 过孔距离；`pcb_trace_width`/`pcb_via_reliability` 以统一电源/地网名（GND/AGND/PGND/VSS/VCC/VDD/VBUS/VIN/VOUT/BAT±/3V3/5V/SW/LX/PH/BST 等）输出逐网最小/最大线宽、窄线计数、总长、过孔数与最小焊环；`pcb_layer_balance`/`pcb_ground_return` 输出 GND 铺铜层、底层非 GND 走线长度与占底层比例、GND 过孔/走线统计。快照不含实际电流、铜厚、温升、电压等级、器件耐压/功率与机械空间，因此线宽载流、电容/电阻降额、LED 极性限流、按键/连接器引脚定义与机械空间、功率地/信号地分割/单点连接、涉市电/高压爬电距离与电气间隙均**只输出几何证据与人工提示，不自动改线宽/移动电容/改地平面**。

布局移动局部重布口径（2027-01-02 增强，不新增规则条数/动作/开关）：`pcb.apply_layout_plan`、`pcb.move_component`、`pcb.modify_silk` 降级移动在移动前计算“受影响网络”（被移动器件焊盘所属网络，基线 `pcb.pads` 归属优先、回退实时 pads）；仅当受影响走线数 >0、<= 总走线 60% 且无锁定铜箔时启用局部重布：只删除受影响网络的走线/过孔，其余网络基线铜箔保留；移动后先恢复 GND 缝合/散热过孔，再 `autoRouting({ RoutingNets: 受影响网络, cornerStyle:0, optimization:1 })`（默认保留已有图元）。局部阶段以“路由返回无 `failedNets` 且成功网络数≥总数”与“锐角数不超基线（`acuteAllowance` 同既有授权）”判定；不干净时清理受影响网络→恢复 GND 过孔→重试，最多 3 次（autoRouting 非确定性）；仍不干净或局部后重建铺铜 DRC 不干净时自动回退整板 `clearRouting('all')`+恢复 GND 过孔+整板 `autoRouting`+同一门禁，再失败按既有确定性回滚（精确重建基线铜箔/坐标）。`pcb.auto_relayout` 原生盲排涉及全板器件，固定走整板路径；`reroute:false` 记 `rerouteScope:'none'`。审计规则口径不变：局部重布只保证不新增锐角、GND 过孔不丢与 DRC=0，不承诺改善 `pcb_routing_clean` 的弯折/总长/同侧异网穿越指标（重排受影响网络可能使其上升，审计如实输出）。

重布线质量保持口径（2027-01-01 晚增强，不新增规则条数/动作/开关）：`pcb_corner_45deg` 的锐角判定（同网同层走线共享端点夹角 <75°，含 0°/45° 分支与重叠射线）同时作为清线重布动作的输出约束——`pcb.apply_layout_plan`/`pcb.auto_relayout`/`pcb.move_component`/`pcb.modify_silk` 降级移动在 `autoRouting` 后自动补回基线 GND 缝合/散热过孔，并统计当前锐角数；超过基线锐角数或采集失败即拒绝落盘并回滚。回滚优先按基线精确重建走线/过孔（逐网逐层总长 ±0.5mil + 过孔集合几何核对），避免旧“清线重布”回滚再次产出锐角或丢失 GND 过孔；同会话 DRC 对批量重建走线可能报 `No Connection` 连接性缓存假阳性（新会话 DRC=0），故精确恢复后以强制新会话回读 DRC 作为最终判定，并在动作证据中分别记录同会话 `postRestoreDrc` 与新会话回读结果。规则本身的状态口径、阈值与 pass/warning/error 判定不变。

## 分区框与丝印规则的实时判定口径

- `sch_modular_zone`：读取同页图面文本、真实矩形图元和闭合多边形，复用与自动规划相同的模块归属算法，把标题、所属器件/引脚/可见属性、连通导线、悬空端点网络标签与邻近说明文本组成各模块 `expectedOwnedContentCount`。多边形读取失败时为 `blocked`，解析不完整时为 `unknown`；无正式标题但存在模块/说明文本时为 `manual`；无正式标题且无模块文本时为 `not_applicable`；所有模块既无覆盖框或被完整正确覆盖且无冲突时为 `pass`；存在未覆盖标题且无坏既有框时为 `warning`；**标题在框内但缺少任意模块内容、侵入其他模块内容、模块框重叠、越出页面/固定标题栏障碍、标题策略不满足或既有框来源无法确认时转 `manual` 并列出缺失/侵入/阻塞对象，不得因标题被覆盖而伪通过**。证据须包含 `expectedOwnedContentCount / coveredOwnedContentCount / ownedContentCoverage / missingOwnedContentCount / contentConflictCount / moduleOverlapCount / borderConflictCount`，以及 `missingOwnedObjects（objectType/objectId/module/bbox/reason）`、`intrudingObjects` 与 `frameCandidates（titleCovered/覆盖数/缺失数/冲突数/layoutStatus/sourceVerification）`。标题策略默认 `preserve-original`：只校验标题完整在框内且 `titleInset >= titleInsetMin`（保留原图位置，不默认强制统一角落），同时输出 `titleCorner/titleInset/titleCoreGap/contentOccupancyRatio/titleCornerUniform/titleInsetUniform/titleBusinessRequirements`；只有业务显式要求 `uniformCorner`/`uniformInset` 且未满足时才判 `titlePolicySatisfied=false` 转 `manual`。自动计划 `sch.add_rectangle` 仍按完整内容包围盒、统一内边距、最小框尺寸、同列左对齐与整数栅格生成，并必须避让 `titleBlockGeometry.reliable===true` 的标题栏固定障碍；标题栏状态 `manual`/`blocked` 时禁止猜测落位并输出 `skipped/manual`。默认流程不删除既有/用户框；仅在显式 `--repair-existing-frames` 且旧框来源、页面、ID、几何/样式与历史计划/回执完全匹配、未被用户修改时，才生成受控 `sch.remove_rectangle`（先备份、前置复核、删除后独立回读）替换为完整新框；任何不匹配一律拒绝删除并保留人工提示。
- `pcb_silk_no_overlap`：读取全部位号（含可见性）、3/4 层板级字符串、可枚举板级丝印几何，以及 3/4 层、所属组件为顶层且 `transformVerified===true` 的封装内建丝印，检查其与焊盘、开窗过孔、其他丝印文本/几何和板框的碰撞与越界。焊盘与组件必须通过组件 `Pads` 显式引用建立关联，禁止用 `PrimitiveId.startsWith(componentId)` 猜测。丝印只与阻焊开窗（焊盘、`SolderMaskExpansion>0` 的开窗过孔）和其他丝印/板边构成真实碰撞：普通盖油铜走线与普通盖油过孔不计碰撞，保留 `*TraceIgnoredCount/coveredViaIgnoredCount` 与 `ignoredSamples` 样本；连接器封装丝印在器件焊盘位于板内、丝印紧邻或部分伸出板边时计为 `connectorOverhangCount` 人工确认项。仅豁免同组件内建丝印之间、以及同组件内建丝印与同组件焊盘的碰撞；位号不得豁免自身封装内建丝印，板级丝印不得豁免焊盘。`ARC/CIRCLE/L` 路径必须完整解析参与覆盖率统计。`totalCollisionCount` 按碰撞对去重并严格满足 `actionableAutoCollisionCount + builtinLayoutResidualCount`：前者只包含现有位号/板级动作可自动消除的位号与板级字符串碰撞（含位号对封装内建丝印），后者包含封装内建丝印与焊盘/开窗过孔/相邻封装轮廓/其他内建丝印的真实布局遗留碰撞；内建丝印越出板框另计 `builtinSilkOutsideBoardCount`，单独呈现且不混入碰撞总数；`padPadOverlapCount/padPadOverlapSamples` 仅作为独立人工布局诊断，不抵消丝印判定也不新增正式规则。证据输出 `collisionGroups`（按类别聚合数量、severity、组件/封装、少量去重样本与典型坐标、actionability/建议）、`residualOffenders`、`ignoredSamples` 和 `silkCoverage`；不得对封装内建布局遗留项建议用移动位号规避。仅当 `pcb.silkCoverage.complete === true` 且 `totalCollisionCount===0` 且 `builtinSilkOutsideBoardCount===0` 时才为 `pass`；封装内建丝印无法完整枚举时保持 `warning`。自动计划可用 `pcb.modify_attribute` 就近避让真实碰撞位号（4 单位步长、最小位移、`PCB_DESIGNATOR_SAFETY`、`maxMoveDistance`，忽略盖油走线/过孔，单次最多 32 个），仅针对可自动消除的碰撞。自主化（2026-12-29 晚定稿）：封装内建布局遗留项与焊盘-焊盘重叠输出结构化自动修复候选 `modelActionCandidates`（每处含冲突器件对/封装/类型/坐标/动作族 `pcb.modify_silk`/`pcb.move_component`/`pcb.swap_footprint`）；`plan.js` 默认自动消费这些候选——按碰撞边去重分组（同一对器件只移动一方，连接器/接插件不动、R/C 小器件优先），以 PCB 坐标单位 mil 计算 `computeComponentEscape` 整组最小逃逸位移（上限 2mm≈78.74mil、须在板内且整组可解），每个器件至多生成 1 个 `pcb.move_component`，默认每轮仅发放优先级最高的 1 个（`--silk-moves-per-run 0..40` 或 `JLC_SILK_MOVES_PER_RUN` 调整；apply 超时按移动数自适应 360s+240s/个、封顶 1800s），其余可行分组写入 `silk-residual-deferred-next-run` 由调用的大模型基于新快照重跑续做，无法整组安全分离的组写入 `silk-residual-dense-layout`（含 `bestEscape`）；`pcb.swap_footprint` 仅白名单占位（CLI 无换封装 API、apply 无执行分支），不得生成实际动作。`manualReviewCount` 语义为经上述自动迭代与大模型判断后确实无法安全自动处理、保留为已知残余的项。注意自动移动的是**器件本体**（连带其封装内建丝印与焊盘），不是移动丝印位号文本，故不违反“不得建议用移动位号规避”。结构化别名计数必须从当前快照实时重算：`silkAutoFixableCount`、`silkBuiltinResidualCount`（细分 `silkBuiltinGeometryResidualCount` / `silkBuiltinPadResidualCount` / `silkBuiltinViaResidualCount`）、`padPadRiskCount`、`modelActionCandidateCount`、`manualReviewCount`，不得只复用旧报告常量。
- `pcb_designator_association`（2027-01-01 新增）：读取全部可见位号（3/4 层、`ValueVisible=true`、未锁定）并按 `ParentPrimitiveId` 归属到器件本体（该器件焊盘包围盒并集；缺焊盘时退回组件原点）。位号文本框距所属器件本体超过 `max(40, ceil(1.1×fontSize))` mil（上限 120；45 号字→50mil）判为远离（`far`）；若距另一器件本体比距所属器件近 10mil 以上判为更贴近其他器件（`ambiguous`，易误比对）。指标输出 `visibleDesignatorCount/ownedCount/unownedCount/farCount/ambiguousCount/issueCount/maxGapMil/thresholdRule` 与 `samples`（位号、所属器件、间距、阈值、最近其他器件及间距、判定、框坐标、器件本体框）；存在远离或易误比对为 `warning`，全部贴近为 `pass`，无可比对位号为 `not_applicable`，缺少器件/焊盘归属为 `unknown`。默认 modify 计划把远离/易误比对位号纳入 `pcb.modify_attribute` 自动归位：以所属器件焊盘本体为基准，在上下左右四周按“贴近优先、居中优先、上/下优先于左/右”搜索满足 `PCB_DESIGNATOR_SAFETY=12` 安全间距且不压焊盘/封装内建丝印/其他位号/板边的位置（构图余量 +0.05 抗舍入），并要求归位后不比其他器件更靠近（距其他器件本体不得比距所属器件近 8mil 以上，保证归属唯一、不新增易误比对），仅平移位号文本，保持旋转/字号/对齐，不移动器件、不改铜箔走线、无需重布线；`--designator-align auto|advise|off`（默认 `auto`；`advise` 只出建议与启用命令；`off` 仅审计不生成归位动作也不产生 no-position 噪声），归位动作与碰撞避让共用每轮最多 32 个上限，仍经 validatePlan、执行端前置复核、新会话回读与保存指纹验证。（2027-01-02 扩展朝向可读性：与 `plan.designatorOrientationState` 同口径检查位号朝向——顶层 Layer3 应 `Rotation=0` 且 `Mirror=false`、底层 Layer4 应 `Rotation=0` 且 `Mirror=true`；`Rotation=180` 记倒置、`Mirror` 不符记镜像异常（90°/270° 竖排不自动改动），指标增加 `orientationIssueCount/invertedCount/mirroredCount/orientationSamples`，`issueCount` 仍只计归属问题，朝向异常同样判 `warning`；默认 auto 计划以 `pcb.modify_attribute` 输出 `rotation:0`/必要的 `mirror` 规范化朝向，原位不满足 12 单位安全间距时按最小位移寻找安全位置，`advise` 仅给建议、`off` 仅审计。）
- `sch_bom_cost_stock`（2027-01-01 新增）：基于 `schematic.bom`（回退 `pcb.bom`）逐行物料与 run.js 采集的 `bom-quote.json`（schema `jlc-eda-live/bom-quote/v1`）做只读价格/库存对比与最优搭配：现用料号按 LCSC 料号（Cxxxxxx）查询 LCSC 商品详情接口拿库存/阶梯价，未收录时回退 JLCPCB SMT 搜索并仅采用有库存的精确命中（EDA 定制料号 `C990000xxxx` 等无库存参考价不采用）；等效替代按同规格同封装检索并过滤——电容要求容值/封装相同、耐压不低于现用、介质相同、精度不放宽（规格未知时按阻容同规格同封装并标注需工程师确认），阻容外仅接受型号/规格匹配且封装匹配；推荐决策为 `keep`（现有库存足够且无 ≥10% 降本等效替代）、`replace-cheaper`（等效替代成本 ≤ 现用 90% 且省 ≥0.01 USD）、`replace-stock`（现用库存不足需求，选库存充足的等效替代）、`replace-unavailable`（现用未取得报价但替代有库存）、`manual`（缺报价/缺料号/无充足替代，需人工）；输出每行现用报价、前 6 个等效候选（料号/型号/品牌/库存/单价/成本/降本差/封装/JLCPCB 库类型/规格）、推荐动作与理由、汇总（已报价/未取得/缺货/库存不足/保持/替换/人工、整单成本仅在全部行有效报价时给出，否则给出已报价行小计与节省）。数据源默认 `--bom-quote online`（并发纯 HTTPS 查询，带超时/重试；失败只记 warnings 不阻断主流程），支持 `--bom-quote-file <json>`（schema `jlc-eda-live/bom-quote-input/v1`，可注入现用料号报价与候选）或 `--bom-quote off` 关闭。状态口径：无可比对 BOM 为 `not_applicable`，未取得任何有效报价/查询关闭为 `unknown`，存在缺货/库存不足/建议替换/未取得行/需人工为 `warning`，全部有报价且库存充足无 ≥10% 替代为 `pass`；该规则与报告只给出选型建议与证据，**不自动改写工程 BOM 或器件属性**，等效替代实施前必须由工程师确认耐压、介质、精度、温升与装配工艺，价格/库存以下单时供应商页面为准。
- 铺铜/铜面判定（2026-12-29 晚新增）：`pcb_remove_island`、`pcb_ground_return`、`pcb_copper_clearance` 统一引用 `copperPourState`——融合实时 `pcb.pours`（覆铜定义）、`pcb.poured`（覆铜成品）、`pcb.fills`（填充）、`pcb.regions`（实心区域）四通道计数与各自 `collectionStatus.{ok,confirmedEmpty}`，输出 `status=present/absent/unknown`、`confidence=high/medium/low` 与中文 `summary`；仅四通道采集成功、全部 `confirmedEmpty=true` 且总数为 0 时才允许写“确认无铺铜”（`pcb_remove_island` 为 `not_applicable`），任一通道失败或未确认空时状态为 `unknown`，禁止把“采不到”表述为“当前没有覆铜”；存在铜面对象时 `pcb_remove_island` 仍只针对无 `Net` 的 `pours` 定义判孤铜。
- 标题栏几何状态机（`scripts/title-block-geometry.js`）自主化（2026-12-29）：`ready` 来源含三类——①大模型依据候选证据自主选定的页面内候选（`modelSelectedConvention`，`source=model-selected-candidate`、`confidence=model-decision`）；②命中已验证校准规则的内嵌模板推导（`confidence=calibrated`，不再要求显式启用开关）；③经源哈希/页面边界/证据/元数据校验的显式 BBox（`--title-block-geometry-file`，可选输入）。`showTitleBlock=false` 且源文件不存在标题栏模板才是 `not_applicable`；`blocked` 用于解析损坏/截断、页面或原理图 UUID 冲突、显式 BBox 哈希失效/边界不符/多条记录；缺模板、重复模板文档/放置实例、多主表、模板名称不符、页面边界与设备属性冲突为 `manual`。内嵌推导默认输出全部行列方向候选证据（`.esch2` 模板文档 `docType=20` 主 `TABLE` 的四种行列方向候选，含页面内外/与页面边界偏差/变换后 BBox），不再因歧义硬停；脚本侧结构硬校验（页源指纹/模板唯一/放置唯一/页面内/容差 0.5mm）仍为门禁，多候选行列方向选择交给调用的大模型；`evidenceDigest` 固化页面身份/指纹/模板/放置/候选/失败原因。保存后页面源哈希因本次受控写入变化时，只有页面身份、边界、模板文档 UUID、主 TABLE 摘要与放置变换全部一致才允许在 `lineage` 中明示血缘并沿用生成时已校验的几何，不得静默沿用旧坐标。

## 状态定义

| 状态 | 含义 |
| --- | --- |
| `pass` | 当前实时证据满足该自动规则 |
| `warning` | 已发现风险或不足，但不阻断流程 |
| `error` | 当前实时证据明确违反该规则 |
| `not_applicable` | 当前工程不存在该规则适用对象，不代表整体通过 |
| `unknown` | 必要时数据未取得，无法判定 |
| `blocked` | 目标能力被服务、权限或工具条件阻塞 |
| `manual` | 需要工程人员结合设计意图判断 |

`manual`、`unknown`、`blocked` 一律不得计为通过。`warning` 和 `error` 必须连同证据、动作类型与建议写入报告。

## 必须保留工程判断的高风险项

- 电源拓扑、输入保护、防反接、限流和隔离策略。
- 数字地、模拟地、功率地与保护地的分割或单点连接。
- 差分对、高速信号、阻抗、参考平面和回流路径。
- 器件布局、去耦位置、重布线与走线路径合理性。
- 覆铜、孤立铜岛、散热焊盘与散热过孔。
- Gerber、钻孔、BOM、坐标、装配图、钢网与板厂预览组成的完整制造包。

自动动作只处理白名单内的审计留痕、明确属性更新（`pcb.modify_attribute`，含位号丝印碰撞避让与远离所属器件的近位归位，均只平移位号文本）、模块分区矩形创建（`sch.add_rectangle`）；物料价格/库存与最优搭配仅输出只读建议（`sch_bom_cost_stock`/`bom-quote.json`），不生成任何 BOM 写入动作；受控修复模式额外允许经来源/几何/样式校验的 `sch.remove_rectangle`，仅用于删除可证明由旧版本 Skill 创建且未被修改的旧模块框；封装内建丝印的最终可读性、原始布局遗留碰撞、分区框标题位置/美学及制造预览仍须人工复核，不能以自动修改替代上述工程决策。
