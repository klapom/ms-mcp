/**
 * H19e: Microsoft To Do per persona. Real tools -> real Graph client -> MSW.
 * Every refusal has its counter-probe (same call, allowed caller) and proves that no
 * request left for Graph.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, HTTPMessageHandler } from "@microsoft/microsoft-graph-client";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { OPERATOR_PERSONA_KEY } from "../src/auth/http-auth-middleware.js";
import { loadPersonaScopesFromFile, setLoadedPersonaScopes } from "../src/auth/persona-scopes.js";
import { runWithIdentity } from "../src/auth/request-identity.js";
import type { Config } from "../src/config.js";
import { CachingMiddleware } from "../src/middleware/caching-middleware.js";
import { ErrorMappingMiddleware } from "../src/middleware/error-mapping.js";
import { registerTodoListTools } from "../src/tools/todo-lists.js";
import { registerTodoTaskTools } from "../src/tools/todo-tasks.js";
import { registerTodoTaskWriteTools } from "../src/tools/todo-tasks-write.js";
import type { ToolResult } from "../src/types/tools.js";
import { CacheManager } from "../src/utils/cache.js";
import { server as mswServer } from "./mocks/server.js";

const KLAUS = "klaus.pommer@pommerconsulting.de";
const IMMO = "immo@pommerconsulting.de";
const HAUS = "AAMk-haus_1=";
const FREMD = "AAMk-fremd_2=";
const TASK = "AAMk-task_7=";
const testConfig = { limits: { maxItems: 100, maxBodyLength: 50000 } } as unknown as Config;

type Handler = (params: Record<string, unknown>) => Promise<ToolResult>;
let seen: string[] = [];
let tasks: Record<string, unknown>[] = [];
let failOnPage = 0;

function toolset(cached = false): Map<string, Handler> {
  const tools = new Map<string, Handler>();
  const server = {
    tool: (name: string, _d: string, _s: unknown, cb: Handler) => tools.set(name, cb),
  } as unknown as McpServer;
  const error = new ErrorMappingMiddleware();
  error.setNext(new HTTPMessageHandler());
  let head: ErrorMappingMiddleware | CachingMiddleware = error;
  if (cached) {
    const caching = new CachingMiddleware(new CacheManager());
    caching.setNext(error);
    head = caching;
  }
  const client = Client.initWithMiddleware({ middleware: head, defaultVersion: "v1.0" });
  registerTodoListTools(server, client, testConfig);
  registerTodoTaskTools(server, client, testConfig);
  registerTodoTaskWriteTools(server, client, testConfig);
  return tools;
}

const tools = toolset();

async function call(
  persona: string | null,
  name: string,
  params: Record<string, unknown>,
  set = tools,
): Promise<{ text: string; isError: boolean }> {
  const handler = set.get(name);
  if (!handler) throw new Error(name);
  const run = () => handler(params);
  const result =
    persona === null ? await run() : await runWithIdentity({ personaKey: persona, sub: null }, run);
  return { text: String(result.content[0]?.text ?? ""), isError: result.isError === true };
}

const ALL: [string, Record<string, unknown>][] = [
  ["get_todo_list", {}],
  ["list_tasks", {}],
  ["list_tasks", { format: "json" }],
  ["get_task", { task_id: TASK }],
  ["create_task", { title: "x", confirm: true }],
  ["update_task", { task_id: TASK, status: "completed", confirm: false }],
  ["update_task", { task_id: TASK, status: "completed", confirm: true }],
  ["delete_task", { task_id: TASK, confirm: false }],
  ["delete_task", { task_id: TASK, confirm: true }],
];

beforeEach(() => {
  seen = [];
  failOnPage = 0;
  tasks = [{ id: TASK, title: "Rinne", status: "notStarted", importance: "high" }];
  const base = { sendAs: false, drive: "none" as const, sites: [] };
  setLoadedPersonaScopes({
    immoexpert: { ...base, mailboxes: [IMMO], todo: { owner: KLAUS, lists: [HAUS] } },
    helga: { ...base, mailboxes: [KLAUS] },
  });
  mswServer.use(
    http.all(/graph\.microsoft\.com\/v1\.0\/(me|users\/[^/]+)\/todo\//, ({ request }) => {
      const url = new URL(request.url);
      seen.push(`${request.method} ${decodeURIComponent(url.pathname)}`);
      if (request.method === "DELETE") return new HttpResponse(null, { status: 204 });
      if (request.method !== "GET") return HttpResponse.json(tasks[0], { status: 201 });
      if (/\/lists$/.test(url.pathname)) {
        return HttpResponse.json({
          value: [
            { id: HAUS, displayName: "Häuser" },
            { id: FREMD, displayName: "Geheim" },
          ],
        });
      }
      if (/\/tasks$/.test(url.pathname)) {
        const top = Math.min(Number(url.searchParams.get("$top") ?? 10), 3);
        const start = Number(url.searchParams.get("page") ?? 0);
        if (failOnPage > 0 && start >= failOnPage) return new HttpResponse(null, { status: 400 });
        const more = start + top < tasks.length;
        return HttpResponse.json({
          value: tasks.slice(start, start + top),
          ...(more && {
            "@odata.nextLink": `https://graph.microsoft.com${url.pathname}?page=${start + top}&$top=3`,
          }),
        });
      }
      return HttpResponse.json(tasks[0]);
    }),
  );
});

describe("T1: Persona mit todo-Scope", () => {
  it.each(ALL)("%s %j: nur die Liste des Scopes, beim Eigentümer", async (name, extra) => {
    const ok = await call("immoexpert", name, { list_id: HAUS, ...extra });
    expect(ok.isError).toBe(false);
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s).toContain(`/users/${KLAUS}/todo/lists/${HAUS}`);

    seen = [];
    const denied = await call("immoexpert", name, { list_id: FREMD, ...extra });
    expect(denied.isError).toBe(true);
    expect(seen).toEqual([]);
  });

  it("T3: anderer Nutzer, auch das eigene Postfach, wird verweigert", async () => {
    for (const user_id of [IMMO, "ulla.vogel@pommerconsulting.de"]) {
      const r = await call("immoexpert", "list_tasks", { list_id: HAUS, user_id });
      expect(r.isError).toBe(true);
    }
    expect(seen).toEqual([]);
    const own = await call("immoexpert", "list_tasks", {
      list_id: HAUS,
      user_id: KLAUS.toUpperCase(),
    });
    expect(own.isError).toBe(false);
  });

  it("T3: Übersicht zeigt nur die erlaubte Liste", async () => {
    const r = await call("immoexpert", "list_todo_lists", {});
    expect(r.text).toContain("Häuser");
    expect(r.text).not.toContain("Geheim");
    expect((await call(OPERATOR_PERSONA_KEY, "list_todo_lists", {})).text).toContain("Geheim");
  });
});

describe("T4: ohne todo-Scope kein To Do (auch bei gleichem Postfach)", () => {
  it.each([
    ...ALL,
    ["list_todo_lists", {}] as [string, Record<string, unknown>],
  ])("%s %j: helga/unbekannt verweigert, Operator und ohne Identität wie bisher", async (name, extra) => {
    for (const persona of ["helga", "gibtsnicht"]) {
      expect((await call(persona, name, { list_id: HAUS, ...extra })).isError).toBe(true);
    }
    expect(seen).toEqual([]);
    for (const persona of [OPERATOR_PERSONA_KEY, null]) {
      expect((await call(persona, name, { list_id: HAUS, ...extra })).isError).toBe(false);
    }
    for (const s of seen) expect(s).toContain("/me/todo/lists");
  });
});

describe("T2: IDs können die Anfrage nicht umlenken", () => {
  it.each([
    `../../${FREMD}/tasks/x`,
    "a/b",
    "a?b",
    "a%2Fb",
    "",
    "a#b",
    "..",
  ])("task_id %j", async (task_id) => {
    for (const name of ["get_task", "update_task", "delete_task"]) {
      await expect(
        call("immoexpert", name, { list_id: HAUS, task_id, title: "x", confirm: true }),
      ).rejects.toThrow();
    }
    expect(seen).toEqual([]);
  });
});

describe("T5: Scope-Datei", () => {
  const file = (json: unknown) => {
    const p = join(mkdtempSync(join(tmpdir(), "scopes-")), "s.json");
    writeFileSync(p, JSON.stringify(json));
    return p;
  };
  const base = { mailboxes: [IMMO], sendAs: false, drive: "none", sites: [] };

  it("Tippfehler im Schlüssel bricht den Start ab", () => {
    expect(() => loadPersonaScopesFromFile(file({ a: { ...base, toDo: {} } }))).toThrow();
    expect(() =>
      loadPersonaScopesFromFile(file({ a: { ...base, todo: { owner: KLAUS, lists: [] } } })),
    ).toThrow();
    expect(() =>
      loadPersonaScopesFromFile(file({ a: { ...base, todo: { owner: KLAUS, lists: [HAUS] } } })),
    ).not.toThrow();
  });

  it("ausgelieferte Datei: nur immoexpert hat To Do, genau eine Liste", () => {
    const map = loadPersonaScopesFromFile("config/persona-scopes.json");
    const mit = Object.keys(map).filter((k) => map[k]?.todo !== undefined);
    expect(mit).toEqual(["immoexpert"]);
    expect(map.immoexpert?.todo?.owner).toBe(KLAUS);
    expect(map.immoexpert?.todo?.lists).toHaveLength(1);
  });
});

describe("T6: ein Weg zum Pfad", () => {
  it.each(["todo-lists", "todo-tasks", "todo-tasks-write"])("%s nutzt resolveTodoPath", (f) => {
    const src = readFileSync(`src/tools/${f}.ts`, "utf8");
    expect(src).toContain("resolveTodoPath(");
    expect(src).not.toContain("resolveUserPath");
  });
});

describe("T7–T9: list_tasks format=json", () => {
  const sieben = () =>
    Array.from({ length: 7 }, (_, i) => ({ id: `t${i}`, title: `A ${i}`, status: "notStarted" }));

  it("T7: alle Felder; Textform unverändert", async () => {
    tasks = [
      {
        id: TASK,
        title: "Rinne",
        status: "notStarted",
        importance: "high",
        dueDateTime: { dateTime: "2026-12-20T23:00:00.0000000", timeZone: "UTC" },
        body: { content: "Notiz", contentType: "text" },
        categories: ["Forth"],
      },
    ];
    const r = await call("immoexpert", "list_tasks", { list_id: HAUS, format: "json" });
    const json = JSON.parse(r.text);
    expect(json.complete).toBe(true);
    expect(json.tasks[0]).toMatchObject({
      id: TASK,
      body: "Notiz",
      categories: ["Forth"],
      dueDateTime: { dateTime: "2026-12-20T23:00:00.0000000", timeZone: "UTC" },
    });
    const text = await call("immoexpert", "list_tasks", { list_id: HAUS });
    expect(text.text).toContain(
      `[ ] [!] Rinne | Due: 2026-12-20T23:00:00.0000000\n  ID: ${TASK}\n`,
    );
  });

  it("T9: liest alle Seiten; eine kaputte Seite lässt den Abruf scheitern", async () => {
    tasks = sieben();
    const r = await call("immoexpert", "list_tasks", { list_id: HAUS, format: "json" });
    const ids = JSON.parse(r.text).tasks.map((t: { id: string }) => t.id);
    expect(ids).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6"]);
    expect(seen).toHaveLength(3);

    failOnPage = 3;
    await expect(
      call("immoexpert", "list_tasks", { list_id: HAUS, format: "json" }),
    ).rejects.toThrow();
  });

  it("T8: immer frisch; Gegenprobe: die Textform kommt aus dem Zwischenspeicher", async () => {
    const set = toolset(true);
    const lies = async (format: string) =>
      (await call("immoexpert", "list_tasks", { list_id: HAUS, format }, set)).text;
    await lies("text");
    tasks = [{ id: "neu", title: "Neu", status: "notStarted" }];
    expect(await lies("text")).toContain("Rinne"); // alt, aus dem Zwischenspeicher
    expect(await lies("json")).toContain("Neu");
  });
});
