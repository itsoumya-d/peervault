// Package computestreammetrics calculates rolling mean, variance, MAD noise floor, SNR, peak-to-noise ratio, and histogram metrics. The Go version of `computeStreamMetrics` in `sdk/src/optical-stream-pipeline.ts`.
package computestreammetrics

import (
	"math"
	"sort"
)

// StreamHistogram holds histogram bin edges, sample counts, and the observed min and max.
type StreamHistogram struct {
	Bins   []float64 `json:"bins"`
	Counts []int64   `json:"counts"`
	Min    float64   `json:"min"`
	Max    float64   `json:"max"`
}

// StreamSummaryMetrics holds rolling window summary statistics for a numeric signal.
type StreamSummaryMetrics struct {
	RollingMean     float64         `json:"rollingMean"`
	RollingVariance float64         `json:"rollingVariance"`
	NoiseFloor      float64         `json:"noiseFloor"`
	SNR             float64         `json:"snr"`
	PeakToNoise     float64         `json:"peakToNoise"`
	Histogram       StreamHistogram `json:"histogram"`
}

// roundTo rounds v to the given number of decimal places, normalizing -0 to 0.
func roundTo(v float64, digits int) float64 {
	scale := math.Pow10(digits)
	r := math.Round(v*scale) / scale
	if r == 0 {
		return 0
	}
	return r
}

// ComputeStreamMetrics computes rolling summary statistics and a histogram over the trailing window of signal.
func ComputeStreamMetrics(signal []float64, windowSize int64, binCount int64) StreamSummaryMetrics {
	if len(signal) == 0 {
		return StreamSummaryMetrics{
			RollingMean:     0,
			RollingVariance: 0,
			NoiseFloor:      0,
			SNR:             0,
			PeakToNoise:     0,
			Histogram: StreamHistogram{
				Bins:   []float64{0},
				Counts: []int64{0},
				Min:    0,
				Max:    0,
			},
		}
	}

	boundedWindow := int64(len(signal))
	if windowSize < boundedWindow {
		boundedWindow = windowSize
	}
	if boundedWindow < 1 {
		boundedWindow = 1
	}

	slice := signal[len(signal)-int(boundedWindow):]

	sum := 0.0
	minVal := math.Inf(1)
	maxVal := math.Inf(-1)
	for _, v := range slice {
		sum += v
		if v < minVal {
			minVal = v
		}
		if v > maxVal {
			maxVal = v
		}
	}
	n := float64(len(slice))
	mean := sum / n

	varSum := 0.0
	for _, v := range slice {
		diff := v - mean
		varSum += diff * diff
	}
	variance := varSum / n

	sorted := make([]float64, len(slice))
	copy(sorted, slice)
	sort.Float64s(sorted)

	mid := len(sorted) / 2
	var median float64
	if len(sorted)%2 != 0 {
		median = sorted[mid]
	} else {
		median = (sorted[mid-1] + sorted[mid]) / 2
	}

	deviations := make([]float64, len(sorted))
	for i, v := range sorted {
		deviations[i] = math.Abs(v - median)
	}
	sort.Float64s(deviations)

	var mad float64
	if len(deviations)%2 != 0 {
		mad = deviations[mid]
	} else {
		mad = (deviations[mid-1] + deviations[mid]) / 2
	}

	noiseFloor := roundTo(1.4826*mad, 6)

	var snr, peakToNoise float64
	if noiseFloor > 1e-9 {
		snr = roundTo(mean/noiseFloor, 4)
		peakToNoise = roundTo(maxVal/noiseFloor, 4)
	}

	actualBins := binCount
	if actualBins < 1 {
		actualBins = 1
	}

	var bins []float64
	var counts []int64
	if math.Abs(maxVal-minVal) < 1e-9 {
		bins = []float64{roundTo(minVal, 4)}
		counts = []int64{int64(len(slice))}
	} else {
		bins = make([]float64, actualBins)
		counts = make([]int64, actualBins)
		step := (maxVal - minVal) / float64(actualBins)
		for b := int64(0); b < actualBins; b++ {
			bins[b] = roundTo(minVal+float64(b)*step, 4)
		}
		for _, v := range slice {
			bIdx := int64(math.Floor((v - minVal) / step))
			if bIdx < 0 {
				bIdx = 0
			}
			if bIdx >= actualBins {
				bIdx = actualBins - 1
			}
			counts[bIdx]++
		}
	}

	return StreamSummaryMetrics{
		RollingMean:     roundTo(mean, 6),
		RollingVariance: roundTo(variance, 6),
		NoiseFloor:      noiseFloor,
		SNR:             snr,
		PeakToNoise:     peakToNoise,
		Histogram: StreamHistogram{
			Bins:   bins,
			Counts: counts,
			Min:    roundTo(minVal, 4),
			Max:    roundTo(maxVal, 4),
		},
	}
}
