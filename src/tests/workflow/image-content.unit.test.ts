import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fetchImageContent } from "../../workflow/image-content.js";
import { buildSamplingContent } from "../../workflow/sampling.js";
import type { ExecutionState } from "../../workflow/executor.js";
import type { SamplingStep } from "../../workflow/types.js";

const state: ExecutionState = {
  params: {
    imageUrl: "https://images.example/photo.png",
    note: "check labels",
  },
  steps: {},
  status: {},
  errors: {},
  completed: [],
  skipStep: null,
  conditionalSkips: {},
};

describe("sampling image content", () => {
  it("forwards the prompt, extra text, and resolved images in order", async () => {
    const requestedUrls: string[] = [];
    const config: SamplingStep = {
      type: "sampling",
      prompt: "Review {{params.note}}",
      content: [
        { type: "text", text: "Image context: {{params.note}}" },
        { type: "image", url: "{{params.imageUrl}}" },
        { type: "image", url: "https://images.example/second.jpg" },
      ],
    };

    const result = await buildSamplingContent(config, state, async (url) => {
      requestedUrls.push(url);
      return { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
    });

    assert.equal(
      result.prompt,
      "Review check labels\nImage context: check labels",
    );
    assert.deepEqual(requestedUrls, [
      "https://images.example/photo.png",
      "https://images.example/second.jpg",
    ]);
    assert.deepEqual(result.content, [
      { type: "text", text: result.prompt },
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    ]);
  });

  it("rejects non-HTTPS and local or credentialed image URLs", async () => {
    for (const url of [
      "http://images.example/photo.png",
      "https://localhost/photo.png",
      "https://127.0.0.1/photo.png",
      "https://user:pass@images.example/photo.png",
    ]) {
      await assert.rejects(fetchImageContent(url), /public HTTPS host/);
    }
  });
});
