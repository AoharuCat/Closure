import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

const shellRequire = createRequire(
  path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'shell', 'package.json'),
);
const YAML = shellRequire('yaml');

const rawYaml = readFileSync(WORKFLOW_PATH, 'utf8');
const workflow = YAML.parse(rawYaml);

test('release.yml parses cleanly, declares dual triggers, and enforces least-privilege permissions (B-3)', () => {
  assert.equal(workflow.name, 'Release');
  assert.deepEqual(workflow.on.push.tags, ['v*']);
  assert.deepEqual(
    workflow.permissions,
    { contents: 'read' },
    'Top-level permissions must be contents: read',
  );
  assert.deepEqual(
    workflow.jobs['publish-release'].permissions,
    { contents: 'write' },
    'Only publish-release may request contents: write',
  );
  for (const jobName of [
    'prepare',
    'preflight',
    'build-native-core',
    'release-windows',
    'release-windows-full',
    'release-macos',
    'release-linux',
  ]) {
    assert.equal(
      workflow.jobs[jobName].permissions,
      undefined,
      `${jobName} must inherit read-only permissions`,
    );
  }
  assert.equal(
    workflow.jobs['build-native-core'].uses,
    './.github/workflows/build-native-core.yml',
  );
  assert.equal(workflow.jobs['build-native-core'].with.include_arm64_extra, true);

  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.equal(inputs.publish_mode.default, 'draft', 'publish_mode must default to draft');
  assert.deepEqual(inputs.publish_mode.options, [
    'artifact-only',
    'draft',
    'prerelease',
    'release',
  ]);
  for (const key of [
    'version',
    'include_windows_lite',
    'include_windows_full',
    'include_macos',
    'include_linux',
    'skip_preflight',
  ]) {
    assert.ok(inputs[key], `Missing workflow_dispatch input: ${key}`);
  }
  assert.equal(inputs.allow_private_run, undefined, 'allow_private_run must be removed');
});

test('prepare regex matches set-version.mjs and no run: block raw-interpolates needs/inputs (B-6)', () => {
  const prepareText = JSON.stringify(workflow.jobs.prepare.steps);
  assert.match(
    prepareText,
    /\^\[0-9\]\+\\\\\.\[0-9\]\+\\\\\.\[0-9\]\+\(-\[0-9A-Za-z\.-\]\+\)\?\$/,
    'prepare version regex must reject 4-part versions like 0.5.1.1',
  );
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run !== 'string') continue;
      assert.doesNotMatch(
        step.run,
        /\$\{\{\s*(?:needs|inputs)\./,
        `Job "${jobName}" step "${step.name}" must pass needs/inputs via env:, not raw shell interpolation`,
      );
    }
  }
});

test('preflight runs check-sanitized.mjs and every heavy packaging job enforces --publish never and AoharuCat/Closure secrets guard', () => {
  assert.doesNotMatch(rawYaml, /--publish\s+always/);
  assert.doesNotMatch(rawYaml, /Closure-private/);
  assert.doesNotMatch(rawYaml, /allow_private_run/);
  assert.match(JSON.stringify(workflow.jobs.preflight.steps), /node scripts\/check-sanitized\.mjs/);
  for (const jobName of [
    'build-native-core',
    'release-windows',
    'release-windows-full',
    'release-macos',
    'release-linux',
    'publish-release',
  ]) {
    const cond = String(workflow.jobs[jobName].if ?? '');
    assert.match(cond, /!cancelled\(\)/, `${jobName} must gate on !cancelled()`);
    assert.match(
      cond,
      /needs\.prepare\.result\s*==\s*'success'/,
      `${jobName} must gate on needs.prepare.result == 'success'`,
    );
    assert.doesNotMatch(cond, /\balways\(\)/, `${jobName} must not use always()`);
  }
  for (const jobName of [
    'release-windows',
    'release-windows-full',
    'release-macos',
    'release-linux',
  ]) {
    const job = workflow.jobs[jobName];
    assert.deepEqual(job.needs, ['prepare', 'preflight', 'build-native-core']);
    assert.match(
      String(job.if ?? ''),
      /needs\.build-native-core\.result\s*==\s*'success'/,
      `${jobName} must gate execution on needs.build-native-core.result == 'success'`,
    );
    const stepsText = JSON.stringify(job.steps);
    assert.match(stepsText, /--publish never/);
    assert.match(stepsText, /github\.repository == 'AoharuCat\/Closure'/);
    assert.match(stepsText, /scripts\/hydrate-native-core\.mjs[\s\S]*--verify-sha256/);
  }
  assert.ok(
    workflow.jobs['publish-release'].needs.includes('build-native-core'),
    'publish-release.needs must include build-native-core',
  );
});

