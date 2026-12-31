import {
  IDockviewPanelHeaderProps,
  IDockviewPanelProps,
} from "dockview-react";
import { useEffect, useRef, useState } from "react";
import { ILink, Terminal } from "@xterm/xterm";
import { candidates, cleanPath, findLinks, Link, parseServerUrl, pathGuesses, SERVER_URL_RE } from "../links";
import { FitAddon } from "@xterm/addon-fit";
import {
  BrowserClipboardProvider,
  ClipboardAddon,
} from "@xterm/addon-clipboard";
import {
  fsHomeDir,
  fsMkdir,
  fsFindBelow,
  fsStat,
  fsUpload,
  openExternal,
  tmuxRenameSession,
  tmuxSelectWindow,
  tmuxSessions,
  tmuxSessionStarted,
  tmuxPanePath,
  onPtyExit,
  onPtyOutput,
  ptyKill,
  ptyResize,
  ptySpawn,
  ptyWrite,
} from "../ipc";
import { HostStats, subscribeHostStats } from "../hostStats";
import { activeFont, primaryFamily, useSettings } from "../settings";
import { setupImeInput } from "../ime";
import {
  closeForward,
  farEnd,
  localUrl,
  openForward,
  releaseForwards,
  useForwards,
} from "../forwards";
import { minimizePod } from "../minimize";
import { Explorer } from "./Explorer";
import { EditorPanel } from "./EditorPanel";

/**
 * tmux emits its copies as `OSC 52 ; ; <base64>` — an EMPTY selection field —
 * which the default provider silently ignores (it only honors "c"). Treat
 * empty as the system clipboard.
 */
class TmuxFriendlyClipboardProvider extends BrowserClipboardProvider {
  public override writeText(selection: never, text: string): Promise<void> {
    const sel = ((selection as string) === "" ? "c" : selection) as never;
    return super.writeText(sel, text);
  }
  public override readText(selection: never): Promise<string> {
    const sel = ((selection as string) === "" ? "c" : selection) as never;
    return super.readText(sel);
  }
}

const IS_MAC = navigator.platform.toUpperCase().includes("MAC");

/** The pod-close shortcut, spelled for whichever platform this build runs on. */
const CLOSE_SHORTCUT = IS_MAC ? "⌘W" : "Ctrl+W";

export type PodStatus = "connecting" | "running" | "exited";
export type PodActivity = "working" | "idle" | "attention";

/** One tmux window behind the pod, as the header lists it. */
export interface PodWindow {
  index: number;
  name: string;
  active: boolean;
}

/**
 * The window list tmux publishes as the terminal title — `oa:0:zsh|1*:vim|`,
 * built by TITLE_FORMAT in the pty backends. Returns null for every other
 * title: a pod running without tmux still gets titles from the shell and from
 * full-screen apps, and those are not windows.
 */
export function parseWindowTitle(title: string): PodWindow[] | null {
  if (!title.startsWith("oa:")) return null;
  const windows: PodWindow[] = [];
  for (const record of title.slice(3).split("|")) {
    // Name last and unanchored: tmux already stripped `|` from it, but it may
    // well contain the `:` that separates it from the index.
    const m = /^(\d+)(\*?):(.*)$/.exec(record);
    if (m) windows.push({ index: +m[1], name: m[3], active: m[2] === "*" });
  }
  return windows;
}

/** How long output must stay quiet before a working pod counts as idle. */
const IDLE_AFTER_MS = 4000;

/** Prompts that mean the agent is waiting on the human. */
const ATTENTION_RE =
  /(\[y\/n\]|\(y\/n\)|\[y\/N\]|do you want|proceed\?|continue\?|are you sure|press enter|password:|passphrase|permission|허용|계속할까요|진행할까요|1\. yes)/i;

/** Strip OSC/CSI/charset escape sequences so patterns match visible text. */
function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b[()][0-9A-Za-z]/g, "");
}

/**
 * Pod state shared between the panel (terminal body) and its tab (header).
 * Lives in dockview params so both sides see updates and it serializes with
 * the layout.
 */
export interface PodParams {
  host: string | null; // null = local shell
  label: string;
  status?: PodStatus;
  activity?: PodActivity;
  startedAt?: number;
  explorerOpen?: boolean;
  editorOpen?: boolean;
  /** Directory the explorer is browsing — restored with the layout. */
  explorerPath?: string;
  /** File open in the editor — restored with the layout. */
  editorPath?: string;
  /**
   * The tmux session behind this pod. Absent until something names it —
   * `omniagent-<pod id>` is the default.
   */
  session?: string;
  /**
   * True for a pod opened onto a session that was already running. A guest
   * leaves the session alone when it closes, and never renames it.
   */
  guest?: boolean;
  /**
   * The pod lost its connection while the session kept running. Distinct from
   * a session that ended: the work is still there, and the pod can go back to
   * it. Shown on the tab so a small pod still says so.
   */
  dropped?: boolean;
  /** Out of the grid and in the strip at the bottom (src/minimize.ts). */
  minimized?: boolean;
  /** What the user called this pod, if anything. */
  name?: string;
  /**
   * The tmux windows in the pod's session, newest state tmux pushed. Only
   * meaningful while connected — the pod clears it on every (re)connect so a
   * restored layout never shows a list that predates the current session.
   */
  windows?: PodWindow[];
  /** Pane sizes, dragged by the splitters. */
  explorerWidth?: number;
  editorHeight?: number;
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * The bar between two panes. Dragging it resizes the one before it; the
 * terminal refits on its own, since it is watching its container.
 */
function Splitter({
  axis,
  onDrag,
  onDone,
}: {
  axis: "x" | "y";
  onDrag: (delta: number) => void;
  onDone: () => void;
}) {
  const last = useRef(0);
  return (
    <div
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        last.current = axis === "x" ? e.clientX : e.clientY;
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const now = axis === "x" ? e.clientX : e.clientY;
        onDrag(now - last.current);
        last.current = now;
      }}
      onPointerUp={(e) => {
        e.currentTarget.releasePointerCapture(e.pointerId);
        onDone();
      }}
      className={`shrink-0 bg-surface-container-highest hover:bg-primary/50 transition-colors ${
        axis === "x" ? "w-px hover:w-1 cursor-col-resize" : "h-px hover:h-1 cursor-row-resize"
      }`}
    />
  );
}


/** The bits of xterm's internals the pod reaches into. */
interface PodCore {
  _selectionService?: { shouldForceSelection: (e: MouseEvent) => boolean };
}

