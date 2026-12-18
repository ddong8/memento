// Unified Zod request body & query validation emitting FastAPI/http.ts-compatible 422 FieldError[] payloads.
import type { Context } from "hono";
import { z } from "zod";

import { HttpError, normalizeUuid, parseJsonObject, parseOptionalJsonObject, type FieldError } from "../http";

type PathSeg = string | number;

function lookupPath(root: unknown, path: readonly PathSeg[]): { exists: boolean; value: unknown; parent: unknown } {
  let cur: unknown = root;
  let parent: unknown = root;
  for (let i = 0; i < path.length; i++) {
    const key = path[i]!;
    parent = cur;
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return { exists: false, value: undefined, parent };
    }
    if (Array.isArray(cur)) {
      const idx = typeof key === "number" ? key : Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        return { exists: false, value: undefined, parent };
      }
      cur = cur[idx];
    } else {
      const rec = cur as Record<string, unknown>;
      const strKey = String(key);
      if (!(strKey in rec)) {
        return { exists: false, value: undefined, parent };
      }
      cur = rec[strKey];
    }
  }
  return { exists: true, value: cur, parent };
}

/** Converts Zod v4 validation issues into FastAPI/Pydantic-compatible `FieldError[]` items. */
export function zodIssuesToFieldErrors(
  issues: readonly z.core.$ZodIssue[],
  source: "body" | "query",
  rawInput: unknown,
): FieldError[] {
  return issues.map((issue) => {
    const path: PathSeg[] = issue.path.map((seg) => (typeof seg === "number" ? seg : String(seg)));
    const loc: PathSeg[] = [source, ...path];
    const resolved = lookupPath(rawInput, path);
    const input = resolved.exists ? resolved.value : undefined;
    const rawIssue = issue as unknown as Record<string, unknown>;

    if (issue.code === "invalid_type") {
      const expected = String(rawIssue.expected ?? "");
      if (!resolved.exists || input === undefined) {
        return {
          type: "missing",
          loc,
          msg: "Field required",
          input: source === "body" ? resolved.parent : null,
        };
      }
      if (expected === "string") {
        return { type: "string_type", loc, msg: "Input should be a valid string", input };
      }
      if (expected === "number") {
        return { type: "float_parsing", loc, msg: "Input should be a valid number", input };
      }
      if (expected === "int") {
        return { type: "int_parsing", loc, msg: "Input should be a valid integer", input };
      }
      if (expected === "boolean") {
        return { type: "bool_parsing", loc, msg: "Input should be a valid boolean", input };
      }
      if (expected === "array") {
        return { type: "list_type", loc, msg: "Input should be a valid list", input };
      }
      if (expected === "object" || expected === "record") {
        return { type: "dict_type", loc, msg: "Input should be a valid dictionary", input };
      }
      return { type: "invalid_type", loc, msg: issue.message, input };
    }

    if (issue.code === "too_small") {
      const origin = String(rawIssue.origin ?? "");
      const minimum = rawIssue.minimum;
      const inclusive = rawIssue.inclusive !== false;
      if (origin === "string") {
        return {
          type: "string_too_short",
          loc,
          msg: `String should have at least ${String(minimum)} character`,
          input,
          ...(typeof minimum === "number" ? { ctx: { min_length: minimum } } : {}),
        };
      }
      if (origin === "number" || origin === "int") {
        return {
          type: inclusive ? "greater_than_equal" : "greater_than",
          loc,
          msg: `Input should be greater than ${inclusive ? "or equal to " : ""}${String(minimum)}`,
          input,
          ...(typeof minimum === "number" ? { ctx: inclusive ? { ge: minimum } : { gt: minimum } } : {}),
        };
      }
      return {
        type: "too_short",
        loc,
        msg: issue.message,
        input,
        ...(typeof minimum === "number" ? { ctx: { min_length: minimum } } : {}),
      };
    }

    if (issue.code === "too_big") {
      const origin = String(rawIssue.origin ?? "");
      const maximum = rawIssue.maximum;
      const inclusive = rawIssue.inclusive !== false;
      if (origin === "string") {
        return {
          type: "string_too_long",
          loc,
          msg: `String should have at most ${String(maximum)} characters`,
          input,
          ...(typeof maximum === "number" ? { ctx: { max_length: maximum } } : {}),
        };
      }
      if (origin === "number" || origin === "int") {
        return {
          type: inclusive ? "less_than_equal" : "less_than",
          loc,
          msg: `Input should be less than ${inclusive ? "or equal to " : ""}${String(maximum)}`,
          input,
          ...(typeof maximum === "number" ? { ctx: inclusive ? { le: maximum } : { lt: maximum } } : {}),
        };
      }
      return {
        type: "too_long",
        loc,
        msg: issue.message,
        input,
        ...(typeof maximum === "number" ? { ctx: { max_length: maximum } } : {}),
      };
    }

    if (issue.code === "custom") {
      const params = (rawIssue.params && typeof rawIssue.params === "object"
        ? (rawIssue.params as Record<string, unknown>)
        : {}) as Record<string, unknown>;
      const customType = typeof params.errorType === "string" ? params.errorType : "value_error";
      const customCtx =
        params.ctx && typeof params.ctx === "object" && !Array.isArray(params.ctx)
          ? (params.ctx as Record<string, unknown>)
          : undefined;
      return {
        type: customType,
        loc,
        msg: issue.message,
        input,
        ...(customCtx ? { ctx: customCtx } : {}),
      };
    }

    if (issue.code === "invalid_value") {
      return { type: "literal_error", loc, msg: issue.message, input };
    }

    return { type: issue.code, loc, msg: issue.message, input };
  });
}

