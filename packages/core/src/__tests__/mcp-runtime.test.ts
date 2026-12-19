import { EventEmitter, once } from 'node:events';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import type { Server as HttpServer } from 'node:http';
import { BridgeService, MultiplayerGroupInUseError, RequestFailure, RoutingFailure } from '../bridge-service.js';
import { createHttpServer, TOOL_HANDLERS } from '../http-server.js';
import {
  createToolServer,
  normalizeToolResult,
  publicToolDefinition,
  publicToolErrorBody,
  serverInstructions,
} from '../mcp-runtime.js';
import { getReadOnlyTools, TOOL_DEFINITIONS } from '../tools/definitions.js';
import type { RobloxStudioTools } from '../tools/index.js';
import { ReferenceUploadError } from '../tools/reference-uploads.js';

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function collectPropertySchemas(
  schema: unknown,
  path = 'input',
  seen = new Set<object>(),
): Array<{ path: string; schema: JsonObject }> {
  if (!isJsonObject(schema) || seen.has(schema)) return [];
  seen.add(schema);

  const found: Array<{ path: string; schema: JsonObject }> = [];
  if (isJsonObject(schema.properties)) {
    for (const [name, propertySchema] of Object.entries(schema.properties)) {
      if (!isJsonObject(propertySchema)) continue;
      const propertyPath = `${path}.${name}`;
      found.push({ path: propertyPath, schema: propertySchema });
      found.push(...collectPropertySchemas(propertySchema, propertyPath, seen));
    }
  }

  for (const keyword of ['items', 'additionalProperties'] as const) {
    if (isJsonObject(schema[keyword])) {
      found.push(...collectPropertySchemas(schema[keyword], `${path}[]`, seen));
    }
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = schema[keyword];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      found.push(...collectPropertySchemas(branch, path, seen));
    }
  }
  return found;
}

