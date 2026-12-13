import {
  Button,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';

/**
 * 行尾「⋯」菜单（W11c 起常显，design §16.4「只靠 hover 才出现的操作改成常显的行尾菜单」）：
 * 上 / 下移项带**目标文案**（「上移到「X」之前」），边界项禁用并显示「已在第一位 / 最后一位」；
 * 给了 `onRemove` 时菜单尾部追加危险项「删除」（确认由调用方负责）。
 * 与 useDragReorder.moveTo 同一更新流（不新增写通道）。
 *
 * 触发钮是 Fluent subtle 小按钮（原生 `<button>`，键盘可聚焦，Fluent Menu 自带方向键导航）；
 * 宿主行 / 卡可能整体 `draggable`，钮上 press-drag 会先开出拖拽吞掉 click——触发钮
 * `onMouseDown` + `onClick` 双 stopPropagation。删除会经全局 requestConfirm，菜单项随菜单
 * 卸载，故在**触发钮**上标记焦点恢复目标（取消确认后焦点回到这里）。
 *
 * 仅大纲页使用（阶段卡 / 转折点 / 约束 / 详情栏头部）。
 */
export function RowMoveMenu({
  index,
  ariaLabel,
  prevText,
  nextText,
  onMoveTo,
  onRemove,
  removeLabel,
  disabled = false,
  t,
}: {
  index: number;
  ariaLabel: string;
  prevText: string | null;
  nextText: string | null;
  onMoveTo: (target: number) => void;
  onRemove?: () => void;
  removeLabel?: string;
  /** 只读（字段锁定）：整个菜单禁用。 */
  disabled?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const restoreFocusTarget = useRestoreFocusTarget();
  return (
    <Menu positioning="below-end">
      <MenuTrigger disableButtonEnhancement>
        <Button
          {...restoreFocusTarget}
          type="button"
          className="outline-move-btn"
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="more" />}
          disabled={disabled}
          aria-label={ariaLabel}
          title={ariaLabel}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        />
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuItem
            icon={<FluentIcon name="chevronUp" />}
            disabled={prevText === null}
            onClick={() => {
              if (prevText !== null) onMoveTo(index - 1);
            }}
          >
            {prevText === null
              ? t('outline.moveAtTop')
              : prevText === ''
                ? t('outline.moveUpOne')
                : t('outline.moveAbove', { target: prevText })}
          </MenuItem>
          <MenuItem
            icon={<FluentIcon name="chevronDown" />}
            disabled={nextText === null}
            onClick={() => {
              if (nextText !== null) onMoveTo(index + 1);
            }}
          >
            {nextText === null
              ? t('outline.moveAtEnd')
              : nextText === ''
                ? t('outline.moveDownOne')
                : t('outline.moveBelow', { target: nextText })}
          </MenuItem>
          {onRemove && (
            <>
              <MenuDivider />
              <MenuItem
                icon={<FluentIcon name="delete" />}
                className="closure-menu-item--danger"
                data-action="remove"
                onClick={onRemove}
              >
                {removeLabel ?? t('outlinePage.remove')}
              </MenuItem>
            </>
          )}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
