import {
  app,
  BrowserWindow,
  Menu,
  type MenuItemConstructorOptions,
  ipcMain,
  shell,
} from "electron";
import { hostname } from "node:os";
import { join } from "node:path";
import * as files from "./files";
import {
  killTmuxSession,
  renameTmuxSession,
  listTmuxSessions,
  killAllPtys,
  killPty,
  detachPty,
  resizePty,
  selectTmuxWindow,
  spawnPty,
  tmuxSessionStarted,
  tmuxPanePath,
  writePty,
} from "./pty";
import { listSshHosts } from "./sshConfig";
import { closeAllForwards, closeForward, openForward } from "./forward";
import { detectLocal, localMode } from "./local";

/** Vite dev server, when running `npm run dev`. */
const devUrl = process.env.VITE_DEV_SERVER_URL;

// A dev run has no bundle to read the name from, so the menu bar would say
// "Electron". Set it before anything builds a menu.
app.setName("OmniAgent");

/**
 * The renderer owns the font list and the active choice (they live in its
 * localStorage); the native menu is only a projection. This mirror is kept so
 * the menu can be built at startup — before the renderer has connected — and
 * rebuilt in place whenever the renderer pushes a change through
 * `set_font_menu`. The two built-ins match `fontOptions()` in src/settings.ts.
 */
interface FontMenuState {
  options: { key: string; label: string }[];
  selected: string;
}
let fontState: FontMenuState = {
  options: [
    { key: "default", label: "Default · Inter / JetBrains Mono" },
    { key: "d2coding", label: "D2Coding" },
  ],
  selected: "default",
};

/**
 * Mirror of the renderer's `activePodBorder` setting, kept here for the same
 * reason as `fontState`: the menu is built before the renderer connects.
 * Matches the DEFAULTS in src/settings.ts.
 */
let podBorder = true;

/** Send to the window the menu belongs to (there is only ever the one). */
function sendToWindow(channel: string, ...args: unknown[]) {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  win?.webContents.send(channel, ...args);
}

/** View → Font, rebuilt from `fontState` each time the menu is (re)built. */
function fontSubmenu(): MenuItemConstructorOptions {
  const items: MenuItemConstructorOptions[] = fontState.options.map((o) => ({
    id: `font:${o.key}`,
    label: o.label,
    type: "radio",
    checked: o.key === fontState.selected,
    click: () => sendToWindow("menu-set-font", o.key),
  }));
  items.push(
    { type: "separator" },
    {
      id: "font:add",
      label: "Add Local Font…",
      click: () => sendToWindow("menu-add-font"),
    },
  );
  return { label: "Font", submenu: items };
}

/**
 * View → Active Pod Border. Electron flips `checked` itself before the click
 * handler runs, so the item's own state is the new value to hand the renderer.
 */
function podBorderItem(): MenuItemConstructorOptions {
  return {
    id: "pods:border",
    label: "Active Pod Border",
    type: "checkbox",
    checked: podBorder,
    click: (item) => sendToWindow("menu-set-pod-border", item.checked),
  };
}

/**
 * The macOS application menu. Without one, Electron installs a default menu
 * titled after the executable — and the standard editing shortcuts the editor
 * and terminal rely on (⌘C/⌘V/⌘A) come from these roles.
 */
