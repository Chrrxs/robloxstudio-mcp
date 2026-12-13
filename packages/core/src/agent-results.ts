import { z } from 'zod';

// Only project recognized successful replies. New fields (including path
// warnings, partial failures and pending job IDs) must survive as normal JSON.
const instance = z.strictObject({
  path: z.string(), name: z.string(), className: z.string(), ambiguous: z.boolean().optional(),
});
const tree = instance.extend({
  get children(): z.ZodOptional<z.ZodArray<typeof tree>> { return z.array(tree).optional(); },
  childCount: z.number().optional(), hasMore: z.boolean().optional(),
  childSummary: z.array(z.strictObject({
    className: z.string(), count: z.number(), examples: z.array(z.string()),
  })).optional(),
  note: z.enum(['Max depth reached - use this path to explore further', 'Use specific path to explore these objects']).optional(),
  hasSource: z.boolean().optional(), scriptType: z.string().optional(), enabled: z.boolean().optional(),
  visible: z.boolean().optional(), guiType: z.string().optional(), text: z.string().optional(),
  requestedPath: z.string().optional(), maxDepth: z.number().optional(),
  scriptsOnly: z.boolean().optional(), timestamp: z.number().optional(),
});
const overview = z.strictObject({
  type: z.literal('service_overview'), timestamp: z.number(),
  note: z.literal("Use path parameter to explore specific locations (e.g., 'game.ServerScriptService')"),
  services: z.array(instance.extend({ childCount: z.number(), hasChildren: z.boolean() })),
});
const objects = z.strictObject({
  results: z.array(instance), count: z.number(), truncated: z.boolean(), maxResults: z.number(),
  path: z.string(), query: z.string(), searchType: z.string(),
  className: z.string().optional(), propertyName: z.string().optional(),
});
const source = z.strictObject({
  path: z.string(), className: z.string(), lineCount: z.number(), source: z.string(),
  revision: z.string().optional(), enabled: z.boolean().optional(), truncated: z.boolean().optional(),
  startLine: z.number().optional(), endLine: z.number().optional(), note: z.string().optional(),
});
const grep = z.strictObject({
  pattern: z.string(), totalMatches: z.union([z.number(), z.string()]), scriptsSearched: z.number(),
  scriptsMatched: z.number(), truncated: z.boolean(),
  options: z.strictObject({
    filesOnly: z.boolean(), caseSensitive: z.boolean(), usePattern: z.boolean(),
    contextLines: z.number(), maxResults: z.number(), maxResultsPerScript: z.number(),
  }),
  results: z.array(z.strictObject({
    instancePath: z.string(), name: z.string(), className: z.string(),
    enabled: z.boolean().optional(), ambiguous: z.boolean().optional(),
    matches: z.array(z.strictObject({
      line: z.number(), column: z.number(), text: z.string(),
      before: z.array(z.string()), after: z.array(z.string()),
    })),
  })),
});

function label(path: string, entry: { className: string; name?: string; ambiguous?: boolean; enabled?: boolean }): string {
  // A renamed service is addressed by class, not its display name.
  const name = path === `game.${entry.className}` && entry.name !== undefined && entry.name !== entry.className
    ? ` ${JSON.stringify(entry.name)}` : '';
  return `${path} ${entry.className}${name}${entry.ambiguous ? ' [ambiguous]' : ''}${entry.enabled === false ? ' [disabled]' : ''}`;
}

function hierarchy(root: z.infer<typeof tree>): string {
  const lines: string[] = [];
  function visit(node: z.infer<typeof tree>, parent: string, indent: string): void {
    if (node.className === 'MoreIndicator') {
      lines.push(indent + node.name);
      return;
    }
    // Use the plugin's exact suffix, including bracket notation, never split on dots in names.
    const suffix = node.path.startsWith(parent + '.') || node.path.startsWith(parent + '[')
      ? node.path.slice(parent.length) : node.path;
    let line = indent + label(suffix, node);
    if (node.hasMore && node.childCount) line += ` +${node.childCount} children`;
    if (node.visible === false) line += ' [hidden]';
    if (node.text !== undefined) line += ` ${JSON.stringify(node.text)}`;
    if (node.childSummary) line += ` (${node.childSummary.map(c => `${c.count} ${c.className}`).join(', ')})`;
    lines.push(line);
    for (const child of node.children ?? []) visit(child, node.path, indent + '  ');
  }
  visit(root, '', '');
  return lines.join('\n');
}

function search(data: z.infer<typeof objects>): string {
  const rows = data.results.map(hit => label(hit.path, hit));
  if (data.truncated) rows.push(`Truncated at ${data.count}. Narrow path or raise maxResults.`);
  return rows.join('\n') || 'No matches.';
}

function matches(data: z.infer<typeof grep>): string {
  const cap = data.options.maxResultsPerScript;
  const lines = [`${data.totalMatches} ${data.totalMatches === 1 ? 'hit' : 'hits'} in ${data.scriptsMatched}/${data.scriptsSearched} scripts` +
    (data.truncated ? ' [truncated]' : '') + (cap ? ` [limit ${cap}/script]` : '')];
  for (const file of data.results) {
    lines.push(label(file.instancePath, file));
    // Overlapping context windows should not print the same source line twice.
    const rows = new Map<number, string>();
    for (const hit of file.matches) {
      for (const [i, text] of hit.before.entries()) {
        const n = hit.line - hit.before.length + i;
        if (!rows.has(n)) rows.set(n, `${n}- ${text}`);
      }
      rows.set(hit.line, `${hit.line}:${hit.column} ${hit.text}`);
      for (const [i, text] of hit.after.entries()) {
        const n = hit.line + i + 1;
        rows.set(n, `${n}- ${text}`);
      }
    }
    for (const row of rows.values()) lines.push(row);
  }
  return lines.join('\n');
}

function script(data: z.infer<typeof source>): string {
  let header = `${label(data.path, data)} ${data.lineCount} lines`;
  if (data.revision) header += ` revision=${data.revision}`;
  if (data.startLine !== undefined) header += ` (${data.startLine}-${data.endLine})`;
  if (data.truncated) header += ' [truncated]';
  if (data.note) header += `\n${data.note}`;
  // The plugin prefixes each line with "N: ". Keep the original indentation after the colon.
  return `${header}\n${data.source.replace(/^(\d+): /gm, '$1:')}`;
}

const editValue = z.strictObject({
  success: z.literal(true), message: z.literal('Code executed successfully'),
  output: z.tuple([]), returnValue: z.string().min(1),
});
const runtimeValue = z.strictObject({
  ok: z.literal(true), bridge: z.literal('ok'), output: z.tuple([]), result: z.string().min(1),
});

// A text projection has no structured output contract. A non-match falls back
// to the regular MCP envelope, never to an incomplete best-effort summary.
export const agentResults: ReadonlyMap<string, z.ZodType<string>> = new Map<string, z.ZodType<string>>([
  ['get_project_structure', z.union([
    tree.transform(hierarchy),
    overview.transform(data => data.services.map(s => `${label(s.path, s)} (${s.childCount})`).join('\n') || 'No services.'),
  ])],
  ['search_objects', objects.transform(search)],
  ['grep_scripts', grep.transform(matches)],
  ['get_script_source', source.transform(script)],
  ['execute_luau', editValue.transform(data => data.returnValue)],
  ['eval_server_runtime', runtimeValue.transform(data => data.result)],
  ['eval_client_runtime', runtimeValue.transform(data => data.result)],
]);
