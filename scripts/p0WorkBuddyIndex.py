#!/usr/bin/env python3
"""生成仅供 AgentBay 隔离验收的最小 WorkBuddy workbuddy.db（非原生客户端整库）。
用法：python scripts/p0WorkBuddyIndex.py SOURCE_DB RESTORED_WORKBUDDY_ROOT
只读 SQLite URI 打开明确指定的源库，仅取恢复目录 projects/*/*.jsonl 同名 id 的非删除
sessions 行，按白名单列 id/title/custom_title/cwd/created_at/updated_at/last_activity_at
写入 RESTORED_WORKBUDDY_ROOT/workbuddy.db；非原生整库，禁止覆盖，拒绝真实活动目录与链接。
"""
from __future__ import annotations
import argparse, json, os, sqlite3, stat, sys
from contextlib import closing
from pathlib import Path
COLUMNS = ("id", "title", "custom_title", "cwd", "created_at", "updated_at", "last_activity_at")
def is_link(path: Path) -> bool:
    st = os.lstat(path)
    return stat.S_ISLNK(st.st_mode) or bool(int(getattr(st, "st_file_attributes", 0)) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400))
def check_plain(path: Path, label: str, want_dir: bool) -> Path:
    absolute, live = Path(os.path.abspath(str(path))), os.path.normcase(os.path.abspath(str(Path.home() / ".workbuddy")))
    try: live_hit = os.path.commonpath([os.path.normcase(str(absolute)), live]) == live
    except ValueError: live_hit = False
    if live_hit: raise RuntimeError(f"{label}拒绝真实活动 WorkBuddy 目录：{absolute}")
    if os.path.dirname(str(absolute)) == str(absolute): raise RuntimeError(f"{label}不能是文件系统根目录")
    current = Path(absolute.anchor)
    for part in absolute.parts[1:]:
        current = current / part
        if not os.path.lexists(current) or is_link(current): raise RuntimeError(f"{label}路径不存在或为链接/junction：{current}")
    if not (stat.S_ISDIR if want_dir else stat.S_ISREG)(os.lstat(absolute).st_mode): raise RuntimeError(f"{label}类型不符：{absolute}")
    return absolute
def collect_ids(root: Path) -> set[str]:
    projects = root / "projects"
    if not os.path.lexists(projects) or is_link(projects) or not stat.S_ISDIR(os.lstat(projects).st_mode): raise RuntimeError("恢复目录缺少普通 projects 目录")
    paths = [Path(folder) / name for folder, dirs, files in os.walk(projects, followlinks=False) for name in dirs + files]
    if any(is_link(p) for p in paths): raise RuntimeError("恢复目录拒绝链接或 junction")
    ids = {p.stem for p in paths if len(p.relative_to(projects).parts) == 2 and p.suffix.lower() == ".jsonl" and stat.S_ISREG(os.lstat(p).st_mode)}
    if not ids: raise RuntimeError("恢复目录 projects/*/*.jsonl 中未找到会话 id")
    return ids
def read_rows(source_db: Path, ids: set[str]) -> list[tuple]:
    con = sqlite3.connect(source_db.as_uri() + "?mode=ro", uri=True)
    try:
        columns = {row[1] for row in con.execute("PRAGMA table_info(sessions)")}
        if "id" not in columns: raise RuntimeError("源数据库缺少 sessions(id) 表")
        present = [name for name in COLUMNS if name in columns]
        where = " WHERE coalesce(deleted_at,0)<=0" if "deleted_at" in columns else ""
        rows = con.execute(f"SELECT {', '.join(present)} FROM sessions{where}").fetchall()
        return [tuple(row[present.index(n)] if n in present else None for n in COLUMNS) for row in rows if str(row[0]) in ids]
    finally:
        con.close()
def write_db(root: Path, rows: list[tuple]) -> Path:
    for suffix in ("-wal", "-shm", "-journal"):
        if os.path.lexists(root / f"workbuddy.db{suffix}"): raise RuntimeError(f"检测到活动数据库附带文件：workbuddy.db{suffix}")
    target = root / "workbuddy.db"
    try: os.close(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600))
    except OSError as exc: raise RuntimeError(f"目标无法独占创建（已存在或不可写），拒绝覆盖：{target}（{exc}）") from exc
    try:
        with closing(sqlite3.connect(str(target))) as con, con:
            con.execute("CREATE TABLE sessions (" + ", ".join("id TEXT PRIMARY KEY" if n == "id" else f"{n} TEXT" for n in COLUMNS) + ")")
            con.executemany(f"INSERT INTO sessions ({', '.join(COLUMNS)}) VALUES ({', '.join('?' for _ in COLUMNS)})", rows)
    except BaseException:
        if os.path.lexists(target): os.unlink(target)
        raise
    return target
def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成仅供 AgentBay 隔离验收的最小 WorkBuddy workbuddy.db（非原生客户端整库）"); parser.add_argument("source_db"); parser.add_argument("restored_workbuddy_root")
    args = parser.parse_args(argv)
    try:
        source = check_plain(Path(args.source_db), "源 WorkBuddy 数据库", False)
        root = check_plain(Path(args.restored_workbuddy_root), "恢复 WorkBuddy 根目录", True)
        ids = collect_ids(root); rows = read_rows(source, ids)
        if not rows: raise RuntimeError("源数据库中没有与恢复会话匹配的非删除 sessions 行")
        target = write_db(root, rows)
        print(json.dumps({"ok": True, "output": str(target), "restoredSessionFiles": len(ids), "sessions": len(rows), "columns": list(COLUMNS), "note": "仅供 AgentBay 隔离验收的最小 sessions 索引，非 WorkBuddy 原生客户端整库"}, ensure_ascii=False, indent=2))
        return 0
    except (RuntimeError, sqlite3.Error, OSError) as exc:
        print(f"错误: {exc}", file=sys.stderr); return 2
if __name__ == "__main__":
    raise SystemExit(main())
