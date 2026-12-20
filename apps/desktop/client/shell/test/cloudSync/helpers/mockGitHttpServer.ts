import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import git, { type ReadCommitResult } from 'isomorphic-git';

const ZERO = '0000000000000000000000000000000000000000';
const FLUSH = Buffer.from('0000');
const OID_RE = /^[a-f0-9]{40}$/i;
const mkSet = () => new Set<string>();
const CAPS = {
  'git-receive-pack': 'report-status delete-refs side-band-64k ofs-delta agent=closure-mock/1.0',
  'git-upload-pack':
    'multi_ack_detailed side-band-64k shallow ofs-delta no-progress agent=closure-mock/1.0',
} as const;

export interface MockGitAuthConfig {
  expectedToken?: string;
  expectedBasic?: { username: string; password: string };
}
export interface MockRedirectRule {
  status: 301 | 302 | 303 | 307 | 308;
  location: string;
}
export interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  headers: Record<string, string | string[] | undefined>;
  timestamp: number;
}
type OAuthErr = 'authorization_pending' | 'slow_down' | 'expired_token' | 'access_denied';
export type MockOAuthTokenResponse =
  | { error: OAuthErr; error_description?: string }
  | { access_token: string; token_type?: string; scope?: string };
export interface MockGitHttpServerOptions {
  auth?: MockGitAuthConfig | null;
  redirects?: Record<string, MockRedirectRule>;
  oauthUserLogin?: string;
  oauthVerificationUri?: string;
  oauthIntervalSec?: number;
  oauthExpiresInSec?: number;
  onRequest?: (req: RecordedRequest) => void;
}
export interface MockGitHttpServer {
  readonly url: string;
  readonly port: number;
  readonly serverRootDir: string;
  readonly receivedRequests: RecordedRequest[];
  failNextPushWithCas: boolean;
  repoUrl(repoPath: string): string;
  ensureRepo(repoPath: string): Promise<string>;
  getRepoGitdir(repoPath: string): string;
  listServerRefs(repoPath: string): Promise<Record<string, string>>;
  readServerFileAtRef(repoPath: string, ref: string, filePath: string): Promise<Uint8Array | null>;
  readServerCommit(repoPath: string, ref: string): Promise<ReadCommitResult>;
  setRepoVisibility(repoPath: string, visibility: boolean | 'not-found'): void;
  setAuth(auth: MockGitAuthConfig | null): void;
  setRedirect(fromPath: string, rule: MockRedirectRule | null): void;
  enqueueOAuthTokenResponses(responses: MockOAuthTokenResponse[]): void;
  setOAuthUserLogin(login: string): void;
  clearReceivedRequests(): void;
  close(): Promise<void>;
}

const normPath = (raw: string) => `/${raw.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')}`;
const normRepo = (raw: string) => {
  const parts = normPath(raw).slice(1).split('/').filter(Boolean);
  if (parts.length !== 2 || raw.includes('..') || raw.includes('\0'))
    throw new Error(`Bad repo: ${raw}`);
  return `${parts[0]}/${parts[1]!.replace(/\.git$/i, '')}`;
};
const pkt = (d: Buffer | string) => {
  const b = Buffer.isBuffer(d) ? d : Buffer.from(d);
  return Buffer.concat([Buffer.from((b.byteLength + 4).toString(16).padStart(4, '0')), b]);
};
const sb1 = (d: Buffer) => pkt(Buffer.concat([Buffer.from([1]), d]));
const eq = (a: string, b: string) =>
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const send = (res: ServerResponse, status: number, body: Buffer | string, type = 'text/plain') => {
  const b = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-cache',
    'content-length': b.byteLength,
  });
  res.end(b);
};
const sendJson = (res: ServerResponse, status: number, body: unknown) =>
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8');
const readBody = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
};

function parsePkt(buf: Buffer): { lines: Buffer[]; rest: Buffer } {
  const lines: Buffer[] = [];
  for (let off = 0; off + 4 <= buf.byteLength; ) {
    const len = Number.parseInt(buf.subarray(off, off + 4).toString('ascii'), 16);
    if (!Number.isFinite(len) || (len && len < 4) || off + len > buf.byteLength) break;
    if (len === 0) return { lines, rest: buf.subarray(off + 4) };
    lines.push(buf.subarray(off + 4, off + len));
    off += len;
  }
  return { lines, rest: buf.subarray(buf.byteLength) };
}

