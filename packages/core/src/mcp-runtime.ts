import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type McpHttpHandler,
  type McpRequestContext,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { agentResults } from './agent-results.js';
import { MultiplayerGroupInUseError, RequestFailure, RoutingFailure, StudioOperationError } from './bridge-service.js';
import { registerResourceHandlers } from './mcp-compat.js';
import { OpenCloudOperationError } from './opencloud-client.js';
import { StudioLaunchPreDispatchError } from './studio-instance-manager.js';
import type { RobloxStudioTools } from './tools/index.js';
import { ReferenceUploadError } from './tools/reference-uploads.js';
import type { ToolDefinition } from './tools/definitions.js';

export type ProtocolEra = McpRequestContext['era'];

export interface ToolInvocationContext {
  signal: AbortSignal;
}

export interface McpRuntimeConfig {
  name: string;
  version: string;
  tools: ToolDefinition[];
}

export interface McpRuntimeOptions {
  config: McpRuntimeConfig;
  getTools: () => RobloxStudioTools;
  invoke: (
    tools: RobloxStudioTools,
    name: string,
    args: Record<string, unknown>,
    context: ToolInvocationContext,
  ) => Promise<unknown>;
  allowedTools?: ReadonlySet<string>;
  era: ProtocolEra;
  compact?: boolean;
  deferTools?: boolean;
}

type ResultContent =
  | { type: 'text'; text: string; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

type ToolResultLike = {
  content?: ResultContent[];
  structuredContent?: unknown;
  isError?: boolean;
};

const INTERNAL_ENVELOPE_KEYS: Record<string, true> = {
  bundleModifiedAt: true,
  bundlePath: true,
  bundleSha256: true,
  connectedAt: true,
  debug: true,
  diagnostics: true,
  internal: true,
  lastActivity: true,
  transportPeerId: true,
  pluginVariant: true,
  pluginVersion: true,
  serverVersion: true,
};

const TEXT_RESULT_TOOLS = new Set(['get_roblox_docs']);

// These cover the edit / play / inspect loop without a discovery round trip.
// This is a presentation choice, NOT an allowlist: filter by edition first.
const COMMON_TOOLS = new Set([
  'get_connected_instances', 'get_place_info', 'get_request_status',
  'search_objects', 'get_project_structure', 'get_instance_properties', 'get_attributes',
  'grep_scripts', 'get_script_source', 'set_script_source', 'edit_script_lines',
  'insert_script_lines', 'delete_script_lines', 'set_properties', 'selection',
  'execute_luau', 'solo_playtest', 'eval_server_runtime', 'eval_client_runtime',
  'get_runtime_logs', 'capture_screenshot', 'get_roblox_docs',
]);

// These remain in the inspector catalog because they do not mutate the
// DataModel, but they can write caller-selected files on the MCP host.
const SIDE_EFFECTING_READ_TOOLS = new Set([
  'capture_micro_profiler',
  'capture_script_profiler',
  'capture_video',
  'export_rbxm',
  'selection',
]);
const NON_DESTRUCTIVE_SIDE_EFFECT_TOOLS = new Set([
  'capture_device_matrix',
  'generate_model',
  'import_rbxm',
  'insert_asset',
  'insert_script_lines',
  'upload_asset',
  'selection',
]);
const IDEMPOTENT_WRITE_TOOLS = new Set([
  'capture_device_matrix',
  'export_rbxm',
  'reset_simulation_state',
  'set_device_simulator',
  'set_network_profile',
  'set_properties',
  'set_script_source',
  'selection',
]);
const OPEN_WORLD_TOOLS = new Set([
  'eval_client_runtime',
  'eval_server_runtime',
  'execute_luau',
  'generate_model',
  'get_asset_details',
  'get_asset_thumbnail',
  'get_roblox_docs',
  'insert_asset',
  'manage_experience',
  'manage_monetization',
  'preview_asset',
  'search_assets',
  'upload_asset',
]);
const STRUCTURED_OBJECT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
} as const;

function compactPublicValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactPublicValue);
  if (!value || typeof value !== 'object') return value;

  // Nested objects can contain user-defined keys (attributes, properties, etc.).
  // Only omit undefined values; fromEntries also preserves own "__proto__" keys.
  return Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .map(([key, child]) => [key, compactPublicValue(child)]));
}

function compactPublicEnvelope(value: object): Record<string, unknown> {
  // Metadata names are reserved on the tool response envelope, not its payload.
  // Producers of nested server metadata must explicitly project public fields.
  return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => child !== undefined && !Object.hasOwn(INTERNAL_ENVELOPE_KEYS, key))
    .map(([key, child]) => [key, compactPublicValue(child)]));
}

function asStructuredObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return compactPublicEnvelope(value);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    return asStructuredObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * Converts the historic JSON-in-text result shape into the lean 2026 MCP shape.
 * Modern clients receive JSON once in structuredContent (the MCP handler adds it
 * back as text on failures; see withErrorText); legacy clients keep the text
 * projection required by older SDKs. Human-readable text and media survive.
 */
export function normalizeToolResult(raw: unknown, era: ProtocolEra, compactTool?: string): CallToolResult {
  const result = (raw && typeof raw === 'object' ? raw : {}) as ToolResultLike;
  const originalContent = Array.isArray(result.content) ? result.content : [];
  let parsed: Record<string, unknown> | undefined;
  const jsonTextIndex = originalContent.findIndex((block) => {
    if (block.type !== 'text' || typeof block.text !== 'string') return false;
    parsed = parseJsonObject(block.text);
    return parsed !== undefined;
  });
  const structured = asStructuredObject(result.structuredContent) ?? parsed;

  if (!structured) {
    return {
      content: originalContent as CallToolResult['content'],
      ...(result.isError ? { isError: true } : {}),
    };
  }

  // Handler failures are returned as data, not necessarily thrown. Only inspect
  // the response envelope: nested Luau return values and logs are ordinary data.
  const isError = result.isError
    || structured.success === false
    || (typeof structured.error === 'string' && structured.error.length > 0);

  if (compactTool && !isError && originalContent.length === (jsonTextIndex < 0 ? 0 : 1)) {
    const projected = agentResults.get(compactTool)?.safeParse(structured);
    if (projected?.success) return { content: [{ type: 'text', text: projected.data }] };
  }

  const content = era === 'modern'
    ? originalContent.filter((_, index) => index !== jsonTextIndex)
    : [
        { type: 'text' as const, text: JSON.stringify(structured) },
        ...originalContent.filter((_, index) => index !== jsonTextIndex),
      ];

  return {
    content: content as CallToolResult['content'],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  };
}

// Clients such as Claude Code show a failed call's text content and ignore its
// structuredContent, so an error with no text block reaches the user as
// "Unknown error". Keep the error JSON as text on MCP failures.
function withErrorText(result: CallToolResult): CallToolResult {
  if (!result.isError || !result.structuredContent || result.content.some((block) => block.type === 'text')) {
    return result;
  }
  return {
    ...result,
    content: [{ type: 'text', text: JSON.stringify(result.structuredContent) }, ...result.content],
  };
}

function publicRoutingError(error: RoutingFailure): Record<string, unknown> {
  return {
    error: error.routingError.code,
    message: error.routingError.message,
    count: error.routingError.data.count,
    instances: error.routingError.data.instances.map((instance) => ({
      instance_id: instance.id,
      multiplayer_group_id: instance.multiplayerGroupId,
      place_id: instance.placeId,
      place_name: instance.placeName,
      peers: instance.peers,
    })),
    multiplayer_groups: error.routingError.data.multiplayerGroups.map((group) => ({
      multiplayer_group_id: group.id,
      controller_instance_id: group.controllerInstanceId,
      instances: group.instances,
    })),
  };
}

export function publicToolErrorBody(name: string, error: unknown): Record<string, unknown> {
  if (error instanceof MultiplayerGroupInUseError) {
    return { error: error.code, message: error.message, multiplayer_group_id: error.groupId };
  }
  if (error instanceof StudioLaunchPreDispatchError) {
    return compactPublicEnvelope(error.toResponseBody());
  }
  if (error instanceof RoutingFailure) return publicRoutingError(error);
  if (error instanceof RequestFailure) {
    return { error: error.code, message: error.message.slice(0, 500), ...error.details };
  }
  if (error instanceof StudioOperationError) {
    return { error: error.code, message: error.message.slice(0, 500), ...error.details };
  }
  if (error instanceof OpenCloudOperationError) {
    return {
      error: 'asset_upload_failed',
      message: error.providerMessage.slice(0, 500),
      ...(error.providerCode !== undefined ? { provider_code: error.providerCode } : {}),
      operation_path: error.operationPath,
    };
  }
  if (error instanceof ReferenceUploadError) {
    return { error: error.code, message: error.message.slice(0, 500) };
  }

  console.error(`[tool:${name}]`, error);
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Tool execution failed.';
  return { error: 'tool_failed', message: message.slice(0, 500) };
}