describe('MCP v2 tool runtime', () => {
  test('projects JSON once for modern clients and preserves media', () => {
    const result = normalizeToolResult({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            value: 42,
            transportPeerId: 'internal-session',
            diagnostics: { elapsed: 10 },
          }),
        },
        { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
      ],
    }, 'modern');

    expect(result.structuredContent).toEqual({ success: true, value: 42 });
    expect(result.content).toEqual([
      { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
    ]);
  });

  describe.each(['modern', 'legacy'] as const)('%s handler failure projection', (era) => {
    test.each([
      { error: 'Instance not found' },
      { success: false, message: 'Operation refused' },
      {
        success: false,
        instancePath: 'game.Workspace.Part',
        summary: { total: 2, succeeded: 1, failed: 1 },
        results: [
          { property: 'Name', success: true },
          { property: 'Missing', success: false, error: 'Invalid property' },
        ],
      },
    ])('flags explicit failure and preserves details: %j', (payload) => {
      for (const raw of [
        { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        { content: [], structuredContent: payload },
      ]) {
        const result = normalizeToolResult(raw, era);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toEqual(payload);
        expect(result.content).toEqual(era === 'modern'
          ? []
          : [{ type: 'text', text: JSON.stringify(payload) }]);
      }
    });

    test.each([
      { success: true },
      { error: '' },
      { error: null },
      { error: false },
      { returnValue: { success: false, error: 'User data' } },
      { output: ['error: example'], message: 'No error occurred' },
    ])('does not infer failure from ordinary data: %j', (payload) => {
      expect(normalizeToolResult({
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      }, era).isError).not.toBe(true);
    });

    test('preserves explicit MCP errors with text or structured content', () => {
      for (const text of ['plain error', JSON.stringify({ success: true })]) {
        expect(normalizeToolResult({
          isError: true,
          content: [{ type: 'text', text }],
        }, era).isError).toBe(true);
      }
    });
  });

  test('preserves public empty collections and null values', () => {
    const result = normalizeToolResult({
      content: [{
        type: 'text',
        text: JSON.stringify({
          children: [],
          attributes: [],
          process_running: null,
          nested: { warnings: [] },
        }),
      }],
    }, 'modern');

    expect(result.structuredContent).toEqual({
      children: [],
      attributes: [],
      process_running: null,
      nested: { warnings: [] },
    });
  });

  describe.each(['modern', 'legacy'] as const)('%s user-defined result keys', (era) => {
    test.each(['text', 'structuredContent'] as const)('preserves nested keys from %s while removing envelope metadata', (source) => {
      const attributes = Object.fromEntries([
        'bundleModifiedAt', 'bundlePath', 'bundleSha256', 'connectedAt',
        'debug', 'diagnostics', 'internal', 'lastActivity', 'transportPeerId',
        'pluginVariant', 'pluginVersion', 'serverVersion',
      ].map((name) => [name, { value: name, type: 'string' }]));
      const payload = {
        instancePath: 'game.Workspace.Part',
        count: Object.keys(attributes).length,
        attributes,
        results: [{ properties: { debug: false, internal: null, diagnostics: [] } }],
      };
      const envelope = {
        ...payload,
        transportPeerId: 'private-peer',
        diagnostics: { elapsed: 10 },
        internal: { secret: 'private' },
      };
      const original = JSON.stringify(envelope);
      const result = normalizeToolResult(source === 'text'
        ? { content: [{ type: 'text', text: original }] }
        : { structuredContent: envelope }, era);

      expect(result.structuredContent).toEqual(payload);
      expect(result.content).toEqual(era === 'modern'
        ? []
        : [{ type: 'text', text: JSON.stringify(payload) }]);
      expect(JSON.stringify(envelope)).toBe(original);
    });

    test('preserves prototype-like user keys as own JSON properties', () => {
      const payload = JSON.parse('{"__proto__":{"value":"root"},"attributes":{"__proto__":{"value":"nested"},"constructor":{"value":"ctor"},"toString":{"value":"string"}}}');
      const result = normalizeToolResult({
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      }, era);

      expect(result.structuredContent).toEqual(payload);
      expect(JSON.stringify(result.structuredContent)).toBe(JSON.stringify(payload));
      expect(Object.getPrototypeOf(result.structuredContent)).toBe(Object.prototype);
    });
  });

  test('serializes routing choices as compact role-keyed Peer maps', () => {
    const failure = new RoutingFailure({
      code: 'multiple_instances_connected',
      message: 'Pick an Instance.',
      data: {
        count: 2,
        instances: [{
          id: 'instance:abc-1ef',
          multiplayerGroupId: 'test:group',
          placeId: 123,
          placeName: 'Compact Place',
          peers: {
            edit: 'peer:def-234',
          },
        }],
        multiplayerGroups: [{
          id: 'test:group',
          controllerInstanceId: 'instance:abc-1ef',
          instances: {
            'instance:567-890-server': 'peer:567-890',
          },
        }],
      },
    });

    expect(publicToolErrorBody('execute_luau', failure)).toEqual({
      error: 'multiple_instances_connected',
      message: 'Pick an Instance.',
      count: 2,
      instances: [{
        instance_id: 'instance:abc-1ef',
        multiplayer_group_id: 'test:group',
        place_id: 123,
        place_name: 'Compact Place',
        peers: {
          edit: 'peer:def-234',
        },
      }],
      multiplayer_groups: [{
        multiplayer_group_id: 'test:group',
        controller_instance_id: 'instance:abc-1ef',
        instances: {
          'instance:567-890-server': 'peer:567-890',
        },
      }],
    });
  });

  test('exposes authoritative group-removal refusal without reporting successful teardown', () => {
    expect(publicToolErrorBody('multiplayer_playtest', new MultiplayerGroupInUseError('test:live'))).toEqual({
      error: 'multiplayer_group_in_use',
      message: expect.stringContaining('test:live'),
      multiplayer_group_id: 'test:live',
    });
  });

  test('keeps reference upload failure codes without logging them as tool failures', () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const error = new ReferenceUploadError(`Reference image upload for operation job has an unknown outcome: ${'x'.repeat(600)}`, 'reference_upload_unknown');
      const body = publicToolErrorBody('generate_model', error);
      expect(body).toEqual({ error: 'reference_upload_unknown', message: error.message.slice(0, 500) });
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });


  test('keeps one JSON text projection for legacy clients', () => {
    const result = normalizeToolResult({
      content: [{ type: 'text', text: JSON.stringify({ value: 42 }) }],
    }, 'legacy');

    expect(result.structuredContent).toEqual({ value: 42 });
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ value: 42 }) },
    ]);
  });

  test('preserves recovery identity and wire failure diagnostics at the public boundary', () => {
    const details = { requestId: 'op-large', targetPeerId: 'edit', stage: 'queued' as const, outcome: 'not_executed' as const, bytes: 100, limitBytes: 50 };
    expect(publicToolErrorBody('execute_luau', new RequestFailure('Request op-large is too large', 'request_too_large', details)))
      .toEqual({ error: 'request_too_large', message: 'Request op-large is too large', ...details });
    const normalized = normalizeToolResult({
      content: [{ type: 'text', text: JSON.stringify({ requestId: 'op-large', outcome: 'success', response: { value: 42 } }) }],
    }, 'modern');
    expect(normalized.structuredContent).toMatchObject({ requestId: 'op-large', outcome: 'success', response: { value: 42 } });
  });

  test('retained Studio delivery errors preserve execution proof through MCP error projection', async () => {
    const bridge = new BridgeService();
    bridge.registerPeer({ peerId: 'peer', transportPeerId: 'peer', instanceId: 'instance:error', role: 'edit' });
    const invoke = () => bridge.sendRequest('/api/mutate', {}, 'peer', 1000, undefined, 'delivery-failure');
    const pending = invoke().catch((error: unknown) => publicToolErrorBody('execute_luau', error));
    bridge.claimNextRequestForTransport('peer', 'socket');
    bridge.settleTransportResponse('peer', 'delivery-failure', undefined, 'Result encoding failed', 'success');
    expect(await pending).toMatchObject({
      error: 'studio_response_error', requestId: 'delivery-failure', stage: 'response_delivery',
      outcome: 'unknown', executionOutcome: 'success', executionCompletedAt: expect.any(Number),
    });
    expect(await invoke().catch((error: unknown) => publicToolErrorBody('execute_luau', error))).toMatchObject({
      error: 'studio_response_error', requestId: 'delivery-failure', stage: 'response_delivery',
      outcome: 'unknown', executionOutcome: 'success', executionCompletedAt: expect.any(Number),
    });
    expect(bridge.claimNextRequestForTransport('peer', 'socket')).toBeNull();
  });

  test('keeps the expanded catalog within its token budget', () => {
    const catalog = TOOL_DEFINITIONS.map(publicToolDefinition);
    const names = new Set(catalog.map((tool) => tool.name));
    const byName = new Map(catalog.map((tool) => [tool.name, tool]));
    const serialized = JSON.stringify(catalog);
    const inspectorCatalog = getReadOnlyTools().map(publicToolDefinition);

    expect(catalog).toHaveLength(51);
    // 51,000 admits operation_id on every recoverable Studio write and
    // expected_revision(s) on script writes (about 1,600 characters);
    // 52,300 adds capture_video (about 1,200 characters);
    // 52,900 adds wait_until with bounded timeout_s and poll_ms on the runtime
    // eval tools (about 660 characters); 53,000 adds pending tool calls and the
    // response-budget cap to get_request_status (about 80 characters);
    // 53,257 adds playtest ready_timeout_s and notes that start's timeout
    // aliases it (257 characters); 53,552 adds capture_screenshot frames,
    // interval_ms and grid (295 characters).
    expect(serialized.length).toBeLessThanOrEqual(53_552);
    expect(catalog.filter((tool) => tool.outputSchema)).toHaveLength(50);
    expect(catalog.every((tool) => tool.description.length <= 120)).toBe(true);
    expect(inspectorCatalog).toHaveLength(26);
    // 22,300 admits the sequence options on the read-only capture_screenshot.
    expect(JSON.stringify(inspectorCatalog).length).toBeLessThanOrEqual(22_300);
    expect(byName.get('selection')?.outputSchema).toEqual({
      type: 'object',
      additionalProperties: true,
    });

    for (const removed of [
      'start_playtest',
      'stop_playtest',
      'multiplayer_test_start',
      'multiplayer_test_state',
      'multiplayer_test_add_players',
      'multiplayer_test_leave_client',
      'multiplayer_test_end',
      'get_file_tree',
      'search_files',
      'search_by_property',
      'get_class_info',
      'export_build',
      'create_build',
      'generate_build',
      'import_build',
      'list_library',
      'search_materials',
      'get_build',
      'import_scene',
      'smart_duplicate',
      'mass_duplicate',
      'compare_instances',
      'get_services',
      'get_instance_children',
      'get_descendants',
      'set_property',
      'mass_set_property',
      'mass_get_property',
      'create_object',
      'mass_create_objects',
      'delete_object',
      'clone_object',
      'bulk_set_attributes',
      'set_attribute',
      'delete_attribute',
      'get_tags',
      'add_tag',
      'remove_tag',
      'get_tagged',
      'undo',
      'redo',
      'get_selection',
      'set_selection',
      'focus_viewport',
    ]) {
      expect(names.has(removed)).toBe(false);
      expect(TOOL_HANDLERS[removed]).toBeUndefined();
    }

    expect(byName.get('set_properties')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get('upload_asset')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(byName.get('manage_monetization')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(byName.get('manage_experience')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(byName.get('export_rbxm')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get('capture_script_profiler')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
    for (const openWorldTool of [
      'execute_luau',
      'eval_server_runtime',
      'eval_client_runtime',
      'insert_asset',
    ]) {
      expect(byName.get(openWorldTool)?.annotations.openWorldHint).toBe(true);
    }
    expect(byName.get('edit_script_lines')?.annotations.idempotentHint).toBe(false);
    expect(byName.get('find_and_replace_in_scripts')?.annotations.idempotentHint).toBe(false);
    expect(byName.get('selection')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  test('keeps selection, argument, and behavior metadata in their contract layers', () => {
    const catalog = TOOL_DEFINITIONS.map(publicToolDefinition);
    const toolNames = catalog.map((tool) => tool.name);
    const annotationKeys = [
      'destructiveHint',
      'idempotentHint',
      'openWorldHint',
      'readOnlyHint',
    ];

    for (const tool of catalog) {
      expect(tool.description).toMatch(/^Use .+\.$/);
      expect(tool.description.match(/\.(?:\s|$)/g)).toHaveLength(1);
      expect(tool.description).not.toContain('\n');
      expect(tool.description).not.toContain('—');
      expect(Object.keys(tool.annotations).sort()).toEqual(annotationKeys);

      for (const otherName of toolNames) {
        if (otherName !== tool.name) expect(tool.description).not.toContain(otherName);
      }

      for (const property of collectPropertySchemas(tool.inputSchema)) {
        const description = property.schema.description;
        if (typeof description !== 'string' || !description.trim()) {
          throw new Error(`${tool.name} ${property.path} needs an argument description.`);
        }
        expect(description.length).toBeLessThanOrEqual(64);
        expect(description).not.toContain('\n');
        expect(description).not.toContain('—');
        for (const otherName of toolNames) {
          if (otherName !== tool.name) expect(description).not.toContain(otherName);
        }
      }
    }
  });

  test('advertises cross-tool guidance once and only for available tools', () => {
    const fullInstructions = serverInstructions(TOOL_DEFINITIONS);
    expect(fullInstructions).toContain('get_connected_instances');
    expect(fullInstructions).toContain('execute_luau');
    expect(fullInstructions).toContain('set_script_source');
    expect(fullInstructions).toContain('solo_playtest');
    expect(fullInstructions).toContain('preview');
    expect(fullInstructions).toContain('robloxstudio://tool-guides');
    expect(fullInstructions).toContain('selection action=view before capture_screenshot');
    expect(fullInstructions).not.toContain('—');

    const inspectorDefinitions = getReadOnlyTools();
    const inspectorNames = new Set(inspectorDefinitions.map((tool) => tool.name));
    const inspectorInstructions = serverInstructions(inspectorDefinitions);
    for (const definition of TOOL_DEFINITIONS) {
      if (!inspectorNames.has(definition.name)) {
        expect(inspectorInstructions).not.toContain(definition.name);
      }
    }
    expect(inspectorNames.has('selection')).toBe(true);
    expect(inspectorInstructions).toContain('selection action=view before capture_screenshot');
    expect(inspectorInstructions).toContain('get_connected_instances');
    expect(inspectorInstructions).toContain('get_roblox_docs');
    expect(inspectorInstructions).toContain('robloxstudio://tool-guides');
  });

  test('advertises annotations and returns validated structuredContent', async () => {
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === 'get_place_info')!;
    const fakeTools = {} as RobloxStudioTools;
    const server = createToolServer({
      config: { name: 'test-server', version: '3.0.0', tools: [definition] },
      getTools: () => fakeTools,
      era: 'modern',
      invoke: async () => ({
        content: [{ type: 'text', text: JSON.stringify({ placeId: 123, serverVersion: 'internal' }) }],
      }),
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const listed = (await client.listTools()).tools[0];
      expect(listed.outputSchema).toEqual({ type: 'object', additionalProperties: true });
      expect(listed.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });

      const result = await client.callTool({ name: 'get_place_info', arguments: {} });
      expect(result.structuredContent).toEqual({ placeId: 123 });
    } finally {
      await client.close();
      await server.close();
    }
  });

  test.each([
    ['returned', async () => ({
      content: [{ type: 'text', text: JSON.stringify({ error: 'Studio window appears minimized' }) }],
    })],
    ['thrown', async () => {
      throw new Error('Studio window appears minimized');
    }],
  ])('keeps the error text on a %s failure for modern clients', async (_kind, invoke) => {
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === 'get_place_info')!;
    const server = createToolServer({
      config: { name: 'test-server', version: '3.0.0', tools: [definition] },
      getTools: () => ({} as RobloxStudioTools),
      era: 'modern',
      invoke,
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const result = await client.callTool({ name: 'get_place_info', arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: 'text', text: JSON.stringify(result.structuredContent) },
      ]);
      expect(JSON.stringify(result.content)).toContain('Studio window appears minimized');
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('passes live client cancellation to the tool invocation context', async () => {
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === 'get_place_info')!;
    const fakeTools = {} as RobloxStudioTools;
    const lifecycle = new EventEmitter();
    const started = once(lifecycle, 'started');
    const handlerAborted = once(lifecycle, 'handler-aborted');
    let invocationSignal: AbortSignal | undefined;
    const server = createToolServer({
      config: { name: 'test-server', version: '3.0.0', tools: [definition] },
      getTools: () => fakeTools,
      era: 'modern',
      invoke: async (_tools, _name, _args, context) => {
        invocationSignal = context.signal;
        context.signal.addEventListener('abort', () => lifecycle.emit('handler-aborted'), { once: true });
        lifecycle.emit('started');
        await once(lifecycle, 'release');
        return { content: [{ type: 'text', text: JSON.stringify({ placeId: 123 }) }] };
      },
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const controller = new AbortController();

    try {
      const call = client.callTool(
        { name: 'get_place_info', arguments: {} },
        { signal: controller.signal },
      );
      call.catch(() => {});
      await started;
      expect(invocationSignal?.aborted).toBe(false);

      controller.abort();

      await handlerAborted;
      expect(invocationSignal?.aborted).toBe(true);
      lifecycle.emit('release');
      await expect(call).rejects.toThrow();
    } finally {
      lifecycle.emit('release');
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
  });

  test('forwards the invocation signal through the grep tool adapter', async () => {
    const grepScripts = jest.fn(async () => ({ content: [] }));
    const tools = { grepScripts } as unknown as RobloxStudioTools;
    const controller = new AbortController();

    await TOOL_HANDLERS.grep_scripts(
      tools,
      { pattern: 'needle', instance_id: 'instance:test' },
      { signal: controller.signal },
    );

    expect(grepScripts).toHaveBeenCalledWith(
      'needle',
      {
        caseSensitive: undefined,
        usePattern: undefined,
        contextLines: undefined,
        maxResults: undefined,
        maxResultsPerScript: undefined,
        filesOnly: undefined,
        path: undefined,
        classFilter: undefined,
      },
      'instance:test',
      controller.signal,
    );
  });

  test('forwards scope and limit options through the search_objects adapter', async () => {
    const searchObjects = jest.fn(async () => ({ content: [] }));
    const tools = { searchObjects } as unknown as RobloxStudioTools;

    await TOOL_HANDLERS.search_objects(tools, {
      query: 'door',
      searchType: 'name',
      path: 'game.Workspace.Map',
      className: 'BasePart',
      maxResults: 25,
      instance_id: 'instance:test',
    });

    expect(searchObjects).toHaveBeenCalledWith(
      'door',
      {
        searchType: 'name',
        propertyName: undefined,
        path: 'game.Workspace.Map',
        className: 'BasePart',
        maxResults: 25,
      },
      'instance:test',
    );
  });

  test('reuses validators across stateless HTTP requests without mixing legacy and modern results', async () => {
    const getPlaceInfo = jest.fn(async (instanceId: string) => ({
      content: [{ type: 'text', text: JSON.stringify({ instanceId }) }],
    }));
    const tools = { getPlaceInfo, dispose: jest.fn() } as unknown as RobloxStudioTools;
    const getValidator = jest.spyOn(AjvJsonSchemaValidator.prototype, 'getValidator');
    const app = createHttpServer(
      tools,
      new BridgeService(),
      new Set(['get_place_info']),
      { name: 'test-server', version: '3.0.0', tools: TOOL_DEFINITIONS },
    );
    const httpServer = await new Promise<HttpServer>((resolve, reject) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
      listening.once('error', reject);
    });
    const address = httpServer.address();
    if (!address || typeof address === 'string') throw new Error('HTTP test server did not bind a TCP port');

    const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
    const legacy = new Client({ name: 'legacy', version: '1.0.0' });
    const modern = new Client(
      { name: 'modern', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const transport = new StreamableHTTPClientTransport(url);

    try {
      await legacy.connect(transport);
      expect(transport.sessionId).toBeUndefined();
      await modern.connect(new StreamableHTTPClientTransport(url));

      const [legacyResult, modernResult] = await Promise.all([
        legacy.callTool({ name: 'get_place_info', arguments: { instance_id: 'a' } }),
        modern.callTool({ name: 'get_place_info', arguments: { instance_id: 'b' } }),
      ]);
      expect(legacyResult.structuredContent).toEqual({ instanceId: 'a' });
      expect(legacyResult.content).toEqual([{ type: 'text', text: JSON.stringify(legacyResult.structuredContent) }]);
      expect(modernResult.structuredContent).toEqual({ instanceId: 'b' });
      expect(modernResult.content).toEqual([]);

      const invalid = await legacy.callTool({ name: 'get_place_info', arguments: { instance_id: 42 } });
      expect(invalid.isError).toBe(true);
      expect(getPlaceInfo).toHaveBeenCalledTimes(2);
      // One input and one output validator for the only allowed tool, not per POST.
      expect(getValidator).toHaveBeenCalledTimes(2);
    } finally {
      getValidator.mockRestore();
      await Promise.allSettled([legacy.close(), modern.close()]);
      await app.cleanup();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  test('negotiates 2026-07-28 through the stdio entry', async () => {
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === 'get_place_info')!;
    const fakeTools = {} as RobloxStudioTools;
    const eras: string[] = [];
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(
      (context) => {
        eras.push(context.era);
        return createToolServer({
          config: { name: 'test-server', version: '3.0.0', tools: [definition] },
          getTools: () => fakeTools,
          era: context.era,
          invoke: async () => ({
            content: [{ type: 'text', text: JSON.stringify({ placeId: 123 }) }],
          }),
        });
      },
      { transport: serverTransport },
    );
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );

    try {
      await client.connect(clientTransport);
      const result = await client.callTool({ name: 'get_place_info', arguments: {} });
      expect(result.structuredContent).toEqual({ placeId: 123 });
      expect(eras).toContain('modern');
    } finally {
      await client.close().catch(() => {});
      await handle.close().catch(() => {});
    }
  });
});
