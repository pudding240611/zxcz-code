import { isObject as isRecord } from "effect/Predicate";

import type { RemoteWorkspaceCapabilities } from "@t3tools/contracts";
import { exposeReadRevisionStrings } from "./WebCodexReadRevision.ts";
import { acceptsProjectDefault } from "./WebCodexArgInjection.ts";
import {
  isBlockedAdminTool,
  toolBlockedByTrustedSubpaths,
  toolCapabilityError,
} from "./WebCodexToolGating.ts";
import {
  makeProjectOptionalInInputSchema,
  sanitizeMcpToolInputSchema,
  upstreamSchemaAcceptsEnvObject,
} from "./WebCodexSchemaSanitizer.ts";

const PROMOTED_CODING_TOOLS = [
  "edit_project_files",
  "apply_patch",
  "get_git_status",
  "stop_job",
] as const;
export type PromotedCodingToolName = (typeof PROMOTED_CODING_TOOLS)[number];
export const PROMOTED_CODING_TOOL_SET = new Set<string>(PROMOTED_CODING_TOOLS);
export const GATEWAY_FALLBACK_TOOLS = new Set<string>([
  "apply_patch",
  "get_git_status",
  "stop_job",
]);
export interface CachedToolMeta {
  readonly readOnlyHint: boolean;
  readonly hasProjectParam: boolean;
  readonly hasProjectIdParam: boolean;
  readonly hasEnvParam: boolean;
  readonly additionalPropertiesFalse: boolean;
  readonly exposedSchema?: Record<string, unknown>;
}
export const isWebCodexToolExposed = (
  name: string,
  capabilities: RemoteWorkspaceCapabilities | undefined,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): boolean =>
  !isBlockedAdminTool(name) &&
  !toolBlockedByTrustedSubpaths(name, trustedSubpaths) &&
  toolCapabilityError(name, name, capabilities) === undefined;

const SHELL_TOOLS_WITH_CWD = new Set(["run_shell", "run_process"]);

const withRequiredWorkingDir = (
  schema: Record<string, unknown>,
  name: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
) =>
  (trustedSubpaths?.length ?? 0) > 1 && SHELL_TOOLS_WITH_CWD.has(name)
    ? {
        ...schema,
        required: [...new Set([...(Array.isArray(schema.required) ? schema.required : []), "cwd"])],
      }
    : schema;

const shapeInputSchema = (name: string, rawSchema: Record<string, unknown>) => {
  const sanitized = sanitizeMcpToolInputSchema(rawSchema);
  const exposed = acceptsProjectDefault(name)
    ? makeProjectOptionalInInputSchema(sanitized)
    : sanitized;
  if (SHELL_TOOLS_WITH_CWD.has(name)) {
    const properties = isRecord(exposed.properties) ? exposed.properties : {};
    exposed.properties = {
      ...properties,
      cwd: properties.cwd ?? {
        type: "string",
        description: "Working directory relative to the project root.",
      },
    };
  }
  exposeReadRevisionStrings(exposed);
  return exposed;
};

export const normalizePromotedToolFromManifest = (
  toolName: PromotedCodingToolName,
  manifest: Record<string, unknown>,
): Record<string, unknown> | null => {
  const rawSchema = isRecord(manifest.input_schema)
    ? manifest.input_schema
    : isRecord(manifest.inputSchema)
      ? manifest.inputSchema
      : undefined;
  if (rawSchema === undefined) return null;

  const inputSchema = sanitizeMcpToolInputSchema(structuredClone(rawSchema));

  const description =
    typeof manifest.description === "string" && manifest.description.trim().length > 0
      ? manifest.description.trim()
      : `Invoke WebCodex ${toolName} tool.`;

  const annotations =
    toolName === "get_git_status"
      ? { readOnlyHint: true }
      : { readOnlyHint: false, destructiveHint: true };

  return {
    name: toolName,
    description,
    inputSchema,
    annotations,
  };
};

export const collectMissingPromotedToolsFromPayload = (
  payload: unknown,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): Array<PromotedCodingToolName> => {
  if (!isRecord(payload) || !isRecord(payload.result) || !Array.isArray(payload.result.tools)) {
    return [];
  }
  const nativeNames = new Set<string>();
  for (const entry of payload.result.tools) {
    if (isRecord(entry) && typeof entry.name === "string") {
      nativeNames.add(entry.name);
    }
  }
  if (!nativeNames.has("call_runtime_tool") || !nativeNames.has("read_tool_manifest")) {
    return [];
  }
  return PROMOTED_CODING_TOOLS.filter((name) => {
    if (nativeNames.has(name)) return false;
    if (toolBlockedByTrustedSubpaths(name, trustedSubpaths)) {
      return false;
    }
    return true;
  });
};