/**
 * Parses and validates a JSON object request body with a Zod schema.
 * Raises FastAPI-compatible `HttpError(422, FieldError[])` on malformed JSON, non-object body, or schema failure.
 */
export async function parseJsonBody<S extends z.ZodType>(
  c: Context,
  schema: S,
  opts?: { allowEmpty?: boolean },
): Promise<z.output<S>> {
  const raw = opts?.allowEmpty ? ((await parseOptionalJsonObject(c)) ?? {}) : await parseJsonObject(c);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(422, zodIssuesToFieldErrors(parsed.error.issues, "body", raw));
  }
  return parsed.data;
}

/**
 * Parses and validates URL query parameters with a Zod schema.
 * Raises FastAPI-compatible `HttpError(422, FieldError[])` on schema failure.
 */
export function parseQueryParams<S extends z.ZodType>(c: Context, schema: S): z.output<S> {
  const raw = c.req.query();
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(422, zodIssuesToFieldErrors(parsed.error.issues, "query", raw));
  }
  return parsed.data;
}

/** Strict query integer schema matching `http.ts#queryInt` (rejects floats/garbage, enforces ge/le bounds). */
export function queryIntSchema(fallback: number, bounds: { ge?: number; le?: number } = {}) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) return fallback;
      if (!/^\s*[+-]?\d+\s*$/.test(raw)) {
        ctx.addIssue({
          code: "custom",
          message: "Input should be a valid integer, unable to parse string as an integer",
          params: { errorType: "int_parsing" },
        });
        return z.NEVER;
      }
      const n = Number(raw.trim());
      if (bounds.ge !== undefined && n < bounds.ge) {
        ctx.addIssue({
          code: "custom",
          message: `Input should be greater than or equal to ${bounds.ge}`,
          params: { errorType: "greater_than_equal", ctx: { ge: bounds.ge } },
        });
        return z.NEVER;
      }
      if (bounds.le !== undefined && n > bounds.le) {
        ctx.addIssue({
          code: "custom",
          message: `Input should be less than or equal to ${bounds.le}`,
          params: { errorType: "less_than_equal", ctx: { le: bounds.le } },
        });
        return z.NEVER;
      }
      return n;
    });
}

/** Body UUID field validator emitting FastAPI-compatible `uuid_parsing` 422 errors and canonicalizing UUIDs. */
export const uuidStringSchema = z.string().transform((raw, ctx) => {
  const norm = normalizeUuid(raw);
  if (!norm) {
    ctx.addIssue({
      code: "custom",
      message: `Input should be a valid UUID, invalid length: expected length 32 for simple format, found ${raw.length}`,
      params: { errorType: "uuid_parsing" },
    });
    return z.NEVER;
  }
  return norm;
});

export const optionalNullableString = z.string().nullable().optional();

export { z };
