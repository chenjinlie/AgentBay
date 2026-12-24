#!/usr/bin/env python3
"""历史重复归档的安全隔离与回滚。

输入为 UTF-8 CSV，表头固定为：
    内容组,所属批次,字节,归档副本,原位置,SHA256

每行描述一组重复文件：
- 归档副本：位于归档根的分类子目录内，保留不动；
- 原位置：位于归档根目录下的旧版，移入归档根之外的同盘隔离目录；
- 两个文件均须位于指定归档根内，且实际字节数、SHA256 与 CSV 一致。

默认只预演，不移动文件、不创建目录、不写清单。传入 --apply 才实际执行，
执行前先写入拒绝覆盖的回滚清单；任何一步失败会尝试撤销本次已移动项。
回滚使用 --rollback <清单>，同样默认只预演，传入 --apply 才实际恢复。
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import stat
import sys
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence

CSV_FIELDS = ("内容组", "所属批次", "字节", "归档副本", "原位置", "SHA256")
MANIFEST_SCHEMA = "agentbay-p0-quarantine-manifest-v1"
CHUNK_SIZE = 1024 * 1024
FILE_ATTRIBUTE_REPARSE_POINT = 0x400


class QuarantineError(Exception):
    """预检失败、拒绝执行或执行失败。"""


@dataclass(frozen=True)
class CsvRow:
    line: int
    group: str
    batch: str
    size: int
    kept_raw: str
    source_raw: str
    sha256: str


@dataclass(frozen=True)
class MoveItem:
    group: str
    batch: str
    size: int
    sha256: str
    kept: Path
    source: Path
    destination: Path


def _abs_norm(value: str | Path) -> Path:
    return Path(os.path.abspath(os.fspath(value)))


def _norm_key(value: str | Path) -> str:
    return os.path.normcase(os.path.abspath(os.fspath(value)))


def _same_path(left: Path, right: Path) -> bool:
    return _norm_key(left) == _norm_key(right)


def _is_within(path: Path, parent: Path) -> bool:
    try:
        child_key = _norm_key(path)
        parent_key = _norm_key(parent)
        return os.path.commonpath([child_key, parent_key]) == parent_key
    except ValueError:
        return False


def _strictly_within(path: Path, parent: Path) -> bool:
    return _is_within(path, parent) and not _same_path(path, parent)


def _is_link_or_reparse(st: os.stat_result) -> bool:
    if stat.S_ISLNK(st.st_mode):
        return True
    attributes = getattr(st, "st_file_attributes", 0)
    return bool(attributes & FILE_ATTRIBUTE_REPARSE_POINT)


def _lstat(path: Path, label: str) -> os.stat_result:
    try:
        return os.lstat(path)
    except FileNotFoundError:
        raise QuarantineError(f"{label}不存在: {path}") from None
    except OSError as exc:
        raise QuarantineError(f"无法访问{label}: {path}: {exc}") from None


def _require_regular_file(st: os.stat_result, path: Path, label: str) -> None:
    if _is_link_or_reparse(st) or not stat.S_ISREG(st.st_mode):
        raise QuarantineError(f"{label}必须是普通文件，且不得为链接/重解析点: {path}")


def _nearest_existing(path: Path) -> Path:
    current = path
    while not os.path.lexists(os.fspath(current)):
        parent = current.parent
        if parent == current:
            raise QuarantineError(f"找不到已存在的上级目录: {path}")
        current = parent
    return current


def _resolve_root(raw: str) -> Path:
    if not raw or not raw.strip() or "\x00" in raw:
        raise QuarantineError("归档根路径无效")
    candidate = Path(raw)
    if candidate.drive and not candidate.is_absolute():
        raise QuarantineError(f"归档根不能使用盘符相对路径: {raw}")
    try:
        root = candidate.resolve(strict=True)
    except OSError as exc:
        raise QuarantineError(f"归档根不可用: {raw}: {exc}") from None
    st = os.lstat(root)
    if _is_link_or_reparse(st) or not stat.S_ISDIR(st.st_mode):
        raise QuarantineError(f"归档根必须是目录: {root}")
    return root


def _resolve_inside(root: Path, raw: str, label: str) -> Path:
    if not raw or not raw.strip():
        raise QuarantineError(f"{label}为空")
    if "\x00" in raw:
        raise QuarantineError(f"{label}包含非法字符")
    supplied = Path(raw)
    if supplied.drive and not supplied.is_absolute():
        raise QuarantineError(f"{label}不能使用盘符相对路径: {raw}")
    candidate = supplied if supplied.is_absolute() else root / supplied
    candidate_abs = _abs_norm(candidate)
    if not _strictly_within(candidate_abs, root):
        raise QuarantineError(f"{label}越出归档根: {raw}")

    try:
        rel = os.path.relpath(os.fspath(candidate_abs), os.fspath(root))
    except ValueError:
        raise QuarantineError(f"{label}与归档根不在同一路径体系: {raw}") from None
    parts = Path(rel).parts
    if not parts or any(part in ("", ".") for part in parts):
        raise QuarantineError(f"{label}路径无效: {raw}")

    current = root
    for part in parts:
        current = current / part
        try:
            st = os.lstat(current)
        except FileNotFoundError:
            raise QuarantineError(f"{label}不存在: {current}") from None
        except OSError as exc:
            raise QuarantineError(f"无法访问{label}: {current}: {exc}") from None
        if _is_link_or_reparse(st):
            raise QuarantineError(f"{label}路径含链接/重解析点: {current}")

    final_st = os.lstat(current)
    _require_regular_file(final_st, current, label)
    try:
        resolved = candidate_abs.resolve(strict=True)
    except OSError as exc:
        raise QuarantineError(f"无法解析{label}: {raw}: {exc}") from None
    if not _strictly_within(resolved, root):
        raise QuarantineError(f"{label}解析后越出归档根: {raw}")
    return resolved


def _canonical_outside_root(raw: str, root: Path, label: str) -> Path:
    if not isinstance(raw, str) or not raw or not raw.strip() or "\x00" in raw:
        raise QuarantineError(f"{label}路径无效")
    supplied = Path(raw)
    if supplied.drive and not supplied.is_absolute():
        raise QuarantineError(f"{label}不能使用盘符相对路径: {raw}")
    path = _abs_norm(supplied)
    if os.path.lexists(os.fspath(path)):
        st = os.lstat(path)
        if _is_link_or_reparse(st):
            raise QuarantineError(f"{label}不得为链接/重解析点: {path}")

    existing = _nearest_existing(path)
    tail: list[str] = []
    current = path
    while current != existing:
        tail.append(current.name)
        current = current.parent

    existing_st = os.lstat(existing)
    if tail and (
        _is_link_or_reparse(existing_st) or not stat.S_ISDIR(existing_st.st_mode)
    ):
        raise QuarantineError(f"{label}的上级不是普通目录: {existing}")
    try:
        base = existing.resolve(strict=True)
    except OSError as exc:
        raise QuarantineError(f"无法解析{label}的上级目录: {existing}: {exc}") from None
    canonical = base
    for name in reversed(tail):
        canonical = canonical / name
    canonical = _abs_norm(canonical)

    if _is_within(canonical, root) or _is_within(root, canonical):
        raise QuarantineError(f"{label}必须位于归档根之外且不得包含归档根: {canonical}")
    if os.path.lexists(os.fspath(canonical)):
        st = os.lstat(canonical)
        if _is_link_or_reparse(st):
            raise QuarantineError(f"{label}不得为链接/重解析点: {canonical}")
    return canonical


def _sha256_file(path: Path, label: str) -> str:
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as handle:
            while True:
                chunk = handle.read(CHUNK_SIZE)
                if not chunk:
                    break
                digest.update(chunk)
    except OSError as exc:
        raise QuarantineError(f"无法读取{label}: {path}: {exc}") from None
    return digest.hexdigest()


def _verify_file(
    path: Path, expected_sha256: str, expected_size: int, label: str
) -> None:
    before = _lstat(path, label)
    _require_regular_file(before, path, label)
    if before.st_size != expected_size:
        raise QuarantineError(
            f"{label}字节数不符: {path}，期望 {expected_size}，实际 {before.st_size}"
        )
    actual = _sha256_file(path, label)
    after = _lstat(path, label)
    _require_regular_file(after, path, label)
    if (
        after.st_size != before.st_size
        or after.st_mtime_ns != before.st_mtime_ns
        or after.st_ino != before.st_ino
    ):
        raise QuarantineError(f"{label}在校验期间发生变化: {path}")
    if actual != expected_sha256:
        raise QuarantineError(
            f"{label} SHA256 不符: {path}，期望 {expected_sha256}，实际 {actual}"
        )


def _valid_sha256(value: str) -> bool:
    return len(value) == 64 and all(ch in "0123456789abcdefABCDEF" for ch in value)


def _load_csv_rows(csv_path: Path) -> list[CsvRow]:
    if not csv_path.is_file():
        raise QuarantineError(f"输入 CSV 不存在或不是文件: {csv_path}")
    rows: list[CsvRow] = []
    seen_groups: set[str] = set()
    try:
        with open(csv_path, "r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.reader(handle)
            try:
                header = next(reader)
            except StopIteration:
                raise QuarantineError("输入 CSV 为空") from None
            if tuple(header) != CSV_FIELDS:
                raise QuarantineError(
                    "CSV 表头必须为: " + ",".join(CSV_FIELDS) + f"；实际: {','.join(header)}"
                )
            for line_no, fields in enumerate(reader, start=2):
                if not fields or (len(fields) == 1 and not fields[0].strip()):
                    continue
                if len(fields) != len(CSV_FIELDS):
                    raise QuarantineError(
                        f"CSV 第 {line_no} 行应有 {len(CSV_FIELDS)} 列，实际 {len(fields)} 列"
                    )
                group, batch, size_text, kept_raw, source_raw, sha_text = (
                    cell.strip() for cell in fields
                )
                if not group:
                    raise QuarantineError(f"CSV 第 {line_no} 行内容组为空")
                if not batch:
                    raise QuarantineError(f"CSV 第 {line_no} 行所属批次为空")
                if not size_text.isascii() or not size_text.isdigit():
                    raise QuarantineError(f"CSV 第 {line_no} 行字节不是非负整数")
                if not _valid_sha256(sha_text):
                    raise QuarantineError(f"CSV 第 {line_no} 行 SHA256 不是 64 位十六进制")
                if not kept_raw or not source_raw:
                    raise QuarantineError(f"CSV 第 {line_no} 行文件路径为空")
                if group in seen_groups:
                    raise QuarantineError(f"CSV 第 {line_no} 行内容组重复: {group}")
                seen_groups.add(group)
                rows.append(
                    CsvRow(
                        line=line_no,
                        group=group,
                        batch=batch,
                        size=int(size_text),
                        kept_raw=kept_raw,
                        source_raw=source_raw,
                        sha256=sha_text.lower(),
                    )
                )
    except UnicodeDecodeError as exc:
        raise QuarantineError(f"输入 CSV 不是有效 UTF-8: {exc}") from None
    except csv.Error as exc:
        raise QuarantineError(f"CSV 格式错误: {exc}") from None
    except OSError as exc:
        raise QuarantineError(f"无法读取输入 CSV: {csv_path}: {exc}") from None
    if not rows:
        raise QuarantineError("CSV 没有有效数据行")
    return rows


def _build_quarantine_items(
    rows: Sequence[CsvRow], root: Path, quarantine_root: Path
) -> list[MoveItem]:
    items: list[MoveItem] = []
    seen_paths: dict[str, str] = {}
    seen_destinations: set[str] = set()

    for row in rows:
        kept = _resolve_inside(root, row.kept_raw, f"第 {row.line} 行归档副本")
        source = _resolve_inside(root, row.source_raw, f"第 {row.line} 行原位置")
        if _same_path(kept, source):
            raise QuarantineError(f"CSV 第 {row.line} 行归档副本与原位置相同")
        for path, label in ((kept, "归档副本"), (source, "原位置")):
            key = _norm_key(path)
            if key in seen_paths:
                raise QuarantineError(
                    f"{label}被多组重复引用: {path}（内容组 {seen_paths[key]} 与 {row.group}）"
                )
            seen_paths[key] = row.group

        kept_rel = os.path.relpath(os.fspath(kept), os.fspath(root))
        kept_parts = Path(kept_rel).parts
        if len(kept_parts) < 2:
            raise QuarantineError(
                f"归档副本必须位于分类子目录内，不能直接在归档根目录: {kept}"
            )
        if not _same_path(source.parent, root):
            raise QuarantineError(f"原位置必须是归档根目录下的旧版文件: {source}")

        _verify_file(kept, row.sha256, row.size, f"第 {row.line} 行归档副本")
        _verify_file(source, row.sha256, row.size, f"第 {row.line} 行原位置")

        destination = _abs_norm(quarantine_root / source.name)
        if not _strictly_within(destination, quarantine_root):
            raise QuarantineError(f"隔离目标越出隔离目录: {destination}")
        if os.path.lexists(os.fspath(destination)):
            raise QuarantineError(f"隔离目标已存在，拒绝覆盖: {destination}")
        destination_key = _norm_key(destination)
        if destination_key in seen_destinations:
            raise QuarantineError(f"隔离目标重复，拒绝覆盖: {destination}")
        seen_destinations.add(destination_key)

        items.append(
            MoveItem(
                group=row.group,
                batch=row.batch,
                size=row.size,
                sha256=row.sha256,
                kept=kept,
                source=source,
                destination=destination,
            )
        )
    return items


def _resolve_manifest_path(
    raw: str | None, quarantine_root: Path, root: Path, items: Sequence[MoveItem]
) -> Path:
    if raw is None:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        raw = os.fspath(
            quarantine_root
            / f"rollback-manifest-{stamp}-{uuid.uuid4().hex[:8]}.json"
        )
    elif not raw.strip():
        raise QuarantineError("回滚清单路径为空")

    candidate = _abs_norm(raw)
    if os.path.lexists(os.fspath(candidate)):
        raise QuarantineError(f"回滚清单已存在，拒绝覆盖: {candidate}")
    manifest_path = _canonical_outside_root(raw, root, "回滚清单")
    if os.path.lexists(os.fspath(manifest_path)):
        raise QuarantineError(f"回滚清单已存在，拒绝覆盖: {manifest_path}")
    if _same_path(manifest_path, quarantine_root) or _is_within(
        quarantine_root, manifest_path
    ):
        raise QuarantineError(f"回滚清单路径与隔离目录冲突: {manifest_path}")

    protected: set[str] = set()
    for item in items:
        protected.add(_norm_key(item.kept))
        protected.add(_norm_key(item.source))
        protected.add(_norm_key(item.destination))
    if _norm_key(manifest_path) in protected:
        raise QuarantineError(f"回滚清单路径与待处理文件冲突: {manifest_path}")
    return manifest_path


def _make_manifest(root: Path, quarantine_root: Path, items: Sequence[MoveItem]) -> dict[str, Any]:
    return {
        "schema": MANIFEST_SCHEMA,
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "archive_root": os.fspath(root),
        "quarantine_root": os.fspath(quarantine_root),
        "operations": [
            {
                "content_group": item.group,
                "batch": item.batch,
                "bytes": item.size,
                "sha256": item.sha256,
                "kept_path": os.fspath(item.kept),
                "source_path": os.fspath(item.source),
                "destination_path": os.fspath(item.destination),
            }
            for item in items
        ],
    }


def _ensure_quarantine_dir(quarantine_root: Path, root: Path) -> Path:
    root_st = os.stat(root)
    if os.path.lexists(os.fspath(quarantine_root)):
        st = os.lstat(quarantine_root)
        if _is_link_or_reparse(st) or not stat.S_ISDIR(st.st_mode):
            raise QuarantineError(f"隔离目录必须是普通目录: {quarantine_root}")
    else:
        try:
            quarantine_root.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise QuarantineError(f"无法创建隔离目录: {quarantine_root}: {exc}") from None
    try:
        resolved = quarantine_root.resolve(strict=True)
    except OSError as exc:
        raise QuarantineError(f"无法解析隔离目录: {quarantine_root}: {exc}") from None
    if not _same_path(resolved, quarantine_root):
        raise QuarantineError(f"隔离目录在创建时发生变化: {quarantine_root}")
    if _is_within(quarantine_root, root) or _is_within(root, quarantine_root):
        raise QuarantineError(f"隔离目录必须位于归档根之外: {quarantine_root}")
    st = os.lstat(quarantine_root)
    if _is_link_or_reparse(st) or not stat.S_ISDIR(st.st_mode):
        raise QuarantineError(f"隔离目录必须是普通目录: {quarantine_root}")
    if st.st_dev != root_st.st_dev:
        raise QuarantineError("隔离目录必须与归档根位于同一磁盘/文件系统")
    return quarantine_root


def _write_new_file(path: Path, content: bytes) -> None:
    parent = path.parent
    if not os.path.lexists(os.fspath(parent)):
        try:
            parent.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise QuarantineError(f"无法创建回滚清单目录: {parent}: {exc}") from None
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    try:
        fd = os.open(path, flags, 0o600)
    except FileExistsError:
        raise QuarantineError(f"回滚清单已存在，拒绝覆盖: {path}") from None
    except OSError as exc:
        raise QuarantineError(f"无法创建回滚清单: {path}: {exc}") from None
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
    except Exception as exc:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise QuarantineError(f"写入回滚清单失败: {path}: {exc}") from None


def _copy_exclusive_then_unlink(
    source: Path,
    destination: Path,
    expected_sha256: str,
    expected_size: int,
) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    try:
        fd = os.open(destination, flags, 0o600)
    except FileExistsError:
        raise QuarantineError(f"目标已存在，拒绝覆盖: {destination}") from None
    except OSError as exc:
        raise QuarantineError(f"无法创建隔离文件: {destination}: {exc}") from None

    try:
        reader = open(source, "rb")
    except OSError as exc:
        os.close(fd)
        try:
            os.unlink(destination)
        except OSError:
            pass
        raise QuarantineError(f"无法读取源文件: {source}: {exc}") from None

    digest = hashlib.sha256()
    total = 0
    try:
        with reader, os.fdopen(fd, "wb") as writer:
            while True:
                chunk = reader.read(CHUNK_SIZE)
                if not chunk:
                    break
                digest.update(chunk)
                total += len(chunk)
                writer.write(chunk)
            writer.flush()
            os.fsync(writer.fileno())
    except Exception as exc:
        try:
            os.unlink(destination)
        except OSError:
            pass
        raise QuarantineError(f"复制到隔离目录失败: {source} -> {destination}: {exc}") from None

    if total != expected_size or digest.hexdigest() != expected_sha256:
        try:
            os.unlink(destination)
        except OSError:
            pass
        raise QuarantineError(f"移动校验失败，已撤销隔离目标: {source}")

    try:
        os.unlink(source)
    except OSError as exc:
        try:
            os.unlink(destination)
        except OSError:
            pass
        raise QuarantineError(f"无法移除源文件，已撤销隔离目标: {source}: {exc}") from None


def _move_no_replace(
    source: Path,
    destination: Path,
    expected_sha256: str,
    expected_size: int,
    label: str,
) -> None:
    if os.path.lexists(os.fspath(destination)):
        raise QuarantineError(f"目标已存在，拒绝覆盖: {destination}")
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise QuarantineError(f"无法创建目标目录: {destination.parent}: {exc}") from None
    _verify_file(source, expected_sha256, expected_size, label)

    try:
        os.link(source, destination)
    except FileExistsError:
        raise QuarantineError(f"目标已存在，拒绝覆盖: {destination}") from None
    except OSError:
        _copy_exclusive_then_unlink(
            source, destination, expected_sha256, expected_size
        )
        return

    try:
        os.unlink(source)
    except OSError as exc:
        try:
            os.unlink(destination)
        except OSError:
            pass
        raise QuarantineError(
            f"无法移除源文件，已撤销目标: {source}: {exc}"
        ) from None


def _print_quarantine_plan(items: Sequence[MoveItem], manifest_path: Path) -> None:
    print(f"预演通过：待隔离 {len(items)} 个根目录旧版（未改动文件，未写回滚清单）")
    for item in items:
        print(f"  保留归档副本: {item.kept}")
        print(f"  移走根目录旧版: {item.source} -> {item.destination}")
    print(f"执行时将写入回滚清单: {manifest_path}")


def _apply_quarantine(
    items: Sequence[MoveItem],
    manifest_path: Path,
    manifest: dict[str, Any],
    quarantine_root: Path,
    root: Path,
) -> None:
    _ensure_quarantine_dir(quarantine_root, root)
    content = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    _write_new_file(manifest_path, content)

    moved: list[MoveItem] = []
    try:
        for item in items:
            if os.path.lexists(os.fspath(item.destination)):
                raise QuarantineError(f"隔离目标已存在，拒绝覆盖: {item.destination}")
            if not _same_path(item.source.parent, root):
                raise QuarantineError(f"原位置已不在归档根目录: {item.source}")
            if not _strictly_within(item.kept, root):
                raise QuarantineError(f"归档副本已越出归档根: {item.kept}")
            _verify_file(item.kept, item.sha256, item.size, "保留的归档副本")
            _move_no_replace(
                item.source,
                item.destination,
                item.sha256,
                item.size,
                "原位置文件",
            )
            moved.append(item)
    except Exception as exc:
        rollback_errors: list[str] = []
        for item in reversed(moved):
            try:
                _verify_file(item.destination, item.sha256, item.size, "已隔离文件")
                _move_no_replace(
                    item.destination,
                    item.source,
                    item.sha256,
                    item.size,
                    "已隔离文件",
                )
            except Exception as rollback_exc:
                rollback_errors.append(f"{item.source}: {rollback_exc}")
        if rollback_errors:
            raise QuarantineError(
                f"执行失败: {exc}；自动回滚未完成: {' | '.join(rollback_errors)}；"
                f"回滚清单保留: {manifest_path}"
            ) from None
        raise QuarantineError(
            f"执行失败，已回滚已移动文件: {exc}；回滚清单保留: {manifest_path}"
        ) from None


def _manifest_required_str(op: dict[str, Any], key: str, context: str) -> str:
    value = op.get(key)
    if not isinstance(value, str) or not value:
        raise QuarantineError(f"{context} 缺少或非法字段: {key}")
    return value


def _load_manifest_plan(
    manifest_path: Path,
) -> tuple[Path, Path, list[tuple[MoveItem, str]]]:
    if not manifest_path.is_file():
        raise QuarantineError(f"回滚清单不存在或不是文件: {manifest_path}")
    try:
        with open(manifest_path, "r", encoding="utf-8-sig") as handle:
            data = json.load(handle)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise QuarantineError(f"无法读取回滚清单: {manifest_path}: {exc}") from None
    if not isinstance(data, dict):
        raise QuarantineError("回滚清单顶层必须是对象")
    if data.get("schema") != MANIFEST_SCHEMA:
        raise QuarantineError("回滚清单 schema 不受支持")
    root_raw = data.get("archive_root")
    quarantine_raw = data.get("quarantine_root")
    if not isinstance(root_raw, str) or not root_raw or not Path(root_raw).is_absolute():
        raise QuarantineError("回滚清单 archive_root 非法")
    if (
        not isinstance(quarantine_raw, str)
        or not quarantine_raw
        or not Path(quarantine_raw).is_absolute()
    ):
        raise QuarantineError("回滚清单 quarantine_root 非法")
    try:
        root = Path(root_raw).resolve(strict=True)
    except OSError as exc:
        raise QuarantineError(f"回滚清单中的归档根不可用: {root_raw}: {exc}") from None
    root_st = os.lstat(root)
    if _is_link_or_reparse(root_st) or not stat.S_ISDIR(root_st.st_mode):
        raise QuarantineError(f"回滚清单中的归档根不是普通目录: {root}")

    quarantine_path = Path(quarantine_raw)
    if os.path.lexists(os.fspath(quarantine_path)):
        st = os.lstat(quarantine_path)
        if _is_link_or_reparse(st) or not stat.S_ISDIR(st.st_mode):
            raise QuarantineError(f"回滚清单中的隔离目录非法: {quarantine_path}")
        quarantine_root = quarantine_path.resolve(strict=True)
        if _is_within(quarantine_root, root) or _is_within(root, quarantine_root):
            raise QuarantineError("回滚清单中的隔离目录必须位于归档根之外")
    else:
        quarantine_root = _canonical_outside_root(
            quarantine_raw, root, "隔离目录"
        )
    existing_q = _nearest_existing(quarantine_root)
    existing_q_st = os.lstat(existing_q)
    if _is_link_or_reparse(existing_q_st) or not stat.S_ISDIR(existing_q_st.st_mode):
        raise QuarantineError(f"隔离目录的上级不是普通目录: {existing_q}")
    if os.stat(existing_q).st_dev != root_st.st_dev:
        raise QuarantineError("回滚清单中的隔离目录与归档根不在同一磁盘/文件系统")

    operations = data.get("operations")
    if not isinstance(operations, list) or not operations:
        raise QuarantineError("回滚清单没有操作项")

    actions: list[tuple[MoveItem, str]] = []
    seen_sources: set[str] = set()
    seen_destinations: set[str] = set()
    for index, op in enumerate(operations, start=1):
        context = f"回滚清单第 {index} 项"
        if not isinstance(op, dict):
            raise QuarantineError(f"{context}必须是对象")
        group = _manifest_required_str(op, "content_group", context)
        batch = _manifest_required_str(op, "batch", context)
        size = op.get("bytes")
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            raise QuarantineError(f"{context} bytes 非法")
        sha_raw = _manifest_required_str(op, "sha256", context)
        if not _valid_sha256(sha_raw):
            raise QuarantineError(f"{context} sha256 非法")
        sha256 = sha_raw.lower()
        kept_raw = _manifest_required_str(op, "kept_path", context)
        source_raw = _manifest_required_str(op, "source_path", context)
        destination_raw = _manifest_required_str(op, "destination_path", context)

        kept_path = Path(kept_raw)
        source_path = Path(source_raw)
        destination_path = Path(destination_raw)
        if (
            not kept_path.is_absolute()
            or not source_path.is_absolute()
            or not destination_path.is_absolute()
        ):
            raise QuarantineError(f"{context}路径必须为绝对路径")
        kept = _abs_norm(kept_path)
        source = _abs_norm(source_path)
        destination = _abs_norm(destination_path)
        if not _strictly_within(kept, root):
            raise QuarantineError(f"{context} kept_path 越出归档根")
        kept_rel = os.path.relpath(os.fspath(kept), os.fspath(root))
        if len(Path(kept_rel).parts) < 2:
            raise QuarantineError(f"{context} kept_path 不在分类子目录")
        if not _strictly_within(source, root) or not _same_path(source.parent, root):
            raise QuarantineError(f"{context} source_path 必须是归档根目录文件")
        if not _strictly_within(
            destination, quarantine_root
        ) or not _same_path(destination.parent, quarantine_root):
            raise QuarantineError(f"{context} destination_path 必须在隔离目录内")
        if destination.name != source.name:
            raise QuarantineError(f"{context} 隔离前后文件名不一致")

        source_key = _norm_key(source)
        destination_key = _norm_key(destination)
        if source_key in seen_sources or destination_key in seen_destinations:
            raise QuarantineError(f"{context} 路径重复")
        seen_sources.add(source_key)
        seen_destinations.add(destination_key)

        source_exists = os.path.lexists(os.fspath(source))
        destination_exists = os.path.lexists(os.fspath(destination))
        if source_exists:
            st_source = _lstat(source, f"{context}回滚位置")
            _require_regular_file(st_source, source, f"{context}回滚位置")
        if destination_exists:
            st_destination = _lstat(destination, f"{context}隔离文件")
            _require_regular_file(st_destination, destination, f"{context}隔离文件")
        if source_exists and destination_exists:
            raise QuarantineError(f"回滚目标已存在，拒绝覆盖: {source}")
        if not source_exists and not destination_exists:
            raise QuarantineError(f"隔离文件与回滚位置均不存在: {destination}")
        if destination_exists:
            _verify_file(destination, sha256, size, f"{context}隔离文件")
            action = "restore"
        else:
            _verify_file(source, sha256, size, f"{context}回滚位置")
            action = "noop"

        actions.append(
            (
                MoveItem(
                    group=group,
                    batch=batch,
                    size=size,
                    sha256=sha256,
                    kept=kept,
                    source=source,
                    destination=destination,
                ),
                action,
            )
        )
    return root, quarantine_root, actions


def _print_rollback_plan(actions: Sequence[tuple[MoveItem, str]]) -> None:
    restores = sum(1 for _, action in actions if action == "restore")
    noops = len(actions) - restores
    print(
        f"回滚预演通过：可恢复 {restores} 个，已恢复无需处理 {noops} 个"
        "（未改动文件）"
    )
    for item, action in actions:
        if action == "restore":
            print(f"  恢复 {item.destination} -> {item.source}")


def _apply_rollback(actions: Sequence[tuple[MoveItem, str]]) -> None:
    restored: list[MoveItem] = []
    try:
        for item, action in actions:
            if action == "noop":
                continue
            if os.path.lexists(os.fspath(item.source)):
                raise QuarantineError(f"回滚目标已存在，拒绝覆盖: {item.source}")
            _move_no_replace(
                item.destination,
                item.source,
                item.sha256,
                item.size,
                "隔离文件",
            )
            restored.append(item)
    except Exception as exc:
        rollback_errors: list[str] = []
        for item in reversed(restored):
            try:
                _move_no_replace(
                    item.source,
                    item.destination,
                    item.sha256,
                    item.size,
                    "已恢复文件",
                )
            except Exception as rollback_exc:
                rollback_errors.append(f"{item.source}: {rollback_exc}")
        if rollback_errors:
            raise QuarantineError(
                f"回滚失败: {exc}；撤销已恢复文件未完成: {' | '.join(rollback_errors)}"
            ) from None
        raise QuarantineError(f"回滚失败，已重新隔离已恢复文件: {exc}") from None
    print(f"已恢复 {len(restored)} 个文件。")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="历史重复文件安全隔离与回滚（默认只预演）"
    )
    parser.add_argument("csv", nargs="?", help="输入 UTF-8 CSV 路径")
    parser.add_argument("--csv", dest="csv_option", help="输入 UTF-8 CSV 路径")
    parser.add_argument(
        "--archive-root", "--root", dest="archive_root", help="归档根目录"
    )
    parser.add_argument(
        "--quarantine-root",
        "--quarantine",
        dest="quarantine_root",
        help="归档根外同盘隔离目录（默认：归档根同级的 <name>-quarantine）",
    )
    parser.add_argument("--manifest", help="回滚清单输出路径（不得已存在）")
    parser.add_argument("--apply", action="store_true", help="实际执行；默认仅预演")
    parser.add_argument("--dry-run", action="store_true", help="显式仅预演（默认）")
    parser.add_argument(
        "--rollback",
        metavar="MANIFEST",
        help="按回滚清单恢复；默认仅预演，配合 --apply 实际恢复",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        if args.apply and args.dry_run:
            raise QuarantineError("--apply 与 --dry-run 不能同时使用")

        if args.rollback:
            if (
                args.csv
                or args.csv_option
                or args.archive_root
                or args.quarantine_root
                or args.manifest
            ):
                raise QuarantineError(
                    "--rollback 模式不能同时提供 CSV、归档根、隔离目录或 --manifest"
                )
            _, _, actions = _load_manifest_plan(Path(args.rollback))
            if not args.apply:
                _print_rollback_plan(actions)
                return 0
            _apply_rollback(actions)
            return 0

        if args.csv and args.csv_option:
            raise QuarantineError("CSV 只能指定一次")
        csv_arg = args.csv_option or args.csv
        if not csv_arg:
            raise QuarantineError("缺少输入 CSV")
        if not args.archive_root:
            raise QuarantineError("缺少 --archive-root")

        root = _resolve_root(args.archive_root)
        rows = _load_csv_rows(Path(csv_arg))

        quarantine_arg = args.quarantine_root
        if quarantine_arg is None:
            quarantine_arg = os.fspath(
                root.parent / f"{root.name}-quarantine"
            )
        quarantine_root = _canonical_outside_root(
            quarantine_arg, root, "隔离目录"
        )
        if os.path.lexists(os.fspath(quarantine_root)):
            st_q = os.lstat(quarantine_root)
            if _is_link_or_reparse(st_q) or not stat.S_ISDIR(st_q.st_mode):
                raise QuarantineError(f"隔离目录必须是普通目录: {quarantine_root}")
        existing_q = _nearest_existing(quarantine_root)
        existing_q_st = os.lstat(existing_q)
        if _is_link_or_reparse(existing_q_st) or not stat.S_ISDIR(existing_q_st.st_mode):
            raise QuarantineError(f"隔离目录的上级不是普通目录: {existing_q}")
        if os.stat(existing_q).st_dev != os.stat(root).st_dev:
            raise QuarantineError("隔离目录必须与归档根位于同一磁盘/文件系统")

        items = _build_quarantine_items(rows, root, quarantine_root)
        manifest_path = _resolve_manifest_path(
            args.manifest, quarantine_root, root, items
        )
        manifest = _make_manifest(root, quarantine_root, items)

        if not args.apply:
            _print_quarantine_plan(items, manifest_path)
            return 0

        _apply_quarantine(items, manifest_path, manifest, quarantine_root, root)
        print(f"已隔离 {len(items)} 个文件；回滚清单: {manifest_path}")
        return 0
    except QuarantineError as exc:
        print(f"失败或拒绝执行: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("已中断", file=sys.stderr)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
