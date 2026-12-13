import { OnboardingStage } from './OnboardingStage';

/**
 * Lightweight compatibility wrapper preserving `<GuideHub />` imports in `App.tsx`
 * while delegating to the v3 compact centered `OnboardingStage` (`full` / `whats-new`).
 */
export function GuideHub() {
  return <OnboardingStage />;
}

export { OnboardingStage };
export default GuideHub;
