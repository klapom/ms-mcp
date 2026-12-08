import { Client, HTTPMessageHandler } from "@microsoft/microsoft-graph-client";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { UploadFileParams } from "../src/schemas/drive-write.js";
import { registerDriveUploadTools } from "../src/tools/drive-upload.js";
import type { ToolResult } from "../src/types/tools.js";
import { GraphApiError } from "../src/utils/errors.js";

function createTestGraphClient(): Client {
  return Client.initWithMiddleware({
    middleware: new HTTPMessageHandler(),
    defaultVersion: "v1.0",
  });
}

const testConfig: Config = {
  limits: { maxItems: 100, maxBodyLength: 50000 },
  auth: { clientId: "test-client", tenantId: "test-tenant" },
  logging: { level: "silent" },
  cache: { tokenCachePath: "/tmp/test-cache.json" },
};

type ToolHandler = (params: Record<string, unknown>) => Promise<ToolResult>;

/** Spy Graph client whose `.api()` records calls but never hits the network. */
function createSpyGraphClient() {
  const put = vi.fn().mockResolvedValue({ id: "id-1", name: "file.txt", webUrl: "https://web" });
  const header = vi.fn().mockReturnValue({ put });
  const api = vi.fn().mockReturnValue({ header });
  return { client: { api } as unknown as Client, api, header, put };
}

