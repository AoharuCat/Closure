import { useEffect, useState } from 'react';
import type { SceneGraph, SceneLine } from '@closure/shared-contracts';
import {
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Select,
} from '../../../shared/components/fluent';
import { SpringCollapse } from '../../../shared/components/motion';
import { AppDrawer } from '../../../shared/components/shells';
import { FIVE_FAMILY_META, FIVE_FAMILY_ORDER, LINE_FUNCTIONS_BY_FAMILY } from '../fiveFamilyModel';

export type StreamPlotlineDrawerProps = {
  line: SceneLine | null;
  sceneGraph: SceneGraph | undefined;
  open: boolean;
  readOnly: boolean;
  onClose: () => void;
  onSave: (patch: Partial<SceneLine> & { id: string }) => Promise<void> | void;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

export function StreamPlotlineDrawer({
  line,
  sceneGraph,
  open,
  readOnly,
  onClose,
  onSave,
  tOr,
  t,
}: StreamPlotlineDrawerProps) {
  const [name, setName] = useState('');
  const [isMainThread, setIsMainThread] = useState(false);
  const [displacement, setDisplacement] = useState<
    'none' | 'prologue' | 'epilogue' | 'flashback' | 'distant'
  >('none');
  const [hiddenUntil, setHiddenUntil] = useState('');
  const [miceType, setMiceType] = useState('');
  const [convergenceTarget, setConvergenceTarget] = useState('');
  const [fiveFamOpen, setFiveFamOpen] = useState(false);
  const [lineFamily, setLineFamily] = useState('');
  const [lineFunction, setLineFunction] = useState('');
  const [weavingMode, setWeavingMode] = useState('');
  const [cadence, setCadence] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !line) return;
    setName(line.name ?? '');
    setIsMainThread(Boolean(line.is_main_thread));
    setDisplacement(line.displacement ?? 'none');
    setHiddenUntil(line.visibility?.status === 'hidden-until' ? line.visibility.target : '');
    setMiceType(line.mice_type ?? '');
    setConvergenceTarget(line.convergence_target ?? '');
    setLineFamily(line.line_family ?? '');
    setLineFunction(line.line_function ?? '');
    setWeavingMode(line.weaving_mode ?? '');
    setCadence(line.cadence_chapters !== undefined ? String(line.cadence_chapters) : '');
    setFiveFamOpen(false);
  }, [open, line]);

  const handleSave = async () => {
    if (!line || readOnly || saving) return;
    setSaving(true);
    try {
      const parsedCadence = cadence.trim() ? Number.parseInt(cadence.trim(), 10) : NaN;
      const trimmedHidden = hiddenUntil.trim();
      const patch: Partial<SceneLine> & { id: string } = {
        id: line.id,
        name: name.trim() || line.name,
        is_main_thread: isMainThread,
        displacement,
        convergence_target: convergenceTarget || undefined,
        mice_type: miceType || undefined,
        visibility: trimmedHidden
          ? { status: 'hidden-until', target: trimmedHidden }
          : { status: 'open' },
        line_family: (lineFamily || undefined) as SceneLine['line_family'],
        line_function: lineFunction || undefined,
        weaving_mode: (weavingMode || undefined) as SceneLine['weaving_mode'],
        cadence_chapters:
          Number.isInteger(parsedCadence) && parsedCadence > 0 ? parsedCadence : undefined,
      };
      await onSave(patch);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const famFunctions = lineFamily
    ? (LINE_FUNCTIONS_BY_FAMILY[lineFamily as keyof typeof LINE_FUNCTIONS_BY_FAMILY] ?? [])
    : [];

  return (
    <AppDrawer
      modalId="stream-plotline-drawer"
      open={open && Boolean(line)}
      onClose={onClose}
      size="sm"
      iconName="branch"
      title={tOr('structure.v3.plotlineDrawerTitle', '剧情线属性')}
      subtitle={line?.name ?? ''}
      data-testid="stream-plotline-drawer"
      footer={
        <>
          <Button size="small" appearance="subtle" onClick={onClose}>
            {tOr('structure.v3.cancel', '取消')}
          </Button>
          <Button
            size="small"
            appearance="primary"
            disabled={readOnly || saving}
            onClick={() => void handleSave()}
          >
            {tOr('structure.v3.save', '保存')}
          </Button>
        </>
      }
    >
      <div className="stream-drawer-form">
        <Field label={tOr('structure.v3.plotlineName', '线名')}>
          <Input
            size="small"
            value={name}
            readOnly={readOnly}
            onChange={(_, data) => setName(data.value)}
          />
        </Field>

        <Checkbox
          label={tOr('structure.v3.plotlineMainToggle', '标记为主线')}
          checked={isMainThread}
          disabled={readOnly}
          onChange={(_, data) => setIsMainThread(Boolean(data.checked))}
        />

        <div className="stream-drawer-row-2">
          <Field label={tOr('structure.v3.displacementLabel', '叙事位移')}>
            <Select
              size="small"
              value={displacement}
              disabled={readOnly}
              onChange={(e) =>
                setDisplacement(
                  e.target.value as 'none' | 'prologue' | 'epilogue' | 'flashback' | 'distant',
                )
              }
            >
              <option value="none">{tOr('structure.v3.dispNone', '平稳无位移')}</option>
              <option value="prologue">{tOr('structure.v3.dispPrologue', '序幕前置')}</option>
              <option value="flashback">{tOr('structure.v3.dispFlashback', '闪回插叙')}</option>
              <option value="epilogue">{tOr('structure.v3.dispEpilogue', '尾声后置')}</option>
              <option value="distant">{tOr('structure.v3.dispDistant', '远期伏流')}</option>
            </Select>
          </Field>

          <Field label={tOr('structure.v3.hiddenUntilLabel', '隐藏直到（章/场ID）')}>
            <Input
              size="small"
              value={hiddenUntil}
              readOnly={readOnly}
              placeholder={tOr('structure.v3.hiddenUntilPlaceholder', '留空常显')}
              onChange={(_, data) => setHiddenUntil(data.value)}
            />
          </Field>
        </div>

        <div className="stream-drawer-row-2">
          <Field label={tOr('structure.v3.miceLabel', 'MICE 线程')}>
            <Select
              size="small"
              value={miceType}
              disabled={readOnly}
              onChange={(e) => setMiceType(e.target.value)}
            >
              <option value="">{tOr('structure.v3.unset', '未设置')}</option>
              <option value="milieu">Milieu</option>
              <option value="inquiry">Inquiry</option>
              <option value="character">Character</option>
              <option value="event">Event</option>
            </Select>
          </Field>

          <Field label={tOr('structure.v3.convergenceTargetLabel', '合流目标场')}>
            <Select
              size="small"
              value={convergenceTarget}
              disabled={readOnly}
              onChange={(e) => setConvergenceTarget(e.target.value)}
            >
              <option value="">{tOr('structure.v3.unset', '未设置')}</option>
              {(sceneGraph?.nodes ?? []).map((n) => (
                <option key={n.id} value={n.id}>
                  {n.title || n.id}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {/* Optional collapsed five-families section */}
        <div>
          <Button
            size="small"
            appearance="subtle"
            aria-expanded={fiveFamOpen}
            icon={
              <FluentIcon
                name={fiveFamOpen ? 'chevronDown' : 'chevronRight'}
                width={12}
                height={12}
              />
            }
            onClick={() => setFiveFamOpen((v) => !v)}
          >
            {tOr('structure.v3.fiveFamilyFoldTitle', '网文五族分类（可选高级）')}
          </Button>
          <SpringCollapse open={fiveFamOpen}>
            <div className="stream-drawer-form" style={{ paddingTop: 8 }}>
              <div className="stream-drawer-row-2">
                <Field label={tOr('structure.v3.lineFamilyLabel', '五族')}>
                  <Select
                    size="small"
                    value={lineFamily}
                    disabled={readOnly}
                    onChange={(e) => {
                      setLineFamily(e.target.value);
                      setLineFunction('');
                    }}
                  >
                    <option value="">{tOr('structure.v3.unset', '未设置')}</option>
                    {FIVE_FAMILY_ORDER.map((fam) => (
                      <option key={fam} value={fam}>
                        {t(FIVE_FAMILY_META[fam].labelKey)}
                      </option>
                    ))}
                  </Select>
                </Field>

                <Field label={tOr('structure.v3.lineFunctionLabel', '职能')}>
                  <Select
                    size="small"
                    value={lineFunction}
                    disabled={readOnly || !lineFamily}
                    onChange={(e) => setLineFunction(e.target.value)}
                  >
                    <option value="">{tOr('structure.v3.unset', '未设置')}</option>
                    {famFunctions.map((fn) => (
                      <option key={fn.value} value={fn.value}>
                        {fn.value}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              <div className="stream-drawer-row-2">
                <Field label={tOr('structure.v3.weavingLabel', '编织模式')}>
                  <Select
                    size="small"
                    value={weavingMode}
                    disabled={readOnly}
                    onChange={(e) => setWeavingMode(e.target.value)}
                  >
                    <option value="">{tOr('structure.v3.unset', '未设置')}</option>
                    <option value="interleaved">
                      {tOr('structure.v3.weaveInterleaved', '穿插')}
                    </option>
                    <option value="progressive">
                      {tOr('structure.v3.weaveProgressive', '递进')}
                    </option>
                    <option value="fused">{tOr('structure.v3.weaveFused', '融合')}</option>
                  </Select>
                </Field>
                <Field label={tOr('structure.v3.cadenceLabel', '节拍章距')}>
                  <Input
                    size="small"
                    type="number"
                    min={1}
                    value={cadence}
                    readOnly={readOnly}
                    onChange={(_, data) => setCadence(data.value)}
                  />
                </Field>
              </div>
            </div>
          </SpringCollapse>
        </div>
      </div>
    </AppDrawer>
  );
}
