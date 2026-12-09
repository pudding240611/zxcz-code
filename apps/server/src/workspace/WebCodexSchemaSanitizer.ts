import { isObject as isRecord } from "effect/Predicate";

const PROJECT_PARAM_SCHEMA_CONSTRAINTS = [
  "pattern",
  "enum",
  "const",
  "minLength",
  "maxLength",
  "format",
] as const;

const OPTIONAL_PROJECT_PARAM_DESCRIPTION =
  'Optional; automatically bound to this thread\'s workspace (omit or pass "workspace").';
export const makeProjectOptionalInInputSchema = (
  rawSchema: Record<string, unknown>,
): Record<string, unknown> => {
  const cloned = structuredClone(rawSchema);
  if (!isRecord(cloned.properties)) return cloned;
  const props = cloned.properties;
  const hasProject = Object.hasOwn(props, "project");
  const hasProjectId = Object.hasOwn(props, "project_id");
  if (!hasProject && !hasProjectId) return cloned;

  if (Array.isArray(cloned.required)) {
    const filteredRequired = cloned.required.filter(
      (field) => field !== "project" && field !== "project_id",
    );
    if (filteredRequired.length === 0) {
      delete cloned.required;
    } else {
      cloned.required = filteredRequired;
    }
  }

  for (const key of ["project", "project_id"] as const) {
    const fieldSchema = props[key];
    if (!isRecord(fieldSchema)) continue;
    for (const constraint of PROJECT_PARAM_SCHEMA_CONSTRAINTS) {
      delete fieldSchema[constraint];
    }
    fieldSchema.description = OPTIONAL_PROJECT_PARAM_DESCRIPTION;
  }
  return cloned;
};

const SAFE_INTEGER_SCHEMA_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

const isNullJsonSchema = (value: unknown): boolean =>
  isRecord(value) && value.type === "null" && Object.keys(value).length === 1;

const resolveLocalSchemaRef = (
  ref: string,
  defs: Record<string, unknown>,
  seenRefs: ReadonlySet<string>,
): unknown => {
  if (seenRefs.has(ref)) return undefined;
  const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
  if (!match?.[1]) return undefined;
  const key = match[1].replace(/~1/g, "/").replace(/~0/g, "~");
  return Object.hasOwn(defs, key) ? defs[key] : undefined;
};

const unionTagValue = (branch: Record<string, unknown>, key: string): string | undefined => {
  const props = isRecord(branch.properties) ? branch.properties : undefined;
  const prop = props !== undefined && isRecord(props[key]) ? props[key] : undefined;
  if (prop === undefined) return undefined;
  if (typeof prop.const === "string") return prop.const;
  if (Array.isArray(prop.enum) && prop.enum.length === 1 && typeof prop.enum[0] === "string") {
    return prop.enum[0];
  }
  return undefined;
};

const hasPatternProperties = (schema: Record<string, unknown>): boolean =>
  isRecord(schema.patternProperties) && Object.keys(schema.patternProperties).length > 0;

const strictlyForbidsExtraKeys = (schema: Record<string, unknown>): boolean =>
  schema.additionalProperties === false && !hasPatternProperties(schema);

