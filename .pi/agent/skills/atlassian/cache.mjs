import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR_MODE = 0o700, FILE_MODE = 0o600, MAX_FILE_BYTES = 256 * 1024, MAX_STRING_BYTES = 8 * 1024;
const LOCK_RETRY_MS = 25, LOCK_TIMEOUT_MS = 2000, LOCK_STALE_MS = 10_000, DAY_MS = 24 * 60 * 60 * 1000;
const CLOUD_RE = /^[a-zA-Z0-9._-]{1,128}$/, SCOPE_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_KEYS = new Set(["access_token", "refresh_token", "api_token", "authorization", "cookie", "storage", "atlas_doc_format"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
export const TOOLS_TTL_MS = DAY_MS, SITES_TTL_MS = 7 * DAY_MS;

export const cacheRoot = () => process.env.ATLASSIAN_CACHE_DIR?.trim()
  ? path.resolve(process.env.ATLASSIAN_CACHE_DIR.trim())
  : path.resolve(process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent"), "atlassian-cache");
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const parseTime = (v) => (typeof v === "number" ? (Number.isFinite(v) ? v : NaN) : typeof v === "string" ? Date.parse(v) : NaN);
const validateId = (v, re, label) => { if (typeof v !== "string" || v === "." || v === ".." || !re.test(v)) throw new Error(`Invalid ${label}: ${JSON.stringify(v)}`); return v; };
const keyCtx = (kp) => [kp !== undefined ? parseKeyPath(kp) : undefined, kp !== undefined ? { key: kp } : {}];

function safePath(root, ...parts) {
  const base = path.resolve(root), target = path.resolve(base, ...parts);
  if (!target.startsWith(base + path.sep)) throw new Error("Cache path escapes cache root");
  return target;
}
function ensureDir(dir, root) {
  const base = path.resolve(root), target = path.resolve(dir);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error("Cache directory escapes cache root");
  fs.mkdirSync(target, { recursive: true, mode: DIR_MODE });
  for (let c = target; c === base || c.startsWith(base + path.sep); c = path.dirname(c)) { try { fs.chmodSync(c, DIR_MODE); } catch {} if (c === base) break; }
}
const pruneEmptyParents = (filePath, root) => {
  for (let base = path.resolve(root), d = path.dirname(filePath); d.startsWith(base + path.sep); d = path.dirname(d)) { try { if (fs.readdirSync(d).length) break; fs.rmdirSync(d); } catch { break; } }
};
function writeJsonAtomic(filePath, data, root) {
  ensureDir(path.dirname(filePath), root);
  const text = `${JSON.stringify(data, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw new Error(`Cache file exceeds ${MAX_FILE_BYTES} byte limit`);
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try { fs.writeFileSync(tmp, text, { mode: FILE_MODE, flag: "wx" }); fs.chmodSync(tmp, FILE_MODE); fs.renameSync(tmp, filePath); }
  catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
}
function withLock(filePath, root, fn) {
  ensureDir(path.dirname(filePath), root);
  const lockPath = `${filePath}.lock`, deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", FILE_MODE);
      try { fs.writeFileSync(fd, `${process.pid}\n`); } finally { fs.closeSync(fd); }
      try { return fn(); } finally { try { fs.unlinkSync(lockPath); } catch {} }
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try { if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) { try { fs.unlinkSync(lockPath); } catch {} continue; } } catch (e) { if (e.code === "ENOENT") continue; }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for cache lock: ${path.basename(filePath)}`);
      Atomics.wait(SLEEP_BUF, 0, 0, LOCK_RETRY_MS);
    }
  }
}

