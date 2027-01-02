# 实时操作约束

所有实时读取和修改都通过 `scripts/run.js` 调用本机嘉立创 EDA CLI。修改计划只能由当前实时快照生成，或由外部提供并通过同一基线校验；禁止预填属性键、图元 ID、文档 UUID 或坐标。

## 允许的动作（22 类白名单；受控修复另允许 `sch.remove_rectangle`）

| 动作类型 | 作用 | 核心约束 |
| --- | --- | --- |
| `sch.add_text` | 在原理图页面新增文本 | 页面、几何和文本边界必须匹配基线且位于页面内；禁止重复文本 |
| `sch.update_component_attribute` | 更新器件属性值、显隐或位置 | 器件、属性键和原值必须存在于实时页面；禁止盲猜属性键 |
| `sch.add_rectangle` | 在原理图页面新建模块分区矩形 | 参数严格限定为 `projectId/schematicName/pageName/x/y/width/height/rotation` 8 个字段；坐标从左上角起（`minX=x`、`minY=y`、`maxX=x+width`、`maxY=y+height`）；仅轴对齐 `rotation===0`；位于页面内；按模块归属完整包围本模块标题+器件+引脚+可见属性+连通导线内容，且互不重叠、不侵入其他模块内容、既有矩形、有效闭合多边形或框外说明文本。**标题栏角部空重叠自动调框（2026-12-29）**：统一 padding 框与标题栏仅在角部重叠、且重叠条带内无任何真实图元时，`plan.js` 自动把侵入边收缩到障碍边界+1 单位间隙（`placement.frameAdjustment.strategy=asymmetric-edge-snap` 记录每条边 from/to），前提是模块全部真实内容仍在框内且调整后零冲突；收缩任一框边会切掉真实内容时放弃调整，再尝试 8 方向平移，均失败才保留 `module-frame-conflict` 残余。技能自身版本戳文本（`/JLC[\s_-]*EDA[\s_-]*LIVE/i`，如旧版 `JLC-EDA-LIVE V1.2 ...`）属于元数据：不参与模块内容包围盒归属、不作为框边冲突障碍、`validatePlan` 同样豁免；网络标签包围盒优先使用快照 `attributes` 实时 `BBox`（按 `ParentPrimitiveId=导线ID` + `Value=网名` 匹配），估算盒仅作回退，避免估算字宽/±9 高度把包围盒撑进标题栏 |
| `pcb.create_string` | 新建板级丝印文本 | 文本实际边界必须位于实时板框内；禁止重复文本 |
| `pcb.modify_string` | 修改既有丝印 | 目标图元必须匹配基线；修改后的完整文本框不得越界 |
| `pcb.modify_component` | 修改 PCB 器件 | 目标器件必须匹配基线；新位置位于板框内 |
| `pcb.modify_line` | 修改 PCB 走线 | 目标走线和当前状态必须匹配基线；修改端点位于板框内 |
| `pcb.create_via` | 新建过孔 | 外径必须大于孔径，过孔外缘位于板框内 |
| `pcb.create_line` | 新建走线 | 起终点不得重合且位于板框内，参数符合线层与正数校验 |
| `pcb.modify_attribute` | 修改 PCB 属性（含位号丝印碰撞避让与近位归位） | 支持完整 16 个可修改字段（`layer/x/y/key/value/keyVisible/valueVisible/fontFamily/fontSize/lineWidth/alignMode/rotation/reverse/expansion/mirror/primitiveLock`），禁止提交 `PrimitiveId/ParentPrimitiveId`；目标必须匹配基线，位号须可见、未锁定、3/4 层、文本框在板框内并避让焊盘、开窗过孔与其他丝印（普通盖油走线/过孔不作为障碍）；自动避让在所属器件附近按最小位移搜索并受 `maxMoveDistance` 限制；单次自动计划最多移动 32 个位号。2027-01-01 新增“位号归属归位”（`target.autoDesignatorAlign=true`，`placement.alignStrategy=association|association+collision`）：审计阈值 `max(40, ceil(1.1×fontSize))` mil（上限 120，位号文本框到所属器件焊盘本体的间距），在所属器件四周按“贴近优先、居中优先、上/下优先于左/右”搜索满足 12 单位安全间距（构图余量 +0.05 抗舍入）且不压焊盘/封装内建丝印/其他位号/板边的位置，并要求归位后距其他器件本体不得比距所属器件近 8mil 以上（归属唯一），仅平移 x/y，保持旋转/字号/对齐，不动器件/走线；`--designator-align auto|advise|off`（默认 auto，`JLC_DESIGNATOR_ALIGN`）；`advise` 不发动作只给建议，`off` 仅审计 |
| `pcb.move_component`（自主化 2026-12-29，当晚重构） | 按器件分组的最小逃逸移动，使内建丝印/焊盘脱离相交 | **PCB 坐标单位为 mil**（板框 2200×1300mil、线宽阈值 10/8mil；`maxOffsetMm=2.0` 换算 `maxOffsetUnits≈78.74mil`，禁止再把 mm 数值直接与 mil 坐标比较）。受控（`controlled:true`）；参数绑定 `baselineX/baselineY/coordinateUnit:'mil'/maxOffsetUnits/maxOffsetMm/maxRotationDelta:0`；`validatePlan` 校验目标器件存在、基线等于实时坐标、位移 ≤ 上限、目标点在板框内。规划器把 `modelActionCandidates` 按**碰撞边去重分组**（同一对器件只指定一个移动方：连接器/接插件不动、小器件优先；同器件全部碰撞对合并为单一 `computeComponentEscape` 位移，仅当该位移在 2mm 上限与板边界内**整组解开**时才可出动作）；受 CLI 桥单次 invoke≈360s 预算约束，**默认每轮只发放优先级最高的 1 个移动**（`--silk-moves-per-run 0..40` 或 `JLC_SILK_MOVES_PER_RUN` 调整；apply 超时按 360s+240s/移动自适应、封顶 1800s），其余可行组写入 `silk-residual-deferred-next-run`，由调用方基于新快照重跑续做；无法整组安全分离的组输出 `silk-residual-dense-layout` 结构化残余（含 `bestEscape` 最佳向量与候选证据），由调用的大模型决策 `swap_footprint`/人工/显式授权更大偏移。apply 事务链路优先“局部重布”（只删受影响网络走线/过孔→move→恢复 GND 过孔→`autoRouting({RoutingNets})`，不干净重试最多 3 次）→不干净自动回退整板 clearRouting→move→autoRouting→官方 DRC→失败回滚；该动作失败隔离（记 `isolatedFailure`，不阻断后续器件），偏移校验基准为实时 `beforeState.X/Y` |
| `pcb.modify_silk`（自主化 2026-12-29） | 裁剪/移动封装内建丝印图元 | 受控；绑定 `silkPrimitiveId/componentId`、`clipBox/baselineBox`；**实测限制**：内建丝印为封装库子记录（`componentId:<id>` 格式），`pcb_PrimitiveAttribute.modify` 对 builtin silk 不生效；apply 执行时若 modify 返回 undefined 或回读不匹配，自动降级为 `pcb.move_component`（偏移器件使丝印脱离障碍），不再保留残余 |
| `pcb.swap_footprint`（自主化 2026-12-29） | 更换器件封装（如 C0805→C0603、DIP-8→SOIC-8） | **未实现**：嘉立创 EDA CLI 无换封装 API，apply-plan.js 无执行分支；白名单登记仅为占位，调用方不得据此生成实际动作；如需换封装须人工在 EDA 客户端操作 |
| `sch.move_component`（2026-12-30 修正） | 原理图器件原点移动/100mil 网格吸附 | **默认不生成**，仅 `--sch-grid-align`/`JLC_SCH_GRID_ALIGN=1` 启用。执行端 `__safeSchMoveComponent` 必须连线保持：随引脚重合的导线顶点联动（`sch_PrimitiveWire.modify({line})`）、锚定属性跟随，再 `sch_PrimitiveComponent.modify`；失败按描述符回滚。禁止再单独 modify 器件（实测撕断导线：网表 26→25、ERC 2→7、PCB Netlist Error） |
| `sch.modify_string`（2026-12-30） | 迁移/刷新既有原理图文本（技能戳自愈） | 受控；目标必须是基线中存在且内容匹配 `/JLC[\s_-]*EDA[\s_-]*LIVE/i` 的技能自身戳文本，**禁止修改用户文本**；执行固定走 `sch_SourcePrimitiveText.remove`+`sch_SourcePrimitiveText.add` 源数据通道（Primitive `modify` 实测无头保存不落盘，仅作异常回退），戳 ID 会变更，回读按 `returnValue.newPrimitiveId`+坐标/内容兜底；目标框须在页面内且不与框边/标题栏/其他文本冲突（plan+validatePlan 双校验） |
| `sch.apply_layout`（2026-12-30） | 大模型原理图布局计划批量连线保持移动 | 受控；`moves=[{primitiveId,x,y,rotation?}]`（原理图坐标 1 单位=10mil），ID/页面边界由 validatePlan 校验；执行端逐器件走 `__safeSchMoveComponent`，任一失败按已执行描述符逆序整批回滚 |
| `pcb.auto_relayout`（2026-12-30） | 原生 PCB 全局自动布局兜底 | 受控；`engine:'native'`，执行 `clearRouting('all')`→`eda.pcb_Document.autoLayout()`→`autoRouting()`→`pcb_Drc.checkDetailed()`，DRC 非 0 回滚全部器件坐标并重布线。**已知局限**：autoLayout 无参数、会移动/旋转 J1/J2/SW1 等机械锚点，实测丝印碰撞 35→68（DRC=0），不保证美观；默认 `--pcb-relayout auto` 不触发，仅显式 `native` 或大模型计划触发 |
| `pcb.apply_layout_plan`（2026-12-30） | 大模型 PCB 布局计划批量落位 | 受控；`moves=[{primitiveId|designator,x,y,rotation?}]`（mil，1..60 个）+`fixedDesignators`；validatePlan 校验 ID 可解析、点在板框内、不重复；执行 `beginCommandGroup` 包裹事务：优先局部重布（移动器件焊盘所属网络≤60%走线且无锁定时，仅删这些网络的走线/过孔→移动→恢复 GND 过孔→`autoRouting({RoutingNets})`，不干净重试最多 3 次），不干净或局部后 DRC 不干净时自动回退整板 clearRouting→autoRouting 再验；DRC 门禁 `checkDetailed({includeGroups:true})` 失败时调用 `__pcbGateRollback`：**不信任命令组对 autoRouting 的回滚**（实测器件回位但走线残留），无条件恢复全部基线坐标+`clearRouting('all')`+`autoRouting()`+复跑 DRC；复检 0 → `rolledBack+isolatedFailure` 隔离返回（run.js 回读判通过、整轮 ok=true，`gateDrc.violations`/`postRestoreDrc` 留证），复检非 0 才硬失败并提示备份恢复 |
| `pcb.add_copper_pour`（2026-12-30） | 沿板框创建单层单网络铺铜定义并重建铜皮 | 受控；**默认 `--pcb-copper-pour advise` 仅输出 `copperPourAdvice`+skipped 建议，显式 `on` 且五条件全满足（absent/high、板框有效、网络存在、基线 DRC=0、层合法）才生成**；参数 `net`/`layer(1|2)`/`polygonSource?`（Layer=11 板框源数组回环）/`insetMil`（矩形兜底，默认 20）/`pourName`/`fillMethod(solid|45grid|90grid)`/`preserveSilos`/`priority`/`lineWidth`/`rebuild`/`drcGate`/`maxDrcViolations`/`allowNoNet`；执行 `pcb_MathPolygon.createPolygon`→`pcb_PrimitivePour.create(net,layer,polygon,fillMethod,preserveSilos,name,priority,lineWidth,false)`→同会话状态回读→`pour.rebuildCopperRegion()`（`@beta`，失败保留定义+软警告，不回滚）→`checkDetailed({includeGroups:true})` DRC=0 门禁；门禁失败 `pcb_PrimitivePour.delete([id])`+DRC 复检，干净恢复走 `rolledBack+isolatedFailure` 隔离返回；run.js 新会话按 PrimitiveId 核对 Net/Layer/PourName 与 `pcb.poured`；超时 +300s/个 |
| `pcb.beautify_routing`（2027-01-01） | 同网同层无分支子链最短 45°/90° 精简与共享端点锐角有界修复 | 受控；默认 `--pcb-routing-optimize advise` 仅建议，显式 `auto` 才生成（每轮默认 12、上限 40）；参数 `net`/`layer`/`lineWidth`/`removeLineIds`/`createLines`/`anchors`/`controlled`，锐角修复另带 `junctionRepair:true`。普通精简硬约束：长度不增、弯折不增、不新增微短段(<2mil)、全部 45°/90°、锚点一一重合、不在共享节点新造锐角/斜角、障碍净距预检（默认 6.5mil）与板边余量；锐角修复允许 ≤40mil/处且 ≤1.5× 原切片的长度增量、弯折夹角至多 +1、新射线与其余分支夹角仅 90°/135°/180°、其它锚点不新增锐角/斜角，由 `assessJunctionRepair` 以基线快照复检。执行端事务：删旧段→建新段→重建既有铺铜成品 `rebuildCopperRegion`→**提交命令组**→官方 DRC 增量门禁（`__drcNewViolations` 相对动作前实时 DRC 禁止新增违规）→失败删除新建段并按基线重建旧段→重建铺铜→独立回滚命令组内提交→DRC 复检；复检干净按 `rolledBack+isolatedFailure` 隔离返回，否则硬失败。回读按旧 ID 消失 + 新折线几何采样覆盖（兼容自动分割）+ 相对基线无新增 DRC；与清线重布动作同计划时顺延下一轮；超时 +120s/个 |
| `pcb.modify_board_outline`（2027-01-01） | 保留布局收缩板框、改为安全圆角并按新轮廓重建既有铺铜 | 受控；默认 `--pcb-board-fit advise` 仅输出 `boardFitAdvice`，显式 `auto` 才生成；按内容包围盒/分侧留白（铜箔安全边距默认 50mil、丝印 5mil）只收缩不扩张，圆角按净距约束逐 mil 收敛；单事务删旧铺铜→删旧板框→建 R 圆角板框→按新轮廓重建既有铺铜→DRC=0 硬门禁，失败恢复旧板框/旧铺铜并复检；回读新会话核对 Layer11 轮廓源/`boardBounds`/铺铜参数/DRC；超时 +600s/个。详见下文“板框缩小/圆角与既有铺铜重建” |
| `pcb.add_thermal_vias`（2027-01-01） | 在大 GND 散热焊盘内添加过孔阵列 | 受控；默认 `--pcb-thermal-via advise` 仅输出 `thermalViaAdvice`，显式 `auto` 且基线 DRC=0 才生成（单焊盘上限 `--thermal-vias-per-pad` 默认 4）；按 `pcb_heat_via` 候选识别 U/Q/IC 的 GND 大焊盘，沿用工程过孔孔径/外径，在焊盘内按边距≥8mil、孔间铜间隙≥8mil 排布并退化适配；逐个 `pcb_PrimitiveVia.create` + DRC 增量门禁，失败删除新建过孔并复检隔离返回；回读按相对基线新增过孔集合核对坐标/网络/孔径/外径/DRC；超时 +180s/个。详见下文“散热焊盘 GND 过孔阵列” |

