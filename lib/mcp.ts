import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { existsSync } from "node:fs";
import path from "node:path";
import { asSchema, jsonSchema, type JSONSchema7, type ToolSet } from "ai";
import { t } from "@/lib/i18n";

/**
 * MCP servers the chat agent can call as tools.
 *
 * Servers come from two places and both are optional, so the app starts fine
 * (with just no extra tools) when nothing is configured:
 *
 * 1. Built-in servers below, switched on by their own env vars.
 * 2. `MCP_SERVERS`, a JSON object of `{ "<name>": <server> }` where a server is
 *    either `{ "url": "...", "headers": {...} }` (remote, Streamable HTTP) or
 *    `{ "command": "...", "args": [...], "env": {...} }` (local stdio process).
 *    Example: MCP_SERVERS={"notes":{"url":"https://notes.example.com/mcp","headers":{"Authorization":"Bearer ..."}}}
 *
 * A server that fails to start or list its tools is logged and skipped; it
 * never takes the chat down.
 */

/**
 * Which of a server's tools a person must allow before they run:
 *
 * - `requireApproval`: "all" (the default, so a new server is safe), "none", or a list of
 *   regular expressions matched against the tool name.
 * - `allowTools`: an allow list of tools that never ask, applied on top of `requireApproval`.
 *   Each entry is a tool name, where `*` matches any run of characters
 *   (e.g. `"wanderlog_get_*"` or `"list_trips"`). Use it to let a server's read-only tools through
 *   while everything else keeps asking.
 *
 * A person can still allow an asking tool for the rest of one conversation from its approval card.
 */
export type McpServerConfig = (
  | { url: string; headers?: Record<string, string> }
  | { command: string; args?: string[]; env?: Record<string, string> }
) & {
  requireApproval?: "all" | "none" | string[];
  allowTools?: string[];
  /**
   * Tools that are not offered to the model at all. Every tool declaration is sent on every model
   * step, so tools nobody uses only cost tokens.
   */
  hideTools?: string[];
  /**
   * Cut tool results at this many characters instead of `MCP_MAX_RESULT_CHARS`. A server whose records are
   * verbose (the budget tracker's transactions) needs more, or a page is cut mid-way and the model
   * answers by asking for smaller and smaller pages.
   */
  maxResultChars?: number;
  /** Shorter replacement descriptions by tool name (a long description is paid for on every step). */
  toolDescriptions?: Record<string, string>;
  /**
   * Shorter descriptions for the tools' arguments, by argument name (applied to every tool of the
   * server that has that argument). An empty string removes the description, for names that explain themselves.
   */
  paramDescriptions?: Record<string, string>;
};

/** Tool results longer than this are cut before they reach the chat, the DB or the model. */
export const MAX_TOOL_RESULT_CHARS =
  Number(process.env.MCP_MAX_RESULT_CHARS) || 8000;

// Third-party servers are installed in ./mcp-servers (see its package.json and the Dockerfile).
const MCP_SERVERS_DIR =
  process.env.MCP_SERVERS_DIR ?? path.join(process.cwd(), "mcp-servers");

/**
 * Wanderlog has no public API, so this uses the unofficial `wanderlog-mcp`
 * (github.com/shaikhspeare/wanderlog-mcp), which signs in with the account's
 * `connect.sid` session cookie.
 */
/** Guides and the trip link are not used by the family. */
const WANDERLOG_HIDDEN_TOOLS = ["wanderlog_search_guides", "wanderlog_get_guide", "wanderlog_get_trip_url"];

/**
 * The package's own descriptions run to several paragraphs of itinerary-writing advice, which would
 * be sent on every step of every chat. These say what each tool does; each tool's arguments keep
 * their own descriptions.
 */