function concise(text: string, maxLength: number, firstSentence = false): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const sentenceEnd = firstSentence ? normalized.search(/\.(?:\s|$)/) : -1;
  const candidate = sentenceEnd >= 0 ? normalized.slice(0, sentenceEnd + 1) : normalized;
  if (candidate.length <= maxLength) return candidate;
  const textBudget = maxLength - 1;
  const clipped = candidate.slice(0, textBudget + 1);
  const wordEnd = clipped.lastIndexOf(' ');
  return `${clipped.slice(0, wordEnd > textBudget / 2 ? wordEnd : textBudget).trimEnd()}…`;
}

function compactSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => compactSchema(entry));
  if (!value || typeof value !== 'object') return value;

  const compact: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) continue;
    if (key === 'description' && typeof child === 'string') {
      compact[key] = concise(child, 64);
      continue;
    }
    compact[key] = compactSchema(child);
  }
  return compact;
}

export function toolAnnotations(definition: ToolDefinition): ToolAnnotations {
  const readOnly = definition.category === 'read'
    && !SIDE_EFFECTING_READ_TOOLS.has(definition.name);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && !NON_DESTRUCTIVE_SIDE_EFFECT_TOOLS.has(definition.name),
    idempotentHint: readOnly || IDEMPOTENT_WRITE_TOOLS.has(definition.name),
    openWorldHint: OPEN_WORLD_TOOLS.has(definition.name),
  };
}

export function publicToolDefinition(definition: ToolDefinition) {
  const outputSchema = definition.outputSchema
    ?? (TEXT_RESULT_TOOLS.has(definition.name) ? undefined : STRUCTURED_OBJECT_SCHEMA);
  return {
    name: definition.name,
    description: concise(definition.description, 120, true),
    inputSchema: compactSchema(definition.inputSchema) as Record<string, unknown>,
    ...(outputSchema ? { outputSchema } : {}),
    annotations: definition.annotations ?? toolAnnotations(definition),
  };
}

/** Shared routing and workflow guidance that should be added to the client prompt once. */
export function serverInstructions(definitions: readonly ToolDefinition[]): string {
  const names = new Set(definitions.map((definition) => definition.name));
  const has = (...toolNames: string[]) => toolNames.every((name) => names.has(name));
  const instructions = ['Use canonical DataModel paths returned by tools.'];

  if (has('get_connected_instances')) {
    instructions.push(
      'For multiple Studios, use get_connected_instances and pass instance_id. A role-suffixed multiplayer ID selects that peer; avoid conflicting targets.',
    );
  }
  if (has('get_request_status', 'execute_luau', 'set_properties')) {
    instructions.push(
      'For retryable writes use a unique operation_id. On timeout check get_request_status with that ID and wait_ms before retrying. Only identical arguments deduplicate, within this server session for five minutes; payloads may expire sooner. Unknown status, handler progress and delivery do not prove execution or nonexecution. Check executionOutcome. Timeout or cancellation never rolls back a write.',
    );
  }
  if (has('search_objects', 'get_project_structure', 'grep_scripts', 'execute_luau')) {
    instructions.push(
      'Discover with search_objects, get_project_structure or grep_scripts. Use execute_luau for custom traversal or bulk edits.',
    );
  }
  if (has('get_script_source', 'set_script_source', 'edit_script_lines')) {
    instructions.push(
      'Pass the get_script_source revision as expected_revision on writes to reject stale or repeated edits. Batch replacements in edit_script_lines; reserve set_script_source for whole scripts.',
    );
  }
  if (has('solo_playtest', 'multiplayer_playtest', 'get_runtime_logs')) {
    instructions.push(
      'Start solo_playtest or multiplayer_playtest before targeting a live server or client. Read runtime output with get_runtime_logs.',
    );
  }
  if (has('eval_server_runtime', 'eval_client_runtime')) {
    instructions.push('Pass wait_until to eval_server_runtime or eval_client_runtime instead of sleeping until game state changes.');
  }
  if (has('get_request_status', 'solo_playtest')) {
    instructions.push(
      'For state=pending collect requestId with get_request_status; never repeat the call.',
    );
  }
  if (has('search_assets', 'preview_asset', 'insert_asset')) {
    instructions.push('Search and preview untrusted Creator Store assets before inserting them.');
  }
  if (has('capture_screenshot', 'simulate_mouse_input')) {
    instructions.push('Capture a screenshot before sending mouse input so its pixel coordinates match the viewport.');
  }
  if (has('capture_video', 'capture_screenshot')) {
    instructions.push('For motion use capture_video or a capture_screenshot contact sheet (frames with grid).');
  }
  if (has('selection', 'capture_screenshot')) {
    instructions.push(
      'Use selection action=view before capture_screenshot when the viewport must frame a specific instance.',
    );
  }
  if (has('get_roblox_docs')) {
    instructions.push('Use get_roblox_docs instead of guessing unfamiliar engine or Luau APIs.');
  }

  instructions.push('Read robloxstudio://tool-guides for detailed workflows and safety notes.');
  return instructions.join(' ');
}