计划动作还必须包含来源规则 ID、原因和预期变化。`scripts/plan.js` 的字段白名单、数值类型、层与尺寸校验不得绕过。

布局计划文件（大模型“布局思考”回灌）：PCB 用 `--pcb-layout-plan <jlc-eda-live/pcb-layout-plan/v1.json>`（`{schema, fixedDesignators:[], placements:[{designator|primitiveId,x,y,rotation?}]}`，mil）；原理图用 `--sch-layout-plan <jlc-eda-live/sch-layout-plan/v1.json>`（坐标单位=10mil）。PCB 清单输入由 modify 阶段产物 `layout-manifest.json`（`jlc-eda-live/layout-manifest/v1`）提供：板框、器件/焊盘/网络、`suggestedFixed` 机械锚点与丝印碰撞分组。

受控修复选项 `--repair-existing-frames` 额外允许 `sch.remove_rectangle`（不在普通 22 类动作白名单内，仅当 `plan.meta.repairExistingFrames===true` 且动作为 `controlled:true`）：只能删除从本目录/显式历史计划与回执中证明由本 Skill 旧版本创建、页面/图元 ID/几何/样式与当前基线一致且未被修改的旧模块框；必须先完成备份，再执行前置复核、删除动作独立回读与强制新会话回读；任何不匹配一律拒绝删除。默认流程不删除任何既有/用户矩形。

