import type { AssetCard } from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../shared/components/fluent';
import type { Translate } from './fieldSpec';

export interface CardFormJumpSection {
  key: string;
  label: string;
  collapsible: boolean;
}

export interface CardFormJumpNavProps {
  cardType: AssetCard['type'];
  sections: readonly CardFormJumpSection[];
  onJump: (section: CardFormJumpSection) => void;
  t: Translate;
}

const MAX_FLAT_SECTIONS = 6;
const PRIMARY_VISIBLE_COUNT = 5;
const CHARACTER_PRIORITY_KEYS = [
  'summary',
  'soulCraft',
  'namingProfile',
  'personality',
  'relationships',
] as const;

function splitJumpSections(
  cardType: AssetCard['type'],
  sections: readonly CardFormJumpSection[],
): {
  primary: CardFormJumpSection[];
  overflow: CardFormJumpSection[];
} {
  if (sections.length <= MAX_FLAT_SECTIONS) {
    return { primary: [...sections], overflow: [] };
  }

  const byKey = new Map(sections.map((s) => [s.key, s]));
  const pickedKeys = new Set<string>();
  const primary: CardFormJumpSection[] = [];

  if (cardType === 'character') {
    for (const key of CHARACTER_PRIORITY_KEYS) {
      if (primary.length >= PRIMARY_VISIBLE_COUNT) break;
      const found = byKey.get(key);
      if (found) {
        primary.push(found);
        pickedKeys.add(found.key);
      }
    }
  }

  for (const section of sections) {
    if (primary.length >= PRIMARY_VISIBLE_COUNT) break;
    if (!pickedKeys.has(section.key)) {
      primary.push(section);
      pickedKeys.add(section.key);
    }
  }

  const overflow = sections.filter((section) => !pickedKeys.has(section.key));
  return { primary, overflow };
}

/**
 * 设定卡表单组内目录导航：
 * <= 6 项直接平铺；超过 6 项时仅直显 5 项高频锚点，其余全量分区收进末尾 Fluent <Menu> 弹层。
 */
export function CardFormJumpNav({ cardType, sections, onJump, t }: CardFormJumpNavProps) {
  const { primary, overflow } = splitJumpSections(cardType, sections);

  return (
    <nav className="card-form-jump" aria-label={t('settingPage.form.jumpNav')}>
      <span className="card-form-jump-label" aria-hidden="true">
        {t('settingPage.form.jumpLabel')}
      </span>
      {primary.map((section) => (
        <Button
          key={section.key}
          size="small"
          appearance="subtle"
          className="card-form-jump-btn"
          aria-label={t('settingPage.form.jumpTo', { section: section.label })}
          data-card-form-jump={section.key}
          onClick={() => {
            onJump(section);
          }}
        >
          {section.label}
        </Button>
      ))}
      {overflow.length > 0 && (
        <Menu positioning="below-start">
          <MenuTrigger disableButtonEnhancement>
            <Button
              size="small"
              appearance="subtle"
              className="card-form-jump-btn card-form-jump-more-btn"
              icon={<FluentIcon name="chevronDown" width={12} height={12} />}
              iconPosition="after"
              data-testid="card-form-jump-more"
              aria-label={t('settingPage.form.jumpMoreAria', { count: overflow.length })}
            >
              {t('settingPage.form.jumpMoreBtn', { count: overflow.length })}
            </Button>
          </MenuTrigger>
          <MenuPopover>
            <MenuList className="card-form-jump-menu-list">
              {overflow.map((section) => (
                <MenuItem
                  key={section.key}
                  data-card-form-jump={section.key}
                  aria-label={t('settingPage.form.jumpTo', { section: section.label })}
                  onClick={() => {
                    onJump(section);
                  }}
                >
                  {section.label}
                </MenuItem>
              ))}
            </MenuList>
          </MenuPopover>
        </Menu>
      )}
    </nav>
  );
}
