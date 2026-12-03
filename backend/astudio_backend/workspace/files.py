"""Shared library (SeaDrive) and local workspace file browsing & safety utilities.

Security properties:
- Case-insensitive & symlink-aware containment checks (handles macOS APFS & Windows NTFS).
- Bounded streaming reads (never loads full giant files into memory).
- Strictly separates safe raster/SVG preview types from active HTML/executable files.
"""

from __future__ import annotations

import os
import platform
import shutil
from datetime import datetime, timezone
from pathlib import Path

from ..models import FileEntry

TEXT_PREVIEW_EXTS = {
    ".md", ".txt", ".tex", ".bib", ".py", ".m", ".json", ".yaml", ".yml",
    ".toml", ".csv", ".ts", ".tsx", ".js", ".c", ".cpp", ".h", ".sh", ".ps1",
}
SAFE_RASTER_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
IMAGE_EXTS = SAFE_RASTER_IMAGE_EXTS | {".svg"}


def resolve_path_with_cwd(raw_path: str, base_cwd: str | Path | None = None) -> Path:
    """Resolve a path relative to `base_cwd` (not the backend server's process cwd)."""
    p = Path(raw_path).expanduser()
    if not p.is_absolute() and base_cwd is not None:
        p = Path(base_cwd).expanduser() / p
    return p.resolve(strict=False)


def _paths_equal_platform(a: Path, b: Path) -> bool:
    try:
        if a.exists() and b.exists():
            return os.path.samefile(a, b)
    except OSError:
        pass
    if platform.system() in ("Darwin", "Windows"):
        return os.path.normcase(str(a)).lower() == os.path.normcase(str(b)).lower()
    return str(a) == str(b)


def is_within_root(target: Path, root: Path, base_cwd: str | Path | None = None) -> bool:
    """Case-insensitive & symlink-aware path containment check."""
    try:
        resolved_root = root.expanduser().resolve(strict=False)
        if not target.is_absolute() and base_cwd is not None:
            resolved_target = (Path(base_cwd).expanduser() / target).resolve(strict=False)
        else:
            resolved_target = target.expanduser().resolve(strict=False)

        # Walk up target ancestors checking real filesystem identity (handles macOS/Win case!)
        cur = resolved_target
        while True:
            if _paths_equal_platform(cur, resolved_root):
                return True
            parent = cur.parent
            if parent == cur:
                break
            cur = parent

        # Pure lexical fallback for non-existent nested paths
        if platform.system() in ("Darwin", "Windows"):
            t_norm = os.path.normcase(str(resolved_target)).lower()
            r_norm = os.path.normcase(str(resolved_root)).lower().rstrip(os.sep)
            return t_norm == r_norm or t_norm.startswith(r_norm + os.sep)
        resolved_target.relative_to(resolved_root)
        return True
    except Exception:
        return False


def authorize_path(file_path: str, allowed_roots: list[str], *, must_exist: bool = True, must_be_file: bool = True) -> Path:
    """Resolve and validate that `file_path` resides within one of `allowed_roots`."""
    target = Path(file_path).expanduser().resolve(strict=False)
    valid_roots = [Path(r) for r in allowed_roots if r]
    if not any(is_within_root(target, root) for root in valid_roots):
        raise PermissionError("Path is outside authorized workspace and shared library roots")
    if must_exist and not target.exists():
        raise FileNotFoundError(f"Path not found: {file_path}")
    if must_be_file and target.exists() and not target.is_file():
        raise IsADirectoryError(f"Expected regular file: {file_path}")
    return target


