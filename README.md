# 嘉立创 EDA 实时巡检与修改 Skill（jlc-eda-live）

[![Tests](https://github.com/x404962/Iceda-audit-modify-skill/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/x404962/Iceda-audit-modify-skill/actions/workflows/test.yml)

基于嘉立创 EDA 专业版本机 CLI（无头会话），实时读取、审计并受控修改 `.eprj3` 工程的原理图与 PCB，输出带完整证据链的 Markdown / JSON 报告。所有状态与结论均来自本次运行时的 CLI 证据，不使用静态预置结果。

#嘉立创EDA AI生态热身赛

## 运行模式

| 模式 | 行为 |
| --- | --- |
| `inspect` | 只读巡检：强制新会话快照 + 41 条规则审计（含 BOM 价格/库存询价）+ 报告，不改动工程 |
| `preflight` | 只读预检：复用快照/审计/指纹校验备份、旧框来源闭环与计划 6 项门禁，输出 `preflight.json`（`readyForRealExecution`） |
| `modify` | 备份 → 快照审计 → 白名单计划 → 实时修改/保存 → 全新会话回读 → 报告（未传 `--mode` 时的默认模式，按 Skill 执行边界设计保留） |
| `apply` | 执行外部 `--plan` 计划（先校验计划与实时基线一致），同样回读与出报告 |

## 核心能力

- **41 条设计规则审计**：基础规范 28 条（原理图 16 / PCB 12）+ 扩展检查 9 条 + 扩展优化 4 条，覆盖模块化分区、器件参数、电源/地、BOM 成本与库存、网络命名、布局、丝印（碰撞 + 位号贴近所属器件）、走线、阻抗、差分、线宽、间距、焊盘、层叠结构与多层专项等；每条输出 `pass / warning / error / blocked / unknown / not_applicable / manual` 明确状态，高风险工程判断（电源拓扑、地分割、高速布线、散热、制造包）保留人工边界。
- **电源布局/回流自动复核（增强既有规则，不新增规则/动作）**：`pcb_placement_rational` 改为按 PCB 焊盘真实网络计算去耦/滤波电容到同网 IC 电源焊盘的连接路径下界（>250mil 提示复核用途/路径）及地焊盘到最近 GND 过孔距离；`pcb_trace_width`/`pcb_via_reliability` 统一电源/地网名（GND/VCC/VDD/VBUS/VIN/VOUT/BAT±/3V3/5V/SW/LX/PH/BST 等）输出逐网最小/最大线宽、窄线计数、总长与过孔数/最小焊环；`pcb_layer_balance`/`pcb_ground_return` 输出 GND 铺铜层、底层非 GND 走线长度占比与 GND 过孔/走线统计；报告在“已知残余风险与 DRC 口径”内自动汇总“打样前关键复核摘要”。实际电流/铜厚/温升、电容/电阻降额、LED 极性限流、按键/连接器机械、功率地/信号地连接与高压安规爬电距离仍保留人工复核，不自动改线宽/移动电容/改地平面。
- **22 类受控动作**（受控修复模式另允许 `sch.remove_rectangle`）：原理图（文本/属性/矩形框、受控删框、连线保持移动、布局计划、技能戳自愈）与 PCB（字符串/属性/器件/走线/过孔创建与修改、位号避让与近位归位、走线精简 `pcb.beautify_routing`、铺铜、板框适配 `pcb.modify_board_outline`、散热过孔 `pcb.add_thermal_vias`、重布局兜底等）；完整动作清单、参数与 API 约束见 [SKILL.md](SKILL.md) 与 [references/live-operations.md](references/live-operations.md)。`pcb.swap_footprint` 仅占位（CLI 无换封装 API），禁止生成实际动作。
- **走线整洁度自动精简**：扩展既有 `pcb_routing_clean` 规则为自动检测（子链弯折/不必要弯折/非 45°/微短段/共享端点 <75° 锐角接入拐角/绕行比/同侧铜层异网走线穿越器件本体/近似直角拐角——两段 45° 弯之间由 `<2mil` 微短段倒角过渡，`pseudoRightAngleCornerCount`，`autoRouting` 产生的视觉直角；障碍约束下无法安全优化的残余绕行与微短段仅作指标证据，不形成永久不可操作告警）；默认 `--pcb-routing-optimize advise` 仅输出候选与报告（高影响动作默认建议模式）；显式 `auto` 才在锚点（焊盘/过孔/分支/端点）间用最短 45°/90° 梯形/直连/微短段倒角局部加宽路径重写无分支同网子链（常规精简长度不增、弯折不增、不新增微短段、障碍间距预检、每轮上限可调；共享焊盘锐角有限修复允许 ≤40mil/处且 ≤1.5× 有界长度增量、弯折夹角至多 +1、其余分支夹角仅 90°/135°/180°），执行端删旧建新 + 重建既有铺铜成品 + 提交命令组 + 官方 DRC 增量门禁（以动作前实时 DRC 为基线禁止新增违规，基线 0 时等价 DRC=0）+ 失败恢复旧线并重建铺铜复检（同一铺铜重建口径覆盖 `pcb.move_component`、`pcb.modify_silk` 降级移动、`pcb.apply_layout_plan`、`pcb.auto_relayout` 及其回滚路径）；`off` 关闭。
- **路由感知布局与元器件 180° 旋转精简（不新增规则/动作/开关）**：扩展既有 `layout-manifest.json`、复用 `pcb.apply_layout_plan` 与 `pcb-layout-plan/v1`，按“总 HPWL + 同侧铜层异网走线穿越器件本体干扰 + 位移惩罚”在 10mil 网格生成非固定器件平移建议（平移避让其他器件焊盘、内建丝印与位号 BBox 4mil 净距，且自身随迁内建丝印/位号不得压其他器件，多个已接受平移的随迁盒之间也按占用表两两避让；平移 HPWL 基线按已接受旋转后的焊盘坐标重算，输出 `initialTotalHpwlMil/postRotationTotalHpwlMil/totalHpwlMil` 三段口径，其中 `totalHpwlMil` 为旋转后平移评分基线、`initialTotalHpwlMil` 为旋转前初始基线，不修改调用方 `pcb.pads`），并新增旋转候选 `optimizeRotationLayout`——仅对 2 引脚、非铺铜网络、非固定锚点、180° 换向前后封装包络一致的对称器件，按“受影响网络焊盘到最近同网锚点（焊盘/过孔）的曼哈顿距离之和”降幅评分（阈值 ≥25mil）贪心选择（默认最多 8 个，且与 `--layout-suggestions-max` 共享总建议预算），输出 `rotationAdvice` 与 `kind:'rotation'` 建议并落盘 `pcb-layout-suggestion.json`；默认 `--pcb-layout-optimize advise` 仅建议，显式 `auto` 自动应用旋转精简与干扰驱动平移、`on` 在全量安全建议池内按同一规则选满每轮名额（不突破 `--layout-moves-max`），两者均按“先为干扰驱动平移保留最低名额（至多每轮名额一半，每轮名额=1 且存在干扰平移时优先该干扰平移），剩余名额再填充旋转/其它平移收益”规则选择，固定连接器/开关/锁定/贴边器件受 `fixedDesignators` 保护，所有重布线统一显式 `autoRouting({cornerStyle:0, optimization:1})` 45° 选项并保留 DRC=0 门禁与确定性回滚。
- **旋转后位号朝向恢复与回读硬化（2027-01-02）**：`pcb.apply_layout_plan` 旋转器件后 EDA 会把所属位号属性随器件旋转/移位（实测 180° 后 `Rotation=180` 且移到对侧，造成倒置/归属告警），执行端 `__restoreRotatedDesignators` 在成功与回滚路径按基线原位号位置/旋转/镜像恢复并写入 `returnValue.designatorNormalize` 证据；若恢复失败（`failed>0` 或错误记录非空）则抛错触发确定性回滚，不再仅告警放行；`run.js` 强制新会话回读新增 `component.<位号>.xy/rotation`、`designator.<位号>.restored`（基线有而回读缺失时显式失败 `designator-missing.<位号>`；历史/无位号基线缺失仅记 warning `designator-baseline-missing.<位号>` 不误杀）与回滚 `rollback.componentPositions` 核对项。
- **布局移动局部重布优先（不新增规则/动作/开关）**：`pcb.apply_layout_plan`、`pcb.move_component`、`pcb.modify_silk` 降级移动优先只重布“被移动器件焊盘所属网络”（受影响走线 ≤60% 且无锁定时），用 `autoRouting({RoutingNets})` 保留其余网络基线铜箔；局部结果按路由完整性（`failedNets` 为空、布通数=总数）与锐角不超基线判定，不干净时清理受影响网络重试最多 3 次（autoRouting 非确定性），仍不干净或局部后 DRC 不干净时自动回退整板清线重布；证据输出 `rerouteScope/affectedNets/localReroute(attempts/fallbackReason)`。实测 555 工程 U5 上移 20mil 腾位使 C8 位号碰撞与归属两条 warning 转 pass，DRC=0、acute=0。
- **重布线质量保持（不新增规则/动作/开关）**：四条“清线+整板 autoRouting”链路（`pcb.apply_layout_plan`、`pcb.auto_relayout`、`pcb.move_component`、`pcb.modify_silk` 降级移动）在重布前抓取基线走线与过孔，器件移动/autoLayout 后、`autoRouting` 前先补回基线 GND 缝合/散热过孔（`preRouteViaRestore`，避免布线器把走线布到过孔/钻孔位置产生 Track→Via/Hole DRC），重布后再幂等复核/补回（`gndViaRestore`），并按 `pcb_corner_45deg` 同口径约束输出锐角不超基线（`acuteGuard`，超限即拒绝落盘）；回滚优先按基线精确重建走线/过孔（几何核对 `copperRestore`），不再重跑 `autoRouting`，由强制新会话回读 DRC 最终把关。
- **位号丝印归属可读性**：审计按位号到所属器件焊盘本体的间距（阈值 `max(40, ceil(1.1×字号))` mil，上限 120）识别“远离所属器件 / 更贴近其他器件”的位号，并检查文本朝向（顶层应 0° 不镜像、底层应 0° 镜像；180° 倒置或镜像异常同样告警）；默认 modify 生成 `pcb.modify_attribute` 仅调整位号文本：平移至所属器件四周最近安全位置（避让焊盘、封装内建丝印、其他位号与板边，且不比其他器件更近，保持字号/对齐），朝向异常时同时规范化为水平 0°（必要时最小位移避让），不移动器件、不改走线、无需重布线，`--designator-align auto|advise|off` 可切换。
- **丝印碰撞自愈**：按碰撞边分组求器件最小逃逸位移（mil 单位、≤2mm、板内、整组可解），默认每轮 1 个移动，移动后自动重布线、重建既有铺铜成品并过官方 DRC 门禁；失败自动回滚且单器件失败隔离，重跑即逐轮收敛。
- **物料价格/库存对比与最优搭配**：默认 `--bom-quote online` 按 BOM 的 LCSC 料号实时查询 LCSC/JLCPCB 公开价格与库存，并按同规格同封装筛选等效替代（电容要求耐压不降、介质相同、精度不放宽），给出逐行 `keep / replace-cheaper / replace-stock / replace-unavailable / manual` 最优搭配建议、整单/已报价小计成本与节省；支持 `--bom-quote-file <json>` 离线报价、`--bom-quote off` 关闭；只读建议，不自动改写 BOM。
- **原理图自动化**：模块分区框 + 标题栏几何避让/自动调框；技能戳“黑字压框”经 Source 源数据通道删旧增新并刷新真实计数；器件移动做“导线顶点联动 + 锚定属性跟随”，不撕导线。
- **PCB 布局兜底**：局部逃逸穷尽时输出 `layout-manifest.json`（板框/器件/网络/机械锚点/碰撞分组），支持大模型回灌 `pcb-layout-plan/v1` 布局计划，或显式 `--pcb-relayout native` 原生盲排（默认不触发）。
- **条件判断自动铺铜**：默认 `--pcb-copper-pour advise` 仅给建议；显式 `on` 且同时满足“四通道确认无铺铜（absent/high）、板框有效、目标网络存在（默认 GND）、基线 DRC=0、层合法”才创建铺铜（默认顶层+底层），创建后重建铜皮并过 DRC=0 门禁，失败删除回滚，全新会话核对 Net/Layer/名称/成品；已有铺铜时幂等拒绝重复创建。
- **板框空间利用/缩小/圆角与散热过孔**：默认 `--pcb-board-fit advise` / `--pcb-thermal-via advise` 仅输出建议；显式 `--pcb-board-fit auto` 在保留原有布局前提下按内容包围盒+安全边距收缩板框、改为安全圆角（受焊盘/走线净距自动收敛），并按新轮廓重建既有铺铜（单事务 + DRC=0 硬门禁 + 失败恢复旧板框/旧铺铜）；显式 `--pcb-thermal-via auto` 按 `pcb_heat_via` 候选在散热 GND 焊盘内添加 2×2 级 GND 过孔阵列（DRC 增量门禁 + 失败删除回滚）；报告单列 `## 板框空间利用、圆角轮廓与散热过孔`。注意：保留原有布局时收缩/圆角幅度受贴边位号/丝印与安全边距限制，常只有数十 mil；需明显缩小应先整理位号/丝印或布局调整，或显式放宽参数（需用户确认工艺风险）。
- **PCB 层叠结构与多层专项检查（只读，新增规则 `pcb_structure_stackup`）**：快照采集时只读解析 `pcb/*.epcb2` 的 `LAYER/LAYER_PHYS/RULE/RULE_TEMPLATE`，自动识别实际铜层数（只计 TOP/BOTTOM/已启用内层）、层名层类型、铜厚、介质厚度/材料/εr/tanδ、近似总厚、层叠对称性、过孔 ViaType/盲埋孔规则、规则模板与设计规则；缺失参数显式列 `missingParams`，解析不到层叠数据时保持 `manual`，**不猜测层数、不把两层规则套到多层**；按实际层数输出 SI/PI/EMI/热/过孔/制造检查矩阵（未仿真项保持 MANUAL/N/A，明确 DRC 通过不代表 SI/PI/EMI/热通过）；报告新增 `## PCB 层叠结构与多层专项检查`（层叠表、缺失项、过孔专项、检查矩阵与人工复核/只读边界）；不新增动作、不修改层数/层叠/阻抗/载流参数。
- **安全与证据链**：修改前强制工程级备份；官方 DRC 硬门禁 + 失败确定性回滚 + 隔离失败标记；修改前后文件指纹、逐项新会话回读、CLI 会话残留审计、`result.json` 与固定路径报告；报告如实记录失败阶段与“未取得”项，隔离回滚在回读表、警告证据小节、动作日志三处留痕。
- **跨模型 / 跨 Agent 兼容**：采用 Agent Skills 标准 `SKILL.md`（含 `license`/`compatibility`/`metadata` frontmatter）并附通用 `AGENTS.md` 入口；`node scripts/run.js --capabilities` 输出机器可读能力清单 JSON（模式/参数/默认值/环境变量/退出码/产物/决策点/授权边界）；每次运行在 `result.json` 与标准输出摘要给出 `nextSteps` 续做指令。任意能执行 shell 的模型/框架（TRAE、Claude Code、Codex、Cursor、Gemini CLI、opencode、自研 Agent）均可驱动，不绑定特定模型或工具协议；非中文或上下文受限模型可先读 `--capabilities` 与 [Agent 协议](references/agent-protocol.md)。

## 快速开始

将本仓库放入对应 Agent 的 skills 目录（TRAE `.trae/skills/jlc-eda-live/`、Claude Code `.claude/skills/` 或 `~/.claude/skills/` 等；不识别 SKILL 的 Agent 直接读取仓库根目录 `AGENTS.md`），加载后：

```powershell
# 只读巡检
node scripts/run.js "<工程>.eprj3" --mode inspect
# 默认受控修改（含丝印迭代、画框、戳自愈；走线精简/布局优化/铺铜默认仅出建议与启用命令）
node scripts/run.js "<工程>.eprj3" --mode modify
# 显式启用自动走线 45° 精简与自动布局优化
node scripts/run.js "<工程>.eprj3" --mode modify --pcb-routing-optimize auto --pcb-layout-optimize auto
# 条件满足时自动铺顶层+底层 GND
node scripts/run.js "<工程>.eprj3" --mode modify --pcb-copper-pour on
# 板框收缩+圆角（重建既有铺铜）与散热焊盘 GND 过孔阵列（显式授权后）
node scripts/run.js "<工程>.eprj3" --mode modify --pcb-board-fit auto --pcb-thermal-via auto
# 位号就近归位仅建议 / 关闭 BOM 联网询价 / 离线报价文件
node scripts/run.js "<工程>.eprj3" --mode modify --designator-align advise --bom-quote off
node scripts/run.js "<工程>.eprj3" --mode modify --bom-quote-file bom-quote-input.json
# 执行外部计划
node scripts/run.js "<工程>.eprj3" --mode apply --plan plan.json --baseline before-snapshot.json
```

常用参数（均支持 `--key value` 与 `--key=value`）：

| 参数 | 说明 |
| --- | --- |
| `--out <dir>` / `--report <file>` | 固定产物目录 / 报告路径（同模式复用，原子覆盖） |
| `--backup <dir>` | 指定修改前备份目录（默认工程父目录 `.jlc-eda-live-backups/<工程名>-<时间戳>`） |
| `--silk-moves-per-run N` | 每轮丝印逃逸移动上限，默认 1（0–40）；环境变量 `JLC_SILK_MOVES_PER_RUN` |
| `--pcb-relayout auto\|native\|off`、`--pcb-layout-plan <file>` | PCB 重布局策略 / 大模型布局计划 |
| `--sch-layout-plan <file>`、`--sch-grid-align` | 原理图批量布局计划 / 显式启用 100mil 网格吸附（默认关） |
| `--pcb-copper-pour advise\|on\|off` | 铺铜策略，默认 `advise`；环境变量 `JLC_PCB_COPPER_POUR` |
| `--copper-pour-net <GND\|网络名\|none>`、`--copper-pour-layers 1,2`、`--copper-pour-inset-mil <20>` | 铺铜网络（默认 GND）/ 层（默认顶+底）/ 矩形兜底内缩 |
| `--pcb-board-fit advise\|auto\|off`、`--board-fit-margin-mil N`、`--board-corner-radius N` | 板框适配策略（默认 `advise` 仅分析外缘留白/圆角建议；`auto` 收缩+圆角+重建铺铜），铜箔安全边距默认 50mil、目标圆角默认 100mil（受净距约束自动收敛）；环境变量 `JLC_PCB_BOARD_FIT`。**DRC 门禁口径**：板框路径采用**绝对 DRC=0**（非基线增量口径，基线存在既有违规时会拒绝执行并回滚），与散热过孔/重布线的“基线+显式放宽”口径不同 |
| `--pcb-thermal-via advise\|auto\|off`、`--thermal-vias-per-pad N` | 散热过孔策略（默认 `advise` 仅按 `pcb_heat_via` 候选建议；`auto` 在散热 GND 焊盘内添加过孔阵列），单焊盘最多 4 个（1–9）；环境变量 `JLC_PCB_THERMAL_VIA` |
| `--designator-align auto\|advise\|off` | 位号远离所属器件时的就近归位策略，默认 `auto`；环境变量 `JLC_DESIGNATOR_ALIGN` |
| `--pcb-routing-optimize advise\|auto\|off`、`--routing-rewrites-per-run N` | 走线最短 45°/90° 精简策略（默认 `advise` 仅建议，显式 `auto` 才执行，每轮默认 12、上限 40）；环境变量 `JLC_PCB_ROUTING_OPTIMIZE` / `JLC_ROUTING_REWRITES_PER_RUN` |
| `--pcb-layout-optimize advise\|auto\|on\|off`、`--layout-suggestions-max N`、`--layout-moves-max N`、`--layout-max-displacement-mil N` | 路由感知布局策略（默认 `advise` 仅建议，显式 `auto` 自动应用旋转精简与干扰驱动平移、`on` 在全量安全建议池内按同一规则选满每轮名额（不突破 `--layout-moves-max`），并按执行端局部重布份额（受影响走线 ≤60% 总走线）分批且旋转精简独立成批优先落盘，其余候选写入 `pcb-layout-deferred` 顺延下一轮；`auto`/`on` 均为干扰驱动平移保留最低名额，至多占每轮名额一半；每轮名额=1 且存在干扰平移时优先保留该干扰平移、旋转让位），建议上限默认 12（旋转与平移共享，其中旋转默认最多 8）/每轮移动上限默认 8/最大位移 200mil；环境变量 `JLC_PCB_LAYOUT_OPTIMIZE` |
| `--routing-acute-allowance N`（0..20） | 重布线质量门禁允许相对基线新增的锐角拐角上限，默认 `0`；仅用户显式授权放宽时使用并写入 `acuteGuard` 证据；环境变量 `JLC_ROUTING_ACUTE_ALLOWANCE` |
| `--bom-quote online\|file\|off`、`--bom-quote-file <json>`、`--bom-quote-timeout <ms>`、`--bom-quote-concurrency N`、`--bom-quote-alt on\|off` | 物料价格/库存与替代料查询策略（默认 `online`，超时 8000ms，并发 3（1–8），可离线文件/关闭/关替代料检索；`--bom-quote-alt` 接受 `false/0/no` 等价 off、`true/1/yes` 等价 on）；环境变量 `JLC_BOM_QUOTE` |
| `--repair-existing-frames`、`--keep-history`、`--history-dir <dir>`、`--history-artifacts <dir>`、`--cli <lceda-pro.exe>` | 受控旧框修复 / 归档历史产物 / 额外历史产物目录（`--history-artifacts` 为兼容别名）/ 指定 CLI 路径 |
| `--title-block-geometry-file <json>`、`--title-block-calibration-file <json>`、`--title-block-model-convention <id>`、`--title-block-template-derivation true\|false` | 标题栏几何显式 BBox / 覆盖校准规则 / 模型选定约定 / 关闭内嵌模板推导 |
| `--help`、`-h` | 输出用法、模式、参数与退出码后退出 0；未知参数或非法 `--mode` 在进入快照/修改链路前直接以退出码 2 拒绝 |
| `--capabilities` | 输出机器可读能力清单 JSON（schema `jlc-eda-live/capabilities/1`，含 flags/退出码/产物/决策点/授权边界/nextSteps 契约）后退出 0，离线可用 |

退出码：`0` 成功；`1` 运行/审计/执行失败；`2` 用法错误（未知参数、非法 `--mode` 等）。

运行真实工程前请关闭 EDA 客户端中打开的同一工程，避免工程锁与 Source 通道占用。

## 跨模型 / 跨 Agent 使用

本技能不绑定特定大模型或 IDE，行为由 `SKILL.md`、`--capabilities` JSON 与实时证据唯一决定：

| 入口 | 适用对象 | 用法 |
| --- | --- | --- |
| `SKILL.md` | 支持 Agent Skills 的客户端（TRAE、Claude Code、opencode 等） | 将本目录放入对应 skills 目录；frontmatter 符合 Agent Skills 规范 |
| `AGENTS.md` | 读取仓库/项目说明的 Agent（Codex CLI、Cursor、Gemini CLI、opencode、自研 Agent 等） | 直接读取仓库根目录 `AGENTS.md`（最小硬约束 + 续做流程） |
| `node scripts/run.js --capabilities` | 任意模型/Agent（含非中文、上下文受限模型） | 离线输出英文键 + 中英双语说明的 JSON 能力清单，作为参数与决策点的唯一事实来源 |
| `result.json#nextSteps` | 任意模型/Agent | 每次运行返回的机器可读后续步骤数组（`[]` 表示结束）；按 `kind`/`command`/`instruction` 执行，`requiresUserAuthorization=true` 时必须先获用户明确授权；`kind:"rerun"` 续做步骤（丝印/已授权走线·布局·位号·板框）可直接循环执行，重跑命令保留显式授权与每轮上限，上一轮 `rolledBack=true` 时不自动重跑 |

模型仅在有限决策点做判断（标题栏候选约定选择、密集布局残余处置或布局计划生成、BOM 搭配复核），证据均为结构化 JSON，脚本侧对模型选择做结构硬校验；已校准标题栏无需模型判断。授权边界与多轮闭环伪代码见 [Agent 协议](references/agent-protocol.md)。

## 回归测试

```powershell
npm test
# 或
node test/test-title-block-geometry.cjs
```

套件共 **113 项**，不依赖嘉立创 EDA CLI 与联网；其中 8 项真实快照回放用例依赖本机历史 E2E 产物，在文件缺失或 `CI=true` 时标记 `SKIP`（单独计数、不计入 PASS）。因此：**本机 LF 检出且 E2E 产物齐全时 113 项全部执行**；**CI 或缺少产物时 105 PASS / 8 SKIP**（可用 `JLC_E2E_ROOT` 指向脱敏后的产物目录，`JLC_TEST_ARTIFACTS=1` 强制启用）。仓库提供 `.gitattributes`（`* text=auto eol=lf`），Windows 默认 `core.autocrlf=true` 克隆也按 LF 检出，避免源码正则守卫误报。其余为夹具、合成快照、选型算法、CLI/路径安全、跨模型兼容契约、故障注入行为用例与源码守卫用例。GitHub Actions 在 Node 18 / 20 / 22 / 24 / 26 矩阵执行，并在测试前做全量 `node --check`、全部模块 require 冒烟、`--help` 与 `--capabilities` 离线冒烟。

## 目录结构

```
jlc-eda-live/
├── SKILL.md                    # 技能定义、执行流程与完整行为口径（Agent Skills frontmatter）
├── AGENTS.md                   # 通用 Agent 入口（模型/框架无关的最小硬约束与续做流程）
├── package.json
├── references/                 # 设计规则、实时操作约束、报告格式、Agent 协议、标题栏校准
├── scripts/                    # run 入口 + CLI 桥接/快照/审计/计划/执行/报告等模块
└── test/                       # 113 项回归套件与脱敏 esch2 夹具
```

## 运行环境

- 嘉立创 EDA 专业版 V4.1+（CLI 最低 4.1.83，功能在 4.1.93 实测）；可用 `--cli <path>` 或环境变量 `JLC_EDA_CLI`（兼容 `LCEDA_PRO_CLI` / `EASYEDA_PRO_CLI`）指定
- Node.js 18+（零第三方依赖）
- 任意可执行 shell 命令的 Agent / 大模型客户端（TRAE、Claude Code、Codex、Cursor、Gemini CLI、opencode、自研 Agent 等；本技能不绑定特定模型）
- Windows / macOS / Linux；命令兼容 PowerShell、cmd、bash、sh

## 产物与备份

- 报告与结构化产物默认在系统临时目录 `jlc-eda-live/runs/<工程名>/<mode>/`，固定 `report.md`、`result.json` 及各阶段 JSON。
- 修改前备份固定写入工程父目录 `.jlc-eda-live-backups/<工程名>-<时间戳>/`。
- 本 Skill 已替代旧版 `lceda-schematic-check`（旧静态规则脚本已移除）。

## 开源协议

Apache License 2.0
