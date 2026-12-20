import type {
  DomainActionRegistrar,
  DomainActionRegistrarDefaults,
} from '../security/domainAction';
import {
  registerChapterProvenanceIpc,
  type RegisterChapterProvenanceIpcOptions,
} from './chapterProvenanceIpc';
import {
  registerModelCapabilityProbeIpc,
  type RegisterModelCapabilityProbeIpcOptions,
} from './modelCapabilityProbeIpc';
import { registerSettingNamingIpc, type RegisterSettingNamingIpcOptions } from './settingNamingIpc';
import {
  registerUsageDrilldownIpc,
  type RegisterUsageDrilldownIpcOptions,
} from './usageDrilldownIpc';
import {
  registerWritingRulesDryRunIpc,
  type RegisterWritingRulesDryRunIpcOptions,
} from './writingRulesDryRunIpc';

export interface Register05xIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly chapterProvenance?: RegisterChapterProvenanceIpcOptions['deps'];
  readonly settingNaming?: RegisterSettingNamingIpcOptions['deps'];
  readonly usageDrilldown?: RegisterUsageDrilldownIpcOptions['deps'];
  readonly modelCapabilityProbe?: RegisterModelCapabilityProbeIpcOptions['deps'];
  readonly writingRulesDryRun?: RegisterWritingRulesDryRunIpcOptions['deps'];
}

export interface Registered05xIpc {
  readonly chapterProvenance: DomainActionRegistrar;
  readonly settingNaming: DomainActionRegistrar;
  readonly usageDrilldown: DomainActionRegistrar;
  readonly modelCapabilityProbe: DomainActionRegistrar;
  readonly writingRulesDryRun: DomainActionRegistrar;
}

/** Register all 5 Wave-0 0.5.X domain IPC modules (7 channels total, zero raw ipcMain.handle). */
export function register05xIpc(options: Register05xIpcOptions = {}): Registered05xIpc {
  const { registrarDefaults } = options;
  return {
    chapterProvenance: registerChapterProvenanceIpc({
      registrarDefaults,
      deps: options.chapterProvenance,
    }),
    settingNaming: registerSettingNamingIpc({
      registrarDefaults,
      deps: options.settingNaming,
    }),
    usageDrilldown: registerUsageDrilldownIpc({
      registrarDefaults,
      deps: options.usageDrilldown,
    }),
    modelCapabilityProbe: registerModelCapabilityProbeIpc({
      registrarDefaults,
      deps: options.modelCapabilityProbe,
    }),
    writingRulesDryRun: registerWritingRulesDryRunIpc({
      registrarDefaults,
      deps: options.writingRulesDryRun,
    }),
  };
}
