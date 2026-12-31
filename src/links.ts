/**
 * What in a line of terminal output can be opened: web addresses, servers on
 * the pod's machine, and paths. Pure text in, spans out — whether a path
 * exists is the pod's question to ask, when it is clicked.
 */

/**
 * A server announcing itself: `http://localhost:5173/`, `127.0.0.1:8000`,
 * `0.0.0.0:3000`, `[::1]:8080` — or by an IP address, `http://10.0.0.5:7920/`,
 * which is what a program bound to the machine's own interface prints, and
 * which this machine may or may not be able to reach itself. Only with an
 * explicit port — a bare `localhost` is a word, not a server — and only
 * numeric hosts: a hostname with a port is more often a docs link than a
 * server that just started. The path rides along so the browser lands where
 * the program pointed.
 */
export const SERVER_URL_RE =
  /(?:([a-z]+):\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})(\/[\w\-.~%/?#&=+:@!*,;]*)?/g;
/** Schemes a browser can open; a `ws://` is a socket a page uses, not a page. */
const BROWSER_SCHEMES = new Set(["http", "https", undefined]);

/** Where to connect to, as seen from the machine that printed the address. */
const targetOf = (printed: string) =>
  /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/.test(printed) ? "localhost" : printed;

/**
 * One match of SERVER_URL_RE as the parts the pod needs. The path is only
 * URL characters (ASCII — a Korean particle glued to the end of an address
 * in a sentence is prose, not path), and sentence punctuation that trails
 * it is dropped: `…/duck/.` ends a sentence, not a URL. `raw` is the text
 * actually treated as the address, for the link's extent.
 */
export function parseServerUrl(m: RegExpMatchArray) {
  if (!BROWSER_SCHEMES.has(m[1])) return null;
  const printedPath = m[4] ?? "";
  // Trailing `*` is markdown emphasis closing around the address.
  const path = printedPath.replace(/[.,;:!?*]+$/, "");
  return {
    raw: m[0].slice(0, m[0].length - (printedPath.length - path.length)),
    scheme: m[1] ?? "http",
    target: targetOf(m[2]),
    port: Number(m[3]),
    path: path || "/",
  };
}

/** Any other web address. ASCII only, for the same reason as above. */
const WEB_URL_RE = /(?:https?:\/\/|(?<![\w./@-])www\.)[\w\-.~%/?#&=+:@!$*,;()]+/gi;
const FILE_URL_RE = /file:\/\/[^/\s]*(\/[^\s"'`<>]+)/g;

// Path characters are any letter or digit, not just ASCII: a directory named
// in Korean is a directory. That also lets a particle glued onto the end of a
// path in a sentence (`src/app.ts에서`) into the match; the click strips such
// a tail back off when the path as matched does not exist (see `candidates`).
// Brackets only as a closed pair, as in Next.js routes (`app/[id]`,
// `app/(auth)`), so `Read(src/x.ts)` still yields just the path.
const SEG = "(?:[\\p{L}\\p{M}\\p{N}_.\\-@+#%]|\\[[\\p{L}\\p{N}_.\\-]+\\]|\\([\\p{L}\\p{N}_.\\-]+\\))+";
const WORD = "[\\p{L}\\p{M}\\p{N}_\\-]+";
// Hangul may follow directly: `app.ts에서` is the file and a particle.
const END = "(?!(?!\\p{Script=Hangul})[\\p{L}\\p{N}_])";
const START = "(?<![\\p{L}\\p{N}_.\\-])";
const EXTENSIONS =
  "tsx?|jsx?|mjs|cjs|mts|cts|jsonc?|jsonl|toml|ya?ml|mdx?|txt|log|css|scss|less|html?|xml|vue|svelte|astro|" +
  "py|rs|go|java|kts?|swift|dart|rb|php|cs|scala|lua|pl|r|c|cc|h|hpp|cpp|mm?|sh|zsh|bash|fish|ps1|bat|sql|" +
  "graphql|proto|prisma|tf|gradle|env|lock|ini|cfg|conf|properties|plist|entitlements|patch|diff|" +
  "pdf|png|jpe?g|gif|svg|webp|avif|ico|bmp|csv|tsv|ipynb|docx?|xlsx?|pptx?|hwpx?|" +
  "zip|tar|gz|tgz|dmg|apk|aab|ipa|mp[34]|mov|wav|m4a|ttf|otf|woff2?|db|sqlite|pem|p8";

/**
 * Path-ish tokens: absolute (/etc/hosts, ~/src), explicitly relative (./x,
 * ../x), nested relative (src/app.ts, src/), bare filenames with a known
 * extension, and the files that go by name alone (Dockerfile, .gitignore).
 */
const PATH_RE = new RegExp(
  `(?:~|\\.{1,2})?\\/${SEG}(?:\\/(?:${SEG})?)*` +
    `|(?<![\\p{L}\\p{N}_])${SEG}\\/(?:${SEG})?(?:\\/(?:${SEG})?)*` +
    `|${START}\\.?${WORD}(?:\\.${WORD})*\\.(?:${EXTENSIONS})${END}` +
    `|${START}(?:Dockerfile|Makefile|Gemfile|Podfile|Procfile|Jenkinsfile|LICENSE|README|\\.env(?:\\.\\w+)*|\\.git(?:ignore|attributes|modules)|\\.(?:zshrc|bashrc|npmrc|nvmrc|dockerignore|editorconfig|prettierrc|eslintrc))${END}`,
  "gu",
);
/**
 * A Korean particle glued to a path that ended in ASCII — `src/app.ts에서`,
 * `docs/을`, or a few in a row (`에서는`). Only known particles, so `notes최종` stays whole; after Hangul
 * there is no telling the two apart, and the click tries both.
 */
const PARTICLE_RE =
  /(?<=[A-Za-z0-9_)\]/])(?:에서|에게|에|으로|로|을|를|이|가|은|는|의|와|과|도|만|부터|까지|처럼|보다|이라고|라고|이라는|라는|이라면|라면|이라서|라서|이란|란|이나|나|이랑|랑|하고|입니다|이다|이며|이고|인데|서|인){1,3}$/;

/**
 * After a known extension the name is over, so whatever Hangul follows is the
 * sentence, listed above or not.
 */
const AFTER_EXTENSION_RE = new RegExp(
  `(?<=[^/]\\.(?:${EXTENSIONS}))\\p{Script=Hangul}+$`,
  "u",
);

/** A quoted path keeps its spaces. */
const QUOTED_RE = /(["'`])((?:~|\.{1,2})?\/[^"'`]+|[^"'`\s][^"'`]*\/[^"'`]+)\1/g;

export type Link = { start: number; end: number; text: string } & (
  | { kind: "server"; scheme: string; target: string; port: number; path: string }
  | { kind: "web"; url: string }
  | { kind: "path" }
);

const count = (s: string, c: string) => s.split(c).length - 1;

/** Drop what a sentence left on the end, keeping a bracket that was opened. */
function trimTail(s: string, punctuation: RegExp): string {
  for (;;) {
    const last = s[s.length - 1];
    const open = last === ")" ? "(" : last === "]" ? "[" : null;
    if (open ? count(s, last) > count(s, open) : punctuation.test(last ?? "")) s = s.slice(0, -1);
    else return s;
  }
}

/** Everything openable in `text`, addresses before paths, none overlapping one. */
export function findLinks(text: string): Link[] {
  const links: Link[] = [];
  const taken = (i: number) => links.some((l) => l.kind !== "path" && i >= l.start && i < l.end);
  for (const m of text.matchAll(WEB_URL_RE)) {
    const start = m.index ?? 0;
    const raw = trimTail(m[0], /[.,;:!?*]/);
    // One with a port on a numeric host is a server: the pass below has it.
    if (/^https?:\/\/(?:localhost|\d+(?:\.\d+){3}):\d/i.test(raw)) continue;
    if (/^(?:https?:\/\/|www\.)$/i.test(raw)) continue;
    const end = start + raw.length;
    const local = /^(https?):\/\/(?:localhost|127\.0\.0\.1)(\/.*)?$/i.exec(raw);
    if (local) {
      const scheme = local[1].toLowerCase();
      const port = scheme === "https" ? 443 : 80;
      links.push({ kind: "server", start, end, text: raw, scheme, target: "localhost", port, path: local[2] ?? "/" });
    } else {
      const url = /^www\./i.test(raw) ? `https://${raw}` : raw;
      links.push({ kind: "web", start, end, text: raw, url });
    }
  }
  for (const m of text.matchAll(SERVER_URL_RE)) {
    const start = m.index ?? 0;
    const parsed = taken(start) ? null : parseServerUrl(m);
    if (!parsed) continue;
    const { raw, ...rest } = parsed;
    links.push({ kind: "server", start, end: start + raw.length, text: raw, ...rest });
  }
  for (const m of text.matchAll(FILE_URL_RE)) {
    const start = m.index ?? 0;
    let path = trimTail(m[1], /[.,;:!?*]/);
    const end = start + m[0].length - (m[1].length - path.length);
    try {
      path = decodeURIComponent(path);
    } catch {
      // A stray `%`: take it as printed.
    }
    links.push({ kind: "path", start, end, text: path });
  }
  for (const m of text.matchAll(QUOTED_RE)) {
    const start = (m.index ?? 0) + 1;
    if (/\s/.test(m[2]) && !/:\/\//.test(m[2]) && !taken(start))
      links.push({ kind: "path", start, end: start + m[2].length, text: m[2] });
  }
  for (const m of text.matchAll(PATH_RE)) {
    const start = m.index ?? 0;
    // `ws://host/x` reads as `//host/x` to the path pattern; a path right
    // after a scheme's colon is a URL, not a file.
    if (taken(start) || /[:/]/.test(text[start - 1] ?? "")) continue;
    const path = m[0].replace(AFTER_EXTENSION_RE, "").replace(PARTICLE_RE, "");
    links.push({ kind: "path", start, end: start + path.length, text: path });
  }
  return links;
}

/**
 * What a click at `index` could mean as a path, likeliest first: the paths
 * matched there, then the bare word (`ls` prints directories and files the
 * pattern cannot know are any), then — from a word that starts a path — runs
 * with spaces in them, longest first. The caller opens the first that exists.
 */
export function pathGuesses(text: string, index: number): string[] {
  const out = findLinks(text)
    .filter((l) => l.kind === "path" && index >= l.start && index < l.end)
    .map((l) => l.text);
  const words = [...text.matchAll(/\S+/g)].map((m) => ({
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }));
  const at = words.findIndex((w) => index >= w.start && index < w.end);
  if (at < 0) return out;
  out.push(text.slice(words[at].start, words[at].end));
  for (let i = at; i >= Math.max(0, at - 4); i--) {
    const lead = /^["'`(\[]*(?=~?\/|\.{1,2}\/)/.exec(text.slice(words[i].start, words[i].end));
    if (!lead) continue;
    for (let j = Math.min(words.length - 1, at + 4); j >= at; j--)
      if (j > i) out.push(text.slice(words[i].start + lead[0].length, words[j].end));
    break;
  }
  return [...new Set(out)];
}

/** Strip decoration the shell or an agent tends to put around a path. */
export function cleanPath(raw: string): string {
  let p = raw.replace(/^['"`*]+/, "");
  if (/^[(\[]/.test(p) && !/^(?:\([^()]+\)|\[[^[\]]+\])\//.test(p)) p = p.slice(1);
  p = trimTail(p, /['"`,.;:*]/);
  // file.ts:12:3 / file.ts:12 → file.ts
  return p.replace(/:(\d+)(:\d+)?$/, "");
}

/**
 * What a path might really be, most literal first: as printed, then with a
 * trailing run of Hangul taken off (a particle — `에서`, `을`, `의` — glued to
 * the path in a sentence) and the punctuation it had been hiding, then
 * without an anchor (`app.ts#L12`).
 */
export function candidates(p: string): string[] {
  const bare = cleanPath(p.replace(/[\u3131-\u318E\uAC00-\uD7A3]+$/u, ""));
  return [...new Set([p, bare, bare.replace(/#.*$/, "")])].filter(Boolean);
}
