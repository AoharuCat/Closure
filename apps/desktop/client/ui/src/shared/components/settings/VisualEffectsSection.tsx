import { Fragment, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useManagedTick } from '../../hooks/useManagedTick';
import {
  ColorRegular,
  PersonRegular,
  SlideTransitionRegular,
  SparkleRegular,
  TextEffectsRegular,
  TransparencySquareRegular,
  WindowRegular,
} from '@fluentui/react-icons';
import type {
  StreamTextEffect,
  ThemePaletteId,
  WindowMaterialPreference,
} from '@closure/shared-contracts';
import { useAppStore } from '../../store/appStore';
import { useWindowMaterialState } from '../../hooks/useWindowMaterialState';
import { withViewTransition } from '../../utils/viewTransition';
import { sanitizeWallpaperUrl } from '../../utils/wallpaperUrl';
import { resolveTheme } from '../../themes/fluentTheme';
import { Select, Switch, ToggleButton } from '../fluent';
import { SettingsCard, SettingsGroup } from './SettingsCard';
import {
  COMPOSER_BEAM_PALETTES,
  useComposerBeamStyle,
} from '../../../features/agent-panel/composer/composerBeamPalettes';
import { BorderBeamOverlay } from '../../../features/agent-panel/composer/BorderBeamOverlay';

type T = (key: string, params?: Record<string, string | number>) => string;

const PALETTES: ThemePaletteId[] = ['serene', 'sakura', 'skyline'];
const STREAM_EFFECTS: StreamTextEffect[] = ['glow', 'ink', 'stardust', 'none'];

/** 平台文案：macOS 叫「毛玻璃」，Windows 叫 Mica/Acrylic；未列入的值回落原文。 */
function materialLabel(value: WindowMaterialPreference, t: T): string {
  return t(`settings.material_${value.replace(/-/g, '_')}`);
}

/**
 * 出字特效预览：一句样例文字按 ~50ms 片段依次挂 `is-fresh`，DOM 形态与工作台流式尾轨
 * 同契约（motion.css `.agent-stream-tail[data-effect] .stream-chunk.is-fresh`），所以预览
 * 所见即对话所见。每 2.8s 重播一次；切换特效立即重播。开发态样板页复用。
 */
export function StreamEffectPreview({
  effect,
  sample,
}: {
  effect: StreamTextEffect;
  sample: string;
}) {
  const [round, setRound] = useState(0);
  useEffect(() => {
    setRound((r) => r + 1);
  }, [effect]);
  useManagedTick(2800, effect !== 'none', () => setRound((r) => r + 1));
  const chunks = Array.from(sample.matchAll(/.{1,3}/gsu), (m) => m[0]);
  const revealClass =
    effect === 'none' ? 'stream-chunk is-fresh' : 'stream-chunk closure-stream-reveal is-fresh';
  return (
    <p className="appearance-stream-preview" aria-hidden="true">
      <span key={round} className="agent-stream-tail" data-effect={effect}>
        {chunks.map((chunk, i) => {
          const delayStyle = {
            '--closure-reveal-delay': `${i * 55}ms`,
            animationDelay: `${i * 55}ms`,
          } as CSSProperties;
          const showSpark = effect === 'stardust' && (i === chunks.length - 1 || i % 3 === 1);
          return (
            <Fragment key={i}>
              <span className={revealClass} style={delayStyle}>
                {chunk}
              </span>
              {showSpark && (
                <span className="closure-stream-spark" style={delayStyle} aria-hidden="true" />
              )}
            </Fragment>
          );
        })}
      </span>
    </p>
  );
}

/**
 * 外观 · 视觉效果段（09-29 UI 美化 W1；W5 迁入设置卡片）：主题预设 / 窗口材质 / 透明效果 /
 * 动画效果 / 立绘开关（R12）/ 出字特效。直接读写 store（setter 即存快照）；材质可选项来自
 * shell 回传的平台状态，设置页不出现当前平台用不了的材质（R8.4）。`leading` 插在本组最前
 * （外观页把「主题」卡放这里，与预设同组）。
 */
