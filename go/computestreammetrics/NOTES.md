# Notes: computestreammetrics

This Go package calculates rolling window mean, population variance, MAD noise floor, SNR, peak-to-noise ratio, and a fixed-width histogram for numeric signal streams, matching `computeStreamMetrics` in `sdk/src/optical-stream-pipeline.ts`.

## Design decisions

1. **Trailing-window slicing without mutation**: `slice := signal[len(signal)-int(boundedWindow):]` reads the trailing window directly and copies into a separate slice before sorting so caller input order is preserved.
2. **Typed `int64` window and bin parameters with clamping**: `windowSize` and `binCount` use `int64` and clamp to at least `1` (with `boundedWindow` also capped at `len(signal)`), mirroring the original `Math.max(1, ...)` behavior without panicking on zero or negative values.
3. **Deterministic rounding and `-0` normalization**: `roundTo` rounds values to 4 or 6 decimal places via `math.Round` and converts `-0` to `0` so JSON serialization matches JavaScript's `Number(x.toFixed(...))` output on parity tests.

## Interviewer questions

1. Q: Why use median absolute deviation (MAD) scaled by 1.4826 instead of standard deviation for the noise floor?
   A: Standard deviation inflates sharply when a single transient spike appears in the window, whereas MAD ignores isolated outliers and estimates Gaussian-equivalent noise when scaled by 1.4826.
2. Q: What happens when more than half of the samples in the window are identical?
   A: The median and MAD both collapse to zero, so `noiseFloor` drops to `0` and both `snr` and `peakToNoise` guard against division by zero by returning `0`.
3. Q: Why collapse the histogram to one bin when `max - min < 1e-9`?
   A: Dividing by a zero or near-zero range would produce invalid bin widths or `NaN` indices, so returning a single bin at `min` with count equal to the window length keeps the output well-defined.
