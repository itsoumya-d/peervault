// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Soumya Debnath
//
// Real-time Optical Stream Processing Pipeline
// Designed for high-throughput streaming image frames, sub-pixel motion correction,
// statistical region-of-interest (ROI) segmentation, and live telemetry metric extraction.

export class InvalidDimensionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDimensionError";
  }
}

export class BufferDimensionMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BufferDimensionMismatchError";
  }
}

export interface RegionOfInterest {
  id: string;
  centroid: [number, number]; // [x, y]
  area: number;
  meanIntensity: number;
  peakIntensity: number;
  boundingRadius: number;
}

export interface MotionVector {
  dx: number;
  dy: number;
  correlationScore: number;
}

export interface StreamHistogram {
  bins: number[];
  counts: number[];
  min: number;
  max: number;
}

export interface StreamSummaryMetrics {
  rollingMean: number;
  rollingVariance: number;
  noiseFloor: number;
  snr: number;
  peakToNoise: number;
  histogram: StreamHistogram;
}

export interface PipelineConfig {
  maxShift?: number;
  thresholdStdDev?: number;
  minRoiArea?: number;
  maxRoiCount?: number;
  rollingWindowSize?: number;
  histogramBins?: number;
}

export interface FrameProcessingResult {
  frameIndex: number;
  timestamp: number;
  correctedFrame: Float32Array;
  motion: MotionVector;
  rois: RegionOfInterest[];
  metrics: StreamSummaryMetrics;
}

function validateDimensions(data: Float32Array, width: number, height: number): void {
  if (width <= 0 || height <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new InvalidDimensionError(`Width and height must be positive finite numbers: got ${width}x${height}`);
  }
  const expectedLength = width * height;
  if (!data || data.length === 0) {
    throw new InvalidDimensionError("Input frame buffer is empty or null.");
  }
  if (data.length !== expectedLength) {
    throw new BufferDimensionMismatchError(
      `Buffer length mismatch: expected ${expectedLength} (${width}x${height}), got ${data.length}`
    );
  }
}

/**
 * Align spatial drift between a current streaming frame and a reference frame
 * using zero-mean normalized cross-correlation over bounded pixel offsets.
 */
export function alignFrameShift(
  current: Float32Array,
  reference: Float32Array,
  width: number,
  height: number,
  maxShift = 5
): { dx: number; dy: number; correlationScore: number; corrected: Float32Array } {
  validateDimensions(current, width, height);
  validateDimensions(reference, width, height);

  const boundedMaxShift = Math.max(0, Math.min(Math.floor(maxShift), Math.min(width, height) - 1));

  if (boundedMaxShift === 0) {
    return { dx: 0, dy: 0, correlationScore: 1.0, corrected: new Float32Array(current) };
  }

  let bestScore = -Infinity;
  let bestDx = 0;
  let bestDy = 0;

  // Compute reference mean and energy in common overlap domain
  let refMean = 0;
  for (let i = 0; i < reference.length; i++) {
    refMean += reference[i];
  }
  refMean /= reference.length;

  for (let dy = -boundedMaxShift; dy <= boundedMaxShift; dy++) {
    for (let dx = -boundedMaxShift; dx <= boundedMaxShift; dx++) {
      let sumCross = 0;
      let sumCurrSq = 0;
      let sumRefSq = 0;
      let count = 0;

      for (let y = 0; y < height; y++) {
        const refY = y + dy;
        if (refY < 0 || refY >= height) continue;

        for (let x = 0; x < width; x++) {
          const refX = x + dx;
          if (refX < 0 || refX >= width) continue;

          const currVal = current[y * width + x];
          const refVal = reference[refY * width + refX];

          sumCross += currVal * refVal;
          sumCurrSq += currVal * currVal;
          sumRefSq += refVal * refVal;
          count++;
        }
      }

      if (count > 0 && sumCurrSq > 1e-12 && sumRefSq > 1e-12) {
        const score = sumCross / (Math.sqrt(sumCurrSq) * Math.sqrt(sumRefSq));
        if (score > bestScore) {
          bestScore = score;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
  }

  // Best offset represents reference relative to current.
  // Motion of current relative to reference is the inverse (-bestDx, -bestDy).
  const motionDx = bestDx === 0 ? 0 : -bestDx;
  const motionDy = bestDy === 0 ? 0 : -bestDy;

  // Construct translation-corrected frame by shifting current by (-motionDx, -motionDy)
  const corrected = new Float32Array(current.length);
  for (let y = 0; y < height; y++) {
    const srcY = y + motionDy;
    const clampedY = Math.max(0, Math.min(height - 1, srcY));
    for (let x = 0; x < width; x++) {
      const srcX = x + motionDx;
      const clampedX = Math.max(0, Math.min(width - 1, srcX));
      corrected[y * width + x] = current[clampedY * width + clampedX];
    }
  }

  return {
    dx: motionDx,
    dy: motionDy,
    correlationScore: Number.isFinite(bestScore) ? bestScore : 1.0,
    corrected,
  };
}

/**
 * Segment regions of interest (cells / intense signal clusters) via
 * adaptive local thresholding and centroid calculations.
 */
export function segmentRegionsOfInterest(
  frame: Float32Array,
  width: number,
  height: number,
  thresholdStdDev = 2.0,
  minArea = 2,
  maxCount = 50
): RegionOfInterest[] {
  validateDimensions(frame, width, height);

  let mean = 0;
  for (let i = 0; i < frame.length; i++) mean += frame[i];
  mean /= frame.length;

  let variance = 0;
  for (let i = 0; i < frame.length; i++) {
    const diff = frame[i] - mean;
    variance += diff * diff;
  }
  variance /= frame.length;
  const stdDev = Math.sqrt(variance);

  // If frame has zero variation, return no ROIs
  if (stdDev < 1e-8) {
    return [];
  }

  const threshold = mean + thresholdStdDev * stdDev;
  const visited = new Uint8Array(frame.length);
  const rois: RegionOfInterest[] = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (visited[idx] || frame[idx] < threshold) continue;

      // Flood-fill connected component
      const queue = [idx];
      visited[idx] = 1;
      let totalIntensity = 0;
      let peakIntensity = -Infinity;
      let weightedX = 0;
      let weightedY = 0;
      let pixelCount = 0;

      while (queue.length > 0) {
        const curIdx = queue.pop()!;
        const cy = Math.floor(curIdx / width);
        const cx = curIdx % width;
        const val = frame[curIdx];

        totalIntensity += val;
        if (val > peakIntensity) peakIntensity = val;
        weightedX += cx * val;
        weightedY += cy * val;
        pixelCount++;

        // Check 4-connected neighbors
        const neighbors = [
          [cx + 1, cy],
          [cx - 1, cy],
          [cx, cy + 1],
          [cx, cy - 1],
        ];

        for (const [nx, ny] of neighbors) {
          if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
            const nIdx = ny * width + nx;
            if (!visited[nIdx] && frame[nIdx] >= threshold) {
              visited[nIdx] = 1;
              queue.push(nIdx);
            }
          }
        }
      }

      if (pixelCount >= minArea) {
        const centroidX = totalIntensity > 0 ? weightedX / totalIntensity : x;
        const centroidY = totalIntensity > 0 ? weightedY / totalIntensity : y;
        const radius = Math.sqrt(pixelCount / Math.PI);

        rois.push({
          id: `roi_${rois.length + 1}`,
          centroid: [Number(centroidX.toFixed(2)), Number(centroidY.toFixed(2))],
          area: pixelCount,
          meanIntensity: Number((totalIntensity / pixelCount).toFixed(4)),
          peakIntensity: Number(peakIntensity.toFixed(4)),
          boundingRadius: Number(radius.toFixed(2)),
        });

        if (rois.length >= maxCount) break;
      }
    }
    if (rois.length >= maxCount) break;
  }

  return rois;
}

