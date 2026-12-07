import { Client, HTTPMessageHandler } from "@microsoft/microsoft-graph-client";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import { ErrorMappingMiddleware } from "../src/middleware/error-mapping.js";
import { GetFileMetadataParams } from "../src/schemas/files.js";
import { registerDriveMetadataTools } from "../src/tools/drive-metadata.js";
import type { ToolResult } from "../src/types/tools.js";

function createTestGraphClient(): Client {
  return Client.initWithMiddleware({
    middleware: new HTTPMessageHandler(),
    defaultVersion: "v1.0",
  });
}

function createTestGraphClientWithErrorMapping(): Client {
  const errorMapping = new ErrorMappingMiddleware();
  const httpHandler = new HTTPMessageHandler();
  errorMapping.setNext(httpHandler);
  return Client.initWithMiddleware({
    middleware: errorMapping,
    defaultVersion: "v1.0",
  });
}

describe("get_file_metadata", () => {
  describe("GetFileMetadataParams schema", () => {
    it("should parse with file_id", () => {
      const result = GetFileMetadataParams.parse({ file_id: "file-001" });
      expect(result.file_id).toBe("file-001");
    });

    it("should reject empty file_id", () => {
      const result = GetFileMetadataParams.safeParse({ file_id: "" });
      expect(result.success).toBe(false);
    });

    it("should accept user_id", () => {
      const result = GetFileMetadataParams.parse({
        file_id: "file-001",
        user_id: "admin@tenant.com",
      });
      expect(result.user_id).toBe("admin@tenant.com");
    });
  });

  describe("Graph API integration", () => {
    let client: Client;

    beforeEach(() => {
      client = createTestGraphClient();
    });

    it("should get file metadata", async () => {
      const item = (await client.api("/me/drive/items/file-001").get()) as Record<string, unknown>;
      expect(item.name).toBe("report.pdf");
      expect(item.parentReference).toBeDefined();
      expect(item.lastModifiedBy).toBeDefined();
    });

    it("should get folder metadata", async () => {
      const item = (await client.api("/me/drive/items/folder-001").get()) as Record<
        string,
        unknown
      >;
      expect(item.folder).toBeDefined();
    });

    it("should get shared item metadata", async () => {
      const item = (await client.api("/me/drive/items/file-shared").get()) as Record<
        string,
        unknown
      >;
      expect(item.shared).toBeDefined();
    });

    it("should return 404 for nonexistent item", async () => {
      const errorClient = createTestGraphClientWithErrorMapping();
      await expect(errorClient.api("/me/drive/items/nonexistent").get()).rejects.toThrow();
    });
  });

  describe("tool output (eTag)", () => {
    const testConfig: Config = {
      limits: { maxItems: 100, maxBodyLength: 50000 },
      auth: { clientId: "test-client", tenantId: "test-tenant" },
      logging: { level: "silent" },
      cache: { tokenCachePath: "/tmp/test-cache.json" },
    };

    async function run(item: Record<string, unknown>) {
      const get = vi.fn().mockResolvedValue(item);
      const select = vi.fn().mockReturnValue({ get });
      const api = vi.fn().mockReturnValue({ select });
      let handler: ((p: Record<string, unknown>) => Promise<ToolResult>) | undefined;
      const server = {
        tool: (_n: string, _d: string, _s: unknown, h: typeof handler) => {
          handler = h;
        },
      } as unknown as McpServer;
      registerDriveMetadataTools(server, { api } as unknown as Client, testConfig);
      if (!handler) throw new Error("get_file_metadata not registered");
      const result = await handler({ file_id: "file-001" });
      return { result, select };
    }

    it("prints an 'eTag: <value>' line and requests eTag via $select", async () => {
      const { result, select } = await run({
        id: "f1",
        name: "Chronik.md",
        eTag: '"{G},12"',
        size: 10,
      });
      const text = (result.content[0] as { text: string }).text;

      expect(text.split("\n")).toContain('eTag: "{G},12"');
      expect(select.mock.calls[0][0]).toContain("eTag");
    });

    it("omits the eTag line when Graph returns none (other lines unchanged)", async () => {
      const { result } = await run({ id: "f1", name: "Chronik.md" });
      const text = (result.content[0] as { text: string }).text;

      expect(text).toBe("Name: Chronik.md\nType: File\nID: f1");
    });
  });
});
