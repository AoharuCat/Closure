import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import { afterEach, describe, expect, it } from 'vitest';
import { type MockGitHttpServer, startMockGitHttpServer } from './helpers/mockGitHttpServer';

const AUTHOR = {
  name: 'Closure Test',
  email: 'test@closure.local',
  timestamp: 1_760_000_000,
  timezoneOffset: 0,
};

const tempDirs: string[] = [];
const servers: MockGitHttpServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createBareMirror(prefix = 'closure-git-client-'): Promise<string> {
  const gitdir = makeTempDir(prefix);
  await git.init({ fs, bare: true, gitdir, defaultBranch: 'main' });
  return gitdir;
}

async function writeCommit(params: {
  gitdir: string;
  ref: string;
  files: Record<string, string>;
  parents: string[];
  message: string;
  timestamp?: number;
}): Promise<string> {
  const entries = [];
  for (const [filePath, content] of Object.entries(params.files)) {
    const oid = await git.writeBlob({
      fs,
      gitdir: params.gitdir,
      blob: new TextEncoder().encode(content),
    });
    entries.push({ mode: '100644', path: filePath, oid, type: 'blob' as const });
  }
  const treeOid = await git.writeTree({ fs, gitdir: params.gitdir, tree: entries });
  const actor = { ...AUTHOR, timestamp: params.timestamp ?? AUTHOR.timestamp };
  const commitOid = await git.writeCommit({
    fs,
    gitdir: params.gitdir,
    commit: {
      message: params.message,
      tree: treeOid,
      parent: params.parents,
      author: actor,
      committer: actor,
    },
  });
  await git.writeRef({ fs, gitdir: params.gitdir, ref: params.ref, value: commitOid, force: true });
  return commitOid;
}