`pcb_silk_no_overlap` 依赖快照中的 `pcb.designators`、`pcb.strings`、板级 3/4 层丝印几何、`pcb.builtinSilk`（仅 3/4 层、组件为顶层、`transformVerified===true`）和 `pcb.silkCoverage` 完整性标记：快照未证明封装内建丝印完整枚举时，规则不得判 `pass`，只能以现有碰撞证据给出 `warning`。焊盘与组件必须通过组件 `Pads` 显式引用建立关联，禁止用 `PrimitiveId.startsWith(componentId)` 猜测；仅豁免同组件内建丝印之间及同组件内建丝印与同组件焊盘，位号不得豁免自身封装内建丝印。丝印判定口径：位号/板级丝印/封装内建丝印与焊盘、其他丝印、板边真实碰撞按碰撞对去重计入 `totalCollisionCount = actionableAutoCollisionCount + builtinLayoutResidualCount`；普通盖油走线与盖油过孔不计碰撞（保留 ignored 计数与 `ignoredSamples`）；内建丝印越出板框单独计 `builtinSilkOutsideBoardCount` 且不混入碰撞总数；连接器封装在焊盘位于板内且丝印紧邻/部分伸出板边时为 `connectorOverhangCount` 确认项。自主化（2026-12-29 晚重构）：内建丝印残余（`builtinLayoutResidualCount`）与焊盘重叠（`padPadOverlapCount`）输出结构化候选 `modelActionCandidates`（每处含冲突器件对/封装/类型/坐标/动作族），`plan.js` 默认自动消费这些候选：按碰撞边去重、以器件为组计算单一最小逃逸位移（mil 单位、≤2mm、板内、整组可解），生成每器件至多 1 个 `pcb.move_component`；apply 以 clearRouting→move→autoRouting→官方 DRC 为事务，失败回滚且单器件失败隔离。无法整组安全分离的密集组输出 `silk-residual-dense-layout` 残余与 `bestEscape` 证据，由调用的大模型决定是否显式授权更大偏移、改用 `pcb.swap_footprint`（未实现，需人工客户端）或接受制造裁剪残余；禁止改阈值/改分类伪造零碰撞。安全网（隔离副本碰撞检测、回读、前后 fingerprint、回滚）仍为硬证据门禁。`collisionGroups` 加分分类数量/severity/组件封装/样本；`silkCoverage.complete` 依赖 `__parsePolyPath` 完整解析 `L/ARC/CIRCLE` 等路径操作；仅 `totalCollisionCount===0 && builtinSilkOutsideBoardCount===0 && complete` 才 `pass`。

