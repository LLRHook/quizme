"""Package only the extension runtime and a separate offline deck reader."""
from __future__ import annotations

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
FILES = [
    "manifest.json",
    "background/worker.js", "background/background.js",
    "content/content.js",
    "icons/icon16.png", "icons/icon48.png", "icons/icon128.png",
    "lib/llm.js",
    "options/options.html", "options/options.css", "options/options.js",
    "popup/popup.html", "popup/popup.css", "popup/popup.js",
    "review/index.html", "review/review.css", "review/app.js", "review/core.js",
    "review/reader.js", "review/shelf.js",
]


def offline_page() -> str:
    folder = ROOT / "review"

    def read(name: str) -> str:
        return (folder / name).read_text(encoding="utf-8")

    html = read("index.html")
    policy = (
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
        "worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'"
    )
    html = html.replace("<head>", f'<head>\n  <meta http-equiv="Content-Security-Policy" content="{policy}">')
    html = html.replace('<link rel="stylesheet" href="review.css">', "<style>\n" + read("review.css") + "</style>")
    scripts = []
    for name in ("core", "reader", "shelf", "app"):
        attrs = ' id="review-core"' if name == "core" else ""
        if name == "reader":
            attrs = ' id="reader-source" type="text/plain"'
        else:
            tag = f'<script{attrs} defer src="{name}.js"></script>'
            if tag not in html:
                raise ValueError(f"Missing script marker for {name}")
            html = html.replace(tag, "")
        source = read(name + ".js")
        if "</script" in source.lower():
            raise ValueError(f"Unexpected script terminator in {name}")
        scripts.append(f"<script{attrs}>\n{source}</script>")
    if " src=" in html or "<link " in html:
        raise ValueError("Unexpected external asset in offline page")
    return html.replace("</body>", "\n".join(scripts) + "\n</body>")


def main() -> None:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    if manifest["manifest_version"] != 3:
        raise ValueError("Expected a Manifest V3 extension")
    page = offline_page()
    DIST.mkdir(exist_ok=True)
    path = DIST / "quizme-chrome.zip"
    with ZipFile(path, "w") as bundle:
        for name in FILES:
            file = ROOT / name
            content = file.read_bytes() if file.suffix == ".png" else file.read_text(encoding="utf-8").encode()
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            bundle.writestr(info, content, compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(path) as bundle:
        if bundle.testzip() is not None or bundle.namelist() != FILES:
            raise ValueError("Extension ZIP did not verify")
    (DIST / "quizme-review.html").write_text(page, encoding="utf-8", newline="\n")
    print(f"QuizMe {manifest['version']} · {len(FILES)} files · {path.stat().st_size} bytes zipped")
    print(f"Portable review · {len(page.encode())} bytes")


if __name__ == "__main__":
    main()
