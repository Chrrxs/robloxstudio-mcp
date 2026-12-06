import express from 'express';
import type { ErrorRequestHandler, Express } from 'express';
import http from 'http';
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { MAX_SCRIPT_EDITS, RobloxStudioTools } from './tools/index.js';
import type { ScriptEdit } from './tools/index.js';
import { BridgeService, isValidOperationId, MAX_OPERATION_WAIT_MS, MultiplayerGroupInUseError, PRIMARY_PROXY_FEATURES, RequestFailure, RoutingFailure } from './bridge-service.js';
import type { PluginVersionRejection, PublicStudioInstance, PublicStudioPeer, RegisterPeerResult } from './bridge-service.js';
import type { ToolDefinition } from './tools/definitions.js';
import { createToolHttpHandler, normalizeToolResult, publicToolErrorBody } from './mcp-runtime.js';
import type { ToolInvocationContext } from './mcp-runtime.js';
import { tokensMatch } from './auth.js';
import { StudioLaunchPreDispatchError } from './studio-instance-manager.js';
import { HTTP_BODY_LIMIT_BYTES } from './http-body-limits.js';
import { BROKER_YIELD_PATH } from './broker-lifetime.js';
import type { BrokerControl } from './broker-lifetime.js';
import {
  WebSocketStudioTransport,
  MAX_ACTIVE_STUDIO_SOCKETS,
  MAX_STUDIO_FRAME_BYTES,
  STUDIO_PROTOCOL_VERSION,
  type StudioStatusEvent,
} from './studio-transport.js';

export interface HttpSecurityOptions {
  /** When set, tool-invoking endpoints require this token. */
  authToken?: string;
  /** Where the token came from — used to build a helpful 401 message. */
  authTokenHint?: string;
  /** Origins allowed to make cross-origin (browser) requests. Default: none. */
  allowedOrigins?: string[];
}

export interface RobloxStudioHttpApp extends Express {
  isPluginConnected(): boolean;
  setMCPServerActive(active: boolean): void;
  isMCPServerActive(): boolean;
  trackMCPActivity(): void;
  closeMcpHandler(): Promise<void> | undefined;
  attachStudioTransport(server: http.Server): void;
  cleanup(): Promise<void>;
}

interface StreamableHttpConfig {
  name: string;
  version: string;
  tools: ToolDefinition[];
}

// Explicit wire endpoints: public tool names do not always match Studio handlers.
// Never grant execute-luau through a read tool that happens to use generated Luau.
const TOOL_PROXY_ENDPOINTS: Record<string, readonly string[]> = {
  get_place_info: ['/api/place-info'],
  search_objects: ['/api/search-objects'],
  get_instance_properties: ['/api/instance-properties'],
  get_project_structure: ['/api/project-structure'],
  set_properties: ['/api/set-properties'],
  get_script_source: ['/api/get-script-source'],
  set_script_source: ['/api/set-script-source'],
  edit_script_lines: ['/api/edit-script-lines'],
  insert_script_lines: ['/api/insert-script-lines'],
  delete_script_lines: ['/api/delete-script-lines'],
  get_attributes: ['/api/get-attributes'],
  selection: ['/api/get-selection', '/api/set-selection', '/api/focus-viewport'],
  execute_luau: ['/api/execute-luau'],
  eval_server_runtime: ['/api/eval-runtime'],
  eval_client_runtime: ['/api/eval-runtime'],
  grep_scripts: ['/api/grep-scripts'],
  solo_playtest: ['/api/start-playtest', '/api/stop-playtest', '/api/multiplayer-test-state'],
  multiplayer_playtest: [
    '/api/multiplayer-test-start', '/api/multiplayer-test-add-players',
    '/api/multiplayer-test-leave-client', '/api/multiplayer-test-end', '/api/multiplayer-test-state',
  ],
  get_runtime_logs: ['/api/get-runtime-logs'],
  capture_script_profiler: ['/api/capture-script-profiler'],
  capture_micro_profiler: ['/api/capture-micro-profiler', '/api/micro-profiler-read', '/api/micro-profiler-release'],
  breakpoints: ['/api/breakpoints'],
  insert_asset: ['/api/insert-asset'],
  generate_model: ['/api/generate-model'],
  preview_asset: ['/api/preview-asset'],
  capture_screenshot: ['/api/capture-studio', '/api/capture-screenshot', '/api/capture-begin', '/api/capture-read', '/api/capture-markers'],
  capture_video: ['/api/capture-markers'],
  simulate_mouse_input: ['/api/simulate-mouse-input'],
  simulate_keyboard_input: ['/api/simulate-keyboard-input'],
  get_memory_breakdown: ['/api/get-memory-breakdown'],
  get_scene_analysis: ['/api/get-scene-analysis'],
  export_rbxm: ['/api/export-rbxm'],
  import_rbxm: ['/api/import-rbxm'],
  find_and_replace_in_scripts: ['/api/find-and-replace-in-scripts'],
  get_simulation_state: ['/api/get-network-simulation-state', '/api/get-device-simulator-state'],
  get_device_simulator_state: ['/api/get-device-simulator-state'],
  manage_monetization: ['/api/place-info'],
  manage_experience: ['/api/place-info'],
};

type PassiveStudioPeer = Omit<PublicStudioPeer, 'peerId'>;
type PassiveStudioInstance = Omit<PublicStudioInstance, 'peers'> & {
  peers: PassiveStudioPeer[];
};

function toPassivePeer(peer: PublicStudioPeer): PassiveStudioPeer {
  return {
    instanceId: peer.instanceId,
    multiplayerGroupId: peer.multiplayerGroupId,
    role: peer.role,
    placeId: peer.placeId,
    placeName: peer.placeName,
    placeKey: peer.placeKey,
    dataModelName: peer.dataModelName,
    isRunning: peer.isRunning,
    pluginVersion: peer.pluginVersion,
    pluginVariant: peer.pluginVariant,
    serverVersion: peer.serverVersion,
    lastActivity: peer.lastActivity,
    connectedAt: peer.connectedAt,
  };
}