function checkAuth(req: IncomingMessage, auth: MockGitAuthConfig | null): boolean {
  if (!auth || (!auth.expectedToken && !auth.expectedBasic)) return true;
  const h = req.headers.authorization ?? '';
  const tok = auth.expectedToken;
  if (h.startsWith('Bearer ')) return Boolean(tok && eq(h.slice(7).trim(), tok));
  if (!h.startsWith('Basic ')) return false;
  const dec = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8');
  const sep = dec.indexOf(':');
  if (sep < 0) return false;
  const [u, p] = [dec.slice(0, sep), dec.slice(sep + 1)];
  const b = auth.expectedBasic;
  return Boolean(
    (b && eq(u, b.username) && eq(p, b.password)) || (tok && (eq(p, tok) || (!p && eq(u, tok)))),
  );
}

async function listBareRefs(gitdir: string): Promise<Record<string, string>> {
  const refs: Record<string, string> = {};
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const [full, name] = [path.join(dir, e.name), `${prefix}/${e.name}`];
      if (e.isDirectory()) await walk(full, name);
      else if (e.isFile() && !e.name.endsWith('.lock')) {
        const val = (await fs.promises.readFile(full, 'utf8')).trim();
        if (OID_RE.test(val)) refs[name] = val.toLowerCase();
      }
    }
  };
  await walk(path.join(gitdir, 'refs'), 'refs');
  const packed = path.join(gitdir, 'packed-refs');
  if (fs.existsSync(packed))
    for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
      const [oid, ref] = line.trim().split(/\s+/);
      if (line && !'#^'.includes(line[0]!) && oid && ref) refs[ref] ??= oid.toLowerCase();
    }
  return Object.fromEntries(Object.entries(refs).sort(([a], [b]) => a.localeCompare(b)));
}

async function peelCommit(gitdir: string, oid: string): Promise<string> {
  let cur = oid;
  for (let i = 0; i < 8; i += 1) {
    if ((await git.readObject({ fs, gitdir, oid: cur })).type !== 'tag') break;
    cur = (await git.readTag({ fs, gitdir, oid: cur })).tag.object;
  }
  return cur;
}

async function collectTree(gitdir: string, oid: string, out: Set<string>, skip: Set<string>) {
  if (out.has(oid) || skip.has(oid)) return;
  out.add(oid);
  for (const e of (await git.readTree({ fs, gitdir, oid })).tree) {
    if (e.type === 'tree') await collectTree(gitdir, e.oid, out, skip);
    else if (e.type === 'blob' && !skip.has(e.oid)) out.add(e.oid);
  }
}

async function handleInfoRefs(res: ServerResponse, gitdir: string, svc: string) {
  if (!(svc in CAPS)) return send(res, 403, `Unsupported service: ${svc}`);
  const service = svc as keyof typeof CAPS;
  const refs = await listBareRefs(gitdir);
  const entries = Object.entries(refs);
  const chunks: Buffer[] = [pkt(`# service=${service}\n`), FLUSH];
  if (!entries.length) chunks.push(pkt(`${ZERO} capabilities^{}\0${CAPS[service]}\n`));
  else {
    const headFile = path.join(gitdir, 'HEAD');
    const raw = fs.existsSync(headFile) ? fs.readFileSync(headFile, 'utf8').trim() : '';
    const t = raw.startsWith('ref: ') ? raw.slice(5).trim() : '';
    const head = refs[t]
      ? t
      : (entries.find(([r]) => r.startsWith('refs/heads/'))?.[0] ?? entries[0]![0]);
    chunks.push(pkt(`${entries[0]![1]} ${entries[0]![0]}\0${CAPS[service]} symref=HEAD:${head}\n`));
    for (const [name, oid] of entries.slice(1)) {
      chunks.push(pkt(`${oid} ${name}\n`));
      const obj = name.startsWith('refs/tags/')
        ? await git.readObject({ fs, gitdir, oid }).catch(() => null)
        : null;
      if (obj?.type === 'tag') chunks.push(pkt(`${await peelCommit(gitdir, oid)} ${name}^{}\n`));
    }
  }
  send(res, 200, Buffer.concat([...chunks, FLUSH]), `application/x-${service}-advertisement`);
}

