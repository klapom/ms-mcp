/**
 * H19a-F1b / Akzeptanz A8: per-persona OneDrive path lock, end to end.
 *
 * Real tools -> real Graph client -> DrivePathGuardMiddleware -> MSW "Graph"
 * (an in-memory OneDrive tree). `immoexpert` has `driveAllow`, `ferdinand` has
 * `driveDeny`, `plain` has neither (must behave exactly as before).
 *
 * Every guard is deliberately violated once (counter-probe): the same call that
 * is refused for a restricted persona succeeds for `plain` / the operator.
 */

import { Client, HTTPMessageHandler } from "@microsoft/microsoft-graph-client";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { OPERATOR_PERSONA_KEY } from "../src/auth/http-auth-middleware.js";
import { pinUserId, withPersonaCapabilityGate } from "../src/auth/persona-pinning.js";
import { type PersonaScope, setLoadedPersonaScopes } from "../src/auth/persona-scopes.js";
import { runWithIdentity } from "../src/auth/request-identity.js";
import type { Config } from "../src/config.js";
import { DrivePathGuardMiddleware } from "../src/middleware/drive-path-guard.js";
import { ErrorMappingMiddleware } from "../src/middleware/error-mapping.js";
import { registerBatchFilesTools } from "../src/tools/batch-files.js";
import { registerDriveCopyTools } from "../src/tools/drive-copy.js";
import { registerDriveDownloadTools } from "../src/tools/drive-download.js";
import { registerDriveFolderTools } from "../src/tools/drive-folder.js";
import { registerDriveListTools } from "../src/tools/drive-list.js";
import { registerDriveMetadataTools } from "../src/tools/drive-metadata.js";
import { registerDriveMoveTools } from "../src/tools/drive-move.js";
import { registerDriveSearchTools } from "../src/tools/drive-search.js";
import { registerDriveShareTools } from "../src/tools/drive-share.js";
import { registerDriveUploadTools } from "../src/tools/drive-upload.js";
import { registerDriveUploadLargeTools } from "../src/tools/drive-upload-large.js";
import { registerExcelTools } from "../src/tools/excel.js";
import { registerFilesDeltaTools } from "../src/tools/files-delta.js";
import { registerSearchAllTools } from "../src/tools/search-all.js";
import type { ToolResult } from "../src/types/tools.js";
import { server as mswServer } from "./mocks/server.js";

const KLAUS = "klaus.pommer@pommerconsulting.de";
const IMMO = "immo@pommerconsulting.de";
const RECHNUNG = "rechnung@pommerconsulting.de";
const HAEUSER = ["99_Forth", "99_Herrieden", "99_Wolfratshausen", "99_Immobilien_alle"];
const FIRMA = "02. PommerITConsultingGmbH/03. Dokumente/Belege";

const testConfig = {
  limits: { maxItems: 100, maxBodyLength: 50000 },
  server: { logLevel: "silent", toolPreset: "full" },
  cache: { tokenCachePath: "/tmp/test-cache.json" },
} as unknown as Config;

function scope(extra: Partial<PersonaScope>, mailboxes = [KLAUS]): PersonaScope {
  return { mailboxes, sendAs: false, drive: "write", sites: [], ...extra };
}

// ---------------------------------------------------------------------------
// In-memory OneDrive behind MSW
// ---------------------------------------------------------------------------

interface FakeItem {
  id: string;
  name: string;
  parent: string | null; // id of parent; null = root
  folder?: boolean;
}

/** NFD "Küche" on purpose: Graph may hand out either normalization form. */
const KUECHE_NFD = "Küche";

const TREE: FakeItem[] = [
  { id: "F1", name: "99_Forth", parent: null, folder: true },
  { id: "F2", name: "Belege", parent: "F1", folder: true },
  { id: "F3", name: "2027", parent: "F2", folder: true },
  { id: "I1", name: "x.pdf", parent: "F3" },
  { id: "G1", name: "99_Forth2", parent: null, folder: true },
  { id: "G2", name: "x.pdf", parent: "G1" },
  { id: "C1", name: "02. PommerITConsultingGmbH", parent: null, folder: true },
  { id: "C2", name: "03. Dokumente", parent: "C1", folder: true },
  { id: "C3", name: "Belege", parent: "C2", folder: true },
  { id: "C4", name: "2027_01", parent: "C3", folder: true },
  { id: "C5", name: "rechnung.pdf", parent: "C4" },
  { id: "H1", name: "99_Herrieden", parent: null, folder: true },
  { id: "H2", name: KUECHE_NFD, parent: "H1", folder: true },
  { id: "H3", name: "plan.pdf", parent: "H2" },
  { id: "R1", name: "readme.txt", parent: null },
];

interface Call {
  method: string;
  /** as sent, before the fake maps /users/<x>/drive to /me/drive */
  raw?: string;
  path: string; // decoded
  body?: unknown;
}

let calls: Call[] = [];
/** Calls other than the guard's own by-id resolution GETs. */
const effective = () =>
  calls.filter((c) => !(c.method === "GET" && /\/items\/[^/]+$/u.test(c.path)));

function pathOf(item: FakeItem): string[] {
  const out: string[] = [];
  let cur: FakeItem | undefined = item;
  while (cur) {
    out.unshift(cur.name);
    cur = cur.parent === null ? undefined : TREE.find((t) => t.id === cur?.parent);
  }
  return out;
}

