#!/usr/bin/env python3
"""P0 归档元数据修复：仅针对 488 对，移除旧根索引与根清单条目，保留分类目录副本。

用法:
  python scripts/p0Metadata.py <db> <root> <csv> <backupdir>            # 只核验
  python scripts/p0Metadata.py <db> <root> <csv> <backupdir> --apply    # 备份后执行
  python scripts/p0Metadata.py <db> <root> <csv> <backupdir> --rollback # 回滚
"""

import argparse
import csv
import hashlib
import json
import os
import re
import sqlite3
import stat
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

EXPECTED_PAIRS = 488
OLD_BATCHES = {"历史", "其他"}
KEEP_BATCH = "本次"
TOOLS = {"antigravity", "codex", "workbuddy", "workspace"}
SHA_RE = re.compile(r"^[a-f0-9]{64}$")
HOME = os.path.expanduser("~")


def fail(message):
    raise RuntimeError(message)


def real_norm(path):
    return os.path.normpath(os.path.abspath(path))


def path_key(path):
    return os.path.normcase(real_norm(path))


def expand_tilde(value):
    if value == "~":
        return HOME
    if value.startswith("~/") or value.startswith("~\\"):
        return os.path.join(HOME, value[2:])
    return value


def expand_original(value):
    if not isinstance(value, str) or not value.strip():
        fail("清单 originalPath 无效")
    expanded = expand_tilde(value)
    if not os.path.isabs(expanded):
        fail("清单 originalPath 必须为绝对路径: " + value)
    return real_norm(expanded)


def resolve_archived(base_dir, value):
    if not isinstance(value, str) or not value:
        fail("清单 archivedPath 无效")
    expanded = expand_tilde(value)
    if os.path.isabs(expanded):
        full = real_norm(expanded)
    else:
        parts = re.split(r"[\\/]", value)
        if (value != value.strip() or not parts or any(
                not part or part in (".", "..") or part != part.strip()
                or part.endswith((" ", ".")) or re.search(r"[\x00-\x1f\x7f:]", part)
                for part in parts)):
            fail("不安全的归档路径: " + value)
        full = real_norm(os.path.join(base_dir, *parts))
    base = path_key(base_dir)
    try:
        inside = os.path.commonpath([base, path_key(full)]) == base
    except ValueError:
        inside = False
    if not inside or path_key(full) == base:
        fail("归档路径越界: " + value)
    return full


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode):
        fail("分类文件不是普通文件: " + path)
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def replace_file(path, data, mode=0o600):
    directory = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix=".p0Metadata-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.chmod(tmp, mode)
        except OSError:
            pass
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_manifest(dirpath):
    meta = os.path.join(dirpath, ".agentbay")
    try:
        meta_st = os.lstat(meta)
    except FileNotFoundError:
        return None
    if not stat.S_ISDIR(meta_st.st_mode):
        fail("清单目录异常: " + meta)
    manifest_file = os.path.join(meta, "manifest.json")
    try:
        st = os.lstat(manifest_file)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(st.st_mode):
        fail("清单不是普通文件: " + manifest_file)
    raw = open(manifest_file, "rb").read()
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        fail("清单 JSON 无效: %s (%s)" % (manifest_file, exc))
    if (not isinstance(data, dict) or data.get("version") != 1
            or not isinstance(data.get("projectId"), str)
            or not data["projectId"].strip() or not isinstance(data.get("entries"), list)):
        fail("清单结构无效: " + manifest_file)
    entries = []
    for index, entry in enumerate(data["entries"]):
        if (not isinstance(entry, dict)
                or not isinstance(entry.get("originalPath"), str)
                or not isinstance(entry.get("archivedPath"), str)
                or entry.get("projectId") != data["projectId"]
                or entry.get("toolId") not in TOOLS
                or not isinstance(entry.get("sha256"), str)
                or not SHA_RE.match(entry["sha256"].lower())
                or not isinstance(entry.get("archivedAt"), str)
                or ("sessionId" in entry and not isinstance(entry["sessionId"], str))):
            fail("清单条目无效: %s#%d" % (manifest_file, index))
        original = expand_original(entry["originalPath"])
        archived = resolve_archived(dirpath, entry["archivedPath"])
        session = entry.get("sessionId")
        entries.append({
            "projectId": data["projectId"],
            "toolId": entry["toolId"],
            "sessionId": session,
            "originalPath": original,
            "originalKey": path_key(original),
            "archivedPath": archived,
            "archivedKey": path_key(archived),
            "sha256": entry["sha256"].lower(),
            "archivedAt": entry["archivedAt"],
            "manifest": None,
            "index": index,
        })
    manifest = {
        "dir": real_norm(dirpath), "path": manifest_file, "raw": raw, "data": data,
        "entries": entries,
    }
    for entry in entries:
        entry["manifest"] = manifest
    return manifest


