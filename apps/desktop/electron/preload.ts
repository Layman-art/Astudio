import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("astudioDesktop", {
  selectFolder: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke("astudio:select-folder", defaultPath),
  selectFiles: (defaultPath?: string): Promise<string[]> =>
    ipcRenderer.invoke("astudio:select-files", defaultPath),
  openPath: (targetPath: string): Promise<boolean> =>
    ipcRenderer.invoke("astudio:open-path", targetPath),
  getEnv: (): Promise<{ backendUrl: string; apiToken: string; platform: string }> =>
    ipcRenderer.invoke("astudio:get-env"),
});
