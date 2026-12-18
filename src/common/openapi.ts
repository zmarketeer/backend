import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { MetadataScanner } from '@nestjs/core/metadata-scanner';
import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject, OperationObject, ParameterObject, ReferenceObject, SchemaObject } from '@nestjs/swagger';
import { z } from 'zod';

type ComponentMap = Record<string, SchemaObject | ReferenceObject>;

/**
 * The DTOs in this project are zod, and they reach the handler through a parameter pipe, which
 * @nestjs/swagger cannot see. `@ZodApi` puts the same schemas in front of the document generator,
 * so a request body, a query string and a response are described by the object that already
 * validates them: there is no second hand-written copy to drift.
 *
 * A response schema is a whitelist of what goes over the wire. It is declared here, beside the
 * handler, and never generated from a table: a storage schema would publish every column,
 * including the ones that must not leave the process.
 */
export type ZodApiMeta = {
  summary?: string;
  body?: z.ZodType;
  query?: z.ZodType;
  /** The 2xx body. An array response is `{ schema, isArray: true }`. */
  response?: z.ZodType | { schema: z.ZodType; isArray: true };
  /**
   * What the 2xx body is sent as. JSON unless a route answers something else, which so far means the
   * one download that streams text/csv: a document that calls that JSON is describing a different
   * response from the one a caller gets.
   */
  produces?: string;
  /**
   * A request body that is not JSON: today that is the one upload, whose body is a multipart form
   * carrying the file's bytes. The field name is what the caller has to send, and the document says
   * so instead of describing a JSON object the route would never read.
   */
  multipart?: { field: string };
  /** Overrides the status derived from the HTTP method. */
  status?: number;
};

const META_KEY = 'zmarketeer:zod-api';

export function ZodApi(meta: ZodApiMeta): MethodDecorator {
  return (target, propertyKey) => {
    const previous: ZodApiMeta = Reflect.getMetadata(META_KEY, target, propertyKey) ?? {};
    Reflect.defineMetadata(META_KEY, { ...previous, ...meta }, target, propertyKey);
  };
}

const VERBS: Record<number, string> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
};

/** Nest's ':id' is OpenAPI's '{id}', and a bare route decorator carries a trailing slash. */
function normalize(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}').replace(/^\/+|\/+$/g, '');
}

function rewriteRefs(node: unknown): unknown {
  return JSON.parse(JSON.stringify(node).replaceAll('#/$defs/', '#/components/schemas/'));
}

/**
 * OpenAPI 3.0, which @nestjs/swagger emits, carries one `example`; JSON Schema (and 3.1) carry an
 * `examples` array, which the swagger UI ignores. Hoisting the first entry keeps a zod
 * `.meta({ examples: [...] })` visible where a person reads the document.
 */
function hoistExamples(node: SchemaObject): SchemaObject {
  if (Array.isArray((node as { examples?: unknown[] }).examples) && (node as { examples: unknown[] }).examples.length) {
    (node as { example?: unknown }).example = (node as { examples: unknown[] }).examples[0];
  }
  for (const value of Object.values((node as { properties?: Record<string, SchemaObject> }).properties ?? {})) {
    hoistExamples(value);
  }
  for (const key of ['items', 'additionalProperties'] as const) {
    const child = (node as Record<string, unknown>)[key];
    if (child && typeof child === 'object') hoistExamples(child as SchemaObject);
  }
  return node;
}

/** Converts a zod schema to an OpenAPI schema, hoisting its $defs into components.schemas. */
export function toOpenApiSchema(
  schema: z.ZodType,
  name: string,
  components: ComponentMap,
): SchemaObject {
  const json = z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' }) as Record<string, unknown>;
  const defs = (json.$defs ?? {}) as Record<string, SchemaObject>;
  delete json.$defs;
  delete json.$schema;
  for (const [key, value] of Object.entries(defs)) {
    if (!components[key]) components[key] = rewriteRefs(value) as SchemaObject;
  }
  const converted = hoistExamples(rewriteRefs(json) as SchemaObject);
  if (!components[name]) components[name] = converted;
  return { $ref: `#/components/schemas/${name}` } as unknown as SchemaObject;
}

function parametersFromQuery(
  query: z.ZodType,
  name: string,
  components: ComponentMap,
): ParameterObject[] {
  const ref = toOpenApiSchema(query, name, components) as unknown as { $ref: string };
  const object = components[name] as SchemaObject & { properties?: Record<string, SchemaObject>; required?: string[] };
  void ref;
  return Object.entries(object.properties ?? {}).map(([key, property]) => ({
    name: key,
    in: 'query',
    required: (object.required ?? []).includes(key),
    schema: property,
  })) as ParameterObject[];
}

