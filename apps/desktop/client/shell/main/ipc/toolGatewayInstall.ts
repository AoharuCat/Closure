import {
  installGatewayServices,
  resolveDurableRunsModeFromEnv,
  resolveGatewayModeFromEnv,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  type GatewayEnvResolution,
  type GatewayShellServices,
} from '@closure/desktop-agent';
import { listRegisteredTools } from './toolExecution';
import { getLogger } from '@closure/shell-core/logger';
import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';

/**
 * B6/A4（MR-1 修复轮）fail-closed 环境旗标解包：**显式非法值不得回落缺省**——回落
 * legacy/off 等于操作者点名的管控档被静默解除（fail-open）。装配方在此抛错中止启动
 * （whenReady 序列断链 = 不注册 IPC/不开窗，进程以启动失败退出），错误面经全局
 * handler 呈报。产品缺省策略由装配方选择；本函数保留显式非法值的拒绝。
 */
export function unwrapGatewayEnvResolution<T extends string>(
  resolution: GatewayEnvResolution<T>,
  component: string,
): T {
  if (resolution.ok) return resolution.value;
  const message =
    `invalid ${resolution.flag}="${resolution.raw}" (allowed: ${resolution.allowed.join('|')}) — ` +
    'explicit invalid mode flags fail closed: gateway services not installed, startup aborted ' +
    '(unset the flag to fall back to migration defaults)';
  getLogger().error(
    { component, flag: resolution.flag, raw: resolution.raw, allowed: resolution.allowed },
    message,
  );
  throw new Error(message);
}

/**
 * MR-1 S1（ToolExecutionGateway）：gateway 的 shell 服务装配——唯一生产装配点。
 *
 * mirror installUsageMeteringProduction / installBudgetGateProduction 姿态
 * （main/index.ts whenReady 装配区调用，先于 registerAllIpc / 窗口创建——任何工具执行
 * 前完成；不落在 registerAgentIpc：13 个 vi.mock toolExecution 的既有 shell 测试会因
 * 新具名导入破 mock 工厂）：
 *   - gatewayMode / durableMode 从环境解析（ORISON_TOOL_GATEWAY=legacy|compat|enforce /
 *     CLOSURE_DURABLE_RUNS=off|record|recover，兼容旧别名，产品缺省 legacy/record；run-frozen 固化——装配
 *     一次，运行中不重读不重装）；
 *   - shellToolIds 注入 shell handler 注册表全集（compat/enforce 下 builtin 已知集
 *     从 fail-open 收紧为封闭清单成员判定——gateway/manifests.isKnownBuiltinTool 消费；
 *     未注入 = fail-open 维持旧行为，供库形态/降级路径）。
 *
 * durable 钩（recordEffectIntent / settleEffect）由 S3 durable store 落地后在同一装配点
 * 挂接。store 按项目惰性打开；record/recover 下未注册、原生加载或存储打开失败
 * 在效果前明确拒绝，不静默降级继续写入。
 *
 * 测试缝：shell/test/toolGatewayInstall.test.ts 跑真 installer 断言 agent 侧
 * getGatewayServices 状态（删装配体即红——CR-001 姿态；main/index.ts 调用行不在单测
 * 覆盖内，同 installBudgetGateProduction 既有口径）。
 */
export function installToolGatewayShellCore(): GatewayShellServices {
  const gatewayMode = unwrapGatewayEnvResolution(resolveGatewayModeFromEnv(), 'tool-gateway');
  const durableMode =
    readNamespaceEnvironment('DURABLE_RUNS') === undefined
      ? 'record'
      : unwrapGatewayEnvResolution(resolveDurableRunsModeFromEnv(), 'tool-gateway');
  const shellToolIds = listRegisteredTools();
  const services: GatewayShellServices = {
    gatewayMode,
    durableMode,
    shellToolIds,
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  };
  installGatewayServices(services);
  getLogger().info(
    { component: 'tool-gateway', gatewayMode, durableMode, shellToolCount: shellToolIds.length },
    'tool gateway shell services installed (modes frozen for this process run)',
  );
  return services;
}
