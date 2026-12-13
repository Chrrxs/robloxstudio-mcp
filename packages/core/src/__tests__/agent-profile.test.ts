import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createToolServer, normalizeToolResult } from '../mcp-runtime.js';
import { getAllTools, getReadOnlyTools } from '../tools/definitions.js';
import type { RobloxStudioTools } from '../tools/index.js';

const script = { name: 'Config', className: 'ModuleScript', path: 'game.Shared.Config' };
const hit = { line: 3, column: 2, text: '\ta', before: ['b'], after: ['c'] };
const file = { instancePath: script.path, name: script.name, className: script.className, matches: [hit] };
const grep = {
  pattern: 'a', totalMatches: 1, scriptsSearched: 23, scriptsMatched: 1, truncated: false,
  options: { caseSensitive: false, usePattern: false, filesOnly: false, contextLines: 1, maxResults: 100, maxResultsPerScript: 0 },
  results: [file],
};
const search = {
  query: 'Config', searchType: 'name', path: 'game', count: 1, maxResults: 100, truncated: false, results: [script],
};
const source = {
  path: script.path, className: script.className, lineCount: 5, revision: '42:123',
  source: '2: \tlocal a = "abc"\n3:   return a', startLine: 2, endLine: 3,
};

function compact(name: string, data: unknown): string {
  const raw = { content: [{ type: 'text', text: JSON.stringify(data) }] };
  const result = normalizeToolResult(raw, 'legacy', name);
  expect(result.structuredContent).toBeUndefined();
  expect(result.isError).toBeUndefined();
  const block = result.content[0];
  if (result.content.length !== 1 || block.type !== 'text') throw new Error('Expected one text block');
  return block.text;
}

test('renders relative canonical paths, all duplicates, GUI data, and omitted descendants once', () => {
  const child = {
    path: 'game.Map["A.B"]', name: 'A.B', className: 'Part', ambiguous: true, hasMore: true, childCount: 4,
    note: 'Max depth reached - use this path to explore further',
  };
  const root = {
    path: 'game.Map', name: 'Map', className: 'Model', children: [child, child,
      { name: 'Title', path: 'game.Map.Title', className: 'TextLabel', visible: false, text: 'Hello\nthere' },
      { name: '... 3 more Part objects', path: 'game.Map [Part children]', className: 'MoreIndicator' },
    ],
    childSummary: [{ className: 'Part', count: 5, examples: ['A.B', 'A.B'] }],
  };
  const text = compact('get_project_structure', root);
  expect(text).toEqual([
    'game.Map Model (5 Part)', '  ["A.B"] Part [ambiguous] +4 children',
    '  ["A.B"] Part [ambiguous] +4 children', '  .Title TextLabel [hidden] "Hello\\nthere"',
    '  ... 3 more Part objects',
  ].join('\n'));
  expect(text.length).toBeLessThan(JSON.stringify(root).length / 3);
});

test('renders the default service overview, including renamed services', () => {
  expect(compact('get_project_structure', {
    type: 'service_overview', timestamp: 1,
    note: "Use path parameter to explore specific locations (e.g., 'game.ServerScriptService')",
    services: [{ name: 'Map', className: 'Workspace', path: 'game.Workspace', childCount: 17, hasChildren: true }],
  })).toBe('game.Workspace Workspace "Map" (17)');
});

test('keeps search paths copyable and distinguishes empty, exact and truncated results', () => {
  expect(compact('search_objects', search)).toBe('game.Shared.Config ModuleScript');
  expect(compact('search_objects', { ...search, count: 0, results: [] })).toBe('No matches.');
  expect(compact('search_objects', { ...search, truncated: true, results: [{ ...script, ambiguous: true }] }))
    .toMatch(/Config ModuleScript \[ambiguous\]\nTruncated at 1/);
});

test('groups grep by script, keeps columns, deduplicates context, and reports both limits', () => {
  const data = {
    ...grep, truncated: true, totalMatches: '>2', options: { ...grep.options, maxResults: 2, maxResultsPerScript: 2 },
    results: [{ ...file, ambiguous: true, enabled: false, matches: [hit,
      { line: 4, column: 1, text: 'c', before: ['\ta'], after: ['d'] },
    ] }],
  };
  expect(compact('grep_scripts', data)).toBe([
    '>2 hits in 1/23 scripts [truncated] [limit 2/script]', 'game.Shared.Config ModuleScript [ambiguous] [disabled]',
    '2- b', '3:2 \ta', '4:1 c', '5- d',
  ].join('\n'));
  expect(compact('grep_scripts', { ...grep, results: [{ ...file, matches: [] }], options: { ...grep.options, filesOnly: true } }))
    .toBe('1 hit in 1/23 scripts\ngame.Shared.Config ModuleScript');
  expect(compact('grep_scripts', { ...grep, totalMatches: 0, scriptsMatched: 0, results: [] })).toBe('0 hits in 0/23 scripts');
});

