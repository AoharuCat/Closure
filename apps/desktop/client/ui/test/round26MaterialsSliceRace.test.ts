// @vitest-environment jsdom
import { createStore, type StoreApi } from 'zustand/vanilla';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MaterialDeleteResult,
  MaterialDetail,
  MaterialProvenancePatchResult,
  MaterialReingestResult,
  MaterialSummary,
  MaterialsImportResult,
  MaterialUpdateNameResult,
} from '@closure/shared-contracts';
import {
  useMaterialsStore,
  type MaterialsImportFeedback,
  type MaterialsState as MaterialsSlice,
} from '../src/shared/store/materialsStore';
import { useAppStore } from '../src/shared/store/appStore';
import { runProjectResets } from '../src/shared/store/resetRegistry';

type TestStoreState = MaterialsSlice & {
  currentProject: { projectId?: string; path: string } | null;
  activePage: string;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSummary(overrides: Partial<MaterialSummary> = {}): MaterialSummary {
  return {
    materialId: 'mat-proj-a',
    scope: 'project',
    projectId: '00001',
    kind: 'prose',
    name: 'Novel A',
    format: 'txt',
    medium: 'other',
    tier: 'unspecified',
    author: null,
    lang: null,
    originDate: null,
    sourcePath: 'materials/novel-a.txt',
    status: 'ready',
    charCount: 1000,
    chapterCount: 4,
    chapterMethod: 'regex',
    chapterConfidence: 'high',
    scanned: false,
    nonUtf8: false,
    parseNotes: [],
    ingestedAt: '2026-11-27T00:00:00.000Z',
    ...overrides,
  };
}

function makeDetail(overrides: Partial<MaterialDetail> = {}): MaterialDetail {
  return {
    ...makeSummary(),
    derivedPath: 'materials/.derived/novel-a.md',
    sha256: 'abc123',
    sizeBytes: 2048,
    tags: [],
    notes: null,
    ...overrides,
  } as MaterialDetail;
}

function makeFeedback(name: string): MaterialsImportFeedback {
  return {
    ok: true,
    imported: [{ name, relPath: name, materialId: `mat-${name}`, outcome: 'registered' }],
    rejected: [],
    failed: [],
  };
}

function createTestStore(
  initialProject: { projectId?: string; path: string } | null = {
    projectId: '00001',
    path: '/proj/A',
  },
): StoreApi<TestStoreState> {
  runProjectResets({
    reason: 'switch',
    previousProjectPath: null,
    nextProjectPath: initialProject?.path ?? null,
  });
  useMaterialsStore.setState({ materialsScope: 'project' });
  useAppStore.setState({ currentProject: initialProject as never, activePage: 'materials' });
  const proxy: StoreApi<TestStoreState> = {
    getState: () =>
      ({
        ...useMaterialsStore.getState(),
        currentProject: useAppStore.getState().currentProject,
        activePage: useAppStore.getState().activePage,
      }) as TestStoreState,
    getInitialState: () => proxy.getState(),
    subscribe: (l) => useMaterialsStore.subscribe(l as never),
    setState: (partial) => {
      const obj = typeof partial === 'function' ? partial(proxy.getState()) : partial;
      if (obj && typeof obj === 'object') {
        const { currentProject, activePage, ...rest } = obj as Record<string, unknown>;
        const appP: Record<string, unknown> = {};
        if ('currentProject' in obj) appP.currentProject = currentProject;
        if ('activePage' in obj) appP.activePage = activePage;
        if (Object.keys(appP).length) useAppStore.setState(appP as never);
        if (Object.keys(rest).length) useMaterialsStore.setState(rest as never);
      }
    },
  };
  return proxy;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('Round 26 (P1C22) — materialsSlice projectEpoch, async write guards & seq-tracked listInFlight', () => {
  let listMaterialsSpy: ReturnType<typeof vi.fn>;
  let getMaterialSpy: ReturnType<typeof vi.fn>;
  let importMaterialsSpy: ReturnType<typeof vi.fn>;
  let deleteMaterialSpy: ReturnType<typeof vi.fn>;
  let reingestMaterialSpy: ReturnType<typeof vi.fn>;
  let updateProvenanceSpy: ReturnType<typeof vi.fn>;
  let updateNameSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    listMaterialsSpy = vi.fn(async () => []);
    getMaterialSpy = vi.fn(async () => makeDetail());
    importMaterialsSpy = vi.fn(async () => makeFeedback('default.txt'));
    deleteMaterialSpy = vi.fn(async () => ({
      ok: true,
      removedSourceFile: true,
      removedDerivedFile: true,
    }));
    reingestMaterialSpy = vi.fn(async () => ({
      ok: true,
      outcome: 'reused',
      materialId: 'mat-proj-a',
    }));
    updateProvenanceSpy = vi.fn(async () => ({ ok: true, material: makeDetail() }));
    updateNameSpy = vi.fn(async () => ({ ok: true, material: makeDetail({ name: 'Renamed' }) }));

    vi.stubGlobal('closureDesktop', {
      assets: {
        listMaterials: listMaterialsSpy,
        getMaterial: getMaterialSpy,
        importMaterials: importMaterialsSpy,
        deleteMaterial: deleteMaterialSpy,
        reingestMaterial: reingestMaterialSpy,
        updateMaterialProvenance: updateProvenanceSpy,
        updateMaterialName: updateNameSpy,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('importMaterialFiles zero-pollution across project switch, same-path reopen & catch branch', () => {
    it('does not clobber Project B import state or feedback when Project A import resolves (ok:true / ok:false)', async () => {
      const okDef = deferred<MaterialsImportResult>();
      const failDef = deferred<MaterialsImportResult>();
      importMaterialsSpy.mockReturnValueOnce(okDef.promise).mockReturnValueOnce(failDef.promise);

      const store = createTestStore({ projectId: '00001', path: '/proj/A' });
      const pendingOk = store.getState().importMaterialFiles(['C:/a1.txt', 'C:/a2.txt']);
      expect(store.getState().materialsImporting).toBe(true);
      expect(store.getState().materialsImportProgress).toEqual({ done: 0, total: 2 });

      // Switch to Project B which has its own active import & previous feedback sentinel
      runProjectResets();
      const feedbackB = makeFeedback('b-existing.txt');
      store.setState({
        currentProject: { projectId: '00002', path: '/proj/B' },
        materialsImporting: true,
        materialsImportProgress: { done: 1, total: 5 },
        materialsImportFeedback: feedbackB,
      });

      okDef.resolve(makeFeedback('a-stale.txt'));
      const resOk = await pendingOk;
      await flushMicrotasks();

      expect(resOk.ok).toBe(true);
      expect(store.getState().materialsImporting).toBe(true);
      expect(store.getState().materialsImportProgress).toEqual({ done: 1, total: 5 });
      expect(store.getState().materialsImportFeedback).toBe(feedbackB);
      expect(listMaterialsSpy).not.toHaveBeenCalled();

      // Now test ok:false return after bare project switch (without runProjectResets)
      store.setState({
        currentProject: { projectId: '00001', path: '/proj/A' },
        materialsImporting: false,
        materialsImportProgress: null,
        materialsImportFeedback: null,
      });
      const pendingFail = store.getState().importMaterialFiles(['C:/a3.txt']);
      store.setState({
        currentProject: { projectId: '00002', path: '/proj/B' },
        materialsImporting: true,
        materialsImportProgress: { done: 2, total: 4 },
        materialsImportFeedback: feedbackB,
      });

      failDef.resolve({ ok: false, error: 'io-error', message: 'disk full' });
      const resFail = await pendingFail;
      await flushMicrotasks();

      expect(resFail.ok).toBe(false);
      expect(store.getState().materialsImporting).toBe(true);
      expect(store.getState().materialsImportProgress).toEqual({ done: 2, total: 4 });
      expect(store.getState().materialsImportFeedback).toBe(feedbackB);
      expect(listMaterialsSpy).not.toHaveBeenCalled();
    });

    it('does not clobber Project B import state when Project A import rejects (catch branch)', async () => {
      const rejectDef = deferred<MaterialsImportResult>();
      importMaterialsSpy.mockReturnValueOnce(rejectDef.promise);

      const store = createTestStore({ projectId: '00001', path: '/proj/A' });
      const pending = store.getState().importMaterialFiles(['C:/a-err.txt']);
      expect(store.getState().materialsImporting).toBe(true);

      // Switch to Project B with its own in-flight import
      runProjectResets();
      store.setState({
        currentProject: { projectId: '00002', path: '/proj/B' },
        materialsImporting: true,
        materialsImportProgress: { done: 2, total: 6 },
      });

      const observed: Array<boolean> = [];
      const unsub = store.subscribe((s) => observed.push(s.materialsImporting));

      rejectDef.reject(new Error('IPC import failed in Project A'));
      await expect(pending).rejects.toThrow('IPC import failed in Project A');
      unsub();

      expect(observed).toEqual([]);
      expect(store.getState().materialsImporting).toBe(true);
      expect(store.getState().materialsImportProgress).toEqual({ done: 2, total: 6 });
      expect(listMaterialsSpy).not.toHaveBeenCalled();
    });

    it('drops stale import writes on both resolve and catch after same-path reopen (projectEpoch bump)', async () => {
      const okDef = deferred<MaterialsImportResult>();
      const errDef = deferred<MaterialsImportResult>();
      importMaterialsSpy.mockReturnValueOnce(okDef.promise).mockReturnValueOnce(errDef.promise);

      const store = createTestStore({ projectId: '00001', path: '/proj/A' });
      const pendingOk = store.getState().importMaterialFiles(['C:/reopen-1.txt']);

      // Same-path reopen: projectId and path stay identical, only runProjectResets bumps projectEpoch
      runProjectResets();
      expect(store.getState().materialsImporting).toBe(false);
      const freshFeedback = makeFeedback('fresh-epoch.txt');
      store.setState({
        materialsImporting: true,
        materialsImportProgress: { done: 0, total: 3 },
        materialsImportFeedback: freshFeedback,
      });

      okDef.resolve(makeFeedback('stale-epoch.txt'));
      await pendingOk;
      await flushMicrotasks();

      expect(store.getState().materialsImporting).toBe(true);
      expect(store.getState().materialsImportProgress).toEqual({ done: 0, total: 3 });
      expect(store.getState().materialsImportFeedback).toBe(freshFeedback);
      expect(listMaterialsSpy).not.toHaveBeenCalled();

      // Same-path reopen during global-lane import that rejects in catch
      store.setState({
        materialsScope: 'global',
        materialsImporting: false,
        materialsImportProgress: null,
      });
      const pendingErr = store.getState().importMaterialFiles(['C:/global-err.txt']);
      runProjectResets();
      store.setState({
        materialsImporting: true,
        materialsImportProgress: { done: 1, total: 2 },
      });

      errDef.reject(new Error('stale global import error'));
      await expect(pendingErr).rejects.toThrow('stale global import error');

      expect(store.getState().materialsImporting).toBe(true);
      expect(store.getState().materialsImportProgress).toEqual({ done: 1, total: 2 });
    });
  });

  describe('patchMaterialProvenance, updateMaterialName, deleteMaterialById & reingestMaterialById zero-pollution', () => {
    it('prevents Project A patchMaterialProvenance and updateMaterialName from loading Project A detail into Project B', async () => {
      const patchDef = deferred<MaterialProvenancePatchResult>();
      const nameDef = deferred<MaterialUpdateNameResult>();
      updateProvenanceSpy.mockReturnValueOnce(patchDef.promise);
      updateNameSpy.mockReturnValueOnce(nameDef.promise);

      const store = createTestStore({ projectId: '00001', path: '/proj/A' });
      const pPatch = store
        .getState()
        .patchMaterialProvenance('mat-proj-a-1', { author: 'Author A' });
      const pName = store.getState().updateMaterialName('mat-proj-a-2', 'Renamed A');

      // Switch to Project B with its own active material detail
      runProjectResets();
      const detailB = makeDetail({ materialId: 'mat-proj-b', projectId: '00002', name: 'Novel B' });
      store.setState({
        currentProject: { projectId: '00002', path: '/proj/B' },
        materialDetailId: 'mat-proj-b',
        materialDetail: detailB,
      });

      patchDef.resolve({
        ok: true,
        material: makeDetail({ materialId: 'mat-proj-a-1' }),
      } as MaterialProvenancePatchResult);
      nameDef.resolve({
        ok: true,
        material: makeDetail({ materialId: 'mat-proj-a-2', name: 'Renamed A' }),
      } as MaterialUpdateNameResult);

      const [rPatch, rName] = await Promise.all([pPatch, pName]);
      await flushMicrotasks();

      expect(rPatch.ok).toBe(true);
      expect(rName.ok).toBe(true);
      expect(getMaterialSpy).not.toHaveBeenCalled();
      expect(listMaterialsSpy).not.toHaveBeenCalled();
      expect(store.getState().materialDetailId).toBe('mat-proj-b');
      expect(store.getState().materialDetail).toBe(detailB);
    });

    it('prevents stale deleteMaterialById and reingestMaterialById from clearing detail or reloading list after switch or same-path reopen', async () => {
      const deleteDefSwitch = deferred<MaterialDeleteResult>();
      const reingestDefSwitch = deferred<MaterialReingestResult>();
      const deleteDefReopen = deferred<MaterialDeleteResult>();
      const reingestDefReopen = deferred<MaterialReingestResult>();
      const patchDefReopen = deferred<MaterialProvenancePatchResult>();
      const nameDefReopen = deferred<MaterialUpdateNameResult>();

      deleteMaterialSpy
        .mockReturnValueOnce(deleteDefSwitch.promise)
        .mockReturnValueOnce(deleteDefReopen.promise);
      reingestMaterialSpy
        .mockReturnValueOnce(reingestDefSwitch.promise)
        .mockReturnValueOnce(reingestDefReopen.promise);
      updateProvenanceSpy.mockReturnValueOnce(patchDefReopen.promise);
      updateNameSpy.mockReturnValueOnce(nameDefReopen.promise);

      const store = createTestStore({ projectId: '00001', path: '/proj/A' });
      const pDelSwitch = store.getState().deleteMaterialById('mat-shared-id');
      const pReingestSwitch = store.getState().reingestMaterialById('mat-shared-id');

      // Switch to Project B which happens to view the same materialDetailId
      runProjectResets();
      const detailB = makeDetail({
        materialId: 'mat-shared-id',
        projectId: '00002',
        name: 'B Detail',
      });
      store.setState({
        currentProject: { projectId: '00002', path: '/proj/B' },
        materialDetailId: 'mat-shared-id',
        materialDetail: detailB,
      });

      deleteDefSwitch.resolve({ ok: true, removedSourceFile: true, removedDerivedFile: true });
      reingestDefSwitch.resolve({ ok: true, outcome: 'reused', materialId: 'mat-shared-id' });
      await Promise.all([pDelSwitch, pReingestSwitch]);
      await flushMicrotasks();

      expect(store.getState().materialDetailId).toBe('mat-shared-id');
      expect(store.getState().materialDetail).toBe(detailB);
      expect(listMaterialsSpy).not.toHaveBeenCalled();

      // Same-path reopen for all 4 remaining write operations
      const pDelReopen = store.getState().deleteMaterialById('mat-shared-id');
      const pReingestReopen = store.getState().reingestMaterialById('mat-shared-id');
      const pPatchReopen = store
        .getState()
        .patchMaterialProvenance('mat-shared-id', { author: 'Stale' });
      const pNameReopen = store.getState().updateMaterialName('mat-shared-id', 'Stale Name');

      runProjectResets();
      const freshDetail = makeDetail({
        materialId: 'mat-shared-id',
        projectId: '00002',
        name: 'Fresh Reopen Detail',
      });
      store.setState({
        materialDetailId: 'mat-shared-id',
        materialDetail: freshDetail,
      });

      deleteDefReopen.resolve({ ok: true, removedSourceFile: true, removedDerivedFile: true });
      reingestDefReopen.resolve({ ok: true, outcome: 'reused', materialId: 'mat-shared-id' });
      patchDefReopen.resolve({
        ok: true,
        material: makeDetail({ materialId: 'mat-shared-id' }),
      } as MaterialProvenancePatchResult);
      nameDefReopen.resolve({
        ok: true,
        material: makeDetail({ materialId: 'mat-shared-id', name: 'Stale Name' }),
      } as MaterialUpdateNameResult);

      await Promise.all([pDelReopen, pReingestReopen, pPatchReopen, pNameReopen]);
      await flushMicrotasks();

      expect(store.getState().materialDetailId).toBe('mat-shared-id');
      expect(store.getState().materialDetail).toBe(freshDetail);
      expect(getMaterialSpy).not.toHaveBeenCalled();
      expect(listMaterialsSpy).not.toHaveBeenCalled();
    });
  });

  describe('loadMaterialsList seq-tracked listInFlight race', () => {
    it('does not let an older list request clear listInFlight belonging to a newer force=true request', async () => {
      const req1 = deferred<MaterialSummary[]>();
      const req2 = deferred<MaterialSummary[]>();
      listMaterialsSpy.mockReturnValueOnce(req1.promise).mockReturnValueOnce(req2.promise);

      const store = createTestStore({ projectId: '00001', path: '/proj/A' });

      // Req 1 (force=false) starts
      const p1 = store.getState().loadMaterialsList(false);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(1);

      // Req 2 (force=true) supersedes Req 1 for the same key 'project:00001'
      const p2 = store.getState().loadMaterialsList(true);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(2);

      // Req 1 finishes FIRST (stale) -> must NOT write state and must NOT clear listInFlight!
      req1.resolve([makeSummary({ materialId: 'mat-stale', name: 'Stale List' })]);
      await p1;

      expect(store.getState().materialsList).toEqual([]);
      expect(store.getState().materialsListLoading).toBe(true);
      expect(store.getState().materialsListLoadedFor).toBeNull();

      // While Req 2 is still in flight, a non-force loadMaterialsList(false) MUST be deduped
      await store.getState().loadMaterialsList(false);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(2);

      // Req 2 finishes -> writes fresh rows and clears listInFlight
      req2.resolve([makeSummary({ materialId: 'mat-fresh', name: 'Fresh List' })]);
      await p2;

      expect(store.getState().materialsList.map((m) => m.materialId)).toEqual(['mat-fresh']);
      expect(store.getState().materialsListLoading).toBe(false);
      expect(store.getState().materialsListLoadedFor).toBe('project:00001');
    });

    it('preserves listInFlight when older request rejects first, and clears listInFlight when newer request rejects', async () => {
      const req1 = deferred<MaterialSummary[]>();
      const req2 = deferred<MaterialSummary[]>();
      const req3 = deferred<MaterialSummary[]>();
      listMaterialsSpy
        .mockReturnValueOnce(req1.promise)
        .mockReturnValueOnce(req2.promise)
        .mockReturnValueOnce(req3.promise);

      const store = createTestStore({ projectId: '00001', path: '/proj/A' });

      const p1 = store.getState().loadMaterialsList(false);
      const p2 = store.getState().loadMaterialsList(true);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(2);

      // Req 1 rejects FIRST -> must be ignored and must keep Req 2's listInFlight intact
      req1.reject(new Error('stale req1 error'));
      await p1;
      expect(store.getState().materialsListError).toBeNull();
      expect(store.getState().materialsListLoading).toBe(true);

      // Still deduped while Req 2 is in flight
      await store.getState().loadMaterialsList(false);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(2);

      // Req 2 rejects -> sets error and clears listInFlight so subsequent non-force retry works
      req2.reject(new Error('req2 network error'));
      await p2;
      expect(store.getState().materialsListError).toBe('req2 network error');
      expect(store.getState().materialsListLoading).toBe(false);

      // Subsequent non-force loadMaterialsList(false) now starts Req 3 cleanly
      const p3 = store.getState().loadMaterialsList(false);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(3);
      req3.resolve([makeSummary({ materialId: 'mat-retry-ok' })]);
      await p3;

      expect(store.getState().materialsList.map((m) => m.materialId)).toEqual(['mat-retry-ok']);
      expect(store.getState().materialsListError).toBeNull();
    });

    it('clears listInFlight on registerProjectReset so reopened same-path project can load immediately without old settle clearing new flight', async () => {
      const oldReq = deferred<MaterialSummary[]>();
      const newReq = deferred<MaterialSummary[]>();
      listMaterialsSpy.mockReturnValueOnce(oldReq.promise).mockReturnValueOnce(newReq.promise);

      const store = createTestStore({ projectId: '00001', path: '/proj/A' });
      const pOld = store.getState().loadMaterialsList(false);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(1);

      // Same-path project reset clears listInFlight & bumps projectEpoch/listReqSeq
      runProjectResets();

      const pNew = store.getState().loadMaterialsList(false);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(2);

      // Old request settles while new request is in flight -> must not clear new listInFlight
      oldReq.resolve([makeSummary({ materialId: 'mat-old-epoch' })]);
      await pOld;

      expect(store.getState().materialsList).toEqual([]);
      expect(store.getState().materialsListLoading).toBe(true);

      // Non-force call while newReq is in flight stays deduped
      await store.getState().loadMaterialsList(false);
      expect(listMaterialsSpy).toHaveBeenCalledTimes(2);

      newReq.resolve([makeSummary({ materialId: 'mat-new-epoch' })]);
      await pNew;
      expect(store.getState().materialsList.map((m) => m.materialId)).toEqual(['mat-new-epoch']);
      expect(store.getState().materialsListLoading).toBe(false);
    });
  });
});