const WANDERLOG_DESCRIPTIONS: Record<string, string> = {
  wanderlog_list_trips: "List the user's Wanderlog trips with title, dates and trip_key (the key the other tools need).",
  wanderlog_get_trip:
    "Get one trip's itinerary: hotels, places to visit and each day's places. Use 'concise' to summarize and 'detailed' for addresses, phone numbers and hotel dates. Needs trip_key (from list_trips).",
  wanderlog_search_places:
    "Search for restaurants, attractions, hotels and other places near a trip's destination. Returns candidates; use add_place to add one.",
  wanderlog_create_trip: "Create an empty trip for a destination and date range, with one section per day.",
  wanderlog_add_place:
    "Add a place to a trip's day or its places-to-visit list. 'note' and start/end time can be set on the place itself.",
  wanderlog_add_hotel: "Add a hotel booking with check-in and check-out dates.",
  wanderlog_add_note: "Add a free-standing text note between places on a day (use add_place's note for a note about one place).",
  wanderlog_add_checklist: "Add a checklist to the trip or to one day.",
  wanderlog_annotate_place: "Set a note and/or start/end time on a place already in the trip.",
  wanderlog_add_expense: "Add a budget expense linked to a place that is already in the trip.",
  wanderlog_remove_place:
    "Remove a place, flight, train or hotel by name or reference (e.g. 'the hotel', 'Gardens on day 3', '2nd Gardens'). Asks which one if ambiguous.",
  wanderlog_edit_note:
    "Find and replace text in notes, place notes and checklist items. Case-insensitive; lists the matches if there are several.",
  wanderlog_remove_note: "Delete a note by matching part of its text, optionally on one day.",
  wanderlog_update_trip_dates:
    "Change a trip's date range. Refuses if days with content would be removed, unless force is true.",
  wanderlog_rename_day: "Set the heading of one day (an empty heading resets it).",
};

/** Argument descriptions repeat on every tool ("The trip to add to. Use wanderlog_list_trips ..."); these are the short forms. */
const WANDERLOG_PARAM_DESCRIPTIONS: Record<string, string> = {
  trip_key: "From wanderlog_list_trips.",
  day: "'day 2', 'May 4' or YYYY-MM-DD. Omit for the Places to visit list.",
  response_format: "'concise' (default) or 'detailed'.",
  place: "Place name or reference (e.g. 'Sensō-ji', 'the hotel').",
  place_ref: "Place name or reference, e.g. 'the hotel', '2nd Gardens', 'Gardens on day 3'.",
  hotel: "Hotel name.",
  note: "Short practical note (transit, booking tips).",
  start_time: "HH:mm.",
  end_time: "HH:mm.",
  query: "",
  text: "",
  items: "",
  title: "",
  heading: "",
  destination: "",
  start_date: "YYYY-MM-DD.",
  end_date: "YYYY-MM-DD.",
  check_in: "YYYY-MM-DD.",
  check_out: "YYYY-MM-DD.",
  old_text: "",
  new_text: "",
  privacy: "",
  amount: "",
  category: "",
  description: "",
  date: "YYYY-MM-DD.",
  currency: "ISO code; default USD.",
  force: "Allow removing days that have content.",
};

function wanderlogServer(): McpServerConfig | undefined {
  const cookie = process.env.WANDERLOG_COOKIE?.trim();
  if (!cookie) return undefined;
  const entry = path.join(
    MCP_SERVERS_DIR,
    "node_modules/wanderlog-mcp/dist/index.js",
  );
  if (!existsSync(entry)) {
    console.warn(
      `[mcp] WANDERLOG_COOKIE is set but ${entry} is missing; run "npm ci" in mcp-servers/`,
    );
    return undefined;
  }
  // Only the cookie is passed on, not the rest of our environment (API keys etc.).
  return {
    command: process.execPath,
    args: [entry],
    env: { WANDERLOG_COOKIE: cookie },
    // The read-only tools (get/list/search) run without asking; add/edit/remove/move/... still ask.
    allowTools: ["wanderlog_get_*", "wanderlog_list_*", "wanderlog_search_*"],
    hideTools: WANDERLOG_HIDDEN_TOOLS,
    toolDescriptions: WANDERLOG_DESCRIPTIONS,
    paramDescriptions: WANDERLOG_PARAM_DESCRIPTIONS,
  };
}

/**
 * Meta's official Ads MCP server (beta, Streamable HTTP): insights and benchmarks, plus creating and
 * changing campaigns, ad sets and ads (new ones are created PAUSED). It authenticates with a user or
 * system user access token sent as a Bearer header (scopes `ads_mcp_management` + `ads_management`).
 */
function metaAdsServer(): McpServerConfig | undefined {
  const token = process.env.META_ADS_ACCESS_TOKEN?.trim();
  if (!token) return undefined;
  return {
    url: process.env.META_ADS_MCP_URL?.trim() || "https://mcp.facebook.com/ads",
    headers: { Authorization: `Bearer ${token}` },
    // Reading ad data runs without asking; every create, update and activate call still asks.
    allowTools: ["ads_get_*", "ads_insights_*", "ads_catalog_get_*"],
  };
}

/**
 * The family budget tracker (github.com/Gadol21-Org/budget-tracking), which serves MCP over stateless
 * Streamable HTTP at `/mcp` with no login of its own: it is only reachable from containers on the VM's
 * `budget-internal` Docker network (deploy.sh attaches this app to it and sets this variable to
 * `http://budget-tracking:3000/mcp`). Off when the variable is unset.
 */
