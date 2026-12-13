/**
 * 10-Locale System Tray Menu & Activity Status Labels (Closure 0.5.0+).
 *
 * Covers all 10 official LTR locales (`zh-CN`, `zh-TW`, `en-US`, `ja-JP`, `ko-KR`,
 * `es-ES`, `fr-FR`, `de-DE`, `pt-BR`, `ru-RU`) with zero hardcoded UI strings.
 */
import { resolveAppMenuLocale, type AppMenuLocale } from '../appMenu';

export interface TrayMenuLabels {
  readonly tooltip: string;
  readonly showWindow: string;
  readonly hideToTray: string;
  readonly openSettings: string;
  readonly statusPrefix: string;
  readonly statusIdle: string;
  readonly statusRunning: string;
  readonly quitApp: string;
}

export const TRAY_MENU_LABELS: Readonly<Record<AppMenuLocale, TrayMenuLabels>> = Object.freeze({
  'zh-CN': Object.freeze({
    tooltip: 'Closure',
    showWindow: '显示主窗口',
    hideToTray: '隐藏到托盘',
    openSettings: '打开设置',
    statusPrefix: '状态：',
    statusIdle: '状态：空闲',
    statusRunning: '状态：AI 创作运行中',
    quitApp: '完全退出 Closure',
  }),
  'zh-TW': Object.freeze({
    tooltip: 'Closure',
    showWindow: '顯示主視窗',
    hideToTray: '隱藏至系統匣',
    openSettings: '開啟設定',
    statusPrefix: '狀態：',
    statusIdle: '狀態：閒置',
    statusRunning: '狀態：AI 創作執行中',
    quitApp: '完全結束 Closure',
  }),
  'en-US': Object.freeze({
    tooltip: 'Closure',
    showWindow: 'Show Main Window',
    hideToTray: 'Hide to Tray',
    openSettings: 'Open Settings',
    statusPrefix: 'Status: ',
    statusIdle: 'Status: Idle',
    statusRunning: 'Status: AI Writing Running',
    quitApp: 'Quit Closure Completely',
  }),
  'ja-JP': Object.freeze({
    tooltip: 'Closure',
    showWindow: 'メインウィンドウを表示',
    hideToTray: 'トレイに格納',
    openSettings: '設定を開く',
    statusPrefix: '状態：',
    statusIdle: '状態：待機中',
    statusRunning: '状態：AI 執筆を実行中',
    quitApp: 'Closure を完全に終了',
  }),
  'ko-KR': Object.freeze({
    tooltip: 'Closure',
    showWindow: '메인 창 표시',
    hideToTray: '트레이로 숨기기',
    openSettings: '설정 열기',
    statusPrefix: '상태: ',
    statusIdle: '상태: 유휴',
    statusRunning: '상태: AI 창작 실행 중',
    quitApp: 'Closure 완전히 종료',
  }),
  'es-ES': Object.freeze({
    tooltip: 'Closure',
    showWindow: 'Mostrar ventana principal',
    hideToTray: 'Ocultar en la bandeja',
    openSettings: 'Abrir ajustes',
    statusPrefix: 'Estado: ',
    statusIdle: 'Estado: Inactivo',
    statusRunning: 'Estado: Creación IA en curso',
    quitApp: 'Salir completamente de Closure',
  }),
  'fr-FR': Object.freeze({
    tooltip: 'Closure',
    showWindow: 'Afficher la fenêtre principale',
    hideToTray: 'Masquer dans la barre',
    openSettings: 'Ouvrir les réglages',
    statusPrefix: 'État : ',
    statusIdle: 'État : Inactif',
    statusRunning: 'État : Création IA en cours',
    quitApp: 'Quitter complètement Closure',
  }),
  'de-DE': Object.freeze({
    tooltip: 'Closure',
    showWindow: 'Hauptfenster anzeigen',
    hideToTray: 'In Infobereich minimieren',
    openSettings: 'Einstellungen öffnen',
    statusPrefix: 'Status: ',
    statusIdle: 'Status: Leerlauf',
    statusRunning: 'Status: KI-Schreiben aktiv',
    quitApp: 'Closure vollständig beenden',
  }),
  'pt-BR': Object.freeze({
    tooltip: 'Closure',
    showWindow: 'Mostrar janela principal',
    hideToTray: 'Ocultar na bandeja',
    openSettings: 'Abrir configurações',
    statusPrefix: 'Status: ',
    statusIdle: 'Status: Ocioso',
    statusRunning: 'Status: Criação IA em andamento',
    quitApp: 'Sair completamente do Closure',
  }),
  'ru-RU': Object.freeze({
    tooltip: 'Closure',
    showWindow: 'Показать главное окно',
    hideToTray: 'Свернуть в трей',
    openSettings: 'Открыть настройки',
    statusPrefix: 'Статус: ',
    statusIdle: 'Статус: Ожидание',
    statusRunning: 'Статус: ИИ-генерация активна',
    quitApp: 'Полностью выйти из Closure',
  }),
});

const MAX_ACTIVITY_SUMMARY_LENGTH = 48;

export function getTrayMenuLabels(
  preferenceLocale?: string | null,
  systemLocale?: string | null,
): { readonly locale: AppMenuLocale; readonly labels: TrayMenuLabels } {
  const locale = resolveAppMenuLocale(preferenceLocale, systemLocale);
  return { locale, labels: TRAY_MENU_LABELS[locale] };
}

export function formatTrayActivityLabel(
  labels: TrayMenuLabels,
  activity: { readonly running: boolean; readonly summary?: string },
): string {
  if (!activity.running) return labels.statusIdle;
  const trimmed =
    typeof activity.summary === 'string' ? activity.summary.replace(/\s+/g, ' ').trim() : '';
  if (!trimmed) return labels.statusRunning;
  const clipped =
    trimmed.length > MAX_ACTIVITY_SUMMARY_LENGTH
      ? `${trimmed.slice(0, MAX_ACTIVITY_SUMMARY_LENGTH - 1)}…`
      : trimmed;
  return `${labels.statusPrefix}${clipped}`;
}
