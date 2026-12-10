# -*- coding: utf-8 -*-
"""剧本生成 prompt —— 格式规范照搬离线包 video-to-script 的 SKILL.md。

规范来源：
  视频转剧本/SKILL.md「Step 4: 剧本成稿（格式规范）」
  视频转剧本/references/examples/ep001_jubenti.md 等三个示例

写成一个函数而不是散落的字符串模板，是为了保证：
  - 剧本体和文学剧本两种格式只在 STYLE 分支不同，其余纪律完全一致
  - 「逐字原则」「事实纪律」这些硬约束不会被漏掉
"""
from __future__ import annotations

STYLE_JUBENTI = "jubenti"      # 编号分镜版：场次头 + △ 动作 + 角色名（语气）：台词
STYLE_WENXUE = "wenxue"        # 文学剧本版：更接近小说叙述
STYLE_BOTH = "both"

STYLE_LABEL = {
    STYLE_JUBENTI: "剧本体（编号分镜版）",
    STYLE_WENXUE: "文学剧本",
    STYLE_BOTH: "剧本体 + 文学剧本（两份都给）",
}

# 短剧行业词表 —— 喂给 Whisper 当 initial_prompt 能显著提准同音字
DEFAULT_ASR_PROMPT = (
    "短剧、职场、逆袭、总裁、闺蜜、婆婆、误会、离婚、怀孕、"
    "医院、办公室、餐厅、酒吧、字幕、台词"
)


