import { Button, Modal, NativeSelect, Stack, TextInput } from '@mantine/core';
import { useState, type ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';
import { useLabels, type Group } from './routes';
import { quotaTemplateSchema, type ProviderResult, type QuotaTemplate } from '@pi-deck/protocol/control';

type Authorization = Extract<ProviderResult, { authorization: unknown }>['authorization'];

export function useQuotaLabel() {
  const { text } = useLabels();
  return (template?: QuotaTemplate) => template === 'deepseek' ? text('DeepSeek 官方', 'DeepSeek official')
    : template === 'sub2api' ? 'Sub2API' : text('不启用', 'Disabled');
}

export function SharedGroups({ groups }: { groups: Group[] }) {
  const { text, models } = useLabels();
  return (
    <>
      {text('修改将影响以下分组', 'Changes affect these groups')}
      <ul>
        {groups.map((g) => (
          <li key={g.id}>
            {g.name} · {models(g.routes.length)}
          </li>
        ))}
      </ul>
    </>
  );
}

function AuthorizationSteps({ auth }: { auth: Authorization }) {
  const { text } = useLabels();
  return (
    <>
      <span>
        {text(
          '在 OpenAI 官网登录 ChatGPT，输入下方一次性授权码。请勿分享此码。',
          'Sign in to ChatGPT on OpenAI’s website and enter this one-time code. Do not share it.',
        )}
      </span>
      <strong className="pm-code">{auth.userCode}</strong>
      <a className="pm-auth-link" href={auth.url} target="_blank" rel="noreferrer">
        {text('打开 OpenAI 授权页', 'Open OpenAI authorization page')} ↗
      </a>
      <span role="status">{text('正在等待授权，请保留此窗口。', 'Waiting for authorization. Keep this window open.')}</span>
    </>
  );
}

export type Prompt = {
  title: string;
  body?: ReactNode;
  name?: string;
  url?: string;
  keyInput?: boolean;
  destination?: string;
  options?: { label: string; value: string }[];
  label?: string;
  value?: string;
  required?: boolean;
  quota?: { value?: QuotaTemplate };
  danger?: boolean;
  action?: string;
  confirm?: (input: { name: string; url: string; key: string; choice: string; quotaTemplate?: QuotaTemplate }) => void;
};
export function ProviderDialog({
  auth,
  prompt,
  close,
  saving,
  error,
  onExit,
}: {
  onExit: () => void;
  auth?: Authorization;
  prompt?: Prompt;
  close: () => void;
  saving: boolean;
  error: string;
}) {
  const { t } = useI18n();
  const { text } = useLabels();
  const opened = !!prompt || !!auth;
  // 业务状态可立即清空，表单保留至 Mantine 实际退场，避免控件跳位或重挂载。
  const [display, setDisplay] = useState({ prompt, auth, saving, error });
  if (opened && (prompt !== display.prompt || auth !== display.auth || saving !== display.saving || error !== display.error)) {
    setDisplay({ prompt, auth, saving, error });
  }
  const p: Prompt = display.auth
    ? { title: text('登录并授权 Codex', 'Sign in and authorize Codex'), body: <AuthorizationSteps auth={display.auth} /> }
    : (display.prompt ?? { title: '' });
  return (
    <Modal
      opened={opened}
      returnFocus={false}
      overlayProps={{ className: 'pwa-scrim pwa-drawer-local-scrim' }}
      onExitTransitionEnd={() => {
        setDisplay({ prompt: undefined, auth: undefined, saving: false, error: '' });
        onExit();
      }}
      centered
      title={p.title}
      onClose={close}
      portalProps={{ target: '.pwa-root' }}
      zIndex="var(--pwa-z-modal-top)"
      closeButtonProps={{ 'aria-label': t.common.close, inert: !opened }}
    >
      <DialogForm key={p.title} prompt={p} close={close} opened={opened} saving={display.saving} error={display.error} />
    </Modal>
  );
}

function DialogForm({ prompt: p, close, opened, saving, error }: { prompt: Prompt; close: () => void; opened: boolean; saving: boolean; error: string }) {
  const { t } = useI18n();
  const { text } = useLabels();
  const [warning, warn] = useState('');
  const quotaLabel = useQuotaLabel();
  return (
    <form
      inert={!opened}
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (!opened || saving) return;
        const data = new FormData(e.currentTarget);
        const field = (name: string) => String(data.get(name) ?? '').trim();
        const destination = field('url') || p.destination;
        if (destination && warning !== destination && URL.canParse(destination)) {
          const url = new URL(destination);
          if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return warn(destination);
        }
        p.confirm?.({ name: field('name'), url: field('url'), key: field('secret'), choice: field('choice'),
          quotaTemplate: quotaTemplateSchema.safeParse(field('quotaTemplate')).data });
      }}
    >
      <Stack gap="sm">
        {p.body}
        {p.name !== undefined && <TextInput name="name" label={text('名称', 'Name')} required maxLength={120} defaultValue={p.name} data-autofocus />}
        {p.options && <NativeSelect name="choice" label={p.label} data={p.options} defaultValue={p.value} required={p.required} />}
        {p.url !== undefined && <TextInput label="Base URL" name="url" type="url" required defaultValue={p.url} onChange={() => warn('')} />}
        {p.keyInput && <TextInput label="API Key" name="secret" type="password" autoComplete="new-password" required maxLength={8192} />}
        {p.quota && <NativeSelect name="quotaTemplate" label={text('余额查询模板', 'Quota lookup template')}
          description={text('复用 API Key，仅在会话状态中显示余额。', 'Uses the API Key. Balances appear only in session status.')}
          defaultValue={p.quota.value ?? ''}
          data={[{ value: '', label: quotaLabel() }, ...quotaTemplateSchema.options.map((value) => ({ value, label: quotaLabel(value) }))]} />}
        {warning && (
          <div role="alert">
            {text(`未使用 HTTPS，发送给 ${new URL(warning).host} 的 API Key 可能被明文传输。`, `API Key may be sent in plain text to ${new URL(warning).host}.`)}
          </div>
        )}
        {error && <div role="alert">{error}</div>}
        <div className="pm-actions">
          {p.confirm && (
            <Button type="submit" className={p.danger ? 'pwa-danger-confirm' : undefined} disabled={saving}>
              {warning ? text('仍然保存', 'Save anyway') : (p.action ?? text('确认', 'Confirm'))}
            </Button>
          )}
          <Button type="button" variant="default" onClick={close}>
            {t.common.cancel}
          </Button>
        </div>
      </Stack>
    </form>
  );
}