async function createServer(
  opts?: Parameters<typeof startMockGitHttpServer>[0],
): Promise<MockGitHttpServer> {
  const server = await startMockGitHttpServer(opts);
  servers.push(server);
  return server;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (tempDirs.length > 0) {
    await fs.promises.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('mockGitHttpServer (pure JS Git Smart HTTP v1 + GitHub mock)', () => {
  it('supports orphan commit push, fast-forward push, CAS rejection, and server inspection', async () => {
    const server = await createServer();
    const repoPath = 'owner/closure-vault.git';
    await server.ensureRepo(repoPath);
    const remoteUrl = server.repoUrl(repoPath);
    const branchRef = 'refs/heads/book/demo-abc12345';

    const mirrorA = await createBareMirror();
    const c1 = await writeCommit({
      gitdir: mirrorA,
      ref: branchRef,
      files: { 'project.yaml': 'title: Demo\n', 'ch01.md': 'First chapter\n' },
      parents: [],
      message: 'initial orphan commit',
    });

    const push1 = await git.push({
      fs,
      http,
      gitdir: mirrorA,
      url: remoteUrl,
      ref: branchRef,
      remoteRef: branchRef,
    });
    expect(push1.ok).toBe(true);
    expect(await server.listServerRefs(repoPath)).toMatchObject({ [branchRef]: c1 });
    const serverC1 = await server.readServerCommit(repoPath, branchRef);
    expect(serverC1.commit.parent).toEqual([]);
    const ch01Bytes = await server.readServerFileAtRef(repoPath, branchRef, 'ch01.md');
    expect(new TextDecoder().decode(ch01Bytes!)).toBe('First chapter\n');

    // Injected single-shot CAS failure
    const c2 = await writeCommit({
      gitdir: mirrorA,
      ref: branchRef,
      files: { 'project.yaml': 'title: Demo\n', 'ch01.md': 'Second revision\n' },
      parents: [c1],
      message: 'fast-forward update',
      timestamp: AUTHOR.timestamp + 60,
    });
    server.failNextPushWithCas = true;
    await expect(
      git.push({
        fs,
        http,
        gitdir: mirrorA,
        url: remoteUrl,
        ref: branchRef,
        remoteRef: branchRef,
      }),
    ).rejects.toThrow(/non-fast-forward.*injected cas conflict/i);
    expect(server.failNextPushWithCas).toBe(false);
    expect((await server.listServerRefs(repoPath))[branchRef]).toBe(c1);

    // Retry succeeds after injected CAS reset
    const push2 = await git.push({
      fs,
      http,
      gitdir: mirrorA,
      url: remoteUrl,
      ref: branchRef,
      remoteRef: branchRef,
    });
    expect(push2.ok).toBe(true);
    expect(push2.refs[branchRef]?.ok).toBe(true);
    expect((await server.listServerRefs(repoPath))[branchRef]).toBe(c2);

    // Stale diverging branch from mirrorB is rejected (non-fast-forward / CAS)
    const mirrorB = await createBareMirror();
    await writeCommit({
      gitdir: mirrorB,
      ref: branchRef,
      files: { 'ch01.md': 'Diverged content\n' },
      parents: [],
      message: 'diverged orphan',
      timestamp: AUTHOR.timestamp + 120,
    });
    await expect(
      git.push({ fs, http, gitdir: mirrorB, url: remoteUrl, ref: branchRef, remoteRef: branchRef }),
    ).rejects.toThrow();
    expect((await server.listServerRefs(repoPath))[branchRef]).toBe(c2);
  });

  it('supports annotated tag push, peeling inspection, and remote tag deletion', async () => {
    const server = await createServer();
    const repoPath = 'owner/closure-vault.git';
    await server.ensureRepo(repoPath);
    const remoteUrl = server.repoUrl(repoPath);
    const branchRef = 'refs/heads/book/demo-abc12345';
    const tagRef = 'refs/tags/backup/abc12345/20261220T050000Z-deadbeef';

    const mirror = await createBareMirror();
    const c1 = await writeCommit({
      gitdir: mirror,
      ref: branchRef,
      files: { 'note.md': 'Snapshot body\n' },
      parents: [],
      message: 'snapshot base',
    });
    await git.push({
      fs,
      http,
      gitdir: mirror,
      url: remoteUrl,
      ref: branchRef,
      remoteRef: branchRef,
    });

    await git.annotatedTag({
      fs,
      gitdir: mirror,
      ref: tagRef,
      object: c1,
      message: 'Manual backup\n---closure-snapshot-meta---\n{"trigger":"manual"}',
      tagger: AUTHOR,
    });
    const tagOid = await git.resolveRef({ fs, gitdir: mirror, ref: tagRef });
    const pushTag = await git.push({
      fs,
      http,
      gitdir: mirror,
      url: remoteUrl,
      ref: tagRef,
      remoteRef: tagRef,
    });
    expect(pushTag.ok).toBe(true);
    expect((await server.listServerRefs(repoPath))[tagRef]).toBe(tagOid);
    expect((await server.readServerCommit(repoPath, tagRef)).oid).toBe(c1);

    const delRes = await git.push({
      fs,
      http,
      gitdir: mirror,
      url: remoteUrl,
      ref: tagRef,
      remoteRef: tagRef,
      delete: true,
    });
    expect(delRes.ok).toBe(true);
    expect((await server.listServerRefs(repoPath))[tagRef]).toBeUndefined();
  });

  it('supports git.fetch with depth: 1 (shallow) and full history fetch', async () => {
    const server = await createServer();
    const repoPath = 'owner/closure-vault.git';
    await server.ensureRepo(repoPath);
    const remoteUrl = server.repoUrl(repoPath);
    const branchRef = 'refs/heads/book/history-11112222';

    const writer = await createBareMirror();
    const c1 = await writeCommit({
      gitdir: writer,
      ref: branchRef,
      files: { 'story.md': 'v1\n' },
      parents: [],
      message: 'commit 1',
    });
    const c2 = await writeCommit({
      gitdir: writer,
      ref: branchRef,
      files: { 'story.md': 'v2\n' },
      parents: [c1],
      message: 'commit 2',
      timestamp: AUTHOR.timestamp + 60,
    });
    await git.push({
      fs,
      http,
      gitdir: writer,
      url: remoteUrl,
      ref: branchRef,
      remoteRef: branchRef,
    });

    // Shallow fetch (depth: 1)
    const shallowMirror = await createBareMirror();
    const shallowRes = await git.fetch({
      fs,
      http,
      gitdir: shallowMirror,
      url: remoteUrl,
      ref: branchRef,
      remoteRef: branchRef,
      depth: 1,
      singleBranch: true,
    });
    expect(shallowRes.fetchHead).toBe(c2);
    const shallowBlob = await git.readBlob({
      fs,
      gitdir: shallowMirror,
      oid: c2,
      filepath: 'story.md',
    });
    expect(new TextDecoder().decode(shallowBlob.blob)).toBe('v2\n');
    await expect(git.readCommit({ fs, gitdir: shallowMirror, oid: c1 })).rejects.toThrow();

    // Full fetch
    const fullMirror = await createBareMirror();
    const fullRes = await git.fetch({
      fs,
      http,
      gitdir: fullMirror,
      url: remoteUrl,
      ref: branchRef,
      remoteRef: branchRef,
      singleBranch: true,
    });
    expect(fullRes.fetchHead).toBe(c2);
    const parentCommit = await git.readCommit({ fs, gitdir: fullMirror, oid: c1 });
    expect(parentCommit.commit.message.trim()).toBe('commit 1');
  });

  it('enforces Bearer/Basic auth, records requests, serves redirects, and mocks GitHub OAuth + REST API', async () => {
    const server = await createServer({
      auth: { expectedToken: 'ghp_secretToken123' },
      oauthUserLogin: 'writer-bot',
      redirects: {
        '/owner/vault': { status: 307, location: '/owner/vault.git' },
        '/evil/meta': { status: 302, location: 'http://169.254.169.254/latest/meta-data' },
      },
    });
    server.enqueueOAuthTokenResponses([
      { error: 'authorization_pending' },
      { error: 'slow_down' },
      { access_token: 'gho_mockedToken', token_type: 'bearer', scope: 'repo' },
      { error: 'expired_token' },
      { error: 'access_denied' },
    ]);

    // OAuth Device Flow does not require auth header
    const startRes = await fetch(`${server.url}/login/device/code`, { method: 'POST' });
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as Record<string, unknown>;
    expect(startJson.verification_uri).toBe('https://github.com/login/device');
    expect(typeof startJson.device_code).toBe('string');

    const pollResults = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${server.url}/login/oauth/access_token`, { method: 'POST' });
      pollResults.push(await r.json());
    }
    expect(pollResults.map((p: any) => p.error ?? p.access_token)).toEqual([
      'authorization_pending',
      'slow_down',
      'gho_mockedToken',
      'expired_token',
      'access_denied',
    ]);

    // Unauthenticated GitHub API call returns 401 with WWW-Authenticate
    const unauthRes = await fetch(`${server.url}/user`);
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('Basic');

    // Redirect responses are emitted cleanly without following
    const sameOriginRedir = await fetch(`${server.url}/owner/vault`, { redirect: 'manual' });
    expect(sameOriginRedir.status).toBe(307);
    expect(sameOriginRedir.headers.get('location')).toBe('/owner/vault.git');
    const evilRedir = await fetch(`${server.url}/evil/meta`, { redirect: 'manual' });
    expect(evilRedir.status).toBe(302);
    expect(evilRedir.headers.get('location')).toBe('http://169.254.169.254/latest/meta-data');

    // Authenticated GitHub REST API flow
    const authHeaders = {
      authorization: 'Bearer ghp_secretToken123',
      'content-type': 'application/json',
    };
    expect(await (await fetch(`${server.url}/user`, { headers: authHeaders })).json()).toEqual({
      login: 'writer-bot',
    });

    const createRes = await fetch(`${server.url}/user/repos`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'custom-book', private: true }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      full_name: string;
      private: boolean;
      clone_url: string;
    };
    expect(created).toMatchObject({ full_name: 'writer-bot/custom-book', private: true });
    expect(created.clone_url).toBe(server.repoUrl('writer-bot/custom-book'));

    // Repo visibility toggle and 404
    server.setRepoVisibility('writer-bot/custom-book', false);
    const pubRepo = (await (
      await fetch(`${server.url}/repos/writer-bot/custom-book`, { headers: authHeaders })
    ).json()) as { private: boolean };
    expect(pubRepo.private).toBe(false);
    server.setRepoVisibility('writer-bot/custom-book', 'not-found');
    expect(
      (await fetch(`${server.url}/repos/writer-bot/custom-book`, { headers: authHeaders })).status,
    ).toBe(404);

    // Basic auth also works with expectedBasic
    server.setAuth({ expectedBasic: { username: 'alice', password: 'pw' } });
    expect((await fetch(`${server.url}/user`, { headers: authHeaders })).status).toBe(401);
    const basicOk = await fetch(`${server.url}/user`, {
      headers: { authorization: `Basic ${Buffer.from('alice:pw').toString('base64')}` },
    });
    expect(basicOk.status).toBe(200);
    expect(server.receivedRequests.length).toBeGreaterThan(5);

    const rootDir = server.serverRootDir;
    await server.close();
    servers.pop();
    expect(fs.existsSync(rootDir)).toBe(false);
  });
});
