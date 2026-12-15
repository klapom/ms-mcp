import type { Client } from "@microsoft/microsoft-graph-client";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { resolveTodoPath } from "../schemas/common.js";
import { GetTaskParams, ListTasksParams } from "../schemas/todo.js";
import { formatErrorForUser, McpToolError } from "../utils/errors.js";
import { convertHtmlToText } from "../utils/html-convert.js";
import { createLogger } from "../utils/logger.js";
import { fetchPage } from "../utils/pagination.js";
import { shapeListResponse } from "../utils/response-shaper.js";
import { isRecordObject } from "../utils/type-guards.js";

const logger = createLogger("tools:todo-tasks");

function formatTaskSummary(t: Record<string, unknown>): string {
  const title = String(t.title ?? "(untitled)");
  const status = String(t.status ?? "notStarted");
  const importance = String(t.importance ?? "normal");
  const due = formatDueDate(t.dueDateTime);
  const dueStr = due ? ` | Due: ${due}` : "";
  const importanceStr = importance === "high" ? " [!]" : "";
  const statusIcon = status === "completed" ? "[x]" : "[ ]";
  const id = String(t.id ?? "");
  return `${statusIcon}${importanceStr} ${title}${dueStr}\n  ID: ${id}`;
}

function formatDueDate(dueDateTime: unknown): string {
  if (!isRecordObject(dueDateTime)) return "";
  return typeof dueDateTime.dateTime === "string" ? dueDateTime.dateTime : "";
}

function formatTaskDates(t: Record<string, unknown>, lines: string[]): void {
  const due = formatDueDate(t.dueDateTime);
  if (due) lines.push(`Due: ${due}`);
  const start = formatDueDate(t.startDateTime);
  if (start) lines.push(`Start: ${start}`);
  const completed = formatDueDate(t.completedDateTime);
  if (completed) lines.push(`Completed: ${completed}`);
  if (t.isReminderOn === true) {
    const reminder = formatDueDate(t.reminderDateTime);
    lines.push(`Reminder: ${reminder || "enabled"}`);
  }
}

function formatTaskBody(t: Record<string, unknown>, maxBodyLength: number, lines: string[]): void {
  if (isRecordObject(t.body) && typeof t.body.content === "string" && t.body.content) {
    const contentType = String(t.body.contentType ?? "text");
    const bodyText =
      contentType.toLowerCase() === "html"
        ? convertHtmlToText(t.body.content, maxBodyLength)
        : t.body.content;
    if (bodyText.trim()) lines.push(`\nBody:\n${bodyText}`);
  }
}

function formatTaskDetail(t: Record<string, unknown>, maxBodyLength: number): string {
  const lines: string[] = [];
  lines.push(`Title: ${String(t.title ?? "(untitled)")}`);
  lines.push(`Status: ${String(t.status ?? "notStarted")}`);
  lines.push(`Importance: ${String(t.importance ?? "normal")}`);

  formatTaskDates(t, lines);
  formatTaskBody(t, maxBodyLength, lines);

  if (Array.isArray(t.categories) && t.categories.length > 0) {
    lines.push(`Categories: ${t.categories.join(", ")}`);
  }

  if (t.createdDateTime) lines.push(`Created: ${t.createdDateTime}`);
  if (t.lastModifiedDateTime) lines.push(`Modified: ${t.lastModifiedDateTime}`);
  lines.push(`ID: ${String(t.id ?? "")}`);
  return lines.join("\n");
}

/** Upper bound for `format: "json"`; a longer list is reported as `complete: false`. */
const MAX_JSON_TASKS = 1000;
const JSON_PAGE_SIZE = 100;

/**
 * Reads every page of a task list by following `@odata.nextLink` — fresh (`no-cache`), because
 * the list is edited in the To Do app too. Any failing page fails the whole read.
 */
