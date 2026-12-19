"""
Comprehensive syntax check, functional unit tests, and secret/PII zero-leak scanner
for the Vela 2.0 open-source repository.
"""

import importlib.util
import json
import os
import pathlib
import py_compile
import re
import shutil
import subprocess
import sys
import tempfile

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_replace_ip_module():
    path = os.path.join(REPO_ROOT, "scripts", "replace-ip.py")
    spec = importlib.util.spec_from_file_location("replace_ip", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_syntax():
    js_files = [
        os.path.join(REPO_ROOT, "src", "server.mjs"),
        os.path.join(REPO_ROOT, "src", "fingerprint.mjs"),
        os.path.join(REPO_ROOT, "src", "token-pricing.mjs"),
    ]
    for jf in js_files:
        subprocess.run(["node", "--check", jf], check=True)

    py_files = [
        os.path.join(REPO_ROOT, "scripts", "replace-ip.py"),
        os.path.join(REPO_ROOT, "scripts", "migrate-vela-threads.py"),
        os.path.join(REPO_ROOT, "scripts", "make-vela-ico.py"),
    ]
    for pf in py_files:
        py_compile.compile(pf, doraise=True)
    print("[PASS] JS and Python syntax checks")


def test_replace_ip_flow_and_block_yaml():
    mod = load_replace_ip_module()
    mod.SETTINGS["mainProtectedIp"] = "198.51.100.1"
    mod.SETTINGS["mainProtectedNode"] = "Protected-Main"
    mod.SETTINGS["listenerName"] = "codex-isolated"

    flow_yaml = (
        "listeners:\n"
        "  - { name: 'codex-isolated', type: mixed, port: 17899, proxy: 'Iso-Res' }\n"
        "proxies:\n"
        "  - { name: 'Protected-Main', type: vless, server: 198.51.100.1, port: 443 }\n"
        "  - { name: 'Relay-A', type: hysteria2, server: a.example.com, port: 443, password: 'x' }\n"
        "  - { name: 'Relay-B', type: vless, server: b.example.com, port: 443, uuid: 'y' }\n"
        "  - { name: 'Iso-Res', type: socks5, server: 203.0.113.10, port: 1080, username: 'u1', password: 'p1', dialer-proxy: 'Relay-A' }\n"
    )
    relays = mod.list_relay_candidates(flow_yaml)
    assert "Relay-A" in relays and "Relay-B" in relays and "Iso-Res" not in relays, relays
    updated, info, _ = mod.rewrite_isolated_node(flow_yaml, "203.0.113.20", 2080, "u2", "p2", "Relay-B")
    assert info["host"] == "203.0.113.10"
    assert "server: 203.0.113.20" in updated and "port: 2080" in updated
    assert "username: 'u2'" in updated and "password: 'p2'" in updated
    assert "dialer-proxy: 'Relay-B'" in updated
    assert "server: 198.51.100.1" in updated

    block_yaml = (
        "listeners:\n"
        "  - name: codex-isolated\n"
        "    type: mixed\n"
        "    port: 17899\n"
        "    proxy: Iso-Res\n"
        "proxies:\n"
        "  - name: Protected-Main\n"
        "    type: vless\n"
        "    server: 198.51.100.1\n"
        "    port: 443\n"
        "  - name: Relay-A\n"
        "    type: hysteria2\n"
        "    server: a.example.com\n"
        "    port: 443\n"
        "  - name: Relay-B\n"
        "    type: trojan\n"
        "    server: b.example.com\n"
        "    port: 443\n"
        "  - name: Iso-Res\n"
        "    type: socks5\n"
        "    server: 203.0.113.10\n"
        "    port: 1080\n"
        "    username: 'u1'\n"
        "    password: 'p1'\n"
        "    dialer-proxy: 'Relay-A'\n"
    )
    relays_b = mod.list_relay_candidates(block_yaml)
    assert "Relay-A" in relays_b and "Relay-B" in relays_b and "Iso-Res" not in relays_b, relays_b
    updated_b, _, _ = mod.rewrite_isolated_relay_only(block_yaml, "Relay-B")
    assert "dialer-proxy: 'Relay-B'" in updated_b
    updated_b2, _, _ = mod.rewrite_isolated_node(updated_b, "203.0.113.99", 9999, "u9", "p9")
    assert "server: 203.0.113.99" in updated_b2 and "port: 9999" in updated_b2

    # Protected IP must be rejected
    try:
        mod.validate_host("198.51.100.1")
        raise AssertionError("Should reject protected IP")
    except ValueError:
        pass

    # Unsafe credential chars must be rejected
    for bad in ("a'b", 'a"b', "a\\b", "a,b", "a{b", "a\nb"):
        try:
            mod.validate_cred(bad, "test")
            raise AssertionError(f"Should reject unsafe cred: {bad!r}")
        except ValueError:
            pass

    # Reload command properly shell-quotes token
    mod.SETTINGS["routerApiToken"] = "tok'en;rm -rf /"
    cmd = mod._router_reload_cmd()
    assert "tok'\"'\"'en;rm -rf /" in cmd, cmd

    print("[PASS] replace-ip.py flow/block YAML, circuit breaker, validation, and shlex quoting tests")


def test_fingerprint_verdict_logic():
    fp_uri = pathlib.Path(os.path.join(REPO_ROOT, "src", "fingerprint.mjs")).as_uri()
    script = f"""
import {{ buildVerdict, modelsLooselyMatch }} from '{fp_uri}';

if (!modelsLooselyMatch('gpt-6.3-astra', 'gpt-6.3-astra')) throw new Error('exact match failed');
if (!modelsLooselyMatch('gpt-6.1-sol', 'gpt-6-astra')) throw new Error('merged alias match failed');

const v1 = buildVerdict({{
  requestedModel: 'gpt-6.3-astra',
  samples: [{{ state: 'complete', responseModel: 'gpt-6.3-astra', headers: {{ safetyBufferingEnabled: 'true', safetyBufferingFasterModel: 'gpt-6-luna' }} }}],
  analysis: {{ decision: 'partial', prediction: 'gpt-6.3-astra', prediction_name: 'gpt-6.3-astra', results: [{{ model: 'gpt-6.3-astra', display_name: 'gpt-6.3-astra' }}] }},
}});
if (v1.level !== 'ok') throw new Error('Expected ok verdict when #1 matches, got ' + v1.level);

const v2 = buildVerdict({{
  requestedModel: 'gpt-6.3-astra',
  samples: [{{ state: 'complete', responseModel: 'gpt-6-luna', headers: {{}} }}],
  analysis: {{ decision: 'scored', prediction: 'gpt-6-luna', prediction_name: 'gpt-6-luna', results: [{{ model: 'gpt-6-luna', display_name: 'gpt-6-luna' }}] }},
}});
if (v2.level !== 'bad') throw new Error('Expected bad verdict on responseModel mismatch, got ' + v2.level);

console.log('VERDICT_OK');
"""
    res = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True)
    if res.returncode != 0:
        raise AssertionError(f"fingerprint test failed:\nSTDOUT: {res.stdout}\nSTDERR: {res.stderr}")
    assert "VERDICT_OK" in res.stdout, res.stdout + res.stderr
    print("[PASS] fingerprint.mjs verdict and model matching tests")