function budgetServer(): McpServerConfig | undefined {
  const url = process.env.BUDGET_MCP_URL?.trim();
  if (!url) return undefined;
  return {
    url,
    // The read-only tools (get/list) run without asking; create/update/delete still ask.
    allowTools: ["get_transaction", "list_*"],
    // 100 transactions with all their metadata are about 40k characters; 8000 cut a page after ~20.
    maxResultChars: 40000,
  };
}

function parseExtraServers(): Record<string, McpServerConfig> {
  const raw = process.env.MCP_SERVERS?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed;
  } catch {}
  console.warn("[mcp] MCP_SERVERS is not a valid JSON object; ignoring it");
  return {};
}

export function getMcpServers(): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig | undefined> = {
    wanderlog: wanderlogServer(),
    meta_ads: metaAdsServer(),
    budget: budgetServer(),
    ...parseExtraServers(),
  };
  return Object.fromEntries(
    Object.entries(servers).filter(
      (entry): entry is [string, McpServerConfig] => !!entry[1],
    ),
  );
}

type McpResult = {
  content?: Array<{ type: string; text?: string; mimeType?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
};

export function truncate(text: string, max = MAX_TOOL_RESULT_CHARS): string {
  if (text.length <= max) return text;
  const omitted = text.length - max;
  return `${text.slice(0, max)}\n\n${t.mcp.truncated(omitted)}`;
}

/** Flattens an MCP tool result to plain text, so it reads well in the chat and costs few tokens. */
export function resultToText(result: unknown): string {
  const { content, structuredContent } = (result ?? {}) as McpResult;
  if (!Array.isArray(content)) {
    return typeof result === "string" ? result : JSON.stringify(result ?? null);
  }
  const parts = content.map((item) =>
    item.type === "text" && typeof item.text === "string"
      ? item.text
      : t.mcp.contentOmitted(item.mimeType ?? item.type),
  );
  const text = parts.join("\n").trim();
  return (
    text ||
    (structuredContent !== undefined
      ? JSON.stringify(structuredContent)
      : t.mcp.emptyResult)
  );
}

/** Copy of an input schema with its arguments' descriptions replaced (or dropped, for ""). */
function withParamDescriptions(tool: ToolSet[string], overrides: Record<string, string>): ToolSet[string] {
  const original = asSchema(tool.inputSchema as never);
  const schema = jsonSchema(
    async () => {
      const copy = structuredClone(await original.jsonSchema) as JSONSchema7;
      for (const [name, prop] of Object.entries(copy.properties ?? {})) {
        if (!(name in overrides) || typeof prop !== "object") continue;
        if (overrides[name]) prop.description = overrides[name];
        else delete prop.description;
      }
      return copy;
    },
    { validate: original.validate },
  );
  return { ...tool, inputSchema: schema } as typeof tool;
}

/** Drops the server's `hideTools`, swaps in its shorter `toolDescriptions` and `paramDescriptions`. */
function adjustTools(tools: ToolSet, config: McpServerConfig): ToolSet {
  const hidden = Array.isArray(config.hideTools) ? config.hideTools : [];
  const descriptions = config.toolDescriptions ?? {};
  const adjusted: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (hidden.some((pattern) => typeof pattern === "string" && matchesToolPattern(name, pattern))) continue;
    const description = descriptions[name];
    let next = description ? ({ ...tool, description } as typeof tool) : tool;
    if (config.paramDescriptions) next = withParamDescriptions(next, config.paramDescriptions);
    adjusted[name] = next;
  }
  return adjusted;
}

function limitResults(tools: ToolSet, max = MAX_TOOL_RESULT_CHARS): ToolSet {
  const wrapped: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    const execute = tool.execute;
    if (!execute) {
      wrapped[name] = tool;
      continue;
    }
    wrapped[name] = {
      ...tool,
      execute: async (...args: Parameters<typeof execute>) => {
        const result = await execute(...args);
        const text = truncate(resultToText(result), max);
        // Thrown, so the chat shows it as a failed call instead of a result.
        if ((result as McpResult)?.isError) throw new Error(text);
        return text;
      },
    } as typeof tool;
  }
  return wrapped;
}

async function connect(
  name: string,
  config: McpServerConfig,
): Promise<MCPClient> {
  return createMCPClient({
    name: `family-ai:${name}`,
    transport:
      "url" in config
        ? { type: "http", url: config.url, headers: config.headers }
        : new StdioMCPTransport({
            command: config.command,
            args: config.args,
            env: config.env,
          }),
  });
}

type Loaded = { client: MCPClient; tools: ToolSet };

