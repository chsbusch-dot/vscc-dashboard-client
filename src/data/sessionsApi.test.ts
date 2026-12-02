import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopSession } from './sessionsApi';

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('stopSession (WOR-1035)', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('POSTs to the stop endpoint and returns the stopped session', async () => {
        const stopped = { id: 42, label: 't', started_at: 100, ended_at: 160, recording: false, keep: false };
        const fetchMock = vi.fn().mockResolvedValue(jsonResponse(stopped));
        vi.stubGlobal('fetch', fetchMock);

        await expect(stopSession(42)).resolves.toEqual(stopped);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toMatch(/\/api\/sessions\/42\/stop$/);
        expect(init.method).toBe('POST');
    });

    it('throws the backend refusal sent as HTTP 200 { ok: false }', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: false, error: 'session already stopped' })));
        await expect(stopSession(42)).rejects.toThrow('session already stopped');
    });

    it('throws on an HTTP error', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ detail: 'x' }, 500)));
        await expect(stopSession(42)).rejects.toThrow('HTTP 500');
    });
});