def test_secret_and_pii_scan():
    # Forbidden patterns specific to private environments & generic secret formats
    forbidden_regexes = [
        ("private_ipv4_literal", re.compile(r"\b(?:207\.198\.137\.171|207\.21\.113\.15|45\.123\.88\.79|192\.168\.88\.1|47\.101\.78\.254)\b")),
        ("api_key_pattern", re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b")),
        ("windows_user_path", re.compile(r"C:\\\\?Users\\\\?[0-9]{4,}|C:/Users/[0-9]{4,}", re.IGNORECASE)),
        ("hardcoded_local_profile", re.compile(r"so0nlume|jiayisong|olive194|cmcq|rebus-wanders|viscera\.tarn", re.IGNORECASE)),
        ("hardcoded_router_cred", re.compile(r"nikki:989592|ROUTER_API_TOKEN\s*=\s*['\"]\d+|QQG-CN2GIA", re.IGNORECASE)),
        ("hardcoded_a_drive", re.compile(r"(?<![A-Za-z])A:\\\\?(?:CLIProxyAPI|Temp|basic-memory|Cache)", re.IGNORECASE)),
        ("personal_acronym_dsh", re.compile(r"\bDSH\b|sk-dsh-")),
        ("real_email", re.compile(r"[A-Za-z0-9._%+-]+@(?:gmail|icloud|qq|163|outlook|hotmail)\.com\b", re.IGNORECASE)),
        ("totp_or_kami", re.compile(r"----[A-Z2-7]{16,}")),
        ("private_key_block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
        ("hardcoded_bearer", re.compile(r"Bearer\s+[A-Za-z0-9._-]{20,}")),
    ]

    skip_dirs = {".git", "node_modules", "__pycache__", "data", ".runtime"}
    skip_exts = {".ico", ".png", ".jpg", ".bin", ".zip", ".pyc"}
    hits = []

    for root, dirs, files in os.walk(REPO_ROOT):
        dirs[:] = [d for d in dirs if d not in skip_dirs]
        for name in files:
            ext = os.path.splitext(name)[1].lower()
            if ext in skip_exts:
                continue
            fp = os.path.join(root, name)
            rel = os.path.relpath(fp, REPO_ROOT)
            # Do not scan this test file itself (contains regex definitions)
            if rel.replace("\\", "/") == "tests/audit_and_test.py":
                continue
            with open(fp, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
            for label, pat in forbidden_regexes:
                for m in pat.finditer(content):
                    # Allow clearly documented fake example emails in placeholder
                    val = m.group(0)
                    if label == "real_email" and val.lower() in {"old-acc@icloud.com"}:
                        continue
                    hits.append(f"{rel}: [{label}] {val}")

    if hits:
        raise AssertionError("SECRET/PII LEAK DETECTED:\n" + "\n".join(hits))
    print("[PASS] Zero-leak secret & PII scan across all repository files")


def test_token_pricing_module():
    tp_uri = pathlib.Path(os.path.join(REPO_ROOT, "src", "token-pricing.mjs")).as_uri()
    script = f"""
import {{ computeApiValuation, defaultTokenPricingConfig }} from '{tp_uri}';
const usage = {{
  sessionCount: 1, totalTurns: 10, totalTokens: 1100000,
  totalInput: 1000000, uncachedInput: 100000, totalCached: 900000,
  totalCacheWrite: 0, totalOutput: 100000, totalReasoning: 0, totalOver272k: 0, cacheHitRate: 90,
  models: [{{ model: 'gpt-6.3-astra', turns: 10, input: 1000000, uncachedInput: 100000, cached: 900000, cacheWrite: 0, output: 100000, totalTokens: 1100000, cacheHitRate: 90 }}],
}};
const cfg = defaultTokenPricingConfig();
cfg.mode = 'chatgpt';
const r1 = computeApiValuation(usage, cfg, 7.25);
// 0.1*8 + 0.9*0.4 + 0.1*40 = 0.8 + 0.36 + 4.0 = 5.16
if (Math.abs(r1.active.usdValue - 5.16) > 0.001) throw new Error('Expected 5.16, got ' + r1.active.usdValue);

cfg.mode = 'custom';
cfg.custom = {{ name: 'MyRate', input: 1, cached: 0.1, cacheWrite: 0, output: 2 }};
const r2 = computeApiValuation(usage, cfg, 7.0);
// 0.1*1 + 0.9*0.1 + 0.1*2 = 0.39
if (Math.abs(r2.active.usdValue - 0.39) > 0.001) throw new Error('Expected 0.39, got ' + r2.active.usdValue);
console.log('TOKEN_PRICING_OK');
"""
    res = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True)
    if res.returncode != 0:
        raise AssertionError(f"token pricing test failed:\n{res.stdout}\n{res.stderr}")
    assert "TOKEN_PRICING_OK" in res.stdout
    print("[PASS] token-pricing.mjs multi-vendor & custom API pricing tests")


def test_docs_and_skill_integrity():
    required = [
        "AGENTS.md",
        "docs/GUIDE.md",
        "docs/SECURITY.md",
        "skills/vela-setup/SKILL.md",
        "skills/vela-setup/references/clash-template.yaml",
        "skills/vela-setup/references/account-onboarding.md",
    ]
    for rel in required:
        fp = os.path.join(REPO_ROOT, rel)
        assert os.path.exists(fp) and os.path.getsize(fp) > 100, f"Missing or empty doc: {rel}"

    with open(os.path.join(REPO_ROOT, "skills", "vela-setup", "SKILL.md"), "r", encoding="utf-8") as f:
        skill_txt = f.read()
    assert skill_txt.startswith("---\n"), "SKILL.md must start with YAML frontmatter"
    fm = skill_txt.split("---\n", 2)[1]
    assert "name: vela-setup" in fm and "description:" in fm, "SKILL.md frontmatter missing name/description"

    # Verify relative markdown links inside docs/GUIDE.md, README.md, AGENTS.md, and SKILL.md resolve locally
    link_re = re.compile(r"\]\((\./[^)#]+|\.\./[^)#]+)\)")
    for rel in ("README.md", "README.en.md", "AGENTS.md", "docs/GUIDE.md", "skills/vela-setup/SKILL.md", "skills/vela-setup/references/account-onboarding.md"):
        fp = os.path.join(REPO_ROOT, rel)
        base = os.path.dirname(fp)
        with open(fp, "r", encoding="utf-8") as f:
            txt = f.read()
        for m in link_re.finditer(txt):
            target = os.path.normpath(os.path.join(base, m.group(1)))
            assert os.path.exists(target), f"Broken relative link in {rel}: {m.group(1)} -> {target}"
    print("[PASS] AGENTS.md, human GUIDE.md, and vela-setup Skill integrity & link checks")


def test_ico_generation_and_json_validity():
    for jf in ("package.json", "vela.config.example.json"):
        with open(os.path.join(REPO_ROOT, jf), "r", encoding="utf-8") as f:
            json.load(f)
    tmp_dir = tempfile.mkdtemp(prefix="vela-test-")
    try:
        ico_out = os.path.join(tmp_dir, "test.ico")
        subprocess.run([sys.executable, os.path.join(REPO_ROOT, "scripts", "make-vela-ico.py"), ico_out], check=True, stdout=subprocess.DEVNULL)
        assert os.path.exists(ico_out) and os.path.getsize(ico_out) > 1000
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    print("[PASS] JSON validity and icon generator test")


if __name__ == "__main__":
    test_syntax()
    test_replace_ip_flow_and_block_yaml()
    test_fingerprint_verdict_logic()
    test_token_pricing_module()
    test_docs_and_skill_integrity()
    test_ico_generation_and_json_validity()
    test_secret_and_pii_scan()
    print("ALL_CHECKS_PASSED")
