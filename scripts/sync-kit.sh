#!/usr/bin/env bash
# Zero-external-dep standalone copy/update sync & byte-parity check tool for agy-mcp-kit.
#
# Usage:
#   ./scripts/sync-kit.sh [--panel] [--files f1,f2,...] [--map src=dest ...] <target-repo-dir> [...]
#   ./scripts/sync-kit.sh --check [--panel] [--files f1,f2,...] [--map src=dest ...] [<target-repo-dir> ...]
set -euo pipefail

KIT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$KIT_ROOT/kit-manifest.json"

usage() {
  cat >&2 <<'EOF'
Usage:
  sync-kit.sh [--panel] [--files src1,src2,...] [--map src=dest ...] <target-repo-dir> [...]
  sync-kit.sh --check [--panel] [--files src1,src2,...] [--map src=dest ...] [<target-repo-dir> ...]
EOF
  exit 2
}

MODE="sync"
FILES_CSV=""
MAPS=()
TARGET_DIRS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --check) MODE="check"; shift ;;
    --panel) FILES_CSV="${FILES_CSV:+${FILES_CSV},}panel/tokens.css,panel/bridge.ts,panel/guard.ts"; shift ;;
    --files) [ $# -ge 2 ] || usage; FILES_CSV="${FILES_CSV:+${FILES_CSV},}$2"; shift 2 ;;
    --map) [ $# -ge 2 ] || usage; MAPS+=("$2"); shift 2 ;;
    -h|--help) usage ;;
    -*) echo "sync-kit: unknown option: $1" >&2; usage ;;
    *) TARGET_DIRS+=("$1"); shift ;;
  esac
done

export KIT_ROOT MANIFEST MODE FILES_CSV
MAP_JOINED="$( [ ${#MAPS[@]} -gt 0 ] && printf '%s\n' "${MAPS[@]}" || true )"
TARGETS_JOINED="$( [ ${#TARGET_DIRS[@]} -gt 0 ] && printf '%s\n' "${TARGET_DIRS[@]}" || true )"
export MAP_JOINED TARGETS_JOINED

python3 - <<'PY'
import json, os, stat, subprocess, sys, tempfile
from pathlib import Path

kit_root = Path(os.environ["KIT_ROOT"]).resolve()
manifest_path = Path(os.environ["MANIFEST"])
mode = os.environ.get("MODE", "sync").strip()
files_csv = os.environ.get("FILES_CSV", "").strip()
target_list = [l for l in os.environ.get("TARGETS_JOINED", "").splitlines() if l.strip()]
map_lines = [l for l in os.environ.get("MAP_JOINED", "").splitlines() if l.strip()]

O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
SYNC_META_NAME = ".agy-kit-sync.json"
DEFAULT_SIBLING_SLOTS = (
    ("agy-deck",),
    ("context-radar-mcp", "context-radar"),
    ("mac-clamshell-mcp", "clam-guard"),
    ("chrome-stream-mcp", "remote-cast"),
    ("colab-mcp", "colab-deck"),
)

def fail(msg: str, code: int = 1) -> None:
    sys.stderr.write(f"sync-kit: {msg}\n")
    sys.exit(code)

def read_bytes_nofollow(p: Path) -> bytes:
    try:
        fd = os.open(str(p), os.O_RDONLY | O_NOFOLLOW)
    except OSError as exc:
        fail(f"refusing to read '{p}': {exc}")
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            fail(f"expected regular file, refusing '{p}'")
        with os.fdopen(fd, "rb") as f:
            fd = -1
            return f.read()
    finally:
        if fd >= 0:
            os.close(fd)

def load_json_nofollow(p: Path) -> dict:
    try:
        data = json.loads(read_bytes_nofollow(p).decode("utf-8"))
    except json.JSONDecodeError as exc:
        fail(f"invalid JSON in '{p}': {exc}")
    if not isinstance(data, dict):
        fail(f"expected JSON object in '{p}'")
    return data

