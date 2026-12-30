import { asArray, asNumber, asRecord, asString } from "../protocol/parse.js";

/**
 * Parsing and reply building for the two non-approval server requests ticket #21 renders
 * (`interaction-approvals-steer.md` §2, `app-server-protocol` §4.6.4/§4.6.5):
 *
 * - `item/tool/requestUserInput`: an ordered wizard whose reply is the **nested**
 *   `{ answers: { [questionId]: { answers: string[] } } }` shape. A bare string per key
 *   fails to deserialize server-side and is treated as a rejected request.
 * - `mcpServer/elicitation/request`: `mode: "form"` (JSON-schema properties in order) or
 *   `mode: "url"`; every reply carries `action`, `content` and an explicit `_meta: null`.
 *
 * The module stays UI- and transport-free so the backend can decide what to render and the
 * dialogs can share the same parsed types.
 */

// ── requestUserInput ─────────────────────────────────────────────────────────

export interface UserInputOption {
  readonly label: string;
  readonly description: string;
}

export interface UserInputQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly isOther: boolean;
  readonly isSecret: boolean;
  /** `null` means free text; a list means a single-select question (plus Other when enabled). */
  readonly options: readonly UserInputOption[] | null;
}

export interface UserInputRequest {
  readonly questions: readonly UserInputQuestion[];
  readonly isBlocking: boolean;
  /**
   * Client-side deadline from the moment the dialog opens. The server only forwards this
   * value — it runs no timer of its own (`interaction-approvals-steer.md` §2.1).
   */
  readonly autoResolutionMs: number | null;
}

/** Parses the params, or returns `undefined` for a payload the wizard must not render. */
export function parseUserInputRequest(
  params: Readonly<Record<string, unknown>>,
): UserInputRequest | undefined {
  const rawQuestions = asArray(params.questions);
  if (rawQuestions === undefined || rawQuestions.length === 0) return undefined;

  const questions: UserInputQuestion[] = [];
  for (const rawQuestion of rawQuestions) {
    const question = asRecord(rawQuestion);
    const id = asString(question?.id);
    if (question === undefined || id === undefined || id === "") return undefined;

    const options = parseOptions(question.options);
    if (options === undefined) return undefined;

    questions.push({
      id,
      header: asString(question.header) ?? "",
      question: asString(question.question) ?? "",
      isOther: question.isOther === true,
      isSecret: question.isSecret === true,
      options,
    });
  }

  const timer = asNumber(params.autoResolutionMs);
  return {
    questions,
    isBlocking: params.isBlocking === true,
    autoResolutionMs: timer !== undefined && timer > 0 ? timer : null,
  };
}

function parseOptions(raw: unknown): readonly UserInputOption[] | null | undefined {
  if (raw === null || raw === undefined) return null;
  const entries = asArray(raw);
  if (entries === undefined) return undefined;

  const options: UserInputOption[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    const label = asString(record?.label);
    if (record === undefined || label === undefined) return undefined;
    options.push({ label, description: asString(record.description) ?? "" });
  }
  return options;
}

/** The exact nested result the server expects, in question order. */
export interface UserInputResult {
  readonly answers: Record<string, { readonly answers: string[] }>;
}

/** Builds `{ answers: { [id]: { answers: [value] } } }` from per-question values. */
export function buildUserInputResult(
  questions: readonly UserInputQuestion[],
  answers: ReadonlyMap<string, string>,
): UserInputResult {
  const result: Record<string, { answers: string[] }> = {};
  for (const question of questions) {
    const value = answers.get(question.id);
    if (value === undefined) continue;
    result[question.id] = { answers: [value] };
  }
  return { answers: result };
}

/** `Esc` / `跳过` / local timeout: the empty map, never a fabricated option. */
export function emptyUserInputResult(): UserInputResult {
  return { answers: {} };
}

// ── MCP elicitation ──────────────────────────────────────────────────────────

interface ElicitationFieldBase {
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly required: boolean;
}

export interface ElicitationEnumField extends ElicitationFieldBase {
  readonly kind: "enum";
  readonly options: readonly string[];
  readonly defaultValue?: string;
}

export interface ElicitationTextField extends ElicitationFieldBase {
  readonly kind: "text";
  readonly defaultValue?: string;
}

export interface ElicitationNumberField extends ElicitationFieldBase {
  readonly kind: "number";
  readonly integer: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly defaultValue?: number;
}

export interface ElicitationBooleanField extends ElicitationFieldBase {
  readonly kind: "boolean";
  readonly defaultValue?: boolean;
}

export type ElicitationField =
  | ElicitationEnumField
  | ElicitationTextField
  | ElicitationNumberField
  | ElicitationBooleanField;

export interface ElicitationFormRequest {
  readonly kind: "form";
  readonly serverName: string;
  readonly message: string;
  readonly fields: readonly ElicitationField[];
}

export interface ElicitationUrlRequest {
  readonly kind: "url";
  readonly serverName: string;
  readonly message: string;
  readonly url: string;
}

