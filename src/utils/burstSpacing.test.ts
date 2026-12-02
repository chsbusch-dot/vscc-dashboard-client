import { describe, expect, it } from 'vitest';
import { DEFAULT_BURST_STEP_SEC, respaceBurstX, samplePeriodSec } from './burstSpacing';

describe('burst spacing', () => {
    it.each([
        ['ecg', 0.002001],
        ['pleth', 0.008004],
        ['resp', 0.016008],
    ])('re-spaces a %s burst at its sample period', (channel, period) => {
        const step = samplePeriodSec(channel);
        expect(step).toBe(period);
        let last = 100;
        const xs: number[] = [];
        for (let i = 0; i < 4; i++) {
            const x = respaceBurstX(last, 100, step) as number;
            xs.push(x);
            last = x;
        }
        expect(xs[0]).toBeCloseTo(100 + period, 9);
        expect(xs[3]).toBeCloseTo(100 + 4 * period, 9);
    });

    it('falls back to 10 ms for unknown channels', () => {
        expect(samplePeriodSec('mystery')).toBe(DEFAULT_BURST_STEP_SEC);
        expect(samplePeriodSec()).toBe(0.010);
    });

    it('passes newer x through and drops old out-of-order x', () => {
        expect(respaceBurstX(100, 100.5, 0.002)).toBe(100.5);
        expect(respaceBurstX(100, 98, 0.002)).toBeNull();
    });
});