function buildMenu() {
  app.setAboutPanelOptions({
    applicationName: "OmniAgent",
    applicationVersion: app.getVersion(),
    // Which runtime this build rides on, since that is the whole reason the
    // app moved off WKWebView.
    version: `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
    copyright: "MIT · github.com/sbyoun/OmniAgent",
  });

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "OmniAgent",
        submenu: [
          { role: "about", label: "About OmniAgent" },
          { type: "separator" },
          { role: "hide", label: "Hide OmniAgent" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit", label: "Quit OmniAgent" },
        ],
      },
      {
        label: "Edit",
        // On macOS these roles are what make ⌘C/⌘V/⌘A work at all, and ⌘ never
        // collides with the shell. On Windows and Linux the same roles would
        // register Ctrl+C, Ctrl+V, Ctrl+A and Ctrl+Z with the system — and a
        // registered accelerator fires before the renderer sees the key, so
        // Ctrl+C could no longer interrupt a process and Ctrl+A no longer
        // reached the shell. Chromium already handles those keys natively in
        // the editor and every input, so there the items stay in the menu but
        // register nothing; the terminal's own bindings live in TerminalPod.
        submenu: (
          [
            { role: "undo" },
            { role: "redo" },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "selectAll" },
          ] as MenuItemConstructorOptions[]
        ).map((item) =>
          process.platform === "darwin" || item.type === "separator"
            ? item
            : { ...item, registerAccelerator: false },
        ),
      },
      {
        label: "View",
        submenu: [
          { role: "reload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          fontSubmenu(),
          podBorderItem(),
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }] },
      {
        label: "Help",
        submenu: [
          {
            label: "Project on GitHub",
            click: () => shell.openExternal("https://github.com/sbyoun/OmniAgent"),
          },
        ],
      },
    ]),
  );
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#0e0e0e",
    // The app draws its own header; keep the traffic lights where the Tauri
    // build had them so the layout is unchanged.
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 12 },
    title: "OmniAgent — Control Tower",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // Chromium's PDF viewer ships as a plugin, and Electron leaves plugins
      // off — without this a PDF renders as a blank frame.
      plugins: true,
    },
  });

  // Nothing may replace the app in this window. The preload is attached to
  // the window, not to a page, so a remote site loaded here would be handed
  // `window.omni` — pty, ssh and the filesystem. Links go to the browser.
  const external = (url: string) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
  };
  win.webContents.on("will-navigate", (e, url) => {
    const here = devUrl ?? "file://";
    if (url.startsWith(here)) return;
    e.preventDefault();
    external(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    external(url);
    return { action: "deny" };
  });

  if (devUrl) win.loadURL(devUrl);
  else win.loadFile(join(__dirname, "../dist/index.html"));
}

app.whenReady().then(async () => {
  // Settle where "local" is before anything can ask — the first pod, the host
  // list and the sessions panel all branch on it. On Windows this is one
  // `wsl.exe -l -q`; elsewhere it resolves at once.
  await detectLocal();
  buildMenu();
  registerHandlers();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// Leave the tmux sessions running — they are what the next launch restores —
// but never leave stray ssh/shell clients behind.
app.on("before-quit", () => {
  killAllPtys();
  closeAllForwards();
});

function registerHandlers() {
  ipcMain.handle("list_ssh_hosts", () => listSshHosts());
  // Raw; the renderer turns it into the session-name tag (src/clientTag.ts).
  ipcMain.handle("client_name", () => hostname());
  // "posix" | "wsl" | "native" — so the UI can say when a local pod will not
  // restore its content (native: no tmux behind it).
  ipcMain.handle("local_mode", () => localMode());

  ipcMain.on(
    "pty_spawn",
    (
      e,
      id: string,
      host: string | null,
      session: string | null,
      rows: number,
      cols: number,
      ownsSession: boolean,
    ) => spawnPty(e.sender, id, host, session, rows, cols, ownsSession),
  );
  ipcMain.on("pty_write", (_e, id: string, data: string) => writePty(id, data));
  ipcMain.on("pty_resize", (_e, id: string, rows: number, cols: number) =>
    resizePty(id, rows, cols),
  );
  ipcMain.on("pty_kill", (_e, id: string) => killPty(id));
  ipcMain.on("pty_detach", (_e, id: string) => detachPty(id));
  ipcMain.handle("tmux_session_started", (_e, host: string | null, session: string) =>
    tmuxSessionStarted(host, session),
  );
  ipcMain.handle("tmux_pane_path", (_e, host: string | null, session: string) =>
    tmuxPanePath(host, session),
  );

  ipcMain.handle("fs_list_dir", (_e, host: string | null, path: string) =>
    files.listDir(host, path),
  );
  ipcMain.handle("fs_read_file", (_e, host: string | null, path: string) =>
    files.readFile(host, path),
  );
  ipcMain.handle(
    "fs_write_file",
    (_e, host: string | null, path: string, content: string) =>
      files.writeFile(host, path, content),
  );
  ipcMain.handle("fs_delete", (_e, host: string | null, path: string) =>
    files.remove(host, path),
  );
  ipcMain.handle("fs_mkdir", (_e, host: string | null, path: string) =>
    files.mkdir(host, path),
  );
  ipcMain.handle("fs_create_file", (_e, host: string | null, path: string) =>
    files.createFile(host, path),
  );
  ipcMain.handle(
    "fs_upload",
    (_e, host: string | null, path: string, data: Uint8Array) =>
      files.upload(host, path, data),
  );
  ipcMain.handle("fs_download", (_e, host: string | null, path: string) =>
    files.download(host, path),
  );
  ipcMain.handle("fs_read_base64", (_e, host: string | null, path: string) =>
    files.readBase64(host, path),
  );
  ipcMain.handle("fs_stat", (_e, host: string | null, path: string) =>
    files.stat(host, path),
  );
  ipcMain.handle("fs_find_below", (_e, host: string | null, dir: string, rel: string) =>
    files.findBelow(host, dir, rel),
  );
  ipcMain.handle("fs_home_dir", (_e, host: string | null) => files.homeDir(host));
  ipcMain.handle("host_stats", (_e, host: string | null) => files.hostStats(host));

  ipcMain.handle("tmux_sessions", (_e, host: string | null) => listTmuxSessions(host));
  ipcMain.handle("tmux_kill_session", (_e, host: string | null, name: string) =>
    killTmuxSession(host, name),
  );
  ipcMain.handle(
    "tmux_rename_session",
    (_e, host: string | null, from: string, to: string) =>
      renameTmuxSession(host, from, to),
  );
  ipcMain.handle(
    "tmux_select_window",
    (_e, host: string | null, session: string, index: number) =>
      selectTmuxWindow(host, session, index),
  );
  ipcMain.handle(
    "port_forward_open",
    (_e, host: string, remote: number, target?: string) =>
      openForward(host, remote, target || "localhost"),
  );
  ipcMain.handle(
    "port_forward_close",
    (_e, host: string, remote: number, target?: string) =>
      closeForward(host, remote, target || "localhost"),
  );
  ipcMain.handle("open_external", (_e, url: string) =>
    /^https?:/i.test(url) ? shell.openExternal(url) : undefined,
  );
  ipcMain.handle("layout_read", () => files.readLayout());
  ipcMain.handle("layout_write", (_e, content: string) => files.writeLayout(content));

  // The renderer pushes its font list + selection; rebuild the menu so View →
  // Font reflects the custom families it has and marks the active one.
  ipcMain.handle(
    "set_font_menu",
    (_e, options: FontMenuState["options"], selected: string) => {
      fontState = { options, selected };
      buildMenu();
    },
  );

  // Same projection for the pod-border toggle: the renderer persists it, the
  // menu only shows it — including the startup push, which corrects the mirror
  // above for anyone who turned it off in an earlier run.
  ipcMain.handle("set_pod_border_menu", (_e, enabled: boolean) => {
    if (podBorder === enabled) return;
    podBorder = enabled;
    buildMenu();
  });
}
