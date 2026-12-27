# 设计规则与判断边界

实时审计固定输出 38 条规则，分为三类：11类基础规范 27 条（原理图 16 条、PCB 11 条）、扩展检查 8 条（原理图 2 条、PCB 6 条）、扩展优化 3 条（均为 PCB）。规则结论必须来自本次 CLI 实时快照，不使用静态导入或旧 Skill 结果。

## 11类基础规范（27 条）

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

### PCB 基础规范（11 条）

| 规则 ID | 检查名称 |
| --- | --- |
| `pcb_placement_rational` | 器件布局与去耦就近 |
| `pcb_silk_no_overlap` | 丝印无重叠且清晰可读 |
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

### PCB 扩展检查（6 条）

- `pcb_board_outline`：板框完整性与几何范围。
- `pcb_drc`：PCB DRC 实时检查。
- `pcb_ratlines`：飞线与连接完成度。
- `pcb_dfm`：DFM 可制造性实时检查。
- `pcb_bom_consistency`：原理图、PCB、BOM 与网表一致性。
- `pcb_manufacture_data`：完整制造数据导出与复核。

## 扩展优化（3 条）

- `pcb_layer_balance`：布线与参考平面分布均衡。
- `pcb_ground_return`：地回流路径与覆铜完整性。
- `pcb_heat_via`：散热焊盘就近过孔。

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

自动动作只处理白名单内的审计留痕与明确属性更新，不能以自动修改替代上述工程决策。