const TERM_THEME = {
  background: "#0e0e0e",
  foreground: "#e5e2e1",
  cursor: "#e5e2e1",
  selectionBackground: "#569cd640",
  black: "#131313",
  brightBlack: "#8a919a",
  blue: "#569cd6",
  brightBlue: "#95ccff",
  green: "#61dac1",
  brightGreen: "#80f7dc",
  yellow: "#c9c999",
  brightYellow: "#e6e5b3",
  red: "#ffb4ab",
  brightRed: "#ffdad6",
};

/**
 * The pod header, rendered as the dockview TAB — so grabbing anywhere on the
 * header drags the pod, with dockview's translucent drop preview showing
 * where it will land (top/bottom/left/right split or stack).
 */
/** Thin CPU/RAM bars for the pod's machine. */
function Meters({ stats }: { stats: HostStats | null }) {
  if (!stats || !stats.mem_total_mb) return null;
  const memPct = (stats.mem_used_mb / stats.mem_total_mb) * 100;
  const bar = (pct: number, tone: string) => (
    <span className="w-6 h-1 rounded-full bg-surface-container-highest overflow-hidden">
      <span
        className={`block h-full ${tone}`}
        style={{ width: `${Math.min(100, Math.max(2, pct))}%` }}
      />
    </span>
  );
  const gb = (mb: number) => (mb / 1024).toFixed(1);
  return (
    <span
      className="hidden sm:flex items-center gap-1.5 text-[10px] text-outline"
      title={`CPU ${stats.cpu.toFixed(0)}% · RAM ${gb(stats.mem_used_mb)}/${gb(
        stats.mem_total_mb,
      )} GB`}
    >
      {bar(stats.cpu, stats.cpu > 85 ? "bg-error" : "bg-secondary")}
      {bar(memPct, memPct > 90 ? "bg-error" : "bg-primary-container")}
    </span>
  );
}

