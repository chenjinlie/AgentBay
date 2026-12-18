#!/usr/bin/env python3
"""P0 前端规模验证。仓库根运行：python scripts/p0Page.py"""

import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
TITLE = "合成会话-2999"
SESSIONS, FILES = 3000, 20000
MAX_SCAN_S, MAX_SEARCH_S = 120.0, 5.0

FIXTURE_JS = r"""
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { AgentBayLedger } = await import(
  pathToFileURL(path.join(process.cwd(), 'packages/core/dist/index.js')).href);
const home = process.env.USERPROFILE || process.env.HOME;
const projects = Array.from({ length: 4 }, (_, i) =>
  path.join(home, 'projects', `Project-${String(i + 1).padStart(2, '0')}`));
for (const dir of projects) await mkdir(dir, { recursive: true });
const sessions = path.join(home, '.codex', 'sessions');
await mkdir(sessions, { recursive: true });

async function batch(total, run) {
  for (let start = 0; start < total; start += 128) {
    await Promise.all(Array.from({ length: Math.min(128, total - start) },
      (_, offset) => run(start + offset)));
  }
}

for (let p = 0; p < projects.length; p++) {
  await batch(5000, i => writeFile(
    path.join(projects[p], `p0-doc-${p}-${String(i).padStart(4, '0')}.md`),
    `synthetic project ${p} file ${i}\n`));
}

const ledger = new AgentBayLedger(path.join(home, '.agentbay', 'agentbay.sqlite'));
try {
  for (let p = 0; p < projects.length; p++)
    ledger.addScanDir(projects[p], `Project-${String(p + 1).padStart(2, '0')}`);
} finally {
  ledger.close();
}

await batch(3000, i => {
  const id = `s${String(i).padStart(4, '0')}`;
  const rows = [
    { type: 'session_meta', payload: {
      id, cwd: projects[0], timestamp: '2026-01-01T00:00:00.000Z', title: `合成会话-${i}` } },
    { type: 'response_item', payload: { type: 'message', role: 'user',
      content: [{ type: 'input_text', text: `合成问题-${i}` }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `合成回答-${i}` }] } },
  ];
  return writeFile(path.join(sessions, id + '.jsonl'),
    rows.map(row => JSON.stringify(row)).join('\n') + '\n');
});
"""


def isolated_env(home: Path) -> dict[str, str]:
    env = os.environ.copy()
    for key in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMP", "TEMP",
                "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"):
        env[key] = str(home)
    return env


def ensure_build(env: dict[str, str]) -> None:
    if ((ROOT / "packages/web/dist/cli.js").is_file()
            and (ROOT / "packages/core/dist/index.js").is_file()):
        return
    cmd = (["cmd.exe", "/d", "/c", "npm run build"] if os.name == "nt"
           else [shutil.which("npm") or "npm", "run", "build"])
    subprocess.run(cmd, cwd=ROOT, env=env, check=True)


