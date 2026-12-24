#!/usr/bin/env python3
"""三端原生离线会话快照（仅命令行，不访问真实默认目录）。

    python scripts/p0NativeSnapshot.py
    python scripts/p0NativeSnapshot.py copy --codex-root PATH \
        --workbuddy-root PATH --antigravity-root PATH --target NEW_OR_EMPTY_DIR
    python scripts/p0NativeSnapshot.py verify --manifest MANIFEST [--copy-root DIR]

只复制白名单会话文件、原始索引和指定 SQLite 库；库以只读连接 backup 到新文件并核对
integrity_check。目标原目录布局为 <target>/<toolId>/<source-relative-path>。
本工具只做离线字节快照，不接管活动目录，不验证客户端加载、重启或原生写入验收。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import tempfile
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Set, Tuple

TOOLS = ("antigravity", "codex", "workbuddy")
MANIFEST_DIR = ".agentbay"
MANIFEST_NAME = "native-snapshot-manifest.json"
MANIFEST_KIND = "agentbay-p0-native-snapshot"
MANIFEST_VERSION = 1

MAX_PLAIN_BYTES = 256 * 1024 * 1024
MAX_DB_BYTES = 1024 * 1024 * 1024
MAX_MANIFEST_BYTES = 32 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024
FILE_ATTRIBUTE_REPARSE_POINT = 0x400
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
UUID_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I
)
SENSITIVE_SESSION_RE = re.compile(
    r"(?:^|[._-])(?:secrets?|tokens?|credentials?|passwords?|passwd|auth|accounts?|"
    r"settings?|configs?|mcp|cookies?|providers?|plugins?|skills?|memories|memory|"
    r"api[_-]?keys?|private[_-]?keys?)(?:[._-]|$)|"
    r"\.(?:key|pem|p12|pfx)$",
    re.I,
)
DB_SIDECARS = ("-wal", "-shm", "-journal")
KINDS = {"sqlite", "session", "index", "annotation", "transcript"}

BOUNDARIES = [
    "仅使用显式 --*-root 来源目录；不推断、不访问家目录默认真实数据目录。",
    "只复制会话文本、原始索引及白名单数据库；不复制账号、令牌、设置、MCP、"
    "记忆、插件技能、附件、缓存日志或范围外文件。",
    "WorkBuddy 仅接受显式离线的纯会话 workbuddy.db：必须含 sessions，只允许已知"
    "会话关联表；未知或敏感表拒绝。整库通过只读 SQLite backup 保留全部 sessions"
    "及关联记录。",
    "Codex 保留 sessions/archived_sessions/*.jsonl、session_index.jsonl、"
    "state_5.sqlite；Antigravity 保留 conversation_summaries.db、"
    "conversations/*.db、annotations/**/*.pbtxt 与 brain transcript。",
    "来源中的符号链接、junction、重解析点及 SQLite 附带文件拒绝；复制前后核对来源"
    "指纹，发现新增、删除、改写或动态变化即中止并清理本次新建目标。",
    "目标必须不存在或为空，所有目标文件和清单独占创建；SHA-256 清单覆盖快照全部"
    "文件，verify 拒绝缺失、篡改、链接及范围外条目。",
    "不写回原工具，不验证客户端加载、重启或原生写回；结果不是客户端验收。",
]


class NativeSnapshotError(RuntimeError):
    """拒绝或中断原生离线快照时抛出的可读错误。"""


@dataclass(frozen=True)
class Source:
    tool_id: str
    rel: str
    path: Path
    stat: os.stat_result
    kind: str
    session_id: Optional[str]


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def mtime_iso(mtime_ns: int) -> str:
    return (
        datetime.fromtimestamp(mtime_ns / 1_000_000_000, timezone.utc)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )


def abs_path(value: object) -> Path:
    return Path(os.path.abspath(str(value)))


def lstat_or_none(path: Path) -> Optional[os.stat_result]:
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise NativeSnapshotError(f"无法检查路径：{path}（{exc}）") from exc


def is_reparse(st: os.stat_result) -> bool:
    return stat.S_ISLNK(st.st_mode) or bool(
        int(getattr(st, "st_file_attributes", 0)) & FILE_ATTRIBUTE_REPARSE_POINT
    )


def identity(st: os.stat_result) -> Tuple[int, int, int, int, int, int]:
    tail = (
        int(getattr(st, "st_birthtime_ns", 0))
        if os.name == "nt"
        else int(getattr(st, "st_ctime_ns", 0))
    )
    return (
        int(getattr(st, "st_dev", 0)),
        int(getattr(st, "st_ino", 0)),
        int(st.st_size),
        int(getattr(st, "st_nlink", 1)),
        int(st.st_mtime_ns),
        tail,
    )


def is_filesystem_root(path: Path) -> bool:
    absolute = os.path.abspath(str(path))
    return os.path.dirname(absolute) == absolute


def is_unc(path: Path) -> bool:
    text = str(path)
    return os.name == "nt" and (text.startswith("\\\\") or text.startswith("//"))


def is_within(child: Path, parent: Path) -> bool:
    child_key = os.path.normcase(os.path.abspath(str(child)))
    parent_key = os.path.normcase(os.path.abspath(str(parent)))
    try:
        return os.path.commonpath([child_key, parent_key]) == parent_key
    except ValueError:
        return False


def assert_no_reparse_chain(path: Path, label: str) -> None:
    absolute = abs_path(path)
    if is_unc(absolute):
        raise NativeSnapshotError(f"{label}拒绝 UNC/共享路径：{absolute}")
    current = Path(absolute.anchor)
    for part in absolute.parts[1:]:
        current = current / part
        st = lstat_or_none(current)
        if st is None:
            break
        if is_reparse(st):
            raise NativeSnapshotError(f"{label}拒绝链接、junction 或重解析点：{current}")


def assert_not_protected_destination(path: Path) -> None:
    text = os.path.normcase(os.path.abspath(str(path))).replace("\\", "/")
    patterns = (
        r"(?:^|/)\.codex(?:/|$)",
        r"(?:^|/)\.workbuddy(?:/|$)",
        r"(?:^|/)\.gemini/antigravity(?:/|$)",
        r"(?:^|/)\.agentbay(?:/|$)",
        r"(?:^|/)\.sandbox-secrets(?:/|$)",
    )
    for pattern in patterns:
        if re.search(pattern, text):
            raise NativeSnapshotError(f"目标位于受保护的工具/密钥目录：{path}")


def validate_relative_path(value: object) -> str:
    if not isinstance(value, str) or not value or value != value.strip():
        raise NativeSnapshotError("相对路径为空或首尾含空白")
    if "\\" in value:
        raise NativeSnapshotError(f"相对路径必须使用 /：{value!r}")
    if value.startswith("/") or re.match(r"^[A-Za-z]:", value):
        raise NativeSnapshotError(f"拒绝绝对路径：{value!r}")
    for part in value.split("/"):
        if not part or part in (".", ".."):
            raise NativeSnapshotError(f"相对路径含无效片段：{value!r}")
        if ":" in part or part.endswith((" ", ".")):
            raise NativeSnapshotError(f"相对路径片段无效：{value!r}")
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in part):
            raise NativeSnapshotError(f"相对路径含控制字符：{value!r}")
    return value


def join_relative(root: Path, rel: str) -> Path:
    validate_relative_path(rel)
    target = root.joinpath(*rel.split("/"))
    if not is_within(target, root):
        raise NativeSnapshotError(f"路径越出根目录：{rel!r}")
    return target


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical_json_bytes(document: object) -> bytes:
    return (
        json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    ).encode("utf-8")


def plain_file_stat(path: Path, label: str) -> os.stat_result:
    st = lstat_or_none(path)
    if st is None:
        raise NativeSnapshotError(f"{label}不存在：{path.name}")
    if is_reparse(st):
        raise NativeSnapshotError(f"{label}拒绝链接、junction 或重解析点：{path.name}")
    if not stat.S_ISREG(st.st_mode):
        raise NativeSnapshotError(f"{label}不是普通文件：{path.name}")
    if int(getattr(st, "st_nlink", 1)) != 1:
        raise NativeSnapshotError(f"{label}存在额外硬链接：{path.name}")
    return st


def digest_regular(
    path: Path, label: str, max_bytes: int = MAX_PLAIN_BYTES
) -> Tuple[str, os.stat_result]:
    before = plain_file_stat(path, label)
    if before.st_size > max_bytes:
        raise NativeSnapshotError(f"{label}超过大小限制：{path.name}")
    digest = hashlib.sha256()
    total = 0
    try:
        with open(path, "rb") as handle:
            opened = os.fstat(handle.fileno())
            if (
                int(getattr(opened, "st_dev", 0)) != int(getattr(before, "st_dev", 0))
                or int(getattr(opened, "st_ino", 0)) != int(getattr(before, "st_ino", 0))
            ):
                raise NativeSnapshotError(f"{label}在打开时发生变化：{path.name}")
            while True:
                chunk = handle.read(CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise NativeSnapshotError(f"{label}读取时超过大小限制：{path.name}")
                digest.update(chunk)
    except NativeSnapshotError:
        raise
    except OSError as exc:
        raise NativeSnapshotError(f"无法读取{label}：{path.name}（{exc}）") from exc
    after = lstat_or_none(path)
    if after is None or identity(before) != identity(after) or total != before.st_size:
        raise NativeSnapshotError(f"{label}在校验期间发生变化：{path.name}")
    return digest.hexdigest(), before


def unlink_created_file(path: Path) -> None:
    st = lstat_or_none(path)
    if st is None or is_reparse(st) or not stat.S_ISREG(st.st_mode):
        return
    if int(getattr(st, "st_nlink", 1)) != 1:
        return
    try:
        os.unlink(path)
    except OSError:
        pass


def cleanup_created(files: Iterable[Path], dirs: Iterable[Path]) -> None:
    for path in reversed(list(files)):
        unlink_created_file(path)
        for suffix in DB_SIDECARS:
            unlink_created_file(Path(str(path) + suffix))
    for directory in reversed(list(dirs)):
        try:
            os.rmdir(directory)
        except OSError:
            pass


def write_exclusive(path: Path, data: bytes, created_files: List[Path]) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags, 0o600)
    except FileExistsError as exc:
        raise NativeSnapshotError(f"目标已存在，拒绝覆盖：{path.name}") from exc
    except OSError as exc:
        raise NativeSnapshotError(f"无法独占创建目标：{path.name}（{exc}）") from exc
    created = True
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        created_files.append(path)
        created = False
    except Exception:
        if created:
            unlink_created_file(path)
        raise


def ensure_empty_destination(path: Path, label: str) -> List[Path]:
    absolute = abs_path(path)
    if is_filesystem_root(absolute):
        raise NativeSnapshotError(f"{label}不能是文件系统根目录")
    if is_unc(absolute):
        raise NativeSnapshotError(f"{label}拒绝 UNC/共享路径")
    assert_no_reparse_chain(absolute, label)
    assert_not_protected_destination(absolute)
    created: List[Path] = []
    st = lstat_or_none(absolute)
    if st is None:
        current = Path(absolute.anchor)
        try:
            for part in absolute.parts[1:]:
                current = current / part
                cst = lstat_or_none(current)
                if cst is None:
                    made = False
                    try:
                        os.mkdir(current, 0o700)
                        made = True
                    except FileExistsError:
                        pass
                    cst = lstat_or_none(current)
                    if cst is None or is_reparse(cst) or not stat.S_ISDIR(cst.st_mode):
                        raise NativeSnapshotError(f"无法创建{label}：{current}")
                    if made:
                        created.append(current)
                elif is_reparse(cst) or not stat.S_ISDIR(cst.st_mode):
                    raise NativeSnapshotError(f"{label}路径组件不是普通目录：{current}")
        except Exception:
            cleanup_created([], created)
            raise
    else:
        if is_reparse(st) or not stat.S_ISDIR(st.st_mode):
            raise NativeSnapshotError(f"{label}不是普通目录")
        try:
            with os.scandir(absolute) as entries:
                nonempty = any(True for _ in entries)
        except OSError as exc:
            raise NativeSnapshotError(f"无法读取{label}：{exc}") from exc
        if nonempty:
            raise NativeSnapshotError(f"{label}已存在且非空，拒绝覆盖")
    return created


def mkdirs_under(root: Path, parts: Sequence[str], created_dirs: List[Path]) -> None:
    current = root
    for part in parts:
        validate_relative_path(part)
        current = current / part
        if not is_within(current, root):
            raise NativeSnapshotError("目录越出目标根目录")
        st = lstat_or_none(current)
        if st is None:
            try:
                os.mkdir(current, 0o700)
            except FileExistsError:
                pass
            st = lstat_or_none(current)
            if st is None or is_reparse(st) or not stat.S_ISDIR(st.st_mode):
                raise NativeSnapshotError(f"路径组件不是普通目录：{current.name}")
            created_dirs.append(current)
        elif is_reparse(st) or not stat.S_ISDIR(st.st_mode):
            raise NativeSnapshotError(f"路径组件不是普通目录：{current.name}")


def copy_regular_exclusive(
    src: Path, dst: Path, max_bytes: int = MAX_PLAIN_BYTES
) -> Dict[str, object]:
    before = plain_file_stat(src, "来源文件")
    if before.st_size > max_bytes:
        raise NativeSnapshotError(f"来源超过大小限制：{src.name}")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(dst, flags, 0o600)
    except FileExistsError as exc:
        raise NativeSnapshotError(f"目标已存在，拒绝覆盖：{dst.name}") from exc
    except OSError as exc:
        raise NativeSnapshotError(f"无法独占创建目标：{dst.name}（{exc}）") from exc
    created = True
    digest = hashlib.sha256()
    total = 0
    try:
        with os.fdopen(fd, "wb") as out_handle:
            with open(src, "rb") as in_handle:
                opened = os.fstat(in_handle.fileno())
                if (
                    int(getattr(opened, "st_dev", 0)) != int(getattr(before, "st_dev", 0))
                    or int(getattr(opened, "st_ino", 0)) != int(getattr(before, "st_ino", 0))
                ):
                    raise NativeSnapshotError(f"来源在复制前发生变化：{src.name}")
                while True:
                    chunk = in_handle.read(CHUNK_BYTES)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise NativeSnapshotError(f"来源复制时超过大小限制：{src.name}")
                    digest.update(chunk)
                    out_handle.write(chunk)
            out_handle.flush()
            os.fsync(out_handle.fileno())
        after = lstat_or_none(src)
        if after is None or identity(before) != identity(after) or total != before.st_size:
            raise NativeSnapshotError(f"来源在复制期间发生变化：{src.name}")
        source_sha = digest.hexdigest()
        target_sha, target_stat = digest_regular(dst, "目标副本", max_bytes)
        if target_sha != source_sha or int(target_stat.st_size) != total:
            raise NativeSnapshotError(f"目标副本回读校验失败：{dst.name}")
        try:
            os.utime(dst, ns=(before.st_atime_ns, before.st_mtime_ns))
        except OSError:
            pass
        created = False
        return {
            "sha256": target_sha,
            "sizeBytes": total,
            "modifiedAt": mtime_iso(before.st_mtime_ns),
        }
    except Exception:
        if created:
            unlink_created_file(dst)
        raise


def assert_no_sqlite_sidecars(path: Path, label: str) -> None:
    for suffix in DB_SIDECARS:
        sidecar = Path(str(path) + suffix)
        st = lstat_or_none(sidecar)
        if st is not None:
            if is_reparse(st):
                raise NativeSnapshotError(f"{label}附带文件含链接或重解析点：{sidecar.name}")
            raise NativeSnapshotError(
                f"{label}拒绝活动或未脱机的 SQLite 附带文件：{sidecar.name}"
            )


WORKBUDDY_TABLES = {
    "sessions",
    "session",
    "messages",
    "message",
    "projects",
    "project",
    "workspaces",
    "workspace",
    "conversations",
    "conversation",
    "conversation_summaries",
    "titles",
    "title",
    "threads",
    "turns",
    "turn",
    "attachments",
    "attachment",
    "artifacts",
    "artifact",
    "metadata",
}
WORKBUDDY_PREFIXES = (
    "session_",
    "message_",
    "conversation_",
    "project_",
    "workspace_",
    "turn_",
    "attachment_",
    "artifact_",
)
WORKBUDDY_FTS_RE = re.compile(
    r"^(?:sessions|messages|conversations|projects|workspaces)_fts(?:_[a-z0-9_]+)?$",
    re.I,
)
WORKBUDDY_SENSITIVE_TABLE_RE = re.compile(
    r"(?:^|_)(?:auth|tokens?|secrets?|credentials?|passwords?|passwd|api[_-]?keys?|"
    r"private[_-]?keys?|accounts?|users?|settings?|configs?|mcp|cookies?|providers?|"
    r"plugins?|skills?|memories|memory)(?:_|$)",
    re.I,
)


def sqlite_readonly(path: Path, label: str) -> sqlite3.Connection:
    try:
        connection = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)
        connection.execute("PRAGMA query_only=ON")
        return connection
    except sqlite3.Error as exc:
        raise NativeSnapshotError(f"无法只读打开{label}：{path.name}（{exc}）") from exc


def validate_workbuddy_schema(connection: sqlite3.Connection) -> None:
    rows = connection.execute(
        "SELECT name FROM sqlite_master WHERE type='table'"
    ).fetchall()
    names = [str(row[0]) for row in rows]
    lowered = {name.lower() for name in names}
    if "sessions" not in lowered:
        raise NativeSnapshotError("WorkBuddy 纯会话库缺少 sessions 表，拒绝迁移")
    for name in sorted(names):
        low = name.lower()
        if low.startswith("sqlite_"):
            continue
        if WORKBUDDY_FTS_RE.match(low):
            continue
        if WORKBUDDY_SENSITIVE_TABLE_RE.search(low):
            raise NativeSnapshotError(
                f"WorkBuddy 数据库含未知或敏感表，拒绝迁移：{name}"
            )
        if low in WORKBUDDY_TABLES or low.startswith(WORKBUDDY_PREFIXES):
            continue
        raise NativeSnapshotError(
            f"WorkBuddy 数据库不是纯会话库，含未知表，拒绝迁移：{name}"
        )


def sqlite_integrity_check(path: Path, label: str) -> None:
    with closing(sqlite_readonly(path, label)) as connection:
        try:
            rows = connection.execute("PRAGMA integrity_check").fetchall()
        except sqlite3.Error as exc:
            raise NativeSnapshotError(f"{label} integrity_check 失败：{path.name}（{exc}）") from exc
    if [str(row[0]).lower() for row in rows] != ["ok"]:
        raise NativeSnapshotError(f"{label} integrity_check 未通过：{path.name}")


def validate_db_source(
    path: Path, tool_id: str, expected_stat: Optional[os.stat_result] = None
) -> os.stat_result:
    st = plain_file_stat(path, "SQLite 来源")
    if expected_stat is not None and identity(st) != identity(expected_stat):
        raise NativeSnapshotError(f"SQLite 来源在准备期间发生变化：{path.name}")
    if st.st_size > MAX_DB_BYTES:
        raise NativeSnapshotError(f"SQLite 来源超过大小限制：{path.name}")
    assert_no_sqlite_sidecars(path, "SQLite 来源")
    with closing(sqlite_readonly(path, "SQLite 来源")) as connection:
        try:
            connection.execute("SELECT name FROM sqlite_master LIMIT 1").fetchall()
            if tool_id == "workbuddy":
                validate_workbuddy_schema(connection)
        except sqlite3.Error as exc:
            raise NativeSnapshotError(f"SQLite 来源无法读取：{path.name}（{exc}）") from exc
    return st


def backup_sqlite_exclusive(
    src: Path, dst: Path, tool_id: str, max_bytes: int = MAX_DB_BYTES
) -> Dict[str, object]:
    before = validate_db_source(src, tool_id)
    before_sha, digest_stat = digest_regular(src, "SQLite 来源", max_bytes)
    if identity(before) != identity(digest_stat):
        raise NativeSnapshotError(f"SQLite 来源在摘要期间发生变化：{src.name}")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(dst, flags, 0o600)
        os.close(fd)
    except FileExistsError as exc:
        raise NativeSnapshotError(f"目标已存在，拒绝覆盖：{dst.name}") from exc
    except OSError as exc:
        raise NativeSnapshotError(f"无法独占创建目标：{dst.name}（{exc}）") from exc
    try:
        with closing(sqlite_readonly(src, "SQLite 来源")) as source:
            if tool_id == "workbuddy":
                validate_workbuddy_schema(source)
            try:
                target = sqlite3.connect(
                    dst.as_uri() + "?mode=rw", uri=True, timeout=5
                )
            except sqlite3.Error as exc:
                raise NativeSnapshotError(f"无法打开目标 SQLite：{dst.name}（{exc}）") from exc
            try:
                source.backup(target)
                target.commit()
            except sqlite3.Error as exc:
                raise NativeSnapshotError(f"SQLite 只读 backup 失败：{src.name}（{exc}）") from exc
            finally:
                target.close()
        sqlite_integrity_check(dst, "目标 SQLite")
        after = lstat_or_none(src)
        if after is None or identity(before) != identity(after):
            raise NativeSnapshotError(f"SQLite 来源在备份期间发生变化：{src.name}")
        assert_no_sqlite_sidecars(src, "SQLite 来源")
        after_sha, after_stat = digest_regular(src, "SQLite 来源", max_bytes)
        if identity(before) != identity(after_stat) or after_sha != before_sha:
            raise NativeSnapshotError(f"SQLite 来源在备份期间内容发生变化：{src.name}")
        for suffix in DB_SIDECARS:
            if lstat_or_none(Path(str(dst) + suffix)) is not None:
                raise NativeSnapshotError(f"目标 SQLite 冒出附带文件：{dst.name}{suffix}")
        target_sha, target_stat = digest_regular(dst, "目标 SQLite", max_bytes)
        try:
            os.utime(dst, ns=(before.st_atime_ns, before.st_mtime_ns))
        except OSError:
            pass
        return {
            "sha256": target_sha,
            "sizeBytes": int(target_stat.st_size),
            "modifiedAt": mtime_iso(before.st_mtime_ns),
            "sourceSha256": before_sha,
            "integrity": "ok",
        }
    except Exception:
        unlink_created_file(dst)
        for suffix in DB_SIDECARS:
            unlink_created_file(Path(str(dst) + suffix))
        raise


def session_id_from_name(name: str) -> str:
    stem = re.sub(r"\.(?:jsonl?|db|pbtxt)$", "", name, flags=re.I)
    match = UUID_RE.search(stem)
    return match.group(0) if match else (stem or "unknown")


def add_source(
    out: List[Source],
    tool_id: str,
    rel: str,
    path: Path,
    st: os.stat_result,
    kind: str,
    session_id: Optional[str],
) -> None:
    validate_relative_path(rel)
    if is_reparse(st):
        raise NativeSnapshotError(f"来源拒绝链接、junction 或重解析点：{rel}")
    if not stat.S_ISREG(st.st_mode):
        raise NativeSnapshotError(f"来源不是普通文件：{rel}")
    if int(getattr(st, "st_nlink", 1)) != 1:
        raise NativeSnapshotError(f"来源存在额外硬链接：{rel}")
    if SENSITIVE_SESSION_RE.search(path.name):
        return
    out.append(Source(tool_id, rel, path, st, kind, session_id))


def add_exact(
    root: Path,
    rel: str,
    kind: str,
    tool_id: str,
    out: List[Source],
    session_id: Optional[str] = None,
) -> None:
    path = join_relative(root, rel)
    st = lstat_or_none(path)
    if st is None:
        return
    st = plain_file_stat(path, "来源文件")
    add_source(out, tool_id, rel, path, st, kind, session_id)


def scan_tree(
    root: Path,
    dir_rel: str,
    suffix: str,
    kind: str,
    tool_id: str,
    out: List[Source],
) -> None:
    base = join_relative(root, dir_rel)
    base_stat = lstat_or_none(base)
    if base_stat is None:
        return
    if is_reparse(base_stat) or not stat.S_ISDIR(base_stat.st_mode):
        raise NativeSnapshotError(f"来源目录不是普通目录或含重解析点：{dir_rel}")

    def visit(directory: Path, rel_prefix: str) -> None:
        try:
            with os.scandir(directory) as iterator:
                entries = sorted(list(iterator), key=lambda item: item.name)
        except OSError as exc:
            raise NativeSnapshotError(f"无法读取来源目录：{rel_prefix}（{exc}）") from exc
        for entry in entries:
            rel = f"{rel_prefix}/{entry.name}"
            st = lstat_or_none(Path(entry.path))
            if st is None:
                raise NativeSnapshotError(f"来源条目消失：{rel}")
            if is_reparse(st):
                raise NativeSnapshotError(f"来源拒绝链接、junction 或重解析点：{rel}")
            if stat.S_ISDIR(st.st_mode):
                visit(Path(entry.path), rel)
            elif stat.S_ISREG(st.st_mode):
                if Path(entry.name).suffix.lower() == suffix:
                    add_source(
                        out,
                        tool_id,
                        rel,
                        Path(entry.path),
                        st,
                        kind,
                        session_id_from_name(entry.name),
                    )
            else:
                raise NativeSnapshotError(f"来源包含非普通条目：{rel}")

    visit(base, dir_rel)


def discover_brain_transcripts(root: Path, out: List[Source]) -> None:
    brain = root / "brain"
    brain_stat = lstat_or_none(brain)
    if brain_stat is None:
        return
    if is_reparse(brain_stat) or not stat.S_ISDIR(brain_stat.st_mode):
        raise NativeSnapshotError("Antigravity brain 不是普通目录或含重解析点")
    try:
        with os.scandir(brain) as iterator:
            sessions = sorted(list(iterator), key=lambda item: item.name)
    except OSError as exc:
        raise NativeSnapshotError(f"无法读取 Antigravity brain：{exc}") from exc
    for session in sessions:
        session_stat = lstat_or_none(Path(session.path))
        if session_stat is None:
            continue
        if is_reparse(session_stat):
            raise NativeSnapshotError(f"Antigravity brain 拒绝重解析点：{session.name}")
        if not stat.S_ISDIR(session_stat.st_mode):
            continue
        current = Path(session.path)
        rel_parts = ["brain", session.name]
        ok = True
        components = (".system_generated", "logs", "transcript.jsonl")
        for index, component in enumerate(components):
            current = current / component
            rel_parts.append(component)
            st = lstat_or_none(current)
            if st is None:
                ok = False
                break
            if is_reparse(st):
                raise NativeSnapshotError(
                    f"Antigravity transcript 路径拒绝重解析点：{'/'.join(rel_parts)}"
                )
            if index < len(components) - 1:
                if not stat.S_ISDIR(st.st_mode):
                    ok = False
                    break
            elif not stat.S_ISREG(st.st_mode):
                ok = False
                break
        if ok:
            final = plain_file_stat(current, "Antigravity transcript")
            add_source(
                out,
                "antigravity",
                "/".join(rel_parts),
                current,
                final,
                "transcript",
                session.name,
            )


def discover_antigravity(root: Path, out: List[Source]) -> None:
    add_exact(root, "conversation_summaries.db", "sqlite", "antigravity", out)
    conversations = root / "conversations"
    cstat = lstat_or_none(conversations)
    if cstat is not None:
        if is_reparse(cstat) or not stat.S_ISDIR(cstat.st_mode):
            raise NativeSnapshotError("Antigravity conversations 不是普通目录或含重解析点")
        try:
            with os.scandir(conversations) as iterator:
                entries = sorted(list(iterator), key=lambda item: item.name)
        except OSError as exc:
            raise NativeSnapshotError(f"无法读取 Antigravity conversations：{exc}") from exc
        for entry in entries:
            path = Path(entry.path)
            st = lstat_or_none(path)
            if st is None:
                continue
            if is_reparse(st):
                raise NativeSnapshotError(
                    f"Antigravity conversations 拒绝链接或重解析点：{entry.name}"
                )
            if stat.S_ISDIR(st.st_mode):
                continue
            if stat.S_ISREG(st.st_mode) and path.suffix.lower() == ".db":
                add_source(
                    out,
                    "antigravity",
                    f"conversations/{entry.name}",
                    path,
                    st,
                    "sqlite",
                    session_id_from_name(entry.name),
                )
            elif not stat.S_ISREG(st.st_mode):
                raise NativeSnapshotError(
                    f"Antigravity conversations 含非普通条目：{entry.name}"
                )
    scan_tree(root, "annotations", ".pbtxt", "annotation", "antigravity", out)
    discover_brain_transcripts(root, out)


def discover_codex(root: Path, out: List[Source]) -> None:
    add_exact(root, "state_5.sqlite", "sqlite", "codex", out)
    add_exact(root, "session_index.jsonl", "index", "codex", out)
    scan_tree(root, "sessions", ".jsonl", "session", "codex", out)
    scan_tree(root, "archived_sessions", ".jsonl", "session", "codex", out)


def discover_workbuddy(root: Path, out: List[Source]) -> None:
    add_exact(root, "workbuddy.db", "sqlite", "workbuddy", out)
    scan_tree(root, "projects", ".jsonl", "session", "workbuddy", out)


def assert_source_root(tool_id: str, value: object) -> Path:
    absolute = abs_path(value)
    if is_filesystem_root(absolute):
        raise NativeSnapshotError(f"{tool_id} 来源根目录不能是文件系统根")
    if is_unc(absolute):
        raise NativeSnapshotError(f"{tool_id} 来源根目录拒绝 UNC/共享路径")
    assert_no_reparse_chain(absolute, f"{tool_id} 来源根目录")
    st = lstat_or_none(absolute)
    if st is None:
        raise NativeSnapshotError(f"{tool_id} 来源根目录不存在：{absolute}")
    if is_reparse(st) or not stat.S_ISDIR(st.st_mode):
        raise NativeSnapshotError(f"{tool_id} 来源根目录不是普通目录：{absolute}")
    return absolute


def normalize_roots(roots: Dict[str, Path]) -> Dict[str, Path]:
    if not roots:
        raise NativeSnapshotError("至少显式指定一个来源根目录")
    normalized: Dict[str, Path] = {}
    for tool_id, value in roots.items():
        if tool_id not in TOOLS:
            raise NativeSnapshotError(f"未知工具：{tool_id}")
        normalized[tool_id] = assert_source_root(tool_id, value)
    items = list(normalized.items())
    for index, (left_tool, left) in enumerate(items):
        for right_tool, right in items[index + 1 :]:
            if is_within(left, right) or is_within(right, left):
                raise NativeSnapshotError(
                    f"来源根目录不能互相包含：{left_tool} 与 {right_tool}"
                )
    return normalized


def discover_sources(roots: Dict[str, Path]) -> List[Source]:
    result: List[Source] = []
    for tool_id in TOOLS:
        if tool_id not in roots:
            continue
        root = roots[tool_id]
        if tool_id == "antigravity":
            discover_antigravity(root, result)
        elif tool_id == "codex":
            discover_codex(root, result)
        else:
            discover_workbuddy(root, result)
    result.sort(key=lambda item: (item.tool_id, item.rel))
    keys = [(item.tool_id, item.rel) for item in result]
    if len(keys) != len(set(keys)):
        raise NativeSnapshotError("会话来源出现重复相对路径")
    for source in result:
        if source.kind == "sqlite":
            validate_db_source(source.path, source.tool_id, source.stat)
    return result


def selected_sources_match(
    roots: Dict[str, Path],
    sources: Sequence[Source],
    entries: Dict[Tuple[str, str], Dict[str, object]],
    db_source_hashes: Dict[Tuple[str, str], str],
) -> None:
    current = discover_sources(roots)
    current_by_key = {(item.tool_id, item.rel): item for item in current}
    original_keys = {(item.tool_id, item.rel) for item in sources}
    if set(current_by_key.keys()) != original_keys:
        raise NativeSnapshotError("来源文件集合在快照期间发生新增或删除")
    for source in sources:
        key = (source.tool_id, source.rel)
        live = current_by_key[key]
        if identity(live.stat) != identity(source.stat):
            raise NativeSnapshotError(f"来源文件在快照期间发生变化：{source.rel}")
        if source.kind == "sqlite":
            assert_no_sqlite_sidecars(source.path, "SQLite 来源")
            digest, stat_now = digest_regular(source.path, "SQLite 来源", MAX_DB_BYTES)
            if identity(stat_now) != identity(source.stat) or digest != db_source_hashes[key]:
                raise NativeSnapshotError(f"SQLite 来源在快照期间发生变化：{source.rel}")
        else:
            digest, stat_now = digest_regular(source.path, "来源文件", MAX_PLAIN_BYTES)
            if identity(stat_now) != identity(source.stat):
                raise NativeSnapshotError(f"来源文件在总结校验时发生变化：{source.rel}")
            if digest != entries[key]["sha256"]:
                raise NativeSnapshotError(f"来源摘要与已复制副本不符：{source.rel}")
    final = discover_sources(roots)
    final_by_key = {(item.tool_id, item.rel): item for item in final}
    if set(final_by_key.keys()) != original_keys:
        raise NativeSnapshotError("来源文件集合在总结校验后发生变化")
    for source in sources:
        if identity(final_by_key[(source.tool_id, source.rel)].stat) != identity(source.stat):
            raise NativeSnapshotError(f"来源文件在总结校验后发生变化：{source.rel}")


def build_manifest(
    entries: List[Dict[str, object]], roots: Dict[str, Path]
) -> Dict[str, object]:
    ordered = sorted(entries, key=lambda item: (item["toolId"], item["copyRelativePath"]))
    return {
        "version": MANIFEST_VERSION,
        "kind": MANIFEST_KIND,
        "createdAt": utc_now(),
        "scope": {
            "tools": [tool for tool in TOOLS if tool in roots],
            "layout": "<target>/<toolId>/<source-relative-path>",
            "selection": {
                "antigravity": "conversation_summaries.db, conversations/*.db, "
                "annotations/**/*.pbtxt, brain/<id>/.system_generated/logs/transcript.jsonl",
                "codex": "state_5.sqlite, session_index.jsonl, "
                "sessions/**/*.jsonl, archived_sessions/**/*.jsonl",
                "workbuddy": "workbuddy.db（显式离线纯会话库）, projects/**/*.jsonl",
            },
            "excluded": "账号、令牌、设置、MCP、密钥、记忆、插件技能、附件、缓存日志、"
            "SQLite WAL/SHM/journal 及范围外文件",
        },
        "entries": ordered,
        "totals": {
            "files": len(ordered),
            "bytes": sum(int(item["sizeBytes"]) for item in ordered),
        },
        "boundaries": BOUNDARIES,
    }


def copy_snapshot(roots: Dict[str, Path], target: object) -> Dict[str, object]:
    normalized = normalize_roots(roots)
    target_path = abs_path(target)
    if is_filesystem_root(target_path):
        raise NativeSnapshotError("迁移目标不能是文件系统根目录")
    if is_unc(target_path):
        raise NativeSnapshotError("迁移目标拒绝 UNC/共享路径")
    assert_not_protected_destination(target_path)
    for tool_id, root in normalized.items():
        if is_within(target_path, root) or is_within(root, target_path):
            raise NativeSnapshotError(f"迁移目标不能与 {tool_id} 来源根目录重叠")

    sources = discover_sources(normalized)
    if not sources:
        raise NativeSnapshotError("未找到白名单范围内的原生会话、索引或数据库")

    created_dirs = ensure_empty_destination(target_path, "迁移目标目录")
    created_files: List[Path] = []
    entries: List[Dict[str, object]] = []
    db_source_hashes: Dict[Tuple[str, str], str] = {}
    try:
        for source in sources:
            live = lstat_or_none(source.path)
            if live is None or identity(live) != identity(source.stat):
                raise NativeSnapshotError(f"来源文件在复制前发生变化：{source.rel}")
            copy_rel = validate_relative_path(f"{source.tool_id}/{source.rel}")
            mkdirs_under(target_path, copy_rel.split("/")[:-1], created_dirs)
            dest = join_relative(target_path, copy_rel)
            if source.kind == "sqlite":
                info = backup_sqlite_exclusive(
                    source.path, dest, source.tool_id, MAX_DB_BYTES
                )
                db_source_hashes[(source.tool_id, source.rel)] = str(
                    info["sourceSha256"]
                )
            else:
                info = copy_regular_exclusive(source.path, dest, MAX_PLAIN_BYTES)
            created_files.append(dest)
            entry: Dict[str, object] = {
                "toolId": source.tool_id,
                "kind": source.kind,
                "sessionId": source.session_id,
                "sourceRelativePath": source.rel,
                "copyRelativePath": copy_rel,
                "sizeBytes": int(info["sizeBytes"]),
                "sha256": str(info["sha256"]),
                "sourceModifiedAt": mtime_iso(source.stat.st_mtime_ns),
            }
            if source.kind == "sqlite":
                entry["sqliteIntegrity"] = "ok"
            entries.append(entry)

        manifest = build_manifest(entries, normalized)
        mkdirs_under(target_path, (MANIFEST_DIR,), created_dirs)
        manifest_path = target_path / MANIFEST_DIR / MANIFEST_NAME
        manifest_bytes = canonical_json_bytes(manifest)
        write_exclusive(manifest_path, manifest_bytes, created_files)
        manifest_sha = sha256_bytes(manifest_bytes)
        verify_tree_against_manifest(
            manifest,
            target_path,
            {f"{MANIFEST_DIR}/{MANIFEST_NAME}": manifest_sha},
        )
        entry_by_key = {
            (str(item["toolId"]), str(item["sourceRelativePath"])): item
            for item in entries
        }
        selected_sources_match(normalized, sources, entry_by_key, db_source_hashes)
        return {
            "ok": True,
            "command": "copy",
            "tools": [tool for tool in TOOLS if tool in normalized],
            "files": len(entries),
            "bytes": sum(int(item["sizeBytes"]) for item in entries),
            "sqliteFiles": sum(1 for item in entries if item["kind"] == "sqlite"),
            "target": str(target_path),
            "layout": {
                tool: str(target_path / tool)
                for tool in TOOLS
                if tool in normalized
            },
            "manifestPath": str(manifest_path),
            "manifestSha256": manifest_sha,
            "boundary": BOUNDARIES,
        }
    except Exception:
        cleanup_created(created_files, created_dirs)
        raise


def read_json_regular(
    path: Path, label: str, max_bytes: int
) -> Tuple[object, bytes, str]:
    assert_no_reparse_chain(path, label)
    st = plain_file_stat(path, label)
    if st.st_size > max_bytes:
        raise NativeSnapshotError(f"{label}超过大小限制")
    try:
        with open(path, "rb") as handle:
            opened = os.fstat(handle.fileno())
            if (
                int(getattr(opened, "st_dev", 0)) != int(getattr(st, "st_dev", 0))
                or int(getattr(opened, "st_ino", 0)) != int(getattr(st, "st_ino", 0))
            ):
                raise NativeSnapshotError(f"{label}在打开时发生变化")
            data = handle.read(max_bytes + 1)
    except NativeSnapshotError:
        raise
    except OSError as exc:
        raise NativeSnapshotError(f"无法读取{label}：{exc}") from exc
    after = lstat_or_none(path)
    if after is None or identity(st) != identity(after) or len(data) > max_bytes:
        raise NativeSnapshotError(f"{label}在校验期间发生变化")
    try:
        document = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise NativeSnapshotError(f"{label}不是有效 UTF-8 JSON：{exc}") from exc
    return document, data, sha256_bytes(data)


def validate_manifest(document: object) -> Dict[str, object]:
    if not isinstance(document, dict):
        raise NativeSnapshotError("原生快照清单不是 JSON 对象")
    if (
        document.get("version") != MANIFEST_VERSION
        or isinstance(document.get("version"), bool)
    ):
        raise NativeSnapshotError("原生快照清单版本不受支持")
    if document.get("kind") != MANIFEST_KIND:
        raise NativeSnapshotError("原生快照清单类型不受支持")
    if "createdAt" in document and not isinstance(document.get("createdAt"), str):
        raise NativeSnapshotError("原生快照清单 createdAt 无效")
    entries = document.get("entries")
    if not isinstance(entries, list) or not entries or len(entries) > 100_000:
        raise NativeSnapshotError("原生快照清单 entries 为空或格式错误")
    seen_copy: Set[str] = set()
    seen_source: Set[Tuple[str, str]] = set()
    total_bytes = 0
    for raw in entries:
        if not isinstance(raw, dict):
            raise NativeSnapshotError("原生快照清单条目不是对象")
        required = {
            "toolId",
            "kind",
            "sourceRelativePath",
            "copyRelativePath",
            "sizeBytes",
            "sha256",
            "sourceModifiedAt",
        }
        if not required.issubset(raw.keys()):
            raise NativeSnapshotError("原生快照清单条目缺少字段")
        tool_id = raw.get("toolId")
        if tool_id not in TOOLS:
            raise NativeSnapshotError("原生快照清单含未知工具")
        kind = raw.get("kind")
        if kind not in KINDS:
            raise NativeSnapshotError("原生快照清单条目类型无效")
        session_id = raw.get("sessionId")
        if session_id is not None:
            if (
                not isinstance(session_id, str)
                or not session_id.strip()
                or len(session_id) > 512
                or any(ord(ch) < 32 for ch in session_id)
            ):
                raise NativeSnapshotError("原生快照清单 sessionId 无效")
        source_rel = validate_relative_path(raw.get("sourceRelativePath"))
        copy_rel = validate_relative_path(raw.get("copyRelativePath"))
        if copy_rel != f"{tool_id}/{source_rel}":
            raise NativeSnapshotError("原生快照清单 copyRelativePath 与来源不对应")
        size = raw.get("sizeBytes")
        max_size = MAX_DB_BYTES if kind == "sqlite" else MAX_PLAIN_BYTES
        if (
            not isinstance(size, int)
            or isinstance(size, bool)
            or size < 0
            or size > max_size
        ):
            raise NativeSnapshotError("原生快照清单 sizeBytes 无效")
        digest = raw.get("sha256")
        if not isinstance(digest, str) or not SHA256_RE.match(digest):
            raise NativeSnapshotError("原生快照清单 sha256 无效")
        if not isinstance(raw.get("sourceModifiedAt"), str):
            raise NativeSnapshotError("原生快照清单 sourceModifiedAt 无效")
        if "sqliteIntegrity" in raw:
            if raw.get("sqliteIntegrity") != "ok":
                raise NativeSnapshotError("原生快照清单 SQLite integrity 标记无效")
        if copy_rel in seen_copy:
            raise NativeSnapshotError("原生快照清单含重复 copyRelativePath")
        source_key = (str(tool_id), source_rel)
        if source_key in seen_source:
            raise NativeSnapshotError("原生快照清单含重复来源路径")
        seen_copy.add(copy_rel)
        seen_source.add(source_key)
        total_bytes += int(size)
    totals = document.get("totals")
    if totals is not None:
        if (
            not isinstance(totals, dict)
            or totals.get("files") != len(entries)
            or totals.get("bytes") != total_bytes
        ):
            raise NativeSnapshotError("原生快照清单 totals 与条目不一致")
    boundaries = document.get("boundaries")
    if boundaries is not None and (
        not isinstance(boundaries, list)
        or any(not isinstance(line, str) for line in boundaries)
    ):
        raise NativeSnapshotError("原生快照清单 boundaries 格式无效")
    return document


def ancestors_of(rel: str) -> Set[str]:
    result: Set[str] = set()
    current: List[str] = []
    for part in rel.split("/")[:-1]:
        current.append(part)
        result.add("/".join(current))
    return result


def assert_plain_tree_root(root: Path, label: str) -> None:
    if is_filesystem_root(root):
        raise NativeSnapshotError(f"{label}不能是文件系统根目录")
    if is_unc(root):
        raise NativeSnapshotError(f"{label}拒绝 UNC/共享路径")
    assert_no_reparse_chain(root, label)
    st = lstat_or_none(root)
    if st is None:
        raise NativeSnapshotError(f"{label}不存在")
    if is_reparse(st) or not stat.S_ISDIR(st.st_mode):
        raise NativeSnapshotError(f"{label}不是普通目录")


def verify_tree_against_manifest(
    manifest: Dict[str, object],
    tree_root: Path,
    metadata_files: Dict[str, Optional[str]],
) -> None:
    entries = manifest["entries"]
    assert isinstance(entries, list)
    expected: Dict[str, Dict[str, object]] = {}
    for entry in entries:
        assert isinstance(entry, dict)
        expected[str(entry["copyRelativePath"])] = entry
    allowed_files = set(expected.keys()) | set(metadata_files.keys())
    allowed_dirs: Set[str] = set()
    for rel in allowed_files:
        allowed_dirs |= ancestors_of(rel)
    assert_plain_tree_root(tree_root, "校验目录")

    def scan(directory: Path, prefix: str) -> None:
        try:
            with os.scandir(directory) as iterator:
                disk_entries = sorted(list(iterator), key=lambda item: item.name)
        except OSError as exc:
            raise NativeSnapshotError(f"无法读取校验目录：{directory.name}（{exc}）") from exc
        for item in disk_entries:
            rel = f"{prefix}/{item.name}" if prefix else item.name
            st = lstat_or_none(Path(item.path))
            if st is None:
                raise NativeSnapshotError(f"校验条目消失：{rel}")
            if is_reparse(st):
                raise NativeSnapshotError(f"校验目录含链接、junction 或重解析点：{rel}")
            if stat.S_ISDIR(st.st_mode):
                if rel not in allowed_dirs:
                    raise NativeSnapshotError(f"校验目录含范围外目录：{rel}")
                scan(Path(item.path), rel)
            elif stat.S_ISREG(st.st_mode):
                if rel not in allowed_files:
                    raise NativeSnapshotError(f"校验目录含范围外文件：{rel}")
            else:
                raise NativeSnapshotError(f"校验目录含非普通条目：{rel}")

    scan(tree_root, "")
    for rel, expected_digest in metadata_files.items():
        target = join_relative(tree_root, rel)
        st = plain_file_stat(target, "元数据文件")
        digest, _ = digest_regular(target, "元数据文件", MAX_MANIFEST_BYTES)
        if expected_digest is not None and digest != expected_digest:
            raise NativeSnapshotError(f"元数据文件摘要与预期不符：{rel}")
    for rel, entry in expected.items():
        target = join_relative(tree_root, rel)
        st = plain_file_stat(target, "副本条目")
        if int(st.st_size) != int(entry["sizeBytes"]):
            raise NativeSnapshotError(f"副本大小与清单不符：{rel}")
        max_size = MAX_DB_BYTES if entry["kind"] == "sqlite" else MAX_PLAIN_BYTES
        digest, _ = digest_regular(target, "副本条目", max_size)
        if digest != entry["sha256"]:
            raise NativeSnapshotError(f"副本摘要与清单不符：{rel}")
        if entry["kind"] == "sqlite":
            sqlite_integrity_check(target, "副本 SQLite")


def resolve_manifest_path(
    value: object, copy_root_hint: Optional[object] = None
) -> Tuple[Path, Path]:
    raw = abs_path(value)
    st = lstat_or_none(raw)
    if st is not None and not is_reparse(st) and stat.S_ISDIR(st.st_mode):
        assert_no_reparse_chain(raw, "清单路径")
        if raw.name == MANIFEST_DIR:
            raw = raw / MANIFEST_NAME
        else:
            raw = raw / MANIFEST_DIR / MANIFEST_NAME
    if copy_root_hint is not None:
        root = abs_path(copy_root_hint)
    elif raw.parent.name == MANIFEST_DIR:
        root = raw.parent.parent
    else:
        raise NativeSnapshotError("请用 --copy-root 指定副本根目录")
    return raw, root


def read_manifest_file(path: Path) -> Tuple[Dict[str, object], str]:
    document, _, digest = read_json_regular(path, "原生快照清单", MAX_MANIFEST_BYTES)
    return validate_manifest(document), digest


def verify_snapshot(
    manifest_arg: object,
    copy_root_hint: Optional[object] = None,
    expected_sha256: Optional[str] = None,
) -> Dict[str, object]:
    manifest_path, copy_root = resolve_manifest_path(manifest_arg, copy_root_hint)
    manifest, manifest_sha = read_manifest_file(manifest_path)
    if expected_sha256 is not None:
        if not SHA256_RE.match(expected_sha256.lower()):
            raise NativeSnapshotError("预期清单摘要格式无效")
        if manifest_sha != expected_sha256.lower():
            raise NativeSnapshotError("原生快照清单摘要与预期不符")
    verify_tree_against_manifest(
        manifest,
        copy_root,
        {f"{MANIFEST_DIR}/{MANIFEST_NAME}": manifest_sha},
    )
    entries = manifest["entries"]
    assert isinstance(entries, list)
    return {
        "ok": True,
        "command": "verify",
        "files": len(entries),
        "bytes": sum(int(item["sizeBytes"]) for item in entries),
        "sqliteFiles": sum(1 for item in entries if item["kind"] == "sqlite"),
        "manifestPath": str(manifest_path),
        "manifestSha256": manifest_sha,
        "copyRoot": str(copy_root),
        "boundary": BOUNDARIES,
    }


def write_synthetic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "xb") as handle:
        handle.write(data)
    old = 1_735_689_600
    try:
        os.utime(path, (old, old))
    except OSError:
        pass


def make_synthetic_db(path: Path, script: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as connection:
        connection.executescript(script)
        connection.commit()


def create_synthetic_roots(base: Path) -> Dict[str, Path]:
    antigravity = base / "antigravity"
    codex = base / "codex"
    workbuddy = base / "workbuddy"
    codex_id = "c1111111-1111-4111-8111-111111111111"
    codex_arch = "c2222222-2222-4222-8222-222222222222"
    wb_id = "d1111111-1111-4111-8111-111111111111"
    ag_id = "a1111111-1111-4111-8111-111111111111"

    row = json.dumps(
        {"type": "session_meta", "payload": {"id": codex_id, "title": "synthetic"}}
    ).encode("utf-8") + b"\n"
    write_synthetic(codex / "sessions" / "2026" / "01" / "01" / f"{codex_id}.jsonl", row)
    write_synthetic(codex / "archived_sessions" / f"{codex_arch}.jsonl", row)
    write_synthetic(codex / "session_index.jsonl", b'{"id":"synthetic"}\n')
    make_synthetic_db(
        codex / "state_5.sqlite",
        "CREATE TABLE threads(id TEXT, name TEXT, title TEXT);"
        "INSERT INTO threads VALUES('c1111111-1111-4111-8111-111111111111','x','y');",
    )
    write_synthetic(codex / "auth.json", b'{"token":"synthetic-not-read"}\n')
    write_synthetic(codex / "config.toml", b'model = "synthetic"\n')
    write_synthetic(codex / ".sandbox-secrets" / "token.txt", b"synthetic-not-read\n")

    write_synthetic(
        workbuddy / "projects" / "demo" / f"{wb_id}.jsonl",
        b'{"type":"message","role":"user","content":"synthetic"}\n',
    )
    make_synthetic_db(
        workbuddy / "workbuddy.db",
        "CREATE TABLE sessions(id TEXT, title TEXT, custom_title TEXT, cwd TEXT);"
        "CREATE TABLE messages(id TEXT, session_id TEXT, content TEXT);"
        f"INSERT INTO sessions VALUES('{wb_id}','synthetic',NULL,'demo');"
        f"INSERT INTO messages VALUES('m1','{wb_id}','hello');",
    )
    write_synthetic(workbuddy / "settings.json", b'{"token":"synthetic-not-read"}\n')
    write_synthetic(workbuddy / "auth" / "token.txt", b"synthetic-not-read\n")
    write_synthetic(workbuddy / "projects" / "demo" / "settings.json", b"{}\n")

    write_synthetic(
        antigravity
        / "brain"
        / ag_id
        / ".system_generated"
        / "logs"
        / "transcript.jsonl",
        b'{"type":"USER_INPUT","content":"synthetic"}\n',
    )
    make_synthetic_db(
        antigravity / "conversation_summaries.db",
        "CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT);"
        f"INSERT INTO conversation_summaries VALUES('{ag_id}','synthetic');",
    )
    make_synthetic_db(
        antigravity / "conversations" / f"{ag_id}.db",
        "CREATE TABLE messages(id TEXT, content TEXT);"
        "INSERT INTO messages VALUES('m1','hello');",
    )
    write_synthetic(antigravity / "annotations" / f"{ag_id}.pbtxt", b'title: "synthetic"\n')
    write_synthetic(antigravity / "settings.json", b'{"token":"synthetic-not-read"}\n')
    write_synthetic(antigravity / "conversations" / "token.json", b"synthetic-not-read\n")
    write_synthetic(antigravity / "presence" / f"{ag_id}.lock", b"")
    return {"antigravity": antigravity, "codex": codex, "workbuddy": workbuddy}


def run_rehearsal(keep: bool = False) -> Dict[str, object]:
    temp_root = Path(tempfile.mkdtemp(prefix="agentbay-p0-native-")).resolve()
    try:
        roots = create_synthetic_roots(temp_root / "isolated")
        target = temp_root / "snapshot"
        copy_report = copy_snapshot(roots, target)
        manifest_path = Path(str(copy_report["manifestPath"]))
        manifest, manifest_sha = read_manifest_file(manifest_path)
        verify_report = verify_snapshot(
            manifest_path, target, expected_sha256=manifest_sha
        )
        entries = manifest["entries"]
        assert isinstance(entries, list)
        actual_rels = {str(entry["copyRelativePath"]) for entry in entries}
        expected_rels = {
            "antigravity/annotations/a1111111-1111-4111-8111-111111111111.pbtxt",
            "antigravity/brain/a1111111-1111-4111-8111-111111111111/"
            ".system_generated/logs/transcript.jsonl",
            "antigravity/conversation_summaries.db",
            "antigravity/conversations/a1111111-1111-4111-8111-111111111111.db",
            "codex/archived_sessions/c2222222-2222-4222-8222-222222222222.jsonl",
            "codex/session_index.jsonl",
            "codex/sessions/2026/01/01/c1111111-1111-4111-8111-111111111111.jsonl",
            "codex/state_5.sqlite",
            "workbuddy/projects/demo/d1111111-1111-4111-8111-111111111111.jsonl",
            "workbuddy/workbuddy.db",
        }
        if actual_rels != expected_rels:
            raise RuntimeError(f"合成快照范围不符：{sorted(actual_rels)}")
        forbidden = ("auth", "token", "settings", "config", "secret", "memory", "-wal", "-shm")
        if any(
            fragment in rel.lower()
            for rel in actual_rels
            for fragment in forbidden
        ):
            raise RuntimeError("敏感或范围外条目进入了合成快照")

        tampered = target / "codex" / "session_index.jsonl"
        with open(tampered, "ab") as handle:
            handle.write(b"tamper\n")
        try:
            verify_snapshot(manifest_path, expected_sha256=manifest_sha)
            raise RuntimeError("篡改后的快照未被拒绝")
        except NativeSnapshotError:
            pass

        bad_root = temp_root / "bad-workbuddy"
        write_synthetic(
            bad_root / "projects" / "demo" / f"{'e1111111-1111-4111-8111-111111111111'}.jsonl",
            b'{"type":"message"}\n',
        )
        make_synthetic_db(
            bad_root / "workbuddy.db",
            "CREATE TABLE sessions(id TEXT, title TEXT);"
            "CREATE TABLE account_tokens(id TEXT, token TEXT);"
            "INSERT INTO sessions VALUES('x','y');",
        )
        bad_target = temp_root / "bad-target"
        try:
            copy_snapshot({"workbuddy": bad_root}, bad_target)
            raise RuntimeError("WorkBuddy 未知敏感表未被拒绝")
        except NativeSnapshotError:
            pass
        if lstat_or_none(bad_target) is not None:
            raise RuntimeError("WorkBuddy 拒绝后仍创建了目标")

        existing = temp_root / "existing-target"
        existing.mkdir()
        sentinel = existing / "keep.txt"
        sentinel.write_text("synthetic-sentinel", encoding="utf-8")
        try:
            copy_snapshot(roots, existing)
            raise RuntimeError("已有非空目标未被拒绝")
        except NativeSnapshotError:
            pass
        if sentinel.read_text(encoding="utf-8") != "synthetic-sentinel":
            raise RuntimeError("已有目标内容被改写")

        report: Dict[str, object] = {
            "ok": True,
            "command": "rehearse",
            "tools": list(TOOLS),
            "files": verify_report["files"],
            "bytes": verify_report["bytes"],
            "sqliteFiles": verify_report["sqliteFiles"],
            "manifestSha256": manifest_sha,
            "checks": {
                "syntheticTempOnly": True,
                "exactNativeScope": True,
                "sqliteBackupIntegrity": True,
                "secretsExcluded": True,
                "tamperRejected": True,
                "unknownSensitiveWorkBuddyTableRejected": True,
                "nonEmptyTargetRejected": True,
                "clientAcceptance": False,
            },
            "note": "仅合成临时目录自检，不代表任何客户端加载或验收。",
            "boundary": BOUNDARIES,
        }
        if keep:
            report["keptTempDir"] = str(temp_root)
        return report
    finally:
        if not keep:
            shutil.rmtree(temp_root, ignore_errors=True)


def parse_source_spec(value: str) -> Tuple[str, Path]:
    if "=" not in value:
        raise NativeSnapshotError(f"--source-root 需为 TOOL=PATH：{value!r}")
    tool_id, raw_path = value.split("=", 1)
    tool_id = tool_id.strip().lower()
    if tool_id not in TOOLS:
        raise NativeSnapshotError(f"--source-root 工具无效：{tool_id!r}")
    if not raw_path.strip():
        raise NativeSnapshotError("--source-root 路径为空")
    return tool_id, Path(raw_path)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="AgentBay 三端原生离线会话快照（只做字节快照与清单校验，不做客户端验收）",
        epilog="覆盖边界：\n- " + "\n- ".join(BOUNDARIES),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command")

    rehearse = sub.add_parser("rehearse", help="在隔离临时目录用合成样本自检")
    rehearse.add_argument("--keep", action="store_true", help="保留本次隔离临时目录")

    copy_parser = sub.add_parser(
        "copy", aliases=["snapshot"], help="从显式离线来源复制原生白名单快照到空目标"
    )
    copy_parser.add_argument("--antigravity-root", help="Antigravity 显式离线来源根目录")
    copy_parser.add_argument("--codex-root", help="Codex 显式离线来源根目录")
    copy_parser.add_argument("--workbuddy-root", help="WorkBuddy 显式离线来源根目录")
    copy_parser.add_argument(
        "--source-root",
        action="append",
        default=[],
        metavar="TOOL=PATH",
        help="可重复：显式来源根目录（TOOL 为 antigravity/codex/workbuddy）",
    )
    copy_parser.add_argument("--target", required=True, help="不存在或为空的新目标目录")

    verify_parser = sub.add_parser("verify", help="按 SHA-256 清单校验快照目录")
    verify_parser.add_argument("--manifest", required=True, help="清单文件、.agentbay 或快照目录")
    verify_parser.add_argument("--copy-root", help="快照根目录（清单不在标准位置时使用）")
    verify_parser.add_argument("--target", help=argparse.SUPPRESS)
    verify_parser.add_argument("--expect-manifest-sha256", help="预期的清单 SHA-256")

    _ = rehearse
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    command = args.command or "rehearse"
    try:
        if command == "rehearse":
            result = run_rehearsal(bool(getattr(args, "keep", False)))
        elif command in ("copy", "snapshot"):
            roots: Dict[str, Path] = {}
            for spec in getattr(args, "source_root", []) or []:
                tool_id, path = parse_source_spec(spec)
                if tool_id in roots:
                    raise NativeSnapshotError(f"来源根目录重复指定：{tool_id}")
                roots[tool_id] = path
            for tool_id, attr in (
                ("antigravity", "antigravity_root"),
                ("codex", "codex_root"),
                ("workbuddy", "workbuddy_root"),
            ):
                raw = getattr(args, attr, None)
                if raw:
                    if tool_id in roots:
                        raise NativeSnapshotError(f"来源根目录重复指定：{tool_id}")
                    roots[tool_id] = Path(raw)
            result = copy_snapshot(roots, Path(args.target))
        elif command == "verify":
            copy_root = args.copy_root or args.target
            if (
                args.copy_root
                and args.target
                and os.path.normcase(os.path.abspath(args.copy_root))
                != os.path.normcase(os.path.abspath(args.target))
            ):
                raise NativeSnapshotError("--copy-root 与 --target 不一致")
            result = verify_snapshot(
                args.manifest,
                copy_root,
                args.expect_manifest_sha256,
            )
        else:
            raise NativeSnapshotError(f"未知命令：{command}")
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    except NativeSnapshotError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