function toJson(item: FakeItem, withParent = true) {
  const parentSegs = pathOf(item).slice(0, -1);
  return {
    id: item.id,
    name: item.name,
    size: 10,
    webUrl: `https://x/${item.id}`,
    lastModifiedDateTime: "2027-01-01T00:00:00Z",
    ...(item.folder ? { folder: { childCount: 1 } } : { file: { mimeType: "application/pdf" } }),
    ...(withParent
      ? {
          parentReference: {
            // Graph percent-encodes this path
            path: `/drive/root:${parentSegs.length ? `/${parentSegs.map(encodeURIComponent).join("/")}` : ""}`,
          },
        }
      : {}),
  };
}

const norm = (s: string) => s.normalize("NFC").toLowerCase();

function findByPath(segs: string[]): FakeItem | undefined {
  return TREE.find((t) => {
    const p = pathOf(t);
    return p.length === segs.length && p.every((s, i) => norm(s) === norm(segs[i] ?? ""));
  });
}

function descendants(folder: FakeItem | null): FakeItem[] {
  const kids = TREE.filter((t) => t.parent === (folder?.id ?? null));
  return kids.flatMap((k) => [k, ...(k.folder ? descendants(k) : [])]);
}

function graphHandler(request: Request): Response {
  const url = new URL(request.url);
  // Persona calls address `/users/<owner>/drive` (user_id is pinned); same fake drive.
  const path = decodeURIComponent(url.pathname.replace(/^\/v1\.0/u, "")).replace(
    /^\/users\/[^/]+\/drive/u,
    "/me/drive",
  );
  const method = request.method;
  calls.push({ method, path, raw: url.pathname });
  const json = (b: unknown, status = 200) => HttpResponse.json(b as never, { status });

  let m: RegExpExecArray | null;
  if (path === "/$batch") return json({ responses: [] });
  m = /^\/me\/drive\/items\/([^/]+)$/u.exec(path);
  if (m) {
    const item = TREE.find((t) => t.id === m?.[1]);
    if (!item) return json({ error: { code: "itemNotFound", message: "nf" } }, 404);
    return json(toJson(item));
  }
  m = /^\/me\/drive\/items\/([^/]+)\/children$/u.exec(path);
  if (m) {
    return json({ value: TREE.filter((t) => t.parent === m?.[1]).map((i) => toJson(i)) });
  }
  if (path === "/me/drive/root/children") {
    return json({ value: TREE.filter((t) => t.parent === null).map((i) => toJson(i)) });
  }
  m = /^\/me\/drive\/root:(\/[^:]*):\/children$/u.exec(path);
  if (m) {
    const dir = findByPath((m[1] ?? "").split("/").filter(Boolean));
    if (!dir) return json({ error: { code: "itemNotFound", message: "nf" } }, 404);
    return json({ value: TREE.filter((t) => t.parent === dir.id).map((i) => toJson(i)) });
  }
  m = /^\/me\/drive\/root:(\/[^:]*):\/search\(q='(.*)'\)$/u.exec(path);
  if (m) {
    const dir = findByPath((m[1] ?? "").split("/").filter(Boolean));
    const q = (m[2] ?? "").toLowerCase();
    const hits = dir ? descendants(dir).filter((t) => t.name.toLowerCase().includes(q)) : [];
    return json({ value: hits.map((i) => toJson(i)) });
  }
  m = /^\/me\/drive\/root\/search\(q='(.*)'\)$/u.exec(path);
  if (m) {
    const q = (m[1] ?? "").toLowerCase();
    return json({
      value: descendants(null)
        .filter((t) => t.name.toLowerCase().includes(q))
        .map((i) => toJson(i)),
    });
  }
  if (path === "/me/drive/recent") {
    return json({ value: TREE.filter((t) => !t.folder).map((i) => toJson(i)) });
  }
  m = /^\/me\/drive\/root:(\/.*?):(\/content|\/createUploadSession)?$/u.exec(path);
  if (m) {
    const segs = (m[1] ?? "").split("/").filter(Boolean);
    if (m[2] === "/content" && method === "PUT") {
      return json({ id: "NEW", name: segs[segs.length - 1], webUrl: "https://x/new" }, 201);
    }
    if (m[2] === "/createUploadSession") {
      return json({ uploadUrl: "https://upload.example.invalid/s", expirationDateTime: "x" });
    }
    const item = findByPath(segs);
    if (!item) return json({ error: { code: "itemNotFound", message: "nf" } }, 404);
    if (m[2] === "/content") return new Response("hello", { status: 200 });
    return json(toJson(item));
  }
  m = /^\/me\/drive\/root:(\/[^:]*)$/u.exec(path);
  if (m) {
    const item = findByPath((m[1] ?? "").split("/").filter(Boolean));
    if (!item) return json({ error: { code: "itemNotFound", message: "nf" } }, 404);
    return json(toJson(item));
  }
  m = /^\/me\/drive\/items\/([^/]+)\/content$/u.exec(path);
  if (m) {
    return new Response("hello", { status: 200 });
  }
  if (/^\/me\/drive\/items\/([^/]+)\/copy$/u.test(path)) return new Response(null, { status: 202 });
  m = /^\/me\/drive\/items\/([^/]+)\/createLink$/u.exec(path);
  if (m) {
    return json({ link: { webUrl: "https://share/x" } }, 201);
  }
  m = /^\/me\/drive\/items\/([^/]+)\/delta$/u.exec(path);
  if (m) {
    return json({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/x?token=abc" });
  }
  if (path === "/me/drive/root/delta") {
    return json({ value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/x?token=abc" });
  }
  return json({ error: { code: "unhandled", message: path } }, 500);
}

// bodies need an async read; wrap
function install(): void {
  mswServer.use(
    http.all(/^https:\/\/graph\.microsoft\.com\/v1\.0\/.*/u, async ({ request }) => {
      const clone = request.clone();
      const res = graphHandler(request);
      const last = calls[calls.length - 1];
      if (last && ["PATCH", "POST", "PUT"].includes(request.method)) {
        const text = await clone.text().catch(() => "");
        try {
          last.body = JSON.parse(text);
        } catch {
          last.body = text;
        }
      }
      return res;
    }),
  );
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type ToolHandler = (params: Record<string, unknown>) => Promise<ToolResult>;

function makeClient(): Client {
  const guard = new DrivePathGuardMiddleware();
  const errorMapping = new ErrorMappingMiddleware();
  guard.setNext(errorMapping);
  errorMapping.setNext(new HTTPMessageHandler());
  const client = Client.initWithMiddleware({ middleware: guard, defaultVersion: "v1.0" });
  guard.attachClient(client);
  return client;
}

function buildTools(): Map<string, ToolHandler> {
  const handlers = new Map<string, ToolHandler>();
  const capturing = {
    tool: (name: string, _d: string, _s: unknown, h: ToolHandler) => handlers.set(name, h),
  } as unknown as McpServer;
  const gated = withPersonaCapabilityGate(capturing);
  const client = makeClient();
  for (const register of [
    registerBatchFilesTools,
    registerDriveCopyTools,
    registerDriveDownloadTools,
    registerDriveFolderTools,
    registerDriveListTools,
    registerDriveMetadataTools,
    registerDriveMoveTools,
    registerDriveSearchTools,
    registerDriveShareTools,
    registerDriveUploadTools,
    registerDriveUploadLargeTools,
    registerExcelTools,
    registerFilesDeltaTools,
    registerSearchAllTools,
  ]) {
    register(gated, client, testConfig);
  }
  return handlers;
}

let tools: Map<string, ToolHandler>;

async function call(persona: string, tool: string, params: Record<string, unknown>) {
  const h = tools.get(tool);
  if (!h) throw new Error(`${tool} not registered`);
  // The Graph SDK re-wraps errors thrown by a middleware, so a guard refusal reaches the
  // MCP layer as a thrown Error (which McpServer turns into an isError result — as here).
  let result: ToolResult;
  try {
    result = await runWithIdentity({ personaKey: persona, sub: persona }, () => h(params));
  } catch (err) {
    result = {
      content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      isError: true,
    };
  }
  return { result, text: result.content.map((c) => ("text" in c ? c.text : "")).join("\n") };
}

const DENIED = /drive path scope/u;
const b64 = Buffer.from("pdf").toString("base64");

beforeEach(() => {
  calls = [];
  install();
  setLoadedPersonaScopes({
    immoexpert: scope({ driveAllow: HAEUSER }, [IMMO]),
    ferdinand: scope({ driveDeny: HAEUSER }, [KLAUS, RECHNUNG]),
    // reaches Klaus' drive without holding Klaus' mailbox
    immoeigner: scope({ driveAllow: HAEUSER, driveOwner: KLAUS }, [IMMO]),
    plain: scope({}),
    leer: scope({ driveAllow: [] }),
  });
  tools = buildTools();
});

function expectDenied(r: { result: ToolResult; text: string }) {
  expect(r.result.isError).toBe(true);
  expect(r.text).toMatch(/may not access this OneDrive location|not authorized/u);
}

// ---------------------------------------------------------------------------

describe("A8: driveAllow (immoexpert) — nur innerhalb der Haus-Präfixe", () => {
  it("list_files per path: Haus erlaubt, Firmenordner/Wurzel/Nachbarpräfix verweigert", async () => {
    const ok = await call("immoexpert", "list_files", { path: "/99_Forth/Belege/2027" });
    expect(ok.result.isError).toBeFalsy();
    expect(ok.text).toContain("x.pdf");

    for (const path of [`/${FIRMA}/2027_01`, "/99_Forth2", "/", "/99_Forth/../99_Forth2"]) {
      const r = await call("immoexpert", "list_files", { path });
      expect(r.result.isError, path).toBe(true);
    }
    // nothing was listed from Graph for the refused calls
    expect(effective().filter((c) => c.path.includes("children"))).toHaveLength(1);
  });

  it("list_files per folder_id: Ordner ausserhalb wird über Graph aufgelöst und verweigert", async () => {
    const ok = await call("immoexpert", "list_files", { folder_id: "F2" });
    expect(ok.result.isError).toBeFalsy();
    expectDenied(await call("immoexpert", "list_files", { folder_id: "C4" }));
    expectDenied(await call("immoexpert", "list_files", { folder_id: "G1" }));
    expectDenied(await call("immoexpert", "list_files", { folder_id: "root" }));
  });

  it("Gegenprobe: derselbe Aufruf klappt für plain und Operator", async () => {
    const plain = await call("plain", "list_files", { path: `/${FIRMA}/2027_01` });
    expect(plain.result.isError).toBeFalsy();
    expect(plain.text).toContain("rechnung.pdf");
    const op = await call(OPERATOR_PERSONA_KEY, "list_files", { folder_id: "C4" });
    expect(op.result.isError).toBeFalsy();
  });

  it("download_file per Pfad und per ID", async () => {
    const ok = await call("immoexpert", "download_file", {
      file_id: "/99_Forth/Belege/2027/x.pdf",
    });
    expect(ok.result.isError).toBeFalsy();
    const okId = await call("immoexpert", "download_file", { file_id: "I1" });
    expect(okId.result.isError).toBeFalsy();

    expectDenied(
      await call("immoexpert", "download_file", { file_id: `/${FIRMA}/2027_01/rechnung.pdf` }),
    );
    expectDenied(await call("immoexpert", "download_file", { file_id: "C5" }));
    expectDenied(await call("immoexpert", "download_file", { file_id: "G2" }));
    expectDenied(await call("immoexpert", "download_file", { file_id: "R1" }));
    expect(
      effective().some((c) => c.path.endsWith("/content") && c.path.includes("rechnung")),
    ).toBe(false);
  });

  it("get_file_metadata per ID", async () => {
    expect(
      (await call("immoexpert", "get_file_metadata", { file_id: "I1" })).result.isError,
    ).toBeFalsy();
    expectDenied(await call("immoexpert", "get_file_metadata", { file_id: "C5" }));
    expectDenied(await call("immoexpert", "get_file_metadata", { file_id: "does-not-exist" }));
  });

  it("upload_file: Haus erlaubt; Firmen-Belegordner, ..-Pfad, Nachbarpräfix verweigert, kein PUT", async () => {
    const ok = await call("immoexpert", "upload_file", {
      path: "/99_Forth/Belege/2027/neu.pdf",
      content: b64,
      confirm: true,
    });
    expect(ok.result.isError).toBeFalsy();
    expect(effective().filter((c) => c.method === "PUT")).toHaveLength(1);

    calls = [];
    for (const path of [
      `/${FIRMA}/2027_01/neu.pdf`,
      `/99_Forth/Belege/../../${FIRMA}/2027_01/neu.pdf`,
      "/99_Forth2/neu.pdf",
      "/99_Forth/%2e%2e/Secret/neu.pdf",
      "/99_Forth/Belege\\..\\..\\x.pdf",
    ]) {
      const r = await call("immoexpert", "upload_file", { path, content: b64, confirm: true });
      expect(r.result.isError, path).toBe(true);
    }
    expect(effective().filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("upload_large_file (Upload-Session): Firmenordner und Wurzel verweigert, Hausordner angelegt", async () => {
    const args = { content_bytes: Buffer.alloc(10, 1).toString("base64"), file_name: "big.bin" };
    for (const extra of [{ folder_id: "C4" }, {}, { folder_id: "G1" }]) {
      const denied = await call("immoexpert", "upload_large_file", {
        ...args,
        ...extra,
        confirm: true,
      });
      expect(denied.result.isError, JSON.stringify(extra)).toBe(true);
    }
    expect(calls.some((c) => c.path.endsWith("createUploadSession"))).toBe(false);
    // Gegenprobe: derselbe Aufruf in den erlaubten Ordner erreicht die Session-Anlage
    await call("immoexpert", "upload_large_file", {
      ...args,
      folder_id: "F3",
      confirm: true,
    }).catch(() => undefined);
    expect(calls.some((c) => c.path.endsWith("createUploadSession"))).toBe(true);
  });

  it("move_file: Quelle ausserhalb, Ziel ausserhalb, Ziel via new_name; erlaubter Move klappt", async () => {
    // erlaubtes Item in einen verbotenen Ordner (Firmen-Belegordner)
    expectDenied(
      await call("immoexpert", "move_file", {
        file_id: "I1",
        destination_folder_id: "C4",
        confirm: true,
      }),
    );
    // verbotenes Item in einen erlaubten Ordner (Firmenbeleg ins Haus ziehen)
    expectDenied(
      await call("immoexpert", "move_file", {
        file_id: "C5",
        destination_folder_id: "F3",
        confirm: true,
      }),
    );
    expect(effective().filter((c) => c.method === "PATCH")).toHaveLength(0);

    const ok = await call("immoexpert", "move_file", {
      file_id: "I1",
      destination_folder_id: "F2",
      new_name: "y.pdf",
      confirm: true,
    });
    expect(ok.result.isError).toBeFalsy();
    expect(effective().filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("copy_file: Ziel ausserhalb verweigert", async () => {
    expectDenied(
      await call("immoexpert", "copy_file", {
        file_id: "I1",
        destination_folder_id: "C4",
        confirm: true,
      }),
    );
    expect(effective().filter((c) => c.method === "POST")).toHaveLength(0);
    const ok = await call("immoexpert", "copy_file", {
      file_id: "I1",
      destination_folder_id: "F2",
      confirm: true,
    });
    expect(ok.result.isError).toBeFalsy();
  });

  it("create_folder: Eltern ausserhalb verweigert, innerhalb erlaubt", async () => {
    expectDenied(
      await call("immoexpert", "create_folder", { name: "neu", parent_id: "C3", confirm: true }),
    );
    expectDenied(
      await call("immoexpert", "create_folder", {
        name: "neu",
        parent_path: `/${FIRMA}`,
        confirm: true,
      }),
    );
    expect(
      (await call("immoexpert", "create_folder", { name: "neu", parent_id: "F2", confirm: true }))
        .result.isError,
    ).toBeFalsy();
  });

  it("share_file / track_file_changes: nur für erlaubte Teilbäume; Wurzel-Delta gesperrt", async () => {
    expectDenied(
      await call("immoexpert", "share_file", {
        file_id: "C5",
        link_type: "view",
        scope: "organization",
        confirm: true,
      }),
    );
    expect(
      (
        await call("immoexpert", "share_file", {
          file_id: "I1",
          link_type: "view",
          scope: "organization",
          confirm: true,
        })
      ).result.isError,
    ).toBeFalsy();
    expectDenied(await call("immoexpert", "track_file_changes", {}));
    expectDenied(await call("immoexpert", "track_file_changes", { folder_id: "C1" }));
    expect(
      (await call("immoexpert", "track_file_changes", { folder_id: "F1" })).result.isError,
    ).toBeFalsy();
  });

  it("search_files: sucht je erlaubtem Präfix, Treffer ausserhalb tauchen nie auf", async () => {
    const r = await call("immoexpert", "search_files", { query: "pdf" });
    expect(r.result.isError).toBeFalsy();
    expect(r.text).toContain("x.pdf");
    expect(r.text).toContain("plan.pdf");
    expect(r.text).not.toContain("rechnung.pdf");
    // G2 liegt in 99_Forth2 (Nachbarpräfix): ID I1 (99_Forth) ja, G2 nein
    expect(r.text).not.toContain("ID: G2");
    // nie die ganze Drive durchsucht
    expect(calls.some((c) => c.path === "/me/drive/root/search(q='pdf')")).toBe(false);
  });

  it("get_recent_files: gefiltert (Firmenbeleg fällt weg)", async () => {
    const r = await call("immoexpert", "get_recent_files", {});
    expect(r.result.isError).toBeFalsy();
    expect(r.text).toContain("x.pdf");
    expect(r.text).not.toContain("rechnung.pdf");
    expect(r.text).not.toContain("readme.txt");
  });

  it("search_all: Dateityp wird ausgelassen, explizit angefordert → verweigert", async () => {
    mswServer.use(
      http.post("https://graph.microsoft.com/v1.0/search/query", async ({ request }) => {
        const body = (await request.json()) as { requests: { entityTypes: string[] }[] };
        calls.push({ method: "POST", path: "/search/query", body });
        return HttpResponse.json({ value: [] });
      }),
    );
    await call("immoexpert", "search_all", { query: "rechnung" });
    const sent = calls.find((c) => c.path === "/search/query")?.body as {
      requests: { entityTypes: string[] }[];
    };
    expect(sent.requests.flatMap((q) => q.entityTypes)).not.toContain("driveItem");
    calls = [];
    const explicit = await call("immoexpert", "search_all", {
      query: "rechnung",
      entity_types: ["driveItem"],
    });
    expect(explicit.result.isError).toBe(true);
    expect(calls).toHaveLength(0);
    // Gegenprobe: plain darf Dateien suchen
    await call("plain", "search_all", { query: "rechnung" });
    const plainSent = calls.find((c) => c.path === "/search/query")?.body as {
      requests: { entityTypes: string[] }[];
    };
    expect(plainSent.requests.flatMap((q) => q.entityTypes)).toContain("driveItem");
  });

  it("batch_move_files: Sub-Request mit verbotenem Item/Ziel → ganzer Batch verweigert", async () => {
    const r = await call("immoexpert", "batch_move_files", {
      file_ids: ["I1", "C5"],
      destination_folder_id: "F2",
      confirm: true,
    }).catch((e) => ({ result: { isError: true }, text: String(e) }));
    expect(r.result.isError ?? true).toBeTruthy();
    expect(calls.some((c) => c.path === "/$batch")).toBe(false);
  });

  it("leere driveAllow-Liste = nichts erlaubt", async () => {
    expectDenied(await call("leer", "list_files", { path: "/99_Forth" }));
    expectDenied(await call("leer", "download_file", { file_id: "I1" }));
  });
});

describe("A8: driveDeny (ferdinand) — alles ausser den Haus-Präfixen", () => {
  it("Firmenordner erlaubt, Hausordner per Pfad/ID verweigert", async () => {
    const ok = await call("ferdinand", "list_files", { path: `/${FIRMA}/2027_01` });
    expect(ok.result.isError).toBeFalsy();
    expect(ok.text).toContain("rechnung.pdf");
    expect(
      (await call("ferdinand", "download_file", { file_id: "C5" })).result.isError,
    ).toBeFalsy();

    expectDenied(await call("ferdinand", "list_files", { path: "/99_Herrieden/Belege/2027" }));
    expectDenied(await call("ferdinand", "list_files", { path: "/99_Herrieden" }));
    expectDenied(await call("ferdinand", "list_files", { folder_id: "H1" }));
    expectDenied(await call("ferdinand", "download_file", { file_id: "H3" }));
    expectDenied(
      await call("ferdinand", "upload_file", {
        path: "/99_Herrieden/Belege/2027/a.pdf",
        content: b64,
        confirm: true,
      }),
    );
    expect(effective().filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("Wurzel-Listing erlaubt, aber ohne die Haus-Ordner", async () => {
    const r = await call("ferdinand", "list_files", {});
    expect(r.result.isError).toBeFalsy();
    expect(r.text).toContain("02. PommerITConsultingGmbH");
    expect(r.text).toContain("readme.txt");
    expect(r.text).not.toContain("ID: F1");
    expect(r.text).not.toContain("99_Herrieden");
  });

  it("Gegenprobe Nachbarpräfix: 99_Forth2 ist NICHT gesperrt (Segmentgrenze)", async () => {
    const r = await call("ferdinand", "list_files", { path: "/99_Forth2" });
    expect(r.result.isError).toBeFalsy();
  });

  it("move: Firmenbeleg in den Hausordner verweigert; Haus-Item nach aussen verweigert", async () => {
    expectDenied(
      await call("ferdinand", "move_file", {
        file_id: "C5",
        destination_folder_id: "F3",
        confirm: true,
      }),
    );
    expectDenied(
      await call("ferdinand", "move_file", {
        file_id: "I1",
        destination_folder_id: "C4",
        confirm: true,
      }),
    );
    expect(effective().filter((c) => c.method === "PATCH")).toHaveLength(0);
    const ok = await call("ferdinand", "move_file", {
      file_id: "C5",
      destination_folder_id: "C3",
      confirm: true,
    });
    expect(ok.result.isError).toBeFalsy();
  });

  it("Teilbaum-Aktionen auf einem Ordner, der einen gesperrten Teilbaum enthält, sind verweigert", async () => {
    // Wurzel enthält 99_Forth & Co: Delta/Copy/Share der ganzen Wurzel wäre ein Umweg
    expectDenied(await call("ferdinand", "track_file_changes", {}));
    expect(
      (await call("ferdinand", "track_file_changes", { folder_id: "C1" })).result.isError,
    ).toBeFalsy();
  });

  it("search_files: Treffer in Haus-Ordnern werden herausgefiltert", async () => {
    const r = await call("ferdinand", "search_files", { query: "pdf" });
    expect(r.text).toContain("rechnung.pdf");
    expect(r.text).not.toContain("plan.pdf");
    expect(r.text).not.toContain("ID: I1");
  });

  it("get_recent_files: Haus-Dateien herausgefiltert", async () => {
    const r = await call("ferdinand", "get_recent_files", {});
    expect(r.text).toContain("rechnung.pdf");
    expect(r.text).not.toContain("plan.pdf");
    expect(r.text).not.toContain("ID: I1");
  });
});

describe("Ohne neue Felder verhält sich alles wie bisher", () => {
  it("plain: kein Zusatz-GET, alles erlaubt", async () => {
    const r = await call("plain", "download_file", { file_id: "/99_Forth/Belege/2027/x.pdf" });
    expect(r.result.isError).toBeFalsy();
    // Pfad-Download: Metadaten + Inhalt, KEINE Auflösung durch den Guard
    expect(calls).toHaveLength(2);
    const list = await call("plain", "list_files", {});
    expect(list.text).toContain("99_Forth");
  });
});

describe("Normalisierung über den ganzen Weg (Großschreibung, NFC/NFD, Kodierung)", () => {
  it("case-insensitiv und NFC/NFD-fest: 99_HERRIEDEN/KÜCHE (NFC) trifft den NFD-Ordner", async () => {
    const r = await call("immoexpert", "list_files", { path: "/99_HERRIEDEN/Küche" });
    expect(r.result.isError).toBeFalsy();
    expect(r.text).toContain("plan.pdf");
    // und derselbe Ordner per ID (Graph liefert NFD) ist ebenfalls erlaubt
    expect(
      (await call("immoexpert", "list_files", { folder_id: "H2" })).result.isError,
    ).toBeFalsy();
    // Gegenprobe beim deny: ferdinand darf den Küchen-Ordner in beiden Schreibweisen NICHT
    expectDenied(await call("ferdinand", "list_files", { path: "/99_herrieden/küche" }));
    expectDenied(await call("ferdinand", "list_files", { path: "/99_HERRIEDEN/Küche" }));
  });

  it("%2e%2e / doppelt kodiert / Backslash → verweigert, ohne dass Graph gefragt wird", async () => {
    for (const path of [
      "/99_Forth/%2e%2e/%2e%2e/02. PommerITConsultingGmbH",
      "/99_Forth/%252e%252e/x",
      "/99_Forth/%2E%2E/x",
      "/99_Forth/Belege/..",
      "/99_Forth/./Belege",
    ]) {
      const r = await call("immoexpert", "list_files", { path });
      expect(r.result.isError, path).toBe(true);
    }
    expect(effective()).toHaveLength(0);
  });
});

describe("driveOwner: Klaus' Drive erreichen, ohne sein Postfach", () => {
  const owner = encodeURIComponent(KLAUS);
  const ownerRaws = () => calls.map((c) => c.raw ?? "").filter((r) => r.includes("/drive"));

  it("alle Drive-Werkzeuge adressieren /users/<driveOwner>/drive, nie das mailboxes[0]-Drive", async () => {
    await call("immoeigner", "list_files", { path: "/99_Forth/Belege/2027" });
    await call("immoeigner", "download_file", { file_id: "I1" });
    await call("immoeigner", "get_recent_files", {});
    await call("immoeigner", "track_file_changes", { folder_id: "F1" });
    await call("immoeigner", "share_file", {
      file_id: "I1",
      link_type: "view",
      scope: "organization",
      confirm: true,
    });
    const raws = ownerRaws();
    expect(raws.length).toBeGreaterThanOrEqual(6);
    for (const r of raws) {
      expect(
        r.startsWith(`/v1.0/users/${owner}/drive`) || r.startsWith(`/v1.0/users/${KLAUS}/drive`),
        r,
      ).toBe(true);
      expect(r).not.toContain("immo");
    }
  });

  it("Pfad-Sperre gilt im Owner-Drive weiter", async () => {
    expectDenied(await call("immoeigner", "list_files", { path: `/${FIRMA}/2027_01` }));
    expectDenied(await call("immoeigner", "download_file", { file_id: "C5" }));
  });

  it("user_id: Owner oder 'me' ok, fremdes Postfach 403, Klaus' Postfach bleibt für Mail gesperrt", async () => {
    expect(
      (await call("immoeigner", "list_files", { user_id: KLAUS, path: "/99_Forth" })).result
        .isError,
    ).toBeFalsy();
    expect(
      (await call("immoeigner", "list_files", { user_id: "me", path: "/99_Forth" })).result.isError,
    ).toBeFalsy();
    expect(
      (await call("immoeigner", "list_files", { user_id: IMMO, path: "/99_Forth" })).result.isError,
    ).toBeFalsy();
    calls = [];
    const foreign = await call("immoeigner", "list_files", {
      user_id: RECHNUNG,
      path: "/99_Forth",
    });
    expect(foreign.result.isError).toBe(true);
    expect(effective()).toHaveLength(0); // refused before any Graph call
    // Mail-Pin unverändert: driveOwner schaltet das Klaus-Postfach NICHT frei
    expect(() => pinUserId(KLAUS, { personaKey: "immoeigner", sub: "x" })).toThrow(
      /may not act as mailbox/u,
    );
    expect(pinUserId(undefined, { personaKey: "immoeigner", sub: "x" })).toBe(IMMO);
  });

  it("Gegenprobe ohne driveOwner: immoexpert adressiert mailboxes[0] wie bisher", async () => {
    await call("immoexpert", "list_files", { path: "/99_Forth" });
    expect(ownerRaws().every((r) => r.includes(encodeURIComponent(IMMO)) || r.includes(IMMO))).toBe(
      true,
    );
  });

  it("Operator unverändert (user_id wird durchgereicht)", async () => {
    await call(OPERATOR_PERSONA_KEY, "list_files", { user_id: RECHNUNG });
    expect(ownerRaws().some((r) => r.includes(encodeURIComponent(RECHNUNG)))).toBe(true);
  });
});

describe("A8: Mailbox-Gegenprobe (user_id) — beide Richtungen", () => {
  const idOf = (p: string) => ({ personaKey: p, sub: p });
  it("immoexpert darf das Firmen-Rechnungspostfach nicht ansprechen, ferdinand nicht das Immo-Postfach", () => {
    expect(() => pinUserId(RECHNUNG, idOf("immoexpert"))).toThrow(/may not act as mailbox/u);
    expect(() => pinUserId(KLAUS, idOf("immoexpert"))).toThrow(/may not act as mailbox/u);
    expect(() => pinUserId(IMMO, idOf("ferdinand"))).toThrow(/may not act as mailbox/u);
    // Gegenprobe: das jeweils eigene Postfach geht, "me" fällt auf das erste eigene zurück
    expect(pinUserId(IMMO, idOf("immoexpert"))).toBe(IMMO);
    expect(pinUserId(undefined, idOf("immoexpert"))).toBe(IMMO);
    expect(pinUserId(RECHNUNG, idOf("ferdinand"))).toBe(RECHNUNG);
  });

  it("per Werkzeug: list_files mit user_id des Firmenpostfachs → 403 für immoexpert, kein Graph-Aufruf", async () => {
    const r = await call("immoexpert", "list_files", { user_id: RECHNUNG, path: "/99_Forth" });
    expect(r.result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("Fail-closed bei ungeprüfbaren Drive-Adressen (nur eingeschränkte Personas)", () => {
  async function raw(persona: string, fn: (c: Client) => Promise<unknown>) {
    const client = makeClient();
    return runWithIdentity({ personaKey: persona, sub: persona }, () => fn(client));
  }

  it("shares, drives, special folders, unbekannte Aktion → 403; plain unberührt", async () => {
    for (const url of [
      "/shares/u!abc/driveItem",
      "/drives/b!xyz/root/children",
      "/me/drive/special/approot",
      "/me/drive/sharedWithMe",
      "/me/drive/items/I1/permissions",
      "/sites/s1/drives",
      "/me/insights/used",
    ]) {
      await expect(
        raw("immoexpert", (c) => c.api(url).get()),
        url,
      ).rejects.toThrow(DENIED);
      await expect(
        raw("ferdinand", (c) => c.api(url).get()),
        url,
      ).rejects.toThrow(DENIED);
    }
    // plain: der Guard lässt durch (Graph antwortet dann mit dem Fake-Fehler 500)
    await expect(raw("plain", (c) => c.api("/shares/u!abc/driveItem").get())).rejects.not.toThrow(
      DENIED,
    );
  });

  it("Search-Query mit eingeschleustem Pfad (/ oder ') wird nicht als search akzeptiert", async () => {
    for (const q of [
      "/me/drive/root/search(q='a')/children",
      "/me/drive/root:/99_Forth:/search(q='a/b')",
      "/me/drive/root:/99_Forth:/search(q='a')/items/C5",
    ]) {
      await expect(
        raw("immoexpert", (c) => c.api(q).get()),
        q,
      ).rejects.toThrow(DENIED);
      await expect(
        raw("ferdinand", (c) => c.api(q).get()),
        q,
      ).rejects.toThrow(DENIED);
    }
  });

  it("Dot-Segmente hinter einer erlaubten Adresse (würden vom HTTP-Layer zusammengezogen)", async () => {
    for (const url of [
      "/me/drive/items/I1/workbook/../../C5/content",
      "/me/drive/items/I1/workbook/%2e%2e/%2e%2e/C5/content",
      "/me/drive/root:/99_Forth/x:/workbook/../../../C5/content",
    ]) {
      await expect(
        raw("immoexpert", (c) => c.api(url).get()),
        url,
      ).rejects.toThrow(DENIED);
    }
  });

  it("Backslash/kodierter Backslash im Pfad direkt am Graph-Client → verweigert", async () => {
    for (const url of [
      "/me/drive/root:/99_Forth\\x:/children",
      "/me/drive/root:/99_Forth%5Cx:/children",
    ]) {
      await expect(
        raw("immoexpert", (c) => c.api(url).get()),
        url,
      ).rejects.toThrow(DENIED);
    }
  });

  it("$batch: verbotener Sub-Request → ganzer Batch verweigert (kein Graph-Aufruf)", async () => {
    const body = {
      requests: [
        { id: "1", method: "GET", url: "/me/drive/items/I1" },
        { id: "2", method: "GET", url: "/me/drive/items/C5" },
      ],
    };
    await expect(raw("immoexpert", (c) => c.api("/$batch").post(body))).rejects.toThrow(DENIED);
    expect(calls.some((c) => c.path === "/$batch")).toBe(false);
    const okBody = { requests: [{ id: "1", method: "GET", url: "/me/drive/items/I1" }] };
    await expect(raw("immoexpert", (c) => c.api("/$batch").post(okBody))).resolves.toBeDefined();
    // Gegenprobe plain
    await expect(raw("plain", (c) => c.api("/$batch").post(body))).resolves.toBeDefined();
  });

  it("Item per ID, das in einem anderen Drive liegt (remoteItem, kein Pfad) → verweigert", async () => {
    mswServer.use(
      http.get("https://graph.microsoft.com/v1.0/me/drive/items/REMOTE", () =>
        HttpResponse.json({ id: "REMOTE", name: "x.pdf", remoteItem: { id: "r" } }),
      ),
    );
    expect(
      (await call("immoexpert", "get_file_metadata", { file_id: "REMOTE" })).result.isError,
    ).toBe(true);
    expect(
      (await call("ferdinand", "get_file_metadata", { file_id: "REMOTE" })).result.isError,
    ).toBe(true);
  });

  it("Graph-Fehler bei der Auflösung → fail-closed", async () => {
    mswServer.use(
      http.get("https://graph.microsoft.com/v1.0/me/drive/items/BOOM", () =>
        HttpResponse.json({ error: { code: "x" } }, { status: 500 }),
      ),
    );
    expect((await call("ferdinand", "get_file_metadata", { file_id: "BOOM" })).result.isError).toBe(
      true,
    );
  });
});

describe("Weitere Wächter-Gegenproben", () => {
  it("Treffer mit remoteItem (Freigabe aus fremdem Drive) werden verworfen, auch bei plausiblem Pfad", async () => {
    mswServer.use(
      http.get("https://graph.microsoft.com/v1.0/me/drive/recent", () =>
        HttpResponse.json({
          value: [
            {
              id: "REM",
              name: "fremd.pdf",
              remoteItem: { id: "r" },
              parentReference: { path: "/drive/root:/99_Forth/Belege" },
            },
            {
              id: "I1",
              name: "x.pdf",
              parentReference: { path: "/drive/root:/99_Forth/Belege/2027" },
            },
          ],
        }),
      ),
    );
    const r = await call("immoexpert", "get_recent_files", {});
    expect(r.text).toContain("ID: I1");
    expect(r.text).not.toContain("fremd.pdf");
    const f = await call("ferdinand", "get_recent_files", {});
    expect(f.text).not.toContain("fremd.pdf");
  });

  it("create_folder: der NEUE Name darf nicht auf einen gesperrten Pfad zeigen (deny, Eltern = Wurzel)", async () => {
    expectDenied(await call("ferdinand", "create_folder", { name: "99_Forth", confirm: true }));
    expect(
      (await call("ferdinand", "create_folder", { name: "Neu", confirm: true })).result.isError,
    ).toBeFalsy();
  });
});

describe("Excel (Workbook) per Item-ID folgt demselben Pfadcheck", () => {
  it("read_excel_range auf Firmen-Item für immoexpert verweigert", async () => {
    const r = await call("immoexpert", "read_excel_range", {
      file_id: "C5",
      worksheet: "Tabelle1",
      range: "A1:B2",
    });
    expect(r.result.isError).toBe(true);
    expect(calls.some((c) => c.path.includes("workbook"))).toBe(false);
  });
});
