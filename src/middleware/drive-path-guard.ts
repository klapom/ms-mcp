/**
 * Drive path guard (H19a-F1b): per-persona OneDrive path lock, enforced at the
 * Graph HTTP layer.
 *
 * Why here and not in each tool: ~20 tools reach OneDrive — by `path`, by
 * `file_id`/`folder_id`, via `$batch`, via upload sessions, Excel workbooks,
 * delta, mail-attachment-to-drive. Every one of them ends in a Graph request,
 * and this middleware sees every Graph request (it is the OUTERMOST middleware,
 * ahead of caching/coalescing, so a response cached for persona A can never be
 * served to persona B). A tool added later is covered without further work.
 *
 * Active only for a persona whose scope has `driveAllow` and/or `driveDeny`;
 * otherwise (no identity / operator / no restriction) it is a pure pass-through.
 *
 * For a restricted persona it is FAIL-CLOSED:
 *  - a drive URL it cannot classify (shares, other drives, special folders,
 *    unknown item actions, insights, `/search/query` over files, …) → 403;
 *  - an item addressed by id is resolved to its path through Graph first
 *    (parentReference.path + name); unresolvable (remote/shared item, no path,
 *    Graph error) → 403;
 *  - move/copy/rename/create-folder check the DESTINATION too;
 *  - collection responses (children, search, recent) are filtered, items whose
 *    path cannot be determined are dropped;
 *  - actions on a whole subtree (copy, move, delete, share, delta) are refused
 *    when a deny prefix lies inside it.
 *
 * Logging: persona + "denied" + HTTP method only — never a path or file name.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Client, Context, Middleware } from "@microsoft/microsoft-graph-client";
import {
  DrivePolicy,
  joinName,
  lenientPercentDecode,
  type PathVariants,
  parseDrivePath,
} from "../auth/drive-path-policy.js";
import { OPERATOR_PERSONA_KEY } from "../auth/http-auth-middleware.js";
import { getPersonaScope } from "../auth/persona-scopes.js";
import { getCallerIdentity } from "../auth/request-identity.js";
import { AuthError } from "../utils/errors.js";
import { encodeGraphId } from "../utils/graph-id.js";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("middleware:drive-path-guard");

const GRAPH_HOST = "graph.microsoft.com";
/** Max by-id path resolutions spent filtering one collection response. */
const MAX_FILTER_RESOLUTIONS = 50;
/** Max `$batch` sub-requests inspected (Graph's own limit is 20). */
const MAX_BATCH_REQUESTS = 20;

/** Requests issued by the guard itself (path resolution) skip the guard. */
const bypassStore = new AsyncLocalStorage<true>();

// ---------------------------------------------------------------------------
// URL classification
// ---------------------------------------------------------------------------

type Ref =
  | { kind: "root" }
  | { kind: "path"; variants: PathVariants }
  | { kind: "id"; id: string; rel?: PathVariants }
  | { kind: "drive" };

interface DriveTarget {
  kind: "drive";
  /** `/me/drive` or `/users/<x>/drive` exactly as in the URL. */
  base: string;
  ref: Ref;
  /** `""` (the item itself), `children`, `content`, `copy`, `search`, `recent`, … */
  action: string;
}

type Classified =
  | { kind: "passthrough" }
  | { kind: "deny" }
  | { kind: "batch" }
  | { kind: "searchQuery" }
  | DriveTarget;

/** Item actions we understand. Anything else on a drive item is refused. */
const KNOWN_ACTIONS = new Set([
  "children",
  "content",
  "copy",
  "createuploadsession",
  "createlink",
  "delta",
  "workbook",
  "preview",
  "thumbnails",
  "versions",
]);

/** Subtree-wide actions: the whole subtree must be reachable. */
const SUBTREE_ACTIONS = new Set(["copy", "createlink", "delta"]);

const DRIVE_BASE = /^(\/(?:me|users\/[^/]+)\/drive)(?=\/|$)/iu;
/** Anything below that reaches drive content by another route → refuse outright. */
const FORBIDDEN_DRIVE_ROUTES: RegExp[] = [
  /^\/(?:me|users\/[^/]+)\/drives(?=\/|$)/iu,
  /^\/drives?(?=\/|$)/iu,
  /^\/shares(?=\/|$)/iu,
  /^\/groups\/[^/]+\/drives?(?=\/|$)/iu,
  /^\/sites\/[^/]+\/(?:drives?|lists\/[^/]+\/drive)(?=\/|$)/iu,
  /^\/(?:me|users\/[^/]+)\/insights(?=\/|$)/iu,
];

