// Runs the original `computeStreamMetrics` of this repo and writes fixtures/computestreammetrics.json.
// The Go core in go/computestreammetrics must give the same answer for every case.
import { mkdirSync, writeFileSync } from "node:fs";
import * as original from "../sdk/src/optical-stream-pipeline.ts";

const computeStreamMetrics = original.computeStreamMetrics ?? original.default?.computeStreamMetrics;

// Each case: ["short_name", [first argument, second argument, ...]].
const CASES = [
  ["steady_ramp_default", [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]],
  ["oscillating_window_six", [[10, 14, 11, 16, 12, 18, 13, 19, 14, 20], 6, 4]],
  ["spike_outlier_mad_robust", [[2, 2.2, 1.9, 2.1, 2.3, 2.0, 15.0, 2.1], 8, 5]],
  ["odd_length_small_window", [[3.5, 1.2, 7.8, 4.4, 2.9], 3, 3]],
  ["high_precision_decimals", [[0.12345, 0.23456, 0.34567, 0.45678, 0.56789], 5, 5]],
  ["large_amplitude_wide_bins", [[100, 250, 180, 420, 310, 500, 290, 360], 8, 6]],
  ["empty_signal", [[], 10, 5]],
  ["zero_constant_signal", [[5, 5, 5, 5, 5], 5, 4]],
  ["zero_bin_count", [[1, 3, 5, 7], 4, 0]],
  ["limit_window_exceeds_length", [[2, 4, 6, 8], 1000, 2]],
  ["limit_window_one", [[10, 20, 30, 40], 1, 5]],
  ["negative_signal_values", [[-10, -4, -7, -2, -9, -1], 6, 3]],
  ["negative_window_and_bins", [[1, 5, 2, 8, 3], -5, -2]],
  ["duplicate_skewed_mad_zero", [[4, 4, 4, 4, 4, 20], 6, 4]],
  ["invalid_null_signal", [null, 10, 4]],
];

// Calls the original function with the arguments of one case.
function call(args) {
  return computeStreamMetrics(...args);
}

const cases = CASES.map(([name, args]) => {
  const given = JSON.parse(JSON.stringify(args));
  try {
    return { name, args: given, expected: call(args) ?? null };
  } catch (error) {
    return { name, args: given, error: error.name };
  }
});
const data = { unit: "computestreammetrics", source: "sdk/src/optical-stream-pipeline.ts:computeStreamMetrics", cases };
mkdirSync(new URL("../fixtures/", import.meta.url), { recursive: true });
writeFileSync(new URL("../fixtures/computestreammetrics.json", import.meta.url), JSON.stringify(data, null, 2) + "\n");
process.stdout.write(`${cases.length} cases written to fixtures/computestreammetrics.json\n`);