**铺铜判定（2026-12-29）**：`pcb_remove_island`/`pcb_ground_return`/`pcb_copper_clearance` 统一使用 `copperPourState`（audit.js 内联解析），融合 `pcb.pours`（覆铜定义）、`pcb.poured`（覆铜成品）、`pcb.fills`（填充）、`pcb.regions`（实心区域）四个实时采集数组与各自 `collectionStatus.{ok,confirmedEmpty}`，输出 `status=present/absent/unknown`、`confidence=high/medium/low`、四通道计数与 `summary`。仅当四通道全部成功且 `confirmedEmpty=true`、总数为 0 时才允许报告“确认无铺铜”（`absent/high`，本工程 2026-12-29 实测即此状态）；任一采集通道失败或未确认空时为 `unknown`，报告/建议禁止断言“没有覆铜”；存在铜面对象为 `present`，孤铜检查仍只针对无 `Net` 的 `pours` 定义。`.epcb2` 工程文件为 `||` 分隔的多段 JSON 流（非单一 JSON），文件级复核可直接做字符串扫描（`"type":"POUR"` 等记录类型），但实时结论以 CLI 四通道为准。

**铺铜写入通道（2026-12-30 本机 4.1.93 沙箱端到端实测，动作 `pcb.add_copper_pour`）**：

