"""Cross-platform system hardware monitor with single-writer cached snapshots.

GPU utilization support (all unprivileged, zero sudo):
- macOS Apple Silicon / Metal: `ioreg -r -d 1 -w 0 -c IOAccelerator`
  (extracts `Device Utilization %` and `In use system memory`).
- Windows / Linux NVIDIA GPUs: `nvidia-smi`.
- Windows non-NVIDIA fallback: PowerShell GPU Engine performance counter.
"""

from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
import time
from datetime import datetime, timezone

import psutil

from ..models import HardwareSnapshot

_RE_DEVICE_UTIL = re.compile(r'"Device Utilization %"\s*=\s*(\d+(?:\.\d+)?)')
_RE_RENDERER_UTIL = re.compile(r'"Renderer Utilization %"\s*=\s*(\d+(?:\.\d+)?)')
_RE_GPU_MEM_IN_USE = re.compile(r'"In use system memory"\s*=\s*(\d+)')


class HardwareMonitor:
    """Samples local system telemetry in a worker thread without blocking the event loop."""

    def __init__(self, disk_mount: str | None = None) -> None:
        self._last_net = psutil.net_io_counters()
        self._last_ts = time.monotonic()
        self._disk_mount = disk_mount or (
            os.environ.get("SystemDrive", "C:") + "\\" if platform.system() == "Windows" else "/"
        )
        self._latest: HardwareSnapshot | None = None
        psutil.cpu_percent(interval=None)

    @property
    def latest(self) -> HardwareSnapshot | None:
        return self._latest

    def _probe_macos_gpu(self) -> tuple[float | None, float | None, float | None]:
        """Unprivileged macOS Apple Silicon / Metal GPU utilization + memory via ioreg."""
        try:
            out = subprocess.check_output(
                ["ioreg", "-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"],
                timeout=1.5,
                text=True,
                stderr=subprocess.DEVNULL,
            )
            util: float | None = None
            mem_gb: float | None = None
            m_dev = _RE_DEVICE_UTIL.search(out)
            if m_dev:
                util = round(float(m_dev.group(1)), 1)
            else:
                m_ren = _RE_RENDERER_UTIL.search(out)
                if m_ren:
                    util = round(float(m_ren.group(1)), 1)
            m_mem = _RE_GPU_MEM_IN_USE.search(out)
            if m_mem:
                mem_gb = round(int(m_mem.group(1)) / (1024**3), 2)
            return (util, None, mem_gb)
        except Exception:
            return (None, None, None)

    def _probe_nvidia_gpu(self) -> tuple[float | None, float | None, float | None]:
        nvidia_smi = shutil.which("nvidia-smi")
        if not nvidia_smi:
            return (None, None, None)
        try:
            out = subprocess.check_output(
                [
                    nvidia_smi,
                    "--query-gpu=utilization.gpu,temperature.gpu,memory.used",
                    "--format=csv,noheader,nounits",
                ],
                timeout=1.5,
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if out:
                parts = [p.strip() for p in out.splitlines()[0].split(",")]
                util = float(parts[0]) if len(parts) > 0 and parts[0] else None
                temp = float(parts[1]) if len(parts) > 1 and parts[1] else None
                mem_gb = round(float(parts[2]) / 1024.0, 2) if len(parts) > 2 and parts[2] else None
                return (util, temp, mem_gb)
        except Exception:
            pass
        return (None, None, None)

    def _probe_windows_gpu_fallback(self) -> tuple[float | None, float | None, float | None]:
        try:
            out = subprocess.check_output(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "(Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage' -ErrorAction SilentlyContinue).CounterSamples | Measure-Object -Property CookedValue -Sum | Select-Object -ExpandProperty Sum",
                ],
                timeout=2.0,
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if out:
                val = max(0.0, min(100.0, round(float(out), 1)))
                return (val, None, None)
        except Exception:
            pass
        return (None, None, None)

    def _probe_gpu(self) -> tuple[float | None, float | None, float | None]:
        sys_name = platform.system()
        if sys_name == "Darwin":
            return self._probe_macos_gpu()
        util, temp, mem = self._probe_nvidia_gpu()
        if util is not None:
            return (util, temp, mem)
        if sys_name == "Windows":
            return self._probe_windows_gpu_fallback()
        return (None, None, None)

    def _probe_cpu_temp(self) -> float | None:
        try:
            temps = psutil.sensors_temperatures()  # type: ignore[attr-defined]
            if temps:
                for key, entries in temps.items():
                    if any(k in key.lower() for k in ("cpu", "coretemp", "k10temp", "package")) and entries:
                        if entries[0].current is not None:
                            return round(float(entries[0].current), 1)
                for entries in temps.values():
                    if entries and entries[0].current is not None:
                        return round(float(entries[0].current), 1)
        except Exception:
            pass
        return None

    def sample(self) -> HardwareSnapshot:
        """Called ONLY by the single background telemetry loop (via asyncio.to_thread)."""
        now = time.monotonic()
        elapsed = max(0.2, now - self._last_ts)
        net = psutil.net_io_counters()
        down_kbps = max(0.0, (net.bytes_recv - self._last_net.bytes_recv) / elapsed / 1024.0)
        up_kbps = max(0.0, (net.bytes_sent - self._last_net.bytes_sent) / elapsed / 1024.0)
        self._last_net = net
        self._last_ts = now

        cpu_pct = round(psutil.cpu_percent(interval=None), 1)
        vm = psutil.virtual_memory()
        disk = psutil.disk_usage(self._disk_mount)

        gpu_pct, gpu_temp, gpu_mem_gb = self._probe_gpu()
        cpu_temp = self._probe_cpu_temp()

        snap = HardwareSnapshot(
            cpu_percent=cpu_pct,
            cpu_temp_c=cpu_temp,
            gpu_percent=gpu_pct,
            gpu_temp_c=gpu_temp,
            gpu_mem_used_gb=gpu_mem_gb,
            memory_percent=round(vm.percent, 1),
            memory_used_gb=round(vm.used / (1024**3), 2),
            memory_total_gb=round(vm.total / (1024**3), 2),
            disk_free_gb=round(disk.free / (1024**3), 2),
            disk_used_percent=round(disk.percent, 1),
            disk_mount=self._disk_mount,
            net_down_kbps=round(down_kbps, 1),
            net_up_kbps=round(up_kbps, 1),
            sampled_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        )
        self._latest = snap
        return snap
