"""
Config-driven isolated residential IP & dialer-proxy relay switcher for Clash Verge (Mihomo)
and optional OpenWrt/Nikki routers.

All sensitive values (main protected IP, Clash paths, router credentials, API tokens,
preferred relay node names) are loaded strictly from `vela.config.json` (gitignored)
and/or environment variables (`VELA_CONFIG`, `VELA_MAIN_PROTECTED_IP`,
`VELA_ROUTER_PASS`, `VELA_ROUTER_API_TOKEN`).
"""

import ipaddress
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
DEFAULT_CONFIG_PATH = os.environ.get("VELA_CONFIG") or os.path.join(REPO_ROOT, "vela.config.json")


def load_config() -> dict:
    if os.path.exists(DEFAULT_CONFIG_PATH):
        try:
            with open(DEFAULT_CONFIG_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {}


def build_settings(cfg: dict) -> dict:
    clash_cfg = cfg.get("clash") or {}
    router_cfg = cfg.get("router") or {}

    data_dir = cfg.get("dataDir") or os.path.join(REPO_ROOT, "data")
    if not os.path.isabs(data_dir):
        data_dir = os.path.abspath(os.path.join(REPO_ROOT, data_dir))
    temp_dir = cfg.get("tempDir") or tempfile.gettempdir()

    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    clash_dir = clash_cfg.get("dir") or os.path.join(appdata, "io.github.clash-verge-rev.clash-verge-rev")
    clash_profile = clash_cfg.get("profilePath") or ""
    if not clash_profile:
        profiles_dir = os.path.join(clash_dir, "profiles")
        if os.path.isdir(profiles_dir):
            yamls = [
                os.path.join(profiles_dir, n)
                for n in os.listdir(profiles_dir)
                if n.lower().endswith((".yaml", ".yml")) and not n.startswith(".")
            ]
            if len(yamls) == 1:
                clash_profile = yamls[0]

    preferred_relays = [
        str(x).strip()
        for x in (clash_cfg.get("preferredRelays") or [])
        if str(x).strip()
    ]

    return {
        "mainProtectedIp": (os.environ.get("VELA_MAIN_PROTECTED_IP") or cfg.get("mainProtectedIp") or "").strip(),
        "mainProtectedNode": (cfg.get("mainProtectedNode") or "").strip(),
        "dataDir": data_dir,
        "tempDir": temp_dir,
        "clashDir": clash_dir,
        "clashProfile": clash_profile,
        "clashBin": clash_cfg.get("mihomoBin") or "",
        "clashBackup": os.path.join(temp_dir, "vela-clash-profile.bak-last"),
        "lastBackupJson": os.path.join(data_dir, "last-ip-backup.json"),
        "listenerName": (clash_cfg.get("listenerName") or "codex-isolated").strip(),
        "preferredRelays": preferred_relays,
        "routerEnabled": bool(router_cfg.get("enabled", False)) and bool(router_cfg.get("host")),
        "routerHost": str(router_cfg.get("host") or "").strip(),
        "routerPort": int(router_cfg.get("port") or 22),
        "routerUser": str(router_cfg.get("user") or "root").strip(),
        "routerPass": os.environ.get("VELA_ROUTER_PASS") or str(router_cfg.get("password") or ""),
        "routerApiPort": int(router_cfg.get("apiPort") or 9090),
        "routerApiToken": os.environ.get("VELA_ROUTER_API_TOKEN") or str(router_cfg.get("apiToken") or ""),
        "routerProPath": str(router_cfg.get("proPath") or "/etc/nikki/profiles/pro.yaml").strip(),
        "routerRunPath": str(router_cfg.get("runPath") or "/etc/nikki/run/config.yaml").strip(),
        "routerMihomoBin": str(router_cfg.get("mihomoBin") or "mihomo").strip(),
        "routerBackupDir": str(router_cfg.get("backupDir") or "/tmp").strip().rstrip("/") or "/tmp",
        "routerKnownHosts": str(router_cfg.get("knownHostsPath") or "").strip(),
    }


SETTINGS = build_settings(load_config())


def is_clash_running() -> bool:
    if os.name != "nt":
        return False
    try:
        out = subprocess.check_output(
            ["tasklist", "/FI", "IMAGENAME eq verge-mihomo.exe", "/NH"],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=4,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return "verge-mihomo.exe" in out.lower()
    except Exception:
        return False


def validate_host(host: str) -> str:
    h = str(host or "").strip()
    if not h:
        raise ValueError("IP / 主机地址不能为空")
    protected = SETTINGS["mainProtectedIp"]
    if protected and h == protected:
        raise ValueError(f"防串台熔断：禁止将隔离出口设为受保护的主力 IP ({protected})")
    try:
        ipaddress.IPv4Address(h)
        return h
    except ValueError:
        pass
    if re.fullmatch(
        r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+",
        h,
    ):
        return h
    raise ValueError(f"无效的 IP 或主机名格式: {h}")


def validate_port(port) -> int:
    try:
        p = int(str(port).strip())
    except Exception:
        raise ValueError(f"端口必须是数字: {port}")
    if p < 1 or p > 65535:
        raise ValueError(f"端口超出范围 (1-65535): {p}")
    return p


def validate_cred(val: str, label: str) -> str:
    s = str(val or "").strip()
    if not s:
        raise ValueError(f"{label}不能为空")
    if any(ch in s for ch in ["'", '"', "\\", "\n", "\r", "{", "}", ",", "\t"]):
        raise ValueError(f"{label}包含不安全字符（禁止引号、反斜杠、逗号、大括号、制表符或换行）")
    return s


def mask_secret(s: str) -> str:
    if not s:
        return ""
    if len(s) <= 4:
        return "*" * len(s)
    return s[:2] + "*" * (len(s) - 4) + s[-2:]


def unescape_yaml_str(s: str) -> str:
    if not s:
        return ""
    s = re.sub(r"\\U([0-9a-fA-F]{8})", lambda m: chr(int(m.group(1), 16)), s)
    s = re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), s)
    return s


