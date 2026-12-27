# 实时操作约束

所有实时读取和修改都通过 `scripts/run.js` 调用本机嘉立创 EDA CLI。修改计划只能由当前实时快照生成，或由外部提供并通过同一基线校验；禁止预填属性键、图元 ID、文档 UUID 或坐标。

## 允许的十类动作

| 动作类型 | 作用 | 核心约束 |
| --- | --- | --- |
| `sch.add_text` | 在原理图页面新增文本 | 页面、几何和文本边界必须匹配基线且位于页面内；禁止重复文本 |
| `sch.update_component_attribute` | 更新器件属性值、显隐或位置 | 器件、属性键和原值必须存在于实时页面；禁止盲猜属性键 |
| `sch.add_rectangle` | 在原理图页面新建模块分区矩形 | 参数严格限定为 `projectId/schematicName/pageName/x/y/width/height/rotation` 8 个字段；坐标从左上角起（`minX=x`、`minY=y`、`maxX=x+width`、`maxY=y+height`）；仅轴对齐 `rotation===0`；页面内且避让器件、引脚、导线、文本、既有矩形和有效闭合多边形 |
| `pcb.create_string` | 新建板级丝印文本 | 文本实际边界必须位于实时板框内；禁止重复文本 |
| `pcb.modify_string` | 修改既有丝印 | 目标图元必须匹配基线；修改后的完整文本框不得越界 |
| `pcb.modify_component` | 修改 PCB 器件 | 目标器件必须匹配基线；新位置位于板框内 |
| `pcb.modify_line` | 修改 PCB 走线 | 目标走线和当前状态必须匹配基线；修改端点位于板框内 |
| `pcb.create_via` | 新建过孔 | 外径必须大于孔径，过孔外缘位于板框内 |
| `pcb.create_line` | 新建走线 | 起终点不得重合且位于板框内，参数符合线层与正数校验 |
| `pcb.modify_attribute` | 修改 PCB 属性（含位号丝印） | 支持完整 16 个可修改字段（`layer/x/y/key/value/keyVisible/valueVisible/fontFamily/fontSize/lineWidth/alignMode/rotation/reverse/expansion/mirror/primitiveLock`），禁止提交 `PrimitiveId/ParentPrimitiveId`；目标必须匹配基线，位号须可见、未锁定、3/4 层、文本框在板框内并避让障碍物；单次自动计划最多移动 32 个位号 |

计划动作还必须包含来源规则 ID、原因和预期变化。`scripts/plan.js` 的字段白名单、数值类型、层与尺寸校验不得绕过。

`pcb_silk_no_overlap` 依赖快照中的 `pcb.designators`、`pcb.strings`、板级 3/4 层丝印几何、`pcb.builtinSilk`（仅 3/4 层、组件为顶层、`transformVerified===true`）和 `pcb.silkCoverage` 完整性标记：快照未证明封装内建丝印完整枚举时，规则不得判 `pass`，只能以现有碰撞证据给出 `warning`。焊盘与组件必须通过组件 `Pads` 显式引用建立关联，禁止用 `PrimitiveId.startsWith(componentId)` 猜测；仅豁免同组件内建丝印之间及同组件内建丝印与同组件焊盘，位号不得豁免自身封装内建丝印。

`sch_modular_zone` 以同页真实矩形或有效闭合多边形是否完整包围正式模块标题（`◆`）为判定依据；有效闭合多边形须满足 `parseStatus.complete===true`、`closed===true` 且 `BBox` 宽高均大于 0。多边形读取失败时规则为 `blocked`，解析不完整时为 `unknown`，证据须列出矩形数、多边形数、闭合数、解析不完整数、读取状态与覆盖数。自动计划使用 `sch.add_rectangle` 创建避让后的分区框。

## 实时 API 规则

- Source API 返回值必须检查为对象且严格 `ok === true`；`ok=false` 或缺失 `value` 必须失败。
- 原理图文本通过 `sch_SourcePrimitiveText.add` 创建，再用 `getState_*` 和实时图元集合读回。
- 原理图器件属性通过 `sch_SourcePrimitiveComponent.update` 与 `updateAttribute` 修改，并用 `sch_SourcePrimitiveComponent.get` 返回的 `{ok,value}` 核对属性值。
- 原理图矩形通过 `sch_SourcePrimitiveRectangle.add` 创建，仅提交 `projectId/schematicName/pageName/x/y/width/height/rotation` 8 个字段且 `rotation===0`；必须核对返回值严格 `{ok:true,value:{primitiveId}}`，创建前后 `sch_PrimitiveRectangle.getAll()` 的 ID 集合必须恰好新增一个，再对新增 ID 独立调用 `sch_PrimitiveRectangle.get(id)` 核对 `TopLeftX/TopLeftY/Width/Height/Rotation`。
- PCB 属性通过 `pcb_PrimitiveAttribute.modify(primitiveId, props)` 修改，只允许提交 16 个可修改字段，禁止提交 `PrimitiveId/ParentPrimitiveId`；返回对象可能带 `async:true` 和小写字段，不能假定 `{ok,value}`。修改后必须独立调用 `pcb_PrimitiveAttribute.get(primitiveId)` 核对全部声明字段，并确认 `PrimitiveId` 与 `ParentPrimitiveId` 未变化。
- PCB 创建或修改接口返回 `undefined`、`null` 或空对象时按失败处理；不能把“无异常抛出”当作成功。
- PCB 图元必须使用 `get(id)` 重新读取，并以 `getState_*` 状态核对所有已声明字段。
- 原理图多边形必须读取并解析为 `parseStatus/closed/BBox/segments`；闭合多边形才参与标题覆盖与碰撞判定。
- 文档保存必须返回严格 `true`；`false`、`undefined` 或其他值都视为保存失败。
- 修改后状态必须从重新打开的文档或独立新会话取得，动作调用前的对象不能代替回读。

## 前置复核与停止条件

- 计划执行前先重新读取实时工程并核对 `projectId`、原理图页面 UUID/边界、PCB UUID/板框与全部目标图元。
- 先完成所有动作的前置复核，再开始第一项修改；任一前置复核失败时不得写入任何动作。
- 动作按计划顺序逐项执行；任一动作失败后立即停止后续动作，但仍保存已经发生的修改并如实报告。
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