function stripToGraphPath(rawUrl: string): string | null {
  let rest = rawUrl;
  const origin = /^https?:\/\/([^/?#]+)/iu.exec(rest);
  if (origin) {
    const host = (origin[1] ?? "").toLowerCase();
    if (host !== GRAPH_HOST) return null; // not Graph: not ours to judge
    rest = rest.slice(origin[0].length);
  }
  const cut = rest.search(/[?#]/u);
  if (cut >= 0) rest = rest.slice(0, cut);
  rest = rest.replace(/^\/(?:v1\.0|beta)(?=\/|$)/iu, "");
  return rest.startsWith("/") ? rest : `/${rest}`;
}

function classifyAction(rest: string): string | null {
  // rest starts after the item reference, e.g. "", "/children", "/workbook/tables"
  if (rest === "" || rest === "/") return "";
  // Strict: no `/` and no stray quote inside the query, so nothing can be smuggled
  // behind the closing `')` (the tool splices the raw query into this URL).
  if (/^\/search\(q='(?:[^'/]|'')*'\)$/iu.test(rest)) return "search";
  const m = /^\/([^/]+)(\/.*)?$/u.exec(rest);
  if (!m) return null;
  const head = (m[1] ?? "").toLowerCase();
  const sub = m[2] ?? "";
  if (head === "workbook") return "workbook"; // sub-path is workbook-internal
  if (head === "delta" || (head.startsWith("delta(") && head.endsWith(")"))) {
    return sub === "" ? "delta" : null;
  }
  if (KNOWN_ACTIONS.has(head)) return sub === "" ? head : null;
  return null;
}

/** True when any (decoded) layer of `value` has a `.`/`..`-like segment. */
function hasDotSegment(value: string): boolean {
  let current = value;
  for (let round = 0; round <= 3; round++) {
    for (const seg of current.split("/")) {
      if (seg !== "" && seg.replace(/[ .]+$/u, "") === "") return true;
    }
    const next = lenientPercentDecode(current);
    if (next === current) return false;
    current = next;
  }
  return true; // more layers than we follow
}

/** Parses everything after `<base>`; `null` = not understood (caller denies). */
function classifyAfterBase(rest: string): { ref: Ref; action: string } | null {
  // Dot-segments anywhere (also encoded) would be collapsed by the HTTP layer and
  // re-address the request after we classified it.
  if (hasDotSegment(rest)) return null;
  if (rest === "" || rest === "/") return { ref: { kind: "drive" }, action: "" };

  if (/^\/recent(?:\(\))?$/iu.test(rest)) return { ref: { kind: "drive" }, action: "recent" };

  // /root, /root/<action>, /root:/<path>:/<action>, /root:/<path>
  if (/^\/root(?=\/|:|$)/iu.test(rest)) {
    const afterRoot = rest.slice("/root".length);
    if (afterRoot.startsWith(":")) {
      const m = /^:(\/[^:]*)(?::(\/.*)?)?$/u.exec(afterRoot);
      if (!m) return null;
      const variants = parseDrivePath(m[1] ?? "", true);
      const action = classifyAction(m[2] ?? "");
      if (variants === null || action === null) return null;
      return { ref: { kind: "path", variants }, action };
    }
    const action = classifyAction(afterRoot);
    if (action === null) return null;
    return { ref: { kind: "root" }, action };
  }

  // /items/<id>, /items/<id>/<action>, /items/<id>:/<rel>:/<action>
  const im = /^\/items\/([^/:]+)(.*)$/iu.exec(rest);
  if (im) {
    const id = lenientPercentDecode(im[1] ?? "");
    if (id === "" || id.includes("/")) return null;
    const tail = im[2] ?? "";
    if (tail.startsWith(":")) {
      const m = /^:(\/[^:]*)(?::(\/.*)?)?$/u.exec(tail);
      if (!m) return null;
      const rel = parseDrivePath(m[1] ?? "", true);
      const action = classifyAction(m[2] ?? "");
      if (rel === null || action === null) return null;
      return { ref: { kind: "id", id, rel }, action };
    }
    const action = classifyAction(tail);
    if (action === null) return null;
    return { ref: { kind: "id", id }, action };
  }

  return null;
}

function classifyUrl(rawUrl: string): Classified {
  const path = stripToGraphPath(rawUrl);
  if (path === null) return { kind: "passthrough" };
  if (/^\/\$batch\/?$/iu.test(path)) return { kind: "batch" };
  if (/^\/search\/query\/?$/iu.test(path)) return { kind: "searchQuery" };
  const baseMatch = DRIVE_BASE.exec(path);
  if (baseMatch) {
    const parsed = classifyAfterBase(path.slice(baseMatch[0].length));
    if (parsed === null) return { kind: "deny" };
    return { kind: "drive", base: baseMatch[1] ?? "", ...parsed };
  }
  if (FORBIDDEN_DRIVE_ROUTES.some((re) => re.test(path))) return { kind: "deny" };
  return { kind: "passthrough" };
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

interface RequestView {
  method: string;
  url: string;
  /** Parsed JSON body; `undefined` when there is none. */
  body: unknown;
  /** True when a body exists but could not be read as JSON. */
  bodyUnreadable: boolean;
}

interface FilterPlan {
  base: string;
  /** Known parent folder (children listing): item path = folder + name. */
  folder?: PathVariants;
}

type JsonFetcher = (url: string) => Promise<unknown>;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class DrivePathGuardMiddleware implements Middleware {
  private nextMiddleware?: Middleware;
  private fetchJson?: JsonFetcher;
  private readonly policies = new WeakMap<object, DrivePolicy>();

  setNext(next: Middleware): void {
    this.nextMiddleware = next;
  }

  /** Gives the guard a client for by-id path resolution (bypasses itself). */
  attachClient(client: Client): void {
    this.fetchJson = (url) =>
      bypassStore.run(true, () =>
        client
          .api(url)
          .select("id,name,parentReference,root,remoteItem")
          .header("Cache-Control", "no-cache")
          .get(),
      );
  }

  /** Test seam: a custom resolver fetcher. */
  setFetcher(fetcher: JsonFetcher): void {
    this.fetchJson = fetcher;
  }

  async execute(context: Context): Promise<void> {
    const next = this.nextMiddleware;
    const identity = getCallerIdentity();
    const personaKey = identity?.personaKey ?? null;
    if (
      identity === undefined ||
      identity.personaKey === OPERATOR_PERSONA_KEY ||
      bypassStore.getStore() === true
    ) {
      if (next) await next.execute(context);
      return;
    }
    const policy = this.policyFor(personaKey);
    if (policy === "fail-closed") this.deny(personaKey, context);
    if (policy === null) {
      if (next) await next.execute(context);
      return;
    }

    const view = readRequest(context);
    const plan = await this.authorize(policy, view, personaKey, context);

    if (plan?.augment === true && typeof context.request === "string") {
      context.request = augmentSelect(view.url);
    }
    if (next) await next.execute(context);
    if (plan?.filter !== undefined) {
      await this.filterResponse(policy, context, plan.filter);
    }
  }

  // -- policy lookup ----------------------------------------------------------

  private policyFor(personaKey: string | null): DrivePolicy | null | "fail-closed" {
    const scope = getPersonaScope(personaKey);
    if (scope === null) return null; // unknown persona: the capability gate denies it
    if (scope.driveAllow === undefined && scope.driveDeny === undefined) return null;
    let policy = this.policies.get(scope);
    if (policy === undefined) {
      try {
        policy = new DrivePolicy({ driveAllow: scope.driveAllow, driveDeny: scope.driveDeny });
      } catch {
        return "fail-closed"; // malformed prefix in a table that bypassed the loader
      }
      this.policies.set(scope, policy);
    }
    return policy.restricts ? policy : null;
  }

  private deny(personaKey: string | null, context: Context): never {
    logger.warn(
      { persona: personaKey, method: methodOf(context), event: "drive_path_denied" },
      "drive path access denied",
    );
    throw new AuthError(
      `persona '${personaKey}' may not access this OneDrive location (drive path scope).`,
      403,
    );
  }

  // -- authorization ------------------------------------------------------------

  private async authorize(
    policy: DrivePolicy,
    view: RequestView,
    personaKey: string | null,
    context: Context,
  ): Promise<{ filter?: FilterPlan; augment?: boolean } | undefined> {
    try {
      return await this.authorizeInner(policy, view);
    } catch (err) {
      if (err instanceof DeniedSignal) this.deny(personaKey, context);
      throw err;
    }
  }

  private async authorizeInner(
    policy: DrivePolicy,
    view: RequestView,
  ): Promise<{ filter?: FilterPlan; augment?: boolean } | undefined> {
    const target = classifyUrl(view.url);
    switch (target.kind) {
      case "passthrough":
        return undefined;
      case "deny":
        throw new DeniedSignal();
      case "searchQuery":
        return this.authorizeSearchQuery(view);
      case "batch":
        await this.authorizeBatch(policy, view);
        return undefined;
      case "drive":
        return this.authorizeDrive(policy, target, view);
    }
  }

  /** `/search/query` is allowed only when it asks for no file-ish entity type. */
  private authorizeSearchQuery(view: RequestView): undefined {
    if (view.bodyUnreadable || !isObject(view.body) || !Array.isArray(view.body.requests)) {
      throw new DeniedSignal();
    }
    for (const r of view.body.requests) {
      if (!isObject(r) || !Array.isArray(r.entityTypes)) throw new DeniedSignal();
      for (const t of r.entityTypes) {
        if (typeof t !== "string") throw new DeniedSignal();
        const lower = t.toLowerCase();
        if (["driveitem", "drive", "site", "list", "listitem"].includes(lower)) {
          throw new DeniedSignal();
        }
      }
    }
    return undefined;
  }

  private async authorizeBatch(policy: DrivePolicy, view: RequestView): Promise<void> {
    if (view.bodyUnreadable || !isObject(view.body) || !Array.isArray(view.body.requests)) {
      throw new DeniedSignal();
    }
    if (view.body.requests.length > MAX_BATCH_REQUESTS) throw new DeniedSignal();
    for (const sub of view.body.requests) {
      if (!isObject(sub) || typeof sub.url !== "string") throw new DeniedSignal();
      const method = typeof sub.method === "string" ? sub.method.toUpperCase() : "GET";
      const subView: RequestView = {
        method,
        url: sub.url,
        body: sub.body,
        bodyUnreadable: false,
      };
      const target = classifyUrl(subView.url);
      if (target.kind === "batch") throw new DeniedSignal(); // no nesting
      // Collection filtering cannot be applied inside a batch response: only
      // allow what needs no filtering.
      const plan = await this.authorizeInner(policy, subView);
      if (plan?.filter !== undefined) throw new DeniedSignal();
    }
  }

  private async authorizeDrive(
    policy: DrivePolicy,
    target: DriveTarget,
    view: RequestView,
  ): Promise<{ filter?: FilterPlan; augment?: boolean } | undefined> {
    const { base, ref, action } = target;

    // Drive-level metadata (quota etc.): no file names.
    if (ref.kind === "drive" && action === "") {
      if (view.method !== "GET") throw new DeniedSignal();
      return undefined;
    }

    // Recently used files: filter the answer, nothing to check up front.
    if (action === "recent") {
      if (view.method !== "GET") throw new DeniedSignal();
      return { filter: { base }, augment: true };
    }

    const itemPath = await this.resolveRef(base, ref);
    const method = view.method;

    if (action === "children") {
      if (method === "GET") {
        if (!policy.canAccessItem(itemPath)) throw new DeniedSignal();
        return { filter: { base, folder: itemPath }, augment: true };
      }
      if (method === "POST") {
        // create folder / create item in this folder
        if (!policy.canAccessItem(itemPath)) throw new DeniedSignal();
        const name = bodyName(view);
        const created = joinName(itemPath, name);
        if (created === null || !policy.canAccessItem(created)) throw new DeniedSignal();
        return undefined;
      }
      throw new DeniedSignal();
    }

    if (action === "search") {
      if (method !== "GET") throw new DeniedSignal();
      if (!policy.canAccessItem(itemPath)) throw new DeniedSignal();
      return { filter: { base }, augment: true };
    }

    if (action === "copy") {
      if (method === "GET") {
        if (!policy.canAccessSubtree(itemPath)) throw new DeniedSignal();
        return undefined;
      }
      if (method !== "POST") throw new DeniedSignal();
      if (!policy.canAccessSubtree(itemPath)) throw new DeniedSignal();
      await this.assertDestination(policy, base, itemPath, view);
      return undefined;
    }

    if (SUBTREE_ACTIONS.has(action)) {
      if (!policy.canAccessSubtree(itemPath)) throw new DeniedSignal();
      return undefined;
    }

    if (action !== "" && !KNOWN_ACTIONS.has(action)) throw new DeniedSignal();

    // The item itself ("" / content / createUploadSession / workbook / …).
    if (action === "" && (method === "DELETE" || method === "PATCH")) {
      if (!policy.canAccessSubtree(itemPath)) throw new DeniedSignal();
      if (method === "PATCH") await this.assertDestination(policy, base, itemPath, view);
      return undefined;
    }
    if (!policy.canAccessItem(itemPath)) throw new DeniedSignal();
    return undefined;
  }

  /**
   * Move/copy/rename destination check: the new location of the item
   * (`parentReference` and/or `name` of the body) must itself be reachable.
   */
  private async assertDestination(
    policy: DrivePolicy,
    base: string,
    source: PathVariants,
    view: RequestView,
  ): Promise<void> {
    if (view.bodyUnreadable) throw new DeniedSignal();
    const body = view.body;
    if (body === undefined) {
      if (view.method === "PATCH") return; // no relocation/rename requested
      throw new DeniedSignal();
    }
    if (!isObject(body)) throw new DeniedSignal();

    const sourceName = source.map((v) => v[v.length - 1]);
    let parent: PathVariants | undefined;
    const pr = body.parentReference;
    if (pr !== undefined && pr !== null) {
      if (!isObject(pr)) throw new DeniedSignal();
      // A different drive cannot be judged by a drive-relative path: refuse.
      if (pr.driveId !== undefined && pr.driveId !== null) throw new DeniedSignal();
      if (typeof pr.id === "string" && pr.id !== "") {
        parent = await this.resolveRef(base, { kind: "id", id: pr.id });
      } else if (typeof pr.path === "string" && pr.path !== "") {
        const p = parentRefPath(pr.path);
        if (p === null) throw new DeniedSignal();
        parent = p;
      } else {
        throw new DeniedSignal();
      }
    }
    if (parent === undefined && typeof body.name !== "string") {
      if (view.method === "PATCH") return;
    }
    // New location = destination parent (or the current parent) + new/old name.
    const newParent: PathVariants =
      parent ?? source.map((v) => v.slice(0, Math.max(0, v.length - 1)));
    let target: PathVariants | null;
    if (typeof body.name === "string") {
      target = joinName(newParent, body.name);
    } else {
      const oldName = sourceName[0];
      target = oldName === undefined ? null : newParent.map((v) => [...v, oldName]);
    }
    if (parent !== undefined && !policy.canAccessItem(parent)) throw new DeniedSignal();
    if (target === null || !policy.canAccessItem(target)) throw new DeniedSignal();
  }

  /** Resolves a reference to a path (variants). Throws DeniedSignal when it cannot. */
  private async resolveRef(base: string, ref: Ref): Promise<PathVariants> {
    switch (ref.kind) {
      case "root":
        return [[]];
      case "path":
        return ref.variants;
      case "drive":
        throw new DeniedSignal();
      case "id": {
        if (ref.id.toLowerCase() === "root" && ref.rel === undefined) return [[]];
        const resolved = await this.resolveId(base, ref.id);
        if (resolved === null) throw new DeniedSignal();
        if (ref.rel === undefined) return [resolved];
        return ref.rel.map((r) => [...resolved, ...r]);
      }
    }
  }

  private async resolveId(base: string, id: string): Promise<readonly string[] | null> {
    const fetcher = this.fetchJson;
    if (fetcher === undefined) return null;
    let item: unknown;
    try {
      item = await fetcher(`${base}/items/${encodeGraphId(id)}`);
    } catch {
      return null;
    }
    return pathOfItem(item);
  }

  // -- response filtering -------------------------------------------------------

  private async filterResponse(
    policy: DrivePolicy,
    context: Context,
    plan: FilterPlan,
  ): Promise<void> {
    const response = context.response;
    if (response === undefined || !response.ok) return;
    const contentType = response.headers.get("content-type") ?? "";
    if (!/json/iu.test(contentType)) return;

    let json: unknown;
    try {
      json = await response.clone().json();
    } catch {
      return;
    }
    if (!isObject(json) || !Array.isArray(json.value)) return;

    let budget = MAX_FILTER_RESOLUTIONS;
    const kept: unknown[] = [];
    for (const item of json.value) {
      let variants: PathVariants | null = null;
      if (isObject(item)) {
        if (isObject(item.remoteItem)) {
          variants = null;
        } else if (plan.folder !== undefined && typeof item.name === "string") {
          variants = joinName(plan.folder, item.name);
        } else {
          const p = pathOfItem(item);
          if (p !== null) {
            variants = [p];
          } else if (typeof item.id === "string" && budget > 0) {
            budget -= 1;
            const resolved = await this.resolveId(plan.base, item.id);
            variants = resolved === null ? null : [resolved];
          }
        }
      }
      if (variants !== null && policy.canAccessItem(variants)) kept.push(item);
    }

    const filtered = { ...json, value: kept };
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    context.response = new Response(JSON.stringify(filtered), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/** Internal control-flow signal; converted to a 403 `AuthError` at the boundary. */
class DeniedSignal extends Error {}

function methodOf(context: Context): string {
  if (typeof context.request !== "string") return context.request.method.toUpperCase();
  return (context.options?.method ?? "GET").toUpperCase();
}

function readRequest(context: Context): RequestView {
  const url = typeof context.request === "string" ? context.request : context.request.url;
  const method = methodOf(context);
  const rawBody: unknown = context.options?.body;
  if (rawBody === undefined || rawBody === null) {
    return { method, url, body: undefined, bodyUnreadable: false };
  }
  if (typeof rawBody === "string") {
    try {
      return { method, url, body: JSON.parse(rawBody), bodyUnreadable: false };
    } catch {
      return { method, url, body: undefined, bodyUnreadable: true };
    }
  }
  // Binary upload content (Buffer/stream): not JSON, never needed for a decision.
  return { method, url, body: undefined, bodyUnreadable: true };
}

function bodyName(view: RequestView): string {
  if (view.bodyUnreadable || !isObject(view.body) || typeof view.body.name !== "string") {
    throw new DeniedSignal();
  }
  return view.body.name;
}

/** `/drive/root:/a/b` (or `/drives/<id>/root:/a/b`) → segments of `a/b`. */
function parentRefPath(raw: string): PathVariants | null {
  const m = /^\/drives?(?:\/[^/]+)?\/root:(.*)$/iu.exec(raw);
  if (!m) return null;
  return parseDrivePath(m[1] ?? "", true);
}

/**
 * Path of a drive item from its own fields: `parentReference.path` + `name`.
 * The drive root has `root` set and no parent path. `null` = cannot tell.
 */
function pathOfItem(item: unknown): readonly string[] | null {
  if (!isObject(item)) return null;
  if (isObject(item.remoteItem)) return null;
  if (isObject(item.root)) return [];
  const pr = item.parentReference;
  if (!isObject(pr) || typeof pr.path !== "string" || typeof item.name !== "string") return null;
  const parent = parentRefPath(pr.path);
  if (parent === null) return null;
  const joined = joinName(parent, item.name);
  // parentReference.path is a single reading, but parseDrivePath(wire) may yield
  // several layers: the item path must be unambiguous.
  if (joined === null || joined.length !== 1) return null;
  return joined[0] ?? null;
}

/** Makes sure `$select` (when present) carries what path filtering needs. */
function augmentSelect(url: string): string {
  const m = /([?&])(\$select|%24select)=([^&#]*)/iu.exec(url);
  if (!m) return url;
  const have = lenientPercentDecode(m[3] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase());
  const need = ["id", "name", "parentreference", "remoteitem"].filter((n) => !have.includes(n));
  if (need.length === 0) return url;
  const extra = ["id", "name", "parentReference", "remoteItem"].filter((n) =>
    need.includes(n.toLowerCase()),
  );
  const replaced = `${m[1]}${m[2]}=${m[3]},${extra.join(",")}`;
  return url.replace(m[0], () => replaced);
}

/**
 * True when the current caller is a persona whose scope restricts the drive
 * (`driveAllow`/`driveDeny`). Tools use it to avoid asking for what the guard
 * would refuse (e.g. `search_all` drops the file entity type).
 */
export function isDriveRestrictedCaller(): boolean {
  const identity = getCallerIdentity();
  if (identity === undefined || identity.personaKey === OPERATOR_PERSONA_KEY) return false;
  const scope = getPersonaScope(identity.personaKey);
  if (scope === null) return false;
  return scope.driveAllow !== undefined || (scope.driveDeny?.length ?? 0) > 0;
}

/**
 * The caller's `driveAllow` prefixes (slash-trimmed, as configured) when its
 * scope has an allow-list, else `null`. `search_files` searches each allowed
 * folder instead of the whole drive — a whole-drive search would be filtered
 * down to almost nothing after the page size cut.
 */
export function getDriveAllowRoots(): string[] | null {
  const identity = getCallerIdentity();
  if (identity === undefined || identity.personaKey === OPERATOR_PERSONA_KEY) return null;
  const scope = getPersonaScope(identity.personaKey);
  if (scope?.driveAllow === undefined) return null;
  return scope.driveAllow.map((p) => p.replace(/^\/+/u, "").replace(/\/+$/u, ""));
}
