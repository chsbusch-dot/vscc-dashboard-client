// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AddonPanels from './AddonPanels';

vi.mock('vscc-addons', () => ({
    default: {
        panels: [
            { id: 'boom', title: 'Boom panel', component: () => { throw new Error('panel exploded'); } },
            { id: 'fine', component: () => <span>still here</span> },
        ],
    },
}));

describe('add-on panel error boundaries', () => {
    afterEach(cleanup);

    it('keeps rendering a sibling when one panel throws', () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { container } = render(<AddonPanels />);
        const slot = container.querySelector('[data-addon-panel="boom"]');
        expect(slot?.textContent).toContain('Panel "Boom panel" failed to load');
        expect(container.querySelector('[data-addon-panel="fine"]')?.textContent).toBe('still here');
        expect(spy.mock.calls.some(c => String(c[0]).includes('"boom" crashed'))).toBe(true);
        spy.mockRestore();
    });
});