test('retains revision, line numbers, range, exact indentation, and truncation notice for safe edits', () => {
  expect(compact('get_script_source', { ...source, truncated: true, note: 'Read the rest.' })).toBe(
    'game.Shared.Config ModuleScript 5 lines revision=42:123 (2-3) [truncated]\nRead the rest.\n2:\tlocal a = "abc"\n3:  return a',
  );
});

test('only unwraps successful scalar evals without console output or extra state', () => {
  expect(compact('execute_luau', { success: true, message: 'Code executed successfully', output: [], returnValue: 'false' })).toBe('false');
  for (const name of ['eval_client_runtime', 'eval_server_runtime']) {
    expect(compact(name, { ok: true, bridge: 'ok', result: '0', output: [] })).toBe('0');
  }
});

test.each(['modern', 'legacy'] as const)('does not lose warnings, errors, media, pending identities or unknown fields (%s)', (era) => {
  for (const [name, payload] of [
    ['search_objects', { ...search, pathWarning: 'Ambiguous root', ambiguousPaths: ['game.Map'] }],
    ['get_script_source', { ...source, newField: 'must survive' }],
    ['grep_scripts', { ...grep, results: [{ ...file, matches: [{ ...hit, additional: true }] }] }],
    ['eval_client_runtime', { ok: true, bridge: 'ok', result: '0', output: ['hello'] }],
    ['eval_server_runtime', { state: 'pending', requestId: 'continue' }],
    ['execute_luau', { success: false, error: 'invalid code' }],
  ] as const) {
    const raw = { structuredContent: payload };
    expect(normalizeToolResult(raw, era, name)).toEqual(normalizeToolResult(raw, era));
  }
  const raw = { structuredContent: search, content: [{ type: 'image', mimeType: 'image/png', data: 'YQ==' }] };
  expect(normalizeToolResult(raw, era, 'search_objects')).toEqual(normalizeToolResult(raw, era));
});

async function session(inspector = false, allowedTools?: ReadonlySet<string>) {
  const invoke = jest.fn(async () => ({ structuredContent: search }));
  const server = createToolServer({
    config: { name: 'test', version: '1', tools: inspector ? getReadOnlyTools() : getAllTools() },
    era: 'legacy', compact: true, deferTools: true, allowedTools,
    getTools: () => ({} as RobloxStudioTools), invoke,
  });
  const client = new Client({ name: 'agent', version: '1' });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  await client.connect(front);
  return { client, invoke, close: async () => { await client.close(); await server.close(); } };
}

test('keeps the common loop resident, registers a real specialized tool only once and only in the requesting session', async () => {
  const a = await session();
  const b = await session();
  try {
    const initial = (await a.client.listTools()).tools;
    const names = initial.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining([
      'load_tool', 'search_objects', 'get_project_structure', 'grep_scripts', 'get_script_source',
      'edit_script_lines', 'solo_playtest', 'execute_luau', 'eval_server_runtime', 'eval_client_runtime',
    ]));
    expect(JSON.stringify(initial).length).toBeLessThan(26_000);
    expect(initial.find(t => t.name === 'search_objects')?.outputSchema).toBeUndefined();
    expect(names).not.toContain('capture_micro_profiler');
    const load = () => a.client.callTool({ name: 'load_tool', arguments: { name: 'capture_micro_profiler' } });
    await Promise.all([load(), load()]);
    expect(a.invoke).not.toHaveBeenCalled();
    const listed = (await a.client.listTools()).tools;
    expect(listed).toHaveLength(initial.length + 1);
    expect(listed.find(t => t.name === 'capture_micro_profiler')?.annotations?.readOnlyHint).toBe(false);
    expect((await b.client.listTools()).tools).toEqual(initial);
    const result = await a.client.callTool({ name: 'search_objects', arguments: { query: 'Config' } });
    expect(result.content).toEqual([{ type: 'text', text: 'game.Shared.Config ModuleScript' }]);
    expect(result.structuredContent).toBeUndefined();
    expect(a.invoke).toHaveBeenCalledTimes(1);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

test('discovery never widens the inspector edition or the configured allowlist', async () => {
  const { client, invoke, close } = await session(true, new Set(['search_objects', 'get_scene_analysis', 'execute_luau']));
  try {
    const tools = (await client.listTools()).tools;
    expect(tools.map(t => t.name)).toEqual(['search_objects', 'load_tool']);
    expect(tools[1].inputSchema.properties).toMatchObject({ name: { enum: ['get_scene_analysis'] } });
    for (const name of ['execute_luau', 'get_memory_breakdown', '__proto__']) {
      const result = await client.callTool({ name: 'load_tool', arguments: { name } });
      expect(result.isError).toBe(true);
    }
    expect((await client.listTools()).tools).toEqual(tools);
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});
