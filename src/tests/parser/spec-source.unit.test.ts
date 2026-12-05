import { describe, it } from "node:test";
import assert from "node:assert/strict";
import SwaggerParser from "@apidevtools/swagger-parser";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenApiSpecSource } from "../../parser/index.js";
import type { OpenAPIV3 } from "openapi-types";

function makeSpec(summary: string): OpenAPIV3.Document {
  return {
    openapi: "3.0.0",
    info: { title: summary, version: "1.0.0" },
    paths: {
      "/api/v1/login": {
        post: {
          operationId: "post-api-v1-login",
          summary,
          responses: {
            "200": { description: "OK" },
          },
        },
      },
    },
  };
}

async function withPatchedDereference<T>(
  impl: () => Promise<unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const originalDereference = SwaggerParser.dereference;
  const swagger = SwaggerParser as unknown as {
    dereference: typeof SwaggerParser.dereference;
  };
  swagger.dereference = impl as typeof SwaggerParser.dereference;

  try {
    return await fn();
  } finally {
    swagger.dereference = originalDereference;
  }
}

describe("OpenApiSpecSource", () => {
  it("returns memory cached specs before fetching again", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const networkSpec = makeSpec("from network");
    let fetchCount = 0;

    try {
      await withPatchedDereference(
        async () => {
          fetchCount += 1;
          if (fetchCount > 1) throw new Error("should use memory cache");
          return networkSpec;
        },
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir,
            fallbackCacheDirs: [],
          });

          const first = await source.getSpec("authentication");
          const second = await source.getSpec("authentication");

          assert.equal(first, networkSpec);
          assert.equal(second, networkSpec);
          assert.equal(fetchCount, 1);
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("refreshes a memory-cached spec after its TTL", async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const before = makeSpec("before expiry");
    const after = makeSpec("after expiry");
    const ttl = 60_000;
    const start = Math.floor(Date.now() / 1000) * 1000;
    let now = start;
    let fetchCount = 0;

    t.mock.method(Date, "now", () => now);
    try {
      await withPatchedDereference(
        async () => (++fetchCount === 1 ? before : after),
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir,
            cacheTtlMs: ttl,
            fallbackCacheDirs: [],
          });

          assert.equal(await source.getSpec("authentication"), before);
          const cachePath = join(cacheDir, "authentication.json");
          utimesSync(cachePath, start / 1000, start / 1000);
          now = start + ttl;
          assert.equal(await source.getSpec("authentication"), before);
          assert.equal(fetchCount, 1);

          now += 1;
          assert.equal(await source.getSpec("authentication"), after);
          assert.equal(await source.getSpec("authentication"), after);
          assert.equal(fetchCount, 2);
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("keeps the disk entry's original expiry when loading it into memory", async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const cached = makeSpec("nearly expired disk spec");
    const refreshed = makeSpec("refreshed spec");
    const cachePath = join(cacheDir, "authentication.json");
    const writtenAt = 1_700_000_000_000;
    const ttl = 60_000;
    let now = writtenAt + ttl - 1;
    let fetchCount = 0;

    t.mock.method(Date, "now", () => now);
    try {
      writeFileSync(cachePath, JSON.stringify(cached));
      utimesSync(cachePath, writtenAt / 1000, writtenAt / 1000);
      await withPatchedDereference(
        async () => {
          fetchCount += 1;
          return refreshed;
        },
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir,
            cacheTtlMs: ttl,
            fallbackCacheDirs: [],
          });

          assert.deepStrictEqual(
            await source.getSpec("authentication"),
            cached,
          );
          assert.equal(fetchCount, 0);

          now += 2;
          assert.equal(await source.getSpec("authentication"), refreshed);
          assert.equal(fetchCount, 1);
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("refreshes after using a legacy disk fallback during an outage", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const fallbackDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-legacy-"));
    const cached = makeSpec("offline fallback");
    const refreshed = makeSpec("upstream recovered");
    let fetchCount = 0;

    try {
      writeFileSync(
        join(fallbackDir, "authentication.json"),
        JSON.stringify(cached),
      );
      await withPatchedDereference(
        async () => {
          if (++fetchCount === 1) throw new Error("fixture unavailable");
          return refreshed;
        },
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir,
            fallbackCacheDirs: [fallbackDir],
          });

          assert.deepStrictEqual(
            await source.getSpec("authentication"),
            cached,
          );
          assert.equal(await source.getSpec("authentication"), refreshed);
          assert.equal(fetchCount, 2);
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
      rmSync(fallbackDir, { recursive: true, force: true });
    }
  });

  it("uses an expired in-memory spec offline when disk caching is unavailable", async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const notADirectory = join(cacheDir, "cache-file");
    const cached = makeSpec("last known good spec");
    const refreshed = makeSpec("upstream recovered");
    let now = Date.now();
    let fetchCount = 0;

    t.mock.method(Date, "now", () => now);
    try {
      writeFileSync(notADirectory, "");
      await withPatchedDereference(
        async () => {
          fetchCount += 1;
          if (fetchCount === 2) throw new Error("fixture unavailable");
          return fetchCount === 1 ? cached : refreshed;
        },
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir: notADirectory,
            cacheTtlMs: 100,
            fallbackCacheDirs: [],
          });

          assert.equal(await source.getSpec("authentication"), cached);
          now += 101;
          assert.equal(await source.getSpec("authentication"), cached);
          assert.equal(fetchCount, 2);
          assert.equal(await source.getSpec("authentication"), refreshed);
          assert.equal(fetchCount, 3);
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("returns fresh disk cache without fetching from the network", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const cachedSpec = makeSpec("from fresh disk");
    writeFileSync(
      join(cacheDir, "authentication.json"),
      JSON.stringify(cachedSpec),
      "utf-8",
    );

    try {
      await withPatchedDereference(
        async () => {
          throw new Error("should not fetch fresh cache");
        },
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir,
            fallbackCacheDirs: [],
          });

          assert.deepStrictEqual(
            await source.getSpec("authentication"),
            cachedSpec,
          );
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("falls back to stale disk cache when fetching fails", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const staleSpec = makeSpec("from stale disk");
    writeFileSync(
      join(cacheDir, "authentication.json"),
      JSON.stringify(staleSpec),
      "utf-8",
    );

    try {
      await withPatchedDereference(
        async () => {
          throw new Error("network unavailable");
        },
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir,
            cacheTtlMs: -1,
            fallbackCacheDirs: [],
          });

          assert.deepStrictEqual(
            await source.getSpec("authentication"),
            staleSpec,
          );
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("ignores corrupt cache files and fetches from the network", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const networkSpec = makeSpec("from network after corrupt cache");
    writeFileSync(join(cacheDir, "authentication.json"), "{", "utf-8");

    try {
      await withPatchedDereference(
        async () => networkSpec,
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir,
            fallbackCacheDirs: [],
          });

          assert.equal(await source.getSpec("authentication"), networkSpec);
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("throws ParserError with the fetch failure as cause", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "rc-mcp-gen-source-"));
    const networkError = new Error("network unavailable");

    try {
      await withPatchedDereference(
        async () => {
          throw networkError;
        },
        async () => {
          const source = new OpenApiSpecSource({
            cacheDir,
            fallbackCacheDirs: [],
          });

          await assert.rejects(
            () => source.getSpec("authentication"),
            (err) =>
              err instanceof Error &&
              err.name === "ParserError" &&
              err.cause === networkError,
          );
        },
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
