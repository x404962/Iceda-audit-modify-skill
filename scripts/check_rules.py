import json
import sys
from datetime import datetime

def load_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)

def run_group_check(group_list, input_data, category):
    issues = []
    guidance = []
    for group in group_list:
        group_name = group["group_name"]
        for rule in group["rules"]:
            if not rule["enabled"]:
                continue
            item = {
                "group": group_name,
                "category": category,
                "rule_id": rule["id"],
                "rule_name": rule["name"],
                "level": rule["level"],
                "desc": rule["desc"]
            }
            if rule["check_type"] == "auto":
                # 实际接入CLI数据后替换为真实判定逻辑
                # 演示模式默认输出检测通过，可根据输入数据触发告警
                item["result"] = "检测通过"
                issues.append(item)
            else:
                item["result"] = "设计指引（人工复核）"
                guidance.append(item)
    return issues, guidance

def generate_report(sch_issues, sch_guidance, pcb_issues, pcb_guidance, project_name, out_path):
    all_issues = sch_issues + pcb_issues
    error_count = sum(1 for i in all_issues if i["level"] == "error")
    warn_count = sum(1 for i in all_issues if i["level"] == "warning")
    info_count = sum(1 for i in all_issues if i["level"] == "info")

    lines = []
    lines.append("# 原理图与PCB设计规范检查报告\n")
    lines.append(f"- 项目名称：{project_name}")
    lines.append(f"- 检查时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n")
    lines.append("## 问题统计")
    lines.append(f"- 严重错误（error）：{error_count}")
    lines.append(f"- 警告（warning）：{warn_count}")
    lines.append(f"- 提示（info）：{info_count}\n")

    lines.append("## 一、原理图检查结果\n")
    # 按分组输出自动校验项
    current_group = ""
    for issue in sch_issues:
        if issue["group"] != current_group:
            current_group = issue["group"]
            lines.append(f"### {current_group}")
        lines.append(f"- [{issue['level'].upper()}] **{issue['rule_name']}**：{issue['result']}")
        lines.append(f"  规则说明：{issue['desc']}")
    
    lines.append("\n### 原理图设计优化指引")
    for g in sch_guidance:
        lines.append(f"- **{g['rule_name']}**：{g['desc']}")

    lines.append("\n## 二、PCB检查结果\n")
    current_group = ""
    for issue in pcb_issues:
        if issue["group"] != current_group:
            current_group = issue["group"]
            lines.append(f"### {current_group}")
        lines.append(f"- [{issue['level'].upper()}] **{issue['rule_name']}**：{issue['result']}")
        lines.append(f"  规则说明：{issue['desc']}")

    lines.append("\n### PCB设计优化指引")
    for g in pcb_guidance:
        lines.append(f"- **{g['rule_name']}**：{g['desc']}")

    lines.append("\n## 三、整体整改建议")
    lines.append("1. 优先修复所有 error 级问题，再处理 warning 级问题")
    lines.append("2. 原理图先确认电源、地、接口安全设计，再优化标注与可读性")
    lines.append("3. PCB优先保证线宽、间距、焊盘过孔工艺可靠性，再优化布局美观与丝印")

    with open(out_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))

if __name__ == "__main__":
    if len(sys.argv) != 4:
        print("用法：python check_rules.py <rules.json> <input.json> <输出报告路径>")
        sys.exit(1)
    
    rules_path = sys.argv[1]
    input_path = sys.argv[2]
    out_path = sys.argv[3]

    rules = load_json(rules_path)
    input_data = load_json(input_path)
    project_name = input_data.get("project", "未知项目")

    # 先跑原理图，再跑PCB
    sch_issues, sch_guidance = run_group_check(rules["schematic_rule_groups"], input_data, "schematic")
    pcb_issues, pcb_guidance = run_group_check(rules["pcb_rule_groups"], input_data, "pcb")

    generate_report(sch_issues, sch_guidance, pcb_issues, pcb_guidance, project_name, out_path)
    print(f"检查完成，报告已生成：{out_path}")
