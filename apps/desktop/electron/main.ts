import { app, BrowserWindow, dialog, ipcMain, IpcMainInvokeEvent, shell } from "electron";
import { ChildProcess, execFileSync, spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";

const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || "http://127.0.0.1:5173";
const PREFERRED_PORT = Number(process.env.ASTUDIO_PORT || "18765");

// C1: Per-launch cryptographically random API token shared ONLY with our own Python sidecar & verified renderer
const API_TOKEN = process.env.ASTUDIO_API_TOKEN || crypto.randomBytes(24).toString("hex");

let backendPort = PREFERRED_PORT;
let backendUrl = `http://127.0.0.1:${backendPort}`;
let mainWindow: BrowserWindow | null = null;
let backendProc: ChildProcess | null = null;
let backendSpawnError: string | null = null;

function resolveBackendDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "backend");
  }
  return path.resolve(__dirname, "..", "..", "..", "backend");
}

function findAvailablePort(preferred: number): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on("error", () => {
      // Preferred port is busy -> bind ephemeral port 0
      const fallback = net.createServer();
      fallback.unref();
      fallback.listen(0, "127.0.0.1", () => {
        const addr = fallback.address();
        const port = typeof addr === "object" && addr ? addr.port : 18766;
        fallback.close(() => resolve(port));
      });
    });
    server.listen(preferred, "127.0.0.1", () => {
      server.close(() => resolve(preferred));
    });
  });
}

function resolveExecutable(candidates: string[], whichName: string): string | null {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  try {
    const lookupCmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(lookupCmd, [whichName], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {
    // not found on PATH
  }
  return null;
}

function findUvBinary(): string | null {
  const isWin = process.platform === "win32";
  const home = os.homedir();
  const candidates = isWin
    ? [
        path.join(home, ".local", "bin", "uv.exe"),
        path.join(process.env.LOCALAPPDATA || "", "uv", "uv.exe"),
      ]
    : [
        path.join(home, ".local", "bin", "uv"),
        "/opt/homebrew/bin/uv",
        "/usr/local/bin/uv",
      ];
  return resolveExecutable(candidates, isWin ? "uv.exe" : "uv");
}

function computeBackendStamp(backendDir: string): string {
  const hash = crypto.createHash("sha256");
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === "__pycache__" || entry.name === ".venv") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".py") || entry.name === "pyproject.toml" || entry.name === "uv.lock") {
        const st = fs.statSync(full);
        hash.update(`${path.relative(backendDir, full)}:${st.size}:${Math.trunc(st.mtimeMs)}\n`);
      }
    }
  };
  walk(backendDir);
  return hash.digest("hex");
}

function findVenvPython(backendDir: string): string | null {
  const isWin = process.platform === "win32";
  const rel = isWin ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
  const devVenv = path.join(backendDir, rel);
  if (!app.isPackaged && fs.existsSync(devVenv)) {
    return devVenv;
  }
  const userVenvDir = path.join(app.getPath("userData"), "py-venv");
  const userPy = path.join(userVenvDir, isWin ? "Scripts\\python.exe" : "bin/python");
  const stampFile = path.join(userVenvDir, ".astudio-stamp");
  if (fs.existsSync(userPy) && fs.existsSync(stampFile)) {
    try {
      if (fs.readFileSync(stampFile, "utf-8").trim() === computeBackendStamp(backendDir)) {
        return userPy;
      }
    } catch {
      // fall through to uv sync refresh
    }
  }
  return null;
}

