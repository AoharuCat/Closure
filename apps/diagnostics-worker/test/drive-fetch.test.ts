import { afterEach, describe, expect, it } from 'vitest';
import { CHUNK, DriveClient } from '../src/drive';
import type { Fetcher } from '../src/platform';
import { fixture } from './fixture';

let f: ReturnType<typeof fixture>;
afterEach(() => f?.close());

describe('Drive fetch runtime contract', () => {
  it('keeps the injected adapter and manual mode at both boundaries, including legitimate 308 progress', async () => {
    f = fixture();
    const requests: string[] = [];
    const fetcher: Fetcher = async (input, init = {}) => {
      expect(init.redirect).toBe('manual');
      requests.push(new URL(String(input)).pathname);
      return f.drive.fetch(input, init);
    };
    const drive = new DriveClient(f.env, fetcher),
      total = CHUNK + 4;
    await drive.assertPrivateFolder();
    const id = await drive.generateId();
    const session = await drive.createSession(id, 'synthetic.txt', 'text/plain', total);
    expect(session).toBeTruthy();
    expect(await drive.status(session!, total)).toEqual({ offset: 0, complete: false });
    expect(await drive.chunk(session!, new Uint8Array(CHUNK).fill(120), 0, total)).toEqual({
      offset: CHUNK,
      complete: false,
    });
    expect(await drive.status(session!, total)).toEqual({ offset: CHUNK, complete: false });
    expect(await drive.chunk(session!, new Uint8Array(4).fill(120), CHUNK, total)).toEqual({
      offset: total,
      complete: true,
    });
    expect(await drive.status(session!, total)).toEqual({ offset: total, complete: true });
    expect(requests.filter((path) => path === '/token')).toHaveLength(1);
  });

  it.each(['oauth_redirect', 'api_redirect', 'api_non_upload_308'])(
    'refuses %s with a fixed code and no redirect follow',
    async (boundary) => {
      f = fixture();
      let requests = 0;
      const fetcher: Fetcher = async (input, init = {}) => {
        expect(init.redirect).toBe('manual');
        requests++;
        const token = new URL(String(input)).hostname === 'oauth2.googleapis.com';
        if (token && boundary !== 'oauth_redirect') return f.drive.fetch(input, init);
        return new Response('synthetic raw response and secret sentinel', {
          status: boundary === 'api_non_upload_308' ? 308 : 302,
          headers: { location: 'https://synthetic-private.invalid/never-follow-secret' },
        });
      };
      const drive = new DriveClient(f.env, fetcher);
      await expect(drive.generateId()).rejects.toMatchObject({
        status: 503,
        code: 'drive_redirect_refused',
        message: 'drive_redirect_refused',
      });
      expect(requests).toBe(boundary === 'oauth_redirect' ? 1 : 2);
    },
  );
});