def build_script_prompt(
    style: str = STYLE_JUBENTI,
    duration: float = 0.0,
    subtitle_count: int = 0,
    has_srt: bool = False,
    manual: bool = False,
    segment_count: int = 0,
    extra_notes: str = "",
) -> str:
    """组装给多模态模型的剧本生成指令。

    duration / subtitle_count / segment_count 会被写进 prompt，让模型知道
    「这是一集 X 秒、含 N 条台词的短剧」，比让它自己猜时长准得多。
    manual=True 表示台词经过人工校对，权威级别等同外挂字幕。
    """
    lines: list[str] = []

    lines.append("你是一名短剧编剧，同时具备影视剧本和视听语言的专业判断力。")
    lines.append("下面给你一部短剧的分析材料：本段任务说明、字幕全文、随消息附上的画面抽帧。")
    lines.append("请据此还原出可直接拍摄的剧本成稿。")
    lines.append("")

    # ---- 材料情况：让模型知道手上有什么、缺什么 ----
    lines.append("## 材料情况")
    if duration:
        lines.append(f"- 片段时长：{duration:.1f} 秒")
    if subtitle_count:
        if manual:
            src = "人工校对台词（已对照画面订正，权威台词源）"
        elif has_srt:
            src = "外挂字幕（权威台词源）"
        else:
            src = "Whisper 转写（可能有同音字错误）"
        lines.append(f"- 字幕条数：{subtitle_count} 条，来源：{src}")
    else:
        lines.append("- 没有字幕：对白无法从文本获得，请根据画面人物开口动作与口型变化判断，"
                     "确实无法确认的对白不要编造，宁可用「（人物说话，内容无法辨认）」标注。")
    lines.append("- 画面抽帧：文件名含时间码，按时间顺序排列，每格左上角标着该格画面的时间点。")
    lines.append("")

    # ---- 格式规范：这是照搬 SKILL.md 的部分 ----
    lines.append("## 输出格式")
    if style == STYLE_BOTH:
        lines.append(f"同时输出两份，依次是：{STYLE_LABEL[STYLE_JUBENTI]}、{STYLE_LABEL[STYLE_WENXUE]}。")
        lines.append("两份之间用一行 `---` 分隔。")
        lines.append("")
    lines.append(f"本次要求的格式是「{STYLE_LABEL.get(style, STYLE_LABEL[STYLE_JUBENTI])}」。")

    if style in (STYLE_JUBENTI, STYLE_BOTH):
        lines.append("")
        lines.append("剧本体格式（严格遵守）：")
        lines.append("```")
        lines.append("第X集")
        lines.append("X-1 地点 时间 内/外← 时间或地点一变即新建一场")
        lines.append("出场人物：A、B、C")
        lines.append("△ 动作/镜头描述（以 △ 开头）")
        lines.append("角色名（语气）：台词")
        lines.append("角色名OS：独白")
        lines.append("角色名（VO）：画外")
        lines.append("```")
        lines.append("")
        lines.append("剧本体补充要求：")
        lines.append("- 场次编号连续递增，场次头格式统一为 `场号 地点 时间 内/外`。")
        lines.append("- 动作行一律以 △ 开头，写画面里真实发生的事，不要写心理活动。")
        lines.append("- 台词行格式 `角色名（语气）：台词`，语气只在必要时标注。")

    if style == STYLE_WENXUE:
        lines.append("")
        lines.append("文学剧本格式：")
        lines.append("- 用连贯叙述写出画面与人物动作，可分段，保留必要的场景切换标注。")
        lines.append("- 对白直接写在叙述流中，用引号或独立成行，标明说话人。")
        lines.append("- 同样遵守下方的逐字原则与事实纪律。")

    # ---- 硬纪律：这几条是从 SKILL.md 逐字继承的，不能丢 ----
    lines.append("")
    lines.append("## 硬性纪律（违反即为错误产出）")
    if has_srt or manual:
        lines.append("1. 逐字原则：对白必须与台词原文完全一致，禁止增删改字、禁止润色、"
                     "禁止把口语改成书面语。台词文本是你的权威台词源，画面只用来补充动作和场景信息。")
    else:
        lines.append("1. 台词原则：对白尽量贴近抽帧中读到的字幕文字（部分画面有烧录字幕），"
                     "但字幕可能有识别错误，请结合上下文订正明显不通的字词，不要生造对白。")
    lines.append("2. 事实纪律：人物名、地名、身份、职业、亲属关系必须以字幕和画面证据为准。"
                 "没有证据就留空，不要脑补，不要套用常见短剧套路填坑。")
    lines.append("3. 禁止AI 腔：不要写「他的眼神中闪过一丝复杂」「空气仿佛凝固了」"
                 "这类空洞的套话。写具体的动作、具体的表情、具体的空间关系。")
    lines.append("4. 分场依据：按真实的地点或时间变化切分场次，不要按时间平均切。")
    lines.append("5. 不写集尾钩子之外的内容：你只还原这一段，不要为「下集预告」编造剧情。")
    if segment_count:
        lines.append(f"6. 本段共 {segment_count} 个分场，每场都要有内容，不要留空场。")
    lines.append("")

    # ---- 视听要求：来自用户一贯的镜头语言偏好 ----
    lines.append("## 视听要求")
    lines.append("- 动作描述要体现镜头感：谁在画面前景、谁在中景、镜头是俯拍还是平视、有没有推拉摇移。")
    lines.append("- 关键情绪转折点用 △ 单独成行写清楚，这是短剧的戏眼所在。")
    lines.append("- 场景切换用空行或场次头分隔，不要把多场混在一段里。")
    lines.append("")

    if extra_notes.strip():
        lines.append("## 额外要求")
        lines.append(extra_notes.strip())
        lines.append("")

    lines.append("## 返回格式")
    lines.append("直接输出剧本正文，不要输出任何解释性说明、不要用 markdown 代码块包裹整篇、"
                 "不要在开头或结尾写「以下是还原的剧本」这类话。")
    lines.append("场次标题用清晰的分隔（每行以 `---` 分隔各场），方便后续程序切分。")
    return "\n".join(lines)


def build_merge_prompt(style: str = STYLE_JUBENTI) -> str:
    """合并提示：把多段分场稿拼成整集剧本时用。"""
    label = STYLE_LABEL.get(style, STYLE_LABEL[STYLE_JUBENTI])
    return (
        "你拿到了同一集短剧的分段剧本草稿（按时间顺序排列）。\n"
        "请合并成一份完整、连贯的剧本成稿。\n"
        f"格式要求：{label}。\n"
        "合并时必须做到：\n"
        "1. 场次重新连续编号，不要出现重复或跳号。\n"
        "2. 场次头格式统一为 `场号 地点 时间 内/外`。\n"
        "3. 台词逐字保留，不改字、不润色、不合并不同人物的台词。\n"
        "4. 相邻两场之间如果地点或时间实际连续，合并成同一场；确实变了才新建场。\n"
        "5. 删除分段时产生的重复过渡句，只保留信息量高的一次。\n"
        "6. 保持时间顺序，不要重排。\n"
        "直接输出合并后的剧本正文，不要加任何说明文字。"
    )