"""Render PNG app icons from the SVG masters with headless Chromium (Playwright).

usage: python3 icons/render_icons.py
"""
from pathlib import Path
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
JOBS = [
    ("icon.svg", "icon-512.png", 512),
    ("icon.svg", "icon-192.png", 192),
    ("icon.svg", "apple-touch-icon.png", 180),
    ("icon.svg", "favicon-32.png", 32),
    ("icon-maskable.svg", "icon-maskable-512.png", 512),
]


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for svg_name, png_name, size in JOBS:
            svg = (HERE / svg_name).read_text(encoding="utf-8")
            html = (
                "<!doctype html><html><head><style>"
                "html,body{margin:0;padding:0;background:transparent;overflow:hidden}"
                f"svg{{display:block;width:{size}px;height:{size}px}}"
                "</style></head><body>" + svg + "</body></html>"
            )
            page = browser.new_page(viewport={"width": size, "height": size}, device_scale_factor=1)
            page.set_content(html)
            page.wait_for_timeout(120)
            page.screenshot(path=str(HERE / png_name), omit_background=True)
            page.close()
            print("rendered", png_name, size)
        browser.close()


if __name__ == "__main__":
    main()