export interface ElicitationUnsupportedRequest {
  readonly kind: "unsupported";
  readonly mode: string;
}

export type ElicitationRequest =
  | ElicitationFormRequest
  | ElicitationUrlRequest
  | ElicitationUnsupportedRequest;

/**
 * Parses an elicitation request. Supported modes are `form` and `url`; any other mode is
 * reported as `unsupported` so the backend declines it with a log line. A malformed
 * supported payload returns `undefined` (also declined).
 */
export function parseElicitationRequest(
  params: Readonly<Record<string, unknown>>,
): ElicitationRequest | undefined {
  const mode = asString(params.mode);
  if (mode === undefined) return undefined;
  if (mode !== "form" && mode !== "url") return { kind: "unsupported", mode };

  const serverName = asString(params.serverName) ?? "";
  const message = asString(params.message) ?? "";

  if (mode === "url") {
    const url = asString(params.url);
    if (url === undefined || url === "") return undefined;
    return { kind: "url", serverName, message, url };
  }

  const schema = asRecord(params.requestedSchema);
  const properties = asRecord(schema?.properties);
  if (schema === undefined || properties === undefined) return undefined;

  const required = new Set(
    (asArray(schema.required) ?? []).filter((entry): entry is string => typeof entry === "string"),
  );

  const fields: ElicitationField[] = [];
  for (const [key, rawSchema] of Object.entries(properties)) {
    const field = parseField(key, rawSchema, required.has(key));
    if (field !== undefined) fields.push(field);
  }
  if (fields.length === 0) return undefined;
  return { kind: "form", serverName, message, fields };
}

function parseField(key: string, rawSchema: unknown, required: boolean): ElicitationField | undefined {
  const schema = asRecord(rawSchema);
  if (schema === undefined) return undefined;

  const title = asString(schema.title) ?? key;
  const description = asString(schema.description);
  const base = { key, title, required, ...(description === undefined ? {} : { description }) };
  const type = asString(schema.type);

  if (type === "string" || type === "array" || type === undefined) {
    const options = enumOptions(schema);
    if (options !== undefined) {
      const fallback = asString(schema.default);
      return {
        ...base,
        kind: "enum",
        options,
        ...(fallback !== undefined && options.includes(fallback) ? { defaultValue: fallback } : {}),
      };
    }
    // Arrays are out of scope for the first form pass; render them as text so the field is
    // still visible and a typed value can be returned instead of silently dropping it.
    const fallback = asString(schema.default);
    return { ...base, kind: "text", ...(fallback === undefined ? {} : { defaultValue: fallback }) };
  }

  if (type === "number" || type === "integer") {
    const fallback = asNumber(schema.default);
    const minimum = asNumber(schema.minimum);
    const maximum = asNumber(schema.maximum);
    return {
      ...base,
      kind: "number",
      integer: type === "integer",
      ...(minimum === undefined ? {} : { minimum }),
      ...(maximum === undefined ? {} : { maximum }),
      ...(fallback === undefined ? {} : { defaultValue: fallback }),
    };
  }

  if (type === "boolean") {
    return { ...base, kind: "boolean", ...(schema.default === true ? { defaultValue: true } : {}) };
  }

  return { ...base, kind: "text" };
}

function enumOptions(schema: Record<string, unknown>): readonly string[] | undefined {
  const values = asArray(schema.enum);
  if (values !== undefined) {
    const options = values.filter((entry): entry is string => typeof entry === "string");
    return options.length === 0 ? undefined : options;
  }

  const oneOf = asArray(schema.oneOf);
  if (oneOf !== undefined) {
    const options: string[] = [];
    for (const entry of oneOf) {
      const value = asString(asRecord(entry)?.const);
      if (value !== undefined) options.push(value);
    }
    return options.length === 0 ? undefined : options;
  }
  return undefined;
}

// ── elicitation replies ──────────────────────────────────────────────────────

export interface ElicitationAcceptResult {
  readonly action: "accept";
  readonly content: Record<string, unknown>;
  readonly _meta: null;
}

export interface ElicitationDeclineResult {
  readonly action: "decline";
  readonly content: null;
  readonly _meta: null;
}

export interface ElicitationCancelResult {
  readonly action: "cancel";
  readonly content: null;
  readonly _meta: null;
}

/** `mode: "url"` accept: the user confirms the external step completed; no form content. */
export interface ElicitationAcceptNullResult {
  readonly action: "accept";
  readonly content: null;
  readonly _meta: null;
}

export function elicitationAcceptResult(content: Readonly<Record<string, unknown>>): ElicitationAcceptResult {
  return { action: "accept", content: { ...content }, _meta: null };
}

export function elicitationDeclineResult(): ElicitationDeclineResult {
  return { action: "decline", content: null, _meta: null };
}

export function elicitationCancelResult(): ElicitationCancelResult {
  return { action: "cancel", content: null, _meta: null };
}

export function elicitationAcceptNullResult(): ElicitationAcceptNullResult {
  return { action: "accept", content: null, _meta: null };
}