export function VisualEffectsSection({ t, leading }: { t: T; leading?: ReactNode }) {
  const themePalette = useAppStore((s) => s.themePalette);
  const setThemePalette = useAppStore((s) => s.setThemePalette);
  const windowMaterial = useAppStore((s) => s.windowMaterial);
  const setWindowMaterial = useAppStore((s) => s.setWindowMaterial);
  const transparencyEffects = useAppStore((s) => s.transparencyEffects);
  const setTransparencyEffects = useAppStore((s) => s.setTransparencyEffects);
  const animationEffects = useAppStore((s) => s.animationEffects);
  const setAnimationEffects = useAppStore((s) => s.setAnimationEffects);
  const streamTextEffect = useAppStore((s) => s.streamTextEffect);
  const setStreamTextEffect = useAppStore((s) => s.setStreamTextEffect);
  const streamCursorBlink = useAppStore((s) => s.streamCursorBlink !== false);
  const setStreamCursorBlink = useAppStore((s) => s.setStreamCursorBlink);
  const typingRevealEffect = useAppStore((s) => s.typingRevealEffect !== false);
  const setTypingRevealEffect = useAppStore((s) => s.setTypingRevealEffect);
  const showPortraits = useAppStore((s) => s.showPortraits !== false);
  const setShowPortraits = useAppStore((s) => s.setShowPortraits);
  const wallpaperUrl = useAppStore((s) => s.wallpaperUrl);
  const wallpaperLoadStatus = useAppStore((s) => s.wallpaperLoadStatus);
  const wallpaperActive =
    Boolean(sanitizeWallpaperUrl(wallpaperUrl)) && wallpaperLoadStatus !== 'error';
  const [composerBeamStyle, setComposerBeamStyle] = useComposerBeamStyle();
  const material = useWindowMaterialState();
  // 色板取「该预设 × 当前亮暗」的颜色：tokens.css 的预设块是无宿主限定的属性选择器，
  // 色板元素自带 data-theme + data-palette 即在局部重算 --accent / --accent-2。
  const themePreference = useAppStore((s) => s.theme);
  const resolvedTheme = resolveTheme(
    themePreference,
    typeof window !== 'undefined' &&
      (window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false),
  );

  const materialOptions = material.options.includes(windowMaterial)
    ? material.options
    : [...material.options, windowMaterial];
  const transparencyLocked = material.systemReducedTransparency;

  const cursorBlinkTitle = t('settings.cursorBlinkTitle');
  const cursorBlinkDesc = t('settings.cursorBlinkDesc');

  return (
    <SettingsGroup
      title={t('settings.visualEffects')}
      description={t('settings.visualEffectsDesc')}
    >
      {leading}

      <SettingsCard
        icon={<ColorRegular />}
        header={t('settings.themePalette')}
        layout="stacked"
        description={t('settings.themePaletteDesc')}
        action={
          <div className="form-field-options" role="group" aria-label={t('settings.themePalette')}>
            {PALETTES.map((id) => (
              <ToggleButton
                key={id}
                checked={themePalette === id}
                className="appearance-palette-option"
                data-palette-preview={id}
                icon={
                  <span
                    className="appearance-palette-swatch"
                    data-theme={resolvedTheme}
                    data-palette={id}
                    aria-hidden="true"
                  />
                }
                onClick={() => {
                  if (id === themePalette) return;
                  withViewTransition(() => setThemePalette(id));
                }}
              >
                {t(`settings.palette_${id}`)}
              </ToggleButton>
            ))}
          </div>
        }
      />

      <SettingsCard
        icon={<WindowRegular />}
        header={t('settings.windowMaterial')}
        description={
          wallpaperActive ? (
            <>
              <span>{t('settings.windowMaterialDesc')}</span>
              <span className="form-field-hint appearance-wallpaper-material-hint">
                {t('settings.windowMaterialWallpaperHint')}
              </span>
            </>
          ) : (
            t('settings.windowMaterialDesc')
          )
        }
        disabled={!transparencyEffects || transparencyLocked}
        action={
          <Select
            className="appearance-material-select"
            value={windowMaterial}
            disabled={!transparencyEffects || transparencyLocked}
            aria-label={t('settings.windowMaterial')}
            onChange={(_, data) => setWindowMaterial(data.value as WindowMaterialPreference)}
          >
            {materialOptions.map((value) => (
              <option key={value} value={value}>
                {materialLabel(value, t)}
              </option>
            ))}
          </Select>
        }
      />

      <SettingsCard
        icon={<TransparencySquareRegular />}
        header={t('settings.transparencyEffects')}
        description={
          transparencyLocked ? (
            <span className="form-field-hint">{t('settings.transparencyLockedBySystem')}</span>
          ) : (
            t('settings.transparencyEffectsDesc')
          )
        }
        action={
          <Switch
            checked={transparencyEffects && !transparencyLocked}
            disabled={transparencyLocked}
            aria-label={t('settings.transparencyEffects')}
            onChange={(_, data) => setTransparencyEffects(data.checked)}
          />
        }
      />

      <SettingsCard
        icon={<SlideTransitionRegular />}
        header={t('settings.animationEffects')}
        description={t('settings.animationEffectsDesc')}
        action={
          <Switch
            checked={animationEffects}
            aria-label={t('settings.animationEffects')}
            onChange={(_, data) => setAnimationEffects(data.checked)}
          />
        }
      />

      <SettingsCard
        icon={<PersonRegular />}
        header={t('settings.showPortraits')}
        description={t('settings.showPortraitsDesc')}
        action={
          <Switch
            checked={showPortraits}
            aria-label={t('settings.showPortraits')}
            onChange={(_, data) => setShowPortraits(data.checked)}
          />
        }
      />

      <SettingsCard
        icon={<TextEffectsRegular />}
        header={t('settings.streamTextEffect')}
        description={t('settings.streamTextEffectDesc')}
        layout="stacked"
        action={
          <div
            className="form-field-options"
            role="group"
            aria-label={t('settings.streamTextEffect')}
          >
            {STREAM_EFFECTS.map((effect) => (
              <ToggleButton
                key={effect}
                checked={streamTextEffect === effect}
                onClick={() => setStreamTextEffect(effect)}
              >
                {t(`settings.streamEffect_${effect}`)}
              </ToggleButton>
            ))}
          </div>
        }
      >
        <StreamEffectPreview effect={streamTextEffect} sample={t('settings.streamEffectSample')} />
      </SettingsCard>

      <SettingsCard
        icon={<SparkleRegular />}
        header={t('settings.composerBeamStyle')}
        description={t('settings.composerBeamStyleDesc')}
        layout="stacked"
        action={
          <div
            className="form-field-options appearance-beam-options"
            role="group"
            aria-label={t('settings.composerBeamStyle')}
          >
            {COMPOSER_BEAM_PALETTES.map((palette) => (
              <ToggleButton
                key={palette.id}
                checked={composerBeamStyle === palette.id}
                className="appearance-palette-option appearance-beam-option"
                data-beam-option={palette.id}
                title={t(palette.descKey)}
                icon={
                  <span
                    className="appearance-beam-swatch"
                    data-beam-preview={palette.id}
                    aria-hidden="true"
                  />
                }
                onClick={() => setComposerBeamStyle(palette.id)}
              >
                {t(palette.labelKey)}
              </ToggleButton>
            ))}
          </div>
        }
      >
        <div
          className={`appearance-beam-preview-capsule closure-composer-capsule${composerBeamStyle !== 'off' ? ' is-working-glow' : ''}`}
          data-beam-preview-active={composerBeamStyle !== 'off' ? 'true' : 'false'}
          aria-hidden="true"
        >
          <BorderBeamOverlay
            active={composerBeamStyle !== 'off'}
            style={composerBeamStyle}
            radius={14}
            preview
          />
          <span className="appearance-beam-preview-text">
            {t(
              composerBeamStyle === 'off'
                ? 'settings.composerBeamPreviewOff'
                : 'settings.composerBeamPreviewRunning',
            )}
          </span>
        </div>
      </SettingsCard>

      <SettingsCard
        icon={<TextEffectsRegular />}
        header={cursorBlinkTitle}
        description={cursorBlinkDesc}
        action={
          <Switch
            checked={streamCursorBlink}
            aria-label={cursorBlinkTitle}
            onChange={(_, data) => setStreamCursorBlink?.(data.checked)}
          />
        }
      />

      <SettingsCard
        icon={<TextEffectsRegular />}
        header={t('settings.typingRevealTitle')}
        description={t('settings.typingRevealDesc')}
        disabled={!animationEffects}
        action={
          <Switch
            checked={typingRevealEffect && animationEffects}
            disabled={!animationEffects}
            aria-label={t('settings.typingRevealTitle')}
            onChange={(_, data) => setTypingRevealEffect?.(data.checked)}
          />
        }
      />
    </SettingsGroup>
  );
}