// fromJsonSchema's default Ajv retains schemas by object identity. Compacting
// inputs for every POST would add a new cache entry per tool per request.
// Keep both the validator and the prepared schemas local to this catalog.
function createToolCatalog(compact = false) {
  const validator = new AjvJsonSchemaValidator();

  function compile(definition: ToolDefinition) {
    const { name, description, inputSchema, outputSchema, annotations } = publicToolDefinition(definition);
    const compactTool = compact && agentResults.has(name) ? name : undefined;
    return {
      compactTool,
      config: {
        description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(inputSchema, validator),
        ...(outputSchema && !compactTool
          ? { outputSchema: fromJsonSchema<Record<string, unknown>>(outputSchema as Record<string, unknown>, validator) }
          : {}),
        annotations,
      },
    };
  }

  const compiled = new Map<ToolDefinition, ReturnType<typeof compile>>();
  return {
    validator,
    get(definition: ToolDefinition) {
      let tool = compiled.get(definition);
      if (!tool) {
        tool = compile(definition);
        compiled.set(definition, tool);
      }
      return tool;
    },
  };
}

export function createToolServer(options: McpRuntimeOptions): McpServer {
  return buildToolServer(options, createToolCatalog(options.compact));
}

function buildToolServer(options: McpRuntimeOptions, catalog: ReturnType<typeof createToolCatalog>): McpServer {
  const definitions = options.config.tools.filter(
    (definition) => !options.allowedTools || options.allowedTools.has(definition.name),
  );
  const deferred = new Map(definitions
    .filter(d => options.deferTools && !COMMON_TOOLS.has(d.name))
    .map(d => [d.name, d]));
  const server = new McpServer({
    name: options.config.name,
    version: options.config.version,
  }, {
    instructions: serverInstructions(definitions) + (deferred.size
      ? ' For specialized tools, call load_tool with a listed name, then call the newly available tool.'
      : ''),
  });
  registerResourceHandlers(server);

  function register(definition: ToolDefinition) {
    const { config, compactTool } = catalog.get(definition);
    server.registerTool(
      definition.name,
      config,
      async (args, context) => {
        try {
          const raw = await options.invoke(
            options.getTools(),
            definition.name,
            args as Record<string, unknown>,
            { signal: context.mcpReq.signal },
          );
          return withErrorText(normalizeToolResult(raw, options.era, compactTool));
        } catch (error) {
          return withErrorText(normalizeToolResult({
            content: [{ type: 'text', text: JSON.stringify(publicToolErrorBody(definition.name, error)) }],
            isError: true,
          }, options.era));
        }
      },
    );
  }

  for (const definition of definitions) {
    if (!deferred.has(definition.name)) register(definition);
  }
  if (deferred.size) {
    // Register the real tool (including its own annotations and validation)
    // on this connection. Never dispatch a write through a read-only loader.
    const loaded = new Set<string>();
    server.registerTool('load_tool', {
      description: 'Use to add a specialized tool to this session without running it.',
      inputSchema: fromJsonSchema<{ name: string }>({
        type: 'object', additionalProperties: false, required: ['name'],
        properties: { name: { type: 'string', enum: [...deferred.keys()], description: 'Tool to expose.' } },
      }, catalog.validator),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ name }) => {
      const definition = deferred.get(name);
      if (!definition) return { isError: true, content: [{ type: 'text', text: 'Unknown or unavailable tool.' }] };
      if (!loaded.has(name)) {
        register(definition);
        loaded.add(name);
      }
      return { content: [{ type: 'text', text: `${name} available.` }] };
    });
  }
  return server;
}

// HTTP is stateless and shared with programmatic consumers. Tool activation
// requires a connection that persists across requests.
export function createToolHttpHandler(options: Omit<McpRuntimeOptions, 'era' | 'deferTools' | 'compact'>): McpHttpHandler {
  // Share only the catalog. Each exchange owns its server, transport and signal.
  const catalog = createToolCatalog();
  return createMcpHandler(
    (context) => buildToolServer({ ...options, era: context.era }, catalog),
    {
      responseMode: 'json',
      onerror: (error) => console.error('[mcp:http]', error),
    },
  );
}