- 多边形：`eda.pcb_MathPolygon.createPolygon(source)` 接受板框 polyline 的 `getState_Polygon().getSource()` 源数组直接回环（实测 Layer=11 板框源为 `[0,0,"L",0,1300,2200,1300,2200,0,0,0]`，板框 2200×1300mil）；矩形模式为 `["R",中心X,中心Y,宽,高,旋转,圆角]`（x/y 是中心而非左下角）；圆形 `["CIRCLE",x,y,r]`。
- 创建：`await eda.pcb_PrimitivePour.create(net, layer, polygon, fillMethod, preserveSilos, pourName, pourPriority, lineWidth, primitiveLock, primitiveId?)`；`fillMethod` 枚举 `"solid" | "45grid" | "90grid"`（`EPCB_PrimitivePourFillMethod`）；返回 pour 实例，`getState_PrimitiveId()` 取 ID（实测约 171ms）。
- 重建：`await pour.rebuildCopperRegion()`（`@beta`，返回 `IPCB_PrimitivePoured | undefined`；官方文档提示纯 API 创建的覆铜上个别版本可能抛内部错误——本机 4.1.93 实测成功，pours/poured 均为 1）；`pour.getCopperRegion()` 可只查询不重建。
- 删除：`await eda.pcb_PrimitivePour.delete([primitiveId])`（静态方法，数组入参）。
- 持久化：创建+重建后必须 `eda.pcb_Document.save()` 严格返回 `true`；沙箱实测 PCB1_1.epcb2 690993→723006 字节，强制新会话 pours/poured 各 1 且 Net/Layer/Name/Polygon 一致。
- 门禁：铺铜后必须 `eda.pcb_Drc.checkDetailed({ includeGroups: true })`；门禁失败删除铺铜并复检，禁止带 DRC 违规保存成功路径（删除恢复后由 `__saveTouched` 保存干净态）。
- 边界：自动通道只生成“沿板框单网络实心铺铜”（默认顶层+底层 GND）；铺铜网络/地分割/孤岛保留/散热过孔等工程策略不由低层 API 替代决策，因此默认 `advise` 仅建议，必须显式 `--pcb-copper-pour on` 才写入。

**板框缩小/圆角与既有铺铜重建（2027-01-01 本机 4.1.93 沙箱探针实测，动作 `pcb.modify_board_outline`）**：

- 板框读取：`eda.pcb_PrimitivePolyline.getAll()` 取 Layer=11 图元，`getState_Polygon()`/`getState_Polygon().getSource()` 得源数组（本工程旧轮廓 `[0,0,"L",0,1300,2200,1300,2200,0,0,0]`，lineWidth 10）。没有 `modify` 需求：删除旧图元后新建。
- 圆角矩形源：`eda.pcb_MathPolygon.createPolygon(['R', leftX, topY, width, height, 0, radius])` 对 `pcb_PrimitivePolyline.create(net, layer, polygon, lineWidth, primitiveLock)` 有效；**实测坐标语义（polyline 与铺铜回环）**：`leftX`=左边界、`topY`=上边界(maxY)、`height` 向下；探针 `['R',28,1288,2144,1276,0,100]` 生成 BBox=23..2177 × 7..1293（含线宽 ±5，中心线 bounds 28..2172 × 12..1288），快照 Polygon 源原样保存 R 数组。`ARC` 语法也被接受但非必需。旧笔记里“R 的 x/y 是中心”与本次 polyline/铺铜回环实测不符，写入一律以 R 左/上语义生成并由 `common.polygonPoints`/执行端 `__polygonPoints` 同步按左/上语义解析包围盒。
- 事务顺序（`pcb.modify_board_outline`）：记录实时铺铜参数 → 删除旧铺铜 (`eda.pcb_PrimitivePour.delete(ids)`) → 删除旧板框 (`eda.pcb_PrimitivePolyline.delete([id])`) → 建新板框 → 对每个旧铺铜用 `pcb_MathPolygon.createPolygon(newPolygonSource)` + `pcb_PrimitivePour.create(net,layer,polygon,fillMethod,preserveSilos,pourName,priority,lineWidth,false)` 按新轮廓重建并 `rebuildCopperRegion()` → `eda.pcb_Drc.checkDetailed({includeGroups:true})` **DRC=0 硬门禁**。失败回滚：删新建铺铜/新板框 → 用基线源重建旧板框 → 用旧参数/旧轮廓重建旧铺铜并重建铜皮 → 复检 DRC=0 后按 `rolledBack+isolatedFailure` 隔离返回，否则硬失败提示用备份恢复。
- 实测依据（沙箱只换板框不重建铺铜）：DRC=7 —— 6 个 `Copper Region(Filled) vs Board Outline`（旧矩形铺铜伸出新圆角/收缩边界）+ 1 个 `TH Pad vs Board Outline`（新圆角切到边角焊盘）；因此“改板框必须同步按新轮廓重建铺铜”，且圆角半径需按内容基线净距收敛（`maxSafeCornerRadius` 保证各项内容到新轮廓净距不低于 `min(安全边距, 基线到板边距离)`；555 工程 100mil 请求被左下角 J1 焊盘约束收敛为 52mil）。
- 边界：仅回收外缘留白；矩形板框不能回收内部大面积空白（报告建议走布局优化/重布局）；不移动器件、不改走线；存在非板框形状自定义铺铜或基线 DRC≠0 时阻断。默认 `--pcb-board-fit advise` 只出 `boardFitAdvice`，显式 `--pcb-board-fit auto` 才执行；动作超时按 600s/个追加。

