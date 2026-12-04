import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractCompactEndpoints,
  extractEndpointByLocation,
  extractFullEndpoints,
} from "../../parser/endpoint-extraction.js";
import type { OpenAPIV3 } from "openapi-types";

function makeSpec(paths: OpenAPIV3.PathsObject): OpenAPIV3.Document {
  return {
    openapi: "3.0.0",
    info: { title: "Test", version: "1.0.0" },
    paths,
  };
}

describe("extractCompactEndpoints", () => {
  it("generates sanitized fallback operationIds", () => {
    const spec = makeSpec({
      "/api/v1/users.info": {
        get: {
          responses: {},
        },
      },
    });

    const endpoints = extractCompactEndpoints(spec, "user-management");

    assert.deepStrictEqual(endpoints, [
      {
        operationId: "get__api_v1_users_info",
        summary: "GET /api/v1/users.info",
        domain: "user-management",
        path: "/api/v1/users.info",
        method: "get",
      },
    ]);
  });

  it("deduplicates repeated operationIds within a domain", () => {
    const spec = makeSpec({
      "/first": {
        get: {
          operationId: "duplicate",
          responses: {},
        },
      },
      "/second": {
        get: {
          operationId: "duplicate",
          responses: {},
        },
      },
    });

    const endpoints = extractCompactEndpoints(spec, "miscellaneous");

    assert.deepStrictEqual(
      endpoints.map((endpoint) => endpoint.operationId),
      ["duplicate", "duplicate_1"],
    );
  });

  it("falls back from summary to description to method and path", () => {
    const spec = makeSpec({
      "/described": {
        get: {
          description: "Description-only endpoint",
          responses: {},
        },
      },
      "/plain": {
        post: {
          responses: {},
        },
      },
    });

    const endpoints = extractCompactEndpoints(spec, "miscellaneous");

    assert.deepStrictEqual(
      endpoints.map((endpoint) => endpoint.summary),
      ["Description-only endpoint", "POST /plain"],
    );
  });
});