def discover_category_dirs(root, extra_values):
    found = []
    seen = set()

    def add(directory):
        key = path_key(directory)
        if key in seen or key == path_key(root):
            return
        seen.add(key)
        found.append(real_norm(directory))

    for dirpath, dirnames, _ in os.walk(root):
        keep = []
        for name in dirnames:
            full = os.path.join(dirpath, name)
            if name == ".agentbay" or os.path.islink(full):
                continue
            keep.append(name)
        dirnames[:] = keep
        if path_key(dirpath) == path_key(root):
            continue
        meta = os.path.join(dirpath, ".agentbay")
        if os.path.lexists(os.path.join(meta, "manifest.json")):
            add(dirpath)

    for value in extra_values:
        expanded = expand_tilde(value.strip())
        if not expanded:
            continue
        candidate = expanded if os.path.isabs(expanded) else os.path.join(root, expanded)
        directory = os.path.dirname(real_norm(candidate))
        if (path_key(directory) != path_key(root)
                and os.path.basename(directory) != ".agentbay"
                and os.path.lexists(os.path.join(directory, ".agentbay", "manifest.json"))):
            add(directory)
    return found


def read_csv(path):
    raw = open(path, "rb").read()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        try:
            text = raw.decode("gbk")
        except UnicodeDecodeError:
            fail("CSV 编码无法识别")
    reader = csv.DictReader(text.splitlines())
    if not reader.fieldnames:
        fail("CSV 缺少表头")
    columns = {}
    for name in reader.fieldnames:
        if isinstance(name, str) and name.strip():
            columns[name.strip()] = name
    sha_column = columns.get("SHA256")
    if sha_column is None:
        for stripped, original in columns.items():
            if stripped.upper() == "SHA256":
                sha_column = original
                break
    for required in ("所属批次", "归档副本"):
        if required not in columns:
            fail("CSV 缺少字段: " + required)
    if sha_column is None:
        fail("CSV 缺少字段: SHA256")
    rows = []
    for line_no, raw_row in enumerate(reader, start=2):
        if not any(isinstance(v, str) and v.strip() for v in raw_row.values()):
            continue
        row = {stripped: (raw_row.get(original) or "").strip()
               for stripped, original in columns.items()}
        if not row["所属批次"] or not row["归档副本"]:
            fail("CSV 第 %d 行字段为空" % line_no)
        row["SHA256"] = row.get("SHA256", "").lower()
        if sha_column in raw_row and raw_row.get(sha_column) is not None:
            row["SHA256"] = str(raw_row[sha_column]).strip().lower()
        if not SHA_RE.match(row["SHA256"]):
            fail("CSV 第 %d 行 SHA256 无效" % line_no)
        rows.append(row)
    return rows


def entry_key(entry):
    return (entry["projectId"], entry["toolId"], entry["sessionId"],
            entry["originalKey"], entry["sha256"])


