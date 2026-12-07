import type { Client } from "@microsoft/microsoft-graph-client";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import type { UploadFileParamsType } from "../schemas/drive-write.js";
import { UploadFileParams } from "../schemas/drive-write.js";
import type { ToolResult } from "../types/tools.js";
import { checkConfirmation, formatPreview } from "../utils/confirmation.js";
import { assertSafeDrivePath, normalizeDrivePath, resolveDrivePath } from "../utils/drive-path.js";
import { formatErrorForUser, McpToolError } from "../utils/errors.js";
import { formatFileSize } from "../utils/file-size.js";
import { idempotencyCache } from "../utils/idempotency.js";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("tools:drive-upload");

const MAX_SIMPLE_UPLOAD = 4 * 1024 * 1024; // 4 MB

function buildUploadPreview(parsed: UploadFileParamsType, sizeBytes: number): ToolResult | null {
  const preview = checkConfirmation(
    "destructive",
    parsed.confirm,
    formatPreview("Upload file", {
      Path: parsed.path,
      Size: formatFileSize(sizeBytes),
    }),
  );
  if (preview) {
    return { content: [{ type: "text", text: preview.message }] };
  }
  return null;
}

async function executeUpload(
  graphClient: Client,
  parsed: UploadFileParamsType,
  startTime: number,
): Promise<ToolResult> {
  const buffer = Buffer.from(parsed.content, "base64");

  if (buffer.length > MAX_SIMPLE_UPLOAD) {
    return {
      content: [
        {
          type: "text",
          text: `File too large for simple upload: ${formatFileSize(buffer.length)} (max 4 MB). Use the OneDrive web interface for larger files.`,
        },
      ],
      isError: true,
    };
  }

  const drivePath = resolveDrivePath(parsed.user_id, parsed.site_id, parsed.drive_id);
  const normalized = normalizeDrivePath(parsed.path, parsed.site_id);
  const cleanPath = normalized.startsWith("/") ? normalized : `/${normalized}`;
  assertSafeDrivePath(cleanPath);
  const url = `${drivePath}/root:${cleanPath}:/content`;

  let request = graphClient.api(url).header("Content-Type", "application/octet-stream");
  if (parsed.if_match) {
    request = request.header("If-Match", parsed.if_match);
  }
  const result = (await request.put(buffer)) as Record<string, unknown>;

  const endTime = Date.now();
  logger.info(
    {
      tool: "upload_file",
      sizeBytes: buffer.length,
      status: 200,
      duration_ms: endTime - startTime,
    },
    "upload_file completed",
  );

  const name = String(result.name ?? "");
  const id = String(result.id ?? "");
  const webUrl = String(result.webUrl ?? "");
  const eTagLine = typeof result.eTag === "string" && result.eTag ? `\neTag: ${result.eTag}` : "";

  return {
    content: [
      {
        type: "text",
        text: `File uploaded successfully.\n\nName: ${name}\nID: ${id}\nURL: ${webUrl}${eTagLine}`,
      },
    ],
  };
}

const PRECONDITION_FAILED_MESSAGE =
  "Datei wurde seit dem Lesen geändert (eTag passt nicht) — nichts geschrieben. Datei neu lesen (get_file_metadata liefert den aktuellen eTag) und erneut versuchen.";

/** True for a Graph 412 Precondition Failed, mapped (McpToolError) or raw (GraphError). */
function isPreconditionFailed(error: unknown): boolean {
  if (error instanceof McpToolError) return error.httpStatus === 412;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { statusCode?: unknown }).statusCode === 412
  );
}

function preconditionFailedResult(
  ifMatch: string | undefined,
  error: unknown,
  startTime: number,
): ToolResult | null {
  if (!ifMatch || !isPreconditionFailed(error)) return null;
  logger.warn(
    { tool: "upload_file", status: 412, duration_ms: Date.now() - startTime },
    "upload_file precondition failed (if_match)",
  );
  return {
    content: [{ type: "text" as const, text: PRECONDITION_FAILED_MESSAGE }],
    isError: true,
  };
}

function uploadErrorResult(
  ifMatch: string | undefined,
  error: unknown,
  startTime: number,
): ToolResult | null {
  const precondition = preconditionFailedResult(ifMatch, error, startTime);
  if (precondition) return precondition;
  if (!(error instanceof McpToolError)) return null;
  logger.warn(
    {
      tool: "upload_file",
      status: error.httpStatus,
      code: error.code,
      duration_ms: Date.now() - startTime,
    },
    "upload_file failed",
  );
  return {
    content: [{ type: "text" as const, text: formatErrorForUser(error) }],
    isError: true,
  };
}

export function registerDriveUploadTools(
  server: McpServer,
  graphClient: Client,
  _config: Config,
): void {
  server.tool(
    "upload_file",
    "Upload a file to OneDrive. Requires confirm=true to actually upload — without it, returns a preview. Content must be base64-encoded. Max 4 MB (simple upload). Use idempotency_key to prevent duplicate uploads. Optional if_match (eTag from get_file_metadata or a previous upload) overwrites only if the file is unchanged since it was read; on mismatch nothing is written.",
    UploadFileParams.shape,
    async (params) => {
      const startTime = Date.now();
      try {
        const parsed = UploadFileParams.parse(params);
        const sizeBytes = Buffer.from(parsed.content, "base64").length;

        const previewResult = buildUploadPreview(parsed, sizeBytes);
        if (previewResult) return previewResult;

        if (parsed.idempotency_key) {
          const cached = idempotencyCache.get(
            "upload_file",
            parsed.idempotency_key,
            parsed.user_id,
          );
          if (cached !== undefined) return cached as ToolResult;
        }

        const result = await executeUpload(graphClient, parsed, startTime);

        if (parsed.idempotency_key) {
          idempotencyCache.set("upload_file", parsed.idempotency_key, result, parsed.user_id);
        }

        return result;
      } catch (error) {
        const handled = uploadErrorResult(params.if_match, error, startTime);
        if (handled) return handled;
        throw error;
      }
    },
  );
}
