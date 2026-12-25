import {
  BROWSER_TOOL_IDS,
  browserToolSchemas,
  type BrowserObservationResult,
  type BrowserOwner,
} from '@closure/shared-contracts/contracts/browser-research';
import type {
  ToolExecuteResponse,
  ToolHandler,
  ToolHandlerContext,
} from '../../ipc/toolHandlers/types';
import type { BrowserResearchRuntime } from '@closure/media-research/research/browser/runtime';

export {
  BROWSER_TOOL_IDS,
  browserToolSchemas,
} from '@closure/shared-contracts/contracts/browser-research';
export interface BrowserToolDependencies {
  runtime: BrowserResearchRuntime;
  /** Resolve from the registered project and governing business parent, never params. */
  resolveOwner(context: ToolHandlerContext): Promise<BrowserOwner>;
  /** Governing parent lifecycle. A single completed tool-call signal is not a session lifetime. */
  parentSignal(context: ToolHandlerContext): AbortSignal;
  /** S1/host packages first-party screenshots with original call/occurrence authority. */
  packageObservation?: (
    context: ToolHandlerContext,
    observation: BrowserObservationResult,
    response: ToolExecuteResponse,
  ) => Promise<ToolExecuteResponse>;
}

/** Register once in the HOST aggregate. This factory never exposes trusted takeover/resume. */
export function registerBrowserToolHandlers(
  handlers: Map<string, ToolHandler>,
  deps: BrowserToolDependencies,
): void {
  for (const id of BROWSER_TOOL_IDS) {
    if (handlers.has(id)) throw new Error(`browser-tool-already-registered: ${id}`);
    handlers.set(id, async (context) => {
      try {
        context.abort.throwIfAborted();
        const owner = await deps.resolveOwner(context);
        let result: BrowserObservationResult | undefined;
        if (id === 'browser_start') {
          const args = browserToolSchemas.browser_start.parse(context.params);
          result = await deps.runtime.start(owner, args, deps.parentSignal(context), context.abort);
        } else if (id === 'browser_action') {
          const args = browserToolSchemas.browser_action.parse(context.params);
          result = await deps.runtime.act(owner, args.sessionId, args.action, context.abort);
        } else if (id === 'browser_observe') {
          const args = browserToolSchemas.browser_observe.parse(context.params);
          result = await deps.runtime.observe(owner, args.sessionId, context.abort, args.options);
        } else if (id === 'browser_close') {
          const args = browserToolSchemas.browser_close.parse(context.params);
          return {
            title: id,
            output: JSON.stringify(await deps.runtime.close(owner, args.sessionId)),
          };
        } else {
          browserToolSchemas.browser_list.parse(context.params);
          return { title: id, output: JSON.stringify(deps.runtime.list(owner)) };
        }
        const response: ToolExecuteResponse = {
          title: id,
          output: JSON.stringify(result),
          metadata: {
            browser: result.session,
            webSnapshot: result.snapshot,
            visualAnalysis:
              'Requires qualified S1 image delivery; paths alone are not visual consumption',
          },
        };
        context.abort.throwIfAborted();
        return deps.packageObservation
          ? await deps.packageObservation(context, result, response)
          : response;
      } catch (error) {
        return {
          title: id,
          output: JSON.stringify({
            status: context.abort.aborted ? 'cancelled' : 'failed',
            reason: error instanceof Error ? error.message : String(error),
          }),
        };
      }
    });
  }
}