def match_csv_entry(row, domain, entries, root):
    batch = row["所属批次"]
    sha = row["SHA256"]
    copy_value = row["归档副本"].strip()
    expanded = expand_tilde(copy_value)
    if os.path.isabs(expanded):
        target = path_key(expanded)
        matched = [e for e in entries
                   if e["archivedKey"] == target and e["sha256"] == sha]
    else:
        raw_norm = copy_value.replace("\\", "/").strip("/").lower()
        matched = []
        if raw_norm and ".." not in raw_norm.split("/"):
            for entry in entries:
                if entry["sha256"] != sha:
                    continue
                archived_norm = entry["archivedPath"].replace("\\", "/").lower()
                if archived_norm == raw_norm or archived_norm.endswith("/" + raw_norm):
                    matched.append(entry)
    if len(matched) != 1:
        fail("CSV %s 行无法唯一匹配%s清单条目 (%d)" % (batch, domain, len(matched)))
    return matched[0]


def db_path_matches(value, target_real, bases):
    if not isinstance(value, str) or not value:
        return False
    expanded = expand_tilde(value)
    if os.path.isabs(expanded):
        return path_key(expanded) == path_key(target_real)
    for base in bases:
        if path_key(os.path.join(base, value)) == path_key(target_real):
            return True
    return False


def find_db_rows(conn, entry, root):
    rows = conn.execute(
        "SELECT * FROM archive_manifests "
        "WHERE project_id=? AND tool_id=? AND lower(sha256)=? AND session_id IS ?",
        (entry["projectId"], entry["toolId"], entry["sha256"], entry["sessionId"]),
    ).fetchall()
    matched = []
    for row in rows:
        if (db_path_matches(row["original_path"], entry["originalPath"], [])
                and db_path_matches(row["archived_path"], entry["archivedPath"],
                                    [entry["manifest"]["dir"], root])):
            matched.append(row)
    return matched


