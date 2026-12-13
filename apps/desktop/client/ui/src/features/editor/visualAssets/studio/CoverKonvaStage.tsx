import { useEffect, useRef } from 'react';
import Konva from 'konva';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  type CoverAspectRatio,
  type CoverLayoutSpec,
  type CoverPlatformPreset,
  type CoverPlatformSafeAreaSpec,
  type CoverSafeAreaRect,
  type CoverTitlePosition,
  type VisualAssetRecord,
} from '@closure/shared-contracts';
import { SafeVisualImage } from './SafeVisualImage';
import type { CoverKonvaLayoutDraft } from './visualStudioDraftStore';

export type CoverFontPreset = 'xianxia' | 'modern' | 'romance';

export const COVER_STAGE_BY_RATIO: Record<
  CoverAspectRatio,
  { readonly w: number; readonly h: number }
> = {
  '3:4': { w: 278, h: 406 },
  '2:3': { w: 278, h: 406 },
  '9:16': { w: 236, h: 420 },
  '1:1': { w: 312, h: 312 },
  '16:9': { w: 360, h: 202 },
};

export const COVER_FONT_FAMILIES: Record<CoverFontPreset, string> = {
  xianxia:
    '"Noto Serif SC", "Songti SC", "Songti TC", "Hiragino Mincho ProN", "STSong", "SimSun", "Noto Serif CJK SC", "Source Han Serif SC", "WenQuanYi Zen Hei", serif',
  modern:
    '"Google Sans", "Noto Sans SC", "PingFang SC", "PingFang TC", "Hiragino Sans GB", "Heiti SC", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Micro Hei", "WenQuanYi Zen Hei", sans-serif',
  romance:
    '"Kaiti SC", "STKaiti", "Songti SC", "PingFang SC", "FangSong", "Noto Serif SC", Georgia, "Noto Serif CJK SC", "Source Han Serif SC", "WenQuanYi Zen Hei", serif',
};

export function resolveEffectiveTitleSafeZone(
  spec: CoverPlatformSafeAreaSpec,
  titlePosition: CoverTitlePosition,
): CoverSafeAreaRect {
  if (titlePosition === 'top') return spec.titleSafeZone;
  const bandHeight = Math.max(
    0.24,
    Math.min(0.34, 1 - spec.titleSafeZone.topRatio - spec.titleSafeZone.bottomRatio),
  );
  const bottomRatio = Math.min(0.42, spec.bottomOcclusionRatio + 0.02);
  const topRatio = Math.max(spec.topOcclusionRatio + 0.14, 1 - bottomRatio - bandHeight);
  return {
    topRatio,
    bottomRatio,
    leftRatio: spec.titleSafeZone.leftRatio,
    rightRatio: spec.titleSafeZone.rightRatio,
  };
}

function readToken(name: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback;
  return (
    window.getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
  );
}

