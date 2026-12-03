"""Cross-platform system hardware monitor with single-writer cached snapshots."""

from __future__ import annotations

import os
import platform
import shutil
import subprocess
import time
from datetime import datetime, timezone

import psutil

from ..models import HardwareSnapshot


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

    def _probe_nvidia_gpu(self) -> tuple[float | None, float | None]:
        nvidia_smi = shutil.which("nvidia-smi")
        if not nvidia_smi:
            return (None, None)
        try:
            out = subprocess.check_output(
                [nvidia_smi, "--query-gpu=utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
                timeout=1.5,
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
            if out:
                parts = [p.strip() for p in out.splitlines()[0].split(",")]
                util = float(parts[0]) if len(parts) > 0 and parts[0] else None
                temp = float(parts[1]) if len(parts) > 1 and parts[1] else None
                return (util, temp)
        except Exception:
            pass
        return (None, None)

    def _probe_cpu_temp(self) -> float | None:
        try:
            temps = psutil.sensors_temperatures()  # type: ignore[attr-defined]
            if temps:
                # Prefer CPU-labeled sensors over arbitrary battery/NVMe sensors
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

        gpu_pct, gpu_temp = self._probe_nvidia_gpu()
        cpu_temp = self._probe_cpu_temp()

        snap = HardwareSnapshot(
            cpu_percent=cpu_pct,
            cpu_temp_c=cpu_temp,
            gpu_percent=gpu_pct,
            gpu_temp_c=gpu_temp,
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