**散热焊盘 GND 过孔阵列（2027-01-01，动作 `pcb.add_thermal_vias`）**：

- 规划：与 `pcb_heat_via` 规则同口径识别 U/Q/IC 的 GND 矩形大焊盘（≥50mil，ESOP/QFN/DFN/散热焊盘提示或面积≥6000mil²）且 180mil 内无 GND 过孔的候选；沿用工程最常见 `(HoleDiameter, Diameter)`（缺省 12/24mil），在焊盘框内按距焊盘边≥8mil、孔间铜间隙≥8mil、单焊盘最多 `--thermal-vias-per-pad`（默认 4）计算 2×2（面积不足退化 2×1/1×2/1×1）阵列；坐标保留 3 位小数，过孔外缘完全位于焊盘内。
- 执行：`await eda.pcb_PrimitiveVia.create(net, x, y, holeDiameter, diameter, viaType, null, null, false)` 逐个创建（返回对象 `getState_PrimitiveId()`），随后 `eda.pcb_Drc.checkDetailed({includeGroups:true})` 做**增量门禁**（`__drcNewViolations(baselineDrc, drc)` 必须为空且总数≤maxDrcViolations，基线 0 时等价 DRC=0）；失败 `eda.pcb_PrimitiveVia.delete(createdIds)` 并复检，回到基线按 `rolledBack+isolatedFailure` 隔离返回，否则硬失败提示备份恢复。
- 回读：`readbackPcbThermalVias` 新会话按“相对基线新增过孔集合”匹配每个计划坐标（±0.5mil）/Net/Diameter/HoleDiameter 及 DRC；回滚路径核对 createdIds 已消失、计划坐标无新增过孔且 DRC 回到基线。默认 `--pcb-thermal-via advise` 只出 `thermalViaAdvice`，显式 auto 才写入；动作超时按 180s/个追加。边界：只解决“大 GND 散热焊盘缺少就近接地过孔”，孔径数量/塞孔或开窗回流焊工艺/温升实测仍保留工程判断。

**位号丝印归属与近位归位（2027-01-01）**：`pcb_designator_association` 与 `plan.js` 共用 `componentBodyFrame`/`buildComponentBodyMap`/`designatorAssociationState`（位号按 `ParentPrimitiveId` 归属组件，器件本体=该组件全部焊盘包围盒并集，缺焊盘退回组件原点；阈值 `max(40, ceil(1.1×fontSize))` mil、上限 120；距另一器件本体近 10mil 以上标记 `ambiguous` 易误比对）。默认 `--designator-align auto` 生成 `pcb.modify_attribute` 归位动作（`placement.association` 记录 `ownerDesignator/ownerGapBeforeMil/ownerGapAfterMil/thresholdMil/nearestOther*/placementSide/placementShiftMil`，`plan.designatorAlign` 汇总候选状态）；`validatePlan` 与执行端 `__preflightAction` 复用同一 12 单位障碍/板框/坐标校验，执行只需 `pcb_PrimitiveAttribute.modify(primitiveId,{x,y})`，回读 `readbackPcbModifyAttribute` 核对新坐标与身份字段；不改变器件、焊盘、网络、走线、铜皮，DRC/网表不变。`advise` 只写 skipped 建议与启用命令，`off` 不生成归位动作且不产生 no-position 噪声。（2027-01-02 朝向可读性：`plan.designatorOrientationState` 判定顶层 Layer3 应 0° 不镜像、底层 Layer4 应 0° 镜像，180° 倒置或镜像不符时同一动作附带 `params.rotation=0`（及必要的 `mirror`），`placement.orientation` 记录前后朝向与是否含平移，`target.autoDesignatorOrientation=true`；执行端 `__validateAttributeParams`/`pcb_PrimitiveAttribute.modify`/`readbackPcbModifyAttribute` 已原生支持 `rotation/mirror` 字段，验证时按规范化后的文本框重新做板框与 12 单位障碍校验。）