function pathParameters(path: string): ParameterObject[] {
  const names = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  return names.map((name) => ({
    name,
    in: 'path',
    required: true,
    schema: name === 'id' ? { type: 'string', format: 'uuid' } : { type: 'string' },
  })) as ParameterObject[];
}

function mergeOperationParameters(
  operation: OperationObject,
  fullPath: string,
  meta: ZodApiMeta,
  base: string,
  components: ComponentMap,
): ParameterObject[] {
  const declared = new Map<string, ParameterObject>();
  for (const parameter of pathParameters(fullPath)) declared.set(`path:${parameter.name}`, parameter);
  for (const parameter of meta.query ? parametersFromQuery(meta.query, `${base}_Query`, components) : []) {
    declared.set(`query:${parameter.name}`, parameter);
  }
  for (const parameter of (operation.parameters ?? []) as ParameterObject[]) {
    const key = `${parameter.in}:${parameter.name}`;
    if (!declared.has(key)) declared.set(key, parameter);
  }
  return [...declared.values()];
}

function applyRequestBody(operation: OperationObject, meta: ZodApiMeta, base: string, components: ComponentMap) {
  if (meta.body) {
    operation.requestBody = {
      required: true,
      content: { 'application/json': { schema: toOpenApiSchema(meta.body, `${base}_Body`, components) } },
    };
  }
  if (meta.multipart) {
    operation.requestBody = {
      required: true,
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            required: [meta.multipart.field],
            properties: { [meta.multipart.field]: { type: 'string', format: 'binary' } },
          },
        },
      },
    };
  }
}

function applyResponseSchema(
  operation: OperationObject,
  meta: ZodApiMeta,
  verb: string,
  base: string,
  components: ComponentMap,
) {
  if (!meta.response) return;
  const isArray = typeof meta.response === 'object' && 'isArray' in meta.response;
  const schema = isArray ? (meta.response as { schema: z.ZodType }).schema : (meta.response as z.ZodType);
  const ref = toOpenApiSchema(schema, `${base}_Response`, components);
  const status = String(meta.status ?? (verb === 'post' ? 201 : 200));
  operation.responses = {
    ...operation.responses,
    [status]: {
      description: 'Success',
      content: { [meta.produces ?? 'application/json']: { schema: isArray ? { type: 'array', items: ref } : ref } },
    },
  };
}

function applyHandlerMeta(input: {
  doc: OpenAPIObject;
  components: ComponentMap;
  controllerName: string;
  controllerPath: string;
  prototype: object;
  methodName: string;
}) {
  const { doc, components, controllerName, controllerPath, prototype, methodName } = input;
  const handler = (prototype as Record<string, (...args: unknown[]) => unknown>)[methodName];
  const meta: ZodApiMeta | undefined = Reflect.getMetadata(META_KEY, prototype, methodName);
  if (!meta) return;

  const verb = VERBS[Reflect.getMetadata(METHOD_METADATA, handler)];
  const methodPath = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '');
  const fullPath = `/${[controllerPath, normalize(methodPath)].filter(Boolean).join('/')}`;
  const operation = (doc.paths?.[fullPath] as Record<string, OperationObject> | undefined)?.[verb];
  if (!operation) return;

  const base = `${controllerName}_${methodName}`;
  if (meta.summary) operation.summary = meta.summary;
  operation.parameters = mergeOperationParameters(operation, fullPath, meta, base, components);
  applyRequestBody(operation, meta, base, components);
  applyResponseSchema(operation, meta, verb, base, components);
}

/**
 * Walks every controller the app registered and writes the declared zod schemas into the document
 * that @nestjs/swagger produced. Controllers are found through the module container, so a handler
 * cannot be skipped by forgetting to register it anywhere.
 */
export function applyZodApi(app: INestApplication, doc: OpenAPIObject): OpenAPIObject {
  const components = (doc.components ??= {}).schemas ?? ((doc.components as { schemas: ComponentMap }).schemas = {});
  const modules = app.get(ModulesContainer);
  const scanner = new MetadataScanner();

  for (const module of modules.values()) {
    for (const wrapper of module.controllers.values()) {
      const { instance, metatype } = wrapper;
      if (!instance || !metatype) continue;
      const controllerPath = normalize(String(Reflect.getMetadata(PATH_METADATA, metatype) ?? ''));
      const prototype = Object.getPrototypeOf(instance) as object;
      for (const methodName of scanner.getAllMethodNames(prototype)) {
        applyHandlerMeta({ doc, components, controllerName: metatype.name, controllerPath, prototype, methodName });
      }
    }
  }
  return doc;
}
