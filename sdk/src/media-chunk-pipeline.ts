// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Soumya Debnath
//
// Bounded-buffer creator media chunk pipeline with watermark backpressure,
// keyframe-preserving overload shedding, sink timeouts, and p95 wait telemetry.

export type MediaChunkKind = 'video' | 'audio' | 'metadata';
export type OverloadPolicy = 'reject' | 'drop-oldest-non-keyframe';

export interface MediaChunk {
  sequence: number;
  kind: MediaChunkKind;
  keyframe: boolean;
  ptsMs: number;
  durationMs: number;
  payload: Uint8Array;
}

export interface BoundedPipelineOptions {
  maxBufferedBytes?: number;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  maxChunkBytes?: number;
  overloadPolicy?: OverloadPolicy;
  sinkTimeoutMs?: number;
  onBackpressureChange?: (paused: boolean, bufferedBytes: number) => void;
}

export interface SubmitOutcome {
  sequence: number;
  delivered: boolean;
  waitMs: number;
  droppedReason?: 'backpressure-eviction';
}

export interface PipelineStats {
  bufferedBytes: number;
  peakBufferedBytes: number;
  queuedCount: number;
  delivered: number;
  droppedBackpressure: number;
  rejectedBackpressure: number;
  timedOut: number;
  failed: number;
  p95WaitMs: number;
}

export class MediaChunkValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaChunkValidationError';
  }
}

export class PipelineBackpressureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PipelineBackpressureError';
  }
}

export class SinkDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SinkDeliveryError';
  }
}

const VALID_KINDS = new Set<MediaChunkKind>(['video', 'audio', 'metadata']);

export function validateMediaChunk(chunk: MediaChunk, maxChunkBytes = Number.POSITIVE_INFINITY): void {
  if (!chunk || typeof chunk !== 'object') {
    throw new MediaChunkValidationError('Chunk must be a non-null object.');
  }
  if (!VALID_KINDS.has(chunk.kind)) {
    throw new MediaChunkValidationError(`Invalid chunk kind: ${String(chunk.kind)}`);
  }
  if (!Number.isInteger(chunk.sequence) || chunk.sequence < 0) {
    throw new MediaChunkValidationError(`Chunk sequence must be a non-negative integer, got ${chunk.sequence}`);
  }
  if (!Number.isFinite(chunk.ptsMs) || chunk.ptsMs < 0) {
    throw new MediaChunkValidationError(`Chunk ptsMs must be finite and non-negative, got ${chunk.ptsMs}`);
  }
  if (!Number.isFinite(chunk.durationMs) || chunk.durationMs <= 0) {
    throw new MediaChunkValidationError(`Chunk durationMs must be > 0, got ${chunk.durationMs}`);
  }
  if (!(chunk.payload instanceof Uint8Array) || chunk.payload.byteLength === 0) {
    throw new MediaChunkValidationError('Chunk payload must be a non-empty Uint8Array.');
  }
  if (chunk.payload.byteLength > maxChunkBytes) {
    throw new MediaChunkValidationError(
      `Chunk payload (${chunk.payload.byteLength} B) exceeds maxChunkBytes (${maxChunkBytes} B).`
    );
  }
}

