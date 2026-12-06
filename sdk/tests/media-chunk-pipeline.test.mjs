// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sdk = await import(join(__dirname, '../dist/index.mjs'));

function makeChunk(sequence, { kind = 'video', keyframe = false, size = 1024, ptsMs = sequence * 33, durationMs = 33 } = {}) {
  return {
    sequence,
    kind,
    keyframe,
    ptsMs,
    durationMs,
    payload: new Uint8Array(size).fill((sequence % 251) + 1),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('Bounded Media Chunk Pipeline', () => {
  test('normal_ordered_streaming: delivers mixed audio and video frames in monotonic order', async () => {
    const delivered = [];
    const pipeline = new sdk.BoundedMediaChunkPipeline(
      { maxBufferedBytes: 16384 },
      async (chunk) => {
        delivered.push(chunk.sequence);
      }
    );

    const results = await Promise.all([
      pipeline.submit(makeChunk(1, { kind: 'video', keyframe: true })),
      pipeline.submit(makeChunk(2, { kind: 'audio', keyframe: true, durationMs: 20 })),
      pipeline.submit(makeChunk(3, { kind: 'video', keyframe: false })),
    ]);

    assert.deepEqual(delivered, [1, 2, 3]);
    assert.equal(results.every((r) => r.delivered === true), true);
    const stats = pipeline.stats();
    assert.equal(stats.delivered, 3);
    assert.equal(stats.droppedBackpressure, 0);
    assert.equal(stats.bufferedBytes, 0);
  });

  test('empty_and_invalid_input: rejects empty payload, negative sequence, and non-positive duration', async () => {
    const pipeline = new sdk.BoundedMediaChunkPipeline({ maxBufferedBytes: 4096 }, async () => {});

    await assert.rejects(
      () => pipeline.submit({ sequence: 1, kind: 'video', keyframe: true, ptsMs: 0, durationMs: 33, payload: new Uint8Array(0) }),
      (err) => err instanceof sdk.MediaChunkValidationError
    );

    await assert.rejects(
      () => pipeline.submit(makeChunk(-1)),
      (err) => err instanceof sdk.MediaChunkValidationError
    );

    await assert.rejects(
      () => pipeline.submit(makeChunk(2, { durationMs: 0 })),
      (err) => err instanceof sdk.MediaChunkValidationError
    );
  });

  test('malformed_sequence_and_oversized_chunk: rejects stale sequence and oversized payload without leaking buffer bytes', async () => {
    const pipeline = new sdk.BoundedMediaChunkPipeline({ maxBufferedBytes: 2048 }, async () => {});
    await pipeline.submit(makeChunk(5, { size: 512 }));

    await assert.rejects(
      () => pipeline.submit(makeChunk(5, { size: 512 })),
      (err) => err instanceof sdk.MediaChunkValidationError && err.message.includes('monotonic')
    );

    await assert.rejects(
      () => pipeline.submit(makeChunk(6, { size: 4096 })),
      (err) => err instanceof sdk.MediaChunkValidationError && err.message.includes('exceeds')
    );

    assert.equal(pipeline.stats().bufferedBytes, 0);
  });

  test('boundary_high_low_water_hysteresis: pauses at highWaterBytes, resumes below lowWaterBytes, preserves keyframes', async () => {
    const transitions = [];
    let releaseFirst;
    const firstGate = new Promise((r) => {
      releaseFirst = r;
    });

    const pipeline = new sdk.BoundedMediaChunkPipeline(
      {
        maxBufferedBytes: 3072,
        highWaterBytes: 2048,
        lowWaterBytes: 1024,
        overloadPolicy: 'drop-oldest-non-keyframe',
        onBackpressureChange: (paused) => transitions.push(paused),
      },
      async (chunk) => {
        if (chunk.sequence === 1) await firstGate;
        await sleep(2);
      }
    );

    const p1 = pipeline.submit(makeChunk(1, { keyframe: true, size: 1024 }));
    const p2 = pipeline.submit(makeChunk(2, { keyframe: false, size: 1024 }));
    assert.equal(pipeline.isPaused(), true);

    const p3 = pipeline.submit(makeChunk(3, { keyframe: true, size: 1024 }));
    // Next submit exceeds maxBufferedBytes (3072) -> must drop non-keyframe seq 2, keep keyframes 1 & 3
    const p4 = pipeline.submit(makeChunk(4, { keyframe: false, size: 1024 }));

    releaseFirst();
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);

    assert.equal(r1.delivered, true);
    assert.equal(r2.delivered, false);
    assert.equal(r3.delivered, true);
    assert.equal(r4.delivered, true);
    assert.deepEqual(transitions, [true, false]);
    assert.equal(pipeline.stats().droppedBackpressure, 1);
  });

  test('failing_dependency_sink_timeout: aborts hung sink cleanly and releases buffered bytes', async () => {
    const pipeline = new sdk.BoundedMediaChunkPipeline(
      { maxBufferedBytes: 4096, sinkTimeoutMs: 25 },
      async () => {
        await sleep(120);
      }
    );

    await assert.rejects(
      () => pipeline.submit(makeChunk(1, { size: 1024 })),
      (err) => err instanceof sdk.SinkDeliveryError && err.message.includes('timed out')
    );

    const stats = pipeline.stats();
    assert.equal(stats.timedOut, 1);
    assert.equal(stats.bufferedBytes, 0);
    assert.equal(pipeline.isPaused(), false);
  });

  test('invariant_p95_bounded_under_burst_load: caps memory and reduces p95 queue wait vs unbounded baseline', async () => {
    const chunks = Array.from({ length: 120 }, (_, i) =>
      makeChunk(i + 1, { keyframe: i % 15 === 0, size: 1024 })
    );
    const slowSink = async () => {
      await sleep(3);
    };

    const baseline = await sdk.drainUnboundedBaseline(chunks, slowSink);

    const pipeline = new sdk.BoundedMediaChunkPipeline(
      {
        maxBufferedBytes: 12288,
        overloadPolicy: 'drop-oldest-non-keyframe',
        sinkTimeoutMs: 2000,
      },
      slowSink
    );

    const settled = await Promise.allSettled(chunks.map((c) => pipeline.submit(c)));
    const stats = pipeline.stats();

    assert.ok(stats.peakBufferedBytes <= 12288, `Peak buffered bytes ${stats.peakBufferedBytes} exceeded 12288`);
    assert.equal(
      stats.delivered + stats.droppedBackpressure + stats.rejectedBackpressure + stats.failed,
      chunks.length,
      'Chunk accounting invariant failed'
    );
    assert.equal(
      settled.filter((r) => r.status === 'fulfilled' && r.value.delivered).length,
      stats.delivered
    );
    assert.ok(
      stats.p95WaitMs < baseline.p95WaitMs * 0.35,
      `Expected bounded p95 (${stats.p95WaitMs.toFixed(1)}ms) << baseline (${baseline.p95WaitMs.toFixed(1)}ms)`
    );
  });
});