async function readAllTasks(
  client: Client,
  url: string,
  filter?: string,
  orderby?: string,
): Promise<{ tasks: Record<string, unknown>[]; complete: boolean }> {
  const headers = { "Cache-Control": "no-cache" };
  const tasks: Record<string, unknown>[] = [];
  let page = await fetchPage<Record<string, unknown>>(client, url, {
    top: JSON_PAGE_SIZE,
    filter,
    orderby,
    headers,
  });
  for (;;) {
    tasks.push(...page.items);
    if (page.nextLink === undefined) return { tasks, complete: true };
    if (tasks.length >= MAX_JSON_TASKS) return { tasks, complete: false };
    page = await fetchPage<Record<string, unknown>>(client, page.nextLink, { headers });
  }
}

function taskRecord(t: Record<string, unknown>): Record<string, unknown> {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    importance: t.importance,
    dueDateTime: t.dueDateTime ?? null,
    completedDateTime: t.completedDateTime ?? null,
    body: isRecordObject(t.body) ? (t.body.content ?? "") : "",
    categories: t.categories ?? [],
    createdDateTime: t.createdDateTime,
    lastModifiedDateTime: t.lastModifiedDateTime,
  };
}

export function registerTodoTaskTools(
  server: McpServer,
  graphClient: Client,
  config: Config,
): void {
  server.tool(
    "list_tasks",
    "List tasks in a Microsoft To Do list. Returns title, status, due date, and importance. Supports $filter and $orderby.",
    ListTasksParams.shape,
    async (params) => {
      try {
        const parsed = ListTasksParams.parse(params);
        const { base } = resolveTodoPath(parsed.user_id, parsed.list_id);
        // Note: To Do list IDs don't need URL encoding (only contain Base64-safe chars + '=')
        const url = `${base}/lists/${parsed.list_id}/tasks`;

        if (parsed.format === "json") {
          const { tasks, complete } = await readAllTasks(
            graphClient,
            url,
            parsed.filter,
            parsed.orderby,
          );
          logger.info(
            { tool: "list_tasks", count: tasks.length, complete },
            "list_tasks completed",
          );
          const text = JSON.stringify({ complete, tasks: tasks.map(taskRecord) });
          return { content: [{ type: "text" as const, text }] };
        }

        // Note: /tasks endpoint does NOT support $select with 'title' field
        const page = await fetchPage<Record<string, unknown>>(graphClient, url, {
          top: parsed.top ?? config.limits.maxItems,
          skip: parsed.skip,
          filter: parsed.filter,
          orderby: parsed.orderby,
        });

        const { items, paginationHint } = shapeListResponse(page.items, page.totalCount, {
          maxItems: parsed.top ?? config.limits.maxItems,
          maxBodyLength: config.limits.maxBodyLength,
        });

        const text =
          items.length === 0
            ? "No tasks found."
            : [...items.map(formatTaskSummary), "", paginationHint].join("\n");

        logger.info({ tool: "list_tasks", count: items.length }, "list_tasks completed");
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        if (error instanceof McpToolError) {
          return {
            content: [{ type: "text" as const, text: formatErrorForUser(error) }],
            isError: true,
          };
        }
        throw error;
      }
    },
  );

  server.tool(
    "get_task",
    "Get full details of a single task including body, dates, reminder, and categories. Body HTML is converted to plain text.",
    GetTaskParams.shape,
    async (params) => {
      try {
        const parsed = GetTaskParams.parse(params);
        const { base } = resolveTodoPath(parsed.user_id, parsed.list_id);
        const url = `${base}/lists/${parsed.list_id}/tasks/${parsed.task_id}`;

        // Note: /tasks endpoint does NOT support $select with 'title' field
        const task = (await graphClient.api(url).get()) as Record<string, unknown>;

        const text = formatTaskDetail(task, config.limits.maxBodyLength);
        logger.info({ tool: "get_task" }, "get_task completed");
        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        if (error instanceof McpToolError) {
          return {
            content: [{ type: "text" as const, text: formatErrorForUser(error) }],
            isError: true,
          };
        }
        throw error;
      }
    },
  );
}
