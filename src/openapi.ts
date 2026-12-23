/**
 * OpenAPI 3.x -> gateway operations.
 *
 * Every operation in the document becomes one tool. GET operations are "read"
 * tools; everything else is a "write" tool and goes through dry-run + approval.
 */
import { parse as parseYaml } from 'yaml';

export type JsonSchema = Record<string, unknown>;

export interface Parameter {
  name: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  schema: JsonSchema;
}

export interface Operation {
  operationId: string;
  method: string; // upper-case
  path: string; // as written in the spec, e.g. /orders/{id}
  kind: 'read' | 'write';
  summary: string;
  parameters: Parameter[];
  requestBody?: { required: boolean; contentType: string; schema: JsonSchema };
  /** JSON schema for the tool's arguments: one property per parameter, plus `body`. */
  inputSchema: JsonSchema;
}

export interface OpenApiDocument {
  openapi?: string;
  info?: { title?: string; version?: string };
  servers?: Array<{ url: string }>;
  paths?: Record<string, Record<string, unknown>>;
  components?: { schemas?: Record<string, JsonSchema> };
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

export function parseSpec(text: string): OpenApiDocument {
  const trimmed = text.trimStart();
  const doc = (trimmed.startsWith('{') ? JSON.parse(text) : parseYaml(text)) as OpenApiDocument;
  if (!doc || typeof doc !== 'object' || !doc.openapi?.startsWith('3.')) {
    throw new Error('Only OpenAPI 3.x documents are supported');
  }
  return doc;
}

export function operationsFromSpec(doc: OpenApiDocument): Operation[] {
  const ops: Operation[] = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    const pathLevelParams = (item.parameters as unknown[] | undefined) ?? [];
    for (const method of METHODS) {
      const raw = item[method] as Record<string, unknown> | undefined;
      if (!raw) continue;
      const parameters = [...pathLevelParams, ...((raw.parameters as unknown[]) ?? [])]
        .map((p) => resolve(doc, p) as Record<string, unknown>)
        .filter((p) => ['path', 'query', 'header'].includes(p.in as string))
        .map<Parameter>((p) => ({
          name: p.name as string,
          in: p.in as Parameter['in'],
          required: p.in === 'path' ? true : Boolean(p.required),
          schema: resolve(doc, p.schema ?? { type: 'string' }) as JsonSchema,
        }));

      let requestBody: Operation['requestBody'];
      const rb = resolve(doc, raw.requestBody) as Record<string, unknown> | undefined;
      if (rb?.content) {
        const content = rb.content as Record<string, { schema?: unknown }>;
        const contentType = Object.keys(content).find((t) => t.includes('json')) ?? Object.keys(content)[0];
        if (contentType) {
          requestBody = {
            required: Boolean(rb.required),
            contentType,
            schema: resolve(doc, content[contentType].schema ?? {}) as JsonSchema,
          };
        }
      }

      const operationId = (raw.operationId as string) ?? `${method}_${path.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`;
      ops.push({
        operationId,
        method: method.toUpperCase(),
        path,
        kind: method === 'get' ? 'read' : 'write',
        summary: (raw.summary as string) ?? (raw.description as string) ?? operationId,
        parameters,
        requestBody,
        inputSchema: buildInputSchema(parameters, requestBody),
      });
    }
  }
  return ops;
}

function buildInputSchema(parameters: Parameter[], requestBody?: Operation['requestBody']): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const p of parameters) {
    properties[p.name] = { ...p.schema, description: `${p.in} parameter${p.schema.description ? `: ${p.schema.description}` : ''}` };
    if (p.required) required.push(p.name);
  }
  if (requestBody) {
    properties.body = { ...requestBody.schema, description: requestBody.schema.description ?? 'Request body' };
    if (requestBody.required) required.push('body');
  }
  const schema: JsonSchema = { type: 'object', properties, additionalProperties: false };
  if (required.length) schema.required = required;
  return schema;
}

/** Resolve local `$ref`s (`#/components/schemas/X`) recursively. Cycles are cut with `{}`. */
export function resolve(doc: OpenApiDocument, node: unknown, seen: Set<string> = new Set()): unknown {
  if (Array.isArray(node)) return node.map((n) => resolve(doc, n, seen));
  if (!node || typeof node !== 'object') return node;
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === 'string') {
    const ref = obj.$ref;
    if (seen.has(ref)) return {};
    if (!ref.startsWith('#/')) throw new Error(`Only local $refs are supported, got ${ref}`);
    const target = ref
      .slice(2)
      .split('/')
      .reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], doc);
    if (target === undefined) throw new Error(`Unresolved $ref ${ref}`);
    return resolve(doc, target, new Set([...seen, ref]));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = resolve(doc, v, seen);
  return out;
}

/** Build the upstream request for an operation from tool arguments. */
export function buildRequest(baseUrl: string, op: Operation, args: Record<string, unknown>): Request {
  const base = new URL(baseUrl);
  let path = op.path;
  const headers = new Headers({ accept: 'application/json' });
  const query = new URLSearchParams();
  for (const p of op.parameters) {
    const value = args[p.name];
    if (value === undefined || value === null) continue;
    if (p.in === 'path') path = path.replace(`{${p.name}}`, encodeURIComponent(String(value)));
    else if (p.in === 'query') query.set(p.name, String(value));
    else headers.set(p.name, String(value));
  }
  const url = new URL(base.origin + base.pathname.replace(/\/$/, '') + path);
  url.search = query.toString();
  const init: RequestInit = { method: op.method, headers };
  if (op.requestBody && args.body !== undefined) {
    headers.set('content-type', op.requestBody.contentType);
    init.body = JSON.stringify(args.body);
  }
  return new Request(url.toString(), init);
}

/** Light argument validation: required properties and primitive types. */
export function validateArgs(op: Operation, args: Record<string, unknown>): string | null {
  const schema = op.inputSchema;
  const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
  for (const key of (schema.required as string[] | undefined) ?? []) {
    if (args[key] === undefined) return `missing required argument "${key}"`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = props[key];
    if (!prop) return `unknown argument "${key}"`;
    const expected = prop.type as string | undefined;
    if (!expected || value === null) continue;
    const actual = Array.isArray(value) ? 'array' : typeof value;
    const ok =
      expected === actual ||
      (expected === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
      (expected === 'number' && typeof value === 'number');
    if (!ok) return `argument "${key}" should be ${expected}, got ${actual}`;
  }
  return null;
}