function startPythonBackend(): void {
  const backendDir = resolveBackendDir();
  const venvPy = findVenvPython(backendDir);
  const uvBin = findUvBinary();
  const isWin = process.platform === "win32";

  const extraPath = isWin
    ? `${path.join(os.homedir(), ".local", "bin")};${process.env.PATH || ""}`
    : `${path.join(os.homedir(), ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`;

  // H9: Keep uv's virtual environment in writable userData when running packaged app
  const uvProjectEnv = app.isPackaged ? path.join(app.getPath("userData"), "py-venv") : undefined;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: extraPath,
    PYTHONUTF8: "1",
    ASTUDIO_PORT: String(backendPort),
    ASTUDIO_API_TOKEN: API_TOKEN,
    ...(uvProjectEnv ? { UV_PROJECT_ENVIRONMENT: uvProjectEnv } : {}),
  };

  let cmd: string;
  let args: string[];
  if (venvPy) {
    cmd = venvPy;
    args = ["-m", "astudio_backend.main"];
  } else if (uvBin) {
    cmd = uvBin;
    // --no-editable avoids writing .egg-info into read-only .app/Contents/Resources/backend;
    // --reinstall-package ensures upgraded app bundles always refresh astudio-backend in py-venv.
    args = [
      "run",
      "--frozen",
      "--no-dev",
      "--no-editable",
      "--reinstall-package",
      "astudio-backend",
      "python",
      "-m",
      "astudio_backend.main",
    ];
  } else {
    cmd = isWin ? "python" : "python3";
    args = ["-m", "astudio_backend.main"];
  }

  backendSpawnError = null;
  backendProc = spawn(cmd, args, {
    cwd: backendDir,
    env,
    detached: !isWin,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  backendProc.on("error", (err) => {
    backendSpawnError = `Failed to launch backend (${cmd}): ${err.message}`;
    console.error(`[backend] ${backendSpawnError}`);
  });

  backendProc.stdout?.on("data", (d) => process.stdout.write(`[backend] ${d}`));
  backendProc.stderr?.on("data", (d) => process.stderr.write(`[backend] ${d}`));
  backendProc.on("exit", (code) => {
    console.log(`[backend] exited with code ${code}`);
    backendProc = null;
  });
}

function killBackendTree(): void {
  if (!backendProc || backendProc.killed || !backendProc.pid) return;
  const pid = backendProc.pid;
  try {
    if (process.platform === "win32") {
      // H10: Terminate entire Windows process tree (including uv / CLI grandchildren)
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      // H10: Kill POSIX process group created via detached: true
      process.kill(-pid, "SIGTERM");
    }
  } catch {
    try {
      backendProc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
  backendProc = null;
}

function waitForAuthenticatedBackend(timeoutMs = 25000): Promise<boolean> {
  const start = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      if (backendSpawnError) {
        resolve(false);
        return;
      }
      const req = http.get(
        `${backendUrl}/api/auth/verify`,
        { headers: { Authorization: `Bearer ${API_TOKEN}` } },
        (res) => {
          res.resume();
          if (res.statusCode === 200) {
            resolve(true);
          } else if (Date.now() - start < timeoutMs) {
            setTimeout(attempt, 350);
          } else {
            resolve(false);
          }
        }
      );
      req.on("error", () => {
        if (Date.now() - start < timeoutMs) {
          setTimeout(attempt, 350);
        } else {
          resolve(false);
        }
      });
      req.setTimeout(1500, () => req.destroy());
    };
    attempt();
  });
}

function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url || "";
  if (!mainWindow || event.sender.id !== mainWindow.webContents.id) {
    return false;
  }
  if (url.startsWith("http://127.0.0.1:5173") || url.startsWith("http://localhost:5173")) {
    return !app.isPackaged;
  }
  return url.startsWith("file://");
}

function isAuthorizedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1080,
    minHeight: 700,
    title: "Astudio",
    backgroundColor: "#faf9f5",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    // Pin the traffic lights so they share the sidebar's 20px inset and sit on the centre
    // line of the 48px header row, instead of wherever the OS default happens to put them.
    ...(process.platform === "darwin" ? { trafficLightPosition: { x: 20, y: 17 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const rendererIndex = app.isPackaged
    ? path.join(__dirname, "..", "renderer", "index.html")
    : path.resolve(__dirname, "..", "..", "web", "dist", "index.html");

  if (!app.isPackaged && process.env.NODE_ENV !== "production" && fs.existsSync(path.resolve(__dirname, "..", "..", "web", "vite.config.ts"))) {
    mainWindow.loadURL(DEV_SERVER_URL).catch(() => {
      mainWindow?.loadFile(rendererIndex);
    });
  } else {
    mainWindow.loadFile(rendererIndex);
  }

  // H13: Prevent main frame from navigating to untrusted external URLs
  mainWindow.webContents.on("will-navigate", (event, navUrl) => {
    const allowedDev = !app.isPackaged && navUrl.startsWith(DEV_SERVER_URL);
    const allowedLocal = navUrl.startsWith("file://");
    if (!allowedDev && !allowedLocal) {
      event.preventDefault();
      if (isAuthorizedExternalUrl(navUrl)) {
        shell.openExternal(navUrl);
      }
    }
  });

  // H13: Only allow safe https/http external links in new windows
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAuthorizedExternalUrl(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

ipcMain.handle("astudio:select-folder", async (event, defaultPath?: string) => {
  if (!isTrustedSender(event)) return null;
  const res = await dialog.showOpenDialog({
    defaultPath: defaultPath || undefined,
    properties: ["openDirectory", "createDirectory"],
  });
  if (res.canceled || res.filePaths.length === 0) {
    return null;
  }
  return res.filePaths[0];
});

ipcMain.handle("astudio:select-files", async (event, defaultPath?: string) => {
  if (!isTrustedSender(event)) return [];
  const res = await dialog.showOpenDialog({
    defaultPath: defaultPath || undefined,
    properties: ["openFile", "multiSelections"],
  });
  if (res.canceled || res.filePaths.length === 0) {
    return [];
  }
  return res.filePaths;
});

ipcMain.handle("astudio:open-path", async (event, targetPath: string) => {
  if (!isTrustedSender(event) || !targetPath) return false;
  // H13: Allow opening existing directories (e.g. SeaDrive folder in Finder/Explorer)
  // or safe non-executable research documents (PDF, images, tex, md, csv).
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    return false;
  }
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    const err = await shell.openPath(resolved);
    return err === "";
  }
  const ext = path.extname(resolved).toLowerCase();
  const safeOpenExts = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp", ".md", ".txt", ".tex", ".bib", ".csv"]);
  if (!safeOpenExts.has(ext)) {
    return false;
  }
  const err = await shell.openPath(resolved);
  return err === "";
});

ipcMain.handle("astudio:get-env", (event) => {
  if (!isTrustedSender(event)) {
    throw new Error("Untrusted IPC sender");
  }
  return {
    backendUrl,
    apiToken: API_TOKEN,
    platform: process.platform,
  };
});

app.whenReady().then(async () => {
  backendPort = await findAvailablePort(PREFERRED_PORT);
  backendUrl = `http://127.0.0.1:${backendPort}`;
  startPythonBackend();

  // Allow extra time on very first packaged launch if uv needs to provision userData/py-venv
  const ok = await waitForAuthenticatedBackend(60000);
  if (!ok) {
    dialog.showErrorBox(
      "Astudio 后端启动失败",
      backendSpawnError ||
        "未能启动或验证本地 Python 后端服务。请确认本机已安装 Python 3.12+ 或 uv 后重试。"
    );
    killBackendTree();
    app.quit();
    return;
  }

  // Persist backend stamp once verified so subsequent launches skip uv and start in <0.5s
  if (app.isPackaged) {
    try {
      const userVenvDir = path.join(app.getPath("userData"), "py-venv");
      if (fs.existsSync(userVenvDir)) {
        fs.writeFileSync(path.join(userVenvDir, ".astudio-stamp"), computeBackendStamp(resolveBackendDir()), "utf-8");
      }
    } catch {
      // non-fatal
    }
  }

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  killBackendTree();
});