test('release-windows builds Portable Lite x64 and unstages x64 runtimes BEFORE Windows ARM64 build (B-4)', () => {
  const steps = workflow.jobs['release-windows'].steps;
  const idxPortable = steps.findIndex((s) => /Portable Lite/.test(s.name ?? ''));
  const idxUnstage = steps.findIndex((s) => /Unstage win32-x64/.test(s.name ?? ''));
  const idxArm64 = steps.findIndex((s) => /Windows ARM64/.test(s.name ?? ''));
  assert.ok(idxPortable >= 0 && idxUnstage >= 0 && idxArm64 >= 0);
  assert.ok(
    idxPortable < idxUnstage && idxUnstage < idxArm64,
    'Order must be: x64 Portable Lite -> --unstage -> Windows ARM64',
  );
  assert.match(steps[idxUnstage].run, /prepare-local-runtimes\.mjs --unstage/);
  assert.match(
    steps[idxUnstage].run,
    /test ! -e apps\/desktop\/client\/shell\/resources\/local-embedding/,
  );
});

test('release-windows-full uses Option A (--skip-mineru + CLOSURE_SKIP_MINERU=1), caches, and enforces < 2 GB gate (B-1)', () => {
  const fullSteps = workflow.jobs['release-windows-full'].steps;
  const fullText = JSON.stringify(fullSteps);

  assert.match(fullText, /actions\/cache@v4/);
  assert.match(fullText, /full_manifest_hash/);
  assert.match(fullText, /scripts\/fetch-full-runtime-assets\.mjs --mode full/);
  assert.match(
    fullText,
    /scripts\/prepare-local-runtimes\.mjs --stage --mode full --source.*--skip-mineru/,
  );
  assert.match(fullText, /"CLOSURE_SKIP_MINERU":"1"/);
  assert.match(fullText, /electron-builder\.full\.nopublish\.yml --win --x64 --publish never/);
  assert.match(fullText, /MAX_GITHUB_RELEASE_ASSET_BYTES/);
  assert.match(fullText, /Closure-Full-Setup-\*\.exe/);
});

test('release.yml avoids -c.* overrides with --config and all release electron-builder configs resolve & validate cleanly', async () => {
  assert.doesNotMatch(
    rawYaml,
    /-c\.publish=null/,
    'electron-builder parses -c.publish=null as string "null" and crashes looking up electron-publisher-null',
  );
  assert.doesNotMatch(
    rawYaml,
    /--config\s+\S+[\s\S]{0,160}-c\./,
    'Combining --config <file> with -c.* causes electron-builder to auto-load cwd/electron-builder.yml on top of the selected config',
  );
  assert.match(
    JSON.stringify(workflow.jobs['release-windows'].steps),
    /electron-builder\.lite\.arm64\.yml --win nsis --arm64 --publish never/,
  );
  assert.match(
    JSON.stringify(workflow.jobs['release-windows'].steps),
    /electron-builder\.portable\.lite\.yml --dir --publish never/,
  );
  assert.match(
    JSON.stringify(workflow.jobs['release-macos'].steps),
    /CSC_IDENTITY_AUTO_DISCOVERY=false[\s\S]*electron-builder\.lite\.yml --mac --publish never/,
  );

  const shellDir = path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'shell');
  const ebDir = path.dirname(shellRequire.resolve('electron-builder/package.json'));
  const ebRequire = createRequire(path.join(ebDir, 'package.json'));
  const ablDir = path.dirname(ebRequire.resolve('app-builder-lib/package.json'));
  const { getConfig, validateConfiguration } = ebRequire(
    path.join(ablDir, 'out', 'util', 'config', 'config.js'),
  );
  const { getPublishConfigs, getPublishConfigsForUpdateInfo } = ebRequire(
    path.join(ablDir, 'out', 'publish', 'PublishManager.js'),
  );

  const loadValidated = async (configFile) => {
    const cfg = await getConfig(shellDir, configFile, null);
    await validateConfiguration(cfg, { isEnabled: false, add() {} });
    const fakePackager = {
      platformSpecificBuildOptions: cfg.win,
      config: cfg,
      info: {
        config: cfg,
        appInfo: { channel: null },
        repositoryInfo: Promise.resolve({ type: 'github', user: 'AoharuCat', project: 'Closure' }),
      },
      expandMacro: (v) => v,
    };
    const nsisPublish = await getPublishConfigs(fakePackager, cfg.nsis ?? null, 1, false);
    const appUpdateBase = await getPublishConfigs(fakePackager, null, 1, false);
    const appUpdatePublish = await getPublishConfigsForUpdateInfo(fakePackager, appUpdateBase, 1);
    return { cfg, nsisPublish, appUpdatePublish };
  };

  const lite = await loadValidated('electron-builder.lite.yml');
  assert.equal(lite.cfg.win.artifactName, '${productName}-Setup-${version}.${ext}');
  assert.equal(lite.cfg.mac.artifactName, '${productName}-${version}-mac-${arch}.${ext}');
  assert.equal(lite.cfg.publish?.provider, 'github');
  assert.equal(lite.nsisPublish?.[0]?.provider, 'github');

  const portableLite = await loadValidated('electron-builder.portable.lite.yml');
  assert.equal(portableLite.cfg.directories.output, '../../../../release/portable-lite');
  assert.equal(portableLite.cfg.publish, null);
  assert.equal(portableLite.nsisPublish, null);
  assert.equal(portableLite.appUpdatePublish, null);

  const arm64Lite = await loadValidated('electron-builder.lite.arm64.yml');
  assert.equal(arm64Lite.cfg.win.artifactName, '${productName}-Setup-${version}-win-arm64.${ext}');
  assert.equal(arm64Lite.cfg.win.extraResources.length, lite.cfg.win.extraResources.length);
  assert.equal(arm64Lite.cfg.publish, null);
  assert.equal(arm64Lite.nsisPublish, null);
  assert.equal(arm64Lite.appUpdatePublish, null);

  const fullNoPub = await loadValidated('electron-builder.full.nopublish.yml');
  assert.equal(fullNoPub.cfg.win.artifactName, '${productName}-Full-Setup-${version}.${ext}');
  assert.equal(fullNoPub.cfg.publish, null);
  assert.equal(fullNoPub.nsisPublish, null);
  assert.equal(fullNoPub.appUpdatePublish, null);
});

