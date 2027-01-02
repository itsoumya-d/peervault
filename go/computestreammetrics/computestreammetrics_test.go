package computestreammetrics

import (
	"math"
	"testing"
)

func almostEqual(a, b, tol float64) bool {
	return math.Abs(a-b) <= tol
}

func TestSteadyRampComputesExpectedSummary(t *testing.T) {
	got := ComputeStreamMetrics([]float64{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}, 30, 10)
	if !almostEqual(got.RollingMean, 5.5, 1e-6) {
		t.Fatalf("expected rollingMean 5.5, got %v", got.RollingMean)
	}
	if !almostEqual(got.RollingVariance, 8.25, 1e-6) {
		t.Fatalf("expected rollingVariance 8.25, got %v", got.RollingVariance)
	}
	if len(got.Histogram.Counts) != 10 {
		t.Fatalf("expected 10 histogram bins, got %d", len(got.Histogram.Counts))
	}
}

func TestEmptySignalReturnsZeroedMetrics(t *testing.T) {
	got := ComputeStreamMetrics(nil, 10, 5)
	if got.RollingMean != 0 || got.RollingVariance != 0 || got.NoiseFloor != 0 || got.SNR != 0 || got.PeakToNoise != 0 {
		t.Fatalf("expected all zero summary fields, got %+v", got)
	}
	if len(got.Histogram.Bins) != 1 || got.Histogram.Bins[0] != 0 || got.Histogram.Counts[0] != 0 {
		t.Fatalf("expected single zero histogram bin, got %+v", got.Histogram)
	}
}

func TestZeroConstantSignalCollapsesHistogram(t *testing.T) {
	got := ComputeStreamMetrics([]float64{5, 5, 5, 5}, 4, 6)
	if got.NoiseFloor != 0 || got.SNR != 0 || got.PeakToNoise != 0 {
		t.Fatalf("expected zero noiseFloor/SNR/peakToNoise, got %+v", got)
	}
	if len(got.Histogram.Bins) != 1 || got.Histogram.Bins[0] != 5 || got.Histogram.Counts[0] != 4 {
		t.Fatalf("expected collapsed histogram [5]:[4], got %+v", got.Histogram)
	}
}

func TestNegativeSignalAndClampedWindowBinCount(t *testing.T) {
	got := ComputeStreamMetrics([]float64{-10, -4, -7, -2}, -3, -2)
	if !almostEqual(got.RollingMean, -2, 1e-6) {
		t.Fatalf("expected trailing window size 1 mean -2, got %v", got.RollingMean)
	}
	if len(got.Histogram.Bins) != 1 || got.Histogram.Counts[0] != 1 {
		t.Fatalf("expected single bin with count 1, got %+v", got.Histogram)
	}
}

func TestLimitWindowClampsToSignalLength(t *testing.T) {
	got := ComputeStreamMetrics([]float64{2, 4, 6, 8}, 1000, 2)
	if !almostEqual(got.RollingMean, 5, 1e-6) {
		t.Fatalf("expected mean 5 across full slice, got %v", got.RollingMean)
	}
	if got.Histogram.Counts[0] != 2 || got.Histogram.Counts[1] != 2 {
		t.Fatalf("expected histogram counts [2 2], got %v", got.Histogram.Counts)
	}
}

func TestDuplicateSkewedValuesProduceZeroNoiseFloor(t *testing.T) {
	got := ComputeStreamMetrics([]float64{4, 4, 4, 4, 4, 20}, 6, 4)
	if got.NoiseFloor != 0 || got.SNR != 0 || got.PeakToNoise != 0 {
		t.Fatalf("expected zero MAD noise floor on majority-duplicate signal, got %+v", got)
	}
	if got.Histogram.Max != 20 || got.Histogram.Min != 4 {
		t.Fatalf("expected min=4 max=20, got %+v", got.Histogram)
	}
}

func TestSpikeOutlierKeepsRobustMadNoiseFloor(t *testing.T) {
	got := ComputeStreamMetrics([]float64{2, 2.2, 1.9, 2.1, 2.3, 2.0, 15.0, 2.1}, 8, 5)
	if got.NoiseFloor <= 0 || got.NoiseFloor >= 1.0 {
		t.Fatalf("expected robust small noise floor, got %v", got.NoiseFloor)
	}
	if got.PeakToNoise <= got.SNR {
		t.Fatalf("expected peakToNoise (%v) > snr (%v)", got.PeakToNoise, got.SNR)
	}
}