describe("extractEndpointByLocation", () => {
  it("extracts the same endpoint shape as the full scan path", () => {
    const spec = makeSpec({
      "/rooms/{rid}": {
        parameters: [
          {
            name: "rid",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        post: {
          operationId: "update-room",
          summary: "Update room",
          parameters: [
            {
              name: "includeMembers",
              in: "query",
              schema: { type: "boolean" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      success: { type: "boolean" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const [scanned] = extractFullEndpoints(
      spec,
      "rooms",
      new Set(["update-room"]),
      3,
    );
    const direct = extractEndpointByLocation(
      spec,
      "rooms",
      "update-room",
      "/rooms/{rid}",
      "post",
      3,
    );

    assert.deepStrictEqual(direct, scanned);
  });

  it("returns null for missing location coordinates", () => {
    const spec = makeSpec({
      "/rooms": {
        get: {
          operationId: "get-rooms",
          responses: {},
        },
      },
    });

    assert.equal(
      extractEndpointByLocation(spec, "rooms", "get-rooms", "/missing", "get"),
      null,
    );
    assert.equal(
      extractEndpointByLocation(spec, "rooms", "get-rooms", "/rooms", "post"),
      null,
    );
  });
});

describe("extractFullEndpoints", () => {
  it("merges path parameters and lets operation parameters override duplicates", () => {
    const spec = makeSpec({
      "/rooms/{rid}": {
        parameters: [
          {
            name: "rid",
            in: "path",
            required: true,
            description: "Path-level rid",
            schema: { type: "string" },
          },
          {
            name: "count",
            in: "query",
            schema: { type: "integer" },
          },
        ],
        get: {
          operationId: "get-room",
          parameters: [
            {
              name: "count",
              in: "query",
              description: "Operation-level count",
              schema: { type: "integer" },
            },
          ],
          responses: {},
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "rooms",
      new Set(["get-room"]),
    );

    assert.equal(endpoint.parameters.length, 2);
    assert.equal(
      endpoint.parameters.find((param) => param.name === "count")?.description,
      "Operation-level count",
    );
    assert.deepStrictEqual(endpoint.inputSchema.required, ["rid"]);
    assert.deepStrictEqual(endpoint.parameterSchemas.path, {
      type: "object",
      properties: {
        rid: { type: "string", description: "Path-level rid" },
      },
      required: ["rid"],
    });
    assert.deepStrictEqual(endpoint.parameterSchemas.query, {
      type: "object",
      properties: {
        count: { type: "integer", description: "Operation-level count" },
      },
    });
    assert.equal(endpoint.parameterSchemas.header, undefined);
  });

  it("filters unresolved parameter references", () => {
    const spec = makeSpec({
      "/rooms": {
        get: {
          operationId: "get-rooms",
          parameters: [
            { $ref: "#/components/parameters/AuthToken" },
            {
              name: "offset",
              in: "query",
              schema: { type: "integer" },
            },
          ],
          responses: {},
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "rooms",
      new Set(["get-rooms"]),
    );

    assert.deepStrictEqual(
      endpoint.parameters.map((param) => param.name),
      ["offset"],
    );
  });

  it("applies maxDepth to parameter schemas", () => {
    const spec = makeSpec({
      "/rooms": {
        get: {
          operationId: "get-rooms",
          parameters: [
            {
              name: "filter",
              in: "query",
              schema: {
                type: "object",
                properties: {
                  metadata: {
                    type: "object",
                    properties: {
                      owner: { type: "string" },
                    },
                  },
                },
              },
            },
          ],
          responses: {},
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "rooms",
      new Set(["get-rooms"]),
      2,
    );
    const properties = endpoint.inputSchema.properties as Record<string, any>;

    assert.deepStrictEqual(properties.filter.properties.metadata.properties, {
      owner: { type: "object" },
    });
    assert.deepStrictEqual(
      (endpoint.parameterSchemas.query?.properties as Record<string, any>)
        .filter.properties.metadata.properties,
      { owner: { type: "object" } },
    );
  });

  it("strips auth headers from inputSchema but keeps them in parameters", () => {
    const spec = makeSpec({
      "/channels": {
        get: {
          operationId: "get-channels",
          parameters: [
            {
              name: "X-Auth-Token",
              in: "header",
              required: true,
              schema: { type: "string" },
            },
            {
              name: "x-2fa-code",
              in: "header",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {},
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "rooms",
      new Set(["get-channels"]),
    );
    const properties = endpoint.inputSchema.properties as Record<
      string,
      unknown
    >;

    assert.ok(
      endpoint.parameters.some((param) => param.name === "X-Auth-Token"),
    );
    assert.equal(properties["X-Auth-Token"], undefined);
    assert.deepStrictEqual(endpoint.inputSchema.required, ["x-2fa-code"]);
    assert.deepStrictEqual(endpoint.parameterSchemas.header, {
      type: "object",
      properties: {
        "x-2fa-code": { type: "string" },
      },
      required: ["x-2fa-code"],
    });
  });

  it("keeps cookie parameters in inputSchema without grouped output schemas", () => {
    const spec = makeSpec({
      "/session": {
        get: {
          operationId: "get-session",
          parameters: [
            {
              name: "sessionId",
              in: "cookie",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {},
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "authentication",
      new Set(["get-session"]),
    );
    const properties = endpoint.inputSchema.properties as Record<
      string,
      unknown
    >;

    assert.deepStrictEqual(properties.sessionId, { type: "string" });
    assert.deepStrictEqual(endpoint.inputSchema.required, ["sessionId"]);
    assert.deepStrictEqual(endpoint.parameterSchemas, {});
  });

  it("extracts request body metadata and 201 response schemas", () => {
    const spec = makeSpec({
      "/channels": {
        post: {
          operationId: "create-channel",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                  },
                  required: ["name"],
                },
              },
            },
          },
          responses: {
            "201": {
              description: "Created",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      success: { type: "boolean" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "rooms",
      new Set(["create-channel"]),
    );

    assert.equal(endpoint.requestBody?.required, true);
    assert.deepStrictEqual(endpoint.inputSchema.required, ["requestBody"]);
    assert.deepStrictEqual(endpoint.responseSchema, {
      type: "object",
      properties: {
        success: { type: "boolean" },
      },
    });
  });

  it("extracts multipart/form-data request body when no application/json is present", () => {
    const spec = makeSpec({
      "/rooms/{rid}/media": {
        post: {
          operationId: "upload-media",
          parameters: [
            {
              name: "rid",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["file"],
                  properties: {
                    file: {
                      type: "string",
                      format: "binary",
                      description: "The file to upload",
                    },
                    description: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "OK" } },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "rooms",
      new Set(["upload-media"]),
    );

    assert.equal(endpoint.requestBody?.contentType, "multipart/form-data");
    assert.equal(endpoint.requestBody?.required, true);
    assert.ok(endpoint.requestBody?.schema.properties);

    const inputProps = endpoint.inputSchema.properties as Record<string, any>;
    assert.ok(
      inputProps.requestBody,
      "inputSchema should include requestBody for multipart",
    );
    assert.deepStrictEqual(inputProps.requestBody.properties.file, {
      type: "string",
      format: "binary",
      description: "The file to upload",
    });
  });

  it("prefers application/json over multipart/form-data when both are present", () => {
    const spec = makeSpec({
      "/messages": {
        post: {
          operationId: "send-message",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { text: { type: "string" } },
                },
              },
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: {
                    file: { type: "string", format: "binary" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "OK" } },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "messaging",
      new Set(["send-message"]),
    );

    assert.equal(endpoint.requestBody?.contentType, "application/json");
  });

  it("falls back to the first request content type with a schema", () => {
    const spec = makeSpec({
      "/forms": {
        post: {
          operationId: "submit-form",
          requestBody: {
            content: {
              "application/x-www-form-urlencoded": {
                schema: {
                  type: "object",
                  properties: {
                    token: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "OK" } },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "miscellaneous",
      new Set(["submit-form"]),
    );

    assert.equal(
      endpoint.requestBody?.contentType,
      "application/x-www-form-urlencoded",
    );
    assert.ok(endpoint.inputSchema.properties?.requestBody);
  });

  it("extracts response schema from 206 when no 200/201 is present", () => {
    const spec = makeSpec({
      "/analytics/service-time": {
        get: {
          operationId: "get-service-time",
          responses: {
            "206": {
              description: "Partial Content",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      departments: {
                        type: "array",
                        items: { type: "object" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "omnichannel",
      new Set(["get-service-time"]),
    );

    assert.ok(
      endpoint.responseSchema,
      "should extract schema from 206 response",
    );
    assert.deepStrictEqual(endpoint.responseSchema, {
      type: "object",
      properties: {
        departments: { type: "array", items: { type: "object" } },
      },
    });
  });

  it("prefers 200 over 206 when both have JSON schemas", () => {
    const spec = makeSpec({
      "/data": {
        get: {
          operationId: "get-data",
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { full: { type: "boolean" } },
                  },
                },
              },
            },
            "206": {
              description: "Partial",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { partial: { type: "boolean" } },
                  },
                },
              },
            },
          },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "miscellaneous",
      new Set(["get-data"]),
    );

    const props = endpoint.responseSchema?.properties as Record<string, any>;
    assert.ok(props.full, "should use 200 response, not 206");
    assert.equal(props.partial, undefined);
  });

  it("extracts a 2XX fallback schema and its examples", () => {
    const spec = makeSpec({
      "/data": {
        get: {
          operationId: "get-data",
          responses: {
            "204": { description: "No Content" },
            "2XX": {
              description: "Success",
              content: {
                "application/json": {
                  schema: { type: "string" },
                  example: "accepted",
                },
              },
            },
            "400": { description: "Bad Request" },
          },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "miscellaneous",
      new Set(["get-data"]),
    );

    assert.deepStrictEqual(endpoint.responseSchema, { type: "string" });
    assert.deepStrictEqual(endpoint.responseExamples, { default: "accepted" });
    assert.deepStrictEqual(endpoint.errorResponses, {
      "400": { description: "Bad Request" },
    });
  });

  it("prefers an explicit success schema over the 2XX fallback", () => {
    const spec = makeSpec({
      "/data": {
        get: {
          operationId: "get-data",
          responses: {
            "2XX": {
              description: "Generic success",
              content: { "application/json": { schema: { type: "string" } } },
            },
            "206": {
              description: "Partial Content",
              content: { "application/json": { schema: { type: "boolean" } } },
            },
          },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "miscellaneous",
      new Set(["get-data"]),
    );

    assert.deepStrictEqual(endpoint.responseSchema, { type: "boolean" });
  });
  it("extracts operation metadata, media examples, and error response schemas", () => {
    const spec = makeSpec({
      "/channels": {
        post: {
          operationId: "create-channel",
          deprecated: true,
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { name: { type: "string" } },
                },
                example: { name: "general" },
                examples: {
                  private: {
                    value: { name: "private-team" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { success: { type: "boolean" } },
                  },
                  examples: {
                    ok: {
                      value: { success: true },
                    },
                  },
                },
              },
            },
            "400": {
              description: "Invalid request",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      error: { type: "string" },
                    },
                  },
                },
              },
            },
            "401": {
              description: "Unauthorized",
            },
          },
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "rooms",
      new Set(["create-channel"]),
    );

    assert.equal(endpoint.deprecated, true);
    assert.deepStrictEqual(endpoint.requestExamples, {
      private: {
        value: { name: "private-team" },
      },
      default: { name: "general" },
    });
    assert.deepStrictEqual(endpoint.responseExamples, {
      ok: {
        value: { success: true },
      },
    });
    assert.deepStrictEqual(endpoint.errorResponses, {
      "400": {
        description: "Invalid request",
        schema: {
          type: "object",
          properties: {
            error: { type: "string" },
          },
        },
      },
      "401": {
        description: "Unauthorized",
      },
    });
  });

  it("copies parameter-level examples into parameter schemas", () => {
    const spec = makeSpec({
      "/messages": {
        get: {
          operationId: "get-messages",
          parameters: [
            {
              name: "roomId",
              in: "query",
              schema: { type: "string" },
              example: "GENERAL",
            },
          ],
          responses: {},
        },
      },
    });

    const [endpoint] = extractFullEndpoints(
      spec,
      "messaging",
      new Set(["get-messages"]),
    );
    const inputProps = endpoint.inputSchema.properties as Record<string, any>;
    const queryProps = endpoint.parameterSchemas.query?.properties as Record<
      string,
      any
    >;

    assert.deepStrictEqual(inputProps.roomId, {
      type: "string",
      examples: ["GENERAL"],
    });
    assert.deepStrictEqual(queryProps.roomId, {
      type: "string",
      examples: ["GENERAL"],
    });
  });

  it("uses global security unless operation security is provided", () => {
    const spec: OpenAPIV3.Document = {
      openapi: "3.0.0",
      info: { title: "Test", version: "1.0.0" },
      security: [{ authToken: [] }],
      paths: {
        "/global": {
          get: {
            operationId: "global-security",
            responses: {},
          },
        },
        "/public": {
          get: {
            operationId: "public-operation",
            security: [],
            responses: {},
          },
        },
      },
    };

    const endpoints = extractFullEndpoints(
      spec,
      "miscellaneous",
      new Set(["global-security", "public-operation"]),
    );

    assert.deepStrictEqual(
      endpoints.find((endpoint) => endpoint.operationId === "global-security")
        ?.security,
      [{ authToken: [] }],
    );
    assert.deepStrictEqual(
      endpoints.find((endpoint) => endpoint.operationId === "public-operation")
        ?.security,
      [],
    );
  });
});