def build_plan(db_path, root, csv_path):
    if not os.path.isdir(root) or os.path.islink(root):
        fail("root 必须为普通目录")
    root = real_norm(root)
    root_manifest_path = os.path.join(root, ".agentbay", "manifest.json")
    if not os.path.lexists(root_manifest_path):
        fail("缺少根清单: " + root_manifest_path)
    rows = read_csv(csv_path)
    category_dirs = discover_category_dirs(root, [row["归档副本"] for row in rows])

    root_manifest = read_manifest(root)
    if root_manifest is None:
        fail("无法读取根清单")
    category_manifests = []
    for directory in category_dirs:
        manifest = read_manifest(directory)
        if manifest is not None:
            category_manifests.append(manifest)

    root_entries = root_manifest["entries"]
    category_entries = [entry for manifest in category_manifests
                        for entry in manifest["entries"]]
    pools = {"root": root_entries, "category": category_entries}
    pairs = {}

    for row in rows:
        batch = row["所属批次"]
        if batch in OLD_BATCHES:
            domain = "root"
        elif batch == KEEP_BATCH:
            domain = "category"
        else:
            fail("未知所属批次: " + batch)
        matched = match_csv_entry(row, domain, pools[domain], root)
        key = entry_key(matched)
        root_matches = [e for e in root_entries if entry_key(e) == key]
        category_matches = [e for e in category_entries if entry_key(e) == key]
        if len(root_matches) != 1 or len(category_matches) != 1:
            fail("两端清单条目不一致: %s" % (key,))
        root_entry, category_entry = root_matches[0], category_matches[0]
        if root_entry["projectId"] != category_entry["projectId"] or \
                root_entry["toolId"] != category_entry["toolId"] or \
                root_entry["sessionId"] != category_entry["sessionId"] or \
                root_entry["originalKey"] != category_entry["originalKey"] or \
                root_entry["sha256"] != category_entry["sha256"]:
            fail("两端项目/来源/工具/会话/哈希不一致")
        if domain == "root" and matched is not root_entry:
            fail("批次指向的清单端不一致")
        if domain == "category" and matched is not category_entry:
            fail("批次指向的清单端不一致")
        pairs[key] = (root_entry, category_entry)

    if len(pairs) != EXPECTED_PAIRS:
        fail("配对数量不是 %d: %d" % (EXPECTED_PAIRS, len(pairs)))

    try:
        if not os.path.isfile(db_path):
            fail("数据库文件不存在: " + db_path)
        uri = Path(db_path).resolve().as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True)
    except sqlite3.Error as exc:
        fail("无法只读打开数据库: %s" % exc)
    conn.row_factory = sqlite3.Row
    try:
        old_rows = []
        category_rows = []
        for key in sorted(pairs):
            root_entry, category_entry = pairs[key]
            root_db = find_db_rows(conn, root_entry, root)
            category_db = find_db_rows(conn, category_entry, root)
            if len(root_db) != 1 or len(category_db) != 1:
                fail("archive_manifests 两端索引不唯一或缺失: %s" % (key,))
            if root_db[0]["id"] == category_db[0]["id"]:
                fail("两端索引指向同一行: %s" % (key,))
            old_rows.append(dict(root_db[0]))
            category_rows.append(dict(category_db[0]))
            actual = sha256_file(category_entry["archivedPath"])
            if actual != category_entry["sha256"]:
                fail("分类文件哈希不符: " + category_entry["archivedPath"])
        total_before = conn.execute(
            "SELECT COUNT(*) FROM archive_manifests").fetchone()[0]
    finally:
        conn.close()

    remove_indices = {entry["index"] for entry, _ in pairs.values()}
    if len(remove_indices) != EXPECTED_PAIRS:
        fail("待移除根清单项数量不是 %d" % EXPECTED_PAIRS)
    data = dict(root_manifest["data"])
    data["entries"] = [raw_entry for index, raw_entry
                       in enumerate(root_manifest["data"]["entries"])
                       if index not in remove_indices]
    new_manifest_raw = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

    old_rows.sort(key=lambda row: row["id"])
    category_rows.sort(key=lambda row: row["id"])
    if len({row["id"] for row in old_rows}) != EXPECTED_PAIRS:
        fail("旧根索引 ID 重复")
    if len({row["id"] for row in category_rows}) != EXPECTED_PAIRS:
        fail("分类索引 ID 重复")
    if set(row["id"] for row in old_rows) & set(row["id"] for row in category_rows):
        fail("旧根索引与分类索引重叠")

    return {
        "root": root,
        "db": real_norm(db_path),
        "csv": real_norm(csv_path),
        "manifest_path": root_manifest["path"],
        "root_manifest_raw": root_manifest["raw"],
        "new_manifest_raw": new_manifest_raw,
        "old_rows": old_rows,
        "category_rows": category_rows,
        "total_before": total_before,
    }


def ensure_backup_dir(backupdir):
    backupdir = real_norm(backupdir)
    if os.path.exists(backupdir):
        if not os.path.isdir(backupdir) or os.listdir(backupdir):
            fail("备份目录必须不存在或为空")
    else:
        os.makedirs(backupdir)
    return backupdir


