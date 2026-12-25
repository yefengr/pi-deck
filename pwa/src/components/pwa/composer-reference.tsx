import { Button } from '@mantine/core';
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useI18n } from '@/lib/i18n';
import { slashCommandPrefix, type ComposerCommand } from '@/lib/pwa/composer-slash-commands';
import { ComposerCommandIcon } from './composer-command-icon';
import { SkillDetails } from './skill-details';
import './composer-reference.css';

type InputRef = RefObject<HTMLTextAreaElement | null>;
export type DraftReference = { command: ComposerCommand; prefix: string };

/** 仅在调用名或草稿身份改变时确认。迟到的目录和后续的正文输入不能把普通文本变成引用。 */
export function useDraftReference(scope: string | undefined, draft: string, composing: boolean,
  find: (name: string) => ComposerCommand | undefined) {
  const space = draft.indexOf(' ');
  const name = space > 1 ? slashCommandPrefix(draft.slice(0, space)) : null;
  const command = name ? find(name) : undefined;
  const [seen, setSeen] = useState({ scope, name, source: command?.source });
  let current = seen;
  if (scope !== seen.scope || (!composing && name !== seen.name)) {
    current = { scope, name, source: command?.source };
    setSeen(current);
  }
  if (!command || current.name !== name || current.source !== command.source) return;
  return { command, prefix: draft.slice(0, space + 1) };
}

/** 保留真实调用名和选区，让浏览器以同一份原文处理复制、撤销与重做。 */
export function editInvocation(input: HTMLTextAreaElement, end: number, prefix: string, focus: boolean,
  onChange: (value: string) => void) {
  const before = input.value;
  const after = prefix + before.slice(end);
  // 从触控面板操作时也需要原生事务，临时禁用软键盘，编辑后立即释放焦点。
  const temporary = !focus && document.activeElement !== input;
  const mode = input.getAttribute('inputmode');
  if (temporary) input.inputMode = 'none';
  try {
    if (focus || temporary) input.focus({ preventScroll: true });
    if (document.activeElement === input && before !== after) {
      input.setSelectionRange(0, end);
      document.execCommand(prefix ? 'insertText' : 'delete', false, prefix);
    }
  } finally {
    if (temporary) {
      input.blur();
      if (mode === null) input.removeAttribute('inputmode');
      else input.setAttribute('inputmode', mode);
    }
  }
  // 浏览器未执行编辑时保留原文和本次选择。
  if (input.value === before && before !== after) onChange(after);
}

export function useReferenceDeletion(input: InputRef, remove: (field: HTMLTextAreaElement) => boolean) {
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    const before = (event: InputEvent) => {
      if (event.cancelable && !event.isComposing && event.inputType === 'deleteContentBackward' && remove(field)) event.preventDefault();
    };
    field.addEventListener('beforeinput', before);
    return () => field.removeEventListener('beforeinput', before);
  }, [input, remove]);
}

/** 原文首段已占据一定宽度，首行只补显示与原文之差，后续行使用完整宽度。 */
export function measureReference(input: HTMLTextAreaElement) {
  const editor = input.closest<HTMLElement>('.pwa-draft-editor');
  const button = editor?.querySelector<HTMLElement>('.pwa-draft-reference');
  const measure = editor?.querySelector<HTMLElement>('.pwa-draft-measure');
  if (!button || !measure) {
    input.style.removeProperty('text-indent');
    return;
  }
  const style = getComputedStyle(input);
  const width = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  button.style.maxWidth = `${Math.max(0, width - parseFloat(style.fontSize) * 0.6)}px`;
  const offset = button.getBoundingClientRect().width - measure.getBoundingClientRect().width;
  input.style.textIndent = `${offset}px`;
  positionReference(input);
}

export function positionReference(input: HTMLTextAreaElement) {
  const editor = input.closest<HTMLElement>('.pwa-draft-editor');
  editor?.style.setProperty('--draft-lift', `${-input.scrollTop}px`);
}

export function DraftCommandButton({ reference, input, disabled, onChange, onRemove }: {
  reference: DraftReference; input: InputRef; disabled: boolean; onChange: () => void; onRemove: () => void;
}) {
  const { t } = useI18n();
  const { command, prefix } = reference;
  const { source, name, description } = command;
  const label = source === 'skill' ? name.replace(/^skill:/, '') : `/${name}`;
  const [opened, setOpened] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const action = useRef<'change' | 'remove' | null>(null);
  const close = () => setOpened(false);
  const finish = () => {
    const choice = action.current;
    action.current = null;
    if (!opener.current?.isConnected || !input.current?.value.startsWith(prefix)) return;
    if (disabled || !choice) { opener.current.focus({ preventScroll: true }); return; }
    if (choice === 'remove') onRemove();
    else onChange();
  };
  return <>
    <span className="pwa-draft-measure" aria-hidden="true">{prefix.slice(0, -1)}</span>
    <button className="pwa-draft-reference" type="button" aria-haspopup="dialog" title={`/${name}`} disabled={disabled}
      aria-label={`${t.commands.kind[source]} · ${label}`} ref={opener} onClick={() => setOpened(true)}>
      <ComposerCommandIcon command={command} /><span>{label}</span>
    </button>
    <SkillDetails opened={opened && !disabled} name={label} description={description} close={close} afterClose={finish}>
      <Button type="button" variant="default" onClick={() => { action.current = 'remove'; close(); }}>{t.commands.removeReference}</Button>
      <Button type="button" onClick={() => { action.current = 'change'; close(); }}>{t.commands.changeReference}</Button>
    </SkillDetails>
  </>;
}