export function PodTab(props: IDockviewPanelHeaderProps<PodParams>) {
  const {
    label,
    name,
    status = "connecting",
    activity = "idle",
    startedAt,
    dropped,
    explorerOpen,
    editorOpen,
    windows = [],
  } = props.params;
  // The tunnels this pod asked for, from the shared registry (src/forwards.ts).
  const forwards = useForwards().filter((f) => f.pods.includes(props.api.id));
  const [renaming, setRenaming] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [stats, setStats] = useState<HostStats | null>(null);
  const [, tick] = useState(0);

  const settings = useSettings();
  useEffect(() => {
    if (!settings.meters) {
      setStats(null);
      return;
    }
    return subscribeHostStats(props.params.host, setStats);
  }, [props.params.host, settings.meters]);

  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const sub = props.containerApi.onDidMaximizedGroupChange(() =>
      setMaximized(props.api.isMaximized()),
    );
    return () => sub.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dotClass =
    status === "exited"
      ? // A lost connection is recoverable and an ended session is not, so
        // they do not get to look the same.
        dropped
        ? "bg-[#ffb960]"
        : "bg-error"
      : status === "connecting"
        ? "bg-tertiary animate-pulse"
        : activity === "attention"
          ? "bg-[#ffb960] shadow-[0_0_10px_rgba(255,185,96,0.7)] animate-pulse"
          : activity === "working"
            ? "bg-secondary shadow-[0_0_8px_rgba(97,218,193,0.4)]"
            : "bg-outline";

  // Keep button clicks from starting a tab drag.
  const guard = (e: React.MouseEvent) => e.stopPropagation();

  /**
   * Naming a pod names its tmux session too, so the name shows up in the
   * sessions panel and in a plain `tmux ls` — the pod is a view onto the
   * session, and `pod-4` says nothing about what is running in it. Sessions
   * the pod is only visiting keep their own name.
   */
  const rename = async (value: string) => {
    setRenaming(false);
    const label = value.trim();
    if (label === (name ?? "")) return;
    props.api.updateParameters({ name: label || undefined });

    const { host, session, guest } = props.params;
    if (guest) return;
    const slug = label.toLowerCase().replace(/\s+/g, "-").replace(/[^\w.-]/g, "");
    const from = session ?? `omniagent-${props.api.id}`;
    const to = slug ? `omniagent-${slug}` : `omniagent-${props.api.id}`;
    if (to === from) return;
    if (await tmuxRenameSession(host, from, to).catch(() => false)) {
      props.api.updateParameters({ session: to });
    }
  };

  /**
   * Jump to a window. The server is asked directly rather than the keystroke
   * being typed into the pty — see `selectTmuxWindow` for why that route does
   * not survive double-digit indices. tmux pushes the new title straight after,
   * so the strip re-marks itself with no extra round trip.
   */
  const selectWindow = (index: number) => {
    // Same default the pod body attaches with: `session` is only stored once
    // something renames it, so most pods carry the id-derived name instead.
    const session = props.params.session ?? `omniagent-${props.api.id}`;
    tmuxSelectWindow(props.params.host, session, index).catch(() => {});
  };

  const iconClass = (active: boolean | undefined) =>
    `material-symbols-outlined text-[16px] cursor-pointer ${
      active ? "text-primary" : "text-on-surface-variant hover:text-on-surface"
    }`;

  return (
    <div className="flex items-center justify-between gap-4 h-full w-full px-3 cursor-grab active:cursor-grabbing select-none">
      <div className="flex items-center gap-2 min-w-0">
        <div className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} />
        {renaming ? (
          <input
            autoFocus
            defaultValue={name ?? ""}
            placeholder={label}
            onMouseDown={(e) => e.stopPropagation()}
            onBlur={(e) => rename(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") rename(e.currentTarget.value);
              if (e.key === "Escape") setRenaming(false);
            }}
            className="text-[11px] font-medium bg-surface-container-high text-on-surface rounded px-1 py-0.5 w-32 outline-none border border-primary"
          />
        ) : (
          <span
            className="text-[11px] font-medium text-on-surface uppercase tracking-wider truncate"
            title="Double-click to name this pod"
            onDoubleClick={(e) => {
              e.stopPropagation();
              setRenaming(true);
            }}
          >
            {name || label}
          </span>
        )}
        {/*
          One window is just "the shell" — nothing to switch between — so the
          strip only earns its space once the session has more. Gated on
          `running` because a dropped client's last list is stale and its
          clicks would go nowhere.
        */}
        {/* Tunnels this pod opened: click to open the browser on it, × to close it. */}
        {status === "running" && forwards.length > 0 && (
          <div className="flex items-center gap-1 shrink-0">
            {forwards.map((f) => (
              <span
                key={`${f.target}:${f.remote}`}
                title={`${f.target}:${f.remote} from ${f.host} → localhost:${f.local} here`}
                onMouseDown={guard}
                className="flex items-center gap-0.5 font-mono text-[10px] leading-none pl-1.5 pr-1 py-1 rounded bg-secondary/15 text-secondary"
              >
                <span
                  className="cursor-pointer hover:underline"
                  onClick={() => void openExternal(localUrl(f))}
                >
                  ⇄ {farEnd(f)}
                </span>
                <span
                  className="material-symbols-outlined text-[12px] cursor-pointer opacity-60 hover:opacity-100"
                  title="Close the tunnel"
                  onClick={() => void closeForward(f.host, f.remote, f.target)}
                >
                  close
                </span>
              </span>
            ))}
          </div>
        )}
        {status === "running" && windows.length > 1 && (
          <div className="flex items-center gap-1 min-w-0 overflow-hidden">
            {windows.map((w) => (
              <span
                key={w.index}
                // tmux binds the digit keys only, so past the tenth window
                // there is no shortcut to advertise — just the click.
                title={
                  w.index < 10
                    ? `${w.name} — Ctrl+B ${w.index}`
                    : `${w.name} — click to switch`
                }
                onMouseDown={guard}
                onClick={() => selectWindow(w.index)}
                className={`font-mono text-[10px] leading-none px-1.5 py-1 rounded cursor-pointer shrink-0 max-w-28 truncate ${
                  w.active
                    ? "bg-primary/15 text-primary"
                    : "text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high"
                }`}
              >
                {w.index} {w.name}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="flex items-center gap-3 shrink-0">
        {status === "running" && activity === "attention" && (
          <span className="text-[10px] font-semibold tracking-wider text-[#ffb960] bg-[#ffb960]/15 px-1.5 py-0.5 rounded animate-pulse">
            NEEDS INPUT
          </span>
        )}
        {status === "running" && <Meters stats={stats} />}
        <span
          className={`font-mono text-[11px] ${
            dropped ? "text-[#ffb960]" : "text-on-surface-variant"
          }`}
        >
          {status === "exited"
            ? dropped
              ? "LOST"
              : "ENDED"
            : startedAt
              ? `UP ${formatUptime(Date.now() - startedAt)}`
              : "…"}
        </span>
        <span
          className={iconClass(explorerOpen)}
          title="Toggle explorer"
          onMouseDown={guard}
          onClick={() =>
            props.api.updateParameters({ explorerOpen: !explorerOpen })
          }
        >
          folder_open
        </span>
        <span
          className={iconClass(editorOpen)}
          title="Toggle editor"
          onMouseDown={guard}
          onClick={() =>
            props.api.updateParameters({ editorOpen: !editorOpen })
          }
        >
          description
        </span>
        <span
          className={iconClass(false)}
          title="Minimize pod (keeps running; click it in the bottom strip to bring it back)"
          onMouseDown={guard}
          onClick={() => minimizePod(props.containerApi, props.api.id)}
        >
          minimize
        </span>
        <span
          className={iconClass(maximized)}
          title={maximized ? "Restore pod" : "Maximize pod"}
          onMouseDown={guard}
          onClick={() => {
            if (props.api.isMaximized()) {
              props.api.exitMaximized();
              setMaximized(false);
            } else {
              props.api.maximize();
              setMaximized(true);
            }
          }}
        >
          {maximized ? "fullscreen_exit" : "fullscreen"}
        </span>
        <span
          className="material-symbols-outlined text-[16px] cursor-pointer text-on-surface-variant hover:text-error"
          title={
            dropped
              ? "Close pod (the session keeps running on the server)"
              : `Close pod (kills its session) — ${CLOSE_SHORTCUT} closes it but keeps the session running`
          }
          onMouseDown={guard}
          onClick={() => props.api.close()}
        >
          close
        </span>
      </div>
    </div>
  );
}

export function TerminalPod(props: IDockviewPanelProps<PodParams>) {
  const { host, explorerOpen, editorOpen } = props.params;
  const podId = props.api.id;
  const settings = useSettings();
  const containerRef = useRef<HTMLDivElement>(null);
  // Held so the font-change effect below can re-drive a live terminal without
  // tearing it down — the creation effect must not depend on the font.
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const editorPath = props.params.editorPath ?? null;
  const setEditorPath = (path: string | null) =>
    props.api.updateParameters({ editorPath: path ?? undefined });
  const [explorerWidth, setExplorerWidth] = useState(
    props.params.explorerWidth ?? 200,
  );
  const [editorHeight, setEditorHeight] = useState(
    props.params.editorHeight ?? 320,
  );
  const [explorerGoto, setExplorerGoto] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  // Reopening the explorer by hand returns to its folder, not the last click's.
  useEffect(() => {
    if (!explorerOpen) setExplorerGoto(null);
  }, [explorerOpen]);
  const explorerCwdRef = useRef<string | null>(null);
  const homeRef = useRef<string | null>(null);
  /**
   * Set when the client died with its session still running — `alive` when the
   * server said so, `unreachable` when nothing answered. Null while connected.
   */
  const [dropped, setDropped] = useState<"alive" | "unreachable" | null>(null);
  /** A server the pod just announced, awaiting the user's yes or no. */
  const [portPrompt, setPortPrompt] = useState<{
    /** `localhost`, or the address the program printed. */
    target: string;
    port: number;
    path: string;
    busy?: boolean;
    error?: string;
  } | null>(null);
  /** What to say about the last clicked path; clears itself. */
  const [linkNote, setLinkNote] = useState<string | null>(null);
  useEffect(() => {
    if (!linkNote) return;
    const t = setTimeout(() => setLinkNote(null), 3000);
    return () => clearTimeout(t);
  }, [linkNote]);
  /** `target:port` already offered this connection — once each, not on every reprint. */
  const offeredPortsRef = useRef<Set<string>>(new Set());

  /**
   * Open the browser on a port the pod's server is listening on. Remote pods
   * get an ssh tunnel first (reused when one is up); a local pod's localhost
   * is already this machine's. The tunnel is recorded on the pod so the header
   * shows it and the pod can close it later.
   */
  const openPort = async (target: string, port: number, path = "/", scheme = "http") => {
    if (!host) {
      // A local pod printed it, so this machine can reach it as printed.
      await openExternal(`${scheme}://${target}:${port}${path || "/"}`);
      return;
    }
    // Through the server: to its own loopback, or on to the address it
    // printed — its public IP, a box on its LAN — which the tunnel reaches
    // from the server's side whether or not this machine could directly.
    const local = await openForward(host, port, props.api.id, target);
    await openExternal(`${scheme}://localhost:${local}${path || "/"}`);
  };
  /** Re-attaches this pod. Owned by the terminal effect, called by the banner. */
  const reconnectRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    // Open with whatever font is active right now — a pod created while
    // D2Coding (or a custom family) is selected must start correct, not flip
    // to it a frame later. Live changes are handled by a separate effect.
    const initialMono = activeFont().mono;
    const term = new Terminal({
      fontFamily: initialMono,
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: true,
      theme: TERM_THEME,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    termRef.current = term;
    fitRef.current = fit;
    // OSC 52 → system clipboard, so tmux copy-mode / mouse-drag copies
    // (set-clipboard on) actually land in the macOS clipboard (#13).
    term.loadAddon(
      new ClipboardAddon(undefined, new TmuxFriendlyClipboardProvider()),
    );

    // The app owns a few modifier combos (handled in App.tsx): mod+W closes the
    // pod, mod+Shift+[ ] switches pods. Return false for exactly those so xterm
    // hands the keydown back to the DOM — where the window listener runs them —
    // instead of forwarding bytes to the shell. Only the platform's real
    // modifier is reserved, so Ctrl+W on macOS still reaches the shell as its
    // own delete-word.
    //
    // Copy and paste are the other thing handled here, and only off macOS.
    // There ⌘C/⌘V come through the Edit menu, whose roles copy the native
    // selection and paste into xterm's textarea, and ⌘ never collides with
    // the shell. Windows and Linux have no such luxury: Ctrl+C is the
    // interrupt and Ctrl+V a byte of its own, so the menu does not register
    // them (see main.ts) and the terminal follows Windows Terminal instead —
    // Ctrl+Shift+C copies, Ctrl+Shift+V / Shift+Insert / Ctrl+V paste, and
    // Ctrl+C copies when something is selected and interrupts when not.
    // `term.paste` honours bracketed-paste mode, so a multi-line paste into a
    // shell or editor that asks for it arrives as one paste, not as keystrokes.
    const copySelection = (): boolean => {
      const text = term.getSelection();
      if (!text) return false;
      void navigator.clipboard.writeText(text).catch(() => {});
      term.clearSelection();
      return true;
    };
    /**
     * An image pasted into a REMOTE pod. A terminal carries keystrokes, not
     * clipboard bytes, so a program on the server — Claude Code, say — that
     * reads "the clipboard" reads the server's and finds nothing; locally the
     * same program reads this machine's clipboard itself and needs no help.
     * So for a remote pod the image is uploaded to the server and its path is
     * typed into the pod, which is the form the program accepts anyway.
     * Resolves false when this was not a pod the bridge applies to.
     */
    const pasteImage = async (blob: Blob): Promise<boolean> => {
      if (!host) return false;
      const ext = blob.type.replace(/^image\//, "").replace(/[^a-z0-9]/gi, "") || "png";
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
      try {
        if (!homeRef.current) homeRef.current = await fsHomeDir(host);
        const dir = `${homeRef.current.replace(/\/$/, "")}/.omniagent/paste`;
        // `mkdir` without -p, one level at a time; "exists" is the usual answer.
        await fsMkdir(host, `${homeRef.current}/.omniagent`).catch(() => {});
        await fsMkdir(host, dir).catch(() => {});
        const path = `${dir}/paste-${stamp}.${ext}`;
        await fsUpload(host, path, await blob.arrayBuffer());
        // A trailing space so the path is a finished word, like a file dropped
        // onto a terminal.
        typeIntoPod(`${path} `);
      } catch (e) {
        term.writeln(
          `\r\n\x1b[31m[OmniAgent] image paste failed: ${e instanceof Error ? e.message : String(e)}\x1b[0m`,
        );
      }
      return true;
    };
    // Set once the pty write chain exists below; a paste cannot arrive before.
    let typeIntoPod: (data: string) => void = () => {};

    const pasteClipboard = () => {
      void (async () => {
        if (host) {
          // An image on the clipboard outranks any text beside it (a copied
          // screenshot carries no text; a copied web image carries its URL).
          try {
            for (const item of await navigator.clipboard.read()) {
              const type = item.types.find((t) => t.startsWith("image/"));
              if (type && (await pasteImage(await item.getType(type)))) return;
            }
          } catch {
            // No read permission, or nothing readable — fall through to text.
          }
        }
        const text = await navigator.clipboard.readText().catch(() => "");
        if (text) term.paste(text);
      })();
    };
    //
    // xterm keeps a single custom key handler, so the IME bridge's verdict is
    // folded in here rather than attached on its own (which would replace this
    // one). It is wired up once the bridge exists, further down.
    let imeHandleKey: (e: KeyboardEvent) => boolean = () => true;
    term.attachCustomKeyEventHandler((e) => {
      if (!imeHandleKey(e)) return false;
      if (e.type !== "keydown") return true;
      if (!IS_MAC && !e.altKey && !e.metaKey) {
        // Returning false only keeps xterm off the key; the browser's own
        // default still runs, and Chromium's defaults for these very keys are
        // copy and paste (Ctrl+Insert, Shift+Insert, Ctrl+V, Ctrl+Shift+V) —
        // which xterm then handles too, through its copy/paste DOM listeners.
        // Without preventDefault every paste landed twice.
        const claim = (action: () => unknown): false => {
          e.preventDefault();
          action();
          return false;
        };
        if (e.shiftKey && e.code === "Insert") return claim(pasteClipboard);
        if (e.ctrlKey && !e.shiftKey && e.code === "Insert") return claim(copySelection);
        if (e.ctrlKey && e.shiftKey && e.code === "KeyC") return claim(copySelection);
        if (e.ctrlKey && e.shiftKey && e.code === "KeyV") return claim(pasteClipboard);
        if (e.ctrlKey && !e.shiftKey && e.code === "KeyC" && term.hasSelection())
          return claim(copySelection);
        if (e.ctrlKey && !e.shiftKey && e.code === "KeyV") return claim(pasteClipboard);
      }
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      if (!mod || e.altKey) return true;
      if (!e.shiftKey && e.code === "KeyW") return false;
      if (e.shiftKey && (e.code === "BracketLeft" || e.code === "BracketRight"))
        return false;
      return true;
    });
    // xterm measures the cell grid the moment it opens, and the terminal
    // font is fetched over the network (or, for D2Coding, lazily from the
    // bundle) — so a pod that opens first is sized against the fallback font
    // and never re-measured, leaving the rendered text and the mouse-to-cell
    // mapping on slightly different grids.
    const initialPrimary = primaryFamily(initialMono);
    const fontLoaded = document.fonts.check(`13px ${initialPrimary}`);
    term.open(el);

    // tmux has to own the mouse for the wheel to scroll its scrollback, but
    // that also hands it drag-selection — and tmux copies and clears the
    // highlight the instant the drag ends, so a selection can never be looked
    // at, adjusted, or extended. Take left-button drags back for the browser:
    // xterm skips reporting them and selects natively instead (the selection
    // stays until you click away, ⌘C copies it), while the wheel and every
    // other button still report to tmux.
    const selection = (term as unknown as { _core?: PodCore })._core
      ?._selectionService;
    if (selection) selection.shouldForceSelection = (e) => e.button === 0;

    let disposed = false;
    if (!fontLoaded) {
      document.fonts.load(`13px ${initialPrimary}`).catch(() => {}).then(() => {
        if (disposed) return;
        // Round-trip the family so xterm re-measures with the real font.
        term.options.fontFamily = "monospace";
        term.options.fontFamily = initialMono;
        fit.fit();
      });
    }
    const unlisteners: Array<() => void> = [];

    // The drag above survives its own mouseup, but not the first mouse
    // movement after it. A program in the pod can ask for any-motion mouse
    // reporting (mode 1003 — an agent TUI does), whereupon xterm reports every
    // hover to it, and xterm treats each report it sends as user input, on
    // which it clears the selection. So a selection lived exactly until the
    // hand came off the mouse and moved: too short to copy from. Hover is the
    // one report nothing inside a pod depends on, so while a selection stands
    // it stops here, before xterm's listener sees it. Drags (a button held),
    // clicks and the wheel still reach the program; the next click clears the
    // selection and hover reporting resumes.
    const keepSelectionOnHover = (e: MouseEvent) => {
      if (e.buttons === 0 && term.hasSelection()) e.stopPropagation();
    };
    el.addEventListener("mousemove", keepSelectionOnHover, true);
    unlisteners.push(() => el.removeEventListener("mousemove", keepSelectionOnHover, true));

    // ⌘V on macOS arrives as a DOM paste event (Edit → Paste), not through the
    // key handler above; an image in it goes the same way, before xterm's own
    // paste listener turns it into an empty text paste.
    const onPaste = (e: ClipboardEvent) => {
      const image = Array.from(e.clipboardData?.files ?? []).find((f) =>
        f.type.startsWith("image/"),
      );
      if (!image || !host) return;
      e.preventDefault();
      e.stopPropagation();
      void pasteImage(image);
    };
    el.addEventListener("paste", onPaste, true);
    unlisteners.push(() => el.removeEventListener("paste", onPaste, true));

    // Reset on every connect, so the "died instantly" rule below judges the
    // latest attempt rather than the pod's whole life.
    let spawnedAt = Date.now();

    // tmux publishes the session's window list as the terminal title and
    // rewrites it on every change, so the header follows `Ctrl+B c` and
    // `Ctrl+B <n>` without anyone polling — see TITLE_FORMAT in the backends.
    // tmux repeats the title on attach and on redraws, so compare before
    // pushing: updateParameters re-renders the tab.
    let lastTitle = "";
    const titleSub = term.onTitleChange((title) => {
      if (disposed || title === lastTitle) return;
      const windows = parseWindowTitle(title);
      if (!windows) return;
      lastTitle = title;
      props.api.updateParameters({ windows });
    });

    // ---- Agent activity detection (#2): working / idle / needs-input ----
    let activity: PodActivity = "idle";
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let plainTail = "";
    const setActivity = (a: PodActivity) => {
      if (a !== activity && !disposed) {
        activity = a;
        props.api.updateParameters({ activity: a });
      }
    };
    const trackActivity = (data: string) => {
      const plain = stripAnsi(data);
      const rangBell = plain.includes("\x07");
      plainTail = (plainTail + plain.replace(/\x07/g, "")).slice(-600);
      const visibleTail = plainTail.replace(/\s+/g, " ").trim().slice(-300);
      clearTimeout(idleTimer);
      if (rangBell || ATTENTION_RE.test(visibleTail)) {
        setActivity("attention");
      } else {
        setActivity("working");
        idleTimer = setTimeout(() => {
          if (activity === "working") setActivity("idle");
        }, IDLE_AFTER_MS);
      }
    };
    // The human responding releases the attention state (and clears the
    // tail so the old prompt text can't re-trigger it).
    const onUserInput = () => {
      if (activity === "attention") {
        plainTail = "";
        setActivity("working");
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (activity === "working") setActivity("idle");
        }, IDLE_AFTER_MS);
      }
    };

    // Every pod runs inside its OWN named tmux session (stable per pod id),
    // local or remote — so opening the same server twice gives two independent
    // sessions, and each pod restores its own content when the app is
    // reopened. The name is stable for the pod's whole life, which is what
    // lets a reconnect land back on the same work.
    const session = props.params.session ?? `omniagent-${podId}`;
    const ownsSession = !props.params.guest;

    /**
     * Attach a client to `session` — the first connection and every reconnect
     * after it. The pod id does not change, so the backend supersedes the dead
     * client and the listeners below keep feeding this same terminal.
     */
    /**
     * Notice a server announcing itself in the output and offer to open it.
     * Chunks split anywhere, so a short tail of the previous one is kept in
     * front. The first moments after a connect are skipped on purpose: tmux
     * replays the screen then, and a URL printed an hour ago is not news.
     */
    let outputTail = "";
    const watchForServers = (data: string) => {
      if (Date.now() - spawnedAt < 2500) return;
      const text = (outputTail + data).replace(ANSI_RE, "");
      outputTail = text.slice(-120);
      for (const m of text.matchAll(SERVER_URL_RE)) {
        const parsed = parseServerUrl(m);
        if (!parsed) continue;
        const { target, port, path } = parsed;
        const id = `${target}:${port}`;
        if (port < 1 || port > 65535 || offeredPortsRef.current.has(id)) continue;
        offeredPortsRef.current.add(id);
        setPortPrompt({ target, port, path });
        break;
      }
    };

    const connect = async () => {
      setDropped(null);
      // Offers belong to a connection: every port deserves one fresh offer
      // per attach.
      offeredPortsRef.current = new Set();
      setPortPrompt(null);
      outputTail = "";
      // Drop the window list with the old client: a layout restored from disk
      // carries the last session's windows, and they must not be shown as this
      // one's. tmux pushes the real list the moment the client attaches.
      lastTitle = "";
      props.api.updateParameters({
        status: "connecting",
        dropped: false,
        windows: [],
      });
      spawnedAt = Date.now();
      try {
        await ptySpawn(podId, host, session, term.rows, term.cols, ownsSession);
      } catch (e) {
        if (disposed) return;
        term.writeln(`\r\n\x1b[31m[OmniAgent] spawn failed: ${e}\x1b[0m`);
        props.api.updateParameters({ status: "exited", dropped: true });
        setDropped("unreachable");
        return;
      }
      if (disposed) return;
      props.api.updateParameters({ status: "running" });
      // Uptime counts the tmux session's life, which survives app restarts —
      // not when this pod happened to be opened.
      tmuxSessionStarted(host, session)
        .then((epoch) => {
          if (!disposed) {
            props.api.updateParameters({
              startedAt: epoch ? epoch * 1000 : Date.now(),
            });
          }
        })
        .catch(() => {
          if (!disposed) props.api.updateParameters({ startedAt: Date.now() });
        });
    };
    reconnectRef.current = () => void connect();

    /**
     * Whether the work behind this pod is still there.
     *
     * A client exiting is two very different events wearing one face: the
     * session ended (an `exit`, someone killed it), or the connection to it
     * broke. Only the server can tell them apart. `tmux_sessions` answers with
     * the machine's id alongside its sessions, and that is what makes the
     * third answer possible — an empty machine id means nothing answered at
     * all. This probe rides the same network that just failed, so "no answer"
     * must never be read as "no session".
     */
    const sessionState = async (): Promise<"alive" | "gone" | "unreachable"> => {
      const list = await tmuxSessions(host).catch(() => ({
        machine: "",
        sessions: [],
      }));
      if (!list.machine) return "unreachable";
      return list.sessions.some((s) => s.name === session) ? "alive" : "gone";
    };

    const onClientGone = async () => {
      if (disposed) return;
      // Measured before the probe: a round trip to a sick host can take
      // seconds, and that must not make a pod that failed instantly look like
      // one that ran for a while.
      const livedFor = Date.now() - spawnedAt;
      const state = await sessionState();
      if (disposed) return;
      if (state === "gone") {
        // The session really is over — close the pod as before. Sessions that
        // die within 5s likely failed to connect, so keep those open with the
        // error output still readable.
        if (livedFor > 5000) {
          props.api.close();
        } else {
          props.api.updateParameters({ status: "exited" });
          term.writeln("\r\n\x1b[90m[OmniAgent] session ended\x1b[0m");
        }
        return;
      }
      // The work is still running; only the pipe to it broke. Closing the pod
      // now would strand the session — nothing would name it again — so keep
      // the pod and offer the way back.
      props.api.updateParameters({ status: "exited", dropped: true });
      setDropped(state);
      term.writeln(
        state === "alive"
          ? "\r\n\x1b[33m[OmniAgent] connection lost — the session is still running on the server\x1b[0m"
          : "\r\n\x1b[33m[OmniAgent] connection lost — the host is not answering\x1b[0m",
      );
    };

    // Fit after first layout, then spawn the PTY at the fitted size.
    requestAnimationFrame(async () => {
      if (disposed) return;
      fit.fit();
      // Subscribe BEFORE connecting: these listeners are keyed by pod id and
      // outlive any single client, so every reconnect reuses them — and no
      // output can slip past between the spawn and the subscription.
      unlisteners.push(
        await onPtyOutput(({ id, data }) => {
          if (id !== podId) return;
          term.write(data);
          trackActivity(data);
          watchForServers(data);
        }),
      );
      unlisteners.push(
        await onPtyExit(({ id }) => {
          if (id !== podId) return;
          void onClientGone();
        }),
      );
      if (disposed) return;
      await connect();
    });

    // Serialize ALL pty writes through one promise chain: xterm's own
    // emissions and the IME bridge's are separate async invokes, and
    // out-of-order delivery (e.g. a Tab overtaking a flushed syllable)
    // corrupts the shell's input state.
    let writeChain: Promise<unknown> = Promise.resolve();
    const write = (data: string) => {
      if (!data) return;
      onUserInput();
      writeChain = writeChain.then(() =>
        ptyWrite(podId, data).catch(() => {}),
      );
    };
    typeIntoPod = write;

    // Under WKWebView the IME reports composed text in a way xterm ignores;
    // the bridge fills that in and stands down where composition events fire,
    // which is every Chromium build. See WEBKIT-IME.md.
    const ime = setupImeInput(term, write);
    imeHandleKey = ime.handleKey;
    const dataSub = term.onData((data) => {
      const out = ime.route(data);
      if (out) write(out);
    });

    // ⌘/Ctrl-click a path in the output: directories open the explorer,
    // files open in the editor. Paths are only decorated while the modifier
    // is held, so normal output stays clean.
    //
    // Capture phase, and the mouse as well as the keyboard: xterm stops the
    // propagation of keys it handles, so a bubbling listener can miss the ⌘
    // going down or coming up, and every mouse event says itself whether the
    // modifier is held.
    let modifierHeld = false;
    const onModKey = (e: KeyboardEvent | MouseEvent) => {
      modifierHeld = e.metaKey || e.ctrlKey;
    };
    window.addEventListener("keydown", onModKey, true);
    window.addEventListener("keyup", onModKey, true);
    el.addEventListener("mousemove", onModKey, true);

    /**
     * The first of `raws` that exists, or null. Absolute and `~` paths are
     * taken as they are. A relative one is tried against, in turn: the
     * directory the pod's program is working in (what it meant — tmux knows
     * it), the directory the explorer is showing, and home. Each stat is a
     * round trip on a remote pod, so the number of them is capped.
     *
     * Last, `matched` — what was recognised as a path, not a guess at a bare
     * word — is looked for in the projects directly under the working
     * directory: an agent started in the folder above them prints paths
     * relative to the one it is in. `others` counts further projects that
     * have the same path; the newest wins.
     */
    const resolvePath = async (
      raws: string[],
      matched: string | undefined,
    ): Promise<{ path: string; isDir: boolean; others?: number } | null> => {
      const home = async () =>
        (homeRef.current ??= await fsHomeDir(host).catch(() => null));
      let pane: Promise<string | null> | undefined;
      const tried = new Set<string>();
      for (const raw of raws) {
        const p = cleanPath(raw);
        if (!p) continue;
        let bases: (string | null)[];
        if (p.startsWith("/")) bases = [""];
        else if (/^~(\/|$)/.test(p)) bases = [await home()];
        else {
          pane ??= tmuxPanePath(host, session).catch(() => null);
          bases = [await pane, explorerCwdRef.current, await home()];
        }
        for (const base of bases) {
          if (base === null) continue;
          for (const c of candidates(p)) {
            const rel = c.replace(/^~(?=\/|$)/, "").replace(/^\.\//, "");
            const full = base === "" ? c : `${base.replace(/\/$/, "")}/${rel.replace(/^\//, "")}`;
            if (tried.has(full)) continue;
            if (tried.size >= 30) continue;
            tried.add(full);
            const info = await fsStat(host, full).catch(() => null);
            if (info?.exists) return { path: full, isDir: info.is_dir };
          }
        }
      }
      const rel = matched && cleanPath(matched).replace(/^\.\//, "");
      const cwd = rel && !/^(?:[/~]|\.\.\/)/.test(rel) && (await pane);
      if (!cwd) return null;
      for (const c of candidates(rel)) {
        const hits = await fsFindBelow(host, cwd, c).catch(() => []);
        const info = hits.length ? await fsStat(host, hits[0]).catch(() => null) : null;
        if (info?.exists)
          return { path: hits[0], isDir: info.is_dir, others: hits.length - 1 };
      }
      return null;
    };

    /**
     * One row of the buffer as text, with each code unit's cell column. A
     * wide character (Hangul, CJK) is one code unit but two cells, so on a
     * line with Korean before a path, string offsets would put the link
     * several cells left of where it is drawn. `full` is whether something is
     * printed in the last column.
     */
    const rowAt = (y: number) => {
      const line = term.buffer.active.getLine(y);
      if (!line) return null;
      const text = line.translateToString(true);
      const cols: number[] = [];
      let last = -1;
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        const chars = cell.getChars();
        if (chars && chars !== " ") last = x + cell.getWidth() - 1;
        for (let k = 0; k < (chars || " ").length; k++) cols.push(x);
      }
      return { line, text, cols, full: last >= term.cols - 1 };
    };

    /**
     * Does row y run on into row y+1? Either xterm wrapped it, or the program
     * did: a TUI like Claude Code breaks a long word at the pane's width
     * itself and indents the rest, so the first row reaches the last column
     * and the next one carries on after its indent. A path split that way is
     * only a path again once the rows are joined.
     */
    const runsOn = (y: number): "soft" | "hard" | null => {
      const next = term.buffer.active.getLine(y + 1);
      if (!next) return null;
      if (next.isWrapped) return "soft";
      const cur = rowAt(y);
      if (!cur?.full || /\s$/.test(cur.text)) return null;
      return /^\s*\S/.test(next.translateToString(true)) ? "hard" : null;
    };

    /**
     * The text around one buffer row (0-based), with the cell each code unit
     * is drawn in. Rows the line runs on from or into are joined first.
     */
    const textAround = (y0: number) => {
      let top = y0;
      while (top > 0 && y0 - top < 4 && runsOn(top - 1)) top--;
      let bottom = y0;
      while (bottom - y0 < 4 && runsOn(bottom)) bottom++;
      let text = "";
      const at: { x: number; y: number }[] = [];
      for (let y = top; y <= bottom; y++) {
        const row = rowAt(y);
        if (!row) break;
        let from = 0;
        if (y > top && runsOn(y - 1) === "hard") from = row.text.search(/\S/);
        text += row.text.slice(from);
        for (let i = from; i < row.text.length; i++) at.push({ x: row.cols[i] ?? i, y });
      }
      return { text, at };
    };

    // Hover only underlines. The click is ours (below): xterm drops the link
    // it is hovering whenever the rows under it are redrawn, and a full-screen
    // program reporting the mouse — Claude Code — redraws on every move, so
    // by the time the button came up there was often no link left to click.
    const linkSub = term.registerLinkProvider({
      provideLinks(lineNumber, callback) {
        if (!modifierHeld) return callback(undefined);
        const { text, at } = textAround(lineNumber - 1);
        const links: ILink[] = [];
        for (const l of findLinks(text)) {
          const s = at[l.start];
          const e = at[l.end - 1];
          if (!s || !e || s.y >= lineNumber || e.y < lineNumber - 1) continue;
          const wide = term.buffer.active.getLine(e.y)?.getCell(e.x)?.getWidth() || 1;
          links.push({
            range: { start: { x: s.x + 1, y: s.y + 1 }, end: { x: e.x + wide, y: e.y + 1 } },
            text: l.text,
            activate: () => {},
          });
        }
        callback(links.length ? links : undefined);
      },
    });

    const openAddress = (l: Exclude<Link, { kind: "path" }>) => {
      if (l.kind === "web") return void openExternal(l.url).catch(() => {});
      const { target, port, path, scheme } = l;
      openPort(target, port, path, scheme).catch((e) =>
        setPortPrompt({
          target,
          port,
          path,
          error: e instanceof Error ? e.message : String(e),
        }),
      );
    };

    /** Only the latest click may open something; a slow stat must not. */
    let clickSeq = 0;
    const openPath = async (raws: string[], matched: string | undefined) => {
      const seq = ++clickSeq;
      const found = await resolvePath(raws, matched);
      if (disposed || seq !== clickSeq) return;
      if (!found) {
        // A plain word was only ever a guess; say nothing about those.
        if (matched) setLinkNote(`Not found: ${matched}`);
        return;
      }
      setLinkNote(
        found.others
          ? `Opened ${found.path} — ${found.others} more project${found.others > 1 ? "s have" : " has"} this path`
          : null,
      );
      if (found.isDir) {
        props.api.updateParameters({ explorerOpen: true });
        setExplorerGoto({ path: found.path, nonce: Date.now() });
      } else {
        setEditorPath(found.path);
        props.api.updateParameters({ editorOpen: true });
      }
    };

    /** ⌘/Ctrl-click: find what is printed under the pointer and open it. */
    const onLinkClick = (e: MouseEvent) => {
      if (e.button !== 0 || !(e.metaKey || e.ctrlKey)) return;
      const screen = el.querySelector(".xterm-screen");
      if (!screen) return;
      const r = screen.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) return;
      const col = Math.floor(((e.clientX - r.left) / r.width) * term.cols) + 1;
      const row = Math.floor(((e.clientY - r.top) / r.height) * term.rows);
      const y = term.buffer.active.viewportY + row;
      const { text, at } = textAround(y);
      // The last code unit drawn at or before the pointer: a wide character
      // covers the cell after its own too.
      let index = -1;
      at.forEach((c, i) => {
        if (c.y === y && c.x < col) index = i;
      });
      const under = at[index];
      const width = under && term.buffer.active.getLine(y)?.getCell(under.x)?.getWidth();
      if (!under || col > under.x + (width || 1)) return;
      const hits = findLinks(text).filter((l) => index >= l.start && index < l.end);
      for (const l of hits) if (l.kind !== "path") return openAddress(l);
      // A row that merely happens to end at the pane's edge was joined to an
      // unrelated one, so what the row says by itself is tried as well.
      const alone = rowAt(y);
      const guesses = pathGuesses(text, index);
      if (alone) guesses.push(...pathGuesses(alone.text, alone.cols.lastIndexOf(under.x)));
      void openPath([...new Set(guesses)], hits[0]?.text);
    };
    el.addEventListener("mouseup", onLinkClick, true);

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (disposed || el.clientWidth === 0) return;
        fit.fit();
        ptyResize(podId, term.rows, term.cols).catch(() => {});
      }, 80);
    });
    observer.observe(el);

    const focusDispose = props.api.onDidActiveChange((e) => {
      if (e.isActive) term.focus();
    });
    term.focus();

    return () => {
      disposed = true;
      reconnectRef.current = null;
      termRef.current = null;
      fitRef.current = null;
      window.removeEventListener("keydown", onModKey, true);
      window.removeEventListener("keyup", onModKey, true);
      el.removeEventListener("mousemove", onModKey, true);
      el.removeEventListener("mouseup", onLinkClick, true);
      linkSub.dispose();
      titleSub.dispose();
      clearTimeout(idleTimer);
      clearTimeout(resizeTimer);
      observer.disconnect();
      dataSub.dispose();
      ime.dispose();
      focusDispose.dispose();
      unlisteners.forEach((u) => u());
      releaseForwards(podId);
      ptyKill(podId).catch(() => {});
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [podId, host]);

  // Live font change (View → Font). Applying it to an open pod must repeat the
  // measurement dance the initial load uses: swap the family, wait for the new
  // font to actually be available, then fit() + ptyResize so the drawn grid
  // and the PTY's rows/cols — and the mouse-to-cell mapping — stay on one grid.
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    const mono = activeFont(settings).mono;
    if (term.options.fontFamily === mono) return;
    // Round-trip through a generic so xterm drops its glyph cache and remeasures.
    term.options.fontFamily = "monospace";
    term.options.fontFamily = mono;
    document.fonts
      .load(`13px ${primaryFamily(mono)}`)
      .catch(() => {})
      .then(() => {
        // The pod may have closed while the font loaded.
        if (termRef.current !== term) return;
        fit.fit();
        ptyResize(podId, term.rows, term.cols).catch(() => {});
      });
  }, [settings, podId]);

  return (
    <div className="flex flex-col h-full bg-surface-container-low">
      {/* Pod body: explorer | (editor above / terminal below — VS Code style) */}
      <div className="flex flex-1 min-h-0">
        {explorerOpen && (
          <>
          <Explorer
            width={explorerWidth}
            host={host}
            onOpenFile={(path) => {
              setEditorPath(path);
              props.api.updateParameters({ editorOpen: true });
            }}
            initialPath={props.params.explorerPath}
            onCwdChange={(cwd) => {
              explorerCwdRef.current = cwd;
              if (cwd !== props.params.explorerPath)
                props.api.updateParameters({ explorerPath: cwd });
            }}
            gotoPath={explorerGoto}
          />
          <Splitter
            axis="x"
            onDrag={(dx) =>
              setExplorerWidth((w) => Math.min(600, Math.max(120, w + dx)))
            }
            onDone={() =>
              props.api.updateParameters({ explorerWidth })
            }
          />
          </>
        )}
        <div className="flex flex-col flex-1 min-w-0 min-h-0">
          {editorOpen && (
            <>
              <EditorPanel
                height={editorHeight}
                host={host}
                path={editorPath}
                onClose={() => props.api.updateParameters({ editorOpen: false })}
              />
              <Splitter
                axis="y"
                onDrag={(dy) =>
                  setEditorHeight((h) => Math.min(900, Math.max(80, h + dy)))
                }
                onDone={() => props.api.updateParameters({ editorHeight })}
              />
            </>
          )}
          {/* The terminal below still holds everything the session printed, so
              the banner sits above it rather than covering it. */}
          {dropped && (
            <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-y border-[#ffb960]/30 bg-[#ffb960]/10 text-[11px]">
              <span className="material-symbols-outlined text-[15px] text-[#ffb960] shrink-0">
                link_off
              </span>
              <span className="min-w-0 truncate text-on-surface-variant">
                {dropped === "alive"
                  ? "Connection lost — the tmux session is still running on the server."
                  : "Connection lost — the host is not answering. The session is untouched."}
              </span>
              <button
                onClick={() => reconnectRef.current?.()}
                className="ml-auto shrink-0 px-2 py-0.5 rounded bg-primary text-on-primary font-medium hover:opacity-90"
              >
                Reconnect
              </button>
            </div>
          )}
          <div className="relative flex-1 min-h-0 bg-surface-container-lowest p-1">
            <div ref={containerRef} className="h-full w-full" />
            {linkNote && (
              <div className="absolute bottom-2 left-2 z-10 max-w-[80%] truncate px-2 py-1 text-[11px] font-mono bg-surface-container-high border border-surface-container-highest text-on-surface-variant">
                {linkNote}
              </div>
            )}
            {/* A server just announced itself: one question, top right, out of
                the way of the output and gone on either answer. */}
            {portPrompt && (
              <div
                className="absolute top-2 right-3 z-10 flex items-center gap-2 pl-3 pr-2 py-1.5 rounded-lg border border-outline-variant/40 bg-surface-container-high shadow-lg text-[11px]"
                onMouseDown={(e) => e.stopPropagation()}
              >
                <span className="material-symbols-outlined text-[15px] text-secondary shrink-0">
                  {portPrompt.error ? "error" : "language"}
                </span>
                <span className="text-on-surface">
                  {portPrompt.error ? (
                    <>
                      <span className="text-error">
                        Could not reach {portPrompt.target}:{portPrompt.port}
                      </span>
                      <span className="text-on-surface-variant"> — {portPrompt.error}</span>
                    </>
                  ) : (
                    <>
                      Open{" "}
                      <span className="font-mono">
                        {portPrompt.target}:{portPrompt.port}
                        {portPrompt.path !== "/" && portPrompt.path}
                      </span>{" "}
                      in your browser?
                      {host && (
                        <span className="text-on-surface-variant"> (tunnelled via {host})</span>
                      )}
                    </>
                  )}
                </span>
                {!portPrompt.error && (
                  <button
                    disabled={portPrompt.busy}
                    onClick={() => {
                      const { target, port, path } = portPrompt;
                      setPortPrompt({ target, port, path, busy: true });
                      openPort(target, port, path)
                        .then(() => setPortPrompt(null))
                        .catch((e) =>
                          setPortPrompt({
                            target,
                            port,
                            path,
                            error: e instanceof Error ? e.message : String(e),
                          }),
                        );
                    }}
                    className="px-2 py-0.5 rounded bg-primary text-on-primary font-medium hover:opacity-90 disabled:opacity-50"
                  >
                    {portPrompt.busy ? "Opening…" : "Open"}
                  </button>
                )}
                <button
                  onClick={() => setPortPrompt(null)}
                  className="px-1.5 py-0.5 rounded text-on-surface-variant hover:text-on-surface hover:bg-surface-container-highest"
                >
                  {portPrompt.error ? "Dismiss" : "Not now"}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function formatUptime(ms: number): string {
  const mins = Math.floor(ms / 60_000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  // Sessions live for days, so keep the label short once past 24h.
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