async function handleReceivePack(
  req: IncomingMessage,
  res: ServerResponse,
  gitdir: string,
  takeCas: () => boolean,
) {
  const { lines, rest } = parsePkt(await readBody(req));
  const cmds: Array<[string, string, string]> = [];
  let caps = new Set<string>();
  lines.forEach((line, i) => {
    const raw = line.toString('utf8').replace(/\n$/, '');
    const [cmdStr, capStr] = i === 0 && raw.includes('\0') ? raw.split('\0') : [raw, ''];
    if (capStr) caps = new Set(capStr.trim().split(/\s+/).filter(Boolean));
    const [o, n, r] = (cmdStr ?? '').trim().split(/\s+/);
    if (o && n && r) cmds.push([o.toLowerCase(), n.toLowerCase(), r]);
  });
  const cas = takeCas();
  let unpackErr = '';
  if (!cas && rest.byteLength >= 32 && rest.subarray(0, 4).toString() === 'PACK') {
    try {
      const packName = `pack-${createHash('sha1').update(rest).digest('hex')}.pack`;
      fs.mkdirSync(path.join(gitdir, 'objects', 'pack'), { recursive: true });
      fs.writeFileSync(path.join(gitdir, 'objects', 'pack', packName), rest);
      await git.indexPack({ fs, dir: gitdir, gitdir, filepath: `objects/pack/${packName}` });
    } catch (e) {
      unpackErr = e instanceof Error ? e.message : String(e);
    }
  }
  const refs = await listBareRefs(gitdir);
  const report = [pkt(unpackErr ? `unpack ${unpackErr}\n` : 'unpack ok\n')];
  for (const [oldoid, newoid, ref] of cmds) {
    let status = `ok ${ref}\n`;
    if (unpackErr) status = `ng ${ref} unpack failed\n`;
    else if (cas) status = `ng ${ref} non-fast-forward (injected cas conflict)\n`;
    else if ((refs[ref] ?? ZERO) !== oldoid) status = `ng ${ref} non-fast-forward (stale ref)\n`;
    else if (newoid === ZERO) await git.deleteRef({ fs, gitdir, ref }).catch(() => undefined);
    else if (oldoid !== ZERO && ref.startsWith('refs/tags/')) status = `ng ${ref} tag-exists\n`;
    else if (
      oldoid !== ZERO &&
      !(await git
        .isDescendent({ fs, gitdir, oid: newoid, ancestor: oldoid, depth: -1 })
        .catch(() => false))
    )
      status = `ng ${ref} non-fast-forward\n`;
    else await git.writeRef({ fs, gitdir, ref, value: newoid, force: true });
    report.push(pkt(status));
  }
  const payload = Buffer.concat([...report, FLUSH]);
  const out = caps.has('side-band-64k') ? Buffer.concat([sb1(payload), FLUSH]) : payload;
  send(res, 200, out, 'application/x-git-receive-pack-result');
}

