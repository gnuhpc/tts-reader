import { describe, it, expect } from "vitest";
import { cleanMarkdownWithOffsets } from "../src/text/markdownCleaner";

describe("cleanMarkdownWithOffsets", () => {
  it("strips frontmatter, fenced code blocks, wikilinks, links, and emphasis while mapping exact source offsets", () => {
    const raw = [
      "---",
      "title: 测试文档",
      "tags: [tts, obsidian]",
      "---",
      "",
      "# 标题一",
      "",
      "这是 **加粗文本** 和 [[内部笔记|显示别名]] 以及 [外部链接](https://example.com)。",
      "",
      "```ts",
      "const hidden = 42;",
      "```",
      "",
      "> [!note] 提示标题",
      "> 正文段落[^1]，访问 https://example.org/test 了解更多。",
    ].join("\n");

    const res = cleanMarkdownWithOffsets(raw);

    expect(res.cleanText).not.toContain("title: 测试文档");
    expect(res.cleanText).not.toContain("const hidden");
    expect(res.cleanText).not.toContain("https://example.com");
    expect(res.cleanText).not.toContain("https://example.org");
    expect(res.cleanText).not.toContain("[^1]");
    expect(res.cleanText).toContain("标题一");
    expect(res.cleanText).toContain("加粗文本");
    expect(res.cleanText).toContain("显示别名");
    expect(res.cleanText).toContain("外部链接");
    expect(res.cleanText).toContain("提示标题");
    expect(res.cleanText).toContain("正文段落");

    // Verify exact offset mapping for words after stripped syntax
    for (const target of ["标题一", "加粗文本", "显示别名", "外部链接", "正文段落"]) {
      const cleanIdx = res.cleanText.indexOf(target);
      expect(cleanIdx).toBeGreaterThanOrEqual(0);
      const mapped = res.mapCleanRange(cleanIdx, cleanIdx + target.length);
      expect(raw.slice(mapped.start, mapped.end)).toBe(target);
    }
  });

  it("maps source cursor offset back to cleaned text index", () => {
    const raw = "# Heading\n\nFirst sentence. Second sentence.";
    const res = cleanMarkdownWithOffsets(raw);
    const secondSourceIdx = raw.indexOf("Second");
    const cleanIdx = res.mapSourceOffsetToClean(secondSourceIdx);
    expect(res.cleanText.slice(cleanIdx, cleanIdx + 6)).toBe("Second");
  });

  it("never leaks Markdown/Obsidian syntax tokens (comments, emphasis, tags, block IDs, ref links, escapes)", () => {
    const raw = [
      "## 二级标题 ##",
      "%%这是一段隐藏的 Obsidian 注释%%",
      "这是 ***粗斜体***、_英文斜体_、*中文斜体*、~~删除线~~、==高亮词== 与 snake_case 标识符。",
      "参考 [论文标题][ref1] 和 <https://example.com/auto> 以及 \\*转义星号\\* &nbsp; #AI/大模型 ^block-42",
      "> > - [x] 嵌套任务条目",
      "---",
      "[ref1]: https://example.com/ref \"Reference\"",
    ].join("\n");

    const res = cleanMarkdownWithOffsets(raw);

    expect(res.cleanText).not.toContain("隐藏的 Obsidian 注释");
    expect(res.cleanText).not.toContain("##");
    expect(res.cleanText).not.toContain("*");
    expect(res.cleanText).not.toContain("~~");
    expect(res.cleanText).not.toContain("==");
    expect(res.cleanText).not.toContain("#");
    expect(res.cleanText).not.toContain("^block-42");
    expect(res.cleanText).not.toContain("[ref1]");
    expect(res.cleanText).not.toContain("https://");
    expect(res.cleanText).not.toContain("&nbsp;");
    expect(res.cleanText).not.toContain("- [x]");
    expect(res.cleanText).not.toContain(">");
    expect(res.cleanText).not.toContain("\\");

    expect(res.cleanText).toContain("二级标题");
    expect(res.cleanText).toContain("粗斜体");
    expect(res.cleanText).toContain("英文斜体");
    expect(res.cleanText).toContain("中文斜体");
    expect(res.cleanText).toContain("snake_case");
    expect(res.cleanText).toContain("论文标题");
    expect(res.cleanText).toContain("转义星号");
    expect(res.cleanText).toContain("嵌套任务条目");

    for (const token of ["二级标题", "粗斜体", "中文斜体", "论文标题", "嵌套任务条目"]) {
      const idx = res.cleanText.indexOf(token);
      const mapped = res.mapCleanRange(idx, idx + token.length);
      expect(raw.slice(mapped.start, mapped.end)).toBe(token);
    }
  });
});