test('publish-release uses safe find/xargs SHA256SUMS (B-10), checks latest.yml isolation, and accurate release notes', () => {
  const pubJob = workflow.jobs['publish-release'];
  const pubText = JSON.stringify(pubJob.steps);
  assert.match(pubText, /actions\/download-artifact@v4/);
  const verifyStep = pubJob.steps.find((s) => /SHA256SUMS/.test(s.name ?? ''));
  assert.ok(verifyStep?.run, 'publish-release must have SHA256SUMS step');
  assert.match(verifyStep.run, /find \. -maxdepth 1 -type f ! -name 'SHA256SUMS\.txt'/);
  assert.match(verifyStep.run, /xargs -r -d '\\n' sha256sum > SHA256SUMS\.txt/);
  assert.match(pubText, /softprops\/action-gh-release@v2/);
  assert.match(pubText, /publish_mode != 'artifact-only'/);
  assert.doesNotMatch(
    pubText,
    /离线 MinerU|MinerU ONNX weights bundled/,
    'Release notes must not advertise bundled offline MinerU under Option A',
  );
});

test('shell/package.json check:full-resources guards both CLOSURE_SKIP_MINERU=1 and local full MinerU', () => {
  const shellPkg = JSON.parse(
    readFileSync(
      path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'shell', 'package.json'),
      'utf8',
    ),
  );
  const checkCmd = shellPkg.scripts['check:full-resources'];
  assert.match(checkCmd, /CLOSURE_SKIP_MINERU/);
  assert.match(checkCmd, /resources\/local-embedding\/mineru\/python\.exe/);
  assert.match(checkCmd, /resources\/local-embedding\/mineru\/Scripts\/mineru-api\.exe/);
  assert.match(checkCmd, /unexpected partial resources\/local-embedding\/mineru/);
});

