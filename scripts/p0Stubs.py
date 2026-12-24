#!/usr/bin/env python3
"""P0 归档桩重定位：默认预演，--apply 备份后修改，--rollback 回滚。"""
import argparse, base64, csv, hashlib, json, os, re, stat, sys, tempfile

MARKER = "<!-- AgentBay archive -->"
SHA_RE = re.compile(r"^[0-9a-fA-F]{64}$")
def fail(m): raise RuntimeError(m)
def linkish(s): return stat.S_ISLNK(s.st_mode) or bool(getattr(s, "st_file_attributes", 0) & 0x400)
def norm(p): return os.path.normcase(os.path.normpath(os.path.abspath(p)))
def sha(b): return hashlib.sha256(b).hexdigest()
def resolve(v, base=None):
    p = os.path.expanduser(v.strip()); return os.path.normpath(os.path.abspath(os.path.join(base, p) if base is not None and not os.path.isabs(p) else p))
def portable(p):
    p, h = os.path.abspath(p), os.path.abspath(os.path.expanduser("~"))
    try: r = os.path.relpath(p, h)
    except ValueError: return p
    return p if r == ".." or r.startswith(".." + os.sep) else "~/" + r.replace(os.sep, "/")
def read_reg(p):
    s = os.lstat(p)
    if linkish(s) or not stat.S_ISREG(s.st_mode): fail("非普通文件: " + p)
    with open(p, "rb") as f: return f.read()
def load_entries(root):
    d = json.loads(read_reg(os.path.join(root, ".agentbay", "manifest.json")).decode("utf-8"))
    if not isinstance(d, dict) or not isinstance(d.get("entries"), list): fail("根清单格式无效")
    out = []
    for e in d["entries"]:
        op, ap, h = (e.get(k) if isinstance(e, dict) else None for k in ("originalPath", "archivedPath", "sha256"))
        if not all(isinstance(x, str) for x in (op, ap, h)) or not SHA_RE.match(h) or not os.path.isabs(os.path.expanduser(op)): fail("根清单条目无效")
        out.append((resolve(op), resolve(ap, root), h.lower()))
    return out