async function handleUploadPack(req: IncomingMessage, res: ServerResponse, gitdir: string) {
  const p1 = parsePkt(await readBody(req));
  const p2 = parsePkt(p1.rest);
  const wants: string[] = [];
  const [haves, cShal, known, out, shal] = [mkSet(), mkSet(), mkSet(), mkSet(), mkSet()];
  const seen = new Map<string, number>();
  let depth: number | null = null;
  for (const buf of [...p1.lines, ...p2.lines]) {
    const [v, a = ''] = buf.toString('utf8').trim().split(/\s+/);
    if (v === 'want' && OID_RE.test(a)) wants.push(a.toLowerCase());
    else if (v === 'have' && OID_RE.test(a)) haves.add(a.toLowerCase());
    else if (v === 'shallow' && OID_RE.test(a)) cShal.add(a.toLowerCase());
    else if (v === 'deepen' && Number(a) > 0) depth = Number.parseInt(a, 10);
  }
  for (const h of haves) {
    const obj = await git.readObject({ fs, gitdir, oid: h }).catch(() => null);
    if (obj?.type === 'commit')
      await collectTree(
        gitdir,
        (await git.readCommit({ fs, gitdir, oid: h })).commit.tree,
        known,
        new Set(),
      );
    else if (obj) known.add(h);
  }
  const walk = async (oid: string, d: number): Promise<void> => {
    if (haves.has(oid) || (seen.get(oid) ?? Infinity) <= d) return;
    seen.set(oid, d);
    out.add(oid);
    const { commit } = await git.readCommit({ fs, gitdir, oid });
    await collectTree(gitdir, commit.tree, out, known);
    if (depth !== null && d >= depth) {
      if (commit.parent.length && !cShal.has(oid)) shal.add(oid);
    } else if (!cShal.has(oid)) for (const p of commit.parent) await walk(p, d + 1);
  };
  for (const w of wants) {
    const obj = await git.readObject({ fs, gitdir, oid: w });
    const t = obj.type === 'tag' ? (out.add(w), await peelCommit(gitdir, w)) : w;
    const to = obj.type === 'tag' ? await git.readObject({ fs, gitdir, oid: t }) : obj;
    if (to.type === 'commit') await walk(t, 1);
    else if (to.type === 'tree') await collectTree(gitdir, t, out, known);
    else out.add(t);
  }
  const pack = Buffer.from(
    (await git.packObjects({ fs, gitdir, oids: [...out], write: false })).packfile ?? [],
  );
  const chunks = [...[...shal].map((s) => pkt(`shallow ${s}\n`)), pkt('NAK\n')];
  for (let i = 0; i < pack.byteLength; i += 65_515) chunks.push(sb1(pack.subarray(i, i + 65_515)));
  send(res, 200, Buffer.concat([...chunks, FLUSH]), 'application/x-git-upload-pack-result');
}