/** Minimal MCP server that captures registered tool handlers by name. */
function createCapturingServer() {
  const handlers = new Map<string, ToolHandler>();
  const server = {
    tool: (name: string, _desc: string, _shape: unknown, handler: ToolHandler) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  return { server, handlers };
}

describe("upload_file", () => {
  describe("UploadFileParams schema", () => {
    it("should parse with required fields", () => {
      const result = UploadFileParams.parse({
        path: "/Documents/test.txt",
        content: Buffer.from("hello").toString("base64"),
      });
      expect(result.path).toBe("/Documents/test.txt");
      expect(result.confirm).toBe(false);
    });

    it("should reject empty path", () => {
      const result = UploadFileParams.safeParse({ path: "", content: "dGVzdA==" });
      expect(result.success).toBe(false);
    });

    it("should reject empty content", () => {
      const result = UploadFileParams.safeParse({ path: "/test.txt", content: "" });
      expect(result.success).toBe(false);
    });

    it("should accept idempotency_key", () => {
      const result = UploadFileParams.parse({
        path: "/test.txt",
        content: "dGVzdA==",
        idempotency_key: "key-123",
      });
      expect(result.idempotency_key).toBe("key-123");
    });
  });

  describe("Graph API integration", () => {
    let client: Client;

    beforeEach(() => {
      client = createTestGraphClient();
    });

    it("should upload file via PUT (201)", async () => {
      const content = Buffer.from("hello world");
      const result = (await client
        .api("/me/drive/root:/Documents/test.txt:/content")
        .header("Content-Type", "application/octet-stream")
        .put(content)) as Record<string, unknown>;
      expect(result.id).toBeDefined();
      expect(result.name).toBeDefined();
    });
  });

  describe("path validation", () => {
    const content = Buffer.from("hello").toString("base64");

    function getHandler(client: Client): ToolHandler {
      const { server, handlers } = createCapturingServer();
      registerDriveUploadTools(server, client, testConfig);
      const handler = handlers.get("upload_file");
      if (!handler) throw new Error("upload_file not registered");
      return handler;
    }

    it("rejects a '..' traversal path before any Graph call", async () => {
      const { client, api } = createSpyGraphClient();
      const result = await getHandler(client)({ path: "/a/../b", content, confirm: true });

      expect(result.isError).toBe(true);
      expect(api).not.toHaveBeenCalled();
    });

    it("rejects a path-addressing ':' before any Graph call", async () => {
      const { client, api } = createSpyGraphClient();
      const result = await getHandler(client)({ path: "/a:b", content, confirm: true });

      expect(result.isError).toBe(true);
      expect(api).not.toHaveBeenCalled();
    });

    it("allows a safe path through to the Graph call", async () => {
      const { client, api } = createSpyGraphClient();
      const result = await getHandler(client)({
        path: "/Documents/ok.txt",
        content,
        confirm: true,
      });

      expect(result.isError).toBeUndefined();
      expect(api).toHaveBeenCalledTimes(1);
    });
  });

  describe("if_match (optimistic concurrency)", () => {
    const content = Buffer.from("# Chronik").toString("base64");

    /** Spy client that records every `.header(name, value)` call and ends in `put`. */
    function createHeaderSpyClient(put: ReturnType<typeof vi.fn>) {
      const headers: Array<[string, string]> = [];
      const chain: { header: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> } = {
        header: vi.fn(),
        put,
      };
      chain.header.mockImplementation((name: string, value: string) => {
        headers.push([name, value]);
        return chain;
      });
      const api = vi.fn().mockReturnValue(chain);
      return { client: { api } as unknown as Client, headers, put };
    }

    function getHandler(client: Client): ToolHandler {
      const { server, handlers } = createCapturingServer();
      registerDriveUploadTools(server, client, testConfig);
      const handler = handlers.get("upload_file");
      if (!handler) throw new Error("upload_file not registered");
      return handler;
    }

    it("accepts if_match in the schema and exposes it in the tool shape", () => {
      const parsed = UploadFileParams.parse({
        path: "/a.md",
        content: "dGVzdA==",
        if_match: '"x,1"',
      });
      expect(parsed.if_match).toBe('"x,1"');
      expect(
        UploadFileParams.safeParse({ path: "/a.md", content: "dGVzdA==", if_match: "" }).success,
      ).toBe(false);
    });

    it("sends If-Match with the given eTag on the PUT", async () => {
      const put = vi
        .fn()
        .mockResolvedValue({ id: "i", name: "Chronik.md", webUrl: "https://w", eTag: '"{G},13"' });
      const { client, headers } = createHeaderSpyClient(put);
      const result = await getHandler(client)({
        path: "/Chronik.md",
        content,
        confirm: true,
        if_match: '"{G},12"',
      });

      expect(result.isError).toBeUndefined();
      expect(headers).toContainEqual(["If-Match", '"{G},12"']);
      expect(headers).toContainEqual(["Content-Type", "application/octet-stream"]);
      expect(put).toHaveBeenCalledTimes(1);
    });

    it("counter-test: the If-Match assertion fails when the header is missing", async () => {
      // Same call but WITHOUT if_match — proves the assertion above is not vacuous.
      const put = vi.fn().mockResolvedValue({ id: "i", name: "Chronik.md", webUrl: "https://w" });
      const { client, headers } = createHeaderSpyClient(put);
      await getHandler(client)({ path: "/Chronik.md", content, confirm: true });

      expect(() => expect(headers).toContainEqual(["If-Match", '"{G},12"'])).toThrow();
    });

    it("sends no If-Match header without if_match (regression)", async () => {
      const put = vi.fn().mockResolvedValue({ id: "i", name: "Chronik.md", webUrl: "https://w" });
      const { client, headers } = createHeaderSpyClient(put);
      const result = await getHandler(client)({ path: "/Chronik.md", content, confirm: true });

      expect(result.isError).toBeUndefined();
      expect(headers.map(([name]) => name)).toEqual(["Content-Type"]);
      expect(result.content[0]).toMatchObject({
        text: "File uploaded successfully.\n\nName: Chronik.md\nID: i\nURL: https://w",
      });
    });

    it("returns isError with a clear message on 412 (mapped GraphApiError)", async () => {
      const put = vi
        .fn()
        .mockRejectedValue(new GraphApiError("etag mismatch", 412, "preconditionFailed"));
      const { client } = createHeaderSpyClient(put);
      const result = await getHandler(client)({
        path: "/Chronik.md",
        content,
        confirm: true,
        if_match: '"{G},12"',
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain("Datei wurde seit dem Lesen geändert (eTag passt nicht)");
      expect(text).toContain("nichts geschrieben");
    });

    it("returns the same error for a raw Graph SDK 412 (statusCode)", async () => {
      const put = vi
        .fn()
        .mockRejectedValue(Object.assign(new Error("Precondition Failed"), { statusCode: 412 }));
      const { client } = createHeaderSpyClient(put);
      const result = await getHandler(client)({
        path: "/Chronik.md",
        content,
        confirm: true,
        if_match: '"{G},12"',
      });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toContain("nichts geschrieben");
    });

    it("does not mask other errors as 412 (e.g. 409 stays a normal error)", async () => {
      const put = vi.fn().mockRejectedValue(new GraphApiError("locked", 423, "resourceLocked"));
      const { client } = createHeaderSpyClient(put);
      const result = await getHandler(client)({
        path: "/Chronik.md",
        content,
        confirm: true,
        if_match: '"{G},12"',
      });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).not.toContain("eTag passt nicht");
    });

    it("still rejects an unsafe path before any Graph call when if_match is set", async () => {
      const put = vi.fn();
      const { client, headers } = createHeaderSpyClient(put);
      const result = await getHandler(client)({
        path: "/a/../b",
        content,
        confirm: true,
        if_match: '"{G},12"',
      });

      expect(result.isError).toBe(true);
      expect(put).not.toHaveBeenCalled();
      expect(headers).toHaveLength(0);
    });

    it("prints the new eTag line in the success output", async () => {
      const put = vi
        .fn()
        .mockResolvedValue({ id: "i", name: "Chronik.md", webUrl: "https://w", eTag: '"{G},13"' });
      const { client } = createHeaderSpyClient(put);
      const result = await getHandler(client)({ path: "/Chronik.md", content, confirm: true });

      expect((result.content[0] as { text: string }).text).toContain('\neTag: "{G},13"');
    });
  });
});
