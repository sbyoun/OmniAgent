import { useCallback, useEffect, useRef, useState } from "react";
import {
  DirEntry,
  fsCreateFile,
  fsDelete,
  fsDownload,
  fsHomeDir,
  fsListDir,
  fsMkdir,
  fsUpload,
} from "../ipc";

interface Props {
  host: string | null;
  onOpenFile: (path: string) => void;
  /** Reported whenever the browsed directory changes (for path resolution). */
  onCwdChange?: (cwd: string) => void;
  /** Navigate here when this changes — used by ⌘-click on a terminal path. */
  gotoPath?: { path: string; nonce: number } | null;
  /** Directory to open on mount (restored from the saved layout). */
  initialPath?: string;
  /** Set by the pod's splitter and remembered with the layout. */
  width: number;
}

/**
 * Whether deleting here can be undone. On Windows the local machine may be a
 * WSL distro, which has no trash; promise nothing there.
 */
const TRASHES = !/win/i.test(navigator.platform);

/**
 * The last folder the explorer showed on each machine, so a new pod on a host
 * opens where work on that host last was instead of at home. A pod restored
 * from the layout keeps its own folder; this is only the default for a pod
 * that has none yet. Per viewer and best-effort: a private window or cleared
 * storage just means home.
 */
const LAST_DIR_KEY = "omniagent.lastExplorerDir";
const hostKey = (host: string | null) => host ?? "local";

function lastDir(host: string | null): string | undefined {
  try {
    const map = JSON.parse(localStorage.getItem(LAST_DIR_KEY) ?? "{}") as Record<string, string>;
    return map[hostKey(host)];
  } catch {
    return undefined;
  }
}

function rememberDir(host: string | null, path: string) {
  try {
    const map = JSON.parse(localStorage.getItem(LAST_DIR_KEY) ?? "{}") as Record<string, string>;
    map[hostKey(host)] = path;
    localStorage.setItem(LAST_DIR_KEY, JSON.stringify(map));
  } catch {
    /* storage unavailable — the next pod opens at home */
  }
}

