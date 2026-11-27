import { describe, expect, it, vi } from 'vitest';
import { clampMinutes, createSinkholeClient } from '../background/sinkhole-client.js';

const config = { enabled: true, port: 5380, token: 'ab12' };
const reply = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });

describe('sinkhole client', () => {
  it('does nothing when disabled or without a token', async () => {
    const fetchFn = vi.fn();
    expect(await createSinkholeClient({ ...config, enabled: false }, fetchFn).status()).toEqual({ connected: false, reason: 'disabled' });
    expect(await createSinkholeClient({ ...config, token: '' }, fetchFn).status()).toEqual({ connected: false, reason: 'no-token' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('calls only 127.0.0.1 with the bearer token', async () => {
    const fetchFn = vi.fn(() => reply({ paused: false, listCount: 5 }));
    const status = await createSinkholeClient(config, fetchFn).status();
    expect(status).toEqual({ connected: true, paused: false, listCount: 5 });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:5380/status');
    expect(init.headers.Authorization).toBe('Bearer ab12');
  });

  it('posts a clamped pause', async () => {
    const fetchFn = vi.fn(() => reply({ paused: true }));
    await createSinkholeClient(config, fetchFn).pause(500);
    expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({ minutes: 60 });
    expect(clampMinutes(0)).toBe(1);
    expect(clampMinutes('x')).toBe(15);
  });

  it('reports http errors and network failures as not connected', async () => {
    expect(await createSinkholeClient(config, () => reply({}, 401)).status()).toEqual({ connected: false, reason: 'http-401' });
    expect(await createSinkholeClient(config, () => Promise.reject(new Error('down'))).status()).toEqual({ connected: false, reason: 'unreachable' });
  });
});