**BOM 物料价格/库存对比与最优搭配（2027-01-01，只读）**：`scripts/bom-quote.js` 是唯一询价/选型模块（`collectBomQuote`），run.js 在 before-snapshot 之后、before-audit 之前执行 `bom-quote` 阶段并落盘 `bom-quote.json`（schema `jlc-eda-live/bom-quote/v1`），审计 `auditSnapshot(snapshot,{bomQuote})` 产出 `sch_bom_cost_stock`，报告单独渲染章节。在线数据源：LCSC 商品详情 `https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=Cxxxxxx`（`result.stockNumber`、`productPriceList[{ladder,productPrice}]`、`minBuyNumber`、`productModel/brandNameEn/encapStandard/productNameEn`）与 JLCPCB SMT 搜索 `POST https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList`（`{keyword,currentPage,pageSize}` → `data.componentPageInfo.list[]`，字段 `componentCode/componentModelEn/componentBrandEn/componentSpecificationEn/stockCount/componentPrices[{startNumber,productPrice}]/componentLibraryType/erpComponentName/describe`）。并发上限默认 3（`--bom-quote-concurrency`）、单请求超时 8000ms（`--bom-quote-timeout`）、重试 1 次；失败/缺料号/未收录只记 `warnings` 与逐行 `error`，不使主流程失败。离线 `--bom-quote-file <json>`（schema `jlc-eda-live/bom-quote-input/v1`，`rows:[{supplierPart,stock,priceLadders|prices,minBuyNumber,description,footprint,alternatives:[...]}]`）；`--bom-quote off` 关闭并输出 `status=disabled`。等效替代与推荐规则见 `references/design-rules.md` 的 `sch_bom_cost_stock` 条目；**任何情况下本 Skill 不写入/修改 BOM 或器件属性**，仅给出建议与证据。

`sch_modular_zone` 复用规划模块归属，不仅判断标题是否在框内，还校验模块全部内容是否被完整包围、有无其他模块对象侵入/框重叠/越界/标题栏障碍；标题在框内但缺少任意内容时转 `manual`，证据必须列出缺失对象、侵入对象、阻塞对象与既有框覆盖率/候选框。标题策略默认 `preserve-original`：校验标题在框内且实际内边距≥`titleInsetMin`，记录 `titleCorner/titleInset/titleCoreGap/contentOccupancyRatio/titleCornerUniform/titleInsetUniform/titlePolicySatisfied`；不默认强制统一角落，只有显式业务要求 `uniformCorner/uniformInset` 且未满足时才判策略失败。标题栏几何 `titleBlockGeometry={box,source,reliable,derivation,status,confidence,pageIdentity,pageBounds,template,placement,candidateTitleBlockBoxes,explicit,lineage,failureReasons,evidenceDigest}` 自主化（2026-12-29）：默认输出全部行列方向候选证据（`candidateTitleBlockBoxes` 含页面内外/与页面边界偏差/变换后 BBox/四角），不再因歧义硬停 `manual`；由调用的大模型依据证据自主选定一个页面内候选，经 `modelSelectedConvention` 传入后输出 `ready`（`source=model-selected-candidate`、`confidence=model-decision`），脚本侧结构硬校验（页源指纹/模板唯一/放置唯一/页面内/容差 0.5mm）仍为门禁；`--title-block-geometry-file`（显式 BBox）与 `--title-block-calibration-file`（校准规则）降级为可选输入，不再是 ready 前置；`showTitleBlock=false` 且源文件无标题栏模板为 `not_applicable`；显式 BBox 哈希失效/过期、页面身份冲突、解析损坏、模型选定不存在的约定或越界候选为 `blocked`/`manual`；缺模板/重复模板/多主表/名称不符为 `manual`（`box:null/reliable:false`），不得由 `Width/Height` 页面外框或硬编码 A4 猜测；plan 在 `manual`/`blocked` 时禁止生成新框，在 `ready` 时将其作为固定硬障碍避让并在 apply 前置复核重复校验。内嵌 `.esch2` 解析器按 `{header}||{body}|` 顺序读取并校验重复记录 ID、非有限数值、截断与文档切分，未校准只枚举四种行列方向候选（`candidateTitleBlockBoxes`）；保存后 `carryValidatedGeometryAcrossSave` 仅在页面身份/边界/模板 UUID/主 TABLE 摘要/放置变换完全一致时记录 `lineage` 并沿用生成时显式 BBox。自动计划使用 `sch.add_rectangle` 按完整内容包围盒、统一内边距、最小框尺寸、整数栅格、同列左对齐生成互不重叠的框；默认不删除既有框，坏旧框只报告并提示恢复备份/人工删除；受控模式按历史来源校验后删除并重建。

预检模式 `--mode preflight` 为只读：复用强制新会话快照/审计/前后指纹，校验选定备份（`--backup <dir>`，默认工程父目录 `.jlc-eda-live-backups` 最新备份）与当前工程及历史 `before-fingerprint.json`（`--history-dir <dir>` 可重复/逗号分隔，默认自动发现同级/上级 `jlc-eda-live-*` 目录）逐文件 SHA-256 一致；扫描当前既有矩形来源（`old-frame-provenance.js`），仅当未知/不匹配/非法框为 0 时允许受控删除；输出计划预览（不落地）、标题栏状态与 6 项门禁（工程身份与指纹稳定、备份校验、标题栏 ready/not_applicable、旧框来源闭环、计划有效、无原理图动作阻塞）写入 `preflight.json` 与报告 `## 预检结论与门禁`。`scripts/project-integrity.js` 提供 `verify-backup` / `verify-rollback` / `fingerprint` 离线校验，回滚要求设计文件与非设计文件逐文件 SHA-256 一致；`--keep-history` 额外归档前后快照/审计/指纹、`preflight.json` 与 `apply-result.json`。`sch_modular_zone` 在 `titleBlockGeometry.status=blocked` 时按阻塞保留 `manual` 结论，不得视为已避让标题栏。