/** Starts a pure-JS loopback Git Smart HTTP v1 + GitHub OAuth/REST mock server. */
export async function startMockGitHttpServer(
  opts: MockGitHttpServerOptions = {},
): Promise<MockGitHttpServer> {
  const serverRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-mock-git-'));
  const repos = new Map<string, string>();
  const vis = new Map<string, boolean | 'not-found'>();
  const redirects = new Map(Object.entries(opts.redirects ?? {}).map(([k, v]) => [normPath(k), v]));
  const oauthQueue: MockOAuthTokenResponse[] = [];
  const receivedRequests: RecordedRequest[] = [];
  const st = { auth: opts.auth ?? null, login: opts.oauthUserLogin ?? 'octo-writer', baseUrl: '' };
  const getRepoGitdir = (rp: string) =>
    `${path.join(serverRootDir, ...normRepo(rp).split('/'))}.git`;
  const ensureRepo = async (rp: string) => {
    const key = normRepo(rp);
    if (repos.has(key)) return repos.get(key)!;
    const gitdir = getRepoGitdir(key);
    fs.mkdirSync(gitdir, { recursive: true });
    await git.init({ fs, bare: true, gitdir, defaultBranch: 'main' });
    repos.set(key, gitdir);
    vis.set(key, vis.get(key) ?? true);
    return gitdir;
  };
  const resolveAt = async (rp: string, ref: string) => {
    const gitdir = await ensureRepo(rp);
    const refs = await listBareRefs(gitdir);
    const raw = OID_RE.test(ref)
      ? ref.toLowerCase()
      : (refs[ref] ?? refs[`refs/heads/${ref}`] ?? refs[`refs/tags/${ref}`]);
    return {
      gitdir,
      oid: await peelCommit(gitdir, raw ?? (await git.resolveRef({ fs, gitdir, ref }))),
    };
  };
  const repoJson = (k: string, priv: boolean, branch = 'main') => ({
    full_name: k,
    private: priv,
    clone_url: `${st.baseUrl}/${k}.git`,
    default_branch: branch,
    permissions: { push: true },
  });
  const takeCas = () => {
    const f = api.failNextPushWithCas;
    api.failNextPushWithCas = false;
    return f;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const [p, method] = [normPath(parsed.pathname), req.method ?? 'GET'];
      const rec = {
        method,
        pathname: p,
        search: parsed.search,
        headers: { ...req.headers },
        timestamp: Date.now(),
      };
      receivedRequests.push(rec);
      opts.onRequest?.(rec);
      const rule = redirects.get(p);
      if (rule) return void res.writeHead(rule.status, { location: rule.location }).end();
      if (method === 'POST' && p === '/login/device/code') {
        await readBody(req);
        return sendJson(res, 200, {
          device_code: `mock-dev-${randomBytes(8).toString('hex')}`,
          user_code: 'ABCD-1234',
          verification_uri: opts.oauthVerificationUri ?? 'https://github.com/login/device',
          expires_in: opts.oauthExpiresInSec ?? 900,
          interval: opts.oauthIntervalSec ?? 1,
        });
      }
      if (method === 'POST' && p === '/login/oauth/access_token') {
        await readBody(req);
        return sendJson(res, 200, oauthQueue.shift() ?? { error: 'authorization_pending' });
      }
      if (!checkAuth(req, st.auth)) {
        res.setHeader('www-authenticate', 'Basic realm="mock-git"');
        return send(res, 401, 'Unauthorized');
      }
      if (method === 'GET' && p === '/user') return sendJson(res, 200, { login: st.login });
      if (method === 'POST' && p === '/user/repos') {
        const b = JSON.parse((await readBody(req)).toString() || '{}') as Record<string, unknown>;
        if (typeof b.name !== 'string' || !b.name.trim() || typeof b.private !== 'boolean')
          return sendJson(res, 422, { message: 'name and boolean private required' });
        const key = normRepo(`${st.login}/${b.name.trim()}`);
        await ensureRepo(key);
        vis.set(key, b.private);
        const branch = typeof b.default_branch === 'string' ? b.default_branch : 'main';
        return sendJson(res, 201, repoJson(key, b.private, branch));
      }
      const apiM = p.match(/^\/repos\/([^/]+)\/([^/]+)$/);
      if (method === 'GET' && apiM) {
        const key = normRepo(`${apiM[1]}/${apiM[2]}`);
        const v = vis.get(key);
        return v === 'not-found' || (v === undefined && !repos.has(key))
          ? sendJson(res, 404, { message: 'Not Found' })
          : sendJson(res, 200, repoJson(key, v ?? true));
      }
      const gm = p.match(
        /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-receive-pack|git-upload-pack)$/,
      );
      if (gm) {
        const gitdir = repos.get(normRepo(`${gm[1]}/${gm[2]}`));
        if (!gitdir) return send(res, 404, 'Repository not found');
        if (method === 'GET' && gm[3] === 'info/refs')
          return handleInfoRefs(res, gitdir, parsed.searchParams.get('service') ?? '');
        if (method === 'POST' && gm[3] === 'git-receive-pack')
          return handleReceivePack(req, res, gitdir, takeCas);
        if (method === 'POST' && gm[3] === 'git-upload-pack')
          return handleUploadPack(req, res, gitdir);
      }
      send(res, 404, 'Not Found');
    } catch (err) {
      send(res, 500, err instanceof Error ? err.message : String(err));
    }
  });

  await new Promise<void>((res, rej) => server.once('error', rej).listen(0, '127.0.0.1', res));
  const port = (server.address() as { port: number }).port;
  st.baseUrl = `http://127.0.0.1:${port}`;
  const api: MockGitHttpServer = {
    url: st.baseUrl,
    port,
    serverRootDir,
    receivedRequests,
    failNextPushWithCas: false,
    repoUrl: (rp) => `${st.baseUrl}/${normRepo(rp)}.git`,
    ensureRepo,
    getRepoGitdir,
    listServerRefs: async (rp) => listBareRefs(await ensureRepo(rp)),
    readServerFileAtRef: async (rp, ref, fp) => {
      const { gitdir, oid } = await resolveAt(rp, ref);
      return git.readBlob({ fs, gitdir, oid, filepath: fp }).then(
        (r) => r.blob,
        () => null,
      );
    },
    readServerCommit: async (rp, ref) => {
      const { gitdir, oid } = await resolveAt(rp, ref);
      return git.readCommit({ fs, gitdir, oid });
    },
    setRepoVisibility: (rp, v) => void vis.set(normRepo(rp), v),
    setAuth: (a) => void (st.auth = a),
    setRedirect: (p, r) => void (r ? redirects.set(normPath(p), r) : redirects.delete(normPath(p))),
    enqueueOAuthTokenResponses: (rs) => void oauthQueue.push(...rs),
    setOAuthUserLogin: (l) => void (st.login = l),
    clearReceivedRequests: () => void (receivedRequests.length = 0),
    close: async () => {
      await new Promise<void>((r) => (server.closeAllConnections?.(), server.close(() => r())));
      await fs.promises.rm(serverRootDir, { recursive: true, force: true });
    },
  };
  return api;
}
