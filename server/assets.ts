/**
 * The built site (`dist/`, scripts/assemble.mjs) served the way Cloudflare's assets binding serves it for the Worker:
 * a file by its path, a folder by its index.html (with a redirect to add the trailing slash), and the headers from
 * `dist/_headers` on every file. Anything else is a 404, which `handleRequest` then deals with.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

interface Rule {
  pattern: RegExp;
  headers: [string, string][];
}

/** `_headers`: a path pattern (with `*` for anything) on its own line, then indented `name: value` lines. */
export function parseHeaders(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      const source = line.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
      rules.push({ pattern: new RegExp(`^${source}$`), headers: [] });
      continue;
    }
    const at = line.indexOf(":");
    if (at > 0 && rules.length) rules[rules.length - 1].headers.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  return rules;
}

export interface Assets {
  fetch(request: Request | string): Promise<Response>;
}

export function assetsFrom(root: string): Assets {
  const headersFile = join(root, "_headers");
  const rules = existsSync(headersFile) ? parseHeaders(readFileSync(headersFile, "utf8")) : [];

  const fileAt = (path: string): string | null => {
    const full = normalize(join(root, path));
    if (full !== root && !full.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
    try {
      return statSync(full).isFile() ? full : null;
    } catch {
      return null;
    }
  };

  const respond = (request: Request, path: string, file: string): Response => {
    const headers = new Headers({ "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream" });
    for (const rule of rules) if (rule.pattern.test(path)) for (const [k, v] of rule.headers) headers.set(k, v);
    const body = request.method === "HEAD" ? null : readFileSync(file);
    return new Response(body, { status: 200, headers });
  };

  return {
    async fetch(input) {
      const request = typeof input === "string" ? new Request(input) : input;
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("not found", { status: 404 });
      const url = new URL(request.url);
      let path: string;
      try {
        path = decodeURIComponent(url.pathname);
      } catch {
        return new Response("not found", { status: 404 });
      }
      if (path.split("/").some(part => part === "..") || path.includes("\0") || path.endsWith("/_headers")) {
        return new Response("not found", { status: 404 });
      }
      if (path.endsWith("/")) {
        const index = fileAt(`${path}index.html`);
        return index ? respond(request, path, index) : new Response("not found", { status: 404 });
      }
      if (path.endsWith("/index.html")) {
        return Response.redirect(new URL(path.slice(0, -"index.html".length) + url.search, url).href, 307);
      }
      const file = fileAt(path);
      if (file) return respond(request, path, file);
      if (fileAt(`${path}/index.html`)) return Response.redirect(new URL(`${path}/${url.search}`, url).href, 307);
      const html = fileAt(`${path}.html`);
      if (html) return respond(request, path, html);
      return new Response("not found", { status: 404 });
    },
  };
}