export interface CoverKonvaStageProps {
  stageSize: { readonly w: number; readonly h: number };
  coverImg: HTMLImageElement | null;
  coverUrl: string | null;
  bgShielded: boolean;
  selectedBgAsset: VisualAssetRecord | null;
  selectedBgAssetId: string;
  selectedPlatform: CoverPlatformPreset;
  titlePosition: CoverTitlePosition;
  showSafeAreaOverlay: boolean;
  renderMode: CoverLayoutSpec['titleRenderMode'];
  fontPreset: CoverFontPreset;
  titleText: string;
  authorText: string;
  subtitleText: string;
  theme: string;
  konvaLayout: CoverKonvaLayoutDraft;
  onUpdateSlot: (
    slot: 'title' | 'subtitle' | 'author',
    coords: NonNullable<CoverKonvaLayoutDraft['title']>,
  ) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function CoverKonvaStage({
  stageSize,
  coverImg,
  coverUrl,
  bgShielded,
  selectedBgAsset,
  selectedBgAssetId,
  selectedPlatform,
  titlePosition,
  showSafeAreaOverlay,
  renderMode,
  fontPreset,
  titleText,
  authorText,
  subtitleText,
  theme,
  konvaLayout,
  onUpdateSlot,
  t,
}: CoverKonvaStageProps) {
  const stageHostRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage | null>(null);
  const layerRef = useRef<Konva.Layer | null>(null);
  const konvaLayoutRef = useRef(konvaLayout);
  konvaLayoutRef.current = konvaLayout;

  // Mount imperative Konva.Stage for vector cover typography (strict stage.destroy() on unmount)
  useEffect(() => {
    const container = stageHostRef.current;
    if (!container) return;

    let stage: Konva.Stage | null = null;
    try {
      stage = new Konva.Stage({ container, width: stageSize.w, height: stageSize.h });
      stageRef.current = stage;
      const layer = new Konva.Layer({ name: 'coverTypographyLayer' });
      layerRef.current = layer;
      try {
        stage.add(layer);
      } catch {
        // Headless jsdom canvas context guard
      }
    } catch {
      stageRef.current = null;
      layerRef.current = null;
    }

    return () => {
      if (stage) {
        try {
          stage.destroy();
        } catch {
          // Ignore stubbed canvas cleanup issues
        }
      }
      if (stageRef.current === stage) stageRef.current = null;
      layerRef.current = null;
    };
  }, []);

  // Re-render vector title, author, subtitle, real book cover image, gradient scrim, and safe-area guides
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const canvasW = stageSize.w;
    const canvasH = stageSize.h;

    try {
      if (stageRef.current && typeof stageRef.current.size === 'function') {
        stageRef.current.size({ width: canvasW, height: canvasH });
      }
      layer.destroyChildren();
      const activeSpec =
        BUILTIN_COVER_PLATFORM_SAFE_AREAS.find((p) => p.platform === selectedPlatform) ??
        BUILTIN_COVER_PLATFORM_SAFE_AREAS[0];
      const effectiveSafeZone = resolveEffectiveTitleSafeZone(activeSpec, titlePosition);

      const surfaceBg = readToken('--surface-container-high', '');
      const textColor = readToken('--on-surface', '');
      const mutedColor = readToken('--on-surface-variant', '');
      const safeStroke = readToken('--visual-safe-area', '');
      const safeFill = readToken('--visual-safe-area-bg', '');
      const maskStroke = readToken('--visual-mask-stroke', '');
      const maskFill = readToken('--visual-mask-fill', '');
      const directorStroke = readToken('--visual-director', '');

      layer.add(
        new Konva.Rect({
          x: 0,
          y: 0,
          width: canvasW,
          height: canvasH,
          fill: surfaceBg || undefined,
        }),
      );

      if (coverImg && coverImg.naturalWidth > 0 && coverImg.naturalHeight > 0) {
        const scale = Math.max(canvasW / coverImg.naturalWidth, canvasH / coverImg.naturalHeight);
        const drawW = coverImg.naturalWidth * scale;
        const drawH = coverImg.naturalHeight * scale;
        layer.add(
          new Konva.Image({
            image: coverImg,
            x: (canvasW - drawW) / 2,
            y: (canvasH - drawH) / 2,
            width: drawW,
            height: drawH,
          }),
        );
        if (surfaceBg) {
          const scrimHeight = canvasH * 0.56;
          layer.add(
            new Konva.Rect({
              x: 0,
              y: titlePosition === 'bottom' ? canvasH * 0.44 : 0,
              width: canvasW,
              height: scrimHeight,
              fillLinearGradientStartPoint: { x: 0, y: 0 },
              fillLinearGradientEndPoint: {
                x: 0,
                y: titlePosition === 'bottom' ? scrimHeight : canvasH * 0.52,
              },
              fillLinearGradientColorStops:
                titlePosition === 'bottom'
                  ? [0, 'transparent', 1, surfaceBg]
                  : [0, surfaceBg, 1, 'transparent'],
              opacity: 0.72,
            }),
          );
        }
      }

      if (showSafeAreaOverlay) {
        layer.add(
          new Konva.Rect({
            x: 0,
            y: 0,
            width: canvasW,
            height: canvasH * activeSpec.topOcclusionRatio,
            fill: maskFill || undefined,
            stroke: maskStroke || undefined,
            strokeWidth: 1,
            dash: [4, 3],
          }),
        );
        layer.add(
          new Konva.Rect({
            x: 0,
            y: canvasH * (1 - activeSpec.bottomOcclusionRatio),
            width: canvasW,
            height: canvasH * activeSpec.bottomOcclusionRatio,
            fill: maskFill || undefined,
            stroke: maskStroke || undefined,
            strokeWidth: 1,
            dash: [4, 3],
          }),
        );
        layer.add(
          new Konva.Rect({
            x: canvasW * effectiveSafeZone.leftRatio,
            y: canvasH * effectiveSafeZone.topRatio,
            width: canvasW * (1 - effectiveSafeZone.leftRatio - effectiveSafeZone.rightRatio),
            height: canvasH * (1 - effectiveSafeZone.topRatio - effectiveSafeZone.bottomRatio),
            fill: safeFill || undefined,
            stroke: safeStroke || undefined,
            strokeWidth: 1.5,
            dash: [6, 4],
          }),
        );
        if (activeSpec.spineCenterXRatio !== undefined) {
          const sx = canvasW * activeSpec.spineCenterXRatio;
          layer.add(
            new Konva.Line({
              points: [sx, 0, sx, canvasH],
              stroke: directorStroke || undefined,
              strokeWidth: 1,
              dash: [5, 5],
            }),
          );
        }
      }

      const fontFamily = COVER_FONT_FAMILIES[fontPreset];
      const titleInnerWidth = Math.max(120, canvasW - 44);
      const trimmedTitle = titleText.trim();
      const titleFontSize = trimmedTitle.length > 14 ? 17 : trimmedTitle.length > 8 ? 21 : 24;
      const safeTopY = canvasH * effectiveSafeZone.topRatio;
      const safeBottomY = canvasH * (1 - effectiveSafeZone.bottomRatio);
      const savedLayout = konvaLayoutRef.current;

      if (renderMode !== 'nai_v5_native_text') {
        const defaultTitleY =
          titlePosition === 'bottom'
            ? Math.max(safeTopY + 8, safeBottomY - titleFontSize * 2.35)
            : safeTopY + 12;
        const titleX = savedLayout.title
          ? savedLayout.title.xRatio * canvasW
          : (canvasW - titleInnerWidth) / 2;
        const titleY = savedLayout.title ? savedLayout.title.yRatio * canvasH : defaultTitleY;
        const titleNode = new Konva.Text({
          x: titleX,
          y: titleY,
          width: titleInnerWidth,
          text: titleText,
          fontSize: titleFontSize,
          lineHeight: 1.25,
          fontStyle: 'bold',
          fontFamily,
          align: 'center',
          fill: textColor || undefined,
          draggable: true,
        });
        titleNode.on('dragend', () => {
          onUpdateSlot('title', {
            xRatio: Math.max(0, Math.min(0.92, titleNode.x() / canvasW)),
            yRatio: Math.max(0, Math.min(0.92, titleNode.y() / canvasH)),
            widthRatio: titleInnerWidth / canvasW,
            fontSizeRatio: titleFontSize / canvasW,
            align: 'center',
          });
        });
        layer.add(titleNode);

        const estimatedLines = Math.max(
          1,
          Math.ceil((trimmedTitle.length * titleFontSize * 0.92) / Math.max(1, titleInnerWidth)),
        );
        const measuredTitleHeight = Math.max(
          typeof titleNode.height === 'function' ? titleNode.height() : 0,
          estimatedLines * titleFontSize * 1.25,
        );
        const defaultSubY =
          titlePosition === 'bottom'
            ? Math.min(safeBottomY - 18, titleY + measuredTitleHeight + 6)
            : Math.min(
                Math.max(safeBottomY - 22, titleY + titleFontSize + 10),
                titleY + measuredTitleHeight + 12,
              );
        const subNode = new Konva.Text({
          x: savedLayout.subtitle ? savedLayout.subtitle.xRatio * canvasW : 24,
          y: savedLayout.subtitle ? savedLayout.subtitle.yRatio * canvasH : defaultSubY,
          width: Math.max(110, canvasW - 48),
          text: subtitleText,
          fontSize: 13,
          lineHeight: 1.3,
          fontFamily,
          align: 'center',
          fill: mutedColor || undefined,
          draggable: true,
        });
        subNode.on('dragend', () => {
          onUpdateSlot('subtitle', {
            xRatio: Math.max(0, Math.min(0.92, subNode.x() / canvasW)),
            yRatio: Math.max(0, Math.min(0.94, subNode.y() / canvasH)),
            widthRatio: Math.max(110, canvasW - 48) / canvasW,
            fontSizeRatio: 13 / canvasW,
            align: 'center',
          });
        });
        layer.add(subNode);

        const defaultAuthorY =
          titlePosition === 'bottom'
            ? canvasH * activeSpec.topOcclusionRatio + 10
            : canvasH * (1 - activeSpec.bottomOcclusionRatio) - 34;
        const authorNode = new Konva.Text({
          x: savedLayout.author ? savedLayout.author.xRatio * canvasW : 24,
          y: savedLayout.author ? savedLayout.author.yRatio * canvasH : defaultAuthorY,
          width: Math.max(110, canvasW - 48),
          text: authorText,
          fontSize: 13,
          fontFamily,
          align: 'center',
          fill: textColor || undefined,
          draggable: true,
        });
        authorNode.on('dragend', () => {
          onUpdateSlot('author', {
            xRatio: Math.max(0, Math.min(0.92, authorNode.x() / canvasW)),
            yRatio: Math.max(0, Math.min(0.95, authorNode.y() / canvasH)),
            widthRatio: Math.max(110, canvasW - 48) / canvasW,
            fontSizeRatio: 13 / canvasW,
            align: 'center',
          });
        });
        layer.add(authorNode);
      }

      layer.batchDraw();
    } catch {
      // Safe fallback when 2D canvas context is unavailable in headless jsdom
    }
  }, [
    titleText,
    authorText,
    subtitleText,
    fontPreset,
    selectedPlatform,
    titlePosition,
    stageSize.w,
    stageSize.h,
    showSafeAreaOverlay,
    renderMode,
    theme,
    coverImg,
    konvaLayout,
    onUpdateSlot,
  ]);

  return (
    <div className="vs-cover-konva-stage">
      <div
        ref={stageHostRef}
        data-testid="vs-cover-konva-host"
        style={{
          width: `${stageSize.w}px`,
          height: `${stageSize.h}px`,
          display: bgShielded && coverUrl ? 'none' : undefined,
        }}
      />
      {bgShielded && coverUrl && (
        <SafeVisualImage
          src={coverUrl}
          alt={titleText || t('imageStudio.workbench.director.coverTitle')}
          rail={selectedBgAsset?.rail ?? 'adult_only'}
          blurOverride={selectedBgAsset?.blurOverride ?? 'auto'}
          scopeKey={`cover-stage-${selectedBgAssetId}`}
          t={t}
          testId="vs-cover-konva-shield"
        />
      )}
    </div>
  );
}