function parseKeyPath(keyPath) {
  if (typeof keyPath !== "string" || !keyPath) throw new Error("Cache --key must be a non-empty dot path");
  const parts = keyPath.split(".");
  for (const seg of parts) if (!seg || PROTO_KEYS.has(seg)) throw new Error(`Invalid --key segment: ${JSON.stringify(seg)}`);
  return parts;
}
function validateValue(value, loc = "") {
  if (typeof value === "string") { if (Buffer.byteLength(value, "utf8") > MAX_STRING_BYTES) throw new Error(`Cache string exceeds ${MAX_STRING_BYTES} byte limit${loc ? ` at ${loc}` : ""}`); return; }
  if (Array.isArray(value)) { value.forEach((item, i) => validateValue(item, `${loc}[${i}]`)); return; }
  if (!isObj(value)) return;
  for (const [k, v] of Object.entries(value)) {
    if (PROTO_KEYS.has(k)) throw new Error(`Forbidden key: ${k}`);
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) throw new Error(`Forbidden cache key ${JSON.stringify(k)}`);
    validateValue(v, loc ? `${loc}.${k}` : k);
  }
}
function deepMerge(base, overlay) {
  if (!isObj(base) || !isObj(overlay)) return overlay;
  const out = { ...base };
  for (const [k, v] of Object.entries(overlay)) {
    if (PROTO_KEYS.has(k)) throw new Error(`Forbidden key: ${k}`);
    out[k] = isObj(out[k]) && isObj(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}
function getByPath(obj, segs) {
  let cur = obj;
  for (const s of segs) { if (!isObj(cur) || !Object.hasOwn(cur, s)) return { found: false }; cur = cur[s]; }
  return { found: true, value: cur };
}
function setByPath(base, segs, value, merge) {
  const out = { ...base }; let cur = out;
  for (const s of segs.slice(0, -1)) {
    if (!Object.hasOwn(cur, s) || cur[s] === undefined) cur[s] = {};
    else if (!isObj(cur[s])) throw new Error(`Cannot set "${segs.join(".")}": "${s}" is not an object`);
    else cur[s] = { ...cur[s] };
    cur = cur[s];
  }
  const last = segs.at(-1);
  cur[last] = merge && isObj(cur[last]) && isObj(value) ? deepMerge(cur[last], value) : value;
  return out;
}
function deleteByPath(obj, segs) {
  let cur = obj;
  for (const s of segs.slice(0, -1)) { if (!isObj(cur) || !Object.hasOwn(cur, s)) return false; cur = cur[s]; }
  if (!isObj(cur) || !Object.hasOwn(cur, segs.at(-1))) return false;
  delete cur[segs.at(-1)];
  return true;
}

export function computeStaleness(kind, data, now = Date.now()) {
  const reasons = [], details = {};
  if (kind === "global") {
    for (const [f, ttl, flag, msg] of [["tools", TOOLS_TTL_MS, "toolsStale", "tools stale (>24h)"], ["sites", SITES_TTL_MS, "sitesStale", "sites stale (>7d)"]]) {
      if (!isObj(data[f])) continue;
      const ts = parseTime(data[f].fetchedAt ?? data[f].fetched_at);
      if ((details[flag] = !Number.isFinite(ts) || now - ts > ttl)) reasons.push(msg);
    }
  } else if (kind === "jira" && isObj(data.sprints)) {
    const active = Array.isArray(data.sprints.active) ? data.sprints.active : [];
    const expired = active.some((s) => { const t = parseTime(s?.end_date ?? s?.endDate); return Number.isFinite(t) && t <= now; });
    const fetched = parseTime(data.sprints.fetched_at ?? data.sprints.fetchedAt), emptyOld = !active.length && Number.isFinite(fetched) && now - fetched > DAY_MS;
    if ((details.sprintsStale = expired || emptyOld)) reasons.push(expired ? "active sprint end_date passed" : "no active sprint and fetchedAt >24h");
  } else if (kind === "confluence") {
    const stalePages = Object.entries(isObj(data.pages) ? data.pages : {}).filter(([, p]) => isObj(p) && (p.cachedAt !== undefined || p.cached_at !== undefined) && !((t) => Number.isFinite(t) && now - t <= DAY_MS)(parseTime(p.cachedAt ?? p.cached_at))).map(([id]) => id);
    details.stalePages = stalePages;
    if (stalePages.length) reasons.push(`${stalePages.length} confluence page(s) stale (>24h)`);
  }
  return { stale: reasons.length > 0, ...details, reasons };
}
export const formatAge = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};

export function readConfig(root = cacheRoot()) {
  const file = safePath(root, "config.json");
  if (!fs.existsSync(file)) return { enabled: true };
  try {
    const p = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isObj(p) || typeof p.enabled !== "boolean") throw new Error("invalid config shape");
    return { enabled: p.enabled, ...(typeof p.updatedAt === "string" ? { updatedAt: p.updatedAt } : {}) };
  } catch (error) { console.error(`atlassian-cache: corrupt config.json (${error.message}); defaulting to enabled`); return { enabled: true }; }
}
export function writeConfig(enabled, root = cacheRoot()) {
  const next = { enabled: Boolean(enabled), updatedAt: new Date().toISOString() };
  writeJsonAtomic(safePath(root, "config.json"), next, root);
  return next;
}
export function listCloudIds(root = cacheRoot()) {
  const dir = safePath(root, "sites");
  if (!fs.existsSync(dir)) return [];
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== "." && e.name !== ".." && CLOUD_RE.test(e.name)).map((e) => e.name).sort(); } catch { return []; }
}
function resolveTarget(root, target) {
  if (target.kind === "global") return { filePath: safePath(root, "global.json"), rel: "global.json", meta: { scope: "global" } };
  let cloudId = target.cloudId;
  if (cloudId !== undefined) validateId(cloudId, CLOUD_RE, "cloudId");
  else {
    const clouds = listCloudIds(root);
    if (clouds.length === 1) cloudId = clouds[0];
    else throw new Error(clouds.length ? `Multiple cached sites found (${clouds.join(", ")}). Pass --cloud <cloudId>.` : "No cached sites found. Pass --cloud <cloudId>.");
  }
  if (target.kind === "shared") return { filePath: safePath(root, "sites", cloudId, "shared.json"), rel: `sites/${cloudId}/shared.json`, meta: { scope: "shared", cloudId } };
  const key = validateId(target.key, SCOPE_RE, target.kind === "jira" ? "project key" : "space key");
  return { filePath: safePath(root, "sites", cloudId, target.kind, `${key}.json`), rel: `sites/${cloudId}/${target.kind}/${key}.json`, meta: { scope: target.kind, cloudId, [target.kind === "jira" ? "project" : "space"]: key } };
}
function readJsonSafe(filePath, rel) {
  if (!fs.existsSync(filePath)) return { exists: false };
  try { const data = JSON.parse(fs.readFileSync(filePath, "utf8")); if (!isObj(data)) throw new Error("root must be a JSON object"); return { exists: true, data }; }
  catch (error) { console.error(`atlassian-cache: corrupt ${rel} (${error.message})`); return { exists: true, corrupt: true }; }
}
function readJsonStrict(filePath, rel, hint) {
  try { const data = JSON.parse(fs.readFileSync(filePath, "utf8")); if (isObj(data)) return data; } catch {}
  throw new Error(`Corrupt cache file ${rel}: ${hint}`);
}

