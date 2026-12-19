import argparse
import datetime
import json
import os
import re
import shutil
import sqlite3


def strip_vela_provider_toml(config_path: str, old_provider: str, dry_run: bool) -> bool:
    if not os.path.exists(config_path):
        return False
    with open(config_path, "r", encoding="utf-8") as f:
        raw = f.read()

    lines = raw.splitlines(keepends=True)
    out = []
    skip_section = False
    changed = False
    sec_header_re = re.compile(rf"^\s*\[model_providers\.{re.escape(old_provider)}\]\s*$")
    any_header_re = re.compile(r"^\s*\[[^\]]+\]\s*$")
    top_provider_re = re.compile(rf'^\s*model_provider\s*=\s*"{re.escape(old_provider)}"\s*(?:#.*)?$')

    for line in lines:
        stripped = line.rstrip("\r\n")
        if sec_header_re.match(stripped):
            skip_section = True
            changed = True
            continue
        if skip_section:
            if any_header_re.match(stripped):
                skip_section = False
            else:
                changed = True
                continue
        if top_provider_re.match(stripped):
            changed = True
            continue
        out.append(line)

    new_text = "".join(out).rstrip() + "\n"
    if changed and not dry_run:
        with open(config_path, "w", encoding="utf-8") as f:
            f.write(new_text)
    return changed


def patch_jsonl_header(jsonl_path: str, old_provider: str, dry_run: bool) -> bool:
    if not jsonl_path or not os.path.exists(jsonl_path):
        return False
    with open(jsonl_path, "r", encoding="utf-8") as f:
        first_line = f.readline()
        rest = f.read()
    if not first_line.strip():
        return False
    try:
        obj = json.loads(first_line)
    except json.JSONDecodeError:
        return False
    payload = obj.get("payload") if isinstance(obj, dict) else None
    if isinstance(payload, dict) and payload.get("model_provider") == old_provider:
        payload["model_provider"] = "openai"
        if not dry_run:
            nl = "\r\n" if first_line.endswith("\r\n") else "\n"
            with open(jsonl_path, "w", encoding="utf-8") as f:
                f.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + nl + rest)
        return True
    return False


def main():
    parser = argparse.ArgumentParser(description="Migrate legacy reverse-proxy Codex threads back to native openai.")
    parser.add_argument("--codex-dir", default=os.path.join(os.path.expanduser("~"), ".codex"))
    parser.add_argument("--backup-dir", default="")
    parser.add_argument("--old-provider", default="vela")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    codex_dir = os.path.abspath(args.codex_dir)
    db_path = os.path.join(codex_dir, "state_5.sqlite")
    cfg_path = os.path.join(codex_dir, "config.toml")
    old_prov = args.old_provider

    if not os.path.exists(db_path):
        print(json.dumps({
            "ok": True,
            "skipped": True,
            "message": f"未找到 {db_path}（全新用户无需迁移旧会话）",
            "configCleaned": strip_vela_provider_toml(cfg_path, old_prov, args.dry_run),
        }, ensure_ascii=False))
        return

    conn = sqlite3.connect(db_path, timeout=8)
    try:
        cur = conn.cursor()
        rows = cur.execute(
            "SELECT id, rollout_path FROM threads WHERE model_provider = ?",
            (old_prov,),
        ).fetchall()

        ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        backup_dir = args.backup_dir or os.path.join(codex_dir, f"vela-migration-bak-{ts}")

        if not rows:
            cfg_cleaned = strip_vela_provider_toml(cfg_path, old_prov, args.dry_run)
            counts = cur.execute("SELECT model_provider, COUNT(*) FROM threads GROUP BY model_provider").fetchall()
            print(json.dumps({
                "ok": True,
                "migratedRows": 0,
                "patchedJsonl": 0,
                "configCleaned": cfg_cleaned,
                "finalCounts": counts,
                "message": "无旧反代会话需要迁移",
            }, ensure_ascii=False))
            return

        if not args.dry_run:
            os.makedirs(backup_dir, exist_ok=True)
            for fname in ("state_5.sqlite", "state_5.sqlite-wal", "state_5.sqlite-shm", "config.toml"):
                src = os.path.join(codex_dir, fname)
                if os.path.exists(src):
                    shutil.copy2(src, os.path.join(backup_dir, fname))
            rollout_bak = os.path.join(backup_dir, "rollouts")
            os.makedirs(rollout_bak, exist_ok=True)
            for _, rpath in rows:
                if rpath and os.path.exists(rpath):
                    shutil.copy2(rpath, os.path.join(rollout_bak, os.path.basename(rpath)))

        patched_jsonl = 0
        for _, rpath in rows:
            if patch_jsonl_header(rpath, old_prov, args.dry_run):
                patched_jsonl += 1

        if not args.dry_run:
            cur.execute("UPDATE threads SET model_provider = 'openai' WHERE model_provider = ?", (old_prov,))
            conn.commit()
            integrity = cur.execute("PRAGMA integrity_check").fetchone()[0]
        else:
            integrity = "dry-run"

        cfg_cleaned = strip_vela_provider_toml(cfg_path, old_prov, args.dry_run)
        final_counts = cur.execute("SELECT model_provider, COUNT(*) FROM threads GROUP BY model_provider").fetchall()

        print(json.dumps({
            "ok": True,
            "dryRun": args.dry_run,
            "backupDir": "" if args.dry_run else backup_dir,
            "migratedRows": len(rows),
            "patchedJsonl": patched_jsonl,
            "integrity": integrity,
            "configCleaned": cfg_cleaned,
            "finalCounts": final_counts,
        }, ensure_ascii=False))
    finally:
        conn.close()


if __name__ == "__main__":
    main()