export const shapeToolCatalog = (
  payload: unknown,
  capabilities?: RemoteWorkspaceCapabilities,
  options?: {
    readonly trustedSubpaths?: ReadonlyArray<string>;
    readonly promotedTools?: ReadonlyArray<Record<string, unknown>>;
  },
):
  | {
      readonly payload: unknown;
      readonly nativeNames: Set<string>;
      readonly meta: Map<string, CachedToolMeta>;
    }
  | undefined => {
  if (!isRecord(payload) || !isRecord(payload.result) || !Array.isArray(payload.result.tools)) {
    return undefined;
  }

  // Record raw upstream native tools before admin/capability filtering so call forwarding
  // accurately distinguishes native top-level tools from promoted runtime-gateway tools.
  const nativeNames = new Set<string>();
  for (const entry of payload.result.tools) {
    if (isRecord(entry) && typeof entry.name === "string") {
      nativeNames.add(entry.name);
    }
  }

  const filteredTools: unknown[] = [];
  const emittedNames = new Set<string>();
  const meta = new Map<string, CachedToolMeta>();

  const processToolEntry = (entry: Record<string, unknown>, name: string): void => {
    const annotations = isRecord(entry.annotations) ? entry.annotations : undefined;
    const inputSchema = isRecord(entry.inputSchema) ? entry.inputSchema : undefined;
    const rawProps = isRecord(inputSchema?.properties) ? inputSchema.properties : undefined;
    const rawEnvSchema = rawProps !== undefined ? rawProps.env : undefined;
    const hasEnvParam =
      inputSchema !== undefined && upstreamSchemaAcceptsEnvObject(rawEnvSchema, inputSchema);
    const exposedSchema =
      inputSchema !== undefined ? shapeInputSchema(name, inputSchema) : undefined;
    const properties = isRecord(exposedSchema?.properties) ? exposedSchema.properties : rawProps;
    meta.set(name, {
      readOnlyHint: annotations?.readOnlyHint === true,
      hasProjectParam: properties !== undefined && Object.hasOwn(properties, "project"),
      hasProjectIdParam: properties !== undefined && Object.hasOwn(properties, "project_id"),
      hasEnvParam,
      additionalPropertiesFalse: inputSchema?.additionalProperties === false,
      ...(exposedSchema === undefined ? {} : { exposedSchema }),
    });
    const exposedEntry =
      exposedSchema === undefined
        ? entry
        : {
            ...entry,
            inputSchema: withRequiredWorkingDir(exposedSchema, name, options?.trustedSubpaths),
          };
    emittedNames.add(name);
    filteredTools.push(exposedEntry);
  };

  for (const entry of payload.result.tools) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    if (!isWebCodexToolExposed(entry.name, capabilities, options?.trustedSubpaths)) continue;
    processToolEntry(entry, entry.name);
  }

  if (options?.promotedTools !== undefined) {
    for (const promoted of options.promotedTools) {
      if (!isRecord(promoted) || typeof promoted.name !== "string") continue;
      if (nativeNames.has(promoted.name) || emittedNames.has(promoted.name)) continue;
      if (!isWebCodexToolExposed(promoted.name, capabilities, options.trustedSubpaths)) continue;
      processToolEntry(promoted, promoted.name);
    }
  }

  return {
    nativeNames,
    meta,
    payload: {
      ...payload,
      result: { ...payload.result, tools: filteredTools },
    },
  };
};

export const extractManifestObjectFromToolResult = (
  payload: unknown,
): Record<string, unknown> | undefined => {
  if (!isRecord(payload) || payload.error !== undefined || !isRecord(payload.result)) {
    return undefined;
  }
  if (payload.result.isError === true) return undefined;

  const structured = isRecord(payload.result.structuredContent)
    ? payload.result.structuredContent
    : undefined;
  if (structured !== undefined) {
    if (structured.success === false) return undefined;
    if (isRecord(structured.output)) {
      return isRecord(structured.output.contract) ? structured.output.contract : structured.output;
    }
    if (isRecord(structured.input_schema) || isRecord(structured.inputSchema)) return structured;
  }

  if (Array.isArray(payload.result.content)) {
    for (const block of payload.result.content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(block.text);
        if (!isRecord(parsed)) continue;
        if (parsed.success === false) return undefined;
        if (isRecord(parsed.output)) {
          return isRecord(parsed.output.contract) ? parsed.output.contract : parsed.output;
        }
        if (isRecord(parsed.input_schema) || isRecord(parsed.inputSchema)) return parsed;
      } catch {
        // Ignore non-JSON text blocks.
      }
    }
  }
  return undefined;
};

export interface WebCodexManifestOptions {
  readonly capabilities: RemoteWorkspaceCapabilities | undefined;
  readonly trustedSubpaths: ReadonlyArray<string> | undefined;
  readonly nativeNames: ReadonlySet<string> | undefined;
  readonly getDirectSchema: (name: string) => Record<string, unknown> | undefined;
}