function toPassiveInstance(instance: PublicStudioInstance): PassiveStudioInstance {
  return {
    id: instance.id,
    multiplayerGroupId: instance.multiplayerGroupId,
    placeId: instance.placeId,
    placeName: instance.placeName,
    peers: instance.peers.map(toPassivePeer),
  };
}

export type ToolHandler = (
  tools: RobloxStudioTools,
  body: any,
  context?: ToolInvocationContext,
) => Promise<any>;

type ParsedLineRange = {
  startLine?: number;
  endLine?: number;
};

/**
 * Normalize a line_range string into internal [startLine, endLine] coordinates.
 * Accepts "100-200", "100:200", open-ended "100-" / "-200", or a single "42".
 * Returns undefined when nothing usable is present.
 */
export function parseLineRange(lineRange: unknown): ParsedLineRange | undefined {
  const validLine = (line: number | undefined) => line === undefined || line >= 1;
  if (typeof lineRange === 'string') {
    const ranged = lineRange.match(/^\s*(\d+)?\s*[-:]\s*(\d+)?\s*$/);
    if (ranged) {
      const s = ranged[1] !== undefined ? parseInt(ranged[1], 10) : undefined;
      const e = ranged[2] !== undefined ? parseInt(ranged[2], 10) : undefined;
      if (!validLine(s) || !validLine(e)) return undefined;
      if (s !== undefined && e !== undefined && s > e) return undefined;
      if (s !== undefined || e !== undefined) return { startLine: s, endLine: e };
    }
    const single = lineRange.match(/^\s*(\d+)\s*$/);
    if (single) {
      const n = parseInt(single[1], 10);
      if (n < 1) return undefined;
      return { startLine: n, endLine: n };
    }
  }
  return undefined;
}

function optionalLineRange(body: any, toolName: string): ParsedLineRange {
  if (body.line_range === undefined) return {};
  const parsed = parseLineRange(body.line_range);
  if (!parsed) throw new Error(`${toolName} line_range must be a string like "42", "10-20", "10-", or "-20"`);
  return parsed;
}

function optionalLineAnchor(body: any, toolName: string): number | undefined {
  const parsed = optionalLineRange(body, toolName);
  if (parsed.startLine === undefined && parsed.endLine === undefined) return undefined;
  if (parsed.startLine === undefined || parsed.endLine === undefined || parsed.endLine !== parsed.startLine) {
    throw new Error(`${toolName} line_range must be a single line like "42"`);
  }
  return parsed.startLine;
}

function requiredClosedLineRange(body: any, toolName: string): { startLine: number; endLine: number } {
  const parsed = optionalLineRange(body, toolName);
  if (parsed.startLine === undefined || parsed.endLine === undefined) {
    throw new Error(`${toolName} requires line_range as "start-end" or a single line like "42"`);
  }
  return { startLine: parsed.startLine, endLine: parsed.endLine };
}

// edit_script_lines takes either one top-level old_string/new_string or an
// `edits` array; mixing them would leave which edit wins ambiguous.
function scriptEditsFromBody(body: Record<string, unknown>): ScriptEdit[] {
  const toolName = 'edit_script_lines';
  if (body.edits === undefined) {
    if (typeof body.old_string !== 'string' || typeof body.new_string !== 'string') {
      throw new Error(`Instance path, old_string, and new_string are required for ${toolName}`);
    }
    return [{ oldString: body.old_string, newString: body.new_string, startLine: optionalLineAnchor(body, toolName) }];
  }
  if (body.old_string !== undefined || body.new_string !== undefined || body.line_range !== undefined) {
    throw new Error(`${toolName} takes either edits or old_string/new_string/line_range, not both`);
  }
  if (!Array.isArray(body.edits) || body.edits.length === 0) {
    throw new Error(`${toolName} edits must be a nonempty array`);
  }
  if (body.edits.length > MAX_SCRIPT_EDITS) {
    throw new Error(`${toolName} accepts at most ${MAX_SCRIPT_EDITS} edits`);
  }
  return body.edits.map((edit: unknown, index: number): ScriptEdit => {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
      throw new Error(`${toolName} edits[${index}] must be an object`);
    }
    const fields = edit as Record<string, unknown>;
    if (typeof fields.old_string !== 'string' || typeof fields.new_string !== 'string') {
      throw new Error(`${toolName} edits[${index}] requires old_string and new_string`);
    }
    return {
      oldString: fields.old_string,
      newString: fields.new_string,
      startLine: optionalLineAnchor(fields, `${toolName} edits[${index}]`),
    };
  });
}