// Names of loaded MCP tools that need a person's approval (filled in as servers load).
const approvalRequired = new Set<string>();

export function mcpToolRequiresApproval(toolName: string): boolean {
  return approvalRequired.has(toolName);
}

/** Matches a whole tool name against an `allowTools` entry, where `*` stands for any characters. */
export function matchesToolPattern(toolName: string, pattern: string): boolean {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "i").test(toolName);
}

export function needsApproval(
  toolName: string,
  config: Pick<McpServerConfig, "requireApproval" | "allowTools">,
): boolean {
  // A malformed `allowTools` in MCP_SERVERS is ignored, so those tools keep asking.
  if (
    Array.isArray(config.allowTools) &&
    config.allowTools.some(
      (pattern) => typeof pattern === "string" && matchesToolPattern(toolName, pattern),
    )
  )
    return false;
  const rule = config.requireApproval ?? "all";
  if (rule === "all") return true;
  if (rule === "none") return false;
  return rule.some((pattern) => new RegExp(pattern, "i").test(toolName));
}

// One long-lived connection per server, shared by all requests of this Node process
// (a stdio server is a child process, too slow to start for every message).
const loaded = new Map<string, Promise<Loaded>>();

/** The AI SDK's error once a client was closed, e.g. a stdio server process that exited. */
export function isClosedClientError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /closed client|client is closed|connection closed/i.test(message);
}

/**
 * If a call fails because the shared client is closed, drop it, reconnect and retry the call once,
 * so a dead server does not stay broken until the whole app restarts.
 */
function withReconnect(name: string, config: McpServerConfig, current: Loaded): ToolSet {
  const wrapped: ToolSet = {};
  for (const [toolName, tool] of Object.entries(current.tools)) {
    const execute = tool.execute;
    if (!execute) {
      wrapped[toolName] = tool;
      continue;
    }
    wrapped[toolName] = {
      ...tool,
      execute: async (...args: Parameters<typeof execute>) => {
        try {
          return await execute(...args);
        } catch (error) {
          if (!isClosedClientError(error)) throw error;
          console.warn(`[mcp] ${name} client was closed; reconnecting`);
          const stale = loaded.get(name);
          if (stale && (await stale.catch(() => undefined)) === current) loaded.delete(name);
          const fresh = await load(name, config);
          const retry = fresh.tools[toolName]?.execute;
          if (!retry) throw error;
          return retry(...args);
        }
      },
    } as typeof tool;
  }
  return wrapped;
}

function load(name: string, config: McpServerConfig): Promise<Loaded> {
  let pending = loaded.get(name);
  if (!pending) {
    pending = (async () => {
      const client = await connect(name, config);
      try {
        const tools = limitResults(
          adjustTools(await client.tools(), config),
          config.maxResultChars,
        ) as ToolSet;
        for (const toolName of Object.keys(tools)) {
          if (needsApproval(toolName, config))
            approvalRequired.add(toolName);
        }
        const result: Loaded = { client, tools };
        result.tools = withReconnect(name, config, result);
        return result;
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
    })();
    // A failed start is forgotten, so the next message tries again.
    pending.catch(() => loaded.delete(name));
    loaded.set(name, pending);
  }
  return pending;
}

/** A server that has not answered by then is skipped for this message, so it cannot hang the chat. */
const MCP_LOAD_TIMEOUT_MS = 8000;

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${MCP_LOAD_TIMEOUT_MS / 1000}s`)), MCP_LOAD_TIMEOUT_MS);
    promise.then(
      (value) => (clearTimeout(timer), resolve(value)),
      (error) => (clearTimeout(timer), reject(error)),
    );
    // The connection attempt keeps going and is reused by the next message if it finishes.
    promise.catch(() => {});
  });
}

/** Tools from every configured MCP server, or `{}` when none are configured or reachable. */
export async function getMcpTools(): Promise<ToolSet> {
  const entries = Object.entries(getMcpServers());
  const results = await Promise.all(
    entries.map(async ([name, config]) => {
      try {
        return (await withTimeout(load(name, config))).tools;
      } catch (error) {
        console.error(
          `[mcp] ${name} unavailable:`,
          error instanceof Error ? error.message : error,
        );
        return {};
      }
    }),
  );
  const tools: ToolSet = {};
  for (const [index, serverTools] of results.entries()) {
    for (const [toolName, tool] of Object.entries(serverTools)) {
      if (toolName in tools) {
        console.warn(
          `[mcp] duplicate tool "${toolName}" from ${entries[index][0]} ignored`,
        );
        continue;
      }
      tools[toolName] = tool;
    }
  }
  return tools;
}