test('all local reusable workflow calls never exceed caller job effective permissions', () => {
  const RANK = { none: 0, read: 1, write: 2 };
  const LOCAL_WF_RE = /^(?:\.\/|\$\/)\.github\/workflows\/.+$/;
  const workflowsDir = path.join(REPO_ROOT, '.github', 'workflows');
  const workflowFiles = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));

  const validatePermissionsShape = (perms, label) => {
    if (perms === undefined) return;
    if (perms === 'read-all' || perms === 'write-all') return;
    assert.ok(
      perms !== null && typeof perms === 'object' && !Array.isArray(perms),
      `${label} has invalid permissions shape: ${JSON.stringify(perms)}`,
    );
    for (const [scope, level] of Object.entries(perms)) {
      assert.ok(
        typeof level === 'string' && level in RANK,
        `${label} has invalid permission "${String(level)}" for scope "${scope}"`,
      );
    }
  };

  const permLevel = (perms, scope) => {
    if (perms === 'write-all') return RANK.write;
    if (perms === 'read-all') return RANK.read;
    return RANK[perms[scope] ?? 'none'];
  };

  const assertNotElevated = (callerPerms, calleePerms, label) => {
    validatePermissionsShape(callerPerms, `${label} (caller)`);
    validatePermissionsShape(calleePerms, `${label} (callee)`);
    if (calleePerms === undefined) return;
    if (callerPerms === undefined) {
      assert.fail(
        `${label} declares explicit permissions ${JSON.stringify(calleePerms)} while caller omitted permissions`,
      );
    }
    if (calleePerms === 'write-all') {
      assert.equal(
        callerPerms,
        'write-all',
        `${label} requests write-all but caller does not grant write-all`,
      );
      return;
    }
    if (calleePerms === 'read-all') {
      assert.ok(
        callerPerms === 'read-all' || callerPerms === 'write-all',
        `${label} requests read-all but caller permissions are ${JSON.stringify(callerPerms)}`,
      );
      return;
    }
    for (const [scope, level] of Object.entries(calleePerms)) {
      const requested = RANK[level];
      const allowed = permLevel(callerPerms, scope);
      assert.ok(
        requested <= allowed,
        `${label} requests ${scope}: ${level}, exceeding caller allowance (${JSON.stringify(callerPerms)})`,
      );
    }
  };

  const workflowCache = new Map();
  const loadWorkflow = (relPath) => {
    const absPath = path.join(REPO_ROOT, relPath);
    assert.ok(existsSync(absPath), `Called reusable workflow does not exist: ${relPath}`);
    if (!workflowCache.has(absPath)) {
      workflowCache.set(absPath, YAML.parse(readFileSync(absPath, 'utf8')));
    }
    return workflowCache.get(absPath);
  };

  let callCount = 0;
  const checkCall = (callerLabel, callerPerms, usesRef, activeStack) => {
    const relPath = usesRef.slice(2);
    const calleeFile = path.basename(relPath);
    assert.ok(
      !activeStack.has(relPath),
      `Circular local workflow_call detected: ${[...activeStack, relPath].join(' -> ')}`,
    );
    const calleeWf = loadWorkflow(relPath);
    assert.ok(
      calleeWf?.on?.workflow_call !== undefined,
      `${callerLabel} calls ${calleeFile}, which does not declare on.workflow_call`,
    );
    assertNotElevated(
      callerPerms,
      calleeWf.permissions,
      `${callerLabel} -> ${calleeFile} (top-level)`,
    );
    const nextStack = new Set(activeStack);
    nextStack.add(relPath);
    for (const [calleeJobName, calleeJob] of Object.entries(calleeWf?.jobs ?? {})) {
      const effectiveCalleeJobPerms =
        calleeJob?.permissions !== undefined ? calleeJob.permissions : calleeWf.permissions;
      assertNotElevated(
        callerPerms,
        effectiveCalleeJobPerms,
        `${callerLabel} -> ${calleeFile}#${calleeJobName}`,
      );
      if (typeof calleeJob?.uses === 'string' && LOCAL_WF_RE.test(calleeJob.uses)) {
        callCount += 1;
        const nextCallerPerms =
          effectiveCalleeJobPerms !== undefined ? effectiveCalleeJobPerms : callerPerms;
        checkCall(
          `${callerLabel} -> ${calleeFile}#${calleeJobName}`,
          nextCallerPerms,
          calleeJob.uses,
          nextStack,
        );
      }
    }
  };

  for (const file of workflowFiles) {
    const relPath = `.github/workflows/${file}`;
    const callerWf = loadWorkflow(relPath);
    validatePermissionsShape(callerWf?.permissions, `${file} (top-level)`);
    for (const [jobName, job] of Object.entries(callerWf?.jobs ?? {})) {
      validatePermissionsShape(job?.permissions, `${file}#${jobName}`);
      if (typeof job?.uses !== 'string' || !LOCAL_WF_RE.test(job.uses)) continue;
      callCount += 1;
      const callerPerms = job.permissions !== undefined ? job.permissions : callerWf.permissions;
      checkCall(`${file}#${jobName}`, callerPerms, job.uses, new Set([relPath]));
    }
  }
  assert.ok(callCount >= 1, 'Expected at least one local workflow_call edge to validate');
});
