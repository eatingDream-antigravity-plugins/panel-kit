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

Options:
  --check            Verify byte-for-byte kit file parity and .agy-kit-sync.json kitVersion
                     (defaults to existing sibling plugin repos when <target-repo-dir> is omitted)
  --panel            Select the unified Lucid Indigo panel kit (panel/tokens.css,panel/bridge.ts,panel/guard.ts)
  --files csv        Comma-separated canonical kit paths to sync or check
  --map src=dest     Override destination path inside each target repo
EOF
  exit 2
}

MODE="sync"
FILES_CSV=""
MAPS=()
TARGET_DIRS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --check)
      MODE="check"
      shift ;;
    --panel)
      if [ -n "$FILES_CSV" ]; then
        FILES_CSV="${FILES_CSV},panel/tokens.css,panel/bridge.ts,panel/guard.ts"
      else
        FILES_CSV="panel/tokens.css,panel/bridge.ts,panel/guard.ts"
      fi
      shift ;;
    --files)
      [ $# -ge 2 ] || usage
      if [ -n "$FILES_CSV" ]; then
        FILES_CSV="${FILES_CSV},$2"
      else
        FILES_CSV="$2"
      fi
      shift 2 ;;
    --map)
      [ $# -ge 2 ] || usage
      MAPS+=("$2"); shift 2 ;;
    -h|--help) usage ;;
    -*) echo "sync-kit: unknown option: $1" >&2; usage ;;
    *)
      TARGET_DIRS+=("$1"); shift ;;
  esac
done