def _strip_quotes(val: str) -> str:
    s = str(val or "").strip()
    if len(s) >= 2 and ((s[0] == "'" and s[-1] == "'") or (s[0] == '"' and s[-1] == '"')):
        return unescape_yaml_str(s[1:-1])
    return unescape_yaml_str(s)


def _iter_block_items(text: str, section_name: str):
    """Yield (start_idx, end_idx, block_lines) for each `- ...` item inside a top-level YAML list section."""
    lines = text.splitlines(keepends=True)
    in_section = False
    cur_start = None
    cur_indent = None
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if not in_section:
            if re.match(rf"^{re.escape(section_name)}:\s*(?:#.*)?$", line):
                in_section = True
            continue
        if stripped and not stripped.startswith("#") and re.match(r"^[A-Za-z0-9_-]+:", line):
            if cur_start is not None:
                yield cur_start, idx, lines[cur_start:idx]
            return
        m_item = re.match(r"^(\s*)-\s+", line)
        if m_item:
            indent = len(m_item.group(1))
            if cur_start is None:
                cur_start = idx
                cur_indent = indent
            elif indent == cur_indent:
                yield cur_start, idx, lines[cur_start:idx]
                cur_start = idx
    if in_section and cur_start is not None:
        yield cur_start, len(lines), lines[cur_start:]


def _extract_block_field(block_text: str, field: str) -> str:
    # Flow style
    m = re.search(rf"""\b{re.escape(field)}:\s*(?:'([^']*)'|"([^"]*)"|([^,'"\s}}]+))""", block_text)
    if m:
        return unescape_yaml_str(next(g for g in m.groups() if g is not None).strip())
    # Block style
    m2 = re.search(rf"""^\s*(?:-\s*)?{re.escape(field)}:\s*(.+?)\s*$""", block_text, re.MULTILINE)
    if m2:
        raw = re.sub(r"\s+#.*$", "", m2.group(1)).strip()
        return _strip_quotes(raw)
    return ""


def _replace_field_in_block(block_lines: list, field: str, replacement_val: str, quote: bool = False):
    formatted = f"'{replacement_val}'" if quote else str(replacement_val)
    # Single-line flow item
    if len(block_lines) == 1 and re.match(r"^\s*-\s*\{", block_lines[0]):
        new_line, n = re.subn(
            rf"""(\b{re.escape(field)}:\s*)(?:'[^']*'|"[^"]*"|[^,'"\s}}]+)""",
            lambda m: f"{m.group(1)}{formatted}",
            block_lines[0],
            count=1,
        )
        return [new_line], n

    # Multi-line block item
    out = []
    replaced = 0
    pat = re.compile(rf"""^(\s*(?:-\s*)?{re.escape(field)}:\s*)(.+?)(\r?\n?)$""")
    for line in block_lines:
        if replaced == 0:
            m = pat.match(line)
            if m:
                out.append(f"{m.group(1)}{formatted}{m.group(3)}")
                replaced = 1
                continue
        out.append(line)
    if replaced == 0 and field in ("server", "port", "username", "password", "dialer-proxy"):
        return list(block_lines), 0
    return out, replaced