export const TOOL_HANDLERS: Record<string, ToolHandler> = {
  get_request_status: (tools, body, context) => tools.getRequestStatus(body.request_id, body.wait_ms, context?.signal),
  get_roblox_skills: (tools, body) => tools.getRobloxSkills(body.action, body.name),
  get_roblox_docs: (tools, body) => tools.getRobloxDocs(body.name, body.doc_type, body.section),
  get_place_info: (tools, body) => tools.getPlaceInfo(body.instance_id),
  search_objects: (tools, body) => tools.searchObjects(body.query, {
    searchType: body.searchType,
    propertyName: body.propertyName,
    path: body.path,
    className: body.className,
    maxResults: body.maxResults,
  }, body.instance_id),
  get_instance_properties: (tools, body) => tools.getInstanceProperties(body.instancePath, body.excludeSource, body.instance_id),
  get_project_structure: (tools, body) => tools.getProjectStructure(body.path, body.maxDepth, body.scriptsOnly, body.instance_id),
  set_properties: (tools, body) => tools.setProperties(body.instancePath, body.properties, body.instance_id, body.operation_id, {
    atomic: body.atomic,
    dryRun: body.dryRun,
  }),
  grep_scripts: (tools, body, context) => tools.grepScripts(body.pattern, {
    caseSensitive: body.caseSensitive,
    usePattern: body.usePattern,
    contextLines: body.contextLines,
    maxResults: body.maxResults,
    maxResultsPerScript: body.maxResultsPerScript,
    filesOnly: body.filesOnly,
    path: body.path,
    classFilter: body.classFilter,
  }, body.instance_id, context?.signal),
  get_script_source: (tools, body) => {
    const { startLine, endLine } = optionalLineRange(body, 'get_script_source');
    return tools.getScriptSource(body.instancePath, startLine, endLine, body.instance_id);
  },
  set_script_source: (tools, body) => tools.setScriptSource(body.instancePath, body.source, body.instance_id, body.operation_id, body.expected_revision),
  edit_script_lines: (tools, body) => tools.editScriptLines(body.instancePath, scriptEditsFromBody(body), {
    expectedRevision: body.expected_revision,
    dryRun: body.dry_run,
  }, body.instance_id, body.operation_id),
  insert_script_lines: (tools, body) => tools.insertScriptLines(
    body.instancePath, body.afterLine, body.newContent, body.instance_id, body.operation_id, body.expected_revision,
  ),
  delete_script_lines: (tools, body) => {
    const { startLine, endLine } = requiredClosedLineRange(body, 'delete_script_lines');
    return tools.deleteScriptLines(body.instancePath, startLine, endLine, body.instance_id, body.operation_id, body.expected_revision);
  },
  get_attributes: (tools, body) => tools.getAttributes(body.instancePath, body.instance_id),
  selection: (tools, body) => tools.selection(body.action, body, body.instance_id),
  execute_luau: (tools, body) => tools.executeLuau(body.code, body.target, body.instance_id, body.operation_id),
  eval_server_runtime: (tools, body, context) => tools.evalServerRuntime(body.code, body.instance_id, body.operation_id, {
    wait_until: body.wait_until,
    timeout_s: body.timeout_s,
    poll_ms: body.poll_ms,
  }, context?.signal),
  eval_client_runtime: (tools, body, context) => tools.evalClientRuntime(body.code, body.target, body.instance_id, body.operation_id, {
    wait_until: body.wait_until,
    timeout_s: body.timeout_s,
    poll_ms: body.poll_ms,
  }, context?.signal),
  set_network_profile: (tools, body) => tools.setNetworkProfile(body.profile, body.target, body.overrides, body.instance_id),
  get_simulation_state: (tools, body) => tools.getSimulationState(body.include, body.target, body.instance_id),
  reset_simulation_state: (tools, body) => tools.resetSimulationState(body.target, body.network, body.deviceSimulator, body.instance_id),
  get_device_simulator_state: (tools, body) => tools.getDeviceSimulatorState(body.target, body.deviceId, body.includeDeviceList, body.instance_id),
  set_device_simulator: (tools, body) => tools.setDeviceSimulator(body.target, body.deviceId, body.orientation, body.resolution, body.pixelDensity, body.scalingMode, body.stopSimulation, body.instance_id),
  capture_device_matrix: (tools, body) => tools.captureDeviceMatrix(body.entries, body.target, body.format, body.quality, body.settleSeconds, body.restoreAfter, body.instance_id),
  manage_instance: (tools, body) => tools.manageInstance(body),
  manage_monetization: (tools, body) => tools.manageMonetization(body, body.instance_id),
  manage_experience: (tools, body) => tools.manageExperience(body, body.instance_id),
  solo_playtest: (tools, body, context) => tools.soloPlaytest(
    body.action, body.mode, body.timeout, body.instance_id, body.ready_timeout_s, context?.signal,
  ),
  multiplayer_playtest: (tools, body, context) => tools.multiplayerPlaytest(
    body.action, body.numPlayers, body.target, body.testArgs, body.value, body.timeout, body.instance_id, body.ready_timeout_s,
    context?.signal,
  ),
  get_runtime_logs: (tools, body, context) => tools.getRuntimeLogs(body.instance_id, body.multiplayer_group_id, body.cursor, body.cursor_by_instance, body.tail, body.filter, context?.signal),
  capture_script_profiler: (tools, body) => tools.captureScriptProfiler(body.target, {
    duration_ms: body.duration_ms,
    frequency: body.frequency,
    max_functions: body.max_functions,
    min_total_us: body.min_total_us,
    filter: body.filter,
    include_native: body.include_native,
    include_plugin: body.include_plugin,
    output_path: body.output_path,
  }, body.instance_id),
  capture_micro_profiler: (tools, body) => tools.captureMicroProfiler(body.target, {
    action: body.action,
    duration_ms: body.duration_ms,
    input_path: body.input_path,
    focus: body.focus,
    filter: body.filter,
    max_timers: body.max_timers,
    min_total_us: body.min_total_us,
    include_idle: body.include_idle,
    include_gpu: body.include_gpu,
    spike_frames: body.spike_frames,
    start_frame: body.start_frame,
    end_frame: body.end_frame,
    max_groups: body.max_groups,
    max_timers_per_group: body.max_timers_per_group,
    max_related_timers: body.max_related_timers,
    summary_output_path: body.summary_output_path,
    baseline_path: body.baseline_path,
    baseline: body.baseline,
    baseline_label: body.baseline_label,
    current_label: body.current_label,
    max_comparison_rows: body.max_comparison_rows,
    include_comparison_index: body.include_comparison_index,
    output_path: body.output_path,
  }, body.instance_id),
  breakpoints: (tools, body) => tools.breakpoints(body.action, body, body.target, body.instance_id),
  get_connected_instances: (tools) => tools.getConnectedInstances(),
  search_assets: (tools, body) => tools.searchAssets(body.assetType, body.query, body.maxResults, body.sortBy, body.robloxCreatedOnly),
  get_asset_details: (tools, body) => tools.getAssetDetails(body.assetId),
  get_asset_thumbnail: (tools, body) => tools.getAssetThumbnail(body.assetId, body.size),
  insert_asset: (tools, body) => tools.insertAsset(body.assetId, body.parentPath, body.position, body.instance_id, body.operation_id),
  generate_model: (tools, body) => tools.generateModel(body, body.instance_id),
  preview_asset: (tools, body) => tools.previewAsset(
    body.assetId,
    body.includeProperties,
    body.maxDepth,
    body.instance_id,
    body.includeAudio,
    body.maxAudioPreviews,
  ),
  upload_asset: (tools, body) => tools.uploadAsset(body.filePath, body.assetType, body.displayName, body.description, body.userId, body.groupId),
  capture_screenshot: (tools, body) => tools.captureScreenshot(body.instance_id, body.format, body.quality, {
    frames: body.frames,
    interval_ms: body.interval_ms,
    grid: body.grid,
  }),
  capture_video: (tools, body) => tools.captureVideo({
    action: body.action,
    duration_ms: body.duration_ms,
    fps: body.fps,
    output_path: body.output_path,
    frames: body.frames,
    input_path: body.input_path,
    start_ms: body.start_ms,
    end_ms: body.end_ms,
  }, body.instance_id),
  simulate_mouse_input: (tools, body) => tools.simulateMouseInput(body.action, body.x, body.y, body.button, body.wheel, body.target, body.instance_id),
  simulate_keyboard_input: (tools, body) => tools.simulateKeyboardInput(body.keyCode, body.action, body.duration, body.text, body.target, body.instance_id),
  get_memory_breakdown: (tools, body) => tools.getMemoryBreakdown(body.target, body.tags, body.instance_id),
  get_scene_analysis: (tools, body) => tools.getSceneAnalysis(body.mode, body.target, body.topN, body.raw, body.instance_id),
  export_rbxm: (tools, body) => tools.exportRbxm(body.instance_paths, body.output_path, body.target, body.instance_id),
  import_rbxm: (tools, body, context) => tools.importRbxm(
    body.source, body.parent_path, body.target, body.instance_id, context?.signal, body.operation_id,
  ),
  find_and_replace_in_scripts: (tools, body) => tools.findAndReplaceInScripts(body.pattern, body.replacement, {
    caseSensitive: body.caseSensitive,
    usePattern: body.usePattern,
    path: body.path,
    classFilter: body.classFilter,
    dryRun: body.dryRun,
    maxReplacements: body.maxReplacements,
    expectedRevisions: body.expected_revisions,
  }, body.instance_id, body.operation_id),
};

