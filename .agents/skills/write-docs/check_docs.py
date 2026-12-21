"""Check the links and tables of contents of all Markdown files. `--fix` writes the tables of contents."""

from __future__ import annotations

import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[3]
FENCE = re.compile(r"^(\s*)```.*?^\s*```", re.MULTILINE | re.DOTALL)
TOC = re.compile(r"^<!-- TOC -->$.*?^<!-- /TOC -->$", re.MULTILINE | re.DOTALL)
HEADING = re.compile(r"^(#{1,6}) (.+)$", re.MULTILINE)
INLINE_CODE = re.compile(r"`[^`\n]*`")
LINK = re.compile(r"\]\(<?([^)>\s]+)>?\)")
TOC_FROM_HEADINGS = 4


def headings(text: str) -> list[tuple[int, str, str]]:
    seen: Counter[str] = Counter()
    result = []
    for match in HEADING.finditer(FENCE.sub("", text)):
        title = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", match[2].strip())
        # The anchors GitHub generates.
        anchor = re.sub(r"[^\w\- ]", "", title.lower()).replace(" ", "-")
        count = seen[anchor]
        seen[anchor] += 1
        result.append((len(match[1]), title, f"{anchor}-{count}" if count else anchor))
    return result


def table_of_contents(text: str) -> str:
    entries = [f"{'  ' * (level - 2)}- [{title}](#{anchor})" for level, title, anchor in headings(text) if 2 <= level <= 4]
    return "<!-- TOC -->\n\n" + "\n".join(entries) + "\n\n<!-- /TOC -->"


def main() -> int:
    fix = "--fix" in sys.argv[1:]
    listed = subprocess.run(["git", "ls-files", "--cached", "--others", "--exclude-standard", "*.md"], cwd=REPOSITORY, capture_output=True, text=True, check=True).stdout.split("\n")
    files = [path for name in listed if name and (path := REPOSITORY / name).is_file()]
    problems = []
    for path in files:
        text = path.read_text(encoding="utf-8")
        name = path.relative_to(REPOSITORY)
        if TOC.search(text):
            toc = table_of_contents(text)
            updated = TOC.sub(lambda _, toc=toc: toc, text, count=1)
            if updated != text and fix:
                path.write_text(updated, encoding="utf-8")
            elif updated != text:
                problems.append(f"{name}: outdated table of contents, run with --fix")
        elif path.parent.is_relative_to(REPOSITORY / "docs") and sum(level == 2 for level, _, _ in headings(text)) >= TOC_FROM_HEADINGS:
            problems.append(f"{name}: no table of contents")
        if "\u2014" in text:
            problems.append(f"{name}: em dash")
    anchors = {path: {anchor for _, _, anchor in headings(path.read_text(encoding="utf-8"))} for path in files}
    for path in files:
        for link in LINK.findall(INLINE_CODE.sub("", FENCE.sub("", path.read_text(encoding="utf-8")))):
            if re.match(r"[a-z]+:", link):
                continue
            target_name, _, anchor = link.partition("#")
            target = (path.parent / target_name).resolve() if target_name else path
            if not target.exists() or (anchor and target in anchors and anchor not in anchors[target]):
                problems.append(f"{path.relative_to(REPOSITORY)}: broken link {link}")
    print("\n".join(problems) or "All links and tables of contents are correct.")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
