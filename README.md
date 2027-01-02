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

- **设计规则审计与层叠检查（41 条 + 只读多层专项）**：基础规范 28 条（原理图 16 / PCB 12）+ 扩展检查 9 条 + 扩展优化 4 条，覆盖电源/地、BOM、网络命名、布局、丝印、走线、线宽/间距、焊盘与层叠结构等；每条输出 `pass / warning / error / blocked / unknown / not_applicable / manual`，高风险工程判断保留人工边界。内置电源布局/回流复核（去耦电容到同网电源焊盘路径下界、地焊盘到最近 GND 过孔距离、逐网线宽/过孔统计、GND 铺铜与底层非 GND 走线占比等）与只读规则 `pcb_structure_stackup`（按实际铜层数输出 SI/PI/EMI/热/过孔/制造检查矩阵，缺失参数显式列出，不猜测层数，DRC 通过不等同 SI/PI/EMI/热通过）。
- **22 类受控动作（受控修复模式另允许 `sch.remove_rectangle`）**：原理图（文本/属性/矩形框、受控删框、连线保持移动、布局计划、技能戳自愈）与 PCB（字符串/属性/器件/走线/过孔、位号避让与归位、走线精简、铺铜、板框适配、散热过孔、重布局兜底等）；完整清单、参数与 API 约束见 [SKILL.md](SKILL.md) 与 [references/live-operations.md](references/live-operations.md)。`pcb.swap_footprint` 仅占位，禁止生成实际动作。
- **走线整洁度自动精简**：扩展 `pcb_routing_clean` 自动检测子链弯折、非 45°、微短段、共享端点锐角接入、绕行比、同侧异网走线穿越器件本体、近似直角拐角等（残余项仅作指标证据）；默认 `--pcb-routing-optimize advise` 仅出建议，显式 `auto` 才在锚点间用最短 45°/90° 路径重写无分支同网子链（长度/弯折不增、不新增微短段、障碍间距预检、共享焊盘锐角有限修复），执行端删旧建新 + 重建铺铜 + DRC 增量门禁 + 失败恢复旧线。
- **路由感知布局与 180° 旋转精简**：复用 `layout-manifest.json` 与 `pcb.apply_layout_plan`，按“总 HPWL + 异网穿越干扰 + 位移惩罚”在 10mil 网格生成平移建议，并评估对称 2 引脚、非铺铜网络器件的 180° 旋转收益；默认 `--pcb-layout-optimize advise`，显式 `auto`/`on` 才执行（干扰平移保底名额、旋转与平移共享建议预算、按局部重布份额分批并将剩余候选顺延 `pcb-layout-deferred`、固定连接器/开关等受 `fixedDesignators` 保护），统一 45° 重布 + DRC=0 门禁 + 确定性回滚；含旋转后位号位置/朝向恢复（失败即回滚）与新会话回读核对。
- **局部重布与重布线质量保持**：移动器件/位号/铺铜优先局部重布受影响网络（≤60% 总走线且无锁定），不干净时重试并回退整板清线重布；重布前后补回基线 GND 缝合/散热过孔（`preRouteViaRestore` / `gndViaRestore`），锐角不超基线（`acuteGuard`）；回滚按基线几何重建走线/过孔，最终以新会话回读 DRC 把关。
- **位号丝印可读性与碰撞自愈**：按位号到所属器件焊盘间距与朝向识别“远离/倒置/镜像异常”，默认生成 `pcb.modify_attribute` 就近归位并规范水平 0°（`--designator-align auto|advise|off`）；丝印碰撞按分组最小逃逸位移自愈，每轮默认移动 1 个，自动重布 + 重建铺铜 + DRC 门禁，失败回滚且单器件失败隔离。
- **BOM 价格/库存与替代料建议**：默认 `--bom-quote online` 实时查询 LCSC/JLCPCB 价格与库存，按同规格同封装筛选等效替代（耐压不降、介质相同、精度不放宽），输出逐行 `keep / replace-cheaper / replace-stock / replace-unavailable / manual` 建议与节省；支持离线报价文件或关闭；只读，不改写 BOM。
- **条件自动铺铜、板框适配与散热过孔**：默认均为 `advise`；显式 `--pcb-copper-pour on`、`--pcb-board-fit auto`、`--pcb-thermal-via auto` 才执行。铺铜需四通道确认无铺铜、板框有效、目标网络存在、基线 DRC=0、层合法，重建铜皮并过 DRC=0 门禁，失败回滚；板框适配收缩+圆角并重建铺铜（绝对 DRC=0 门禁）；散热过孔在散热 GND 焊盘内加阵列（DRC 增量门禁 + 失败回滚）。
- **原理图自动化与 PCB 布局兜底**：原理图支持模块分区框、标题栏几何避让/自动调框、技能戳“黑字压框”自愈、器件移动保持导线顶点联动与锚定属性跟随；PCB 局部逃逸穷尽时输出 `layout-manifest.json`（板框/器件/网络/机械锚点/碰撞分组），支持 `--pcb-layout-plan` 回灌或 `--pcb-relayout native` 原生盲排（默认不触发）。
- **安全与证据链**：修改前强制工程级备份；官方 DRC 硬门禁 + 失败确定性回滚 + 隔离失败标记；修改前后文件指纹、逐项新会话回读、CLI 会话残留审计、`result.json` 与固定路径报告，如实记录失败阶段与“未取得”项。
- **跨模型 / 跨 Agent 兼容**：Agent Skills 标准 `SKILL.md`（含 `license`/`compatibility`/`metadata` frontmatter）与通用 `AGENTS.md` 入口；`--capabilities` 输出机器可读能力清单 JSON；每次运行在 `result.json` 与摘要中给出 `nextSteps` 续做指令；不绑定特定模型或工具协议。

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

套件共 **114 项**，不依赖嘉立创 EDA CLI 与联网；其中 8 项真实快照回放用例依赖本机历史 E2E 产物，在文件缺失或 `CI=true` 时标记 `SKIP`（单独计数、不计入 PASS）。因此：**本机 LF 检出且 E2E 产物齐全时 114 项全部执行**；**CI 或缺少产物时 106 PASS / 8 SKIP**（可用 `JLC_E2E_ROOT` 指向脱敏后的产物目录，`JLC_TEST_ARTIFACTS=1` 强制启用）。仓库提供 `.gitattributes`（`* text=auto eol=lf`），Windows 默认 `core.autocrlf=true` 克隆也按 LF 检出，避免源码正则守卫误报。其余为夹具、合成快照、选型算法、CLI/路径安全、跨模型兼容契约、故障注入行为用例与源码守卫用例。GitHub Actions 在 Node 18 / 20 / 22 / 24 / 26 矩阵执行，并在测试前做全量 `node --check`、全部模块 require 冒烟、`--help` 与 `--capabilities` 离线冒烟。

## 目录结构

```
jlc-eda-live/
├── SKILL.md                    # 技能定义、执行流程与完整行为口径（Agent Skills frontmatter）
├── AGENTS.md                   # 通用 Agent 入口（模型/框架无关的最小硬约束与续做流程）
├── package.json
├── references/                 # 设计规则、实时操作约束、报告格式、Agent 协议、标题栏校准
├── scripts/                    # run 入口 + CLI 桥接/快照/审计/计划/执行/报告等模块
└── test/                       # 114 项回归套件与脱敏 esch2 夹具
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
