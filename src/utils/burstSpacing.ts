/** Nominal sample period (seconds) per waveform channel, used to re-space rows that
 *  share a timestamp within one packet. */
export type BurstChannel = 'ecg' | 'pleth' | 'resp';

const SAMPLE_PERIOD_SEC: Record<BurstChannel, number> = {
    ecg: 0.002001,
    pleth: 0.008004,
    resp: 0.016008,
};

/** Fallback for channels with no known period (the former fixed 10 ms). */
export const DEFAULT_BURST_STEP_SEC = 0.010;

export function samplePeriodSec(channel?: string): number {
    return (channel && SAMPLE_PERIOD_SEC[channel as BurstChannel]) || DEFAULT_BURST_STEP_SEC;
}

/** Next x for a row whose timestamp `x` does not exceed `lastX`: one sample period after
 *  `lastX` for a same-packet burst (< 1 s behind), or null for old out-of-order data. */
export function respaceBurstX(lastX: number, x: number, stepSec: number): number | null {
    if (x > lastX) return x;
    return lastX - x < 1.0 ? lastX + stepSec : null;
}