def list_relay_candidates(text: str):
    """Return direct relay proxy names (no dialer-proxy) from both flow- and block-style YAML."""
    relays = []
    relay_types = {"vless", "vmess", "trojan", "hysteria2", "ss", "ssr", "tuic", "anytls", "wireguard"}
    for _, _, block_lines in _iter_block_items(text, "proxies"):
        blk = "".join(block_lines)
        if re.search(r"\bdialer-proxy:", blk):
            continue
        name = _extract_block_field(blk, "name")
        ptype = _extract_block_field(blk, "type").lower()
        if ptype in relay_types and name and name not in relays:
            relays.append(name)
    return relays


def find_proxy_name_in_text(text: str, target_name: str) -> bool:
    for _, _, block_lines in _iter_block_items(text, "proxies"):
        if _extract_block_field("".join(block_lines), "name") == target_name:
            return True
    return False


def parse_isolated_node(text: str):
    listener_name = SETTINGS["listenerName"]
    node_name = ""
    for _, _, block_lines in _iter_block_items(text, "listeners"):
        blk = "".join(block_lines)
        if _extract_block_field(blk, "name") == listener_name:
            node_name = _extract_block_field(blk, "proxy")
            break
    if not node_name:
        raise ValueError(f"未在配置中找到 {listener_name} 监听规则")

    protected_node = SETTINGS["mainProtectedNode"]
    if protected_node and node_name == protected_node:
        raise ValueError(f"安全熔断：{listener_name} 指向了受保护节点 ({node_name})")

    matches = []
    for start, end, block_lines in _iter_block_items(text, "proxies"):
        blk = "".join(block_lines)
        if _extract_block_field(blk, "name") == node_name:
            matches.append((start, end, block_lines, blk))
    if len(matches) != 1:
        raise ValueError(f"节点 '{node_name}' 在 proxies 中匹配到 {len(matches)} 条（必须精确为 1 条）")

    start, end, block_lines, blk = matches[0]
    protected_ip = SETTINGS["mainProtectedIp"]
    if protected_ip and protected_ip in blk:
        raise ValueError(f"安全熔断：目标节点配置包含主力保护 IP ({protected_ip})")

    port_s = _extract_block_field(blk, "port")
    return {
        "startIndex": start,
        "endIndex": end,
        "nodeName": node_name,
        "host": _extract_block_field(blk, "server"),
        "port": int(port_s) if port_s.isdigit() else 0,
        "username": _extract_block_field(blk, "username"),
        "password": _extract_block_field(blk, "password"),
        "dialerProxy": _extract_block_field(blk, "dialer-proxy"),
    }


def _check_protected_ip_unchanged(orig_text: str, new_text: str):
    protected_ip = SETTINGS["mainProtectedIp"]
    if protected_ip and orig_text.count(protected_ip) != new_text.count(protected_ip):
        raise ValueError("安全校验失败：受保护主力 IP 出现次数发生变化，已中止写入")


def rewrite_isolated_node(text: str, host: str, port: int, username: str, password: str, dialer_proxy: str = None):
    info = parse_isolated_node(text)
    lines = text.splitlines(keepends=True)
    block = lines[info["startIndex"]:info["endIndex"]]

    block, n1 = _replace_field_in_block(block, "server", host, quote=False)
    block, n2 = _replace_field_in_block(block, "port", str(port), quote=False)
    block, n3 = _replace_field_in_block(block, "username", username, quote=True)
    block, n4 = _replace_field_in_block(block, "password", password, quote=True)

    if (n1, n2, n3, n4) != (1, 1, 1, 1):
        raise ValueError(f"节点字段替换不完整 (server={n1}, port={n2}, user={n3}, pass={n4})")

    if dialer_proxy is not None:
        dp = validate_cred(dialer_proxy, "前置中转节点名")
        if not find_proxy_name_in_text(text, dp):
            raise ValueError(f"配置中未找到前置中转节点 '{dp}'")
        block, n5 = _replace_field_in_block(block, "dialer-proxy", dp, quote=True)
        if n5 != 1:
            raise ValueError("节点未找到 dialer-proxy 字段，无法切换前置中转")

    new_lines = lines[:info["startIndex"]] + block + lines[info["endIndex"]:]
    new_text = "".join(new_lines)
    _check_protected_ip_unchanged(text, new_text)
    return new_text, info, "".join(block).strip()