def load_rows(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        r = csv.DictReader(f)
        if not r.fieldnames or not all(k in r.fieldnames for k in ("原位置", "归档副本", "SHA256")): fail("CSV 缺少必要字段")
        rows = []
        for n, row in enumerate(r, 2):
            if not any(isinstance(v, str) and v.strip() for v in row.values()): continue
            old, keep, h = ((row.get(k) or "").strip() for k in ("原位置", "归档副本", "SHA256"))
            if not old or not keep or not SHA_RE.match(h): fail("CSV 第 %d 行无效" % n)
            rows.append((old, keep, h.lower()))
    return rows if rows else fail("CSV 没有数据行")
def parse_stub(raw, path):
    lines = raw.decode("utf-8").splitlines(True)
    if not lines or lines[0].rstrip("\r\n") != MARKER: fail("AgentBay 标识不符: " + path)
    f = {}
    for i, line in enumerate(lines):
        b = line.rstrip("\r\n")
        for k in ("原路径：", "归档路径：", "SHA256："):
            if b.startswith(k):
                if k in f: fail("桩字段重复: " + path)
                f[k] = (i, b[len(k):], line[len(b):])
    return lines, f
def build_changes(rows, root):
    entries, changes = load_entries(root), {}
    for raw_old, raw_keep, h in rows:
        old, keep = resolve(raw_old, root), resolve(raw_keep, root)
        hits = [e for e in entries if norm(e[1]) == norm(old) and e[2] == h]
        if len(hits) != 1: fail("根清单无法唯一匹配旧根路径: " + raw_old)
        orig = hits[0][0]
        if sha(read_reg(keep)) != h: fail("分类文件摘要不符: " + raw_keep)
        parent, name = os.path.split(orig)
        if not os.path.isdir(parent): continue
        pat = re.compile(r"^" + re.escape(name) + r"(?:\.\d+)?\.archived\.md$")
        for fn in sorted(os.listdir(parent)):
            if not pat.match(fn): continue
            path = os.path.join(parent, fn); before = read_reg(path)
            if not before.startswith(MARKER.encode()): continue
            lines, f = parse_stub(before, path); arc = f.get("归档路径：")
            if not arc or norm(resolve(arc[1], root)) != norm(old): continue
            og, sh = f.get("原路径："), f.get("SHA256：")
            if not og or not sh or norm(resolve(og[1])) != norm(orig) or sh[1].lower() != h: fail("桩校验不符: " + path)
            newv = portable(keep) if arc[1].startswith(("~/", "~\\")) else os.path.normpath(keep) if os.path.isabs(os.path.expanduser(arc[1])) else raw_keep
            lines[arc[0]] = "归档路径：" + newv + arc[2]
            after = "".join(lines).encode("utf-8"); key = norm(path)
            if key in changes and changes[key][2] != after: fail("同一桩文件目标不一致: " + path)
            if after != before: changes[key] = (path, before, after)
    return list(changes.values())
def atomic_write(path, data):
    s = os.lstat(path)
    if linkish(s) or not stat.S_ISREG(s.st_mode): fail("目标不是普通文件: " + path)
    fd, tmp = tempfile.mkstemp(prefix=".p0Stubs-", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "wb") as f: f.write(data); f.flush(); os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try: os.unlink(tmp)
        except OSError: pass
        raise
def apply_changes(changes, root, bdir):
    if os.path.lexists(bdir):
        s = os.lstat(bdir)
        if linkish(s) or not stat.S_ISDIR(s.st_mode) or os.listdir(bdir): fail("备份目录必须不存在或为空: " + bdir)
    else: os.makedirs(bdir)
    files = [{"path": p, "before": base64.b64encode(b).decode("ascii"), "before_sha": sha(b), "after_sha": sha(a)} for p, b, a in changes]
    with open(os.path.join(bdir, "meta.json"), "x", encoding="utf-8") as f:
        json.dump({"version": 1, "root": root, "files": files}, f, ensure_ascii=False); f.write("\n")
    for p, b, a in changes: atomic_write(p, a)
def rollback(root, bdir):
    meta = json.loads(read_reg(os.path.join(bdir, "meta.json")).decode("utf-8"))
    if not isinstance(meta, dict) or meta.get("version") != 1 or not isinstance(meta.get("root"), str) or norm(meta["root"]) != norm(root) or not isinstance(meta.get("files"), list):
        fail("备份元数据无效")
    plan = []
    for it in meta["files"]:
        if not isinstance(it, dict) or not all(isinstance(it.get(k), str) for k in ("path", "before", "before_sha", "after_sha")):
            fail("备份条目无效")
        path, backup = it["path"], base64.b64decode(it["before"].encode("ascii"))
        if sha(backup) != it["before_sha"]: fail("备份原文摘要不符: " + path)
        cur = sha(read_reg(path))
        if cur == it["before_sha"]: continue
        if cur != it["after_sha"]: fail("当前桩文件已变化，拒绝回滚: " + path)
        plan.append((path, backup))
    for path, backup in plan: atomic_write(path, backup)
    print("已回滚 %d 个桩文件。" % len(plan))
def main():
    p = argparse.ArgumentParser(description="P0 归档桩路径修正（默认只预演）"); p.add_argument("csv"); p.add_argument("root"); p.add_argument("backupdir")
    g = p.add_mutually_exclusive_group(); g.add_argument("--apply", action="store_true"); g.add_argument("--rollback", action="store_true")
    a = p.parse_args(); root, bdir = resolve(a.root), resolve(a.backupdir)
    try:
        if a.rollback: rollback(root, bdir); return 0
        changes = build_changes(load_rows(a.csv), root)
        if not a.apply:
            print("预演通过：待修改 %d 个归档桩（未改动文件）" % len(changes))
            for path, _, _ in changes: print("  " + path)
            return 0
        apply_changes(changes, root, bdir)
        print("已修改 %d 个归档桩；备份目录: %s" % (len(changes), bdir)); return 0
    except Exception as exc:
        print("错误: %s" % exc, file=sys.stderr); return 1
if __name__ == "__main__":
    raise SystemExit(main())
