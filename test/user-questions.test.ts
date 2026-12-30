import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildUserInputResult,
  elicitationAcceptResult,
  elicitationCancelResult,
  elicitationDeclineResult,
  emptyUserInputResult,
  parseElicitationRequest,
  parseUserInputRequest,
  type ElicitationField,
} from "../src/backend/user-questions.js";

/**
 * Ticket #21 protocol contract (`interaction-approvals-steer.md` §2, `app-server-protocol`
 * §4.6.4/§4.6.5): the client parses the wizard questions and the two elicitation modes, and
 * writes the exact nested reply shapes the server deserializes.
 */

const QUESTION_PARAMS = {
  threadId: "01a2c761-9004-7892-bd68-22997978cdaa",
  turnId: "turn-1",
  itemId: "item-1",
  isBlocking: true,
  autoResolutionMs: 30_000,
  questions: [
    {
      id: "q_color",
      header: "Color",
      question: "Which color do you prefer?",
      isOther: true,
      isSecret: false,
      options: [
        { label: "Red", description: "warm primary" },
        { label: "Blue", description: "cool primary" },
      ],
    },
    {
      id: "q_token",
      header: "Token",
      question: "Paste the API token",
      isOther: false,
      isSecret: true,
      options: null,
    },
  ],
};

function fieldOf(fields: readonly ElicitationField[], key: string): ElicitationField {
  const field = fields.find((candidate) => candidate.key === key);
  assert.ok(field, `missing field ${key}`);
  return field;
}

describe("requestUserInput parsing", () => {
  it("keeps the question order, option labels/descriptions and the request-level timer", () => {
    const request = parseUserInputRequest(QUESTION_PARAMS);
    assert.ok(request !== undefined);

    assert.deepEqual(
      request.questions.map((question) => question.id),
      ["q_color", "q_token"],
      "questions are answered in array order",
    );
    assert.deepEqual(request.questions[0]?.options, [
      { label: "Red", description: "warm primary" },
      { label: "Blue", description: "cool primary" },
    ]);
    assert.equal(request.questions[0]?.isOther, true);
    assert.equal(request.questions[0]?.header, "Color");
    assert.equal(request.questions[0]?.question, "Which color do you prefer?");
    assert.equal(request.questions[1]?.options, null, "options === null is a free-text question");
    assert.equal(request.questions[1]?.isSecret, true);
    assert.equal(request.autoResolutionMs, 30_000);
    assert.equal(request.isBlocking, true);
  });

  it("defaults the timer to null when the server sends none", () => {
    const request = parseUserInputRequest({ ...QUESTION_PARAMS, autoResolutionMs: null });
    assert.equal(request?.autoResolutionMs, null);
    const missing = parseUserInputRequest({ ...QUESTION_PARAMS, autoResolutionMs: undefined });
    assert.equal(missing?.autoResolutionMs, null);
  });

  it("rejects a malformed payload instead of opening a broken wizard", () => {
    assert.equal(parseUserInputRequest({ questions: "nope" }), undefined);
    assert.equal(parseUserInputRequest({ questions: [{ id: 7 }] }), undefined);
    assert.equal(parseUserInputRequest({ questions: [{ id: "q", options: [{ description: "no label" }] }] }), undefined);
  });
});

describe("requestUserInput replies", () => {
  it("wraps each selected label or typed text in the nested answers object", () => {
    const request = parseUserInputRequest(QUESTION_PARAMS);
    assert.ok(request !== undefined);

    const result = buildUserInputResult(
      request.questions,
      new Map([
        ["q_color", "Blue"],
        ["q_token", "sk-live-123"],
      ]),
    );

    assert.deepEqual(result, {
      answers: {
        q_color: { answers: ["Blue"] },
        q_token: { answers: ["sk-live-123"] },
      },
    });
    // The inner value must stay an object wrapping the array, not a bare string.
    assert.ok(Array.isArray(result.answers.q_color?.answers));
  });

  it("skip and local timeout reply with the empty map, never a fabricated first option", () => {
    assert.deepEqual(emptyUserInputResult(), { answers: {} });
  });
});

