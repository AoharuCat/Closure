import type {
  PiNativeEnhancedAuthorAction,
  PiNativeEnhancedGoalControl,
} from '@closure/shared-contracts';
import { nativeDecisionIdentity } from './nativeDecisionIdentity';

type Control = Omit<PiNativeEnhancedGoalControl, 'authorAction'>;
const issued = new WeakMap<
  PiNativeEnhancedAuthorAction,
  { kind: 'continue' | 'cancel'; identity: string }
>();
/** Call only from the existing watched-project author IPC handler. This does not
 * grant a model tool approval or bypass the operation's current native authority. */
export function captureNativeEnhancedAuthorAction(
  kind: 'continue' | 'cancel',
  control: Control,
): PiNativeEnhancedAuthorAction {
  const token: PiNativeEnhancedAuthorAction = Object.freeze({
    kind: 'native-enhanced-author-action',
  });
  issued.set(token, { kind, identity: nativeDecisionIdentity(control) });
  return token;
}
export function assertNativeEnhancedAuthorAction(
  kind: 'continue' | 'cancel',
  input: PiNativeEnhancedGoalControl,
): void {
  const { authorAction, ...control } = input;
  const grant = issued.get(authorAction);
  if (!grant || grant.kind !== kind || grant.identity !== nativeDecisionIdentity(control))
    throw new Error('native-enhanced-author-action-untrusted');
}