const mergeSharedUnionPropertySchema = (
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> => {
  if (JSON.stringify(existing) === JSON.stringify(incoming)) {
    return existing;
  }
  const sharedDescription =
    typeof existing.description === "string"
      ? existing.description
      : typeof incoming.description === "string"
        ? incoming.description
        : undefined;
  const descriptionField =
    sharedDescription !== undefined ? { description: sharedDescription } : {};
  if (depth > 8) {
    // At the recursion cap, drop array/object structure instead of fabricating a mismatched items type.
    if (
      typeof existing.type === "string" &&
      existing.type === incoming.type &&
      existing.type !== "array"
    ) {
      return {
        type: existing.type,
        ...descriptionField,
      };
    }
    return descriptionField;
  }
  if (
    existing.type === "string" &&
    incoming.type === "string" &&
    Array.isArray(existing.enum) &&
    Array.isArray(incoming.enum)
  ) {
    return {
      type: "string",
      enum: [...new Set([...existing.enum, ...incoming.enum])],
      ...descriptionField,
    };
  }
  if (existing.type === "array" && incoming.type === "array") {
    let mergedItems: Record<string, unknown>;
    if (isRecord(existing.items) && isRecord(incoming.items)) {
      const candidate = mergeSharedUnionPropertySchema(existing.items, incoming.items, depth + 1);
      mergedItems =
        typeof candidate.type === "string" || Array.isArray(candidate.anyOf)
          ? candidate
          : { anyOf: [existing.items, incoming.items] };
    } else if (isRecord(existing.items)) {
      mergedItems = {};
    } else if (isRecord(incoming.items)) {
      mergedItems = {};
    } else {
      mergedItems = {};
    }
    return {
      type: "array",
      items: mergedItems,
      ...descriptionField,
    };
  }
  if (
    existing.type === "object" &&
    incoming.type === "object" &&
    isRecord(existing.properties) &&
    isRecord(incoming.properties)
  ) {
    const mergedObject = mergeObjectUnionBranches([existing, incoming], depth + 1);
    if (mergedObject !== undefined) {
      return { ...mergedObject, ...descriptionField };
    }
  }
  if (typeof existing.type === "string" && existing.type === incoming.type) {
    // Same base type across branches, but different constraints: drop branch-specific
    // constraints (enum, pattern, min/max) so valid inputs for later branches are not rejected.
    return {
      type: existing.type,
      ...descriptionField,
    };
  }
  // Different types across branches: relax to avoid rejecting valid inputs from later branches.
  return descriptionField;
};

const mergeObjectUnionBranches = (
  branches: ReadonlyArray<unknown>,
  depth = 0,
): Record<string, unknown> | undefined => {
  if (depth > 8) return undefined;
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (
      branch,
    ): branch is Record<string, unknown> & { readonly properties: Record<string, unknown> } =>
      isRecord(branch) &&
      (branch.type === "object" || branch.type === undefined) &&
      isRecord(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;

  const firstKeys = Object.keys(objects[0]!.properties);
  const tagKey = firstKeys.find((key) => {
    const values = objects.map((obj) => unionTagValue(obj, key));
    return (
      values.every((val): val is string => val !== undefined) &&
      new Set(values).size === values.length
    );
  });

  const mergedProps: Record<string, unknown> = {};
  if (tagKey !== undefined) {
    mergedProps[tagKey] = {
      type: "string",
      enum: objects.map((obj) => unionTagValue(obj, tagKey)!),
    };
  }
  const allPropNames = new Set<string>();
  for (const obj of objects) {
    for (const propName of Object.keys(obj.properties)) {
      if (propName !== tagKey) allPropNames.add(propName);
    }
  }
  for (const propName of allPropNames) {
    const declaring: Array<unknown> = [];
    let allOmittingForbidExtra = true;
    for (const obj of objects) {
      if (Object.hasOwn(obj.properties, propName)) {
        declaring.push(obj.properties[propName]);
      } else if (!strictlyForbidsExtraKeys(obj)) {
        allOmittingForbidExtra = false;
      }
    }
    if (!allOmittingForbidExtra) {
      // A sibling branch omits this key without forbidding extra keys, so it accepts any value.
      const firstDesc = declaring.find(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && typeof entry.description === "string",
      )?.description;
      mergedProps[propName] = typeof firstDesc === "string" ? { description: firstDesc } : {};
      continue;
    }
    let merged: unknown = declaring[0];
    for (let i = 1; i < declaring.length; i += 1) {
      const next = declaring[i];
      merged =
        isRecord(merged) && isRecord(next)
          ? mergeSharedUnionPropertySchema(merged, next, depth + 1)
          : {};
    }
    mergedProps[propName] = merged;
  }

  const requiredLists = objects.map((obj) =>
    Array.isArray(obj.required)
      ? obj.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const [firstRequired = [], ...otherRequired] = requiredLists;
  const finalRequired = firstRequired.filter((name) =>
    otherRequired.every((list) => list.includes(name)),
  );

  return {
    type: "object",
    properties: mergedProps,
    ...(finalRequired.length > 0 ? { required: finalRequired } : {}),
  };
};

// Normalize JSON Schemas (oneOf/anyOf unions, $ref/$defs, const, non-string enums) so strict
// MCP clients such as Gemini/Antigravity do not silently drop promoted tools like edit_project_files.
export const sanitizeMcpToolInputSchema = (
  rawSchema: Record<string, unknown>,
): Record<string, unknown> => {
  const defs: Record<string, unknown> = {
    ...(isRecord(rawSchema.definitions) ? rawSchema.definitions : {}),
    ...(isRecord(rawSchema.$defs) ? rawSchema.$defs : {}),
  };

  const sanitizeArrayItems = (
    rawItems: unknown,
    rawAdditionalItems: unknown,
    seenRefs: ReadonlySet<string>,
    depth: number,
  ): { readonly items: Record<string, unknown>; readonly emptyOnly?: true } => {
    if (rawItems === false) {
      return { items: {}, emptyOnly: true };
    }
    if (isRecord(rawItems)) {
      const transformed = transform(rawItems, false, seenRefs, depth + 1);
      if (transformed === false) {
        return { items: {}, emptyOnly: true };
      }
      if (isRecord(transformed)) {
        return { items: transformed };
      }
      return { items: {} };
    }
    if (Array.isArray(rawItems)) {
      const resolvedAdditional =
        rawAdditionalItems === undefined
          ? undefined
          : transform(rawAdditionalItems, false, seenRefs, depth + 1);
      // Open tuples (additionalItems omitted or resolving to true) permit arbitrary trailing elements.
      if (resolvedAdditional === undefined || resolvedAdditional === true) {
        return { items: {} };
      }
      const resolvedEntries = rawItems.map((entry) => transform(entry, false, seenRefs, depth + 1));
      if (isRecord(resolvedAdditional)) {
        resolvedEntries.push(resolvedAdditional);
      }
      if (resolvedEntries.some((entry) => entry === true)) {
        return { items: {} };
      }
      const transformed = resolvedEntries.filter((entry): entry is Record<string, unknown> =>
        isRecord(entry),
      );
      const deduped: Array<Record<string, unknown>> = [];
      const seen = new Set<string>();
      for (const entry of transformed) {
        const key = JSON.stringify(entry);
        if (!seen.has(key)) {
          seen.add(key);
          deduped.push(entry);
        }
      }
      if (deduped.length === 0) {
        return resolvedAdditional === false ? { items: {}, emptyOnly: true } : { items: {} };
      }
      if (deduped.length === 1) return { items: deduped[0]! };
      return { items: { anyOf: deduped } };
    }
    return { items: {} };
  };

  const transform = (
    node: unknown,
    optional: boolean,
    seenRefs: ReadonlySet<string>,
    depth: number,
  ): unknown => {
    if (depth > 16) return { type: "object" };
    if (Array.isArray(node)) {
      return node.map((item) => transform(item, false, seenRefs, depth + 1));
    }
    if (!isRecord(node)) return node;

    if (typeof node.$ref === "string") {
      const target = resolveLocalSchemaRef(node.$ref, defs, seenRefs);
      if (target !== undefined) {
        const nextSeen = new Set(seenRefs);
        nextSeen.add(node.$ref);
        const resolved = transform(target, optional, nextSeen, depth + 1);
        if (isRecord(resolved)) {
          const description =
            typeof node.description === "string" ? node.description : resolved.description;
          return description !== undefined ? { ...resolved, description } : resolved;
        }
        return resolved;
      }
      return { type: "object" };
    }

    const requiredSet = new Set(
      Array.isArray(node.required)
        ? node.required.filter((entry): entry is string => typeof entry === "string")
        : [],
    );

    let out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "$defs" || key === "definitions" || key === "$schema" || key === "$id") {
        continue;
      }
      if (key === "additionalProperties" && value === true) continue;
      if (SAFE_INTEGER_SCHEMA_BOUNDS[key] === value) continue;
      if (
        key === "enum" &&
        Array.isArray(value) &&
        value.some((item) => typeof item !== "string")
      ) {
        continue;
      }
      if (key === "const") {
        if (typeof value === "string") {
          out.type = "string";
          out.enum = [value];
        }
        continue;
      }
      if (key === "type" && Array.isArray(value)) {
        const hasNull = value.includes("null");
        const nonNullTypes = value.filter(
          (entry): entry is string => typeof entry === "string" && entry !== "null",
        );
        const keptTypes = !optional && hasNull ? [...nonNullTypes, "null"] : nonNullTypes;
        if (keptTypes.length === 1) {
          out.type = keptTypes[0];
        } else if (keptTypes.length > 1) {
          out.anyOf = keptTypes.map((branchType) => {
            if (branchType !== "array") {
              return { type: branchType };
            }
            const normalizedItems = sanitizeArrayItems(
              node.items,
              node.additionalItems,
              seenRefs,
              depth,
            );
            return {
              type: "array",
              items: normalizedItems.items,
              ...(normalizedItems.emptyOnly ? { maxItems: 0 } : {}),
            };
          });
        }
        continue;
      }
      if (key === "properties" && isRecord(value)) {
        const nextProps: Record<string, unknown> = {};
        for (const [propName, propVal] of Object.entries(value)) {
          if (propName === "_wc") continue;
          nextProps[propName] = transform(propVal, !requiredSet.has(propName), seenRefs, depth + 1);
        }
        out.properties = nextProps;
        continue;
      }
      if (key === "required" && Array.isArray(value)) {
        const filtered = value.filter(
          (entry): entry is string => typeof entry === "string" && entry !== "_wc",
        );
        if (filtered.length > 0) {
          out.required = filtered;
        }
        continue;
      }
      out[key] = transform(value, false, seenRefs, depth + 1);
    }

    if (Array.isArray(node.type) && Array.isArray(out.anyOf)) {
      delete out.items;
      delete out.additionalItems;
    }

    const unionKey = Array.isArray(out.oneOf)
      ? "oneOf"
      : Array.isArray(out.anyOf)
        ? "anyOf"
        : undefined;
    if (unionKey !== undefined) {
      const rawBranches = out[unionKey] as ReadonlyArray<unknown>;
      const flattened = rawBranches
        .flatMap((branch) => {
          if (isRecord(branch) && Array.isArray(branch.oneOf)) return branch.oneOf;
          if (isRecord(branch) && Array.isArray(branch.anyOf)) return branch.anyOf;
          return [branch];
        })
        .filter((branch) => !(optional && isNullJsonSchema(branch)));
      const { oneOf: _oneOf, anyOf: _anyOf, ...rest } = out;
      const merged = flattened.length === 1 ? flattened[0] : mergeObjectUnionBranches(flattened);
      if (isRecord(merged)) {
        const mergedProperties =
          isRecord(merged.properties) && isRecord(rest.properties)
            ? { ...merged.properties, ...rest.properties }
            : undefined;
        out = {
          ...merged,
          ...rest,
          ...(mergedProperties !== undefined ? { properties: mergedProperties } : {}),
        };
      } else if (flattened.length > 1) {
        // Preserve multi-type non-object unions (e.g. string | string[]) instead of dropping branches.
        out = { ...rest, anyOf: flattened };
      } else if (flattened.length === 1 && isRecord(flattened[0])) {
        out = { ...flattened[0], ...rest };
      } else {
        out = { ...rest, type: "string" };
      }
    }

    if (out.type === "array" && !isRecord(out.items)) {
      // Gemini FunctionDeclaration requires every array schema to declare a Schema object for items.
      const normalizedItems = sanitizeArrayItems(node.items, node.additionalItems, seenRefs, depth);
      out.items = normalizedItems.items;
      if (normalizedItems.emptyOnly) {
        out.maxItems = 0;
      }
      delete out.additionalItems;
    }

    return out;
  };

  const sanitized = transform(rawSchema, false, new Set<string>(), 0);
  const root = isRecord(sanitized) ? sanitized : { type: "object", properties: {} };
  if (typeof root.type !== "string") {
    root.type = "object";
  }
  if (!isRecord(root.properties)) {
    root.properties = {};
  }
  return root;
};

const resolveTypedLocalSchemaRef = (
  ref: string,
  rawRoot: Record<string, unknown>,
  seenRefs: ReadonlySet<string>,
): unknown => {
  if (seenRefs.has(ref)) return undefined;
  const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
  if (!match?.[1] || !match[2]) return undefined;
  const container = rawRoot[match[1]];
  if (!isRecord(container)) return undefined;
  const key = match[2].replace(/~1/g, "/").replace(/~0/g, "~");
  return Object.hasOwn(container, key) ? container[key] : undefined;
};

export const upstreamSchemaAcceptsEnvObject = (
  schema: unknown,
  rawRoot: Record<string, unknown>,
  seenRefs: ReadonlySet<string> = new Set(),
  depth = 0,
): boolean => {
  if (depth > 8 || !isRecord(schema)) return false;
  // Sibling `type` constrains all keywords conjunctively: if present and excluding "object", reject.
  const explicitTypeAllowsObject =
    schema.type === undefined
      ? undefined
      : schema.type === "object" || (Array.isArray(schema.type) && schema.type.includes("object"));
  if (explicitTypeAllowsObject === false) {
    return false;
  }
  if (schema.additionalProperties === false) {
    return false;
  }
  if (typeof schema.$ref === "string") {
    const target = resolveTypedLocalSchemaRef(schema.$ref, rawRoot, seenRefs);
    if (target === undefined) return false;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(schema.$ref);
    return upstreamSchemaAcceptsEnvObject(target, rawRoot, nextSeen, depth + 1);
  }
  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (union !== undefined) {
    return union.some((branch) =>
      upstreamSchemaAcceptsEnvObject(branch, rawRoot, seenRefs, depth + 1),
    );
  }
  if (explicitTypeAllowsObject === true) return true;
  return isRecord(schema.properties) || schema.additionalProperties !== undefined;
};