export function measureP95LatencyMs(samples: readonly number[]): number {
  if (!samples || samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[idx];
}

export async function drainUnboundedBaseline(
  chunks: readonly MediaChunk[],
  sink: (chunk: MediaChunk) => Promise<void> | void
): Promise<{ delivered: number; peakBufferedBytes: number; p95WaitMs: number }> {
  const waitSamples: number[] = [];
  let bufferedBytes = chunks.reduce((sum, c) => sum + c.payload.byteLength, 0);
  const peakBufferedBytes = bufferedBytes;
  const enqueuedAt = performance.now();
  let delivered = 0;

  for (const chunk of chunks) {
    validateMediaChunk(chunk);
    waitSamples.push(performance.now() - enqueuedAt);
    await sink(chunk);
    bufferedBytes -= chunk.payload.byteLength;
    delivered++;
  }

  return { delivered, peakBufferedBytes, p95WaitMs: measureP95LatencyMs(waitSamples) };
}

interface QueuedItem {
  chunk: MediaChunk;
  bytes: number;
  enqueuedAt: number;
  resolve: (outcome: SubmitOutcome) => void;
  reject: (err: unknown) => void;
}

export class BoundedMediaChunkPipeline {
  private readonly maxBufferedBytes: number;
  private readonly highWaterBytes: number;
  private readonly lowWaterBytes: number;
  private readonly maxChunkBytes: number;
  private readonly overloadPolicy: OverloadPolicy;
  private readonly sinkTimeoutMs: number;
  private readonly onBackpressureChange?: (paused: boolean, bufferedBytes: number) => void;
  private readonly sink: (chunk: MediaChunk) => Promise<void> | void;

  private readonly queue: QueuedItem[] = [];
  private readonly waitSamplesMs: number[] = [];
  private paused = false;
  private pumping = false;
  private bufferedBytes = 0;
  private peakBufferedBytes = 0;
  private lastAcceptedSequence = -1;
  private delivered = 0;
  private droppedBackpressure = 0;
  private rejectedBackpressure = 0;
  private timedOut = 0;
  private failed = 0;

  constructor(options: BoundedPipelineOptions, sink: (chunk: MediaChunk) => Promise<void> | void) {
    if (typeof sink !== 'function') {
      throw new MediaChunkValidationError('Sink callback must be a function.');
    }
    const maxBufferedBytes = options.maxBufferedBytes ?? 65536;
    if (!Number.isFinite(maxBufferedBytes) || maxBufferedBytes <= 0) {
      throw new MediaChunkValidationError('maxBufferedBytes must be positive.');
    }
    this.maxBufferedBytes = Math.floor(maxBufferedBytes);
    const high = options.highWaterBytes ?? Math.floor(this.maxBufferedBytes * 0.8);
    const low = options.lowWaterBytes ?? Math.floor(this.maxBufferedBytes * 0.4);
    this.highWaterBytes = Math.max(1, Math.min(this.maxBufferedBytes, Math.floor(high)));
    this.lowWaterBytes = Math.max(0, Math.min(this.highWaterBytes, Math.floor(low)));
    this.maxChunkBytes = Math.min(this.maxBufferedBytes, options.maxChunkBytes ?? this.maxBufferedBytes);
    this.overloadPolicy = options.overloadPolicy ?? 'reject';
    this.sinkTimeoutMs = options.sinkTimeoutMs ?? 2000;
    this.onBackpressureChange = options.onBackpressureChange;
    this.sink = sink;
  }

  isPaused(): boolean {
    return this.paused;
  }

  stats(): PipelineStats {
    return {
      bufferedBytes: this.bufferedBytes,
      peakBufferedBytes: this.peakBufferedBytes,
      queuedCount: this.queue.length,
      delivered: this.delivered,
      droppedBackpressure: this.droppedBackpressure,
      rejectedBackpressure: this.rejectedBackpressure,
      timedOut: this.timedOut,
      failed: this.failed,
      p95WaitMs: measureP95LatencyMs(this.waitSamplesMs),
    };
  }

  submit(chunk: MediaChunk): Promise<SubmitOutcome> {
    try {
      validateMediaChunk(chunk, this.maxChunkBytes);
      if (chunk.sequence <= this.lastAcceptedSequence) {
        throw new MediaChunkValidationError(
          `Chunk sequence ${chunk.sequence} is not strictly monotonic (last ${this.lastAcceptedSequence}).`
        );
      }
    } catch (err) {
      return Promise.reject(err);
    }

    const bytes = chunk.payload.byteLength;
    this.lastAcceptedSequence = chunk.sequence;

    if (this.bufferedBytes + bytes > this.maxBufferedBytes) {
      if (this.overloadPolicy === 'drop-oldest-non-keyframe') {
        this.evictOldestNonKeyframes(this.bufferedBytes + bytes - this.maxBufferedBytes);
      }
      if (this.bufferedBytes + bytes > this.maxBufferedBytes) {
        this.rejectedBackpressure++;
        return Promise.reject(
          new PipelineBackpressureError(
            `Buffer capacity exceeded (${this.bufferedBytes + bytes} > ${this.maxBufferedBytes}).`
          )
        );
      }
    }

    return new Promise<SubmitOutcome>((resolve, reject) => {
      this.queue.push({ chunk, bytes, enqueuedAt: performance.now(), resolve, reject });
      this.bufferedBytes += bytes;
      if (this.bufferedBytes > this.peakBufferedBytes) {
        this.peakBufferedBytes = this.bufferedBytes;
      }
      this.updateBackpressureState();
      if (!this.pumping) {
        this.pumping = true;
        queueMicrotask(() => void this.pump());
      }
    });
  }

  private evictOldestNonKeyframes(neededBytes: number): void {
    let freed = 0;
    for (let i = 0; i < this.queue.length && freed < neededBytes; ) {
      const candidate = this.queue[i];
      if (candidate.chunk.keyframe) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.bufferedBytes -= candidate.bytes;
      freed += candidate.bytes;
      this.droppedBackpressure++;
      candidate.resolve({
        sequence: candidate.chunk.sequence,
        delivered: false,
        waitMs: performance.now() - candidate.enqueuedAt,
        droppedReason: 'backpressure-eviction',
      });
    }
  }

  private updateBackpressureState(): void {
    if (!this.paused && this.bufferedBytes >= this.highWaterBytes) {
      this.paused = true;
      this.onBackpressureChange?.(true, this.bufferedBytes);
    } else if (this.paused && this.bufferedBytes <= this.lowWaterBytes) {
      this.paused = false;
      this.onBackpressureChange?.(false, this.bufferedBytes);
    }
  }

  private async pump(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        const waitMs = performance.now() - item.enqueuedAt;
        try {
          await this.deliverWithTimeout(item.chunk);
          this.waitSamplesMs.push(waitMs);
          this.delivered++;
          this.releaseBytes(item.bytes);
          item.resolve({ sequence: item.chunk.sequence, delivered: true, waitMs });
        } catch (err) {
          this.failed++;
          this.releaseBytes(item.bytes);
          item.reject(err);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private releaseBytes(bytes: number): void {
    this.bufferedBytes = Math.max(0, this.bufferedBytes - bytes);
    this.updateBackpressureState();
  }

  private async deliverWithTimeout(chunk: MediaChunk): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => this.sink(chunk)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.timedOut++;
            reject(new SinkDeliveryError(`Sink delivery timed out after ${this.sinkTimeoutMs}ms.`));
          }, this.sinkTimeoutMs);
        }),
      ]);
    } catch (err) {
      if (err instanceof SinkDeliveryError) throw err;
      throw new SinkDeliveryError(err instanceof Error ? err.message : String(err));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
