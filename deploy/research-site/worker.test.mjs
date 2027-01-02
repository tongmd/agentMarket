import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "./build.mjs";

const { default: worker, byteRange } = await import("./worker.mjs");
const url = "https://agentmarket.stonezhang.com/film/personal-agent-market.mp4";
const movie = readFileSync(new URL("../../site/film/personal-agent-market.mp4", import.meta.url));

test("ranges handle bounds, suffixes and unsupported multi-range requests", () => {
  assert.deepEqual(byteRange("bytes=10-", 100), { start: 10, end: 99 });
  assert.deepEqual(byteRange("bytes=0-0", 100), { start: 0, end: 0 });
  assert.deepEqual(byteRange("bytes=97-200", 100), { start: 97, end: 99 });
  assert.deepEqual(byteRange("bytes=-25", 100), { start: 75, end: 99 });
  for (const v of ["bytes=9-1", "bytes=-0", "bytes=100-"]) {
    assert.deepEqual(byteRange(v, 100), { unsatisfied: true });
  }
  for (const v of ["", "bytes=-", "bytes=1-2,5-6"]) assert.equal(byteRange(v, 100), null);
});

test("the player can seek across chunks and identify the film length", async (t) => {
  const previous = globalThis.FixedLengthStream;
  globalThis.FixedLengthStream = class extends TransformStream { constructor() { super(); } };
  t.after(() => { globalThis.FixedLengthStream = previous; });
  const env = { ASSETS: { fetch: () => new Response(new ReadableStream({
    start(c) {
      c.enqueue(movie.subarray(0, 200));
      c.enqueue(movie.subarray(200, 800));
      c.enqueue(movie.subarray(800));
      c.close();
    }
  })) } };
  await Promise.all([0, 192, 780, movie.length - 64].map(async start => {
    const end = start + 63;
    const response = await worker.fetch(new Request(url, {
      headers: { range: "bytes=" + start + "-" + end }
    }), env);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("Content-Range"), "bytes " + start + "-" + end + "/" + movie.length);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), movie.subarray(start, end + 1));
  }));
  const invalid = await worker.fetch(new Request(url, { headers: { range: "bytes=" + movie.length + "-" } }), env);
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("Content-Range"), "bytes */" + movie.length);
});