export const cacheStatus = (root = cacheRoot()) => ({ ...readConfig(root), root, sites: listCloudIds(root) });
export function cacheList(root = cacheRoot(), { cloudId } = {}) {
  if (!readConfig(root).enabled) return { enabled: false, entries: [] };
  const entries = [], inspect = (kind, filePath, rel, meta) => {
    if (!fs.existsSync(filePath)) return;
    const bytes = fs.statSync(filePath).size, read = readJsonSafe(filePath, rel);
    if (read.corrupt) return entries.push({ ...meta, path: rel, bytes, stale: false, corrupt: true });
    const st = computeStaleness(kind, read.data), updatedAt = read.data.updatedAt ?? read.data.updated_at;
    entries.push({ ...meta, path: rel, ...(updatedAt ? { updatedAt } : {}), bytes, stale: st.stale, ...(st.stale ? { staleDetails: st } : {}) });
  };
  if (cloudId !== undefined) validateId(cloudId, CLOUD_RE, "cloudId"); else inspect("global", safePath(root, "global.json"), "global.json", { scope: "global" });
  for (const cid of cloudId !== undefined ? [cloudId] : listCloudIds(root)) {
    inspect("shared", safePath(root, "sites", cid, "shared.json"), `sites/${cid}/shared.json`, { scope: "shared", cloudId: cid });
    for (const [kind, field] of [["jira", "project"], ["confluence", "space"]]) {
      const dir = safePath(root, "sites", cid, kind);
      if (!fs.existsSync(dir)) continue;
      for (const n of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
        const key = n.slice(0, -5);
        if (SCOPE_RE.test(key)) inspect(kind, safePath(root, "sites", cid, kind, n), `sites/${cid}/${kind}/${n}`, { scope: kind, cloudId: cid, [field]: key });
      }
    }
  }
  return { enabled: true, root, entries };
}
export function cacheGet(root, target, keyPath) {
  if (!readConfig(root).enabled) { console.error("atlassian-cache: cache is off; skipping read"); return { enabled: false, hit: false }; }
  const { filePath, rel, meta } = resolveTarget(root, target), [segs, keyOpt] = keyCtx(keyPath), read = readJsonSafe(filePath, rel);
  if (!read.exists || read.corrupt) return { enabled: true, hit: false, ...(read.corrupt ? { corrupt: true } : {}), ...meta, ...keyOpt };
  const st = computeStaleness(target.kind, read.data), updatedAt = read.data.updatedAt ?? read.data.updated_at;
  const found = segs ? getByPath(read.data, segs) : { found: true, value: read.data };
  if (!found.found) return { enabled: true, hit: false, ...meta, ...keyOpt };
  return { enabled: true, hit: true, ...meta, ...keyOpt, ...(updatedAt ? { updatedAt } : {}), stale: st.stale, staleDetails: st, data: found.value };
}
export function cacheSet(root, target, value, { keyPath, merge = false } = {}) {
  if (!readConfig(root).enabled) { console.error("atlassian-cache: cache is off; skipping write"); return { enabled: false, skipped: true }; }
  const { filePath, rel, meta } = resolveTarget(root, target), [segs, keyOpt] = keyCtx(keyPath);
  validateValue(value);
  if (!segs && !isObj(value)) throw new Error("Cache scope payload must be a JSON object");
  return withLock(filePath, root, () => {
    const base = (!segs && !merge) || !fs.existsSync(filePath) ? {} : readJsonStrict(filePath, rel, "delete it or overwrite without --merge");
    const next = !segs && !merge ? { ...value } : segs ? setByPath(base, segs, value, merge) : deepMerge(base, value);
    next.updatedAt = new Date().toISOString();
    validateValue(next);
    writeJsonAtomic(filePath, next, root);
    return { enabled: true, updated: true, ...meta, ...keyOpt, updatedAt: next.updatedAt };
  });
}
export function cacheDelete(root, target, keyPath) {
  const { filePath, rel, meta } = resolveTarget(root, target), [segs, keyOpt] = keyCtx(keyPath);
  if (!fs.existsSync(filePath)) return { deleted: false, ...meta, ...keyOpt };
  const result = withLock(filePath, root, () => {
    if (!segs) { fs.rmSync(filePath, { force: true }); return { deleted: true, ...meta }; }
    const parsed = readJsonStrict(filePath, rel, "delete it without --key"), removed = deleteByPath(parsed, segs);
    if (removed) { parsed.updatedAt = new Date().toISOString(); writeJsonAtomic(filePath, parsed, root); }
    return { deleted: removed, ...meta, ...keyOpt };
  });
  if (!segs && result.deleted) pruneEmptyParents(filePath, root);
  return result;
}
export function cacheClear(root, target) {
  if (target.kind === "all") {
    const targets = [safePath(root, "global.json"), safePath(root, "sites")].filter((p) => fs.existsSync(p));
    for (const p of targets) fs.rmSync(p, { recursive: true, force: true });
    return { cleared: targets.length > 0, scope: "all", removed: targets.length };
  }
  if (target.kind === "cloud") {
    const cloudId = validateId(target.cloudId, CLOUD_RE, "cloudId"), dir = safePath(root, "sites", cloudId), existed = fs.existsSync(dir);
    if (existed) { fs.rmSync(dir, { recursive: true, force: true }); pruneEmptyParents(dir, root); }
    return { cleared: existed, scope: "cloud", cloudId };
  }
  const { deleted, ...rest } = cacheDelete(root, target);
  return { cleared: deleted, ...rest };
}
export function readThroughGet(root, section, ttlMs) {
  const read = readJsonSafe(safePath(root, "global.json"), "global.json"), entry = read.exists && !read.corrupt ? read.data[section] : null;
  if (!isObj(entry) || !Object.hasOwn(entry, "data") || entry.data === undefined) return { hit: false };
  const ts = parseTime(entry.fetchedAt ?? entry.fetched_at), ageMs = Number.isFinite(ts) ? Date.now() - ts : Infinity;
  return ageMs <= ttlMs ? { hit: true, data: entry.data, ageMs: Math.max(0, ageMs) } : { hit: false };
}
export function readThroughSet(root, section, data) {
  const filePath = safePath(root, "global.json");
  try {
    validateValue(data);
    return withLock(filePath, root, () => {
      const read = readJsonSafe(filePath, "global.json"), now = new Date().toISOString();
      if (read.corrupt) return false;
      writeJsonAtomic(filePath, { ...(read.exists ? read.data : {}), [section]: { fetchedAt: now, data }, updatedAt: now }, root);
      return true;
    });
  } catch (error) { console.error(`atlassian-cache: skipped caching global.${section} (${error.message})`); return false; }
}