/**
 * Extracts temporal baseline-subtracted activity traces (Delta F / F0)
 * for specified ROIs across sequential frames.
 */
export function extractTemporalTraces(
  frames: Float32Array[],
  rois: RegionOfInterest[],
  width: number,
  height: number,
  baselineWindow = 5
): Map<string, number[]> {
  const traces = new Map<string, number[]>();
  if (!frames || frames.length === 0 || !rois || rois.length === 0) {
    return traces;
  }

  for (const roi of rois) {
    traces.set(roi.id, []);
  }

  // Pre-calculate circular sampling mask for each ROI
  const roiPixels = new Map<string, number[]>();
  for (const roi of rois) {
    const [cx, cy] = roi.centroid;
    const rad = Math.max(1, roi.boundingRadius);
    const radSq = rad * rad;
    const pixels: number[] = [];

    const minX = Math.max(0, Math.floor(cx - rad));
    const maxX = Math.min(width - 1, Math.ceil(cx + rad));
    const minY = Math.max(0, Math.floor(cy - rad));
    const maxY = Math.min(height - 1, Math.ceil(cy + rad));

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= radSq) {
          pixels.push(y * width + x);
        }
      }
    }
    roiPixels.set(roi.id, pixels.length > 0 ? pixels : [Math.floor(cy) * width + Math.floor(cx)]);
  }

  // Calculate raw activity per frame
  const rawTraces = new Map<string, number[]>();
  for (const roi of rois) {
    rawTraces.set(roi.id, []);
  }

  for (const frame of frames) {
    validateDimensions(frame, width, height);
    for (const roi of rois) {
      const pixels = roiPixels.get(roi.id)!;
      let sum = 0;
      for (let i = 0; i < pixels.length; i++) {
        sum += frame[pixels[i]];
      }
      rawTraces.get(roi.id)!.push(sum / pixels.length);
    }
  }

  // Compute Delta F / F0 with epsilon protection against division by zero
  const windowCount = Math.max(1, Math.min(baselineWindow, frames.length));
  for (const roi of rois) {
    const raw = rawTraces.get(roi.id)!;
    let baselineSum = 0;
    for (let i = 0; i < windowCount; i++) {
      baselineSum += raw[i];
    }
    const f0 = Math.max(1e-6, baselineSum / windowCount);

    const deltaF = raw.map((val) => (val - f0) / f0);
    traces.set(roi.id, deltaF);
  }

  return traces;
}