def atomic_write_bytes(dest_path: Path, data: bytes, file_mode: int | None = None) -> None:
    fd, tmp_name = tempfile.mkstemp(prefix=".agy-kit-tmp-", dir=str(dest_path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            fd = -1
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if file_mode is not None:
            os.chmod(tmp_name, stat.S_IMODE(file_mode))
        os.replace(tmp_name, str(dest_path))
    except Exception:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

def validate_dest_rel(target_dir: Path, dest_rel: str) -> Path:
    if not isinstance(dest_rel, str) or not dest_rel or "\x00" in dest_rel or "\\" in dest_rel:
        fail(f"unsafe destination path '{dest_rel}'")
    if dest_rel.startswith("/") or (len(dest_rel) >= 2 and dest_rel[1] == ":"):
        fail(f"destination path must be relative to target root: '{dest_rel}'")
    parts = dest_rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        fail(f"path traversal or empty segment rejected in destination: '{dest_rel}'")
    if parts[0].lower() == ".git" or dest_rel == SYNC_META_NAME:
        fail(f"reserved destination path rejected: '{dest_rel}'")
    cur = target_dir
    for part in parts:
        cur = cur / part
        if cur.is_symlink():
            fail(f"symlink rejected in destination path: '{dest_rel}'")
    norm_t, norm_d = os.path.normpath(str(target_dir)), os.path.normpath(str(cur))
    if os.path.commonpath([norm_t, norm_d]) != norm_t or norm_d == norm_t:
        fail(f"destination escapes target repository root: '{dest_rel}'")
    return cur

def read_kit_version() -> str:
    cargo_path = kit_root / "Cargo.toml"
    try:
        import tomllib
        with cargo_path.open("rb") as f:
            ver = tomllib.load(f).get("package", {}).get("version")
        if isinstance(ver, str) and ver.strip():
            return ver.strip()
    except ImportError:
        in_pkg = False
        for line in cargo_path.read_text(encoding="utf-8").splitlines():
            s = line.split("#", 1)[0].strip()
            if s.startswith("[") and s.endswith("]"):
                in_pkg = s == "[package]"
            elif in_pkg and "=" in s and s.split("=", 1)[0].strip() == "version":
                return s.split("=", 1)[1].strip().strip('"').strip("'")
    except Exception as exc:
        fail(f"failed to parse {cargo_path}: {exc}")
    return "0.0.0"

def read_kit_commit() -> str:
    try:
        return subprocess.check_output(
            ["git", "-C", str(kit_root), "rev-parse", "HEAD"], stderr=subprocess.DEVNULL, text=True
        ).strip() or "uncommitted"
    except Exception:
        return "uncommitted"

def load_canonical_files(expected_version: str) -> tuple[dict[str, str], dict[str, bytes]]:
    manifest = load_json_nofollow(manifest_path)
    if mode == "check" and manifest.get("version") != expected_version:
        fail(f"kit-manifest.json version ({manifest.get('version')!r}) does not match Cargo.toml ({expected_version})")
    raw_files = manifest.get("files")
    if not isinstance(raw_files, dict) or not raw_files:
        fail(f"missing or invalid files map in {manifest_path}")
    out, raw_bytes = {}, {}
    for src, info in raw_files.items():
        if not isinstance(info, dict) or not isinstance(info.get("defaultDest"), str):
            fail(f"malformed entry for '{src}' in {manifest_path}")
        src_p = kit_root / src
        if not src_p.is_file() or src_p.is_symlink():
            fail(f"missing or invalid canonical kit file: {src}")
        out[src] = info["defaultDest"]
        raw_bytes[src] = read_bytes_nofollow(src_p)
    return out, raw_bytes

def resolve_default_siblings() -> list[str]:
    found = []
    for candidates in DEFAULT_SIBLING_SLOTS:
        for name in candidates:
            cand = kit_root.parent / name
            if cand.is_symlink():
                fail(f"refusing symlinked sibling target directory: {cand}")
            if cand.is_dir():
                found.append(str(cand))
                break
    return found

kit_version = read_kit_version()
canonical_files, canonical_bytes = load_canonical_files(kit_version)

if not target_list:
    if mode == "check":
        target_list = resolve_default_siblings()
        if not target_list:
            fail("no <target-repo-dir> specified and no sibling plugin checkouts found", code=2)
    else:
        fail("<target-repo-dir> is required", code=2)

kit_commit = read_kit_commit() if mode == "sync" else ""

def open_target(target_raw: str) -> tuple[Path, Path, dict[str, str]]:
    p = Path(target_raw)
    if p.is_symlink():
        fail(f"refusing symlinked target directory: {target_raw}")
    target_dir = p.resolve()
    if not target_dir.is_dir():
        fail(f"target directory does not exist: {target_dir}")
    sync_file = target_dir / SYNC_META_NAME
    if sync_file.is_symlink():
        fail(f"refusing symlinked sync metadata file: {sync_file}")
    custom_maps = {}
    for item in map_lines:
        if "=" not in item:
            fail(f"invalid --map '{item}', expected src=dest", code=2)
        s, d = (x.strip() for x in item.split("=", 1))
        if s not in canonical_files:
            fail(f"unknown kit source in --map: '{s}'", code=2)
        validate_dest_rel(target_dir, d)
        custom_maps[s] = d
    return target_dir, sync_file, custom_maps

def select_files(prev_files: dict[str, dict[str, str]], custom_maps: dict[str, str]) -> list[tuple[str, str]]:
    prev_dest = {info["source"]: dest for dest, info in prev_files.items()}
    dest_for = lambda s: custom_maps.get(s, prev_dest.get(s, canonical_files[s]))
    selected, seen = [], set()
    if files_csv:
        for raw in files_csv.split(","):
            src = raw.strip()
            if not src or src in seen:
                continue
            if src not in canonical_files:
                fail(f"unknown kit file '{src}'")
            seen.add(src)
            selected.append((src, dest_for(src)))
    elif prev_files:
        for dest, info in sorted(prev_files.items()):
            src = info["source"]
            if src in canonical_files:
                if src in custom_maps:
                    if src not in seen:
                        selected.append((src, custom_maps[src]))
                        seen.add(src)
                else:
                    selected.append((src, dest))
                    seen.add(src)
        for src, dest in custom_maps.items():
            if src not in seen:
                selected.append((src, dest))
                seen.add(src)
    else:
        return [(src, dest_for(src)) for src in canonical_files]
    if "LICENSE" not in seen:
        selected.append(("LICENSE", dest_for("LICENSE")))
    return selected

def check_target(target_raw: str) -> bool:
    target_dir, sync_file, custom_maps = open_target(target_raw)
    label = target_dir.name
    drifted, prev_files = [], {}
    has_meta = sync_file.exists()

    if has_meta:
        prev = load_json_nofollow(sync_file)
        if prev.get("schemaVersion") != 1:
            drifted.append(f"  {label}/{SYNC_META_NAME}: schemaVersion drift ({prev.get('schemaVersion')!r} != 1)")
        if prev.get("kit") != "agy-mcp-kit":
            drifted.append(f"  {label}/{SYNC_META_NAME}: kit drift ({prev.get('kit')!r} != 'agy-mcp-kit')")
        ver = prev.get("kitVersion")
        if ver != kit_version:
            disp = ver if isinstance(ver, str) and ver else repr(ver)
            drifted.append(f"  {label}/{SYNC_META_NAME}: kitVersion drift ({disp} != {kit_version})")
        raw_prev = prev.get("files")
        if not isinstance(raw_prev, dict) or not raw_prev:
            drifted.append(f"  {label}/{SYNC_META_NAME}: missing or empty files map")
        else:
            seen_low = {}
            for dest, info in sorted(raw_prev.items()):
                validate_dest_rel(target_dir, dest)
                low = dest.lower()
                if low in seen_low:
                    drifted.append(f"  {label}/{dest}: case-colliding tracked destination with '{seen_low[low]}'")
                    continue
                seen_low[low] = dest
                if not isinstance(info, dict) or not isinstance(info.get("source"), str):
                    drifted.append(f"  {label}/{SYNC_META_NAME}: malformed entry for '{dest}'")
                    continue
                src_name = info["source"]
                if src_name not in canonical_files:
                    if not files_csv:
                        drifted.append(f"  {label}/{dest}: unknown kit source '{src_name}' in {SYNC_META_NAME}")
                    continue
                prev_files[dest] = {"source": src_name}
    else:
        drifted.append(f"  {label}/{SYNC_META_NAME}: missing sync metadata (expected kitVersion {kit_version})")

    selected = select_files(prev_files, custom_maps)
    dest_seen = {}
    for src, dest in selected:
        dest_p = validate_dest_rel(target_dir, dest)
        low = dest.lower()
        if low in dest_seen:
            fail(f"duplicate or case-colliding destination path '{dest}' (collides with '{dest_seen[low][0]}' for '{dest_seen[low][1]}')")
        dest_seen[low] = (dest, src)
        if has_meta and prev_files and dest not in prev_files and src not in custom_maps:
            drifted.append(f"  {label}/{SYNC_META_NAME}: untracked destination '{dest}' (<- {src})")
        if not dest_p.exists():
            drifted.append(f"  {label}/{dest} (<- {src}): missing file")
            continue
        if not dest_p.is_file():
            drifted.append(f"  {label}/{dest} (<- {src}): expected regular file")
            continue
        actual, expected = read_bytes_nofollow(dest_p), canonical_bytes[src]
        if actual != expected:
            detail = f"{len(actual)} B != expected {len(expected)} B" if len(actual) != len(expected) else f"{len(actual)} B"
            drifted.append(f"  {label}/{dest} (<- {src}): byte drift ({detail})")

    if drifted:
        sys.stderr.write(f"sync-kit: drift detected in {label}:\n" + "\n".join(drifted) + "\n")
        return False
    print(f"sync-kit: verified {len(selected)} file(s) in {label} (kitVersion {kit_version})")
    return True

def sync_target(target_raw: str) -> None:
    target_dir, sync_file, custom_maps = open_target(target_raw)
    prev_files = {}
    if sync_file.exists():
        raw_prev = load_json_nofollow(sync_file).get("files", {})
        if not isinstance(raw_prev, dict):
            fail(f"malformed files map in {sync_file}")
        for dest, info in raw_prev.items():
            validate_dest_rel(target_dir, dest)
            if not isinstance(info, dict) or not isinstance(info.get("source"), str):
                fail(f"malformed entry for '{dest}' in {sync_file}")
            prev_files[dest] = {"source": info["source"]}

    selected = select_files(prev_files, custom_maps)
    sel_srcs = {src for src, _ in selected}
    dest_seen = {}
    for old_dest, old_info in prev_files.items():
        if old_info["source"] not in sel_srcs:
            low = old_dest.lower()
            if low in dest_seen:
                fail(f"case-colliding tracked destination '{old_dest}' (collides with '{dest_seen[low][0]}' for '{dest_seen[low][1]}')")
            dest_seen[low] = (old_dest, old_info["source"])

    plan = []
    for src, dest in selected:
        dest_p = validate_dest_rel(target_dir, dest)
        low = dest.lower()
        if low in dest_seen:
            fail(f"duplicate or case-colliding destination path '{dest}' (collides with '{dest_seen[low][0]}' for '{dest_seen[low][1]}')")
        dest_seen[low] = (dest, src)
        plan.append((src, dest, kit_root / src, dest_p))

    synced = dict(prev_files)
    for src, dest, src_p, dest_p in plan:
        validate_dest_rel(target_dir, dest)
        dest_p.parent.mkdir(parents=True, exist_ok=True)
        validate_dest_rel(target_dir, dest)
        atomic_write_bytes(dest_p, canonical_bytes[src], file_mode=src_p.stat().st_mode)
        for old_dest in [k for k, v in synced.items() if k != dest and v.get("source") == src]:
            del synced[old_dest]
        synced[dest] = {"source": src}

    payload = {
        "schemaVersion": 1,
        "kit": "agy-mcp-kit",
        "kitVersion": kit_version,
        "kitCommit": kit_commit,
        "files": dict(sorted(synced.items())),
    }
    if sync_file.is_symlink():
        fail(f"refusing symlinked sync metadata file: {sync_file}")
    atomic_write_bytes(sync_file, (json.dumps(payload, indent=2) + "\n").encode("utf-8"))
    print(f"sync-kit: synced {len(plan)} file(s) into {target_dir} ({len(synced)} tracked in {SYNC_META_NAME})")

if mode == "check":
    if not all([check_target(t) for t in target_list]):
        sys.exit(1)
else:
    for t in target_list:
        sync_target(t)
PY
