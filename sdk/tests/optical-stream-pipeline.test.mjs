// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const {
  alignFrameShift,
  segmentRegionsOfInterest,
  extractTemporalTraces,
  computeStreamMetrics,
  OpticalStreamPipeline,
  InvalidDimensionError,
  BufferDimensionMismatchError,
} = await import(join(__dirname, '../dist/index.mjs'));

function createSyntheticFrame(width, height, spotX, spotY, spotIntensity = 10.0, bgNoise = 0.5) {
  const frame = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const dx = x - spotX;
      const dy = y - spotY;
      const distSq = dx * dx + dy * dy;
      // Gaussian intensity profile + deterministic background
      const gaussian = spotIntensity * Math.exp(-distSq / 4.0);
      frame[idx] = gaussian + bgNoise * (Math.sin(x) * 0.1 + 0.1);
    }
  }
  return frame;
}

describe('Optical Stream Processing Pipeline', () => {
  const W = 16;
  const H = 16;

  test('normal_case_motion_correction: aligns shifted frame and identifies translation vector', () => {
    const ref = createSyntheticFrame(W, H, 8, 8, 20.0);
    // Shift the spot to (10, 7) -> dx = +2, dy = -1
    const shifted = createSyntheticFrame(W, H, 10, 7, 20.0);

    const alignment = alignFrameShift(shifted, ref, W, H, 4);

    assert.equal(alignment.dx, 2);
    assert.equal(alignment.dy, -1);
    assert.ok(alignment.correlationScore > 0.90, `Correlation score must be > 0.90, got ${alignment.correlationScore}`);
    assert.equal(alignment.corrected.length, W * H);
  });

  test('empty_input_handling: rejects empty array or non-positive dimensions', () => {
    assert.throws(
      () => alignFrameShift(new Float32Array([]), new Float32Array([]), 0, 0),
      (err) => err instanceof InvalidDimensionError && err.message.includes('positive finite')
    );

    assert.throws(
      () => segmentRegionsOfInterest(new Float32Array([]), 16, 16),
      (err) => err instanceof InvalidDimensionError && err.message.includes('empty or null')
    );
  });

  test('malformed_dimensions_mismatch: throws BufferDimensionMismatchError when buffer size diverges', () => {
    const badBuffer = new Float32Array(15);
    assert.throws(
      () => alignFrameShift(badBuffer, badBuffer, 4, 4),
      (err) => err instanceof BufferDimensionMismatchError && err.message.includes('Buffer length mismatch')
    );
  });

  test('boundary_value_extreme_shifts: shifts exceeding maxShift clamp safely without index errors', () => {
    const ref = createSyntheticFrame(W, H, 4, 4, 15.0);
    const farShifted = createSyntheticFrame(W, H, 14, 14, 15.0);

    const result = alignFrameShift(farShifted, ref, W, H, 2);
    assert.ok(Math.abs(result.dx) <= 2, `Shift dx must be clamped within maxShift 2, got ${result.dx}`);
    assert.ok(Math.abs(result.dy) <= 2, `Shift dy must be clamped within maxShift 2, got ${result.dy}`);
    assert.equal(result.corrected.length, W * H);
  });

  test('dependency_failure_degenerate_signal: uniform flat signal handles SNR and histogram gracefully', () => {
    const flatSignal = [5.0, 5.0, 5.0, 5.0, 5.0];
    const metrics = computeStreamMetrics(flatSignal, 10, 5);

    assert.equal(metrics.rollingMean, 5.0);
    assert.equal(metrics.noiseFloor, 0.0);
    assert.equal(metrics.snr, 0.0);
    assert.equal(metrics.histogram.counts[0], 5);
  });

  test('invariant_energy_conservation: frame translation preserves integrated signal intensity', () => {
    const frame = createSyntheticFrame(W, H, 8, 8, 25.0);
    let originalTotal = 0;
    for (let i = 0; i < frame.length; i++) originalTotal += frame[i];

    const alignment = alignFrameShift(frame, frame, W, H, 3);
    let correctedTotal = 0;
    for (let i = 0; i < alignment.corrected.length; i++) correctedTotal += alignment.corrected[i];

    const diffPct = Math.abs(originalTotal - correctedTotal) / originalTotal;
    assert.ok(diffPct < 0.01, `Energy conservation error must be < 1%, got ${diffPct}`);
  });

  test('segmentation and activity trace extraction: detects discrete ROIs and computes Delta F / F0', () => {
    const frame1 = createSyntheticFrame(W, H, 5, 5, 20.0);
    const rois = segmentRegionsOfInterest(frame1, W, H, 1.5, 2);

    assert.ok(rois.length >= 1, 'Must detect at least 1 ROI');
    const firstRoi = rois[0];
    assert.ok(firstRoi.id.startsWith('roi_'));
    assert.ok(firstRoi.area >= 2);
    assert.ok(firstRoi.meanIntensity > 0);

    // Activity trace over 4 sequential frames with increasing signal
    const frame2 = createSyntheticFrame(W, H, 5, 5, 25.0);
    const frame3 = createSyntheticFrame(W, H, 5, 5, 30.0);
    const frame4 = createSyntheticFrame(W, H, 5, 5, 35.0);

    const traces = extractTemporalTraces([frame1, frame2, frame3, frame4], rois, W, H, 1);
    const roiTrace = traces.get(firstRoi.id);

    assert.ok(roiTrace);
    assert.equal(roiTrace.length, 4);
    assert.ok(roiTrace[0] < 0.05, 'Baseline frame Delta F / F0 should be near 0');
    assert.ok(roiTrace[3] > roiTrace[0], 'Activity trace should reflect increased fluorescence');
  });

  test('OpticalStreamPipeline stateful instance: handles sequential frame streaming with metrics', () => {
    const pipeline = new OpticalStreamPipeline({ maxShift: 3, rollingWindowSize: 10 });
    const f1 = createSyntheticFrame(W, H, 8, 8, 15.0);
    const f2 = createSyntheticFrame(W, H, 9, 8, 16.0);

    const res1 = pipeline.processFrame(f1, W, H, 1000);
    assert.equal(res1.frameIndex, 1);
    assert.equal(res1.motion.dx, 0);

    const res2 = pipeline.processFrame(f2, W, H, 1033);
    assert.equal(res2.frameIndex, 2);
    assert.ok(res2.metrics.rollingMean > 0);
    assert.ok(res2.metrics.histogram.bins.length > 0);
  });
});