describe("elicitation parsing", () => {
  it("renders form fields in requestedSchema.properties order with required flags", () => {
    const params = {
      threadId: "01a2c761-9004-7892-bd68-22997978cdaa",
      turnId: "turn-1",
      serverName: "github",
      environmentId: null,
      mode: "form",
      _meta: null,
      message: "Please fill this in",
      requestedSchema: {
        type: "object",
        required: ["name", "mode", "count"],
        properties: {
          name: { type: "string", title: "Name" },
          mode: { type: "string", title: "Mode", enum: ["fast", "slow"] },
          count: { type: "integer", title: "Count", minimum: 1 },
          enabled: { type: "boolean", title: "Enabled", default: true },
        },
      },
    };

    const parsed = parseElicitationRequest(params);
    assert.ok(parsed !== undefined && parsed.kind === "form");
    assert.equal(parsed.serverName, "github");
    assert.equal(parsed.message, "Please fill this in");
    assert.deepEqual(
      parsed.fields.map((field) => field.key),
      ["name", "mode", "count", "enabled"],
      "fields follow property order, not the required array",
    );

    const name = fieldOf(parsed.fields, "name");
    assert.equal(name.kind, "text");
    assert.equal(name.title, "Name");
    assert.equal(name.required, true);

    const mode = fieldOf(parsed.fields, "mode");
    assert.equal(mode.kind, "enum");
    assert.deepEqual(mode.kind === "enum" ? mode.options : [], ["fast", "slow"]);

    const count = fieldOf(parsed.fields, "count");
    assert.equal(count.kind, "number");
    assert.equal(count.kind === "number" ? count.integer : false, true);
    assert.equal(count.kind === "number" ? count.minimum : undefined, 1);

    const enabled = fieldOf(parsed.fields, "enabled");
    assert.equal(enabled.kind, "boolean");
    assert.equal(enabled.required, false);
    assert.equal(enabled.kind === "boolean" ? enabled.defaultValue : undefined, true);
  });

  it("reads titled single-select enums (oneOf const options)", () => {
    const parsed = parseElicitationRequest({
      mode: "form",
      serverName: "srv",
      message: "",
      requestedSchema: {
        type: "object",
        properties: {
          level: {
            type: "string",
            oneOf: [{ const: "low", title: "Low" }, { const: "high", title: "High" }],
          },
        },
      },
    });
    assert.ok(parsed !== undefined && parsed.kind === "form");
    const level = fieldOf(parsed.fields, "level");
    assert.equal(level.kind, "enum");
    assert.deepEqual(level.kind === "enum" ? level.options : [], ["low", "high"]);
    assert.equal(level.title, "level", "falls back to the property key");
  });

  it("parses url mode with serverName, message and the link", () => {
    const parsed = parseElicitationRequest({
      threadId: "thread-1",
      turnId: null,
      serverName: "github",
      environmentId: null,
      mode: "url",
      _meta: null,
      message: "Authorize in the browser",
      url: "https://example.com/authorize",
      elicitationId: "elicit-1",
    });
    assert.ok(parsed !== undefined);
    assert.deepEqual(parsed, {
      kind: "url",
      serverName: "github",
      message: "Authorize in the browser",
      url: "https://example.com/authorize",
    });
  });

  it("reports unsupported modes so the backend can decline and log them", () => {
    const parsed = parseElicitationRequest({ mode: "openai/form", serverName: "srv", message: "x" });
    assert.ok(parsed !== undefined);
    assert.equal(parsed.kind, "unsupported");
    assert.equal(parsed.kind === "unsupported" ? parsed.mode : "", "openai/form");
  });

  it("rejects a form without a usable schema", () => {
    assert.equal(parseElicitationRequest({ mode: "form", serverName: "srv", message: "x" }), undefined);
    assert.equal(
      parseElicitationRequest({ mode: "form", serverName: "srv", message: "x", requestedSchema: { type: "object" } }),
      undefined,
    );
    assert.equal(parseElicitationRequest({ mode: "url", serverName: "srv", message: "x" }), undefined);
  });
});

describe("elicitation replies", () => {
  it("accepts with the object content and explicit null _meta", () => {
    assert.deepEqual(elicitationAcceptResult({ name: "Ada", count: 12 }), {
      action: "accept",
      content: { name: "Ada", count: 12 },
      _meta: null,
    });
  });

  it("declines, cancels and unsupported modes use the protocol shapes", () => {
    assert.deepEqual(elicitationDeclineResult(), { action: "decline", content: null, _meta: null });
    assert.deepEqual(elicitationCancelResult(), { action: "cancel", content: null, _meta: null });
  });
});