## 实时 API 规则

- Source API 返回值必须检查为对象且严格 `ok === true`；`ok=false` 或缺失 `value` 必须失败。
- 原理图文本通过 `sch_SourcePrimitiveText.add` 创建，再用 `getState_*` 和实时图元集合读回。
- 原理图器件属性通过 `sch_SourcePrimitiveComponent.update` 与 `updateAttribute` 修改，并用 `sch_SourcePrimitiveComponent.get` 返回的 `{ok,value}` 核对属性值。
- 原理图矩形通过 `sch_SourcePrimitiveRectangle.add` 创建，仅提交 `projectId/schematicName/pageName/x/y/width/height/rotation` 8 个字段且 `rotation===0`；必须核对返回值严格 `{ok:true,value:{primitiveId}}`，创建前后 `sch_PrimitiveRectangle.getAll()` 的 ID 集合必须恰好新增一个，再对新增 ID 独立调用 `sch_PrimitiveRectangle.get(id)` 核对 `TopLeftX/TopLeftY/Width/Height/Rotation`。
- PCB 属性通过 `pcb_PrimitiveAttribute.modify(primitiveId, props)` 修改，只允许提交 16 个可修改字段，禁止提交 `PrimitiveId/ParentPrimitiveId`；返回对象可能带 `async:true` 和小写字段，不能假定 `{ok,value}`。修改后必须独立调用 `pcb_PrimitiveAttribute.get(primitiveId)` 核对全部声明字段，并确认 `PrimitiveId` 与 `ParentPrimitiveId` 未变化。
- PCB 创建或修改接口返回 `undefined`、`null` 或空对象时按失败处理；不能把“无异常抛出”当作成功。
- PCB 图元必须使用 `get(id)` 重新读取，并以 `getState_*` 状态核对所有已声明字段。
- 原理图多边形必须读取并解析为 `parseStatus/closed/BBox/segments`；闭合多边形才参与标题覆盖与碰撞判定。
- 封装内建丝印路径必须支持 `L/ARC/CIRCLE`：`ARC` 按扫掠角与弦长反算圆心并离散为真实线段（含极值点），`CIRCLE` 生成闭合圆线段，无法解析的退化操作必须计入 `unresolvedOperations`。
- 文档保存必须返回严格 `true`；`false`、`undefined` 或其他值都视为保存失败。
- 修改后状态必须从重新打开的文档或独立新会话取得，动作调用前的对象不能代替回读。

## 前置复核与停止条件

- 计划执行前先重新读取实时工程并核对 `projectId`、原理图页面 UUID/边界、PCB UUID/板框与全部目标图元。
- 先完成所有动作的前置复核，再开始第一项修改；任一前置复核失败时不得写入任何动作。
- 动作按计划顺序逐项执行；普通动作任一失败后立即停止后续动作，但仍保存已经发生的修改并如实报告。**例外（2026-12-29）**：`pcb.move_component`（含 `pcb.modify_silk` 降级路径）内置 clearRouting→move→autoRouting→DRC→失败自动回滚事务，失败时仅记录 `executed.isolatedFailure=true`，不置 `actionFailure`、不阻断后续器件（板上几何已由回滚恢复干净）；其他动作类型失败仍阻断。
- 每个动作记录动作前证据、完整参数、API 返回值、动作后读回、保存结果和持久化状态。

## 强制新会话与归属

- 修改前快照、实时修改、修改后快照必须分别使用本流程新建的独立会话。
- 新建会话必须记录 `owned=true`、`reused=false`（或等价的明确新会话证据），并在修改后快照中记录强制新会话请求。
- 修改前快照、修改会话和修改后快照的会话 ID 必须互不相同；回读项目 ID 必须同时匹配基线和计划。
- 不关闭复用来的用户会话或其他工具创建的会话。
- 本 Skill 创建的每个会话都必须有 `closed=true` 且 `closeResult.ok=true` 的记录，并在结束时通过 `session list` 确认处于 `closed`、`dead`、`stopped` 或 `exited` 终态。
- 无法确认关闭状态或仍有本 Skill 创建的会话残留时，流程必须失败。

## 强制新会话回读

- 创建类动作使用返回的 `PrimitiveId` 在新的修改后快照中查找，且该 ID 不得存在于修改前基线；`sch.add_rectangle` 还须确认修改前矩形 ID 集合恰好新增一个，并在执行阶段独立 `get(newId)` 回读成功。
- 修改类动作按 `PrimitiveId` 查找，并核对计划声明的每个字段；`pcb.modify_attribute` 支持完整 16 字段，回读须确认身份字段 `PrimitiveId` 与 `ParentPrimitiveId` 未变化。
- 数值字段使用 `0.01` 容差；对象字段使用键排序后的 canonical JSON 精确比较。
- 回读项必须同时满足动作已写入、动作内读回有效、保存持久化成功、快照状态匹配以及 ID 与项目一致。
- 动作数、执行结果数和强制新会话标志不一致时，整个回读判定失败。