const MAX_STUDIO_SESSIONS = 256;

function rejectStudioUpgrade(socket: Duplex, status: number, error: string): void {
  const body = JSON.stringify({ error });
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n` +
    'Connection: close\r\nContent-Type: application/json\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function createHttpServer(tools: RobloxStudioTools, bridge: BridgeService, allowedTools?: Set<string>, serverConfig?: StreamableHttpConfig, security?: HttpSecurityOptions, broker?: BrokerControl): RobloxStudioHttpApp {
  // Express cannot know about the lifecycle controls attached below.
  const app = express() as unknown as RobloxStudioHttpApp;
  const allowedProxyEndpoints = allowedTools
    ? new Set(Object.entries(TOOL_PROXY_ENDPOINTS)
      .filter(([toolName]) => allowedTools.has(toolName))
      .flatMap(([, endpoints]) => endpoints))
    : undefined;
  const studioLifecycleCallable = !allowedTools || allowedTools.has('manage_instance');
  const studioLifecycleCapabilities = studioLifecycleCallable
    ? tools.getStudioLifecycleCapabilities()
    : undefined;
  let mcpServerActive = false;
  let lastMCPActivity = 0;
  let mcpServerStartTime = 0;
  const proxyInstances = new Set<string>();
  const studioTransport = new WebSocketStudioTransport(bridge);
  const transportTokens = new Map<string, string>();
  const boundServers = new Set<http.Server>();
  const webSocketServer = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: MAX_STUDIO_FRAME_BYTES,
  });
  let closed = false;
  const unsubscribePeerClosed = bridge.onPeerClosed((peer) => {
    transportTokens.delete(peer.peerId);
  });

  const setMCPServerActive = (active: boolean) => {
    mcpServerActive = active;
    if (active) {
      mcpServerStartTime = Date.now();
      lastMCPActivity = Date.now();
    } else {
      mcpServerStartTime = 0;
      lastMCPActivity = 0;
    }
    studioTransport.refreshStatus();
  };

  const trackMCPActivity = () => {
    if (mcpServerActive) {
      const wasConnected = (Date.now() - lastMCPActivity) < 30000;
      lastMCPActivity = Date.now();
      if (!wasConnected) studioTransport.refreshStatus();
    }
  };

  const isMCPServerActive = () => {
    if (!mcpServerActive) return false;
    return (Date.now() - lastMCPActivity) < 30000;
  };

  const eventStatus = (transportPeerId: string): StudioStatusEvent => {
    const peer = bridge.getPeerById(transportPeerId);
    const knownPeer = peer?.transportPeerId === transportPeerId;
    return {
      kind: 'status',
      knownPeer,
      mcpConnected: isMCPServerActive(),
      serverVersion: serverConfig?.version,
      pluginVersion: peer?.pluginVersion,
      pluginVariant: peer?.pluginVariant,
    };
  };


  const isPluginConnected = () => {
    return bridge.getPeers().length > 0;
  };

  // -- Origin policy --
  // The Studio plugin is a native HTTP client and never sends an Origin
  // header. Any request that DOES carry one comes from a browser context; we
  // reject it unless the origin is explicitly allowlisted. This replaces the
  // previous blanket `cors()` (allow-all), which let any web page drive the
  // API via the victim's browser.
  const allowedOrigins = new Set(security?.allowedOrigins ?? []);
  const upgradeStudio = (req: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => socket.destroy());
    if (closed) {
      rejectStudioUpgrade(socket, 503, 'server_shutdown');
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      rejectStudioUpgrade(socket, 400, 'invalid_websocket_url');
      return;
    }
    if (url.pathname !== '/studio') {
      rejectStudioUpgrade(socket, 404, 'unknown_websocket_endpoint');
      return;
    }
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      rejectStudioUpgrade(socket, 403, 'forbidden_origin');
      return;
    }
    if (req.method !== 'GET' || url.searchParams.getAll('protocolVersion').length !== 1
      || url.searchParams.get('protocolVersion') !== String(STUDIO_PROTOCOL_VERSION)) {
      rejectStudioUpgrade(socket, 426, 'studio_protocol_mismatch');
      return;
    }
    const peerId = url.searchParams.get('peerId');
    if (!peerId || url.searchParams.getAll('peerId').length !== 1) {
      rejectStudioUpgrade(socket, 400, 'missing_peer_id');
      return;
    }
    const peer = bridge.getPeerById(peerId);
    if (!peer) {
      rejectStudioUpgrade(socket, 404, 'unknown_peer');
      return;
    }
    if (peer.transportPeerId !== peerId) {
      rejectStudioUpgrade(socket, 403, 'peer_has_no_socket');
      return;
    }
    const token = transportTokens.get(peerId);
    const provided = req.headers['x-studio-token'];
    if (!token || typeof provided !== 'string' || !tokensMatch(provided, token)) {
      rejectStudioUpgrade(socket, 401, 'invalid_studio_token');
      return;
    }
    if (!studioTransport.canOpen(peerId)) {
      rejectStudioUpgrade(socket, 503, 'studio_socket_capacity_reached');
      return;
    }
    webSocketServer.handleUpgrade(req, socket, head, (webSocket) => {
      // ws rejects oversized frames before delivering a message to the adapter.
      webSocket.on('error', (error) => {
        if ('code' in error && error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
          console.error(`[studio-websocket] server_receive frame exceeds limitBytes=${MAX_STUDIO_FRAME_BYTES}`);
        }
      });
      const handle = studioTransport.open(peerId, webSocket, () => eventStatus(peerId));
      if (!handle) webSocket.close(1013, 'studio_socket_capacity_reached');
    });
  };
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || origin === '') {
      next();
      return;
    }
    if (!allowedOrigins.has(origin)) {
      res.status(403).json({
        error: 'forbidden_origin',
        message: `Cross-origin requests are not allowed from ${origin}. ` +
          'Set ROBLOX_STUDIO_ALLOWED_ORIGINS to allowlist specific origins.',
      });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-MCP-Auth, Mcp-Protocol-Version, Mcp-Method, Mcp-Name');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // -- Shared-secret auth --
  // Tool-invoking and recovery endpoints require the local shared secret.
  // Native plugin bootstrap retains its existing Origin policy; the duplex
  // /studio upgrade requires a separate secret bound to its registered Peer.
  const authToken = security?.authToken;
  const authRequired = (requestPath: string): boolean => {
    // Match Express's default case-insensitive, non-strict route aliases.
    const path = requestPath.toLowerCase().replace(/\/+$/, '');
    return path === '/mcp' || path.startsWith('/mcp/') ||
      path === '/proxy' || path === '/topology' || path === '/request-status' || path === '/unregister-instance-id' ||
      path === '/create-multiplayer-group' || path === '/remove-multiplayer-group' || path === BROKER_YIELD_PATH;
  };
  app.use((req, res, next) => {
    if (!authToken || !authRequired(req.path)) {
      next();
      return;
    }
    const headerToken = req.headers['x-mcp-auth'];
    const bearer = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice('Bearer '.length)
      : undefined;
    const provided = typeof headerToken === 'string' && headerToken !== '' ? headerToken : bearer;
    if (provided !== undefined && tokensMatch(provided, authToken)) {
      next();
      return;
    }
    res.status(401).json({
      error: 'unauthorized',
      message: 'Missing or invalid auth token. Send it as "X-MCP-Auth: <token>" or "Authorization: Bearer <token>". ' +
        (security?.authTokenHint ?? 'The token is in ~/.robloxstudio-mcp/auth-token (or ROBLOX_STUDIO_AUTH_TOKEN).'),
    });
  });

  // -- Broker usage --
  // Every client request keeps a detached broker alive. Studio plugin
  // housekeeping does not: connected Studios count through their peers, and a
  // rejected plugin that keeps retrying /ready must not hold the port forever.
  const pluginHousekeeping = new Set(['/ready', '/disconnect', '/studio', '/events', '/response', BROKER_YIELD_PATH]);
  app.use((req, res, next) => {
    if (broker && !pluginHousekeeping.has(req.path.toLowerCase().replace(/\/+$/, ''))) {
      res.once('close', broker.beginClientRequest());
    }
    next();
  });

  app.use(express.json({ limit: HTTP_BODY_LIMIT_BYTES }));
  app.use(express.urlencoded({ limit: HTTP_BODY_LIMIT_BYTES, extended: true }));
  const handleBodySizeError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (!error || typeof error !== 'object' || !('type' in error) || error.type !== 'entity.too.large') {
      next(error);
      return;
    }
    // raw-body reports the declared length when rejecting before reading, or
    // the received byte count when a streamed/inflated body crosses the cap.
    const bytes = 'received' in error && typeof error.received === 'number' ? error.received
      : 'length' in error && typeof error.length === 'number' ? error.length : undefined;
    if (bytes === undefined) {
      next(error);
      return;
    }
    res.status(413).json({
      error: `HTTP request body is ${bytes} bytes at http_receive; limit ${HTTP_BODY_LIMIT_BYTES} bytes; queued; not_executed`,
      code: 'request_too_large',
      details: {
        bytes, limitBytes: HTTP_BODY_LIMIT_BYTES, stage: 'queued',
        outcome: 'not_executed', transportStage: 'http_receive',
      },
    });
  };
  app.use(handleBodySizeError);


  app.get('/health', (req, res) => {
    const peers = bridge.getPublicPeers().map(toPassivePeer);
    const instances = bridge.getPublicInstances().map(toPassiveInstance);
    const multiplayerGroups = bridge.getPublicMultiplayerGroups();
    res.json({
      status: 'ok',
      service: 'robloxstudio-mcp',
      serverName: serverConfig?.name ?? 'robloxstudio-mcp',
      version: serverConfig?.version,
      serverVersion: serverConfig?.version,
      capabilities: studioLifecycleCallable ? {
        studioLifecycle: {
          protocolVersion: 3,
          endpoint: '/mcp/manage_instance',
          hostPlatform: studioLifecycleCapabilities?.hostPlatform,
          windowsInteropAvailable: studioLifecycleCapabilities?.windowsInteropAvailable,
          processIdentity: studioLifecycleCapabilities?.processIdentity,
        },
      } : {},
      pluginConnected: peers.length > 0,
      instanceCount: instances.length,
      peerCount: peers.length,
      instances,
      peers,
      multiplayerGroups,
      mcpServerActive: isMCPServerActive(),
      uptime: mcpServerActive ? Date.now() - mcpServerStartTime : 0,
      pendingRequests: bridge.getPendingRequestCount(),
      proxyInstanceCount: proxyInstances.size,
      activeWebSockets: studioTransport.activeSocketCount,
      studioSocketCapacity: MAX_ACTIVE_STUDIO_SOCKETS,
      streamableHttp: !!serverConfig,
      // Passive callers never see peer IDs; only the instance needs naming.
      versionRejections: bridge.getVersionRejections().map((rejection) => {
        const passive: Partial<PluginVersionRejection> = { ...rejection };
        delete passive.peerId;
        return passive;
      }),
      broker: broker?.describe(),
    });
  });


  app.post('/ready', (req, res) => {
    const {
      peerId,
      transportPeerId,
      instanceId,
      multiplayerGroupId,
      role,
      placeId,
      placeName,
      placeKey,
      dataModelName,
      isRunning,
      pluginVersion,
      pluginVariant,
      timestamp,
    } = req.body;
    const requestContext = {
      peerId: typeof peerId === 'string' ? peerId : undefined,
      transportPeerId: typeof transportPeerId === 'string' ? transportPeerId : undefined,
      instanceId: typeof instanceId === 'string' ? instanceId : undefined,
      multiplayerGroupId: typeof multiplayerGroupId === 'string' ? multiplayerGroupId : undefined,
      role: typeof role === 'string' ? role : undefined,
      placeId: typeof placeId === 'number' ? placeId : undefined,
      placeName: typeof placeName === 'string' ? placeName : undefined,
      placeKey: typeof placeKey === 'string' ? placeKey : undefined,
      dataModelName: typeof dataModelName === 'string' ? dataModelName : undefined,
      isRunning: typeof isRunning === 'boolean' ? isRunning : undefined,
      pluginVersion: typeof pluginVersion === 'string' ? pluginVersion : undefined,
      pluginVariant: typeof pluginVariant === 'string' ? pluginVariant : undefined,
      timestamp: typeof timestamp === 'number' ? timestamp : undefined,
    };

    const missingFields = [
      typeof peerId !== 'string' || peerId === '' ? 'peerId' : undefined,
      typeof transportPeerId !== 'string' || transportPeerId === '' ? 'transportPeerId' : undefined,
      typeof instanceId !== 'string' || instanceId === '' ? 'instanceId' : undefined,
      typeof role !== 'string' || role === '' ? 'role' : undefined,
      typeof placeId !== 'number' || !Number.isFinite(placeId) ? 'placeId' : undefined,
      typeof placeName !== 'string' ? 'placeName' : undefined,
      typeof dataModelName !== 'string' ? 'dataModelName' : undefined,
      typeof isRunning !== 'boolean' ? 'isRunning' : undefined,
      typeof pluginVersion !== 'string' || pluginVersion === '' ? 'pluginVersion' : undefined,
      typeof pluginVariant !== 'string' || pluginVariant === '' ? 'pluginVariant' : undefined,
      typeof timestamp !== 'number' || !Number.isFinite(timestamp) ? 'timestamp' : undefined,
    ].filter((field): field is string => !!field);
    if (missingFields.length > 0) {
      res.status(400).json({
        success: false,
        error: 'missing_ready_fields',
        message: `/ready missing required field(s): ${missingFields.join(', ')}`,
        missingFields,
        request: requestContext,
      });
      return;
    }
    if (multiplayerGroupId !== undefined && (typeof multiplayerGroupId !== 'string' || multiplayerGroupId === '')) {
      res.status(400).json({
        success: false,
        error: 'invalid_multiplayer_group_id',
        message: 'multiplayerGroupId must be a non-empty string when provided.',
        request: requestContext,
      });
      return;
    }

    const serverVersion = serverConfig?.version;
    if (!serverVersion) {
      res.status(503).json({
        success: false,
        error: 'server_version_unavailable',
        message: 'The MCP server cannot accept Studio connections without a configured version.',
        request: requestContext,
      });
      return;
    }
    if (pluginVersion !== serverVersion) {
      const alreadyRejected = bridge.getVersionRejections()
        .some((rejection) => rejection.peerId === peerId && rejection.instanceId === instanceId);
      bridge.recordVersionRejection({
        peerId,
        instanceId,
        role,
        placeId,
        placeName,
        dataModelName,
        pluginVersion,
        pluginVariant,
        serverVersion,
        port: req.socket.localPort,
      });
      if (!alreadyRejected) {
        console.error(
          `[plugin-version-rejected] Studio plugin v${pluginVersion} (${pluginVariant}) ` +
          `does not match MCP server v${serverVersion} for ${instanceId}/${role}`,
        );
      }
      res.status(426).json({
        success: false,
        error: 'plugin_version_mismatch',
        message: `Studio plugin v${pluginVersion} does not match MCP server v${serverVersion}.`,
        pluginVersion,
        serverVersion,
        request: requestContext,
      });
      return;
    }

    const isClientRole = role === 'client' || /^client-[1-9]\d*$/.test(role);
    const isProxiedPeer = transportPeerId !== peerId;
    if (
      (isProxiedPeer && !isClientRole) ||
      (!isProxiedPeer && isClientRole) ||
      (!isClientRole && role !== 'edit' && role !== 'server')
    ) {
      res.status(400).json({
        success: false,
        error: 'invalid_peer_topology',
        message: 'Transport Peers must use the edit or server role; client Peers must use a distinct server transport Peer.',
        request: requestContext,
      });
      return;
    }

    if (isProxiedPeer) {
      const transportOwner = bridge.getPeerById(transportPeerId);
      const sameInstance = transportOwner?.instanceId === instanceId;
      const sameMultiplayerGroup = typeof multiplayerGroupId === 'string'
        && transportOwner?.multiplayerGroupId === multiplayerGroupId;
      if (
        !transportOwner ||
        transportOwner.peerId !== transportPeerId ||
        transportOwner.transportPeerId !== transportPeerId ||
        transportOwner.role !== 'server' ||
        (!sameInstance && !sameMultiplayerGroup)
      ) {
        res.status(409).json({
          success: false,
          error: 'transport_peer_unavailable',
          message: 'A client Peer requires a registered server transport Peer in the same Instance or explicit MultiplayerGroup.',
          request: requestContext,
        });
        return;
      }
    }
    if (closed || (!isProxiedPeer && !transportTokens.has(peerId) && transportTokens.size >= MAX_STUDIO_SESSIONS)) {
      res.status(503).json({ success: false, error: closed ? 'server_shutdown' : 'studio_session_capacity_reached' });
      return;
    }

    let result: RegisterPeerResult;
    try {
      result = bridge.registerPeer({
        peerId,
        transportPeerId,
        instanceId,
        multiplayerGroupId,
        role,
        placeId,
        placeName,
        placeKey: typeof placeKey === 'string' ? placeKey : undefined,
        dataModelName,
        isRunning,
        pluginVersion,
        pluginVariant,
        serverVersion,
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: 'ready_registration_exception',
        message: err instanceof Error ? err.message : String(err),
        request: requestContext,
      });
      return;
    }

    if (!result.ok) {
      res.status(409).json({
        success: false,
        error: result.error.code,
        message: result.error.message,
        request: requestContext,
        existing: result.error.existing,
      });
      return;
    }
    let transportToken: string | undefined;
    if (!isProxiedPeer) {
      transportToken = transportTokens.get(peerId) ?? randomBytes(32).toString('hex');
      transportTokens.set(peerId, transportToken);
    }
    studioTransport.refreshStatus(transportPeerId);

    res.json({
      success: true,
      assignedRole: result.assignedRole,
      peerId: result.peerId,
      instanceId: result.instanceId,
      multiplayerGroupId: result.multiplayerGroupId,
      serverVersion,
      ...(!isProxiedPeer ? { protocolVersion: STUDIO_PROTOCOL_VERSION, transportToken } : {}),
    });
  });


  app.post('/disconnect', (req, res) => {
    const { peerId } = req.body;

    if (typeof peerId === 'string' && peerId !== '') {
      bridge.unregisterPeer(peerId);
    }
    res.json({ success: true });
  });

  app.post('/unregister-instance-id', async (req, res) => {
    const { instanceId } = req.body;
    if (typeof instanceId !== 'string' || instanceId.length === 0) {
      res.status(400).json({ error: 'instanceId is required' });
      return;
    }

    const removed = await bridge.unregisterInstanceIdEverywhere(instanceId);
    res.json({ success: true, removed });
  });
  app.post('/create-multiplayer-group', async (req, res) => {
    const { groupId, controllerInstanceId } = req.body;
    if (
      typeof groupId !== 'string' ||
      groupId.length === 0 ||
      typeof controllerInstanceId !== 'string' ||
      controllerInstanceId.length === 0
    ) {
      res.status(400).json({ error: 'groupId and controllerInstanceId are required' });
      return;
    }
    const group = await bridge.createMultiplayerGroupEverywhere(groupId, controllerInstanceId);
    res.json({ success: true, group });
  });
  app.post('/remove-multiplayer-group', async (req, res, next) => {
    const { groupId } = req.body;
    if (typeof groupId !== 'string' || groupId.length === 0) {
      res.status(400).json({ error: 'groupId is required' });
      return;
    }
    try {
      const removed = await bridge.removeMultiplayerGroupEverywhere(groupId);
      res.json({ success: true, removed });
    } catch (error) {
      if (error instanceof MultiplayerGroupInUseError) {
        res.status(409).json({
          success: false,
          error: error.code,
          message: error.message,
          groupId: error.groupId,
        });
        return;
      }
      next(error);
    }
  });



  app.get('/status', (req, res) => {
    const peers = bridge.getPublicPeers().map(toPassivePeer);
    const instances = bridge.getPublicInstances().map(toPassiveInstance);
    const multiplayerGroups = bridge.getPublicMultiplayerGroups();
    res.json({
      pluginConnected: peers.length > 0,
      instanceCount: instances.length,
      peerCount: peers.length,
      instances,
      peers,
      multiplayerGroups,
      serverVersion: serverConfig?.version,
      mcpServerActive: isMCPServerActive(),
      lastMCPActivity,
      uptime: mcpServerActive ? Date.now() - mcpServerStartTime : 0,
    });
  });


  app.get('/topology', (req, res) => {
    res.json({
      ...bridge.getTopologySnapshot(),
      serverVersion: serverConfig?.version,
      proxyFeatures: PRIMARY_PROXY_FEATURES,
      versionRejections: bridge.getVersionRejections(),
    });
  });

  app.get(['/studio', '/events'], (_req, res) => {
    res.setHeader('Upgrade', 'websocket');
    res.status(426).json({ error: 'studio_websocket_required', protocolVersion: STUDIO_PROTOCOL_VERSION });
  });




  app.post('/response', (_req, res) => {
    res.setHeader('Upgrade', 'websocket');
    res.status(426).json({ error: 'studio_websocket_required', protocolVersion: STUDIO_PROTOCOL_VERSION });
  });

  app.get('/request-status', async (req, res) => {
    const requestId = req.query.requestId;
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 1024) {
      res.status(400).json({ error: 'invalid_request_id' });
      return;
    }
    const waitMs = req.query.waitMs === undefined ? 0 : Number(req.query.waitMs);
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_OPERATION_WAIT_MS) {
      res.status(400).json({ error: `waitMs must be an integer between 0 and ${MAX_OPERATION_WAIT_MS}` });
      return;
    }
    // A disconnected caller ends only its own wait, never the operation.
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const status = await bridge.waitForRequestStatus(requestId, waitMs, controller.signal);
      if (!res.destroyed) res.json({ status: status ?? null });
    } finally {
      res.removeListener('close', abort);
    }
  });


  app.post('/proxy', async (req, res) => {
    const { endpoint, data, targetPeerId, proxyInstanceId, timeoutMs, operationId, identity, submit } = req.body;

    if (!endpoint || !targetPeerId) {
      res.status(400).json({ error: 'endpoint and targetPeerId are required' });
      return;
    }

    if (allowedProxyEndpoints && !allowedProxyEndpoints.has(endpoint)) {
      res.status(403).json({ error: 'forbidden_endpoint' });
      return;
    }

    if (
      timeoutMs !== undefined &&
      (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
    ) {
      res.status(400).json({ error: 'timeoutMs must be an integer between 1 and 300000' });
      return;
    }

    if (proxyInstanceId) {
      proxyInstances.add(proxyInstanceId);
    }
    if (operationId !== undefined && !isValidOperationId(operationId)) {
      res.status(400).json({ error: 'operationId must be a non-empty string of at most 128 characters' });
      return;
    }
    if (submit !== undefined && typeof submit !== 'boolean') {
      res.status(400).json({ error: 'submit must be a boolean' });
      return;
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    try {
      // A submission is answered at admission and outlives this HTTP exchange;
      // only a waiting request is tied to it.
      const response = submit
        ? await bridge.submitRequest(endpoint, data, targetPeerId, timeoutMs, operationId, identity)
        : await bridge.sendRequest(endpoint, data, targetPeerId, timeoutMs, controller.signal, operationId, identity);
      res.json({ response });
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        res.status(500).json({
          error: error instanceof Error ? error.message : error === undefined ? 'Proxy request failed' : error,
          ...(error instanceof RequestFailure ? { code: error.code, details: error.details } : {}),
        });
      }
    } finally {
      req.removeListener('aborted', abort);
      res.removeListener('close', abort);
    }
  });

  // A newer MCP server asks for the port. Only a broker whose stdio MCP client
  // has gone agrees; one with a client keeps the port, and the asker proxies.
  app.post(BROKER_YIELD_PATH, (_req, res) => {
    res.json(broker?.requestYield() ?? { yielding: false, reason: 'mcp_client_attached' });
  });


  // One v2 protocol boundary serves modern 2026-07-28 requests and the
  // stateless 2025 compatibility path from the same tool factory.
  const mcpHandler = serverConfig
    ? createToolHttpHandler({
        config: serverConfig,
        getTools: () => tools,
        allowedTools,
        invoke: async (currentTools, name, args, context) => {
          const handler = TOOL_HANDLERS[name];
          if (!handler) throw new Error(`Unknown tool: ${name}`);
          return handler(currentTools, args, context);
        },
      })
    : undefined;
  const nodeMcpHandler = mcpHandler ? toNodeHandler(mcpHandler) : undefined;

  if (nodeMcpHandler) {
    app.all('/mcp', async (req, res) => {
      trackMCPActivity();
      await nodeMcpHandler(req, res, req.body);
    });
  }

  app.use('/mcp/*', (req, res, next) => {
    trackMCPActivity();
    next();
  });

  // Register /mcp/* routes dynamically based on allowedTools
  for (const [toolName, handler] of Object.entries(TOOL_HANDLERS)) {
    if (allowedTools && !allowedTools.has(toolName)) continue;

    app.post(`/mcp/${toolName}`, async (req, res) => {
      try {
        const result = normalizeToolResult(await handler(tools, req.body), 'modern');
        if (result.structuredContent && result.content.length === 0) {
          res.json(result.structuredContent);
        } else {
          res.json(result);
        }
      } catch (error) {
        const status = error instanceof StudioLaunchPreDispatchError
          ? error.statusCode
          : error instanceof RoutingFailure ? 400 : 500;
        res.status(status).json(publicToolErrorBody(toolName, error));
      }
    });
  }


  app.isPluginConnected = isPluginConnected;
  app.setMCPServerActive = setMCPServerActive;
  app.isMCPServerActive = isMCPServerActive;
  app.trackMCPActivity = trackMCPActivity;
  app.closeMcpHandler = () => mcpHandler?.close();
  app.attachStudioTransport = (server) => {
    if (closed) throw new Error('Cannot attach a closed Studio transport');
    if (boundServers.has(server)) return;
    boundServers.add(server);
    server.on('upgrade', upgradeStudio);
    server.once('close', () => {
      boundServers.delete(server);
      server.removeListener('upgrade', upgradeStudio);
    });
  };
  app.cleanup = async () => {
    if (closed) return;
    closed = true;
    for (const server of boundServers) server.removeListener('upgrade', upgradeStudio);
    boundServers.clear();
    unsubscribePeerClosed();
    transportTokens.clear();
    studioTransport.close();
    webSocketServer.close();
    await mcpHandler?.close();
    await tools.dispose();
  };

  return app;
}

/**
 * Attempt to bind an Express app to a port, using an explicit http.Server
 * so that EADDRINUSE errors are properly caught.
 */
export async function listenWithRetry(
  app: express.Express,
  host: string,
  startPort: number,
  maxAttempts: number = 5
): Promise<{ server: http.Server; port: number }> {
  for (let i = 0; i < maxAttempts; i++) {
    const port = startPort + i;
    try {
      const server = await bindPort(app, host, port);
      return { server, port };
    } catch (error) {
      if (
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'EADDRINUSE'
      ) {
        if (i + 1 < maxAttempts) console.error(`Port ${port} in use, trying next...`);
        continue;
      }
      throw error;
    }
  }
  throw new Error(maxAttempts === 1
    ? `Port ${startPort} is in use.`
    : `All ports ${startPort}-${startPort + maxAttempts - 1} are in use. Stop some MCP server instances and retry.`);
}

function bindPort(app: express.Express, host: string, port: number): Promise<http.Server> {
  const { promise, resolve, reject } = Promise.withResolvers<http.Server>();
  const server = http.createServer(app);
  const onError = (err: NodeJS.ErrnoException) => {
    server.removeListener('error', onError);
    reject(err);
  };
  server.once('error', onError);
  server.listen(port, host, () => {
    server.removeListener('error', onError);
    try {
      if ('attachStudioTransport' in app && typeof app.attachStudioTransport === 'function') {
        app.attachStudioTransport(server);
      }
      resolve(server);
    } catch (error) {
      server.close();
      reject(error);
    }
  });
  return promise;
}