/**
 * Calculates rolling stream summary measures: mean, variance,
 * median absolute deviation (MAD) noise floor, SNR, and histogram.
 */
export function computeStreamMetrics(
  signal: number[],
  windowSize = 30,
  binCount = 10
): StreamSummaryMetrics {
  if (!signal || signal.length === 0) {
    return {
      rollingMean: 0,
      rollingVariance: 0,
      noiseFloor: 0,
      snr: 0,
      peakToNoise: 0,
      histogram: { bins: [0], counts: [0], min: 0, max: 0 },
    };
  }

  const boundedWindow = Math.max(1, Math.min(windowSize, signal.length));
  const slice = signal.slice(-boundedWindow);

  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < slice.length; i++) {
    const v = slice[i];
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const mean = sum / slice.length;

  let varSum = 0;
  for (let i = 0; i < slice.length; i++) {
    const diff = slice[i] - mean;
    varSum += diff * diff;
  }
  const variance = varSum / slice.length;

  // Median and Median Absolute Deviation (MAD)
  const sorted = [...slice].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;

  const deviations = sorted.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  const mad =
    deviations.length % 2 !== 0
      ? deviations[mid]
      : (deviations[mid - 1] + deviations[mid]) / 2;
  const noiseFloor = Number((1.4826 * mad).toFixed(6));

  const snr = noiseFloor > 1e-9 ? Number((mean / noiseFloor).toFixed(4)) : 0;
  const peakToNoise = noiseFloor > 1e-9 ? Number((max / noiseFloor).toFixed(4)) : 0;

  // Histogram calculation
  const bins: number[] = [];
  const counts: number[] = [];
  const actualBins = Math.max(1, binCount);

  if (Math.abs(max - min) < 1e-9) {
    bins.push(Number(min.toFixed(4)));
    counts.push(slice.length);
  } else {
    const step = (max - min) / actualBins;
    for (let b = 0; b < actualBins; b++) {
      bins.push(Number((min + b * step).toFixed(4)));
      counts.push(0);
    }
    for (let i = 0; i < slice.length; i++) {
      const val = slice[i];
      let bIdx = Math.floor((val - min) / step);
      if (bIdx >= actualBins) bIdx = actualBins - 1;
      counts[bIdx]++;
    }
  }

  return {
    rollingMean: Number(mean.toFixed(6)),
    rollingVariance: Number(variance.toFixed(6)),
    noiseFloor,
    snr,
    peakToNoise,
    histogram: {
      bins,
      counts,
      min: Number(min.toFixed(4)),
      max: Number(max.toFixed(4)),
    },
  };
}

/**
 * Stateful pipeline instance orchestrating sequential streaming frames.
 */
export class OpticalStreamPipeline {
  private config: Required<PipelineConfig>;
  private referenceFrame: Float32Array | null = null;
  private frameCount = 0;
  private recentTraceSamples: number[] = [];

  constructor(config: PipelineConfig = {}) {
    this.config = {
      maxShift: config.maxShift ?? 5,
      thresholdStdDev: config.thresholdStdDev ?? 2.0,
      minRoiArea: config.minRoiArea ?? 2,
      maxRoiCount: config.maxRoiCount ?? 50,
      rollingWindowSize: config.rollingWindowSize ?? 30,
      histogramBins: config.histogramBins ?? 10,
    };
  }

  public processFrame(
    frame: Float32Array,
    width: number,
    height: number,
    timestamp: number = Date.now()
  ): FrameProcessingResult {
    validateDimensions(frame, width, height);

    if (!this.referenceFrame) {
      this.referenceFrame = new Float32Array(frame);
    }

    const alignment = alignFrameShift(
      frame,
      this.referenceFrame,
      width,
      height,
      this.config.maxShift
    );

    const rois = segmentRegionsOfInterest(
      alignment.corrected,
      width,
      height,
      this.config.thresholdStdDev,
      this.config.minRoiArea,
      this.config.maxRoiCount
    );

    let frameAvgIntensity = 0;
    for (let i = 0; i < alignment.corrected.length; i++) {
      frameAvgIntensity += alignment.corrected[i];
    }
    frameAvgIntensity /= alignment.corrected.length;

    this.recentTraceSamples.push(frameAvgIntensity);
    if (this.recentTraceSamples.length > this.config.rollingWindowSize * 2) {
      this.recentTraceSamples = this.recentTraceSamples.slice(-this.config.rollingWindowSize);
    }

    const metrics = computeStreamMetrics(
      this.recentTraceSamples,
      this.config.rollingWindowSize,
      this.config.histogramBins
    );

    this.frameCount++;

    return {
      frameIndex: this.frameCount,
      timestamp,
      correctedFrame: alignment.corrected,
      motion: {
        dx: alignment.dx,
        dy: alignment.dy,
        correlationScore: alignment.correlationScore,
      },
      rois,
      metrics,
    };
  }

  public reset(): void {
    this.referenceFrame = null;
    this.frameCount = 0;
    this.recentTraceSamples = [];
  }
}