def write_backup(plan, backupdir):
    backupdir = ensure_backup_dir(backupdir)
    manifest_payload = plan["root_manifest_raw"]
    old_rows_payload = (json.dumps(plan["old_rows"], ensure_ascii=False, indent=2)
                        + "\n").encode("utf-8")
    for name, data in (("root-manifest.json", manifest_payload),
                       ("old-rows.json", old_rows_payload)):
        with open(os.path.join(backupdir, name), "xb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    meta = {
        "version": 1,
        "pair_count": EXPECTED_PAIRS,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "db": plan["db"],
        "root": plan["root"],
        "csv": plan["csv"],
        "manifest_path": plan["manifest_path"],
        "root_manifest_sha256": sha256_bytes(manifest_payload),
        "new_manifest_sha256": sha256_bytes(plan["new_manifest_raw"]),
        "old_row_ids": [row["id"] for row in plan["old_rows"]],
        "category_row_ids": [row["id"] for row in plan["category_rows"]],
        "total_rows_before": plan["total_before"],
        "total_rows_after": plan["total_before"] - EXPECTED_PAIRS,
    }
    with open(os.path.join(backupdir, "meta.json"), "x", encoding="utf-8") as handle:
        json.dump(meta, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    return backupdir


def apply_plan(plan, backupdir):
    backupdir = write_backup(plan, backupdir)
    manifest_path = plan["manifest_path"]
    orig_raw = plan["root_manifest_raw"]
    new_raw = plan["new_manifest_raw"]
    old_rows = plan["old_rows"]
    category_ids = [row["id"] for row in plan["category_rows"]]
    conn = sqlite3.connect(plan["db"], isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    replaced = False
    try:
        conn.execute("BEGIN IMMEDIATE")
        total = conn.execute("SELECT COUNT(*) FROM archive_manifests").fetchone()[0]
        if total != plan["total_before"]:
            fail("数据库在核验后发生变化")
        for row in old_rows:
            current = conn.execute(
                "SELECT * FROM archive_manifests WHERE id=?", (row["id"],)).fetchone()
            if current is None or dict(current) != row:
                fail("旧根索引在核验后发生变化: id=%s" % row["id"])
        for row_id in category_ids:
            if conn.execute("SELECT 1 FROM archive_manifests WHERE id=?",
                            (row_id,)).fetchone() is None:
                fail("分类索引在核验后缺失: id=%s" % row_id)
        deleted = 0
        for row in old_rows:
            result = conn.execute(
                "DELETE FROM archive_manifests WHERE id=?", (row["id"],))
            if result.rowcount != 1:
                fail("删除旧根索引失败: id=%s" % row["id"])
            deleted += result.rowcount
        if deleted != EXPECTED_PAIRS:
            fail("删除旧根索引数量不符: %d" % deleted)
        remaining = conn.execute(
            "SELECT COUNT(*) FROM archive_manifests").fetchone()[0]
        if remaining != plan["total_before"] - EXPECTED_PAIRS:
            fail("事务后索引总数不符")
        for row_id in category_ids:
            if conn.execute("SELECT 1 FROM archive_manifests WHERE id=?",
                            (row_id,)).fetchone() is None:
                fail("分类索引被意外移除: id=%s" % row_id)
        replace_file(manifest_path, new_raw)
        replaced = True
        conn.execute("COMMIT")
    except BaseException:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        if replaced:
            try:
                replace_file(manifest_path, orig_raw)
            except Exception as restore_error:
                sys.stderr.write("恢复根清单失败: %s\n" % restore_error)
        raise
    finally:
        conn.close()
    return backupdir


def rollback(backupdir, expected_db, expected_root):
    backupdir = real_norm(backupdir)
    meta_path = os.path.join(backupdir, "meta.json")
    manifest_backup_path = os.path.join(backupdir, "root-manifest.json")
    rows_backup_path = os.path.join(backupdir, "old-rows.json")
    for path in (meta_path, manifest_backup_path, rows_backup_path):
        if not os.path.isfile(path):
            fail("缺少备份文件: " + path)
    with open(meta_path, "r", encoding="utf-8") as handle:
        meta = json.load(handle)
    if meta.get("version") != 1 or meta.get("pair_count") != EXPECTED_PAIRS:
        fail("备份元数据无效")
    if (path_key(meta.get("db", "")) != path_key(expected_db)
            or path_key(meta.get("root", "")) != path_key(expected_root)):
        fail("备份与给定 db/root 不匹配")
    backup_manifest_raw = open(manifest_backup_path, "rb").read()
    if sha256_bytes(backup_manifest_raw) != meta.get("root_manifest_sha256"):
        fail("备份根清单哈希不符")
    with open(rows_backup_path, "r", encoding="utf-8") as handle:
        old_rows = json.load(handle)
    if not isinstance(old_rows, list) or len(old_rows) != EXPECTED_PAIRS:
        fail("备份旧索引行数不符")
    if sorted(row.get("id") for row in old_rows) != sorted(meta.get("old_row_ids", [])):
        fail("备份旧索引 ID 不符")
    manifest_path = meta["manifest_path"]
    if path_key(manifest_path) != path_key(
            os.path.join(expected_root, ".agentbay", "manifest.json")):
        fail("备份清单路径与 root 不匹配")
    if not os.path.isfile(manifest_path) or os.path.islink(manifest_path):
        fail("当前根清单异常")
    current_raw = open(manifest_path, "rb").read()
    if sha256_bytes(current_raw) != meta.get("new_manifest_sha256"):
        fail("当前根清单不是本次修复后的状态，拒绝回滚")
    db_path = meta["db"]
    conn = sqlite3.connect(db_path, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    replaced = False
    try:
        conn.execute("BEGIN IMMEDIATE")
        total = conn.execute("SELECT COUNT(*) FROM archive_manifests").fetchone()[0]
        if total != meta.get("total_rows_after"):
            fail("当前索引行数与修复后状态不符")
        for row in old_rows:
            if conn.execute("SELECT 1 FROM archive_manifests WHERE id=?",
                            (row["id"],)).fetchone() is not None:
                fail("待恢复索引已存在: id=%s" % row["id"])
        for row_id in meta.get("category_row_ids", []):
            if conn.execute("SELECT 1 FROM archive_manifests WHERE id=?",
                            (row_id,)).fetchone() is None:
                fail("分类索引缺失: id=%s" % row_id)
        columns = list(old_rows[0].keys())
        placeholders = ",".join("?" for _ in columns)
        column_sql = ",".join('"%s"' % name.replace('"', '""') for name in columns)
        sql = "INSERT INTO archive_manifests (%s) VALUES (%s)" % (column_sql, placeholders)
        for row in old_rows:
            conn.execute(sql, [row[name] for name in columns])
        restored = conn.execute("SELECT COUNT(*) FROM archive_manifests").fetchone()[0]
        if restored != meta.get("total_rows_before"):
            fail("回滚后索引总数不符")
        replace_file(manifest_path, backup_manifest_raw)
        replaced = True
        conn.execute("COMMIT")
    except BaseException:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        if replaced:
            try:
                replace_file(manifest_path, current_raw)
            except Exception as restore_error:
                sys.stderr.write("恢复当前根清单失败: %s\n" % restore_error)
        raise
    finally:
        conn.close()
    return len(old_rows)


def main():
    parser = argparse.ArgumentParser(description="P0 元数据索引修复")
    parser.add_argument("db")
    parser.add_argument("root")
    parser.add_argument("csv")
    parser.add_argument("backupdir")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="备份后执行修复")
    mode.add_argument("--rollback", action="store_true", help="从备份回滚")
    args = parser.parse_args()

    if args.rollback:
        restored = rollback(args.backupdir, args.db, args.root)
        print("P0 metadata 已回滚：恢复旧根索引 %d，根清单已恢复，分类保留" % restored)
        return
    plan = build_plan(args.db, args.root, args.csv)
    if not args.apply:
        print("P0 metadata 核验通过：%d 对；待移除根清单项 %d、旧根索引 %d；"
              "分类文件 %d 个哈希正确；未修改（使用 --apply 执行）"
              % (EXPECTED_PAIRS, EXPECTED_PAIRS, EXPECTED_PAIRS, EXPECTED_PAIRS))
        return
    backupdir = apply_plan(plan, args.backupdir)
    print("P0 metadata 已修复：移除根清单项 %d、旧根索引 %d；分类保留 %d；备份 %s"
          % (EXPECTED_PAIRS, EXPECTED_PAIRS, EXPECTED_PAIRS, backupdir))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("错误: %s" % exc, file=sys.stderr)
        sys.exit(1)
