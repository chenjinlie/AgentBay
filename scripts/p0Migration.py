#!/usr/bin/env python3
"""P0 三端原生活会话数据的离线复制校验与恢复预演（仅命令行）。

默认无参数运行只使用系统临时目录中的合成样本，不读取任何真实用户数据：

    python scripts/p0Migration.py
    python scripts/p0Migration.py copy --codex-root PATH --workbuddy-root PATH \
        --antigravity-root PATH --target EMPTY_OR_NEW_DIR
    python scripts/p0Migration.py verify --manifest MANIFEST [--copy-root DIR]
    python scripts/p0Migration.py restore --manifest MANIFEST --restore-dir NEW_OR_EMPTY_DIR
    python scripts/p0Migration.py verify-restore --manifest MANIFEST --restore-dir DIR

覆盖边界见 BOUNDARIES；本工具只复制所选会话文件并核对字节摘要，不接管原工具活动目录，
不写回原库，不迁移数据库/设置/密钥/缓存，也不执行客户端重启或真实写入兼容验证。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Set, Tuple

TOOLS = ("antigravity", "codex", "workbuddy")
MANIFEST_DIR = ".agentbay"
MANIFEST_NAME = "migration-manifest.json"
RESTORE_RECEIPT_NAME = "restore-receipt.json"
MANIFEST_KIND = "agentbay-p0-migration-manifest"
RECEIPT_KIND = "agentbay-p0-restore-receipt"
ACTIVE_WINDOW_NS = 300_000 * 1_000_000
MAX_MANIFEST_BYTES = 16 * 1024 * 1024
MAX_SESSION_BYTES = 256 * 1024 * 1024
CHUNK_BYTES = 1024 * 1024
UUID_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

BOUNDARIES = [
    "只复制三端已识别的会话文本：Codex sessions/archived_sessions 下的 .jsonl；"
    "WorkBuddy projects/<workspace>/<id>.jsonl；Antigravity conversations/ 下的普通文件"
    "与 brain/<id>/.system_generated/logs/transcript.jsonl。",
    "不复制运行数据库及 WAL/SHM、会话索引、设置、凭证密钥、记忆、技能/插件、"
    "附件/工作区产物、缓存日志或范围外文件；不访问隐式家目录默认路径。",
    "来源目录只读：修改/硬链接/符号链接/junction 拒绝，复制前后重新核对源文件指纹与摘要。",
    "目标必须不存在或为空；文件和清单均独占创建，不覆盖任何已有目标。",
    "检测到活动锁或近期 WorkBuddy WAL/SHM 时拒绝复制；复制期间源文件变化即中止并清理本次新建文件。",
    "恢复预演只从已校验副本复制到新的空目录并写恢复回执，不写回原工具；"
    "不验证真实客户端加载、重启、盘符切换或原生写入兼容性。",
]

EXCLUDED_DIR_NAMES = {
    ".agentbay",
    ".agentbay-stage",
    ".git",
    "node_modules",
    ".sandbox-secrets",
    "auth",
    "security",
    "secrets",
    "credentials",
    "memories",
    "memories_v2",
    "memory",
    "skills",
    "plugins",
    "rules",
    "agents",
    "presence",
    "daemon",
    "mcp",
    "bin",
    "lib",
    "builtin",
    "plugin_data",
    "annotations",
    ".vault",
    "vault",
    "个人空间",
    "保险箱",
}

EXCLUDED_FILE_NAMES = {
    "settings.json",
    "mcp.json",
    "auth.json",
    "credentials.json",
    "keyblob",
    "workbuddy.db",
    "workbuddy.db-wal",
    "workbuddy.db-shm",
    "workbuddy.db-journal",
    "session_index.jsonl",
    "antigravity_state.pbtxt",
    "installation_id",
    "agyhub_summaries_proto.pb",
    "conversation_summaries.db",
    "conversation_summaries.db-wal",
    "conversation_summaries.db-shm",
    "conversation_summaries.db-journal",
    "soul.md",
    "user.md",
    "identity.md",
    "memory.md",
    "config.toml",
    "config.json",
    ".env",
}

SENSITIVE_FILE_RE = re.compile(
    r"(?:^|[._-])(?:secret|secrets|token|credential|credentials|password|passwd|"
    r"api[_-]?key|private[_-]?key)(?:[._-]|$)|\.(?:key|pem|p12|pfx)$",
    re.IGNORECASE,
)


class MigrationError(RuntimeError):
    """拒绝或中断迁移/校验时抛出的可读错误。"""


@dataclass(frozen=True)
class SourceFile:
    tool_id: str
    session_id: str
    rel: str
    path: Path
    stat: os.stat_result


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def mtime_to_iso(mtime_ns: int) -> str:
    return datetime.fromtimestamp(mtime_ns / 1_000_000_000, timezone.utc).isoformat(
        timespec="seconds"
    ).replace("+00:00", "Z")


def lstat_or_none(path: Path) -> Optional[os.stat_result]:
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None


def is_link_stat(st: os.stat_result) -> bool:
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    reparse = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    return bool(attrs & reparse)


def identity(st: os.stat_result) -> Tuple[int, int, int, int, int, int]:
    return (
        int(getattr(st, "st_dev", 0)),
        int(getattr(st, "st_ino", 0)),
        int(st.st_size),
        int(getattr(st, "st_nlink", 1)),
        int(getattr(st, "st_mtime_ns", 0)),
        int(getattr(st, "st_birthtime_ns", 0)) if os.name == "nt" else int(getattr(st, "st_ctime_ns", 0)),
    )


def is_filesystem_root(path: Path) -> bool:
    absolute = os.path.abspath(str(path))
    return os.path.dirname(absolute) == absolute


def is_unc(path: Path) -> bool:
    text = str(path)
    return os.name == "nt" and (text.startswith("\\\\") or text.startswith("//"))


def is_within(child: Path, parent: Path) -> bool:
    c = os.path.normcase(os.path.abspath(str(child)))
    p = os.path.normcase(os.path.abspath(str(parent)))
    try:
        return os.path.commonpath([c, p]) == p
    except ValueError:
        return False


def assert_no_link_chain(path: Path) -> None:
    absolute = Path(os.path.abspath(str(path)))
    current = Path(absolute.anchor)
    for part in absolute.parts[1:]:
        current = current / part
        st = lstat_or_none(current)
        if st is None:
            break
        if is_link_stat(st):
            raise MigrationError(f"拒绝链接或 junction：{current}")


def assert_not_protected_destination(path: Path) -> None:
    normalized = "/".join(Path(os.path.abspath(str(path))).parts).replace("\\", "/").lower()
    blocked = (
        r"(?:^|/)(?:\.codex|\.workbuddy)(?:/|$)",
        r"(?:^|/)\.gemini/antigravity(?:/|$)",
        r"(?:^|/)\.agentbay(?:/|$)",
        r"(?:^|/)\.sandbox-secrets(?:/|$)",
    )
    for pattern in blocked:
        if re.search(pattern, normalized):
            raise MigrationError(f"目标位于受保护的工具/密钥目录：{path}")


def validate_relative_path(value: str) -> str:
    if not isinstance(value, str) or not value or value != value.strip():
        raise MigrationError("相对路径为空或首尾含空白")
    if "\\" in value:
        raise MigrationError(f"相对路径必须使用 /：{value!r}")
    if value.startswith("/") or re.match(r"^[A-Za-z]:", value):
        raise MigrationError(f"拒绝绝对路径：{value!r}")
    parts = value.split("/")
    for part in parts:
        if not part or part in (".", ".."):
            raise MigrationError(f"相对路径含无效片段：{value!r}")
        if ":" in part:
            raise MigrationError(f"相对路径含冒号：{value!r}")
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in part):
            raise MigrationError(f"相对路径含控制字符：{value!r}")
        if part.endswith(" ") or part.endswith("."):
            raise MigrationError(f"相对路径片段以空格或点结尾：{value!r}")
    return value


def join_relative(root: Path, rel: str) -> Path:
    validate_relative_path(rel)
    target = root.joinpath(*rel.split("/"))
    if not is_within(target, root):
        raise MigrationError(f"路径越出根目录：{rel!r}")
    return target


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical_json_bytes(document: object) -> bytes:
    return (json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode(
        "utf-8"
    )


def digest_checked(
    path: Path,
    label: str,
    *,
    max_bytes: int = MAX_SESSION_BYTES,
    require_single_link: bool = True,
) -> Tuple[str, os.stat_result]:
    before = lstat_or_none(path)
    if before is None:
        raise MigrationError(f"{label}不存在：{path.name}")
    if is_link_stat(before):
        raise MigrationError(f"{label}拒绝链接或 junction：{path.name}")
    if not stat.S_ISREG(before.st_mode):
        raise MigrationError(f"{label}不是普通文件：{path.name}")
    if require_single_link and int(getattr(before, "st_nlink", 1)) != 1:
        raise MigrationError(f"{label}存在额外硬链接：{path.name}")
    if before.st_size > max_bytes:
        raise MigrationError(f"{label}超过大小限制：{path.name}")
    digest = hashlib.sha256()
    total = 0
    try:
        with open(path, "rb") as handle:
            opened = os.fstat(handle.fileno())
            if (
                int(getattr(opened, "st_dev", 0)) != int(getattr(before, "st_dev", 0))
                or int(getattr(opened, "st_ino", 0)) != int(getattr(before, "st_ino", 0))
            ):
                raise MigrationError(f"{label}在打开时发生变化：{path.name}")
            while True:
                chunk = handle.read(CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise MigrationError(f"{label}读取时超过大小限制：{path.name}")
                digest.update(chunk)
    except MigrationError:
        raise
    except OSError as exc:
        raise MigrationError(f"无法读取{label}：{path.name}（{exc}）") from exc
    after = lstat_or_none(path)
    if after is None or identity(before) != identity(after) or total != before.st_size:
        raise MigrationError(f"{label}在校验期间发生变化：{path.name}")
    return digest.hexdigest(), before


def unlink_created_file(path: Path) -> None:
    st = lstat_or_none(path)
    if st is None or is_link_stat(st) or not stat.S_ISREG(st.st_mode):
        return
    if int(getattr(st, "st_nlink", 1)) != 1:
        return
    try:
        os.unlink(path)
    except OSError:
        pass


def write_exclusive(path: Path, data: bytes, created_files: List[Path]) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags, 0o600)
    except FileExistsError as exc:
        raise MigrationError(f"目标已存在，拒绝覆盖：{path.name}") from exc
    except OSError as exc:
        raise MigrationError(f"无法独占创建目标：{path.name}（{exc}）") from exc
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


def copy_regular_exclusive(
    src: Path,
    dst: Path,
    *,
    expected_sha256: Optional[str] = None,
    max_bytes: int = MAX_SESSION_BYTES,
) -> Dict[str, object]:
    before = lstat_or_none(src)
    if before is None:
        raise MigrationError(f"来源文件不存在：{src.name}")
    if is_link_stat(before):
        raise MigrationError(f"来源拒绝链接或 junction：{src.name}")
    if not stat.S_ISREG(before.st_mode):
        raise MigrationError(f"来源不是普通文件：{src.name}")
    if int(getattr(before, "st_nlink", 1)) != 1:
        raise MigrationError(f"来源存在额外硬链接：{src.name}")
    if before.st_size > max_bytes:
        raise MigrationError(f"来源超过大小限制：{src.name}")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(dst, flags, 0o600)
    except FileExistsError as exc:
        raise MigrationError(f"目标已存在，拒绝覆盖：{dst.name}") from exc
    except OSError as exc:
        raise MigrationError(f"无法独占创建目标：{dst.name}（{exc}）") from exc
    created = True
    digest = hashlib.sha256()
    total = 0
    try:
        with os.fdopen(fd, "wb") as out_handle:
            with open(src, "rb") as in_handle:
                opened = os.fstat(in_handle.fileno())
                if identity(opened) != identity(before):
                    raise MigrationError(f"来源在复制前发生变化：{src.name}")
                while True:
                    chunk = in_handle.read(CHUNK_BYTES)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise MigrationError(f"来源复制时超过大小限制：{src.name}")
                    digest.update(chunk)
                    out_handle.write(chunk)
            out_handle.flush()
            os.fsync(out_handle.fileno())
        after = lstat_or_none(src)
        if after is None or identity(before) != identity(after) or total != before.st_size:
            raise MigrationError(f"来源在复制期间发生变化：{src.name}")
        source_sha = digest.hexdigest()
        if expected_sha256 is not None and source_sha != expected_sha256:
            raise MigrationError(f"来源摘要与清单不符：{src.name}")
        target_sha, target_stat = digest_checked(dst, "目标副本")
        if target_sha != source_sha or target_stat.st_size != total:
            raise MigrationError(f"目标副本回读校验失败：{dst.name}")
        try:
            os.utime(dst, ns=(before.st_atime_ns, before.st_mtime_ns))
        except OSError:
            pass
        created = False
        return {
            "sha256": source_sha,
            "sizeBytes": total,
            "modifiedAt": mtime_to_iso(before.st_mtime_ns),
        }
    except Exception:
        if created:
            unlink_created_file(dst)
        raise


def ensure_empty_destination(path: Path, label: str) -> List[Path]:
    absolute = Path(os.path.abspath(str(path)))
    if is_filesystem_root(absolute):
        raise MigrationError(f"{label}不能是文件系统根目录")
    if is_unc(absolute):
        raise MigrationError(f"{label}拒绝 UNC/共享路径")
    assert_no_link_chain(absolute)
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
                    try:
                        os.mkdir(current, 0o700)
                    except FileExistsError:
                        pass
                    cst = lstat_or_none(current)
                    if cst is None:
                        raise MigrationError(f"无法创建{label}：{current}")
                    if is_link_stat(cst) or not stat.S_ISDIR(cst.st_mode):
                        raise MigrationError(f"{label}路径组件不是普通目录：{current}")
                    created.append(current)
                else:
                    if is_link_stat(cst) or not stat.S_ISDIR(cst.st_mode):
                        raise MigrationError(f"{label}路径组件不是普通目录：{current}")
        except Exception:
            cleanup_created([], created)
            raise
    else:
        if is_link_stat(st) or not stat.S_ISDIR(st.st_mode):
            raise MigrationError(f"{label}不是普通目录")
        with os.scandir(absolute) as entries:
            if any(True for _ in entries):
                raise MigrationError(f"{label}已存在且非空，拒绝覆盖")
    return created


def mkdirs_under(root: Path, parts: Sequence[str], created_dirs: List[Path]) -> None:
    current = root
    for part in parts:
        if not part:
            continue
        validate_relative_path(part)
        current = current / part
        if not is_within(current, root):
            raise MigrationError("目录越出目标根目录")
        st = lstat_or_none(current)
        if st is None:
            try:
                os.mkdir(current, 0o700)
            except FileExistsError:
                pass
            st = lstat_or_none(current)
            if st is None:
                raise MigrationError(f"无法创建目录：{current.name}")
            if is_link_stat(st) or not stat.S_ISDIR(st.st_mode):
                raise MigrationError(f"路径组件不是普通目录：{current.name}")
            created_dirs.append(current)
        else:
            if is_link_stat(st) or not stat.S_ISDIR(st.st_mode):
                raise MigrationError(f"路径组件不是普通目录：{current.name}")


def cleanup_created(files: Iterable[Path], dirs: Iterable[Path]) -> None:
    for item in reversed(list(files)):
        unlink_created_file(item)
    for directory in reversed(list(dirs)):
        try:
            os.rmdir(directory)
        except OSError:
            pass


def is_excluded_relative(rel: str) -> bool:
    parts = rel.split("/")
    for directory in parts[:-1]:
        lower = directory.lower()
        if lower in EXCLUDED_DIR_NAMES or directory in ("个人空间", "保险箱"):
            return True
    name = parts[-1]
    lower = name.lower()
    if lower in EXCLUDED_FILE_NAMES:
        return True
    if lower.startswith((".env", "settings.", "mcp.", "auth.", "credentials.", "token.", "secret.")):
        return True
    if SENSITIVE_FILE_RE.search(name):
        return True
    return False


def walk_plain_files(
    root: Path, subtree: Path, extensions: Optional[Set[str]]
) -> List[Tuple[str, Path, os.stat_result]]:
    base_stat = lstat_or_none(subtree)
    if base_stat is None:
        return []
    if is_link_stat(base_stat) or not stat.S_ISDIR(base_stat.st_mode):
        raise MigrationError(f"会话目录不是普通目录：{subtree.name}")
    result: List[Tuple[str, Path, os.stat_result]] = []

    def visit(directory: Path) -> None:
        try:
            with os.scandir(directory) as iterator:
                entries = sorted(list(iterator), key=lambda item: item.name)
        except OSError as exc:
            raise MigrationError(f"无法读取会话目录：{directory.name}（{exc}）") from exc
        for entry in entries:
            rel = Path(entry.path).relative_to(root).as_posix()
            if is_excluded_relative(rel):
                continue
            try:
                st = os.lstat(entry.path)
            except OSError as exc:
                raise MigrationError(f"无法检查路径：{rel}（{exc}）") from exc
            if is_link_stat(st):
                raise MigrationError(f"会话数据中拒绝链接或 junction：{rel}")
            if stat.S_ISDIR(st.st_mode):
                visit(Path(entry.path))
                continue
            if not stat.S_ISREG(st.st_mode):
                raise MigrationError(f"会话数据中包含非普通文件：{rel}")
            if extensions is not None and Path(entry.name).suffix.lower() not in extensions:
                continue
            result.append((rel, Path(entry.path), st))

    visit(subtree)
    return result


def session_id_from_name(name: str) -> str:
    stem = re.sub(r"\.(?:jsonl?|pb|bin|md|txt)$", "", name, flags=re.IGNORECASE)
    match = UUID_RE.search(stem)
    return match.group(0) if match else (stem or "unknown")


def discover_codex(root: Path) -> List[SourceFile]:
    result: List[SourceFile] = []
    for base_name in ("sessions", "archived_sessions"):
        for rel, path, st in walk_plain_files(root, root / base_name, {".jsonl"}):
            result.append(
                SourceFile("codex", session_id_from_name(path.name), rel, path, st)
            )
    return result


def discover_workbuddy(root: Path) -> List[SourceFile]:
    result: List[SourceFile] = []
    projects = root / "projects"
    projects_stat = lstat_or_none(projects)
    if projects_stat is None:
        return result
    if is_link_stat(projects_stat) or not stat.S_ISDIR(projects_stat.st_mode):
        raise MigrationError("WorkBuddy projects 不是普通目录")
    try:
        with os.scandir(projects) as iterator:
            workspaces = sorted(list(iterator), key=lambda item: item.name)
    except OSError as exc:
        raise MigrationError(f"无法读取 WorkBuddy projects：{exc}") from exc
    for workspace in workspaces:
        ws_rel = f"projects/{workspace.name}"
        if is_excluded_relative(ws_rel + "/placeholder"):
            continue
        ws_stat = os.lstat(workspace.path)
        if is_link_stat(ws_stat):
            raise MigrationError(f"WorkBuddy 项目中拒绝链接或 junction：{ws_rel}")
        if not stat.S_ISDIR(ws_stat.st_mode):
            continue
        ws_path = Path(workspace.path)
        try:
            with os.scandir(ws_path) as iterator:
                files = sorted(list(iterator), key=lambda item: item.name)
        except OSError as exc:
            raise MigrationError(f"无法读取 WorkBuddy 项目目录：{ws_rel}（{exc}）") from exc
        for file_entry in files:
            rel = f"{ws_rel}/{file_entry.name}"
            if is_excluded_relative(rel):
                continue
            st = os.lstat(file_entry.path)
            if is_link_stat(st):
                raise MigrationError(f"WorkBuddy 会话中拒绝链接或 junction：{rel}")
            if not stat.S_ISREG(st.st_mode):
                continue
            if Path(file_entry.name).suffix.lower() != ".jsonl":
                continue
            path = Path(file_entry.path)
            result.append(
                SourceFile("workbuddy", session_id_from_name(file_entry.name), rel, path, st)
            )
    return result


def discover_antigravity(root: Path) -> List[SourceFile]:
    result: List[SourceFile] = []
    for rel, path, st in walk_plain_files(root, root / "conversations", None):
        result.append(
            SourceFile("antigravity", session_id_from_name(path.name), rel, path, st)
        )
    brain = root / "brain"
    brain_stat = lstat_or_none(brain)
    if brain_stat is None:
        return result
    if is_link_stat(brain_stat) or not stat.S_ISDIR(brain_stat.st_mode):
        raise MigrationError("Antigravity brain 不是普通目录")
    try:
        with os.scandir(brain) as iterator:
            sessions = sorted(list(iterator), key=lambda item: item.name)
    except OSError as exc:
        raise MigrationError(f"无法读取 Antigravity brain：{exc}") from exc
    for session_entry in sessions:
        session_id = session_entry.name
        if is_excluded_relative(f"brain/{session_id}/placeholder"):
            continue
        session_stat = os.lstat(session_entry.path)
        if is_link_stat(session_stat):
            raise MigrationError(f"Antigravity brain 中拒绝链接或 junction：{session_id}")
        if not stat.S_ISDIR(session_stat.st_mode):
            continue
        current = Path(session_entry.path)
        ok = True
        components = (".system_generated", "logs", "transcript.jsonl")
        for index, component in enumerate(components):
            current = current / component
            st = lstat_or_none(current)
            if st is None:
                ok = False
                break
            if is_link_stat(st):
                raise MigrationError(
                    f"Antigravity transcript 路径拒绝链接或 junction：{session_id}"
                )
            if index < len(components) - 1:
                if not stat.S_ISDIR(st.st_mode):
                    ok = False
                    break
            else:
                if not stat.S_ISREG(st.st_mode):
                    ok = False
                    break
        if not ok:
            continue
        rel = f"brain/{session_id}/.system_generated/logs/transcript.jsonl"
        result.append(
            SourceFile("antigravity", session_id, rel, current, lstat_or_none(current))  # type: ignore[arg-type]
        )
    return result


def discover_sessions(roots: Dict[str, Path]) -> List[SourceFile]:
    results: List[SourceFile] = []
    for tool_id in TOOLS:
        if tool_id not in roots:
            continue
        root = roots[tool_id]
        if tool_id == "codex":
            results.extend(discover_codex(root))
        elif tool_id == "workbuddy":
            results.extend(discover_workbuddy(root))
        elif tool_id == "antigravity":
            results.extend(discover_antigravity(root))
    results.sort(key=lambda item: (item.tool_id, item.rel))
    if len({(item.tool_id, item.rel) for item in results}) != len(results):
        raise MigrationError("会话选择出现重复路径")
    return results


def active_lock_reason(
    tool_id: str, root: Path, session_id: str, now_ns: int
) -> Optional[str]:
    if tool_id == "codex":
        for folder_name in ("thread-writer-locks", "project-metadata-locks"):
            folder = root / folder_name
            st = lstat_or_none(folder)
            if st is None:
                continue
            if is_link_stat(st) or not stat.S_ISDIR(st.st_mode):
                return f"{folder_name} 不是普通目录，无法确认活动写入"
            try:
                names = os.listdir(folder)
            except OSError:
                return f"{folder_name} 无法读取，无法确认活动写入"
            if session_id and any(session_id in name for name in names):
                return f"Codex {folder_name} 含当前会话锁"
        return None
    if tool_id == "workbuddy":
        # 与适配器一致，以 workbuddy.db-wal 为活动依据；额外把近期 -shm/-journal 也视为活动写入。
        for sidecar_name in (
            "workbuddy.db-wal",
            "workbuddy.db-shm",
            "workbuddy.db-journal",
        ):
            sidecar = root / sidecar_name
            st = lstat_or_none(sidecar)
            if st is None:
                continue
            if is_link_stat(st) or not stat.S_ISREG(st.st_mode):
                return f"WorkBuddy {sidecar_name} 不可安全读取，视为活动写入"
            if now_ns - int(st.st_mtime_ns) <= ACTIVE_WINDOW_NS:
                return f"WorkBuddy {sidecar_name} 处于近期活动窗口"
        return None
    if tool_id == "antigravity":
        presence = root / "presence"
        st = lstat_or_none(presence)
        if st is None:
            return None
        if is_link_stat(st) or not stat.S_ISDIR(st.st_mode):
            return "Antigravity presence 不是普通目录，无法确认活动写入"
        try:
            names = os.listdir(presence)
        except OSError:
            return "Antigravity presence 无法读取，无法确认活动写入"
        if f"{session_id}.lock" in names:
            return "Antigravity presence 含当前会话锁"
        return None
    return "未知工具"


def assert_sources_idle(sources: Sequence[SourceFile], roots: Dict[str, Path]) -> None:
    now_ns = time.time_ns()
    for source in sources:
        reason = active_lock_reason(
            source.tool_id, roots[source.tool_id], source.session_id, now_ns
        )
        if reason:
            raise MigrationError(
                f"{source.tool_id} 会话 {source.session_id} 活动写入受保护：{reason}"
            )


def validate_source_root(tool_id: str, path: Path) -> Path:
    absolute = Path(os.path.abspath(str(path)))
    if is_filesystem_root(absolute):
        raise MigrationError(f"{tool_id} 来源根目录不能是文件系统根")
    if is_unc(absolute):
        raise MigrationError(f"{tool_id} 来源根目录拒绝 UNC/共享路径")
    assert_no_link_chain(absolute)
    st = lstat_or_none(absolute)
    if st is None:
        raise MigrationError(f"{tool_id} 来源根目录不存在：{absolute}")
    if is_link_stat(st) or not stat.S_ISDIR(st.st_mode):
        raise MigrationError(f"{tool_id} 来源根目录不是普通目录：{absolute}")
    return absolute


def normalize_source_roots(roots: Dict[str, Path]) -> Dict[str, Path]:
    normalized: Dict[str, Path] = {}
    for tool_id, value in roots.items():
        if tool_id not in TOOLS:
            raise MigrationError(f"未知工具：{tool_id}")
        normalized[tool_id] = validate_source_root(tool_id, Path(value))
    if not normalized:
        raise MigrationError("至少显式指定一个来源根目录")
    items = list(normalized.items())
    for index, (left_tool, left) in enumerate(items):
        for right_tool, right in items[index + 1 :]:
            if is_within(left, right) or is_within(right, left):
                raise MigrationError(
                    f"来源根目录不能互相包含：{left_tool} 与 {right_tool}"
                )
    return normalized


def build_manifest(entries: List[Dict[str, object]], roots: Dict[str, Path]) -> Dict[str, object]:
    ordered = sorted(entries, key=lambda item: (item["toolId"], item["sourceRelativePath"]))
    return {
        "version": 1,
        "kind": MANIFEST_KIND,
        "createdAt": utc_now_iso(),
        "scope": {
            "tools": [tool for tool in TOOLS if tool in roots],
            "selection": {
                "codex": "sessions/**/*.jsonl, archived_sessions/**/*.jsonl",
                "workbuddy": "projects/<workspace>/<id>.jsonl",
                "antigravity": "conversations/**, brain/<id>/.system_generated/logs/transcript.jsonl",
            },
            "excluded": "数据库/WAL、索引、设置、凭证密钥、记忆、技能插件、附件与工作区产物、范围外文件",
        },
        "entries": ordered,
        "totals": {
            "files": len(ordered),
            "bytes": sum(int(item["sizeBytes"]) for item in ordered),
        },
        "boundaries": BOUNDARIES,
    }


def verify_sources_match(
    sources: Sequence[SourceFile], entries: Sequence[Dict[str, object]]
) -> None:
    by_key = {(entry["toolId"], entry["sourceRelativePath"]): entry for entry in entries}
    for source in sources:
        entry = by_key.get((source.tool_id, source.rel))
        if entry is None:
            raise MigrationError(f"清单缺少来源条目：{source.tool_id}:{source.rel}")
        current = lstat_or_none(source.path)
        if current is None or identity(current) != identity(source.stat):
            raise MigrationError(f"来源文件在复制期间发生变化：{source.rel}")
        digest, _ = digest_checked(source.path, f"来源文件 {source.rel}")
        if digest != entry["sha256"] or int(source.stat.st_size) != int(entry["sizeBytes"]):
            raise MigrationError(f"来源摘要与清单不一致：{source.rel}")


def copy_sessions(roots: Dict[str, Path], target: Path) -> Dict[str, object]:
    normalized_roots = normalize_source_roots(roots)
    target_path = Path(os.path.abspath(str(target)))
    if is_filesystem_root(target_path):
        raise MigrationError("迁移目标不能是文件系统根目录")
    if is_unc(target_path):
        raise MigrationError("迁移目标拒绝 UNC/共享路径")
    for tool_id, root in normalized_roots.items():
        if is_within(target_path, root) or is_within(root, target_path):
            raise MigrationError(f"迁移目标不能与 {tool_id} 来源根目录重叠")
    sources = discover_sessions(normalized_roots)
    if not sources:
        raise MigrationError("未找到符合范围的会话数据")
    assert_sources_idle(sources, normalized_roots)

    created_dirs = ensure_empty_destination(target_path, "迁移目标目录")
    created_files: List[Path] = []
    try:
        entries: List[Dict[str, object]] = []
        for source in sources:
            source_rel = validate_relative_path(source.rel)
            copy_rel = validate_relative_path(f"{source.tool_id}/{source_rel}")
            parent_parts = copy_rel.split("/")[:-1]
            mkdirs_under(target_path, parent_parts, created_dirs)
            dest = join_relative(target_path, copy_rel)
            info = copy_regular_exclusive(
                source.path,
                dest,
                max_bytes=MAX_SESSION_BYTES,
            )
            created_files.append(dest)
            entries.append(
                {
                    "toolId": source.tool_id,
                    "sessionId": source.session_id,
                    "sourceRelativePath": source_rel,
                    "copyRelativePath": copy_rel,
                    "sizeBytes": int(info["sizeBytes"]),
                    "sha256": str(info["sha256"]),
                    "sourceModifiedAt": str(info["modifiedAt"]),
                }
            )
        assert_sources_idle(sources, normalized_roots)
        verify_sources_match(sources, entries)
        manifest = build_manifest(entries, normalized_roots)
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
        return {
            "ok": True,
            "command": "copy",
            "tools": [tool for tool in TOOLS if tool in normalized_roots],
            "files": len(entries),
            "bytes": sum(int(entry["sizeBytes"]) for entry in entries),
            "manifestPath": str(manifest_path),
            "manifestSha256": manifest_sha,
            "boundary": BOUNDARIES,
        }
    except Exception:
        cleanup_created(created_files, created_dirs)
        raise


def validate_manifest(document: object) -> Dict[str, object]:
    if not isinstance(document, dict):
        raise MigrationError("迁移清单不是 JSON 对象")
    if document.get("version") != 1 or isinstance(document.get("version"), bool):
        raise MigrationError("迁移清单版本不受支持")
    if document.get("kind") != MANIFEST_KIND:
        raise MigrationError("迁移清单类型不受支持")
    if "createdAt" in document and not isinstance(document.get("createdAt"), str):
        raise MigrationError("迁移清单 createdAt 无效")
    entries = document.get("entries")
    if not isinstance(entries, list) or not entries:
        raise MigrationError("迁移清单 entries 为空或格式错误")
    if len(entries) > 100_000:
        raise MigrationError("迁移清单条目过多")
    seen_copy: Set[str] = set()
    seen_source: Set[Tuple[str, str]] = set()
    total_bytes = 0
    for raw in entries:
        if not isinstance(raw, dict):
            raise MigrationError("迁移清单条目不是对象")
        required = {
            "toolId",
            "sessionId",
            "sourceRelativePath",
            "copyRelativePath",
            "sizeBytes",
            "sha256",
            "sourceModifiedAt",
        }
        if not required.issubset(raw.keys()):
            raise MigrationError("迁移清单条目缺少字段")
        tool_id = raw.get("toolId")
        if tool_id not in TOOLS:
            raise MigrationError("迁移清单含未知工具")
        session_id = raw.get("sessionId")
        if (
            not isinstance(session_id, str)
            or not session_id.strip()
            or len(session_id) > 512
            or any(ord(ch) < 32 for ch in session_id)
        ):
            raise MigrationError("迁移清单 sessionId 无效")
        source_rel = validate_relative_path(raw.get("sourceRelativePath"))  # type: ignore[arg-type]
        copy_rel = validate_relative_path(raw.get("copyRelativePath"))  # type: ignore[arg-type]
        if copy_rel != f"{tool_id}/{source_rel}":
            raise MigrationError("迁移清单 copyRelativePath 与来源不对应")
        size_bytes = raw.get("sizeBytes")
        if (
            not isinstance(size_bytes, int)
            or isinstance(size_bytes, bool)
            or size_bytes < 0
            or size_bytes > MAX_SESSION_BYTES
        ):
            raise MigrationError("迁移清单 sizeBytes 无效")
        digest = raw.get("sha256")
        if not isinstance(digest, str) or not SHA256_RE.match(digest):
            raise MigrationError("迁移清单 sha256 无效")
        if not isinstance(raw.get("sourceModifiedAt"), str):
            raise MigrationError("迁移清单 sourceModifiedAt 无效")
        if copy_rel in seen_copy:
            raise MigrationError("迁移清单含重复 copyRelativePath")
        source_key = (tool_id, source_rel)
        if source_key in seen_source:
            raise MigrationError("迁移清单含重复来源路径")
        seen_copy.add(copy_rel)
        seen_source.add(source_key)
        total_bytes += size_bytes
    totals = document.get("totals")
    if totals is not None:
        if (
            not isinstance(totals, dict)
            or totals.get("files") != len(entries)
            or totals.get("bytes") != total_bytes
        ):
            raise MigrationError("迁移清单 totals 与条目不一致")
    boundaries = document.get("boundaries")
    if boundaries is not None and (
        not isinstance(boundaries, list)
        or any(not isinstance(line, str) for line in boundaries)
    ):
        raise MigrationError("迁移清单 boundaries 格式无效")
    return document


def read_json_regular(path: Path, label: str, max_bytes: int) -> Tuple[object, bytes, str]:
    st = lstat_or_none(path)
    if st is None:
        raise MigrationError(f"{label}不存在：{path}")
    if is_link_stat(st) or not stat.S_ISREG(st.st_mode):
        raise MigrationError(f"{label}不是安全的普通文件")
    if int(getattr(st, "st_nlink", 1)) != 1:
        raise MigrationError(f"{label}存在额外硬链接")
    if st.st_size > max_bytes:
        raise MigrationError(f"{label}超过大小限制")
    assert_no_link_chain(path)
    try:
        with open(path, "rb") as handle:
            opened = os.fstat(handle.fileno())
            if (
                int(getattr(opened, "st_dev", 0)) != int(getattr(st, "st_dev", 0))
                or int(getattr(opened, "st_ino", 0)) != int(getattr(st, "st_ino", 0))
            ):
                raise MigrationError(f"{label}在打开时发生变化")
            data = handle.read(max_bytes + 1)
    except MigrationError:
        raise
    except OSError as exc:
        raise MigrationError(f"无法读取{label}：{exc}") from exc
    after = lstat_or_none(path)
    if after is None or identity(st) != identity(after) or len(data) > max_bytes:
        raise MigrationError(f"{label}在校验期间发生变化")
    try:
        document = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MigrationError(f"{label}不是有效 UTF-8 JSON：{exc}") from exc
    return document, data, sha256_bytes(data)


def read_manifest_file(path: Path) -> Tuple[Dict[str, object], str]:
    document, _, digest = read_json_regular(path, "迁移清单", MAX_MANIFEST_BYTES)
    manifest = validate_manifest(document)
    return manifest, digest


def resolve_manifest_path(value: object, copy_root_hint: Optional[object] = None) -> Tuple[Path, Path]:
    raw = Path(os.path.abspath(str(value)))
    st = lstat_or_none(raw)
    if st is not None and stat.S_ISDIR(st.st_mode) and not is_link_stat(st):
        if raw.name == MANIFEST_DIR:
            raw = raw / MANIFEST_NAME
        else:
            raw = raw / MANIFEST_DIR / MANIFEST_NAME
    if copy_root_hint is not None:
        root = Path(os.path.abspath(str(copy_root_hint)))
    elif raw.parent.name == MANIFEST_DIR:
        root = raw.parent.parent
    else:
        raise MigrationError("请用 --copy-root 指定迁移副本根目录")
    return raw, root


def ancestors_of(rel: str) -> Set[str]:
    parts = rel.split("/")[:-1]
    result: Set[str] = set()
    current: List[str] = []
    for part in parts:
        current.append(part)
        result.add("/".join(current))
    return result


def assert_plain_tree_root(root: Path, label: str) -> None:
    if is_filesystem_root(root):
        raise MigrationError(f"{label}不能是文件系统根目录")
    if is_unc(root):
        raise MigrationError(f"{label}拒绝 UNC/共享路径")
    assert_no_link_chain(root)
    st = lstat_or_none(root)
    if st is None:
        raise MigrationError(f"{label}不存在")
    if is_link_stat(st) or not stat.S_ISDIR(st.st_mode):
        raise MigrationError(f"{label}不是普通目录")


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
        rel = str(entry["copyRelativePath"])
        expected[rel] = entry
    allowed_files = set(expected.keys()) | set(metadata_files.keys())
    allowed_dirs: Set[str] = set()
    for rel in allowed_files:
        allowed_dirs |= ancestors_of(rel)

    assert_plain_tree_root(tree_root, "校验目录")
    for rel, entry in expected.items():
        target = join_relative(tree_root, rel)
        current = tree_root
        for part in rel.split("/"):
            current = current / part
            st = lstat_or_none(current)
            if st is None:
                raise MigrationError(f"副本文件缺失：{rel}")
            if is_link_stat(st):
                raise MigrationError(f"副本路径含链接或 junction：{rel}")
        st = lstat_or_none(target)
        if st is None or not stat.S_ISREG(st.st_mode):
            raise MigrationError(f"副本条目不是普通文件：{rel}")
        if int(getattr(st, "st_nlink", 1)) != 1:
            raise MigrationError(f"副本条目存在额外硬链接：{rel}")
        if int(st.st_size) != int(entry["sizeBytes"]):
            raise MigrationError(f"副本大小与清单不符：{rel}")
        digest, _ = digest_checked(target, f"副本文件 {rel}")
        if digest != entry["sha256"]:
            raise MigrationError(f"副本摘要与清单不符：{rel}")

    for rel, expected_digest in metadata_files.items():
        target = join_relative(tree_root, rel)
        st = lstat_or_none(target)
        if st is None:
            raise MigrationError(f"元数据文件缺失：{rel}")
        if is_link_stat(st) or not stat.S_ISREG(st.st_mode):
            raise MigrationError(f"元数据文件不是普通文件：{rel}")
        if int(getattr(st, "st_nlink", 1)) != 1:
            raise MigrationError(f"元数据文件存在额外硬链接：{rel}")
        if expected_digest is not None:
            digest, _ = digest_checked(
                target, f"元数据文件 {rel}", max_bytes=MAX_MANIFEST_BYTES
            )
            if digest != expected_digest:
                raise MigrationError(f"元数据文件摘要与预期不符：{rel}")

    def scan(directory: Path, prefix: str) -> None:
        try:
            with os.scandir(directory) as iterator:
                entries_on_disk = sorted(list(iterator), key=lambda item: item.name)
        except OSError as exc:
            raise MigrationError(f"无法读取校验目录：{directory.name}（{exc}）") from exc
        for item in entries_on_disk:
            rel = f"{prefix}/{item.name}" if prefix else item.name
            try:
                st = os.lstat(item.path)
            except OSError as exc:
                raise MigrationError(f"无法检查校验条目：{rel}（{exc}）") from exc
            if is_link_stat(st):
                raise MigrationError(f"校验目录含链接或 junction：{rel}")
            if stat.S_ISDIR(st.st_mode):
                if rel not in allowed_dirs:
                    raise MigrationError(f"校验目录含范围外目录：{rel}")
                scan(Path(item.path), rel)
            elif stat.S_ISREG(st.st_mode):
                if rel not in allowed_files:
                    raise MigrationError(f"校验目录含范围外文件：{rel}")
            else:
                raise MigrationError(f"校验目录含非普通条目：{rel}")

    scan(tree_root, "")


def verify_copy(
    manifest_arg: object,
    copy_root_hint: Optional[object] = None,
    expected_sha256: Optional[str] = None,
) -> Dict[str, object]:
    manifest_path, copy_root = resolve_manifest_path(manifest_arg, copy_root_hint)
    manifest, manifest_sha = read_manifest_file(manifest_path)
    if expected_sha256 is not None and manifest_sha != expected_sha256.lower():
        raise MigrationError("迁移清单摘要与预期不符")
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
        "bytes": sum(int(entry["sizeBytes"]) for entry in entries if isinstance(entry, dict)),
        "manifestPath": str(manifest_path),
        "manifestSha256": manifest_sha,
    }


def verify_manifest_source_root(
    manifest: Dict[str, object], tool_id: str, root_value: object
) -> int:
    root = validate_source_root(tool_id, Path(root_value))
    discovered = discover_sessions({tool_id: root})
    entries = [
        entry
        for entry in manifest["entries"]  # type: ignore[index]
        if isinstance(entry, dict) and entry.get("toolId") == tool_id
    ]
    by_rel = {str(entry["sourceRelativePath"]): entry for entry in entries}
    discovered_by_rel = {source.rel: source for source in discovered}
    if set(by_rel.keys()) != set(discovered_by_rel.keys()):
        raise MigrationError(f"{tool_id} 来源根目录与迁移清单条目不匹配")
    for rel, entry in by_rel.items():
        source = discovered_by_rel[rel]
        digest, _ = digest_checked(source.path, f"来源文件 {rel}")
        if digest != entry["sha256"] or int(source.stat.st_size) != int(entry["sizeBytes"]):
            raise MigrationError(f"{tool_id} 来源文件摘要与清单不符：{rel}")
    return len(entries)


def validate_restore_receipt(
    receipt_path: Path, manifest: Dict[str, object], manifest_sha: str
) -> Dict[str, object]:
    document, _, _ = read_json_regular(
        receipt_path, "恢复回执", MAX_MANIFEST_BYTES
    )
    if not isinstance(document, dict):
        raise MigrationError("恢复回执不是 JSON 对象")
    if document.get("version") != 1 or document.get("kind") != RECEIPT_KIND:
        raise MigrationError("恢复回执版本或类型无效")
    if document.get("manifestSha256") != manifest_sha:
        raise MigrationError("恢复回执绑定的迁移清单摘要不符")
    entries = manifest["entries"]
    assert isinstance(entries, list)
    expected: Dict[str, Tuple[str, str, int, str]] = {}
    for entry in entries:
        assert isinstance(entry, dict)
        expected[str(entry["copyRelativePath"])] = (
            str(entry["toolId"]),
            str(entry["sessionId"]),
            int(entry["sizeBytes"]),
            str(entry["sha256"]),
        )
    receipt_entries = document.get("entries")
    if not isinstance(receipt_entries, list) or len(receipt_entries) != len(expected):
        raise MigrationError("恢复回执条目数量与迁移清单不符")
    seen: Set[str] = set()
    total_bytes = 0
    for item in receipt_entries:
        if not isinstance(item, dict):
            raise MigrationError("恢复回执条目不是对象")
        rel = validate_relative_path(item.get("copyRelativePath"))  # type: ignore[arg-type]
        if rel in seen:
            raise MigrationError("恢复回执含重复条目")
        seen.add(rel)
        signature = (
            item.get("toolId"),
            item.get("sessionId"),
            item.get("sizeBytes"),
            item.get("sha256"),
        )
        if rel not in expected or signature != expected[rel]:
            raise MigrationError("恢复回执条目与迁移清单不符")
        total_bytes += int(item["sizeBytes"])
    if seen != set(expected.keys()):
        raise MigrationError("恢复回执条目不完整")
    totals = document.get("totals")
    if totals is not None:
        if (
            not isinstance(totals, dict)
            or totals.get("files") != len(expected)
            or totals.get("bytes") != total_bytes
        ):
            raise MigrationError("恢复回执 totals 无效")
    return document


def restore_rehearsal(
    manifest_arg: object,
    restore_dir: object,
    copy_root_hint: Optional[object] = None,
    expected_sha256: Optional[str] = None,
) -> Dict[str, object]:
    manifest_path, copy_root = resolve_manifest_path(manifest_arg, copy_root_hint)
    manifest, manifest_sha = read_manifest_file(manifest_path)
    if expected_sha256 is not None and manifest_sha != expected_sha256.lower():
        raise MigrationError("迁移清单摘要与预期不符")
    verify_tree_against_manifest(
        manifest,
        copy_root,
        {f"{MANIFEST_DIR}/{MANIFEST_NAME}": manifest_sha},
    )
    restore_root = Path(os.path.abspath(str(restore_dir)))
    if is_filesystem_root(restore_root):
        raise MigrationError("恢复目录不能是文件系统根目录")
    if is_within(restore_root, copy_root) or is_within(copy_root, restore_root):
        raise MigrationError("恢复目录不能与迁移副本目录重叠")
    created_dirs = ensure_empty_destination(restore_root, "恢复目录")
    created_files: List[Path] = []
    try:
        entries = manifest["entries"]
        assert isinstance(entries, list)
        for entry in entries:
            assert isinstance(entry, dict)
            rel = validate_relative_path(entry["copyRelativePath"])
            parent_parts = rel.split("/")[:-1]
            mkdirs_under(restore_root, parent_parts, created_dirs)
            source = join_relative(copy_root, rel)
            dest = join_relative(restore_root, rel)
            info = copy_regular_exclusive(
                source,
                dest,
                expected_sha256=str(entry["sha256"]),
                max_bytes=MAX_SESSION_BYTES,
            )
            if int(info["sizeBytes"]) != int(entry["sizeBytes"]):
                raise MigrationError(f"恢复文件大小与清单不符：{rel}")
            created_files.append(dest)
        mkdirs_under(restore_root, (MANIFEST_DIR,), created_dirs)
        receipt_entries = [
            {
                "toolId": entry["toolId"],
                "sessionId": entry["sessionId"],
                "copyRelativePath": entry["copyRelativePath"],
                "sizeBytes": entry["sizeBytes"],
                "sha256": entry["sha256"],
            }
            for entry in entries
            if isinstance(entry, dict)
        ]
        receipt = {
            "version": 1,
            "kind": RECEIPT_KIND,
            "createdAt": utc_now_iso(),
            "manifestSha256": manifest_sha,
            "entries": sorted(
                receipt_entries, key=lambda item: (item["toolId"], item["copyRelativePath"])
            ),
            "totals": {
                "files": len(receipt_entries),
                "bytes": sum(int(item["sizeBytes"]) for item in receipt_entries),
            },
        }
        receipt_path = restore_root / MANIFEST_DIR / RESTORE_RECEIPT_NAME
        write_exclusive(receipt_path, canonical_json_bytes(receipt), created_files)
        verify_tree_against_manifest(
            manifest,
            restore_root,
            {f"{MANIFEST_DIR}/{RESTORE_RECEIPT_NAME}": None},
        )
        validate_restore_receipt(receipt_path, manifest, manifest_sha)
        return {
            "ok": True,
            "command": "restore",
            "files": len(entries),
            "bytes": sum(int(entry["sizeBytes"]) for entry in entries if isinstance(entry, dict)),
            "restoreDir": str(restore_root),
            "receiptPath": str(receipt_path),
            "manifestSha256": manifest_sha,
            "boundary": BOUNDARIES,
        }
    except Exception:
        cleanup_created(created_files, created_dirs)
        raise


def verify_restore(
    manifest_arg: object,
    restore_dir: object,
    expected_sha256: Optional[str] = None,
) -> Dict[str, object]:
    manifest_path, _ = resolve_manifest_path(manifest_arg)
    manifest, manifest_sha = read_manifest_file(manifest_path)
    if expected_sha256 is not None and manifest_sha != expected_sha256.lower():
        raise MigrationError("迁移清单摘要与预期不符")
    restore_root = Path(os.path.abspath(str(restore_dir)))
    receipt_rel = f"{MANIFEST_DIR}/{RESTORE_RECEIPT_NAME}"
    verify_tree_against_manifest(manifest, restore_root, {receipt_rel: None})
    validate_restore_receipt(restore_root / MANIFEST_DIR / RESTORE_RECEIPT_NAME, manifest, manifest_sha)
    entries = manifest["entries"]
    assert isinstance(entries, list)
    return {
        "ok": True,
        "command": "verify-restore",
        "files": len(entries),
        "bytes": sum(int(entry["sizeBytes"]) for entry in entries if isinstance(entry, dict)),
        "restoreDir": str(restore_root),
        "manifestSha256": manifest_sha,
    }


def write_synthetic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "xb") as handle:
        handle.write(data)
    # 固定合成样本时间，避免 WorkBuddy 活动窗口干扰主样本。
    try:
        old = 1_735_689_600
        os.utime(path, (old, old))
    except OSError:
        pass


def create_synthetic_roots(base: Path) -> Dict[str, Path]:
    ag_root = base / "antigravity"
    codex_root = base / "codex"
    wb_root = base / "workbuddy"
    ag_id = "a1111111-1111-4111-8111-111111111111"
    ag_conv = "a2222222-2222-4222-8222-222222222222"
    codex_id = "c2222222-2222-4222-8222-222222222222"
    codex_arch = "c3333333-3333-4333-8333-333333333333"
    wb_id = "d3333333-3333-4333-8333-333333333333"

    codex_rows = b"\n".join(
        [
            json.dumps(
                {
                    "type": "session_meta",
                    "payload": {
                        "id": codex_id,
                        "cwd": "synthetic-project",
                        "title": "合成 Codex 会话",
                    },
                },
                ensure_ascii=False,
            ).encode("utf-8"),
            json.dumps(
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "user",
                        "content": [{"type": "input_text", "text": "合成问题-Codex"}],
                    },
                },
                ensure_ascii=False,
            ).encode("utf-8"),
            json.dumps(
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "合成回答-Codex"}],
                    },
                },
                ensure_ascii=False,
            ).encode("utf-8"),
        ]
    ) + b"\n"
    write_synthetic(codex_root / "sessions" / "2026" / "01" / "01" / f"{codex_id}.jsonl", codex_rows)
    write_synthetic(
        codex_root / "archived_sessions" / f"{codex_arch}.jsonl",
        codex_rows.replace(codex_id.encode("ascii"), codex_arch.encode("ascii")),
    )
    write_synthetic(codex_root / "session_index.jsonl", b'{"id":"synthetic","thread_name":"x"}\n')
    write_synthetic(codex_root / "state_5.sqlite", b"SYNTHETIC-STATE-DB-NOT-READ")
    write_synthetic(codex_root / ".sandbox-secrets" / "token.txt", b"SYNTHETIC-SECRET-NOT-READ\n")
    write_synthetic(codex_root / "auth.json", b'{"token":"synthetic-not-read"}\n')
    write_synthetic(codex_root / "config.toml", b'model = "synthetic"\n')
    write_synthetic(codex_root / "attachments" / codex_id / "note.txt", b"outside-session-scope\n")

    wb_rows = b"\n".join(
        [
            json.dumps(
                {"type": "message", "role": "user", "content": "合成问题-WorkBuddy", "sessionId": wb_id},
                ensure_ascii=False,
            ).encode("utf-8"),
            json.dumps(
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "合成回答-WorkBuddy"}],
                    "sessionId": wb_id,
                },
                ensure_ascii=False,
            ).encode("utf-8"),
        ]
    ) + b"\n"
    write_synthetic(wb_root / "projects" / "demo-project" / f"{wb_id}.jsonl", wb_rows)
    write_synthetic(wb_root / "workbuddy.db", b"SYNTHETIC-DB-NOT-READ")
    write_synthetic(wb_root / "settings.json", b'{"token":"synthetic-not-read"}\n')
    write_synthetic(wb_root / "mcp.json", b'{"servers":{}}\n')
    write_synthetic(wb_root / "auth" / "token.txt", b"SYNTHETIC-SECRET-NOT-READ\n")
    write_synthetic(wb_root / "memory" / "MEMORY.md", b"synthetic protected memory\n")
    write_synthetic(wb_root / "sessions" / "loose.json", b'{"not":"a session transcript"}\n')
    write_synthetic(wb_root / "projects" / "demo-project" / "settings.json", b"{}\n")
    write_synthetic(wb_root / "projects" / "demo-project" / "notes.txt", b"not jsonl\n")

    ag_rows = b"\n".join(
        [
            json.dumps({"type": "USER_INPUT", "content": "合成问题-Antigravity"}, ensure_ascii=False).encode("utf-8"),
            json.dumps({"type": "PLANNER_RESPONSE", "content": "合成回答-Antigravity"}, ensure_ascii=False).encode("utf-8"),
        ]
    ) + b"\n"
    write_synthetic(
        ag_root / "brain" / ag_id / ".system_generated" / "logs" / "transcript.jsonl",
        ag_rows,
    )
    write_synthetic(ag_root / "conversations" / f"{ag_conv}.pb", b"SYNTHETIC-CONVERSATION-RECORD\n")
    write_synthetic(ag_root / "conversations" / "settings.json", b'{"token":"synthetic-not-read"}\n')
    write_synthetic(ag_root / "conversations" / "token.json", b'{"token":"synthetic-not-read"}\n')
    write_synthetic(ag_root / "conversation_summaries.db", b"SYNTHETIC-SUMMARY-DB-NOT-READ")
    write_synthetic(ag_root / "annotations" / f"{ag_id}.pbtxt", b"title: synthetic\n")
    write_synthetic(ag_root / "antigravity_state.pbtxt", b"state: synthetic\n")
    write_synthetic(ag_root / "installation_id", b"synthetic-installation\n")
    write_synthetic(ag_root / "daemon" / "state.json", b"{}\n")
    write_synthetic(ag_root / "cache" / "blob.bin", b"synthetic-cache\n")
    (ag_root / "presence").mkdir(parents=True, exist_ok=True)
    return {"antigravity": ag_root, "codex": codex_root, "workbuddy": wb_root}


def snapshot_tree_metadata(root: Path) -> List[Tuple[str, int, int, int, int]]:
    result: List[Tuple[str, int, int, int, int]] = []
    for directory, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        for name in dirnames + filenames:
            path = Path(directory) / name
            st = os.lstat(path)
            rel = path.relative_to(root).as_posix()
            kind = stat.S_IFMT(st.st_mode)
            result.append(
                (
                    rel,
                    int(kind),
                    int(st.st_size) if stat.S_ISREG(st.st_mode) else 0,
                    int(st.st_mtime_ns),
                    int(getattr(st, "st_nlink", 1)),
                )
            )
    return result


def make_locked_fixture(base: Path, tool_id: str) -> Path:
    root = base / f"locked-{tool_id}"
    root.mkdir(parents=True, exist_ok=False)
    if tool_id == "codex":
        session_id = "e1111111-1111-4111-8111-111111111111"
        write_synthetic(root / "sessions" / f"{session_id}.jsonl", b'{"type":"session_meta"}\n')
        lock_dir = root / "thread-writer-locks"
        lock_dir.mkdir()
        (lock_dir / f"{session_id}.lock").write_bytes(b"")
    elif tool_id == "workbuddy":
        session_id = "e2222222-2222-4222-8222-222222222222"
        session = root / "projects" / "demo" / f"{session_id}.jsonl"
        write_synthetic(session, b'{"type":"message","role":"user","content":"x"}\n')
        # 近期 WAL 表示客户端可能在活动写入；脚本不得读取其内容。
        wal = root / "workbuddy.db-wal"
        with open(wal, "xb") as handle:
            handle.write(b"SYNTHETIC-ACTIVE-WAL-NOT-READ")
        now = time.time()
        os.utime(wal, (now, now))
    elif tool_id == "antigravity":
        session_id = "e3333333-3333-4333-8333-333333333333"
        write_synthetic(
            root / "brain" / session_id / ".system_generated" / "logs" / "transcript.jsonl",
            b'{"type":"USER_INPUT","content":"x"}\n',
        )
        presence = root / "presence"
        presence.mkdir()
        (presence / f"{session_id}.lock").write_bytes(b"")
    return root


def run_rehearsal(keep: bool = False) -> Dict[str, object]:
    temp_root = Path(tempfile.mkdtemp(prefix="agentbay-p0-migration-")).resolve()
    try:
        isolated = temp_root / "isolated"
        roots = create_synthetic_roots(isolated)
        before = {tool: snapshot_tree_metadata(root) for tool, root in roots.items()}
        target = temp_root / "migration-copy"
        copy_report = copy_sessions(roots, target)
        manifest_path = Path(str(copy_report["manifestPath"]))
        manifest, manifest_sha = read_manifest_file(manifest_path)
        entries = manifest["entries"]
        assert isinstance(entries, list)
        expected_rels = {
            "codex/sessions/2026/01/01/c2222222-2222-4222-8222-222222222222.jsonl",
            "codex/archived_sessions/c3333333-3333-4333-8333-333333333333.jsonl",
            "workbuddy/projects/demo-project/d3333333-3333-4333-8333-333333333333.jsonl",
            "antigravity/brain/a1111111-1111-4111-8111-111111111111/.system_generated/logs/transcript.jsonl",
            "antigravity/conversations/a2222222-2222-4222-8222-222222222222.pb",
        }
        actual_rels = {str(entry["copyRelativePath"]) for entry in entries if isinstance(entry, dict)}
        if actual_rels != expected_rels:
            raise RuntimeError(f"合成样本选择范围不符：{sorted(actual_rels)}")
        forbidden_fragments = (
            "settings.json",
            "mcp.json",
            "auth",
            "token",
            "secret",
            "workbuddy.db",
            "state_5.sqlite",
            "session_index.jsonl",
            "conversation_summaries.db",
            "annotations",
            "presence",
            "attachments",
            "/memory/",
        )
        if any(fragment in rel for rel in actual_rels for fragment in forbidden_fragments):
            raise RuntimeError("敏感或范围外条目进入迁移清单")

        verify_report = verify_copy(manifest_path, expected_sha256=manifest_sha)
        restore_dir = temp_root / "restore-rehearsal"
        restore_report = restore_rehearsal(
            manifest_path, restore_dir, expected_sha256=manifest_sha
        )
        restore_verify_report = verify_restore(
            manifest_path, restore_dir, expected_sha256=manifest_sha
        )

        # 再次复制到同一非空目标必须被拒绝，原清单和内容保持不变。
        manifest_bytes_before = manifest_path.read_bytes()
        try:
            copy_sessions(roots, target)
            raise RuntimeError("重复复制到已有目标未被拒绝")
        except MigrationError:
            pass
        if manifest_path.read_bytes() != manifest_bytes_before:
            raise RuntimeError("重复复制尝试改写了已有清单")

        # 已有非空目标目录和恢复目录均不得被覆盖。
        existing_target = temp_root / "existing-copy"
        existing_target.mkdir()
        sentinel = existing_target / "keep.txt"
        sentinel.write_text("synthetic-sentinel", encoding="utf-8")
        try:
            copy_sessions(roots, existing_target)
            raise RuntimeError("已有非空目标未被拒绝")
        except MigrationError:
            pass
        if sentinel.read_text(encoding="utf-8") != "synthetic-sentinel":
            raise RuntimeError("已有目标内容被改写")
        if sorted(item.name for item in existing_target.iterdir()) != ["keep.txt"]:
            raise RuntimeError("已有目标目录出现了额外文件")

        existing_restore = temp_root / "existing-restore"
        existing_restore.mkdir()
        restore_sentinel = existing_restore / "keep.txt"
        restore_sentinel.write_text("synthetic-restore-sentinel", encoding="utf-8")
        try:
            restore_rehearsal(manifest_path, existing_restore, expected_sha256=manifest_sha)
            raise RuntimeError("已有非空恢复目录未被拒绝")
        except MigrationError:
            pass
        if restore_sentinel.read_text(encoding="utf-8") != "synthetic-restore-sentinel":
            raise RuntimeError("已有恢复目录内容被改写")

        # 副本篡改必须被校验拒绝。
        tamper_target = temp_root / "tamper-copy"
        copy_sessions(roots, tamper_target)
        tamper_manifest = tamper_target / MANIFEST_DIR / MANIFEST_NAME
        tamper_doc, _ = read_manifest_file(tamper_manifest)
        tamper_entries = tamper_doc["entries"]
        assert isinstance(tamper_entries, list)
        first_entry = tamper_entries[0]
        assert isinstance(first_entry, dict)
        tampered_file = join_relative(tamper_target, str(first_entry["copyRelativePath"]))
        with open(tampered_file, "ab") as handle:
            handle.write(b"tamper")
        try:
            verify_copy(tamper_manifest)
            raise RuntimeError("篡改后的副本未被校验拒绝")
        except MigrationError:
            pass

        # 三端活动锁均必须在创建目标前拒绝。
        locked_tools: List[str] = []
        for tool_id in TOOLS:
            locked_root = make_locked_fixture(temp_root / "lock-fixtures", tool_id)
            locked_target = temp_root / f"locked-target-{tool_id}"
            try:
                copy_sessions({tool_id: locked_root}, locked_target)
                raise RuntimeError(f"{tool_id} 活动锁未被拒绝")
            except MigrationError as exc:
                if "活动写入受保护" not in str(exc):
                    raise RuntimeError(f"{tool_id} 锁拒绝原因异常：{exc}")
            if lstat_or_none(locked_target) is not None:
                raise RuntimeError(f"{tool_id} 锁拒绝后仍创建了目标目录")
            locked_tools.append(tool_id)

        after = {tool: snapshot_tree_metadata(root) for tool, root in roots.items()}
        if before != after:
            raise RuntimeError("原库/合成来源目录在迁移预演中被修改")

        report: Dict[str, object] = {
            "ok": True,
            "command": "rehearse",
            "tools": list(TOOLS),
            "selectedFiles": len(entries),
            "bytes": sum(int(entry["sizeBytes"]) for entry in entries if isinstance(entry, dict)),
            "manifestSha256": manifest_sha,
            "restoredFiles": restore_report["files"],
            "verifiedCopyFiles": verify_report["files"],
            "verifiedRestoreFiles": restore_verify_report["files"],
            "checks": {
                "syntheticScopeOnly": True,
                "excludedSecretsAndSettings": True,
                "sourceUnchanged": True,
                "noOverwriteExistingTarget": True,
                "noOverwriteExistingRestoreDir": True,
                "tamperRejected": True,
                "activeLocksRejected": locked_tools,
                "restoreRehearsalVerified": True,
            },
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
        raise MigrationError(f"--source-root 需为 TOOL=PATH：{value!r}")
    tool_id, raw_path = value.split("=", 1)
    tool_id = tool_id.strip().lower()
    if tool_id not in TOOLS:
        raise MigrationError(f"--source-root 工具无效：{tool_id!r}")
    if not raw_path.strip():
        raise MigrationError("--source-root 路径为空")
    return tool_id, Path(raw_path)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="AgentBay P0 三端原生活会话数据离线复制校验与恢复预演（仅命令行）",
        epilog="覆盖边界：\n- " + "\n- ".join(BOUNDARIES),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command")

    rehearse = sub.add_parser("rehearse", help="在隔离临时目录运行合成样本迁移与恢复预演")
    rehearse.add_argument("--keep", action="store_true", help="保留本次隔离临时目录")

    copy_parser = sub.add_parser("copy", help="从显式离线副本根目录复制所选会话到空目标")
    copy_parser.add_argument("--antigravity-root", help="Antigravity 离线副本根目录")
    copy_parser.add_argument("--codex-root", help="Codex 离线副本根目录")
    copy_parser.add_argument("--workbuddy-root", help="WorkBuddy 离线副本根目录")
    copy_parser.add_argument("--target", required=True, help="不存在或为空的目标目录")

    verify_parser = sub.add_parser("verify", help="按迁移清单校验迁移副本")
    verify_parser.add_argument("--manifest", required=True, help="迁移清单路径或含清单的目录")
    verify_parser.add_argument("--copy-root", help="迁移副本根目录（清单不在标准位置时使用）")
    verify_parser.add_argument("--expect-manifest-sha256", help="预期的清单 SHA-256")
    verify_parser.add_argument(
        "--source-root",
        action="append",
        default=[],
        metavar="TOOL=PATH",
        help="可选：同时核对显式离线来源根目录与清单一致",
    )

    restore_parser = sub.add_parser("restore", help="从已校验副本恢复到新的空目录")
    restore_parser.add_argument("--manifest", required=True, help="迁移清单路径或含清单的目录")
    restore_parser.add_argument("--copy-root", help="迁移副本根目录")
    restore_parser.add_argument("--restore-dir", required=True, help="不存在或为空的恢复目录")
    restore_parser.add_argument("--expect-manifest-sha256", help="预期的清单 SHA-256")

    verify_restore_parser = sub.add_parser(
        "verify-restore", help="校验恢复目录内容与迁移清单及恢复回执一致"
    )
    verify_restore_parser.add_argument("--manifest", required=True, help="迁移清单路径或含清单的目录")
    verify_restore_parser.add_argument("--restore-dir", required=True, help="待校验的恢复目录")
    verify_restore_parser.add_argument("--expect-manifest-sha256", help="预期的清单 SHA-256")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    command = args.command or "rehearse"
    try:
        if command == "rehearse":
            result = run_rehearsal(bool(getattr(args, "keep", False)))
        elif command == "copy":
            roots: Dict[str, Path] = {}
            for tool_id, attr in (
                ("antigravity", "antigravity_root"),
                ("codex", "codex_root"),
                ("workbuddy", "workbuddy_root"),
            ):
                raw = getattr(args, attr, None)
                if raw:
                    roots[tool_id] = Path(raw)
            result = copy_sessions(roots, Path(args.target))
        elif command == "verify":
            result = verify_copy(
                args.manifest,
                args.copy_root,
                args.expect_manifest_sha256,
            )
            if args.source_root:
                manifest_path, _ = resolve_manifest_path(args.manifest, args.copy_root)
                manifest, _ = read_manifest_file(manifest_path)
                checked: List[Dict[str, object]] = []
                for spec in args.source_root:
                    tool_id, source_root = parse_source_spec(spec)
                    count = verify_manifest_source_root(manifest, tool_id, source_root)
                    checked.append({"toolId": tool_id, "files": count})
                result["sourceRootsVerified"] = checked
        elif command == "restore":
            result = restore_rehearsal(
                args.manifest,
                args.restore_dir,
                args.copy_root,
                args.expect_manifest_sha256,
            )
        elif command == "verify-restore":
            result = verify_restore(
                args.manifest,
                args.restore_dir,
                args.expect_manifest_sha256,
            )
        else:
            raise MigrationError(f"未知命令：{command}")
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    except MigrationError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