def list_directory(root_dir: str, relative_subpath: str = "") -> list[FileEntry]:
    """List files inside a workspace/SeaDrive directory safely without escaping root.

    Raises PermissionError when the OS refuses the listing (e.g. macOS has not granted
    access to a cloud-storage provider). Callers must report that rather than show an
    empty folder, which would look identical to a library with nothing in it.
    """
    root = Path(root_dir).expanduser().resolve()
    if not root.exists():
        return []
    target = (root / relative_subpath).resolve() if relative_subpath else root
    if not is_within_root(target, root) or not target.exists() or not target.is_dir():
        return []

    entries: list[FileEntry] = []
    items = sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))

    for item in items:
        if item.name.startswith(".") or item.name in ("__pycache__", "node_modules", ".git"):
            continue
        try:
            st = item.stat()
            size = st.st_size if not item.is_dir() else 0
            mtime = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat().replace("+00:00", "Z")
            blocks = getattr(st, "st_blocks", None)
            is_placeholder = bool(not item.is_dir() and size > 0 and blocks == 0)
        except OSError:
            size = 0
            mtime = ""
            is_placeholder = True

        rel = str(item.relative_to(root)).replace("\\", "/")
        entries.append(
            FileEntry(
                name=item.name,
                path=str(item),
                relative_path=rel,
                is_dir=item.is_dir(),
                size=size,
                modified_at=mtime,
                extension=item.suffix.lower() if not item.is_dir() else "",
                is_cloud_placeholder=is_placeholder,
            )
        )
    return entries


def read_text_preview(file_path: str, allowed_roots: list[str], max_bytes: int = 128_000) -> dict[str, object]:
    """Safely read up to `max_bytes` from a file without loading large files into memory."""
    target = authorize_path(file_path, allowed_roots, must_exist=True, must_be_file=True)
    ext = target.suffix.lower()
    size = target.stat().st_size

    if ext in IMAGE_EXTS:
        return {"kind": "image", "path": str(target), "extension": ext, "size": size}
    if ext == ".pdf":
        with target.open("rb") as f:
            _ = f.read(4096)
        return {"kind": "pdf", "path": str(target), "extension": ext, "size": size}
    if ext in TEXT_PREVIEW_EXTS or size < 64_000:
        with target.open("rb") as f:
            chunk = f.read(max_bytes + 1)
        truncated = len(chunk) > max_bytes
        text = chunk[:max_bytes].decode("utf-8", errors="replace")
        return {
            "kind": "text",
            "path": str(target),
            "extension": ext,
            "content": text,
            "truncated": truncated,
        }
    return {"kind": "binary", "path": str(target), "extension": ext, "size": size}


def hydrate_pinned_files(paths: list[str], allowed_roots: list[str]) -> list[str]:
    """Validate pinned paths against allowed roots and lightly hydrate cloud placeholders."""
    hydrated: list[str] = []
    valid_roots = [Path(r) for r in allowed_roots if r]
    for raw_path in paths:
        p = Path(raw_path).expanduser().resolve(strict=False)
        if not any(is_within_root(p, r) for r in valid_roots):
            continue
        if p.exists() and p.is_file():
            try:
                with p.open("rb") as f:
                    f.read(4096)
                hydrated.append(str(p))
            except OSError:
                continue
        elif p.exists() and p.is_dir():
            hydrated.append(str(p))
    return hydrated


def init_recommended_library_folders(shared_root: str) -> list[str]:
    """Optionally scaffold clean research folders inside AI资料共享库 on user request."""
    root = Path(shared_root).expanduser().resolve()
    if not root.exists():
        raise FileNotFoundError("Shared library root does not exist")
    folders = [
        "01_papers",
        "02_datasets",
        "03_notes_and_drafts",
        "04_agent_outputs",
    ]
    created: list[str] = []
    for name in folders:
        target = root / name
        if not target.exists():
            target.mkdir(parents=True, exist_ok=True)
            created.append(name)
    return created


def _sanitize_entry_name(name: str) -> str:
    cleaned = name.strip().replace("/", "_").replace("\\", "_")
    if not cleaned or cleaned in (".", "..") or "\x00" in cleaned:
        raise ValueError("Invalid file or folder name")
    return cleaned


def _resolve_shared_subdir(shared_root: str, subpath: str = "") -> Path:
    root = Path(shared_root).expanduser().resolve()
    if not root.exists() or not root.is_dir():
        raise FileNotFoundError("Shared library root does not exist")
    target = (root / subpath).resolve(strict=False) if subpath.strip() else root
    if not is_within_root(target, root):
        raise PermissionError("Subpath escapes shared library root")
    target.mkdir(parents=True, exist_ok=True)
    return target