export KIT_ROOT MANIFEST MODE FILES_CSV
MAP_JOINED=""
if [ ${#MAPS[@]} -gt 0 ]; then
  MAP_JOINED="$(printf '%s\n' "${MAPS[@]}")"
fi
export MAP_JOINED
TARGETS_JOINED=""
if [ ${#TARGET_DIRS[@]} -gt 0 ]; then
  TARGETS_JOINED="$(printf '%s\n' "${TARGET_DIRS[@]}")"
fi
export TARGETS_JOINED

python3 - <<'PY'
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

kit_root = Path(os.environ["KIT_ROOT"]).resolve()
manifest_path = Path(os.environ["MANIFEST"])
mode = os.environ.get("MODE", "sync").strip()
files_csv = os.environ.get("FILES_CSV", "").strip()
target_list = [l for l in os.environ.get("TARGETS_JOINED", "").splitlines() if l.strip()]
map_lines = [l for l in os.environ.get("MAP_JOINED", "").splitlines() if l.strip()]

O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
SYNC_META_NAME = ".agy-kit-sync.json"
DEFAULT_SIBLING_SLOTS: tuple[tuple[str, ...], ...] = (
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
    flags = os.O_RDONLY | O_NOFOLLOW
    try:
        fd = os.open(str(p), flags)
    except OSError as exc:
        fail(f"refusing to read '{p}': {exc}")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            fail(f"expected regular file, refusing '{p}'")
        with os.fdopen(fd, "rb") as f:
            fd = -1
            return f.read()
    finally:
        if fd >= 0:
            os.close(fd)

def read_text_nofollow(p: Path) -> str:
    return read_bytes_nofollow(p).decode("utf-8")

def atomic_write_bytes(dest_path: Path, data: bytes, file_mode: int | None = None) -> None:
    parent = dest_path.parent
    fd, tmp_name = tempfile.mkstemp(prefix=".agy-kit-tmp-", dir=str(parent))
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
    if not isinstance(dest_rel, str) or not dest_rel:
        fail(f"invalid destination path: {dest_rel!r}")
    if "\x00" in dest_rel or "\\" in dest_rel:
        fail(f"unsafe destination path '{dest_rel}'")
    if dest_rel.startswith("/") or (len(dest_rel) >= 2 and dest_rel[1] == ":"):
        fail(f"destination path must be relative to target root: '{dest_rel}'")
    parts = dest_rel.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            fail(f"path traversal or empty segment rejected in destination: '{dest_rel}'")
    if parts[0].lower() == ".git" or dest_rel == SYNC_META_NAME:
        fail(f"reserved destination path rejected: '{dest_rel}'")

    cur = target_dir
    for part in parts:
        cur = cur / part
        if cur.is_symlink():
            fail(f"symlink rejected in destination path: '{dest_rel}'")

    norm_target = os.path.normpath(str(target_dir))
    norm_dest = os.path.normpath(str(cur))
    if os.path.commonpath([norm_target, norm_dest]) != norm_target or norm_dest == norm_target:
        fail(f"destination escapes target repository root: '{dest_rel}'")
    return cur

def validate_sync_file(sync_file: Path) -> None:
    if sync_file.is_symlink():
        fail(f"refusing symlinked sync metadata file: {sync_file}")

def load_json_nofollow(p: Path) -> dict:
    raw = read_text_nofollow(p)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        fail(f"invalid JSON in '{p}': {exc}")
    if not isinstance(data, dict):
        fail(f"expected JSON object in '{p}'")
    return data

def read_kit_version() -> str:
    cargo_path = kit_root / "Cargo.toml"
    try:
        import tomllib
        with cargo_path.open("rb") as f:
            data = tomllib.load(f)
        ver = data.get("package", {}).get("version")
        if isinstance(ver, str) and ver.strip():
            return ver.strip()
    except ImportError:
        in_package = False
        for line in cargo_path.read_text(encoding="utf-8").splitlines():
            s = line.split("#", 1)[0].strip()
            if not s:
                continue
            if s.startswith("[") and s.endswith("]"):
                in_package = s == "[package]"
                continue
            if in_package and "=" in s:
                k, v = s.split("=", 1)
                if k.strip() == "version":
                    return v.strip().strip('"').strip("'")
    except Exception as exc:
        fail(f"failed to parse {cargo_path}: {exc}")
    return "0.0.0"

def read_kit_commit() -> str:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(kit_root), "rev-parse", "HEAD"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        return out or "uncommitted"
    except Exception:
        return "uncommitted"

def load_canonical_files(expected_version: str) -> tuple[dict[str, str], dict[str, bytes]]:
    manifest = load_json_nofollow(manifest_path)
    if mode == "check":
        manifest_ver = manifest.get("version")
        if manifest_ver != expected_version:
            fail(f"kit-manifest.json version ({manifest_ver!r}) does not match Cargo.toml ({expected_version})")
    raw_files = manifest.get("files")
    if not isinstance(raw_files, dict) or not raw_files:
        fail(f"missing or invalid files map in {manifest_path}")
    out: dict[str, str] = {}
    raw_bytes_by_src: dict[str, bytes] = {}
    for src, info in raw_files.items():
        if not isinstance(info, dict) or not isinstance(info.get("defaultDest"), str):
            fail(f"malformed entry for '{src}' in {manifest_path}")
        src_path = kit_root / src
        if not src_path.is_file() or src_path.is_symlink():
            fail(f"missing or invalid canonical kit file: {src}")
        out[src] = info["defaultDest"]
        raw_bytes_by_src[src] = read_bytes_nofollow(src_path)
    return out, raw_bytes_by_src

def resolve_default_siblings() -> list[str]:
    parent_dir = kit_root.parent
    discovered: list[str] = []
    for candidates in DEFAULT_SIBLING_SLOTS:
        for name in candidates:
            cand = parent_dir / name
            if cand.is_symlink():
                fail(f"refusing symlinked sibling target directory: {cand}")
            if cand.is_dir():
                discovered.append(str(cand))
                break
    return discovered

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

def parse_custom_maps(target_dir: Path) -> dict[str, str]:
    custom_maps: dict[str, str] = {}
    for item in map_lines:
        if "=" not in item:
            fail(f"invalid --map '{item}', expected src=dest", code=2)
        s, d = item.split("=", 1)
        s, d = s.strip(), d.strip()
        if s not in canonical_files:
            fail(f"unknown kit source in --map: '{s}'", code=2)
        validate_dest_rel(target_dir, d)
        custom_maps[s] = d
    return custom_maps

def select_files(
    prev_files: dict[str, dict[str, str]],
    custom_maps: dict[str, str],
) -> list[tuple[str, str]]:
    prev_dest_by_src = {info["source"]: dest for dest, info in prev_files.items()}
    selected: list[tuple[str, str]] = []
    if files_csv:
        seen_srcs: set[str] = set()
        for raw in files_csv.split(","):
            src = raw.strip()
            if not src:
                continue
            if src not in canonical_files:
                fail(f"unknown kit file '{src}'")
            if src in seen_srcs:
                continue
            seen_srcs.add(src)
            dest = custom_maps.get(src, prev_dest_by_src.get(src, canonical_files[src]))
            selected.append((src, dest))
        if "LICENSE" not in seen_srcs:
            lic_dest = custom_maps.get("LICENSE", prev_dest_by_src.get("LICENSE", canonical_files["LICENSE"]))
            selected.append(("LICENSE", lic_dest))
    elif prev_files:
        seen_srcs = set()
        for dest, info in sorted(prev_files.items()):
            src = info["source"]
            if src in canonical_files:
                if src in custom_maps:
                    if src not in seen_srcs:
                        selected.append((src, custom_maps[src]))
                        seen_srcs.add(src)
                else:
                    selected.append((src, dest))
                    seen_srcs.add(src)
        for src, dest in custom_maps.items():
            if src not in seen_srcs:
                selected.append((src, dest))
                seen_srcs.add(src)
        if "LICENSE" not in seen_srcs:
            lic_dest = custom_maps.get("LICENSE", prev_dest_by_src.get("LICENSE", canonical_files["LICENSE"]))
            selected.append(("LICENSE", lic_dest))
    else:
        for src, default_dest in canonical_files.items():
            selected.append((src, custom_maps.get(src, prev_dest_by_src.get(src, default_dest))))
    return selected

def check_target(target_raw: str) -> bool:
    target_raw_path = Path(target_raw)
    if target_raw_path.is_symlink():
        fail(f"refusing symlinked target directory: {target_raw}")
    target_dir = target_raw_path.resolve()
    if not target_dir.is_dir():
        fail(f"target directory does not exist: {target_dir}")

    target_label = target_dir.name
    sync_file = target_dir / SYNC_META_NAME
    validate_sync_file(sync_file)
    custom_maps = parse_custom_maps(target_dir)

    drifted: list[str] = []
    prev_files: dict[str, dict[str, str]] = {}
    has_sync_meta = sync_file.exists()

    if has_sync_meta:
        prev = load_json_nofollow(sync_file)
        actual_schema = prev.get("schemaVersion")
        if actual_schema != 1:
            drifted.append(f"  {target_label}/{SYNC_META_NAME}: schemaVersion drift ({actual_schema!r} != 1)")
        actual_kit = prev.get("kit")
        if actual_kit != "agy-mcp-kit":
            drifted.append(f"  {target_label}/{SYNC_META_NAME}: kit drift ({actual_kit!r} != 'agy-mcp-kit')")
        actual_ver = prev.get("kitVersion")
        if actual_ver != kit_version:
            ver_disp = actual_ver if isinstance(actual_ver, str) and actual_ver else repr(actual_ver)
            drifted.append(f"  {target_label}/{SYNC_META_NAME}: kitVersion drift ({ver_disp} != {kit_version})")

        raw_prev = prev.get("files")
        if not isinstance(raw_prev, dict) or not raw_prev:
            drifted.append(f"  {target_label}/{SYNC_META_NAME}: missing or empty files map")
        else:
            seen_prev_low: dict[str, str] = {}
            for dest, info in sorted(raw_prev.items()):
                validate_dest_rel(target_dir, dest)
                dest_low = dest.lower()
                if dest_low in seen_prev_low:
                    drifted.append(
                        f"  {target_label}/{dest}: case-colliding tracked destination with '{seen_prev_low[dest_low]}'"
                    )
                    continue
                seen_prev_low[dest_low] = dest
                if not isinstance(info, dict) or not isinstance(info.get("source"), str):
                    drifted.append(f"  {target_label}/{SYNC_META_NAME}: malformed entry for '{dest}'")
                    continue
                src_name = info["source"]
                if src_name not in canonical_files:
                    if not files_csv:
                        drifted.append(
                            f"  {target_label}/{dest}: unknown kit source '{src_name}' in {SYNC_META_NAME}"
                        )
                    continue
                prev_files[dest] = {"source": src_name}
    else:
        drifted.append(f"  {target_label}/{SYNC_META_NAME}: missing sync metadata (expected kitVersion {kit_version})")

    selected = select_files(prev_files, custom_maps)
    dest_seen: dict[str, tuple[str, str]] = {}
    for src, dest in selected:
        dest_path = validate_dest_rel(target_dir, dest)
        dest_low = dest.lower()
        if dest_low in dest_seen:
            orig_dest, orig_src = dest_seen[dest_low]
            fail(f"duplicate or case-colliding destination path '{dest}' (collides with '{orig_dest}' for '{orig_src}')")
        dest_seen[dest_low] = (dest, src)

        if has_sync_meta and prev_files and dest not in prev_files and src not in custom_maps:
            drifted.append(f"  {target_label}/{SYNC_META_NAME}: untracked destination '{dest}' (<- {src})")

        if not dest_path.exists():
            drifted.append(f"  {target_label}/{dest} (<- {src}): missing file")
            continue
        if not dest_path.is_file():
            drifted.append(f"  {target_label}/{dest} (<- {src}): expected regular file")
            continue

        actual_bytes = read_bytes_nofollow(dest_path)
        expected_bytes = canonical_bytes[src]
        if actual_bytes != expected_bytes:
            if len(actual_bytes) != len(expected_bytes):
                drifted.append(
                    f"  {target_label}/{dest} (<- {src}): byte drift ({len(actual_bytes)} B != expected {len(expected_bytes)} B)"
                )
            else:
                drifted.append(f"  {target_label}/{dest} (<- {src}): byte drift ({len(actual_bytes)} B)")

    if drifted:
        sys.stderr.write(f"sync-kit: drift detected in {target_label}:\n" + "\n".join(drifted) + "\n")
        return False

    print(f"sync-kit: verified {len(selected)} file(s) in {target_label} (kitVersion {kit_version})")
    return True

def sync_target(target_raw: str) -> None:
    target_raw_path = Path(target_raw)
    if target_raw_path.is_symlink():
        fail(f"refusing symlinked target directory: {target_raw}")
    target_dir = target_raw_path.resolve()
    if not target_dir.is_dir():
        fail(f"target directory does not exist: {target_dir}")

    sync_file = target_dir / SYNC_META_NAME
    validate_sync_file(sync_file)
    custom_maps = parse_custom_maps(target_dir)

    prev_files: dict[str, dict[str, str]] = {}
    if sync_file.exists():
        prev = load_json_nofollow(sync_file)
        raw_prev = prev.get("files", {})
        if not isinstance(raw_prev, dict):
            fail(f"malformed files map in {sync_file}")
        for dest, info in raw_prev.items():
            validate_dest_rel(target_dir, dest)
            if not isinstance(info, dict) or not isinstance(info.get("source"), str):
                fail(f"malformed entry for '{dest}' in {sync_file}")
            prev_files[dest] = {"source": info["source"]}

    selected = select_files(prev_files, custom_maps)

    selected_srcs = {src for src, _ in selected}
    dest_seen: dict[str, tuple[str, str]] = {}
    for old_dest, old_info in prev_files.items():
        old_src = old_info["source"]
        if old_src not in selected_srcs:
            old_low = old_dest.lower()
            if old_low in dest_seen:
                orig_dest, orig_src = dest_seen[old_low]
                fail(f"case-colliding tracked destination '{old_dest}' (collides with '{orig_dest}' for '{orig_src}')")
            dest_seen[old_low] = (old_dest, old_src)

    validated_plan: list[tuple[str, str, Path, Path]] = []
    for src, dest in selected:
        dest_path = validate_dest_rel(target_dir, dest)
        dest_low = dest.lower()
        if dest_low in dest_seen:
            orig_dest, orig_src = dest_seen[dest_low]
            fail(f"duplicate or case-colliding destination path '{dest}' (collides with '{orig_dest}' for '{orig_src}')")
        dest_seen[dest_low] = (dest, src)
        validated_plan.append((src, dest, kit_root / src, dest_path))

    synced_record: dict[str, dict[str, str]] = dict(prev_files)
    for src, dest, src_path, dest_path in validated_plan:
        validate_dest_rel(target_dir, dest)
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        validate_dest_rel(target_dir, dest)
        raw_bytes = canonical_bytes[src]
        src_mode = src_path.stat().st_mode
        atomic_write_bytes(dest_path, raw_bytes, file_mode=src_mode)
        for old_dest, old_info in list(synced_record.items()):
            if old_dest != dest and old_info.get("source") == src:
                del synced_record[old_dest]
        synced_record[dest] = {"source": src}

    sync_payload = {
        "schemaVersion": 1,
        "kit": "agy-mcp-kit",
        "kitVersion": kit_version,
        "kitCommit": kit_commit,
        "files": dict(sorted(synced_record.items())),
    }
    validate_sync_file(sync_file)
    atomic_write_bytes(sync_file, (json.dumps(sync_payload, indent=2) + "\n").encode("utf-8"))
    print(f"sync-kit: synced {len(validated_plan)} file(s) into {target_dir} ({len(synced_record)} tracked in {SYNC_META_NAME})")

if mode == "check":
    all_ok = True
    for target_item in target_list:
        if not check_target(target_item):
            all_ok = False
    if not all_ok:
        sys.exit(1)
else:
    for target_item in target_list:
        sync_target(target_item)
PY