def rewrite_isolated_relay_only(text: str, dialer_proxy: str):
    dp = validate_cred(dialer_proxy, "前置中转节点名")
    if not find_proxy_name_in_text(text, dp):
        raise ValueError(f"配置中未找到前置中转节点 '{dp}'")
    info = parse_isolated_node(text)
    lines = text.splitlines(keepends=True)
    block = lines[info["startIndex"]:info["endIndex"]]
    block, n = _replace_field_in_block(block, "dialer-proxy", dp, quote=True)
    if n != 1:
        raise ValueError("节点未找到 dialer-proxy 字段，无法切换前置中转")
    new_text = "".join(lines[:info["startIndex"]] + block + lines[info["endIndex"]:])
    _check_protected_ip_unchanged(text, new_text)
    return new_text, info, "".join(block).strip()


def read_last_backup():
    path = SETTINGS["lastBackupJson"]
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if data.get("host") and data.get("port"):
            return data
    except Exception:
        pass
    return None


def save_last_backup(prev_info: dict):
    if not prev_info or not prev_info.get("host") or not prev_info.get("port"):
        return
    path = SETTINGS["lastBackupJson"]
    os.makedirs(os.path.dirname(path), exist_ok=True)
    payload = {
        "host": prev_info["host"],
        "port": prev_info["port"],
        "username": prev_info.get("username", ""),
        "password": prev_info.get("password", ""),
        "nodeName": prev_info.get("nodeName", ""),
    }
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    try:
        os.chmod(path, 0o600)
    except Exception:
        pass


def read_clash_config():
    profile = SETTINGS["clashProfile"]
    if not profile or not os.path.exists(profile):
        return None
    with open(profile, "r", encoding="utf-8") as f:
        raw = f.read()
    return parse_isolated_node(raw)