def create_shared_folder(shared_root: str, subpath: str, folder_name: str) -> FileEntry:
    """Create a subfolder inside the user's SeaDrive shared library."""
    root = Path(shared_root).expanduser().resolve()
    parent = _resolve_shared_subdir(shared_root, subpath)
    safe_name = _sanitize_entry_name(folder_name)
    new_dir = (parent / safe_name).resolve(strict=False)
    if not is_within_root(new_dir, root):
        raise PermissionError("Folder escapes shared library root")
    new_dir.mkdir(parents=True, exist_ok=True)
    rel = str(new_dir.relative_to(root)).replace("\\", "/")
    return FileEntry(
        name=new_dir.name,
        path=str(new_dir),
        relative_path=rel,
        is_dir=True,
        size=0,
        modified_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    )


def save_shared_file_bytes(shared_root: str, subpath: str, filename: str, data: bytes) -> FileEntry:
    """Write uploaded bytes into SeaDrive shared library safely (auto-deduplicating collisions)."""
    root = Path(shared_root).expanduser().resolve()
    parent = _resolve_shared_subdir(shared_root, subpath)
    safe_name = _sanitize_entry_name(filename)
    dest = (parent / safe_name).resolve(strict=False)
    if not is_within_root(dest, root):
        raise PermissionError("Destination escapes shared library root")
    if dest.exists():
        stem, suffix = dest.stem, dest.suffix
        idx = 1
        while (parent / f"{stem}_{idx}{suffix}").exists():
            idx += 1
        dest = (parent / f"{stem}_{idx}{suffix}").resolve(strict=False)
    dest.write_bytes(data)
    st = dest.stat()
    rel = str(dest.relative_to(root)).replace("\\", "/")
    return FileEntry(
        name=dest.name,
        path=str(dest),
        relative_path=rel,
        is_dir=False,
        size=st.st_size,
        modified_at=datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat().replace("+00:00", "Z"),
        extension=dest.suffix.lower(),
    )


def import_local_files_to_shared(shared_root: str, subpath: str, source_paths: list[str]) -> list[FileEntry]:
    """Copy local files selected via native OS dialog into SeaDrive shared library."""
    root = Path(shared_root).expanduser().resolve()
    parent = _resolve_shared_subdir(shared_root, subpath)
    imported: list[FileEntry] = []
    for raw in source_paths:
        src = Path(raw).expanduser().resolve()
        if not src.exists() or not src.is_file():
            continue
        safe_name = _sanitize_entry_name(src.name)
        dest = (parent / safe_name).resolve(strict=False)
        if not is_within_root(dest, root):
            continue
        if dest == src:
            continue
        if dest.exists():
            stem, suffix = dest.stem, dest.suffix
            idx = 1
            while (parent / f"{stem}_{idx}{suffix}").exists():
                idx += 1
            dest = (parent / f"{stem}_{idx}{suffix}").resolve(strict=False)
        shutil.copy2(src, dest)
        st = dest.stat()
        rel = str(dest.relative_to(root)).replace("\\", "/")
        imported.append(
            FileEntry(
                name=dest.name,
                path=str(dest),
                relative_path=rel,
                is_dir=False,
                size=st.st_size,
                modified_at=datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat().replace("+00:00", "Z"),
                extension=dest.suffix.lower(),
            )
        )
    return imported


def delete_shared_entry(shared_root: str, target_path: str) -> str:
    """Delete a user-selected file or folder strictly INSIDE shared_root (never root itself)."""
    root = Path(shared_root).expanduser().resolve()
    target = Path(target_path).expanduser().resolve(strict=False)
    if not is_within_root(target, root) or _paths_equal_platform(target, root):
        raise PermissionError("Cannot delete outside shared library or delete root itself")
    if not target.exists():
        raise FileNotFoundError(f"Not found: {target_path}")
    if target.is_dir():
        shutil.rmtree(target)
    else:
        target.unlink()
    return str(target)


def discover_recent_images(search_dirs: list[str], since_ts: float) -> list[str]:
    """Find newly generated plots/diagrams (PNG/SVG) inside an agent's isolated output dir."""
    found: list[str] = []
    for root_str in search_dirs:
        root = Path(root_str)
        if not root.exists():
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules", ".venv", "__pycache__")]
            for fname in filenames:
                ext = Path(fname).suffix.lower()
                if ext in IMAGE_EXTS:
                    full = Path(dirpath) / fname
                    try:
                        if full.stat().st_mtime >= since_ts:
                            found.append(str(full))
                    except OSError:
                        continue
    return sorted(set(found))[:12]