def make_fixture(node: str, env: dict[str, str]) -> None:
    res = subprocess.run(
        [node, "--input-type=module", "-e", FIXTURE_JS], cwd=ROOT, env=env,
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
    if res.returncode != 0:
        raise RuntimeError("合成数据失败: " + (res.stderr or res.stdout))


def start_server(node: str, env: dict[str, str]):
    proc = subprocess.Popen(
        [node, str(ROOT / "packages/web/dist/cli.js")], cwd=ROOT,
        env={**env, "PORT": "0"}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace", bufsize=1)
    lines: list[str] = []
    threading.Thread(target=lambda: [lines.append(line) for line in proc.stdout],
                     daemon=True).start()
    deadline = time.time() + 30
    url = None
    while time.time() < deadline:
        for line in list(lines):
            match = re.search(r"http://127\.0\.0\.1:\d+/\?token=[0-9a-f]+", line)
            if match:
                url = match.group(0)
                break
        if url:
            break
        if proc.poll() is not None:
            raise RuntimeError("服务启动失败: " + "".join(list(lines)).strip())
        time.sleep(0.1)
    if not url:
        raise RuntimeError("等待服务启动超时: " + "".join(list(lines)).strip())
    return proc, url


def stop_server(proc) -> None:
    if not proc:
        return
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(15)
    if proc.stdout:
        proc.stdout.close()


def run_page(url: str, proc, home: Path) -> None:
    base = re.match(r"(http://127\.0\.0\.1:\d+)", url).group(1)
    errors: list[str] = []
    external: list[str] = []

    def check_clean() -> None:
        if proc.poll() is not None:
            raise AssertionError("本地服务进程提前退出")
        if errors:
            raise AssertionError("页面异常: " + " | ".join(errors[:5]))
        if external:
            raise AssertionError("检测到外部请求: " + " | ".join(external[:5]))

    with sync_playwright() as p:
        context = p.chromium.launch_persistent_context(
            user_data_dir=str(home / "edge"), channel="msedge", headless=True,
            viewport={"width": 1440, "height": 900},
            args=["--disable-background-networking", "--disable-component-update",
                  "--disable-sync", "--no-first-run",
                  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
        try:
            def route_request(route):
                target = route.request.url
                if (target == base or target.startswith(base + "/")
                        or target.startswith(("data:", "blob:"))):
                    route.continue_()
                else:
                    external.append(target)
                    route.abort()

            context.route("**/*", route_request)
            page = context.new_page()
            page.on("pageerror", lambda err: errors.append("pageerror: " + str(err)))
            page.on("console", lambda msg: errors.append("console: " + msg.text)
                    if msg.type == "error" else None)
            page.on("crash", lambda *_: errors.append("page crash"))

            page.goto(url, wait_until="domcontentloaded", timeout=60000)
            save = page.get_by_role("button", name="保存范围并扫描", exact=True)
            save.wait_for(state="visible", timeout=60000)
            page.wait_for_load_state("networkidle", timeout=30000)
            with page.expect_navigation(wait_until="domcontentloaded", timeout=30000):
                save.click()

            t_scan = time.perf_counter()
            page.wait_for_function(
                """(expected) => {
                  const summary = document.getElementById('summary')?.textContent || '';
                  const done = summary.startsWith('已扫描 ' + expected + ' 个文件')
                    && document.getElementById('progress')?.hidden === true;
                  return done || summary === '扫描未完成' || (summary.startsWith('已扫描 ') && document.getElementById('progress')?.hidden === true);
                }""", arg=SESSIONS + FILES,
                timeout=int(MAX_SCAN_S * 1000))
            scan_s = time.perf_counter() - t_scan
            summary = page.locator("#summary").inner_text()
            if "扫描未完成" in summary:
                raise AssertionError("扫描失败: " + page.locator("#content").inner_text())
            if f"已扫描 {SESSIONS + FILES} 个文件" not in summary:
                raise AssertionError("扫描数量不符: " + summary)
            if scan_s > MAX_SCAN_S:
                raise AssertionError(f"扫描耗时过长: {scan_s:.3f}s")

            page.locator("#modes button", has_text="对话管理").click()
            page.wait_for_function(
                "() => (document.getElementById('summary')?.textContent || '')"
                ".startsWith('3000 条匹配对话')", timeout=30000)
            if page.locator("#title").inner_text().strip() != "对话管理":
                raise AssertionError("未进入对话管理")

            side = page.locator("#scopes button")
            assert side.count() == 82, side.count()
            page.locator("#scopes button",has_text="加载更多对话").click()
            assert side.count() == 162, side.count()
            search = page.locator("#search")
            t_search = time.perf_counter()
            search.fill(TITLE)
            page.wait_for_function(
                """(title) => {
                  const summary = document.getElementById('summary')?.textContent || '';
                  if (!summary.startsWith('1 条匹配对话')) return false;
                  return [...document.querySelectorAll('#content .row strong')]
                    .some(node => node.textContent.trim() === title);
                }""", arg=TITLE, timeout=15000)
            search_s = time.perf_counter() - t_search
            rows = page.locator("#content .row")
            if rows.count() != 1:
                raise AssertionError(f"命中行数不符: {rows.count()}")
            hit = rows.first.locator("strong").inner_text().strip()
            if hit != TITLE or "1 条匹配对话" not in page.locator("#summary").inner_text():
                raise AssertionError("搜索命中不符: " + hit)
            if search_s > MAX_SEARCH_S:
                raise AssertionError(f"搜索耗时过长: {search_s:.3f}s")

            check_clean()
            print(f"P0 page OK: sessions={SESSIONS} files={FILES} "
                  f"scan={scan_s:.3f}s search={search_s:.3f}s hit=1")
        finally:
            context.close()


def main() -> None:
    node = shutil.which("node")
    if not node:
        raise RuntimeError("未找到 node")
    home = Path(tempfile.mkdtemp(prefix="agentbay-p0-page-")).resolve()
    env = isolated_env(home)
    proc = None
    try:
        ensure_build(env)
        make_fixture(node, env)
        proc, url = start_server(node, env)
        run_page(url, proc, home)
    finally:
        stop_server(proc)
        shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    main()
