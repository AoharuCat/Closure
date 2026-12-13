/**
 * 项目页欢迎区的时段问候（design §7.3）。纯函数：本地小时 → 时段 → i18n 键。
 * 分段：5–11 早上、12–17 下午、其余（含凌晨）晚上。
 */
export type GreetingPeriod = 'morning' | 'afternoon' | 'evening';

export function greetingPeriod(hour: number): GreetingPeriod {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 18) return 'afternoon';
  return 'evening';
}

const GREETING_KEYS: Record<GreetingPeriod, string> = {
  morning: 'projects.greetingMorning',
  afternoon: 'projects.greetingAfternoon',
  evening: 'projects.greetingEvening',
};

export function greetingKey(hour: number): string {
  return GREETING_KEYS[greetingPeriod(hour)];
}