export const shapeWebCodexManifest = (
  value: unknown,
  options: WebCodexManifestOptions,
): unknown => {
  const visible = (name: string) =>
    isWebCodexToolExposed(name, options.capabilities, options.trustedSubpaths);
  const flowReferencesHiddenTool = (flow: unknown): boolean => {
    if (typeof flow === "string") {
      return (flow.match(/[a-z][a-z0-9]*(?:_[a-z0-9]+)+/gi) ?? []).some((name) => !visible(name));
    }
    if (Array.isArray(flow)) return flow.some(flowReferencesHiddenTool);
    return (
      isRecord(flow) &&
      Object.entries(flow).some(
        ([key, child]) => flowReferencesHiddenTool(key) || flowReferencesHiddenTool(child),
      )
    );
  };
  const visit = (node: unknown, listedTool?: string): unknown => {
    if (Array.isArray(node))
      return node
        .filter((child) => typeof child !== "string" || visible(child))
        .flatMap((child) => {
          const shaped = visit(child);
          return shaped === undefined ? [] : [shaped];
        });
    if (!isRecord(node)) return node;
    const name = [node.tool_name, node.name, node.tool, listedTool].find(
      (value): value is string => typeof value === "string",
    );
    if (name !== undefined && !visible(name)) return undefined;
    const shaped = { ...node };
    if (Array.isArray(node.recommended_flows)) {
      shaped.recommended_flows = node.recommended_flows.filter(
        (flow) => !flowReferencesHiddenTool(flow),
      );
    } else if (isRecord(node.recommended_flows)) {
      shaped.recommended_flows = Object.fromEntries(
        Object.entries(node.recommended_flows).filter(
          ([key, flow]) => !flowReferencesHiddenTool(key) && !flowReferencesHiddenTool(flow),
        ),
      );
    }
    for (const key of [
      "output",
      "manifest",
      "contract",
      "names",
      "tools",
      "entries",
      "direct_tools",
      "gateway_tools",
    ] as const) {
      const child = node[key];
      if (key.endsWith("tools") && isRecord(child)) {
        shaped[key] = Object.fromEntries(
          Object.entries(child).flatMap(([key, entry]) => {
            const tool = visible(key) ? visit(entry, key) : undefined;
            return tool === undefined ? [] : [[key, tool]];
          }),
        );
      } else if (child !== undefined) {
        const result = visit(child);
        if (result === undefined) return undefined;
        shaped[key] = result;
      }
    }
    if (isRecord(node.categories)) {
      shaped.categories = Object.fromEntries(
        Object.entries(node.categories).flatMap(([category, names]) => {
          const tools = Array.isArray(names)
            ? names.filter((name): name is string => typeof name === "string" && visible(name))
            : [];
          return tools.length > 0 ? [[category, tools]] : [];
        }),
      );
    }
    if (Array.isArray(shaped.tools)) {
      for (const field of ["count", "returned_count"] as const) {
        if (typeof node[field] === "number") shaped[field] = shaped.tools.length;
      }
    }
    if (name === undefined) return shaped;

    const route = isRecord(node.route) ? node.route : undefined;
    const primary = isRecord(route?.primary) ? route.primary : undefined;
    const directSchema = options.getDirectSchema(name);
    const direct =
      directSchema !== undefined ||
      (options.nativeNames?.has(name) ??
        (primary?.mode ?? route?.mode ?? node.availability) === "direct") ||
      PROMOTED_CODING_TOOL_SET.has(name);
    const schemaKey = Object.hasOwn(node, "inputSchema") ? "inputSchema" : "input_schema";
    const rawSchema = node[schemaKey];
    const schema =
      directSchema ?? (isRecord(rawSchema) ? shapeInputSchema(name, rawSchema) : undefined);
    if (schema !== undefined && rawSchema !== undefined) {
      shaped[schemaKey] = withRequiredWorkingDir(schema, name, options.trustedSubpaths);
    }
    if (direct) {
      if (route !== undefined) {
        shaped.route =
          primary === undefined
            ? { mode: "direct" }
            : { ...route, primary: { mode: "direct", tool: name }, fallback: null };
      }
      if (Object.hasOwn(node, "availability")) shaped.availability = "direct";
      if (Object.hasOwn(node, "gateway_tool")) shaped.gateway_tool = null;
    }
    if (acceptsProjectDefault(name)) {
      if (typeof node.requires_project === "boolean") shaped.requires_project = false;
      if (Array.isArray(node.required)) {
        shaped.required = node.required.filter(
          (key) => key !== "project" && key !== "project_id" && key !== "_wc",
        );
      }
    }
    return shaped;
  };
  return (
    visit(value) ?? { success: false, error: "This tool is unavailable in the bound workspace." }
  );
};