export function Explorer({
  host,
  onOpenFile,
  onCwdChange,
  gotoPath,
  initialPath,
  width,
}: Props) {
  const [cwd, setCwd] = useState<string | null>(null);
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState<null | "file" | "dir">(null);
  const [newName, setNewName] = useState("");
  const [uploading, setUploading] = useState<string[]>([]);
  const [downloaded, setDownloaded] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  /** Right-click menu: where it opened, and on what (null = the folder). */
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    entry: DirEntry | null;
  } | null>(null);
  /** Awaiting a yes to delete. The full path, since the folder shown may change. */
  const [deleting, setDeleting] = useState<{
    name: string;
    path: string;
    isDir: boolean;
    busy?: boolean;
  } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** The ⋯ menu: actions that do not need to be one click away. */
  const [actions, setActions] = useState(false);
  const dragTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    if (!actions) return;
    const close = () => setActions(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [actions]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("contextmenu", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  /** Counts navigations, so a slow listing cannot replace a newer one. */
  const navRef = useRef(0);
  /** The `gotoPath` already acted on. */
  const wentRef = useRef<number | undefined>(undefined);

  /** Show `path`; resolves false (with the error on screen) when it cannot be listed. */
  const load = useCallback(
    async (path: string): Promise<boolean> => {
      const nav = ++navRef.current;
      setLoading(true);
      setError(null);
      try {
        const list = await fsListDir(host, path);
        if (nav !== navRef.current) return true;
        setCwd(path);
        onCwdChange?.(path);
        rememberDir(host, path);
        setEntries(list);
        return true;
      } catch (e) {
        if (nav !== navRef.current) return true;
        setError(String(e));
        return false;
      } finally {
        if (nav === navRef.current) setLoading(false);
      }
    },
    [host],
  );

  useEffect(() => {
    let cancelled = false;
    // Reopen where this pod left off, else where work on this machine last
    // was, else home. A folder that has since gone falls through to home. A
    // folder ⌘-clicked while the explorer was closed is what opened it, and
    // comes before all of those.
    wentRef.current = gotoPath?.nonce;
    const start = gotoPath?.path ?? initialPath ?? lastDir(host);
    void (async () => {
      if (start && (await load(start))) return;
      if (cancelled) return;
      const nav = navRef.current;
      try {
        const home = await fsHomeDir(host);
        if (!cancelled && nav === navRef.current) await load(home);
      } catch (e) {
        setError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, load]);

  useEffect(() => {
    if (creating) inputRef.current?.focus();
  }, [creating]);

  // External navigation request (⌘-click on a path in the terminal).
  useEffect(() => {
    if (!gotoPath || gotoPath.nonce === wentRef.current) return;
    wentRef.current = gotoPath.nonce;
    void load(gotoPath.path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gotoPath?.nonce]);

  const up = () => {
    if (!cwd || cwd === "/") return;
    const parent = cwd.replace(/\/[^/]+\/?$/, "") || "/";
    load(parent);
  };

  const joinCwd = (name: string) => `${cwd?.replace(/\/$/, "")}/${name}`;

  /**
   * A path is the thing you most often want out of a file tree — to paste into
   * the terminal next to it, or into a message. Remote paths are just as
   * useful, and there is nothing else here that produces one.
   */
  const copy = async (text: string, what: string) => {
    setMenu(null);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Older WebViews refuse the async clipboard outside a user gesture.
      const box = document.createElement("textarea");
      box.value = text;
      document.body.appendChild(box);
      box.select();
      document.execCommand("copy");
      box.remove();
    }
    setCopied(what);
    setTimeout(() => setCopied(null), 1800);
  };

  const confirmCreate = async () => {
    const name = newName.trim();
    setCreating(null);
    setNewName("");
    if (!name || !cwd) return;
    const path = joinCwd(name);
    try {
      if (creating === "dir") {
        await fsMkdir(host, path);
      } else {
        await fsCreateFile(host, path);
      }
      await load(cwd);
      if (creating === "file") onOpenFile(path);
    } catch (e) {
      setError(String(e));
    }
  };

  const confirmDelete = async () => {
    if (!deleting || deleting.busy) return;
    setDeleting({ ...deleting, busy: true });
    const nav = navRef.current;
    const failed = await fsDelete(host, deleting.path).then(
      () => null,
      (e) => String(e),
    );
    setDeleting(null);
    // Gone somewhere else meanwhile: that listing is not this one's to redo.
    if (cwd && nav === navRef.current) await load(cwd);
    if (failed) setError(failed);
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    clearTimeout(dragTimer.current);
    setDragOver(false);
    if (!cwd) return;
    const items = Array.from(e.dataTransfer.items ?? []);
    const files: File[] = [];
    for (const item of items) {
      // Skip directories — only plain files upload in v1.
      const entry = (item as any).webkitGetAsEntry?.();
      if (entry && entry.isDirectory) continue;
      const f = item.getAsFile();
      if (f) files.push(f);
    }
    await uploadFiles(files);
  };

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0 || !cwd) return;
    setUploading(files.map((f) => f.name));
    try {
      for (const f of files) {
        const buf = await f.arrayBuffer();
        await fsUpload(host, joinCwd(f.name), buf);
      }
      await load(cwd);
    } catch (err) {
      setError(String(err));
    } finally {
      setUploading([]);
    }
  };

  const headerIcon =
    "material-symbols-outlined text-[14px] text-on-surface-variant hover:text-on-surface cursor-pointer";

  return (
    <div
      style={{ width }}
      className={`shrink-0 border-r border-surface-container-highest bg-surface flex flex-col min-w-0 relative ${
        dragOver ? "outline outline-2 -outline-offset-2 outline-primary-container" : ""
      }`}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes("Files")) {
          e.preventDefault();
          setDragOver(true);
          // dragover fires continuously while a drag is over us; when it
          // stops (dropped elsewhere, cancelled, left the window) this
          // timer clears the overlay — dragleave alone is unreliable.
          clearTimeout(dragTimer.current);
          dragTimer.current = setTimeout(() => setDragOver(false), 400);
        }
      }}
      onDrop={onDrop}
    >
      <div className="h-6 shrink-0 bg-surface-container-low border-b border-surface-container-highest flex items-center px-2 gap-1.5">
        <span className={headerIcon} onClick={up} title="Parent directory">
          arrow_upward
        </span>
        <span
          className="text-[10px] font-medium text-on-surface-variant truncate flex-1"
          title={cwd ?? ""}
        >
          {cwd ?? "…"}
        </span>
        <span
          className={`${headerIcon} ${loading ? "animate-spin" : ""}`}
          title="Refresh"
          // The listing is a snapshot: whatever the agent in the pod next to
          // it has been writing since is not in it.
          onClick={() => cwd && load(cwd)}
        >
          refresh
        </span>
        <div className="relative">
          <span
            className={headerIcon}
            title="More"
            onClick={(e) => {
              e.stopPropagation();
              setActions((v) => !v);
            }}
          >
            more_horiz
          </span>
          {actions && (
            <div
              className="absolute right-0 top-5 z-50 min-w-40 py-1 rounded-md bg-surface-container-high border border-surface-container-highest shadow-lg text-[11px]"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                className="w-full text-left px-3 py-1.5 hover:bg-surface-container-highest"
                onClick={() => {
                  setActions(false);
                  fileRef.current?.click();
                }}
              >
                Upload files…
              </button>
              <button
                className="w-full text-left px-3 py-1.5 hover:bg-surface-container-highest"
                onClick={() => {
                  setActions(false);
                  setCreating("file");
                }}
              >
                New file
              </button>
              <button
                className="w-full text-left px-3 py-1.5 hover:bg-surface-container-highest"
                onClick={() => {
                  setActions(false);
                  setCreating("dir");
                }}
              >
                New folder
              </button>
            </div>
          )}
        </div>
      </div>
      {/* Dropping files does the same thing; this is for when they are not in
          a window you can drag from. */}
      <input
        ref={fileRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          void uploadFiles(files);
        }}
      />
      {dragOver && (
        <div className="absolute inset-0 z-10 bg-surface/80 flex flex-col items-center justify-center gap-1 pointer-events-none">
          <span className="material-symbols-outlined text-[28px] text-primary">
            upload_file
          </span>
          <span className="text-[10px] text-on-surface-variant">
            Drop to upload {host ? `to ${host}` : "here"}
          </span>
        </div>
      )}
      {deleting && (
        <div className="shrink-0 border-b border-surface-container-highest bg-surface-container-high px-2 py-1.5 text-[11px]">
          <div className="text-on-surface break-all">
            {TRASHES && !host
              ? `Move “${deleting.name}” to the Trash?`
              : `Permanently delete “${deleting.name}”${host ? ` from ${host}` : ""}?`}
          </div>
          {(deleting.isDir || !TRASHES || host) && (
            <div className="text-outline">
              {[
                deleting.isDir && "Includes everything inside.",
                !(TRASHES && !host) && "This cannot be undone.",
              ]
                .filter(Boolean)
                .join(" ")}
            </div>
          )}
          <div className="flex gap-2 mt-1.5">
            <button
              className="px-2 py-0.5 rounded bg-error/15 text-error hover:bg-error/25 disabled:opacity-50"
              disabled={deleting.busy}
              onClick={() => void confirmDelete()}
            >
              {deleting.busy ? "Deleting…" : "Delete"}
            </button>
            <button
              className="px-2 py-0.5 rounded text-on-surface-variant hover:text-on-surface disabled:opacity-50"
              disabled={deleting.busy}
              onClick={() => setDeleting(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      <div className="flex-1 overflow-auto p-1 font-mono text-[12px] text-on-surface-variant">
        {creating && (
          <div className="flex items-center gap-1 px-1 mb-0.5">
            <span
              className={`material-symbols-outlined text-[14px] ${
                creating === "dir" ? "text-primary" : "text-tertiary"
              }`}
            >
              {creating === "dir" ? "folder" : "draft"}
            </span>
            <input
              ref={inputRef}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") confirmCreate();
                if (e.key === "Escape") {
                  setCreating(null);
                  setNewName("");
                }
              }}
              onBlur={() => {
                setCreating(null);
                setNewName("");
              }}
              className="flex-1 min-w-0 bg-surface-container-high text-on-surface text-[11px] px-1 py-0.5 rounded outline-none border border-primary-container"
              placeholder={creating === "dir" ? "folder name" : "file name"}
            />
          </div>
        )}
        {copied && (
          <div className="px-1 mb-0.5 text-[10px] text-secondary flex items-center gap-1">
            <span className="material-symbols-outlined text-[12px]">
              check_circle
            </span>
            <span>{copied} copied</span>
          </div>
        )}
        {downloaded && (
          <div className="px-1 mb-0.5 text-[10px] text-secondary flex items-center gap-1">
            <span className="material-symbols-outlined text-[12px]">
              check_circle
            </span>
            <span className="truncate">{downloaded} → ~/Downloads</span>
          </div>
        )}
        {uploading.length > 0 && (
          <div className="px-1 mb-0.5 text-[10px] text-primary flex items-center gap-1">
            <span className="material-symbols-outlined text-[12px] animate-spin">
              progress_activity
            </span>
            uploading {uploading.length} file{uploading.length > 1 ? "s" : ""}…
          </div>
        )}
        {loading && <div className="px-1 text-outline">loading…</div>}
        {error && (
          <div className="px-1 text-error whitespace-pre-wrap select-text">
            {error}
          </div>
        )}
        <div
          className="absolute inset-0 -z-10"
          onContextMenu={(ev) => {
            ev.preventDefault();
            setMenu({ x: ev.clientX, y: ev.clientY, entry: null });
          }}
        />
        {!loading &&
          !error &&
          entries.map((e) => (
            <div
              key={e.name}
              className="group flex items-center gap-1 hover:bg-surface-container-high px-1 rounded cursor-pointer mb-0.5 whitespace-nowrap"
              onClick={() =>
                e.is_dir ? load(joinCwd(e.name)) : onOpenFile(joinCwd(e.name))
              }
              onContextMenu={(ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                setMenu({ x: ev.clientX, y: ev.clientY, entry: e });
              }}
            >
              <span
                className={`material-symbols-outlined text-[14px] ${
                  e.is_dir ? "text-primary" : "text-tertiary"
                }`}
              >
                {e.is_dir ? "folder" : "draft"}
              </span>
              <span className="truncate flex-1">{e.name}</span>
              {!e.is_dir && (
                <span
                  className="material-symbols-outlined text-[13px] text-on-surface-variant hover:text-primary opacity-0 group-hover:opacity-100 shrink-0"
                  title="Download to ~/Downloads"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    fsDownload(host, joinCwd(e.name))
                      .then((to) => {
                        setDownloaded(to.replace(/^.*\//, ""));
                        setTimeout(() => setDownloaded(null), 2500);
                      })
                      .catch((err) => setError(String(err)));
                  }}
                >
                  download
                </span>
              )}
            </div>
          ))}
      </div>

      {menu && (
        <div
          className="fixed z-50 min-w-44 py-1 rounded-md bg-surface-container-high border border-surface-container-highest shadow-lg text-[11px]"
          style={{ left: menu.x, top: menu.y }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="px-3 py-1 text-outline truncate max-w-64">
            {menu.entry ? menu.entry.name : (cwd ?? "")}
          </div>
          <div className="h-px bg-surface-container-highest my-1" />
          {menu.entry && (
            <button
              className="w-full text-left px-3 py-1.5 hover:bg-surface-container-highest"
              onClick={() => {
                const path = joinCwd(menu.entry!.name);
                setMenu(null);
                if (menu.entry!.is_dir) load(path);
                else onOpenFile(path);
              }}
            >
              {menu.entry.is_dir ? "Open folder" : "Open in editor"}
            </button>
          )}
          <button
            className="w-full text-left px-3 py-1.5 hover:bg-surface-container-highest"
            onClick={() =>
              copy(
                menu.entry ? joinCwd(menu.entry.name) : (cwd ?? ""),
                "path",
              )
            }
          >
            Copy path
          </button>
          {menu.entry && (
            <button
              className="w-full text-left px-3 py-1.5 hover:bg-surface-container-highest"
              onClick={() => copy(menu.entry!.name, "name")}
            >
              Copy name
            </button>
          )}
          {menu.entry && !menu.entry.is_dir && (
            <button
              className="w-full text-left px-3 py-1.5 hover:bg-surface-container-highest"
              onClick={() => {
                const name = menu.entry!.name;
                setMenu(null);
                fsDownload(host, joinCwd(name))
                  .then((to) => {
                    setDownloaded(to.replace(/^.*\//, ""));
                    setTimeout(() => setDownloaded(null), 2500);
                  })
                  .catch((err) => setError(String(err)));
              }}
            >
              Download
            </button>
          )}
          {menu.entry && (
            <>
              <div className="h-px bg-surface-container-highest my-1" />
              <button
                className="w-full text-left px-3 py-1.5 text-error hover:bg-surface-container-highest"
                onClick={() => {
                  const { name, is_dir } = menu.entry!;
                  setMenu(null);
                  setDeleting({ name, path: joinCwd(name), isDir: is_dir });
                }}
              >
                Delete…
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
