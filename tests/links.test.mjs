import assert from "node:assert/strict";
import { candidates, cleanPath, findLinks, pathGuesses } from "../dist-test/links.mjs";

const show = (l) =>
  l.kind === "web" ? `web ${l.url}`
  : l.kind === "server" ? `server ${l.scheme} ${l.target}:${l.port}${l.path}`
  : `path ${l.text}`;

const cases = [
  ["https://github.com/a/b/pull/14", ["web https://github.com/a/b/pull/14"]],
  ["(https://x.com/a?b=c#d).", ["web https://x.com/a?b=c#d"]],
  ["https://en.wikipedia.org/wiki/C_(language)", ["web https://en.wikipedia.org/wiki/C_(language)"]],
  ["[글](https://x.com/a)에서", ["web https://x.com/a"]],
  ["https://x.com/a를 보세요", ["web https://x.com/a"]],
  ["www.example.com/a", ["web https://www.example.com/a"]],
  ["http://myhost:3000/x", ["web http://myhost:3000/x"]],
  ["https://x.com/?r=http://localhost:3000/a", ["web https://x.com/?r=http://localhost:3000/a"]],
  ["http://localhost:5173/a?b=1", ["server http localhost:5173/a?b=1"]],
  ["https://localhost:8443/", ["server https localhost:8443/"]],
  ["http://localhost/a", ["server http localhost:80/a"]],
  ["http://[::1]:3000/", ["server http localhost:3000/"]],
  ["127.0.0.1:8000", ["server http localhost:8000/"]],
  ["ws://localhost:3000/x", []],
  ["file:///etc/my%20hosts", ["path /etc/my hosts"]],
  ["src/app.ts:12:3", ["path src/app.ts"]],
  ["Read(src/ipc.ts)", ["path src/ipc.ts"]],
  ["[a](src/x.ts)", ["path src/x.ts"]],
  ["app/[id]/page.tsx", ["path app/[id]/page.tsx"]],
  ["app/(auth)/login.tsx", ["path app/(auth)/login.tsx"]],
  ["a=/etc/hosts", ["path /etc/hosts"]],
  ["src/", ["path src/"]],
  ["main.dart .env Dockerfile .gitignore", ["path main.dart", "path .env", "path Dockerfile", "path .gitignore"]],
  ["보고서.docx", ["path 보고서.docx"]],
  ["release/mac-arm64/OmniAgent.app에 있습니다", ["path release/mac-arm64/OmniAgent.app"]],
  ["src/app.ts에서는", ["path src/app.ts"]],
  ["src/a.ts를을 클릭", ["path src/a.ts"]],
  ["src/a.ts에서만은", ["path src/a.ts"]],
  ["src/a.ts를이라는 이거", ["path src/a.ts"]],
  ["src/a.ts파일이랑요", ["path src/a.ts"]],
  ["mac/X.app이라는", ["path mac/X.app"]],
  ["a/v1.2한글", ["path a/v1.2한글"]],
  ["a/b가이드", ["path a/b가이드"]],
  ["src/을", ["path src/"]],
  ["app.ts를 보고서.docx로", ["path app.ts", "path 보고서.docx"]],
  ["a/notes최종", ["path a/notes최종"]],
  ["그냥 문장입니다. e.g. this v1.2.3", []],
];
for (const [text, expected] of cases) {
  assert.deepEqual(findLinks(text).map(show), expected, text);
  for (const l of findLinks(text))
    if (!text.includes("file:")) assert.equal(text.slice(l.start, l.end), l.text);
}

const guesses = (text, on) => pathGuesses(text, text.indexOf(on));
assert.equal(guesses('open "/Users/me/My Project/a.txt" now', "Project")[0], "/Users/me/My Project/a.txt");
assert.ok(guesses("/Users/me/My Project/a.txt 열기", "Project").includes("/Users/me/My Project/a.txt"));
assert.deepEqual(guesses("drwxr-xr-x 3 me staff electron", "electron"), ["electron"]);
assert.deepEqual(pathGuesses("a  b", 1), []);

for (const [raw, want] of [
  ["(src/a.ts),", "src/a.ts"], ["app/[id]", "app/[id]"], ["(auth)/x.ts", "(auth)/x.ts"],
  ["`src/a.ts:12`", "src/a.ts"], ["**src/a.ts**", "src/a.ts"],
]) assert.equal(cleanPath(raw), want, raw);
assert.ok(candidates("src/app.ts에서").includes("src/app.ts"));
assert.ok(candidates("src/app.ts:12에서").includes("src/app.ts"));
assert.ok(candidates("src/app.ts#L12").includes("src/app.ts"));

// Long separators and minified output must not stall a hover.
const t0 = performance.now();
for (const s of ["-".repeat(2000), "a/".repeat(1000), "(a)".repeat(700), "a.".repeat(1000), "[".repeat(2000)]) findLinks(s);
assert.ok(performance.now() - t0 < 500, `slow: ${performance.now() - t0}ms`);
console.log(`  ok  links (${cases.length} lines)`);