def _validate_clash_file():
    clash_bin = SETTINGS["clashBin"]
    if not clash_bin or not os.path.exists(clash_bin):
        return
    env = os.environ.copy()
    env["TEMP"] = SETTINGS["tempDir"]
    env["TMP"] = SETTINGS["tempDir"]
    proc = subprocess.run(
        [clash_bin, "-t", "-d", SETTINGS["clashDir"], "-f", SETTINGS["clashProfile"]],
        capture_output=True,
        text=True,
        timeout=12,
        env=env,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if proc.returncode != 0:
        raise RuntimeError(f"mihomo -t 校验失败: {(proc.stderr or proc.stdout).strip()[:200]}")


def sync_clash(host: str, port: int, username: str, password: str, dry_run: bool = False):
    profile = SETTINGS["clashProfile"]
    if not profile or not os.path.exists(profile):
        return {"ok": False, "skipped": True, "message": "未配置或未找到本机 Clash 配置文件"}
    with open(profile, "rb") as f:
        orig_text = f.read().decode("utf-8")
    new_text, prev_info, preview_block = rewrite_isolated_node(orig_text, host, port, username, password)
    clash_running = is_clash_running()
    if dry_run:
        return {
            "ok": True,
            "dryRun": True,
            "clashRunning": clash_running,
            "prev": {"host": prev_info["host"], "port": prev_info["port"]},
            "previewBlock": preview_block,
            "message": "Clash 配置预演校验通过（未写入）",
        }

    bak = SETTINGS["clashBackup"]
    os.makedirs(os.path.dirname(bak), exist_ok=True)
    shutil.copy2(profile, bak)
    try:
        with open(profile, "wb") as f:
            f.write(new_text.encode("utf-8"))
        _validate_clash_file()
    except Exception:
        shutil.copy2(bak, profile)
        raise

    msg = f"{os.path.basename(profile)} 已更新并通过语法校验"
    msg += "（请在 Clash 订阅页刷新生效）" if clash_running else "（Clash 未运行，下次启动即生效）"
    return {"ok": True, "clashRunning": clash_running, "message": msg, "prev": prev_info}


def sync_clash_relay(dialer_proxy: str, dry_run: bool = False):
    profile = SETTINGS["clashProfile"]
    if not profile or not os.path.exists(profile):
        return {"ok": False, "skipped": True, "message": "未配置或未找到本机 Clash 配置文件"}
    with open(profile, "rb") as f:
        orig_text = f.read().decode("utf-8")
    new_text, prev_info, preview_block = rewrite_isolated_relay_only(orig_text, dialer_proxy)
    clash_running = is_clash_running()
    if dry_run:
        return {
            "ok": True,
            "dryRun": True,
            "prevRelay": prev_info["dialerProxy"],
            "previewBlock": preview_block,
            "message": "Clash 中转预演通过",
        }

    bak = SETTINGS["clashBackup"]
    os.makedirs(os.path.dirname(bak), exist_ok=True)
    shutil.copy2(profile, bak)
    try:
        with open(profile, "wb") as f:
            f.write(new_text.encode("utf-8"))
        _validate_clash_file()
    except Exception:
        shutil.copy2(bak, profile)
        raise

    return {
        "ok": True,
        "clashRunning": clash_running,
        "prevRelay": prev_info["dialerProxy"],
        "message": f"{os.path.basename(profile)} 已切换前置中转为 {dialer_proxy} 并通过校验",
    }


def ssh_exec(client, cmd: str, timeout: int = 12):
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    exit_code = stdout.channel.recv_exit_status()
    out = stdout.read().decode("utf-8", "replace").strip()
    err = stderr.read().decode("utf-8", "replace").strip()
    return exit_code, out, err


def _connect_router():
    if not SETTINGS["routerEnabled"]:
        return None, {"ok": False, "skipped": True, "message": "未启用路由器同步（可在 vela.config.json 配置 router.enabled=true）"}
    import paramiko

    client = paramiko.SSHClient()
    known_hosts = SETTINGS["routerKnownHosts"]
    if known_hosts and os.path.exists(known_hosts):
        client.load_host_keys(known_hosts)
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
    else:
        # LAN convenience (TOFU); provide router.knownHostsPath for strict host-key verification.
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        client.connect(
            SETTINGS["routerHost"],
            port=SETTINGS["routerPort"],
            username=SETTINGS["routerUser"],
            password=SETTINGS["routerPass"],
            timeout=5,
            banner_timeout=5,
            auth_timeout=5,
            look_for_keys=False,
            allow_agent=False,
        )
        return client, None
    except Exception as e:
        return None, {"ok": False, "unreachable": True, "message": f"无法连接路由器 {SETTINGS['routerHost']}: {e}"}


def _router_reload_cmd() -> str:
    run_path = SETTINGS["routerRunPath"]
    api_port = SETTINGS["routerApiPort"]
    token = SETTINGS["routerApiToken"]
    payload = json.dumps({"path": run_path})
    auth_args = f"-H {shlex.quote('Authorization: Bearer ' + token)} " if token else ""
    return (
        f"curl -s -o /dev/null -w '%{{http_code}}' -X PUT "
        f"{auth_args}-d {shlex.quote(payload)} "
        f"{shlex.quote(f'http://127.0.0.1:{api_port}/configs')}"
    )


def _apply_router_files(transform_fn, dry_run: bool = False, ok_label: str = "路由器配置已更新"):
    client, err_res = _connect_router()
    if err_res:
        return err_res
    pro_path = SETTINGS["routerProPath"]
    run_path = SETTINGS["routerRunPath"]
    run_dir = os.path.dirname(run_path) or "/etc/nikki/run"
    bak_dir = SETTINGS["routerBackupDir"]
    bak_pro = f"{bak_dir}/vela-pro.yaml.bak"
    bak_run = f"{bak_dir}/vela-run-config.yaml.bak"
    mihomo_bin = SETTINGS["routerMihomoBin"]

    try:
        sftp = client.open_sftp()
        try:
            with sftp.open(pro_path, "rb") as f:
                pro_bytes = f.read()
            with sftp.open(run_path, "rb") as f:
                run_bytes = f.read()

            new_pro, prev_pro, preview_pro = transform_fn(pro_bytes.decode("utf-8"))
            new_run, _, preview_run = transform_fn(run_bytes.decode("utf-8"))

            if dry_run:
                return {
                    "ok": True,
                    "dryRun": True,
                    "prev": {"host": prev_pro["host"], "port": prev_pro["port"], "dialerProxy": prev_pro["dialerProxy"]},
                    "previewPro": preview_pro,
                    "previewRun": preview_run,
                    "message": "路由器预演校验通过（未写入）",
                }

            with sftp.open(bak_pro, "wb") as f:
                f.write(pro_bytes)
            with sftp.open(bak_run, "wb") as f:
                f.write(run_bytes)

            try:
                with sftp.open(pro_path, "wb") as f:
                    f.write(new_pro.encode("utf-8"))
                with sftp.open(run_path, "wb") as f:
                    f.write(new_run.encode("utf-8"))

                test_cmd = f"{shlex.quote(mihomo_bin)} -t -d {shlex.quote(run_dir)} -f {shlex.quote(run_path)}"
                rc, out, err = ssh_exec(client, test_cmd, timeout=12)
                if rc != 0:
                    raise RuntimeError(f"路由器 mihomo -t 校验失败: {(err or out)[:220]}")

                rc_api, http_code, err_api = ssh_exec(client, _router_reload_cmd(), timeout=10)
                if rc_api != 0 or http_code.strip() != "204":
                    raise RuntimeError(f"路由器热重载失败 (HTTP {http_code or '000'} {err_api[:120]})")
            except Exception:
                try:
                    with sftp.open(pro_path, "wb") as f:
                        f.write(pro_bytes)
                    with sftp.open(run_path, "wb") as f:
                        f.write(run_bytes)
                    ssh_exec(client, _router_reload_cmd(), timeout=8)
                except Exception:
                    pass
                raise

            return {
                "ok": True,
                "httpCode": 204,
                "prev": prev_pro,
                "prevRelay": prev_pro.get("dialerProxy", ""),
                "message": f"{ok_label}（HTTP 204 热重载）",
            }
        finally:
            sftp.close()
    finally:
        client.close()


def read_available_relays():
    preferred = SETTINGS["preferredRelays"]
    discovered = []
    profile = SETTINGS["clashProfile"]
    if profile and os.path.exists(profile):
        try:
            with open(profile, "r", encoding="utf-8") as f:
                discovered = list_relay_candidates(f.read())
        except Exception:
            pass
    if preferred:
        ordered = [r for r in preferred if not discovered or r in discovered]
        return ordered or discovered
    return discovered


def handle_inspect():
    info = read_clash_config()
    bak = read_last_backup()
    result = {
        "ok": True,
        "clashRunning": is_clash_running(),
        "clashConfigured": _path_exists(SETTINGS["clashProfile"]),
        "routerEnabled": SETTINGS["routerEnabled"],
        "routerHost": SETTINGS["routerHost"] if SETTINGS["routerEnabled"] else "",
        "mainProtectedIp": SETTINGS["mainProtectedIp"],
        "current": None,
        "backup": None,
        "relays": read_available_relays(),
    }
    if info:
        result["current"] = {
            "host": info["host"],
            "port": info["port"],
            "username": info["username"],
            "hasPassword": bool(info["password"]),
            "passwordMasked": mask_secret(info["password"]),
            "nodeName": info["nodeName"],
            "dialerProxy": info["dialerProxy"],
        }
    if bak:
        result["backup"] = {
            "host": bak["host"],
            "port": bak["port"],
            "username": bak.get("username", ""),
            "nodeName": bak.get("nodeName", ""),
        }
    return result


def _path_exists(p: str) -> bool:
    return bool(p and os.path.exists(p))


def handle_set_relay(req: dict):
    dialer_proxy = validate_cred(req.get("dialerProxy", ""), "前置中转节点名")
    dry_run = bool(req.get("dryRun", False))
    sync_r = bool(req.get("syncRouter", True)) and SETTINGS["routerEnabled"]
    sync_c = bool(req.get("syncClash", True)) and _path_exists(SETTINGS["clashProfile"])
    if not sync_r and not sync_c:
        raise ValueError("未配置可用的同步目标（请先在 vela.config.json 配置 clash.profilePath 或 router）")
    router_res = _apply_router_files(
        lambda t: rewrite_isolated_relay_only(t, dialer_proxy),
        dry_run=dry_run,
        ok_label=f"路由器已热切换前置中转为 {dialer_proxy}",
    ) if sync_r else None
    clash_res = sync_clash_relay(dialer_proxy, dry_run=dry_run) if sync_c else None
    any_ok = (router_res and router_res.get("ok")) or (clash_res and clash_res.get("ok"))
    if not any_ok:
        errs = [x.get("message") for x in (router_res, clash_res) if x and not x.get("ok")]
        raise RuntimeError("；".join(errs) or "前置中转切换失败")
    return {
        "ok": True,
        "dryRun": dry_run,
        "dialerProxy": dialer_proxy,
        "router": router_res,
        "clash": clash_res,
    }


def handle_apply(req: dict):
    dry_run = bool(req.get("dryRun", False))
    sync_r = bool(req.get("syncRouter", True)) and SETTINGS["routerEnabled"]
    sync_c = bool(req.get("syncClash", True)) and _path_exists(SETTINGS["clashProfile"])
    if not sync_r and not sync_c:
        raise ValueError("未配置可用的同步目标（请先在 vela.config.json 配置 clash.profilePath 或 router）")

    host = validate_host(req.get("host", ""))
    port = validate_port(req.get("port", ""))

    cur_local = read_clash_config()
    username_raw = str(req.get("username") or "").strip()
    password_raw = str(req.get("password") or "").strip()
    if not username_raw and cur_local:
        username_raw = cur_local.get("username", "")
    if not password_raw and cur_local:
        password_raw = cur_local.get("password", "")

    username = validate_cred(username_raw, "代理用户名")
    password = validate_cred(password_raw, "代理密码")

    router_res = None
    clash_res = None
    prev_for_backup = cur_local

    if sync_r:
        router_res = _apply_router_files(
            lambda t: rewrite_isolated_node(t, host, port, username, password),
            dry_run=dry_run,
            ok_label="路由器 pro.yaml + run/config.yaml 已更新并校验",
        )
        if router_res.get("prev"):
            prev_for_backup = router_res["prev"]

    if sync_c:
        clash_res = sync_clash(host, port, username, password, dry_run=dry_run)
        if not prev_for_backup and clash_res.get("prev"):
            prev_for_backup = clash_res["prev"]

    any_ok = (router_res and router_res.get("ok")) or (clash_res and clash_res.get("ok"))
    if not any_ok:
        err_parts = [x.get("message") for x in (router_res, clash_res) if x and not x.get("ok")]
        raise RuntimeError("；".join(err_parts) or "替换失败")

    if not dry_run and prev_for_backup and (
        prev_for_backup.get("host") != host
        or prev_for_backup.get("port") != port
        or prev_for_backup.get("username") != username
        or prev_for_backup.get("password") != password
    ):
        save_last_backup(prev_for_backup)

    if router_res and "prev" in router_res:
        router_res["prev"] = {"host": router_res["prev"].get("host"), "port": router_res["prev"].get("port")}
    if clash_res and "prev" in clash_res:
        clash_res["prev"] = {"host": clash_res["prev"].get("host"), "port": clash_res["prev"].get("port")}

    return {
        "ok": True,
        "dryRun": dry_run,
        "target": {
            "host": host,
            "port": port,
            "username": username,
            "passwordMasked": mask_secret(password),
        },
        "router": router_res,
        "clash": clash_res,
    }


def handle_rollback(req: dict):
    bak = read_last_backup()
    if not bak:
        raise ValueError("没有可回滚的上一条 IP 备份记录")
    return handle_apply({
        "host": bak["host"],
        "port": bak["port"],
        "username": bak.get("username", ""),
        "password": bak.get("password", ""),
        "syncRouter": bool(req.get("syncRouter", True)),
        "syncClash": bool(req.get("syncClash", True)),
        "dryRun": bool(req.get("dryRun", False)),
    })


def main():
    try:
        raw = sys.stdin.read().strip()
        req = json.loads(raw) if raw else {"action": "inspect"}
        action = req.get("action", "inspect")
        if action == "inspect":
            out = handle_inspect()
        elif action == "apply":
            out = handle_apply(req)
        elif action == "set-relay":
            out = handle_set_relay(req)
        elif action == "rollback":
            out = handle_rollback(req)
        else:
            raise ValueError(f"Unsupported action: {action}")
        print(json.dumps(out, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
